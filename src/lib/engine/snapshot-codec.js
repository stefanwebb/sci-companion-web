// Turns a save state (a plain object tree with typed arrays in it) into bytes and back.
//
// Layout: "SCIW" magic, format version, length of a JSON document, the JSON, then the binary data of every
// typed array, run-length packed. In the JSON a typed array is {"$ta": [type name, offset, packed length,
// element count]}; a Map is {"$map": entries}; a Set is {"$set": values}.

const MAGIC = [0x53, 0x43, 0x49, 0x57];
const FORMAT = 1;

const arrayTypes = { Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array, Uint8ClampedArray };

/** PackBits: a control byte n < 128 copies n + 1 literal bytes; n >= 128 repeats the next byte 257 - n times. */
export function packBytes(bytes) {
  const out = [];
  const n = bytes.length;
  let i = 0;
  while (i < n) {
    let run = 1;
    while (i + run < n && run < 128 && bytes[i + run] === bytes[i]) run++;
    if (run >= 3) {
      out.push(257 - run, bytes[i]);
      i += run;
      continue;
    }
    const start = i;
    while (i < n && i - start < 128) {
      if (i + 2 < n && bytes[i] === bytes[i + 1] && bytes[i] === bytes[i + 2]) break;
      i++;
    }
    out.push(i - start - 1);
    for (let j = start; j < i; j++) out.push(bytes[j]);
  }
  return Uint8Array.from(out);
}

export function unpackBytes(packed, length) {
  const out = new Uint8Array(length);
  let o = 0;
  let i = 0;
  while (i < packed.length && o < length) {
    const c = packed[i++];
    if (c < 128) {
      out.set(packed.subarray(i, i + c + 1), o);
      i += c + 1;
      o += c + 1;
    } else {
      out.fill(packed[i++], o, o + 257 - c);
      o += 257 - c;
    }
  }
  return out;
}

/** @returns {Uint8Array} */
export function encodeSnapshot(value) {
  const chunks = [];
  let offset = 0;
  const json = JSON.stringify(value, (key, v) => {
    if (ArrayBuffer.isView(v)) {
      const raw = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      const packed = packBytes(raw);
      const entry = { $ta: [v.constructor.name, offset, packed.length, v.length] };
      chunks.push(packed);
      offset += packed.length;
      return entry;
    }
    if (v instanceof Map) return { $map: [...v] };
    if (v instanceof Set) return { $set: [...v] };
    return v;
  });
  const text = new TextEncoder().encode(json);
  const out = new Uint8Array(12 + text.length + offset);
  out.set(MAGIC, 0);
  new DataView(out.buffer).setUint32(4, FORMAT, true);
  new DataView(out.buffer).setUint32(8, text.length, true);
  out.set(text, 12);
  let p = 12 + text.length;
  for (const chunk of chunks) { out.set(chunk, p); p += chunk.length; }
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @throws when the bytes are not a save state this version can read
 */
export function decodeSnapshot(bytes) {
  if (bytes.length < 12 || MAGIC.some((b, i) => bytes[i] !== b)) throw new Error('This is not a saved game of this interpreter');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(4, true) !== FORMAT) throw new Error('This saved game was made by a different version of the interpreter');
  const textLength = view.getUint32(8, true);
  const data = bytes.subarray(12 + textLength);
  return JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + textLength)), (key, v) => {
    if (v && typeof v === 'object') {
      if (Array.isArray(v.$ta)) {
        const [type, offset, packedLength, count] = v.$ta;
        const Type = arrayTypes[type];
        if (!Type) throw new Error(`Saved game holds an unknown array type ${type}`);
        const raw = unpackBytes(data.subarray(offset, offset + packedLength), count * Type.BYTES_PER_ELEMENT);
        return new Type(raw.buffer, 0, count);
      }
      if (Array.isArray(v.$map)) return new Map(v.$map);
      if (Array.isArray(v.$set)) return new Set(v.$set);
    }
    return v;
  });
}
