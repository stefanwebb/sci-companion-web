// SciMusic and MusicEntry: the playlist of sounds and everything that happens to it. Port of ScummVM's
// engines/sci/sound/music.cpp (and the sound part of engine/savegame.cpp).
//
// ScummVM runs the music from a timer thread and lets the main thread queue the MIDI messages it produces
// (mainThreadBegin / mainThreadEnd). There is one thread here, but the queue is kept: what kernel calls send
// reaches the driver at the start of the next onTick(), in the same order as in ScummVM.

import { SciVersion } from '../sci-version.js';
import { MidiParser_SCI, MUSIC_VOLUME_DEFAULT, MUSIC_VOLUME_MAX, MUSIC_MASTERVOLUME_MAX } from './midiparser.js';
import { SCI_MIDI_EOT, MusicType } from './drivers/mididriver.js';
import { MidiPlayer_AdLib_create } from './drivers/adlib.js';
import { MidiPlayer_PCJr_create, MidiPlayer_PCSpeaker_create } from './drivers/pcjr.js';
import { MidiPlayer_Null_create } from './drivers/null.js';
import { SoundType, makeSampleStream, kMaxChannelVolume } from './output.js';

export { MUSIC_VOLUME_DEFAULT, MUSIC_VOLUME_MAX, MUSIC_MASTERVOLUME_MAX };
export const MUSIC_MASTERVOLUME_DEFAULT = 15;

export const SoundStatus = Object.freeze({
  kSoundStopped: 0,
  kSoundInitialized: 1,
  kSoundPaused: 2,
  kSoundPlaying: 3,
});
const { kSoundStopped, kSoundPaused, kSoundPlaying } = SoundStatus;

const toInt8 = (v) => (v << 24) >> 24;

function makeMusicEntryChannel() {
  // Channel info
  return {
    _prio: 127, // 0 = essential; lower is higher priority
    _voices: 0,
    _dontRemap: false,
    _dontMap: false,
    _mute: 0,
  };
}

export class MusicEntry {
  /** @param {number} doSoundType a SciVersion: the game's DoSound type */
  constructor(doSoundType) {
    this._doSoundType = doSoundType;

    // Do not get these directly for the sound objects!
    // It's a bad idea, as the sound code (i.e. the SciMusic
    // class) should be as separate as possible from the rest
    // of the engine

    this.soundObj = 0;

    /** @type {import('./sound-resource.js').SoundResource|null} */
    this.soundRes = null;
    this.resourceId = 0;

    this.time = 0; // "tim"estamp to indicate in which order songs have been added

    this.dataInc = 0;
    /** The cue count the scripts were told last (for games whose sound objects have no dataInc). */
    this.dataIncReported = 0;
    this.ticker = 0;
    this.signal = 0;
    this.priority = 0; // must be int16, at least in Laura Bow 1, main music (object conMusic) uses priority -1
    this.loop = 0;
    this.volume = MUSIC_VOLUME_DEFAULT;
    this.hold = -1;
    this.reverb = -1;
    this.playBed = false;
    this.overridePriority = false; // Use soundObj's priority instead of resource's

    this.pauseCounter = 0;
    this.sampleLoopCounter = 0;

    this.fadeTo = 0;
    this.fadeStep = 0;
    this.fadeTicker = 0;
    this.fadeTickerStep = 0;
    this.fadeSetVolume = false;
    this.fadeCompleted = false;
    this.stopAfterFading = false;

    this.status = kSoundStopped;

    this.soundType = SoundType.Music;

    this._usedChannels = new Array(16).fill(0xff);
    this._chan = [];
    for (let i = 0; i < 16; ++i) this._chan.push(makeMusicEntryChannel());
    /** @type {MidiParser_SCI|null} */
    this.pMidiParser = null;

    // this is used for storing signals, when the current signal is not yet
    //  sent to the scripts. We shouldn't need to save it, this normally only
    //  happens in rare situations like lb1, knocking on the door in the attic
    /** @type {number[]} */
    this.signalQueue = [];

    /** @type {import('./output.js').SampleStream|null} the digital sample, when this sound is one */
    this.pStreamAud = null;
    /** @type {{ loops: number }|null} set while the sample plays looped */
    this.pLoopStream = null;
    /** The mixer handle of the playing sample. */
    this.hCurrentAud = 0;
    this.isSample = false;
    /** A restored sample continues this many ticks in (not in ScummVM, where it starts over). */
    this.sampleStartTicks = 0;
  }

  onTimer() {
    if (!this.signal) {
      if (this.signalQueue.length) {
        // no signal set, but signal in queue, set that one
        this.signal = this.signalQueue.shift();
      }
    }

    if (this.status !== kSoundPlaying || !this.loop) return;

    // Fade MIDI and digital sound effects
    if (this.fadeStep) this.doFade();

    // Only process MIDI streams in this thread, not digital sound effects
    if (this.pMidiParser) {
      this.pMidiParser.onTimer();
      this.ticker = this.pMidiParser.getTick() & 0xffff;
    }
  }

  doFade() {
    if (this.fadeTicker) {
      this.fadeTicker--;
    } else {
      this.fadeTicker = this.fadeTickerStep;
      this.volume += this.fadeStep;
      if (((this.fadeStep > 0) && (this.volume >= this.fadeTo)) || ((this.fadeStep < 0) && (this.volume <= this.fadeTo))) {
        this.volume = this.fadeTo;
        this.fadeStep = 0;
        this.fadeCompleted = true;
      }

      // Only process MIDI streams in this thread, not digital sound effects
      if (this.pMidiParser) this.pMidiParser.setVolume(this.volume);

      this.fadeSetVolume = true; // set flag so that SoundCommandParser::cmdUpdateCues will set the volume of the stream
    }
  }

  setSignal(newSignal) {
    // For SCI0, we cache the signals to set, as some songs might
    // update their signal faster than kGetEvent is called (which is where
    // we manually invoke kDoSoundUpdateCues for SCI0 games). SCI01 and
    // newer handle signalling inside kDoSoundUpdateCues.
    if (this._doSoundType <= SciVersion.V0_LATE) {
      if (!this.signal) {
        this.signal = newSignal;
      } else {
        // signal already set and waiting for getting to scripts, queue new one
        this.signalQueue.push(newSignal);
      }
    } else {
      // Set the signal directly for newer games, otherwise the sound
      // object might be deleted already later on
      this.signal = newSignal;
    }
  }

  /** The part of a sound that a saved game keeps (ScummVM's MusicEntry::saveLoadWithSerializer). */
  saveState() {
    return {
      soundObj: this.soundObj,
      resourceId: this.resourceId,
      dataInc: this.dataInc,
      dataIncReported: this.dataIncReported,
      ticker: this.ticker,
      signal: this.signal,
      priority: this.priority,
      loop: this.loop,
      volume: this.volume,
      hold: this.hold,
      fadeTo: this.fadeTo,
      fadeStep: this.fadeStep,
      fadeTicker: this.fadeTicker,
      fadeTickerStep: this.fadeTickerStep,
      fadeSetVolume: this.fadeSetVolume,
      fadeCompleted: this.fadeCompleted,
      stopAfterFading: this.stopAfterFading,
      status: this.status,
      playBed: this.playBed,
      overridePriority: this.overridePriority,
    };
  }

  loadState(state) {
    this.soundObj = state.soundObj;
    this.resourceId = state.resourceId;
    this.dataInc = state.dataInc;
    this.dataIncReported = state.dataIncReported ?? state.dataInc;
    this.ticker = state.ticker;
    this.signal = state.signal;
    this.priority = state.priority;
    this.loop = state.loop;
    this.volume = state.volume;
    this.hold = state.hold;
    this.fadeTo = state.fadeTo;
    this.fadeStep = state.fadeStep;
    this.fadeTicker = state.fadeTicker;
    this.fadeTickerStep = state.fadeTickerStep;
    this.fadeSetVolume = !!state.fadeSetVolume;
    this.fadeCompleted = !!state.fadeCompleted;
    this.stopAfterFading = !!state.stopAfterFading;
    this.status = state.status;
    this.playBed = !!state.playBed;
    this.overridePriority = !!state.overridePriority;
    this.sampleStartTicks = state.sampleTicks ?? 0;

    // pMidiParser and pStreamAud will be initialized when the
    // sound list is reconstructed
    this.soundRes = null;
    this.pMidiParser = null;
    this.pStreamAud = null;
    this.reverb = -1; // invalid reverb, will be initialized in processInitSound()
  }
}

const sameUsage = (a, b) => a._song === b._song && a._channel === b._channel;

export class ChannelRemapping {
  constructor() {
    /** @type {{ _song: MusicEntry|null, _channel: number }[]} */
    this._map = [];
    for (let i = 0; i < 16; ++i) this._map.push({ _song: null, _channel: -1 });
    this._prio = new Array(16).fill(0);
    this._voices = new Array(16).fill(0);
    this._dontRemap = new Array(16).fill(false);
    this._freeVoices = 0;
  }

  swap(i, j) {
    let t1 = this._map[i]; this._map[i] = this._map[j]; this._map[j] = t1;
    let t2 = this._prio[i]; this._prio[i] = this._prio[j]; this._prio[j] = t2;
    t2 = this._voices[i]; this._voices[i] = this._voices[j]; this._voices[j] = t2;
    t1 = this._dontRemap[i]; this._dontRemap[i] = this._dontRemap[j]; this._dontRemap[j] = t1;
  }

  evict(i) {
    this._freeVoices += this._voices[i];

    this._map[i] = { _song: null, _channel: -1 };
    this._prio[i] = 0;
    this._voices[i] = 0;
    this._dontRemap[i] = false;
  }

  clear() {
    for (let i = 0; i < 16; ++i) {
      this._map[i] = { _song: null, _channel: -1 };
      this._prio[i] = 0;
      this._voices[i] = 0;
      this._dontRemap[i] = false;
    }
  }

  /** ScummVM's operator= */
  assign(other) {
    for (let i = 0; i < 16; ++i) {
      this._map[i] = { _song: other._map[i]._song, _channel: other._map[i]._channel };
      this._prio[i] = other._prio[i];
      this._voices[i] = other._voices[i];
      this._dontRemap[i] = other._dontRemap[i];
    }
    this._freeVoices = other._freeVoices;

    return this;
  }

  lowestPrio() {
    let max = 0;
    let channel = -1;
    for (let i = 0; i < 16; ++i) {
      if (this._prio[i] > max) {
        max = this._prio[i];
        channel = i;
      }
    }
    return channel;
  }
}

const kTypeMidiMessage = 0;
const kTypeTrackInit = 1;

// A larger priority value has higher priority. For equal priority values,
// songs that have been added later have higher priority.
function musicEntryCompare(l, r) {
  if (l.priority !== r.priority) return r.priority - l.priority;
  return r.time - l.time;
}

export class SciMusic {
  /**
   * @param {object} s the engine state (resMan, warn, gameId...)
   * @param {number} soundVersion a SciVersion: the game's DoSound type
   * @param {boolean} useDigitalSFX play the digital version of a sound when there is one
   * @param {import('./output.js').SoundMixer} mixer
   */
  constructor(s, soundVersion, useDigitalSFX, mixer) {
    this._s = s;
    this._soundVersion = soundVersion;
    this._soundOn = true;
    this._masterVolume = 15;
    this._globalReverb = 0;
    // If true and a sound has a digital track, the sound from the AdLib track is played
    this._useDigitalSFX = useDigitalSFX;
    this._needsResume = soundVersion > SciVersion.V0_LATE;
    this._globalPause = 0;

    /** @type {MusicEntry[]} */
    this._playList = [];

    this._channelMap = [];
    for (let i = 0; i < 16; i++) this._channelMap.push({ _song: null, _channel: -1 });

    /** @type {{ _type: number, _dataPtr: MusicEntry|null, _dataVal: number }[]} */
    this._queuedCommands = [];

    this._pMixer = mixer;
    /** @type {import('./drivers/mididriver.js').MidiPlayer|null} */
    this._pMidiDrv = null;
    this._dwTempo = 0;
    this._musicType = MusicType.Null;
    this._driverFirstChannel = 0;
    this._driverLastChannel = 15;
    /** @type {MusicEntry|null} */
    this._currentlyPlayingSample = null;
    this._timeCounter = 0; // Used to keep track of the order in which MusicEntries are added, for priority purposes.
    this._needsRemap = false;
  }

  get gameId() { return this._s.gameId; }

  /** The current room, for the one song workaround that needs it; -1 when the engine does not tell. */
  currentRoomNumber() {
    return typeof this._s.currentRoomNumber === 'function' ? this._s.currentRoomNumber() : -1;
  }

  warn(message) { this._s.warn?.(message); }

  /**
   * Creates and opens the sound driver.
   * @param {'adlib'|'pcjr'|'pcspeaker'|'none'|import('./drivers/mididriver.js').MidiPlayer} driver the music
   *   device (which also decides which track of a sound plays), or a driver instance
   */
  init(driver = 'adlib') {
    // SCI sound init
    this._dwTempo = 0;
    const resMan = this._s.resMan;

    let drv;
    if (driver && typeof driver === 'object') {
      drv = driver;
    } else {
      switch (driver) {
        case 'adlib':
          drv = MidiPlayer_AdLib_create(this._soundVersion);
          break;
        case 'pcjr':
          drv = MidiPlayer_PCJr_create(this._soundVersion);
          break;
        case 'pcspeaker':
          drv = MidiPlayer_PCSpeaker_create(this._soundVersion);
          break;
        case 'none':
          drv = MidiPlayer_Null_create(this._soundVersion);
          break;
        default:
          throw new Error(`Unknown sound driver "${driver}" (use adlib, pcjr, pcspeaker or none)`);
      }
    }

    if (drv.open(resMan) !== 0) {
      // ScummVM stops with "Failed to initialize sound driver". The game can run without music: play
      // the same tracks on a silent device instead.
      const needs = drv.getMusicType() === MusicType.AdLib ? 'patch 3 (the AdLib instruments)' : 'patch 101 (the PCjr instruments)';
      this.warn(`The ${drv.getMusicType()} sound driver cannot be used: the game has no ${needs}. Music is off.`);
      const emulate = drv.getMusicType() === MusicType.Null ? 'adlib' : drv.getMusicType();
      drv = MidiPlayer_Null_create(this._soundVersion, { emulate });
      drv.open(resMan);
    }
    this._pMidiDrv = drv;
    this._musicType = drv.getMusicType();
    this._dwTempo = drv.getBaseTempo();
    this._pMixer.setSynth(drv);

    // Find out what the first possible channel is (used, when doing channel
    // remapping).
    this._driverFirstChannel = drv.getFirstChannel();
    this._driverLastChannel = drv.getLastChannel();
    if (this._soundVersion <= SciVersion.V0_LATE) this._globalReverb = drv.getReverb(); // Init global reverb for SCI0

    this._currentlyPlayingSample = null;
    this._timeCounter = 0;
    this._needsRemap = false;
  }

  /** The driver's patch resource was edited while the game runs. */
  reloadPatch() {
    this._pMidiDrv.reloadPatch(this._s.resMan);
    this._driverLastChannel = this._pMidiDrv.getLastChannel();
  }

  /** One tick of the engine clock has passed (ScummVM's onTimer, there called from the driver's timer). */
  onTick() {
    // sending out queued commands that were "sent" via main thread
    this.sendMidiCommandsFromQueue();

    // remap channels, if requested
    if (this._needsRemap) this.remapChannels(false);
    this._needsRemap = false;

    const list = this._playList;
    for (let i = 0; i < list.length; ++i) list[i].onTimer();
  }

  putMidiCommandInQueue(midi, firstOp, secondOp) {
    if (firstOp !== undefined) midi = (midi & 0xff) | ((firstOp & 0xff) << 8) | ((secondOp & 0xff) << 16);
    this._queuedCommands.push({ _type: kTypeMidiMessage, _dataPtr: null, _dataVal: midi });
  }

  putTrackInitCommandInQueue(psnd) {
    this._queuedCommands.push({ _type: kTypeTrackInit, _dataPtr: psnd, _dataVal: 0 });
  }

  removeTrackInitCommandsFromQueue(psnd) {
    this._queuedCommands = this._queuedCommands.filter((c) => !(c._type === kTypeTrackInit && c._dataPtr === psnd));
  }

  // This sends the stored commands from queue to driver (is supposed to get
  // called only during onTimer()). At least mt32 emulation doesn't like getting
  // note-on commands from main thread.
  sendMidiCommandsFromQueue() {
    const commands = this._queuedCommands;
    const commandCount = commands.length;

    for (let curCommand = 0; curCommand < commandCount; curCommand++) {
      const cmd = commands[curCommand];
      if (cmd._type === kTypeTrackInit) {
        if (cmd._dataPtr) {
          if (this._playList.includes(cmd._dataPtr) && cmd._dataPtr.pMidiParser) cmd._dataPtr.pMidiParser.initTrack();
        }
      } else {
        this._pMidiDrv.send(cmd._dataVal);
      }
    }
    this._queuedCommands = commands.length > commandCount ? commands.slice(commandCount) : [];
  }

  clearPlayList() {
    while (this._playList.length) {
      const first = this._playList[0];
      this.soundStop(first);
      this.soundKill(first);
    }
  }

  pauseAll(pause) {
    const alreadyUnpaused = (this._globalPause <= 0);

    if (pause) this._globalPause++;
    else this._globalPause--;

    const stillUnpaused = (this._globalPause <= 0);
    // The _globalPause counter may go into the negative (pause / unpause calls that do not pair up), but the
    // pause counters of the individual sounds do not support negatives. So, for cases where the status of
    // the _globalPause counter only changes in the range below or equal 0 we return here. The individual
    // sounds only need to get targeted if they ACTUALLY get paused or unpaused (_globalPause counter changes
    // from 0 to 1 or from 1 to 0) or if the pause counter is increased above 1 (since positive counters are
    // supported and required for the individual sounds).
    if (alreadyUnpaused && stillUnpaused) return;

    for (const entry of this._playList.slice()) this.soundToggle(entry, pause);
  }

  isAllPaused() { return this._globalPause > 0; }

  resetGlobalPauseCounter() {
    // The global pause counter goes down without anything else happening (after a game was restored while
    // the sounds were paused: the sounds come back in the state the saved game holds).
    this._globalPause = 0;
  }

  stopAll() {
    for (const entry of this._playList.slice()) this.soundStop(entry);
  }

  stopAllSamples() {
    for (const entry of this._playList.slice()) {
      if (entry.isSample) this.soundStop(entry);
    }
  }

  soundSetSoundOn(soundOnFlag) {
    this._soundOn = !!soundOnFlag;
    this._pMidiDrv.playSwitch(this._soundOn);
  }

  soundGetSoundOn() { return this._soundOn ? 1 : 0; }

  soundGetVoices() {
    return this._pMidiDrv.getPolyphony();
  }

  soundGetTempo() { return this._dwTempo; }
  soundGetMusicType() { return this._musicType; }

  /** @returns {MusicEntry|null} */
  getSlot(obj) {
    const list = this._playList;
    for (let i = 0; i < list.length; ++i) {
      if (list[i].soundObj === obj) return list[i];
    }

    return null;
  }

  /** @returns {MusicEntry|null} */
  getFirstSlotWithStatus(status) {
    const list = this._playList;
    for (let i = 0; i < list.length; ++i) {
      if (list[i].status === status) return list[i];
    }
    return null;
  }

  pushBackSlot(slotEntry) {
    this._playList.push(slotEntry);
    // I limit this to SCI0, since it always inserts the nodes at the correct position, but no idea about >=SCI1
    if (this._soundVersion <= SciVersion.V0_LATE) this.sortPlayList();
  }

  /** The playlist, highest priority first. Do not change it. */
  getPlayList() { return this._playList; }

  setGlobalReverb(reverb) {
    reverb = toInt8(reverb);
    if (reverb !== 127) {
      // Set global reverb normally
      this._globalReverb = reverb;

      // Check the reverb of the active song...
      for (const entry of this._playList) {
        if (entry.status === kSoundPlaying) {
          if (entry.reverb === 127) this._pMidiDrv.setReverb(reverb); // Active song has no reverb: set the global reverb
          break;
        }
      }
    } else {
      // Set reverb of the active song
      for (const entry of this._playList) {
        if (entry.status === kSoundPlaying) {
          this._pMidiDrv.setReverb(entry.reverb); // Set the song's reverb
          break;
        }
      }
    }
  }

  getGlobalReverb() { return this._globalReverb; }

  getCurrentReverb() {
    return this._pMidiDrv.getReverb() & 0xff;
  }

  needsRemap() { this._needsRemap = true; }

  sortPlayList() {
    // Sort the play list in descending priority order
    this._playList.sort(musicEntryCompare);
  }

  soundInitSnd(pSnd) {
    // Remove all currently mapped channels of this MusicEntry first,
    // since they will no longer be valid.
    for (let i = 0; i < 16; ++i) {
      if (this._channelMap[i]._song === pSnd) {
        this._channelMap[i] = { _song: null, _channel: -1 };
      }
    }

    let track = pSnd.soundRes.getTrackByType(this._pMidiDrv.getPlayId());

    // If MIDI device is selected but there is no digital track in sound
    // resource try to use Adlib's digital sample if possible. Also, if the
    // track couldn't be found, load the digital track, as some games depend on
    // this (e.g. the Longbow demo).
    if (!track || (this._useDigitalSFX && track.digitalChannelNr === -1)) {
      const digital = pSnd.soundRes.getDigitalTrack();
      if (digital) track = digital;
    }

    pSnd.time = ++this._timeCounter;

    if (track) {
      let playSample;

      if (this._soundVersion <= SciVersion.V0_LATE && !this._useDigitalSFX) {
        // For SCI0 the digital sample is present in the same track as the
        // MIDI. If the user specifically requests not to use the digital
        // samples, play the MIDI data instead. If the MIDI portion of the
        // track is empty however, play the digital sample anyway. This is
        // necessary for e.g. the "Where am I?" sample in the SQ3 intro.
        playSample = false;

        if (track.channelCount === 2) {
          const chan = track.channels[0];
          if (chan.data.length < 2 || chan.data[1] === SCI_MIDI_EOT) playSample = true;
        }
      } else {
        playSample = (track.digitalChannelNr !== -1 && (this._useDigitalSFX || track.channelCount === 1));
      }

      // Play digital sample
      if (playSample) {
        const channelData = track.channels[track.digitalChannelNr].data;
        const endPart = track.digitalSampleEnd > 0 ? (track.digitalSampleSize - track.digitalSampleEnd) : 0;
        const size = Math.max(0, track.digitalSampleSize - track.digitalSampleStart - endPart);
        // Unsigned 8-bit samples (Amiga SCI1 games had signed sound data; not in scope)
        const start = Math.min(track.digitalSampleStart, channelData.length);
        pSnd.pStreamAud = makeSampleStream(channelData.subarray(start, Math.min(channelData.length, start + size)), track.digitalSampleRate);
        pSnd.pLoopStream = null;
        pSnd.soundType = SoundType.SFX;
        pSnd.hCurrentAud = 0;
        pSnd.playBed = false;
        pSnd.overridePriority = false;
        pSnd.isSample = true;
      } else {
        // play MIDI track
        pSnd.soundType = SoundType.Music;
        if (pSnd.pMidiParser === null) {
          pSnd.pMidiParser = new MidiParser_SCI(this._soundVersion, this);
          pSnd.pMidiParser.setMidiDriver(this._pMidiDrv);
          pSnd.pMidiParser.setTimerRate(this._dwTempo);
          pSnd.pMidiParser.setMasterVolume(this._masterVolume);
        }

        pSnd.pauseCounter = 0;

        // Find out what channels to filter for SCI0
        const channelFilterMask = pSnd.soundRes.getChannelFilterMask(this._pMidiDrv.getPlayId(), this._pMidiDrv.hasRhythmChannel());

        for (let i = 0; i < 16; ++i) {
          pSnd._usedChannels[i] = 0xff;
          pSnd._chan[i]._dontMap = false;
          pSnd._chan[i]._dontRemap = false;
          pSnd._chan[i]._prio = -1;
          pSnd._chan[i]._voices = -1;
          pSnd._chan[i]._mute = 0;
        }
        for (let i = 0; i < track.channelCount; ++i) {
          // skip digital channel
          if (i === track.digitalChannelNr) continue;

          const chan = track.channels[i];

          pSnd._usedChannels[i] = chan.number;
          const c = pSnd._chan[chan.number];
          // Flag 1 is exclusive towards the other flags. When it is
          // set the others won't even get evaluated. And it wouldn't
          // matter, since channels flagged with 1 operate completely
          // independent of the channel mapping.
          // For more info on the flags see the comment in
          // SoundResource::SoundResource().
          c._dontMap = c._dontMap || (chan.flags & 1) !== 0;
          // Flag 2 prevents the channel number from being remapped
          // to a different free channel on the MIDI device.
          // It's possible for a MIDI track to define the same channel
          // multiple times with different values for dontRemap.
          // This can be a problem if it is a dedicated percussion
          // channel, so always err on the side of caution.
          c._dontRemap = c._dontRemap || (chan.flags & 2) !== 0;
          if (c._prio === -1) c._prio = chan.prio;
          if (c._voices === -1) c._voices = chan.poly;
          c._mute |= ((chan.flags & 4) ? 1 : 0);
          // FIXME (ScummVM): Most MIDI tracks use the first 10 bytes for
          // fixed MIDI commands. SSCI skips those the first iteration,
          // but _does_ update channel state (including volume) with
          // them. Specifically, prio/voices, patch, volume, pan.
          // UPDATE: While we could change how we handle it, we DO
          // read the commands into the channel data arrays when we call
          // trackState(). So, I think what we do has the same result...
        }

        pSnd.pMidiParser.mainThreadBegin();
        // Disable sound looping and hold before the song is loaded
        const prevLoop = pSnd.loop;
        const prevHold = pSnd.hold;
        pSnd.loop = 0;
        pSnd.hold = -1;
        pSnd.playBed = false;
        pSnd.overridePriority = false;

        pSnd.pMidiParser.loadMusic(track, pSnd, channelFilterMask, this._soundVersion);
        pSnd.reverb = toInt8(pSnd.pMidiParser.getSongReverb());

        // Restore looping and hold
        pSnd.loop = prevLoop;
        pSnd.hold = prevHold;
        pSnd.pMidiParser.mainThreadEnd();
      }
    }
  }

  soundPlay(pSnd, restoring = false) {
    if (this._soundVersion <= SciVersion.V1_EARLY && pSnd.playBed) {
      // If pSnd->playBed, and version <= SCI1_EARLY, then kill
      // existing sounds with playBed enabled.

      for (const old of this._playList) {
        if (old !== pSnd && old.playBed) {
          // Automatically stopping old playBed song from soundPlay
          this.soundStop(old);
          break;
        }
      }
    }

    const playListCount = this._playList.length;
    let playListNo = playListCount;
    let alreadyPlaying = null;

    // searching if sound is already in _playList
    for (let i = 0; i < playListCount; i++) {
      if (this._playList[i] === pSnd) playListNo = i;
      if ((this._playList[i].status === kSoundPlaying) && (this._playList[i].pMidiParser)) alreadyPlaying = this._playList[i];
    }
    if (playListNo === playListCount) { // not found
      this._playList.push(pSnd);
    }

    pSnd.time = ++this._timeCounter;
    this.sortPlayList();

    if (pSnd.pMidiParser) {
      // Original SCI0 doesn't use this function to restore sound. The function it has
      // for that will not check priorities.
      if ((this._soundVersion <= SciVersion.V0_LATE) && alreadyPlaying && !restoring) {
        // Music already playing in SCI0?
        if (pSnd.priority > alreadyPlaying.priority) {
          // And new priority higher? pause previous music and play new one immediately.
          // Example of such case: lsl3, when getting points (jingle is played then)
          this.soundPause(alreadyPlaying);
        } else {
          // And new priority equal or lower? queue up music and play it afterwards done by
          //  SoundCommandParser::updateSci0Cues()
          // Example of such case: iceman room 14
          pSnd.status = kSoundPaused;
          return;
        }
      }
    }

    if (pSnd.isSample) {
      if (this.isDigitalSamplePlaying()) {
        // Another sample is already playing, we have to stop that one
        // SSCI is only able to play 1 sample at a time
        // In Space Quest 5 room 250 the player is able to open the air-hatch and kill himself.
        //  In that situation the scripts are playing 2 samples at the same time and the first sample
        //  is not supposed to play.
        this._pMixer.stopHandle(this._currentlyPlayingSample.hCurrentAud);
      }
      // Sierra SCI ignores volume set when playing samples via kDoSound
      //  At least freddy pharkas/CD has a script bug that sets volume to 0
      //  when playing the "score" sample
      const startTicks = restoring ? pSnd.sampleStartTicks : 0;
      pSnd.sampleStartTicks = 0;
      if (pSnd.loop > 1) {
        pSnd.pLoopStream = { loops: pSnd.loop };
        pSnd.hCurrentAud = this._pMixer.playStream(pSnd.soundType, pSnd.pStreamAud, { loops: pSnd.loop, volume: kMaxChannelVolume, startTicks });
      } else {
        // Rewind in case we play the same sample multiple times
        // (non-looped) like in pharkas right at the start
        pSnd.hCurrentAud = this._pMixer.playStream(pSnd.soundType, pSnd.pStreamAud, { loops: 1, volume: kMaxChannelVolume, startTicks });
      }
      // Remember the sample, that is now playing
      this._currentlyPlayingSample = pSnd;
    } else if (pSnd.pMidiParser) {
      pSnd.pMidiParser.mainThreadBegin();

      // Call this before initTrack(), since several sound drivers have custom channel volumes that get set in
      // initTrack() and we don't want to overwrite those with the generic values from sendInitCommands().
      // (A song restored from a saved game while paused never got them: send them when it resumes.)
      if (pSnd.status !== kSoundPaused || !pSnd.pMidiParser.hasSentInitCommands()) pSnd.pMidiParser.sendInitCommands();

      // The track init always needs to be done. Otherwise some sounds will not be properly set up.
      // It is also safe to do this for paused tracks, since the jumpToTick() command further down will parse
      // through the song from the beginning up to the resume position and ensure that the actual current voice
      // mapping, instrument and volume settings etc. are correct.
      pSnd.pMidiParser.initTrack();

      // (a script can leave a volume outside 0..127 in the sound object)
      pSnd.pMidiParser.setVolume(Math.max(0, Math.min(MUSIC_VOLUME_MAX, pSnd.volume)));

      // Disable sound looping and hold before jumpToTick is called,
      // otherwise the song may keep looping forever when it ends in jumpToTick.
      // This is needed when loading saved games, or when a game
      // stops the same sound twice (e.g. LSL3 Amiga, going left from
      // room 210 to talk with Kalalau).
      const prevLoop = pSnd.loop;
      const prevHold = pSnd.hold;
      pSnd.loop = 0;
      pSnd.hold = -1;

      const fastForward = (pSnd.status === kSoundPaused) || (pSnd.status === kSoundPlaying && restoring);
      if (!fastForward) {
        pSnd.pMidiParser.jumpToTick(0);
        pSnd.ticker = 0; // (not in ScummVM, where a stale position stays until the next timer call)
      } else {
        // Fast forward to the last position and perform associated events when loading. The events of the
        // tick the song stopped at were played before it stopped (see jumpToTick's `inclusive`).
        pSnd.pMidiParser.jumpToTick(pSnd.ticker, true, true, true, true);
      }

      // Restore looping and hold
      pSnd.loop = prevLoop;
      pSnd.hold = prevHold;
      pSnd.pMidiParser.mainThreadEnd();
    }

    pSnd.status = kSoundPlaying;

    this.remapChannels();
  }

  soundStop(pSnd) {
    const previousStatus = pSnd.status;
    pSnd.status = kSoundStopped;

    if (pSnd.isSample) {
      if (this._currentlyPlayingSample === pSnd) this._currentlyPlayingSample = null;
      this._pMixer.stopHandle(pSnd.hCurrentAud);
    }

    if (pSnd.pMidiParser) {
      pSnd.pMidiParser.mainThreadBegin();
      // We shouldn't call stop in case it's paused, otherwise we would send
      // allNotesOff() again
      if (previousStatus === kSoundPlaying) pSnd.pMidiParser.stop();
      pSnd.pMidiParser.mainThreadEnd();
      this.remapChannels();
    }

    pSnd.fadeStep = 0; // end fading, if fading was in progress

    // SSCI0 resumes the next available sound from the (priority ordered) list with a paused status.
    if (this._soundVersion <= SciVersion.V0_LATE && previousStatus === kSoundPlaying) {
      const next = this.getFirstSlotWithStatus(kSoundPaused);
      if (next) this.soundResume(next);
    }
  }

  soundSetVolume(pSnd, volume) {
    if (!pSnd.isSample && pSnd.pMidiParser) {
      pSnd.pMidiParser.mainThreadBegin();
      pSnd.pMidiParser.setVolume(volume);
      pSnd.pMidiParser.mainThreadEnd();
    }
  }

  // this is used to set volume of the sample, used for fading only!
  soundSetSampleVolume(pSnd, volume) {
    this._pMixer.setChannelVolume(pSnd.hCurrentAud, volume * 2); // Mixer is 0-255, SCI is 0-127
  }

  soundSetPriority(pSnd, prio) {
    pSnd.priority = prio;
    pSnd.time = ++this._timeCounter;
    this.sortPlayList();
  }

  soundKill(pSnd) {
    pSnd.status = kSoundStopped;

    this.remapChannels();

    if (pSnd.pMidiParser) {
      pSnd.pMidiParser.mainThreadBegin();
      pSnd.pMidiParser.unloadMusic();
      pSnd.pMidiParser.mainThreadEnd();
      pSnd.pMidiParser.dispose();
      pSnd.pMidiParser = null;
    }

    if (pSnd.isSample) {
      if (this._currentlyPlayingSample === pSnd) {
        // Forget about this sound, in case it was currently playing
        this._currentlyPlayingSample = null;
      }
      this._pMixer.stopHandle(pSnd.hCurrentAud);
      pSnd.pStreamAud = null;
      pSnd.pLoopStream = null;
      pSnd.isSample = false;
    }

    // Remove sound from playlist
    const i = this._playList.indexOf(pSnd);
    if (i !== -1) {
      pSnd.soundRes = null;
      this._playList.splice(i, 1);
    }
  }

  soundPause(pSnd) {
    // SCI seems not to be pausing samples played back by kDoSound at all
    //  It only stops looping samples (actually doesn't loop them again before they are unpaused)
    //  Examples: Space Quest 1 death by acid drops (pause is called even specifically for the sample)
    //             Eco Quest 1 during the intro when going to the abort-menu
    //             In both cases sierra sci keeps playing
    //            Leisure Suit Larry 1 doll scene - it seems that pausing here actually just stops
    //             further looping from happening
    //  Looped sounds are paused directly, non-looped sounds won't get paused
    if ((pSnd.pStreamAud) && (!pSnd.pLoopStream)) return;
    pSnd.pauseCounter++;
    if (pSnd.status !== kSoundPlaying) return;
    this._needsResume = true;
    pSnd.status = kSoundPaused;
    if (pSnd.pStreamAud) {
      this._pMixer.pauseHandle(pSnd.hCurrentAud, true);
    } else if (pSnd.pMidiParser) {
      pSnd.pMidiParser.mainThreadBegin();
      pSnd.pMidiParser.pause();
      pSnd.pMidiParser.mainThreadEnd();
      this.remapChannels();
    }
  }

  soundResume(pSnd) {
    if (pSnd.pauseCounter > 0) pSnd.pauseCounter--;
    if (pSnd.pauseCounter !== 0) return;
    if (pSnd.status !== kSoundPaused || (this._globalPause > 0 && !this._needsResume)) return;
    this._needsResume = (this._soundVersion > SciVersion.V0_LATE);
    if (pSnd.pStreamAud) {
      this._pMixer.pauseHandle(pSnd.hCurrentAud, false);
      pSnd.status = kSoundPlaying;
    } else {
      this.soundPlay(pSnd, true);
    }
  }

  soundToggle(pSnd, pause) {
    if (pause) this.soundPause(pSnd);
    else this.soundResume(pSnd);
  }

  soundGetMasterVolume() {
    return this._masterVolume;
  }

  soundSetMasterVolume(vol) {
    this._masterVolume = vol;

    for (const entry of this._playList) {
      if (entry.pMidiParser) entry.pMidiParser.setMasterVolume(vol);
    }
  }

  /**
   * `sendMidiCommand(cmd)` sends straight to the driver; `sendMidiCommand(pSnd, cmd)` goes through the
   * song's parser (channel remapping, mute).
   */
  sendMidiCommand(pSnd, cmd) {
    if (cmd === undefined) {
      this._pMidiDrv.send(pSnd);
      return;
    }
    if (!pSnd.pMidiParser) {
      // FPFP calls kDoSound SendMidi to mute and unmute its gameMusic2 sound
      //  object but some scenes set this to an audio sample.
      this.warn(`tried to cmdSendMidi on non midi slot (${pSnd.soundObj.toString(16)})`);
      return;
    }

    pSnd.pMidiParser.mainThreadBegin();
    pSnd.pMidiParser.sendFromScriptToDriver(cmd);
    pSnd.pMidiParser.mainThreadEnd();
  }

  isSoundActive(pSnd) {
    return this._pMixer.isSoundHandleActive(pSnd.hCurrentAud);
  }

  updateAudioStreamTicker(pSnd) {
    pSnd.ticker = this._pMixer.getSoundElapsedTicks(pSnd.hCurrentAud) & 0xffff;
  }

  remapChannels(mainThread = true) {
    if (this._soundVersion <= SciVersion.V0_LATE) return;

    // Make sure to set the mainThread argument correctly.

    const map = this.determineChannelMap();

    const currentMap = [];

    // Save current map, and then start from an empty map
    for (let i = 0; i < 16; ++i) {
      currentMap[i] = this._channelMap[i];
      this._channelMap[i] = { _song: null, _channel: -1 };
    }

    // Inform MidiParsers of any unmapped channels
    for (const song of this._playList) {
      if (!song || !song.pMidiParser) continue;

      const channelMapped = new Array(16).fill(false);

      for (let j = 0; j < 16; ++j) {
        if (map._map[j]._song === song) {
          const channel = map._map[j]._channel;
          channelMapped[channel] = true;
        }
      }

      for (let j = 0; j < 16; ++j) {
        if (!channelMapped[j]) {
          if (mainThread) song.pMidiParser.mainThreadBegin();
          song.pMidiParser.remapChannel(j, -1);
          if (mainThread) song.pMidiParser.mainThreadEnd();
        }
      }
    }

    // Now reshuffle the channels on the device.

    // First, set up any dontRemap channels
    for (let i = 0; i < 16; ++i) {
      if (!map._map[i]._song || !map._map[i]._song.pMidiParser || !map._dontRemap[i]) continue;

      this._channelMap[i] = map._map[i];
      map._map[i] = { _song: null, _channel: map._map[i]._channel }; // mark as done

      // If this channel was not yet mapped to the device, reset it
      if (!sameUsage(currentMap[i], this._channelMap[i])) {
        this.resetDeviceChannel(i, mainThread);
        const parser = this._channelMap[i]._song.pMidiParser;
        if (mainThread) parser.mainThreadBegin();
        parser.remapChannel(this._channelMap[i]._channel, i);
        if (mainThread) parser.mainThreadEnd();
      }
    }

    // Next, we look for channels which were already playing.
    // We keep those on the same device channel as before.
    for (let i = 0; i < 16; ++i) {
      if (!map._map[i]._song) continue;

      for (let j = 0; j < 16; ++j) {
        if (sameUsage(map._map[i], currentMap[j])) {
          // found it
          this._channelMap[j] = map._map[i];
          map._map[i] = { _song: null, _channel: map._map[i]._channel }; // mark as done
          break;
        }
      }
    }

    // Then, remap the rest.
    for (let i = 0; i < 16; ++i) {
      if (!map._map[i]._song || !map._map[i]._song.pMidiParser) continue;

      for (let j = this._driverLastChannel; j >= this._driverFirstChannel; --j) {
        if (this._channelMap[j]._song === null) {
          this._channelMap[j] = map._map[i];
          map._map[i] = { _song: null, _channel: map._map[i]._channel };
          const parser = this._channelMap[j]._song.pMidiParser;
          if (mainThread) parser.mainThreadBegin();
          parser.remapChannel(this._channelMap[j]._channel, j);
          if (mainThread) parser.mainThreadEnd();
          break;
        }
      }
    }

    // And finally, stop any empty channels
    for (let i = this._driverLastChannel; i >= this._driverFirstChannel; --i) {
      if (!this._channelMap[i]._song && currentMap[i]._song) this.resetDeviceChannel(i, mainThread);
    }
  }

  /** @returns {ChannelRemapping} which song channel should play on which device channel */
  determineChannelMap() {
    const map = new ChannelRemapping();
    const backupMap = new ChannelRemapping();
    map.clear();
    map._freeVoices = this._pMidiDrv.getPolyphony();

    if (!this._playList.length) return map;

    // Set reverb, either from first song, or from global (verified with KQ5 floppy
    // and LSL6 interpreters, fixes "QFG2 - Heavy reverb from city street sounds...").
    const reverb = this._playList[0].reverb;
    this._pMidiDrv.setReverb(reverb === 127 ? this._globalReverb : reverb);

    let songIndex = -1;
    for (const song of this._playList) {
      songIndex++;
      if (song.status !== kSoundPlaying) continue;

      // If song is digital, skip.
      // CHECKME (ScummVM): Is this condition correct?
      if (!song.pMidiParser) continue;

      // Store backup. If we fail to map this song, we will revert to this.
      backupMap.assign(map);

      let songMapped = true;

      for (let i = 0; i < 16; ++i) {
        const c = song._usedChannels[i];
        if (c === 0xff || c === 0xfe || c === 0x0f) continue;
        const channel = song._chan[c];
        if (channel._dontMap) continue;
        if (channel._mute) continue;

        const dontRemap = channel._dontRemap || song.playBed;

        const dc = { _song: song, _channel: c };

        // our target
        let devChannel = -1;

        if (dontRemap && map._map[c]._song === null) {
          // unremappable channel, with channel still free
          devChannel = c;
        }

        // try to find a free channel
        if (devChannel === -1) {
          for (let j = 0; j < 16; ++j) {
            if (sameUsage(map._map[j], dc)) {
              // already mapped?! (Can this happen?)
              devChannel = j;
              break;
            }
            if (map._map[j]._song) continue;

            if (j >= this._driverFirstChannel && j <= this._driverLastChannel) devChannel = j;
          }
        }

        let prio = channel._prio;
        if (prio > 0) {
          // prio > 0 means non-essential
          prio = (16 - prio) + 16 * songIndex;
        }

        if (devChannel === -1 && prio > 0) {
          // no empty channel, but this isn't an essential channel,
          // so we just skip it.
          continue;
        }

        // try to empty a previous channel if this is an essential channel
        if (devChannel === -1) {
          devChannel = map.lowestPrio();
          if (devChannel !== -1) map.evict(devChannel);
        }

        if (devChannel === -1) {
          // failed to map this song.
          songMapped = false;
          break;
        }

        if (sameUsage(map._map[devChannel], dc)) {
          // already mapped?! (Can this happen?)
          continue;
        }

        const neededVoices = channel._voices;
        // do we have enough free voices?
        if (map._freeVoices < neededVoices) {
          // We only care for essential channels.
          // Note: In early SCI1 interpreters, a song started by 'playBed'
          // would not be skipped even if some channels couldn't be
          // mapped due to voice limits. So, we treat all channels as
          // non-essential here for playBed songs.
          if (prio > 0 || (song.playBed && this._soundVersion <= SciVersion.V1_EARLY)) continue;
          do {
            const j = map.lowestPrio();
            if (j === -1) {
              // failed to free enough voices.
              songMapped = false;
              break;
            }
            map.evict(j);
          } while (map._freeVoices < neededVoices);

          if (!songMapped) {
            // failed to map this song.
            break;
          }
        }

        // We have a channel and enough free voices now.

        map._map[devChannel] = dc;
        map._voices[devChannel] = neededVoices;
        map._prio[devChannel] = prio;
        map._dontRemap[devChannel] = dontRemap;
        map._freeVoices -= neededVoices;

        if (!dontRemap || devChannel === c) {
          // If this channel fits here, we're done.
          continue;
        }

        // If this channel can't be remapped, we need to move it or fail.

        if (!map._dontRemap[c]) {
          // Target channel can be remapped, so just swap
          map.swap(devChannel, c);
          continue;
        }

        if (prio > 0) {
          // Channel collision, but this channel is non-essential,
          // so drop it.
          // TODO (ScummVM): Maybe we should have checked this before making room?
          map.evict(devChannel);
          continue;
        }

        if (map._prio[c] > 0) {
          // Channel collision, but the other channel is non-essential,
          // so we take its place.
          map.evict(c);
          map.swap(devChannel, c);
          continue;
        }

        // Otherwise, we have two essential channels claiming the same
        // device channel.
        songMapped = false;
        break;
      }

      if (!songMapped) {
        // We failed to map this song, so unmap all its channels.
        map.assign(backupMap);
      }
    }

    return map;
  }

  // The parsers need to know this for the dontMap channels...
  isDeviceChannelMapped(devChannel) {
    return this._channelMap[devChannel]._song !== null;
  }

  /** The song channel that plays on each of the 16 device channels: [{ song: MusicEntry|null, channel }]. */
  getChannelMap() {
    return this._channelMap.map((u) => ({ song: u._song, channel: u._channel }));
  }

  resetDeviceChannel(devChannel, mainThread) {
    if (mainThread) {
      this.putMidiCommandInQueue(0x0040b0 | devChannel); // sustain off
      this.putMidiCommandInQueue(0x007bb0 | devChannel); // notes off
      this.putMidiCommandInQueue(0x004bb0 | devChannel); // release voices
    } else {
      this._pMidiDrv.send(0x0040b0 | devChannel); // sustain off
      this._pMidiDrv.send(0x007bb0 | devChannel); // notes off
      this._pMidiDrv.send(0x004bb0 | devChannel); // release voices
    }
  }

  isDigitalSamplePlaying() {
    return this._currentlyPlayingSample !== null && this._pMixer.isSoundHandleActive(this._currentlyPlayingSample.hCurrentAud);
  }

  /**
   * The sound state of a saved game (ScummVM's SciMusic::saveLoadWithSerializer). Songs keep their place:
   * loadState() followed by SoundCommandParser.reconstructPlayList() plays them on from there.
   */
  saveState() {
    return {
      soundOn: this._soundOn,
      masterVolume: this.soundGetMasterVolume(),
      reverb: this._pMidiDrv.getReverb(),
      songs: this._playList.map((entry) => ({
        ...entry.saveState(),
        // how far a playing sample has got (ScummVM starts samples over after a restore)
        sampleTicks: entry.isSample ? this._pMixer.getSoundElapsedTicks(entry.hCurrentAud) : 0,
      })),
    };
  }

  loadState(state) {
    this._soundOn = !!state.soundOn;
    this.soundSetSoundOn(this._soundOn);
    this.soundSetMasterVolume(state.masterVolume);
    this.setGlobalReverb(state.reverb);

    this.clearPlayList();
    this._globalPause = 0;
    this._needsResume = this._soundVersion > SciVersion.V0_LATE;

    for (const song of state.songs) {
      const curSong = new MusicEntry(this._soundVersion);
      curSong.loadState(song);
      this._playList.push(curSong);
    }
  }
}
