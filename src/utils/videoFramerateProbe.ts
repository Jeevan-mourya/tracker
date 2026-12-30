/**
 * @module videoFramerateProbe
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard ISO BMFF (ISO/IEC 14496-12), RIFF/AVI (Microsoft), Matroska/WebM EBML, HTML5 RVFC
 * @req REQ-MEDIA-FPS-001
 * @determinism 100% Deterministic Binary Header Parsing; Strictly Manual Capture FPS (Zero Filename/Tag Guessing)
 * @units FPS: Hz (frames/s) | Time: s | Dimensions: px
 *
 * Deterministic Automatic Container FPS Extractor + Strict Manual Capture FPS Separation:
 *
 * Priority Order for Container FPS (ON by default):
 *  - Tier 1 (Electron Desktop): Bundled offline `ffprobe` via IPC (`probe-video-framerate`)
 *  - Tier 2 (Browser / Offline Binary Parser — File, Blob, ArrayBuffer, or URL):
 *      * MP4 / MOV / M4V (ISO BMFF): zero-skip top-level box walker (32-bit, 64-bit largesize, size=0 EOF)
 *        locating leading OR tail `moov` after arbitrarily large `mdat` in O(1) memory; parses
 *        `trak(vide) -> mdia -> (mdhd v0/v1 + stbl(stts, stsz, ctts))`, `edts/elst`, AND fragmented MP4
 *        (`mvex/trex` + `moof/traf/tfhd/trun`).
 *      * AVI (RIFF): `avih` (`dwMicroSecPerFrame`, `dwTotalFrames`) & video `strh` (`dwRate / dwScale`)
 *      * WebM / MKV (EBML): `DefaultDuration` (`1e9 / ns`), `PixelWidth`, `PixelHeight`, `Duration`
 *  - Tier 3 (Mandatory Empirical Fallback): `HTMLVideoElement.requestVideoFrameCallback` (`mediaTime` deltas
 *    across 8–12 frames on provided or non-destructive hidden `<video>`) BEFORE ever falling back to Default.
 *
 * Capture FPS Governance:
 *  - NEVER guesses high-speed Capture FPS from filenames, camera names, or QuickTime metadata.
 *  - Defaults 1:1 to `containerFps` until the operator explicitly sets a manual `captureFps`.
 */

import type { ClipSettings, ContainerFpsSource, ContainerFpsTimingMeta } from '../types';
import { recordSwallowedException } from './diagnosticLog';

export interface ContainerFramerateProbeResult {
  containerFps: number;
  frameCount: number | null;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  isVfr: boolean;
  source: ContainerFpsSource;
  confidence: 'exact' | 'measured' | 'fallback';
  sourceLabel: string;
  /** Exact per-frame presentation timestamps in seconds (zero-based) when available */
  frameTimestampsSec?: Float64Array;
  rFrameRate?: number;
  avgFrameRate?: number;
  /** Raw container timing provenance for the Timing Proof Inspector popover */
  timingMeta?: ContainerFpsTimingMeta;
}

export interface ElectronFfprobeBridgeResponse {
  ok: boolean;
  rFrameRate?: number | null;
  avgFrameRate?: number | null;
  containerFps?: number | null;
  frameCount?: number | null;
  durationSec?: number | null;
  width?: number | null;
  height?: number | null;
  isVfr?: boolean;
  error?: string;
}

interface ElectronVideoBridgeWithProbe {
  probeVideoFramerate?: (inputPath: string) => Promise<ElectronFfprobeBridgeResponse>;
}

interface WindowWithVideoBridge {
  electronVideoBridge?: ElectronVideoBridgeWithProbe;
}

interface FileWithElectronPath extends File {
  path?: string;
}

interface VideoWithRvfc {
  requestVideoFrameCallback?: (
    callback: (
      now: number,
      metadata: {
        presentationTime: number;
        expectedDisplayTime: number;
        width: number;
        height: number;
        mediaTime: number;
        presentedFrames: number;
      }
    ) => void
  ) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

/**
 * Parses an ffprobe rational string such as `"30000/1001"` or `"60/1"` into a finite FPS number.
 */
export function parseRationalFps(raw: string | number | null | undefined): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0.1 && raw <= 1000000 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '0/0') return null;
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx > 0) {
    const num = Number(trimmed.slice(0, slashIdx));
    const den = Number(trimmed.slice(slashIdx + 1));
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) {
      const val = num / den;
      return val > 0.1 && val <= 1000000 ? val : null;
    }
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0.1 && parsed <= 1000000 ? parsed : null;
}

/**
 * Formats an honest operator-facing provenance badge for Container FPS.
 */
export function formatContainerFpsSourceBadge(
  source: ContainerFpsSource | undefined,
  isAuto: boolean | undefined
): string {
  if (isAuto === false || source === 'manual') return 'Manual Override';
  switch (source) {
    case 'ffprobe':
      return 'Auto [FFprobe]';
    case 'mp4-stts':
      return 'Auto [MP4 stts]';
    case 'mp4-moof':
      return 'Auto [MP4 moof]';
    case 'avi-strh':
      return 'Auto [AVI strh]';
    case 'avi-avih':
      return 'Auto [AVI avih]';
    case 'webm-ebml':
      return 'Auto [WebM]';
    case 'measured-rvfc':
      return 'Measured (RVFC)';
    case 'default':
    default:
      return 'Default (30 fps)';
  }
}

/**
 * Formats Container FPS cleanly (e.g. `29.97`, `59.94`, `30`, `60`, `24`, `15.152`).
 */
export function formatFpsDisplay(fps: number): string {
  if (!Number.isFinite(fps) || fps <= 0) return '30';
  const roundedInt = Math.round(fps);
  if (Math.abs(fps - roundedInt) < 0.005) {
    return String(roundedInt);
  }
  return Number(fps.toFixed(3)).toString();
}

function readFourCC(view: DataView, offset: number): string {
  if (offset < 0 || offset + 4 > view.byteLength) return '';
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  );
}

interface IsoBoxSpan {
  type: string;
  start: number;
  headerSize: number;
  end: number;
}

function iterateIsoBoxes(view: DataView, start: number, end: number): IsoBoxSpan[] {
  const boxes: IsoBoxSpan[] = [];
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

interface FragmentedTrackInfo {
  trackId: number;
  timescale: number;
  defaultSampleDuration: number;
  width: number | null;
  height: number | null;
  moovOffset: number;
  elstOffsetTicks?: number;
}

interface MoofTimingAccumulator {
  sampleDurations: number[];
  samplePtsOffsets: number[];
  hasCompositionOffsets: boolean;
}

function parseMoofBufferIntoAccumulator(
  moofBuffer: ArrayBuffer,
  trackInfo: FragmentedTrackInfo,
  acc: MoofTimingAccumulator
): void {
  if (!moofBuffer || moofBuffer.byteLength < 16) return;
  const view = new DataView(moofBuffer);
  const top = iterateIsoBoxes(view, 0, view.byteLength);
  const moofBoxes = top.filter((b) => b.type === 'moof');
  const targets =
    moofBoxes.length > 0
      ? moofBoxes
      : [{ type: 'moof', start: 0, headerSize: 0, end: view.byteLength }];

  for (const moof of targets) {
    const moofChildren = iterateIsoBoxes(view, moof.start + moof.headerSize, moof.end);
    for (const traf of moofChildren) {
      if (traf.type !== 'traf') continue;
      const trafChildren = iterateIsoBoxes(view, traf.start + traf.headerSize, traf.end);
      const tfhd = trafChildren.find((b) => b.type === 'tfhd');
      if (!tfhd) continue;
      const tfhdP = tfhd.start + tfhd.headerSize;
      if (tfhdP + 8 > tfhd.end) continue;
      const tfhdFlags =
        (view.getUint8(tfhdP + 1) << 16) | (view.getUint8(tfhdP + 2) << 8) | view.getUint8(tfhdP + 3);
      const trafTrackId = view.getUint32(tfhdP + 4, false);
      if (trackInfo.trackId > 0 && trafTrackId !== trackInfo.trackId) continue;

      let tfhdCursor = tfhdP + 8;
      if (tfhdFlags & 0x000001) tfhdCursor += 8; // base-data-offset
      if (tfhdFlags & 0x000002) tfhdCursor += 4; // sample-description-index
      let tfhdDefaultDuration = trackInfo.defaultSampleDuration;
      if (tfhdFlags & 0x000008 && tfhdCursor + 4 <= tfhd.end) {
        const d = view.getUint32(tfhdCursor, false);
        if (d > 0) tfhdDefaultDuration = d;
        tfhdCursor += 4;
      }

      for (const trun of trafChildren) {
        if (trun.type !== 'trun') continue;
        const trunP = trun.start + trun.headerSize;
        if (trunP + 8 > trun.end) continue;
        const trunVersion = view.getUint8(trunP);
        const trunFlags =
          (view.getUint8(trunP + 1) << 16) |
          (view.getUint8(trunP + 2) << 8) |
          view.getUint8(trunP + 3);
        const sampleCount = view.getUint32(trunP + 4, false);
        let cur = trunP + 8;
        if (trunFlags & 0x000001) cur += 4; // data-offset
        if (trunFlags & 0x000004) cur += 4; // first-sample-flags

        const hasDuration = Boolean(trunFlags & 0x000100);
        const hasSize = Boolean(trunFlags & 0x000200);
        const hasFlags = Boolean(trunFlags & 0x000400);
        const hasCompOffset = Boolean(trunFlags & 0x000800);
        const perSampleBytes =
          (hasDuration ? 4 : 0) +
          (hasSize ? 4 : 0) +
          (hasFlags ? 4 : 0) +
          (hasCompOffset ? 4 : 0);

        for (let s = 0; s < sampleCount && acc.sampleDurations.length < 250000; s++) {
          if (cur + perSampleBytes > trun.end) break;
          let dur = tfhdDefaultDuration;
          let compOff = 0;
          if (hasDuration) {
            dur = view.getUint32(cur, false);
            cur += 4;
          }
          if (hasSize) cur += 4;
          if (hasFlags) cur += 4;
          if (hasCompOffset) {
            compOff = trunVersion === 0 ? view.getUint32(cur, false) : view.getInt32(cur, false);
            acc.hasCompositionOffsets = true;
            cur += 4;
          }
          if (dur > 0) {
            acc.sampleDurations.push(dur);
            acc.samplePtsOffsets.push(compOff);
          }
        }
      }
    }
  }
}

function finalizeFragmentedMp4Result(
  trackInfo: FragmentedTrackInfo,
  acc: MoofTimingAccumulator
): ContainerFramerateProbeResult | null {
  const n = acc.sampleDurations.length;
  const timescale = trackInfo.timescale;
  if (timescale <= 0) return null;

  if (n === 0) {
    if (trackInfo.defaultSampleDuration <= 0) return null;
    const fps = timescale / trackInfo.defaultSampleDuration;
    if (!Number.isFinite(fps) || fps <= 0.1 || fps > 1000000) return null;
    return {
      containerFps: fps,
      frameCount: null,
      durationSec: null,
      width: trackInfo.width,
      height: trackInfo.height,
      isVfr: false,
      source: 'mp4-moof',
      confidence: 'exact',
      sourceLabel: formatContainerFpsSourceBadge('mp4-moof', true),
      rFrameRate: fps,
      avgFrameRate: fps,
      timingMeta: {
        detectionMethod: 'ISO BMFF (fMP4 mvex/trex)',
        timescale,
        sampleDelta: trackInfo.defaultSampleDuration,
        moovOffset: trackInfo.moovOffset,
        ...(trackInfo.elstOffsetTicks !== undefined
          ? { elstOffsetTicks: trackInfo.elstOffsetTicks }
          : {}),
        exactFps: fps,
        frameCount: null,
        durationSec: null,
        isVfr: false,
        rFrameRate: fps,
        avgFrameRate: fps,
      },
    };
  }

  let totalTicks = 0;
  const deltaCounts = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const d = acc.sampleDurations[i];
    totalTicks += d;
    deltaCounts.set(d, (deltaCounts.get(d) ?? 0) + 1);
  }
  if (totalTicks <= 0) return null;

  let dominantDelta = acc.sampleDurations[0];
  let dominantCount = 0;
  for (const [d, c] of deltaCounts.entries()) {
    if (c > dominantCount) {
      dominantCount = c;
      dominantDelta = d;
    }
  }

  let varyingSamples = 0;
  for (let i = 0; i < n; i++) {
    const d = acc.sampleDurations[i];
    if (dominantDelta > 0 && Math.abs(d - dominantDelta) / dominantDelta > 0.025 && i < n - 1) {
      varyingSamples += 1;
    }
  }
  const isVfr = varyingSamples >= 2 || (varyingSamples >= 1 && n <= 10);
  const avgFps = (n * timescale) / totalTicks;
  const nominalFps = dominantDelta > 0 ? timescale / dominantDelta : avgFps;
  const containerFps = !isVfr && dominantDelta > 0 ? nominalFps : avgFps;
  const durationSec = totalTicks / timescale;

  const ptsArr = new Float64Array(n);
  let dtsTicks = 0;
  for (let i = 0; i < n; i++) {
    ptsArr[i] = (dtsTicks + (acc.samplePtsOffsets[i] ?? 0)) / timescale;
    dtsTicks += acc.sampleDurations[i];
  }
  if (acc.hasCompositionOffsets && n > 1) ptsArr.sort();
  if (n > 0 && ptsArr[0] !== 0) {
    const t0 = ptsArr[0];
    for (let i = 0; i < n; i++) ptsArr[i] = Math.max(0, ptsArr[i] - t0);
  }

  if (!Number.isFinite(containerFps) || containerFps <= 0.1 || containerFps > 1000000) return null;

  return {
    containerFps,
    frameCount: n,
    durationSec,
    width: trackInfo.width,
    height: trackInfo.height,
    isVfr,
    source: 'mp4-moof',
    confidence: 'exact',
    sourceLabel: formatContainerFpsSourceBadge('mp4-moof', true),
    frameTimestampsSec: ptsArr,
    rFrameRate: nominalFps,
    avgFrameRate: avgFps,
    timingMeta: {
      detectionMethod: 'ISO BMFF (fMP4 moof/trun)',
      timescale,
      sampleDelta: dominantDelta,
      moovOffset: trackInfo.moovOffset,
      ...(trackInfo.elstOffsetTicks !== undefined
        ? { elstOffsetTicks: trackInfo.elstOffsetTicks }
        : {}),
      exactFps: containerFps,
      frameCount: n,
      durationSec,
      isVfr,
      rFrameRate: nominalFps,
      avgFrameRate: avgFps,
    },
  };
}

interface ParsedMoovOutcome {
  result: ContainerFramerateProbeResult | null;
  fragmentedTrackInfo: FragmentedTrackInfo | null;
}

function parseMp4MoovInternal(
  buffer: ArrayBuffer,
  explicitMoovOffset?: number
): ParsedMoovOutcome {
  if (!buffer || buffer.byteLength < 24) {
    return { result: null, fragmentedTrackInfo: null };
  }
  const view = new DataView(buffer);
  const topBoxes = iterateIsoBoxes(view, 0, view.byteLength);
  const moov = topBoxes.find((b) => b.type === 'moov');
  const moovOffset = explicitMoovOffset ?? (moov ? moov.start : 0);
  const moovStart = moov ? moov.start + moov.headerSize : 0;
  const moovEnd = moov ? moov.end : view.byteLength;

  const moovChildren = iterateIsoBoxes(view, moovStart, moovEnd);

  // Parse optional mvex -> trex defaults for fragmented MP4 (fMP4)
  const trexDefaultDurationByTrack = new Map<number, number>();
  const mvex = moovChildren.find((b) => b.type === 'mvex');
  if (mvex) {
    const mvexChildren = iterateIsoBoxes(view, mvex.start + mvex.headerSize, mvex.end);
    for (const trex of mvexChildren) {
      if (trex.type !== 'trex') continue;
      const p = trex.start + trex.headerSize;
      if (p + 20 <= trex.end) {
        const trackId = view.getUint32(p + 4, false);
        const defaultDur = view.getUint32(p + 12, false);
        if (trackId > 0 && defaultDur > 0) {
          trexDefaultDurationByTrack.set(trackId, defaultDur);
        }
      }
    }
  }

  let fragmentedCandidate: FragmentedTrackInfo | null = null;

  for (const trak of moovChildren) {
    if (trak.type !== 'trak') continue;
    const trakChildren = iterateIsoBoxes(view, trak.start + trak.headerSize, trak.end);
    const mdia = trakChildren.find((b) => b.type === 'mdia');
    if (!mdia) continue;

    const mdiaChildren = iterateIsoBoxes(view, mdia.start + mdia.headerSize, mdia.end);
    const hdlr = mdiaChildren.find((b) => b.type === 'hdlr');
    if (!hdlr || hdlr.start + hdlr.headerSize + 12 > hdlr.end) continue;
    const handlerType = readFourCC(view, hdlr.start + hdlr.headerSize + 8);
    if (handlerType !== 'vide') continue;

    // Optional width/height & trackId from tkhd (16.16 fixed point)
    let width: number | null = null;
    let height: number | null = null;
    let trackId = 0;
    const tkhd = trakChildren.find((b) => b.type === 'tkhd');
    if (tkhd) {
      const p = tkhd.start + tkhd.headerSize;
      if (p + 24 <= tkhd.end) {
        const ver = view.getUint8(p);
        trackId = ver === 1 ? view.getUint32(p + 20, false) : view.getUint32(p + 12, false);
        const dimOff = ver === 1 ? p + 88 : p + 76;
        if (dimOff + 8 <= tkhd.end) {
          const w = view.getUint32(dimOff, false) >>> 16;
          const h = view.getUint32(dimOff + 4, false) >>> 16;
          if (w > 0 && h > 0) {
            width = w;
            height = h;
          }
        }
      }
    }

    // Optional edts -> elst (edit list mediaTime offset)
    let elstOffsetTicks: number | undefined;
    const edts = trakChildren.find((b) => b.type === 'edts');
    if (edts) {
      const edtsChildren = iterateIsoBoxes(view, edts.start + edts.headerSize, edts.end);
      const elst = edtsChildren.find((b) => b.type === 'elst');
      if (elst && elst.start + elst.headerSize + 8 <= elst.end) {
        const ep = elst.start + elst.headerSize;
        const elstVer = view.getUint8(ep);
        const entryCount = view.getUint32(ep + 4, false);
        let cur = ep + 8;
        for (let i = 0; i < entryCount; i++) {
          if (elstVer === 1) {
            if (cur + 20 > elst.end) break;
            const mediaTimeHi = view.getInt32(cur + 8, false);
            const mediaTimeLo = view.getUint32(cur + 12, false);
            const mediaTime = mediaTimeHi * 4294967296 + mediaTimeLo;
            if (mediaTime >= 0) {
              elstOffsetTicks = mediaTime;
              break;
            }
            cur += 20;
          } else {
            if (cur + 12 > elst.end) break;
            const mediaTime = view.getInt32(cur + 4, false);
            if (mediaTime >= 0) {
              elstOffsetTicks = mediaTime;
              break;
            }
            cur += 12;
          }
        }
      }
    }

    // mdhd: timescale & track duration (v0 32-bit and v1 64-bit)
    const mdhd = mdiaChildren.find((b) => b.type === 'mdhd');
    if (!mdhd) continue;
    const mdhdPayload = mdhd.start + mdhd.headerSize;
    if (mdhdPayload + 20 > mdhd.end) continue;
    const mdhdVersion = view.getUint8(mdhdPayload);
    let timescale = 0;
    let mdhdDurationTicks = 0;
    if (mdhdVersion === 1) {
      if (mdhdPayload + 32 > mdhd.end) continue;
      timescale = view.getUint32(mdhdPayload + 20, false);
      const dHi = view.getUint32(mdhdPayload + 24, false);
      const dLo = view.getUint32(mdhdPayload + 28, false);
      mdhdDurationTicks = dHi * 4294967296 + dLo;
    } else {
      timescale = view.getUint32(mdhdPayload + 12, false);
      mdhdDurationTicks = view.getUint32(mdhdPayload + 16, false);
    }
    if (!timescale || timescale <= 0) continue;

    const minf = mdiaChildren.find((b) => b.type === 'minf');
    if (!minf) continue;
    const minfChildren = iterateIsoBoxes(view, minf.start + minf.headerSize, minf.end);
    const stbl = minfChildren.find((b) => b.type === 'stbl');
    if (!stbl) continue;
    const stblChildren = iterateIsoBoxes(view, stbl.start + stbl.headerSize, stbl.end);

    const stts = stblChildren.find((b) => b.type === 'stts');
    const sttsPayload = stts ? stts.start + stts.headerSize : -1;
    const sttsEntryCount =
      stts && sttsPayload + 8 <= stts.end ? view.getUint32(sttsPayload + 4, false) : 0;

    // Fragmented MP4 fallback when stts has 0 entries
    if (!stts || sttsEntryCount === 0 || sttsEntryCount > 500000) {
      fragmentedCandidate = {
        trackId,
        timescale,
        defaultSampleDuration: trexDefaultDurationByTrack.get(trackId) ?? 0,
        width,
        height,
        moovOffset,
        ...(elstOffsetTicks !== undefined ? { elstOffsetTicks } : {}),
      };
      // If buffer already contains moof boxes (single-buffer fMP4), parse them immediately
      if (topBoxes.some((b) => b.type === 'moof')) {
        const acc: MoofTimingAccumulator = {
          sampleDurations: [],
          samplePtsOffsets: [],
          hasCompositionOffsets: false,
        };
        parseMoofBufferIntoAccumulator(buffer, fragmentedCandidate, acc);
        const fmp4Res = finalizeFragmentedMp4Result(fragmentedCandidate, acc);
        if (fmp4Res) return { result: fmp4Res, fragmentedTrackInfo: fragmentedCandidate };
      }
      continue;
    }

    // Optional stsz for exact frame count verification
    let stszSampleCount: number | null = null;
    const stsz = stblChildren.find((b) => b.type === 'stsz');
    if (stsz && stsz.start + stsz.headerSize + 12 <= stsz.end) {
      const cnt = view.getUint32(stsz.start + stsz.headerSize + 8, false);
      if (cnt > 0) stszSampleCount = cnt;
    }

    // Optional ctts (composition time offset) for B-frame presentation ordering
    const cttsEntries: Array<{ count: number; offset: number }> = [];
    const ctts = stblChildren.find((b) => b.type === 'ctts');
    if (ctts && ctts.start + ctts.headerSize + 8 <= ctts.end) {
      const cttsPayload = ctts.start + ctts.headerSize;
      const cttsVersion = view.getUint8(cttsPayload);
      const cttsCount = view.getUint32(cttsPayload + 4, false);
      let cPos = cttsPayload + 8;
      for (let i = 0; i < cttsCount && cPos + 8 <= ctts.end; i++) {
        const sc = view.getUint32(cPos, false);
        const so =
          cttsVersion === 1
            ? view.getInt32(cPos + 4, false)
            : view.getUint32(cPos + 4, false);
        cttsEntries.push({ count: sc, offset: so });
        cPos += 8;
      }
    }

    // First pass over stts: sum total samples, total duration ticks, and check CFR vs VFR
    const sttsEntries: Array<{ sampleCount: number; sampleDelta: number }> = [];
    let totalSamples = 0;
    let totalTicks = 0;
    let dominantDelta = 0;
    let dominantCount = 0;
    let cursor = sttsPayload + 8;

    for (let e = 0; e < sttsEntryCount && cursor + 8 <= stts.end; e++) {
      const sampleCount = view.getUint32(cursor, false);
      const sampleDelta = view.getUint32(cursor + 4, false);
      cursor += 8;
      if (sampleCount === 0) continue;
      sttsEntries.push({ sampleCount, sampleDelta });
      totalSamples += sampleCount;
      totalTicks += sampleCount * sampleDelta;
      if (sampleDelta > 0 && sampleCount > dominantCount) {
        dominantCount = sampleCount;
        dominantDelta = sampleDelta;
      }
    }

    if (totalSamples === 0 || totalTicks <= 0) continue;

    // Build exact per-frame timestamps (capped at 250,000 samples for safety)
    const maxTsCount = Math.min(totalSamples, 250000);
    const ptsArr = new Float64Array(maxTsCount);
    let idx = 0;
    let dtsTicks = 0;
    let cttsIdx = 0;
    let cttsRemaining = cttsEntries.length > 0 ? cttsEntries[0].count : 0;

    for (let e = 0; e < sttsEntries.length && idx < maxTsCount; e++) {
      const { sampleCount, sampleDelta } = sttsEntries[e];
      for (let s = 0; s < sampleCount && idx < maxTsCount; s++) {
        let compOffset = 0;
        if (cttsEntries.length > 0) {
          while (cttsRemaining <= 0 && cttsIdx + 1 < cttsEntries.length) {
            cttsIdx += 1;
            cttsRemaining = cttsEntries[cttsIdx].count;
          }
          if (cttsRemaining > 0) {
            compOffset = cttsEntries[cttsIdx].offset;
            cttsRemaining -= 1;
          }
        }
        ptsArr[idx] = (dtsTicks + compOffset) / timescale;
        dtsTicks += sampleDelta;
        idx += 1;
      }
    }

    // If ctts introduced B-frame reordering, sort into monotonic presentation order and shift t0 -> 0
    if (cttsEntries.length > 0 && idx > 1) {
      ptsArr.sort();
    }
    if (idx > 0 && ptsArr[0] !== 0) {
      const t0 = ptsArr[0];
      for (let i = 0; i < idx; i++) {
        ptsArr[i] = Math.max(0, ptsArr[i] - t0);
      }
    }

    // Determine exact VFR status (ignore trailing single-sample truncation delta at very end of clip)
    let isVfr = false;
    if (sttsEntries.length > 1 && dominantDelta > 0) {
      let varyingSamples = 0;
      for (let e = 0; e < sttsEntries.length; e++) {
        const entry = sttsEntries[e];
        if (entry.sampleDelta <= 0) continue;
        const relDiff = Math.abs(entry.sampleDelta - dominantDelta) / dominantDelta;
        const isTrailingSingleFrame = e === sttsEntries.length - 1 && entry.sampleCount === 1;
        if (relDiff > 0.025 && !isTrailingSingleFrame) {
          varyingSamples += entry.sampleCount;
        }
      }
      if (varyingSamples >= 2 || (varyingSamples >= 1 && totalSamples <= 10)) {
        isVfr = true;
      }
    }

    const avgFps = (totalSamples * timescale) / totalTicks;
    const nominalFps = dominantDelta > 0 ? timescale / dominantDelta : avgFps;
    // For CFR (even with 1 truncated end frame), rational timescale/dominantDelta gives exact 30000/1001 = 29.97003
    const containerFps = !isVfr && dominantDelta > 0 ? nominalFps : avgFps;
    const durationSec =
      totalTicks > 0
        ? totalTicks / timescale
        : mdhdDurationTicks > 0
          ? mdhdDurationTicks / timescale
          : null;
    const exactFrameCount = stszSampleCount ?? totalSamples;

    if (!Number.isFinite(containerFps) || containerFps <= 0.1 || containerFps > 1000000) {
      continue;
    }

    return {
      result: {
        containerFps,
        frameCount: exactFrameCount,
        durationSec,
        width,
        height,
        isVfr,
        source: 'mp4-stts',
        confidence: 'exact',
        sourceLabel: formatContainerFpsSourceBadge('mp4-stts', true),
        frameTimestampsSec: ptsArr,
        rFrameRate: nominalFps,
        avgFrameRate: avgFps,
        timingMeta: {
          detectionMethod: 'ISO BMFF (moov/mdhd/stts)',
          timescale,
          sampleDelta: dominantDelta,
          moovOffset,
          sttsEntryCount: sttsEntries.length,
          ...(elstOffsetTicks !== undefined ? { elstOffsetTicks } : {}),
          exactFps: containerFps,
          frameCount: exactFrameCount,
          durationSec,
          isVfr,
          rFrameRate: nominalFps,
          avgFrameRate: avgFps,
        },
      },
      fragmentedTrackInfo: null,
    };
  }

  return { result: null, fragmentedTrackInfo: fragmentedCandidate };
}

/**
 * Tier 2A: Pure Binary ISO BMFF (MP4 / MOV / M4V) Container Framerate & PTS Parser.
 * Parses `moov -> trak(vide) -> mdia -> (mdhd v0/v1 + minf -> stbl -> stts / stsz / ctts)`,
 * `edts/elst`, `tkhd`, and fragmented MP4 (`mvex/trex` + `moof/traf/tfhd/trun`).
 */
export function parseMp4ContainerFramerate(
  buffer: ArrayBuffer,
  options?: { moovOffset?: number }
): ContainerFramerateProbeResult | null {
  const { result } = parseMp4MoovInternal(buffer, options?.moovOffset);
  return result;
}

/**
 * Tier 2B: Pure Binary RIFF/AVI Container Framerate Parser.
 * Parses `avih` (`dwMicroSecPerFrame`, `dwTotalFrames`, `dwWidth`, `dwHeight`)
 * and video stream `strh` (`dwRate / dwScale`, `dwLength`).
 */
export function parseAviContainerFramerate(buffer: ArrayBuffer): ContainerFramerateProbeResult | null {
  if (!buffer || buffer.byteLength < 64) return null;
  const view = new DataView(buffer);
  if (readFourCC(view, 0) !== 'RIFF' || readFourCC(view, 8) !== 'AVI ') {
    return null;
  }

  let avihFps: number | null = null;
  let avihTotalFrames: number | null = null;
  let width: number | null = null;
  let height: number | null = null;
  let strhFps: number | null = null;
  let strhLength: number | null = null;
  let foundDwRate: number | undefined;
  let foundDwScale: number | undefined;

  const scanChunks = (start: number, end: number, depth: number): void => {
    if (depth > 4) return;
    let pos = start;
    while (pos + 8 <= end) {
      const id = readFourCC(view, pos);
      const size = view.getUint32(pos + 4, true);
      const dataStart = pos + 8;
      const dataEnd = Math.min(end, dataStart + size);
      if (size > 0x7fffffff || dataEnd < dataStart) break;

      if (id === 'LIST' && dataStart + 4 <= dataEnd) {
        const listType = readFourCC(view, dataStart);
        if (listType === 'hdrl' || listType === 'strl') {
          scanChunks(dataStart + 4, dataEnd, depth + 1);
        }
      } else if (id === 'avih' && dataStart + 40 <= dataEnd) {
        const microSecPerFrame = view.getUint32(dataStart, true);
        const totalFrames = view.getUint32(dataStart + 16, true);
        const w = view.getUint32(dataStart + 32, true);
        const h = view.getUint32(dataStart + 36, true);
        if (microSecPerFrame > 0) {
          avihFps = 1e6 / microSecPerFrame;
        }
        if (totalFrames > 0) avihTotalFrames = totalFrames;
        if (w > 0 && h > 0) {
          width = w;
          height = h;
        }
      } else if (id === 'strh' && dataStart + 36 <= dataEnd) {
        const fccType = readFourCC(view, dataStart);
        if (fccType === 'vids') {
          const dwScale = view.getUint32(dataStart + 20, true);
          const dwRate = view.getUint32(dataStart + 24, true);
          const dwLength = view.getUint32(dataStart + 32, true);
          if (dwScale > 0 && dwRate > 0) {
            const fps = dwRate / dwScale;
            if (Number.isFinite(fps) && fps > 0.1 && fps <= 1000000) {
              strhFps = fps;
              foundDwRate = dwRate;
              foundDwScale = dwScale;
            }
          }
          if (dwLength > 0) {
            strhLength = dwLength;
          }
        }
      }

      pos = dataStart + size + (size & 1);
    }
  };

  scanChunks(12, Math.min(view.byteLength, 2 * 1024 * 1024), 0);

  const chosenFps = strhFps ?? avihFps;
  if (!chosenFps || !Number.isFinite(chosenFps) || chosenFps <= 0.1) return null;

  const source: ContainerFpsSource = strhFps !== null ? 'avi-strh' : 'avi-avih';
  const frameCount = strhLength ?? avihTotalFrames;
  const durationSec = frameCount !== null && chosenFps > 0 ? frameCount / chosenFps : null;

  return {
    containerFps: chosenFps,
    frameCount,
    durationSec,
    width,
    height,
    isVfr: false,
    source,
    confidence: 'exact',
    sourceLabel: formatContainerFpsSourceBadge(source, true),
    rFrameRate: chosenFps,
    avgFrameRate: chosenFps,
    timingMeta: {
      detectionMethod: source === 'avi-strh' ? 'RIFF/AVI (strh dwRate/dwScale)' : 'RIFF/AVI (avih)',
      ...(foundDwRate !== undefined ? { dwRate: foundDwRate } : {}),
      ...(foundDwScale !== undefined ? { dwScale: foundDwScale } : {}),
      exactFps: chosenFps,
      frameCount,
      durationSec,
      isVfr: false,
      rFrameRate: chosenFps,
      avgFrameRate: chosenFps,
    },
  };
}

function readEbmlVintSize(bytes: Uint8Array, offset: number): { value: number; length: number } | null {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > bytes.length) return null;
  let value = first & (mask - 1);
  for (let i = 1; i < length; i++) {
    value = value * 256 + bytes[offset + i];
  }
  return { value, length };
}

function readUnsignedBigEndian(bytes: Uint8Array, offset: number, length: number): number {
  let acc = 0;
  for (let i = 0; i < length && offset + i < bytes.length; i++) {
    acc = acc * 256 + bytes[offset + i];
  }
  return acc;
}

/**
 * Tier 2C: Pure Binary WebM / Matroska (EBML) Container Framerate Parser.
 * Parses `DefaultDuration` (`0x23E383`), `TimecodeScale` (`0x2AD7B1`), `Duration` (`0x4489`),
 * `PixelWidth` (`0xB0`), and `PixelHeight` (`0xBA`).
 */
export function parseWebmContainerFramerate(buffer: ArrayBuffer): ContainerFramerateProbeResult | null {
  if (!buffer || buffer.byteLength < 16) return null;
  const bytes = new Uint8Array(buffer);
  if (bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) {
    return null;
  }

  const limit = Math.min(bytes.length, 512 * 1024);
  let defaultDurationNs: number | null = null;
  let timecodeScaleNs = 1_000_000;
  let rawDuration: number | null = null;
  let width: number | null = null;
  let height: number | null = null;

  for (let i = 4; i < limit - 2; i++) {
    if (i + 3 < limit && bytes[i] === 0x23 && bytes[i + 1] === 0xe3 && bytes[i + 2] === 0x83) {
      const sz = readEbmlVintSize(bytes, i + 3);
      if (sz && sz.value >= 1 && sz.value <= 8 && i + 3 + sz.length + sz.value <= limit) {
        const val = readUnsignedBigEndian(bytes, i + 3 + sz.length, sz.value);
        if (val >= 1000 && val <= 10_000_000_000) {
          defaultDurationNs = val;
        }
      }
    } else if (bytes[i] === 0x2a && bytes[i + 1] === 0xd7 && bytes[i + 2] === 0xb1) {
      const sz = readEbmlVintSize(bytes, i + 3);
      if (sz && sz.value >= 1 && sz.value <= 8 && i + 3 + sz.length + sz.value <= limit) {
        const val = readUnsignedBigEndian(bytes, i + 3 + sz.length, sz.value);
        if (val > 0) timecodeScaleNs = val;
      }
    } else if (bytes[i] === 0x44 && bytes[i + 1] === 0x89 && rawDuration === null) {
      const sz = readEbmlVintSize(bytes, i + 2);
      if (sz && (sz.value === 4 || sz.value === 8) && i + 2 + sz.length + sz.value <= limit) {
        const dv = new DataView(buffer, i + 2 + sz.length, sz.value);
        const dur = sz.value === 4 ? dv.getFloat32(0, false) : dv.getFloat64(0, false);
        if (Number.isFinite(dur) && dur > 0) {
          rawDuration = dur;
        }
      }
    } else if (bytes[i] === 0xb0 && width === null) {
      const sz = readEbmlVintSize(bytes, i + 1);
      if (sz && sz.value >= 1 && sz.value <= 4 && i + 1 + sz.length + sz.value <= limit) {
        const w = readUnsignedBigEndian(bytes, i + 1 + sz.length, sz.value);
        if (w >= 64 && w <= 16384) width = w;
      }
    } else if (bytes[i] === 0xba && height === null) {
      const sz = readEbmlVintSize(bytes, i + 1);
      if (sz && sz.value >= 1 && sz.value <= 4 && i + 1 + sz.length + sz.value <= limit) {
        const h = readUnsignedBigEndian(bytes, i + 1 + sz.length, sz.value);
        if (h >= 64 && h <= 16384) height = h;
      }
    }
  }

  if (defaultDurationNs === null || defaultDurationNs <= 0) return null;

  const containerFps = 1e9 / defaultDurationNs;
  if (!Number.isFinite(containerFps) || containerFps <= 0.1 || containerFps > 1000000) {
    return null;
  }

  const durationSec = rawDuration !== null ? (rawDuration * timecodeScaleNs) / 1e9 : null;
  const frameCount =
    durationSec !== null && durationSec > 0 ? Math.max(1, Math.round(durationSec * containerFps)) : null;

  return {
    containerFps,
    frameCount,
    durationSec,
    width,
    height,
    isVfr: false,
    source: 'webm-ebml',
    confidence: 'exact',
    sourceLabel: formatContainerFpsSourceBadge('webm-ebml', true),
    rFrameRate: containerFps,
    avgFrameRate: containerFps,
    timingMeta: {
      detectionMethod: 'Matroska/WebM (EBML DefaultDuration)',
      defaultDurationNs,
      exactFps: containerFps,
      frameCount,
      durationSec,
      isVfr: false,
      rFrameRate: containerFps,
      avgFrameRate: containerFps,
    },
  };
}

/**
 * Zero-skip top-level ISO BMFF box walker over any Blob/File so multi-GB recordings with
 * tail-`moov` after huge `mdat` (or fragmented `moof` atoms) are parsed without loading `mdat` into RAM.
 */
async function probeMp4BlobFramerate(
  blob: Blob,
  label = 'video'
): Promise<ContainerFramerateProbeResult | null> {
  if (!blob || blob.size < 24) return null;
  try {
    let offset = 0;
    const fileSize = blob.size;
    let hops = 0;
    let fragmentedTrack: FragmentedTrackInfo | null = null;
    const moofOffsets: Array<{ offset: number; size: number }> = [];

    while (offset + 8 <= fileSize && hops < 512) {
      hops += 1;
      const hdrBuf = await blob.slice(offset, Math.min(fileSize, offset + 16)).arrayBuffer();
      if (hdrBuf.byteLength < 8) break;
      const view = new DataView(hdrBuf);
      let size = view.getUint32(0, false);
      const type = readFourCC(view, 4);
      let headerSize = 8;
      if (size === 1) {
        if (hdrBuf.byteLength < 16) break;
        const hi = view.getUint32(8, false);
        const lo = view.getUint32(12, false);
        size = hi * 4294967296 + lo;
        headerSize = 16;
      } else if (size === 0) {
        size = fileSize - offset;
      }
      if (size < headerSize || offset + size > fileSize) break;

      if (type === 'moov') {
        if (size > 48 * 1024 * 1024) return null;
        const moovBuf = await blob.slice(offset, offset + size).arrayBuffer();
        const parsed = parseMp4MoovInternal(moovBuf, offset);
        if (parsed.result) {
          return parsed.result;
        }
        if (parsed.fragmentedTrackInfo) {
          fragmentedTrack = parsed.fragmentedTrackInfo;
        }
      } else if (type === 'moof' && size <= 8 * 1024 * 1024 && moofOffsets.length < 128) {
        moofOffsets.push({ offset, size });
      }

      offset += size;
    }

    // Fragmented MP4 path: parse collected moof boxes against moov's fragmented track info
    if (fragmentedTrack) {
      const acc: MoofTimingAccumulator = {
        sampleDurations: [],
        samplePtsOffsets: [],
        hasCompositionOffsets: false,
      };
      for (const m of moofOffsets) {
        const moofBuf = await blob.slice(m.offset, m.offset + m.size).arrayBuffer();
        parseMoofBufferIntoAccumulator(moofBuf, fragmentedTrack, acc);
      }
      const fmp4Res = finalizeFragmentedMp4Result(fragmentedTrack, acc);
      if (fmp4Res) return fmp4Res;
    }
  } catch (err: unknown) {
    recordSwallowedException('videoFramerateProbe.probeMp4BlobFramerate', err, label);
  }
  return null;
}

/**
 * Tier 1: Electron bundled offline `ffprobe` IPC probe.
 */
export async function probeElectronFfprobeFramerate(
  filePath: string
): Promise<ContainerFramerateProbeResult | null> {
  if (!filePath || typeof window === 'undefined') return null;
  const bridge = (window as Window & WindowWithVideoBridge).electronVideoBridge;
  if (!bridge || typeof bridge.probeVideoFramerate !== 'function') return null;

  try {
    const res = await bridge.probeVideoFramerate(filePath);
    if (!res || !res.ok) return null;
    const fps =
      parseRationalFps(res.containerFps) ??
      parseRationalFps(res.avgFrameRate) ??
      parseRationalFps(res.rFrameRate);
    if (!fps) return null;

    const rFps = parseRationalFps(res.rFrameRate) ?? fps;
    const avgFps = parseRationalFps(res.avgFrameRate) ?? fps;
    const isVfr =
      typeof res.isVfr === 'boolean'
        ? res.isVfr
        : rFps > 0 && avgFps > 0 && Math.abs(rFps - avgFps) / Math.max(rFps, avgFps) > 0.025;
    const frameCount = typeof res.frameCount === 'number' && res.frameCount > 0 ? res.frameCount : null;
    const durationSec = typeof res.durationSec === 'number' && res.durationSec > 0 ? res.durationSec : null;

    return {
      containerFps: fps,
      frameCount,
      durationSec,
      width: typeof res.width === 'number' && res.width > 0 ? res.width : null,
      height: typeof res.height === 'number' && res.height > 0 ? res.height : null,
      isVfr,
      source: 'ffprobe',
      confidence: 'exact',
      sourceLabel: formatContainerFpsSourceBadge('ffprobe', true),
      rFrameRate: rFps,
      avgFrameRate: avgFps,
      timingMeta: {
        detectionMethod: 'Electron Offline FFprobe',
        exactFps: fps,
        frameCount,
        durationSec,
        isVfr,
        rFrameRate: rFps,
        avgFrameRate: avgFps,
      },
    };
  } catch (err: unknown) {
    recordSwallowedException('videoFramerateProbe.probeElectronFfprobeFramerate', err, filePath);
    return null;
  }
}

/**
 * Tier 3: Honest measured fallback via `HTMLVideoElement.requestVideoFrameCallback`.
 * Captures consecutive `mediaTime` deltas and computes median FPS.
 */
export async function measureVideoFramerateViaRvfc(
  video: HTMLVideoElement,
  targetDeltas = 10,
  timeoutMs = 2200
): Promise<ContainerFramerateProbeResult | null> {
  const rvfcVideo = video as VideoWithRvfc;
  if (typeof rvfcVideo.requestVideoFrameCallback !== 'function') {
    return null;
  }

  return new Promise<ContainerFramerateProbeResult | null>((resolve) => {
    const mediaTimes: number[] = [];
    let handle: number | null = null;
    let settled = false;
    const wasPaused = video.paused;
    const prevMuted = video.muted;
    const prevTime = video.currentTime;
    const prevPlaybackRate = video.playbackRate;

    const finish = (result: ContainerFramerateProbeResult | null): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (handle !== null && typeof rvfcVideo.cancelVideoFrameCallback === 'function') {
        try {
          rvfcVideo.cancelVideoFrameCallback(handle);
        } catch (err: unknown) {
          recordSwallowedException('videoFramerateProbe.cancelRvfc', err);
        }
      }
      if (wasPaused) {
        try {
          video.pause();
          video.currentTime = prevTime;
        } catch (err: unknown) {
          recordSwallowedException('videoFramerateProbe.restoreVideoAfterRvfc', err);
        }
      }
      video.muted = prevMuted;
      video.playbackRate = prevPlaybackRate;
      resolve(result);
    };

    const timer = window.setTimeout(() => {
      if (mediaTimes.length >= 3) {
        finish(computeMeasuredRvfcResult(mediaTimes, video));
      } else {
        finish(null);
      }
    }, timeoutMs);

    const onFrame = (_now: number, meta: { mediaTime: number }): void => {
      if (settled) return;
      if (Number.isFinite(meta.mediaTime) && meta.mediaTime >= 0) {
        if (mediaTimes.length === 0 || meta.mediaTime > mediaTimes[mediaTimes.length - 1] + 1e-5) {
          mediaTimes.push(meta.mediaTime);
        }
      }
      if (mediaTimes.length >= targetDeltas + 1) {
        finish(computeMeasuredRvfcResult(mediaTimes, video));
        return;
      }
      handle = rvfcVideo.requestVideoFrameCallback!(onFrame);
    };

    try {
      video.muted = true;
      video.playbackRate = 1.0;
      const requestRvfc = rvfcVideo.requestVideoFrameCallback;
      if (!requestRvfc) {
        finish(null);
        return;
      }
      handle = requestRvfc.call(video, onFrame);
      if (wasPaused) {
        const playPromise = video.play();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.catch(() => finish(null));
        }
      }
    } catch (err: unknown) {
      recordSwallowedException('videoFramerateProbe.startRvfc', err);
      finish(null);
    }
  });
}

/**
 * Non-destructive hidden `<video>` RVFC probe for any URL/Blob when binary parsing fails
 * and no live DOM `<video>` element was provided.
 */
export async function measureVideoFramerateFromUrlViaRvfc(
  videoUrl: string,
  targetDeltas = 10,
  timeoutMs = 2400
): Promise<ContainerFramerateProbeResult | null> {
  if (!videoUrl || typeof document === 'undefined' || typeof window === 'undefined') {
    return null;
  }
  const hiddenVideo = document.createElement('video');
  hiddenVideo.muted = true;
  hiddenVideo.playsInline = true;
  hiddenVideo.preload = 'auto';
  hiddenVideo.crossOrigin = 'anonymous';
  hiddenVideo.src = videoUrl;

  try {
    const ready = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (v: boolean): void => {
        if (settled) return;
        settled = true;
        hiddenVideo.removeEventListener('loadeddata', onReady);
        hiddenVideo.removeEventListener('error', onErr);
        window.clearTimeout(timer);
        resolve(v);
      };
      const onReady = (): void => done(true);
      const onErr = (): void => done(false);
      const timer = window.setTimeout(() => done(hiddenVideo.readyState >= 2), 3500);
      hiddenVideo.addEventListener('loadeddata', onReady);
      hiddenVideo.addEventListener('error', onErr);
      hiddenVideo.load();
    });
    if (!ready) return null;
    return await measureVideoFramerateViaRvfc(hiddenVideo, targetDeltas, timeoutMs);
  } catch (err: unknown) {
    recordSwallowedException('videoFramerateProbe.measureFromUrlViaRvfc', err, videoUrl);
    return null;
  } finally {
    try {
      hiddenVideo.pause();
      hiddenVideo.removeAttribute('src');
      hiddenVideo.load();
    } catch (err: unknown) {
      recordSwallowedException('videoFramerateProbe.cleanupHiddenVideo', err);
    }
  }
}

function computeMeasuredRvfcResult(
  mediaTimes: number[],
  video: HTMLVideoElement
): ContainerFramerateProbeResult | null {
  const deltas: number[] = [];
  for (let i = 1; i < mediaTimes.length; i++) {
    const dt = mediaTimes[i] - mediaTimes[i - 1];
    if (Number.isFinite(dt) && dt > 0.0005 && dt < 1.0) {
      deltas.push(dt);
    }
  }
  if (deltas.length < 2) return null;
  deltas.sort((a, b) => a - b);
  const medianDt = deltas[Math.floor(deltas.length / 2)];
  const fps = 1 / medianDt;
  if (!Number.isFinite(fps) || fps < 1 || fps > 480) return null;
  const maxDt = deltas[deltas.length - 1];
  const minDt = deltas[0];
  const isVfr = medianDt > 0 && (maxDt - minDt) / medianDt > 0.15;
  const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
  const exactFps = Number(fps.toFixed(3));
  const frameCount = dur !== null ? Math.max(1, Math.round(dur * fps)) : null;

  return {
    containerFps: exactFps,
    frameCount,
    durationSec: dur,
    width: video.videoWidth > 0 ? video.videoWidth : null,
    height: video.videoHeight > 0 ? video.videoHeight : null,
    isVfr,
    source: 'measured-rvfc',
    confidence: 'measured',
    sourceLabel: formatContainerFpsSourceBadge('measured-rvfc', true),
    avgFrameRate: exactFps,
    timingMeta: {
      detectionMethod: 'Empirical RVFC (mediaTime deltas)',
      rvfcSampleCount: deltas.length,
      rvfcMedianDeltaMs: Number((medianDt * 1000).toFixed(3)),
      exactFps,
      frameCount,
      durationSec: dur,
      isVfr,
      avgFrameRate: exactFps,
    },
  };
}

function toArrayBufferSlice(input: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (input instanceof ArrayBuffer) return input;
  return input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength) as ArrayBuffer;
}

async function probeBinaryFromBlob(
  blob: Blob,
  label: string
): Promise<ContainerFramerateProbeResult | null> {
  if (!blob || blob.size < 16) return null;
  const headBuf = await blob.slice(0, Math.min(blob.size, 64)).arrayBuffer();
  const headView = new DataView(headBuf);
  const four0 = readFourCC(headView, 0);
  const four4 = readFourCC(headView, 4);
  const four8 = readFourCC(headView, 8);
  const lowerName = label.toLowerCase();

  const isIsoBmff =
    four4 === 'ftyp' ||
    four4 === 'moov' ||
    four4 === 'mdat' ||
    four4 === 'wide' ||
    four4 === 'free' ||
    four4 === 'skip' ||
    four4 === 'styp' ||
    lowerName.endsWith('.mp4') ||
    lowerName.endsWith('.mov') ||
    lowerName.endsWith('.m4v') ||
    lowerName.endsWith('.qt');

  const isAvi = (four0 === 'RIFF' && four8 === 'AVI ') || lowerName.endsWith('.avi');

  const headBytes = new Uint8Array(headBuf);
  const isEbml =
    (headBytes[0] === 0x1a &&
      headBytes[1] === 0x45 &&
      headBytes[2] === 0xdf &&
      headBytes[3] === 0xa3) ||
    lowerName.endsWith('.webm') ||
    lowerName.endsWith('.mkv');

  if (isIsoBmff) {
    return await probeMp4BlobFramerate(blob, label);
  }
  if (isAvi) {
    const hdrBuf = await blob.slice(0, Math.min(blob.size, 2 * 1024 * 1024)).arrayBuffer();
    return parseAviContainerFramerate(hdrBuf);
  }
  if (isEbml) {
    const hdrBuf = await blob.slice(0, Math.min(blob.size, 512 * 1024)).arrayBuffer();
    return parseWebmContainerFramerate(hdrBuf);
  }
  // Last-chance ISO BMFF box walk if filename had no extension (e.g. blob URL)
  return await probeMp4BlobFramerate(blob, label);
}

/**
 * Master Deterministic Container FPS Probe:
 * Supports `File`, `Blob`, `ArrayBuffer`, `Uint8Array`, OR a video URL `string` (including
 * built-in sample/preset videos, blob URLs, `.trk` relinked videos, and Electron local paths).
 *
 * Priority:
 *  Tier 1 (Electron `ffprobe`) ->
 *  Tier 2 (Pure Binary MP4/MOV/fMP4, AVI, WebM/MKV with tail-`moov` support) ->
 *  Tier 3 (Mandatory RVFC measured fallback on live or non-destructive hidden `<video>`) ->
 *  Honest 30 fps default with explicit `failureReason` diagnostics.
 *
 * NEVER guesses Capture FPS from filenames or camera metadata.
 */
export async function probeVideoFramerate(
  input: File | Blob | ArrayBuffer | Uint8Array | string,
  options?: {
    filePath?: string;
    fileName?: string;
    videoUrl?: string;
    videoElement?: HTMLVideoElement | null;
  }
): Promise<ContainerFramerateProbeResult> {
  const failureNotes: string[] = [];
  let filePath = options?.filePath;
  let label = options?.fileName ?? '';
  let blobForBinary: Blob | null = null;
  let rawBufferForBinary: ArrayBuffer | null = null;
  let rvfcUrl: string | null = options?.videoUrl ?? null;

  if (typeof input === 'string') {
    label = label || input;
    rvfcUrl = rvfcUrl || input;
    if (!filePath && input.startsWith('file://')) {
      try {
        filePath = decodeURIComponent(input.replace(/^file:\/\//, ''));
      } catch {
        filePath = input.replace(/^file:\/\//, '');
      }
    }
  } else if (typeof File !== 'undefined' && input instanceof File) {
    filePath = filePath ?? (input as FileWithElectronPath).path;
    label = label || input.name;
    blobForBinary = input;
  } else if (typeof Blob !== 'undefined' && input instanceof Blob) {
    label = label || 'blob-video';
    blobForBinary = input;
  } else if (input instanceof ArrayBuffer || input instanceof Uint8Array) {
    rawBufferForBinary = toArrayBufferSlice(input);
    label = label || 'buffer-video';
    if (typeof Blob !== 'undefined') {
      blobForBinary = new Blob([rawBufferForBinary]);
    }
  }

  // Tier 1: Electron bundled offline ffprobe (desktop)
  let electronResult: ContainerFramerateProbeResult | null = null;
  if (filePath) {
    electronResult = await probeElectronFfprobeFramerate(filePath);
    if (!electronResult) {
      failureNotes.push('ffprobe unavailable or returned empty');
    }
  }

  // Fetch URL into Blob when input is a URL string (covers built-in samples, presets, blob:, .trk relinks)
  if (!blobForBinary && !rawBufferForBinary && typeof input === 'string' && typeof fetch === 'function') {
    try {
      const resp = await fetch(input);
      if (resp.ok) {
        blobForBinary = await resp.blob();
      } else {
        failureNotes.push(`fetch(${resp.status}) failed`);
      }
    } catch (err: unknown) {
      failureNotes.push(`fetch error: ${err instanceof Error ? err.message : String(err)}`);
      recordSwallowedException('videoFramerateProbe.fetchUrl', err, input);
    }
  }

  // Tier 2: Pure Binary Container Header Parser
  let binaryResult: ContainerFramerateProbeResult | null = null;
  try {
    if (blobForBinary && blobForBinary.size >= 16) {
      binaryResult = await probeBinaryFromBlob(blobForBinary, label);
    } else if (rawBufferForBinary && rawBufferForBinary.byteLength >= 16) {
      binaryResult =
        parseMp4ContainerFramerate(rawBufferForBinary) ??
        parseAviContainerFramerate(rawBufferForBinary) ??
        parseWebmContainerFramerate(rawBufferForBinary);
    }
    if (!binaryResult) {
      failureNotes.push('no supported container timing atoms found');
    }
  } catch (err: unknown) {
    failureNotes.push(`binary parse error: ${err instanceof Error ? err.message : String(err)}`);
    recordSwallowedException('videoFramerateProbe.probeVideoFramerate', err, label);
  }

  // Merge Tier 1 ffprobe with Tier 2 exact MP4 frameTimestampsSec & atom metadata if both succeeded
  if (electronResult) {
    return {
      ...electronResult,
      frameTimestampsSec: binaryResult?.frameTimestampsSec,
      isVfr: electronResult.isVfr || Boolean(binaryResult?.isVfr),
      timingMeta: {
        ...(binaryResult?.timingMeta ?? {}),
        ...(electronResult.timingMeta ?? {
          detectionMethod: 'Electron Offline FFprobe',
          exactFps: electronResult.containerFps,
          frameCount: electronResult.frameCount,
          durationSec: electronResult.durationSec,
          isVfr: electronResult.isVfr,
        }),
      },
    };
  }

  if (binaryResult) {
    return binaryResult;
  }

  // Tier 3: Mandatory empirical RVFC fallback BEFORE ever falling back to Default (30 fps)
  if (options?.videoElement) {
    const rvfcRes = await measureVideoFramerateViaRvfc(options.videoElement);
    if (rvfcRes) {
      return rvfcRes;
    }
    failureNotes.push('live video RVFC returned insufficient deltas');
  }

  let tempBlobUrl: string | null = null;
  try {
    if (!rvfcUrl && blobForBinary && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      tempBlobUrl = URL.createObjectURL(blobForBinary);
      rvfcUrl = tempBlobUrl;
    }
    if (rvfcUrl) {
      const hiddenRvfc = await measureVideoFramerateFromUrlViaRvfc(rvfcUrl);
      if (hiddenRvfc) {
        return hiddenRvfc;
      }
      failureNotes.push('hidden video RVFC unavailable or timed out');
    }
  } finally {
    if (tempBlobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(tempBlobUrl);
    }
  }

  const failureReason =
    failureNotes.length > 0 ? failureNotes.join('; ') : 'container headers & RVFC unavailable';
  recordSwallowedException('videoFramerateProbe.fallbackDefault', new Error(failureReason), label);

  return {
    containerFps: 30,
    frameCount: null,
    durationSec: null,
    width: null,
    height: null,
    isVfr: false,
    source: 'default',
    confidence: 'fallback',
    sourceLabel: formatContainerFpsSourceBadge('default', true),
    timingMeta: {
      detectionMethod: 'Fallback Default (30 fps)',
      exactFps: 30,
      frameCount: null,
      durationSec: null,
      isVfr: false,
      failureReason,
    },
  };
}

/**
 * Resolves the exact media seek timestamp (in seconds) for frame `frameIndex`.
 * - When exact container `frameTimestampsSec` exists (VFR or exact MP4 stts), uses `frameTimestampsSec[f]`
 *   with a tiny sub-frame interior nudge (`+min(0.002s, 0.15 * dt)`) for `f > 0` so HTML5 video decoders
 *   reliably land inside frame `f` rather than stalling on frame `f - 1`.
 * - When CFR, uses `frameIndex === 0 ? 0 : (frameIndex + 0.15) / safeContainerFps`.
 */
export function resolveFrameSeekTimeSec(
  frameIndex: number,
  containerFps: number,
  frameTimestampsSec?: ArrayLike<number> | null
): number {
  const safeFrame = Math.max(0, Math.round(frameIndex));
  const safeContainerFps =
    Number.isFinite(containerFps) && containerFps > 0.1 ? containerFps : 30;

  if (
    frameTimestampsSec &&
    safeFrame < frameTimestampsSec.length &&
    Number.isFinite(frameTimestampsSec[safeFrame])
  ) {
    const basePts = Math.max(0, frameTimestampsSec[safeFrame]);
    if (safeFrame === 0) return basePts;
    const nextPts =
      safeFrame + 1 < frameTimestampsSec.length && Number.isFinite(frameTimestampsSec[safeFrame + 1])
        ? frameTimestampsSec[safeFrame + 1]
        : basePts + 1 / safeContainerFps;
    const localDt = Math.max(0, nextPts - basePts);
    const interiorNudge = localDt > 0 ? Math.min(0.002, localDt * 0.15) : 0;
    return basePts + interiorNudge;
  }

  return safeFrame === 0 ? 0 : (safeFrame + 0.15) / safeContainerFps;
}

/**
 * Resolves the effective Container FPS used strictly for video stepping/seeking/auto-tracking.
 */
export function resolveEffectiveContainerFps(
  clip: Partial<ClipSettings> | null | undefined
): number {
  if (!clip) return 30;
  if (typeof clip.containerFps === 'number' && Number.isFinite(clip.containerFps) && clip.containerFps > 0.1) {
    return clip.containerFps;
  }
  if (typeof clip.playbackFps === 'number' && Number.isFinite(clip.playbackFps) && clip.playbackFps > 0.1) {
    return clip.playbackFps;
  }
  if (typeof clip.fps === 'number' && Number.isFinite(clip.fps) && clip.fps > 0.1 && clip.fps <= 240) {
    return clip.fps;
  }
  return 30;
}

/**
 * Resolves the effective Capture FPS used strictly for physics Δt = 1 / captureFps.
 * NEVER guesses from filenames or tags — tracks containerFps 1:1 unless explicitly overridden by operator.
 */
export function resolveEffectiveCaptureFps(
  clip: Partial<ClipSettings> | null | undefined
): number {
  if (!clip) return 30;
  if (
    clip.captureFpsManual === true &&
    typeof clip.captureFps === 'number' &&
    Number.isFinite(clip.captureFps) &&
    clip.captureFps > 0.1
  ) {
    return clip.captureFps;
  }
  if (typeof clip.captureFps === 'number' && Number.isFinite(clip.captureFps) && clip.captureFps > 0.1) {
    return clip.captureFps;
  }
  if (typeof clip.fps === 'number' && Number.isFinite(clip.fps) && clip.fps > 0.1) {
    return clip.fps;
  }
  return resolveEffectiveContainerFps(clip);
}

/**
 * Applies a Container FPS probe result cleanly onto a ClipSettings object:
 * - Honors `containerFpsAuto` (default `true`); if disabled, keeps operator's manual `containerFps`.
 * - Tracks `captureFps` 1:1 to `containerFps` unless `captureFpsManual === true`.
 */
export function applyContainerProbeToClip(
  prev: ClipSettings,
  probe: ContainerFramerateProbeResult,
  options?: { keepTrims?: boolean }
): ClipSettings {
  const autoEnabled = prev.containerFpsAuto !== false;
  const nextContainerFps = autoEnabled
    ? probe.containerFps
    : resolveEffectiveContainerFps(prev);

  const isManualCapture = prev.captureFpsManual === true;
  const nextCaptureFps = isManualCapture
    ? resolveEffectiveCaptureFps(prev)
    : nextContainerFps;

  const step = Math.max(1, prev.stepSize || 1);
  const nextTotalFrames =
    probe.frameCount !== null && probe.frameCount > 0
      ? probe.frameCount
      : probe.durationSec !== null && probe.durationSec > 0
        ? Math.max(1, Math.round(probe.durationSec * nextContainerFps))
        : prev.totalFrames;
  const maxIdx = Math.max(0, nextTotalFrames - 1);

  const keepTrims = Boolean(options?.keepTrims || prev.userTrimmed);
  const nextStart = keepTrims ? Math.max(0, Math.min(prev.startFrame, maxIdx)) : 0;
  const nextEnd = keepTrims
    ? Math.max(nextStart, Math.min(prev.endFrame, maxIdx))
    : maxIdx;

  const timestampsArray = probe.frameTimestampsSec
    ? Array.from(probe.frameTimestampsSec)
    : prev.frameTimestampsSec;

  return {
    ...prev,
    startFrame: nextStart,
    endFrame: nextEnd,
    totalFrames: nextTotalFrames,
    containerFps: nextContainerFps,
    playbackFps: nextContainerFps,
    containerFpsAuto: autoEnabled,
    containerFpsSource: autoEnabled ? probe.source : prev.containerFpsSource ?? 'manual',
    containerFpsConfidence: autoEnabled ? probe.confidence : 'exact',
    ...(probe.timingMeta ? { containerFpsMeta: probe.timingMeta } : {}),
    isVfr: probe.isVfr,
    captureFps: nextCaptureFps,
    captureFpsManual: isManualCapture,
    fps: nextCaptureFps,
    frameDt: step / nextCaptureFps,
    dt: step / nextCaptureFps,
    ...(timestampsArray && timestampsArray.length >= 2
      ? { frameTimestampsSec: timestampsArray, ptsSource: 'container-pts' as const }
      : {}),
  };
}
