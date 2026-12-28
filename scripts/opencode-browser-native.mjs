// Separate browser adapter. Does not register commands, change agents, grant
// broad permissions, or invoke /browser or /goal.
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { BrowserWorker } from "./opencode-browser-worker.mjs";
import { FallbackAuthority, FALLBACK_PERMISSION } from "./opencode-browser-authority.mjs";
import { startLogin, validateStartArgs, loginCommand, readProtectedResult, waitForLoginResult } from "./opencode-browser-login.mjs";
import { readLoginAttempt } from "./opencode-browser-login-recovery.mjs";
import { startupDiagnostic } from "./opencode-browser-login-diagnostics.mjs";

export async function executeNativeLogin(input, context, { configDir, authority, nodeExecutable = process.execPath, start = startLogin, command = loginCommand } = {}) {
  if (!context.sessionID || context.signal?.aborted) throw new Error("native login ownership unavailable");
  if (input.action === "start") {
    const options = validateStartArgs({ "config-dir": configDir, name: input.name, url: input.url,
      origin: input.origins, session: input.proxy_session, "session-storage": input.session_storage });
    const nativeCapability = randomUUID();
    // Like native task workers, native login always selects its protected role.
    // Legacy launcher preferences must never enable automation before sign-in.
    const result = await start({ ...options, browser: { ...options.browser, routing: "managed" },
      nativeSessionID: context.sessionID, nativeCapability }, {
      signal: context.signal,
      // Compiled OpenCode is Bun. Its --smol/--user-agent flags are not Node
      // flags; neither those flags nor Bun's binary IPC format may cross over.
      fork: (file, args, options) => fork(file, args, {
        ...options, execPath: nodeExecutable, execArgv: [], serialization: "json",
      }),
    });
    if (context.signal?.aborted) {
      await command(configDir, input.name, { action: "native-interrupt", sessionID: context.sessionID, capability: nativeCapability }).catch(() => {});
      context.signal.throwIfAborted();
    }
    return result;
  }
  let receipt, journal;
  try {
    receipt = readProtectedResult(configDir, input.name);
    if (receipt) journal = readLoginAttempt(configDir, receipt.attempt);
  } catch {
    throw new Error("login attempt metadata unavailable; inspect ownership before proceeding");
  }
  if (!receipt) throw new Error("no owned login attempt");
  if (journal.name !== input.name || journal.nativeSessionID !== context.sessionID || !journal.nativeCapability) throw new Error("login attempt belongs to another conversation");
  if (!["complete", "status", "cancel", "preserve"].includes(input.action)) throw new Error("unknown native login action");
  if (input.action === "status") {
    if (receipt.failure?.operation) return receipt;
    const recorded = startupDiagnostic(journal, receipt.attempt);
    if (receipt.status === "opening" && recorded) return { name: input.name, ...recorded };
  }
  if (receipt.cleanupComplete === true &&
      ["verified", "recovery-required", "cancelled", "capture-failed"].includes(receipt.status)) return receipt;
  const request = { sessionID: context.sessionID, capability: journal.nativeCapability };
  const interrupt = () => {
    void command(configDir, input.name, { action: "native-interrupt", ...request }).catch(() => {});
  };
  context.signal?.addEventListener("abort", interrupt, { once: true });
  try {
    context.signal?.throwIfAborted();
    let result = await command(configDir, input.name, input.action === "status" ? "pending" : input.action);
    if (result.status === "not-running") throw new Error("login worker unavailable; inspect original browser ownership before proceeding");
    if (input.action === "complete" && result.status === "handoff-running") {
      result = await waitForLoginResult(configDir, input.name, context.signal);
    }
    if (["verified", "recovery-required", "cancelled", "capture-failed"].includes(result.status)) return result;
    result = await command(configDir, input.name, { action: "native-pending", ...request });
    if (result._meta?.scope) {
      try {
        await authority.authorize(result._meta.scope, context);
      } catch (error) {
        await command(configDir, input.name, { action: "native-denied", ...request });
        throw error;
      }
      context.signal?.throwIfAborted();
      result = await command(configDir, input.name, { action: "native-fallback", ...request });
      if (input.action === "complete" && result.status === "handoff-running") {
        result = await waitForLoginResult(configDir, input.name, context.signal);
      }
    }
    const { _meta, ...publicResult } = result;
    return publicResult;
  } finally { context.signal?.removeEventListener("abort", interrupt); }
}

export async function setupBrowserNative(ctx, { configDir, server, environment, nodeExecutable } = {}) {
  if (typeof ctx.tool?.transform !== "function" || typeof ctx.permission?.assert !== "function" ||
      typeof ctx.permission?.hook !== "function") {
    throw new Error("native browser session and permission APIs unavailable");
  }
  configDir ??= ctx.options?.configDir;
  if (typeof configDir !== "string" || !path.isAbsolute(configDir)) throw new Error("native browser adapter requires an absolute configDir");
  // OpenCode's process.execPath is its compiled application, not Node.
  nodeExecutable ??= ctx.options?.nodeExecutable;
  if (typeof nodeExecutable !== "string" || !path.isAbsolute(nodeExecutable)) throw new Error("native browser adapter requires the installed Node executable");
  server ??= path.join(import.meta.dirname, "opencode-playwright-mcp.mjs");
  environment ??= ctx.options?.environment ?? {};
  if (!environment || typeof environment !== "object" || Array.isArray(environment) ||
      Object.values(environment).some(value => typeof value !== "string")) throw new Error("native browser environment must contain strings");
  environment = Object.fromEntries(Object.entries(environment).map(([key, value]) =>
    [key, value.replace(/\{env:([^}]+)\}/g, (_, name) => process.env[name] || "")]));
  const workers = new Map();
  const loginOperations = new Map();
  const authority = new FallbackAuthority(ctx.permission);
  let disposed = false;
  // Native configured deny is final and never invokes evaluate hooks. A broad
  // default/saved allow is not fresh consent for a new fallback scope. --auto
  // still handles this native ask through OpenCode's own approval mechanism.
  const permissionRegistration = await ctx.permission.hook("evaluate", event => {
    if (event.action !== FALLBACK_PERMISSION) return;
    event.effect = "ask";
    event.message = "Use installed Chrome headlessly for this authentication and OpenCode conversation?";
  });
  const registration = await ctx.tool.transform(editor => {
    for (const tool of editor.list()) {
      if (!tool.id.startsWith("prometheus-browser_browser_")) continue;
      const name = tool.id.slice("prometheus-browser_".length);
      if (["browser_takeover", "browser_handback"].includes(name)) {
        editor.remove(tool.id);
        continue;
      }
      editor.update(tool.id, definition => {
        if (name === "browser_navigate") {
          // MCP catalog schemas may come from the legacy transport worker.
          definition.input = {
            ...definition.input,
            properties: {
              ...definition.input.properties,
              authentication: { type: "string", enum: ["auto", "anonymous"] },
              state: { type: "string" },
            },
          };
        }
        definition.execute = async (input, context) => {
          if (disposed || context.signal?.aborted) throw new Error("native browser ownership unavailable");
          if (!context.sessionID) throw new Error("native session context missing");
          if (name === "browser_login") {
            if (loginOperations.has(context.sessionID)) throw new Error("native login operation is already active; inspect its durable attempt");
            const operation = new AbortController();
            const abort = () => operation.abort();
            context.signal?.addEventListener("abort", abort, { once: true });
            loginOperations.set(context.sessionID, operation);
            try {
              const output = await executeNativeLogin(input, { ...context, signal: operation.signal },
                { configDir, authority, nodeExecutable });
              return { output, content: [{ type: "text", text: JSON.stringify(output) }] };
            } finally {
              loginOperations.delete(context.sessionID);
              context.signal?.removeEventListener("abort", abort);
            }
          }
          let worker = workers.get(context.sessionID);
          if (!worker) {
            worker = new BrowserWorker({ server, configDir, sessionID: context.sessionID, environment, nodeExecutable });
            workers.set(context.sessionID, worker);
          }
          worker.lastInvocationAt = Date.now();
          return worker.run(async () => {
            let result = await worker.call(name, input, context.signal);
            if (result?._meta?.prometheusRevokedScope) authority.invalidate(result._meta.prometheusRevokedScope, context);
            if (result?._meta?.prometheusScope) authority.observeScope(result._meta.prometheusScope, context);
            const handoff = result?._meta?.prometheusRouting;
            if (handoff?.action === "request-fallback") {
              const scope = await authority.authorize(handoff.scope, context);
              result = await worker.fallback(scope, context.signal);
            }
            // Do not expose private worker control messages or capabilities.
            if (result?.isError) throw new Error(result.content?.find(item => item.type === "text")?.text || "browser operation failed");
            const { _meta, ...publicResult } = result || {};
            return { output: publicResult, content: result?.content || [] };
          });
        };
      });
    }
  });
  const events = new AbortController();
  const observing = (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: ["session.deleted", "session.execution.succeeded", "session.execution.interrupted", "session.execution.failed"],
        signal: events.signal,
      })) {
        const sessionID = event.data?.sessionID;
        if (!sessionID) continue;
        if (event.type === "session.execution.succeeded") {
          const worker = workers.get(sessionID);
          // A delayed terminal event from an earlier turn must not close the
          // browser used by a newer tool invocation in the same conversation.
          if (worker && worker.lastInvocationAt < event.created) await worker.release();
          continue;
        }
        authority.releaseSession(sessionID);
        loginOperations.get(sessionID)?.abort();
        const worker = workers.get(sessionID);
        workers.delete(sessionID);
        await worker?.close();
      }
    } catch {
      if (!events.signal.aborted) {
        disposed = true;
        for (const operation of loginOperations.values()) operation.abort();
        await Promise.allSettled([...workers.values()].map(worker => worker.close()));
      }
    }
  })();
  return async () => {
    disposed = true;
    events.abort();
    for (const operation of loginOperations.values()) operation.abort();
    void observing;
    for (const sessionID of workers.keys()) authority.releaseSession(sessionID);
    await Promise.allSettled([...workers.values()].map(worker => worker.close()));
    workers.clear();
    await registration.dispose();
    await permissionRegistration.dispose();
  };
}

export default { id: "prometheus-browser-native", setup: ctx => setupBrowserNative(ctx) };
