// Converters for text, message, vocab and script resources (src/lib/convert/text.js, scripts.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { listExporters, getImporter, exportResource } from '../src/lib/convert/index.js';
import {
  escapeTextLine, unescapeTextLine, formatTextLines, parseTextLines, formatVocabText, parseVocabText,
  importMessageText, resolveMessageValue, messageNameSources, isParserVocab,
} from '../src/lib/convert/text.js';
import { summarizeGameScript } from '../src/lib/convert/scripts.js';
import { readText, writeText } from '../src/lib/resources/text.js';
import { readVocab000, writeVocab000 } from '../src/lib/resources/vocab000.js';
import { readMessage } from '../src/lib/resources/message.js';

const encoder = new TextEncoder();
const asBytes = (b) => (typeof b === 'string' ? encoder.encode(b) : b);

/** Runs an importer the way the import command does, with the exported file. */
async function reimport(game, blob, format, item) {
  const importer = getImporter(blob.type, format);
  const [result] = await importer.run(game, { type: blob.type, number: blob.number, files: [{ name: item.name, bytes: asBytes(item.bytes) }], existing: blob });
  return result.bytes;
}

// The formats whose re-import must give back the resource byte for byte.
const EXACT = {
  [ResourceType.Text]: ['txt', 'json'],
  [ResourceType.Message]: ['tsv', 'json'],
  [ResourceType.Vocab]: ['txt', 'json'],
};

/**
 * Exports every text / message / vocab / script resource in every applicable format (options too) and
 * re-imports the text formats. @returns {{exports: number, roundTrips: number, failures: string[]}}
 */
async function checkGame(game, label, { scripts = true, decompile = true } = {}) {
  const failures = [];
  let exports = 0;
  let roundTrips = 0;
  const types = [ResourceType.Text, ResourceType.Message, ResourceType.Vocab, ...(scripts ? [ResourceType.Script] : [])];
  for (const type of types) {
    for (const blob of game.list(type)) {
      for (const exporter of listExporters(type, game, blob)) {
        if (exporter.format === 'sc' && !decompile) continue;
        const variants = [{}];
        if (exporter.options?.names) variants.push({ names: true }, { names: true, crlf: true });
        for (const options of variants) {
          let items;
          try {
            items = await exportResource(game, blob, exporter.format, options);
            exports++;
          } catch (e) {
            failures.push(`${label} ${blob.id} ${exporter.format}: export: ${e.message}`);
            continue;
          }
          if (!EXACT[type]?.includes(exporter.format)) continue;
          if (type === ResourceType.Vocab && !isParserVocab(game, blob.number)) continue;
          try {
            const bytes = await reimport(game, blob, exporter.format, items[0]);
            roundTrips++;
            if (Buffer.compare(Buffer.from(bytes), Buffer.from(blob.data)) !== 0) {
              failures.push(`${label} ${blob.id} ${exporter.format}${options.names ? ' --names' : ''}: re-import differs`);
            }
          } catch (e) {
            failures.push(`${label} ${blob.id} ${exporter.format}: import: ${e.message}`);
          }
        }
      }
    }
  }
  return { exports, roundTrips, failures };
}

test('text lines: escapes are unambiguous and reversible', () => {
  const samples = ['', 'plain', 'back\\slash', 'two\nlines', 'cr\r\nlf', 'tab\there', '\x01ctrl\x7f', 'high \x82\xe9\xff', '\\n is not a newline', 'ends with \\'];
  for (const s of samples) {
    const line = escapeTextLine(s);
    assert.ok(!/[\n\r\t]/.test(line), JSON.stringify(line));
    assert.deepEqual(unescapeTextLine(line), { text: s, unterminated: false });
  }
  assert.equal(escapeTextLine('a\\b\nc'), 'a\\\\b\\nc');
  assert.throws(() => unescapeTextLine('bad \\q escape', 3), /line 3: unknown escape/);
  assert.throws(() => unescapeTextLine('\\x00'), /NUL/);
  assert.throws(() => unescapeTextLine('snow ☃'), /single-byte/);

  const model = { strings: ['one', '', 'two\nlines', 'x\\y'] };
  const text = formatTextLines(model);
  assert.equal(text, 'one\n\ntwo\\nlines\nx\\\\y\n');
  assert.deepEqual(parseTextLines(text), model);
  assert.deepEqual(parseTextLines(text.replace(/\n/g, '\r\n')), model, 'CRLF files are accepted');
  assert.deepEqual(parseTextLines(''), { strings: [] });
  assert.deepEqual(parseTextLines('\n'), { strings: [''] });

  // An unterminated final string (\z) survives the trip through bytes.
  const bytes = Uint8Array.from([0x41, 0, 0x42, 0x43]);
  const odd = readText(bytes);
  assert.equal(formatTextLines(odd), 'A\nBC\\z\n');
  assert.deepEqual(writeText(parseTextLines(formatTextLines(odd))), bytes);
  assert.throws(() => parseTextLines('a\\z\nb\n'), /last line/);
});

test('vocab text: classes, per-word classes, duplicates and trailing bytes round-trip', () => {
  const version = { MainVocabResource: 0 };
  const model = {
    words: [
      { word: 'apple', group: 5, classMask: 0x100 },
      { word: 'eat', group: 6, classMask: 0x800 },
      { word: 'eat', group: 9, classMask: 0x100 },
      { word: 'fruit', group: 5, classMask: 0x100 },
      { word: 'gobble', group: 6, classMask: 0x880 },
      { word: 'look', group: 7, classMask: 0 },
    ],
    trailing: Uint8Array.from([1, 2, 3]),
  };
  const text = formatVocabText(model);
  assert.match(text, /^5\tNoun\tapple fruit$/m);
  assert.match(text, /^6\tImperative Verb\teat gobble\(RelativePronoun\|ImperativeVerb\)$/m);
  assert.match(text, /^7\tUnknown\tlook$/m);
  assert.match(text, /^trailing\t010203$/m);
  assert.deepEqual(parseVocabText(text), model);
  assert.deepEqual(writeVocab000(parseVocabText(text), version), writeVocab000(model, version));
  // Hand-written: words in any order, extra spaces, display names or keys, comments.
  const hand = parseVocabText('# mine\n2\tnoun | Imperative Verb\tzebra  ant\n1\tQualifyingAdjective\tbig\n');
  assert.deepEqual(hand.words.map((w) => [w.word, w.group, w.classMask]), [['ant', 2, 0x900], ['big', 1, 0x40], ['zebra', 2, 0x900]]);
  assert.throws(() => parseVocabText('1\tNoun\n'), /line 1/);
  assert.throws(() => parseVocabText('1\tFlavour\tsalty\n'), /unknown word class/);
  assert.throws(() => parseVocabText('5000\tNoun\tbig\n'), /word group/);
});

test('message text: names or numbers, continuation lines, errors with line numbers', () => {
  const game = loadTemplateGame('sci11');
  const sources = messageNameSources(game, 0);
  assert.equal(resolveMessageValue(sources, 'verb', 'V_LOOK'), resolveMessageValue(sources, 'verb', 'look'));
  assert.equal(resolveMessageValue(sources, 'noun', '7'), 7);
  assert.throws(() => resolveMessageValue(sources, 'noun', 'N_NO_SUCH_THING'), /Unknown noun/);
  const entries = importMessageText('N_GAMEINFO\tV_LOOK\t0\t1\tNARRATOR\tfirst line\n\t\t\t\t\tsecond line\n3\t4\t0\t2\t99\tplain\n', sources);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].text, 'first line\nsecond line');
  assert.equal(entries[1].noun, 3);
  assert.throws(() => importMessageText('1\t2\t0\t1\tNOBODY_AT_ALL\thi\n', sources), /line 1: Unknown talker/);
});

for (const which of ['sci0', 'sci11']) {
  test(`${which} template: every text / message / vocab / script exports; text formats re-import byte for byte`, async () => {
    const game = loadTemplateGame(which);
    const { exports, roundTrips, failures } = await checkGame(game, which);
    assert.deepEqual(failures, []);
    assert.ok(exports > 50, `${exports} exports`);
    assert.ok(roundTrips >= (which === 'sci0' ? 2 : 20), `${roundTrips} round trips`);
  });
}

test('vocab formats only apply where they make sense', async () => {
  const sci0 = loadTemplateGame('sci0');
  const formats = (game, n) => listExporters(ResourceType.Vocab, game, game.get(ResourceType.Vocab, n)).map((e) => e.format).sort();
  assert.deepEqual(formats(sci0, 0), ['json', 'patch', 'raw', 'txt']);
  assert.deepEqual(formats(sci0, 997), ['json', 'patch', 'raw', 'txt']);
  assert.deepEqual(formats(sci0, 901), ['patch', 'raw'], 'suffixes have no text form');
  const [selectors] = await exportResource(sci0, sci0.get(ResourceType.Vocab, 997), 'txt');
  assert.match(selectors.bytes, /^\d+\tname$/m);
  const [kernels] = await exportResource(sci0, sci0.get(ResourceType.Vocab, 999), 'json');
  const listing = JSON.parse(kernels.bytes);
  assert.equal(listing.model.listing.kind, 'kernels');
  assert.ok(listing.model.listing.entries.some((e) => e.name === 'Animate'));
  await assert.rejects(reimport(sci0, sci0.get(ResourceType.Vocab, 999), 'json', kernels), /maintained by the compiler/);
  const [classes] = await exportResource(sci0, sci0.get(ResourceType.Vocab, 996), 'txt');
  assert.match(classes.bytes, /^0\t999\tObj$/m);
  // A parser vocabulary txt can't be imported into a game without one.
  const sci11 = loadTemplateGame('sci11');
  const [words] = await exportResource(sci0, sci0.get(ResourceType.Vocab, 0), 'txt');
  await assert.rejects(getImporter(ResourceType.Vocab, 'txt').run(sci11, { type: ResourceType.Vocab, number: 900, files: [{ name: 'v.txt', bytes: asBytes(words.bytes) }] }), /no parser vocabulary/);
  // Edits in the text form land in the resource.
  const edited = words.bytes.replace(/^(\d+\tArticle\t)the$/m, '$1the thee');
  const bytes = await reimport(sci0, sci0.get(ResourceType.Vocab, 0), 'txt', { name: 'vocab.000.txt', bytes: edited });
  const model = readVocab000(bytes, sci0.version);
  assert.equal(model.words.find((w) => w.word === 'thee').group, model.words.find((w) => w.word === 'the').group);
});

test('script summary: objects, properties, methods, exports', () => {
  const game = loadTemplateGame('sci0');
  const summary = summarizeGameScript(game, 0);
  assert.equal(summary.script, 0);
  assert.ok(summary.exports.length > 0);
  const objects = new Map(summary.objects.map((o) => [o.name, o]));
  assert.ok(summary.objects.some((o) => o.kind === 'instance'));
  for (const o of summary.objects) {
    assert.ok(o.properties.every((p) => typeof p.name === 'string' && Number.isInteger(p.value)));
    assert.ok(o.methods.every((m) => typeof m.name === 'string' && m.name !== 'BAD SELECTOR'));
  }
  assert.ok(objects.size > 0);
  assert.ok(summary.locals.length > 0, 'script 0 has globals');
  assert.throws(() => summarizeGameScript(game, 4321), /does not exist/);
});

test('message tsv import keeps the existing format version and references', async () => {
  const game = loadTemplateGame('sci11');
  const blob = game.get(ResourceType.Message, 0);
  const original = readMessage(blob.data);
  const [item] = await exportResource(game, blob, 'tsv', { names: true });
  const changed = item.bytes.replace('Your game name.', 'My game name.');
  const model = readMessage(await reimport(game, blob, 'tsv', { name: item.name, bytes: changed }));
  assert.equal(model.version, original.version);
  assert.equal(model.entries.length, original.entries.length);
  assert.ok(model.entries.some((e) => e.text.startsWith('My game name.')));
});

const extra = listExtraGameFolders();
test('extra games: every text / message / vocab / script exports; text formats re-import byte for byte', { skip: extra.length === 0, timeout: 30 * 60 * 1000 }, async (t) => {
  const all = [];
  for (const folder of extra) {
    const game = new Game(readFolder(folder));
    // Decompiling every script of every game takes long; SCI_TEST_DECOMPILE=1 includes it.
    const result = await checkGame(game, basename(folder), { decompile: !!process.env.SCI_TEST_DECOMPILE });
    t.diagnostic(`${basename(folder)}: ${result.exports} exports, ${result.roundTrips} exact round trips, ${result.failures.length} failures`);
    all.push(...result.failures);
  }
  assert.deepEqual(all, []);
});
