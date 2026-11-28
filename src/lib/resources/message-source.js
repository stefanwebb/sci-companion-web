// Message header files: the `(define NAME value)` lists that give names to the nouns, cases
// (conditions), verbs and talkers used by message resources.
//
//   msg/<n>.shm     nouns and cases of message resource <n>  (sections "NOUNS" and "CASES")
//   src/Verbs.sh    verbs, game wide                          (section "VERBS")
//   src/Talkers.sh  talkers, game wide                        (one unnamed section)
//
// Port of SCICompanion's FrameComponents/MessageHeaderFile.cpp + MessageSource.cpp and the rules of
// its define list editor (MessageEditorListCtrl.cpp). A file is a set of named sections ("sources"),
// each introduced by a comment line holding the section name:
//
//   // 0.shm -- Produced by SCI Companion
//   // This file should only be edited with the SCI Companion message editor
//
//   // CASES
//
//   (define C_ABOUT 1)
//
//   // NOUNS
//
//   (define N_ROOM 1)
//
// Sierra Script syntax files use ";;;" comments and start with a ";;; Sierra Script" marker line.

export const MessageSourceType = Object.freeze({ Talkers: 'talkers', Verbs: 'verbs', Nouns: 'nouns', Conditions: 'conditions' });

export const SOURCE_NOUNS = 'NOUNS';
export const SOURCE_CASES = 'CASES';
export const SOURCE_VERBS = 'VERBS';
/** Talkers.sh keeps its defines in a single section without a name. */
export const SOURCE_UNNAMED = '';

/** Sections of an .shm file, in the order SCICompanion writes them. */
export const NOUNS_AND_CASES_SOURCES = Object.freeze([SOURCE_CASES, SOURCE_NOUNS]);
export const VERBS_SOURCES = Object.freeze([SOURCE_VERBS]);
export const TALKERS_SOURCES = Object.freeze([]);

export const VERBS_FILE_NAME = 'Verbs.sh';
export const TALKERS_FILE_NAME = 'Talkers.sh';
export const VERBS_FILE_PATH = 'src/Verbs.sh';
export const TALKERS_FILE_PATH = 'src/Talkers.sh';
export const MESSAGE_FOLDER = 'msg';

/** Marker on the first line of Sierra Script syntax files. */
export const SCI_LANGUAGE_MARKER = 'Sierra Script';
export const LangSyntax = Object.freeze({ Studio: 'studio', SCI: 'sci' });

/**
 * @typedef {object} MessageDefine
 * @property {string} name e.g. "N_ROOM"
 * @property {number} value 0-65535 (the editor only allows 1-255)
 *
 * @typedef {object} MessageSource one section of a header file
 * @property {string} name "NOUNS", "CASES", "VERBS" or "" (Talkers.sh)
 * @property {string} mandatoryPrefix prefix the editor forces on define names: "N_", "C_", "V_" or ""
 * @property {MessageDefine[]} defines in file order
 *
 * @typedef {object} MessageHeader
 * @property {'studio'|'sci'} language comment syntax the file was read with
 * @property {string} eol line ending the file was read with ('\n' or '\r\n')
 * @property {MessageSource[]} sources in file order (sections asked for but not in the file come last)
 */

/** "N_" for "NOUNS" etc.: the first letter of the section name and an underscore; none for the unnamed section. */
export function mandatoryPrefixFor(sourceName) {
  return sourceName ? `${sourceName[0]}_` : '';
}

/** "12.shm" */
export function messageHeaderFileName(resourceNumber) {
  return `${resourceNumber}.shm`;
}

/** "msg/12.shm": where the nouns and cases of a message resource live inside the game folder. */
export function messageHeaderPath(resourceNumber) {
  return `${MESSAGE_FOLDER}/${messageHeaderFileName(resourceNumber)}`;
}

function createSource(name) {
  return { name, mandatoryPrefix: mandatoryPrefixFor(name), defines: [] };
}

/**
 * @param {string[]} [sourceNames] sections to create up front
 * @param {{language?: 'studio'|'sci', eol?: string}} [options]
 * @returns {MessageHeader}
 */
export function createMessageHeader(sourceNames = [], { language = LangSyntax.Studio, eol = '\n' } = {}) {
  return { language, eol, sources: sourceNames.map(createSource) };
}

/** Sniffs the syntax of a source file from its first line, like SCICompanion does. */
export function determineLanguage(firstLine) {
  return firstLine.includes(';') && firstLine.includes(SCI_LANGUAGE_MARKER) ? LangSyntax.SCI : LangSyntax.Studio;
}

const isBlank = (c) => c === ' ' || c === '\t';

function skipBlanks(line, i) {
  while (i < line.length && isBlank(line[i])) i++;
  return i;
}

function skipToBlank(line, i) {
  while (i < line.length && !isBlank(line[i])) i++;
  return i;
}

/**
 * Parses a message header file.
 * @param {string|undefined|null} text file contents (missing file: pass undefined to get the empty sections)
 * @param {string[]} [sourceNames] section names to recognise, e.g. ["NOUNS", "CASES"]. Defines outside
 *   any recognised section go to the unnamed section "".
 * @returns {MessageHeader}
 */
export function parseMessageHeader(text, sourceNames = []) {
  const known = new Map(sourceNames.map((name) => [name, createSource(name)]));
  const seen = [];
  const touch = (source) => {
    if (!seen.includes(source)) seen.push(source);
    return source;
  };
  const header = { language: LangSyntax.Studio, eol: '\n', sources: [] };
  if (text) {
    if (text.includes('\r\n')) header.eol = '\r\n';
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    header.language = determineLanguage(lines[0] ?? '');
    const commentChar = header.language === LangSyntax.SCI ? ';' : '/';
    let current = null;
    for (let line of lines) {
      if (line.endsWith('\r')) line = line.slice(0, -1);
      let i = skipBlanks(line, 0);
      const start = i;
      while (i < line.length && line[i] === commentChar) i++;
      if (i > start) {
        // A comment: its first word may name a section, e.g. "// NOUNS". Any other comment ends the section.
        i = skipBlanks(line, i);
        const token = line.slice(i, skipToBlank(line, i));
        current = known.has(token) ? touch(known.get(token)) : null;
        continue;
      }
      if (!line.startsWith('(define', i)) continue;
      i = skipBlanks(line, i + '(define'.length);
      const nameEnd = skipToBlank(line, i);
      const name = line.slice(i, nameEnd);
      const number = /^\s*([+-]?\d+)/.exec(line.slice(nameEnd));
      if (!name || !number) continue;
      if (!current) {
        if (!known.has(SOURCE_UNNAMED)) known.set(SOURCE_UNNAMED, createSource(SOURCE_UNNAMED));
        current = touch(known.get(SOURCE_UNNAMED));
      }
      current.defines.push({ name, value: parseInt(number[1], 10) & 0xffff });
    }
  }
  header.sources = [...seen, ...[...known.values()].filter((s) => !seen.includes(s))];
  return header;
}

/**
 * Produces the file text exactly as SCICompanion writes it.
 * @param {MessageHeader} header
 * @param {string} title the file name shown in the banner, e.g. "12.shm" or "Verbs.sh"
 * @param {{language?: 'studio'|'sci', eol?: string}} [options] override the syntax / line ending stored in
 *   the header. SCICompanion always writes the game's default language (game.ini [Game] Language: "sc" is
 *   Studio, "sci" is Sierra Script).
 * @returns {string}
 */
export function generateMessageHeader(header, title, { language = header.language, eol = header.eol ?? '\n' } = {}) {
  const sci = language === LangSyntax.SCI;
  const comment = sci ? ';;;' : '//';
  const lines = [];
  if (sci) lines.push(`${comment} ${SCI_LANGUAGE_MARKER}`);
  lines.push(`${comment} ${title} -- Produced by SCI Companion`);
  lines.push(`${comment} This file should only be edited with the SCI Companion message editor`);
  lines.push('');
  for (const source of header.sources) {
    lines.push(`${comment} ${source.name}`);
    lines.push('');
    for (const define of source.defines) lines.push(`(define ${define.name} ${define.value})`);
    lines.push('');
  }
  return lines.map((l) => l + eol).join('');
}

/**
 * The named section of a header, created (empty, at the end) if the header doesn't have it yet.
 * @returns {MessageSource}
 */
export function getMessageSource(header, name) {
  let source = header.sources.find((s) => s.name === name);
  if (!source) {
    source = createSource(name);
    header.sources.push(source);
  }
  return source;
}

/** The first section of a header (the only one in Verbs.sh / Talkers.sh), created unnamed if there is none. */
export function getDefaultMessageSource(header) {
  if (!header.sources.length) header.sources.push(createSource(SOURCE_UNNAMED));
  return header.sources[0];
}

// ---- per-file conveniences ---------------------------------------------------------------------

/** Parses msg/<n>.shm text. @returns {MessageHeader} with sources CASES and NOUNS */
export function parseNounsAndCases(text) {
  return parseMessageHeader(text, NOUNS_AND_CASES_SOURCES);
}

/** Parses src/Verbs.sh text. @returns {MessageHeader} whose default source is VERBS */
export function parseVerbs(text) {
  return parseMessageHeader(text, VERBS_SOURCES);
}

/** Parses src/Talkers.sh text. @returns {MessageHeader} whose default source is the unnamed one */
export function parseTalkers(text) {
  return parseMessageHeader(text, TALKERS_SOURCES);
}

export const getNouns = (header) => getMessageSource(header, SOURCE_NOUNS);
export const getCases = (header) => getMessageSource(header, SOURCE_CASES);

/** The game's default script syntax from game.ini ([Game] Language: "sci" = Sierra Script, anything else Studio). */
export function gameLanguage(game) {
  return game?.ini?.get('Game', 'Language', '') === 'sci' ? LangSyntax.SCI : LangSyntax.Studio;
}

/**
 * Loads the four name tables the message editor needs for message resource `resourceNumber`.
 * Missing files give empty tables.
 * @param {{readTextFile(name: string): string|undefined}} game a Game (core/game.js)
 * @returns {{nounsAndCases: MessageHeader, verbsHeader: MessageHeader, talkersHeader: MessageHeader,
 *   nouns: MessageSource, cases: MessageSource, verbs: MessageSource, talkers: MessageSource}}
 */
export function loadMessageSources(game, resourceNumber) {
  const nounsAndCases = parseNounsAndCases(game.readTextFile(messageHeaderPath(resourceNumber)));
  const verbsHeader = parseVerbs(game.readTextFile(VERBS_FILE_PATH));
  const talkersHeader = parseTalkers(game.readTextFile(TALKERS_FILE_PATH));
  return {
    nounsAndCases,
    verbsHeader,
    talkersHeader,
    nouns: getNouns(nounsAndCases),
    cases: getCases(nounsAndCases),
    verbs: getDefaultMessageSource(verbsHeader),
    talkers: getDefaultMessageSource(talkersHeader),
  };
}

function saveHeader(game, path, title, header) {
  const text = generateMessageHeader(header, title, { language: gameLanguage(game) });
  game.writeTextFile(path, text);
  return text;
}

/** Writes msg/<n>.shm in the game's default syntax. @returns {string} the text written */
export function saveNounsAndCases(game, resourceNumber, header) {
  return saveHeader(game, messageHeaderPath(resourceNumber), messageHeaderFileName(resourceNumber), header);
}

export function saveVerbs(game, header) {
  return saveHeader(game, VERBS_FILE_PATH, VERBS_FILE_NAME, header);
}

export function saveTalkers(game, header) {
  return saveHeader(game, TALKERS_FILE_PATH, TALKERS_FILE_NAME, header);
}

// ---- define lists (MessageSource) --------------------------------------------------------------

/** Index of the first define with this name, or -1. */
export function indexOfDefineName(source, name) {
  return source.defines.findIndex((d) => d.name === name);
}

/** Index of the first define with this value, or -1. */
export function indexOfDefineValue(source, value) {
  return source.defines.findIndex((d) => d.value === value);
}

/** Name of the first define with this value, '' if there is none. */
export function valueToName(source, value) {
  return source.defines.find((d) => d.value === value)?.name ?? '';
}

/** Value of the first define with this name, 0 if there is none. */
export function nameToValue(source, name) {
  return source.defines.find((d) => d.name === name)?.value ?? 0;
}

/** Appends a define (no validation). @returns {number} its index */
export function addDefine(source, name, value) {
  source.defines.push({ name, value: value & 0xffff });
  return source.defines.length - 1;
}

/** @returns {boolean} true when a define was removed */
export function deleteDefine(source, index) {
  if (index < 0 || index >= source.defines.length) return false;
  source.defines.splice(index, 1);
  return true;
}

/** Number -> name and name -> number maps (first define wins on clashes). */
export function buildDefineMaps(source) {
  const byValue = new Map();
  const byName = new Map();
  for (const d of source.defines) {
    if (!byValue.has(d.value)) byValue.set(d.value, d.name);
    if (!byName.has(d.name)) byName.set(d.name, d.value);
  }
  return { byValue, byName };
}

/**
 * The text the message list shows for a noun / verb / case / talker number: the define's name (without
 * its two-character prefix when `skipPrefix`), else the number itself, else "none" for 0.
 * @param {MessageSource|null|undefined} source
 */
export function defineDisplayName(source, value, skipPrefix = false) {
  if (source) {
    let found = null;
    for (const d of source.defines) if (d.value === value) found = d.name;
    if (found !== null) return skipPrefix && found.length > 2 ? found.slice(2) : found;
    if (value) return String(value);
  }
  return 'none';
}

/** A define name must start with a letter or underscore, followed by letters, digits or underscores. */
export function isValidDefineName(name) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

/** Adds the section's mandatory prefix ("N_" …) unless the name already starts with it. */
export function applyMandatoryPrefix(source, name) {
  return name.startsWith(source.mandatoryPrefix) ? name : source.mandatoryPrefix + name;
}

/** The first unused value in 1..255, or -1 when all are taken. */
export function nextFreeDefineValue(source) {
  const used = new Set(source.defines.map((d) => d.value));
  for (let v = 1; v < 256; v++) if (!used.has(v)) return v;
  return -1;
}

/**
 * Adds a define with the next free value and the editor's placeholder name ("N_NEWITEM"), ready to be renamed.
 * @returns {number} the new index, or -1 when no value is free
 */
export function addNewDefine(source, name = 'NEWITEM') {
  const value = nextFreeDefineValue(source);
  if (value < 0) return -1;
  return addDefine(source, applyMandatoryPrefix(source, name), value);
}

/**
 * Renames a define with the editor's rules: the mandatory prefix is added, the name must be a valid token
 * and unique within the section.
 * @returns {{ok: boolean, name?: string, error?: string}} `name` is the name actually stored
 */
export function setDefineName(source, index, newName) {
  if (index < 0 || index >= source.defines.length) return { ok: false, error: 'There is no such define.' };
  const name = applyMandatoryPrefix(source, newName.trim());
  const existing = indexOfDefineName(source, name);
  if (existing !== -1 && existing !== index) return { ok: false, error: 'A define already exists with this name.' };
  if (!isValidDefineName(name)) return { ok: false, error: 'A define must begin with a letter, followed by letters or numbers.' };
  source.defines[index].name = name;
  return { ok: true, name };
}

/**
 * Changes a define's value with the editor's rules: 1-255 and unique within the section.
 * @param {number|string} newValue
 * @returns {{ok: boolean, value?: number, error?: string}}
 */
export function setDefineValue(source, index, newValue) {
  if (index < 0 || index >= source.defines.length) return { ok: false, error: 'There is no such define.' };
  const value = typeof newValue === 'number' ? newValue : parseInt(newValue, 10);
  if (!Number.isInteger(value) || value < 1 || value >= 256) return { ok: false, error: 'The value must be between 1 and 255.' };
  const existing = indexOfDefineValue(source, value);
  if (existing !== -1 && existing !== index) return { ok: false, error: 'A define already exists with this value.' };
  source.defines[index].value = value;
  return { ok: true, value };
}
