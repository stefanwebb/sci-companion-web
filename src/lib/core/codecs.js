// Resource decompression entry point.
//
// Compression method numbers depend on the era (cf. VersionAndCompressionNumberToAlgorithm in SCICompanion's
// Resources/ResourceBlob.cpp):
//   CompressionFormat.SCI0: 0 none, 1 LZW, 2 Huffman
//   CompressionFormat.SCI1: 0 none, 1 Huffman, 2 LZW1
//   either:                 3 LZW1 + view reorder, 4 LZW1 + pic reorder,
//                           8 / 18 / 19 / 20 DCL (PKWARE implode), 32 STACpack/LZS (SCI2, not supported)
//
// Resources we write ourselves are always stored uncompressed (method 0), exactly as SCICompanion does.

import { CompressionFormat } from './version.js';
import { decompressDCL } from './codecs/dcl.js';
import { unpackLZW, unpackLZW1 } from './codecs/lzw.js';
import { unpackHuffman } from './codecs/huffman.js';
import { reorderView, reorderPic } from './codecs/reorder.js';

export const DecompressionAlgorithm = Object.freeze({
  None: 'None',
  Unknown: 'Unknown',
  LZW: 'LZW',
  Huffman: 'Huffman',
  LZW1: 'LZW1',
  LZW_View: 'LZW_View',
  LZW_Pic: 'LZW_Pic',
  DCL: 'DCL',
  STACpack: 'STAC',
});

export class UnsupportedCompressionError extends Error {
  constructor(method) {
    super(`Unsupported compression method ${method}`);
    this.name = 'UnsupportedCompressionError';
    this.method = method;
  }
}

/** Thrown when compressed data is corrupt (or was compressed with a different scheme than the header says). */
export class DecompressionError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'DecompressionError';
  }
}

/**
 * Maps a package header's compression number to the algorithm it means for this game.
 * @param {object} version SCIVersion (only `CompressionFormat` is consulted)
 * @param {number} method
 * @returns {string} a DecompressionAlgorithm
 */
export function compressionAlgorithm(method, version) {
  const sci0 = !version || version.CompressionFormat === CompressionFormat.SCI0;
  switch (method) {
    case 0: return DecompressionAlgorithm.None;
    case 1: return sci0 ? DecompressionAlgorithm.LZW : DecompressionAlgorithm.Huffman;
    case 2: return sci0 ? DecompressionAlgorithm.Huffman : DecompressionAlgorithm.LZW1;
    case 3: return DecompressionAlgorithm.LZW_View;
    case 4: return DecompressionAlgorithm.LZW_Pic;
    case 8: // Imagination Network
    case 18:
    case 19:
    case 20:
      return DecompressionAlgorithm.DCL;
    case 32: return DecompressionAlgorithm.STACpack;
    default: return DecompressionAlgorithm.Unknown;
  }
}

function checkLength(name, result, decompressedSize) {
  if (result.wrote !== decompressedSize) {
    throw new DecompressionError(`${name}: compressed data ended after ${result.wrote} of ${decompressedSize} bytes (corrupt data)`);
  }
  return result.data;
}

/**
 * @param {Uint8Array} raw compressed payload
 * @param {number} method compression method from the package header
 * @param {number} decompressedSize expected output size
 * @param {object} version SCIVersion
 * @param {number} [type] resource type (unused: the reordering methods are selected by the method number)
 * @returns {Uint8Array} exactly `decompressedSize` bytes
 * @throws {UnsupportedCompressionError|DecompressionError}
 */
export function decompressResource(raw, method, decompressedSize, version, type) {
  const algorithm = compressionAlgorithm(method, version);
  try {
    switch (algorithm) {
      case DecompressionAlgorithm.None:
        if (raw.length === decompressedSize) return raw;
        if (raw.length > decompressedSize) return raw.subarray(0, decompressedSize);
        throw new DecompressionError(`Stored resource is truncated (${raw.length} of ${decompressedSize} bytes)`);
      case DecompressionAlgorithm.LZW:
        return checkLength('LZW', unpackLZW(raw, decompressedSize), decompressedSize);
      case DecompressionAlgorithm.Huffman:
        return checkLength('Huffman', unpackHuffman(raw, decompressedSize), decompressedSize);
      case DecompressionAlgorithm.LZW1:
        return checkLength('LZW1', unpackLZW1(raw, decompressedSize), decompressedSize);
      case DecompressionAlgorithm.LZW_View: {
        // The header gives the size after reordering; the LZW1 stream itself is shorter.
        const { data, wrote } = unpackLZW1(raw, decompressedSize);
        return reorderView(data.subarray(0, wrote), decompressedSize);
      }
      case DecompressionAlgorithm.LZW_Pic: {
        const { data, wrote } = unpackLZW1(raw, decompressedSize);
        return reorderPic(data.subarray(0, wrote), decompressedSize);
      }
      case DecompressionAlgorithm.DCL:
        return decompressDCL(raw, decompressedSize);
      default:
        throw new UnsupportedCompressionError(method);
    }
  } catch (e) {
    if (e instanceof UnsupportedCompressionError || e instanceof DecompressionError) throw e;
    throw new DecompressionError(e.message, { cause: e });
  }
}

/** Display name of a compression method, as SCICompanion shows it ("None", "LZW", "Huffman", "DCL"...). */
export function compressionMethodName(method, version) {
  return compressionAlgorithm(method, version);
}
