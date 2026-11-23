import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import {
  PhantomCineLoader,
  PhantomCineDiagnosticError,
  decodePhantomTime64,
} from '../src/video/phantomCineLoader';
import {
  PhotronMrawLoader,
  parsePhotronCihText,
  parsePhotronCihxXml,
  resolvePhotronFrameLayout,
} from '../src/video/photronMrawLoader';
import {
  TiffSequenceLoader,
  TiffDiagnosticError,
  decodePackBits,
  decodeTiffLzw,
} from '../src/video/tiffSequenceLoader';
import {
  computeAutoStretchToneMap,
  buildToneMapLUT,
  formatIrigTimecode,
} from '../src/video/rawToneMapper';
import { loadUniversalVideoFile, loadUnifiedMediaFiles } from '../src/video/universalVideoDecoder';
import { autoTrackSequenceOnFrameSource } from '../src/math/autoTracker';
import {
  computeIrigStereoAutoSync,
  evaluateStereoSync,
  normalizeStereoSyncConfig,
} from '../src/utils/stereoSync';
import {
  ingestWorkstationFile,
  shouldBypassIndexedDBCache,
  saveWorkspaceMediaToIndexedDB,
} from '../src/utils/projectPersistence';
import { buildCertifiedDefenseTelemetryCSV } from '../src/components/TableView';
import { generateExperimentPdfReport } from '../src/utils/generatePdfReport';
import type { Track, ClipSettings, TriangulationConfig } from '../src/types';

// ============================================================================
// Synthetic Binary Builders for Defense High-Speed Raw Formats
// ============================================================================

interface SyntheticCineOptions {
  width: number;
  height: number;
  bottomUp?: boolean; // biHeight > 0 when true, biHeight < 0 when false
  compression?: number; // 0 = mono/gray, 1 = compressed CineRaw/JPEG, 2 = raw CFA
  biBitCount?: number; // 8 or 16
  realBpp?: number; // 8, 10, 12, 16
  packed12?: boolean; // P12L packed 1.5 bytes/px when true
  cfaCode?: number; // 0 = none, 3 = RGGB
  fps?: number;
  frames: Uint16Array[]; // raw sensor values (row-major as stored in file)
  time64TaggedEpochsSec?: number[]; // written into Tagged Block Type=1002
  includeDummyTagBeforeTime64?: boolean;
  triggerEpochSec?: number;
}

function encodeTime64(epochSec: number): { frac: number; sec: number } {
  const sec = Math.floor(epochSec);
  const fracFloat = epochSec - sec;
  const frac = Math.round(fracFloat * 4294967296) >>> 0;
  return { frac, sec: sec >>> 0 };
}

function buildSyntheticPhantomCine(opts: SyntheticCineOptions): File {
  const {
    width,
    height,
    bottomUp = true,
    compression = 0,
    biBitCount = 16,
    realBpp = 12,
    packed12 = false,
    cfaCode = 0,
    fps = 1000,
    frames,
    time64TaggedEpochsSec,
    includeDummyTagBeforeTime64 = true,
    triggerEpochSec = 1715000000.25,
  } = opts;

  const pixelCount = width * height;
  const framePayloads: Uint8Array[] = frames.map((frame) => {
    if (biBitCount === 8 && realBpp === 8) {
      const out = new Uint8Array(pixelCount);
      for (let i = 0; i < pixelCount; i++) out[i] = frame[i] & 0xff;
      return out;
    }
    if (packed12) {
      // Phantom P12L little-endian packed 12-bit: 2 pixels -> 3 bytes
      const byteLen = Math.ceil((pixelCount * 3) / 2);
      const out = new Uint8Array(byteLen);
      let bi = 0;
      for (let p = 0; p < pixelCount; p += 2) {
        const p0 = (frame[p] ?? 0) & 0x0fff;
        const p1 = (frame[p + 1] ?? 0) & 0x0fff;
        out[bi++] = p0 & 0xff;
        out[bi++] = ((p0 >> 8) & 0x0f) | ((p1 & 0x0f) << 4);
        out[bi++] = (p1 >> 4) & 0xff;
      }
      return out;
    }
    // Unpacked 16-bit container (little-endian uint16)
    const out = new Uint8Array(pixelCount * 2);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < pixelCount; i++) {
      dv.setUint16(i * 2, frame[i] & 0xffff, true);
    }
    return out;
  });

  const offImageHeader = 44;
  const offSetup = offImageHeader + 40;
  const setupLength = 1024;

  // Optional Tagged Block Chain placed right after SETUP
  const taggedChunks: Uint8Array[] = [];
  if (time64TaggedEpochsSec && time64TaggedEpochsSec.length > 0) {
    if (includeDummyTagBeforeTime64) {
      // Dummy non-1002 tagged block (Type = 1004, 16 bytes total) to verify chain walking
      const dummy = new Uint8Array(16);
      const dv = new DataView(dummy.buffer);
      dv.setUint32(0, 16, true); // BlockSize
      dv.setUint16(4, 1004, true); // Type (Annotation/Custom)
      dv.setUint16(6, 1, true); // Reserved (bit 0 = more blocks)
      taggedChunks.push(dummy);
    }
    const blockSize = 8 + time64TaggedEpochsSec.length * 8;
    const tb = new Uint8Array(blockSize);
    const tv = new DataView(tb.buffer);
    tv.setUint32(0, blockSize, true);
    tv.setUint16(4, 1002, true); // Type === 1002 => TIME64
    tv.setUint16(6, 0, true);
    for (let i = 0; i < time64TaggedEpochsSec.length; i++) {
      const { frac, sec } = encodeTime64(time64TaggedEpochsSec[i]);
      tv.setUint32(8 + i * 8, frac, true);
      tv.setUint32(8 + i * 8 + 4, sec, true);
    }
    taggedChunks.push(tb);
  }
  const taggedBytes = taggedChunks.reduce((acc, c) => acc + c.byteLength, 0);

  const offImageOffsets = offSetup + setupLength + taggedBytes;
  const pImageBytes = frames.length * 8;
  const firstFrameStart = offImageOffsets + pImageBytes;

  // Each frame entry has an 8-byte annotation header: [AnnotationSize=8 (uint32)][0][0][0][0]
  // followed by the pixel payload.
  const frameOffsets: number[] = [];
  let cursor = firstFrameStart;
  for (const payload of framePayloads) {
    frameOffsets.push(cursor);
    cursor += 8 + payload.byteLength;
  }

  const totalSize = cursor;
  const buf = new ArrayBuffer(totalSize);
  const bytes = new Uint8Array(buf);
  const dv = new DataView(buf);

  // 1. CINEFILEHEADER (44 bytes)
  dv.setUint8(0, 0x43); // 'C'
  dv.setUint8(1, 0x49); // 'I'
  dv.setUint16(2, 44, true); // HeaderSize
  dv.setUint16(4, compression, true); // Compression
  dv.setUint16(6, 1, true); // Version
  dv.setInt32(16, 0, true); // FirstImageNo
  dv.setUint32(20, frames.length, true); // ImageCount
  dv.setUint32(24, offImageHeader, true);
  dv.setUint32(28, offSetup, true);
  dv.setUint32(32, offImageOffsets, true);
  const trig = encodeTime64(triggerEpochSec);
  dv.setUint32(36, trig.frac, true);
  dv.setUint32(40, trig.sec, true);

  // 2. BITMAPINFOHEADER (40 bytes)
  dv.setUint32(offImageHeader + 0, 40, true);
  dv.setInt32(offImageHeader + 4, width, true);
  dv.setInt32(offImageHeader + 8, bottomUp ? height : -height, true);
  dv.setUint16(offImageHeader + 12, 1, true); // biPlanes
  dv.setUint16(offImageHeader + 14, biBitCount, true);
  dv.setUint32(offImageHeader + 16, 0, true); // biCompression
  dv.setUint32(offImageHeader + 20, framePayloads[0]?.byteLength ?? 0, true); // biSizeImage

  // 3. SETUP block (1024 bytes)
  dv.setUint8(offSetup + 0, 0x53); // 'S'
  dv.setUint8(offSetup + 1, 0x54); // 'T'
  dv.setUint16(offSetup + 2, setupLength, true);
  dv.setUint16(offSetup + 20, Math.min(65535, fps), true); // FrameRate16
  dv.setUint32(offSetup + 768, fps, true); // FrameRate (32-bit)
  dv.setUint32(offSetup + 788, cfaCode, true); // CFA
  dv.setUint32(offSetup + 944, realBpp, true); // RealBPP

  // 4. Tagged Blocks
  let tagCursor = offSetup + setupLength;
  for (const chunk of taggedChunks) {
    bytes.set(chunk, tagCursor);
    tagCursor += chunk.byteLength;
  }

  // 5. 64-bit pImage offset table
  for (let i = 0; i < frameOffsets.length; i++) {
    const off = frameOffsets[i];
    const lo = off >>> 0;
    const hi = Math.floor(off / 4294967296) >>> 0;
    dv.setUint32(offImageOffsets + i * 8, lo, true);
    dv.setUint32(offImageOffsets + i * 8 + 4, hi, true);
  }

  // 6. Frame payloads with 8-byte annotation header
  for (let i = 0; i < framePayloads.length; i++) {
    const off = frameOffsets[i];
    dv.setUint32(off, 8, true); // AnnotationSize = 8 bytes (includes the 4-byte size field)
    dv.setUint32(off + 4, framePayloads[i].byteLength, true);
    bytes.set(framePayloads[i], off + 8);
  }

  return new File([buf], 'phantom_test.cine', { type: 'application/octet-stream' });
}

function packPhotron12BitBigEndian(samples: Uint16Array): Uint8Array {
  const byteLen = Math.ceil((samples.length * 3) / 2);
  const out = new Uint8Array(byteLen);
  let bi = 0;
  for (let i = 0; i < samples.length; i += 2) {
    const p0 = (samples[i] ?? 0) & 0x0fff;
    const p1 = (samples[i + 1] ?? 0) & 0x0fff;
    out[bi++] = (p0 >> 4) & 0xff;
    out[bi++] = ((p0 & 0x0f) << 4) | ((p1 >> 8) & 0x0f);
    out[bi++] = p1 & 0xff;
  }
  return out;
}

function encodePackBitsSimple(raw: Uint8Array): Uint8Array {
  // Valid PackBits encoder: literal chunks up to 128 bytes
  const out: number[] = [];
  let i = 0;
  while (i < raw.length) {
    // Check for run >= 3
    let run = 1;
    while (i + run < raw.length && run < 128 && raw[i + run] === raw[i]) {
      run++;
    }
    if (run >= 3) {
      out.push((257 - run) & 0xff, raw[i]);
      i += run;
    } else {
      const litStart = i;
      let litLen = 0;
      while (i < raw.length && litLen < 128) {
        if (i + 2 < raw.length && raw[i] === raw[i + 1] && raw[i] === raw[i + 2]) break;
        i++;
        litLen++;
      }
      out.push(litLen - 1);
      for (let k = litStart; k < litStart + litLen; k++) out.push(raw[k]);
    }
  }
  return new Uint8Array(out);
}

function encodeTiffLzwMSB(raw: Uint8Array): Uint8Array {
  // Spec-compliant TIFF 6.0 MSB-first variable-width LZW encoder (9..12 bits, Clear=256, EOI=257)
  const outBytes: number[] = [];
  let bitBuf = 0;
  let bitCount = 0;

  const writeCode = (code: number, width: number) => {
    bitBuf = (bitBuf << width) | code;
    bitCount += width;
    while (bitCount >= 8) {
      bitCount -= 8;
      outBytes.push((bitBuf >>> bitCount) & 0xff);
    }
  };

  let codeWidth = 9;
  let nextCode = 258;
  const table = new Map<string, number>();

  writeCode(256, codeWidth); // Clear

  if (raw.length > 0) {
    let prefix = String.fromCharCode(raw[0]);
    for (let i = 1; i < raw.length; i++) {
      const ch = String.fromCharCode(raw[i]);
      const combined = prefix + ch;
      if (table.has(combined)) {
        prefix = combined;
      } else {
        const prefixCode = prefix.length === 1 ? prefix.charCodeAt(0) : table.get(prefix)!;
        writeCode(prefixCode, codeWidth);
        if (nextCode < 4094) {
          table.set(combined, nextCode++);
          // TIFF LZW early change: increase codeWidth at 511, 1023, 2047
          if (nextCode === 511 || nextCode === 1023 || nextCode === 2047) {
            codeWidth++;
          }
        } else {
          writeCode(256, codeWidth);
          table.clear();
          nextCode = 258;
          codeWidth = 9;
        }
        prefix = ch;
      }
    }
    const lastCode = prefix.length === 1 ? prefix.charCodeAt(0) : table.get(prefix)!;
    writeCode(lastCode, codeWidth);
  }

  writeCode(257, codeWidth); // EOI
  if (bitCount > 0) {
    outBytes.push((bitBuf << (8 - bitCount)) & 0xff);
  }
  return new Uint8Array(outBytes);
}

interface SyntheticTiffPage {
  width: number;
  height: number;
  bitsPerSample: 8 | 16;
  samplesPerPixel?: 1 | 3;
  littleEndian?: boolean;
  compression?: 1 | 5 | 32773; // 1=None, 5=LZW, 32773=PackBits
  predictor?: 1 | 2;
  tiled?: boolean;
  tileWidth?: number;
  tileLength?: number;
  samples: Uint16Array; // width * height * samplesPerPixel
}

function buildSyntheticTiff(pages: SyntheticTiffPage[], fileName = 'scientific.tiff'): File {
  const le = pages[0]?.littleEndian ?? true;
  const chunks: Uint8Array[] = [];
  let cursor = 8; // 8-byte TIFF header

  const header = new Uint8Array(8);
  const hv = new DataView(header.buffer);
  header[0] = le ? 0x49 : 0x4d;
  header[1] = le ? 0x49 : 0x4d;
  hv.setUint16(2, 42, le);
  chunks.push(header);

  const ifdOffsetFixups: Array<{ buf: Uint8Array; off: number; targetIfdOffset: number }> = [];

  for (let pIdx = 0; pIdx < pages.length; pIdx++) {
    const page = pages[pIdx];
    const spp = page.samplesPerPixel ?? 1;
    const bps = page.bitsPerSample;
    const comp = page.compression ?? 1;
    const pred = page.predictor ?? 1;

    const encodeRowBlock = (blockSamples: Uint16Array, blockW: number, blockH: number): Uint8Array => {
      // Apply forward horizontal differencing when predictor === 2
      const diffed = new Uint16Array(blockSamples.length);
      const mask = bps === 16 ? 0xffff : 0xff;
      for (let y = 0; y < blockH; y++) {
        for (let x = 0; x < blockW; x++) {
          for (let c = 0; c < spp; c++) {
            const idx = (y * blockW + x) * spp + c;
            if (pred === 2 && x > 0) {
              const prev = blockSamples[(y * blockW + (x - 1)) * spp + c];
              diffed[idx] = (blockSamples[idx] - prev) & mask;
            } else {
              diffed[idx] = blockSamples[idx] & mask;
            }
          }
        }
      }
      const rawBytes = new Uint8Array(blockSamples.length * (bps === 16 ? 2 : 1));
      const rdv = new DataView(rawBytes.buffer);
      if (bps === 16) {
        for (let i = 0; i < diffed.length; i++) {
          rdv.setUint16(i * 2, diffed[i], le);
        }
      } else {
        for (let i = 0; i < diffed.length; i++) {
          rawBytes[i] = diffed[i] & 0xff;
        }
      }
      if (comp === 32773) return encodePackBitsSimple(rawBytes);
      if (comp === 5) return encodeTiffLzwMSB(rawBytes);
      return rawBytes;
    };

    // Prepare pixel data (single strip or tiled)
    const blockOffsets: number[] = [];
    const blockByteCounts: number[] = [];
    if (page.tiled) {
      const tw = page.tileWidth ?? 4;
      const th = page.tileLength ?? 4;
      const tilesX = Math.ceil(page.width / tw);
      const tilesY = Math.ceil(page.height / th);
      for (let ty = 0; ty < tilesY; ty++) {
        for (let tx = 0; tx < tilesX; tx++) {
          const tileBuf = new Uint16Array(tw * th * spp);
          for (let y = 0; y < th; y++) {
            for (let x = 0; x < tw; x++) {
              const sx = tx * tw + x;
              const sy = ty * th + y;
              if (sx < page.width && sy < page.height) {
                for (let c = 0; c < spp; c++) {
                  tileBuf[(y * tw + x) * spp + c] =
                    page.samples[(sy * page.width + sx) * spp + c];
                }
              }
            }
          }
          const encoded = encodeRowBlock(tileBuf, tw, th);
          blockOffsets.push(cursor);
          blockByteCounts.push(encoded.byteLength);
          chunks.push(encoded);
          cursor += encoded.byteLength;
        }
      }
    } else {
      const encoded = encodeRowBlock(page.samples, page.width, page.height);
      blockOffsets.push(cursor);
      blockByteCounts.push(encoded.byteLength);
      chunks.push(encoded);
      cursor += encoded.byteLength;
    }

    // Extra value buffers (e.g., BitsPerSample for 3-channel, TileOffsets/TileByteCounts arrays)
    let bpsArrayOffset = 0;
    if (spp === 3) {
      bpsArrayOffset = cursor;
      const bpsArr = new Uint8Array(6);
      const bv = new DataView(bpsArr.buffer);
      bv.setUint16(0, bps, le);
      bv.setUint16(2, bps, le);
      bv.setUint16(4, bps, le);
      chunks.push(bpsArr);
      cursor += 6;
    }

    let offsetsArrayOffset = 0;
    let countsArrayOffset = 0;
    if (blockOffsets.length > 1) {
      offsetsArrayOffset = cursor;
      const offArr = new Uint8Array(blockOffsets.length * 4);
      const ov = new DataView(offArr.buffer);
      blockOffsets.forEach((o, i) => ov.setUint32(i * 4, o, le));
      chunks.push(offArr);
      cursor += offArr.byteLength;

      countsArrayOffset = cursor;
      const cntArr = new Uint8Array(blockByteCounts.length * 4);
      const cv = new DataView(cntArr.buffer);
      blockByteCounts.forEach((c, i) => cv.setUint32(i * 4, c, le));
      chunks.push(cntArr);
      cursor += cntArr.byteLength;
    }

    // Align IFD to even boundary
    if (cursor % 2 !== 0) {
      chunks.push(new Uint8Array(1));
      cursor += 1;
    }
    const ifdOffset = cursor;
    if (pIdx === 0) {
      hv.setUint32(4, ifdOffset, le);
    } else {
      ifdOffsetFixups[pIdx - 1].targetIfdOffset = ifdOffset;
    }

    interface IfdTag {
      tag: number;
      type: number; // 3=SHORT, 4=LONG
      count: number;
      valOrOff: number;
    }
    const tags: IfdTag[] = [
      { tag: 256, type: 4, count: 1, valOrOff: page.width },
      { tag: 257, type: 4, count: 1, valOrOff: page.height },
      {
        tag: 258,
        type: 3,
        count: spp,
        valOrOff: spp === 1 ? bps : bpsArrayOffset,
      },
      { tag: 259, type: 3, count: 1, valOrOff: comp },
      { tag: 262, type: 3, count: 1, valOrOff: spp === 3 ? 2 : 1 }, // RGB or BlackIsZero
      { tag: 277, type: 3, count: 1, valOrOff: spp },
      { tag: 284, type: 3, count: 1, valOrOff: 1 }, // PlanarConfig = Chunky
      { tag: 317, type: 3, count: 1, valOrOff: pred },
    ];

    if (page.tiled) {
      tags.push(
        { tag: 322, type: 4, count: 1, valOrOff: page.tileWidth ?? 4 },
        { tag: 323, type: 4, count: 1, valOrOff: page.tileLength ?? 4 },
        {
          tag: 324,
          type: 4,
          count: blockOffsets.length,
          valOrOff: blockOffsets.length === 1 ? blockOffsets[0] : offsetsArrayOffset,
        },
        {
          tag: 325,
          type: 4,
          count: blockByteCounts.length,
          valOrOff: blockByteCounts.length === 1 ? blockByteCounts[0] : countsArrayOffset,
        }
      );
    } else {
      tags.push(
        { tag: 273, type: 4, count: 1, valOrOff: blockOffsets[0] },
        { tag: 278, type: 4, count: 1, valOrOff: page.height },
        { tag: 279, type: 4, count: 1, valOrOff: blockByteCounts[0] }
      );
    }

    tags.sort((a, b) => a.tag - b.tag);

    const ifdBuf = new Uint8Array(2 + tags.length * 12 + 4);
    const iv = new DataView(ifdBuf.buffer);
    iv.setUint16(0, tags.length, le);
    for (let i = 0; i < tags.length; i++) {
      const t = tags[i];
      const base = 2 + i * 12;
      iv.setUint16(base + 0, t.tag, le);
      iv.setUint16(base + 2, t.type, le);
      iv.setUint32(base + 4, t.count, le);
      if (t.type === 3 && t.count === 1) {
        iv.setUint16(base + 8, t.valOrOff, le);
      } else {
        iv.setUint32(base + 8, t.valOrOff, le);
      }
    }
    // Next IFD offset placeholder at end of IFD
    const nextIfdPos = 2 + tags.length * 12;
    iv.setUint32(nextIfdPos, 0, le);
    ifdOffsetFixups.push({ buf: ifdBuf, off: nextIfdPos, targetIfdOffset: 0 });
    chunks.push(ifdBuf);
    cursor += ifdBuf.byteLength;
  }

  for (const fix of ifdOffsetFixups) {
    if (fix.targetIfdOffset > 0) {
      new DataView(fix.buf.buffer).setUint32(fix.off, fix.targetIfdOffset, le);
    }
  }

  const out = new Uint8Array(cursor);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return new File([out], fileName, { type: 'image/tiff' });
}

// ============================================================================
// TEST SUITE
// ============================================================================

describe('Phase 4: Phantom .CINE Zero-Copy Demuxer & Mandatory Mod #1/#3', () => {
  it('flips rows vertically when biHeight > 0 (bottom-up DIB) and preserves top-down when biHeight < 0', async () => {
    const w = 16;
    const h = 16;
    // Place a bright fiducial at raw stored row 1, col 5
    const rawFrame = new Uint16Array(w * h);
    rawFrame.fill(100);
    rawFrame[1 * w + 5] = 3900;

    // 1) Bottom-up (standard Phantom biHeight = +16): raw row 1 must appear at visual row (h - 1 - 1) = 14
    const cineBottomUp = buildSyntheticPhantomCine({
      width: w,
      height: h,
      bottomUp: true,
      biBitCount: 16,
      realBpp: 12,
      frames: [rawFrame],
    });
    const loaderBU = new PhantomCineLoader(cineBottomUp, 'bu.cine');
    await loaderBU.initialize();
    const lumaBU = await loaderBU.getRawLumaFrame(0);
    expect(lumaBU).not.toBeNull();
    expect(lumaBU!.data[14 * w + 5]).toBeCloseTo(3900, 1);
    expect(lumaBU!.data[1 * w + 5]).toBeCloseTo(100, 1);
    loaderBU.dispose();

    // 2) Top-down (biHeight = -16): raw row 1 must remain at visual row 1
    const cineTopDown = buildSyntheticPhantomCine({
      width: w,
      height: h,
      bottomUp: false,
      biBitCount: 16,
      realBpp: 12,
      frames: [rawFrame],
    });
    const loaderTD = new PhantomCineLoader(cineTopDown, 'td.cine');
    await loaderTD.initialize();
    const lumaTD = await loaderTD.getRawLumaFrame(0);
    expect(lumaTD).not.toBeNull();
    expect(lumaTD!.data[1 * w + 5]).toBeCloseTo(3900, 1);
    expect(lumaTD!.data[14 * w + 5]).toBeCloseTo(100, 1);
    loaderTD.dispose();
  });

  it('disambiguates packed 12-bit (P12L) vs 16-bit container and walks Tagged Block Type=1002 TIME64', async () => {
    const w = 12;
    const h = 8;
    const f0 = new Uint16Array(w * h);
    const f1 = new Uint16Array(w * h);
    for (let i = 0; i < w * h; i++) {
      f0[i] = (i * 37) & 0x0fff;
      f1[i] = ((i * 37) + 200) & 0x0fff;
    }

    const baseEpoch = 1715000000.125; // exact 1/8 s fractional part
    const epochs = [baseEpoch, baseEpoch + 0.001];

    const cineP12 = buildSyntheticPhantomCine({
      width: w,
      height: h,
      bottomUp: false,
      biBitCount: 16,
      realBpp: 12,
      packed12: true,
      fps: 1000,
      frames: [f0, f1],
      time64TaggedEpochsSec: epochs,
      includeDummyTagBeforeTime64: true,
    });

    const loader = new PhantomCineLoader(cineP12, 'packed12.cine');
    const meta = await loader.initialize();

    expect(meta.width).toBe(w);
    expect(meta.height).toBe(h);
    expect(meta.totalFrames).toBe(2);
    expect(meta.fps).toBe(1000);
    expect(meta.bitDepth).toBe(12);
    expect(meta.irigTiming).toBeDefined();
    expect(meta.irigTiming!.source).toBe('phantom_time64_tagged');
    expect(meta.irigTiming!.frameEpochSec[0]).toBeCloseTo(baseEpoch, 6);
    expect(meta.irigTiming!.frameEpochSec[1] - meta.irigTiming!.frameEpochSec[0]).toBeCloseTo(
      0.001,
      6
    );
    expect(meta.irigTiming!.triggerTimecode).toMatch(/^\d{3}:\d{2}:\d{2}:\d{2}\.\d{6}$/);

    // Verify exact 12-bit pixel unpacking round-trip
    const luma0 = await loader.getRawLumaFrame(0);
    expect(luma0!.data[0]).toBe(f0[0]);
    expect(luma0!.data[1]).toBe(f0[1]);
    expect(luma0!.data[w * h - 1]).toBe(f0[w * h - 1]);
    loader.dispose();
  });

  it('decodes Bayer CFA RGGB .cine and rejects Compression === 1 with structured MIL-STD diagnostic', async () => {
    // 1) Bayer CFA RGGB test
    const w = 8;
    const h = 8;
    const bayer = new Uint16Array(w * h);
    // Pure red light: R sites (even y, even x) = 3500; G/B sites = 200
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        bayer[y * w + x] = y % 2 === 0 && x % 2 === 0 ? 3500 : 200;
      }
    }
    const cineCfa = buildSyntheticPhantomCine({
      width: w,
      height: h,
      bottomUp: false,
      compression: 2,
      cfaCode: 3, // RGGB
      biBitCount: 16,
      realBpp: 12,
      frames: [bayer],
    });
    const cfaLoader = new PhantomCineLoader(cineCfa, 'bayer.cine');
    await cfaLoader.initialize();
    cfaLoader.setToneMap({ blackLevel: 0, whiteLevel: 4095, gamma: 1.0 });
    const img = await cfaLoader.getFrameImageData(0);
    expect(img).not.toBeNull();
    // Center pixel (4, 4) should be strongly Red > Green and Red > Blue
    const idx = (4 * w + 4) * 4;
    expect(img!.data[idx]).toBeGreaterThan(img!.data[idx + 1] + 100);
    expect(img!.data[idx]).toBeGreaterThan(img!.data[idx + 2] + 100);
    cfaLoader.dispose();

    // 2) Compression === 1 diagnostic rejection
    const cineCompressed = buildSyntheticPhantomCine({
      width: w,
      height: h,
      compression: 1,
      frames: [bayer],
    });
    const directLoader = new PhantomCineLoader(cineCompressed, 'compressed.cine');
    await expect(directLoader.initialize()).rejects.toBeInstanceOf(PhantomCineDiagnosticError);

    const routed = await loadUniversalVideoFile(cineCompressed);
    expect(routed.requiresDesktopFfmpegBridge).toBe(true);
    expect(routed.diagnostic).toBeDefined();
    expect(routed.diagnostic!.codecFourCC).toContain('Compression=1');
  });

  it('locks Frame-0 Auto-Stretch against Frame-1 plume spikes and keeps ZNCC auto-tracking invariant to display tone-mapping', async () => {
    const w = 64;
    const h = 48;
    const makeGaussianBlobFrame = (cx: number, cy: number, addPlumeSpike: boolean): Uint16Array => {
      const f = new Uint16Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const d2 = (x - cx) ** 2 + (y - cy) ** 2;
          const val = 400 + Math.round(1800 * Math.exp(-d2 / (2 * 2.4 * 2.4)));
          f[y * w + x] = val;
        }
      }
      if (addPlumeSpike) {
        // Huge saturated rocket-plume flare in far corner on Frame 1
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            f[y * w + x] = 4095;
          }
        }
      }
      return f;
    };

    const frames = [
      makeGaussianBlobFrame(24, 24, false),
      makeGaussianBlobFrame(27.25, 25.5, true),
      makeGaussianBlobFrame(30.5, 27.0, true),
    ];

    const cineFile = buildSyntheticPhantomCine({
      width: w,
      height: h,
      bottomUp: false,
      biBitCount: 16,
      realBpp: 12,
      fps: 1000,
      frames,
    });

    const loader = new PhantomCineLoader(cineFile, 'plume_zncc.cine');
    await loader.initialize();

    const lockedBefore = loader.getToneMap();
    // Decode frame 1 (with massive plume spike) — locked Frame-0 tone-map MUST NOT shift!
    await loader.getFrameImageData(1);
    const lockedAfter = loader.getToneMap();
    expect(lockedAfter.blackLevel).toBe(lockedBefore.blackLevel);
    expect(lockedAfter.whiteLevel).toBe(lockedBefore.whiteLevel);

    // Run ZNCC auto-tracker under default tone-mapping
    const trackDefault = await autoTrackSequenceOnFrameSource(loader, 0, 2, 1, 24, 24);
    expect(trackDefault.length).toBe(3);
    expect(trackDefault[1].u).toBeCloseTo(27.25, 0);
    expect(trackDefault[1].v).toBeCloseTo(25.5, 0);

    // Now deliberately destroy display contrast (crushed white/black & extreme gamma)
    loader.setToneMap({ blackLevel: 3900, whiteLevel: 4095, gamma: 3.5 });
    const trackDistortedDisplay = await autoTrackSequenceOnFrameSource(loader, 0, 2, 1, 24, 24);

    // Because ZNCC reads getRawLumaFrame() (unclipped linear sensor data), results MUST be identical!
    expect(trackDistortedDisplay.length).toBe(3);
    expect(trackDistortedDisplay[1].u).toBeCloseTo(trackDefault[1].u, 5);
    expect(trackDistortedDisplay[1].v).toBeCloseTo(trackDefault[1].v, 5);
    expect(trackDistortedDisplay[2].u).toBeCloseTo(trackDefault[2].u, 5);
    expect(trackDistortedDisplay[2].v).toBeCloseTo(trackDefault[2].v, 5);

    loader.dispose();
  });
});

describe('Phase 4: Photron .MRAW / .CIH / .CIHX & Mandatory Mod #2', () => {
  it('treats single-channel 12-bit Color Bayer .mraw as 1 sample/px (NOT 3x RGB) with big-endian unpacking', async () => {
    const w = 8;
    const h = 6;
    const cihText = [
      'Image Width : 8',
      'Image Height : 6',
      'Total Frame : 2',
      'Record Rate(fps) : 2000',
      'Color Type : Color',
      'Color Bit : 12',
      'EffectiveBit Depth : 12',
      'EffectiveBit Side : Lower',
      'Bayer Pattern : RGGB',
    ].join('\n');

    const parsedSpec = parsePhotronCihText(cihText);
    const layout = resolvePhotronFrameLayout(parsedSpec);
    expect(layout.samplesPerPixel).toBe(1);
    expect(layout.bayerPattern).toBe('RGGB');
    expect(layout.frameByteSize).toBe((w * h * 3) / 2); // 1.5 bytes/px, NOT 4.5 bytes/px!

    // Also verify true 24-bit RGB uses 3 samples/pixel
    const rgb24Layout = resolvePhotronFrameLayout({
      ...parsedSpec,
      colorType: 'Color',
      colorBit: 24,
      effectiveBitDepth: 8,
    });
    expect(rgb24Layout.samplesPerPixel).toBe(3);
    expect(rgb24Layout.bayerPattern).toBe('NONE');
    expect(rgb24Layout.frameByteSize).toBe(w * h * 3);

    // Build 2 frames of big-endian 12-bit Bayer RGGB (pure blue signal: B at odd y, odd x = 3200)
    const f0 = new Uint16Array(w * h);
    const f1 = new Uint16Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        f0[y * w + x] = y % 2 === 1 && x % 2 === 1 ? 3200 : 150;
        f1[y * w + x] = y % 2 === 0 && x % 2 === 0 ? 3600 : 150; // pure red on frame 1
      }
    }
    const p0 = packPhotron12BitBigEndian(f0);
    const p1 = packPhotron12BitBigEndian(f1);
    const rawBuf = new Uint8Array(p0.byteLength + p1.byteLength);
    rawBuf.set(p0, 0);
    rawBuf.set(p1, p0.byteLength);

    const mrawFile = new File([rawBuf], 'shot01.mraw');
    const cihFile = new File([cihText], 'shot01.cih', { type: 'text/plain' });

    // Test multi-file paired upload via loadUnifiedMediaFiles
    const loaded = await loadUnifiedMediaFiles([mrawFile, cihFile]);
    expect(loaded.container).toBe('MRAW');
    expect(loaded.frameLoader).not.toBeNull();
    expect(loaded.width).toBe(w);
    expect(loaded.height).toBe(h);
    expect(loaded.fps).toBe(2000);
    expect(loaded.totalFrames).toBe(2);

    loaded.frameLoader!.setToneMap!({ blackLevel: 0, whiteLevel: 4095, gamma: 1.0 });
    const img0 = await loaded.frameLoader!.getFrameImageData(0);
    const img1 = await loaded.frameLoader!.getFrameImageData(1);
    const cIdx = (3 * w + 3) * 4;
    // Frame 0 is Blue-dominant; Frame 1 is Red-dominant
    expect(img0!.data[cIdx + 2]).toBeGreaterThan(img0!.data[cIdx] + 100);
    expect(img1!.data[cIdx]).toBeGreaterThan(img1!.data[cIdx + 2] + 100);
    loaded.frameLoader!.dispose();

    // Test ZIP pair routing via ingestWorkstationFile
    const zip = new JSZip();
    zip.file('shot01.mraw', rawBuf);
    zip.file('shot01.cih', cihText);
    const zipBlob = await zip.generateAsync({ type: 'uint8array' });
    const zipFile = new File([zipBlob], 'photron_pair.zip', { type: 'application/zip' });
    const routed = await ingestWorkstationFile(zipFile);
    expect(routed.kind).toBe('photron-pair');
    expect(routed.photronPair?.mrawFile.name).toBe('shot01.mraw');
    expect(routed.photronPair?.cihFile.name).toBe('shot01.cih');
  });

  it('parses .cihx XML and aligns 16-bit EffectiveBit Side = Lower (mask) and Higher (right-shift) accurately', async () => {
    const w = 8;
    const h = 4;
    const physicalValues = new Uint16Array(w * h);
    for (let i = 0; i < w * h; i++) {
      physicalValues[i] = (i * 117) & 0x0fff; // 12-bit physical counts 0..4095
    }

    // Lower-aligned 16-bit words (with garbage in top 4 bits that MUST be masked off!)
    const lowerBytes = new Uint8Array(w * h * 2);
    const ldv = new DataView(lowerBytes.buffer);
    for (let i = 0; i < w * h; i++) {
      ldv.setUint16(i * 2, physicalValues[i] | 0xa000, true);
    }

    // Higher-aligned 16-bit words (12-bit value shifted left by 4 bits into MSB)
    const higherBytes = new Uint8Array(w * h * 2);
    const hdv = new DataView(higherBytes.buffer);
    for (let i = 0; i < w * h; i++) {
      hdv.setUint16(i * 2, (physicalValues[i] << 4) | 0x000f, true);
    }

    const makeCihx = (side: 'Lower' | 'Higher') =>
      `<?xml version="1.0" encoding="utf-8"?>
      <cih>
        <recordInfo><recordRate>5000</recordRate><totalFrame>1</totalFrame></recordInfo>
        <imageDataInfo>
          <resolution><width>${w}</width><height>${h}</height></resolution>
          <colorInfo><type>Mono</type><bit>16</bit></colorInfo>
          <effectiveBit><depth>12</depth><side>${side}</side></effectiveBit>
        </imageDataInfo>
      </cih>`;

    const specLower = parsePhotronCihxXml(makeCihx('Lower'));
    expect(specLower.effectiveBitSide).toBe('Lower');
    expect(specLower.fps).toBe(5000);

    const loaderLower = new PhotronMrawLoader(
      new File([lowerBytes], 'low.mraw'),
      new File([makeCihx('Lower')], 'low.cihx')
    );
    await loaderLower.initialize();
    const lumaLower = await loaderLower.getRawLumaFrame(0);

    const loaderHigher = new PhotronMrawLoader(
      new File([higherBytes], 'high.mraw'),
      new File([makeCihx('Higher')], 'high.cihx')
    );
    await loaderHigher.initialize();
    const lumaHigher = await loaderHigher.getRawLumaFrame(0);

    for (let i = 0; i < w * h; i++) {
      expect(lumaLower!.data[i]).toBe(physicalValues[i]);
      expect(lumaHigher!.data[i]).toBe(physicalValues[i]);
    }

    loaderLower.dispose();
    loaderHigher.dispose();

    // Standalone .mraw without sidecar returns pendingMraw descriptor + fromManualSpecs works
    const standalone = await loadUniversalVideoFile(new File([lowerBytes], 'orphan.mraw'));
    expect(standalone.pendingMraw).toBeDefined();
    expect(standalone.pendingMraw!.fileName).toBe('orphan.mraw');

    const manualLoader = PhotronMrawLoader.fromManualSpecs(
      standalone.pendingMraw!.mrawFile,
      specLower
    );
    const manualMeta = await manualLoader.initialize();
    expect(manualMeta.width).toBe(w);
    expect(manualMeta.height).toBe(h);
    manualLoader.dispose();
  });
});

describe('Phase 4: Flat-Frame Auto-Stretch Guard (Mandatory Mod #3)', () => {
  it('safely falls back to [0, maxValue] without NaN when Frame 0 is completely uniform/dark', () => {
    const uniformDark = new Uint16Array(64 * 64); // all zeros
    const tm = computeAutoStretchToneMap(uniformDark, 12);
    expect(tm.blackLevel).toBe(0);
    expect(tm.whiteLevel).toBe(4095);
    expect(Number.isFinite(tm.gamma)).toBe(true);

    const lut = buildToneMapLUT(tm);
    expect(lut.length).toBe(4096);
    expect(lut[0]).toBe(0);
    expect(lut[4095]).toBe(255);
    for (let i = 0; i < lut.length; i++) {
      expect(Number.isNaN(lut[i])).toBe(false);
    }

    // Uniform saturated frame (all 65535)
    const uniformWhite = new Uint16Array(32 * 32).fill(65535);
    const tm16 = computeAutoStretchToneMap(uniformWhite, 16);
    expect(tm16.blackLevel).toBe(0);
    expect(tm16.whiteLevel).toBe(65535);
  });
});

describe('Phase 4: Scientific 16-Bit / 8-Bit .TIFF Decoder & Mandatory Mod #6', () => {
  it('decodes 16-bit LE & BE TIFFs with Predictor=2 wraparound, PackBits, and LZW', async () => {
    const w = 10;
    const h = 6;
    const samples16 = new Uint16Array(w * h);
    // Deliberately jump across 0 / 65535 wraparound boundaries!
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        samples16[y * w + x] = (x % 2 === 0 ? 64000 + x * 100 : 500 + y * 200) & 0xffff;
      }
    }

    // 1) Little-Endian 16-bit + PackBits + Predictor=2
    const tiffLePb = buildSyntheticTiff([
      {
        width: w,
        height: h,
        bitsPerSample: 16,
        littleEndian: true,
        compression: 32773,
        predictor: 2,
        samples: samples16,
      },
    ]);
    const loaderLe = TiffSequenceLoader.fromSingleOrMultipageFile(tiffLePb, 'le_pb.tiff', 500);
    await loaderLe.initialize();
    const lumaLe = await loaderLe.getRawLumaFrame(0);
    for (let i = 0; i < samples16.length; i++) {
      expect(lumaLe!.data[i]).toBe(samples16[i]);
    }
    loaderLe.dispose();

    // 2) Big-Endian 16-bit + LZW + Predictor=2
    const tiffBeLzw = buildSyntheticTiff([
      {
        width: w,
        height: h,
        bitsPerSample: 16,
        littleEndian: false,
        compression: 5,
        predictor: 2,
        samples: samples16,
      },
    ]);
    const loaderBe = TiffSequenceLoader.fromSingleOrMultipageFile(tiffBeLzw, 'be_lzw.tiff', 500);
    await loaderBe.initialize();
    const lumaBe = await loaderBe.getRawLumaFrame(0);
    for (let i = 0; i < samples16.length; i++) {
      expect(lumaBe!.data[i]).toBe(samples16[i]);
    }
    loaderBe.dispose();

    // 3) 8-bit RGB + Predictor=2 wraparound (& 0xFF per channel)
    const samples8Rgb = new Uint16Array(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      samples8Rgb[i * 3 + 0] = (i * 53) & 0xff;
      samples8Rgb[i * 3 + 1] = (250 - i * 37) & 0xff;
      samples8Rgb[i * 3 + 2] = (i * 19 + 128) & 0xff;
    }
    const tiff8Rgb = buildSyntheticTiff([
      {
        width: w,
        height: h,
        bitsPerSample: 8,
        samplesPerPixel: 3,
        littleEndian: true,
        compression: 1,
        predictor: 2,
        samples: samples8Rgb,
      },
    ]);
    const loader8 = TiffSequenceLoader.fromSingleOrMultipageFile(tiff8Rgb, 'rgb8_pred2.tiff');
    await loader8.initialize();
    loader8.setToneMap({ blackLevel: 0, whiteLevel: 255, gamma: 1.0 });
    const img8 = await loader8.getFrameImageData(0);
    for (let i = 0; i < w * h; i++) {
      expect(img8!.data[i * 4 + 0]).toBe(samples8Rgb[i * 3 + 0]);
      expect(img8!.data[i * 4 + 1]).toBe(samples8Rgb[i * 3 + 1]);
      expect(img8!.data[i * 4 + 2]).toBe(samples8Rgb[i * 3 + 2]);
    }
    loader8.dispose();

    // Sanity check standalone PackBits and LZW decoders
    const testBytes = new Uint8Array([10, 10, 10, 10, 1, 2, 3, 255, 255, 255]);
    expect(Array.from(decodePackBits(encodePackBitsSimple(testBytes), testBytes.length))).toEqual(
      Array.from(testBytes)
    );
    expect(Array.from(decodeTiffLzw(encodeTiffLzwMSB(testBytes), testBytes.length))).toEqual(
      Array.from(testBytes)
    );
  });

  it('supports multi-page TIFF stacks, tiled TIFFs, ZIP TIFF sequences, and BigTIFF structured diagnostic', async () => {
    const w = 8;
    const h = 8;
    const p0 = new Uint16Array(w * h).fill(1000);
    const p1 = new Uint16Array(w * h).fill(2000);
    const p2 = new Uint16Array(w * h).fill(3000);

    // 1) Multi-page TIFF (3 IFDs)
    const multiPage = buildSyntheticTiff([
      { width: w, height: h, bitsPerSample: 16, samples: p0 },
      { width: w, height: h, bitsPerSample: 16, samples: p1 },
      { width: w, height: h, bitsPerSample: 16, samples: p2 },
    ]);
    const mpLoader = TiffSequenceLoader.fromSingleOrMultipageFile(multiPage, 'stack.tif', 250);
    const mpMeta = await mpLoader.initialize();
    expect(mpMeta.totalFrames).toBe(3);
    expect((await mpLoader.getRawLumaFrame(0))!.data[0]).toBe(1000);
    expect((await mpLoader.getRawLumaFrame(1))!.data[0]).toBe(2000);
    expect((await mpLoader.getRawLumaFrame(2))!.data[0]).toBe(3000);
    mpLoader.dispose();

    // 2) Tiled TIFF (Tag 324 TileOffsets without StripOffsets)
    const tiledSamples = new Uint16Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        tiledSamples[y * w + x] = (y * 100 + x * 10) & 0xffff;
      }
    }
    const tiledFile = buildSyntheticTiff([
      {
        width: w,
        height: h,
        bitsPerSample: 16,
        tiled: true,
        tileWidth: 4,
        tileLength: 4,
        samples: tiledSamples,
      },
    ]);
    const tiledLoader = TiffSequenceLoader.fromSingleOrMultipageFile(tiledFile, 'tiled.tif');
    await tiledLoader.initialize();
    const tiledLuma = await tiledLoader.getRawLumaFrame(0);
    for (let i = 0; i < tiledSamples.length; i++) {
      expect(tiledLuma!.data[i]).toBe(tiledSamples[i]);
    }
    tiledLoader.dispose();

    // 3) ZIP archive of numbered .tiff files routes to kind: 'tiff-sequence'
    const zip = new JSZip();
    zip.file('frame_002.tif', new Uint8Array(await buildSyntheticTiff([{ width: w, height: h, bitsPerSample: 16, samples: p1 }]).arrayBuffer()));
    zip.file('frame_001.tif', new Uint8Array(await buildSyntheticTiff([{ width: w, height: h, bitsPerSample: 16, samples: p0 }]).arrayBuffer()));
    zip.file('__MACOSX/._frame_001.tif', new Uint8Array([0, 1, 2]));
    const zipBytes = await zip.generateAsync({ type: 'uint8array' });
    const zipFile = new File([zipBytes], 'hs_tiffs.zip', { type: 'application/zip' });
    const routed = await ingestWorkstationFile(zipFile);
    expect(routed.kind).toBe('tiff-sequence');
    expect(routed.zipTiffEntries?.length).toBe(2);
    expect(routed.zipTiffEntries?.[0].name).toBe('frame_001.tif');

    const zipLoader = TiffSequenceLoader.fromZipEntries(routed.zipTiffEntries!, 'hs_tiffs.zip', 1000);
    await zipLoader.initialize();
    expect((await zipLoader.getRawLumaFrame(0))!.data[0]).toBe(1000);
    expect((await zipLoader.getRawLumaFrame(1))!.data[0]).toBe(2000);
    zipLoader.dispose();

    // 4) BigTIFF (version === 43) returns structured MIL-STD diagnostic cleanly
    const bigTiffBytes = new Uint8Array(16);
    bigTiffBytes[0] = 0x49;
    bigTiffBytes[1] = 0x49;
    new DataView(bigTiffBytes.buffer).setUint16(2, 43, true); // BigTIFF version 43
    const bigTiffFile = new File([bigTiffBytes], 'huge_capture.tif', { type: 'image/tiff' });

    await expect(
      TiffSequenceLoader.fromSingleOrMultipageFile(bigTiffFile, 'huge_capture.tif').initialize()
    ).rejects.toBeInstanceOf(TiffDiagnosticError);

    const routedBig = await loadUniversalVideoFile(bigTiffFile);
    expect(routedBig.requiresDesktopFfmpegBridge).toBe(true);
    expect(routedBig.diagnostic?.codecFourCC).toContain('BIGTIFF');
  });
});

describe('Phase 4: Sub-Frame IRIG-B Auto-Sync, Zero-Copy >250MB Guard & Export Traceability (Mod #4 & #5)', () => {
  it('aligns multi-rate stereo cameras on first overlapping IRIG-B timestamp with exact sub-frame residual', () => {
    // Cam 1: 1000 fps (dt = 1.0 ms) starting at T0 = 1715000100.0000
    // Cam 2: 2500 fps (dt = 0.4 ms) starting at T0 + 0.00215 s (2.15 ms later -> overlaps starting at Cam 2 frame 0!)
    const t0 = 1715000100.0;
    const cam1Epochs = new Float64Array(20);
    for (let i = 0; i < 20; i++) cam1Epochs[i] = t0 + i * 0.001;
    const cam2Epochs = new Float64Array(50);
    for (let j = 0; j < 50; j++) cam2Epochs[j] = t0 + 0.00215 + j * 0.0004;

    const result = computeIrigStereoAutoSync(
      {
        frameEpochSec: cam1Epochs,
        fps: 1000,
      },
      {
        frameEpochSec: cam2Epochs,
        fps: 2500,
      },
      1000,
      2500
    );

    expect(result.valid).toBe(true);
    // Overlap starts at max(cam1[0], cam2[0]) = t0 + 0.00215
    // Local refinement near overlap start selects optimal pair:
    // Cam 1 Frame 3 (t0 + 3.00 ms) & Cam 2 Frame 2 (t0 + 2.95 ms) -> |residual| = 0.05 ms < 0.15 ms!
    expect(result.anchorFrameCam1).toBe(3);
    expect(result.anchorFrameCam2).toBe(2);
    // Signed residual = t_cam2(anchor2) - t_cam1(anchor1) = -0.00005 s (-0.05 ms)
    expect(result.residualSec).toBeCloseTo(-0.00005, 6);
    expect(result.irigOriginIso).toMatch(/^\d{3}:\d{2}:\d{2}:\d{2}\.\d{6}$/);

    // Verify evaluateStereoSync applies subFrameResidualSec into timeCam2 and timeDeltaSec
    const syncCfg = normalizeStereoSyncConfig(
      {
        anchorFrameCam1: result.anchorFrameCam1,
        anchorFrameCam2: result.anchorFrameCam2,
        fpsCam1: 1000,
        fpsCam2: 2500,
        toleranceSec: 0.001,
        playbackMaster: 'cam1',
        subFrameResidualSec: result.residualSec,
        irigOriginIso: result.irigOriginIso,
        irigOriginEpochSec: result.irigOriginEpochSec,
        irigSyncActive: true,
      },
      1000,
      2500
    );
    const evalAtAnchor = evaluateStereoSync(3, 2, syncCfg);
    expect(evalAtAnchor.timeCam1).toBeCloseTo(0.003, 6);
    expect(evalAtAnchor.timeCam2).toBeCloseTo(0.0008, 6);
    expect(evalAtAnchor.deltaTimeSyncSec).toBeCloseTo(0.00005, 6);
    expect(evalAtAnchor.deltaTimeSyncMs).toBeCloseTo(0.05, 3);
    expect(evalAtAnchor.status).toBe('within_tolerance');

    // Disjoint IRIG-B windows must be cleanly rejected
    const disjointCam2 = new Float64Array([t0 + 10.0, t0 + 10.001]);
    const disjointRes = computeIrigStereoAutoSync(
      {
        frameEpochSec: cam1Epochs,
        fps: 1000,
      },
      {
        frameEpochSec: disjointCam2,
        fps: 1000,
      },
      1000,
      1000
    );
    expect(disjointRes.valid).toBe(false);
    expect(disjointRes.reason).toMatch(/Disjoint IRIG-B/i);
  });

  it('bypasses IndexedDB caching for files > 250 MB without RAM copy', async () => {
    expect(shouldBypassIndexedDBCache({ size: 249 * 1024 * 1024, name: 'small.cine' })).toBe(false);
    expect(shouldBypassIndexedDBCache({ size: 251 * 1024 * 1024, name: 'multi_gb.cine' })).toBe(true);

    const fakeHugeBlob = { size: 300 * 1024 * 1024, name: 'flight_test_4gb.cine' } as unknown as File;
    const cached = await saveWorkspaceMediaToIndexedDB('cam1', fakeHugeBlob, 'flight_test_4gb.cine');
    expect(cached).toBe(false);
  });

  it('stamps absolute IRIG-B t=0 epoch and sub-frame residual into Certified CSV and WinAnsi-safe PDF report', async () => {
    const sampleTrack: Track = {
      id: 'trk-irig',
      name: 'Store_A',
      color: '#2563EB',
      mass: 2.5,
      footprint: 'circle',
      visible: true,
      showVectors: true,
      showTrails: true,
      showLabels: true,
      steps: [
        { frame: 0, time: 0.0, px: 100, py: 100, x: 0.0, y: 0.0, z: 0.0 },
        { frame: 1, time: 0.001, px: 110, py: 102, x: 0.1, y: 0.02, z: 0.05 },
        { frame: 2, time: 0.002, px: 120, py: 105, x: 0.2, y: 0.05, z: 0.12 },
      ],
    };
    const clip: ClipSettings = {
      startFrame: 0,
      endFrame: 2,
      stepSize: 1,
      fps: 1000,
      startTime: 0,
      frameDt: 0.001,
      dt: 0.001,
      totalFrames: 3,
    };
    const tri: TriangulationConfig = {
      method: 'stereo-dlt-general',
      pixelsPerMeterCam1: 500,
      pixelsPerMeterCam2: 500,
      originCam1: { x: 0, y: 0 },
      originCam2: { x: 0, y: 0 },
      baselineMeters: 2.0,
      convergenceAngleDeg: 35,
      calibrated: true,
      fpsCam1: 1000,
      fpsCam2: 2500,
      timeOffsetCam2Sec: 0.00015,
      syncConfig: {
        anchorFrameCam1: 2,
        anchorFrameCam2: 0,
        fpsCam1: 1000,
        fpsCam2: 2500,
        toleranceSec: 0.001,
        playbackMaster: 'cam1',
        subFrameResidualSec: 0.00015,
        irigOriginIso: '127:14:22:05.002150',
        irigOriginEpochSec: 1715000100.00215,
        irigSyncActive: true,
      },
    };

    const csv = buildCertifiedDefenseTelemetryCSV(
      sampleTrack,
      clip,
      '3D',
      undefined,
      'defense',
      'ms',
      tri
    );
    expect(csv).toContain('# IRIG-B Epoch (t = 0): 127:14:22:05.002150');
    expect(csv).toContain('# IRIG-B Sub-Frame Alignment Residual (dt): +0.1500 ms');

    // Verify decodePhantomTime64 precision
    const decoded = decodePhantomTime64(0x80000000, 1715000000);
    expect(decoded).toBeCloseTo(1715000000.5, 6);

    // Verify PDF report generation succeeds cleanly with IRIG-B metadata (no WinAnsi encoding crash)
    let pdfGenerated = false;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const hadDocument = 'document' in globalThis;
    const origDocument = (globalThis as any).document;
    URL.createObjectURL = () => {
      pdfGenerated = true;
      return 'blob:test-pdf';
    };
    URL.revokeObjectURL = () => {};
    (globalThis as any).document = {
      createElement: (tag: string) => {
        if (tag === 'canvas') {
          return {
            width: 100,
            height: 100,
            getContext: () => null,
            toDataURL: () => '',
          };
        }
        return {
          href: '',
          download: '',
          click: () => {},
          remove: () => {},
        };
      },
      body: {
        appendChild: () => {},
        removeChild: () => {},
      },
    };
    try {
      await generateExperimentPdfReport({
        experimentTitle: 'Phantom IRIG-B Stereo Run',
        track: sampleTrack,
        allTracks: [sampleTrack],
        clip,
        calibration: {
          pointA: { x: 0, y: 0 },
          pointB: { x: 100, y: 0 },
          worldLength: 1,
          pixelsPerMeter: 100,
          visible: true,
          active: true,
        },
        axes: { origin: { x: 0, y: 0 }, angleDeg: 0, visible: true },
        videoSnapshotUrl: null,
        metadata: {
          investigator: 'Range Engineer',
          facility: 'Test Cell 4',
          testRunId: 'IRIG-001',
          notes: 'IRIG-B synced stereo run.',
          experimentTitle: 'Phantom IRIG-B Stereo Run',
        },
        customOptions: {
          theme: 'industrial',
          customAccentColor: '#2563EB',
          forceZeroOrigin: true,
          velocityPositiveUpward: false,
          primaryGraphType: 'none',
          secondaryGraphType: 'none',
          videoSnapFrame: 0,
          is3D: true,
          include3DPlot: false,
          irigOriginIso: '127:14:22:05.002150',
          irigResidualSec: 0.00015,
        },
        triangulation: tri,
      });
      expect(pdfGenerated).toBe(true);
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      if (hadDocument) {
        (globalThis as any).document = origDocument;
      } else {
        delete (globalThis as any).document;
      }
    }
  });
});
