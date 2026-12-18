// Private attempt journals contain ownership metadata, never authentication
// values. They are not browser-launch authority.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
export const LOGIN_HANDOFF_VERSION = 2;

const attemptID = value => typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const statuses = new Set(["opening", "awaiting-user", "capturing", "saved", "not-captured", "cancelled", "capture-failed",
  "handoff-running", "verified", "recovery-required"]);
const phases = new Set(["reference-launch", "reference-context", "reference-navigation", "reference-snapshot",
  "capture", "capture-launch", "capture-context", "capture-navigation", "capture-readiness", "state-extraction",
  "publication", "proxy-binding", "receipt", "cleanup", "attachment", "verification"]);
const codes = new Set(["interrupted", "timeout", "http_denied", "launch_failed", "operation_failed"]);
function directory(file, create = false) {
  if (create) fs.mkdirSync(file, { mode: 0o700 });
  const stat = fs.lstatSync(file);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) ||
      (process.getuid && stat.uid !== process.getuid())) throw new Error("unsafe login recovery directory");
}
function attemptDirectory(root, attempt, create = false) {
  if (!attemptID(attempt)) throw new Error("invalid login recovery attempt");
  const config = fs.lstatSync(root);
  if (!config.isDirectory() || config.isSymbolicLink() || (config.mode & 0o022)) throw new Error("unsafe login configuration root");
  const base = path.join(root, "prometheus-login-recovery");
  if (create && !fs.existsSync(base)) directory(base, true);
  else directory(base);
  const target = path.join(base, attempt);
  if (create && !fs.existsSync(target)) directory(target, true);
  else directory(target);
  return target;
}
function privateFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) ||
      (process.getuid && stat.uid !== process.getuid()) || stat.size > 16384) throw new Error("unsafe login recovery journal");
}
export function readLoginAttempt(root, attempt) {
  const file = path.join(attemptDirectory(root, attempt), "attempt.json");
  privateFile(file);
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  if (value.version !== 1 || value.attempt !== attempt || typeof value.name !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value.name) || !statuses.has(value.status) ||
      !["active", "retained", "discarded", "transferred", "released"].includes(value.ownership) ||
      typeof value.captureConsumed !== "boolean" ||
      value.failure && (!phases.has(value.failure.phase) || !codes.has(value.failure.code) ||
        value.failure.httpStatus !== undefined && (!Number.isInteger(value.failure.httpStatus) ||
          value.failure.httpStatus < 400 || value.failure.httpStatus > 599))) throw new Error("invalid login recovery journal");
  return value;
}
export function writeLoginAttempt(root, attempt, updates) {
  const dir = attemptDirectory(root, attempt, true);
  const file = path.join(dir, "attempt.json");
  const lock = path.join(dir, "attempt.lock");
  const owner = fs.openSync(lock, "wx", 0o600);
  const temporary = path.join(dir, `${randomUUID()}.tmp`);
  try {
    const existing = fs.lstatSync(file, { throwIfNoEntry: false }) ? readLoginAttempt(root, attempt) : null;
    if (existing?.captureConsumed && updates.captureConsumed === false) throw new Error("capture authorization cannot be reset");
    const value = { version: 1, createdAt: new Date().toISOString(), ...existing, ...updates, attempt };
    const descriptor = fs.openSync(temporary, "wx", 0o600);
    try { fs.writeFileSync(descriptor, JSON.stringify(value)); fs.fsyncSync(descriptor); }
    finally { fs.closeSync(descriptor); }
    fs.renameSync(temporary, file);
    const directoryFD = fs.openSync(dir, "r");
    try { fs.fsyncSync(directoryFD); } finally { fs.closeSync(directoryFD); }
    return value;
  } finally {
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
    finally { fs.closeSync(owner); fs.unlinkSync(lock); }
  }
}
export function retainLoginProfile(root, attempt, source) {
  const dir = attemptDirectory(root, attempt);
  const active = path.join(root, "prometheus-logins", "profiles");
  directory(path.dirname(active)); directory(active); directory(source);
  if (path.dirname(source) !== active || !/^login-[a-zA-Z0-9]+$/.test(path.basename(source))) {
    throw new Error("profile is outside the owned login directory");
  }
  fs.renameSync(source, path.join(dir, "profile"));
  writeLoginAttempt(root, attempt, { ownership: "retained" });
}
export function claimRetainedLogin(root, sourceAttempt, targetAttempt, destination, name) {
  return withRecoveryOwnership(root, sourceAttempt, () => {
    const previous = readLoginAttempt(root, sourceAttempt);
    if (previous.name !== name || previous.ownership !== "retained" || previous.cleanupComplete !== true ||
        sourceAttempt === targetAttempt) throw new Error("recovery requires an exact, released retained attempt");
    const source = path.join(attemptDirectory(root, sourceAttempt), "profile");
    directory(source); directory(destination);
    const active = path.join(root, "prometheus-logins", "profiles");
    directory(path.dirname(active)); directory(active);
    if (path.dirname(destination) !== active || fs.readdirSync(destination).length ||
        fs.lstatSync(path.join(source, "SingletonLock"), { throwIfNoEntry: false })) {
      throw new Error("recovery profile ownership is unresolved");
    }
    const target = readLoginAttempt(root, targetAttempt);
    if (target.name !== name || target.ownership !== "active" || target.captureConsumed || target.cleanupComplete) {
      throw new Error("target recovery attempt is not fresh and owned");
    }
    writeLoginAttempt(root, sourceAttempt, { ownership: "transferred", transferredTo: targetAttempt, cleanupComplete: false });
    fs.rmdirSync(destination); // Only the new attempt's verified empty directory.
    fs.renameSync(source, destination);
    writeLoginAttempt(root, sourceAttempt, { cleanupComplete: true });
  });
}
function withRecoveryOwnership(root, attempt, action) {
  const lock = path.join(attemptDirectory(root, attempt), "ownership.lock");
  let descriptor;
  try { descriptor = fs.openSync(lock, "wx", 0o600); }
  catch { throw new Error("recovery ownership is unresolved; inspect before retrying"); }
  try { return action(); }
  finally { fs.closeSync(descriptor); fs.unlinkSync(lock); }
}
export function publicLoginAttempt(value) {
  return {
    name: value.name, attempt: value.attempt, status: value.status,
    ownership: value.ownership, captureConsumed: value.captureConsumed,
    profileRetained: value.ownership === "retained",
    cleanupComplete: value.cleanupComplete === true,
    ...(value.phase ? { phase: value.phase } : {}),
    ...(value.verification ? { verification: { state: value.verification.state, distribution: value.verification.distribution,
      sameAccount: value.verification.sameAccount === true } } : {}),
    ...(typeof value.statePublished === "boolean" ? { statePublished: value.statePublished } : {}),
    ...(value.failure ? { failure: {
      phase: value.failure.phase, code: value.failure.code,
      ...(Number.isInteger(value.failure.httpStatus) ? { httpStatus: value.failure.httpStatus } : {}),
    } } : {}),
  };
}
export function listLoginAttempts(root, name) {
  const base = path.join(root, "prometheus-login-recovery");
  if (!fs.existsSync(base)) return [];
  directory(base);
  return fs.readdirSync(base).map(attempt => readLoginAttempt(root, attempt))
    .filter(value => name === undefined || value.name === name).map(publicLoginAttempt);
}
export function discardLoginAttempt(root, attempt, name) {
  return withRecoveryOwnership(root, attempt, () => {
    const value = readLoginAttempt(root, attempt);
    if (value.name !== name || value.ownership !== "retained" || value.cleanupComplete !== true) {
      throw new Error("only a closed, fully released matching recovery attempt may be discarded");
    }
    const profile = path.join(attemptDirectory(root, attempt), "profile");
    directory(profile);
    if (fs.lstatSync(path.join(profile, "SingletonLock"), { throwIfNoEntry: false })) {
      throw new Error("retained profile has a browser ownership lock; inspect before discarding");
    }
    // Publish a non-replayable discard intent before deletion. An interrupted
    // discard remains unresolved, never an automatic recursive-delete retry.
    writeLoginAttempt(root, attempt, { ownership: "discarded", cleanupComplete: false });
    fs.rmSync(profile, { recursive: true });
    const candidate = path.join(attemptDirectory(root, attempt), "candidate.json");
    if (fs.lstatSync(candidate, { throwIfNoEntry: false })) {
      const info = fs.lstatSync(candidate);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 ||
          (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())) throw new Error("unsafe recovery candidate");
      fs.unlinkSync(candidate);
    }
    return publicLoginAttempt(writeLoginAttempt(root, attempt, { cleanupComplete: true }));
  });
}
