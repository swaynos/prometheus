// One private stdio transport per native conversation. This is a browser
// transport, not an agent loop. Only the owner knows its control capability.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

export class BrowserWorker {
  lastInvocationAt = 0;
  #child;
  #requests = new Map();
  #next = 0;
  #exited;
  #closed = false;
  #closing;
  #serial = Promise.resolve();
  #capability = randomUUID();

  constructor({ server, configDir, sessionID, environment = {}, nodeExecutable = process.execPath }) {
    if (!sessionID || typeof sessionID !== "string") throw new Error("native browser session identity required");
    this.#child = spawn(nodeExecutable, [server], {
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        ...process.env, ...environment,
        PROMETHEUS_CONFIG_DIR: configDir,
        PROMETHEUS_BROWSER_MANAGED: "1",
        PROMETHEUS_BROWSER_NATIVE_SESSION_ID: sessionID,
        PROMETHEUS_BROWSER_NATIVE_CAPABILITY: this.#capability,
      },
    });
    this.#exited = new Promise(resolve => {
      this.#child.once("close", () => {
        this.#closed = true;
        for (const request of this.#requests.values()) request.reject(new Error("owned browser transport closed; outcome may be unknown"));
        this.#requests.clear();
        resolve();
      });
    });
    this.#child.once("error", () => {
      for (const request of this.#requests.values()) request.reject(new Error("owned browser worker could not start"));
    });
    createInterface({ input: this.#child.stdout }).on("line", line => {
      if (line.length > 10 * 1024 * 1024) return;
      let response;
      try { response = JSON.parse(line); } catch { return; }
      const request = this.#requests.get(response.id);
      if (!request) return;
      this.#requests.delete(response.id);
      if (response.error) request.reject(new Error("owned browser protocol request failed"));
      else request.resolve(response.result);
    });
    this.#child.stdin.on("error", () => { /* close rejects outstanding requests */ });
  }

  get pid() { return this.#child.pid; }

  run(operation) {
    const result = this.#serial.then(() => {
      if (this.#closed || this.#closing) throw new Error("browser ownership has ended");
      return operation();
    });
    this.#serial = result.catch(() => {});
    return result;
  }

  async request(method, params, signal) {
    if (this.#closed || this.#closing) throw new Error("browser ownership has ended");
    if (signal?.aborted) throw new Error("browser request cancelled before dispatch");
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      const finish = callback => value => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.#requests.delete(id);
        callback(value);
      };
      const abort = () => {
        this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })}\n`);
      };
      const timer = setTimeout(() => {
        abort();
        finish(reject)(new Error("browser transport deadline exceeded; inspect outcome before retrying"));
      }, 125_000);
      this.#requests.set(id, { resolve: finish(resolve), reject: finish(reject) });
      signal?.addEventListener("abort", abort, { once: true });
      this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  call(name, args, signal) { return this.request("tools/call", { name, arguments: args }, signal); }
  fallback(scope, signal) {
    return this.request("prometheus/fallback", { scope, capability: this.#capability }, signal);
  }
  release() {
    return this.run(() => this.request("prometheus/release", { capability: this.#capability }));
  }

  close() {
    if (this.#closing) return this.#closing;
    this.#closing = (async () => {
      this.#child.stdin.end();
      const wait = async milliseconds => {
        let timer;
        try { return await Promise.race([this.#exited.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), milliseconds); })]); }
        finally { clearTimeout(timer); }
      };
      if (await wait(3000)) return;
      this.#child.kill("SIGTERM");
      if (await wait(2000)) return;
      this.#child.kill("SIGKILL");
      if (!await wait(2000)) throw new Error("owned browser worker did not terminate");
    })();
    return this.#closing;
  }
}
