/**
 * @module stereoTemporalFusion
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard NABL-141 Issue 04; Fritsch-Carlson Monotone Cubic Hermite (PCHIP) Multi-Rate Fusion
 * @req REQ-SYNC-004, REQ-SYNC-005
 * @determinism 100% Deterministic (Zero-Extrapolation PCHIP; Preserves tau < 0; Zero Math.random())
 * @units Length: m/mm | Time: s/ms | Image: px
 *
 * Stereo Event-Time Alignment, Irregular-Cadence Local Step-Ratio Recovery,
 * Non-Uniform Fritsch-Carlson Monotone Cubic Hermite (PCHIP) Interpolation,
 * and Independent Close/Far Metric Normalization Engine
 *
 * Implements:
 * 1. Independent Per-Camera Metric Normalization (exact match to physics.ts pixelToWorld rotation sign):
 *      dx = u - origin.x,  dy = origin.y - v
 *      p_m = (1 / pxPerMeter) * R(-theta) * [dx, dy]^T
 * 2. Non-Uniform Fritsch-Carlson Monotone Cubic Hermite (PCHIP) over arbitrary non-uniform tau_k
 *    with strict zero-extrapolation domain guard and exact knot preservation.
 * 3. Irregular 4+1 Cadence Detector + Revision #1 Local Step-Ratio Dropped-Frame Recovery:
 *      m_k = max(1, round(d_k / d_hat_k)) where d_hat_k = 0.5 * (d_{k-1} + d_{k+1})
 *      (cancels smooth gravitational acceleration y = 0.5*g*t^2 without flattening parabolas).
 * 4. Revision #3 Absolute & Displacement-Relative Shared-Axis RMS Parity Diagnostic (mm) +
 *    1-click Auto-Align Cam 2 Origin at tau = 0.
 * 5. Unified Event-Time Stereo Stream Fusion (`fuseStereoCameraStreams`) combining separated
 *    `stepsCam1` (keyed by f1) and `stepsCam2` (keyed by f2) strictly onto monotonic event time tau.
 */

import {
  Calibration,
  CameraMetricCalibration,
  CameraObservationStep,
  CadenceDiagnostic,
  ClipSettings,
  DltRejectionCode,
  MetricScaleParityDiagnostic,
  PointStep,
  SharedAxisFusionMode,
  StereoSyncConfig,
  StereoSyncMode,
  TemporalInterpMethod,
  TriangulationConfig,
} from '../types';
import type { MetrologyStandardsProfile } from '../config/metrologyStandardsProfile';
import {
  compute3DKinematics,
  triangulateDLT,
  triangulateDLTRobust,
  resolveCalibratedDLTMatrices,
} from './triangulation';
import {
  computeEventTimeSpanInfo,
  mapEventTimeToCameraFrames,
  resolveEffectiveAnchorPair,
} from './stereoSync';

export interface PchipEvaluationResult {
  value: number;
  isExact: boolean;
  timeDelta: number;
  closestIndex: number;
}

export interface CameraPchipPointResult {
  px: number;
  py: number;
  metricX?: number;
  metricY?: number;
  isExact: boolean;
  timeDelta: number;
  closestFrame?: number;
}

/**
 * Computes Fritsch-Carlson / Brodlie weighted-harmonic non-uniform PCHIP slopes d_k
 * for strictly increasing times `t[0] < t[1] < ... < t[n-1]` and scalar values `y`.
 */
export function computeNonUniformPchipSlopes(t: number[], y: number[]): number[] {
  const n = t.length;
  if (n === 0) return [];
  if (n === 1) return [0];

  const h = new Array<number>(n - 1);
  const delta = new Array<number>(n - 1);
  for (let k = 0; k < n - 1; k++) {
    h[k] = t[k + 1] - t[k];
    delta[k] = h[k] > 1e-12 ? (y[k + 1] - y[k]) / h[k] : 0;
  }

  if (n === 2) {
    return [delta[0], delta[0]];
  }

  const d = new Array<number>(n).fill(0);

  // Interior knot slopes via Fritsch-Butland / Brodlie weighted harmonic mean
  for (let k = 1; k < n - 1; k++) {
    const dkPrev = delta[k - 1];
    const dkCurr = delta[k];
    if (dkPrev === 0 || dkCurr === 0 || Math.sign(dkPrev) !== Math.sign(dkCurr)) {
      d[k] = 0;
    } else {
      const w1 = 2 * h[k] + h[k - 1];
      const w2 = h[k] + 2 * h[k - 1];
      d[k] = (w1 + w2) / (w1 / dkPrev + w2 / dkCurr);
    }
  }

  // Shape-preserving non-centered endpoint slope for k = 0
  let d0 = ((2 * h[0] + h[1]) * delta[0] - h[0] * delta[1]) / Math.max(1e-12, h[0] + h[1]);
  if (Math.sign(d0) !== Math.sign(delta[0])) {
    d0 = 0;
  } else if (Math.sign(delta[0]) !== Math.sign(delta[1]) && Math.abs(d0) > 3 * Math.abs(delta[0])) {
    d0 = 3 * delta[0];
  }
  d[0] = d0;

  // Shape-preserving non-centered endpoint slope for k = n - 1
  const m = n - 2;
  let dn =
    ((2 * h[m] + h[m - 1]) * delta[m] - h[m] * delta[m - 1]) / Math.max(1e-12, h[m] + h[m - 1]);
  if (Math.sign(dn) !== Math.sign(delta[m])) {
    dn = 0;
  } else if (
    Math.sign(delta[m]) !== Math.sign(delta[m - 1]) &&
    Math.abs(dn) > 3 * Math.abs(delta[m])
  ) {
    dn = 3 * delta[m];
  }
  d[n - 1] = dn;

  return d;
}

/**
 * Evaluates a non-uniform Fritsch-Carlson Monotone Cubic Hermite (PCHIP) interpolant at `targetTime`.
 * - NEVER extrapolates outside `[t[0], t[n-1]]` (returns `null`).
 * - Preserves exact observed knots within `1e-9` s with `isExact = true`.
 * - Guarantees monotonicity on every interval without Gibbs ringing or overshoot.
 */
export function evaluateNonUniformPchip(
  times: number[],
  values: number[],
  targetTime: number,
  precomputedSlopes?: number[]
): PchipEvaluationResult | null {
  const n = times.length;
  if (n === 0 || values.length !== n || !Number.isFinite(targetTime)) return null;

  const eps = 1e-9;

  // Exact knot check (also handles single-sample exact match)
  for (let i = 0; i < n; i++) {
    if (Math.abs(times[i] - targetTime) <= eps) {
      return {
        value: values[i],
        isExact: true,
        timeDelta: 0,
        closestIndex: i,
      };
    }
  }

  // Strict domain boundary: never extrapolate outside [times[0], times[n-1]]
  if (n < 2 || targetTime < times[0] - eps || targetTime > times[n - 1] + eps) {
    return null;
  }

  // Binary search for bracketing interval [lo, lo + 1]
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= targetTime) lo = mid;
    else hi = mid;
  }

  const t0 = times[lo];
  const t1 = times[lo + 1];
  const h = t1 - t0;
  if (h <= 1e-12) {
    return {
      value: values[lo],
      isExact: false,
      timeDelta: Math.abs(targetTime - t0),
      closestIndex: lo,
    };
  }

  const s = Math.max(0, Math.min(1, (targetTime - t0) / h));
  const closestIndex = s < 0.5 ? lo : lo + 1;
  const timeDelta = Math.min(Math.abs(targetTime - t0), Math.abs(targetTime - t1));

  if (n === 2) {
    return {
      value: values[0] + s * (values[1] - values[0]),
      isExact: false,
      timeDelta,
      closestIndex,
    };
  }

  const d = precomputedSlopes || computeNonUniformPchipSlopes(times, values);
  const s2 = s * s;
  const s3 = s2 * s;
  const h00 = 2 * s3 - 3 * s2 + 1;
  const h10 = s3 - 2 * s2 + s;
  const h01 = -2 * s3 + 3 * s2;
  const h11 = s3 - s2;

  const val =
    h00 * values[lo] + h10 * h * d[lo] + h01 * values[lo + 1] + h11 * h * d[lo + 1];

  return {
    value: val,
    isExact: false,
    timeDelta,
    closestIndex,
  };
}

/**
 * Deduplicates and sorts 2D camera samples strictly by increasing time before PCHIP evaluation.
 */
export function interpolateCameraPchip(
  samples: Array<{ time: number; px: number; py: number; frame?: number; metricX?: number; metricY?: number }>,
  targetTime: number
): CameraPchipPointResult | null {
  if (!samples || samples.length === 0 || !Number.isFinite(targetTime)) return null;

  // Sort by time and collapse duplicate timestamps (keep latest observation at identical time)
  const sortedRaw = [...samples]
    .filter((s) => Number.isFinite(s.time) && Number.isFinite(s.px) && Number.isFinite(s.py))
    .sort((a, b) => a.time - b.time);

  if (sortedRaw.length === 0) return null;

  const sorted: typeof sortedRaw = [];
  for (const s of sortedRaw) {
    if (sorted.length > 0 && Math.abs(s.time - sorted[sorted.length - 1].time) <= 1e-9) {
      sorted[sorted.length - 1] = s;
    } else {
      sorted.push(s);
    }
  }

  const times = sorted.map((s) => s.time);
  const pxs = sorted.map((s) => s.px);
  const pys = sorted.map((s) => s.py);

  const evalX = evaluateNonUniformPchip(times, pxs, targetTime);
  const evalY = evaluateNonUniformPchip(times, pys, targetTime);
  if (!evalX || !evalY) return null;

  let metricX: number | undefined;
  let metricY: number | undefined;
  if (sorted.every((s) => s.metricX !== undefined && s.metricY !== undefined)) {
    const mxs = sorted.map((s) => s.metricX!);
    const mys = sorted.map((s) => s.metricY!);
    const emx = evaluateNonUniformPchip(times, mxs, targetTime);
    const emy = evaluateNonUniformPchip(times, mys, targetTime);
    if (emx && emy) {
      metricX = emx.value;
      metricY = emy.value;
    }
  }

  return {
    px: evalX.value,
    py: evalY.value,
    metricX,
    metricY,
    isExact: evalX.isExact && evalY.isExact,
    timeDelta: Math.max(evalX.timeDelta, evalY.timeDelta),
    closestFrame: sorted[evalX.closestIndex]?.frame,
  };
}

/**
 * Independent Per-Camera Metric Calibration helpers.
 * Uses the EXACT same right-handed coordinate rotation sign as `pixelToWorld` in `src/utils/physics.ts`:
 *   dx = px - originPx.x
 *   dy = originPx.y - py   (flip image +v down to physical +y up)
 *   rotX =  dx * cos(theta) + dy * sin(theta)
 *   rotY = -dx * sin(theta) + dy * cos(theta)
 *   metric = (rotX / pxPerMeter, rotY / pxPerMeter)
 */
export function pixelToCameraMetric(
  px: number,
  py: number,
  metric: CameraMetricCalibration
): { x: number; y: number } {
  const scale = Number.isFinite(metric.pxPerMeter) && metric.pxPerMeter > 1e-6 ? metric.pxPerMeter : 240;
  const dx = px - metric.originPx.x;
  const dy = metric.originPx.y - py;
  const cos = Math.cos(metric.axisAngleRad || 0);
  const sin = Math.sin(metric.axisAngleRad || 0);
  const rotX = dx * cos + dy * sin;
  const rotY = -dx * sin + dy * cos;
  return {
    x: rotX / scale,
    y: rotY / scale,
  };
}

/**
 * Exact inverse of `pixelToCameraMetric`: maps camera-plane meters (x, y) back to pixel (px, py).
 */
export function cameraMetricToPixel(
  x: number,
  y: number,
  metric: CameraMetricCalibration
): { px: number; py: number } {
  const scale = Number.isFinite(metric.pxPerMeter) && metric.pxPerMeter > 1e-6 ? metric.pxPerMeter : 240;
  const rotX = x * scale;
  const rotY = y * scale;
  const cos = Math.cos(metric.axisAngleRad || 0);
  const sin = Math.sin(metric.axisAngleRad || 0);
  const dx = rotX * cos - rotY * sin;
  const dy = rotX * sin + rotY * cos;
  return {
    px: metric.originPx.x + dx,
    py: metric.originPx.y - dy,
  };
}

/**
 * Converts a legacy Calibration + origin pair into a canonical `CameraMetricCalibration`.
 */
export function buildCameraMetricFromLegacy(
  cal?: Calibration,
  origin?: { x: number; y: number },
  fallbackPxPerMeter = 240,
  axisAngleRad = 0
): CameraMetricCalibration {
  const unit = cal?.unit || 'm';
  let stickLengthM = cal?.realLength ?? 1.0;
  if (unit === 'cm') stickLengthM /= 100;
  else if (unit === 'mm') stickLengthM /= 1000;
  else if (unit === 'ft') stickLengthM *= 0.3048;
  if (!Number.isFinite(stickLengthM) || stickLengthM <= 1e-6) stickLengthM = 0.1;

  const stickP1 = cal?.pointA ? { ...cal.pointA } : { x: 140, y: 220 };
  const stickP2 = cal?.pointB
    ? { ...cal.pointB }
    : { x: 140 + Math.max(30, Math.round(fallbackPxPerMeter * stickLengthM)), y: 220 };
  const distPx = Math.hypot(stickP2.x - stickP1.x, stickP2.y - stickP1.y);
  const derivedScale =
    cal?.scale && Number.isFinite(cal.scale) && cal.scale > 0
      ? cal.scale
      : distPx > 0
      ? distPx / stickLengthM
      : fallbackPxPerMeter;

  return {
    originPx: origin ? { x: origin.x, y: origin.y } : { x: 320, y: 240 },
    axisAngleRad: Number.isFinite(axisAngleRad) ? axisAngleRad : 0,
    stickP1,
    stickP2,
    stickLengthM,
    pxPerMeter: Number.isFinite(derivedScale) && derivedScale > 0 ? derivedScale : fallbackPxPerMeter,
    visible: cal?.visible ?? false,
    locked: cal?.locked ?? false,
    unit,
  };
}

/**
 * Computes Cam 1 and Cam 2 shared-axis fusion weights.
 * - `precision-weighted` (default): inverse-variance BLUE weights w_i = s_i^2 / (s_1^2 + s_2^2)
 * - `equal-mean`: 50/50 metric average (w_1 = w_2 = 0.5)
 */
export function computeSharedAxisWeights(
  pxPerMeterCam1: number,
  pxPerMeterCam2: number,
  fusionMode: SharedAxisFusionMode = 'precision-weighted'
): { w1: number; w2: number } {
  if (fusionMode === 'equal-mean') {
    return { w1: 0.5, w2: 0.5 };
  }
  const s1 = Number.isFinite(pxPerMeterCam1) && pxPerMeterCam1 > 0 ? pxPerMeterCam1 : 240;
  const s2 = Number.isFinite(pxPerMeterCam2) && pxPerMeterCam2 > 0 ? pxPerMeterCam2 : 240;
  const s1Sq = s1 * s1;
  const s2Sq = s2 * s2;
  const denom = s1Sq + s2Sq;
  return {
    w1: denom > 0 ? s1Sq / denom : 0.5,
    w2: denom > 0 ? s2Sq / denom : 0.5,
  };
}

/**
 * Revision #1: Local Step-Ratio Dropped-Frame Multiplicity Recovery.
 *
 * For CFR-re-encoded footage lacking true container PTS that exhibits repeating 4-regular + 1-jump
 * dropped-frame cadences, estimates local integer frame multiplicity `m_k`:
 *   d_hat_k = 0.5 * (d_{k-1} + d_{k+1})   (for interior steps; cancels smooth constant acceleration!)
 *   m_k = max(1, round(d_k / d_hat_k))    (clamped to [1, 6] for physical safety)
 *
 * Notice why this preserves smooth parabolic acceleration y(t) = 0.5*g*t^2:
 *   For uniform intervals, d_k = v_k * dt + 0.5 * a * dt^2 is linear in k!
 *   Therefore 0.5 * (d_{k-1} + d_{k+1}) === d_k EXACTLY for any constant-acceleration motion
 *   (giving m_k = 1 on every normal step), whereas when frame k+1 jumps across 2 physical frame
 *   intervals (dropped frame), d_k ≈ 2 * d_hat_k, giving m_k = 2 exactly!
 */
export function estimateLocalStepMultiplicities(
  points: Array<{ x: number; y: number }>
): { multiplicities: number[]; jumpRatios: number[]; droppedFrameCount: number } {
  const n = points.length;
  if (n < 2) {
    return { multiplicities: [], jumpRatios: [], droppedFrameCount: 0 };
  }
  const stepCount = n - 1;
  const d = new Array<number>(stepCount);
  for (let k = 0; k < stepCount; k++) {
    d[k] = Math.hypot(points[k + 1].x - points[k].x, points[k + 1].y - points[k].y);
  }

  const multiplicities = new Array<number>(stepCount).fill(1);
  const jumpRatios = new Array<number>(stepCount).fill(1);
  let droppedFrameCount = 0;

  if (stepCount < 3) {
    return { multiplicities, jumpRatios, droppedFrameCount };
  }

  const positiveD = d.filter((v) => v > 1e-9).sort((a, b) => a - b);
  const globalMedian = positiveD.length > 0 ? positiveD[Math.floor(positiveD.length / 2)] : 0;

  for (let k = 0; k < stepCount; k++) {
    let dHat: number;
    if (k === 0) {
      // Linear extrapolation from (d_1, d_2): d_0_hat = 2*d_1 - d_2 (guarded by positive floor)
      const extrap = 2 * d[1] - d[2];
      dHat = extrap > 0.25 * d[1] ? extrap : d[1];
    } else if (k === stepCount - 1) {
      // Linear extrapolation from (d_{m-2}, d_{m-1})
      const extrap = 2 * d[k - 1] - d[k - 2];
      dHat = extrap > 0.25 * d[k - 1] ? extrap : d[k - 1];
    } else {
      // Local neighbor average cancels constant acceleration (d_k is linear in k)
      dHat = 0.5 * (d[k - 1] + d[k + 1]);
    }

    if (dHat <= 1e-9 || globalMedian <= 1e-9) {
      jumpRatios[k] = 1;
      multiplicities[k] = 1;
      continue;
    }

    const ratio = d[k] / dHat;
    jumpRatios[k] = ratio;

    // Only promote to integer multiplicity >= 2 when clearly above threshold (1.55x local expectation)
    if (ratio >= 1.55) {
      const m = Math.max(1, Math.min(6, Math.round(ratio)));
      multiplicities[k] = m;
      if (m > 1) droppedFrameCount += m - 1;
    } else {
      multiplicities[k] = 1;
    }
  }

  return { multiplicities, jumpRatios, droppedFrameCount };
}

/**
 * Re-computes event times using cumulative local integer frame multiplicities mapped onto [tauStart, tauEnd],
 * preserving exact parabolic acceleration when CFR clips have dropped-frame 4+1 cadence.
 */
export function applyLocalCadenceRecoveryTimes(
  nominalTimes: number[],
  points: Array<{ x: number; y: number }>
): { recoveredTimes: number[]; multiplicities: number[]; droppedFrameCount: number } {
  const n = nominalTimes.length;
  if (n < 3 || points.length !== n) {
    return { recoveredTimes: [...nominalTimes], multiplicities: [], droppedFrameCount: 0 };
  }

  const { multiplicities, droppedFrameCount } = estimateLocalStepMultiplicities(points);
  if (droppedFrameCount === 0) {
    return { recoveredTimes: [...nominalTimes], multiplicities, droppedFrameCount: 0 };
  }

  const tauStart = nominalTimes[0];
  const tauEnd = nominalTimes[n - 1];
  const totalSpan = tauEnd - tauStart;
  const totalUnits = multiplicities.reduce((acc, m) => acc + m, 0);
  if (totalUnits <= 0 || totalSpan <= 0) {
    return { recoveredTimes: [...nominalTimes], multiplicities, droppedFrameCount };
  }

  const recoveredTimes = new Array<number>(n);
  recoveredTimes[0] = tauStart;
  let accum = 0;
  for (let k = 0; k < multiplicities.length; k++) {
    accum += multiplicities[k];
    recoveredTimes[k + 1] = tauStart + (accum / totalUnits) * totalSpan;
  }
  return { recoveredTimes, multiplicities, droppedFrameCount };
}

/**
 * Detects irregular 4-even + 1-jump (or VFR) cadence from per-camera observations & metric positions.
 */
export function detectIrregularCadence(
  cameraId: 'cam1' | 'cam2',
  resolvedTimes: number[],
  metricPoints: Array<{ x: number; y: number }>,
  timestampSource: CadenceDiagnostic['timestampSource'],
  hasTruePts: boolean
): CadenceDiagnostic {
  const n = metricPoints.length;
  if (n < 5) {
    return {
      cameraId,
      sampleCount: n,
      irregularCadenceDetected: false,
      suspectedPeriod: null,
      medianStepDelta: 0,
      jumpRatioMax: 1,
      droppedFrameCount: 0,
      timestampSource,
      summary: `${cameraId.toUpperCase()}: ${n} obs (${timestampSource})`,
    };
  }

  const { jumpRatios, droppedFrameCount } = estimateLocalStepMultiplicities(metricPoints);
  const stepDists: number[] = [];
  const stepDts: number[] = [];
  for (let k = 0; k < n - 1; k++) {
    stepDists.push(
      Math.hypot(metricPoints[k + 1].x - metricPoints[k].x, metricPoints[k + 1].y - metricPoints[k].y)
    );
    const dt = resolvedTimes[k + 1] - resolvedTimes[k];
    if (dt > 0) stepDts.push(dt);
  }

  const sortedDists = [...stepDists].sort((a, b) => a - b);
  const medianStepDelta = sortedDists[Math.floor(sortedDists.length / 2)] || 0;
  const jumpRatioMax = jumpRatios.length > 0 ? Math.max(...jumpRatios) : 1;

  // Check PTS dt non-uniformity
  let ptsNonUniform = false;
  if (hasTruePts && stepDts.length >= 3) {
    const sortedDts = [...stepDts].sort((a, b) => a - b);
    const medDt = sortedDts[Math.floor(sortedDts.length / 2)] || 0;
    const maxDt = sortedDts[sortedDts.length - 1] || 0;
    if (medDt > 0 && maxDt / medDt > 1.35) {
      ptsNonUniform = true;
    }
  }

  // Lag-P autocorrelation check over jumpRatios to identify repeating period P in {3, 4, 5, 6}
  let suspectedPeriod: number | null = null;
  if (jumpRatios.length >= 7) {
    const meanR = jumpRatios.reduce((a, b) => a + b, 0) / jumpRatios.length;
    const centered = jumpRatios.map((r) => r - meanR);
    const denom = centered.reduce((acc, v) => acc + v * v, 0);
    if (denom > 1e-6) {
      let bestLag: number | null = null;
      let bestCorr = 0.45;
      for (const lag of [5, 4, 3, 6]) {
        if (centered.length <= lag + 1) continue;
        let num = 0;
        for (let i = 0; i < centered.length - lag; i++) {
          num += centered[i] * centered[i + lag];
        }
        const corr = num / denom;
        if (corr > bestCorr) {
          bestCorr = corr;
          bestLag = lag;
        }
      }
      suspectedPeriod = bestLag;
    }
  }

  const irregularCadenceDetected =
    ptsNonUniform || (droppedFrameCount >= 1 && (jumpRatioMax >= 1.65 || suspectedPeriod !== null));

  const periodStr = suspectedPeriod ? ` (period ${suspectedPeriod}, e.g. ${suspectedPeriod - 1}+1)` : '';
  const summary = irregularCadenceDetected
    ? `${cameraId.toUpperCase()}: Irregular cadence${periodStr}, max ${jumpRatioMax.toFixed(2)}× step, ${droppedFrameCount} jump(s) [${timestampSource}]`
    : `${cameraId.toUpperCase()}: Nominal cadence (${timestampSource})`;

  return {
    cameraId,
    sampleCount: n,
    irregularCadenceDetected,
    suspectedPeriod,
    medianStepDelta,
    jumpRatioMax,
    droppedFrameCount,
    timestampSource,
    summary,
  };
}

/**
 * Resolves unified signed event times tau_k (with tau = 0 at active anchorFrame, allowing
 * negative pre-trigger times tau < 0 for observations preceding the anchor).
 */
export function resolveCameraObservationTimes(
  cameraId: 'cam1' | 'cam2',
  observations: CameraObservationStep[],
  camClip: ClipSettings,
  camMetric: CameraMetricCalibration,
  syncMode: StereoSyncMode,
  spanRefDurationSec: number,
  options?: {
    useLocalCadenceRecovery?: boolean;
    irigSyncActive?: boolean;
    subFrameOffsetSec?: number;
    anchorFrame?: number;
    minSpanTauSec?: number;
    maxSpanTauSec?: number;
  }
): {
  resolved: Array<
    CameraObservationStep & {
      eventTimeSec: number;
      metricX: number;
      metricY: number;
    }
  >;
  cadence: CadenceDiagnostic;
} {
  const sorted = [...observations]
    .filter((o) => Number.isFinite(o.frame) && Number.isFinite(o.px) && Number.isFinite(o.py))
    .sort((a, b) => a.frame - b.frame);

  // Deduplicate identical native frame indices (keep last)
  const deduped: CameraObservationStep[] = [];
  for (const obs of sorted) {
    if (deduped.length > 0 && deduped[deduped.length - 1].frame === obs.frame) {
      deduped[deduped.length - 1] = obs;
    } else {
      deduped.push(obs);
    }
  }

  if (deduped.length === 0) {
    return {
      resolved: [],
      cadence: {
        cameraId,
        sampleCount: 0,
        irregularCadenceDetected: false,
        suspectedPeriod: null,
        medianStepDelta: 0,
        jumpRatioMax: 1,
        droppedFrameCount: 0,
        timestampSource: 'nominal-fps',
        summary: `${cameraId.toUpperCase()}: No observations`,
      },
    };
  }

  const fps = Math.max(0.001, camClip.fps || 30);
  const startF = camClip.startFrame ?? 0;
  const endF = Math.max(startF, camClip.endFrame ?? startF);
  const anchorF =
    options?.anchorFrame !== undefined && Number.isFinite(options.anchorFrame)
      ? Math.max(0, Math.round(options.anchorFrame))
      : startF;
  const spanFrames = Math.max(1, endF - startF);
  const framePts = camClip.frameTimestampsSec;
  const subOffset = options?.subFrameOffsetSec ?? 0;

  // Check if true per-frame PTS exists for all observations
  const getTruePts = (obs: CameraObservationStep): number | undefined => {
    if (obs.ptsSec !== undefined && Number.isFinite(obs.ptsSec)) return obs.ptsSec;
    if (framePts && obs.frame >= 0 && obs.frame < framePts.length && Number.isFinite(framePts[obs.frame])) {
      return framePts[obs.frame];
    }
    return undefined;
  };

  const hasTruePtsForAll =
    syncMode === 'exact-fps' && deduped.every((o) => getTruePts(o) !== undefined);
  const anchorObs = deduped.find((o) => o.frame === anchorF);
  const anchorObsPts = anchorObs ? getTruePts(anchorObs) : undefined;
  const anchorPts =
    hasTruePtsForAll
      ? framePts && anchorF >= 0 && anchorF < framePts.length && Number.isFinite(framePts[anchorF])
        ? framePts[anchorF]
        : anchorObsPts !== undefined
        ? anchorObsPts
        : getTruePts(deduped[0])! - (deduped[0].frame - anchorF) / fps
      : 0;

  let timestampSource: CadenceDiagnostic['timestampSource'] =
    syncMode === 'span-lock'
      ? 'span-lock'
      : hasTruePtsForAll
      ? options?.irigSyncActive
        ? 'irig-b'
        : 'container-pts'
      : 'nominal-fps';

  const metricCoords = deduped.map((o) => pixelToCameraMetric(o.px, o.py, camMetric));

  const usePiecewiseSpanLock =
    syncMode === 'span-lock' &&
    options?.minSpanTauSec !== undefined &&
    options?.maxSpanTauSec !== undefined;
  const aIn = Math.max(startF, Math.min(endF, anchorF));

  let eventTimes = deduped.map((o) => {
    if (syncMode === 'span-lock') {
      if (usePiecewiseSpanLock) {
        if (o.frame < aIn && aIn > startF) {
          const uPre = (aIn - o.frame) / (aIn - startF);
          return uPre * options!.minSpanTauSec!;
        }
        if (o.frame > aIn && endF > aIn) {
          const uPost = (o.frame - aIn) / (endF - aIn);
          return uPost * options!.maxSpanTauSec!;
        }
        return 0;
      }
      const u = (o.frame - startF) / spanFrames;
      return u * Math.max(1e-6, spanRefDurationSec);
    }
    if (hasTruePtsForAll) {
      return getTruePts(o)! - anchorPts + subOffset;
    }
    const rawTau = (o.frame - anchorF) / fps + subOffset;
    return Math.abs(rawTau) < 1e-12 ? 0 : rawTau;
  });

  // Detect cadence anomalies BEFORE optional recovery
  const rawCadence = detectIrregularCadence(
    cameraId,
    eventTimes,
    metricCoords,
    timestampSource,
    hasTruePtsForAll
  );

  // Revision #1: Only apply Local Step-Ratio Dropped-Frame Recovery when explicitly enabled AND
  // true PTS is NOT already present
  if (options?.useLocalCadenceRecovery && !hasTruePtsForAll && deduped.length >= 4) {
    const recovery = applyLocalCadenceRecoveryTimes(eventTimes, metricCoords);
    if (recovery.droppedFrameCount > 0) {
      eventTimes = recovery.recoveredTimes;
      timestampSource = 'local-cadence-recovery';
    }
  }

  const resolved = deduped.map((o, idx) => ({
    ...o,
    eventTimeSec: eventTimes[idx],
    metricX: metricCoords[idx].x,
    metricY: metricCoords[idx].y,
  }));

  const finalCadence: CadenceDiagnostic = {
    ...rawCadence,
    timestampSource,
    summary:
      timestampSource === 'local-cadence-recovery'
        ? `${cameraId.toUpperCase()}: Recovered ${rawCadence.droppedFrameCount} dropped-frame step(s) via local step-ratio`
        : rawCadence.summary,
  };

  return { resolved, cadence: finalCadence };
}

/**
 * Revision #3: Auto-Align Cam 2 Origin to Cam 1 along the shared axis at tau = 0.
 * Computes the pixel shift on `cam2Metric.originPx` needed so Cam 2's first overlap observation
 * matches Cam 1's shared-axis coordinate in meters (preserving Cam 2's scale & axis tilt).
 */
export function autoAlignCam2OriginToCam1AtTau0(
  cam1Metric: CameraMetricCalibration,
  cam2Metric: CameraMetricCalibration,
  cam1FirstPx: { px: number; py: number },
  cam2FirstPx: { px: number; py: number },
  method: TriangulationConfig['method'] = 'orthogonal-front-side'
): CameraMetricCalibration {
  const m1 = pixelToCameraMetric(cam1FirstPx.px, cam1FirstPx.py, cam1Metric);
  const m2 = pixelToCameraMetric(cam2FirstPx.px, cam2FirstPx.py, cam2Metric);

  // Desired Cam 2 metric point after shifting origin: shared axis equals Cam 1, orthogonal axis unchanged
  const targetM2 =
    method === 'orthogonal-front-top'
      ? { x: m1.x, y: m2.y } // Shared axis is X
      : { x: m2.x, y: m1.y }; // Shared axis is Y (front-side / default)

  // Solve for new originPx so pixelToCameraMetric(cam2FirstPx, newMetric) === targetM2:
  // cam2FirstPx - newOrigin (with y-flip) = R(+theta2) * (scale2 * targetM2)
  const scale2 = Math.max(1e-6, cam2Metric.pxPerMeter);
  const cos = Math.cos(cam2Metric.axisAngleRad || 0);
  const sin = Math.sin(cam2Metric.axisAngleRad || 0);
  const rotX = targetM2.x * scale2;
  const rotY = targetM2.y * scale2;
  const dx = rotX * cos - rotY * sin;
  const dy = rotX * sin + rotY * cos;

  const newOriginX = Number((cam2FirstPx.px - dx).toFixed(2));
  const newOriginY = Number((cam2FirstPx.py + dy).toFixed(2));

  return {
    ...cam2Metric,
    originPx: { x: newOriginX, y: newOriginY },
  };
}

/**
 * Computes the live Metric Scale Parity Diagnostic (Absolute RMS + Displacement-Relative RMS in mm).
 */
export function computeMetricScaleParity(
  overlapPairs: Array<{ q1: number; q2: number }>,
  cam1PxPerMeter: number,
  cam2PxPerMeter: number,
  sharedAxisLabel: 'Y' | 'X',
  fusionMode: SharedAxisFusionMode
): MetricScaleParityDiagnostic {
  const { w1, w2 } = computeSharedAxisWeights(cam1PxPerMeter, cam2PxPerMeter, fusionMode);
  const s1 = Math.max(1e-6, cam1PxPerMeter || 240);
  const s2 = Math.max(1e-6, cam2PxPerMeter || 240);
  const scaleRatio = Math.max(s1, s2) / Math.min(s1, s2);

  if (overlapPairs.length === 0) {
    return {
      cam1PxPerMeter: s1,
      cam2PxPerMeter: s2,
      scaleRatio,
      sharedAxisLabel,
      overlapSampleCount: 0,
      sharedAxisRmsMm: null,
      sharedAxisMaxDiffMm: null,
      displacementRmsMm: null,
      displacementMaxDiffMm: null,
      meanOriginOffsetM: null,
      originOffsetOnly: false,
      fusionMode,
      cam1Weight: w1,
      cam2Weight: w2,
      status: 'insufficient-data',
    };
  }

  let absSqSum = 0;
  let absMax = 0;
  let signedSum = 0;
  for (const p of overlapPairs) {
    const diff = p.q1 - p.q2;
    signedSum += diff;
    const ad = Math.abs(diff);
    absSqSum += diff * diff;
    if (ad > absMax) absMax = ad;
  }
  const sharedAxisRmsMm = Math.sqrt(absSqSum / overlapPairs.length) * 1000;
  const sharedAxisMaxDiffMm = absMax * 1000;
  const meanOriginOffsetM = signedSum / overlapPairs.length;

  // Revision #3: Displacement-relative RMS comparing dq_1(tau) vs dq_2(tau) anchored at first overlap sample
  const q10 = overlapPairs[0].q1;
  const q20 = overlapPairs[0].q2;
  let dispSqSum = 0;
  let dispMax = 0;
  for (const p of overlapPairs) {
    const dq1 = p.q1 - q10;
    const dq2 = p.q2 - q20;
    const diff = dq1 - dq2;
    const ad = Math.abs(diff);
    dispSqSum += diff * diff;
    if (ad > dispMax) dispMax = ad;
  }
  const displacementRmsMm = Math.sqrt(dispSqSum / overlapPairs.length) * 1000;
  const displacementMaxDiffMm = dispMax * 1000;

  const originOffsetOnly =
    overlapPairs.length >= 2 && displacementRmsMm <= 5.0 && sharedAxisRmsMm > 5.0;

  // Evaluate overall parity status
  const primaryRms = sharedAxisRmsMm;
  const status: MetricScaleParityDiagnostic['status'] =
    primaryRms <= 5.0 ? 'nominal' : primaryRms <= 20.0 ? 'caution' : 'mismatch';

  return {
    cam1PxPerMeter: s1,
    cam2PxPerMeter: s2,
    scaleRatio,
    sharedAxisLabel,
    overlapSampleCount: overlapPairs.length,
    sharedAxisRmsMm,
    sharedAxisMaxDiffMm,
    displacementRmsMm,
    displacementMaxDiffMm,
    meanOriginOffsetM,
    originOffsetOnly,
    fusionMode,
    cam1Weight: w1,
    cam2Weight: w2,
    status,
  };
}

export interface StereoFusionOptions {
  stepsCam1: CameraObservationStep[];
  stepsCam2: CameraObservationStep[];
  cam1Clip: ClipSettings;
  cam2Clip: ClipSettings;
  cam1Metric: CameraMetricCalibration;
  cam2Metric: CameraMetricCalibration;
  triangulation: TriangulationConfig;
  syncConfig?: StereoSyncConfig;
  massKg?: number;
  profile?: MetrologyStandardsProfile;
}

export interface StereoFusionResult {
  steps: PointStep[];
  cadenceCam1: CadenceDiagnostic;
  cadenceCam2: CadenceDiagnostic;
  metricParity: MetricScaleParityDiagnostic;
  overlapWindowSec: { start: number; end: number } | null;
  calibrationWarning?: string;
  rejectedStepCount?: number;
  rejectionCounts?: Partial<Record<DltRejectionCode, number>>;
}

/**
 * Evaluates a single camera stream at target event time `tau` using the selected temporal method
 * (`pchip` default, `linear`, `cubic-spline`, `nearest`) with strict zero-extrapolation domain guard.
 */
function evaluateCameraStreamAtTau(
  samples: Array<{
    time: number;
    px: number;
    py: number;
    frame: number;
    metricX: number;
    metricY: number;
  }>,
  tau: number,
  method: TemporalInterpMethod
): CameraPchipPointResult | null {
  if (samples.length === 0) return null;
  const eps = 1e-9;

  // Exact match check
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i].time - tau) <= eps) {
      return {
        px: samples[i].px,
        py: samples[i].py,
        metricX: samples[i].metricX,
        metricY: samples[i].metricY,
        isExact: true,
        timeDelta: 0,
        closestFrame: samples[i].frame,
      };
    }
  }

  // Strict domain boundary: never extrapolate outside [t_min, t_max]
  if (samples.length < 2 || tau < samples[0].time - eps || tau > samples[samples.length - 1].time + eps) {
    return null;
  }

  if (method === 'pchip' || method === 'cubic-spline') {
    // Non-uniform Fritsch-Carlson PCHIP is always used for monotone smooth interpolation
    return interpolateCameraPchip(samples, tau);
  }

  // Find bracketing segment [idx, idx+1]
  let idx = 0;
  for (let i = 0; i < samples.length - 1; i++) {
    if (tau >= samples[i].time && tau <= samples[i + 1].time) {
      idx = i;
      break;
    }
  }
  const p0 = samples[idx];
  const p1 = samples[idx + 1];
  const h = Math.max(1e-12, p1.time - p0.time);
  const s = (tau - p0.time) / h;
  const closest = s < 0.5 ? p0 : p1;
  const timeDelta = Math.min(Math.abs(tau - p0.time), Math.abs(tau - p1.time));

  if (method === 'nearest') {
    return {
      px: closest.px,
      py: closest.py,
      metricX: closest.metricX,
      metricY: closest.metricY,
      isExact: false,
      timeDelta,
      closestFrame: closest.frame,
    };
  }

  // Linear
  return {
    px: p0.px + s * (p1.px - p0.px),
    py: p0.py + s * (p1.py - p0.py),
    metricX: p0.metricX + s * (p1.metricX - p0.metricX),
    metricY: p0.metricY + s * (p1.metricY - p0.metricY),
    isExact: false,
    timeDelta,
    closestFrame: closest.frame,
  };
}

/**
 * Unified Event-Time Stereo Stream Fusion Engine (`fuseStereoCameraStreams`):
 *
 * - Keeps raw 2D observations strictly separated (`stepsCam1` keyed by f1, `stepsCam2` keyed by f2).
 * - Anchors tau = 0 simultaneously at `cam1Clip.startFrame` and `cam2Clip.startFrame`.
 * - Normalizes each camera independently to meters via `pixelToCameraMetric(u_i, cam{i}Metric)`.
 * - Builds the unified strictly monotonic event-time grid across the valid overlap domain (or single-camera
 *   domain when only one camera has observations yet), preserving exact knots and evaluating the
 *   asynchronous partner camera via Non-Uniform Fritsch-Carlson PCHIP without ever extrapolating.
 * - Fuses orthogonal stereo views in metric space using Precision-Weighted (default) or Equal Mean (50/50),
 *   or DLT triangulation for convergent/empirical stereo, and computes 3D kinematics strictly vs event time tau.
 */
export function fuseStereoCameraStreams(options: StereoFusionOptions): StereoFusionResult {
  const {
    stepsCam1,
    stepsCam2,
    cam1Clip,
    cam2Clip,
    cam1Metric,
    cam2Metric,
    triangulation,
    syncConfig,
    massKg = 0.1,
    profile,
  } = options;

  const syncMode: StereoSyncMode = syncConfig?.syncMode || 'exact-fps';
  const fusionMode: SharedAxisFusionMode =
    triangulation.sharedAxisFusionMode || 'precision-weighted';
  const interpMethod: TemporalInterpMethod = triangulation.temporalInterpolation || 'pchip';

  const fps1 = Math.max(0.001, cam1Clip.fps || triangulation.fpsCam1 || 30);
  const fps2 = Math.max(0.001, cam2Clip.fps || triangulation.fpsCam2 || 30);
  const effectiveAnchors = resolveEffectiveAnchorPair(cam1Clip, cam2Clip, syncConfig);
  const spanInfo = computeEventTimeSpanInfo(
    cam1Clip,
    cam2Clip,
    syncMode,
    effectiveAnchors,
    syncConfig?.subFrameResidualSec ?? 0
  );
  const spanRefDurationSec =
    spanInfo.masterDurationSec > 1e-9
      ? spanInfo.masterDurationSec
      : Math.max(1, (cam1Clip.endFrame ?? 0) - (cam1Clip.startFrame ?? 0)) / fps1;

  const cam1Resolved = resolveCameraObservationTimes(
    'cam1',
    stepsCam1,
    cam1Clip,
    cam1Metric,
    syncMode,
    spanRefDurationSec,
    {
      useLocalCadenceRecovery: syncConfig?.useLocalCadenceRecovery,
      irigSyncActive: syncConfig?.irigSyncActive,
      subFrameOffsetSec: 0,
      anchorFrame: effectiveAnchors.anchorFrameCam1,
      minSpanTauSec: spanInfo.minTauSec,
      maxSpanTauSec: spanInfo.maxTauSec,
    }
  );

  const cam2Resolved = resolveCameraObservationTimes(
    'cam2',
    stepsCam2,
    cam2Clip,
    cam2Metric,
    syncMode,
    spanRefDurationSec,
    {
      useLocalCadenceRecovery: syncConfig?.useLocalCadenceRecovery,
      irigSyncActive: syncConfig?.irigSyncActive,
      subFrameOffsetSec: syncConfig?.subFrameResidualSec ?? 0,
      anchorFrame: effectiveAnchors.anchorFrameCam2,
      minSpanTauSec: spanInfo.minTauSec,
      maxSpanTauSec: spanInfo.maxTauSec,
    }
  );

  const s1List = cam1Resolved.resolved.map((o) => ({
    time: o.eventTimeSec,
    px: o.px,
    py: o.py,
    frame: o.frame,
    metricX: o.metricX,
    metricY: o.metricY,
  }));
  const s2List = cam2Resolved.resolved.map((o) => ({
    time: o.eventTimeSec,
    px: o.px,
    py: o.py,
    frame: o.frame,
    metricX: o.metricX,
    metricY: o.metricY,
  }));

  const sharedAxisLabel: 'Y' | 'X' =
    triangulation.method === 'orthogonal-front-top' ? 'X' : 'Y';
  const { w1, w2 } = computeSharedAxisWeights(
    cam1Metric.pxPerMeter,
    cam2Metric.pxPerMeter,
    fusionMode
  );

  // Determine valid overlap window when both cameras have >= 1 sample
  let overlapWindowSec: { start: number; end: number } | null = null;
  if (s1List.length > 0 && s2List.length > 0) {
    const start = Math.max(s1List[0].time, s2List[0].time);
    const end = Math.min(s1List[s1List.length - 1].time, s2List[s2List.length - 1].time);
    if (end >= start - 1e-9) {
      overlapWindowSec = { start, end: Math.max(start, end) };
    }
  }

  // Construct unified, deduplicated, strictly sorted event-time knot grid
  const rawTauSet: number[] = [];
  for (const s of s1List) rawTauSet.push(s.time);
  for (const s of s2List) rawTauSet.push(s.time);
  rawTauSet.sort((a, b) => a - b);

  const tauGrid: number[] = [];
  for (const t of rawTauSet) {
    if (tauGrid.length === 0 || t - tauGrid[tauGrid.length - 1] > 1e-7) {
      tauGrid.push(t);
    }
  }

  // Resolve DLT matrices strictly for convergent / empirical DLT modes (NEVER fabricate mock DLT)
  const useMetricOrthogonal =
    triangulation.calibrationMode !== 'empirical_measured' &&
    (triangulation.method === 'orthogonal-front-side' ||
      triangulation.method === 'orthogonal-front-top');

  const dltResolution = !useMetricOrthogonal
    ? resolveCalibratedDLTMatrices({
        method: triangulation.method,
        calibrationMode: triangulation.calibrationMode,
        dltCam1: triangulation.dltCam1,
        dltCam2: triangulation.dltCam2,
      })
    : null;
  const activeDlt1 = dltResolution?.valid ? dltResolution.dltCam1 : null;
  const activeDlt2 = dltResolution?.valid ? dltResolution.dltCam2 : null;
  let calibrationWarning: string | undefined =
    !useMetricOrthogonal && dltResolution && !dltResolution.valid
      ? dltResolution.error
      : undefined;
  let rejectedStepCount = 0;
  const rejectionCounts: Partial<Record<DltRejectionCode, number>> = {};

  const calCentroid =
    triangulation.empiricalCam1?.normalization?.centroid3D ??
    triangulation.empiricalCam2?.normalization?.centroid3D;
  const dltOptions = {
    ...(profile ? { profile } : {}),
    ...(calCentroid
      ? { referencePoint3D: [calCentroid.x, calCentroid.y, calCentroid.z] as [number, number, number] }
      : {}),
  };

  const overlapParityPairs: Array<{ q1: number; q2: number }> = [];
  const fusedRawSteps: PointStep[] = [];
  const startTimeOffset = cam1Clip.startTime || 0;

  for (let knotIdx = 0; knotIdx < tauGrid.length; knotIdx++) {
    const tau = tauGrid[knotIdx];
    const e1 = evaluateCameraStreamAtTau(s1List, tau, interpMethod);
    const e2 = evaluateCameraStreamAtTau(s2List, tau, interpMethod);

    if (!e1 && !e2) continue;

    // Derive exact representative integer frames for synchronized seek-on-click
    // using the active sync mode ('exact-fps' or 'span-lock') and explicit anchor pair
    const mappedFrames = mapEventTimeToCameraFrames(
      tau,
      cam1Clip,
      cam2Clip,
      syncMode,
      syncConfig?.subFrameResidualSec ?? 0,
      effectiveAnchors
    );
    const srcCam1Frame = e1?.isExact ? e1.closestFrame! : mappedFrames.frameCam1;
    const srcCam2Frame = e2?.isExact ? e2.closestFrame! : mappedFrames.frameCam2;
    const isMonocularOnly = !(e1 && e2);
    const monocularCamera: 'cam1' | 'cam2' | undefined = isMonocularOnly
      ? e1
        ? 'cam1'
        : 'cam2'
      : undefined;
    const stepKey = `stereo-${knotIdx}-t${tau.toFixed(6)}-c1f${srcCam1Frame}-c2f${srcCam2Frame}`;

    let worldX = 0;
    let worldY = 0;
    let worldZ: number | undefined = undefined;
    let residualPx: number | null = null;
    let stepRejected = false;
    let stepRejectionCode: DltRejectionCode | undefined = undefined;
    let stepRejectionReason: string | undefined = undefined;

    if (e1 && e2) {
      const m1x = e1.metricX ?? pixelToCameraMetric(e1.px, e1.py, cam1Metric).x;
      const m1y = e1.metricY ?? pixelToCameraMetric(e1.px, e1.py, cam1Metric).y;
      const m2x = e2.metricX ?? pixelToCameraMetric(e2.px, e2.py, cam2Metric).x;
      const m2y = e2.metricY ?? pixelToCameraMetric(e2.px, e2.py, cam2Metric).y;

      if (sharedAxisLabel === 'X') {
        overlapParityPairs.push({ q1: m1x, q2: m2x });
      } else {
        overlapParityPairs.push({ q1: m1y, q2: m2y });
      }

      if (useMetricOrthogonal) {
        if (triangulation.method === 'orthogonal-front-top') {
          worldX = w1 * m1x + w2 * m2x;
          worldY = m1y;
          worldZ = -m2y;
          const diffM = Math.abs(m1x - m2x);
          residualPx = 0.5 * diffM * (cam1Metric.pxPerMeter + cam2Metric.pxPerMeter) * 0.5;
        } else {
          // orthogonal-front-side: Cam 1 -> (X, Y), Cam 2 -> (Z, Y)
          worldX = m1x;
          worldY = w1 * m1y + w2 * m2y;
          worldZ = m2x;
          const diffM = Math.abs(m1y - m2y);
          residualPx = 0.5 * diffM * (cam1Metric.pxPerMeter + cam2Metric.pxPerMeter) * 0.5;
        }
      } else if (activeDlt1 && activeDlt2) {
        const tri = triangulateDLT(e1.px, e1.py, activeDlt1, e2.px, e2.py, activeDlt2, dltOptions);
        if (tri) {
          worldX = tri.x;
          worldY = tri.y;
          worldZ = tri.z;
          residualPx = tri.residual;
        } else {
          // Fix C8: Never silently fall back to orthogonal coordinates when DLT triangulation is degenerate
          stepRejected = true;
          worldX = NaN;
          worldY = NaN;
          worldZ = NaN;
          residualPx = null;
          const diag = triangulateDLTRobust(e1.px, e1.py, activeDlt1, e2.px, e2.py, activeDlt2, dltOptions);
          stepRejectionCode = diag.rejectionCode ?? 'ILL_CONDITIONED';
          stepRejectionReason =
            diag.rejectionReason ??
            diag.statusMessage ??
            'Degenerate DLT triangulation (rays < 2°, opposing cameras, ill-conditioned, or excessive residual).';
          rejectionCounts[stepRejectionCode] = (rejectionCounts[stepRejectionCode] || 0) + 1;
          rejectedStepCount++;
          if (!calibrationWarning) {
            calibrationWarning = stepRejectionReason;
          }
        }
      } else {
        // Fix C8: Uncalibrated empirical / convergent DLT mode — reject instead of fabricating 3D coordinates
        stepRejected = true;
        stepRejectionCode = 'UNCALIBRATED_DLT';
        stepRejectionReason =
          dltResolution?.error ??
          'UNCALIBRATED_DLT — Empirical 11-parameter DLT matrices for both cameras are required.';
        rejectionCounts.UNCALIBRATED_DLT = (rejectionCounts.UNCALIBRATED_DLT || 0) + 1;
        rejectedStepCount++;
        worldX = NaN;
        worldY = NaN;
        worldZ = NaN;
        residualPx = null;
      }
    } else if (e1) {
      const m1x = e1.metricX ?? pixelToCameraMetric(e1.px, e1.py, cam1Metric).x;
      const m1y = e1.metricY ?? pixelToCameraMetric(e1.px, e1.py, cam1Metric).y;
      worldX = m1x;
      worldY = m1y;
      worldZ = undefined;
    } else if (e2) {
      const m2x = e2.metricX ?? pixelToCameraMetric(e2.px, e2.py, cam2Metric).x;
      const m2y = e2.metricY ?? pixelToCameraMetric(e2.px, e2.py, cam2Metric).y;
      if (triangulation.method === 'orthogonal-front-top') {
        worldX = m2x;
        worldY = 0;
        worldZ = -m2y;
      } else {
        worldX = 0;
        worldY = m2y;
        worldZ = m2x;
      }
    }

    const isInterp1 = Boolean(e1 && !e1.isExact);
    const isInterp2 = Boolean(e2 && !e2.isExact);
    const isInterpAny = isInterp1 || isInterp2;
    const temporalDelta = Math.max(e1?.timeDelta ?? 0, e2?.timeDelta ?? 0);

    fusedRawSteps.push({
      stepKey,
      frame: srcCam1Frame,
      time: Number((tau + startTimeOffset).toFixed(7)),
      eventTimeSec: Number(tau.toFixed(7)),
      px: e1 ? Number(e1.px.toFixed(3)) : Number((e2?.px ?? 0).toFixed(3)),
      py: e1 ? Number(e1.py.toFixed(3)) : Number((e2?.py ?? 0).toFixed(3)),
      cam1: e1 ? { px: Number(e1.px.toFixed(3)), py: Number(e1.py.toFixed(3)) } : null,
      cam2: e2 ? { px: Number(e2.px.toFixed(3)), py: Number(e2.py.toFixed(3)) } : null,
      cam1Px: e1 ? Number(e1.px.toFixed(3)) : undefined,
      cam1Py: e1 ? Number(e1.py.toFixed(3)) : undefined,
      cam2Px: e2 ? Number(e2.px.toFixed(3)) : undefined,
      cam2Py: e2 ? Number(e2.py.toFixed(3)) : undefined,
      cam1Metric:
        e1 && e1.metricX !== undefined && e1.metricY !== undefined
          ? { x: e1.metricX, y: e1.metricY }
          : null,
      cam2Metric:
        e2 && e2.metricX !== undefined && e2.metricY !== undefined
          ? { x: e2.metricX, y: e2.metricY }
          : null,
      cam1Time: tau,
      cam2Time: tau,
      cam2Frame: srcCam2Frame,
      sourceCam1Frame: e1 || mappedFrames.inClipWindowCam1 ? srcCam1Frame : undefined,
      sourceCam2Frame: e2 || mappedFrames.inClipWindowCam2 ? srcCam2Frame : undefined,
      isInterpolatedCam1: isInterp1,
      isInterpolatedCam2: isInterp2,
      isInterpolated: isInterpAny,
      isMonocularOnly,
      monocularCamera,
      rejected: stepRejected || undefined,
      ...(stepRejected && stepRejectionCode ? { rejectionCode: stepRejectionCode } : {}),
      ...(stepRejected && stepRejectionReason ? { rejectionReason: stepRejectionReason } : {}),
      temporalDeltaSeconds: temporalDelta,
      x: worldX,
      y: worldY,
      z: worldZ,
      residual: residualPx ?? undefined,
      triangulationResidual: residualPx,
    });
  }

  const metricParity = computeMetricScaleParity(
    overlapParityPairs,
    cam1Metric.pxPerMeter,
    cam2Metric.pxPerMeter,
    sharedAxisLabel,
    fusionMode
  );

  // Compute 3D kinematics only across valid (non-rejected) steps, preserving rejected gap markers
  const validStepsForKin = fusedRawSteps.filter((s) => !s.rejected && Number.isFinite(s.x) && Number.isFinite(s.y));
  const validWithKin = compute3DKinematics(validStepsForKin, massKg);
  const kinByKey = new Map<string, PointStep>();
  for (const s of validWithKin) {
    if (s.stepKey) kinByKey.set(s.stepKey, s);
  }
  const stepsWithKinematics = fusedRawSteps.map((s) =>
    !s.rejected && s.stepKey && kinByKey.has(s.stepKey) ? kinByKey.get(s.stepKey)! : s
  );

  return {
    steps: stepsWithKinematics,
    cadenceCam1: cam1Resolved.cadence,
    cadenceCam2: cam2Resolved.cadence,
    metricParity,
    overlapWindowSec,
    ...(calibrationWarning ? { calibrationWarning } : {}),
    ...(rejectedStepCount > 0 ? { rejectedStepCount, rejectionCounts } : {}),
  };
}
