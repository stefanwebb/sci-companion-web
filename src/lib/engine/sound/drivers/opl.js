// YM3812 (OPL2) FM sound generator emulator.
//
// A port of the MAME fmopl core by Tatsuyuki Satoh as shipped with ScummVM (audio/softsynth/opl/mame.cpp,
// "high quality" tables: 16 envelope bits, 4096 envelope entries), keeping its names. The chip is clocked at
// 3.579545 MHz and renders mono 16-bit samples directly at the requested sample rate. Covered: the envelope
// generator (attack / decay / sustain / release, key scale rate), key scale level, total level, feedback,
// FM and additive connection, the four OPL2 waveforms (wave select), tremolo and vibrato with their depth
// bits, and rhythm mode. The two timers only keep their registers (nothing here uses them).
//
// The rhythm section's white noise comes from a fixed-seed generator, so the same register writes always
// give the same samples.

/* -------------------- preliminary define section --------------------- */
/* attack/decay rate time rate */
const OPL_ARRATE = 141280; /* RATE 4 =  2826.24ms @ 3.6MHz */
const OPL_DRRATE = 1956000; /* RATE 4 = 39280.64ms @ 3.6MHz */

const FREQ_BITS = 24; /* frequency turn          */

/* counter bits = 20 , octerve 7 */
const FREQ_RATE = 1 << (FREQ_BITS - 20);
const TL_BITS = FREQ_BITS + 2;

/* final output shift , limit minimum and maximum */
const OPL_OUTSB = TL_BITS + 3 - 16; /* OPL output final shift 16bit */
const OPL_MAXOUT = 0x7fff << OPL_OUTSB;
const OPL_MINOUT = -(0x8000 << OPL_OUTSB);

/* sinwave entries */
const SIN_ENT_SHIFT = 11;
const SIN_ENT = 1 << SIN_ENT_SHIFT;
const SIN_SHIFT = 24 - SIN_ENT_SHIFT;
const SIN_MASK = SIN_ENT - 1;

/* output level entries (envelope,sinwave) */
const ENV_BITS = 16; /* envelope counter lower bits */
const EG_ENT = 4096; /* envelope output entries */
const EG_OFF = (2 * EG_ENT) << ENV_BITS; /* OFF          */
const EG_DED = EG_OFF;
const EG_DST = EG_ENT << ENV_BITS; /* DECAY  START */
const EG_AED = EG_DST;
const EG_AST = 0; /* ATTACK START */

const EG_STEP = 96.0 / EG_ENT; /* OPL is 0.1875 dB step  */

/* LFO table entries */
const VIB_ENT = 512;
const VIB_SHIFT = 32 - 9;
const AMS_ENT = 512;
const AMS_SHIFT = 32 - 9;

const VIB_RATE_SHIFT = 8;
const VIB_RATE = 1 << VIB_RATE_SHIFT;

/* register number to channel number , slot offset */
const SLOT1 = 0;
const SLOT2 = 1;

/* envelope phase */
const ENV_MOD_RR = 0x00;
const ENV_MOD_DR = 0x01;
const ENV_MOD_AR = 0x02;

const OPL_TYPE_WAVESEL = 0x01; /* waveform select    */
export const OPL_TYPE_YM3526 = 0;
export const OPL_TYPE_YM3812 = OPL_TYPE_WAVESEL;

/* -------------------- tables --------------------- */
const slot_array = Int8Array.of(
  0, 2, 4, 1, 3, 5, -1, -1,
  6, 8, 10, 7, 9, 11, -1, -1,
  12, 14, 16, 13, 15, 17, -1, -1,
  -1, -1, -1, -1, -1, -1, -1, -1,
);

const KSL_TABLE_SEED = [
  /* OCT 0 */
  0.000, 0.000, 0.000, 0.000,
  0.000, 0.000, 0.000, 0.000,
  0.000, 0.000, 0.000, 0.000,
  0.000, 0.000, 0.000, 0.000,
  /* OCT 1 */
  0.000, 0.000, 0.000, 0.000,
  0.000, 0.000, 0.000, 0.000,
  0.000, 0.750, 1.125, 1.500,
  1.875, 2.250, 2.625, 3.000,
  /* OCT 2 */
  0.000, 0.000, 0.000, 0.000,
  0.000, 1.125, 1.875, 2.625,
  3.000, 3.750, 4.125, 4.500,
  4.875, 5.250, 5.625, 6.000,
  /* OCT 3 */
  0.000, 0.000, 0.000, 1.875,
  3.000, 4.125, 4.875, 5.625,
  6.000, 6.750, 7.125, 7.500,
  7.875, 8.250, 8.625, 9.000,
  /* OCT 4 */
  0.000, 0.000, 3.000, 4.875,
  6.000, 7.125, 7.875, 8.625,
  9.000, 9.750, 10.125, 10.500,
  10.875, 11.250, 11.625, 12.000,
  /* OCT 5 */
  0.000, 3.000, 6.000, 7.875,
  9.000, 10.125, 10.875, 11.625,
  12.000, 12.750, 13.125, 13.500,
  13.875, 14.250, 14.625, 15.000,
  /* OCT 6 */
  0.000, 6.000, 9.000, 10.875,
  12.000, 13.125, 13.875, 14.625,
  15.000, 15.750, 16.125, 16.500,
  16.875, 17.250, 17.625, 18.000,
  /* OCT 7 */
  0.000, 9.000, 12.000, 13.875,
  15.000, 16.125, 16.875, 17.625,
  18.000, 18.750, 19.125, 19.500,
  19.875, 20.250, 20.625, 21.000,
];

/* sustain level table (3db per step) */
/* 0 - 15: 0, 3, 6, 9,12,15,18,21,24,27,30,33,36,39,42,93 (dB)*/
const SL_TABLE_SEED = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 31];

const TL_MAX = EG_ENT * 2; /* limit(tl + ksr + envelope) + sinwave */

/* multiple table */
const MUL_TABLE = Uint32Array.of(
  /* 1/2, 1, 2, 3, 4, 5, 6, 7, 8, 9,10,11,12,13,14,15 */
  1, 2, 4, 6, 8, 10, 12, 14,
  16, 18, 20, 20, 24, 24, 30, 30,
);

/* dummy attack / decay rate ( when rate == 0 ) */
const RATE_0 = new Int32Array(16);

// The tables shared by all chips, built on first use.
/** @type {Uint32Array} */ let KSL_TABLE;
/** @type {Int32Array} */ let SL_TABLE;
/* TotalLevel : 48 24 12  6  3 1.5 0.75 (dB) */
/* TL_TABLE[ 0      to TL_MAX          ] : plus  section */
/* TL_TABLE[ TL_MAX to TL_MAX+TL_MAX-1 ] : minus section */
/** @type {Int32Array} */ let TL_TABLE;
/* offsets into TL_TABLE with sinwave output offset; four waveforms of SIN_ENT entries each */
/** @type {Int32Array} */ let SIN_TABLE;
/* LFO tables */
/** @type {Int32Array} */ let AMS_TABLE;
/** @type {Int32Array} */ let VIB_TABLE;
/* envelope output curve table: attack + decay + OFF */
/** @type {Int32Array} */ let ENV_CURVE;

/* --------------------- rebuild tables ------------------- */
function OPLBuildTables() {
  KSL_TABLE = new Uint32Array(8 * 16);
  for (let i = 0; i < KSL_TABLE_SEED.length; i++) KSL_TABLE[i] = Math.trunc(KSL_TABLE_SEED[i] / (EG_STEP / 2));

  SL_TABLE = new Int32Array(16);
  for (let i = 0; i < SL_TABLE_SEED.length; i++) {
    SL_TABLE[i] = Math.trunc(SL_TABLE_SEED[i] * ((3 / EG_STEP) * (1 << ENV_BITS))) + EG_DST;
  }
}

/* ---------- generic table initialize ---------- */
function OPLOpenTable() {
  if (TL_TABLE) return;
  OPLBuildTables();

  TL_TABLE = new Int32Array(TL_MAX * 2);
  SIN_TABLE = new Int32Array(SIN_ENT * 4);
  AMS_TABLE = new Int32Array(AMS_ENT * 2);
  VIB_TABLE = new Int32Array(VIB_ENT * 2);

  /* make total level table */
  for (let t = 0; t < EG_ENT - 1; t++) {
    const rate = ((1 << TL_BITS) - 1) / Math.pow(10.0, EG_STEP * t / 20); /* dB -> voltage */
    TL_TABLE[t] = Math.trunc(rate);
    TL_TABLE[TL_MAX + t] = -TL_TABLE[t];
  }
  /* fill volume off area */
  for (let t = EG_ENT - 1; t < TL_MAX; t++) {
    TL_TABLE[t] = TL_TABLE[TL_MAX + t] = 0;
  }

  /* make sinwave table (total level offet) */
  /* degree 0 = degree 180                   = off */
  SIN_TABLE[0] = SIN_TABLE[SIN_ENT / 2] = EG_ENT - 1;
  for (let s = 1; s <= SIN_ENT / 4; s++) {
    let pom = Math.sin(2 * Math.PI * s / SIN_ENT); /* sin     */
    pom = 20 * Math.log10(1 / pom); /* decibel */
    const j = Math.trunc(pom / EG_STEP); /* TL_TABLE steps */

    /* degree 0   -  90    , degree 180 -  90 : plus section */
    SIN_TABLE[s] = SIN_TABLE[SIN_ENT / 2 - s] = j;
    /* degree 180 - 270    , degree 360 - 270 : minus section */
    SIN_TABLE[SIN_ENT / 2 + s] = SIN_TABLE[SIN_ENT - s] = TL_MAX + j;
  }
  for (let s = 0; s < SIN_ENT; s++) {
    SIN_TABLE[SIN_ENT * 1 + s] = s < (SIN_ENT / 2) ? SIN_TABLE[s] : EG_ENT;
    SIN_TABLE[SIN_ENT * 2 + s] = SIN_TABLE[s % (SIN_ENT / 2)];
    SIN_TABLE[SIN_ENT * 3 + s] = (Math.floor(s / (SIN_ENT / 4)) & 1) ? EG_ENT : SIN_TABLE[SIN_ENT * 2 + s];
  }

  ENV_CURVE = new Int32Array(2 * EG_ENT + 1);
  /* envelope counter -> envelope output table */
  for (let i = 0; i < EG_ENT; i++) {
    /* ATTACK curve */
    const pom = Math.pow((EG_ENT - 1 - i) / EG_ENT, 8) * EG_ENT;
    ENV_CURVE[i] = Math.trunc(pom);
    /* DECAY ,RELEASE curve */
    ENV_CURVE[(EG_DST >> ENV_BITS) + i] = i;
  }
  /* off */
  ENV_CURVE[EG_OFF >> ENV_BITS] = EG_ENT - 1;
  /* make LFO ams table */
  for (let i = 0; i < AMS_ENT; i++) {
    const pom = (1.0 + Math.sin(2 * Math.PI * i / AMS_ENT)) / 2; /* sin */
    AMS_TABLE[i] = Math.trunc((1.0 / EG_STEP) * pom); /* 1dB   */
    AMS_TABLE[AMS_ENT + i] = Math.trunc((4.8 / EG_STEP) * pom); /* 4.8dB */
  }
  /* make LFO vibrate table */
  for (let i = 0; i < VIB_ENT; i++) {
    /* 100cent = 1seminote = 6% ?? */
    const pom = VIB_RATE * 0.06 * Math.sin(2 * Math.PI * i / VIB_ENT); /* +-100sect step */
    VIB_TABLE[i] = Math.trunc(VIB_RATE + (pom * 0.07)); /* +- 7cent */
    VIB_TABLE[VIB_ENT + i] = Math.trunc(VIB_RATE + (pom * 0.14)); /* +-14cent */
  }
}

/* ---------- OPL one of slot  ---------- */
class OPL_SLOT {
  constructor() {
    this.TL = 0; /* total level     :TL << 8             */
    this.TLL = 0; /* adjusted now TL                      */
    this.KSR = 0; /* key scale rate  :(shift down bit)    */
    this.AR = RATE_0; /* attack rate table                    */
    this.ARo = 0; /* attack rate     :offset AR<<2        */
    this.DR = RATE_0; /* decay rate table                     */
    this.DRo = 0; /* decay rate      :offset DR<<2        */
    this.SL = 0; /* sustain level   :SL_TABLE[SL]        */
    this.RR = RATE_0; /* release rate table                   */
    this.RRo = 0; /* release rate    :offset RR<<2        */
    this.ksl = 0; /* keyscale level  :(shift down bits)   */
    this.ksr = 0; /* key scale rate  :kcode>>KSR          */
    this.mul = 0; /* multiple        :ML_TABLE[ML]        */
    this.Cnt = 0; /* frequency count (uint32)             */
    this.Incr = 0; /* frequency step (uint32)              */

    /* envelope generator state */
    this.eg_typ = 0; /* envelope type flag                   */
    this.evm = ENV_MOD_RR; /* envelope phase                       */
    this.evc = 0; /* envelope counter                     */
    this.eve = 0; /* envelope counter end point           */
    this.evs = 0; /* envelope counter step                */
    this.evsa = 0; /* envelope step for AR :AR[ksr]        */
    this.evsd = 0; /* envelope step for DR :DR[ksr]        */
    this.evsr = 0; /* envelope step for RR :RR[ksr]        */

    /* LFO */
    this.ams = 0; /* ams flag                            */
    this.vib = 0; /* vibrate flag                        */
    /* wave selector: offset of the waveform in SIN_TABLE */
    this.wavetable = 0;
  }
}

/* ---------- OPL one of channel  ---------- */
class OPL_CH {
  constructor() {
    this.SLOT = [new OPL_SLOT(), new OPL_SLOT()];
    this.CON = 0; /* connection type                     */
    this.FB = 0; /* feed back       :(shift down bit)   */
    this.op1_out0 = 0; /* slot1 output for selfeedback        */
    this.op1_out1 = 0;

    /* phase generator state */
    this.block_fnum = 0; /* block+fnum                          */
    this.kcode = 0; /* key code        : KeyScaleCode      */
    this.fc = 0; /* Freq. Increment base                */
    this.ksl_base = 0; /* KeyScaleLevel Base step             */
    this.keyon = 0; /* key on/off flag                     */
  }
}

/* work table: the state of the chip being updated (the statics of the C code) */
let outd = 0;
let ams = 0;
let vib = 0;
let feedback2 = 0; /* connect for SLOT 2 */

/* ----- key on  ----- */
function OPL_KEYON(SLOT) {
  /* sin wave restart */
  SLOT.Cnt = 0;
  /* set attack */
  SLOT.evm = ENV_MOD_AR;
  SLOT.evs = SLOT.evsa;
  SLOT.evc = EG_AST;
  SLOT.eve = EG_AED;
}

/* ----- key off ----- */
function OPL_KEYOFF(SLOT) {
  if (SLOT.evm > ENV_MOD_RR) {
    /* set envelope counter from envleope output */
    // (ScummVM's workaround for a key off right after a key on: jump to the end of the release curve)
    if (SLOT.evm === ENV_MOD_AR && SLOT.evc === EG_AST) SLOT.evc = EG_DED;
    else if (!(SLOT.evc & EG_DST)) SLOT.evc = EG_DST;
    SLOT.eve = EG_DED;
    SLOT.evs = SLOT.evsr;
    SLOT.evm = ENV_MOD_RR;
  }
}

/* ---------- calcrate Envelope Generator & Phase Generator ---------- */
/* return : envelope output */
function OPL_CALC_SLOT(SLOT) {
  /* calcrate envelope generator */
  if ((SLOT.evc += SLOT.evs) >= SLOT.eve) {
    switch (SLOT.evm) {
      case ENV_MOD_AR: /* ATTACK -> DECAY1 */
        /* next DR */
        SLOT.evm = ENV_MOD_DR;
        SLOT.evc = EG_DST;
        SLOT.eve = SLOT.SL;
        SLOT.evs = SLOT.evsd;
        break;
      case ENV_MOD_DR: /* DECAY -> SL or RR */
        SLOT.evc = SLOT.SL;
        SLOT.eve = EG_DED;
        if (SLOT.eg_typ) {
          SLOT.evs = 0;
        } else {
          SLOT.evm = ENV_MOD_RR;
          SLOT.evs = SLOT.evsr;
        }
        break;
      case ENV_MOD_RR: /* RR -> OFF */
        SLOT.evc = EG_OFF;
        SLOT.eve = EG_OFF + 1;
        SLOT.evs = 0;
        break;
      default:
        break;
    }
  }
  /* calcrate envelope */
  return SLOT.TLL + ENV_CURVE[SLOT.evc >> ENV_BITS] + (SLOT.ams ? ams : 0);
}

/* ---------- frequency counter for operater update ---------- */
function CALC_FCSLOT(CH, SLOT) {
  /* frequency step counter */
  SLOT.Incr = Math.imul(CH.fc, SLOT.mul) >>> 0;
  const ksr = CH.kcode >> SLOT.KSR;

  if (SLOT.ksr !== ksr) {
    SLOT.ksr = ksr;
    /* attack , decay rate recalcration */
    SLOT.evsa = SLOT.AR[SLOT.ARo + ksr];
    SLOT.evsd = SLOT.DR[SLOT.DRo + ksr];
    SLOT.evsr = SLOT.RR[SLOT.RRo + ksr];
  }
  SLOT.TLL = SLOT.TL + (CH.ksl_base >>> SLOT.ksl);
}

/* operator output calcrator */
function OP_OUT(SLOT, env, con) {
  return TL_TABLE[SIN_TABLE[SLOT.wavetable + (((SLOT.Cnt + con) >>> SIN_SHIFT) & SIN_MASK)] + env];
}

/* phase generator step */
function PG(SLOT) {
  if (SLOT.vib) SLOT.Cnt = (SLOT.Cnt + (Math.imul(SLOT.Incr, vib) >>> VIB_RATE_SHIFT)) >>> 0;
  else SLOT.Cnt = (SLOT.Cnt + SLOT.Incr) >>> 0;
}

/* ---------- calcrate one of channel ---------- */
function OPL_CALC_CH(CH) {
  feedback2 = 0;
  /* SLOT 1 */
  let SLOT = CH.SLOT[SLOT1];
  let env_out = OPL_CALC_SLOT(SLOT);
  if (env_out < EG_ENT - 1) {
    /* PG */
    PG(SLOT);
    /* connection */
    let out;
    if (CH.FB) {
      const feedback1 = (CH.op1_out0 + CH.op1_out1) >> CH.FB;
      CH.op1_out1 = CH.op1_out0;
      out = CH.op1_out0 = OP_OUT(SLOT, env_out, feedback1);
    } else {
      out = OP_OUT(SLOT, env_out, 0);
    }
    if (CH.CON) outd += out;
    else feedback2 += out;
  } else {
    CH.op1_out1 = CH.op1_out0;
    CH.op1_out0 = 0;
  }
  /* SLOT 2 */
  SLOT = CH.SLOT[SLOT2];
  env_out = OPL_CALC_SLOT(SLOT);
  if (env_out < EG_ENT - 1) {
    /* PG */
    PG(SLOT);
    /* connection */
    outd += OP_OUT(SLOT, env_out, feedback2);
  }
}

/* ---------- calcrate rhythm block ---------- */
function OPL_CALC_RH(OPL, CH) {
  // WHITE_NOISE_db 6.0: bit * (WHITE_NOISE_db / EG_STEP) = bit * EG_ENT / 16
  const whitenoise = OPL.getRandomBit() * (EG_ENT >> 4);

  /* BD : same as FM serial mode and output level is large */
  feedback2 = 0;
  /* SLOT 1 */
  let SLOT = CH[6].SLOT[SLOT1];
  let env_out = OPL_CALC_SLOT(SLOT);
  if (env_out < EG_ENT - 1) {
    /* PG */
    PG(SLOT);
    /* connection */
    if (CH[6].FB) {
      const feedback1 = (CH[6].op1_out0 + CH[6].op1_out1) >> CH[6].FB;
      CH[6].op1_out1 = CH[6].op1_out0;
      feedback2 = CH[6].op1_out0 = OP_OUT(SLOT, env_out, feedback1);
    } else {
      feedback2 = OP_OUT(SLOT, env_out, 0);
    }
  } else {
    feedback2 = 0;
    CH[6].op1_out1 = CH[6].op1_out0;
    CH[6].op1_out0 = 0;
  }
  /* SLOT 2 */
  SLOT = CH[6].SLOT[SLOT2];
  env_out = OPL_CALC_SLOT(SLOT);
  if (env_out < EG_ENT - 1) {
    /* PG */
    PG(SLOT);
    /* connection */
    outd += OP_OUT(SLOT, env_out, feedback2) * 2;
  }

  // SD  (17) = mul14[fnum7] + white noise
  // TAM (15) = mul15[fnum8]
  // TOP (18) = fnum6(mul18[fnum8]+whitenoise)
  // HH  (14) = fnum7(mul18[fnum8]+whitenoise) + white noise
  const SLOT7_1 = CH[7].SLOT[SLOT1];
  const SLOT7_2 = CH[7].SLOT[SLOT2];
  const SLOT8_1 = CH[8].SLOT[SLOT1];
  const SLOT8_2 = CH[8].SLOT[SLOT2];
  const env_sd = OPL_CALC_SLOT(SLOT7_2) + whitenoise;
  const env_tam = OPL_CALC_SLOT(SLOT8_1);
  const env_top = OPL_CALC_SLOT(SLOT8_2);
  const env_hh = OPL_CALC_SLOT(SLOT7_1) + whitenoise;

  /* PG */
  if (SLOT7_1.vib) SLOT7_1.Cnt = (SLOT7_1.Cnt + (Math.imul(SLOT7_1.Incr, vib) >>> (VIB_RATE_SHIFT - 1))) >>> 0;
  else SLOT7_1.Cnt = (SLOT7_1.Cnt + 2 * SLOT7_1.Incr) >>> 0;
  if (SLOT7_2.vib) SLOT7_2.Cnt = (SLOT7_2.Cnt + (Math.imul(CH[7].fc, vib) >>> (VIB_RATE_SHIFT - 3))) >>> 0;
  else SLOT7_2.Cnt = (SLOT7_2.Cnt + (CH[7].fc * 8)) >>> 0;
  if (SLOT8_1.vib) SLOT8_1.Cnt = (SLOT8_1.Cnt + (Math.imul(SLOT8_1.Incr, vib) >>> VIB_RATE_SHIFT)) >>> 0;
  else SLOT8_1.Cnt = (SLOT8_1.Cnt + SLOT8_1.Incr) >>> 0;
  if (SLOT8_2.vib) SLOT8_2.Cnt = (SLOT8_2.Cnt + (Math.imul(Math.imul(CH[8].fc, 3), vib) >>> (VIB_RATE_SHIFT - 4))) >>> 0;
  else SLOT8_2.Cnt = (SLOT8_2.Cnt + (CH[8].fc * 48)) >>> 0;

  const tone8 = OP_OUT(SLOT8_2, whitenoise, 0);

  /* SD */
  if (env_sd < EG_ENT - 1) outd += OP_OUT(SLOT7_1, env_sd, 0) * 8;
  /* TAM */
  if (env_tam < EG_ENT - 1) outd += OP_OUT(SLOT8_1, env_tam, 0) * 2;
  /* TOP-CY */
  if (env_top < EG_ENT - 1) outd += OP_OUT(SLOT7_2, env_top, tone8) * 2;
  /* HH */
  if (env_hh < EG_ENT - 1) outd += OP_OUT(SLOT7_2, env_hh, tone8) * 2;
}

/** OPL state: one virtual YM3812 (the C code's FM_OPL and the functions that take one). */
export class FM_OPL {
  /**
   * @param {number} type OPL_TYPE_YM3812 or OPL_TYPE_YM3526
   * @param {number} clock master clock (Hz)
   * @param {number} rate sampling rate (Hz)
   */
  constructor(type, clock, rate) {
    OPLOpenTable();
    this.type = type; /* chip type                         */
    this.clock = clock; /* master clock  (Hz)                */
    this.rate = rate; /* sampling rate (Hz)                */
    this.freqbase = 0; /* frequency base                    */
    this.TimerBase = 0; /* Timer base time (==sampling time) */
    this.address = 0; /* address register                  */
    this.status = 0; /* status flag                       */
    this.statusmask = 0; /* status mask                       */
    this.mode = 0; /* Reg.08 : CSM , notesel,etc.       */

    /* Timer */
    this.T = [0, 0]; /* timer counter                     */
    this.st = [0, 0]; /* timer enable                      */

    /* FM channel slots */
    this.max_ch = 9; /* maximum channel                   */
    /** @type {OPL_CH[]} */
    this.P_CH = [];
    for (let i = 0; i < this.max_ch; i++) this.P_CH.push(new OPL_CH());

    /* Rhythm sention */
    this.rhythm = 0; /* Rhythm mode , key flag */

    /* time tables */
    this.AR_TABLE = new Int32Array(76); /* atttack rate tables               */
    this.DR_TABLE = new Int32Array(76); /* decay rate tables                 */
    this.FN_TABLE = new Uint32Array(1024); /* fnumber -> increment counter      */

    /* LFO */
    this.ams_table = 0; /* offset into AMS_TABLE */
    this.vib_table = 0; /* offset into VIB_TABLE */
    this.amsCnt = 0;
    this.amsIncr = 0;
    this.vibCnt = 0;
    this.vibIncr = 0;

    /* wave selector enable flag */
    this.wavesel = 0;

    /* white noise for the rhythm section */
    this._rnd = 0x2545f491;

    /* init grobal tables */
    this.OPL_initalize();

    /* reset chip */
    this.OPLResetChip();
  }

  /** One bit of white noise (a xorshift generator with a fixed seed; ScummVM uses Common::RandomSource). */
  getRandomBit() {
    let x = this._rnd;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this._rnd = x;
    return (x >>> 16) & 1;
  }

  /* ----------- initialize time tabls ----------- */
  init_timetables(ARRATE, DRRATE) {
    /* make attack rate & decay rate tables */
    for (let i = 0; i < 4; i++) this.AR_TABLE[i] = this.DR_TABLE[i] = 0;
    for (let i = 4; i <= 60; i++) {
      let rate = this.freqbase; /* frequency rate */
      if (i < 60) rate *= 1.0 + (i & 3) * 0.25; /* b0-1 : x1 , x1.25 , x1.5 , x1.75 */
      rate *= 1 << ((i >> 2) - 1); /* b2-5 : shift bit */
      rate *= EG_ENT << ENV_BITS;
      this.AR_TABLE[i] = rate / ARRATE;
      this.DR_TABLE[i] = rate / DRRATE;
    }
    for (let i = 60; i < 76; i++) {
      this.AR_TABLE[i] = EG_AED - 1;
      this.DR_TABLE[i] = this.DR_TABLE[60];
    }
  }

  /* ---------- opl initialize ---------- */
  OPL_initalize() {
    /* frequency base */
    this.freqbase = this.rate ? (this.clock / this.rate) / 72 : 0;
    /* Timer base time */
    this.TimerBase = 1.0 / (this.clock / 72.0);
    /* make time tables */
    this.init_timetables(OPL_ARRATE, OPL_DRRATE);
    /* make fnumber -> increment counter table */
    for (let fn = 0; fn < 1024; fn++) {
      this.FN_TABLE[fn] = this.freqbase * fn * FREQ_RATE * (1 << 7) / 2;
    }
    /* LFO freq.table */
    this.amsIncr = this.rate ? Math.trunc(AMS_ENT * 2 ** AMS_SHIFT / this.rate * 3.7 * (this.clock / 3600000)) : 0;
    this.vibIncr = this.rate ? Math.trunc(VIB_ENT * 2 ** VIB_SHIFT / this.rate * 6.4 * (this.clock / 3600000)) : 0;
  }

  /* set multi,am,vib,EG-TYP,KSR,mul */
  set_mul(slot, v) {
    const CH = this.P_CH[slot >> 1];
    const SLOT = CH.SLOT[slot & 1];

    SLOT.mul = MUL_TABLE[v & 0x0f];
    SLOT.KSR = (v & 0x10) ? 0 : 2;
    SLOT.eg_typ = (v & 0x20) >> 5;
    SLOT.vib = (v & 0x40);
    SLOT.ams = (v & 0x80);
    CALC_FCSLOT(CH, SLOT);
  }

  /* set ksl & tl */
  set_ksl_tl(slot, v) {
    const CH = this.P_CH[slot >> 1];
    const SLOT = CH.SLOT[slot & 1];
    const ksl = v >> 6; /* 0 / 1.5 / 3 / 6 db/OCT */

    SLOT.ksl = ksl ? 3 - ksl : 31;
    SLOT.TL = Math.trunc((v & 0x3f) * (0.75 / EG_STEP)); /* 0.75db step */

    if (!(this.mode & 0x80)) { /* not CSM latch total level */
      SLOT.TLL = SLOT.TL + (CH.ksl_base >>> SLOT.ksl);
    }
  }

  /* set attack rate & decay rate  */
  set_ar_dr(slot, v) {
    const CH = this.P_CH[slot >> 1];
    const SLOT = CH.SLOT[slot & 1];
    const ar = v >> 4;
    const dr = v & 0x0f;

    SLOT.AR = ar ? this.AR_TABLE : RATE_0;
    SLOT.ARo = ar ? ar << 2 : 0;
    SLOT.evsa = SLOT.AR[SLOT.ARo + SLOT.ksr];
    if (SLOT.evm === ENV_MOD_AR) SLOT.evs = SLOT.evsa;

    SLOT.DR = dr ? this.DR_TABLE : RATE_0;
    SLOT.DRo = dr ? dr << 2 : 0;
    SLOT.evsd = SLOT.DR[SLOT.DRo + SLOT.ksr];
    if (SLOT.evm === ENV_MOD_DR) SLOT.evs = SLOT.evsd;
  }

  /* set sustain level & release rate */
  set_sl_rr(slot, v) {
    const CH = this.P_CH[slot >> 1];
    const SLOT = CH.SLOT[slot & 1];
    const sl = v >> 4;
    const rr = v & 0x0f;

    SLOT.SL = SL_TABLE[sl];
    if (SLOT.evm === ENV_MOD_DR) SLOT.eve = SLOT.SL;
    SLOT.RR = this.DR_TABLE;
    SLOT.RRo = rr << 2;
    SLOT.evsr = SLOT.RR[SLOT.RRo + SLOT.ksr];
    if (SLOT.evm === ENV_MOD_RR) SLOT.evs = SLOT.evsr;
  }

  /* ---------- write a OPL registers ---------- */
  OPLWriteReg(r, v) {
    let CH;
    let slot;
    let block_fnum;

    switch (r & 0xe0) {
      case 0x00: /* 00-1f:control */
        switch (r & 0x1f) {
          case 0x01:
            /* wave selector enable */
            if (this.type & OPL_TYPE_WAVESEL) {
              this.wavesel = v & 0x20;
              if (!this.wavesel) {
                /* preset compatible mode */
                for (let c = 0; c < this.max_ch; c++) {
                  this.P_CH[c].SLOT[SLOT1].wavetable = 0;
                  this.P_CH[c].SLOT[SLOT2].wavetable = 0;
                }
              }
            }
            return;
          case 0x02: /* Timer 1 */
            this.T[0] = (256 - v) * 4;
            break;
          case 0x03: /* Timer 2 */
            this.T[1] = (256 - v) * 16;
            return;
          case 0x04: /* IRQ clear / mask and Timer enable */
            if (v & 0x80) { /* IRQ flag clear */
              this.status &= ~0x7f;
            } else { /* set IRQ mask ,timer enable*/
              /* IRQRST,T1MSK,t2MSK,EOSMSK,BRMSK,x,ST2,ST1 */
              this.status &= ~(v & 0x78);
              this.statusmask = ((~v) & 0x78) | 0x01;
              this.st[1] = (v >> 1) & 1;
              this.st[0] = v & 1;
            }
            return;
          default:
            break;
        }
        break;
      case 0x20: /* am,vib,ksr,eg type,mul */
        slot = slot_array[r & 0x1f];
        if (slot === -1) return;
        this.set_mul(slot, v);
        return;
      case 0x40:
        slot = slot_array[r & 0x1f];
        if (slot === -1) return;
        this.set_ksl_tl(slot, v);
        return;
      case 0x60:
        slot = slot_array[r & 0x1f];
        if (slot === -1) return;
        this.set_ar_dr(slot, v);
        return;
      case 0x80:
        slot = slot_array[r & 0x1f];
        if (slot === -1) return;
        this.set_sl_rr(slot, v);
        return;
      case 0xa0:
        switch (r) {
          case 0xbd: {
            /* amsep,vibdep,r,bd,sd,tom,tc,hh */
            const rkey = this.rhythm ^ v;
            this.ams_table = v & 0x80 ? AMS_ENT : 0;
            this.vib_table = v & 0x40 ? VIB_ENT : 0;
            this.rhythm = v & 0x3f;
            if (this.rhythm & 0x20) {
              /* BD key on/off */
              if (rkey & 0x10) {
                if (v & 0x10) {
                  this.P_CH[6].op1_out0 = this.P_CH[6].op1_out1 = 0;
                  OPL_KEYON(this.P_CH[6].SLOT[SLOT1]);
                  OPL_KEYON(this.P_CH[6].SLOT[SLOT2]);
                } else {
                  OPL_KEYOFF(this.P_CH[6].SLOT[SLOT1]);
                  OPL_KEYOFF(this.P_CH[6].SLOT[SLOT2]);
                }
              }
              /* SD key on/off */
              if (rkey & 0x08) {
                if (v & 0x08) OPL_KEYON(this.P_CH[7].SLOT[SLOT2]);
                else OPL_KEYOFF(this.P_CH[7].SLOT[SLOT2]);
              }
              /* TAM key on/off */
              if (rkey & 0x04) {
                if (v & 0x04) OPL_KEYON(this.P_CH[8].SLOT[SLOT1]);
                else OPL_KEYOFF(this.P_CH[8].SLOT[SLOT1]);
              }
              /* TOP-CY key on/off */
              if (rkey & 0x02) {
                if (v & 0x02) OPL_KEYON(this.P_CH[8].SLOT[SLOT2]);
                else OPL_KEYOFF(this.P_CH[8].SLOT[SLOT2]);
              }
              /* HH key on/off */
              if (rkey & 0x01) {
                if (v & 0x01) OPL_KEYON(this.P_CH[7].SLOT[SLOT1]);
                else OPL_KEYOFF(this.P_CH[7].SLOT[SLOT1]);
              }
            }
            return;
          }
          default:
            break;
        }
        /* keyon,block,fnum */
        if ((r & 0x0f) > 8) return;
        CH = this.P_CH[r & 0x0f];
        if (!(r & 0x10)) { /* a0-a8 */
          block_fnum = (CH.block_fnum & 0x1f00) | v;
        } else { /* b0-b8 */
          const keyon = (v >> 5) & 1;
          block_fnum = ((v & 0x1f) << 8) | (CH.block_fnum & 0xff);
          if (CH.keyon !== keyon) {
            if ((CH.keyon = keyon)) {
              CH.op1_out0 = CH.op1_out1 = 0;
              OPL_KEYON(CH.SLOT[SLOT1]);
              OPL_KEYON(CH.SLOT[SLOT2]);
            } else {
              OPL_KEYOFF(CH.SLOT[SLOT1]);
              OPL_KEYOFF(CH.SLOT[SLOT2]);
            }
          }
        }
        /* update */
        if (CH.block_fnum !== block_fnum) {
          const blockRv = 7 - (block_fnum >> 10);
          const fnum = block_fnum & 0x3ff;
          CH.block_fnum = block_fnum;
          CH.ksl_base = KSL_TABLE[block_fnum >> 6];
          CH.fc = this.FN_TABLE[fnum] >>> blockRv;
          CH.kcode = CH.block_fnum >> 9;
          if ((this.mode & 0x40) && (CH.block_fnum & 0x100)) CH.kcode |= 1;
          CALC_FCSLOT(CH, CH.SLOT[SLOT1]);
          CALC_FCSLOT(CH, CH.SLOT[SLOT2]);
        }
        return;
      case 0xc0: {
        /* FB,C */
        if ((r & 0x0f) > 8) return;
        CH = this.P_CH[r & 0x0f];
        const feedback = (v >> 1) & 7;
        CH.FB = feedback ? (8 + 1) - feedback : 0;
        CH.CON = v & 1;
        return;
      }
      case 0xe0: /* wave type */
        slot = slot_array[r & 0x1f];
        if (slot === -1) return;
        CH = this.P_CH[slot >> 1];
        if (this.wavesel) {
          CH.SLOT[slot & 1].wavetable = (v & 0x03) * SIN_ENT;
        }
        return;
      default:
        break;
    }
  }

  /* ---------- update one of chip ----------- */
  /**
   * @param {Int16Array} buffer
   * @param {number} length
   * @param {number} [offset] index of the first sample to write
   */
  YM3812UpdateOne(buffer, length, offset = 0) {
    let amsCnt = this.amsCnt;
    let vibCnt = this.vibCnt;
    const rhythm = this.rhythm & 0x20;
    const S_CH = this.P_CH;
    const amsIncr = this.amsIncr;
    const vibIncr = this.vibIncr;
    const ams_table = this.ams_table;
    const vib_table = this.vib_table;
    const R_CH = rhythm ? 6 : 9;
    for (let i = 0; i < length; i++) {
      /*            channel A         channel B         channel C      */
      /* LFO */
      amsCnt = (amsCnt + amsIncr) >>> 0;
      vibCnt = (vibCnt + vibIncr) >>> 0;
      ams = AMS_TABLE[ams_table + (amsCnt >>> AMS_SHIFT)];
      vib = VIB_TABLE[vib_table + (vibCnt >>> VIB_SHIFT)];
      outd = 0;
      /* FM part */
      for (let c = 0; c < R_CH; c++) OPL_CALC_CH(S_CH[c]);
      /* Rhythm part */
      if (rhythm) OPL_CALC_RH(this, S_CH);
      /* limit check */
      const data = outd > OPL_MAXOUT ? OPL_MAXOUT : outd < OPL_MINOUT ? OPL_MINOUT : outd;
      /* store to sound buffer */
      buffer[offset + i] = data >> OPL_OUTSB;
    }

    this.amsCnt = amsCnt;
    this.vibCnt = vibCnt;
  }

  /* ---------- reset a chip ---------- */
  OPLResetChip() {
    /* reset chip */
    this.mode = 0; /* normal mode */
    this.status &= ~0x7f;
    /* reset with register write */
    this.OPLWriteReg(0x01, 0); /* wabesel disable */
    this.OPLWriteReg(0x02, 0); /* Timer1 */
    this.OPLWriteReg(0x03, 0); /* Timer2 */
    this.OPLWriteReg(0x04, 0); /* IRQ mask clear */
    for (let i = 0xff; i >= 0x20; i--) this.OPLWriteReg(i, 0);
    /* reset OPerator parameter */
    for (let c = 0; c < this.max_ch; c++) {
      const CH = this.P_CH[c];
      for (let s = 0; s < 2; s++) {
        /* wave table */
        CH.SLOT[s].wavetable = 0;
        CH.SLOT[s].evc = EG_OFF;
        CH.SLOT[s].eve = EG_OFF + 1;
        CH.SLOT[s].evs = 0;
      }
    }
  }

  /* ---------- YM3812 I/O interface ---------- */
  OPLWrite(a, v) {
    if (!(a & 1)) { /* address port */
      this.address = v & 0xff;
    } else { /* data port */
      this.OPLWriteReg(this.address, v);
    }
    return this.status >> 7;
  }

  OPLRead(a) {
    if (!(a & 1)) { /* status port */
      return this.status & (this.statusmask | 0x80);
    }
    return 0;
  }
}

/** We need to emulate one YM3812 chip. */
export function makeAdLibOPL(rate) {
  return new FM_OPL(OPL_TYPE_YM3812, 3579545, rate);
}

/**
 * The OPL chip as the sound drivers use it (ScummVM's OPL::OPL interface): register writes through the
 * address / data ports, and sample generation. Keeps a copy of the registers so the chip can be rebuilt for
 * another sample rate, and so tests can look at what was written.
 */
export class OPL {
  /** @param {number} [sampleRate] */
  constructor(sampleRate = 44100) {
    this._rate = sampleRate;
    /** @type {FM_OPL|null} */
    this._opl = null;
    /** The last value written to each register. */
    this.registers = new Uint8Array(256);
    this._written = new Uint8Array(256);
    /** When set, called with (register, value) for every register write. */
    this.onWrite = null;
  }

  /** Creates the chip. @returns {boolean} */
  init() {
    this._opl = makeAdLibOPL(this._rate);
    this.registers.fill(0);
    this._written.fill(0);
    return true;
  }

  reset() {
    this._opl.OPLResetChip();
    this.registers.fill(0);
    this._written.fill(0);
  }

  /**
   * A write to an I/O port: an even address selects the register, an odd one writes its value.
   * @param {number} a port (0x388 / 0x389, or 0x220 / 0x221)
   * @param {number} v
   */
  write(a, v) {
    if (a & 1) this.writeReg(this._opl.address, v);
    else this._opl.address = v & 0xff;
  }

  writeReg(r, v) {
    r &= 0xff;
    v &= 0xff;
    this.registers[r] = v;
    this._written[r] = 1;
    if (this.onWrite) this.onWrite(r, v);
    this._opl.OPLWriteReg(r, v);
  }

  isStereo() { return false; }
  getSampleRate() { return this._rate; }

  /**
   * Rebuilds the chip for another sample rate, keeping the register contents. Sounding notes start over.
   * @param {number} rate
   */
  setSampleRate(rate) {
    if (rate === this._rate || !(rate > 0)) return;
    this._rate = rate;
    if (!this._opl) return;
    this._opl = makeAdLibOPL(rate);
    const replay = (r) => { if (this._written[r]) this._opl.OPLWriteReg(r, this.registers[r]); };
    for (let r = 0; r < 0xb0; r++) replay(r);
    for (let r = 0xb9; r < 0x100; r++) replay(r);
    for (let r = 0xb0; r <= 0xb8; r++) replay(r); // key on last, with the operators set up
  }

  /**
   * Renders mono samples.
   * @param {Int16Array} buffer
   * @param {number} length
   * @param {number} [offset]
   */
  generateSamples(buffer, length, offset = 0) {
    this._opl.YM3812UpdateOne(buffer, length, offset);
  }
}
