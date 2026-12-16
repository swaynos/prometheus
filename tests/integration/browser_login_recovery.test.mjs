import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  writeLoginAttempt, readLoginAttempt, retainLoginProfile, listLoginAttempts, discardLoginAttempt,
} from "../../scripts/opencode-browser-login-recovery.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lr-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const attempt = randomUUID();
  const active = path.join(root, "prometheus-logins", "profiles");
  fs.mkdirSync(active, { recursive: true, mode: 0o700 });
  const profile = fs.mkdtempSync(path.join(active, "login-"));
  fs.writeFileSync(path.join(profile, "private-fixture-state"), "do-not-expose", { mode: 0o600 });
  writeLoginAttempt(root, attempt, { name: "site", status: "opening", ownership: "active",
    captureConsumed: false, cleanupComplete: false });
  const retain = () => {
    retainLoginProfile(root, attempt, profile);
    writeLoginAttempt(root, attempt, { status: "capture-failed", cleanupComplete: true });
  };
  return { root, attempt, profile, retain };
}

test("retained profile is private, separate from active ownership, and metadata does not expose its values", t => {
  const f = fixture(t);
  f.retain();
  const retained = path.join(f.root, "prometheus-login-recovery", f.attempt, "profile");
  assert.equal(fs.existsSync(f.profile), false);
  assert.equal(fs.readFileSync(path.join(retained, "private-fixture-state"), "utf8"), "do-not-expose");
  const rows = listLoginAttempts(f.root);
  assert.equal(rows[0].profileRetained, true);
  assert.equal(rows[0].captureConsumed, false);
  assert.doesNotMatch(JSON.stringify(rows), /do-not-expose|private-fixture-state/);
  for (const file of ["prometheus-login-recovery", `prometheus-login-recovery/${f.attempt}`]) {
    assert.equal(fs.statSync(path.join(f.root, file)).mode & 0o777, 0o700);
  }
});

test("capture intent survives restart and cannot be reset, including after retention", t => {
  const f = fixture(t);
  writeLoginAttempt(f.root, f.attempt, { status: "capturing", captureConsumed: true });
  const read = JSON.parse(execFileSync(process.execPath, [
    path.resolve("scripts/opencode-browser-login.mjs"), "recovery-status", "--config-dir", f.root, "--attempt", f.attempt,
  ], { encoding: "utf8" }));
  assert.equal(read.captureConsumed, true);
  assert.equal(read.cleanupComplete, false);
  assert.throws(() => writeLoginAttempt(f.root, f.attempt, { captureConsumed: false }), /cannot be reset/);
  f.retain();
  assert.equal(readLoginAttempt(f.root, f.attempt).captureConsumed, true);
});

test("discard requires the exact closed attempt and preserves unrelated recovery material", t => {
  const f = fixture(t);
  assert.throws(() => discardLoginAttempt(f.root, f.attempt, "site"), /fully released/);
  f.retain();
  assert.throws(() => discardLoginAttempt(f.root, f.attempt, "another"), /matching/);
  const profile = path.join(f.root, "prometheus-login-recovery", f.attempt, "profile");
  fs.symlinkSync("fixture-host-123", path.join(profile, "SingletonLock"));
  assert.throws(() => discardLoginAttempt(f.root, f.attempt, "site"), /ownership lock/);
  fs.unlinkSync(path.join(profile, "SingletonLock"));
  const result = discardLoginAttempt(f.root, f.attempt, "site");
  assert.equal(result.ownership, "discarded");
  assert.equal(fs.existsSync(profile), false);
  assert.throws(() => discardLoginAttempt(f.root, f.attempt, "site"), /fully released/);
});

test("unsafe journals and recovery roots fail closed without following links", t => {
  const f = fixture(t);
  const journal = path.join(f.root, "prometheus-login-recovery", f.attempt, "attempt.json");
  fs.chmodSync(journal, 0o644);
  assert.throws(() => readLoginAttempt(f.root, f.attempt), /unsafe/);
  fs.chmodSync(journal, 0o600);
  const value = JSON.parse(fs.readFileSync(journal));
  value.failure = { phase: "private-fixture-secret", code: "operation_failed" };
  fs.writeFileSync(journal, JSON.stringify(value));
  assert.throws(() => listLoginAttempts(f.root), /invalid/);
  assert.throws(() => readLoginAttempt(f.root, "../escape"), /invalid/);
});
