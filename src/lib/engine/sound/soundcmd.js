// SoundCommandParser: the subfunctions of kDoSound. Port of ScummVM's engines/sci/sound/soundcmd.cpp and of
// SoundCommandParser::reconstructPlayList (engine/savegame.cpp).
//
// The sound objects of the game are read and written through their selectors. `handle` (and `nodePtr`) get
// the address of the sound object itself while the sound is alive, as in ScummVM: a non-zero 16-bit value
// that identifies the MusicEntry (SciMusic.getSlot), and 0 when the sound has ended. That is not a free
// choice: the SCI0 Sound class passes its `handle`, not itself, to the stop, dispose and fade calls.

import { SciVersion, toSigned } from '../sci-version.js';
import { ResourceType } from '../../core/resource-types.js';
import { SoundResource } from './sound-resource.js';
import { MusicEntry, SoundStatus, MUSIC_VOLUME_MAX, MUSIC_MASTERVOLUME_MAX } from './music.js';
import { SIGNAL_OFFSET } from './midiparser.js';
import { SCI_TICK_USEC } from './drivers/mididriver.js';
import { SoundType } from './output.js';
import { SFX_MODULE } from './audio.js';

const { kSoundStopped, kSoundInitialized, kSoundPaused, kSoundPlaying } = SoundStatus;

// SoundFlags
const kSoundFlagFixedPriority = 2;

const clip = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export class SoundCommandParser {
  /**
   * @param {object} s the engine state
   * @param {import('./music.js').SciMusic} music
   * @param {import('./audio.js').AudioPlayer} audio
   * @param {number} soundVersion a SciVersion: the game's DoSound type
   * @param {boolean} useDigitalSFX prefer the digital version of a sound effect
   */
  constructor(s, music, audio, soundVersion, useDigitalSFX) {
    this._s = s;
    this._music = music;
    this._audio = audio;
    this._soundVersion = soundVersion;
    // If true and an alternative digital sound effect exists, the digital
    // sound effect is preferred instead
    this._useDigitalSFX = useDigitalSFX;
  }

  kDoSoundInit(s, args) {
    this.processInitSound(args[0]);
    return undefined;
  }

  getSoundResourceId(obj) {
    return this._s.readSelector(obj, this._s.sel.number);
  }

  initSoundResource(newSound) {
    const s = this._s;
    if (newSound.resourceId) {
      newSound.soundRes = new SoundResource(newSound.resourceId, s.resMan, this._soundVersion, (m) => s.warn?.(m));
      if (!newSound.soundRes.exists()) newSound.soundRes = null;
    } else {
      newSound.soundRes = null;
    }

    // In SCI1.1 games, sound effects are started from here. If we can find
    // a relevant audio resource, play it, otherwise switch to synthesized
    // effects. If the resource exists, play it using map 65535 (sound
    // effects map)
    if (s.sciVersion >= SciVersion.V1_1 && this._audio.hasAudio(newSound.resourceId)) {
      // Found a relevant audio resource, create an audio stream if there is
      // no associated sound resource, or if both resources exist and the
      // user wants the digital version.
      if (this._useDigitalSFX || !newSound.soundRes) {
        const audio = this._audio.getAudioStream(newSound.resourceId, SFX_MODULE);
        newSound.pStreamAud = audio ? audio.stream : null;
        newSound.soundType = SoundType.SFX;
        newSound.isSample = newSound.pStreamAud !== null;
      }
    }

    if (!newSound.isSample && newSound.soundRes) this._music.soundInitSnd(newSound);
  }

  processInitSound(obj) {
    const s = this._s;
    const resourceId = this.getSoundResourceId(obj);

    // Check if a track with the same sound object is already playing
    const oldSound = this._music.getSlot(obj);
    if (oldSound) {
      if (this._soundVersion <= SciVersion.V0_LATE) this._music.soundKill(oldSound);
      else this.processDisposeSound(obj);
    }

    const newSound = new MusicEntry(this._soundVersion);
    newSound.resourceId = resourceId;
    newSound.soundObj = obj;
    newSound.loop = s.readSelector(obj, s.sel.loop);
    newSound.overridePriority = false;
    if (this._soundVersion <= SciVersion.V0_LATE) newSound.priority = toSigned(s.readSelector(obj, s.sel.priority));
    else newSound.priority = s.readSelector(obj, s.sel.priority) & 0xff;
    if (this._soundVersion >= SciVersion.V1_EARLY) newSound.volume = clip(s.readSelector(obj, s.sel.vol), 0, MUSIC_VOLUME_MAX);
    newSound.reverb = -1; // initialize to SCI invalid, it'll be set correctly in soundInitSnd() below

    this.initSoundResource(newSound);

    this._music.pushBackSlot(newSound);

    if (newSound.soundRes || newSound.isSample) {
      // Notify the engine
      if (this._soundVersion <= SciVersion.V0_LATE) s.writeSelector(obj, s.sel.state, kSoundInitialized);
      else s.writeSelector(obj, s.sel.nodePtr, obj);
    }
  }

  kDoSoundPlay(s, args) {
    let playBed = false;
    if (args.length >= 2 && args[1] !== 0) playBed = true;
    this.processPlaySound(args[0], playBed);
    return undefined;
  }

  processPlaySound(obj, playBed, restoring = false) {
    const s = this._s;
    let musicSlot = this._music.getSlot(obj);

    if (!musicSlot) {
      s.warn?.(`kDoSound(play): Slot not found (${obj.toString(16)}), initializing it manually`);
      // The sound hasn't been initialized for some reason, so initialize it
      // here. Happens in KQ6, room 460, when giving the creature (child) to
      // the bookworm.
      this.processInitSound(obj);
      musicSlot = this._music.getSlot(obj);
      if (!musicSlot) throw new Error('Failed to initialize uninitialized sound slot');
    }

    let resourceId;
    if (!restoring) {
      resourceId = this.getSoundResourceId(obj);
    } else {
      // Handle cases where a game was saved while track A was playing, but track B was initialized, waiting to be
      // played later. In such cases, musicSlot->resourceId contains the actual track that was playing (A), while
      // getSoundResourceId(obj) contains the track that's waiting to be played later (B).
      resourceId = musicSlot.resourceId;
    }

    if (musicSlot.resourceId !== resourceId) { // another sound loaded into struct
      this.processDisposeSound(obj);
      this.processInitSound(obj);
      // Find slot again :)
      musicSlot = this._music.getSlot(obj);
    }

    s.writeSelector(obj, s.sel.handle, obj);

    if (this._soundVersion >= SciVersion.V1_EARLY) {
      s.writeSelector(obj, s.sel.nodePtr, obj);
      s.writeSelector(obj, s.sel.min, 0);
      s.writeSelector(obj, s.sel.sec, 0);
      s.writeSelector(obj, s.sel.frame, 0);
      s.writeSelector(obj, s.sel.signal, 0);
    } else {
      s.writeSelector(obj, s.sel.state, kSoundPlaying);
    }

    musicSlot.loop = s.readSelector(obj, s.sel.loop);

    // Get song priority from either obj or soundRes
    let resourcePriority = 0xff;
    if (musicSlot.soundRes) resourcePriority = musicSlot.soundRes.getSoundPriority();
    if (!musicSlot.overridePriority && resourcePriority !== 0xff) {
      musicSlot.priority = resourcePriority;
    } else {
      musicSlot.priority = toSigned(s.readSelector(obj, s.sel.priority));
    }

    // Reset hold when starting a new song. kDoSoundSetHold is always called after
    // kDoSoundPlay to set it properly, if needed.
    musicSlot.hold = -1;
    musicSlot.playBed = playBed;
    if (this._soundVersion >= SciVersion.V1_EARLY) musicSlot.volume = toSigned(s.readSelector(obj, s.sel.vol));

    this._music.soundPlay(musicSlot, restoring);

    // Increment the sample play counter used by Pharkas CD.
    // SSCI calls kDoAudio(Play) which did this. See kDoAudio(13).
    if (this._audio && musicSlot.isSample) this._audio.incrementPlayCounter();

    // Reset any left-over signals
    musicSlot.signal = 0;
    musicSlot.fadeStep = 0;
  }

  kDoSoundDispose(s, args) {
    this.processDisposeSound(args[0]);
    return undefined;
  }

  processDisposeSound(obj) {
    const s = this._s;
    const musicSlot = this._music.getSlot(obj);
    if (!musicSlot) {
      s.warn?.(`kDoSound(dispose): Slot not found (${obj.toString(16)})`);
      return;
    }

    this.processStopSound(obj, false);

    this._music.soundKill(musicSlot);
    s.writeSelector(obj, s.sel.handle, 0);
    if (this._soundVersion >= SciVersion.V1_EARLY) s.writeSelector(obj, s.sel.nodePtr, 0);
    else s.writeSelector(obj, s.sel.state, kSoundStopped);
  }

  kDoSoundStop(s, args) {
    this.processStopSound(args[0], false);
    return undefined;
  }

  processStopSound(obj, sampleFinishedPlaying) {
    const s = this._s;
    let musicSlot = this._music.getSlot(obj);
    if (!musicSlot) {
      s.warn?.(`kDoSound(stop): Slot not found (${obj.toString(16)})`);
      return;
    }

    if (this._soundVersion <= SciVersion.V0_LATE) {
      s.writeSelector(obj, s.sel.state, kSoundStopped);
    } else {
      s.writeSelector(obj, s.sel.handle, 0);
    }

    // Set signal selector in sound SCI0 games only, when the sample has
    // finished playing. If we don't set it at all, we get a problem when using
    // vaporizer on the 2 guys. If we set it all the time, we get no music in
    // sq3new and kq1.
    // FIXME (ScummVM): This *may* be wrong, it's impossible to find out in Sierra DOS
    //        SCI, because SCI0 under DOS didn't have sfx drivers included.
    // We need to set signal in sound SCI1+ games all the time.
    if ((this._soundVersion > SciVersion.V0_LATE) || sampleFinishedPlaying) s.writeSelector(obj, s.sel.signal, SIGNAL_OFFSET);

    musicSlot.dataInc = 0;
    musicSlot.dataIncReported = 0;
    musicSlot.signal = SIGNAL_OFFSET;
    this._music.soundStop(musicSlot);

    if (this._soundVersion <= SciVersion.V0_LATE && (musicSlot = this._music.getFirstSlotWithStatus(kSoundPlaying))) {
      s.writeSelector(musicSlot.soundObj, s.sel.state, kSoundPlaying);
    }
  }

  kDoSoundPause(s, args) {
    if (this._soundVersion <= SciVersion.V0_LATE) {
      // SCI0 games give us 0/1 for either resuming or pausing the current music
      //  this one doesn't count, so pausing 2 times and resuming once means here that we are supposed to resume
      const value = args[0];
      let musicSlot = this._music.getFirstSlotWithStatus(kSoundPlaying);
      switch (value) {
        case 1:
          if (musicSlot) {
            this._music.soundPause(musicSlot);
            s.writeSelector(musicSlot.soundObj, s.sel.state, kSoundPaused);
          }
          return 0;
        case 0:
          if (!musicSlot && (musicSlot = this._music.getFirstSlotWithStatus(kSoundPaused))) {
            this._music.soundResume(musicSlot);
            s.writeSelector(musicSlot.soundObj, s.sel.state, kSoundPlaying);
            return 1;
          }
          return 0;
        default:
          s.warn?.(`kDoSound(pause): parameter ${value} is invalid for sound-sci0`);
          return 0;
      }
    }

    const obj = args[0];
    const shouldPause = args.length > 1 ? args[1] !== 0 : false;
    if (!obj) {
      // Don't unpause here, if the sound is already unpaused. The negative global pause counter
      // is not meant to be used here and will cause glitches.
      if (this._music.isAllPaused() || shouldPause) this._music.pauseAll(shouldPause);
    } else {
      const musicSlot = this._music.getSlot(obj);
      if (!musicSlot) {
        // This happens quite frequently
        return undefined;
      }

      this._music.soundToggle(musicSlot, shouldPause);
    }
    return undefined;
  }

  // SCI0 only command
  //  It's called right after restoring a game - it's responsible to kick off playing music again
  //  we don't need this at all, so we don't do anything here
  kDoSoundResumeAfterRestore() {
    return undefined;
  }

  kDoSoundMute(s, args) {
    const previousState = this._music.soundGetSoundOn();
    if (args.length > 0) this._music.soundSetSoundOn(args[0] !== 0);

    return previousState;
  }

  kDoSoundMasterVolume(s, args) {
    const acc = this._music.soundGetMasterVolume();

    if (args.length > 0) {
      const vol = clip(toSigned(args[0]), 0, MUSIC_MASTERVOLUME_MAX);
      this.setMasterVolume(vol);
    }
    return acc;
  }

  kDoSoundFade(s, args) {
    const obj = args[0];
    const argc = args.length;

    // The object can be null in several SCI0 games (e.g. Camelot, KQ1, KQ4, MUMG).
    // In this case, we just ignore the call.
    if (!obj && argc === 1) return undefined;

    const musicSlot = this._music.getSlot(obj);
    if (!musicSlot) return undefined;

    const volume = musicSlot.volume;

    switch (argc) {
      case 1: // SCI0
        // If sound is not playing currently, set signal directly
        if (musicSlot.status !== kSoundPlaying) {
          s.writeSelector(obj, s.sel.signal, SIGNAL_OFFSET);
          return undefined;
        }

        // SCI0 fades out all the time and when fadeout is done it will also
        // stop the music from playing
        musicSlot.fadeTo = 0;
        musicSlot.fadeStep = -5;
        musicSlot.fadeTickerStep = Math.trunc(10 * SCI_TICK_USEC / this._music.soundGetTempo());
        musicSlot.fadeTicker = 0;
        break;

      case 4: // SCI01+
      case 5: { // SCI1+ (SCI1 late sound scheme), with fade and continue
        const fadeTo = clip(args[1], 0, MUSIC_VOLUME_MAX);

        // argv[4] is a boolean. Scripts sometimes pass strange values,
        // but SSCI only checks for zero/non-zero. (Verified in KQ6).
        // KQ6 room 460 even passes an object, but treating this as 'true'
        // seems fine in that case.
        const stopAfterFading = (argc === 5) && args[4] !== 0;

        // Ignore the fade request if the song is already at the requested volume and
        // the stopAfterFading flag isn't being set. SSCI stored this flag in the upper
        // bit of the target volume before comparing it to the current volume.
        // Longbow relies on this in its introduction.
        if (musicSlot.volume === fadeTo && !stopAfterFading) return undefined;

        musicSlot.fadeTo = fadeTo;
        musicSlot.fadeStep = volume > musicSlot.fadeTo ? -args[3] : args[3];
        musicSlot.fadeTickerStep = Math.trunc(args[2] * SCI_TICK_USEC / this._music.soundGetTempo());
        musicSlot.fadeTicker = 0;
        musicSlot.stopAfterFading = stopAfterFading;
        break;
      }

      default:
        // (ScummVM stops here, and covers the one known case, KQ5 room 213, with a workaround that ignores the call)
        s.warn?.(`kDoSound(fade): unsupported number of arguments (${argc})`);
        return undefined;
    }

    return undefined;
  }

  kDoSoundGetPolyphony() {
    return this._music.soundGetVoices(); // Get the number of voices
  }

  kDoSoundUpdate(s, args) {
    const obj = args[0];

    const musicSlot = this._music.getSlot(obj);
    if (!musicSlot) {
      s.warn?.(`kDoSound(update): Slot not found (${obj.toString(16)})`);
      return undefined;
    }

    musicSlot.loop = s.readSelector(obj, s.sel.loop);
    // (SCI0 sound objects have no `vol`: ScummVM reads 0 for it there and silences the song)
    if (s.sel.vol > -1) {
      const objVol = clip(s.readSelector(obj, s.sel.vol), 0, 255);
      if (objVol !== musicSlot.volume) this._music.soundSetVolume(musicSlot, Math.min(objVol, MUSIC_VOLUME_MAX));
    }
    const objPrio = toSigned(s.readSelector(obj, s.sel.priority));
    if (objPrio !== musicSlot.priority) this._music.soundSetPriority(musicSlot, objPrio & 0xff);
    return undefined;
  }

  kDoSoundUpdateCues(s, args) {
    this.processUpdateCues(args[0]);
    return undefined;
  }

  processUpdateCues(obj) {
    const s = this._s;
    const musicSlot = this._music.getSlot(obj);
    if (!musicSlot) {
      s.warn?.(`kDoSound(updateCues): Slot not found (${obj.toString(16)})`);
      return;
    }

    if (musicSlot.isSample) {
      // SCI1.1 stopped the sample if the audio driver reported that no audio was playing.
      // We have two separate components that could be playing digital audio instead of
      // one driver, so we must check them both. This behavior is necessary to handle cases
      // where scripts played a sample with kDoSound and speech with kDoAudio at the same
      // time, and relied on them both signaling even though one interrupts the other.
      // Fixes LSL6 CD Electroshock scene from freezing in room 380, sHookUpLarry state 5.
      // LB2 CD's "Ra Ra Amon Ra" chant in room 710 also accidentally relies on this.
      if (s.sciVersion === SciVersion.V1_1) {
        // SSCI queried the audio driver's AudioLoc function. If it returned -1 then
        // it stopped the sound, but it could have been playing any sample or speech.
        const audioPosition = this._audio.getAudioPosition();
        if (audioPosition === -1) {
          if (!this.isDigitalSamplePlaying()) {
            this.processStopSound(obj, true);
            return;
          }
        }
      }

      // Update digital sound effect slots
      let currentLoopCounter = 0;

      if (musicSlot.pLoopStream) currentLoopCounter = this._music._pMixer.getCompleteIterations(musicSlot.hCurrentAud);

      if (currentLoopCounter !== musicSlot.sampleLoopCounter) {
        // during last time we looped at least one time, update loop accordingly
        musicSlot.loop = (musicSlot.loop - (currentLoopCounter - musicSlot.sampleLoopCounter)) & 0xffff;
        musicSlot.sampleLoopCounter = currentLoopCounter;
      }
      if (musicSlot.status === kSoundPlaying) {
        if (!this._music.isSoundActive(musicSlot)) {
          this.processStopSound(obj, true);
        } else {
          this._music.updateAudioStreamTicker(musicSlot);
        }
      } else if (musicSlot.status === kSoundPaused) {
        this._music.updateAudioStreamTicker(musicSlot);
      }
      // We get a flag from MusicEntry::doFade() here to set volume for the stream
      if (musicSlot.fadeSetVolume) {
        this._music.soundSetSampleVolume(musicSlot, clip(musicSlot.volume, 0, MUSIC_VOLUME_MAX));
        musicSlot.fadeSetVolume = false;
      }
    } else if (musicSlot.pMidiParser) {
      // Update MIDI slots
      if (musicSlot.signal === 0) {
        // A cue is reported once, as signal 127 + count. SCI0 sound objects have no `dataInc` to compare
        // with (ScummVM reads 0 for it there and reports the cue again on every call): the sound
        // remembers what it reported.
        const reported = s.sel.dataInc > -1 ? s.readSelector(obj, s.sel.dataInc) : musicSlot.dataIncReported;
        if (musicSlot.dataInc !== reported) {
          if (s.sel.dataInc > -1) s.writeSelector(obj, s.sel.dataInc, musicSlot.dataInc);
          musicSlot.dataIncReported = musicSlot.dataInc;
          s.writeSelector(obj, s.sel.signal, (musicSlot.dataInc + 127) & 0xffff);
        }
      } else {
        // Sync the signal of the sound object
        s.writeSelector(obj, s.sel.signal, musicSlot.signal);
        // We need to do this especially because state selector needs to get updated
        if (musicSlot.signal === SIGNAL_OFFSET) this.processStopSound(obj, false);
      }
    } else {
      // The sound slot has no data for the currently selected sound card.
      // An example can be found during the mud wrestling scene in LSL5, room
      // 730: sound 744 (a splat sound heard when Lana Luscious jumps in the
      // mud) only contains MIDI channel data. If a non-MIDI sound card is
      // selected (like Adlib), then the scene freezes. We also need to stop
      // the sound at this point, otherwise KQ6 Mac breaks because the rest
      // of the object needs to be reset to avoid a continuous stream of
      // sound cues.
      this.processStopSound(obj, true); // this also sets the signal selector
    }

    if (musicSlot.fadeCompleted) {
      musicSlot.fadeCompleted = false;
      // We need signal for sci0 at least in iceman as well (room 14,
      // fireworks).
      // It is also needed in other games, e.g. LSL6 when talking to the
      // receptionist.
      // TODO (ScummVM): More thoroughly check the different SCI version:
      // * SCI1late sets signal to 0xFE here. (With signal 0xFF
      //       duplicate music plays in LauraBow2CD)
      //   SCI1middle LSL1 1.000.510 does not have the 0xFE;
      //   SCI1late CastleDrBrain demo 1.000.005 does have the 0xFE.
      // * Other SCI1 games seem to rely on processStopSound to set the signal
      // * Need to check SCI0 behaviour.
      let sig;
      if (s.sciVersion >= SciVersion.V1_LATE) sig = 0x00fe;
      else sig = SIGNAL_OFFSET;
      s.writeSelector(obj, s.sel.signal, sig);
      if (this._soundVersion <= SciVersion.V0_LATE) {
        this.processStopSound(obj, false);
      } else if (musicSlot.stopAfterFading) {
        this.processStopSound(obj, false);
      }
    }

    // Sync loop selector for SCI0
    if (this._soundVersion <= SciVersion.V0_LATE) s.writeSelector(obj, s.sel.loop, musicSlot.loop);

    musicSlot.signal = 0;

    if (this._soundVersion >= SciVersion.V1_EARLY) {
      s.writeSelector(obj, s.sel.min, Math.trunc(musicSlot.ticker / 3600));
      s.writeSelector(obj, s.sel.sec, Math.trunc(musicSlot.ticker % 3600 / 60));
      s.writeSelector(obj, s.sel.frame, Math.trunc(musicSlot.ticker % 60 / 2));

      if (this._soundVersion >= SciVersion.V1_MIDDLE) {
        s.writeSelector(obj, s.sel.vol, musicSlot.volume & 0xffff);
      }
    }
  }

  kDoSoundSendMidi(s, args) {
    // The 4 parameter variant of this call is used in at least LSL1VGA, room
    // 110 (Lefty's bar), to distort the music when Larry is drunk and stands up.
    const argc = args.length;
    const obj = args[0];
    let channel = (args[1] ?? 0) & 0xf;
    let midiCmd = (argc === 5) ? args[2] & 0xff : 0xb0; // 0xB0: controller
    let controller = ((argc === 5) ? args[3] : args[2]) ?? 0;
    let param = ((argc === 5) ? args[4] : args[3]) ?? 0;

    if (argc === 4 && controller === 0xff) {
      midiCmd = 0xe0; // 0xE0: pitch wheel
      const pitch = clip(toSigned(args[3]) + 0x2000, 0x0000, 0x3fff);
      controller = pitch & 0x7f;
      param = pitch >> 7;
    }

    if (channel) channel--; // channel is given 1-based, we are using 0-based

    const midiCommand = (channel | midiCmd) | ((controller & 0xff) << 8) | ((param & 0xff) << 16);

    const musicSlot = this._music.getSlot(obj);
    if (!musicSlot) {
      s.warn?.(`kDoSound(sendMidi): Slot not found (${obj.toString(16)})`);
      return undefined;
    }
    this._music.sendMidiCommand(musicSlot, midiCommand);
    return undefined;
  }

  kDoSoundGlobalReverb(s, args) {
    const prevReverb = this._music.getCurrentReverb();
    const reverb = (args[0] ?? 0) & 0xf;

    if (args.length === 1) {
      if (reverb <= 10) this._music.setGlobalReverb(reverb);
    }

    return prevReverb;
  }

  kDoSoundSetHold(s, args) {
    const obj = args[0];

    const musicSlot = this._music.getSlot(obj);
    if (!musicSlot) {
      s.warn?.(`kDoSound(setHold): Slot not found (${obj.toString(16)})`);
      return undefined;
    }

    // Set the special hold marker ID where the song should be looped at.
    musicSlot.hold = toSigned(args[1] ?? 0);
    return undefined;
  }

  kDoSoundGetAudioCapability() {
    // Tests for digital audio support
    return 1;
  }

  kDoSoundStopAll() {
    // TODO (ScummVM): this can't be right, this gets called in kq1 - e.g. being in witch house, getting the note
    //  now the point jingle plays and after a messagebox they call this - and would stop the background effects
    //  with it. this doesn't make sense, so i disable it for now
    return undefined;
  }

  kDoSoundSetVolume(s, args) {
    const obj = args[0];
    let value = toSigned(args[1] ?? 0);

    const musicSlot = this._music.getSlot(obj);
    if (!musicSlot) {
      // Do not throw a warning if the sound can't be found, as in some games
      // this is called before the actual sound is loaded (e.g. SQ4CD, with
      // the drum sounds of the energizer bunny at the beginning), so this is
      // normal behavior.
      return undefined;
    }

    value = clip(value, 0, MUSIC_VOLUME_MAX);

    if (musicSlot.volume !== value) {
      musicSlot.volume = value;
      this._music.soundSetVolume(musicSlot, value);
      s.writeSelector(obj, s.sel.vol, value);
    }

    return undefined;
  }

  kDoSoundSetPriority(s, args) {
    const obj = args[0];
    const value = toSigned(args[1] ?? 0);

    const musicSlot = this._music.getSlot(obj);
    if (!musicSlot) return undefined;

    if (value === -1) {
      musicSlot.overridePriority = false;
      musicSlot.priority = 0;

      // NB: It seems SSCI doesn't actually reset the priority here.

      s.writeSelector(obj, s.sel.flags, s.readSelector(obj, s.sel.flags) & ~kSoundFlagFixedPriority);
    } else {
      // Scripted priority
      musicSlot.overridePriority = true;

      s.writeSelector(obj, s.sel.flags, s.readSelector(obj, s.sel.flags) | kSoundFlagFixedPriority);

      this._music.soundSetPriority(musicSlot, value & 0xff);
    }
    return undefined;
  }

  kDoSoundSetLoop(s, args) {
    const obj = args[0];
    const value = toSigned(args[1] ?? 0);

    const loopCount = value === -1 ? 0xffff : 1;
    s.writeSelector(obj, s.sel.loop, loopCount);

    const musicSlot = this._music.getSlot(obj);
    if (!musicSlot) {
      // Apparently, it's perfectly normal for a game to call cmdSetSoundLoop
      // before actually initializing the sound and adding it to the playlist
      // with cmdInitSound. Usually, it doesn't matter if the game doesn't
      // request to loop the sound, so in this case, don't throw any warning,
      // otherwise do, because the sound won't be looped.
      if (value === -1) s.warn?.(`kDoSound(setLoop): Slot not found (${obj.toString(16)}) and the song was requested to be looped`);
      return undefined;
    }

    musicSlot.loop = loopCount;

    return undefined;
  }

  kDoSoundSuspend() {
    // TODO (ScummVM): a stub there too
    return undefined;
  }

  /**
   * Synchronizes the current state of the music list to the rest of the engine, so that
   * the changes that the music code makes to the music are registered with the engine
   * scripts. SCI0 games do not poll for this themselves (SCI01 and later call
   * cmdUpdateCues regularly), so the engine calls this from kGetEvent.
   */
  updateSci0Cues() {
    // (a copy: a sound that stops lets the next one in the list start)
    for (const entry of this._music.getPlayList().slice()) {
      if (entry.status === kSoundPlaying || entry.signal) this.processUpdateCues(entry.soundObj);
    }
  }

  isDigitalSamplePlaying() {
    return this._music.isDigitalSamplePlaying();
  }

  clearPlayList() {
    this._music.clearPlayList();
  }

  stopAllSounds() {
    this._music.stopAll();
  }

  stopAllSamples() {
    this._music.stopAllSamples();
  }

  /** Plays another sound number on the first sound object of the playlist (ScummVM's debugger command). */
  startNewSound(number) {
    const song = this._music.getPlayList()[0];
    if (!song) return;
    const soundObj = song.soundObj;
    this.processDisposeSound(soundObj);
    this._s.writeSelector(soundObj, this._s.sel.number, number);
    this.processInitSound(soundObj);
    this.processPlaySound(soundObj, false);
  }

  setMasterVolume(vol) {
    // 0...15
    this._music.soundSetMasterVolume(vol);
  }

  pauseAll(pause) {
    this._music.pauseAll(pause);
  }

  resetGlobalPauseCounter() {
    this._music.resetGlobalPauseCounter();
  }

  isGlobalPauseActive() {
    return this._music.isAllPaused();
  }

  getMusicType() {
    return this._music.soundGetMusicType();
  }

  /** The resource type kLoad should load for a sound number: the audio clip when that is what will play. */
  getSoundResourceType(resourceNo) {
    if (this._useDigitalSFX && this._audio.hasAudio(resourceNo)) return ResourceType.Audio;
    return ResourceType.Sound;
  }

  /**
   * Starts a sound of a loaded game again at its saved position. Playing a sound resets things that a
   * sound in mid-flight has: ScummVM loses a fade in progress, the hold, a signal the scripts have not
   * seen yet and the signal / min / sec / frame selectors when a game is restored. Here they are kept, so
   * a restored game carries on exactly as the saved one would have.
   */
  _replaySound(entry) {
    const s = this._s;
    const obj = entry.soundObj;
    const { signal, fadeStep, hold } = entry;
    const kept = ['signal', 'min', 'sec', 'frame'].map((name) => [s.sel[name], s.readSelector(obj, s.sel[name])]);

    this.processPlaySound(obj, entry.playBed, true);

    entry.signal = signal;
    entry.fadeStep = fadeStep;
    entry.hold = hold;
    if (this._soundVersion >= SciVersion.V1_EARLY) {
      for (const [selector, value] of kept) s.writeSelector(obj, selector, value);
    }
  }

  /**
   * Brings the sounds of a loaded game back to life: every sound gets its resource again, and the ones
   * that were playing play on from where they were.
   */
  reconstructPlayList() {
    const s = this._s;
    // We store all songs here because starting songs may re-shuffle their order
    const songs = this._music.getPlayList().slice();

    for (const entry of songs) {
      this.initSoundResource(entry);

      if (entry.status === kSoundPlaying) {
        // WORKAROUND (ScummVM): PQ3 (German?) scripts can set volume negative in the
        // sound object directly without going through DoSound.
        // Since we re-read this selector when re-playing the sound after loading,
        // this will lead to unexpected behaviour. As a workaround we
        // sync the sound object's selectors here.
        s.writeSelector(entry.soundObj, s.sel.loop, entry.loop);
        s.writeSelector(entry.soundObj, s.sel.priority, entry.priority & 0xffff);
        if (this._soundVersion >= SciVersion.V1_EARLY) s.writeSelector(entry.soundObj, s.sel.vol, entry.volume & 0xffff);

        this._replaySound(entry);
      }
    }

    // Emulate the original SCI0 behavior: If no sound with status kSoundPlaying was found we
    // look for the first sound with status kSoundPaused and start that. It relies on a correctly
    // sorted playlist, but we have that...
    if (this._soundVersion <= SciVersion.V0_LATE && !this._music.getFirstSlotWithStatus(kSoundPlaying)) {
      const pSnd = this._music.getFirstSlotWithStatus(kSoundPaused);
      if (pSnd) {
        s.writeSelector(pSnd.soundObj, s.sel.loop, pSnd.loop);
        s.writeSelector(pSnd.soundObj, s.sel.priority, pSnd.priority & 0xffff);
        this._replaySound(pSnd);
      }
    }
  }
}
