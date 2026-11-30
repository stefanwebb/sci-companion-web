// Sound resource editor: transport + piano-roll timeline of the channels a device plays, with the
// per-device channel switches, cue points, loop point, tempo (MIDI imports) and the embedded digital
// sample in a side panel. Mirrors SCICompanion's sound view and its toolbox pane.
//
// Playback goes through SoundPlayer (lib/audio/sound-player.js) into the built-in synth or a Web MIDI
// output. The AudioContext is only created on the first play (browsers require a user gesture).

import { h, button, fill, icon, downloadFile, pickFiles } from '../../app/dom.js';
import { confirmDialog, toast, showMenu } from '../../app/dialogs.js';
import { ResourceEditor } from './base.js';
import { SoundFormat } from '../../lib/core/version.js';
import {
  readSound, writeSound, validateSound, normalizeTempo, getDevices, getDeviceName, getTrack, isChannelOn,
  ticksPerSecond, Command, CONTROL_CHANNEL,
} from '../../lib/resources/sound.js';
import {
  setChannelOn, setAllChannelsOn, removeChannel, setChannelProperties, setChannelVolume, setChannelPan,
  setChannelInstrument, getChannelSettings, setLoopPoint, addCue, deleteCue, setCue, moveCue, isMandatoryCue,
  nextCueValue, setTempo, setDigitalSample, removeDigitalSample, getDigitalSample, defaultImportDevices,
  MAX_SCI1_SAMPLE_RATE,
} from '../../lib/resources/sound-ops.js';
import { importMidi, exportMidi } from '../../lib/audio/midi-file.js';
import { importWav, encodeWav } from '../../lib/audio/wav.js';
import { SoundPlayer, defaultPlaybackDevice, synthSettingsForDevice, playAudio } from '../../lib/audio/sound-player.js';
import { listMidiOutputs, FAMILY_NAMES, programFamily } from '../../lib/audio/synth.js';

const GUTTER = 104; // lane labels
const RULER = 34; // time ruler with cue / loop markers
const MIN_LANE = 34;
const MAX_LANE = 110;
const MARKER_HIT = 6;
const CHANNEL_COLORS = 7;

function formatTime(seconds, tenths = true) {
  const s = Math.max(0, seconds);
  const whole = Math.floor(s);
  const text = `${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`;
  return tenths ? `${text}.${Math.floor((s - whole) * 10)}` : text;
}

/**
 * Pairs note on / off events into bars. Notes that never get a note off (common for percussion) are
 * drawn as short hits of `hitTicks` instead of running into the next note.
 */
function extractNotes(channel, endTick, hitTicks) {
  const open = new Map();
  const notes = [];
  for (const e of channel.events) {
    const isOn = e.command === Command.NoteOn && e.data2 > 0;
    const isOff = e.command === Command.NoteOff || (e.command === Command.NoteOn && e.data2 === 0);
    if (!isOn && !isOff) continue;
    const key = e.channel * 128 + e.data1;
    const pending = open.get(key);
    if (pending) {
      pending.end = isOff ? e.tick : Math.min(e.tick, pending.start + hitTicks);
      open.delete(key);
    }
    if (isOn) {
      const note = { start: e.tick, end: -1, note: e.data1, velocity: e.data2 };
      notes.push(note);
      open.set(key, note);
    }
  }
  for (const note of open.values()) note.end = Math.max(note.start + 1, Math.min(endTick, note.start + hitTicks));
  let min = 127;
  let max = 0;
  for (const n of notes) {
    if (n.note < min) min = n.note;
    if (n.note > max) max = n.note;
  }
  return { notes, min, max };
}

const channelLabel = (channel) => `Ch ${channel.number + 1}`;

export class SoundEditor extends ResourceEditor {
  decode(bytes, version) { return readSound(bytes, version); }
  encode(model, version) { return writeSound(model, version); }

  save() {
    const warnings = validateSound(this.model);
    const ok = super.save();
    if (!ok) return false;
    for (const warning of warnings) {
      this.workspace.log(`${this.workspace.resourceTitle(this.type, this.number)}: ${warning}`, 'warning');
    }
    if (warnings.length) toast(warnings[0], 'info', 6000);
    if (this.model.canSetTempo) {
      // The resource was written at SCI's fixed 60 ticks per second; carry on with that timing.
      const position = this.positionSeconds;
      this.model = normalizeTempo(this.model);
      this._position = position * ticksPerSecond(this.model);
      this.refresh();
    }
    return true;
  }

  // ---- DOM ------------------------------------------------------------------------------------

  build() {
    this.classList.add('sound-editor');
    this.device = defaultPlaybackDevice(this.model);
    this.selectedChannel = 0;
    this.muted = new Set();
    this.loop = false;
    this.speed = 1;
    this.volume = 0.8;
    this.pixelsPerTick = 0; // 0 = fit to width
    this._position = 0;
    this._colors = null;
    this.player = null;
    this.audioContext = null;
    this.outputName = 'Built-in synth';
    this._drag = null;

    this.playButton = button('', { iconName: 'play', title: 'Play / pause (Space)', variant: 'primary', onclick: () => this.togglePlay() });
    this.stopButton = button('', { iconName: 'stop', title: 'Stop and return to the start', onclick: () => this.stop() });
    this.loopButton = button('Loop', { iconName: 'refresh', title: 'Repeat from the loop point (or the start) at the end', pressed: false, onclick: () => this.setLoop(!this.loop) });
    this.readout = h('span', { class: 'sound-readout', 'aria-live': 'off' });
    this.slider = h('input', {
      type: 'range', class: 'sound-position', min: 0, max: 1, step: 1, value: 0, 'aria-label': 'Position',
      oninput: () => this.scrubTo(Number(this.slider.value)),
      onchange: () => this.endScrub(),
    });
    this.deviceSelect = h('select', { onchange: () => this.setDevice(Number(this.deviceSelect.value)) });
    this.outputButton = button(this.outputName, { iconName: 'speaker', title: 'Where playback is sent', onclick: () => this.chooseOutput() });
    this.speedSelect = h('select', { onchange: () => this.setSpeed(Number(this.speedSelect.value)) },
      [0.25, 0.5, 0.75, 1, 1.5, 2].map((s) => h('option', { value: String(s), selected: s === 1 }, `${s}×`)));
    this.volumeSlider = h('input', {
      type: 'range', min: 0, max: 100, value: Math.round(this.volume * 100), class: 'sound-volume',
      oninput: () => {
        this.volume = Number(this.volumeSlider.value) / 100;
        if (this.player) this.player.volume = this.volume;
      },
    });
    this.signalBadge = h('span', { class: 'badge', title: 'Last cue reached during playback (signal / dataInc of the Sound object)' }, 'cue –');
    this.formatBadge = h('span', { class: 'badge' });
    this.lengthBadge = h('span', { class: 'badge' });

    this.base = h('canvas', { class: 'sound-canvas' });
    this.overlay = h('canvas', {
      class: 'sound-canvas sound-overlay',
      tabIndex: 0,
      'aria-label': 'Timeline. Click or drag to seek; drag cue and loop markers on the ruler.',
      onpointerdown: (e) => this.onPointerDown(e),
      onpointermove: (e) => this.onPointerMove(e),
      onpointerup: (e) => this.onPointerUp(e),
      onpointercancel: (e) => this.onPointerUp(e),
      onpointerleave: () => { if (!this._drag) this.overlay.style.cursor = ''; },
    });
    this.sticky = h('div', { class: 'sound-sticky' }, this.base, this.overlay);
    this.sizer = h('div', { class: 'sound-sizer' }, this.sticky);
    this.scroller = h('div', {
      class: 'sound-timeline',
      onscroll: () => { this.drawBase(); this.drawOverlay(); },
    }, this.sizer);
    this.scroller.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    this.probe = h('span', { class: 'sound-probe', 'aria-hidden': 'true' });

    this.side = h('aside', { class: 'sound-side' });
    this.dropHint = h('div', { class: 'sound-drop-hint', hidden: true }, 'Drop a .mid file to replace the music, or a .wav file to set the digital sample');
    const main = h('div', { class: 'sound-main' },
      h('div', { class: 'sound-transport' },
        h('span', { class: 'group' }, this.playButton, this.stopButton, this.loopButton),
        this.readout,
        this.slider,
        this.signalBadge,
        h('label', { class: 'field' }, 'Speed', this.speedSelect),
        h('label', { class: 'field', title: 'Preview volume' }, icon('speaker'), this.volumeSlider),
        h('span', { class: 'group' },
          button('', { iconName: 'zoomOut', title: 'Zoom out', onclick: () => this.zoomBy(1 / 1.5) }),
          button('', { iconName: 'zoomIn', title: 'Zoom in', onclick: () => this.zoomBy(1.5) }),
          button('Fit', { title: 'Fit the whole sound in the window', onclick: () => { this.pixelsPerTick = 0; this.layout(); } }))),
      this.scroller,
      this.dropHint,
      this.probe);
    this.body = h('div', { class: 'sound-body', 'data-file-drop': '' }, main, this.side);
    this.setupDrop();

    this.replaceChildren(
      h('div', { class: 'toolbar' },
        this.historyButtons(),
        h('span', { class: 'sep' }),
        button('Import MIDI', { iconName: 'upload', title: 'Replace this sound with a Standard MIDI file (.mid)', onclick: () => this.importMidiFile() }),
        button('Export MIDI', { iconName: 'download', title: 'Save the channels of the selected device as a .mid file', onclick: () => this.exportMidiFile() }),
        h('span', { class: 'sep' }),
        h('label', { class: 'field' }, 'Device', this.deviceSelect),
        this.outputButton,
        h('span', { class: 'spacer' }),
        this.lengthBadge,
        this.formatBadge),
      this.body);

    this._resize = new ResizeObserver(() => this.layout());
    this._resize.observe(this.scroller);
    // Canvas colours come from the theme tokens: re-resolve them when the theme changes.
    this._themeWatch = new MutationObserver(() => { this._colors = null; this.drawBase(); this.drawOverlay(); });
    this._themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    this._scheme = matchMedia('(prefers-color-scheme: dark)');
    this._onScheme = () => { this._colors = null; this.drawBase(); this.drawOverlay(); };
    this._scheme.addEventListener('change', this._onScheme);
  }

  refresh() {
    const sound = this.model;
    const devices = getDevices(sound);
    if (!devices.some((d) => d.type === this.device)) this.device = defaultPlaybackDevice(sound) ?? devices[0].type;
    fill(this.deviceSelect, devices.map((d) => {
      const track = getTrack(sound, d.type);
      const used = track && (track.channelIds.length || track.hasDigital);
      return h('option', { value: String(d.type), selected: d.type === this.device }, `${used ? '● ' : '○ '}${d.name}`);
    }));
    this.selectedChannel = Math.max(0, Math.min(this.selectedChannel, sound.channels.length - 1));
    this.muted = new Set([...this.muted].filter((id) => id < sound.channels.length));

    const hitTicks = Math.max(1, Math.round(ticksPerSecond(sound) / 8));
    this.lanes = sound.channels.map((channel) => ({ channel, ...extractNotes(channel, sound.totalTicks, hitTicks) }));
    this._wave = null;
    const sci1 = sound.format === SoundFormat.SCI1;
    this.formatBadge.textContent = sci1 ? 'SCI1 sound' : (sound.sci0Early ? 'early SCI0 sound' : 'SCI0 sound');
    this.lengthBadge.textContent = `${formatTime(sound.totalTicks / ticksPerSecond(sound))} · ${sound.totalTicks} ticks`;
    this.slider.max = String(Math.max(1, sound.totalTicks));
    this._position = Math.min(this._position, sound.totalTicks);

    this.reloadPlayer();
    this.renderSide();
    this.layout();
    this.updateTransport();
  }

  // ---- side panel -----------------------------------------------------------------------------

  renderSide() {
    const scroll = this.side.scrollTop;
    fill(this.side,
      this.renderChannels(),
      this.renderChannelProperties(),
      this.renderCues(),
      this.renderLoop(),
      this.model.canSetTempo && this.renderTempo(),
      this.renderDigital());
    this.side.scrollTop = scroll;
  }

  renderChannels() {
    const sound = this.model;
    const device = this.device;
    const allOn = sound.channels.length > 0 && sound.channels.every((c) => isChannelOn(sound, device, c.id)
      || (sound.format === SoundFormat.SCI0 && c.number === CONTROL_CHANNEL));
    const all = h('input', {
      type: 'checkbox', checked: allOn, title: `Play every channel on ${getDeviceName(device, sound)}`, 'aria-label': 'All channels',
      onchange: () => this.mutate((m) => { setAllChannelsOn(m, device, all.checked); }),
    });
    const rows = sound.channels.map((channel) => {
      const sci0Control = sound.format === SoundFormat.SCI0 && channel.number === CONTROL_CHANNEL;
      const on = h('input', {
        type: 'checkbox',
        checked: sci0Control || isChannelOn(sound, device, channel.id),
        disabled: sci0Control,
        title: sci0Control ? 'The control channel is always played' : 'Played by the selected device',
        'aria-label': `${channelLabel(channel)} on`,
        onclick: (e) => e.stopPropagation(),
        onchange: () => {
          const wanted = on.checked;
          let changed = false;
          this.mutate((m) => { changed = setChannelOn(m, device, channel.id, wanted); });
          if (!changed && wanted) toast(`${getDeviceName(device, sound)} already plays another channel ${channel.number + 1}.`, 'info');
        },
      });
      const mute = h('button', {
        type: 'button', class: 'btn icon ghost sound-mute', title: 'Mute while previewing', 'aria-pressed': String(this.muted.has(channel.id)),
        onclick: (e) => { e.stopPropagation(); this.toggleMute(channel.id); },
      }, 'M');
      const settings = getChannelSettings(sound, channel.id);
      const notes = this.lanes[channel.id].notes.length;
      let what = `${notes} note${notes === 1 ? '' : 's'}`;
      if (channel.number === CONTROL_CHANNEL) what = 'control';
      else if (settings.program !== null) what = `prog ${settings.program} · ${what}`;
      return h('tr', {
        'aria-selected': String(channel.id === this.selectedChannel),
        onclick: () => this.selectChannel(channel.id),
      },
      h('td', null, on),
      h('td', null, h('span', { class: 'sound-swatch', style: { background: `var(--snd-ch-${channel.number % CHANNEL_COLORS})` } }), channelLabel(channel)),
      h('td', { class: 'sound-what' }, what),
      h('td', null, mute));
    });
    const track = getTrack(sound, device);
    const digitalRow = sound.digital && sound.format === SoundFormat.SCI1 && (() => {
      const on = h('input', {
        type: 'checkbox', checked: !!track?.hasDigital, 'aria-label': 'Digital sample on',
        onchange: () => this.mutate((m) => { setChannelOn(m, device, m.channels.length, on.checked); }),
      });
      return h('tr', null, h('td', null, on), h('td', null, h('span', { class: 'sound-swatch digital' }), 'Digital'), h('td', { class: 'sound-what' }, 'sample'), h('td'));
    })();
    return h('section', null,
      h('h3', null, 'Channels'),
      h('p', { class: 'hint' }, `Ticked channels are played by ${getDeviceName(device, sound)}.`),
      sound.channels.length
        ? h('table', { class: 'grid sound-channels' },
          h('thead', null, h('tr', null, h('th', null, all), h('th', null, 'Channel'), h('th', null, 'Content'), h('th', { title: 'Mute' }, ''))),
          h('tbody', null, rows, digitalRow))
        : h('p', { class: 'hint' }, 'This sound has no channels yet. Import a MIDI file to add music.'));
  }

  numberField(label, value, { min = 0, max = 127, title, disabled = false }, apply) {
    const input = h('input', {
      type: 'number', min, max, value: value ?? '', placeholder: value === null ? '–' : '', disabled, title,
      onchange: () => {
        if (input.value.trim() === '') { this.renderSide(); return; }
        const n = Math.max(min, Math.min(max, Math.round(Number(input.value)) || 0));
        apply(n);
      },
    });
    return h('label', { class: 'form-row', title }, h('span', null, label), input);
  }

  renderChannelProperties() {
    const sound = this.model;
    const channel = sound.channels[this.selectedChannel];
    if (!channel) return null;
    const id = channel.id;
    const sci1 = sound.format === SoundFormat.SCI1;
    const settings = getChannelSettings(sound, id);
    const isControl = channel.number === CONTROL_CHANNEL;
    const number = h('select', {
      onchange: () => this.mutate((m) => { setChannelProperties(m, id, { number: Number(number.value) }); }),
    }, Array.from({ length: 16 }, (_, n) => h('option', { value: String(n), selected: n === channel.number },
      `${n + 1}${n === 9 ? ' (percussion)' : ''}${n === 15 ? ' (control)' : ''}`)));
    const synth = synthSettingsForDevice(sound, this.device);
    const mapped = settings.program === null ? null : (synth.programMap ? synth.programMap[settings.program] : settings.program);
    const family = mapped === null || isControl ? '' : FAMILY_NAMES[programFamily(mapped)];
    return h('section', null,
      h('h3', null, `${channelLabel(channel)} properties`),
      h('div', { class: 'sound-fields' },
        h('label', { class: 'form-row' }, h('span', null, 'MIDI channel'), number),
        !isControl && this.numberField('Instrument', settings.program, { title: family ? `Previewed as: ${family}` : 'Initial program number' },
          (n) => this.mutate((m) => { setChannelInstrument(m, id, n); })),
        !isControl && this.numberField('Volume', settings.volume, { title: 'Initial channel volume (controller 7)' },
          (n) => this.mutate((m) => { setChannelVolume(m, id, n); })),
        !isControl && this.numberField('Pan', settings.pan, { title: 'Initial pan (controller 10): 0 left, 64 centre, 127 right' },
          (n) => this.mutate((m) => { setChannelPan(m, id, n); })),
        sci1 && this.numberField('Voices', channel.poly, { max: 15, title: 'Number of voices the channel asks for (AdLib and other limited devices)' },
          (n) => this.mutate((m) => { setChannelProperties(m, id, { poly: n }); })),
        sci1 && this.numberField('Priority', channel.priority, { max: 15, title: 'Channel priority when voices run out (0 = most important)' },
          (n) => this.mutate((m) => { setChannelProperties(m, id, { priority: n }); })),
        sci1 && this.numberField('Flags', channel.flags, { max: 15, title: '1: locked start offset, 2: never remapped (usual for percussion), 4: starts muted' },
          (n) => this.mutate((m) => { setChannelProperties(m, id, { flags: n }); })),
        !sci1 && this.numberField('Voices', channel.voices, { max: sound.sci0Early ? 15 : 255, title: 'Initial voice count from the sound header' },
          (n) => this.mutate((m) => { setChannelProperties(m, id, { voices: n }); }))),
      family && h('p', { class: 'hint' }, `Previewed with the built-in "${family}" timbre.`),
      button('Remove channel', {
        iconName: 'trash', variant: 'danger', title: 'Delete this channel and its events from the sound',
        onclick: async () => {
          if (!(await confirmDialog('Remove channel?', `Delete ${channelLabel(channel)} and its ${channel.events.length} events from this sound? (You can undo this.)`, { okLabel: 'Remove', danger: true }))) return;
          this.mutate((m) => { removeChannel(m, id); });
        },
      }));
  }

  renderCues() {
    const sound = this.model;
    const rows = sound.cues.map((cue, index) => {
      const mandatory = isMandatoryCue(cue);
      const apply = (patch) => this.mutate((m) => { setCue(m, index, { ...m.cues[index], ...patch }); });
      const tick = h('input', { type: 'number', min: 0, max: Math.max(sound.totalTicks, cue.tick), value: cue.tick, 'aria-label': 'Tick', disabled: mandatory, onchange: () => apply({ tick: Math.max(0, Math.round(Number(tick.value)) || 0) }) });
      const value = h('input', { type: 'number', min: 0, max: cue.cumulative ? 127 : 126, value: cue.value, 'aria-label': 'Value', disabled: mandatory, onchange: () => apply({ value: Math.max(0, Math.round(Number(value.value)) || 0) }) });
      const cumulative = h('input', { type: 'checkbox', checked: cue.cumulative, 'aria-label': 'Cumulative', disabled: mandatory, onchange: () => apply({ cumulative: cumulative.checked }) });
      return h('tr', { title: mandatory ? 'Every sound with cues or a loop point starts with cue 0 at tick 0.' : `At ${formatTime(cue.tick / ticksPerSecond(sound))}` },
        h('td', null, tick), h('td', null, value), h('td', { class: 'center' }, cumulative),
        h('td', null, button('', { iconName: 'trash', variant: 'ghost', title: 'Delete cue', disabled: mandatory && (sound.cues.length > 1 || sound.loopPoint !== null), onclick: () => this.mutate((m) => { deleteCue(m, index); }) })));
    });
    return h('section', null,
      h('h3', null, 'Cues'),
      sound.cues.length
        ? h('table', { class: 'grid sound-cues' },
          h('thead', null, h('tr', null, h('th', null, 'Tick'), h('th', null, 'Value'), h('th', { title: 'Cumulative cues add their value to dataInc; others set signal' }, 'Cumul.'), h('th'))),
          h('tbody', null, rows))
        : h('p', { class: 'hint' }, 'Cues tell the game script how far the sound has played.'),
      button('Add cue at playhead', {
        iconName: 'plus',
        onclick: () => {
          const tick = Math.round(this.position);
          this.mutate((m) => {
            // Cue 0 at tick 0 is the mandatory one every sound with cues starts with; a new cue should
            // carry a value scripts can actually see.
            addCue(m, { tick, value: nextCueValue(m) || 10, cumulative: false });
          });
        },
      }));
  }

  renderLoop() {
    const sound = this.model;
    const has = sound.loopPoint !== null;
    return h('section', null,
      h('h3', null, 'Loop point'),
      h('p', { class: 'hint' }, has
        ? `Loops back to tick ${sound.loopPoint} (${formatTime(sound.loopPoint / ticksPerSecond(sound))}).`
        : 'No loop point: a looping sound restarts from the beginning.'),
      h('div', { class: 'sound-buttons' },
        button('Set at playhead', { onclick: () => { const tick = Math.round(this.position); this.mutate((m) => { setLoopPoint(m, tick); }); } }),
        button('Clear', { disabled: !has, onclick: () => this.mutate((m) => { setLoopPoint(m, null); }) })));
  }

  renderTempo() {
    return h('section', null,
      h('h3', null, 'Tempo'),
      h('div', { class: 'sound-fields' },
        this.numberField('Beats per minute', this.model.tempo, { min: 10, max: 600 }, (n) => this.mutate((m) => { setTempo(m, n); }))),
      h('p', { class: 'hint' }, 'Imported MIDI keeps its own tempo until the sound is saved; resources always play at 60 ticks per second.'));
  }

  renderDigital() {
    const sound = this.model;
    const sci1 = sound.format === SoundFormat.SCI1;
    const sample = getDigitalSample(sound);
    if (!sample && !sci1) return null;
    const used = sound.tracks.filter((t) => t.hasDigital).length;
    return h('section', null,
      h('h3', null, 'Digital sample'),
      sample
        ? h('p', { class: 'hint' }, `${sample.frequency} Hz, 8-bit, ${(sample.samples.length / Math.max(1, sample.frequency)).toFixed(2)} s (${sample.samples.length} bytes)${sci1 ? `, on for ${used} device${used === 1 ? '' : 's'}` : ''}.`)
        : h('p', { class: 'hint' }, 'A short recorded sample can be embedded and is played by devices with a DAC (import a .wav; it is reduced to 8-bit mono, 11 kHz).'),
      h('div', { class: 'sound-buttons' },
        sample && button('Play', { iconName: 'play', onclick: () => this.playSample() }),
        sci1 && button(sample ? 'Replace…' : 'Import WAV…', { iconName: 'upload', onclick: () => this.importSampleFile() }),
        sample && button('Export WAV', { iconName: 'download', onclick: () => downloadFile(`sound${this.number}-sample.wav`, encodeWav({ frequency: sample.frequency, bitsPerSample: 8, stereo: false, samples: sample.samples }), 'audio/wav') }),
        sample && button('Remove', { iconName: 'trash', variant: 'danger', onclick: () => this.mutate((m) => { removeDigitalSample(m); }) })));
  }

  selectChannel(id) {
    if (id === this.selectedChannel) return;
    this.selectedChannel = id;
    this.renderSide();
    this.drawBase();
  }

  toggleMute(id) {
    if (this.muted.has(id)) this.muted.delete(id); else this.muted.add(id);
    this.player?.setChannelMuted(id, this.muted.has(id));
    this.renderSide();
    this.drawBase();
  }

  // ---- playback ---------------------------------------------------------------------------------

  get ticksPerSecond() { return ticksPerSecond(this.model); }
  /** Playhead position in ticks. */
  get position() { return this.player && this.player.playing ? this.player.position : this._position; }
  get positionSeconds() { return this.position / this.ticksPerSecond; }
  get playing() { return !!this.player?.playing; }

  ensurePlayer() {
    if (this.player) return this.player;
    const Ctx = window.AudioContext ?? window.webkitAudioContext;
    this.audioContext = new Ctx();
    this.player = new SoundPlayer(this.audioContext);
    this.player.addEventListener('statechange', () => this.onStateChange());
    this.player.addEventListener('ended', () => { this._position = 0; this.updateTransport(); this.drawOverlay(); });
    this.player.addEventListener('cue', (e) => this.onCue(e.detail));
    this.player.volume = this.volume;
    this.player.loop = this.loop;
    this.player.speed = this.speed;
    this.reloadPlayer();
    return this.player;
  }

  /** Hands the (possibly edited) sound to the player, keeping position and play state. */
  reloadPlayer() {
    const player = this.player;
    if (!player) return;
    const wasPlaying = player.playing;
    const position = wasPlaying ? player.position : this._position;
    player.load(this.model, { device: this.device });
    for (const lane of this.lanes ?? []) player.setChannelMuted(lane.channel.id, this.muted.has(lane.channel.id));
    this._position = Math.min(position, player.duration);
    player.seek(this._position);
    if (wasPlaying) player.play();
  }

  togglePlay() {
    const player = this.ensurePlayer();
    if (player.playing) {
      player.pause();
      this._position = player.position;
    } else {
      this.stopSample();
      if (this._position >= player.duration) this._position = 0;
      player.seek(this._position);
      player.play();
    }
  }

  stop() {
    this.player?.stop();
    this.stopSample();
    this._position = 0;
    this.signalBadge.textContent = 'cue –';
    this.updateTransport();
    this.drawOverlay();
  }

  seek(tick) {
    const target = Math.max(0, Math.min(this.model.totalTicks, tick));
    this._position = target;
    if (this.player) this.player.seek(target);
    this.updateTransport();
    this.drawOverlay();
  }

  /** Scrubbing (slider or timeline drag): playback pauses for the duration so seeking stays glitch free. */
  scrubTo(tick) {
    if (this.playing) {
      this._resumeAfterScrub = true;
      this.player.pause();
    }
    this.seek(tick);
  }

  endScrub() {
    if (this._resumeAfterScrub) {
      this._resumeAfterScrub = false;
      this.player.seek(this._position);
      this.player.play();
    }
  }

  setLoop(loop) {
    this.loop = loop;
    this.loopButton.setAttribute('aria-pressed', String(loop));
    if (this.player) this.player.loop = loop;
  }

  setSpeed(speed) {
    this.speed = speed;
    if (this.player) this.player.speed = speed;
  }

  setDevice(device) {
    this.device = device;
    this.reloadPlayer();
    this.renderSide();
    this.drawBase();
    this.updateTransport();
  }

  chooseOutput() {
    const use = (output, name) => {
      this.ensurePlayer().setOutput(output);
      this.outputName = name;
      fill(this.outputButton, icon('speaker'), name);
    };
    let midiItems;
    if (!navigator.requestMIDIAccess) {
      midiItems = [{ label: 'Web MIDI is not available in this browser', disabled: true }];
    } else if (!this._midiOutputs) {
      // MIDI access (and the browser's permission prompt) is only requested when the user asks for it.
      midiItems = [{
        label: 'Look for MIDI outputs…',
        icon: 'search',
        onclick: async () => {
          this._midiOutputs = await listMidiOutputs();
          if (this.isConnected) this.chooseOutput();
        },
      }];
    } else if (this._midiOutputs.length) {
      midiItems = this._midiOutputs.map((o) => ({ label: o.name ?? 'MIDI output', icon: 'music', onclick: () => use(o, o.name ?? 'MIDI output') }));
    } else {
      midiItems = [
        { label: 'No MIDI outputs found', disabled: true },
        { label: 'Look again', icon: 'refresh', onclick: async () => { this._midiOutputs = await listMidiOutputs(); if (this.isConnected) this.chooseOutput(); } },
      ];
    }
    showMenu(this.outputButton, [
      { heading: 'Play through' },
      { label: 'Built-in synth', icon: 'speaker', onclick: () => use(null, 'Built-in synth') },
      '-',
      ...midiItems,
    ]);
  }

  onStateChange() {
    this.updateTransport();
    if (this.playing) this.startFrames();
  }

  onCue(cue) {
    this.signalBadge.textContent = cue.cumulative ? `cue +${cue.value}` : `cue ${cue.value}`;
    this.signalBadge.classList.remove('flash');
    void this.signalBadge.offsetWidth;
    this.signalBadge.classList.add('flash');
  }

  startFrames() {
    if (this._raf) return;
    const frame = () => {
      this._raf = 0;
      if (!this.isConnected) return;
      this.updateTransport();
      this.followPlayhead();
      this.drawOverlay();
      if (this.playing || this._drag) this._raf = requestAnimationFrame(frame);
    };
    this._raf = requestAnimationFrame(frame);
  }

  updateTransport() {
    const playing = this.playing;
    const tick = this.position;
    const tps = this.ticksPerSecond;
    if (this._wasPlaying !== playing) {
      this._wasPlaying = playing;
      fill(this.playButton, icon(playing ? 'pause' : 'play'));
      this.playButton.title = playing ? 'Pause (Space)' : 'Play (Space)';
    }
    const text = `${formatTime(tick / tps)} / ${formatTime(this.model.totalTicks / tps)} · tick ${Math.round(tick)}`;
    if (this.readout.textContent !== text) this.readout.textContent = text;
    if (document.activeElement !== this.slider || playing) this.slider.value = String(Math.round(tick));
  }

  playSample() {
    const sample = getDigitalSample(this.model);
    if (!sample) return;
    this.ensurePlayer();
    this.stopSample();
    if (this.audioContext.state === 'suspended') this.audioContext.resume();
    this._sample = playAudio(this.audioContext, { frequency: sample.frequency, bitsPerSample: 8, samples: sample.samples }, { volume: this.volume });
  }

  stopSample() {
    this._sample?.stop();
    this._sample = null;
  }

  // ---- import / export ------------------------------------------------------------------------

  setupDrop() {
    let depth = 0;
    const isFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
    this.body.addEventListener('dragenter', (e) => { if (isFiles(e)) { depth++; this.dropHint.hidden = false; } });
    this.body.addEventListener('dragleave', (e) => { if (isFiles(e) && --depth <= 0) { depth = 0; this.dropHint.hidden = true; } });
    this.body.addEventListener('dragover', (e) => { if (isFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    this.body.addEventListener('drop', async (e) => {
      if (!isFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      depth = 0;
      this.dropHint.hidden = true;
      const [file] = e.dataTransfer.files;
      if (!file) return;
      if (/\.midi?$/i.test(file.name)) await this.importMidiBytes(new Uint8Array(await file.arrayBuffer()), file.name);
      else if (/\.wav$/i.test(file.name)) await this.importSampleBytes(new Uint8Array(await file.arrayBuffer()), file.name);
      else toast('Drop a .mid or .wav file here.', 'info');
    });
  }

  async importMidiFile() {
    const [file] = await pickFiles({ accept: '.mid,.midi,audio/midi' });
    if (file) await this.importMidiBytes(new Uint8Array(await file.arrayBuffer()), file.name);
  }

  async importMidiBytes(bytes, name) {
    const current = this.model;
    let imported;
    try {
      const version = { ...this.game.version, SoundFormat: current.format };
      const devices = [...new Set([...defaultImportDevices(current.format), this.device])];
      imported = importMidi(bytes, version, { devices });
      if (current.sci0Early) {
        // Early SCI0 only has three play flags.
        imported.sci0Early = true;
        imported.tracks = imported.tracks.filter((t) => t.type <= 4);
      }
      if (current.priority !== null && current.priority !== undefined) imported.priority = current.priority;
      if (current.digital) {
        // The digital sample is not part of the music: keep it, on the devices that had it.
        imported.digital = current.digital;
        if (current.format === SoundFormat.SCI1) {
          const known = new Set(getDevices(imported).map((d) => d.type));
          for (const track of current.tracks) {
            if (!track.hasDigital) continue;
            if (known.has(track.type)) setChannelOn(imported, track.type, imported.channels.length, true);
            // A track for a device the editor doesn't know (e.g. Laura Bow 2's $16 track): keep it for the sample.
            else if (!imported.tracks.some((t) => t.type === track.type)) imported.tracks.push({ type: track.type, channelIds: [], hasDigital: true });
          }
        } else {
          for (const track of imported.tracks) track.hasDigital = true;
        }
      }
    } catch (e) {
      toast(`Could not import ${name}: ${e.message}`, 'error');
      return;
    }
    const hasContent = current.channels.some((c) => c.events.length);
    if (hasContent && !(await confirmDialog('Replace this sound?', `Replace all channels of this sound with the contents of ${name}? (You can undo this.)`, { okLabel: 'Replace' }))) return;
    this.player?.stop();
    this.pushUndo();
    this.model = imported;
    this._position = 0;
    this.pixelsPerTick = 0;
    this.markDirty();
    this.refresh();
    this.workspace.log(`Imported ${name}: ${imported.channels.length} channels, ${formatTime(imported.totalTicks / ticksPerSecond(imported), false)} at ${imported.tempo} bpm.`, 'info');
  }

  exportMidiFile() {
    try {
      const bytes = exportMidi(this.model, { device: this.device });
      downloadFile(`sound${this.number}.mid`, bytes, 'audio/midi');
    } catch (e) {
      toast(`Could not export: ${e.message}`, 'error');
    }
  }

  async importSampleFile() {
    const [file] = await pickFiles({ accept: '.wav,audio/wav' });
    if (file) await this.importSampleBytes(new Uint8Array(await file.arrayBuffer()), file.name);
  }

  async importSampleBytes(bytes, name) {
    if (this.model.format !== SoundFormat.SCI1) {
      toast('Digital samples can only be added to SCI1 sound resources.', 'info');
      return;
    }
    let result;
    try {
      result = importWav(bytes, { maxSampleRate: MAX_SCI1_SAMPLE_RATE, limitTo8Bit: true });
    } catch (e) {
      toast(`Could not import ${name}: ${e.message}`, 'error');
      return;
    }
    const { audio, messages } = result;
    if (this.mutate((m) => { setDigitalSample(m, { frequency: audio.frequency, data: audio.samples }); })) {
      for (const message of messages) this.workspace.log(`${name}: ${message}`, 'info');
      toast(`Imported ${name} as the digital sample.`, 'success');
    }
  }

  // ---- timeline geometry ------------------------------------------------------------------------

  /** Length of the timeline in ticks: the music, or the digital sample when that is longer. */
  get timelineTicks() {
    const sample = getDigitalSample(this.model);
    const sampleTicks = sample ? Math.ceil((sample.samples.length / Math.max(1, sample.frequency)) * this.ticksPerSecond) : 0;
    return Math.max(1, this.model.totalTicks, sampleTicks);
  }

  get fitPixelsPerTick() {
    const width = Math.max(100, (this.viewWidth ?? 600) - GUTTER - 24);
    return width / this.timelineTicks;
  }
  get ppt() { return this.pixelsPerTick || this.fitPixelsPerTick; }
  get laneCount() { return this.lanes.length + (getDigitalSample(this.model) ? 1 : 0); }
  tickToX(tick) { return GUTTER + tick * this.ppt - this.scroller.scrollLeft; }
  xToTick(x) { return (x - GUTTER + this.scroller.scrollLeft) / this.ppt; }

  layout() {
    if (!this.lanes) return;
    const viewWidth = this.scroller.clientWidth;
    const viewHeight = this.scroller.clientHeight;
    if (!viewWidth || !viewHeight) return;
    this.viewWidth = viewWidth;
    this.viewHeight = viewHeight;
    const count = Math.max(1, this.laneCount);
    this.laneHeight = Math.max(MIN_LANE, Math.min(MAX_LANE, Math.floor((viewHeight - RULER) / count)));
    const contentWidth = Math.max(viewWidth, Math.ceil(GUTTER + this.timelineTicks * this.ppt + 24));
    const contentHeight = Math.max(viewHeight, RULER + count * this.laneHeight);
    this.sizer.style.width = `${contentWidth}px`;
    this.sizer.style.height = `${contentHeight}px`;
    this.sticky.style.width = `${viewWidth}px`;
    this.sticky.style.height = `${viewHeight}px`;
    const dpr = window.devicePixelRatio || 1;
    for (const canvas of [this.base, this.overlay]) {
      canvas.width = Math.round(viewWidth * dpr);
      canvas.height = Math.round(viewHeight * dpr);
      canvas.style.width = `${viewWidth}px`;
      canvas.style.height = `${viewHeight}px`;
    }
    this.drawBase();
    this.drawOverlay();
  }

  zoomBy(factor, anchorX = (this.viewWidth ?? 0) / 2) {
    const tick = this.xToTick(anchorX);
    const fit = this.fitPixelsPerTick;
    const next = Math.max(fit, Math.min(12, this.ppt * factor));
    this.pixelsPerTick = next <= fit * 1.001 ? 0 : next;
    this.layout();
    this.scroller.scrollLeft = Math.max(0, tick * this.ppt - (anchorX - GUTTER));
  }

  onWheel(e) {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const rect = this.scroller.getBoundingClientRect();
      this.zoomBy(e.deltaY < 0 ? 1.2 : 1 / 1.2, e.clientX - rect.left);
    }
  }

  followPlayhead() {
    if (!this.playing || this._drag) return;
    const x = this.tickToX(this.position);
    if (x > this.viewWidth - 30 || x < GUTTER) {
      this.scroller.scrollLeft = Math.max(0, this.position * this.ppt - (this.viewWidth - GUTTER) * 0.15);
    }
  }

  // ---- drawing ----------------------------------------------------------------------------------

  /** Resolves theme tokens to concrete colours (canvas cannot use var() or light-dark()). */
  get colors() {
    if (this._colors) return this._colors;
    const resolve = (value) => {
      this.probe.style.color = value;
      return getComputedStyle(this.probe).color;
    };
    const c = {
      bg: resolve('var(--canvas-bg)'),
      surface: resolve('var(--surface)'),
      surface2: resolve('var(--surface-2)'),
      surface3: resolve('var(--surface-3)'),
      border: resolve('var(--border)'),
      borderStrong: resolve('var(--border-strong)'),
      text: resolve('var(--text)'),
      muted: resolve('var(--text-muted)'),
      faint: resolve('var(--text-faint)'),
      accent: resolve('var(--accent)'),
      accentSoft: resolve('var(--accent-soft)'),
      warning: resolve('var(--warning)'),
      success: resolve('var(--success)'),
      channels: Array.from({ length: CHANNEL_COLORS }, (_, i) => resolve(`var(--snd-ch-${i})`)),
      digital: resolve('var(--snd-digital)'),
    };
    this._colors = c;
    return c;
  }

  context(canvas) {
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.viewWidth, this.viewHeight);
    return ctx;
  }

  /** Seconds between ruler labels so they stay about 70 px apart. */
  get rulerStep() {
    const pxPerSecond = this.ppt * this.ticksPerSecond;
    for (const step of [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]) {
      if (step * pxPerSecond >= 70) return step;
    }
    return 1200;
  }

  drawBase() {
    if (!this.viewWidth || !this.lanes) return;
    const ctx = this.context(this.base);
    const c = this.colors;
    const w = this.viewWidth;
    const hgt = this.viewHeight;
    const scrollTop = this.scroller.scrollTop;
    const sound = this.model;
    const tps = this.ticksPerSecond;
    const ppt = this.ppt;
    const endX = this.tickToX(sound.totalTicks);

    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, w, hgt);

    // Lanes.
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, RULER, w, hgt - RULER);
    ctx.clip();
    const step = this.rulerStep;
    const firstSecond = Math.floor(this.xToTick(GUTTER) / tps / step) * step;
    const sample = getDigitalSample(sound);
    const laneCount = this.laneCount;
    for (let i = 0; i < laneCount; i++) {
      const y = RULER + i * this.laneHeight - scrollTop;
      if (y > hgt || y + this.laneHeight < RULER) continue;
      const lane = this.lanes[i];
      if (i % 2) {
        ctx.fillStyle = c.accentSoft;
        ctx.globalAlpha = 0.25;
        ctx.fillRect(GUTTER, y, w - GUTTER, this.laneHeight);
        ctx.globalAlpha = 1;
      }
      ctx.fillStyle = c.border;
      ctx.fillRect(GUTTER, y + this.laneHeight - 1, w - GUTTER, 1);
      if (!lane) {
        this.drawWaveform(ctx, sample, y, c);
        continue;
      }
      const on = isChannelOn(sound, this.device, lane.channel.id);
      const color = c.channels[lane.channel.number % CHANNEL_COLORS];
      ctx.fillStyle = color;
      ctx.globalAlpha = on ? (this.muted.has(lane.channel.id) ? 0.4 : 1) : 0.22;
      const pad = 5;
      const range = Math.max(11, lane.max - lane.min);
      const barHeight = Math.max(2, Math.min(7, (this.laneHeight - pad * 2) / (range + 1)));
      const usable = this.laneHeight - pad * 2 - barHeight;
      for (const note of lane.notes) {
        const x = GUTTER + note.start * ppt - this.scroller.scrollLeft;
        const width = Math.max(1.5, (note.end - note.start) * ppt - 0.75);
        if (x + width < GUTTER || x > w) continue;
        const rel = (note.note - lane.min + (range - (lane.max - lane.min)) / 2) / range;
        ctx.fillRect(x, y + pad + (1 - rel) * usable, width, barHeight);
      }
      ctx.globalAlpha = 1;
    }
    // Second grid lines and the end of the sound.
    ctx.fillStyle = c.border;
    for (let k = 0; ; k++) {
      const x = Math.round(this.tickToX((firstSecond + k * step) * tps));
      if (x > w) break;
      if (x >= GUTTER) {
        ctx.globalAlpha = 0.6;
        ctx.fillRect(x, RULER, 1, hgt - RULER);
        ctx.globalAlpha = 1;
      }
    }
    if (endX < w) {
      ctx.fillStyle = c.surface3;
      ctx.globalAlpha = 0.55;
      ctx.fillRect(Math.max(GUTTER, endX), RULER, w - Math.max(GUTTER, endX), hgt - RULER);
      ctx.globalAlpha = 1;
    }

    // Lane labels.
    ctx.fillStyle = c.surface;
    ctx.fillRect(0, RULER, GUTTER, hgt - RULER);
    ctx.font = '12px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < laneCount; i++) {
      const y = RULER + i * this.laneHeight - scrollTop;
      if (y > hgt || y + this.laneHeight < RULER) continue;
      const lane = this.lanes[i];
      const mid = y + this.laneHeight / 2;
      if (lane && lane.channel.id === this.selectedChannel) {
        ctx.fillStyle = c.accentSoft;
        ctx.fillRect(0, y, GUTTER, this.laneHeight - 1);
        ctx.fillStyle = c.accent;
        ctx.fillRect(0, y, 3, this.laneHeight - 1);
      }
      ctx.fillStyle = lane ? c.channels[lane.channel.number % CHANNEL_COLORS] : c.digital;
      ctx.fillRect(10, mid - 5, 10, 10);
      const on = lane ? isChannelOn(sound, this.device, lane.channel.id) || (sound.format === SoundFormat.SCI0 && lane.channel.number === CONTROL_CHANNEL)
        : !!getTrack(sound, this.device)?.hasDigital || sound.format === SoundFormat.SCI0;
      ctx.fillStyle = on ? c.text : c.faint;
      ctx.fillText(lane ? channelLabel(lane.channel) : 'Digital', 27, mid);
      if (lane && this.muted.has(lane.channel.id)) {
        ctx.fillStyle = c.warning;
        ctx.fillText('M', GUTTER - 18, mid);
      } else if (lane && lane.channel.number === CONTROL_CHANNEL) {
        ctx.fillStyle = c.faint;
        ctx.fillText('ctl', GUTTER - 26, mid);
      }
      ctx.fillStyle = c.border;
      ctx.fillRect(0, y + this.laneHeight - 1, GUTTER, 1);
    }
    ctx.fillStyle = c.borderStrong;
    ctx.fillRect(GUTTER - 1, RULER, 1, hgt - RULER);
    ctx.restore();

    // Ruler.
    ctx.fillStyle = c.surface2;
    ctx.fillRect(0, 0, w, RULER);
    ctx.fillStyle = c.borderStrong;
    ctx.fillRect(0, RULER - 1, w, 1);
    ctx.font = '11px system-ui, sans-serif';
    ctx.textBaseline = 'alphabetic';
    ctx.save();
    ctx.beginPath();
    ctx.rect(GUTTER, 0, w - GUTTER, RULER);
    ctx.clip();
    for (let k = 0; ; k++) {
      const s = Math.round((firstSecond + k * step) * 10) / 10;
      const x = Math.round(this.tickToX(s * tps));
      if (x > w) break;
      if (x < GUTTER - 60) continue;
      ctx.fillStyle = c.borderStrong;
      ctx.fillRect(x, RULER - 8, 1, 8);
      ctx.fillStyle = c.muted;
      const label = step < 1 ? formatTime(s) : formatTime(s, false);
      ctx.fillText(label, x + 4, RULER - 5);
    }
    ctx.restore();
    ctx.fillStyle = c.surface2;
    ctx.fillRect(0, 0, GUTTER - 1, RULER - 1);
    ctx.fillStyle = c.faint;
    ctx.fillText('time', 10, RULER - 5);
  }

  drawWaveform(ctx, sample, y, c) {
    if (!sample) return;
    const ppt = this.ppt;
    const samplesPerPixel = sample.frequency / (ppt * this.ticksPerSecond);
    const mid = y + this.laneHeight / 2;
    const amp = this.laneHeight / 2 - 4;
    ctx.fillStyle = c.digital;
    const startX = Math.max(GUTTER, Math.floor(this.tickToX(0)));
    for (let x = startX; x < this.viewWidth; x++) {
      const from = Math.floor((x - this.tickToX(0)) * samplesPerPixel);
      if (from >= sample.samples.length) break;
      const to = Math.min(sample.samples.length, Math.max(from + 1, Math.floor((x + 1 - this.tickToX(0)) * samplesPerPixel)));
      let min = 255;
      let max = 0;
      const stride = Math.max(1, Math.floor((to - from) / 64));
      for (let i = from; i < to; i += stride) {
        const v = sample.samples[i];
        if (v < min) min = v;
        if (v > max) max = v;
      }
      const top = mid - ((max - 128) / 128) * amp;
      const bottom = mid - ((min - 128) / 128) * amp;
      ctx.fillRect(x, top, 1, Math.max(1, bottom - top));
    }
  }

  /** Markers on the ruler: [{ kind: 'cue'|'loop', index, tick, label }] */
  get markers() {
    const sound = this.model;
    const list = sound.cues.map((cue, index) => ({ kind: 'cue', index, tick: cue.tick, label: `${cue.cumulative ? '+' : ''}${cue.value}`, fixed: isMandatoryCue(cue) }));
    if (sound.loopPoint !== null) list.push({ kind: 'loop', index: -1, tick: sound.loopPoint, label: 'loop' });
    return list;
  }

  drawOverlay() {
    if (!this.viewWidth || !this.lanes) return;
    const ctx = this.context(this.overlay);
    const c = this.colors;
    const hgt = this.viewHeight;
    ctx.save();
    ctx.beginPath();
    ctx.rect(GUTTER, 0, this.viewWidth - GUTTER, hgt);
    ctx.clip();
    ctx.font = '600 10px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    for (const marker of this.markers) {
      const dragging = this._drag?.marker && this._drag.marker.kind === marker.kind && this._drag.marker.index === marker.index;
      const tick = dragging ? this._drag.tick : marker.tick;
      const x = Math.round(this.tickToX(tick));
      if (x < GUTTER - 40 || x > this.viewWidth + 40) continue;
      const color = marker.kind === 'loop' ? c.success : c.warning;
      ctx.fillStyle = color;
      ctx.globalAlpha = marker.fixed ? 0.55 : 1;
      ctx.fillRect(x, 2, 1.5, hgt - 2);
      const text = marker.label;
      const width = ctx.measureText(text).width + 8;
      const top = marker.kind === 'loop' ? 15 : 2;
      ctx.fillRect(x, top, width, 12);
      ctx.fillStyle = c.bg;
      ctx.fillText(text, x + 4, top + 6.5);
      ctx.globalAlpha = 1;
    }
    // Playhead.
    const x = this.tickToX(this.position);
    if (x >= GUTTER - 1 && x <= this.viewWidth) {
      ctx.fillStyle = c.accent;
      ctx.fillRect(Math.round(x) - 0.5, 0, 1.5, hgt);
      ctx.beginPath();
      ctx.moveTo(x - 5, RULER - 9);
      ctx.lineTo(x + 5.5, RULER - 9);
      ctx.lineTo(x + 0.25, RULER - 1);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  // ---- pointer --------------------------------------------------------------------------------

  localPoint(e) {
    const rect = this.overlay.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  markerAt(x, y) {
    if (y >= RULER) return null;
    let best = null;
    for (const marker of this.markers) {
      if (marker.fixed) continue;
      const mx = this.tickToX(marker.tick);
      const top = marker.kind === 'loop' ? 15 : 2;
      const overLabel = x >= mx - 2 && x <= mx + 26 && y >= top && y <= top + 13;
      if (Math.abs(x - mx) <= MARKER_HIT || overLabel) {
        if (!best || Math.abs(x - mx) < Math.abs(x - this.tickToX(best.tick))) best = marker;
      }
    }
    return best;
  }

  onPointerDown(e) {
    if (e.button !== 0) return;
    const { x, y } = this.localPoint(e);
    if (x < GUTTER) {
      if (y >= RULER) {
        const lane = this.lanes[Math.floor((y - RULER + this.scroller.scrollTop) / this.laneHeight)];
        if (lane) this.selectChannel(lane.channel.id);
      }
      return;
    }
    this.overlay.setPointerCapture(e.pointerId);
    const marker = this.markerAt(x, y);
    if (marker) {
      this._drag = { marker, tick: marker.tick, moved: false };
    } else {
      this._drag = { seek: true };
      this.scrubTo(Math.round(this.xToTick(x)));
    }
    this.startFrames();
    e.preventDefault();
  }

  onPointerMove(e) {
    const { x, y } = this.localPoint(e);
    const drag = this._drag;
    if (!drag) {
      this.overlay.style.cursor = x >= GUTTER && this.markerAt(x, y) ? 'ew-resize' : (x < GUTTER ? 'pointer' : 'text');
      return;
    }
    const tick = Math.max(0, Math.min(this.model.totalTicks, Math.round(this.xToTick(Math.max(GUTTER, x)))));
    if (drag.marker) {
      if (tick !== drag.tick) drag.moved = true;
      drag.tick = tick;
    } else {
      this.scrubTo(tick);
    }
  }

  onPointerUp(e) {
    const drag = this._drag;
    if (!drag) return;
    this._drag = null;
    if (this.overlay.hasPointerCapture(e.pointerId)) this.overlay.releasePointerCapture(e.pointerId);
    if (drag.marker) {
      if (drag.moved && e.type !== 'pointercancel') {
        const { marker, tick } = drag;
        this.mutate((m) => {
          if (marker.kind === 'loop') setLoopPoint(m, tick);
          else moveCue(m, marker.index, tick);
        });
      } else {
        this.drawOverlay();
      }
    } else {
      this.endScrub();
    }
  }

  // ---- shell hooks ------------------------------------------------------------------------------

  handleKey(event, { inText }) {
    if (inText || event.metaKey || event.ctrlKey || event.altKey) return false;
    // Leave Space to focused buttons and other controls (it activates them).
    const active = document.activeElement;
    const free = !active || active === document.body || active === this.overlay || active === this || active === this.scroller;
    if (event.key === ' ') {
      if (!free) return false;
      this.togglePlay();
      return true;
    }
    if (!free) return false;
    if (event.key === 'Home') { this.seek(0); return true; }
    if (event.key === 'End') { this.seek(this.model.totalTicks); return true; }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const stepTicks = Math.max(1, Math.round(this.ticksPerSecond * (event.shiftKey ? 5 : 1)));
      this.scrubTo(this.position + (event.key === 'ArrowLeft' ? -stepTicks : stepTicks));
      this.endScrub();
      return true;
    }
    return false;
  }

  activate() {
    if (this._built) this.layout();
  }

  deactivate() {
    if (this.player?.playing) {
      this.player.pause();
      this._position = this.player.position;
    }
    this.stopSample();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.stopSample();
    this.player?.dispose();
    this.player = null;
    this.audioContext?.close?.();
    this.audioContext = null;
    this._resize?.disconnect();
    this._themeWatch?.disconnect();
    this._scheme?.removeEventListener('change', this._onScheme);
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
  }
}

customElements.define('sc-sound-editor', SoundEditor);
