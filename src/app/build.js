// Compile / decompile commands: glue between the workspace UI and the (lazily loaded) script tools.

import { h, button } from './dom.js';
import { toast, formDialog, confirmDialog, showDialog } from './dialogs.js';
import { buildHooks } from './build-hooks.js';
import { resetLookups, findScriptSource } from './script-project.js';
import { registerCreateAction } from './resource-actions.js';
import { ResourceType } from '../lib/core/resource-types.js';
import { bytesToString, stringToBytes } from '../lib/core/stream.js';
import { convertNewGameSyntax } from '../lib/project/new-game.js';
import { runningGame } from './running-game.js';

const loadCompiler = () => import('../lib/script/compiler/index.js');

let includesPromise = null;

/** The system headers (sci.sh, keys.sh) that every script includes. @returns {Promise<Map<string, string>>} */
export function getSystemIncludes(workspace) {
  includesPromise ??= workspace.fetchTemplateZip('include.json').then((files) => {
    const map = new Map();
    for (const [name, bytes] of files) map.set(name.split('/').pop(), bytesToString(bytes));
    return map;
  });
  // Don't cache a failed download.
  includesPromise.catch(() => { includesPromise = null; });
  return includesPromise;
}

/** When a compiled script reaches a game that is running; shared by the messages and the script editor's note. */
const SCRIPT_LIVE_NOTE = 'The running game uses a newly compiled script the next time it loads that script (when you enter the room again), or after a restart.';

/**
 * A toast for a successful compile. While the game runs it also says when the new code takes effect and
 * offers to restart the game.
 */
function compiledToast(workspace, message, ms) {
  if (!runningGame.engineFor(workspace.game)) {
    toast(message, 'success', ms);
    return;
  }
  workspace.log(SCRIPT_LIVE_NOTE);
  toast(h('div', { class: 'toast-action' },
    h('span', null, `${message} ${SCRIPT_LIVE_NOTE}`),
    button('Restart game', { iconName: 'refresh', onclick: () => runningGame.restart() })), 'success', 12000);
}

function logErrors(workspace, errors) {
  for (const e of errors) {
    const isGameFile = workspace.game.hasFile(e.file ?? '');
    const where = e.file ? `${e.file}${e.line ? `(${e.line})` : ''}: ` : '';
    workspace.log(`${where}${e.message}`, e.severity === 'warning' ? 'warning' : 'error',
      isGameFile ? () => workspace.openFile(e.file, { line: e.line, col: e.col, length: e.length }) : null);
  }
}

function toMarkers(errors, path) {
  const lower = path.toLowerCase();
  return errors.filter((e) => (e.file ?? '').toLowerCase() === lower && e.line)
    .map((e) => ({ line: e.line, col: e.col, length: e.length, message: e.message, severity: e.severity }));
}

/** Compiles one source file into the game. @returns {Promise<boolean>} success */
export async function compileFile(workspace, path, editor = null) {
  const game = workspace.game;
  try {
    const [{ compileScript }, includes] = await Promise.all([loadCompiler(), getSystemIncludes(workspace)]);
    const started = performance.now();
    const result = compileScript(game, path, { includes });
    const errors = result.errors.filter((e) => e.severity !== 'warning');
    logErrors(workspace, result.errors);
    editor?.setMarkers(toMarkers(result.errors, path));
    if (!result.ok) {
      workspace.log(`${path}: ${errors.length} error${errors.length === 1 ? '' : 's'}. The script was not changed.`, 'error');
      return false;
    }
    resetLookups(game);
    await workspace.persistNow();
    const size = result.outputs.script.length + (result.outputs.heap?.length ?? 0);
    workspace.log(`Compiled ${path} to script ${result.scriptNumber} (${size} bytes) in ${Math.round(performance.now() - started)} ms.`, 'success');
    compiledToast(workspace, `Compiled script ${result.scriptNumber}.`, 1800);
    return true;
  } catch (e) {
    workspace.log(`Compiler failure on ${path}: ${e.message}`, 'error');
    return false;
  }
}

/** Compiles every script of the game in dependency order. @returns {Promise<boolean>} success */
export async function compileAllScripts(workspace) {
  const game = workspace.game;
  // Readable sources of a real game are a reference for its original scripts, not a project to build.
  if (game.hasFile('src/readable-sources.json') && !(await confirmDialog('Compile all scripts?',
    'This game has readable sources installed as a reference for its original scripts. Compiling replaces those original scripts with newly compiled ones.',
    { okLabel: 'Compile anyway', danger: true }))) return false;
  // Unsaved editor text would be ignored by the compiler: save script tabs first.
  for (const tab of workspace.tabs) {
    if (tab.dirty && tab.kind === 'file' && /\.(sc|sh|shm|shp)$/i.test(tab.path)) tab.element?.save?.();
  }
  try {
    const [{ compileAll }, includes] = await Promise.all([loadCompiler(), getSystemIncludes(workspace)]);
    const started = performance.now();
    workspace.log('Compiling all scripts…');
    // Yield so the message paints before the (synchronous) build runs.
    await new Promise((resolve) => setTimeout(resolve, 30));
    const { ok, results, errors } = compileAll(game, { includes });
    logErrors(workspace, errors);
    resetLookups(game);
    await workspace.persistNow();
    const failed = results.filter((r) => !r.ok).length;
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    if (ok) workspace.log(`Compiled ${results.length} scripts in ${seconds} s.`, 'success');
    else workspace.log(`Compile all finished in ${seconds} s: ${failed} of ${results.length} scripts have errors.`, 'error');
    if (ok) compiledToast(workspace, `Compiled ${results.length} scripts.`);
    else toast(`${failed} script${failed === 1 ? '' : 's'} failed to compile. See Output.`, 'error');
    // Refresh error markers in open script tabs.
    for (const tab of workspace.tabs) {
      if (tab.kind === 'file' && tab.element?.setMarkers) tab.element.setMarkers(toMarkers(errors, tab.path));
    }
    return ok;
  } catch (e) {
    workspace.log(`Compile all failed: ${e.message}`, 'error');
    toast(e.message, 'error');
    return false;
  }
}

/**
 * Converts a freshly created template game from SCI Studio syntax to Sierra syntax, as SCICompanion
 * does for new games (the language reference documents Sierra syntax).
 */
export async function convertNewGame(workspace, game) {
  return convertNewGameSyntax(game);
}

/** "New script" / "New room" flow for the explorer. */
async function newScript(workspace) {
  const game = workspace.game;
  const { createNewScript, suggestScriptNumber } = await loadCompiler();
  const pics = game.list(ResourceType.Pic);
  const values = await formDialog('New script', [
    { name: 'kind', label: 'Kind', type: 'select', value: 'room', options: [['room', 'Room (a location in the game)'], ['script', 'Empty script']] },
    { name: 'number', label: 'Script number', type: 'number', value: suggestScriptNumber(game, { kind: 'room' }), min: 0, max: game.maxResourceNumber, step: 1 },
    { name: 'name', label: 'Name', value: '', placeholder: 'Leave blank to name a room rmNNN', hint: 'Used for the source file (src/Name.sc).' },
    { name: 'picture', label: 'Room picture', type: 'select', value: pics[0]?.number ?? 0, options: pics.length ? pics.map((p) => [p.number, game.displayName(ResourceType.Pic, p.number)]) : [[0, 'Pic 0']], hint: 'Rooms only.' },
  ], {
    okLabel: 'Create',
    validate: (v) => {
      if (!Number.isInteger(v.number)) return 'The script number must be a whole number';
      if (game.has(ResourceType.Script, v.number)) return `Script ${v.number} already exists`;
      if (v.kind === 'script' && !v.name.trim()) return 'Give the script a name';
      if (v.name.trim() && !/^[A-Za-z_]\w*$/.test(v.name.trim())) return 'Names may use letters, digits and underscores, and can\'t start with a digit';
      return null;
    },
  });
  if (!values) return null;
  let created;
  try {
    created = createNewScript(game, {
      kind: values.kind,
      number: values.number,
      name: values.name.trim() || undefined,
      picture: Number(values.picture),
      messages: game.version.SupportsMessages,
      polygons: game.version.UsesPolygons,
    });
  } catch (e) {
    toast(e.message, 'error');
    return null;
  }
  if (game.hasFile(created.path) && !(await confirmDialog('Replace file?', `${created.path} already exists. Replace it with the new script?`, { okLabel: 'Replace', danger: true }))) return null;
  game.writeFile(created.path, stringToBytes(created.text));
  for (const file of created.files ?? []) if (!game.hasFile(file.path)) game.writeFile(file.path, stringToBytes(file.text));
  game.setResourceName(ResourceType.Script, created.number, created.name);
  // A room's Look description lives in its message resource (SCI1.1).
  if (values.kind === 'room' && game.version.SupportsMessages && !game.has(ResourceType.Message, created.number)) {
    try {
      const { createRoomMessage } = await import('../lib/script/project-tasks.js');
      createRoomMessage(game, created.number, created.name);
    } catch (e) {
      workspace.log(`Could not create the room's message resource: ${e.message}`, 'warning');
    }
  }
  workspace.log(`Created ${created.path}.`, 'success');
  const tab = workspace.openFile(created.path);
  await compileFile(workspace, created.path);
  void tab;
  return created.number;
}

const loadDecompiler = () => import('../lib/script/decompiler/index.js');

/** Decompiles one script to src/<Name>.sc and opens it. */
async function decompileOne(workspace, number) {
  const game = workspace.game;
  const existingName = game.getResourceName(ResourceType.Script, number);
  const values = await formDialog(`Decompile script ${number}`, [
    { name: 'name', label: 'Script name', value: existingName ?? `script${String(number).padStart(3, '0')}`, hint: 'The source is written to src/Name.sc.' },
  ], {
    okLabel: 'Decompile',
    intro: 'Reconstructs SCI Script source from the compiled code. Variable names are invented, and code the decompiler can\'t structure is emitted as assembly blocks.',
    validate: (v) => (/^[A-Za-z_]\w*$/.test(v.name.trim()) ? null : 'Names may use letters, digits and underscores, and can\'t start with a digit'),
  });
  if (!values) return;
  const name = values.name.trim();
  const path = `src/${name}.sc`;
  if (game.hasFile(path) && !(await confirmDialog('Replace file?', `${path} already exists. Replace it with the decompiled source?`, { okLabel: 'Replace', danger: true }))) return;
  try {
    const { decompileScript } = await loadDecompiler();
    const started = performance.now();
    const result = decompileScript(game, number, {});
    game.writeFile(path, stringToBytes(result.text));
    // The object file lets other scripts (use) this one by name.
    if (result.sco) {
      const { writeSCO } = await import('../lib/script/sco.js');
      game.writeFile(`src/${name}.sco`, writeSCO(result.sco));
    }
    game.setResourceName(ResourceType.Script, number, name);
    for (const warning of result.warnings.slice(0, 40)) workspace.log(`script ${number}: ${warning}`, 'warning');
    const { functions, fallback } = result.stats;
    workspace.log(`Decompiled script ${number} to ${path} in ${Math.round(performance.now() - started)} ms: ${functions} functions${fallback ? `, ${fallback} left as assembly` : ''}.`, 'success');
    workspace.closeResourceTabs(ResourceType.Script, number);
    workspace.openFile(path);
  } catch (e) {
    workspace.log(`Could not decompile script ${number}: ${e.message}`, 'error');
    toast(e.message, 'error');
  }
}

/** Decompiles every script that has no source yet. */
export async function decompileGame(workspace) {
  const game = workspace.game;
  const missing = game.list(ResourceType.Script).filter((s) => !findScriptSource(game, s.number));
  if (!missing.length) {
    toast('Every script already has a source file.', 'info');
    return;
  }
  const progress = h('progress', { max: missing.length, value: 0, style: { width: '100%' } });
  const ok = await showDialog({
    title: 'Decompile game',
    okLabel: 'Decompile',
    body: [h('p', null, `${missing.length} script${missing.length === 1 ? ' has' : 's have'} no source file. Decompiling writes src/*.sc, the matching .sco files and shared headers, so the game can be edited and recompiled.`),
      h('p', { class: 'hint' }, 'This can take a minute for a large game. Names of variables and procedures are invented.')],
  });
  if (!ok) return;
  void progress;
  try {
    const { decompileGame: run } = await loadDecompiler();
    workspace.log(`Decompiling ${missing.length} scripts…`);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const started = performance.now();
    const { results, errors } = run(game, { write: true, scripts: missing.map((s) => s.number) });
    for (const e of errors ?? []) workspace.log(typeof e === 'string' ? e : `script ${e.scriptNumber ?? '?'}: ${e.message}`, 'error');
    let functions = 0;
    let fallback = 0;
    for (const r of results.values()) {
      functions += r.stats?.functions ?? 0;
      fallback += r.stats?.fallback ?? 0;
    }
    resetLookups(game);
    await workspace.persistNow();
    workspace.log(`Decompiled ${results.size} scripts (${functions} functions${fallback ? `, ${fallback} left as assembly` : ''}) in ${((performance.now() - started) / 1000).toFixed(1)} s.`, 'success');
    toast(`Decompiled ${results.size} scripts.`, 'success');
  } catch (e) {
    workspace.log(`Decompile failed: ${e.message}`, 'error');
    toast(e.message, 'error');
  }
}

export function installBuildHooks({ decompiler = true } = {}) {
  buildHooks.compile = compileFile;
  buildHooks.compileAll = compileAllScripts;
  if (decompiler) buildHooks.decompile = decompileOne;
  registerCreateAction(ResourceType.Script, (workspace) => newScript(workspace));
}
