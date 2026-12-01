# How an SCI0 pic is drawn

A pic is not a bitmap. It is a short program of drawing commands that the interpreter replays every time the room
is entered: set a colour, draw lines, flood-fill from a point, stamp the pen. This file says what the commands do,
how Sierra's artists used them (counted over the commands of 934 backgrounds from eleven games), and what the kit
does with what you paint. Read it when you need to understand an existing pic's commands, when a picture comes out
too large, or when you want the result to look hand-drawn rather than computed.

## Contents

1. The three screens
2. The commands
3. The two rules of the fill
4. Dither pairs in lines
5. How Sierra's artists used the commands
6. Priority: who is in front
7. Control: where the player can walk
8. What the kit writes
9. Size

## 1. The three screens

Every drawing command writes to up to three screens at once, each 320 x 190:

- **visual**: what the player sees, a colour 0–15 per pixel. Blank is white.
- **priority**: 0–15 per pixel. Decides whether an actor is drawn in front of or behind that pixel.
- **control**: 0–15 per pixel. Never shown; scripts read it to know what the actor is standing on.

A set-colour command switches a screen on and gives it its value; a disable command switches it off. Lines, fills
and pen marks then go to every screen that is on.

## 2. The commands

| Command | What it does |
| --- | --- |
| Set palette | Defines the pic's 40 colour units: each entry is two EGA colours, the same twice for a solid. A pic has four such palettes; the game picks one when it draws the pic (night versions of a room). |
| Set visual *entry* | Draw on the visual screen with palette entry 0–39 from now on. |
| Set priority *n*, set control *n* | Draw on that screen with value 0–15 from now on. |
| Disable visual / priority / control | Stop drawing on that screen. |
| Line | A one-pixel line between two points. Lines that start where the last one ended are stored as a chain, one or two bytes a segment. |
| Fill | Flood fill from a point (see the two rules below). |
| Pen mark | A disc or square of size 0–7 (2·size+1 rows tall, one column wider), solid or sprayed with one of 120 fixed speckle textures. Size 0, solid, is one pixel. |

In the kit: `line`, `outline` and the strokes of `strokes` / `hatch` / `courses` are line commands; `brush`, `spray`,
`dots` and `speckle` are pen marks; everything with an area (`poly`, `rect`, `ellipse`, `flood`, `bands`, `streaks`)
becomes lines and fills that the kit works out.

## 3. The two rules of the fill

1. **A fill only spreads over blank pixels**: pixels still white on the visual screen, or still 0 on the priority
   and control screens. It stops at anything already drawn. So a picture cannot be painted back to front with
   fills, the way one paints with a brush: every area has to be closed off by lines (or by areas already filled)
   and then filled once. Lines and pen marks, on the other hand, draw over anything.
2. **White is blank, even when drawn.** A pixel of a dither pair that shows white (half the pixels of
   yellow/white) does not stop a fill, and gets painted by it. A line in such a pair holds nothing in.

These are why you see Sierra's artists drawing an outline and filling it at once, object by object, and why some
pics have odd coloured pixels along the edge of a sandy beach. The kit follows both rules for you: you paint back
to front, and it works out the outlines and fill points that reproduce the picture exactly (section 8).

## 4. Dither pairs in lines

A pixel of a pair shows its first colour where column + row is odd and its second elsewhere. A line or outline
drawn in a pair is therefore not a mixed colour:

- level or upright, it is a row of alternating dots;
- at 45 degrees every pixel has the same parity, so it comes out as **one** of the two colours, solid;
- at other slopes it is dashes.

Sierra's painterly pictures are full of this (a third to a half of their line pixels are in pairs), and it is
part of the look where a dithered area's own outline runs along its edge. But for linework that should read as a
line (a contour, a plank joint, a crack) use a solid colour. Likewise **a solid line in one of a pair's own
colours half disappears over that pair**: brown joints on a brown/light grey floor are dotted. Use a third colour.

## 5. How Sierra's artists used the commands

Medians per picture, with the 10th to 90th percentile:

| | Median | Range |
| --- | --- | --- |
| Commands | 1,800 | 545 – 2,990 |
| Line segments | 1,190 | 350 – 2,175 |
| Fills | 102 | 24 – 227 |
| Pen marks | 78 | 0 – 650 |
| Colour changes | 126 | 33 – 292 |
| Size | 5.3 KB | 1.9 – 8.7 KB |

What that looks like in practice:

- **Fills make the picture, lines make it Sierra's.** 80% of the finished pixels come from fills, 17% from lines
  and at most a few percent from pen marks. But there are twelve line segments for every fill: most of the work
  is linework.
- **Lines are short.** The median segment is 5 pixels long; 70% are 7 or less; one in ten is a single step. Even
  "straight" outlines are chains of short uneven segments, which is what makes everything look hand traced.
- **Most strokes are single marks.** 59% of all polylines are one segment long: a blade of grass, a crack, a
  ripple, a plank joint, a dash of shadow. Only a quarter have three or more segments. Scatter short strokes
  (`strokes`, `hatch`) over the big areas and a picture stops looking computed.
- **Half the line pixels are drawn on blank canvas** (outlines, before the fill) **and half over something
  already painted** (detail: bark on a trunk, zigzag shadows inside a fir, ripples on water, grass on a meadow).
- **Object by object.** Lines and fills are interleaved through the whole command list: an outline, its fill or
  two, its details, then the next object. There is no back-to-front or top-to-bottom order.
- **Outlines are coloured.** Round a filled area, 27% of the bounding pixels are black, 24% the area's own colour
  and 45% another colour. King's Quest IV, Space Quest III, Iceman and the Colonel's Bequest outline in black
  (35–44%); Camelot, King's Quest I and the Quest for Glory games rarely do (14–18%) and let areas of different
  colour meet directly or separate them with a darker or lighter line of the same family.
- **Fills are small.** The median fill covers 82 pixels; a quarter cover fewer than 26. Half the fills are
  dither pairs. Big flat areas are broken into many patches (the streaks of a meadow, the facets of a rock, the
  boughs of a tree), each bounded by lines.
- **The pen is for speckle.** King's Quest IV (445 marks a picture), Camelot (377), Larry 2 (191) and Larry 3
  use it most. Half of all marks are size 0 (single dots: stars, flowers, sparkle), a quarter size 1, and 38% are
  sprayed textures: leaves on a tree, blossom in grass, moss and grit on stone, foam.
- **Palettes.** A pic's palette has about 36 distinct entries, 21 of them pairs, of which a picture uses 17.
  Nobody used palettes 1–3 inside a pic; they exist so that the game can draw the same pic with other colours.

## 6. Priority: who is in front

Priority runs in 15 bands down the screen. Rows 0–41 are band 0, and bands 1 to 14 start at rows 42, 53, 64,
74, 85, 95, 106, 116, 127, 138, 148, 159, 169 and 180: about ten and a half rows each. `bandOf(row)` gives the
band; the dotted lines in the middle panel of `-screens.png` mark them. (These are the interpreter's bands. SCI
Companion's pic editor draws its lines a row lower at five of them, and the very earliest SCI0 interpreters
differ by a row at three, so keep a thing's base row a couple of rows inside a band rather than on its edge.)

An actor takes the band of the row its feet are on, and a pixel of the picture hides the actor when the pixel's
priority is higher than that band. So:

- **Give a thing that can hide the player the band of the row where it meets the ground.** A rock whose foot is
  on row 132 gets priority 10 over its whole shape: a player standing on row 120 (band 9) behind it is hidden by
  it, one on row 140 (band 11) in front of it is not. In the kit: `{ pri: 'base' }` on a shape, or
  `{ pri: { base: row } }` when the shape is only part of the thing (the crown of a tree gets the band of the
  trunk's foot, not of the crown's own lowest row).
- **A thing only hides the player standing in a band above its own.** A player in the same band as the thing
  (just behind it, within the ten rows or so of that band) is drawn over it. So block the ground behind a thing
  for the rest of its band (the control patch under it covers every row from its base up to the top of the
  band), or, for a post or rail he passes directly behind, give it the band of a row a little lower than its
  true foot. Two things close together in depth need different bands, or one joined patch of blocked ground.
- **Priority 15 is always in front**: foreground frames, the bush in the bottom corner, an archway the player
  walks under. Where such a thing hangs over walkable ground, the player disappears behind it: block that ground
  or keep the thing clear of his head.
- **Priority 0 is never in front**: the floor, the sky, the back wall, anything flat on the ground (a rug, a
  shadow, a path). One caveat: games draw some animated props (ripples, sparkles) at priority 0, and they then
  show over every priority-0 pixel under them. A new thing placed where the room's script puts such a prop
  wants priority 1.
- **Leave gaps open.** A priority shape is a silhouette, but its real gaps (between a well's posts, under an
  arch, between the bars of a gate) can stay without priority so the player shows through them. Linework with
  a priority (railings, twigs) is drawn a second time on the priority screen; where no actor can ever be behind
  it, leave the priority off, and for a fence a plain block is enough.
- **Painting priority 0 or control 0 clears** what was there: `p.priority(outline, 0)`, `p.control(outline, 0)`.
- Sierra's medians: 35% of a picture has a priority, in 3 different values (0–7); 15 is the commonest (64% of
  pictures use it, covering 15% of all pixels).
- Priority shapes are flat silhouettes: the whole tree in one value, no detail. See the middle panel of
  `<name>-screens.png`, where the dotted lines are the band boundaries.
- King's Quest IV, Larry 2 and 3 and Police Quest 2 drew priority together with the visual (80% of their lines go
  to both screens); the others drew it afterwards as a separate pass of outlines and fills. Both give the same
  screens.

## 7. Control: where the player can walk

- **0 (black) is free ground.**
- **15 (white) stops actors**: in Sierra's games and in SCI Companion's template game an actor's `illegalBits` is
  `$8000`, the bit of control colour 15. Either fill everything that is not walkable with white (55% of a typical
  Sierra room is white control), or draw white lines round the walkable area; an actor cannot step onto a white
  pixel. Things standing on the floor get a white patch under them (`p.block`), about as wide as the thing and
  from its base row up to the top of that row's priority band (its footprint, not its whole shape).
- **An actor is as wide as its sprite.** What is tested is a strip at his feet about as wide as he is (20
  columns for the template's hero) and a couple of rows deep, so he stops with his middle some 10 columns short
  of a white edge. Make walkable ground at least 30 columns wide where he must pass, and expect him to stop
  short of a diagonal edge.
- **The other colours mean whatever the room's script says**: water of different depths (King's Quest IV uses
  blue, cyan and light blue), a doorway that leads to another room, a trigger for a message. A script tests them
  with `(gEgo onControl:)`. Say in your report which colours you used and for what, so the script can be written.
  A colour other than white does not stop anyone: until a script reacts to it, the hero walks straight into
  water or lava painted blue or red. For a new picture with no script, block such places with white and offer
  the alternative.
- Sierra's medians: half of a picture has a control colour, in 2 values (0–7). Title screens, close-ups and
  cutscene pictures have none, and no priority either.

`p.walkable(area, ...)` blocks everything outside the given outlines that has no control colour yet;
`p.block(footprint)`, `p.control(outline, colour)` and `p.controlLine(points)` add patches, colours and walls,
before it or after. A shape's `{ ctl: 15 }` option blocks the shape's own pixels, which is right for a low thing
like a small rock and too much for a tall one (block the trunk's foot, not the crown).

## 8. What the kit writes

You paint in order, later things over earlier ones. `save()` then writes:

1. the four palettes (the units you used, solids first);
2. **linework first**: every one-pixel-wide run of a colour, chained into polylines;
3. **areas, largest first**: for each, only the stretches of outline that something could leak through, then one
   fill per enclosed piece (areas whose neighbours are already painted need nothing but the fill);
4. **loose strokes and pen marks last**, exactly as you gave them, when nothing you painted later covers them;
5. the priority screen, then the control screen, the same way.

It then draws the result with the app's own renderer and compares every pixel with what you painted. The command
list is therefore not the order you painted in, and not how a person would have drawn it, but the game shows
exactly your picture, and SCI Companion's pic editor can step through it and edit it.

For a pic opened with `Pic.fromGame` the default is different: the pic's own commands are kept and your changes
are appended as lines painted over them, plus palette entries for any new units (`mode: 'patch'`). That keeps the
original artist's command list intact. `mode: 'retrace'` writes the whole picture afresh by the steps above.

## 9. Size

A pic resource can be at most 65,535 bytes; Sierra's are 2–9 KB, and a pic of 15–20 KB still loads and draws
fine. Pictures made with the kit usually come to 6–15 KB: leave anything under about 20 KB alone. To see what a
larger one is spending its bytes on, name the scene's parts with `p.section(label)`; `save` then prints the bytes
each part added, and lines and fills by screen. What makes a pic large:

- **Many small areas.** Every isolated speck costs 1–2 bytes as a pen mark, every small area a fill (3 bytes)
  and often an outline. A concept image converted with `fromImage` has thousands; raise `minRegion` and `smooth`.
- **Strokes that something later covers, or that are clipped.** A stroke nothing touches afterwards is stored as
  you drew it; one that a later shape cuts through, or that `within` clips, becomes part of the picture
  underneath and is traced with it. Finish each layer (ground and its texture, then the things standing on it)
  rather than texturing at the end over everything. The saving is real but modest; do not contort a scene for it.
- **Ragged dithered edges and closed cells.** Every wobble of an outline is a line segment, and every closed
  cell (a stone ruled off by joints on all sides) is a fill. `courses` leaves its joints open for that reason.
- **Priority on linework**: each railing, twig and rope with a priority is traced again on the priority screen.
- **Sprayed pen marks that get covered**: a mark is one command while it is whole, and dozens of specks once
  something is painted across it.

`save()` reports the size and compares the counts with Sierra's.
