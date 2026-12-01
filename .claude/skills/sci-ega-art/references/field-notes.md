# Field notes

What was learned making pictures with the kit: faults and their fixes first, then the reasons behind the skill's
advice. When a picture looks wrong in a way the checklist in SKILL.md does not explain, look here.

## Contents

1. Faults and fixes
2. Lessons from the test scenes
3. How the style was measured
4. Known limits

## 1. Faults and fixes

| What you see | Usual cause | Fix |
| --- | --- | --- |
| a line that is dotted or dashed | drawn in a dither pair | use a solid colour for linework |
| a line that half disappears | a solid line in one of the colours of the pair under it (brown on brown/lightGrey) | a third colour: black, darkGrey, the dark sibling |
| an outline with gaps where details cross it | details painted after the outline | `p.outline(...)` last, after the inside is finished |
| grass, ripples or speckle running over a rock, a trunk, the frame | texture painted after the things on the surface | texture each surface before painting what stands on it |
| marks spilling past the edge of the area they belong to | `strokes`, `spray` and `speckle` only start inside the area | wrap the call in `p.within(area, () => ...)` |
| a dither that looks like loose dots | the shape is thinner than about 3 pixels | draw thin things solid |
| the picture looks like a diagram: clean ellipses, ruled edges | outlines given as a few exact points | `shapes.wobble` / `curve` on your own points, `blob` for lumps, uneven sizes |
| big blank areas; "one-pixel line pixels low"; "detail low" | fills without linework | contours where layers meet, `strokes` and `hatch` over big areas, patches of a second tone (`streaks`) |
| "largest single flat area high" | one unit covering a third of the picture | break it into patches: streaks on ground, bands in a sky, facets on a cliff |
| it reads as modern pixel art, not Sierra | soft gradients of dither, many hues, no black | flat areas, 4–6 colours, black and black pairs for a quarter of the picture |
| everything the same distance away | no layering | far layer in blue or black/blue, middle wall, dark foreground frame; overlap them |
| things float | no shadow patch, or the foot not on a definite row | a dark flat patch under each thing; plan its base row |
| the player walks over a table or behind the floor | priority missing or from the wrong row | `pri: { base: row where it meets the floor }` on every part of the thing |
| the player is hidden by a thing he stands in front of | the thing's priority is higher than the band of its base row (often from `pri: 'base'` on a part that hangs lower than the foot, or a shadow patch given a priority) | give all its parts the same `{ base: row }`; no priority on shadows and rugs |
| the player cannot move, or walks into the sky | control screen wrong | look at the right panel of `-screens.png`; `walkable` first, then patches; the start point must be on black |
| the player looks tiny or huge against doors and furniture | things sized by perspective, but the hero never shrinks | size everything he can stand beside against his full height (44 rows for the template's hero): a door 46–50 rows, a table 20, wherever it is; use `stage.size(row)` only for things beyond his reach |
| the player's head or body vanishes at the edge of the picture | a priority-15 frame hangs over walkable ground | block the ground under it, or lift the frame clear of his head |
| the player stands in front of a thing he is just behind | he is in the same priority band as the thing | block the ground behind it up to the top of its band, or give a thin post the band of a lower row |
| a shadow climbs a bank, or marks land on the wrong surface | the shape is not limited to the surface it belongs to | `p.withinUnits([...], () => ...)` paints only where those units are now |
| black shapes over a thin dark band read inverted (the band looks like drips) | figure and ground confused | make the band behind clearly taller than the things in front of it |
| the hero stops well short of a wall or edge | an actor is as wide as its sprite (20 columns for the template's hero) | expected; leave 30 columns of width where he must pass |
| "The picture uses N colour units; a pic's palette holds 40" | too many different pairs | reuse units; Sierra's pictures use about 17 |
| the pic is over 20 KB | thousands of small areas: a converted image, closed masonry cells, linework with a priority | `p.section()` to see which part; for `fromImage` raise `smooth` and `minRegion` or redraw; under 20 KB leave it |
| `! ...% of the picture has never been painted` | a background was never laid down under part of the scene | paint the backdrop first, or `healBlank()` (white you painted on purpose is not counted) |
| `save` says pixels were "mended" | a kit bug: the commands did not reproduce the canvas and extra lines were added | the pic is still right; note it in your report |
| a converted image's darks are grey, or its colours garish | the match weighs hue against lightness | `chroma: 3` for more colour, `1.2` for less |
| after `editCommands`, a colour has flooded a large part of the picture | a deleted outline was holding a fill in | restore the commands and paint over the thing instead |

## 2. Lessons from the test scenes

The skill was refined against scenes made by fresh agents from six test requests (two from descriptions,
two from concept images, two changing existing pics, one of them a real King's Quest IV room). What they taught:

- **The hero does not shrink.** The first graveyard's gate piers, sized by perspective, came to the hero's
  waist; the first well's eaves to his chest. The in-game sheet showed both at once, and nothing else did. Size
  what he can reach against his whole height, and test with `ingame.mjs` before polishing.
- **For a concept that is already detailed, draw everything and use the image as the reference**
  (`paint: false`). Both concept tests tried the converted mosaic as an underpainting, tuned it twice and threw
  it away. What they traced from was the reference itself with rulers (`-reference.png`).
- **Pick units by measuring the concept, not by eye.** `p.referenceUnits(x0, y0, x1, y1)` names the nearest
  units to a region's mean colour. By eye, units came out a step too light almost everywhere; `save` now says
  whether the picture is lighter or darker than the reference, and where.
- **The distance to the reference only compares your own runs.** A mosaic scores 0.05–0.08 and looks wrong; the
  two faithful redraws scored 0.13 and 0.17 and look like the concepts.
- **Before changing a pic in a real game, read the room's script.** In King's Quest IV's room 24 the script
  decided three things: animated ripples drawn at priority 0 where the new bridge went (so the wood took
  priority 1), a night overlay pic drawn over the room (checked with `inspect.mjs --overlay`), and what each
  control colour meant (wading, swimming, the falls). Also the hero's start position: a blocked patch on it
  traps the player.
- **Things the player walks on are their own problem** (jetty, bridge): see style.md section 7.
- **Night needs something pale behind dark linework**, and mist is strokes, not a band (style.md section 7).
- **The second round, on the revised skill**, was a third quicker and made none of the scale mistakes of the
  first. What it still had to work out went into style.md section 7: a corridor's walkable part is only its
  near stretch; a door in a side wall needs a wide opening, a near jamb with priority and a notch in the
  walkable floor; a jetty running away from the camera needs control wider than its planks; a flat sunset wants
  solid bands. And the hero's blue shirt disappeared against a blue floor.

- **Look at the picture after every run.** In every test, faults were found by looking at `-crt.png` that no
  number showed: an outline cut by its own details, texture running over the frame, a canopy with holes of sky.
- **The fill rule is the kit's business, not yours.** Painting back to front is safe: the kit was checked by
  redrawing 528 of Sierra's own pics from their finished screens, with every pixel right.
- **A first version early.** The forest example was a recognisable scene on its first run, and three rounds of
  looking fixed what mattered: outlines last, texture before objects, firs in clumps of unequal
  size rather than a fence of equal ones.
- **Interiors come from one rectangle.** Choosing the back wall's rectangle and the vanishing point fixes the
  whole room (`stage.room`); furniture drawn as boxes with `stage.size` for scale sits right at once.
- **Test in the game.** The four-shot sheet from `ingame.mjs` showed at a glance that the hero passed behind the
  trunk, in front of it and behind the rock; nothing else tests priority as directly.

## 3. How the style was measured

Thirteen folders of Sierra SCI0 games were read with SCI Companion (two were the same game twice), which leaves
eleven games and 1,042 pics. Pictures that are mostly blank (overlays drawn over another picture, such as King's
Quest IV's night versions) and nearly empty ones were dropped, leaving 940 for `scripts/reference.json`.

- *Pixels*: colour shares, dithered area and its pairs, detail by row and column, one-pixel lines, sky rows, the
  largest flat area, how much darker the edges are than the middle. `check.mjs` measures a picture the same way.
- *Commands*: every pic's command list was replayed with a counter on each command: what it drew on which
  screens, over blank canvas or over paint, how long, in which unit, what bounds each fill. The results are in
  how-pics-are-drawn.md section 5.
- *Looking*: every pic on contact sheets at the monitor's shape, and some built up step by step
  (`inspect.mjs` writes the same stage sheets). Scene types and drawing habits come from this.
- *Geometry*: vanishing points from the long straight lines of 102 architectural pics, ellipse fits to round
  things lying on floors, square floor tiles, hero sprite heights. The lens (about 200 rows) comes from King's
  Quest IV's floor tiles alone, so absolute angles are good to about 5–8 degrees; comparisons between games are
  more reliable than any one number.

The statistics include close-ups, maps and title screens, which widen the ranges.

## 4. Known limits

- **EGA SCI0 pics only.** VGA pics (SCI1 and later) are bitmaps; use the `sci-companion` skill's image import.
- **One palette.** A pic has four palettes so a game can draw it in other colours; the kit writes all four the
  same. A night version is a second pic made with `recolour`.
- **No views.** Characters, doors that open, water that moves and anything else animated are views (sprites),
  not part of the pic. Leave a plain place for them.
- **The command list is the kit's, not an artist's**: linework, then areas largest first, then loose strokes.
  The game shows the same picture either way.
- **The checker's blind spots**: a black night sky is not counted as sky; one-pixel lines inside dithered areas
  are not counted as lines, so painterly pictures read low on lines.
