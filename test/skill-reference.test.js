// The Claude Code skill's reference pages are generated from the CLI; fail if someone changed the CLI without
// regenerating them (run: node scripts/gen-skill-reference.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generate } from '../scripts/gen-skill-reference.mjs';
import { projectRoot } from './helpers.js';

test('skill references are up to date with the CLI', async () => {
  const files = await generate();
  for (const [name, text] of Object.entries(files)) {
    const current = readFileSync(join(projectRoot, '.claude', 'skills', 'sci-companion', 'references', name), 'utf8');
    assert.ok(current === text, `.claude/skills/sci-companion/references/${name} is stale: run node scripts/gen-skill-reference.mjs`);
  }
});

test('every command the skill uses exists', async () => {
  const skill = readFileSync(join(projectRoot, '.claude', 'skills', 'sci-companion', 'SKILL.md'), 'utf8');
  const { main } = await import('../cli/main.js');
  let out = '';
  await main(['help', '--json'], { stdout: (s) => { out += s; }, stderr: () => {} });
  const names = new Set([...JSON.parse(out).data.commands.map((c) => c.name), 'help', 'version']);
  const used = [...skill.matchAll(/node cli\/sci\.js ([a-z-]+(?: [a-z-]+)?)/g)].map((m) => m[1]);
  for (const phrase of used) {
    const [first, second] = phrase.split(' ');
    assert.ok(names.has(phrase) || names.has(first) || names.has(`${first} ${second}`), `SKILL.md uses unknown command "${phrase}"`);
  }
});
