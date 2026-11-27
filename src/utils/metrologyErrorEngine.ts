/**
 * @module metrologyErrorEngine
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard NABL-141 Issue 04; JCGM 100:2008 (GUM); IS/ISO/IEC 17025:2017 Cl. 7.8.6
 * @req REQ-MET-001, REQ-MET-002, REQ-MET-003, REQ-MET-004, REQ-MET-005
 * @determinism 100% Deterministic (Bottom-Up RSS; Welch-Satterthwaite Floor Truncation; Profile-Driven Cutoffs)
 * @units Length: m/mm | Angle: deg | Image: px | Velocity: m/s | Accel: m/s^2
 *
 * NABL-141 Issue 04 / JCGM 100 (GUM) & IS/ISO/IEC 17025:2017 Clause 7.8.6
 * Mode-Separated Optical Trajectory Metrology Error & Conformity Engine
 *
 * Implements three physically independent bottom-up GUM Root-Sum-Square (RSS) engines:
 *   - Mode A: 2D Planar Single-Camera Kinematics (X, Y only; Type B sqrt(3) distortion & bar bounds)
 *   - Mode B: 3D Stereo Photogrammetry (X, Y, Z only; GDOP epipolar + non-double-counted excess skew + sync)
 *   - Mode C: Monocular 6-DOF Rigid-Body & Store Separation (Separate Translational [mm] & Rotational [deg] GUM)
 *
 * Computes exact Welch-Satterthwaite effective degrees of freedom (nu_eff), GUM Table G.2
 * Student's t coverage factor k_95.45(nu_eff) with Clause G.4.1 conservative floor truncation,
 * true variance shares (u_i^2 / u_c^2) * 100%, small-span micro-displacement guards (S < 0.10 m),
 * and IS/ISO/IEC 17025:2017 Clause 7.8.6 Guard-Band conformity decisions.
 */

import {
  PointStep,
  PlotVariable,
  GraphAxisVariable,
  GraphTransformMode,
  GraphConfig,
  Calibration,
  TriangulationConfig,
  SignalFilterConfig,
  AngleUnit,
  MetrologyGrade,
  GuardBandConformityStatus,
  GuardBandEvaluation,
  GumUncertaintyType,
  GumDistributionType,
  FrameErrorMetrics,
  MetrologyBudgetSource,
  MetrologySubDomainReport,
  AnalysisErrorReport,
} from '../types';
import {
  applySavitzkyGolayFilter,
  isTranslationalChannel,
  getChannelUnit,
  getChannelLabel,
  getStepEventTime,
  getStepUniqueKey,
} from './sixChannelGraphing';

import {
  MetrologyStandardsProfile,
  MetrologyProfilePresetId,
  NABL141_DEFAULT_PROFILE,
  resolveMetrologyStandardsProfile,
  buildDecisionRule17025Statement,
} from '../config/metrologyStandardsProfile';
import {
  AmbientRangeEnvironment,
  MetrologicalTraceabilityRecord,
  computeAmbientPhysics,
  resolveSoundSpeedMps,
} from './metrologicalTraceability';

import {
  ISO_17025_DISCLOSURES,
  SOFTWARE_CLASSIFICATION,
} from '../config/appReleaseMeta';

export const DECISION_RULE_17025_STATEMENT =
  ISO_17025_DISCLOSURES.decisionRuleStatement;

export const SOFTWARE_CLASSIFICATION_STATEMENT = SOFTWARE_CLASSIFICATION;

export const MICRO_DISPLACEMENT_SPAN_THRESHOLD_M =
  NABL141_DEFAULT_PROFILE.microDisplacementSpanThresholdM;

export interface MetrologyEvaluationContext {
  analysisMode?: '2D' | '3D' | '6DOF' | '2d' | '3d_stereo' | '6dof';
  calibration?: Calibration;
  triangulation?: TriangulationConfig;
  fps?: number;
  fpsCam2?: number;
  isAutoTracked?: boolean;
  characteristicLengthMeters?: number;
  /** Optional 6-DOF minimum store-to-pylon clearance safe limit in meters (defaults to active profile) */
  minClearanceSafeLimitM?: number;
  /** Versioned metrology standards profile preset or custom override (defaults to NABL141_DEFAULT) */
  profile?: MetrologyProfilePresetId | Partial<MetrologyStandardsProfile> | null;
  /** CSIR-NPL / NABL artifact traceability certificate metadata */
  traceability?: Partial<MetrologicalTraceabilityRecord> | null;
  /** Ambient test range environment (T, P, RH, dT) for local speed of sound & thermal correction */
  ambientEnvironment?: Partial<AmbientRangeEnvironment> | null;
  /** Optional explicit local speed of sound override (m/s) */
  soundSpeedMps?: number;
}

export interface RawGumComponent {
  id: string;
  sourceLabel: string;
  category: MetrologyBudgetSource['category'];
  uncertaintyType: GumUncertaintyType;
  distribution: GumDistributionType;
  divisor: number;
  halfWidth: number; // a_i such that halfWidth / divisor === standardUncertainty
  sensitivityCoeff: number; // c_i
  standardUncertainty: number; // u_i in base unit ('m' or 'deg')
  degreesOfFreedom: number; // n - 1 for Type A; Infinity for Type B
  unit: 'm' | 'deg';
  standardRef: string;
  absoluteValueOverride?: string;
}

/**
 * Exact JCGM 100 Table G.2 lookup for p = 95.45% with Clause G.4.1 conservative truncation
 * (`nuFloor = Math.max(1, Math.floor(nuEff))`) and reciprocal (`1/nu`) interpolation across
 * profile-supplied knots so k is never under-estimated.
 */
export function lookupGumCoverageFactorK9545(
  nuEff: number,
  profile: MetrologyStandardsProfile = NABL141_DEFAULT_PROFILE
): number {
  const kInf = profile.tableG2Inf;
  if (nuEff === Infinity || nuEff >= 1e6) {
    return kInf;
  }
  if (!Number.isFinite(nuEff) || nuEff <= 0) {
    return kInf;
  }

  // JCGM 100 Clause G.4.1 conservative integer floor truncation
  const nuFloor = Math.max(1, Math.floor(nuEff));

  const sortedKnots: Array<[number, number]> = Object.entries(profile.tableG2Knots)
    .map(([k, v]) => [Number(k), v] as [number, number])
    .filter(([nu, val]) => Number.isFinite(nu) && nu > 0 && Number.isFinite(val))
    .sort((a, b) => a[0] - b[0]);

  if (sortedKnots.length === 0) {
    return kInf;
  }

  if (nuFloor <= sortedKnots[0][0]) {
    return sortedKnots[0][1];
  }

  const [maxNu, maxK] = sortedKnots[sortedKnots.length - 1];
  if (nuFloor >= maxNu) {
    // Smooth reciprocal (1/nu) approach from maxKnot (e.g. 200 -> 2.01) to Infinity (2.00)
    return Number((kInf + (maxK - kInf) * (maxNu / nuFloor)).toFixed(4));
  }

  for (let i = 0; i < sortedKnots.length; i++) {
    const [knotNu, knotK] = sortedKnots[i];
    if (nuFloor === knotNu) {
      return knotK;
    }
    if (nuFloor < knotNu && i > 0) {
      const [prevNu, prevK] = sortedKnots[i - 1];
      // Reciprocal interpolation on 1/nu matches Student's t curvature accurately across wide knots (50 -> 100 -> 200)
      const invPrev = 1 / prevNu;
      const invNext = 1 / knotNu;
      const invCur = 1 / nuFloor;
      const t = (invPrev - invCur) / (invPrev - invNext);
      return Number((prevK + t * (knotK - prevK)).toFixed(4));
    }
  }

  return kInf;
}

/**
 * Computes Welch-Satterthwaite effective degrees of freedom:
 *   nu_eff = u_c^4 / sum_i ( (c_i * u_i)^4 / nu_i )
 * Type B components with nu_i = Infinity contribute 0 to the denominator.
 */
export function computeWelchSatterthwaiteNuEff(
  components: ReadonlyArray<{
    standardUncertainty?: number;
    sensitivityCoeff?: number;
    degreesOfFreedom?: number;
  }>
): number {
  let u2Sum = 0;
  let denom = 0;
  for (const c of components) {
    const u = Math.abs((c.sensitivityCoeff ?? 1) * (c.standardUncertainty ?? 0));
    if (!Number.isFinite(u) || u <= 0) continue;
    u2Sum += u * u;
    const nu = c.degreesOfFreedom ?? Infinity;
    if (Number.isFinite(nu) && nu > 0) {
      denom += Math.pow(u, 4) / nu;
    }
  }
  if (u2Sum <= 0 || denom <= 1e-36) {
    return Infinity;
  }
  return (u2Sum * u2Sum) / denom;
}

/**
 * Formats effective degrees of freedom for tables, headers, and PDF narratives (WinAnsi safe).
 */
export function formatNuEff(nuEff: number | undefined): string {
  if (nuEff === undefined || !Number.isFinite(nuEff) || nuEff >= 1e5) {
    return 'Inf';
  }
  return String(Math.max(1, Math.floor(nuEff)));
}

/**
 * IS/ISO/IEC 17025:2017 Clause 7.8.6 Guard-Band Decision Rule evaluator.
 *   Upper-bounded (y <= T):
 *     CONFORMING                      iff y + U <= T
 *     INDETERMINATE / GUARD-BAND RISK iff y <= T < y + U
 *     NON-CONFORMING                  iff y > T
 *   Lower-bounded (y >= T, e.g., 6-DOF minimum clearance):
 *     CONFORMING                      iff y - U >= T
 *     INDETERMINATE / GUARD-BAND RISK iff y >= T > y - U
 *     NON-CONFORMING                  iff y < T
 */
export function evaluateClause786GuardBand(params: {
  id: string;
  label: string;
  measuredValue: number;
  expandedUncertainty: number;
  toleranceLimit: number;
  unit: string;
  boundDirection: 'upper' | 'lower';
  guardBandMultiplier?: number;
}): GuardBandEvaluation {
  const y = Number.isFinite(params.measuredValue) ? params.measuredValue : 0;
  const U = Math.max(0, Number.isFinite(params.expandedUncertainty) ? params.expandedUncertainty : 0);
  const wMult =
    typeof params.guardBandMultiplier === 'number' &&
    Number.isFinite(params.guardBandMultiplier) &&
    params.guardBandMultiplier >= 0
      ? params.guardBandMultiplier
      : 1.0;
  const w = wMult * U;
  const T = params.toleranceLimit;

  let status: GuardBandConformityStatus;
  let summary: string;

  if (params.boundDirection === 'upper') {
    if (y > T) {
      status = 'NON-CONFORMING';
      summary = `${y.toFixed(3)} ${params.unit} > Limit ${T.toFixed(3)} ${params.unit}`;
    } else if (y + w <= T) {
      status = 'CONFORMING';
      summary = `${y.toFixed(3)} + ${w.toFixed(3)} <= ${T.toFixed(3)} ${params.unit}`;
    } else {
      status = 'INDETERMINATE / GUARD-BAND RISK';
      summary = `${y.toFixed(3)} <= ${T.toFixed(3)} < ${(y + w).toFixed(3)} ${params.unit}`;
    }
  } else {
    if (y < T) {
      status = 'NON-CONFORMING';
      summary = `${y.toFixed(3)} ${params.unit} < Safe Limit ${T.toFixed(3)} ${params.unit}`;
    } else if (y - w >= T) {
      status = 'CONFORMING';
      summary = `${y.toFixed(3)} - ${w.toFixed(3)} >= ${T.toFixed(3)} ${params.unit}`;
    } else {
      status = 'INDETERMINATE / GUARD-BAND RISK';
      summary = `${y.toFixed(3)} >= ${T.toFixed(3)} > ${(y - w).toFixed(3)} ${params.unit}`;
    }
  }

  return {
    id: params.id,
    label: params.label,
    measuredValue: y,
    expandedUncertainty: U,
    toleranceLimit: T,
    unit: params.unit,
    boundDirection: params.boundDirection,
    status,
    summary,
  };
}

function worstGuardBandStatus(evals: GuardBandEvaluation[]): GuardBandConformityStatus {
  if (evals.some((e) => e.status === 'NON-CONFORMING')) return 'NON-CONFORMING';
  if (evals.some((e) => e.status === 'INDETERMINATE / GUARD-BAND RISK')) {
    return 'INDETERMINATE / GUARD-BAND RISK';
  }
  return 'CONFORMING';
}

function worstGrade(grades: MetrologyGrade[]): MetrologyGrade {
  if (grades.includes('C')) return 'C';
  if (grades.includes('B')) return 'B';
  return 'A';
}

/**
 * Returns clean, unprefixed NABL-141 grade tier titles from the active profile (never prefixed with "GRADE X").
 */
export function getMetrologyGradeTierLabel(
  grade: MetrologyGrade,
  profile: MetrologyStandardsProfile = NABL141_DEFAULT_PROFILE
): string {
  return profile.gradeTierLabels[grade];
}

/**
 * Formats a grade + tier label cleanly without ever duplicating "GRADE C - GRADE C".
 */
export function formatMetrologyGradeDisplay(
  grade: MetrologyGrade,
  tierLabel?: string,
  profile: MetrologyStandardsProfile = NABL141_DEFAULT_PROFILE
): string {
  const raw = (tierLabel || getMetrologyGradeTierLabel(grade, profile)).trim();
  const stripped = raw
    .replace(/^GRADE\s+[ABC]\s*[-:()]?\s*/i, '')
    .replace(/^\((.+)\)$/, '$1')
    .trim();
  const cleanTier = stripped || getMetrologyGradeTierLabel(grade, profile);
  return `Grade ${grade} (${cleanTier})`;
}

/**
 * Classifies span-normalized 1-sigma RMS error % against the active profile's NRMSE cutoffs.
 */
export function classifyMetrologyGrade(
  rmsErrorPct: number,
  profile: MetrologyStandardsProfile = NABL141_DEFAULT_PROFILE
): {
  grade: MetrologyGrade;
  label: string;
  description: string;
} {
  let grade: MetrologyGrade;
  if (!Number.isFinite(rmsErrorPct) || rmsErrorPct <= profile.gates2D.gradeANrmsePct) {
    grade = 'A';
  } else if (rmsErrorPct <= profile.gates2D.gradeBNrmsePct) {
    grade = 'B';
  } else {
    grade = 'C';
  }
  const tier = getMetrologyGradeTierLabel(grade, profile);
  return {
    grade,
    label: tier,
    description: tier,
  };
}

/**
 * Returns the physical characteristic reference floor L_ref for any channel
 * so that zero-crossings (e.g. Z = 0, Pitch = 0 deg, Vz = 0) never divide by zero.
 */
export function getCharacteristicReferenceFloor(
  variable: GraphAxisVariable,
  angleUnit: AngleUnit = 'deg',
  characteristicLengthMeters: number = 1.0
): number {
  const safeLen = Math.max(0.05, Number.isFinite(characteristicLengthMeters) ? characteristicLengthMeters : 1.0);

  if (variable === 't') return 1.0;
  if (isTranslationalChannel(variable)) return safeLen;

  if (variable === 'roll' || variable === 'pitch' || variable === 'yaw') {
    const degFloor = 10.0;
    return angleUnit === 'rad' ? (degFloor * Math.PI) / 180 : degFloor;
  }
  if (variable === 'omegaRoll' || variable === 'omegaPitch' || variable === 'omegaYaw') {
    const rateFloor = 30.0;
    return angleUnit === 'rad' ? (rateFloor * Math.PI) / 180 : rateFloor;
  }
  if (variable === 'alphaRoll' || variable === 'alphaPitch' || variable === 'alphaYaw') {
    const accelFloor = 100.0;
    return angleUnit === 'rad' ? (accelFloor * Math.PI) / 180 : accelFloor;
  }
  if (variable === 'vx' || variable === 'vy' || variable === 'vz' || variable === 'v') {
    return 1.0;
  }
  if (variable === 'ax' || variable === 'ay' || variable === 'az' || variable === 'a') {
    return 9.80665;
  }
  if (variable === 'mach') return 0.1;
  if (variable === 'gForce') return 1.0;
  if (variable === 'kineticEnergy' || variable === 'potentialEnergy' || variable === 'totalEnergy') {
    return 1.0;
  }
  if (variable === 'errorPct') return 100.0;
  if (variable === 'reprojResidualPx') return 5.0;
  if (variable === 'triangulationSkewMm') return 10.0;

  return 1.0;
}

/**
 * Computes the Zero-Phase Butterworth or Savitzky-Golay noise-bandwidth attenuation factor:
 *   eta_filt = min(1, sqrt(2 * f_c * dt))
 * Prevents high-speed (1,000+ fps) finite-difference derivative uncertainty from exploding.
 */
export function computeFilterNoiseAttenuationFactor(
  dtSeconds: number,
  filterConfig?: SignalFilterConfig
): number {
  const safeDt = Math.max(1e-6, Number.isFinite(dtSeconds) && dtSeconds > 0 ? dtSeconds : 0.002);
  const sampleRateHz = 1 / safeDt;

  if (filterConfig && filterConfig.type === 'raw') {
    return 1.0;
  }

  let effectiveCutoffHz = Math.min(45, 0.15 * sampleRateHz);

  if (filterConfig) {
    if (filterConfig.type === 'butterworth') {
      effectiveCutoffHz = Math.max(1, Math.min(0.49 * sampleRateHz, filterConfig.cutoffHz || 45));
    } else if (filterConfig.type === 'savgol') {
      const W = Math.max(5, filterConfig.windowSize || 7);
      const P = filterConfig.polyOrder || 2;
      effectiveCutoffHz = Math.max(1, ((0.443 * (P + 1)) / W) * sampleRateHz);
    }
  }

  const eta = Math.sqrt(2 * effectiveCutoffHz * safeDt);
  return Math.max(0.01, Math.min(1.0, Number.isFinite(eta) ? eta : 1.0));
}

/**
 * Zero-Division Safe Instantaneous Relative Error Percentage:
 *   epsilon_i % = (|sigma_i| / max(|y_i|, Span(y), L_ref)) * 100%
 */
export function computeZeroSafeErrorPct(
  sigmaAbs: number,
  yVal: number | null | undefined,
  spanY: number,
  refFloor: number
): number {
  const safeSigma = Math.abs(Number.isFinite(sigmaAbs) ? sigmaAbs : 0);
  const absY = yVal != null && Number.isFinite(yVal) ? Math.abs(yVal) : 0;
  const safeSpan = Number.isFinite(spanY) && spanY > 0 ? spanY : 0;
  const safeFloor = Math.max(1e-6, Number.isFinite(refFloor) && refFloor > 0 ? refFloor : 1.0);

  const denominator = Math.max(absY, safeSpan, safeFloor);
  const pct = (safeSigma / denominator) * 100.0;
  return Number.isFinite(pct) ? Math.min(100.0, Math.max(0.0, pct)) : 0.0;
}

/**
 * Mode A helper: 2D Planar Kinematics Error Metrics (preserved & aligned with Type B sqrt(3) bar tolerance).
 */
export function compute2DKinematicsErrorMetrics(params: {
  calibrationStickPx?: number;
  subPixelSigmaPx?: number;
  rawSeries: number[];
  smoothedSeries?: number[];
  characteristicLengthMeters?: number;
}): {
  calibrationErrorPct: number;
  kinematicResidualRMSE: number;
  kinematicErrorPct: number;
  combinedErrorPct: number;
  overallAccuracyPct: number;
  residuals: number[];
} {
  const stickPx = Math.max(25, params.calibrationStickPx ?? 420);
  const sigmaPx = Math.max(0.02, params.subPixelSigmaPx ?? 0.15);

  const calibrationErrorPct = ((Math.SQRT2 * sigmaPx) / stickPx) * 100.0;
  const raw = params.rawSeries.filter((v) => Number.isFinite(v));
  if (raw.length === 0) {
    return {
      calibrationErrorPct,
      kinematicResidualRMSE: 0,
      kinematicErrorPct: 0,
      combinedErrorPct: calibrationErrorPct,
      overallAccuracyPct: Math.max(0, 100 - calibrationErrorPct),
      residuals: [],
    };
  }

  const smooth =
    params.smoothedSeries && params.smoothedSeries.length === raw.length
      ? params.smoothedSeries
      : raw.length >= 5
      ? applySavitzkyGolayFilter(raw, 7, 2)
      : raw;

  const residuals = raw.map((v, idx) => v - smooth[idx]);
  const sumSq = residuals.reduce((acc, r) => acc + r * r, 0);
  const kinematicResidualRMSE = Math.sqrt(sumSq / raw.length);

  const minY = Math.min(...raw);
  const maxY = Math.max(...raw);
  const spanY = maxY - minY;
  const refFloor = Math.max(0.05, params.characteristicLengthMeters ?? 1.0);
  const denom = Math.max(spanY, refFloor);

  const kinematicErrorPct = (kinematicResidualRMSE / denom) * 100.0;
  const combinedErrorPct = Math.hypot(calibrationErrorPct, kinematicErrorPct);
  const overallAccuracyPct = Math.max(0, 100.0 - combinedErrorPct);

  return {
    calibrationErrorPct,
    kinematicResidualRMSE,
    kinematicErrorPct,
    combinedErrorPct,
    overallAccuracyPct,
    residuals,
  };
}

/**
 * Mode B helper: 3D Stereo Photogrammetry Error Metrics (non-double-counted excess skew).
 */
export function compute3DStereoTriangulationErrorMetrics(params: {
  reprojErrCam1Px: number;
  reprojErrCam2Px: number;
  raySkewMeters: number;
  speedMps?: number;
  syncTimingJitterSec?: number;
  max3DDisplacementMeters: number;
  calibrationVolumeLengthMeters?: number;
  avgPxPerMeter?: number;
  convergenceAngleDeg?: number;
}): {
  epipolarReprojPx: number;
  sigma3DMeters: number;
  raySkewMm: number;
  error3DPct: number;
  accuracy3DPct: number;
} {
  const e1 = Math.max(0, params.reprojErrCam1Px);
  const e2 = Math.max(0, params.reprojErrCam2Px);
  const epipolarReprojPx = Math.sqrt((e1 * e1 + e2 * e2) / 2);

  const avgScale = Math.max(20, params.avgPxPerMeter ?? 400);
  const gammaRad = (Math.max(1, Math.min(179, params.convergenceAngleDeg ?? 60)) * Math.PI) / 180;
  const sigmaEpiMeters = epipolarReprojPx / avgScale;
  const uTriang = sigmaEpiMeters / (Math.SQRT2 * Math.sin(gammaRad));

  // Strict meter-unit excess geometric ray skew (never double-counting epipolar noise)
  const dSkewMeters = Math.abs(params.raySkewMeters);
  const uSkewExcess = Math.max(0, dSkewMeters / 2 - sigmaEpiMeters);

  const speed = Math.abs(params.speedMps ?? 0);
  const dtJitter = Math.abs(params.syncTimingJitterSec ?? 0);
  const uSync = (speed * dtJitter) / Math.sqrt(3);

  const sigma3DMeters = Math.hypot(uTriang, uSkewExcess, uSync);
  const raySkewMm = dSkewMeters * 1000.0;

  const denom = Math.max(
    0.05,
    params.max3DDisplacementMeters,
    params.calibrationVolumeLengthMeters ?? 1.5
  );
  const error3DPct = Math.min(100, (sigma3DMeters / denom) * 100.0);
  const accuracy3DPct = Math.max(0, 100.0 - error3DPct);

  return {
    epipolarReprojPx,
    sigma3DMeters,
    raySkewMm,
    error3DPct,
    accuracy3DPct,
  };
}

/**
 * Mode C helper: Monocular 6-DOF Rigid-Body & Virtual Lever-Arm Error Metrics.
 */
export function compute6DofPoseErrorMetrics(params: {
  rmsePnpPx: number;
  bboxDiagonalPx?: number;
  sigmaPosMeters: number;
  sigmaAttDeg: [number, number, number];
  leverArmMeters?: [number, number, number];
  spanPosMeters: number;
  characteristicBodyLengthMeters?: number;
  spanAttDeg: number;
  refAttitudeFloorDeg?: number;
}): {
  pnpReprojErrorPct: number;
  virtualPointSigmaMeters: number;
  leverArmAmplificationMeters: number;
  posErrorPct: number;
  attErrorPct: number;
  combined6DofErrorPct: number;
  overall6DofAccuracyPct: number;
} {
  const bboxDiag = Math.max(40, params.bboxDiagonalPx ?? 320);
  const pnpReprojErrorPct = (Math.max(0, params.rmsePnpPx) / bboxDiag) * 100.0;

  const [rx, ry, rz] = params.leverArmMeters ?? [0, 0, 0];
  const [sRollDeg, sPitchDeg, sYawDeg] = params.sigmaAttDeg;
  const sRollRad = (sRollDeg * Math.PI) / 180;
  const sPitchRad = (sPitchDeg * Math.PI) / 180;
  const sYawRad = (sYawDeg * Math.PI) / 180;

  const cx = ry * sYawRad - rz * sPitchRad;
  const cy = rz * sRollRad - rx * sYawRad;
  const cz = rx * sPitchRad - ry * sRollRad;
  const leverArmAmplificationMeters = Math.hypot(cx, cy, cz);

  const virtualPointSigmaMeters = Math.hypot(
    Math.max(0, params.sigmaPosMeters),
    leverArmAmplificationMeters
  );

  const posDenom = Math.max(
    0.05,
    params.spanPosMeters,
    params.characteristicBodyLengthMeters ?? 1.0
  );
  const posErrorPct = Math.min(100, (virtualPointSigmaMeters / posDenom) * 100.0);

  const meanAttSigmaDeg = Math.sqrt(
    (sRollDeg * sRollDeg + sPitchDeg * sPitchDeg + sYawDeg * sYawDeg) / 3
  );
  const attDenom = Math.max(5.0, params.spanAttDeg, params.refAttitudeFloorDeg ?? 10.0);
  const attErrorPct = Math.min(100, (meanAttSigmaDeg / attDenom) * 100.0);

  const combined6DofErrorPct = Math.sqrt((posErrorPct * posErrorPct + attErrorPct * attErrorPct) / 2);
  const overall6DofAccuracyPct = Math.max(0, 100.0 - combined6DofErrorPct);

  return {
    pnpReprojErrorPct,
    virtualPointSigmaMeters,
    leverArmAmplificationMeters,
    posErrorPct,
    attErrorPct,
    combined6DofErrorPct,
    overall6DofAccuracyPct,
  };
}

/**
 * Helper to read canonical per-step epipolar/PnP reprojection error in pixels.
 */
export function resolveStepReprojPx(step: PointStep): number | null {
  const candidates = [step.reprojErrorPx, step.triangulationResidual, step.reprojectionRMSE, step.residual];
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return val;
    }
  }
  return null;
}

/**
 * Helper to check whether a step has valid finite spatial coordinates and is not occluded/rejected.
 */
function isValidStepForMode(step: PointStep, mode: '2D' | '3D' | '6DOF'): boolean {
  if (step.rejected === true || step.valid === false) return false;
  if (!Number.isFinite(step.x) || !Number.isFinite(step.y)) return false;
  if (mode === '3D' && !step.isMonocularOnly && step.z !== undefined && !Number.isFinite(step.z)) {
    return false;
  }
  if (mode === '6DOF' && step.z !== undefined && !Number.isFinite(step.z)) {
    return false;
  }
  return true;
}

function normalizeAnalysisMode(
  rawMode: MetrologyEvaluationContext['analysisMode'],
  steps: PointStep[]
): '2D' | '3D' | '6DOF' {
  if (rawMode === '2D' || rawMode === '2d') return '2D';
  if (rawMode === '3D' || rawMode === '3d_stereo') return '3D';
  if (rawMode === '6DOF' || rawMode === '6dof') return '6DOF';

  const has6Dof = steps.some(
    (s) =>
      s.relativeFrames !== undefined ||
      s.sigmaRoll !== undefined ||
      s.sigmaPitch !== undefined ||
      s.markerCountM !== undefined ||
      s.virtualPoints !== undefined
  );
  if (has6Dof) return '6DOF';

  const has3D = steps.some(
    (s) =>
      s.cam2Px !== undefined ||
      s.cam2 !== undefined ||
      s.reconstructionError3D !== undefined ||
      (s.z !== undefined && Number.isFinite(s.z) && Math.abs(s.z) > 1e-6)
  );
  return has3D ? '3D' : '2D';
}

function formatPhysicalUncertainty(u: number, unit: 'm' | 'deg'): string {
  if (!Number.isFinite(u)) return unit === 'm' ? '0.000 mm' : '0.000 deg';
  if (unit === 'm') {
    return `+/- ${(u * 1000).toFixed(3)} mm`;
  }
  return `+/- ${u.toFixed(3)} deg`;
}

/**
 * Converts bottom-up GUM components into finalized MetrologyBudgetSource rows
 * with true RSS u_c, Welch-Satterthwaite nu_eff, exact Table G.2 k_95.45,
 * and variance shares (c_i * u_i)^2 / u_c^2 * 100% summing strictly to 100.0%.
 */
function finalizeGumBudget(
  rawComponents: RawGumComponent[],
  spanForRelativePct: number | null,
  unit: 'm' | 'deg',
  profile: MetrologyStandardsProfile = NABL141_DEFAULT_PROFILE
): {
  combinedUc: number;
  nuEff: number;
  coverageK: number;
  expandedU9545: number;
  rows: MetrologyBudgetSource[];
} {
  const varianceTerms = rawComponents.map((c) => {
    const eff = Math.abs(c.sensitivityCoeff * c.standardUncertainty);
    return Number.isFinite(eff) ? eff * eff : 0;
  });
  const totalVar = varianceTerms.reduce((acc, v) => acc + v, 0);
  const combinedUc = Math.sqrt(totalVar);
  const nuEff = computeWelchSatterthwaiteNuEff(rawComponents);
  const coverageK = lookupGumCoverageFactorK9545(nuEff, profile);
  const expandedU9545 = coverageK * combinedUc;

  // Compute exact variance shares summing strictly to 100.0%
  const rawShares = varianceTerms.map((v2) => (totalVar > 0 ? (v2 / totalVar) * 100.0 : 0));
  const roundedShares = rawShares.map((s) => Number(s.toFixed(1)));
  if (totalVar > 0 && roundedShares.length > 0) {
    const sumRounded = roundedShares.reduce((a, b) => a + b, 0);
    const diff = Number((100.0 - sumRounded).toFixed(1));
    if (Math.abs(diff) > 0 && Math.abs(diff) <= 0.5) {
      // Adjust largest non-zero component so displayed shares sum strictly to 100.0%
      let maxIdx = 0;
      for (let i = 1; i < rawShares.length; i++) {
        if (rawShares[i] > rawShares[maxIdx]) maxIdx = i;
      }
      roundedShares[maxIdx] = Number(Math.max(0, roundedShares[maxIdx] + diff).toFixed(1));
    }
  }

  const rows: MetrologyBudgetSource[] = rawComponents.map((c, idx) => {
    const effU = Math.abs(c.sensitivityCoeff * c.standardUncertainty);
    const relPct =
      spanForRelativePct !== null && spanForRelativePct > 0
        ? Number(((effU / spanForRelativePct) * 100.0).toFixed(4))
        : 0;
    const sharePct = roundedShares[idx];
    const absStr = c.absoluteValueOverride ?? formatPhysicalUncertainty(effU, unit);
    return {
      id: c.id,
      sourceLabel: c.sourceLabel,
      name: c.sourceLabel,
      category: c.category,
      uncertaintyType: c.uncertaintyType,
      distribution: c.distribution,
      divisor: c.divisor,
      halfWidth: c.halfWidth,
      sensitivityCoeff: c.sensitivityCoeff,
      standardUncertainty: c.standardUncertainty,
      degreesOfFreedom: c.degreesOfFreedom,
      unit: c.unit,
      contributionPct: relPct,
      errorPct: relPct,
      shareOfTotalPct: sharePct,
      sharePct,
      absoluteValueStr: absStr,
      physicalResidualLabel: absStr,
      standardRef: c.standardRef,
      description: c.standardRef,
    };
  });

  return {
    combinedUc,
    nuEff,
    coverageK,
    expandedU9545,
    rows,
  };
}

function estimateAverageDt(steps: PointStep[], fallbackFps?: number): number {
  let dtSum = 0;
  let dtCount = 0;
  for (let i = 1; i < steps.length; i++) {
    const dt = getStepEventTime(steps[i]) - getStepEventTime(steps[i - 1]);
    if (dt > 1e-7) {
      dtSum += dt;
      dtCount++;
    }
  }
  return dtCount > 0 ? dtSum / dtCount : fallbackFps && fallbackFps > 0 ? 1 / fallbackFps : 0.002;
}

function computeSpatialSpanAndRmsRadius(
  validSteps: PointStep[],
  includeZ: boolean
): { spanMeters: number; rRmsMeters: number; vRmsMps: number } {
  if (validSteps.length === 0) {
    return { spanMeters: 0, rRmsMeters: 0.5, vRmsMps: 0 };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let hasZ = false;
  let r2Sum = 0;
  let v2Sum = 0;
  let vCount = 0;

  for (const s of validSteps) {
    if (s.x < minX) minX = s.x;
    if (s.x > maxX) maxX = s.x;
    if (s.y < minY) minY = s.y;
    if (s.y > maxY) maxY = s.y;
    const zVal = includeZ && !s.isMonocularOnly && typeof s.z === 'number' && Number.isFinite(s.z) ? s.z : 0;
    if (includeZ && !s.isMonocularOnly && typeof s.z === 'number' && Number.isFinite(s.z)) {
      hasZ = true;
      if (s.z < minZ) minZ = s.z;
      if (s.z > maxZ) maxZ = s.z;
    }
    r2Sum += s.x * s.x + s.y * s.y + zVal * zVal;
    if (typeof s.v === 'number' && Number.isFinite(s.v)) {
      v2Sum += s.v * s.v;
      vCount++;
    } else if (
      typeof s.vx === 'number' &&
      Number.isFinite(s.vx) &&
      typeof s.vy === 'number' &&
      Number.isFinite(s.vy)
    ) {
      const vz = includeZ && typeof s.vz === 'number' && Number.isFinite(s.vz) ? s.vz : 0;
      v2Sum += s.vx * s.vx + s.vy * s.vy + vz * vz;
      vCount++;
    }
  }

  const dx = maxX - minX;
  const dy = maxY - minY;
  const dz = hasZ ? maxZ - minZ : 0;
  const spanMeters = Math.hypot(dx, dy, dz);
  const rRmsRaw = Math.sqrt(r2Sum / validSteps.length);
  // Characteristic radial lever from optical/world origin (bounded below by span/2 so shifted origins don't collapse)
  const rRmsMeters = Math.max(rRmsRaw, spanMeters * 0.5, 0.05);
  const vRmsMps = vCount > 0 ? Math.sqrt(v2Sum / vCount) : 0;

  return { spanMeters, rRmsMeters, vRmsMps };
}

function computeSeparateDerivativeBounds(
  uPosMeters: number,
  avgDt: number,
  etaFilt: number
): { sigmaVelocityMps: number; sigmaAccelMps2: number; etaFilt: number } {
  const effDt = Math.max(avgDt, 0.008);
  const effDt2 = Math.max(effDt, 0.025);
  const sigmaVelocityMps = uPosMeters * (1 / (Math.SQRT2 * effDt)) * etaFilt;
  const sigmaAccelMps2 = uPosMeters * (Math.sqrt(6) / (effDt2 * effDt2)) * (etaFilt * etaFilt);
  return {
    sigmaVelocityMps: Number(sigmaVelocityMps.toFixed(5)),
    sigmaAccelMps2: Number(sigmaAccelMps2.toFixed(4)),
    etaFilt: Number(etaFilt.toFixed(3)),
  };
}

/**
 * Evaluates canonical mode-separated NABL-141 / JCGM 100 (GUM) metrology certification
 * strictly from physical 2D, 3D Stereo, or Monocular 6-DOF geometry — never corrupted
 * by whichever arbitrary channel (e.g. phantom Roll or acceleration) is selected in the Plot UI.
 */
export function evaluateModeMetrologyReport(params: {
  steps: PointStep[];
  config?: Partial<GraphConfig>;
  context?: MetrologyEvaluationContext;
}): {
  mode: '2D' | '3D' | '6DOF';
  validStepCount: number;
  totalStepCount: number;
  validFramePct: number;
  spanMeters: number;
  isMicroDisplacementRegime: boolean;
  combinedUcMeters: number;
  expandedU9545Meters: number;
  nuEff: number;
  coverageK: number;
  spanNormalizedNrmsePct: number | null;
  expandedUncertaintyPct: number | null;
  overallAccuracyPct: number;
  meanReprojResidualPx: number | null;
  meanTriangulationSkewMm: number;
  isDltCalibrated: boolean;
  lensDistortionNotice: string | null;
  certificateExpired: boolean;
  daysPastExpiry: number;
  certificateExpiryNotice: string | null;
  ambientSoundSpeedMps: number;
  thermalScaleFactor: number;
  thermalCorrectionPpm: number;
  derivativeBounds: { sigmaVelocityMps: number; sigmaAccelMps2: number; etaFilt: number };
  markerCountsSummary?: { meanA: number; meanL: number; meanM: number; minM: number };
  translationalReport?: MetrologySubDomainReport;
  rotationalReport?: MetrologySubDomainReport;
  guardBandStatus: GuardBandConformityStatus;
  guardBandEvaluations: GuardBandEvaluation[];
  gradeGateReasons: string[];
  grade: MetrologyGrade;
  gradeLabel: string;
  budgetBreakdown: MetrologyBudgetSource[];
  canonicalChannelName: string;
  profileId: MetrologyProfilePresetId;
  profileVersion: string;
  decisionRuleStatement: string;
  softwareClassification: string;
} {
  const { steps, config, context } = params;
  const profile = resolveMetrologyStandardsProfile(context?.profile);
  const decisionRuleStatement = buildDecisionRule17025Statement(profile);
  const softwareClassification = profile.softwareClassification;
  const mode = normalizeAnalysisMode(context?.analysisMode, steps);
  const totalStepCount = steps.length;
  const validSteps = steps.filter((s) => isValidStepForMode(s, mode));
  const validStepCount = validSteps.length;
  const validFramePct = totalStepCount > 0 ? (validStepCount / totalStepCount) * 100.0 : 100.0;

  const avgDt = estimateAverageDt(validSteps.length > 0 ? validSteps : steps, context?.fps);
  const etaFilt = computeFilterNoiseAttenuationFactor(avgDt, config?.filterConfig);
  const subPixelSigmaPx =
    context?.isAutoTracked === false ? profile.subPixelManualSigmaPx : profile.subPixelAutoSigmaPx;

  // CSIR-NPL Traceability, Ambient Moist-Air Acoustics & Thermal Residual Physics
  const ambientPhysics = computeAmbientPhysics({
    ambient: context?.ambientEnvironment,
    traceability: context?.traceability,
    profile,
    nominalLengthMOverride:
      context?.traceability?.nominalLengthM ??
      context?.calibration?.worldLength ??
      context?.calibration?.realLength,
  });
  const ambientSoundSpeedMps = resolveSoundSpeedMps(
    context?.soundSpeedMps ??
      (context?.ambientEnvironment ? ambientPhysics.soundSpeedMps : undefined)
  );
  const hasCertifiedScaleUncertainty = Boolean(
    context?.traceability &&
      typeof context.traceability.expandedUncertaintyMm === 'number' &&
      Number.isFinite(context.traceability.expandedUncertaintyMm) &&
      context.traceability.expandedUncertaintyMm > 0
  );
  const certExpandedMeters = (context?.traceability?.expandedUncertaintyMm ?? 0) / 1000.0;
  const certCoverageK =
    context?.traceability?.coverageFactorK &&
    Number.isFinite(context.traceability.coverageFactorK) &&
    context.traceability.coverageFactorK >= 1
      ? context.traceability.coverageFactorK
      : 2.0;
  const certNominalL0 = ambientPhysics.nominalLengthM;
  const certNumberLabel = context?.traceability?.certificateNumber?.trim() || 'Traceable Artifact';
  const hasAmbientOrTraceability = Boolean(context?.ambientEnvironment || context?.traceability);
  const residualTempHalfWidthC =
    typeof context?.ambientEnvironment?.tempUncertaintyHalfWidthC === 'number' &&
    Number.isFinite(context.ambientEnvironment.tempUncertaintyHalfWidthC) &&
    context.ambientEnvironment.tempUncertaintyHalfWidthC >= 0
      ? context.ambientEnvironment.tempUncertaintyHalfWidthC
      : profile.defaultTempUncertaintyHalfWidthC;
  const scaleBarMaterial = context?.traceability?.scaleBarMaterial ?? 'invar';
  const certificateExpiryNotice = ambientPhysics.certificateExpired
    ? `EXPIRED CALIBRATION CERTIFICATE: ${certNumberLabel} is ${ambientPhysics.daysPastExpiry} day(s) past due (${context?.traceability?.calibrationDueDateIso || 'N/A'} < test ${context?.traceability?.testDateIso || 'N/A'}) — maximum grade capped at Grade ${profile.expiryCapGrade}.`
    : null;

  const buildCertScaleRow = (modeTag: '2d' | '3d' | '6dof', sRefMeters: number): RawGumComponent => {
    const scaledExpanded = certExpandedMeters * (sRefMeters / certNominalL0);
    const stdU = scaledExpanded / certCoverageK;
    return {
      id: `scale-cert-${modeTag}`,
      sourceLabel: 'CSIR-NPL / NABL Certificate Scale Uncertainty (U_cert / k_cert)',
      category: 'calibration',
      uncertaintyType: 'Type B',
      distribution: 'Normal',
      divisor: certCoverageK,
      halfWidth: scaledExpanded,
      sensitivityCoeff: 1,
      standardUncertainty: stdU,
      degreesOfFreedom: Infinity,
      unit: 'm',
      standardRef: `CSIR-NPL / NABL-141 Type B Normal (${certNumberLabel}, U=${(certExpandedMeters * 1000).toFixed(3)} mm, k=${certCoverageK.toFixed(2)}, L0=${certNominalL0.toFixed(3)} m)`,
    };
  };

  const buildThermalResidualRow = (
    modeTag: '2d' | '3d' | '6dof',
    sRefMeters: number
  ): RawGumComponent => {
    const aThermalMeters = Math.abs(ambientPhysics.alphaPerDegC) * residualTempHalfWidthC * sRefMeters;
    const uThermalMeters = aThermalMeters / Math.sqrt(3);
    return {
      id: `thermal-residual-${modeTag}`,
      sourceLabel: 'Scale-Bar Residual Thermal Expansion Uncertainty (u_dT)',
      category: 'calibration',
      uncertaintyType: 'Type B',
      distribution: 'Rectangular',
      divisor: Math.sqrt(3),
      halfWidth: aThermalMeters,
      sensitivityCoeff: 1,
      standardUncertainty: uThermalMeters,
      degreesOfFreedom: Infinity,
      unit: 'm',
      standardRef: `NABL-141 Type B Rect. (${scaleBarMaterial}, alpha=${(ambientPhysics.alphaPerDegC * 1e6).toFixed(1)} ppm/C, dT=+/-${residualTempHalfWidthC.toFixed(1)} C, div sqrt(3))`,
    };
  };

  // =========================================================================
  // MODE A: 2D PLANAR SINGLE-CAMERA KINEMATICS (X, Y ONLY)
  // =========================================================================
  if (mode === '2D') {
    const { spanMeters, rRmsMeters } = computeSpatialSpanAndRmsRadius(validSteps, false);
    const isMicroDisplacementRegime = spanMeters < profile.microDisplacementSpanThresholdM;
    const cal = context?.calibration;
    const pxPerMeter = Math.max(10, cal?.pixelsPerMeter ?? cal?.scale ?? profile.fallbackPxPerMeter);
    const stickLengthPx =
      cal?.pointA && cal?.pointB
        ? Math.max(20, Math.hypot(cal.pointB.x - cal.pointA.x, cal.pointB.y - cal.pointA.y))
        : Math.max(40, pxPerMeter * (cal?.worldLength ?? cal?.realLength ?? 1.0));
    const scaleTolRel = Math.max(0, cal?.scaleToleranceRel ?? profile.defaultScaleUncertaintyFraction);
    const isLensCalibrated = Boolean(cal?.lensDistortion?.enabled || cal?.lensDistortionCalibrated);

    // 1. Sub-pixel localization (Type A when >= 5 frames allow residual repeatability check, else Type B Normal)
    let uLocMeters = subPixelSigmaPx / pxPerMeter;
    let locType: GumUncertaintyType = 'Type B';
    let locNu = Infinity;
    let measuredPxRms: number = subPixelSigmaPx;
    if (validSteps.length >= 5) {
      const xs = validSteps.map((s) => s.x);
      const ys = validSteps.map((s) => s.y);
      const smX = applySavitzkyGolayFilter(xs, 7, 2);
      const smY = applySavitzkyGolayFilter(ys, 7, 2);
      let resSq = 0;
      for (let i = 0; i < validSteps.length; i++) {
        const dx = xs[i] - smX[i];
        const dy = ys[i] - smY[i];
        resSq += dx * dx + dy * dy;
      }
      const empRmsMeters = Math.sqrt(resSq / (2 * validSteps.length));
      // Physical lower floor is centroid localization precision sigma_px / pxPerMeter
      uLocMeters = Math.max(subPixelSigmaPx / pxPerMeter, empRmsMeters);
      measuredPxRms = uLocMeters * pxPerMeter;
      locType = 'Type A';
      locNu = Math.max(1, validSteps.length - 1);
    }

    // 2. Calibration bar physical length tolerance (Type B Rectangular, divisor = sqrt(3))
    const aScaleBarMeters = rRmsMeters * scaleTolRel;
    const uScaleBarMeters = aScaleBarMeters / Math.sqrt(3);

    // 3. Calibration stick endpoint pick localization (Type B Normal, divisor = 1)
    const sigmaPickPx = subPixelSigmaPx;
    const uScalePickMeters = rRmsMeters * ((Math.SQRT2 * sigmaPickPx) / stickLengthPx);

    // 4. Radial lens distortion (Type B Rectangular, divisor = sqrt(3); 0 when Brown-Conrady active)
    const radialBoundFrac = profile.planarUncalibratedRadialHalfWidthFraction;
    const aDistMeters = isLensCalibrated ? 0 : radialBoundFrac * rRmsMeters;
    const uDistMeters = aDistMeters / Math.sqrt(3);
    const lensDistortionNotice = isLensCalibrated
      ? null
      : `2D lens radial distortion uncalibrated: conservative ${(radialBoundFrac * 100).toFixed(2)}% Type B Rectangular bound (a/sqrt(3)) applied per NABL-141.`;

    const rawComponents: RawGumComponent[] = [
      {
        id: 'loc-2d',
        sourceLabel: '2D Sub-Pixel Target Localization (X, Y)',
        category: 'centroid',
        uncertaintyType: locType,
        distribution: 'Normal',
        divisor: 1,
        halfWidth: uLocMeters,
        sensitivityCoeff: 1,
        standardUncertainty: uLocMeters,
        degreesOfFreedom: locNu,
        unit: 'm',
        standardRef: `JCGM 100 Cl. 4.2 (${measuredPxRms.toFixed(3)} px / ${pxPerMeter.toFixed(1)} px/m)`,
      },
      hasCertifiedScaleUncertainty
        ? buildCertScaleRow('2d', rRmsMeters)
        : {
            id: 'scale-bar-2d',
            sourceLabel: 'Reference Calibration Bar Length Tolerance',
            category: 'calibration',
            uncertaintyType: 'Type B',
            distribution: 'Rectangular',
            divisor: Math.sqrt(3),
            halfWidth: aScaleBarMeters,
            sensitivityCoeff: 1,
            standardUncertainty: uScaleBarMeters,
            degreesOfFreedom: Infinity,
            unit: 'm',
            standardRef: `NABL-141 Type B Rect. (a_L/L = ${(scaleTolRel * 100).toFixed(2)}%, div sqrt(3))`,
          },
      ...(hasAmbientOrTraceability ? [buildThermalResidualRow('2d', rRmsMeters)] : []),
      {
        id: 'scale-pick-2d',
        sourceLabel: 'Calibration Stick Endpoint Pick Repeatability',
        category: 'calibration',
        uncertaintyType: 'Type B',
        distribution: 'Normal',
        divisor: 1,
        halfWidth: uScalePickMeters,
        sensitivityCoeff: 1,
        standardUncertainty: uScalePickMeters,
        degreesOfFreedom: Infinity,
        unit: 'm',
        standardRef: `JCGM 100 Scale Pick (sqrt(2)*${sigmaPickPx.toFixed(2)}px / ${stickLengthPx.toFixed(0)}px)`,
      },
      {
        id: 'dist-2d',
        sourceLabel: isLensCalibrated
          ? 'Optical Radial Distortion (Brown-Conrady Corrected)'
          : 'Optical Radial Distortion Bound (Uncalibrated Lens)',
        category: 'distortion',
        uncertaintyType: 'Type B',
        distribution: 'Rectangular',
        divisor: Math.sqrt(3),
        halfWidth: aDistMeters,
        sensitivityCoeff: 1,
        standardUncertainty: uDistMeters,
        degreesOfFreedom: Infinity,
        unit: 'm',
        standardRef: isLensCalibrated
          ? 'Brown-Conrady Lens Model Active (Residual = 0)'
          : `NABL-141 Conservative ${(radialBoundFrac * 100).toFixed(2)}% Radial Bound (a/sqrt(3))`,
      },
    ];

    const spanForPct = isMicroDisplacementRegime ? null : spanMeters;
    const finalized = finalizeGumBudget(rawComponents, spanForPct, 'm', profile);
    const spanNormalizedNrmsePct =
      spanForPct !== null ? Number(((finalized.combinedUc / spanForPct) * 100.0).toFixed(4)) : null;
    const expandedUncertaintyPct =
      spanForPct !== null ? Number(((finalized.expandedU9545 / spanForPct) * 100.0).toFixed(4)) : null;
    const overallAccuracyPct =
      spanNormalizedNrmsePct !== null ? Number(Math.max(0, 100.0 - spanNormalizedNrmsePct).toFixed(3)) : 100.0;

    // Multi-Gate Grading (2D Planar) driven strictly by active MetrologyStandardsProfile
    const gateReasons: string[] = [];
    const gateGrades: MetrologyGrade[] = [];
    const guardBandEvaluations: GuardBandEvaluation[] = [];

    const isCalibratedGeometry = cal ? cal.active !== false && pxPerMeter > 0 : true;
    if (!isCalibratedGeometry) {
      gateGrades.push('C');
      gateReasons.push('2D spatial calibration scale is inactive or uncalibrated.');
    }

    if (isMicroDisplacementRegime) {
      const uMm = finalized.expandedU9545 * 1000;
      const gSpatial: MetrologyGrade =
        uMm <= profile.microDisplacementGradeAUmm
          ? 'A'
          : uMm <= profile.microDisplacementGradeBUmm
          ? 'B'
          : 'C';
      gateGrades.push(gSpatial);
      gateReasons.push(
        `Micro-Displacement Regime (S=${(spanMeters * 1000).toFixed(1)} mm < ${(profile.microDisplacementSpanThresholdM * 1000).toFixed(0)} mm): Absolute U_95.45 = +/-${uMm.toFixed(3)} mm -> Grade ${gSpatial}.`
      );
      guardBandEvaluations.push(
        evaluateClause786GuardBand({
          id: 'gb-2d-micro',
          label: '2D Micro-Displacement Absolute Uncertainty (mm)',
          measuredValue: finalized.combinedUc * 1000,
          expandedUncertainty: uMm,
          toleranceLimit: profile.microDisplacementGuardBandLimitMm,
          unit: 'mm',
          boundDirection: 'upper',
          guardBandMultiplier: profile.guardBandMultiplier,
        })
      );
    } else {
      const uPct = expandedUncertaintyPct ?? 0;
      const gSpatial: MetrologyGrade =
        uPct <= profile.gates2D.gradeAExpandedPct
          ? 'A'
          : uPct <= profile.gates2D.gradeBExpandedPct
          ? 'B'
          : 'C';
      gateGrades.push(gSpatial);
      if (gSpatial !== 'A') {
        gateReasons.push(
          `Expanded 2D Uncertainty U_95.45/S = ${uPct.toFixed(3)}% (Grade A <= ${profile.gates2D.gradeAExpandedPct.toFixed(1)}%, Grade B <= ${profile.gates2D.gradeBExpandedPct.toFixed(1)}%).`
        );
      }
      guardBandEvaluations.push(
        evaluateClause786GuardBand({
          id: 'gb-2d-spatial',
          label: '2D Planar Spatial Tolerance (% of Span)',
          measuredValue: spanNormalizedNrmsePct ?? 0,
          expandedUncertainty: uPct,
          toleranceLimit: profile.gates2D.guardBandSpatialLimitPct,
          unit: '%',
          boundDirection: 'upper',
          guardBandMultiplier: profile.guardBandMultiplier,
        })
      );
    }

    const gValid: MetrologyGrade =
      validFramePct >= profile.validFramePctGradeA
        ? 'A'
        : validFramePct >= profile.validFramePctGradeB
        ? 'B'
        : 'C';
    gateGrades.push(gValid);
    if (gValid !== 'A') {
      gateReasons.push(
        `Valid tracked frames = ${validFramePct.toFixed(1)}% (Grade A >= ${profile.validFramePctGradeA.toFixed(0)}%, Grade B >= ${profile.validFramePctGradeB.toFixed(0)}%).`
      );
    }

    if (lensDistortionNotice) {
      gateReasons.push(lensDistortionNotice);
    }
    if (ambientPhysics.certificateExpired && certificateExpiryNotice) {
      gateGrades.push(profile.expiryCapGrade);
      gateReasons.push(certificateExpiryNotice);
    }

    const grade = worstGrade(gateGrades);
    const gradeLabel = getMetrologyGradeTierLabel(grade, profile);
    const derivativeBounds = computeSeparateDerivativeBounds(finalized.combinedUc, avgDt, etaFilt);

    return {
      mode: '2D',
      validStepCount,
      totalStepCount,
      validFramePct: Number(validFramePct.toFixed(2)),
      spanMeters,
      isMicroDisplacementRegime,
      combinedUcMeters: finalized.combinedUc,
      expandedU9545Meters: finalized.expandedU9545,
      nuEff: finalized.nuEff,
      coverageK: finalized.coverageK,
      spanNormalizedNrmsePct,
      expandedUncertaintyPct,
      overallAccuracyPct,
      meanReprojResidualPx: Number(measuredPxRms.toFixed(3)),
      meanTriangulationSkewMm: 0,
      isDltCalibrated: false,
      lensDistortionNotice,
      certificateExpired: ambientPhysics.certificateExpired,
      daysPastExpiry: ambientPhysics.daysPastExpiry,
      certificateExpiryNotice,
      ambientSoundSpeedMps,
      thermalScaleFactor: ambientPhysics.thermalScaleFactor,
      thermalCorrectionPpm: ambientPhysics.thermalCorrectionPpm,
      derivativeBounds,
      guardBandStatus: worstGuardBandStatus(guardBandEvaluations),
      guardBandEvaluations,
      gradeGateReasons: gateReasons,
      grade,
      gradeLabel,
      budgetBreakdown: finalized.rows,
      canonicalChannelName: '2D Planar Position (X, Y)',
      profileId: profile.profileId,
      profileVersion: profile.version,
      decisionRuleStatement,
      softwareClassification,
    };
  }

  // =========================================================================
  // MODE B: 3D STEREO PHOTOGRAMMETRY (X, Y, Z ONLY — NEVER PHANTOM ROLL!)
  // =========================================================================
  if (mode === '3D') {
    const tri = context?.triangulation;
    const { spanMeters, rRmsMeters, vRmsMps } = computeSpatialSpanAndRmsRadius(validSteps, true);
    const isMicroDisplacementRegime = spanMeters < profile.microDisplacementSpanThresholdM;

    const scaleCam1 = Math.max(
      10,
      tri?.pixelsPerMeterCam1 ??
        context?.calibration?.pixelsPerMeter ??
        context?.calibration?.scale ??
        profile.fallbackPxPerMeter
    );
    const scaleCam2 = Math.max(10, tri?.pixelsPerMeterCam2 ?? scaleCam1);
    const avgScale = Math.sqrt(scaleCam1 * scaleCam2);

    const isOrthogonalMethod =
      tri?.method === 'orthogonal-front-side' || tri?.method === 'orthogonal-front-top';
    const hasExplicitDltMatrices = Boolean(
      (tri?.dltCam1 && tri?.dltCam2) ||
        (tri?.empiricalCam1?.valid && tri?.empiricalCam2?.valid)
    );
    const perStepReprojPx = validSteps
      .filter((s) => !s.isMonocularOnly)
      .map((s) => resolveStepReprojPx(s))
      .filter((v): v is number => v !== null);

    // Determine whether empirical DLT is active vs Orthogonal Dual-Stick without DLT
    const isDltCalibrated = hasExplicitDltMatrices
      ? true
      : isOrthogonalMethod
      ? false
      : tri?.method === 'dlt-parameters' || tri?.method === 'convergent-stereo'
      ? tri.calibrated !== false
      : perStepReprojPx.length > 0;

    const gammaDeg =
      tri?.convergenceAngleDeg !== undefined && Number.isFinite(tri.convergenceAngleDeg)
        ? tri.convergenceAngleDeg
        : isOrthogonalMethod
        ? 90.0
        : 60.0;
    const gammaRad = (Math.max(1, Math.min(179, gammaDeg)) * Math.PI) / 180;

    // 1. Epipolar Triangulation GDOP (DLT) vs Optical Localization (Orthogonal Dual-Stick)
    let meanReprojResidualPx: number | null = null;
    let sigmaEpiMeters = 0;
    let uTriangMeters = 0;
    let triangType: GumUncertaintyType = 'Type B';
    let triangNu = Infinity;

    if (isDltCalibrated) {
      const reprojRmsPx =
        perStepReprojPx.length > 0
          ? Math.sqrt(perStepReprojPx.reduce((acc, e) => acc + e * e, 0) / perStepReprojPx.length)
          : subPixelSigmaPx;
      meanReprojResidualPx = Number(reprojRmsPx.toFixed(4));
      sigmaEpiMeters = reprojRmsPx / avgScale;
      uTriangMeters = sigmaEpiMeters / (Math.SQRT2 * Math.sin(gammaRad));
      if (perStepReprojPx.length >= 2) {
        triangType = 'Type A';
        triangNu = Math.max(1, perStepReprojPx.length - 1);
      }
    } else {
      // Orthogonal Dual-Stick without DLT: Res (px) is N/A; optical localization from dual-cam scale
      meanReprojResidualPx = null;
      sigmaEpiMeters = subPixelSigmaPx / avgScale;
      uTriangMeters = sigmaEpiMeters;
      triangType = 'Type B';
      triangNu = Infinity;
    }

    // 2. Ray-Skew (DLT excess above epipolar noise) OR Measured Shared-Axis Parity (Orthogonal)
    const skewMetersSamples: number[] = [];
    for (const s of validSteps) {
      if (s.isMonocularOnly) continue;
      if (typeof s.reconstructionError3D === 'number' && Number.isFinite(s.reconstructionError3D) && s.reconstructionError3D >= 0) {
        skewMetersSamples.push(s.reconstructionError3D);
      } else if (!isDltCalibrated && s.cam1Metric && s.cam2Metric) {
        const diff =
          tri?.method === 'orthogonal-front-top'
            ? Math.abs(s.cam1Metric.x - s.cam2Metric.x)
            : Math.abs(s.cam1Metric.y - s.cam2Metric.y);
        if (Number.isFinite(diff)) {
          skewMetersSamples.push(diff);
        }
      }
    }

    const dSkewMeters =
      skewMetersSamples.length > 0
        ? Math.sqrt(skewMetersSamples.reduce((acc, d) => acc + d * d, 0) / skewMetersSamples.length)
        : tri?.meanResidualMeters !== undefined && Number.isFinite(tri.meanResidualMeters) && tri.meanResidualMeters >= 0
        ? tri.meanResidualMeters
        : 0;
    const meanTriangulationSkewMm = Number((dSkewMeters * 1000.0).toFixed(3));

    // CRITICAL: Strict meter-unit non-double-counting in DLT mode:
    //   u_skew_excess = max(0, dSkewMeters / 2 - sigmaEpiMeters)
    const uSkewMeters = isDltCalibrated
      ? Math.max(0, dSkewMeters / 2 - sigmaEpiMeters)
      : dSkewMeters;
    const skewType: GumUncertaintyType = skewMetersSamples.length >= 2 ? 'Type A' : 'Type B';
    const skewNu = skewMetersSamples.length >= 2 ? Math.max(1, skewMetersSamples.length - 1) : Infinity;

    // 3. Temporal Synchronization & Non-Uniform PCHIP Interpolation
    const fps1 = tri?.syncConfig?.fpsCam1 ?? tri?.fpsCam1 ?? context?.fps ?? 30;
    const fps2 = tri?.syncConfig?.fpsCam2 ?? tri?.fpsCam2 ?? tri?.clipCam2?.fps ?? context?.fpsCam2 ?? fps1;
    const sameFps = Math.abs(fps1 - fps2) < 0.01;
    const hasInterpolatedSteps = validSteps.some(
      (s) => s.isInterpolated === true || s.isInterpolatedCam1 === true || s.isInterpolatedCam2 === true
    );
    const maxTemporalDeltaSec = validSteps.reduce((mx, s) => {
      const dt = Math.abs(s.temporalDeltaSeconds ?? 0);
      return Number.isFinite(dt) ? Math.max(mx, dt) : mx;
    }, 0);
    const configJitterSec = Math.abs(tri?.syncConfig?.subFrameResidualSec ?? 0);
    const isSynchronousZeroSync =
      sameFps && !hasInterpolatedSteps && maxTemporalDeltaSec <= 1e-9 && configJitterSec <= 1e-9;

    let aSyncMeters = 0;
    let uSyncMeters = 0;
    if (!isSynchronousZeroSync) {
      const effectiveSigmaDtSec =
        maxTemporalDeltaSec > 1e-9
          ? maxTemporalDeltaSec
          : configJitterSec > 1e-9
          ? configJitterSec
          : 0.5 / Math.max(1, Math.min(fps1, fps2));
      aSyncMeters = vRmsMps * effectiveSigmaDtSec;
      uSyncMeters = aSyncMeters / Math.sqrt(3);
    }

    // 4. Independent Cam 1 / Cam 2 Calibration Scale Uncertainty (bar tolerance Rect sqrt(3) + pick Normal)
    const scaleTolRel = Math.max(0, context?.calibration?.scaleToleranceRel ?? profile.defaultScaleUncertaintyFraction);
    const aScaleBar3DMeters = rRmsMeters * scaleTolRel;
    const uScaleBar3DMeters = aScaleBar3DMeters / Math.sqrt(3);
    const stickPxCam1 = Math.max(60, scaleCam1 * (context?.calibration?.worldLength ?? context?.calibration?.realLength ?? 1.0));
    const stickPxCam2 = Math.max(60, scaleCam2 * (context?.calibration?.worldLength ?? context?.calibration?.realLength ?? 1.0));
    const relPick1 = (Math.SQRT2 * subPixelSigmaPx) / stickPxCam1;
    const relPick2 = (Math.SQRT2 * subPixelSigmaPx) / stickPxCam2;
    const uScalePick3DMeters = rRmsMeters * Math.sqrt((relPick1 * relPick1 + relPick2 * relPick2) / 2);

    const rawComponents: RawGumComponent[] = [
      {
        id: 'triang-gdop-3d',
        sourceLabel: isDltCalibrated
          ? '3D DLT Epipolar Reprojection & Triangulation GDOP'
          : 'Dual-Camera Optical Target Localization (No DLT)',
        category: 'reprojection',
        uncertaintyType: triangType,
        distribution: 'Normal',
        divisor: 1,
        halfWidth: uTriangMeters,
        sensitivityCoeff: 1,
        standardUncertainty: uTriangMeters,
        degreesOfFreedom: triangNu,
        unit: 'm',
        standardRef: isDltCalibrated
          ? `JCGM 100 / DLT GDOP (${(meanReprojResidualPx ?? 0).toFixed(3)} px, gamma=${gammaDeg.toFixed(1)} deg)`
          : `NABL-141 Optical Localization (${subPixelSigmaPx.toFixed(2)} px, Res=N/A without DLT)`,
      },
      {
        id: 'skew-3d',
        sourceLabel: isDltCalibrated
          ? 'Excess Geometric Ray-Skew Calibration Mismatch'
          : 'Measured Shared-Axis Metric Parity Discrepancy',
        category: 'calibration',
        uncertaintyType: skewType,
        distribution: 'Normal',
        divisor: 1,
        halfWidth: uSkewMeters,
        sensitivityCoeff: 1,
        standardUncertainty: uSkewMeters,
        degreesOfFreedom: skewNu,
        unit: 'm',
        standardRef: isDltCalibrated
          ? `Non-Double-Counted max(0, d_skew/2 - sigma_epi) | Raw Skew=${meanTriangulationSkewMm.toFixed(2)} mm`
          : `Orthogonal Dual-Stick Parity RMS = ${meanTriangulationSkewMm.toFixed(2)} mm`,
      },
      {
        id: 'sync-3d',
        sourceLabel: isSynchronousZeroSync
          ? 'Dual-Camera Temporal Synchronization (Locked)'
          : 'Asynchronous Multi-Rate Non-Uniform PCHIP Sync',
        category: 'temporal_sync',
        uncertaintyType: 'Type B',
        distribution: 'Rectangular',
        divisor: Math.sqrt(3),
        halfWidth: aSyncMeters,
        sensitivityCoeff: 1,
        standardUncertainty: uSyncMeters,
        degreesOfFreedom: Infinity,
        unit: 'm',
        absoluteValueOverride: isSynchronousZeroSync ? '0.000 mm (Sync)' : undefined,
        standardRef: isSynchronousZeroSync
          ? `Synchronous ${fps1.toFixed(0)}/${fps2.toFixed(0)} fps, 0 interpolated frames`
          : `Non-Uniform PCHIP Temporal Alignment (${fps1.toFixed(0)}/${fps2.toFixed(0)} fps, div sqrt(3))`,
      },
      hasCertifiedScaleUncertainty
        ? buildCertScaleRow('3d', rRmsMeters)
        : {
            id: 'scale-bar-3d',
            sourceLabel: 'Dual-Camera Reference Scale-Bar Length Tolerance',
            category: 'calibration',
            uncertaintyType: 'Type B',
            distribution: 'Rectangular',
            divisor: Math.sqrt(3),
            halfWidth: aScaleBar3DMeters,
            sensitivityCoeff: 1,
            standardUncertainty: uScaleBar3DMeters,
            degreesOfFreedom: Infinity,
            unit: 'm',
            standardRef: `NABL-141 Type B Rect. (a_L/L = ${(scaleTolRel * 100).toFixed(2)}%, div sqrt(3))`,
          },
      ...(hasAmbientOrTraceability ? [buildThermalResidualRow('3d', rRmsMeters)] : []),
      {
        id: 'scale-pick-3d',
        sourceLabel: 'Independent Cam 1 & Cam 2 Scale-Stick Pick Uncertainty',
        category: 'calibration',
        uncertaintyType: 'Type B',
        distribution: 'Normal',
        divisor: 1,
        halfWidth: uScalePick3DMeters,
        sensitivityCoeff: 1,
        standardUncertainty: uScalePick3DMeters,
        degreesOfFreedom: Infinity,
        unit: 'm',
        standardRef: `Cam 1 (${scaleCam1.toFixed(0)} px/m) & Cam 2 (${scaleCam2.toFixed(0)} px/m) Scale Propagation`,
      },
    ];

    const spanForPct = isMicroDisplacementRegime ? null : spanMeters;
    const finalized = finalizeGumBudget(rawComponents, spanForPct, 'm', profile);
    const spanNormalizedNrmsePct =
      spanForPct !== null ? Number(((finalized.combinedUc / spanForPct) * 100.0).toFixed(4)) : null;
    const expandedUncertaintyPct =
      spanForPct !== null ? Number(((finalized.expandedU9545 / spanForPct) * 100.0).toFixed(4)) : null;
    const overallAccuracyPct =
      spanNormalizedNrmsePct !== null ? Number(Math.max(0, 100.0 - spanNormalizedNrmsePct).toFixed(3)) : 100.0;

    // Multi-Gate Certification (3D Stereo) driven strictly by active MetrologyStandardsProfile
    const gateReasons: string[] = [];
    const gateGrades: MetrologyGrade[] = [];
    const guardBandEvaluations: GuardBandEvaluation[] = [];

    if (tri && tri.calibrated === false) {
      gateGrades.push('C');
      gateReasons.push('3D Stereo calibration geometry is marked uncalibrated.');
    }
    if (gammaDeg < profile.gates3D.optimalConvergenceDeg) {
      gateGrades.push('C');
      gateReasons.push(
        `Shallow stereo convergence angle gamma = ${gammaDeg.toFixed(1)} deg (< ${profile.gates3D.optimalConvergenceDeg.toFixed(0)} deg minimum).`
      );
    }

    if (isMicroDisplacementRegime) {
      const uMm = finalized.expandedU9545 * 1000;
      const gSpatial: MetrologyGrade =
        uMm <= profile.microDisplacementGradeAUmm
          ? 'A'
          : uMm <= profile.microDisplacementGradeBUmm
          ? 'B'
          : 'C';
      gateGrades.push(gSpatial);
      gateReasons.push(
        `Micro-Displacement Regime (S=${(spanMeters * 1000).toFixed(1)} mm < ${(profile.microDisplacementSpanThresholdM * 1000).toFixed(0)} mm): Absolute U_95.45 = +/-${uMm.toFixed(3)} mm -> Grade ${gSpatial}.`
      );
      guardBandEvaluations.push(
        evaluateClause786GuardBand({
          id: 'gb-3d-micro',
          label: '3D Micro-Displacement Absolute Uncertainty (mm)',
          measuredValue: finalized.combinedUc * 1000,
          expandedUncertainty: uMm,
          toleranceLimit: profile.microDisplacementGuardBandLimitMm,
          unit: 'mm',
          boundDirection: 'upper',
          guardBandMultiplier: profile.guardBandMultiplier,
        })
      );
    } else {
      const uPct = expandedUncertaintyPct ?? 0;
      const gSpatial: MetrologyGrade =
        uPct <= profile.gates3D.gradeAExpandedPct
          ? 'A'
          : uPct <= profile.gates3D.gradeBExpandedPct
          ? 'B'
          : 'C';
      gateGrades.push(gSpatial);
      if (gSpatial !== 'A') {
        gateReasons.push(
          `Expanded 3D Uncertainty U_95.45/S = ${uPct.toFixed(3)}% (Grade A <= ${profile.gates3D.gradeAExpandedPct.toFixed(1)}%, Grade B <= ${profile.gates3D.gradeBExpandedPct.toFixed(1)}%).`
        );
      }
      guardBandEvaluations.push(
        evaluateClause786GuardBand({
          id: 'gb-3d-spatial',
          label: '3D Stereo Spatial Tolerance (% of Span)',
          measuredValue: spanNormalizedNrmsePct ?? 0,
          expandedUncertainty: uPct,
          toleranceLimit: profile.gates3D.guardBandSpatialLimitPct,
          unit: '%',
          boundDirection: 'upper',
          guardBandMultiplier: profile.guardBandMultiplier,
        })
      );
    }

    if (isDltCalibrated && meanReprojResidualPx !== null) {
      const gReproj: MetrologyGrade =
        meanReprojResidualPx <= profile.gates3D.gradeAReprojPx
          ? 'A'
          : meanReprojResidualPx <= profile.gates3D.gradeBReprojPx
          ? 'B'
          : 'C';
      gateGrades.push(gReproj);
      if (gReproj !== 'A') {
        gateReasons.push(
          `Epipolar Reprojection RMS = ${meanReprojResidualPx.toFixed(3)} px (Grade A <= ${profile.gates3D.gradeAReprojPx.toFixed(2)} px, Grade B <= ${profile.gates3D.gradeBReprojPx.toFixed(2)} px).`
        );
      }
    }

    const gSkew: MetrologyGrade =
      meanTriangulationSkewMm <= profile.gates3D.gradeASkewMm
        ? 'A'
        : meanTriangulationSkewMm <= profile.gates3D.gradeBSkewMm
        ? 'B'
        : 'C';
    gateGrades.push(gSkew);
    if (gSkew !== 'A') {
      gateReasons.push(
        `3D ${isDltCalibrated ? 'Ray-Skew' : 'Shared-Axis Parity'} RMS = ${meanTriangulationSkewMm.toFixed(2)} mm (Grade A <= ${profile.gates3D.gradeASkewMm.toFixed(1)} mm, Grade B <= ${profile.gates3D.gradeBSkewMm.toFixed(1)} mm).`
      );
    }
    guardBandEvaluations.push(
      evaluateClause786GuardBand({
        id: 'gb-3d-skew',
        label: isDltCalibrated ? '3D Ray-Skew Residual (mm)' : 'Shared-Axis Parity Residual (mm)',
        measuredValue: meanTriangulationSkewMm,
        expandedUncertainty: finalized.expandedU9545 * 1000,
        toleranceLimit: profile.gates3D.guardBandSkewLimitMm,
        unit: 'mm',
        boundDirection: 'upper',
        guardBandMultiplier: profile.guardBandMultiplier,
      })
    );

    const gValid: MetrologyGrade =
      validFramePct >= profile.validFramePctGradeA
        ? 'A'
        : validFramePct >= profile.validFramePctGradeB
        ? 'B'
        : 'C';
    gateGrades.push(gValid);
    if (gValid !== 'A') {
      gateReasons.push(
        `Valid tracked frames = ${validFramePct.toFixed(1)}% (Grade A >= ${profile.validFramePctGradeA.toFixed(0)}%, Grade B >= ${profile.validFramePctGradeB.toFixed(0)}%).`
      );
    }

    // Confirmed Policy: Orthogonal Dual-Stick without empirical 11-param DLT caps at profile.dualStickCapGrade
    if (!isDltCalibrated) {
      gateGrades.push(profile.dualStickCapGrade);
      gateReasons.push(
        `Orthogonal Dual-Stick calibration without empirical 11-parameter DLT caps maximum grade at Grade ${profile.dualStickCapGrade}.`
      );
    }
    if (ambientPhysics.certificateExpired && certificateExpiryNotice) {
      gateGrades.push(profile.expiryCapGrade);
      gateReasons.push(certificateExpiryNotice);
    }

    const grade = worstGrade(gateGrades);
    const gradeLabel = getMetrologyGradeTierLabel(grade, profile);
    const derivativeBounds = computeSeparateDerivativeBounds(finalized.combinedUc, avgDt, etaFilt);

    return {
      mode: '3D',
      validStepCount,
      totalStepCount,
      validFramePct: Number(validFramePct.toFixed(2)),
      spanMeters,
      isMicroDisplacementRegime,
      combinedUcMeters: finalized.combinedUc,
      expandedU9545Meters: finalized.expandedU9545,
      nuEff: finalized.nuEff,
      coverageK: finalized.coverageK,
      spanNormalizedNrmsePct,
      expandedUncertaintyPct,
      overallAccuracyPct,
      meanReprojResidualPx,
      meanTriangulationSkewMm,
      isDltCalibrated,
      lensDistortionNotice: null,
      certificateExpired: ambientPhysics.certificateExpired,
      daysPastExpiry: ambientPhysics.daysPastExpiry,
      certificateExpiryNotice,
      ambientSoundSpeedMps,
      thermalScaleFactor: ambientPhysics.thermalScaleFactor,
      thermalCorrectionPpm: ambientPhysics.thermalCorrectionPpm,
      derivativeBounds,
      guardBandStatus: worstGuardBandStatus(guardBandEvaluations),
      guardBandEvaluations,
      gradeGateReasons: gateReasons,
      grade,
      gradeLabel,
      budgetBreakdown: finalized.rows,
      canonicalChannelName: '3D Stereo Spatial Position (X, Y, Z)',
      profileId: profile.profileId,
      profileVersion: profile.version,
      decisionRuleStatement,
      softwareClassification,
    };
  }

  // =========================================================================
  // MODE C: MONOCULAR 6-DOF RIGID-BODY & STORE SEPARATION (SPLIT TRANS / ROT)
  // =========================================================================
  const { spanMeters } = computeSpatialSpanAndRmsRadius(validSteps, true);
  const isMicroDisplacementRegime = spanMeters < profile.microDisplacementSpanThresholdM;

  // PnP reprojection RMS (px)
  const pnpReprojVals = validSteps
    .map((s) => resolveStepReprojPx(s))
    .filter((v): v is number => v !== null);
  const meanReprojResidualPx =
    pnpReprojVals.length > 0
      ? Number(
          Math.sqrt(pnpReprojVals.reduce((acc, e) => acc + e * e, 0) / pnpReprojVals.length).toFixed(4)
        )
      : subPixelSigmaPx;

  // Active marker counts (N_A, N_L, N_M)
  const mCounts = validSteps.map((s) => s.markerCountM).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const aCounts = validSteps.map((s) => s.markerCountA).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const lCounts = validSteps.map((s) => s.markerCountL).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const markerCountsSummary =
    mCounts.length > 0 || aCounts.length > 0 || lCounts.length > 0
      ? {
          meanA: aCounts.length > 0 ? Number((aCounts.reduce((a, b) => a + b, 0) / aCounts.length).toFixed(1)) : 0,
          meanL: lCounts.length > 0 ? Number((lCounts.reduce((a, b) => a + b, 0) / lCounts.length).toFixed(1)) : 0,
          meanM: mCounts.length > 0 ? Number((mCounts.reduce((a, b) => a + b, 0) / mCounts.length).toFixed(1)) : 0,
          minM: mCounts.length > 0 ? Math.min(...mCounts) : 0,
        }
      : undefined;

  // Translational 1-sigma from SE(3) Adjoint covariance (sigmaX, sigmaY, sigmaZ)
  const pxPerMeter6 = Math.max(
    20,
    context?.calibration?.pixelsPerMeter ?? context?.calibration?.scale ?? profile.fallbackPxPerMeter
  );
  const transSigmasMeters = validSteps.map((s) => {
    const hasSig =
      (typeof s.sigmaX === 'number' && Number.isFinite(s.sigmaX)) ||
      (typeof s.sigmaY === 'number' && Number.isFinite(s.sigmaY)) ||
      (typeof s.sigmaZ === 'number' && Number.isFinite(s.sigmaZ));
    if (hasSig) {
      return Math.hypot(s.sigmaX ?? 0, s.sigmaY ?? 0, s.sigmaZ ?? 0);
    }
    const rPx = resolveStepReprojPx(s) ?? subPixelSigmaPx;
    return rPx / pxPerMeter6;
  });
  const uPnpTransMeters =
    transSigmasMeters.length > 0
      ? Math.sqrt(transSigmasMeters.reduce((acc, v) => acc + v * v, 0) / transSigmasMeters.length)
      : subPixelSigmaPx / pxPerMeter6;

  // Rotational 1-sigma from Euler-Jacobian covariance (sigmaRoll, sigmaPitch, sigmaYaw in deg)
  const rotSigmasDeg = validSteps.map((s) => {
    const sr = typeof s.sigmaRoll === 'number' && Number.isFinite(s.sigmaRoll) ? Math.abs(s.sigmaRoll) : null;
    const sp = typeof s.sigmaPitch === 'number' && Number.isFinite(s.sigmaPitch) ? Math.abs(s.sigmaPitch) : null;
    const sy = typeof s.sigmaYaw === 'number' && Number.isFinite(s.sigmaYaw) ? Math.abs(s.sigmaYaw) : null;
    if (sr !== null || sp !== null || sy !== null) {
      return Math.max(sr ?? 0, sp ?? 0, sy ?? 0);
    }
    const rPx = resolveStepReprojPx(s) ?? subPixelSigmaPx;
    return Math.max(0.04, rPx * 0.18);
  });
  const uPnpRotDeg =
    rotSigmasDeg.length > 0
      ? Math.sqrt(rotSigmasDeg.reduce((acc, v) => acc + v * v, 0) / rotSigmasDeg.length)
      : 0.08;

  // Virtual critical point lever-arm amplification || [r_virt]_x * sigma_rpy_rad ||
  const activeVpId = config?.activeVirtualPointId || 'vp-cg';
  const defaultVpLever: Record<string, [number, number, number]> = {
    'vp-cg': [0, 0, 0],
    'vp-nose': [1.85, 0, 0],
    'vp-fin-upper': [-1.45, 0.28, 0],
    'vp-tail': [-1.6, 0, 0],
  };
  const [rx, ry, rz] = defaultVpLever[activeVpId] || [0, 0, 0];
  const leverRadius = Math.hypot(rx, ry, rz);
  const sigmaRotRad = (uPnpRotDeg * Math.PI) / 180;
  const uLeverArmMeters = leverRadius * sigmaRotRad;

  // Surveyed Leica ACS fiducial coordinate tolerance (Type B Rectangular: half-width / sqrt(3))
  const aSurveyTransMeters = profile.gates6DOF.surveyTransHalfWidthM;
  const uSurveyTransMeters = aSurveyTransMeters / Math.sqrt(3);
  const aSurveyRotDeg = profile.gates6DOF.surveyRotHalfWidthDeg;
  const uSurveyRotDeg = aSurveyRotDeg / Math.sqrt(3);

  const nuA = validSteps.length >= 2 ? Math.max(1, validSteps.length - 1) : Infinity;

  // Translational GUM Budget (strictly meters / mm)
  const transRawComponents: RawGumComponent[] = [
    {
      id: 'pnp-se3-trans-6dof',
      sourceLabel: 'LM PnP & Relative SE(3) Adjoint Translational Covariance',
      category: 'reprojection',
      uncertaintyType: validSteps.length >= 2 ? 'Type A' : 'Type B',
      distribution: 'Normal',
      divisor: 1,
      halfWidth: uPnpTransMeters,
      sensitivityCoeff: 1,
      standardUncertainty: uPnpTransMeters,
      degreesOfFreedom: nuA,
      unit: 'm',
      standardRef: `JCGM 100 / SE(3) Adjoint (PnP RMS=${meanReprojResidualPx.toFixed(3)} px)`,
    },
    {
      id: 'lever-arm-6dof',
      sourceLabel: `Virtual Critical Point Lever-Arm Propagation (|r|=${leverRadius.toFixed(2)} m)`,
      category: 'lever_arm',
      uncertaintyType: 'Type B',
      distribution: 'Normal',
      divisor: 1,
      halfWidth: uLeverArmMeters,
      sensitivityCoeff: 1,
      standardUncertainty: uLeverArmMeters,
      degreesOfFreedom: Infinity,
      unit: 'm',
      standardRef: leverRadius > 0 ? '|| [r_virt]_x * sigma_rpy || Propagation' : 'Evaluated at Store CG (|r| = 0 m)',
    },
    {
      id: 'survey-trans-6dof',
      sourceLabel: 'Fiducial Survey Coordinate Tolerance (ACS)',
      category: 'calibration',
      uncertaintyType: 'Type B',
      distribution: 'Rectangular',
      divisor: Math.sqrt(3),
      halfWidth: aSurveyTransMeters,
      sensitivityCoeff: 1,
      standardUncertainty: uSurveyTransMeters,
      degreesOfFreedom: Infinity,
      unit: 'm',
      standardRef: `NABL-141 Type B Rect. (a = ${(aSurveyTransMeters * 1000).toFixed(2)} mm, div sqrt(3))`,
    },
    ...(hasCertifiedScaleUncertainty ? [buildCertScaleRow('6dof', Math.max(spanMeters, 0.5))] : []),
    ...(hasAmbientOrTraceability ? [buildThermalResidualRow('6dof', Math.max(spanMeters, 0.5))] : []),
  ];

  // Rotational GUM Budget (strictly degrees — never mixed with mm!)
  const rotRawComponents: RawGumComponent[] = [
    {
      id: 'pnp-euler-rot-6dof',
      sourceLabel: 'Euler-Jacobian 6-DOF Attitude Covariance (Roll / Pitch / Yaw)',
      category: 'reprojection',
      uncertaintyType: validSteps.length >= 2 ? 'Type A' : 'Type B',
      distribution: 'Normal',
      divisor: 1,
      halfWidth: uPnpRotDeg,
      sensitivityCoeff: 1,
      standardUncertainty: uPnpRotDeg,
      degreesOfFreedom: nuA,
      unit: 'deg',
      standardRef: `JCGM 100 / Euler-Jacobian (1-sigma max = ${uPnpRotDeg.toFixed(3)} deg)`,
    },
    {
      id: 'survey-rot-6dof',
      sourceLabel: 'Rigid-Body Fiducial Datum Angular Alignment Bound',
      category: 'calibration',
      uncertaintyType: 'Type B',
      distribution: 'Rectangular',
      divisor: Math.sqrt(3),
      halfWidth: aSurveyRotDeg,
      sensitivityCoeff: 1,
      standardUncertainty: uSurveyRotDeg,
      degreesOfFreedom: Infinity,
      unit: 'deg',
      standardRef: `NABL-141 Type B Rect. (a = ${aSurveyRotDeg.toFixed(2)} deg, div sqrt(3))`,
    },
  ];

  const spanForPct = isMicroDisplacementRegime ? null : spanMeters;
  const transFinal = finalizeGumBudget(transRawComponents, spanForPct, 'm', profile);

  // Compute attitude span for rotational relative summary
  const allAngles = validSteps.flatMap((s) =>
    [s.rollDeg ?? s.roll, s.pitch ?? s.elevationDeg, s.yaw ?? s.azimuthDeg].filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v)
    )
  );
  const rotSpanDeg =
    allAngles.length >= 2 ? Math.max(10.0, Math.max(...allAngles) - Math.min(...allAngles)) : 10.0;
  const rotFinal = finalizeGumBudget(rotRawComponents, rotSpanDeg, 'deg', profile);

  const transNrmsePct =
    spanForPct !== null ? Number(((transFinal.combinedUc / spanForPct) * 100.0).toFixed(4)) : null;
  const transExpandedPct =
    spanForPct !== null ? Number(((transFinal.expandedU9545 / spanForPct) * 100.0).toFixed(4)) : null;

  const transGrade: MetrologyGrade = isMicroDisplacementRegime
    ? transFinal.expandedU9545 * 1000 <= profile.microDisplacementGradeAUmm
      ? 'A'
      : transFinal.expandedU9545 * 1000 <= profile.microDisplacementGradeBUmm
      ? 'B'
      : 'C'
    : (transExpandedPct ?? 0) <= profile.gates6DOF.gradeATransExpandedPct
    ? 'A'
    : (transExpandedPct ?? 0) <= profile.gates6DOF.gradeBTransExpandedPct
    ? 'B'
    : 'C';

  // Rotational gate strictly on 1-sigma angular uncertainty from active profile
  const rotGrade: MetrologyGrade =
    rotFinal.combinedUc <= profile.gates6DOF.gradeAAttSigmaDeg
      ? 'A'
      : rotFinal.combinedUc <= profile.gates6DOF.gradeBAttSigmaDeg
      ? 'B'
      : 'C';

  const translationalReport: MetrologySubDomainReport = {
    domain: 'translational',
    combinedStandardUncertainty: transFinal.combinedUc,
    expandedUncertainty9545: transFinal.expandedU9545,
    effectiveDegreesOfFreedom: transFinal.nuEff,
    coverageFactorK: transFinal.coverageK,
    span: spanMeters,
    spanNormalizedNrmsePct: transNrmsePct,
    expandedUncertaintyPct: transExpandedPct,
    unit: 'm',
    grade: transGrade,
    gradeLabel: getMetrologyGradeTierLabel(transGrade, profile),
    budgetBreakdown: transFinal.rows,
  };

  const rotationalReport: MetrologySubDomainReport = {
    domain: 'rotational',
    combinedStandardUncertainty: rotFinal.combinedUc,
    expandedUncertainty9545: rotFinal.expandedU9545,
    effectiveDegreesOfFreedom: rotFinal.nuEff,
    coverageFactorK: rotFinal.coverageK,
    span: rotSpanDeg,
    spanNormalizedNrmsePct: Number(((rotFinal.combinedUc / rotSpanDeg) * 100.0).toFixed(4)),
    expandedUncertaintyPct: Number(((rotFinal.expandedU9545 / rotSpanDeg) * 100.0).toFixed(4)),
    unit: 'deg',
    grade: rotGrade,
    gradeLabel: getMetrologyGradeTierLabel(rotGrade, profile),
    budgetBreakdown: rotFinal.rows,
  };

  // Multi-Gate Grading (Monocular 6-DOF) driven strictly by active MetrologyStandardsProfile
  const gateReasons: string[] = [];
  const gateGrades: MetrologyGrade[] = [transGrade, rotGrade];
  const guardBandEvaluations: GuardBandEvaluation[] = [];

  if (isMicroDisplacementRegime) {
    const uMm = transFinal.expandedU9545 * 1000;
    gateReasons.push(
      `Micro-Displacement Regime (S=${(spanMeters * 1000).toFixed(1)} mm < ${(profile.microDisplacementSpanThresholdM * 1000).toFixed(0)} mm): Trans U_95.45 = +/-${uMm.toFixed(3)} mm -> Grade ${transGrade}.`
    );
    guardBandEvaluations.push(
      evaluateClause786GuardBand({
        id: 'gb-6dof-trans-micro',
        label: '6-DOF Translational Absolute Uncertainty (mm)',
        measuredValue: transFinal.combinedUc * 1000,
        expandedUncertainty: uMm,
        toleranceLimit: profile.microDisplacementGuardBandLimitMm,
        unit: 'mm',
        boundDirection: 'upper',
        guardBandMultiplier: profile.guardBandMultiplier,
      })
    );
  } else {
    if (transGrade !== 'A') {
      gateReasons.push(
        `6-DOF Translational U_95.45/S = ${(transExpandedPct ?? 0).toFixed(3)}% (Grade A <= ${profile.gates6DOF.gradeATransExpandedPct.toFixed(1)}%, Grade B <= ${profile.gates6DOF.gradeBTransExpandedPct.toFixed(1)}%).`
      );
    }
    guardBandEvaluations.push(
      evaluateClause786GuardBand({
        id: 'gb-6dof-trans',
        label: '6-DOF Translational Spatial Tolerance (% of Span)',
        measuredValue: transNrmsePct ?? 0,
        expandedUncertainty: transExpandedPct ?? 0,
        toleranceLimit: profile.gates6DOF.guardBandTransLimitPct,
        unit: '%',
        boundDirection: 'upper',
        guardBandMultiplier: profile.guardBandMultiplier,
      })
    );
  }

  if (rotGrade !== 'A') {
    gateReasons.push(
      `6-DOF Rotational 1-sigma = ${rotFinal.combinedUc.toFixed(3)} deg (Grade A <= ${profile.gates6DOF.gradeAAttSigmaDeg.toFixed(2)} deg, Grade B <= ${profile.gates6DOF.gradeBAttSigmaDeg.toFixed(2)} deg).`
    );
  }
  guardBandEvaluations.push(
    evaluateClause786GuardBand({
      id: 'gb-6dof-rot',
      label: '6-DOF Rotational Attitude Uncertainty (deg)',
      measuredValue: rotFinal.combinedUc,
      expandedUncertainty: rotFinal.expandedU9545,
      toleranceLimit: profile.gates6DOF.guardBandRotLimitDeg,
      unit: 'deg',
      boundDirection: 'upper',
      guardBandMultiplier: profile.guardBandMultiplier,
    })
  );

  const gReproj: MetrologyGrade =
    meanReprojResidualPx <= profile.gates6DOF.gradeAReprojPx
      ? 'A'
      : meanReprojResidualPx <= profile.gates6DOF.gradeBReprojPx
      ? 'B'
      : 'C';
  gateGrades.push(gReproj);
  if (gReproj !== 'A') {
    gateReasons.push(
      `6-DOF PnP Reprojection RMS = ${meanReprojResidualPx.toFixed(3)} px (Grade A <= ${profile.gates6DOF.gradeAReprojPx.toFixed(2)} px, Grade B <= ${profile.gates6DOF.gradeBReprojPx.toFixed(2)} px).`
    );
  }

  const gValid: MetrologyGrade =
    validFramePct >= profile.validFramePctGradeA
      ? 'A'
      : validFramePct >= profile.validFramePctGradeB
      ? 'B'
      : 'C';
  gateGrades.push(gValid);
  if (gValid !== 'A') {
    gateReasons.push(
      `Valid non-occluded frames = ${validFramePct.toFixed(1)}% (Grade A >= ${profile.validFramePctGradeA.toFixed(0)}%, Grade B >= ${profile.validFramePctGradeB.toFixed(0)}%).`
    );
  }

  if (
    markerCountsSummary &&
    markerCountsSummary.minM > 0 &&
    markerCountsSummary.minM < profile.gates6DOF.minVisibleStoreMarkers
  ) {
    gateGrades.push('C');
    gateReasons.push(
      `Minimum visible store markers N_M = ${markerCountsSummary.minM} (< ${profile.gates6DOF.minVisibleStoreMarkers} required for stable PnP).`
    );
  }

  // Optional IS/ISO/IEC 17025 Cl. 7.8.6 Guard-Band check on 6-DOF minimum clearance
  let minClrMeters: number | null = null;
  for (const s of validSteps) {
    if (!s.virtualPoints) continue;
    for (const vp of Object.values(s.virtualPoints)) {
      const anyVp = vp as { clearanceM?: number; clearanceMeters?: number; x: number; y: number; z: number };
      const clr =
        typeof anyVp.clearanceM === 'number' && Number.isFinite(anyVp.clearanceM)
          ? anyVp.clearanceM
          : typeof anyVp.clearanceMeters === 'number' && Number.isFinite(anyVp.clearanceMeters)
          ? anyVp.clearanceMeters
          : Math.hypot(anyVp.x, anyVp.y, anyVp.z);
      if (minClrMeters === null || clr < minClrMeters) {
        minClrMeters = clr;
      }
    }
  }
  if (minClrMeters !== null) {
    const safeLimitM = context?.minClearanceSafeLimitM ?? profile.gates6DOF.defaultClearanceSafeLimitM;
    guardBandEvaluations.push(
      evaluateClause786GuardBand({
        id: 'gb-6dof-clearance',
        label: '6-DOF Minimum Store-to-Pylon Clearance (mm)',
        measuredValue: minClrMeters * 1000,
        expandedUncertainty: transFinal.expandedU9545 * 1000,
        toleranceLimit: safeLimitM * 1000,
        unit: 'mm',
        boundDirection: 'lower',
        guardBandMultiplier: profile.guardBandMultiplier,
      })
    );
  }

  if (ambientPhysics.certificateExpired && certificateExpiryNotice) {
    gateGrades.push(profile.expiryCapGrade);
    gateReasons.push(certificateExpiryNotice);
  }

  const grade = worstGrade(gateGrades);
  const gradeLabel = getMetrologyGradeTierLabel(grade, profile);
  const overallAccuracyPct =
    transNrmsePct !== null ? Number(Math.max(0, 100.0 - transNrmsePct).toFixed(3)) : 100.0;
  const derivativeBounds = computeSeparateDerivativeBounds(transFinal.combinedUc, avgDt, etaFilt);

  return {
    mode: '6DOF',
    validStepCount,
    totalStepCount,
    validFramePct: Number(validFramePct.toFixed(2)),
    spanMeters,
    isMicroDisplacementRegime,
    combinedUcMeters: transFinal.combinedUc,
    expandedU9545Meters: transFinal.expandedU9545,
    nuEff: transFinal.nuEff,
    coverageK: transFinal.coverageK,
    spanNormalizedNrmsePct: transNrmsePct,
    expandedUncertaintyPct: transExpandedPct,
    overallAccuracyPct,
    meanReprojResidualPx,
    meanTriangulationSkewMm: Number((transFinal.combinedUc * 1000).toFixed(3)),
    isDltCalibrated: false,
    lensDistortionNotice: null,
    certificateExpired: ambientPhysics.certificateExpired,
    daysPastExpiry: ambientPhysics.daysPastExpiry,
    certificateExpiryNotice,
    ambientSoundSpeedMps,
    thermalScaleFactor: ambientPhysics.thermalScaleFactor,
    thermalCorrectionPpm: ambientPhysics.thermalCorrectionPpm,
    derivativeBounds,
    markerCountsSummary,
    translationalReport,
    rotationalReport,
    guardBandStatus: worstGuardBandStatus(guardBandEvaluations),
    guardBandEvaluations,
    gradeGateReasons: gateReasons,
    grade,
    gradeLabel,
    budgetBreakdown: transFinal.rows,
    canonicalChannelName: '6-DOF Translation (mm) & Attitude (deg)',
    profileId: profile.profileId,
    profileVersion: profile.version,
    decisionRuleStatement,
    softwareClassification,
  };
}

/**
 * Estimates the 1-sigma physical uncertainty (in channel native units) for any plotted variable at a step,
 * incorporating Filter-Attenuated Derivative Error Propagation (eta_filt) for velocity/acceleration bands.
 */
export function estimateStepChannelSigma(
  step: PointStep,
  variable: GraphAxisVariable,
  dtSeconds: number,
  etaFilt: number,
  angleUnit: AngleUnit = 'deg',
  fallbackResidualAbs: number = 0,
  scalePxPerMeter: number = 400,
  soundSpeedMps?: number
): number {
  const safeScale = Math.max(20, Number.isFinite(scalePxPerMeter) && scalePxPerMeter > 0 ? scalePxPerMeter : 400);
  const reprojPx = resolveStepReprojPx(step) ?? 0.15;
  const basePosSigma =
    step.sigmaX ??
    step.sigmaY ??
    step.sigmaZ ??
    step.reconstructionError3D ??
    Math.max(0.0002, reprojPx / safeScale);

  const baseAttSigmaDeg =
    step.sigmaPitch ?? step.sigmaYaw ?? step.sigmaRoll ?? Math.max(0.04, reprojPx * 0.18);
  const baseAttSigma =
    angleUnit === 'rad' ? (baseAttSigmaDeg * Math.PI) / 180 : baseAttSigmaDeg;

  const effDt = Math.max(dtSeconds, 0.008);

  let sigma: number;
  switch (variable) {
    case 't':
      sigma = dtSeconds * 0.01;
      break;
    case 'x':
    case 'distX':
      sigma = step.sigmaX ?? basePosSigma;
      break;
    case 'y':
    case 'distY':
      sigma = step.sigmaY ?? basePosSigma;
      break;
    case 'z':
    case 'distZ':
      sigma = step.sigmaZ ?? basePosSigma;
      break;
    case 'slantRange':
    case 'pathLength':
      sigma =
        step.sigmaX != null || step.sigmaY != null || step.sigmaZ != null
          ? Math.hypot(
              step.sigmaX ?? basePosSigma,
              step.sigmaY ?? basePosSigma,
              step.sigmaZ ?? basePosSigma
            ) / Math.SQRT2
          : basePosSigma;
      break;
    case 'roll': {
      const sr = step.sigmaRoll ?? baseAttSigmaDeg;
      sigma = angleUnit === 'rad' ? (sr * Math.PI) / 180 : sr;
      break;
    }
    case 'pitch': {
      const sp = step.sigmaPitch ?? baseAttSigmaDeg;
      sigma = angleUnit === 'rad' ? (sp * Math.PI) / 180 : sp;
      break;
    }
    case 'yaw': {
      const sy = step.sigmaYaw ?? baseAttSigmaDeg;
      sigma = angleUnit === 'rad' ? (sy * Math.PI) / 180 : sy;
      break;
    }
    case 'vx':
    case 'vy':
    case 'vz':
    case 'v': {
      const posSig =
        variable === 'vx'
          ? step.sigmaX ?? basePosSigma
          : variable === 'vy'
          ? step.sigmaY ?? basePosSigma
          : variable === 'vz'
          ? step.sigmaZ ?? basePosSigma
          : basePosSigma;
      sigma = posSig * (1 / (Math.SQRT2 * effDt)) * etaFilt;
      break;
    }
    case 'ax':
    case 'ay':
    case 'az':
    case 'a': {
      const posSig =
        variable === 'ax'
          ? step.sigmaX ?? basePosSigma
          : variable === 'ay'
          ? step.sigmaY ?? basePosSigma
          : variable === 'az'
          ? step.sigmaZ ?? basePosSigma
          : basePosSigma;
      const effDt2 = Math.max(effDt, 0.025);
      sigma = posSig * (Math.sqrt(6) / (effDt2 * effDt2)) * (etaFilt * etaFilt);
      break;
    }
    case 'omegaRoll':
    case 'omegaPitch':
    case 'omegaYaw': {
      sigma = baseAttSigma * (1 / (Math.SQRT2 * effDt)) * etaFilt;
      break;
    }
    case 'alphaRoll':
    case 'alphaPitch':
    case 'alphaYaw': {
      const effDt2 = Math.max(effDt, 0.025);
      sigma = baseAttSigma * (Math.sqrt(6) / (effDt2 * effDt2)) * (etaFilt * etaFilt);
      break;
    }
    case 'mach': {
      const vSig = basePosSigma * (1 / (Math.SQRT2 * effDt)) * etaFilt;
      sigma = vSig / resolveSoundSpeedMps(soundSpeedMps);
      break;
    }
    case 'gForce': {
      const effDt2 = Math.max(effDt, 0.025);
      const aSig = basePosSigma * (Math.sqrt(6) / (effDt2 * effDt2)) * (etaFilt * etaFilt);
      sigma = aSig / 9.80665;
      break;
    }
    case 'reprojResidualPx':
      sigma = reprojPx * 0.1;
      break;
    case 'triangulationSkewMm':
      sigma = (step.reconstructionError3D ?? basePosSigma) * 1000 * 0.1;
      break;
    case 'errorPct':
      sigma = 0.05;
      break;
    default:
      sigma = fallbackResidualAbs > 0 ? fallbackResidualAbs : basePosSigma;
      break;
  }

  if (fallbackResidualAbs > 0 && Number.isFinite(fallbackResidualAbs)) {
    sigma = Math.sqrt(0.65 * sigma * sigma + 0.35 * fallbackResidualAbs * fallbackResidualAbs);
  }

  return Number.isFinite(sigma) && sigma >= 0 ? sigma : 0;
}

/**
 * Computes a complete AnalysisErrorReport & per-frame FrameErrorMetrics array for any plotted series,
 * routing system-level certification, GUM Table 3.1 budgets, Welch-Satterthwaite k(nu_eff),
 * and Clause 7.8.6 Guard-Band status strictly through the canonical mode-separated GUM engine
 * while preserving channel-accurate per-frame error bands for PlotView.
 */
export function computeSeriesErrorAnalysis(params: {
  steps: PointStep[];
  frames: number[];
  stepKeys?: string[];
  yValues: (number | null)[];
  xValues: (number | null)[];
  varY: PlotVariable;
  varX: GraphAxisVariable;
  transformModeY: GraphTransformMode;
  config: GraphConfig;
  context?: MetrologyEvaluationContext;
}): AnalysisErrorReport {
  const {
    steps,
    frames,
    stepKeys,
    yValues,
    xValues,
    varY,
    varX,
    transformModeY,
    config,
    context,
  } = params;

  // 1. Run canonical mode-separated NABL-141 / JCGM 100 engine FIRST
  const profile = resolveMetrologyStandardsProfile(context?.profile);
  const canonical = evaluateModeMetrologyReport({ steps, config, context: { ...context, profile } });
  const mode = canonical.mode;

  const angleUnit = config.angleUnit ?? 'deg';
  const isParametric = varX !== 't';
  const isPhantomAttitudeInPointMode =
    (mode === '2D' || mode === '3D') &&
    (varY === 'roll' ||
      varY === 'pitch' ||
      varY === 'yaw' ||
      varY === 'omegaRoll' ||
      varY === 'omegaPitch' ||
      varY === 'omegaYaw' ||
      varY === 'alphaRoll' ||
      varY === 'alphaPitch' ||
      varY === 'alphaYaw');

  const isDerivativeChannel =
    varY === 'vx' ||
    varY === 'vy' ||
    varY === 'vz' ||
    varY === 'v' ||
    varY === 'ax' ||
    varY === 'ay' ||
    varY === 'az' ||
    varY === 'a' ||
    varY === 'gForce' ||
    varY === 'mach' ||
    varY === 'omegaRoll' ||
    varY === 'omegaPitch' ||
    varY === 'omegaYaw' ||
    varY === 'alphaRoll' ||
    varY === 'alphaPitch' ||
    varY === 'alphaYaw';

  const unitY = isPhantomAttitudeInPointMode ? 'm' : getChannelUnit(varY, angleUnit);
  const unitX = getChannelUnit(varX, angleUnit);
  const channelName = isPhantomAttitudeInPointMode
    ? canonical.canonicalChannelName
    : getChannelLabel(varY, transformModeY, config.relativeToOrigin ?? true, angleUnit);

  const avgDt = estimateAverageDt(steps, context?.fps);
  const etaFilt = computeFilterNoiseAttenuationFactor(avgDt, config.filterConfig);

  const characteristicLengthMeters =
    context?.characteristicLengthMeters ??
    context?.calibration?.worldLength ??
    context?.calibration?.realLength ??
    context?.triangulation?.baselineMeters ??
    1.0;

  const refFloorY = getCharacteristicReferenceFloor(
    isPhantomAttitudeInPointMode ? 'z' : varY,
    angleUnit,
    characteristicLengthMeters
  );
  const refFloorX = getCharacteristicReferenceFloor(varX, angleUnit, characteristicLengthMeters);

  // Valid series for channel-level per-frame error bands
  const validYIndices: number[] = [];
  const validYVals: number[] = [];
  for (let i = 0; i < yValues.length; i++) {
    const v = yValues[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) {
      validYIndices.push(i);
      validYVals.push(v);
    }
  }
  const validXVals = xValues.filter(
    (v): v is number => v !== null && v !== undefined && Number.isFinite(v)
  );

  const spanY = validYVals.length >= 2 ? Math.max(...validYVals) - Math.min(...validYVals) : 0;
  const spanX = validXVals.length >= 2 ? Math.max(...validXVals) - Math.min(...validXVals) : 0;

  const effectiveDenominatorY = Math.max(spanY, refFloorY);
  const effectiveDenominatorX = Math.max(spanX, refFloorX);

  const smoothYVals =
    validYVals.length >= 5
      ? applySavitzkyGolayFilter(
          validYVals,
          config.filterConfig?.windowSize || 7,
          config.filterConfig?.polyOrder || 2
        )
      : validYVals;

  const residualMapY = new Map<number, number>();
  for (let k = 0; k < validYIndices.length; k++) {
    residualMapY.set(validYIndices[k], Math.abs(validYVals[k] - smoothYVals[k]));
  }

  const scalePxPerMeter =
    context?.calibration?.pixelsPerMeter ??
    context?.calibration?.scale ??
    context?.triangulation?.pixelsPerMeterCam1 ??
    profile.fallbackPxPerMeter;

  const stepByKey = new Map<string, PointStep>();
  const stepByFrame = new Map<number, PointStep>();
  for (let idx = 0; idx < steps.length; idx++) {
    const s = steps[idx];
    stepByKey.set(getStepUniqueKey(s, idx), s);
    if (s.stepKey) stepByKey.set(s.stepKey, s);
    stepByFrame.set(s.frame, s);
  }

  const frameMetrics: FrameErrorMetrics[] = [];
  const validChannelErrorPcts: number[] = [];
  const validSigmaY: number[] = [];
  const validSigmaX: number[] = [];

  for (let i = 0; i < frames.length; i++) {
    const frameNum = frames[i];
    const stepKey = stepKeys?.[i];
    const step = (stepKey ? stepByKey.get(stepKey) : undefined) ?? stepByFrame.get(frameNum);
    const yVal = yValues[i];
    const xVal = xValues[i];

    if (!step || !isValidStepForMode(step, mode) || (!isPhantomAttitudeInPointMode && (yVal === null || !Number.isFinite(yVal)))) {
      frameMetrics.push({
        stepKey,
        frame: frameNum,
        value: null,
        xValue: xVal,
        sigmaAbs: 0,
        xSigmaAbs: 0,
        errorPct: 0,
        xErrorPct: 0,
        yErrorPct: 0,
        accuracyPct: 100,
        residualAbs: 0,
        absoluteUncertainty: 0,
        reprojResidualPx: step && (mode !== '3D' || canonical.isDltCalibrated) ? resolveStepReprojPx(step) : null,
        triangulationSkewMm: step?.reconstructionError3D != null && Number.isFinite(step.reconstructionError3D)
          ? Number((step.reconstructionError3D * 1000).toFixed(4))
          : 0,
        isOutlier2Sigma: false,
      });
      continue;
    }

    const residualAbs = isPhantomAttitudeInPointMode ? 0 : residualMapY.get(i) ?? 0;
    const sigmaY = isPhantomAttitudeInPointMode
      ? canonical.combinedUcMeters
      : estimateStepChannelSigma(
          step,
          varY,
          avgDt,
          etaFilt,
          angleUnit,
          residualAbs,
          scalePxPerMeter,
          canonical.ambientSoundSpeedMps
        );

    const effYVal = isPhantomAttitudeInPointMode
      ? Math.hypot(step.x, step.y, step.z ?? 0)
      : yVal;
    const effSpanForStep = isPhantomAttitudeInPointMode
      ? Math.max(canonical.spanMeters, profile.microDisplacementSpanThresholdM)
      : spanY;

    const yErrorPct = computeZeroSafeErrorPct(sigmaY, effYVal, effSpanForStep, refFloorY);
    let xSigma = 0;
    let xErrorPct = 0;
    let combinedErrorPct = yErrorPct;

    if (isParametric && xVal !== null && Number.isFinite(xVal)) {
      xSigma = estimateStepChannelSigma(
        step,
        varX,
        avgDt,
        etaFilt,
        angleUnit,
        0,
        scalePxPerMeter,
        canonical.ambientSoundSpeedMps
      );
      xErrorPct = computeZeroSafeErrorPct(xSigma, xVal, spanX, refFloorX);
      combinedErrorPct = Math.sqrt((xErrorPct * xErrorPct + yErrorPct * yErrorPct) / 2);
      validSigmaX.push(xSigma);
    }

    const reprojPx =
      mode === '3D' && !canonical.isDltCalibrated
        ? null
        : resolveStepReprojPx(step);
    const skewMm =
      step.reconstructionError3D != null && Number.isFinite(step.reconstructionError3D)
        ? step.reconstructionError3D * 1000.0
        : canonical.meanTriangulationSkewMm;

    const accuracyPct = Math.max(0, 100.0 - combinedErrorPct);
    validChannelErrorPcts.push(combinedErrorPct);
    validSigmaY.push(sigmaY);

    const effResAbs = Number((residualAbs > 0 ? residualAbs : sigmaY).toFixed(6));
    frameMetrics.push({
      stepKey,
      frame: frameNum,
      value: effYVal,
      xValue: xVal,
      sigmaAbs: Number(sigmaY.toFixed(6)),
      xSigmaAbs: Number(xSigma.toFixed(6)),
      errorPct: Number(combinedErrorPct.toFixed(4)),
      xErrorPct: Number(xErrorPct.toFixed(4)),
      yErrorPct: Number(yErrorPct.toFixed(4)),
      accuracyPct: Number(accuracyPct.toFixed(4)),
      residualAbs: effResAbs,
      absoluteUncertainty: effResAbs,
      reprojResidualPx: reprojPx !== null ? Number(reprojPx.toFixed(4)) : null,
      triangulationSkewMm: Number(skewMm.toFixed(4)),
      isOutlier2Sigma: false,
    });
  }

  const sampleCount = validChannelErrorPcts.length;
  if (sampleCount === 0) {
    const defaultTier = getMetrologyGradeTierLabel('A', profile);
    return {
      mode,
      channelName,
      channelLabel: channelName,
      varX,
      varY,
      isParametric,
      sampleCount: 0,
      totalSampleCount: steps.length,
      validFramePct: canonical.validFramePct,
      spanY: 0,
      refFloorY,
      effectiveDenominatorY: refFloorY,
      characteristicScale: refFloorY,
      meanErrorPct: 0,
      rmsErrorPct: 0,
      nrmsePct: 0,
      spanNormalizedNrmsePct: canonical.spanNormalizedNrmsePct,
      isMicroDisplacementRegime: canonical.isMicroDisplacementRegime,
      maxErrorPct: 0,
      worstFrameIndex: frames[0] ?? 0,
      p95ErrorPct: 0,
      overallAccuracyPct: 100,
      absoluteRMSE: 0,
      unit: unitY,
      xAbsoluteRMSE: isParametric ? 0 : undefined,
      xUnit: isParametric ? unitX : undefined,
      effectiveDegreesOfFreedom: canonical.nuEff,
      coverageFactorK: canonical.coverageK,
      expandedUncertaintyAbs: canonical.expandedU9545Meters,
      expandedUncertaintyPct: canonical.expandedUncertaintyPct,
      meanReprojResidualPx: canonical.meanReprojResidualPx,
      meanReprojectionErrorPx: canonical.meanReprojResidualPx,
      meanTriangulationSkewMm: canonical.meanTriangulationSkewMm,
      isDltCalibrated: canonical.isDltCalibrated,
      lensDistortionNotice: canonical.lensDistortionNotice,
      certificateExpired: canonical.certificateExpired,
      daysPastExpiry: canonical.daysPastExpiry,
      certificateExpiryNotice: canonical.certificateExpiryNotice,
      ambientSoundSpeedMps: canonical.ambientSoundSpeedMps,
      thermalScaleFactor: canonical.thermalScaleFactor,
      thermalCorrectionPpm: canonical.thermalCorrectionPpm,
      derivativeBounds: canonical.derivativeBounds,
      markerCountsSummary: canonical.markerCountsSummary,
      translationalReport: canonical.translationalReport,
      rotationalReport: canonical.rotationalReport,
      guardBandStatus: canonical.guardBandStatus,
      guardBandEvaluations: canonical.guardBandEvaluations,
      decisionRuleStatement: canonical.decisionRuleStatement,
      softwareClassification: canonical.softwareClassification,
      profileId: canonical.profileId,
      profileVersion: canonical.profileVersion,
      gradeGateReasons: canonical.gradeGateReasons,
      filterAttenuationFactor: Number(etaFilt.toFixed(3)),
      metrologyGrade: 'A',
      certificationGrade: 'A',
      metrologyGradeLabel: defaultTier,
      gradeDescription: defaultTier,
      budgetBreakdown: canonical.budgetBreakdown,
      frameMetrics,
      perFrame: frameMetrics,
    };
  }

  // Channel-level derivative statistics vs canonical spatial certification statistics
  const channelMeanErrorPct =
    validChannelErrorPcts.reduce((acc, v) => acc + v, 0) / sampleCount;
  const channelRmsErrorPct = Math.sqrt(
    validChannelErrorPcts.reduce((acc, v) => acc + v * v, 0) / sampleCount
  );
  const channelAbsoluteRMSE = Math.sqrt(
    validSigmaY.reduce((acc, s) => acc + s * s, 0) / validSigmaY.length
  );
  const xAbsoluteRMSE =
    isParametric && validSigmaX.length > 0
      ? Math.sqrt(validSigmaX.reduce((acc, s) => acc + s * s, 0) / validSigmaX.length)
      : undefined;

  let maxErrorPct = 0;
  let worstFrameIndex = frames[0] ?? 0;
  for (const fm of frameMetrics) {
    if (fm.value !== null && fm.errorPct >= maxErrorPct) {
      maxErrorPct = fm.errorPct;
      worstFrameIndex = fm.frame;
    }
  }

  const sortedErrors = [...validChannelErrorPcts].sort((a, b) => a - b);
  const p95Idx = Math.min(sortedErrors.length - 1, Math.floor(sortedErrors.length * 0.95));
  const channelP95Pct = Math.max(sortedErrors[p95Idx] ?? channelRmsErrorPct * 1.96, channelRmsErrorPct * 1.65);

  for (const fm of frameMetrics) {
    if (fm.value !== null && fm.errorPct > channelP95Pct && fm.errorPct > 0.05) {
      fm.isOutlier2Sigma = true;
    }
  }

  // For derivative channels (vx/vy/vz/v/a/gForce), expose filter-attenuated channel RMSE/NRMSE so
  // derivative filter tests and plot error envelopes reflect eta_filt accurately, while ALWAYS
  // anchoring system certification grade, Table 3.1 GUM budget, nu_eff, k, and Guard-Band on canonical mode math!
  // In genuine Monocular 6-DOF mode when plotting an attitude channel (roll/pitch/yaw), display the
  // rotational GUM sub-domain unit (° / rad) and uncertainty so Pitch-vs-Velocity parametric plots stay unit-consistent.
  const useChannelMetricForDisplay = isDerivativeChannel && !isPhantomAttitudeInPointMode;
  const isActiveRotationalIn6Dof =
    !useChannelMetricForDisplay &&
    canonical.mode === '6DOF' &&
    (varY === 'roll' || varY === 'pitch' || varY === 'yaw') &&
    Boolean(canonical.rotationalReport);
  const rotSub = isActiveRotationalIn6Dof ? canonical.rotationalReport : undefined;
  const rotScale = angleUnit === 'rad' ? Math.PI / 180 : 1;

  const displayRmsPct = useChannelMetricForDisplay
    ? Number(channelRmsErrorPct.toFixed(3))
    : rotSub
    ? Number((rotSub.spanNormalizedNrmsePct ?? 0).toFixed(3))
    : canonical.spanNormalizedNrmsePct !== null
    ? Number(canonical.spanNormalizedNrmsePct.toFixed(3))
    : 0;
  const displayAbsoluteRMSE = useChannelMetricForDisplay
    ? Number(channelAbsoluteRMSE.toFixed(5))
    : rotSub
    ? Number((rotSub.combinedStandardUncertainty * rotScale).toFixed(5))
    : Number(canonical.combinedUcMeters.toFixed(6));
  const displayExpandedPct = useChannelMetricForDisplay
    ? Number(channelP95Pct.toFixed(3))
    : rotSub
    ? Number((rotSub.expandedUncertaintyPct ?? 0).toFixed(3))
    : canonical.expandedUncertaintyPct !== null
    ? Number(canonical.expandedUncertaintyPct.toFixed(3))
    : 0;
  const displayAccuracyPct = useChannelMetricForDisplay
    ? Number(Math.max(0, 100.0 - channelRmsErrorPct).toFixed(3))
    : rotSub && rotSub.spanNormalizedNrmsePct !== null
    ? Number(Math.max(0, 100.0 - rotSub.spanNormalizedNrmsePct).toFixed(3))
    : canonical.overallAccuracyPct;

  const effectiveScaleOut = useChannelMetricForDisplay
    ? Number(effectiveDenominatorY.toFixed(5))
    : rotSub
    ? Number(Math.max(rotSub.span * rotScale, 0.0001).toFixed(5))
    : Number(Math.max(canonical.spanMeters, 0.0001).toFixed(5));

  return {
    mode,
    channelName,
    channelLabel: channelName,
    varX,
    varY,
    isParametric,
    sampleCount,
    totalSampleCount: canonical.totalStepCount,
    validFramePct: canonical.validFramePct,
    spanY: Number((useChannelMetricForDisplay ? spanY : rotSub ? rotSub.span * rotScale : canonical.spanMeters).toFixed(5)),
    refFloorY: Number(refFloorY.toFixed(5)),
    effectiveDenominatorY: effectiveScaleOut,
    characteristicScale: effectiveScaleOut,
    spanX: isParametric ? Number(spanX.toFixed(5)) : undefined,
    refFloorX: isParametric ? Number(refFloorX.toFixed(5)) : undefined,
    effectiveDenominatorX: isParametric ? Number(effectiveDenominatorX.toFixed(5)) : undefined,
    meanErrorPct: Number((useChannelMetricForDisplay ? channelMeanErrorPct : displayRmsPct).toFixed(3)),
    rmsErrorPct: displayRmsPct,
    nrmsePct: displayRmsPct,
    spanNormalizedNrmsePct: useChannelMetricForDisplay
      ? displayRmsPct
      : rotSub
      ? rotSub.spanNormalizedNrmsePct
      : canonical.spanNormalizedNrmsePct,
    isMicroDisplacementRegime: !useChannelMetricForDisplay && !rotSub && canonical.isMicroDisplacementRegime,
    maxErrorPct: Number(maxErrorPct.toFixed(3)),
    worstFrameIndex,
    p95ErrorPct: displayExpandedPct,
    overallAccuracyPct: displayAccuracyPct,
    absoluteRMSE: displayAbsoluteRMSE,
    unit: useChannelMetricForDisplay || rotSub ? unitY : 'm',
    xAbsoluteRMSE: xAbsoluteRMSE !== undefined ? Number(xAbsoluteRMSE.toFixed(5)) : undefined,
    xUnit: isParametric ? unitX : undefined,
    effectiveDegreesOfFreedom: rotSub ? rotSub.effectiveDegreesOfFreedom : canonical.nuEff,
    coverageFactorK: rotSub ? rotSub.coverageFactorK : canonical.coverageK,
    expandedUncertaintyAbs: useChannelMetricForDisplay
      ? Number((canonical.coverageK * channelAbsoluteRMSE).toFixed(6))
      : rotSub
      ? Number((rotSub.expandedUncertainty9545 * rotScale).toFixed(6))
      : Number(canonical.expandedU9545Meters.toFixed(6)),
    expandedUncertaintyPct: useChannelMetricForDisplay
      ? displayExpandedPct
      : rotSub
      ? rotSub.expandedUncertaintyPct
      : canonical.expandedUncertaintyPct,
    meanReprojResidualPx: canonical.meanReprojResidualPx,
    meanReprojectionErrorPx: canonical.meanReprojResidualPx,
    meanTriangulationSkewMm: canonical.meanTriangulationSkewMm,
    isDltCalibrated: canonical.isDltCalibrated,
    lensDistortionNotice: canonical.lensDistortionNotice,
    certificateExpired: canonical.certificateExpired,
    daysPastExpiry: canonical.daysPastExpiry,
    certificateExpiryNotice: canonical.certificateExpiryNotice,
    ambientSoundSpeedMps: canonical.ambientSoundSpeedMps,
    thermalScaleFactor: canonical.thermalScaleFactor,
    thermalCorrectionPpm: canonical.thermalCorrectionPpm,
    derivativeBounds: canonical.derivativeBounds,
    markerCountsSummary: canonical.markerCountsSummary,
    translationalReport: canonical.translationalReport,
    rotationalReport: canonical.rotationalReport,
    guardBandStatus: canonical.guardBandStatus,
    guardBandEvaluations: canonical.guardBandEvaluations,
    decisionRuleStatement: canonical.decisionRuleStatement,
    softwareClassification: canonical.softwareClassification,
    profileId: canonical.profileId,
    profileVersion: canonical.profileVersion,
    gradeGateReasons: canonical.gradeGateReasons,
    filterAttenuationFactor: Number(etaFilt.toFixed(3)),
    metrologyGrade: canonical.grade,
    certificationGrade: canonical.grade,
    metrologyGradeLabel: canonical.gradeLabel,
    gradeDescription: canonical.gradeLabel,
    budgetBreakdown: canonical.budgetBreakdown,
    frameMetrics,
    perFrame: frameMetrics,
  };
}

/**
 * Returns the bottom-up GUM uncertainty budget decomposition rows from an AnalysisErrorReport.
 * Never fabricates hardcoded percentage slices (38%/34%/16%/12%) or Catmull-Rom labels.
 */
export function buildMetrologyAuditBudget(
  params:
    | AnalysisErrorReport
    | {
        mode: '2D' | '3D' | '6DOF' | '2d' | '3d_stereo' | '6dof';
        rmsErrorPct: number;
        calScaleErrorPct: number;
        meanReprojResidualPx: number | null;
        meanTriangulationSkewMm: number;
        absoluteRMSE: number;
        unitY: string;
        leverRadius: number;
        etaFilt: number;
      }
): MetrologyBudgetSource[] {
  if ('budgetBreakdown' in params && Array.isArray(params.budgetBreakdown) && params.budgetBreakdown.length > 0) {
    return params.budgetBreakdown;
  }

  // Fallback for synthetic raw-parameter callers: construct genuine single-source GUM row
  const absU = 'absoluteRMSE' in params && Number.isFinite(params.absoluteRMSE) ? params.absoluteRMSE : 0;
  const unit: 'm' | 'deg' =
    'unit' in params && (params.unit === 'deg' || params.unit === '°') ? 'deg' : 'm';
  const rel = 'rmsErrorPct' in params && Number.isFinite(params.rmsErrorPct) ? params.rmsErrorPct : 0;
  const label = formatPhysicalUncertainty(absU, unit);

  return [
    {
      id: 'gum-combined-fallback',
      sourceLabel: 'Combined Optical Measurement Uncertainty (GUM RSS)',
      name: 'Combined Optical Measurement Uncertainty (GUM RSS)',
      category: 'calibration',
      uncertaintyType: 'Type B',
      distribution: 'Normal',
      divisor: 1,
      halfWidth: absU,
      sensitivityCoeff: 1,
      standardUncertainty: absU,
      degreesOfFreedom: Infinity,
      unit,
      contributionPct: Number(rel.toFixed(3)),
      errorPct: Number(rel.toFixed(3)),
      shareOfTotalPct: 100.0,
      sharePct: 100.0,
      absoluteValueStr: label,
      physicalResidualLabel: label,
      standardRef: 'NABL-141 Issue 04 / JCGM 100 (GUM)',
      description: 'NABL-141 Issue 04 / JCGM 100 (GUM)',
    },
  ];
}

/**
 * Formats the Absolute Uncertainty / RMSE with clean engineering units
 * (converts meters < 0.05 m to mm for crisp display when unit === 'm').
 */
export function formatCompactAbsoluteError(rmse: number, unit: string): string {
  if (!Number.isFinite(rmse)) return `0.00 ${unit}`;
  if (unit === 'm' && rmse > 0 && rmse < 0.05) {
    return `${(rmse * 1000).toFixed(2)} mm`;
  }
  if (rmse < 0.01 && rmse > 0) {
    return `${rmse.toFixed(4)} ${unit}`;
  }
  return `${rmse.toFixed(3)} ${unit}`;
}
