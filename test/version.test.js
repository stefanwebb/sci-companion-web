import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { VERSION } from '../src/app/version.js';

test('the version the app shows is package.json\'s', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, version, 'run `node scripts/sync-version.mjs` (npm version does it for you)');
});
