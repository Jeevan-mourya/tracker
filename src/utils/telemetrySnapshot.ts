/**
 * @module telemetrySnapshot
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard ISO 1151-1; SAE J211/1 (CFC 60/180/600/1000); NABL-141 Issue 04; IS/ISO/IEC 17025:2017 Cl. 7.8.2.1
 * @req REQ-GEO-005, REQ-GEO-006, REQ-MET-006
 * @determinism 100% Deterministic Single Source of Truth (Zero Duplicated Math; Zero Math.random())
 * @units Length: m | Time: s | Velocity: m/s | Accel: m/s^2 | Load: g | Angle: deg | Mass: kg | Energy: J
 */
import type {
  AccelFrameMode,
  AnalysisMode,
  Calibration,
  ClipSettings,
  CoordinateConventionConfig,
  CoordinateConventionPreset,
  GraphConfig,
  NormalizedScaleMode,
  PlotStyleMode,
  PlotVariable,
  PointStep,
  ReferenceSensorCsvDataset,
  ReleaseBoundaryMode,
  SaeCfcClass,
  SensorComparisonMetrics,
  SignalFilterConfig,
  TestProfileId,
  Track,
} from '../types';
import { computeSecondOrderDerivative1D } from './physics';
import {
  applyReleaseFromRestBoundary,
  applySaeJ211CfcFilter,
  applySavitzkyGolayFilter,
  applyZeroPhaseButterworthFilter,
  compareStepsChronologically,
  DEFAULT_GRAPH_CONFIG,
  getChannelPolaritySign,
  getStepEventTime,
  getStepUniqueKey,
  isChannelRectifiedPositive,
  isStepValidObservation,
  resolveReferenceStep,
  resolveReleaseBoundaryMode,
  resolveStepForReferenceFrame,
  unwrapAngleSequenceDeg,
} from './sixChannelGraphing';
export { applySaeJ211CfcFilter, resolveReleaseBoundaryMode };
import { resolveSoundSpeedMps } from './metrologicalTraceability';
import {
  resolveEffectiveCaptureFps,
  resolveEffectiveContainerFps,
} from './videoFramerateProbe';

export const STANDARD_GRAVITY_MPS2 = 9.80665;

/**
 * Builds a canonical CoordinateConventionConfig for a named preset or custom sign override.
 * World coordinates in the solver use standard right-handed physics frames (+X right/downrange,
 * +Y up in 2D or crossrange in 3D, +Z up in 3D/6-DOF). Applying (signX, signY, signZ) maps
 * world vectors cleanly into the operator's chosen aerospace or optical sign convention.
 */
export function buildCoordinateConventionPreset(
  preset: CoordinateConventionPreset,
  custom?: Partial<CoordinateConventionConfig>
): CoordinateConventionConfig {
  switch (preset) {
    case 'AEROSPACE_NED':
      return {
        preset: 'AEROSPACE_NED',
        signX: 1,
        signY: 1,
        signZ: -1,
        verticalAxis: 'Z',
        positiveDown: true,
        label: 'Aerospace NED (+X Downrange, +Y Right, +Z Down)',
        shortTag: 'NED (+X/+Y/+Z↓)',
      };
    case 'RANGE_ENU':
      return {
        preset: 'RANGE_ENU',
        signX: 1,
        signY: 1,
        signZ: 1,
        verticalAxis: 'Z',
        positiveDown: false,
        label: 'Range ENU (+X Downrange, +Y Crossrange, +Z Up)',
        shortTag: 'ENU (+X/+Y/+Z↑)',
      };
    case 'OPTICAL_2D_Y_DOWN':
      return {
        preset: 'OPTICAL_2D_Y_DOWN',
        signX: 1,
        signY: -1,
        signZ: 1,
        verticalAxis: 'Y',
        positiveDown: true,
        label: 'Optical 2D Y-Down (+X Right, +Y Downward)',
        shortTag: '2D Y-Down (+X/+Y↓)',
      };
    case 'OPTICAL_2D_Y_UP':
      return {
        preset: 'OPTICAL_2D_Y_UP',
        signX: 1,
        signY: 1,
        signZ: 1,
        verticalAxis: 'Y',
        positiveDown: false,
        label: 'Optical 2D Y-Up (+X Right, +Y Upward)',
        shortTag: '2D Y-Up (+X/+Y↑)',
      };
    case 'CUSTOM':
    default: {
      const signX: 1 | -1 = custom?.signX === -1 ? -1 : 1;
      const signY: 1 | -1 = custom?.signY === -1 ? -1 : 1;
      const signZ: 1 | -1 = custom?.signZ === -1 ? -1 : 1;
      const verticalAxis: 'Y' | 'Z' = custom?.verticalAxis === 'Y' ? 'Y' : 'Z';
      const positiveDown =
        typeof custom?.positiveDown === 'boolean'
          ? custom.positiveDown
          : verticalAxis === 'Z'
            ? signZ === -1
            : signY === -1;
      const sx = signX === 1 ? '+X' : '-X';
      const sy = signY === 1 ? '+Y' : '-Y';
      const sz = signZ === 1 ? '+Z' : '-Z';
      const vDir = positiveDown ? '↓' : '↑';
      return {
        preset: 'CUSTOM',
        signX,
        signY,
        signZ,
        verticalAxis,
        positiveDown,
        label: custom?.label ?? `Custom (${sx}, ${sy}, ${sz} | Drop Axis: ${verticalAxis}${vDir})`,
        shortTag: custom?.shortTag ?? `CUSTOM (${sx}/${sy}/${sz} ${verticalAxis}${vDir})`,
      };
    }
  }
}

/**
 * Resolves the active CoordinateConventionConfig from GraphConfig, maintaining full backward
 * compatibility with legacy ENU_Z_UP / NED_Z_DOWN + invertChannels / channelSignConfig setups.
 */
export function resolveCoordinateConventionConfig(
  graphConfig?: Partial<GraphConfig>,
  analysisMode: AnalysisMode = '2D',
  gravityAxis?: 'Y' | 'Z',
  has3D?: boolean
): CoordinateConventionConfig {
  const is3D = has3D ?? (analysisMode === '3D' || analysisMode === '6DOF');
  if (graphConfig?.coordinateConvention) {
    const cc = graphConfig.coordinateConvention;
    return cc.preset === 'CUSTOM'
      ? buildCoordinateConventionPreset('CUSTOM', cc)
      : buildCoordinateConventionPreset(cc.preset);
  }
  const legacy = graphConfig?.coordConvention ?? (is3D ? 'NED_Z_DOWN' : 'ENU_Z_UP');
  const invX: 1 | -1 =
    graphConfig?.invertChannels?.x || graphConfig?.channelSignConfig?.x?.multiplier === -1 ? -1 : 1;
  const invY: 1 | -1 =
    graphConfig?.invertChannels?.y || graphConfig?.channelSignConfig?.y?.multiplier === -1 ? -1 : 1;
  const invZ: 1 | -1 =
    graphConfig?.invertChannels?.z || graphConfig?.channelSignConfig?.z?.multiplier === -1 ? -1 : 1;

  if (is3D || gravityAxis === 'Z') {
    const baseSignZ: 1 | -1 = legacy === 'NED_Z_DOWN' ? -1 : 1;
    const effSignZ: 1 | -1 = (baseSignZ * invZ) as 1 | -1;
    if (invX === 1 && invY === 1 && invZ === 1) {
      return buildCoordinateConventionPreset(
        legacy === 'NED_Z_DOWN' ? 'AEROSPACE_NED' : 'RANGE_ENU'
      );
    }
    return buildCoordinateConventionPreset('CUSTOM', {
      signX: invX,
      signY: invY,
      signZ: effSignZ,
      verticalAxis: 'Z',
      positiveDown: effSignZ === -1,
    });
  }

  if (invX === 1 && invZ === 1) {
    return buildCoordinateConventionPreset(invY === -1 ? 'OPTICAL_2D_Y_DOWN' : 'OPTICAL_2D_Y_UP');
  }
  return buildCoordinateConventionPreset('CUSTOM', {
    signX: invX,
    signY: invY,
    signZ: invZ,
    verticalAxis: 'Y',
    positiveDown: invY === -1,
  });
}

/**
 * Produces a synchronized GraphConfig patch for one-click Test-Type Profiles
 * (Drop Test vs Ballistic vs 6-DOF Store Separation).
 */
export function buildTestProfileGraphPatch(
  profile: TestProfileId,
  analysisMode: AnalysisMode
): Partial<GraphConfig> {
  const is2D = analysisMode === '2D';
  if (profile === 'drop_test') {
    const conv = buildCoordinateConventionPreset(is2D ? 'OPTICAL_2D_Y_DOWN' : 'AEROSPACE_NED');
    return {
      testProfile: 'drop_test',
      accelFrameMode: 'kinematic',
      relativeToOrigin: true,
      useRelativeTime: true,
      releaseMode: 'rest_clamped',
      releaseFromRestAtT0: true,
      plotStyleMode: 'sensor',
      showTheoreticalFreeFallRef: true,
      coordinateConvention: conv,
      coordConvention: is2D ? 'ENU_Z_UP' : 'NED_Z_DOWN',
      invertChannels: { x: false, y: is2D, z: false, roll: false, pitch: false, yaw: false },
    };
  }
  if (profile === 'ballistic') {
    const conv = buildCoordinateConventionPreset(is2D ? 'OPTICAL_2D_Y_UP' : 'RANGE_ENU');
    return {
      testProfile: 'ballistic',
      accelFrameMode: 'kinematic',
      relativeToOrigin: true,
      useRelativeTime: true,
      releaseMode: 'free',
      releaseFromRestAtT0: false,
      plotStyleMode: 'sensor',
      showTheoreticalFreeFallRef: false,
      coordinateConvention: conv,
      coordConvention: 'ENU_Z_UP',
      invertChannels: { x: false, y: false, z: false, roll: false, pitch: false, yaw: false },
    };
  }
  const conv = buildCoordinateConventionPreset('AEROSPACE_NED');
  return {
    testProfile: 'six_dof',
    accelFrameMode: 'kinematic',
    relativeToOrigin: true,
    useRelativeTime: true,
    releaseMode: 'free',
    releaseFromRestAtT0: false,
    plotStyleMode: 'sensor',
    showTheoreticalFreeFallRef: false,
    coordinateConvention: conv,
    coordConvention: 'NED_Z_DOWN',
    invertChannels: { x: false, y: false, z: false, roll: false, pitch: false, yaw: false },
  };
}

export interface SnapshotFilterDiagnostics {
  filterType: SignalFilterConfig['type'];
  basisLabel: string;
  sampleRateHz: number;
  nyquistHz: number;
  requestedCutoffHz: number | null;
  effectiveCutoffHz: number | null;
  cfcClass: SaeCfcClass | null;
  windowSize: number | null;
  polyOrder: 2 | 3 | null;
  nyquistWarning: string | null;
}

export interface SnapshotStepRow {
  stepKey: string;
  frame: number;
  rawTimeSec: number;
  displayTimeSec: number;
  valid: boolean;
  isMonocularOnly: boolean;
  /** Raw global world coordinates (never shifted by origin tare) */
  xGlobal: number;
  yGlobal: number;
  zGlobal: number | null;
  /** Tared net displacement coordinates relative to (x0, y0, z0) obeying active CoordinateConventionConfig */
  dx: number;
  dy: number;
  dz: number | null;
  /** Display coordinates obeying active relativeToOrigin + CoordinateConventionConfig */
  xDisplay: number;
  yDisplay: number;
  zDisplay: number | null;
  /** Signed vertical drop / separation displacement along active verticalAxis obeying CoordinateConventionConfig */
  dropDepth: number;
  /** Horizontal drift distance perpendicular to active verticalAxis (|ΔX| in 2D, sqrt(ΔX²+ΔY²) in 3D) */
  horizontalDrift: number;
  /** Resultant net displacement from t0 |Δr(t)| (sign-invariant scalar) */
  displacementMag: number;
  /** Cumulative arc length traveled along path s(t) = Σ||Δr_i|| (sign-invariant scalar) */
  pathLength: number;
  /** Active (filtered or raw) kinematics obeying releaseMode + CoordinateConventionConfig + accelFrameMode */
  vx: number | null;
  vy: number | null;
  vz: number | null;
  speed: number | null;
  ax: number | null;
  ay: number | null;
  az: number | null;
  accelMag: number | null;
  gx: number | null;
  gy: number | null;
  gz: number | null;
  gForce: number | null;
  flightPathAngleDeg: number | null;
  headingAngleDeg: number | null;
  mach: number | null;
  kineticEnergy: number | null;
  potentialEnergy: number | null;
  totalEnergy: number | null;
  /** Optical - Reference Sensor residual at this sample (populated when Reference Sensor CSV is active) */
  sensorResidual: number | null;
  /** Parallel raw (unfiltered, 2nd-order differentiated) trace for faint overlay comparison */
  rawXDisplay: number;
  rawYDisplay: number;
  rawZDisplay: number | null;
  rawDropDepth: number;
  rawDisplacementMag: number;
  rawPathLength: number;
  rawVx: number | null;
  rawVy: number | null;
  rawVz: number | null;
  rawSpeed: number | null;
  rawAx: number | null;
  rawAy: number | null;
  rawAz: number | null;
  rawAccelMag: number | null;
  rawGx: number | null;
  rawGy: number | null;
  rawGz: number | null;
  rawGForce: number | null;
  /** Optional 6-DOF attitude channels */
  roll: number | null;
  pitch: number | null;
  yaw: number | null;
  /** Boundary and milestone flags for table/PDF audit traceability */
  boundaryFlags: string[];
  /** PointStep with active conditioned + boundary-resolved values (for legacy consumers) */
  activeStep: PointStep;
  /** PointStep with raw 2nd-order differentiated values */
  rawStep: PointStep;
}

export interface SnapshotParameterRow {
  id: string;
  label: string;
  unit: string;
  category: 'position' | 'velocity' | 'acceleration' | 'dynamics' | 'attitude';
  highlight?: boolean;
  initial: number | null;
  mean: number | null;
  rms: number | null;
  min: number | null;
  minTimeSec: number | null;
  minFrame: number | null;
  peak: number | null;
  peakTimeSec: number | null;
  peakFrame: number | null;
  terminal: number | null;
  netDelta: number | null;
  basis: string;
  decimals: number;
}

export interface TelemetryRunSummary {
  trackName: string;
  massKg: number;
  validCount: number;
  totalCount: number;
  is3D: boolean;
  gravityAxis: 'Y' | 'Z';
  coordinateConvention: CoordinateConventionConfig;
  accelFrameMode: AccelFrameMode;
  originTareActive: boolean;
  relativeTimeActive: boolean;
  releaseMode: ReleaseBoundaryMode;
  releaseFromRestActive: boolean;
  t0Frame: number;
  t0TimeSec: number;
  tEndFrame: number;
  tEndTimeSec: number;
  durationSec: number;
  /** Vertical drop height |Δy| or |Δz| over [t0, t_end] */
  dropHeightM: number;
  /** Signed vertical displacement obeying active CoordinateConventionConfig */
  signedVerticalDispM: number;
  /** Horizontal drift perpendicular to verticalAxis over [t0, t_end] */
  horizontalDriftM: number;
  /** Signed net displacement vector components Δx, Δy, Δz obeying active CoordinateConventionConfig */
  displacementXM: number;
  displacementYM: number;
  displacementZM: number | null;
  netDisplacementM: number;
  /** Cumulative path distance s = Σ||Δr_i|| (distinct from net displacement |Δr|) */
  pathLengthM: number;
  /** Initial velocity magnitude at t0 */
  releaseSpeedMps: number;
  /** Raw un-clamped 1st-step boundary speed at t0 (for Free vs Rest-Clamped diagnostic badge) */
  firstStepRawSpeedMps: number | null;
  /** Average Velocity Magnitude = |Δr| / Δt (distinct from Mean Speed) */
  avgVelocityMagMps: number;
  /** Mean Speed = mean(|v_i|) across valid frames */
  meanSpeedMps: number;
  /** Path-integrated Mean Speed = s / Δt */
  pathMeanSpeedMps: number;
  /** Peak Speed @ (t, frame) */
  peakSpeedMps: number;
  peakSpeedTimeSec: number | null;
  peakSpeedFrame: number | null;
  /** Terminal Speed at final sample + configurable impact-window mean */
  terminalSpeedMps: number;
  terminalWindowSamples: number;
  terminalWindowMeanSpeedMps: number;
  /** Resultant acceleration, RMS acceleration, and Peak G-load (respecting accelFrameMode) */
  peakAccelMps2: number;
  peakGForce: number;
  peakAccelTimeSec: number | null;
  peakAccelFrame: number | null;
  meanAccelMps2: number;
  rmsAccelMps2: number;
  meanVerticalAccelMps2: number;
  /** Estimated 1-sigma velocity uncertainty from pixel click jitter (± m/s) */
  velocityJitterUncertaintyMps: number | null;
  /** Estimated 1-sigma position jitter in meters */
  positionJitterUncertaintyM: number | null;
  soundSpeedMps: number;
  peakMach: number;
  releaseKeJ: number;
  meanKeJ: number;
  peakKeJ: number;
  terminalKeJ: number;
  deltaPeJ: number;
  filterBasisLabel: string;
  nyquistWarning: string | null;
  rows: SnapshotParameterRow[];
}

export interface TelemetryRunSnapshot {
  trackId: string;
  trackName: string;
  analysisMode: AnalysisMode;
  /** True high-speed capture sensor frame rate (Hz) used for kinematics & Nyquist/CFC */
  fps: number;
  /** Container playback frame rate (Hz) used strictly for video transport seeking (null if identical/unspecified) */
  playbackFps: number | null;
  scalePxPerMeter: number | null;
  mmPerPixel: number | null;
  coordConvention: 'ENU_Z_UP' | 'NED_Z_DOWN';
  coordinateConvention: CoordinateConventionConfig;
  accelFrameMode: AccelFrameMode;
  testProfile: TestProfileId;
  showTheoreticalFreeFallRef: boolean;
  plotStyleMode: PlotStyleMode;
  normalizedScaleMode: NormalizedScaleMode;
  showRawOverlay: boolean;
  originTareActive: boolean;
  relativeTimeActive: boolean;
  releaseMode: ReleaseBoundaryMode;
  firstStepRawSpeedMps: number | null;
  origin: {
    x0: number;
    y0: number;
    z0: number;
    t0: number;
    frame0: number;
  };
  filter: SnapshotFilterDiagnostics;
  /** Chronological steps in active mode (for plotting, tables, CSV, PDF) */
  activeSteps: PointStep[];
  /** Chronological steps in raw unfiltered mode (for faint raw overlay) */
  rawSteps: PointStep[];
  /** Unified per-sample rows containing BOTH raw global, tared, active, and raw overlay values */
  rows: SnapshotStepRow[];
  /** Valid-only rows (valid === true) */
  validRows: SnapshotStepRow[];
  /** Consolidated run summary (single source of truth for UI Summary Tab, TSV, CSV, and PDF) */
  summary: TelemetryRunSummary;
  /** Optional onboard reference sensor CSV comparison metrics */
  sensorComparison: SensorComparisonMetrics | null;
  /** Deterministic hexadecimal fingerprint for 1:1 parity auditing across UI, CSV, and PDF */
  snapshotHash: string;
}

export interface BuildTelemetrySnapshotParams {
  track: Track | null | undefined;
  graphConfig?: GraphConfig;
  analysisMode?: AnalysisMode;
  clip?: Partial<ClipSettings> | null;
  calibration?: Partial<Calibration> | null;
  gravityAxis?: 'Y' | 'Z';
  soundSpeedMps?: number;
  referenceSensor?: ReferenceSensorCsvDataset | null;
}

/**
 * Evaluates and applies the active SignalFilterConfig to a 1D array with Nyquist safety checking.
 */
export function applyConfiguredSignalFilter1D(
  values: number[],
  sampleRateHz: number,
  filterConfig?: SignalFilterConfig
): {
  filtered: number[];
  diagnostics: SnapshotFilterDiagnostics;
} {
  const nyquistHz = sampleRateHz > 0 ? 0.5 * sampleRateHz : 0;
  const type = filterConfig?.type ?? 'raw';

  if (type === 'raw' || !filterConfig) {
    return {
      filtered: [...values],
      diagnostics: {
        filterType: 'raw',
        basisLabel: 'Raw',
        sampleRateHz,
        nyquistHz,
        requestedCutoffHz: null,
        effectiveCutoffHz: null,
        cfcClass: null,
        windowSize: null,
        polyOrder: null,
        nyquistWarning: null,
      },
    };
  }

  if (type === 'savgol') {
    const windowSize = Math.max(5, (filterConfig.windowSize || 7) | 1);
    const polyOrder: 2 | 3 = filterConfig.polyOrder === 3 ? 3 : 2;
    const filtered = applySavitzkyGolayFilter(values, windowSize, polyOrder);
    return {
      filtered,
      diagnostics: {
        filterType: 'savgol',
        basisLabel: `SG(${windowSize},p${polyOrder})`,
        sampleRateHz,
        nyquistHz,
        requestedCutoffHz: null,
        effectiveCutoffHz: null,
        cfcClass: null,
        windowSize,
        polyOrder,
        nyquistWarning: null,
      },
    };
  }

  if (type === 'cfc_j211') {
    const cfcClass: SaeCfcClass = filterConfig.cfcClass ?? 60;
    const res = applySaeJ211CfcFilter(values, sampleRateHz, cfcClass);
    return {
      filtered: res.filtered,
      diagnostics: {
        filterType: 'cfc_j211',
        basisLabel: `CFC ${cfcClass}`,
        sampleRateHz,
        nyquistHz,
        requestedCutoffHz: res.requestedCutoffHz,
        effectiveCutoffHz: res.effectiveCutoffHz,
        cfcClass,
        windowSize: null,
        polyOrder: null,
        nyquistWarning: res.nyquistWarning,
      },
    };
  }

  // 'butterworth' or 'butterworth_zp' (4th-order zero-phase forward-backward Butterworth)
  const requestedCutoffHz = Math.max(0.1, filterConfig.cutoffHz || 45);
  const maxSafeCutoffHz = sampleRateHz > 0 ? 0.45 * sampleRateHz : requestedCutoffHz;
  let nyquistWarning: string | null = null;
  let effectiveCutoffHz = requestedCutoffHz;
  if (sampleRateHz > 0 && requestedCutoffHz >= nyquistHz) {
    nyquistWarning = `Requested Butterworth cutoff (${requestedCutoffHz.toFixed(1)} Hz) exceeds Nyquist (${nyquistHz.toFixed(1)} Hz @ ${sampleRateHz.toFixed(1)} Hz). Clamped safely to ${maxSafeCutoffHz.toFixed(1)} Hz.`;
    effectiveCutoffHz = maxSafeCutoffHz;
  }

  const filtered = applyZeroPhaseButterworthFilter(values, sampleRateHz, effectiveCutoffHz);
  return {
    filtered,
    diagnostics: {
      filterType: type,
      basisLabel: `BW-ZP ${effectiveCutoffHz.toFixed(0)}Hz`,
      sampleRateHz,
      nyquistHz,
      requestedCutoffHz,
      effectiveCutoffHz,
      cfcClass: null,
      windowSize: null,
      polyOrder: null,
      nyquistWarning,
    },
  };
}

function hasTriangulatedDepth(s: PointStep): boolean {
  return (
    !s.isMonocularOnly &&
    !s.rejected &&
    s.valid !== false &&
    s.tracking?.status !== 'occluded' &&
    s.tracking?.status !== 'failed' &&
    s.z !== undefined &&
    s.z !== null &&
    Number.isFinite(s.z)
  );
}

/**
 * Computes consistent 2nd-order derivatives (velocity, acceleration, Mach, G-force, KE)
 * independently across contiguous valid observation segments so occluded/NaN gaps never
 * poison valid neighbors or create false cross-gap secant derivatives.
 */
function differentiateStepsSecondOrder(
  baseSteps: PointStep[],
  massKg: number,
  localSoundSpeed: number
): PointStep[] {
  const result = baseSteps.map((s) => ({ ...s }));
  const n = result.length;
  if (n === 0) return result;

  // Explicitly clear derived kinematics on invalid/occluded steps so stale values never persist
  for (let i = 0; i < n; i++) {
    if (!isStepValidObservation(result[i])) {
      result[i].vx = null;
      result[i].vy = null;
      result[i].vz = null;
      result[i].v = null;
      result[i].ax = null;
      result[i].ay = null;
      result[i].az = null;
      result[i].a = null;
      result[i].gForce = null;
      result[i].machNumber = null;
      result[i].kineticEnergy = null;
      result[i].potentialEnergy = null;
      result[i].totalEnergy = null;
    }
  }

  // Split into contiguous valid segments (breaking at every occluded/rejected/NaN index)
  let segStart = 0;
  while (segStart < n) {
    if (!isStepValidObservation(result[segStart])) {
      segStart++;
      continue;
    }
    let segEnd = segStart;
    while (segEnd + 1 < n && isStepValidObservation(result[segEnd + 1])) {
      segEnd++;
    }

    const segIndices: number[] = [];
    for (let i = segStart; i <= segEnd; i++) {
      segIndices.push(i);
    }
    const m = segIndices.length;
    const times = segIndices.map((idx) => getStepEventTime(result[idx]));
    const xs = segIndices.map((idx) => result[idx].x);
    const ys = segIndices.map((idx) => result[idx].y);

    const vxs = computeSecondOrderDerivative1D(times, xs);
    const vys = computeSecondOrderDerivative1D(times, ys);

    // Differentiate Z only along contiguous triangulated depth runs inside this valid segment
    const vzByPos = new Array<number | null>(m).fill(null);
    let runStart = 0;
    while (runStart < m) {
      if (!hasTriangulatedDepth(result[segIndices[runStart]])) {
        runStart++;
        continue;
      }
      let runEnd = runStart;
      while (runEnd + 1 < m && hasTriangulatedDepth(result[segIndices[runEnd + 1]])) {
        runEnd++;
      }
      const runTimes: number[] = [];
      const runZs: number[] = [];
      for (let k = runStart; k <= runEnd; k++) {
        runTimes.push(times[k]);
        runZs.push(result[segIndices[k]].z as number);
      }
      const runVzs = computeSecondOrderDerivative1D(runTimes, runZs);
      for (let k = runStart; k <= runEnd; k++) {
        vzByPos[k] = runVzs[k - runStart];
      }
      runStart = runEnd + 1;
    }

    for (let k = 0; k < m; k++) {
      const idx = segIndices[k];
      const vx = vxs[k];
      const vy = vys[k];
      const vz = vzByPos[k];
      result[idx].vx = vx;
      result[idx].vy = vy;
      result[idx].vz = vz;
      if (vx !== null && vy !== null) {
        const spd = vz !== null ? Math.hypot(vx, vy, vz) : Math.hypot(vx, vy);
        result[idx].v = spd;
        result[idx].machNumber = spd / localSoundSpeed;
        const ke = 0.5 * massKg * spd * spd;
        const pe = massKg * STANDARD_GRAVITY_MPS2 * result[idx].y;
        result[idx].kineticEnergy = ke;
        result[idx].potentialEnergy = pe;
        result[idx].totalEnergy = ke + pe;
      } else {
        result[idx].v = null;
        result[idx].machNumber = null;
      }
    }

    // 2nd-order derivative of velocity -> acceleration inside this contiguous segment
    const validVxNums = vxs.map((v) => (v !== null && Number.isFinite(v) ? v : Number.NaN));
    const validVyNums = vys.map((v) => (v !== null && Number.isFinite(v) ? v : Number.NaN));
    const axs =
      m >= 3 ? computeSecondOrderDerivative1D(times, validVxNums) : new Array<number | null>(m).fill(null);
    const ays =
      m >= 3 ? computeSecondOrderDerivative1D(times, validVyNums) : new Array<number | null>(m).fill(null);

    const azByPos = new Array<number | null>(m).fill(null);
    runStart = 0;
    while (runStart < m) {
      if (vzByPos[runStart] === null) {
        runStart++;
        continue;
      }
      let runEnd = runStart;
      while (runEnd + 1 < m && vzByPos[runEnd + 1] !== null) {
        runEnd++;
      }
      if (runEnd - runStart + 1 >= 3) {
        const runTimes: number[] = [];
        const runVzs: number[] = [];
        for (let k = runStart; k <= runEnd; k++) {
          runTimes.push(times[k]);
          runVzs.push(vzByPos[k] as number);
        }
        const runAzs = computeSecondOrderDerivative1D(runTimes, runVzs);
        for (let k = runStart; k <= runEnd; k++) {
          azByPos[k] = runAzs[k - runStart];
        }
      }
      runStart = runEnd + 1;
    }

    for (let k = 0; k < m; k++) {
      const idx = segIndices[k];
      const ax = axs[k];
      const ay = ays[k];
      const az = azByPos[k];
      result[idx].ax = ax;
      result[idx].ay = ay;
      result[idx].az = az;
      if (ax !== null && ay !== null) {
        const acc = az !== null ? Math.hypot(ax, ay, az) : Math.hypot(ax, ay);
        result[idx].a = acc;
        result[idx].gForce = acc / STANDARD_GRAVITY_MPS2;
      } else {
        result[idx].a = null;
        result[idx].gForce = null;
      }
    }

    segStart = segEnd + 1;
  }

  return result;
}

/**
 * Delegates directly to the canonical spike-free rest_clamped boundary solver in sixChannelGraphing.ts
 * while returning the resolved reference step key for boundary badge tagging.
 */
export function applySpikeFreeRestClampedBoundary(
  steps: PointStep[],
  referenceFrameT0?: number | null,
  soundSpeedMps?: number
): { steps: PointStep[]; refStepKey: string | null } {
  const bounded = applyReleaseFromRestBoundary(steps, referenceFrameT0, soundSpeedMps);
  const refStep = resolveReferenceStep(bounded, referenceFrameT0);
  return {
    steps: bounded,
    refStepKey: refStep ? getStepUniqueKey(refStep) : null,
  };
}

interface SampleEntry {
  value: number;
  timeSec: number;
  frame: number;
}

function buildSnapshotParameterRow(
  meta: {
    id: string;
    label: string;
    unit: string;
    category: SnapshotParameterRow['category'];
    decimals: number;
    basis: string;
    highlight?: boolean;
  },
  samples: SampleEntry[]
): SnapshotParameterRow {
  if (samples.length === 0) {
    return {
      ...meta,
      initial: null,
      mean: null,
      rms: null,
      min: null,
      minTimeSec: null,
      minFrame: null,
      peak: null,
      peakTimeSec: null,
      peakFrame: null,
      terminal: null,
      netDelta: null,
    };
  }

  let sum = 0;
  let sumSq = 0;
  let minSample = samples[0];
  let maxSample = samples[0];

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sum += s.value;
    sumSq += s.value * s.value;
    if (s.value < minSample.value) minSample = s;
    if (s.value > maxSample.value) maxSample = s;
  }

  const first = samples[0].value;
  const last = samples[samples.length - 1].value;

  return {
    ...meta,
    initial: first,
    mean: sum / samples.length,
    rms: Math.sqrt(sumSq / samples.length),
    min: minSample.value,
    minTimeSec: minSample.timeSec,
    minFrame: minSample.frame,
    peak: maxSample.value,
    peakTimeSec: maxSample.timeSec,
    peakFrame: maxSample.frame,
    terminal: last,
    netDelta: last - first,
  };
}

/**
 * Deterministic 32-bit FNV-1a hexadecimal fingerprint for cross-surface telemetry parity verification.
 */
function computeDeterministicFingerprint(payload: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < payload.length; i++) {
    const c = payload.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const p2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `SNP-${p1}${p2}`.toUpperCase();
}

/**
 * Parses an onboard reference sensor CSV / TSV text into numeric columns with auto-detected
 * delimiter (comma, tab, semicolon) and intelligent default column mapping.
 */
export function parseReferenceSensorCsv(
  csvText: string,
  name: string = 'Reference Sensor CSV',
  defaultTargetChannel: PlotVariable = 'v'
): ReferenceSensorCsvDataset | null {
  const rawLines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('//'));

  if (rawLines.length < 2) return null;

  // Detect delimiter from header line
  const headerLine = rawLines[0];
  const commaCount = (headerLine.match(/,/g) || []).length;
  const tabCount = (headerLine.match(/\t/g) || []).length;
  const semiCount = (headerLine.match(/;/g) || []).length;
  const delimiter = tabCount >= commaCount && tabCount >= semiCount && tabCount > 0
    ? '\t'
    : semiCount > commaCount && semiCount > 0
      ? ';'
      : ',';

  const splitLine = (line: string): string[] =>
    line.split(delimiter).map((cell) => cell.trim().replace(/^["']|["']$/g, ''));

  const firstCells = splitLine(rawLines[0]);
  const firstRowIsNumeric = firstCells.every((c) => c.length > 0 && Number.isFinite(Number(c)));
  const headers = firstRowIsNumeric
    ? firstCells.map((_, i) => (i === 0 ? 'time_s' : `ch_${i}`))
    : firstCells.map((h, i) => (h.length > 0 ? h : `col_${i}`));
  const dataStartIdx = firstRowIsNumeric ? 0 : 1;

  const rows: Array<Record<string, number>> = [];
  for (let i = dataStartIdx; i < rawLines.length; i++) {
    const cells = splitLine(rawLines[i]);
    if (cells.length < 2) continue;
    const rec: Record<string, number> = {};
    let hasNumeric = false;
    for (let c = 0; c < headers.length && c < cells.length; c++) {
      const val = Number(cells[c]);
      if (Number.isFinite(val)) {
        rec[headers[c]] = val;
        hasNumeric = true;
      }
    }
    if (hasNumeric) rows.push(rec);
  }

  if (rows.length < 2) return null;

  const findHeader = (patterns: RegExp[]): string | null => {
    for (const p of patterns) {
      const found = headers.find((h) => p.test(h));
      if (found) return found;
    }
    return null;
  };

  const timeCol =
    findHeader([/^t$/i, /time/i, /sec/i, /timestamp/i, /dt/i]) ?? headers[0];
  const nonTimeHeaders = headers.filter((h) => h !== timeCol);
  const valueCol =
    findHeader([/speed|vel|^v$|vy|vx|accel|^a$|g_?load|disp|pos|^y$|^x$/i]) ??
    nonTimeHeaders[0] ??
    headers[Math.min(1, headers.length - 1)];

  // Guess target channel & unit from value column name
  let targetChannel: PlotVariable = defaultTargetChannel;
  let unit = 'm/s';
  const low = valueCol.toLowerCase();
  if (/g_?load|gforce|\(g\)|\bg\b/.test(low)) {
    targetChannel = 'gForce';
    unit = 'g';
  } else if (/accel|^a$|ay|ax|az|m\/s2|m\/s\^2/.test(low)) {
    targetChannel = low.includes('ay') ? 'ay' : low.includes('ax') ? 'ax' : 'a';
    unit = 'm/s²';
  } else if (/disp|pos|height|alt|^y$|^x$|^z$|range/.test(low)) {
    targetChannel = low.includes('x') ? 'x' : low.includes('y') ? 'y' : 'slantRange';
    unit = 'm';
  } else if (/vel|speed|^v$|vy|vx|vz/.test(low)) {
    targetChannel = low.includes('vy') ? 'vy' : low.includes('vx') ? 'vx' : 'v';
    unit = 'm/s';
  }

  return {
    id: computeDeterministicFingerprint(`${name}:${rows.length}:${headers.join(',')}`),
    name,
    rawCsvText: csvText,
    headers,
    rows,
    timeOffsetSec: 0,
    columnMap: {
      timeCol,
      valueCol,
      targetChannel,
      unit,
      scaleFactor: 1,
    },
    active: true,
  };
}

/**
 * Extracts a single channel's numeric value from a SnapshotStepRow for plotting & sensor comparison.
 */
export function extractSnapshotRowChannelValue(
  row: SnapshotStepRow,
  channel: PlotVariable,
  useRaw: boolean = false
): number | null {
  switch (channel) {
    case 't':
      return row.displayTimeSec;
    case 'x':
      return useRaw ? row.rawXDisplay : row.xDisplay;
    case 'distX':
      return row.dx;
    case 'y':
      return useRaw ? row.rawYDisplay : row.yDisplay;
    case 'distY':
      return row.dy;
    case 'z':
      return useRaw ? row.rawZDisplay : row.zDisplay;
    case 'distZ':
      return row.dz;
    case 'xGlobal':
      return row.xGlobal;
    case 'yGlobal':
      return row.yGlobal;
    case 'zGlobal':
      return row.zGlobal;
    case 'dropDepth':
      return useRaw ? row.rawDropDepth : row.dropDepth;
    case 'slantRange':
      return useRaw ? row.rawDisplacementMag : row.displacementMag;
    case 'pathLength':
      return useRaw ? row.rawPathLength : row.pathLength;
    case 'vx':
      return useRaw ? row.rawVx : row.vx;
    case 'vy':
      return useRaw ? row.rawVy : row.vy;
    case 'vz':
      return useRaw ? row.rawVz : row.vz;
    case 'v':
      return useRaw ? row.rawSpeed : row.speed;
    case 'ax':
      return useRaw ? row.rawAx : row.ax;
    case 'ay':
      return useRaw ? row.rawAy : row.ay;
    case 'az':
      return useRaw ? row.rawAz : row.az;
    case 'a':
      return useRaw ? row.rawAccelMag : row.accelMag;
    case 'gx':
      return useRaw ? row.rawGx : row.gx;
    case 'gy':
      return useRaw ? row.rawGy : row.gy;
    case 'gz':
      return useRaw ? row.rawGz : row.gz;
    case 'gForce':
      return useRaw ? row.rawGForce : row.gForce;
    case 'flightPathAngle':
      return row.flightPathAngleDeg;
    case 'headingAngle':
      return row.headingAngleDeg;
    case 'mach':
      return row.mach;
    case 'kineticEnergy':
      return row.kineticEnergy;
    case 'potentialEnergy':
      return row.potentialEnergy;
    case 'totalEnergy':
      return row.totalEnergy;
    case 'sensorResidual':
      return row.sensorResidual;
    case 'roll':
      return row.roll;
    case 'pitch':
      return row.pitch;
    case 'yaw':
      return row.yaw;
    default:
      return null;
  }
}

/**
 * Computes exact agreement metrics (RMSE, Max Abs Error, Peak Timing Lag in ms, and R²)
 * between an optical TelemetryRunSnapshot channel and an uploaded Reference Sensor CSV dataset.
 */
export function computeSensorComparison(
  validRows: SnapshotStepRow[],
  dataset: ReferenceSensorCsvDataset | null | undefined
): SensorComparisonMetrics | null {
  if (!dataset || !dataset.active || dataset.rows.length < 2 || validRows.length < 2) {
    return null;
  }

  const { timeCol, valueCol, targetChannel, unit, scaleFactor = 1 } = dataset.columnMap;
  const offset = Number.isFinite(dataset.timeOffsetSec) ? dataset.timeOffsetSec : 0;

  const sensorPts: Array<{ t: number; v: number }> = [];
  for (let i = 0; i < dataset.rows.length; i++) {
    const r = dataset.rows[i];
    const tRaw = r[timeCol];
    const vRaw = r[valueCol];
    if (Number.isFinite(tRaw) && Number.isFinite(vRaw)) {
      sensorPts.push({ t: tRaw + offset, v: vRaw * scaleFactor });
    }
  }
  if (sensorPts.length < 2) return null;
  sensorPts.sort((a, b) => a.t - b.t);

  const tMinSensor = sensorPts[0].t;
  const tMaxSensor = sensorPts[sensorPts.length - 1].t;

  const interpolateSensor = (t: number): number | null => {
    if (t < tMinSensor - 1e-9 || t > tMaxSensor + 1e-9) return null;
    if (t <= sensorPts[0].t) return sensorPts[0].v;
    if (t >= sensorPts[sensorPts.length - 1].t) return sensorPts[sensorPts.length - 1].v;
    let lo = 0;
    let hi = sensorPts.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (sensorPts[mid].t <= t) lo = mid;
      else hi = mid;
    }
    const p0 = sensorPts[lo];
    const p1 = sensorPts[hi];
    const span = p1.t - p0.t;
    if (span <= 1e-12) return p0.v;
    const alpha = (t - p0.t) / span;
    return p0.v + alpha * (p1.v - p0.v);
  };

  const alignedPoints: SensorComparisonMetrics['alignedPoints'] = [];
  for (let i = 0; i < validRows.length; i++) {
    const row = validRows[i];
    const optVal = extractSnapshotRowChannelValue(row, targetChannel, false);
    if (optVal === null || !Number.isFinite(optVal)) continue;
    const sensVal = interpolateSensor(row.displayTimeSec);
    if (sensVal === null || !Number.isFinite(sensVal)) continue;
    alignedPoints.push({
      timeSec: row.displayTimeSec,
      frame: row.frame,
      opticalValue: optVal,
      sensorValue: sensVal,
      residual: optVal - sensVal,
    });
  }

  if (alignedPoints.length < 2) return null;

  let sumSqErr = 0;
  let maxAbsError = 0;
  let sumSensor = 0;
  let optPeak = alignedPoints[0];
  let sensPeak = alignedPoints[0];

  for (let i = 0; i < alignedPoints.length; i++) {
    const p = alignedPoints[i];
    const absErr = Math.abs(p.residual);
    sumSqErr += p.residual * p.residual;
    if (absErr > maxAbsError) maxAbsError = absErr;
    sumSensor += p.sensorValue;
    if (Math.abs(p.opticalValue) > Math.abs(optPeak.opticalValue)) optPeak = p;
    if (Math.abs(p.sensorValue) > Math.abs(sensPeak.sensorValue)) sensPeak = p;
  }

  const rmse = Math.sqrt(sumSqErr / alignedPoints.length);
  const meanSensor = sumSensor / alignedPoints.length;
  let ssTot = 0;
  for (let i = 0; i < alignedPoints.length; i++) {
    const d = alignedPoints[i].sensorValue - meanSensor;
    ssTot += d * d;
  }
  const rSquared = ssTot > 1e-12 ? Math.max(-1, 1 - sumSqErr / ssTot) : 1;
  const peakTimingLagMs = (optPeak.timeSec - sensPeak.timeSec) * 1000;

  return {
    channel: targetChannel,
    unit,
    sensorName: dataset.name,
    timeOffsetSec: offset,
    overlapCount: alignedPoints.length,
    rmse,
    maxAbsError,
    peakTimingLagMs,
    rSquared,
    opticalPeakValue: optPeak.opticalValue,
    opticalPeakTimeSec: optPeak.timeSec,
    sensorPeakValue: sensPeak.sensorValue,
    sensorPeakTimeSec: sensPeak.timeSec,
    alignedPoints,
  };
}

/**
 * SINGLE SOURCE OF TRUTH — buildTelemetrySnapshot(params)
 *
 * Computes ALL kinematics arrays (raw + active filtered), origin-tared coordinates,
 * global raw coordinates, release boundary conditions ('free' vs spike-free 'rest_clamped'),
 * extrema, integrals, RMS, click-jitter uncertainty, Nyquist diagnostics, and optional
 * Reference Sensor CSV comparison ONCE per state change.
 *
 * PlotView, TableView, Summary Table, CSV/TSV export, reportNarrativeBuilder, and
 * generatePdfReport MUST read exclusively from this exact snapshot.
 */
export function buildTelemetrySnapshot(
  params: BuildTelemetrySnapshotParams
): TelemetryRunSnapshot | null {
  const {
    track,
    graphConfig = DEFAULT_GRAPH_CONFIG,
    analysisMode = '2D',
    clip,
    calibration,
    gravityAxis,
    soundSpeedMps,
    referenceSensor,
  } = params;

  if (!track || !track.steps || track.steps.length === 0) return null;

  const localSoundSpeed = resolveSoundSpeedMps(soundSpeedMps);
  const massKg = Number.isFinite(track.mass) && track.mass > 0 ? track.mass : 1.0;
  const refFrameMode = graphConfig.referenceFrameMode ?? 'M_wrt_L';
  const activeVirtualPointId = graphConfig.activeVirtualPointId;
  const coordConv = graphConfig.coordConvention ?? 'ENU_Z_UP';
  const relativeToOrigin = graphConfig.relativeToOrigin ?? true;
  const useRelativeTime = graphConfig.useRelativeTime ?? true;
  const releaseMode = resolveReleaseBoundaryMode(graphConfig);
  const releaseFromRestActive = releaseMode === 'rest_clamped';
  const plotStyleMode: PlotStyleMode = graphConfig.plotStyleMode ?? 'sensor';
  const normalizedScaleMode: NormalizedScaleMode = graphConfig.normalizedScaleMode ?? 'pct_peak';
  const showRawOverlay = Boolean(graphConfig.showRawOverlay);
  const terminalWindowSamples = Math.max(1, Math.min(25, Math.round(graphConfig.terminalWindowSamples ?? 3)));

  // 1. Chronological sort + reference frame / virtual point mapping
  const mappedSteps = [...track.steps]
    .sort(compareStepsChronologically)
    .map((s) => resolveStepForReferenceFrame(s, refFrameMode, activeVirtualPointId));

  const validIndices: number[] = [];
  for (let i = 0; i < mappedSteps.length; i++) {
    if (isStepValidObservation(mappedSteps[i])) {
      validIndices.push(i);
    }
  }
  if (validIndices.length === 0) return null;

  // 2. Estimate true capture sample rate Hz from contiguous valid timestamps (never distorted by occlusion gaps or container playbackFps)
  let dtSum = 0;
  let dtCount = 0;
  for (let k = 1; k < validIndices.length; k++) {
    if (validIndices[k] !== validIndices[k - 1] + 1) continue;
    const dt =
      getStepEventTime(mappedSteps[validIndices[k]]) -
      getStepEventTime(mappedSteps[validIndices[k - 1]]);
    if (dt > 1e-7) {
      dtSum += dt;
      dtCount++;
    }
  }
  if (dtCount === 0) {
    for (let k = 1; k < validIndices.length; k++) {
      const dt =
        getStepEventTime(mappedSteps[validIndices[k]]) -
        getStepEventTime(mappedSteps[validIndices[k - 1]]);
      if (dt > 1e-7) {
        dtSum += dt;
        dtCount++;
      }
    }
  }
  const avgDt = dtCount > 0 ? dtSum / dtCount : clip?.fps && clip.fps > 0 ? 1 / clip.fps : 0.002;
  const inferredRateHz = avgDt > 1e-9 ? 1 / avgDt : clip?.fps ?? 500;
  const resolvedFps = clip ? resolveEffectiveCaptureFps(clip) : inferredRateHz;
  const resolvedPlaybackFps = clip ? resolveEffectiveContainerFps(clip) : null;
  const sampleRateHz = inferredRateHz;

  // 3. Raw 2nd-order differentiated steps (preserve externally injected kinematics when vx/vy provided directly without computeKinematics v)
  const hasExternallyInjectedKinematics =
    !releaseFromRestActive &&
    (!graphConfig.filterConfig || graphConfig.filterConfig.type === 'raw') &&
    validIndices.every((idx) => {
      const s = mappedSteps[idx];
      return (
        typeof s.vx === 'number' &&
        Number.isFinite(s.vx) &&
        typeof s.vy === 'number' &&
        Number.isFinite(s.vy) &&
        s.v === undefined
      );
    });

  const rawBaseDiff = hasExternallyInjectedKinematics
    ? mappedSteps.map((s) => {
        if (!isStepValidObservation(s)) return { ...s };
        const vx = s.vx ?? 0;
        const vy = s.vy ?? 0;
        const hasZVel = hasTriangulatedDepth(s) && typeof s.vz === 'number' && Number.isFinite(s.vz);
        const vz = hasZVel ? (s.vz as number) : undefined;
        const speed = hasZVel ? Math.hypot(vx, vy, vz as number) : Math.hypot(vx, vy);
        const ax = typeof s.ax === 'number' && Number.isFinite(s.ax) ? s.ax : undefined;
        const ay = typeof s.ay === 'number' && Number.isFinite(s.ay) ? s.ay : undefined;
        const hasZAcc = hasTriangulatedDepth(s) && typeof s.az === 'number' && Number.isFinite(s.az);
        const az = hasZAcc ? (s.az as number) : undefined;
        const accel =
          ax !== undefined && ay !== undefined
            ? hasZAcc
              ? Math.hypot(ax, ay, az as number)
              : Math.hypot(ax, ay)
            : undefined;
        return {
          ...s,
          vx,
          vy,
          vz,
          v: speed,
          ax,
          ay,
          az,
          a: accel,
          gForce: accel !== undefined ? accel / STANDARD_GRAVITY_MPS2 : undefined,
          machNumber: speed / localSoundSpeed,
          kineticEnergy: 0.5 * massKg * speed * speed,
        };
      })
    : differentiateStepsSecondOrder(mappedSteps, massKg, localSoundSpeed);
  const rawSteps = releaseFromRestActive
    ? applySpikeFreeRestClampedBoundary(rawBaseDiff, graphConfig.referenceFrameT0, localSoundSpeed).steps
    : rawBaseDiff;

  // 4. Active filtered steps (zero-phase filtering on coordinates -> 2nd-order derivatives -> optional rest_clamped)
  let filterDiagnostics: SnapshotFilterDiagnostics = {
    filterType: 'raw',
    basisLabel: 'Raw',
    sampleRateHz,
    nyquistHz: 0.5 * sampleRateHz,
    requestedCutoffHz: null,
    effectiveCutoffHz: null,
    cfcClass: null,
    windowSize: null,
    polyOrder: null,
    nyquistWarning: null,
  };

  let filteredCoordSteps = mappedSteps.map((s) => ({ ...s }));
  const filterConfig = graphConfig.filterConfig;

  if (filterConfig && filterConfig.type !== 'raw' && validIndices.length >= 4) {
    // Filter contiguous valid runs independently by masking occluded/invalid steps as NaN
    // so IIR/CFC/Butterworth/Savitzky-Golay filters NEVER bleed across gaps or poison neighbors.
    const xSeries = mappedSteps.map((s) => (isStepValidObservation(s) ? s.x : Number.NaN));
    const ySeries = mappedSteps.map((s) => (isStepValidObservation(s) ? s.y : Number.NaN));
    const fxRes = applyConfiguredSignalFilter1D(xSeries, sampleRateHz, filterConfig);
    const fyRes = applyConfiguredSignalFilter1D(ySeries, sampleRateHz, filterConfig);
    filterDiagnostics = fxRes.diagnostics;

    const zSeries = mappedSteps.map((s) =>
      hasTriangulatedDepth(s) ? (s.z as number) : Number.NaN
    );
    const fzRes = applyConfiguredSignalFilter1D(zSeries, sampleRateHz, filterConfig);

    // Unwrap rotational angles across valid observations, then mask occluded gaps before filtering
    const validMapped = validIndices.map((idx) => mappedSteps[idx]);
    const unwrappedRoll = unwrapAngleSequenceDeg(validMapped, 'roll');
    const unwrappedPitch = unwrapAngleSequenceDeg(validMapped, 'pitch');
    const unwrappedYaw = unwrapAngleSequenceDeg(validMapped, 'yaw');
    const hasRoll = validMapped.every((s) => s.roll !== undefined || s.rollDeg !== undefined);
    const hasPitch = validMapped.every((s) => s.pitch !== undefined || s.elevationDeg !== undefined);
    const hasYaw = validMapped.every((s) => s.yaw !== undefined || s.azimuthDeg !== undefined);

    const fRoll = hasRoll
      ? applyConfiguredSignalFilter1D(
          mappedSteps.map((s) =>
            isStepValidObservation(s) ? (unwrappedRoll.get(getStepUniqueKey(s)) ?? Number.NaN) : Number.NaN
          ),
          sampleRateHz,
          filterConfig
        ).filtered
      : null;
    const fPitch = hasPitch
      ? applyConfiguredSignalFilter1D(
          mappedSteps.map((s) =>
            isStepValidObservation(s) ? (unwrappedPitch.get(getStepUniqueKey(s)) ?? Number.NaN) : Number.NaN
          ),
          sampleRateHz,
          filterConfig
        ).filtered
      : null;
    const fYaw = hasYaw
      ? applyConfiguredSignalFilter1D(
          mappedSteps.map((s) =>
            isStepValidObservation(s) ? (unwrappedYaw.get(getStepUniqueKey(s)) ?? Number.NaN) : Number.NaN
          ),
          sampleRateHz,
          filterConfig
        ).filtered
      : null;

    for (let k = 0; k < validIndices.length; k++) {
      const idx = validIndices[k];
      if (Number.isFinite(fxRes.filtered[idx])) filteredCoordSteps[idx].x = fxRes.filtered[idx];
      if (Number.isFinite(fyRes.filtered[idx])) filteredCoordSteps[idx].y = fyRes.filtered[idx];
      if (hasTriangulatedDepth(mappedSteps[idx]) && Number.isFinite(fzRes.filtered[idx])) {
        filteredCoordSteps[idx].z = fzRes.filtered[idx];
      }
      if (fRoll && Number.isFinite(fRoll[idx])) {
        filteredCoordSteps[idx].roll = fRoll[idx];
        filteredCoordSteps[idx].rollDeg = fRoll[idx];
      }
      if (fPitch && Number.isFinite(fPitch[idx])) {
        filteredCoordSteps[idx].pitch = fPitch[idx];
        filteredCoordSteps[idx].elevationDeg = fPitch[idx];
      }
      if (fYaw && Number.isFinite(fYaw[idx])) {
        filteredCoordSteps[idx].yaw = fYaw[idx];
        filteredCoordSteps[idx].azimuthDeg = fYaw[idx];
      }
    }
  } else if (filterConfig && filterConfig.type !== 'raw') {
    // Still compute Nyquist diagnostics even if < 4 samples
    filterDiagnostics = applyConfiguredSignalFilter1D(
      validIndices.map((idx) => mappedSteps[idx].x),
      sampleRateHz,
      filterConfig
    ).diagnostics;
  }

  const activeBaseDiff =
    filterConfig && filterConfig.type !== 'raw' && validIndices.length >= 4
      ? differentiateStepsSecondOrder(filteredCoordSteps, massKg, localSoundSpeed)
      : rawBaseDiff.map((s) => ({ ...s }));

  const boundaryApplied = releaseFromRestActive
    ? applySpikeFreeRestClampedBoundary(activeBaseDiff, graphConfig.referenceFrameT0, localSoundSpeed)
    : { steps: activeBaseDiff, refStepKey: null };

  const activeSteps = boundaryApplied.steps;

  // 5. Resolve canonical Origin (t0, x0, y0, z0, frame0)
  const refStep = resolveReferenceStep(activeSteps, graphConfig.referenceFrameT0);
  const rawRefStep = resolveReferenceStep(rawSteps, graphConfig.referenceFrameT0);
  const origin = {
    x0: refStep?.x ?? 0,
    y0: refStep?.y ?? 0,
    z0: refStep && hasTriangulatedDepth(refStep) ? (refStep.z as number) : 0,
    t0: refStep ? getStepEventTime(refStep) : 0,
    frame0: refStep?.frame ?? 0,
  };
  const rawOrigin = {
    x0: rawRefStep?.x ?? origin.x0,
    y0: rawRefStep?.y ?? origin.y0,
    z0: rawRefStep && hasTriangulatedDepth(rawRefStep) ? (rawRefStep.z as number) : origin.z0,
    t0: rawRefStep ? getStepEventTime(rawRefStep) : origin.t0,
  };
  const refStepKey = refStep ? getStepUniqueKey(refStep) : null;

  const is3D =
    analysisMode === '3D' ||
    analysisMode === '6DOF' ||
    activeSteps.some((s) => hasTriangulatedDepth(s));

  const coordinateConvention = resolveCoordinateConventionConfig(
    graphConfig,
    analysisMode,
    gravityAxis,
    is3D
  );
  const resolvedGravAxis: 'Y' | 'Z' = graphConfig.coordinateConvention
    ? coordinateConvention.verticalAxis
    : gravityAxis ?? coordinateConvention.verticalAxis;
  const accelFrameMode: AccelFrameMode = graphConfig.accelFrameMode ?? 'kinematic';
  const testProfile: TestProfileId =
    graphConfig.testProfile ??
    (analysisMode === '6DOF' ? 'six_dof' : releaseFromRestActive ? 'drop_test' : 'ballistic');
  const showTheoreticalFreeFallRef =
    graphConfig.showTheoreticalFreeFallRef ?? testProfile === 'drop_test';
  const effectiveLegacyCoordConv: 'ENU_Z_UP' | 'NED_Z_DOWN' =
    coordinateConvention.preset === 'AEROSPACE_NED' ||
    (coordinateConvention.verticalAxis === 'Z' && coordinateConvention.positiveDown)
      ? 'NED_Z_DOWN'
      : 'ENU_Z_UP';

  const hasExplicitCoordConfig = Boolean(graphConfig.coordinateConvention);
  const applySign = (val: number, variable: string): number => {
    let sign = 1;
    if (hasExplicitCoordConfig) {
      if (
        variable === 'x' ||
        variable === 'distX' ||
        variable === 'vx' ||
        variable === 'ax' ||
        variable === 'gx'
      ) {
        sign = coordinateConvention.signX;
      } else if (
        variable === 'y' ||
        variable === 'distY' ||
        variable === 'vy' ||
        variable === 'ay' ||
        variable === 'gy'
      ) {
        sign = coordinateConvention.signY;
      } else if (
        variable === 'z' ||
        variable === 'distZ' ||
        variable === 'vz' ||
        variable === 'az' ||
        variable === 'gz'
      ) {
        sign = coordinateConvention.signZ;
      } else {
        sign = getChannelPolaritySign(
          variable,
          effectiveLegacyCoordConv,
          graphConfig.invertChannels,
          graphConfig.channelSignConfig
        );
      }
    } else {
      sign = getChannelPolaritySign(
        variable,
        coordConv,
        graphConfig.invertChannels,
        graphConfig.channelSignConfig
      );
    }
    const signed = val * sign;
    const norm = Object.is(signed, -0) ? 0 : signed;
    return isChannelRectifiedPositive(variable, graphConfig.channelSignConfig)
      ? Math.abs(norm)
      : norm;
  };

  // Gravity vector in the active sign-convention display frame for IMU specific force (f = a - g_vec)
  const gVecY =
    resolvedGravAxis === 'Y'
      ? coordinateConvention.positiveDown
        ? STANDARD_GRAVITY_MPS2
        : -STANDARD_GRAVITY_MPS2
      : 0;
  const gVecZ =
    resolvedGravAxis === 'Z'
      ? coordinateConvention.positiveDown
        ? STANDARD_GRAVITY_MPS2
        : -STANDARD_GRAVITY_MPS2
      : 0;

  // Raw un-clamped 1st-step boundary speed at t0 for the Release Mode diagnostic badge
  const rawRefBaseStep =
    rawBaseDiff.find((s) => getStepUniqueKey(s) === refStepKey) ?? rawBaseDiff[validIndices[0]];
  const firstStepRawSpeedMps =
    rawRefBaseStep && typeof rawRefBaseStep.v === 'number' && Number.isFinite(rawRefBaseStep.v)
      ? Math.abs(rawRefBaseStep.v)
      : null;

  // 6. Build unified SnapshotStepRow[] containing raw global, tared, active, and raw overlay values
  const rows: SnapshotStepRow[] = [];
  let cumPathActive = 0;
  let cumPathRaw = 0;
  let prevActiveValid: PointStep | null = null;
  let prevRawValid: PointStep | null = null;

  for (let i = 0; i < activeSteps.length; i++) {
    const sAct = activeSteps[i];
    const sRaw = rawSteps[i] ?? sAct;
    const key = getStepUniqueKey(sAct);
    const valid = isStepValidObservation(sAct);
    const rawT = getStepEventTime(sAct);
    const dispT = useRelativeTime ? rawT - origin.t0 : rawT;
    const stepHasZ = is3D && hasTriangulatedDepth(sAct);
    const rawHasZ = is3D && hasTriangulatedDepth(sRaw);

    const dxWorld = sAct.x - origin.x0;
    const dyWorld = sAct.y - origin.y0;
    const dzWorld = stepHasZ ? (sAct.z as number) - origin.z0 : null;

    const rawDxWorld = sRaw.x - rawOrigin.x0;
    const rawDyWorld = sRaw.y - rawOrigin.y0;
    const rawDzWorld = rawHasZ ? (sRaw.z as number) - rawOrigin.z0 : null;

    const dx = applySign(dxWorld, 'x');
    const dy = applySign(dyWorld, 'y');
    const dz = stepHasZ ? applySign(dzWorld as number, 'z') : null;

    const rawDx = applySign(rawDxWorld, 'x');
    const rawDy = applySign(rawDyWorld, 'y');
    const rawDz = rawHasZ ? applySign(rawDzWorld as number, 'z') : null;

    const dispMag = Math.hypot(dxWorld, dyWorld, dzWorld ?? 0);
    const rawDispMag = Math.hypot(rawDxWorld, rawDyWorld, rawDzWorld ?? 0);

    const dropDepth = resolvedGravAxis === 'Z' && dz !== null ? dz : dy;
    const rawDropDepth = resolvedGravAxis === 'Z' && rawDz !== null ? rawDz : rawDy;
    const horizontalDrift =
      resolvedGravAxis === 'Z' && stepHasZ ? Math.hypot(dx, dy) : Math.abs(dx);

    if (valid) {
      if (prevActiveValid) {
        const bothZ = stepHasZ && hasTriangulatedDepth(prevActiveValid);
        cumPathActive += Math.hypot(
          sAct.x - prevActiveValid.x,
          sAct.y - prevActiveValid.y,
          bothZ ? (sAct.z as number) - (prevActiveValid.z as number) : 0
        );
      }
      prevActiveValid = sAct;

      if (prevRawValid) {
        const bothRawZ = rawHasZ && hasTriangulatedDepth(prevRawValid);
        cumPathRaw += Math.hypot(
          sRaw.x - prevRawValid.x,
          sRaw.y - prevRawValid.y,
          bothRawZ ? (sRaw.z as number) - (prevRawValid.z as number) : 0
        );
      }
      prevRawValid = sRaw;
    }

    const xDisplay = relativeToOrigin ? dx : applySign(sAct.x, 'x');
    const yDisplay = relativeToOrigin ? dy : applySign(sAct.y, 'y');
    const zDisplay = stepHasZ
      ? relativeToOrigin
        ? dz
        : applySign(sAct.z as number, 'z')
      : null;

    const rawXDisplay = relativeToOrigin ? rawDx : applySign(sRaw.x, 'x');
    const rawYDisplay = relativeToOrigin ? rawDy : applySign(sRaw.y, 'y');
    const rawZDisplay = rawHasZ
      ? relativeToOrigin
        ? rawDz
        : applySign(sRaw.z as number, 'z')
      : null;

    const vx = typeof sAct.vx === 'number' && Number.isFinite(sAct.vx) ? applySign(sAct.vx, 'vx') : null;
    const vy = typeof sAct.vy === 'number' && Number.isFinite(sAct.vy) ? applySign(sAct.vy, 'vy') : null;
    const vz =
      stepHasZ && typeof sAct.vz === 'number' && Number.isFinite(sAct.vz)
        ? applySign(sAct.vz, 'vz')
        : null;
    const speed = typeof sAct.v === 'number' && Number.isFinite(sAct.v) ? Math.abs(sAct.v) : null;

    const axKin = typeof sAct.ax === 'number' && Number.isFinite(sAct.ax) ? applySign(sAct.ax, 'ax') : null;
    const ayKin = typeof sAct.ay === 'number' && Number.isFinite(sAct.ay) ? applySign(sAct.ay, 'ay') : null;
    const azKin =
      stepHasZ && typeof sAct.az === 'number' && Number.isFinite(sAct.az)
        ? applySign(sAct.az, 'az')
        : null;

    const ax = axKin;
    const ay = ayKin !== null ? (accelFrameMode === 'specific_force_imu' ? ayKin - gVecY : ayKin) : null;
    const az =
      azKin !== null ? (accelFrameMode === 'specific_force_imu' ? azKin - gVecZ : azKin) : null;
    const accelMag =
      accelFrameMode === 'specific_force_imu'
        ? ax !== null && ay !== null
          ? az !== null
            ? Math.hypot(ax, ay, az)
            : Math.hypot(ax, ay)
          : null
        : typeof sAct.a === 'number' && Number.isFinite(sAct.a)
          ? Math.abs(sAct.a)
          : null;
    const gx = ax !== null ? ax / STANDARD_GRAVITY_MPS2 : null;
    const gy = ay !== null ? ay / STANDARD_GRAVITY_MPS2 : null;
    const gz = az !== null ? az / STANDARD_GRAVITY_MPS2 : null;
    const gForce = accelMag !== null ? accelMag / STANDARD_GRAVITY_MPS2 : null;
    const mach = speed !== null ? speed / localSoundSpeed : null;
    const kineticEnergy = speed !== null ? 0.5 * massKg * speed * speed : null;
    // Gravitational potential energy relative to t0 (decreases as store drops downward)
    const altitudeChangeFromT0 = coordinateConvention.positiveDown ? -dropDepth : dropDepth;
    const potentialEnergy = Number.isFinite(altitudeChangeFromT0)
      ? massKg * STANDARD_GRAVITY_MPS2 * altitudeChangeFromT0
      : null;
    const totalEnergy =
      kineticEnergy !== null && potentialEnergy !== null ? kineticEnergy + potentialEnergy : null;

    let flightPathAngleDeg: number | null = null;
    let headingAngleDeg: number | null = null;
    if (vx !== null && vy !== null) {
      const vVert = resolvedGravAxis === 'Z' && vz !== null ? vz : vy;
      const vUp = coordinateConvention.positiveDown ? -vVert : vVert;
      const vHoriz = resolvedGravAxis === 'Z' && vz !== null ? Math.hypot(vx, vy) : Math.abs(vx);
      if ((speed ?? 0) > 1e-6) {
        flightPathAngleDeg = (Math.atan2(vUp, Math.max(1e-9, vHoriz)) * 180) / Math.PI;
        headingAngleDeg =
          resolvedGravAxis === 'Z' && vz !== null
            ? (Math.atan2(vy, vx) * 180) / Math.PI
            : (Math.atan2(vx, Math.max(1e-9, Math.abs(vy))) * 180) / Math.PI;
      } else {
        flightPathAngleDeg = 0;
        headingAngleDeg = 0;
      }
    }

    const rawVx = typeof sRaw.vx === 'number' && Number.isFinite(sRaw.vx) ? applySign(sRaw.vx, 'vx') : null;
    const rawVy = typeof sRaw.vy === 'number' && Number.isFinite(sRaw.vy) ? applySign(sRaw.vy, 'vy') : null;
    const rawVz =
      rawHasZ && typeof sRaw.vz === 'number' && Number.isFinite(sRaw.vz)
        ? applySign(sRaw.vz, 'vz')
        : null;
    const rawSpeed = typeof sRaw.v === 'number' && Number.isFinite(sRaw.v) ? Math.abs(sRaw.v) : null;
    const rawAxKin = typeof sRaw.ax === 'number' && Number.isFinite(sRaw.ax) ? applySign(sRaw.ax, 'ax') : null;
    const rawAyKin = typeof sRaw.ay === 'number' && Number.isFinite(sRaw.ay) ? applySign(sRaw.ay, 'ay') : null;
    const rawAzKin =
      rawHasZ && typeof sRaw.az === 'number' && Number.isFinite(sRaw.az)
        ? applySign(sRaw.az, 'az')
        : null;
    const rawAx = rawAxKin;
    const rawAy =
      rawAyKin !== null ? (accelFrameMode === 'specific_force_imu' ? rawAyKin - gVecY : rawAyKin) : null;
    const rawAz =
      rawAzKin !== null ? (accelFrameMode === 'specific_force_imu' ? rawAzKin - gVecZ : rawAzKin) : null;
    const rawAccelMag =
      accelFrameMode === 'specific_force_imu'
        ? rawAx !== null && rawAy !== null
          ? rawAz !== null
            ? Math.hypot(rawAx, rawAy, rawAz)
            : Math.hypot(rawAx, rawAy)
          : null
        : typeof sRaw.a === 'number' && Number.isFinite(sRaw.a)
          ? Math.abs(sRaw.a)
          : null;
    const rawGx = rawAx !== null ? rawAx / STANDARD_GRAVITY_MPS2 : null;
    const rawGy = rawAy !== null ? rawAy / STANDARD_GRAVITY_MPS2 : null;
    const rawGz = rawAz !== null ? rawAz / STANDARD_GRAVITY_MPS2 : null;
    const rawGForce = rawAccelMag !== null ? rawAccelMag / STANDARD_GRAVITY_MPS2 : null;

    const rollRaw = sAct.rollDeg ?? sAct.roll;
    const pitchRaw = sAct.pitch ?? sAct.elevationDeg;
    const yawRaw = sAct.yaw ?? sAct.azimuthDeg;

    const flags: string[] = [];
    if (!valid) {
      flags.push('OCCLUDED');
    } else {
      if (key === refStepKey) {
        flags.push(releaseFromRestActive ? 'T0/REST' : 'T0');
      }
      const prevInvalid = i > 0 && !isStepValidObservation(activeSteps[i - 1]);
      const nextInvalid = i + 1 < activeSteps.length && !isStepValidObservation(activeSteps[i + 1]);
      if (prevInvalid || nextInvalid) {
        flags.push('GAP_ADJ');
      }
    }

    rows.push({
      stepKey: key,
      frame: sAct.frame,
      rawTimeSec: rawT,
      displayTimeSec: dispT,
      valid,
      isMonocularOnly: Boolean(sAct.isMonocularOnly),
      xGlobal: sRaw.x,
      yGlobal: sRaw.y,
      zGlobal: rawHasZ ? (sRaw.z as number) : null,
      dx,
      dy,
      dz,
      xDisplay,
      yDisplay,
      zDisplay,
      dropDepth,
      horizontalDrift,
      displacementMag: dispMag,
      pathLength: cumPathActive,
      vx,
      vy,
      vz,
      speed,
      ax,
      ay,
      az,
      accelMag,
      gx,
      gy,
      gz,
      gForce,
      flightPathAngleDeg,
      headingAngleDeg,
      mach,
      kineticEnergy,
      potentialEnergy,
      totalEnergy,
      sensorResidual: null,
      rawXDisplay,
      rawYDisplay,
      rawZDisplay,
      rawDropDepth,
      rawDisplacementMag: rawDispMag,
      rawPathLength: cumPathRaw,
      rawVx,
      rawVy,
      rawVz,
      rawSpeed,
      rawAx,
      rawAy,
      rawAz,
      rawAccelMag,
      rawGx,
      rawGy,
      rawGz,
      rawGForce,
      roll: typeof rollRaw === 'number' && Number.isFinite(rollRaw) ? applySign(rollRaw, 'roll') : null,
      pitch: typeof pitchRaw === 'number' && Number.isFinite(pitchRaw) ? applySign(pitchRaw, 'pitch') : null,
      yaw: typeof yawRaw === 'number' && Number.isFinite(yawRaw) ? applySign(yawRaw, 'yaw') : null,
      boundaryFlags: flags,
      activeStep: sAct,
      rawStep: sRaw,
    });
  }

  const validRows = rows.filter((r) => r.valid);
  if (validRows.length === 0) return null;

  // Compute Reference Sensor comparison & populate per-row sensorResidual
  const sensorComparison = computeSensorComparison(validRows, referenceSensor);
  if (sensorComparison) {
    const residualByFrame = new Map<number, number>();
    for (let i = 0; i < sensorComparison.alignedPoints.length; i++) {
      const pt = sensorComparison.alignedPoints[i];
      residualByFrame.set(pt.frame, pt.residual);
    }
    for (let i = 0; i < rows.length; i++) {
      const res = residualByFrame.get(rows[i].frame);
      if (res !== undefined && Number.isFinite(res)) {
        rows[i].sensorResidual = res;
      }
    }
  }

  // Tag [START], [END], and [PEAK] flags cleanly
  if (!validRows[0].boundaryFlags.includes('T0') && !validRows[0].boundaryFlags.includes('T0/REST')) {
    validRows[0].boundaryFlags.push('START');
  }
  validRows[validRows.length - 1].boundaryFlags.push('END');

  let peakSpeedRow: SnapshotStepRow | null = null;
  for (let i = 0; i < validRows.length; i++) {
    const r = validRows[i];
    if (r.speed !== null && (peakSpeedRow === null || r.speed > (peakSpeedRow.speed ?? -1))) {
      peakSpeedRow = r;
    }
  }
  if (peakSpeedRow) {
    peakSpeedRow.boundaryFlags.push('PEAK');
  }

  // 7. Compute Consolidated Summary Rows from validRows
  const basis = filterDiagnostics.basisLabel;
  const accelBasisTag =
    accelFrameMode === 'specific_force_imu' ? `${basis} | IMU (a-g)` : `${basis} | Kinematic`;
  const collect = (getter: (r: SnapshotStepRow) => number | null): SampleEntry[] => {
    const out: SampleEntry[] = [];
    for (let i = 0; i < validRows.length; i++) {
      const r = validRows[i];
      const val = getter(r);
      if (val !== null && Number.isFinite(val)) {
        out.push({ value: val, timeSec: r.displayTimeSec, frame: r.frame });
      }
    }
    return out;
  };

  const xRow = buildSnapshotParameterRow(
    {
      id: 'x',
      label: relativeToOrigin ? 'ΔX Displacement' : 'X Position',
      unit: 'm',
      category: 'position',
      decimals: 4,
      basis,
    },
    collect((r) => r.xDisplay)
  );
  const yRow = buildSnapshotParameterRow(
    {
      id: 'y',
      label: relativeToOrigin ? 'ΔY Displacement' : 'Y Position',
      unit: 'm',
      category: 'position',
      decimals: 4,
      basis,
    },
    collect((r) => r.yDisplay)
  );
  const zSamples = collect((r) => r.zDisplay);
  const zRow = buildSnapshotParameterRow(
    {
      id: 'z',
      label: relativeToOrigin ? 'ΔZ Displacement' : 'Z Position',
      unit: 'm',
      category: 'position',
      decimals: 4,
      basis,
    },
    zSamples
  );
  const dropRow = buildSnapshotParameterRow(
    {
      id: 'dropDepth',
      label: `Vertical Drop Δ${resolvedGravAxis}`,
      unit: 'm',
      category: 'position',
      decimals: 4,
      basis,
      highlight: testProfile === 'drop_test',
    },
    collect((r) => r.dropDepth)
  );
  const driftRow = buildSnapshotParameterRow(
    {
      id: 'horizontalDrift',
      label: 'Horizontal Drift',
      unit: 'm',
      category: 'position',
      decimals: 4,
      basis,
    },
    collect((r) => r.horizontalDrift)
  );
  const rRow = buildSnapshotParameterRow(
    {
      id: 'slantRange',
      label: 'Net Displacement |Δr|',
      unit: 'm',
      category: 'position',
      decimals: 4,
      basis,
    },
    collect((r) => r.displacementMag)
  );
  const pathRow = buildSnapshotParameterRow(
    {
      id: 'pathLength',
      label: 'Total Path Distance s(t)',
      unit: 'm',
      category: 'position',
      decimals: 4,
      basis,
    },
    collect((r) => r.pathLength)
  );
  const vxRow = buildSnapshotParameterRow(
    { id: 'vx', label: 'Vx Velocity', unit: 'm/s', category: 'velocity', decimals: 3, basis },
    collect((r) => r.vx)
  );
  const vyRow = buildSnapshotParameterRow(
    { id: 'vy', label: 'Vy Velocity', unit: 'm/s', category: 'velocity', decimals: 3, basis },
    collect((r) => r.vy)
  );
  const vzSamples = collect((r) => r.vz);
  const vzRow = buildSnapshotParameterRow(
    { id: 'vz', label: 'Vz Velocity', unit: 'm/s', category: 'velocity', decimals: 3, basis },
    vzSamples
  );
  const vRow = buildSnapshotParameterRow(
    {
      id: 'v',
      label: is3D ? 'Total 3D Speed |v|' : 'Total Speed |v|',
      unit: 'm/s',
      category: 'velocity',
      decimals: 3,
      basis,
      highlight: true,
    },
    collect((r) => r.speed)
  );
  const axRow = buildSnapshotParameterRow(
    {
      id: 'ax',
      label: accelFrameMode === 'specific_force_imu' ? 'Ax Specific Force' : 'Ax Acceleration',
      unit: 'm/s²',
      category: 'acceleration',
      decimals: 3,
      basis: accelBasisTag,
    },
    collect((r) => r.ax)
  );
  const ayRow = buildSnapshotParameterRow(
    {
      id: 'ay',
      label: accelFrameMode === 'specific_force_imu' ? 'Ay Specific Force' : 'Ay Acceleration',
      unit: 'm/s²',
      category: 'acceleration',
      decimals: 3,
      basis: accelBasisTag,
    },
    collect((r) => r.ay)
  );
  const azSamples = collect((r) => r.az);
  const azRow = buildSnapshotParameterRow(
    {
      id: 'az',
      label: accelFrameMode === 'specific_force_imu' ? 'Az Specific Force' : 'Az Acceleration',
      unit: 'm/s²',
      category: 'acceleration',
      decimals: 3,
      basis: accelBasisTag,
    },
    azSamples
  );
  const aRow = buildSnapshotParameterRow(
    {
      id: 'a',
      label:
        accelFrameMode === 'specific_force_imu'
          ? 'IMU Specific Force |a-g|'
          : is3D
            ? 'Total 3D Accel |a|'
            : 'Total Accel |a|',
      unit: 'm/s²',
      category: 'acceleration',
      decimals: 3,
      basis: accelBasisTag,
    },
    collect((r) => r.accelMag)
  );
  const gxRow = buildSnapshotParameterRow(
    { id: 'gx', label: 'Gx Component Load', unit: 'g', category: 'dynamics', decimals: 3, basis: accelBasisTag },
    collect((r) => r.gx)
  );
  const gyRow = buildSnapshotParameterRow(
    { id: 'gy', label: 'Gy Component Load', unit: 'g', category: 'dynamics', decimals: 3, basis: accelBasisTag },
    collect((r) => r.gy)
  );
  const gzSamples = collect((r) => r.gz);
  const gzRow = buildSnapshotParameterRow(
    { id: 'gz', label: 'Gz Component Load', unit: 'g', category: 'dynamics', decimals: 3, basis: accelBasisTag },
    gzSamples
  );
  const gRow = buildSnapshotParameterRow(
    {
      id: 'gForce',
      label: accelFrameMode === 'specific_force_imu' ? 'IMU Load Factor |G|' : 'Load Factor |G|',
      unit: 'g',
      category: 'dynamics',
      decimals: 3,
      basis: accelBasisTag,
    },
    collect((r) => r.gForce)
  );
  const machRow = buildSnapshotParameterRow(
    {
      id: 'mach',
      label: `Mach (a=${localSoundSpeed.toFixed(1)} m/s)`,
      unit: 'M',
      category: 'dynamics',
      decimals: 4,
      basis,
    },
    collect((r) => r.mach)
  );
  const keRow = buildSnapshotParameterRow(
    {
      id: 'kineticEnergy',
      label: `Kinetic Energy (m=${massKg.toFixed(2)} kg)`,
      unit: 'J',
      category: 'dynamics',
      decimals: 2,
      basis,
    },
    collect((r) => r.kineticEnergy)
  );

  const paramRows: SnapshotParameterRow[] = [xRow, yRow];
  if (is3D && zSamples.length > 0) paramRows.push(zRow);
  paramRows.push(dropRow, driftRow, rRow, pathRow, vxRow, vyRow);
  if (is3D && vzSamples.length > 0) paramRows.push(vzRow);
  paramRows.push(vRow, axRow, ayRow);
  if (is3D && azSamples.length > 0) paramRows.push(azRow);
  paramRows.push(aRow, gxRow, gyRow);
  if (is3D && gzSamples.length > 0) paramRows.push(gzRow);
  paramRows.push(gRow, machRow, keRow);

  if (analysisMode === '6DOF') {
    const rollSamples = collect((r) => r.roll);
    const pitchSamples = collect((r) => r.pitch);
    const yawSamples = collect((r) => r.yaw);
    if (rollSamples.length > 0 || pitchSamples.length > 0 || yawSamples.length > 0) {
      paramRows.push(
        buildSnapshotParameterRow(
          { id: 'roll', label: 'Roll Attitude (φ)', unit: 'deg', category: 'attitude', decimals: 2, basis },
          rollSamples
        ),
        buildSnapshotParameterRow(
          { id: 'pitch', label: 'Pitch Attitude (θ)', unit: 'deg', category: 'attitude', decimals: 2, basis },
          pitchSamples
        ),
        buildSnapshotParameterRow(
          { id: 'yaw', label: 'Yaw Attitude (ψ)', unit: 'deg', category: 'attitude', decimals: 2, basis },
          yawSamples
        )
      );
    }
  }

  // Reference-anchored net kinematics from refRow (t0) to lastValid obeying CoordinateConventionConfig
  const refRowIdx = Math.max(
    0,
    validRows.findIndex((r) => r.stepKey === refStepKey)
  );
  const startRow = validRows[refRowIdx];
  const endRow = validRows[validRows.length - 1];
  const durationSec = Math.max(0, endRow.rawTimeSec - startRow.rawTimeSec);

  const dispXWorld = endRow.activeStep.x - startRow.activeStep.x;
  const dispYWorld = endRow.activeStep.y - startRow.activeStep.y;
  const hasZDisp =
    is3D &&
    hasTriangulatedDepth(startRow.activeStep) &&
    hasTriangulatedDepth(endRow.activeStep);
  const dispZWorld = hasZDisp
    ? (endRow.activeStep.z as number) - (startRow.activeStep.z as number)
    : null;

  const dispX = applySign(dispXWorld, 'x');
  const dispY = applySign(dispYWorld, 'y');
  const dispZ = hasZDisp ? applySign(dispZWorld as number, 'z') : null;
  const netDisplacementM = Math.hypot(dispXWorld, dispYWorld, dispZWorld ?? 0);

  // Cumulative path strictly from t0 to t_end (sign-invariant scalar)
  const pathLengthM = Math.max(0, endRow.pathLength - startRow.pathLength);

  const signedVerticalDispM = resolvedGravAxis === 'Z' && dispZ !== null ? dispZ : dispY;
  const dropHeightM = Math.abs(signedVerticalDispM);
  const horizontalDriftM =
    resolvedGravAxis === 'Z' && hasZDisp ? Math.hypot(dispX, dispY) : Math.abs(dispX);

  const releaseSpeedMps = startRow.speed ?? vRow.initial ?? 0;
  const avgVelocityMagMps = durationSec > 1e-9 ? netDisplacementM / durationSec : 0;
  const meanSpeedMps = vRow.mean ?? avgVelocityMagMps;
  const pathMeanSpeedMps = durationSec > 1e-9 ? pathLengthM / durationSec : meanSpeedMps;
  const peakSpeedMps = vRow.peak ?? meanSpeedMps;
  const terminalSpeedMps = endRow.speed ?? vRow.terminal ?? meanSpeedMps;

  // Impact-window terminal speed mean (trailing K valid samples with finite speed)
  const validSpeedTail = validRows
    .map((r) => r.speed)
    .filter((v): v is number => v !== null && Number.isFinite(v))
    .slice(-terminalWindowSamples);
  const terminalWindowMeanSpeedMps =
    validSpeedTail.length > 0
      ? validSpeedTail.reduce((acc, val) => acc + val, 0) / validSpeedTail.length
      : terminalSpeedMps;

  const meanVerticalAccelMps2 =
    resolvedGravAxis === 'Z' && azRow.mean !== null ? azRow.mean : ayRow.mean ?? 0;

  // Click-jitter 1-sigma velocity uncertainty estimate
  const rawScale =
    calibration && typeof calibration.pixelsPerMeter === 'number' && calibration.pixelsPerMeter > 0
      ? calibration.pixelsPerMeter
      : calibration && typeof calibration.scale === 'number' && calibration.scale > 0
        ? calibration.scale
        : null;
  const mmPerPixel = rawScale !== null && rawScale > 0 ? 1000 / rawScale : null;
  const stepSigmaX = startRow.activeStep.sigmaX;
  const stepSigmaY = startRow.activeStep.sigmaY;
  let positionJitterUncertaintyM: number | null = null;
  if (
    typeof stepSigmaX === 'number' &&
    Number.isFinite(stepSigmaX) &&
    stepSigmaX > 0 &&
    typeof stepSigmaY === 'number' &&
    Number.isFinite(stepSigmaY) &&
    stepSigmaY > 0
  ) {
    positionJitterUncertaintyM = Math.hypot(stepSigmaX, stepSigmaY);
  } else if (rawScale !== null && rawScale > 0) {
    positionJitterUncertaintyM = 0.35 / rawScale;
  }

  const boundaryGain = Math.sqrt(9 + 16 + 1) / (2 * Math.max(1e-6, avgDt));
  const velocityJitterUncertaintyMps =
    positionJitterUncertaintyM !== null ? positionJitterUncertaintyM * boundaryGain : null;

  const summary: TelemetryRunSummary = {
    trackName: track.name,
    massKg,
    validCount: validRows.length,
    totalCount: track.steps.length,
    is3D,
    gravityAxis: resolvedGravAxis,
    coordinateConvention,
    accelFrameMode,
    originTareActive: relativeToOrigin,
    relativeTimeActive: useRelativeTime,
    releaseMode,
    releaseFromRestActive,
    t0Frame: origin.frame0,
    t0TimeSec: origin.t0,
    tEndFrame: endRow.frame,
    tEndTimeSec: endRow.displayTimeSec,
    durationSec,
    dropHeightM,
    signedVerticalDispM,
    horizontalDriftM,
    displacementXM: dispX,
    displacementYM: dispY,
    displacementZM: dispZ,
    netDisplacementM,
    pathLengthM,
    releaseSpeedMps,
    firstStepRawSpeedMps,
    avgVelocityMagMps,
    meanSpeedMps,
    pathMeanSpeedMps,
    peakSpeedMps,
    peakSpeedTimeSec: vRow.peakTimeSec,
    peakSpeedFrame: vRow.peakFrame,
    terminalSpeedMps,
    terminalWindowSamples,
    terminalWindowMeanSpeedMps,
    peakAccelMps2: aRow.peak ?? 0,
    peakGForce: gRow.peak ?? 0,
    peakAccelTimeSec: aRow.peakTimeSec,
    peakAccelFrame: aRow.peakFrame,
    meanAccelMps2: aRow.mean ?? 0,
    rmsAccelMps2: aRow.rms ?? 0,
    meanVerticalAccelMps2,
    velocityJitterUncertaintyMps,
    positionJitterUncertaintyM,
    soundSpeedMps: localSoundSpeed,
    peakMach: peakSpeedMps / localSoundSpeed,
    releaseKeJ: 0.5 * massKg * releaseSpeedMps * releaseSpeedMps,
    meanKeJ: 0.5 * massKg * meanSpeedMps * meanSpeedMps,
    peakKeJ: 0.5 * massKg * peakSpeedMps * peakSpeedMps,
    terminalKeJ: 0.5 * massKg * terminalSpeedMps * terminalSpeedMps,
    deltaPeJ: massKg * STANDARD_GRAVITY_MPS2 * dropHeightM,
    filterBasisLabel: filterDiagnostics.basisLabel,
    nyquistWarning: filterDiagnostics.nyquistWarning,
    rows: paramRows,
  };

  const fingerprintPayload = [
    track.id,
    origin.frame0,
    origin.t0.toFixed(6),
    relativeToOrigin ? 'T' : 'F',
    releaseMode,
    coordinateConvention.shortTag,
    accelFrameMode,
    filterDiagnostics.basisLabel,
    validRows.length,
    netDisplacementM.toFixed(6),
    pathLengthM.toFixed(6),
    peakSpeedMps.toFixed(6),
    terminalSpeedMps.toFixed(6),
    (aRow.peak ?? 0).toFixed(6),
  ].join('|');

  return {
    trackId: track.id,
    trackName: track.name,
    analysisMode,
    fps: resolvedFps,
    playbackFps: resolvedPlaybackFps,
    scalePxPerMeter: rawScale,
    mmPerPixel,
    coordConvention: effectiveLegacyCoordConv,
    coordinateConvention,
    accelFrameMode,
    testProfile,
    showTheoreticalFreeFallRef,
    plotStyleMode,
    normalizedScaleMode,
    showRawOverlay,
    originTareActive: relativeToOrigin,
    relativeTimeActive: useRelativeTime,
    releaseMode,
    firstStepRawSpeedMps,
    origin,
    filter: filterDiagnostics,
    activeSteps,
    rawSteps,
    rows,
    validRows,
    summary,
    sensorComparison,
    snapshotHash: computeDeterministicFingerprint(fingerprintPayload),
  };
}
