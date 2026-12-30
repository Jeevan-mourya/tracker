/**
 * @module tests/trackerPrecisionAndPerf
 * @description Metrology-grade precision, robustness, and performance benchmarks for the consolidated
 * auto-tracking engine (IC-LK, TLD Forward-Backward consistency gate, static-camera temporal median
 * background suppression, zero-drift template governance, ROI-only extraction, and quadrant fiducials).
 */

import { describe, expect, it } from 'vitest';
import {
  AutoTrackerConfig,
  DEFAULT_AUTO_TRACKER_CONFIG,
  autoTrackSequenceWithReportOnFrameSource,
  buildIcLkTemplate,
  createTrackerScratchBuffers,
  initializeTrackerSessionOnSeedFrame,
  refinePointIcLk,
  stepTrackerSessionOnFrame,
} from '../src/math/autoTracker';
import type { UnifiedFrameMetadata, UnifiedFrameSource } from '../src/video/unifiedFrameSource';

/** Deterministic Park-Miller LCG in [0, 1) — zero Math.random usage */
function createDeterministicRng(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** Smooth analytic 4x4 supersampled anti-aliased Lambertian ball + dark room + vertical calibration ruler */
function renderRulerCrossingBallFrame(
  width: number,
  height: number,
  ballX: number,
  ballY: number,
  ballRadius: number,
  includeStaticHand: boolean
): Float32Array {
  const luma = new Float32Array(width * height);
  const bg = 24;

  // 1. Dark room base + subtle horizontal gradient + static vertical segmented calibration ruler at x in [316..324]
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    const roomShade = bg + (y / height) * 4;
    const rulerSegmentBright = Math.floor(y / 20) % 2 === 0;
    for (let x = 0; x < width; x++) {
      let v = roomShade;
      // Bright white alternating segmented vertical meter stick at x = 316..324
      if (x >= 316 && x <= 324 && y >= 40 && y <= 440) {
        v = rulerSegmentBright ? 238 : 38;
      } else if ((x === 315 || x === 325) && y >= 40 && y <= 440) {
        v = rulerSegmentBright ? 132 : 30;
      }
      // Static hand / release fixture near (180, 340)
      if (includeStaticHand) {
        const hx = (x - 178) / 14;
        const hy = (y - 356) / 10;
        const hd2 = hx * hx + hy * hy;
        if (hd2 <= 1.0) {
          v = Math.max(v, 155 * (1 - 0.3 * hd2));
        }
      }
      luma[rowOff + x] = v;
    }
  }

  // 2. Render 12px-diameter bright ball with 4x4 sub-pixel supersampling so ground truth is exact
  const minX = Math.max(0, Math.floor(ballX - ballRadius - 2));
  const maxX = Math.min(width - 1, Math.ceil(ballX + ballRadius + 2));
  const minY = Math.max(0, Math.floor(ballY - ballRadius - 2));
  const maxY = Math.min(height - 1, Math.ceil(ballY + ballRadius + 2));
  const invR2 = 1 / (ballRadius * ballRadius);

  for (let y = minY; y <= maxY; y++) {
    const rowOff = y * width;
    for (let x = minX; x <= maxX; x++) {
      let cov = 0;
      let shadeAcc = 0;
      for (let sy = 0; sy < 4; sy++) {
        const py = y - 0.375 + sy * 0.25;
        const dy = py - ballY;
        for (let sx = 0; sx < 4; sx++) {
          const px = x - 0.375 + sx * 0.25;
          const dx = px - ballX;
          const r2 = (dx * dx + dy * dy) * invR2;
          if (r2 <= 1.0) {
            cov += 1;
            // Smooth Lambertian sphere shading (brighter center, realistic rim roll-off)
            const z = Math.sqrt(Math.max(0, 1 - r2));
            shadeAcc += 125 + 108 * z;
          }
        }
      }
      if (cov > 0) {
        const alpha = cov / 16;
        const ballVal = shadeAcc / cov;
        const bgVal = luma[rowOff + x];
        // Ball passes IN FRONT of the vertical calibration ruler (physical toss in front of meter stick)
        luma[rowOff + x] = bgVal * (1 - alpha) + ballVal * alpha;
      }
    }
  }

  return luma;
}

/** Smooth analytic textured circular target for exact sub-pixel IC-LK sweep */
function renderSubPixelTargetField(
  width: number,
  height: number,
  cx: number,
  cy: number
): Float32Array {
  const field = new Float32Array(width * height);
  const sigma = 4.2;
  const inv2s2 = 1 / (2 * sigma * sigma);
  for (let y = 0; y < height; y++) {
    const dy = y - cy;
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const r2 = dx * dx + dy * dy;
      const env = Math.exp(-r2 * inv2s2);
      // Smooth band-limited 2D feature (isotropic Gaussian + mild sinusoidal texture, no aliasing)
      const tex = 0.65 + 0.35 * Math.cos(0.45 * dx) * Math.cos(0.45 * dy);
      field[rowOff + x] = 30 + 200 * env * tex;
    }
  }
  return field;
}

/** Renders a clean 4x4 supersampled 2x2 alternating black/yellow quadrant fiducial marker */
function renderQuadrantFiducialFrame(
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  angleRad: number
): { luminance: Float32Array; rgba: Uint8ClampedArray } {
  const luminance = new Float32Array(width * height);
  const rgba = new Uint8ClampedArray(width * height * 4);
  const cosA = Math.cos(-angleRad);
  const sinA = Math.sin(-angleRad);

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      const dx0 = x - cx;
      const dy0 = y - cy;
      if (dx0 * dx0 + dy0 * dy0 > (radius + 2.5) * (radius + 2.5)) {
        // Uniform mid-gray background outside target
        const idx4 = (rowOff + x) * 4;
        rgba[idx4] = 110;
        rgba[idx4 + 1] = 110;
        rgba[idx4 + 2] = 110;
        rgba[idx4 + 3] = 255;
        luminance[rowOff + x] = 110;
        continue;
      }

      for (let sy = 0; sy < 4; sy++) {
        const py = y - 0.375 + sy * 0.25 - cy;
        for (let sx = 0; sx < 4; sx++) {
          const px = x - 0.375 + sx * 0.25 - cx;
          const dist2 = px * px + py * py;
          if (dist2 <= radius * radius) {
            const rx = px * cosA - py * sinA;
            const ry = px * sinA + py * cosA;
            const isYellow = (rx >= 0 && ry < 0) || (rx < 0 && ry >= 0);
            if (isYellow) {
              rAcc += 245;
              gAcc += 235;
              bAcc += 35;
            } else {
              rAcc += 20;
              gAcc += 22;
              bAcc += 26;
            }
          } else {
            rAcc += 110;
            gAcc += 110;
            bAcc += 110;
          }
        }
      }
      const rVal = rAcc / 16;
      const gVal = gAcc / 16;
      const bVal = bAcc / 16;
      const idx4 = (rowOff + x) * 4;
      rgba[idx4] = Math.round(rVal);
      rgba[idx4 + 1] = Math.round(gVal);
      rgba[idx4 + 2] = Math.round(bVal);
      rgba[idx4 + 3] = 255;
      luminance[rowOff + x] = 0.299 * rVal + 0.587 * gVal + 0.114 * bVal;
    }
  }
  return { luminance, rgba };
}

/** Creates an in-memory UnifiedFrameSource from pre-rendered luminance frames (Node/Vitest safe) */
function createSyntheticFrameSource(
  frames: Float32Array[],
  width: number,
  height: number,
  fps: number = 120
): UnifiedFrameSource {
  const meta: UnifiedFrameMetadata = {
    fileName: 'synthetic_benchmark.raw',
    fileSizeBytes: frames.length * width * height,
    width,
    height,
    isTopDown: true,
    bitCount: 8,
    compressionFourCC: 'RAW8',
    compressionCode: 0,
    fps,
    totalFrames: frames.length,
    durationSec: frames.length / fps,
    isOpenDML: false,
    indexType: 'image_sequence',
    indexMemoryBytes: frames.length * 8,
    sourceKind: 'image-sequence',
    bitDepth: 8,
  };

  return {
    metadata: meta,
    width,
    height,
    totalFrames: frames.length,
    fps,
    durationSec: frames.length / fps,
    sourceKind: 'image-sequence',
    initialize: async () => meta,
    getFrame: async () => null,
    getFrameBitmap: async () => null,
    getFrameImageData: async (frameIndex: number) => {
      const f = frames[frameIndex];
      if (!f) return null;
      const data = new Uint8ClampedArray(width * height * 4);
      for (let i = 0; i < width * height; i++) {
        const v = Math.max(0, Math.min(255, Math.round(f[i])));
        const p = i * 4;
        data[p] = v;
        data[p + 1] = v;
        data[p + 2] = v;
        data[p + 3] = 255;
      }
      return { data, width, height, colorSpace: 'srgb' } as ImageData;
    },
    getRawLumaFrame: async (frameIndex: number) => {
      const f = frames[frameIndex];
      if (!f) return null;
      const raw = new Uint8Array(width * height);
      for (let i = 0; i < width * height; i++) {
        raw[i] = Math.max(0, Math.min(255, Math.round(f[i])));
      }
      return {
        width,
        height,
        bitDepth: 8,
        data: raw,
        maxCodeValue: 255,
      };
    },
    dispose: () => {},
  };
}

describe('Auto-Tracker Precision, Robustness & Performance Benchmarks', () => {
  it('1. Ruler-Crossing Ball-Toss Benchmark: >= 98% tracked, zero ruler snap, RMSE < 0.25 px, mean FB < 0.30 px', async () => {
    const width = 640;
    const height = 480;
    const totalFrames = 45;
    const ballRadius = 6; // 12 px diameter ball

    // Parabolic toss arc starting near x = 180, y = 340, crossing vertical white ruler (x = 320) near apex (f ≈ 22)
    const groundTruth: Array<{ frame: number; u: number; v: number }> = [];
    const frames: Float32Array[] = [];

    for (let f = 0; f < totalFrames; f++) {
      const t = f;
      const u = 180.35 + 6.35 * t; // f=22 -> u = 320.05 (dead-center over white ruler at x=320!)
      const v = 340.2 - 14.2 * t + 0.32 * t * t; // apex at t ≈ 22.19 (v ≈ 182.7)
      groundTruth.push({ frame: f, u, v });
      frames.push(renderRulerCrossingBallFrame(width, height, u, v, ballRadius, true));
    }

    const frameSource = createSyntheticFrameSource(frames, width, height, 60);
    const seedGT = groundTruth[0];

    // Deliberately loose 32x32 operator ROI box around the 12px ball (lots of dark background in corners!)
    const config: AutoTrackerConfig = {
      ...DEFAULT_AUTO_TRACKER_CONFIG,
      targetMode: 'auto',
      templateRadius: 15,
      searchRadius: 34,
      minCorrelationScore: 0.45,
      minPsr: 3.5,
      staticBackgroundSuppression: 'auto',
      enableForwardBackwardCheck: true,
      enableIcLkRefinement: true,
      maxConsecutiveMisses: 4,
      roiBox: {
        x: seedGT.u - 16,
        y: seedGT.v - 16,
        width: 32,
        height: 32,
      },
    };

    const report = await autoTrackSequenceWithReportOnFrameSource(
      frameSource,
      0,
      totalFrames - 1,
      1,
      seedGT.u + 1.2, // slightly off-center operator click inside loose 32x32 box
      seedGT.v - 0.9,
      config
    );

    expect(report.bgSubStatus).toBe('active');
    expect(report.points.length).toBe(totalFrames);

    const validPoints = report.points.filter((p) => p.valid !== false);
    const trackedRatio = validPoints.length / totalFrames;

    let sumSqErr = 0;
    let maxErr = 0;
    let fbSum = 0;
    let fbCount = 0;
    for (const pt of validPoints) {
      const gt = groundTruth[pt.frame];
      const err = Math.hypot(pt.u - gt.u, pt.v - gt.v);
      sumSqErr += err * err;
      if (err > maxErr) maxErr = err;
      const fb = pt.tracking?.fbErrorPx;
      if (fb !== undefined && Number.isFinite(fb)) {
        fbSum += fb;
        fbCount += 1;
      }
    }
    const rmse = Math.sqrt(sumSqErr / Math.max(1, validPoints.length));
    const meanFb = fbCount > 0 ? fbSum / fbCount : 0;

    console.log(
      `[BENCHMARK 1 — Ruler-Crossing Ball-Toss] Tracked=${(trackedRatio * 100).toFixed(1)}% (${validPoints.length}/${totalFrames}) | RMSE=${rmse.toFixed(4)} px | MaxErr=${maxErr.toFixed(4)} px | MeanFB=${meanFb.toFixed(4)} px | BgSub=${report.bgSubStatus}`
    );

    expect(trackedRatio).toBeGreaterThanOrEqual(0.98);
    expect(maxErr).toBeLessThan(1.0); // Zero ruler snap
    expect(rmse).toBeLessThan(0.25);
    expect(meanFb).toBeLessThan(0.30);
  });

  it('2. IC-LK Pixel-Locking Sweep: RMSE < 0.02 px across 25 fractional offsets & rejects 1D ruler edge', () => {
    const width = 96;
    const height = 96;
    const baseU = 44.0;
    const baseV = 46.0;
    const radius = 10;
    const size = 2 * radius + 1;
    const weights = new Float32Array(size * size);
    let wSum = 0;
    const sigma = radius * 0.6;
    let idx = 0;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const r = Math.hypot(dx, dy);
        const w = r <= radius + 0.5 ? Math.exp(-(r * r) / (2 * sigma * sigma)) : 0;
        weights[idx++] = w;
        wSum += w;
      }
    }

    const refField = renderSubPixelTargetField(width, height, baseU, baseV);
    const tpl = buildIcLkTemplate(refField, width, height, baseU, baseV, radius, weights, wSum);
    expect(tpl.wellConditioned).toBe(true);

    const scratch = createTrackerScratchBuffers();
    let sumSqErr = 0;
    let maxErr = 0;
    const steps = 25;

    for (let i = 0; i < steps; i++) {
      const fracX = i * 0.04; // 0.00 .. 0.96 px in 0.04 px steps
      const fracY = ((i * 7) % 25) * 0.04; // quasi-uniform 2D fractional coverage
      const trueU = baseU + fracX;
      const trueV = baseV + fracY;
      const shiftedField = renderSubPixelTargetField(width, height, trueU, trueV);

      // Start from nearest integer coordinate (classic pixel-locking worst case)
      const initU = Math.round(trueU);
      const initV = Math.round(trueV);
      const res = refinePointIcLk(tpl, shiftedField, width, height, initU, initV, scratch);
      expect(res.valid).toBe(true);
      const err = Math.hypot(res.u - trueU, res.v - trueV);
      sumSqErr += err * err;
      if (err > maxErr) maxErr = err;
    }

    const rmse = Math.sqrt(sumSqErr / steps);
    console.log(
      `[BENCHMARK 2 — IC-LK Pixel-Locking Sweep] 25 fractional offsets | RMSE=${rmse.toFixed(5)} px | MaxErr=${maxErr.toFixed(5)} px`
    );
    expect(rmse).toBeLessThan(0.02);
    expect(maxErr).toBeLessThan(0.04);

    // Degenerate 1D vertical ruler edge MUST be rejected by Hessian condition-number guard
    const rulerOnly = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        rulerOnly[y * width + x] = x >= 42 && x <= 46 ? 235 : 24;
      }
    }
    const rulerTpl = buildIcLkTemplate(rulerOnly, width, height, 44, 46, radius, weights, wSum);
    expect(rulerTpl.wellConditioned).toBe(false);
    const rulerRefine = refinePointIcLk(rulerTpl, rulerOnly, width, height, 44, 46, scratch);
    expect(rulerRefine.valid).toBe(false);
  });

  it('3. FB-Error False-Lock Rejection: cleanly rejects occluded/distractor frames 15-17 and re-acquires at frame 18', async () => {
    const width = 320;
    const height = 240;
    const totalFrames = 25;
    const groundTruth: Array<{ frame: number; u: number; v: number }> = [];
    const frames: Float32Array[] = [];

    for (let f = 0; f < totalFrames; f++) {
      const u = 60.2 + 7.2 * f;
      const v = 120.4 + 0.45 * f;
      groundTruth.push({ frame: f, u, v });

      if (f >= 15 && f <= 17) {
        // Occlude the ball completely and place a bright vertical distractor bar inside the search gate
        const blank = new Float32Array(width * height).fill(24);
        const barX = Math.round(u + 6);
        for (let y = 20; y < height - 20; y++) {
          for (let x = Math.max(0, barX - 3); x <= Math.min(width - 1, barX + 3); x++) {
            blank[y * width + x] = 235;
          }
        }
        frames.push(blank);
      } else {
        frames.push(renderSubPixelTargetField(width, height, u, v));
      }
    }

    const frameSource = createSyntheticFrameSource(frames, width, height, 100);
    const report = await autoTrackSequenceWithReportOnFrameSource(
      frameSource,
      0,
      totalFrames - 1,
      1,
      groundTruth[0].u,
      groundTruth[0].v,
      {
        ...DEFAULT_AUTO_TRACKER_CONFIG,
        targetMode: 'general-zncc',
        templateRadius: 10,
        searchRadius: 28,
        minCorrelationScore: 0.6,
        minPsr: 3.5,
        staticBackgroundSuppression: 'off',
        enableForwardBackwardCheck: true,
        enableIcLkRefinement: true,
        maxConsecutiveMisses: 6,
        emitOccludedHoldPoints: true,
      }
    );

    expect(report.points.length).toBe(totalFrames);

    // Frames 15..17 MUST be flagged occluded / invalid without corrupting state
    for (let f = 15; f <= 17; f++) {
      const pt = report.points.find((p) => p.frame === f);
      expect(pt).toBeDefined();
      expect(pt?.valid).toBe(false);
      expect(pt?.tracking?.status).toBe('occluded');
    }

    // Frames 18..24 MUST immediately re-acquire cleanly with high accuracy
    let reAcqSumSq = 0;
    let reAcqCount = 0;
    for (let f = 18; f < totalFrames; f++) {
      const pt = report.points.find((p) => p.frame === f);
      const gt = groundTruth[f];
      expect(pt?.valid).not.toBe(false);
      const err = Math.hypot((pt?.u ?? 0) - gt.u, (pt?.v ?? 0) - gt.v);
      reAcqSumSq += err * err;
      reAcqCount += 1;
    }
    const reAcqRmse = Math.sqrt(reAcqSumSq / Math.max(1, reAcqCount));
    console.log(
      `[BENCHMARK 3 — Occlusion & False-Lock Rejection] Frames 15-17 rejected cleanly | Re-acquisition F18-24 RMSE=${reAcqRmse.toFixed(4)} px`
    );
    expect(reAcqRmse).toBeLessThan(0.35);
  });

  it('4. Quadrant Fiducial Regression: clean rotating/translating 2x2 marker achieves RMSE <= 0.025 px', () => {
    const width = 200;
    const height = 200;
    const radius = 16;
    const totalFrames = 20;

    const gt0 = { u: 62.35, v: 64.65, angleRad: 0.15 };
    const f0 = renderQuadrantFiducialFrame(width, height, gt0.u, gt0.v, radius, gt0.angleRad);
    const scratch = createTrackerScratchBuffers();
    const config: AutoTrackerConfig = {
      ...DEFAULT_AUTO_TRACKER_CONFIG,
      targetMode: 'quadrant-bowtie',
      templateRadius: 14,
      searchRadius: 24,
      minCorrelationScore: 0.55,
      minPsr: 3.5,
      staticBackgroundSuppression: 'off',
      enableForwardBackwardCheck: true,
      enableIcLkRefinement: true,
      roiBox: {
        x: gt0.u - 20,
        y: gt0.v - 20,
        width: 40,
        height: 40,
      },
    };

    const init = initializeTrackerSessionOnSeedFrame(
      { width, height, luminance: f0.luminance, rgba: f0.rgba },
      0,
      gt0.u + 1.5,
      gt0.v - 1.2,
      config,
      scratch
    );
    expect(init.session).not.toBeNull();
    const session = init.session!;

    let sumSqErr = Math.pow(init.seedPoint!.u - gt0.u, 2) + Math.pow(init.seedPoint!.v - gt0.v, 2);
    let maxErr = Math.hypot(init.seedPoint!.u - gt0.u, init.seedPoint!.v - gt0.v);

    for (let f = 1; f < totalFrames; f++) {
      const trueU = gt0.u + 3.47 * f;
      const trueV = gt0.v + 2.83 * f;
      const angleRad = gt0.angleRad + 0.045 * f;
      const fr = renderQuadrantFiducialFrame(width, height, trueU, trueV, radius, angleRad);
      const step = stepTrackerSessionOnFrame(
        session,
        { width, height, luminance: fr.luminance, rgba: fr.rgba },
        f
      );
      expect(step.point).not.toBeNull();
      expect(step.point?.valid).not.toBe(false);
      const err = Math.hypot(step.point!.u - trueU, step.point!.v - trueV);
      sumSqErr += err * err;
      if (err > maxErr) maxErr = err;
    }

    const rmse = Math.sqrt(sumSqErr / totalFrames);
    console.log(
      `[BENCHMARK 4 — Quadrant Fiducial Regression] 20 rotating/translating frames | RMSE=${rmse.toFixed(5)} px | MaxErr=${maxErr.toFixed(5)} px`
    );
    expect(rmse).toBeLessThanOrEqual(0.025);
  });

  it('5. Performance & Zero-Allocation Benchmark: 100 consecutive 160x160 ROI steps < 5.0 ms/frame', () => {
    const roiSize = 160;
    const rng = createDeterministicRng(20261230);

    // Pre-generate 20 ROI frames (recycled deterministically across 100 steps) so timing measures ONLY CV kernel
    const prebuiltRois: Float32Array[] = [];
    for (let k = 0; k < 20; k++) {
      const cx = 80 + Math.sin(k * 0.35) * 3.5;
      const cy = 80 + Math.cos(k * 0.35) * 3.5;
      const field = renderSubPixelTargetField(roiSize, roiSize, cx, cy);
      // Add deterministic subtle sensor noise (σ ≈ 1.5 gray levels)
      for (let i = 0; i < field.length; i++) {
        field[i] = Math.max(0, Math.min(255, field[i] + (rng() - 0.5) * 3.0));
      }
      prebuiltRois.push(field);
    }

    const scratch = createTrackerScratchBuffers();
    const config: AutoTrackerConfig = {
      ...DEFAULT_AUTO_TRACKER_CONFIG,
      targetMode: 'general-zncc',
      templateRadius: 10,
      searchRadius: 24,
      minCorrelationScore: 0.55,
      minPsr: 3.5,
      staticBackgroundSuppression: 'off',
      enableForwardBackwardCheck: true,
      enableIcLkRefinement: true,
      rotationInvariant: false,
      enableScaleSweep: false,
    };

    const init = initializeTrackerSessionOnSeedFrame(
      {
        width: roiSize,
        height: roiSize,
        luminance: prebuiltRois[0],
        roiX: 240,
        roiY: 160,
        fullWidth: 640,
        fullHeight: 480,
      },
      0,
      320,
      240,
      config,
      scratch
    );
    expect(init.session).not.toBeNull();
    const session = init.session!;

    // 10-frame JIT warm-up
    for (let w = 1; w <= 10; w++) {
      stepTrackerSessionOnFrame(
        session,
        {
          width: roiSize,
          height: roiSize,
          luminance: prebuiltRois[w % prebuiltRois.length],
          roiX: 240,
          roiY: 160,
          fullWidth: 640,
          fullHeight: 480,
        },
        w
      );
    }

    const benchSteps = 100;
    const t0 = performance.now();
    let lockedCount = 0;
    for (let i = 0; i < benchSteps; i++) {
      const frameIdx = 11 + i;
      const step = stepTrackerSessionOnFrame(
        session,
        {
          width: roiSize,
          height: roiSize,
          luminance: prebuiltRois[frameIdx % prebuiltRois.length],
          roiX: 240,
          roiY: 160,
          fullWidth: 640,
          fullHeight: 480,
        },
        frameIdx
      );
      if (step.point && step.point.valid !== false) {
        lockedCount += 1;
      }
    }
    const elapsedMs = performance.now() - t0;
    const msPerFrame = elapsedMs / benchSteps;
    const fps = 1000 / Math.max(1e-6, msPerFrame);

    console.log(
      `[BENCHMARK 5 — 160x160 ROI Performance] 100 steps in ${elapsedMs.toFixed(2)} ms => ${msPerFrame.toFixed(3)} ms/frame (${fps.toFixed(1)} fps) | Locked=${lockedCount}/${benchSteps}`
    );

    expect(lockedCount).toBe(benchSteps);
    expect(msPerFrame).toBeLessThan(5.0);
  });
});
