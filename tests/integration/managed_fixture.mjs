import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BrowserWorker } from "../../scripts/opencode-browser-worker.mjs";

export const managedServer = path.resolve("scripts/opencode-playwright-mcp.mjs");
export const textOf = result => result.content?.filter(item => item.type === "text").map(item => item.text).join("\n") || "";

export async function managedFixture(t, { requireChrome = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "managed-mcp-"));
  const requests = [];
  let expired = false;
  const site = http.createServer((req, res) => {
    requests.push({ path: req.url, userAgent: req.headers["user-agent"], distribution: req.headers["x-prometheus-fixture-distribution"] });
    if (req.url === "/stall") return;
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><title>Managed fixture</title><h1>Public joke</h1>
      <button id="account-menu" hidden>Account</button><span id="login-control">Log in</span>
      <p id="private" hidden>Private task evidence</p>
      <script>
      if(localStorage.getItem("authenticated")==="yes" && ${!expired && (!requireChrome || req.headers["x-prometheus-fixture-distribution"] === "chrome")}) {
        document.querySelector("#account-menu").hidden=false;
        document.querySelector("#login-control").hidden=true;
        document.querySelector("#private").hidden=false;
      }
      </script>`);
  });
  await new Promise(resolve => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${site.address().port}`;
  t.after(async () => {
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const seed = (generation = "generation-a") => {
    fs.mkdirSync(path.join(root, "prometheus-sessions"), { recursive: true, mode: 0o700 });
    // Loopback fixture record: production capture accepts approved HTTPS only.
    fs.writeFileSync(path.join(root, "prometheus-sessions", "fixture.json"), JSON.stringify({
      schemaVersion: 1, name: "fixture", generation, origins: [origin], capturedAt: new Date().toISOString(),
      verification: { method: "user-confirmed" },
      storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: "authenticated", value: "yes" }] }] },
      health: {
        checkUrl: `${origin}/`,
        before: { approvedOrigin: true, url: `${origin}/`, hasAuthForm: false },
        after: { approvedOrigin: true, url: `${origin}/`, hasAuthForm: false },
        signals: { healthySelectors: ["#account-menu"], unhealthySelectors: ["#login-control"] },
      },
    }), { mode: 0o600 });
  };
  fs.writeFileSync(path.join(root, "prometheus-browser.json"), JSON.stringify({
    channel: "chrome", executionMode: "external-cdp", cdpOptions: { endpoint: "http://127.0.0.1:1" },
  }), { mode: 0o600 });
  const environment = { NODE_OPTIONS: `--import=${new URL("./browser_managed_preload.mjs", import.meta.url).href}` };
  const worker = new BrowserWorker({ server: managedServer, configDir: root, sessionID: "native-conversation-a", environment });
  t.after(() => worker.close());
  const waitForRequest = requestedPath => new Promise((resolve, reject) => {
    const listener = request => {
      if (request.url !== requestedPath) return;
      clearTimeout(timer);
      site.off("request", listener);
      resolve();
    };
    const timer = setTimeout(() => { site.off("request", listener); reject(new Error("fixture request did not arrive")); }, 5000);
    site.on("request", listener);
  });
  return { root, origin, seed, worker, requests, environment, waitForRequest, expire: () => { expired = true; } };
}
