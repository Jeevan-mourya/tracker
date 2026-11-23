import {
  AnalysisErrorReport,
  AnalysisMode,
  Calibration,
  ClipSettings,
  CoordinateAxes,
  GraphConfig,
  MetrologyBudgetSource,
  PointStep,
  Track,
  TriangulationConfig,
} from '../types';
import type { UnifiedFrameMetadata } from '../video/unifiedFrameSource';
import { buildMetrologyAuditBudget } from './metrologyErrorEngine';
import {
  DEFAULT_GRAPH_CONFIG,
  deriveSixChannelSeries,
  formatSignMatrixSummary,
} from './sixChannelGraphing';
import { computeStereoTimeWindow, normalizeStereoSyncConfig, resolveEffectiveClipCam2 } from './stereoSync';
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

export interface DefenseReportConfig {
  documentTitle: string;
  testId: string;
  classification: string;
  revision: string;
  author: string;
  facility: string;
  reviewerName: string;
  testDate: string;
  /** Optional organization or custom running footer label (defaults to blank -> Test ID | Generated) */
  footerLabel?: string;
  analystNotes: string;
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
  section3CalibrationParagraph: string;
  section3ErrorBudgetParagraph: string;
  section3BudgetRows: string[][];
  section4KinematicsParagraph: string;
  section4SummaryRows: string[][];
  section4SixDofParagraph: string | null;
  section4SixDofRows: string[][] | null;
  section4PlotInterpretation: string;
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
    testId: `TRK-${today.replace(/-/g, '')}-01`,
    classification: 'UNCLASSIFIED // TECHNICAL REPORT',
    revision: 'Rev 1.0',
    author: 'Optical Metrology Analyst',
    facility: 'Optical Test Range Facility',
    reviewerName: 'Range Safety Officer',
    testDate: today,
    footerLabel: '',
    analystNotes: '',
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
 * Helper: extracts 6-DOF clearance distance (minimum virtual critical point distance or |Z|).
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
    if (s.virtualPoints && Object.keys(s.virtualPoints).length > 0) {
      for (const [vpKey, vp] of Object.entries(s.virtualPoints)) {
        const explicitClr = (vp as { clearanceMeters?: number }).clearanceMeters;
        const dist =
          explicitClr !== undefined && Number.isFinite(explicitClr)
            ? explicitClr
            : Math.hypot(vp.x, vp.y, vp.z);
        if (Number.isFinite(dist) && (!best || dist < best.value)) {
          best = { stepIndex: i, frame: s.frame, value: dist, label: vpKey };
        }
      }
    }
  }
  return best;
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
  let fillPass = 1;
  while (candidates.length < desiredCount && usedFrames.size < endF - startF + 1) {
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
}): SelectedTelemetryRow[] {
  const { steps, mode, sampleStride = 5, errorReport, analysisMode = '2D' } = params;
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
      let probe = 1;
      while (idxSet.size < Math.min(MAX_ROWS, steps.length) && probe < steps.length) {
        idxSet.add(probe);
        probe += Math.max(1, Math.floor(steps.length / MAX_ROWS));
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
  clip: ClipSettings;
  calibration: Calibration;
  axes: CoordinateAxes;
  analysisMode: AnalysisMode;
  triangulation?: TriangulationConfig;
  graphConfig?: GraphConfig;
  media?: ReportMediaSummary;
  frameMetaCam1?: UnifiedFrameMetadata | null;
  frameMetaCam2?: UnifiedFrameMetadata | null;
}): ReportNarrativePackage {
  const {
    track,
    clip,
    calibration,
    axes,
    analysisMode,
    triangulation,
    graphConfig = DEFAULT_GRAPH_CONFIG,
    media,
    frameMetaCam1,
    frameMetaCam2,
  } = params;

  const is3D = analysisMode === '3D' || analysisMode === '6DOF';
  const steps = track?.steps || [];
  const fps = Math.max(0.001, clip?.fps || 30);
  const summary = computeTrackSummary(track, fps, is3D);

  const analysisModeLabel =
    analysisMode === '6DOF'
      ? 'Monocular 6-DOF Store Separation Photogrammetry'
      : analysisMode === '3D'
      ? '3D Stereo Photogrammetry (11-Parameter DLT)'
      : '2D Planar Optical Kinematics';

  // Run certified metrology error engine on primary channel
  const primaryVar =
    graphConfig.varY || (analysisMode === '6DOF' ? 'z' : is3D ? 'z' : 'y');
  const normalizedCtxMode =
    analysisMode === '6DOF' ? '6dof' : analysisMode === '3D' ? '3d_stereo' : '2d';
  const { panel1ErrorReport: errorReport } = deriveSixChannelSeries(
    steps,
    { ...graphConfig, varY: primaryVar },
    true,
    {
      analysisMode: normalizedCtxMode,
      calibration,
      triangulation,
      fps,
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

  // Exact peak instants
  let peakVelocityFrame: number | null = null;
  let peakVelocityTimeSec: number | null = null;
  let bestV = -1;
  let peakAccelFrame: number | null = null;
  let peakAccelTimeSec: number | null = null;
  let bestA = -1;
  let peakPitchDeg: number | null = null;
  let peakPitchFrame: number | null = null;

  for (const s of steps) {
    if (s.v !== undefined && s.v !== null && Number.isFinite(s.v) && Math.abs(s.v) > bestV) {
      bestV = Math.abs(s.v);
      peakVelocityFrame = s.frame;
      peakVelocityTimeSec = s.time;
    }
    if (s.a !== undefined && s.a !== null && Number.isFinite(s.a) && Math.abs(s.a) > bestA) {
      bestA = Math.abs(s.a);
      peakAccelFrame = s.frame;
      peakAccelTimeSec = s.time;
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

  // ---------------- SECTION 1.0: EXECUTIVE SUMMARY & CERTIFICATION VERDICT ----------------
  const durationStr = summary ? `${summary.deltaTime.toFixed(4)} s` : '0.0000 s';
  const dispStr = summary ? `${summary.totalDisplacement.toFixed(4)} m` : '0.0000 m';
  const maxVStr = summary ? `${summary.maxVelocity.toFixed(3)} m/s` : '0.000 m/s';
  const peakVClause =
    peakVelocityFrame !== null && peakVelocityTimeSec !== null
      ? `reaching a peak resultant speed of ${maxVStr} at t = ${peakVelocityTimeSec.toFixed(4)} s (Frame ${peakVelocityFrame})`
      : `recording a peak resultant speed of ${maxVStr}`;

  const gradeHeadline = `Grade ${errorReport.metrologyGrade} (${errorReport.metrologyGradeLabel}) | Overall Accuracy: ${errorReport.overallAccuracyPct.toFixed(2)}% | Span-Normalized NRMSE: ${errorReport.rmsErrorPct.toFixed(3)}% | 2-Sigma Bound: +/-${errorReport.p95ErrorPct.toFixed(3)}%`;

  const sec1P1 =
    steps.length > 0
      ? `This technical report documents the quantitative optical trajectory analysis of "${track.name}" evaluated under ${analysisModeLabel}. Across ${steps.length} tracked frames spanning ${durationStr} (${clip.fps.toLocaleString()} fps sensor rate), the tracked body traversed a net spatial displacement of ${dispStr}, ${peakVClause}.${
          analysisMode === '6DOF' && peakPitchDeg !== null
            ? ` Peak angular pitch attitude reached ${peakPitchDeg.toFixed(2)} deg at Frame ${peakPitchFrame}.`
            : ''
        }`
      : `This technical report documents the optical metrology configuration for "${track.name}" under ${analysisModeLabel}. No tracked coordinate steps were recorded in the active track at the time of export.`;

  const sec1P2 = `Range Safety Metrology Certification evaluated the trajectory against RCC 253 / ITTC uncertainty standards, achieving an Overall Accuracy of ${errorReport.overallAccuracyPct.toFixed(2)}% with a Span-Normalized NRMSE of ${errorReport.rmsErrorPct.toFixed(3)}% and a 2-Sigma confidence bound of +/-${errorReport.p95ErrorPct.toFixed(3)}% (Classification: GRADE ${errorReport.metrologyGrade} - ${errorReport.metrologyGradeLabel}).${
    errorReport.worstFrameIndex >= 0
      ? ` Maximum instantaneous frame error occurred at Frame ${errorReport.worstFrameIndex} (${errorReport.maxErrorPct.toFixed(3)}%).`
      : ''
  }`;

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
    ['Signal Conditioning Filter', filterDesc],
    ['Coordinate & Sign Convention', `${graphConfig.coordConvention || 'NED_Z_DOWN'} | ${signSummary}`]
  );

  const section2Paragraph = `Optical imagery was acquired from "${cam1File}" (${cam1Fmt}, ${cam1Res}, ${cam1Depth}-bit sensor quantization) and analyzed across Frames ${clip.startFrame} through ${clip.endFrame} at a physical sensor rate of ${clip.fps.toLocaleString()} fps.${
    irigOriginIso
      ? ` Hardware IRIG-B timecode synchronization anchored physical test time t = 0 at epoch ${irigOriginIso}${
          irigResidualSec !== undefined && Number.isFinite(irigResidualSec)
            ? ` with a measured sub-frame alignment residual of ${(irigResidualSec * 1000).toFixed(4)} ms`
            : ''
        }.`
      : ''
  } Coordinate derivatives were processed using ${filterDesc} under the ${graphConfig.coordConvention || 'NED_Z_DOWN'} aerospace sign convention.`;

  // ---------------- SECTION 3.0: CALIBRATION & ERROR BUDGET ----------------
  let section3CalibrationParagraph: string;
  if (analysisMode === '3D' && triangulation) {
    const meanResMm = ((triangulation.meanResidualMeters ?? 0) * 1000).toFixed(3);
    section3CalibrationParagraph = `Spatial 3D reconstruction employed ${triangulation.method} stereo triangulation across a calibrated camera baseline of ${triangulation.baselineMeters.toFixed(3)} m and convergence angle of ${triangulation.convergenceAngleDeg.toFixed(2)} deg. Camera 1 and Camera 2 spatial scales were calibrated to ${triangulation.pixelsPerMeterCam1.toFixed(2)} px/m and ${triangulation.pixelsPerMeterCam2.toFixed(2)} px/m respectively, yielding a mean triangulation ray-skew residual of ${meanResMm} mm.${
      triangulation.dltCam1 && triangulation.dltCam2
        ? ' Full 11-parameter Hartley-normalized Direct Linear Transformation (DLT) projection matrices were active for both camera views.'
        : ''
    }`;
  } else if (analysisMode === '6DOF') {
    section3CalibrationParagraph = `Monocular 6-DOF pose estimation solved rigid-body translation and Euler attitude [Roll, Pitch, Yaw] via Levenberg-Marquardt Perspective-n-Point (PnP) optimization over surveyed Leica ACS fiducial groups (Aircraft A1-A6, Launcher L7-L14, Store/Missile M15-M29), followed by SE(3) relative frame transformation (${graphConfig.referenceFrameMode || 'M_wrt_L'}) to cancel camera vibration and mount jitter.`;
  } else {
    const worldLen = calibration.worldLength ?? 1.0;
    const ppm = calibration.pixelsPerMeter ?? calibration.scale ?? 1.0;
    const axisAngle = axes.angle ?? 0;
    section3CalibrationParagraph = `Planar metric calibration was established using a ${worldLen.toFixed(4)} m reference scale stick spanning ${Math.hypot(
      calibration.pointB.x - calibration.pointA.x,
      calibration.pointB.y - calibration.pointA.y
    ).toFixed(2)} pixels (${ppm.toFixed(2)} px/m). The Cartesian coordinate origin was placed at (${axes.origin.x.toFixed(1)}, ${axes.origin.y.toFixed(1)}) px with an axis tilt angle of ${axisAngle.toFixed(2)} deg.`;
  }

  const dominantText = dominantErrorSource
    ? `The dominant contributor to the root-sum-square (RSS) uncertainty budget was "${dominantErrorSource.sourceLabel || dominantErrorSource.name}", accounting for ${dominantErrorSource.sharePct.toFixed(1)}% of total variance (${dominantErrorSource.contributionPct.toFixed(3)}% relative error; ${dominantErrorSource.absoluteValueStr}).`
    : 'All uncertainty budget components remained within nominal optical tolerances.';

  const outlierText =
    outlierFrames.length > 0
      ? ` Statistical screening flagged ${outlierFrames.length} frame(s) exceeding the 2-Sigma envelope (Frames: ${outlierFrames.slice(0, 8).join(', ')}${outlierFrames.length > 8 ? ', ...' : ''}).`
      : ' Zero frames exceeded the 2-Sigma statistical outlier threshold.';

  const section3ErrorBudgetParagraph = `${dominantText} Across all ${errorReport.sampleCount} evaluated samples, span-normalized NRMSE measured ${errorReport.rmsErrorPct.toFixed(3)}% (absolute RMSE = ${errorReport.absoluteRMSE.toFixed(4)} ${errorReport.unit}, noise-bandwidth attenuation eta = ${errorReport.filterAttenuationFactor.toFixed(3)}). Worst-case instantaneous error occurred at Frame ${errorReport.worstFrameIndex} (MAX Error = ${errorReport.maxErrorPct.toFixed(3)}%).${outlierText}`;

  const section3BudgetRows: string[][] = budgetBreakdown.map((src) => [
    src.sourceLabel || src.name,
    `${src.contributionPct.toFixed(3)}%`,
    src.absoluteValueStr,
    `${src.sharePct.toFixed(1)}%`,
    src.description,
  ]);

  // ---------------- SECTION 4.0: QUANTITATIVE MOTION & KINEMATIC ANALYSIS ----------------
  const section4SummaryRows: string[][] = [];
  if (summary && steps.length > 0) {
    const xs = steps.map((s) => s.x);
    const ys = steps.map((s) => s.y);
    const vs = steps.map((s) => s.v ?? 0);
    const as = steps.map((s) => s.a ?? 0);
    const minOf = (arr: number[]) => Math.min(...arr);
    const maxOf = (arr: number[]) => Math.max(...arr);
    const meanOf = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);

    section4SummaryRows.push(
      [
        'X Position (m)',
        minOf(xs).toFixed(4),
        maxOf(xs).toFixed(4),
        meanOf(xs).toFixed(4),
        summary.finalPos.x.toFixed(4),
      ],
      [
        'Y Position (m)',
        minOf(ys).toFixed(4),
        maxOf(ys).toFixed(4),
        meanOf(ys).toFixed(4),
        summary.finalPos.y.toFixed(4),
      ]
    );
    if (is3D) {
      const zs = steps.map((s) => s.z ?? 0);
      section4SummaryRows.push([
        'Z Position (m)',
        minOf(zs).toFixed(4),
        maxOf(zs).toFixed(4),
        meanOf(zs).toFixed(4),
        (summary.finalPos.z ?? 0).toFixed(4),
      ]);
    }
    section4SummaryRows.push(
      [
        'Resultant Speed |v| (m/s)',
        minOf(vs).toFixed(3),
        maxOf(vs).toFixed(3),
        summary.meanVelocity.toFixed(3),
        (steps[steps.length - 1].v ?? 0).toFixed(3),
      ],
      [
        'Resultant Accel |a| (m/s^2)',
        minOf(as).toFixed(3),
        maxOf(as).toFixed(3),
        summary.meanAcceleration.toFixed(3),
        (steps[steps.length - 1].a ?? 0).toFixed(3),
      ],
      [
        'Peak Load Factor (G)',
        '0.00',
        summary.maxGForce.toFixed(2),
        (summary.meanAcceleration / 9.80665).toFixed(2),
        ((steps[steps.length - 1].a ?? 0) / 9.80665).toFixed(2),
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
      }. Across the ${summary.deltaTime.toFixed(4)} s observation window, total net displacement measured ${summary.totalDisplacement.toFixed(4)} m (dX = ${summary.displacementX.toFixed(4)} m, dY = ${summary.displacementY.toFixed(4)} m${
        summary.displacementZ !== undefined ? `, dZ = ${summary.displacementZ.toFixed(4)} m` : ''
      }), with a mean translational speed of ${summary.meanVelocity.toFixed(3)} m/s (estimated Mach ${(summary.machNumber ?? 0).toFixed(2)}) and mean kinetic energy of ${summary.kineticEnergy.toFixed(3)} J.`
    : 'Insufficient tracked coordinate samples to derive translational velocity and acceleration statistics.';

  // 4.2 6-DOF Attitude & Clearance (only populated when 6-DOF data is present)
  let section4SixDofParagraph: string | null = null;
  let section4SixDofRows: string[][] | null = null;
  if (analysisMode === '6DOF' && steps.length > 0) {
    const rolls = steps.map((s) => s.rollDeg ?? s.roll ?? 0);
    const pitches = steps.map((s) => s.pitch ?? s.elevationDeg ?? 0);
    const yaws = steps.map((s) => s.yaw ?? s.azimuthDeg ?? 0);
    const minOf = (arr: number[]) => Math.min(...arr);
    const maxOf = (arr: number[]) => Math.max(...arr);
    const meanOf = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);

    section4SixDofRows = [
      [
        'Roll Attitude (deg)',
        minOf(rolls).toFixed(2),
        maxOf(rolls).toFixed(2),
        meanOf(rolls).toFixed(2),
        (steps[steps.length - 1].rollDeg ?? steps[steps.length - 1].roll ?? 0).toFixed(2),
      ],
      [
        'Pitch Attitude (deg)',
        minOf(pitches).toFixed(2),
        maxOf(pitches).toFixed(2),
        meanOf(pitches).toFixed(2),
        (steps[steps.length - 1].pitch ?? steps[steps.length - 1].elevationDeg ?? 0).toFixed(2),
      ],
      [
        'Yaw Attitude (deg)',
        minOf(yaws).toFixed(2),
        maxOf(yaws).toFixed(2),
        meanOf(yaws).toFixed(2),
        (steps[steps.length - 1].yaw ?? steps[steps.length - 1].azimuthDeg ?? 0).toFixed(2),
      ],
    ];

    section4SixDofParagraph = `Rigid-body 6-DOF Euler orientation evaluated in the relative SE(3) frame "${graphConfig.referenceFrameMode || 'M_wrt_L'}" recorded Roll excursion from ${minOf(rolls).toFixed(2)} deg to ${maxOf(rolls).toFixed(2)} deg, Pitch from ${minOf(pitches).toFixed(2)} deg to ${maxOf(pitches).toFixed(2)} deg, and Yaw from ${minOf(yaws).toFixed(2)} deg to ${maxOf(yaws).toFixed(2)} deg.${
      minClr
        ? ` Virtual critical point clearance monitoring identified a minimum separation distance of ${minClr.value.toFixed(4)} m at "${minClr.label}" on Frame ${minClr.frame}.`
        : ' No virtual clearance violations were recorded across the separation envelope.'
    }`;
  }

  const section4PlotInterpretation = `The Publication-Light plots below depict the physical trajectory and kinematic response of "${track.name}" plotted on calibrated white-paper axes. All plotted series incorporate the active ${filterDesc} conditioning and reflect the certified +/-${errorReport.p95ErrorPct.toFixed(3)}% (2-Sigma) measurement confidence envelope.`;

  return {
    analysisMode,
    analysisModeLabel,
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
    section3CalibrationParagraph,
    section3ErrorBudgetParagraph,
    section3BudgetRows,
    section4KinematicsParagraph,
    section4SummaryRows,
    section4SixDofParagraph,
    section4SixDofRows,
    section4PlotInterpretation,
  };
}
