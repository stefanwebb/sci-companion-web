// Registry of resource converters: how each resource type is exported to files (PNG, MIDI, text, JSON…)
// and imported from them. Pure logic (no DOM, no node:fs), shared by the CLI and the app.
//
// Exporter:
//   registerExporter({
//     types: [ResourceType.View],     // or '*' for every type
//     format: 'png',                  // name used on the command line (--format png)
//     extension: 'png',               // default file extension
//     description: 'Sprite sheet of every cel…',
//     isDefault: true,                // the format used when none is asked for (one per type)
//     options: { loop: { type: 'number', description: 'Only this loop' } },   // converter options
//     available: (game, blob) => true,   // optional: whether this format applies to this resource
//     async run(game, blob, options) {    // blob is a ResourceBlob (blob.data = decompressed bytes)
//       return [{ suffix: 'loop0', extension: 'png', bytes }];  // bytes: Uint8Array or string (UTF-8)
//     },                                                      // or { name: 'exact-file-name', bytes }
//   });
//
// Importer:
//   registerImporter({
//     types: [ResourceType.View], format: 'png', extensions: ['png'],
//     description: '…', options: {...},
//     detect: (name, bytes) => boolean,  // optional, for picking the importer from a file
//     async run(game, { type, number, files: [{ name, bytes }], existing }, options) {
//       return [{ type, number, bytes, name? }];  // resources to store (number may be omitted → next free)
//     },
//   });
//
// Model codecs (enable the generic 'json' format for a type):
//   registerModelCodec(ResourceType.Text, { read: (bytes, version) => model, write: (model, version) => bytes });

import { ResourceType, resourceInfo, NUM_RESOURCE_TYPES, getPatchFileName, parsePatchFileName } from '../core/resource-types.js';
import { makePatchFile, parsePatchFile } from '../core/resource-map.js';
import { toJSONText, fromJSONText } from './json-model.js';

const exporters = new Map(); // type -> Map(format -> exporter)
const importers = new Map(); // type -> Map(format -> importer)
const modelCodecs = new Map(); // type -> { read, write }

const ALL_TYPES = Array.from({ length: NUM_RESOURCE_TYPES }, (_, i) => i);

function typesOf(spec) {
  return spec.types === '*' ? ALL_TYPES : spec.types;
}

export function registerExporter(spec) {
  for (const type of typesOf(spec)) {
    if (!exporters.has(type)) exporters.set(type, new Map());
    exporters.get(type).set(spec.format, spec);
  }
}

export function registerImporter(spec) {
  for (const type of typesOf(spec)) {
    if (!importers.has(type)) importers.set(type, new Map());
    importers.get(type).set(spec.format, spec);
  }
}

export function registerModelCodec(type, codec) {
  modelCodecs.set(type, codec);
}

export function getModelCodec(type) {
  return modelCodecs.get(type);
}

/** Export formats available for a type (and optionally a particular resource). */
export function listExporters(type, game = null, blob = null) {
  const list = [...(exporters.get(type)?.values() ?? [])];
  return game && blob ? list.filter((e) => !e.available || e.available(game, blob)) : list;
}

export function listImporters(type) {
  return [...(importers.get(type)?.values() ?? [])];
}

export function getExporter(type, format) {
  return exporters.get(type)?.get(format);
}

export function getImporter(type, format) {
  return importers.get(type)?.get(format);
}

/** The format used when none is asked for: the exporter flagged isDefault, else 'patch'. */
export function defaultExportFormat(type, game = null, blob = null) {
  const list = listExporters(type, game, blob);
  return (list.find((e) => e.isDefault) ?? list.find((e) => e.format === 'patch'))?.format ?? 'patch';
}

/** Picks an importer for a file from its name/content. */
export function detectImporter(type, name, bytes) {
  const lower = name.toLowerCase();
  if (parsePatchFileName(lower)) return getImporter(type, 'patch');
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  const candidates = listImporters(type);
  return candidates.find((i) => i.detect?.(name, bytes))
    ?? candidates.find((i) => i.extensions?.includes(ext))
    ?? null;
}

/** File name for an exported item: view.000.png, pic.100.visual.tiff, … */
export function exportFileName(type, number, item, extension) {
  if (item.name) return item.name;
  const suffix = item.suffix ? `.${item.suffix}` : '';
  const ext = item.extension ?? extension;
  return `${resourceInfo[type].id}.${String(number).padStart(3, '0')}${suffix}${ext ? `.${ext}` : ''}`;
}

/**
 * Runs an exporter.
 * @returns {Promise<Array<{name: string, bytes: Uint8Array|string}>>}
 */
export async function exportResource(game, blob, format, options = {}) {
  const exporter = getExporter(blob.type, format);
  if (!exporter) {
    const formats = listExporters(blob.type, game, blob).map((e) => e.format);
    throw new Error(`${resourceInfo[blob.type].title} resources can't be exported as "${format}". Formats: ${formats.join(', ')}`);
  }
  if (exporter.available && !exporter.available(game, blob)) {
    throw new Error(`The "${format}" format doesn't apply to ${resourceInfo[blob.type].id} ${blob.number}`);
  }
  const items = await exporter.run(game, blob, options);
  return items.map((item) => ({ name: exportFileName(blob.type, blob.number, item, exporter.extension), bytes: item.bytes }));
}

// ---- generic formats: patch, raw, json ---------------------------------------------------------------

registerExporter({
  types: '*',
  format: 'patch',
  extension: '',
  description: 'SCI patch file (view.000 / 0.v56 style), as SCI Companion and the interpreters read it',
  async run(game, blob) {
    return [{ name: getPatchFileName(blob.type, blob.number, game.version), bytes: makePatchFile(blob.type, blob.data, game.version) }];
  },
});

registerImporter({
  types: '*',
  format: 'patch',
  extensions: [],
  description: 'SCI patch file (view.000 / 0.v56 style). The number comes from the file name unless given',
  detect: (name) => Boolean(parsePatchFileName(name)),
  async run(game, { type, number, files }) {
    return files.map((file) => {
      const parsed = parsePatchFileName(file.name);
      if (parsed && parsed.type !== type) throw new Error(`${file.name} is a ${resourceInfo[parsed.type].id} patch, not a ${resourceInfo[type].id}`);
      const patch = parsePatchFile(file.bytes, type);
      if (!patch) throw new Error(`${file.name} isn't a valid ${resourceInfo[type].id} patch file`);
      return { type, number: number ?? parsed?.number, bytes: patch.payload };
    });
  },
});

registerExporter({
  types: '*',
  format: 'raw',
  extension: 'bin',
  description: 'The decompressed resource data with no header',
  async run(game, blob) {
    return [{ bytes: blob.data }];
  },
});

registerImporter({
  types: '*',
  format: 'raw',
  extensions: ['bin'],
  description: 'Decompressed resource data with no header (as written by the raw export)',
  async run(game, { type, number, files }) {
    return files.map((file) => ({ type, number, bytes: file.bytes }));
  },
});

registerExporter({
  types: '*',
  format: 'json',
  extension: 'json',
  description: 'The decoded resource as editable JSON (binary fields as base64); re-import with the json format',
  available: (game, blob) => modelCodecs.has(blob.type),
  async run(game, blob) {
    const codec = modelCodecs.get(blob.type);
    const model = codec.read(blob.data, game.version, { game, number: blob.number });
    return [{ bytes: toJSONText({ format: `sci-companion/${resourceInfo[blob.type].id}`, formatVersion: 1, type: resourceInfo[blob.type].id, number: blob.number, model }) }];
  },
});

registerImporter({
  types: '*',
  format: 'json',
  extensions: ['json'],
  description: 'A resource as JSON, as written by the json export (edit the model, then import it back)',
  async run(game, { type, number, files }) {
    const codec = modelCodecs.get(type);
    if (!codec) throw new Error(`${resourceInfo[type].title} resources have no JSON form`);
    return files.map((file) => {
      const text = typeof file.bytes === 'string' ? file.bytes : new TextDecoder().decode(file.bytes);
      const doc = fromJSONText(text);
      if (doc.type && doc.type !== resourceInfo[type].id) throw new Error(`${file.name} holds a ${doc.type}, not a ${resourceInfo[type].id}`);
      const model = doc.model ?? doc;
      return { type, number: number ?? doc.number, bytes: codec.write(model, game.version, { game, number: number ?? doc.number }) };
    });
  },
});

export { ResourceType };
