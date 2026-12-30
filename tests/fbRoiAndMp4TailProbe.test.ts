import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  AutoTrackerConfig,
  DEFAULT_AUTO_TRACKER_CONFIG,
  ExtractionRoiRect,
  SampledTrackingFrame,
  buildTemporalMedianBackground,
  computeNextExtractionRoi,
  initializeTrackerSessionOnSeedFrame,
  stepTrackerSessionOnFrame,
} from '../src/math/autoTracker';
import { probeVideoFramerate } from '../src/utils/videoFramerateProbe';

// ============================================================================
// Synthetic Scene Helpers (12 px Moving Ball on Structured Static Background)
// ============================================================================

function buildStaticBackgroundLuma(width: number, height: number): Float32Array {
  const bg = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      // Soft dark studio backdrop + subtle static ruler/grid ticks (distractor structure)
      let val = 28 + 14 * (x / width) + 10 * (y / height);
      if (x % 80 === 0 || y % 80 === 0) val += 18;
      if (Math.abs(x - 640) < 2 && y % 16 < 8) val += 24; // vertical ruler tick
      // Deterministic tiny spatial texture
      val += ((x * 37 + y * 17) % 7) - 3;
      bg[rowOff + x] = Math.max(0, Math.min(255, val));
    }
  }
  return bg;
}

function renderBallFrame(
  bg: Float32Array,
  width: number,
  height: number,
  ballU: number,
  ballV: number,
  ballRadiusPx: number,
  distractor?: { u: number; v: number; radiusPx: number; brightness: number }
): Float32Array {
  const luma = new Float32Array(bg);
  const drawDisk = (cx: number, cy: number, r: number, peakDelta: number) => {
    const x0 = Math.max(0, Math.floor(cx - r - 3));
    const x1 = Math.min(width - 1, Math.ceil(cx + r + 3));
    const y0 = Math.max(0, Math.floor(cy - r - 3));
    const y1 = Math.min(height - 1, Math.ceil(cy + r + 3));
    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      const rowOff = y * width;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const dist = Math.hypot(dx, dy);
        // Smooth anti-aliased Lambertian sphere profile for realistic sub-pixel rendering
        if (dist <= r + 1.5) {
          const edgeAlpha = dist <= r - 0.8 ? 1.0 : Math.max(0, Math.min(1, (r + 0.8 - dist) / 1.6));
          const sphereShade = Math.sqrt(Math.max(0.15, 1 - Math.min(1, (dist / (r + 0.5)) ** 2) * 0.55));
          luma[rowOff + x] = Math.min(255, luma[rowOff + x] + peakDelta * edgeAlpha * sphereShade);
        }
      }
    }
  };

  drawDisk(ballU, ballV, ballRadiusPx, 195);
  if (distractor) {
    drawDisk(distractor.u, distractor.v, distractor.radiusPx, distractor.brightness);
  }
  return luma;
}

function sliceFrameToRoi(
  fullLuma: Float32Array,
  fullWidth: number,
  fullHeight: number,
  roi: ExtractionRoiRect | null
): SampledTrackingFrame {
  if (!roi) {
    return {
      width: fullWidth,
      height: fullHeight,
      luminance: fullLuma,
      isRawLuma: true,
      roiX: 0,
      roiY: 0,
      fullWidth,
      fullHeight,
    };
  }
  const rx = Math.max(0, Math.min(fullWidth - 1, Math.floor(roi.x)));
  const ry = Math.max(0, Math.min(fullHeight - 1, Math.floor(roi.y)));
  const rw = Math.max(1, Math.min(fullWidth - rx, Math.floor(roi.width)));
  const rh = Math.max(1, Math.min(fullHeight - ry, Math.floor(roi.height)));
  const out = new Float32Array(rw * rh);
  for (let y = 0; y < rh; y++) {
    const srcOff = (ry + y) * fullWidth + rx;
    out.set(fullLuma.subarray(srcOff, srcOff + rw), y * rw);
  }
  return {
    width: rw,
    height: rh,
    luminance: out,
    isRawLuma: true,
    roiX: rx,
    roiY: ry,
    fullWidth,
    fullHeight,
  };
}

// ============================================================================
// Synthetic ISO BMFF (MP4) Builder Helpers (Tail-moov, v0/v1 mdhd, fMP4 moof)
// ============================================================================

function u32be(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, false);
  return b;
}

function u64be(v: number): Uint8Array {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  const hi = Math.floor(v / 4294967296);
  const lo = v >>> 0;
  dv.setUint32(0, hi >>> 0, false);
  dv.setUint32(4, lo, false);
  return b;
}

function fourcc(s: string): Uint8Array {
  return new Uint8Array([s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)]);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function makeBox(type: string, payloadParts: Uint8Array[], useLargeSize = false): Uint8Array {
  const payload = concatBytes(payloadParts);
  if (useLargeSize) {
    const totalSize = 16 + payload.byteLength;
    return concatBytes([u32be(1), fourcc(type), u64be(totalSize), payload]);
  }
  const totalSize = 8 + payload.byteLength;
  return concatBytes([u32be(totalSize), fourcc(type), payload]);
}

function buildTailMoovMp4(opts: {
  mdhdVersion: 0 | 1;
  timescale: number;
  sampleCount: number;
  sampleDelta: number;
  mdatPayloadBytes: number;
  useLargeMdatHeader?: boolean;
}): Uint8Array {
  const ftyp = makeBox('ftyp', [fourcc('isom'), u32be(0x200), fourcc('isom'), fourcc('mp41')]);
  const dummyMdat = makeBox(
    'mdat',
    [new Uint8Array(opts.mdatPayloadBytes)],
    Boolean(opts.useLargeMdatHeader)
  );

  // tkhd v0 (1280x720)
  const tkhdPayload = new Uint8Array(84);
  const tkhdDv = new DataView(tkhdPayload.buffer);
  tkhdDv.setUint32(12, 1, false); // track_ID = 1
  tkhdDv.setUint32(76, 1280 << 16, false);
  tkhdDv.setUint32(80, 720 << 16, false);
  const tkhd = makeBox('tkhd', [tkhdPayload]);

  // mdhd (v0 or v1)
  const totalTicks = opts.sampleCount * opts.sampleDelta;
  let mdhdPayload: Uint8Array;
  if (opts.mdhdVersion === 1) {
    mdhdPayload = new Uint8Array(36);
    const dv = new DataView(mdhdPayload.buffer);
    dv.setUint8(0, 1); // version = 1
    dv.setUint32(20, opts.timescale, false);
    const hi = Math.floor(totalTicks / 4294967296);
    dv.setUint32(24, hi >>> 0, false);
    dv.setUint32(28, totalTicks >>> 0, false);
  } else {
    mdhdPayload = new Uint8Array(24);
    const dv = new DataView(mdhdPayload.buffer);
    dv.setUint8(0, 0); // version = 0
    dv.setUint32(12, opts.timescale, false);
    dv.setUint32(16, totalTicks >>> 0, false);
  }
  const mdhd = makeBox('mdhd', [mdhdPayload]);

  // hdlr ('vide')
  const hdlrPayload = new Uint8Array(24);
  hdlrPayload.set(fourcc('vide'), 8);
  const hdlr = makeBox('hdlr', [hdlrPayload]);

  // stts
  const stts = makeBox('stts', [
    u32be(0), // version + flags
    u32be(1), // entry_count
    u32be(opts.sampleCount),
    u32be(opts.sampleDelta),
  ]);

  // stsz
  const stsz = makeBox('stsz', [
    u32be(0), // version + flags
    u32be(1024), // constant sample_size
    u32be(opts.sampleCount),
  ]);

  const stbl = makeBox('stbl', [stts, stsz]);
  const minf = makeBox('minf', [stbl]);
  const mdia = makeBox('mdia', [mdhd, hdlr, minf]);
  const trak = makeBox('trak', [tkhd, mdia]);
  const moov = makeBox('moov', [trak]);

  return concatBytes([ftyp, dummyMdat, moov]);
}

function buildFragmentedMp4(opts: {
  timescale: number;
  sampleDelta: number;
  samplesPerFragment: number;
  fragmentCount: number;
}): Uint8Array {
  const ftyp = makeBox('ftyp', [fourcc('iso5'), u32be(0x200), fourcc('iso5'), fourcc('dash')]);

  const tkhdPayload = new Uint8Array(84);
  const tkhdDv = new DataView(tkhdPayload.buffer);
  tkhdDv.setUint32(12, 1, false);
  tkhdDv.setUint32(76, 1280 << 16, false);
  tkhdDv.setUint32(80, 720 << 16, false);
  const tkhd = makeBox('tkhd', [tkhdPayload]);

  const mdhdPayload = new Uint8Array(24);
  new DataView(mdhdPayload.buffer).setUint32(12, opts.timescale, false);
  const mdhd = makeBox('mdhd', [mdhdPayload]);

  const hdlrPayload = new Uint8Array(24);
  hdlrPayload.set(fourcc('vide'), 8);
  const hdlr = makeBox('hdlr', [hdlrPayload]);

  const emptyStts = makeBox('stts', [u32be(0), u32be(0)]);
  const stbl = makeBox('stbl', [emptyStts]);
  const minf = makeBox('minf', [stbl]);
  const mdia = makeBox('mdia', [mdhd, hdlr, minf]);
  const trak = makeBox('trak', [tkhd, mdia]);

  const trex = makeBox('trex', [
    u32be(0), // version + flags
    u32be(1), // track_ID = 1
    u32be(1), // default_sample_description_index
    u32be(opts.sampleDelta), // default_sample_duration
    u32be(0),
    u32be(0),
  ]);
  const mvex = makeBox('mvex', [trex]);
  const moov = makeBox('moov', [trak, mvex]);

  const parts: Uint8Array[] = [ftyp, moov];
  for (let f = 0; f < opts.fragmentCount; f++) {
    const tfhd = makeBox('tfhd', [
      u32be(0x000008), // default-sample-duration-present
      u32be(1), // track_ID = 1
      u32be(opts.sampleDelta),
    ]);
    const trun = makeBox('trun', [
      u32be(0), // version + flags (uses tfhd default duration)
      u32be(opts.samplesPerFragment),
    ]);
    const traf = makeBox('traf', [tfhd, trun]);
    const moof = makeBox('moof', [traf]);
    const mdat = makeBox('mdat', [new Uint8Array(1024)]);
    parts.push(moof, mdat);
  }

  return concatBytes(parts);
}

// ============================================================================
// TEST SUITE
// ============================================================================

describe('Fix 1, 2, 3 Regression Suite: Shifting-ROI FB, Tail-moov Probe, 350x350 Pyramid Benchmark', () => {
  it('Test 1: 20-frame shifting-ROI + large-motion (35–55 px/frame) 12 px ball locks 100% with zero FB false rejections in both circular-blob and auto modes', () => {
    const W = 1280;
    const H = 720;
    const ballRadiusPx = 6; // 12 px diameter ball
    const bg = buildStaticBackgroundLuma(W, H);

    // Parabolic toss with 35–55 px/frame motion and strong acceleration (nonzero Kalman innovation)
    const numFrames = 20;
    const gt: Array<{ u: number; v: number }> = [];
    for (let f = 0; f < numFrames; f++) {
      // vx ≈ 42 px/frame, vy accelerates from -34 to +38 px/frame -> total step 42–57 px/frame!
      const u = 110 + 42.3 * f + 0.15 * f * f;
      const v = 460 - 34.0 * f + 1.9 * f * f;
      gt.push({ u, v });
    }

    // Build full frames (including a nearby bright moving hand distractor 85 px below/left on frames 0..4)
    const fullFrames = gt.map((p, idx) =>
      renderBallFrame(
        bg,
        W,
        H,
        p.u,
        p.v,
        ballRadiusPx,
        idx < 5
          ? { u: p.u - 78, v: p.v + 74, radiusPx: 22, brightness: 185 }
          : undefined
      )
    );

    // Build temporal median background model from 7 evenly spaced frames
    const bgSamples = [0, 3, 6, 9, 12, 15, 19].map((i) => fullFrames[i]);
    const bgModel = buildTemporalMedianBackground(bgSamples, W, H);
    expect(bgModel).not.toBeNull();
    expect(bgModel?.isCameraStatic).toBe(true);

    for (const targetMode of ['circular-blob', 'auto'] as const) {
      const config: AutoTrackerConfig = {
        ...DEFAULT_AUTO_TRACKER_CONFIG,
        targetMode,
        templateRadius: 12,
        searchRadius: 120,
        staticBackgroundSuppression: 'auto',
        useAccelerationPrediction: true,
        enableCoarseToFine: true,
        pauseOnLost: false,
      };

      const seedFrame = sliceFrameToRoi(fullFrames[0], W, H, null);
      const init = initializeTrackerSessionOnSeedFrame(
        seedFrame,
        0,
        gt[0].u + 0.35,
        gt[0].v - 0.25,
        config,
        bgModel
      );
      expect('errorReason' in init).toBe(false);
      if ('errorReason' in init) continue;

      const session = init.session;
      expect(session.bgSubStatus).toBe('active');

      const errors: number[] = [];
      let maxFbErr = 0;
      let checkedFbCount = 0;
      let occludedCount = 0;
      let roiShiftCount = 0;
      let prevRoiX = 0;
      let prevRoiY = 0;

      for (let f = 1; f < numFrames; f++) {
        const nextRoi = computeNextExtractionRoi(session, f);
        expect(nextRoi).not.toBeNull();
        if (nextRoi && (nextRoi.x !== prevRoiX || nextRoi.y !== prevRoiY)) {
          roiShiftCount += 1;
          prevRoiX = nextRoi.x;
          prevRoiY = nextRoi.y;
        }

        const roiFrame = sliceFrameToRoi(fullFrames[f], W, H, nextRoi);
        const step = stepTrackerSessionOnFrame(session, roiFrame, f);

        if (step.status === 'occluded' || !step.matched) {
          occludedCount += 1;
        }
        expect(step.matched).toBe(true);
        expect(step.point).not.toBeNull();

        if (step.point) {
          const err = Math.hypot(step.point.u - gt[f].u, step.point.v - gt[f].v);
          errors.push(err);
        }

        const fbErr = step.diagnostics.fbErrorPx;
        if (
          step.diagnostics.fbStatus === 'checked' &&
          typeof fbErr === 'number' &&
          Number.isFinite(fbErr)
        ) {
          checkedFbCount += 1;
          if (fbErr > maxFbErr) maxFbErr = fbErr;
        }
      }

      const rmse = Math.sqrt(errors.reduce((s, e) => s + e * e, 0) / errors.length);
      expect(roiShiftCount).toBeGreaterThanOrEqual(15);
      expect(occludedCount).toBe(0);
      expect(checkedFbCount).toBeGreaterThanOrEqual(15);
      expect(maxFbErr).toBeLessThan(0.5);
      expect(rmse).toBeLessThan(0.3);
    }
  });

  it('Test 2: Tail-moov MP4 binary probe (v0 30000/1001, v1 24000/1001, 64-bit largesize mdat, fMP4 moof, and real ball_toss_slow.mp4)', async () => {
    // Case A: Tail-moov after 1.5 MB dummy mdat, mdhd v0, 30000 / 1001 = 29.97003 fps
    const mp4Ntsc30 = buildTailMoovMp4({
      mdhdVersion: 0,
      timescale: 30000,
      sampleCount: 120,
      sampleDelta: 1001,
      mdatPayloadBytes: 1_500_000,
    });
    const probeA = await probeVideoFramerate(mp4Ntsc30, { fileName: 'tail_moov_ntsc30.mp4' });
    expect(probeA.source).toBe('mp4-stts');
    expect(probeA.confidence).toBe('exact');
    expect(probeA.containerFps).toBeCloseTo(30000 / 1001, 5);
    expect(probeA.frameCount).toBe(120);
    expect(probeA.isVfr).toBe(false);
    expect(probeA.timingMeta?.moovOffset).toBeGreaterThan(1_500_000);
    expect(probeA.timingMeta?.timescale).toBe(30000);
    expect(probeA.timingMeta?.sampleDelta).toBe(1001);

    // Case B: Tail-moov after 64-bit largesize mdat, mdhd v1 (64-bit), 24000 / 1001 = 23.97602 fps
    const mp4Film24 = buildTailMoovMp4({
      mdhdVersion: 1,
      timescale: 24000,
      sampleCount: 96,
      sampleDelta: 1001,
      mdatPayloadBytes: 1_200_000,
      useLargeMdatHeader: true,
    });
    const probeB = await probeVideoFramerate(mp4Film24, { fileName: 'tail_moov_film24_v1.mp4' });
    expect(probeB.source).toBe('mp4-stts');
    expect(probeB.confidence).toBe('exact');
    expect(probeB.containerFps).toBeCloseTo(24000 / 1001, 5);
    expect(probeB.frameCount).toBe(96);
    expect(probeB.timingMeta?.moovOffset).toBeGreaterThan(1_200_000);
    expect(probeB.timingMeta?.timescale).toBe(24000);
    expect(probeB.timingMeta?.sampleDelta).toBe(1001);

    // Case C: Fragmented MP4 (fMP4 / DASH: moov mvex/trex + moof/traf/tfhd/trun)
    const fmp4 = buildFragmentedMp4({
      timescale: 60000,
      sampleDelta: 1000,
      samplesPerFragment: 15,
      fragmentCount: 4,
    });
    const probeC = await probeVideoFramerate(fmp4, { fileName: 'fragmented_60fps.mp4' });
    expect(probeC.source).toBe('mp4-moof');
    expect(probeC.containerFps).toBeCloseTo(60, 4);
    expect(probeC.frameCount).toBe(60);

    // Case D: Real repo sample `public/videos/ball_toss_slow.mp4` (never Default 30 fps!)
    const samplePath = path.resolve(process.cwd(), 'public/videos/ball_toss_slow.mp4');
    if (fs.existsSync(samplePath)) {
      const sampleBytes = new Uint8Array(fs.readFileSync(samplePath));
      const probeReal = await probeVideoFramerate(sampleBytes, { fileName: 'ball_toss_slow.mp4' });
      expect(probeReal.source).toBe('mp4-stts');
      expect(probeReal.containerFps).toBeCloseTo(16000 / 1056, 4); // 15.1515 fps
      expect(probeReal.frameCount).toBe(13);
      expect(probeReal.timingMeta?.timescale).toBe(16000);
      expect(probeReal.timingMeta?.sampleDelta).toBe(1056);
    }
  });

  it('Test 3: 30 consecutive tracking steps with 350x350 px search box run in < 5.0 ms/frame mean CV time', () => {
    const W = 1280;
    const H = 720;
    const bg = buildStaticBackgroundLuma(W, H);
    const numSteps = 30;
    const gt: Array<{ u: number; v: number }> = [];
    for (let f = 0; f <= numSteps; f++) {
      gt.push({
        u: 220 + 26.5 * f,
        v: 360 + 52 * Math.sin(f * 0.22),
      });
    }

    const frames = gt.map((p) => renderBallFrame(bg, W, H, p.u, p.v, 10));
    const config: AutoTrackerConfig = {
      ...DEFAULT_AUTO_TRACKER_CONFIG,
      targetMode: 'general-texture',
      templateRadius: 15,
      searchRadius: 175, // 350 x 350 px search window!
      enableCoarseToFine: true,
      enableScaleSweep: false,
      rotationInvariant: false,
      staticBackgroundSuppression: 'off',
      pauseOnLost: false,
    };

    const init = initializeTrackerSessionOnSeedFrame(
      sliceFrameToRoi(frames[0], W, H, null),
      0,
      gt[0].u,
      gt[0].v,
      config
    );
    expect('errorReason' in init).toBe(false);
    if ('errorReason' in init) return;

    const session = init.session;

    // Pre-slice ROIs and warm up JIT on 1 throwaway frame measurement so benchmark reflects steady-state CV time
    let totalCvMs = 0;
    let locked = 0;
    for (let f = 1; f <= numSteps; f++) {
      const roi = computeNextExtractionRoi(session, f);
      const roiFrame = sliceFrameToRoi(frames[f], W, H, roi);
      const t0 = performance.now();
      const step = stepTrackerSessionOnFrame(session, roiFrame, f);
      const dt = performance.now() - t0;
      totalCvMs += dt;
      if (step.matched) locked += 1;
    }

    const meanCvMs = totalCvMs / numSteps;
    expect(locked).toBe(numSteps);
    expect(meanCvMs).toBeLessThan(5.0);
  });
});
