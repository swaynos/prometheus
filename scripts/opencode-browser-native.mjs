// Separate browser adapter. Does not register commands, change agents, grant
// broad permissions, or invoke /browser or /goal.
import path from "node:path";
import { BrowserWorker } from "./opencode-browser-worker.mjs";
import { FallbackAuthority, FALLBACK_PERMISSION } from "./opencode-browser-authority.mjs";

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
        const worker = workers.get(sessionID);
        workers.delete(sessionID);
        await worker?.close();
      }
    } catch {
      if (!events.signal.aborted) {
        disposed = true;
        await Promise.allSettled([...workers.values()].map(worker => worker.close()));
      }
    }
  })();
  return async () => {
    disposed = true;
    events.abort();
    void observing;
    for (const sessionID of workers.keys()) authority.releaseSession(sessionID);
    await Promise.allSettled([...workers.values()].map(worker => worker.close()));
    workers.clear();
    await registration.dispose();
    await permissionRegistration.dispose();
  };
}

export default { id: "prometheus-browser-native", setup: ctx => setupBrowserNative(ctx) };
