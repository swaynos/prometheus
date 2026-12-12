import test from 'node:test';
import assert from 'node:assert/strict';
import { bundledSkills } from '../src/skills.mjs';
import { deliveryPlanScenarios } from '../qualification/delivery-plan.scenarios.mjs';

test('delivery-plan instructions retain the key planning and handoff contracts', () => {
  const { content, description } = bundledSkills().find(skill => skill.id === 'delivery-plan');
  // Instruction-presence checks only; they do not establish model compliance.
  for (const concept of ['corrections', 'assumptions', 'dependencies', 'proposals', 'denominator', 'reproduction']) {
    assert.ok(content.includes(concept), `Missing planning concept: ${concept}`);
  }
  assert.match(content, /no more than three prose paragraphs/);
  assert.match(content, /introduce no new requirements or thresholds/);
  assert.match(content, /Nothing follows the goal block/);
  assert.match(content, /Do not start, replace, resume, or clear/);
  assert.match(content, /only when\s+requested and permitted/);
  assert.match(content, /do not bypass it through another tool, agent, or path/);
  assert.match(description, /Not for brainstorming/);
  assert.doesNotMatch(content, /ASD-STE100|\/Users\/|\/home\//);
});

test('synthetic behavioral scenarios cover ready plans, a blocker, and negative triggers', () => {
  assert.equal(new Set(deliveryPlanScenarios.map(scenario => scenario.id)).size, deliveryPlanScenarios.length);
  assert.equal(deliveryPlanScenarios.length, 13);
  for (const scenario of deliveryPlanScenarios) {
    assert.ok(['plan', 'build'].includes(scenario.mode));
    assert.equal(typeof scenario.ready, 'boolean');
    assert.ok(scenario.discussion.length && scenario.facts && scenario.checks.length);
    for (const turn of scenario.discussion) {
      assert.ok(['user', 'assistant'].includes(turn.role));
      assert.ok(turn.text.trim());
    }
  }
  assert.deepEqual(deliveryPlanScenarios.filter(scenario => scenario.invoke === false).map(scenario => scenario.id),
    ['brainstorm', 'status', 'summary-only']);
  assert.ok(deliveryPlanScenarios.some(scenario => scenario.id === 'contradiction' && !scenario.ready));
});
