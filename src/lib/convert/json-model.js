// JSON form of resource models. Models are plain data with typed arrays for binary fields; typed arrays
// become { "$typed": "Uint8Array", "base64": "…" } so the round trip is exact.

const TYPED = {
  Uint8Array, Int8Array, Uint8ClampedArray, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array,
};

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Converts a model to JSON-safe values. */
export function encodeModel(value) {
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return { $typed: value.constructor.name, base64: toBase64(bytes) };
  }
  if (value instanceof Map) return { $map: [...value].map(([k, v]) => [encodeModel(k), encodeModel(v)]) };
  if (value instanceof Set) return { $set: [...value].map(encodeModel) };
  if (Array.isArray(value)) return value.map(encodeModel);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = encodeModel(v);
    return out;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return { $number: String(value) };
  return value;
}

/** Reverses encodeModel. */
export function decodeModel(value) {
  if (Array.isArray(value)) return value.map(decodeModel);
  if (value && typeof value === 'object') {
    if (typeof value.$typed === 'string' && typeof value.base64 === 'string') {
      const Ctor = TYPED[value.$typed];
      if (!Ctor) throw new Error(`Unknown typed array ${value.$typed}`);
      const bytes = fromBase64(value.base64);
      return Ctor === Uint8Array ? bytes : new Ctor(bytes.buffer, 0, bytes.byteLength / Ctor.BYTES_PER_ELEMENT);
    }
    if (Array.isArray(value.$map)) return new Map(value.$map.map(([k, v]) => [decodeModel(k), decodeModel(v)]));
    if (Array.isArray(value.$set)) return new Set(value.$set.map(decodeModel));
    if (typeof value.$number === 'string') return Number(value.$number);
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = decodeModel(v);
    return out;
  }
  return value;
}

export function toJSONText(value) {
  return `${JSON.stringify(encodeModel(value), null, 2)}\n`;
}

export function fromJSONText(text) {
  try {
    return decodeModel(JSON.parse(text));
  } catch (e) {
    throw new Error(`Invalid JSON: ${e.message}`);
  }
}
