import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium } from "playwright";
// Explicitly retained historical closed-profile coverage. Normal open-browser
// handoff is covered by browser_login_live and browser_login_attachment.
import { serveClosedProfileLogin as serveLogin, loginCommand } from "../../scripts/opencode-browser-login.mjs";
import { startProtectedLogin, installedChromeExecutable } from "../../scripts/opencode-browser-login-profile.mjs";
import { readRecord, saveState } from "../../scripts/opencode-browser-state.mjs";
import { BrowserWorker } from "../../scripts/opencode-browser-worker.mjs";
import { installProtectedFixture, protectedOrigin } from "./protected_login_fixture.mjs";
import { readLoginAttempt } from "../../scripts/opencode-browser-login-recovery.mjs";
import { profile } from "../../scripts/browser-profile.mjs";

async function fixture(t, { existing = false, referenceDenied = false, delayMs = 0, uncertainClose = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pl-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const browser = { routing: "managed", channel: "chromium" };
  if (uncertainClose) browser.proxy = { session: "fixture", strategy: "round-robin",
    pool: [{ id: "fixture", server: "http://127.0.0.1:9" }] };
  fs.writeFileSync(path.join(root, "prometheus-browser.json"), JSON.stringify(browser), { mode: 0o600 });
  const seedOld = () => saveState({
    configDir: root, name: "site", origins: [protectedOrigin],
    storageState: { cookies: [], origins: [] }, verification: { method: "user-confirmed" },
  });
  if (existing) seedOld();
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => { child.exitCode = 0; child.emit("exit", 0, null); };
  let profileDir;
  let humanArguments;
  let references = 0, captures = 0;
  let releases = 0, relaysClosed = 0;
  const engine = {
    executablePath: (...args) => chromium.executablePath(...args),
    launch: async options => {
      references++;
      assert.equal(child.exitCode, 0, "no automated reference traffic during human login");
      assert.equal(options.channel, "chromium");
      assert.equal(options.headless, true);
      const browser = await chromium.launch(options);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async options => {
        const context = await newContext(options);
        if (referenceDenied) await context.route("**/*", route => route.fulfill({ status: 403, body: "Denied" }));
        else await installProtectedFixture(context);
        return context;
      };
      return browser;
    },
    launchPersistentContext: async (directory, options) => {
      captures++;
      assert.equal(directory, profileDir);
      assert.equal(options.channel, "chrome");
      assert.equal(options.headless, true);
      const context = await chromium.launchPersistentContext(directory, options);
      await installProtectedFixture(context, { delayMs });
      if (uncertainClose) {
        const close = context.close.bind(context);
        context.close = async () => { await close(); throw new Error("fixture reports uncertain close"); };
      }
      return context;
    },
  };
  const handle = await serveLogin({
    configDir: root, name: "site", url: `${protectedOrigin}/`, origins: [protectedOrigin], browser,
    ...(uncertainClose ? { session: "fixture", handoffId: "fixture" } : {}),
  }, {
    chromium: engine,
    observeLoginAccount: async page => await page.locator("#private-task").isVisible()
      ? { state: "verified", accountDigest: "synthetic-recovery-account" } : { state: "logged-out" },
    ...(uncertainClose ? {
      joinLoginHelper: async () => ({ generation: 1, server: "http://127.0.0.1:9", credentials: null, release: () => { releases++; } }),
      verifySessionGeneration: () => {},
      createLocalProxyRelay: async () => ({ url: "http://127.0.0.1:9", getLastFailure: () => null, close: async () => { relaysClosed++; } }),
    } : {}),
    startProtectedLogin: options => startProtectedLogin(options, {
      spawn: (_executable, args) => {
        humanArguments = args;
        profileDir = args.find(arg => arg.startsWith("--user-data-dir=")).slice("--user-data-dir=".length);
        queueMicrotask(() => child.emit("spawn"));
        return child;
      },
    }),
  });
  t.after(() => uncertainClose ? handle.close().catch(() => {}) : handle.close());
  const closeHuman = async signedIn => {
    if (signedIn) {
      // Simulate completed human authentication in a real persistent Chrome
      // profile. This is not a real human or a live Roblox sign-in trial.
      const context = await chromium.launchPersistentContext(profileDir, {
        channel: "chrome", executablePath: installedChromeExecutable(), headless: true,
      });
      try {
        await installProtectedFixture(context);
        const page = context.pages()[0];
        await page.goto(`${protectedOrigin}/`);
        await page.evaluate(() => localStorage.setItem("authenticated", "private-fixture-state"));
      } finally { await context.close(); }
    }
    child.kill();
  };
  return {
    root, closeHuman, seedOld,
    humanArguments: () => humanArguments,
    counts: () => ({ references, captures }),
    ownership: () => ({ releases, relaysClosed }),
    complete: () => loginCommand(root, "site", "complete"),
  };
}

test("protected worker selects ordinary Chrome before sign-in without any automation launch", {
  skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome",
}, async t => {
  const f = await fixture(t);
  assert.doesNotMatch(f.humanArguments().join(" "), /remote-debugging|enable-automation|headless/);
  assert.deepEqual(f.counts(), { references: 0, captures: 0 });
  await assert.rejects(f.complete(), /close the dedicated login window/);
  assert.deepEqual(f.counts(), { references: 0, captures: 0 });
  await f.closeHuman(false);
  const cancelled = await loginCommand(f.root, "site", "cancel");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(readRecord(f.root, "site"), null);
});

test("one confirmation captures once and the saved session restores actual private task access in bundled Chromium", {
  skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome", timeout: 30000,
}, async t => {
  const f = await fixture(t);
  await f.closeHuman(true);
  const result = await f.complete();
  assert.equal(result.status, "saved");
  assert.equal(result.authentication, "verified");
  assert.deepEqual(f.counts(), { references: 2, captures: 1 });
  const replay = await f.complete();
  assert.equal(replay.attempt, result.attempt);
  assert.equal(replay.status, "saved");
  assert.deepEqual(f.counts(), { references: 2, captures: 1 });
  assert.doesNotMatch(JSON.stringify(result), /private-fixture-state/);
  const record = readRecord(f.root, "site");
  assert.ok(record.health.before);
  assert.ok(record.health.after);
  assert.ok(record.health.signals.healthySelectors.includes("#account-menu"));
  const worker = new BrowserWorker({
    server: path.resolve("scripts/opencode-playwright-mcp.mjs"), configDir: f.root, sessionID: "protected-restoration",
    environment: { NODE_OPTIONS: `--import=${new URL("./browser_protected_login_preload.mjs", import.meta.url).href}` },
  });
  t.after(() => worker.close());
  const text = result => result.content?.map(item => item.text).join("\n") || "";
  const navigation = await worker.call("browser_navigate", { url: `${protectedOrigin}/` });
  assert.equal(navigation.isError, undefined, text(navigation));
  const status = JSON.parse(text(await worker.call("browser_status", {})));
  assert.equal(status.role, "authenticated-task");
  assert.equal(status.configuredDistribution, "chromium");
  assert.equal(status.authentication.referenceMatch, "authenticated");
  assert.match(text(await worker.call("browser_snapshot", {})), /Private task verified after restoration/);
  t.diagnostic(`Protected worker captured once; fresh bundled Chromium ${status.browserVersion} restored private task access. Human phase was simulated.`);
});

test("lost authentication and stale concurrent capture preserve the previous saved record", {
  skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome", timeout: 30000,
}, async t => {
  for (const concurrent of [false, true]) {
    const f = await fixture(t, { existing: true });
    await f.closeHuman(concurrent);
    if (concurrent) f.seedOld();
    const previous = readRecord(f.root, "site");
    const result = await f.complete();
    assert.equal(result.status, concurrent ? "capture-failed" : "not-captured");
    assert.equal(readRecord(f.root, "site").generation, previous.generation);
    assert.deepEqual(f.counts(), { references: concurrent ? 2 : 1, captures: 1 });
    assert.equal((await f.complete()).attempt, result.attempt);
    assert.deepEqual(f.counts(), { references: concurrent ? 2 : 1, captures: 1 });
  }
});

for (const scenario of ["success", "crash", "recover", "installed-recover"]) test(`detached CLI worker ${scenario === "crash" ? "preserves consumed intent across a crash and refuses replay" : scenario.endsWith("recover") ? `recovers retained authentication only under fresh authorization without human sign-in (${scenario})` : "survives parent exit, captures once, and replays a terminal receipt"}`, {
  skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome", timeout: 30000,
}, async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "pl-detached-"));
  const marker = path.join(root, "human-process.json");
  const crash = scenario === "crash";
  let referenceDenied = scenario.endsWith("recover"), recoveryAttempt;
  fs.writeFileSync(path.join(root, "prometheus-browser.json"),
    JSON.stringify({ routing: "managed", channel: "chromium" }), { mode: 0o600 });
  let script = path.resolve("scripts/opencode-browser-login.mjs");
  if (scenario === "installed-recover") {
    try {
      profile("install", { root, quiescent: true });
      script = path.join(root, "prometheus-browser", "opencode-browser-login.mjs");
      assert.notEqual(fs.realpathSync(path.join(root, "prometheus-browser", "node_modules", "playwright")),
        fs.realpathSync(path.resolve("node_modules/playwright")));
    } catch (error) {
      fs.rmSync(root, { recursive: true, force: true });
      throw error;
    }
  }
  const cli = async action => JSON.parse((await promisify(execFile)(process.execPath,
    [new URL("./browser_legacy_recovery_cli_fixture.mjs", import.meta.url).pathname, action === "recover-no-authorization" ? "recover" : action, "--config-dir", root, "--name", "site",
      ...(action === "start" ? ["--url", `${protectedOrigin}/`, "--origin", protectedOrigin] : []),
      ...(action.startsWith("recover") ? ["--attempt", recoveryAttempt, ...(action === "recover" ? ["--authorize-capture"] : [])] : [])],
    { env: { ...process.env, DISPLAY: process.env.DISPLAY || ":fixture-must-not-open",
       NODE_OPTIONS: `--import=${new URL("./browser_protected_detached_preload.mjs", import.meta.url).href}`,
       PROMETHEUS_TEST_HUMAN_PROCESS: marker, PROMETHEUS_TEST_CAPTURE_CRASH: crash ? "1" : "0",
       PROMETHEUS_TEST_BROWSER_SERVER: script,
       PROMETHEUS_TEST_REFERENCE_DENIED: referenceDenied ? "1" : "0" }, timeout: 20000 })).stdout);
  t.after(async () => {
    await cli("cancel").catch(() => {});
    if (fs.existsSync(marker)) {
      try { process.kill(JSON.parse(fs.readFileSync(marker)).pid, "SIGTERM"); } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.equal((await cli("start")).status, "awaiting-user");
  const human = JSON.parse(fs.readFileSync(marker));
  assert.doesNotMatch(human.args.join(" "), /remote-debugging|headless|enable-automation/);
  assert.equal((await cli("pending")).status, "awaiting-human");
  // Closure is observed by the worker's child exit event, not login polling.
  process.kill(human.pid, "SIGTERM");
  // The CLI worker processes the exit before capture's explicit closure gate.
  const context = await chromium.launchPersistentContext(human.directory,
    { executablePath: installedChromeExecutable(), channel: "chrome", headless: true });
  try {
    await installProtectedFixture(context);
    const page = context.pages()[0];
    await page.goto(`${protectedOrigin}/`);
    await page.evaluate(() => localStorage.setItem("authenticated", "private-fixture-state"));
  } finally { await context.close(); }
  if (scenario.endsWith("recover")) {
    const failed = await cli("complete");
    assert.equal(failed.status, "capture-failed");
    assert.equal(failed.profileRetained, true);
    recoveryAttempt = failed.attempt;
    await assert.rejects(cli("recover-no-authorization"), /fresh explicit/);
    const humanMarker = fs.readFileSync(marker);
    referenceDenied = false;
    const recovered = await cli("recover");
    assert.equal(recovered.status, "saved");
    assert.equal(recovered.captureConsumed, true);
    assert.notEqual(recovered.attempt, recoveryAttempt);
    assert.equal(readLoginAttempt(root, recoveryAttempt).ownership, "transferred");
    assert.equal(readLoginAttempt(root, recoveryAttempt).captureConsumed, false);
    assert.equal(fs.readFileSync(marker).equals(humanMarker), true, "recovery must not spawn another human process");
    assert.equal((await cli("complete")).attempt, recovered.attempt);
    assert.equal(readRecord(root, "site").verification.method, "independent-restoration");
    return;
  }
  if (crash) {
    await assert.rejects(cli("complete"), /closed without a result|worker unavailable/);
    const receipt = JSON.parse(fs.readFileSync(path.join(root, "prometheus-login-results", "site.json")));
    assert.equal(receipt.status, "capturing");
    assert.equal(receipt.captureConsumed, true);
    assert.equal(readLoginAttempt(root, receipt.attempt).captureConsumed, true);
    assert.equal(fs.existsSync(human.directory), true);
    await assert.rejects(cli("start"), /ownership is unresolved/);
    await assert.rejects(cli("complete"), /no pending login/);
    assert.equal(readRecord(root, "site"), null);
    return;
  }
  const result = await cli("complete");
  assert.equal(result.status, "saved");
  assert.equal(result.cleanupComplete, true);
  assert.deepEqual(await cli("complete"), { version: 1, ...result });
  assert.equal(readRecord(root, "site").verification.method, "independent-restoration");
  assert.deepEqual(fs.readdirSync(path.join(root, "prometheus-logins", "profiles")), []);
  t.diagnostic("Detached CLI transport and real capture passed; the ordinary human process was simulated.");
});

test("denied reference reports bounded diagnostics without capture, replacement, or replay", {
  skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome", timeout: 30000,
}, async t => {
  const f = await fixture(t, { existing: true, referenceDenied: true });
  const previous = readRecord(f.root, "site").generation;
  await f.closeHuman(true);
  const result = await f.complete();
  assert.equal(result.status, "capture-failed");
  assert.equal(result.profileRetained, true, "a reference failure must preserve the completed login");
  const retained = path.join(f.root, "prometheus-login-recovery", result.attempt, "profile");
  assert.equal(fs.existsSync(retained), true);
  assert.equal(result.captureConsumed, false);
  // Test-only authorized inspection proves retention preserved actual Chrome
  // login storage, not merely an empty directory. Production never reopens it.
  const inspect = await chromium.launchPersistentContext(retained, {
    executablePath: installedChromeExecutable(), channel: "chrome", headless: true,
  });
  try {
    await installProtectedFixture(inspect);
    const page = inspect.pages()[0];
    await page.goto(`${protectedOrigin}/`);
    assert.equal(await page.evaluate(() => localStorage.getItem("authenticated") === "private-fixture-state"), true);
  } finally { await inspect.close(); }
  assert.deepEqual(result.failure, { phase: "reference-navigation", code: "http_denied", httpStatus: 403 });
  assert.deepEqual(f.counts(), { references: 1, captures: 0 });
  assert.equal(readRecord(f.root, "site").generation, previous);
  const replay = await f.complete();
  assert.deepEqual(replay.failure, result.failure);
  assert.deepEqual(f.counts(), { references: 1, captures: 0 });
});

test("capture waits for delayed authenticated application structure rather than declaring lost login at DOMContentLoaded", {
  skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome", timeout: 30000,
}, async t => {
  const f = await fixture(t, { delayMs: 600 });
  await f.closeHuman(true);
  const result = await f.complete();
  assert.equal(result.status, "saved");
  assert.equal(result.captureConsumed, true);
});

test("uncertain capture closure preserves the profile and holds proxy ownership instead of declaring cleanup", {
  skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome", timeout: 30000,
}, async t => {
  const f = await fixture(t, { existing: true, uncertainClose: true });
  const previous = readRecord(f.root, "site").generation;
  await f.closeHuman(true);
  const result = await f.complete();
  assert.equal(result.status, "capture-failed");
  assert.equal(result.cleanupComplete, false);
  assert.equal(result.statePublished, false);
  assert.equal(result.captureConsumed, true);
  assert.deepEqual(f.ownership(), { releases: 0, relaysClosed: 0 });
  assert.equal(readRecord(f.root, "site").generation, previous);
  assert.equal(fs.readdirSync(path.join(f.root, "prometheus-logins", "profiles")).length, 1);
});
