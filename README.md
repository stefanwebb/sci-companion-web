<h1><img src="src/favicon.svg" alt="" width="40" height="40" align="top">&nbsp;SCI Companion for the web</h1>

SCI Companion for the web is an IDE for the adventure games made with Sierra's Creative Interpreter, **SCI0
through SCI1.1**: the engine behind King's Quest IV, Space Quest III, Quest for Glory and many others. It is a
browser reimplementation of Phil Fortier's [SCI Companion](https://scicompanion.com/)
([source](https://github.com/icefallgames/SCICompanion)) with editors for views, pics, scripts, text, sound,
fonts, cursors and palettes, a compiler and decompiler for SCI Script, and templates to start a game from.
Everything runs locally in the browser, and game files are never uploaded anywhere.

The original is a Windows desktop application; the web port puts the same tools on any computer with a browser
and nothing to install. It also adds what the desktop application does not have: a built-in interpreter that
runs the open game beside the editors, with save states and edits that show in the running game as you make
them; a debugger with breakpoints, stepping, the call stack, variables and objects; a command line that does
everything the app does, for scripts and AI agents; and Claude Code skills that use it, one to work on a game
through the command line and one to draw EGA backgrounds.

**Open the app and read the documentation at
[stefanwebb.github.io/sci-companion-web](https://stefanwebb.github.io/sci-companion-web/).** How to use the
editors, run and debug games, use the command line, run the project locally and work on its code are all there;
the pages' sources are in [`docs/`](docs/).

![The pic editor on the left, the same room running in the built-in interpreter on the right](docs/images/run-beside-editor.png)

## Screenshots

**Pics.** Backgrounds are lists of drawing commands. Scrub through them, edit any point, and switch between the
visual, priority and control screens.

![The pic editor showing a watermill background and its list of 4,063 drawing commands](docs/images/pic-editor.png)

**Debugger.** Stop the running game at a breakpoint on `Object::method`, a kernel function or a selector, then
step through it with the call stack, variables and objects beside the script's source.

![The script editor beside the game, paused at a breakpoint, with the call stack, disassembly and variables](docs/images/debugger.png)

**Views.** Loops and cels with pixel tools, mirrors, transforms and an animation preview.

![The view editor with the hero's walking loops, a zoomed cel and the EGA palette](docs/images/view-editor.png)

The screenshots show a game made from the SCI0 template, with a background drawn by the
[`sci-ega-art`](.claude/skills/sci-ega-art/SKILL.md) skill.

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
