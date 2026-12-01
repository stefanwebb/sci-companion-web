<h1><img src="src/favicon.svg" alt="" width="40" height="40" align="top">&nbsp;SCI Companion for the web</h1>

An IDE for Sierra's SCI0 to SCI1.1 adventure games that runs in your browser.

<p>
  <a href="https://stefanwebb.github.io/sci-companion-web/"><img src="https://img.shields.io/badge/Open_SCI_Companion-0000AA?style=for-the-badge" alt="Open SCI Companion" height="36"></a>
  &nbsp;
  <a href="https://sci-companion.mintlify.site/"><img src="https://img.shields.io/badge/Docs-5555FF?style=for-the-badge" alt="Docs" height="36"></a>
</p>

## Highlights

- **Play the game you are editing, with a full debugger.** The open game runs beside the editors, and edits show
  in it as you make them. Pause at breakpoints, step through scripts, and inspect the call stack, variables and
  objects.
- **Readable scripts for Sierra's own games.** Instead of raw decompiler output, get annotated source with real
  names and comments: the app finds the matching release among more than 300 in
  [sluicebox/sci-scripts](https://github.com/sluicebox/sci-scripts), checks each script against the compiled one,
  and installs those that agree.
- **Runs anywhere there is a modern web browser.** Windows, macOS, Linux or a Chromebook, with nothing to
  install. Game files stay on your computer.
- **A CLI tool for Claude Code and other agents.** Every function of the app works from the terminal, with
  JSON output, and a Claude Code skill teaches agents to use it.
- **An agent skill that draws SCI vector backgrounds.** It paints new EGA pics, with their priority and control
  screens, in a style measured from more than 900 backgrounds of 11 Sierra games.

## About

SCI Companion for the web is a browser reimplementation of Phil Fortier's
[SCI Companion](https://scicompanion.com/) ([source](https://github.com/icefallgames/SCICompanion)), the IDE for
games built on Sierra's Creative Interpreter: the engine behind King's Quest IV, Space Quest III, Quest for Glory
and many others. It has editors for views, pics, scripts, text, sound, fonts, cursors and palettes, a compiler and
decompiler for SCI Script, and templates to start a game from.

The original is a Windows desktop application. The web port brings the same tools to any computer with a browser
and adds what the desktop application lacks: the built-in interpreter and debugger, the command line and the
agent skills above. How to use all of it, and how to run and work on the project itself, is in the
[documentation](https://sci-companion.mintlify.site/), whose sources are in [`docs/`](docs/).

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

## Vibe coding

Every background below was drawn by Claude Code with the [`sci-ega-art`](.claude/skills/sci-ega-art/SKILL.md)
skill from a request in plain words. Each is a real SCI0 pic, with priority and control screens, that loads and
plays in the template game; the captions are the requests, shortened.

<table>
  <tr>
    <td width="50%"><img src="docs/images/ega/watermill.png" alt="A stone watermill with a red roof, a wooden wheel fed by a flume, a pond and a willow"></td>
    <td width="50%"><img src="docs/images/ega/fishing-village.png" alt="Thatched cottages, a jetty and boats on a beach at sunset"></td>
  </tr>
  <tr>
    <td>"A watermill by its pond, in the flat style of King's Quest IV."</td>
    <td>"A fishing village by the sea at sunset: a jetty, a couple of cottages, a boat or two. The player can walk out onto the jetty."</td>
  </tr>
  <tr>
    <td><img src="docs/images/ega/graveyard.png" alt="A ruined chapel, gravestones, an iron gate and a dead tree under a full moon"></td>
    <td><img src="docs/images/ega/corridor.png" alt="A deep starship corridor in magenta and blue on black"></td>
  </tr>
  <tr>
    <td>"An old graveyard by moonlight beside a ruined chapel, painterly like Hero's Quest."</td>
    <td>"A spaceship corridor in deep one-point perspective, neon magenta and blue on black. The player can go through the first door on the left."</td>
  </tr>
  <tr>
    <td><img src="docs/images/ega/well-before.png" alt="A forest glade with a path, a stream and rocks"></td>
    <td><img src="docs/images/ega/well-after.png" alt="The same glade with a stone well added beside the path"></td>
  </tr>
  <tr>
    <td colspan="2">Changing an existing pic: "Add an old stone well with a little wooden roof to the left of the path. The player shouldn't be able to walk through it, but should be able to walk behind it." Before and after; the original drawing commands are kept and the well is added to them.</td>
  </tr>
  <tr>
    <td><img src="docs/images/ega/lava-cavern.png" alt="A lava cavern with a winding stone path to a dark tunnel"></td>
    <td>From a concept image: "Make this concept art for a lava cavern into an EGA pic. The winding stone path is where the player walks."</td>
  </tr>
</table>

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
