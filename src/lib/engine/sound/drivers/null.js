// A driver that makes no sound but accepts everything. It stands in for another device (by default the
// AdLib card: same track of a sound resource, same number of voices, same channel range), so songs are
// sequenced exactly as they would be for that device. Used headless and in tests, where it can record the
// MIDI stream it is sent.

import { SciVersion } from '../../sci-version.js';
import { MidiPlayer, MusicType, ResourceType } from './mididriver.js';

const DEVICES = {
  adlib: { playId: [0x09, 0x04, 0x00], polyphony: 9 },
  pcjr: { playId: [0x02, 0x10, 0x13], polyphony: 3 },
  pcspeaker: { playId: [0x04, 0x20, 0x12], polyphony: 1 },
};

export class MidiPlayer_Null extends MidiPlayer {
  /**
   * @param {number} version a SciVersion
   * @param {{ emulate?: 'adlib'|'pcjr'|'pcspeaker', record?: boolean }} [options]
   *   emulate  the device whose tracks are played (default 'adlib')
   *   record   keep every message in `events` (default false)
   */
  constructor(version, { emulate = 'adlib', record = false } = {}) {
    super(version);
    if (!DEVICES[emulate]) throw new Error(`Unknown sound device "${emulate}" (use adlib, pcjr or pcspeaker)`);
    this._emulate = emulate;
    this._device = DEVICES[emulate];
    this._volume = 15;
    this._playSwitch = true;
    this._lastChannel = 15;
    /** Whether messages are recorded. */
    this.record = record;
    /**
     * The recorded stream, in the order received:
     *   { tick, status, op1, op2 }      a MIDI message (tick = number of onTimer() calls before it)
     *   { tick, type: 'initTrack', header }, { tick, type: 'volume', value }, { tick, type: 'playSwitch', value },
     *   { tick, type: 'reverb', value }, { tick, type: 'sysEx', data }
     * @type {object[]}
     */
    this.events = [];
    /** Number of onTimer() calls so far. */
    this.tick = 0;
  }

  open(resMan) {
    // The late SCI1.1 AdLib patch has a rhythm key map, which takes channel 9 (and up) out of the remapping.
    if (this._emulate === 'adlib') {
      const patch = resMan?.find?.(ResourceType.Patch, 3);
      this._lastChannel = patch && patch.length === 5382 ? 8 : 15;
    }
    return 0;
  }

  send(b, firstOp, secondOp) {
    if (firstOp !== undefined) b = (b & 0xff) | ((firstOp & 0xff) << 8) | ((secondOp & 0xff) << 16);
    if (this.record) this.events.push({ tick: this.tick, status: b & 0xff, op1: (b >> 8) & 0xff, op2: (b >> 16) & 0xff });
  }

  sysEx(data) {
    if (this.record) this.events.push({ tick: this.tick, type: 'sysEx', data: Uint8Array.from(data) });
  }

  getPlayId() {
    const ids = this._device.playId;
    if (this._version === SciVersion.V0_EARLY) return ids[0];
    if (this._version === SciVersion.V0_LATE) return ids[1];
    return ids[2];
  }

  getPolyphony() { return this._device.polyphony; }
  hasRhythmChannel() { return false; }
  getLastChannel() { return this._lastChannel; }

  setVolume(volume) {
    this._volume = volume;
    if (this.record) this.events.push({ tick: this.tick, type: 'volume', value: volume });
  }

  getVolume() { return this._volume; }

  setReverb(reverb) {
    if (this.record && reverb !== this._reverb) this.events.push({ tick: this.tick, type: 'reverb', value: reverb });
    this._reverb = reverb;
  }

  playSwitch(play) {
    this._playSwitch = play;
    if (this.record) this.events.push({ tick: this.tick, type: 'playSwitch', value: !!play });
  }

  initTrack(header) {
    if (this.record) this.events.push({ tick: this.tick, type: 'initTrack', header: Uint8Array.from(header) });
  }

  onTimer() { this.tick++; }

  getMusicType() { return MusicType.Null; }

  /** Forgets the recorded stream. */
  clear() { this.events = []; }

  /** The recorded MIDI messages only, as [tick, status, op1, op2] rows. */
  midiEvents() {
    return this.events.filter((e) => e.type === undefined).map((e) => [e.tick, e.status, e.op1, e.op2]);
  }
}

export function MidiPlayer_Null_create(version, options) {
  return new MidiPlayer_Null(version, options);
}
