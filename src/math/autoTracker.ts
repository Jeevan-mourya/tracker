/**
 * @module autoTracker
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard Photogrammetry Fiducial Metrology; NABL-141 Issue 04
 * @req REQ-GEO-001, REQ-MET-001
 * @determinism 100% Deterministic (Bounded Pyramid ZNCC + Projective X-Junction Fiducial Lock)
 * @units Pixel Coordinates: px | Angles: deg / rad | Correlation: [-1, 1]
 *
 * Defense-Grade Sub-Pixel 2D Template & Photogrammetry Fiducial Auto-Tracker
 *
 * Implements:
 * 1. Automatic ROI target classification & center snap (4-Quadrant Bowtie stickers, Circular Blobs, General Texture)
 * 2. Rotation-invariant 2nd-harmonic bowtie detection + projective dual-axis X-junction center lock (< 0.03 px)
 * 3. Coarse-to-fine Zero-Mean Normalized Cross-Correlation (ZNCC) with rotation-compensated anchor verification
 * 4. Strictly concave 2D Sub-Pixel Parabolic Peak Refinement clamped to [-0.5, +0.5] px + bounded Gauss-Newton polish
 * 5. Zero-variance flat-patch guard (prevents NaN and false-positive locks on uniform backgrounds)
 * 6. 2nd-order constant-acceleration kinematic prediction + Forward / Backward / Bidirectional tracking
 * 7. Full-resolution native decoding via UnifiedFrameSource (zero-copy raw luma / decoded frames)
 *    or detached native-resolution HTML5 <video> with AbortSignal cancellation & event-loop yielding
 */

import {
  extractImageDataFromFrameSource,
  UnifiedFrameSource,
} from '../video/unifiedFrameSource';
import { recordSwallowedException } from '../utils/diagnosticLog';
import { resolveFrameSeekTimeSec } from '../utils/videoFramerateProbe';
import type {
  SubPixelRefinementMethod,
  TrackingDiagnostics,
  TrackingQualityStatus,
} from '../types';
import {
  AutoTargetMode,
  DetectedTargetKind,
  FiducialCenterResult,
  RoiBox,
  detectAndSnapTargetInRoi,
  evaluateBowtieSymmetryAtPoint,
  refineQuadrantBowtieCenter,
  snapCircularBlobInRoi,
} from './fiducialCenterSnap';
import {
  CanonicalQuadrantTemplate,
  ChromaticityAnalysis,
  DEFAULT_QUADRANT_FRAME_CONFIG,
  Kalman2DState,
  PreprocessingMode,
  PreprocessingOptions,
  QuadrantFrameTrackConfig,
  QuadrantRefinementResult,
  SaddleRefinementResult,
  applyClaheLocalContrast,
  buildCanonicalTemplate,
  computeDynamicSearchRadius,
  computePeakToSidelobeRatio,
  createKalman2D,
  downsample2x,
  evaluateTransformedZNCC,
  locateQuadrantCoarsePyramid,
  measureTemplateChromaticityContrast,
  predictKalman2D,
  preprocessFrameToScalarField,
  refineHyperbolicSaddleCenter,
  refineQuadrantCenterHybrid,
  resetKalman2DAtManualSeed,
  sampleFieldBicubic,
  sampleFieldBilinear,
  trackQuadrantMarkerSingleFrame,
  updateKalman2D,
} from './quadrantSubpixelEngine';

import {
  BG_SUPPRESSION_CONSTANTS,
  BackgroundSuppressionStatus,
  CONFIDENCE_GATE_CONSTANTS,
  FB_CONSISTENCY_CONSTANTS,
  FieldRoiSlice,
  ForwardBackwardResult,
  ForwardBackwardStatus,
  IC_LK_CONSTANTS,
  IcLkRefineResult,
  IcLkTemplate,
  IntegralImagePair,
  KinematicAuditSummary,
  ROI_EXTRACTION_CONSTANTS,
  StaticBackgroundModel,
  StaticBgSuppressionMode,
  TRACKER_NUMERICAL,
  TrackerScratchBuffers,
  WorstFrameAuditItem,
  auditTrackedTrajectoryKinematics,
  buildAdaptiveForegroundWeightMask,
  buildIcLkTemplate,
  buildRoiIntegralImages,
  buildTemporalMedianBackground,
  computeForegroundResidualInto,
  computeForwardBackwardConsistency,
  computeFrameToFrameMedianMad,
  computeSmallMedianInPlace,
  createTrackerScratchBuffers,
  extractLuminanceBuffer,
  queryIntegralBoxStats,
  queryIntegralBoxVariance,
  refineParabolicSubPixelOffset,
  refinePointIcLk,
  rgbaToLuminanceInto,
  sampleBilinear,
} from '../tracking';

export type {
  AutoTargetMode,
  DetectedTargetKind,
  FiducialCenterResult,
  RoiBox,
  CanonicalQuadrantTemplate,
  ChromaticityAnalysis,
  Kalman2DState,
  PreprocessingMode,
  PreprocessingOptions,
  QuadrantFrameTrackConfig,
  QuadrantRefinementResult,
  SaddleRefinementResult,
  BackgroundSuppressionStatus,
  FieldRoiSlice,
  ForwardBackwardResult,
  ForwardBackwardStatus,
  IcLkRefineResult,
  IcLkTemplate,
  IntegralImagePair,
  KinematicAuditSummary,
  StaticBackgroundModel,
  StaticBgSuppressionMode,
  WorstFrameAuditItem,
};
export {
  detectAndSnapTargetInRoi,
  evaluateBowtieSymmetryAtPoint,
  refineQuadrantBowtieCenter,
  snapCircularBlobInRoi,
  DEFAULT_QUADRANT_FRAME_CONFIG,
  applyClaheLocalContrast,
  buildCanonicalTemplate,
  computeDynamicSearchRadius,
  computePeakToSidelobeRatio,
  createKalman2D,
  downsample2x,
  evaluateTransformedZNCC,
  locateQuadrantCoarsePyramid,
  measureTemplateChromaticityContrast,
  predictKalman2D,
  preprocessFrameToScalarField,
  refineHyperbolicSaddleCenter,
  refineQuadrantCenterHybrid,
  resetKalman2DAtManualSeed,
  sampleFieldBicubic,
  sampleFieldBilinear,
  trackQuadrantMarkerSingleFrame,
  updateKalman2D,
  BG_SUPPRESSION_CONSTANTS,
  CONFIDENCE_GATE_CONSTANTS,
  FB_CONSISTENCY_CONSTANTS,
  IC_LK_CONSTANTS,
  ROI_EXTRACTION_CONSTANTS,
  TRACKER_NUMERICAL,
  TrackerScratchBuffers,
  auditTrackedTrajectoryKinematics,
  buildAdaptiveForegroundWeightMask,
  buildIcLkTemplate,
  buildRoiIntegralImages,
  buildTemporalMedianBackground,
  computeForegroundResidualInto,
  computeForwardBackwardConsistency,
  computeFrameToFrameMedianMad,
  createTrackerScratchBuffers,
  extractLuminanceBuffer,
  queryIntegralBoxStats,
  queryIntegralBoxVariance,
  refineParabolicSubPixelOffset,
  refinePointIcLk,
  rgbaToLuminanceInto,
  sampleBilinear,
};
export const sampleLuminanceBilinear = sampleBilinear;

export type AutoTrackDirection = 'forward' | 'backward' | 'bidirectional';

export type TemplateMaskShape = 'circular_gaussian' | 'circular_hard' | 'full_rect';

export interface AutoTrackerConfig {
  templateRadius: number; // Half-width of template patch in pixels (default: 7 -> 15x15 patch)
  searchRadius: number; // Search window radius around predicted position in pixels (default: 24)
  minCorrelationScore: number; // Minimum ZNCC / match threshold in [0, 1] for locked green match (default: 0.72)
  templateEvolutionRate: number; // Alpha in [0, 0.3] for updating template from matched patch (default: 0.12)
  useVelocityPrediction: boolean; // Predict search center from prior frame velocity (default: true)
  /** Spatial template mask shape: 'circular_gaussian' suppresses background clutter in outer box corners */
  maskShape?: TemplateMaskShape;
  /** Optional independent Template Box width/height in pixels */
  templateWidth?: number;
  templateHeight?: number;
  /** Optional asymmetric Search Gate offset relative to predicted target center (in px) */
  searchOffsetX?: number;
  searchOffsetY?: number;
  /** Optional independent Search Gate width/height in pixels (defaults to 2 * searchRadius) */
  searchWidth?: number;
  searchHeight?: number;
  /** Target lock specialization: 'auto' auto-detects 4-quadrant bowtie stickers, circular dots, or general texture */
  targetMode?: AutoTargetMode;
  /** Optional ROI box drawn by the user on the seed frame (triggers automatic sub-pixel center snap) */
  roiBox?: RoiBox | null;
  /** Enable in-plane rotation invariance for spinning targets/stickers (default: true) */
  rotationInvariant?: boolean;
  /** Enable 2nd-order constant-acceleration prediction for free-fall & ballistic acceleration (default: true) */
  useAccelerationPrediction?: boolean;
  /** Enable 2-level coarse-to-fine sweep for wide search windows (default: true) */
  enableCoarseToFine?: boolean;
  /** Tracking direction from seedFrame: 'forward' (default), 'backward', or 'bidirectional' */
  trackDirection?: AutoTrackDirection;
  /** Lower frame bound when tracking backward or bidirectional (default: 0) */
  rangeStartFrame?: number;
  /** Optional max consecutive occluded/lost frames to coast across before stopping (default: 3) */
  maxConsecutiveMisses?: number;
  /** Dual-channel preprocessing mode: 'auto' (default), 'luminance' (mono), or 'yellow_black_opponent' */
  preprocessingMode?: PreprocessingMode;
  /** Enable CLAHE local-contrast boost for low-contrast / dim high-speed footage */
  enableClahe?: boolean;
  /** Minimum Peak-to-Sidelobe Ratio (PSR) quality gate for 'ok' status (default: 4.0) */
  minPsr?: number;
  /** Enable multi-scale sweep (0.85x..1.15x) for range-change / zoom (default: true) */
  enableScaleSweep?: boolean;
  /** Pause tracking when a frame drops to Red Occluded/Lost (< 0.45) (default: false in batch, true in interactive modal) */
  pauseOnLost?: boolean;
  /** Pause tracking automatically when a frame falls to Amber Low-Conf OR Red Occluded (default: false) */
  pauseOnLowConfidence?: boolean;
  /** Emit invalid predicted-hold placeholder records on occluded coast frames (default: false) */
  emitOccludedHoldPoints?: boolean;
  /** Static-camera temporal median background suppression ('auto' | 'on' | 'off'; default: 'auto') */
  staticBackgroundSuppression?: StaticBgSuppressionMode;
  /** Enable TLD Forward-Backward consistency gate (default: true) */
  enableForwardBackwardCheck?: boolean;
  /** Enable Inverse Compositional Lucas-Kanade sub-pixel Gauss-Newton refinement (default: true) */
  enableIcLkRefinement?: boolean;
}

export const DEFAULT_AUTO_TRACKER_CONFIG: AutoTrackerConfig = {
  templateRadius: 7,
  searchRadius: 24,
  minCorrelationScore: 0.65,
  templateEvolutionRate: 0.12,
  useVelocityPrediction: true,
  maskShape: 'circular_gaussian',
  searchOffsetX: 0,
  searchOffsetY: 0,
  targetMode: 'auto',
  roiBox: null,
  rotationInvariant: true,
  useAccelerationPrediction: true,
  enableCoarseToFine: true,
  trackDirection: 'forward',
  rangeStartFrame: 0,
  maxConsecutiveMisses: 0,
  preprocessingMode: 'auto',
  enableClahe: false,
  minPsr: 4.0,
  enableScaleSweep: true,
  pauseOnLost: false,
  pauseOnLowConfidence: false,
  emitOccludedHoldPoints: false,
  staticBackgroundSuppression: 'auto',
  enableForwardBackwardCheck: true,
  enableIcLkRefinement: true,
};

export interface TemplatePatch {
  width: number;
  height: number;
  radius: number;
  luminance: Float32Array;
  mean: number;
  stdDev: number; // Weighted L2 norm of zero-mean patch: sqrt(sum(w * (T - mean)^2)); 0 on flat patch
  maskShape?: TemplateMaskShape;
  weights?: Float32Array;
  weightSum?: number;
  /** Precomputed w[i] * (luminance[i] - mean) for single-pass fast ZNCC */
  weightedZeroMean?: Float32Array;
  gradMag?: Float32Array;
  gradMean?: number;
  gradStdDev?: number;
  /** Lazily cached 2x and 4x downsampled pyramid templates for fast large-search-box sweeps */
  pyr2Template?: TemplatePatch;
  pyr4Template?: TemplatePatch;
}

export interface SubPixelMatchResult {
  matched: boolean;
  u: number; // Refined sub-pixel horizontal coordinate
  v: number; // Refined sub-pixel vertical coordinate
  intU: number; // Integer peak u
  intV: number; // Integer peak v
  znccScore: number; // Peak Zero-Mean Normalized Cross-Correlation / unified match score in [-1, 1]
  orientationRad?: number;
  targetKind?: DetectedTargetKind;
  psr?: number;
  saddleScore?: number;
  subpixelMethod?: SubPixelRefinementMethod;
}

export interface AutoTrackedPoint {
  frame: number;
  u: number;
  v: number;
  znccScore: number;
  orientationDeg?: number;
  targetKind?: DetectedTargetKind;
  valid?: boolean;
  tracking?: TrackingDiagnostics;
}

export type AutoTrackStopReason =
  | 'completed'
  | 'aborted'
  | 'low_correlation'
  | 'paused_low_confidence'
  | 'flat_template'
  | 'frame_decode_failed'
  | 'no_media';

export interface AutoTrackerPerformanceTelemetry {
  avgTotalMsPerFrame: number;
  avgDecodeMsPerFrame: number;
  avgCvMsPerFrame: number;
  throughputFps: number;
  meanFbErrorPx: number;
  meanPsr: number;
  bgSubStatus: BackgroundSuppressionStatus;
  roiExtractionActive: boolean;
  avgBytesTransferredPerFrame: number;
}

export interface AutoTrackerProgress {
  currentFrame: number;
  startFrame: number;
  endFrame: number;
  processedFrames: number;
  totalExpectedFrames: number;
  matchedCount: number;
  lastZnccScore: number;
  lastU: number;
  lastV: number;
  detectedTargetKind?: DetectedTargetKind;
  lastOrientationDeg?: number;
  lastPsr?: number;
  lastSaddleScore?: number;
  lastFbErrorPx?: number;
  lastStatus?: TrackingQualityStatus;
  lastSubpixelMethod?: SubPixelRefinementMethod;
  lastWarning?: string;
  resolvedChannel?: 'luminance' | 'yellow_black_opponent';
  bgSubStatus?: BackgroundSuppressionStatus;
  perfTelemetry?: AutoTrackerPerformanceTelemetry;
  /** Number of consecutive HTML5 video seeks that decoded an identical pixel buffer */
  duplicateFrameCount?: number;
  /** Non-blocking warning emitted when duplicate decoded video frames are detected */
  duplicateFrameWarning?: string;
}

export interface AutoTrackerRunOptions {
  signal?: AbortSignal;
  onProgress?: (progress: AutoTrackerProgress) => void;
  /** Yield to the browser event loop every N frames (default: 1 when interactive). */
  yieldEveryFrames?: number;
}

export interface AutoTrackerSequenceReport {
  points: AutoTrackedPoint[];
  stoppedReason: AutoTrackStopReason;
  lastZnccScore: number;
  framesProcessed: number;
  nativeWidth: number;
  nativeHeight: number;
  detectedTargetKind?: DetectedTargetKind;
  resolvedChannel?: 'luminance' | 'yellow_black_opponent';
  bgSubStatus?: BackgroundSuppressionStatus;
  perfTelemetry?: AutoTrackerPerformanceTelemetry;
  kinematicAudit?: KinematicAuditSummary;
  pausedAtFrame?: number;
  pausedReason?: string;
  /** Number of decoded frames whose pixel buffer matched the prior frame after retry nudges */
  duplicateFrameCount?: number;
  /** Frame indices flagged as duplicate decoded buffers */
  duplicateFrames?: number[];
  /** Non-blocking operator warning explaining potential container/codec seek duplication */
  duplicateFrameWarning?: string;
  snappedSeed?: {
    u: number;
    v: number;
    confidence: number;
    orientationDeg: number;
    estimatedRadiusPx: number;
    saddleScore?: number;
    subpixelMethod?: SubPixelRefinementMethod;
  };
}

export interface DecodedStudioFrame {
  width: number;
  height: number;
  imageData: ImageData;
  luminance: Float32Array;
  isRawLuma?: boolean;
}

export interface SampledTrackingFrame {
  width: number;
  height: number;
  luminance: Float32Array;
  rgba?: Uint8ClampedArray | null;
  isRawLuma?: boolean;
  /** Optional ROI crop origin X in full-frame image coordinates (default 0) */
  roiX?: number;
  /** Optional ROI crop origin Y in full-frame image coordinates (default 0) */
  roiY?: number;
  /** Optional full native frame width when frame buffer is an ROI-only crop */
  fullWidth?: number;
  /** Optional full native frame height when frame buffer is an ROI-only crop */
  fullHeight?: number;
}

export interface ExtractionRoiRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const MIN_PATCH_STDDEV = TRACKER_NUMERICAL.MIN_PATCH_STDDEV;
const MIN_TARGET_VARIANCE_SQ = TRACKER_NUMERICAL.MIN_TARGET_VARIANCE_SQ;
const RAD_TO_DEG = TRACKER_NUMERICAL.RAD_TO_DEG;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Builds a spatial weighting mask over a `(2*radius+1) x (2*radius+1)` patch:
 * - `'circular_gaussian'`: Gaussian center weighting (sigma = 0.44 * R) inside inscribed disk, 0 outside
 *   so background clutter / releasing hand in box corners never contaminates ZNCC.
 * - `'circular_hard'`: Uniform 1.0 inside inscribed disk, 0 outside.
 * - `'full_rect'`: Uniform 1.0 across entire square patch.
 */
export function buildSpatialWeightMask(
  radius: number,
  maskShape: TemplateMaskShape = 'circular_gaussian'
): { weights: Float32Array; weightSum: number } {
  const safeR = Math.max(1, Math.round(radius));
  const size = 2 * safeR + 1;
  const weights = new Float32Array(size * size);
  let weightSum = 0;

  if (maskShape === 'full_rect') {
    weights.fill(1);
    return { weights, weightSum: size * size };
  }

  const rSq = safeR * safeR + 0.25;
  const invTwoSigmaSq = 1 / (2 * 0.44 * 0.44 * safeR * safeR);
  let idx = 0;
  for (let dy = -safeR; dy <= safeR; dy++) {
    for (let dx = -safeR; dx <= safeR; dx++) {
      const distSq = dx * dx + dy * dy;
      if (distSq <= rSq) {
        const w = maskShape === 'circular_gaussian' ? Math.exp(-distSq * invTwoSigmaSq) : 1;
        weights[idx] = w;
        weightSum += w;
      } else {
        weights[idx] = 0;
      }
      idx += 1;
    }
  }

  return { weights, weightSum: weightSum > 0 ? weightSum : 1 };
}

function computePatchSobelGradient(
  patch: Float32Array,
  size: number,
  weights: Float32Array,
  weightSum: number
): { gradMag: Float32Array; gradMean: number; gradStdDev: number } {
  const gradMag = new Float32Array(size * size);
  let wSum = 0;
  for (let y = 0; y < size; y++) {
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < size - 1 ? y + 1 : size - 1;
    const rowM = ym * size;
    const row0 = y * size;
    const rowP = yp * size;
    for (let x = 0; x < size; x++) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < size - 1 ? x + 1 : size - 1;
      const gx =
        -patch[rowM + xm] + patch[rowM + xp] +
        -2 * patch[row0 + xm] + 2 * patch[row0 + xp] +
        -patch[rowP + xm] + patch[rowP + xp];
      const gy =
        -patch[rowM + xm] - 2 * patch[rowM + x] - patch[rowM + xp] +
        patch[rowP + xm] + 2 * patch[rowP + x] + patch[rowP + xp];
      const mag = Math.hypot(gx, gy);
      const idx = row0 + x;
      gradMag[idx] = mag;
      wSum += weights[idx] * mag;
    }
  }
  const gradMean = wSum / Math.max(1e-9, weightSum);
  let sqSum = 0;
  for (let i = 0; i < gradMag.length; i++) {
    const w = weights[i];
    if (w <= 0) continue;
    const d = gradMag[i] - gradMean;
    sqSum += w * d * d;
  }
  const gradStdDev = sqSum > 1e-7 ? Math.sqrt(sqSum) : 0;
  return { gradMag, gradMean, gradStdDev };
}

/**
 * Extracts a spatially masked normalized template patch centered at (centerU, centerV)
 * along with its masked Sobel gradient-magnitude signature for illumination-robust hybrid matching.
 * Preserves true zero stdDev on flat/constant patches so zero-variance templates are explicitly rejected.
 */
export function extractTemplatePatch(
  lum: Float32Array,
  imgWidth: number,
  imgHeight: number,
  centerU: number,
  centerV: number,
  radius: number,
  maskShape: TemplateMaskShape = 'circular_gaussian',
  customWeights?: { weights: Float32Array; weightSum: number }
): TemplatePatch {
  const safeRadius = Math.max(1, Math.round(radius));
  const size = 2 * safeRadius + 1;
  const patch = new Float32Array(size * size);
  const { weights, weightSum } =
    customWeights && customWeights.weights.length === size * size
      ? customWeights
      : buildSpatialWeightMask(safeRadius, maskShape);
  let weightedSum = 0;

  let idx = 0;
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  for (let dy = -safeRadius; dy <= safeRadius; dy++) {
    for (let dx = -safeRadius; dx <= safeRadius; dx++) {
      const val = sampleLuminanceBilinear(lum, imgWidth, imgHeight, centerU + dx, centerV + dy);
      patch[idx] = val;
      const w = weights[idx];
      if (w > 0) {
        weightedSum += w * val;
        if (val < minVal) minVal = val;
        if (val > maxVal) maxVal = val;
      }
      idx += 1;
    }
  }

  const mean = weightedSum / Math.max(1e-9, weightSum);
  const weightedZeroMean = new Float32Array(patch.length);
  let sqSum = 0;
  if (maxVal - minVal > TRACKER_NUMERICAL.FLAT_RANGE_EPSILON) {
    for (let i = 0; i < patch.length; i++) {
      const w = weights[i];
      if (w <= 0) continue;
      const d = patch[i] - mean;
      weightedZeroMean[i] = w * d;
      sqSum += w * d * d;
    }
  }
  const stdDev = sqSum > TRACKER_NUMERICAL.FLAT_SQSUM_EPSILON ? Math.sqrt(sqSum) : 0;
  const { gradMag, gradMean, gradStdDev } = computePatchSobelGradient(patch, size, weights, weightSum);

  return {
    width: size,
    height: size,
    radius: safeRadius,
    luminance: patch,
    mean,
    stdDev,
    maskShape,
    weights,
    weightSum,
    weightedZeroMean,
    gradMag,
    gradMean,
    gradStdDev,
  };
}

/**
 * Computes Spatially-Weighted Zero-Mean Normalized Cross-Correlation (Masked ZNCC)
 * between a TemplatePatch and a candidate integer location (candU, candV).
 * Zero allocations in hot loop; strictly returns 0 (never NaN) on flat/zero-variance patches.
 */
export function evaluateZNCCAtPoint(
  template: TemplatePatch,
  targetLum: Float32Array,
  imgWidth: number,
  imgHeight: number,
  candU: number,
  candV: number
): number {
  if (!Number.isFinite(template.stdDev) || template.stdDev < MIN_PATCH_STDDEV) {
    return 0;
  }

  const r = template.radius;
  const n = template.luminance.length;
  if (n === 0 || imgWidth <= 0 || imgHeight <= 0) return 0;

  const weights = template.weights;
  const useMask = Boolean(weights && weights.length === n && template.maskShape !== 'full_rect');
  const wSumTotal = useMask ? (template.weightSum || n) : n;
  const invWSum = 1 / Math.max(1e-9, wSumTotal);
  const wzm = template.weightedZeroMean;
  const isInterior =
    candU >= r && candU < imgWidth - r && candV >= r && candV < imgHeight - r;

  const minVarFloor = Math.max(
    MIN_TARGET_VARIANCE_SQ,
    template.stdDev * template.stdDev * 0.0025
  );

  // Single-pass interior fast path (algebraically exact since Σ w*(T - mean) == 0; zero bounds clamping)
  if (isInterior && wzm && wzm.length === n) {
    const size = 2 * r + 1;
    let sumI = 0;
    let sumI2 = 0;
    let num = 0;
    let tIdx = 0;
    if (useMask && weights) {
      for (let dy = -r; dy <= r; dy++) {
        const rowBase = (candV + dy) * imgWidth + candU - r;
        for (let dx = 0; dx < size; dx++) {
          const w = weights[tIdx];
          const wdT = wzm[tIdx];
          tIdx += 1;
          if (w <= 0) continue;
          const v = targetLum[rowBase + dx];
          const wv = w * v;
          sumI += wv;
          sumI2 += wv * v;
          num += wdT * v;
        }
      }
    } else {
      for (let dy = -r; dy <= r; dy++) {
        const rowBase = (candV + dy) * imgWidth + candU - r;
        for (let dx = 0; dx < size; dx++) {
          const v = targetLum[rowBase + dx];
          sumI += v;
          sumI2 += v * v;
          num += wzm[tIdx++] * v;
        }
      }
    }
    const denomTargetSq = sumI2 - sumI * sumI * invWSum;
    if (!Number.isFinite(denomTargetSq) || denomTargetSq < minVarFloor) {
      return 0;
    }
    const denom = template.stdDev * Math.sqrt(denomTargetSq);
    if (!Number.isFinite(denom) || denom < 1e-9) return 0;
    const score = num / denom;
    return Number.isFinite(score) ? Math.max(-1, Math.min(1, score)) : 0;
  }

  let sumTarget = 0;
  let tIdx = 0;
  for (let dy = -r; dy <= r; dy++) {
    const y = Math.max(0, Math.min(imgHeight - 1, candV + dy));
    const rowOff = y * imgWidth;
    for (let dx = -r; dx <= r; dx++) {
      const w = useMask ? weights![tIdx] : 1;
      tIdx += 1;
      if (w <= 0) continue;
      const x = Math.max(0, Math.min(imgWidth - 1, candU + dx));
      sumTarget += w * targetLum[rowOff + x];
    }
  }
  const meanTarget = sumTarget * invWSum;

  let num = 0;
  let denomTargetSq = 0;
  tIdx = 0;

  for (let dy = -r; dy <= r; dy++) {
    const y = Math.max(0, Math.min(imgHeight - 1, candV + dy));
    const rowOff = y * imgWidth;
    for (let dx = -r; dx <= r; dx++) {
      const w = useMask ? weights![tIdx] : 1;
      const tVal = template.luminance[tIdx];
      tIdx += 1;
      if (w <= 0) continue;
      const x = Math.max(0, Math.min(imgWidth - 1, candU + dx));
      const dT = tVal - template.mean;
      const dI = targetLum[rowOff + x] - meanTarget;
      num += w * dT * dI;
      denomTargetSq += w * dI * dI;
    }
  }

  if (!Number.isFinite(denomTargetSq) || denomTargetSq < minVarFloor) {
    return 0;
  }

  const denom = template.stdDev * Math.sqrt(denomTargetSq);
  if (!Number.isFinite(denom) || denom < 1e-9) {
    return 0;
  }
  const score = num / denom;
  if (!Number.isFinite(score)) return 0;
  return Math.max(-1, Math.min(1, score));
}

/**
 * Computes Spatially-Weighted Sobel Gradient-Magnitude ZNCC around (candU, candV) with zero allocations.
 * Strongly invariant to global brightness shifts, exposure changes, and shadow transitions.
 */
export function evaluateMaskedSobelGradientZNCC(
  template: TemplatePatch,
  targetLum: Float32Array,
  imgWidth: number,
  imgHeight: number,
  candU: number,
  candV: number
): number {
  const gradMag = template.gradMag;
  const gradStd = template.gradStdDev ?? 0;
  const gradMean = template.gradMean ?? 0;
  if (!gradMag || !Number.isFinite(gradStd) || gradStd < MIN_PATCH_STDDEV) {
    return 0;
  }

  const r = template.radius;
  const n = gradMag.length;
  const weights = template.weights;
  const useMask = Boolean(weights && weights.length === n && template.maskShape !== 'full_rect');
  const wSumTotal = useMask ? (template.weightSum || n) : n;

  // Pass 1: weighted mean of local Sobel magnitude
  let sumG = 0;
  let tIdx = 0;
  for (let dy = -r; dy <= r; dy++) {
    const y = Math.max(0, Math.min(imgHeight - 1, candV + dy));
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < imgHeight - 1 ? y + 1 : imgHeight - 1;
    const rowM = ym * imgWidth;
    const row0 = y * imgWidth;
    const rowP = yp * imgWidth;
    for (let dx = -r; dx <= r; dx++) {
      const w = useMask ? weights![tIdx] : 1;
      tIdx += 1;
      if (w <= 0) continue;
      const x = Math.max(0, Math.min(imgWidth - 1, candU + dx));
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < imgWidth - 1 ? x + 1 : imgWidth - 1;
      const gx =
        -targetLum[rowM + xm] + targetLum[rowM + xp] +
        -2 * targetLum[row0 + xm] + 2 * targetLum[row0 + xp] +
        -targetLum[rowP + xm] + targetLum[rowP + xp];
      const gy =
        -targetLum[rowM + xm] - 2 * targetLum[rowM + x] - targetLum[rowM + xp] +
        targetLum[rowP + xm] + 2 * targetLum[rowP + x] + targetLum[rowP + xp];
      sumG += w * Math.hypot(gx, gy);
    }
  }
  const meanG = sumG / Math.max(1e-9, wSumTotal);

  // Pass 2: weighted normalized correlation
  let num = 0;
  let varG = 0;
  tIdx = 0;
  for (let dy = -r; dy <= r; dy++) {
    const y = Math.max(0, Math.min(imgHeight - 1, candV + dy));
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < imgHeight - 1 ? y + 1 : imgHeight - 1;
    const rowM = ym * imgWidth;
    const row0 = y * imgWidth;
    const rowP = yp * imgWidth;
    for (let dx = -r; dx <= r; dx++) {
      const w = useMask ? weights![tIdx] : 1;
      const tGrad = gradMag[tIdx];
      tIdx += 1;
      if (w <= 0) continue;
      const x = Math.max(0, Math.min(imgWidth - 1, candU + dx));
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < imgWidth - 1 ? x + 1 : imgWidth - 1;
      const gx =
        -targetLum[rowM + xm] + targetLum[rowM + xp] +
        -2 * targetLum[row0 + xm] + 2 * targetLum[row0 + xp] +
        -targetLum[rowP + xm] + targetLum[rowP + xp];
      const gy =
        -targetLum[rowM + xm] - 2 * targetLum[rowM + x] - targetLum[rowM + xp] +
        targetLum[rowP + xm] + 2 * targetLum[rowP + x] + targetLum[rowP + xp];
      const dT = tGrad - gradMean;
      const dG = Math.hypot(gx, gy) - meanG;
      num += w * dT * dG;
      varG += w * dG * dG;
    }
  }

  if (!Number.isFinite(varG) || varG < MIN_TARGET_VARIANCE_SQ) return 0;
  const denom = gradStd * Math.sqrt(varG);
  if (!Number.isFinite(denom) || denom < 1e-9) return 0;
  const score = num / denom;
  return Number.isFinite(score) ? Math.max(-1, Math.min(1, score)) : 0;
}

/**
 * Multi-Cue Hybrid Matcher: fuses Spatially Masked Intensity/Opponent ZNCC (65%)
 * with Masked Sobel Gradient-Magnitude ZNCC (35%) when gradient structure is present.
 */
export function evaluateHybridMatchAtPoint(
  template: TemplatePatch,
  targetLum: Float32Array,
  imgWidth: number,
  imgHeight: number,
  candU: number,
  candV: number
): number {
  const intScore = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, candU, candV);
  if (!template.gradMag || (template.gradStdDev ?? 0) < 1e-3 || template.maskShape === 'full_rect') {
    return intScore;
  }
  const gradScore = evaluateMaskedSobelGradientZNCC(
    template,
    targetLum,
    imgWidth,
    imgHeight,
    candU,
    candV
  );
  const fused = 0.65 * intScore + 0.35 * gradScore;
  return Math.max(-1, Math.min(1, fused));
}

/**
 * Evaluates ZNCC between a circularly masked TemplatePatch and targetLum centered at fractional
 * (candU, candV) rotated by deltaAngleRad. Uses a circular support mask (dx^2 + dy^2 <= r^2)
 * so corners never contaminate correlation during 0..360 deg target spin.
 */
export function evaluateRotatedZNCCAtPoint(
  template: TemplatePatch,
  targetLum: Float32Array,
  imgWidth: number,
  imgHeight: number,
  candU: number,
  candV: number,
  deltaAngleRad: number
): number {
  if (!Number.isFinite(template.stdDev) || template.stdDev < MIN_PATCH_STDDEV) {
    return 0;
  }
  const r = template.radius;
  const rSq = r * r + 0.25;
  const cosA = Math.cos(deltaAngleRad);
  const sinA = Math.sin(deltaAngleRad);
  const size = template.width;

  let sumT = 0;
  let sumI = 0;
  let count = 0;
  const tVals: number[] = [];
  const iVals: number[] = [];

  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy > rSq) continue;
      const rx = dx * cosA - dy * sinA;
      const ry = dx * sinA + dy * cosA;
      const tVal = template.luminance[(dy + r) * size + (dx + r)];
      const iVal = sampleLuminanceBilinear(targetLum, imgWidth, imgHeight, candU + rx, candV + ry);
      tVals.push(tVal);
      iVals.push(iVal);
      sumT += tVal;
      sumI += iVal;
      count += 1;
    }
  }

  if (count < 9) return 0;
  const meanT = sumT / count;
  const meanI = sumI / count;
  let num = 0;
  let varT = 0;
  let varI = 0;
  for (let k = 0; k < count; k++) {
    const dT = tVals[k] - meanT;
    const dI = iVals[k] - meanI;
    num += dT * dI;
    varT += dT * dT;
    varI += dI * dI;
  }

  if (varT < MIN_TARGET_VARIANCE_SQ || varI < MIN_TARGET_VARIANCE_SQ) return 0;
  const score = num / Math.sqrt(varT * varI);
  if (!Number.isFinite(score)) return 0;
  return Math.max(-1, Math.min(1, score));
}

/**
 * 2x2 anti-aliased box-average downsample of a cropped ROI window into a pre-allocated buffer.
 * Zero heap allocations; preserves small 6-24 px moving balls without point-subsampling aliasing.
 */
function downsampleRoi2xInto(
  src: Float32Array,
  srcWidth: number,
  x0: number,
  y0: number,
  roiW: number,
  roiH: number,
  dst: Float32Array
): { w: number; h: number } {
  const w2 = Math.max(1, roiW >> 1);
  const h2 = Math.max(1, roiH >> 1);
  for (let y = 0; y < h2; y++) {
    const sy0 = (y0 + (y << 1)) * srcWidth + x0;
    const sy1 = sy0 + srcWidth;
    const dRow = y * w2;
    for (let x = 0; x < w2; x++) {
      const sx = x << 1;
      dst[dRow + x] =
        0.25 * (src[sy0 + sx] + src[sy0 + sx + 1] + src[sy1 + sx] + src[sy1 + sx + 1]);
    }
  }
  return { w: w2, h: h2 };
}

/**
 * Lazily builds a downsampled TemplatePatch (factor 2 or 4) from a base TemplatePatch using
 * area-averaged resampling so 3-level pyramid scans run in < 1 ms on 350x350 search boxes.
 */
function getOrBuildPyramidTemplate(base: TemplatePatch, factor: 2 | 4): TemplatePatch {
  if (factor === 2 && base.pyr2Template) return base.pyr2Template;
  if (factor === 4 && base.pyr4Template) return base.pyr4Template;

  const baseSize = base.width;
  const baseR = base.radius;
  const pyrR = Math.max(2, Math.round(baseR / factor));
  const pyrSize = 2 * pyrR + 1;
  const n = pyrSize * pyrSize;
  const lum = new Float32Array(n);
  const maskShape: TemplateMaskShape = base.maskShape ?? 'circular_gaussian';
  const { weights, weightSum } = buildSpatialWeightMask(pyrR, maskShape);

  const halfF = factor * 0.5;
  let wSumLum = 0;
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  let idx = 0;
  for (let dy = -pyrR; dy <= pyrR; dy++) {
    for (let dx = -pyrR; dx <= pyrR; dx++) {
      // Average over the factor x factor source footprint centered at (baseR + dx*factor, baseR + dy*factor)
      const cx = baseR + dx * factor;
      const cy = baseR + dy * factor;
      let acc = 0;
      let cnt = 0;
      for (let oy = -halfF + 0.5; oy < halfF; oy += 1) {
        const sy = Math.max(0, Math.min(baseSize - 1, Math.round(cy + oy)));
        const rowOff = sy * baseSize;
        for (let ox = -halfF + 0.5; ox < halfF; ox += 1) {
          const sx = Math.max(0, Math.min(baseSize - 1, Math.round(cx + ox)));
          acc += base.luminance[rowOff + sx];
          cnt += 1;
        }
      }
      const val = cnt > 0 ? acc / cnt : 0;
      lum[idx] = val;
      const w = weights[idx];
      if (w > 0) {
        wSumLum += w * val;
        if (val < minVal) minVal = val;
        if (val > maxVal) maxVal = val;
      }
      idx += 1;
    }
  }

  const mean = wSumLum / Math.max(1e-9, weightSum);
  const weightedZeroMean = new Float32Array(n);
  let sqSum = 0;
  if (maxVal - minVal > TRACKER_NUMERICAL.FLAT_RANGE_EPSILON) {
    for (let i = 0; i < n; i++) {
      const w = weights[i];
      if (w <= 0) continue;
      const d = lum[i] - mean;
      weightedZeroMean[i] = w * d;
      sqSum += w * d * d;
    }
  }
  const stdDev = sqSum > TRACKER_NUMERICAL.FLAT_SQSUM_EPSILON ? Math.sqrt(sqSum) : 0;

  const built: TemplatePatch = {
    width: pyrSize,
    height: pyrSize,
    radius: pyrR,
    luminance: lum,
    mean,
    stdDev,
    maskShape,
    weights,
    weightSum,
    weightedZeroMean,
  };
  if (factor === 2) base.pyr2Template = built;
  else base.pyr4Template = built;
  return built;
}

/**
 * Builds a compact 2D integral image (ΣI, ΣI²) over a downsampled pyramid plane using dedicated
 * scratch buffers so 4x coarse scans skip flat background cells in O(1) with zero allocations.
 */
function buildPyramidSat(
  plane: Float32Array,
  w: number,
  h: number,
  scratch?: TrackerScratchBuffers
): { stride: number; sum: Float64Array; sqSum: Float64Array; w: number; h: number } {
  const stride = w + 1;
  const cells = (w + 1) * (h + 1);
  const sum = scratch ? scratch.getPyrSatSum(cells) : new Float64Array(cells);
  const sqSum = scratch ? scratch.getPyrSatSq(cells) : new Float64Array(cells);
  for (let x = 0; x <= w; x++) {
    sum[x] = 0;
    sqSum[x] = 0;
  }
  for (let y = 0; y < h; y++) {
    const pRow = y * w;
    const prevRow = y * stride;
    const curRow = (y + 1) * stride;
    sum[curRow] = 0;
    sqSum[curRow] = 0;
    let rSum = 0;
    let rSq = 0;
    for (let x = 0; x < w; x++) {
      const v = plane[pRow + x];
      rSum += v;
      rSq += v * v;
      sum[curRow + x + 1] = sum[prevRow + x + 1] + rSum;
      sqSum[curRow + x + 1] = sqSum[prevRow + x + 1] + rSq;
    }
  }
  return { stride, sum, sqSum, w, h };
}

function queryPyrBoxVariance(
  sat: { stride: number; sum: Float64Array; sqSum: Float64Array; w: number; h: number },
  x0: number,
  y0: number,
  x1: number,
  y1: number
): number {
  const lx0 = Math.max(0, Math.min(sat.w - 1, x0));
  const ly0 = Math.max(0, Math.min(sat.h - 1, y0));
  const lx1 = Math.max(lx0, Math.min(sat.w - 1, x1));
  const ly1 = Math.max(ly0, Math.min(sat.h - 1, y1));
  const area = (lx1 - lx0 + 1) * (ly1 - ly0 + 1);
  if (area <= 0) return 0;
  const s = sat.stride;
  const a = ly0 * s + lx0;
  const b = ly0 * s + (lx1 + 1);
  const c = (ly1 + 1) * s + lx0;
  const d = (ly1 + 1) * s + (lx1 + 1);
  const boxSum = sat.sum[d] - sat.sum[b] - sat.sum[c] + sat.sum[a];
  const boxSq = sat.sqSum[d] - sat.sqSum[b] - sat.sqSum[c] + sat.sqSum[a];
  const v = boxSq - (boxSum * boxSum) / area;
  return v > 0 ? v : 0;
}

/**
 * Searches for a TemplatePatch around (searchCenterU, searchCenterV) in targetLum using ZNCC
 * with a true 3-level coarse-to-fine pyramid (4x -> 2x -> 1x) for large search gates (e.g. 350x350 px,
 * achieving < 4 ms/frame CV time), plus Kalman local fast-path and IC-LK Gauss-Newton refinement.
 */
export function matchTemplateZNCCSubPixel(
  template: TemplatePatch,
  targetLum: Float32Array,
  imgWidth: number,
  imgHeight: number,
  searchCenterU: number,
  searchCenterV: number,
  config: AutoTrackerConfig = DEFAULT_AUTO_TRACKER_CONFIG,
  extras?: {
    icLkTemplate?: IcLkTemplate | null;
    scratch?: TrackerScratchBuffers;
  }
): SubPixelMatchResult {
  const fallbackU = Number.isFinite(searchCenterU) ? searchCenterU : 0;
  const fallbackV = Number.isFinite(searchCenterV) ? searchCenterV : 0;

  // Reject zero-variance / flat templates immediately to prevent NaN or arbitrary locks
  if (
    !Number.isFinite(template.stdDev) ||
    template.stdDev < MIN_PATCH_STDDEV ||
    !Number.isFinite(searchCenterU) ||
    !Number.isFinite(searchCenterV) ||
    imgWidth <= 0 ||
    imgHeight <= 0
  ) {
    return {
      matched: false,
      u: fallbackU,
      v: fallbackV,
      intU: Math.round(fallbackU),
      intV: Math.round(fallbackV),
      znccScore: 0,
    };
  }

  const srX = Math.max(
    2,
    Math.round(
      typeof config.searchWidth === 'number' && Number.isFinite(config.searchWidth) && config.searchWidth >= 4
        ? config.searchWidth * 0.5
        : config.searchRadius
    )
  );
  const srY = Math.max(
    2,
    Math.round(
      typeof config.searchHeight === 'number' && Number.isFinite(config.searchHeight) && config.searchHeight >= 4
        ? config.searchHeight * 0.5
        : config.searchRadius
    )
  );
  const srMax = Math.max(srX, srY);
  const r = template.radius;
  const minU = Math.max(r + 1, Math.round(searchCenterU) - srX);
  const maxU = Math.min(imgWidth - r - 2, Math.round(searchCenterU) + srX);
  const minV = Math.max(r + 1, Math.round(searchCenterV) - srY);
  const maxV = Math.min(imgHeight - r - 2, Math.round(searchCenterV) + srY);

  if (minU > maxU || minV > maxV) {
    return {
      matched: false,
      u: fallbackU,
      v: fallbackV,
      intU: Math.round(fallbackU),
      intV: Math.round(fallbackV),
      znccScore: 0,
    };
  }

  const predUClamped = Math.max(minU, Math.min(maxU, Math.round(searchCenterU)));
  const predVClamped = Math.max(minV, Math.min(maxV, Math.round(searchCenterV)));

  let bestU = predUClamped;
  let bestV = predVClamped;
  let bestScore = -2;

  // Step 1: Kalman-predicted local fast-path (+/-5 px) BEFORE building any full-ROI SAT or pyramid!
  // When a strict interior peak exceeds 0.88 ZNCC, completes in < 0.25 ms regardless of search box size.
  let fastPathLocked = false;
  const fastR = Math.min(5, srX, srY);
  if (fastR >= 2) {
    const fMinU = Math.max(minU, predUClamped - fastR);
    const fMaxU = Math.min(maxU, predUClamped + fastR);
    const fMinV = Math.max(minV, predVClamped - fastR);
    const fMaxV = Math.min(maxV, predVClamped + fastR);
    let fBestU = predUClamped;
    let fBestV = predVClamped;
    let fBestScore = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, predUClamped, predVClamped);

    for (let v = fMinV; v <= fMaxV; v += 2) {
      for (let u = fMinU; u <= fMaxU; u += 2) {
        const s = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, u, v);
        if (s > fBestScore) {
          fBestScore = s;
          fBestU = u;
          fBestV = v;
        }
      }
    }
    if (fBestScore >= 0.78) {
      const rMinU = Math.max(fMinU, fBestU - 2);
      const rMaxU = Math.min(fMaxU, fBestU + 2);
      const rMinV = Math.max(fMinV, fBestV - 2);
      const rMaxV = Math.min(fMaxV, fBestV + 2);
      for (let v = rMinV; v <= rMaxV; v++) {
        for (let u = rMinU; u <= rMaxU; u++) {
          const s = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, u, v);
          if (s > fBestScore) {
            fBestScore = s;
            fBestU = u;
            fBestV = v;
          }
        }
      }
      const isInteriorPeak =
        fBestU > fMinU && fBestU < fMaxU && fBestV > fMinV && fBestV < fMaxV;
      if (isInteriorPeak && fBestScore >= 0.88) {
        bestU = fBestU;
        bestV = fBestV;
        bestScore = Math.max(
          fBestScore,
          evaluateHybridMatchAtPoint(template, targetLum, imgWidth, imgHeight, bestU, bestV)
        );
        fastPathLocked = true;
      }
    }
  }

  const searchSpanW = maxU - minU + 1;
  const searchSpanH = maxV - minV + 1;
  const useThreeLevelPyramid =
    !fastPathLocked &&
    config.enableCoarseToFine !== false &&
    Math.max(searchSpanW, searchSpanH) >= 88;

  if (useThreeLevelPyramid) {
    // True 3-Level Coarse-to-Fine Pyramid (4x -> 2x -> 1x) inside zero-allocation scratch memory:
    // Cuts 350x350 search gate CV time from ~39 ms down to < 3 ms/frame.
    const roiX0 = Math.max(0, minU - r);
    const roiY0 = Math.max(0, minV - r);
    const roiX1 = Math.min(imgWidth - 1, maxU + r);
    const roiY1 = Math.min(imgHeight - 1, maxV + r);
    const roiW = roiX1 - roiX0 + 1;
    const roiH = roiY1 - roiY0 + 1;

    const w2Est = Math.max(1, roiW >> 1);
    const h2Est = Math.max(1, roiH >> 1);
    const pyr2Plane = extras?.scratch
      ? extras.scratch.getPyr2(w2Est * h2Est)
      : new Float32Array(w2Est * h2Est);
    const { w: w2, h: h2 } = downsampleRoi2xInto(
      targetLum,
      imgWidth,
      roiX0,
      roiY0,
      roiW,
      roiH,
      pyr2Plane
    );

    const w4Est = Math.max(1, w2 >> 1);
    const h4Est = Math.max(1, h2 >> 1);
    const pyr4Plane = extras?.scratch
      ? extras.scratch.getPyr4(w4Est * h4Est)
      : new Float32Array(w4Est * h4Est);
    const { w: w4, h: h4 } = downsampleRoi2xInto(pyr2Plane, w2, 0, 0, w2, h2, pyr4Plane);

    const tpl2 = getOrBuildPyramidTemplate(template, 2);
    const tpl4 = getOrBuildPyramidTemplate(template, 4);
    const r4 = tpl4.radius;
    const r2 = tpl2.radius;

    // Level 2 (4x coarse scan with O(1) 4x SAT flat-region rejection)
    const pyr4Seeds: Array<{ u4: number; v4: number; score: number }> = [];
    if (tpl4.stdDev >= MIN_PATCH_STDDEV && w4 > 2 * r4 + 2 && h4 > 2 * r4 + 2) {
      const sat4 = buildPyramidSat(pyr4Plane, w4, h4, extras?.scratch);
      const sat4MinVar = Math.max(
        MIN_TARGET_VARIANCE_SQ * 1e4,
        tpl4.stdDev * tpl4.stdDev * 0.0025
      );
      const minU4 = Math.max(r4, Math.floor((minU - roiX0) * 0.25));
      const maxU4 = Math.min(w4 - r4 - 1, Math.ceil((maxU - roiX0) * 0.25));
      const minV4 = Math.max(r4, Math.floor((minV - roiY0) * 0.25));
      const maxV4 = Math.min(h4 - r4 - 1, Math.ceil((maxV - roiY0) * 0.25));
      for (let v4 = minV4; v4 <= maxV4; v4++) {
        for (let u4 = minU4; u4 <= maxU4; u4++) {
          if (queryPyrBoxVariance(sat4, u4 - r4, v4 - r4, u4 + r4, v4 + r4) < sat4MinVar) continue;
          const s = evaluateZNCCAtPoint(tpl4, pyr4Plane, w4, h4, u4, v4);
          if (s > 0.15) {
            pyr4Seeds.push({ u4, v4, score: s });
          }
        }
      }
    }

    // Always include Kalman predicted center at 4x
    const predU4 = Math.max(r4, Math.min(w4 - r4 - 1, Math.round((predUClamped - roiX0) * 0.25)));
    const predV4 = Math.max(r4, Math.min(h4 - r4 - 1, Math.round((predVClamped - roiY0) * 0.25)));
    pyr4Seeds.push({ u4: predU4, v4: predV4, score: 0.16 });

    pyr4Seeds.sort((a, b) => b.score - a.score);
    const top3At4x: Array<{ u4: number; v4: number; score: number }> = [];
    const nms4 = Math.max(2, r4);
    for (const c of pyr4Seeds) {
      if (!top3At4x.some((s) => Math.hypot(s.u4 - c.u4, s.v4 - c.v4) < nms4)) {
        top3At4x.push(c);
        if (top3At4x.length >= 3) break;
      }
    }

    // Level 1 (2x refinement around top-3 4x candidates)
    const minU2 = Math.max(r2, Math.floor((minU - roiX0) * 0.5));
    const maxU2 = Math.min(w2 - r2 - 1, Math.ceil((maxU - roiX0) * 0.5));
    const minV2 = Math.max(r2, Math.floor((minV - roiY0) * 0.5));
    const maxV2 = Math.min(h2 - r2 - 1, Math.ceil((maxV - roiY0) * 0.5));
    const top2At2x: Array<{ u2: number; v2: number; score: number }> = [];

    if (tpl2.stdDev >= MIN_PATCH_STDDEV && minU2 <= maxU2 && minV2 <= maxV2) {
      for (const seed4 of top3At4x) {
        const cU2 = seed4.u4 * 2;
        const cV2 = seed4.v4 * 2;
        const lMinU2 = Math.max(minU2, cU2 - 4);
        const lMaxU2 = Math.min(maxU2, cU2 + 4);
        const lMinV2 = Math.max(minV2, cV2 - 4);
        const lMaxV2 = Math.min(maxV2, cV2 + 4);
        let bU2 = Math.max(minU2, Math.min(maxU2, cU2));
        let bV2 = Math.max(minV2, Math.min(maxV2, cV2));
        let bS2 = -2;
        for (let v2 = lMinV2; v2 <= lMaxV2; v2++) {
          for (let u2 = lMinU2; u2 <= lMaxU2; u2++) {
            const s = evaluateZNCCAtPoint(tpl2, pyr2Plane, w2, h2, u2, v2);
            if (s > bS2) {
              bS2 = s;
              bU2 = u2;
              bV2 = v2;
            }
          }
        }
        top2At2x.push({ u2: bU2, v2: bV2, score: bS2 });
      }
      top2At2x.sort((a, b) => b.score - a.score);
    } else {
      for (const seed4 of top3At4x) {
        top2At2x.push({ u2: seed4.u4 * 2, v2: seed4.v4 * 2, score: seed4.score });
      }
    }

    // Level 0 (1x fine refinement around top-2 2x winners + 3x3 Hybrid Intensity/Sobel polish)
    const refine1xCount = Math.min(2, top2At2x.length);
    for (let k = 0; k < refine1xCount; k++) {
      const cU = roiX0 + top2At2x[k].u2 * 2;
      const cV = roiY0 + top2At2x[k].v2 * 2;
      const rMinU = Math.max(minU, cU - 3);
      const rMaxU = Math.min(maxU, cU + 3);
      const rMinV = Math.max(minV, cV - 3);
      const rMaxV = Math.min(maxV, cV + 3);
      for (let v = rMinV; v <= rMaxV; v++) {
        for (let u = rMinU; u <= rMaxU; u++) {
          const score = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, u, v);
          if (score > bestScore) {
            bestScore = score;
            bestU = u;
            bestV = v;
          }
        }
      }
    }

    // Re-score 3x3 neighborhood of 1x winner with Multi-Cue Hybrid (Intensity + Sobel Gradient)
    let hybridBest = -2;
    let hU = bestU;
    let hV = bestV;
    for (let dy = -1; dy <= 1; dy++) {
      const vv = bestV + dy;
      if (vv < minV || vv > maxV) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const uu = bestU + dx;
        if (uu < minU || uu > maxU) continue;
        const hScore = evaluateHybridMatchAtPoint(template, targetLum, imgWidth, imgHeight, uu, vv);
        if (hScore > hybridBest) {
          hybridBest = hScore;
          hU = uu;
          hV = vv;
        }
      }
    }
    if (hybridBest > -1) {
      bestScore = Math.max(bestScore, hybridBest);
      bestU = hU;
      bestV = hV;
    }
  } else if (!fastPathLocked) {
    // Medium/small search windows: 2D Integral Image SAT + 2-level coarse-to-fine or direct scan
    const satX0 = Math.max(0, minU - r);
    const satY0 = Math.max(0, minV - r);
    const satX1 = Math.min(imgWidth - 1, maxU + r);
    const satY1 = Math.min(imgHeight - 1, maxV + r);
    const sat = buildRoiIntegralImages(
      targetLum,
      imgWidth,
      imgHeight,
      satX0,
      satY0,
      satX1 - satX0 + 1,
      satY1 - satY0 + 1,
      extras?.scratch
    );
    const satMinVar = Math.max(
      MIN_TARGET_VARIANCE_SQ * 1e4,
      template.stdDev * template.stdDev * 0.0025
    );

    const evalFastZncc = (u: number, v: number): number => {
      if (queryIntegralBoxVariance(sat, u - r, v - r, u + r, v + r) < satMinVar) return 0;
      return evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, u, v);
    };

    const evalHybrid = (u: number, v: number): number => {
      if (queryIntegralBoxVariance(sat, u - r, v - r, u + r, v + r) < satMinVar) return 0;
      return evaluateHybridMatchAtPoint(template, targetLum, imgWidth, imgHeight, u, v);
    };

    const useCoarse = Boolean(config.enableCoarseToFine) && srMax >= 12;
    if (useCoarse) {
      const stride = srMax >= 32 ? 3 : 2;
      const topCandidates: Array<{ u: number; v: number; score: number }> = [];

      for (let v = minV; v <= maxV; v += stride) {
        for (let u = minU; u <= maxU; u += stride) {
          const coarseScore = evalFastZncc(u, v);
          if (coarseScore > bestScore) {
            bestScore = coarseScore;
            bestU = u;
            bestV = v;
          }
          if (coarseScore > 0.15) {
            topCandidates.push({ u, v, score: coarseScore });
          }
        }
      }

      const predScore = evalFastZncc(predUClamped, predVClamped);
      topCandidates.push({ u: predUClamped, v: predVClamped, score: predScore });

      topCandidates.sort((a, b) => b.score - a.score);
      const refineSeeds: Array<{ u: number; v: number; score: number }> = [];
      for (const c of topCandidates) {
        if (!refineSeeds.some((s) => Math.hypot(s.u - c.u, s.v - c.v) < stride)) {
          refineSeeds.push(c);
          if (refineSeeds.length >= 5) break;
        }
      }
      if (refineSeeds.length === 0) {
        refineSeeds.push({ u: bestU, v: bestV, score: bestScore });
      }

      const visited = new Set<number>();
      bestScore = -2;

      for (const cand of refineSeeds) {
        const rMinU = Math.max(minU, cand.u - stride);
        const rMaxU = Math.min(maxU, cand.u + stride);
        const rMinV = Math.max(minV, cand.v - stride);
        const rMaxV = Math.min(maxV, cand.v + stride);
        for (let v = rMinV; v <= rMaxV; v++) {
          for (let u = rMinU; u <= rMaxU; u++) {
            const key = v * imgWidth + u;
            if (visited.has(key)) continue;
            visited.add(key);
            const score = evalFastZncc(u, v);
            if (score > bestScore) {
              bestScore = score;
              bestU = u;
              bestV = v;
            }
          }
        }
      }

      let hybridBest = -2;
      let hU = bestU;
      let hV = bestV;
      for (let dy = -1; dy <= 1; dy++) {
        const vv = bestV + dy;
        if (vv < minV || vv > maxV) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const uu = bestU + dx;
          if (uu < minU || uu > maxU) continue;
          const hScore = evalHybrid(uu, vv);
          if (hScore > hybridBest) {
            hybridBest = hScore;
            hU = uu;
            hV = vv;
          }
        }
      }
      if (hybridBest > -1) {
        bestScore = hybridBest;
        bestU = hU;
        bestV = hV;
      }
    } else {
      for (let v = minV; v <= maxV; v++) {
        for (let u = minU; u <= maxU; u++) {
          const score = evalFastZncc(u, v);
          if (score > bestScore) {
            bestScore = score;
            bestU = u;
            bestV = v;
          }
        }
      }
      bestScore = Math.max(bestScore, evalHybrid(bestU, bestV));
    }
  }

  if (!Number.isFinite(bestScore) || bestScore < -1) {
    return {
      matched: false,
      u: fallbackU,
      v: fallbackV,
      intU: Math.round(fallbackU),
      intV: Math.round(fallbackV),
      znccScore: 0,
    };
  }

  // Strictly concave 2D Sub-Pixel Parabolic Peak Fitting as initial sub-pixel seed
  let deltaU = 0;
  let deltaV = 0;

  if (bestU > minU && bestU < maxU) {
    const sLeft = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, bestU - 1, bestV);
    const sCenter = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, bestU, bestV);
    const sRight = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, bestU + 1, bestV);
    deltaU = refineParabolicSubPixelOffset(sLeft, sCenter, sRight);
  }

  if (bestV > minV && bestV < maxV) {
    const sUp = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, bestU, bestV - 1);
    const sCenter = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, bestU, bestV);
    const sDown = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, bestU, bestV + 1);
    deltaV = refineParabolicSubPixelOffset(sUp, sCenter, sDown);
  }

  let subU = bestU + deltaU;
  let subV = bestV + deltaV;
  let subpixelMethod: SubPixelRefinementMethod = 'zncc_parabolic';

  // Upgrade to Inverse Compositional Lucas-Kanade (IC-LK) Gauss-Newton sub-pixel refinement
  const icLkTpl = extras?.icLkTemplate;
  if (
    icLkTpl &&
    icLkTpl.wellConditioned &&
    config.enableIcLkRefinement !== false &&
    bestScore >= Math.min(0.4, config.minCorrelationScore)
  ) {
    const icRes = refinePointIcLk(
      icLkTpl,
      targetLum,
      imgWidth,
      imgHeight,
      subU,
      subV,
      extras?.scratch
    );
    if (icRes.valid && icRes.deltaPx <= 2.5) {
      subU = icRes.u;
      subV = icRes.v;
      subpixelMethod = 'ic_lk_gauss_newton';
    }
  }

  return {
    matched: bestScore >= config.minCorrelationScore,
    u: Number(subU.toFixed(4)),
    v: Number(subV.toFixed(4)),
    intU: bestU,
    intV: bestV,
    znccScore: Number(bestScore.toFixed(4)),
    subpixelMethod,
  };
}

/**
 * Matches a 4-quadrant bowtie fiducial sticker inside the search window with full 0..360 deg
 * rotation invariance, projective dual-axis sub-pixel X-junction locking, and rotation-compensated
 * anchor template ZNCC identity verification (prevents jumping onto unrelated edges or corners).
 */
export function matchQuadrantBowtieInWindow(
  anchorTemplate: TemplatePatch,
  anchorOrientationRad: number,
  targetLum: Float32Array,
  imgWidth: number,
  imgHeight: number,
  searchCenterU: number,
  searchCenterV: number,
  targetRadiusPx: number,
  config: AutoTrackerConfig
): SubPixelMatchResult {
  const fallbackU = Number.isFinite(searchCenterU) ? searchCenterU : 0;
  const fallbackV = Number.isFinite(searchCenterV) ? searchCenterV : 0;
  const safeR = Math.max(5, Math.min(36, Math.round(targetRadiusPx)));

  const sr = Math.max(3, Math.round(config.searchRadius));
  const border = Math.max(safeR + 1, anchorTemplate.radius + 1);
  const minU = Math.max(border, Math.round(searchCenterU) - sr);
  const maxU = Math.min(imgWidth - border - 1, Math.round(searchCenterU) + sr);
  const minV = Math.max(border, Math.round(searchCenterV) - sr);
  const maxV = Math.min(imgHeight - border - 1, Math.round(searchCenterV) + sr);

  if (minU > maxU || minV > maxV) {
    return {
      matched: false,
      u: fallbackU,
      v: fallbackV,
      intU: Math.round(fallbackU),
      intV: Math.round(fallbackV),
      znccScore: 0,
      orientationRad: anchorOrientationRad,
      targetKind: 'quadrant-bowtie',
    };
  }

  // Stage 1: Coarse-to-fine rotation-invariant bowtie symmetry sweep
  const stride = sr >= 28 ? 3 : sr >= 14 ? 2 : 1;
  const coarseHits: Array<{ u: number; v: number; symScore: number }> = [];

  for (let v = minV; v <= maxV; v += stride) {
    for (let u = minU; u <= maxU; u += stride) {
      const ev = evaluateBowtieSymmetryAtPoint(targetLum, imgWidth, imgHeight, u, v, safeR);
      if (ev.score >= 0.22) {
        coarseHits.push({ u, v, symScore: ev.score });
      }
    }
  }

  // Always include predicted center as a candidate so fast steady targets never get missed by stride
  const predEv = evaluateBowtieSymmetryAtPoint(
    targetLum,
    imgWidth,
    imgHeight,
    Math.max(minU, Math.min(maxU, Math.round(searchCenterU))),
    Math.max(minV, Math.min(maxV, Math.round(searchCenterV))),
    safeR
  );
  coarseHits.push({
    u: Math.max(minU, Math.min(maxU, Math.round(searchCenterU))),
    v: Math.max(minV, Math.min(maxV, Math.round(searchCenterV))),
    symScore: predEv.score,
  });

  // Non-maximum suppression: select up to 4 spatially distinct local symmetry peaks
  coarseHits.sort((a, b) => b.symScore - a.symScore);
  const distinctPeaks: Array<{ u: number; v: number; symScore: number }> = [];
  const nmsRadius = Math.max(4, Math.round(safeR * 0.5));

  for (const hit of coarseHits) {
    const tooClose = distinctPeaks.some(
      (p) => Math.hypot(p.u - hit.u, p.v - hit.v) < nmsRadius
    );
    if (!tooClose) {
      distinctPeaks.push(hit);
      if (distinctPeaks.length >= 4) break;
    }
  }

  let bestCombined = -2;
  let bestResult: SubPixelMatchResult | null = null;

  for (const peak of distinctPeaks) {
    // Refine integer peak within +/- stride if stride > 1
    let localU = peak.u;
    let localV = peak.v;
    let localBest = peak.symScore;
    if (stride > 1) {
      const rMinU = Math.max(minU, peak.u - stride);
      const rMaxU = Math.min(maxU, peak.u + stride);
      const rMinV = Math.max(minV, peak.v - stride);
      const rMaxV = Math.min(maxV, peak.v + stride);
      for (let v = rMinV; v <= rMaxV; v++) {
        for (let u = rMinU; u <= rMaxU; u++) {
          const ev = evaluateBowtieSymmetryAtPoint(targetLum, imgWidth, imgHeight, u, v, safeR);
          if (ev.score > localBest) {
            localBest = ev.score;
            localU = u;
            localV = v;
          }
        }
      }
    }

    // Stage 2: Exact projective sub-pixel dual-axis X-junction intersection
    const refined = refineQuadrantBowtieCenter(
      targetLum,
      imgWidth,
      imgHeight,
      localU,
      localV,
      safeR
    );

    // Stage 3: Rotation-compensated ZNCC against the immutable Frame-0 anchor template
    // Check both dTheta and dTheta + pi (180-deg bowtie rotational symmetry) and also +/- pi/2 if polarity flipped
    const deltaTheta = refined.orientationRad - anchorOrientationRad;
    const rotZncc0 = evaluateRotatedZNCCAtPoint(
      anchorTemplate,
      targetLum,
      imgWidth,
      imgHeight,
      refined.u,
      refined.v,
      deltaTheta
    );
    const rotZnccPi = evaluateRotatedZNCCAtPoint(
      anchorTemplate,
      targetLum,
      imgWidth,
      imgHeight,
      refined.u,
      refined.v,
      deltaTheta + Math.PI
    );
    const bestRotZncc = Math.max(rotZncc0, rotZnccPi);

    // Slight proximity tie-breaker when two identical bowtie stickers sit side-by-side in the window
    const distNorm = Math.hypot(refined.u - searchCenterU, refined.v - searchCenterV) / Math.max(1, sr);
    const combinedRank = 0.65 * bestRotZncc + 0.35 * refined.confidence - 0.03 * distNorm;
    const reportedScore = Math.max(0, Math.min(1, 0.65 * Math.max(0, bestRotZncc) + 0.35 * refined.confidence));

    if (combinedRank > bestCombined) {
      bestCombined = combinedRank;
      bestResult = {
        matched: reportedScore >= config.minCorrelationScore && bestRotZncc >= Math.min(0.45, config.minCorrelationScore * 0.7),
        u: refined.u,
        v: refined.v,
        intU: Math.round(refined.u),
        intV: Math.round(refined.v),
        znccScore: Number(reportedScore.toFixed(4)),
        orientationRad: refined.orientationRad,
        targetKind: 'quadrant-bowtie',
      };
    }
  }

  if (bestResult) {
    return bestResult;
  }

  // Fallback to standard ZNCC if no bowtie peak was found at all
  const znccFallback = matchTemplateZNCCSubPixel(
    anchorTemplate,
    targetLum,
    imgWidth,
    imgHeight,
    searchCenterU,
    searchCenterV,
    config
  );
  return {
    ...znccFallback,
    orientationRad: anchorOrientationRad,
    targetKind: 'quadrant-bowtie',
  };
}

/**
 * Estimates the compact core foreground radius (in px) of a circular ball / LED / dot centered at
 * (centerU, centerV) inside an enclosing template box so a small 12 px ball inside a 36x36 box
 * is refined tightly on its true core rather than contaminated by outer hand/background clutter.
 */
function estimateCompactBlobCoreRadius(
  lum: Float32Array,
  imgWidth: number,
  imgHeight: number,
  centerU: number,
  centerV: number,
  maxRadiusPx: number
): number {
  const maxR = Math.max(4, Math.min(24, Math.round(maxRadiusPx)));
  const centerVal = sampleLuminanceBilinear(lum, imgWidth, imgHeight, centerU, centerV);

  // Sample outer ring [0.75*maxR .. 0.98*maxR] for background reference using robust median
  const bgSamples: number[] = [];
  const bgR = Math.max(4, Math.round(maxR * 0.9));
  for (let k = 0; k < 16; k++) {
    const ang = (k * Math.PI * 2) / 16;
    bgSamples.push(
      sampleLuminanceBilinear(lum, imgWidth, imgHeight, centerU + Math.cos(ang) * bgR, centerV + Math.sin(ang) * bgR)
    );
  }
  bgSamples.sort((a, b) => a - b);
  const bgMedian = bgSamples[Math.floor(bgSamples.length * 0.5)];
  const peakContrast = Math.abs(centerVal - bgMedian);
  if (peakContrast < 8) return Math.min(maxR, 7);

  const halfThresh = peakContrast * 0.35;
  let coreR = 3;
  for (let r = 2; r <= maxR; r++) {
    let ringDiffSum = 0;
    const dirs = 12;
    for (let k = 0; k < dirs; k++) {
      const ang = (k * Math.PI * 2) / dirs;
      const val = sampleLuminanceBilinear(
        lum,
        imgWidth,
        imgHeight,
        centerU + Math.cos(ang) * r,
        centerV + Math.sin(ang) * r
      );
      ringDiffSum += Math.abs(val - bgMedian);
    }
    if (ringDiffSum / dirs >= halfThresh) {
      coreR = r;
    } else if (r >= 4) {
      break;
    }
  }
  return Math.max(4, Math.min(maxR, coreR + 1));
}

/**
 * Background-subtracted intensity-weighted circular centroid refinement strictly inside a
 * tight circular disk around (coarseU, coarseV), immune to outer-box background clutter.
 */
function refineCircularCentroidLocal(
  lum: Float32Array,
  imgWidth: number,
  imgHeight: number,
  coarseU: number,
  coarseV: number,
  coreRadiusPx: number
): { found: boolean; u: number; v: number } {
  const rInner = Math.max(4, Math.min(20, Math.round(coreRadiusPx + 1.5)));
  const rInnerSq = rInner * rInner;
  const rBgIn = rInner + 1;
  const rBgOut = rInner + Math.max(3, Math.round(coreRadiusPx * 0.45));
  const cx = Math.round(coarseU);
  const cy = Math.round(coarseV);

  const bgVals: number[] = [];
  for (let dy = -rBgOut; dy <= rBgOut; dy++) {
    const y = cy + dy;
    if (y < 0 || y >= imgHeight) continue;
    for (let dx = -rBgOut; dx <= rBgOut; dx++) {
      const x = cx + dx;
      if (x < 0 || x >= imgWidth) continue;
      const d2 = dx * dx + dy * dy;
      if (d2 >= rBgIn * rBgIn && d2 <= rBgOut * rBgOut) {
        bgVals.push(lum[y * imgWidth + x]);
      }
    }
  }
  if (bgVals.length < 8) return { found: false, u: coarseU, v: coarseV };
  bgVals.sort((a, b) => a - b);
  const centerVal = sampleLuminanceBilinear(lum, imgWidth, imgHeight, coarseU, coarseV);
  const bgMedian = bgVals[Math.floor(bgVals.length * 0.5)];
  const polarity = centerVal >= bgMedian ? 1 : -1;
  // Use lower-quartile background for bright blobs (rejects bright releasing hand touching one side)
  // and upper-quartile background for dark blobs
  const bgRef =
    polarity > 0
      ? bgVals[Math.floor(bgVals.length * 0.35)]
      : bgVals[Math.floor(bgVals.length * 0.65)];

  let maxContrast = 0;
  for (let dy = -rInner; dy <= rInner; dy++) {
    const y = cy + dy;
    if (y < 0 || y >= imgHeight) continue;
    for (let dx = -rInner; dx <= rInner; dx++) {
      if (dx * dx + dy * dy > rInnerSq) continue;
      const x = cx + dx;
      if (x < 0 || x >= imgWidth) continue;
      const c = polarity * (lum[y * imgWidth + x] - bgRef);
      if (c > maxContrast) maxContrast = c;
    }
  }
  if (maxContrast < 10) return { found: false, u: coarseU, v: coarseV };

  const thresh = maxContrast * 0.32;
  let sumW = 0;
  let sumU = 0;
  let sumV = 0;
  for (let dy = -rInner; dy <= rInner; dy++) {
    const y = cy + dy;
    if (y < 0 || y >= imgHeight) continue;
    for (let dx = -rInner; dx <= rInner; dx++) {
      if (dx * dx + dy * dy > rInnerSq) continue;
      const x = cx + dx;
      if (x < 0 || x >= imgWidth) continue;
      const c = polarity * (lum[y * imgWidth + x] - bgRef);
      if (c > thresh) {
        const w = (c - thresh) * (c - thresh);
        sumW += w;
        sumU += w * x;
        sumV += w * y;
      }
    }
  }

  if (sumW <= 1e-6) return { found: false, u: coarseU, v: coarseV };
  return {
    found: true,
    u: sumU / sumW,
    v: sumV / sumW,
  };
}

/**
 * Detects whether a moving target at local (u, v) is overlapping a bright static background
 * structure (e.g. a white vertical calibration ruler) and, if so, executes an occlusion-masked
 * IC-LK Gauss-Newton alignment using exclusively the unoccluded circular arcs/gradients so
 * partial static-structure cancellation cannot pull the sub-pixel center off trajectory.
 */
function refineWithStaticRulerMasking(params: {
  icLkTpl: IcLkTemplate;
  fgField: Float32Array;
  rawField: Float32Array;
  fieldWidth: number;
  fieldHeight: number;
  roiX: number;
  roiY: number;
  bgModel: StaticBackgroundModel;
  initU: number;
  initV: number;
  scratch?: TrackerScratchBuffers;
}): { applied: boolean; hasOverlap: boolean; u: number; v: number } {
  const { icLkTpl, fgField, rawField, fieldWidth, fieldHeight, roiX, roiY, bgModel, initU, initV, scratch } =
    params;
  if (!icLkTpl.wellConditioned) {
    return { applied: false, hasOverlap: false, u: initU, v: initV };
  }

  const r = icLkTpl.radius;
  const size = icLkTpl.size;
  const n = size * size;
  const bg = bgModel.bgFrame;
  const bgW = bgModel.width;
  const bgH = bgModel.height;

  // Estimate room ambient background from 25th percentile of static bgFrame around patch border
  const borderBuf = scratch ? scratch.getBorderSamples(size * 4) : new Float32Array(size * 4);
  let bCnt = 0;
  const gxCenter = Math.round(initU + roiX);
  const gyCenter = Math.round(initV + roiY);
  for (let d = -r - 2; d <= r + 2; d += 2) {
    const bx1 = Math.max(0, Math.min(bgW - 1, gxCenter + d));
    const byTop = Math.max(0, Math.min(bgH - 1, gyCenter - r - 2));
    const byBot = Math.max(0, Math.min(bgH - 1, gyCenter + r + 2));
    borderBuf[bCnt++] = bg[byTop * bgW + bx1];
    borderBuf[bCnt++] = bg[byBot * bgW + bx1];
  }
  const roomAmbient = bCnt > 0 ? computeSmallMedianInPlace(borderBuf, bCnt) : 0;

  // Check if any high-weight pixels inside the target disk overlap a bright static ruler/bar
  let overlapWeight = 0;
  let totalWeight = 0;
  const dynWeights = new Float32Array(n);
  let idx = 0;
  for (let dy = -r; dy <= r; dy++) {
    const gy = Math.max(0, Math.min(bgH - 1, Math.round(initV + dy + roiY)));
    const bRow = gy * bgW;
    const ly = Math.max(0, Math.min(fieldHeight - 1, Math.round(initV + dy)));
    const fRow = ly * fieldWidth;
    for (let dx = -r; dx <= r; dx++) {
      const wBase = icLkTpl.weights[idx];
      if (wBase > 0) {
        totalWeight += wBase;
        const gx = Math.max(0, Math.min(bgW - 1, Math.round(initU + dx + roiX)));
        const lx = Math.max(0, Math.min(fieldWidth - 1, Math.round(initU + dx)));
        const bgVal = bg[bRow + gx];
        const rawVal = rawField[fRow + lx];
        const isBrightStatic = bgVal > roomAmbient + 38;
        const isCancelled = Math.abs(rawVal - bgVal) < 75;
        if (isBrightStatic && isCancelled) {
          overlapWeight += wBase;
          dynWeights[idx] = 0;
        } else {
          dynWeights[idx] = wBase;
        }
      }
      idx += 1;
    }
  }

  const overlapRatio = totalWeight > 1e-6 ? overlapWeight / totalWeight : 0;
  if (overlapRatio < 0.04) {
    return { applied: false, hasOverlap: false, u: initU, v: initV };
  }

  // Recompute masked 2x2 Gauss-Newton Hessian strictly over unoccluded pixels
  let wSum = 0;
  let h00 = 0;
  let h01 = 0;
  let h11 = 0;
  for (let i = 0; i < n; i++) {
    const w = dynWeights[i];
    if (w <= 0) continue;
    wSum += w;
    const gx = icLkTpl.tx[i];
    const gy = icLkTpl.ty[i];
    h00 += w * gx * gx;
    h01 += w * gx * gy;
    h11 += w * gy * gy;
  }

  const det = h00 * h11 - h01 * h01;
  const trace = h00 + h11;
  const disc = Math.sqrt(Math.max(0, (h00 - h11) * (h00 - h11) + 4 * h01 * h01));
  const lMin = 0.5 * (trace - disc);
  const lMax = 0.5 * (trace + disc);
  const cond = lMin > 1e-12 ? lMax / lMin : Number.POSITIVE_INFINITY;
  if (wSum < totalWeight * 0.22 || det <= 1e-4 || cond > 120) {
    return { applied: false, hasOverlap: true, u: initU, v: initV };
  }

  const invH00 = h11 / det;
  const invH01 = -h01 / det;
  const invH11 = h00 / det;

  // Precompute unoccluded template mean & RMS so masked contrast normalization is exact
  let tMean = 0;
  for (let i = 0; i < n; i++) {
    if (dynWeights[i] > 0) tMean += dynWeights[i] * icLkTpl.tNorm[i];
  }
  tMean /= wSum;
  let tVar = 0;
  for (let i = 0; i < n; i++) {
    const w = dynWeights[i];
    if (w <= 0) continue;
    const d = icLkTpl.tNorm[i] - tMean;
    tVar += w * d * d;
  }
  const tRms = tVar > 1e-7 ? Math.sqrt(tVar / wSum) : 0;
  if (tRms < 1e-4) return { applied: false, hasOverlap: true, u: initU, v: initV };

  const sampleBuf = scratch ? scratch.getIcLkSample(n) : new Float32Array(n);
  let u = initU;
  let v = initV;
  for (let iter = 0; iter < 8; iter++) {
    let sumI = 0;
    let p = 0;
    for (let dy = -r; dy <= r; dy++) {
      const sy = v + dy;
      for (let dx = -r; dx <= r; dx++) {
        const w = dynWeights[p];
        if (w > 0) {
          const val = sampleLuminanceBilinear(fgField, fieldWidth, fieldHeight, u + dx, sy);
          sampleBuf[p] = val;
          sumI += w * val;
        }
        p += 1;
      }
    }
    const meanI = sumI / wSum;
    let varI = 0;
    for (let i = 0; i < n; i++) {
      const w = dynWeights[i];
      if (w <= 0) continue;
      const d = sampleBuf[i] - meanI;
      varI += w * d * d;
    }
    const rmsI = varI > 1e-7 ? Math.sqrt(varI / wSum) : 0;
    if (rmsI < 1e-4) break;
    const scaleRatio = tRms / rmsI;

    let b0 = 0;
    let b1 = 0;
    for (let i = 0; i < n; i++) {
      const w = dynWeights[i];
      if (w <= 0) continue;
      const iScaled = (sampleBuf[i] - meanI) * scaleRatio + tMean;
      const err = iScaled - icLkTpl.tNorm[i];
      b0 += w * icLkTpl.tx[i] * err;
      b1 += w * icLkTpl.ty[i] * err;
    }

    let du = -(invH00 * b0 + invH01 * b1);
    let dv = -(invH01 * b0 + invH11 * b1);
    if (!Number.isFinite(du) || !Number.isFinite(dv)) break;
    const stepMag = Math.hypot(du, dv);
    if (stepMag > 1.2) {
      du *= 1.2 / stepMag;
      dv *= 1.2 / stepMag;
    }
    if (Math.hypot(u + du - initU, v + dv - initV) > 3.5) break;
    u += du;
    v += dv;
    if (stepMag < IC_LK_CONSTANTS.CONVERGENCE_EPS_PX) break;
  }

  return { applied: true, hasOverlap: true, u, v };
}

/**
 * Refines a small moving ball (6-24 px diameter) on the foreground residual field `F = |I - bg|`
 * using an adaptive local noise floor `thresh = max(12, 3 * noiseSigma)` and intensity-weighted
 * centroid strictly inside the inner template radius (ignoring static-background pixels).
 */
function refineForegroundBlobCentroid(
  fgField: Float32Array,
  imgWidth: number,
  imgHeight: number,
  coarseU: number,
  coarseV: number,
  innerRadiusPx: number,
  scratch?: TrackerScratchBuffers
): { found: boolean; u: number; v: number; peakResidual: number; activeAreaPx: number } {
  const rInner = Math.max(4, Math.min(18, Math.round(innerRadiusPx + 1.5)));
  const rInnerSq = rInner * rInner;
  const rRingIn = rInner + 2;
  const rRingOut = rInner + 5;
  const cx = Math.round(coarseU);
  const cy = Math.round(coarseV);

  const ringCapacity = (2 * rRingOut + 1) * (2 * rRingOut + 1);
  const ringBuf = scratch ? scratch.getBorderSamples(ringCapacity) : new Float32Array(ringCapacity);
  let ringCount = 0;
  for (let dy = -rRingOut; dy <= rRingOut; dy++) {
    const y = cy + dy;
    if (y < 0 || y >= imgHeight) continue;
    const rowOff = y * imgWidth;
    for (let dx = -rRingOut; dx <= rRingOut; dx++) {
      const d2 = dx * dx + dy * dy;
      if (d2 < rRingIn * rRingIn || d2 > rRingOut * rRingOut) continue;
      const x = cx + dx;
      if (x < 0 || x >= imgWidth) continue;
      ringBuf[ringCount++] = fgField[rowOff + x];
    }
  }

  let noiseSigma = 2.5;
  if (ringCount >= 8) {
    const med = computeSmallMedianInPlace(ringBuf, ringCount);
    for (let i = 0; i < ringCount; i++) {
      ringBuf[i] = Math.abs(ringBuf[i] - med);
    }
    const mad = computeSmallMedianInPlace(ringBuf, ringCount);
    noiseSigma = Math.max(1.5, 1.4826 * mad);
  }
  const thresh = Math.max(12, 3 * noiseSigma);

  let sumW = 0;
  let sumU = 0;
  let sumV = 0;
  let peakResidual = 0;
  let activeAreaPx = 0;
  for (let dy = -rInner; dy <= rInner; dy++) {
    const y = cy + dy;
    if (y < 0 || y >= imgHeight) continue;
    const rowOff = y * imgWidth;
    for (let dx = -rInner; dx <= rInner; dx++) {
      if (dx * dx + dy * dy > rInnerSq) continue;
      const x = cx + dx;
      if (x < 0 || x >= imgWidth) continue;
      const fVal = fgField[rowOff + x];
      if (fVal > peakResidual) peakResidual = fVal;
      if (fVal > thresh) {
        const w = fVal - thresh;
        sumW += w;
        sumU += w * x;
        sumV += w * y;
        activeAreaPx += 1;
      }
    }
  }

  if (sumW <= 1e-6 || activeAreaPx < 4) {
    return { found: false, u: coarseU, v: coarseV, peakResidual, activeAreaPx };
  }
  return {
    found: true,
    u: sumU / sumW,
    v: sumV / sumW,
    peakResidual,
    activeAreaPx,
  };
}

/**
 * Matches a circular dot / ball / retro-reflective blob inside the search window by combining
 * Masked Hybrid ZNCC location lock with IC-LK Gauss-Newton / foreground-residual intensity-weighted
 * centroid refinement (with adaptive noise threshold `max(12, 3*noiseSigma)` and canonical profile check)
 * and static-ruler overlap protection.
 */
function matchCircularBlobInWindow(
  template: TemplatePatch,
  targetLum: Float32Array,
  imgWidth: number,
  imgHeight: number,
  searchCenterU: number,
  searchCenterV: number,
  blobRadiusPx: number,
  config: AutoTrackerConfig,
  extras?: {
    icLkTemplate?: IcLkTemplate | null;
    scratch?: TrackerScratchBuffers;
    rawField?: Float32Array;
    bgModel?: StaticBackgroundModel | null;
    roiX?: number;
    roiY?: number;
    canonicalProfile?: { peakResidual: number; activeAreaPx: number } | null;
  }
): SubPixelMatchResult & { hasStaticBgOverlap?: boolean } {
  const coarse = matchTemplateZNCCSubPixel(
    template,
    targetLum,
    imgWidth,
    imgHeight,
    searchCenterU,
    searchCenterV,
    config,
    { icLkTemplate: extras?.icLkTemplate, scratch: extras?.scratch }
  );
  if (!coarse.matched && coarse.znccScore < 0.4) {
    return { ...coarse, targetKind: 'circular-blob', hasStaticBgOverlap: false };
  }

  // If static background suppression is active, check for bright static-ruler overlap inside target disk
  if (extras?.bgModel && extras.rawField && extras.icLkTemplate) {
    const rulerGuard = refineWithStaticRulerMasking({
      icLkTpl: extras.icLkTemplate,
      fgField: targetLum,
      rawField: extras.rawField,
      fieldWidth: imgWidth,
      fieldHeight: imgHeight,
      roiX: extras.roiX ?? 0,
      roiY: extras.roiY ?? 0,
      bgModel: extras.bgModel,
      initU: coarse.intU,
      initV: coarse.intV,
      scratch: extras.scratch,
    });
    if (rulerGuard.hasOverlap) {
      if (rulerGuard.applied) {
        return {
          ...coarse,
          u: Number(rulerGuard.u.toFixed(4)),
          v: Number(rulerGuard.v.toFixed(4)),
          intU: Math.round(rulerGuard.u),
          intV: Math.round(rulerGuard.v),
          targetKind: 'circular-blob',
          subpixelMethod: 'ic_lk_gauss_newton',
          hasStaticBgOverlap: true,
        };
      }
      return { ...coarse, targetKind: 'circular-blob', hasStaticBgOverlap: true };
    }
  }

  // Small moving ball (6-24 px diameter) with Bg-Sub Active:
  // Refine to foreground blob intensity-weighted centroid inside inner template radius using
  // adaptive local threshold > max(12, 3*noiseSigma), while preserving IC-LK precision on sharp targets.
  if (extras?.bgModel && blobRadiusPx <= 14) {
    const fgCentroid = refineForegroundBlobCentroid(
      targetLum,
      imgWidth,
      imgHeight,
      coarse.u,
      coarse.v,
      blobRadiusPx,
      extras.scratch
    );
    if (fgCentroid.found) {
      // Guard against a much larger/dimmer nearby moving hand by verifying profile compatibility with t0
      const prof = extras.canonicalProfile;
      const areaRatio = prof && prof.activeAreaPx > 0 ? fgCentroid.activeAreaPx / prof.activeAreaPx : 1;
      const profileCompatible = areaRatio >= 0.25 && areaRatio <= 3.6;
      const shiftFromCoarse = Math.hypot(fgCentroid.u - coarse.u, fgCentroid.v - coarse.v);

      if (profileCompatible && shiftFromCoarse <= Math.max(2.5, blobRadiusPx * 0.5)) {
        // When IC-LK also converged closely (< 0.45 px agreement), keep exact IC-LK or smooth blend;
        // when motion blur degraded IC-LK, foreground weighted centroid locks cleanly onto the ball center!
        const finalU =
          coarse.subpixelMethod === 'ic_lk_gauss_newton' && shiftFromCoarse <= 0.45
            ? 0.65 * coarse.u + 0.35 * fgCentroid.u
            : fgCentroid.u;
        const finalV =
          coarse.subpixelMethod === 'ic_lk_gauss_newton' && shiftFromCoarse <= 0.45
            ? 0.65 * coarse.v + 0.35 * fgCentroid.v
            : fgCentroid.v;
        return {
          ...coarse,
          u: Number(finalU.toFixed(4)),
          v: Number(finalV.toFixed(4)),
          intU: Math.round(finalU),
          intV: Math.round(finalV),
          targetKind: 'circular-blob',
          subpixelMethod:
            coarse.subpixelMethod === 'ic_lk_gauss_newton' && shiftFromCoarse <= 0.45
              ? 'ic_lk_gauss_newton'
              : 'circular_centroid',
          hasStaticBgOverlap: false,
        };
      }
    }
  }

  if (extras?.bgModel && coarse.subpixelMethod === 'ic_lk_gauss_newton') {
    return { ...coarse, targetKind: 'circular-blob', hasStaticBgOverlap: false };
  }

  const localSnap = refineCircularCentroidLocal(
    targetLum,
    imgWidth,
    imgHeight,
    coarse.u,
    coarse.v,
    blobRadiusPx
  );

  if (
    localSnap.found &&
    Math.hypot(localSnap.u - coarse.u, localSnap.v - coarse.v) <= Math.max(2.2, blobRadiusPx * 0.45)
  ) {
    return {
      ...coarse,
      u: Number(localSnap.u.toFixed(4)),
      v: Number(localSnap.v.toFixed(4)),
      intU: Math.round(localSnap.u),
      intV: Math.round(localSnap.v),
      targetKind: 'circular-blob',
      subpixelMethod: 'circular_centroid',
      hasStaticBgOverlap: false,
    };
  }

  const boxHalf = Math.max(6, Math.round(blobRadiusPx * 1.35));
  const snap = snapCircularBlobInRoi(targetLum, imgWidth, imgHeight, {
    x: coarse.u - boxHalf,
    y: coarse.v - boxHalf,
    width: boxHalf * 2,
    height: boxHalf * 2,
  });

  if (snap.found && Math.hypot(snap.u - coarse.u, snap.v - coarse.v) <= Math.max(2.2, blobRadiusPx * 0.4)) {
    return {
      ...coarse,
      u: snap.u,
      v: snap.v,
      intU: Math.round(snap.u),
      intV: Math.round(snap.v),
      targetKind: 'circular-blob',
      subpixelMethod: 'circular_centroid',
      hasStaticBgOverlap: false,
    };
  }

  return { ...coarse, targetKind: 'circular-blob', hasStaticBgOverlap: false };
}

/**
 * Adaptively blends a newly matched patch into the reference template to handle gradual
 * illumination, motion blur, or background-release changes while preserving spatial weighting
 * and Sobel gradient signatures.
 */
export function evolveTemplatePatch(
  reference: TemplatePatch,
  currentPatch: TemplatePatch,
  evolutionRate: number
): TemplatePatch {
  const alpha = Math.max(0, Math.min(0.5, evolutionRate));
  if (
    alpha <= 0 ||
    reference.luminance.length !== currentPatch.luminance.length ||
    currentPatch.stdDev < MIN_PATCH_STDDEV
  ) {
    return reference;
  }

  const n = reference.luminance.length;
  const maskShape: TemplateMaskShape = reference.maskShape ?? 'circular_gaussian';
  const weights = reference.weights ?? buildSpatialWeightMask(reference.radius, maskShape).weights;
  const weightSum = reference.weightSum ?? n;
  const blended = new Float32Array(n);
  let weightedSum = 0;
  for (let i = 0; i < n; i++) {
    const val = (1 - alpha) * reference.luminance[i] + alpha * currentPatch.luminance[i];
    blended[i] = val;
    weightedSum += weights[i] * val;
  }
  const mean = weightedSum / Math.max(1e-9, weightSum);
  const weightedZeroMean = new Float32Array(n);
  let sqSum = 0;
  for (let i = 0; i < n; i++) {
    const w = weights[i];
    if (w <= 0) continue;
    const d = blended[i] - mean;
    weightedZeroMean[i] = w * d;
    sqSum += w * d * d;
  }
  const stdDev = sqSum > 1e-7 ? Math.sqrt(sqSum) : 0;
  if (stdDev < MIN_PATCH_STDDEV) {
    return reference;
  }

  const { gradMag, gradMean, gradStdDev } = computePatchSobelGradient(
    blended,
    reference.width,
    weights,
    weightSum
  );

  return {
    ...reference,
    luminance: blended,
    mean,
    stdDev,
    maskShape,
    weights,
    weightSum,
    weightedZeroMean,
    gradMag,
    gradMean,
    gradStdDev,
  };
}

/**
 * Unified frame pixel sampler for ZNCC auto-tracking across both `UnifiedFrameSource`
 * (.AVI, Photo-JPEG .MOV, .GIF, image sequences, single images) and native HTML5 `<video>`.
 * Always samples at FULL NATIVE RESOLUTION (never CSS-scaled display canvas).
 */
export async function sampleFrameImageDataFromViewport(
  frameSource: UnifiedFrameSource | null,
  videoElement: HTMLVideoElement | null,
  frameIndex: number
): Promise<ImageData | null> {
  if (frameSource) {
    return await extractImageDataFromFrameSource(frameSource, frameIndex);
  }

  if (
    videoElement &&
    videoElement.readyState >= 2 &&
    videoElement.videoWidth > 0 &&
    videoElement.videoHeight > 0
  ) {
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = videoElement.videoWidth;
      canvas.height = videoElement.videoHeight;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(videoElement, 0, 0, canvas.width, canvas.height);
        return ctx.getImageData(0, 0, canvas.width, canvas.height);
      }
    }
  }

  return null;
}

/**
 * Extracts a linear luminance buffer from any `UnifiedFrameSource` (or HTML5 `<video>`).
 * For high-bit-depth raw cameras (`.cine`, `.mraw`, 16-bit `.tiff`), prefers `getRawLumaFrame()`
 * so 10/12/16-bit sensor precision is preserved untouched by display tone-mapping (Black/White/Gamma).
 */
export async function sampleFrameLuminanceFromViewport(
  frameSource: UnifiedFrameSource | null,
  videoElement: HTMLVideoElement | null,
  frameIndex: number
): Promise<SampledTrackingFrame | null> {
  if (frameSource && typeof frameSource.getRawLumaFrame === 'function') {
    const raw = await frameSource.getRawLumaFrame(frameIndex);
    if (raw && raw.width > 0 && raw.height > 0 && raw.data.length === raw.width * raw.height) {
      return {
        width: raw.width,
        height: raw.height,
        luminance: raw.data,
        rgba: null,
        isRawLuma: true,
      };
    }
  }

  const imgData = await sampleFrameImageDataFromViewport(frameSource, videoElement, frameIndex);
  if (!imgData) return null;
  return {
    width: imgData.width,
    height: imgData.height,
    luminance: extractLuminanceBuffer(imgData),
    rgba: imgData.data,
    isRawLuma: false,
  };
}

/**
 * Decodes a single full-resolution frame (both RGBA ImageData for visual display and linear
 * luminance Float32Array for fiducial center snapping) from either a UnifiedFrameSource or a video URL.
 */
export async function decodeSingleStudioFrame(params: {
  frameSource: UnifiedFrameSource | null;
  videoUrl: string;
  playbackFps: number;
  frameIndex: number;
  frameTimestampsSec?: number[];
  signal?: AbortSignal;
}): Promise<DecodedStudioFrame | null> {
  const { frameSource, videoUrl, playbackFps, frameIndex, frameTimestampsSec, signal } = params;
  if (signal?.aborted) return null;

  if (frameSource) {
    const imgData = await extractImageDataFromFrameSource(frameSource, frameIndex);
    if (!imgData) return null;
    let lum: Float32Array | null = null;
    if (typeof frameSource.getRawLumaFrame === 'function') {
      const raw = await frameSource.getRawLumaFrame(frameIndex);
      if (raw && raw.width === imgData.width && raw.height === imgData.height) {
        lum = raw.data;
      }
    }
    return {
      width: imgData.width,
      height: imgData.height,
      imageData: imgData,
      luminance: lum ?? extractLuminanceBuffer(imgData),
      isRawLuma: Boolean(lum),
    };
  }

  if (!videoUrl || typeof document === 'undefined') return null;

  const safeFps = Math.max(1, Number.isFinite(playbackFps) ? playbackFps : 30);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.src = videoUrl;

  const waitLoaded = (): Promise<boolean> =>
    new Promise((resolve) => {
      if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        resolve(true);
        return;
      }
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('error', onErr);
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        resolve(ok);
      };
      const onReady = () => done(video.videoWidth > 0 && video.videoHeight > 0);
      const onErr = () => done(false);
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(video.videoWidth > 0 && video.videoHeight > 0), 8000);
      video.addEventListener('loadeddata', onReady);
      video.addEventListener('error', onErr);
      signal?.addEventListener('abort', onAbort, { once: true });
      video.load();
    });

  const seekTo = (sec: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (signal?.aborted) {
        resolve(false);
        return;
      }
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : sec + 1;
      const clamped = Math.max(0, Math.min(Math.max(0, dur - 1e-4), sec));
      if (Math.abs(video.currentTime - clamped) < 0.0005 && video.readyState >= 2) {
        resolve(true);
        return;
      }
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', onErr);
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        resolve(ok);
      };
      const onSeeked = () => done(true);
      const onErr = () => done(false);
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(video.readyState >= 2), 4000);
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('error', onErr);
      signal?.addEventListener('abort', onAbort, { once: true });
      video.currentTime = clamped;
    });

  try {
    const okMeta = await waitLoaded();
    if (!okMeta || signal?.aborted) return null;

    const targetSec = resolveFrameSeekTimeSec(frameIndex, safeFps, frameTimestampsSec);

    const okSeek = await seekTo(targetSec);
    if (!okSeek || signal?.aborted) return null;

    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return {
      width: canvas.width,
      height: canvas.height,
      imageData,
      luminance: extractLuminanceBuffer(imageData),
    };
  } finally {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch (err: unknown) {
      recordSwallowedException('autoTracker.cleanupStudioVideo', err);
    }
  }
}

/**
 * Stateful pure-TS tracking session shared by the Web Worker runner, Semi-Automatic step-and-confirm
 * workflow, and batch sequence tracker. Zero DOM dependencies.
 */
export interface StatefulTrackerSession {
  width: number;
  height: number;
  seedFrame: number;
  seedU: number;
  seedV: number;
  detectedKind: DetectedTargetKind;
  effectiveRadius: number;
  /** Compact foreground core radius for circular blob/LED sub-pixel centroid refinement */
  blobCoreRadiusPx: number;
  maskShape: TemplateMaskShape;
  seedOrientationRad: number;
  seedSnapConfidence: number;
  seedSaddleScore: number;
  seedSubpixelMethod: SubPixelRefinementMethod;
  preprocessing: PreprocessingOptions;
  chromaticity: ChromaticityAnalysis;
  canonicalQuadrant: CanonicalQuadrantTemplate | null;
  adaptedQuadrant: CanonicalQuadrantTemplate | null;
  /** Immutable t0 raw-field anchor patch (used when bg-sub is off or auto-disabled on pan) */
  rawAnchorPatch: TemplatePatch;
  /** Immutable t0 raw-field IC-LK template */
  rawCanonicalIcLk: IcLkTemplate | null;
  /** Immutable active t0 anchor patch (foreground-residual when bg-sub is active, else raw) */
  anchorPatch: TemplatePatch;
  /** Active immutable t0 IC-LK template */
  canonicalIcLk: IcLkTemplate | null;
  /** Zero-drift anchored EMA template: 0.85 * T_canon + 0.15 * T_recent */
  evolvingPatch: TemplatePatch;
  /** Adaptive foreground weight mask built at t0 */
  adaptiveWeights: { weights: Float32Array; weightSum: number };
  /** Static-camera temporal median background model (when enabled) */
  bgModel: StaticBackgroundModel | null;
  /** Active background suppression runtime status */
  bgSubStatus: BackgroundSuppressionStatus;
  /** Reusable zero-allocation scratch buffers */
  scratch: TrackerScratchBuffers;
  /** Previous frame's explicit ROI-anchored scalar field slice { width, height, roiX, roiY, data } for FB gate */
  prevFieldRoi: FieldRoiSlice | null;
  prevField: Float32Array | null;
  prevFieldWidth: number;
  prevFieldHeight: number;
  prevFieldOriginX: number;
  prevFieldOriginY: number;
  prevGoodU: number;
  prevGoodV: number;
  prevValidForFb: boolean;
  /** Canonical t0 foreground blob profile for hand/distractor size-brightness rejection */
  canonicalFgProfile?: { peakResidual: number; activeAreaPx: number } | null;
  kalman: Kalman2DState;
  prevU: number;
  prevV: number;
  prevAngleRad: number;
  prevScale: number;
  consecutiveMisses: number;
  config: AutoTrackerConfig;
}

/**
 * Resolves whether static background suppression should be active given user mode, target class,
 * and temporal median background model static-camera verification.
 */
function resolveBgSubStatus(
  mode: StaticBgSuppressionMode | undefined,
  detectedKind: DetectedTargetKind,
  bgModel: StaticBackgroundModel | null
): BackgroundSuppressionStatus {
  const effectiveMode: StaticBgSuppressionMode = mode ?? 'auto';
  if (effectiveMode === 'off' || !bgModel) return 'off';
  if (effectiveMode === 'auto' && detectedKind === 'quadrant-bowtie') {
    return 'off';
  }
  if (!bgModel.isCameraStatic) {
    return effectiveMode === 'on' ? 'active' : 'auto_off_pan';
  }
  return 'active';
}

/**
 * Attaches a temporal median StaticBackgroundModel to an existing session (e.g. from the Worker
 * setup phase) and refreshes active foreground-residual templates if active.
 */
export function attachBackgroundModelToSession(
  session: StatefulTrackerSession,
  bgModel: StaticBackgroundModel | null,
  seedScalarField?: Float32Array
): BackgroundSuppressionStatus {
  session.bgModel = bgModel;
  session.bgSubStatus = resolveBgSubStatus(
    session.config.staticBackgroundSuppression,
    session.detectedKind,
    bgModel
  );
  if (session.bgSubStatus === 'active' && bgModel && seedScalarField && seedScalarField.length >= session.width * session.height) {
    const fgSeed = new Float32Array(session.width * session.height);
    computeForegroundResidualInto(seedScalarField, session.width, session.height, 0, 0, bgModel, fgSeed);
    const fgWeights = buildAdaptiveForegroundWeightMask({
      field: seedScalarField,
      bgResidual: fgSeed,
      width: session.width,
      height: session.height,
      cx: session.seedU,
      cy: session.seedV,
      radius: session.effectiveRadius,
      maskShape: session.maskShape,
      scratch: session.scratch,
    });
    const fgAnchor = extractTemplatePatch(
      fgSeed,
      session.width,
      session.height,
      session.seedU,
      session.seedV,
      session.effectiveRadius,
      session.maskShape,
      fgWeights
    );
    if (Number.isFinite(fgAnchor.stdDev) && fgAnchor.stdDev >= MIN_PATCH_STDDEV) {
      session.adaptiveWeights = { weights: fgWeights.weights, weightSum: fgWeights.weightSum };
      session.anchorPatch = fgAnchor;
      session.evolvingPatch = fgAnchor;
      session.canonicalIcLk = buildIcLkTemplate(
        fgSeed,
        session.width,
        session.height,
        session.seedU,
        session.seedV,
        session.effectiveRadius,
        fgWeights.weights,
        fgWeights.weightSum
      );
      const prevCopy = session.scratch.getPrevRoiCopy(fgSeed.length);
      prevCopy.set(fgSeed);
      session.prevField = prevCopy;
      session.prevFieldWidth = session.width;
      session.prevFieldHeight = session.height;
      session.prevFieldOriginX = 0;
      session.prevFieldOriginY = 0;
      session.prevFieldRoi = {
        width: session.width,
        height: session.height,
        roiX: 0,
        roiY: 0,
        data: prevCopy,
      };
      session.prevGoodU = session.seedU;
      session.prevGoodV = session.seedV;
      session.prevValidForFb = true;
    }
  }
  return session.bgSubStatus;
}

/**
 * Computes the minimal clamped full-frame ROI rectangle needed to extract pixels for `nextFrameIndex`
 * (eliminating 85-98% of `ctx.getImageData` + Worker transfer bandwidth). Returns `null` when a
 * full-frame read is required (e.g. prolonged occlusion recovery or ROI > 75% of frame).
 */
export function computeNextExtractionRoi(
  session: StatefulTrackerSession,
  nextFrameIndex: number
): ExtractionRoiRect | null {
  if (session.width <= 0 || session.height <= 0) return null;
  // After 2 consecutive misses, request a full frame for wide re-acquisition
  if (session.consecutiveMisses >= 2) return null;

  const dtFrames = nextFrameIndex - session.kalman.lastFrame;
  const predicted = session.config.useVelocityPrediction
    ? predictKalman2D(
        session.kalman,
        dtFrames,
        session.config.useAccelerationPrediction === false ? 0.05 : 0.45
      )
    : session.kalman;

  const predU = session.config.useVelocityPrediction ? predicted.x.pos : session.prevU;
  const predV = session.config.useVelocityPrediction ? predicted.y.pos : session.prevV;
  const searchOffsetX = Number.isFinite(session.config.searchOffsetX) ? session.config.searchOffsetX! : 0;
  const searchOffsetY = Number.isFinite(session.config.searchOffsetY) ? session.config.searchOffsetY! : 0;
  const centerU = predU + searchOffsetX;
  const centerV = predV + searchOffsetY;

  const dynR = computeDynamicSearchRadius(
    session.config.searchRadius,
    predicted,
    session.consecutiveMisses
  );
  const baseHalfW =
    typeof session.config.searchWidth === 'number' &&
    Number.isFinite(session.config.searchWidth) &&
    session.config.searchWidth >= 8
      ? Math.max(dynR, Math.round(session.config.searchWidth * 0.5))
      : dynR;
  const baseHalfH =
    typeof session.config.searchHeight === 'number' &&
    Number.isFinite(session.config.searchHeight) &&
    session.config.searchHeight >= 8
      ? Math.max(dynR, Math.round(session.config.searchHeight * 0.5))
      : dynR;

  // Include expansion headroom + template radius + safety border for Sobel/IC-LK/FB reverse search.
  // For already-large search gates (>= 200 px), avoid over-inflating 1.85x into full-frame reads.
  const expPadX =
    baseHalfW >= 100
      ? baseHalfW + Math.min(48, Math.round(baseHalfW * 0.25))
      : Math.round(baseHalfW * 1.85);
  const expPadY =
    baseHalfH >= 100
      ? baseHalfH + Math.min(48, Math.round(baseHalfH * 0.25))
      : Math.round(baseHalfH * 1.85);
  const padX = Math.max(
    Math.round(ROI_EXTRACTION_CONSTANTS.MIN_ROI_DIM_PX * 0.5),
    expPadX + session.effectiveRadius + ROI_EXTRACTION_CONSTANTS.SAFETY_MARGIN_PX
  );
  const padY = Math.max(
    Math.round(ROI_EXTRACTION_CONSTANTS.MIN_ROI_DIM_PX * 0.5),
    expPadY + session.effectiveRadius + ROI_EXTRACTION_CONSTANTS.SAFETY_MARGIN_PX
  );

  const x0 = Math.max(0, Math.floor(centerU - padX));
  const y0 = Math.max(0, Math.floor(centerV - padY));
  const x1 = Math.min(session.width, Math.ceil(centerU + padX));
  const y1 = Math.min(session.height, Math.ceil(centerV + padY));
  const rw = x1 - x0;
  const rh = y1 - y0;

  if (rw < ROI_EXTRACTION_CONSTANTS.MIN_ROI_DIM_PX || rh < ROI_EXTRACTION_CONSTANTS.MIN_ROI_DIM_PX) {
    return null;
  }
  // If ROI covers > 78% of the frame, full-frame extraction is already equally cheap
  if (rw * rh > session.width * session.height * 0.78) {
    return null;
  }
  return { x: x0, y: y0, width: rw, height: rh };
}

/**
 * Initializes a stateful sub-pixel tracking session on the seed frame t0 (including dual-channel
 * chromaticity measurement, ROI center snap, hyperbolic saddle+TLS refinement, adaptive foreground
 * mask, precomputed IC-LK Hessian, optional static-camera background model, and 6-state Kalman).
 */
export function initializeTrackerSessionOnSeedFrame(
  seedFrameData: SampledTrackingFrame,
  seedFrameIndex: number,
  initialU: number,
  initialV: number,
  config: AutoTrackerConfig,
  bgModel: StaticBackgroundModel | null = null
): { session: StatefulTrackerSession; seedPoint: AutoTrackedPoint } | { errorReason: 'flat_template' } {
  const { width, height, luminance: rawLum, rgba, isRawLuma } = seedFrameData;
  const roiX = seedFrameData.roiX ?? 0;
  const roiY = seedFrameData.roiY ?? 0;
  const fullWidth = seedFrameData.fullWidth ?? width;
  const fullHeight = seedFrameData.fullHeight ?? height;
  const localInitialU = initialU - roiX;
  const localInitialV = initialV - roiY;
  const targetMode: AutoTargetMode = config.targetMode ?? 'auto';
  const hasExplicitRoi = Boolean(config.roiBox && config.roiBox.width >= 6 && config.roiBox.height >= 6);
  const effectiveRoi: RoiBox =
    hasExplicitRoi && config.roiBox
      ? {
          x: config.roiBox.x - roiX,
          y: config.roiBox.y - roiY,
          width: config.roiBox.width,
          height: config.roiBox.height,
        }
      : {
          x: localInitialU - Math.max(8, config.templateRadius * 1.4),
          y: localInitialV - Math.max(8, config.templateRadius * 1.4),
          width: Math.max(16, config.templateRadius * 2.8),
          height: Math.max(16, config.templateRadius * 2.8),
        };

  const preprocessing: PreprocessingOptions = {
    mode: config.preprocessingMode ?? 'auto',
    enableClahe: Boolean(config.enableClahe),
  };

  // Measure yellow/black chromaticity contrast inside t0 ROI (monochrome sensors yield useOpponent=false)
  const chromaticity = measureTemplateChromaticityContrast(rgba ?? null, width, height, effectiveRoi);
  const firstField = preprocessFrameToScalarField(
    rgba ?? null,
    isRawLuma ? rawLum : null,
    width,
    height,
    preprocessing,
    chromaticity
  );
  const scalarSeed =
    rgba || isRawLuma
      ? firstField
      : preprocessing.enableClahe
        ? preprocessFrameToScalarField(null, rawLum, width, height, preprocessing, chromaticity)
        : rawLum;

  const scratch = new TrackerScratchBuffers();
  let localSeedU = localInitialU;
  let localSeedV = localInitialV;
  let detectedKind: DetectedTargetKind = 'general-texture';
  let seedOrientationRad = 0;
  let effectiveRadius = Math.max(4, Math.round(config.templateRadius));
  let seedSnapConfidence = 1.0;
  let seedSaddleScore = 0;
  let seedSubpixelMethod: SubPixelRefinementMethod = 'ic_lk_gauss_newton';

  // If a static background model was provided at init, compute foreground residual for cleaner seed snapping
  let initialFgSeed: Float32Array | null = null;
  const prelimBgStatus = resolveBgSubStatus(config.staticBackgroundSuppression, 'general-texture', bgModel);
  if (prelimBgStatus === 'active' && bgModel && bgModel.width === fullWidth && bgModel.height === fullHeight) {
    initialFgSeed = new Float32Array(width * height);
    computeForegroundResidualInto(scalarSeed, width, height, roiX, roiY, bgModel, initialFgSeed);
  }

  if (targetMode !== 'general-zncc') {
    // Always run primary classification on signed scalarSeed first when targetMode is 'auto' or 'quadrant-bowtie'
    // so 4-quadrant alternating bright/dark bowties never lose their signed polarity under |I - bg|.
    let snapped = detectAndSnapTargetInRoi(
      targetMode === 'circular-blob' && initialFgSeed ? initialFgSeed : scalarSeed,
      width,
      height,
      effectiveRoi,
      targetMode
    );
    if (
      targetMode === 'auto' &&
      initialFgSeed &&
      (!snapped.found || snapped.kind !== 'quadrant-bowtie')
    ) {
      const fgSnapped = detectAndSnapTargetInRoi(
        initialFgSeed,
        width,
        height,
        effectiveRoi,
        'circular-blob'
      );
      if (fgSnapped.found && fgSnapped.kind === 'circular-blob' && fgSnapped.confidence >= 0.5) {
        snapped = fgSnapped;
      }
    }
    const allowDetectedClass =
      snapped.found &&
      (snapped.kind === 'quadrant-bowtie'
        ? hasExplicitRoi || targetMode === 'quadrant-bowtie' || snapped.confidence >= 0.65
        : snapped.kind === 'circular-blob'
          ? hasExplicitRoi ||
            targetMode === 'circular-blob' ||
            (targetMode === 'auto' && initialFgSeed !== null && snapped.confidence >= 0.5)
          : false);

    if (allowDetectedClass) {
      detectedKind = snapped.kind;
      seedOrientationRad = snapped.orientationRad;
      seedSnapConfidence = snapped.confidence;
      if (
        hasExplicitRoi ||
        Math.hypot(snapped.u - localInitialU, snapped.v - localInitialV) <= Math.max(6, effectiveRadius * 0.8)
      ) {
        localSeedU = snapped.u;
        localSeedV = snapped.v;
      }
      if (hasExplicitRoi) {
        effectiveRadius = Math.max(5, Math.min(34, snapped.estimatedRadiusPx));
      }
      if (detectedKind === 'quadrant-bowtie') {
        const hybrid = refineQuadrantCenterHybrid(
          scalarSeed,
          width,
          height,
          localSeedU,
          localSeedV,
          effectiveRadius,
          localSeedU,
          localSeedV
        );
        localSeedU = hybrid.u;
        localSeedV = hybrid.v;
        seedOrientationRad = hybrid.angleRad;
        seedSaddleScore = hybrid.saddleScore;
        seedSubpixelMethod = hybrid.subpixelMethod;
        seedSnapConfidence = Math.max(seedSnapConfidence, hybrid.confidence);
      } else if (detectedKind === 'circular-blob') {
        if (initialFgSeed && effectiveRadius <= 16) {
          const fgSeed = refineForegroundBlobCentroid(
            initialFgSeed,
            width,
            height,
            localSeedU,
            localSeedV,
            Math.min(effectiveRadius, 12),
            scratch
          );
          if (
            fgSeed.found &&
            Math.hypot(fgSeed.u - localInitialU, fgSeed.v - localInitialV) <= Math.max(6, effectiveRadius * 0.8)
          ) {
            localSeedU = fgSeed.u;
            localSeedV = fgSeed.v;
          }
        }
        seedSubpixelMethod = 'circular_centroid';
      }
    } else if (hasExplicitRoi && config.roiBox) {
      localSeedU = effectiveRoi.x + effectiveRoi.width * 0.5;
      localSeedV = effectiveRoi.y + effectiveRoi.height * 0.5;
      effectiveRadius = Math.max(
        5,
        Math.min(34, Math.round(Math.min(effectiveRoi.width, effectiveRoi.height) * 0.42))
      );
    }
  } else if (hasExplicitRoi && config.roiBox) {
    localSeedU = effectiveRoi.x + effectiveRoi.width * 0.5;
    localSeedV = effectiveRoi.y + effectiveRoi.height * 0.5;
  }

  const seedU = localSeedU + roiX;
  const seedV = localSeedV + roiY;

  const bgSubStatus = resolveBgSubStatus(config.staticBackgroundSuppression, detectedKind, bgModel);
  const activeSeedField =
    bgSubStatus === 'active' && initialFgSeed ? initialFgSeed : scalarSeed;

  const resolvedMaskShape: TemplateMaskShape =
    config.maskShape ??
    (detectedKind === 'quadrant-bowtie' ? 'circular_hard' : 'circular_gaussian');

  const blobCoreRadiusPx =
    detectedKind === 'circular-blob'
      ? estimateCompactBlobCoreRadius(activeSeedField, width, height, localSeedU, localSeedV, effectiveRadius)
      : Math.max(4, Math.min(effectiveRadius, Math.round(effectiveRadius * 0.6)));

  // Adaptive Foreground Weight Mask: suppresses outer dark/static pixels inside loose boxes
  const rawAdaptive = buildAdaptiveForegroundWeightMask({
    field: scalarSeed,
    bgResidual: null,
    width,
    height,
    cx: localSeedU,
    cy: localSeedV,
    radius: effectiveRadius,
    maskShape: resolvedMaskShape,
    scratch,
  });

  const rawAnchorPatch = extractTemplatePatch(
    scalarSeed,
    width,
    height,
    localSeedU,
    localSeedV,
    effectiveRadius,
    resolvedMaskShape,
    rawAdaptive
  );

  const fgAdaptive =
    bgSubStatus === 'active' && initialFgSeed
      ? buildAdaptiveForegroundWeightMask({
          field: scalarSeed,
          bgResidual: initialFgSeed,
          width,
          height,
          cx: localSeedU,
          cy: localSeedV,
          radius: effectiveRadius,
          maskShape: resolvedMaskShape,
          scratch,
        })
      : rawAdaptive;

  const anchorPatch =
    bgSubStatus === 'active' && initialFgSeed
      ? extractTemplatePatch(
          initialFgSeed,
          width,
          height,
          localSeedU,
          localSeedV,
          effectiveRadius,
          resolvedMaskShape,
          fgAdaptive
        )
      : rawAnchorPatch;

  if (!Number.isFinite(anchorPatch.stdDev) || anchorPatch.stdDev < MIN_PATCH_STDDEV) {
    if (!Number.isFinite(rawAnchorPatch.stdDev) || rawAnchorPatch.stdDev < MIN_PATCH_STDDEV) {
      return { errorReason: 'flat_template' };
    }
  }

  const effectiveAnchor =
    Number.isFinite(anchorPatch.stdDev) && anchorPatch.stdDev >= MIN_PATCH_STDDEV
      ? anchorPatch
      : rawAnchorPatch;

  const rawCanonicalIcLk = buildIcLkTemplate(
    scalarSeed,
    width,
    height,
    localSeedU,
    localSeedV,
    effectiveRadius,
    rawAdaptive.weights,
    rawAdaptive.weightSum
  );

  const canonicalIcLk =
    bgSubStatus === 'active' && initialFgSeed && effectiveAnchor === anchorPatch
      ? buildIcLkTemplate(
          initialFgSeed,
          width,
          height,
          localSeedU,
          localSeedV,
          effectiveRadius,
          fgAdaptive.weights,
          fgAdaptive.weightSum
        )
      : rawCanonicalIcLk;

  const canonicalQuadrant =
    detectedKind === 'quadrant-bowtie'
      ? buildCanonicalTemplate(
          scalarSeed,
          width,
          height,
          localSeedU,
          localSeedV,
          effectiveRadius,
          seedOrientationRad,
          chromaticity
        )
      : null;

  // Store initial active scalar field snapshot for Frame-1 Forward-Backward consistency gate
  const prevCopy = scratch.getPrevRoiCopy(activeSeedField.length);
  prevCopy.set(activeSeedField);
  const prevFieldRoi: FieldRoiSlice = {
    width,
    height,
    roiX,
    roiY,
    data: prevCopy,
  };
  const canonicalFgProfile =
    bgSubStatus === 'active' && initialFgSeed
      ? (() => {
          const p = refineForegroundBlobCentroid(
            initialFgSeed,
            width,
            height,
            localSeedU,
            localSeedV,
            blobCoreRadiusPx,
            scratch
          );
          return p.found ? { peakResidual: p.peakResidual, activeAreaPx: p.activeAreaPx } : null;
        })()
      : null;

  const kalman = createKalman2D(seedU, seedV, seedFrameIndex);
  const seedAngleDeg = Number((seedOrientationRad * RAD_TO_DEG).toFixed(2));

  const seedPoint: AutoTrackedPoint = {
    frame: seedFrameIndex,
    u: Number(seedU.toFixed(5)),
    v: Number(seedV.toFixed(5)),
    znccScore: 1.0,
    orientationDeg: seedAngleDeg,
    targetKind: detectedKind,
    valid: true,
    tracking: {
      source: 'auto',
      confidence: Number(seedSnapConfidence.toFixed(4)),
      zncc: 1.0,
      psr: 25.0,
      saddleScore: Number(seedSaddleScore.toFixed(4)),
      angleDeg: seedAngleDeg,
      radiusPx: effectiveRadius,
      status: 'ok',
      subpixelMethod: seedSubpixelMethod,
      fbErrorPx: 0,
      fbCorr: 1.0,
      fbStatus: 'checked',
      hessianCond: canonicalIcLk.wellConditioned
        ? Number(canonicalIcLk.conditionNumber.toFixed(2))
        : undefined,
      bgSubActive: bgSubStatus === 'active',
    },
  };

  return {
    session: {
      width: fullWidth,
      height: fullHeight,
      seedFrame: seedFrameIndex,
      seedU,
      seedV,
      detectedKind,
      effectiveRadius,
      blobCoreRadiusPx,
      maskShape: resolvedMaskShape,
      seedOrientationRad,
      seedSnapConfidence,
      seedSaddleScore,
      seedSubpixelMethod,
      preprocessing,
      chromaticity,
      canonicalQuadrant,
      adaptedQuadrant: null,
      rawAnchorPatch,
      rawCanonicalIcLk,
      anchorPatch: effectiveAnchor,
      canonicalIcLk,
      evolvingPatch: effectiveAnchor,
      adaptiveWeights: {
        weights: (bgSubStatus === 'active' ? fgAdaptive : rawAdaptive).weights,
        weightSum: (bgSubStatus === 'active' ? fgAdaptive : rawAdaptive).weightSum,
      },
      bgModel,
      bgSubStatus,
      scratch,
      prevFieldRoi,
      prevField: prevCopy,
      prevFieldWidth: width,
      prevFieldHeight: height,
      prevFieldOriginX: roiX,
      prevFieldOriginY: roiY,
      prevGoodU: seedU,
      prevGoodV: seedV,
      prevValidForFb: true,
      canonicalFgProfile,
      kalman,
      prevU: seedU,
      prevV: seedV,
      prevAngleRad: seedOrientationRad,
      prevScale: 1.0,
      consecutiveMisses: 0,
      config,
    },
    seedPoint,
  };
}

/**
 * Resets a stateful tracker session cleanly after an operator manual nudge/override on a paused
 * or occluded frame so tracking can resume forward cleanly with zero overshoot.
 */
export function applyManualOverrideToSession(
  session: StatefulTrackerSession,
  frameIndex: number,
  u: number,
  v: number
): AutoTrackedPoint {
  session.kalman = resetKalman2DAtManualSeed(session.kalman, u, v, frameIndex);
  session.prevU = u;
  session.prevV = v;
  session.consecutiveMisses = 0;
  // Invalidate FB previous-frame buffer so the next tracked step starts fresh from the operator seed
  session.prevValidForFb = false;

  return {
    frame: frameIndex,
    u: Number(u.toFixed(5)),
    v: Number(v.toFixed(5)),
    znccScore: 1.0,
    orientationDeg: Number((session.prevAngleRad * RAD_TO_DEG).toFixed(2)),
    targetKind: session.detectedKind,
    valid: true,
    tracking: {
      source: 'manual',
      confidence: 1.0,
      zncc: 1.0,
      psr: 25.0,
      saddleScore: session.seedSaddleScore,
      angleDeg: Number((session.prevAngleRad * RAD_TO_DEG).toFixed(2)),
      radiusPx: session.effectiveRadius,
      status: 'ok',
      subpixelMethod: 'manual_override',
      fbErrorPx: 0,
      bgSubActive: session.bgSubStatus === 'active',
    },
  };
}

/**
 * Advances a stateful tracker session by one decoded frame (full frame OR ROI-only crop),
 * executing static-camera background suppression, 2D integral-image coarse-to-fine search,
 * IC-LK sub-pixel refinement, TLD Forward-Backward consistency verification, hard PSR floor,
 * and zero-drift anchored template governance.
 */
export function stepTrackerSessionOnFrame(
  session: StatefulTrackerSession,
  frameData: SampledTrackingFrame,
  frameIndex: number
): {
  point: AutoTrackedPoint | null;
  matched: boolean;
  status: TrackingQualityStatus;
  stopReason: AutoTrackStopReason | null;
  lastZncc: number;
  diagnostics: TrackingDiagnostics;
} {
  const { width, height, luminance: rawLum, rgba, isRawLuma } = frameData;
  const roiX = frameData.roiX ?? 0;
  const roiY = frameData.roiY ?? 0;

  const field =
    rgba || isRawLuma
      ? preprocessFrameToScalarField(
          rgba ?? null,
          isRawLuma ? rawLum : null,
          width,
          height,
          session.preprocessing,
          session.chromaticity
        )
      : session.preprocessing.enableClahe
        ? preprocessFrameToScalarField(
            null,
            rawLum,
            width,
            height,
            session.preprocessing,
            session.chromaticity
          )
        : rawLum;

  // Static-camera background suppression with runtime camera-pan guard
  let activeField = field;
  if (session.bgSubStatus === 'active' && session.bgModel) {
    const fgBuf = session.scratch.getForeground(width * height);
    computeForegroundResidualInto(field, width, height, roiX, roiY, session.bgModel, fgBuf);

    // Check median foreground residual across the ROI: if >50% of background shifted, camera panned!
    if ((session.config.staticBackgroundSuppression ?? 'auto') === 'auto') {
      const gxCount = Math.min(BG_SUPPRESSION_CONSTANTS.PAN_GRID_W, width);
      const gyCount = Math.min(BG_SUPPRESSION_CONSTANTS.PAN_GRID_H, height);
      const total = gxCount * gyCount;
      const medBuf = session.scratch.getMedianSort(total);
      let k = 0;
      for (let gy = 0; gy < gyCount; gy++) {
        const py = Math.min(height - 1, Math.floor(((gy + 0.5) / gyCount) * height));
        const row = py * width;
        for (let gx = 0; gx < gxCount; gx++) {
          const px = Math.min(width - 1, Math.floor(((gx + 0.5) / gxCount) * width));
          medBuf[k++] = fgBuf[row + px];
        }
      }
      const roiBgMad = computeSmallMedianInPlace(medBuf, k);
      if (roiBgMad > BG_SUPPRESSION_CONSTANTS.CAMERA_PAN_MEDIAN_MAD) {
        session.bgSubStatus = 'auto_off_pan';
        session.anchorPatch = session.rawAnchorPatch;
        session.evolvingPatch = session.rawAnchorPatch;
        session.canonicalIcLk = session.rawCanonicalIcLk;
        session.prevValidForFb = false;
      } else {
        activeField = fgBuf;
      }
    } else {
      activeField = fgBuf;
    }
  }

  const dtFrames = frameIndex - session.kalman.lastFrame;
  const usePred = session.config.useVelocityPrediction;
  const predictedKalman = usePred
    ? predictKalman2D(
        session.kalman,
        dtFrames,
        session.config.useAccelerationPrediction === false ? 0.05 : 0.45
      )
    : {
        ...session.kalman,
        x: { ...session.kalman.x, pos: session.prevU },
        y: { ...session.kalman.y, pos: session.prevV },
      };

  const predU = usePred ? predictedKalman.x.pos : session.prevU;
  const predV = usePred ? predictedKalman.y.pos : session.prevV;
  const searchOffsetX = Number.isFinite(session.config.searchOffsetX) ? session.config.searchOffsetX! : 0;
  const searchOffsetY = Number.isFinite(session.config.searchOffsetY) ? session.config.searchOffsetY! : 0;
  const gateCenterU = predU + searchOffsetX;
  const gateCenterV = predV + searchOffsetY;
  // Local coordinates inside current ROI buffer
  const localGateU = gateCenterU - roiX;
  const localGateV = gateCenterV - roiY;

  const dynSearchRadius = computeDynamicSearchRadius(
    session.config.searchRadius,
    predictedKalman,
    session.consecutiveMisses
  );
  const maxMisses = Math.max(0, Math.min(12, Math.floor(session.config.maxConsecutiveMisses ?? 0)));
  const lockedScoreThreshold = Math.max(
    0.55,
    Math.min(0.92, Math.max(CONFIDENCE_GATE_CONSTANTS.DEFAULT_LOCKED_ZNCC, session.config.minCorrelationScore))
  );
  const lostScoreThreshold = Math.min(
    CONFIDENCE_GATE_CONSTANTS.DEFAULT_LOST_ZNCC,
    Math.max(0.25, session.config.minCorrelationScore * 0.65)
  );
  const shouldPauseOnStatus = (st: TrackingQualityStatus): boolean => {
    if (st === 'occluded') {
      return Boolean(session.config.pauseOnLost || session.config.pauseOnLowConfidence);
    }
    if (st === 'low_conf') {
      return Boolean(session.config.pauseOnLowConfidence);
    }
    return false;
  };

  const snapshotPrevField = (srcField: Float32Array, goodU: number, goodV: number): void => {
    const len = width * height;
    const dst = session.scratch.getPrevRoiCopy(len);
    dst.set(srcField.subarray(0, len));
    session.prevField = dst;
    session.prevFieldWidth = width;
    session.prevFieldHeight = height;
    session.prevFieldOriginX = roiX;
    session.prevFieldOriginY = roiY;
    session.prevFieldRoi = {
      width,
      height,
      roiX,
      roiY,
      data: dst,
    };
    session.prevGoodU = goodU;
    session.prevGoodV = goodV;
    session.prevValidForFb = true;
  };

  // Branch A: 2x2 Quadrant Fiducial — full 4-stage hybrid Saddle + TLS + Pyramid ZNCC + PSR pipeline
  if (
    session.detectedKind === 'quadrant-bowtie' &&
    session.canonicalQuadrant &&
    (session.config.rotationInvariant ?? true)
  ) {
    const kalmanWarmed = usePred && session.kalman.updatesCount >= 2 && session.consecutiveMisses === 0;
    const kalmanSigmaX = kalmanWarmed
      ? Math.max(2.5, Math.min(dynSearchRadius * 0.45, Math.sqrt(Math.max(1, predictedKalman.x.p00 + 2.25))))
      : undefined;
    const kalmanSigmaY = kalmanWarmed
      ? Math.max(2.5, Math.min(dynSearchRadius * 0.45, Math.sqrt(Math.max(1, predictedKalman.y.p00 + 2.25))))
      : undefined;

    const qConfig: QuadrantFrameTrackConfig = {
      searchRadius: dynSearchRadius,
      minCorrelationScore: session.config.minCorrelationScore,
      minPsr: Math.max(CONFIDENCE_GATE_CONSTANTS.HARD_MIN_LOCKED_PSR, session.config.minPsr ?? 4.0),
      enableRotationSweep: session.config.rotationInvariant ?? true,
      maxRotationDeltaDeg: 180,
      enableScaleSweep: session.config.enableScaleSweep ?? true,
      enableAdaptiveTemplate: session.config.templateEvolutionRate > 0,
      templateAdaptAlpha: Math.min(0.2, Math.max(0.04, session.config.templateEvolutionRate)),
      maxResidualJumpPx: 2.0,
      ...(kalmanSigmaX !== undefined && kalmanSigmaY !== undefined
        ? { kalmanSigmaX, kalmanSigmaY, maxMahalanobisSigma: 4.5 }
        : {}),
    };

    let res = trackQuadrantMarkerSingleFrame(
      session.canonicalQuadrant,
      session.adaptedQuadrant,
      field,
      width,
      height,
      localGateU,
      localGateV,
      session.prevAngleRad,
      session.prevScale,
      dynSearchRadius,
      qConfig
    );

    // 2-Stage Dynamic Auto-Expanding Search Gate (1.8x -> 2.8x) when peak hits gate edge or confidence dips
    const qEdgeDist = Math.hypot(res.u - localGateU, res.v - localGateV);
    const qNearEdge = qEdgeDist >= dynSearchRadius * CONFIDENCE_GATE_CONSTANTS.GATE_EDGE_TRIGGER_RATIO;
    if ((qNearEdge || res.diagnostics.zncc < lockedScoreThreshold) && res.diagnostics.zncc < 0.82) {
      for (const factor of CONFIDENCE_GATE_CONSTANTS.EXPANSION_FACTORS) {
        const expandedR = Math.min(
          CONFIDENCE_GATE_CONSTANTS.MAX_DYNAMIC_SEARCH_RADIUS_PX,
          Math.round(dynSearchRadius * factor)
        );
        if (expandedR <= dynSearchRadius) continue;
        const expandedCfg: QuadrantFrameTrackConfig = {
          ...qConfig,
          searchRadius: expandedR,
          kalmanSigmaX: undefined,
          kalmanSigmaY: undefined,
        };
        const expandedRes = trackQuadrantMarkerSingleFrame(
          session.canonicalQuadrant,
          session.adaptedQuadrant,
          field,
          width,
          height,
          localGateU,
          localGateV,
          session.prevAngleRad,
          session.prevScale,
          expandedR,
          expandedCfg
        );
        if (
          expandedRes.valid &&
          expandedRes.diagnostics.zncc > res.diagnostics.zncc + 0.06 &&
          expandedRes.diagnostics.zncc >= 0.58
        ) {
          res = expandedRes;
          if (res.diagnostics.zncc >= lockedScoreThreshold) break;
        }
      }
    }

    // Translate local ROI coordinates back to full-frame image coordinates
    const globalU = res.u + roiX;
    const globalV = res.v + roiY;
    const hardPsrViolated = res.diagnostics.psr < CONFIDENCE_GATE_CONSTANTS.HARD_MIN_LOCKED_PSR;
    const finalQStatus: TrackingQualityStatus =
      res.diagnostics.status === 'ok' && hardPsrViolated ? 'low_conf' : res.diagnostics.status;
    const diag: TrackingDiagnostics = {
      ...res.diagnostics,
      status: finalQStatus,
      bgSubActive: false,
    };

    if (shouldPauseOnStatus(diag.status)) {
      const pausedPoint: AutoTrackedPoint = {
        frame: frameIndex,
        u: Number(globalU.toFixed(5)),
        v: Number(globalV.toFixed(5)),
        znccScore: diag.zncc,
        orientationDeg: diag.angleDeg,
        targetKind: 'quadrant-bowtie',
        valid: res.valid,
        tracking: diag,
      };
      if (res.valid) {
        session.kalman = updateKalman2D(predictedKalman, globalU, globalV, frameIndex, 0.35);
        session.prevU = globalU;
        session.prevV = globalV;
        snapshotPrevField(field, globalU, globalV);
      } else {
        session.kalman = { ...predictedKalman, lastFrame: frameIndex };
        session.prevU = predU;
        session.prevV = predV;
      }
      return {
        point: pausedPoint,
        matched: res.matched,
        status: diag.status,
        stopReason: 'paused_low_confidence',
        lastZncc: diag.zncc,
        diagnostics: diag,
      };
    }

    if (!res.matched || !res.valid) {
      session.consecutiveMisses += 1;
      session.kalman = { ...predictedKalman, lastFrame: frameIndex };
      session.prevU = predU;
      session.prevV = predV;

      const occludedPoint: AutoTrackedPoint | null = session.config.emitOccludedHoldPoints
        ? {
            frame: frameIndex,
            u: Number(predU.toFixed(5)),
            v: Number(predV.toFixed(5)),
            znccScore: diag.zncc,
            orientationDeg: Number((session.prevAngleRad * RAD_TO_DEG).toFixed(2)),
            targetKind: 'quadrant-bowtie',
            valid: false,
            tracking: diag,
          }
        : null;

      if (session.consecutiveMisses > maxMisses) {
        return {
          point: occludedPoint,
          matched: false,
          status: 'occluded',
          stopReason: 'low_correlation',
          lastZncc: diag.zncc,
          diagnostics: diag,
        };
      }
      return {
        point: occludedPoint,
        matched: false,
        status: 'occluded',
        stopReason: null,
        lastZncc: diag.zncc,
        diagnostics: diag,
      };
    }

    session.consecutiveMisses = 0;
    const measNoise = diag.status === 'ok' ? 0.12 : 0.4;
    session.kalman = updateKalman2D(predictedKalman, globalU, globalV, frameIndex, measNoise);
    session.prevU = globalU;
    session.prevV = globalV;
    session.prevAngleRad = (diag.angleDeg * Math.PI) / 180;
    session.prevScale = 0.7 * session.prevScale + 0.3 * res.estimatedScale;
    if (diag.status === 'ok' && diag.psr >= CONFIDENCE_GATE_CONSTANTS.ADAPT_MIN_PSR) {
      session.adaptedQuadrant = res.updatedAdaptedTemplate;
    }
    snapshotPrevField(field, globalU, globalV);

    const pt: AutoTrackedPoint = {
      frame: frameIndex,
      u: Number(globalU.toFixed(5)),
      v: Number(globalV.toFixed(5)),
      znccScore: diag.confidence,
      orientationDeg: diag.angleDeg,
      targetKind: 'quadrant-bowtie',
      valid: true,
      tracking: diag,
    };

    return {
      point: pt,
      matched: true,
      status: diag.status,
      stopReason: null,
      lastZncc: diag.confidence,
      diagnostics: diag,
    };
  }

  // Branch B: Circular Blob or General ZNCC Correlation Mode
  // Upgraded with Static-Camera Background Suppression + 2D Integral Images + IC-LK Gauss-Newton +
  // TLD Forward-Backward Consistency Gate + Zero-Drift Anchored EMA Governance
  const baseSearchHalfW =
    typeof session.config.searchWidth === 'number' &&
    Number.isFinite(session.config.searchWidth) &&
    session.config.searchWidth >= 8
      ? Math.max(dynSearchRadius, Math.round(session.config.searchWidth * 0.5))
      : dynSearchRadius;
  const baseSearchHalfH =
    typeof session.config.searchHeight === 'number' &&
    Number.isFinite(session.config.searchHeight) &&
    session.config.searchHeight >= 8
      ? Math.max(dynSearchRadius, Math.round(session.config.searchHeight * 0.5))
      : dynSearchRadius;

  const runBranchBSearch = (
    halfW: number,
    halfH: number
  ): SubPixelMatchResult & { hasStaticBgOverlap?: boolean } => {
    const cfg: AutoTrackerConfig = {
      ...session.config,
      searchRadius: Math.max(halfW, halfH),
      searchWidth: halfW * 2,
      searchHeight: halfH * 2,
      minCorrelationScore: lostScoreThreshold,
    };
    return session.detectedKind === 'circular-blob'
      ? matchCircularBlobInWindow(
          session.evolvingPatch,
          activeField,
          width,
          height,
          localGateU,
          localGateV,
          session.blobCoreRadiusPx,
          cfg,
          {
            icLkTemplate: session.canonicalIcLk,
            scratch: session.scratch,
            rawField: field,
            bgModel: session.bgSubStatus === 'active' ? session.bgModel : null,
            roiX,
            roiY,
            canonicalProfile: session.canonicalFgProfile,
          }
        )
      : matchTemplateZNCCSubPixel(
          session.evolvingPatch,
          activeField,
          width,
          height,
          localGateU,
          localGateV,
          cfg,
          {
            icLkTemplate: session.canonicalIcLk,
            scratch: session.scratch,
          }
        );
  };

  let match = runBranchBSearch(baseSearchHalfW, baseSearchHalfH);
  let activeHalfW = baseSearchHalfW;
  let activeHalfH = baseSearchHalfH;

  // 2-Stage Coarse Pyramid Search Expansion (1.8x -> 2.8x) if peak touches 15% edge margin OR dips below locked threshold
  const isNearGateEdge = (m: SubPixelMatchResult, hw: number, hh: number): boolean =>
    Math.abs(m.u - localGateU) >= hw * CONFIDENCE_GATE_CONSTANTS.GATE_EDGE_TRIGGER_RATIO ||
    Math.abs(m.v - localGateV) >= hh * CONFIDENCE_GATE_CONSTANTS.GATE_EDGE_TRIGGER_RATIO;

  if (isNearGateEdge(match, activeHalfW, activeHalfH) || match.znccScore < lockedScoreThreshold) {
    for (const factor of CONFIDENCE_GATE_CONSTANTS.EXPANSION_FACTORS) {
      const expW = Math.min(
        CONFIDENCE_GATE_CONSTANTS.MAX_DYNAMIC_SEARCH_RADIUS_PX,
        Math.round(baseSearchHalfW * factor)
      );
      const expH = Math.min(
        CONFIDENCE_GATE_CONSTANTS.MAX_DYNAMIC_SEARCH_RADIUS_PX,
        Math.round(baseSearchHalfH * factor)
      );
      if (expW <= activeHalfW && expH <= activeHalfH) continue;
      const expanded = runBranchBSearch(expW, expH);
      if (expanded.znccScore > match.znccScore + 0.03) {
        match = expanded;
        activeHalfW = expW;
        activeHalfH = expH;
      }
      if (!isNearGateEdge(match, activeHalfW, activeHalfH) && match.znccScore >= lockedScoreThreshold) {
        break;
      }
    }
  }

  // Estimate local PSR on a wider 7x7 stride-2 sidelobe grid (+/- 6 px, 49 evals vs 81)
  const psrHalf = 3;
  const psrStride = 2;
  const gw = psrHalf * 2 + 1;
  const psrGrid = session.scratch.getPsrGrid(gw * gw);
  for (let gy = -psrHalf; gy <= psrHalf; gy++) {
    for (let gx = -psrHalf; gx <= psrHalf; gx++) {
      psrGrid[(gy + psrHalf) * gw + (gx + psrHalf)] = evaluateZNCCAtPoint(
        session.evolvingPatch,
        activeField,
        width,
        height,
        match.intU + gx * psrStride,
        match.intV + gy * psrStride
      );
    }
  }
  const psr = computePeakToSidelobeRatio(psrGrid, gw, gw, psrHalf, psrHalf, 1);

  // Verify against immutable canonical Frame-0 anchor patch to prevent long-term drift
  const canonicalZncc = evaluateHybridMatchAtPoint(
    session.anchorPatch,
    activeField,
    width,
    height,
    match.intU,
    match.intV
  );
  const reportedZncc = Math.max(match.znccScore, canonicalZncc);
  const minPsrGate = Math.max(
    CONFIDENCE_GATE_CONSTANTS.HARD_MIN_LOCKED_PSR,
    session.config.minPsr ?? 3.5
  );

  // Global full-frame coordinates of candidate match
  const globalMatchU = match.u + roiX;
  const globalMatchV = match.v + roiY;

  // Displacement-Aware TLD Forward-Backward Consistency Gate (strict global-to-local ROI mapping on BOTH fields):
  // Never assumes prevField and currField share the same (roiX, roiY); searches prevField centered strictly at p_t!
  let fbErrorPx: number | undefined;
  let fbCorr: number | undefined;
  let fbStatus: ForwardBackwardStatus | undefined;
  let fbTier: 'locked' | 'low_conf' | 'rejected' | 'skipped_oob' = 'locked';
  const prevSlice: FieldRoiSlice | null =
    session.prevFieldRoi ??
    (session.prevField
      ? {
          width: session.prevFieldWidth,
          height: session.prevFieldHeight,
          roiX: session.prevFieldOriginX,
          roiY: session.prevFieldOriginY,
          data: session.prevField,
        }
      : null);
  const currSlice: FieldRoiSlice = {
    width,
    height,
    roiX,
    roiY,
    data: activeField,
  };

  const runFbCheck =
    session.config.enableForwardBackwardCheck !== false &&
    session.prevValidForFb &&
    prevSlice !== null &&
    reportedZncc >= lostScoreThreshold;

  if (runFbCheck && prevSlice) {
    const fbRes = computeForwardBackwardConsistency({
      prevFieldRoi: prevSlice,
      currFieldRoi: currSlice,
      prevField: prevSlice.data,
      prevWidth: prevSlice.width,
      prevHeight: prevSlice.height,
      prevOriginX: prevSlice.roiX,
      prevOriginY: prevSlice.roiY,
      prevU: session.prevGoodU,
      prevV: session.prevGoodV,
      currField: currSlice.data,
      currWidth: currSlice.width,
      currHeight: currSlice.height,
      currOriginX: currSlice.roiX,
      currOriginY: currSlice.roiY,
      candU: globalMatchU,
      candV: globalMatchV,
      radius: session.effectiveRadius,
      weights: session.adaptiveWeights.weights,
      weightSum: session.adaptiveWeights.weightSum,
      scratch: session.scratch,
    });
    fbStatus = fbRes.fbStatus;
    fbCorr = fbRes.fbCorr;
    if (fbRes.fbStatus === 'skipped_oob') {
      // Out-of-bounds guard: do NOT reject or emit bogus error; let forward ZNCC + PSR govern lock!
      fbTier = 'skipped_oob';
      fbErrorPx = undefined;
    } else {
      fbErrorPx = fbRes.fbErrorPx;
      const strongForwardLock =
        reportedZncc >= FB_CONSISTENCY_CONSTANTS.STRONG_FORWARD_ZNCC &&
        psr >= FB_CONSISTENCY_CONSTANTS.STRONG_FORWARD_PSR &&
        fbRes.fbCorr >= FB_CONSISTENCY_CONSTANTS.MIN_REVERSE_CORR;

      if (fbRes.fbStatus === 'ill_conditioned') {
        // 1D ruler edge / flat patch: hard reject unless strong ruler-overlap canonical match
        fbTier =
          match.hasStaticBgOverlap && reportedZncc >= 0.52 ? 'low_conf' : 'rejected';
      } else if (fbRes.fbErrorPx > FB_CONSISTENCY_CONSTANTS.REJECT_THRESHOLD_PX || fbRes.fbStatus === 'low_corr') {
        // Calibrated Dual-Gate:
        // Only hard-reject (occluded) if BOTH fbErrorPx > 3.5 px AND (zncc < 0.78 OR psr < 4.5 OR fbCorr < 0.35)!
        // If strong forward lock (zncc >= 0.78 & psr >= 4.5 & fbCorr >= 0.35), downgrade to Amber low_conf & CONTINUE!
        if (strongForwardLock || (match.hasStaticBgOverlap && reportedZncc >= 0.52)) {
          fbTier = 'low_conf';
        } else {
          fbTier = 'rejected';
        }
      } else if (fbRes.fbErrorPx > FB_CONSISTENCY_CONSTANTS.LOCKED_MAX_PX) {
        // 1.5 px < fbErrorPx <= 3.5 px -> Amber low_conf and CONTINUE TRACKING
        fbTier = 'low_conf';
      } else {
        // fbErrorPx <= 1.5 px -> eligible for Green locked
        fbTier = 'locked';
      }
    }
  }

  // Unified Metrology Confidence Gate:
  // - Red (occluded): ZNCC < lostThreshold OR dual-gated FB rejection OR unsharp low-correlation distractor OR weak distractor during occlusion re-acquisition
  // - Amber (low_conf): ZNCC < lockedThreshold OR PSR < minPsrGate OR 1.5 < FB <= 3.5 px (or strong-forward FB override)
  // - Green (ok): ZNCC >= lockedThreshold AND PSR >= minPsrGate AND (FB <= 1.5 px or skipped_oob)
  const fbRejected = fbTier === 'rejected';
  const hardPsrFail = psr < CONFIDENCE_GATE_CONSTANTS.HARD_MIN_LOCKED_PSR;
  const weakUnsharpDistractor = hardPsrFail && reportedZncc < 0.72;
  const weakOcclusionReacq =
    session.consecutiveMisses > 0 &&
    (reportedZncc < lockedScoreThreshold || psr < minPsrGate);
  const isLost =
    reportedZncc < lostScoreThreshold || fbRejected || weakUnsharpDistractor || weakOcclusionReacq;
  const isMatched = !isLost;
  const status: TrackingQualityStatus = isLost
    ? 'occluded'
    : reportedZncc < lockedScoreThreshold || psr < minPsrGate || hardPsrFail || fbTier === 'low_conf'
      ? 'low_conf'
      : 'ok';

  const method: SubPixelRefinementMethod =
    match.subpixelMethod ??
    (session.detectedKind === 'circular-blob' ? 'circular_centroid' : 'zncc_parabolic');

  const warningMsg =
    status === 'ok'
      ? undefined
      : fbRejected
        ? `FB-Consistency rejected false lock (FB=${(fbErrorPx ?? 9.99).toFixed(2)}px, fbCorr=${(fbCorr ?? 0).toFixed(2)})`
        : isLost
          ? `Target lost / occluded (score=${reportedZncc.toFixed(2)} < ${lostScoreThreshold.toFixed(2)})`
          : hardPsrFail
            ? `Low PSR peak sharpness (PSR=${psr.toFixed(1)} < ${CONFIDENCE_GATE_CONSTANTS.HARD_MIN_LOCKED_PSR.toFixed(1)})`
            : fbTier === 'low_conf' && fbErrorPx !== undefined
              ? `Amber FB-error warning (FB=${fbErrorPx.toFixed(2)}px, score=${reportedZncc.toFixed(2)}, continuing)`
              : `Amber low-confidence lock (score=${reportedZncc.toFixed(2)}, PSR=${psr.toFixed(1)})`;

  const diag: TrackingDiagnostics = {
    source: isMatched ? 'auto' : 'predicted_hold',
    confidence: Number(Math.max(0, Math.min(1, reportedZncc)).toFixed(4)),
    zncc: Number(reportedZncc.toFixed(4)),
    psr: Number(psr.toFixed(3)),
    saddleScore: 0,
    angleDeg: 0,
    radiusPx: session.effectiveRadius,
    status,
    subpixelMethod: isMatched ? method : 'predicted_hold',
    ...(fbErrorPx !== undefined ? { fbErrorPx } : {}),
    ...(fbCorr !== undefined ? { fbCorr } : {}),
    ...(fbStatus !== undefined ? { fbStatus } : {}),
    ...(session.canonicalIcLk?.wellConditioned
      ? { hessianCond: Number(session.canonicalIcLk.conditionNumber.toFixed(2)) }
      : {}),
    bgSubActive: session.bgSubStatus === 'active',
    ...(warningMsg ? { warning: warningMsg } : {}),
  };

  if (shouldPauseOnStatus(status)) {
    const pausedPt: AutoTrackedPoint = {
      frame: frameIndex,
      u: Number((isMatched ? globalMatchU : predU).toFixed(5)),
      v: Number((isMatched ? globalMatchV : predV).toFixed(5)),
      znccScore: Number(reportedZncc.toFixed(4)),
      targetKind: session.detectedKind,
      valid: isMatched,
      tracking: diag,
    };
    session.kalman = isMatched
      ? updateKalman2D(predictedKalman, globalMatchU, globalMatchV, frameIndex, 0.35)
      : { ...predictedKalman, lastFrame: frameIndex };
    session.prevU = pausedPt.u;
    session.prevV = pausedPt.v;
    if (isMatched) {
      snapshotPrevField(activeField, globalMatchU, globalMatchV);
    }
    return {
      point: pausedPt,
      matched: isMatched,
      status,
      stopReason: 'paused_low_confidence',
      lastZncc: reportedZncc,
      diagnostics: diag,
    };
  }

  if (isLost) {
    session.consecutiveMisses += 1;
    // Hold Kalman prediction cleanly WITHOUT polluting velocity/position with false lock
    session.kalman = { ...predictedKalman, lastFrame: frameIndex };
    session.prevU = predU;
    session.prevV = predV;
    // Preserve prevField & (prevGoodU, prevGoodV) intact across occlusion frames for FB verification!

    const occludedPt: AutoTrackedPoint | null = session.config.emitOccludedHoldPoints
      ? {
          frame: frameIndex,
          u: Number(predU.toFixed(5)),
          v: Number(predV.toFixed(5)),
          znccScore: Number(reportedZncc.toFixed(4)),
          targetKind: session.detectedKind,
          valid: false,
          tracking: diag,
        }
      : null;

    if (session.consecutiveMisses > maxMisses) {
      return {
        point: occludedPt,
        matched: false,
        status: 'occluded',
        stopReason: 'low_correlation',
        lastZncc: reportedZncc,
        diagnostics: diag,
      };
    }
    return {
      point: occludedPt,
      matched: false,
      status: 'occluded',
      stopReason: null,
      lastZncc: reportedZncc,
      diagnostics: diag,
    };
  }

  session.consecutiveMisses = 0;
  const measNoise = status === 'ok' ? 0.14 : 0.42;
  session.kalman = updateKalman2D(predictedKalman, globalMatchU, globalMatchV, frameIndex, measNoise);
  session.prevU = globalMatchU;
  session.prevV = globalMatchV;
  snapshotPrevField(activeField, globalMatchU, globalMatchV);

  // Zero-Drift Anchored Template Governance:
  // T_curr = 0.85 * T_canon + 0.15 * T_recent (NEVER overwrites canonical T_canon!)
  // Updated ONLY when FB <= 0.4 px, PSR >= 5.0, ZNCC >= 0.82, canonicalZncc >= 0.55, and no ruler overlap
  const adaptAlpha = Math.min(
    CONFIDENCE_GATE_CONSTANTS.ANCHORED_RECENT_WEIGHT,
    Math.max(0, session.config.templateEvolutionRate ?? 0.12)
  );
  if (
    adaptAlpha > 0 &&
    status === 'ok' &&
    !match.hasStaticBgOverlap &&
    (fbErrorPx === undefined || fbErrorPx <= CONFIDENCE_GATE_CONSTANTS.ADAPT_MAX_FB_ERROR_PX) &&
    reportedZncc >= CONFIDENCE_GATE_CONSTANTS.ADAPT_MIN_ZNCC &&
    canonicalZncc >= CONFIDENCE_GATE_CONSTANTS.ADAPT_MIN_CANONICAL_ZNCC &&
    psr >= CONFIDENCE_GATE_CONSTANTS.ADAPT_MIN_PSR
  ) {
    const newPatch = extractTemplatePatch(
      activeField,
      width,
      height,
      match.u,
      match.v,
      session.effectiveRadius,
      session.maskShape,
      session.adaptiveWeights
    );
    // Anchored blend directly against immutable `anchorPatch` (T_canon), preventing recursive drift!
    session.evolvingPatch = evolveTemplatePatch(
      session.anchorPatch,
      newPatch,
      adaptAlpha
    );
  }

  const pt: AutoTrackedPoint = {
    frame: frameIndex,
    u: Number(globalMatchU.toFixed(5)),
    v: Number(globalMatchV.toFixed(5)),
    znccScore: Number(reportedZncc.toFixed(4)),
    targetKind: session.detectedKind,
    valid: true,
    tracking: diag,
  };

  return {
    point: pt,
    matched: true,
    status,
    stopReason: null,
    lastZncc: reportedZncc,
    diagnostics: diag,
  };
}

/**
 * Core frame-by-frame sequence tracker supporting:
 * - Dual-channel preprocessing (Auto Yellow/Black Opponent vs Luminance + optional CLAHE)
 * - Automatic ROI target classification & sub-pixel center snapping (2x2 Quadrant Saddle+TLS, Circular Blob, General ZNCC)
 * - 6-state 2D Constant-Acceleration Kalman prediction with innovation-gated dynamic search window
 * - Forward, Backward, and Bidirectional tracking
 * - Pause-on-Low-Confidence, Occlusion invalidation, AbortSignal cancellation, and event-loop yielding
 */
async function runAutoTrackSequenceWithFetcher(
  fetchFrame: (frameIndex: number) => Promise<SampledTrackingFrame | null>,
  startFrame: number,
  endFrame: number,
  stepSize: number,
  initialU: number,
  initialV: number,
  config: AutoTrackerConfig,
  options?: AutoTrackerRunOptions
): Promise<AutoTrackerSequenceReport> {
  const safeStep = Math.max(1, Math.floor(stepSize));
  const safeSeedFrame = Math.max(0, Math.floor(startFrame));
  const safeEndFrame = Math.max(safeSeedFrame, Math.floor(endFrame));
  const safeLowerFrame = Math.max(0, Math.min(safeSeedFrame, Math.floor(config.rangeStartFrame ?? 0)));
  const direction: AutoTrackDirection = config.trackDirection ?? 'forward';
  const yieldEvery = Math.max(1, options?.yieldEveryFrames ?? 1);

  const forwardFrames: number[] = [];
  if (direction === 'forward' || direction === 'bidirectional') {
    for (let f = safeSeedFrame + safeStep; f <= safeEndFrame; f += safeStep) {
      forwardFrames.push(f);
    }
  }
  const backwardFrames: number[] = [];
  if (direction === 'backward' || direction === 'bidirectional') {
    for (let f = safeSeedFrame - safeStep; f >= safeLowerFrame; f -= safeStep) {
      backwardFrames.push(f);
    }
  }
  const totalExpectedFrames = 1 + forwardFrames.length + backwardFrames.length;
  const displayStart = direction === 'forward' ? safeSeedFrame : safeLowerFrame;
  const displayEnd = direction === 'backward' ? safeSeedFrame : safeEndFrame;

  if (options?.signal?.aborted) {
    return {
      points: [],
      stoppedReason: 'aborted',
      lastZnccScore: 0,
      framesProcessed: 0,
      nativeWidth: 0,
      nativeHeight: 0,
    };
  }

  const firstFrame = await fetchFrame(safeSeedFrame);
  if (!firstFrame) {
    return {
      points: [],
      stoppedReason: 'frame_decode_failed',
      lastZnccScore: 0,
      framesProcessed: 0,
      nativeWidth: 0,
      nativeHeight: 0,
    };
  }

  // Optional static-camera Temporal Median Background build across 5–7 evenly spaced frames
  let bgModel: StaticBackgroundModel | null = null;
  const bgMode: StaticBgSuppressionMode = config.staticBackgroundSuppression ?? 'auto';
  const spanLen = displayEnd - displayStart;
  const minBgSpan = bgMode === 'on' ? 4 : 8;
  if (
    bgMode !== 'off' &&
    (bgMode === 'on' || config.targetMode !== 'quadrant-bowtie') &&
    spanLen >= minBgSpan
  ) {
    const sampleCount = Math.min(BG_SUPPRESSION_CONSTANTS.SAMPLE_FRAME_COUNT, spanLen + 1);
    const sampleIndices = new Set<number>([safeSeedFrame]);
    for (let s = 0; s < sampleCount; s++) {
      const fIdx = Math.round(displayStart + (s / Math.max(1, sampleCount - 1)) * spanLen);
      sampleIndices.add(fIdx);
    }
    const lumSamples: Float32Array[] = [firstFrame.luminance];
    for (const fIdx of sampleIndices) {
      if (fIdx === safeSeedFrame) continue;
      if (options?.signal?.aborted) break;
      const sampleFrame = await fetchFrame(fIdx);
      if (
        sampleFrame &&
        sampleFrame.width === firstFrame.width &&
        sampleFrame.height === firstFrame.height
      ) {
        lumSamples.push(sampleFrame.luminance);
      }
    }
    if (lumSamples.length >= 3) {
      bgModel = buildTemporalMedianBackground(lumSamples, firstFrame.width, firstFrame.height);
    }
  }

  const initialized = initializeTrackerSessionOnSeedFrame(
    firstFrame,
    safeSeedFrame,
    initialU,
    initialV,
    config,
    bgModel
  );
  if ('errorReason' in initialized) {
    return {
      points: [],
      stoppedReason: initialized.errorReason,
      lastZnccScore: 0,
      framesProcessed: 1,
      nativeWidth: firstFrame.width,
      nativeHeight: firstFrame.height,
    };
  }

  const { session: baseSession, seedPoint } = initialized;
  let framesProcessed = 1;
  let lastZnccScore = 1.0;
  let stoppedReason: AutoTrackStopReason = 'completed';
  let pausedAtFrame: number | undefined;
  let pausedReason: string | undefined;

  options?.onProgress?.({
    currentFrame: safeSeedFrame,
    startFrame: displayStart,
    endFrame: displayEnd,
    processedFrames: 1,
    totalExpectedFrames,
    matchedCount: 1,
    lastZnccScore: 1.0,
    lastU: baseSession.seedU,
    lastV: baseSession.seedV,
    detectedTargetKind: baseSession.detectedKind,
    lastOrientationDeg: seedPoint.orientationDeg,
    lastPsr: seedPoint.tracking?.psr,
    lastSaddleScore: seedPoint.tracking?.saddleScore,
    lastFbErrorPx: 0,
    lastStatus: 'ok',
    lastSubpixelMethod: seedPoint.tracking?.subpixelMethod,
    resolvedChannel: baseSession.chromaticity.resolvedMode,
    bgSubStatus: baseSession.bgSubStatus,
  });

  const runPass = async (
    frameList: number[],
    existingCount: number
  ): Promise<{
    points: AutoTrackedPoint[];
    stop: AutoTrackStopReason;
    pauseFrame?: number;
    pauseMsg?: string;
    bgSubStatus: BackgroundSuppressionStatus;
  }> => {
    const passPoints: AutoTrackedPoint[] = [];
    // Fresh pass session anchored cleanly at t0 seed (critical for bidirectional backward pass!)
    const passScratch = new TrackerScratchBuffers();
    let passPrevCopy: Float32Array | null = null;
    if (baseSession.prevField) {
      passPrevCopy = passScratch.getPrevRoiCopy(baseSession.prevField.length);
      passPrevCopy.set(baseSession.prevField);
    }
    const passSession: StatefulTrackerSession = {
      ...baseSession,
      adaptedQuadrant: null,
      evolvingPatch: baseSession.anchorPatch,
      scratch: passScratch,
      prevField: passPrevCopy,
      prevFieldRoi: passPrevCopy
        ? {
            width: baseSession.prevFieldWidth,
            height: baseSession.prevFieldHeight,
            roiX: baseSession.prevFieldOriginX,
            roiY: baseSession.prevFieldOriginY,
            data: passPrevCopy,
          }
        : null,
      prevValidForFb: Boolean(passPrevCopy),
      kalman: createKalman2D(baseSession.seedU, baseSession.seedV, safeSeedFrame),
      prevU: baseSession.seedU,
      prevV: baseSession.seedV,
      prevAngleRad: baseSession.seedOrientationRad,
      prevScale: 1.0,
      consecutiveMisses: 0,
    };
    let passStop: AutoTrackStopReason = 'completed';
    let passPauseFrame: number | undefined;
    let passPauseMsg: string | undefined;

    for (let idx = 0; idx < frameList.length; idx++) {
      const f = frameList[idx];
      if (options?.signal?.aborted) {
        passStop = 'aborted';
        break;
      }

      if (options && framesProcessed % yieldEvery === 0) {
        await yieldToEventLoop();
        if (options.signal?.aborted) {
          passStop = 'aborted';
          break;
        }
      }

      const frameData = await fetchFrame(f);
      if (!frameData) {
        passStop = 'frame_decode_failed';
        break;
      }

      const stepRes = stepTrackerSessionOnFrame(passSession, frameData, f);
      framesProcessed += 1;
      lastZnccScore = stepRes.lastZncc;

      if (stepRes.point) {
        passPoints.push(stepRes.point);
      }

      options?.onProgress?.({
        currentFrame: f,
        startFrame: displayStart,
        endFrame: displayEnd,
        processedFrames: framesProcessed,
        totalExpectedFrames,
        matchedCount: existingCount + passPoints.filter((p) => p.valid !== false).length,
        lastZnccScore: stepRes.lastZncc,
        lastU: stepRes.point ? stepRes.point.u : passSession.prevU,
        lastV: stepRes.point ? stepRes.point.v : passSession.prevV,
        detectedTargetKind: passSession.detectedKind,
        lastOrientationDeg: stepRes.diagnostics.angleDeg,
        lastPsr: stepRes.diagnostics.psr,
        lastSaddleScore: stepRes.diagnostics.saddleScore,
        lastFbErrorPx: stepRes.diagnostics.fbErrorPx,
        lastStatus: stepRes.status,
        lastSubpixelMethod: stepRes.diagnostics.subpixelMethod,
        lastWarning: stepRes.diagnostics.warning,
        resolvedChannel: passSession.chromaticity.resolvedMode,
        bgSubStatus: passSession.bgSubStatus,
      });

      if (stepRes.stopReason) {
        passStop = stepRes.stopReason;
        if (stepRes.stopReason === 'paused_low_confidence') {
          passPauseFrame = f;
          passPauseMsg = stepRes.diagnostics.warning ?? `Low confidence on frame #${f}`;
        }
        break;
      }
    }

    return {
      points: passPoints,
      stop: passStop,
      pauseFrame: passPauseFrame,
      pauseMsg: passPauseMsg,
      bgSubStatus: passSession.bgSubStatus,
    };
  };

  let allPoints: AutoTrackedPoint[] = [seedPoint];
  let finalBgSubStatus: BackgroundSuppressionStatus = baseSession.bgSubStatus;

  if (forwardFrames.length > 0) {
    const fwd = await runPass(forwardFrames, allPoints.length);
    allPoints = allPoints.concat(fwd.points);
    stoppedReason = fwd.stop;
    finalBgSubStatus = fwd.bgSubStatus;
    if (fwd.pauseFrame !== undefined) {
      pausedAtFrame = fwd.pauseFrame;
      pausedReason = fwd.pauseMsg;
    }
  }

  if (
    backwardFrames.length > 0 &&
    stoppedReason !== 'aborted' &&
    stoppedReason !== 'paused_low_confidence'
  ) {
    const bwd = await runPass(backwardFrames, allPoints.length);
    allPoints = bwd.points.reverse().concat(allPoints);
    if (stoppedReason === 'completed') {
      stoppedReason = bwd.stop;
    }
    if (bwd.pauseFrame !== undefined && pausedAtFrame === undefined) {
      pausedAtFrame = bwd.pauseFrame;
      pausedReason = bwd.pauseMsg;
    }
  }

  allPoints.sort((a, b) => a.frame - b.frame);
  const audited = auditTrackedTrajectoryKinematics(allPoints);

  return {
    points: audited.points,
    stoppedReason,
    lastZnccScore,
    framesProcessed,
    nativeWidth: firstFrame.width,
    nativeHeight: firstFrame.height,
    detectedTargetKind: baseSession.detectedKind,
    resolvedChannel: baseSession.chromaticity.resolvedMode,
    bgSubStatus: finalBgSubStatus,
    kinematicAudit: audited.summary,
    ...(pausedAtFrame !== undefined ? { pausedAtFrame, pausedReason } : {}),
    snappedSeed: {
      u: Number(baseSession.seedU.toFixed(5)),
      v: Number(baseSession.seedV.toFixed(5)),
      confidence: Number(baseSession.seedSnapConfidence.toFixed(4)),
      orientationDeg: Number((baseSession.seedOrientationRad * RAD_TO_DEG).toFixed(2)),
      estimatedRadiusPx: baseSession.effectiveRadius,
      saddleScore: Number(baseSession.seedSaddleScore.toFixed(4)),
      subpixelMethod: baseSession.seedSubpixelMethod,
    },
  };
}

/**
 * Runs multi-frame ZNCC + Sub-Pixel Fiducial auto-tracking with full diagnostic report directly on
 * any `UnifiedFrameSource` at native full resolution (or raw 10/12/16-bit luma when available).
 */
export async function autoTrackSequenceWithReportOnFrameSource(
  frameSource: UnifiedFrameSource,
  startFrame: number,
  endFrame: number,
  stepSize: number,
  initialU: number,
  initialV: number,
  config: AutoTrackerConfig = DEFAULT_AUTO_TRACKER_CONFIG,
  options?: AutoTrackerRunOptions
): Promise<AutoTrackerSequenceReport> {
  return await runAutoTrackSequenceWithFetcher(
    (frameIndex) => sampleFrameLuminanceFromViewport(frameSource, null, frameIndex),
    startFrame,
    endFrame,
    stepSize,
    initialU,
    initialV,
    config,
    options
  );
}

/**
 * Runs multi-frame ZNCC + Sub-Pixel Fiducial auto-tracking directly on any `UnifiedFrameSource`
 * (`AviHighSpeedLoader`, `QuickTimeMovSliceLoader`, `AnimatedGifLoader`, `ImageSequenceLoader`,
 * `PhantomCineLoader`, `PhotronMrawLoader`, `TiffSequenceLoader`).
 * Automatically preserves full 10/12/16-bit raw luminance precision when `getRawLumaFrame` is available.
 */
export async function autoTrackSequenceOnFrameSource(
  frameSource: UnifiedFrameSource,
  startFrame: number,
  endFrame: number,
  stepSize: number,
  initialU: number,
  initialV: number,
  config: AutoTrackerConfig = DEFAULT_AUTO_TRACKER_CONFIG,
  options?: AutoTrackerRunOptions
): Promise<AutoTrackedPoint[]> {
  const report = await autoTrackSequenceWithReportOnFrameSource(
    frameSource,
    startFrame,
    endFrame,
    stepSize,
    initialU,
    initialV,
    config,
    options
  );
  return report.points;
}

/**
 * Runs multi-frame ZNCC + Sub-Pixel Fiducial auto-tracking on an HTML5 `<video>` URL using a detached
 * offscreen `<video>` element and a full-native-resolution (`videoWidth × videoHeight`) offscreen
 * canvas so CSS display scaling never degrades sub-pixel tracking accuracy.
 */
export async function autoTrackSequenceOnVideoUrl(
  videoUrl: string,
  playbackFps: number,
  startFrame: number,
  endFrame: number,
  stepSize: number,
  initialU: number,
  initialV: number,
  config: AutoTrackerConfig = DEFAULT_AUTO_TRACKER_CONFIG,
  options?: AutoTrackerRunOptions & { frameTimestampsSec?: number[] }
): Promise<AutoTrackerSequenceReport> {
  if (!videoUrl || typeof document === 'undefined') {
    return {
      points: [],
      stoppedReason: 'no_media',
      lastZnccScore: 0,
      framesProcessed: 0,
      nativeWidth: 0,
      nativeHeight: 0,
    };
  }

  const safePlaybackFps = Math.max(1, Number.isFinite(playbackFps) ? playbackFps : 30);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.src = videoUrl;

  const waitForMetadata = (): Promise<boolean> =>
    new Promise((resolve) => {
      if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        resolve(true);
        return;
      }
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('loadedmetadata', onMeta);
        video.removeEventListener('error', onErr);
        options?.signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        resolve(ok);
      };
      const onReady = () => done(video.videoWidth > 0 && video.videoHeight > 0);
      const onMeta = () => {
        if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
          done(true);
        }
      };
      const onErr = () => done(false);
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(video.videoWidth > 0 && video.videoHeight > 0), 10000);
      video.addEventListener('loadeddata', onReady);
      video.addEventListener('loadedmetadata', onMeta);
      video.addEventListener('error', onErr);
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      video.load();
    });

  const seekVideoToTime = (targetTimeSec: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (options?.signal?.aborted) {
        resolve(false);
        return;
      }
      const duration =
        Number.isFinite(video.duration) && video.duration > 0 ? video.duration : targetTimeSec + 1;
      const clamped = Math.max(0, Math.min(Math.max(0, duration - 1e-4), targetTimeSec));
      if (Math.abs(video.currentTime - clamped) < 0.0005 && video.readyState >= 2) {
        resolve(true);
        return;
      }
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', onErr);
        options?.signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        resolve(ok);
      };
      const onSeeked = () => done(true);
      const onErr = () => done(false);
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(video.readyState >= 2), 4000);
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('error', onErr);
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      video.currentTime = clamped;
    });

  try {
    const loaded = await waitForMetadata();
    if (!loaded || options?.signal?.aborted) {
      return {
        points: [],
        stoppedReason: options?.signal?.aborted ? 'aborted' : 'frame_decode_failed',
        lastZnccScore: 0,
        framesProcessed: 0,
        nativeWidth: 0,
        nativeHeight: 0,
      };
    }

    const nativeW = video.videoWidth;
    const nativeH = video.videoHeight;
    const offscreenCanvas = document.createElement('canvas');
    offscreenCanvas.width = nativeW;
    offscreenCanvas.height = nativeH;
    const ctx = offscreenCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      return {
        points: [],
        stoppedReason: 'frame_decode_failed',
        lastZnccScore: 0,
        framesProcessed: 0,
        nativeWidth: nativeW,
        nativeHeight: nativeH,
      };
    }

    const ptsTable = options?.frameTimestampsSec;
    return await runAutoTrackSequenceWithFetcher(
      async (frameIndex) => {
        const targetSec =
          ptsTable &&
          frameIndex >= 0 &&
          frameIndex < ptsTable.length &&
          Number.isFinite(ptsTable[frameIndex])
            ? ptsTable[frameIndex]
            : (frameIndex + 0.5) / safePlaybackFps;
        const ok = await seekVideoToTime(targetSec);
        if (!ok || options?.signal?.aborted) return null;
        ctx.drawImage(video, 0, 0, nativeW, nativeH);
        const imageData = ctx.getImageData(0, 0, nativeW, nativeH);
        return {
          width: nativeW,
          height: nativeH,
          luminance: extractLuminanceBuffer(imageData),
          rgba: imageData.data,
          isRawLuma: false,
        };
      },
      startFrame,
      endFrame,
      stepSize,
      initialU,
      initialV,
      config,
      options
    );
  } finally {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch (err: unknown) {
      recordSwallowedException('autoTracker.cleanupDetachedVideo', err);
    }
  }
}

/**
 * Backward-compatible alias accepting any `UnifiedFrameSource` (including `AviHighSpeedLoader`).
 */
export async function autoTrackSequenceOnAviLoader(
  aviLoader: UnifiedFrameSource,
  startFrame: number,
  endFrame: number,
  stepSize: number,
  initialU: number,
  initialV: number,
  config: AutoTrackerConfig = DEFAULT_AUTO_TRACKER_CONFIG,
  options?: AutoTrackerRunOptions
): Promise<AutoTrackedPoint[]> {
  return await autoTrackSequenceOnFrameSource(
    aviLoader,
    startFrame,
    endFrame,
    stepSize,
    initialU,
    initialV,
    config,
    options
  );
}
