# SCI Companion for the web

A browser reimplementation of [SCI Companion](https://scicompanion.com/)
([source](https://github.com/icefallgames/SCICompanion)), the IDE for games built on Sierra's Creative
Interpreter, **SCI0 through SCI1.1**. Built with [Greenwood](https://greenwoodjs.dev/) and plain web standards:
custom elements, ES modules, Canvas, Web Audio, IndexedDB, the File System Access API and the CSS Custom
Highlight API. There are no frameworks and no runtime dependencies; the only dev dependency is Greenwood itself.

Everything runs locally in the browser. Game files are never uploaded anywhere.

**Use it:** [stefanwebb.github.io/sci-companion-web](https://stefanwebb.github.io/sci-companion-web/), published from
`main` by GitHub Actions. **Documentation:** the [Mintlify](https://mintlify.com/) site in [`docs/`](docs/)
(`cd docs && npx mint dev` to preview it).

## Running it

```sh
npm install
npm run dev      # http://localhost:1984 with live reload
npm run build    # static site in public/
npm run serve    # serve the production build on http://localhost:8080
BASE_PATH=/sci-companion-web npm run build   # a build served from a sub-path, as on GitHub Pages
npm test         # unit tests (node --test), no browser needed
```

Requires Node.js 22.18 or newer.

## Command line (headless)

Everything the app does is also available from the terminal, for scripting and for AI agents such as Claude Code:

```sh
node cli/sci.js help                                    # all commands (also: npm run sci -- help)
node cli/sci.js info -g ~/games/kq4                     # engine version, resource counts
node cli/sci.js extract view -o sprites -g ~/games/kq4  # every view as a lossless PNG sheet
node cli/sci.js extract pic:1 --format tiff --screen all -g ~/games/kq4
node cli/sci.js import hero.png --as view:12 -g mygame  # images, MIDI, WAV, text, JSON, patch files
node cli/sci.js compile -g mygame --json                # structured compile errors
node cli/sci.js decompile --all -g ~/games/kq4
node cli/sci.js new-game mygame --template sci11 --name "My Game"
node cli/sci.js run -g mygame --seconds 20 --screenshot room.png   # play it headless and look
```

77 commands cover inspecting games, extracting and importing every resource type (PNG / TIFF / GIF, MIDI, WAV,
text, TSV, JSON and SCI patch files), editing text, messages, vocabulary, sounds, palettes and pics, compiling,
decompiling and disassembling scripts, running a game with scripted input, and project management. `--json` gives one machine-readable result per
command, `--dry-run` previews changes and `--backup` keeps the originals. Exported images are palette-indexed and
carry their placement data, so they import back losslessly.

The repository includes a [Claude Code skill](.claude/skills/sci-companion/SKILL.md) that teaches Claude to use
the CLI: open the repository in Claude Code and ask for things like "extract all the sprites from this game".
Its command reference is generated from the CLI (`node scripts/gen-skill-reference.mjs`; a test keeps it in sync).

## What it does

| Area | Features |
| --- | --- |
| Games | Create from the SCI0 (EGA, parser) or SCI1.1 (VGA, point-and-click) template; open a game folder or zip (also by drag and drop); automatic engine detection; games are kept in IndexedDB; write back to the folder (Chromium) or export a zip |
| Explorer | Every resource by type with thumbnails; create, import/export patch files, rename, renumber, duplicate, delete; find in files; compact resource packages |
| Views | Loops and cels, pixel tools, mirrors, placement, transforms, animation preview, image / sprite-sheet import with palette matching, quantization and dithering, PNG and GIF export |
| Pics | Command-list editing with instant scrubbing, visual / priority / control screens, line, pen, fill and ellipse tools, point editing, EGA dither palettes, VGA background import, priority bands, fake ego, SCI1.1 polygons |
| Scripts | Syntax-highlighted source editor, compiler for SCI Script (Sierra and SCI Studio syntax), disassembler, decompiler |
| Text | Text resources, SCI1.1 messages with noun / case / verb / talker headers, parser vocabulary |
| Sound | Piano-roll view, per-device channels, cues and loop points, built-in synthesizer or Web MIDI output, MIDI import/export, digital audio clips (WAV import/export) |
| Running games | A built-in interpreter for SCI0 to SCI1.1 (EGA and VGA, parser and point-and-click, AdLib / PCjr / PC speaker music, digital sound): run the open game beside the editors, save states, the game's own save and restore, a debugger (breakpoints, stepping, call stack, variables, objects), and edits to pictures, views, text and the rest showing in the running game as you make them. Headless from the command line with scripted input and screenshots |
| Other | Fonts (incl. generating one from a system font), cursors, palettes, selector / kernel / class tables, hex view for everything else |

Not included: lip-sync generation and SCI2 (32-bit) games.

## Project layout

```
src/
  pages/, layouts/      Greenwood pages (the app, the help page) and the shared HTML shell
  components/           custom elements: shell, explorer, shared widgets, one editor per resource type
  app/                  browser glue: workspace state, IndexedDB store, file access, dialogs, registrations
  lib/                  pure logic with no DOM, usable from Node (also: convert/ formats, image/ PNG+TIFF+GIF, project/)
    core/               byte streams, engine version model + detection, resource maps/packages, codecs, zip
    resources/          one codec per resource format (view, pic, font, cursor, palette, text, message, …)
    script/             parser, compiler, compiled-script reader, disassembler, decompiler, .sco files
    audio/              MIDI and WAV files, synthesizer, sound player
  styles/               global CSS (design tokens, controls, per-editor sheets)
  assets/templates/     generated packs (zips as base64 JSON) of the template games, samples and headers
vendor/scicompanion/    files copied from the original distribution (see below)
test/                   node:test suites
cli/                    the command-line interface (sci.js, one module per command group in commands/)
docs/                   the documentation site (Mintlify: docs.json and one .mdx per page)
.github/workflows/      ci.yml: tests on every push; release.yml: a version tag makes a GitHub release;
                        pages.yml: then builds that release and publishes it on GitHub Pages
.claude/skills/         Claude Code skills: sci-companion (the CLI), and patch / release / major-release
CHANGELOG.md, RELEASE.md  what changed in each version; the notes of the latest release
scripts/                build-templates.mjs (repacks vendor/), gen-skill-reference.mjs
```

`CLAUDE.md` documents the code conventions in more detail.

### Testing against real games

The unit tests run on the two template games in `vendor/`. Many suites have extra, opt-in checks that run over
any SCI games you have:

```sh
SCI_TEST_GAMES=/path/to/folder-of-game-folders npm test
```

## Licence and credits

This project is free software under the GNU General Public License, version 3 or (at your option) any later
version (GPL-3.0-or-later); the text is in [LICENSE](LICENSE).

It is built on two GPL programs. SCI Companion is © Philip Fortier and contributors, licensed under the GPL
version 2 or later; this project ports its algorithms and file-format knowledge to JavaScript (the decompression
code descends, via SCI Companion, from FreeSCI and ScummVM). The interpreter that runs games (`src/lib/engine/`)
is for the most part a JavaScript port of the SCI engine of [ScummVM](https://www.scummvm.org/), © the ScummVM
team, licensed under the GPL version 3 or later; `src/lib/engine/NOTICE.md` lists which files. The source of
Sierra's own SCI1.1 interpreter was read as a reference for the original's behaviour; none of it is included.

`vendor/scicompanion/` contains files from the SCI Companion distribution: the template games (originally by
Brian Provinciano and Phil Fortier), sample resources and compiler header files. The template game folders
include Sierra's interpreter and driver binaries exactly as SCI Companion ships them; check that you are
comfortable redistributing those before publishing a build of this site.
