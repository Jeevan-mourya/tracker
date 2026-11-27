/**
 * @module triangulation
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard NABL-141 Issue 04; Hartley-Normalized DLT & Householder QR 4x3 Triangulation
 * @req REQ-GEO-002, REQ-GEO-005, REQ-SEC-003
 * @determinism 100% Deterministic (Handedness-Invariant Ray Orientation; Finite SI Guards; Zero Math.random())
 * @units Length: m | Time: s | Velocity: m/s | Accel: m/s^2 | Image: px | Angle: deg
 */
import {
  DLT11,
  DltRejectionCode,
  DltRejectionDetail,
  PointStep,
  TriangulationConfig,
  TriangulationMethod,
  TemporalInterpMethod,
  RobustTriangulationResult,
  TriangulationStatus,
} from '../types';
import {
  MetrologyStandardsProfile,
  NABL141_DEFAULT_PROFILE,
} from '../config/metrologyStandardsProfile';
import { interpolateCameraPchip } from './stereoTemporalFusion';
import { resolveSoundSpeedMps } from './metrologicalTraceability';

/**
 * Solve a 3x3 linear system M * x = b via Cramer's rule / Gaussian elimination
 */
export function solve3x3(M: number[][], b: number[]): [number, number, number] | null {
  for (let r = 0; r < 3; r++) {
    if (!M[r] || M[r].length < 3 || !Number.isFinite(b[r])) {
      return null;
    }
    for (let c = 0; c < 3; c++) {
      if (!Number.isFinite(M[r][c])) {
        return null;
      }
    }
  }

  const det =
    M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) -
    M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) +
    M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);

  if (Math.abs(det) < 1e-12 || !Number.isFinite(det)) {
    return null; // Singular or degenerate matrix
  }

  const invDet = 1.0 / det;

  // Compute adjugate * b
  const c00 = M[1][1] * M[2][2] - M[1][2] * M[2][1];
  const c01 = -(M[1][0] * M[2][2] - M[1][2] * M[2][0]);
  const c02 = M[1][0] * M[2][1] - M[1][1] * M[2][0];

  const c10 = -(M[0][1] * M[2][2] - M[0][2] * M[2][1]);
  const c11 = M[0][0] * M[2][2] - M[0][2] * M[2][0];
  const c12 = -(M[0][0] * M[2][1] - M[0][1] * M[2][0]);

  const c20 = M[0][1] * M[1][2] - M[0][2] * M[1][1];
  const c21 = -(M[0][0] * M[1][2] - M[0][2] * M[1][0]);
  const c22 = M[0][0] * M[1][1] - M[0][1] * M[1][0];

  const x = invDet * (c00 * b[0] + c10 * b[1] + c20 * b[2]);
  const y = invDet * (c01 * b[0] + c11 * b[1] + c21 * b[2]);
  const z = invDet * (c02 * b[0] + c12 * b[1] + c22 * b[2]);

  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return null;
  }

  return [x, y, z];
}

/**
 * Robust QR Decomposition with Householder reflections for overdetermined m x n system (4x3)
 * Solves A * X = B minimizing ||A*X - B||_2 without squaring condition number (avoids A^T * A).
 */
export function solveLeastSquaresQR4x3(
  A: number[][],
  B: number[]
): { solution: [number, number, number] | null; conditionEstimate: number } {
  // Defensive checks on matrix inputs
  for (let r = 0; r < 4; r++) {
    if (!A[r] || A[r].length < 3 || !Number.isFinite(B[r])) {
      return { solution: null, conditionEstimate: Infinity };
    }
    for (let c = 0; c < 3; c++) {
      if (!Number.isFinite(A[r][c])) {
        return { solution: null, conditionEstimate: Infinity };
      }
    }
  }

  // Work copies: R = A (4x3), QtB = B (4x1)
  const R: number[][] = A.map((row) => [...row]);
  const QtB: number[] = [...B];

  // Householder reflections across 3 columns
  for (let k = 0; k < 3; k++) {
    // Column vector norm from row k to 3
    let normSq = 0;
    for (let i = k; i < 4; i++) {
      normSq += R[i][k] * R[i][k];
    }
    const norm = Math.sqrt(normSq);

    if (norm < 1e-12) {
      // Column is effectively zero -> rank deficient
      return { solution: null, conditionEstimate: Infinity };
    }

    const alpha = R[k][k] >= 0 ? -norm : norm;
    const v0 = R[k][k] - alpha;

    // Vector v
    const v: number[] = new Array(4).fill(0);
    v[k] = v0;
    let vNormSq = v0 * v0;
    for (let i = k + 1; i < 4; i++) {
      v[i] = R[i][k];
      vNormSq += R[i][k] * R[i][k];
    }

    if (vNormSq < 1e-15) continue;

    // Apply Householder reflection H = I - 2*(v*v^T)/(v^T*v) to columns of R (from k to 2)
    for (let j = k; j < 3; j++) {
      let dot = 0;
      for (let i = k; i < 4; i++) {
        dot += v[i] * R[i][j];
      }
      const tau = (2 * dot) / vNormSq;
      for (let i = k; i < 4; i++) {
        R[i][j] -= tau * v[i];
      }
    }

    // Apply reflection to QtB
    let dotB = 0;
    for (let i = k; i < 4; i++) {
      dotB += v[i] * QtB[i];
    }
    const tauB = (2 * dotB) / vNormSq;
    for (let i = k; i < 4; i++) {
      QtB[i] -= tauB * v[i];
    }
  }

  // Condition estimate from diagonal of R (|r_max| / |r_min|)
  const d0 = Math.abs(R[0][0]);
  const d1 = Math.abs(R[1][1]);
  const d2 = Math.abs(R[2][2]);
  const minDiag = Math.min(d0, d1, d2);
  const maxDiag = Math.max(d0, d1, d2);

  if (minDiag < 1e-10) {
    return { solution: null, conditionEstimate: Infinity };
  }

  const conditionEstimate = maxDiag / minDiag;

  // Back-substitution for upper triangular 3x3 system in R
  const z = QtB[2] / R[2][2];
  const y = (QtB[1] - R[1][2] * z) / R[1][1];
  const x = (QtB[0] - R[0][1] * y - R[0][2] * z) / R[0][0];

  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return { solution: null, conditionEstimate };
  }

  return { solution: [x, y, z], conditionEstimate };
}

/**
 * Solve a least-squares overdetermined linear system A (4x3) * X (3x1) = B (4x1)
 * Uses numerically stable QR decomposition, falling back to Cramer normal equations if needed.
 */
export function solveLeastSquares4x3(A: number[][], B: number[]): [number, number, number] | null {
  const qr = solveLeastSquaresQR4x3(A, B);
  if (qr.solution && qr.conditionEstimate < 1e10) {
    return qr.solution;
  }

  // Fallback to normal equations
  const AtA: number[][] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        sum += A[k][i] * A[k][j];
      }
      AtA[i][j] = sum;
    }
  }

  const AtB: number[] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      sum += A[k][i] * B[k];
    }
    AtB[i] = sum;
  }

  return solve3x3(AtA, AtB);
}

/**
 * Compute the 3D optical center of a camera in world coordinates from its 11 DLT parameters.
 * At the camera center C = [X, Y, Z]^T, projection denominators and numerators vanish:
 * [L1 L2 L3; L5 L6 L7; L9 L10 L11] * C = -[L4; L8; 1]
 */
export function getCameraCenterFromDLT(dlt: DLT11): [number, number, number] | null {
  const M: number[][] = [
    [dlt[0], dlt[1], dlt[2]],
    [dlt[4], dlt[5], dlt[6]],
    [dlt[8], dlt[9], dlt[10]],
  ];
  const rhs: number[] = [-dlt[3], -dlt[7], -1.0];
  return solve3x3(M, rhs);
}

/**
 * Row-normalizes a 4x3 linear system A * X = B by each row's Euclidean norm ||a_i||_2.
 * Eliminates close-vs-wide camera pixel-scale weighting bias (e.g., 600 px/m vs 150 px/m)
 * before Householder QR factorization and condition number evaluation.
 */
export function rowNormalizeLinearSystem4x3(
  A: number[][],
  B: number[]
): {
  A: number[][];
  B: number[];
  rowNorms: number[];
  valid: boolean;
} {
  const normA: number[][] = [];
  const normB: number[] = [];
  const rowNorms: number[] = [];

  for (let i = 0; i < 4; i++) {
    const row = A[i];
    if (!row || row.length < 3 || !Number.isFinite(B[i])) {
      return { A: [], B: [], rowNorms, valid: false };
    }
    const a0 = row[0];
    const a1 = row[1];
    const a2 = row[2];
    if (!Number.isFinite(a0) || !Number.isFinite(a1) || !Number.isFinite(a2)) {
      return { A: [], B: [], rowNorms, valid: false };
    }
    const w = Math.hypot(a0, a1, a2);
    rowNorms.push(w);
    if (!Number.isFinite(w) || w < 1e-12) {
      return { A: [], B: [], rowNorms, valid: false };
    }
    normA.push([a0 / w, a1 / w, a2 / w]);
    normB.push(B[i] / w);
  }

  return { A: normA, B: normB, rowNorms, valid: true };
}

/**
 * Evaluates the DLT projective depth denominator w = L9*X + L10*Y + L11*Z + 1.0.
 */
export function getProjectiveDepthDenominator(
  point3D: [number, number, number],
  dlt: DLT11
): number {
  return dlt[8] * point3D[0] + dlt[9] * point3D[1] + dlt[10] * point3D[2] + 1.0;
}

/**
 * Extracts physical camera-to-point ray geometry between two DLT cameras at a 3D point.
 * Uses physical vectors v_hat_c = normalize(X - C_c) when camera centers C_c exist (invariant
 * to pixel-axis handedness det(K) < 0 and +-P projective scaling), falling back to optical-axis
 * cross products for purely orthographic (affine) DLT matrices.
 */
export function computePhysicalRayGeometry(
  point3D: [number, number, number],
  dlt1: DLT11,
  dlt2: DLT11
): {
  rayAngleDeg: number;
  effectiveConvergenceDeg: number;
  dotProduct: number;
  hasCameraCenters: boolean;
} {
  const c1 = getCameraCenterFromDLT(dlt1);
  const c2 = getCameraCenterFromDLT(dlt2);

  let v1x: number, v1y: number, v1z: number;
  let v2x: number, v2y: number, v2z: number;
  const hasCameraCenters = Boolean(c1 && c2);

  if (c1 && c2) {
    v1x = point3D[0] - c1[0];
    v1y = point3D[1] - c1[1];
    v1z = point3D[2] - c1[2];

    v2x = point3D[0] - c2[0];
    v2y = point3D[1] - c2[1];
    v2z = point3D[2] - c2[2];
  } else {
    // Purely affine/orthographic DLT: optical axis perpendicular to image planes u and v
    const u1 = [dlt1[0], dlt1[1], dlt1[2]];
    const w1 = [dlt1[4], dlt1[5], dlt1[6]];
    v1x = u1[1] * w1[2] - u1[2] * w1[1];
    v1y = u1[2] * w1[0] - u1[0] * w1[2];
    v1z = u1[0] * w1[1] - u1[1] * w1[0];

    const u2 = [dlt2[0], dlt2[1], dlt2[2]];
    const w2 = [dlt2[4], dlt2[5], dlt2[6]];
    v2x = u2[1] * w2[2] - u2[2] * w2[1];
    v2y = u2[2] * w2[0] - u2[0] * w2[2];
    v2z = u2[0] * w2[1] - u2[1] * w2[0];
  }

  const len1 = Math.hypot(v1x, v1y, v1z);
  const len2 = Math.hypot(v2x, v2y, v2z);

  if (len1 < 1e-9 || len2 < 1e-9) {
    return {
      rayAngleDeg: 0,
      effectiveConvergenceDeg: 0,
      dotProduct: 1,
      hasCameraCenters,
    };
  }

  const dot = (v1x * v2x + v1y * v2y + v1z * v2z) / (len1 * len2);
  const clampedDot = Math.max(-1.0, Math.min(1.0, dot));
  const rayAngleDeg = (Math.acos(clampedDot) * 180) / Math.PI;
  const effectiveConvergenceDeg = Math.min(rayAngleDeg, 180 - rayAngleDeg);

  return {
    rayAngleDeg,
    effectiveConvergenceDeg,
    dotProduct: clampedDot,
    hasCameraCenters,
  };
}

/**
 * Computes exact physical viewing-ray geometry directly from the two 2x3 camera row pairs
 * when the 4x3 DLT triangulation matrix is singular (e.g. exact 180° collinear opposing cameras
 * or exact 0° parallel cameras). Uses projective depth gradient n = [L9, L10, L11] signed by
 * w(referencePoint3D) so ray orientation is invariant to det(K) < 0 and +-P projective scaling.
 */
function computeSingularViewingRayGeometry(
  rawA: number[][],
  dlt1: DLT11,
  dlt2: DLT11,
  referencePoint3D?: [number, number, number]
): {
  rayAngleDeg: number;
  effectiveConvergenceDeg: number;
  dotProduct: number;
  hasCameraCenters: boolean;
} {
  const c1 = getCameraCenterFromDLT(dlt1);
  const c2 = getCameraCenterFromDLT(dlt2);
  const hasCameraCenters = Boolean(c1 && c2);

  const cross = (a: number[], b: number[]): [number, number, number] => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];

  const orientRay = (
    rawDir: [number, number, number],
    dlt: DLT11
  ): [number, number, number] | null => {
    const len = Math.hypot(rawDir[0], rawDir[1], rawDir[2]);
    if (len < 1e-12) return null;
    let dx = rawDir[0] / len;
    let dy = rawDir[1] / len;
    let dz = rawDir[2] / len;

    const nDotD = dlt[8] * dx + dlt[9] * dy + dlt[10] * dz;
    const wRef = referencePoint3D ? getProjectiveDepthDenominator(referencePoint3D, dlt) : 1.0;
    const refSign = Math.abs(wRef) > 1e-9 ? (wRef > 0 ? 1 : -1) : 1;
    if (Math.abs(nDotD) > 1e-12 && nDotD * refSign < 0) {
      dx = -dx;
      dy = -dy;
      dz = -dz;
    }
    return [dx, dy, dz];
  };

  const d1 = orientRay(cross(rawA[0], rawA[1]), dlt1);
  const d2 = orientRay(cross(rawA[2], rawA[3]), dlt2);

  if (d1 && d2) {
    const dot = Math.max(-1.0, Math.min(1.0, d1[0] * d2[0] + d1[1] * d2[1] + d1[2] * d2[2]));
    const rayAngleDeg = (Math.acos(dot) * 180) / Math.PI;
    return {
      rayAngleDeg,
      effectiveConvergenceDeg: Math.min(rayAngleDeg, 180 - rayAngleDeg),
      dotProduct: dot,
      hasCameraCenters,
    };
  }

  return computePhysicalRayGeometry(referencePoint3D ?? [0, 0, 1], dlt1, dlt2);
}

/**
 * Compute ray intersection angle in degrees between two camera views for a 3D target point.
 * Essential conditioning check: angles < 2.0 degrees (or opposing > 178 deg) indicate weak depth resolution.
 */
export function calculateRayIntersectionAngleDeg(
  point3D: [number, number, number],
  dlt1: DLT11,
  dlt2: DLT11
): number {
  return computePhysicalRayGeometry(point3D, dlt1, dlt2).rayAngleDeg;
}

/**
 * Project a 3D world point (X, Y, Z) in meters to 2D pixel coordinates (u, v) using DLT.
 * Returns null when the projective denominator is near zero (point on camera principal plane)
 * instead of silently substituting 1.0.
 */
export function project3DToDLT(
  x: number,
  y: number,
  z: number,
  dlt: DLT11
): { u: number; v: number } | null {
  const denom = dlt[8] * x + dlt[9] * y + dlt[10] * z + 1.0;
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-9) {
    return null;
  }

  const u = (dlt[0] * x + dlt[1] * y + dlt[2] * z + dlt[3]) / denom;
  const v = (dlt[4] * x + dlt[5] * y + dlt[6] * z + dlt[7]) / denom;

  if (!Number.isFinite(u) || !Number.isFinite(v)) {
    return null;
  }

  return { u, v };
}

/**
 * Numerically Robust 3D Triangulation with Row-Normalized 4x3 Householder QR Solver,
 * Physical Ray Geometry Conditioning (Opposing & Shallow Camera Gates), Projective Sign
 * Principal-Plane Verification, and Structured Rejection Diagnostics.
 */
export function triangulateDLTRobust(
  u1: number,
  v1: number,
  dlt1: DLT11,
  u2: number,
  v2: number,
  dlt2: DLT11,
  options?: {
    minRayAngleDeg?: number;
    maxReprojectionPixelError?: number;
    maxConditionNumber?: number;
    profile?: MetrologyStandardsProfile;
    /** Optional known in-front-of-camera calibration volume centroid for projective sign consistency */
    referencePoint3D?: [number, number, number];
  }
): RobustTriangulationResult {
  const activeProfile = options?.profile ?? NABL141_DEFAULT_PROFILE;
  const minRayAngle = options?.minRayAngleDeg ?? activeProfile.gates3D.minConvergenceDeg;
  const maxAllowedResidual =
    options?.maxReprojectionPixelError ?? activeProfile.gates3D.maxReprojRejectionPx;
  const maxConditionNumber =
    options?.maxConditionNumber ?? activeProfile.gates3D.maxConditionNumber;

  const makeRejected = (params: {
    status: TriangulationStatus;
    code: DltRejectionCode;
    message: string;
    measuredValue?: number;
    thresholdValue?: number;
    unit?: string;
    conditionMetric?: number;
    rayAngleDeg?: number;
    effectiveConvergenceDeg?: number;
    rayDotProduct?: number;
    x?: number;
    y?: number;
    z?: number;
    eLeft?: number;
    eRight?: number;
  }): RobustTriangulationResult => {
    const detail: DltRejectionDetail = {
      code: params.code,
      message: params.message,
      ...(params.measuredValue !== undefined ? { measuredValue: params.measuredValue } : {}),
      ...(params.thresholdValue !== undefined ? { thresholdValue: params.thresholdValue } : {}),
      ...(params.unit !== undefined ? { unit: params.unit } : {}),
    };
    const hasErr =
      params.eLeft !== undefined &&
      params.eRight !== undefined &&
      Number.isFinite(params.eLeft) &&
      Number.isFinite(params.eRight);
    const meanRes = hasErr ? (params.eLeft! + params.eRight!) * 0.5 : NaN;
    const rmsRes = hasErr
      ? Math.sqrt((params.eLeft! * params.eLeft! + params.eRight! * params.eRight!) * 0.5)
      : NaN;
    const maxRes = hasErr ? Math.max(params.eLeft!, params.eRight!) : NaN;

    return {
      x: params.x ?? NaN,
      y: params.y ?? NaN,
      z: params.z ?? NaN,
      residual: meanRes,
      reprojectionErrorLeft: hasErr ? params.eLeft! : NaN,
      reprojectionErrorRight: hasErr ? params.eRight! : NaN,
      reprojectionRms: rmsRes,
      reprojectionMax: maxRes,
      reprojectionMedian: meanRes,
      conditionMetric: params.conditionMetric ?? Infinity,
      rayAngleDeg: params.rayAngleDeg ?? 0,
      effectiveConvergenceDeg: params.effectiveConvergenceDeg,
      rayDotProduct: params.rayDotProduct,
      valid: false,
      status: params.status,
      statusMessage: params.message,
      rejectionCode: params.code,
      rejectionReason: `${params.code} — ${params.message}`,
      rejectionDetail: detail,
    };
  };

  // 1. Defensive input validation
  if (
    !Number.isFinite(u1) ||
    !Number.isFinite(v1) ||
    !Number.isFinite(u2) ||
    !Number.isFinite(v2)
  ) {
    return makeRejected({
      status: 'invalid_input',
      code: 'UNCALIBRATED_DLT',
      message: 'Invalid or non-finite image coordinates provided',
    });
  }

  for (let i = 0; i < 11; i++) {
    if (!Number.isFinite(dlt1[i]) || !Number.isFinite(dlt2[i])) {
      return makeRejected({
        status: 'invalid_input',
        code: 'UNCALIBRATED_DLT',
        message: 'DLT camera matrices contain non-finite coefficients',
      });
    }
  }

  // 2. Nominal baseline ray geometry check & cosine convergence threshold
  const nominalRayGeom = computePhysicalRayGeometry(
    options?.referencePoint3D ?? [0, 0, 1],
    dlt1,
    dlt2
  );
  const cosMinRayAngle = Math.cos((minRayAngle * Math.PI) / 180);

  // 3. Construct raw 4x3 linear system A * X = B and row-normalize by ||a_i||_2
  const rawA: number[][] = [
    [dlt1[0] - u1 * dlt1[8], dlt1[1] - u1 * dlt1[9], dlt1[2] - u1 * dlt1[10]],
    [dlt1[4] - v1 * dlt1[8], dlt1[5] - v1 * dlt1[9], dlt1[6] - v1 * dlt1[10]],
    [dlt2[0] - u2 * dlt2[8], dlt2[1] - u2 * dlt2[9], dlt2[2] - u2 * dlt2[10]],
    [dlt2[4] - v2 * dlt2[8], dlt2[5] - v2 * dlt2[9], dlt2[6] - v2 * dlt2[10]],
  ];
  const rawB: number[] = [
    u1 - dlt1[3],
    v1 - dlt1[7],
    u2 - dlt2[3],
    v2 - dlt2[7],
  ];

  const normalized = rowNormalizeLinearSystem4x3(rawA, rawB);
  if (!normalized.valid) {
    return makeRejected({
      status: 'singular_matrix',
      code: 'ILL_CONDITIONED',
      message: 'Degenerate zero-norm DLT triangulation row encountered during row normalization',
      conditionMetric: Infinity,
      rayAngleDeg: nominalRayGeom.rayAngleDeg,
      effectiveConvergenceDeg: nominalRayGeom.effectiveConvergenceDeg,
      rayDotProduct: nominalRayGeom.dotProduct,
    });
  }

  // 4. Solve row-normalized system via Householder QR (preserves scale invariance across close/wide cameras)
  const qr = solveLeastSquaresQR4x3(normalized.A, normalized.B);
  let solution = qr.solution;
  const conditionMetric = qr.conditionEstimate;

  if (!solution) {
    solution = solveLeastSquares4x3(normalized.A, normalized.B);
  }

  if (
    !solution ||
    !Number.isFinite(solution[0]) ||
    !Number.isFinite(solution[1]) ||
    !Number.isFinite(solution[2])
  ) {
    const singularRayGeom = computeSingularViewingRayGeometry(
      rawA,
      dlt1,
      dlt2,
      options?.referencePoint3D
    );
    const isOpposingSingular =
      singularRayGeom.hasCameraCenters && singularRayGeom.dotProduct < -cosMinRayAngle;
    const isShallowSingular =
      singularRayGeom.rayAngleDeg < minRayAngle || singularRayGeom.dotProduct > cosMinRayAngle;
    return makeRejected({
      status: isOpposingSingular || isShallowSingular ? 'nearly_parallel_rays' : 'singular_matrix',
      code: isOpposingSingular
        ? 'ANTI_PARALLEL_OPPOSING_CAMERAS'
        : isShallowSingular
        ? 'SHALLOW_CONVERGENCE'
        : 'ILL_CONDITIONED',
      message: isOpposingSingular
        ? `Opposing collinear cameras (ray dot = ${singularRayGeom.dotProduct.toFixed(4)}, angle = ${singularRayGeom.rayAngleDeg.toFixed(2)}°)`
        : isShallowSingular
        ? `Optical rays are nearly parallel (${singularRayGeom.rayAngleDeg.toFixed(2)}° < ${minRayAngle.toFixed(2)}° threshold)`
        : 'Row-normalized triangulation system is singular or rank-deficient',
      measuredValue: isOpposingSingular
        ? singularRayGeom.rayAngleDeg
        : isShallowSingular
        ? singularRayGeom.rayAngleDeg
        : Infinity,
      thresholdValue: isOpposingSingular
        ? 180 - minRayAngle
        : isShallowSingular
        ? minRayAngle
        : maxConditionNumber,
      unit: isOpposingSingular || isShallowSingular ? 'deg' : 'cond',
      conditionMetric: Infinity,
      rayAngleDeg: singularRayGeom.rayAngleDeg,
      effectiveConvergenceDeg: singularRayGeom.effectiveConvergenceDeg,
      rayDotProduct: singularRayGeom.dotProduct,
    });
  }

  const [x, y, z] = solution;

  // 5. Projective principal-plane & cheirality sign consistency check
  const p1 = project3DToDLT(x, y, z, dlt1);
  const p2 = project3DToDLT(x, y, z, dlt2);
  const w1 = getProjectiveDepthDenominator([x, y, z], dlt1);
  const w2 = getProjectiveDepthDenominator([x, y, z], dlt2);

  const rayGeom = computePhysicalRayGeometry([x, y, z], dlt1, dlt2);
  const rayAngleDeg = rayGeom.rayAngleDeg;

  if (!p1 || !p2) {
    return makeRejected({
      status: 'degenerate_geometry',
      code: 'PRINCIPAL_PLANE',
      message: 'Reconstructed 3D point lies on a camera principal plane (projective denominator ≈ 0)',
      conditionMetric,
      rayAngleDeg,
      effectiveConvergenceDeg: rayGeom.effectiveConvergenceDeg,
      rayDotProduct: rayGeom.dotProduct,
    });
  }

  if (options?.referencePoint3D) {
    const wRef1 = getProjectiveDepthDenominator(options.referencePoint3D, dlt1);
    const wRef2 = getProjectiveDepthDenominator(options.referencePoint3D, dlt2);
    const invertedCam1 = Math.abs(wRef1) > 1e-9 && w1 * wRef1 <= 0;
    const invertedCam2 = Math.abs(wRef2) > 1e-9 && w2 * wRef2 <= 0;
    if (invertedCam1 || invertedCam2) {
      return makeRejected({
        status: 'degenerate_geometry',
        code: 'PRINCIPAL_PLANE',
        message: `Reconstructed 3D point lies behind ${invertedCam1 && invertedCam2 ? 'both cameras\'' : invertedCam1 ? 'Cam 1' : 'Cam 2'} principal plane (projective sign inverted relative to calibration volume)`,
        conditionMetric,
        rayAngleDeg,
        effectiveConvergenceDeg: rayGeom.effectiveConvergenceDeg,
        rayDotProduct: rayGeom.dotProduct,
      });
    }
  }

  // 6. Reprojection Residual Statistics
  const eLeft = Math.hypot(p1.u - u1, p1.v - v1);
  const eRight = Math.hypot(p2.u - u2, p2.v - v2);
  const meanResidual = (eLeft + eRight) * 0.5;
  const rmsResidual = Math.sqrt((eLeft * eLeft + eRight * eRight) * 0.5);
  const maxResidual = Math.max(eLeft, eRight);
  const medianResidual = meanResidual;

  // 7. Physical Ray Geometry, Condition Number & Reprojection Gates
  if (rayGeom.hasCameraCenters && rayGeom.dotProduct < -cosMinRayAngle) {
    return makeRejected({
      status: 'nearly_parallel_rays',
      code: 'ANTI_PARALLEL_OPPOSING_CAMERAS',
      message: `Opposing collinear cameras (ray dot = ${rayGeom.dotProduct.toFixed(4)}, angle = ${rayAngleDeg.toFixed(2)}°; acute convergence ${rayGeom.effectiveConvergenceDeg.toFixed(2)}° < ${minRayAngle.toFixed(2)}°)`,
      measuredValue: rayAngleDeg,
      thresholdValue: 180 - minRayAngle,
      unit: 'deg',
      conditionMetric,
      rayAngleDeg,
      effectiveConvergenceDeg: rayGeom.effectiveConvergenceDeg,
      rayDotProduct: rayGeom.dotProduct,
      x,
      y,
      z,
      eLeft,
      eRight,
    });
  }

  if (rayAngleDeg < minRayAngle || rayGeom.dotProduct > cosMinRayAngle) {
    return makeRejected({
      status: 'nearly_parallel_rays',
      code: 'SHALLOW_CONVERGENCE',
      message: `Optical rays are nearly parallel (${rayAngleDeg.toFixed(2)}° < ${minRayAngle.toFixed(2)}° threshold)`,
      measuredValue: rayAngleDeg,
      thresholdValue: minRayAngle,
      unit: 'deg',
      conditionMetric,
      rayAngleDeg,
      effectiveConvergenceDeg: rayGeom.effectiveConvergenceDeg,
      rayDotProduct: rayGeom.dotProduct,
      x,
      y,
      z,
      eLeft,
      eRight,
    });
  }

  if (conditionMetric > maxConditionNumber) {
    return makeRejected({
      status: 'degenerate_geometry',
      code: 'ILL_CONDITIONED',
      message: `Row-normalized DLT condition estimate kappa = ${conditionMetric.toExponential(2)} > ${maxConditionNumber.toExponential(2)} limit`,
      measuredValue: conditionMetric,
      thresholdValue: maxConditionNumber,
      unit: 'cond',
      conditionMetric,
      rayAngleDeg,
      effectiveConvergenceDeg: rayGeom.effectiveConvergenceDeg,
      rayDotProduct: rayGeom.dotProduct,
      x,
      y,
      z,
      eLeft,
      eRight,
    });
  }

  if (meanResidual > maxAllowedResidual) {
    return makeRejected({
      status: 'degenerate_geometry',
      code: 'REPROJ_RESIDUAL',
      message: `Reprojection residual (${meanResidual.toFixed(2)} px) exceeds maximum tolerance (${maxAllowedResidual.toFixed(1)} px)`,
      measuredValue: meanResidual,
      thresholdValue: maxAllowedResidual,
      unit: 'px',
      conditionMetric,
      rayAngleDeg,
      effectiveConvergenceDeg: rayGeom.effectiveConvergenceDeg,
      rayDotProduct: rayGeom.dotProduct,
      x,
      y,
      z,
      eLeft,
      eRight,
    });
  }

  return {
    x,
    y,
    z,
    residual: meanResidual,
    reprojectionErrorLeft: eLeft,
    reprojectionErrorRight: eRight,
    reprojectionRms: rmsResidual,
    reprojectionMax: maxResidual,
    reprojectionMedian: medianResidual,
    conditionMetric,
    rayAngleDeg,
    effectiveConvergenceDeg: rayGeom.effectiveConvergenceDeg,
    rayDotProduct: rayGeom.dotProduct,
    valid: true,
    status: 'valid',
    statusMessage: 'Valid 3D Reconstruction',
  };
}

/**
 * Triangulate a 3D point (X, Y, Z) in meters from 2 camera image coordinates (u1, v1) and (u2, v2).
 * Strictly rejects degenerate triangulations (nearly parallel or opposing collinear rays,
 * ill-conditioned row-normalized kappa, excessive residual, singular matrix, or principal-plane
 * degeneracy) by returning null.
 */
export function triangulateDLT(
  u1: number,
  v1: number,
  dlt1: DLT11,
  u2: number,
  v2: number,
  dlt2: DLT11,
  options?: {
    minRayAngleDeg?: number;
    maxReprojectionPixelError?: number;
    maxConditionNumber?: number;
    profile?: MetrologyStandardsProfile;
    referencePoint3D?: [number, number, number];
  }
): { x: number; y: number; z: number; residual: number } | null {
  const result = triangulateDLTRobust(u1, v1, dlt1, u2, v2, dlt2, options);
  if (
    !result.valid ||
    result.status !== 'valid' ||
    !Number.isFinite(result.x) ||
    !Number.isFinite(result.y) ||
    !Number.isFinite(result.z)
  ) {
    return null;
  }
  return {
    x: result.x,
    y: result.y,
    z: result.z,
    residual: result.residual,
  };
}

/**
 * Validates whether a DLT11 vector contains 11 finite coefficients.
 */
export function isValidDLT11(dlt: DLT11 | undefined | null): dlt is DLT11 {
  return (
    Array.isArray(dlt) &&
    dlt.length === 11 &&
    dlt.every((v) => typeof v === 'number' && Number.isFinite(v))
  );
}

/**
 * Resolves calibrated DLT matrices for stereo triangulation without ever fabricating
 * mock convergent-stereo DLT matrices (with hardcoded L11 = 0.05) when empirical DLT
 * calibration is required.
 */
export function resolveCalibratedDLTMatrices(config: {
  method: TriangulationMethod;
  calibrationMode?: 'idealized_demo' | 'empirical_measured';
  dltCam1?: DLT11;
  dltCam2?: DLT11;
  pixelsPerMeterCam1?: number;
  pixelsPerMeterCam2?: number;
  originCam1?: { x: number; y: number };
  originCam2?: { x: number; y: number };
  baselineMeters?: number;
  convergenceAngleDeg?: number;
}): {
  valid: boolean;
  dltCam1: DLT11 | null;
  dltCam2: DLT11 | null;
  error?: string;
} {
  const requiresEmpiricalDLT =
    config.calibrationMode === 'empirical_measured' || config.method === 'convergent-stereo';

  if (requiresEmpiricalDLT) {
    if (isValidDLT11(config.dltCam1) && isValidDLT11(config.dltCam2)) {
      return { valid: true, dltCam1: config.dltCam1, dltCam2: config.dltCam2 };
    }
    return {
      valid: false,
      dltCam1: null,
      dltCam2: null,
      error:
        'Uncalibrated DLT stereo mode: valid empirical 11-parameter DLT matrices for both Camera 1 and Camera 2 are required before triangulating in Convergent Stereo or Empirical DLT mode.',
    };
  }

  // Orthogonal Front-Side / Front-Top metric models (exact orthographic projection with L9=L10=L11=0)
  if (isValidDLT11(config.dltCam1) && isValidDLT11(config.dltCam2)) {
    return { valid: true, dltCam1: config.dltCam1, dltCam2: config.dltCam2 };
  }

  const ortho = buildDefaultDLT(
    config.method,
    config.pixelsPerMeterCam1 ?? 240,
    config.pixelsPerMeterCam2 ?? 240,
    config.originCam1 ?? { x: 300, y: 350 },
    config.originCam2 ?? { x: 300, y: 350 },
    config.baselineMeters ?? 1.2,
    config.convergenceAngleDeg ?? 90
  );
  return { valid: true, dltCam1: ortho.dltCam1, dltCam2: ortho.dltCam2 };
}

/**
 * Generate standard calibrated DLT coefficients for common camera configurations
 */
export function buildDefaultDLT(
  method: TriangulationMethod,
  scale1: number = 240, // pixels per meter Cam 1
  scale2: number = 240, // pixels per meter Cam 2
  origin1 = { x: 300, y: 350 },
  origin2 = { x: 300, y: 350 },
  baseline = 1.2,
  convergenceAngleDeg = 45
): { dltCam1: DLT11; dltCam2: DLT11 } {
  // In screen space:
  // u = origin.x + X_screen * scale
  // v = origin.y - Y_screen * scale (screen Y increases downward)

  if (method === 'orthogonal-front-side') {
    // Cam 1 (Front View): X is horizontal, Y is vertical. Z is depth towards camera.
    // u1 = origin1.x + scale1 * X
    // v1 = origin1.y - scale1 * Y
    const dltCam1: DLT11 = [
      scale1, 0, 0, origin1.x,
      0, -scale1, 0, origin1.y,
      0, 0, 0
    ];

    // Cam 2 (Side View 90 deg): Z is horizontal, Y is vertical. X is depth.
    // u2 = origin2.x + scale2 * Z
    // v2 = origin2.y - scale2 * Y
    const dltCam2: DLT11 = [
      0, 0, scale2, origin2.x,
      0, -scale2, 0, origin2.y,
      0, 0, 0
    ];

    return { dltCam1, dltCam2 };
  }

  if (method === 'orthogonal-front-top') {
    // Cam 1 (Front View): X is horizontal, Y is vertical.
    const dltCam1: DLT11 = [
      scale1, 0, 0, origin1.x,
      0, -scale1, 0, origin1.y,
      0, 0, 0
    ];

    // Cam 2 (Top/Overhead View): X is horizontal, Z is vertical downward.
    const dltCam2: DLT11 = [
      scale2, 0, 0, origin2.x,
      0, 0, scale2, origin2.y,
      0, 0, 0
    ];

    return { dltCam1, dltCam2 };
  }

  // Convergent Stereo (Angled Baseline)
  const rad = (convergenceAngleDeg * 0.5 * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  // Left camera rotated by +rad, right camera rotated by -rad
  const dltCam1: DLT11 = [
    scale1 * cos, 0, scale1 * sin, origin1.x - scale1 * (baseline * 0.5),
    0, -scale1, 0, origin1.y,
    0, 0, 0.05
  ];

  const dltCam2: DLT11 = [
    scale2 * cos, 0, -scale2 * sin, origin2.x + scale2 * (baseline * 0.5),
    0, -scale2, 0, origin2.y,
    0, 0, 0.05
  ];

  return { dltCam1, dltCam2 };
}

/**
 * Compute 3D kinematics (3D position, velocity, acceleration, speed, and energies)
 */
export function compute3DKinematics(
  steps: PointStep[],
  mass: number = 0.1,
  gravity: number = 9.81,
  soundSpeedMps?: number
): PointStep[] {
  if (steps.length === 0) return [];
  const localSoundSpeed = resolveSoundSpeedMps(soundSpeedMps);

  const hasEventTimes = steps.some((s) => s.eventTimeSec !== undefined);
  const sorted = [...steps].sort((a, b) => {
    if (hasEventTimes) {
      const ta = a.eventTimeSec ?? a.time;
      const tb = b.eventTimeSec ?? b.time;
      if (Math.abs(ta - tb) > 1e-9) return ta - tb;
    }
    return a.frame - b.frame;
  });
  const n = sorted.length;
  const result: PointStep[] = sorted.map((s) => ({ ...s }));

  const getStepTime = (s: PointStep): number =>
    s.eventTimeSec !== undefined && Number.isFinite(s.eventTimeSec) ? s.eventTimeSec : s.time;

  const isValid2D = (s: PointStep): boolean =>
    !s.rejected && s.valid !== false && Number.isFinite(s.x) && Number.isFinite(s.y);

  const hasTriangulatedZ = (s: PointStep): boolean =>
    isValid2D(s) &&
    !s.isMonocularOnly &&
    s.z !== undefined &&
    s.z !== null &&
    Number.isFinite(s.z);

  // Compute velocities (2D planar + strictly depth-guarded 3D Z)
  for (let i = 0; i < n; i++) {
    let vx: number | null = null;
    let vy: number | null = null;
    let vz: number | null = null;

    if (!isValid2D(sorted[i])) {
      result[i].vx = null;
      result[i].vy = null;
      result[i].vz = null;
      result[i].v = null;
      result[i].kineticEnergy = null;
      result[i].potentialEnergy = null;
      result[i].totalEnergy = null;
      continue;
    }

    const prev2D = i > 0 && isValid2D(sorted[i - 1]) ? i - 1 : -1;
    const next2D = i < n - 1 && isValid2D(sorted[i + 1]) ? i + 1 : -1;

    if (n === 1) {
      vx = 0;
      vy = 0;
    } else if (prev2D >= 0 && next2D >= 0) {
      const dt = getStepTime(sorted[next2D]) - getStepTime(sorted[prev2D]);
      if (dt > 1e-9) {
        vx = (sorted[next2D].x - sorted[prev2D].x) / dt;
        vy = (sorted[next2D].y - sorted[prev2D].y) / dt;
      }
    } else if (next2D >= 0) {
      const dt = getStepTime(sorted[next2D]) - getStepTime(sorted[i]);
      if (dt > 1e-9) {
        vx = (sorted[next2D].x - sorted[i].x) / dt;
        vy = (sorted[next2D].y - sorted[i].y) / dt;
      }
    } else if (prev2D >= 0) {
      const dt = getStepTime(sorted[i]) - getStepTime(sorted[prev2D]);
      if (dt > 1e-9) {
        vx = (sorted[i].x - sorted[prev2D].x) / dt;
        vy = (sorted[i].y - sorted[prev2D].y) / dt;
      }
    }

    // Never differentiate Z across an isMonocularOnly or invalid boundary
    if (hasTriangulatedZ(sorted[i])) {
      const prevZ = i > 0 && hasTriangulatedZ(sorted[i - 1]) ? i - 1 : -1;
      const nextZ = i < n - 1 && hasTriangulatedZ(sorted[i + 1]) ? i + 1 : -1;
      if (n === 1) {
        vz = 0;
      } else if (prevZ >= 0 && nextZ >= 0) {
        const dt = getStepTime(sorted[nextZ]) - getStepTime(sorted[prevZ]);
        if (dt > 1e-9) {
          vz = (sorted[nextZ].z! - sorted[prevZ].z!) / dt;
        }
      } else if (nextZ >= 0) {
        const dt = getStepTime(sorted[nextZ]) - getStepTime(sorted[i]);
        if (dt > 1e-9) {
          vz = (sorted[nextZ].z! - sorted[i].z!) / dt;
        }
      } else if (prevZ >= 0) {
        const dt = getStepTime(sorted[i]) - getStepTime(sorted[prevZ]);
        if (dt > 1e-9) {
          vz = (sorted[i].z! - sorted[prevZ].z!) / dt;
        }
      }
    }

    result[i].vx = vx;
    result[i].vy = vy;
    result[i].vz = vz;

    if (vx !== null && vy !== null) {
      const speed = vz !== null ? Math.hypot(vx, vy, vz) : Math.hypot(vx, vy);
      result[i].v = speed;
      result[i].kineticEnergy = 0.5 * mass * speed * speed;
    } else {
      result[i].v = null;
      result[i].kineticEnergy = null;
    }

    result[i].potentialEnergy = mass * gravity * result[i].y;
    if (result[i].kineticEnergy !== null && result[i].kineticEnergy !== undefined) {
      result[i].totalEnergy = result[i].kineticEnergy! + result[i].potentialEnergy!;
    }
  }

  // Compute accelerations (2D planar + strictly depth-guarded 3D Z)
  for (let i = 0; i < n; i++) {
    let ax: number | null = null;
    let ay: number | null = null;
    let az: number | null = null;

    if (!isValid2D(result[i])) {
      result[i].ax = null;
      result[i].ay = null;
      result[i].az = null;
      result[i].a = null;
      result[i].gForce = null;
      result[i].slantRange = null;
      result[i].machNumber = null;
      continue;
    }

    const hasVel2D = (idx: number) =>
      idx >= 0 &&
      idx < n &&
      isValid2D(result[idx]) &&
      result[idx].vx !== null &&
      result[idx].vx !== undefined &&
      result[idx].vy !== null &&
      result[idx].vy !== undefined;

    const prevV2D = hasVel2D(i - 1) ? i - 1 : -1;
    const nextV2D = hasVel2D(i + 1) ? i + 1 : -1;

    if (hasVel2D(i)) {
      if (prevV2D >= 0 && nextV2D >= 0) {
        const dt = getStepTime(result[nextV2D]) - getStepTime(result[prevV2D]);
        if (dt > 1e-9) {
          ax = (result[nextV2D].vx! - result[prevV2D].vx!) / dt;
          ay = (result[nextV2D].vy! - result[prevV2D].vy!) / dt;
        }
      } else if (nextV2D >= 0 && (n >= 3 || i === 0)) {
        const dt = getStepTime(result[nextV2D]) - getStepTime(result[i]);
        if (dt > 1e-9 && n >= 3) {
          ax = (result[nextV2D].vx! - result[i].vx!) / dt;
          ay = (result[nextV2D].vy! - result[i].vy!) / dt;
        }
      } else if (prevV2D >= 0) {
        const dt = getStepTime(result[i]) - getStepTime(result[prevV2D]);
        if (dt > 1e-9) {
          ax = (result[i].vx! - result[prevV2D].vx!) / dt;
          ay = (result[i].vy! - result[prevV2D].vy!) / dt;
        }
      }
    }

    const hasVelZ = (idx: number) =>
      idx >= 0 &&
      idx < n &&
      hasTriangulatedZ(result[idx]) &&
      result[idx].vz !== null &&
      result[idx].vz !== undefined;

    if (hasVelZ(i)) {
      const prevVZ = hasVelZ(i - 1) ? i - 1 : -1;
      const nextVZ = hasVelZ(i + 1) ? i + 1 : -1;
      if (prevVZ >= 0 && nextVZ >= 0) {
        const dt = getStepTime(result[nextVZ]) - getStepTime(result[prevVZ]);
        if (dt > 1e-9) {
          az = (result[nextVZ].vz! - result[prevVZ].vz!) / dt;
        }
      } else if (nextVZ >= 0 && n >= 3) {
        const dt = getStepTime(result[nextVZ]) - getStepTime(result[i]);
        if (dt > 1e-9) {
          az = (result[nextVZ].vz! - result[i].vz!) / dt;
        }
      } else if (prevVZ >= 0) {
        const dt = getStepTime(result[i]) - getStepTime(result[prevVZ]);
        if (dt > 1e-9) {
          az = (result[i].vz! - result[prevVZ].vz!) / dt;
        }
      }
    }

    result[i].ax = ax;
    result[i].ay = ay;
    result[i].az = az;

    if (ax !== null && ay !== null) {
      result[i].a = az !== null ? Math.hypot(ax, ay, az) : Math.hypot(ax, ay);
      result[i].gForce = result[i].a! / 9.80665;
    } else {
      result[i].a = null;
      result[i].gForce = null;
    }

    // Defense & Aerospace Trajectory Telemetry (Range Instrumentation standard metrics)
    const x = result[i].x;
    const y = result[i].y;
    const z = hasTriangulatedZ(result[i]) ? result[i].z! : 0;
    const groundRange = Math.sqrt(x * x + z * z);
    result[i].slantRange = hasTriangulatedZ(result[i])
      ? Math.sqrt(x * x + y * y + z * z)
      : Math.hypot(x, y);

    // Flight-path attitude angles: Pitch and Yaw (heading)
    const vx = result[i].vx ?? 0;
    const vy = result[i].vy ?? 0;
    const vz = result[i].vz ?? 0;
    const speed = result[i].v ?? Math.hypot(vx, vy, vz);

    if (result[i].elevationDeg === undefined && result[i].pitch === undefined) {
      if (speed > 0.05) {
        result[i].elevationDeg = (Math.atan2(vy, Math.hypot(vx, vz)) * 180) / Math.PI; // Pitch (flight-path elevation)
      } else {
        result[i].elevationDeg = (Math.atan2(y, Math.max(0.0001, groundRange)) * 180) / Math.PI;
      }
    } else if (result[i].elevationDeg === undefined && result[i].pitch !== undefined) {
      result[i].elevationDeg = result[i].pitch;
    }

    if (result[i].azimuthDeg === undefined && result[i].yaw === undefined) {
      if (speed > 0.05) {
        result[i].azimuthDeg = (Math.atan2(vz, vx) * 180) / Math.PI; // Yaw (flight-path heading)
      } else {
        result[i].azimuthDeg = (Math.atan2(z, x) * 180) / Math.PI;
      }
    } else if (result[i].azimuthDeg === undefined && result[i].yaw !== undefined) {
      result[i].azimuthDeg = result[i].yaw;
    }

    // Roll angle (bank angle from lateral centrifugal acceleration vs vertical apparent gravity)
    if (result[i].rollDeg === undefined && result[i].roll === undefined) {
      const accZ = result[i].az ?? 0;
      const accY = result[i].ay ?? 0;
      const verticalLoad = Math.max(0.1, 9.80665 + accY);
      result[i].rollDeg = (Math.atan2(accZ, verticalLoad) * 180) / Math.PI;
    } else if (result[i].rollDeg === undefined && result[i].roll !== undefined) {
      result[i].rollDeg = result[i].roll;
    }

    if (result[i].v !== null && result[i].v !== undefined) {
      result[i].machNumber = result[i].v! / localSoundSpeed;
    }
  }

  return result;
}

export const computeKinematics3D = compute3DKinematics;

/**
 * Convert physical elapsed time (seconds) to camera frame index
 */
export function timeToCameraFrame(
  timeSec: number,
  fps: number,
  timeOffsetSec: number = 0
): number {
  const effectiveTime = timeSec - timeOffsetSec;
  return Math.max(0, Math.round(effectiveTime * fps));
}

/**
 * Convert camera frame index to physical elapsed time (seconds)
 */
export function cameraFrameToTime(
  frame: number,
  fps: number,
  timeOffsetSec: number = 0
): number {
  return timeOffsetSec + frame / Math.max(1, fps);
}

/**
 * Compute the frame rate ratio and description between two cameras
 */
export function calculateMultiRateFrameRatio(
  fps1: number,
  fps2: number
): {
  ratioStr: string;
  ratioNumber: number;
  isIntegerRatio: boolean;
  cam1Faster: boolean;
} {
  const f1 = Math.max(1, fps1);
  const f2 = Math.max(1, fps2);
  const ratio = f1 / f2;
  const isInteger = Math.abs(ratio - Math.round(ratio)) < 1e-4;
  const invRatio = f2 / f1;
  const isInvInteger = Math.abs(invRatio - Math.round(invRatio)) < 1e-4;

  let ratioStr = '';
  if (Math.abs(ratio - 1) < 1e-4) {
    ratioStr = '1:1 (Synchronous)';
  } else if (isInteger) {
    ratioStr = `${Math.round(ratio)}:1`;
  } else if (isInvInteger) {
    ratioStr = `1:${Math.round(invRatio)}`;
  } else {
    ratioStr = `${ratio.toFixed(2)}:1`;
  }

  return {
    ratioStr,
    ratioNumber: ratio,
    isIntegerRatio: isInteger || isInvInteger,
    cam1Faster: f1 >= f2,
  };
}

export interface TemporalInterpolationResult {
  px: number;
  py: number;
  isExact: boolean;
  timeDelta: number; // discrepancy in seconds between target time and nearest keyframe
  closestFrame?: number;
}

/**
 * Sub-frame temporal interpolation of 2D pixel coordinates for a camera track.
 * Handles mismatched frame rates (e.g. 10,000 fps Cam 1 vs 5,000 fps Cam 2).
 */
export function interpolateCameraCoordinates(
  samples: { time: number; px: number; py: number; frame?: number }[],
  targetTime: number,
  method: TemporalInterpMethod = 'pchip',
  options?: { allowExtrapolation?: boolean }
): TemporalInterpolationResult | null {
  if (!samples || samples.length === 0) return null;

  if (method === 'pchip') {
    const pchipRes = interpolateCameraPchip(samples, targetTime);
    if (pchipRes) {
      return {
        px: pchipRes.px,
        py: pchipRes.py,
        isExact: pchipRes.isExact,
        timeDelta: pchipRes.timeDelta,
        closestFrame: pchipRes.closestFrame,
      };
    }
    return null;
  }

  const allowExtrapolation = options?.allowExtrapolation ?? true;
  const sorted = [...samples].sort((a, b) => a.time - b.time);
  const n = sorted.length;

  // Exact match check (tolerance 1 microsecond)
  for (let i = 0; i < n; i++) {
    if (Math.abs(sorted[i].time - targetTime) <= 1e-6) {
      return {
        px: sorted[i].px,
        py: sorted[i].py,
        isExact: true,
        timeDelta: 0,
        closestFrame: sorted[i].frame,
      };
    }
  }

  // Single sample
  if (n === 1) {
    if (!allowExtrapolation) return null;
    return {
      px: sorted[0].px,
      py: sorted[0].py,
      isExact: false,
      timeDelta: Math.abs(sorted[0].time - targetTime),
      closestFrame: sorted[0].frame,
    };
  }

  // Before first sample
  if (targetTime <= sorted[0].time) {
    if (!allowExtrapolation) return null;
    const dt = sorted[1].time - sorted[0].time;
    const factor = (targetTime - sorted[0].time) / Math.max(1e-9, dt);
    return {
      px: sorted[0].px + factor * (sorted[1].px - sorted[0].px),
      py: sorted[0].py + factor * (sorted[1].py - sorted[0].py),
      isExact: false,
      timeDelta: sorted[0].time - targetTime,
      closestFrame: sorted[0].frame,
    };
  }

  // After last sample
  if (targetTime >= sorted[n - 1].time) {
    if (!allowExtrapolation) return null;
    const dt = sorted[n - 1].time - sorted[n - 2].time;
    const factor = (targetTime - sorted[n - 1].time) / Math.max(1e-9, dt);
    return {
      px: sorted[n - 1].px + factor * (sorted[n - 1].px - sorted[n - 2].px),
      py: sorted[n - 1].py + factor * (sorted[n - 1].py - sorted[n - 2].py),
      isExact: false,
      timeDelta: targetTime - sorted[n - 1].time,
      closestFrame: sorted[n - 1].frame,
    };
  }

  // Find bracketing segment [idx, idx+1]
  let idx = 0;
  for (let i = 0; i < n - 1; i++) {
    if (targetTime >= sorted[i].time && targetTime <= sorted[i + 1].time) {
      idx = i;
      break;
    }
  }

  const p0 = sorted[idx];
  const p1 = sorted[idx + 1];
  const dt = p1.time - p0.time;
  if (dt <= 1e-12) {
    return {
      px: p0.px,
      py: p0.py,
      isExact: false,
      timeDelta: 0,
      closestFrame: p0.frame,
    };
  }

  const u = (targetTime - p0.time) / dt;
  const closest = u < 0.5 ? p0 : p1;
  const timeDelta = Math.min(Math.abs(targetTime - p0.time), Math.abs(targetTime - p1.time));

  if (method === 'nearest') {
    return {
      px: closest.px,
      py: closest.py,
      isExact: false,
      timeDelta,
      closestFrame: closest.frame,
    };
  }

  if (method === 'linear') {
    return {
      px: p0.px + u * (p1.px - p0.px),
      py: p0.py + u * (p1.py - p0.py),
      isExact: false,
      timeDelta,
      closestFrame: closest.frame,
    };
  }

  // Cubic Hermite / Catmull-Rom Spline Interpolation
  const pPrev = idx > 0 ? sorted[idx - 1] : p0;
  const pNext = idx + 2 < n ? sorted[idx + 2] : p1;

  // Tangents at p0 and p1
  const dt0 = idx > 0 ? p1.time - pPrev.time : dt;
  const dt1 = idx + 2 < n ? pNext.time - p0.time : dt;

  const m0x = dt0 > 0 ? (p1.px - pPrev.px) / dt0 : (p1.px - p0.px) / dt;
  const m0y = dt0 > 0 ? (p1.py - pPrev.py) / dt0 : (p1.py - p0.py) / dt;

  const m1x = dt1 > 0 ? (pNext.px - p0.px) / dt1 : (p1.px - p0.px) / dt;
  const m1y = dt1 > 0 ? (pNext.py - p0.py) / dt1 : (p1.py - p0.py) / dt;

  // Hermite basis functions
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;

  const interpX = h00 * p0.px + h10 * dt * m0x + h01 * p1.px + h11 * dt * m1x;
  const interpY = h00 * p0.py + h10 * dt * m0y + h01 * p1.py + h11 * dt * m1y;

  return {
    px: interpX,
    py: interpY,
    isExact: false,
    timeDelta,
    closestFrame: closest.frame,
  };
}

/**
 * Asynchronous 3D Triangulation with temporal interpolation and residual quantification
 */
export function triangulateAsynchronousDLT(
  targetTime: number,
  cam1Point: { px: number; py: number; time: number },
  cam2Samples: { time: number; px: number; py: number; frame?: number }[],
  dlt1: DLT11,
  dlt2: DLT11,
  interpMethod: TemporalInterpMethod = 'cubic-spline'
): {
  x: number;
  y: number;
  z: number;
  residual: number;
  isCam2Interpolated: boolean;
  temporalDeltaSeconds: number;
  cam2EstimatedPoint: { px: number; py: number };
} | null {
  const interp2 = interpolateCameraCoordinates(cam2Samples, targetTime, interpMethod);
  if (!interp2) return null;

  const tri = triangulateDLT(
    cam1Point.px,
    cam1Point.py,
    dlt1,
    interp2.px,
    interp2.py,
    dlt2
  );

  if (!tri) return null;

  return {
    x: tri.x,
    y: tri.y,
    z: tri.z,
    residual: tri.residual,
    isCam2Interpolated: !interp2.isExact,
    temporalDeltaSeconds: interp2.timeDelta,
    cam2EstimatedPoint: { px: interp2.px, py: interp2.py },
  };
}
