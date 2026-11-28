// Converters for the text-like resources: text, message and vocab. Registered with ./registry.js (see its
// header for the exporter / importer shapes). Pure logic: no DOM, no node:fs.
//
// text     txt (default)  one string per line, escaped (see escapeTextLine)          import: txt, json
//          json           the TextModel
// message  tsv (default)  SV.exe / SCICompanion tab-separated text; --names writes the noun / verb / case /
//                         talker names of the message headers instead of numbers      import: tsv, json
//          json           the MessageModel
// vocab    txt (default)  parser vocabulary (vocab 000 / 900): one word group per line (formatVocabText);
//                         vocab 996 / 997 / 998 / 999: read-only listings              import: txt, json (parser only)
//          json           parser vocabulary model; listings for 996 - 999

import { ResourceType, resourceInfo } from '../core/resource-types.js';
import { registerExporter, registerImporter, registerModelCodec } from './registry.js';
import { toJSONText } from './json-model.js';
import { readText, writeText } from '../resources/text.js';
import {
  readMessage, writeMessage, createMessage, exportMessageToText, getMessageTuple, DEFAULT_MESSAGE_VERSION,
} from '../resources/message.js';
import {
  loadMessageSources, valueToName, mandatoryPrefixFor,
} from '../resources/message-source.js';
import {
  readVocab000, writeVocab000, parseWordClassString, wordClassInfo, getWordClassString,
} from '../resources/vocab000.js';
import {
  readSelectorTable, readClassTable, readKernelTable, readOpcodeNameTable,
  VocabClassTable, VocabSelectorNames, VocabOpcodeNames, VocabKernelNames,
} from '../script/vocab99x.js';

const decoder = new TextDecoder();
/** File contents as a string (importers get bytes; UTF-8, as every text export is written). */
export function fileText(file) {
  return typeof file.bytes === 'string' ? file.bytes : decoder.decode(file.bytes);
}

// ---- text: escaped lines ---------------------------------------------------------------------------
//
// One string per line. SCI strings are single bytes; each byte is written as the character with that code
// (bytes 0x80 - 0xff become U+0080 - U+00FF; the file is UTF-8). These are escaped:
//   \\  a backslash        \n  a line feed (0x0a)     \r  a carriage return (0x0d)    \t  a tab (0x09)
//   \xHH  any other control character (0x01 - 0x1f, 0x7f)
//   \z  only at the very end of the last line: that string has no terminating NUL in the resource (a
//       damaged or unusual resource; written so that the round trip is exact)
// Lines end with LF (CRLF is accepted on import). Every line is a string, empty lines included; an empty
// file is a text resource without strings.

/** Escapes one string for a line of the txt format. */
export function escapeTextLine(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const c = s.charCodeAt(i);
    if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20 || c === 0x7f) out += `\\x${c.toString(16).padStart(2, '0')}`;
    else out += ch;
  }
  return out;
}

/**
 * Reverses escapeTextLine.
 * @param {string} line
 * @param {number} [lineNumber] for error messages
 * @returns {{text: string, unterminated: boolean}}
 */
export function unescapeTextLine(line, lineNumber = 0) {
  let out = '';
  let unterminated = false;
  const where = lineNumber ? `line ${lineNumber}: ` : '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch !== '\\') {
      const c = line.charCodeAt(i);
      if (c > 0xff) throw new Error(`${where}"${ch}" is not a single-byte character; SCI text can only hold characters U+0000 - U+00FF (write \\xHH for a byte)`);
      out += ch;
      continue;
    }
    const next = line[++i];
    if (next === '\\') out += '\\';
    else if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(line.slice(i + 1, i + 3))) {
      const code = parseInt(line.slice(i + 1, i + 3), 16);
      if (code === 0) throw new Error(`${where}\\x00 is not allowed: a string cannot contain a NUL byte`);
      out += String.fromCharCode(code);
      i += 2;
    } else if (next === 'z' && i === line.length - 1) unterminated = true;
    else throw new Error(`${where}unknown escape "\\${next ?? ''}" (use \\\\ for a backslash; escapes are \\n \\r \\t \\xHH)`);
  }
  return { text: out, unterminated };
}

/** TextModel -> txt format. */
export function formatTextLines(model) {
  const lines = model.strings.map(escapeTextLine);
  if (model.trailing !== undefined) lines.push(`${escapeTextLine(model.trailing)}\\z`);
  return lines.map((l) => `${l}\n`).join('');
}

/** txt format -> TextModel. */
export function parseTextLines(text) {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const model = { strings: [] };
  lines.forEach((raw, i) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const { text: s, unterminated } = unescapeTextLine(line, i + 1);
    if (unterminated) {
      if (i !== lines.length - 1) throw new Error(`line ${i + 1}: \\z may only end the last line`);
      model.trailing = s;
    } else {
      model.strings.push(s);
    }
  });
  return model;
}

registerModelCodec(ResourceType.Text, {
  read: (bytes, version) => readText(bytes, version),
  write: (model, version) => writeText(model, version),
});

registerExporter({
  types: [ResourceType.Text],
  format: 'txt',
  extension: 'txt',
  description: 'One string per line (UTF-8; \\n \\r \\t \\\\ \\xHH escapes); re-imports byte for byte',
  isDefault: true,
  async run(game, blob) {
    return [{ bytes: formatTextLines(readText(blob.data, game.version)) }];
  },
});

registerImporter({
  types: [ResourceType.Text],
  format: 'txt',
  extensions: ['txt'],
  description: 'One string per line, as written by the txt export',
  async run(game, { type, number, files }) {
    return files.map((file) => ({ type, number, bytes: writeText(parseTextLines(fileText(file)), game.version) }));
  },
});

// ---- message: tab-separated text ---------------------------------------------------------------------

const MESSAGE_FIELDS = ['noun', 'verb', 'condition', 'sequence', 'talker'];

/** message.012.tsv -> 12 (the names extract gives files) */
function numberFromName(name) {
  const m = /^[a-z]+\.(\d{1,5})\./i.exec(name ?? '');
  return m ? Number(m[1]) : undefined;
}

/** The define lists that name a message resource's numbers ({ noun, verb, condition, talker } -> MessageSource). */
export function messageNameSources(game, number) {
  const s = loadMessageSources(game, number);
  return { noun: s.nouns, verb: s.verbs, condition: s.cases, talker: s.talkers };
}

/**
 * A noun / verb / case / talker given by name or number -> its number.
 * Names may leave out the prefix (ROOM for N_ROOM). Throws when the name is unknown.
 */
export function resolveMessageValue(sources, field, value) {
  const text = String(value).trim();
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    if (n > 255) throw new Error(`${field} ${n} is out of range (0 - 255)`);
    return n;
  }
  const source = sources?.[field];
  if (source) {
    const exact = source.defines.find((d) => d.name === text);
    if (exact) return exact.value & 0xff;
    const prefixed = mandatoryPrefixFor(source.name) + text;
    const withPrefix = source.defines.find((d) => d.name.toLowerCase() === prefixed.toLowerCase() || d.name.toLowerCase() === text.toLowerCase());
    if (withPrefix) return withPrefix.value & 0xff;
  }
  const known = source?.defines.map((d) => d.name) ?? [];
  throw new Error(`Unknown ${field === 'condition' ? 'case' : field} "${text}"${known.length ? `. Known: ${known.slice(0, 30).join(', ')}${known.length > 30 ? ', …' : ''}` : ' (no names are defined for it)'}`);
}

/** exportMessageToText, with names instead of numbers where the headers define one. */
export function exportMessageWithNames(model, sources, { eol = '\n' } = {}) {
  const named = {
    ...model,
    entries: model.entries.map((e) => {
      const out = { ...e };
      for (const field of ['noun', 'verb', 'condition', 'talker']) {
        const name = sources[field] && e[field] ? valueToName(sources[field], e[field]) : '';
        if (name) out[field] = name;
      }
      return out;
    }),
  };
  return exportMessageToText(named, { eol });
}

/**
 * Parses tab-separated message text whose first five columns may be numbers or names.
 * @returns {import('../resources/message.js').MessageEntry[]}
 */
export function importMessageText(text, sources = null) {
  let lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (lines.length && lines.every((l) => l.endsWith('\r'))) lines = lines.map((l) => l.slice(0, -1));
  const entries = [];
  lines.forEach((line, i) => {
    const pieces = line.split('\t');
    if (pieces.length < 6) {
      if (line.trim()) throw new Error(`line ${i + 1}: expected noun, verb, case, sequence, talker and text separated by tabs`);
      return;
    }
    const rest = pieces.slice(5).join('\t');
    if (pieces.slice(0, 5).every((p) => p === '')) {
      if (!entries.length) throw new Error(`line ${i + 1}: a continuation line (five empty columns) before the first message`);
      entries[entries.length - 1].text += `\n${rest}`;
      return;
    }
    const entry = { text: rest };
    MESSAGE_FIELDS.forEach((field, k) => {
      try {
        entry[field] = field === 'sequence' ? resolveMessageValue(null, field, pieces[k]) : resolveMessageValue(sources, field, pieces[k]);
      } catch (e) {
        throw new Error(`line ${i + 1}: ${e.message}`);
      }
    });
    entries.push({
      noun: entry.noun, verb: entry.verb, condition: entry.condition, sequence: entry.sequence, talker: entry.talker,
      text: entry.text, refNoun: 0, refVerb: 0, refCondition: 0, refSequence: 0, unknown: 0,
    });
  });
  return entries;
}

/** The message format version for a new message resource of this game (that of its other messages). */
export function gameMessageVersion(game) {
  for (const blob of game.list(ResourceType.Message)) {
    try { return readMessage(blob.data, game.version).version; } catch { /* try the next one */ }
  }
  return DEFAULT_MESSAGE_VERSION;
}

/**
 * Builds a message model from imported entries. Taken over from `existing` (when given): the format
 * version, the header word, trailing bytes, and the references (4.x) / unknown bytes (3.x) of the entries
 * with the same noun / verb / case / sequence - so that exporting and re-importing changes nothing.
 */
export function messageModelFromEntries(entries, existing, fallbackVersion = DEFAULT_MESSAGE_VERSION) {
  const model = existing ? { version: existing.version, mysteryNumber: existing.mysteryNumber, entries: [] } : createMessage(fallbackVersion);
  if (existing?.trailing) model.trailing = existing.trailing;
  const old = new Map();
  for (const e of existing?.entries ?? []) if (!old.has(getMessageTuple(e))) old.set(getMessageTuple(e), e);
  for (const e of entries) {
    const prior = old.get(getMessageTuple(e));
    model.entries.push(prior ? {
      ...e, refNoun: prior.refNoun, refVerb: prior.refVerb, refCondition: prior.refCondition, refSequence: prior.refSequence, unknown: prior.unknown,
    } : e);
  }
  return model;
}

registerModelCodec(ResourceType.Message, {
  read: (bytes, version) => readMessage(bytes, version),
  write: (model, version) => writeMessage(model, version),
});

registerExporter({
  types: [ResourceType.Message],
  format: 'tsv',
  extension: 'tsv',
  description: 'Tab-separated noun, verb, case, sequence, talker, text (SV.exe / SCI Companion format; continuation lines start with five tabs)',
  isDefault: true,
  options: {
    names: { type: 'boolean', description: 'Write noun / verb / case / talker names from msg/N.shm, Verbs.sh and Talkers.sh instead of numbers' },
    crlf: { type: 'boolean', description: 'Windows line endings (as SV.exe and SCI Companion write)' },
  },
  async run(game, blob, options = {}) {
    const model = readMessage(blob.data, game.version);
    const eol = options.crlf ? '\r\n' : '\n';
    const text = options.names ? exportMessageWithNames(model, messageNameSources(game, blob.number), { eol }) : exportMessageToText(model, { eol });
    return [{ bytes: text }];
  },
});

registerImporter({
  types: [ResourceType.Message],
  format: 'tsv',
  extensions: ['tsv', 'txt'],
  description: 'Tab-separated messages (numbers or names from the message headers); replaces all entries. The format version and references of an existing resource are kept',
  async run(game, { type, number, files, existing }) {
    return files.map((file) => {
      const target = number ?? existing?.number ?? numberFromName(file.name);
      const sources = target !== undefined ? messageNameSources(game, target) : null;
      const entries = importMessageText(fileText(file), sources);
      let prior = null;
      if (existing) {
        try { prior = readMessage(existing.data, game.version); } catch { prior = null; }
      }
      return { type, number, bytes: writeMessage(messageModelFromEntries(entries, prior, gameMessageVersion(game)), game.version) };
    });
  },
});

// ---- vocab: parser vocabulary and the system tables --------------------------------------------------

/** True when vocab resource `number` is the game's parser vocabulary (vocab 000 / 900). */
export function isParserVocab(game, number) {
  return !!game.version.HasSaidVocab && number === game.version.MainVocabResource;
}

const SYSTEM_VOCABS = new Set([VocabClassTable, VocabSelectorNames, VocabOpcodeNames, VocabKernelNames]);

const classKey = (bit) => wordClassInfo.find((c) => c.bit === bit)?.key;
/** Class mask -> "Noun | Imperative Verb" ("Unknown" for none) */
export function vocabClassText(mask) {
  return getWordClassString(mask) || 'Unknown';
}
function classKeys(mask) {
  return wordClassInfo.filter((c) => mask & c.bit).map((c) => classKey(c.bit)).join('|') || 'Unknown';
}

// Format of the parser vocabulary as text: a comment block, then one line per word group, by group number:
//
//   <group> TAB <classes> TAB <word> <word> ...
//
// classes: class names separated by "|" ("Noun | Imperative Verb"), or "Unknown". A word whose class differs
// from its group's (Sierra's vocabularies have a few) is written word(Class|Class) with class keys
// (Noun, ImperativeVerb, QualifyingAdjective ...). A word listed in two groups appears on both lines.
// Lines starting with # are comments. A line "trailing TAB <hex>" keeps undecodable bytes of a damaged
// resource. Words are stored in alphabetical order whatever the order on a line.

/** Vocab000Model -> text. */
export function formatVocabText(model) {
  const groups = new Map();
  for (const w of model.words) {
    if (!groups.has(w.group)) groups.set(w.group, []);
    groups.get(w.group).push(w);
  }
  const lines = [
    '# Parser vocabulary: one word group per line: <group> TAB <classes> TAB <words separated by spaces>.',
    '# Classes: ' + wordClassInfo.map((c) => c.name).join(', ') + ' (several joined with |), or Unknown.',
    '# word(Class|Class) gives one word its own class (class keys without spaces). Lines starting with # are comments.',
  ];
  for (const group of [...groups.keys()].sort((a, b) => a - b)) {
    const words = groups.get(group);
    // The group's class: the most common one among its words (ties: the first word's).
    const counts = new Map();
    for (const w of words) counts.set(w.classMask, (counts.get(w.classMask) ?? 0) + 1);
    let main = words[0].classMask;
    for (const [mask, count] of counts) if (count > counts.get(main)) main = mask;
    const list = words.map((w) => (w.classMask === main ? w.word : `${w.word}(${classKeys(w.classMask)})`));
    lines.push(`${group}\t${vocabClassText(main)}\t${list.join(' ')}`);
  }
  if (model.trailing?.length) lines.push(`trailing\t${[...model.trailing].map((b) => b.toString(16).padStart(2, '0')).join('')}`);
  return `${lines.join('\n')}\n`;
}

/** Text written by formatVocabText -> Vocab000Model. */
export function parseVocabText(text) {
  const records = [];
  let trailing;
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    if (!line.trim() || line.trimStart().startsWith('#')) return;
    const where = `line ${i + 1}`;
    const columns = line.split('\t');
    if (columns[0] === 'trailing') {
      const hex = (columns[1] ?? '').trim();
      if (!/^([0-9a-fA-F]{2})*$/.test(hex)) throw new Error(`${where}: trailing bytes must be hexadecimal`);
      trailing = Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
      return;
    }
    if (columns.length < 3) throw new Error(`${where}: expected <group> TAB <classes> TAB <words>`);
    const group = Number(columns[0].trim());
    if (!Number.isInteger(group) || group < 0 || group > 0xfff) throw new Error(`${where}: "${columns[0]}" is not a word group number (0 - 4095)`);
    const classMask = parseWordClassString(columns[1]);
    if (classMask === null) throw new Error(`${where}: unknown word class in "${columns[1]}". Classes: ${wordClassInfo.map((c) => c.name).join(', ')}`);
    const words = columns.slice(2).join(' ').split(/ +/).filter(Boolean);
    if (!words.length) throw new Error(`${where}: group ${group} has no words`);
    for (const token of words) {
      const m = /^([^()]+)(?:\(([^()]*)\))?$/.exec(token);
      if (!m) throw new Error(`${where}: can't read the word "${token}"`);
      let mask = classMask;
      if (m[2] !== undefined) {
        mask = parseWordClassString(m[2]);
        if (mask === null) throw new Error(`${where}: unknown word class in "${token}"`);
      }
      for (let k = 0; k < m[1].length; k++) {
        if (m[1].charCodeAt(k) > 0xff) throw new Error(`${where}: "${m[1]}" has a character an SCI vocabulary can't store`);
      }
      records.push({ word: m[1], group, classMask: mask });
    }
  });
  // Stable sort: duplicates of a word keep the order of the lines.
  const sorted = records.map((r, i) => [r, i]).sort((a, b) => (a[0].word < b[0].word ? -1 : a[0].word > b[0].word ? 1 : a[1] - b[1])).map(([r]) => r);
  const model = { words: sorted };
  if (trailing?.length) model.trailing = trailing;
  return model;
}

/**
 * Listing of a system vocab (996 class table, 997 selectors, 998 opcode names, 999 kernels) as plain data.
 * @returns {{kind: string, entries: object[]}}
 */
export function readSystemVocab(game, number, bytes) {
  switch (number) {
    case VocabSelectorNames:
      return { kind: 'selectors', entries: readSelectorTable(bytes, game.version).names.map((name, i) => (name === null ? null : { selector: i, name })).filter(Boolean) };
    case VocabKernelNames:
      return { kind: 'kernels', entries: readKernelTable(bytes, game.version).names.map((name, i) => ({ kernel: i, name })) };
    case VocabOpcodeNames:
      return { kind: 'opcodes', entries: readOpcodeNameTable(bytes).entries.map((e, i) => ({ opcode: i, type: e.type, name: e.name })) };
    case VocabClassTable: {
      const table = readClassTable(bytes);
      let classes = new Map();
      try {
        // Class names need the scripts; a listing without them is still useful.
        classes = new Map(classTableNames(game).map((c) => [c.species, c.name]));
      } catch { classes = new Map(); }
      return { kind: 'classes', entries: table.scripts.map((script, species) => ({ species, script, name: classes.get(species) ?? '' })) };
    }
    default:
      throw new Error(`vocab ${number} has no listing`);
  }
}

let classTableNames = () => [];
/** Lets the script converters (which own the script lookups) supply class names for the class table listing. */
export function setClassNameProvider(fn) { classTableNames = fn; }

function formatSystemVocab(listing) {
  switch (listing.kind) {
    case 'selectors': return listing.entries.map((e) => `${e.selector}\t${e.name}`);
    case 'kernels': return listing.entries.map((e) => `${e.kernel}\t${e.name}`);
    case 'opcodes': return listing.entries.map((e) => `${e.opcode}\t${e.type}\t${e.name}`);
    case 'classes': return listing.entries.map((e) => `${e.species}\t${e.script === 0xffff ? '-' : e.script}\t${e.name}`);
    default: return [];
  }
}
const SYSTEM_HEADERS = {
  selectors: '# Selector names (vocab 997): <selector> TAB <name>',
  kernels: '# Kernel functions (vocab 999): <number> TAB <name>',
  opcodes: '# Opcode names (vocab 998): <opcode> TAB <type> TAB <name>',
  classes: '# Class table (vocab 996): <species> TAB <script> TAB <class name>',
};

registerModelCodec(ResourceType.Vocab, {
  // The parser vocabulary has an editable model; the system tables decode to read-only listings; other vocab
  // resources (901 suffixes, 994 - 995 ...) are kept as their bytes.
  read(bytes, version, ctx = {}) {
    const number = ctx.number;
    if (ctx.game && isParserVocab(ctx.game, number)) return readVocab000(bytes, version);
    if (ctx.game && SYSTEM_VOCABS.has(number)) return { listing: readSystemVocab(ctx.game, number, bytes) };
    return { data: bytes };
  },
  write(model, version, ctx = {}) {
    if (model.listing) throw new Error(`The ${model.listing.kind} listing (vocab ${ctx.number ?? '99x'}) is maintained by the compiler and can't be imported`);
    if (model.data instanceof Uint8Array) return model.data;
    if (!Array.isArray(model.words)) throw new Error('A parser vocabulary model needs a "words" list');
    return writeVocab000(model, version);
  },
});

registerExporter({
  types: [ResourceType.Vocab],
  format: 'txt',
  extension: 'txt',
  description: 'Parser vocabulary: one word group per line (group, classes, words); vocab 996 / 997 / 998 / 999: read-only listing',
  isDefault: true,
  available: (game, blob) => isParserVocab(game, blob.number) || SYSTEM_VOCABS.has(blob.number),
  async run(game, blob) {
    if (isParserVocab(game, blob.number)) return [{ bytes: formatVocabText(readVocab000(blob.data, game.version)) }];
    const listing = readSystemVocab(game, blob.number, blob.data);
    return [{ bytes: `${[SYSTEM_HEADERS[listing.kind], ...formatSystemVocab(listing)].join('\n')}\n` }];
  },
});

// (Replaces the generic json exporter for vocabs: only the parser vocabulary and the system tables have a JSON form.)
registerExporter({
  types: [ResourceType.Vocab],
  format: 'json',
  extension: 'json',
  description: 'Parser vocabulary as an editable JSON model (re-import with json); vocab 996 - 999 as a read-only listing',
  available: (game, blob) => isParserVocab(game, blob.number) || SYSTEM_VOCABS.has(blob.number),
  async run(game, blob) {
    const model = isParserVocab(game, blob.number) ? readVocab000(blob.data, game.version) : { listing: readSystemVocab(game, blob.number, blob.data) };
    return [{ bytes: toJSONText({ format: `sci-companion/${resourceInfo[blob.type].id}`, formatVersion: 1, type: resourceInfo[blob.type].id, number: blob.number, model }) }];
  },
});

registerImporter({
  types: [ResourceType.Vocab],
  format: 'txt',
  extensions: ['txt'],
  description: 'Parser vocabulary text (one word group per line), as written by the txt export',
  async run(game, { type, number, files }) {
    return files.map((file) => {
      const text = fileText(file);
      if (/^# (Selector names|Kernel functions|Opcode names|Class table)/.test(text)) {
        throw new Error(`${file.name} is a listing of a system vocab, which the compiler maintains; it can't be imported`);
      }
      const target = number ?? game.version.MainVocabResource;
      if (!isParserVocab(game, target)) {
        throw new Error(game.version.HasSaidVocab
          ? `vocab ${target} isn't this game's parser vocabulary (that is vocab ${game.version.MainVocabResource})`
          : 'This game has no parser vocabulary');
      }
      return { type, number: target, bytes: writeVocab000(parseVocabText(text), game.version) };
    });
  },
});
