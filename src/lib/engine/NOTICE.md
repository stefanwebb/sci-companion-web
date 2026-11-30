# Where the interpreter comes from

The files in this folder run Sierra SCI0 – SCI1.1 games.

- `gfx/`, `sound/`, `parser/`, `pathing/`, `message.js`, `features.js`, `detect.js` and the kernel modules
  `kernel/graphics-*.js`, `kernel/strings.js`, `kernel/math.js`, `kernel/movement.js`, `kernel/files.js`,
  `kernel/parser.js`, `kernel/pathing.js`, `kernel/sound.js` and parts of `kernel/misc.js` are JavaScript ports of
  the SCI engine of [ScummVM](https://www.scummvm.org/) (`engines/sci`), © the ScummVM team, licensed under the
  GNU General Public License version 3 or later. Each file names the ScummVM source it follows. The OPL2
  synthesizer in `sound/drivers/opl.js` is a port of the emulator ScummVM ships (`audio/softsynth/opl`), under
  the same licence.
- The virtual machine, the heap, script loading, the engine driver, save states, the debugger back end and live
  editing (`vm.js`, `heap.js`, `scripts.js`, `state.js`, `engine.js`, `snapshot-codec.js`, `debugger.js`,
  `live.js`, `resources.js`, `events.js`, `files.js`, `scripted-run.js`, `kernel/lists.js`,
  `kernel/savegame.js`) were written for this project. Unlike ScummVM they keep the memory model of Sierra's
  interpreter (one 64K heap, 16-bit pointers). Its behaviour was checked against ScummVM and against the source
  of Sierra's SCI1.1 interpreter (github.com/OmerMor/SCI16), which was read as a reference for what the original
  did; no code was taken from it.

The project as a whole is licensed under the GNU General Public License version 3 or later (see LICENSE at the
root), which is the licence of the ported parts.
