/**
 * Defense-Grade Sub-Pixel 2D Template Auto-Tracker
 *
 * Implements:
 * 1. Zero-Mean Normalized Cross-Correlation (ZNCC) template matching within a configurable search window
 * 2. Strictly concave 2D Sub-Pixel Parabolic Peak Refinement clamped to [-0.5, +0.5] px
 * 3. Zero-variance flat-patch guard (prevents NaN and false-positive locks on uniform backgrounds)
 * 4. Adaptive template blending (controlled evolution rate) to handle gradual perspective/lighting changes
 * 5. Full-resolution native decoding via UnifiedFrameSource (zero-copy raw luma / decoded frames)
 *    or a detached native-resolution HTML5 <video> element with AbortSignal cancellation & event-loop yielding
 */

import {
  extractImageDataFromFrameSource,
  UnifiedFrameSource,
} from '../video/unifiedFrameSource';
import { recordSwallowedException } from '../utils/diagnosticLog';

export interface AutoTrackerConfig {
  templateRadius: number; // Half-width of template patch in pixels (default: 7 -> 15x15 patch)
  searchRadius: number; // Search window radius around predicted position in pixels (default: 24)
  minCorrelationScore: number; // Minimum ZNCC threshold in [0, 1] to accept match (default: 0.65)
  templateEvolutionRate: number; // Alpha in [0, 0.3] for updating template from matched patch (default: 0.08)
  useVelocityPrediction: boolean; // Predict search center from prior frame velocity (default: true)
}

export const DEFAULT_AUTO_TRACKER_CONFIG: AutoTrackerConfig = {
  templateRadius: 7,
  searchRadius: 24,
  minCorrelationScore: 0.65,
  templateEvolutionRate: 0.08,
  useVelocityPrediction: true,
};

export interface TemplatePatch {
  width: number;
  height: number;
  radius: number;
  luminance: Float32Array;
  mean: number;
  stdDev: number; // L2 norm of zero-mean patch: sqrt(sum((T - mean)^2)); 0 on flat patch
}

export interface SubPixelMatchResult {
  matched: boolean;
  u: number; // Refined sub-pixel horizontal coordinate
  v: number; // Refined sub-pixel vertical coordinate
  intU: number; // Integer peak u
  intV: number; // Integer peak v
  znccScore: number; // Peak Zero-Mean Normalized Cross-Correlation in [-1, 1]
}

export interface AutoTrackedPoint {
  frame: number;
  u: number;
  v: number;
  znccScore: number;
}

export type AutoTrackStopReason =
  | 'completed'
  | 'aborted'
  | 'low_correlation'
  | 'flat_template'
  | 'frame_decode_failed'
  | 'no_media';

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
}

const MIN_PATCH_STDDEV = 1e-6;
const MIN_TARGET_VARIANCE_SQ = 1e-12;
const MIN_PARABOLA_CONCAVITY = -1e-9;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Computes strictly concave 1D parabolic sub-pixel peak offset around the center sample.
 * For samples at x = -1, 0, +1 with values (sPrev, sCenter, sNext):
 *   denom = 2 * (sPrev - 2 * sCenter + sNext)
 * A true local maximum requires strict concavity (denom < -1e-9).
 * The returned offset is strictly clamped to [-0.5, +0.5] pixels.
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
  if (!(denom < MIN_PARABOLA_CONCAVITY)) {
    return 0;
  }
  const rawOffset = (sPrev - sNext) / denom;
  if (!Number.isFinite(rawOffset)) {
    return 0;
  }
  return Math.max(-0.5, Math.min(0.5, rawOffset));
}

/**
 * Converts an RGBA ImageData buffer into a single-channel luminance Float32Array (ITU-R BT.601).
 */
export function extractLuminanceBuffer(imageData: ImageData): Float32Array {
  const { width, height, data } = imageData;
  const lum = new Float32Array(width * height);
  for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
    lum[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  return lum;
}

/**
 * Bilinearly samples a luminance image at fractional coordinates (x, y) with clamping at borders.
 */
export function sampleLuminanceBilinear(
  lum: Float32Array,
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

  const v00 = lum[y0 * width + x0];
  const v10 = lum[y0 * width + x1];
  const v01 = lum[y1 * width + x0];
  const v11 = lum[y1 * width + x1];

  return (
    v00 * (1 - fx) * (1 - fy) +
    v10 * fx * (1 - fy) +
    v01 * (1 - fx) * fy +
    v11 * fx * fy
  );
}

/**
 * Extracts a normalized template patch centered at (centerU, centerV) from a luminance buffer.
 * Preserves true zero stdDev on flat/constant patches so zero-variance templates are explicitly rejected.
 */
export function extractTemplatePatch(
  lum: Float32Array,
  imgWidth: number,
  imgHeight: number,
  centerU: number,
  centerV: number,
  radius: number
): TemplatePatch {
  const safeRadius = Math.max(1, Math.round(radius));
  const size = 2 * safeRadius + 1;
  const patch = new Float32Array(size * size);
  let sum = 0;

  let idx = 0;
  for (let dy = -safeRadius; dy <= safeRadius; dy++) {
    for (let dx = -safeRadius; dx <= safeRadius; dx++) {
      const val = sampleLuminanceBilinear(lum, imgWidth, imgHeight, centerU + dx, centerV + dy);
      patch[idx++] = val;
      sum += val;
    }
  }

  const mean = sum / patch.length;
  let sqSum = 0;
  for (let i = 0; i < patch.length; i++) {
    const d = patch[i] - mean;
    sqSum += d * d;
  }
  const stdDev = sqSum > 0 ? Math.sqrt(sqSum) : 0;

  return {
    width: size,
    height: size,
    radius: safeRadius,
    luminance: patch,
    mean,
    stdDev,
  };
}

/**
 * Computes Zero-Mean Normalized Cross-Correlation (ZNCC) between a TemplatePatch and
 * a candidate integer location (candU, candV) in the target luminance image.
 * Strictly returns 0 (never NaN) if either the template or target window has zero variance.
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

  let sumTarget = 0;
  for (let dy = -r; dy <= r; dy++) {
    const y = Math.max(0, Math.min(imgHeight - 1, candV + dy));
    const rowOff = y * imgWidth;
    for (let dx = -r; dx <= r; dx++) {
      const x = Math.max(0, Math.min(imgWidth - 1, candU + dx));
      sumTarget += targetLum[rowOff + x];
    }
  }
  const meanTarget = sumTarget / n;

  let num = 0;
  let denomTargetSq = 0;
  let tIdx = 0;

  for (let dy = -r; dy <= r; dy++) {
    const y = Math.max(0, Math.min(imgHeight - 1, candV + dy));
    const rowOff = y * imgWidth;
    for (let dx = -r; dx <= r; dx++) {
      const x = Math.max(0, Math.min(imgWidth - 1, candU + dx));
      const dT = template.luminance[tIdx++] - template.mean;
      const dI = targetLum[rowOff + x] - meanTarget;
      num += dT * dI;
      denomTargetSq += dI * dI;
    }
  }

  if (!Number.isFinite(denomTargetSq) || denomTargetSq < MIN_TARGET_VARIANCE_SQ) {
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
 * Searches for a TemplatePatch around (searchCenterU, searchCenterV) in targetLum using ZNCC
 * and refines the correlation peak to sub-pixel precision via strictly concave 2D parabolic
 * interpolation clamped to [-0.5, +0.5] px.
 */
export function matchTemplateZNCCSubPixel(
  template: TemplatePatch,
  targetLum: Float32Array,
  imgWidth: number,
  imgHeight: number,
  searchCenterU: number,
  searchCenterV: number,
  config: AutoTrackerConfig = DEFAULT_AUTO_TRACKER_CONFIG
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

  const sr = Math.max(2, Math.round(config.searchRadius));
  const minU = Math.max(template.radius + 1, Math.round(searchCenterU) - sr);
  const maxU = Math.min(imgWidth - template.radius - 2, Math.round(searchCenterU) + sr);
  const minV = Math.max(template.radius + 1, Math.round(searchCenterV) - sr);
  const maxV = Math.min(imgHeight - template.radius - 2, Math.round(searchCenterV) + sr);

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

  let bestU = Math.round(searchCenterU);
  let bestV = Math.round(searchCenterV);
  let bestScore = -2;

  for (let v = minV; v <= maxV; v++) {
    for (let u = minU; u <= maxU; u++) {
      const score = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, u, v);
      if (score > bestScore) {
        bestScore = score;
        bestU = u;
        bestV = v;
      }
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

  // Strictly concave 2D Sub-Pixel Parabolic Peak Fitting along U and V axes around (bestU, bestV),
  // clamped strictly to [-0.5, +0.5] px.
  let deltaU = 0;
  let deltaV = 0;

  if (bestU > minU && bestU < maxU) {
    const sLeft = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, bestU - 1, bestV);
    const sRight = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, bestU + 1, bestV);
    deltaU = refineParabolicSubPixelOffset(sLeft, bestScore, sRight);
  }

  if (bestV > minV && bestV < maxV) {
    const sUp = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, bestU, bestV - 1);
    const sDown = evaluateZNCCAtPoint(template, targetLum, imgWidth, imgHeight, bestU, bestV + 1);
    deltaV = refineParabolicSubPixelOffset(sUp, bestScore, sDown);
  }

  const subU = bestU + deltaU;
  const subV = bestV + deltaV;

  return {
    matched: bestScore >= config.minCorrelationScore,
    u: Number(subU.toFixed(4)),
    v: Number(subV.toFixed(4)),
    intU: bestU,
    intV: bestV,
    znccScore: Number(bestScore.toFixed(4)),
  };
}

/**
 * Adaptively blends a newly matched patch into the reference template to handle gradual
 * illumination or slight out-of-plane rotation changes without template drift.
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
  const blended = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const val = (1 - alpha) * reference.luminance[i] + alpha * currentPatch.luminance[i];
    blended[i] = val;
    sum += val;
  }
  const mean = sum / n;
  let sqSum = 0;
  for (let i = 0; i < n; i++) {
    const d = blended[i] - mean;
    sqSum += d * d;
  }
  const stdDev = sqSum > 0 ? Math.sqrt(sqSum) : 0;
  if (stdDev < MIN_PATCH_STDDEV) {
    return reference;
  }

  return {
    ...reference,
    luminance: blended,
    mean,
    stdDev,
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
): Promise<{ width: number; height: number; luminance: Float32Array } | null> {
  if (frameSource && typeof frameSource.getRawLumaFrame === 'function') {
    const raw = await frameSource.getRawLumaFrame(frameIndex);
    if (raw && raw.width > 0 && raw.height > 0 && raw.data.length === raw.width * raw.height) {
      return { width: raw.width, height: raw.height, luminance: raw.data };
    }
  }

  const imgData = await sampleFrameImageDataFromViewport(frameSource, videoElement, frameIndex);
  if (!imgData) return null;
  return {
    width: imgData.width,
    height: imgData.height,
    luminance: extractLuminanceBuffer(imgData),
  };
}

/**
 * Core frame-by-frame ZNCC sequence tracker parameterized by an arbitrary async full-res
 * luminance decoder, with AbortSignal cancellation, flat-template rejection, and event-loop yielding.
 */
async function runAutoTrackSequenceWithFetcher(
  fetchLuminance: (
    frameIndex: number
  ) => Promise<{ width: number; height: number; luminance: Float32Array } | null>,
  startFrame: number,
  endFrame: number,
  stepSize: number,
  initialU: number,
  initialV: number,
  config: AutoTrackerConfig,
  options?: AutoTrackerRunOptions
): Promise<AutoTrackerSequenceReport> {
  const safeStep = Math.max(1, Math.floor(stepSize));
  const safeStart = Math.max(0, Math.floor(startFrame));
  const safeEnd = Math.max(safeStart, Math.floor(endFrame));
  const totalExpectedFrames = Math.floor((safeEnd - safeStart) / safeStep) + 1;
  const yieldEvery = Math.max(1, options?.yieldEveryFrames ?? 1);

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

  const firstFrameLum = await fetchLuminance(safeStart);
  if (!firstFrameLum) {
    return {
      points: [],
      stoppedReason: 'frame_decode_failed',
      lastZnccScore: 0,
      framesProcessed: 0,
      nativeWidth: 0,
      nativeHeight: 0,
    };
  }

  const { width, height, luminance: firstLum } = firstFrameLum;
  let template = extractTemplatePatch(
    firstLum,
    width,
    height,
    initialU,
    initialV,
    config.templateRadius
  );

  if (!Number.isFinite(template.stdDev) || template.stdDev < MIN_PATCH_STDDEV) {
    return {
      points: [],
      stoppedReason: 'flat_template',
      lastZnccScore: 0,
      framesProcessed: 1,
      nativeWidth: width,
      nativeHeight: height,
    };
  }

  const tracked: AutoTrackedPoint[] = [
    { frame: safeStart, u: Number(initialU.toFixed(4)), v: Number(initialV.toFixed(4)), znccScore: 1.0 },
  ];

  let prevU = initialU;
  let prevV = initialV;
  let velU = 0;
  let velV = 0;
  let framesProcessed = 1;
  let lastZnccScore = 1.0;
  let stoppedReason: AutoTrackStopReason = 'completed';

  options?.onProgress?.({
    currentFrame: safeStart,
    startFrame: safeStart,
    endFrame: safeEnd,
    processedFrames: 1,
    totalExpectedFrames,
    matchedCount: 1,
    lastZnccScore: 1.0,
    lastU: initialU,
    lastV: initialV,
  });

  for (let f = safeStart + safeStep; f <= safeEnd; f += safeStep) {
    if (options?.signal?.aborted) {
      stoppedReason = 'aborted';
      break;
    }

    if (options && framesProcessed % yieldEvery === 0) {
      await yieldToEventLoop();
      if (options.signal?.aborted) {
        stoppedReason = 'aborted';
        break;
      }
    }

    const frameLum = await fetchLuminance(f);
    if (!frameLum) {
      stoppedReason = 'frame_decode_failed';
      break;
    }

    const lum = frameLum.luminance;
    const predU = config.useVelocityPrediction ? prevU + velU : prevU;
    const predV = config.useVelocityPrediction ? prevV + velV : prevV;

    const match = matchTemplateZNCCSubPixel(
      template,
      lum,
      frameLum.width,
      frameLum.height,
      predU,
      predV,
      config
    );
    framesProcessed += 1;
    lastZnccScore = match.znccScore;

    if (!match.matched) {
      stoppedReason = 'low_correlation';
      options?.onProgress?.({
        currentFrame: f,
        startFrame: safeStart,
        endFrame: safeEnd,
        processedFrames: framesProcessed,
        totalExpectedFrames,
        matchedCount: tracked.length,
        lastZnccScore: match.znccScore,
        lastU: prevU,
        lastV: prevV,
      });
      break;
    }

    velU = match.u - prevU;
    velV = match.v - prevV;
    prevU = match.u;
    prevV = match.v;

    tracked.push({
      frame: f,
      u: match.u,
      v: match.v,
      znccScore: match.znccScore,
    });

    if (config.templateEvolutionRate > 0) {
      const newPatch = extractTemplatePatch(
        lum,
        frameLum.width,
        frameLum.height,
        match.u,
        match.v,
        config.templateRadius
      );
      template = evolveTemplatePatch(template, newPatch, config.templateEvolutionRate);
    }

    options?.onProgress?.({
      currentFrame: f,
      startFrame: safeStart,
      endFrame: safeEnd,
      processedFrames: framesProcessed,
      totalExpectedFrames,
      matchedCount: tracked.length,
      lastZnccScore: match.znccScore,
      lastU: match.u,
      lastV: match.v,
    });
  }

  return {
    points: tracked,
    stoppedReason,
    lastZnccScore,
    framesProcessed,
    nativeWidth: width,
    nativeHeight: height,
  };
}

/**
 * Runs multi-frame ZNCC + Sub-Pixel auto-tracking with full diagnostic report directly on any
 * `UnifiedFrameSource` at native full resolution (or raw 10/12/16-bit luma when available).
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
 * Runs multi-frame ZNCC + Sub-Pixel auto-tracking directly on any `UnifiedFrameSource`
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
 * Runs multi-frame ZNCC + Sub-Pixel auto-tracking on an HTML5 `<video>` URL using a detached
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
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : targetTimeSec + 1;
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
          ptsTable && frameIndex >= 0 && frameIndex < ptsTable.length && Number.isFinite(ptsTable[frameIndex])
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
