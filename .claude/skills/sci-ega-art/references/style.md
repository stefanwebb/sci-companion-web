# The Sierra SCI0 background style, measured

Measured from 940 backgrounds of eleven Sierra SCI0 games (1988–1990): King's Quest IV, King's Quest I (SCI
remake), Space Quest III, Leisure Suit Larry 2 and 3, Police Quest 2, Hero's Quest (Quest for Glory I), Quest for
Glory II, Codename: Iceman, Conquests of Camelot and The Colonel's Bequest. Every pic was redrawn from its commands
and measured pixel by pixel; perspective was measured from the long straight lines of the drawings and from circles
lying on floors. "Rows" and "columns" are pixels of the 320 x 190 picture, row 0 at the top. `scripts/check.mjs`
measures a picture the same way, and `save()` prints whatever falls outside these ranges (10th to 90th percentile).

## Contents

1. Format and scale
2. Colour
3. Dithering, and what to pair
4. Composition and value
5. Projection and camera
6. Drawing conventions
7. Scene types
8. The games at a glance

## 1. Format and scale

- **320 x 190 pixels** (the 320 x 200 screen less a 10-line menu bar), shown on a 4:3 monitor, so every pixel is
  **1.2 times as tall as wide**. A circle on the monitor is `ry = rx / 1.2` in pixels. Judge proportions on
  `<name>-crt.png`, which has the monitor's shape, never on the raw 320 x 190 image.
- **The player character is 33 to 53 rows tall** and the same size everywhere in a room (SCI0 cannot scale
  sprites): KQ4 and SQ3 33, LSL2 36, QFG1 42, PQ2 and Iceman 44, LSL3 45, QFG2 48, KQ1 49, Camelot 53. SCI
  Companion's template game's hero is 44 rows tall and 20 columns wide. A door is a little taller than the hero;
  a table comes to his waist. For a 1.75 m person that is 19–30 rows per metre, and the picture spans 9–14 m
  across where he stands.
- **Because he never shrinks, scale is set by the hero, not by perspective, wherever he can go.** A doorway at
  the back of the room that perspective would draw 25 rows tall still has to pass a 44-row figure. Sierra's
  artists drew the things the player can reach at one scale and kept the ground he walks on shallow; only what
  lies beyond his reach (the far tree line, the hills, the rooftops over the wall) shrinks with distance.

## 2. Colour

- **Sixteen fixed EGA colours.** The median picture uses **10** of them (5–13); only 5% use all 16.
- **Neutrals carry the picture**: black, dark grey, light grey and white are 57% of a typical picture (28–88%).
- **Black is the biggest single colour**: 29% of the median picture (6–75%). It is the void round cut-away rooms,
  night, space, silhouettes, shadow and outlines. A quarter of all pictures are more than half black.
- **Saturated colours are accents** inside that neutral structure: one warm accent (a roof, flowers, a lantern, a
  fire) in an otherwise cool or green picture is typical.
- **About 17 colour units** per picture (8–24): 9 or so solids and 8 pairs (2–14).
- **Each game has a palette**, and naming one is the quickest brief:
  - King's Quest I: green (green, light green and their mixes everywhere outdoors).
  - King's Quest IV: blue sea and sky, white, black interiors; 40% black in the median picture.
  - Space Quest III: magenta, red and blue on black; the fewest colours (12 units).
  - Police Quest 2: black, cyan and white, institutional; 47% black.
  - Leisure Suit Larry 2 and 3: grey city, blue sea, magenta and pink accents.
  - Hero's Quest: greens and greys; Quest for Glory II: warm sand (white/yellow, brown, light grey).
  - Codename: Iceman: blues and greys; Conquests of Camelot: warm stone, yellow, brown, red.
  - The Colonel's Bequest: black (49%), dark greens and browns, night.

## 3. Dithering, and what to pair

- **Only 50% checkerboards of two colours**, never ordered gradients, error diffusion or noise. In the kit a pair
  is a colour unit, `'green/lightGreen'`, and is used exactly like a colour.
- **How much is dithered is a style choice, made per game.** Share of the picture in checkerboards, median:
  - flat, graphic: Police Quest 2 8%, Space Quest III 15%, King's Quest IV 18%, Larry 2 24%;
  - painterly: Larry 3 33%, Colonel's Bequest 39%, Iceman 47%, Hero's Quest 52%, King's Quest I 60%, Quest for
    Glory II 62%, Camelot 62%.
  Decide "flat" or "painterly" before drawing and pass `style: 'flat' | 'painterly'` to `save()`.
- **What the pairs are for** (share of dithered area):
  - two hues making a colour EGA lacks (38%): olive = green + dark grey, tan = brown + light grey, khaki = light
    grey + yellow, cream sand = yellow + white;
  - a colour with black, for shade (24%): black/green under trees, black/brown in wood, black/blue for night and
    distance, black/dark grey for stone;
  - dark and bright of one hue (24%): green + light green, blue + light blue, the step between them;
  - a colour with white, a tint (11%); greys stepped with greys (3%).
- **Dithered fills are flat fills too**: a whole meadow in green/light green, a whole beach in yellow/white. They
  are used as colours over large areas, not to blend one area into the next.
- **Painterly pictures dither their darks as well.** Camelot and Quest for Glory II frame their scenes in dark
  dithered stone and foliage (black/dark grey, green/dark grey) where King's Quest IV uses solid black. A solid
  black frame alone keeps a picture under 40% dithered.
- **A pair needs room**: about 3 pixels in both directions to read as a colour. Draw thin things solid.

**Material palettes.** The units Sierra used for each family of hue, with their share of that family's area.
Build materials from these in roughly these proportions and a picture picks up the period look by itself.

| Material | Units (share within the family) |
| --- | --- |
| Neutral: stone, shadow, metal, night | black 64%, darkGrey 14%, lightGrey 10%, black/darkGrey 8%, lightGrey/white 2%, lightGrey/darkGrey 2% |
| Blue: sky, sea, distance, night | blue 37%, lightBlue 30%, black/blue 20%, blue/lightBlue 8%, blue/darkGrey 3% |
| Brown and yellow: earth, wood, sand, thatch | yellow/white 26%, brown 20%, black/brown 15%, brown/lightGrey 13%, lightGrey/yellow 11%, brown/darkGrey 10%, yellow 3% |
| Green: grass, foliage | green 26%, black/green 24%, green/lightGreen 23%, green/darkGrey 13%, lightGreen 11% |
| Cyan: water, glass, sci-fi | cyan 36%, lightCyan 29%, lightCyan/white 10%, cyan/lightCyan 6%, black/cyan 6%, cyan/darkGrey 5%, cyan/lightGrey 5% |
| Red: roofs, brick, fire, clothing | red 34%, black/red 26%, lightRed 20%, red/lightRed 11%, red/darkGrey 6%; brick red/brown, brown/lightRed |
| Fire, lava, lamplight | yellow at the heart, lightRed/yellow (the only orange) round it, brown/yellow for amber, brown/lightRed or red for the crust and the edge, black/red where it cools. Solid lightRed, and red/lightRed streaks, read pink over a large area: keep them small. EGA has no dark orange, so glowing things come out lighter than a concept; darken what surrounds them instead |
| Magenta: dusk, magic, neon | magenta 31%, lightMagenta 29%, black/magenta 23%, magenta/lightMagenta 9%, magenta/darkGrey 5%; dusk sky magenta/lightBlue, blue/magenta |

The forty most used pairs are `SIERRA_PAIRS` in the kit (most used first: black/darkGrey, yellow/white,
black/blue, black/green, green/lightGreen, black/brown, brown/lightGrey, lightGrey/yellow, green/darkGrey,
brown/darkGrey, black/red, blue/lightBlue ...). Any two colours can be paired, but pairs of unlike colours (black
with white, red with green) read as noise, not as a colour.

## 4. Composition and value

- **Eye level (the horizon, or the vanishing point indoors) sits in the upper third**: median row 50 of 190.
  Outdoors, sky takes the top 12% of the picture (median, when there is sky), up to half over open sea; often
  there is none (a canopy, a ceiling, a cliff closes the top).
- **Detail lives in the middle band and the floor stays plain**: edges per row are 1.16 times the picture's
  average across rows 50–110 and fall to 0.7 at the bottom and 0.86 at the top. The floor where characters walk
  is kept quiet so the hero's sprite reads against it.
- **Centred**: the centre of the picture's detail is between columns 145 and 172 in 80% of pictures.
- **Framed by darkness**: dark foreground silhouettes at the left and right edges (tree trunks, rock, foliage,
  pillars), rooms cut away and floating on black, a black forest border, an ornamental frame (Camelot). The
  picture closes in on its middle.
- **Value runs dark–light–dim from front to back**: near silhouettes in black or near-black, the lit middle where
  the player walks (yellow/white sand, light green), and distance in blue or blue/black against a light sky.
- **Depth by layering, not by detail**: overlapping flat shapes (a tree line in front of a hill line in front of
  sky), colour that cools with distance (near cyan water, far blue), ground marks closer together farther off.
- **No single flat area dominates**: the largest one is 22% of the median picture. A picture that is one big fill
  with things dotted on it reads as empty.
- **Clumped, not scattered**: flowers in drifts, reeds in two or three stands, rocks in groups with one much
  larger than the rest.

## 5. Projection and camera

- **True linear perspective with an upright picture plane**: receding lines meet at a vanishing point at
  **column 160** (median of 102 scenes; middle half 144–172), and **vertical edges never lean**. Rooms are
  one-point stage sets seen square on.
- **Eye level by game** (median row of the vanishing point): Camelot 107, KQ4 77, PQ2 73, SQ3 60, LSL2 40,
  LSL3 37, Hero's Quest 33, Iceman 23, QFG2 23. A higher row means a more level view.
- **Lens**: about 200 rows of focal length (240 columns; a 65-degree field of view across the picture), from
  square floor tiles and circles on floors.
- **The eye is 2 to 3 person-heights above the ground**, indoors too: eye height = (feet row − horizon row) /
  hero rows. KQ4 (horizon 77, hero 33, feet 150): 2.2. QFG2 (23, 48, 165): 3. Lower, and the floor collapses into
  a thin band; higher, and the picture turns into a map. Rooms are therefore drawn tall: the back wall about
  twice the eye height.
- **Three cameras disagree, and that is the style**: the backgrounds are perspective seen from 15–30 degrees
  above, the sprites are drawn level and never shrink, and the engine moves sprites 3 pixels across for 2 down.
  Players never notice because the walkable floor is shallow and plain. Keep it so.

`Stage` in the kit is this camera: give it the horizon row, the hero's height and the row where he is that tall,
and it places things in depth (`stage.row`, `stage.size`, `stage.extend`, `stage.room`).

## 6. Drawing conventions

- **Everything is hand-traced**: outlines wander; crowns of trees are rows of bumps of different sizes; rocks,
  bushes and clouds are lumpy; nothing is a clean ellipse or a ruler line except architecture. Repeated
  architecture (doors, windows, pillars) keeps its rhythm and varies its details.
- **Contours are lines of colour, not only black.** Of the pixels that bound a filled area, 27% are black, 24%
  the area's own colour and 45% some other colour: the next area's edge, a darker sibling, a lighter rim.
  King's Quest IV and Space Quest III outline in black most (44%); the painterly games least (14–18%).
- **One-pixel lines are about 2.5% of the pixels** (0.8–6%): bark, planks, cracks, window frames, the edges of
  shapes. About a third of them are darker than what is on either side.
- **Ground is painted in horizontal streaks**: two to four tones in long thin patches 3–7 rows thick and 20–90
  columns wide, closer together and thinner towards the horizon. This makes a flat floor read as a receding plane.
- **No consistent light direction**: where a colour meets its bright sibling, the bright one is on the left 50%
  of the time and above 52%. Shade goes where forms turn away and under things, not according to one sun. Paint
  the shade; do not light the scene.
- **Shadows are flat patches** under trees, rocks and props, in the dark sibling or a shade pair, reaching a
  little toward the viewer. Things standing on the ground get a dark band where they meet it.

## 7. Scene types

Typical layouts. Rows are approximate; vary them.

**Forest or meadow exterior** (KQ1, KQ4, Hero's Quest). Horizon rows 30–60. Sky only in gaps or a strip at the
top (light blue with white, lumpy clouds; often a canopy instead). A tree line or forest wall across the middle
with its foot on rows 60–90: a scalloped canopy, a dark band of trunks under it, bushes along its foot. Far tree
lines in blue or black/blue. Ground in green streaks with a dirt path (brown, brown/dark grey ruts) winding from
the bottom edge to an exit at the side or into the trees. Foreground: a black or near-black trunk at one edge,
foliage closing the top on that side, a dark bush in a bottom corner. Flowers or a prop as the accent.

**Coast and water** (KQ4, LSL2, Iceman). Horizon rows 25–60, a level sea line. Light blue sky with white clouds;
sea in blue, nearer water in light blue or cyan, a breaking shore in light cyan and white; beach in yellow/white
with brown or light grey/yellow wet sand. Rocks in light grey with dark grey. Palm or tree silhouettes framing.

**Town street or building front** (LSL2, PQ2, Camelot). Buildings square to the camera, a pavement or road
receding to the vanishing point, eye level rows 40–80. Strong verticals. Windows as dark rectangles with light
frames. Grey and white neutrals with one or two colours.

**Interior, one-point room** (KQ4 castle, PQ2 offices, QFG rooms). Back wall flat facing the camera; side walls,
floor (and often a ceiling) converging on the vanishing point at column 160, rows 60–100. Often a cut-away: the
room floats on black with ragged edges, or a dark frame of wall surrounds it. Floor tiles or planks in
perspective. Furniture as boxes against the back wall, the floor in front left open for walking.

**Cut-away diorama** (Hero's Quest huts, Iceman's submarine). A small building or room shown from above at 30–45
degrees, cut open, floating on black; nearly parallel projection.

**Corridor** (SQ3, QFG2). One-point, deep, symmetric, a strong repeating rhythm of side elements (doors, pillars,
panels) converging. Where the elements come closer than about 3 pixels, simplify them to plain uprights or leave
them out, as Sierra's artists did. Deep perspective and a hero who never shrinks do not mix, so only the near
stretch of floor is walkable (down to about where a door would still be taller than he is); beyond that the
corridor is scenery, with a strip of trigger colour across the far end of the walkable part for "walk on down
the corridor". A hard floor wants level dashes for reflections (`hatch` with `dash`), not `streaks`, which read
as puddles. `stage.onWall`, `onFloor`, `onCeiling` and `facing` place panels, doors and ribs at a depth.

**A door in a side wall** that the player uses: its opening must show at least 30 columns wide on screen for a
20-column hero, which means a wide door near the camera; the wall nearer than the door takes priority 15 (or
the band of its foot) so the near jamb hides him as he steps in; and the walkable area needs a notch through
the wall's foot into the opening, in the door's own control colour.

**Dusk and sunset** (Larry 2 and 3, KQ4). A level horizon low in the frame (rows 40–70); the sky in flat
horizontal bands with ragged edges, yellow/white round a white or yellow sun, then light red, red or magenta
mixes, magenta, blue/magenta and blue at the top; a few long thin clouds in the warm colours. (In the flat
manner make the bands solid, blue, magenta, light red, yellow, with at most one pair for the orange at the
horizon, and the sand one pair: sky and sand in pairs alone take a picture past 30% dithered.) Land and buildings
go dark and become silhouettes, with lit windows in yellow. On water, the sun's reflection is a column of short
horizontal streaks in yellow and white.

**Night** (KQ4's night versions, Iceman, the Colonel's Bequest). Sky black or blue/black, stars as single white
pixels, a moon as a white disc. Everything a step darker: blue for distance, black silhouettes, a few lit areas
in their day colours (lamplight, a lit window) as the accents. Three things that go wrong at night: black
linework vanishes against a black or black/blue sky, so put something paler behind it (a blue glow round the
moon behind bare branches, mist behind railings); EGA's brown and its pairs with greys read far brighter than
night, so ground wants black/brown, black/green and green/darkGrey with only a little of the lit unit; and a
solid pale band reads as snow, not mist. Mist is thin level strokes with the ground showing between (`p.mist`).

**Desert, cliffs, caves** (QFG2, SQ3, Camelot). Large dithered fills (yellow/white sand, red and brown rock with
dark grey), dark cave mouths, banded strata; caves are rock framing a lit floor, on black. In a cave the "sky"
is rock: a cold far wall (blue, black/blue) behind warm near rock (brown, red/brown, black/brown, black/red),
stalactites as a dark fringe across the top (the frame), stalagmites in clumps of unequal size on the floor
(`shapes.cone`), and the light coming from something in the scene (lava, a pool, an opening), brightest there.

**Things the player walks on** (a jetty, a bridge, stairs, a ledge). The deck is flat ground: priority 0 or 1,
control 0 laid over whatever is under it (water's colour, white). Seen from the side, piles and posts on the far
side take the band of the deck's far edge; a rail on the far side is low, or it hides the player's legs; posts
and rails on the near side take the band of a row just below the deck's near edge, so they pass in front of him.
Give the deck its own control colour if the script should know he is on it, and end it in white or the next
thing's colour. A deck that runs away from the camera narrows while the hero stays 20 columns wide: keep its far
end at least 36 columns wide, make the walkable control a few columns wider than the drawn planks on each side
(or he sticks on the slanting edges), and stand each side post on the first row of a priority band
(`BAND_ROWS`: 42, 53, 64, 74, 85, 95, 106, 116, 127, 138, 148, 159, 169, 180) so there is no row where he is
behind the post yet drawn over it.

## 8. The games at a glance

| Game | Hero rows | Eye level row | Dithered | Black | Units | Lines / fills / pen marks | Look |
| --- | --- | --- | --- | --- | --- | --- | --- |
| King's Quest IV | 33 | 77 | 18% | 40% | 14 | 1209 / 86 / 445 | flat, blue and green, black outlines, black vignette interiors |
| Space Quest III | 33 | 60 | 15% | 38% | 12 | 1088 / 70 / 68 | flat, neon magenta/blue/red on black |
| Leisure Suit Larry 2 | 36 | 40 | 24% | 19% | 16 | 776 / 92 / 191 | flat, grey city, blue sea |
| Police Quest 2 | 44 | 73 | 8% | 47% | 13 | 735 / 66 / 32 | flat, cyan and white offices on black |
| Leisure Suit Larry 3 | 45 | 37 | 33% | 32% | 16 | 1041 / 72 / 121 | jungle silhouettes, pink |
| The Colonel's Bequest | — | — | 39% | 49% | 19 | 1047 / 204 / 25 | dark mansion and bayou, night |
| Codename: Iceman | 44 | 23 | 47% | 25% | 16 | 943 / 54 / 30 | painterly blues |
| Hero's Quest | 42 | 33 | 52% | 29% | 20 | 1452 / 180 / 43 | painterly greens, dark borders |
| King's Quest I (SCI) | 49 | — | 60% | 21% | 20 | 1911 / 139 / 18 | painterly greens |
| Quest for Glory II | 48 | 23 | 62% | 16% | 18 | 1237 / 128 / 3 | painterly warm sand, high views |
| Conquests of Camelot | 53 | 107 | 62% | 15% | 20 | 1289 / 116 / 377 | painterly warm stone, framed |
