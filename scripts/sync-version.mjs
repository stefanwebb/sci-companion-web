#!/usr/bin/env node
// Copies the version in package.json into src/app/version.js, where the app (which cannot read package.json in
// the browser) gets it from. `npm version X.Y.Z` runs this through the "version" script; test/version.test.js
// fails if the two differ.
//
//   node scripts/sync-version.mjs

import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const { version } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
writeFileSync(new URL('src/app/version.js', root), `// Written by scripts/sync-version.mjs, which \`npm version\` runs: do not edit by hand.

/** The app's version, the same as package.json's. */
export const VERSION = '${version}';
`);
console.log(`src/app/version.js: ${version}`);
