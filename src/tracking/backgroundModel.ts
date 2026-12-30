/**
 * @module tracking/backgroundModel
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard Static-Camera Temporal Median Background Suppression & Adaptive Foreground Masking
 * @req REQ-GEO-001, REQ-MET-001
 * @determinism 100% Deterministic (Insertion-Sort Temporal Median; Zero RNG; Zero Per-Frame Allocations)
 *
 * Solves stationary background distractions (vertical white calibration meter sticks, drop towers,
 * static clamps/hands, tripod legs) by:
 * 1. Building a fast per-pixel Temporal Median Background (`bgFrame`) from 5–7 evenly spaced frames
 *    (< 25 ms on 640x480).
 * 2. Computing clean foreground residual `F(x,y) = |I(x,y) - bgFrame(x,y)|` strictly over the
 *    active search ROI into reusable scratch memory.
 * 3. Automatically detecting global camera pan/handheld motion via median frame-to-frame MAD
 *    and gracefully disabling background subtraction (`Bg-Sub: Auto-Off (Camera Pan)`).
 * 4. Computing an Adaptive Foreground Weight Mask inside loose template boxes so outer dark
 *    background pixels receive near-zero weight.
 */

import { computeSmallMedianInPlace, sampleBilinear } from './imagePrimitives';
import type { TrackerScratchBuffers } from './scratchBuffers';
import { BG_SUPPRESSION_CONSTANTS, TRACKER_NUMERICAL } from './trackerConstants';

export type StaticBgSuppressionMode = 'auto' | 'on' | 'off';

export type BackgroundSuppressionStatus = 'active' | 'auto_off_pan' | 'off';

export interface StaticBackgroundModel {
  width: number;
  height: number;
  /** Per-pixel temporal median background intensity (0..255) */
  bgFrame: Float32Array;
  /** Number of sampled frames used to build the median */
  sampleCount: number;
  /** True when global motion check confirms camera is static */
  isCameraStatic: boolean;
  /** Median frame-to-frame MAD observed across sample frames */
  sampleMedianMad: number;
}

/**
 * Builds a deterministic per-pixel Temporal Median Background frame from 2..9 full-frame luminance samples.
 * Also computes global inter-frame median MAD to immediately detect handheld/panning cameras.
 */
export function buildTemporalMedianBackground(
  samples: readonly Float32Array[],
  width: number,
  height: number
): StaticBackgroundModel | null {
  const validSamples = samples.filter((s) => s.length >= width * height);
  const k = validSamples.length;
  if (k < 2 || width <= 0 || height <= 0) return null;

  const pixelCount = width * height;
  const bgFrame = new Float32Array(pixelCount);

  // Measure inter-frame median MAD across a 24x18 grid between consecutive sample frames
  const gridW = BG_SUPPRESSION_CONSTANTS.PAN_GRID_W;
  const gridH = BG_SUPPRESSION_CONSTANTS.PAN_GRID_H;
  const gridCount = gridW * gridH;
  const diffBuf = new Float32Array(gridCount);
  let maxPairMedianMad = 0;

  for (let s = 1; s < k; s++) {
    const prev = validSamples[s - 1];
    const curr = validSamples[s];
    let g = 0;
    for (let gy = 0; gy < gridH; gy++) {
      const py = Math.min(height - 1, Math.floor(((gy + 0.5) / gridH) * height));
      const row = py * width;
      for (let gx = 0; gx < gridW; gx++) {
        const px = Math.min(width - 1, Math.floor(((gx + 0.5) / gridW) * width));
        diffBuf[g++] = Math.abs(curr[row + px] - prev[row + px]);
      }
    }
    const pairMed = computeSmallMedianInPlace(diffBuf, gridCount);
    if (pairMed > maxPairMedianMad) maxPairMedianMad = pairMed;
  }

  const isCameraStatic = maxPairMedianMad <= BG_SUPPRESSION_CONSTANTS.CAMERA_PAN_MEDIAN_MAD;

  // Fast specialized temporal median per pixel (zero heap allocations inside pixel loop)
  if (k === 2) {
    const s0 = validSamples[0];
    const s1 = validSamples[1];
    for (let i = 0; i < pixelCount; i++) {
      bgFrame[i] = 0.5 * (s0[i] + s1[i]);
    }
  } else if (k === 3) {
    const s0 = validSamples[0];
    const s1 = validSamples[1];
    const s2 = validSamples[2];
    for (let i = 0; i < pixelCount; i++) {
      const a = s0[i];
      const b = s1[i];
      const c = s2[i];
      bgFrame[i] = Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
    }
  } else {
    const vals = new Float32Array(k);
    const mid = k >> 1;
    const isOdd = (k & 1) === 1;
    for (let i = 0; i < pixelCount; i++) {
      for (let s = 0; s < k; s++) {
        vals[s] = validSamples[s][i];
      }
      // Inline insertion sort on tiny stack (k <= 9)
      for (let a = 1; a < k; a++) {
        const key = vals[a];
        let b = a - 1;
        while (b >= 0 && vals[b] > key) {
          vals[b + 1] = vals[b];
          b -= 1;
        }
        vals[b + 1] = key;
      }
      bgFrame[i] = isOdd ? vals[mid] : 0.5 * (vals[mid - 1] + vals[mid]);
    }
  }

  return {
    width,
    height,
    bgFrame,
    sampleCount: k,
    isCameraStatic,
    sampleMedianMad: Number(maxPairMedianMad.toFixed(3)),
  };
}

/**
 * Computes global median |I_t - I_{t-1}| across an ROI or full frame to detect runtime camera pan.
 */
export function computeFrameToFrameMedianMad(
  prevField: Float32Array,
  currField: Float32Array,
  width: number,
  height: number,
  scratch?: TrackerScratchBuffers
): number {
  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  if (prevField.length < safeW * safeH || currField.length < safeW * safeH) return 0;

  const gxCount = Math.min(BG_SUPPRESSION_CONSTANTS.PAN_GRID_W, safeW);
  const gyCount = Math.min(BG_SUPPRESSION_CONSTANTS.PAN_GRID_H, safeH);
  const total = gxCount * gyCount;
  const buf = scratch ? scratch.getMedianSort(total) : new Float32Array(total);
  let k = 0;
  for (let gy = 0; gy < gyCount; gy++) {
    const py = Math.min(safeH - 1, Math.floor(((gy + 0.5) / gyCount) * safeH));
    const row = py * safeW;
    for (let gx = 0; gx < gxCount; gx++) {
      const px = Math.min(safeW - 1, Math.floor(((gx + 0.5) / gxCount) * safeW));
      buf[k++] = Math.abs(currField[row + px] - prevField[row + px]);
    }
  }
  return computeSmallMedianInPlace(buf, k);
}

/**
 * Computes clean foreground residual `F(x, y) = |I(x, y) - bgFrame(x + roiX, y + roiY)|`
 * into a reusable pre-allocated buffer (zero allocations).
 */
export function computeForegroundResidualInto(
  field: Float32Array,
  fieldW: number,
  fieldH: number,
  roiX: number,
  roiY: number,
  bgModel: StaticBackgroundModel,
  out: Float32Array
): Float32Array {
  const bg = bgModel.bgFrame;
  const bgW = bgModel.width;
  const bgH = bgModel.height;
  for (let y = 0; y < fieldH; y++) {
    const globalY = Math.max(0, Math.min(bgH - 1, roiY + y));
    const fRow = y * fieldW;
    const bRow = globalY * bgW;
    for (let x = 0; x < fieldW; x++) {
      const globalX = Math.max(0, Math.min(bgW - 1, roiX + x));
      out[fRow + x] = Math.abs(field[fRow + x] - bg[bRow + globalX]);
    }
  }
  return out;
}

/**
 * Computes an Adaptive Foreground Weight Mask inside a `(2*radius+1) x (2*radius+1)` template box.
 * Combines circular Gaussian spatial weighting with foreground energy (`|I - localBorderMedian|`
 * or static-background residual `F(x,y)`) so loose user boxes (e.g. 32x32 around a 10 px ball)
 * assign near-zero weight to outer dark background & stationary structures.
 */
export function buildAdaptiveForegroundWeightMask(params: {
  field: Float32Array;
  bgResidual?: Float32Array | null;
  width: number;
  height: number;
  cx: number;
  cy: number;
  radius: number;
  maskShape: 'circular_gaussian' | 'circular_hard' | 'full_rect';
  scratch?: TrackerScratchBuffers;
}): { weights: Float32Array; weightSum: number; foregroundCoverage: number } {
  const { field, bgResidual, width, height, cx, cy, radius, maskShape, scratch } = params;
  const safeR = Math.max(1, Math.round(radius));
  const size = 2 * safeR + 1;
  const n = size * size;
  const weights = new Float32Array(n);

  if (maskShape === 'full_rect') {
    weights.fill(1);
    return { weights, weightSum: n, foregroundCoverage: 1 };
  }

  // Estimate local border median intensity around the outer perimeter of the template box
  const borderCapacity = size * 4;
  const borderBuf = scratch ? scratch.getBorderSamples(borderCapacity) : new Float32Array(borderCapacity);
  let bCount = 0;
  for (let d = -safeR; d <= safeR; d++) {
    borderBuf[bCount++] = sampleBilinear(field, width, height, cx + d, cy - safeR);
    borderBuf[bCount++] = sampleBilinear(field, width, height, cx + d, cy + safeR);
    if (d > -safeR && d < safeR) {
      borderBuf[bCount++] = sampleBilinear(field, width, height, cx - safeR, cy + d);
      borderBuf[bCount++] = sampleBilinear(field, width, height, cx + safeR, cy + d);
    }
  }
  const borderMedian = computeSmallMedianInPlace(borderBuf, bCount);

  const rSq = safeR * safeR + 0.25;
  const sigRatio = TRACKER_NUMERICAL.GAUSSIAN_MASK_SIGMA_RATIO;
  const invTwoSigmaSq = 1 / (2 * sigRatio * sigRatio * safeR * safeR);

  // Measure peak foreground contrast inside the disk to normalize foreground energy smoothly
  const energyBuf = new Float32Array(n);
  let maxEnergy = 0;
  let idx = 0;
  for (let dy = -safeR; dy <= safeR; dy++) {
    for (let dx = -safeR; dx <= safeR; dx++) {
      if (dx * dx + dy * dy <= rSq) {
        const e =
          bgResidual && bgResidual.length >= width * height
            ? sampleBilinear(bgResidual, width, height, cx + dx, cy + dy)
            : Math.abs(sampleBilinear(field, width, height, cx + dx, cy + dy) - borderMedian);
        energyBuf[idx] = e;
        if (e > maxEnergy) maxEnergy = e;
      }
      idx += 1;
    }
  }

  const useAdaptiveEnergy =
    maskShape === 'circular_gaussian' && maxEnergy >= BG_SUPPRESSION_CONSTANTS.FG_ENERGY_THRESHOLD;
  const floor = BG_SUPPRESSION_CONSTANTS.FG_WEIGHT_FLOOR;
  const normEnergy = Math.max(BG_SUPPRESSION_CONSTANTS.FG_ENERGY_THRESHOLD, maxEnergy);

  let weightSum = 0;
  let fgPixels = 0;
  let diskPixels = 0;
  idx = 0;
  for (let dy = -safeR; dy <= safeR; dy++) {
    for (let dx = -safeR; dx <= safeR; dx++) {
      const distSq = dx * dx + dy * dy;
      if (distSq <= rSq) {
        diskPixels += 1;
        const spatialW =
          maskShape === 'circular_gaussian' ? Math.exp(-distSq * invTwoSigmaSq) : 1.0;
        let fgFactor = 1.0;
        if (useAdaptiveEnergy) {
          // Soft foreground gate: high energy inside object (1.0), near-zero on outer dark/static pixels
          const rel = Math.min(1, energyBuf[idx] / (0.35 * normEnergy));
          const smooth = rel * rel * (3 - 2 * rel); // Hermite smoothstep
          // Keep a compact core (r <= 0.35 R) always supported so object center never collapses
          const coreBoost = distSq <= (safeR * 0.38) * (safeR * 0.38) ? 0.65 : 0;
          fgFactor = Math.max(floor, Math.min(1, Math.max(smooth, coreBoost)));
          if (smooth >= 0.4) fgPixels += 1;
        } else {
          fgPixels += 1;
        }
        const w = spatialW * fgFactor;
        weights[idx] = w;
        weightSum += w;
      } else {
        weights[idx] = 0;
      }
      idx += 1;
    }
  }

  return {
    weights,
    weightSum: weightSum > 1e-6 ? weightSum : 1,
    foregroundCoverage: diskPixels > 0 ? fgPixels / diskPixels : 1,
  };
}
