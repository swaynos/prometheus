import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Skill } from '@opencode/plugin';
import { requireThat } from './util.mjs';

const bundledSkillIDs = ['project-check-in', 'delivery-plan'];

function loadBundledSkill(id) {
  const file = new URL(`../skills/${id}/SKILL.md`, import.meta.url);
  const source = fs.readFileSync(file, 'utf8');
  // Bundled definitions use two plain, single-line frontmatter fields, not YAML.
  const match = /^---\r?\nname: ([^\r\n]+)\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n([\s\S]+)$/.exec(source);
  requireThat(match && match.slice(1).every(value => value.trim()),
    `The bundled ${id} skill needs name, description, and Markdown content.`);
  return {
    id: Skill.ID.make(id), name: Skill.Name.make(match[1].trim()),
    description: match[2].trim(), autoinvoke: true,
    path: Skill.Info.fields.path.make(fileURLToPath(file)), content: match[3].trim(),
  };
}

export function bundledSkills() {
  return bundledSkillIDs.map(loadBundledSkill);
}

export function projectCheckInSkill() {
  return loadBundledSkill('project-check-in');
}
