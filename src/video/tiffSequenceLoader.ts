/**
 * Lossless Scientific 8/12/16-Bit `.TIFF` / `.TIF` Decoder & Sequence Loader (`TiffSequenceLoader`)
 *
 * Pure-TypeScript TIFF 6.0 IFD decoder supporting:
 * - Both little-endian (`II*\0`) and big-endian (`MM\0*`) byte orders
 * - Single `.tif`/`.tiff`, multi-page `.tiff` stacks (following `nextIFDOffset` via `File.slice()`),
 *   naturally sorted multi-file `.tiff` sequences, and lazy `.zip` archives of `.tiff` frames
 * - Compression: Uncompressed (1), PackBits (32773), and TIFF LZW (5, MSB-first early-change=1)
 * - Horizontal Differencing Predictor = 2 applied post-decompression with exact sample-width
 *   wraparound (`& 0xFF` for 8-bit, `& 0xFFFF` for 16-bit) per channel
 * - Strip-based AND Tiled TIFFs (Tag 324 TileOffsets); cleanly detects BigTIFF (`version === 43`)
 *   and unsupported compressions with structured MIL-STD diagnostics rather than crashing
 * - 8-bit, 12-bit packed, and 16-bit grayscale (WhiteIsZero/BlackIsZero) & RGB (chunky & planar)
 * - 120-frame GPU ImageBitmap LRU cache with `bitmap.close()`, Plume-Safe Frame-0 Auto-Stretch Lock,
 *   and raw linear luminance accessor (`getRawLumaFrame`) for ZNCC sub-pixel tracking
 */

import type JSZip from 'jszip';
import {
  buildToneMapLUT,
  computeAutoStretchToneMap,
  createLinearToneMap,
  createSafeImageData,
  DisplayToneMapConfig,
  getMaxValueForBitDepth,
  imageDataToBitmap,
  mono16ToRawLuma,
  RawLumaFrame,
  rgb16ToRawLuma,
  sanitizeToneMapConfig,
  toneMapMono16ToRgba,
  toneMapRgb16ToRgba,
  unpack12BitBigEndian,
} from './rawToneMapper';
import {
  buildFfmpegTranscodeCommand,
  CodecDiagnosticNotice,
  naturalCompareFilenames,
  UnifiedFrameMetadata,
  UnifiedFrameSource,
} from './unifiedFrameSource';

const MAX_LRU_FRAMES = 120;

export class TiffDiagnosticError extends Error {
  public readonly diagnostic: CodecDiagnosticNotice;

  constructor(diagnostic: CodecDiagnosticNotice) {
    super(diagnostic.reason);
    this.name = 'TiffDiagnosticError';
    this.diagnostic = diagnostic;
  }
}

interface ParsedTiffIfd {
  littleEndian: boolean;
  width: number;
  height: number;
  bitsPerSample: number;
  samplesPerPixel: number;
  compression: number;
  photometric: number; // 0 = WhiteIsZero, 1 = BlackIsZero, 2 = RGB
  planarConfig: number; // 1 = Chunky, 2 = Planar
  predictor: number; // 1 = None, 2 = Horizontal Differencing
  rowsPerStrip: number;
  stripOffsets: number[];
  stripByteCounts: number[];
  isTiled: boolean;
  tileWidth: number;
  tileLength: number;
  tileOffsets: number[];
  tileByteCounts: number[];
  nextIfdOffset: number;
}

type TiffFrameSourceRef =
  | { kind: 'multipage-ifd'; blob: File | Blob; ifd: ParsedTiffIfd }
  | { kind: 'file'; file: File }
  | { kind: 'zip-entry'; name: string; entry: JSZip.JSZipObject };

async function readSliceBuffer(file: File | Blob, offset: number, length: number): Promise<ArrayBuffer> {
  const safeStart = Math.max(0, Math.min(file.size, Math.floor(offset)));
  const safeEnd = Math.max(safeStart, Math.min(file.size, Math.floor(safeStart + length)));
  const slice = file.slice(safeStart, safeEnd);
  if (typeof slice.arrayBuffer === 'function') {
    return await slice.arrayBuffer();
  }
  return await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error || new Error('Failed to slice .tiff file'));
    reader.readAsArrayBuffer(slice);
  });
}

function tiffTypeByteSize(typeCode: number): number {
  switch (typeCode) {
    case 1: // BYTE
    case 2: // ASCII
    case 6: // SBYTE
    case 7: // UNDEFINED
      return 1;
    case 3: // SHORT
    case 8: // SSHORT
      return 2;
    case 4: // LONG
    case 9: // SLONG
    case 11: // FLOAT
      return 4;
    case 5: // RATIONAL
    case 10: // SRATIONAL
    case 12: // DOUBLE
      return 8;
    default:
      return 1;
  }
}

async function readTagNumericValues(
  blob: File | Blob,
  entryView: DataView,
  entryOffset: number,
  typeCode: number,
  count: number,
  littleEndian: boolean
): Promise<number[]> {
  const unitSize = tiffTypeByteSize(typeCode);
  const totalBytes = unitSize * count;

  let valView: DataView;
  let valOffset: number;

  if (totalBytes <= 4) {
    valView = entryView;
    valOffset = entryOffset + 8;
  } else {
    const dataPtr = entryView.getUint32(entryOffset + 8, littleEndian);
    const buf = await readSliceBuffer(blob, dataPtr, totalBytes);
    valView = new DataView(buf);
    valOffset = 0;
  }

  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const off = valOffset + i * unitSize;
    if (off + unitSize > valView.byteLength) break;
    if (typeCode === 1 || typeCode === 7) {
      out.push(valView.getUint8(off));
    } else if (typeCode === 3) {
      out.push(valView.getUint16(off, littleEndian));
    } else if (typeCode === 4) {
      out.push(valView.getUint32(off, littleEndian));
    } else if (typeCode === 8) {
      out.push(valView.getInt16(off, littleEndian));
    } else if (typeCode === 9) {
      out.push(valView.getInt32(off, littleEndian));
    } else {
      out.push(valView.getUint32(off, littleEndian));
    }
  }
  return out;
}

/**
 * Inspects a TIFF header and returns byte-order + first IFD offset.
 * Mandatory Mod #6: Cleanly detects BigTIFF (`version === 43`) and throws a structured MIL-STD diagnostic.
 */
async function inspectTiffHeader(
  blob: File | Blob,
  fileName: string
): Promise<{ littleEndian: boolean; firstIfdOffset: number }> {
  if (blob.size < 8) {
    throw new TiffDiagnosticError({
      fileName,
      container: 'TIFF',
      codecFourCC: 'INVALID',
      reason: `TIFF file "${fileName}" is smaller than 8 bytes.`,
      ffmpegCommand: buildFfmpegTranscodeCommand(fileName),
      electronHint: 'Verify file integrity.',
    });
  }

  const head = await readSliceBuffer(blob, 0, 16);
  const b = new Uint8Array(head);
  const dv = new DataView(head);

  let littleEndian: boolean;
  if (b[0] === 0x49 && b[1] === 0x49) {
    littleEndian = true;
  } else if (b[0] === 0x4d && b[1] === 0x4d) {
    littleEndian = false;
  } else {
    throw new TiffDiagnosticError({
      fileName,
      container: 'TIFF',
      codecFourCC: 'INVALID',
      reason: `Unrecognized TIFF byte-order signature in "${fileName}" (expected II or MM).`,
      ffmpegCommand: buildFfmpegTranscodeCommand(fileName),
      electronHint: 'Ensure the file is a valid uncompressed/PackBits/LZW TIFF image.',
    });
  }

  const version = dv.getUint16(2, littleEndian);
  if (version === 43) {
    // Mandatory Mod #6: Explicit BigTIFF (version 43) MIL-STD diagnostic
    throw new TiffDiagnosticError({
      fileName,
      container: 'BigTIFF (64-bit TIFF)',
      codecFourCC: 'BIGTIFF-v43',
      reason: `BigTIFF (version 43, 64-bit offsets) detected in "${fileName}". Classic 32-bit TIFF 6.0 zero-copy decoder does not decode 64-bit BigTIFF IFDs directly.`,
      ffmpegCommand: `ffmpeg -i "${fileName}" -compression_algo lzw "${fileName.replace(/\.[^.]+$/, '')}_classic.tif"`,
      electronHint:
        'Re-export as standard multi-file 16-bit TIFF sequence (TIFF 6.0, version 42) or use Phantom/Photron native raw format.',
    });
  }

  if (version !== 42) {
    throw new TiffDiagnosticError({
      fileName,
      container: 'TIFF',
      codecFourCC: `TIFF-v${version}`,
      reason: `Unsupported TIFF magic version (${version}) in "${fileName}" (expected 42).`,
      ffmpegCommand: buildFfmpegTranscodeCommand(fileName),
      electronHint: 'Convert to standard TIFF 6.0 (version 42).',
    });
  }

  const firstIfdOffset = dv.getUint32(4, littleEndian);
  return { littleEndian, firstIfdOffset };
}

/**
 * Parses a single TIFF 6.0 IFD at `ifdOffset` using zero-copy `File.slice()`.
 */
async function parseTiffIfdAt(
  blob: File | Blob,
  ifdOffset: number,
  littleEndian: boolean,
  fileName: string
): Promise<ParsedTiffIfd> {
  if (ifdOffset <= 0 || ifdOffset + 2 > blob.size) {
    throw new TiffDiagnosticError({
      fileName,
      container: 'TIFF',
      codecFourCC: 'CORRUPT-IFD',
      reason: `TIFF IFD offset (${ifdOffset}) is out of file bounds (${blob.size} bytes).`,
      ffmpegCommand: buildFfmpegTranscodeCommand(fileName),
      electronHint: 'File may be truncated.',
    });
  }

  const countBuf = await readSliceBuffer(blob, ifdOffset, 2);
  const entryCount = new DataView(countBuf).getUint16(0, littleEndian);
  const entriesByteLen = entryCount * 12 + 4;
  const entriesBuf = await readSliceBuffer(blob, ifdOffset + 2, entriesByteLen);
  const ev = new DataView(entriesBuf);

  let width = 0;
  let height = 0;
  let bitsPerSample = 8;
  let samplesPerPixel = 1;
  let compression = 1;
  let photometric = 1; // BlackIsZero default
  let planarConfig = 1;
  let predictor = 1;
  let rowsPerStrip = 0;
  let stripOffsets: number[] = [];
  let stripByteCounts: number[] = [];
  let tileWidth = 0;
  let tileLength = 0;
  let tileOffsets: number[] = [];
  let tileByteCounts: number[] = [];

  for (let i = 0; i < entryCount; i++) {
    const off = i * 12;
    if (off + 12 > entriesBuf.byteLength) break;
    const tag = ev.getUint16(off, littleEndian);
    const typeCode = ev.getUint16(off + 2, littleEndian);
    const count = ev.getUint32(off + 4, littleEndian);

    switch (tag) {
      case 256: {
        const vals = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        width = vals[0] || 0;
        break;
      }
      case 257: {
        const vals = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        height = vals[0] || 0;
        break;
      }
      case 258: {
        const vals = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        bitsPerSample = vals[0] || 8;
        break;
      }
      case 259: {
        const vals = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        compression = vals[0] || 1;
        break;
      }
      case 262: {
        const vals = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        photometric = vals[0] ?? 1;
        break;
      }
      case 273: {
        stripOffsets = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        break;
      }
      case 277: {
        const vals = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        samplesPerPixel = vals[0] || 1;
        break;
      }
      case 278: {
        const vals = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        rowsPerStrip = vals[0] || 0;
        break;
      }
      case 279: {
        stripByteCounts = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        break;
      }
      case 284: {
        const vals = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        planarConfig = vals[0] || 1;
        break;
      }
      case 317: {
        const vals = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        predictor = vals[0] || 1;
        break;
      }
      case 322: {
        const vals = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        tileWidth = vals[0] || 0;
        break;
      }
      case 323: {
        const vals = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        tileLength = vals[0] || 0;
        break;
      }
      case 324: {
        tileOffsets = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        break;
      }
      case 325: {
        tileByteCounts = await readTagNumericValues(blob, ev, off, typeCode, count, littleEndian);
        break;
      }
      default:
        break;
    }
  }

  const nextIfdOffset =
    entryCount * 12 + 4 <= entriesBuf.byteLength
      ? ev.getUint32(entryCount * 12, littleEndian)
      : 0;

  if (rowsPerStrip <= 0 || rowsPerStrip > height) {
    rowsPerStrip = height;
  }

  const isTiled = tileOffsets.length > 0 && stripOffsets.length === 0;

  // Validate compression & strip/tile integrity cleanly
  if (compression !== 1 && compression !== 5 && compression !== 32773) {
    throw new TiffDiagnosticError({
      fileName,
      container: isTiled ? 'Tiled TIFF' : 'TIFF',
      codecFourCC: `TIFF-COMP-${compression}`,
      width,
      height,
      reason: `Unsupported TIFF compression code (${compression}) in "${fileName}". Supported scientific TIFF modes: Uncompressed (1), LZW (5), and PackBits (32773).`,
      ffmpegCommand: `ffmpeg -i "${fileName}" -compression_algo lzw "${fileName.replace(/\.[^.]+$/, '')}_lzw.tif"`,
      electronHint: 'Re-export as Uncompressed, PackBits, or LZW 8/12/16-bit TIFF.',
    });
  }

  if (!isTiled && stripOffsets.length === 0) {
    throw new TiffDiagnosticError({
      fileName,
      container: 'TIFF',
      codecFourCC: 'NO-STRIPS',
      width,
      height,
      reason: `TIFF "${fileName}" contains neither StripOffsets (Tag 273) nor TileOffsets (Tag 324).`,
      ffmpegCommand: buildFfmpegTranscodeCommand(fileName),
      electronHint: 'Verify the TIFF image structure.',
    });
  }

  if (isTiled && (tileWidth <= 0 || tileLength <= 0)) {
    throw new TiffDiagnosticError({
      fileName,
      container: 'Tiled TIFF',
      codecFourCC: 'TILED-TIFF-INVALID',
      width,
      height,
      reason: `Tiled TIFF "${fileName}" defines TileOffsets (Tag 324) without valid TileWidth/TileLength tags.`,
      ffmpegCommand: `ffmpeg -i "${fileName}" -compression_algo raw "${fileName.replace(/\.[^.]+$/, '')}_striped.tif"`,
      electronHint: 'Convert to strip-based TIFF.',
    });
  }

  return {
    littleEndian,
    width,
    height,
    bitsPerSample,
    samplesPerPixel,
    compression,
    photometric,
    planarConfig,
    predictor,
    rowsPerStrip,
    stripOffsets,
    stripByteCounts,
    isTiled,
    tileWidth,
    tileLength,
    tileOffsets,
    tileByteCounts,
    nextIfdOffset,
  };
}

/**
 * TIFF PackBits (Compression = 32773) decoder.
 */
export function decodePackBits(src: Uint8Array, expectedBytes: number): Uint8Array {
  const out = new Uint8Array(expectedBytes);
  let si = 0;
  let di = 0;
  const srcLen = src.byteLength;

  while (si < srcLen && di < expectedBytes) {
    const nRaw = src[si++];
    const n = nRaw > 127 ? nRaw - 256 : nRaw; // signed int8
    if (n >= 0) {
      const count = n + 1;
      for (let i = 0; i < count && si < srcLen && di < expectedBytes; i++) {
        out[di++] = src[si++];
      }
    } else if (n !== -128) {
      const count = 1 - n;
      if (si >= srcLen) break;
      const val = src[si++];
      for (let i = 0; i < count && di < expectedBytes; i++) {
        out[di++] = val;
      }
    }
    // n === -128 is explicit no-op per TIFF 6.0 spec
  }

  return out;
}

/**
 * TIFF 6.0 LZW (Compression = 5) MSB-first decoder with standard early-change=1.
 * ClearCode = 256, EOI = 257, initial code width = 9 bits (grows up to 12 bits).
 */
export function decodeTiffLzw(src: Uint8Array, expectedBytes: number): Uint8Array {
  const out = new Uint8Array(Math.max(1, expectedBytes));
  let di = 0;

  let bitPos = 0;
  const totalBits = src.byteLength * 8;

  const readBits = (width: number): number => {
    if (bitPos + width > totalBits) return 257; // EOI on EOF
    let val = 0;
    let remaining = width;
    while (remaining > 0) {
      const byteIdx = bitPos >> 3;
      const bitOffsetInByte = bitPos & 7;
      const take = Math.min(remaining, 8 - bitOffsetInByte);
      const shift = 8 - bitOffsetInByte - take;
      const mask = (1 << take) - 1;
      val = (val << take) | ((src[byteIdx] >> shift) & mask);
      bitPos += take;
      remaining -= take;
    }
    return val;
  };

  const CLEAR_CODE = 256;
  const EOI_CODE = 257;
  const MAX_DICT = 4096;

  // Dictionary stored as prefix + suffix + length for O(1) allocation-free growth
  const prefix = new Int32Array(MAX_DICT);
  const suffix = new Uint8Array(MAX_DICT);
  const firstChar = new Uint8Array(MAX_DICT);
  const stack = new Uint8Array(MAX_DICT);

  let nextCode = 258;
  let codeWidth = 9;

  const resetDict = () => {
    for (let i = 0; i < 256; i++) {
      prefix[i] = -1;
      suffix[i] = i;
      firstChar[i] = i;
    }
    nextCode = 258;
    codeWidth = 9;
  };

  resetDict();

  let oldCode = -1;
  while (di < expectedBytes) {
    const code = readBits(codeWidth);
    if (code === EOI_CODE) break;

    if (code === CLEAR_CODE) {
      resetDict();
      oldCode = -1;
      continue;
    }

    let inCode = code;
    let stackTop = 0;

    if (oldCode === -1) {
      if (code >= 256) break;
      out[di++] = code;
      oldCode = code;
      continue;
    }

    if (code < nextCode) {
      let cur = code;
      while (cur >= 0 && stackTop < MAX_DICT) {
        stack[stackTop++] = suffix[cur];
        cur = prefix[cur];
      }
      const firstByte = stack[stackTop - 1];
      while (stackTop > 0 && di < expectedBytes) {
        out[di++] = stack[--stackTop];
      }

      if (nextCode < MAX_DICT) {
        prefix[nextCode] = oldCode;
        suffix[nextCode] = firstByte;
        firstChar[nextCode] = firstChar[oldCode];
        nextCode++;
      }
    } else if (code === nextCode) {
      const firstByte = firstChar[oldCode];
      stack[stackTop++] = firstByte;
      let cur = oldCode;
      while (cur >= 0 && stackTop < MAX_DICT) {
        stack[stackTop++] = suffix[cur];
        cur = prefix[cur];
      }
      while (stackTop > 0 && di < expectedBytes) {
        out[di++] = stack[--stackTop];
      }

      if (nextCode < MAX_DICT) {
        prefix[nextCode] = oldCode;
        suffix[nextCode] = firstByte;
        firstChar[nextCode] = firstByte;
        nextCode++;
      }
    } else {
      break;
    }

    // TIFF 6.0 LZW early-change=1 bit width bump
    if (nextCode === 511) codeWidth = 10;
    else if (nextCode === 1023) codeWidth = 11;
    else if (nextCode === 2047) codeWidth = 12;

    oldCode = inCode;
  }

  return out;
}

/**
 * Decodes a single compressed/uncompressed strip or tile byte buffer into Uint16Array samples,
 * applying Mandatory Mod #6 Predictor=2 horizontal differencing with exact sample-width wraparound
 * (`& 0xFF` for 8-bit, `& 0xFFFF` for 16-bit) per channel.
 */
function decodeBlockToUint16Samples(
  rawCompressed: Uint8Array,
  blockWidth: number,
  blockHeight: number,
  bitsPerSample: number,
  samplesPerPixel: number,
  compression: number,
  predictor: number,
  littleEndian: boolean
): Uint16Array {
  const rowSamples = blockWidth * samplesPerPixel;
  const rowBytes =
    bitsPerSample === 12
      ? Math.ceil((rowSamples * 12) / 8)
      : rowSamples * (bitsPerSample === 16 ? 2 : 1);
  const expectedBytes = rowBytes * blockHeight;

  let bytes: Uint8Array;
  if (compression === 1) {
    bytes = rawCompressed;
  } else if (compression === 32773) {
    bytes = decodePackBits(rawCompressed, expectedBytes);
  } else {
    bytes = decodeTiffLzw(rawCompressed, expectedBytes);
  }

  const totalSamples = rowSamples * blockHeight;
  const out = new Uint16Array(totalSamples);

  if (bitsPerSample === 8) {
    const count = Math.min(totalSamples, bytes.byteLength);
    for (let i = 0; i < count; i++) {
      out[i] = bytes[i];
    }
    // Mandatory Mod #6: Predictor = 2 horizontal differencing with & 0xFF wraparound per channel
    if (predictor === 2) {
      for (let y = 0; y < blockHeight; y++) {
        const rowOff = y * rowSamples;
        for (let i = samplesPerPixel; i < rowSamples; i++) {
          out[rowOff + i] = (out[rowOff + i] + out[rowOff + i - samplesPerPixel]) & 0xff;
        }
      }
    }
    return out;
  }

  if (bitsPerSample === 12) {
    for (let y = 0; y < blockHeight; y++) {
      const srcRowOff = y * rowBytes;
      const unpackedRow = unpack12BitBigEndian(bytes, rowSamples, srcRowOff);
      if (predictor === 2) {
        for (let i = samplesPerPixel; i < rowSamples; i++) {
          unpackedRow[i] = (unpackedRow[i] + unpackedRow[i - samplesPerPixel]) & 0xfff;
        }
      }
      out.set(unpackedRow, y * rowSamples);
    }
    return out;
  }

  // 16-bit samples
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = Math.min(totalSamples, Math.floor(bytes.byteLength / 2));
  for (let i = 0; i < count; i++) {
    out[i] = dv.getUint16(i * 2, littleEndian);
  }

  // Mandatory Mod #6: Predictor = 2 horizontal differencing with & 0xFFFF wraparound per channel
  if (predictor === 2) {
    for (let y = 0; y < blockHeight; y++) {
      const rowOff = y * rowSamples;
      for (let i = samplesPerPixel; i < rowSamples; i++) {
        out[rowOff + i] = (out[rowOff + i] + out[rowOff + i - samplesPerPixel]) & 0xffff;
      }
    }
  }

  return out;
}

/**
 * Decodes a full TIFF IFD frame (Strip-based OR Tiled, Chunky OR Planar) into raw linear Uint16Array samples.
 */
async function decodeIfdToRawSamples(
  blob: File | Blob,
  ifd: ParsedTiffIfd
): Promise<Uint16Array> {
  const { width, height, bitsPerSample, samplesPerPixel, compression, predictor, littleEndian } = ifd;
  const channels = samplesPerPixel >= 3 ? 3 : 1;
  const out = new Uint16Array(width * height * channels);

  // Tiled TIFF path (Mandatory Mod #6)
  if (ifd.isTiled) {
    const tilesAcross = Math.ceil(width / ifd.tileWidth);
    const tilesDown = Math.ceil(height / ifd.tileLength);
    const isPlanar = ifd.planarConfig === 2 && samplesPerPixel >= 3;
    const blockSpp = isPlanar ? 1 : samplesPerPixel;
    const tilesPerPlane = tilesAcross * tilesDown;

    const planeCount = isPlanar ? 3 : 1;
    for (let plane = 0; plane < planeCount; plane++) {
      for (let ty = 0; ty < tilesDown; ty++) {
        for (let tx = 0; tx < tilesAcross; tx++) {
          const tileIdx = plane * tilesPerPlane + ty * tilesAcross + tx;
          if (tileIdx >= ifd.tileOffsets.length) continue;
          const off = ifd.tileOffsets[tileIdx];
          const byteCount =
            ifd.tileByteCounts[tileIdx] ??
            Math.ceil((ifd.tileWidth * ifd.tileLength * blockSpp * bitsPerSample) / 8);
          const buf = await readSliceBuffer(blob, off, byteCount);
          const tileSamples = decodeBlockToUint16Samples(
            new Uint8Array(buf),
            ifd.tileWidth,
            ifd.tileLength,
            bitsPerSample,
            blockSpp,
            compression,
            predictor,
            littleEndian
          );

          const startX = tx * ifd.tileWidth;
          const startY = ty * ifd.tileLength;
          const copyW = Math.min(ifd.tileWidth, width - startX);
          const copyH = Math.min(ifd.tileLength, height - startY);

          for (let y = 0; y < copyH; y++) {
            const dstY = startY + y;
            for (let x = 0; x < copyW; x++) {
              const dstX = startX + x;
              if (isPlanar) {
                out[(dstY * width + dstX) * 3 + plane] = tileSamples[y * ifd.tileWidth + x];
              } else if (channels === 3) {
                const srcBase = (y * ifd.tileWidth + x) * samplesPerPixel;
                const dstBase = (dstY * width + dstX) * 3;
                out[dstBase] = tileSamples[srcBase];
                out[dstBase + 1] = tileSamples[srcBase + 1];
                out[dstBase + 2] = tileSamples[srcBase + 2];
              } else {
                out[dstY * width + dstX] = tileSamples[(y * ifd.tileWidth + x) * samplesPerPixel];
              }
            }
          }
        }
      }
    }

    return out;
  }

  // Strip-based TIFF path
  const stripsPerImage = Math.ceil(height / ifd.rowsPerStrip);
  const isPlanar = ifd.planarConfig === 2 && samplesPerPixel >= 3;
  const blockSpp = isPlanar ? 1 : samplesPerPixel;
  const planeCount = isPlanar ? 3 : 1;

  for (let plane = 0; plane < planeCount; plane++) {
    for (let s = 0; s < stripsPerImage; s++) {
      const stripIdx = plane * stripsPerImage + s;
      if (stripIdx >= ifd.stripOffsets.length) break;
      const startRow = s * ifd.rowsPerStrip;
      const stripRows = Math.min(ifd.rowsPerStrip, height - startRow);
      if (stripRows <= 0) break;

      const off = ifd.stripOffsets[stripIdx];
      const byteCount =
        ifd.stripByteCounts[stripIdx] ??
        Math.ceil((width * stripRows * blockSpp * bitsPerSample) / 8);

      const buf = await readSliceBuffer(blob, off, byteCount);
      const stripSamples = decodeBlockToUint16Samples(
        new Uint8Array(buf),
        width,
        stripRows,
        bitsPerSample,
        blockSpp,
        compression,
        predictor,
        littleEndian
      );

      for (let y = 0; y < stripRows; y++) {
        const dstY = startRow + y;
        if (isPlanar) {
          const srcRowOff = y * width;
          const dstRowOff = dstY * width * 3;
          for (let x = 0; x < width; x++) {
            out[dstRowOff + x * 3 + plane] = stripSamples[srcRowOff + x];
          }
        } else if (channels === 3 && samplesPerPixel === 3) {
          const srcRowOff = y * width * 3;
          out.set(stripSamples.subarray(srcRowOff, srcRowOff + width * 3), dstY * width * 3);
        } else if (channels === 3) {
          // RGBA or >3 samples/pixel -> take RGB
          for (let x = 0; x < width; x++) {
            const srcBase = (y * width + x) * samplesPerPixel;
            const dstBase = (dstY * width + x) * 3;
            out[dstBase] = stripSamples[srcBase];
            out[dstBase + 1] = stripSamples[srcBase + 1];
            out[dstBase + 2] = stripSamples[srcBase + 2];
          }
        } else if (samplesPerPixel === 1) {
          const srcRowOff = y * width;
          out.set(stripSamples.subarray(srcRowOff, srcRowOff + width), dstY * width);
        } else {
          for (let x = 0; x < width; x++) {
            out[dstY * width + x] = stripSamples[(y * width + x) * samplesPerPixel];
          }
        }
      }
    }
  }

  return out;
}

export class TiffSequenceLoader implements UnifiedFrameSource {
  public readonly sourceKind: 'tiff' | 'tiff-sequence';
  public readonly supportsToneMapping = true;
  public metadata: UnifiedFrameMetadata | null = null;

  private readonly fileName: string;
  private readonly fpsVal: number;
  private readonly initialMode:
    | { type: 'single-or-multipage'; blob: File | Blob }
    | { type: 'files'; files: File[] }
    | { type: 'zip'; entries: Array<{ name: string; entry: JSZip.JSZipObject }> };

  private frameRefs: TiffFrameSourceRef[] = [];
  private widthVal = 0;
  private heightVal = 0;
  private bitDepth = 8;
  private samplesPerPixel = 1;
  private photometric = 1;
  private totalFramesVal = 0;
  private relativeTimestampsSec: Float64Array = new Float64Array(0);

  private toneMap: DisplayToneMapConfig = createLinearToneMap(8);
  private lut: Uint8Array = buildToneMapLUT(this.toneMap);

  private static readonly MAX_CACHE_BYTES = 128 * 1024 * 1024;
  private bitmapCache: Map<number, ImageBitmap> = new Map();
  private inFlightBitmaps: Map<number, Promise<ImageBitmap | null>> = new Map();
  private toneMapGeneration = 0;
  private disposed = false;

  private constructor(
    initialMode:
      | { type: 'single-or-multipage'; blob: File | Blob }
      | { type: 'files'; files: File[] }
      | { type: 'zip'; entries: Array<{ name: string; entry: JSZip.JSZipObject }> },
    fileName: string,
    fps = 30
  ) {
    this.initialMode = initialMode;
    this.fileName = fileName;
    this.fpsVal = Math.max(0.001, fps || 30);
    this.sourceKind = initialMode.type === 'single-or-multipage' ? 'tiff' : 'tiff-sequence';
  }

  public static fromSingleOrMultipageFile(file: File | Blob, fileName?: string, fps = 30): TiffSequenceLoader {
    const resolvedName = fileName || (file instanceof File ? file.name : 'scientific_stack.tiff');
    return new TiffSequenceLoader({ type: 'single-or-multipage', blob: file }, resolvedName, fps);
  }

  public static fromFiles(files: File[], fps = 30): TiffSequenceLoader {
    const sorted = [...files].sort((a, b) => naturalCompareFilenames(a.name, b.name));
    const label =
      sorted.length === 1
        ? sorted[0].name
        : `${sorted[0]?.name || 'tiff_seq'} (+${sorted.length - 1} frames)`;
    return new TiffSequenceLoader({ type: 'files', files: sorted }, label, fps);
  }

  public static fromZipEntries(
    entries: Array<{ name: string; entry: JSZip.JSZipObject }>,
    archiveName: string,
    fps = 30
  ): TiffSequenceLoader {
    const sorted = [...entries].sort((a, b) => naturalCompareFilenames(a.name, b.name));
    return new TiffSequenceLoader({ type: 'zip', entries: sorted }, archiveName, fps);
  }

  public get width(): number {
    return this.widthVal;
  }
  public get height(): number {
    return this.heightVal;
  }
  public get totalFrames(): number {
    return this.totalFramesVal;
  }
  public get fps(): number {
    return this.fpsVal;
  }
  public get durationSec(): number {
    return this.totalFramesVal / Math.max(0.001, this.fpsVal);
  }

  public getToneMap(): DisplayToneMapConfig {
    return { ...this.toneMap };
  }

  public setToneMap(updates: Partial<DisplayToneMapConfig>): DisplayToneMapConfig {
    this.toneMap = sanitizeToneMapConfig(this.toneMap, updates);
    this.lut = buildToneMapLUT(this.toneMap);
    this.toneMapGeneration += 1;
    if (this.metadata) {
      this.metadata = { ...this.metadata, toneMap: { ...this.toneMap } };
    }
    this.clearBitmapCache();
    return { ...this.toneMap };
  }

  public async autoContrast(frameIndex = 0): Promise<DisplayToneMapConfig> {
    const decoded = await this.decodeFrameRaw(frameIndex);
    if (!decoded) return this.getToneMap();
    const stretched = computeAutoStretchToneMap(decoded.samples, this.bitDepth, 0.01, 0.99);
    return this.setToneMap(stretched);
  }

  public getFrameTimestampSec(frameIndex: number): number {
    if (this.relativeTimestampsSec.length === 0) return 0;
    const clamped = Math.max(0, Math.min(this.relativeTimestampsSec.length - 1, Math.round(frameIndex)));
    return this.relativeTimestampsSec[clamped];
  }

  public async initialize(): Promise<UnifiedFrameMetadata> {
    let totalByteSize = 0;

    if (this.initialMode.type === 'single-or-multipage') {
      const blob = this.initialMode.blob;
      totalByteSize = blob.size;
      const { littleEndian, firstIfdOffset } = await inspectTiffHeader(blob, this.fileName);

      const visitedOffsets = new Set<number>();
      let curOffset = firstIfdOffset;
      while (curOffset > 0 && curOffset < blob.size && !visitedOffsets.has(curOffset)) {
        visitedOffsets.add(curOffset);
        const ifd = await parseTiffIfdAt(blob, curOffset, littleEndian, this.fileName);
        this.frameRefs.push({ kind: 'multipage-ifd', blob, ifd });
        curOffset = ifd.nextIfdOffset;
        if (this.frameRefs.length >= 200000) break;
      }

      if (this.frameRefs.length === 0) {
        throw new TiffDiagnosticError({
          fileName: this.fileName,
          container: 'TIFF',
          codecFourCC: 'EMPTY',
          reason: `No valid IFD pages found inside "${this.fileName}".`,
          ffmpegCommand: buildFfmpegTranscodeCommand(this.fileName),
          electronHint: 'Verify TIFF file contents.',
        });
      }

      const firstIfd = (this.frameRefs[0] as { kind: 'multipage-ifd'; blob: File | Blob; ifd: ParsedTiffIfd }).ifd;
      this.widthVal = firstIfd.width;
      this.heightVal = firstIfd.height;
      this.bitDepth = firstIfd.bitsPerSample;
      this.samplesPerPixel = firstIfd.samplesPerPixel >= 3 ? 3 : 1;
      this.photometric = firstIfd.photometric;
    } else if (this.initialMode.type === 'files') {
      const files = this.initialMode.files;
      if (files.length === 0) throw new Error('No TIFF files provided.');
      totalByteSize = files.reduce((acc, f) => acc + f.size, 0);
      this.frameRefs = files.map((file) => ({ kind: 'file', file }));

      const firstBlob = files[0];
      const { littleEndian, firstIfdOffset } = await inspectTiffHeader(firstBlob, firstBlob.name);
      const firstIfd = await parseTiffIfdAt(firstBlob, firstIfdOffset, littleEndian, firstBlob.name);
      this.widthVal = firstIfd.width;
      this.heightVal = firstIfd.height;
      this.bitDepth = firstIfd.bitsPerSample;
      this.samplesPerPixel = firstIfd.samplesPerPixel >= 3 ? 3 : 1;
      this.photometric = firstIfd.photometric;
    } else {
      const entries = this.initialMode.entries;
      if (entries.length === 0) throw new Error('No TIFF entries found in ZIP archive.');
      this.frameRefs = entries.map((e) => ({ kind: 'zip-entry', name: e.name, entry: e.entry }));

      const firstBlob = await entries[0].entry.async('blob');
      totalByteSize = firstBlob.size * entries.length;
      const { littleEndian, firstIfdOffset } = await inspectTiffHeader(firstBlob, entries[0].name);
      const firstIfd = await parseTiffIfdAt(firstBlob, firstIfdOffset, littleEndian, entries[0].name);
      this.widthVal = firstIfd.width;
      this.heightVal = firstIfd.height;
      this.bitDepth = firstIfd.bitsPerSample;
      this.samplesPerPixel = firstIfd.samplesPerPixel >= 3 ? 3 : 1;
      this.photometric = firstIfd.photometric;
    }

    this.totalFramesVal = this.frameRefs.length;
    this.relativeTimestampsSec = new Float64Array(this.totalFramesVal);
    for (let i = 0; i < this.totalFramesVal; i++) {
      this.relativeTimestampsSec[i] = i / this.fpsVal;
    }

    // Plume-Safe Frame-0 Auto-Stretch Lock for >8-bit scientific TIFFs
    if (this.bitDepth > 8) {
      const frame0 = await this.decodeFrameRaw(0);
      if (frame0) {
        this.toneMap = computeAutoStretchToneMap(frame0.samples, this.bitDepth, 0.01, 0.99);
      } else {
        this.toneMap = createLinearToneMap(this.bitDepth);
      }
    } else {
      this.toneMap = createLinearToneMap(8);
    }
    this.lut = buildToneMapLUT(this.toneMap);

    const codecLabel = `TIFF-${this.bitDepth}b-${this.samplesPerPixel >= 3 ? 'RGB' : 'GRAY'}`;

    this.metadata = {
      fileName: this.fileName,
      fileSizeBytes: totalByteSize,
      width: this.widthVal,
      height: this.heightVal,
      isTopDown: true,
      bitCount: this.bitDepth,
      compressionFourCC: codecLabel,
      compressionCode: 0,
      fps: this.fpsVal,
      totalFrames: this.totalFramesVal,
      durationSec: this.durationSec,
      isOpenDML: false,
      indexType: 'tiff_ifd',
      indexMemoryBytes: this.relativeTimestampsSec.byteLength,
      sourceKind: this.totalFramesVal > 1 ? 'tiff-sequence' : 'tiff',
      timestampsSec: this.relativeTimestampsSec,
      isSingleFrame: this.totalFramesVal <= 1,
      bitDepth: this.bitDepth,
      bayerPattern: 'NONE',
      toneMap: { ...this.toneMap },
      diskBacked: totalByteSize > 250 * 1024 * 1024,
    };

    return this.metadata;
  }

  private async decodeFrameRaw(
    frameIndex: number
  ): Promise<{ samples: Uint16Array; width: number; height: number; channels: 1 | 3; photometric: number } | null> {
    if (this.disposed || this.frameRefs.length === 0) return null;
    const clamped = Math.max(0, Math.min(this.frameRefs.length - 1, Math.round(frameIndex)));
    const ref = this.frameRefs[clamped];

    let blob: File | Blob;
    let ifd: ParsedTiffIfd;

    if (ref.kind === 'multipage-ifd') {
      blob = ref.blob;
      ifd = ref.ifd;
    } else if (ref.kind === 'file') {
      blob = ref.file;
      const { littleEndian, firstIfdOffset } = await inspectTiffHeader(blob, ref.file.name);
      ifd = await parseTiffIfdAt(blob, firstIfdOffset, littleEndian, ref.file.name);
    } else {
      blob = await ref.entry.async('blob');
      const { littleEndian, firstIfdOffset } = await inspectTiffHeader(blob, ref.name);
      ifd = await parseTiffIfdAt(blob, firstIfdOffset, littleEndian, ref.name);
    }

    const samples = await decodeIfdToRawSamples(blob, ifd);
    const channels: 1 | 3 = ifd.samplesPerPixel >= 3 ? 3 : 1;
    return {
      samples,
      width: ifd.width,
      height: ifd.height,
      channels,
      photometric: ifd.photometric,
    };
  }

  public async getRawLumaFrame(frameIndex: number): Promise<RawLumaFrame | null> {
    const decoded = await this.decodeFrameRaw(frameIndex);
    if (!decoded) return null;
    const maxVal = getMaxValueForBitDepth(this.bitDepth);

    if (decoded.channels === 3) {
      return {
        width: decoded.width,
        height: decoded.height,
        bitDepth: this.bitDepth,
        maxValue: maxVal,
        data: rgb16ToRawLuma(decoded.samples),
      };
    }

    return {
      width: decoded.width,
      height: decoded.height,
      bitDepth: this.bitDepth,
      maxValue: maxVal,
      data: mono16ToRawLuma(decoded.samples, maxVal, decoded.photometric === 0),
    };
  }

  public async getFrameImageData(frameIndex: number): Promise<ImageData | null> {
    const decoded = await this.decodeFrameRaw(frameIndex);
    if (!decoded) return null;
    const maxVal = getMaxValueForBitDepth(this.bitDepth);

    const rgba =
      decoded.channels === 3
        ? toneMapRgb16ToRgba(decoded.samples, this.lut)
        : toneMapMono16ToRgba(decoded.samples, this.lut, maxVal, decoded.photometric === 0);

    return createSafeImageData(rgba, decoded.width, decoded.height);
  }

  public async getFrame(frameIndex: number): Promise<ImageBitmap | null> {
    if (this.disposed || this.totalFramesVal <= 0) return null;
    const clamped = Math.max(0, Math.min(this.totalFramesVal - 1, Math.round(frameIndex)));

    const cached = this.bitmapCache.get(clamped);
    if (cached) {
      this.bitmapCache.delete(clamped);
      this.bitmapCache.set(clamped, cached);
      return cached;
    }

    const pending = this.inFlightBitmaps.get(clamped);
    if (pending) return pending;

    const myToneGen = this.toneMapGeneration;
    const decodePromise = (async (): Promise<ImageBitmap | null> => {
      const imgData = await this.getFrameImageData(clamped);
      if (!imgData || this.disposed) return null;
      const bitmap = await imageDataToBitmap(imgData);
      if (!bitmap) return null;

      if (this.disposed || myToneGen !== this.toneMapGeneration) {
        try {
          bitmap.close();
        } catch {
          // ignore
        }
        return null;
      }

      const prev = this.bitmapCache.get(clamped);
      if (prev && prev !== bitmap && typeof prev.close === 'function') {
        try {
          prev.close();
        } catch {
          // ignore
        }
      }
      this.bitmapCache.delete(clamped);
      this.bitmapCache.set(clamped, bitmap);

      const frameBytes = Math.max(4096, this.widthVal * this.heightVal * 4);
      const dynamicMaxFrames = Math.max(
        2,
        Math.min(MAX_LRU_FRAMES, Math.floor(TiffSequenceLoader.MAX_CACHE_BYTES / frameBytes))
      );
      while (this.bitmapCache.size > dynamicMaxFrames) {
        const oldestKey = this.bitmapCache.keys().next().value;
        if (oldestKey === undefined) break;
        const old = this.bitmapCache.get(oldestKey);
        this.bitmapCache.delete(oldestKey);
        try {
          old?.close();
        } catch {
          // ignore
        }
      }

      return bitmap;
    })().finally(() => {
      if (this.inFlightBitmaps.get(clamped) === decodePromise) {
        this.inFlightBitmaps.delete(clamped);
      }
    });

    this.inFlightBitmaps.set(clamped, decodePromise);
    return decodePromise;
  }

  public async getFrameBitmap(frameIndex: number): Promise<ImageBitmap | null> {
    return this.getFrame(frameIndex);
  }

  private clearBitmapCache(): void {
    for (const bmp of this.bitmapCache.values()) {
      try {
        bmp.close();
      } catch {
        // ignore
      }
    }
    this.bitmapCache.clear();
    this.inFlightBitmaps.clear();
  }

  public dispose(): void {
    this.disposed = true;
    this.clearBitmapCache();
    this.frameRefs = [];
    this.relativeTimestampsSec = new Float64Array(0);
  }
}
