// Real native permission qualification. The probe never launches a browser,
// invokes /goal or /browser, or contacts a non-loopback provider.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isolated, tool, promptText, until } from "../../packages/prometheus/test/native/helpers.mjs";
import { FALLBACK_PERMISSION } from "../../scripts/opencode-browser-authority.mjs";

const exec = promisify(execFile);
async function authorityFixture(t) {
  const h = await isolated(t, { handler: input => input.messages?.some(message => message.role === "tool") || promptText(input).includes("probe-complete")
    ? { text: "Qualification complete." } : tool(input, "browser_authority_probe", {}) });
  const plugin = path.join(h.base, "browser-authority-probe");
  fs.mkdirSync(plugin);
  fs.symlinkSync(path.join(h.runtime, "node_modules"), path.join(plugin, "node_modules"));
  fs.writeFileSync(path.join(plugin, "package.json"), JSON.stringify({ name: "browser-authority-probe", type: "module", exports: "./index.mjs" }));
  const trace = path.join(h.base, "authority.jsonl");
  fs.writeFileSync(path.join(plugin, "index.mjs"), `
import fs from 'node:fs';
import {FallbackAuthority} from ${JSON.stringify(new URL("../../scripts/opencode-browser-authority.mjs", import.meta.url).href)};
export default {id:'browser-authority-probe',async setup(ctx){
  const authority=new FallbackAuthority(ctx.permission);
  await ctx.tool.transform(editor=>editor.add({
    name:'browser_authority_probe',description:'Harmless native session/permission probe.',
    options:{codemode:false},input:{type:'object',properties:{},additionalProperties:false},
    execute:async(input,context)=>{
      fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify({stage:'requested',sessionID:context.sessionID})+'\\n');
      await authority.authorize({sessionID:context.sessionID,record:'fixture-auth',generation:'1',
        origin:'https://fixture.example',proxySession:null,proxyGeneration:null},context);
      fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify({stage:'admitted',sessionID:context.sessionID})+'\\n');
      return {content:'probe-complete'};
    }
  }));
}};`);
  const file = path.join(h.config, "opencode.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  config.plugins.push(plugin);
  config.permissions = [{ action: FALLBACK_PERMISSION, resource: "*", effect: "ask" }];
  fs.writeFileSync(file, JSON.stringify(config));
  await h.request("/api/location/reload", {});
  await until(async () => {
    const plugins = (await h.request("/api/plugin")).data;
    const probe = plugins.find(item => item.id === "browser-authority-probe" || item.package === plugin || item.source?.path === plugin);
    if (probe && !["active", "loading"].includes(probe.state.status)) {
      assert.fail(`Native browser probe failed to load: ${JSON.stringify(probe)}`);
    }
    return probe?.state.status === "active";
  });
  return { ...h, trace: () => fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [] };
}

test("native fallback permission identifies the originating conversation and rejects before admission", { timeout: 90000 }, async t => {
  const h = await authorityFixture(t);
  const a = await h.create();
  const b = await h.create();
  await h.request(`/api/session/${a.id}/prompt`, { text: "Run the harmless browser authority probe." });
  const pending = await until(async () => {
    const entries = (await h.request(`/api/session/${a.id}/permission`)).data;
    return entries.length && entries[0];
  });
  assert.equal(pending.sessionID, a.id);
  assert.deepEqual((await h.request(`/api/session/${b.id}/permission`)).data, []);
  assert.deepEqual(h.trace(), [{ stage: "requested", sessionID: a.id }]);
  await h.request(`/api/session/${a.id}/permission/${pending.id}/reply`, { decision: "reject" });
  await h.wait(a.id);
  assert.equal(h.trace().some(row => row.stage === "admitted"), false);
  t.diagnostic("Actual OpenCode permission prompt was scoped to A; B had none; rejection prevented admission.");
});

test("native --auto admits eligible fallback but retains explicit deny", { timeout: 90000 }, async t => {
  const h = await authorityFixture(t);
  const run = session => exec("opencode", [
    "--server", h.url, "run", "--auto", "--session", session.id, "Run the harmless browser authority probe.",
  ], { cwd: h.root, env: h.env, timeout: 30000, maxBuffer: 1024 * 1024 });
  const a = await h.create();
  await run(a);
  assert.ok(h.trace().some(row => row.stage === "admitted" && row.sessionID === a.id));
  const b = await h.create("build", [{ action: FALLBACK_PERMISSION, resource: "*", effect: "deny" }]);
  await run(b);
  assert.ok(h.trace().some(row => row.stage === "requested" && row.sessionID === b.id));
  assert.equal(h.trace().some(row => row.stage === "admitted" && row.sessionID === b.id), false);
  t.diagnostic("Actual opencode --auto admitted A without prompting; explicit fallback denial blocked B.");
});
