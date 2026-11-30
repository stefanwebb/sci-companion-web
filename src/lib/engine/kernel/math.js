// Kernel functions for numbers: Random, Abs, Sqrt, GetAngle, GetDistance, the trigonometry helpers.
// Ports ScummVM's engines/sci/engine/kmath.cpp.
//
// Three things follow Sierra's own interpreter (INTERP/KERNEL.C, MATH.S, TRIG.C of the SCI1.1 source) rather
// than ScummVM:
//  - Random uses Sierra's linear congruential generator and its seed forms, so a game seeded the same way
//    plays the same way (ScummVM uses its host's generator and ignores the seed calls). The seed is
//    `s.rng.seed` (uint32).
//  - ATan, which ScummVM leaves unimplemented (kDummy), is TRIG.C's ATan.
//  - GetDistance applies the perspective when it is the 5th argument, as KGetDistance does and as every
//    game calls it (`GetDistance x1 y1 x2 y2 perspective`); ScummVM only looks at a 6th argument.
// Everything else is ScummVM's arithmetic, including its use of floating point sines and cosines where
// Sierra interpolated in a table of integers.

import { SciVersion, toSigned } from '../sci-version.js';

const SIGNAL_REG = 0xffff;

// ---- random numbers (MATH.S: lcgSeed, generator, INCREMENT) -------------------------------------

const LCG_GENERATOR = 0x015a7c4d;
const LCG_INCREMENT = 1;

function getRNG(s) {
  if (!s.rng) s.rng = { seed: 0 };
  return s.rng;
}

/**
 * The seed Sierra's generator takes from the DOS clock when its own is unusable: CX:DX of "get time"
 * (hours, minutes : seconds, hundredths). The clock here is the engine's, so a run stays repeatable.
 */
function seedFromClock(s) {
  const ms = Math.max(0, Math.floor(s.getMillis?.() ?? 0));
  const hundredths = Math.floor(ms / 10) % 100;
  const seconds = Math.floor(ms / 1000) % 60;
  const minutes = Math.floor(ms / 60000) % 60;
  const hours = Math.floor(ms / 3600000) % 24;
  const dx = (seconds << 8) | hundredths;
  const cx = (hours << 8) | minutes;
  // The original waits for the clock to give something usable; at 0:00:00.00 that is one tick later.
  if (((dx + cx) & 0xffff) === 0) return 1;
  return ((cx << 16) | dx) >>> 0;
}

/**
 * Sierra's LCGRandom: advances the seed and returns it (uint32).
 * A seed whose two words add up to zero is replaced by the clock first, as in MATH.S.
 */
export function LCGRandom(s) {
  const rng = getRNG(s);
  let seed = rng.seed >>> 0;
  if ((((seed & 0xffff) + (seed >>> 16)) & 0xffff) === 0) seed = seedFromClock(s);
  seed = (Math.imul(seed, LCG_GENERATOR) + LCG_INCREMENT) >>> 0;
  rng.seed = seed;
  return seed;
}

/**
 * A random number in low..high (both inclusive, 16-bit unsigned), computed as KRandom does.
 * A range that wraps to zero (low 0, high 65535) gives `low`.
 */
export function getRandomNumber(s, low, high) {
  const range = (high - low + 1) & 0xffff;
  let tmp = (LCGRandom(s) & 0x00ffff00) >>> 8;
  tmp = (tmp * range) >>> 16;
  return (tmp + low) & 0xffff;
}

/** ScummVM's RandomSource::getRandomBit, on Sierra's generator. */
export function getRandomBit(s) {
  return getRandomNumber(s, 0, 1);
}

// ---- angles ---------------------------------------------------------------------------------------

function int16(v) { return (v << 16) >> 16; }

export function kGetAngle_SCI0(x1, y1, x2, y2) {
  let xRel = int16(x2 - x1);
  let yRel = int16(y1 - y2); // y-axis is mirrored.
  let angle;

  // Move (xrel, yrel) to first quadrant.
  if (y1 < y2) yRel = int16(-yRel);
  if (x2 < x1) xRel = int16(-xRel);

  // Compute angle in grads.
  if (yRel === 0 && xRel === 0) return 0;
  angle = int16(Math.trunc((100 * xRel) / (xRel + yRel)));

  // Fix up angle for actual quadrant of (xRel, yRel).
  if (y1 < y2) angle = int16(200 - angle);
  if (x2 < x1) angle = int16(400 - angle);

  // Convert from grads to degrees by merging grad 0 with grad 1,
  // grad 10 with grad 11, grad 20 with grad 21, etc. This leads to
  // "degrees" that equal either one or two grads.
  angle = int16(angle - Math.trunc((angle + 9) / 10));
  return angle & 0xffff;
}

// 10000 * tan([5, 10, 15, 20, 25, 30, 35, 40, 45])
const tan_table = [875, 1763, 2679, 3640, 4663, 5774, 7002, 8391, 10000];

// atan2 for first octant, x >= y >= 0. Returns [0,45] (inclusive)
export function kGetAngle_SCI1_atan2_base(y, x) {
  if (x === 0) return 0;

  // fixed point tan(a)
  const tan_fp = Math.trunc((10000 * y) / x);

  if (tan_fp >= 1000) {
    // For tan(a) >= 0.1, interpolate between multiples of 5 degrees

    // Look up tan(a) in our table
    let i = 1;
    while (tan_fp > tan_table[i]) ++i;

    // The angle a is between 5*i and 5*(i+1). We linearly interpolate.
    const dist = tan_table[i] - tan_table[i - 1];
    const interp = Math.trunc((5 * (tan_fp - tan_table[i - 1]) + Math.trunc(dist / 2)) / dist);
    return 5 * i + interp;
  }
  // for tan(a) < 0.1, tan(a) is approximately linear in a.
  // tan'(0) = 1, so in degrees the slope of atan is 180/pi = 57.29...
  return Math.trunc((57 * y + Math.trunc(x / 2)) / x);
}

export function kGetAngle_SCI1_atan2(y, x) {
  if (y < 0) {
    const a = kGetAngle_SCI1_atan2(-y, -x);
    if (a === 180) return 0;
    return 180 + a;
  }
  if (x < 0) return 90 + kGetAngle_SCI1_atan2(-x, y);
  if (y > x) return 90 - kGetAngle_SCI1_atan2_base(x, y);
  return kGetAngle_SCI1_atan2_base(y, x);
}

export function kGetAngle_SCI1(x1, y1, x2, y2) {
  // We flip things around to get into the standard atan2 coordinate system
  return kGetAngle_SCI1_atan2(x2 - x1, y1 - y2) & 0xffff;
}

/**
 * Returns the angle (in degrees) between the two points determined by (x1, y1)
 * and (x2, y2). The angle ranges from 0 to 359 degrees.
 * What this function does is pretty simple but apparently the original is not
 * accurate.
 * @param {object} s engine state
 * @param {number} x1 signed @param {number} y1 signed @param {number} x2 signed @param {number} y2 signed
 */
export function kGetAngleWorker(s, x1, y1, x2, y2) {
  if (s.sciVersion >= SciVersion.V1_EGA_ONLY) return kGetAngle_SCI1(x1, y1, x2, y2);
  return kGetAngle_SCI0(x1, y1, x2, y2);
}

// ---- Sierra's ATan (TRIG.C) -------------------------------------------------------------------------

const TrigScale = 10000;

function prorateATan(index) {
  let i = 0;
  while (tan_table[i] < index) ++i;
  // TRIG.C reads the entry before the table when i is 0; getMajor never asks for an index below 1000.
  const below = i > 0 ? tan_table[i - 1] : 0;
  return 5 * i + Math.trunc((5 * (index - below) + Math.trunc((tan_table[i] - below) / 2)) / (tan_table[i] - below));
}

/* returns angle in the range 0-90 */
function getMajor(x1, y1, x2, y2) {
  const deltaX = Math.abs(int16(x2 - x1));
  const deltaY = Math.abs(int16(y2 - y1));
  /* if (x1,y1) = (x2,y2) return 0 */
  if (deltaX === 0 && deltaY === 0) return 0;

  if (deltaY <= deltaX) {
    const index = Math.trunc((TrigScale * deltaY) / deltaX);
    if (index < 1000) return Math.trunc((57 * deltaY + Math.trunc(deltaX / 2)) / deltaX);
    return prorateATan(index);
  }
  return 90 - getMajor(y1, x1, y2, x2);
}

/* returns heading from (x1,y1) to (x2,y2) in degrees (always in the range 0-359) */
export function ATan(x1, y1, x2, y2) {
  let major = getMajor(x1, y1, x2, y2);
  /*    0 <= major <= 90   */
  if (x2 < x1) {
    if (y2 <= y1) major += 180;
    else major = 180 - major;
  } else {
    if (y2 < y1) major = 360 - major;
    if (major === 360) major = 0;
  }
  return major;
}

// ---- the kernel functions ---------------------------------------------------------------------------

/** A double cut to an int and then to 16 bits, the way `(int16)` of a float expression comes out on x86. */
function toInt16(value) {
  if (!Number.isFinite(value) || Math.abs(value) >= 2147483648) return 0;
  return Math.trunc(value) & 0xffff;
}

function kTimesSin(s, args) {
  const angle = toSigned(args[0]);
  const factor = toSigned(args[1]);

  return toInt16(factor * Math.sin((angle * Math.PI) / 180.0));
}

function kTimesCos(s, args) {
  const angle = toSigned(args[0]);
  const factor = toSigned(args[1]);

  return toInt16(factor * Math.cos((angle * Math.PI) / 180.0));
}

export const mathKernels = {
  // Following variations existed:
  // up until including 0.530 (Hoyle 1): will always get 2 parameters, even if 2 parameters were not passed
  //                                     it seems if range is 0, it will return the seed.
  // 0.566 (Hero's Quest) to SCI1MID: check for 2 parameters, if not 2 parameters get seed.
  // SCI1LATE+: 2 parameters -> get random number within range
  //            1 parameter -> set seed
  //            any other amount of parameters -> get seed
  //
  // The seed forms of SCI1 late and later are KRandom's: one parameter is the address of the 32-bit seed to
  // use; with three parameters the seed is stored at the address in the third; both return 0.
  Random(s, args) {
    const argc = args.length;

    if (argc === 2) {
      // get random number
      // numbers are definitely unsigned, for example lsl5 door code in k rap radio is random
      //  and 5-digit - we get called kRandom(10000, 65000)
      //  some codes in sq4 are also random and 5 digit (if i remember correctly)
      const fromNumber = args[0];
      const toNumber = args[1];
      // Some scripts may request a range in the reverse order (from largest
      // to smallest). An example can be found in Longbow, room 710, where a
      // random number is requested from 119 to 83. In this case, we're
      // supposed to return toNumber (determined by the KQ5CD disasm).
      // Fixes bug #5846.
      if (fromNumber > toNumber) return toNumber;

      // calculating range is exactly how sierra sci did it and is required for hoyle 4
      //  where we get called with kRandom(0, -1) and we are supposed to give back values from 0 to 0
      //  the returned value will be used as displace-offset for a background cel
      return getRandomNumber(s, fromNumber, toNumber);
    }

    // for other amounts of arguments
    const rng = getRNG(s);
    if (s.sciVersion >= SciVersion.V1_LATE) {
      if (argc === 1) {
        // 1 single argument is for setting the seed
        rng.seed = (s.heap.r16(args[0]) | (s.heap.r16(args[0] + 2) << 16)) >>> 0;
        return 0;
      }
      if (argc === 3) {
        s.heap.w16(args[2], rng.seed & 0xffff);
        s.heap.w16(args[2] + 2, rng.seed >>> 16);
        return 0;
      }
    }

    // treat anything else as if caller wants the seed
    return rng.seed & 0xffff;
  },

  Abs(s, args) {
    return Math.abs(toSigned(args[0])) & 0xffff;
  },

  Sqrt(s, args) {
    return Math.floor(Math.sqrt(Math.abs(toSigned(args[0])))) & 0xffff;
  },

  GetAngle(s, args) {
    // Based on behavior observed with a test program created with
    // SCI Studio.
    const x1 = toSigned(args[0] ?? 0);
    const y1 = toSigned(args[1] ?? 0);
    const x2 = toSigned(args[2] ?? 0);
    const y2 = toSigned(args[3] ?? 0);

    return kGetAngleWorker(s, x1, y1, x2, y2);
  },

  /**
   * GetDistance(x1 y1 x2 y2 [perspective]): the distance between two points; the vertical part is divided
   * by the cosine of the room's viewing angle (0 = seen from the side).
   */
  GetDistance(s, args) {
    const argc = args.length;
    const xdiff = (argc > 3) ? toSigned(args[3]) : 0;
    const ydiff = (argc > 2) ? toSigned(args[2]) : 0;
    // ScummVM: `(argc > 5) ? argv[5] : 0`. Sierra: the fifth argument (see the top of this file).
    const angle = (argc > 4) ? toSigned(args[4]) : 0;
    const xrel = Math.trunc(Math.fround(toSigned(args[1] ?? 0) - xdiff) / Math.cos((angle * Math.PI) / 180.0)) | 0; // This works because cos(0)==1
    const yrel = toSigned(args[0] ?? 0) - ydiff;
    return toInt16(Math.sqrt(Math.fround(Math.fround(xrel * xrel) + yrel * yrel)));
  },

  TimesSin: kTimesSin,
  SinMult: kTimesSin,
  TimesCos: kTimesCos,
  CosMult: kTimesCos,

  CosDiv(s, args) {
    const angle = toSigned(args[0]);
    const value = toSigned(args[1]);
    const cosval = Math.cos((angle * Math.PI) / 180.0);

    if ((cosval < 0.0001) && (cosval > -0.0001)) {
      // ScummVM stops with an error here.
      s.warn('kCosDiv: Attempted division by zero');
      return SIGNAL_REG;
    }
    return toInt16(value / cosval);
  },

  SinDiv(s, args) {
    const angle = toSigned(args[0]);
    const value = toSigned(args[1]);
    const sinval = Math.sin((angle * Math.PI) / 180.0);

    if ((sinval < 0.0001) && (sinval > -0.0001)) {
      // ScummVM stops with an error here.
      s.warn('kSinDiv: Attempted division by zero');
      return SIGNAL_REG;
    }
    return toInt16(value / sinval);
  },

  TimesTan(s, args) {
    let param = toSigned(args[0]);
    const scale = (args.length > 1) ? toSigned(args[1]) : 1;

    param -= 90;
    if ((param % 90) === 0) {
      s.warn('kTimesTan: Attempted tan(pi/2)');
      return SIGNAL_REG;
    }
    return toInt16(-(Math.tan((param * Math.PI) / 180.0) * scale));
  },

  TimesCot(s, args) {
    const param = toSigned(args[0]);
    const scale = (args.length > 1) ? toSigned(args[1]) : 1;

    if ((param % 90) === 0) {
      s.warn('kTimesCot: Attempted tan(pi/2)');
      return SIGNAL_REG;
    }
    return toInt16(Math.tan((param * Math.PI) / 180.0) * scale);
  },

  /** ATan(x1 y1 x2 y2): the heading from the first point to the second, 0..359 (Sierra's TRIG.C). */
  ATan(s, args) {
    return ATan(toSigned(args[0] ?? 0), toSigned(args[1] ?? 0), toSigned(args[2] ?? 0), toSigned(args[3] ?? 0)) & 0xffff;
  },
};
