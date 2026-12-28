import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fork } from "node:child_process";
import { executeNativeLogin } from "../../scripts/opencode-browser-native.mjs";
import { startLogin, readProtectedResult, writeProtectedResult } from "../../scripts/opencode-browser-login.mjs";
import { readLoginAttempt, publicLoginAttempt, writeLoginAttempt } from "../../scripts/opencode-browser-login-recovery.mjs";
import { randomUUID } from "node:crypto";
import { saveState } from "../../scripts/opencode-browser-state.mjs";

for (const [name, operation, reason, httpStatus] of [
  ["reset", "page_goto", "connection_reset"],
  ["lost", "page_goto", "connection_reset"],
  ["inspect", "inspect_denial", "context_destroyed", 200],
  ["dns", "page_goto", "dns_failed"],
  ["refused", "page_goto", "connection_refused"],
  ["certificate", "page_goto", "certificate_rejected"],
  ["closed", "page_goto", "browser_closed"],
  ["timeout", "page_goto", "operation_timeout"],
  ["cancel", "page_goto", "cancelled"],
  ["interrupt", "page_goto", "cancelled"],
  ["deadline", "page_goto", "deadline_exceeded"],
  ["denied", "inspect_denial", "http_error", 403],
  ["challenge", "inspect_denial", "challenge", 200],
  ["snapshot", "capture_reference", "snapshot_failed", 200],
  ["cleanup", "page_goto", "connection_reset"],
  ["proxy", "verify_route", "proxy_failed", 200],
  ["relay", "verify_route", "proxy_failed", 200],
  ["unknown", "page_goto", "unknown"],
]) {
  test(`managed worker reports ${name} to native start and status`, async t => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "prep-"));
    t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(configDir, "prometheus-browser.json"), '{"routing":"managed","channel":"chromium"}');
    const controller = new AbortController();
    let reply;
    const context = { sessionID: "test-owner", signal: controller.signal };
    const start = (opts, { signal }) => startLogin(opts, {
      signal,
      fork: (_, args, options) => {
        const child = fork(new URL("./login_preparation_worker.mjs", import.meta.url), args,
          { ...options, stdio: ["ignore", "pipe", "ignore", "ipc"], execArgv: [], serialization: "json" });
        if (name === "interrupt") child.stdout.once("data", () => controller.abort(new Error("secret-marker")));
        child.once("message", message => { reply = message; });
        return child;
      },
    });
    const origin = "https://fixture.invalid";
    saveState({ configDir, name, origins: [origin], storageState: { cookies: [], origins: [] },
      verification: { method: "user-confirmed" } });
    const saved = path.join(configDir, "prometheus-sessions", `${name}.json`);
    const previous = fs.readFileSync(saved);
    const error = await executeNativeLogin({ action: "start", name, url: origin, origins: [origin] },
      context, { configDir, start }).then(() => assert.fail("preparation unexpectedly succeeded"), err => err);
    const receipt = readProtectedResult(configDir, name);
    const journal = publicLoginAttempt(readLoginAttempt(configDir, receipt.attempt));
    const events = fs.readFileSync(path.join(configDir, "events"), "utf8").trim().split("\n");
    const inspections = name === "snapshot" ? 2 : ["inspect", "challenge"].includes(name) ? 1 : 0;
    assert.deepEqual(events, ["goto", ...Array(inspections).fill("inspect"), "close", ...(reason === "proxy_failed" ? ["relay", "release"] : [])]);
    assert.deepEqual(fs.readFileSync(saved), previous);
    assert.equal(receipt.status, "capture-failed");
    assert.match(error.message, new RegExp(reason));
    assert.equal(error.diagnostic.failure.operation, operation);
    assert.equal(error.diagnostic.failure.reason, reason);
    assert.equal(error.diagnostic.attempt, receipt.attempt);
    if (name === "lost") assert.equal(reply, undefined);
    else assert.deepEqual(reply.diagnostic, error.diagnostic, "IPC must carry the diagnostic even when disk fallback works");
    assert.equal(error.diagnostic.failure.httpStatus, httpStatus);
    assert.ok(error.diagnostic.failure.elapsedMs >= 0);
    assert.ok(error.diagnostic.failure.timeoutMs > 0 && error.diagnostic.failure.timeoutMs <= 28000);
    assert.equal(error.diagnostic.humanLoginStarted, false);
    assert.equal(error.diagnostic.statePublished, false);
    assert.equal(error.diagnostic.captureConsumed, false);
    const cleanupFailed = name === "cleanup" || name === "relay";
    assert.equal(error.diagnostic.cleanupComplete, !cleanupFailed);
    if (cleanupFailed) {
      assert.equal(error.diagnostic.cleanupFailure.operation, name === "relay" ? "close_relay" : "close_reference");
      assert.equal(journal.ownership, "active");
      assert.equal(error.diagnostic.nextAction, "inspect_ownership");
    }
    if (name === "interrupt") assert.equal(controller.signal.aborted, true);
    if (name === "deadline") assert.ok(error.diagnostic.failure.timeoutMs <= 500);
    if (name === "snapshot") assert.equal(error.diagnostic.failure.timeoutMs, 2500);
    const status = await executeNativeLogin({ action: "status", name }, { sessionID: context.sessionID }, { configDir });
    for (const result of [status, receipt, journal]) {
      assert.deepEqual(result.failure, error.diagnostic.failure);
      assert.deepEqual(result.cleanupFailure, error.diagnostic.cleanupFailure);
      assert.equal(result.nextAction, error.diagnostic.nextAction);
    }
    if (name === "lost") {
      writeProtectedResult(configDir, name, { status: "opening", attempt: receipt.attempt });
      const recovered = await executeNativeLogin({ action: "status", name }, context, { configDir });
      assert.deepEqual(recovered.failure, error.diagnostic.failure);
      assert.doesNotMatch(JSON.stringify(recovered), /nativeCapability|fixture\.invalid/);
    }
    assert.doesNotMatch(JSON.stringify(readLoginAttempt(configDir, receipt.attempt)), /secret-marker/);
    assert.doesNotMatch(JSON.stringify([reply, error.message, error.diagnostic, status, journal]), /secret-marker|fixture\.invalid/);
  });
}

test("managed worker success opens one simulated human window and waits for its owner", async t => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "prep-"));
  const name = "success", origin = "https://fixture.invalid";
  const context = { sessionID: "test-owner" };
  let worker;
  t.after(() => {
    if (worker?.exitCode === null) worker.kill();
    fs.rmSync(configDir, { recursive: true, force: true });
  });
  const start = opts => startLogin(opts, {
    fork: (_, args, options) => worker = fork(new URL("./login_preparation_worker.mjs", import.meta.url), args,
      { ...options, execArgv: [] }),
  });
  const result = await executeNativeLogin({ action: "start", name, url: origin, origins: [origin] }, context, { configDir, start });
  assert.equal(result.status, "awaiting-user");
  assert.equal(result.attempt, readProtectedResult(configDir, name).attempt);
  assert.equal(readLoginAttempt(configDir, result.attempt).captureConsumed, false);
  assert.equal(fs.readFileSync(path.join(configDir, "events"), "utf8"), "goto\ninspect\ninspect\nclose\nhuman\n");
  await assert.rejects(executeNativeLogin({ action: "status", name }, { sessionID: "another" }, { configDir }), /another conversation/);
  const cancelled = await executeNativeLogin({ action: "cancel", name }, context, { configDir });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cleanupComplete, true);
});

test("managed proxy handoff failure does not echo the proxied endpoint or credentials", async () => {
  await assert.rejects(startLogin({ browser: { routing: "managed", proxy: { session: "site" } }, session: "site" }, {
    issueLoginHandoff: async () => { throw new Error("secret-marker https://fixture.invalid/private"); },
  }), error => {
    assert.match(error.message, /proxy handoff/);
    assert.doesNotMatch(error.message, /secret-marker|fixture\.invalid/);
    return true;
  });
});

for (const [name, reason] of [["exit", "worker_exited"], ["stale", "worker_exited"], ["stall", "worker_timeout"],
  ["malformed", "invalid_response"], ["expired", "deadline_exceeded"]]) {
  test(`managed startup ${name} cannot invent a successful cleanup or borrow an attempt`, async t => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "prep-"));
    t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
    const origin = "https://fixture.invalid";
    await assert.rejects(startLogin({ configDir, name, browser: { routing: "managed", channel: "chromium" },
      url: origin, origins: [origin] }, {
      startupTimeoutMs: name === "stall" ? 100 : 10000,
      fork: (_, args, options) => fork(new URL("./login_preparation_worker.mjs", import.meta.url), args, { ...options, execArgv: [] }),
    }), error => {
      assert.equal(error.diagnostic.failure.reason, reason);
      assert.doesNotMatch(error.message, /secret-marker/);
      if (name !== "expired") {
        assert.equal(error.diagnostic.cleanupComplete, false);
        assert.equal(error.diagnostic.statePublished, undefined);
        assert.equal(error.diagnostic.humanLoginStarted, undefined);
      }
      return true;
    });
    assert.equal(fs.existsSync(path.join(configDir, "events")), false);
  });
}

test("old failures still round trip and untrusted diagnostic extensions do not escape", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prep-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const attempt = randomUUID();
  const failure = { phase: "reference-navigation", code: "http_denied", httpStatus: 403 };
  const record = { attempt, name: "site", status: "capture-failed", failure, ownership: "released",
    cleanupComplete: true, captureConsumed: false };
  writeProtectedResult(root, "site", record);
  writeLoginAttempt(root, attempt, record);
  assert.deepEqual(readProtectedResult(root, "site").failure, failure);
  assert.deepEqual(publicLoginAttempt(readLoginAttempt(root, attempt)).failure, failure);
  const extended = { ...failure, operation: "inspect_denial", elapsedMs: 15, timeoutMs: 2000, reason: "http_error",
    browserCode: "secret-marker", stack: "secret-marker" };
  writeProtectedResult(root, "site", { ...record, phase: "secret-marker", failure: extended, nextAction: "secret-marker" });
  assert.doesNotMatch(JSON.stringify(readProtectedResult(root, "site")), /secret-marker/);
  writeLoginAttempt(root, attempt, { failure: { ...extended, elapsedMs: -1 } });
  assert.throws(() => readLoginAttempt(root, attempt), /invalid login recovery journal/);
});
