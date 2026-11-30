// Kernel functions for sound: kDoSound, kDoAudio, kDoSync (and kDoCdAudio, which kDoAudio falls through to).
// Port of ScummVM's engine/ksound.cpp for SCI0 - SCI1.1; the work is done by s.sound (sound/index.js).
// None of these is a generator: they never call into scripts and never wait.
//
// Left out: the SCI32 functions (kDoAudio32, kDoSoundMac32, kSetLanguage...), and the games that route
// kDoAudio to CD audio tracks (Jones CD, the CD audio version of Mixed-Up Mother Goose).

import { SciVersion, toSigned } from '../sci-version.js';
import { SoundType } from '../sound/output.js';
import {
  kSciAudioWPlay, kSciAudioPlay, kSciAudioStop, kSciAudioPause, kSciAudioResume, kSciAudioPosition, kSciAudioRate,
  kSciAudioVolume, kSciAudioLanguage, kSciAudioCD, kSciAudioSyncStart, kSciAudioSyncNext, kSciAudioSyncStop,
  AUDIO_VOLUME_MAX, SFX_MODULE,
} from '../sound/audio.js';

const K_LANG_NONE = 0;
const K_LANG_ENGLISH = 1;

// The subfunctions of kDoSound by number, for the three generations of the call (kernel_tables.h).
// null: a subfunction that does nothing (kDoSoundRestore, kDoSoundDummy).
const kDoSound_subops = {
  SCI0: [
    'kDoSoundInit', 'kDoSoundPlay', null /* Restore */, 'kDoSoundDispose', 'kDoSoundMute', 'kDoSoundStop',
    'kDoSoundPause', 'kDoSoundResumeAfterRestore', 'kDoSoundMasterVolume', 'kDoSoundUpdate', 'kDoSoundFade',
    'kDoSoundGetPolyphony', 'kDoSoundStopAll',
  ],
  SCI1EARLY: [
    'kDoSoundMasterVolume', 'kDoSoundMute', null /* Restore */, 'kDoSoundGetPolyphony', 'kDoSoundUpdate',
    'kDoSoundInit', 'kDoSoundDispose', 'kDoSoundPlay', 'kDoSoundStop', 'kDoSoundPause', 'kDoSoundFade',
    'kDoSoundUpdateCues', 'kDoSoundSendMidi', 'kDoSoundGlobalReverb', 'kDoSoundSetHold', null /* Dummy (Longbow demo) */,
  ],
  SCI1LATE: [
    'kDoSoundMasterVolume', 'kDoSoundMute', null /* Restore */, 'kDoSoundGetPolyphony', 'kDoSoundGetAudioCapability',
    'kDoSoundSuspend', 'kDoSoundInit', 'kDoSoundDispose', 'kDoSoundPlay', 'kDoSoundStop', 'kDoSoundPause',
    'kDoSoundFade', 'kDoSoundSetHold', null /* Dummy */, 'kDoSoundSetVolume', 'kDoSoundSetPriority',
    'kDoSoundSetLoop', 'kDoSoundUpdateCues', 'kDoSoundSendMidi', 'kDoSoundGlobalReverb', 'kDoSoundUpdate',
  ],
};

function doSoundTable(soundVersion) {
  if (soundVersion <= SciVersion.V0_LATE) return kDoSound_subops.SCI0;
  if (soundVersion <= SciVersion.V1_EARLY) return kDoSound_subops.SCI1EARLY;
  return kDoSound_subops.SCI1LATE;
}

/** CD audio. There is no CD: what ScummVM answers when its CD manager has nothing to play. */
function kDoCdAudio(s, args) {
  const audio = s.sound.audio;
  switch (args[0]) {
    case kSciAudioPlay: {
      if (args.length < 2) return 0;

      const track = args[1];
      const startFrame = (args.length > 2) ? args[2] * 75 : 0;
      const totalFrames = (args.length > 3) ? args[3] * 75 : 0;

      return audio.audioCdPlay(track, startFrame, totalFrames);
    }
    case kSciAudioStop:
      audio.audioCdStop();

      if (s.sciVersion === SciVersion.V1_1) return 1;

      break;
    case kSciAudioPause:
      s.warn("Can't pause CD Audio");
      break;
    case kSciAudioResume:
      // This seems to be hacked up to update the CD instead of resuming
      // audio like kDoAudio does.
      audio.audioCdUpdate();
      break;
    case kSciAudioPosition:
      return audio.audioCdPosition() & 0xffff;
    case kSciAudioWPlay: // CD Audio can't be preloaded
    case kSciAudioRate: // No need to set the audio rate
    case kSciAudioVolume: // The speech setting isn't used by CD Audio
    case kSciAudioLanguage: // No need to set the language
      break;
    case kSciAudioCD:
      // Init
      return 1;
    default:
      s.warn(`kCdDoAudio: Unhandled case ${args[0]}`);
  }

  return undefined;
}

export const soundKernels = {
  /**
   * Used for synthesized music playback
   */
  DoSound(s, args) {
    const sound = s.sound;
    const subop = args[0];
    const table = doSoundTable(sound.soundVersion);
    if (subop === undefined || subop >= table.length) {
      s.warn(`kDoSound: unknown subfunction ${subop}`);
      return undefined;
    }
    const name = table[subop];
    if (name === null) return undefined;
    return sound.soundCmd[name](s, args.slice(1));
  },

  /**
   * Used for speech playback and digital soundtracks in CD games.
   */
  DoAudio(s, args) {
    const sound = s.sound;
    const audio = sound.audio;

    switch (args[0]) {
      case kSciAudioWPlay:
      case kSciAudioPlay: {
        let module;
        let number;

        audio.stopAudio();
        // In SSCI, kDoAudio handles all samples, even if started by kDoSound.
        // We manage samples started by kDoSound in SoundCommandParser.
        sound.soundCmd.stopAllSamples();

        if (args.length === 2) {
          module = SFX_MODULE;
          number = args[1];
        } else if (args.length === 6 || args.length === 8) {
          module = args[1];
          number = (((args[2] & 0xff) << 24) | ((args[3] & 0xff) << 16) | ((args[4] & 0xff) << 8) | (args[5] & 0xff)) >>> 0;
        } else {
          s.warn(`kDoAudio: Play called with an unknown number of parameters (${args.length})`);
          return 0;
        }

        if (args[0] === kSciAudioPlay) audio.incrementPlayCounter();

        // return sample length in ticks
        if (args[0] === kSciAudioWPlay) return audio.wPlayAudio(module, number) & 0xffff;
        return audio.startAudio(module, number) & 0xffff;
      }
      case kSciAudioStop:
        audio.stopAudio();
        // In SSCI, kDoAudio handles all samples, even if started by kDoSound.
        // We manage samples started by kDoSound in SoundCommandParser.
        sound.soundCmd.stopAllSamples();
        break;
      case kSciAudioPause:
        audio.pauseAudio();
        break;
      case kSciAudioResume:
        audio.resumeAudio();
        break;
      case kSciAudioPosition: {
        // SSCI queried the audio driver's AudioLoc function and returned the result.
        // The driver returned the location in ticks if audio was playing, otherwise -1.
        // The driver could only play one piece of audio at a time, and it could have
        // been playing either a digital sample from kDoSound or speech from kDoAudio.
        // We have two separate components for these interfaces, so we must check both.
        let audioPosition = audio.getAudioPosition();
        if (audioPosition === -1) {
          // kDoAudio is not playing speech, so now we check the kDoSound interface.
          // SoundCommandParser does not keep track of the audio position in ticks
          // for digital samples, so we can't return the real position. Scripts only
          // care about the exact tick value for speech, otherwise it only matters
          // if the result is -1 or not, so just return 1 if a sample is playing.
          if (sound.soundCmd.isDigitalSamplePlaying()) audioPosition = 1;
        }
        return audioPosition & 0xffff;
      }
      case kSciAudioRate:
        audio.setAudioRate(args[1] ?? 11025);
        break;
      case kSciAudioVolume: {
        let volume = toSigned(args[1] ?? 0);
        volume = volume < 0 ? 0 : volume > AUDIO_VOLUME_MAX ? AUDIO_VOLUME_MAX : volume;
        sound.mixer.setVolumeForSoundType(SoundType.Speech, volume * 2);
        break;
      }
      case kSciAudioLanguage:
        if (s.sciVersion === SciVersion.V1_1) {
          // SCI1.1: tests for digital audio support
          return 1;
        } else {
          // SCI1: sets audio language, queries current language. The audio of a language is a set of files
          // (AUDIO<nnn>.MAP and its volumes) that only the resource manager can switch; without that only
          // the built-in language answers.
          const resMan = s.resMan;
          const newLanguage = toSigned(args[1] ?? 0xffff);
          const previousLanguage = resMan.getAudioLanguage?.() ?? K_LANG_NONE;
          const setAudioLanguage = (language) => (typeof resMan.setAudioLanguage === 'function' ? !!resMan.setAudioLanguage(language) : false);

          if (newLanguage === -1) {
            if (previousLanguage === K_LANG_NONE) {
              // Initialize default language, fall back on English.
              // The original interpreter had a language global with a hard-coded initial value.
              const initialLanguage = K_LANG_ENGLISH;
              setAudioLanguage(initialLanguage);
              return initialLanguage;
            }
            return previousLanguage;
          }

          if (setAudioLanguage(newLanguage)) return newLanguage & 0xffff;
          setAudioLanguage(previousLanguage);
          return previousLanguage;
        }
      case kSciAudioCD:
        return kDoCdAudio(s, args.slice(1));

      // 3 new subops in Pharkas CD (including CD demo). kDoAudio in Pharkas sits at seg026:038C
      case 11:
        // Not sure where this is used yet
        s.warn(`kDoAudio: Unhandled case 11, ${args.length - 1} extra arguments passed`);
        break;
      case 12:
        // SSCI calls this function with no parameters from
        // the TalkRandCycle class and branches on the return
        // value like a boolean. The conjectured purpose of
        // this function is to ensure that the talker's mouth
        // does not move if there is read jitter (slow CD
        // drive, scratched CD).
        return 1;
      case 13:
        // SSCI returns a counter that increments each time a sample
        //  is played. This is used by the PointsSound and Narrator
        //  classes to detect if their sound was interrupted by
        //  another sample playing, since only one can play at a time.
        //  The counter is incremented on each kDoAudio(Play) and on
        //  each kDoSound(Play) when the sound is a sample, since SSCI
        //  just passes those on to kDoAudio.
        return audio.getPlayCounter();
      default:
        s.warn(`kDoAudio: Unhandled case ${args[0]}, ${args.length - 1} extra arguments passed`);
    }

    return undefined;
  },

  DoSync(s, args) {
    const sync = s.sound.sync;
    switch (args[0]) {
      case kSciAudioSyncStart: {
        let id;

        sync.stop();

        if (args.length === 3) {
          id = { number: args[2] };
        } else if (args.length === 7) {
          id = { module: args[2], noun: args[3] & 0xff, verb: args[4] & 0xff, cond: args[5] & 0xff, seq: args[6] & 0xff };
        } else {
          s.warn(`kDoSync: Start called with an unknown number of parameters (${args.length})`);
          return undefined;
        }

        sync.start(id, args[1]);
        break;
      }
      case kSciAudioSyncNext:
        sync.next(args[1]);
        break;
      case kSciAudioSyncStop:
        sync.stop();
        break;
      default:
        s.warn(`DoSync: Unhandled subfunction ${args[0]}`);
    }

    return undefined;
  },

  /** CD audio (reached through kDoAudio's subfunction 10). */
  DoCdAudio: kDoCdAudio,
};
