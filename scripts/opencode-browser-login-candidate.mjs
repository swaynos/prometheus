// Private attempt-specific candidates are not visible to ordinary state lookup.
// No state-record lock is held while human approval or verification is pending.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { readLoginAttempt } from "./opencode-browser-login-recovery.mjs";
import { stageState } from "./opencode-browser-state.mjs";

function candidatePath(root, attempt) {
  readLoginAttempt(root, attempt); // Validates private parent directories.
  return path.join(root, "prometheus-login-recovery", attempt, "candidate.json");
}
function digest(value) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
export function saveLoginCandidate(root, attempt, captured) {
  const generation = randomUUID();
  const candidate = { ...captured, generation };
  const hash = digest(candidate);
  fs.writeFileSync(candidatePath(root, attempt), JSON.stringify({ candidate, hash }), { mode: 0o600, flag: "wx" });
  return { candidate, hash };
}
export function readLoginCandidate(root, attempt, expectedHash) {
  const file = candidatePath(root, attempt);
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (info.mode & 0o077) ||
      info.size > 10 * 1024 * 1024 || (process.getuid && info.uid !== process.getuid())) throw new Error("unsafe authentication candidate");
  const { candidate, hash } = JSON.parse(fs.readFileSync(file, "utf8"));
  if (hash !== expectedHash || digest(candidate) !== hash) throw new Error("authentication candidate changed");
  return candidate;
}
export function discardLoginCandidate(root, attempt) {
  const file = candidatePath(root, attempt);
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (info.mode & 0o077) ||
      (process.getuid && info.uid !== process.getuid())) throw new Error("unsafe authentication candidate");
  fs.unlinkSync(file);
}
export function stageVerifiedLoginCandidate(root, attempt, expectedHash, verification) {
  if (verification?.state !== "verified" || verification.sameAccount !== true ||
      !["chromium", "chrome"].includes(verification.distribution)) throw new Error("independent same-account verification required");
  const journal = readLoginAttempt(root, attempt);
  if (journal.candidateHash !== expectedHash || journal.verification?.state !== "verified" ||
      journal.verification?.candidateHash !== expectedHash || journal.verification.sameAccount !== true ||
      journal.verification.distribution !== verification.distribution) throw new Error("candidate verification evidence is missing");
  const candidate = readLoginCandidate(root, attempt, expectedHash);
  if (journal.candidateGeneration !== candidate.generation) throw new Error("verified candidate generation changed");
  return stageState({
    configDir: root, name: journal.name, origins: candidate.origins,
    storageState: candidate.storageState, sessionStorage: candidate.sessionStorage,
    health: candidate.health, generation: candidate.generation, expectedGeneration: journal.expectedGeneration,
    verification: { method: "independent-restoration", distribution: verification.distribution },
  });
}
