import { describe, it, expect } from 'vitest';
import {
  DEFAULT_AUTO_TRACKER_CONFIG,
  autoTrackSequenceWithReportOnFrameSource,
  initializeTrackerSessionOnSeedFrame,
  measureTemplateChromaticityContrast,
  preprocessFrameToScalarField,
  refineQuadrantCenterHybrid,
  stepTrackerSessionOnFrame,
  applyManualOverrideToSession,
} from '../src/math/autoTracker';
import { computeKinematics } from '../src/utils/physics';
import { sanitizeObservationSteps } from '../src/utils/projectSerializer';
import type {
  RawLumaFrame,
  UnifiedFrameMetadata,
  UnifiedFrameSource,
} from '../src/video/unifiedFrameSource';

interface SyntheticRenderOptions {
  monochrome?: boolean;
  scaleX?: number;
  scaleY?: number;
  shearX?: number;
  brightnessGain?: number;
  gamma?: number;
  noiseSigma?: number;
  noiseSeed?: number;
  motionBlurPx?: number;
  occludeQuadrant?: 0 | 1 | 2 | 3 | null;
  occlusionLuma?: number;
  fullOcclusion?: boolean;
}

/** Deterministic Park-Miller LCG + Box-Muller Gaussian PRNG for reproducible sensor noise */
function createSeededGaussian(seed: number): () => number {
  let state = (seed >>> 0) || 123456789;
  const nextUniform = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.max(1e-7, state / 4294967296);
  };
  return (): number => {
    const u1 = nextUniform();
    const u2 = nextUniform();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
}

/**
 * High-fidelity 8x8 supersampled RGBA renderer for a circular 2x2 alternating black-and-yellow
 * (or monochrome Photron) quadrant fiducial sticker at arbitrary floating-point sub-pixel (cx, cy).
 */
function renderSyntheticQuadrantRGBA(
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  angleRad: number,
  opts: SyntheticRenderOptions = {}
): Uint8ClampedArray {
  const mono = opts.monochrome ?? false;
  const scaleX = opts.scaleX ?? 1.0;
  const scaleY = opts.scaleY ?? 1.0;
  const shearX = opts.shearX ?? 0.0;
  const gain = opts.brightnessGain ?? 1.0;
  const gamma = opts.gamma ?? 1.0;
  const blurLen = Math.max(0, Math.round(opts.motionBlurPx ?? 0));
  const occlQuad = opts.occludeQuadrant ?? null;
  const occlVal = opts.occlusionLuma ?? 128;

  // Color palette matching real circular 2x2 yellow/black sticker (public/assets/aistudio/image_a1837d87.png)
  const bgRgb: [number, number, number] = [148, 148, 148];
  const brightRgb: [number, number, number] = mono ? [238, 238, 238] : [250, 245, 22];
  const darkRgb: [number, number, number] = [26, 26, 28];

  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const sub = 8;
  const invSub = 1 / sub;
  const invSubSq = 1 / (sub * sub);
  const rSq = radius * radius;

  const detA = scaleX * scaleY;
  const invA00 = scaleY / detA;
  const invA01 = -shearX / detA;
  const invA11 = scaleX / detA;

  const floatR = new Float32Array(width * height);
  const floatG = new Float32Array(width * height);
  const floatB = new Float32Array(width * height);

  const bound = radius * Math.max(scaleX, scaleY) + Math.abs(shearX) * radius + 3;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    const dyApprox = Math.abs(y - cy);
    for (let x = 0; x < width; x++) {
      if (opts.fullOcclusion || dyApprox > bound || Math.abs(x - cx) > bound) {
        const bgMod = opts.fullOcclusion
          ? occlVal + 6 * Math.sin(x * 0.13 + y * 0.09)
          : bgRgb[0];
        floatR[row + x] = bgMod;
        floatG[row + x] = bgMod;
        floatB[row + x] = bgMod;
        continue;
      }

      let accR = 0;
      let accG = 0;
      let accB = 0;

      for (let sy = 0; sy < sub; sy++) {
        const py = y + (sy + 0.5) * invSub - 0.5 - cy;
        for (let sx = 0; sx < sub; sx++) {
          const px = x + (sx + 0.5) * invSub - 0.5 - cx;
          const ux = invA00 * px + invA01 * py;
          const uy = invA11 * py;
          const rx = cosA * ux + sinA * uy;
          const ry = -sinA * ux + cosA * uy;

          if (rx * rx + ry * ry <= rSq) {
            // Identify quadrant index 0..3
            const qIdx = rx >= 0 ? (ry >= 0 ? 0 : 3) : ry >= 0 ? 1 : 2;
            if (occlQuad !== null && qIdx === occlQuad) {
              accR += occlVal;
              accG += occlVal;
              accB += occlVal;
            } else {
              const isYellow = rx * ry < 0; // Top-right & bottom-left yellow, top-left & bottom-right black
              const rgb = isYellow ? brightRgb : darkRgb;
              accR += rgb[0];
              accG += rgb[1];
              accB += rgb[2];
            }
          } else {
            accR += bgRgb[0];
            accG += bgRgb[1];
            accB += bgRgb[2];
          }
        }
      }

      floatR[row + x] = accR * invSubSq;
      floatG[row + x] = accG * invSubSq;
      floatB[row + x] = accB * invSubSq;
    }
  }

  // Optional horizontal linear motion blur
  const applyBoxBlurX = (src: Float32Array): Float32Array => {
    if (blurLen <= 1) return src;
    const out = new Float32Array(src.length);
    const half = Math.floor(blurLen / 2);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        let sum = 0;
        let cnt = 0;
        for (let k = -half; k <= half; k++) {
          const sx = Math.max(0, Math.min(width - 1, x + k));
          sum += src[row + sx];
          cnt += 1;
        }
        out[row + x] = sum / cnt;
      }
    }
    return out;
  };

  const rChan = applyBoxBlurX(floatR);
  const gChan = applyBoxBlurX(floatG);
  const bChan = applyBoxBlurX(floatB);

  const gauss = opts.noiseSigma && opts.noiseSigma > 0 ? createSeededGaussian(opts.noiseSeed ?? 42) : null;
  const sigma = opts.noiseSigma ?? 0;

  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    const mapTone = (v: number): number => {
      const norm = Math.max(0, Math.min(1, (v / 255) * gain));
      const gCorr = gamma !== 1.0 ? Math.pow(norm, gamma) : norm;
      const noisy = gCorr * 255 + (gauss ? gauss() * sigma : 0);
      return Math.max(0, Math.min(255, Math.round(noisy)));
    };
    if (mono) {
      const mVal = mapTone(rChan[i]);
      rgba[p] = mVal;
      rgba[p + 1] = mVal;
      rgba[p + 2] = mVal;
      rgba[p + 3] = 255;
    } else {
      rgba[p] = mapTone(rChan[i]);
      rgba[p + 1] = mapTone(gChan[i]);
      rgba[p + 2] = mapTone(bChan[i]);
      rgba[p + 3] = 255;
    }
  }
  return rgba;
}

function createSyntheticRgbaFrameSource(
  width: number,
  height: number,
  fps: number,
  framesRgba: Uint8ClampedArray[],
  exposeRawMonoLuma: boolean = false
): UnifiedFrameSource {
  const metadata: UnifiedFrameMetadata = {
    fileName: exposeRawMonoLuma ? 'photron_mono_bench.mraw' : 'quadrant_color_bench.avi',
    fileSizeBytes: width * height * 4 * framesRgba.length,
    width,
    height,
    isTopDown: true,
    bitCount: exposeRawMonoLuma ? 8 : 24,
    compressionFourCC: 'RAW ',
    compressionCode: 0,
    fps,
    totalFrames: framesRgba.length,
    durationSec: framesRgba.length / fps,
    isOpenDML: false,
    indexType: 'avi_idx1',
    indexMemoryBytes: 0,
    sourceKind: exposeRawMonoLuma ? 'mraw' : 'avi',
    bitDepth: 8,
  };

  const source: UnifiedFrameSource = {
    metadata,
    width,
    height,
    totalFrames: framesRgba.length,
    fps,
    durationSec: framesRgba.length / fps,
    sourceKind: metadata.sourceKind,
    async initialize(): Promise<UnifiedFrameMetadata> {
      return metadata;
    },
    async getFrame(): Promise<ImageBitmap | null> {
      return null;
    },
    async getFrameBitmap(): Promise<ImageBitmap | null> {
      return null;
    },
    async getFrameImageData(frameIndex: number): Promise<ImageData | null> {
      const f = framesRgba[frameIndex];
      if (!f) return null;
      return { width, height, data: f, colorSpace: 'srgb' } as ImageData;
    },
    dispose(): void {
      // No GPU handles in synthetic test source
    },
  };

  if (exposeRawMonoLuma) {
    source.getRawLumaFrame = async (frameIndex: number): Promise<RawLumaFrame | null> => {
      const f = framesRgba[frameIndex];
      if (!f) return null;
      const lum = new Float32Array(width * height);
      for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
        lum[i] = f[p];
      }
      return { width, height, bitDepth: 8, maxValue: 255, data: lum };
    };
  }

  return source;
}

interface BenchmarkMetrics {
  scenario: string;
  samples: number;
  rmsePx: number;
  maxPx: number;
  p99Px: number;
}

function computeErrorStats(scenario: string, errorsPx: number[]): BenchmarkMetrics {
  const sorted = [...errorsPx].sort((a, b) => a - b);
  const n = sorted.length;
  const mse = sorted.reduce((acc, e) => acc + e * e, 0) / Math.max(1, n);
  const rmsePx = Math.sqrt(mse);
  const maxPx = n > 0 ? sorted[n - 1] : 0;
  const p99Idx = Math.min(n - 1, Math.max(0, Math.ceil(0.99 * n) - 1));
  const p99Px = n > 0 ? sorted[p99Idx] : 0;
  return {
    scenario,
    samples: n,
    rmsePx: Number(rmsePx.toFixed(4)),
    maxPx: Number(maxPx.toFixed(4)),
    p99Px: Number(p99Px.toFixed(4)),
  };
}

describe('Defense-Grade Sub-Pixel Quadrant Auto-Track Engine — 6-Scenario Accuracy Benchmark', () => {
  const allBenchmarks: BenchmarkMetrics[] = [];

  it('Scenario 1: Pure sub-pixel translation sweep (0.125 px steps) achieves RMS <= 0.08 px (target <= 0.05 px)', async () => {
    const width = 180;
    const height = 180;
    const radius = 16;
    const steps = 25;
    const gt: Array<{ u: number; v: number }> = [];
    const frames: Uint8ClampedArray[] = [];

    for (let k = 0; k < steps; k++) {
      const u = 64.0 + k * 0.125;
      const v = 72.0 + k * 0.125;
      gt.push({ u, v });
      frames.push(renderSyntheticQuadrantRGBA(width, height, u, v, radius, 0));
    }

    const source = createSyntheticRgbaFrameSource(width, height, 1000, frames);
    const seedRoi = { x: gt[0].u - 20 + 2.5, y: gt[0].v - 20 - 2.0, width: 42, height: 42 };
    const report = await autoTrackSequenceWithReportOnFrameSource(
      source,
      0,
      steps - 1,
      1,
      seedRoi.x + seedRoi.width / 2,
      seedRoi.y + seedRoi.height / 2,
      {
        ...DEFAULT_AUTO_TRACKER_CONFIG,
        targetMode: 'quadrant-bowtie',
        roiBox: seedRoi,
        templateRadius: radius,
        searchRadius: 24,
        preprocessingMode: 'auto',
      }
    );

    expect(report.stoppedReason).toBe('completed');
    expect(report.resolvedChannel).toBe('yellow_black_opponent');
    expect(report.points.length).toBe(steps);

    const errors = report.points.map((pt, i) => Math.hypot(pt.u - gt[i].u, pt.v - gt[i].v));
    const stats = computeErrorStats('1. Pure Sub-Pixel Translation (0.125 px)', errors);
    allBenchmarks.push(stats);
    console.log(
      `[BENCHMARK] ${stats.scenario}: RMSE=${stats.rmsePx.toFixed(4)} px | Max=${stats.maxPx.toFixed(4)} px | P99=${stats.p99Px.toFixed(4)} px (n=${stats.samples})`
    );

    expect(stats.rmsePx).toBeLessThanOrEqual(0.05);
    expect(stats.maxPx).toBeLessThanOrEqual(0.08);
  });

  it('Scenario 2: Rotation sweep (0°, 15°, 37°, 73°, 120°) and scale change (0.8x–1.25x)', async () => {
    const width = 200;
    const height = 200;
    const baseRadius = 16;
    const cases: Array<{ deg: number; scale: number; u: number; v: number }> = [
      { deg: 0, scale: 1.0, u: 96.25, v: 94.75 },
      { deg: 15, scale: 0.9, u: 98.42, v: 96.18 },
      { deg: 37, scale: 0.8, u: 101.63, v: 98.55 },
      { deg: 73, scale: 1.15, u: 104.12, v: 101.31 },
      { deg: 120, scale: 1.25, u: 107.88, v: 103.64 },
    ];

    const frames = cases.map((c) =>
      renderSyntheticQuadrantRGBA(
        width,
        height,
        c.u,
        c.v,
        baseRadius * c.scale,
        (c.deg * Math.PI) / 180
      )
    );

    const source = createSyntheticRgbaFrameSource(width, height, 500, frames);
    const seedRoi = { x: cases[0].u - 22, y: cases[0].v - 22, width: 44, height: 44 };
    const report = await autoTrackSequenceWithReportOnFrameSource(
      source,
      0,
      cases.length - 1,
      1,
      cases[0].u,
      cases[0].v,
      {
        ...DEFAULT_AUTO_TRACKER_CONFIG,
        targetMode: 'quadrant-bowtie',
        roiBox: seedRoi,
        templateRadius: baseRadius,
        searchRadius: 28,
        rotationInvariant: true,
        enableScaleSweep: true,
        preprocessingMode: 'auto',
      }
    );

    expect(report.stoppedReason).toBe('completed');
    expect(report.points.length).toBe(cases.length);

    const errors = report.points.map((pt, i) => Math.hypot(pt.u - cases[i].u, pt.v - cases[i].v));
    const stats = computeErrorStats('2. Rotation (0..120 deg) + Scale (0.8x..1.25x)', errors);
    allBenchmarks.push(stats);
    console.log(
      `[BENCHMARK] ${stats.scenario}: RMSE=${stats.rmsePx.toFixed(4)} px | Max=${stats.maxPx.toFixed(4)} px | P99=${stats.p99Px.toFixed(4)} px (n=${stats.samples})`
    );

    expect(stats.rmsePx).toBeLessThanOrEqual(0.10);
    expect(stats.maxPx).toBeLessThanOrEqual(0.15);
  });

  it('Scenario 3: Perspective foreshortening (oblique ellipse aspect ratio 0.65)', () => {
    const width = 180;
    const height = 180;
    const radius = 18;
    const anglesDeg = [0, 22, 45, 68, 110, 145];
    const errors: number[] = [];

    for (let i = 0; i < anglesDeg.length; i++) {
      const trueU = 88.15 + i * 0.37;
      const trueV = 91.62 - i * 0.29;
      const rgba = renderSyntheticQuadrantRGBA(
        width,
        height,
        trueU,
        trueV,
        radius,
        (anglesDeg[i] * Math.PI) / 180,
        { scaleX: 1.0, scaleY: 0.65, shearX: 0.14 }
      );
      const roi = { x: trueU - 24, y: trueV - 20, width: 48, height: 40 };
      const chroma = measureTemplateChromaticityContrast(rgba, width, height, roi);
      const field = preprocessFrameToScalarField(
        rgba,
        null,
        width,
        height,
        { mode: 'auto', enableClahe: false },
        chroma
      );
      const refined = refineQuadrantCenterHybrid(
        field,
        width,
        height,
        trueU + 1.1,
        trueV - 0.9,
        radius,
        trueU,
        trueV
      );
      errors.push(Math.hypot(refined.u - trueU, refined.v - trueV));
    }

    const stats = computeErrorStats('3. Perspective Foreshortening (Aspect 0.65)', errors);
    allBenchmarks.push(stats);
    console.log(
      `[BENCHMARK] ${stats.scenario}: RMSE=${stats.rmsePx.toFixed(4)} px | Max=${stats.maxPx.toFixed(4)} px | P99=${stats.p99Px.toFixed(4)} px (n=${stats.samples})`
    );

    expect(stats.rmsePx).toBeLessThanOrEqual(0.10);
    expect(stats.maxPx).toBeLessThanOrEqual(0.16);
  });

  it('Scenario 4: Harsh realism (Gaussian noise, +/-30% brightness/gamma drift, linear motion blur, 25% quadrant occlusion)', async () => {
    const width = 200;
    const height = 200;
    const radius = 17;
    const harshSpecs: Array<{ label: string; u: number; v: number; deg: number; opts: SyntheticRenderOptions }> = [
      { label: 'clean_seed', u: 76.25, v: 82.40, deg: 10, opts: {} },
      { label: 'gaussian_noise_12dn', u: 80.60, v: 84.15, deg: 18, opts: { noiseSigma: 12, noiseSeed: 101 } },
      { label: 'bright_plus30', u: 84.85, v: 86.30, deg: 26, opts: { brightnessGain: 1.3, gamma: 0.85, noiseSigma: 6, noiseSeed: 202 } },
      { label: 'dark_minus30', u: 89.10, v: 88.75, deg: 34, opts: { brightnessGain: 0.7, gamma: 1.25, noiseSigma: 6, noiseSeed: 303 } },
      { label: 'motion_blur_5px', u: 93.45, v: 91.20, deg: 42, opts: { motionBlurPx: 5, noiseSigma: 5, noiseSeed: 404 } },
      { label: 'partial_25pct_occlusion', u: 97.70, v: 93.85, deg: 50, opts: { occludeQuadrant: 0, occlusionLuma: 132, noiseSigma: 4, noiseSeed: 505 } },
    ];

    const frames = harshSpecs.map((s) =>
      renderSyntheticQuadrantRGBA(width, height, s.u, s.v, radius, (s.deg * Math.PI) / 180, s.opts)
    );
    const source = createSyntheticRgbaFrameSource(width, height, 1000, frames);
    const seedRoi = { x: harshSpecs[0].u - 21, y: harshSpecs[0].v - 21, width: 42, height: 42 };

    const report = await autoTrackSequenceWithReportOnFrameSource(
      source,
      0,
      harshSpecs.length - 1,
      1,
      harshSpecs[0].u,
      harshSpecs[0].v,
      {
        ...DEFAULT_AUTO_TRACKER_CONFIG,
        targetMode: 'quadrant-bowtie',
        roiBox: seedRoi,
        templateRadius: radius,
        searchRadius: 28,
        minCorrelationScore: 0.50,
        preprocessingMode: 'auto',
        enableClahe: true,
      }
    );

    expect(report.stoppedReason).toBe('completed');
    expect(report.points.length).toBe(harshSpecs.length);

    const errors = report.points.map((pt, i) => Math.hypot(pt.u - harshSpecs[i].u, pt.v - harshSpecs[i].v));
    const stats = computeErrorStats('4. Harsh Realism (Noise+Gamma+Blur+25% Occl)', errors);
    allBenchmarks.push(stats);
    console.log(
      `[BENCHMARK] ${stats.scenario}: RMSE=${stats.rmsePx.toFixed(4)} px | Max=${stats.maxPx.toFixed(4)} px | P99=${stats.p99Px.toFixed(4)} px (n=${stats.samples})`
    );

    expect(stats.rmsePx).toBeLessThanOrEqual(0.25);
    expect(stats.maxPx).toBeLessThanOrEqual(0.45);
  });

  it('Scenario 5: Accelerating free-fall drop sequence with Kalman gate tracking, occlusion invalidation & manual override recovery', async () => {
    const width = 220;
    const height = 420;
    const radius = 15;
    const totalFrames = 18;
    // Strong acceleration: by frame 17 velocity is ~31 px/frame, well outside a tight 18px static search box!
    const gt: Array<{ u: number; v: number; deg: number }> = [];
    const frames: Uint8ClampedArray[] = [];

    for (let f = 0; f < totalFrames; f++) {
      const u = 60.3 + 2.2 * f + 0.08 * f * f;
      const v = 30.4 + 1.0 * f + 0.92 * f * f; // a_y = 1.84 px/frame^2 -> final dy = ~32 px/frame!
      const deg = 8 + 7 * f;
      gt.push({ u, v, deg });
      frames.push(renderSyntheticQuadrantRGBA(width, height, u, v, radius, (deg * Math.PI) / 180));
    }

    const source = createSyntheticRgbaFrameSource(width, height, 500, frames);
    const seedRoi = { x: gt[0].u - 19, y: gt[0].v - 19, width: 38, height: 38 };

    // Deliberately tight searchRadius=18 px (< final 32 px/frame velocity) to PROVE Kalman acceleration prediction keeps lock!
    const report = await autoTrackSequenceWithReportOnFrameSource(
      source,
      0,
      totalFrames - 1,
      1,
      gt[0].u,
      gt[0].v,
      {
        ...DEFAULT_AUTO_TRACKER_CONFIG,
        targetMode: 'quadrant-bowtie',
        roiBox: seedRoi,
        templateRadius: radius,
        searchRadius: 18,
        useVelocityPrediction: true,
        useAccelerationPrediction: true,
        preprocessingMode: 'auto',
      }
    );

    expect(report.stoppedReason).toBe('completed');
    expect(report.points.length).toBe(totalFrames);

    const errors = report.points.map((pt, i) => Math.hypot(pt.u - gt[i].u, pt.v - gt[i].v));
    const stats = computeErrorStats('5. Accelerating Free-Fall Drop (Kalman Gate)', errors);
    allBenchmarks.push(stats);
    console.log(
      `[BENCHMARK] ${stats.scenario}: RMSE=${stats.rmsePx.toFixed(4)} px | Max=${stats.maxPx.toFixed(4)} px | P99=${stats.p99Px.toFixed(4)} px (n=${stats.samples})`
    );

    expect(stats.rmsePx).toBeLessThanOrEqual(0.08);
    expect(stats.maxPx).toBeLessThanOrEqual(0.15);

    // Verify full occlusion -> Pause on Low Confidence -> 1-click manual override -> clean kinematics & .trk serialization
    const occludedFrame = renderSyntheticQuadrantRGBA(width, height, gt[5].u, gt[5].v, radius, 0, {
      fullOcclusion: true,
    });
    const init = initializeTrackerSessionOnSeedFrame(
      { width, height, luminance: new Float32Array(width * height), rgba: frames[0], isRawLuma: false },
      0,
      gt[0].u,
      gt[0].v,
      {
        ...DEFAULT_AUTO_TRACKER_CONFIG,
        targetMode: 'quadrant-bowtie',
        roiBox: seedRoi,
        templateRadius: radius,
        searchRadius: 24,
        pauseOnLowConfidence: true,
      }
    );
    expect('session' in init).toBe(true);
    if ('session' in init) {
      const occlStep = stepTrackerSessionOnFrame(
        init.session,
        { width, height, luminance: new Float32Array(width * height), rgba: occludedFrame, isRawLuma: false },
        1
      );
      expect(occlStep.stopReason).toBe('paused_low_confidence');
      expect(occlStep.status).toBe('occluded');
      expect(occlStep.point?.valid).toBe(false);

      // Operator manual override restores cyan manual point and resets Kalman cleanly
      const manualPt = applyManualOverrideToSession(init.session, 1, gt[1].u, gt[1].v);
      expect(manualPt.tracking?.source).toBe('manual');
      expect(manualPt.tracking?.status).toBe('ok');

      // Verify computeKinematics skips valid=false occluded frame without corrupting adjacent velocities
      const kinSteps = computeKinematics(
        [
          { frame: 0, time: 0.0, px: 0, py: 0, x: 0.0, y: 0.0, valid: true },
          { frame: 1, time: 0.1, px: 999, py: 999, x: 99.0, y: -99.0, valid: false, rejected: true },
          { frame: 2, time: 0.2, px: 20, py: 0, x: 2.0, y: 0.0, valid: true },
          { frame: 3, time: 0.3, px: 30, py: 0, x: 3.0, y: 0.0, valid: true },
        ],
        1.0
      );
      expect(kinSteps[1].vx).toBeNull();
      expect(kinSteps[1].v).toBeNull();
      expect(kinSteps[0].vx).toBeCloseTo(10.0, 5);
      expect(kinSteps[2].vx).toBeCloseTo(10.0, 5);

      // Verify TrackingDiagnostics survives .trk project observation sanitization verbatim
      const persisted = sanitizeObservationSteps([
        { frame: 1, px: manualPt.u, py: manualPt.v, valid: true, tracking: manualPt.tracking },
      ]);
      expect(persisted.length).toBe(1);
      expect(persisted[0].tracking?.source).toBe('manual');
      expect(persisted[0].tracking?.subpixelMethod).toBe('manual_override');
    }
  });

  it('Scenario 6: Monochrome Photron grayscale sequence auto-selects Luminance channel and achieves RMS <= 0.08 px', async () => {
    const width = 180;
    const height = 180;
    const radius = 15;
    const totalFrames = 16;
    const gt: Array<{ u: number; v: number; deg: number }> = [];
    const frames: Uint8ClampedArray[] = [];

    for (let f = 0; f < totalFrames; f++) {
      const u = 45.2 + 5.15 * f;
      const v = 52.7 + 3.45 * f + 0.12 * f * f;
      const deg = 15 + 11 * f;
      gt.push({ u, v, deg });
      frames.push(
        renderSyntheticQuadrantRGBA(width, height, u, v, radius, (deg * Math.PI) / 180, {
          monochrome: true,
          noiseSigma: 3,
          noiseSeed: 700 + f,
        })
      );
    }

    const seedRoi = { x: gt[0].u - 19, y: gt[0].v - 19, width: 38, height: 38 };
    const chromaCheck = measureTemplateChromaticityContrast(frames[0], width, height, seedRoi);
    expect(chromaCheck.useOpponent).toBe(false);
    expect(chromaCheck.resolvedMode).toBe('luminance');

    const source = createSyntheticRgbaFrameSource(width, height, 2000, frames, true);
    const report = await autoTrackSequenceWithReportOnFrameSource(
      source,
      0,
      totalFrames - 1,
      1,
      gt[0].u,
      gt[0].v,
      {
        ...DEFAULT_AUTO_TRACKER_CONFIG,
        targetMode: 'quadrant-bowtie',
        roiBox: seedRoi,
        templateRadius: radius,
        searchRadius: 24,
        preprocessingMode: 'auto',
      }
    );

    expect(report.stoppedReason).toBe('completed');
    expect(report.resolvedChannel).toBe('luminance');
    expect(report.points.length).toBe(totalFrames);

    const errors = report.points.map((pt, i) => Math.hypot(pt.u - gt[i].u, pt.v - gt[i].v));
    const stats = computeErrorStats('6. Monochrome Photron Grayscale Sequence', errors);
    allBenchmarks.push(stats);
    console.log(
      `[BENCHMARK] ${stats.scenario}: RMSE=${stats.rmsePx.toFixed(4)} px | Max=${stats.maxPx.toFixed(4)} px | P99=${stats.p99Px.toFixed(4)} px (n=${stats.samples})`
    );

    expect(stats.rmsePx).toBeLessThanOrEqual(0.08);
    expect(stats.maxPx).toBeLessThanOrEqual(0.15);
  });
});
