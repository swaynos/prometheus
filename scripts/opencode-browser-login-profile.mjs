// Protected login lifecycle. The human phase is an ordinary Chrome process,
// never a Playwright launch. New handoffs attach with native human approval.
// Closed-profile capture remains available only for explicit retained recovery.
import fs from "node:fs";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveChromeExecutablePath } from "./opencode-browser-runtime.mjs";
import { retainLoginProfile, claimRetainedLogin } from "./opencode-browser-login-recovery.mjs";
import { attachLoginBrowser } from "./opencode-browser-login-attachment.mjs";

// WindowServer metadata only. Never use Apple Events against Chrome, debugging,
// page inspection, or screenshots to decide whether the human window closed.
export function macLoginContentWindows(windows, pid) {
  if (!Array.isArray(windows) || !Number.isSafeInteger(pid) || pid <= 0) return null;
  let content = false;
  for (const window of windows) {
    if (window.kCGWindowOwnerPID !== pid) continue;
    if (!Number.isFinite(window.kCGWindowLayer)) return null;
    if (window.kCGWindowLayer !== 0) continue;
    const bounds = window.kCGWindowBounds;
    if (!bounds || !Number.isFinite(bounds.Width) || !Number.isFinite(bounds.Height)) return null;
    // Chrome's off-screen menu/utility surfaces can remain after its last
    // document closes. Count minimized/off-screen document-sized windows too.
    if (bounds.Width >= 200 && bounds.Height >= 100) content = true;
  }
  return content;
}

export async function macLoginWindowClosed(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const script = `ObjC.import("CoreGraphics");
    const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 << 4, 0)));
    const content = (${macLoginContentWindows.toString()})(windows, ${pid});
    JSON.stringify({ closed: content === false });`;
  try {
    const { stdout } = await promisify(execFile)("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], {
      timeout: 5000, maxBuffer: 1024,
    });
    return JSON.parse(stdout).closed === true;
  } catch { return false; }
}

export function ordinaryLoginArguments({ profileDir, url, proxyServer }) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") throw new Error("human login requires an approved HTTPS URL");
  if (!path.isAbsolute(profileDir)) throw new Error("login profile must be absolute");
  if (proxyServer) {
    const proxy = new URL(proxyServer);
    if (proxy.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(proxy.hostname) ||
        proxy.username || proxy.password || proxy.pathname !== "/" || proxy.search || proxy.hash) {
      throw new Error("human login proxy must be the owned loopback relay");
    }
  }
  return [
    `--user-data-dir=${profileDir}`, "--no-first-run", "--no-default-browser-check",
    ...(proxyServer ? [`--proxy-server=${proxyServer}`] : []),
    "--new-window", parsed.href,
  ];
}

export function installedChromeExecutable() {
  const executable = resolveChromeExecutablePath(null, "chrome");
  if (!["Google Chrome", "google-chrome", "google-chrome-stable"].includes(path.basename(executable))) {
    throw new Error("installed Google Chrome is required; bundled Chromium is not a login substitute");
  }
  return executable;
}

export async function startProtectedLogin({
  configDir, url, origins, proxyServer = null, executable = installedChromeExecutable(),
  recoveryAttempt = null, attempt = null, name = null, captureAuthorized = false,
}, dependencies = {}) {
  const approved = new URL(url).origin;
  if (!Array.isArray(origins) || !origins.includes(approved)) throw new Error("login origin is not approved");
  if (!path.isAbsolute(configDir)) throw new Error("login configuration directory must be absolute");
  const configInfo = fs.lstatSync(configDir);
  if (!configInfo.isDirectory() || configInfo.isSymbolicLink() || (configInfo.mode & 0o022)) {
    throw new Error("login configuration root must be owner-controlled");
  }
  // Existing roots must be real private directories. Never traverse a symlink.
  let root = configDir;
  for (const segment of ["prometheus-logins", "profiles"]) {
    root = path.join(root, segment);
    try { fs.mkdirSync(root, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const info = fs.lstatSync(root);
    if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077)) {
      throw new Error("login profile root must be an owner-only directory");
    }
  }
  const profileDir = fs.mkdtempSync(path.join(root, "login-"));
  fs.chmodSync(profileDir, 0o700);
  let child = null;
  let phase = "opening";
  let consumed = false;
  let launchError = false;
  try {
    if (recoveryAttempt) {
      if (captureAuthorized !== true) throw new Error("fresh explicit capture authorization is required for recovery");
      claimRetainedLogin(configDir, recoveryAttempt, attempt, profileDir, name);
      phase = "awaiting-confirmation";
    } else {
      child = (dependencies.spawn || spawn)(executable, ordinaryLoginArguments({ profileDir, url, proxyServer }), {
        stdio: "ignore", shell: false,
      });
      child.on("exit", () => { if (phase === "awaiting-human") phase = "awaiting-confirmation"; });
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", () => { launchError = true; reject(new Error("ordinary login Chrome could not start")); });
      });
      phase = child.exitCode !== null || child.signalCode !== null ? "awaiting-confirmation" : "awaiting-human";
    }
  } catch (error) {
    // A failed transfer can contain the only completed login. Never delete it.
    if (!recoveryAttempt) fs.rmSync(profileDir, { recursive: true });
    throw error;
  }
  return {
    status: () => ({ phase, captureConsumed: consumed }),
    identity: () => ({ pid: child?.pid ?? null, profileDir, executable }),
    async captureLive({ userConfirmed, chromium, inspect, signal, onPhase, beforeCapture } = {}) {
      if (userConfirmed !== true) throw new Error("explicit human completion confirmation required");
      if (consumed) throw new Error("the single authorized capture has already been consumed");
      if (phase !== "awaiting-human") throw new Error("live handoff is not eligible for dispatch; inspect the existing attempt");
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        throw new Error("original login browser is unavailable; preserve the profile for authorized recovery");
      }
      if (typeof inspect !== "function" || typeof beforeCapture !== "function") throw new Error("durable capture authorization required");
      let connection;
      let timer;
      const browserExit = new AbortController();
      const browserExited = () => browserExit.abort();
      child.once("exit", browserExited);
      const handoffSignal = signal ? AbortSignal.any([signal, browserExit.signal]) : browserExit.signal;
      phase = "handoff-confirmed";
      try {
        connection = await (dependencies.attachLoginBrowser || attachLoginBrowser)(
          { pid: child.pid, profileDir, executable },
          { chromium, signal: handoffSignal, onPhase: value => { phase = value; onPhase?.(value); } });
        handoffSignal.throwIfAborted();
        // Persist consumption immediately before reading authentication, not
        // before the indefinite native approval wait.
        beforeCapture();
        consumed = true;
        phase = "capturing";
        const result = await Promise.race([
          inspect(connection.context),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("authentication capture deadline expired; inspect before retrying")), 30000);
          }),
        ]);
        handoffSignal.throwIfAborted();
        phase = "candidate-saved";
        return result;
      } catch (error) {
        phase = "recovery-required";
        throw error;
      } finally {
        clearTimeout(timer);
        child.removeListener("exit", browserExited);
        // Disconnect only. On failure the human's working browser stays open.
        if (connection) {
          try { await connection.disconnect(); }
          catch { phase = "recovery-required"; throw new Error("debugging disconnection is unresolved"); }
        }
      }
    },
    async confirmClosed({ userConfirmed } = {}) {
      if (userConfirmed !== true) throw new Error("explicit human completion confirmation required");
      if (!child || child.exitCode !== null || child.signalCode !== null) return true;
      if ((dependencies.platform ?? process.platform) !== "darwin" ||
          !await (dependencies.macLoginWindowClosed || macLoginWindowClosed)(child.pid)) return false;
      // Only after explicit handback and positive absence of document windows:
      // gracefully finish this owned process so its profile can be reopened.
      if (child && child.exitCode === null && child.signalCode === null) {
        let timer;
        const stopped = new Promise(resolve => child.once("exit", resolve));
        if (!child.kill("SIGTERM")) throw new Error("dedicated browser closure is unresolved");
        try {
          await Promise.race([stopped, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("dedicated browser closure is unresolved")), 5000);
          })]);
        } finally { clearTimeout(timer); }
      }
      return true;
    },
    async cancel() {
      if (child && child.exitCode === null && child.signalCode === null) {
        const stopped = new Promise(resolve => child.once("exit", resolve));
        child.kill("SIGTERM");
        let timer;
        try {
          await Promise.race([stopped, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("dedicated login browser still owns its profile")), 5000);
          })]);
        } finally { clearTimeout(timer); }
      }
      if (phase !== "capturing") phase = "cancelled";
    },
    async capture({ userConfirmed, chromium, inspect, signal, timeoutMs = 30_000 } = {}) {
      if (userConfirmed !== true) throw new Error("explicit human completion confirmation required");
      if (consumed) throw new Error("the single authorized capture has already been consumed");
      if (launchError) throw new Error("ordinary login Chrome did not start");
      if (child && child.exitCode === null && child.signalCode === null) throw new Error("close the dedicated login window before capture");
      if (phase !== "awaiting-confirmation") throw new Error("login profile is no longer available for capture");
      if (typeof inspect !== "function" || typeof chromium?.launchPersistentContext !== "function") {
        throw new Error("capture verification is required");
      }
      if (signal?.aborted) throw new Error("capture cancelled before dispatch");
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error("capture timeout must be bounded");
      // Mark before launch: an interrupted or failed launch is not replayable.
      consumed = true;
      phase = "capturing";
      let context;
      const abort = () => { void context?.close().catch(() => {}); };
      signal?.addEventListener("abort", abort, { once: true });
      try {
        context = await chromium.launchPersistentContext(profileDir, {
          channel: "chrome", executablePath: executable, headless: true, timeout: timeoutMs,
          // Ordinary Chrome encrypts cookies with its native OS credential
          // store. Playwright's test keychain/password-store defaults cannot
          // decrypt that existing profile and must not replace its identity.
          ignoreDefaultArgs: ["--use-mock-keychain", "--password-store=basic"],
          ...(proxyServer ? { proxy: { server: proxyServer } } : {}),
        });
        if (signal?.aborted) throw new Error("capture interrupted; outcome must be inspected");
        const result = await inspect(context, { origins: origins.slice(), signal });
        if (signal?.aborted) throw new Error("capture interrupted; outcome must be inspected");
        phase = result?.authenticated === true ? "captured" : "not-captured";
        return result;
      } catch (error) {
        phase = "capture-failed";
        throw error;
      } finally {
        signal?.removeEventListener("abort", abort);
        // A rejected close is unresolved ownership, not successful cleanup.
        try { await context?.close(); }
        catch (error) { phase = "capturing"; throw error; }
      }
    },
    retain(attempt) {
      if (phase === "capturing" || (child && child.exitCode === null && child.signalCode === null)) {
        throw new Error("login profile is still owned; cannot retain before shutdown");
      }
      retainLoginProfile(configDir, attempt, profileDir);
      phase = "retained";
    },
    dispose() {
      if (phase === "retained") throw new Error("retained profile requires explicit recovery discard");
      if (phase === "capturing" || (child && child.exitCode === null && child.signalCode === null)) {
        throw new Error("login profile is still owned; close the browser before cleanup");
      }
      fs.rmSync(profileDir, { recursive: true });
      phase = "closed";
    },
  };
}
