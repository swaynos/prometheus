import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import {
  ordinaryLoginArguments, startProtectedLogin, installedChromeExecutable, macLoginContentWindows, macLoginWindowClosed,
} from "../../scripts/opencode-browser-login-profile.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "protected-login-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 4242;
  child.kill = () => { child.exitCode = 0; child.emit("exit", 0, null); return true; };
  let launched;
  return {
    root, child,
    get launched() { return launched; },
    spawn(executable, args, options) {
      launched = { executable, args, options };
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
    close() { child.exitCode = 0; child.emit("exit", 0, null); },
  };
}
const options = root => ({
  configDir: root, url: "https://login.example/", origins: ["https://login.example"], executable: "/test/Google Chrome",
});

test("Roblox-style human launch never enables debugging, headless or automation", () => {
  const args = ordinaryLoginArguments({ profileDir: "/dedicated/profile", url: "https://www.roblox.com/login" });
  assert.ok(args.includes("--new-window"));
  assert.ok(args.includes("--user-data-dir=/dedicated/profile"));
  assert.ok(args.includes("https://www.roblox.com/login"));
  assert.doesNotMatch(args.join(" "), /remote-debugging|enable-automation|headless|AutomationControlled|no-sandbox/);
  assert.throws(() => ordinaryLoginArguments({ profileDir: "/x", url: "http://example.com" }), /HTTPS/);
  assert.throws(() => ordinaryLoginArguments({ profileDir: "/x", url: "https://example.com", proxyServer: "http://user:pass@proxy.example:80" }), /owned loopback relay/);
});

test("single confirmation authorizes capture only after ordinary Chrome exits", async t => {
  const f = fixture(t);
  const login = await startProtectedLogin(options(f.root), { spawn: f.spawn });
  assert.equal(login.status().phase, "awaiting-human");
  let launches = 0, closed = 0;
  const engine = { launchPersistentContext: async (profile, launch) => {
    launches++;
    assert.equal(launch.channel, "chrome");
    assert.equal(launch.headless, true);
    assert.ok(f.launched.args.includes(`--user-data-dir=${profile}`));
    assert.equal(fs.statSync(profile).mode & 0o777, 0o700);
    return { close: async () => { closed++; } };
  } };
  const capture = { userConfirmed: true, chromium: engine, inspect: async () => ({ authenticated: true }) };
  await assert.rejects(login.capture({ ...capture, userConfirmed: false }), /explicit human/);
  await assert.rejects(login.capture(capture), /close the dedicated/);
  assert.equal(launches, 0);
  assert.throws(() => login.dispose(), /still owned/);
  f.close();
  assert.equal(login.status().phase, "awaiting-confirmation");
  assert.deepEqual(await login.capture(capture), { authenticated: true });
  assert.equal(closed, 1);
  assert.equal(login.status().phase, "captured");
  await assert.rejects(login.capture(capture), /already been consumed/);
  assert.equal(launches, 1);
  login.dispose();
  assert.equal(login.status().phase, "closed");
});

test("a failed or unauthenticated capture cannot silently reopen again", async t => {
  for (const fail of [false, true]) {
    const f = fixture(t);
    const login = await startProtectedLogin(options(f.root), { spawn: f.spawn });
    f.close();
    const capture = {
      userConfirmed: true,
      chromium: { launchPersistentContext: async () => {
        if (fail) throw new Error("fixture launch failure");
        return { close: async () => {} };
      } },
      inspect: async () => ({ authenticated: false }),
    };
    if (fail) await assert.rejects(login.capture(capture), /fixture launch failure/);
    else assert.deepEqual(await login.capture(capture), { authenticated: false });
    assert.equal(login.status().phase, fail ? "capture-failed" : "not-captured");
    await assert.rejects(login.capture(capture), /already been consumed/);
    login.dispose();
  }
});

test("profiles remain separate and existing unsafe roots are rejected", async t => {
  const f = fixture(t);
  const first = await startProtectedLogin(options(f.root), { spawn: f.spawn });
  const firstDir = f.launched.args.find(arg => arg.startsWith("--user-data-dir="));
  const second = await startProtectedLogin(options(f.root), { spawn: f.spawn });
  assert.notEqual(f.launched.args.find(arg => arg.startsWith("--user-data-dir=")), firstDir);
  f.close();
  first.dispose();
  second.dispose();
  const root = path.join(f.root, "prometheus-logins");
  fs.chmodSync(root, 0o755);
  await assert.rejects(startProtectedLogin(options(f.root), { spawn: f.spawn }), /owner-only/);
});

test("failed capture browser close preserves the profile and unresolved ownership", async t => {
  const f = fixture(t);
  const login = await startProtectedLogin(options(f.root), { spawn: f.spawn });
  f.close();
  await assert.rejects(login.capture({
    userConfirmed: true,
    chromium: { launchPersistentContext: async () => ({ close: async () => { throw new Error("close failed"); } }) },
    inspect: async () => ({ authenticated: true }),
  }), /close failed/);
  assert.throws(() => login.dispose(), /still owned/);
  assert.equal(login.status().phase, "capturing");
  assert.ok(fs.existsSync(f.launched.args.find(arg => arg.startsWith("--user-data-dir=")).slice("--user-data-dir=".length)));
});

test("capture interruption closes its context and never authorizes another launch", async t => {
  const f = fixture(t);
  const login = await startProtectedLogin(options(f.root), { spawn: f.spawn });
  f.close();
  const controller = new AbortController();
  let launched = 0, closed = 0, finishInspection;
  const inspection = new Promise(resolve => { finishInspection = resolve; });
  let began;
  const started = new Promise(resolve => { began = resolve; });
  const capture = {
    userConfirmed: true, signal: controller.signal,
    chromium: { launchPersistentContext: async () => {
      launched++;
      return { close: async () => { closed++; finishInspection({ authenticated: true }); } };
    } },
    inspect: () => { began(); return inspection; },
  };
  const pending = login.capture(capture);
  await started;
  controller.abort();
  await assert.rejects(pending, /capture interrupted/);
  assert.ok(closed >= 1);
  await assert.rejects(login.capture(capture), /already been consumed/);
  assert.equal(launched, 1);
  login.dispose();
});

test("macOS closure excludes only small utility windows, retaining minimized and off-screen documents", () => {
  const window = (Width, Height, extra = {}) => ({
    kCGWindowOwnerPID: 4242, kCGWindowLayer: 0, kCGWindowBounds: { Width, Height }, ...extra,
  });
  assert.equal(macLoginContentWindows([window(1440, 30), window(64, 64)], 4242), false);
  assert.equal(macLoginContentWindows([window(1200, 800, { kCGWindowIsOnscreen: false })], 4242), true);
  assert.equal(macLoginContentWindows([window(1200, 800, { kCGWindowOwnerPID: 100 })], 4242), false);
  assert.equal(macLoginContentWindows([{ kCGWindowOwnerPID: 4242, kCGWindowLayer: 0 }], 4242), null);
  assert.equal(macLoginContentWindows(null, 4242), null);
});

test("macOS only finishes the owned leftover process after confirmed handback and positive window closure", async t => {
  const f = fixture(t);
  let inspected = 0, closed = false;
  const login = await startProtectedLogin(options(f.root), { spawn: f.spawn, platform: "darwin",
    macLoginWindowClosed: async pid => { assert.equal(pid, f.child.pid); inspected++; return closed; } });
  await assert.rejects(login.confirmClosed({ userConfirmed: false }), /explicit human/);
  assert.equal(inspected, 0);
  assert.equal(await login.confirmClosed({ userConfirmed: true }), false);
  assert.equal(f.child.exitCode, null);
  closed = true;
  assert.equal(await login.confirmClosed({ userConfirmed: true }), true);
  assert.equal(f.child.exitCode, 0);
  assert.equal(login.status().phase, "awaiting-confirmation");
  login.dispose();
});

test("real macOS window metadata probe runs without Chrome automation or screenshots", {
  skip: process.platform !== "darwin",
}, async () => {
  assert.equal(await macLoginWindowClosed(process.pid), true);
});

test("real installed Chrome can reopen capture profile and distinguish persisted from lost state", {
  skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome",
}, async t => {
  const f = fixture(t);
  const executable = installedChromeExecutable();
  const login = await startProtectedLogin({ ...options(f.root), executable }, { spawn: f.spawn });
  // Seed headlessly. This validates actual profile persistence/capture, not a
  // human login or the third-party Roblox experience.
  const profile = f.launched.args.find(arg => arg.startsWith("--user-data-dir=")).slice("--user-data-dir=".length);
  const seed = await chromium.launchPersistentContext(profile, { channel: "chrome", executablePath: executable, headless: true,
    ignoreDefaultArgs: ["--use-mock-keychain", "--password-store=basic"] });
  try {
    await seed.addCookies([{ name: "persisted", value: "private-fixture-cookie", url: "https://login.example", expires: Math.floor(Date.now() / 1000) + 3600 }]);
    const page = seed.pages()[0];
    await page.route("https://login.example/**", route => route.fulfill({ body: "<p>fixture</p>" }));
    await page.goto("https://login.example/");
    await page.evaluate(() => sessionStorage.setItem("temporary", "private-session-value"));
  } finally { await seed.close(); }
  f.close();
  let captureVersion;
  const result = await login.capture({
    userConfirmed: true, chromium,
    inspect: async context => {
      captureVersion = context.browser().version();
      const cookies = await context.cookies("https://login.example/");
      const page = context.pages()[0];
      await page.route("https://login.example/**", route => route.fulfill({ body: "<p>fixture</p>" }));
      await page.goto("https://login.example/");
      const lost = await page.evaluate(() => sessionStorage.getItem("temporary") === null);
      return { authenticated: cookies.some(cookie => cookie.name === "persisted"), sessionStorageLost: lost };
    },
  });
  assert.deepEqual(result, { authenticated: true, sessionStorageLost: true });
  assert.match(captureVersion, /^\d+\./);
  t.diagnostic(`installed Chrome ${captureVersion}: persistent cookie survived; sessionStorage did not; no human login exercised`);
  login.dispose();
});
