// SoundResource: the tracks and channels of a sound resource, for the SCI0 (early and late) and SCI1 sound
// formats. Port of ScummVM's SoundResource (engines/sci/resource/resource_audio.cpp).
//
// SCI0: one MIDI stream for all devices, behind a header of 0x11 (early) or 0x21 (late) bytes that says which
// channels each device plays; an optional digital sample follows the stream.
// SCI1: a list of tracks, one per device type, each a list of channels (MIDI streams, or one digital sample).

import { SciVersion, sciVersionName } from '../sci-version.js';
import { ResourceType } from '../../core/resource-types.js';

const EMPTY = new Uint8Array(0);

const u16 = (data, pos) => (data[pos] ?? 0) | ((data[pos + 1] ?? 0) << 8);

/** One channel of a track (ScummVM's SoundResource::Channel). */
export class Channel {
  constructor() {
    this.number = 0;
    this.flags = 0;
    this.poly = 0;
    this.prio = 0;
    /** @type {Uint8Array} the channel's data, a view into the resource */
    this.data = EMPTY;
    // Working state of MidiParser_SCI::midiMixChannels
    this.curPos = 0;
    this.time = 0;
    this.prev = 0;
  }
}

/** One device's track (ScummVM's SoundResource::Track). */
export class Track {
  constructor() {
    this.type = 0;
    this.channelCount = 0;
    /** @type {Uint8Array|null} SCI0: the header the sound drivers read in initTrack() */
    this.header = null;
    /** @type {Channel[]} */
    this.channels = [];
    this.digitalChannelNr = -1;
    this.digitalSampleRate = 0;
    this.digitalSampleSize = 0;
    this.digitalSampleStart = 0;
    this.digitalSampleEnd = 0;
  }
}

export class SoundResource {
  /**
   * @param {number} resourceNr
   * @param {{ find(type: number, number: number): Uint8Array|null }} resMan
   * @param {number} soundVersion a SciVersion: the game's DoSound type
   * @param {(message: string) => void} [warn]
   */
  constructor(resourceNr, resMan, soundVersion, warn = () => {}) {
    this._resMan = resMan;
    this._soundVersion = soundVersion;
    this._trackCount = 0;
    /** @type {Track[]} */
    this._tracks = [];
    this._soundPriority = 0xff;
    this._resourceNr = resourceNr;
    /** @type {Uint8Array|null} */
    this._resource = resMan.find(ResourceType.Sound, resourceNr) ?? null;
    if (!this._resource) return;

    const resource = this._resource;
    const size = resource.length;

    if (soundVersion <= SciVersion.V0_LATE) {
      // SCI0 only has a header of 0x11/0x21 byte length and the actual midi track follows afterwards
      const headerSize = soundVersion === SciVersion.V0_EARLY ? 0x11 : 0x21;
      this._trackCount = 1;
      const track = new Track();
      this._tracks = [track];
      track.digitalChannelNr = -1;
      track.type = 0; // Not used for SCI0
      track.channelCount = 1;
      // Digital sample data included? -> Add an additional channel
      if (resource[0] === 2) track.channelCount++;
      // header information that can be passed to the SCI0 sound driver
      track.header = resource.subarray(0, headerSize);
      track.channels = [];
      for (let i = 0; i < track.channelCount; i++) track.channels.push(new Channel());
      const channel = track.channels[0];
      channel.flags |= 2; // don't remap (SCI0 doesn't have remapping)
      channel.data = resource.subarray(Math.min(headerSize, size));
      if (track.channelCount === 2) {
        // we need to find 0xFC (channel terminator) within the data
        const data = channel.data;
        let it = 0;
        while (it < data.length && data[it] !== 0xfc) it++;
        // Skip any following 0xFCs as well
        while (it < data.length && data[it] === 0xfc) it++;
        // Verify that there is data after the channel terminator
        if (it < data.length) {
          // Digital sample data included
          track.digitalChannelNr = 1;
          // Now adjust channels accordingly
          const sampleChannel = track.channels[1];
          sampleChannel.data = data.subarray(it);
          channel.data = data.subarray(0, it);
          // Read sample header information: offset 14 holds the frequency, offset 32 the sample length
          track.digitalSampleRate = u16(sampleChannel.data, 14);
          track.digitalSampleSize = u16(sampleChannel.data, 32);
          track.digitalSampleStart = 0;
          track.digitalSampleEnd = 0;
          sampleChannel.data = sampleChannel.data.subarray(Math.min(44, sampleChannel.data.length)); // Skip over header
        } else {
          // Early versions of SQ3 have the digital sample flag set in
          // sound 35 even though there is no digital sample.
          warn(`No digital sample data in sound resource ${resourceNr}`);
          track.channelCount--; // ignore the digital sample flag
          track.channels.length = 1;
        }
      }
    } else if (soundVersion >= SciVersion.V1_EARLY && soundVersion <= SciVersion.V1_1) {
      // Count the tracks by parsing the SCI1 sound header.
      // Must detect if the header is truncated or does not exist, because
      // some games with SCI1 sounds accidentally include a few SCI0 sounds.
      let headerPos = 0;
      let isHeaderComplete = false;
      while (headerPos < size) {
        if (resource[headerPos++] === 0xff) {
          isHeaderComplete = true;
          break;
        }
        while (headerPos < size) {
          if (resource[headerPos++] === 0xff) break;
          headerPos += 5;
        }
        this._trackCount++;
      }
      if (!isHeaderComplete || this._trackCount === 0) {
        warn(`Invalid header in sound resource ${resourceNr}`);
        // unload resource so that exists() returns false and the sound is not used
        this._trackCount = 0;
        this._resource = null;
        return;
      }

      let data = 0; // read position in the header
      for (let trackNr = 0; trackNr < this._trackCount; trackNr++) {
        // Track info starts with track type:BYTE
        // Then the channel information gets appended Unknown:WORD, ChannelOffset:WORD, ChannelSize:WORD
        // 0xFF:BYTE as terminator to end that track and begin with another track type
        // Track type 0xFF is the marker signifying the end of the tracks
        const track = new Track();
        this._tracks.push(track);
        track.type = resource[data++];
        // Counting # of channels used
        let data2 = data;
        let channelCount = 0;
        while (data2 < size && resource[data2] !== 0xff) {
          data2 += 6;
          channelCount++;
        }
        track.channelCount = 0;
        if (track.type !== 0xf0) { // Digital track marker - not supported currently
          let channelNr = 0;
          while (channelCount--) {
            const dataOffset = u16(resource, data + 2);

            if (dataOffset >= size) {
              warn(`Invalid offset inside sound resource ${resourceNr}: track ${trackNr}, channel ${channelNr}`);
              data += 6;
              continue;
            }

            let channelSize = u16(resource, data + 4);

            if (dataOffset + channelSize > size) {
              warn(`Invalid size inside sound resource ${resourceNr}: track ${trackNr}, channel ${channelNr}`);
              channelSize = size - dataOffset;
            }

            if (channelSize === 0) {
              warn(`Empty channel in sound resource ${resourceNr}: track ${trackNr}, channel ${channelNr}`);
              data += 6;
              continue;
            }

            const channel = new Channel();
            track.channels[channelNr] = channel;
            channel.data = resource.subarray(dataOffset, dataOffset + channelSize);

            channel.curPos = 0;
            channel.number = channel.data[0];

            channel.poly = (channel.data[1] ?? 0) & 0x0f;
            channel.prio = (channel.data[1] ?? 0) >> 4;
            channel.time = channel.prev = 0;
            channel.data = channel.data.subarray(Math.min(2, channel.data.length)); // skip over header
            if (channel.number === 0xfe) { // Digital channel
              track.digitalChannelNr = channelNr;
              track.digitalSampleRate = u16(channel.data, 0);
              track.digitalSampleSize = u16(channel.data, 2);
              track.digitalSampleStart = u16(channel.data, 4);
              track.digitalSampleEnd = u16(channel.data, 6);
              channel.data = channel.data.subarray(Math.min(8, channel.data.length)); // Skip over header
              channel.flags = 0;
            } else {
              channel.flags = channel.number >> 4;
              channel.number = channel.number & 0x0f;
              // Flag 1: Channel start offset is 0 instead of 10 (currently: everything 0)
              //         Also: Don't map the channel to the device at all, but still play it.
              //         It doesn't stop other sounds playing sounds on that channel, it even
              //         allows other sounds to map to this channel (in that case the dontmap
              //         channel has limited access, it can't send control change, program
              //         change and pitch wheel messages.
              //         This is basically a marker for the channel as a "real" channel
              //         (used mostly for rhythm channels on devices that have one).
              //
              // Flag 2: Don't remap the channel. It is placed in the map, but only in the
              //         exact matching slot of the channel number. All the other games except
              //         the very early ones use this flag to mark the rhythm channels.
              //
              // Flag 4: Start up muted. The channel won't be mapped (and thus, not have any
              //         output), until the mute gets removed.
            }
            track.channelCount++;
            channelNr++;
            data += 6;
          }
        } else {
          // The first byte of the 0xF0 track's channel list is priority
          this._soundPriority = resource[data] ?? 0xff;

          // Skip over digital track
          data += 6;
        }
        ++data; // Skipping 0xFF that closes channels list
      }
    } else {
      throw new Error(`SoundResource: SCI version ${sciVersionName(soundVersion)} is unsupported`);
    }
  }

  /**
   * The track for a device ("play id" of the sound driver). SCI0 has one track for all devices.
   * @param {number} type
   * @returns {Track|null}
   */
  getTrackByType(type) {
    if (this._soundVersion <= SciVersion.V0_LATE) return this._tracks[0] ?? null;

    for (let trackNr = 0; trackNr < this._trackCount; trackNr++) {
      if (this._tracks[trackNr].type === type) return this._tracks[trackNr];
    }
    return null;
  }

  /** @returns {Track|null} the first track with a digital sample channel */
  getDigitalTrack() {
    for (let trackNr = 0; trackNr < this._trackCount; trackNr++) {
      if (this._tracks[trackNr].digitalChannelNr !== -1) return this._tracks[trackNr];
    }
    return null;
  }

  /**
   * Gets the filter mask for SCI0 sound resources: bit n set = MIDI channel n is played by this hardware.
   * @param {number} hardwareMask the driver's play id (a device bit)
   * @param {boolean} wantsRhythm
   * @returns {number} 0 for SCI1 sounds
   */
  getChannelFilterMask(hardwareMask, wantsRhythm) {
    const data = this._resource;
    let channelMask = 0;

    if (this._soundVersion > SciVersion.V0_LATE || !data) return 0;

    let pos = 1; // Skip over digital sample flag

    for (let channelNr = 0; channelNr < 16; channelNr++) {
      channelMask >>= 1;

      let flags;

      if (this._soundVersion === SciVersion.V0_EARLY) {
        // Each channel is specified by a single byte
        // Upper 4 bits of the byte is a voices count
        // Lower 4 bits -> bit 0 set: use for AdLib
        //                 bit 1 set: use for PCjr
        //                 bit 2 set: use for PC speaker
        //                 bit 3 set and bit 0 clear: control channel (15)
        //                 bit 3 set and bit 0 set: rhythm channel (9)
        // Note: control channel is dynamically assigned inside the drivers,
        // but seems to be fixed at 15 in the song data.
        flags = data[pos++] ?? 0;

        // Get device bits
        flags &= 0x7;
      } else {
        // Each channel is specified by 2 bytes
        // 1st byte is voices count
        // 2nd byte is play mask, which specifies if the channel is supposed to be played
        // by the corresponding hardware

        // Skip voice count
        ++pos;

        flags = data[pos++] ?? 0;
      }

      let play;
      switch (channelNr) {
        case 15:
          // Always play control channel
          play = true;
          break;
        case 9:
          // Play rhythm channel when requested
          play = wantsRhythm || (flags & hardwareMask) !== 0;
          break;
        default:
          // Otherwise check for flag
          play = (flags & hardwareMask) !== 0;
      }

      if (play) {
        // This Channel is supposed to be played by the hardware
        channelMask |= 0x8000;
      }
    }

    return channelMask;
  }

  /** SCI0: the number of voices a channel asks for in the header (ScummVM's disabled getInitialVoiceCount). */
  getInitialVoiceCount(channel) {
    if (this._soundVersion > SciVersion.V0_LATE || !this._resource) return 0;
    const data = this._resource;
    if (this._soundVersion === SciVersion.V0_EARLY) return (data[1 + channel] ?? 0) >> 4;
    return data[1 + channel * 2] ?? 0;
  }

  getSoundPriority() { return this._soundPriority; }
  exists() { return this._resource !== null; }
  get trackCount() { return this._trackCount; }
  get tracks() { return this._tracks; }
}
