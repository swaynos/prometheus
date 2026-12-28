import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { serveProtectedLogin, loginCommand, readProtectedResult, writeProtectedResult, loginSocket, readApprovedState } from "../../scripts/opencode-browser-login.mjs";
import { readLoginAttempt } from "../../scripts/opencode-browser-login-recovery.mjs";
import { readRecord, saveState } from "../../scripts/opencode-browser-state.mjs";
import { verifyLoginCandidate } from "../../scripts/opencode-browser-login-verification.mjs";
import { protectedOrigin, protectedHTML, installProtectedFixture } from "./protected_login_fixture.mjs";
import { BrowserWorker } from "../../scripts/opencode-browser-worker.mjs";
import { profile as installProfile } from "../../scripts/browser-profile.mjs";
import { pathToFileURL } from "node:url";
import { executeNativeLogin } from "../../scripts/opencode-browser-native.mjs";

// Real Chromium for source document, reference, candidate extraction and fresh
// verification. Only the human launch/native approval are simulated here.
async function fixture(t, { denied = false, outcome, native = false, stale = false, ephemeral = false, differentAccount = false,
  installed = false, verificationGate, onVerification, challenge = false, productionVerifier = false,
  reviewState = "verified", cookie = false, delayMs = 0, expired = false,
  restoredDenied = false, restoredChallenge = false, conflicting = false, launchFailure = false,
  offScope = false, noSemanticControls = false } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nl-"));
  fs.writeFileSync(path.join(root, "prometheus-browser.json"), JSON.stringify({ routing: "managed", channel: "chromium" }), { mode: 0o600 });
  if (installed) installProfile("install", { root, quiescent: true });
  const helper = installed
    ? await import(pathToFileURL(path.join(root, "prometheus-browser", "opencode-browser-login.mjs")).href)
    : { serveProtectedLogin };
  const verifyCandidate = installed
    ? (await import(pathToFileURL(path.join(root, "prometheus-browser", "opencode-browser-login-verification.mjs")).href)).verifyLoginCandidate
    : verifyLoginCandidate;
  const attempt = randomUUID();
  writeProtectedResult(root, "site", { status: "opening", name: "site", attempt });
  let human = null, source, launches = 0, captures = 0, disconnects = 0, closed = false, releases = 0;
  let verifiedWhileOriginalOpen = false;
  let reviews = 0;
  const origin = productionVerifier ? `https://site-${randomUUID().slice(0, 8)}.example` : protectedOrigin;
  let offScopeRequests = 0, redirectTarget;
  if (offScope) {
    const sentinel = http.createServer((_request, response) => { offScopeRequests++; response.end("unapproved synthetic destination"); });
    await new Promise(resolve => sentinel.listen(0, "127.0.0.1", resolve));
    redirectTarget = `http://127.0.0.1:${sentinel.address().port}/unapproved`;
    t.after(() => { sentinel.closeAllConnections(); sentinel.close(); });
  }
  const install = async context => {
    let body = ephemeral ? protectedHTML.replace("localStorage.getItem", "sessionStorage.getItem") : protectedHTML;
    if (noSemanticControls) body = body.replace(">Log in<", ">Continue<").replace(">Account<", ">Fixture person A<");
    if (cookie) body = body.replace('localStorage.getItem("authenticated") === "private-fixture-state"',
      'document.cookie.includes("authenticated=private-fixture-state")');
    if (delayMs) body = body.replace("<script>", "<script>setTimeout(() => {")
      .replace("</script>", `}, ${delayMs});</script>`);
    await context.route("**/*", route => new URL(route.request().url()).origin === origin
      ? route.fulfill({ contentType: "text/html", body })
      : route.abort("blockedbyclient"));
  };
  const engine = {
    executablePath: (...args) => chromium.executablePath(...args),
    launch: async options => {
      launches++;
      const browser = await chromium.launch(options);
      const original = browser.newContext.bind(browser);
      browser.newContext = async options => {
        const context = await original(expired && launches > 1 ? { ...options, storageState: { cookies: [], origins: [] } } : options);
        await install(context);
        if (launches > 1 && restoredDenied) await context.route("**/*", route => route.fulfill({ status: 403, body: "Denied" }));
        if (launches > 1 && restoredChallenge) await context.route("**/*", route => route.fulfill({ body: "<title>Just a moment...</title><div id=challenge-stage>Challenge</div>" }));
        if (launches > 1 && conflicting) await context.route("**/*", route => route.fulfill({ contentType: "text/html",
          body: protectedHTML.replace('document.querySelector("#login-control").hidden = signedIn;', 'document.querySelector("#login-control").hidden = false;') }));
        if (launches > 1 && offScope) await context.route("**/*", route => route.fulfill({
          status: 302, headers: { Location: redirectTarget }, body: "" }));
        if (denied) await context.route("**/*", route => route.fulfill({ status: 403, body: "Denied" }));
        if (challenge) await context.route("**/*", route => route.fulfill({ body: "<title>Just a moment...</title><div id=challenge-stage>Challenge</div>" }));
        return context;
      };
      return browser;
    },
  };
  const observeAccount = async page => {
    const privateContent = await page.locator("#private-task").isVisible();
    return privateContent ? { state: "verified", accountDigest: differentAccount && page !== source
      ? "different-synthetic-account" : "synthetic-account-digest" } : { state: "logged-out" };
  };
   const opts = { configDir: root, name: "site", url: `${origin}/claims`, origins: [origin],
    captureSessionStorage: ephemeral,
    browser: { routing: "managed", channel: "chromium" },
    ...(native ? { nativeSessionID: "conversation-A", nativeCapability: "private-native-capability" } : {}) };
  const open = () => helper.serveProtectedLogin(opts, {
    chromium: engine,
    installedChromeExecutable: () => "/fixture/Google Chrome",
    ...(productionVerifier ? {} : { observeLoginAccount: observeAccount }),
    reviewLoginIdentity: async ({ sourceImage, restoredImage, signal }) => {
      signal?.throwIfAborted();
      reviews++;
      for (const image of [sourceImage, restoredImage]) assert.equal(image.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      return { state: reviewState }; // Simulate only the trusted local HUMAN reply.
    },
    startProtectedLogin: async () => {
      assert.equal(launches, 1, "reference must finish before human login");
      if (launchFailure) throw new Error("synthetic launch failure");
      human = await chromium.launch({ headless: true, channel: "chromium" });
      const context = await human.newContext();
      await install(context);
      source = await context.newPage();
      await source.goto(`${origin}/claims`);
      if (cookie) await context.addCookies([{ name: "authenticated", value: "private-fixture-state", url: origin }]);
      await source.evaluate(ephemeral => { (ephemeral ? sessionStorage : localStorage).setItem("authenticated", "private-fixture-state"); }, ephemeral);
      await source.reload(); // Simulated human authentication, before handback.
      await source.locator("#account-menu").waitFor({ state: "visible" });
      await source.evaluate(() => { window.documentNonce = "original-document"; });
      await source.evaluate(() => {
        document.title = "Confidential conversation title";
        const heading = document.createElement("h1");
        heading.textContent = "Private conversation contents";
        document.body.append(heading);
      });
      return {
        async captureLive({ beforeCapture, inspect, onPhase }) {
          onPhase("awaiting-debug-approval");
          assert.equal(closed, false);
          beforeCapture();
          captures++;
          try { return await inspect(context); }
          finally {
            disconnects++;
            assert.equal(await source.evaluate(() => window.documentNonce), "original-document");
          }
        },
        async cancel() { releases++; await human.close(); closed = true; },
        retain() {},
        dispose() {},
      };
    },
    verifyLoginCandidate: async parameters => {
      assert.equal(disconnects, 1, "detach before independent verification");
      assert.equal(closed, false, "preserve original until independent verification");
      assert.equal(readRecord(root, "site"), null, "candidate must not be published");
      verifiedWhileOriginalOpen = true;
      onVerification?.();
      if (verificationGate) await verificationGate;
      if (outcome && parameters.distribution === "chromium") return { state: outcome, distribution: "chromium" };
      if (stale) saveState({ configDir: root, name: "site", origins: [protectedOrigin],
        storageState: { cookies: [], origins: [] }, verification: { method: "user-confirmed" } });
      try { return await verifyCandidate({ ...parameters, ...(productionVerifier ? {} : { observeAccount }) }); }
      catch (error) { if (!parameters.signal?.aborted) t.diagnostic(error.stack); throw error; }
    },
  });
  t.after(async () => {
    await human?.close();
    try { await loginCommand(root, "site", "cancel"); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, attempt, origin, open, source: () => source, reviews: () => reviews,
    state: () => ({ closed, captures, disconnects, verifiedWhileOriginalOpen }), offScopeRequests: () => offScopeRequests,
    releaseCount: () => releases,
    complete: () => loginCommand(root, "site", "complete"),
    native: action => loginCommand(root, "site", { action, sessionID: "conversation-A", capability: "private-native-capability" }) };
}
async function until(f, condition) {
  // Bounded event loop yielding for deterministic worker completion in tests.
  const deadline = Date.now() + 45000;
  for (;;) {
    const value = readProtectedResult(f.root, "site");
    if (condition(value)) return value;
    if (Date.now() > deadline) assert.fail(`worker did not reach expected condition: ${JSON.stringify(value)}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test("live handoff captures open document once, verifies fresh Chromium, then publishes and releases", async t => {
  const f = await fixture(t);
  await f.open();
  assert.equal(f.state().captures, 0);
  assert.equal((await f.complete()).status, "handoff-running");
  await f.complete(); // Inspection, never a second dispatch.
  const result = await until(f, result => result.cleanupComplete);
  assert.equal(result.status, "verified");
  assert.equal(result.verification.sameAccount, true);
  assert.equal(result.verification.distribution, "chromium");
  assert.deepEqual(f.state(), { closed: true, captures: 1, disconnects: 1, verifiedWhileOriginalOpen: true });
  assert.equal(readRecord(f.root, "site").verification.method, "independent-restoration");
  assert.doesNotMatch(JSON.stringify(readRecord(f.root, "site").health), /Confidential conversation|Private conversation contents/);
  assert.equal((await f.complete()).attempt, f.attempt);
  assert.doesNotMatch(JSON.stringify(result), /private-fixture-state|synthetic-account-digest|identityKey/);
  const journal = readLoginAttempt(f.root, f.attempt);
  assert.equal(journal.captureConsumed, true);
  assert.equal(journal.statePublished, true);
  for (const sessionID of ["new-conversation-A", "new-conversation-B"]) {
    const worker = new BrowserWorker({ server: path.resolve("scripts/opencode-playwright-mcp.mjs"),
      configDir: f.root, sessionID,
      environment: { NODE_OPTIONS: `--import=${new URL("./browser_protected_login_preload.mjs", import.meta.url).href}` } });
    try {
      const navigation = await worker.call("browser_navigate", { url: `${protectedOrigin}/`, humanize: false });
      assert.equal(navigation.isError, undefined, JSON.stringify(navigation));
      const page = await worker.call("browser_snapshot", {});
      assert.match(JSON.stringify(page), /Private task verified after restoration/);
    } finally { await worker.close(); }
  }
  t.diagnostic("Real bundled Chromium restored private fixture access; native Chrome approval and human launch were simulated.");
});

test("production login admits unfamiliar HTTPS origins without a qualification verifier", async t => {
  const f = await fixture(t, { productionVerifier: true });
  await f.open();
  assert.ok(f.source(), "human login must open after the isolated reference");
  assert.equal(readProtectedResult(f.root, "site").status, "awaiting-user");
  assert.equal(f.state().captures, 0);
});

test("human browser launch failure is not misclassified as reference navigation", async t => {
  const f = await fixture(t, { productionVerifier: true, launchFailure: true });
  await assert.rejects(f.open(), /synthetic launch failure/);
  const result = readProtectedResult(f.root, "site");
  assert.equal(result.failure.phase, "human-launch");
  assert.equal(result.failure.code, "launch_failed");
  assert.equal(result.failure.operation, "launch_chrome");
  assert.equal(result.humanLoginStarted, false);
  assert.equal(result.captureConsumed, false);
  assert.equal(result.cleanupComplete, true);
  assert.equal(f.source(), undefined);
});

for (const options of [{}, { cookie: true }, { ephemeral: true }, { delayMs: 400 }, { installed: true }, { noSemanticControls: true }]) {
  test(`production generic verifier restores unknown deep link ${JSON.stringify(options)}`, async t => {
    const f = await fixture(t, { ...options, productionVerifier: true });
    await f.open();
    await f.complete();
    const result = await until(f, r => r.cleanupComplete || r.status === "recovery-required");
    assert.equal(result.status, "verified");
    assert.equal(result.verification.sameAccount, true);
    assert.equal(result.verification.method, "local-human-account-comparison");
    assert.equal(f.reviews(), 1);
    const saved = readRecord(f.root, "site");
    assert.equal(saved.health.checkUrl, `${f.origin}/claims`);
    assert.equal(saved.sourceImage, undefined);
    assert.equal(saved.accountDigest, undefined);
    assert.doesNotMatch(JSON.stringify(result), /sourceImage|identityKey|private-fixture-state/);
    t.diagnostic("Production restoration and screenshots; only human launch, Chrome consent and local identity reply simulated.");
  });
}

for (const reviewState of ["inconclusive", "account-mismatch"]) {
  test(`production generic verifier refuses human ${reviewState}`, async t => {
    const f = await fixture(t, { productionVerifier: true, reviewState });
    await f.open();
    await f.complete();
    const result = await until(f, r => r.status === "recovery-required");
    assert.equal(result.verification.state, reviewState);
    assert.equal(f.reviews(), 1);
    assert.equal(readRecord(f.root, "site"), null);
    assert.equal(f.state().closed, false);
    assert.equal(result.failure.code, reviewState === "account-mismatch" ? "account_mismatch" : "account_verification_inconclusive");
  });
}

for (const [options, expected] of [
  [{ expired: true }, "logged-out"],
  [{ restoredDenied: true }, "access-denied"],
  [{ restoredChallenge: true }, "access-denied"],
  [{ conflicting: true }, "inconclusive"],
]) {
  test(`production generic verification blocks unsafe restoration ${JSON.stringify(options)}`, async t => {
    const f = await fixture(t, { ...options, productionVerifier: true });
    await f.open();
    await f.complete();
    const result = await until(f, r => r.status === "recovery-required");
    assert.equal(result.verification.state, expected);
    assert.equal(f.reviews(), 0, "human confirmation must not override negative or conflicting authentication evidence");
    assert.equal(readRecord(f.root, "site"), null);
    assert.equal(result.statePublished, false);
    assert.equal(f.state().closed, false);
  });
}

test("production restoration refuses an off-approved-origin redirect before local identity review", async t => {
  const f = await fixture(t, { productionVerifier: true, offScope: true });
  await f.open();
  await f.complete();
  const result = await until(f, r => r.status === "recovery-required");
  assert.deepEqual(result.failure, { phase: "verification", code: "origin_scope_violation" });
  assert.equal(f.offScopeRequests(), 0, "unapproved destination must receive no request, not merely end in navigation failure");
  assert.equal(f.reviews(), 0);
  assert.equal(readRecord(f.root, "site"), null);
  assert.equal(result.statePublished, false);
  assert.equal(f.state().closed, false);
});

for (const outcome of ["inconclusive", "access-denied", "account-mismatch", "logged-out"]) {
  test(`unverified ${outcome} candidate never publishes or closes original browser`, async t => {
    const f = await fixture(t, { outcome });
    await f.open();
    await f.complete();
    const result = await until(f, r => r.status === "recovery-required");
    assert.equal(f.state().closed, false);
    assert.equal(readRecord(f.root, "site"), null);
    assert.equal(result.statePublished, false);
    assert.equal((await f.complete()).attempt, f.attempt);
    assert.equal(f.state().captures, 1);
  });
}

test("denied reference stops before any human window or authentication capture", async t => {
  const f = await fixture(t, { denied: true });
  await assert.rejects(f.open(), /reference access denied/);
  assert.equal(f.state().captures, 0);
  assert.equal(f.source(), undefined);
  const result = readProtectedResult(f.root, "site");
  assert.equal(result.failure.httpStatus, 403);
  assert.equal(result.cleanupComplete, true);
});

test("HTTP 200 reference challenge stops before requesting human authentication", async t => {
  const f = await fixture(t, { challenge: true });
  await assert.rejects(f.open(), /reference access denied/);
  assert.equal(f.source(), undefined);
  assert.equal(f.state().captures, 0);
  assert.equal(readProtectedResult(f.root, "site").failure.code, "http_denied");
});

test("native candidate fallback is single-use and refuses unrelated capability", {
  skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome",
}, async t => {
  const f = await fixture(t, { native: true, outcome: "logged-out" });
  await f.open();
  await f.complete();
  await until(f, r => r.phase === "awaiting-fallback-approval");
  assert.equal(readRecord(f.root, "site"), null);
  await assert.rejects(loginCommand(f.root, "site", { action: "native-fallback", sessionID: "conversation-B", capability: "forged" }));
  const pending = await f.native("native-pending");
  assert.equal(pending._meta.scope.sessionID, "conversation-A");
  assert.equal(pending._meta.scope.generation, readLoginAttempt(f.root, f.attempt).candidateGeneration);
  await f.native("native-fallback");
  const result = await until(f, r => r.cleanupComplete);
  assert.equal(result.verification.distribution, "chrome");
  assert.equal(result.status, "verified");
});

test("stale candidate cannot overwrite concurrent authentication", async t => {
  const f = await fixture(t, { stale: true });
  await f.open();
  await f.complete();
  await until(f, r => r.status === "recovery-required");
  assert.equal(readRecord(f.root, "site").verification.method, "user-confirmed");
  assert.equal(f.state().closed, false);
});

test("live capture restores document-session storage without closing the source browser", async t => {
  const f = await fixture(t, { ephemeral: true });
  await f.open();
  await f.complete();
  const result = await until(f, r => r.cleanupComplete);
  assert.equal(result.status, "verified");
  assert.equal(result.verification.sameAccount, true);
  assert.equal(readRecord(f.root, "site").sessionStorage[protectedOrigin].authenticated, "private-fixture-state");
});

test("actual fresh-context account mismatch refuses publication and preserves original", async t => {
  const f = await fixture(t, { differentAccount: true });
  await f.open();
  await f.complete();
  const result = await until(f, r => r.status === "recovery-required");
  assert.equal(result.verification.state, "account-mismatch");
  assert.equal(readRecord(f.root, "site"), null);
  assert.equal(f.state().closed, false);
});

test("explicit preserve releases failed login without deleting its private candidate", async t => {
  const f = await fixture(t, { outcome: "inconclusive" });
  await f.open();
  await f.complete();
  await until(f, r => r.status === "recovery-required");
  const candidate = path.join(f.root, "prometheus-login-recovery", f.attempt, "candidate.json");
  assert.equal(fs.statSync(candidate).mode & 0o777, 0o600);
  const result = await loginCommand(f.root, "site", "preserve");
  assert.equal(result.cleanupComplete, true);
  assert.equal(f.state().closed, true);
  assert.equal(fs.existsSync(candidate), true);
});

test("concurrent cancellation and preservation dispatch only one browser release", async t => {
  const f = await fixture(t, { outcome: "inconclusive" });
  await f.open();
  await f.complete();
  await until(f, result => result.status === "recovery-required");
  await Promise.all([loginCommand(f.root, "site", "cancel"), loginCommand(f.root, "site", "preserve")]);
  const result = await until(f, result => result.cleanupComplete);
  assert.equal(f.releaseCount(), 1);
  const intent = readLoginAttempt(f.root, f.attempt).cleanupIntent;
  assert.ok(["cancel", "preserve"].includes(intent));
  assert.equal(result.status, intent === "cancel" ? "cancelled" : "recovery-required");
});

test("physically installed live worker verifies and publishes reusable authentication", { timeout: 30000 }, async t => {
  const f = await fixture(t, { installed: true });
  await f.open();
  await f.complete();
  const result = await until(f, r => r.cleanupComplete);
  assert.equal(result.status, "verified");
  const runtime = path.join(f.root, "prometheus-browser");
  const worker = new BrowserWorker({ server: path.join(runtime, "opencode-playwright-mcp.mjs"),
    configDir: f.root, sessionID: "installed-new-conversation",
    environment: {
      NODE_OPTIONS: `--import=${new URL("./browser_protected_login_preload.mjs", import.meta.url).href}`,
      PROMETHEUS_TEST_BROWSER_SERVER: path.join(runtime, "opencode-playwright-mcp.mjs"),
    } });
  try {
    const navigation = await worker.call("browser_navigate", { url: `${protectedOrigin}/`, humanize: false });
    assert.equal(navigation.isError, undefined, JSON.stringify(navigation));
    assert.match(JSON.stringify(await worker.call("browser_snapshot", {})), /Private task verified after restoration/);
  } finally { await worker.close(); }
  assert.deepEqual(installProfile("status", { root: f.root }).drift, []);
  t.diagnostic("Physically installed login worker and task package restored private fixture access after original-browser release. Human/native Chrome approval was simulated.");
});

test("native completion observes result events and terminal status survives worker exit", async t => {
  const f = await fixture(t, { native: true });
  await f.open();
  const context = { sessionID: "conversation-A", signal: new AbortController().signal };
  const options = { configDir: f.root, authority: { authorize() { assert.fail("unexpected fallback"); } } };
  const result = await executeNativeLogin({ action: "complete", name: "site" }, context, options);
  assert.equal(result.status, "verified");
  assert.equal(result.cleanupComplete, true);
  assert.equal((await executeNativeLogin({ action: "status", name: "site" }, context, options)).status, "verified");
  assert.equal(f.state().captures, 1);
});

test("native cancellation prevents late candidate publication and preserves source browser", async t => {
  let resume, began;
  const gate = new Promise(resolve => { resume = resolve; });
  const entered = new Promise(resolve => { began = resolve; });
  const f = await fixture(t, { native: true, verificationGate: gate, onVerification: began });
  await f.open();
  const controller = new AbortController();
  const pending = executeNativeLogin({ action: "complete", name: "site" },
    { sessionID: "conversation-A", signal: controller.signal },
    { configDir: f.root, authority: { authorize() { assert.fail("unexpected fallback"); } } });
  try {
    await entered;
    controller.abort();
    await assert.rejects(pending);
    const result = await until(f, result => result.status === "recovery-required");
    assert.equal(result.statePublished, false);
    assert.equal(f.state().closed, false);
    assert.equal(f.state().captures, 1);
  } finally { resume(); }
  assert.equal(readRecord(f.root, "site"), null);
});
