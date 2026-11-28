// Little-endian byte stream helpers shared by every resource codec.
// Pure JS (no DOM) so the whole lib/ tree can run under Node for tests.

export class ByteReader {
  /** @param {Uint8Array|ArrayBuffer} data */
  constructor(data, pos = 0) {
    this.data = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.pos = pos;
  }

  get length() { return this.data.length; }
  get remaining() { return this.data.length - this.pos; }
  get eof() { return this.pos >= this.data.length; }
  tell() { return this.pos; }
  seek(pos) { this.pos = pos; return this; }
  skip(n) { this.pos += n; return this; }

  _need(n) {
    if (this.pos + n > this.data.length || this.pos < 0) {
      throw new RangeError(`Read past end of stream (pos ${this.pos}, need ${n}, length ${this.data.length})`);
    }
  }

  u8() { this._need(1); return this.data[this.pos++]; }
  i8() { const v = this.u8(); return v > 127 ? v - 256 : v; }
  u16() { this._need(2); const d = this.data, p = this.pos; this.pos += 2; return d[p] | (d[p + 1] << 8); }
  i16() { const v = this.u16(); return v > 32767 ? v - 65536 : v; }
  u16be() { this._need(2); const d = this.data, p = this.pos; this.pos += 2; return (d[p] << 8) | d[p + 1]; }
  u24() { this._need(3); const d = this.data, p = this.pos; this.pos += 3; return d[p] | (d[p + 1] << 8) | (d[p + 2] << 16); }
  u32() { this._need(4); const d = this.data, p = this.pos; this.pos += 4; return (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) >>> 0; }
  i32() { return this.u32() | 0; }
  u32be() { this._need(4); const d = this.data, p = this.pos; this.pos += 4; return ((d[p] << 24) | (d[p + 1] << 16) | (d[p + 2] << 8) | d[p + 3]) >>> 0; }

  peekU8(offset = 0) { return this.data[this.pos + offset]; }
  peekU16(offset = 0) { const p = this.pos + offset; return this.data[p] | (this.data[p + 1] << 8); }

  /** Returns a view (not a copy) of the next n bytes. */
  bytes(n) { this._need(n); const out = this.data.subarray(this.pos, this.pos + n); this.pos += n; return out; }

  /** Reads a NUL-terminated string as raw bytes mapped 1:1 to code points (DOS code page preserved as Latin-1). */
  cstring() {
    let s = '';
    const d = this.data;
    while (this.pos < d.length) {
      const c = d[this.pos++];
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    return s;
  }

  /** A new reader over a sub-range, positioned at 0. */
  sub(offset, length = this.data.length - offset) {
    return new ByteReader(this.data.subarray(offset, offset + length));
  }
}

export class ByteWriter {
  constructor(initialCapacity = 1024) {
    this.buf = new Uint8Array(initialCapacity);
    this.pos = 0;
    this.size = 0;
  }

  _ensure(n) {
    const need = this.pos + n;
    if (need > this.buf.length) {
      let cap = this.buf.length * 2;
      while (cap < need) cap *= 2;
      const nb = new Uint8Array(cap);
      nb.set(this.buf.subarray(0, this.size));
      this.buf = nb;
    }
    if (need > this.size) this.size = need;
  }

  get length() { return this.size; }
  tell() { return this.pos; }
  seek(pos) { this.pos = pos; return this; }
  seekEnd() { this.pos = this.size; return this; }

  u8(v) { this._ensure(1); this.buf[this.pos++] = v & 0xff; return this; }
  u16(v) { this._ensure(2); this.buf[this.pos++] = v & 0xff; this.buf[this.pos++] = (v >> 8) & 0xff; return this; }
  u16be(v) { this._ensure(2); this.buf[this.pos++] = (v >> 8) & 0xff; this.buf[this.pos++] = v & 0xff; return this; }
  u24(v) { this._ensure(3); this.buf[this.pos++] = v & 0xff; this.buf[this.pos++] = (v >> 8) & 0xff; this.buf[this.pos++] = (v >> 16) & 0xff; return this; }
  u32(v) { this._ensure(4); this.buf[this.pos++] = v & 0xff; this.buf[this.pos++] = (v >>> 8) & 0xff; this.buf[this.pos++] = (v >>> 16) & 0xff; this.buf[this.pos++] = (v >>> 24) & 0xff; return this; }
  u32be(v) { this._ensure(4); this.buf[this.pos++] = (v >>> 24) & 0xff; this.buf[this.pos++] = (v >>> 16) & 0xff; this.buf[this.pos++] = (v >>> 8) & 0xff; this.buf[this.pos++] = v & 0xff; return this; }

  bytes(arr) { this._ensure(arr.length); this.buf.set(arr, this.pos); this.pos += arr.length; return this; }
  fill(value, count) { this._ensure(count); this.buf.fill(value, this.pos, this.pos + count); this.pos += count; return this; }

  /** Writes a string as Latin-1 bytes followed by NUL. */
  cstring(s) { this.string(s); return this.u8(0); }
  string(s) {
    this._ensure(s.length);
    for (let i = 0; i < s.length; i++) this.buf[this.pos++] = s.charCodeAt(i) & 0xff;
    return this;
  }

  /** Overwrite a value at an absolute position without moving the cursor. */
  setU8(pos, v) { this.buf[pos] = v & 0xff; return this; }
  setU16(pos, v) { this.buf[pos] = v & 0xff; this.buf[pos + 1] = (v >> 8) & 0xff; return this; }
  setU32(pos, v) { const p = this.pos; this.pos = pos; this.u32(v); this.pos = p; return this; }

  /** Pads with `value` until the stream length is a multiple of `n`. */
  align(n, value = 0) { while (this.pos % n) this.u8(value); return this; }

  /** Returns a copy trimmed to the written size. */
  toUint8Array() { return this.buf.slice(0, this.size); }
}

/** Latin-1 <-> bytes helpers (SCI text is single-byte DOS text). */
export function bytesToString(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

export function stringToBytes(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

export function concatBytes(...arrays) {
  let n = 0;
  for (const a of arrays) n += a.length;
  const out = new Uint8Array(n);
  let p = 0;
  for (const a of arrays) { out.set(a, p); p += a.length; }
  return out;
}
