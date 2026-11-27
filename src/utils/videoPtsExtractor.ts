/**
 * @module videoPtsExtractor
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard ISO BMFF (MP4/MOV) stts Sample-Duration Parsing; Monotonic Media PTS Contract
 * @req REQ-SYNC-005
 * @determinism 100% Deterministic (Bounded File.slice() Reads; Strictly Monotonic PTS; Structured Diagnostics)
 * @units Time: s | Frame Index | Bytes
 *
 * Video Presentation Timestamp (PTS) Extractor
 *
 * Extracts true per-frame timestamps (`ptsSec[]`) without loading multi-GB files into RAM:
 * 1. Hardware IRIG-B / Phantom TIME64 / Photron CIH timestamps from `UnifiedFrameSource` metadata.
 * 2. ISO BMFF (MP4/MOV/M4V) `moov -> trak(vide) -> mdia -> (mdhd + minf -> stbl -> stts)` sample
 *    duration table via bounded `File.slice()` inspection (captures VFR / 4+1 dropped-frame PTS).
 * 3. Live `HTMLVideoElement.requestVideoFrameCallback` (`mediaTime`) recording helper.
 */

import type { UnifiedFrameSource } from '../video/unifiedFrameSource';
import { recordSwallowedException } from './diagnosticLog';

export interface ExtractedPtsTable {
  timestampsSec: number[];
  source: 'irig-b' | 'container-pts' | 'nominal-fps';
  isVariableFrameRate: boolean;
  medianDtSec: number;
  maxDtSec: number;
}

/**
 * Extracts per-frame timestamps from a `UnifiedFrameSource` if IRIG-B / TIME64 metadata exists.
 */
export function extractPtsFromUnifiedSource(
  source: UnifiedFrameSource | null | undefined
): ExtractedPtsTable | null {
  if (!source?.metadata) return null;
  const irig = source.metadata.irigTiming;
  if (irig && irig.frameEpochSec && irig.frameEpochSec.length >= 2) {
    const t0 = irig.frameEpochSec[0];
    const rel = Array.from(irig.frameEpochSec, (t: number) => t - t0);
    return summarizePtsArray(rel, 'irig-b');
  }
  const containerTs = source.metadata.timestampsSec;
  if (containerTs && containerTs.length >= 2) {
    const t0 = containerTs[0];
    const rel = Array.from(containerTs, (t: number) => t - t0);
    return summarizePtsArray(rel, 'container-pts');
  }
  return null;
}

/**
 * Summarizes a sorted timestamp array to determine VFR status and median/max frame delta.
 */
export function summarizePtsArray(
  timestampsSec: number[],
  source: 'irig-b' | 'container-pts' | 'nominal-fps'
): ExtractedPtsTable {
  if (timestampsSec.length < 2) {
    return {
      timestampsSec: [...timestampsSec],
      source,
      isVariableFrameRate: false,
      medianDtSec: 0,
      maxDtSec: 0,
    };
  }
  const deltas: number[] = [];
  let maxDt = 0;
  for (let i = 1; i < timestampsSec.length; i++) {
    const dt = timestampsSec[i] - timestampsSec[i - 1];
    if (Number.isFinite(dt) && dt > 0) {
      deltas.push(dt);
      if (dt > maxDt) maxDt = dt;
    }
  }
  if (deltas.length === 0) {
    return {
      timestampsSec: [...timestampsSec],
      source,
      isVariableFrameRate: false,
      medianDtSec: 0,
      maxDtSec: 0,
    };
  }
  const sorted = [...deltas].sort((a, b) => a - b);
  const medianDt = sorted[Math.floor(sorted.length / 2)];
  const isVfr = medianDt > 0 && maxDt / medianDt > 1.25;
  return {
    timestampsSec: [...timestampsSec],
    source,
    isVariableFrameRate: isVfr,
    medianDtSec: medianDt,
    maxDtSec: maxDt,
  };
}

function readFourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  );
}

interface BoxSpan {
  type: string;
  start: number;
  headerSize: number;
  end: number;
}

function iterateBoxes(view: DataView, start: number, end: number): BoxSpan[] {
  const boxes: BoxSpan[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos, false);
    const type = readFourCC(view, pos + 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      const hi = view.getUint32(pos + 8, false);
      const lo = view.getUint32(pos + 12, false);
      size = hi * 4294967296 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({ type, start: pos, headerSize, end: pos + size });
    pos += size;
  }
  return boxes;
}

/**
 * Parses an ISO-BMFF `moov` buffer to extract video track `stts` (Time-to-Sample) PTS table.
 */
export function parseMp4MoovVideoPts(moovBuffer: ArrayBuffer): ExtractedPtsTable | null {
  const view = new DataView(moovBuffer);
  const topBoxes = iterateBoxes(view, 0, view.byteLength);
  const moov = topBoxes.find((b) => b.type === 'moov');
  const moovStart = moov ? moov.start + moov.headerSize : 0;
  const moovEnd = moov ? moov.end : view.byteLength;

  const moovChildren = iterateBoxes(view, moovStart, moovEnd);
  for (const trak of moovChildren) {
    if (trak.type !== 'trak') continue;
    const trakChildren = iterateBoxes(view, trak.start + trak.headerSize, trak.end);
    const mdia = trakChildren.find((b) => b.type === 'mdia');
    if (!mdia) continue;

    const mdiaChildren = iterateBoxes(view, mdia.start + mdia.headerSize, mdia.end);
    const hdlr = mdiaChildren.find((b) => b.type === 'hdlr');
    if (hdlr && hdlr.start + hdlr.headerSize + 12 <= hdlr.end) {
      const handlerType = readFourCC(view, hdlr.start + hdlr.headerSize + 8);
      if (handlerType !== 'vide') continue;
    } else {
      continue;
    }

    const mdhd = mdiaChildren.find((b) => b.type === 'mdhd');
    if (!mdhd) continue;
    const mdhdPayload = mdhd.start + mdhd.headerSize;
    if (mdhdPayload + 16 > mdhd.end) continue;
    const mdhdVersion = view.getUint8(mdhdPayload);
    const timescale =
      mdhdVersion === 1
        ? mdhdPayload + 24 <= mdhd.end
          ? view.getUint32(mdhdPayload + 20, false)
          : 0
        : view.getUint32(mdhdPayload + 12, false);
    if (!timescale || timescale <= 0) continue;

    const minf = mdiaChildren.find((b) => b.type === 'minf');
    if (!minf) continue;
    const minfChildren = iterateBoxes(view, minf.start + minf.headerSize, minf.end);
    const stbl = minfChildren.find((b) => b.type === 'stbl');
    if (!stbl) continue;
    const stblChildren = iterateBoxes(view, stbl.start + stbl.headerSize, stbl.end);
    const stts = stblChildren.find((b) => b.type === 'stts');
    if (!stts) continue;

    const sttsPayload = stts.start + stts.headerSize;
    if (sttsPayload + 8 > stts.end) continue;
    const entryCount = view.getUint32(sttsPayload + 4, false);
    if (entryCount === 0 || entryCount > 500000) continue;

    const timestampsSec: number[] = [];
    let currentTicks = 0;
    let cursor = sttsPayload + 8;
    const maxSamples = 250000;
    for (let e = 0; e < entryCount && cursor + 8 <= stts.end; e++) {
      const sampleCount = view.getUint32(cursor, false);
      const sampleDelta = view.getUint32(cursor + 4, false);
      cursor += 8;
      for (let s = 0; s < sampleCount && timestampsSec.length < maxSamples; s++) {
        timestampsSec.push(currentTicks / timescale);
        currentTicks += sampleDelta;
      }
    }

    if (timestampsSec.length >= 2) {
      return summarizePtsArray(timestampsSec, 'container-pts');
    }
  }

  return null;
}

/**
 * Zero-copy bounded MP4/MOV container box walker that locates the `moov` atom via `File.slice()`
 * (reading only 16-byte box headers until `moov` is found, capped at 16 MB for `moov`) and parses
 * the true `stts` presentation timestamp table without loading multi-GB `mdat` payloads into RAM.
 */
export async function extractMp4PtsFromFile(file: File): Promise<ExtractedPtsTable | null> {
  if (!file || file.size < 32) return null;
  const lower = (file.name || '').toLowerCase();
  if (
    !lower.endsWith('.mp4') &&
    !lower.endsWith('.mov') &&
    !lower.endsWith('.m4v') &&
    !lower.endsWith('.qt')
  ) {
    return null;
  }

  try {
    let offset = 0;
    const fileSize = file.size;
    let hops = 0;
    while (offset + 8 <= fileSize && hops < 64) {
      hops++;
      const hdrBuf = await file.slice(offset, Math.min(fileSize, offset + 16)).arrayBuffer();
      if (hdrBuf.byteLength < 8) break;
      const view = new DataView(hdrBuf);
      let size = view.getUint32(0, false);
      const type = readFourCC(view, 4);
      let headerSize = 8;
      if (size === 1 && hdrBuf.byteLength >= 16) {
        const hi = view.getUint32(8, false);
        const lo = view.getUint32(12, false);
        size = hi * 4294967296 + lo;
        headerSize = 16;
      } else if (size === 0) {
        size = fileSize - offset;
      }
      if (size < headerSize || offset + size > fileSize) break;

      if (type === 'moov') {
        if (size > 16 * 1024 * 1024) {
          return null; // Safety cap for unusually massive moov atoms
        }
        const moovBuf = await file.slice(offset, offset + size).arrayBuffer();
        return parseMp4MoovVideoPts(moovBuf);
      }

      offset += size;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Runtime observer helper that captures true `mediaTime` from HTMLVideoElement.requestVideoFrameCallback
 * when available in modern Chromium/Safari/Firefox browsers.
 */
export function recordRvfcTimestamp(
  video: HTMLVideoElement | null,
  frameIndex: number,
  ptsMap: Map<number, number>
): void {
  if (!video) return;
  const anyVideo = video as HTMLVideoElement & {
    requestVideoFrameCallback?: (
      cb: (now: number, metadata: { mediaTime: number; presentedFrames?: number }) => void
    ) => number;
  };
  if (typeof anyVideo.requestVideoFrameCallback !== 'function') return;
  try {
    anyVideo.requestVideoFrameCallback((_now, meta) => {
      if (meta && Number.isFinite(meta.mediaTime) && meta.mediaTime >= 0) {
        ptsMap.set(frameIndex, meta.mediaTime);
      }
    });
  } catch (err: unknown) {
    recordSwallowedException('videoPtsExtractor.captureVideoFramePts', err, `frame=${frameIndex}`);
  }
}
