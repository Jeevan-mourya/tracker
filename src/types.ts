export type TrackingQualityStatus = 'ok' | 'low_conf' | 'occluded' | 'failed';

export type TrackingPointSource = 'auto' | 'manual' | 'predicted_hold';

export type SubPixelRefinementMethod =
  | 'saddle_quadratic'
  | 'dual_axis_tls'
  | 'saddle_tls_blend'
  | 'ic_lk_gauss_newton'
  | 'zncc_parabolic'
  | 'zncc_bicubic'
  | 'circular_centroid'
  | 'manual_override'
  | 'predicted_hold';

export interface TrackingDiagnostics {
  source: TrackingPointSource;
  confidence: number;
  zncc: number;
  psr: number;
  saddleScore: number;
  angleDeg: number;
  radiusPx: number;
  status: TrackingQualityStatus;
  subpixelMethod: SubPixelRefinementMethod;
  /** Forward-Backward tracking consistency discrepancy (pixels) */
  fbErrorPx?: number;
  /** Reverse Forward-Backward normalized correlation score in [-1, 1] */
  fbCorr?: number;
  /** Forward-Backward verification outcome */
  fbStatus?: 'checked' | 'skipped_oob' | 'ill_conditioned' | 'low_corr';
  /** 2x2 IC-LK template Hessian condition number (lower = better 2D corner/blob localization) */
  hessianCond?: number;
  /** True when static-camera median background suppression was active on this frame */
  bgSubActive?: boolean;
  /** Zero-phase local polynomial kinematic consistency residual (pixels) */
  kinematicResidualPx?: number;
  /** True when flagged as an isolated kinematic spike by the post-run consistency audit */
  isKinematicOutlier?: boolean;
  warning?: string;
}

export interface PointStep {
  frame: number;
  time: number; // in seconds
  px: number; // raw pixel X in video (or Camera 1)
  py: number; // raw pixel Y in video (or Camera 1)
  x: number; // calibrated world X (meters)
  y: number; // calibrated world Y (meters)
  z?: number; // calibrated world Z (meters, for 3D analysis)
  cam1?: { px: number; py: number } | null; // Camera 1 raw pixel coordinates
  cam2?: { px: number; py: number } | null; // Camera 2 raw pixel coordinates
  cam1Px?: number; // Flat pixel X Camera 1
  cam1Py?: number; // Flat pixel Y Camera 1
  cam2Px?: number; // Flat pixel X Camera 2
  cam2Py?: number; // Flat pixel Y Camera 2
  residual?: number; // Reprojection residual in pixels / meters
  vx?: number | null; // m/s
  vy?: number | null; // m/s
  vz?: number | null; // m/s (3D)
  v?: number | null; // speed (m/s, sqrt(vx^2 + vy^2 + vz^2))
  ax?: number | null; // m/s²
  ay?: number | null; // m/s²
  az?: number | null; // m/s² (3D)
  a?: number | null; // acceleration magnitude (m/s²)
  kineticEnergy?: number | null; // Joules
  potentialEnergy?: number | null; // Joules
  totalEnergy?: number | null; // Joules
  // 2D Image Plane Reprojection Residual: mean ray reprojection discrepancy in PIXELS (not 3D error)
  triangulationResidual?: number | null; // pixels
  reprojErrorPx?: number | null; // pixels (canonical alias for epipolar/PnP reprojection error)
  // Independent Physical 3D Ground-Truth Reference (when surveyed or physically measured)
  referenceX?: number | null; // meters
  referenceY?: number | null; // meters
  referenceZ?: number | null; // meters
  // Physical 3D Reconstruction Error: ||X_reconstructed - X_reference|| (meters)
  // ONLY populated when independent ground truth is supplied; undefined/null otherwise
  reconstructionError3D?: number | null;
  slantRange?: number | null; // Slant range to target R = sqrt(x^2 + y^2 + z^2) in meters
  azimuthDeg?: number | null; // Azimuth angle in degrees (Yaw)
  elevationDeg?: number | null; // Elevation angle in degrees (Pitch)
  rollDeg?: number | null; // Roll angle in degrees
  roll?: number | null; // Optional direct alias for Roll angle in degrees
  pitch?: number | null; // Optional direct alias for Pitch angle in degrees
  yaw?: number | null; // Optional direct alias for Yaw angle in degrees
  machNumber?: number | null; // Speed in Mach
  gForce?: number | null; // Total acceleration in Gs (a / 9.80665)
  // High-speed stereo asynchronous tracking metadata (when Cam 1 & Cam 2 frame rates differ)
  cam1Time?: number;
  cam2Time?: number;
  cam2Frame?: number;
  /** Unified event-time clock tau (seconds, anchored at tau = 0 at both cameras' startFrame) */
  eventTimeSec?: number;
  /** Original integer frame index from Cam 1 (exact or closest bracket) */
  sourceCam1Frame?: number;
  /** Original integer frame index from Cam 2 (exact or closest bracket) */
  sourceCam2Frame?: number;
  /** Independent normalized metric coordinates (meters) for Cam 1 and Cam 2 */
  cam1Metric?: { x: number; y: number } | null;
  cam2Metric?: { x: number; y: number } | null;
  isInterpolatedCam1?: boolean;
  isInterpolatedCam2?: boolean;
  isInterpolated?: boolean;
  rejected?: boolean; // If true, observation is rejected and treated as a gap in plots
  rejectionCode?: DltRejectionCode; // Structured machine-readable DLT rejection code
  rejectionReason?: string; // Human-readable numeric reason displayed on [REJECTED] tooltip
  valid?: boolean; // Explicit 6-DOF / tracking validity flag (false indicates occluded or invalid solve)
  temporalDeltaSeconds?: number;
  // Angular velocities & accelerations (deg/s, deg/s^2)
  omegaRoll?: number | null;
  omegaPitch?: number | null;
  omegaYaw?: number | null;
  alphaRoll?: number | null;
  alphaPitch?: number | null;
  alphaYaw?: number | null;
  // 1-Sigma Pose Uncertainties propagated from SE(3) Covariance Matrix Sigma_xi = s_0^2 (J^T W J)^{-1}
  sigmaX?: number | null; // meters (1-sigma)
  sigmaY?: number | null; // meters (1-sigma)
  sigmaZ?: number | null; // meters (1-sigma)
  sigmaRoll?: number | null; // degrees (1-sigma)
  sigmaPitch?: number | null; // degrees (1-sigma)
  sigmaYaw?: number | null; // degrees (1-sigma)
  reprojectionRMSE?: number | null; // pixels
  errorPct?: number | null; // %
  accuracyPct?: number | null; // %
  residualAbs?: number | null; // native physical units
  // Visible marker counts per rigid body group at frame t
  markerCountA?: number;
  markerCountL?: number;
  markerCountM?: number;
  // Multi-body relative reference frame telemetry for Store Separation (M wrt L, M wrt A, L wrt A, camera_world)
  relativeFrames?: {
    [key in RelativeReferenceFrameMode]?: {
      x: number;
      y: number;
      z: number;
      roll: number;
      pitch: number;
      yaw: number;
      rmsePx?: number;
      sigmaX?: number;
      sigmaY?: number;
      sigmaZ?: number;
      sigmaRoll?: number;
      sigmaPitch?: number;
      sigmaYaw?: number;
    };
  };
  // Virtual Critical Points transformed at frame t (e.g., Missile CG, Nose Tip, Aft Upper Fin Tip, Tail Boattail)
  virtualPoints?: {
    [virtualPointId: string]: {
      name: string;
      x: number; // in M_wrt_L (meters)
      y: number;
      z: number;
      clearanceM: number; // Euclidean clearance distance ||P_virt^L - P_ref^L||_2 in meters
      xAircraft?: number; // in M_wrt_A (meters)
      yAircraft?: number;
      zAircraft?: number;
      sigmaX?: number;
      sigmaY?: number;
      sigmaZ?: number;
    };
  };
  // Unique collision-free identifier for multi-rate fused stereo knots & single-camera steps
  stepKey?: string;
  // True when only one stereo camera has an observation at this event time (preserves Cam 1 marks before Cam 2 overlap)
  isMonocularOnly?: boolean;
  monocularCamera?: 'cam1' | 'cam2';
  /** Per-frame sub-pixel auto-tracking & manual override provenance diagnostics */
  tracking?: TrackingDiagnostics;
}

export interface VirtualPoint3D {
  id: string;
  name: string;
  x: number; // Known Leica ACS / Missile Body X coordinate (m)
  y: number; // Known Leica ACS / Missile Body Y coordinate (m)
  z: number; // Known Leica ACS / Missile Body Z coordinate (m)
}

export interface ClearanceEnvelopeSummary {
  virtualPointId: string;
  virtualPointName: string;
  minClearanceMeters: number;
  minDistanceMeters: number;
  closestApproachFrame: number;
  closestApproachTimeSec: number;
  closestApproachTime: number;
}

export type AnalysisMode = '2D' | '3D' | '6DOF';

export type TrackFootprint = 'circle' | 'crosshair' | 'diamond' | 'square';

export interface CameraObservationStep {
  frame: number;
  px: number;
  py: number;
  ptsSec?: number;
  eventTimeSec?: number;
  metricX?: number;
  metricY?: number;
  confidence?: number;
  valid?: boolean;
  /** Per-frame sub-pixel auto-tracking & manual override provenance diagnostics */
  tracking?: TrackingDiagnostics;
}

export interface CameraMetricCalibration {
  originPx: { x: number; y: number };
  axisAngleRad: number;
  stickP1: { x: number; y: number };
  stickP2: { x: number; y: number };
  stickLengthM: number;
  pxPerMeter: number;
  visible: boolean;
  locked: boolean;
  unit: 'm' | 'cm' | 'mm' | 'ft';
}

export type StereoSyncMode = 'exact-fps' | 'span-lock';
export type SharedAxisFusionMode = 'precision-weighted' | 'equal-mean';

export interface CadenceDiagnostic {
  cameraId: 'cam1' | 'cam2';
  sampleCount: number;
  irregularCadenceDetected: boolean;
  suspectedPeriod: number | null;
  medianStepDelta: number;
  jumpRatioMax: number;
  droppedFrameCount: number;
  timestampSource:
    | 'irig-b'
    | 'container-pts'
    | 'rvfc-pts'
    | 'local-cadence-recovery'
    | 'nominal-fps'
    | 'span-lock';
  summary: string;
}

export interface MetricScaleParityDiagnostic {
  cam1PxPerMeter: number;
  cam2PxPerMeter: number;
  scaleRatio: number;
  sharedAxisLabel: 'Y' | 'X';
  overlapSampleCount: number;
  /** Absolute shared-axis RMS difference in mm between Cam 1 and Cam 2 */
  sharedAxisRmsMm: number | null;
  sharedAxisMaxDiffMm: number | null;
  /** Displacement-relative shared-axis RMS in mm (comparing dq_1(tau) vs dq_2(tau) from tau=0) */
  displacementRmsMm: number | null;
  displacementMaxDiffMm: number | null;
  /** Mean signed offset (q_1 - q_2) along shared axis in meters */
  meanOriginOffsetM: number | null;
  /** True when displacement RMS is nominal (<= 5 mm) while absolute RMS is elevated solely due to origin offset */
  originOffsetOnly: boolean;
  fusionMode: SharedAxisFusionMode;
  cam1Weight: number;
  cam2Weight: number;
  status: 'nominal' | 'caution' | 'mismatch' | 'insufficient-data';
}

export interface LayoutSplitRatios {
  workspaceLayout?: string;
  dualLayout?: 'side-by-side' | 'stacked' | 'cam1-only' | 'cam2-only';
  leftPaneRatio?: number;
  plotTableRatio?: number;
  leftPaneWidthPct?: number;
  topRightHeightPct?: number;
  leftTopHeightPct?: number;
}

export interface Track {
  id: string;
  name: string;
  color: string;
  mass: number; // in kg
  footprint: TrackFootprint;
  steps: PointStep[];
  /** Strictly separated raw 2D observation stream for Camera 1 (keyed by native f1) */
  stepsCam1?: CameraObservationStep[];
  /** Strictly separated raw 2D observation stream for Camera 2 (keyed by native f2) */
  stepsCam2?: CameraObservationStep[];
  visible: boolean;
  showVectors: boolean;
  showTrails: boolean;
  showLabels: boolean;
  rigidBodyGroup?: 'A' | 'L' | 'M';
  surveyMarkerId?: string;
  virtualPointsCatalog?: VirtualPoint3D[];
  clearanceEnvelope?: Record<string, ClearanceEnvelopeSummary>;
  overallMinClearance?: ClearanceEnvelopeSummary;
}

export interface Calibration {
  active: boolean;
  pointA: { x: number; y: number }; // video pixel coordinates
  pointB: { x: number; y: number };
  p1?: { x: number; y: number };
  p2?: { x: number; y: number };
  x1?: number; // partial stick alias for pointA.x
  y1?: number; // partial stick alias for pointA.y
  x2?: number; // partial stick alias for pointB.x
  y2?: number; // partial stick alias for pointB.y
  realLength: number; // known length in user's unit
  worldLength?: number; // partial stick alias for realLength
  length?: number;
  unit: 'm' | 'cm' | 'mm' | 'ft';
  scale: number; // pixels per meter
  pixelsPerMeter?: number;
  locked: boolean;
  visible: boolean;
  isCalibrated?: boolean;
  lensDistortion?: LensDistortionParams;
  lensDistortionCalibrated?: boolean;
  scaleToleranceRel?: number; // Half-width relative calibration bar tolerance a_L / L (default 0.0005)
}

export interface CoordinateAxes {
  origin: { x: number; y: number }; // video pixel coordinates of (0,0)
  angle: number; // degrees, positive counter-clockwise from horizontal
  visible: boolean;
  locked: boolean;
  gridVisible: boolean;
}

export type ContainerFpsSource =
  | 'ffprobe'
  | 'mp4-stts'
  | 'mp4-moof'
  | 'avi-strh'
  | 'avi-avih'
  | 'webm-ebml'
  | 'measured-rvfc'
  | 'manual'
  | 'default';

export interface ContainerFpsTimingMeta {
  /** Human-readable detection method label (e.g. 'ISO BMFF (moov/mdhd/stts)', 'Electron Offline FFprobe', 'Empirical RVFC') */
  detectionMethod: string;
  /** Byte offset of the parsed MP4 moov box when applicable */
  moovOffset?: number;
  /** ISO BMFF mdhd timescale (ticks/sec) */
  timescale?: number;
  /** Dominant ISO BMFF stts / trun sample duration delta in timescale ticks */
  sampleDelta?: number;
  /** Number of stts run-length entries in MP4 */
  sttsEntryCount?: number;
  /** Optional ISO BMFF elst edit-list media offset in timescale ticks */
  elstOffsetTicks?: number;
  /** RIFF/AVI strh dwRate */
  dwRate?: number;
  /** RIFF/AVI strh dwScale */
  dwScale?: number;
  /** WebM/MKV EBML DefaultDuration in nanoseconds */
  defaultDurationNs?: number;
  /** Number of frame deltas measured by RVFC */
  rvfcSampleCount?: number;
  /** Median frame delta in milliseconds measured by RVFC */
  rvfcMedianDeltaMs?: number;
  /** Exact detected rational/measured FPS */
  exactFps?: number;
  /** Nominal container r_frame_rate when available */
  rFrameRate?: number;
  /** Average container avg_frame_rate when available */
  avgFrameRate?: number;
  /** Total frame count reported by container */
  frameCount?: number | null;
  /** Total duration in seconds reported by container */
  durationSec?: number | null;
  /** True if container has variable frame rate (VFR) */
  isVfr?: boolean;
  /** Exact reason if all automated detection tiers fell back to 30 fps Default */
  failureReason?: string;
}

export interface ClipSettings {
  startFrame: number;
  endFrame: number;
  stepSize: number;
  fps: number; // Effective physics capture frame rate (defaults 1:1 to containerFps unless user manually sets high-speed Capture FPS)
  startTime: number; // Start time in seconds (t0)
  frameDt: number; // Time step per frame step (dt = stepSize / fps)
  dt: number; // Alias for backward compatibility
  totalFrames: number;
  playbackFps?: number; // Container video playback rate (synced with containerFps)
  /** Exact container playback FPS used strictly for video stepping, seeking, and auto-track advancement */
  containerFps?: number;
  /** Default true: automatically extract Container FPS from ffprobe / binary container headers / RVFC */
  containerFpsAuto?: boolean;
  /** Provenance of detected or overridden Container FPS */
  containerFpsSource?: ContainerFpsSource;
  /** Honest confidence tier for Container FPS measurement */
  containerFpsConfidence?: 'exact' | 'measured' | 'fallback';
  /** Raw container timing atom values for the Timing Proof Inspector popover */
  containerFpsMeta?: ContainerFpsTimingMeta;
  /** True if container uses Variable Frame Rate (VFR) sample durations */
  isVfr?: boolean;
  /** Strictly manual High-Speed Capture FPS for physics Δt (never guessed from filenames or tags) */
  captureFps?: number;
  /** True only when user explicitly entered a manual Capture FPS (otherwise tracks containerFps 1:1) */
  captureFpsManual?: boolean;
  cameraModel?: string; // e.g. "Photron FASTCAM SA-Z", "Phantom v2512"
  timeUnit?: 'auto' | 's' | 'ms' | 'us' | 'ns'; // Unit for display
  shutterSpeed?: string; // e.g. "1/100,000 s" or "5 µs"
  userTrimmed?: boolean; // Set when restored from project or explicitly trimmed by user so loadedmetadata preserves bounds
  initialized?: boolean; // Set once container/video metadata has hydrated this camera's clip bounds
  /** Optional true per-frame container/hardware timestamps in seconds (PTS / IRIG-B) */
  frameTimestampsSec?: number[];
  /** Source of per-frame timestamps when extracted */
  ptsSource?: 'irig-b' | 'container-pts' | 'nominal-fps';
}

export type SixDofChannel = 'x' | 'y' | 'z' | 'roll' | 'pitch' | 'yaw';

export type PlotVariable =
  | 't'
  | 'x'
  | 'y'
  | 'z'
  | 'distX'
  | 'distY'
  | 'distZ'
  | 'pitch'
  | 'yaw'
  | 'roll'
  | 'pathLength'
  | 'vx'
  | 'vy'
  | 'vz'
  | 'v'
  | 'ax'
  | 'ay'
  | 'az'
  | 'a'
  | 'omegaRoll'
  | 'omegaPitch'
  | 'omegaYaw'
  | 'alphaRoll'
  | 'alphaPitch'
  | 'alphaYaw'
  | 'kineticEnergy'
  | 'potentialEnergy'
  | 'totalEnergy'
  | 'mach'
  | 'gForce'
  | 'slantRange'
  | 'errorPct'
  | 'xGlobal'
  | 'yGlobal'
  | 'zGlobal'
  | 'dropDepth'
  | 'gx'
  | 'gy'
  | 'gz'
  | 'flightPathAngle'
  | 'headingAngle'
  | 'sensorResidual'
  | 'reprojResidualPx'
  | 'triangulationSkewMm';

export type GraphAxisVariable = 't' | PlotVariable;

export type GraphTransformMode = 'signed' | 'abs' | 'magnitude' | 'path_length';

export type GraphViewLayout = 'dual-sync' | 'overlay' | 'single' | 'multi-stack' | 'telemetry-6dof' | 'sensor-strip';

export type PlotStyleMode = 'sensor' | 'normalized' | 'standard';

export type NormalizedScaleMode = 'pct_peak' | 'unit_0_1';

export type ReleaseBoundaryMode = 'free' | 'rest_clamped';

export type SaeCfcClass = 60 | 180 | 600 | 1000;

export type AngleWrapMode = 'unwrapped' | 'shortest';

export type AngleUnit = 'deg' | 'rad';

export type AerospaceCoordConvention = 'ENU_Z_UP' | 'NED_Z_DOWN';

export type CoordinateConventionPreset =
  | 'AEROSPACE_NED'
  | 'RANGE_ENU'
  | 'OPTICAL_2D_Y_DOWN'
  | 'OPTICAL_2D_Y_UP'
  | 'CUSTOM';

export interface CoordinateConventionConfig {
  preset: CoordinateConventionPreset;
  signX: 1 | -1;
  signY: 1 | -1;
  signZ: 1 | -1;
  verticalAxis: 'Y' | 'Z';
  positiveDown: boolean;
  label: string;
  shortTag: string;
}

export type AccelFrameMode = 'kinematic' | 'specific_force_imu';

export type TestProfileId = 'drop_test' | 'ballistic' | 'six_dof';

export type RelativeReferenceFrameMode = 'M_wrt_L' | 'M_wrt_A' | 'L_wrt_A' | 'camera_world';

export type SignalFilterType = 'raw' | 'savgol' | 'butterworth' | 'butterworth_zp' | 'cfc_j211';

export interface SignalFilterConfig {
  type: SignalFilterType;
  windowSize: number; // e.g. 5, 7, 9, 11, 15, 21 for Savitzky-Golay
  polyOrder: 2 | 3; // 2 or 3 for Savitzky-Golay
  cutoffHz: number; // Cutoff frequency in Hz for 4th-order zero-phase Butterworth
  /** SAE J211/1 Channel Frequency Class when type === 'cfc_j211' (fc = 1.6667 * CFC) */
  cfcClass?: SaeCfcClass;
}

export interface ReferenceSensorColumnMap {
  timeCol: string;
  valueCol: string;
  targetChannel: PlotVariable;
  unit: string;
  scaleFactor?: number;
}

export interface ReferenceSensorCsvDataset {
  id: string;
  name: string;
  rawCsvText: string;
  headers: string[];
  rows: Array<Record<string, number>>;
  timeOffsetSec: number;
  columnMap: ReferenceSensorColumnMap;
  active: boolean;
}

export interface SensorComparisonMetrics {
  channel: PlotVariable;
  unit: string;
  sensorName: string;
  timeOffsetSec: number;
  overlapCount: number;
  rmse: number;
  maxAbsError: number;
  peakTimingLagMs: number;
  rSquared: number;
  opticalPeakValue: number;
  opticalPeakTimeSec: number;
  sensorPeakValue: number;
  sensorPeakTimeSec: number;
  alignedPoints: Array<{
    timeSec: number;
    frame: number;
    opticalValue: number;
    sensorValue: number;
    residual: number;
  }>;
}

export type PublicationPlotTheme = 'publication-light' | 'tactical-dark';

export type ChannelSignMode = 'standard' | 'inverted' | 'abs_positive';

export interface ChannelSignRule {
  channel: SixDofChannel;
  directionLabel: string; // e.g. 'Towards Nose (Forward)', 'Towards Right (Starboard)', 'Downwards (Nadir)'
  mode: ChannelSignMode;
  multiplier: 1 | -1;
  rectify: 'signed' | 'abs_positive';
}

export type SixDofSignMatrixConfig = Record<SixDofChannel, ChannelSignRule>;

export type MetrologyGrade = 'A' | 'B' | 'C';

export type GuardBandConformityStatus =
  | 'CONFORMING'
  | 'INDETERMINATE / GUARD-BAND RISK'
  | 'NON-CONFORMING';

export type GumUncertaintyType = 'Type A' | 'Type B';

export type GumDistributionType = 'Normal' | 'Rectangular' | 'Triangular';

export interface GuardBandEvaluation {
  id: string;
  label: string;
  measuredValue: number;
  expandedUncertainty: number;
  toleranceLimit: number;
  unit: string;
  boundDirection: 'upper' | 'lower';
  status: GuardBandConformityStatus;
  summary: string;
}

export interface FrameErrorMetrics {
  stepKey?: string;
  frame: number;
  value: number | null;
  xValue?: number | null;
  sigmaAbs: number;
  xSigmaAbs?: number;
  errorPct: number;
  xErrorPct?: number;
  yErrorPct?: number;
  accuracyPct: number;
  residualAbs: number;
  absoluteUncertainty: number;
  reprojResidualPx: number | null;
  triangulationSkewMm: number;
  isOutlier2Sigma: boolean;
}

export interface MetrologyBudgetSource {
  id: string;
  sourceLabel: string;
  name: string;
  category: 'calibration' | 'centroid' | 'reprojection' | 'temporal_sync' | 'lever_arm' | 'kinematic_filter' | 'distortion';
  /** NABL-141 / JCGM 100 Type A (statistical) vs Type B (non-statistical) */
  uncertaintyType?: GumUncertaintyType;
  /** Probability distribution model */
  distribution?: GumDistributionType;
  /** Divisor converting half-width/bound to 1-sigma standard uncertainty (1, sqrt(3), sqrt(6), k_cert) */
  divisor?: number;
  /** Input half-width or bound (a_i) in source unit such that halfWidth / divisor === standardUncertainty */
  halfWidth?: number;
  /** Sensitivity coefficient c_i */
  sensitivityCoeff?: number;
  /** 1-sigma standard uncertainty u_i in base physical unit (m for spatial, deg for rotational) */
  standardUncertainty?: number;
  /** Degrees of freedom nu_i (n - 1 for Type A; Infinity for Type B) */
  degreesOfFreedom?: number;
  /** Physical unit for halfWidth and standardUncertainty (e.g. 'm', 'deg') */
  unit?: string;
  contributionPct: number;
  errorPct: number;
  shareOfTotalPct: number;
  sharePct: number;
  absoluteValueStr: string;
  physicalResidualLabel: string;
  standardRef: string;
  description: string;
}

export interface MetrologySubDomainReport {
  domain: 'translational' | 'rotational';
  combinedStandardUncertainty: number; // u_c in base unit (m or deg)
  expandedUncertainty9545: number; // U_95.45 = k * u_c in base unit (m or deg)
  effectiveDegreesOfFreedom: number; // nu_eff
  coverageFactorK: number; // k_95.45(nu_eff) from GUM Table G.2
  span: number;
  spanNormalizedNrmsePct: number | null;
  expandedUncertaintyPct: number | null;
  unit: string;
  grade: MetrologyGrade;
  gradeLabel: string;
  budgetBreakdown: MetrologyBudgetSource[];
}

export interface AnalysisErrorReport {
  mode: '2D' | '3D' | '6DOF' | '2d' | '3d_stereo' | '6dof';
  profileId?: string;
  profileVersion?: string;
  channelName: string;
  channelLabel: string;
  varX: GraphAxisVariable;
  varY: PlotVariable;
  isParametric: boolean;
  sampleCount: number;
  totalSampleCount?: number;
  validFramePct?: number;
  spanY: number;
  refFloorY: number;
  effectiveDenominatorY: number;
  characteristicScale: number;
  spanX?: number;
  refFloorX?: number;
  effectiveDenominatorX?: number;
  meanErrorPct: number;
  rmsErrorPct: number; // NRMSE % (0 when micro-displacement regime; use spanNormalizedNrmsePct for nullable)
  nrmsePct: number; // Alias for rmsErrorPct
  /** Null when spatial span S < 0.10 m (Micro-Displacement Regime) so UI/reports never divide by S -> 0 */
  spanNormalizedNrmsePct?: number | null;
  isMicroDisplacementRegime?: boolean;
  maxErrorPct: number;
  worstFrameIndex: number;
  p95ErrorPct: number; // Expanded U_95.45 % (or channel 2-sigma bound)
  overallAccuracyPct: number; // Math.max(0, 100 - rmsErrorPct)
  absoluteRMSE: number; // Combined standard uncertainty u_c (m in 2D/3D/6DOF trans, or channel unit)
  unit: string;
  xAbsoluteRMSE?: number; // For parametric plots (varX !== 't')
  xUnit?: string;
  /** Welch-Satterthwaite effective degrees of freedom nu_eff */
  effectiveDegreesOfFreedom?: number;
  /** Exact GUM Table G.2 Student's t coverage factor k_95.45(nu_eff) with Cl. G.4.1 floor truncation */
  coverageFactorK?: number;
  /** Expanded uncertainty U_95.45 = k(nu_eff) * u_c in base physical unit (m or deg) */
  expandedUncertaintyAbs?: number;
  /** Expanded uncertainty relative to spatial span (U_95.45 / S) * 100%, or null in micro-displacement regime */
  expandedUncertaintyPct?: number | null;
  /** Mean optical epipolar / PnP reprojection RMS in pixels (null when 3D Orthogonal Dual-Stick without DLT) */
  meanReprojResidualPx: number | null;
  meanReprojectionErrorPx: number | null;
  /** Raw mean 3D ray skew or shared-axis parity RMS in mm */
  meanTriangulationSkewMm: number;
  /** True when empirical 11-parameter DLT is active in 3D mode */
  isDltCalibrated?: boolean;
  /** Non-empty notice when 2D lens radial distortion is uncalibrated */
  lensDistortionNotice?: string | null;
  /** CSIR-NPL / NABL certificate expiry flag and overdue days */
  certificateExpired?: boolean;
  daysPastExpiry?: number;
  certificateExpiryNotice?: string | null;
  /** Local moist-air speed of sound a(T, P, RH) and active thermal scale correction applied */
  ambientSoundSpeedMps?: number;
  thermalScaleFactor?: number;
  thermalCorrectionPpm?: number;
  /** Separate filter-attenuated derivative noise bounds (never mixed into positional RSS) */
  derivativeBounds?: {
    sigmaVelocityMps: number;
    sigmaAccelMps2: number;
    etaFilt: number;
  };
  /** 6-DOF active marker counts summary */
  markerCountsSummary?: {
    meanA: number;
    meanL: number;
    meanM: number;
    minM: number;
  };
  /** Separate translational & rotational GUM reports (populated in 6-DOF mode) */
  translationalReport?: MetrologySubDomainReport;
  rotationalReport?: MetrologySubDomainReport;
  /** IS/ISO/IEC 17025:2017 Clause 7.8.6 Guard-Band conformity status */
  guardBandStatus?: GuardBandConformityStatus;
  guardBandEvaluations?: GuardBandEvaluation[];
  decisionRuleStatement?: string;
  softwareClassification?: string;
  gradeGateReasons?: string[];
  filterAttenuationFactor: number; // eta_filt = min(1, sqrt(2 * fc * dt))
  metrologyGrade: MetrologyGrade;
  certificationGrade?: MetrologyGrade;
  /** Clean unprefixed tier title (e.g., 'PRECISION ANALYTICAL (NABL-141 VERIFIED)') */
  metrologyGradeLabel: string;
  gradeDescription: string;
  budgetBreakdown: MetrologyBudgetSource[];
  frameMetrics: FrameErrorMetrics[];
  perFrame: FrameErrorMetrics[];
}


export interface GraphConfig {
  varY: PlotVariable;
  varX: GraphAxisVariable;
  selectedChannels?: SixDofChannel[];
  transformMode: GraphTransformMode;
  transformModeX?: 'signed' | 'abs';
  invertVarX?: boolean;
  panel2TransformMode?: 'abs' | 'magnitude' | 'path_length';
  viewMode: GraphViewLayout;
  referenceFrameT0?: number | null;
  relativeToOrigin?: boolean;
  useRelativeTime?: boolean;
  /** Explicit release boundary condition: 'free' (2nd-order finite diff, never clamped) or 'rest_clamped' (v(t0)=0 with spike-free quadratic boundary accel) */
  releaseMode?: ReleaseBoundaryMode;
  /** Legacy boolean alias synchronized with releaseMode === 'rest_clamped' */
  releaseFromRestAtT0?: boolean;
  /** Live plot presentation: 'sensor' (engineering SI trace), 'normalized' (% peak / 0-1), or legacy 'standard' */
  plotStyleMode?: PlotStyleMode;
  /** Scaling mode when plotStyleMode === 'normalized' */
  normalizedScaleMode?: NormalizedScaleMode;
  /** Show faint unfiltered RAW trace behind active filtered engineering trace */
  showRawOverlay?: boolean;
  /** Number of trailing samples averaged for impact-window terminal speed (default 3) */
  terminalWindowSamples?: number;
  angleWrapMode?: AngleWrapMode;
  angleUnit?: AngleUnit;
  coordConvention?: AerospaceCoordConvention;
  /** Unified flexible coordinate & sign convention preset + custom overrides */
  coordinateConvention?: CoordinateConventionConfig;
  /** Acceleration reference mode: 'kinematic' (inertial a) or 'specific_force_imu' (a - g_vec, matching raw onboard IMU) */
  accelFrameMode?: AccelFrameMode;
  /** One-click test-type workflow profile synchronizing tare, release mode, sign convention, and report graphs */
  testProfile?: TestProfileId;
  /** Show theoretical vacuum free-fall reference curves (1/2 g t^2 and sqrt(2 g h)) on drop/speed-vs-drop plots */
  showTheoreticalFreeFallRef?: boolean;
  channelSignConfig?: SixDofSignMatrixConfig;
  signConventionMatrix?: Record<string, any>;
  referenceFrameMode?: RelativeReferenceFrameMode;
  activeVirtualPointId?: string;
  showUncertaintyBand?: boolean;
  publicationTheme?: PublicationPlotTheme;
  dualGraphSplitPct?: number; // Top/Bottom ratio in Dual-Sync mode (0 = Bottom Only, 50 = Dual 50/50, 100 = Top Only)
  showSettingsDrawer?: boolean;
  invertChannels?: Partial<Record<SixDofChannel, boolean>>;
  filterConfig?: SignalFilterConfig;
  showOverlayDistance?: boolean;
  showLegend?: boolean;
  fitType?: FitType;
  zoomDomainX?: [number, number] | null;
  zoomDomainY?: [number, number] | null;
}

export interface StereoSyncConfig {
  anchorFrameCam1: number; // n
  anchorFrameCam2: number; // m
  fpsCam1: number; // f1
  fpsCam2: number; // f2
  toleranceSec: number; // tolerance, e.g. 0.005 s (5ms)
  playbackMaster: 'cam1' | 'cam2' | 'both';
  clipInCam1?: number;
  clipOutCam1?: number;
  clipInCam2?: number;
  clipOutCam2?: number;
  /** Exact signed sub-frame IRIG-B residual (t_cam2(m) - t_cam1(n)) in seconds for cubic-spline triangulation */
  subFrameResidualSec?: number;
  /** Formatted IRIG-B t=0 epoch timestamp (DDD:HH:MM:SS.mmmmmm, WinAnsi-safe ASCII) */
  irigOriginIso?: string;
  /** Numeric IRIG-B t=0 epoch in seconds since start of year / Unix epoch */
  irigOriginEpochSec?: number;
  /** True when anchors were computed via automatic IRIG-B timestamp synchronization */
  irigSyncActive?: boolean;
  /** Stereo synchronization mapping mode ('exact-fps' default anchored at start frames, or 'span-lock' u in [0,1]) */
  syncMode?: StereoSyncMode;
  /** Optional user-controlled local step-ratio dropped-frame recovery for CFR clips lacking true PTS */
  useLocalCadenceRecovery?: boolean;
}

export interface StereoSyncStatus {
  frameCam1: number;
  frameCam2: number;
  timeCam1: number;
  timeCam2: number;
  deltaTimeSyncSec: number;
  deltaTimeSyncMs: number;
  isSynchronized: boolean;
  status: 'synchronized' | 'within_tolerance' | 'outside_tolerance';
  message: string;
}

export interface CameraClipConfig {
  sourceName: string;
  sourceUrl?: string;
  fps: number;
  totalFrames: number;
  durationSec: number;
  syncAnchorFrame: number;
  currentFrame: number;
  clipInFrame: number;
  clipOutFrame: number;
  playbackSpeed: number;
  stepSize: number;
  startTimeSec: number;
  timeUnit?: 'auto' | 's' | 'ms' | 'us' | 'ns';
}

export type WorkspaceAnalysisMode = '2D' | '3D' | '6DOF';

export interface ProjectMediaRef {
  fileName: string;
  expectedFileSize?: number;
  durationSec?: number;
  frameCount?: number;
  width?: number;
  height?: number;
  sensorFps?: number;
  sha256Partial?: string;
  relativePath?: string;
  absolutePath?: string;
}

export interface VideoTelemetryMetadata {
  fileName: string;
  fileSize?: number;
  duration?: number;
  width: number;
  height: number;
  sensorFps: number;
  totalFrames: number;
  bitDepth?: number;
  irigOriginIso?: string;
  diskBacked?: boolean;
}

export interface SavedProjectData {
  format?: 'TRACKER_6DOF_PROJECT' | 'tracker-video-analysis-project';
  schemaVersion?: 1 | 2;
  version: string; // '2.2.0'
  appVersion?: string;
  savedAtIST?: string;
  payloadChecksumSha256?: string;
  analysisMode: WorkspaceAnalysisMode;
  timestamp: string;
  experimentTitle: string;
  currentExpId?: string;
  activeTrackId?: string;
  currentFrame?: number;
  currentFrameCam2?: number;
  isSynthetic?: boolean;
  syntheticType?: string;
  videoMetadata?: VideoTelemetryMetadata;
  videoMetadataCam2?: VideoTelemetryMetadata;
  mediaRefCam1?: ProjectMediaRef;
  mediaRefCam2?: ProjectMediaRef;
  referenceSensorCsv?: ReferenceSensorCsvDataset | null;
  extensions?: Record<string, unknown>;
  sixDofState?: {
    referenceFrameMode?: RelativeReferenceFrameMode;
    activeVirtualPointId?: string;
    coordConvention?: AerospaceCoordConvention;
    channelSignConfig?: SixDofSignMatrixConfig;
    filterConfig?: SignalFilterConfig;
    fiducialCount?: number;
    poseCount?: number;
    activeModelId?: string;
    mWrtLConfig?: any;
    virtualPoints?: any[];
    intrinsics?: {
      fx: number;
      fy: number;
      cx: number;
      cy: number;
      width: number;
      height: number;
      k1?: number;
      k2?: number;
      p1?: number;
      p2?: number;
      k3?: number;
    };
    markers?: Array<{
      id: string;
      group: 'A' | 'L' | 'M';
      x: number;
      y: number;
      z: number;
      label?: string;
    }>;
    csvText?: string;
    missileCgBody?: [number, number, number];
    launcherRefBody?: [number, number, number];
    aircraftRefBody?: [number, number, number];
    huberDeltaPx?: number;
    [key: string]: any;
  };
  monocular6DoFConfig?: SavedProjectData['sixDofState'];
  virtualPoints?: VirtualPoint3D[];
  layoutSplitRatios?: LayoutSplitRatios;
  cam1Clip?: ClipSettings;
  cam2Clip?: ClipSettings;
  cam1Metric?: CameraMetricCalibration;
  cam2Metric?: CameraMetricCalibration;
  stereoCalibration?: TriangulationConfig;
  camera1: {
    videoName?: string;
    videoUrl?: string;
    clip: ClipSettings;
    calibration: Calibration;
    origin: { x: number; y: number };
    metric?: CameraMetricCalibration;
    videoMetadata?: VideoTelemetryMetadata;
    mediaRef?: ProjectMediaRef;
  };
  camera2?: {
    videoName?: string;
    videoUrl?: string;
    clip?: ClipSettings;
    calibration: Calibration;
    origin: { x: number; y: number };
    metric?: CameraMetricCalibration;
    videoMetadata?: VideoTelemetryMetadata;
    mediaRef?: ProjectMediaRef;
  };
  synchronization?: StereoSyncConfig;
  triangulation?: TriangulationConfig;
  calibration?: Calibration; // backward-compatibility
  clip?: ClipSettings; // backward-compatibility
  axes: CoordinateAxes;
  tracks: Track[];
  graphConfig?: GraphConfig;
  metrologyProfile?: import('./config/metrologyStandardsProfile').MetrologyStandardsProfile;
  traceability?: import('./utils/metrologicalTraceability').MetrologicalTraceabilityRecord;
  ambientEnvironment?: import('./utils/metrologicalTraceability').AmbientRangeEnvironment;
  provenanceHashes?: import('./utils/provenanceHash').ProvenanceHashRecord;
  auditTrail?: import('./utils/auditTrail').AuditTrailEntry[];
}

export type {
  MetrologicalTraceabilityRecord,
  AmbientRangeEnvironment,
  ComputedAmbientPhysics,
} from './utils/metrologicalTraceability';
export type { ProvenanceHashRecord } from './utils/provenanceHash';
export type {
  AuditActionCategory,
  AuditTrailEntry,
  AuditTrailVerificationResult,
} from './utils/auditTrail';

export type FitType = 'none' | 'linear' | 'parabolic' | 'cubic';

export interface FitResult {
  type: FitType;
  equation: string;
  params: { [key: string]: number };
  rSquared: number;
  rmse?: number;
  notes?: string;
}

/**
 * 3D Direct Linear Transformation (DLT) & Stereo Triangulation Types
 */
export type TriangulationMethod =
  | 'orthogonal-front-side' // Cam 1: Front (X,Y), Cam 2: Side (Z,Y)
  | 'orthogonal-front-top' // Cam 1: Front (X,Y), Cam 2: Overhead (X,Z)
  | 'convergent-stereo' // Dual angled stereo baseline
  | 'dlt-parameters'; // Explicit 11-parameter DLT matrices

// 11 DLT coefficients [L1..L11] mapping (X,Y,Z) to (u,v)
export type DLT11 = [
  number, number, number, number,
  number, number, number, number,
  number, number, number
];

export type DltRejectionCode =
  | 'UNCALIBRATED_DLT'
  | 'REPROJ_RESIDUAL'
  | 'ANTI_PARALLEL_OPPOSING_CAMERAS'
  | 'SHALLOW_CONVERGENCE'
  | 'ILL_CONDITIONED'
  | 'PRINCIPAL_PLANE';

export interface DltRejectionDetail {
  code: DltRejectionCode;
  message: string;
  measuredValue?: number;
  thresholdValue?: number;
  unit?: string;
}

export type TriangulationStatus =
  | 'valid'
  | 'invalid_input'
  | 'degenerate_geometry'
  | 'nearly_parallel_rays'
  | 'singular_matrix'
  | 'numerical_nonfinite';

export interface RobustTriangulationResult {
  x: number;
  y: number;
  z: number;
  residual: number; // Backward-compatible mean residual in pixels
  reprojectionErrorLeft: number;
  reprojectionErrorRight: number;
  reprojectionRms: number;
  reprojectionMax: number;
  reprojectionMedian: number;
  conditionMetric: number; // Row-normalized matrix condition estimate (1.0 = ideal)
  rayAngleDeg: number; // Intersection angle between optical rays in degrees (0..180)
  effectiveConvergenceDeg?: number; // Acute convergence min(theta, 180 - theta) in degrees
  rayDotProduct?: number; // Signed dot product v_hat_1 . v_hat_2
  valid: boolean;
  status: TriangulationStatus;
  statusMessage?: string;
  rejectionCode?: DltRejectionCode;
  rejectionReason?: string;
  rejectionDetail?: DltRejectionDetail;
}

export type TemporalInterpMethod = 'pchip' | 'linear' | 'cubic-spline' | 'nearest';

export type CalibrationMode = 'idealized_demo' | 'empirical_measured';

export type CalibrationStatus =
  | 'successful'
  | 'invalid_input'
  | 'insufficient_points'
  | 'degenerate_geometry'
  | 'ill_conditioned'
  | 'rank_deficient'
  | 'non_finite_solution';

export interface LensDistortionParams {
  enabled: boolean;
  k1: number; // Radial 1st order
  k2: number; // Radial 2nd order
  k3?: number; // Radial 3rd order
  p1?: number; // Tangential 1st order
  p2?: number; // Tangential 2nd order
}

export interface CalibrationControlPoint3D {
  id: string;
  x: number; // World meters
  y: number; // World meters
  z: number; // World meters
  u: number; // Image pixel x
  v: number; // Image pixel y
  isValidation?: boolean; // If true, held out for independent cross-validation
  residualPx?: number; // Reprojection error in pixels
}

export interface EmpiricalCalibrationResult {
  schemaVersion: '1.0';
  calibrationType: 'projective-dlt-11';
  cameraId: 'cam1' | 'cam2' | string;
  dlt: DLT11;
  controlPointCount: number;
  validationPointCount: number;
  // 2D Image Plane Reprojection Residuals (Pixels)
  // Metric A: Calibration fit residual on training control points
  trainingResidualRms: number; // Pixels (RMS calibration fit residual)
  trainingResidualMax: number; // Pixels
  trainingResidualMedian: number; // Pixels
  // Metric B: Hold-out validation residual on independent control points
  validationResidualRms?: number; // Pixels (RMS hold-out validation residual)
  validationResidualMax?: number; // Pixels
  validationResidualMedian?: number; // Pixels

  // Singular-Value Metrics (DLT Homogeneous Design Matrix A, 2N x 12, rank 11):
  // Metric 1: Largest-to-smallest non-null singular-value ratio (subspace conditioning)
  kappaNonNull: number; // sigma_1 / sigma_11
  // Metric 2: Null-space separation ratio (spectral gap)
  nullSpaceSeparation: number; // gamma = sigma_11 / sigma_12
  // Metric 3: Full spectral condition number sigma_1 / sigma_12
  // (Mathematically infinite/undefined for exact noiseless rank-11 null space where sigma_12 = 0)
  fullSpectralConditionNumber: number | null;
  // Backward compatibility alias for kappaNonNull
  conditionNumber: number;
  conditionEstimate?: number; // QR-based diagonal ratio estimate: max(|R_ii|) / min(|R_ii|)
  singularValues: number[]; // Singular values sigma_1 >= ... >= sigma_12 of normalized design matrix A
  status: CalibrationStatus;
  statusMessage: string;
  valid: boolean;
  distortion: LensDistortionParams;
  distortionMethod: 'none' | 'supplied_parameters'; // Explicitly distinguish supplied correction parameters from estimated calibration
  normalization?: {
    centroid3D: { x: number; y: number; z: number };
    scale3D: number;
    centroid2D: { u: number; v: number };
    scale2D: number;
  };
  points?: CalibrationControlPoint3D[];
  timestamp: string;
  notes?: string;
}

export interface TriangulationConfig {
  method: TriangulationMethod;
  calibrationMode?: CalibrationMode; // 'idealized_demo' vs 'empirical_measured'
  pixelsPerMeterCam1: number;
  pixelsPerMeterCam2: number;
  originCam1: { x: number; y: number };
  originCam2: { x: number; y: number };
  baselineMeters: number; // Distance between cameras in stereo setup
  convergenceAngleDeg: number; // Angle between optical axes
  dltCam1?: DLT11;
  dltCam2?: DLT11;
  calibrated: boolean;
  meanResidualMeters: number;

  // Empirical calibration details
  empiricalCam1?: EmpiricalCalibrationResult;
  empiricalCam2?: EmpiricalCalibrationResult;
  distortionCam1?: LensDistortionParams;
  distortionCam2?: LensDistortionParams;

  // Asynchronous / Mismatched Frame Rates & Temporal Synchronization
  fpsCam1?: number; // Capture rate Camera 1 (e.g. 10000)
  fpsCam2?: number; // Capture rate Camera 2 (e.g. 5000, 2500, 1000)
  timeOffsetCam2Sec?: number; // Time sync offset between Cam 2 and Cam 1 in seconds (t_cam2 = t_cam1 - offset)
  temporalInterpolation?: TemporalInterpMethod; // Method for sub-frame spatial interpolation
  allowAsymmetricFrameRates?: boolean;
  clipCam2?: ClipSettings; // Independent Camera 2 clip trim, frame count, and playback rate
  syncConfig?: StereoSyncConfig; // Explicit (n, m) anchor & syncMode synchronization model
  calibrationCam1?: Calibration; // Independent Camera 1 calibration stick
  calibrationCam2?: Calibration; // Independent Camera 2 calibration stick
  cam1Metric?: CameraMetricCalibration; // Independent Camera 1 metric calibration (origin, angle, stick, px/m)
  cam2Metric?: CameraMetricCalibration; // Independent Camera 2 metric calibration (origin, angle, stick, px/m)
  sharedAxisFusionMode?: SharedAxisFusionMode; // 'precision-weighted' (default) vs 'equal-mean'
  metricParity?: MetricScaleParityDiagnostic;
  cadenceCam1?: CadenceDiagnostic;
  cadenceCam2?: CadenceDiagnostic;
}

export interface CameraFeedConfig {
  id: 'cam1' | 'cam2';
  name: string;
  role: string; // e.g. 'Front View (X-Y)' or 'Side/Top View (Z-Y/X-Z)'
  videoUrl: string;
  isSynthetic: boolean;
}

export interface SampleExperiment {
  id: string;
  title: string;
  description: string;
  videoUrl: string;
  category: string;
  is3D?: boolean;
  videoUrlCam2?: string;
  calibration: Calibration;
  calibrationCam2?: Calibration;
  axes: CoordinateAxes;
  clip: ClipSettings;
  clipCam2?: ClipSettings;
  triangulation?: TriangulationConfig;
  syntheticType?: string;
  samplePoints?: {
    frame: number;
    px: number;
    py: number;
    cam2Px?: number;
    cam2Py?: number;
    z?: number;
  }[];
}
