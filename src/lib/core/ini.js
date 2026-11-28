// Minimal INI reader/writer for game.ini (resource names, game properties) that preserves
// unknown lines, comments and ordering when round-tripping.

export class IniFile {
  constructor(text = '') {
    /** @type {{name: string|null, lines: Array<{key?: string, value?: string, raw?: string}>}[]} */
    this.sections = [{ name: null, lines: [] }];
    let current = this.sections[0];
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      const sec = /^\[(.+)\]$/.exec(line);
      if (sec) {
        current = { name: sec[1], lines: [] };
        this.sections.push(current);
        continue;
      }
      const eq = line.indexOf('=');
      if (eq > 0 && !line.startsWith(';') && !line.startsWith('#')) {
        current.lines.push({ key: line.slice(0, eq).trim(), value: line.slice(eq + 1).trim() });
      } else {
        current.lines.push({ raw: rawLine });
      }
    }
    // Drop the trailing blank line produced by a terminating newline.
    const last = this.sections[this.sections.length - 1].lines;
    if (last.length && last[last.length - 1].raw === '') last.pop();
  }

  _section(name, create = false) {
    const lower = name.toLowerCase();
    let s = this.sections.find((x) => x.name !== null && x.name.toLowerCase() === lower);
    if (!s && create) {
      s = { name, lines: [] };
      this.sections.push(s);
    }
    return s;
  }

  get(section, key, fallback = undefined) {
    const s = this._section(section);
    if (!s) return fallback;
    const lower = key.toLowerCase();
    const line = s.lines.find((l) => l.key !== undefined && l.key.toLowerCase() === lower);
    return line ? line.value : fallback;
  }

  set(section, key, value) {
    const s = this._section(section, true);
    const lower = key.toLowerCase();
    const line = s.lines.find((l) => l.key !== undefined && l.key.toLowerCase() === lower);
    if (line) line.value = String(value);
    else {
      // Insert before any trailing blank lines so sections stay visually separated.
      let i = s.lines.length;
      while (i > 0 && s.lines[i - 1].raw !== undefined && s.lines[i - 1].raw.trim() === '') i--;
      s.lines.splice(i, 0, { key, value: String(value) });
    }
  }

  delete(section, key) {
    const s = this._section(section);
    if (!s) return;
    const lower = key.toLowerCase();
    s.lines = s.lines.filter((l) => !(l.key !== undefined && l.key.toLowerCase() === lower));
  }

  /** @returns {Array<[string, string]>} */
  entries(section) {
    const s = this._section(section);
    return s ? s.lines.filter((l) => l.key !== undefined).map((l) => [l.key, l.value]) : [];
  }

  toString() {
    const out = [];
    for (const s of this.sections) {
      if (s.name !== null) out.push(`[${s.name}]`);
      for (const l of s.lines) out.push(l.key !== undefined ? `${l.key}=${l.value}` : l.raw);
    }
    return out.join('\r\n') + '\r\n';
  }
}
