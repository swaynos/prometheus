// Protected live login orchestration. Human waits do not hold command sockets or
// state-record locks. Failed handoffs retain the original Chrome and its route.
import fs from "node:fs";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { startProtectedLogin, installedChromeExecutable } from "./opencode-browser-login-profile.mjs";
import { statMetadata } from "./opencode-browser-state.mjs";
import { writeLoginAttempt } from "./opencode-browser-login-recovery.mjs";
import { saveLoginCandidate, readLoginCandidate, stageVerifiedLoginCandidate, discardLoginCandidate } from "./opencode-browser-login-candidate.mjs";
import { observeLoginAccount, verifyLoginCandidate, loginAccessDenied } from "./opencode-browser-login-verification.mjs";
import { captureAuthenticationSnapshot, buildHealthContext, sanitizeHealthUrl } from "./opencode-browser-health.mjs";
import { taskRoleConfig } from "./opencode-browser-routing.mjs";
import { browserLaunchOptions, browserContextOptions, assertBundledBrowserInstalled, createLocalProxyRelay } from "./opencode-browser-runtime.mjs";
import { joinLoginHelper, verifySessionGeneration, publishBoundAuthRecord } from "./opencode-browser-sessions.mjs";

export async function serveLiveLogin(opts, dependencies) {
  const { loginSocket, readProtectedResult, writeProtectedResult, readApprovedState, captureSessionStorage } = dependencies;
  const { chromium } = dependencies.chromium ? dependencies : await import("playwright");
  const attempt = readProtectedResult(opts.configDir, opts.name)?.attempt ?? randomUUID();
  const expectedGeneration = statMetadata(opts.configDir, opts.name)?.generation ?? null;
  const server = net.createServer();
  const controller = new AbortController();
  let profile, lease, relay, activeOperation, confirmed = false, closed = false, resolutionStarted = false;
  let candidateHash, verification, fallbackScope;
  let result = { name: opts.name, attempt, status: "opening", phase: "reference",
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
  writeLoginAttempt(opts.configDir, attempt, { name: opts.name, origins: opts.origins, expectedGeneration,
    ownership: "active", captureConsumed: false, cleanupComplete: false, status: "opening", workerPID: process.pid,
    nativeSessionID: opts.nativeSessionID ?? null, nativeCapability: opts.nativeCapability ?? null,
    handoffVersion: 2, checkUrl: sanitizeHealthUrl(opts.url)?.url });
  try {
    if (!dependencies.startProtectedLogin && process.platform !== "darwin") {
      throw new Error("native login handoff is not qualified on this platform; no human window was opened");
    }
    if (!dependencies.observeLoginAccount && !["https://chatgpt.com", "https://www.roblox.com"].includes(new URL(opts.url).origin)) {
      throw new Error("trusted account verification is unavailable for this website; no human window was opened");
    }
    const config = taskRoleConfig(opts.browser, "task");
    assertBundledBrowserInstalled(chromium, config, "task");
    if (opts.browser.proxy) {
      lease = await (dependencies.joinLoginHelper || joinLoginHelper)(opts.configDir, opts.browser,
        { session: opts.session, handoffId: opts.handoffId });
      relay = await (dependencies.createLocalProxyRelay || createLocalProxyRelay)({ server: lease.server, credentials: lease.credentials });
      checkRoute();
    }
    writeLoginAttempt(opts.configDir, attempt, { proxySession: opts.session ?? null, proxyGeneration: lease?.generation ?? null });
    // Reference traffic finishes BEFORE the human window exists.
    const reference = await chromium.launch({ ...browserLaunchOptions(config, true), timeout: 30000,
      ...(relay ? { proxy: { server: relay.url } } : {}) });
    let before = null;
    try {
      const context = await reference.newContext(browserContextOptions(config));
      const page = await context.newPage();
      const response = await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: 30000 });
      checkRoute();
      if (await loginAccessDenied(page, response?.status())) {
        // Stop before asking for human work. A denial is never a reference and
        // never permission to navigate again in another browser.
        update({ status: "capture-failed", phase: "reference-navigation",
          failure: { phase: "reference-navigation", code: "http_denied", ...(response?.status() >= 400 ? { httpStatus: response.status() } : {}) } });
        throw new Error("logged-out reference access denied; human login was not started");
      }
      before = await captureAuthenticationSnapshot(page, opts.origins);
    } finally { await reference.close(); }
    profile = await (dependencies.startProtectedLogin || startProtectedLogin)({
      configDir: opts.configDir, name: opts.name, attempt, url: opts.url, origins: opts.origins,
      executable: (dependencies.installedChromeExecutable || installedChromeExecutable)(), proxyServer: relay?.url,
    });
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
      fail("verification");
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
            if (pages.length !== 1) throw new Error("authenticated tab is ambiguous");
            const page = pages[0];
            const account = await observeAccount(page, { identityKey });
            if (account.state !== "verified") throw new Error("positive authenticated account evidence unavailable");
            const after = await captureAuthenticationSnapshot(page, opts.origins);
            const health = buildHealthContext({ before, after, origins: opts.origins });
            const checkUrl = `${new URL(page.url()).origin}/`;
            if (!checkUrl) throw new Error("unsafe verification URL");
            const state = await readApprovedState(context, opts.origins);
            const sessionStorage = opts.captureSessionStorage ? await captureSessionStorage(page, opts.origins) : undefined;
            return { origins: opts.origins, storageState: state, sessionStorage, identityKey,
              accountDigest: account.accountDigest, health, checkUrl };
          },
        });
        const saved = saveLoginCandidate(opts.configDir, attempt, captured);
        candidateHash = saved.hash;
        writeLoginAttempt(opts.configDir, attempt, { candidateHash, candidateGeneration: saved.candidate.generation, checkUrl: captured.checkUrl });
        update({ phase: "candidate-saved", authentication: "candidate_unverified" });
        await verify();
      } catch {
        fail(result.phase === "releasing" ? "cleanup"
          : result.phase === "verifying" || result.phase === "publication" ? "verification" : "attachment",
          controller.signal.aborted ? "interrupted" : "operation_failed");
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
              if (input.action === "native-denied") fail("verification");
              else activeOperation = verify("chrome").catch(() => fail("verification"));
            }
          } else if (input.action !== "pending") throw new Error("unknown login command");
          socket.end(JSON.stringify(result));
        })().catch(() => socket.end(JSON.stringify({ error: "login command failed; inspect attempt before retrying" })));
      });
    });
    process.once("SIGTERM", interrupt);
    process.once("SIGINT", interrupt);
    if (process.connected) process.send({ status: "awaiting-user", name: opts.name,
      instruction: "Sign in and leave this window open. Reply done once. Then enable remote debugging and approve Chrome's connection request." });
    return {
      // Teardown is not cancellation. Tests/operators must explicitly cancel if
      // they want Chrome closed; unresolved ownership remains visible.
      async close() { if (!closed) { controller.abort(); await activeOperation; server.close(); } },
    };
  } catch (error) {
    if (!profile) {
      await relay?.close();
      lease?.release();
      if (result.status === "opening") update({ status: "capture-failed", phase: "reference-navigation",
        failure: { phase: "reference-navigation", code: "operation_failed" } });
      writeLoginAttempt(opts.configDir, attempt, { ownership: "released" });
      update({ cleanupComplete: true });
    }
    throw error;
  }
}
