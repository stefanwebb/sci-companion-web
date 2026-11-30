// The PCjr / Tandy 3-voice driver and the PC speaker driver: port of ScummVM's
// engines/sci/sound/drivers/pcjr.cpp (SoundHWChannel and its three kinds, MidiDriver_PCJr, MidiPlayer_PCJr,
// MidiPlayer_PCSpeaker). Square waves with the SN76496's 2 dB volume steps.
//
// ScummVM's driver calls the music code from inside its sample generation (every 1/60 s of samples). Here
// the engine tick does that: SciMusic.onTick(), then onTimer() below (the envelopes), then generateSamples().

import { SciVersion } from '../../sci-version.js';
import {
  MidiPlayer, MusicType, ResourceType, SCI_MIDI_SET_POLYPHONY, SCI_MIDI_CHANNEL_NOTES_OFF, SCI_MIDI_CHANNEL_SOUND_OFF,
} from './mididriver.js';

const SCI_PCJR_BASE_NOTE = 129; // A10
const SCI_PCJR_BASE_OCTAVE = 10; // A10, as I said

const clip = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

class SoundHWChannel {
  /** @param {MidiDriver_PCJr} drv the driver: frequency and volume tables, master volume, output rate */
  constructor(drv) {
    this._drv = drv;
    this._envCount2 = 0;
    this._baseReset();
  }

  _baseReset() {
    this._partMapping = this._note = 0xff;
    this._ctrlVolume = this._velocity = 0;
    this._envVolume = 0;
    this._envAttn = 0;
    this._envState = this._envCount = 0;
    this._freqCount = 0;
    this._smpAmplitude = 0;
    this._curSample = 0;
    this._pitchBend = 0;
    this._pbDiv = 0;
  }

  reset() { this._baseReset(); }
  updateChannelVolume() {}
  processEnvelope() {}

  recalcSample() {
    const freq = this.getFrequency();
    const outputRate = this._drv._outputRate;

    if (freq === 0) {
      this._curSample = 0;
      return;
    }

    this._freqCount += freq;

    while (this._freqCount >= (outputRate << 1)) this._freqCount -= (outputRate << 1);

    if (this._freqCount - freq < 0) {
      // Unclean rising edge
      const l = this._smpAmplitude << 1;
      this._curSample = ~this._smpAmplitude + Math.trunc((l * this._freqCount) / freq);
    } else if (this._freqCount >= outputRate && this._freqCount - freq < outputRate) {
      // Unclean falling edge
      const l = this._smpAmplitude << 1;
      this._curSample = this._smpAmplitude - Math.trunc((l * (this._freqCount - outputRate)) / freq);
    } else if (this._freqCount < outputRate) {
      this._curSample = this._smpAmplitude;
    } else {
      this._curSample = ~this._smpAmplitude;
    }
  }

  setPart(number) { this._partMapping = number; }

  noteOn(note, velocity) {} // eslint-disable-line no-unused-vars
  noteOff(sustain) {} // eslint-disable-line no-unused-vars

  chanOff() {
    this._note = 0xff;
    this._envState = 0;
    this._envAttn = 0;
    this._envVolume = 0;
    this._envCount = 0;
  }

  sustainOff() {}

  pitchBend(pb) {
    this._pitchBend = Math.trunc(((pb < 0x2000) ? -(0x2000 - pb) : pb - 0x2000) / this._pbDiv);
  }

  setVolume(volume) { this._ctrlVolume = volume; }

  currentSample() { return this._curSample; }
  isMappedToPart(part) { return this._partMapping === part; }
  hasNote(note) { return this._note === note; }
  isPlaying() { return this._note !== 0xff; }
  isSustained() { return false; }
  getDuration() { return 0; }

  getFrequency() {
    if (this._note === 0xff) return 0;

    const halftoneDelta = (this._note - SCI_PCJR_BASE_NOTE) * 4 + this._pitchBend;
    const octDiff = Math.trunc((halftoneDelta + SCI_PCJR_BASE_OCTAVE * 48) / 48) - SCI_PCJR_BASE_OCTAVE;
    const halftoneIndex = (halftoneDelta + (48 * 100)) % 48;
    const freq = octDiff <= 0 ? Math.trunc(this._drv._freqTable[halftoneIndex] / (1 << (-octDiff))) : this._drv._freqTable[halftoneIndex];

    return freq;
  }
}

class SoundChannel_PCSpeaker extends SoundHWChannel {
  reset() {
    this._baseReset();
    this._pbDiv = 171;
    this.updateChannelVolume();
  }

  updateChannelVolume() {
    // The PC speaker has a fixed volume level. The original will turn it off if the volume is zero
    // or otherwise turn it on. We just use the PCJr volume table for the master volume, so that our
    // volume controls still work.
    this._smpAmplitude = this._drv._smpVolTable[15 - this._drv._masterVolume];
  }

  noteOn(note, velocity) { // eslint-disable-line no-unused-vars
    this._note = note;
  }

  noteOff() {
    this.chanOff();
  }
}

const envTableAT = Int8Array.of(0, -2, -3, -2, -1, 0, 127);
const envTableRL = Uint8Array.of(1, 1, 1, 2, 2, 3, 3, 4, 4, 6, 6, 7, 8, 9, 10, 11, 12, 127);

class SoundChannel_PCJr_SCI0 extends SoundHWChannel {
  reset() {
    this._baseReset();
    this._ctrlVolume = 96;
    this._pbDiv = 171;
    this.updateChannelVolume();
  }

  updateChannelVolume() {
    const veloAttn = 3 - (this._velocity >> 5);
    const volAttn = 15 - (this._ctrlVolume >> 3);
    let attn = volAttn + veloAttn + this._envVolume;
    if (attn >= 15) {
      attn = 15;
      if (this._envState >= 2) this.chanOff();
    } else if (attn < 0) {
      attn = 0;
    }
    attn = clip(attn + (15 - this._drv._masterVolume), volAttn, 15);
    this._smpAmplitude = this._drv._smpVolTable[attn];
  }

  processEnvelope() {
    switch (this._envState) {
      case 1:
        this.envAT();
        break;
      case 2:
        this.envST();
        break;
      case 3:
        this.envRL();
        break;
      default:
        break;
    }
  }

  noteOn(note, velocity) {
    this._note = note;
    this._velocity = velocity;
    this._envState = 1;
    this._envCount = 0;
    this.envAT();
  }

  noteOff() {
    this._envState = 3;
    this._envCount = 0;
    this.envRL();
  }

  envAT() {
    const c = this._envCount++;
    if (envTableAT[c] === 127) {
      this._envState++;
      this._envCount = 0;
      this._envCount2 = 20;
      this.envST();
    } else {
      // The original makes a signed check whether the table value is negative. If negative, it will put
      // zero, if zero or positive it will put the table value. Since the table is all zero or negative,
      // it will always be zero.
      this._envVolume = this._envAttn = 0;
      this.updateChannelVolume();
    }
  }

  envST() {
    if (!this._envCount2 || --this._envCount2) return;
    this._envVolume = ++this._envAttn;
    this._envCount2 = 20;
    this.updateChannelVolume();
  }

  envRL() {
    const c = Math.min(this._envCount++, envTableRL.length - 1);
    this._envVolume = (envTableRL[c] === 127) ? 15 : this._envAttn + envTableRL[c];
    this.updateChannelVolume();
  }
}

const veloTable = Uint8Array.of(0x01, 0x03, 0x06, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0c, 0x0d, 0x0d, 0x0e, 0x0e, 0x0e, 0x0f, 0x0f);

class SoundChannel_PCJr_SCI1 extends SoundHWChannel {
  constructor(drv) {
    super(drv);
    this._duration = 0;
    this._releaseDuration = 0;
    this._sustain = 0;
    this._release = 0;
    /** offset of the instrument's envelope in the driver's instrument data, or -1 */
    this._envData = -1;
  }

  reset() {
    this._baseReset();
    this._duration = this._releaseDuration = 0;
    this._sustain = this._release = 0;
    this._ctrlVolume = this._envVolume = 15;
    this._envData = -1;
    this._pbDiv = 170;
    this.updateChannelVolume();
  }

  updateChannelVolume() {
    const velo = this._velocity ? veloTable[this._velocity >> 3] : 0;
    const vol = this._ctrlVolume ? Math.max(1, this._ctrlVolume >> 3) : 0;
    let tl = Math.trunc(Math.trunc(vol * velo / 15) * this._envVolume / 15) * this._drv._masterVolume;
    if (tl > 0 && tl < 15) tl = 15;
    const attn = 15 - Math.trunc(tl / 15);
    this._smpAmplitude = this._drv._smpVolTable[clip(attn, 0, 15)];
  }

  processEnvelope() {
    ++this._duration;
    if (this._release) ++this._releaseDuration;
    this.processInstrument();
    this.updateChannelVolume();
  }

  noteOn(note, velocity) {
    this._note = note;
    this._velocity = velocity;
    this._envState = 0;
    this._envCount = 0;
    this._duration = 0;
    this._releaseDuration = 0;
    this._release = 0;
    this._sustain = 0;

    const drv = this._drv;
    this._envData = drv._instrumentOffsets ? drv._instrumentOffsets[drv._program[this._partMapping] & 0x7f] : -1;
  }

  noteOff(sustain) {
    if (sustain) this._sustain = 1;
    else this._release = 1;
  }

  chanOff() {
    super.chanOff();
    this._duration = 0;
    this._releaseDuration = 0;
    this._sustain = 0;
    this._release = 0;
  }

  sustainOff() {
    this._sustain = 0;
    this._release = 1;
  }

  isSustained() { return this._sustain !== 0; }
  getDuration() { return this._releaseDuration ? (this._releaseDuration + 0x8000) & 0xffff : this._duration; }

  processInstrument() {
    if (this._envCount === 0xfe) {
      if (this._release) this._envCount = 0;
      else return;
    }

    if (this._envCount === 0) {
      const data = this._drv._instrumentData;
      const a = this._envData >= 0 && data ? (data[this._envData + (this._envState << 1)] ?? 0xff) : 0xff;
      if (a === 0xff) {
        this.chanOff();
        this._envCount = 0;
      } else {
        this._envCount = data[this._envData + (this._envState << 1) + 1] ?? 0;
        this._envVolume = a;
        ++this._envState;
      }
    } else {
      --this._envCount;
    }
  }
}

export class MidiDriver_PCJr {
  /**
   * @param {number} version a SciVersion
   * @param {boolean} pcsMode true for the PC speaker (one voice, fixed volume)
   */
  constructor(version, pcsMode) {
    this._version = version;
    this._pcsMode = pcsMode;
    this._numChannels = pcsMode ? 1 : 3;
    this._masterVolume = 0;
    this._outputRate = 44100;
    /** @type {Uint16Array|null} */
    this._instrumentOffsets = null;
    /** @type {Uint8Array|null} */
    this._instrumentData = null;
    this._isOpen = false;

    this._smpVolTable = new Uint16Array(16);
    const full = Math.trunc((32767 & ~this._numChannels) / this._numChannels);
    for (let i = 0; i < 15; ++i) { // The last entry is left at zero.
      this._smpVolTable[i] = full / Math.pow(10.0, i / 10.0);
    }

    this._freqTable = new Uint16Array(48);
    for (let i = 0; i < 48; ++i) this._freqTable[i] = Math.pow(2, (288 + i) / 48.0) * 440.0;

    this._chanMapping = new Uint8Array(16);
    this._chanMissing = new Uint8Array(16);
    this._program = new Uint8Array(16);
    this._sustain = new Uint8Array(16);

    /** @type {SoundHWChannel[]} */
    this._channels = [];
    for (let i = 0; i < this._numChannels; ++i) {
      if (pcsMode) this._channels.push(new SoundChannel_PCSpeaker(this));
      else if (version <= SciVersion.V0_LATE) this._channels.push(new SoundChannel_PCJr_SCI0(this));
      else this._channels.push(new SoundChannel_PCJr_SCI1(this));
    }
  }

  send(b) {
    const command = b & 0xff;
    const op1 = (b >> 8) & 0xff;
    const op2 = (b >> 16) & 0xff;
    const part = command & 0x0f;

    switch (command & 0xf0) {
      case 0x80:
        this.noteOff(part, op1);
        break;
      case 0x90:
        if (!op2) this.noteOff(part, op1);
        else this.noteOn(part, op1, op2);
        break;
      case 0xb0:
        this.controlChange(part, op1, op2);
        break;
      case 0xc0:
        this.programChange(part, op1);
        break;
      case 0xe0:
        this.pitchBend(part, (op1 & 0x7f) | ((op2 & 0x7f) << 7));
        break;
      default:
        break; // Unused MIDI command
    }
  }

  getMasterVolume() { return this._masterVolume; }

  setMasterVolume(value) {
    this._masterVolume = value;
    for (let i = 0; i < this._numChannels; ++i) this._channels[i].updateChannelVolume();
  }

  initTrack(header) {
    if (!this._isOpen || this._version > SciVersion.V0_LATE) return;

    const caps = header[0];
    if (caps !== 0 && caps !== 2) return;

    for (let i = 0; i < this._numChannels; ++i) this._channels[i].reset();

    if (this._version === SciVersion.V0_EARLY) {
      // One byte per channel after the digital sample flag. (ScummVM reads the byte of the NEXT channel
      // here, an off-by-one that maps the voices to the wrong parts; the AdLib driver and
      // SoundResource::getChannelFilterMask read the same header from byte 1.)
      const chanFlag = this._pcsMode ? 0x04 : 0x02;
      for (let i = 0, numAssigned = 0; i < 16 && numAssigned < this._numChannels; ++i) {
        const f = header[1 + i] ?? 0;
        if ((!(f & 8) || (f & 1)) && (f & chanFlag)) this._channels[numAssigned++].setPart(i);
      }
    } else {
      // Two bytes per channel: voice count, play mask
      const chanFlag = this._pcsMode ? 0x20 : 0x10;
      for (let i = 0, numAssigned = 0; i < 16 && numAssigned < this._numChannels; ++i) {
        const f = header[2 + i * 2] ?? 0;
        if (f & chanFlag) this._channels[numAssigned++].setPart(i);
      }
    }
  }

  /**
   * @param {{ find(type: number, number: number): Uint8Array|null }} resMan
   * @returns {number} 0 when ready
   */
  open(resMan) {
    if (this._isOpen) return 0;

    this._masterVolume = 15;
    for (let i = 0; i < this._numChannels; i++) this._channels[i].reset();

    if (this._version > SciVersion.V0_LATE && !this._pcsMode) {
      const resource = resMan.find(ResourceType.Patch, 101);
      if (!resource) return -1;
      if (!this.loadInstruments(resource)) return -1;
    }

    this._isOpen = true;

    return 0;
  }

  close() {
    this._isOpen = false;
  }

  isOpen() { return this._isOpen; }

  loadInstruments(resource) {
    const instrumentOffsets = new Uint16Array(128);

    let readPos = 0;
    for (let i = 0; i < 128; ++i) {
      const inOffset = ((resource[readPos] ?? 0) | ((resource[readPos + 1] ?? 0) << 8)) - 0x100;
      if (inOffset < 0) return false; // Error reading instrument patch resource
      instrumentOffsets[i] = inOffset;
      readPos += 2;
    }

    const instrumentData = new Uint8Array(770);

    let writePos = 0;
    for (let i = 0; i < 40; ++i) {
      for (let b = 0; writePos < 770 && b !== 0xff;) {
        b = resource[readPos++] ?? 0xff;
        instrumentData[writePos++] = b;
      }
    }

    this._instrumentOffsets = instrumentOffsets;
    this._instrumentData = instrumentData;

    return true;
  }

  noteOn(part, note, velocity) {
    if (this._pcsMode) {
      if (!this._channels[0].isMappedToPart(part)) return;
      this._channels[0].chanOff();
      if (note >= 24 && note <= 119) this._channels[0].noteOn(note, velocity);
      return;
    } else if (this._version > SciVersion.V0_LATE) {
      if (note < 21 || note > 116) return;

      for (let i = 0; i < this._numChannels; ++i) {
        if (!this._channels[i].isMappedToPart(part) || !this._channels[i].hasNote(note)) continue;
        this._channels[i].chanOff();
        this._channels[i].noteOn(note, velocity);
        return;
      }
    } else if (note === 0 || note === 1) {
      return;
    }

    const c = this.allocateChannel(part);
    if (c !== 0xff) this._channels[c].noteOn(note, velocity);
  }

  noteOff(part, note) {
    for (let i = 0; i < this._numChannels; ++i) {
      if (!this._channels[i].isMappedToPart(part) || !this._channels[i].hasNote(note)) continue;
      this._channels[i].noteOff(this._sustain[part]);
    }
  }

  controlChange(part, controller, value) {
    switch (controller) {
      case 7:
        for (let i = 0; i < this._numChannels; ++i) {
          if (this._channels[i].isMappedToPart(part)) this._channels[i].setVolume(value);
        }
        break;
      case 64:
        this.controlChangeSustain(part, value);
        break;
      case SCI_MIDI_SET_POLYPHONY:
        this.controlChangePolyphony(part, value);
        break;
      case SCI_MIDI_CHANNEL_NOTES_OFF:
      case SCI_MIDI_CHANNEL_SOUND_OFF:
        for (let i = 0; i < this._numChannels; ++i) {
          if (this._channels[i].isMappedToPart(part)) this._channels[i].chanOff();
        }
        break;
      default:
        break;
    }
  }

  programChange(part, program) {
    if (this._version > SciVersion.V0_LATE && !this._pcsMode) this._program[part] = program;
  }

  pitchBend(part, value) {
    for (let i = 0; i < this._numChannels; ++i) {
      if (this._channels[i].isMappedToPart(part)) this._channels[i].pitchBend(value);
    }
  }

  controlChangeSustain(part, sus) {
    if (this._version <= SciVersion.V0_LATE || this._pcsMode) return;

    this._sustain[part] = sus;
    if (sus) return;

    for (let i = 0; i < this._numChannels; ++i) {
      if (this._channels[i].isMappedToPart(part) && this._channels[i].isSustained()) this._channels[i].sustainOff();
    }
  }

  controlChangePolyphony(part, numChan) {
    if (this._version <= SciVersion.V0_LATE) return;

    if (this._pcsMode) {
      if (numChan === 0 || !this._channels[0].isMappedToPart(part)) this._channels[0].chanOff();
      this._channels[0].setPart(numChan ? part : 0xff);
      return;
    }

    let numAssigned = 0;
    for (let i = 0; i < this._numChannels; ++i) {
      if (this._channels[i].isMappedToPart(part)) numAssigned++;
    }

    numAssigned += this._chanMissing[part];
    if (numAssigned < numChan) {
      this.addChannels(part, numChan - numAssigned);
    } else if (numAssigned > numChan) {
      this.dropChannels(part, numAssigned - numChan);
      this.assignFreeChannels(part);
    }
  }

  addChannels(part, num) {
    for (let i = 0; i < this._numChannels; ++i) {
      if (!this._channels[i].isMappedToPart(0xff)) continue;
      this._channels[i].setPart(part);

      if (this._channels[i].isPlaying()) this._channels[i].chanOff();

      if (!--num) break;
    }
    this._chanMissing[part] += num;
  }

  dropChannels(part, num) {
    if (this._chanMissing[part] === num) {
      this._chanMissing[part] = 0;
      return;
    } else if (this._chanMissing[part] > num) {
      this._chanMissing[part] -= num;
      return;
    }

    num -= this._chanMissing[part];
    this._chanMissing[part] = 0;

    for (let i = 0; i < this._numChannels; i++) {
      if (!this._channels[i].isMappedToPart(part) || this._channels[i].isPlaying()) continue;
      this._channels[i].setPart(0xff);
      if (!--num) return;
    }

    do {
      let oldest = 0;
      let dropCh = 0;
      for (let i = 0; i < this._numChannels; i++) {
        if (!this._channels[i].isMappedToPart(part)) continue;

        const ct = this._channels[i].getDuration();

        if (ct >= oldest) {
          dropCh = i;
          oldest = ct;
        }
      }

      this._channels[dropCh].chanOff();
      this._channels[dropCh].setPart(0xff);
    } while (--num > 0);
  }

  assignFreeChannels(part) {
    let freeChan = 0;
    for (let i = 0; i < this._numChannels; i++) {
      if (this._channels[i].isMappedToPart(0xff)) freeChan++;
    }

    if (!freeChan) return;

    for (let i = 0; i < 16; i++) {
      if (!this._chanMissing[i]) continue;
      if (this._chanMissing[i] < freeChan) {
        freeChan -= this._chanMissing[i];
        this.addChannels(part, this._chanMissing[i]);
        this._chanMissing[i] = 0;
      } else {
        this._chanMissing[i] -= freeChan;
        this.addChannels(part, this._chanMissing[i]);
        return;
      }
    }
  }

  allocateChannel(part) {
    let res = 0xff;
    if (this._version <= SciVersion.V0_LATE) {
      for (let i = 0; i < this._numChannels; ++i) {
        if (this._channels[i].isMappedToPart(part)) res = i;
      }
      return res;
    }

    let oldest = 0;
    let c = this._chanMapping[part];

    for (let loop = true; loop;) {
      c = (c + 1) % this._numChannels;
      if (c === this._chanMapping[part]) loop = false;

      if (!this._channels[c].isMappedToPart(part)) continue;

      if (!this._channels[c].isPlaying()) {
        this._chanMapping[part] = c;
        return c;
      }

      const ct = this._channels[c].getDuration();
      if (ct < oldest) continue;

      res = c;
      oldest = ct;
    }

    if (oldest !== 0) {
      this._chanMapping[part] = res;
      this._channels[res].chanOff();
    }

    return res;
  }

  /** The envelopes of the playing voices: once per 1/60 s (ScummVM's nextTick, after the music code ran). */
  nextTick() {
    for (let i = 0; i < this._numChannels; i++) {
      if (this._channels[i].isPlaying()) this._channels[i].processEnvelope();
    }
  }

  setSampleRate(rate) { this._outputRate = rate; }

  generateSamples(data, len) {
    for (let i = 0; i < len; i++) {
      let smp = 0;

      for (let chan = 0; chan < this._numChannels; chan++) {
        if (!this._channels[chan].isPlaying()) continue;
        this._channels[chan].recalcSample();
        smp += this._channels[chan].currentSample();
      }
      data[i] = smp;
    }
    return len;
  }
}

export class MidiPlayer_PCJr extends MidiPlayer {
  constructor(version, pcsMode = false) {
    super(version);
    this._driver = new MidiDriver_PCJr(version, pcsMode);
  }

  open(resMan) {
    this._driver.setSampleRate(this._sampleRate);
    return this._driver.open(resMan);
  }

  close() { this._driver.close(); }

  reloadPatch(resMan) {
    const resource = resMan.find(ResourceType.Patch, 101);
    if (resource && this._driver._instrumentData) this._driver.loadInstruments(resource);
  }

  send(b, firstOp, secondOp) {
    if (firstOp !== undefined) b = (b & 0xff) | ((firstOp & 0xff) << 8) | ((secondOp & 0xff) << 16);
    this._driver.send(b);
  }

  getPlayId() {
    switch (this._version) {
      case SciVersion.V0_EARLY:
        return 0x02;
      case SciVersion.V0_LATE:
        return 0x10;
      default:
        return 0x13;
    }
  }

  getPolyphony() { return 3; }
  hasRhythmChannel() { return false; }
  setVolume(volume) { this._driver.setMasterVolume(volume & 0xffff); }
  getVolume() { return this._driver.getMasterVolume(); }
  initTrack(header) { this._driver.initTrack(header); }
  onTimer() { this._driver.nextTick(); }
  getMusicType() { return MusicType.PCJr; }

  setSampleRate(rate) {
    super.setSampleRate(rate);
    this._driver.setSampleRate(rate);
  }

  generateSamples(buffer, length) { this._driver.generateSamples(buffer, length); }
}

export function MidiPlayer_PCJr_create(version) {
  return new MidiPlayer_PCJr(version, false);
}

export class MidiPlayer_PCSpeaker extends MidiPlayer_PCJr {
  constructor(version) {
    super(version, true);
  }

  getPlayId() {
    switch (this._version) {
      case SciVersion.V0_EARLY:
        return 0x04;
      case SciVersion.V0_LATE:
        return 0x20;
      default:
        return 0x12;
    }
  }

  getPolyphony() { return 1; }
  getMusicType() { return MusicType.PCSpeaker; }
}

export function MidiPlayer_PCSpeaker_create(version) {
  return new MidiPlayer_PCSpeaker(version);
}
