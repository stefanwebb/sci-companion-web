// Packs the vendored SCICompanion template games, sample resources and compiler include files
// into src/assets/templates/ so the app can fetch them at runtime. Run via `npm run templates`.
//
// Each pack is a zip archive wrapped in JSON as base64 ({ "zip": "…" }). Greenwood's dev and
// production servers only know web media types, so a raw .zip isn't served reliably; JSON is.
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zip } from '../src/lib/core/zip.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const vendor = join(root, 'vendor', 'scicompanion');
const out = join(root, 'src', 'assets', 'templates');

async function readTree(dir, base = dir, files = new Map()) {
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.DS_Store') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await readTree(full, base, files);
    else files.set(relative(base, full).split(sep).join('/'), new Uint8Array(await readFile(full)));
  }
  return files;
}

await mkdir(out, { recursive: true });

const templates = [
  { id: 'sci0', folder: 'SCI0', title: 'SCI0 template game', description: '16-colour EGA graphics, vector backgrounds, MIDI sound and a text parser interface.' },
  { id: 'sci11', folder: 'SCI1.1', title: 'SCI1.1 template game', description: '256-colour VGA graphics, point-and-click interface, messages and digital audio.' },
];

const manifest = { templates: [], samples: [], include: 'include.json', objects: 'objects.json', samplesFile: 'samples.json' };

const writePack = (name, bytes) => writeFile(join(out, `${name}.json`), JSON.stringify({ zip: Buffer.from(bytes).toString('base64') }));

for (const t of templates) {
  const files = await readTree(join(vendor, 'TemplateGame', t.folder));
  const bytes = await zip(files);
  await writePack(t.id, bytes);
  manifest.templates.push({ id: t.id, title: t.title, description: t.description, file: `${t.id}.json`, files: files.size, size: bytes.length });
  console.log(`${t.id}.json: ${files.size} files, ${bytes.length} bytes zipped`);
}

for (const [name, folder] of [['include', 'CompileInclude'], ['objects', 'Objects'], ['samples', 'Samples'], ['decompiler', 'Decompiler']]) {
  const files = await readTree(join(vendor, folder));
  await writePack(name, await zip(files));
  if (name === 'samples') manifest.samples = [...files.keys()];
  console.log(`${name}.json: ${files.size} files`);
}

await writeFile(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
