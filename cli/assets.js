// Files the CLI uses from the repository: template games and the compiler's system headers.

import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { readFolder } from './game-io.js';

export const repoRoot = fileURLToPath(new URL('..', import.meta.url));
export const vendorDir = join(repoRoot, 'vendor', 'scicompanion');

/** Template games available to `new-game`. */
export const TEMPLATES = {
  sci0: { folder: 'SCI0', title: 'SCI0 template game', description: '16-colour EGA graphics, vector backgrounds, MIDI sound and a text parser interface.' },
  sci11: { folder: 'SCI1.1', title: 'SCI1.1 template game', description: '256-colour VGA graphics, point-and-click interface, messages and digital audio.' },
};

/** @returns {Promise<Map<string, Uint8Array>>} the template's files */
export async function readTemplate(id) {
  const t = TEMPLATES[id];
  if (!t) throw new Error(`Unknown template "${id}" (choose ${Object.keys(TEMPLATES).join(' or ')})`);
  return readFolder(join(vendorDir, 'TemplateGame', t.folder));
}

let includes = null;

/** The compiler's system headers (sci.sh, keys.sh) as Map<fileName, text>. */
export async function systemIncludes() {
  if (!includes) {
    includes = new Map();
    const dir = join(vendorDir, 'CompileInclude');
    for (const name of await readdir(dir)) includes.set(name, await readFile(join(dir, name), 'latin1'));
  }
  return includes;
}
