// "Audio clips" tool tab: every digital audio clip the game's audio maps index (sound effects in
// resource.sfx / resource.aud, base-36 speech in resource.aud), with preview, WAV import / export,
// adding and deleting clips, and a read-only view of lip-sync data.
//
// Not backed by a single resource, so this is a plain custom element rather than a ResourceEditor.
// Changes are applied immediately (the audio volumes and maps are rebuilt), there is nothing to save.

import { h, button, fill, icon, downloadFile, pickFiles, formatBytes } from '../../app/dom.js';
import { confirmDialog, formDialog, toast } from '../../app/dialogs.js';
import { ResourceMapFormat } from '../../lib/core/version.js';
import {
  listAudio, getAudioClip, detectAudioTraits, putAudioClip, removeAudioClip, formatBase36Name,
} from '../../lib/resources/audio-map.js';
import { readAudio, writeAudioClip, getAudioDuration, AudioFlags } from '../../lib/resources/audio.js';
import { getRawSyncText } from '../../lib/resources/sync.js';
import { importWav, encodeWav, decodeWav, isWav, MAX_SIERRA_SAMPLE_RATE } from '../../lib/audio/wav.js';
import { playAudio } from '../../lib/audio/sound-player.js';

const MAX_ROWS = 3000;

const entryKey = (e) => (e.base36
  ? `${e.number}:${e.base36.noun}:${e.base36.verb}:${e.base36.cond}:${e.base36.seq}`
  : `${e.volume === null ? 'res' : 'sfx'}:${e.number}`);

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return '–';
  if (seconds < 60) return `${seconds.toFixed(2)} s`;
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}

/** Format details from a clip's header, without decoding the samples. */
function describeClip(bytes, syncSize) {
  const body = bytes.subarray(syncSize);
  if (isWav(body)) {
    const wav = decodeWav(body);
    return { format: wav.sourceFormat === 2 ? 'WAV (ADPCM)' : 'WAV', frequency: wav.frequency, bits: wav.bitsPerSample, duration: getAudioDuration(wav) };
  }
  if (body.length >= 13 && body[2] === 0x53 && body[3] === 0x4f && body[4] === 0x4c) {
    const headerSize = body[1];
    const frequency = body[6] | (body[7] << 8);
    const flags = body[8];
    const dataSize = headerSize >= 11 ? (body[9] | (body[10] << 8) | (body[11] << 16) | (body[12] << 24)) >>> 0 : body.length - 2 - headerSize;
    const sixteen = !!(flags & AudioFlags.SixteenBit);
    const compressed = !!(flags & AudioFlags.DPCM);
    const channels = flags & AudioFlags.Stereo ? 2 : 1;
    const samples = compressed ? (sixteen ? dataSize : dataSize * 2) : (sixteen ? dataSize / 2 : dataSize);
    return { format: compressed ? 'SOL (DPCM)' : 'SOL', frequency, bits: sixteen ? 16 : 8, duration: samples / channels / Math.max(1, frequency) };
  }
  return { format: 'raw', frequency: 11025, bits: 8, duration: body.length / 11025 };
}

export class AudioBrowser extends HTMLElement {
  async open({ workspace, game, tab }) {
    this.workspace = workspace;
    this.game = game;
    this.tab = tab;
    this.classList.add('editor', 'audio-browser');
    this.filterText = '';
    this.selectedKey = null;
    this.audio = null;
    this.playback = null;
    this.audioContext = null;
    this._colors = null;
    this.build();
    this.reload();
  }

  /** Nothing is ever pending: edits rebuild the audio volumes immediately. */
  save() { return true; }

  build() {
    this.tbody = h('tbody');
    this.count = h('span', { class: 'badge' });
    this.filter = h('input', {
      type: 'search', placeholder: 'Filter (number, noun, sfx, speech…)', 'aria-label': 'Filter clips', spellcheck: false,
      oninput: () => { this.filterText = this.filter.value.trim().toLowerCase(); this.renderRows(); },
    });
    this.replaceButton = button('Replace…', { iconName: 'upload', title: 'Replace the selected clip with a .wav file', onclick: () => this.replaceSelected() });
    this.exportButton = button('Export WAV', { iconName: 'download', title: 'Save the selected clip as a .wav file', onclick: () => this.exportSelected() });
    this.deleteButton = button('Delete', { iconName: 'trash', title: 'Remove the selected clip from the game', onclick: () => this.deleteSelected() });
    this.detail = h('aside', { class: 'audio-detail' });
    this.tableWrap = h('div', { class: 'table-scroll' },
      h('table', { class: 'grid audio-table' },
        h('thead', null, h('tr', null,
          ['Number', 'Noun', 'Verb', 'Case', 'Seq', 'Volume', 'Format', 'Rate', 'Bits', 'Length', 'Lip-sync', 'Size'].map((c, i) => h('th', { class: [0, 1, 2, 3, 4, 7, 8, 9, 11].includes(i) ? 'num' : '' }, c)))),
        this.tbody));
    this.body = h('div', { class: 'audio-body' }, this.tableWrap, this.detail);
    this.empty = h('div', { class: 'empty-state', hidden: true });
    this.replaceChildren(
      h('div', { class: 'toolbar' },
        button('Add clip…', { iconName: 'plus', title: 'Add a new clip from a .wav file', onclick: () => this.addClip() }),
        this.replaceButton,
        this.exportButton,
        this.deleteButton,
        h('span', { class: 'sep' }),
        this.filter,
        h('span', { class: 'spacer' }),
        this.count),
      h('div', { class: 'audio-wrap' }, this.body, this.empty));
    this._themeWatch = new MutationObserver(() => { this._colors = null; this.drawWave(); });
    this._themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  // ---- data -------------------------------------------------------------------------------------

  reload() {
    const game = this.game;
    this.traits = detectAudioTraits(game);
    let list = [];
    try {
      list = listAudio(game);
    } catch (e) {
      this.workspace.log(`Could not read the audio maps: ${e.message}`, 'error');
    }
    this.entries = list.map((entry) => {
      let info = null;
      try {
        // Only the first bytes are needed for SOL clips; subarray() does not copy.
        info = describeClip(getAudioClip(game, entry), entry.syncSize);
      } catch {
        info = null;
      }
      const kind = entry.base36 ? 'speech' : 'sfx';
      const search = [entry.number, kind, entry.volume ?? 'resource', info?.format ?? '', entry.base36 ? `n${entry.base36.noun} v${entry.base36.verb} c${entry.base36.cond} s${entry.base36.seq} ${formatBase36Name(entry.number, entry.base36)}` : ''].join(' ').toLowerCase();
      return { entry, info, key: entryKey(entry), search };
    });
    const canAdd = game.version.MapFormat >= ResourceMapFormat.SCI11 || this.traits.AudioVolumeName !== 0;
    this.canAdd = canAdd;
    const none = !this.entries.length;
    this.body.hidden = none;
    this.empty.hidden = !none;
    if (none) {
      fill(this.empty,
        h('h2', null, 'No digital audio'),
        h('p', null, this.traits.AudioVolumeName === 0
          ? 'This game has no audio volumes (resource.aud / resource.sfx). Digital audio clips are an SCI1.1 feature.'
          : 'The audio volumes of this game contain no clips.'),
        canAdd && button('Add a clip from a .wav file…', { iconName: 'plus', variant: 'primary', onclick: () => this.addClip() }));
    }
    if (!this.entries.some((r) => r.key === this.selectedKey)) this.selectedKey = this.entries[0]?.key ?? null;
    this.renderRows();
    this.select(this.selectedKey, { force: true });
  }

  get selected() { return this.entries.find((r) => r.key === this.selectedKey) ?? null; }

  renderRows() {
    const words = this.filterText.split(/\s+/).filter(Boolean);
    const visible = this.entries.filter((r) => words.every((w) => r.search.includes(w)));
    const shown = visible.slice(0, MAX_ROWS);
    this.count.textContent = visible.length === this.entries.length
      ? `${this.entries.length} clip${this.entries.length === 1 ? '' : 's'}`
      : `${visible.length} of ${this.entries.length} clips`;
    fill(this.tbody, shown.map(({ entry, info, key }) => {
      const b = entry.base36;
      return h('tr', {
        'aria-selected': String(key === this.selectedKey),
        tabIndex: 0,
        dataset: { key },
        onclick: () => this.select(key),
        ondblclick: () => { this.select(key); this.play(); },
        onkeydown: (e) => {
          if (e.key === 'Enter') { this.select(key); this.play(); e.preventDefault(); }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            const row = e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
            if (row) { row.focus(); this.select(row.dataset.key); }
            e.preventDefault();
          }
        },
      },
      h('td', { class: 'num' }, String(entry.number)),
      h('td', { class: 'num' }, b ? String(b.noun) : ''),
      h('td', { class: 'num' }, b ? String(b.verb) : ''),
      h('td', { class: 'num' }, b ? String(b.cond) : ''),
      h('td', { class: 'num' }, b ? String(b.seq) : ''),
      h('td', null, entry.volume ?? 'resource'),
      h('td', null, info?.format ?? '?'),
      h('td', { class: 'num' }, info ? `${info.frequency} Hz` : ''),
      h('td', { class: 'num' }, info ? String(info.bits) : ''),
      h('td', { class: 'num' }, info ? formatDuration(info.duration) : ''),
      h('td', null, entry.hasSync ? 'yes' : ''),
      h('td', { class: 'num' }, formatBytes(entry.size)));
    }), visible.length > shown.length && h('tr', null, h('td', { colSpan: 12, class: 'hint' }, `Showing the first ${MAX_ROWS} clips. Use the filter to narrow the list.`)));
  }

  select(key, { force = false } = {}) {
    if (key === this.selectedKey && !force) return;
    this.stop();
    this.selectedKey = key;
    for (const row of this.tbody.children) row.setAttribute('aria-selected', String(row.dataset.key === key));
    const record = this.selected;
    this.audio = null;
    this.decodeError = null;
    if (record) {
      try {
        this.audio = readAudio(getAudioClip(this.game, record.entry), this.game.version, { syncSize: record.entry.syncSize });
      } catch (e) {
        this.decodeError = e.message;
      }
    }
    const editable = !!record && record.entry.volume !== null;
    this.replaceButton.disabled = !editable;
    this.deleteButton.disabled = !editable;
    this.exportButton.disabled = !this.audio;
    this.renderDetail();
  }

  // ---- detail pane ------------------------------------------------------------------------------

  renderDetail() {
    const record = this.selected;
    if (!record) {
      fill(this.detail, h('div', { class: 'empty-state' }, h('p', null, 'Select a clip to preview it.')));
      return;
    }
    const { entry } = record;
    const audio = this.audio;
    const title = entry.base36
      ? `Speech ${entry.number} · noun ${entry.base36.noun}, verb ${entry.base36.verb}, case ${entry.base36.cond}, seq ${entry.base36.seq}`
      : `Audio ${entry.number}`;
    if (!audio) {
      fill(this.detail, h('h2', null, title), h('p', { class: 'hint' }, `This clip could not be decoded: ${this.decodeError ?? 'unknown format'}`));
      return;
    }
    this.wave = h('canvas', {
      class: 'audio-wave', tabIndex: 0, 'aria-label': 'Waveform. Click to play from that point.',
      onpointerdown: (e) => {
        const rect = this.wave.getBoundingClientRect();
        this.play(((e.clientX - rect.left) / rect.width) * getAudioDuration(audio));
      },
    });
    this.playButton = button('Play', { iconName: 'play', variant: 'primary', title: 'Play / stop (Space)', onclick: () => (this.playback ? this.stop() : this.play()) });
    this.timeLabel = h('span', { class: 'audio-time' }, `0.00 / ${getAudioDuration(audio).toFixed(2)} s`);
    const sync = audio.sync;
    const rawText = sync ? getRawSyncText(sync) : null;
    fill(this.detail,
      h('h2', null, title),
      entry.base36 && h('p', { class: 'hint' }, `File name in Sierra's tools: ${formatBase36Name(entry.number, entry.base36)}`),
      h('div', { class: 'audio-wave-wrap' }, this.wave),
      h('div', { class: 'audio-controls' }, this.playButton, this.timeLabel),
      h('dl', { class: 'audio-facts' },
        h('dt', null, 'Format'), h('dd', null, `${record.info?.format ?? audio.format}, ${audio.frequency} Hz, ${audio.bitsPerSample}-bit ${audio.stereo ? 'stereo' : 'mono'}`),
        h('dt', null, 'Length'), h('dd', null, `${getAudioDuration(audio).toFixed(2)} s (${audio.samples.length} samples)`),
        h('dt', null, 'Stored in'), h('dd', null, entry.volume ? `${entry.volume} at offset ${entry.offset}, ${formatBytes(entry.size)}` : `loose audio resource, ${formatBytes(entry.size)}`),
        audio.isClipped && h('dt', null, 'Note'), audio.isClipped && h('dd', { class: 'warn' }, 'Some samples hit the maximum level (clipping).')),
      sync && h('section', { class: 'audio-sync' },
        h('h3', null, `Lip-sync (${sync.entries.length} entries)`),
        sync.entries.length
          ? h('div', { class: 'table-scroll' }, h('table', { class: 'grid' },
            h('thead', null, h('tr', null, h('th', { class: 'num' }, 'Tick'), h('th', { class: 'num' }, 'Time'), h('th', { class: 'num' }, 'Mouth cel'))),
            h('tbody', null, sync.entries.map((s) => h('tr', null,
              h('td', { class: 'num' }, String(s.tick)), h('td', { class: 'num' }, `${(s.tick / 60).toFixed(2)} s`), h('td', { class: 'num' }, String(s.cel)))))))
          : h('p', { class: 'hint' }, 'No tick / cel entries.'),
        sync.rawData && h('p', { class: 'hint' }, rawText ? `Raw lip-sync data: ${rawText.slice(0, 200)}` : `Plus ${sync.rawData.length} bytes of Sierra's raw lip-sync data (kept as is).`)));
    this._peaks = null;
    requestAnimationFrame(() => this.drawWave());
    if (!this._waveResize) this._waveResize = new ResizeObserver(() => this.drawWave());
    this._waveResize.disconnect();
    this._waveResize.observe(this.wave);
  }

  get colors() {
    if (this._colors) return this._colors;
    const probe = h('span', { style: { display: 'none' } });
    this.append(probe);
    const resolve = (value) => { probe.style.color = value; return getComputedStyle(probe).color; };
    this._colors = { bg: resolve('var(--canvas-bg)'), wave: resolve('var(--accent)'), axis: resolve('var(--border-strong)'), head: resolve('var(--text)'), sync: resolve('var(--warning)') };
    probe.remove();
    return this._colors;
  }

  drawWave() {
    const canvas = this.wave;
    const audio = this.audio;
    if (!canvas || !audio || !canvas.isConnected) return;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      this._peaks = null;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const c = this.colors;
    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, width, height);
    // Min / max per device pixel column (first channel), computed once per size.
    const columns = Math.round(width * dpr);
    if (!this._peaks || this._peaks.length !== columns * 2) {
      const step = audio.stereo ? 2 : 1;
      const frames = Math.floor(audio.samples.length / step);
      const scale = audio.bitsPerSample === 16 ? 1 / 32768 : 1 / 128;
      const offset = audio.bitsPerSample === 16 ? 0 : 128;
      const peaks = new Float32Array(columns * 2);
      for (let x = 0; x < columns; x++) {
        const from = Math.floor((x * frames) / columns);
        const to = Math.max(from + 1, Math.floor(((x + 1) * frames) / columns));
        let min = 1;
        let max = -1;
        for (let i = from; i < to && i < frames; i++) {
          const v = (audio.samples[i * step] - offset) * scale;
          if (v < min) min = v;
          if (v > max) max = v;
        }
        if (min > max) { min = 0; max = 0; }
        peaks[x * 2] = min;
        peaks[x * 2 + 1] = max;
      }
      this._peaks = peaks;
    }
    const mid = height / 2;
    const amp = height / 2 - 6;
    ctx.fillStyle = c.axis;
    ctx.fillRect(0, Math.round(mid), width, 1);
    ctx.fillStyle = c.wave;
    const px = 1 / dpr;
    for (let x = 0; x < columns; x++) {
      const top = mid - this._peaks[x * 2 + 1] * amp;
      const bottom = mid - this._peaks[x * 2] * amp;
      ctx.fillRect(x * px, top, px, Math.max(px, bottom - top));
    }
    const duration = getAudioDuration(audio);
    // Lip-sync entries as ticks along the bottom edge.
    if (audio.sync && duration > 0) {
      ctx.fillStyle = c.sync;
      for (const s of audio.sync.entries) {
        const x = (s.tick / 60 / duration) * width;
        if (x <= width) ctx.fillRect(x, height - 6, 1.5, 6);
      }
    }
    if (this.playback && duration > 0) {
      const t = this.playbackTime();
      ctx.fillStyle = c.head;
      ctx.fillRect(Math.min(width - 1, (t / duration) * width), 0, 1.5, height);
    }
  }

  // ---- playback ---------------------------------------------------------------------------------

  playbackTime() {
    if (!this.playback) return 0;
    return Math.max(0, this.audioContext.currentTime - this.playback.startTime) + this.playback.offset;
  }

  play(offset = 0) {
    const audio = this.audio;
    if (!audio) return;
    this.stop();
    this.audioContext ??= new (window.AudioContext ?? window.webkitAudioContext)();
    if (this.audioContext.state === 'suspended') this.audioContext.resume();
    const start = Math.max(0, Math.min(offset, getAudioDuration(audio)));
    const handle = playAudio(this.audioContext, audio, { offset: start, onended: () => { if (this.playback === handle) this.stop(); } });
    handle.offset = start;
    this.playback = handle;
    fill(this.playButton, icon('stop'), 'Stop');
    const frame = () => {
      if (this.playback !== handle || !this.isConnected) return;
      this.timeLabel.textContent = `${Math.min(this.playbackTime(), getAudioDuration(audio)).toFixed(2)} / ${getAudioDuration(audio).toFixed(2)} s`;
      this.drawWave();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  stop() {
    if (!this.playback) return;
    const handle = this.playback;
    this.playback = null;
    handle.stop();
    if (this.playButton?.isConnected) fill(this.playButton, icon('play'), 'Play');
    if (this.timeLabel?.isConnected && this.audio) this.timeLabel.textContent = `0.00 / ${getAudioDuration(this.audio).toFixed(2)} s`;
    this.drawWave();
  }

  // ---- editing ----------------------------------------------------------------------------------

  /** Version traits including what the audio volumes actually look like (WAV or SOL clips). */
  get audioVersion() { return { ...this.game.version, ...this.traits }; }
  /** The container new clips are stored in: SOL, or WAV for the few games whose volumes hold WAV files. */
  get clipFormat() { return this.traits.AudioIsWav ? 'wav' : 'sol'; }

  async pickWav() {
    const [file] = await pickFiles({ accept: '.wav,audio/wav' });
    if (!file) return null;
    try {
      const { audio, messages } = importWav(new Uint8Array(await file.arrayBuffer()), { maxSampleRate: MAX_SIERRA_SAMPLE_RATE });
      for (const message of messages) this.workspace.log(`${file.name}: ${message}`, 'info');
      return { audio, name: file.name };
    } catch (e) {
      toast(`Could not read ${file.name}: ${e.message}`, 'error');
      return null;
    }
  }

  applyChange(action, message) {
    try {
      action();
      this.game.flush();
      // The volumes were rewritten: store them right away rather than waiting for the autosave.
      this.workspace.persistNow?.();
      this.workspace.log(message, 'success');
      toast(message, 'success');
    } catch (e) {
      toast(`Could not update the audio files: ${e.message}`, 'error');
      this.workspace.log(`Audio update failed: ${e.message}`, 'error');
    }
    this.reload();
  }

  async replaceSelected() {
    const record = this.selected;
    if (!record || record.entry.volume === null) return;
    const picked = await this.pickWav();
    if (!picked) return;
    const old = this.audio;
    // Keep the clip's lip-sync data and header flavour; the new samples are stored uncompressed.
    const audio = { ...picked.audio, format: this.clipFormat, headerSize: old?.headerSize || 11, sync: old?.sync ?? null };
    const { entry } = record;
    const { bytes, syncSize } = writeAudioClip(audio, this.audioVersion);
    this.applyChange(() => putAudioClip(this.game, { number: entry.number, base36: entry.base36 }, bytes, { syncSize }),
      `Replaced ${entry.base36 ? 'speech clip' : 'audio'} ${entry.number} with ${picked.name}.`);
  }

  async addClip() {
    if (!this.canAdd) {
      toast('This game does not use audio volumes.', 'info');
      return;
    }
    const picked = await this.pickWav();
    if (!picked) return;
    const usedNumbers = new Set(this.entries.filter((r) => !r.entry.base36).map((r) => r.entry.number));
    let suggestion = 1;
    while (usedNumbers.has(suggestion)) suggestion++;
    const current = this.selected?.entry;
    const values = await formDialog(`Add ${picked.name}`, [
      { name: 'kind', label: 'Kind', type: 'select', value: 'sfx', options: [['sfx', 'Sound effect (played by number)'], ['speech', 'Speech (belongs to a message)']] },
      { name: 'number', label: 'Audio number, or message resource number for speech', type: 'number', value: suggestion, min: 0, max: 65534 },
      { name: 'noun', label: 'Noun (speech only)', type: 'number', value: current?.base36?.noun ?? 1, min: 0, max: 255 },
      { name: 'verb', label: 'Verb (speech only)', type: 'number', value: current?.base36?.verb ?? 1, min: 0, max: 255 },
      { name: 'cond', label: 'Case (speech only)', type: 'number', value: current?.base36?.cond ?? 0, min: 0, max: 255 },
      { name: 'seq', label: 'Sequence (speech only)', type: 'number', value: current?.base36?.seq ?? 1, min: 1, max: 63 },
    ], {
      okLabel: 'Add',
      intro: `${picked.audio.frequency} Hz, ${picked.audio.bitsPerSample}-bit, ${getAudioDuration(picked.audio).toFixed(2)} s.`,
      validate: (v) => {
        const base36 = v.kind === 'speech' ? { noun: v.noun, verb: v.verb, cond: v.cond, seq: v.seq } : null;
        const key = entryKey({ number: v.number, base36, volume: '' });
        const exists = this.entries.some((r) => r.key === key);
        return exists ? 'A clip with that number already exists. Select it and use Replace instead.' : '';
      },
    });
    if (!values) return;
    const base36 = values.kind === 'speech' ? { noun: values.noun, verb: values.verb, cond: values.cond, seq: values.seq } : null;
    const { bytes, syncSize } = writeAudioClip({ ...picked.audio, format: this.clipFormat, sync: null }, this.audioVersion);
    this.selectedKey = entryKey({ number: values.number, base36, volume: '' });
    this.applyChange(() => putAudioClip(this.game, { number: values.number, base36 }, bytes, { syncSize }),
      `Added ${base36 ? 'speech clip' : 'audio'} ${values.number} from ${picked.name}.`);
    this.tbody.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }

  async deleteSelected() {
    const record = this.selected;
    if (!record || record.entry.volume === null) return;
    const { entry } = record;
    const what = entry.base36 ? `speech clip ${entry.number} (noun ${entry.base36.noun}, verb ${entry.base36.verb}, case ${entry.base36.cond}, seq ${entry.base36.seq})` : `audio ${entry.number}`;
    if (!(await confirmDialog('Delete clip?', `Remove ${what} from ${entry.volume}? This cannot be undone.`, { okLabel: 'Delete', danger: true }))) return;
    this.applyChange(() => removeAudioClip(this.game, { number: entry.number, base36: entry.base36 }), `Deleted ${what}.`);
  }

  exportSelected() {
    const record = this.selected;
    if (!record || !this.audio) return;
    const { entry } = record;
    const name = entry.base36 ? `${entry.number}-n${entry.base36.noun}-v${entry.base36.verb}-c${entry.base36.cond}-s${entry.base36.seq}` : `audio${entry.number}`;
    downloadFile(`${name}.wav`, encodeWav(this.audio), 'audio/wav');
  }

  // ---- shell hooks ------------------------------------------------------------------------------

  handleKey(event, { inText }) {
    if (inText || event.metaKey || event.ctrlKey || event.altKey) return false;
    const active = document.activeElement;
    if (event.key === ' ' && !(active instanceof HTMLButtonElement)) {
      if (this.playback) this.stop(); else this.play();
      return true;
    }
    return false;
  }

  activate() {
    // Clips may have changed (another tab, a rebuilt game): refresh the list.
    if (this.tbody) this.reload();
  }

  deactivate() { this.stop(); }

  disconnectedCallback() {
    this.stop();
    this._themeWatch?.disconnect();
    this._waveResize?.disconnect();
    this.audioContext?.close?.();
    this.audioContext = null;
  }
}

customElements.define('sc-audio-browser', AudioBrowser);
