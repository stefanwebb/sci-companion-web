# Starting from a concept image, or from an existing pic

SKILL.md covers a scene from a description. This file covers the other two starting points.

## Contents

1. From a concept image
2. From an existing pic
3. Recipes for common changes

## 1. From a concept image

The image can be anything: a painting, a photograph, a sketch, an AI picture "in EGA style". None of them is a
Sierra background yet: wrong size, colours between the sixteen, soft edges, dither that is not a checkerboard, no
priority or control. The job is to **redraw** it as one, keeping what the concept is about: its layout, its
palette, its mood and its main things.

```js
const here = (name) => new URL(name, import.meta.url).pathname;                 // a file beside this script
const p = await Pic.fromImage(here('./concept.jpg'), { paint: false });         // blank canvas; the image is the reference
// ... draw the scene ...
await p.save('out/scene', { number: 5 });    // also writes -reference.png and -compare.png, and compares with the image
```

**Redraw or paint over?** The default route is to draw every layer yourself with the image as the reference
(`paint: false`), exactly as for a scene from a description, but with the layout, palette and mood read off the
concept instead of invented. That is what gives crisp shapes and linework. The other route, leaving out
`paint: false`, converts the image to units and makes that mosaic the first layer for you to paint over. It
suits a concept that is flat-coloured and simple (a diagram, a cartoon, a map), or foliage and rubble you want
as texture behind hand-drawn things. For a detailed or dark concept, or one that is already dithered pixel art
(its dither turns to mush when resampled), the mosaic is no help: both test scenes that tried it threw it away.

**Step 1: look, and measure.** Read the concept image itself. Run the script with nothing drawn and read
`out/scene-reference.png`: the concept at the picture's size and shape, cropped as the pic will be, with the
same rulers as `-crt.png`. Trace from this: every coordinate you read off it is a picture coordinate.
`node scripts/zoom.mjs --reference concept.jpg --region X0,Y0,X1,Y1` enlarges part of it. Decide what the
picture is: its three or four depth layers, where the horizon and vanishing point are (the concept's own camera
wins over the usual column 160 and upper-third horizon), what frames it, where the player would walk, which
things matter. An image of another shape is cropped evenly to the picture's (`fit: 'cover'`); `fit: 'contain'`
adds black bars instead.

**Step 2: choose units from the concept, not by eye.** For each main surface ask
`p.referenceUnits(x0, y0, x1, y1)` for a rectangle inside it; it names the nearest units to that region's
colour. Judged by eye, units come out a step too light and too saturated almost every time, because concept art
is darker and duller than the sixteen colours look. Two cautions: for very dark areas it tends to answer
black/darkGrey whatever the hue, so take the lightness from it and the hue from your eye (a navy wall is
black/blue, a dark red one black/red); and for glowing things (lava, fire, a sunset) follow the material table
in style.md rather than the nearest match, which gives gold or pink.

**Step 3: draw it, back to front** (SKILL.md step 3). What a redraw must add that no image has:

1. **Crisp main shapes**: each important thing outlined from coordinates read off the reference, in one or two
   units, with a shaded side, a light and an outline. Fewer, clearer things than the concept: where it has
   twelve stalagmites, draw seven.
2. **Linework**: contours between the big layers, bark, cracks, plank joints, ripples, window frames.
3. **The value structure, pushed**: dark frame at the edges, lit middle, dim distance. Concept art is usually
   softer than EGA; push the darks to black and black pairs.
4. **Walkable ground that is plain and wide enough** (30 columns at least): a concept is a picture, not a room.
5. **Priority and control.**

**Step 4: compare, look, repeat.** After each run read `-compare.png` (the reference beside the picture as seen
from a distance) and `-crt.png`. `save` prints whether the picture is lighter or darker than the reference
overall and which three of nine regions are furthest from it: act on those. The distance itself measures colour
place by place, so a blobby mosaic scores 0.05–0.08 and a faithful, crisp redraw 0.10–0.18; it is only good for
telling whether your last change moved towards the concept. Say in your report where you departed from the
concept and why.

**If you do paint over the conversion**, tune it briefly first (two or three tries): dark areas came out grey →
`chroma: 3`; garish → `chroma: 1.2`; too many units → `maxUnits: 14` or `pairs: [...]`; speckled → `smooth: 2,
minRegion: 15`; a flat style → `pairs: 'solid'`. `p.flood(x, y, unit)` repaints one connected area of it flat.

## 2. From an existing pic

```js
const p = Pic.fromGame('/path/to/game', 24);      // or Pic.fromFile('pic.024')
// ... paint the changes ...
await p.save('out/pic24', {});                    // keeps the pic's own commands and appends yours
```

**Step 1: look inside it.**

```sh
node scripts/inspect.mjs --game /path/to/game --pic 24 --out out/inspect
```

prints the pic's units, its priorities and control colours (with the rows they cover), how many palette entries
are free and, when it can tell, how tall the game's hero is, and writes `pic24-crt.png` (ruled),
`pic24-screens.png` (visual, priority, control) and `pic24-stages.png` (the picture after 15, 30, 45, 60, 80 and
100% of its commands). Read the first two before changing anything, and the third for a pic an artist drew: the
modification has to match the original's manner (its units, how it outlines, how it shades) or it will look
pasted on.

- `--at X,Y` says what is at a pixel: unit, priority, control, and which commands drew them.
- `--region X0,Y0,X1,Y1` writes enlarged crops of all three screens for the part you will change.
- `--dump X0,Y0,X1,Y1 --screen control` prints a screen as text, a character a pixel: the way to read the exact
  edge of a bank, a path or a blocked patch (`--screen priority`, `--screen visual` likewise).
- `--range A-B` shows what a range of commands draws (`pic24-range.png`); `--commands` lists the strokes.
- `--overlay N` draws another pic of the game over this one first (some games draw a night version that way).

**Step 1b: keep the original, and read the room.** Two things before painting:

- **Save the pic as it is**, so the script can be run again after the game has been updated:
  `node cli/sci.js extract pic:24 --format patch -o original -g GAME` writes `original/pic.024`. Open *that*
  with `Pic.fromFile('original/pic.024')` rather than the game's pic; otherwise a second run patches the
  already patched pic.
- **Read the room's script for what the picture must work with.** In a game with source, open `src/rmNNN.sc`
  (or the script named for the room); in an original Sierra game, `node cli/sci.js decompile NN --stdout -g GAME`
  prints it. **Always pass `--stdout`**: without it `decompile` writes a `src/` folder into the game. Look for:
  where the hero starts and enters (`posn:`), so a blocked patch does not land on him; what the control colours
  mean (`onControl`), often in a region script shared by several rooms; props the script draws over the pic
  (`setPri:`, views placed at fixed points), which may cross your addition; an overlay pic or a `horizon`.

**Step 2: paint the change in the original's manner.** Use the units the pic already uses (`p.unitsUsed()`,
`p.unitAt(x, y)`) unless the change is about colour. Outline as it outlines. Size new things against the game's
hero at his full height. Give them the priority of the row they stand on and a control patch if the player
should not walk through them, and keep the original's control conventions. SKILL.md's brief, camera and layer
plan are for new scenes; for a change you need only its steps 4 to 6.

**Step 3: save and check.** `save` reports the pic's size as opened and now, how many commands were kept and
added, and the box each screen changed in: make sure nothing changed outside the part you meant. Its flags are
only those your change moved outside Sierra's range. Then look at `-crt.png` and `-screens.png`, and at the
changed area with `zoom.mjs`. Then test it running:

- `node scripts/ingame.mjs out/pic.024 --ego X,Y ...` shows the pic with the template game's hero (44 rows
  tall; the user's hero may differ) standing or walking at the points you name.
- For the user's own game, with its hero and its room script, work on a **copy**: `cp -R GAME COPY`,
  `node cli/sci.js import out/pic.024 --replace -g COPY`, then `node cli/sci.js run -g COPY ...` with the
  actions that reach the room, taking screenshots with `shot`. A game made from the template reaches room 1
  with `--seconds 20 --do "3 key Enter" --do "+2 key Enter" --do "+2 key Enter" --do "+3 shot room.png"`,
  and arrow keys walk the hero (`--do "+1 key ArrowLeft"`). Many Sierra games have a debug teleport, found in
  script 0. Delete the copy afterwards.

**Patch or retrace.** The default (`patch`) keeps every original command and appends lines that paint your
changes over the picture, so the original artist's work is intact and the change is easy to see in the pic
editor. `save(prefix, { mode: 'retrace' })` writes the whole picture afresh, which replaces the original command
list. Keep the patch unless it takes the pic over 20 KB or the user asks for a clean rewrite.

**Never write into the user's game unasked.** `save` writes a patch file to your output folder. Importing it into
the game changes the game's files: do it when the user asked for the game to be changed, with `--backup` (the
command `save` prints has it), and say where the backup is.

**Editing commands directly.** To remove something cleanly rather than paint over it, find its commands with
`--at` and `--range`, then delete them before painting:

```js
p.editCommands((c) => [...c.slice(0, 400), ...c.slice(444)]);   // drop commands 400-443
```

Then look: an outline that held a fill in is gone too, so the fill may now flood its neighbours. If it does, put
the commands back and paint over the thing instead (`erase`, or a polygon in the background's unit). This only
works on a pic an artist drew object by object; a pic written by this kit is ordered linework first, then areas
by size, so a thing is not one range of commands there. Paint over it.

## 3. Recipes for common changes

| Change | How |
| --- | --- |
| Add an object | paint it where it goes, sized against the game's hero; shadow patch first, then the body, shade, light, outline; `pri: { base: row }` on every part, `p.block(footprint)` under it. Check the hero's start point is not under the patch |
| Add something the player walks on (bridge, jetty, steps) | style.md section 7, "Things the player walks on": deck priority 0 or 1 and control 0 over what was there, far posts and rail in the band of the far edge, near ones a band lower |
| Remove a small object | where one unit surrounds it, `p.erase(outline)` grows that unit over it and clears its priority and control. Where it sits across streaks of several units, paint the ground yourself (a polygon in the base unit, then streaks and strokes like those around it) and clear the screens with `p.priority(outline, 0)` and `p.control(outline, 0)` |
| Remove a large object | paint the background that would be behind it, by hand, continuing the layers on either side |
| Move an object | `p.copy(outline, dx, dy, { move: true })`; moving it up or down the screen changes the row it stands on, so repaint its priority with `p.priority(outline, { base: newRow })` and, strictly, its size |
| Recolour (dusk, night, autumn, snow) | `p.recolour({ lightBlue: 'blue', green: 'black/green', 'green/lightGreen': 'green', ... })` for the whole picture, or `{ within: outline }` for part. Night: sky to black or black/blue, every lit unit a step darker, distance to blue, a few windows or a lantern left in their day colours, stars with `speckle` |
| Change the weather or season | recolour, then add the marks: snow as white patches on tops with `spray`, rain as a sparse `hatch` of dashes, leaves in drifts |
| Open or close a door, light a window | repaint that shape; for a door that the game opens, the open and closed states are usually a view (a sprite), not the pic |
| Make room for the player | repaint the floor plain, then fix control (`p.control(area, 0)`) |
| Fix walkability or layering only | `p.control`, `p.controlLine`, `p.priority` leave the picture untouched |
