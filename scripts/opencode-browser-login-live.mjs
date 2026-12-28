// Protected live login orchestration. Human waits do not hold command sockets or
// state-record locks. Failed handoffs retain the original Chrome and its route.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { preparationFailure, startupDiagnostic } from "./opencode-browser-login-diagnostics.mjs";
import { startProtectedLogin, installedChromeExecutable } from "./opencode-browser-login-profile.mjs";
import { statMetadata } from "./opencode-browser-state.mjs";
import { writeLoginAttempt, LOGIN_HANDOFF_VERSION } from "./opencode-browser-login-recovery.mjs";
import { saveLoginCandidate, readLoginCandidate, stageVerifiedLoginCandidate, discardLoginCandidate } from "./opencode-browser-login-candidate.mjs";
import { observeLoginAccount, verifyLoginCandidate, loginAccessDenied, loginFailure, classifyLoginError } from "./opencode-browser-login-verification.mjs";
import { captureAuthenticationSnapshot, buildHealthContext, sanitizeHealthUrl, DEFAULT_CAPTURE_TIMEOUT_MS } from "./opencode-browser-health.mjs";
import { taskRoleConfig } from "./opencode-browser-routing.mjs";
import { browserLaunchOptions, browserContextOptions, assertBundledBrowserInstalled, createLocalProxyRelay } from "./opencode-browser-runtime.mjs";
import { joinLoginHelper, verifySessionGeneration, publishBoundAuthRecord } from "./opencode-browser-sessions.mjs";

export async function serveLiveLogin(opts, dependencies) {
  const { loginSocket, readProtectedResult, writeProtectedResult, readApprovedState, captureSessionStorage } = dependencies;
  const { preparationSignal } = dependencies;
  const attempt = readProtectedResult(opts.configDir, opts.name)?.attempt ?? randomUUID();
  if (opts.startupAttempt && opts.startupAttempt !== attempt) throw new Error("login attempt changed before startup");
  const expectedGeneration = statMetadata(opts.configDir, opts.name)?.generation ?? null;
  const server = net.createServer();
  const controller = new AbortController();
  let profile, lease, relay, activeOperation, confirmed = false, closed = false, resolutionStarted = false;
  let candidateHash, verification, fallbackScope;
  let result = { name: opts.name, attempt, status: "opening", phase: "preparation",
    authentication: "not_captured", captureConsumed: false, statePublished: false,
    profileRetained: false, cleanupComplete: false };
  const observeAccount = dependencies.observeLoginAccount || observeLoginAccount;
  const update = updates => {
    result = { ...result, ...updates };
    writeLoginAttempt(opts.configDir, attempt, { ...updates, status: result.status, phase: result.phase });
    writeProtectedResult(opts.configDir, opts.name, result);
    return { ...result };
  };
  const checkRoute = () => {
    controller.signal.throwIfAborted();
    if (lease) (dependencies.verifySessionGeneration || verifySessionGeneration)(opts.configDir, opts.browser, lease.generation);
    if (relay?.getLastFailure()) throw new Error("login proxy failed");
  };
  const release = async ({ discard = false } = {}) => {
    await profile?.cancel(); // Only successful publication or explicit cancel calls this.
    if (profile) {
      if (discard) {
        profile.dispose();
        discardLoginCandidate(opts.configDir, attempt);
        writeLoginAttempt(opts.configDir, attempt, { ownership: "discarded" });
      }
      else profile.retain(attempt);
    }
    await relay?.close();
    lease?.release();
    closed = true;
    server.close();
    process.removeListener("SIGTERM", interrupt);
    process.removeListener("SIGINT", interrupt);
    return update({ cleanupComplete: true, profileRetained: !discard && Boolean(profile) });
  };
  const fail = (phase, code = "operation_failed") => {
    // Do not close the human's authenticated browser on failure or interruption.
    // Keep the worker and proxy ownership inspectable and available for cancel.
    return update({ status: "recovery-required", phase,
      authentication: result.statePublished ? "verified" : candidateHash ? "candidate_unverified" : "not_captured",
      failure: { phase, code }, cleanupComplete: false });
  };
  const interrupt = () => {
    controller.abort();
    fail("attachment", "interrupted");
    // Keep the private control socket while the original browser is still
    // owned. Explicit preserve/cancel can resolve ownership after interruption.
    process.removeListener("SIGTERM", interrupt);
    process.removeListener("SIGINT", interrupt);
  };
  const deadline = performance.now() + Math.min(30000, opts.prepareUntil === undefined ? 30000 : opts.prepareUntil - Date.now());
  let operation = "preflight", phase = "preparation", since = performance.now(), timeoutMs = 0, httpStatus;
  let reference, primary, cleanupFailure;
  const begin = (stage, step, limit = Infinity) => {
    phase = stage;
    operation = step;
    if (result.phase !== stage) update({ phase });
    since = performance.now();
    timeoutMs = Math.max(0, Math.min(limit, Math.floor(deadline - since)));
    if (!timeoutMs) throw loginFailure("deadline", stage);
    preparationSignal?.throwIfAborted();
    return timeoutMs;
  };
  const measure = error => preparationFailure(error, { phase, operation, timeoutMs, httpStatus,
    elapsedMs: Math.round(performance.now() - since) });
  // The watchdog is the last resort. Bound passive Playwright operations too;
  // closing the reference browser cancels the outstanding work on expiry.
  const bounded = async run => {
    let timer, abort;
    try {
      return await Promise.race([run(), new Promise((_, reject) => {
        abort = () => reject(preparationSignal.reason);
        preparationSignal?.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => reject(loginFailure("deadline", phase)), timeoutMs);
      })]);
    } finally {
      clearTimeout(timer);
      preparationSignal?.removeEventListener("abort", abort);
    }
  };
  const cleanup = async (step, close) => {
    const start = performance.now();
    try { await close(); }
    catch (error) {
      cleanupFailure ??= preparationFailure(error, { phase: "cleanup", operation: step,
        elapsedMs: Math.round(performance.now() - start), timeoutMs: 0 });
    }
  };
  writeLoginAttempt(opts.configDir, attempt, { name: opts.name, origins: opts.origins, expectedGeneration,
    ownership: "active", captureConsumed: false, cleanupComplete: false, status: "opening", workerPID: process.pid,
    nativeSessionID: opts.nativeSessionID ?? null, nativeCapability: opts.nativeCapability ?? null,
    handoffVersion: LOGIN_HANDOFF_VERSION, checkUrl: sanitizeHealthUrl(opts.url)?.url });
  try {
    begin("preparation", "preflight");
    if (!dependencies.startProtectedLogin && process.platform !== "darwin") {
      throw loginFailure("native_handoff_unavailable", "preparation");
    }
    begin("reference-launch", "preflight");
    const { chromium } = dependencies.chromium ? dependencies : await import("playwright");
    const config = taskRoleConfig(opts.browser, "task");
    assertBundledBrowserInstalled(chromium, config, "task");
    if (opts.browser.proxy) {
      begin("reference-launch", "join_proxy");
      lease = await (dependencies.joinLoginHelper || joinLoginHelper)(opts.configDir, opts.browser,
        { session: opts.session, handoffId: opts.handoffId });
      relay = await (dependencies.createLocalProxyRelay || createLocalProxyRelay)({ server: lease.server, credentials: lease.credentials });
      checkRoute();
    }
    writeLoginAttempt(opts.configDir, attempt, { proxySession: opts.session ?? null, proxyGeneration: lease?.generation ?? null });
    // Reference traffic finishes BEFORE the human window exists.
    reference = await chromium.launch({ ...browserLaunchOptions(config, true), timeout: begin("reference-launch", "launch_reference"),
      ...(relay ? { proxy: { server: relay.url } } : {}) });
    begin("reference-context", "create_context");
    const context = await bounded(() => reference.newContext(browserContextOptions(config)));
    begin("reference-context", "create_page");
    const page = await bounded(() => context.newPage());
    begin("reference-navigation", "page_goto");
    const response = await bounded(() => page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: timeoutMs }));
    const status = response?.status();
    if (Number.isInteger(status) && status >= 100 && status <= 599) httpStatus = status;
    begin("reference-navigation", "verify_route");
    checkRoute();
    begin("reference-navigation", "inspect_denial");
    if (await bounded(() => loginAccessDenied(page, httpStatus))) {
      // A denial is never permission to navigate again in another browser.
      throw Object.assign(new Error("logged-out reference access denied; human login was not started"), { loginCode: "http_denied" });
    }
    begin("reference-snapshot", "capture_reference", DEFAULT_CAPTURE_TIMEOUT_MS);
    const before = await bounded(() => captureAuthenticationSnapshot(page, opts.origins, timeoutMs));
    httpStatus = undefined;
    await cleanup("close_reference", () => reference.close());
    reference = null;
    if (cleanupFailure) {
      primary = cleanupFailure;
      cleanupFailure = undefined;
      throw new Error("reference cleanup failed");
    }
    begin("human-launch", "launch_chrome");
    profile = await (dependencies.startProtectedLogin || startProtectedLogin)({
      configDir: opts.configDir, name: opts.name, attempt, url: opts.url, origins: opts.origins,
      executable: (dependencies.installedChromeExecutable || installedChromeExecutable)(), proxyServer: relay?.url,
    });
    // Once Chrome is owned, finish opening the control socket even if a
    // cancellation raced spawn. Native interruption now needs that socket.
    operation = "open_control";
    since = performance.now();
    timeoutMs = Math.max(0, Math.floor(deadline - since));
    if (profile.identity) {
      const identity = profile.identity();
      writeLoginAttempt(opts.configDir, attempt, { browserPID: identity.pid, profileDirectory: identity.profileDir });
    }
    update({ status: "awaiting-user", phase: "awaiting-human" });
    const publish = async () => {
      checkRoute();
      const staged = stageVerifiedLoginCandidate(opts.configDir, attempt, candidateHash, verification);
      try {
        writeLoginAttempt(opts.configDir, attempt, { stagedGeneration: staged.generation });
        update({ phase: "publication" });
        if (lease) await (dependencies.publishBoundAuthRecord || publishBoundAuthRecord)(opts.configDir, opts.session, opts.name,
          { expectedGeneration: lease.generation, generation: staged.generation, publish: () => staged.publish() });
        else staged.publish();
      } finally {
        try { update({ statePublished: staged.published }); }
        finally { staged.release(); }
      }
      update({ status: "verified", authentication: "verified", phase: "releasing", verification });
      await release();
    };
    const verify = async (distribution = "chromium") => {
      checkRoute();
      update({ phase: "verifying" });
      const candidate = readLoginCandidate(opts.configDir, attempt, candidateHash);
      verification = await (dependencies.verifyLoginCandidate || verifyLoginCandidate)({
        candidate, browserConfig: opts.browser, chromium, proxyServer: relay?.url,
        signal: controller.signal, distribution, observeAccount,
        identityDirectory: path.join(opts.configDir, "prometheus-login-recovery", attempt),
        ...(dependencies.reviewLoginIdentity ? { reviewIdentity: dependencies.reviewLoginIdentity } : {}),
      });
      checkRoute();
      update({ verification });
      writeLoginAttempt(opts.configDir, attempt, { verification: { ...verification, candidateHash } });
      if (verification.state === "verified" && verification.sameAccount === true) return publish();
      if (verification.state === "logged-out" && distribution === "chromium" && opts.nativeSessionID && opts.nativeCapability) {
        fallbackScope = { sessionID: opts.nativeSessionID, record: opts.name, generation: candidate.generation,
          origin: new URL(candidate.checkUrl).origin, proxySession: opts.session ?? null, proxyGeneration: lease?.generation ?? null };
        update({ phase: "awaiting-fallback-approval" });
        return;
      }
      fail("verification", verification.reason === "off-approved-origin" ? "origin_scope_violation"
        : verification.state === "account-mismatch" ? "account_mismatch"
        : verification.state === "access-denied" ? "http_denied"
        : verification.state === "logged-out" ? "authentication_not_restored" : "account_verification_inconclusive");
    };
    const handoff = async () => {
      try {
        const identityKey = randomUUID();
        const captured = await profile.captureLive({
          userConfirmed: true, chromium, signal: controller.signal,
          onPhase: phase => update({ phase }),
          beforeCapture: () => update({ captureConsumed: true, phase: "capturing" }),
          inspect: async context => {
            checkRoute();
            // Select the existing application tab. Never navigate or reload it.
            const pages = context.pages().filter(page => {
              try { return opts.origins.includes(new URL(page.url()).origin); } catch { return false; }
            });
            update({ phase: "capture-readiness" });
            if (pages.length !== 1) throw loginFailure("authentication_inconclusive", "capture-readiness");
            const page = pages[0];
            const account = await observeAccount(page, { identityKey });
            if (["access-denied", "logged-out"].includes(account.state)) {
              throw loginFailure(account.state === "access-denied" ? "http_denied" : "authentication_not_restored", "capture-readiness");
            }
            const after = await captureAuthenticationSnapshot(page, opts.origins);
            if (!after || after.hasAuthForm) throw loginFailure("authentication_inconclusive", "capture-readiness");
            const health = buildHealthContext({ before, after, origins: opts.origins });
            const checkUrl = sanitizeHealthUrl(page.url())?.url;
            if (!checkUrl || !opts.origins.includes(new URL(checkUrl).origin)) throw loginFailure("authentication_inconclusive", "capture-readiness");
            const sourceImage = account.state === "verified" ? undefined
              : (await page.screenshot({ type: "png", timeout: 5000 })).toString("base64");
            const state = await readApprovedState(context, opts.origins);
            const sessionStorage = opts.captureSessionStorage ? await captureSessionStorage(page, opts.origins) : undefined;
            return { origins: opts.origins, storageState: state, sessionStorage, identityKey,
              accountDigest: account.accountDigest, sourceImage, health, checkUrl };
          },
        });
        const saved = saveLoginCandidate(opts.configDir, attempt, captured);
        candidateHash = saved.hash;
        writeLoginAttempt(opts.configDir, attempt, { candidateHash, candidateGeneration: saved.candidate.generation, checkUrl: captured.checkUrl });
        update({ phase: "candidate-saved", authentication: "candidate_unverified" });
        await verify();
      } catch (error) {
        const failure = classifyLoginError(error, result.phase, controller.signal.aborted);
        fail(failure.phase, failure.code);
      }
    };
    const socketPath = loginSocket(opts.configDir, opts.name);
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
    fs.chmodSync(socketPath, 0o600);
    server.on("connection", socket => {
      socket.setTimeout(5000, () => socket.destroy());
      let data = "";
      socket.on("error", () => {});
      socket.on("data", chunk => {
        data += chunk;
        if (data.length > 4096) return socket.destroy();
        if (!data.includes("\n")) return;
        socket.removeAllListeners("data");
        void (async () => {
          const input = JSON.parse(data);
          if (input.action === "complete") {
            if (!confirmed && result.status === "awaiting-user") {
              confirmed = true;
              update({ status: "handoff-running", phase: "handoff-confirmed" });
              activeOperation = handoff();
            }
          } else if (input.action === "cancel" || input.action === "preserve") {
            if (resolutionStarted || result.statePublished) {
              socket.end(JSON.stringify(result));
              return;
            }
            resolutionStarted = true;
            writeLoginAttempt(opts.configDir, attempt, { cleanupIntent: input.action });
            controller.abort();
            await activeOperation;
            update({ status: input.action === "cancel" ? "cancelled" : "recovery-required", phase: "cleanup" });
            await release({ discard: input.action === "cancel" });
          } else if (["native-pending", "native-fallback", "native-denied", "native-interrupt"].includes(input.action)) {
            if (!opts.nativeCapability || input.capability !== opts.nativeCapability || input.sessionID !== opts.nativeSessionID) {
              throw new Error("native login ownership unavailable");
            }
            if (input.action === "native-interrupt") {
              if (!result.statePublished) {
                controller.abort();
                fail(candidateHash ? "verification" : "attachment", "interrupted");
              }
              socket.end(JSON.stringify(result));
              return;
            }
            if (input.action === "native-pending" && fallbackScope) {
              socket.end(JSON.stringify({ ...result, _meta: { scope: fallbackScope } }));
              return;
            }
            if (input.action !== "native-pending") {
              if (!fallbackScope || result.phase !== "awaiting-fallback-approval") throw new Error("no eligible candidate fallback");
              fallbackScope = null; // Admission is consumed before dispatch.
              if (input.action === "native-denied") fail("verification", "approval_denied");
              else activeOperation = verify("chrome").catch(error => {
                const failure = classifyLoginError(error, result.phase, controller.signal.aborted);
                return fail(failure.phase, failure.code);
              });
            }
          } else if (input.action !== "pending") throw new Error("unknown login command");
          socket.end(JSON.stringify(result));
        })().catch(() => socket.end(JSON.stringify({ error: "login command failed; inspect attempt before retrying" })));
      });
    });
    process.once("SIGTERM", interrupt);
    process.once("SIGINT", interrupt);
    if (process.connected) process.send({ status: "awaiting-user", name: opts.name, attempt,
      instruction: "Sign in, open the intended protected page and make your account identity visible if possible. Leave this window open and reply done once. Then enable remote debugging and approve Chrome's connection request. A separate local dialog will ask you to compare private original/restored account images; unclear identity must remain unverified." });
    return {
      // Teardown is not cancellation. Tests/operators must explicitly cancel if
      // they want Chrome closed; unresolved ownership remains visible.
      async close() { if (!closed) { controller.abort(); await activeOperation; server.close(); } },
    };
  } catch (error) {
    const failure = primary ?? measure(error);
    const failed = { status: profile ? "recovery-required" : "capture-failed", phase: failure.phase,
      failure, humanLoginStarted: Boolean(profile), statePublished: false, captureConsumed: false, cleanupComplete: false };
    // Commit the primary cause before any slow or failing teardown. Even if
    // persistence fails, the worker can still deliver a sanitized IPC result.
    const persist = fields => {
      result = { ...result, ...fields };
      try { writeLoginAttempt(opts.configDir, attempt, fields); } catch { /* preserve primary */ }
      try { writeProtectedResult(opts.configDir, opts.name, result); } catch { /* preserve primary */ }
    };
    persist(failed);
    if (!profile) {
      if (reference) await cleanup("close_reference", () => reference.close());
      if (relay) await cleanup("close_relay", () => relay.close());
      if (lease) await cleanup("release_lease", () => lease.release());
      const complete = !cleanupFailure && failure.phase !== "cleanup";
      persist({ ...failed, cleanupComplete: complete, ...(complete ? { ownership: "released" } : {}),
        ...(cleanupFailure ? { cleanupFailure } : {}) });
    }
    // The native/CLI boundary must never stringify the browser exception.
    const safe = startupDiagnostic(result, attempt);
    if (opts.startupAttempt || !(error instanceof Error)) {
      throw Object.assign(new Error("login preparation failed"), { diagnostic: safe });
    }
    throw error;
  }
}
