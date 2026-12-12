import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isolated, until } from './helpers.mjs';

test('the packed plugin loads beside native goal, including at the home location', { timeout: 90000 }, async t => {
  const h = await isolated(t, { packed: true });
  const session = await h.create('plan');
  let plugins;
  const deadline = Date.now() + 15000;
  do {
    plugins = await h.request('/api/plugin');
    if (plugins.data.some(item => item.id === 'prometheus')) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  assert.equal(plugins.data.find(item => item.id === 'prometheus')?.state.status, 'active', JSON.stringify(plugins));
  assert.equal(plugins.data.find(item => item.id === 'opencode.goal')?.source.type, 'builtin');
  const commands = (await h.request('/api/command')).data;
  assert.equal(commands.filter(command => command.name === 'goal').length, 1);
  assert.match(commands.find(command => command.name === 'goal').description, /pause\|resume\|clear/);
  for (const name of ['spike', 'grill-me']) assert.ok(commands.some(command => command.name === name));
  const checkIn = (await h.request('/api/skill')).data.find(skill => skill.id === 'project-check-in');
  assert.ok(checkIn, 'The packed plugin registers its bundled skill.');
  assert.equal(checkIn.path, path.join(h.runtime, 'skills/project-check-in/SKILL.md'));
  assert.ok(fs.readFileSync(checkIn.path, 'utf8').includes(checkIn.content.trim()));
  assert.match(checkIn.description, /project update/);
  assert.match(checkIn.content, /Never overwrite, truncate, or purge an earlier check-in/);
  const delivery = (await h.request('/api/skill')).data.find(skill => skill.id === 'delivery-plan');
  assert.ok(delivery, 'The packed plugin registers the delivery plan.');
  assert.equal(delivery.path, path.join(h.runtime, 'skills/delivery-plan/SKILL.md'));
  assert.ok(fs.readFileSync(delivery.path, 'utf8').includes(delivery.content.trim()));
  await h.request('/api/session', { agent: 'plan', location: { directory: h.home } });
  let home;
  do {
    home = await h.request(`/api/plugin?location[directory]=${encodeURIComponent(h.home)}`);
    if (home.data.some(item => item.id === 'prometheus')) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  assert.equal(home.data.find(item => item.id === 'prometheus')?.state.status, 'active');
  const homeSkills = (await h.request(`/api/skill?location[directory]=${encodeURIComponent(h.home)}`)).data;
  assert.equal(homeSkills.filter(skill => skill.id === 'project-check-in').length, 1);
  assert.equal(homeSkills.filter(skill => skill.id === 'delivery-plan').length, 1);
  // No provider is allowed, and no command was invoked. Loading must not start model work.
  const context = await h.request(`/api/session/${session.id}/context`);
  assert.equal(context.data.length, 0);
  assert.equal(fs.existsSync(path.join(h.runtime, 'src/sandbox.mjs')), false);
  assert.equal(fs.existsSync(path.join(h.runtime, 'src/controller.mjs')), false);
});

for (const id of ['project-check-in', 'delivery-plan']) for (const hidden of [false, true]) test(`a project ${id} takes precedence after reload, hidden=${hidden}`, { timeout: 90000 }, async t => {
  const source = `---\nname: Local skill\ndescription: Keep the project-specific skill.\n${hidden ? 'disable-model-invocation: true\n' : ''}---\n\nLOCAL_SKILL_SENTINEL\n`;
  const h = await isolated(t, { projectSkills: { [id]: source } });
  const file = path.join(h.root, '.opencode/skills', id, 'SKILL.md');
  await h.create('plan');
  for (const reload of [false, true]) {
    if (reload) await h.request('/api/location/reload', {});
    await until(async () => (await h.request('/api/plugin')).data.find(plugin => plugin.id === 'prometheus')?.state.status === 'active');
    const all = (await h.request('/api/skill')).data;
    const skills = all.filter(skill => skill.id === id);
    assert.equal(skills.length, 1);
    assert.equal(skills[0].path, file);
    assert.equal(skills[0].name, 'Local skill');
    assert.equal(skills[0].content.trim(), 'LOCAL_SKILL_SENTINEL');
    assert.equal(skills[0].autoinvoke !== false, !hidden);
    const other = id === 'delivery-plan' ? 'project-check-in' : 'delivery-plan';
    assert.equal(all.filter(skill => skill.id === other).length, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), source);
  }
});

test('native unload removes bundled skills but preserves a user definition and goal', { timeout: 90000 }, async t => {
  const source = '---\nname: Local plan\ndescription: Local instructions.\n---\n\nPRESERVE_LOCAL_PLAN\n';
  const h = await isolated(t, { packed: true, projectSkills: { 'delivery-plan': source } });
  const file = path.join(h.root, '.opencode/skills/delivery-plan/SKILL.md');
  await h.create('plan');
  await until(async () => (await h.request('/api/skill')).data.some(skill => skill.id === 'project-check-in'));
  // Wait for the selected user definition, not just an early plugin registry
  // entry while native source discovery is still settling.
  await until(async () => (await h.request('/api/skill')).data.find(skill => skill.id === 'delivery-plan')?.content.trim() === 'PRESERVE_LOCAL_PLAN');
  const configFile = path.join(h.config, 'opencode.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  config.plugins = config.plugins.filter(plugin => plugin !== h.runtime);
  fs.writeFileSync(configFile, JSON.stringify(config));
  await h.request('/api/location/reload', {});
  await until(async () => !(await h.request('/api/plugin')).data.some(plugin => plugin.id === 'prometheus'));
  const skills = await until(async () => {
    const current = (await h.request('/api/skill')).data;
    return current.some(skill => skill.id === 'delivery-plan') && current;
  });
  assert.equal(skills.some(skill => skill.id === 'project-check-in'), false);
  assert.equal(skills.find(skill => skill.id === 'delivery-plan')?.content.trim(), 'PRESERVE_LOCAL_PLAN');
  assert.equal(fs.readFileSync(file, 'utf8'), source);
  assert.equal((await h.request('/api/command')).data.filter(command => command.name === 'goal').length, 1);
});
