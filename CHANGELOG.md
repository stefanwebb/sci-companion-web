# Changelog

## 0.2.0 — 2026-11-30

### New features

- **Claude Code skill for EGA art** (`.claude/skills/sci-ega-art`): Claude makes and changes SCI0 pics (visual, priority and control screens) in the style of Sierra's 1988–1990 games, from a description, a concept image, or an existing pic and an instruction. Every pic it writes is checked against the app's renderer and can be tested in the template game.

### Improvements

- The version number is shown beside the app's name in the top bar.

### Documentation

- A shorter README: highlights, links to the app and to the [documentation](https://sci-companion.mintlify.site/), screenshots of the pic editor, debugger and view editor, and a gallery of backgrounds drawn by Claude Code with the new skill.
- The Claude Code page of the documentation describes the EGA art skill.

## 0.1.0 — 2026-11-29

### New features

The first release of SCI Companion for the web: an IDE for Sierra SCI0 to SCI1.1 adventure games that runs in the browser, with a command line that does everything the app does.

- **Games**
  - Create a game from the SCI0 (EGA, parser) or SCI1.1 (VGA, point-and-click) template, or open a game folder or zip, also by drag and drop.
  - The engine version is detected automatically.
  - Games are kept in the browser; write them back to the folder (Chromium) or export a zip.
- **Resource editors**
  - Views: loops and cels, pixel tools, animation preview, image and sprite-sheet import.
  - Pics: command-list editing with scrubbing; visual, priority and control screens; polygons.
  - Text, messages and parser vocabulary; sounds as a piano roll with cues, plus digital audio clips.
  - Fonts, cursors and palettes; a hex view for everything else.
- **Scripts**
  - Source editor and compiler for SCI Script (Sierra and SCI Studio syntax), disassembler and decompiler.
  - Readable scripts for original Sierra games: finds the folder of [sluicebox/sci-scripts](https://github.com/sluicebox/sci-scripts) whose annotated sources match the open game, checks it against the compiled scripts, and installs the ones that agree.
- **Running games**
  - A built-in interpreter for SCI0, SCI01, SCI1 and SCI1.1 games: EGA and VGA, parser and mouse, with AdLib, PCjr/Tandy or PC speaker music and digital sound.
  - Run (F5) opens the game in a panel beside the editors.
  - Save states with thumbnails; the game's own Save and Restore also work and are kept between sessions.
  - Edits to pictures, views, fonts, text and other resources show in the running game as you make them.
- **Debugger**
  - Breakpoints by `Object::method`, kernel function, selector, or a click in the disassembly.
  - Step into, over and out; call stack; variables with names, editable while paused.
  - Object inspector, cast list and memory view.
- **Command line** (`node cli/sci.js`, 77 commands)
  - Inspect games; extract and import every resource type (PNG, TIFF, GIF, MIDI, WAV, text, TSV, JSON, patch files).
  - Edit text, messages, vocabulary, sounds, palettes and pics; compile, decompile and disassemble scripts; manage projects.
  - `run` plays a game headless with scripted input, screenshots, save states, sound recording and breakpoints.
  - `--json` on every command, `--dry-run` and `--backup` on those that write.
- **Claude Code skill** (`.claude/skills/sci-companion`) that teaches Claude to use the command line.

### Infrastructure / Documentation

- Licensed under the GNU General Public License, version 3 or later. The interpreter is for the most part a port of ScummVM's SCI engine; the rest ports SCI Companion.
- Documentation site (Mintlify) in `docs/`.
- The app is a static site, published on GitHub Pages at https://stefanwebb.github.io/sci-companion-web/ when a release is made.
- Release skills for Claude Code: `/patch`, `/release`, `/major-release`.

### Known limits

- The interpreter was tested on thirteen Sierra games (SCI0, SCI01, SCI1 EGA and SCI1.1) and the two template games. No SCI1 VGA game of the King's Quest V generation was available to test.
- The debugger steps by byte-code instruction. Source is shown per method, not per line.
- Script changes reach a running game when the script is next loaded, or after Restart.
- SCI2 (32-bit) games and lip-sync generation are not supported.
