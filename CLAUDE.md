# SCI Companion (web)

A browser reimplementation of [SCICompanion](https://github.com/icefallgames/SCICompanion) (an IDE for
Sierra SCI0 – SCI1.1 games) built with [Greenwood](https://greenwoodjs.dev/) and vanilla HTML/CSS/JS.
No frameworks, no runtime npm dependencies. Licensed GPL-3.0-or-later (it ports GPL code: SCI Companion and ScummVM).

## Commands

- `npm run dev` – Greenwood dev server on http://localhost:1984
- `npm run build` / `npm run serve` – production build into `public/` and serve it on :8080
- `npm test` – `node --test test/` (all of `src/lib/` runs under Node)
- `BASE_PATH=/sub-path npm run build` – a build served from a sub-path (GitHub Pages, with `BASE_PATH=/<repository>`)
- Releases: the site on GitHub Pages changes only when a version tag `vX.Y.Z` is pushed (`release.yml` makes the
  GitHub release from `RELEASE.md`, then `pages.yml` deploys that commit). Use the skills `/patch`, `/release`,
  `/major-release`; user-visible changes go in `CHANGELOG.md`. Pushes to `main` only run the tests (`ci.yml`).
  The app shows its version beside its name from `src/app/version.js`, which `npm version` rewrites from
  `package.json` (`scripts/sync-version.mjs`).
- `npm run templates` – repack `vendor/scicompanion/` into `src/assets/templates/*.json` (zips wrapped in JSON as base64, so any static server serves them)

## Layout

- `src/lib/` – **pure logic, no DOM**. Everything here must import cleanly in Node.
  - `core/` – byte streams, SCI version model, resource map/packages, `Game` (virtual game folder), zip, ini.
  - `resources/` – one module per resource format (view, pic, font, cursor, palette, text, message, vocab, sound…).
  - `script/` – compiled-script reader, disassembler, SCO, compiler, decompiler.
  - `engine/` – the interpreter that runs games (see below).
- `src/components/` – custom elements (browser only). `src/pages/`, `src/layouts/`, `src/styles/` – Greenwood.
- `src/assets/templates/` – generated packs (base64 zips in JSON) of the template games / samples / include files.
- `vendor/scicompanion/` – files copied from the original distribution (template games, samples, headers).
- `docs/` – the documentation site in Mintlify format (`docs.json`, one `.mdx` page each). `docs/cli/commands.mdx`
  and `formats.mdx` are generated (see the CLI section). Outside code, MDX reads `{`, `}` and `<` as code: escape
  them or put them in backticks.
- `test/` – `node:test` suites; `test/helpers.js` loads template games (`loadTemplateGame('sci0'|'sci11')`).

## Conventions

- ES modules, 2-space indent, single quotes, semicolons, JSDoc for public APIs. No TypeScript, no build-time deps.
- Relative imports with explicit `.js` extensions.
- Binary data is `Uint8Array`; use `ByteReader` / `ByteWriter` from `core/stream.js` (little-endian helpers).
- SCI strings are single-byte: bytes map 1:1 to JS code units (`bytesToString` / `stringToBytes`), never UTF-8.
- Resource codecs follow one shape: `readX(bytes, version) -> plain model object` and
  `writeX(model, version) -> Uint8Array`. Models are plain data (objects/arrays/typed arrays) so they can be
  structured-cloned for undo. Reading must tolerate slightly corrupt data; writing must round-trip.
- The SCI "version" is a bag of traits (`core/version.js`, mirrors SCICompanion's `SCIVersion`); branch on the
  specific trait (e.g. `version.ViewFormat`), never on a game name.
- Pixel buffers are top-down, row-major `Uint8Array` of palette indices unless stated otherwise.
- Throw `Error` with a message a user can act on; never `console.log` in library code.
- Every lib module gets a `test/<name>.test.js`. Tests must pass with only the vendored template games;
  tests against extra real games are opt-in via `SCI_TEST_GAMES=<folder of game folders>` and skip otherwise.

## UI conventions (`src/components/`, `src/app/`, `src/styles/`)

- Custom elements in the **light DOM** (no shadow roots), styled by global CSS using native nesting, `light-dark()`
  and the tokens in `src/styles/theme.css`. Shared control classes (`.btn`, `.toolbar`, `.badge`, `table.grid`,
  `dialog.dialog`, `.menu`, `.empty-state`) are in `controls.css`. Never hard-code colours outside the token set
  (pixel art colours excepted). Both light and dark themes must work.
- URLs of the app's own files (`/assets/…`, `/help/`) go through `appUrl()` from `src/app/dom.js`, and links in
  pages are relative, so the site also works from a sub-path (Greenwood's `basePath`).
- Build DOM with `h()`, `fill()`, `button()`, `icon()` from `src/app/dom.js`; dialogs/toasts/menus from
  `src/app/dialogs.js` (`formDialog`, `confirmDialog`, `showDialog`, `showMenu`, `toast`). No `alert()`/`confirm()`.
- A resource editor is a custom element extending `ResourceEditor` (`src/components/editors/base.js`): implement
  `decode(bytes, version)`, `encode(model, version)`, `build()` (create DOM once: a `.toolbar` row then one body
  element; the element itself is a 2-row grid) and `refresh()` (sync DOM to `this.model`). Change the model only
  inside `this.mutate((model) => { … })` so undo/redo, dirty state and Save work; for continuous gestures call
  `this.pushUndo()` once at gesture start, mutate directly, then `this.markDirty()` + targeted redraws.
  `text-editor.js`, `vocab-editor.js` and `message-editor.js` are small complete examples.
  Optional hooks: `activate()` / `deactivate()` (tab shown/hidden), `handleKey(event, { inText })` (return true if
  handled; Cmd/Ctrl+S, Z, Shift+Z are already handled by the shell), `disconnectedCallback()` for cleanup.
- Shared widgets: `sc-pixel-canvas` (zoomable indexed-image surface that reports pointer events in image pixels and
  has an overlay canvas, selection rectangle and point markers), `sc-palette-picker` (swatches with primary/secondary
  colour), `sc-code-editor` (text editor with pluggable tokenizer). Read their header comments before using them.
- Editors register in `src/app/register-editors.js` (editor element, optional explorer thumbnail renderer via
  `registerThumbnail`, optional "new resource" factory via `registerDefaultResource`).
- Keyboard accessible: real `<button>`s, labels on inputs, visible focus. Pointer gestures use Pointer Events.
- The dev server (`npm run dev`, http://localhost:1984) live-reloads. The open game is kept in the URL hash
  (`#game=<id>`), so each browser tab can work on its own game.

## Interpreter (`src/lib/engine/`)

Runs SCI0 – SCI1.1 games (PC DOS, EGA and VGA): `new Engine(game, options)` in `engine.js` is the whole host API
(the app's player and debugger, the CLI's `run`, the tests). Pure logic like the rest of `src/lib/`: no DOM, no
timers, no `Date`; the host calls `engine.advance(ms)` and time is game time, so a run is deterministic.

- **Memory is one 64K heap** (`heap.js`), as in Sierra's interpreter: scripts, objects, clones, lists, strings and
  the script stack live in it and a pointer is a 16-bit address. Values are plain numbers 0..65535 (`toSigned()`
  where sign matters). There are no segments and no "is this a pointer" tags; text arguments below 1000 are text
  resource numbers (`s.lookupText`). Do not keep per-object data on the JS side: it must be in the heap or in a
  module's `saveState()`.
- `vm.js` executes bytecode with an explicit frame stack (never JS recursion), so it can stop between any two
  instructions. `scripts.js` loads and relocates scripts (SCI0 and SCI01: the whole script in the heap; SCI1: its
  data blocks in the heap, code outside; SCI1.1: heap resource + script resource), keeps the class table, and
  looks up selectors. So a program counter is an index into `vm.code`, which is the heap only for SCI0/SCI01.
- **Kernel functions** are in `kernel/*.js`, one object of functions per file, keyed by ScummVM's kernel name and
  merged in `modules.js`: `Name(s, args)` gets the engine state and the arguments as numbers; return a number for
  the accumulator or `undefined` to leave it. One that calls script code or lets time pass is a generator
  (`yield s.invoke(obj, selector, args)`, `yield s.delay(ms)`); one that must wait without holding state returns
  `s.vm.retry({ until })` and is called again. Never busy-wait.
- `gfx/`, `sound/`, `parser/`, `pathing/`, `message.js` and most kernel files are ports of ScummVM's SCI engine,
  kept function for function with ScummVM's names so they can be read side by side with the C++ (the ScummVM file is
  named in each header). Fix behaviour by comparing with that source and with Sierra's own (see README), not by
  special-casing a game; game-specific cases are keyed on `s.gameId` and say why.
- Every stateful class has `saveState()` / `loadState()` returning plain data (typed arrays allowed): a save state
  is the heap plus those. Anything new that affects how the game runs must be in one, or a restored game diverges
  (`test/engine-core.test.js` checks that a restored run repeats instruction for instruction).
- Resources are read through `s.resMan` (`resources.js`) every time they are used, never cached across calls
  without subscribing to `resMan.onChange`: that is what makes edits show in a running game (`live.js` rebuilds
  the background).
- `debugger.js` turns a paused engine into plain data (stack, listing, variables, objects) for the UI and the CLI.
- Tests: `test/engine-*.test.js`. They boot the template games headless; a script compiled in the test checks
  the VM. `SCI_TEST_GAMES` adds a boot test per real game.

## CLI (`cli/`) and converters (`src/lib/convert/`)

- `node cli/sci.js <command>` (also `npm run sci -- …` and the `sci-companion` bin). Every function of the app is
  meant to be usable headless. Game folder: `--game DIR` / `-g`, else `$SCI_GAME`, else cwd.
- Commands register with `defineCommand()` (`cli/registry.js` documents the spec) in one module per group under
  `cli/commands/`. `game: 'read' | 'write' | 'none'`: for `write`, main.js saves the game's pending changes after
  `run()` (atomic writes, `--dry-run`, `--backup`). Never write game files yourself; mutate the `Game`.
- `run(ctx)` returns `{ data, text?, ok? }`: `data` must be JSON-serializable (it is the `--json` output), `text` the
  human rendering. `ok: false` → exit code 1. Throw `CliError` / `UsageError` (`cli/errors.js`) with actionable
  messages; usage errors exit 2. Progress goes to `ctx.log()` (stderr). Never print to stdout directly, except
  binary `--stdout` output.
- Resource selectors (`cli/selectors.js`): `view:0`, `view:0-10`, `view`, `view:*`, `script:Main`, `view.000`,
  `0.v56`, `all`.
- Format conversion lives in `src/lib/convert/` (pure, no node:fs, so the app can use it too): `registerExporter`,
  `registerImporter`, `registerModelCodec` (gives the generic `json` format). `extract` / `import` / `formats`
  are driven entirely by that registry; converter options declared there become command-line options.
- Images: `src/lib/image/png.js`, `tiff.js`, `gif.js` encode/decode without a canvas (indexed images keep
  palette indices: use them for lossless exports). Exported resource images carry a JSON description (placement,
  loop layout, hot spot…) in a PNG `sci-companion` text chunk / TIFF ImageDescription / GIF comment; the importers
  use it to put cels back exactly.
- Shared game-management logic (new game from template, blank resources, delete/duplicate/renumber rules, zip,
  audio clips) lives in `src/lib/project/`; script project helpers in `src/lib/script/project-tasks.js`. The app
  and the CLI both call these: don't re-implement them in either.
- Audio clip notation (CLI): `42` = sound effect 42; `110:2,1,0,1` = speech for message 110 (noun, verb, case,
  sequence); `@0320201.001` base-36 names also work.
- The Claude Code skill in `.claude/skills/sci-companion/` documents the CLI for agents. After changing commands,
  options or formats run `node scripts/gen-skill-reference.mjs` (test/skill-reference.test.js fails otherwise); it
  also regenerates `docs/cli/commands.mdx` and `formats.mdx`. Update SKILL.md's examples and the matching
  `docs/cli/` pages if a workflow changed.
- The skill in `.claude/skills/sci-ega-art/` makes and changes EGA pics for agents: scene scripts paint with
  `scripts/egakit.mjs`, which imports `src/lib/resources/pic.js`, `pic-render.js`, `core/game.js` and
  `image/png.js` directly and checks every pic it writes against `drawPic`. `test/skill-ega-art.test.js` fails
  if a change to those modules breaks it; its Sierra ranges (`scripts/reference.json`) are rebuilt with
  `scripts/build_reference.mjs GAMES_FOLDER`.
- CLI tests: `test/cli-*.test.js` with `tempGame()` / `runCli()` from `test/cli-helpers.js`. Never run a writing
  command against `vendor/` — always on a temp copy.
