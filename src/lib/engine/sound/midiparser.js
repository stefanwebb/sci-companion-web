// MidiParser_SCI: plays one song. Port of ScummVM's MidiParser_SCI (engines/sci/sound/midiparser_sci.cpp) and
// of the parts of its base class MidiParser (audio/midiparser.cpp) that SCI uses (one track, one subtrack, no
// hanging notes, no smart jump).
//
// An extended standard MIDI parser. Sierra used an extra channel (15) with special commands for extended
// functionality and animation syncing: cues, the loop point, hold, reverb.
//
// Sound drivers info (the track type each device plays in a SCI1 sound, from driver cmd0):
//   AdLib/SB  : track 0 , voices 9      MT-32     : track 12, voices 32
//   PC Speaker: track 18, voices 1      Tandy/PCjr: track 19, voices 3
//
// Time base. Song data counts in ticks of 1/60 s. The engine calls onTimer() (through SciMusic.onTick) once
// per tick with a timer rate of exactly one tick, so after k calls the song is at tick k and every event up
// to and including tick k was played. Three things differ from ScummVM to keep that exact:
//  - ScummVM's timer runs at the driver's rate (250 Hz for AdLib, 16666 us for PCjr) against 16667 us ticks.
//  - When a song loops (end of track with loops left, or a hold marker), ScummVM jumps and gives up the rest
//    of the timer slice, and it takes the loop point from the tick of the previously played event, which is
//    usually one tick early. Here the loop point is the tick of the loop marker itself and playing continues
//    there within the same call, so a loop neither loses nor gains a tick.
//  - jumpToTick() has an `inclusive` mode for resuming at a saved position (see there).

import { SciVersion, sciVersionName } from '../sci-version.js';
import { SCI_TICK_USEC } from './drivers/mididriver.js';

export const MUSIC_VOLUME_DEFAULT = 127;
export const MUSIC_VOLUME_MAX = 127;
export const MUSIC_MASTERVOLUME_DEFAULT = 15;
export const MUSIC_MASTERVOLUME_MAX = 15;

/** The value of `signal` when a sound has ended (ScummVM's SIGNAL_OFFSET). */
export const SIGNAL_OFFSET = 0xffff;

const nMidiParams = [2, 2, 2, 2, 1, 1, 2, 0];

// SciMidiCommands
const kSetSignalLoop = 0x7f;
const kEndOfTrack = 0xfc;
const kSetReverb = 0x50;
const kMidiHold = 0x52;
const kUpdateCue = 0x60;
const kResetOnPause = 0x4c;

/**
 * Maintains time and position state within a MIDI stream (ScummVM's Tracker, for a single subtrack).
 */
class Tracker {
  constructor() { this.clear(); }

  /** Clears all data; used by the constructor for initialization. */
  clear() {
    this._playTime = 0; // Current time in microseconds; may be in between event times
    this._playTick = 0; // Current MIDI tick; may be in between event ticks
    this._lastEventTime = 0; // The time, in microseconds, of the last event that was parsed
    this._lastEventTick = 0; // The tick at which the last parsed event occurs
    /** @type {number|null} index into the mixed data of the next event to be parsed */
    this._playPos = null;
    this._runningStatus = 0; // Cached MIDI command, for MIDI streams that rely on implied event codes
  }

  isTracking() { return this._playPos !== null; }
  stopTracking() { this._playPos = null; }

  copyFrom(other) {
    this._playTime = other._playTime;
    this._playTick = other._playTick;
    this._lastEventTime = other._lastEventTime;
    this._lastEventTick = other._lastEventTick;
    this._playPos = other._playPos;
    this._runningStatus = other._runningStatus;
  }

  clone() {
    const t = new Tracker();
    t.copyFrom(this);
    return t;
  }
}

/** Information on the next event in the MIDI stream (ScummVM's EventInfo). */
class EventInfo {
  constructor() { this.clear(); }

  clear() {
    this.start = 0; // Position in the MIDI stream where the event starts (the delta)
    this.delta = 0; // The number of ticks after the previous event that this event should occur
    this.event = 0; // Upper 4 bits are the command code, lower 4 bits are the MIDI channel. META: 0xFF, SysEx: 0xF0
    this.param1 = 0; // basic.param1
    this.param2 = 0; // basic.param2
    this.extType = 0; // ext.type: for META events, the META type
    this.extData = 0; // ext.data: for META and SysEx events, the position of the data
    this.length = 0; // For META and SysEx blocks, the length of the data
  }

  channel() { return this.event & 0x0f; }
  command() { return this.event >> 4; }

  copyFrom(o) {
    this.start = o.start;
    this.delta = o.delta;
    this.event = o.event;
    this.param1 = o.param1;
    this.param2 = o.param2;
    this.extType = o.extType;
    this.extData = o.extData;
    this.length = o.length;
  }

  clone() {
    const e = new EventInfo();
    e.copyFrom(this);
    return e;
  }
}

/** The generic part: ScummVM's MidiParser, reduced to what a SCI song needs. */
class MidiParser {
  constructor() {
    /** @type {import('./drivers/mididriver.js').MidiPlayer|null} */
    this._driver = null;
    this._timerRate = 0x4a0000;
    this._ppqn = 96;
    this._tempo = 500000;
    this._psecPerTick = 5208; // 500000 / 96
    this._numTracks = 0;
    this._activeTrack = 255;
    this._abortParse = false;
    this._jumpingToTick = false;
    this._doParse = true;
    this._pause = false;
    this._activeNotes = new Uint16Array(128); // Each uint16 is a bit mask for channels that have that note on
    /** @type {Uint8Array|null} the stream of the one track */
    this._data = null;
    this._position = new Tracker();
    this._nextEvent = new EventInfo();
    /** Tick of the event being processed (in onTimer and jumpToTick). */
    this._eventTick = 0;
    /** Set by a successful jumpToTick(); lets onTimer tell a loop from a stop. */
    this._jumped = false;
  }

  setMidiDriver(driver) { this._driver = driver; }
  setTimerRate(rate) { this._timerRate = rate; }

  setTempo(tempo) {
    this._tempo = tempo;
    if (this._ppqn) this._psecPerTick = Math.trunc((tempo + (this._ppqn >> 2)) / this._ppqn);
  }

  isPlaying() { return this._position.isTracking() && this._doParse; }
  getTick() { return this._position._playTick; }

  /** This is the conventional (i.e. SMF) variable length quantity. Returns [value, new position]. */
  readVLQ(pos) {
    const data = this._data;
    let value = 0;
    for (let i = 0; i < 4; ++i) {
      const str = data[pos++] ?? 0;
      value = (value << 7) | (str & 0x7f);
      if (!(str & 0x80)) break;
    }
    return [value, pos];
  }

  activeNote(channel, note, active) {
    if (note >= 128 || channel >= 16) return;

    if (active) this._activeNotes[note] |= (1 << channel);
    else this._activeNotes[note] &= ~(1 << channel);
  }

  /** @param {EventInfo} info */
  parseNextEvent(info) {} // eslint-disable-line no-unused-vars

  sendToDriver(b, firstOp, secondOp) {
    if (firstOp !== undefined) b = (b & 0xff) | ((firstOp & 0xff) << 8) | ((secondOp & 0xff) << 16);
    this._driver.send(b);
  }

  /** Plays what one timer interval holds. */
  onTimer() {
    const pos = this._position;
    if (!pos.isTracking() || !this._driver || !this._doParse || this._pause) return;

    this._abortParse = false;
    let endTime = pos._playTime + this._timerRate;
    let looped = false;

    while (!this._abortParse) {
      const info = this._nextEvent;

      const eventTick = pos._lastEventTick + info.delta;
      const eventTime = pos._lastEventTime + (eventTick - pos._lastEventTick) * this._psecPerTick;

      if (eventTime > endTime) break;

      // Process the next info.
      if (info.event < 0x80) {
        this._warn(`Bad command or running status ${info.event.toString(16)}`);
        pos.stopTracking();
        return;
      }

      if (info.command() === 0x8) {
        this.activeNote(info.channel(), info.param1, false);
      } else if (info.command() === 0x9) {
        this.activeNote(info.channel(), info.param1, true);
      }

      this._eventTick = eventTick;
      this._jumped = false;
      const ret = this.processEvent(info);
      if (!ret) return;

      if (this._abortParse && this._jumped && !looped) {
        // The event looped the song (jumpToTick). Play on from the loop point with whatever is left of
        // this timer interval. Only once per call: a song that loops onto its own end must not hang.
        looped = true;
        endTime = pos._playTime + (endTime - eventTime);
        this._abortParse = false;
        continue;
      }

      if (!this._abortParse) {
        pos._playTime = eventTime;
        pos._lastEventTime = eventTime;

        pos._playTick = eventTick;
        pos._lastEventTick = eventTick;

        if (pos.isTracking()) this.parseNextEvent(this._nextEvent);
      }
    }

    if (!this._abortParse) {
      pos._playTime = endTime;
      pos._playTick = Math.floor((endTime - pos._lastEventTime) / this._psecPerTick) + pos._lastEventTick;
    }
  }

  /**
   * @param {EventInfo} info
   * @param {boolean} [fireEvents]
   * @returns {boolean} false when parsing must stop (end of the song)
   */
  processEvent(info, fireEvents = true) {
    if (info.event === 0xf0) {
      // SysEx event
      // Check for trailing 0xF7 -- if present, remove it.
      if (fireEvents) {
        const data = this._data;
        let end = info.extData + info.length;
        if (info.length > 0 && data[end - 1] === 0xf7) end--;
        this._driver.sysEx(data.subarray(info.extData, end));
      }
    } else if (info.event === 0xff) {
      // META event
      if (info.extType === 0x2f) {
        // End of Track must be processed by us
        this._position.stopTracking();
        // All subtracks have finished playing
        this.stopPlaying();
        return false;
      } else if (info.extType === 0x51) {
        if (info.length >= 3) {
          const d = this._data;
          const p = info.extData;
          this.setTempo((d[p] << 16) | (d[p + 1] << 8) | d[p + 2]);
        }
      }
    } else if (fireEvents) {
      this.sendToDriver(info.event, info.param1, info.param2);
    }

    return true;
  }

  allNotesOff() {}

  resetTracking() {
    this._position.clear();
  }

  setTrack(track) {
    if (track < 0 || track >= this._numTracks) return false;
    // We allow restarting the track via setTrack when it isn't playing anymore.
    else if (track === this._activeTrack && this.isPlaying()) return true;

    if (this.isPlaying()) this.allNotesOff();

    this.resetTracking();
    this._pause = false;
    this._activeNotes.fill(0);
    this._nextEvent.clear();

    this._activeTrack = track;
    this._position._playPos = 0;
    this.parseNextEvent(this._nextEvent);

    return true;
  }

  stopPlaying() {
    if (this.isPlaying()) this.allNotesOff();
    this.resetTracking();
    this._pause = false;
  }

  /**
   * Moves the play position to a tick, by parsing from the start of the song.
   * @param {number} tick
   * @param {boolean} [fireEvents] process the events on the way (program changes, controllers...)
   * @param {boolean} [stopNotes] turn the sounding notes off
   * @param {boolean} [dontSendNoteOn] with fireEvents: leave the note-ons out
   * @param {boolean} [inclusive] also pass the events AT `tick` (not in ScummVM). After k timer calls a
   *   song is at tick k with the events of tick k played; resuming there (after a pause, or from a saved
   *   game) must not play them again, or cues would count twice and the song would lag a tick behind.
   * @returns {boolean} false when the tick lies beyond the end of the song (the position is unchanged)
   */
  jumpToTick(tick, fireEvents = false, stopNotes = true, dontSendNoteOn = false, inclusive = false) {
    if (this._activeTrack >= this._numTracks || this._pause) return false;

    if (this._jumpingToTick) throw new Error('MidiParser.jumpToTick is not re-entrant');
    this._jumpingToTick = true;

    const pos = this._position;
    const currentPos = pos.clone();
    const currentEvent = this._nextEvent.clone();
    const currentEventTick = this._eventTick;

    this.resetTracking();
    pos._playPos = 0;
    this.parseNextEvent(this._nextEvent);
    if (tick > 0) {
      while (true) {
        const info = this._nextEvent;
        const eventTick = pos._lastEventTick + info.delta;
        if (inclusive ? eventTick > tick : eventTick >= tick) {
          pos._playTime += (tick - pos._lastEventTick) * this._psecPerTick;
          pos._playTick = tick;
          break;
        }

        // Some special processing for the fast-forward case
        if (info.command() === 0x9 && dontSendNoteOn) {
          // Don't send note on; doing so creates a "warble" with
          // some instruments on the MT-32.
        } else if (info.event === 0xff && info.extType === 0x2f) {
          // End of track
          // This means that we failed to find the right tick.
          pos.copyFrom(currentPos);
          this._nextEvent.copyFrom(currentEvent);
          this._eventTick = currentEventTick;
          this._jumpingToTick = false;
          return false;
        } else {
          this._eventTick = eventTick;
          this.processEvent(info, fireEvents);
        }

        const eventTime = pos._lastEventTime + (eventTick - pos._lastEventTick) * this._psecPerTick;
        pos._playTime = eventTime;
        pos._lastEventTime = eventTime;

        pos._playTick = eventTick;
        pos._lastEventTick = eventTick;

        if (pos.isTracking()) this.parseNextEvent(this._nextEvent);
      }
    }

    if (stopNotes) this.allNotesOff();

    this._abortParse = true;
    this._jumpingToTick = false;
    this._jumped = true;
    return true;
  }

  _warn(message) {} // eslint-disable-line no-unused-vars
}

function makeChannelState() {
  return { _modWheel: 0, _pan: 64, _patch: 0, _note: -1, _sustain: false, _pitchWheel: 0x2000, _voices: 0 };
}

export class MidiParser_SCI extends MidiParser {
  /**
   * @param {number} soundVersion a SciVersion
   * @param {import('./music.js').SciMusic} music
   */
  constructor(soundVersion, music) {
    super();
    this._soundVersion = soundVersion;
    this._music = music;
    // mididata contains delta in 1/60th second
    // values of ppqn and tempo are found experimentally and may be wrong
    this._ppqn = 1;
    this.setTempo(SCI_TICK_USEC);

    /** @type {import('./sound-resource.js').Track|null} */
    this._track = null;
    /** @type {import('./music.js').MusicEntry|null} */
    this._pSnd = null;
    this._loopTick = 0;
    this._masterVolume = 15; // the overall master volume (same for all tracks)
    this._volume = 127; // the global volume of the current track

    this._resetOnPause = false;

    // this is set, when main thread calls us -> we send commands to queue instead to driver
    this._mainThreadCalled = false;

    /** Whether sendInitCommands() ran for the loaded song (it has not for a song restored while paused). */
    this._initCommandsSent = false;

    /** @type {Uint8Array|null} */
    this._mixedData = null;
    this._channelUsed = new Array(16).fill(false);
    this._channelRemap = new Int16Array(16);
    for (let i = 0; i < 16; i++) this._channelRemap[i] = soundVersion <= SciVersion.V0_LATE ? i : -1;
    this._channelVolume = new Uint8Array(16);
    this._channelState = [];
    for (let i = 0; i < 16; i++) this._channelState.push(makeChannelState());

    this.resetStateTracking();
  }

  /** Releases the song (ScummVM's destructor). */
  dispose() {
    this.unloadMusic();
    // we do this, so that MidiParser won't be able to call his own ::allNotesOff()
    //  this one would affect all channels and we can't let that happen
    this._driver = null;
  }

  _warn(message) { this._music?.warn?.(message); }

  mainThreadBegin() {
    this._mainThreadCalled = true;
  }

  mainThreadEnd() {
    this._mainThreadCalled = false;
  }

  /**
   * @param {import('./sound-resource.js').Track} track
   * @param {import('./music.js').MusicEntry} psnd
   * @param {number} channelFilterMask SCI0: the channels this device plays (0 for SCI1)
   * @param {number} soundVersion
   */
  loadMusic(track, psnd, channelFilterMask, soundVersion) {
    this.unloadMusic();
    this._track = track;
    this._pSnd = psnd;
    this._soundVersion = soundVersion;

    for (let i = 0; i < 16; i++) {
      this._channelUsed[i] = false;
      this._channelVolume[i] = 127;

      if (this._soundVersion <= SciVersion.V0_LATE) this._channelRemap[i] = i;
      else this._channelRemap[i] = -1;
    }

    // FIXME (ScummVM): SSCI does not always start playing a track at the first byte.
    // By default it skips 10 (or 13?) bytes containing prio/voices, patch,
    // volume, pan commands in fixed locations, and possibly a signal
    // in channel 15.

    if (channelFilterMask) {
      // SCI0 only has 1 data stream, but we need to filter out channels depending on music hardware selection
      this.midiFilterChannels(channelFilterMask);
    } else {
      this.midiMixChannels();
    }

    this._numTracks = 1;
    this._data = this._mixedData;
    if (this._pSnd) this.setTrack(0);
    this._loopTick = 0;

    return true;
  }

  midiGetNextChannel(ticker) {
    let curr = 0xff;
    let closest = ticker + 1000000;
    let next = 0;
    const track = this._track;

    for (let i = 0; i < track.channelCount; i++) {
      const curChannel = track.channels[i];
      if (curChannel.time === -1) continue; // channel ended
      if (curChannel.curPos >= curChannel.data.length) continue;
      next = curChannel.data[curChannel.curPos]; // when the next event should occur
      if (next === 0xf8) next = 240; // 0xF8 means 240 ticks delay
      next += curChannel.time;
      if (next < closest) {
        curr = i;
        closest = next;
      }
    }

    return curr;
  }

  /** SCI1: merges the channels of the track into one stream. */
  midiMixChannels() {
    const track = this._track;
    let totalChannelDataSize = 0;

    for (let i = 0; i < track.channelCount; i++) {
      track.channels[i].time = 0;
      track.channels[i].prev = 0;
      track.channels[i].curPos = 0;
      // Ignore the digital channel data, if it exists - it's not MIDI data
      if (i === track.digitalChannelNr) continue;
      totalChannelDataSize += track.channels[i].data.length;
    }

    const resourceId = this._pSnd ? this._pSnd.resourceId : -1;
    if (totalChannelDataSize === 0) this._warn(`Sound ${resourceId} has no channels to mix`);

    /** @type {number[]} */
    const outData = [];

    let ticker = 0;
    let channelNr;
    let midiCommand = 0;
    let midiParam;
    let globalPrev = 0;
    let breakOut = false;
    const validateNextRead = (channel) => {
      if (channel.data.length <= channel.curPos) {
        this._warn(`Unexpected end of sound ${resourceId}. Music may sound wrong due to game resource corruption`);
        return false;
      }
      return true;
    };

    while ((channelNr = this.midiGetNextChannel(ticker)) !== 0xff) { // there is still an active channel
      const channel = track.channels[channelNr];
      if (!validateNextRead(channel)) break;
      const curDelta = channel.data[channel.curPos++];
      channel.time += (curDelta === 0xf8 ? 240 : curDelta); // when the command is supposed to occur
      if (curDelta === 0xf8) continue;
      let newDelta = channel.time - ticker;
      ticker += newDelta;

      if (channelNr === track.digitalChannelNr) continue;
      if (!validateNextRead(channel)) break;
      midiCommand = channel.data[channel.curPos++];
      if (midiCommand !== kEndOfTrack) {
        // Write delta
        while (newDelta > 240) {
          outData.push(0xf8);
          newDelta -= 240;
        }
        outData.push(newDelta & 0xff);
      }

      // Write command
      switch (midiCommand) {
        case 0xf0: // sysEx
          outData.push(midiCommand);
          do {
            if (!validateNextRead(channel)) {
              breakOut = true;
              break;
            }
            midiParam = channel.data[channel.curPos++];
            outData.push(midiParam);
          } while (midiParam !== 0xf7);
          break;
        case kEndOfTrack: // end of channel
          channel.time = -1;
          break;
        default: { // MIDI command
          if (midiCommand & 0x80) {
            if (!validateNextRead(channel)) {
              breakOut = true;
              break;
            }
            midiParam = channel.data[channel.curPos++];
          } else { // running status
            midiParam = midiCommand;
            midiCommand = channel.prev;
          }

          // remember which channel got used for channel remapping
          const midiChannel = midiCommand & 0xf;
          this._channelUsed[midiChannel] = true;

          if (midiCommand !== globalPrev) outData.push(midiCommand);
          outData.push(midiParam);
          if (nMidiParams[(midiCommand >> 4) - 8] === 2) {
            if (!validateNextRead(channel)) {
              breakOut = true;
              break;
            }
            outData.push(channel.data[channel.curPos++]);
          }
          channel.prev = midiCommand;
          globalPrev = midiCommand;
        }
      }

      if (breakOut) break;
    }

    // Insert stop event
    outData.push(0); // Delta
    outData.push(0xff); // Meta event
    outData.push(0x2f); // End of track (EOT)
    outData.push(0x00);
    outData.push(0x00);

    this._mixedData = Uint8Array.from(outData);
  }

  // This is used for SCI0 sound-data. SCI0 only has one stream that may
  // contain several channels and according to output device we remove
  // certain channels from that data.
  midiFilterChannels(channelMask) {
    const channel = this._track.channels[0];
    const channelData = channel.data;
    const size = channelData.length;
    let pos = 0;
    let curChannel = 15;
    let curByte;
    let curDelta;
    let command = 0;
    let lastCommand = 0;
    let delta = 0;
    let midiParamCount = 0;
    let containsMidiData = false;

    /** @type {number[]} */
    const outData = [];
    const truncated = () => {
      this._warn(`Unexpected end of sound ${this._pSnd ? this._pSnd.resourceId : -1}. Music may sound wrong due to game resource corruption`);
    };

    parse: while (pos < size) {
      curDelta = channelData[pos++];
      if (curDelta === kEndOfTrack) {
        // kEndOfTrack status byte can potentially appear without delta.
        break;
      } else if (curDelta === 0xf8) {
        delta += 240;
        continue;
      }
      delta += curDelta;
      if (pos >= size) { truncated(); break; }
      curByte = channelData[pos++];

      switch (curByte) {
        case 0xf0: // sysEx
        case kEndOfTrack: // end of channel
          command = curByte;
          curChannel = 15;
          break;
        default:
          if (curByte & 0x80) {
            command = curByte;
            curChannel = command & 0x0f;
            midiParamCount = nMidiParams[(command >> 4) - 8];
          }
      }
      if ((1 << curChannel) & channelMask) {
        if (curChannel !== 0xf) containsMidiData = true;

        // Stop at first kEndOfTrack.
        // There can be duplicate end of track events afterwards,
        // or junk bytes, or other leftover events.
        if (command === kEndOfTrack) break;

        // Write delta
        while (delta > 240) {
          outData.push(0xf8);
          delta -= 240;
        }
        outData.push(delta & 0xff);
        delta = 0;

        // Write command
        switch (command) {
          case 0xf0: // sysEx
            outData.push(command);
            do {
              if (pos >= size) { truncated(); break parse; }
              curByte = channelData[pos++];
              outData.push(curByte); // out
            } while (curByte !== 0xf7);
            lastCommand = command;
            break;

          default: { // MIDI command
            // remember which channel got used for channel remapping
            const midiChannel = command & 0xf;
            this._channelUsed[midiChannel] = true;

            if (lastCommand !== command) {
              outData.push(command);
              lastCommand = command;
            }
            if (midiParamCount > 0) {
              if (curByte & 0x80) {
                if (pos >= size) { truncated(); break parse; }
                outData.push(channelData[pos++]);
              } else {
                outData.push(curByte);
              }
            }
            if (midiParamCount > 1) {
              if (pos >= size) { truncated(); break parse; }
              outData.push(channelData[pos++]);
            }
          }
        }
      } else {
        let count = midiParamCount - 1;
        if (curByte & 0x80) ++count;
        if (size - pos < count) { truncated(); break; }
        pos += count;
      }
    }

    // Insert stop event

    // Write final delta
    while (delta > 240) {
      outData.push(0xf8);
      delta -= 240;
    }
    outData.push(delta & 0xff);

    outData.push(0xff); // Meta event
    outData.push(0x2f); // End of track (EOT)
    outData.push(0x00);
    outData.push(0x00);

    this._mixedData = Uint8Array.from(outData);

    // This occurs in the music tracks of LB1 Amiga, when using the MT-32 driver
    if (!containsMidiData) this._warn('MIDI parser: the requested SCI0 sound has no MIDI note data for the currently selected sound driver');
  }

  resetStateTracking() {
    for (let i = 0; i < 16; ++i) {
      const s = this._channelState[i];
      s._modWheel = 0;
      s._pan = 64;
      s._patch = 0;
      s._note = -1;
      s._sustain = false;
      s._pitchWheel = 0x2000;
      s._voices = 0;

      this._channelVolume[i] = 127;
    }
  }

  initTrack() {
    if (this._soundVersion > SciVersion.V0_LATE || !this._pSnd || !this._track || !this._track.header || !this._track.header.length) return;
    // Send header data to SCI0 sound drivers. The driver function which parses the header (opcode 3)
    // seems to be implemented at least in all SCI0_LATE drivers. The things that the individual drivers
    // do in that init function varies.
    if (this._mainThreadCalled) this._music.putTrackInitCommandInQueue(this._pSnd);
    else this._driver.initTrack(this._track.header);
  }

  sendInitCommands() {
    this._initCommandsSent = true;
    this.resetStateTracking();

    // reset our "global" volume
    this._volume = 127;

    // Set initial voice count
    if (this._pSnd && this._soundVersion > SciVersion.V0_LATE) {
      for (let i = 0; i < this._track.channelCount; ++i) {
        const voiceCount = this._track.channels[i].poly;
        const num = this._track.channels[i].number;
        // TODO (ScummVM): Should we skip the control channel?
        this.sendToDriver(0xb0 | num, 0x4b, voiceCount);
      }
    }

    // Reset all the parameters of the channels used by this song
    for (let i = 0; i < 16; ++i) {
      if (this._channelUsed[i]) {
        this.sendToDriver(0xb0 | i, 0x07, 127); // Reset volume to maximum
        this.sendToDriver(0xb0 | i, 0x0a, 64); // Reset panning to center
        this.sendToDriver(0xb0 | i, 0x40, 0); // Reset hold pedal to none
        this.sendToDriver(0xe0 | i, 0, 64); // Reset pitch wheel to center
      }
    }
  }

  unloadMusic() {
    if (this._pSnd) {
      this.resetTracking();
      this.allNotesOff();
      // Pending track init commands have to be removed from the queue,
      // since the sound thread will otherwise continue to try executing these.
      this._music.removeTrackInitCommandsFromQueue(this._pSnd);
    }
    this._numTracks = 0;
    this._pSnd = null;
    this._track = null;
    this._activeTrack = 255;
    this._resetOnPause = false;
    this._initCommandsSent = false;
    this._mixedData = null;
    this._data = null;
  }

  /** @returns {boolean} whether the song's initial voice counts and channel resets were sent */
  hasSentInitCommands() { return this._initCommandsSent; }

  setMasterVolume(masterVolume) {
    this._masterVolume = masterVolume;
    if (this._soundVersion <= SciVersion.V0_LATE) {
      // update driver master volume
      this.setVolume(this._volume);
    } else if (this._soundVersion >= SciVersion.V1_EARLY && this._soundVersion <= SciVersion.V1_1) {
      // directly set master volume (global volume is merged with channel volumes)
      this._driver.setVolume(masterVolume);
    } else {
      throw new Error(`MidiParser_SCI::setVolume: Unsupported soundVersion ${sciVersionName(this._soundVersion)}`);
    }
  }

  setVolume(volume) {
    this._volume = volume;

    if (this._soundVersion <= SciVersion.V0_LATE) {
      // SCI0 adlib driver doesn't support channel volumes, so we need to go this way
      const globalVolume = Math.trunc(this._volume * this._masterVolume / MUSIC_VOLUME_MAX);
      this._driver.setVolume(globalVolume);
    } else if (this._soundVersion >= SciVersion.V1_EARLY && this._soundVersion <= SciVersion.V1_1) {
      // Send previous channel volumes again to actually update the volume
      for (let i = 0; i < 15; i++) {
        if (this._channelRemap[i] !== -1) this.sendToDriver(0xb0 + i, 7, this._channelVolume[i]);
      }
    } else {
      throw new Error(`MidiParser_SCI::setVolume: Unsupported soundVersion ${sciVersionName(this._soundVersion)}`);
    }
  }

  stop() {
    this._abortParse = true;
    this.allNotesOff();
  }

  pause() {
    this.allNotesOff();
    if (this._resetOnPause) this.jumpToTick(0);
  }

  /** The mixed (SCI1) or filtered (SCI0) stream that is played. */
  getMixedData() { return this._mixedData; }

  // this is used for scripts sending midi commands to us. we verify in that case that the channel is actually
  //  used, so that channel remapping will work as well and then send them on
  sendFromScriptToDriver(midi) {
    const midiChannel = midi & 0xf;

    if (!this._channelUsed[midiChannel]) {
      // trying to send to an unused channel
      // this happens for cmdSendMidi at least in sq1vga right at the start, it's a script issue
      return;
    }

    if ((midi & 0xfff0) === 0x4eb0 && this._soundVersion > SciVersion.V1_EARLY) {
      // We have to handle this here instead of inside the trackState() method (which handles the input from
      // the actual midi data). The mute command when sent from the script is independent from the mute
      // command sent by the actual midi data. The script mute is stacked on the high nibble, while the midi
      // data mute is stored on the low nibble. So the script cannot undo a mute set by the midi data and vice
      // versa.
      const channel = midi & 0xf;
      const op = ((midi >> 16) & 0x7f) !== 0;
      const chan = this._pSnd._chan[channel];
      const m = chan._mute;

      if (op && chan._mute < 0xf0) chan._mute += 0x10;
      else if (!op && chan._mute >= 0x10) chan._mute -= 0x10;

      if (chan._mute !== m) this._music.needsRemap();

      return;
    }

    this.sendToDriver(midi);
  }

  sendToDriver(midi, firstOp, secondOp) {
    if (firstOp !== undefined) midi = (midi & 0xff) | ((firstOp & 0xff) << 8) | ((secondOp & 0xff) << 16);
    const midiChannel = midi & 0xf;

    // State tracking
    if (!this._pSnd._chan[midiChannel]._dontMap) this.trackState(midi);

    if ((midi & 0xfff0) === 0x4eb0 && this._soundVersion >= SciVersion.V1_EARLY) {
      // Mute. Handled in trackState()/sendFromScriptToDriver().
      return;
    }

    if ((midi & 0xfff0) === 0x07b0) {
      // someone trying to set channel volume?
      let channelVolume = (midi >> 16) & 0xff;
      // Adjust volume accordingly to current local volume
      channelVolume = Math.trunc(channelVolume * this._volume / 127);
      midi = (midi & 0xffff) | ((channelVolume & 0xff) << 16);
    }

    // Channel remapping
    const msg = (midi & 0xf0);
    let realChannel = this._channelRemap[midiChannel];
    if (this._pSnd._chan[midiChannel]._dontMap) {
      // The dontMap channel is supposed to have limited access, if the device channel is already in use.
      // It probably won't happen, but the original does these checks...
      if (!this._music.isDeviceChannelMapped(midiChannel) || (msg !== 0xb0 && msg !== 0xc0 && msg !== 0xe0)) realChannel = midiChannel;
    }

    if (realChannel === -1) return;

    midi = (midi & 0xfffff0) | realChannel;
    this.sendToDriver_raw(midi);
  }

  sendToDriver_raw(midi) {
    if (this._mainThreadCalled) this._music.putMidiCommandInQueue(midi);
    else this._driver.send(midi);
  }

  trackState(b) {
    // We keep track of most of the state of a midi channel, so we can
    // at any time reset the device to the current state, even if the
    // channel has been temporarily disabled due to remapping.

    const command = b & 0xf0;
    const channel = b & 0xf;
    const op1 = (b >> 8) & 0x7f;
    const op2 = (b >> 16) & 0x7f;

    const s = this._channelState[channel];

    switch (command) {
      case 0x90:
        if (op2 !== 0) {
          // note on
          s._note = op1;
          break;
        }
        // else, fall-through
      case 0x80: // eslint-disable-line no-fallthrough
        // note off
        if (s._note === op1) s._note = -1;
        break;
      case 0xb0:
        // control change
        switch (op1) {
          case 0x01: // mod wheel
            s._modWheel = op2;
            break;
          case 0x07: // channel volume
            this._channelVolume[channel] = op2;
            break;
          case 0x0a: // pan
            s._pan = op2;
            break;
          case 0x40: // sustain
            s._sustain = (op2 !== 0);
            break;
          case 0x4b: // voices
            if (s._voices !== op2) {
              // CHECKME (ScummVM): Should we directly call remapChannels() if _mainThreadCalled?
              this._music.needsRemap();
            }
            s._voices = op2;
            this._pSnd._chan[channel]._voices = op2; // Also sync our MusicEntry
            break;
          case 0x4e: // mute
            // This is channel mute only for sci1.
            // (It's velocity control for sci0, but we don't need state in sci0)
            if (this._soundVersion > SciVersion.V1_EARLY) {
              // This is handled slightly differently than what we do in sendFromScriptToDriver(). The script mute is
              // stacked on the high nibble, while the midi data mute (this one here) is stored on the low nibble. So
              // the script cannot undo a mute set by the midi data and vice versa.
              const m = (this._pSnd._chan[channel]._mute & 0xf0) | (op2 & 1);
              if (this._pSnd._chan[channel]._mute !== m) {
                this._pSnd._chan[channel]._mute = m;
                this._music.needsRemap();
              }
            }
            break;
          default:
            break;
        }
        break;
      case 0xc0:
        // program change
        s._patch = op1;
        break;
      case 0xe0:
        // pitchwheel
        s._pitchWheel = (op2 << 7) | op1;
        break;
      default:
        break;
    }
  }

  parseNextEvent(info) {
    const data = this._data;
    const pos = this._position;
    let playPos = pos._playPos;

    info.start = playPos;
    info.delta = 0;
    while (data[playPos] === 0xf8) {
      info.delta += 240;
      playPos++;
    }
    info.delta += data[playPos++] ?? 0;

    if (playPos >= data.length) {
      // Ran off the end of the stream (corrupt data): end the track here
      info.event = 0xff;
      info.extType = 0x2f;
      info.length = 0;
      info.extData = data.length;
      pos._playPos = data.length;
      return;
    }

    // Process the next info.
    if ((data[playPos] & 0xf0) >= 0x80) info.event = data[playPos++];
    else info.event = pos._runningStatus;
    if (info.event < 0x80) {
      pos._playPos = playPos;
      return;
    }

    pos._runningStatus = info.event;
    switch (info.command()) {
      case 0xc:
      case 0xd:
        info.param1 = data[playPos++] ?? 0;
        info.param2 = 0;
        break;

      case 0xb:
        info.param1 = data[playPos++] ?? 0;
        info.param2 = data[playPos++] ?? 0;
        info.length = 0;
        break;

      case 0x8:
      case 0x9:
      case 0xa:
      case 0xe:
        info.param1 = data[playPos++] ?? 0;
        info.param2 = data[playPos++] ?? 0;
        if (info.command() === 0x9 && info.param2 === 0) {
          // NoteOn with param2==0 is a NoteOff
          info.event = info.channel() | 0x80;
        }
        info.length = 0;
        break;

      case 0xf: // System Common, Meta or SysEx event
        switch (info.event & 0x0f) {
          case 0x2: // Song Position Pointer
            info.param1 = data[playPos++] ?? 0;
            info.param2 = data[playPos++] ?? 0;
            break;

          case 0x3: // Song Select
            info.param1 = data[playPos++] ?? 0;
            info.param2 = 0;
            break;

          case 0x6:
          case 0x8:
          case 0xa:
          case 0xb:
          case 0xc:
          case 0xe:
            info.param1 = info.param2 = 0;
            break;

          case 0x0: // SysEx
            // SCI streams hold a SysEx as 0xF0, the data, 0xF7, without the length that a standard MIDI
            // file has (ScummVM reads the first data byte as that length and loses its place).
            info.extData = playPos;
            while (playPos < data.length && data[playPos] !== 0xf7) playPos++;
            if (playPos < data.length) playPos++;
            info.length = playPos - info.extData;
            break;

          case 0xf: // META event
            info.extType = data[playPos++] ?? 0x2f;
            [info.length, playPos] = this.readVLQ(playPos);
            info.extData = playPos;
            playPos += info.length;
            break;
          default:
            this._warn(`MidiParser_SCI::parseNextEvent: Unsupported event code ${info.event.toString(16)}`);
        } // System Common, Meta or SysEx event
        break;

      default:
        break;
    } // switch (info.command())

    pos._playPos = playPos;
  }

  processEvent(info, fireEvents = true) {
    if (!fireEvents) {
      // We don't do any processing that should be done while skipping events
      return super.processEvent(info, fireEvents);
    }

    const pSnd = this._pSnd;

    switch (info.command()) {
      case 0xc:
        if (info.channel() === 0xf) { // SCI special case
          if (info.param1 === kSetSignalLoop) {
            // The loop point is the tick of this marker (ScummVM takes _position._playTick, the tick of the
            // event before it; see the notes at the top of this file).
            this._loopTick = this._eventTick;
            // kSetSignalLoop (127) is not passed on to scripts, except in SCI_VERSION_0_EARLY.
            // (ScummVM also passes it for sound 106 of every version of KQ4, to end the introduction
            // with the music. The original interpreters did not; left out.)
            if (this._soundVersion > SciVersion.V0_EARLY) return true;
          }

          // At least in kq5/french&mac the first scene in the intro has
          // a song that sets signal to 4 immediately on tick 0. Signal
          // isn't set at that point by sierra sci and it would cause the
          // castle daventry text to get immediately removed, so we
          // currently filter it. Sierra SCI ignores them as well at that
          // time. However, this filtering should only be performed for
          // SCI1 and newer games. Signaling is done differently in SCI0
          // though, so ignoring these signals in SCI0 games will result
          // in glitches. Refer to MusicEntry::setSignal() in sound/music.cpp.
          // FIXME (ScummVM): SSCI doesn't start playing at the very beginning
          // of the stream, but at a fixed location a few commands later.
          // That is probably why this signal isn't triggered
          // immediately there.
          let skipSignal = false;
          if (this._soundVersion >= SciVersion.V1_EARLY) {
            if (!this._eventTick) {
              skipSignal = true;
              // In Eco Quest 2 room 530 - gonzales is supposed to dance
              // WORKAROUND: we need to signal in this case on tick 0
              // this whole issue is complicated and can only be properly fixed by
              // changing the whole parser to a per-channel parser. SSCI seems to
              // start each channel at offset 13 (may be 10 for us) and only
              // starting at offset 0 when the music loops to the initial position.
              if (this._music.gameId === 'ecoquest2' && this._music.currentRoomNumber() === 530) skipSignal = false;
            }
          }
          if (!skipSignal) {
            if (!this._jumpingToTick) pSnd.setSignal(info.param1);
          }

          // Done with this event.
          return true;
        }

        // Break to let parent handle the rest.
        break;
      case 0xb:
        // Reference for some events:
        // https://wiki.scummvm.org/index.php/SCI/Specifications/Sound/SCI0_Resource_Format#Status_Reference
        // Handle common special events
        switch (info.param1) {
          case kSetReverb:
            if (info.param2 === 127) pSnd.reverb = this._music.getGlobalReverb(); // Set global reverb instead
            else pSnd.reverb = info.param2;

            this._driver.setReverb(pSnd.reverb);
            break;
          default:
            break;
        }

        // Handle events sent to the SCI special channel (15)
        if (info.channel() === 0xf) {
          switch (info.param1) {
            case kSetReverb:
              // Already handled above
              return true;
            case kMidiHold:
              // Check if the hold ID marker is the same as the hold ID
              // marker set for that song by cmdSetSoundHold.
              // If it is, loop back, but don't stop notes when jumping.
              if (info.param2 === pSnd.hold) {
                this.jumpToTick(this._loopTick, false, false);
                // Done with this event.
                return true;
              }
              return true;
            case kUpdateCue:
              if (!this._jumpingToTick) {
                let inc;
                if (this._soundVersion <= SciVersion.V0_LATE) inc = info.param2;
                else inc = 1;
                pSnd.dataInc = (pSnd.dataInc + inc) & 0xffff;
              }
              return true;
            case kResetOnPause:
              this._resetOnPause = info.param2 !== 0;
              return true;
            // Unhandled SCI commands
            case 0x46: // LSL3 - binoculars
            case 0x61: // Iceman (AdLib?)
            case 0x73: // Hoyle
            case 0xd1: // KQ4, when riding the unicorn
              // Obscure SCI commands - ignored
              return true;
            // Standard MIDI commands
            case 0x01: // mod wheel
            case 0x04: // foot controller
            case 0x07: // channel volume
            case 0x0a: // pan
            case 0x0b: // expression
            case 0x40: // sustain
            case 0x79: // reset all
            case 0x7b: // notes off
              // These are all handled by the music driver, so ignore them
              break;
            case 0x4b: // voice mapping
              return true;
            default:
              this._warn(`Unhandled SCI MIDI command 0x${info.param1.toString(16)} (parameter ${info.param2})`);
              return true;
          }
        }

        // Break to let parent handle the rest.
        break;
      case 0xf: // META event
        // (ScummVM tests only the type here, which for a SysEx event is whatever the event before it left
        // in the union; the event code is checked too.)
        if (info.event === 0xff && info.extType === 0x2f) { // end of track reached
          if (pSnd.loop) pSnd.loop--;
          // QFG3 abuses the hold flag. Its scripts call kDoSoundSetHold,
          // but sometimes there's no hold marker in the associated songs
          // (e.g. song 110, during the intro). The original interpreter
          // treats this case as an infinite loop.
          if (pSnd.loop || pSnd.hold > 0) {
            if (this.jumpToTick(this._loopTick)) {
              // Done with this event.
              return true;
            }
          } else {
            pSnd.setSignal(SIGNAL_OFFSET);
          }
        }

        // Break to let parent handle the rest.
        break;

      default:
        // Break to let parent handle the rest.
        break;
    }

    // Let parent handle the rest
    return super.processEvent(info, fireEvents);
  }

  getSongReverb() {
    if (this._soundVersion >= SciVersion.V1_EARLY && this._track) {
      for (let i = 0; i < this._track.channelCount; i++) {
        const channel = this._track.channels[i];
        // Peek ahead in the control channel to get the default reverb setting
        if (channel.number === 15 && channel.data.length >= 7) return channel.data[6];
      }
    }

    return 127;
  }

  allNotesOff() {
    if (!this._driver) return;

    // Turn off all active notes
    for (let i = 0; i < 128; ++i) {
      if (!this._activeNotes[i]) continue;
      for (let j = 0; j < 16; ++j) {
        if ((this._activeNotes[i] & (1 << j)) && (this._channelRemap[j] !== -1)) {
          this.sendToDriver(0x80 | j, i, 0);
        }
      }
    }

    // To be sure, send an "All Note Off" event (but not all MIDI devices
    // support this...).

    for (let i = 0; i < 16; ++i) {
      if (this._channelRemap[i] !== -1) {
        this.sendToDriver(0xb0 | i, 0x7b, 0); // All notes off
        this.sendToDriver(0xb0 | i, 0x40, 0); // Also send a sustain off event
      }
    }

    this._activeNotes.fill(0);
  }

  remapChannel(channel, devChannel) {
    if (this._channelRemap[channel] === devChannel) return;

    this._channelRemap[channel] = devChannel;

    if (devChannel === -1) return;

    // restore state
    const s = this._channelState[channel];

    let channelVolume = this._channelVolume[channel];
    channelVolume = Math.trunc(channelVolume * this._volume / 127) & 0xff;
    const pitch1 = s._pitchWheel & 0x7f;
    const pitch2 = (s._pitchWheel >> 7) & 0x7f;

    this.sendToDriver_raw(0x0040b0 | devChannel); // sustain off
    this.sendToDriver_raw(0x004bb0 | devChannel | (s._voices << 16));
    this.sendToDriver_raw(0x0000c0 | devChannel | (s._patch << 8));
    this.sendToDriver_raw(0x0007b0 | devChannel | (channelVolume << 16));
    this.sendToDriver_raw(0x000ab0 | devChannel | (s._pan << 16));
    this.sendToDriver_raw(0x0001b0 | devChannel | (s._modWheel << 16));
    this.sendToDriver_raw(0x0040b0 | devChannel | (s._sustain ? 0x7f0000 : 0));
    this.sendToDriver_raw(0x0000e0 | devChannel | (pitch1 << 8) | (pitch2 << 16));

    // CHECKME (ScummVM): Some SSCI version send a control change 0x4E with s._note as parameter.
  }
}
