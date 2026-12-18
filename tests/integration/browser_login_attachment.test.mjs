import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { assertLoginProcess, openLoginDebugSettings, waitForLoginEndpoint, readLoginEndpoint, attachLoginBrowser, loginSettingsScript } from "../../scripts/opencode-browser-login-attachment.mjs";
import { startProtectedLogin, installedChromeExecutable } from "../../scripts/opencode-browser-login-profile.mjs";
import { chromium } from "playwright";

const identity = { pid: 4242, executable: "/test/Google Chrome", profileDir: "/private/dedicated/login-abc" };
test("dedicated browser process identity rejects PID reuse, helper, and another profile", async () => {
  for (const command of [
    "/test/Google Chrome --user-data-dir=/private/dedicated/login-other",
    "/test/Google Chrome --user-data-dir=/private/dedicated/login-abc --type=renderer",
    "/other/Google Chrome --user-data-dir=/private/dedicated/login-abc",
  ]) await assert.rejects(assertLoginProcess(identity, { execute: async () => ({ stdout: command }) }), /identity changed/);
  await assertLoginProcess(identity, { execute: async () => ({ stdout: "/test/Google Chrome --user-data-dir=/private/dedicated/login-abc --new-window" }) });
});

test("settings target an owned PID and never operate native permission controls", async () => {
  let assertions = 0;
  await openLoginDebugSettings(identity, {
    platform: "darwin", assertProcess: async () => { assertions++; },
    execute: async (_executable, args) => {
      const script = args.at(-1);
      assert.match(script, /descriptorWithProcessIdentifier\(4242\)/);
      assert.match(script, /chrome:\/\/inspect\/#remote-debugging/);
      assert.doesNotMatch(script, /keystroke|click|Allow|reload|location|System Events|Google Chrome/);
      return { stdout: '{"opened":true}' };
    },
  });
  assert.equal(assertions, 2);
  await assert.rejects(openLoginDebugSettings(identity, { platform: "linux", assertProcess: async () => {} }), /not qualified/);
});

test("endpoint observation is profile-specific, event-driven, abortable, and rejects unsafe files", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-endpoint-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "DevToolsActivePort");
  assert.equal(readLoginEndpoint(dir), null);
  const waiting = waitForLoginEndpoint({ ...identity, profileDir: dir }, { assertProcess: async () => {} });
  fs.writeFileSync(file, "9229\n/devtools/browser\n");
  assert.equal(await waiting, 9229);
  fs.writeFileSync(file, "9229\n/devtools/page/arbitrary\n");
  assert.throws(() => readLoginEndpoint(dir), /invalid/);
  fs.unlinkSync(file);
  const controller = new AbortController();
  const pending = waitForLoginEndpoint({ ...identity, profileDir: dir }, { signal: controller.signal, assertProcess: async () => {} });
  controller.abort();
  await assert.rejects(pending, /interrupted/);
  fs.symlinkSync(path.join(dir, "unrelated"), file);
  assert.throws(() => readLoginEndpoint(dir), /unsafe/);
});

test("one native connection request waits for Chrome approval and disconnects only the client", async () => {
  let approved, connected = 0, disconnected = 0;
  const approval = new Promise(resolve => { approved = resolve; });
  const context = {};
  const phases = [];
  const pending = attachLoginBrowser(identity, {
    assertProcess: async () => {}, openSettings: async () => {}, waitEndpoint: async () => 9229,
    readTarget: () => ({ port: 9229, endpoint: "/devtools/browser" }),
    execute: async () => ({ stdout: "p4242\n" }),
    onPhase: phase => phases.push(phase),
    chromium: { connectOverCDP: async (endpoint, options) => {
      connected++;
      assert.equal(endpoint, "ws://127.0.0.1:9229/devtools/browser");
      assert.deepEqual(options, { noDefaults: true, timeout: 0 });
      await approval;
      return { contexts: () => [context], close: async () => { disconnected++; } };
    } },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connected, 1);
  assert.equal(disconnected, 0);
  assert.equal(phases.at(-1), "awaiting-debug-approval");
  approved();
  const connection = await pending;
  assert.equal(connection.context, context);
  await connection.disconnect();
  assert.equal(disconnected, 1);
});

test("live profile capture preserves original browser and consumed capture cannot repeat", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "live-profile-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const child = new EventEmitter();
  child.pid = 4242; child.exitCode = null; child.signalCode = null;
  let killed = 0, attached = 0, disconnected = 0, durable = false;
  child.kill = () => { killed++; child.exitCode = 0; child.emit("exit"); return true; };
  const profile = await startProtectedLogin({ configDir: root, url: "https://login.example/",
    origins: ["https://login.example"], executable: "/test/Google Chrome" }, {
    spawn: () => { queueMicrotask(() => child.emit("spawn")); return child; },
    attachLoginBrowser: async () => { attached++; return { context: {}, disconnect: async () => { disconnected++; } }; },
  });
  const capture = { userConfirmed: true, beforeCapture: () => { durable = true; }, inspect: async () => {
    assert.equal(durable, true);
    assert.equal(killed, 0);
    return { candidate: true };
  } };
  await assert.rejects(profile.captureLive({ ...capture, userConfirmed: false }), /explicit human/);
  assert.deepEqual(await profile.captureLive(capture), { candidate: true });
  assert.equal(disconnected, 1);
  assert.equal(killed, 0);
  await assert.rejects(profile.captureLive(capture), /consumed/);
  assert.equal(attached, 1);
  await profile.cancel();
  profile.dispose();
});

test("rejected native attachment preserves Chrome and cannot request another connection automatically", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "refused-profile-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const child = new EventEmitter();
  child.pid = 4242; child.exitCode = null; child.signalCode = null;
  let requests = 0, killed = 0, consumed = 0;
  child.kill = () => { killed++; child.exitCode = 0; child.emit("exit"); return true; };
  const profile = await startProtectedLogin({ configDir: root, url: "https://login.example/",
    origins: ["https://login.example"], executable: "/test/Google Chrome" }, {
    spawn: () => { queueMicrotask(() => child.emit("spawn")); return child; },
    attachLoginBrowser: async () => { requests++; throw new Error("synthetic native rejection"); },
  });
  const capture = { userConfirmed: true, beforeCapture: () => { consumed++; }, inspect: async () => assert.fail("no state extraction before approval") };
  await assert.rejects(profile.captureLive(capture), /synthetic native rejection/);
  assert.equal(killed, 0);
  assert.equal(consumed, 0);
  await assert.rejects(profile.captureLive(capture), /not eligible/);
  assert.equal(requests, 1);
  await profile.cancel();
  profile.dispose();
});

test("late native approval after interruption only disconnects and never exposes a context", async () => {
  let approve, requests = 0, contextReads = 0, disconnected = 0;
  const controller = new AbortController();
  const approval = new Promise(resolve => { approve = resolve; });
  const operation = attachLoginBrowser(identity, {
    chromium: { connectOverCDP: () => { requests++; return approval; } },
    signal: controller.signal, assertProcess: async () => {}, openSettings: async () => {},
    waitEndpoint: async () => 9229, readTarget: () => ({ port: 9229, endpoint: "/devtools/browser" }),
    execute: async () => ({ stdout: "p4242\n" }),
  });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(operation, /did not complete/);
  approve({ contexts: () => { contextReads++; return [{}]; }, close: async () => { disconnected++; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 1);
  assert.equal(contextReads, 0);
  assert.equal(disconnected, 1);
});

test("actual ordinary Chrome accepts PID-specific settings tab without changing personal Chrome", {
  skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome" || process.platform !== "darwin", timeout: 30000,
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-settings-"));
  const executable = installedChromeExecutable();
  const child = spawn(executable, [`--user-data-dir=${root}`, "--no-first-run", "--no-default-browser-check", "--new-window", "about:blank"], { stdio: "ignore" });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = new Promise(resolve => child.once("exit", resolve));
      child.kill("SIGTERM"); await exit;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  const own = { pid: child.pid, profileDir: root, executable };
  // Wait only for the test process to expose its first window, never a login.
  // This synthetic startup check does not enable debugging or accept permission.
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const deadline = Date.now() + 10000;
  let lastError;
  for (;;) {
    try {
      const { stdout } = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", loginSettingsScript(child.pid, { probe: true })], { timeout: 6000 });
      if (JSON.parse(stdout).windows === 1) break;
    } catch (error) { lastError = error.message; }
    if (Date.now() > deadline) assert.fail(`dedicated synthetic window failed to open: ${lastError}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await openLoginDebugSettings(own);
  await assertLoginProcess(own);
  assert.equal(readLoginEndpoint(root), null, "opening settings must not enable debugging");
  t.diagnostic("Actual ordinary Chrome settings opened by exact PID; no debugging enabled and no native approval operated.");
});

test("actual CDP client disconnect preserves owned Chrome and its existing document", {
  skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome" || process.platform !== "darwin", timeout: 30000,
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disconnect-fixture-"));
  const executable = installedChromeExecutable();
  const child = spawn(executable, [`--user-data-dir=${root}`, "--headless", "--remote-debugging-port=0",
    "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore" });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  t.after(async () => {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      const exit = new Promise(resolve => child.once("exit", resolve));
      child.kill("SIGTERM"); await exit;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  const own = { pid: child.pid, profileDir: root, executable };
  const connection = await attachLoginBrowser(own, { chromium, signal: controller.signal, openSettings: async () => {} });
  const page = connection.context.pages()[0];
  await page.evaluate(() => { window.fixtureMarker = "original-document"; });
  const identity = await page.evaluate(() => performance.timeOrigin);
  await connection.disconnect();
  await assertLoginProcess(own);
  const second = await attachLoginBrowser(own, { chromium, signal: controller.signal, openSettings: async () => {} });
  assert.equal(await second.context.pages()[0].evaluate(() => window.fixtureMarker), "original-document");
  assert.equal(await second.context.pages()[0].evaluate(() => performance.timeOrigin), identity);
  await second.disconnect();
  t.diagnostic("Actual installed Chrome process and document survived CDP disconnect. Startup debugging was synthetic; native consent is a separate manual qualification.");
});
