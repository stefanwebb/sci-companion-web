// Shared by the compiler tests: the system include files and comparison helpers.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { vendorDir } from './helpers.js';

/** The headers SCICompanion ships in its include folder, as compileScript's `includes` option wants them. */
export const systemIncludes = new Map(['sci.sh', 'keys.sh'].map((name) => [name, readFileSync(join(vendorDir, 'CompileInclude', name), 'latin1')]));

export function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export const word = (bytes, offset) => bytes[offset] | (bytes[offset + 1] << 8);

export const describeErrors = (errors) => errors.map((e) => `${e.severity} ${e.file}:${e.line}:${e.col} ${e.message}`).join('\n');

/** Only the errors (no warnings), as "line:col message" for compact assertions. */
export const errorList = (result) => result.errors.filter((e) => e.severity === 'error').map((e) => `${e.line}:${e.col} ${e.message}`);
