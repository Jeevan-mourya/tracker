/**
 * @module metrologyStandardsProfile
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard NABL-141 Issue 04; JCGM 100:2008 (GUM Table G.2); IS/ISO/IEC 17025:2017 Cl. 7.8.6
 * @req REQ-GEO-001, REQ-MET-001, REQ-MET-002, REQ-MET-003
 * @determinism 100% Deterministic (Immutable Versioned Profile Registry; Zero Hardcoded Math Cutoffs)
 * @units Length: m | Angle: deg | Image: px | CTE: 1/K | Temp: degC
 *
 * Versioned Metrology Standards Profile Registry
 *
 * Centralizes every grading cutoff, Type B uncertainty bound, thermal expansion coefficient,
 * JCGM 100 Table G.2 Student's t knot, and IS/ISO/IEC 17025:2017 Clause 7.8.6 Guard-Band
 * parameter so no math or metrology engine embeds hardcoded threshold literals.
 *
 * Profiles:
 *   - NABL141_DEFAULT          : Formal NABL-141 Issue 04 / JCGM 100 (GUM) / IS/ISO/IEC 17025:2017 baseline
 *   - STRICT_AEROSPACE_OPTICAL : Tighter DRDO / CEMILAC / ISRO flight-range optical qualification gates
 *   - CUSTOM                   : User-override profile merged cleanly on top of a validated base preset
 */

import type { MetrologyGrade } from '../types';

export type MetrologyProfilePresetId =
  | 'NABL141_DEFAULT'
  | 'STRICT_AEROSPACE_OPTICAL'
  | 'CUSTOM';

export type ScaleBarMaterial =
  | 'invar'
  | 'steel'
  | 'aluminum'
  | 'carbon-fiber';

export interface MetrologyGates2D {
  /** Expanded uncertainty U_95.45 / S (%) threshold for Grade A */
  gradeAExpandedPct: number;
  /** Expanded uncertainty U_95.45 / S (%) threshold for Grade B */
  gradeBExpandedPct: number;
  /** 1-sigma span-normalized NRMSE (%) threshold for Grade A */
  gradeANrmsePct: number;
  /** 1-sigma span-normalized NRMSE (%) threshold for Grade B */
  gradeBNrmsePct: number;
  /** Guard-band spatial tolerance limit (% of span) */
  guardBandSpatialLimitPct: number;
}

export interface MetrologyGates3D {
  /** Expanded uncertainty U_95.45 / S (%) threshold for Grade A */
  gradeAExpandedPct: number;
  /** Expanded uncertainty U_95.45 / S (%) threshold for Grade B */
  gradeBExpandedPct: number;
  /** 1-sigma span-normalized NRMSE (%) threshold for Grade A */
  gradeANrmsePct: number;
  /** 1-sigma span-normalized NRMSE (%) threshold for Grade B */
  gradeBNrmsePct: number;
  /** Epipolar reprojection RMS (px) threshold for Grade A */
  gradeAReprojPx: number;
  /** Epipolar reprojection RMS (px) threshold for Grade B */
  gradeBReprojPx: number;
  /** 3D ray-skew / shared-axis parity RMS (mm) threshold for Grade A */
  gradeASkewMm: number;
  /** 3D ray-skew / shared-axis parity RMS (mm) threshold for Grade B */
  gradeBSkewMm: number;
  /** Minimum acute optical ray convergence angle (deg) before hard DLT rejection */
  minConvergenceDeg: number;
  /** Minimum convergence angle (deg) required to avoid shallow-geometry Grade C downgrade */
  optimalConvergenceDeg: number;
  /** Maximum row-normalized DLT matrix condition number kappa before hard rejection */
  maxConditionNumber: number;
  /** Maximum per-observation mean reprojection residual (px) before hard DLT rejection */
  maxReprojRejectionPx: number;
  /** Guard-band spatial tolerance limit (% of span) */
  guardBandSpatialLimitPct: number;
  /** Guard-band ray-skew tolerance limit (mm) */
  guardBandSkewLimitMm: number;
}

export interface MetrologyGates6DOF {
  /** Translational expanded uncertainty U_95.45 / S (%) threshold for Grade A */
  gradeATransExpandedPct: number;
  /** Translational expanded uncertainty U_95.45 / S (%) threshold for Grade B */
  gradeBTransExpandedPct: number;
  /** Rotational 1-sigma attitude uncertainty (deg) threshold for Grade A */
  gradeAAttSigmaDeg: number;
  /** Rotational 1-sigma attitude uncertainty (deg) threshold for Grade B */
  gradeBAttSigmaDeg: number;
  /** PnP reprojection RMS (px) threshold for Grade A */
  gradeAReprojPx: number;
  /** PnP reprojection RMS (px) threshold for Grade B */
  gradeBReprojPx: number;
  /** Guard-band translational tolerance limit (% of span) */
  guardBandTransLimitPct: number;
  /** Guard-band rotational tolerance limit (deg) */
  guardBandRotLimitDeg: number;
  /** Minimum simultaneously visible store markers required for stable PnP */
  minVisibleStoreMarkers: number;
  /** Default minimum store-to-pylon clearance safe limit (m) */
  defaultClearanceSafeLimitM: number;
  /** Surveyed ACS fiducial translational tolerance half-width (m) */
  surveyTransHalfWidthM: number;
  /** Surveyed ACS fiducial angular datum bound half-width (deg) */
  surveyRotHalfWidthDeg: number;
}

export interface MetrologyStandardsProfile {
  profileId: MetrologyProfilePresetId;
  version: string;
  displayName: string;
  standardReference: string;

  /** Exact JCGM 100:2008 Table G.2 Student's t knots for p = 95.45% */
  tableG2Knots: Record<number, number>;
  /** Asymptotic coverage factor k_95.45 at nu_eff = Infinity */
  tableG2Inf: number;

  /** IS/ISO/IEC 17025:2017 Clause 7.8.6 Guard-Band parameters */
  guardBandMultiplier: number;
  falseAcceptRiskPct: number;
  expiryCapGrade: MetrologyGrade;
  dualStickCapGrade: MetrologyGrade;

  /** Small-span Micro-Displacement Regime thresholds */
  microDisplacementSpanThresholdM: number;
  microDisplacementGradeAUmm: number;
  microDisplacementGradeBUmm: number;
  microDisplacementGuardBandLimitMm: number;

  /** Valid tracked frame completeness gates (%) */
  validFramePctGradeA: number;
  validFramePctGradeB: number;

  /** Type B optical & calibration defaults */
  planarUncalibratedRadialHalfWidthFraction: number;
  defaultScaleUncertaintyFraction: number;
  defaultTempUncertaintyHalfWidthC: number;
  referenceMetrologyTempC: number;
  subPixelAutoSigmaPx: number;
  subPixelManualSigmaPx: number;
  fallbackPxPerMeter: number;

  /** Linear thermal expansion coefficients alpha (1 / deg C) by scale-bar material */
  thermalExpansionCoeffs: Record<ScaleBarMaterial, number>;

  /** Mode-specific grading & DLT/6-DOF conformity gates */
  gates2D: MetrologyGates2D;
  gates3D: MetrologyGates3D;
  gates6DOF: MetrologyGates6DOF;

  /** Clean unprefixed grade tier descriptions */
  gradeTierLabels: Record<MetrologyGrade, string>;
  softwareClassification: string;
}

/**
 * Exact JCGM 100:2008 (GUM) Table G.2 Student's t coverage factors for p = 95.45%.
 * Preserves exact GUM knots: 10->2.28, 12->2.23, 14->2.20, 15->2.18, 20->2.13, 50->2.05, 100->2.025, 200->2.01, Inf->2.00.
 */
export const EXACT_JCGM100_TABLE_G2_9545: Readonly<Record<number, number>> = Object.freeze({
  1: 13.97,
  2: 4.53,
  3: 3.31,
  4: 2.87,
  5: 2.65,
  6: 2.52,
  7: 2.43,
  8: 2.37,
  9: 2.32,
  10: 2.28,
  11: 2.25,
  12: 2.23,
  13: 2.21,
  14: 2.20,
  15: 2.18,
  16: 2.17,
  17: 2.16,
  18: 2.15,
  19: 2.14,
  20: 2.13,
  25: 2.11,
  30: 2.09,
  35: 2.07,
  40: 2.06,
  50: 2.05,
  100: 2.025,
  200: 2.01,
});

export const DEFAULT_THERMAL_EXPANSION_COEFFS: Readonly<Record<ScaleBarMaterial, number>> = Object.freeze({
  invar: 1.2e-6,
  steel: 11.5e-6,
  aluminum: 23.1e-6,
  'carbon-fiber': 0.5e-6,
});

export const NABL141_DEFAULT_PROFILE: MetrologyStandardsProfile = Object.freeze({
  profileId: 'NABL141_DEFAULT',
  version: '2026.1-NABL141-Iss04',
  displayName: 'NABL-141 Issue 04 Default',
  standardReference: 'NABL-141 Issue 04 / JCGM 100 (GUM) / IS/ISO/IEC 17025:2017 Cl. 7.8.6',

  tableG2Knots: { ...EXACT_JCGM100_TABLE_G2_9545 },
  tableG2Inf: 2.0,

  guardBandMultiplier: 1.0,
  falseAcceptRiskPct: 2.28,
  expiryCapGrade: 'B',
  dualStickCapGrade: 'B',

  microDisplacementSpanThresholdM: 0.1,
  microDisplacementGradeAUmm: 2.0,
  microDisplacementGradeBUmm: 6.0,
  microDisplacementGuardBandLimitMm: 2.0,

  validFramePctGradeA: 98.0,
  validFramePctGradeB: 90.0,

  planarUncalibratedRadialHalfWidthFraction: 0.0015,
  defaultScaleUncertaintyFraction: 0.0005,
  defaultTempUncertaintyHalfWidthC: 2.0,
  referenceMetrologyTempC: 20.0,
  subPixelAutoSigmaPx: 0.15,
  subPixelManualSigmaPx: 0.35,
  fallbackPxPerMeter: 400,

  thermalExpansionCoeffs: { ...DEFAULT_THERMAL_EXPANSION_COEFFS },

  gates2D: {
    gradeAExpandedPct: 1.0,
    gradeBExpandedPct: 3.0,
    gradeANrmsePct: 0.5,
    gradeBNrmsePct: 1.5,
    guardBandSpatialLimitPct: 1.0,
  },
  gates3D: {
    gradeAExpandedPct: 1.0,
    gradeBExpandedPct: 3.0,
    gradeANrmsePct: 0.5,
    gradeBNrmsePct: 1.5,
    gradeAReprojPx: 0.5,
    gradeBReprojPx: 1.5,
    gradeASkewMm: 2.5,
    gradeBSkewMm: 8.0,
    minConvergenceDeg: 2.0,
    optimalConvergenceDeg: 15.0,
    maxConditionNumber: 1e6,
    maxReprojRejectionPx: 50.0,
    guardBandSpatialLimitPct: 1.0,
    guardBandSkewLimitMm: 2.5,
  },
  gates6DOF: {
    gradeATransExpandedPct: 1.0,
    gradeBTransExpandedPct: 3.0,
    gradeAAttSigmaDeg: 0.5,
    gradeBAttSigmaDeg: 1.5,
    gradeAReprojPx: 0.5,
    gradeBReprojPx: 1.5,
    guardBandTransLimitPct: 1.0,
    guardBandRotLimitDeg: 1.5,
    minVisibleStoreMarkers: 4,
    defaultClearanceSafeLimitM: 0.05,
    surveyTransHalfWidthM: 0.0005,
    surveyRotHalfWidthDeg: 0.05,
  },

  gradeTierLabels: {
    A: 'PRECISION ANALYTICAL (NABL-141 VERIFIED)',
    B: 'ENGINEERING GRADE',
    C: 'DIAGNOSTIC / RE-CALIBRATE',
  },
  softwareClassification:
    'Offline Post-Flight / Ground Optical Trajectory Analysis Tool (Non-Flight-Critical Ground Support Software)',
});

export const STRICT_AEROSPACE_OPTICAL_PROFILE: MetrologyStandardsProfile = Object.freeze({
  profileId: 'STRICT_AEROSPACE_OPTICAL',
  version: '2026.1-AERO-STRICT',
  displayName: 'Strict Aerospace Optical (CEMILAC / ISRO)',
  standardReference: 'NABL-141 Issue 04 / JCGM 100 (GUM) / IS/ISO/IEC 17025:2017 Cl. 7.8.6 / ISO 1151-1',

  tableG2Knots: { ...EXACT_JCGM100_TABLE_G2_9545 },
  tableG2Inf: 2.0,

  guardBandMultiplier: 1.0,
  falseAcceptRiskPct: 2.28,
  expiryCapGrade: 'B',
  dualStickCapGrade: 'B',

  microDisplacementSpanThresholdM: 0.1,
  microDisplacementGradeAUmm: 1.0,
  microDisplacementGradeBUmm: 3.0,
  microDisplacementGuardBandLimitMm: 1.0,

  validFramePctGradeA: 99.0,
  validFramePctGradeB: 95.0,

  planarUncalibratedRadialHalfWidthFraction: 0.0015,
  defaultScaleUncertaintyFraction: 0.00025,
  defaultTempUncertaintyHalfWidthC: 1.5,
  referenceMetrologyTempC: 20.0,
  subPixelAutoSigmaPx: 0.12,
  subPixelManualSigmaPx: 0.3,
  fallbackPxPerMeter: 400,

  thermalExpansionCoeffs: { ...DEFAULT_THERMAL_EXPANSION_COEFFS },

  gates2D: {
    gradeAExpandedPct: 0.5,
    gradeBExpandedPct: 1.5,
    gradeANrmsePct: 0.25,
    gradeBNrmsePct: 0.75,
    guardBandSpatialLimitPct: 0.5,
  },
  gates3D: {
    gradeAExpandedPct: 0.5,
    gradeBExpandedPct: 1.5,
    gradeANrmsePct: 0.25,
    gradeBNrmsePct: 0.75,
    gradeAReprojPx: 0.3,
    gradeBReprojPx: 1.0,
    gradeASkewMm: 1.5,
    gradeBSkewMm: 4.0,
    minConvergenceDeg: 2.0,
    optimalConvergenceDeg: 20.0,
    maxConditionNumber: 1e5,
    maxReprojRejectionPx: 8.0,
    guardBandSpatialLimitPct: 0.5,
    guardBandSkewLimitMm: 1.5,
  },
  gates6DOF: {
    gradeATransExpandedPct: 0.5,
    gradeBTransExpandedPct: 1.5,
    gradeAAttSigmaDeg: 0.25,
    gradeBAttSigmaDeg: 0.75,
    gradeAReprojPx: 0.3,
    gradeBReprojPx: 1.0,
    guardBandTransLimitPct: 0.5,
    guardBandRotLimitDeg: 0.75,
    minVisibleStoreMarkers: 4,
    defaultClearanceSafeLimitM: 0.05,
    surveyTransHalfWidthM: 0.0003,
    surveyRotHalfWidthDeg: 0.03,
  },

  gradeTierLabels: {
    A: 'PRECISION ANALYTICAL (NABL-141 VERIFIED)',
    B: 'ENGINEERING GRADE',
    C: 'DIAGNOSTIC / RE-CALIBRATE',
  },
  softwareClassification:
    'Offline Post-Flight / Ground Optical Trajectory Analysis Tool (Non-Flight-Critical Ground Support Software)',
});

export const METROLOGY_PROFILE_REGISTRY: Readonly<
  Record<Exclude<MetrologyProfilePresetId, 'CUSTOM'>, MetrologyStandardsProfile>
> = Object.freeze({
  NABL141_DEFAULT: NABL141_DEFAULT_PROFILE,
  STRICT_AEROSPACE_OPTICAL: STRICT_AEROSPACE_OPTICAL_PROFILE,
});

export function cloneMetrologyProfile(profile: MetrologyStandardsProfile): MetrologyStandardsProfile {
  return {
    ...profile,
    tableG2Knots: { ...profile.tableG2Knots },
    thermalExpansionCoeffs: { ...profile.thermalExpansionCoeffs },
    gates2D: { ...profile.gates2D },
    gates3D: { ...profile.gates3D },
    gates6DOF: { ...profile.gates6DOF },
    gradeTierLabels: { ...profile.gradeTierLabels },
  };
}

/**
 * Resolves any preset ID or partial custom override into a complete, strictly validated
 * `MetrologyStandardsProfile` instance.
 */
export function resolveMetrologyStandardsProfile(
  input?: MetrologyProfilePresetId | Partial<MetrologyStandardsProfile> | null
): MetrologyStandardsProfile {
  if (!input) {
    return cloneMetrologyProfile(NABL141_DEFAULT_PROFILE);
  }
  if (typeof input === 'string') {
    if (input === 'STRICT_AEROSPACE_OPTICAL') {
      return cloneMetrologyProfile(STRICT_AEROSPACE_OPTICAL_PROFILE);
    }
    return cloneMetrologyProfile(NABL141_DEFAULT_PROFILE);
  }

  const basePreset =
    input.profileId === 'STRICT_AEROSPACE_OPTICAL'
      ? STRICT_AEROSPACE_OPTICAL_PROFILE
      : NABL141_DEFAULT_PROFILE;
  const base = cloneMetrologyProfile(basePreset);

  const posNum = (v: unknown, fallback: number, min = 0): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= min ? v : fallback;

  return {
    ...base,
    profileId:
      input.profileId === 'STRICT_AEROSPACE_OPTICAL' ||
      input.profileId === 'CUSTOM' ||
      input.profileId === 'NABL141_DEFAULT'
        ? input.profileId
        : base.profileId,
    version: typeof input.version === 'string' && input.version.trim() ? input.version.trim() : base.version,
    displayName:
      typeof input.displayName === 'string' && input.displayName.trim()
        ? input.displayName.trim()
        : base.displayName,
    standardReference:
      typeof input.standardReference === 'string' && input.standardReference.trim()
        ? input.standardReference.trim()
        : base.standardReference,
    tableG2Knots:
      input.tableG2Knots && Object.keys(input.tableG2Knots).length > 0
        ? { ...base.tableG2Knots, ...input.tableG2Knots }
        : base.tableG2Knots,
    tableG2Inf: posNum(input.tableG2Inf, base.tableG2Inf, 1.0),
    guardBandMultiplier: posNum(input.guardBandMultiplier, base.guardBandMultiplier, 0),
    falseAcceptRiskPct: posNum(input.falseAcceptRiskPct, base.falseAcceptRiskPct, 0),
    expiryCapGrade:
      input.expiryCapGrade === 'A' || input.expiryCapGrade === 'B' || input.expiryCapGrade === 'C'
        ? input.expiryCapGrade
        : base.expiryCapGrade,
    dualStickCapGrade:
      input.dualStickCapGrade === 'A' || input.dualStickCapGrade === 'B' || input.dualStickCapGrade === 'C'
        ? input.dualStickCapGrade
        : base.dualStickCapGrade,
    microDisplacementSpanThresholdM: posNum(
      input.microDisplacementSpanThresholdM,
      base.microDisplacementSpanThresholdM,
      0.001
    ),
    microDisplacementGradeAUmm: posNum(input.microDisplacementGradeAUmm, base.microDisplacementGradeAUmm, 0.01),
    microDisplacementGradeBUmm: posNum(input.microDisplacementGradeBUmm, base.microDisplacementGradeBUmm, 0.01),
    microDisplacementGuardBandLimitMm: posNum(
      input.microDisplacementGuardBandLimitMm,
      base.microDisplacementGuardBandLimitMm,
      0.01
    ),
    validFramePctGradeA: posNum(input.validFramePctGradeA, base.validFramePctGradeA, 1),
    validFramePctGradeB: posNum(input.validFramePctGradeB, base.validFramePctGradeB, 1),
    planarUncalibratedRadialHalfWidthFraction: posNum(
      input.planarUncalibratedRadialHalfWidthFraction,
      base.planarUncalibratedRadialHalfWidthFraction,
      0
    ),
    defaultScaleUncertaintyFraction: posNum(
      input.defaultScaleUncertaintyFraction,
      base.defaultScaleUncertaintyFraction,
      0
    ),
    defaultTempUncertaintyHalfWidthC: posNum(
      input.defaultTempUncertaintyHalfWidthC,
      base.defaultTempUncertaintyHalfWidthC,
      0
    ),
    referenceMetrologyTempC:
      typeof input.referenceMetrologyTempC === 'number' && Number.isFinite(input.referenceMetrologyTempC)
        ? input.referenceMetrologyTempC
        : base.referenceMetrologyTempC,
    subPixelAutoSigmaPx: posNum(input.subPixelAutoSigmaPx, base.subPixelAutoSigmaPx, 0.005),
    subPixelManualSigmaPx: posNum(input.subPixelManualSigmaPx, base.subPixelManualSigmaPx, 0.005),
    fallbackPxPerMeter: posNum(input.fallbackPxPerMeter, base.fallbackPxPerMeter, 1),
    thermalExpansionCoeffs: input.thermalExpansionCoeffs
      ? { ...base.thermalExpansionCoeffs, ...input.thermalExpansionCoeffs }
      : base.thermalExpansionCoeffs,
    gates2D: input.gates2D ? { ...base.gates2D, ...input.gates2D } : base.gates2D,
    gates3D: input.gates3D ? { ...base.gates3D, ...input.gates3D } : base.gates3D,
    gates6DOF: input.gates6DOF ? { ...base.gates6DOF, ...input.gates6DOF } : base.gates6DOF,
    gradeTierLabels: input.gradeTierLabels
      ? { ...base.gradeTierLabels, ...input.gradeTierLabels }
      : base.gradeTierLabels,
    softwareClassification:
      typeof input.softwareClassification === 'string' && input.softwareClassification.trim()
        ? input.softwareClassification.trim()
        : base.softwareClassification,
  };
}

/**
 * Formats the formal IS/ISO/IEC 17025:2017 Clause 7.8.6.1 Guard-Band decision rule statement
 * directly from the active profile parameters.
 */
export function buildDecisionRule17025Statement(
  profile: MetrologyStandardsProfile = NABL141_DEFAULT_PROFILE
): string {
  const wLabel =
    Math.abs(profile.guardBandMultiplier - 1.0) < 1e-6
      ? 'U_95.45'
      : `${profile.guardBandMultiplier.toFixed(2)} * U_95.45`;
  return `Decision Rule (IS/ISO/IEC 17025:2017 Cl. 7.8.6 / ILAC-G8): Guarded Acceptance (guard band w = ${wLabel}; CONFORMING iff y + U <= T, INDETERMINATE / GUARD-BAND RISK iff y <= T < y + U, NON-CONFORMING iff y > T; false-accept risk <= ${profile.falseAcceptRiskPct.toFixed(2)}%).`;
}
