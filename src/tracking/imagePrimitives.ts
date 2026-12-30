/**
 * @module tracking/imagePrimitives
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard Unified Image Sampling, Luminance Conversion & 2D Summed-Area Table (Integral Image)
 * @req REQ-GEO-001, REQ-MET-001
 * @determinism 100% Deterministic (Pure Typed-Array Math; Zero Allocations on Hot Paths)
 *
 * Single source of truth for low-level pixel primitives across all tracking modules:
 * - ITU-R BT.601 RGBA -> Luminance conversion (zero-alloc & allocating wrappers)
 * - Clamped bilinear field interpolation
 * - 1D strictly-concave parabolic sub-pixel peak interpolation
 * - 2D Float64Array Integral Images (ΣI, ΣI²) over search ROIs for O(1) mean/variance queries
 */

import { TRACKER_NUMERICAL } from './trackerConstants';
import type { TrackerScratchBuffers } from './scratchBuffers';

export interface IntegralImagePair {
  /** Origin X of the integral image inside the source field */
  originX: number;
  /** Origin Y of the integral image inside the source field */
  originY: number;
  /** ROI width (pixels) */
  width: number;
  /** ROI height (pixels) */
  height: number;
  /** Row stride = width + 1 */
  stride: number;
  /** Summed area table of I(x, y) */
  sum: Float64Array;
  /** Summed area table of I(x, y)^2 */
  sumSq: Float64Array;
}

/**
 * Zero-allocation ITU-R BT.601 RGBA-to-luminance conversion into a pre-allocated Float32Array.
 */
export function rgbaToLuminanceInto(
  rgba: Uint8ClampedArray,
  out: Float32Array,
  pixelCount: number
): Float32Array {
  const safeCount = Math.min(pixelCount, out.length, Math.floor(rgba.length / 4));
  for (let i = 0, p = 0; i < safeCount; i++, p += 4) {
    out[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
  }
  return out;
}

/**
 * Converts an RGBA ImageData buffer into a freshly allocated single-channel luminance Float32Array.
 */
export function extractLuminanceBuffer(imageData: ImageData): Float32Array {
  const pixelCount = imageData.width * imageData.height;
  const lum = new Float32Array(pixelCount);
  return rgbaToLuminanceInto(imageData.data, lum, pixelCount);
}

/**
 * Bilinearly samples a 2D single-channel Float32Array field at fractional coordinates (x, y)
 * with clean border clamping. Single canonical implementation used across all CV solvers.
 */
export function sampleBilinear(
  field: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number
): number {
  const cx = x <= 0 ? 0 : x >= width - 1.0001 ? width - 1.0001 : x;
  const cy = y <= 0 ? 0 : y >= height - 1.0001 ? height - 1.0001 : y;
  const x0 = cx | 0;
  const y0 = cy | 0;
  const x1 = x0 + 1 < width ? x0 + 1 : width - 1;
  const y1 = y0 + 1 < height ? y0 + 1 : height - 1;
  const fx = cx - x0;
  const fy = cy - y0;
  const omFx = 1 - fx;
  const omFy = 1 - fy;

  const row0 = y0 * width;
  const row1 = y1 * width;
  return (
    field[row0 + x0] * omFx * omFy +
    field[row0 + x1] * fx * omFy +
    field[row1 + x0] * omFx * fy +
    field[row1 + x1] * fx * fy
  );
}

/**
 * Strictly concave 1D parabolic sub-pixel peak offset clamped to [-0.5, +0.5] px.
 */
export function refineParabolicSubPixelOffset(
  sPrev: number,
  sCenter: number,
  sNext: number
): number {
  if (!Number.isFinite(sPrev) || !Number.isFinite(sCenter) || !Number.isFinite(sNext)) {
    return 0;
  }
  const denom = 2 * (sPrev - 2 * sCenter + sNext);
  if (!(denom < TRACKER_NUMERICAL.MIN_PARABOLA_CONCAVITY)) {
    return 0;
  }
  const rawOffset = (sPrev - sNext) / denom;
  if (!Number.isFinite(rawOffset)) {
    return 0;
  }
  return Math.max(-0.5, Math.min(0.5, rawOffset));
}

/**
 * Computes 2D Float64Array Summed-Area Tables (ΣI and ΣI²) over a clamped sub-ROI of `field`
 * using pre-allocated scratch memory (zero GC allocations).
 */
export function buildRoiIntegralImages(
  field: Float32Array,
  fieldWidth: number,
  fieldHeight: number,
  roiX: number,
  roiY: number,
  roiW: number,
  roiH: number,
  scratch?: TrackerScratchBuffers
): IntegralImagePair {
  const ox = Math.max(0, Math.min(fieldWidth - 1, Math.floor(roiX)));
  const oy = Math.max(0, Math.min(fieldHeight - 1, Math.floor(roiY)));
  const w = Math.max(1, Math.min(fieldWidth - ox, Math.floor(roiW)));
  const h = Math.max(1, Math.min(fieldHeight - oy, Math.floor(roiH)));
  const stride = w + 1;
  const totalCells = stride * (h + 1);

  const sum = scratch ? scratch.getIntegralSum(totalCells) : new Float64Array(totalCells);
  const sumSq = scratch ? scratch.getIntegralSq(totalCells) : new Float64Array(totalCells);

  // Zero top row
  for (let x = 0; x < stride; x++) {
    sum[x] = 0;
    sumSq[x] = 0;
  }

  for (let y = 0; y < h; y++) {
    const srcRow = (oy + y) * fieldWidth + ox;
    const dstRow = (y + 1) * stride;
    const prevRow = y * stride;
    sum[dstRow] = 0;
    sumSq[dstRow] = 0;
    let rowSum = 0;
    let rowSumSq = 0;
    for (let x = 0; x < w; x++) {
      const v = field[srcRow + x];
      rowSum += v;
      rowSumSq += v * v;
      const idx = dstRow + x + 1;
      sum[idx] = sum[prevRow + x + 1] + rowSum;
      sumSq[idx] = sumSq[prevRow + x + 1] + rowSumSq;
    }
  }

  return {
    originX: ox,
    originY: oy,
    width: w,
    height: h,
    stride,
    sum,
    sumSq,
  };
}

/**
 * O(1) rectangular sum query over an IntegralImagePair using source-field coordinates [x0..x1] x [y0..y1] inclusive.
 */
export function queryIntegralBoxStats(
  sat: IntegralImagePair,
  x0: number,
  y0: number,
  x1: number,
  y1: number
): { sum: number; sumSq: number; count: number; variance: number } {
  const lx0 = Math.max(0, Math.min(sat.width - 1, x0 - sat.originX));
  const ly0 = Math.max(0, Math.min(sat.height - 1, y0 - sat.originY));
  const lx1 = Math.max(lx0, Math.min(sat.width - 1, x1 - sat.originX));
  const ly1 = Math.max(ly0, Math.min(sat.height - 1, y1 - sat.originY));

  const s = sat.stride;
  const r0 = ly0 * s;
  const r1 = (ly1 + 1) * s;
  const c0 = lx0;
  const c1 = lx1 + 1;

  const boxSum = sat.sum[r1 + c1] - sat.sum[r0 + c1] - sat.sum[r1 + c0] + sat.sum[r0 + c0];
  const boxSumSq = sat.sumSq[r1 + c1] - sat.sumSq[r0 + c1] - sat.sumSq[r1 + c0] + sat.sumSq[r0 + c0];
  const count = (lx1 - lx0 + 1) * (ly1 - ly0 + 1);
  const variance = Math.max(0, boxSumSq - (boxSum * boxSum) / Math.max(1, count));
  return { sum: boxSum, sumSq: boxSumSq, count, variance };
}

/**
 * Zero-allocation O(1) variance-sum query over an IntegralImagePair (returns Σ(I - μ)² directly).
 */
export function queryIntegralBoxVariance(
  sat: IntegralImagePair,
  x0: number,
  y0: number,
  x1: number,
  y1: number
): number {
  const lx0 = Math.max(0, Math.min(sat.width - 1, x0 - sat.originX));
  const ly0 = Math.max(0, Math.min(sat.height - 1, y0 - sat.originY));
  const lx1 = Math.max(lx0, Math.min(sat.width - 1, x1 - sat.originX));
  const ly1 = Math.max(ly0, Math.min(sat.height - 1, y1 - sat.originY));

  const s = sat.stride;
  const r0 = ly0 * s;
  const r1 = (ly1 + 1) * s;
  const c0 = lx0;
  const c1 = lx1 + 1;

  const boxSum = sat.sum[r1 + c1] - sat.sum[r0 + c1] - sat.sum[r1 + c0] + sat.sum[r0 + c0];
  const boxSumSq = sat.sumSq[r1 + c1] - sat.sumSq[r0 + c1] - sat.sumSq[r1 + c0] + sat.sumSq[r0 + c0];
  const count = (lx1 - lx0 + 1) * (ly1 - ly0 + 1);
  return Math.max(0, boxSumSq - (boxSum * boxSum) / Math.max(1, count));
}

/**
 * Computes exact median of a small Float32Array slice in-place via deterministic insertion sort.
 */
export function computeSmallMedianInPlace(buf: Float32Array, length: number): number {
  const n = Math.min(length, buf.length);
  if (n <= 0) return 0;
  for (let i = 1; i < n; i++) {
    const key = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > key) {
      buf[j + 1] = buf[j];
      j -= 1;
    }
    buf[j + 1] = key;
  }
  const mid = n >> 1;
  return (n & 1) === 1 ? buf[mid] : 0.5 * (buf[mid - 1] + buf[mid]);
}
