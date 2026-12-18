import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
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
  installed = false, verificationGate, onVerification, challenge = false } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nl-"));
  fs.writeFileSync(path.join(root, "prometheus-browser.json"), JSON.stringify({ routing: "managed", channel: "chromium" }), { mode: 0o600 });
  if (installed) installProfile("install", { root, quiescent: true });
  const helper = installed
    ? await import(pathToFileURL(path.join(root, "prometheus-browser", "opencode-browser-login.mjs")).href)
    : { serveProtectedLogin };
  const attempt = randomUUID();
  writeProtectedResult(root, "site", { status: "opening", name: "site", attempt });
  let human = null, source, launches = 0, captures = 0, disconnects = 0, closed = false, releases = 0;
  let verifiedWhileOriginalOpen = false;
  const install = async context => {
    if (!ephemeral) return installProtectedFixture(context);
    await context.route("**/*", route => new URL(route.request().url()).origin === protectedOrigin
      ? route.fulfill({ contentType: "text/html", body: protectedHTML.replace("localStorage.getItem", "sessionStorage.getItem") })
      : route.abort("blockedbyclient"));
  };
  const engine = {
    executablePath: (...args) => chromium.executablePath(...args),
    launch: async options => {
      launches++;
      const browser = await chromium.launch(options);
      const original = browser.newContext.bind(browser);
      browser.newContext = async options => {
        const context = await original(options);
        await install(context);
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
  const opts = { configDir: root, name: "site", url: `${protectedOrigin}/`, origins: [protectedOrigin],
    captureSessionStorage: ephemeral,
    browser: { routing: "managed", channel: "chromium" },
    ...(native ? { nativeSessionID: "conversation-A", nativeCapability: "private-native-capability" } : {}) };
  const open = () => helper.serveProtectedLogin(opts, {
    chromium: engine,
    installedChromeExecutable: () => "/fixture/Google Chrome",
    observeLoginAccount: observeAccount,
    startProtectedLogin: async () => {
      assert.equal(launches, 1, "reference must finish before human login");
      human = await chromium.launch({ headless: true, channel: "chromium" });
      const context = await human.newContext();
      await install(context);
      source = await context.newPage();
      await source.goto(`${protectedOrigin}/`);
      await source.evaluate(ephemeral => { (ephemeral ? sessionStorage : localStorage).setItem("authenticated", "private-fixture-state"); }, ephemeral);
      await source.reload(); // Simulated human authentication, before handback.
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
      try { return await verifyLoginCandidate({ ...parameters, observeAccount }); }
      catch (error) { if (!parameters.signal?.aborted) t.diagnostic(error.stack); throw error; }
    },
  });
  t.after(async () => {
    await human?.close();
    try { await loginCommand(root, "site", "cancel"); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, attempt, open, source: () => source, state: () => ({ closed, captures, disconnects, verifiedWhileOriginalOpen }),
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
