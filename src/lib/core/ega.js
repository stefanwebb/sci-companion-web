// The fixed 16-colour EGA palette used by SCI0 views, pics, fonts and cursors.

/** [r, g, b] per colour index. */
export const EGA_COLORS = Object.freeze([
  [0x00, 0x00, 0x00], // 0 black
  [0x00, 0x00, 0xaa], // 1 blue
  [0x00, 0xaa, 0x00], // 2 green
  [0x00, 0xaa, 0xaa], // 3 cyan
  [0xaa, 0x00, 0x00], // 4 red
  [0xaa, 0x00, 0xaa], // 5 magenta
  [0xaa, 0x55, 0x00], // 6 brown
  [0xaa, 0xaa, 0xaa], // 7 light grey
  [0x55, 0x55, 0x55], // 8 dark grey
  [0x55, 0x55, 0xff], // 9 light blue
  [0x55, 0xff, 0x55], // 10 light green
  [0x55, 0xff, 0xff], // 11 light cyan
  [0xff, 0x55, 0x55], // 12 light red
  [0xff, 0x55, 0xff], // 13 light magenta
  [0xff, 0xff, 0x55], // 14 yellow
  [0xff, 0xff, 0xff], // 15 white
]);

export const EGA_COLOR_NAMES = Object.freeze([
  'Black', 'Blue', 'Green', 'Cyan', 'Red', 'Magenta', 'Brown', 'Light grey',
  'Dark grey', 'Light blue', 'Light green', 'Light cyan', 'Light red', 'Light magenta', 'Yellow', 'White',
]);

/** EGA palette as 0xAABBGGRR words, ready to blit into a Uint32Array view of ImageData (little-endian hosts). */
export const EGA_RGBA32 = Object.freeze(EGA_COLORS.map(([r, g, b]) => (0xff000000 | (b << 16) | (g << 8) | r) >>> 0));

/** Converts [r,g,b] triples into the Uint32Array form used for fast blitting. */
export function toRGBA32(colors) {
  const out = new Uint32Array(colors.length);
  for (let i = 0; i < colors.length; i++) {
    const [r, g, b] = colors[i];
    out[i] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
  }
  return out;
}

export function cssColor([r, g, b]) {
  return `rgb(${r} ${g} ${b})`;
}
