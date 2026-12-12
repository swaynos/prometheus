import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const exec = promisify(execFile);
const packageRoot = path.resolve(import.meta.dirname, '../..');

test('a clean packed installation loads and unloads its bundled features', { timeout: 180000 }, async t => {
  assert.equal(fs.readFileSync(path.join(packageRoot, 'LICENSE'), 'utf8'),
    fs.readFileSync(path.join(packageRoot, '../../LICENSE'), 'utf8'), 'Keep the distributed license identical.');
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'prometheus-install-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { stdout } = await exec('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', base],
    { cwd: packageRoot, timeout: 30000 });
  const [archive] = JSON.parse(stdout);
  assert.ok(archive.size > 0);
  const files = archive.files.map(file => file.path);
  for (const required of ['index.mjs', 'src/index.mjs', 'skills/project-check-in/SKILL.md', 'skills/delivery-plan/SKILL.md', 'LICENSE']) {
    assert.ok(files.includes(required), `Missing packaged file: ${required}`);
  }
  assert.ok(!files.some(file => /(^|\/)(node_modules|\.env|proxies\.txt)(\/|$)/.test(file)));
  await exec('tar', ['-xzf', path.join(base, archive.filename), '-C', base]);
  const installed = path.join(base, 'package');
  await exec('npm', ['install', '--omit=dev', '--ignore-scripts', '--package-lock=false', '--no-audit', '--no-fund'],
    { cwd: installed, timeout: 120000 });
  // Import in a fresh process outside the checkout: dependencies must come from
  // the installed artifact, not workspace node_modules. No model/server needed.
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(installed, 'index.mjs')).href)};
    import { fixture } from ${JSON.stringify(pathToFileURL(path.join(packageRoot, 'test/helpers.mjs')).href)};
    const cleanups = [];
    const h = await fixture({ after: fn => cleanups.push(fn) });
    const commands = [], tools = [];
    for (const [name, entries] of [['command', commands], ['tool', tools]]) {
      h.ctx[name].transform = async callback => {
        const added = [];
        callback({ add: item => { entries.push(item); added.push(item); } });
        return { dispose: async () => {
          for (const item of added) {
            const index = entries.indexOf(item);
            if (index !== -1) entries.splice(index, 1);
          }
        }};
      };
    }
    try {
      const unload = await plugin.setup(h.ctx);
      assert.deepEqual(commands.map(x => x.name).sort(), ['grill-me', 'spike']);
      assert.deepEqual(tools.map(x => x.name).sort(), ['prometheus_record', 'prometheus_verify']);
      assert.deepEqual(h.skills.map(x => x.id), ['project-check-in', 'delivery-plan']);
      for (const skill of h.skills) {
        assert.ok(skill.path.startsWith(${JSON.stringify(installed + path.sep)}));
        assert.ok(fs.readFileSync(skill.path, 'utf8').includes(skill.content));
      }
      assert.equal(h.prompts.length, 0);
      await unload();
      assert.deepEqual(commands, []);
      assert.deepEqual(tools, []);
      assert.deepEqual(h.skills, []);
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  `;
  await exec(process.execPath, ['--input-type=module', '-e', script], {
    cwd: base, timeout: 30000, env: { ...process.env, NODE_PATH: '' },
  });
});
