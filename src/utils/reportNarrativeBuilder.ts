/**
 * @module reportNarrativeBuilder
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard IS/ISO/IEC 17025:2017 Cl. 7.8.2.1 & 7.8.6; NABL-141 Issue 04; ISO 1151-1; FIPS 180-4
 * @req REQ-MET-006, REQ-PRV-003
 * @determinism 100% Deterministic (Bounded Sampling Loops; Modular Angle Unwrap; Live Audit Chain Status)
 * @units Length: m/mm | Time: s | Velocity: m/s | Accel: m/s^2 | Angle: deg | Energy: J
 */
import {
  AnalysisErrorReport,
  AnalysisMode,
  AmbientRangeEnvironment,
  AuditTrailEntry,
  AuditTrailVerificationResult,
  Calibration,
  ClipSettings,
  CoordinateAxes,
  GraphConfig,
  MetrologicalTraceabilityRecord,
  MetrologyBudgetSource,
  PointStep,
  ProvenanceHashRecord,
  ReferenceSensorCsvDataset,
  TestProfileId,
  Track,
  TriangulationConfig,
} from '../types';
import type { UnifiedFrameMetadata } from '../video/unifiedFrameSource';
import {
  NABL141_DEFAULT_PROFILE,
  MetrologyStandardsProfile,
} from '../config/metrologyStandardsProfile';
import {
  DECISION_RULE_17025_STATEMENT,
  SOFTWARE_CLASSIFICATION_STATEMENT,
  buildMetrologyAuditBudget,
  formatMetrologyGradeDisplay,
  formatNuEff,
} from './metrologyErrorEngine';
import {
  ISO_17025_DISCLOSURES,
  formatIso17025MethodDeviations,
} from '../config/appReleaseMeta';
import {
  computeAmbientPhysics,
  evaluateCertificateExpiry,
  resolveSoundSpeedMps,
} from './metrologicalTraceability';
import { formatShortDigest } from './provenanceHash';
import { verifyAuditTrailIntegrity } from './auditTrail';
import {
  DEFAULT_GRAPH_CONFIG,
  deriveSixChannelSeries,
  formatSignMatrixSummary,
  resolveReleaseBoundaryMode,
} from './sixChannelGraphing';
import { computeStereoTimeWindow, normalizeStereoSyncConfig, resolveEffectiveClipCam2 } from './stereoSync';
import { buildTelemetrySnapshot, TelemetryRunSnapshot } from './telemetrySnapshot';
import { computeTrackSummary, ReportKinematicsSummary } from './generatePdfReport';

export type ReportSnapshotKind =
  | 'video-keyframe'
  | 'stereo-pair'
  | 'trajectory-graph'
  | 'spatial-3d'
  | 'fiducial-zoom'
  | 'external-reference';

export type ReportSnapshotLayout = 'full-1up' | 'pair-2up' | 'grid-2x2';

export type TelemetryTableMode = 'summary-25' | 'every-n' | 'complete';

export interface ReportSnapshotItem {
  id: string;
  dataUrl: string;
  mimeType: 'image/png' | 'image/jpeg';
  width?: number;
  height?: number;
  kind: ReportSnapshotKind;
  title: string;
  caption: string;
  frameIndex?: number;
  timestampSec?: number;
  included: boolean;
  layout: ReportSnapshotLayout;
}

export interface DefenseReportSectionToggles {
  section1ExecutiveSummary: boolean;
  section2TestConfiguration: boolean;
  section3CalibrationErrorBudget: boolean;
  section4KinematicAnalysis: boolean;
  section5VisualSnapshots: boolean;
  section6TelemetryTable: boolean;
  section7SignOffBlock: boolean;
}

export type ReportCustomSectionPlacement =
  | 'after-exec'
  | 'after-config'
  | 'after-calibration'
  | 'after-kinematics'
  | 'before-signoff';

export interface ReportCustomSection {
  id: string;
  title: string;
  body: string;
  placement: ReportCustomSectionPlacement;
}

export interface ReportSignOffRole {
  id: string;
  role: string;
  name: string;
  date?: string;
}

export interface ReportRevisionEntry {
  id: string;
  revision: string;
  date: string;
  author: string;
  description: string;
}

export interface ReportTestArticleInfo {
  storeDesignation?: string;
  releaseHeightM?: string;
  carrierPlatform?: string;
  ejectorSystem?: string;
  ambientConditions?: string;
  targetSpec?: string;
}

export type ReportGraphPresetId =
  | 'net-displacement-time'
  | 'distance-vs-displacement'
  | 'drop-depth-time'
  | 'position-xyz-time'
  | 'speed-time'
  | 'velocity-components-time'
  | 'accel-gforce-time'
  | 'accel-components-time'
  | 'gload-components-time'
  | 'speed-vs-drop'
  | 'trajectory-yx'
  | 'mach-flightpath-time'
  | 'energy-mach-time'
  | 'path-slant-time'
  | 'sensor-overlay-time'
  | 'sensor-residual-time'
  | 'attitude-rpy-time'
  | 'angular-rates-time'
  | 'angular-accel-time'
  | 'reproj-uncertainty-time'
  | 'clearance-time';

export type CustomReportAxisChannel =
  | 't'
  | 'dx'
  | 'dy'
  | 'dz'
  | 'x'
  | 'y'
  | 'z'
  | 'dropDepth'
  | 'horizontalDrift'
  | 'displacementMag'
  | 'pathLength'
  | 'vx'
  | 'vy'
  | 'vz'
  | 'speed'
  | 'ax'
  | 'ay'
  | 'az'
  | 'accelMag'
  | 'gx'
  | 'gy'
  | 'gz'
  | 'gForce'
  | 'flightPathAngleDeg'
  | 'headingAngleDeg'
  | 'mach'
  | 'kineticEnergy'
  | 'potentialEnergy'
  | 'totalEnergy'
  | 'sensorResidual'
  | 'roll'
  | 'pitch'
  | 'yaw'
  | 'reprojectionRMSE'
  | 'clearanceM';

export interface CustomReportGraphSpec {
  id: string;
  /** Independent (horizontal) axis channel — defaults to elapsed time 't', or any kinematic channel */
  xChannel: CustomReportAxisChannel;
  /** One or more dependent (vertical) channels plotted together (e.g. ['dx'] for ΔX vs t alone, or ['dx', 'dz']) */
  yChannels: CustomReportAxisChannel[];
  /** Optional custom title; auto-generated from selected axes & active coordinate convention when blank */
  title?: string;
  /** Optional faint raw unfiltered overlay (applies when plotting single Y channel vs time) */
  showRawOverlay?: boolean;
  /** Optional vacuum free-fall reference (½gt² on dropDepth vs t; √(2gh) on speed vs dropDepth/pathLength) */
  showTheoreticalRef?: boolean;
  /** Whether this custom graph is checked for auto-inclusion on PDF export */
  enabled?: boolean;
  /** Optional layout override */
  layout?: ReportSnapshotLayout;
}

/**
 * Returns the default checked report graph presets for a given Test Profile.
 * Automatically appends Optical-vs-Sensor overlay & residual plots when a Reference Sensor CSV is active.
 */
export function getDefaultReportGraphsForProfile(
  profile: TestProfileId,
  analysisMode: AnalysisMode,
  hasReferenceSensor: boolean = false
): ReportGraphPresetId[] {
  const base: ReportGraphPresetId[] =
    profile === 'drop_test'
      ? [
          'net-displacement-time',
          'distance-vs-displacement',
          'drop-depth-time',
          'speed-time',
          'velocity-components-time',
          'accel-gforce-time',
          'accel-components-time',
          'gload-components-time',
          'speed-vs-drop',
          'trajectory-yx',
        ]
      : profile === 'ballistic'
        ? [
            'trajectory-yx',
            'net-displacement-time',
            'distance-vs-displacement',
            'speed-time',
            'velocity-components-time',
            'accel-gforce-time',
            'accel-components-time',
            'gload-components-time',
            'mach-flightpath-time',
            'energy-mach-time',
          ]
        : [
            'net-displacement-time',
            'distance-vs-displacement',
            'drop-depth-time',
            'speed-time',
            'velocity-components-time',
            'accel-gforce-time',
            'accel-components-time',
            'gload-components-time',
            'trajectory-yx',
            ...(analysisMode === '6DOF'
              ? ([
                  'attitude-rpy-time',
                  'angular-rates-time',
                  'angular-accel-time',
                  'clearance-time',
                ] as ReportGraphPresetId[])
              : []),
          ];

  if (hasReferenceSensor) {
    if (!base.includes('sensor-overlay-time')) base.push('sensor-overlay-time');
    if (!base.includes('sensor-residual-time')) base.push('sensor-residual-time');
  }
  return base;
}

export type Spatial3DViewPreset =
  | 'isometric'
  | 'oblique-rear'
  | 'oblique-front-left'
  | 'high-oblique'
  | 'front-xy'
  | 'side-zy'
  | 'top-xz';

export interface DefenseReportConfig {
  documentTitle: string;
  /** Optional custom subtitle under document title */
  documentSubtitle?: string;
  testId: string;
  /** Optional Program / Project / Contract Reference Number */
  programOrContract?: string;
  classification: string;
  /** Optional Distribution Statement / Handling Caveat displayed on Cover / Page 1 */
  distributionStatement?: string;
  revision: string;
  author: string;
  facility: string;
  reviewerName: string;
  testDate: string;
  /** Optional organization or custom running footer label (defaults to blank -> Test ID | Generated) */
  footerLabel?: string;
  /** Optional memory-only PNG/JPG Data URL for organization crest / emblem (never saved to localStorage) */
  organizationLogoDataUrl?: string;
  /** Optional custom override for Section 1.0 Executive Summary prose (leave blank for automated narrative) */
  executiveSummaryOverride?: string;
  /** Official Test Objective / Purpose & Scope statement (Section 1.1) */
  testObjective?: string;
  /** Range Engineer / Analyst Observations (Section 1.x) */
  analystNotes: string;
  /** Official Conclusions & Engineering Recommendations (before Sign-Off) */
  conclusionsAndRecommendations?: string;
  /** Governing References & Standards (one per line, e.g., NABL-141 Issue 04, JCGM 100, IS/ISO/IEC 17025:2017) */
  referencesAndStandards?: string;
  /** Optional formal document revision history rows */
  revisionHistory?: ReportRevisionEntry[];
  /** Defense drop-test / store separation article & release parameters (Table 2.2) */
  testArticle?: ReportTestArticleInfo;
  /** User-authored custom narrative sections for arbitrary official document structures */
  customSections?: ReportCustomSection[];
  /** Optional custom signatory rows for Section 7.0 Sign-Off Block */
  signOffRoles?: ReportSignOffRole[];
  /** Include dedicated Table 4.2 Defense Drop-Test & Ballistic Performance Metrics (default true) */
  includeDropTestSummary?: boolean;
  /** Include complementary Table 6.2 Full Velocity, Acceleration, G-Force, Mach & KE Tabulation */
  includeExtendedVelocityTable?: boolean;
  /** Include complementary Table 6.3 6-DOF Angular Rates, Angular Accel, RMSE & Min Clearance Tabulation */
  includeSixDofExtendedTable?: boolean;
  /** Include Multi-Track Comparison Summary Table when multiple tracks exist (default true) */
  includeMultiTrackComparison?: boolean;
  /** Option 1 default: false (Compact formal title block on Page 1); true enables full-page cover */
  includeDedicatedCoverPage: boolean;
  sections: DefenseReportSectionToggles;
  /** Option 1 default: 'summary-25' (25 evenly sampled rows + guaranteed peak/min-clearance/worst-error extrema) */
  tableMode: TelemetryTableMode;
  tableSampleStride: number;
  defaultSnapshotLayout: ReportSnapshotLayout;
}

export interface ReportMediaSummary {
  fileNameCam1?: string;
  fileNameCam2?: string;
  containerCam1?: string;
  containerCam2?: string;
  widthCam1?: number;
  heightCam1?: number;
  widthCam2?: number;
  heightCam2?: number;
  bitDepthCam1?: number;
  bitDepthCam2?: number;
  irigOriginIso?: string;
  irigResidualSec?: number;
  diskBacked?: boolean;
}

export interface MilestoneFrameTarget {
  frame: number;
  label: string;
  reason: string;
  timestampSec: number;
}

export interface SelectedTelemetryRow {
  step: PointStep;
  stepIndex: number;
  markers: string[]; // e.g., ['START'], ['PEAK'], ['MAX ERR'], ['MIN CLR'], ['END']
  errorPct: number | null;
  accuracyPct: number | null;
}

export interface ReportNarrativePackage {
  analysisMode: AnalysisMode;
  analysisModeLabel: string;
  gravityAxis: 'Y' | 'Z';
  gravityAxisLabel: string;
  decisionRuleStatement: string;
  softwareClassification: string;
  testItemScopeStatement: string;
  nonPartialReproductionClause: string;
  methodDeviationsStatement: string;
  summary: ReportKinematicsSummary | null;
  errorReport: AnalysisErrorReport;
  budgetBreakdown: MetrologyBudgetSource[];
  dominantErrorSource: MetrologyBudgetSource | null;
  outlierFrames: number[];
  peakVelocityFrame: number | null;
  peakVelocityTimeSec: number | null;
  peakAccelFrame: number | null;
  peakAccelTimeSec: number | null;
  peakPitchDeg: number | null;
  peakPitchFrame: number | null;
  minClearanceMeters: number | null;
  minClearanceFrame: number | null;
  minClearanceLabel: string | null;
  // Value-driven Section prose
  section1Paragraphs: string[];
  section1VerdictBanner: string;
  section2Paragraph: string;
  section2ConfigRows: string[][];
  section2TestArticleRows: string[][] | null;
  section3CalibrationParagraph: string;
  section3ErrorBudgetParagraph: string;
  section3BudgetRows: string[][];
  section3RotationalBudgetRows: string[][] | null;
  section4KinematicsParagraph: string;
  section4SummaryRows: string[][];
  /** Official Engineering Test Data Sheet: Test Conditions & Metrological Traceability Box */
  section4TestConditionsRows: [string, string][];
  /** Official Engineering Test Data Sheet: 10-column Consolidated Parameter Summary */
  section4OfficialParameterRows: string[][];
  /** Optional Reference Sensor vs Optical Telemetry Agreement summary rows */
  section4SensorAgreementRows: [string, string][] | null;
  section4DropTestRows: string[][];
  section4SixDofParagraph: string | null;
  section4SixDofRows: string[][] | null;
  section4ClearanceEnvelopeRows: string[][] | null;
  section4MultiTrackRows: string[][] | null;
  section4PlotInterpretation: string;
  /** Canonical Single-Source-of-Truth snapshot used across UI, CSV, and PDF */
  telemetrySnapshot: TelemetryRunSnapshot | null;
  /** Local Cramer (1993) speed of sound (m/s) used for all Mach calculations */
  soundSpeedMps: number;
  /** Active versioned metrology standards profile identifier */
  activeProfileId: string;
  /** Structured CSIR-NPL traceability, SHA-256 provenance digests & IST audit trail appendix */
  provenanceAppendix?: {
    profileLabel: string;
    traceabilityRows: string[][];
    provenanceRows: string[][];
    auditVerification: AuditTrailVerificationResult;
    auditRows: string[][];
    certificateExpired: boolean;
    certificateExpiryNotice: string | null;
  };
}

/**
 * Resolves the actual physical gravity / vertical drop axis from the active camera rig geometry:
 *   - 2D Planar & 3D Stereo `orthogonal-front-side`: strictly 'Y' (shared vertical axis between Cam 1 & Cam 2,
 *     even when global NED_Z_DOWN sign convention is selected).
 *   - 3D Stereo `orthogonal-front-top`, Leica/NED-calibrated DLT, and Monocular 6-DOF:
 *     'Z' under NED_Z_DOWN, 'Y' under Cartesian Y-up (ENU_Z_UP).
 */
export function resolvePhysicalGravityAxis(params: {
  analysisMode: AnalysisMode;
  triangulation?: TriangulationConfig;
  coordConvention?: GraphConfig['coordConvention'];
}): { axis: 'Y' | 'Z'; label: string } {
  const { analysisMode, triangulation, coordConvention } = params;
  if (analysisMode === '2D') {
    return { axis: 'Y', label: 'Y (2D Planar Vertical)' };
  }
  if (analysisMode === '3D' && triangulation?.method === 'orthogonal-front-side') {
    return { axis: 'Y', label: 'Y (Orthogonal Front-Side Shared Vertical)' };
  }
  if (coordConvention === 'NED_Z_DOWN') {
    return { axis: 'Z', label: 'Z (NED +Z Down Vertical)' };
  }
  return { axis: 'Y', label: 'Y (Cartesian Y-Up Vertical)' };
}

export const DEFAULT_DEFENSE_REPORT_SECTIONS: DefenseReportSectionToggles = {
  section1ExecutiveSummary: true,
  section2TestConfiguration: true,
  section3CalibrationErrorBudget: true,
  section4KinematicAnalysis: true,
  section5VisualSnapshots: true,
  section6TelemetryTable: true,
  section7SignOffBlock: true,
};

export function createDefaultDefenseReportConfig(
  experimentTitle: string
): DefenseReportConfig {
  const today = new Date().toISOString().slice(0, 10);
  return {
    documentTitle: experimentTitle
      ? `${experimentTitle} - Optical Trajectory Analysis Report`
      : 'Optical Trajectory & Metrology Technical Report',
    documentSubtitle: '',
    testId: `TRK-${today.replace(/-/g, '')}-01`,
    programOrContract: '',
    classification: 'UNCLASSIFIED // TECHNICAL REPORT',
    distributionStatement: '',
    revision: 'Rev 1.0',
    author: 'Optical Metrology Analyst',
    facility: 'Optical Test Range Facility',
    reviewerName: 'Metrology / QA Reviewer',
    testDate: today,
    footerLabel: '',
    organizationLogoDataUrl: '',
    executiveSummaryOverride: '',
    testObjective: '',
    analystNotes: '',
    conclusionsAndRecommendations: '',
    referencesAndStandards: '',
    revisionHistory: [],
    testArticle: {
      storeDesignation: '',
      releaseHeightM: '',
      carrierPlatform: '',
      ejectorSystem: '',
      ambientConditions: '',
      targetSpec: '',
    },
    customSections: [],
    signOffRoles: [],
    includeDropTestSummary: true,
    includeExtendedVelocityTable: true,
    includeSixDofExtendedTable: true,
    includeMultiTrackComparison: true,
    includeDedicatedCoverPage: false, // Confirmed Option 1 default
    sections: { ...DEFAULT_DEFENSE_REPORT_SECTIONS },
    tableMode: 'summary-25', // Confirmed Option 1 default
    tableSampleStride: 5,
    defaultSnapshotLayout: 'pair-2up',
  };
}

export function getSnapshotKindLabel(kind: ReportSnapshotKind): string {
  switch (kind) {
    case 'video-keyframe':
      return 'Video Keyframe';
    case 'stereo-pair':
      return '3D Stereo Pair';
    case 'trajectory-graph':
      return 'Trajectory Graph';
    case 'spatial-3d':
      return '3D Spatial Plot';
    case 'fiducial-zoom':
      return 'Sub-Pixel Fiducial Zoom';
    case 'external-reference':
      return 'Range / CAD Reference';
  }
}

/**
 * Returns canonical physical timestamp for a step (preferring eventTimeSec for fused multi-rate stereo).
 */
export function resolveStepEventTimeSec(s: PointStep): number {
  return s.eventTimeSec !== undefined && Number.isFinite(s.eventTimeSec) ? s.eventTimeSec : s.time;
}

/**
 * Returns true if the step represents a valid, non-rejected, non-occluded spatial measurement.
 */
export function isValidKinematicsStep(s: PointStep): boolean {
  if (!s) return false;
  if (s.rejected === true || s.valid === false) return false;
  if (s.tracking?.status === 'occluded' || s.tracking?.status === 'failed') return false;
  return Number.isFinite(s.x) && Number.isFinite(s.y);
}

/**
 * Canonical virtual critical point clearance extractor (handles clearanceM, legacy clearanceMeters, or Euclidean norm).
 */
export function resolveVirtualPointClearanceM(vp: {
  x: number;
  y: number;
  z: number;
  clearanceM?: number;
  clearanceMeters?: number;
}): number | null {
  if (typeof vp.clearanceM === 'number' && Number.isFinite(vp.clearanceM)) {
    return vp.clearanceM;
  }
  if (typeof vp.clearanceMeters === 'number' && Number.isFinite(vp.clearanceMeters)) {
    return vp.clearanceMeters;
  }
  const norm = Math.hypot(vp.x, vp.y, vp.z);
  return Number.isFinite(norm) ? norm : null;
}

/**
 * Helper: extracts 6-DOF clearance distance (minimum virtual critical point distance).
 */
function findMinClearanceStep(steps: PointStep[]): {
  stepIndex: number;
  frame: number;
  value: number;
  label: string;
} | null {
  let best: { stepIndex: number; frame: number; value: number; label: string } | null = null;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (!isValidKinematicsStep(s)) continue;
    if (s.virtualPoints && Object.keys(s.virtualPoints).length > 0) {
      for (const [vpKey, vp] of Object.entries(s.virtualPoints)) {
        const dist = resolveVirtualPointClearanceM(vp as { x: number; y: number; z: number; clearanceM?: number; clearanceMeters?: number });
        if (dist !== null && (!best || dist < best.value)) {
          best = { stepIndex: i, frame: s.frame, value: dist, label: vp.name || vpKey };
        }
      }
    }
  }
  return best;
}

/**
 * Computes unwrapped 6-DOF angular rates (deg/s) and angular accelerations (deg/s^2).
 * Prefers solver-computed step.omegaRoll/Pitch/Yaw & step.alphaRoll/Pitch/Yaw when populated,
 * falling back cleanly to unwrapped central finite-difference derivatives over eventTimeSec.
 */
export function computeSixDofAngularRates(steps: PointStep[]): {
  rollRates: number[];
  pitchRates: number[];
  yawRates: number[];
  rollAccels: number[];
  pitchAccels: number[];
  yawAccels: number[];
  maxRollRate: number;
  maxPitchRate: number;
  maxYawRate: number;
  maxRollAccel: number;
  maxPitchAccel: number;
  maxYawAccel: number;
} {
  const valid = steps.filter(isValidKinematicsStep);
  if (valid.length < 2) {
    return {
      rollRates: [],
      pitchRates: [],
      yawRates: [],
      rollAccels: [],
      pitchAccels: [],
      yawAccels: [],
      maxRollRate: 0,
      maxPitchRate: 0,
      maxYawRate: 0,
      maxRollAccel: 0,
      maxPitchAccel: 0,
      maxYawAccel: 0,
    };
  }

  const unwrap = (vals: number[]): number[] => {
    const first = Number.isFinite(vals[0]) ? vals[0] : 0;
    const out: number[] = [first];
    for (let i = 1; i < vals.length; i++) {
      const cur = Number.isFinite(vals[i]) ? vals[i] : out[i - 1];
      const prev = Number.isFinite(vals[i - 1]) ? vals[i - 1] : out[i - 1];
      const rawDiff = cur - prev;
      // O(1) bounded modular wrap onto (-180, 180] — immune to infinite loops on non-finite inputs
      const diff = Number.isFinite(rawDiff)
        ? ((((rawDiff + 180) % 360) + 360) % 360) - 180
        : 0;
      out.push(out[i - 1] + (diff === -180 && rawDiff > 0 ? 180 : diff));
    }
    return out;
  };

  const times = valid.map(resolveStepEventTimeSec);
  const rolls = unwrap(valid.map((s) => s.rollDeg ?? s.roll ?? 0));
  const pitches = unwrap(valid.map((s) => s.pitch ?? s.elevationDeg ?? 0));
  const yaws = unwrap(valid.map((s) => s.yaw ?? s.azimuthDeg ?? 0));

  const diffSeries = (arr: number[]): number[] => {
    const out: number[] = [];
    for (let i = 0; i < arr.length; i++) {
      let rate = 0;
      if (i === 0) {
        const dt = times[1] - times[0];
        rate = dt > 1e-9 ? (arr[1] - arr[0]) / dt : 0;
      } else if (i === arr.length - 1) {
        const dt = times[i] - times[i - 1];
        rate = dt > 1e-9 ? (arr[i] - arr[i - 1]) / dt : 0;
      } else {
        const dt = times[i + 1] - times[i - 1];
        rate = dt > 1e-9 ? (arr[i + 1] - arr[i - 1]) / dt : 0;
      }
      out.push(Number.isFinite(rate) ? rate : 0);
    }
    return out;
  };

  const hasSolverOmega = valid.some(
    (s) =>
      (typeof s.omegaRoll === 'number' && Number.isFinite(s.omegaRoll)) ||
      (typeof s.omegaPitch === 'number' && Number.isFinite(s.omegaPitch)) ||
      (typeof s.omegaYaw === 'number' && Number.isFinite(s.omegaYaw))
  );
  const fdRollRates = diffSeries(rolls);
  const fdPitchRates = diffSeries(pitches);
  const fdYawRates = diffSeries(yaws);

  const rollRates = hasSolverOmega
    ? valid.map((s, i) => (typeof s.omegaRoll === 'number' && Number.isFinite(s.omegaRoll) ? s.omegaRoll : fdRollRates[i]))
    : fdRollRates;
  const pitchRates = hasSolverOmega
    ? valid.map((s, i) => (typeof s.omegaPitch === 'number' && Number.isFinite(s.omegaPitch) ? s.omegaPitch : fdPitchRates[i]))
    : fdPitchRates;
  const yawRates = hasSolverOmega
    ? valid.map((s, i) => (typeof s.omegaYaw === 'number' && Number.isFinite(s.omegaYaw) ? s.omegaYaw : fdYawRates[i]))
    : fdYawRates;

  const hasSolverAlpha = valid.some(
    (s) =>
      (typeof s.alphaRoll === 'number' && Number.isFinite(s.alphaRoll)) ||
      (typeof s.alphaPitch === 'number' && Number.isFinite(s.alphaPitch)) ||
      (typeof s.alphaYaw === 'number' && Number.isFinite(s.alphaYaw))
  );
  const fdRollAccels = diffSeries(rollRates);
  const fdPitchAccels = diffSeries(pitchRates);
  const fdYawAccels = diffSeries(yawRates);

  const rollAccels = hasSolverAlpha
    ? valid.map((s, i) => (typeof s.alphaRoll === 'number' && Number.isFinite(s.alphaRoll) ? s.alphaRoll : fdRollAccels[i]))
    : fdRollAccels;
  const pitchAccels = hasSolverAlpha
    ? valid.map((s, i) => (typeof s.alphaPitch === 'number' && Number.isFinite(s.alphaPitch) ? s.alphaPitch : fdPitchAccels[i]))
    : fdPitchAccels;
  const yawAccels = hasSolverAlpha
    ? valid.map((s, i) => (typeof s.alphaYaw === 'number' && Number.isFinite(s.alphaYaw) ? s.alphaYaw : fdYawAccels[i]))
    : fdYawAccels;

  return {
    rollRates,
    pitchRates,
    yawRates,
    rollAccels,
    pitchAccels,
    yawAccels,
    maxRollRate: rollRates.length > 0 ? Math.max(...rollRates.map(Math.abs)) : 0,
    maxPitchRate: pitchRates.length > 0 ? Math.max(...pitchRates.map(Math.abs)) : 0,
    maxYawRate: yawRates.length > 0 ? Math.max(...yawRates.map(Math.abs)) : 0,
    maxRollAccel: rollAccels.length > 0 ? Math.max(...rollAccels.map(Math.abs)) : 0,
    maxPitchAccel: pitchAccels.length > 0 ? Math.max(...pitchAccels.map(Math.abs)) : 0,
    maxYawAccel: yawAccels.length > 0 ? Math.max(...yawAccels.map(Math.abs)) : 0,
  };
}

/**
 * Safeguard #2: Selects 4 distinct physical milestone frames
 * (Start, Peak Velocity, Worst Error / Peak Pitch / Min Clearance, End of Clip).
 * Deduplicates colliding milestones by filling with evenly distributed interior midpoint frames.
 * Falls back cleanly to 1 frame when the loaded media is a single-frame image (totalFrames <= 1).
 */
export function selectPhysicalMilestoneFrames(params: {
  clip?: ClipSettings;
  steps: PointStep[];
  clipStartFrame?: number;
  clipEndFrame?: number;
  totalFrames?: number;
  fps?: number;
  errorReport?: AnalysisErrorReport | null;
  analysisMode?: AnalysisMode;
  targetCount?: number;
}): MilestoneFrameTarget[] {
  const {
    clip,
    steps,
    clipStartFrame,
    clipEndFrame,
    totalFrames,
    fps: fpsArg,
    errorReport,
    analysisMode = '2D',
    targetCount = 4,
  } = params;
  const startF = Math.max(0, Math.round(clipStartFrame ?? clip?.startFrame ?? 0));
  const totalF = Math.max(1, Math.round(totalFrames ?? clip?.totalFrames ?? 1));
  const endF = Math.max(
    startF,
    Math.min(totalF - 1, Math.round(clipEndFrame ?? clip?.endFrame ?? totalF - 1))
  );
  const fps = Math.max(0.001, fpsArg ?? clip?.fps ?? 30);

  const frameToTime = (f: number) => (f - startF) / fps + (clip?.startTime || 0);

  // Single-frame media safeguard: always return exactly 1 snap
  if (totalF <= 1 || endF <= startF) {
    return [
      {
        frame: startF,
        label: 'Reference Frame',
        reason: 'Single-frame optical measurement and calibration reference',
        timestampSec: frameToTime(startF),
      },
    ];
  }

  const desiredCount = Math.max(1, Math.min(targetCount, endF - startF + 1));
  const candidates: MilestoneFrameTarget[] = [];
  const usedFrames = new Set<number>();

  const pushUnique = (frame: number, label: string, reason: string) => {
    const clamped = Math.max(startF, Math.min(endF, Math.round(frame)));
    if (usedFrames.has(clamped)) return false;
    usedFrames.add(clamped);
    candidates.push({
      frame: clamped,
      label,
      reason,
      timestampSec: frameToTime(clamped),
    });
    return true;
  };

  // 1. Start frame (first tracked step or clip.startFrame)
  const firstStepFrame = steps.length > 0 ? steps[0].frame : startF;
  pushUnique(firstStepFrame, 'Initial State (t0)', 'Beginning of tracked optical analysis window');

  // 2. Peak velocity (or peak attitude excursion in 6-DOF)
  if (steps.length > 0) {
    let peakVStep: PointStep | null = null;
    for (const s of steps) {
      if (s.v !== undefined && s.v !== null && Number.isFinite(s.v)) {
        if (!peakVStep || Math.abs(s.v) > Math.abs(peakVStep.v ?? 0)) {
          peakVStep = s;
        }
      }
    }
    if (peakVStep) {
      pushUnique(
        peakVStep.frame,
        'Peak Velocity State',
        `Maximum resultant velocity (${(peakVStep.v ?? 0).toFixed(3)} m/s)`
      );
    }

    // 3. Minimum clearance (6-DOF) or Worst Error Frame
    const minClr = analysisMode === '6DOF' ? findMinClearanceStep(steps) : null;
    if (minClr && candidates.length < desiredCount - 1) {
      pushUnique(
        minClr.frame,
        'Minimum Clearance State',
        `Minimum virtual point clearance (${minClr.value.toFixed(4)} m at ${minClr.label})`
      );
    }

    if (errorReport && errorReport.worstFrameIndex >= 0 && candidates.length < desiredCount) {
      pushUnique(
        errorReport.worstFrameIndex,
        'Peak Metrology Error Frame',
        `Worst-case instantaneous error (${errorReport.maxErrorPct.toFixed(3)}%)`
      );
    }

    // 4. End of tracked clip
    const lastStepFrame = steps[steps.length - 1].frame;
    pushUnique(lastStepFrame, 'Terminal State (End)', 'Final tracked state of the analysis window');
  } else {
    pushUnique(endF, 'End of Clip', 'Terminal frame of the trimmed clip window');
  }

  // Deduplication fill: if collisions left fewer than desiredCount distinct frames,
  // insert evenly spaced interior midpoint frames until desiredCount is reached.
  const MAX_SAMPLING_PASSES = 64;
  let fillPass = 1;
  while (
    fillPass <= MAX_SAMPLING_PASSES &&
    candidates.length < desiredCount &&
    usedFrames.size < endF - startF + 1
  ) {
    const divisions = desiredCount + fillPass;
    let addedInPass = false;
    for (let k = 1; k < divisions && candidates.length < desiredCount; k++) {
      const f = Math.round(startF + ((endF - startF) * k) / divisions);
      if (
        pushUnique(
          f,
          `Mid-Trajectory Checkpoint`,
          `Intermediate optical progression checkpoint (${Math.round((k / divisions) * 100)}% of window)`
        )
      ) {
        addedInPass = true;
      }
    }
    if (!addedInPass) {
      for (let f = startF; f <= endF && candidates.length < desiredCount; f++) {
        pushUnique(f, 'Trajectory Frame', 'Intermediate sequence keyframe');
      }
      break;
    }
    fillPass++;
  }

  return candidates.slice(0, desiredCount).sort((a, b) => a.frame - b.frame);
}

/**
 * Evenly spaced batch frame selector (1 to 24 frames, deduplicated for short clips).
 */
export function selectEvenlySpacedFrames(
  clipOrParams:
    | ClipSettings
    | {
        clip?: ClipSettings;
        steps?: PointStep[];
        clipStartFrame?: number;
        clipEndFrame?: number;
        totalFrames?: number;
        fps?: number;
        count: number;
      },
  countArg?: number
): MilestoneFrameTarget[] {
  const isParamsObj =
    typeof clipOrParams === 'object' &&
    clipOrParams !== null &&
    'count' in clipOrParams;
  const clip = isParamsObj ? clipOrParams.clip : clipOrParams;
  const count = isParamsObj ? clipOrParams.count : (countArg ?? 4);
  const startF = Math.max(
    0,
    Math.round((isParamsObj ? clipOrParams.clipStartFrame : undefined) ?? clip?.startFrame ?? 0)
  );
  const totalF = Math.max(
    1,
    Math.round((isParamsObj ? clipOrParams.totalFrames : undefined) ?? clip?.totalFrames ?? 1)
  );
  const endF = Math.max(
    startF,
    Math.min(
      totalF - 1,
      Math.round((isParamsObj ? clipOrParams.clipEndFrame : undefined) ?? clip?.endFrame ?? totalF - 1)
    )
  );
  const fps = Math.max(0.001, (isParamsObj ? clipOrParams.fps : undefined) ?? clip?.fps ?? 30);
  const frameToTime = (f: number) => (f - startF) / fps + (clip?.startTime || 0);

  if (totalF <= 1 || endF <= startF || count <= 1) {
    return [
      {
        frame: startF,
        label: 'Sequence Frame 1',
        reason: 'Selected sequence frame',
        timestampSec: frameToTime(startF),
      },
    ];
  }

  const clampedCount = Math.max(1, Math.min(24, Math.min(count, endF - startF + 1)));
  const out: MilestoneFrameTarget[] = [];
  const seen = new Set<number>();

  for (let i = 0; i < clampedCount; i++) {
    const f = Math.round(startF + ((endF - startF) * i) / Math.max(1, clampedCount - 1));
    if (!seen.has(f)) {
      seen.add(f);
      out.push({
        frame: f,
        label: `Sequence Frame ${out.length + 1} of ${clampedCount}`,
        reason: `Evenly spaced optical progression frame #${f}`,
        timestampSec: frameToTime(f),
      });
    }
  }
  return out;
}

/**
 * Safeguard #3: Selects rows for Section 6.0 Telemetry Table.
 * In 'summary-25' mode, guarantees inclusion of exact Start, End, Peak Velocity/Attitude,
 * Min Clearance (in 6-DOF), and Worst Error Frame (worstFrameIndex) with subtle inline markers.
 */
export function selectTelemetryTableRows(params: {
  steps: PointStep[];
  mode: TelemetryTableMode;
  sampleStride?: number;
  errorReport?: AnalysisErrorReport | null;
  analysisMode?: AnalysisMode;
  referenceFrameT0?: number;
  releaseRestActive?: boolean;
}): SelectedTelemetryRow[] {
  const {
    steps,
    mode,
    sampleStride = 5,
    errorReport,
    analysisMode = '2D',
    referenceFrameT0,
    releaseRestActive = false,
  } = params;
  if (!steps || steps.length === 0) return [];

  // Map frame -> error metrics
  const errByFrame = new Map<number, { err: number; acc: number }>();
  if (errorReport?.perFrame) {
    for (const fe of errorReport.perFrame) {
      errByFrame.set(fe.frame, { err: fe.errorPct, acc: fe.accuracyPct });
    }
  }

  // Identify mandatory key indices
  const markerMap = new Map<number, string[]>();
  const addMarker = (idx: number, tag: string) => {
    if (idx < 0 || idx >= steps.length) return;
    const arr = markerMap.get(idx) ?? [];
    if (!arr.includes(tag)) arr.push(tag);
    markerMap.set(idx, arr);
  };

  if (referenceFrameT0 !== undefined) {
    const t0Idx = steps.findIndex((s) => s.frame === referenceFrameT0);
    if (t0Idx >= 0) {
      addMarker(t0Idx, releaseRestActive ? 'T0/REST' : 'T0');
    }
  }
  addMarker(0, 'START');
  if (steps.length > 1) addMarker(steps.length - 1, 'END');

  // Peak Velocity or Peak Pitch/Attitude
  let peakIdx = -1;
  let peakVal = -1;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const pitchVal = s.pitch ?? s.elevationDeg;
    const metric =
      analysisMode === '6DOF' && pitchVal !== undefined && pitchVal !== null
        ? Math.abs(pitchVal)
        : Math.abs(s.v ?? 0);
    if (Number.isFinite(metric) && metric > peakVal) {
      peakVal = metric;
      peakIdx = i;
    }
  }
  if (peakIdx >= 0 && peakVal > 0) {
    addMarker(peakIdx, 'PEAK');
  }

  // Min Clearance (6-DOF)
  if (analysisMode === '6DOF') {
    const minClr = findMinClearanceStep(steps);
    if (minClr) {
      addMarker(minClr.stepIndex, 'MIN CLR');
    }
  }

  // Worst Error Frame
  if (errorReport && errorReport.worstFrameIndex >= 0) {
    const worstIdx = steps.findIndex((s) => s.frame === errorReport.worstFrameIndex);
    if (worstIdx >= 0) {
      addMarker(worstIdx, 'MAX ERR');
    }
  }

  let selectedIndices: number[] = [];

  if (mode === 'complete') {
    selectedIndices = steps.map((_, idx) => idx);
  } else if (mode === 'every-n') {
    const stride = Math.max(1, Math.round(sampleStride || 5));
    const idxSet = new Set<number>();
    for (let i = 0; i < steps.length; i += stride) idxSet.add(i);
    idxSet.add(0);
    idxSet.add(steps.length - 1);
    selectedIndices = Array.from(idxSet).sort((a, b) => a - b);
  } else {
    // 'summary-25'
    const MAX_ROWS = 25;
    if (steps.length <= MAX_ROWS) {
      selectedIndices = steps.map((_, idx) => idx);
    } else {
      const idxSet = new Set<number>(Array.from(markerMap.keys()));
      const remaining = Math.max(0, MAX_ROWS - idxSet.size);
      if (remaining > 0) {
        for (let k = 1; k <= remaining; k++) {
          const candidate = Math.round((k * (steps.length - 1)) / (remaining + 1));
          idxSet.add(candidate);
        }
      }
      // If rounding caused collisions, fill evenly from untaken indices up to MAX_ROWS
      const MAX_TABLE_PROBE_ITERATIONS = 10_000;
      let probe = 1;
      let probeIterations = 0;
      while (
        probeIterations < MAX_TABLE_PROBE_ITERATIONS &&
        idxSet.size < Math.min(MAX_ROWS, steps.length) &&
        probe < steps.length
      ) {
        idxSet.add(probe);
        probe += Math.max(1, Math.floor(steps.length / MAX_ROWS));
        probeIterations++;
      }
      for (let f = 1; f < steps.length - 1 && idxSet.size < Math.min(MAX_ROWS, steps.length); f++) {
        idxSet.add(f);
      }
      selectedIndices = Array.from(idxSet).sort((a, b) => a - b);
    }
  }

  return selectedIndices.map((idx) => {
    const step = steps[idx];
    const fe = errByFrame.get(step.frame);
    return {
      step,
      stepIndex: idx,
      markers: markerMap.get(idx) ?? [],
      errorPct: fe ? fe.err : null,
      accuracyPct: fe ? fe.acc : null,
    };
  });
}

/**
 * Generates automated, third-person official engineering narrative and structured tables
 * derived strictly from real computed kinematics, Range Safety metrology error budgets,
 * IRIG-B timing, and active media/filter settings.
 */
export function buildReportNarrativePackage(params: {
  track: Track;
  allTracks?: Track[];
  clip: ClipSettings;
  calibration: Calibration;
  axes: CoordinateAxes;
  analysisMode: AnalysisMode;
  triangulation?: TriangulationConfig;
  graphConfig?: GraphConfig;
  media?: ReportMediaSummary;
  testArticle?: ReportTestArticleInfo;
  frameMetaCam1?: UnifiedFrameMetadata | null;
  frameMetaCam2?: UnifiedFrameMetadata | null;
  metrologyProfile?: MetrologyStandardsProfile | null;
  traceability?: MetrologicalTraceabilityRecord | null;
  ambientEnvironment?: AmbientRangeEnvironment | null;
  provenanceHashes?: ProvenanceHashRecord | null;
  auditTrail?: AuditTrailEntry[] | null;
  referenceSensor?: ReferenceSensorCsvDataset | null;
  telemetrySnapshot?: TelemetryRunSnapshot | null;
}): ReportNarrativePackage {
  const {
    track,
    allTracks,
    clip,
    calibration,
    axes,
    analysisMode,
    triangulation,
    graphConfig = DEFAULT_GRAPH_CONFIG,
    media,
    testArticle,
    frameMetaCam1,
    frameMetaCam2,
    metrologyProfile,
    traceability,
    ambientEnvironment,
    provenanceHashes,
    auditTrail,
    referenceSensor,
    telemetrySnapshot: providedSnapshot,
  } = params;

  const activeProfile = metrologyProfile ?? NABL141_DEFAULT_PROFILE;
  const localSoundSpeedMps = resolveSoundSpeedMps(ambientEnvironment);
  const ambientPhysics = ambientEnvironment
    ? computeAmbientPhysics({
        ambient: ambientEnvironment,
        traceability: traceability ?? undefined,
        profile: activeProfile,
      })
    : null;

  const is3D = analysisMode === '3D' || analysisMode === '6DOF';
  const fps = Math.max(0.001, clip?.fps || 30);

  // Single Source of Truth: compute (or reuse) deterministic TelemetryRunSnapshot ONCE
  const telemetrySnapshot =
    providedSnapshot && track && providedSnapshot.trackId === track.id
      ? providedSnapshot
      : buildTelemetrySnapshot({
          track,
          graphConfig,
          analysisMode,
          clip,
          calibration,
          soundSpeedMps: localSoundSpeedMps,
          referenceSensor: referenceSensor ?? null,
        });

  const rawTrackSteps = track?.steps || [];
  const steps = telemetrySnapshot ? telemetrySnapshot.activeSteps : rawTrackSteps;
  const effectiveTrack: Track = telemetrySnapshot ? { ...track, steps } : track;
  const validSteps = steps.filter(isValidKinematicsStep);

  const resolvedGravity = resolvePhysicalGravityAxis({
    analysisMode,
    triangulation,
    coordConvention: graphConfig.coordConvention,
  });
  const summary = computeTrackSummary(
    effectiveTrack,
    fps,
    is3D,
    resolvedGravity.axis,
    localSoundSpeedMps
  );

  const is3DOrthogonalNoDlt =
    analysisMode === '3D' &&
    (triangulation?.method === 'orthogonal-front-side' || triangulation?.method === 'orthogonal-front-top') &&
    !(triangulation?.dltCam1 && triangulation?.dltCam2);

  const analysisModeLabel =
    analysisMode === '6DOF'
      ? 'Monocular 6-DOF Store Separation Photogrammetry'
      : analysisMode === '3D'
      ? is3DOrthogonalNoDlt
        ? `3D Stereo Photogrammetry (${triangulation?.method === 'orthogonal-front-top' ? 'Orthogonal Front-Top' : 'Orthogonal Front-Side'} Dual-Stick)`
        : '3D Stereo Photogrammetry (11-Parameter DLT)'
      : '2D Planar Optical Kinematics';

  // Strictly route canonical spatial channel by analysisMode — NEVER inherit phantom Roll/Pitch/Yaw for 2D/3D point tracks
  const canonicalPrimaryVar =
    analysisMode === '2D'
      ? 'y'
      : analysisMode === '3D'
      ? resolvedGravity.axis === 'Z'
        ? 'z'
        : 'y'
      : 'z';
  const normalizedCtxMode =
    analysisMode === '6DOF' ? '6dof' : analysisMode === '3D' ? '3d_stereo' : '2d';
  const { panel1ErrorReport: errorReport } = deriveSixChannelSeries(
    steps,
    { ...graphConfig, varY: canonicalPrimaryVar, varX: 't' },
    true,
    {
      analysisMode: normalizedCtxMode,
      calibration,
      triangulation,
      fps,
      profile: activeProfile,
      traceability: traceability ?? undefined,
      ambientEnvironment: ambientEnvironment ?? undefined,
      soundSpeedMps: localSoundSpeedMps,
    }
  );

  const budgetBreakdown = buildMetrologyAuditBudget(errorReport);
  const dominantErrorSource =
    budgetBreakdown.length > 0
      ? [...budgetBreakdown].sort((a, b) => b.sharePct - a.sharePct)[0]
      : null;

  const outlierFrames = (errorReport.perFrame || [])
    .filter((f) => f.isOutlier2Sigma)
    .map((f) => f.frame);

  // Exact peak instants (guarded against rejected/non-finite steps and using eventTimeSec)
  let peakVelocityFrame: number | null = null;
  let peakVelocityTimeSec: number | null = null;
  let bestV = -1;
  let peakAccelFrame: number | null = null;
  let peakAccelTimeSec: number | null = null;
  let bestA = -1;
  let peakPitchDeg: number | null = null;
  let peakPitchFrame: number | null = null;

  for (const s of validSteps) {
    const tSec = resolveStepEventTimeSec(s);
    if (s.v !== undefined && s.v !== null && Number.isFinite(s.v) && Math.abs(s.v) > bestV) {
      bestV = Math.abs(s.v);
      peakVelocityFrame = s.frame;
      peakVelocityTimeSec = tSec;
    }
    if (s.a !== undefined && s.a !== null && Number.isFinite(s.a) && Math.abs(s.a) > bestA) {
      bestA = Math.abs(s.a);
      peakAccelFrame = s.frame;
      peakAccelTimeSec = tSec;
    }
    const pitchVal = s.pitch ?? s.elevationDeg;
    if (
      pitchVal !== undefined &&
      pitchVal !== null &&
      Number.isFinite(pitchVal) &&
      (peakPitchDeg === null || Math.abs(pitchVal) > Math.abs(peakPitchDeg))
    ) {
      peakPitchDeg = pitchVal;
      peakPitchFrame = s.frame;
    }
  }

  const minClr = analysisMode === '6DOF' ? findMinClearanceStep(steps) : null;

  // IRIG-B Metadata Resolution
  const irigOriginIso =
    media?.irigOriginIso ||
    triangulation?.syncConfig?.irigOriginIso ||
    frameMetaCam1?.irigTiming?.triggerTimecode ||
    undefined;
  const irigResidualSec =
    media?.irigResidualSec ??
    triangulation?.syncConfig?.subFrameResidualSec ??
    undefined;

  // ---------------- SECTION 1.0: EXECUTIVE SUMMARY & NABL-141 CONFORMITY VERDICT ----------------
  const durationStr = summary ? `${summary.deltaTime.toFixed(4)} s` : '0.0000 s';
  const dispStr = summary ? `${summary.totalDisplacement.toFixed(4)} m` : '0.0000 m';
  const maxVStr = summary ? `${summary.maxVelocity.toFixed(3)} m/s` : '0.000 m/s';
  const peakVClause =
    peakVelocityFrame !== null && peakVelocityTimeSec !== null
      ? `reaching a peak resultant speed of ${maxVStr} at t = ${peakVelocityTimeSec.toFixed(4)} s (Frame ${peakVelocityFrame})`
      : `recording a peak resultant speed of ${maxVStr}`;

  const gradeDisplayStr = formatMetrologyGradeDisplay(
    errorReport.metrologyGrade,
    errorReport.metrologyGradeLabel
  );
  const nuEffStr = formatNuEff(errorReport.effectiveDegreesOfFreedom);
  const kStr = (errorReport.coverageFactorK ?? 2.0).toFixed(2);
  const u9545MmStr = `${((errorReport.expandedUncertaintyAbs ?? errorReport.absoluteRMSE * 2) * 1000).toFixed(2)} mm`;
  const guardBandStr = errorReport.guardBandStatus || 'CONFORMING';

  const accuracySummaryClause = errorReport.isMicroDisplacementRegime
    ? `U_95.45 = +/-${u9545MmStr} (k = ${kStr}, nu_eff = ${nuEffStr}) | Span NRMSE: N/A (Micro-Displacement Regime, S < 0.10 m)`
    : `Overall Accuracy: ${errorReport.overallAccuracyPct.toFixed(2)}% | NRMSE: ${errorReport.rmsErrorPct.toFixed(3)}% | U_95.45 = +/-${u9545MmStr} (+/-${errorReport.p95ErrorPct.toFixed(3)}%, k = ${kStr}, nu_eff = ${nuEffStr})`;

  const sixDofSplitBanner =
    analysisMode === '6DOF' && errorReport.translationalReport && errorReport.rotationalReport
      ? ` | Trans: Grade ${errorReport.translationalReport.grade} (+/-${(errorReport.translationalReport.expandedUncertainty9545 * 1000).toFixed(2)} mm) | Rot: Grade ${errorReport.rotationalReport.grade} (+/-${errorReport.rotationalReport.expandedUncertainty9545.toFixed(2)} deg)`
      : '';

  const gradeHeadline = `${gradeDisplayStr} | Conformity (17025 Cl. 7.8.6): ${guardBandStr} | ${accuracySummaryClause}${sixDofSplitBanner}`;

  const sec1P1 =
    steps.length > 0
      ? `This technical report documents the quantitative optical trajectory analysis of "${track.name}" evaluated under ${analysisModeLabel}. Across ${steps.length} tracked frames spanning ${durationStr} (${clip.fps.toLocaleString()} fps sensor rate), the tracked body traversed a net spatial displacement of ${dispStr}, ${peakVClause}.${
          analysisMode === '6DOF' && peakPitchDeg !== null
            ? ` Peak angular pitch attitude reached ${peakPitchDeg.toFixed(2)} deg at Frame ${peakPitchFrame}.`
            : ''
        }`
      : `This technical report documents the optical metrology configuration for "${track.name}" under ${analysisModeLabel}. No tracked coordinate steps were recorded in the active track at the time of export.`;

  const sec1P2 = errorReport.isMicroDisplacementRegime
    ? `NABL-141 Issue 04 / JCGM 100 (GUM) uncertainty evaluation assessed the trajectory in the Micro-Displacement Regime (spatial span S < 0.10 m; Span NRMSE: N/A (Micro-Displacement Regime)), yielding an expanded uncertainty U_95.45 = +/-${u9545MmStr} (k_95.45 = ${kStr}, Welch-Satterthwaite nu_eff = ${nuEffStr}), Classification: ${gradeDisplayStr}, and IS/ISO/IEC 17025:2017 Clause 7.8.6 Guard-Band Conformity: ${guardBandStr}. ${DECISION_RULE_17025_STATEMENT}`
    : `NABL-141 Issue 04 / JCGM 100 (GUM) uncertainty evaluation achieved an Overall Accuracy of ${errorReport.overallAccuracyPct.toFixed(2)}% with a Span-Normalized NRMSE of ${errorReport.rmsErrorPct.toFixed(3)}% and an expanded uncertainty U_95.45 = +/-${u9545MmStr} (+/-${errorReport.p95ErrorPct.toFixed(3)}%, k_95.45 = ${kStr}, Welch-Satterthwaite nu_eff = ${nuEffStr}), Classification: ${gradeDisplayStr}, and IS/ISO/IEC 17025:2017 Clause 7.8.6 Guard-Band Conformity: ${guardBandStr}.${
        errorReport.worstFrameIndex >= 0
          ? ` Maximum instantaneous channel error occurred at Frame ${errorReport.worstFrameIndex} (${errorReport.maxErrorPct.toFixed(3)}%).`
          : ''
      } ${DECISION_RULE_17025_STATEMENT}`;

  // ---------------- SECTION 2.0: TEST CONFIGURATION & INSTRUMENTATION ----------------
  const filterCfg = graphConfig.filterConfig ?? {
    type: 'raw',
    windowSize: 7,
    polyOrder: 2,
    cutoffHz: 45,
  };
  const filterDesc =
    filterCfg.type === 'butterworth'
      ? `Zero-Phase 4th-Order Butterworth Low-Pass (fc = ${filterCfg.cutoffHz ?? 45} Hz)`
      : filterCfg.type === 'savgol'
      ? `Savitzky-Golay Polynomial Filter (Order ${filterCfg.polyOrder ?? 2}, Window ${filterCfg.windowSize ?? 7} frames)`
      : 'Unfiltered Raw Sensor Coordinates (No Smoothing)';

  const signSummary = formatSignMatrixSummary(
    graphConfig.coordConvention,
    graphConfig.channelSignConfig,
    graphConfig.invertChannels
  );

  const cam1File = media?.fileNameCam1 || frameMetaCam1?.fileName || 'Active Workspace Media';
  const cam1Fmt =
    media?.containerCam1 ||
    (frameMetaCam1?.sourceKind ? frameMetaCam1.sourceKind.toUpperCase() : 'Standard Video');
  const cam1Res =
    media?.widthCam1 && media?.heightCam1
      ? `${media.widthCam1} x ${media.heightCam1} px`
      : frameMetaCam1?.width && frameMetaCam1?.height
      ? `${frameMetaCam1.width} x ${frameMetaCam1.height} px`
      : 'Native Sensor Resolution';
  const cam1Depth = media?.bitDepthCam1 ?? frameMetaCam1?.bitDepth ?? 8;

  const section2ConfigRows: string[][] = [
    ['Analysis Mode', analysisModeLabel],
    ['Software Classification', SOFTWARE_CLASSIFICATION_STATEMENT],
    ['Primary Media Source (Cam 1)', `${cam1File} (${cam1Fmt}, ${cam1Res}, ${cam1Depth}-bit)`],
    ['Sensor Capture Rate (Cam 1)', `${clip.fps.toLocaleString()} fps (dt = ${(1 / fps).toExponential(4)} s)`],
    [
      'Trimmed Clip Window (Cam 1)',
      `Frames ${clip.startFrame} to ${clip.endFrame} (Step = ${clip.stepSize}, Total = ${clip.totalFrames} frames)`,
    ],
  ];

  if (analysisMode === '3D' && triangulation) {
    const cam2Clip = resolveEffectiveClipCam2(triangulation, clip);
    const syncCfg = normalizeStereoSyncConfig(triangulation.syncConfig, clip.fps, cam2Clip.fps);
    const win = computeStereoTimeWindow(clip, cam2Clip, syncCfg);
    const cam2File = media?.fileNameCam2 || frameMetaCam2?.fileName || 'Camera 2 Stereo Feed';
    const cam2Res =
      media?.widthCam2 && media?.heightCam2
        ? `${media.widthCam2} x ${media.heightCam2} px`
        : frameMetaCam2?.width && frameMetaCam2?.height
        ? `${frameMetaCam2.width} x ${frameMetaCam2.height} px`
        : 'Native Stereo Resolution';
    section2ConfigRows.push(
      ['Secondary Media Source (Cam 2)', `${cam2File} (${cam2Res}, ${cam2Clip.fps.toLocaleString()} fps)`],
      [
        'Stereo Anchor & Master Clock',
        `Cam 1 F#${syncCfg.anchorFrameCam1} <-> Cam 2 F#${syncCfg.anchorFrameCam2} | Overlap = ${win.overlapDurationSec.toFixed(4)} s`,
      ]
    );
  }

  if (irigOriginIso) {
    const resStr =
      irigResidualSec !== undefined && Number.isFinite(irigResidualSec)
        ? ` | Alignment Residual dt = ${(irigResidualSec * 1000 >= 0 ? '+' : '')}${(irigResidualSec * 1000).toFixed(4)} ms`
        : '';
    section2ConfigRows.push(['IRIG-B Timebase Origin (t = 0)', `${irigOriginIso}${resStr}`]);
  }

  section2ConfigRows.push(
    ['Metrology Standards Profile', `${activeProfile.profileId} (${activeProfile.displayName}, v${activeProfile.version})`],
    ['Signal Conditioning Filter', filterDesc],
    ['Active Physical Gravity Axis', telemetrySnapshot ? `Axis ${telemetrySnapshot.coordinateConvention.verticalAxis} (${telemetrySnapshot.coordinateConvention.positiveDown ? '+Down' : '+Up'})` : resolvedGravity.label],
    [
      'Coordinate & Sign Convention',
      telemetrySnapshot
        ? `${telemetrySnapshot.coordinateConvention.label}${analysisMode === '6DOF' ? ` | Ref Frame: ${graphConfig.referenceFrameMode || 'M_wrt_L'}` : ''}`
        : analysisMode === '6DOF'
          ? `${graphConfig.coordConvention || 'NED_Z_DOWN'} | Ref Frame: ${graphConfig.referenceFrameMode || 'M_wrt_L'} | ${signSummary}`
          : `${graphConfig.coordConvention || 'ENU_Z_UP'} | ${signSummary}`,
    ],
    [
      'Acceleration Reference Frame',
      telemetrySnapshot?.accelFrameMode === 'specific_force_imu'
        ? 'Onboard IMU Specific Force (a - g_vec; ~0g in free-fall, +/-1g at rest)'
        : 'Inertial Kinematic Acceleration (true a; 0g at rest, +/-1g in free-fall)',
    ],
    [
      'Local Speed of Sound a(T, P, RH)',
      ambientEnvironment
        ? `${localSoundSpeedMps.toFixed(2)} m/s (T=${ambientEnvironment.ambientTempC.toFixed(1)} deg C, P=${ambientEnvironment.ambientPressureHpa.toFixed(1)} hPa, RH=${ambientEnvironment.relativeHumidityPct.toFixed(0)}%, Cramer 1993)`
        : `${localSoundSpeedMps.toFixed(2)} m/s (Standard Atmosphere 20 deg C, 1013.25 hPa, 0% RH)`,
    ]
  );

  if (ambientPhysics) {
    section2ConfigRows.push([
      'Thermal Scale Correction (Non-Mutating)',
      `L0=${ambientPhysics.nominalLengthM.toFixed(4)} m -> L_eff=${ambientPhysics.effectiveLengthM.toFixed(6)} m (${ambientPhysics.thermalCorrectionMm >= 0 ? '+' : ''}${ambientPhysics.thermalCorrectionMm.toFixed(4)} mm, ${ambientPhysics.thermalCorrectionPpm >= 0 ? '+' : ''}${ambientPhysics.thermalCorrectionPpm.toFixed(1)} ppm)`,
    ]);
  }
  if (traceability) {
    const expiry = evaluateCertificateExpiry(traceability);
    section2ConfigRows.push([
      'CSIR-NPL / NABL Certificate',
      `${traceability.certificateNumber} (${traceability.issuingLaboratory}) | Due: ${traceability.calibrationDueDateIso}${
        expiry.certificateExpired ? ` [EXPIRED ${expiry.daysPastExpiry}d]` : ' [VALID]'
      }`,
    ]);
  }

  const section2Paragraph = `Optical imagery was acquired from "${cam1File}" (${cam1Fmt}, ${cam1Res}, ${cam1Depth}-bit sensor quantization) and analyzed across Frames ${clip.startFrame} through ${clip.endFrame} at a physical sensor rate of ${clip.fps.toLocaleString()} fps.${
    irigOriginIso
      ? ` Hardware IRIG-B timecode synchronization anchored physical test time t = 0 at epoch ${irigOriginIso}${
          irigResidualSec !== undefined && Number.isFinite(irigResidualSec)
            ? ` with a measured sub-frame alignment residual of ${(irigResidualSec * 1000).toFixed(4)} ms`
            : ''
        }.`
      : ''
  } Coordinate derivatives were processed using ${filterDesc} with physical vertical gravity bound to ${resolvedGravity.label}.`;

  // ---------------- SECTION 3.0: CALIBRATION & NABL-141 GUM ERROR BUDGET ----------------
  let section3CalibrationParagraph: string;
  if (analysisMode === '3D' && triangulation) {
    const meanResMm = (errorReport.meanTriangulationSkewMm ?? (triangulation.meanResidualMeters ?? 0) * 1000).toFixed(3);
    section3CalibrationParagraph = `Spatial 3D reconstruction employed ${triangulation.method} stereo triangulation across a calibrated camera baseline of ${triangulation.baselineMeters.toFixed(3)} m and convergence angle of ${triangulation.convergenceAngleDeg.toFixed(2)} deg. Camera 1 and Camera 2 spatial scales were calibrated to ${triangulation.pixelsPerMeterCam1.toFixed(2)} px/m and ${triangulation.pixelsPerMeterCam2.toFixed(2)} px/m respectively, yielding a mean ${errorReport.isDltCalibrated ? 'triangulation ray-skew residual' : 'shared-axis metric parity RMS'} of ${meanResMm} mm.${
      errorReport.isDltCalibrated
        ? ' Full 11-parameter Hartley-normalized Direct Linear Transformation (DLT) projection matrices were active for both camera views.'
        : ' Orthogonal Dual-Stick scaling operated without empirical 11-parameter DLT matrices (maximum certification grade capped at Grade B per NABL-141 policy; per-frame epipolar Res (px) reported as N/A).'
    }`;
  } else if (analysisMode === '6DOF') {
    section3CalibrationParagraph = `Monocular 6-DOF pose estimation solved rigid-body translation and Euler attitude [Roll, Pitch, Yaw] via Levenberg-Marquardt Perspective-n-Point (PnP) optimization over surveyed Leica ACS fiducial groups (Aircraft A1-A6, Launcher L7-L14, Store/Missile M15-M29), followed by SE(3) relative frame transformation (${graphConfig.referenceFrameMode || 'M_wrt_L'}) to cancel camera vibration and mount jitter.`;
  } else {
    const worldLen = calibration.worldLength ?? calibration.realLength ?? 1.0;
    const ppm = calibration.pixelsPerMeter ?? calibration.scale ?? 1.0;
    const axisAngle = axes.angle ?? 0;
    const ax = calibration.pointA?.x ?? calibration.x1 ?? 0;
    const ay = calibration.pointA?.y ?? calibration.y1 ?? 0;
    const bx = calibration.pointB?.x ?? calibration.x2 ?? worldLen * ppm;
    const by = calibration.pointB?.y ?? calibration.y2 ?? 0;
    const ox = axes.origin?.x ?? 0;
    const oy = axes.origin?.y ?? 0;
    section3CalibrationParagraph = `Planar metric calibration was established using a ${worldLen.toFixed(4)} m reference scale stick spanning ${Math.hypot(
      bx - ax,
      by - ay
    ).toFixed(2)} pixels (${ppm.toFixed(2)} px/m). The Cartesian coordinate origin was placed at (${ox.toFixed(1)}, ${oy.toFixed(1)}) px with an axis tilt angle of ${axisAngle.toFixed(2)} deg.${
      errorReport.lensDistortionNotice ? ` ${errorReport.lensDistortionNotice}` : ' Brown-Conrady radial lens distortion correction was active (u_dist = 0).'
    }`;
  }

  const dominantText = dominantErrorSource
    ? `The dominant contributor to the NABL-141 / JCGM 100 bottom-up RSS uncertainty budget was "${dominantErrorSource.sourceLabel || dominantErrorSource.name}", accounting for ${dominantErrorSource.sharePct.toFixed(1)}% of combined variance (${dominantErrorSource.absoluteValueStr}).`
    : 'All uncertainty budget components remained within nominal optical tolerances.';

  const outlierText =
    outlierFrames.length > 0
      ? ` Statistical screening flagged ${outlierFrames.length} frame(s) exceeding the 2-Sigma envelope (Frames: ${outlierFrames.slice(0, 8).join(', ')}${outlierFrames.length > 8 ? ', ...' : ''}).`
      : ' Zero frames exceeded the 2-Sigma statistical outlier threshold.';

  const sixDofRotClause =
    analysisMode === '6DOF' && errorReport.rotationalReport
      ? ` Separately evaluated 6-DOF rotational uncertainty measured u_c = ${errorReport.rotationalReport.combinedStandardUncertainty.toFixed(3)} deg (U_95.45 = +/-${errorReport.rotationalReport.expandedUncertainty9545.toFixed(3)} deg, k = ${errorReport.rotationalReport.coverageFactorK.toFixed(2)}, nu_eff = ${formatNuEff(errorReport.rotationalReport.effectiveDegreesOfFreedom)}, Rotational Grade ${errorReport.rotationalReport.grade}).`
      : '';

  const derivBoundsClause = errorReport.derivativeBounds
    ? ` Separate filter-attenuated derivative bounds (eta = ${errorReport.derivativeBounds.etaFilt.toFixed(3)}) are sigma_v = +/-${errorReport.derivativeBounds.sigmaVelocityMps.toFixed(3)} m/s and sigma_a = +/-${errorReport.derivativeBounds.sigmaAccelMps2.toFixed(2)} m/s^2 (excluded from positional RSS).`
    : '';

  const section3ErrorBudgetParagraph = `${dominantText} Across ${errorReport.sampleCount} valid samples (${(errorReport.validFramePct ?? 100).toFixed(1)}% valid), combined standard uncertainty measured u_c = ${(errorReport.absoluteRMSE * 1000).toFixed(3)} mm with Welch-Satterthwaite effective degrees of freedom nu_eff = ${nuEffStr}, Student's t coverage factor k_95.45 = ${kStr}, and expanded uncertainty U_95.45 = +/-${u9545MmStr} (${
    errorReport.isMicroDisplacementRegime
      ? 'Span NRMSE: N/A (Micro-Displacement Regime)'
      : `Span-Normalized NRMSE = ${errorReport.rmsErrorPct.toFixed(3)}%`
  }).${sixDofRotClause}${derivBoundsClause}${outlierText} ${DECISION_RULE_17025_STATEMENT}`;

  const formatGumRow = (src: MetrologyBudgetSource): string[] => {
    const uType = src.uncertaintyType || 'Type B';
    const dist = src.distribution || 'Normal';
    const divStr =
      src.divisor !== undefined && Math.abs(src.divisor - Math.sqrt(3)) < 0.01
        ? 'sqrt(3)'
        : src.divisor !== undefined && Math.abs(src.divisor - Math.sqrt(6)) < 0.01
        ? 'sqrt(6)'
        : (src.divisor ?? 1).toFixed(2).replace(/\.00$/, '');
    const ciStr = (src.sensitivityCoeff ?? 1).toFixed(2).replace(/\.00$/, '');
    const nuStr = formatNuEff(src.degreesOfFreedom);
    return [
      src.sourceLabel || src.name,
      `${uType} / ${dist} (${divStr})`,
      ciStr,
      src.absoluteValueStr,
      nuStr,
      `${src.sharePct.toFixed(1)}%`,
      src.description,
    ];
  };

  const section3BudgetRows: string[][] = budgetBreakdown.map(formatGumRow);
  const section3RotationalBudgetRows: string[][] | null =
    analysisMode === '6DOF' && errorReport.rotationalReport && errorReport.rotationalReport.budgetBreakdown.length > 0
      ? errorReport.rotationalReport.budgetBreakdown.map(formatGumRow)
      : null;

  // Optional Table 2.2: Test Article & Drop/Release Conditions
  const section2TestArticleRows: string[][] | null = (() => {
    if (!testArticle) return null;
    const rows: string[][] = [];
    if (testArticle.storeDesignation?.trim()) {
      rows.push(['Test Article / Store Designation', testArticle.storeDesignation.trim()]);
    }
    if (track.mass !== undefined && Number.isFinite(track.mass)) {
      rows.push(['Tracked Body / Store Mass', `${track.mass.toFixed(3)} kg`]);
    }
    if (testArticle.releaseHeightM?.trim()) {
      rows.push(['Nominal Release Altitude / Drop Height', testArticle.releaseHeightM.trim()]);
    }
    if (testArticle.carrierPlatform?.trim()) {
      rows.push(['Carrier Platform / Test Rig', testArticle.carrierPlatform.trim()]);
    }
    if (testArticle.ejectorSystem?.trim()) {
      rows.push(['Release / Ejector Mechanism', testArticle.ejectorSystem.trim()]);
    }
    if (testArticle.ambientConditions?.trim()) {
      rows.push(['Ambient / Meteorological Conditions', testArticle.ambientConditions.trim()]);
    }
    if (testArticle.targetSpec?.trim()) {
      rows.push(['Acceptance / Clearance Specification', testArticle.targetSpec.trim()]);
    }
    // Only return a dedicated table if user provided at least one article/condition field
    const userFieldCount = [
      testArticle.storeDesignation,
      testArticle.releaseHeightM,
      testArticle.carrierPlatform,
      testArticle.ejectorSystem,
      testArticle.ambientConditions,
      testArticle.targetSpec,
    ].filter((v) => v && v.trim().length > 0).length;
    return userFieldCount > 0 ? rows : null;
  })();

  // ---------------- SECTION 4.0: QUANTITATIVE MOTION & KINEMATIC ANALYSIS ----------------
  const section4SummaryRows: string[][] = [];
  const section4DropTestRows: string[][] = [];
  const section4TestConditionsRows: [string, string][] = [];
  const section4OfficialParameterRows: string[][] = [];
  let section4SensorAgreementRows: [string, string][] | null = null;

  if (telemetrySnapshot) {
    const snapSummary = telemetrySnapshot.summary;
    const scaleLine =
      is3D && errorReport.meanReprojResidualPx !== null
        ? `3D DLT Mean Reproj RMS = ${errorReport.meanReprojResidualPx.toFixed(3)} px`
        : telemetrySnapshot.mmPerPixel !== null
        ? `${telemetrySnapshot.mmPerPixel.toFixed(4)} mm/px (${(calibration.pixelsPerMeter || calibration.scale || 1).toFixed(2)} px/m)`
        : `${(calibration.pixelsPerMeter || calibration.scale || 1).toFixed(2)} px/m`;

    const provDigest =
      provenanceHashes?.projectCanonicalSha256 ?? provenanceHashes?.cam1VideoSha256 ?? null;

    section4TestConditionsRows.push(
      [
        'Observation Window (t0 -> t_end)',
        `F#${snapSummary.t0Frame} (${snapSummary.t0TimeSec.toFixed(4)} s) -> F#${snapSummary.tEndFrame} (${snapSummary.tEndTimeSec.toFixed(4)} s) | dt = ${snapSummary.durationSec.toFixed(4)} s | N = ${snapSummary.validCount}/${snapSummary.totalCount}`,
      ],
      [
        'Frame Rate & Spatial Calibration',
        `${telemetrySnapshot.fps.toLocaleString()} fps | ${scaleLine}`,
      ],
      [
        'Origin Tare & Time Base',
        `${telemetrySnapshot.originTareActive ? `ON (t0 = F#${telemetrySnapshot.origin.frame0}, global x0=${telemetrySnapshot.origin.x0.toFixed(3)} m, y0=${telemetrySnapshot.origin.y0.toFixed(3)} m)` : 'OFF (Global World Axes)'} | ${telemetrySnapshot.relativeTimeActive ? 'Relative dt = t - t0' : 'Absolute Physical Time t'}`,
      ],
      [
        'Release Boundary Condition',
        telemetrySnapshot.releaseMode === 'rest_clamped'
          ? 'Rest-Clamped v(t0) = 0.000 m/s (Constrained Quadratic Fit; Spike-Free a(t0), a(t1))'
          : `Free (2nd-Order Forward/Central/Backward Lagrange${snapSummary.velocityJitterUncertaintyMps !== null ? `; click-jitter +/-${snapSummary.velocityJitterUncertaintyMps.toFixed(3)} m/s` : ''})`,
      ],
      [
        'Signal Conditioning & Nyquist Status',
        `${telemetrySnapshot.filter.basisLabel} | fs/2 = ${telemetrySnapshot.filter.nyquistHz.toFixed(1)} Hz (${telemetrySnapshot.filter.nyquistWarning ? `CLAMPED: ${telemetrySnapshot.filter.nyquistWarning}` : 'PASS'})`,
      ],
      [
        'Coordinate / Sign Convention',
        `${telemetrySnapshot.coordConvention} | ${formatSignMatrixSummary(telemetrySnapshot.coordConvention, graphConfig.channelSignConfig)}`,
      ],
      [
        'Snapshot Determinism & Provenance',
        `Snapshot ID: ${telemetrySnapshot.snapshotHash}${provDigest ? ` | SHA-256: ${formatShortDigest(provDigest)}` : ''}`,
      ]
    );

    const fmtNum = (val: number | null | undefined, digits: number): string =>
      val !== null && val !== undefined && Number.isFinite(val) ? val.toFixed(digits) : '--';
    const fmtAt = (
      val: number | null | undefined,
      digits: number,
      tSec: number | null,
      frame: number | null
    ): string => {
      if (val === null || val === undefined || !Number.isFinite(val)) return '--';
      const suffix =
        tSec !== null && frame !== null ? ` (${tSec.toFixed(3)}s/F${frame})` : '';
      return `${val.toFixed(digits)}${suffix}`;
    };

    for (const row of snapSummary.rows) {
      section4OfficialParameterRows.push([
        row.label,
        row.unit,
        fmtNum(row.initial, row.decimals),
        fmtNum(row.mean, row.decimals),
        fmtNum(row.rms, row.decimals),
        fmtAt(row.min, row.decimals, row.minTimeSec, row.minFrame),
        fmtAt(row.peak, row.decimals, row.peakTimeSec, row.peakFrame),
        fmtNum(row.terminal, row.decimals),
        fmtNum(row.netDelta, row.decimals),
        row.basis,
      ]);
    }

    if (telemetrySnapshot.sensorComparison) {
      const sc = telemetrySnapshot.sensorComparison;
      section4SensorAgreementRows = [
        ['Reference Sensor Dataset', `${sc.sensorName} (Channel: ${sc.channel}, ${sc.unit || 'SI'})`],
        ['Overlap Samples & Time Offset', `${sc.overlapCount} aligned points | Shift = ${sc.timeOffsetSec >= 0 ? '+' : ''}${(sc.timeOffsetSec * 1000).toFixed(2)} ms`],
        ['Root-Mean-Square Error (RMSE)', `${sc.rmse.toFixed(4)} ${sc.unit || ''}`.trim()],
        ['Maximum Absolute Discrepancy', `${sc.maxAbsError.toFixed(4)} ${sc.unit || ''} (Opt Peak ${sc.opticalPeakValue.toFixed(3)} vs Ref ${sc.sensorPeakValue.toFixed(3)})`.trim()],
        ['Peak Timing Lag (Optical - Sensor)', `${sc.peakTimingLagMs >= 0 ? '+' : ''}${sc.peakTimingLagMs.toFixed(2)} ms`],
        ['Coefficient of Determination (R^2)', Number.isFinite(sc.rSquared) ? sc.rSquared.toFixed(5) : '-- (constant reference)'],
      ];
    }
  }

  const finiteStats = (vals: number[], digits: number, finalVal?: number | null): [string, string, string, string] => {
    const clean = vals.filter((v) => Number.isFinite(v));
    if (clean.length === 0) return ['--', '--', '--', '--'];
    const mn = Math.min(...clean);
    const mx = Math.max(...clean);
    const avg = clean.reduce((a, b) => a + b, 0) / clean.length;
    const fin = finalVal !== undefined && finalVal !== null && Number.isFinite(finalVal) ? finalVal : clean[clean.length - 1];
    return [mn.toFixed(digits), mx.toFixed(digits), avg.toFixed(digits), fin.toFixed(digits)];
  };

  if (summary && validSteps.length > 0) {
    const firstValid = validSteps[0];
    const lastValid = validSteps[validSteps.length - 1];
    const massKg = Number.isFinite(track.mass) && track.mass > 0 ? track.mass : 1.0;

    const snapRows = telemetrySnapshot?.validRows ?? [];
    const snapSummary = telemetrySnapshot?.summary ?? null;
    const relativeToOrigin = telemetrySnapshot ? telemetrySnapshot.originTareActive : (graphConfig.relativeToOrigin ?? true);
    const tareFrame0 = telemetrySnapshot ? telemetrySnapshot.origin.frame0 : firstValid.frame;
    const xs = snapRows.length > 0 ? snapRows.map((r) => r.xDisplay) : validSteps.map((s) => (relativeToOrigin ? s.x - firstValid.x : s.x));
    const ys = snapRows.length > 0 ? snapRows.map((r) => r.yDisplay) : validSteps.map((s) => (relativeToOrigin ? s.y - firstValid.y : s.y));
    const zs =
      snapRows.length > 0
        ? snapRows.map((r) => r.zDisplay).filter((v): v is number => v !== null && Number.isFinite(v))
        : validSteps
            .filter((s) => !s.isMonocularOnly && s.z !== undefined && Number.isFinite(s.z))
            .map((s) => (relativeToOrigin ? (s.z as number) - (firstValid.z ?? 0) : (s.z as number)));

    const vxs = snapRows.length > 0 ? snapRows.map((r) => r.vx).filter((v): v is number => v !== null && Number.isFinite(v)) : validSteps.map((s) => s.vx).filter((v): v is number => v !== undefined && Number.isFinite(v));
    const vys = snapRows.length > 0 ? snapRows.map((r) => r.vy).filter((v): v is number => v !== null && Number.isFinite(v)) : validSteps.map((s) => s.vy).filter((v): v is number => v !== undefined && Number.isFinite(v));
    const vzs = snapRows.length > 0 ? snapRows.map((r) => r.vz).filter((v): v is number => v !== null && Number.isFinite(v)) : validSteps.filter((s) => !s.isMonocularOnly).map((s) => s.vz).filter((v): v is number => v !== undefined && Number.isFinite(v));
    const vs = snapRows.length > 0 ? snapRows.map((r) => r.speed).filter((v): v is number => v !== null && Number.isFinite(v)) : validSteps.map((s) => s.v).filter((v): v is number => v !== undefined && Number.isFinite(v));

    const axs = snapRows.length > 0 ? snapRows.map((r) => r.ax).filter((v): v is number => v !== null && Number.isFinite(v)) : validSteps.map((s) => s.ax).filter((v): v is number => v !== undefined && Number.isFinite(v));
    const ays = snapRows.length > 0 ? snapRows.map((r) => r.ay).filter((v): v is number => v !== null && Number.isFinite(v)) : validSteps.map((s) => s.ay).filter((v): v is number => v !== undefined && Number.isFinite(v));
    const azs = snapRows.length > 0 ? snapRows.map((r) => r.az).filter((v): v is number => v !== null && Number.isFinite(v)) : validSteps.filter((s) => !s.isMonocularOnly).map((s) => s.az).filter((v): v is number => v !== undefined && Number.isFinite(v));
    const as = snapRows.length > 0 ? snapRows.map((r) => r.accelMag).filter((v): v is number => v !== null && Number.isFinite(v)) : validSteps.map((s) => s.a).filter((v): v is number => v !== undefined && Number.isFinite(v));
    const gForces = snapRows.length > 0 ? snapRows.map((r) => r.gForce).filter((v): v is number => v !== null && Number.isFinite(v)) : as.map((a) => Math.abs(a) / 9.80665);
    const machs = vs.map((v) => Math.abs(v) / localSoundSpeedMps);
    const kes = vs.map((v) => 0.5 * massKg * v * v);
    const lastSnap = snapRows.length > 0 ? snapRows[snapRows.length - 1] : null;
    const firstSnap = snapRows.length > 0 ? snapRows[0] : null;
    const isImuMode = telemetrySnapshot?.accelFrameMode === 'specific_force_imu';

    const pushRow = (label: string, stats: [string, string, string, string]) => {
      section4SummaryRows.push([label, stats[0], stats[1], stats[2], stats[3]]);
    };

    pushRow(relativeToOrigin ? 'dX Displacement (m)' : 'X Position (m)', finiteStats(xs, 4, lastSnap ? lastSnap.xDisplay : summary.finalPos.x));
    pushRow(relativeToOrigin ? 'dY Displacement (m)' : 'Y Position (m)', finiteStats(ys, 4, lastSnap ? lastSnap.yDisplay : summary.finalPos.y));
    if (is3D) {
      pushRow(
        relativeToOrigin ? 'dZ Displacement (m)' : 'Z Position (m)',
        finiteStats(zs, 4, lastSnap ? lastSnap.zDisplay : summary.finalPos.z)
      );
    }
    pushRow('Vx Velocity (m/s)', finiteStats(vxs, 3, lastSnap ? lastSnap.vx : lastValid.vx));
    pushRow('Vy Velocity (m/s)', finiteStats(vys, 3, lastSnap ? lastSnap.vy : lastValid.vy));
    if (is3D) {
      pushRow('Vz Velocity (m/s)', finiteStats(vzs, 3, lastSnap ? lastSnap.vz : (lastValid.isMonocularOnly ? null : lastValid.vz)));
    }
    pushRow('Resultant Speed |v| (m/s)', finiteStats(vs, 3, lastSnap ? lastSnap.speed : lastValid.v));
    pushRow(isImuMode ? 'Ax Specific Force (m/s^2)' : 'Ax Accel (m/s^2)', finiteStats(axs, 3, lastSnap ? lastSnap.ax : lastValid.ax));
    pushRow(isImuMode ? 'Ay Specific Force (m/s^2)' : 'Ay Accel (m/s^2)', finiteStats(ays, 3, lastSnap ? lastSnap.ay : lastValid.ay));
    if (is3D) {
      pushRow(isImuMode ? 'Az Specific Force (m/s^2)' : 'Az Accel (m/s^2)', finiteStats(azs, 3, lastSnap ? lastSnap.az : (lastValid.isMonocularOnly ? null : lastValid.az)));
    }
    pushRow(isImuMode ? 'IMU Specific Force |a-g| (m/s^2)' : 'Resultant Accel |a| (m/s^2)', finiteStats(as, 3, lastSnap ? lastSnap.accelMag : lastValid.a));
    const lastV = lastSnap ? lastSnap.speed : (typeof lastValid.v === 'number' && Number.isFinite(lastValid.v) ? lastValid.v : null);
    pushRow(isImuMode ? 'IMU Load Factor (G, a-g)' : 'Load Factor (G)', finiteStats(gForces, 3, lastSnap ? lastSnap.gForce : null));
    pushRow(
      `Mach Number (a = ${localSoundSpeedMps.toFixed(2)} m/s)`,
      finiteStats(machs, 3, lastV !== null ? Math.abs(lastV) / localSoundSpeedMps : null)
    );
    pushRow(`Kinetic Energy KE (J, m=${massKg.toFixed(2)} kg)`, finiteStats(kes, 2, lastV !== null ? 0.5 * massKg * lastV * lastV : null));

    // Table 4.2: Defense Drop-Test & Ballistic Performance Metrics
    const t0 = resolveStepEventTimeSec(firstValid);
    const tEnd = resolveStepEventTimeSec(lastValid);
    const initVStr = `${(snapSummary?.releaseSpeedMps ?? summary.releaseVelocity ?? firstValid.v ?? 0).toFixed(3)} m/s`;
    const termVStr = `${(snapSummary?.terminalSpeedMps ?? summary.terminalVelocity ?? lastValid.v ?? 0).toFixed(3)} m/s`;
    const initVx = firstSnap?.vx ?? firstValid.vx ?? 0;
    const initVy = firstSnap?.vy ?? firstValid.vy ?? 0;
    const firstVz = is3D ? (firstSnap?.vz ?? null) : null;
    const termVx = lastSnap?.vx ?? lastValid.vx ?? 0;
    const termVy = lastSnap?.vy ?? lastValid.vy ?? 0;
    const lastVz = is3D ? (lastSnap?.vz ?? null) : null;
    const initCompStr = `Vx=${initVx.toFixed(2)}, Vy=${initVy.toFixed(2)}${
      firstVz !== null ? `, Vz=${firstVz.toFixed(2)}` : ''
    } m/s`;
    const termCompStr = `Vx=${termVx.toFixed(2)}, Vy=${termVy.toFixed(2)}${
      lastVz !== null ? `, Vz=${lastVz.toFixed(2)}` : ''
    } m/s`;
    const qualityNote =
      (summary.rejectedStepCount ?? 0) > 0 || (summary.monocularStepCount ?? 0) > 0
        ? ` (${summary.rejectedStepCount ?? 0} rejected, ${summary.monocularStepCount ?? 0} monocular-only)`
        : ' (100% valid)';

    const activeGravAxis = snapSummary?.gravityAxis ?? resolvedGravity.axis;
    const activeDropDisp = snapSummary ? snapSummary.signedVerticalDispM : (resolvedGravity.axis === 'Z' && summary.displacementZ !== undefined ? summary.displacementZ : summary.displacementY);
    const activeDropMag = snapSummary ? snapSummary.dropHeightM : Math.abs(activeDropDisp);
    const activeVertAccel = snapSummary ? snapSummary.meanVerticalAccelMps2 : (resolvedGravity.axis === 'Z' && summary.meanAz !== undefined ? summary.meanAz : summary.meanAy);
    const activeDeltaPe = massKg * 9.80665 * activeDropMag;
    const dispXSigned = snapSummary ? snapSummary.displacementXM : summary.displacementX;
    const dispYSigned = snapSummary ? snapSummary.displacementYM : summary.displacementY;
    const dispZSigned = snapSummary ? snapSummary.displacementZM : (summary.displacementZ ?? null);
    const horizDriftM = snapSummary ? snapSummary.horizontalDriftM : Math.abs(dispXSigned);

    section4DropTestRows.push(
      ['Time of Flight / Observation Window', `${(snapSummary?.durationSec ?? summary.deltaTime).toFixed(4)} s (t0 = ${t0.toFixed(4)} s to t_end = ${tEnd.toFixed(4)} s)`],
      ['Valid Kinematic Samples', `${validSteps.length} of ${steps.length} frames${qualityNote}`],
      [
        'Coordinate & Accel Convention',
        telemetrySnapshot
          ? `${telemetrySnapshot.coordinateConvention.shortTag} | ${isImuMode ? 'IMU Specific Force (a - g)' : 'Kinematic Inertial (a)'}`
          : resolvedGravity.label,
      ],
      [
        'Vertical Drop / Elevation Excursion',
        `${activeDropMag.toFixed(4)} m [Axis ${activeGravAxis}: d${activeGravAxis} = ${activeDropDisp.toFixed(4)} m]`,
      ],
      [
        'Horizontal Drift & Axial Displacement',
        `Drift = ${horizDriftM.toFixed(4)} m | dX = ${dispXSigned.toFixed(4)} m, dY = ${dispYSigned.toFixed(4)} m${
          dispZSigned !== null ? `, dZ = ${dispZSigned.toFixed(4)} m` : ''
        }`,
      ],
      [
        'Total Path Distance s(t) & Net Displacement |dr|',
        `Path s = ${(snapSummary?.pathLengthM ?? summary.pathLength ?? summary.totalDisplacement).toFixed(4)} m | Net |dr| = ${(snapSummary?.netDisplacementM ?? summary.totalDisplacement).toFixed(4)} m`,
      ],
      [
        'Reference Origin Tare & Release Boundary',
        `${relativeToOrigin ? `t0 Tare ON (F#${tareFrame0}, x0=0, y0=0)` : 'World Axes (Untared)'} | ${
          resolveReleaseBoundaryMode(graphConfig) === 'rest_clamped'
            ? 'v(t0) = 0.000 m/s Stationary Release Enforced'
            : 'Free 2nd-Order Lagrange Initial Velocity'
        }`,
      ],
      ['Initial Release Velocity (t0)', `${initVStr} (${initCompStr})`],
      [
        'Mean Resultant Velocity (Overall)',
        `${(snapSummary?.meanSpeedMps ?? summary.meanVelocity).toFixed(3)} m/s (Avg |dr|/dt = ${(snapSummary?.avgVelocityMagMps ?? summary.totalDisplacement / Math.max(1e-9, summary.deltaTime)).toFixed(3)} m/s | Mean Vx=${(vxs.length ? vxs.reduce((a, b) => a + b, 0) / vxs.length : summary.meanVx).toFixed(2)}, Vy=${(vys.length ? vys.reduce((a, b) => a + b, 0) / vys.length : summary.meanVy).toFixed(2)}${
          is3D && vzs.length ? `, Vz=${(vzs.reduce((a, b) => a + b, 0) / vzs.length).toFixed(2)}` : ''
        } m/s)`,
      ],
      [
        'Peak Resultant Velocity',
        `${summary.maxVelocity.toFixed(3)} m/s${
          peakVelocityFrame !== null && peakVelocityTimeSec !== null
            ? ` at Frame ${peakVelocityFrame} (t = ${peakVelocityTimeSec.toFixed(4)} s)`
            : ''
        }`,
      ],
      ['Terminal / Impact Velocity (t_end)', `${termVStr} (${termCompStr})`],
      [
        'Flight-Path Angle (Release -> Terminal)',
        `${summary.initialAngleDeg.toFixed(2)} deg -> ${(summary.impactAngleDeg ?? summary.initialAngleDeg).toFixed(2)} deg`,
      ],
      [
        'Peak & Mean Load Factor (G)',
        `Peak = ${summary.maxGForce.toFixed(2)} G (${summary.maxAcceleration.toFixed(2)} m/s^2)${
          peakAccelFrame !== null ? ` at F${peakAccelFrame}` : ''
        } | Mean = ${(summary.meanAcceleration / 9.80665).toFixed(2)} G`,
      ],
      [
        'Measured Mean Vertical Accel vs. 1g',
        `A${resolvedGravity.axis.toLowerCase()} = ${activeVertAccel.toFixed(3)} m/s^2 [Axis ${resolvedGravity.axis}] (Ref g = 9.80665 m/s^2, |Delta| = ${Math.abs(Math.abs(activeVertAccel) - 9.80665).toFixed(3)} m/s^2)`,
      ],
      [
        ambientEnvironment ? 'Peak Mach Number (Local Cramer 1993)' : 'Peak Mach Number (Std. Atmosphere)',
        `Mach ${(summary.machNumber ?? summary.maxVelocity / localSoundSpeedMps).toFixed(3)} (a = ${localSoundSpeedMps.toFixed(2)} m/s)`,
      ],
      [
        'Kinetic Energy (Release / Peak / Terminal)',
        `${(0.5 * massKg * Math.pow(summary.releaseVelocity ?? firstValid.v ?? 0, 2)).toFixed(2)} J / ${(summary.peakKineticEnergy ?? 0).toFixed(2)} J / ${(summary.terminalKineticEnergy ?? 0).toFixed(2)} J`,
      ],
      [
        'Gravitational Potential Drop & Peak Momentum',
        `Delta PE (${resolvedGravity.axis}) = ${activeDeltaPe.toFixed(2)} J | Peak Momentum p = ${(summary.peakMomentum ?? massKg * summary.maxVelocity).toFixed(2)} kg*m/s`,
      ]
    );
  }

  const section4KinematicsParagraph = summary
    ? `The tracked body ("${track.name}", mass = ${track.mass.toFixed(3)} kg) achieved a peak resultant velocity of ${summary.maxVelocity.toFixed(3)} m/s${
        peakVelocityTimeSec !== null && peakVelocityFrame !== null
          ? ` at t = ${peakVelocityTimeSec.toFixed(4)} s (Frame ${peakVelocityFrame})`
          : ''
      } and a peak resultant acceleration of ${summary.maxAcceleration.toFixed(2)} m/s^2 (${summary.maxGForce.toFixed(2)} G)${
        peakAccelTimeSec !== null && peakAccelFrame !== null
          ? ` at t = ${peakAccelTimeSec.toFixed(4)} s (Frame ${peakAccelFrame})`
          : ''
      }. Across the ${summary.deltaTime.toFixed(4)} s observation window, total net displacement measured ${summary.totalDisplacement.toFixed(4)} m (path length L = ${(summary.pathLength ?? summary.totalDisplacement).toFixed(4)} m; dX = ${summary.displacementX.toFixed(4)} m, dY = ${summary.displacementY.toFixed(4)} m${
        summary.displacementZ !== undefined ? `, dZ = ${summary.displacementZ.toFixed(4)} m` : ''
      }), with a mean translational speed of ${summary.meanVelocity.toFixed(3)} m/s (terminal speed ${(summary.terminalVelocity ?? summary.meanVelocity).toFixed(3)} m/s, peak Mach ${(summary.machNumber ?? 0).toFixed(2)}) and mean kinetic energy of ${summary.kineticEnergy.toFixed(3)} J.`
    : 'Insufficient tracked coordinate samples to derive translational velocity and acceleration statistics.';

  // 4.3 6-DOF Attitude, Angular Rates, Angular Accelerations, Pose Uncertainty & Virtual Clearance Envelope
  let section4SixDofParagraph: string | null = null;
  let section4SixDofRows: string[][] | null = null;
  let section4ClearanceEnvelopeRows: string[][] | null = null;
  const hasSixDofAttitudeData =
    analysisMode === '6DOF' ||
    validSteps.some(
      (s) =>
        (typeof s.rollDeg === 'number' && Number.isFinite(s.rollDeg)) ||
        (typeof s.pitch === 'number' && Number.isFinite(s.pitch)) ||
        (typeof s.yaw === 'number' && Number.isFinite(s.yaw))
    );

  if (hasSixDofAttitudeData && validSteps.length > 0) {
    const rolls = validSteps.map((s) => s.rollDeg ?? s.roll ?? 0);
    const pitches = validSteps.map((s) => s.pitch ?? s.elevationDeg ?? 0);
    const yaws = validSteps.map((s) => s.yaw ?? s.azimuthDeg ?? 0);
    const rates = computeSixDofAngularRates(validSteps);
    const lastValid = validSteps[validSteps.length - 1];

    const reprojVals = validSteps
      .map((s) => s.reprojectionRMSE)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const sigmaPosVals = validSteps
      .map((s) =>
        typeof s.sigmaX === 'number' && typeof s.sigmaY === 'number' && typeof s.sigmaZ === 'number'
          ? Math.hypot(s.sigmaX, s.sigmaY, s.sigmaZ) * 1000
          : null
      )
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const sigmaAttVals = validSteps
      .map((s) =>
        typeof s.sigmaRoll === 'number' && typeof s.sigmaPitch === 'number' && typeof s.sigmaYaw === 'number'
          ? Math.max(Math.abs(s.sigmaRoll), Math.abs(s.sigmaPitch), Math.abs(s.sigmaYaw))
          : null
      )
      .filter((v): v is number => v !== null && Number.isFinite(v));

    section4SixDofRows = [
      ['Roll Attitude phi (deg)', ...finiteStats(rolls, 2, lastValid.rollDeg ?? lastValid.roll ?? 0)],
      ['Pitch Attitude theta (deg)', ...finiteStats(pitches, 2, lastValid.pitch ?? lastValid.elevationDeg ?? 0)],
      ['Yaw Attitude psi (deg)', ...finiteStats(yaws, 2, lastValid.yaw ?? lastValid.azimuthDeg ?? 0)],
      ['Roll Rate omega_phi (deg/s)', ...finiteStats(rates.rollRates, 2)],
      ['Pitch Rate omega_theta (deg/s)', ...finiteStats(rates.pitchRates, 2)],
      ['Yaw Rate omega_psi (deg/s)', ...finiteStats(rates.yawRates, 2)],
      ['Roll Accel alpha_phi (deg/s^2)', ...finiteStats(rates.rollAccels, 1)],
      ['Pitch Accel alpha_theta (deg/s^2)', ...finiteStats(rates.pitchAccels, 1)],
      ['Yaw Accel alpha_psi (deg/s^2)', ...finiteStats(rates.yawAccels, 1)],
    ];

    if (reprojVals.length > 0) {
      section4SixDofRows.push(['PnP Reprojection RMSE (px)', ...finiteStats(reprojVals, 3, lastValid.reprojectionRMSE)]);
    }
    if (sigmaPosVals.length > 0) {
      section4SixDofRows.push(['SE(3) 1-Sigma Pos. RSS (mm)', ...finiteStats(sigmaPosVals, 2)]);
    }
    if (sigmaAttVals.length > 0) {
      section4SixDofRows.push(['SE(3) 1-Sigma Max Att. (deg)', ...finiteStats(sigmaAttVals, 3)]);
    }

    // Build Per-Critical-Point Virtual Store-to-Pylon Clearance Envelope Table
    const vpEnvelopeMap = new Map<
      string,
      {
        name: string;
        minClrM: number;
        maxClrM: number;
        frame: number;
        timeSec: number;
        x: number;
        y: number;
        z: number;
      }
    >();
    for (const s of validSteps) {
      if (!s.virtualPoints) continue;
      const tSec = resolveStepEventTimeSec(s);
      for (const [vpKey, vp] of Object.entries(s.virtualPoints)) {
        const clr = resolveVirtualPointClearanceM(
          vp as { x: number; y: number; z: number; clearanceM?: number; clearanceMeters?: number }
        );
        if (clr === null) continue;
        const label = vp.name || vpKey;
        const existing = vpEnvelopeMap.get(vpKey);
        if (!existing) {
          vpEnvelopeMap.set(vpKey, {
            name: label,
            minClrM: clr,
            maxClrM: clr,
            frame: s.frame,
            timeSec: tSec,
            x: vp.x,
            y: vp.y,
            z: vp.z,
          });
        } else {
          if (clr < existing.minClrM) {
            existing.minClrM = clr;
            existing.frame = s.frame;
            existing.timeSec = tSec;
            existing.x = vp.x;
            existing.y = vp.y;
            existing.z = vp.z;
          }
          if (clr > existing.maxClrM) existing.maxClrM = clr;
        }
      }
    }
    if (vpEnvelopeMap.size > 0) {
      section4ClearanceEnvelopeRows = Array.from(vpEnvelopeMap.values())
        .sort((a, b) => a.minClrM - b.minClrM)
        .map((e) => [
          e.name,
          `${(e.minClrM * 1000).toFixed(1)} mm`,
          `${e.minClrM.toFixed(4)} m`,
          `F${e.frame} (${e.timeSec.toFixed(4)} s)`,
          `(${e.x.toFixed(3)}, ${e.y.toFixed(3)}, ${e.z.toFixed(3)}) m`,
        ]);
    }

    section4DropTestRows.push(
      [
        '6-DOF Peak Angular Rates (Roll / Pitch / Yaw)',
        `${rates.maxRollRate.toFixed(2)} / ${rates.maxPitchRate.toFixed(2)} / ${rates.maxYawRate.toFixed(2)} deg/s`,
      ],
      [
        '6-DOF Peak Angular Accel (Roll / Pitch / Yaw)',
        `${rates.maxRollAccel.toFixed(1)} / ${rates.maxPitchAccel.toFixed(1)} / ${rates.maxYawAccel.toFixed(1)} deg/s^2`,
      ]
    );
    if (reprojVals.length > 0) {
      const meanRmse = reprojVals.reduce((a, b) => a + b, 0) / reprojVals.length;
      section4DropTestRows.push([
        '6-DOF PnP Reprojection Residual (Mean / Max)',
        `${meanRmse.toFixed(3)} px / ${Math.max(...reprojVals).toFixed(3)} px`,
      ]);
    }
    if (minClr) {
      section4DropTestRows.push([
        'Minimum Store-to-Pylon Virtual Clearance',
        `${(minClr.value * 1000).toFixed(1)} mm (${minClr.value.toFixed(4)} m) at "${minClr.label}" on Frame ${minClr.frame}`,
      ]);
    }

    const rollMin = Math.min(...rolls);
    const rollMax = Math.max(...rolls);
    const pitchMin = Math.min(...pitches);
    const pitchMax = Math.max(...pitches);
    const yawMin = Math.min(...yaws);
    const yawMax = Math.max(...yaws);

    section4SixDofParagraph = `Rigid-body 6-DOF Euler orientation evaluated in the relative SE(3) frame "${graphConfig.referenceFrameMode || 'M_wrt_L'}" recorded Roll excursion from ${rollMin.toFixed(2)} deg to ${rollMax.toFixed(2)} deg (peak rate ${rates.maxRollRate.toFixed(1)} deg/s, peak accel ${rates.maxRollAccel.toFixed(1)} deg/s^2), Pitch from ${pitchMin.toFixed(2)} deg to ${pitchMax.toFixed(2)} deg (peak rate ${rates.maxPitchRate.toFixed(1)} deg/s, peak accel ${rates.maxPitchAccel.toFixed(1)} deg/s^2), and Yaw from ${yawMin.toFixed(2)} deg to ${yawMax.toFixed(2)} deg (peak rate ${rates.maxYawRate.toFixed(1)} deg/s).${
      reprojVals.length > 0
        ? ` Mean PnP fiducial reprojection residual measured ${(reprojVals.reduce((a, b) => a + b, 0) / reprojVals.length).toFixed(3)} px.`
        : ''
    }${
      minClr
        ? ` Virtual critical point clearance monitoring identified a minimum separation distance of ${minClr.value.toFixed(4)} m (${(minClr.value * 1000).toFixed(1)} mm) at "${minClr.label}" on Frame ${minClr.frame}.`
        : ' No virtual clearance violations were recorded across the separation envelope.'
    }`;
  }

  // Optional Multi-Track Comparison Summary when multiple tracks exist
  const section4MultiTrackRows: string[][] | null = (() => {
    if (!allTracks || allTracks.length <= 1) return null;
    const populated = allTracks.filter((t) => t.steps && t.steps.length > 0);
    if (populated.length <= 1) return null;
    return populated.map((t) => {
      const s = computeTrackSummary(t, fps, is3D, resolvedGravity.axis, localSoundSpeedMps);
      if (!s) {
        return [t.name, '0', '--', '--', '--', '--', '--'];
      }
      return [
        t.name + (t.id === track.id ? ' [Primary]' : ''),
        String(s.validStepCount ?? s.stepCount),
        `${s.deltaTime.toFixed(3)} s`,
        `${s.totalDisplacement.toFixed(3)} m`,
        `${s.maxVelocity.toFixed(2)} m/s`,
        `${(s.terminalVelocity ?? s.meanVelocity).toFixed(2)} m/s`,
        `${s.maxGForce.toFixed(2)} G`,
      ];
    });
  })();

  const section4PlotInterpretation = `The Publication-Light plots below depict the physical trajectory, multi-view spatial geometry, and kinematic response of "${track.name}" plotted on calibrated white-paper axes. All plotted series incorporate the active ${filterDesc} conditioning and reflect the NABL-141 expanded uncertainty U_95.45 = +/-${u9545MmStr} (k = ${kStr}, nu_eff = ${nuEffStr}).`;

  // Build Provenance, CSIR-NPL Traceability & IST Audit Trail Appendix
  const auditList = auditTrail ?? [];
  const auditVerification = verifyAuditTrailIntegrity(auditList);
  const traceabilityRows: string[][] = [];
  if (traceability) {
    const expiry = evaluateCertificateExpiry(traceability);
    traceabilityRows.push(
      ['Calibration Artifact', `${traceability.artifactName} (S/N: ${traceability.artifactSerialNumber})`],
      ['CSIR-NPL / NABL Certificate No.', `${traceability.certificateNumber} | Lab: ${traceability.issuingLaboratory}`],
      [
        'Calibration Validity Window',
        `Cal: ${traceability.calibrationDateIso} | Due: ${traceability.calibrationDueDateIso} | Test: ${traceability.testDateIso}`,
      ],
      [
        'Certificate Expiry Status',
        expiry.certificateExpired
          ? `EXPIRED (${expiry.daysPastExpiry} days overdue; max grade capped at Grade ${activeProfile.expiryCapGrade})`
          : `VALID (due ${traceability.calibrationDueDateIso})`,
      ],
      [
        'Certified Uncertainty & Nominal L0',
        `L0 = ${traceability.nominalLengthM.toFixed(4)} m at 20.0 deg C | U_cert = +/-${traceability.expandedUncertaintyMm.toFixed(3)} mm (k = ${traceability.coverageFactorK.toFixed(2)}) | Material: ${traceability.scaleBarMaterial}`,
      ]
    );
  }
  if (ambientEnvironment && ambientPhysics) {
    traceabilityRows.push(
      [
        'Ambient Range Conditions',
        `T = ${ambientEnvironment.ambientTempC.toFixed(2)} deg C (+/-${ambientEnvironment.tempUncertaintyHalfWidthC.toFixed(2)} deg C), P = ${ambientEnvironment.ambientPressureHpa.toFixed(2)} hPa, RH = ${ambientEnvironment.relativeHumidityPct.toFixed(1)}%`,
      ],
      [
        'Local Speed of Sound a(T, P, RH)',
        `${ambientPhysics.soundSpeedMps.toFixed(2)} m/s (Cramer 1993 / Davis 1992 moist-air model)`,
      ],
      [
        'Active Thermal Scale Correction',
        `alpha = ${(ambientPhysics.alphaPerDegC * 1e6).toFixed(2)} ppm/deg C | L_eff = ${ambientPhysics.effectiveLengthM.toFixed(6)} m (${ambientPhysics.thermalCorrectionMm >= 0 ? '+' : ''}${ambientPhysics.thermalCorrectionMm.toFixed(4)} mm, ${ambientPhysics.thermalCorrectionPpm >= 0 ? '+' : ''}${ambientPhysics.thermalCorrectionPpm.toFixed(1)} ppm) | u_dT = ${ambientPhysics.residualThermalStdUncertaintyMmPerM.toFixed(4)} mm/m`,
      ]
    );
  }

  const provenanceRows: string[][] = [];
  if (provenanceHashes?.cam1VideoSha256) {
    provenanceRows.push([
      `Camera 1 Media (${provenanceHashes.cam1VideoFilename || cam1File})`,
      provenanceHashes.cam1VideoSha256,
    ]);
  }
  if (provenanceHashes?.cam2VideoSha256) {
    provenanceRows.push([
      `Camera 2 Media (${provenanceHashes.cam2VideoFilename || 'Cam 2'})`,
      provenanceHashes.cam2VideoSha256,
    ]);
  }
  if (provenanceHashes?.projectCanonicalSha256) {
    provenanceRows.push(['Canonical Project State Digest', provenanceHashes.projectCanonicalSha256]);
  }
  if (provenanceHashes?.lastExportCsvSha256) {
    provenanceRows.push(['Last Certified CSV Digest', provenanceHashes.lastExportCsvSha256]);
  }
  if (provenanceHashes?.lastExportPdfSha256) {
    provenanceRows.push(['Previous Certified PDF Digest', provenanceHashes.lastExportPdfSha256]);
  }

  const auditRows: string[][] = auditList.map((e) => [
    String(e.seq),
    e.istTimestamp,
    e.analystId,
    e.category,
    e.summary,
    formatShortDigest(e.entryHashSha256),
  ]);

  const methodDeviationsStatement = formatIso17025MethodDeviations(errorReport, triangulation);

  return {
    analysisMode,
    analysisModeLabel,
    gravityAxis: resolvedGravity.axis,
    gravityAxisLabel: resolvedGravity.label,
    decisionRuleStatement: DECISION_RULE_17025_STATEMENT,
    softwareClassification: SOFTWARE_CLASSIFICATION_STATEMENT,
    testItemScopeStatement: ISO_17025_DISCLOSURES.testItemScopeStatement,
    nonPartialReproductionClause: ISO_17025_DISCLOSURES.nonPartialReproductionClause,
    methodDeviationsStatement,
    summary,
    errorReport,
    budgetBreakdown,
    dominantErrorSource,
    outlierFrames,
    peakVelocityFrame,
    peakVelocityTimeSec,
    peakAccelFrame,
    peakAccelTimeSec,
    peakPitchDeg,
    peakPitchFrame,
    minClearanceMeters: minClr?.value ?? null,
    minClearanceFrame: minClr?.frame ?? null,
    minClearanceLabel: minClr?.label ?? null,
    section1Paragraphs: [sec1P1, sec1P2],
    section1VerdictBanner: gradeHeadline,
    section2Paragraph,
    section2ConfigRows,
    section2TestArticleRows,
    section3CalibrationParagraph,
    section3ErrorBudgetParagraph,
    section3BudgetRows,
    section3RotationalBudgetRows,
    section4KinematicsParagraph,
    section4SummaryRows,
    section4TestConditionsRows,
    section4OfficialParameterRows,
    section4SensorAgreementRows,
    section4DropTestRows,
    section4SixDofParagraph,
    section4SixDofRows,
    section4ClearanceEnvelopeRows,
    section4MultiTrackRows,
    section4PlotInterpretation,
    telemetrySnapshot,
    soundSpeedMps: localSoundSpeedMps,
    activeProfileId: activeProfile.profileId,
    provenanceAppendix: {
      profileLabel: `${activeProfile.profileId} (${activeProfile.displayName}, v${activeProfile.version})`,
      traceabilityRows,
      provenanceRows,
      auditVerification,
      auditRows,
      certificateExpired: Boolean(errorReport.certificateExpired),
      certificateExpiryNotice: errorReport.certificateExpiryNotice ?? null,
    },
  };
}
