// "Get readable scripts…": glue between the workspace UI and src/lib/script/readable-sources.js, which finds
// and installs annotated sources for real Sierra games from github.com/sluicebox/sci-scripts.
//
// Entry points: the game menu (sc-app.js), the Scripts section of the explorer (sc-explorer.js) and the
// disassembly viewer / script editor toolbars (editors/script-editor.js).

import { h, fill, button } from './dom.js';
import { showDialog, confirmDialog, toast } from './dialogs.js';
import { getLookups, resetLookups, findScriptSource } from './script-project.js';
import { ResourceType } from '../lib/core/resource-types.js';
import {
  SOURCE_REPOSITORY, findReadableSources, checkFolder, listSourceFolders, parseFolderName, installSources, removeSources,
  getReadableSources, readableSourceStatus, hasScriptsWithoutSource,
} from '../lib/script/readable-sources.js';

export { getReadableSources, readableSourceStatus };

const REPOSITORY_HOST = 'github.com/sluicebox/sci-scripts';
const FOLDER_CACHE_KEY = 'sci-readable-folders';
const FOLDER_CACHE_AGE = 24 * 60 * 60 * 1000;

const webFetch = (url, init) => fetch(url, init);

/** Whether the game menu / explorer should offer "Get readable scripts…". */
export function canGetReadableScripts(game) {
  return !!game && game.list(ResourceType.Script).length > 0 && (hasScriptsWithoutSource(game) || !!getReadableSources(game));
}

/** The folder list is one of 60 anonymous API requests an hour: keep it for a day. */
function cachedFolders({ stale = false } = {}) {
  try {
    const cached = JSON.parse(localStorage.getItem(FOLDER_CACHE_KEY) ?? 'null');
    if (cached && Array.isArray(cached.folders) && (stale || Date.now() - cached.time < FOLDER_CACHE_AGE)) return cached;
  } catch {
    // An unreadable cache is no cache.
  }
  return null;
}

async function loadFolders(signal) {
  const fresh = cachedFolders();
  if (fresh) return fresh;
  try {
    const listing = await listSourceFolders(webFetch, { signal });
    const record = { time: Date.now(), commit: listing.commit, folders: listing.folders };
    try {
      localStorage.setItem(FOLDER_CACHE_KEY, JSON.stringify(record));
    } catch {
      // Storage full or unavailable: the list just isn't cached.
    }
    return record;
  } catch (e) {
    // Rate limited: an old list is still good for finding the folder.
    const old = e.code === 'rate-limit' ? cachedFolders({ stale: true }) : null;
    if (old) return old;
    throw e;
  }
}

const VERDICT_LABEL = { exact: 'Exact match', close: 'Close match', none: 'No match', unknown: 'Not checked' };

function verdictBadge(candidate) {
  const sampled = candidate.checked === 'sample' && candidate.verdict !== 'none';
  return h('span', { class: `badge verdict ${candidate.verdict}` }, sampled ? 'Sample agrees' : VERDICT_LABEL[candidate.verdict]);
}

/** Runs `work(signal, form)` as the dialog's OK action: one at a time, cancelled when the dialog closes. */
function dialogTask(anchor, work) {
  let controller = null;
  const dialog = () => anchor.closest('dialog');
  queueMicrotask(() => dialog()?.addEventListener('close', () => controller?.abort()));
  return (form) => {
    const submit = form.querySelector('button[type="submit"]');
    controller = new AbortController();
    submit.disabled = true;
    return work(controller.signal).finally(() => { submit.disabled = false; });
  };
}

function progressLine() {
  const bar = h('progress', { max: 1, value: 0, hidden: true });
  const text = h('span', { class: 'hint', role: 'status', 'aria-live': 'polite' });
  const element = h('div', { class: 'readable-progress' }, bar, text);
  return {
    element,
    show(message, done, total) {
      text.textContent = message;
      bar.hidden = false;
      if (total) {
        bar.max = total;
        bar.value = done;
      } else {
        bar.removeAttribute('value');
      }
    },
    clear() {
      bar.hidden = true;
      text.textContent = '';
    },
  };
}

function onFindProgress(progress) {
  return (event) => {
    if (event.stage === 'list') progress.show('Listing the games of the repository…');
    else if (event.stage === 'sample') progress.show(`Comparing a sample of scripts with ${event.folder}…`, event.done, event.total);
    else progress.show(`Downloading ${event.folder} and comparing every script…`, event.done, event.total);
  };
}

/**
 * Step 1: explain what will happen, then look the game up. Resolves to what findReadableSources returned
 * (plus `folders`), or to { manual } when the user named a folder, or null when cancelled.
 */
async function lookUp(workspace) {
  const game = workspace.game;
  const progress = progressLine();
  const manual = h('input', { type: 'text', name: 'folder', placeholder: 'e.g. kq4-dos-1.006.004', autocomplete: 'off', spellcheck: false });
  const body = [
    h('p', null, 'Real Sierra games ship without source code, so their scripts show as disassembly or as our decompilation with invented names. ',
      'The repository ', h('a', { href: SOURCE_REPOSITORY.url, target: '_blank', rel: 'noopener' }, REPOSITORY_HOST),
      ' holds annotated, decompiled sources for more than 300 exact game versions.'),
    h('p', null, h('strong', null, `Looking this game up downloads files from ${REPOSITORY_HOST}`),
      ' (the folder list from api.github.com, sources from raw.githubusercontent.com). No part of your game is uploaded. ',
      'Candidates are compared with the game\'s compiled scripts before anything is installed, and the game\'s own scripts are never changed.'),
    h('details', null,
      h('summary', null, 'I know which folder I want'),
      h('label', { class: 'form-row' }, h('span', null, 'Folder of the repository (skips the search)'), manual)),
    progress.element,
  ];
  const anchor = progress.element;
  const run = dialogTask(anchor, async (signal) => {
    try {
      const name = manual.value.trim();
      if (name) return { manual: name, folders: cachedFolders({ stale: true })?.folders ?? [], ref: undefined };
      progress.show('Listing the games of the repository…');
      const listing = await loadFolders(signal);
      const found = await findReadableSources(game, webFetch, {
        folders: listing.folders, ref: listing.commit, lookups: getLookups(game), hint: `${game.name} ${workspace.linkedFolderName ?? ''}`, signal, onProgress: onFindProgress(progress),
      });
      return found;
    } finally {
      progress.clear();
    }
  });
  return showDialog({ title: 'Get readable scripts', body, okLabel: 'Look up this game', wide: true, getValue: run });
}

function evidenceList(candidate) {
  const v = candidate.verification;
  if (!v) return h('p', { class: 'hint' }, candidate.error ?? 'Not compared with the game yet: "Download and install" checks it first.');
  const items = v.mismatches.slice(0, 40).map((m) => h('li', null, h('strong', null, `Script ${m.number} (${m.name})`), `: ${m.differences[0] ?? 'no source in the repository'}`,
    m.patched && h('span', { class: 'hint' }, ' — the game takes this script from a patch file')));
  return h('div', { class: 'readable-evidence' },
    h('p', null, `${candidate.summary}.`,
      v.structureOnly ? ` ${v.structureOnly} of them could only be compared by structure.` : '',
      candidate.reasons.length ? ` Ranked by name because ${candidate.reasons.join(', ')}.` : ''),
    items.length ? h('details', { open: items.length <= 8 }, h('summary', null, `${v.mismatches.length} script${v.mismatches.length === 1 ? '' : 's'} that ${v.mismatches.length === 1 ? 'differs' : 'differ'}`), h('ul', null, items)) : null);
}

/**
 * Step 2: show the candidates with their verdicts, let the user pick (or search the whole list), then download,
 * verify and install. Resolves to the install result or null.
 */
async function chooseAndInstall(workspace, found) {
  const game = workspace.game;
  const lookups = getLookups(game);
  const candidates = [...(found.candidates ?? [])];
  const progress = progressLine();
  const details = h('div', { class: 'readable-details' });
  const includeMismatched = h('input', { type: 'checkbox', name: 'mismatched' });
  const objectFiles = h('input', { type: 'checkbox', name: 'sco' });
  let selected = found.manual ?? found.best?.folder.name ?? candidates[0]?.folder.name ?? '';
  const candidateOf = (name) => candidates.find((c) => c.folder.name === name) ?? null;

  const rows = h('tbody');
  const search = h('input', { type: 'search', placeholder: 'Search all folders: kq5, glory, amiga…', 'aria-label': 'Search all folders of the repository', autocomplete: 'off', spellcheck: false });
  const allFolders = h('select', { size: 6, 'aria-label': 'All folders of the repository', class: 'readable-folders' });
  const select = (name) => {
    selected = name;
    renderRows();
    const candidate = candidateOf(name);
    fill(details, candidate ? evidenceList(candidate) : h('p', { class: 'hint' }, name ? `${name} was not compared with the game yet: "Download and install" checks it first.` : 'Pick a folder.'));
  };
  function renderRows() {
    fill(rows, candidates.map((c) => {
      const radio = h('input', { type: 'radio', name: 'candidate', value: c.folder.name, checked: c.folder.name === selected, onchange: () => select(c.folder.name) });
      return h('tr', { 'aria-selected': String(c.folder.name === selected) },
        h('td', null, h('label', { class: 'field' }, radio, h('span', null, h('strong', null, c.folder.name), c.folder.title && h('span', { class: 'hint' }, ` ${c.folder.title}`)))),
        h('td', null, verdictBadge(c)),
        h('td', null, c.checked === 'none' ? '' : c.verification ? `${c.verification.agree} of ${c.verification.compared}${c.checked === 'sample' ? ' sampled' : ''}` : ''));
    }));
  }
  const renderFolders = () => {
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (found.folders ?? []).filter((f) => words.every((w) => f.name.includes(w) || (f.title ?? '').toLowerCase().includes(w)));
    fill(allFolders, matches.map((f) => h('option', { value: f.name, selected: f.name === selected }, f.title ? `${f.name} — ${f.title}` : f.name)));
    if (!matches.some((f) => f.name === selected)) allFolders.scrollTop = 0;
  };
  search.addEventListener('input', renderFolders);
  allFolders.addEventListener('change', () => { if (allFolders.value) select(allFolders.value); });
  renderFolders();
  select(selected);

  const signals = found.signals;
  const about = signals
    ? `This game calls itself "${signals.gameId ?? '?'}"${signals.versions.length ? ` (version ${signals.versions.map((v) => v.value).join(' / ')})` : ''} and has ${signals.scriptNumbers.length} scripts.`
    : '';
  const body = [
    about && h('p', { class: 'hint' }, about),
    candidates.length
      ? h('table', { class: 'grid readable-candidates' },
        h('thead', null, h('tr', null, h('th', null, 'Folder'), h('th', null, 'Verdict'), h('th', null, 'Scripts that agree'))),
        rows)
      : !found.manual && h('p', null, `No folder of ${REPOSITORY_HOST} is named like this game. Search the list below if you know which game it is.`),
    details,
    h('details', { open: !candidates.length || !!found.manual },
      h('summary', null, 'Pick another folder'),
      (found.folders ?? []).length
        ? h('div', { class: 'readable-picker' }, search, allFolders)
        : h('p', { class: 'hint' }, `The folder list is not available; the folder named before (${found.manual ?? 'none'}) will be used.`)),
    h('label', { class: 'field' }, includeMismatched, 'Also install sources that differ from this game\'s scripts (they are marked as such)'),
    h('label', { class: 'field' }, objectFiles, 'Also download object files (.sco); only needed to recompile scripts'),
    h('p', { class: 'hint' }, `Installing downloads the folder from ${REPOSITORY_HOST} and writes src/*.sc and script names to game.ini. Script resources are not changed; "Remove readable sources" in the game menu undoes it.`),
    progress.element,
  ];
  const run = dialogTask(progress.element, async (signal) => {
    try {
      if (!selected) throw new Error('Pick a folder first.');
      let candidate = candidateOf(selected);
      if (!candidate?.sources || objectFiles.checked) {
        const folder = candidate?.folder ?? parseFolderName(selected) ?? selected;
        candidate = await checkFolder(game, webFetch, folder, {
          ref: found.ref, lookups, signal, objectFiles: objectFiles.checked, nameScore: candidate?.nameScore, reasons: candidate?.reasons,
          onProgress: (p) => progress.show(`Downloading ${selected}…`, p.done, p.total),
        });
        // Show what was found, whether or not it can be installed.
        const at = candidates.findIndex((c) => c.folder.name === selected);
        if (at >= 0) candidates[at] = candidate;
        else candidates.unshift(candidate);
        select(selected);
      }
      progress.show('Installing…');
      const result = installSources(game, candidate.sources, {
        verification: candidate.verification, lookups, includeMismatched: includeMismatched.checked,
      });
      return { candidate, result };
    } finally {
      progress.clear();
    }
  });
  return showDialog({ title: 'Readable scripts for this game', body, okLabel: 'Download and install', wide: true, getValue: run });
}

/** Script tabs that showed a disassembly now have a source: show that instead. */
function reopenScriptTabs(workspace) {
  const game = workspace.game;
  const active = workspace.activeTabId;
  for (const tab of [...workspace.tabs]) {
    if (tab.kind !== 'resource' || tab.type !== ResourceType.Script || tab.options?.raw) continue;
    const source = findScriptSource(game, tab.number);
    if (!source) continue;
    const wasActive = active === tab.id;
    workspace.closeResourceTabs(ResourceType.Script, tab.number);
    workspace.openFile(source);
    if (!wasActive && workspace.tabs.some((t) => t.id === active)) workspace.activateTab(active);
  }
}

/** Look up, choose, install, report. @returns {Promise<boolean>} whether sources were installed */
async function installFlow(workspace) {
  const game = workspace.game;
  const found = await lookUp(workspace);
  if (!found || workspace.game !== game) return false;
  // Tabs of sources installed before would show files that are about to be replaced.
  const previous = getReadableSources(game);
  const outcome = await chooseAndInstall(workspace, found);
  if (!outcome || workspace.game !== game) return false;
  const { candidate, result } = outcome;
  for (const file of previous?.files ?? []) if (!game.hasFile(file.path)) workspace.removeTab(`file:${file.path.toLowerCase()}`);
  resetLookups(game);
  await workspace.persistNow();
  const verdict = candidate.verdict === 'exact' ? 'an exact match' : candidate.verdict === 'close' ? 'a close match' : 'not a match';
  workspace.log(`Readable scripts: ${candidate.folder.name} from ${REPOSITORY_HOST} is ${verdict} (${candidate.summary}).`, candidate.verdict === 'exact' ? 'success' : 'warning');
  const s = (n) => (n === 1 ? '' : 's');
  workspace.log(`Installed ${result.installed} source file${s(result.installed)} in src/${result.different ? `; ${result.different} script${s(result.different)} differ${result.different === 1 ? 's' : ''} from the repository's source` : ''}${result.kept ? `; ${result.kept} kept the source they had` : ''}.`, 'success');
  for (const script of result.provenance.scripts.filter((x) => x.status === 'different').slice(0, 30)) {
    workspace.log(`script ${script.number} (${script.name}) differs: ${script.differences?.[0] ?? ''}${script.file ? '' : '. Its disassembly is shown instead.'}`, 'warning',
      () => (script.file ? workspace.openFile(script.file) : workspace.openResource(ResourceType.Script, script.number)));
  }
  toast(`Installed ${result.installed} readable script${s(result.installed)} from ${candidate.folder.name}.`, 'success');
  reopenScriptTabs(workspace);
  return true;
}

/** The "Get readable scripts…" command: shows what is installed, or looks the game up. */
export async function getReadableScripts(workspace) {
  const game = workspace.game;
  if (!game) return;
  if (getReadableSources(game)) {
    await showReadableSources(workspace);
    return;
  }
  if (!hasScriptsWithoutSource(game)) {
    toast('Every script of this game already has a source file.', 'info');
    return;
  }
  await installFlow(workspace);
}

/** "Remove readable sources": deletes what was installed (edited files stay) after asking. */
export async function removeReadableScripts(workspace) {
  const game = workspace.game;
  const record = game && getReadableSources(game);
  if (!record) {
    toast('No readable sources are installed.', 'info');
    return;
  }
  const count = record.files.length;
  const ok = await confirmDialog('Remove readable sources?',
    `This deletes the ${count} file${count === 1 ? '' : 's'} installed from ${record.folder} and takes their script names out of game.ini. Files you edited since are kept. The game's scripts are not affected.`,
    { okLabel: 'Remove', danger: true });
  if (!ok) return;
  for (const file of record.files) workspace.removeTab(`file:${file.path.toLowerCase()}`);
  const result = removeSources(game);
  resetLookups(game);
  await workspace.persistNow();
  workspace.log(`Removed ${result.removed.length - 1} readable source file${result.removed.length === 2 ? '' : 's'} of ${result.folder}.${result.kept.length ? ` Kept ${result.kept.length} edited: ${result.kept.join(', ')}.` : ''}`, 'success');
  toast('Readable sources removed.', 'success');
}

/** Shows what is installed, with the scripts that did not match, and offers to remove or replace it. */
export async function showReadableSources(workspace) {
  const game = workspace.game;
  const record = game && getReadableSources(game);
  if (!record) return undefined;
  const different = record.scripts.filter((s) => s.status === 'different');
  const installed = record.scripts.filter((s) => s.file).length;
  let action = null;
  const close = (what) => (event) => {
    action = what;
    event.currentTarget.closest('dialog').close('cancel');
  };
  await showDialog({
    title: 'Readable scripts',
    cancelLabel: null,
    okLabel: 'Close',
    wide: true,
    body: [
      h('p', null, h('strong', null, record.folder), ' from ', h('a', { href: `${record.repository}/tree/${record.ref}/${record.folder}`, target: '_blank', rel: 'noopener' }, REPOSITORY_HOST),
        `, installed ${record.installed.slice(0, 10)}. `, h('span', { class: `badge verdict ${record.verdict}` }, VERDICT_LABEL[record.verdict] ?? record.verdict)),
      h('p', null, `${record.summary}. ${installed} source file${installed === 1 ? '' : 's'} installed.`),
      different.length ? h('details', { open: different.length <= 8 },
        h('summary', null, `${different.length} script${different.length === 1 ? '' : 's'} that ${different.length === 1 ? 'differs' : 'differ'} from the repository's source`),
        h('ul', null, different.slice(0, 60).map((s) => h('li', null, h('strong', null, `Script ${s.number} (${s.name})`), `: ${s.differences?.[0] ?? ''}`, s.file ? ' (installed anyway)' : ' (shown as disassembly)')))) : null,
      h('div', { class: 'readable-actions' },
        button('Remove readable sources…', { iconName: 'trash', onclick: close('remove') }),
        button('Look for another folder…', { iconName: 'search', onclick: close('replace') })),
    ],
  });
  if (action === 'remove') await removeReadableScripts(workspace);
  else if (action === 'replace') await installFlow(workspace);
  return undefined;
}
