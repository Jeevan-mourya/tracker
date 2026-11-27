/**
 * @module bistVerificationSuite
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard NABL-141 Issue 04; JCGM 100:2008; IS/ISO/IEC 17025:2017 Cl. 7.8.6; FIPS 180-4
 * @req REQ-PRV-004
 * @determinism 100% Deterministic (Zero Stochastic RNG; Injectable Clock; Canonical SHA-256 Report Digest)
 * @units Length: m | Angle: rad | Image: px | Accel: m/s^2 | Coverage Factor: dimensionless
 *
 * Deterministic On-Site Built-In Self-Test (BIST) Mathematical Verification Suite
 *
 * Executes 6 analytical ground-truth metrology checks live on any air-gapped target PC:
 *   - BIST-01: Hartley-Normalized 11-Parameter DLT Stereo Calibration & Triangulation (< 1e-6 m)
 *   - BIST-02: 3x3 Jacobi SVD Kabsch Rigid-Body Pose on 50:1 Slender Body (< 1e-9 rad)
 *   - BIST-03: Brown-Conrady Lens Distortion Forward/Inverse Round-Trip (< 1e-6 px)
 *   - BIST-04: Non-Uniform Fritsch-Carlson PCHIP Parabolic Gravity Recovery (g = 9.80665 m/s^2)
 *   - BIST-05: NABL-141 Welch-Satterthwaite nu_eff & JCGM 100 Table G.2 Clause G.4.1 Truncation
 *   - BIST-06: IS/ISO/IEC 17025:2017 Clause 7.8.6 Guard-Band Conformity Boundaries (Upper & Lower)
 *
 * Determinism & Provenance Invariants:
 *   - Strictly zero stochastic / pseudo-random number generation.
 *   - Injectable clock (`options.now`) for byte-reproducible qualification verification.
 *   - `canonicalReportSha256` hashes strictly deterministic payload fields and EXCLUDES `elapsedMs`.
 */

import {
  CalibrationControlPoint3D,
  LensDistortionParams,
} from '../types';
import {
  MetrologyStandardsProfile,
  NABL141_DEFAULT_PROFILE,
} from '../config/metrologyStandardsProfile';
import {
  applyBrownConradyDistortion,
  calibrateDLTProjective,
  undistortBrownConradyPoint,
} from './calibration';
import { triangulateDLTRobust } from './triangulation';
import { solveKabschRigidBody3D, Vec3 } from '../math/monocular6DoF';
import {
  computeNonUniformPchipSlopes,
  evaluateNonUniformPchip,
} from './stereoTemporalFusion';
import {
  computeWelchSatterthwaiteNuEff,
  evaluateClause786GuardBand,
  lookupGumCoverageFactorK9545,
} from './metrologyErrorEngine';
import { computeCanonicalObjectSha256Hex } from './provenanceHash';
import { formatIstTimestamp } from './auditTrail';
import {
  APP_VERSION,
  CLEAN_ROOM_DECLARATION,
  SOFTWARE_CLASSIFICATION,
  APPLICABLE_STANDARDS,
} from '../config/appReleaseMeta';

export const BIST_SUITE_VERSION = 'BIST-NABL141-1.0.0';
export const DEFAULT_SOFTWARE_VERSION = APP_VERSION;

export type BistCheckId =
  | 'BIST-01'
  | 'BIST-02'
  | 'BIST-03'
  | 'BIST-04'
  | 'BIST-05'
  | 'BIST-06';

export interface BistCheckResult {
  id: BistCheckId;
  name: string;
  standardRef: string;
  measuredResidual: number;
  tolerance: number;
  unit: string;
  passed: boolean;
  detail: string;
  elapsedMs: number;
}

export interface BistSuiteReport {
  suiteVersion: string;
  softwareVersion: string;
  softwareClassification: string;
  cleanRoomDeclaration: string;
  applicableStandards: readonly string[];
  profileId: string;
  profileLabel: string;
  executedUtcIso: string;
  executedIstTimestamp: string;
  overallPassed: boolean;
  passedCount: number;
  totalCount: number;
  elapsedMs: number;
  checks: BistCheckResult[];
  canonicalReportSha256: string;
}

export interface RunBistOptions {
  profile?: MetrologyStandardsProfile;
  softwareVersion?: string;
  now?: () => Date;
}

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

interface SyntheticPinholeCamera {
  fx: number;
  fy: number;
  cx: number;
  cy: number;
  /** World-to-camera rotation rows [r0, r1, r2] */
  R: [Vec3, Vec3, Vec3];
  /** Camera center in world coordinates */
  C: Vec3;
}

function normalizeVec3(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  return len > 1e-12 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 1];
}

function crossVec3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function buildLookAtCamera(
  eye: Vec3,
  target: Vec3,
  fx: number,
  fy: number,
  cx: number,
  cy: number
): SyntheticPinholeCamera {
  // Camera +Z looks from eye toward target; +X right; +Y image-down
  const zAxis = normalizeVec3([target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]]);
  const worldUp: Vec3 = [0, 1, 0];
  const xAxis = normalizeVec3(crossVec3(zAxis, worldUp));
  const yAxis = normalizeVec3(crossVec3(zAxis, xAxis)); // Points downward in image space
  return {
    fx,
    fy,
    cx,
    cy,
    R: [xAxis, yAxis, zAxis],
    C: eye,
  };
}

function projectPinhole(cam: SyntheticPinholeCamera, p: Vec3): { u: number; v: number } {
  const dx = p[0] - cam.C[0];
  const dy = p[1] - cam.C[1];
  const dz = p[2] - cam.C[2];
  const xc = cam.R[0][0] * dx + cam.R[0][1] * dy + cam.R[0][2] * dz;
  const yc = cam.R[1][0] * dx + cam.R[1][1] * dy + cam.R[1][2] * dz;
  const zc = cam.R[2][0] * dx + cam.R[2][1] * dy + cam.R[2][2] * dz;
  return {
    u: cam.fx * (xc / zc) + cam.cx,
    v: cam.fy * (yc / zc) + cam.cy,
  };
}

/**
 * BIST-01: Hartley-Normalized 11-Parameter DLT (Close + Wide Stereo Pair)
 */
function runBist01DltStereo(profile: MetrologyStandardsProfile): BistCheckResult {
  const t0 = nowMs();
  const tolerance = 1e-6; // meters

  // Close-range & wide-field calibrated stereo pair with ~67 deg convergence angle
  const camClose = buildLookAtCamera([-2.4, 0.25, 3.8], [0, 0, 0], 1250, 1250, 640, 360);
  const camWide = buildLookAtCamera([4.6, -0.35, 6.2], [0, 0, 0], 520, 520, 640, 360);

  // 12 deterministic non-coplanar 3D survey control points spanning a 2.4m x 1.8m x 1.6m volume
  const surveyPoints: Vec3[] = [
    [-1.1, -0.8, -0.7],
    [1.1, -0.8, -0.6],
    [1.0, 0.85, -0.75],
    [-1.05, 0.8, -0.65],
    [-0.95, -0.75, 0.7],
    [1.05, -0.7, 0.65],
    [0.95, 0.75, 0.72],
    [-1.0, 0.82, 0.68],
    [0.0, 0.0, 0.0],
    [0.45, -0.35, 0.3],
    [-0.5, 0.4, -0.25],
    [0.2, 0.55, 0.45],
  ];

  const ctrl1: CalibrationControlPoint3D[] = surveyPoints.map((pt, idx) => {
    const px = projectPinhole(camClose, pt);
    return {
      id: `C1-${idx + 1}`,
      x: pt[0],
      y: pt[1],
      z: pt[2],
      u: px.u,
      v: px.v,
    };
  });

  const ctrl2: CalibrationControlPoint3D[] = surveyPoints.map((pt, idx) => {
    const px = projectPinhole(camWide, pt);
    return {
      id: `C2-${idx + 1}`,
      x: pt[0],
      y: pt[1],
      z: pt[2],
      u: px.u,
      v: px.v,
    };
  });

  const cal1 = calibrateDLTProjective(ctrl1, {
    imageWidth: 1280,
    imageHeight: 720,
    cameraId: 'bist-cam1-close',
  });
  const cal2 = calibrateDLTProjective(ctrl2, {
    imageWidth: 1280,
    imageHeight: 720,
    cameraId: 'bist-cam2-wide',
  });

  // 5 independent 3D target coordinates outside the training set
  const targetPoints: Vec3[] = [
    [-0.65, 0.22, 0.41],
    [0.72, -0.48, -0.33],
    [0.18, 0.63, -0.19],
    [-0.31, -0.52, 0.54],
    [0.84, 0.14, 0.27],
  ];

  let maxErrM = 0;
  let allValid = cal1.valid && cal2.valid;
  let minRayAngleDeg = 180;

  for (const pt of targetPoints) {
    const p1 = projectPinhole(camClose, pt);
    const p2 = projectPinhole(camWide, pt);
    const tri = triangulateDLTRobust(p1.u, p1.v, cal1.dlt, p2.u, p2.v, cal2.dlt, {
      profile,
      referencePoint3D: [0, 0, 0],
    });
    if (!tri.valid || !Number.isFinite(tri.x) || !Number.isFinite(tri.y) || !Number.isFinite(tri.z)) {
      allValid = false;
      maxErrM = Number.POSITIVE_INFINITY;
      break;
    }
    const err = Math.hypot(tri.x - pt[0], tri.y - pt[1], tri.z - pt[2]);
    if (err > maxErrM) maxErrM = err;
    if (tri.rayAngleDeg < minRayAngleDeg) minRayAngleDeg = tri.rayAngleDeg;
  }

  const passed = allValid && Number.isFinite(maxErrM) && maxErrM < tolerance;
  return {
    id: 'BIST-01',
    name: 'Hartley-Normalized 11-Parameter DLT Stereo',
    standardRef: 'Hartley (1997) / NABL-141 Stereo Triangulation',
    measuredResidual: Number.isFinite(maxErrM) ? maxErrM : 999,
    tolerance,
    unit: 'm',
    passed,
    detail: passed
      ? `Close+Wide 11-DLT recovered 5/5 independent 3D targets (max residual ${maxErrM.toExponential(2)} m, min convergence ${minRayAngleDeg.toFixed(1)} deg).`
      : `DLT calibration or triangulation failed (cal1=${cal1.valid}, cal2=${cal2.valid}, maxErr=${maxErrM}).`,
    elapsedMs: Math.max(0, nowMs() - t0),
  };
}

/**
 * BIST-02: 3x3 Jacobi SVD Kabsch Pose Recovery on 50:1 Slender Body
 */
function runBist02KabschSlenderBody(): BistCheckResult {
  const t0 = nowMs();
  const tolerance = 1e-9; // radians

  // Anisotropic 50:1 slender body (length 2.50 m along X, 0.05 m diameter cross-section)
  const sourcePoints: Vec3[] = [
    [-1.25, 0.025, 0.0],
    [-0.6, -0.025, 0.015],
    [0.0, 0.02, -0.02],
    [0.45, -0.018, 0.022],
    [0.95, 0.025, 0.01],
    [1.25, -0.025, -0.012],
  ];

  // Exact analytical ZYX rotation matrix (roll=23.4 deg, pitch=-14.7 deg, yaw=37.2 deg)
  const r = (23.4 * Math.PI) / 180;
  const p = (-14.7 * Math.PI) / 180;
  const y = (37.2 * Math.PI) / 180;
  const cr = Math.cos(r);
  const sr = Math.sin(r);
  const cp = Math.cos(p);
  const sp = Math.sin(p);
  const cy = Math.cos(y);
  const sy = Math.sin(y);

  const Rtrue: [Vec3, Vec3, Vec3] = [
    [cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr],
    [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr],
    [-sp, cp * sr, cp * cr],
  ];
  const tTrue: Vec3 = [1.42, -0.85, 3.15];

  const targetPoints: Vec3[] = sourcePoints.map((pt) => [
    Rtrue[0][0] * pt[0] + Rtrue[0][1] * pt[1] + Rtrue[0][2] * pt[2] + tTrue[0],
    Rtrue[1][0] * pt[0] + Rtrue[1][1] * pt[1] + Rtrue[1][2] * pt[2] + tTrue[1],
    Rtrue[2][0] * pt[0] + Rtrue[2][1] * pt[1] + Rtrue[2][2] * pt[2] + tTrue[2],
  ]);

  const pose = solveKabschRigidBody3D(sourcePoints, targetPoints);

  // Geodesic rotation error: acos(clamp((trace(R_true^T * R_est) - 1) / 2, -1, 1))
  let trace = 0;
  for (let i = 0; i < 3; i++) {
    for (let k = 0; k < 3; k++) {
      trace += Rtrue[k][i] * pose.R[k][i];
    }
  }
  const cosAngle = Math.max(-1, Math.min(1, (trace - 1) * 0.5));
  const rotErrRad = Math.acos(cosAngle);
  const transErrM = Math.hypot(
    pose.t[0] - tTrue[0],
    pose.t[1] - tTrue[1],
    pose.t[2] - tTrue[2]
  );

  const passed =
    pose.valid &&
    Number.isFinite(rotErrRad) &&
    rotErrRad < tolerance &&
    Number.isFinite(transErrM) &&
    transErrM < 1e-9;

  return {
    id: 'BIST-02',
    name: '3x3 Jacobi SVD Kabsch (50:1 Slender Body)',
    standardRef: 'Umeyama (1991) / ISO 1151-1 6-DOF Pose',
    measuredResidual: Number.isFinite(rotErrRad) ? rotErrRad : 999,
    tolerance,
    unit: 'rad',
    passed,
    detail: passed
      ? `50:1 slender missile pose recovered with rotation error ${rotErrRad.toExponential(2)} rad and translation error ${transErrM.toExponential(2)} m.`
      : `Kabsch solver failed tolerance (valid=${pose.valid}, rotErr=${rotErrRad}, transErr=${transErrM}).`,
    elapsedMs: Math.max(0, nowMs() - t0),
  };
}

/**
 * BIST-03: Brown-Conrady Radial + Tangential Distortion Round-Trip
 */
function runBist03BrownConrady(): BistCheckResult {
  const t0 = nowMs();
  const tolerance = 1e-6; // pixels

  const params: LensDistortionParams = {
    enabled: true,
    k1: -0.185,
    k2: 0.042,
    p1: 0.0018,
    p2: -0.0014,
    k3: -0.0085,
  };
  const u0 = 640;
  const v0 = 360;
  const scale = 1000;

  const testPixels: Array<[number, number]> = [
    [120, 80],
    [640, 80],
    [1160, 80],
    [120, 360],
    [640, 360],
    [1160, 360],
    [120, 640],
    [640, 640],
    [1160, 640],
  ];

  let maxErrPx = 0;
  let allConverged = true;

  for (const [u, v] of testPixels) {
    const distorted = applyBrownConradyDistortion(u, v, u0, v0, params, scale);
    const recovered = undistortBrownConradyPoint(
      distorted.u,
      distorted.v,
      u0,
      v0,
      params,
      scale,
      40,
      1e-11
    );
    if (!recovered.converged) {
      allConverged = false;
    }
    const errPx = Math.hypot(recovered.u - u, recovered.v - v);
    if (errPx > maxErrPx) maxErrPx = errPx;
  }

  const passed = allConverged && Number.isFinite(maxErrPx) && maxErrPx < tolerance;
  return {
    id: 'BIST-03',
    name: 'Brown-Conrady Distortion Round-Trip',
    standardRef: 'Brown (1966) / JCGM 100 Optical Model',
    measuredResidual: Number.isFinite(maxErrPx) ? maxErrPx : 999,
    tolerance,
    unit: 'px',
    passed,
    detail: passed
      ? `9/9 full-frame coordinates (k1,k2,p1,p2,k3) inverted within ${maxErrPx.toExponential(2)} px.`
      : `Brown-Conrady round-trip exceeded tolerance (converged=${allConverged}, maxErrPx=${maxErrPx}).`,
    elapsedMs: Math.max(0, nowMs() - t0),
  };
}

/**
 * BIST-04: Non-Uniform Fritsch-Carlson PCHIP Parabolic Gravity Recovery
 */
function runBist04PchipGravity(): BistCheckResult {
  const t0 = nowMs();
  const G_TRUE = 9.80665;
  const tolerance = 0.05; // m/s^2 (~0.5% of standard gravity on irregular dropped-frame cadence)

  // Deterministic non-uniform timestamps mimicking irregular high-speed cadence / dropped frames
  const dtPattern = [0.017, 0.023, 0.031, 0.019, 0.029, 0.016, 0.024];
  const times: number[] = [0.0];
  let accT = 0;
  for (let i = 0; i < 32; i++) {
    accT += dtPattern[i % dtPattern.length];
    times.push(Number(accT.toFixed(6)));
  }
  const values = times.map((t) => -0.5 * G_TRUE * t * t);
  const slopes = computeNonUniformPchipSlopes(times, values);

  // Verify zero-extrapolation guard outside [t_0, t_{n-1}]
  const leftExtrap = evaluateNonUniformPchip(times, values, -0.02, slopes);
  const rightExtrap = evaluateNonUniformPchip(times, values, times[times.length - 1] + 0.02, slopes);
  const extrapGuardOk = leftExtrap === null && rightExtrap === null;

  // Verify exact knot preservation on interior knot
  const midKnotIdx = 12;
  const knotEval = evaluateNonUniformPchip(times, values, times[midKnotIdx], slopes);
  const knotExactOk =
    knotEval !== null &&
    knotEval.isExact &&
    Math.abs(knotEval.value - values[midKnotIdx]) < 1e-12;

  // Resample on a uniform interior grid [0.16, 0.56] s (dt = 0.02 s) and differentiate
  const dtUniform = 0.02;
  const sampleCount = 21;
  const sampledY: number[] = [];
  let evalOk = true;
  for (let k = 0; k < sampleCount; k++) {
    const tau = 0.16 + k * dtUniform;
    const res = evaluateNonUniformPchip(times, values, tau, slopes);
    if (!res || !Number.isFinite(res.value)) {
      evalOk = false;
      break;
    }
    sampledY.push(res.value);
  }

  let accSum = 0;
  let accCount = 0;
  if (evalOk && sampledY.length >= 3) {
    for (let k = 1; k < sampledY.length - 1; k++) {
      const ay = (sampledY[k + 1] - 2 * sampledY[k] + sampledY[k - 1]) / (dtUniform * dtUniform);
      accSum += ay;
      accCount += 1;
    }
  }

  const gRecovered = accCount > 0 ? -(accSum / accCount) : NaN;
  const residual = Number.isFinite(gRecovered) ? Math.abs(gRecovered - G_TRUE) : 999;
  const passed = extrapGuardOk && knotExactOk && evalOk && residual < tolerance;

  return {
    id: 'BIST-04',
    name: 'Non-Uniform Fritsch-Carlson PCHIP Gravity',
    standardRef: 'Fritsch-Carlson (1980) / Stereo Event-Time Fusion',
    measuredResidual: residual,
    tolerance,
    unit: 'm/s^2',
    passed,
    detail: passed
      ? `Recovered g = ${gRecovered.toFixed(5)} m/s^2 vs 9.80665 m/s^2 (|err| = ${residual.toExponential(2)} m/s^2; zero-extrapolation & exact-knot verified).`
      : `PCHIP verification failed (g=${gRecovered}, extrapGuard=${extrapGuardOk}, knotExact=${knotExactOk}).`,
    elapsedMs: Math.max(0, nowMs() - t0),
  };
}

/**
 * BIST-05: NABL-141 Welch-Satterthwaite nu_eff & JCGM 100 Table G.2 Exact Knots + Clause G.4.1 Truncation
 */
function runBist05WelchSatterthwaiteTableG2(): BistCheckResult {
  const t0 = nowMs();
  const tolerance = 1e-12;

  const expectedKnots: Array<[number, number]> = [
    [10, 2.28],
    [12, 2.23],
    [14, 2.2],
    [15, 2.18],
    [20, 2.13],
    [50, 2.05],
    [Infinity, 2.0],
  ];

  let maxErr = 0;
  for (const [nu, expectedK] of expectedKnots) {
    const actualK = lookupGumCoverageFactorK9545(nu, NABL141_DEFAULT_PROFILE);
    const err = Math.abs(actualK - expectedK);
    if (err > maxErr) maxErr = err;
  }

  // JCGM 100 Clause G.4.1 conservative integer floor truncation checks
  const trunc12 = Math.abs(lookupGumCoverageFactorK9545(12.9, NABL141_DEFAULT_PROFILE) - 2.23);
  const trunc14 = Math.abs(lookupGumCoverageFactorK9545(14.99, NABL141_DEFAULT_PROFILE) - 2.2);
  if (trunc12 > maxErr) maxErr = trunc12;
  if (trunc14 > maxErr) maxErr = trunc14;

  // Analytical Welch-Satterthwaite check 1: Type A (u=0.003, nu=10) + Type B (u=0.004, nu=Inf)
  const ws1 = computeWelchSatterthwaiteNuEff([
    { standardUncertainty: 0.003, sensitivityCoeff: 1, degreesOfFreedom: 10 },
    { standardUncertainty: 0.004, sensitivityCoeff: 1, degreesOfFreedom: Infinity },
  ]);
  const ws1Expected = 6250 / 81; // (0.005^4) / (0.003^4 / 10)
  const ws1Err = Math.abs(ws1 - ws1Expected);
  if (ws1Err > maxErr) maxErr = ws1Err;

  // Analytical Welch-Satterthwaite check 2: Two finite Type A components (u=3, nu=9) + (u=4, nu=16) -> nu_eff = 25
  const ws2 = computeWelchSatterthwaiteNuEff([
    { standardUncertainty: 3, sensitivityCoeff: 1, degreesOfFreedom: 9 },
    { standardUncertainty: 4, sensitivityCoeff: 1, degreesOfFreedom: 16 },
  ]);
  const ws2Err = Math.abs(ws2 - 25.0);
  if (ws2Err > maxErr) maxErr = ws2Err;

  const passed = Number.isFinite(maxErr) && maxErr < tolerance;
  return {
    id: 'BIST-05',
    name: 'NABL-141 Welch-Satterthwaite & Table G.2',
    standardRef: 'NABL-141 Issue 04 / JCGM 100 Clause G.4.1 & Table G.2',
    measuredResidual: Number.isFinite(maxErr) ? maxErr : 999,
    tolerance,
    unit: 'abs',
    passed,
    detail: passed
      ? `All 7 Table G.2 knots (10->2.28, 12->2.23, 14->2.20, 15->2.18, 20->2.13, 50->2.05, Inf->2.00), G.4.1 floor truncation, and nu_eff matched within ${maxErr.toExponential(2)}.`
      : `Welch-Satterthwaite or Table G.2 mismatch (maxErr=${maxErr}).`,
    elapsedMs: Math.max(0, nowMs() - t0),
  };
}

/**
 * BIST-06: IS/ISO/IEC 17025:2017 Clause 7.8.6 Guard-Band Conformity Boundaries (Upper & Lower)
 */
function runBist06Clause786GuardBand(): BistCheckResult {
  const t0 = nowMs();
  const tolerance = 0; // Zero status mismatches allowed

  const cases: Array<{
    name: string;
    params: Parameters<typeof evaluateClause786GuardBand>[0];
    expected: 'CONFORMING' | 'INDETERMINATE / GUARD-BAND RISK' | 'NON-CONFORMING';
  }> = [
    {
      name: 'upper-conforming',
      params: {
        id: 'u1',
        label: 'Upper Conforming',
        measuredValue: 8.0,
        expandedUncertainty: 1.5,
        toleranceLimit: 10.0,
        unit: 'mm',
        boundDirection: 'upper',
        guardBandMultiplier: 1.0,
      },
      expected: 'CONFORMING',
    },
    {
      name: 'upper-guard-band-risk',
      params: {
        id: 'u2',
        label: 'Upper Indeterminate',
        measuredValue: 9.2,
        expandedUncertainty: 1.5,
        toleranceLimit: 10.0,
        unit: 'mm',
        boundDirection: 'upper',
        guardBandMultiplier: 1.0,
      },
      expected: 'INDETERMINATE / GUARD-BAND RISK',
    },
    {
      name: 'upper-non-conforming',
      params: {
        id: 'u3',
        label: 'Upper Non-Conforming',
        measuredValue: 10.4,
        expandedUncertainty: 1.5,
        toleranceLimit: 10.0,
        unit: 'mm',
        boundDirection: 'upper',
        guardBandMultiplier: 1.0,
      },
      expected: 'NON-CONFORMING',
    },
    {
      name: 'lower-clearance-conforming',
      params: {
        id: 'l1',
        label: 'Store Separation Clearance Conforming',
        measuredValue: 0.2,
        expandedUncertainty: 0.025,
        toleranceLimit: 0.15,
        unit: 'm',
        boundDirection: 'lower',
        guardBandMultiplier: 1.0,
      },
      expected: 'CONFORMING',
    },
    {
      name: 'lower-clearance-guard-band-risk',
      params: {
        id: 'l2',
        label: 'Store Separation Clearance Guard-Band Risk',
        measuredValue: 0.165,
        expandedUncertainty: 0.025,
        toleranceLimit: 0.15,
        unit: 'm',
        boundDirection: 'lower',
        guardBandMultiplier: 1.0,
      },
      expected: 'INDETERMINATE / GUARD-BAND RISK',
    },
    {
      name: 'lower-clearance-non-conforming',
      params: {
        id: 'l3',
        label: 'Store Separation Clearance Non-Conforming',
        measuredValue: 0.12,
        expandedUncertainty: 0.025,
        toleranceLimit: 0.15,
        unit: 'm',
        boundDirection: 'lower',
        guardBandMultiplier: 1.0,
      },
      expected: 'NON-CONFORMING',
    },
  ];

  let mismatches = 0;
  for (const tc of cases) {
    const out = evaluateClause786GuardBand(tc.params);
    if (out.status !== tc.expected) {
      mismatches += 1;
    }
  }

  const passed = mismatches === 0;
  return {
    id: 'BIST-06',
    name: 'IS/ISO/IEC 17025 Cl. 7.8.6 Guard-Band Boundaries',
    standardRef: 'IS/ISO/IEC 17025:2017 Cl. 7.8.6 / ILAC-G8:09/2019',
    measuredResidual: mismatches,
    tolerance,
    unit: 'mismatches',
    passed,
    detail: passed
      ? '6/6 decision-rule boundary transitions verified (CONFORMING, INDETERMINATE / GUARD-BAND RISK, NON-CONFORMING across upper accuracy & lower store-clearance bounds).'
      : `${mismatches}/6 Clause 7.8.6 decision-rule boundary checks mismatched.`,
    elapsedMs: Math.max(0, nowMs() - t0),
  };
}

/**
 * Executes all 6 deterministic ground-truth Built-In Self-Test (BIST) checks
 * and seals the report with a canonical SHA-256 digest that strictly excludes timing jitter (`elapsedMs`).
 */
export function runBistVerificationSuite(options?: RunBistOptions): BistSuiteReport {
  const suiteStart = nowMs();
  const profile = options?.profile ?? NABL141_DEFAULT_PROFILE;
  const softwareVersion = options?.softwareVersion?.trim() || DEFAULT_SOFTWARE_VERSION;
  const clockDate = options?.now ? options.now() : new Date();
  const safeDate = Number.isFinite(clockDate.getTime()) ? clockDate : new Date(0);
  const executedUtcIso = safeDate.toISOString();
  const executedIstTimestamp = formatIstTimestamp(safeDate);

  const checks: BistCheckResult[] = [
    runBist01DltStereo(profile),
    runBist02KabschSlenderBody(),
    runBist03BrownConrady(),
    runBist04PchipGravity(),
    runBist05WelchSatterthwaiteTableG2(),
    runBist06Clause786GuardBand(),
  ];

  const passedCount = checks.filter((c) => c.passed).length;
  const overallPassed = passedCount === checks.length;
  const elapsedMs = Math.max(0, nowMs() - suiteStart);

  // Revision #5: Strictly exclude non-deterministic `elapsedMs` from canonical SHA-256 payload
  const deterministicDigestPayload = {
    suiteVersion: BIST_SUITE_VERSION,
    softwareVersion,
    profileId: profile.profileId,
    executedUtcIso,
    executedIstTimestamp,
    overallPassed,
    checks: checks.map((c) => ({
      id: c.id,
      name: c.name,
      standardRef: c.standardRef,
      measuredResidual: c.measuredResidual,
      tolerance: c.tolerance,
      unit: c.unit,
      passed: c.passed,
      detail: c.detail,
    })),
  };

  const canonicalReportSha256 = computeCanonicalObjectSha256Hex(deterministicDigestPayload);

  return {
    suiteVersion: BIST_SUITE_VERSION,
    softwareVersion,
    softwareClassification: SOFTWARE_CLASSIFICATION,
    cleanRoomDeclaration: CLEAN_ROOM_DECLARATION,
    applicableStandards: APPLICABLE_STANDARDS,
    profileId: profile.profileId,
    profileLabel: profile.displayName,
    executedUtcIso,
    executedIstTimestamp,
    overallPassed,
    passedCount,
    totalCount: checks.length,
    elapsedMs,
    checks,
    canonicalReportSha256,
  };
}
