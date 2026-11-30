// The interpreter generation a game was written for, as one ordered number (ScummVM's SciVersion).
// The resource-format traits in core/version.js say how to read a game's files; this says how its
// interpreter behaved (kernel semantics, script layout, drawing rules), which is what the engine branches on.

export const SciVersion = Object.freeze({
  NONE: 0,
  V0_EARLY: 1, // KQ4 early, LSL2 early, XMAS card 1988
  V0_LATE: 2, // KQ4, LSL2, LSL3, SQ3 etc
  V01: 3, // KQ1 and multilingual games (S.old.*)
  V1_EGA_ONLY: 4, // SCI 1 EGA with parser (i.e. QFG2 only)
  V1_EARLY: 5, // KQ5 floppy, SQ4 floppy, XMAS card 1990, Fairy tales, Jones floppy
  V1_MIDDLE: 6, // LSL1, Jones CD
  V1_LATE: 7, // Dr. Brain 1, EcoQuest 1, Longbow, PQ3, SQ1, LSL5, KQ5 CD
  V1_1: 8, // Dr. Brain 2, EcoQuest 1 CD, EcoQuest 2, KQ6, QFG3, SQ4CD, XMAS 1992 and many more
});

const names = ['none', 'SCI0 early', 'SCI0 late', 'SCI01', 'SCI1 EGA', 'SCI1 early', 'SCI1 middle', 'SCI1 late', 'SCI1.1'];

/** "SCI0 late", "SCI1.1"... */
export function sciVersionName(v) { return names[v] ?? `SCI version ${v}`; }

/** A 16-bit value read as a signed number. */
export function toSigned(v) { return (v << 16) >> 16; }

/** A number wrapped to 16 bits unsigned. */
export function toUnsigned(v) { return v & 0xffff; }
