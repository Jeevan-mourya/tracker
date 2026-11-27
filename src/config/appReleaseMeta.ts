/**
 * @module appReleaseMeta
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard IS/ISO/IEC 17025:2017 Cl. 7.8.2.1 & 7.8.6; NABL-141 Issue 04; JCGM 100:2008; FIPS 180-4
 * @req REQ-MET-006, REQ-PRV-004, REQ-SEC-004
 * @determinism 100% Deterministic (Immutable Frozen Metadata Registry; Zero Math.random())
 * @units Dimensionless Metadata & Regulatory Disclosures
 */
import pkg from '../../package.json';
import {
  NABL141_DEFAULT_PROFILE,
  buildDecisionRule17025Statement,
} from './metrologyStandardsProfile';
import type { AnalysisErrorReport, TriangulationConfig } from '../types';

/**
 * Single source of truth for software release version, regulatory classification,
 * clean-room origin declaration, and IS/ISO/IEC 17025:2017 Clause 7.8.2.1 disclosures.
 */
export const APP_VERSION: string =
  typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '1.0.0';

export const SOFTWARE_NAME = 'Optical Trajectory Metrology Workstation';

export const SOFTWARE_CLASSIFICATION = NABL141_DEFAULT_PROFILE.softwareClassification;

export const CLEAN_ROOM_DECLARATION =
  'Indigenous Clean-Room TypeScript/Electron Implementation — Zero Legacy GPL Java/SwingJS Source Compiled or Distributed; Air-Gapped Local Execution Only (Zero Outbound Network Calls)';

export const APPLICABLE_STANDARDS: readonly string[] = Object.freeze([
  'NABL-141 Issue 04 (Guidelines for Estimation and Expression of Uncertainty in Measurement)',
  'JCGM 100:2008 (GUM — Guide to the Expression of Uncertainty in Measurement)',
  'IS/ISO/IEC 17025:2017 (General Requirements for the Competence of Testing and Calibration Laboratories — Cl. 7.8.2 & 7.8.6)',
  'ISO 1151-1 (Flight Dynamics — Concepts, Quantities and Symbols)',
  'FIPS 180-4 (Secure Hash Standard — SHA-256)',
]);

export const ISO_17025_DISCLOSURES = Object.freeze({
  testItemScopeStatement:
    'Scope of Results (IS/ISO/IEC 17025:2017 Cl. 7.8.2.1): The measurement results, kinematic parameters, and uncertainty statements reported herein relate solely to the analyzed optical media files, calibration records, and canonical project state uniquely identified by their FIPS 180-4 SHA-256 digests in Appendix A.',
  nonPartialReproductionClause:
    'Reproduction Notice (IS/ISO/IEC 17025:2017 Cl. 7.8.2.1): This technical test report shall not be reproduced except in full, without the prior written approval of the issuing testing organization.',
  decisionRuleStatement: buildDecisionRule17025Statement(NABL141_DEFAULT_PROFILE),
});

export interface AppReleaseMeta {
  readonly version: string;
  readonly softwareName: string;
  readonly softwareClassification: string;
  readonly cleanRoomDeclaration: string;
  readonly applicableStandards: readonly string[];
  readonly iso17025Disclosures: typeof ISO_17025_DISCLOSURES;
}

export const APP_RELEASE_META: AppReleaseMeta = Object.freeze({
  version: APP_VERSION,
  softwareName: SOFTWARE_NAME,
  softwareClassification: SOFTWARE_CLASSIFICATION,
  cleanRoomDeclaration: CLEAN_ROOM_DECLARATION,
  applicableStandards: APPLICABLE_STANDARDS,
  iso17025Disclosures: ISO_17025_DISCLOSURES,
});

/**
 * Synthesizes the explicit IS/ISO/IEC 17025:2017 Cl. 7.8.2.1 Method Deviations / Exclusions
 * disclosure line from active metrology caveats (lens distortion uncalibrated notice,
 * Orthogonal Dual-Stick Grade-B cap without empirical 11-parameter DLT, expired CSIR-NPL/NABL
 * certificate cap, or micro-displacement span exclusion).
 */
export function formatIso17025MethodDeviations(
  errorReport: Pick<
    AnalysisErrorReport,
    | 'lensDistortionNotice'
    | 'certificateExpired'
    | 'certificateExpiryNotice'
    | 'gradeGateReasons'
    | 'isMicroDisplacementRegime'
    | 'isDltCalibrated'
  >,
  triangulation?: Pick<TriangulationConfig, 'method' | 'calibrated'> | null
): string {
  const deviations: string[] = [];

  if (errorReport.lensDistortionNotice && errorReport.lensDistortionNotice.trim().length > 0) {
    deviations.push(errorReport.lensDistortionNotice.trim());
  }

  const isDualStick =
    triangulation?.method === 'orthogonal-front-side' ||
    triangulation?.method === 'orthogonal-front-top';
  const gateReasons: string[] = Array.isArray(errorReport.gradeGateReasons)
    ? errorReport.gradeGateReasons
    : [];
  const hasDualStickGateReason = gateReasons.some((r: string) =>
    /orthogonal dual-stick/i.test(r)
  );
  if (isDualStick && (!triangulation?.calibrated || errorReport.isDltCalibrated === false || hasDualStickGateReason)) {
    const dualStickNotice =
      gateReasons.find((r: string) => /orthogonal dual-stick/i.test(r)) ||
      'Orthogonal Dual-Stick calibration without empirical 11-parameter DLT caps maximum grade at Grade B.';
    deviations.push(dualStickNotice.trim());
  }

  if (errorReport.certificateExpired) {
    deviations.push(
      errorReport.certificateExpiryNotice?.trim() ||
        'Calibration certificate expired prior to test execution — maximum metrology grade capped per active standards profile.'
    );
  }

  if (errorReport.isMicroDisplacementRegime) {
    deviations.push(
      'Micro-Displacement Regime (spatial span S < 0.10 m): relative span-normalized NRMSE% excluded; conformity evaluated strictly on absolute expanded uncertainty U_95.45.'
    );
  }

  if (deviations.length === 0) {
    return 'None — Nominal Standard Method';
  }
  return deviations.join(' | ');
}
