import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { saveLoginCandidate, readLoginCandidate, stageVerifiedLoginCandidate } from "../../scripts/opencode-browser-login-candidate.mjs";
import { writeLoginAttempt } from "../../scripts/opencode-browser-login-recovery.mjs";
import { readRecord, saveState } from "../../scripts/opencode-browser-state.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const attempt = randomUUID();
  writeLoginAttempt(root, attempt, { name: "site", status: "handoff-running", ownership: "active",
    captureConsumed: true, expectedGeneration: null });
  const captured = { origins: ["https://example.com"], checkUrl: "https://example.com/",
    storageState: { cookies: [], origins: [{ origin: "https://example.com", localStorage: [{ name: "auth", value: "synthetic-private-value" }] }] },
    identityKey: randomUUID(), accountDigest: "synthetic-account-digest" };
  const { candidate, hash } = saveLoginCandidate(root, attempt, captured);
  writeLoginAttempt(root, attempt, { candidateHash: hash, candidateGeneration: candidate.generation });
  const verified = { state: "verified", distribution: "chromium", sameAccount: true };
  return { root, attempt, candidate, hash, verified,
    attest: () => writeLoginAttempt(root, attempt, { verification: { ...verified, candidateHash: hash } }) };
}

test("private candidate is invisible and holds no record lock while waiting for approval", t => {
  const f = fixture(t);
  assert.equal(readRecord(f.root, "site"), null);
  assert.deepEqual(readLoginCandidate(f.root, f.attempt, f.hash), f.candidate);
  // A concurrent normal writer is not blocked by a pending candidate.
  saveState({ configDir: f.root, name: "site", origins: ["https://example.com"], storageState: { cookies: [], origins: [] } });
  f.attest();
  assert.throws(() => stageVerifiedLoginCandidate(f.root, f.attempt, f.hash, f.verified), /generation changed/);
});

test("publication requires exact candidate verification and preserves its immutable generation", t => {
  const f = fixture(t);
  assert.throws(() => stageVerifiedLoginCandidate(f.root, f.attempt, f.hash, f.verified), /evidence is missing/);
  assert.throws(() => stageVerifiedLoginCandidate(f.root, f.attempt, f.hash, { state: "inconclusive" }), /verification required/);
  f.attest();
  const staged = stageVerifiedLoginCandidate(f.root, f.attempt, f.hash, f.verified);
  try {
    assert.equal(staged.generation, f.candidate.generation);
    assert.equal(readRecord(f.root, "site"), null);
    staged.publish();
    assert.equal(readRecord(f.root, "site").generation, f.candidate.generation);
  } finally { staged.release(); }
});

test("changed candidate or forged verification distribution cannot publish", t => {
  const f = fixture(t);
  f.attest();
  assert.throws(() => stageVerifiedLoginCandidate(f.root, f.attempt, f.hash, { ...f.verified, distribution: "chrome" }), /evidence is missing/);
  const file = path.join(f.root, "prometheus-login-recovery", f.attempt, "candidate.json");
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  stored.candidate.generation = randomUUID();
  fs.writeFileSync(file, JSON.stringify(stored), { mode: 0o600 });
  assert.throws(() => stageVerifiedLoginCandidate(f.root, f.attempt, f.hash, f.verified), /candidate changed/);
  assert.equal(readRecord(f.root, "site"), null);
});
