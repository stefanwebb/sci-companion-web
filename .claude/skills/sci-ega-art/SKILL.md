---
name: sci-ega-art
description: Create and modify EGA background art for SCI Companion - Sierra SCI0 "pic" resources (320x190, 16 colours, vector lines and fills, with priority and control screens) in the style of King's Quest IV, Space Quest III, Quest for Glory, Leisure Suit Larry 2/3, Police Quest 2 and the other 1988-1990 Sierra adventures. Use it whenever the user wants a new room, background, scene, screen or picture for an SCI0/EGA game or fan game, from a text description, from a concept image, sketch, photo or AI-generated picture ("turn this into an EGA background", "make this a pic"), or by changing an existing pic ("add a well to pic 12", "make room 5 a night scene", "remove the tree"); also for "Sierra-style", "SCI0-style", "EGA adventure game" or "like an old DOS adventure" background art, for drawing or fixing a pic's priority or control screen (walkable areas, what hides the player), and for converting images into vector pics - even if the user never says "pic" or "EGA".
---

# EGA backgrounds for SCI Companion

Makes a real SCI0 pic resource: the 320 x 190, 16-colour background of an adventure-game room, stored as vector
drawing commands, with its priority screen (what hides the player) and control screen (where the player can
walk). The style is Sierra's of 1988–1990, measured from 940 of its backgrounds and from the commands that drew
them. You write a small script that paints the picture back to front with the kit in `scripts/`; the kit turns it
into the lines, fills and pen marks the interpreter needs, checks the result against the app's own renderer, and
writes previews for you to look at.

Paths below are relative to this skill's folder, `.claude/skills/sci-ega-art/` in the SCI Companion repository
(the scripts import the repository's `src/lib`, so they run from there; Node 22+, no packages). In a scene script,
import the kit by its absolute path.

Make original pictures in the style. Do not recreate a specific Sierra screen, character or location, even renamed;
echo a game's palette, camera and habits instead. (Modifying a pic of a game the user has, at their request, is fine.)

## The three starting points

| The user gives you | Start with | Then |
| --- | --- | --- |
| a description | `new Pic()` | the workflow below |
| a concept image | `await Pic.fromImage(path, { paint: false })` | `references/starting-points.md` section 1, then the workflow from step 3 |
| an existing pic and a change | `Pic.fromGame(gameDir, number)` | `references/starting-points.md` sections 2–3 instead of steps 1–3 below, then steps 4–6 |

## Workflow

### 1. Brief

Settle these before writing code, from the request and `references/style.md`:

- **Subject and scene type** (forest, coast, street, one-point interior, cut-away, corridor, dusk, night, desert
  or cave: style.md section 7), and if the user names a game, its row in the games table (section 8).
- **Flat or painterly**: flat games dither 8–25% of the picture, outline in black and use solid colours
  (King's Quest IV, Space Quest III); painterly ones dither 35–62% and outline in colour (Hero's Quest, Camelot).
  Pass the choice to `save` as `style`; it tells you when the picture drifts out of it.
- **Camera**: the horizon row (exteriors 25–60, interiors 60–100), the hero's height in rows (Sierra's are
  33–53; the template game's hero, which `ingame.mjs` shows, is 44 tall and 20 wide; ask or measure for the
  user's game) and the row where he mostly walks. `new Stage({ horizon, hero, feet })`.
- **Scale**: the hero never shrinks with distance. Anything he can stand beside is sized against his full height
  whatever row it is on (a door a little taller than he is, a table to his waist, a gravestone to his thigh), and
  the walkable ground is kept shallow and away from things drawn small with distance. With no game named, draw
  for the template's hero (44 rows) and say so. He wears a blue shirt and grey trousers: keep the floor he walks
  on some other colour.
- **What is not in a pic**: anything that moves or changes (a door that opens, water that ripples, a flickering
  torch, a boat that bobs) is a view the game places over the picture. Paint its resting state, or leave a
  plain place for it, and say so.
- **Palette**: four to six of the sixteen colours plus one small accent; which surfaces are solid and which are
  pairs; black pairs for shade (style.md section 3 has a table by material).
- **Layers, in rows and columns**: where the sky ends, the row where each layer meets the ground (far silhouettes,
  the middle wall of trees or buildings, props), what frames the edges dark, where the lit middle and the
  walkable ground are. For a room: the back wall's rectangle.

### 2. Start from the nearest example

`examples/forest-glade.mjs` (a flat exterior by day), `examples/cottage-interior.mjs` (a painterly one-point
room) and `examples/castle-gate-night.mjs` (night, water, a building, mist) are complete scenes: plan, backdrop,
ground and its texture, things on the ground with priority, frame, control. Read the nearest, copy its structure
(not its content) into a new script in your working folder, and run it with `node your-scene.mjs`.
`references/kit.md` lists every call; `references/style.md` section 7 has notes for each kind of scene.

### 3. Paint back to front

1. **Backdrop**: sky (flat, or `bands` for dusk), far silhouettes in blue or black/blue, the wall of trees,
   cliffs or buildings that closes the middle distance.
2. **Ground**, then **its texture**: `streaks` in two or three tones, a path or water, `strokes` for grass,
   cracks, ripples. Keep the bottom third plain where the player walks.
3. **Things standing on the ground**, far to near. For each: a shadow patch, the body, its shaded side and its
   light (`p.side`, `p.rim`, or shapes clipped with `within`), short strokes of detail, then `outline` last.
   Give every part of it `pri: { base: row }` for the row where it meets the ground, and `p.block(footprint)`
   for the patch of ground it stands on.
4. **The frame**: dark shapes at one or both edges and often across the top, with `pri: 15`. Block the ground
   under a frame the player could otherwise walk behind and vanish.
5. **Control**: `p.walkable(area, ...)` blocks everything outside the walkable outlines (it keeps the patches
   and colours already given), then trigger colours for exits and doorways. With no room script to react,
   block hazards and water (white); give them a colour of their own only if the user wants the script to
   handle wading, drowning or burning, and say which you did.

Mark the parts with `p.section('sky')`, `p.section('sea')` ... as you go: `save` then says how many bytes each
part costs.

Draw every outline as a list of points you chose from the plan, run through `shapes.wobble` or `shapes.curve`, or
with the lumpy generators (`blob`, `scallop`, `ridge`). Nothing organic should be a clean ellipse or a ruled line.
Built things (rooms, corridors, machines, houses) are ruled, and get their life from rhythm and small variety:
joints, vents, lights, alternating bays. Place them with `Stage` (`room`, `box`, `house`, `onWall`, `onFloor`);
a winding organic scene (a cave, a forest path) needs no `Stage` at all.

### 4. Run, look, fix: at least three rounds

`await p.save('out/name', { number, style })` writes the pictures and prints a report. After **every** run, read
`out/name-crt.png` (true pixels at the monitor's shape, with rulers to read coordinates from), and every round or
two the left panel of `out/name-screens.png`, which shows the picture as it reads from a distance: the better
judge of colour and of whether dithers read as the colours you meant. Most faults are invisible in code and
obvious in the picture. Use the checklist below, the notes and flags `save` prints (a flag compares a measure
with Sierra's own pictures: a question, not a verdict) and `node scripts/zoom.mjs out/name.png --region
X0,Y0,X1,Y1` for a close look. The other two panels of `-screens.png` are the priority and control screens.
`references/field-notes.md` maps what you see to its cause.

Budget your effort: a first complete version early, then rounds of looking and fixing. A picture with every layer
roughed in beats one with a perfect tree and nothing else.

### 5. Test it in a game

```sh
node scripts/ingame.mjs out/pic.005 --ego 160,150 --ego 60,120 --ego 250,170:left:4
```

puts the pic into a scratch copy of the SCI0 template game (kept in `.ingame/` beside the pic) and shows its
hero, 44 rows tall, with his feet at each point; `:left:4` then holds a direction for four seconds, to see where
control stops him. Choose points that test what you drew: behind and in front of each thing with a priority, at
the edges of the walkable area, beside every door and piece of furniture (is he a sensible size against it?),
under anything with priority 15. Read the sheet it writes and fix what is wrong: this test finds faults of scale
and layering that nothing else shows. `--region X0,Y0,X1,Y1` enlarges part of the picture.

### 6. Deliver

Give the paths of `-crt.png`, `-screens.png` and the pic file (`pic.NNN`), the scene script, what the picture
contains, the camera numbers and the hero height it was drawn for, which control colours mean what, and the
report's summary including any flags you chose to leave and why. A pic under about 20 KB needs no slimming.
Install it only if asked, with the command `save` prints (`node cli/sci.js import out/pic.005 --replace --backup
-g GAME`); the `sci-companion` skill covers the rest of the CLI (making a room script for it with
`new-script --kind room`, running the game).

## What makes it read as Sierra's

Each rule is a measurement (`references/style.md` has the numbers; `references/how-pics-are-drawn.md` how the
artists used the drawing commands).

- **Format**: 320 x 190 pixels, each 1.2 times as tall as wide. Judge shapes on `-crt.png`.
- **Camera**: one-point perspective, the vanishing point on column 160, vertical edges exactly vertical, eye level
  in the upper third (median row 50), the eye 2–3 person-heights up, indoors too.
- **Colour**: about 10 of the 16 colours and 17 units. Neutrals carry the picture (median 57%, black alone 29%);
  saturated colours are accents, with one small warm accent.
- **Dither**: only 50% checkerboards of two colours, used as flat colours for materials (grass, sand, stone,
  shade, distance) over areas at least 3 pixels across, never as a gradient. Shade is black with the colour.
- **Value**: dark in front (silhouettes at the edges, often closing the top), lit in the middle where the player
  walks, dim and blue far off. Sky about an eighth of the picture or none.
- **Detail** in rows 50–110 and centred; the floor near the bottom plain. No single flat area much over a fifth
  of the picture: break big areas into patches.
- **Linework**: twelve line segments for every fill. One-pixel lines are 2.5% of the pixels: contours (black in
  the flat games, a darker or lighter colour in the painterly ones), bark, planks, joints, cracks, ripples, and
  hundreds of single short strokes. Lines in solid colours; segments short and uneven.
- **Shapes**: hand-traced and lumpy; things clumped and varied, one much larger than the rest; architecture
  regular in rhythm, varied in detail. Ground in level streaks, thinner and closer towards the horizon.
- **Painted light**: no light direction; shade where forms turn away and under things; flat shadow patches.
- **Grounding**: everything on the ground meets it on a definite row, with a dark band or patch there, and has
  the priority of that row.

## Checklist for each look at the preview

- Does it read at a glance: what the place is, where the player walks, what is near and far?
- Vanishing point on the centre column; verticals vertical; the horizon on its planned row?
- Dark frame, lit middle, dim distance? Enough black?
- The walkable ground plain enough for the hero to read against; detail in the middle band?
- Outlines irregular; repeated things varied; nothing a clean geometric shape unless it is built?
- Contours where layers meet; enough short strokes that big areas are not blank; no big area one flat fill?
- Pairs only on areas wide enough to read as a colour; linework solid; no line vanishing into a pair of its own
  colour?
- Details not running over things painted before them (texture a surface before what stands on it)?
- Everything standing on the ground has a shadow patch, a priority and a control patch; nothing floats?
- Doors, furniture and anything else beside the walkable ground sized for the hero's full height?
- On `-screens.png`: priority shapes are whole silhouettes with the band of their base row; control leaves a
  sensible, connected walkable area that reaches the exits?

## Files

- `references/kit.md`: every call of the kit, the model behind it, what `save` writes and prints, the tools.
- `references/style.md`: the measured style: format, colour, pairs by material, composition, camera, drawing
  conventions, layouts by scene type, the games compared.
- `references/how-pics-are-drawn.md`: the drawing commands and the fill's rules, how Sierra's artists used them
  (counts and habits), priority and control in full, what the kit writes, what makes a pic large.
- `references/starting-points.md`: working from a concept image; inspecting and changing an existing pic; recipes.
- `references/field-notes.md`: faults and their fixes, and lessons from the test scenes. Read it when something
  looks wrong and the checklist does not say why.
- `examples/`: three complete scene scripts to start from.
- `scripts/egakit.mjs` (with `shapes.mjs`, `trace.mjs`, `image.mjs`, `measure.mjs`): the kit. `scripts/zoom.mjs`,
  `ingame.mjs`, `inspect.mjs`, `check.mjs`: the tools. `scripts/reference.json` (rebuilt by
  `build_reference.mjs`): Sierra's ranges.
