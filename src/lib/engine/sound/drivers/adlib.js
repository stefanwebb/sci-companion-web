// The AdLib (OPL2) music driver: port of ScummVM's MidiDriver_AdLib / MidiPlayer_AdLib
// (engines/sci/sound/drivers/adlib.cpp) on the OPL emulator in opl.js.
//
// Mono only: ScummVM's "stereo" mode drives two OPL2 chips, which no SCI DOS game was written for.

import { SciVersion } from '../../sci-version.js';
import { MidiPlayer, MIDI_CHANNELS, SCI_MIDI_CHANNEL_NOTES_OFF, MusicType, ResourceType } from './mididriver.js';
import { OPL } from './opl.js';

const kVoices = 9;
const kRhythmKeys = 62;

const registerOffset = Uint8Array.of(0x00, 0x01, 0x02, 0x08, 0x09, 0x0a, 0x10, 0x11, 0x12);

const velocityMap1 = Uint8Array.of(
  0x00, 0x0c, 0x0d, 0x0e, 0x0f, 0x11, 0x12, 0x13,
  0x14, 0x16, 0x17, 0x18, 0x1a, 0x1b, 0x1c, 0x1d,
  0x1f, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x2b, 0x2d, 0x2d, 0x2e,
  0x2f, 0x30, 0x31, 0x32, 0x32, 0x33, 0x34, 0x34,
  0x35, 0x36, 0x36, 0x37, 0x38, 0x38, 0x39, 0x3a,
  0x3b, 0x3b, 0x3b, 0x3c, 0x3c, 0x3c, 0x3d, 0x3d,
  0x3d, 0x3e, 0x3e, 0x3e, 0x3e, 0x3f, 0x3f, 0x3f,
);

const velocityMap2 = Uint8Array.of(
  0x00, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a,
  0x1b, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x21, 0x21,
  0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29,
  0x2a, 0x2b, 0x2c, 0x2d, 0x2e, 0x2f, 0x2f, 0x30,
  0x31, 0x32, 0x32, 0x33, 0x34, 0x34, 0x35, 0x36,
  0x36, 0x37, 0x38, 0x38, 0x39, 0x39, 0x3a, 0x3a,
  0x3b, 0x3b, 0x3b, 0x3c, 0x3c, 0x3c, 0x3d, 0x3d,
  0x3d, 0x3e, 0x3e, 0x3e, 0x3e, 0x3f, 0x3f, 0x3f,
);

// One octave with three pitch wheel positions after each note
const adlibFreq = Uint16Array.of(
  0x157, 0x15c, 0x161, 0x166, 0x16b, 0x171, 0x176, 0x17b,
  0x181, 0x186, 0x18c, 0x192, 0x198, 0x19e, 0x1a4, 0x1aa,
  0x1b0, 0x1b6, 0x1bd, 0x1c3, 0x1ca, 0x1d0, 0x1d7, 0x1de,
  0x1e5, 0x1ec, 0x1f3, 0x1fa, 0x202, 0x209, 0x211, 0x218,
  0x220, 0x228, 0x230, 0x238, 0x241, 0x249, 0x252, 0x25a,
  0x263, 0x26c, 0x275, 0x27e, 0x287, 0x290, 0x29a, 0x2a4,
);

const clip = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function makeChannel() {
  return {
    patch: 0, // Patch setting
    volume: 63, // Channel volume (0-63)
    pan: 64, // Pan setting (0-127, 64 is center)
    holdPedal: 0, // Hold pedal setting (0 to 63 is off, 127 to 64 is on)
    extraVoices: 0, // The number of additional voices this channel optimally needs
    pitchWheel: 8192, // Pitch wheel setting (0-16383, 8192 is center)
    lastVoice: 0, // Last voice used for this MIDI channel
    enableVelocity: false, // Enable velocity control (SCI0)
    voices: 0, // Number of voices currently used by this channel
    mappedVoices: 0, // Number of voices currently mapped to this channel
  };
}

function makeVoice() {
  return {
    channel: -1, // MIDI channel that is currently using this voice, or -1
    mappedChannel: -1, // MIDI channel that this voice is mapped to, or -1
    note: -1, // Currently playing MIDI note or -1
    patch: -1, // Currently playing patch or -1
    velocity: 0, // Note velocity
    isSustained: false, // Flag indicating a note that is being sustained by the hold pedal
    age: 0, // Age of the current note
  };
}

export class MidiDriver_AdLib {
  /** @param {number} version a SciVersion */
  constructor(version) {
    this._version = version;
    this._isSCI0 = version < SciVersion.V1_EARLY;
    this._playSwitch = true;
    this._masterVolume = 15;
    this._numVoiceMax = version === SciVersion.V0_EARLY ? 8 : kVoices;
    /** @type {Uint8Array|null} SCI1.1: the notes the rhythm keys play */
    this._rhythmKeyMap = null;
    /** @type {OPL|null} */
    this._opl = null;
    this._isOpen = false;
    this._sampleRate = 44100;
    this._channels = [];
    for (let i = 0; i < MIDI_CHANNELS; i++) this._channels.push(makeChannel());
    this._voices = [];
    for (let i = 0; i < kVoices; i++) this._voices.push(makeVoice());
    /** @type {object[]} the instruments (AdLibPatch: two operators and the modulator settings) */
    this._patches = [];
    /** @type {number[]} */
    this._voiceQueue = [];
  }

  openAdLib() {
    // Fill in the voice queue
    this._voiceQueue = [];
    for (let i = 0; i < kVoices; ++i) this._voiceQueue.push(i);

    this._opl = new OPL(this._sampleRate);
    this._opl.init();

    this.setRegister(0xbd, 0);
    this.setRegister(0x08, 0);
    this.setRegister(0x01, 0x20);

    this._isOpen = true;
    return 0;
  }

  close() {
    this._opl = null;
    this._rhythmKeyMap = null;
    this._isOpen = false;
  }

  isOpen() { return this._isOpen; }

  setVolume(volume) {
    this._masterVolume = volume;
    this.renewNotes(-1, true);
  }

  // MIDI messages can be found at https://web.archive.org/web/20120128110425/http://www.midi.org/techspecs/midimessages.php
  send(b) {
    const command = b & 0xf0;
    const channel = b & 0xf;
    const op1 = (b >> 8) & 0xff;
    const op2 = (b >> 16) & 0xff;

    switch (command) {
      case 0x80:
        this.noteOff(channel, op1);
        break;
      case 0x90:
        this.noteOn(channel, op1, op2);
        break;
      case 0xb0:
        switch (op1) {
          case 0x07:
            this._channels[channel].volume = op2 >> 1;
            this.renewNotes(channel, true);
            break;
          case 0x0a:
            this._channels[channel].pan = op2;
            this.renewNotes(channel, true);
            break;
          case 0x40:
            this._channels[channel].holdPedal = op2;
            if (op2 === 0) {
              for (let i = 0; i < kVoices; i++) {
                if ((this._voices[i].channel === channel) && this._voices[i].isSustained) this.voiceOff(i);
              }
            }
            break;
          case 0x4b:
            this.voiceMapping(channel, op2);
            break;
          case 0x4e:
            this._channels[channel].enableVelocity = op2 !== 0;
            break;
          case SCI_MIDI_CHANNEL_NOTES_OFF:
            for (let i = 0; i < kVoices; i++) {
              if ((this._voices[i].channel === channel) && (this._voices[i].note !== -1)) this.voiceOff(i);
            }
            break;
          default:
            break;
        }
        break;
      case 0xc0:
        this._channels[channel].patch = op1;
        break;
      // The original AdLib driver from sierra ignores aftertouch completely, so should we
      case 0xa0: // Polyphonic key pressure (aftertouch)
      case 0xd0: // Channel pressure (aftertouch)
        break;
      case 0xe0:
        this._channels[channel].pitchWheel = (op1 & 0x7f) | ((op2 & 0x7f) << 7);
        this.renewNotes(channel, true);
        break;
      default:
        break; // ADLIB: Unknown event
    }
  }

  initTrack(header) {
    if (!this._isOpen || !this._isSCI0) return;

    let readPos = 0;
    const caps = header[readPos++];
    if (caps !== 0 && (this._version === SciVersion.V0_EARLY || caps !== 2)) return;

    for (let i = 0; i < kVoices; ++i) {
      const v = this._voices[i];
      v.channel = v.mappedChannel = v.note = -1;
      v.isSustained = false;
      v.patch = 13;
      v.velocity = 0;
      v.age = 0;
    }

    let numVoices = 0;
    for (let i = 0; i < 16; ++i) {
      this._channels[i].patch = 13;
      this._channels[i].extraVoices = 0;
      this._channels[i].mappedVoices = 0;

      if (this._version === SciVersion.V0_LATE) {
        const num = (header[readPos++] ?? 0) & 0x7f;
        const flags = header[readPos++] ?? 0;
        if ((flags & 0x04) && num) this.assignVoices(i, num);
      } else {
        const val = header[readPos++] ?? 0;
        if (val & 0x01) {
          let num = val >> 4;
          if (!(val & 0x08) && num && num !== 0x0f) {
            while (num--) {
              if (numVoices >= this._numVoiceMax) continue;
              this._voices[numVoices++].mappedChannel = i;
              this._channels[i].mappedVoices++;
            }
          }
        }
        // else if (val & 0x08): control channel found
      }
    }
  }

  onTimer() {
    // Increase the age of the notes
    for (let i = 0; i < kVoices; i++) {
      if (this._voices[i].note !== -1) this._voices[i].age++;
    }
  }

  loadInstrument(ins) {
    const patch = { op: [{}, {}], mod: {} };

    // Set data for the operators
    for (let i = 0; i < 2; i++) {
      const op = i * 13;
      patch.op[i].kbScaleLevel = ins[op + 0] & 0x3;
      patch.op[i].frequencyMult = ins[op + 1] & 0xf;
      patch.op[i].attackRate = ins[op + 3] & 0xf;
      patch.op[i].sustainLevel = ins[op + 4] & 0xf;
      patch.op[i].envelopeType = ins[op + 5] ? 1 : 0;
      patch.op[i].decayRate = ins[op + 6] & 0xf;
      patch.op[i].releaseRate = ins[op + 7] & 0xf;
      patch.op[i].totalLevel = ins[op + 8] & 0x3f;
      patch.op[i].amplitudeMod = ins[op + 9] ? 1 : 0;
      patch.op[i].vibrato = ins[op + 10] ? 1 : 0;
      patch.op[i].kbScaleRate = ins[op + 11] ? 1 : 0;
    }
    patch.op[0].waveForm = ins[26] & 0x3;
    patch.op[1].waveForm = ins[27] & 0x3;

    // Set data for the modulator
    patch.mod.feedback = ins[2] & 0x7;
    patch.mod.algorithm = !ins[12]; // Flag is inverted

    this._patches.push(patch);
  }

  voiceMapping(channel, voices) {
    let curVoices = 0;

    for (let i = 0; i < this._numVoiceMax; i++) {
      if (this._voices[i].mappedChannel === channel) curVoices++;
    }

    curVoices += this._channels[channel].extraVoices;

    if (curVoices < voices) {
      this.assignVoices(channel, voices - curVoices);
    } else if (curVoices > voices) {
      this.releaseVoices(channel, curVoices - voices);
      this.donateVoices();
    }
  }

  assignVoices(channel, voices) {
    for (let i = 0; i < this._numVoiceMax; i++) {
      if (this._voices[i].mappedChannel === -1) {
        if (this._voices[i].note !== -1) this.voiceOff(i); // Late SCI1.1, stop note on unmapped channel
        this._voices[i].mappedChannel = channel;
        ++this._channels[channel].mappedVoices;
        if (--voices === 0) return;
      }
    }

    // This is already too advanced for SCI0...
    if (!this._isSCI0) this._channels[channel].extraVoices += voices;
  }

  releaseVoices(channel, voices) {
    if (this._channels[channel].extraVoices >= voices) {
      this._channels[channel].extraVoices -= voices;
      return;
    }

    voices -= this._channels[channel].extraVoices;
    this._channels[channel].extraVoices = 0;

    for (let i = 0; i < this._numVoiceMax; i++) {
      if ((this._voices[i].mappedChannel === channel) && (this._voices[i].note === -1)) {
        this._voices[i].mappedChannel = -1;
        --this._channels[channel].mappedVoices;
        if (--voices === 0) return;
      }
    }

    for (let i = 0; i < this._numVoiceMax; i++) {
      if (this._voices[i].mappedChannel === channel) {
        this.voiceOff(i);
        this._voices[i].mappedChannel = -1;
        --this._channels[channel].mappedVoices;
        if (--voices === 0) return;
      }
    }
  }

  donateVoices() {
    if (this._isSCI0) return;

    let freeVoices = 0;

    for (let i = 0; i < kVoices; i++) {
      if (this._voices[i].mappedChannel === -1) freeVoices++;
    }

    if (freeVoices === 0) return;

    for (let i = 0; i < MIDI_CHANNELS; i++) {
      if (this._channels[i].extraVoices >= freeVoices) {
        this.assignVoices(i, freeVoices);
        this._channels[i].extraVoices -= freeVoices;
        return;
      } else if (this._channels[i].extraVoices > 0) {
        this.assignVoices(i, this._channels[i].extraVoices);
        freeVoices -= this._channels[i].extraVoices;
        this._channels[i].extraVoices = 0;
      }
    }
  }

  renewNotes(channel, key) {
    for (let i = 0; i < kVoices; i++) {
      // Update all notes playing this channel
      if ((channel === -1) || (this._voices[i].channel === channel)) {
        if (this._voices[i].note !== -1) this.setNote(i, this._voices[i].note, key);
      }
    }
  }

  noteOn(channel, note, velocity) {
    if (velocity === 0) return this.noteOff(channel, note);

    velocity >>= 1;

    // Check for playable notes
    if ((note < 12) || (note > 107)) return;

    for (let i = 0; i < kVoices; i++) {
      if ((this._voices[i].channel === channel) && (this._voices[i].note === note)) {
        this.voiceOff(i);
        this.voiceOn(i, note, velocity);
        return;
      }
    }

    const voice = this._rhythmKeyMap ? this.findVoiceLateSci11(channel) : this.findVoice(channel);

    if (voice === -1) return; // failed to find free voice assigned to channel

    this.voiceOn(voice, note, velocity);
  }

  findVoice(channel) {
    let voice = -1;
    let oldestVoice = -1;
    let oldestAge = 0;

    // Try to find a voice assigned to this channel that is free (round-robin)
    for (let i = 0; i < kVoices; i++) {
      const v = (this._channels[channel].lastVoice + i + 1) % kVoices;

      if (this._voices[v].mappedChannel === channel) {
        if (this._voices[v].note === -1) {
          voice = v;
          this._voices[voice].channel = channel;
          break;
        }

        // We also keep track of the oldest note in case the search fails
        // Notes started in the current time slice will not be selected
        if (this._voices[v].age >= oldestAge) {
          oldestAge = this._voices[v].age;
          oldestVoice = v;
        }
      }
    }

    if (voice === -1) {
      if (!oldestAge) return -1;
      this.voiceOff(oldestVoice);
      voice = oldestVoice;
      this._voices[voice].channel = channel;
    }

    this._channels[channel].lastVoice = voice;

    return voice;
  }

  findVoiceLateSci11(channel) {
    // Search for unused voice
    for (const voice of this._voiceQueue) {
      if (this._voices[voice].note === -1 && this._voices[voice].patch === this._channels[channel].patch) {
        this._voices[voice].channel = channel;
        return voice;
      }
    }

    // Same as before, minus the program check
    for (const voice of this._voiceQueue) {
      if (this._voices[voice].note === -1) {
        this._voices[voice].channel = channel;
        return voice;
      }
    }

    // Search for channel with highest excess of voices
    let maxExceed = 0;
    let maxExceedChan = 0;
    for (let i = 0; i < MIDI_CHANNELS; ++i) {
      if (this._channels[i].voices > this._channels[i].mappedVoices) {
        const exceed = this._channels[i].voices - this._channels[i].mappedVoices;
        if (exceed > maxExceed) {
          maxExceed = exceed;
          maxExceedChan = i;
        }
      }
    }

    // Stop voice on channel with highest excess if possible, otherwise stop
    // note on this channel.
    const stopChan = (maxExceed > 0) ? maxExceedChan : channel;

    for (const voice of this._voiceQueue) {
      if (this._voices[voice].channel === stopChan) {
        this.voiceOff(voice);
        this._voices[voice].channel = channel;
        return voice;
      }
    }

    return -1;
  }

  queueMoveToBack(voice) {
    const i = this._voiceQueue.indexOf(voice);
    if (i !== -1) this._voiceQueue.splice(i, 1);
    this._voiceQueue.push(voice);
  }

  noteOff(channel, note) {
    for (let i = 0; i < kVoices; i++) {
      if ((this._voices[i].channel === channel) && (this._voices[i].note === note)) {
        if (this._channels[channel].holdPedal) this._voices[i].isSustained = true;
        else this.voiceOff(i);
        return;
      }
    }
  }

  voiceOn(voice, note, velocity) {
    const channel = this._voices[voice].channel;
    let patch = this._channels[channel].patch;

    this._voices[voice].age = 0;
    ++this._channels[channel].voices;
    this.queueMoveToBack(voice);

    if ((channel === 9) && this._rhythmKeyMap) {
      patch = clip(note, 27, 88) + 101;
    }

    // Set patch if different from current patch
    if (patch !== this._voices[voice].patch && this._playSwitch) this.setPatch(voice, patch);

    this._voices[voice].velocity = velocity;
    this.setNote(voice, note, true);
  }

  voiceOff(voice) {
    const channel = this._voices[voice].channel;

    this._voices[voice].isSustained = false;
    this.setNote(voice, this._voices[voice].note, false);
    this._voices[voice].note = -1;
    this._voices[voice].age = 0;
    this.queueMoveToBack(voice);
    if (channel >= 0) --this._channels[channel].voices; // (a voice that was mapped but never played has no channel)
  }

  setNote(voice, note, key) {
    const channel = this._voices[voice].channel;

    if ((channel === 9) && this._rhythmKeyMap) note = this._rhythmKeyMap[clip(note, 27, 88) - 27];

    this._voices[voice].note = note;

    let index = note << 2;
    let pitchWheel = channel >= 0 ? this._channels[channel].pitchWheel : 0x2000;
    let sign;

    if (pitchWheel === 0x2000) {
      pitchWheel = 0;
      sign = 0;
    } else if (pitchWheel > 0x2000) {
      pitchWheel -= 0x2000;
      sign = 1;
    } else {
      pitchWheel = 0x2000 - pitchWheel;
      sign = -1;
    }

    pitchWheel = Math.trunc(pitchWheel / 171);

    if (sign === 1) index += pitchWheel;
    else index -= pitchWheel;

    if (index > 0x1fc) index = 0x1fc; // Limit to max MIDI note (<< 2)

    if (index < 0) index = 0; // Not in SSCI

    const freq = adlibFreq[index % 48];

    this.setRegister(0xa0 + voice, freq & 0xff);

    let oct = Math.trunc(index / 48);
    if (oct > 0) --oct;

    if (oct > 7) oct = 7; // Not in SSCI

    this.setRegister(0xb0 + voice, ((key ? 1 : 0) << 5) | (oct << 2) | (freq >> 8));
    this.setVelocity(voice);
  }

  setVelocity(voice) {
    const patch = this._patches[this._voices[voice].patch];
    if (!patch) return; // a voice that never had an instrument set (sound switched off)
    const pan = this._channels[this._voices[voice].channel]?.pan ?? 64;
    this.setVelocityReg(registerOffset[voice] + 3, this.calcVelocity(voice, 1), patch.op[1].kbScaleLevel, pan);

    // In AM mode we need to set the level for both operators
    if (patch.mod.algorithm) this.setVelocityReg(registerOffset[voice], this.calcVelocity(voice, 0), patch.op[0].kbScaleLevel, pan);
  }

  calcVelocity(voice, op) {
    if (this._isSCI0) {
      let velocity = this._masterVolume;

      if (velocity > 0) velocity += 3;

      if (velocity > 15) velocity = 15;

      let insVelocity;
      if (this._channels[this._voices[voice].channel]?.enableVelocity) insVelocity = this._voices[voice].velocity;
      else insVelocity = 63 - this._patches[this._voices[voice].patch].op[op].totalLevel;

      // Note: Later SCI0 has a static table that is close to this formula, but not exactly the same.
      // Early SCI0 does (velocity * (insVelocity / 15))
      return Math.trunc(velocity * insVelocity / 15);
    }
    const oper = this._patches[this._voices[voice].patch].op[op];
    let velocity = (this._channels[this._voices[voice].channel]?.volume ?? 63) + 1;
    velocity = Math.trunc(velocity * (velocityMap1[this._voices[voice].velocity] + 1) / 64);
    velocity = Math.trunc(velocity * (this._masterVolume + 1) / 16);

    if (--velocity < 0) velocity = 0;

    return Math.trunc(velocityMap2[velocity] * (63 - oper.totalLevel) / 63);
  }

  setVelocityReg(regOffset, velocity, kbScaleLevel, pan) { // eslint-disable-line no-unused-vars
    if (!this._playSwitch) velocity = 0;

    this.setRegister(0x40 + regOffset, (kbScaleLevel << 6) | (63 - velocity));
  }

  setPatch(voice, patch) {
    if ((patch < 0) || (patch >= this._patches.length)) {
      // ADLIB: Invalid patch requested. Substitute instrument 0
      patch = 0;
    }

    this._voices[voice].patch = patch;
    const mod = this._patches[patch].mod;

    // Set the common settings for both operators
    this.setOperator(registerOffset[voice], this._patches[patch].op[0]);
    this.setOperator(registerOffset[voice] + 3, this._patches[patch].op[1]);

    // Set the additional settings for the modulator
    const algorithm = mod.algorithm ? 1 : 0;
    this.setRegister(0xc0 + voice, (mod.feedback << 1) | algorithm);
  }

  setOperator(reg, op) {
    this.setRegister(0x40 + reg, (op.kbScaleLevel << 6) | op.totalLevel);
    this.setRegister(0x60 + reg, (op.attackRate << 4) | op.decayRate);
    this.setRegister(0x80 + reg, (op.sustainLevel << 4) | op.releaseRate);
    this.setRegister(0x20 + reg, (op.amplitudeMod << 7) | (op.vibrato << 6)
      | (op.envelopeType << 5) | (op.kbScaleRate << 4) | op.frequencyMult);
    this.setRegister(0xe0 + reg, op.waveForm);
  }

  setRegister(reg, value) {
    this._opl.write(0x220, reg);
    this._opl.write(0x221, value);
  }

  playSwitch(play) {
    this._playSwitch = play;
    this.renewNotes(-1, play);
  }

  /**
   * Parses a patch.003 resource: 48, 96 or 190 instruments of 28 bytes.
   * @param {Uint8Array} data
   * @returns {boolean}
   */
  loadResource(data) {
    const size = data.length;
    if (size !== 1344 && size !== 2690 && size !== 5382) {
      throw new Error(`ADLIB: Unsupported patch format (${size} bytes)`);
    }

    this._patches = [];
    this._rhythmKeyMap = null;

    for (let i = 0; i < 48; i++) this.loadInstrument(data.subarray(28 * i, 28 * i + 28));

    if (size === 1344) {
      const dummy = new Uint8Array(28);

      // Only 48 instruments, add dummies
      for (let i = 0; i < 48; i++) this.loadInstrument(dummy);
    } else if (size === 2690) {
      for (let i = 48; i < 96; i++) this.loadInstrument(data.subarray(2 + (28 * i), 2 + (28 * i) + 28));
    } else {
      // SCI1.1 and later
      for (let i = 48; i < 190; i++) this.loadInstrument(data.subarray(28 * i, 28 * i + 28));

      this._rhythmKeyMap = data.slice(5320, 5320 + kRhythmKeys);
    }

    return true;
  }

  useRhythmChannel() { return this._rhythmKeyMap !== null; }

  getMasterVolume() { return this._masterVolume; }

  setSampleRate(rate) {
    this._sampleRate = rate;
    if (this._opl) this._opl.setSampleRate(rate);
  }

  generateSamples(buffer, length) {
    if (this._opl) this._opl.generateSamples(buffer, length);
    else buffer.fill(0, 0, length);
  }
}

/** Sizes of the versions of ADL.DRV that embed the sound bank (early SCI0 games have no patch.003). */
const ADL_DRV_SIZES = [5684, 5720, 5727];

export class MidiPlayer_AdLib extends MidiPlayer {
  constructor(soundVersion) {
    super(soundVersion);
    this._driver = new MidiDriver_AdLib(soundVersion);
  }

  /** The patch data: patch.003, or the sound bank inside ADL.DRV when the resource manager can read game files. */
  _findPatch(resMan) {
    const res = resMan.find(ResourceType.Patch, 3);
    if (res) return res;
    // Early SCI0 games have the sound bank embedded in the AdLib driver
    const f = resMan.readFile?.('ADL.DRV') ?? resMan.game?.readFile?.('ADL.DRV');
    if (f && ADL_DRV_SIZES.includes(f.length)) return f.subarray(0x45a, 0x45a + 1344);
    return null;
  }

  open(resMan) {
    // Load up the patch.003 file, parse out the instruments
    const res = this._findPatch(resMan);
    let ok = false;
    if (res) {
      try {
        ok = this._driver.loadResource(res);
      } catch {
        ok = false;
      }
    }

    if (!ok) return -1; // ADLIB: Failed to load patch.003

    this._driver.setSampleRate(this._sampleRate);
    return this._driver.openAdLib();
  }

  close() {
    this._driver.close();
  }

  reloadPatch(resMan) {
    const res = this._findPatch(resMan);
    if (!res) return;
    try {
      this._driver.loadResource(res);
    } catch {
      // keep playing with what could be read
    }
  }

  send(b, firstOp, secondOp) {
    if (firstOp !== undefined) b = (b & 0xff) | ((firstOp & 0xff) << 8) | ((secondOp & 0xff) << 16);
    this._driver.send(b);
  }

  getPlayId() {
    switch (this._version) {
      case SciVersion.V0_EARLY:
        return 0x09;
      case SciVersion.V0_LATE:
        return 0x04;
      default:
        return 0x00;
    }
  }

  getPolyphony() { return kVoices; }
  hasRhythmChannel() { return false; }
  setVolume(volume) { this._driver.setVolume(volume); }
  getVolume() { return this._driver.getMasterVolume(); }
  playSwitch(play) { this._driver.playSwitch(play); }
  initTrack(header) { this._driver.initTrack(header); }
  getLastChannel() { return this._driver.useRhythmChannel() ? 8 : 15; }
  onTimer() { this._driver.onTimer(); }
  getMusicType() { return MusicType.AdLib; }

  setSampleRate(rate) {
    super.setSampleRate(rate);
    this._driver.setSampleRate(rate);
  }

  generateSamples(buffer, length) { this._driver.generateSamples(buffer, length); }

  /** The OPL chip (its `registers` and `onWrite` hook are there for tests and debugging). */
  get opl() { return this._driver._opl; }
}

export function MidiPlayer_AdLib_create(soundVersion) {
  return new MidiPlayer_AdLib(soundVersion);
}
