/**
 * @module tracking/kinematicAudit
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard Zero-Phase Local 2nd-Order Polynomial Kinematic Consistency Audit
 * @req REQ-GEO-001, REQ-MET-001
 * @determinism 100% Deterministic (Exact 3x3 Normal Equations; Zero Non-Deterministic RNG)
 *
 * Post-run quality & kinematic consistency verification:
 * - Compares each tracked point against a leave-one-out local 2nd-order polynomial fit
 *   u(f) = a0 + a1*df + a2*df^2, v(f) = b0 + b1*df + b2*df^2 of its high-confidence neighbors.
 * - Flags isolated 1-frame ruler snags or occlusion glitches without modifying raw measurements.
 * - Produces a prioritized `worstFrames` audit list sorted by highest FB-error / lowest PSR /
 *   highest kinematic residual to drive 1-click "Inspect Worst Frames" & "Re-track Segment".
 */

import type { TrackingDiagnostics, TrackingQualityStatus } from '../types';
import { computeSmallMedianInPlace } from './imagePrimitives';
import { KINEMATIC_AUDIT_CONSTANTS } from './trackerConstants';

export interface AuditableTrackedPoint {
  frame: number;
  u: number;
  v: number;
  znccScore: number;
  valid?: boolean;
  tracking?: TrackingDiagnostics;
}

export interface WorstFrameAuditItem {
  frame: number;
  status: TrackingQualityStatus;
  fbErrorPx: number;
  psr: number;
  zncc: number;
  kinematicResidualPx: number;
  isKinematicOutlier: boolean;
  severityScore: number;
  reason: string;
}

export interface KinematicAuditSummary {
  outlierFrames: number[];
  worstFrames: WorstFrameAuditItem[];
  meanResidualPx: number;
  maxResidualPx: number;
  meanFbErrorPx: number;
  meanPsr: number;
}

/**
 * Solves a 3x3 symmetric positive-definite linear system A * x = b via Gaussian elimination with pivoting.
 */
function solve3x3(
  a00: number,
  a01: number,
  a02: number,
  a11: number,
  a12: number,
  a22: number,
  b0: number,
  b1: number,
  b2: number
): [number, number, number] | null {
  const m = [
    [a00, a01, a02, b0],
    [a01, a11, a12, b1],
    [a02, a12, a22, b2],
  ];

  for (let col = 0; col < 3; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(m[col][col]);
    for (let r = col + 1; r < 3; r++) {
      const v = Math.abs(m[r][col]);
      if (v > pivotAbs) {
        pivotAbs = v;
        pivotRow = r;
      }
    }
    if (pivotAbs < 1e-10) return null;
    if (pivotRow !== col) {
      const tmp = m[col];
      m[col] = m[pivotRow];
      m[pivotRow] = tmp;
    }
    const diag = m[col][col];
    for (let r = col + 1; r < 3; r++) {
      const factor = m[r][col] / diag;
      for (let c = col; c < 4; c++) {
        m[r][c] -= factor * m[col][c];
      }
    }
  }

  const x2 = m[2][3] / m[2][2];
  const x1 = (m[1][3] - m[1][2] * x2) / m[1][1];
  const x0 = (m[0][3] - m[0][1] * x1 - m[0][2] * x2) / m[0][0];
  if (!Number.isFinite(x0) || !Number.isFinite(x1) || !Number.isFinite(x2)) return null;
  return [x0, x1, x2];
}

/**
 * Runs a non-destructive Zero-Phase Kinematic Consistency Audit across tracked points.
 * Returns annotated copies of the points (with `kinematicResidualPx` & `isKinematicOutlier`
 * populated in `tracking`) plus a sorted `worstFrames` list for operator inspection.
 */
export function auditTrackedTrajectoryKinematics<T extends AuditableTrackedPoint>(
  points: readonly T[]
): { points: T[]; summary: KinematicAuditSummary } {
  const n = points.length;
  if (n === 0) {
    return {
      points: [],
      summary: {
        outlierFrames: [],
        worstFrames: [],
        meanResidualPx: 0,
        maxResidualPx: 0,
        meanFbErrorPx: 0,
        meanPsr: 0,
      },
    };
  }

  const halfWin = KINEMATIC_AUDIT_CONSTANTS.NEIGHBOR_HALF_WINDOW;
  const residuals = new Float32Array(n);
  const hasResidual = new Uint8Array(n);

  // Compute leave-one-out local 2nd-order polynomial fit at every point
  for (let i = 0; i < n; i++) {
    const pt = points[i];
    if (pt.valid === false) continue;

    // Gather up to +/- (halfWin + 1) valid high-confidence neighbors (excluding self)
    const neighbors: Array<{ df: number; u: number; v: number; w: number }> = [];
    for (let j = Math.max(0, i - halfWin - 1); j <= Math.min(n - 1, i + halfWin + 1); j++) {
      if (j === i) continue;
      const nb = points[j];
      if (nb.valid === false) continue;
      const st = nb.tracking?.status;
      if (st === 'occluded' || st === 'failed') continue;
      const w = st === 'low_conf' ? 0.45 : 1.0;
      neighbors.push({ df: nb.frame - pt.frame, u: nb.u, v: nb.v, w });
    }

    if (neighbors.length < KINEMATIC_AUDIT_CONSTANTS.MIN_FIT_NEIGHBORS) continue;

    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    let s4 = 0;
    let bu0 = 0;
    let bu1 = 0;
    let bu2 = 0;
    let bv0 = 0;
    let bv1 = 0;
    let bv2 = 0;

    for (const nb of neighbors) {
      const d = nb.df;
      const d2 = d * d;
      const w = nb.w;
      s0 += w;
      s1 += w * d;
      s2 += w * d2;
      s3 += w * d2 * d;
      s4 += w * d2 * d2;
      bu0 += w * nb.u;
      bu1 += w * d * nb.u;
      bu2 += w * d2 * nb.u;
      bv0 += w * nb.v;
      bv1 += w * d * nb.v;
      bv2 += w * d2 * nb.v;
    }

    const solU = solve3x3(s0, s1, s2, s2, s3, s4, bu0, bu1, bu2);
    const solV = solve3x3(s0, s1, s2, s2, s3, s4, bv0, bv1, bv2);
    if (!solU || !solV) continue;

    // Fitted value at df = 0 is simply the constant term a0, b0!
    const predU = solU[0];
    const predV = solV[0];
    residuals[i] = Math.hypot(pt.u - predU, pt.v - predV);
    hasResidual[i] = 1;
  }

  // Estimate robust global residual scale via median
  const validResList = new Float32Array(n);
  let validResCount = 0;
  let resSum = 0;
  let maxRes = 0;
  for (let i = 0; i < n; i++) {
    if (hasResidual[i]) {
      const r = residuals[i];
      validResList[validResCount++] = r;
      resSum += r;
      if (r > maxRes) maxRes = r;
    }
  }
  const medianRes = validResCount > 0 ? computeSmallMedianInPlace(validResList, validResCount) : 0;
  const outlierThreshold = Math.max(
    KINEMATIC_AUDIT_CONSTANTS.MIN_OUTLIER_RESIDUAL_PX,
    medianRes * KINEMATIC_AUDIT_CONSTANTS.OUTLIER_MAD_MULTIPLIER
  );

  const outlierFrames: number[] = [];
  const worstFrames: WorstFrameAuditItem[] = [];
  let fbSum = 0;
  let fbCount = 0;
  let psrSum = 0;
  let psrCount = 0;

  const annotated: T[] = points.map((pt, i) => {
    const resPx = hasResidual[i] ? Number(residuals[i].toFixed(4)) : 0;
    const isOutlier = hasResidual[i] === 1 && residuals[i] > outlierThreshold;
    if (isOutlier) outlierFrames.push(pt.frame);

    const fb = pt.tracking?.fbErrorPx;
    if (typeof fb === 'number' && Number.isFinite(fb)) {
      fbSum += fb;
      fbCount += 1;
    }
    const psr = pt.tracking?.psr;
    if (typeof psr === 'number' && Number.isFinite(psr)) {
      psrSum += psr;
      psrCount += 1;
    }

    const st: TrackingQualityStatus = pt.tracking?.status ?? (pt.valid === false ? 'occluded' : 'ok');
    const fbVal = typeof fb === 'number' && Number.isFinite(fb) ? fb : 0;
    const psrVal = typeof psr === 'number' && Number.isFinite(psr) ? psr : 10;

    // Composite severity score prioritizing occluded frames, high FB-error, low PSR, and kinematic spikes
    const statusPenalty = st === 'occluded' || st === 'failed' ? 50 : st === 'low_conf' ? 15 : 0;
    const severity =
      statusPenalty +
      fbVal * 12 +
      Math.max(0, 6 - psrVal) * 3.5 +
      resPx * 4 +
      (isOutlier ? 20 : 0);

    const reasons: string[] = [];
    if (st === 'occluded' || st === 'failed') reasons.push('Occluded/Lost');
    if (fbVal > 0.5) reasons.push(`FB=${fbVal.toFixed(2)}px`);
    if (psrVal < 3.5) reasons.push(`PSR=${psrVal.toFixed(1)}`);
    if (isOutlier) reasons.push(`Spike=${resPx.toFixed(2)}px`);
    if (reasons.length === 0 && st === 'low_conf') reasons.push(`ZNCC=${pt.znccScore.toFixed(2)}`);

    worstFrames.push({
      frame: pt.frame,
      status: st,
      fbErrorPx: fbVal,
      psr: psrVal,
      zncc: pt.znccScore,
      kinematicResidualPx: resPx,
      isKinematicOutlier: isOutlier,
      severityScore: Number(severity.toFixed(3)),
      reason: reasons.length > 0 ? reasons.join(' · ') : 'Locked',
    });

    if (!pt.tracking) return pt;
    return {
      ...pt,
      tracking: {
        ...pt.tracking,
        kinematicResidualPx: resPx,
        isKinematicOutlier: isOutlier,
      },
    };
  });

  worstFrames.sort((a, b) => b.severityScore - a.severityScore);

  return {
    points: annotated,
    summary: {
      outlierFrames,
      worstFrames,
      meanResidualPx: validResCount > 0 ? Number((resSum / validResCount).toFixed(4)) : 0,
      maxResidualPx: Number(maxRes.toFixed(4)),
      meanFbErrorPx: fbCount > 0 ? Number((fbSum / fbCount).toFixed(4)) : 0,
      meanPsr: psrCount > 0 ? Number((psrSum / psrCount).toFixed(2)) : 0,
    },
  };
}
