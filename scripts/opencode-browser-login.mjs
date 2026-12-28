#!/usr/bin/env node
// Headed login helper. Saves approved origin state via opencode-browser-state.mjs
// only after explicit user completion. Never prints state values or polls for login.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fork } from "node:child_process";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { diagnosticFields, startupDiagnostic, describeStartup } from "./opencode-browser-login-diagnostics.mjs";
import { startProtectedLogin, installedChromeExecutable } from "./opencode-browser-login-profile.mjs";
import { observeLoginAccount, verifyLoginCandidate, loginFailure, classifyLoginError } from "./opencode-browser-login-verification.mjs";
import { saveLoginCandidate, stageVerifiedLoginCandidate } from "./opencode-browser-login-candidate.mjs";
import { taskRoleConfig, classifyRestoration } from "./opencode-browser-routing.mjs";
import { writeLoginAttempt, listLoginAttempts, readLoginAttempt, publicLoginAttempt, discardLoginAttempt } from "./opencode-browser-login-recovery.mjs";
import {
  assertValidName,
  assertSafeSessionsDir,
  hostMatchesCookieDomain,
  saveState,
  stageState,
  statMetadata,
  readHealthContext,
  listStates,
  removeState,
} from "./opencode-browser-state.mjs";
import {
  captureLoginSnapshot,
  captureAuthenticationSnapshot,
  buildHealthContext,
  evaluatePageHealth,
  sanitizeHealthUrl,
} from "./opencode-browser-health.mjs";
import {
  browserLaunchOptions,
  browserContextOptions,
  browserConfigFromEnv,
  applyAutomationCompatibility,
  applyBrowserProfile,
  createLocalProxyRelay,
  resolveIdentityProfile,
  selectBrowserType,
  validateBrowserConfig,
  launchExternalCdpContext,
  assertBundledBrowserInstalled,
} from "./opencode-browser-runtime.mjs";
import {
  bindAuthRecord,
  publishBoundAuthRecord,
  BrowserSessionError,
  issueLoginHandoff,
  joinLoginHelper,
  sanitizePoolProxyError,
  verifySessionGeneration,
  getSessionAuthRecords,
} from "./opencode-browser-sessions.mjs";

const OPERATION_TIMEOUT_MS = 30_000;
const AUTHENTICATION_READINESS_MS = 5_000;

class LoginError extends Error {}

function parseArgs(argv) {
  const out = { _: [], origin: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { out._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    const value = next === undefined || next.startsWith("--") ? true : (i++, next);
    if (key === "origin") {
      if (value === true) throw new LoginError("--origin requires a value");
      out.origin.push(value);
    } else out[key] = value;
  }
  return out;
}

function requireConfigDir(args) {
  const dir = args["config-dir"] || process.env.OPENCODE_DEPLOY_CONFIG_DIR;
  if (!dir || dir === true) throw new LoginError("--config-dir is required");
  return dir;
}

export function validateStartArgs(args) {
  const configDir = requireConfigDir(args);
  if (!args.name || args.name === true) throw new LoginError("--name is required");
  try { assertValidName(args.name); }
  catch { throw new LoginError("invalid session name; use up to 128 letters, digits, dots, underscores or hyphens"); }
  if (!args.url || args.url === true) throw new LoginError("start requires --url");
  if (!args.origin?.length) throw new LoginError("start requires at least one --origin");

  let loginUrl;
  try { loginUrl = new URL(args.url); } catch { throw new LoginError("--url must be an https URL"); }
  if (loginUrl.protocol !== "https:") throw new LoginError("--url must be https");

  const origins = [];
  for (const raw of args.origin) {
    let url;
    try { url = new URL(raw); } catch { throw new LoginError("--origin must be a bare https origin"); }
    if (url.protocol !== "https:") throw new LoginError("--origin must be https");
    if (raw !== url.origin) throw new LoginError("--origin must be a bare origin (no path)");
    if (!origins.includes(url.origin)) origins.push(url.origin);
  }
  if (!origins.some((o) => new URL(o).host === loginUrl.host)) {
    throw new LoginError("--url host must be one of the configured --origin hosts");
  }
  for (const key of ["complete-selector", "complete-url", "cookie", "timeout"]) {
    if (args[key] !== undefined) throw new LoginError(`--${key} is not used by user-confirmed login; use start, then complete after the user's reply`);
  }
  if (args["browser-channel"] !== undefined) throw new LoginError("use shared browser settings instead of --browser-channel");

  const browser = browserConfigFromEnv({ ...process.env, PROMETHEUS_CONFIG_DIR: configDir });
  let session;
  let handoffId;
  if (browser?.proxy) {
    if (!args.session || args.session === true) {
      throw new LoginError("--session is required when browser.proxy is configured");
    }
    try { assertValidName(args.session); }
    catch { throw new LoginError("invalid proxy session name"); }
    if (args.session !== browser.proxy.session) {
      throw new LoginError("--session must match configured proxy.session");
    }
    session = args.session;
    if (args.handoff !== undefined) {
      if (args.handoff === true || typeof args.handoff !== "string" || !/^[0-9a-f]{32}$/.test(args.handoff)) {
        throw new LoginError("--handoff must be a valid handoff token");
      }
      handoffId = args.handoff;
    }
  } else {
    if (args.session !== undefined) throw new LoginError("--session requires browser.proxy configuration");
    if (args.handoff !== undefined) throw new LoginError("--handoff requires browser.proxy configuration");
  }

  return {
    configDir,
    name: args.name,
    url: args.url,
    origins,
    captureSessionStorage: Boolean(args["session-storage"]),
    browser,
    ...(session !== undefined ? { session } : {}),
    ...(handoffId !== undefined ? { handoffId } : {}),
  };
}

function assertGraphicalSession() {
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    throw new LoginError("headed login requires a graphical session (DISPLAY or WAYLAND_DISPLAY)");
  }
}

export async function readApprovedState(context, origins) {
  const approved = new Set(origins);
  const hosts = origins.map((origin) => new URL(origin).hostname);
  const states = new Map();
  for (const page of context.pages()) {
    const origin = new URL(page.url()).origin;
    if (!approved.has(origin)) continue;
    const entry = await page.evaluate(() => ({
      origin: location.origin,
      localStorage: Object.keys(localStorage).map((name) => ({ name, value: localStorage.getItem(name) })),
    }));
    if (entry.origin !== origin) throw new Error("login page moved during state capture");
    states.set(origin, entry);
  }
  return {
    cookies: (await context.cookies()).filter((cookie) => hosts.some((host) => hostMatchesCookieDomain(host, cookie.domain))),
    origins: [...states.values()],
  };
}

async function beforeDeadline(action, deadline) {
  let timer;
  try {
    return await Promise.race([
      action(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new LoginError("login state read timed out; window remains open")), Math.max(0, deadline - Date.now()));
      }),
    ]);
  } finally { clearTimeout(timer); }
}

async function captureSessionStorage(page, origins) {
  let origin;
  try { origin = new URL(page.url()).origin; } catch { return undefined; }
  if (!origins.includes(origin)) return undefined;
  const snapshot = await page.evaluate(() => ({
    origin: location.origin,
    entries: Object.fromEntries(Object.keys(window.sessionStorage).map((key) => [key, window.sessionStorage.getItem(key)])),
  }));
  if (snapshot.origin !== origin) throw new LoginError("login page moved during state capture; confirm again when ready");
  return snapshot.entries && Object.keys(snapshot.entries).length ? { [origin]: snapshot.entries } : undefined;
}

export function loginSocket(configDir, name) {
  assertValidName(name);
  assertSafeSessionsDir(configDir);
  const dir = path.join(path.resolve(configDir), "prometheus-logins");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid())) throw new LoginError("unsafe login directory");
  fs.chmodSync(dir, 0o700);
  const socket = path.join(dir, `${name}.sock`);
  if (Buffer.byteLength(socket) > 103) throw new LoginError("login socket path is too long; use a shorter configuration directory");
  const socketInfo = fs.lstatSync(socket, { throwIfNoEntry: false });
  if (socketInfo && !socketInfo.isSocket()) throw new LoginError("unsafe login socket");
  return socket;
}

export async function loginCommand(configDir, name, action) {
  const socketPath = loginSocket(configDir, name);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let data = "";
    socket.setTimeout(OPERATION_TIMEOUT_MS + 5000, () => socket.destroy(new Error("login command timed out")));
    socket.once("connect", () => socket.write(`${JSON.stringify(typeof action === "object" ? action : { action })}\n`));
    socket.on("data", chunk => {
      data += chunk;
      if (data.length > 32768) socket.destroy(new Error("invalid login worker response"));
    });
    socket.once("error", error => {
      if (["ENOENT", "ECONNREFUSED"].includes(error.code) && action === "pending") resolve({ status: "not-running", name });
      else if (["ENOENT", "ECONNREFUSED"].includes(error.code) && ["complete", "cancel", "preserve"].includes(action)) {
        try {
          const result = readProtectedResult(configDir, name);
          if (result && ["saved", "not-captured", "cancelled", "capture-failed", "verified", "recovery-required"].includes(result.status)) resolve(result);
          else reject(new LoginError("no pending login; inspect saved state before starting another login"));
        } catch { reject(new LoginError("login completion receipt unavailable; inspect saved state before retrying")); }
      }
      else reject(new LoginError(["ENOENT", "ECONNREFUSED"].includes(error.code) ? "no pending login; start a new login window" : "login worker unavailable; inspect pending status before retrying"));
    });
    socket.once("end", () => {
      try {
        const result = JSON.parse(data);
        result.error ? reject(new LoginError(result.error)) : resolve(result);
      } catch { reject(new LoginError("login worker closed without a result; inspect saved state before retrying")); }
    });
  });
}

function protectedResultPath(configDir, name, create = false) {
  assertValidName(name);
  const directory = path.join(path.resolve(configDir), "prometheus-login-results");
  if (create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) ||
      (process.getuid && info.uid !== process.getuid())) throw new LoginError("unsafe login result directory");
  const file = path.join(directory, `${name}.json`);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) ||
      (process.getuid && stat.uid !== process.getuid()))) {
    throw new LoginError("unsafe login completion receipt");
  }
  return file;
}

export function readProtectedResult(configDir, name) {
  const file = protectedResultPath(configDir, name);
  if (!file || !fs.existsSync(file)) return null;
  const result = JSON.parse(fs.readFileSync(file, "utf8"));
  if (result.version !== 1 || result.name !== name || typeof result.attempt !== "string" ||
      !/^[a-f0-9-]{36}$/.test(result.attempt) ||
      !["opening", "awaiting-user", "capturing", "saved", "not-captured", "cancelled", "capture-failed", "handoff-running", "verified", "recovery-required"].includes(result.status)) {
    throw new LoginError("invalid login completion receipt");
  }
  return {
    version: 1, name, status: result.status, attempt: result.attempt,
    ...(["restoration_pending", "not_captured", "saved_unverified", "verified", "candidate_unverified"].includes(result.authentication) ? { authentication: result.authentication } : {}),
    ...(result.verification && ["verified", "logged-out", "account-mismatch", "inconclusive", "access-denied"].includes(result.verification.state)
      ? { verification: { state: result.verification.state, distribution: result.verification.distribution,
        sameAccount: result.verification.sameAccount === true,
        ...(result.verification.method === "local-human-account-comparison" ? { method: result.verification.method } : {}) } } : {}),
    ...(typeof result.statePublished === "boolean" ? { statePublished: result.statePublished } : {}),
    ...(typeof result.cleanupComplete === "boolean" ? { cleanupComplete: result.cleanupComplete } : {}),
    ...(typeof result.captureConsumed === "boolean" ? { captureConsumed: result.captureConsumed } : {}),
    ...(typeof result.profileRetained === "boolean" ? { profileRetained: result.profileRetained } : {}),
    ...diagnosticFields(result),
  };
}

export function writeProtectedResult(configDir, name, result) {
  const file = protectedResultPath(configDir, name, true);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, ...result, name }), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

export async function waitForLoginResult(configDir, name, signal) {
  signal?.throwIfAborted();
  const file = protectedResultPath(configDir, name);
  if (!file) throw new LoginError("login result is unavailable");
  return new Promise((resolve, reject) => {
    let watcher;
    const finish = (error, value) => {
      watcher?.close();
      signal?.removeEventListener("abort", abort);
      error ? reject(error) : resolve(value);
    };
    const abort = () => finish(new LoginError("login observation cancelled; worker outcome must be inspected"));
    const inspect = () => {
      try {
        const result = readProtectedResult(configDir, name);
        if (result?.status === "verified" && result.cleanupComplete === true ||
            ["recovery-required", "cancelled", "capture-failed"].includes(result?.status) ||
            result?.phase === "awaiting-fallback-approval") finish(null, result);
      } catch { finish(new LoginError("login result observation failed; inspect before retrying")); }
    };
    watcher = fs.watch(path.dirname(file), (_event, name) => { if (!name || String(name) === path.basename(file)) inspect(); });
    watcher.on("error", () => finish(new LoginError("login result observation failed")));
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    else inspect();
  });
}

// Never use a stale receipt by site name. A worker can exit after persisting a
// diagnostic but before sending it. Neither transport loss nor a deadline is
// evidence that a human browser was (or was not) opened.
function recordedStartup(opts) {
  if (!opts.startupAttempt) return null;
  for (const read of [() => readProtectedResult(opts.configDir, opts.name),
    () => readLoginAttempt(opts.configDir, opts.startupAttempt)]) {
    try {
      const saved = read();
      const diagnostic = saved?.name === opts.name && startupDiagnostic(saved, opts.startupAttempt);
      if (diagnostic) return diagnostic;
    } catch { /* unreadable or absent: never print private receipt errors */ }
  }
  return null;
}

export async function startLogin(opts, dependencies = {}) {
  const { signal } = dependencies;
  if (opts.recoveryAttempt) {
    const source = readLoginAttempt(opts.configDir, opts.recoveryAttempt);
    const currentGeneration = statMetadata(opts.configDir, opts.name)?.generation ?? null;
    const expected = source.statePublished ? source.stagedGeneration : source.expectedGeneration;
    if (opts.captureAuthorized !== true || source.name !== opts.name || source.ownership !== "retained" ||
        source.cleanupComplete !== true || currentGeneration !== expected) {
      throw new LoginError("recovery requires fresh explicit authorization and unchanged authentication ownership");
    }
  }
  let workerOpts = opts;
  if (opts.browser?.proxy) {
    if (!opts.session || opts.session !== opts.browser.proxy.session) {
      throw new LoginError("proxied login requires --session matching configured proxy.session");
    }
    if (!opts.handoffId) {
      try {
        const issued = await (dependencies.issueLoginHandoff || issueLoginHandoff)(
          opts.configDir,
          opts.browser,
          { session: opts.session }
        );
        workerOpts = { ...opts, handoffId: issued.handoffId };
      } catch (error) {
        if (opts.browser.routing === "managed" || process.env.PROMETHEUS_BROWSER_MANAGED === "1") {
          throw new LoginError("login preparation failed at proxy handoff; inspect the configured proxy session and ownership");
        }
        throw new LoginError(sanitizePoolProxyError(error, opts.browser));
      }
    }
  }
  const socketPath = loginSocket(opts.configDir, opts.name);
  const existing = fs.lstatSync(socketPath, { throwIfNoEntry: false });
  if ((await loginCommand(opts.configDir, opts.name, "pending")).status !== "not-running") {
    throw new LoginError("login window already open; ask the user to finish, then complete it");
  }
  if (signal?.aborted) throw new LoginError("login preparation cancelled before worker startup");
  if (opts.browser.routing === "managed" || process.env.PROMETHEUS_BROWSER_MANAGED === "1") {
    const previous = readProtectedResult(opts.configDir, opts.name);
    if (previous && (["opening", "capturing"].includes(previous.status) || previous.cleanupComplete !== true)) {
      throw new LoginError("previous login ownership is unresolved; inspect the dedicated window and private receipt before starting again");
    }
    const attempt = randomUUID();
    writeProtectedResult(opts.configDir, opts.name, { status: "opening", attempt });
    if (!opts.recoveryAttempt) workerOpts = { ...workerOpts, startupAttempt: attempt };
  }
  if (existing && fs.lstatSync(socketPath, { throwIfNoEntry: false })?.ino === existing.ino) fs.unlinkSync(socketPath);
  const started = performance.now();
  const budget = dependencies.startupTimeoutMs ?? OPERATION_TIMEOUT_MS;
  // Leave the worker time to close Chromium and persist its terminal receipt.
  if (workerOpts.startupAttempt) workerOpts.prepareUntil = Date.now() + budget - Math.min(2000, Math.ceil(budget / 4));
  const startupError = (reason, payload) => {
    if (!workerOpts.startupAttempt) return new LoginError("login window could not open");
    const diagnostic = startupDiagnostic(payload, workerOpts.startupAttempt) || recordedStartup(workerOpts) ||
      startupDiagnostic({ attempt: workerOpts.startupAttempt, status: "recovery-required", cleanupComplete: false,
        failure: { phase: "preparation", operation: reason === "worker_unavailable" ? "worker_start" : "worker_response",
          code: reason === "worker_timeout" ? "timeout" : "operation_failed", reason,
          elapsedMs: Math.round(performance.now() - started), timeoutMs: budget } }, workerOpts.startupAttempt);
    return Object.assign(new LoginError(describeStartup(diagnostic)), { diagnostic });
  };
  let child;
  try {
    child = (dependencies.fork || fork)(fileURLToPath(import.meta.url), ["worker"], {
      detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
  } catch { throw startupError("worker_unavailable"); }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cancel = () => {
      // The worker may already own Chrome. Only interrupt preparation here;
      // a raced success is handled by native-interrupt on the control socket.
      try { child.send({ cancelPreparation: workerOpts.startupAttempt }, () => {}); }
      catch { /* let the bounded exit/receipt path resolve ownership */ }
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* ownership unresolved */ }
      finish(startupError("worker_timeout"));
    }, Math.max(1, budget - (performance.now() - started)));
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      child.removeAllListeners("message"); child.removeAllListeners("exit");
      if (child.connected) child.disconnect();
      child.unref();
      error ? reject(error) : resolve(result);
    };
    child.once("error", () => finish(startupError("worker_unavailable")));
    child.once("exit", () => finish(startupError("worker_exited")));
    child.once("message", result => {
      if (workerOpts.startupAttempt && (result?.status !== "awaiting-user" || result.name !== opts.name || result.error ||
          (opts.nativeSessionID && result.attempt !== workerOpts.startupAttempt))) {
        return finish(startupError("invalid_response", result?.diagnostic));
      }
      finish(result.error ? new LoginError(sanitizePoolProxyError(result.error, opts.browser)) : null, result);
    });
    // Only source configuration crosses IPC; the worker resolves proxies.txt
    // privately while joining the pinned session, not in serialized options.
    try { child.send(workerOpts, error => { if (error && !settled) finish(startupError("worker_unavailable")); }); }
    catch { finish(startupError("worker_unavailable")); }
    if (!settled && workerOpts.startupAttempt) {
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
    }
  });
}

export async function captureConfirmedState(context, opts, { beforeSnapshot = null, preferredPage = null } = {}) {
  const pages = context.pages();
  if (!pages.length) throw new LoginError("login window closed before capture");
  const approved = pages.filter(page => opts.origins.includes(new URL(page.url()).origin));
  if (!approved.length) throw new LoginError("return to an approved site in the login window, then confirm again");
  const storageState = await readApprovedState(context, opts.origins);
  const sessionStorage = {};
  if (opts.captureSessionStorage) {
    for (const page of approved) Object.assign(sessionStorage, await captureSessionStorage(page, opts.origins));
  }
  const targetPage = preferredPage && approved.includes(preferredPage) ? preferredPage : approved[approved.length - 1];
  const afterSnapshot = await captureLoginSnapshot(targetPage, opts.origins);
  const health = afterSnapshot?.approvedOrigin
    ? buildHealthContext({ before: beforeSnapshot, after: afterSnapshot, origins: opts.origins })
    : undefined;
  return {
    storageState,
    sessionStorage: opts.captureSessionStorage ? sessionStorage : undefined,
    ...(health ? { health } : {}),
  };
}

export function loginBrowserConfig(config) {
  const selected = validateBrowserConfig(config);
  if (selected.executionMode === "external-cdp") return selected;
  if (selected.proxy) return selected;
  if (selected.channel !== "msedge" && !selected.profile && !selected.identityProfile &&
      selected.executionMode !== "virtual-display" &&
      !Object.keys(selected.contextOptions ?? {}).length &&
      !Object.keys(selected.launchOptions ?? {}).length) {
    return { ...selected, executionMode: "external-cdp" };
  }
  return selected;
}

async function inspectReadyAuthentication(page, before, origins, deadline, httpStatus) {
  const until = Math.min(deadline, Date.now() + AUTHENTICATION_READINESS_MS);
  let last;
  for (let sample = 0; sample < 64; sample++) {
    const timeout = Math.max(100, until - Date.now());
    const after = await captureAuthenticationSnapshot(page, origins, timeout);
    const health = buildHealthContext({ before, after, origins });
    const assessment = await evaluatePageHealth(page, health, {
      httpStatus, approvedOrigins: origins, timeoutMs: timeout,
    });
    last = { health, restoration: classifyRestoration({ health, live: assessment.live, approvedOrigins: origins }) };
    if (last.restoration.state === "authenticated" || Date.now() >= until) return last;
    // Observe application changes rather than sleeping or interacting. The
    // deadline also triggers one final sample if a change raced registration.
    await page.evaluate(ms => new Promise(resolve => {
      let timer;
      const finish = () => { observer.disconnect(); clearTimeout(timer); resolve(); };
      const observer = new MutationObserver(finish);
      observer.observe(document.documentElement, { subtree: true, attributes: true, childList: true });
      timer = setTimeout(finish, ms);
    }), Math.max(1, until - Date.now()));
  }
  return last;
}

export async function serveProtectedLogin(opts, dependencies = {}) {
  if (!opts.recoveryAttempt) {
    const { serveLiveLogin } = await import("./opencode-browser-login-live.mjs");
    return serveLiveLogin(opts, {
      loginSocket, readProtectedResult, writeProtectedResult, readApprovedState,
      captureSessionStorage, ...dependencies,
    });
  }
  return serveClosedProfileLogin(opts, dependencies);
}

// Legacy retained-profile recovery only. New logins never use this path.
export async function serveClosedProfileLogin(opts, dependencies = {}) {
  let profile, helperLease, proxyRelay, busy = false, ready = false, closed = false, stopped = false;
  let captureController = null;
  let capturePromise = null;
  let cleanupPromise = null;
  let captureConsumed = false, profileRetained = false, journalReady = false;
  const attempt = readProtectedResult(opts.configDir, opts.name)?.attempt ?? randomUUID();
  const expectedGeneration = statMetadata(opts.configDir, opts.name)?.generation ?? null;
  const referenceConfig = taskRoleConfig(opts.browser, "task");
  const server = net.createServer();
  const verifyProxy = () => {
    if (helperLease) (dependencies.verifySessionGeneration || verifySessionGeneration)(opts.configDir, opts.browser, helperLease.generation);
    const failure = proxyRelay?.getLastFailure();
    if (failure) throw new LoginError("login proxy failed; do not retry or fall back to direct routing");
  };
  const cleanup = ({ discard = false } = {}) => cleanupPromise ||= (async () => {
    closed = true;
    captureController?.abort();
    server.close();
    let browserReleased = false;
    try {
      await profile?.cancel();
      await capturePromise?.catch(() => {});
      if (profile?.status().phase === "capturing") throw new LoginError("capture browser ownership is unresolved");
      browserReleased = true;
      if (profile) {
        if (discard) {
          profile.dispose();
          writeLoginAttempt(opts.configDir, attempt, { ownership: "discarded" });
        } else {
          profile.retain(attempt);
          profileRetained = true;
        }
      }
    } finally {
      try {
        // Do not make the route available for rotation or another helper while
        // an uncertain browser can still own it. Relay failure is unresolved too.
        if (browserReleased) {
          await proxyRelay?.close();
          helperLease?.release();
        }
      } finally {
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", interrupt);
        process.removeListener("disconnect", disconnected);
      }
    }
    if (journalReady) writeLoginAttempt(opts.configDir, attempt, { cleanupComplete: true });
  })();
  const interrupt = () => {
    stopped = true;
    captureController?.abort();
    if (ready && !busy) {
      const result = { status: "capture-failed", name: opts.name, attempt, authentication: "not_captured",
        statePublished: false, captureConsumed, profileRetained: false, cleanupComplete: false,
        failure: { phase: "cleanup", code: "interrupted" } };
      try {
        writeProtectedResult(opts.configDir, opts.name, result);
        writeLoginAttempt(opts.configDir, attempt, { status: result.status, failure: result.failure });
      } catch { /* Preserve unresolved ownership if the journal is unavailable. */ }
      void cleanup().then(() => {
        result.cleanupComplete = true;
        result.profileRetained = profileRetained;
        writeProtectedResult(opts.configDir, opts.name, result);
      }).catch(() => {});
    }
  };
  const disconnected = () => { if (!ready) interrupt(); };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  process.once("disconnect", disconnected);
  try {
    writeLoginAttempt(opts.configDir, attempt, {
      name: opts.name, origins: opts.origins, expectedGeneration, ownership: "active",
      captureConsumed: false, cleanupComplete: false, status: "opening", workerPID: process.pid,
      checkUrl: sanitizeHealthUrl(opts.url)?.url,
      ...(opts.recoveryAttempt ? { recoveredFrom: opts.recoveryAttempt } : {}),
    });
    journalReady = true;
    const { chromium } = dependencies.chromium ? dependencies : await import("playwright");
    const executable = (dependencies.installedChromeExecutable || installedChromeExecutable)();
    assertBundledBrowserInstalled(chromium, referenceConfig, "task");
    if (opts.browser.proxy) {
      if (!opts.session || !opts.handoffId) throw new LoginError("proxied login requires session and handoff capability");
      helperLease = await (dependencies.joinLoginHelper || joinLoginHelper)(opts.configDir, opts.browser, {
        session: opts.session, handoffId: opts.handoffId,
      });
      proxyRelay = await (dependencies.createLocalProxyRelay || createLocalProxyRelay)({
        server: helperLease.server, credentials: helperLease.credentials,
      });
      verifyProxy();
    }
    if (opts.recoveryAttempt) {
      const source = readLoginAttempt(opts.configDir, opts.recoveryAttempt);
      if (opts.captureAuthorized !== true || source.proxySession !== (opts.session ?? null) ||
          source.proxyGeneration !== (helperLease?.generation ?? null) ||
          expectedGeneration !== (source.statePublished ? source.stagedGeneration : source.expectedGeneration)) {
        throw new LoginError("recovery proxy binding changed; no profile was reopened");
      }
    }
    writeLoginAttempt(opts.configDir, attempt, {
      proxySession: opts.session ?? null, proxyGeneration: helperLease?.generation ?? null,
    });
    const socketPath = loginSocket(opts.configDir, opts.name);
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
    fs.chmodSync(socketPath, 0o600);
    server.on("connection", socket => {
      let data = "";
      socket.setTimeout(OPERATION_TIMEOUT_MS + 5000, () => socket.destroy());
      socket.on("error", () => {});
      socket.on("data", async chunk => {
        data += chunk;
        if (data.length > 1024) { socket.destroy(); return; }
        if (!data.includes("\n")) return;
        socket.removeAllListeners("data");
        let action;
        try { ({ action } = JSON.parse(data)); } catch { socket.end(JSON.stringify({ error: "invalid login command" })); return; }
        if (action === "pending") {
          socket.end(JSON.stringify({ status: busy ? "completing" : ready ? profile.status().phase : "opening", name: opts.name }));
          return;
        }
        if (!ready || busy || closed) { socket.end(JSON.stringify({ error: "login worker is not ready or is busy" })); return; }
        if (!["complete", "cancel"].includes(action)) { socket.end(JSON.stringify({ error: "unknown login command" })); return; }
        busy = true;
        if (action === "complete" && profile.status().phase === "awaiting-human") {
          try {
            if (!await profile.confirmClosed?.({ userConfirmed: true })) {
              busy = false;
              socket.end(JSON.stringify({ error: "could not confirm closure; close the dedicated login window if still open, or inspect ownership; no capture started" }));
              return;
            }
          } catch {
            busy = false;
            socket.end(JSON.stringify({ error: "dedicated browser closure is unresolved; inspect before retrying" }));
            return;
          }
        }
        let timer;
        let published = false;
        let phase = "reference-launch", observedStatus = null;
        try {
          let captured = null;
          let verdict = "cancelled";
          if (stopped || closed) throw new LoginError("protected login was interrupted before capture");
          if (action === "complete") {
            verifyProxy();
            captureController = new AbortController();
            const deadline = Date.now() + OPERATION_TIMEOUT_MS;
            const remaining = () => Math.max(1, deadline - Date.now());
            timer = setTimeout(() => captureController.abort(), OPERATION_TIMEOUT_MS);
            // The logged-out reference comes from another profile, only after
            // the human window closes. Never instrument the human login window.
            const referenceBrowser = await chromium.launch({
              ...browserLaunchOptions(referenceConfig, true),
              timeout: remaining(),
              ...(proxyRelay ? { proxy: { server: proxyRelay.url } } : {}),
            });
            phase = "reference-context";
            let beforeSnapshot;
            const abortReference = () => { void referenceBrowser.close().catch(() => {}); };
            captureController.signal.addEventListener("abort", abortReference, { once: true });
            try {
              if (captureController.signal.aborted) throw new LoginError("login capture deadline expired");
              const referenceContext = await referenceBrowser.newContext(browserContextOptions(referenceConfig));
              const referencePage = await referenceContext.newPage();
              phase = "reference-navigation";
              const response = await referencePage.goto(opts.url, { waitUntil: "domcontentloaded", timeout: remaining() });
              observedStatus = response?.status() ?? null;
              verifyProxy();
              if (response?.status() >= 400) throw new LoginError("logged-out reference unavailable; no capture was attempted");
              phase = "reference-snapshot";
              beforeSnapshot = await captureLoginSnapshot(referencePage, opts.origins);
            } finally {
              captureController.signal.removeEventListener("abort", abortReference);
              await referenceBrowser.close();
            }
            if (captureController.signal.aborted) throw new LoginError("login capture deadline expired");
            phase = "capture-launch";
            observedStatus = null;
            // Durable intent precedes dispatch. A crash between this journal
            // write and launch is conservatively consumed, never replayed.
            writeLoginAttempt(opts.configDir, attempt, { captureConsumed: true, status: "capturing" });
            captureConsumed = true;
            writeProtectedResult(opts.configDir, opts.name, {
              status: "capturing", name: opts.name, attempt, captureConsumed, cleanupComplete: false,
            });
            capturePromise = profile.capture({
              userConfirmed: true, chromium, signal: captureController.signal, timeoutMs: remaining(),
              inspect: async captureContext => {
                phase = "capture-context";
                const page = captureContext.pages()[0] || await captureContext.newPage();
                phase = "capture-navigation";
                const response = await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: remaining() });
                observedStatus = response?.status() ?? null;
                verifyProxy();
                if (!response || response.status() >= 400) throw new LoginError("capture navigation unavailable");
                if (!opts.origins.includes(new URL(page.url()).origin)) {
                  return { authenticated: false };
                }
                phase = "capture-readiness";
                const { health, restoration } = await inspectReadyAuthentication(page, beforeSnapshot, opts.origins, deadline - 1000, response.status());
                if (restoration.state !== "authenticated") return { authenticated: false };
                const identityKey = randomUUID();
                const account = await (dependencies.observeLoginAccount || observeLoginAccount)(page, { identityKey });
                if (["access-denied", "logged-out"].includes(account.state)) return { authenticated: false };
                const sourceImage = account.state === "verified" ? undefined
                  : (await page.screenshot({ type: "png", timeout: remaining() })).toString("base64");
                phase = "state-extraction";
                const state = await readApprovedState(captureContext, opts.origins);
                const sessionStorage = opts.captureSessionStorage ? await captureSessionStorage(page, opts.origins) : undefined;
                return { authenticated: true, captured: { origins: opts.origins, checkUrl: health.checkUrl,
                  identityKey, accountDigest: account.accountDigest, sourceImage, storageState: state, health, ...(sessionStorage ? { sessionStorage } : {}) } };
              },
            });
            const result = await capturePromise;
            captured = result?.captured;
            verdict = result?.authenticated === true && captured ? "saved" : "not-captured";
            if (verdict === "saved") {
              verifyProxy();
              if (captureController.signal.aborted) throw new LoginError("login capture was interrupted before publication");
              phase = "verification";
              clearTimeout(timer);
              timer = setTimeout(() => captureController.abort(), 360000);
              const candidate = saveLoginCandidate(opts.configDir, attempt, captured);
              writeLoginAttempt(opts.configDir, attempt, { candidateHash: candidate.hash, candidateGeneration: candidate.candidate.generation });
              const verification = await (dependencies.verifyLoginCandidate || verifyLoginCandidate)({
                candidate: candidate.candidate, browserConfig: opts.browser, chromium,
                proxyServer: proxyRelay?.url, signal: captureController.signal,
                observeAccount: dependencies.observeLoginAccount || observeLoginAccount,
                identityDirectory: path.join(opts.configDir, "prometheus-login-recovery", attempt),
                ...(dependencies.reviewLoginIdentity ? { reviewIdentity: dependencies.reviewLoginIdentity } : {}),
              });
              writeLoginAttempt(opts.configDir, attempt, { verification: { ...verification, candidateHash: candidate.hash } });
              if (verification.state !== "verified" || !verification.sameAccount) {
                throw loginFailure(verification.reason === "off-approved-origin" ? "origin_scope_violation"
                  : verification.state === "account-mismatch" ? "account_mismatch"
                  : verification.state === "access-denied" ? "http_denied"
                  : verification.state === "logged-out" ? "authentication_not_restored"
                  : "account_verification_inconclusive", "verification");
              }
              phase = "publication";
              const staged = stageVerifiedLoginCandidate(opts.configDir, attempt, candidate.hash, verification);
              try {
                writeLoginAttempt(opts.configDir, attempt, { stagedGeneration: staged.generation });
                const publish = () => { phase = "publication"; return staged.publish(); };
                if (helperLease) {
                  phase = "proxy-binding";
                  await (dependencies.publishBoundAuthRecord || publishBoundAuthRecord)(opts.configDir, opts.session, opts.name, {
                    expectedGeneration: helperLease.generation, generation: staged.generation, publish,
                  });
                } else publish();
              } finally {
                published = staged.published;
                try { writeLoginAttempt(opts.configDir, attempt, { statePublished: published }); }
                finally { staged.release(); }
              }
            }
          }
          const result = {
            status: verdict, name: opts.name, attempt,
            cleanupComplete: false, captureConsumed, profileRetained: false,
            ...(action === "complete" ? { authentication: verdict === "saved" ? "verified" : "not_captured" } : {}),
          };
          phase = "receipt";
          writeLoginAttempt(opts.configDir, attempt, { status: verdict });
          writeProtectedResult(opts.configDir, opts.name, result);
          clearTimeout(timer);
          phase = "cleanup";
          await cleanup({ discard: action === "cancel" });
          result.cleanupComplete = true;
          result.profileRetained = profileRetained;
          writeProtectedResult(opts.configDir, opts.name, result);
          socket.end(JSON.stringify(result));
        } catch (error) {
          clearTimeout(timer);
          const failure = classifyLoginError(error, phase, stopped);
          const failureCode = stopped ? "interrupted" : captureController?.signal.aborted ? "timeout"
            : observedStatus >= 400 ? "http_denied" : failure.code;
          captureController?.abort();
          const result = {
            status: "capture-failed", name: opts.name, attempt,
            authentication: published ? "saved_unverified" : "not_captured", statePublished: published,
            cleanupComplete: false, captureConsumed, profileRetained,
            failure: { phase: failure.phase, code: failureCode,
              ...(observedStatus >= 400 ? { httpStatus: observedStatus } : {}) },
          };
          try { writeProtectedResult(opts.configDir, opts.name, result); }
          catch { /* Cleanup is mandatory even if the result store is unavailable. */ }
          try { writeLoginAttempt(opts.configDir, attempt, { status: result.status, failure: result.failure }); }
          catch { /* Still release browser and proxy ownership. */ }
          try {
            await cleanup();
            result.cleanupComplete = true;
            result.profileRetained = profileRetained;
            writeProtectedResult(opts.configDir, opts.name, result);
          } catch { /* Keep explicit unresolved ownership in the receipt. */ }
          socket.end(JSON.stringify(result));
        }
      });
    });
    if (stopped) throw new LoginError("protected login cancelled before opening");
    profile = await (dependencies.startProtectedLogin || startProtectedLogin)({
      configDir: opts.configDir, url: opts.url, origins: opts.origins, executable,
      proxyServer: proxyRelay?.url ?? null,
      recoveryAttempt: opts.recoveryAttempt, attempt, name: opts.name, captureAuthorized: opts.captureAuthorized,
    });
    if (stopped) throw new LoginError("protected login cancelled while opening");
    ready = true;
    writeLoginAttempt(opts.configDir, attempt, { status: "awaiting-user" });
    if (process.connected) process.send(opts.recoveryAttempt
      ? { status: "ready-for-capture", name: opts.name }
      : { status: "awaiting-user", name: opts.name, instruction: "Close the dedicated login window and confirm once when finished." });
    return { close: cleanup };
  } catch (error) {
    await cleanup().catch(() => {});
    if (process.connected) process.send({ error: "protected login could not open; inspect browser availability and proxy binding" });
    else throw error;
  }
}

export async function serveLogin(opts, dependencies = {}) {
  if (opts.browser.routing === "managed" || process.env.PROMETHEUS_BROWSER_MANAGED === "1") {
    return serveProtectedLogin(opts, dependencies);
  }
  let context, cdpBrowser, loginPage, profileDir, closing, beforeSnapshot = null, helperLease = null, proxyRelay = null, busy = false, listening = false, ready = false;
  const closeBrowser = async () => {
    if (cdpBrowser) {
      await loginPage?.close().catch(() => {});
      await cdpBrowser.close().catch(() => {});
    } else await context?.close().catch(() => {});
  };
  const server = net.createServer();
  const cleanup = () => closing ||= (async () => {
    if (listening) server.close();
    await closeBrowser();
    if (proxyRelay) await proxyRelay.close().catch(() => {});
    if (helperLease) {
      try { helperLease.release(); } catch {}
    }
    if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true });
    process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt);
    process.removeListener("disconnect", disconnected);
  })();
  const interrupt = () => { void cleanup(); };
  const disconnected = () => { if (!ready) void cleanup(); };
  process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt);
  process.once("disconnect", disconnected);
  try {
    opts = { ...opts, browser: loginBrowserConfig(opts.browser) };
    const socketPath = loginSocket(opts.configDir, opts.name);
    if (opts.browser.proxy) {
      if (!opts.session || !opts.handoffId) {
        throw new LoginError("proxied login requires session and handoff capability");
      }
      helperLease = await (dependencies.joinLoginHelper || joinLoginHelper)(
        opts.configDir,
        opts.browser,
        { session: opts.session, handoffId: opts.handoffId }
      );
      proxyRelay = await (dependencies.createLocalProxyRelay || createLocalProxyRelay)({
        server: helperLease.server,
        credentials: helperLease.credentials,
      });
    }
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
    listening = true;
    fs.chmodSync(socketPath, 0o600);
    server.on("connection", socket => {
      let data = "";
      socket.setTimeout(OPERATION_TIMEOUT_MS + 5000, () => socket.destroy());
      socket.on("error", () => {});
      socket.on("data", async chunk => {
        data += chunk;
        if (data.length > 1024) { socket.destroy(); return; }
        if (!data.includes("\n")) return;
        socket.removeAllListeners("data");
        let action;
        try { ({ action } = JSON.parse(data)); } catch { socket.end(JSON.stringify({ error: "invalid login command" })); return; }
        if (action === "pending") { socket.end(JSON.stringify({ status: !ready ? "opening" : busy ? "completing" : "awaiting-user", name: opts.name })); return; }
        if (!ready) { socket.end(JSON.stringify({ error: "login window is still opening" })); return; }
        if (busy || closing) { socket.end(JSON.stringify({ error: "login worker is busy" })); return; }
        if (!["complete", "cancel"].includes(action)) { socket.end(JSON.stringify({ error: "unknown login command" })); return; }
        busy = true;
        try {
          let captured = null;
          if (action === "complete") {
            captured = await beforeDeadline(
              () => captureConfirmedState(context, opts, { beforeSnapshot, preferredPage: loginPage }),
              Date.now() + OPERATION_TIMEOUT_MS,
            );
            if (opts.browser.proxy && helperLease) {
              (dependencies.verifySessionGeneration || verifySessionGeneration)(
                opts.configDir,
                opts.browser,
                helperLease.generation
              );
            }
            saveState({ configDir: opts.configDir, name: opts.name, origins: opts.origins, ...captured, verification: { method: "user-confirmed" } });
            if (opts.browser.proxy && helperLease) {
              await (dependencies.bindAuthRecord || bindAuthRecord)(
                opts.configDir,
                opts.session,
                opts.name,
                { expectedGeneration: helperLease.generation }
              );
            }
          }
          await cleanup();
          socket.end(JSON.stringify({
            status: action === "complete" ? "saved" : "cancelled",
            name: opts.name,
            ...(action === "complete" ? {
              authentication: "unverified",
              ...(captured?.health ? { healthCheck: { captured: true, checkUrl: captured.health.checkUrl } } : {}),
            } : {}),
          }));
        } catch (error) {
          const safeMsg = sanitizePoolProxyError(error, opts.browser, helperLease?.credentials);
          socket.end(JSON.stringify({
            error: error instanceof LoginError || error instanceof BrowserSessionError
              ? safeMsg
              : "login operation failed; inspect pending status and saved-state metadata before retrying",
          }));
          busy = false;
        }
      });
    });
    const { chromium } = dependencies.chromium ? dependencies : await import("playwright");
    if (opts.browser.executionMode === "external-cdp") {
      ({ browser: cdpBrowser, context } = await (dependencies.launchExternalCdpContext || launchExternalCdpContext)(chromium, opts.browser, { headless: false }));
    } else {
      if (opts.browser.identityProfile === true || opts.browser.identityProfile === "random") {
        opts.browser = validateBrowserConfig({ ...opts.browser, identityProfile: resolveIdentityProfile(opts.browser).id });
      }
      const engines = dependencies.chromium ? dependencies : undefined;
      const browserType = await selectBrowserType(chromium, opts.browser, engines);
      if (opts.browser.automationCompatibility === undefined && browserType === chromium) {
        opts.browser = { ...opts.browser, automationCompatibility: true };
      }
      if (opts.browser.proxy && helperLease) {
        (dependencies.verifySessionGeneration || verifySessionGeneration)(
          opts.configDir,
          opts.browser,
          helperLease.generation
        );
      }
      profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "prometheus-login-"));
      const profile = resolveIdentityProfile(opts.browser || {});
      const contextOpts = browserContextOptions(opts.browser);
      if (profile?.userAgent && !contextOpts.userAgent) contextOpts.userAgent = profile.userAgent;
      context = await browserType.launchPersistentContext(profileDir, {
        ...browserLaunchOptions(opts.browser, false),
        ...(proxyRelay ? { proxy: { server: proxyRelay.url } } : {}),
        ...contextOpts,
      });
      if (opts.browser?.automationCompatibility) await applyAutomationCompatibility(context);
      if (profile) await applyBrowserProfile(context, profile);
    }
    if (closing) { await closeBrowser(); if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true }); return; }
    context.once("close", () => { void cleanup(); });
    loginPage = cdpBrowser ? await context.newPage() : context.pages()[0] ?? await context.newPage();
    if (closing) { await closeBrowser(); return; }
    proxyRelay?.clearLastFailure();
    const loginResp = await loginPage.goto(opts.url, { waitUntil: "domcontentloaded", timeout: OPERATION_TIMEOUT_MS });
    const relayFailure = proxyRelay?.getLastFailure();
    if (loginResp?.status() === 407 || relayFailure?.kind === "proxy_auth") {
      throw new LoginError("proxy authentication failed (HTTP 407); do not retry automatically or fall back to direct connection");
    }
    if (relayFailure?.kind === "proxy_connection") {
      throw new LoginError(`proxy connection failed (${relayFailure.code}); do not retry automatically or fall back to direct connection`);
    }
    beforeSnapshot = await captureLoginSnapshot(loginPage, opts.origins);
    ready = true;
    if (process.connected) process.send({ status: "awaiting-user", name: opts.name });
  } catch (error) {
    const relayFailure = proxyRelay?.getLastFailure();
    const message = relayFailure?.kind === "proxy_auth"
      ? "proxy authentication failed (HTTP 407); do not retry automatically or fall back to direct connection"
      : relayFailure?.kind === "proxy_connection"
        ? `proxy connection failed (${relayFailure.code}); do not retry automatically or fall back to direct connection`
        : error instanceof LoginError || error instanceof BrowserSessionError
          ? sanitizePoolProxyError(error, opts.browser, helperLease?.credentials)
          : "login window could not open; check graphical session and browser installation";
    await cleanup();
    if (process.connected) process.send({ error: message }, () => { if (process.connected) process.disconnect(); });
  }
}

function status(args) {
  const configDir = requireConfigDir(args);
  if (args.name && args.name !== true) {
    const meta = statMetadata(configDir, args.name);
    process.stdout.write(meta ? `[${meta.name}] origins=${meta.origins.join(",")} capturedAt=${meta.capturedAt}${meta.checkUrl ? ` checkUrl=${meta.checkUrl}` : ""}\n` : `[missing] ${args.name}\n`);
    return 0;
  }
  const rows = listStates(configDir);
  if (!rows.length) { process.stdout.write("No captured sessions\n"); return 0; }
  for (const meta of rows) process.stdout.write(`[${meta.name}] origins=${(meta.origins || []).join(",")} capturedAt=${meta.capturedAt ?? "?"}${meta.checkUrl ? ` checkUrl=${meta.checkUrl}` : ""}\n`);
  return 0;
}

function health(args) {
  const configDir = requireConfigDir(args);
  if (!args.name || args.name === true) throw new LoginError("--name is required for health");
  const info = readHealthContext(configDir, args.name);
  if (!info) { process.stdout.write(`[missing] ${args.name}\n`); return 1; }
  process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
  return 0;
}

function remove(args) {
  const configDir = requireConfigDir(args);
  if (!args.name || args.name === true) throw new LoginError("--name is required for remove");
  process.stdout.write(removeState(configDir, args.name) ? `Removed captured session "${args.name}"\n` : `No captured session "${args.name}"\n`);
  return 0;
}

export async function main(argv, dependencies = {}) {
  const args = parseArgs(argv);
  const action = args._[0];
  switch (action) {
    case "start": {
      const opts = validateStartArgs(args);
      assertGraphicalSession();
      const protectedLogin = opts.browser.routing === "managed" || process.env.PROMETHEUS_BROWSER_MANAGED === "1";
      if (protectedLogin) installedChromeExecutable();
      assertBundledBrowserInstalled((await import("playwright")).chromium,
        protectedLogin ? taskRoleConfig(opts.browser, "task") : opts.browser, protectedLogin ? "task" : "login");
      process.stdout.write(`${JSON.stringify(await startLogin(opts, dependencies))}\n`);
      return 0;
    }
    case "complete":
    case "cancel":
    case "preserve":
    case "pending":
      process.stdout.write(`${JSON.stringify(await loginCommand(requireConfigDir(args), args.name, action))}\n`);
      return 0;
    case "worker":
      if (!process.send) throw new LoginError("login worker requires its private parent channel");
      process.once("message", opts => {
        // Register before dynamic imports so an immediate cancellation is not lost.
        const controller = new AbortController();
        const cancel = message => {
          if (opts.startupAttempt && message?.cancelPreparation === opts.startupAttempt) controller.abort();
        };
        process.on("message", cancel);
        void (dependencies.serveLogin || serveLogin)(opts, { preparationSignal: controller.signal }).catch(error => {
          const diagnostic = startupDiagnostic(error?.diagnostic, opts.startupAttempt) || recordedStartup(opts);
          if (process.connected) process.send({ error: "login preparation failed", ...(diagnostic ? { diagnostic } : {}) },
            () => { if (process.connected) process.disconnect(); });
        }).finally(() => process.off("message", cancel));
      });
      return null;
    case "capture":
      throw new LoginError("blocking capture was removed; use start, ask the user to log in and reply, then complete");
    case "status":
      return status(args);
    case "health":
      return health(args);
    case "recovery-list":
      process.stdout.write(`${JSON.stringify(listLoginAttempts(requireConfigDir(args), args.name), null, 2)}\n`);
      return 0;
    case "recovery-status": {
      const configDir = requireConfigDir(args);
      const value = readLoginAttempt(configDir, args.attempt);
      if (args.name && args.name !== value.name) throw new LoginError("recovery attempt does not match name");
      const current = statMetadata(configDir, value.name);
      const publication = value.stagedGeneration && current?.generation === value.stagedGeneration ? "published"
        : (current?.generation ?? null) === value.expectedGeneration ? "previous-preserved" : "generation-changed";
      const binding = value.proxySession ? getSessionAuthRecords(configDir, value.proxySession, {
        name: value.name, generation: value.stagedGeneration,
      }) : null;
      process.stdout.write(`${JSON.stringify({ ...publicLoginAttempt(value), publication,
        proxyAssociation: !value.proxySession ? "not-required" : publication === "published" &&
          binding?.generation === value.proxyGeneration && binding.authRecords.includes(value.name) ? "bound" : "not-confirmed",
      }, null, 2)}\n`);
      return 0;
    }
    case "discard":
      if (!args.name || args.name === true) throw new LoginError("--name is required for discard");
      process.stdout.write(`${JSON.stringify(discardLoginAttempt(requireConfigDir(args), args.attempt, args.name))}\n`);
      return 0;
    case "recover": {
      const configDir = requireConfigDir(args);
      const source = readLoginAttempt(configDir, args.attempt);
      if (args["authorize-capture"] !== true || !args.name || args.name !== source.name ||
          source.ownership !== "retained" || source.cleanupComplete !== true || !source.checkUrl) {
        throw new LoginError("recover requires --name, --attempt, and fresh explicit --authorize-capture; it never starts human sign-in");
      }
      const opts = validateStartArgs({ ...args, url: source.checkUrl, origin: source.origins,
        ...(source.proxySession ? { session: source.proxySession } : {}) });
      await startLogin({ ...opts, recoveryAttempt: source.attempt, captureAuthorized: true }, dependencies);
      process.stdout.write(`${JSON.stringify(await loginCommand(configDir, opts.name, "complete"))}\n`);
      return 0;
    }
    case "remove":
      return remove(args);
    default:
      process.stderr.write("usage: opencode-browser-login.mjs <start|complete|cancel|preserve|pending|status|health|remove|recovery-list|recovery-status|recover|discard> --config-dir <dir> [--name <name>] ...\n");
      throw new LoginError(action ? `unknown action: ${action}` : "no action given");
  }
}

// Native OpenCode imports this library from a compiled Bun executable whose
// argv can name a virtual filesystem entry. That entry is not a CLI script.
let isMainModule = false;
try { isMainModule = Boolean(process.argv[1]) && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]); } catch {}
if (isMainModule) {
  main(process.argv.slice(2))
    .then((code) => { if (code !== null) process.exit(code ?? 0); })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}

export { parseArgs, LoginError };
