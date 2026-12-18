#!/usr/bin/env node
// Private store for origin-scoped Playwright browser login state (mode 0600).
// State values never appear in listings, status output, logs, or model context.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { normaliseHealthContext } from "./opencode-browser-health.mjs";

export const SESSIONS_DIRNAME = "prometheus-sessions";
export const STATE_SCHEMA_VERSION = 1;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class BrowserStateError extends Error {}

export function assertValidName(name) {
  if (typeof name !== "string" || name.length === 0 || name.length > 128) {
    throw new BrowserStateError("session name must be a non-empty string (<=128 chars)");
  }
  if (name === "." || name === ".." || !NAME_RE.test(name)) {
    throw new BrowserStateError(`invalid session name: ${name} (allowed: letters, digits, '.', '_', '-'; no path separators)`);
  }
  return name;
}

export function normaliseOrigins(origins) {
  if (!Array.isArray(origins) || origins.length === 0) {
    throw new BrowserStateError("at least one https origin is required");
  }
  const out = [];
  for (const raw of origins) {
    let url;
    try { url = new URL(raw); } catch { throw new BrowserStateError(`invalid origin: ${raw}`); }
    if (url.protocol !== "https:") throw new BrowserStateError(`origin must be https: ${raw}`);
    if (!out.includes(url.origin)) out.push(url.origin);
  }
  return out;
}

export function sessionsDir(configDir) {
  if (!configDir || typeof configDir !== "string") throw new BrowserStateError("configDir is required");
  return path.join(configDir, SESSIONS_DIRNAME);
}

export function assertSafeSessionsDir(configDir) {
  const dir = sessionsDir(configDir);
  let st;
  try { st = fs.lstatSync(dir); } catch (err) {
    if (err?.code === "ENOENT") return dir;
    throw err;
  }
  if (st.isSymbolicLink()) throw new BrowserStateError(`sessions directory is a symlink: ${dir}`);
  if (!st.isDirectory()) throw new BrowserStateError(`sessions path is not a directory: ${dir}`);
  return dir;
}

export function recordPath(configDir, name) {
  assertValidName(name);
  const dir = assertSafeSessionsDir(configDir);
  const file = path.join(dir, `${name}.json`);
  if (path.dirname(file) !== dir) throw new BrowserStateError(`resolved record path escapes sessions dir: ${file}`);
  let st;
  try { st = fs.lstatSync(file); } catch (err) {
    if (err?.code === "ENOENT") return file;
    throw err;
  }
  if (st.isSymbolicLink()) throw new BrowserStateError(`record file is a symlink: ${file}`);
  return file;
}

function ensureSessionsDir(configDir) {
  const dir = assertSafeSessionsDir(configDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
  return dir;
}

export function hostMatchesCookieDomain(host, domain) {
  if (typeof domain !== "string" || !domain) return false;
  const normalized = domain.replace(/^\./, "").toLowerCase();
  const target = host.toLowerCase();
  return target === normalized || target.endsWith(`.${normalized}`);
}

function filterState(origins, storageState, sessionStorage) {
  const allowed = new Set(origins);
  const hosts = origins.map((origin) => new URL(origin).hostname);
  const cookies = (Array.isArray(storageState?.cookies) ? storageState.cookies : [])
    .filter((cookie) => cookie && hosts.some((host) => hostMatchesCookieDomain(host, cookie.domain)));
  const originStores = (Array.isArray(storageState?.origins) ? storageState.origins : [])
    .filter((entry) => entry && allowed.has(entry.origin));
  const sessions = {};
  if (sessionStorage && typeof sessionStorage === "object") {
    for (const origin of origins) {
      if (sessionStorage[origin] && typeof sessionStorage[origin] === "object") sessions[origin] = sessionStorage[origin];
    }
  }
  return { storageState: { cookies, origins: originStores }, sessionStorage: Object.keys(sessions).length ? sessions : undefined };
}

function normaliseVerification(verification) {
  if (verification === undefined || verification === null) return undefined;
  if (!verification || typeof verification !== "object" || Array.isArray(verification)) {
    throw new BrowserStateError("verification must be an object");
  }
  if (verification.method === "user-confirmed") return { method: "user-confirmed" };
  if (verification.method === "independent-restoration" && ["chrome", "chromium"].includes(verification.distribution)) {
    return { method: "independent-restoration", distribution: verification.distribution };
  }
  const selector = typeof verification.selector === "string" ? verification.selector.trim() : "";
  if (!selector) throw new BrowserStateError("verification selector is required");
  if (selector.length > 1000) throw new BrowserStateError("verification selector is too long");
  return { selector };
}

function safeNormaliseHealth(health, origins) {
  try {
    return normaliseHealthContext(health, origins);
  } catch (err) {
    throw new BrowserStateError(err instanceof Error ? err.message : String(err));
  }
}

export function stageState(options) {
  return saveState({ ...options, staged: true });
}

export function saveState({ configDir, name, origins, storageState, sessionStorage, verification, health, expectedGeneration, staged = false, generation }) {
  assertValidName(name);
  if (generation !== undefined && (typeof generation !== "string" ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(generation))) throw new BrowserStateError("invalid staged authentication generation");
  const normOrigins = normaliseOrigins(origins);
  if (!storageState || typeof storageState !== "object") throw new BrowserStateError("storageState object is required");
  ensureSessionsDir(configDir);
  const file = recordPath(configDir, name);
  const lock = `${file}.lock`;
  let handle;
  try { handle = fs.openSync(lock, "wx", 0o600); }
  catch (error) {
    if (error.code === "EEXIST") throw new BrowserStateError("authentication record is being updated; reconcile ownership before retrying");
    throw error;
  }
  const tmp = `${file}.tmp-${randomUUID()}`;
  let retained = false, released = false, published = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== "ENOENT") throw error; }
    } finally {
      fs.closeSync(handle);
      fs.unlinkSync(lock);
    }
  };
  try {
    if (expectedGeneration !== undefined) {
      const current = readRecord(configDir, name);
      if ((current?.generation ?? null) !== expectedGeneration) {
        throw new BrowserStateError("authentication generation changed; stale capture was not published");
      }
    }
    const filtered = filterState(normOrigins, storageState, sessionStorage);
    const record = {
      schemaVersion: STATE_SCHEMA_VERSION,
      name,
      generation: generation ?? randomUUID(),
      origins: normOrigins,
      capturedAt: new Date().toISOString(),
      storageState: filtered.storageState,
      ...(filtered.sessionStorage ? { sessionStorage: filtered.sessionStorage } : {}),
    };
    const normalizedVerification = normaliseVerification(verification);
    if (normalizedVerification) record.verification = normalizedVerification;
    const normalizedHealth = safeNormaliseHealth(health, normOrigins);
    if (normalizedHealth) record.health = normalizedHealth;
    fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    if (staged) {
      retained = true;
      return {
        generation: record.generation,
        get published() { return published; },
        publish() {
          if (released || published) throw new BrowserStateError("staged authentication is no longer publishable");
          fs.renameSync(tmp, file);
          published = true;
          return file;
        },
        release,
      };
    }
    fs.renameSync(tmp, file);
    return file;
  } finally {
    if (!retained) release();
  }
}

export function readRecord(configDir, name) {
  const file = recordPath(configDir, name);
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new BrowserStateError(`record is not valid JSON: ${file}`); }
  if (parsed.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw new BrowserStateError(`unsupported state schema version ${parsed.schemaVersion} in ${file}`);
  }
  // Legacy records acquire a stable identity without rewriting private state.
  if (parsed.generation === undefined) {
    parsed.generation = `legacy-${createHash("sha256").update(raw).digest("hex")}`;
  } else if (typeof parsed.generation !== "string" || !/^[A-Za-z0-9-]{1,128}$/.test(parsed.generation)) {
    throw new BrowserStateError("invalid authentication generation");
  }
  return parsed;
}

export function loadStateForOrigin({ configDir, name, origin }) {
  let normOrigin;
  try { normOrigin = new URL(origin).origin; } catch { throw new BrowserStateError(`invalid origin: ${origin}`); }
  const record = readRecord(configDir, name);
  if (!record || !record.origins.includes(normOrigin)) return null;
  const filtered = filterState(record.origins, record.storageState, record.sessionStorage);
  return {
    name: record.name,
    generation: record.generation,
    storageState: filtered.storageState,
    sessionStorage: filtered.sessionStorage || null,
    verification: normaliseVerification(record.verification) || null,
    health: safeNormaliseHealth(record.health, record.origins) || null,
    origins: record.origins.slice(),
  };
}

export function statMetadata(configDir, name) {
  const record = readRecord(configDir, name);
  if (!record) return null;
  const ver = normaliseVerification(record.verification);
  const health = safeNormaliseHealth(record.health, record.origins);
  return {
    name: record.name,
    generation: record.generation,
    origins: record.origins.slice(),
    capturedAt: record.capturedAt,
    hasSessionStorage: Boolean(record.sessionStorage),
    hasVerificationSelector: Boolean(ver?.selector),
    userConfirmed: ver?.method === "user-confirmed",
    hasHealthContext: Boolean(health),
    checkUrl: health?.checkUrl ?? null,
  };
}

export function readHealthContext(configDir, name) {
  const record = readRecord(configDir, name);
  if (!record) return null;
  return {
    name: record.name,
    origins: record.origins.slice(),
    capturedAt: record.capturedAt,
    health: safeNormaliseHealth(record.health, record.origins) || null,
  };
}

export function listStates(configDir) {
  const dir = assertSafeSessionsDir(configDir);
  let entries;
  try { entries = fs.readdirSync(dir); } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const name = entry.slice(0, -".json".length);
    try {
      const meta = statMetadata(configDir, name);
      if (meta) out.push(meta);
    } catch {
      out.push({ name, origins: [], capturedAt: null, error: "unreadable" });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function removeState(configDir, name) {
  const file = recordPath(configDir, name);
  try { fs.unlinkSync(file); return true; } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      args[a.slice(2)] = next === undefined || next.startsWith("--") ? true : (i++, next);
    } else args._.push(a);
  }
  return args;
}

function resolveConfigDir(args) {
  const dir = args["config-dir"] || process.env.OPENCODE_DEPLOY_CONFIG_DIR;
  if (!dir) throw new BrowserStateError("config dir required: pass --config-dir or set OPENCODE_DEPLOY_CONFIG_DIR");
  return dir;
}

function main(argv) {
  const args = parseArgs(argv);
  const command = args._[0];
  switch (command) {
    case "list":
      process.stdout.write(`${JSON.stringify(listStates(resolveConfigDir(args)), null, 2)}\n`);
      return 0;
    case "status": {
      const configDir = resolveConfigDir(args);
      if (!args.name) throw new BrowserStateError("--name is required for status");
      const meta = statMetadata(configDir, args.name);
      if (!meta) { process.stderr.write(`no saved state named ${args.name}\n`); return 1; }
      process.stdout.write(`${JSON.stringify(meta, null, 2)}\n`);
      return 0;
    }
    case "health": {
      const configDir = resolveConfigDir(args);
      if (!args.name) throw new BrowserStateError("--name is required for health");
      const info = readHealthContext(configDir, args.name);
      if (!info) { process.stderr.write(`no saved state named ${args.name}\n`); return 1; }
      process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
      return 0;
    }
    case "remove": {
      const configDir = resolveConfigDir(args);
      if (!args.name) throw new BrowserStateError("--name is required for remove");
      process.stdout.write(removeState(configDir, args.name) ? `removed ${args.name}\n` : `no such state ${args.name}\n`);
      return 0;
    }
    default:
      process.stderr.write("usage: opencode-browser-state.mjs <list|status|health|remove> --config-dir <dir> [--name <name>]\n");
      return command ? 1 : 0;
  }
}

let isMainModule = false;
try { isMainModule = Boolean(process.argv[1]) && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]); } catch {}
if (isMainModule) {
  try { process.exit(main(process.argv.slice(2))); }
  catch (err) { process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`); process.exit(1); }
}
