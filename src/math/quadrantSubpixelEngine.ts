/**
 * @module quadrantSubpixelEngine
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard High-Speed Photogrammetry Fiducial Metrology (2x2 Quadrant Saddle + Dual-Axis TLS + 2D Const-Accel Kalman)
 * @req REQ-GEO-001, REQ-MET-001
 * @determinism 100% Deterministic (Zero Non-Deterministic RNG, Bounded Iterative Solvers, Pure Typed-Array Math)
 * @units Image Coordinates: px | Angles: deg / rad | Correlation: [-1, 1] | PSR: dimensionless sigma
 *
 * Defense-Grade Sub-Pixel 2x2 Quadrant Fiducial Tracking Engine:
 * 1. Dual-Channel Preprocessing: Auto yellow-black opponent (0.5*(R+G)-B) vs ITU-R BT.601 luminance
 *    selection with optional tile-based CLAHE local contrast boost (supports color + monochrome Photron).
 * 2. 6-State 2D Constant-Acceleration Kalman Predictor [x, y, vx, vy, ax, ay] with innovation-gated
 *    dynamic search window expansion and clean manual seed override reset.
 * 3. Multi-Scale 2-Level Pyramid ZNCC + Peak-to-Sidelobe Ratio (PSR) + Optional Coarse Rotation &
 *    Scale Sweep (0.85x..1.15x) anchored strictly to the immutable Frame-0 canonical template.
 * 4. Hyperbolic Saddle-Point Center Refinement:
 *    - Scale-adaptive separable Gaussian smoothing (sigma in [0.85, 2.0] px)
 *    - Hessian saddle response S = f_xy^2 - f_xx*f_yy - k*(f_xx + f_yy)^2 with det(H) < 0 gate
 *    - Iteratively re-centered weighted 2D quadratic surface fit I(x,y) = ax^2+bxy+cy^2+dx+ey+f
 *      solving [2a b; b 2c][dx; dy] = [-d; -e] with hyperbolic stability guard 4ac - b^2 < 0
 *    - Cross-check & oblique/large-marker/partial-occlusion precision blend with Huber-IRLS
 *      dual-axis divider line intersection (TLS) weighted by geometric residual variance
 *    - Sanity-radius guard with graceful bicubic/parabolic ZNCC peak fallback
 * 5. Anti-Drift Template Governance: Immutable canonical t0 template + gated secondary adapted
 *    template (ZNCC >= 0.85, PSR >= 8, valid saddle, small jump) always verified against t0.
 */

import type {
  SubPixelRefinementMethod,
  TrackingDiagnostics,
  TrackingQualityStatus,
} from '../types';
import {
  RoiBox,
  evaluateBowtieSymmetryAtPoint,
  refineQuadrantBowtieCenter,
} from './fiducialCenterSnap';

export type PreprocessingMode = 'auto' | 'luminance' | 'yellow_black_opponent';

export interface PreprocessingOptions {
  mode: PreprocessingMode;
  enableClahe: boolean;
  claheClipLimit?: number;
  claheTileSize?: number;
}

export interface ChromaticityAnalysis {
  chromaContrast: number;
  lumaContrast: number;
  opponentWeight: number;
  useOpponent: boolean;
  resolvedMode: 'luminance' | 'yellow_black_opponent';
}

export interface Kalman1DState {
  pos: number;
  vel: number;
  acc: number;
  /** Row-major 3x3 symmetric covariance matrix */
  p00: number;
  p01: number;
  p02: number;
  p11: number;
  p12: number;
  p22: number;
}

export interface Kalman2DState {
  x: Kalman1DState;
  y: Kalman1DState;
  initialized: boolean;
  updatesCount: number;
  lastFrame: number;
}

export interface SaddleRefinementResult {
  valid: boolean;
  u: number;
  v: number;
  saddleScore: number;
  angleRad: number;
  residualRms: number;
  determinantH: number;
  sigmaPx: number;
}

export interface QuadrantRefinementResult {
  u: number;
  v: number;
  angleRad: number;
  angleDeg: number;
  saddleScore: number;
  confidence: number;
  subpixelMethod: SubPixelRefinementMethod;
  saddleResult: SaddleRefinementResult;
  tlsResidualPx: number;
  warning?: string;
}

export interface CanonicalQuadrantTemplate {
  width: number;
  height: number;
  radius: number;
  data: Float32Array;
  mean: number;
  stdDev: number;
  orientationRad: number;
  polaritySign: number;
  chromaticity: ChromaticityAnalysis;
}

export interface PyramidMatchCandidate {
  u: number;
  v: number;
  zncc: number;
  psr: number;
  scale: number;
  angleRad: number;
  bicubicU: number;
  bicubicV: number;
}

export interface QuadrantFrameTrackConfig {
  searchRadius: number;
  minCorrelationScore: number;
  minPsr: number;
  enableRotationSweep: boolean;
  maxRotationDeltaDeg: number;
  enableScaleSweep: boolean;
  enableAdaptiveTemplate: boolean;
  templateAdaptAlpha: number;
  maxResidualJumpPx: number;
  /** Optional 1-sigma Kalman predicted position uncertainty along U (px) for Mahalanobis gating */
  kalmanSigmaX?: number;
  /** Optional 1-sigma Kalman predicted position uncertainty along V (px) for Mahalanobis gating */
  kalmanSigmaY?: number;
  /** Maximum Mahalanobis innovation distance (in sigma units, default 4.5) to block adjacent-marker hops */
  maxMahalanobisSigma?: number;
}

export const DEFAULT_QUADRANT_FRAME_CONFIG: QuadrantFrameTrackConfig = {
  searchRadius: 32,
  minCorrelationScore: 0.62,
  minPsr: 4.0,
  enableRotationSweep: true,
  maxRotationDeltaDeg: 180,
  enableScaleSweep: true,
  enableAdaptiveTemplate: true,
  templateAdaptAlpha: 0.12,
  maxResidualJumpPx: 2.0,
  maxMahalanobisSigma: 4.5,
};

export interface QuadrantFrameTrackResult {
  matched: boolean;
  valid: boolean;
  u: number;
  v: number;
  diagnostics: TrackingDiagnostics;
  updatedAdaptedTemplate: CanonicalQuadrantTemplate | null;
  estimatedScale: number;
}

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;
const MIN_STDDEV = 1e-6;

/**
 * Bilinear interpolation helper on a single-channel Float32Array image with border clamping.
 */
export function sampleFieldBilinear(
  field: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number
): number {
  const cx = Math.max(0, Math.min(width - 1.0001, x));
  const cy = Math.max(0, Math.min(height - 1.0001, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;

  const row0 = y0 * width;
  const row1 = y1 * width;
  const v00 = field[row0 + x0];
  const v10 = field[row0 + x1];
  const v01 = field[row1 + x0];
  const v11 = field[row1 + x1];

  return (
    v00 * (1 - fx) * (1 - fy) +
    v10 * fx * (1 - fy) +
    v01 * (1 - fx) * fy +
    v11 * fx * fy
  );
}

/**
 * Catmull-Rom cubic interpolation weight for fractional offset t in [0, 1].
 */
function cubicInterp1D(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

/**
 * Bicubic (Catmull-Rom) interpolation on a Float32Array image for sub-pixel accuracy without
 * bilinear tent-filter peak flattening.
 */
export function sampleFieldBicubic(
  field: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number
): number {
  const cx = Math.max(0, Math.min(width - 1.0001, x));
  const cy = Math.max(0, Math.min(height - 1.0001, y));
  const ix = Math.floor(cx);
  const iy = Math.floor(cy);
  const fx = cx - ix;
  const fy = cy - iy;

  const clampX = (kx: number): number => Math.max(0, Math.min(width - 1, kx));
  const clampY = (ky: number): number => Math.max(0, Math.min(height - 1, ky));

  const x0 = clampX(ix - 1);
  const x1 = clampX(ix);
  const x2 = clampX(ix + 1);
  const x3 = clampX(ix + 2);

  let r0 = 0;
  let r1 = 0;
  let r2 = 0;
  let r3 = 0;
  for (let j = -1; j <= 2; j++) {
    const rowOff = clampY(iy + j) * width;
    const val = cubicInterp1D(
      field[rowOff + x0],
      field[rowOff + x1],
      field[rowOff + x2],
      field[rowOff + x3],
      fx
    );
    if (j === -1) r0 = val;
    else if (j === 0) r1 = val;
    else if (j === 1) r2 = val;
    else r3 = val;
  }
  return cubicInterp1D(r0, r1, r2, r3, fy);
}

/**
 * Measures yellow-minus-blue chromaticity contrast C = 0.5*(R+G) - B vs luminance contrast L
 * inside the seed ROI at t0 to automatically choose the highest-SNR channel (supporting both
 * color cameras with black/yellow stickers and monochrome Photron/Phantom sensors).
 */
export function measureTemplateChromaticityContrast(
  rgba: Uint8ClampedArray | null,
  width: number,
  height: number,
  roi: RoiBox
): ChromaticityAnalysis {
  if (!rgba || rgba.length < width * height * 4 || width <= 0 || height <= 0) {
    return {
      chromaContrast: 0,
      lumaContrast: 0,
      opponentWeight: 0,
      useOpponent: false,
      resolvedMode: 'luminance',
    };
  }

  const x0 = Math.max(0, Math.floor(roi.x));
  const y0 = Math.max(0, Math.floor(roi.y));
  const x1 = Math.min(width - 1, Math.ceil(roi.x + roi.width));
  const y1 = Math.min(height - 1, Math.ceil(roi.y + roi.height));

  let count = 0;
  let sumL = 0;
  let sumC = 0;
  let sumL2 = 0;
  let sumC2 = 0;
  let maxChromaDiff = 0;

  for (let y = y0; y <= y1; y++) {
    const rowOff = y * width;
    for (let x = x0; x <= x1; x++) {
      const p = (rowOff + x) * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const chroma = 0.5 * (r + g) - b;
      const rgbSpread = Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b));
      if (rgbSpread > maxChromaDiff) maxChromaDiff = rgbSpread;
      sumL += lum;
      sumC += chroma;
      sumL2 += lum * lum;
      sumC2 += chroma * chroma;
      count += 1;
    }
  }

  if (count < 9) {
    return {
      chromaContrast: 0,
      lumaContrast: 0,
      opponentWeight: 0,
      useOpponent: false,
      resolvedMode: 'luminance',
    };
  }

  const meanL = sumL / count;
  const meanC = sumC / count;
  const stdL = Math.sqrt(Math.max(0, sumL2 / count - meanL * meanL));
  const stdC = Math.sqrt(Math.max(0, sumC2 / count - meanC * meanC));

  // Monochrome cameras have R === G === B (stdC ~ 0, maxChromaDiff ~ 0).
  // Yellow-black stickers have strong positive C on yellow quadrants (~200-255) and ~0 on black,
  // giving stdC >= 32 and stdC / max(1, stdL) >= 0.45.
  const isMonochrome = maxChromaDiff < 12 || stdC < 16;
  const chromaRatio = stdC / Math.max(8, stdL);
  const useOpponent = !isMonochrome && stdC >= 24 && chromaRatio >= 0.38;
  const opponentWeight = useOpponent
    ? Math.max(0.35, Math.min(0.65, 0.35 + 0.3 * Math.min(1, chromaRatio)))
    : 0;

  return {
    chromaContrast: Number(stdC.toFixed(3)),
    lumaContrast: Number(stdL.toFixed(3)),
    opponentWeight: Number(opponentWeight.toFixed(3)),
    useOpponent,
    resolvedMode: useOpponent ? 'yellow_black_opponent' : 'luminance',
  };
}

/**
 * Tile-based Contrast-Limited Adaptive Histogram Equalization (CLAHE) on a Float32Array [0..255]
 * scalar image. Uses bilinear CDF blending across adjacent tiles to avoid block seams.
 */
export function applyClaheLocalContrast(
  input: Float32Array,
  width: number,
  height: number,
  clipLimit: number = 2.5,
  tileSize: number = 32
): Float32Array {
  const n = width * height;
  if (n === 0 || width < 8 || height < 8) {
    return new Float32Array(input);
  }

  const safeTile = Math.max(16, Math.min(128, Math.round(tileSize)));
  const tilesX = Math.max(2, Math.min(16, Math.round(width / safeTile)));
  const tilesY = Math.max(2, Math.min(16, Math.round(height / safeTile)));
  const tileW = width / tilesX;
  const tileH = height / tilesY;
  const bins = 64;
  const binScale = (bins - 1) / 255;

  const cdfs: Float32Array[] = new Array<Float32Array>(tilesX * tilesY);

  for (let ty = 0; ty < tilesY; ty++) {
    const yStart = Math.floor(ty * tileH);
    const yEnd = ty === tilesY - 1 ? height : Math.floor((ty + 1) * tileH);
    for (let tx = 0; tx < tilesX; tx++) {
      const xStart = Math.floor(tx * tileW);
      const xEnd = tx === tilesX - 1 ? width : Math.floor((tx + 1) * tileW);

      const hist = new Float32Array(bins);
      let tileCount = 0;
      for (let y = yStart; y < yEnd; y++) {
        const rowOff = y * width;
        for (let x = xStart; x < xEnd; x++) {
          const v = Math.max(0, Math.min(255, input[rowOff + x]));
          const b = Math.min(bins - 1, Math.floor(v * binScale + 0.5));
          hist[b] += 1;
          tileCount += 1;
        }
      }

      if (tileCount === 0) {
        const identity = new Float32Array(bins);
        for (let b = 0; b < bins; b++) identity[b] = (b / (bins - 1)) * 255;
        cdfs[ty * tilesX + tx] = identity;
        continue;
      }

      const maxBinCount = Math.max(1, (clipLimit * tileCount) / bins);
      let excess = 0;
      for (let b = 0; b < bins; b++) {
        if (hist[b] > maxBinCount) {
          excess += hist[b] - maxBinCount;
          hist[b] = maxBinCount;
        }
      }
      const redist = excess / bins;
      for (let b = 0; b < bins; b++) {
        hist[b] += redist;
      }

      const cdf = new Float32Array(bins);
      let acc = 0;
      for (let b = 0; b < bins; b++) {
        acc += hist[b];
        cdf[b] = (acc / tileCount) * 255;
      }
      cdfs[ty * tilesX + tx] = cdf;
    }
  }

  const out = new Float32Array(n);
  for (let y = 0; y < height; y++) {
    const fy = (y + 0.5) / tileH - 0.5;
    const ty0 = Math.max(0, Math.min(tilesY - 1, Math.floor(fy)));
    const ty1 = Math.max(0, Math.min(tilesY - 1, ty0 + 1));
    const wy = Math.max(0, Math.min(1, fy - ty0));
    const rowOff = y * width;

    for (let x = 0; x < width; x++) {
      const fx = (x + 0.5) / tileW - 0.5;
      const tx0 = Math.max(0, Math.min(tilesX - 1, Math.floor(fx)));
      const tx1 = Math.max(0, Math.min(tilesX - 1, tx0 + 1));
      const wx = Math.max(0, Math.min(1, fx - tx0));

      const v = Math.max(0, Math.min(255, input[rowOff + x]));
      const bPos = v * binScale;
      const b0 = Math.min(bins - 1, Math.floor(bPos));
      const b1 = Math.min(bins - 1, b0 + 1);
      const bf = bPos - b0;

      const sampleCdf = (cdf: Float32Array): number => cdf[b0] * (1 - bf) + cdf[b1] * bf;

      const c00 = sampleCdf(cdfs[ty0 * tilesX + tx0]);
      const c10 = sampleCdf(cdfs[ty0 * tilesX + tx1]);
      const c01 = sampleCdf(cdfs[ty1 * tilesX + tx0]);
      const c11 = sampleCdf(cdfs[ty1 * tilesX + tx1]);

      const eq =
        c00 * (1 - wx) * (1 - wy) +
        c10 * wx * (1 - wy) +
        c01 * (1 - wx) * wy +
        c11 * wx * wy;
      // Blend 75% equalized + 25% original to preserve smooth gradient linearity around X-junctions
      out[rowOff + x] = 0.75 * eq + 0.25 * v;
    }
  }

  return out;
}

/**
 * Extracts a single-channel tracking scalar field from RGBA or raw monochrome luminance according
 * to the dual-channel preprocessing mode (`auto`, `luminance`, `yellow_black_opponent`) + optional CLAHE.
 */
export function preprocessFrameToScalarField(
  rgba: Uint8ClampedArray | null,
  rawLuma: Float32Array | null,
  width: number,
  height: number,
  options: PreprocessingOptions,
  lockedChroma?: ChromaticityAnalysis
): Float32Array {
  const n = width * height;
  const resolvedUseOpponent =
    options.mode === 'yellow_black_opponent'
      ? Boolean(rgba && rgba.length >= n * 4)
      : options.mode === 'auto'
        ? Boolean(rgba && rgba.length >= n * 4 && lockedChroma?.useOpponent)
        : false;

  let base: Float32Array;
  if (!resolvedUseOpponent && rawLuma && rawLuma.length === n) {
    // Preserve full 10/12/16-bit raw camera luma untouched by display tone-mapping
    base = options.enableClahe ? new Float32Array(rawLuma) : rawLuma;
  } else if (rgba && rgba.length >= n * 4) {
    base = new Float32Array(n);
    const wOpp = resolvedUseOpponent
      ? options.mode === 'yellow_black_opponent'
        ? 0.58
        : lockedChroma?.opponentWeight ?? 0.5
      : 0;
    const wLum = 1 - wOpp;

    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (wOpp > 0) {
        // Yellow-minus-blue opponent signal C = 0.5*(R+G) - B in [-255, +255], mapped cleanly into [0, 255]
        const opp = Math.max(0, Math.min(255, 0.5 * (r + g) - b));
        base[i] = wLum * lum + wOpp * opp;
      } else {
        base[i] = lum;
      }
    }
  } else if (rawLuma && rawLuma.length === n) {
    base = rawLuma;
  } else {
    base = new Float32Array(n);
  }

  if (options.enableClahe) {
    return applyClaheLocalContrast(
      base,
      width,
      height,
      options.claheClipLimit ?? 2.5,
      options.claheTileSize ?? 32
    );
  }

  return base;
}

/**
 * Creates a 6-state 2D Constant-Acceleration Kalman tracker initialized at (x0, y0).
 */
export function createKalman2D(x0: number, y0: number, startFrame: number = 0): Kalman2DState {
  const init1D = (pos: number): Kalman1DState => ({
    pos,
    vel: 0,
    acc: 0,
    p00: 0.25,
    p01: 0,
    p02: 0,
    p11: 25.0,
    p12: 0,
    p22: 4.0,
  });
  return {
    x: init1D(x0),
    y: init1D(y0),
    initialized: true,
    updatesCount: 1,
    lastFrame: startFrame,
  };
}

function predictKalman1D(s: Kalman1DState, dt: number, processAccVar: number): Kalman1DState {
  const dt2 = dt * dt;
  const halfDt2 = 0.5 * dt2;
  const pos = s.pos + s.vel * dt + s.acc * halfDt2;
  const vel = s.vel + s.acc * dt;
  const acc = s.acc;

  // F * P * F^T where F = [[1, dt, 0.5*dt^2], [0, 1, dt], [0, 0, 1]]
  const fp00 = s.p00 + dt * s.p01 + halfDt2 * s.p02;
  const fp01 = s.p01 + dt * s.p11 + halfDt2 * s.p12;
  const fp02 = s.p02 + dt * s.p12 + halfDt2 * s.p22;

  const fp10 = s.p01 + dt * s.p02;
  const fp11 = s.p11 + dt * s.p12;
  const fp12 = s.p12 + dt * s.p22;

  const fp20 = s.p02;
  const fp21 = s.p12;
  const fp22 = s.p22;

  // White-noise jerk process covariance Q = sigma_j^2 * [[dt^5/20, dt^4/8, dt^3/6], ...]
  const qPos = processAccVar * Math.max(0.05, 0.25 * dt2 * dt2);
  const qVel = processAccVar * Math.max(0.1, dt2);
  const qAcc = processAccVar * Math.max(0.15, Math.abs(dt));

  const p00 = fp00 + dt * fp01 + halfDt2 * fp02 + qPos;
  const p01 = fp01 + dt * fp02;
  const p02 = fp02;
  const p11 = fp11 + dt * fp12 + qVel;
  const p12 = fp12;
  const p22 = fp22 + qAcc;

  // Enforce strict symmetry/positive floor
  void fp10;
  void fp20;
  void fp21;
  return {
    pos,
    vel,
    acc,
    p00: Math.max(1e-4, p00),
    p01,
    p02,
    p11: Math.max(1e-4, p11),
    p12,
    p22: Math.max(1e-4, p22),
  };
}

function updateKalman1D(s: Kalman1DState, z: number, measVar: number): Kalman1DState {
  const yInnov = z - s.pos;
  const S = s.p00 + Math.max(1e-4, measVar);
  const k0 = s.p00 / S;
  const k1 = s.p01 / S;
  const k2 = s.p02 / S;

  const pos = s.pos + k0 * yInnov;
  const vel = s.vel + k1 * yInnov;
  const acc = s.acc + k2 * yInnov;

  // Joseph-stabilized / standard symmetric update (I - K H) P
  const p00 = Math.max(1e-4, (1 - k0) * s.p00);
  const p01 = (1 - k0) * s.p01;
  const p02 = (1 - k0) * s.p02;
  const p11 = Math.max(1e-4, s.p11 - k1 * s.p01);
  const p12 = s.p12 - k1 * s.p02;
  const p22 = Math.max(1e-4, s.p22 - k2 * s.p02);

  return { pos, vel, acc, p00, p01, p02, p11, p12, p22 };
}

/**
 * Predicts target position and covariance ahead by `dtFrames` frames (positive for forward,
 * negative for backward tracking).
 */
export function predictKalman2D(
  state: Kalman2DState,
  dtFrames: number,
  processAccVar: number = 0.35
): Kalman2DState {
  const dt = Number.isFinite(dtFrames) && Math.abs(dtFrames) > 1e-6 ? dtFrames : 1;
  return {
    x: predictKalman1D(state.x, dt, processAccVar),
    y: predictKalman1D(state.y, dt, processAccVar),
    initialized: state.initialized,
    updatesCount: state.updatesCount,
    lastFrame: state.lastFrame,
  };
}

/**
 * Updates the 2D Constant-Acceleration Kalman state with a verified sub-pixel observation.
 * Applies conservative velocity damping during the first 2 updates so initial seed click jitter
 * or hand-release transients never fling the predicted search gate off-target.
 */
export function updateKalman2D(
  predicted: Kalman2DState,
  measX: number,
  measY: number,
  frameIndex: number,
  measNoisePx: number = 0.15
): Kalman2DState {
  const measVar = Math.max(0.0025, measNoisePx * measNoisePx);
  const nextX = updateKalman1D(predicted.x, measX, measVar);
  const nextY = updateKalman1D(predicted.y, measY, measVar);
  if (predicted.updatesCount < 2) {
    // First transition (frame 0 -> 1): damp velocity slightly and keep acceleration 0 until 2 deltas are observed
    nextX.vel *= 0.75;
    nextY.vel *= 0.75;
    nextX.acc = 0;
    nextY.acc = 0;
  } else if (predicted.updatesCount === 2) {
    // Second transition: gently damp initial acceleration impulse
    nextX.acc *= 0.5;
    nextY.acc *= 0.5;
  }
  return {
    x: nextX,
    y: nextY,
    initialized: true,
    updatesCount: predicted.updatesCount + 1,
    lastFrame: frameIndex,
  };
}

/**
 * Resets the Kalman predictor cleanly on an operator manual seed override (preserving gently damped
 * velocity when stepping sequentially, or zeroing acceleration so it never overshoots).
 */
export function resetKalman2DAtManualSeed(
  state: Kalman2DState | null,
  x: number,
  y: number,
  frameIndex: number
): Kalman2DState {
  const fresh = createKalman2D(x, y, frameIndex);
  if (state && state.initialized && frameIndex !== state.lastFrame) {
    const dt = frameIndex - state.lastFrame;
    if (Math.abs(dt) <= 3) {
      fresh.x.vel = Math.max(-40, Math.min(40, (x - state.x.pos) / dt));
      fresh.y.vel = Math.max(-40, Math.min(40, (y - state.y.pos) / dt));
    }
  }
  return fresh;
}

/**
 * Computes a dynamic search gate radius from the operator's base search radius, Kalman position
 * uncertainty sigma, and any consecutive occluded/missed frames.
 */
export function computeDynamicSearchRadius(
  baseSearchRadius: number,
  predicted: Kalman2DState,
  consecutiveMisses: number
): number {
  const sigmaPos = Math.sqrt(Math.max(predicted.x.p00, predicted.y.p00));
  const uncertaintyPad = Math.min(48, Math.round(2.5 * sigmaPos));
  const missFactor = 1 + 0.35 * Math.min(5, Math.max(0, consecutiveMisses));
  return Math.max(8, Math.min(180, Math.round((baseSearchRadius + uncertaintyPad) * missFactor)));
}

/**
 * Downsamples a single-channel image by 2x using a clean 2x2 box average (pyramid level 1).
 */
export function downsample2x(
  field: Float32Array,
  width: number,
  height: number
): { data: Float32Array; width: number; height: number } {
  const dw = Math.max(1, Math.floor(width / 2));
  const dh = Math.max(1, Math.floor(height / 2));
  const out = new Float32Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const sy0 = y * 2;
    const sy1 = Math.min(height - 1, sy0 + 1);
    const r0 = sy0 * width;
    const r1 = sy1 * width;
    const dstRow = y * dw;
    for (let x = 0; x < dw; x++) {
      const sx0 = x * 2;
      const sx1 = Math.min(width - 1, sx0 + 1);
      out[dstRow + x] =
        0.25 * (field[r0 + sx0] + field[r0 + sx1] + field[r1 + sx0] + field[r1 + sx1]);
    }
  }
  return { data: out, width: dw, height: dh };
}

/**
 * Builds a circularly masked canonical template patch around (cx, cy) with zero-mean L2 norm.
 */
export function buildCanonicalTemplate(
  field: Float32Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radiusPx: number,
  orientationRad: number,
  chromaticity: ChromaticityAnalysis
): CanonicalQuadrantTemplate {
  const safeR = Math.max(4, Math.min(36, Math.round(radiusPx)));
  const size = 2 * safeR + 1;
  const data = new Float32Array(size * size);
  const rSq = safeR * safeR + 0.25;

  let sum = 0;
  let count = 0;
  for (let dy = -safeR; dy <= safeR; dy++) {
    for (let dx = -safeR; dx <= safeR; dx++) {
      const val = sampleFieldBicubic(field, width, height, cx + dx, cy + dy);
      data[(dy + safeR) * size + (dx + safeR)] = val;
      if (dx * dx + dy * dy <= rSq) {
        sum += val;
        count += 1;
      }
    }
  }
  const mean = count > 0 ? sum / count : 0;
  let sq = 0;
  for (let dy = -safeR; dy <= safeR; dy++) {
    for (let dx = -safeR; dx <= safeR; dx++) {
      if (dx * dx + dy * dy > rSq) continue;
      const d = data[(dy + safeR) * size + (dx + safeR)] - mean;
      sq += d * d;
    }
  }

  // Measure quadrant polarity sign relative to orientationRad (for 180-deg vs 90-deg ambiguity guard)
  const sampleDist = Math.max(2.5, safeR * 0.55);
  const q0 = sampleFieldBilinear(
    field,
    width,
    height,
    cx + Math.cos(orientationRad + Math.PI * 0.25) * sampleDist,
    cy + Math.sin(orientationRad + Math.PI * 0.25) * sampleDist
  );
  const q1 = sampleFieldBilinear(
    field,
    width,
    height,
    cx + Math.cos(orientationRad + Math.PI * 0.75) * sampleDist,
    cy + Math.sin(orientationRad + Math.PI * 0.75) * sampleDist
  );
  const polaritySign = q0 >= q1 ? 1 : -1;

  return {
    width: size,
    height: size,
    radius: safeR,
    data,
    mean,
    stdDev: sq > 0 ? Math.sqrt(sq) : 0,
    orientationRad,
    polaritySign,
    chromaticity,
  };
}

/**
 * Evaluates circularly-masked ZNCC between a canonical template and a target field at (candU, candV)
 * with rotation `deltaAngleRad` and scale factor `scaleFactor` (e.g. 0.85..1.15).
 */
export function evaluateTransformedZNCC(
  template: CanonicalQuadrantTemplate,
  field: Float32Array,
  width: number,
  height: number,
  candU: number,
  candV: number,
  deltaAngleRad: number = 0,
  scaleFactor: number = 1.0,
  step: number = 1
): number {
  if (!Number.isFinite(template.stdDev) || template.stdDev < MIN_STDDEV) {
    return 0;
  }
  const r = template.radius;
  const rSq = r * r + 0.25;
  const cosA = Math.cos(deltaAngleRad) * scaleFactor;
  const sinA = Math.sin(deltaAngleRad) * scaleFactor;
  const size = template.width;
  const inc = Math.max(1, Math.round(step));

  let sumT = 0;
  let sumI = 0;
  let sumT2 = 0;
  let sumI2 = 0;
  let sumTI = 0;
  let count = 0;

  for (let dy = -r; dy <= r; dy += inc) {
    const rowOff = (dy + r) * size;
    for (let dx = -r; dx <= r; dx += inc) {
      if (dx * dx + dy * dy > rSq) continue;
      const tVal = template.data[rowOff + (dx + r)];
      const rx = dx * cosA - dy * sinA;
      const ry = dx * sinA + dy * cosA;
      const iVal = sampleFieldBilinear(field, width, height, candU + rx, candV + ry);
      sumT += tVal;
      sumI += iVal;
      sumT2 += tVal * tVal;
      sumI2 += iVal * iVal;
      sumTI += tVal * iVal;
      count += 1;
    }
  }

  if (count < 9) return 0;
  const invN = 1 / count;
  const varT = sumT2 - sumT * sumT * invN;
  const varI = sumI2 - sumI * sumI * invN;
  if (varT < 1e-8 || varI < 1e-8) return 0;
  const cov = sumTI - sumT * sumI * invN;
  const score = cov / Math.sqrt(varT * varI);
  if (!Number.isFinite(score)) return 0;
  return Math.max(-1, Math.min(1, score));
}

/**
 * Computes Peak-to-Sidelobe Ratio (PSR = (peak - mean_sidelobe) / std_sidelobe) over a 2D correlation
 * response grid, excluding a local neighborhood around the peak.
 */
export function computePeakToSidelobeRatio(
  grid: Float32Array,
  gridW: number,
  gridH: number,
  peakGx: number,
  peakGy: number,
  exclRadius: number = 3
): number {
  if (gridW <= 0 || gridH <= 0) return 0;
  const peakIdx = peakGy * gridW + peakGx;
  const peak = grid[peakIdx];
  if (!Number.isFinite(peak)) return 0;

  let sum = 0;
  let sumSq = 0;
  let count = 0;

  for (let gy = 0; gy < gridH; gy++) {
    const dy = Math.abs(gy - peakGy);
    const rowOff = gy * gridW;
    for (let gx = 0; gx < gridW; gx++) {
      if (dy <= exclRadius && Math.abs(gx - peakGx) <= exclRadius) continue;
      const v = grid[rowOff + gx];
      if (!Number.isFinite(v)) continue;
      sum += v;
      sumSq += v * v;
      count += 1;
    }
  }

  if (count < 4) {
    return peak > 0 ? peak * 10 : 0;
  }
  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);
  const std = Math.sqrt(variance);
  if (std < 1e-4) {
    return peak > mean ? 25 : 0;
  }
  const psr = (peak - mean) / std;
  return Number.isFinite(psr) ? Math.max(0, Math.min(50, psr)) : 0;
}

/**
 * Separable Gaussian smoothing on a rectangular sub-patch extracted from `field`.
 */
function extractSmoothedPatch(
  field: Float32Array,
  width: number,
  height: number,
  centerX: number,
  centerY: number,
  halfW: number,
  sigma: number
): { patch: Float32Array; size: number; originX: number; originY: number } {
  const kRad = Math.max(1, Math.min(6, Math.ceil(sigma * 2.5)));
  const kernel = new Float32Array(2 * kRad + 1);
  let kSum = 0;
  const inv2Sig2 = 1 / (2 * sigma * sigma);
  for (let k = -kRad; k <= kRad; k++) {
    const w = Math.exp(-(k * k) * inv2Sig2);
    kernel[k + kRad] = w;
    kSum += w;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= kSum;

  const size = 2 * halfW + 1;
  const padSize = size + 2 * kRad;
  const originX = Math.round(centerX) - halfW;
  const originY = Math.round(centerY) - halfW;

  const raw = new Float32Array(padSize * padSize);
  for (let py = 0; py < padSize; py++) {
    const iy = Math.max(0, Math.min(height - 1, originY - kRad + py));
    const rowOff = iy * width;
    const dstOff = py * padSize;
    for (let px = 0; px < padSize; px++) {
      const ix = Math.max(0, Math.min(width - 1, originX - kRad + px));
      raw[dstOff + px] = field[rowOff + ix];
    }
  }

  // Horizontal pass
  const tmp = new Float32Array(padSize * size);
  for (let py = 0; py < padSize; py++) {
    const srcOff = py * padSize;
    const dstOff = py * size;
    for (let x = 0; x < size; x++) {
      let acc = 0;
      for (let k = -kRad; k <= kRad; k++) {
        acc += raw[srcOff + x + kRad + k] * kernel[k + kRad];
      }
      tmp[dstOff + x] = acc;
    }
  }

  // Vertical pass
  const patch = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const dstOff = y * size;
    for (let x = 0; x < size; x++) {
      let acc = 0;
      for (let k = -kRad; k <= kRad; k++) {
        acc += tmp[(y + kRad + k) * size + x] * kernel[k + kRad];
      }
      patch[dstOff + x] = acc;
    }
  }

  return { patch, size, originX, originY };
}

/**
 * Solves a dense 6x6 symmetric positive-definite / general linear system A * x = b
 * using Gaussian elimination with partial pivoting. Returns null if singular.
 */
function solveLinear6x6(A: Float64Array, b: Float64Array): Float64Array | null {
  const n = 6;
  const M = new Float64Array(n * (n + 1));
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      M[r * (n + 1) + c] = A[r * n + c];
    }
    M[r * (n + 1) + n] = b[r];
  }

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col * (n + 1) + col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r * (n + 1) + col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = r;
      }
    }
    if (!Number.isFinite(maxVal) || maxVal < 1e-12) {
      return null;
    }
    if (pivotRow !== col) {
      for (let c = col; c <= n; c++) {
        const tmp = M[col * (n + 1) + c];
        M[col * (n + 1) + c] = M[pivotRow * (n + 1) + c];
        M[pivotRow * (n + 1) + c] = tmp;
      }
    }
    const diag = M[col * (n + 1) + col];
    for (let r = col + 1; r < n; r++) {
      const factor = M[r * (n + 1) + col] / diag;
      for (let c = col; c <= n; c++) {
        M[r * (n + 1) + c] -= factor * M[col * (n + 1) + c];
      }
    }
  }

  const x = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let sum = M[r * (n + 1) + n];
    for (let c = r + 1; c < n; c++) {
      sum -= M[r * (n + 1) + c] * x[c];
    }
    x[r] = sum / M[r * (n + 1) + r];
    if (!Number.isFinite(x[r])) return null;
  }
  return x;
}

/**
 * Core Hyperbolic Saddle-Point Sub-Pixel Detector for 2x2 Quadrant X-Junctions:
 * 1. Scale-adaptive Gaussian smoothing (sigma in [0.85, 2.0] px).
 * 2. Hessian saddle response S = f_xy^2 - f_xx*f_yy - k*(f_xx + f_yy)^2 verifying det(H) < 0.
 * 3. Iteratively re-centered Gaussian-weighted 2D quadratic surface fit:
 *      I(x, y) = a*x^2 + b*x*y + c*y^2 + d*x + e*y + f
 *    solving [2a b; b 2c][dx; dy] = [-d; -e] with hyperbolic stability guard 4ac - b^2 < 0.
 */
export function refineHyperbolicSaddleCenter(
  field: Float32Array,
  width: number,
  height: number,
  coarseU: number,
  coarseV: number,
  markerRadiusPx: number
): SaddleRefinementResult {
  const sigma = Math.max(0.85, Math.min(2.0, markerRadiusPx * 0.095));
  const searchHalf = Math.max(3, Math.min(6, Math.round(markerRadiusPx * 0.3)));
  const fitHalf = Math.max(2, Math.min(4, Math.round(sigma * 1.85)));
  const patchHalf = searchHalf + fitHalf + 3;

  const { patch, size, originX, originY } = extractSmoothedPatch(
    field,
    width,
    height,
    coarseU,
    coarseV,
    patchHalf,
    sigma
  );

  // Measure local contrast scale for normalizing saddle score
  let pMin = Infinity;
  let pMax = -Infinity;
  for (let i = 0; i < patch.length; i++) {
    if (patch[i] < pMin) pMin = patch[i];
    if (patch[i] > pMax) pMax = patch[i];
  }
  const contrastSpan = Math.max(1e-3, pMax - pMin);
  if (contrastSpan < 6) {
    return {
      valid: false,
      u: coarseU,
      v: coarseV,
      saddleScore: 0,
      angleRad: 0,
      residualRms: 999,
      determinantH: 0,
      sigmaPx: sigma,
    };
  }

  // Step 1: Evaluate Hessian saddle response S = f_xy^2 - f_xx*f_yy - k*(f_xx + f_yy)^2
  const kTrace = 0.04;
  let bestS = -Infinity;
  let bestLx = patchHalf;
  let bestLy = patchHalf;
  let bestDetH = 0;

  const minL = patchHalf - searchHalf;
  const maxL = patchHalf + searchHalf;

  for (let ly = minL; ly <= maxL; ly++) {
    for (let lx = minL; lx <= maxL; lx++) {
      const idx = ly * size + lx;
      const cVal = patch[idx];
      const fxx = patch[idx - 1] - 2 * cVal + patch[idx + 1];
      const fyy = patch[idx - size] - 2 * cVal + patch[idx + size];
      const fxy =
        0.25 *
        (patch[idx + size + 1] -
          patch[idx + size - 1] -
          patch[idx - size + 1] +
          patch[idx - size - 1]);
      const detH = fxx * fyy - fxy * fxy;
      const trace = fxx + fyy;
      const S = -detH - kTrace * trace * trace;
      // Mild centrality tie-breaker prevents locking onto background edge noise
      const distSq = (lx - patchHalf) * (lx - patchHalf) + (ly - patchHalf) * (ly - patchHalf);
      const weightedS = S * Math.exp(-distSq / (2 * searchHalf * searchHalf + 1));

      if (detH < 0 && weightedS > bestS) {
        bestS = weightedS;
        bestLx = lx;
        bestLy = ly;
        bestDetH = detH;
      }
    }
  }

  if (!Number.isFinite(bestS) || bestS <= 0 || bestDetH >= 0) {
    return {
      valid: false,
      u: coarseU,
      v: coarseV,
      saddleScore: 0,
      angleRad: 0,
      residualRms: 999,
      determinantH: bestDetH,
      sigmaPx: sigma,
    };
  }

  // Step 2: Iteratively re-centered Gaussian-weighted 2D quadratic surface fit around the saddle
  let curLx = bestLx;
  let curLy = bestLy;
  let finalA = 0;
  let finalB = 0;
  let finalC = 0;
  let finalDet = 0;
  let finalRms = 999;
  let converged = false;

  const weightSigma = Math.max(1.2, sigma * 1.25);
  const inv2WSig2 = 1 / (2 * weightSigma * weightSigma);
  const A = new Float64Array(36);
  const bVec = new Float64Array(6);

  for (let iter = 0; iter < 4; iter++) {
    A.fill(0);
    bVec.fill(0);

    for (let dy = -fitHalf; dy <= fitHalf; dy++) {
      for (let dx = -fitHalf; dx <= fitHalf; dx++) {
        const sx = curLx + dx;
        const sy = curLy + dy;
        if (sx < 1 || sx > size - 2 || sy < 1 || sy > size - 2) continue;
        const val = sampleFieldBicubic(patch, size, size, sx, sy);
        const w = Math.exp(-(dx * dx + dy * dy) * inv2WSig2);
        const phi0 = dx * dx;
        const phi1 = dx * dy;
        const phi2 = dy * dy;
        const phi3 = dx;
        const phi4 = dy;
        const phi5 = 1;
        const phi = [phi0, phi1, phi2, phi3, phi4, phi5];

        for (let r = 0; r < 6; r++) {
          const wr = w * phi[r];
          bVec[r] += wr * val;
          for (let c = 0; c < 6; c++) {
            A[r * 6 + c] += wr * phi[c];
          }
        }
      }
    }

    const coeffs = solveLinear6x6(A, bVec);
    if (!coeffs) {
      converged = false;
      break;
    }

    const a = coeffs[0];
    const b = coeffs[1];
    const c = coeffs[2];
    const d = coeffs[3];
    const e = coeffs[4];
    const f0 = coeffs[5];

    // Stability guard: true hyperbolic saddle requires det(H) = 4ac - b^2 < 0
    const det = 4 * a * c - b * b;
    if (!Number.isFinite(det) || det >= -1e-6) {
      converged = false;
      break;
    }

    // Solve [2a b; b 2c][dx; dy] = [-d; -e]
    const stepX = (-2 * c * d + b * e) / det;
    const stepY = (b * d - 2 * a * e) / det;
    const stepNorm = Math.hypot(stepX, stepY);

    if (!Number.isFinite(stepNorm) || stepNorm > 2.2) {
      converged = false;
      break;
    }

    curLx += stepX;
    curLy += stepY;
    finalA = a;
    finalB = b;
    finalC = c;
    finalDet = det;
    converged = true;

    // Compute normalized surface fit residual RMS on final or near-converged step
    let errSq = 0;
    let wSum = 0;
    for (let dy = -fitHalf; dy <= fitHalf; dy++) {
      for (let dx = -fitHalf; dx <= fitHalf; dx++) {
        const sx = curLx + dx;
        const sy = curLy + dy;
        if (sx < 1 || sx > size - 2 || sy < 1 || sy > size - 2) continue;
        const val = sampleFieldBicubic(patch, size, size, sx, sy);
        const pred = a * dx * dx + b * dx * dy + c * dy * dy + d * dx + e * dy + f0;
        const w = Math.exp(-(dx * dx + dy * dy) * inv2WSig2);
        const diff = val - pred;
        errSq += w * diff * diff;
        wSum += w;
      }
    }
    finalRms = wSum > 0 ? Math.sqrt(errSq / wSum) / contrastSpan : 999;

    if (stepNorm < 1e-4) {
      break;
    }
  }

  const finalU = originX + curLx;
  const finalV = originY + curLy;
  const totalShift = Math.hypot(finalU - (originX + bestLx), finalV - (originY + bestLy));
  if (!converged || totalShift > 2.5 || !Number.isFinite(finalU) || !Number.isFinite(finalV)) {
    return {
      valid: false,
      u: coarseU,
      v: coarseV,
      saddleScore: 0,
      angleRad: 0,
      residualRms: 999,
      determinantH: finalDet,
      sigmaPx: sigma,
    };
  }

  // Normalized saddle quality score in [0, 1]: ratio of hyperbolic curvature to intensity contrast
  // For an ideal 2x2 step X-junction smoothed with sigma, sqrt(-detH) scales with contrast / (pi * sigma^2)
  const expectedCurv = contrastSpan / (Math.PI * sigma * sigma);
  const rawStrength = Math.sqrt(Math.max(0, -finalDet)) / Math.max(1e-3, expectedCurv * 0.85);
  const tracePenalty = Math.abs(finalA + finalC) / Math.max(1e-5, Math.sqrt(Math.max(0, -finalDet)));
  const saddleScore = Math.max(
    0,
    Math.min(1, rawStrength * Math.exp(-0.35 * tracePenalty) * Math.exp(-1.5 * finalRms))
  );

  // Extract divider orientation angle from saddle principal axes (shifted by 45 deg to align with zero-crossing lines)
  // Principal axis angle of [[2a, b], [b, 2c]] is 0.5 * atan2(b, a - c); zero-crossing divider lines sit at +/- 45 deg
  const principalAngle = 0.5 * Math.atan2(finalB, finalA - finalC);
  let dividerAngle = principalAngle + Math.PI * 0.25;
  while (dividerAngle < 0) dividerAngle += Math.PI;
  while (dividerAngle >= Math.PI) dividerAngle -= Math.PI;

  return {
    valid: saddleScore >= 0.12,
    u: finalU,
    v: finalV,
    saddleScore: Number(saddleScore.toFixed(4)),
    angleRad: dividerAngle,
    residualRms: Number(finalRms.toFixed(5)),
    determinantH: finalDet,
    sigmaPx: sigma,
  };
}

/**
 * Measures quadrant intensity symmetry around (cx, cy) at radius 0.55*R along the 4 diagonal
 * quadrant interiors. Detects partial quadrant occlusion (e.g. 25% cover) where one of the two
 * bright quadrants or one of the two dark quadrants deviates strongly from its opposite twin.
 */
function measureQuadrantOcclusionAsymmetry(
  field: Float32Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radiusPx: number,
  angleRad: number
): number {
  const rSample = Math.max(3, radiusPx * 0.55);
  const vals: number[] = [];
  for (let q = 0; q < 4; q++) {
    const phi = angleRad + Math.PI * 0.25 + q * Math.PI * 0.5;
    vals.push(
      sampleFieldBilinear(field, width, height, cx + Math.cos(phi) * rSample, cy + Math.sin(phi) * rSample)
    );
  }
  const span = Math.max(1e-3, Math.max(...vals) - Math.min(...vals));
  // Opposite quadrants (0 & 2) and (1 & 3) should match on an unoccluded 2x2 marker
  const pairDiffA = Math.abs(vals[0] - vals[2]) / span;
  const pairDiffB = Math.abs(vals[1] - vals[3]) / span;
  return Math.max(pairDiffA, pairDiffB);
}

/**
 * Combines Stage 3A (Hyperbolic Saddle-Point Surface Fit) and Stage 3B (Weighted TLS Dual-Axis
 * Divider Line Intersection) with strict sanity-radius guarding and residual-variance selection.
 */
export function refineQuadrantCenterHybrid(
  field: Float32Array,
  width: number,
  height: number,
  coarseU: number,
  coarseV: number,
  markerRadiusPx: number,
  bicubicFallbackU: number,
  bicubicFallbackV: number
): QuadrantRefinementResult {
  const safeR = Math.max(5, Math.min(40, markerRadiusPx));
  const sanityRadius = Math.max(3.5, Math.min(10, safeR * 0.42));

  const saddle = refineHyperbolicSaddleCenter(field, width, height, coarseU, coarseV, safeR);
  const saddleWithinGate =
    saddle.valid && Math.hypot(saddle.u - coarseU, saddle.v - coarseV) <= sanityRadius;

  // Run dual-axis Huber-IRLS TLS line intersection starting from saddle (if valid) or coarse peak
  const tlsSeedU = saddleWithinGate ? saddle.u : coarseU;
  const tlsSeedV = saddleWithinGate ? saddle.v : coarseV;
  const tls = refineQuadrantBowtieCenter(field, width, height, tlsSeedU, tlsSeedV, safeR);
  const tlsWithinGate =
    Number.isFinite(tls.u) &&
    Number.isFinite(tls.v) &&
    tls.confidence >= 0.35 &&
    Math.hypot(tls.u - coarseU, tls.v - coarseV) <= sanityRadius;

  // Measure geometric residual proxy for TLS via angular orthogonality & confidence
  const tlsResidualPx = tlsWithinGate ? Math.max(0.015, (1 - tls.confidence) * 0.45) : 999;

  // Check for partial quadrant occlusion (e.g., 25% of sticker covered)
  const refAngle = tlsWithinGate ? tls.orientationRad : saddle.angleRad;
  const refU = tlsWithinGate ? tls.u : saddle.u;
  const refV = tlsWithinGate ? tls.v : saddle.v;
  const occlusionAsymmetry = measureQuadrantOcclusionAsymmetry(
    field,
    width,
    height,
    refU,
    refV,
    safeR,
    refAngle
  );

  // Align TLS line angle (4-fold / pi/2 periodic) to Hessian saddle angle (2-fold / pi periodic)
  // so quadrant polarity never flips by +/- 90 deg across frames.
  let alignedTlsAngle = tls.orientationRad;
  if (saddleWithinGate) {
    let diff = alignedTlsAngle - saddle.angleRad;
    while (diff > Math.PI * 0.25) diff -= Math.PI * 0.5;
    while (diff < -Math.PI * 0.25) diff += Math.PI * 0.5;
    alignedTlsAngle = saddle.angleRad + diff;
  }

  // Case 1: Both saddle and TLS are valid
  if (saddleWithinGate && tlsWithinGate) {
    const gapPx = Math.hypot(saddle.u - tls.u, saddle.v - tls.v);

    // Partial-occlusion recovery (e.g., 25% of one quadrant covered): TLS dual-axis divider
    // lines extend across the unoccluded arms and avoid local X-junction core bias.
    if (occlusionAsymmetry >= 0.32 && tls.confidence >= 0.45) {
      return {
        u: tls.u,
        v: tls.v,
        angleRad: alignedTlsAngle,
        angleDeg: Number((alignedTlsAngle * RAD_TO_DEG).toFixed(2)),
        saddleScore: saddle.saddleScore,
        confidence: Number(Math.max(tls.confidence, saddle.saddleScore).toFixed(4)),
        subpixelMethod: 'dual_axis_tls',
        saddleResult: saddle,
        tlsResidualPx,
      };
    }

    // Tight cross-check agreement on large markers (>= 14 px): 85% Hyperbolic Saddle + 15% TLS
    if (safeR >= 14 && gapPx <= 0.25 && tls.confidence >= 0.85) {
      const blendU = 0.85 * saddle.u + 0.15 * tls.u;
      const blendV = 0.85 * saddle.v + 0.15 * tls.v;
      return {
        u: blendU,
        v: blendV,
        angleRad: saddle.angleRad,
        angleDeg: Number((saddle.angleRad * RAD_TO_DEG).toFixed(2)),
        saddleScore: saddle.saddleScore,
        confidence: Number(Math.min(1, 0.55 * saddle.saddleScore + 0.45 * tls.confidence).toFixed(4)),
        subpixelMethod: 'saddle_tls_blend',
        saddleResult: saddle,
        tlsResidualPx,
      };
    }

    // Unoccluded marker: unbiased iteratively re-centered Hyperbolic Saddle surface fit
    if (saddle.saddleScore >= 0.35 || gapPx > 0.25) {
      return {
        u: saddle.u,
        v: saddle.v,
        angleRad: saddle.angleRad,
        angleDeg: Number((saddle.angleRad * RAD_TO_DEG).toFixed(2)),
        saddleScore: saddle.saddleScore,
        confidence: Number(Math.min(1, 0.65 * saddle.saddleScore + 0.35 * tls.confidence).toFixed(4)),
        subpixelMethod: 'saddle_quadratic',
        saddleResult: saddle,
        tlsResidualPx,
      };
    }

    return {
      u: tls.u,
      v: tls.v,
      angleRad: alignedTlsAngle,
      angleDeg: Number((alignedTlsAngle * RAD_TO_DEG).toFixed(2)),
      saddleScore: saddle.saddleScore,
      confidence: Number(tls.confidence.toFixed(4)),
      subpixelMethod: 'dual_axis_tls',
      saddleResult: saddle,
      tlsResidualPx,
    };
  }

  // Case 2: Only TLS succeeded inside sanity gate (common under severe 25% corner occlusion)
  if (tlsWithinGate) {
    return {
      u: tls.u,
      v: tls.v,
      angleRad: alignedTlsAngle,
      angleDeg: Number((alignedTlsAngle * RAD_TO_DEG).toFixed(2)),
      saddleScore: saddle.saddleScore,
      confidence: Number(tls.confidence.toFixed(4)),
      subpixelMethod: 'dual_axis_tls',
      saddleResult: saddle,
      tlsResidualPx,
    };
  }

  // Case 3: Only hyperbolic saddle succeeded inside sanity gate
  if (saddleWithinGate) {
    return {
      u: saddle.u,
      v: saddle.v,
      angleRad: saddle.angleRad,
      angleDeg: Number((saddle.angleRad * RAD_TO_DEG).toFixed(2)),
      saddleScore: saddle.saddleScore,
      confidence: Number(saddle.saddleScore.toFixed(4)),
      subpixelMethod: 'saddle_quadratic',
      saddleResult: saddle,
      tlsResidualPx,
    };
  }

  // Case 4: Both failed or exceeded sanity radius -> graceful fallback to bicubic/parabolic ZNCC peak
  return {
    u: bicubicFallbackU,
    v: bicubicFallbackV,
    angleRad: 0,
    angleDeg: 0,
    saddleScore: saddle.saddleScore,
    confidence: 0.35,
    subpixelMethod: 'zncc_bicubic',
    saddleResult: saddle,
    tlsResidualPx,
    warning: 'Saddle/line refinement outside sanity gate; fell back to ZNCC peak',
  };
}

/**
 * Refines a discrete 2D score grid peak at (peakGx, peakGy) to sub-pixel coordinates via
 * 2D quadratic peak fit on the 3x3 neighborhood (clamped strictly to [-0.5, +0.5] px).
 */
function refineScoreGridPeak2D(
  grid: Float32Array,
  gridW: number,
  gridH: number,
  peakGx: number,
  peakGy: number
): { du: number; dv: number } {
  if (peakGx <= 0 || peakGx >= gridW - 1 || peakGy <= 0 || peakGy >= gridH - 1) {
    return { du: 0, dv: 0 };
  }
  const c = grid[peakGy * gridW + peakGx];
  const l = grid[peakGy * gridW + peakGx - 1];
  const r = grid[peakGy * gridW + peakGx + 1];
  const u = grid[(peakGy - 1) * gridW + peakGx];
  const d = grid[(peakGy + 1) * gridW + peakGx];

  const denomX = 2 * (l - 2 * c + r);
  const denomY = 2 * (u - 2 * c + d);
  const du = denomX < -1e-9 ? Math.max(-0.5, Math.min(0.5, (l - r) / denomX)) : 0;
  const dv = denomY < -1e-9 ? Math.max(-0.5, Math.min(0.5, (u - d) / denomY)) : 0;
  return { du, dv };
}

/**
 * Stage 2: Multi-scale 2-level coarse-to-fine Pyramid ZNCC + Rotation-Invariant Bowtie Seeding +
 * PSR calculation + Optional Rotation & Scale Sweep (0.85x..1.15x).
 */
export function locateQuadrantCoarsePyramid(
  canonicalTemplate: CanonicalQuadrantTemplate,
  adaptedTemplate: CanonicalQuadrantTemplate | null,
  field: Float32Array,
  width: number,
  height: number,
  predU: number,
  predV: number,
  prevAngleRad: number,
  prevScale: number,
  searchRadius: number,
  config: QuadrantFrameTrackConfig
): PyramidMatchCandidate {
  const safeR = canonicalTemplate.radius;
  const sr = Math.max(4, Math.min(180, Math.round(searchRadius)));
  const border = Math.max(4, Math.min(safeR + 1, Math.floor(Math.min(width, height) * 0.25)));
  const minU = Math.max(border, Math.round(predU) - sr);
  const maxU = Math.min(width - border - 1, Math.round(predU) + sr);
  const minV = Math.max(border, Math.round(predV) - sr);
  const maxV = Math.min(height - border - 1, Math.round(predV) + sr);

  if (minU > maxU || minV > maxV) {
    return {
      u: predU,
      v: predV,
      zncc: 0,
      psr: 0,
      scale: prevScale,
      angleRad: prevAngleRad,
      bicubicU: predU,
      bicubicV: predV,
    };
  }

  const activeTemplate = adaptedTemplate ?? canonicalTemplate;
  const deltaAnglePrev = prevAngleRad - canonicalTemplate.orientationRad;
  const srLimit = sr + 0.5;
  const useMahalanobisGate =
    typeof config.kalmanSigmaX === 'number' &&
    Number.isFinite(config.kalmanSigmaX) &&
    config.kalmanSigmaX > 0 &&
    typeof config.kalmanSigmaY === 'number' &&
    Number.isFinite(config.kalmanSigmaY) &&
    config.kalmanSigmaY > 0;
  const sigmaX = useMahalanobisGate ? Math.max(1.5, config.kalmanSigmaX!) : sr;
  const sigmaY = useMahalanobisGate ? Math.max(1.5, config.kalmanSigmaY!) : sr;
  const maxMahal =
    typeof config.maxMahalanobisSigma === 'number' && Number.isFinite(config.maxMahalanobisSigma)
      ? Math.max(2.0, config.maxMahalanobisSigma)
      : 4.5;

  const isInsideMotionGate = (u: number, v: number, marginPx = 0): boolean => {
    const du = u - predU;
    const dv = v - predV;
    if (Math.hypot(du, dv) > srLimit + marginPx) return false;
    if (useMahalanobisGate) {
      const mDist = Math.hypot(du / sigmaX, dv / sigmaY);
      if (mDist > maxMahal + (marginPx > 0 ? 0.5 : 0)) return false;
    }
    return true;
  };

  // Step 1: Collect top spatial candidates via 2-level pyramid ZNCC AND rotation-invariant bowtie symmetry
  const candidates: Array<{ u: number; v: number; rank: number; angleRad: number }> = [];

  // Always seed the Kalman predicted location directly
  candidates.push({
    u: Math.max(minU, Math.min(maxU, Math.round(predU))),
    v: Math.max(minV, Math.min(maxV, Math.round(predV))),
    rank: 0,
    angleRad: prevAngleRad,
  });

  // 1A. Rotation-invariant bowtie symmetry sweep (strictly gated inside circular + Mahalanobis gate)
  const symStride = sr >= 32 ? 3 : sr >= 14 ? 2 : 1;
  const scaledR = Math.max(5, Math.min(36, Math.round(safeR * prevScale)));
  for (let v = minV; v <= maxV; v += symStride) {
    for (let u = minU; u <= maxU; u += symStride) {
      if (!isInsideMotionGate(u, v)) continue;
      const ev = evaluateBowtieSymmetryAtPoint(field, width, height, u, v, scaledR);
      if (ev.score >= 0.2) {
        const proximityBoost = Math.max(0, 1 - Math.hypot(u - predU, v - predV) / Math.max(1, sr)) * 0.12;
        candidates.push({ u, v, rank: ev.score + proximityBoost, angleRad: ev.orientationRad });
      }
    }
  }

  // 1B. Level-1 half-res pyramid ZNCC sweep (handles partial occlusion or strong motion blur where symmetry weakens)
  if (sr >= 10 && width >= 32 && height >= 32) {
    const halfImg = downsample2x(field, width, height);
    const halfTplData = downsample2x(activeTemplate.data, activeTemplate.width, activeTemplate.height);
    const halfTplR = Math.max(2, Math.floor(activeTemplate.radius / 2));
    const halfTpl = buildCanonicalTemplate(
      halfTplData.data,
      halfTplData.width,
      halfTplData.height,
      (halfTplData.width - 1) * 0.5,
      (halfTplData.height - 1) * 0.5,
      halfTplR,
      activeTemplate.orientationRad,
      activeTemplate.chromaticity
    );

    const hMinU = Math.max(halfTplR + 1, Math.floor(minU / 2));
    const hMaxU = Math.min(halfImg.width - halfTplR - 2, Math.ceil(maxU / 2));
    const hMinV = Math.max(halfTplR + 1, Math.floor(minV / 2));
    const hMaxV = Math.min(halfImg.height - halfTplR - 2, Math.ceil(maxV / 2));

    for (let hv = hMinV; hv <= hMaxV; hv++) {
      for (let hu = hMinU; hu <= hMaxU; hu++) {
        const fullU = Math.max(minU, Math.min(maxU, hu * 2));
        const fullV = Math.max(minV, Math.min(maxV, hv * 2));
        if (!isInsideMotionGate(fullU, fullV, 1.5)) continue;
        const z = evaluateTransformedZNCC(
          halfTpl,
          halfImg.data,
          halfImg.width,
          halfImg.height,
          hu,
          hv,
          deltaAnglePrev,
          prevScale,
          1
        );
        if (z >= 0.32) {
          const proximityBoost = Math.max(0, 1 - Math.hypot(fullU - predU, fullV - predV) / Math.max(1, sr)) * 0.1;
          candidates.push({
            u: fullU,
            v: fullV,
            rank: z * 0.95 + proximityBoost,
            angleRad: prevAngleRad,
          });
        }
      }
    }
  }

  // NMS: select up to 4 spatially distinct peaks
  candidates.sort((a, b) => b.rank - a.rank);
  const nmsDist = Math.max(4, Math.round(safeR * 0.45));
  const distinct: Array<{ u: number; v: number; rank: number; angleRad: number }> = [];
  for (const c of candidates) {
    if (!distinct.some((p) => Math.hypot(p.u - c.u, p.v - c.v) < nmsDist)) {
      distinct.push(c);
      if (distinct.length >= 4) break;
    }
  }

  // Step 2: Evaluate dense local ZNCC grid around top candidates & compute PSR
  let bestU = Math.max(minU, Math.min(maxU, Math.round(predU)));
  let bestV = Math.max(minV, Math.min(maxV, Math.round(predV)));
  let bestScore = -2;
  let bestAngle = prevAngleRad;
  let bestScale = prevScale;
  let bestPsr = 0;
  let bestBicubicU = predU;
  let bestBicubicV = predV;

  const evalStep = safeR >= 16 ? 2 : 1;
  const scalesToTest = config.enableScaleSweep
    ? [
        Math.max(0.75, prevScale * 0.9),
        prevScale,
        Math.min(1.3, prevScale * 1.1),
      ]
    : [1.0];

  for (const peak of distinct) {
    // Local bowtie orientation estimate at candidate
    const localEv = evaluateBowtieSymmetryAtPoint(field, width, height, peak.u, peak.v, scaledR);
    const angleHypotheses: number[] = [prevAngleRad];
    if (config.enableRotationSweep) {
      angleHypotheses.push(localEv.orientationRad, localEv.orientationRad + Math.PI * 0.5);
      // Also sweep +/-15 deg if large rotation delta is allowed and symmetry was weak
      if (localEv.score < 0.3 && config.maxRotationDeltaDeg >= 15) {
        angleHypotheses.push(
          prevAngleRad - 15 * DEG_TO_RAD,
          prevAngleRad + 15 * DEG_TO_RAD
        );
      }
    }

    let candBestAngle = prevAngleRad;
    let candBestScale = prevScale;
    let candBestScore = -2;

    for (const ang of angleHypotheses) {
      const dAng = ang - canonicalTemplate.orientationRad;
      for (const sc of scalesToTest) {
        const z0 = evaluateTransformedZNCC(
          activeTemplate,
          field,
          width,
          height,
          peak.u,
          peak.v,
          dAng,
          sc,
          evalStep
        );
        const zPi = evaluateTransformedZNCC(
          activeTemplate,
          field,
          width,
          height,
          peak.u,
          peak.v,
          dAng + Math.PI,
          sc,
          evalStep
        );
        const z = Math.max(z0, zPi);
        if (z > candBestScore) {
          candBestScore = z;
          candBestAngle = zPi > z0 ? ang + Math.PI : ang;
          candBestScale = sc;
        }
      }
    }

    // Build dense full-resolution response map around peak for exact integer lock & PSR
    const psrHalf = Math.max(7, Math.min(12, Math.round(sr * 0.45)));
    const gMinU = Math.max(minU, peak.u - psrHalf);
    const gMaxU = Math.min(maxU, peak.u + psrHalf);
    const gMinV = Math.max(minV, peak.v - psrHalf);
    const gMaxV = Math.min(maxV, peak.v + psrHalf);
    const gw = gMaxU - gMinU + 1;
    const gh = gMaxV - gMinV + 1;
    const grid = new Float32Array(gw * gh);

    let localBestZ = -2;
    let localPeakGx = 0;
    let localPeakGy = 0;
    const dAngBest = candBestAngle - canonicalTemplate.orientationRad;

    for (let gy = 0; gy < gh; gy++) {
      const y = gMinV + gy;
      const rowOff = gy * gw;
      for (let gx = 0; gx < gw; gx++) {
        const x = gMinU + gx;
        const z = evaluateTransformedZNCC(
          activeTemplate,
          field,
          width,
          height,
          x,
          y,
          dAngBest,
          candBestScale,
          evalStep
        );
        grid[rowOff + gx] = z;
        // Only allow peak selection strictly inside the circular + Kalman Mahalanobis motion gate
        if (isInsideMotionGate(x, y) && z > localBestZ) {
          localBestZ = z;
          localPeakGx = gx;
          localPeakGy = gy;
        }
      }
    }

    if (localBestZ < -1.5) continue;

    const psr = computePeakToSidelobeRatio(grid, gw, gh, localPeakGx, localPeakGy, 2);
    const candU = gMinU + localPeakGx;
    const candV = gMinV + localPeakGy;
    const euclidDist = Math.hypot(candU - predU, candV - predV);
    const distPenalty = (euclidDist / Math.max(1, sr)) * 0.16;
    const mahalPenalty = useMahalanobisGate
      ? Math.min(6, Math.hypot((candU - predU) / sigmaX, (candV - predV) / sigmaY)) * 0.025
      : 0;
    const rankScore = localBestZ + 0.015 * Math.min(12, psr) - distPenalty - mahalPenalty;

    if (rankScore > bestScore) {
      bestScore = rankScore;
      bestU = candU;
      bestV = candV;
      bestAngle = candBestAngle;
      bestScale = candBestScale;
      bestPsr = psr;
      const sub = refineScoreGridPeak2D(grid, gw, gh, localPeakGx, localPeakGy);
      bestBicubicU = bestU + sub.du;
      bestBicubicV = bestV + sub.dv;
    }
  }

  // Final full-resolution canonical verification at the winning peak
  const dAngFinal = bestAngle - canonicalTemplate.orientationRad;
  const canonicalZ0 = evaluateTransformedZNCC(
    canonicalTemplate,
    field,
    width,
    height,
    bestU,
    bestV,
    dAngFinal,
    bestScale,
    1
  );
  const canonicalZPi = evaluateTransformedZNCC(
    canonicalTemplate,
    field,
    width,
    height,
    bestU,
    bestV,
    dAngFinal + Math.PI,
    bestScale,
    1
  );
  const finalZncc = Math.max(canonicalZ0, canonicalZPi);

  return {
    u: bestU,
    v: bestV,
    zncc: Number(finalZncc.toFixed(4)),
    psr: Number(bestPsr.toFixed(3)),
    scale: bestScale,
    angleRad: canonicalZPi > canonicalZ0 ? bestAngle + Math.PI : bestAngle,
    bicubicU: bestBicubicU,
    bicubicV: bestBicubicV,
  };
}

/**
 * Adaptively blends a high-confidence matched patch into the secondary adapted template
 * ONLY when all anti-drift gates pass (canonical ZNCC >= 0.85, PSR >= 8, valid saddle, small jump).
 * Canonical t0 template is NEVER mutated.
 */
function adaptSecondaryTemplate(
  canonical: CanonicalQuadrantTemplate,
  currentAdapted: CanonicalQuadrantTemplate | null,
  field: Float32Array,
  width: number,
  height: number,
  u: number,
  v: number,
  angleRad: number,
  scaleFactor: number,
  alpha: number
): CanonicalQuadrantTemplate {
  const base = currentAdapted ?? canonical;
  const safeAlpha = Math.max(0.02, Math.min(0.25, alpha));
  const r = canonical.radius;
  const size = canonical.width;
  const rSq = r * r + 0.25;
  const dAng = angleRad - canonical.orientationRad;
  const cosA = Math.cos(dAng) * scaleFactor;
  const sinA = Math.sin(dAng) * scaleFactor;

  const blended = new Float32Array(size * size);
  let sum = 0;
  let count = 0;

  for (let dy = -r; dy <= r; dy++) {
    const rowOff = (dy + r) * size;
    for (let dx = -r; dx <= r; dx++) {
      const idx = rowOff + (dx + r);
      const rx = dx * cosA - dy * sinA;
      const ry = dx * sinA + dy * cosA;
      const sampled = sampleFieldBicubic(field, width, height, u + rx, v + ry);
      // Anchor pull (0.15 toward canonical t0) guarantees zero unbounded long-term drift
      const val =
        (1 - safeAlpha) * base.data[idx] +
        safeAlpha * (0.85 * sampled + 0.15 * canonical.data[idx]);
      blended[idx] = val;
      if (dx * dx + dy * dy <= rSq) {
        sum += val;
        count += 1;
      }
    }
  }

  const mean = count > 0 ? sum / count : canonical.mean;
  let sq = 0;
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy > rSq) continue;
      const d = blended[(dy + r) * size + (dx + r)] - mean;
      sq += d * d;
    }
  }
  const stdDev = sq > 0 ? Math.sqrt(sq) : 0;
  if (stdDev < MIN_STDDEV) {
    return base;
  }

  return {
    ...canonical,
    data: blended,
    mean,
    stdDev,
  };
}

/**
 * Full 4-stage single-frame sub-pixel quadrant tracking step:
 * 1. Coarse Multi-Scale Pyramid ZNCC + PSR + Rotation/Scale Sweep around Kalman prediction
 * 2. Fine Hyperbolic Saddle-Point + Weighted TLS Dual-Axis Sub-Pixel Center Refinement
 * 3. Canonical t0 Signature Verification + Anti-Drift Secondary Template Governance
 * 4. Quality Gate Classification ('ok' | 'low_conf' | 'occluded' | 'failed')
 */
export function trackQuadrantMarkerSingleFrame(
  canonicalTemplate: CanonicalQuadrantTemplate,
  adaptedTemplate: CanonicalQuadrantTemplate | null,
  field: Float32Array,
  width: number,
  height: number,
  predU: number,
  predV: number,
  prevAngleRad: number,
  prevScale: number,
  dynamicSearchRadius: number,
  config: QuadrantFrameTrackConfig = DEFAULT_QUADRANT_FRAME_CONFIG
): QuadrantFrameTrackResult {
  const coarse = locateQuadrantCoarsePyramid(
    canonicalTemplate,
    adaptedTemplate,
    field,
    width,
    height,
    predU,
    predV,
    prevAngleRad,
    prevScale,
    dynamicSearchRadius,
    config
  );

  // Refine exact sub-pixel center around coarse peak
  const effectiveRadius = Math.max(5, Math.min(36, canonicalTemplate.radius * coarse.scale));
  const refined = refineQuadrantCenterHybrid(
    field,
    width,
    height,
    coarse.u,
    coarse.v,
    effectiveRadius,
    coarse.bicubicU,
    coarse.bicubicV
  );

  // Re-verify canonical t0 ZNCC right at the refined sub-pixel center (also check refined angle)
  const deltaAngleRefined = refined.angleRad - canonicalTemplate.orientationRad;
  const znccAtRefined0 = evaluateTransformedZNCC(
    canonicalTemplate,
    field,
    width,
    height,
    refined.u,
    refined.v,
    deltaAngleRefined,
    coarse.scale,
    1
  );
  const znccAtRefinedPi = evaluateTransformedZNCC(
    canonicalTemplate,
    field,
    width,
    height,
    refined.u,
    refined.v,
    deltaAngleRefined + Math.PI,
    coarse.scale,
    1
  );
  const znccAtRefinedHalf = evaluateTransformedZNCC(
    canonicalTemplate,
    field,
    width,
    height,
    refined.u,
    refined.v,
    coarse.angleRad - canonicalTemplate.orientationRad,
    coarse.scale,
    1
  );
  const finalZncc = Math.max(coarse.zncc, znccAtRefined0, znccAtRefinedPi, znccAtRefinedHalf);
  const combinedConfidence = Math.max(
    0,
    Math.min(1, 0.65 * Math.max(0, finalZncc) + 0.35 * refined.confidence)
  );

  // Measure local disk RMS contrast to catch total occlusion / smoke / uniform surface washout
  // where contrast-invariant ZNCC could otherwise amplify faint background noise into a false lock.
  const cRad = Math.max(3, Math.round(effectiveRadius));
  const cRadSq = cRad * cRad;
  let localSum = 0;
  let localSq = 0;
  let localCnt = 0;
  for (let dy = -cRad; dy <= cRad; dy += 2) {
    const py = Math.round(refined.v + dy);
    if (py < 0 || py >= height) continue;
    const rowOff = py * width;
    for (let dx = -cRad; dx <= cRad; dx += 2) {
      if (dx * dx + dy * dy > cRadSq) continue;
      const px = Math.round(refined.u + dx);
      if (px < 0 || px >= width) continue;
      const val = field[rowOff + px];
      localSum += val;
      localSq += val * val;
      localCnt += 1;
    }
  }
  const localMean = localCnt > 0 ? localSum / localCnt : 0;
  const localRmsContrast =
    localCnt > 1 ? Math.sqrt(Math.max(0, localSq / localCnt - localMean * localMean)) : 0;
  const canonicalArea = Math.max(1, Math.PI * canonicalTemplate.radius * canonicalTemplate.radius);
  const canonicalRmsContrast = canonicalTemplate.stdDev / Math.sqrt(canonicalArea);
  const contrastCollapsed =
    canonicalRmsContrast >= 15 && localRmsContrast < canonicalRmsContrast * 0.14;

  // Multi-marker safety gate: verify refined center stays inside both circular search gate and Kalman Mahalanobis gate
  const srBound = Math.max(4, Math.min(180, Math.round(dynamicSearchRadius))) + 1.5;
  const refinedEuclidDist = Math.hypot(refined.u - predU, refined.v - predV);
  const hasKalmanGate =
    typeof config.kalmanSigmaX === 'number' &&
    Number.isFinite(config.kalmanSigmaX) &&
    config.kalmanSigmaX > 0 &&
    typeof config.kalmanSigmaY === 'number' &&
    Number.isFinite(config.kalmanSigmaY) &&
    config.kalmanSigmaY > 0;
  const maxMahalGate =
    typeof config.maxMahalanobisSigma === 'number' && Number.isFinite(config.maxMahalanobisSigma)
      ? Math.max(2.0, config.maxMahalanobisSigma)
      : 4.5;
  const mahalDist = hasKalmanGate
    ? Math.hypot(
        (refined.u - predU) / Math.max(1.5, config.kalmanSigmaX!),
        (refined.v - predV) / Math.max(1.5, config.kalmanSigmaY!)
      )
    : 0;
  const gateViolated =
    refinedEuclidDist > srBound || (hasKalmanGate && mahalDist > maxMahalGate + 0.5);

  // Determine quality gate status
  const occlusionZnccFloor = Math.min(0.48, config.minCorrelationScore * 0.78);
  const isFallback = refined.subpixelMethod === 'zncc_bicubic' || refined.subpixelMethod === 'zncc_parabolic';
  let status: TrackingQualityStatus;
  let valid = true;
  let matched = true;
  let warning = refined.warning;

  if (
    gateViolated ||
    contrastCollapsed ||
    finalZncc < occlusionZnccFloor ||
    (coarse.psr < 3.0 && finalZncc < config.minCorrelationScore)
  ) {
    status = 'occluded';
    valid = false;
    matched = false;
    warning =
      warning ??
      (gateViolated
        ? `Motion gate rejected outlier lock (dist=${refinedEuclidDist.toFixed(1)}px${hasKalmanGate ? `, Mahalanobis=${mahalDist.toFixed(1)}σ > ${maxMahalGate.toFixed(1)}σ` : ''})`
        : contrastCollapsed
          ? `Target occluded / contrast collapsed (RMS=${localRmsContrast.toFixed(1)} vs ${canonicalRmsContrast.toFixed(1)})`
          : `Target occluded or lost (ZNCC=${finalZncc.toFixed(2)}, PSR=${coarse.psr.toFixed(1)})`);
  } else if (
    finalZncc < config.minCorrelationScore ||
    coarse.psr < config.minPsr ||
    (isFallback && finalZncc < 0.78)
  ) {
    status = 'low_conf';
    valid = true;
    matched = true;
    if (!warning) {
      warning =
        coarse.psr < config.minPsr
          ? `Low peak sharpness (PSR=${coarse.psr.toFixed(1)} < ${config.minPsr.toFixed(1)})`
          : `Low correlation (ZNCC=${finalZncc.toFixed(2)} < ${config.minCorrelationScore.toFixed(2)})`;
    }
  } else {
    status = 'ok';
    valid = true;
    matched = true;
  }

  // Anti-drift template governance: ONLY update secondary adapted template when ALL strict gates pass
  const residualJump = Math.hypot(refined.u - coarse.u, refined.v - coarse.v);
  let nextAdapted = adaptedTemplate;
  if (
    config.enableAdaptiveTemplate &&
    status === 'ok' &&
    finalZncc >= 0.85 &&
    coarse.psr >= 8.0 &&
    refined.saddleResult.valid &&
    residualJump <= config.maxResidualJumpPx
  ) {
    nextAdapted = adaptSecondaryTemplate(
      canonicalTemplate,
      adaptedTemplate,
      field,
      width,
      height,
      refined.u,
      refined.v,
      refined.angleRad,
      coarse.scale,
      config.templateAdaptAlpha
    );
  }

  // If occluded, hold predicted coordinates with valid = false so kinematics derivatives are never corrupted
  const outU = valid ? refined.u : predU;
  const outV = valid ? refined.v : predV;

  return {
    matched,
    valid,
    u: outU,
    v: outV,
    estimatedScale: coarse.scale,
    updatedAdaptedTemplate: nextAdapted,
    diagnostics: {
      source: valid ? 'auto' : 'predicted_hold',
      confidence: Number(combinedConfidence.toFixed(4)),
      zncc: Number(finalZncc.toFixed(4)),
      psr: Number(coarse.psr.toFixed(3)),
      saddleScore: Number(refined.saddleScore.toFixed(4)),
      angleDeg: refined.angleDeg,
      radiusPx: Number(effectiveRadius.toFixed(2)),
      status,
      subpixelMethod: valid ? refined.subpixelMethod : 'predicted_hold',
      ...(warning ? { warning } : {}),
    },
  };
}
