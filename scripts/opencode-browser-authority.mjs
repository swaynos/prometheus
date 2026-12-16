// Browser-specific native authority. The owning adapter supplies verified scope
// from its private worker, and native execution context supplies session identity.
// Never expose authorize() as an MCP tool accepting model approval booleans.
import { fallbackScopeMatches } from "./opencode-browser-scope.mjs";

export const FALLBACK_PERMISSION = "prometheus-browser_fallback";

export class FallbackAuthority {
  #permission;
  #grants = new Map();
  #pending = new Map();
  #denied = new Set();
  #epochs = new Map();

  constructor(permission) {
    if (typeof permission?.assert !== "function") throw new Error("native fallback permission integration is required");
    this.#permission = permission;
  }

  #key(scope, context) {
    if (!fallbackScopeMatches(scope, scope) || scope.sessionID !== context?.sessionID) {
      throw new Error("fallback scope does not belong to the native session");
    }
    return JSON.stringify([
      scope.sessionID, scope.record, scope.generation, scope.origin,
      scope.proxySession, scope.proxyGeneration,
    ]);
  }

  current(scope, context) {
    const grant = this.#grants.get(this.#key(scope, context));
    return grant ? { ...grant } : null;
  }

  observeScope(scope, context) {
    this.#key(scope, context);
    for (const key of this.#grants.keys()) {
      const [sessionID, record] = JSON.parse(key);
      const grant = this.#grants.get(key);
      if (sessionID === scope.sessionID && record === scope.record &&
          (grant.generation !== scope.generation || grant.proxySession !== scope.proxySession ||
           grant.proxyGeneration !== scope.proxyGeneration)) this.#grants.delete(key);
    }
  }

  invalidate(scope, context) {
    const key = this.#key(scope, context);
    this.#grants.delete(key);
    this.#denied.delete(key);
    this.#epochs.set(context.sessionID, (this.#epochs.get(context.sessionID) || 0) + 1);
  }

  async authorize(scope, context) {
    const key = this.#key(scope, context);
    this.observeScope(scope, context);
    if (context.signal?.aborted) throw new Error("fallback authorization cancelled");
    if (this.#grants.has(key)) return { ...this.#grants.get(key) };
    if (this.#denied.has(key)) throw new Error("fallback was denied for this scope; a new explicit request is required");
    if (this.#pending.has(key)) return this.#pending.get(key);
    const epoch = this.#epochs.get(context.sessionID) || 0;
    // Defer the assertion until the pending entry has been published. One native
    // prompt admits concurrent callers in the same scope, never another session.
    const operation = Promise.resolve().then(async () => {
      try {
        await this.#permission.assert({
          sessionID: context.sessionID, agent: context.agent,
          source: { type: "tool", messageID: context.messageID, id: context.id },
          action: FALLBACK_PERMISSION, resources: [key], save: [],
          metadata: {
            purpose: "Use installed Chrome headlessly with a dedicated automation profile",
            reason: "Bundled Chromium restored the logged-out reference",
            sessionBound: true, authenticationBound: true,
          },
        });
        if (context.signal?.aborted || (this.#epochs.get(context.sessionID) || 0) !== epoch) {
          throw new Error("fallback ownership ended during authorization");
        }
        const grant = Object.freeze({ ...scope });
        this.#grants.set(key, grant);
        return { ...grant };
      } catch (error) {
        this.#denied.add(key);
        // Preserve native Tool.Error and rejection behavior.
        throw error;
      } finally { this.#pending.delete(key); }
    });
    this.#pending.set(key, operation);
    return operation;
  }

  releaseSession(sessionID) {
    this.#epochs.set(sessionID, (this.#epochs.get(sessionID) || 0) + 1);
    for (const key of this.#grants.keys()) {
      if (JSON.parse(key)[0] === sessionID) this.#grants.delete(key);
    }
    for (const key of this.#denied) {
      if (JSON.parse(key)[0] === sessionID) this.#denied.delete(key);
    }
  }
}
