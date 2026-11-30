---
name: sci-companion
description: Operate SCI Companion headlessly through this repo's CLI (node cli/sci.js) to inspect, extract, convert, edit and build Sierra SCI0–SCI1.1 adventure games (King's Quest, Space Quest, Leisure Suit Larry, Police Quest, Quest for Glory, Laura Bow, fan games made with SCI Studio or SCI Companion). Use it for any task on an SCI game folder (resource.map + resource.000/001) or SCI resource files (view.000, pic.001, 0.v56, 100.p56, .sco/.sc/.sh sources) — listing resources, exporting sprites/backgrounds as PNG/TIFF/GIF, music as MIDI, speech/sfx as WAV, text/messages/vocabulary as text or JSON, importing replacements, editing strings, messages and parser words, compiling, decompiling or disassembling scripts, creating new games/rooms, or validating a game — even if the user never mentions the CLI.
---

# Operating SCI Companion from the terminal

This repository is a web reimplementation of SCI Companion, and `cli/sci.js` exposes every function of the app as
commands. Prefer it over writing your own parsers for SCI formats: it handles every engine variant
(SCI0, SCI01, SCI1, SCI1.1), the compression schemes, and writes games back safely.

Run it from the repository root (Node 22.18+, no install step):

```sh
node cli/sci.js <command> [arguments] [options]      # or: npm run sci -- <command> …
```

From another directory use the absolute path to `cli/sci.js`. `node cli/sci.js help` lists all commands,
`help <command>` gives exact options and examples (`help message` lists a group's sub-commands; `help message set`
shows one). Treat that help as authoritative rather than guessing flags.

## Ground rules

- **Point at the game folder** with `-g DIR` (the folder that holds `resource.map`), or set `SCI_GAME=DIR` once
  for a series of commands. Without either, the current directory is used.
- **Use `--json` whenever you will read the result.** stdout is then exactly one JSON document:
  `{"ok": true, "command": …, "data": …}` or `{"ok": false, "command": …, "error": {"code", "message"}}`.
  Commands that change the game also report `"changes": {"written": [...], "deleted": [...]}` (game files).
  `data` is command-specific: e.g. `extract` gives `data.files[] = {resource, format, path}` and `data.failed[]`;
  `compile` gives `data.errors[] = {file, line, col, message, severity}`. Look at one result before scripting
  against it. Exit codes: 0 ok, 1 failure (incl. compile errors and refused edits), 2 usage error. Progress and
  warnings go to stderr; add `-q` to silence them.
- **Original Sierra games have no names, no `game.ini` and no source** — resources are just numbers. To tell views
  apart (characters vs. props vs. portraits), render previews you can look at:
  `extract view --format png --scale 3 --no-transparent -o /tmp/preview`.
- **Commands that change a game modify the user's files in place.** That is what the user wants when they ask for a
  change, but be deliberate about it:
  - For anything non-trivial, preview first with `--dry-run` (it reports the files that would change) or add
    `--backup` (originals copied to `<game>/.sci-backup/<time>/`). If the game folder is a git repo, that is a
    fine safety net too; check with `git -C DIR status`.
  - Existing resources are only overwritten when you pass `--replace` (import) or use an explicit edit command,
    so a failed import never clobbers anything by accident.
  - Never write into `vendor/scicompanion/` (the bundled templates) — copy a template with `new-game` instead.
- **Run `validate` after a batch of edits** (`node cli/sci.js validate -g DIR`); it decodes every resource and
  reports damage.

## Core concepts

**Resource selectors** name what to act on: `view:0`, `view:0-99`, `view` or `view:*` (all views),
`script:Main` (by the name in game.ini), `view.000` / `0.v56` (patch-file names), `all`. Several can be given.
Types: view pic script text sound memory vocab font cursor patch bitmap palette cda audio sync message map heap.

**Formats.** `extract` and `import` convert through a registry of formats per type; `formats [TYPE]` shows them
with their options. The useful ones:

| Type | Export (default first) | Import |
| --- | --- | --- |
| view | png, tiff, gif, json, patch, raw | png, tiff, gif, json, patch |
| pic | png, tiff, commands (text), json | png, tiff, json, patch |
| font / cursor / palette | png (+ pal, gpl for palettes), json | same |
| sound | mid, wav (embedded sample), json | mid, json |
| text | txt, json | txt, json |
| message | tsv (SV.exe compatible), json | tsv, json |
| vocab | txt, json (parser vocab 000/900); 996/997/999 listings | txt, json |
| script | asm (disassembly), sc (decompiled), summary (JSON) | — (compile sources instead) |
| everything | patch (view.000-style file), raw | patch, raw |

Format options are plain options: `extract pic:100 --format tiff --screen all --aspect`.
Full tables: `references/formats.md`.

**Images are lossless.** Exported PNG/TIFF/GIF are palette-indexed and carry a JSON description (cel placement,
loop layout, hot spot…) in their metadata. Re-importing such a file restores the exact pixel indices with no
colour matching — so editing a sprite in an image editor and importing it back is safe as long as the editor
keeps the palette (indexed mode). Truecolour images are colour-matched or quantized instead (`--palette`,
`--dither`).

**JSON round trip** is the general way to make any structural edit that has no dedicated command:
`extract X --format json -o tmp` → edit the JSON → `import tmp/<file>.json --as X --replace`. Binary fields
appear as `{"$typed": "Uint8Array", "base64": …}`; leave those alone unless you mean to change them.

## Common tasks

Inspect:

```sh
node cli/sci.js info -g "$GAME"                    # name, engine version, counts, detected traits
node cli/sci.js list view pic -g "$GAME" --json    # resources with names, sizes, compression, file
node cli/sci.js view info view:0 -g "$GAME"        # also: pic info / pic commands / font info / sound info …
```

Extract and convert (to an output folder you choose with `-o`):

```sh
node cli/sci.js extract all --format patch -o patches -g "$GAME"           # everything as patch files
node cli/sci.js extract view -o sprites -g "$GAME"                          # every view as a PNG sheet
node cli/sci.js extract view:0 --layout cels -o cels -g "$GAME"            # one PNG per cel
node cli/sci.js extract pic:100 --format tiff --screen all -o pics -g "$GAME"  # visual/priority/control
node cli/sci.js extract sound -o music -g "$GAME"                           # MIDI (choose --device gm|mt32|adlib…)
node cli/sci.js audio extract -o wav -g "$GAME"                             # SCI1.1 speech and sound effects
node cli/sci.js extract text:10 --format txt --stdout -g "$GAME"            # one file straight to stdout
```

`--stdout` needs exactly one output file; with `--json` the content is embedded (text, or base64 for binary).

Import / replace:

```sh
node cli/sci.js import view.012 -g "$GAME"                                   # patch file: number from its name
node cli/sci.js import hero.png --as view:20 --name Hero -g "$GAME"         # new view from an image
node cli/sci.js import cels/* --together --as view:0 --replace -g "$GAME"  # put edited cels back
node cli/sci.js import room.png --as pic:5 --replace -g "$GAME"             # VGA background / EGA vectors
node cli/sci.js import theme.mid --as sound:10 --replace -g "$GAME"
```

Text, messages and vocabulary have targeted edit commands (no JSON needed). What the player reads is in text and
message resources, not in files, so locate it with `find "…" --resources` (plain `find` searches source files only):

```sh
node cli/sci.js find "credits" --resources -g "$GAME"            # which text/message holds a phrase
node cli/sci.js text show text:10 -g "$GAME"                     # strings with their indices
node cli/sci.js text set text:10 2 "You see a tree." -g "$GAME"
node cli/sci.js message list message:110 -g "$GAME"               # entries with noun/verb/case/talker names
node cli/sci.js message define message:110 --noun TREE -g "$GAME" # names must exist before they're used
node cli/sci.js message add message:110 --noun TREE --verb LOOK --text "A tall oak." -g "$GAME"
node cli/sci.js vocab lookup tree -g "$GAME"                      # check before adding: words are unique
node cli/sci.js vocab add gizmo widget --class Noun -g "$GAME"
node cli/sci.js said check "look/tree" -g "$GAME"
```

Messages exist only in SCI1.1 games; the parser vocabulary (`vocab`, `said`) only matters for SCI0/SCI01 games
with a text parser. `message define` adds noun/case names to `msg/N.shm` (and verbs/talkers to `Verbs.sh` /
`Talkers.sh`), the headers scripts include. Edit commands report refusals (an unknown noun, a word that already
exists) with exit code 1 and change nothing. `--text` values interpret `\n`, `\r` and `\t` escapes (add `--raw`
to store backslashes literally); listings show strings in the same escaped form.

A new message only appears in game once a script uses its noun. In an SCI1.1 room that means a `Feature` in the
room's script, e.g. for noun `N_FOUNTAIN` in `src/rm110.sc` (add `(use Feature)` at the top if it isn't there):

```lisp
(instance fountain of Feature
	(properties
		noun N_FOUNTAIN
		x 230 y 120                ; the point the player walks to / faces
		nsLeft 200 nsTop 80 nsRight 260 nsBottom 120   ; clickable rectangle
	)
)
```

…and `(fountain init:)` in the room's `init` method, then `compile` the file. In SCI0 parser games the
equivalent is a `(Said 'look/fountain')` test in the room's `handleEvent`, which needs the word in the vocabulary
(`vocab lookup fountain`, `vocab add …`).

Scripts:

```sh
node cli/sci.js disasm 0 -g "$GAME"                     # disassembly of script 0
node cli/sci.js decompile --all -g "$GAME"              # write src/*.sc + .sco for scripts without source
node cli/sci.js compile -g "$GAME" --json               # compile everything; errors as {file,line,col,message}
node cli/sci.js compile src/rm001.sc -g "$GAME"         # one script
node cli/sci.js new-script --kind room --number 2 --name Garden --picture 2 -g "$GAME"
node cli/sci.js find gEgo --whole-word -g "$GAME"
```

A typical script edit: find the source (`find`, `outline`), edit the `.sc` file with your normal file tools, then
`compile` that file and fix any reported errors until it exits 0. A failed compile changes nothing in the game.
Games created from the templates use SCI Script (Sierra) syntax; original Studio-syntax projects can be converted
with `convert-syntax`.

Reading the scripts of an original Sierra game (no `src/`): before decompiling, look for annotated sources of that
exact release in github.com/sluicebox/sci-scripts. They have real names (`gEgo`, `HandsOff`) where `decompile`
invents `global0`, `proc0_8`:

```sh
node cli/sci.js sources find -g "$GAME"                 # candidates, each verified against the compiled scripts
node cli/sci.js sources install -g "$GAME"              # download the best match into src/ (or name a FOLDER)
node cli/sci.js sources status -g "$GAME"               # what is installed, and which scripts did not match
node cli/sci.js sources remove -g "$GAME"               # undo it
```

`sources find` downloads from GitHub (tell the user) and prints a verdict per folder: `exact` (every script agrees),
`close` (another release or a patched game: the scripts that differ are listed and get no source unless `--all`),
`none`. Installing writes `src/*.sc`, script names in `game.ini` and `src/readable-sources.json`; it never changes
or compiles the game's scripts. These sources are a reference to read and search (`find`, `outline`), not a project
to `compile`. Offline, pass `--from DIR` with a local clone of the repository.

Running a game (no window: the built-in interpreter plays it for a stretch of game time and reports the result).
Use it to check that a change works, to see what a room looks like in the game, or to find where a script fails:

```sh
node cli/sci.js run -g "$GAME" --seconds 20 --screenshot title.png --scale 2      # then look at the PNG
node cli/sci.js run -g "$GAME" -s 60 --do "12 key Enter" --do "+30 type look around" --do "+3 shot look.png" --out shots
node cli/sci.js run -g "$GAME" -s 30 --input walkthrough.txt --save-state end.state   # one action per line
node cli/sci.js run -g "$GAME" --state end.state -s 5 --break "Rm::init" --json    # stack, code and variables there
```

Actions are `T key NAME` (Enter, Escape, ArrowUp, F5, ctrl+s…), `T type TEXT` (adds Enter), `T text TEXT`,
`T click X Y [right|middle]` (game pixels, 320x200), `T move X Y`, `T shot FILE`, `T save FILE`, `T load FILE`,
`T quit`; `T` is game seconds, `+N` relative to the previous action. Runs are deterministic. You cannot see the
screen, so take screenshots (`shot`, `--screenshot`) and read them; games open with title screens and dialogs that
wait for Enter or a click, so look before sending more input. Exit code 1 = a script error stopped the game (the
message and call stack are in the output). The game folder is never written; `--saves DIR` keeps what the game saves.

Projects:

```sh
node cli/sci.js new-game ~/games/mygame --template sci0 --name "My Game"   # or --template sci11 (VGA)
node cli/sci.js name "Fountain Quest" -g "$GAME"      # the game's name (game.ini); ini get/set for other keys
node cli/sci.js rename view:20 Hero -g "$GAME"         # also: delete, renumber, duplicate, new TYPE
node cli/sci.js rebuild -g "$GAME"                     # compact the resource packages
node cli/sci.js zip mygame.zip -g "$GAME"
```

## Things that trip people up

- **Engine differences.** `info` shows the version (e.g. "SCI0 EGA", "SCI1.1 VGA"). EGA games have 16 fixed colours
  and vector pics; VGA games have palettes and bitmap backgrounds; digital audio (`audio …`) and messages exist
  only in SCI1.1. Commands refuse what doesn't apply, with a message saying why.
- **Renaming a game made from a template**: `name` changes game.ini, but the title the player sees is in the
  template's strings ("Your game name", "Template Game", "The Subtitle"): `find "Template Game" --resources`
  (usually message 0 in SCI1.1, text resources in SCI0) and update those too.
- **Blank priority/control screens are normal** for title and cutscene pics: only rooms the player walks in draw
  them. `pic info` shows the command counts per screen; a "missing Set Palette command" warning on original
  SCI0 pics is harmless.
- **MIDI device.** Sounds hold separate channel sets per sound device. The MIDI export picks General MIDI, else
  MT-32, else AdLib; SCI0 sounds have no GM part, so you get MT-32 program numbers (wrong instruments on a GM
  synth). `sound info` lists the devices; pass `--device gm|mt32|adlib|pcspeaker|tandy` and tell the user which
  one they got.
- **Original Sierra games** have no `game.ini` and no source. `sources install` fetches readable sources for most
  releases; `decompile` works for any. Decompiled source of a demo may not recompile when
  the demo lacks the selector-name vocabulary (you will see names like `sel_58`); that is a property of the
  data, not something to fix by editing the compiler.
- **Script numbers** live in the source (`(script# N)`); `renumber` / `duplicate` of a script resource doesn't edit
  the source, so update it if the source will be recompiled.
- **Audio clip notation** for `audio` commands: `42` (sound effect 42), `110:2,1,0,1` (speech for message 110,
  noun 2, verb 1, case 0, sequence 1), also `2,1,0,1@110` or Sierra's base-36 name `@0320201.001`.
- **Paths in output**: `extract` names files `<type>.<NNN>[.<part>].<ext>` (`view.000.png`, `pic.100.visual.tiff`),
  and `import` understands those names, so a folder of exports can be imported back without `--as`.

## Reference

- `references/commands.md` — every command with its options and examples (generated from `help --json`). It is
  long: search it for `### <command name>` rather than reading it whole, or just run `help <command>`.
- `--backup` writes the originals into the game folder itself (`.sci-backup/<time>/`); mention it to the user or
  remove it when it's no longer needed.
- `references/formats.md` — every export/import format per resource type, with options.
- `node cli/sci.js help --json` — the same catalog, machine-readable.
