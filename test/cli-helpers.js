// Helpers for CLI tests: run the CLI in-process against a scratch copy of a template game.
import { mkdtempSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../cli/main.js';
import { vendorDir } from './helpers.js';

/**
 * Copies a template game to a fresh temp folder.
 * @param {'sci0'|'sci11'} which
 * @returns {{ dir: string, root: string, cleanup: () => void }} dir = the game folder; root = a scratch folder for outputs
 */
export function tempGame(which) {
  const root = mkdtempSync(join(tmpdir(), 'sci-cli-'));
  const dir = join(root, 'game');
  cpSync(join(vendorDir, 'TemplateGame', which === 'sci0' ? 'SCI0' : 'SCI1.1'), dir, { recursive: true });
  return { dir, root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * Runs the CLI in-process.
 * @returns {Promise<{ code: number, stdout: string, stderr: string, json: any }>} json = parsed stdout when it is JSON
 */
export async function runCli(args) {
  let stdout = '';
  let stderr = '';
  const code = await main(args, { stdout: (s) => { stdout += s; }, stderr: (s) => { stderr += s; } });
  let json;
  try { json = JSON.parse(stdout); } catch { json = undefined; }
  return { code, stdout, stderr, json };
}
