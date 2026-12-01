# The kit: `scripts/egakit.mjs`

A scene is a small Node script (Node 22+, no packages) that paints on a `Pic` and saves it. Run it, look at the
pictures it writes, edit it, run it again.

```js
import { Pic, Stage, shapes, rng, bandOf } from '/ABSOLUTE/PATH/TO/.claude/skills/sci-ega-art/scripts/egakit.mjs';

const p = new Pic();
p.rect(0, 0, 319, 60, 'lightBlue');
p.poly(shapes.scallopBand(0, 319, 70, 100, { seed: 3 }), 'black/green', { outline: 'black' });
await p.save('out/meadow', { number: 5, style: 'flat' });
```

## Contents

1. The model
2. Colour units
3. Starting points
4. Painting the visual screen
5. Textures
6. Priority and control
7. Masks, copying, erasing, recolouring
8. Outlines: `shapes`
9. Depth: `Stage`
10. Saving, and what `save` prints
11. The command-line tools

## 1. The model

- **Picture space.** Every coordinate is `[column, row]` on the 320 x 190 picture: columns 0–319 left to right,
  rows 0–189 top to bottom. Fractions are rounded. Shapes may run off the picture; they are clipped.
- **Back to front.** Whatever you paint covers what is under it, like paint. Paint the sky, then the hills in
  front of it, then the trees in front of them. (The interpreter cannot do that with fills; the kit converts.
  See how-pics-are-drawn.md.)
- **Three screens.** `p.vis` (the picture), `p.pri` (priority) and `p.ctl` (control). Visual calls take
  `{ pri, ctl }` options that give the same pixels a priority and a control colour.
- **Seeds.** Everything random takes a `seed` and gives the same result each run. Change the seed for another
  variation of the same thing; never use `Math.random()`. For your own randomness, `const r = rng(7)` gives
  `r()` (0–1), `r.range(a, b)`, `r.int(a, b)` (inclusive) and `r.pick(list)`.
- **Pixels are 1.2 times as tall as wide.** A circle on the monitor is `ry = rx / 1.2`.

## 2. Colour units

A unit is what you draw with: an EGA colour or a 50% checkerboard of two.

- The sixteen colours: `black blue green cyan red magenta brown lightGrey darkGrey lightBlue lightGreen lightCyan
  lightRed lightMagenta yellow white`. (`brown` is the dark yellow; there is no orange: use `lightRed/yellow` or
  `brown/yellow`.) Names are case-insensitive; `grey` is `lightGrey`.
- A pair: `'green/lightGreen'`, `'black/blue'`. Order does not matter.
- `unit('green/lightGreen')` gives the byte the pic stores; `unitName(byte)` the name. `SIERRA_PAIRS` lists the
  forty pairs Sierra used most. A pic can hold 40 units; Sierra's use about 17.
- style.md section 3 says which units to use for grass, stone, wood, water, shade.

## 3. Starting points

| Call | Use |
| --- | --- |
| `new Pic()` | a blank picture (white) |
| `await Pic.fromImage(path, options)` | a concept image, converted to units as a first layer and kept as the reference to compare with. Options: `fit` (`'cover'` crops to the picture's shape, `'contain'`, `'stretch'`), `pairs` (`'sierra'`, `'solid'`, `'all'` or a list), `maxUnits` (20), `smooth` (1), `minRegion` (6), `saturation` (1.2), `chroma` (2), `paint: false` to keep the canvas blank and only attach the reference |
| `await p.attachReference(path)` | keep an image to compare with, without painting it |
| `Pic.fromGame(gameDir, number)` | open a pic of a game to modify it |
| `Pic.fromFile('pic.005')` | open a pic patch file to modify it |

PNG is read directly; other formats (JPEG, WebP ...) are converted with `sips`, ImageMagick or `ffmpeg` if the
machine has one. A relative path is relative to the folder you run from, not to the script: use
`new URL('./concept.jpg', import.meta.url).pathname` to open a file beside the script. See starting-points.md
for working from an image or an existing pic.

With a reference attached, `p.referenceUnits(x0, y0, x1, y1)` gives the units nearest to the mean colour of
that rectangle of it, nearest first: `[['black/brown', 0.11], ['red/darkGrey', 0.11], ...]`.

## 4. Painting the visual screen

All return the `Pic`, so calls can be chained.

| Call | What it paints |
| --- | --- |
| `p.poly(points, unit, { outline, pri, ctl })` | a filled outline. `outline: 'black'` (or any unit, or `true` for black) also draws its edge |
| `p.rect(x0, y0, x1, y1, unit, options)` | a filled rectangle, corners inclusive |
| `p.ellipse(cx, cy, rx, ry, unit, options)` | a filled ellipse (clean at any size; small polygons of `shapes.ellipse` points are not) |
| `p.line(points, unit, { close, pri, ctl })` | one-pixel lines through the points; `close` joins the end to the start |
| `p.outline(points, unit = 'black', { pri, ctl })` | the closed edge of a shape, as lines |
| `p.dots(points, unit, { pri, ctl })` | single pixels |
| `p.brush(x, y, unit, { size, texture, square })` | one pen mark: `size` 0–7 (a disc 2·size+1 rows tall), `texture: true` for a sprayed speckle (or a texture number 0–119), `square` for a square pen |
| `p.flood(x, y, unit)` | the paint bucket: gives the whole connected area of one unit under (x, y) another unit |
| `p.bands(x0, y0, x1, y1, units, { weights, amp, seed })` | level bands with ragged edges, top to bottom: a sunset sky, strata |
| `p.side(area, unit, { from, share, ragged })` | the part of a shape on one side (`from: 'right'`, `'left'`, `'top'`, `'bottom'`; `share` 0–1 of each row): its shaded or its lit side, following the shape |
| `p.rim(area, unit, { width, side })` | a band just inside the edge of an outline: a lit rim, shade gathered at a path's edges; `side` keeps only the edges facing one way |
| `p.edge(units, unit, { width, within })` | a band along the edge of whatever is now painted in those units, where it meets anything else: crust where lava meets its banks, foam along a shore. It follows the canvas, not an outline |
| `p.glitter(x, y0, y1, units, { width, seed })` | the sun's or moon's path on water: a column of short level dashes widening from row y0 (far) to y1 (near) |
| `p.mist(cx, cy, rx, ry, unit, { gaps, seed })` | a veil of level strokes on alternate rows inside an ellipse: mist, smoke, steam. Paint it last |

Things to know:

- **Outline last.** Paint a shape, paint its inside details (clipped with `within`), then call `p.outline(...)`:
  anything painted after an outline covers it. The `outline` option of `poly` is for shapes with no inside detail.
- **Linework in solid colours.** A line in a pair comes out dotted (and solid in one of its colours at 45
  degrees). A solid line in one of a pair's own colours half disappears over that pair: use a third colour.
- **A pair needs 3 pixels of room** in both directions to read as a colour.
- **A shadow patch under a thing swallows the outline of its foot** (black on black/green). Keep the patch to
  the shaded side and a little below, or accept that the foot merges with its shadow, as Sierra's do.
- **Two blobs with the same seed and different radii are concentric**: `blob(cx, cy, rx + 3, ry + 3, { seed })`
  in black, then `blob(cx, cy, rx, ry, { seed })` in the colour, gives an even dark ring.
- `side`, `rim` and every shape call take `{ pri, ctl }`, but once the body of a thing has its priority the
  shade and light painted over it need none.
- `p.unitAt(x, y)` names the unit at a pixel; `p.unitsUsed()` lists `[name, share]`; `p.areaAt(x, y)` gives the
  pixels of the connected area there.

## 5. Textures

These scatter many small marks over an `area` (an outline). They are what makes a picture look hand-drawn: Sierra's
pictures have twelve line segments for every fill, and three strokes in five are single short marks.

| Call | What it scatters |
| --- | --- |
| `p.streaks(area, units, { count, length, thick, seed, even })` | long thin ragged patches, thinner and closer towards the top of the area: ground, water, sand. `units` may be a list to alternate. Defaults: 14 streaks, `length: [25, 90]` columns, `thick: [2, 6]` rows. `even: true` spreads them evenly at one size: a pool, a wall, anything that does not recede |
| `p.strokes(area, unit, { count, size, kind, seed })` | short strokes: `kind: 'tuft'` (2–3 blades from one foot), `'dash'` (a short level line), `'tick'` (one leaning stroke: a crack, a reed), `'ripple'` (a level line with a kink) |
| `p.hatch(area, unit, { dx, dy, spacing, jitter, dash, seed })` | parallel lines clipped to the area, in direction (dx, dy): planks, bark, strata, rain. `dash: [on, off]` breaks them into strokes |
| `p.courses(area, unit, { height, length, vary, seed, open })` | masonry joints: level courses with staggered uprights, with gaps in them so the stones are not closed cells (`open: false` rules them through) |
| `p.spray(area, unit, { count, size, seed, solid })` | sprayed pen marks: leaves, blossom, moss, grit. `size` a number or `[min, max]` |
| `p.facets(area, units, { count, size, lean, seed })` | leaning four-sided patches in alternating units: the faces of a cliff, cave wall or boulder (level `streaks` on rock read as strata) |
| `p.speckle(area, unit, { count, seed })` | single pixels: stars, sparkle, far flowers |

Marks made by `strokes`, `spray` and `speckle` start inside the area but can reach a few pixels past its edge. To
keep them strictly inside, wrap the call: `p.within(area, () => p.spray(area, ...))`.

Texture a surface **before** painting the things that stand on it: grass strokes painted after a rock run over
the rock. Where a texture must avoid something already there (grass that stops at the path and the water), give
it an area that leaves those out, or wrap it in `p.withinUnits(['green', 'green/lightGreen'], () => ...)`, which
paints only where those units are now. (A stroke that is clipped, or that a later shape cuts through, is stored
less compactly than a whole one; the cost is modest.)

## 6. Priority and control

how-pics-are-drawn.md sections 6 and 7 explain both screens. The calls:

| Call | Effect |
| --- | --- |
| `{ pri: 'base' }` on a visual call | the shape's pixels get the band of the shape's lowest row |
| `{ pri: { base: row } }` | ... the band of the given row (the row where the whole thing meets the ground) |
| `{ pri: n }` | ... priority n (15: always in front of the player) |
| `{ ctl: 15 }` or `{ ctl: 'white' }` | the shape's pixels get that control colour |
| `p.priority(points, value)` | an outline on the priority screen only; `value` as above (default `'base'`); 0 clears |
| `p.control(points, colour)` | an outline on the control screen only; 0 clears |
| `p.block(points)` | the same with white: the footprint of a thing on the ground |
| `p.controlLine(points, colour = 15, { close })` | one-pixel lines on the control screen: a wall |
| `p.walkable(area, ...)` | blocks (white) everything outside these outlines that has no control colour yet. Patches and colours given before it are kept, so it can come at any point, and it is usually the last control call but for trigger colours |
| `bandOf(row)` | the priority band (0–14) an actor standing on that row has |

`BAND_ROWS` lists the first row of bands 1 to 14 and `bandTop(band)` gives one of them.

`{ pri: 'base' }` takes the lowest row of that one shape. For a thing made of several shapes (trunk and crown, a
well's wall, posts and roof) give every part the same `{ pri: { base: row } }`, the row where the thing stands.

## 7. Masks, copying, erasing, recolouring

| Call | Effect |
| --- | --- |
| `p.within(points, () => { ... })` | everything painted inside the function is clipped to the outline (calls can be nested) |
| `p.withinUnits(units, () => { ... })` | ... clipped to the pixels that have one of those units at the moment of the call (what you paint inside does not change the mask): a shadow that falls on water only |
| `p.erase(points)` | takes out what is inside the outline by growing its surroundings inwards (all three screens): for removing a small object |
| `p.copy(points, dx, dy, { move })` | copies what is inside the outline (all three screens) to (dx, dy) away; `move: true` erases the original first |
| `p.replaceUnit(from, to, { within })` | every pixel of one unit becomes another |
| `p.recolour({ from: to, ... }, { within })` | several replacements in one step (so that a → b, b → c does not chain): day into dusk or night, summer into autumn |
| `p.healBlank()` | paints any still-blank pixel with the nearest painted unit |
| `p.editCommands((commands) => commands)` | for an opened pic, before painting: change its command list (delete a range found with `inspect.mjs`) |

## 8. Outlines: `shapes`

Functions that return arrays of points. Closed ones go to `poly`; open ones to `line`, or build a closed outline
from several by concatenating.

| Function | Gives |
| --- | --- |
| `shapes.blob(cx, cy, rx, ry, { lumps, rough, seed, flatBottom })` | a lumpy closed outline: rock, bush, crown, cloud, puddle, flame. `rough` 0–0.5; `flatBottom` 0–1 flattens the underside |
| `shapes.wobble(points, { amp, step, seed, closed })` | your outline, made to look hand-traced: extra points every `step` pixels, pushed sideways up to `amp` |
| `shapes.curve(points, { closed, step })` | a smooth curve through the points |
| `shapes.ribbon(centre, width)` | a closed band along a centre line; `width` a number or `[start, end]`: a path or river narrowing with distance |
| `shapes.ragged(a, b, { amp, step, seed })` | a jittered open line from a to b |
| `shapes.scallop(x0, x1, y, { bump, height, vary, seed })` | an open row of uneven bumps: the top of a tree line, hedge, cloud bank, surf |
| `shapes.scallopBand(x0, x1, top, bottom, options)` | the same closed down to a flat bottom |
| `shapes.ridge(x0, x1, base, { peaks, height, jag, seed })` | a closed mountain or hill skyline |
| `shapes.fir(x, top, bottom, halfWidth, { tiers, seed })` | a conifer's tiers of boughs |
| `shapes.trunk(x, top, bottom, widthTop, widthBottom, { lean, flare })` | a trunk, post or chimney |
| `shapes.ellipse(cx, cy, rx, ry, n)` | points round an ellipse (to draw one, `p.ellipse` is cleaner) |
| `shapes.arc(cx, cy, rx, ry, from, to)` | part of an ellipse as an open line, angles in degrees clockwise from the right: the front of a round wall, a rim, a hoop |
| `shapes.arch(x0, x1, base, spring, apex, { pointed })` | a round-topped or pointed opening or slab: door, window, niche, gravestone |
| `shapes.cone(x, base, tip, halfWidth, { lean, seed })` | a tapering spike with uneven sides: stalagmite (tip above base), stalactite or icicle (tip below), spire |
| `shapes.shear(points, baseRow, k)` | the shape leaning: k columns per row of height. Crooked stones, a bent tree |
| `shapes.rect(x0, y0, x1, y1)`, `shapes.strip(y0, y1)` | a rectangle's outline; the whole width of the picture between two rows (the area of a sky, a meadow, a sea) |
| `shapes.shift(points, dx, dy)`, `shapes.scale(points, sx, sy, cx, cy)`, `shapes.mirror(points, cx)` | moved, scaled or mirrored copies |
| `shapes.bounds(points)`, `shapes.inside(points, x, y)` | `{x0, y0, x1, y1}`; whether a point is inside |

These are starting points, not a parts catalogue: most things in a picture you will outline yourself, as a list of
points read off the ruled preview, then pass through `wobble` or `curve`.

## 9. Depth: `Stage`

Sierra's camera: level, the vanishing point on the horizon row at column 160, the ground a plane below the eye.
Distances are in person-heights (the hero is 1 tall).

```js
const stage = new Stage({ horizon: 52, hero: 33, feet: 150 });   // also: vx (160), lens (200)
```

| Member | Gives |
| --- | --- |
| `stage.eye` | the eye's height above the ground in person-heights (keep it 2–3) |
| `stage.size(row)` | how many rows tall a person standing on that row would be drawn in true perspective: for things beyond the player's reach. (The hero himself is always `hero` rows tall, so things he can stand beside are sized against that, on whatever row.) |
| `stage.width(row)` | columns per person-height of width on that row |
| `stage.z(row)`, `stage.row(z)` | the distance of the ground seen on a row, and back |
| `stage.ground(X, Z)`, `stage.project(X, Y, Z)` | the picture position of a point (X to the right of centre, Y up, Z away) |
| `stage.vp` | the vanishing point `[column, row]` |
| `stage.toward(point, t)` | the point a fraction t of the way to the vanishing point |
| `stage.extend(point, { row })` or `{ col }` | where the line from the vanishing point through `point` reaches that row or column: the far or near end of a receding edge |
| `stage.room({ left, right, top, bottom })` | the five surfaces of a one-point room from its back wall's rectangle: `{ back, floor, ceiling, left, right }` |
| `stage.box({ x0, x1, row, depth, height })` | a box standing on the ground, front to the camera: `{ front, top, side, shadow, farRow, topRow }` outlines for a table, chest, crate or wall. `x0`, `x1` the front's columns, `row` where it meets the ground, `depth` and `height` in person-heights |
| `stage.house({ x0, x1, row, depth, wall, roof, eaves })` | a house with a pitched roof, front to the camera, ridge running across: `{ front, side, roof, ridge, shadow, farRow, eavesRow, ridgeRow }`. `wall` the height to the eaves and `roof` the ridge's height above them, in person-heights; `side` is the gable end that shows |
| `stage.onFloor(x0, x1, z0, z1)`, `stage.onWall(x, z0, z1, y0, y1)`, `stage.onCeiling(x0, x1, z0, z1, y)`, `stage.facing(x0, x1, y0, y1, z)` | rectangles on the floor, on a side wall at X = x, on a ceiling at height y, or facing the camera at distance z, in person-heights: the panels, doors, ribs and lamps of a corridor or hall. `stage.z(row)` turns a floor row into a distance; `stage.sizeAt(z)` is rows per person-height there |
| `stage.rows(nearRow, farRow, spacing)` | the rows of equally spaced lines across a floor, closer together with distance |

## 10. Saving, and what `save` prints

```js
const report = await p.save('out/name', { number: 5, style: 'flat' });   // style: 'any' | 'flat' | 'painterly'
```

writes

- `out/name-crt.png`: the picture with true pixels at the monitor's shape, with column and row rulers. **Look at
  this after every run**, and read coordinates off it.
- `out/name-screens.png`: three panels: the picture as seen from a distance (dithers melted into the colours they
  read as: judge colour here), the priority screen (dotted lines mark the bands, numbered at the right), the
  control screen.
- `out/name-compare.png` and `out/name-reference.png`, when there is a reference: the reference beside the
  picture, and the reference alone with the same rulers as `-crt.png`, to trace from.
- `out/name.png`: the picture at its true size, 320 x 190, exact EGA colours.
- `out/pic.005`: the pic itself, a patch file. It is named by its number only, so two scenes saved to one folder
  with the same number overwrite each other's pic: use a folder per variant.

and prints, in this order:

- the size and counts, and the units most used, measured as the eye reads the picture (a black zigzag over green
  counts as a pair);
- for a pic opened with `fromGame` / `fromFile`: its size as opened, how many commands were kept and added, and
  the box each of the three screens changed in. Check that nothing changed outside the area you meant;
- warnings: parts never painted, an empty priority or control screen, lines drawn in a dither pair;
- with a reference: the distance to it, whether the picture is lighter or darker than it overall, and the three
  of nine regions furthest from it. The distance only compares your own runs (starting-points.md);
- every measure outside the range of Sierra's own pictures (for an opened pic, only those the change moved
  outside). A flag is a question, not a verdict: a night scene can be 80% black. Several flags together mean the
  picture does not yet read as Sierra's;
- lines and fills by screen, and, if you called `p.section(label)` as you painted, the bytes each part added;
- the command to install the pic in a game.

`p.previews(prefix)` writes the pictures without a pic. `p.toResource()` returns `{ bytes, commands, notes }`.
For an opened pic, `save` keeps its commands and appends your changes; `{ mode: 'retrace' }` rewrites it whole.

## 11. The command-line tools

Run from anywhere with `node /path/to/scripts/NAME.mjs`; each prints its usage when run without arguments.

| Tool | Use |
| --- | --- |
| `zoom.mjs PICTURE.png --region X0,Y0,X1,Y1` | an enlarged, ruled crop of a picture (any 320-wide EGA picture, a game screenshot included: there the picture starts 10 rows down) |
| `zoom.mjs --reference IMAGE --region X0,Y0,X1,Y1` | the same of a concept image in true colour, in picture coordinates |
| `ingame.mjs pic.005 --ego X,Y [--ego X,Y:right:4 ...] [--region X0,Y0,X1,Y1]` | the pic in a running game with the template's hero (44 rows tall) standing at those points, or walking from them: the test of priority, control and scale. For each shot it prints the control colour of the start point and where the hero is seen in the shot (where a walk stopped; "not to be seen" if he is hidden or gone) |
| `inspect.mjs --game DIR --pic N` or `inspect.mjs pic.005` | what an existing pic is made of (a pic in a game, or a patch file such as the one `save` wrote). `--at X,Y`, `--range A-B`, `--commands`, `--upto N`; `--region X0,Y0,X1,Y1` for enlarged crops of all three screens; `--dump X0,Y0,X1,Y1 --screen control` to read a screen as text; `--overlay N` to draw another pic over it |
| `check.mjs PICTURE.png [--style flat]` | the full table of measures against Sierra's (also `--game DIR --pic N`, which adds the command counts) |
| `build_reference.mjs GAMES_FOLDER` | rebuild `reference.json` from other games |
