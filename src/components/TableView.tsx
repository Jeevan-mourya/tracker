import React, { useState } from 'react';
import {
  Track,
  PointStep,
  ClipSettings,
  AnalysisMode,
  GraphConfig,
  TriangulationConfig,
  Calibration,
  AmbientRangeEnvironment,
  AuditTrailEntry,
  MetrologicalTraceabilityRecord,
  ProvenanceHashRecord,
  ReferenceSensorCsvDataset,
  ReleaseBoundaryMode,
} from '../types';
import {
  NABL141_DEFAULT_PROFILE,
  MetrologyStandardsProfile,
} from '../config/metrologyStandardsProfile';
import {
  computeAmbientPhysics,
  evaluateCertificateExpiry,
  resolveSoundSpeedMps,
} from '../utils/metrologicalTraceability';
import { computeSha256Hex } from '../utils/provenanceHash';
import { formatIstTimestamp, verifyAuditTrailIntegrity } from '../utils/auditTrail';
import {
  APP_VERSION,
  CLEAN_ROOM_DECLARATION,
  ISO_17025_DISCLOSURES,
  formatIso17025MethodDeviations,
} from '../config/appReleaseMeta';
import { Copy, Download, Trash2, Check, Shield, Clock } from 'lucide-react';
import { formatHighSpeedTime } from '../utils/highSpeedCameras';
import {
  getChannelPolaritySign,
  isChannelRectifiedPositive,
  formatSignMatrixSummary,
  deriveSixChannelSeries,
  getStepUniqueKey,
  getStepEventTime,
  DEFAULT_GRAPH_CONFIG,
  resolveReleaseBoundaryMode,
} from '../utils/sixChannelGraphing';
import {
  buildTelemetrySnapshot,
  type TelemetryRunSnapshot,
} from '../utils/telemetrySnapshot';
import {
  formatOfficialParameterSummaryTSV,
} from '../utils/telemetryParametersSummary';
import {
  DECISION_RULE_17025_STATEMENT,
  SOFTWARE_CLASSIFICATION_STATEMENT,
  formatCompactAbsoluteError,
  formatMetrologyGradeDisplay,
  formatNuEff,
} from '../utils/metrologyErrorEngine';

export interface CertifiedCsvProvenanceOptions {
  metrologyProfile?: MetrologyStandardsProfile;
  traceability?: MetrologicalTraceabilityRecord;
  ambientEnvironment?: AmbientRangeEnvironment;
  provenanceHashes?: ProvenanceHashRecord;
  auditTrail?: AuditTrailEntry[];
  /** Optional injectable clock for deterministic ISO 17025 issue timestamping */
  now?: () => Date;
}

interface TableViewProps {
  tracks: Track[];
  activeTrackId: string;
  currentFrame: number;
  clip?: ClipSettings;
  analysisMode?: AnalysisMode;
  graphConfig?: GraphConfig;
  onUpdateGraphConfig?: (updates: Partial<GraphConfig>) => void;
  triangulation?: TriangulationConfig;
  calibration?: Calibration;
  irigOriginIso?: string;
  metrologyProfile?: MetrologyStandardsProfile;
  traceability?: MetrologicalTraceabilityRecord;
  ambientEnvironment?: AmbientRangeEnvironment;
  provenanceHashes?: ProvenanceHashRecord;
  auditTrail?: AuditTrailEntry[];
  telemetrySnapshot?: TelemetryRunSnapshot | null;
  referenceSensor?: ReferenceSensorCsvDataset | null;
  onExportCsvComplete?: (info: { csvSha256: string; fileName: string }) => void;
  onSelectFrame: (frame: number) => void;
  onSelectEventTime?: (tauSec: number, cam1Frame?: number, cam2Frame?: number) => void;
  onDeletePoint: (frame: number) => void;
  isPlaying?: boolean;
}

/**
 * Generates a standardized Defense Range-Safety Certified Telemetry CSV string
 * with a complete `#` metadata header and per-frame 6-DOF kinematics, derivatives,
 * visible marker counts (N_A, N_L, N_M), PnP RMS reprojection error, and ±1σ uncertainties.
 */
export function buildCertifiedDefenseTelemetryCSV(
  activeTrack: Track,
  clip?: ClipSettings,
  analysisMode: AnalysisMode = '6DOF',
  graphConfig?: GraphConfig,
  viewMode: 'standard' | 'defense' = 'defense',
  effectiveUnit: 's' | 'ms' | 'us' | 'ns' = 's',
  triangulation?: TriangulationConfig,
  irigOriginIsoOverride?: string,
  calibration?: Calibration,
  provenanceOptions?: CertifiedCsvProvenanceOptions
): string {
  const rawSteps = activeTrack?.steps || [];
  if (rawSteps.length === 0) return '';

  const activeProfile = provenanceOptions?.metrologyProfile ?? NABL141_DEFAULT_PROFILE;
  const localSoundSpeedMps = resolveSoundSpeedMps(provenanceOptions?.ambientEnvironment);

  const refFrameMode = graphConfig?.referenceFrameMode ?? 'M_wrt_L';
  const coordConv = graphConfig?.coordConvention ?? 'NED_Z_DOWN';
  const filterCfg = graphConfig?.filterConfig ?? {
    type: 'raw',
    windowSize: 7,
    polyOrder: 2,
    cutoffHz: 45,
  };
  const activeVirtPtId = graphConfig?.activeVirtualPointId;
  const effectivePrepCfg: GraphConfig = {
    ...DEFAULT_GRAPH_CONFIG,
    ...graphConfig,
    filterConfig: filterCfg,
    referenceFrameMode: refFrameMode,
    activeVirtualPointId: activeVirtPtId,
  };
  const snapshot = buildTelemetrySnapshot({
    track: activeTrack,
    graphConfig: effectivePrepCfg,
    analysisMode,
    clip,
    calibration,
    soundSpeedMps: localSoundSpeedMps,
  });
  if (!snapshot || snapshot.activeSteps.length === 0) return '';
  const sorted = snapshot.activeSteps;
  const refStep =
    sorted.find((s) => s.frame === snapshot.origin.frame0) ?? sorted[0];

  const filterLabel =
    filterCfg.type === 'savgol'
      ? `Savitzky-Golay (window=${filterCfg.windowSize || 7}, polyOrder=${filterCfg.polyOrder || 2})`
      : filterCfg.type === 'butterworth' || filterCfg.type === 'butterworth_zp'
      ? `Zero-Phase 4th-Order Butterworth LP (cutoff=${snapshot.filter.effectiveCutoffHz?.toFixed(1) ?? filterCfg.cutoffHz ?? 45} Hz)`
      : filterCfg.type === 'cfc_j211'
      ? `SAE J211/1 CFC ${filterCfg.cfcClass ?? 60} (fc=${snapshot.filter.effectiveCutoffHz?.toFixed(1) ?? '100.0'} Hz)`
      : 'Raw (Unfiltered 2nd-Order)';

  const minClearanceLine = activeTrack.overallMinClearance
    ? `${activeTrack.overallMinClearance.virtualPointName}: ${(
        activeTrack.overallMinClearance.minDistanceMeters * 1000
      ).toFixed(2)} mm @ Frame #${activeTrack.overallMinClearance.closestApproachFrame} (${activeTrack.overallMinClearance.closestApproachTime.toFixed(
        4
      )} s)`
    : 'N/A';

  const signMatrixHeader = formatSignMatrixSummary(
    coordConv,
    graphConfig?.channelSignConfig,
    graphConfig?.invertChannels,
    false
  );

  const applyChannelRule = (val: number, variable: string): number => {
    const sign = getChannelPolaritySign(
      variable,
      coordConv,
      graphConfig?.invertChannels,
      graphConfig?.channelSignConfig
    );
    const signed = val * sign;
    const norm = Object.is(signed, -0) ? 0 : signed;
    return isChannelRectifiedPositive(variable, graphConfig?.channelSignConfig)
      ? Math.abs(norm)
      : norm;
  };

  const normMode: '2d' | '3d_stereo' | '6dof' =
    analysisMode === '3D'
      ? '3d_stereo'
      : analysisMode === '6DOF'
      ? '6dof'
      : '2d';

  const ATTITUDE_VARS = new Set([
    'roll',
    'pitch',
    'yaw',
    'omegaRoll',
    'omegaPitch',
    'omegaYaw',
    'alphaRoll',
    'alphaPitch',
    'alphaYaw',
  ]);
  const rawVarY = graphConfig?.varY ?? DEFAULT_GRAPH_CONFIG.varY;
  const safeVarY =
    analysisMode !== '6DOF' && ATTITUDE_VARS.has(rawVarY)
      ? analysisMode === '3D'
        ? 'z'
        : 'y'
      : rawVarY;

  const effectiveGraphCfg: GraphConfig = {
    ...DEFAULT_GRAPH_CONFIG,
    ...graphConfig,
    varY: safeVarY,
  };

  const { panel1ErrorReport } = deriveSixChannelSeries(
    rawSteps,
    effectiveGraphCfg,
    true,
    {
      analysisMode: normMode,
      fps: clip?.fps || 500,
      calibration,
      triangulation,
      profile: activeProfile,
      traceability: provenanceOptions?.traceability,
      ambientEnvironment: provenanceOptions?.ambientEnvironment,
      soundSpeedMps: localSoundSpeedMps,
    }
  );

  const frameErrorLookup = new Map(
    panel1ErrorReport.perFrame.map((f) => [f.frame, f])
  );

  const irigEpochStr =
    irigOriginIsoOverride || triangulation?.syncConfig?.irigOriginIso;
  const irigResidualSec =
    triangulation?.syncConfig?.subFrameResidualSec ?? triangulation?.timeOffsetCam2Sec;
  const irigHeaderLines: string[] = [];
  if (irigEpochStr) {
    irigHeaderLines.push(`# IRIG-B Epoch (t = 0): ${irigEpochStr}`);
  }
  if (
    triangulation?.syncConfig?.irigSyncActive ||
    (irigResidualSec !== undefined && Number.isFinite(irigResidualSec) && Math.abs(irigResidualSec) > 0)
  ) {
    const resSec = Number.isFinite(irigResidualSec) ? Number(irigResidualSec) : 0;
    const sign = resSec >= 0 ? '+' : '';
    irigHeaderLines.push(
      `# IRIG-B Sub-Frame Alignment Residual (dt): ${sign}${(resSec * 1000).toFixed(4)} ms (${sign}${resSec.toFixed(6)} s)`
    );
  }

  const modeSpecificHeaderLines: string[] =
    analysisMode === '6DOF'
      ? [
          `# Relative Reference Frame: ${refFrameMode}`,
          `# Coordinate Axes Convention: ${coordConv}`,
          `# 6-DOF Sign & Direction Matrix: ${signMatrixHeader}`,
          `# Active Virtual Critical Point: ${activeVirtPtId || 'vp-cg (Missile CG)'}`,
          `# Minimum Store-to-Pylon Clearance: ${minClearanceLine}`,
        ]
      : analysisMode === '3D'
      ? [
          `# Stereo Calibration Method: ${
            triangulation?.method === 'convergent-stereo'
              ? '11-Parameter Normalized DLT (Convergent Stereo)'
              : triangulation?.method === 'orthogonal-front-top'
              ? 'Orthogonal Dual-Stick (Front + Top)'
              : 'Orthogonal Dual-Stick (Front + Side)'
          }`,
          `# Coordinate Axes Convention: ${coordConv}`,
        ]
      : [
          `# Planar Calibration Scale: ${(calibration?.pixelsPerMeter || calibration?.scale || 1).toFixed(2)} px/m`,
        ];

  const isMicroDisp = Boolean(panel1ErrorReport.isMicroDisplacementRegime);
  const k95 = panel1ErrorReport.coverageFactorK ?? 2.0;
  const nuEffStr = formatNuEff(panel1ErrorReport.effectiveDegreesOfFreedom ?? Infinity);
  const u95Text =
    panel1ErrorReport.expandedUncertaintyAbs !== undefined &&
    Number.isFinite(panel1ErrorReport.expandedUncertaintyAbs)
      ? formatCompactAbsoluteError(panel1ErrorReport.expandedUncertaintyAbs, panel1ErrorReport.unit)
      : formatCompactAbsoluteError(panel1ErrorReport.absoluteRMSE * k95, panel1ErrorReport.unit);
  const ucText = formatCompactAbsoluteError(panel1ErrorReport.absoluteRMSE, panel1ErrorReport.unit);
  const primaryGuardBand = panel1ErrorReport.guardBandEvaluations?.[0];
  const reprojText =
    panel1ErrorReport.meanReprojectionErrorPx !== null &&
    panel1ErrorReport.meanReprojectionErrorPx !== undefined &&
    Number.isFinite(panel1ErrorReport.meanReprojectionErrorPx)
      ? `${panel1ErrorReport.meanReprojectionErrorPx.toFixed(3)} px`
      : 'N/A';
  const gradeDisplay = formatMetrologyGradeDisplay(
    panel1ErrorReport.metrologyGrade,
    panel1ErrorReport.metrologyGradeLabel
  );

  const issueDate = provenanceOptions?.now ? provenanceOptions.now() : new Date();
  const reportIssueIstTimestamp = formatIstTimestamp(issueDate);
  const methodDeviationsLine = formatIso17025MethodDeviations(panel1ErrorReport, triangulation);

  const provenanceHeaderLines: string[] = [
    `# Software Version: v${APP_VERSION}`,
    `# Software Origin: ${CLEAN_ROOM_DECLARATION}`,
    `# Report Issue Timestamp (IST): ${reportIssueIstTimestamp}`,
    ...(provenanceOptions?.traceability?.testDateIso
      ? [`# Test Execution Date (ISO): ${provenanceOptions.traceability.testDateIso}`]
      : []),
    `# Metrology Standards Profile: ${activeProfile.profileId} (${activeProfile.displayName}, v${activeProfile.version})`,
    `# Local Speed of Sound a(T, P, RH): ${localSoundSpeedMps.toFixed(2)} m/s`,
  ];
  if (provenanceOptions?.ambientEnvironment) {
    const amb = provenanceOptions.ambientEnvironment;
    const phys = computeAmbientPhysics({
      ambient: amb,
      traceability: provenanceOptions.traceability,
      profile: activeProfile,
    });
    provenanceHeaderLines.push(
      `# Ambient Range Conditions: T=${amb.ambientTempC.toFixed(2)} deg C (+/-${amb.tempUncertaintyHalfWidthC.toFixed(2)} deg C), P=${amb.ambientPressureHpa.toFixed(2)} hPa, RH=${amb.relativeHumidityPct.toFixed(1)}%`,
      `# Active Thermal Scale Correction (Non-Mutating): L0=${phys.nominalLengthM.toFixed(4)} m -> L_eff=${phys.effectiveLengthM.toFixed(6)} m (${phys.thermalCorrectionPpm >= 0 ? '+' : ''}${phys.thermalCorrectionPpm.toFixed(1)} ppm)`
    );
  }
  if (provenanceOptions?.traceability) {
    const tr = provenanceOptions.traceability;
    const exp = evaluateCertificateExpiry(tr);
    provenanceHeaderLines.push(
      `# CSIR-NPL / NABL Certificate: ${tr.certificateNumber} (${tr.issuingLaboratory}) | Due: ${tr.calibrationDueDateIso} | Status: ${
        exp.certificateExpired ? `EXPIRED (${exp.daysPastExpiry}d overdue; Grade capped at ${activeProfile.expiryCapGrade})` : 'VALID'
      }`
    );
  }
  if (provenanceOptions?.provenanceHashes?.cam1VideoSha256) {
    provenanceHeaderLines.push(
      `# Video Cam 1 SHA-256: ${provenanceOptions.provenanceHashes.cam1VideoSha256}`
    );
  }
  if (provenanceOptions?.provenanceHashes?.cam2VideoSha256) {
    provenanceHeaderLines.push(
      `# Video Cam 2 SHA-256: ${provenanceOptions.provenanceHashes.cam2VideoSha256}`
    );
  }
  if (provenanceOptions?.provenanceHashes?.projectCanonicalSha256) {
    provenanceHeaderLines.push(
      `# Project State SHA-256: ${provenanceOptions.provenanceHashes.projectCanonicalSha256}`
    );
  }
  const auditVerify = verifyAuditTrailIntegrity(provenanceOptions?.auditTrail ?? []);
  provenanceHeaderLines.push(
    `# Audit Trail Integrity (IST UTC+05:30): ${
      auditVerify.intact
        ? `Hash Chain: INTACT (${auditVerify.verifiedCount} entries)`
        : `Hash Chain: TAMPER DETECTED — BROKEN at Seq #${auditVerify.brokenAtSeq ?? '?'} (${auditVerify.reason || 'integrity mismatch'})`
    }`
  );

  const metadataHeaderLines = [
    `# ==============================================================================`,
    `# NABL-141 ISSUE 04 / JCGM 100 (GUM) CERTIFIED OPTICAL TELEMETRY EXPORT`,
    `# Software Classification: ${SOFTWARE_CLASSIFICATION_STATEMENT}`,
    `# Track Name: ${activeTrack.name} (ID: ${activeTrack.id})`,
    `# Active Workspace Mode: ${analysisMode}`,
    `# Coordinate & Sign Convention: ${snapshot.coordinateConvention.label} (${snapshot.coordinateConvention.shortTag})`,
    `# Acceleration Reference Frame: ${
      snapshot.accelFrameMode === 'specific_force_imu'
        ? 'Onboard IMU Specific Force (a - g)'
        : 'Inertial Kinematic Acceleration (a)'
    }`,
    ...modeSpecificHeaderLines,
    `# Event-Zero Tare Frame (t0): Frame #${snapshot.origin.frame0} (t0 = ${snapshot.origin.t0.toFixed(6)} s) | Snapshot: ${snapshot.snapshotHash}`,
    ...(snapshot.releaseMode === 'rest_clamped'
      ? [`# Release-From-Rest Boundary Condition: ACTIVE (v(t0) = 0.0000 m/s enforced at Frame #${snapshot.origin.frame0})`]
      : [`# Release Boundary Mode: FREE (2nd-Order Forward Difference at Frame #${snapshot.origin.frame0})`]),
    `# Derivative Conditioning Filter: ${filterLabel}${snapshot.filter.nyquistWarning ? ` [NYQUIST: ${snapshot.filter.nyquistWarning}]` : ''}`,
    `# Sample Rate: ${clip?.fps || 500} fps`,
    ...irigHeaderLines,
    ...provenanceHeaderLines,
    `# ==============================================================================`,
    `# METROLOGICAL UNCERTAINTY & CONFORMITY SUMMARY (NABL-141 / IS/ISO/IEC 17025:2017)`,
    `# Metrology Grade: ${gradeDisplay}`,
    `# Expanded Uncertainty (U_95.45): ${u95Text} (u_c = ${ucText}, k_95.45 = ${k95.toFixed(2)}, nu_eff = ${nuEffStr})`,
    `# Overall Spatial Accuracy: ${
      isMicroDisp ? 'N/A (Micro-Displacement Regime)' : `${panel1ErrorReport.overallAccuracyPct.toFixed(2)}%`
    }`,
    `# Span-Normalized RMS Error (NRMSE): ${
      isMicroDisp
        ? `N/A (Micro-Displacement Regime; U_95.45 = ${u95Text})`
        : `${(panel1ErrorReport.spanNormalizedNrmsePct ?? panel1ErrorReport.nrmsePct).toFixed(2)}% (${formatCompactAbsoluteError(panel1ErrorReport.absoluteRMSE, panel1ErrorReport.unit)})`
    }`,
    `# Peak Instantaneous Error: ${panel1ErrorReport.maxErrorPct.toFixed(2)}% @ Frame #${panel1ErrorReport.worstFrameIndex}`,
    `# Mean Optical Reprojection Residual: ${reprojText}`,
    `# Method Deviations / Exclusions (IS/ISO/IEC 17025 Cl. 7.8.2.1): ${methodDeviationsLine}`,
    ...(panel1ErrorReport.certificateExpired && panel1ErrorReport.certificateExpiryNotice
      ? [`# CERTIFICATE EXPIRY WARNING: ${panel1ErrorReport.certificateExpiryNotice}`]
      : []),
    ...(primaryGuardBand
      ? [
          `# Guard-Band Conformity (Cl. 7.8.6): ${primaryGuardBand.status} (${primaryGuardBand.summary})`,
        ]
      : []),
    `# ${DECISION_RULE_17025_STATEMENT}`,
    `# ${ISO_17025_DISCLOSURES.testItemScopeStatement}`,
    `# ${ISO_17025_DISCLOSURES.nonPartialReproductionClause}`,
    `# ==============================================================================`,
  ];

  const formatStepTime = (tSec: number): string => {
    if (effectiveUnit === 'us') {
      return (tSec * 1e6).toFixed(2);
    } else if (effectiveUnit === 'ms') {
      return (tSec * 1000).toFixed(3);
    } else {
      return tSec < 0.001 ? tSec.toExponential(4) : tSec.toFixed(5);
    }
  };

  if (viewMode === 'defense') {
    const headers = [
      'Frame',
      `time_${effectiveUnit}`,
      'rel_time_s',
      'dX_m',
      'dY_m',
      'dZ_m',
      'Euclidean_Distance_m',
      'Path_Distance_m',
      'Drop_Depth_m',
      'Roll_phi_deg',
      'Pitch_theta_deg',
      'Yaw_psi_deg',
      'vx_mps',
      'vy_mps',
      'vz_mps',
      'Speed_mps',
      'ax_mps2',
      'ay_mps2',
      'az_mps2',
      'Accel_mps2',
      'Gx',
      'Gy',
      'Gz',
      'omega_roll_dps',
      'omega_pitch_dps',
      'omega_yaw_dps',
      'Mach_Number',
      'G_Force',
      'N_A',
      'N_L',
      'N_M',
      'PnP_RMS_px',
      'sigma_X_m',
      'sigma_Y_m',
      'sigma_Z_m',
      'sigma_Roll_deg',
      'sigma_Pitch_deg',
      'sigma_Yaw_deg',
      'Error_Pct',
      'Accuracy_Pct',
      'Residual_Abs',
    ];

    const safeFmt = (val: number | null | undefined, digits: number): string =>
      val !== null && val !== undefined && Number.isFinite(val) ? val.toFixed(digits) : '';

    const rows = snapshot.rows.map((snapRow) => {
      const s = snapRow.activeStep;
      const tVal = snapRow.rawTimeSec;
      const relTime = snapRow.rawTimeSec - snapshot.origin.t0;
      if (!snapRow.valid) {
        return [
          snapRow.frame.toString(),
          formatStepTime(tVal),
          safeFmt(relTime, 6),
          ...new Array(38).fill(''),
        ];
      }
      const dx = snapRow.dx;
      const dy = snapRow.dy;
      const dz = snapRow.dz;
      const dist3d = snapRow.displacementMag;
      const pathLen = snapRow.pathLength;
      const dropDepth = snapRow.dropDepth;
      const roll = applyChannelRule(
        (s.roll ?? s.rollDeg ?? 0) - (refStep.roll ?? refStep.rollDeg ?? 0),
        'roll'
      );
      const pitch = applyChannelRule(
        (s.pitch ?? s.elevationDeg ?? 0) - (refStep.pitch ?? refStep.elevationDeg ?? 0),
        'pitch'
      );
      const yaw = applyChannelRule(
        (s.yaw ?? s.azimuthDeg ?? 0) - (refStep.yaw ?? refStep.azimuthDeg ?? 0),
        'yaw'
      );
      const vx = snapRow.vx;
      const vy = snapRow.vy;
      const vz = !snapRow.isMonocularOnly ? snapRow.vz : null;
      const ax = snapRow.ax;
      const ay = snapRow.ay;
      const az = !snapRow.isMonocularOnly ? snapRow.az : null;
      const omegaRoll = applyChannelRule(s.omegaRoll ?? 0, 'omegaRoll');
      const omegaPitch = applyChannelRule(s.omegaPitch ?? 0, 'omegaPitch');
      const omegaYaw = applyChannelRule(s.omegaYaw ?? 0, 'omegaYaw');
      const rmsPx = s.triangulationResidual ?? s.residual ?? 0;

      return [
        snapRow.frame.toString(),
        formatStepTime(tVal),
        safeFmt(relTime, 6),
        safeFmt(dx, 5),
        safeFmt(dy, 5),
        safeFmt(dz, 5),
        safeFmt(dist3d, 5),
        safeFmt(pathLen, 5),
        safeFmt(dropDepth, 5),
        safeFmt(roll, 3),
        safeFmt(pitch, 3),
        safeFmt(yaw, 3),
        safeFmt(vx, 4),
        safeFmt(vy, 4),
        safeFmt(vz, 4),
        safeFmt(snapRow.speed, 4),
        safeFmt(ax, 4),
        safeFmt(ay, 4),
        safeFmt(az, 4),
        safeFmt(snapRow.accelMag, 4),
        safeFmt(snapRow.gx, 4),
        safeFmt(snapRow.gy, 4),
        safeFmt(snapRow.gz, 4),
        safeFmt(omegaRoll, 3),
        safeFmt(omegaPitch, 3),
        safeFmt(omegaYaw, 3),
        safeFmt(snapRow.mach, 4),
        safeFmt(snapRow.gForce, 4),
        (s.markerCountA ?? '').toString(),
        (s.markerCountL ?? '').toString(),
        (s.markerCountM ?? '').toString(),
        Number.isFinite(rmsPx) ? rmsPx.toFixed(4) : '',
        safeFmt(s.sigmaX ?? 0, 5),
        safeFmt(s.sigmaY ?? 0, 5),
        safeFmt(s.sigmaZ ?? 0, 5),
        safeFmt(s.sigmaRoll ?? 0, 4),
        safeFmt(s.sigmaPitch ?? 0, 4),
        safeFmt(s.sigmaYaw ?? 0, 4),
        safeFmt(frameErrorLookup.get(snapRow.frame)?.errorPct ?? 0, 4),
        safeFmt(frameErrorLookup.get(snapRow.frame)?.accuracyPct ?? 100, 4),
        safeFmt(frameErrorLookup.get(snapRow.frame)?.absoluteUncertainty ?? 0, 5),
      ];
    });

    return [...metadataHeaderLines, headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
  }

  // Standard Kinematics CSV with metadata header (1:1 synchronized with TelemetryRunSnapshot)
  const hasZ = snapshot.summary.is3D || snapshot.rows.some((r) => r.zGlobal !== null);
  const headers = hasZ
    ? [
        'Frame',
        `time_${effectiveUnit}`,
        'time_seconds',
        'x_m',
        'y_m',
        'z_m',
        'Drop_Depth_m',
        'Net_Disp_m',
        'Path_Distance_m',
        'u1_px',
        'v1_px',
        'u2_px',
        'v2_px',
        'reproj_residual_px',
        'reconstruction_error_3d_m',
        'vx_mps',
        'vy_mps',
        'vz_mps',
        'v_mps',
        'ax_mps2',
        'ay_mps2',
        'az_mps2',
        'a_mps2',
        'Gx',
        'Gy',
        'Gz',
        'G_Force',
        'KE_J',
        'PE_J',
        'Error_Pct',
        'Accuracy_Pct',
        'Residual_Abs',
      ]
    : [
        'Frame',
        `time_${effectiveUnit}`,
        'time_seconds',
        'x_m',
        'y_m',
        'Drop_Depth_m',
        'Net_Disp_m',
        'Path_Distance_m',
        'vx_mps',
        'vy_mps',
        'v_mps',
        'ax_mps2',
        'ay_mps2',
        'a_mps2',
        'Gx',
        'Gy',
        'G_Force',
        'KE_J',
        'PE_J',
        'Error_Pct',
        'Accuracy_Pct',
        'Residual_Abs',
      ];

  const rows = snapshot.rows.map((snapRow) => {
    const s = snapRow.activeStep;
    const fmErr = frameErrorLookup.get(snapRow.frame);
    const tVal = snapRow.rawTimeSec;
    const isBad = !snapRow.valid;
    const base = [
      snapRow.frame.toString(),
      formatStepTime(tVal),
      Number.isFinite(tVal) ? tVal.toExponential(6) : '',
      !isBad ? snapRow.xDisplay.toFixed(5) : '',
      !isBad ? snapRow.yDisplay.toFixed(5) : '',
    ];
    if (hasZ) {
      base.push(!isBad && !snapRow.isMonocularOnly && snapRow.zDisplay !== null ? snapRow.zDisplay.toFixed(5) : '');
    }
    base.push(
      !isBad ? snapRow.dropDepth.toFixed(5) : '',
      !isBad ? snapRow.displacementMag.toFixed(5) : '',
      !isBad ? snapRow.pathLength.toFixed(5) : ''
    );
    if (hasZ) {
      base.push(
        s.cam1?.px != null ? s.cam1.px.toString() : s.cam1Px != null ? s.cam1Px.toString() : '',
        s.cam1?.py != null ? s.cam1.py.toString() : s.cam1Py != null ? s.cam1Py.toString() : '',
        s.cam2?.px != null ? s.cam2.px.toString() : s.cam2Px != null ? s.cam2Px.toString() : '',
        s.cam2?.py != null ? s.cam2.py.toString() : s.cam2Py != null ? s.cam2Py.toString() : '',
        s.triangulationResidual != null
          ? s.triangulationResidual.toFixed(3)
          : s.residual != null
          ? s.residual.toFixed(3)
          : '',
        s.reconstructionError3D != null ? s.reconstructionError3D.toFixed(5) : ''
      );
    }
    base.push(
      !isBad && snapRow.vx !== null ? snapRow.vx.toFixed(5) : '',
      !isBad && snapRow.vy !== null ? snapRow.vy.toFixed(5) : ''
    );
    if (hasZ) {
      base.push(!isBad && !snapRow.isMonocularOnly && snapRow.vz !== null ? snapRow.vz.toFixed(5) : '');
    }
    base.push(
      !isBad && snapRow.speed !== null ? snapRow.speed.toFixed(5) : '',
      !isBad && snapRow.ax !== null ? snapRow.ax.toFixed(5) : '',
      !isBad && snapRow.ay !== null ? snapRow.ay.toFixed(5) : ''
    );
    if (hasZ) {
      base.push(!isBad && !snapRow.isMonocularOnly && snapRow.az !== null ? snapRow.az.toFixed(5) : '');
    }
    base.push(
      !isBad && snapRow.accelMag !== null ? snapRow.accelMag.toFixed(5) : '',
      !isBad && snapRow.gx !== null ? snapRow.gx.toFixed(4) : '',
      !isBad && snapRow.gy !== null ? snapRow.gy.toFixed(4) : ''
    );
    if (hasZ) {
      base.push(!isBad && !snapRow.isMonocularOnly && snapRow.gz !== null ? snapRow.gz.toFixed(4) : '');
    }
    base.push(
      !isBad && snapRow.gForce !== null ? snapRow.gForce.toFixed(4) : '',
      !isBad && snapRow.kineticEnergy !== null ? snapRow.kineticEnergy.toFixed(5) : '',
      !isBad && snapRow.potentialEnergy !== null ? snapRow.potentialEnergy.toFixed(5) : '',
      (fmErr?.errorPct ?? 0).toFixed(4),
      (fmErr?.accuracyPct ?? 100).toFixed(4),
      (fmErr?.absoluteUncertainty ?? 0).toFixed(5)
    );
    return base;
  });

  return [...metadataHeaderLines, headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

export const buildDefenseTelemetryCSV = buildCertifiedDefenseTelemetryCSV;

export const TableView: React.FC<TableViewProps> = React.memo(({
  tracks,
  activeTrackId,
  currentFrame,
  clip,
  analysisMode = '2D',
  graphConfig,
  onUpdateGraphConfig,
  triangulation,
  calibration,
  irigOriginIso,
  metrologyProfile,
  traceability,
  ambientEnvironment,
  provenanceHashes,
  auditTrail,
  telemetrySnapshot: externalSnapshot,
  referenceSensor,
  onExportCsvComplete,
  onSelectFrame,
  onSelectEventTime,
  onDeletePoint,
  isPlaying = false,
}) => {
  const [copied, setCopied] = useState(false);
  const [viewMode, setViewMode] = useState<'standard' | 'defense' | 'summary'>('defense');
  const [tableTimeUnit, setTableTimeUnit] = useState<'auto' | 's' | 'ms' | 'us' | 'ns'>(clip?.timeUnit || 'auto');

  const activeTrack = tracks.find((t) => t.id === activeTrackId) || tracks[0];
  const localSoundSpeedMps = resolveSoundSpeedMps(ambientEnvironment);
  const resolvedGraphConfig = React.useMemo<GraphConfig>(
    () => ({
      ...DEFAULT_GRAPH_CONFIG,
      ...graphConfig,
    }),
    [graphConfig]
  );

  const relativeToOrigin = resolvedGraphConfig.relativeToOrigin ?? true;
  const useRelativeTime = resolvedGraphConfig.useRelativeTime ?? true;
  const releaseMode = resolveReleaseBoundaryMode(resolvedGraphConfig);
  const releaseFromRestAtT0 = releaseMode === 'rest_clamped';

  const activeSnapshot = React.useMemo<TelemetryRunSnapshot | null>(() => {
    if (externalSnapshot && activeTrack && externalSnapshot.trackId === activeTrack.id) {
      return externalSnapshot;
    }
    return buildTelemetrySnapshot({
      track: activeTrack,
      graphConfig: resolvedGraphConfig,
      analysisMode,
      clip,
      calibration,
      soundSpeedMps: localSoundSpeedMps,
      referenceSensor: referenceSensor ?? null,
    });
  }, [
    externalSnapshot,
    activeTrack,
    resolvedGraphConfig,
    analysisMode,
    clip,
    calibration,
    localSoundSpeedMps,
    referenceSensor,
  ]);

  const steps = activeSnapshot?.activeSteps ?? [];
  const { x0, y0, z0, t0 } = activeSnapshot?.origin ?? { x0: 0, y0: 0, z0: 0, t0: 0, frame0: 0 };
  const officialSummary = activeSnapshot?.summary ?? null;
  const sensorComparison = activeSnapshot?.sensorComparison ?? null;

  const fps = clip?.fps || 30;

  const errorReport = React.useMemo(() => {
    const raw = activeTrack ? activeTrack.steps : [];
    const normMode: '2d' | '3d_stereo' | '6dof' =
      analysisMode === '3D'
        ? '3d_stereo'
        : analysisMode === '6DOF'
        ? '6dof'
        : '2d';
    const ATTITUDE_VARS = new Set([
      'roll',
      'pitch',
      'yaw',
      'omegaRoll',
      'omegaPitch',
      'omegaYaw',
      'alphaRoll',
      'alphaPitch',
      'alphaYaw',
    ]);
    const rawVarY = graphConfig?.varY ?? DEFAULT_GRAPH_CONFIG.varY;
    const safeVarY =
      analysisMode !== '6DOF' && ATTITUDE_VARS.has(rawVarY)
        ? analysisMode === '3D'
          ? 'z'
          : 'y'
        : rawVarY;
    const effectiveGraphCfg: GraphConfig = {
      ...DEFAULT_GRAPH_CONFIG,
      ...graphConfig,
      varY: safeVarY,
    };
    return deriveSixChannelSeries(raw, effectiveGraphCfg, true, {
      analysisMode: normMode,
      fps,
      calibration,
      triangulation,
      profile: metrologyProfile,
      traceability,
      ambientEnvironment,
      soundSpeedMps: localSoundSpeedMps,
    }).panel1ErrorReport;
  }, [
    activeTrack,
    graphConfig,
    analysisMode,
    fps,
    calibration,
    triangulation,
    metrologyProfile,
    traceability,
    ambientEnvironment,
    localSoundSpeedMps,
  ]);

  const [selectedStepKey, setSelectedStepKey] = useState<string | null>(null);

  const stepKeyErrorMap = React.useMemo(() => {
    const map = new Map<string, (typeof errorReport.perFrame)[number]>();
    for (const f of errorReport.perFrame) {
      if (f.stepKey) map.set(f.stepKey, f);
    }
    return map;
  }, [errorReport]);

  const frameErrorMap = React.useMemo(() => {
    return new Map(errorReport.perFrame.map((f) => [f.frame, f]));
  }, [errorReport]);

  // Determine active display unit
  const effectiveUnit =
    tableTimeUnit === 'auto'
      ? fps >= 100000
        ? 'us'
        : fps >= 1000
        ? 'ms'
        : 's'
      : tableTimeUnit;

  const timeHeader =
    effectiveUnit === 'us'
      ? useRelativeTime
        ? 'Δt (µs)'
        : 't (µs)'
      : effectiveUnit === 'ms'
      ? useRelativeTime
        ? 'Δt (ms)'
        : 't (ms)'
      : useRelativeTime
      ? 'Δt (s)'
      : 't (s)';

  const formatStepTime = (tSec: number): string => {
    const clean = Math.abs(tSec) < 1e-12 ? 0 : tSec;
    if (effectiveUnit === 'us') {
      return (clean * 1e6).toFixed(2);
    } else if (effectiveUnit === 'ms') {
      return (clean * 1000).toFixed(3);
    } else {
      return Math.abs(clean) > 0 && Math.abs(clean) < 0.001
        ? clean.toExponential(4)
        : clean.toFixed(5);
    }
  };

  const provenanceOpts: CertifiedCsvProvenanceOptions = {
    metrologyProfile,
    traceability,
    ambientEnvironment,
    provenanceHashes,
    auditTrail,
  };

  const copyToClipboard = () => {
    if (!activeTrack || steps.length === 0) return;
    if (viewMode === 'summary' && officialSummary) {
      const tsv = formatOfficialParameterSummaryTSV(officialSummary);
      navigator.clipboard.writeText(tsv);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      return;
    }
    const csvStr = buildCertifiedDefenseTelemetryCSV(
      activeTrack,
      clip,
      analysisMode,
      resolvedGraphConfig,
      viewMode === 'standard' ? 'standard' : 'defense',
      effectiveUnit,
      triangulation,
      irigOriginIso,
      calibration,
      provenanceOpts
    );
    const tsv = csvStr.replace(/,/g, '\t');
    navigator.clipboard.writeText(tsv);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const exportCSV = () => {
    if (!activeTrack || steps.length === 0) return;
    const csvStr =
      viewMode === 'summary' && officialSummary
        ? formatOfficialParameterSummaryTSV(officialSummary).replace(/\t/g, ',')
        : buildCertifiedDefenseTelemetryCSV(
            activeTrack,
            clip,
            analysisMode,
            resolvedGraphConfig,
            viewMode === 'standard' ? 'standard' : 'defense',
            effectiveUnit,
            triangulation,
            irigOriginIso,
            calibration,
            provenanceOpts
          );

    const fileName = `${activeTrack?.name || 'tracker'}_${viewMode}_telemetry.csv`;
    const blob = new Blob([csvStr], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', fileName);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    if (onExportCsvComplete) {
      onExportCsvComplete({ csvSha256: computeSha256Hex(csvStr), fileName });
    }
  };

  const hasZ = steps.some((s) => s.z !== undefined);
  // Pre-index active step key match so row rendering during playback does O(1) lookup (no O(N^2) steps.some per row!)
  const hasSelectedKeyAtCurrentFrame = React.useMemo(() => {
    if (!selectedStepKey) return false;
    return steps.some(
      (st, stIdx) =>
        getStepUniqueKey(st, stIdx) === selectedStepKey &&
        ((st.sourceCam1Frame ?? st.frame) === currentFrame || st.frame === currentFrame)
    );
  }, [selectedStepKey, steps, currentFrame]);

  // Note: intentionally never auto-scroll (`scrollIntoView`) during active video playback (`isPlaying === true`)
  // so 30-60 fps playback incurs zero layout-reflow jank in the Data Table pane.
  void isPlaying;

  return (
    <div id="table-view-container" className="flex flex-col h-full bg-white text-xs">
      {/* Table Toolbar */}
      <div className="bg-[#F1F3F5] border-b border-[#CBD5E1] px-2.5 py-1 flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <span className="font-bold text-[#1E293B] flex items-center gap-1">
            <Shield className="w-3.5 h-3.5 text-[#2563EB]" />
            <span>Telemetry Table</span>
          </span>

          {/* Mode Switcher */}
          <div className="flex items-center bg-white border border-[#CBD5E1] rounded-[3px] p-0.5">
            <button
              id="btn-table-mode-defense"
              type="button"
              onClick={() => setViewMode('defense')}
              className={`px-2 py-0.5 rounded-[2px] font-semibold text-[10px] transition-colors flex items-center gap-1 cursor-pointer ${
                viewMode === 'defense'
                  ? 'bg-[#2563EB] text-white'
                  : 'text-[#334155] hover:bg-[#F1F3F5]'
              }`}
              title="Defense & Flight Telemetry: Mach, G-Force, Slant Range, Azimuth, Elevation"
            >
              <span>Defense Telemetry</span>
            </button>
            <button
              id="btn-table-mode-standard"
              type="button"
              onClick={() => setViewMode('standard')}
              className={`px-2 py-0.5 rounded-[2px] font-semibold text-[10px] transition-colors cursor-pointer ${
                viewMode === 'standard'
                  ? 'bg-[#2563EB] text-white'
                  : 'text-[#334155] hover:bg-[#F1F3F5]'
              }`}
            >
              Kinematics
            </button>
            <button
              id="btn-table-mode-summary"
              type="button"
              onClick={() => setViewMode('summary')}
              className={`px-2 py-0.5 rounded-[2px] font-semibold text-[10px] transition-colors cursor-pointer ${
                viewMode === 'summary'
                  ? 'bg-[#0F172A] text-white'
                  : 'text-[#334155] hover:bg-[#F1F3F5]'
              }`}
              title="Official Flight-Test & Drop-Test Parameter Summary Table (Release, Mean, Min, Peak, Terminal, Net Δ)"
            >
              Summary Table
            </button>
          </div>

          {onUpdateGraphConfig && (
            <div className="flex items-center gap-1.5 font-mono text-[10px] text-[#334155]">
              <button
                id="btn-table-origin-tare"
                type="button"
                onClick={() =>
                  onUpdateGraphConfig({
                    relativeToOrigin: !relativeToOrigin,
                    useRelativeTime: !relativeToOrigin,
                  })
                }
                className="px-1.5 py-0.5 bg-white hover:bg-[#E2E8F0] border border-[#CBD5E1] rounded-[2px] cursor-pointer"
                title="Toggle Event-Zero (t₀) Origin Tare (0,0,0) vs Raw World Coordinates (synced with Plots & PDF)"
              >
                Origin:{' '}
                <strong className={relativeToOrigin ? 'text-[#2563EB]' : 'text-[#475569]'}>
                  {relativeToOrigin ? 't₀ (0,0)' : 'World'}
                </strong>
              </button>
              <button
                id="btn-table-release-rest"
                type="button"
                onClick={() => {
                  const nextMode: ReleaseBoundaryMode = releaseFromRestAtT0 ? 'free' : 'rest_clamped';
                  onUpdateGraphConfig({
                    releaseMode: nextMode,
                    releaseFromRestAtT0: nextMode === 'rest_clamped',
                  });
                }}
                className="px-1.5 py-0.5 bg-white hover:bg-[#E2E8F0] border border-[#CBD5E1] rounded-[2px] cursor-pointer"
                title="Release Boundary Condition (independent of Origin Tare): Free (2nd-order diff) vs Rest-Clamped v(t₀)=0 with spike-free quadratic release acceleration"
              >
                Release:{' '}
                <strong className={releaseFromRestAtT0 ? 'text-[#15803D]' : 'text-[#64748B]'}>
                  {releaseFromRestAtT0 ? 'Rest v(t₀)=0' : 'Free'}
                </strong>
              </button>
            </div>
          )}

          {/* Time Unit Selector */}
          <div className="flex items-center gap-1 ml-1 bg-white border border-[#CBD5E1] rounded-[3px] px-1 py-0.5">
            <Clock className="w-3 h-3 text-[#64748B]" />
            {(['auto', 's', 'ms', 'us'] as const).map((u) => (
              <button
                key={u}
                type="button"
                onClick={() => setTableTimeUnit(u)}
                className={`px-1.5 py-0.2 rounded-[2px] font-mono text-[9px] font-bold cursor-pointer ${
                  tableTimeUnit === u
                    ? 'bg-[#2563EB] text-white'
                    : 'text-[#334155] hover:bg-[#F1F3F5]'
                }`}
              >
                {u.toUpperCase()}
              </button>
            ))}
          </div>

          <span className="text-[11px] text-[#64748B] font-mono font-medium">
            ({steps.length} {steps.length === 1 ? 'row' : 'rows'})
          </span>

          {steps.length > 0 && (
            <span
              id="table-metrology-summary-badge"
              className="px-2 py-0.5 bg-white border border-[#CBD5E1] text-[10px] font-mono font-semibold text-[#0F172A] flex items-center gap-1.5"
              title={errorReport.gradeDescription}
            >
              <span>
                Acc: <strong>{errorReport.overallAccuracyPct.toFixed(2)}%</strong>
              </span>
              <span className="text-[#CBD5E1]">|</span>
              <span>
                NRMSE: <strong>{errorReport.nrmsePct.toFixed(2)}%</strong>
              </span>
              <span className="text-[#CBD5E1]">|</span>
              <span
                className={
                  errorReport.metrologyGrade === 'A'
                    ? 'text-[#15803D] font-bold'
                    : errorReport.metrologyGrade === 'B'
                    ? 'text-[#B45309] font-bold'
                    : 'text-[#B91C1C] font-bold'
                }
              >
                GRADE {errorReport.metrologyGrade}
              </span>
            </span>
          )}

          {clip && clip.fps >= 1000 && (
            <span className="bg-[#2563EB] text-white px-1.5 py-0.5 rounded-[2px] text-[10px] font-mono font-semibold">
              {clip.cameraModel || 'HIGH-SPEED'}: {clip.fps.toLocaleString()} fps
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            id="table-copy-tsv-btn"
            type="button"
            onClick={copyToClipboard}
            disabled={steps.length === 0}
            className="flex items-center gap-1 px-2 py-0.5 rounded-[3px] bg-white hover:bg-[#E2E8F0] disabled:opacity-40 text-[#1E293B] border border-[#CBD5E1] transition-colors text-[11px] font-medium cursor-pointer"
            title="Copy TSV to clipboard for Excel / Google Sheets / MATLAB"
          >
            {copied ? (
              <Check className="w-3 h-3 text-[#2563EB]" />
            ) : (
              <Copy className="w-3 h-3 text-[#334155]" />
            )}
            <span>{copied ? 'Copied' : 'Copy TSV'}</span>
          </button>

          <button
            id="table-download-csv-btn"
            type="button"
            onClick={exportCSV}
            disabled={steps.length === 0}
            className="flex items-center gap-1 px-2 py-0.5 rounded-[3px] bg-white hover:bg-[#E2E8F0] disabled:opacity-40 text-[#1E293B] border border-[#CBD5E1] transition-colors text-[11px] font-medium cursor-pointer"
            title="Export CSV telemetry file"
          >
            <Download className="w-3 h-3 text-[#334155]" />
            <span>Export CSV</span>
          </button>
        </div>
      </div>

      {/* Always-Visible Live Kinematics KPI Summary Bar */}
      {officialSummary && (
        <div
          id="table-live-kpi-bar"
          className="bg-[#F8FAFC] border-b border-[#CBD5E1] px-2.5 py-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 font-mono tabular-nums text-[10.5px] text-[#334155]"
        >
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span>
              Release |v₀|:{' '}
              <strong className={officialSummary.releaseSpeedMps === 0 ? 'text-[#15803D]' : 'text-[#0F172A]'}>
                {officialSummary.releaseSpeedMps.toFixed(3)} m/s
              </strong>
            </span>
            <span className="text-[#CBD5E1]">·</span>
            <span>
              Mean |v|:{' '}
              <strong className="text-[#1D4ED8]">{officialSummary.meanSpeedMps.toFixed(3)} m/s</strong>
            </span>
            <span className="text-[#CBD5E1]">·</span>
            <button
              type="button"
              onClick={() => {
                if (officialSummary.peakSpeedFrame !== null) {
                  onSelectFrame(officialSummary.peakSpeedFrame);
                }
              }}
              className="hover:underline cursor-pointer text-left"
              title="Click to jump playhead to Peak Resultant Speed frame"
            >
              Peak |v|:{' '}
              <strong className="text-[#B45309]">{officialSummary.peakSpeedMps.toFixed(3)} m/s</strong>
              {officialSummary.peakSpeedTimeSec !== null && (
                <span className="text-[#64748B]"> @{officialSummary.peakSpeedTimeSec.toFixed(3)}s</span>
              )}
            </button>
            <span className="text-[#CBD5E1]">·</span>
            <span>
              End |v|:{' '}
              <strong className="text-[#0F172A]">{officialSummary.terminalSpeedMps.toFixed(3)} m/s</strong>
            </span>
            <span className="text-[#CBD5E1]">·</span>
            <span>
              Drop ({officialSummary.gravityAxis}):{' '}
              <strong className="text-[#0F172A]">{officialSummary.dropHeightM.toFixed(3)} m</strong>
            </span>
            <span className="text-[#CBD5E1]">·</span>
            <span>
              Drift:{' '}
              <strong className="text-[#0F172A]">{officialSummary.horizontalDriftM.toFixed(3)} m</strong>
            </span>
            <span className="text-[#CBD5E1]">·</span>
            <span>
              Path s:{' '}
              <strong className="text-[#0F172A]">{officialSummary.pathLengthM.toFixed(3)} m</strong>
            </span>
            <span className="text-[#CBD5E1]">·</span>
            <button
              type="button"
              onClick={() => {
                if (officialSummary.peakAccelFrame !== null) {
                  onSelectFrame(officialSummary.peakAccelFrame);
                }
              }}
              className="hover:underline cursor-pointer text-left"
              title="Click to jump playhead to Peak G-Load frame"
            >
              Peak G:{' '}
              <strong className="text-[#B91C1C]">{officialSummary.peakGForce.toFixed(2)} g</strong>
            </button>
            <span className="text-[#CBD5E1]">·</span>
            <span>
              Δt: <strong className="text-[#0F172A]">{officialSummary.durationSec.toFixed(3)} s</strong>
            </span>
          </div>
          {viewMode !== 'summary' && (
            <button
              type="button"
              onClick={() => setViewMode('summary')}
              className="text-[10px] font-sans font-semibold text-[#2563EB] hover:underline cursor-pointer shrink-0"
            >
              Full Summary Table →
            </button>
          )}
        </div>
      )}

      {/* Table Content with Fixed Header & Alternating Zebra Striping */}
      <div className="flex-1 overflow-auto bg-white">
        {viewMode === 'summary' && officialSummary ? (
          <div id="official-parameter-summary-panel" className="p-2.5 flex flex-col gap-3">
            {/* Table A: Consolidated Channel Kinematics Summary */}
            <div>
              <div className="flex items-center justify-between border-b border-[#CBD5E1] pb-1 mb-1.5 flex-wrap gap-1">
                <div className="font-bold text-[#0F172A] text-[11px]">
                  Official Flight-Test Channel Summary — {officialSummary.trackName}
                </div>
                <div className="font-mono text-[10px] text-[#475569]">
                  {officialSummary.coordinateConvention.shortTag} ·{' '}
                  {officialSummary.accelFrameMode === 'specific_force_imu' ? 'IMU (a−g)' : 'Kinematic'} ·{' '}
                  {officialSummary.originTareActive
                    ? `Origin t₀ = F#${officialSummary.t0Frame} (0, 0${officialSummary.is3D ? ', 0' : ''})`
                    : 'World Coordinates'}{' '}
                  · {officialSummary.releaseFromRestActive ? 'Rest-Clamped v(t₀)=0' : 'Free 2nd-Order Diff'} · Basis: {officialSummary.filterBasisLabel}
                  {activeSnapshot ? ` · ${activeSnapshot.snapshotHash}` : ''}
                </div>
              </div>

              {/* Distinct Kinematics Scalar Readout (never conflating Net Displacement vs Path or Avg Velocity vs Mean Speed) */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-1.5 mb-2 font-mono tabular-nums text-[10px]">
                <div className="bg-[#F8FAFC] border border-[#CBD5E1] px-2 py-1">
                  <div className="text-[#64748B] font-sans text-[9.5px]">Net Displacement |Δr| vs Path L(t)</div>
                  <div className="font-bold text-[#0F172A]">
                    |Δr|={officialSummary.netDisplacementM.toFixed(4)}m · s={officialSummary.pathLengthM.toFixed(4)}m
                  </div>
                </div>
                <div className="bg-[#F8FAFC] border border-[#CBD5E1] px-2 py-1">
                  <div className="text-[#64748B] font-sans text-[9.5px]">Avg |Δr|/Δt vs Mean |v|</div>
                  <div className="font-bold text-[#1D4ED8]">
                    {officialSummary.avgVelocityMagMps.toFixed(3)} vs {officialSummary.meanSpeedMps.toFixed(3)} m/s
                  </div>
                </div>
                <div className="bg-[#F8FAFC] border border-[#CBD5E1] px-2 py-1">
                  <div className="text-[#64748B] font-sans text-[9.5px]">Terminal vs Impact-Win ({officialSummary.terminalWindowSamples}f)</div>
                  <div className="font-bold text-[#0F172A]">
                    {officialSummary.terminalSpeedMps.toFixed(3)} / {officialSummary.terminalWindowMeanSpeedMps.toFixed(3)} m/s
                  </div>
                </div>
                <div className="bg-[#F8FAFC] border border-[#CBD5E1] px-2 py-1">
                  <div className="text-[#64748B] font-sans text-[9.5px]">RMS |a| · Click-Jitter ±σv</div>
                  <div className="font-bold text-[#B91C1C]">
                    {officialSummary.rmsAccelMps2.toFixed(2)} m/s² ·{' '}
                    {officialSummary.velocityJitterUncertaintyMps != null
                      ? `±${officialSummary.velocityJitterUncertaintyMps.toFixed(3)} m/s`
                      : 'N/A'}
                  </div>
                </div>
              </div>

              {sensorComparison && (
                <div className="mb-2 bg-[#FAF5FF] border border-[#D8B4FE] px-2.5 py-1.5 font-mono tabular-nums text-[10.5px] flex flex-wrap items-center justify-between gap-2">
                  <span className="font-sans font-bold text-[#6B21A8]">
                    Reference Sensor Agreement ({sensorComparison.sensorName} · CH: {sensorComparison.channel})
                  </span>
                  <div className="flex flex-wrap items-center gap-3 text-[#0F172A]">
                    <span>RMSE: <strong className="text-[#7E22CE]">{sensorComparison.rmse.toFixed(4)} {sensorComparison.unit}</strong></span>
                    <span>Max Abs Err: <strong>{sensorComparison.maxAbsError.toFixed(4)} {sensorComparison.unit}</strong></span>
                    <span>Peak Lag: <strong>{sensorComparison.peakTimingLagMs >= 0 ? '+' : ''}{sensorComparison.peakTimingLagMs.toFixed(2)} ms</strong></span>
                    <span>R²: <strong className="text-[#059669]">{sensorComparison.rSquared.toFixed(4)}</strong></span>
                    <span>N={sensorComparison.overlapCount}</span>
                  </div>
                </div>
              )}

              <div className="overflow-x-auto border border-[#CBD5E1]">
                <table className="w-full text-left font-mono tabular-nums border-collapse text-[11px]">
                  <thead className="bg-[#E2E8F0] border-b border-[#CBD5E1] text-[#0F172A] font-bold whitespace-nowrap">
                    <tr>
                      <th className="py-1.5 px-2 border-r border-[#CBD5E1]">Parameter</th>
                      <th className="py-1.5 px-2 border-r border-[#CBD5E1] text-center">Unit</th>
                      <th className="py-1.5 px-2 border-r border-[#CBD5E1] text-right">Initial (t₀)</th>
                      <th className="py-1.5 px-2 border-r border-[#CBD5E1] text-right bg-[#EFF6FF] text-[#1D4ED8]">
                        Mean
                      </th>
                      <th className="py-1.5 px-2 border-r border-[#CBD5E1] text-right">RMS</th>
                      <th className="py-1.5 px-2 border-r border-[#CBD5E1] text-right">Min (@ t / F)</th>
                      <th className="py-1.5 px-2 border-r border-[#CBD5E1] text-right bg-amber-50 text-[#B45309]">
                        Peak (@ t / F)
                      </th>
                      <th className="py-1.5 px-2 border-r border-[#CBD5E1] text-right">Terminal</th>
                      <th className="py-1.5 px-2 border-r border-[#CBD5E1] text-right">Net Δ</th>
                      <th className="py-1.5 px-2 text-center">Basis</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E8F0] whitespace-nowrap">
                    {officialSummary.rows.map((row, rIdx) => {
                      const fmt = (v: number | null) =>
                        v !== null && Number.isFinite(v) ? v.toFixed(row.decimals) : '—';
                      return (
                        <tr
                          key={row.id}
                          className={
                            row.highlight
                              ? 'bg-[#EFF6FF] font-semibold text-[#0F172A]'
                              : rIdx % 2 === 0
                              ? 'bg-white text-[#1E293B]'
                              : 'bg-[#F8FAFC] text-[#1E293B]'
                          }
                        >
                          <td className="py-1 px-2 border-r border-[#E2E8F0] font-sans font-semibold text-[#0F172A]">
                            {row.label}
                          </td>
                          <td className="py-1 px-2 border-r border-[#E2E8F0] text-center text-[#64748B]">
                            {row.unit}
                          </td>
                          <td className="py-1 px-2 border-r border-[#E2E8F0] text-right">
                            {fmt(row.initial)}
                          </td>
                          <td className="py-1 px-2 border-r border-[#E2E8F0] text-right font-bold text-[#1D4ED8]">
                            {fmt(row.mean)}
                          </td>
                          <td className="py-1 px-2 border-r border-[#E2E8F0] text-right text-[#334155]">
                            {fmt(row.rms)}
                          </td>
                          <td className="py-1 px-2 border-r border-[#E2E8F0] text-right">
                            {row.min !== null ? (
                              <button
                                type="button"
                                onClick={() => {
                                  if (row.minFrame !== null) onSelectFrame(row.minFrame);
                                }}
                                className="hover:underline cursor-pointer"
                                title={
                                  row.minFrame !== null
                                    ? `Jump to Min frame F#${row.minFrame}`
                                    : undefined
                                }
                              >
                                <span>{fmt(row.min)}</span>
                                {row.minTimeSec !== null && (
                                  <span className="text-[9.5px] text-[#64748B] ml-1">
                                    @{row.minTimeSec.toFixed(3)}s{row.minFrame !== null ? `/F${row.minFrame}` : ''}
                                  </span>
                                )}
                              </button>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="py-1 px-2 border-r border-[#E2E8F0] text-right font-bold text-[#B45309]">
                            {row.peak !== null ? (
                              <button
                                type="button"
                                onClick={() => {
                                  if (row.peakFrame !== null) onSelectFrame(row.peakFrame);
                                }}
                                className="hover:underline cursor-pointer"
                                title={
                                  row.peakFrame !== null
                                    ? `Jump to Peak frame F#${row.peakFrame}`
                                    : undefined
                                }
                              >
                                <span>{fmt(row.peak)}</span>
                                {row.peakTimeSec !== null && (
                                  <span className="text-[9.5px] text-[#64748B] font-normal ml-1">
                                    @{row.peakTimeSec.toFixed(3)}s{row.peakFrame !== null ? `/F${row.peakFrame}` : ''}
                                  </span>
                                )}
                              </button>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="py-1 px-2 border-r border-[#E2E8F0] text-right">
                            {fmt(row.terminal)}
                          </td>
                          <td className="py-1 px-2 border-r border-[#E2E8F0] text-right text-[#334155]">
                            {fmt(row.netDelta)}
                          </td>
                          <td className="py-1 px-2 text-center text-[10px] text-[#475569]">
                            {row.basis}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Table B: Official Drop-Test & Ballistic Performance Metrics */}
            <div>
              <div className="font-bold text-[#0F172A] text-[11px] border-b border-[#CBD5E1] pb-1 mb-1.5">
                Drop-Test &amp; Trajectory Flight-Test Metrics (Synchronized 1:1 with Exported PDF)
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-x-4 gap-y-1 border border-[#CBD5E1] bg-[#F8FAFC] p-2 font-mono tabular-nums text-[10.5px]">
                <div className="flex justify-between border-b border-[#E2E8F0] py-0.5">
                  <span className="font-sans text-[#475569]">Observation Window / Samples</span>
                  <strong className="text-[#0F172A]">
                    {officialSummary.durationSec.toFixed(4)} s ({officialSummary.validCount} valid / {officialSummary.totalCount} total)
                  </strong>
                </div>
                <div className="flex justify-between border-b border-[#E2E8F0] py-0.5">
                  <span className="font-sans text-[#475569]">Vertical Drop ({officialSummary.gravityAxis}) · Horizontal Drift</span>
                  <strong className="text-[#0F172A]">
                    {officialSummary.dropHeightM.toFixed(4)} m · {officialSummary.horizontalDriftM.toFixed(4)} m
                  </strong>
                </div>
                <div className="flex justify-between border-b border-[#E2E8F0] py-0.5">
                  <span className="font-sans text-[#475569]">Net Displacement |Δr| vs. Path L(t)</span>
                  <strong className="text-[#0F172A]">
                    {officialSummary.netDisplacementM.toFixed(4)} m / {officialSummary.pathLengthM.toFixed(4)} m
                  </strong>
                </div>
                <div className="flex justify-between border-b border-[#E2E8F0] py-0.5">
                  <span className="font-sans text-[#475569]">Mean Resultant Velocity (Overall)</span>
                  <strong className="text-[#1D4ED8]">{officialSummary.meanSpeedMps.toFixed(3)} m/s</strong>
                </div>
                <div className="flex justify-between border-b border-[#E2E8F0] py-0.5">
                  <span className="font-sans text-[#475569]">Release |v₀| → Terminal |v_end|</span>
                  <strong className="text-[#0F172A]">
                    {officialSummary.releaseSpeedMps.toFixed(3)} → {officialSummary.terminalSpeedMps.toFixed(3)} m/s
                  </strong>
                </div>
                <div className="flex justify-between border-b border-[#E2E8F0] py-0.5">
                  <span className="font-sans text-[#475569]">Mean Vertical Accel vs. 1g</span>
                  <strong className="text-[#0F172A]">
                    {officialSummary.meanVerticalAccelMps2.toFixed(3)} m/s² (Δ = {(Math.abs(officialSummary.meanVerticalAccelMps2) - 9.80665).toFixed(3)} m/s²)
                  </strong>
                </div>
                <div className="flex justify-between border-b border-[#E2E8F0] py-0.5 md:border-b-0">
                  <span className="font-sans text-[#475569]">Peak Acceleration / G-Load / Mach</span>
                  <strong className="text-[#B91C1C]">
                    {officialSummary.peakAccelMps2.toFixed(2)} m/s² ({officialSummary.peakGForce.toFixed(2)} g · M {officialSummary.peakMach.toFixed(4)})
                  </strong>
                </div>
                <div className="flex justify-between py-0.5">
                  <span className="font-sans text-[#475569]">Terminal KE / Gravitational ΔPE (m={officialSummary.massKg.toFixed(2)} kg)</span>
                  <strong className="text-[#0F172A]">
                    {officialSummary.terminalKeJ.toFixed(2)} J / {officialSummary.deltaPeJ.toFixed(2)} J
                  </strong>
                </div>
              </div>
            </div>
          </div>
        ) : steps.length > 0 ? (
          <table className="w-full text-left font-mono border-collapse text-[11px]">
            <thead className="bg-[#E2E8F0] sticky top-0 z-10 border-b border-[#CBD5E1] text-[#1E293B] font-bold select-none whitespace-nowrap">
              {viewMode === 'defense' ? (
                <tr>
                  <th className="py-1.5 px-2 text-center w-10 border-r border-[#CBD5E1]">F#</th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1] bg-[#EFF6FF] text-[#1D4ED8]">
                    {timeHeader}
                  </th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">
                    {relativeToOrigin ? 'Δx (m)' : 'x (m)'}
                  </th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">
                    {relativeToOrigin ? 'Δy (m)' : 'y (m)'}
                  </th>
                  {hasZ && (
                    <th className="py-1.5 px-2 border-r border-[#CBD5E1]">
                      {relativeToOrigin ? 'Δz (m)' : 'z (m)'}
                    </th>
                  )}
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">
                    {relativeToOrigin ? '|Δr| (m)' : 'Slant R (m)'}
                  </th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">Azimuth (°)</th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">Elevation (°)</th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1] bg-amber-50 text-[#B45309]">
                    Speed (m/s)
                  </th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1] bg-amber-50 text-[#B45309]">
                    Mach
                  </th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1] bg-red-50 text-[#B91C1C]">
                    G-Force (g)
                  </th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">a (m/s²)</th>
                  <th
                    className="py-1.5 px-2 border-r border-[#CBD5E1] bg-[#FEF2F2] text-[#991B1B]"
                    title="Zero-Safe Span-Normalized Error Percentage (%)"
                  >
                    Error_Pct (%)
                  </th>
                  <th
                    className="py-1.5 px-2 border-r border-[#CBD5E1] bg-[#F0FDF4] text-[#166534]"
                    title="Instantaneous Metrological Accuracy Percentage (100% - Error_Pct)"
                  >
                    Accuracy_Pct (%)
                  </th>
                  <th
                    className="py-1.5 px-2 border-r border-[#CBD5E1] bg-[#F8FAFC] text-[#334155]"
                    title="Absolute Metrological Residual (±1σ physical uncertainty)"
                  >
                    Residual_Abs ({errorReport.unit})
                  </th>
                  <th className="py-1.5 px-2 text-center w-8">Del</th>
                </tr>
              ) : (
                <tr>
                  <th className="py-1.5 px-2 text-center w-10 border-r border-[#CBD5E1]">F#</th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1] bg-[#EFF6FF] text-[#1D4ED8]">
                    {timeHeader}
                  </th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">
                    {relativeToOrigin ? 'Δx (m)' : 'x (m)'}
                  </th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">
                    {relativeToOrigin ? 'Δy (m)' : 'y (m)'}
                  </th>
                  {hasZ && (
                    <th className="py-1.5 px-2 border-r border-[#CBD5E1]">
                      {relativeToOrigin ? 'Δz (m)' : 'z (m)'}
                    </th>
                  )}
                  {hasZ && (
                    <th
                      className="py-1.5 px-2 border-r border-[#CBD5E1] bg-[#F8FAFC] text-[#334155]"
                      title="2D Reprojection residual in pixels. 3D reconstruction error available when independent ground truth is supplied."
                    >
                      Reproj (px)
                    </th>
                  )}
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">vx</th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">vy</th>
                  {hasZ && <th className="py-1.5 px-2 border-r border-[#CBD5E1]">vz</th>}
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">v (m/s)</th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">ax</th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">ay</th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">a (m/s²)</th>
                  <th
                    className="py-1.5 px-2 border-r border-[#CBD5E1] bg-[#FEF2F2] text-[#991B1B]"
                    title="Zero-Safe Span-Normalized Error Percentage (%)"
                  >
                    Error_Pct (%)
                  </th>
                  <th
                    className="py-1.5 px-2 border-r border-[#CBD5E1] bg-[#F0FDF4] text-[#166534]"
                    title="Instantaneous Metrological Accuracy Percentage (100% - Error_Pct)"
                  >
                    Accuracy_Pct (%)
                  </th>
                  <th
                    className="py-1.5 px-2 border-r border-[#CBD5E1] bg-[#F8FAFC] text-[#334155]"
                    title="Absolute Metrological Residual (±1σ physical uncertainty)"
                  >
                    Residual_Abs ({errorReport.unit})
                  </th>
                  <th className="py-1.5 px-2 text-center w-8">Del</th>
                </tr>
              )}
            </thead>
            <tbody className="divide-y divide-[#E2E8F0] whitespace-nowrap">
              {steps.map((s, idx) => {
                const rowStepKey = getStepUniqueKey(s, idx);
                const matchesCurrentFrame = (s.sourceCam1Frame ?? s.frame) === currentFrame || s.frame === currentFrame;
                const isActive = hasSelectedKeyAtCurrentFrame
                  ? rowStepKey === selectedStepKey
                  : matchesCurrentFrame;
                const isRejected = Boolean(s.rejected);
                const isOccluded =
                  s.valid === false ||
                  s.tracking?.status === 'occluded' ||
                  s.tracking?.status === 'failed';
                const isInvalidStep =
                  isRejected || isOccluded || !Number.isFinite(s.x) || !Number.isFinite(s.y);
                const isInterpolatedAny = Boolean(s.isInterpolatedCam1 || s.isInterpolatedCam2);
                const isMonocularOnly = Boolean(s.isMonocularOnly);
                const coordConv = graphConfig?.coordConvention ?? 'ENU_Z_UP';
                const applyCellRule = (val: number | null | undefined, variable: string): number | null => {
                  if (val === null || val === undefined || !Number.isFinite(val)) return null;
                  const sign = getChannelPolaritySign(
                    variable,
                    coordConv,
                    graphConfig?.invertChannels,
                    graphConfig?.channelSignConfig
                  );
                  const signed = val * sign;
                  const norm = Object.is(signed, -0) ? 0 : signed;
                  return isChannelRectifiedPositive(variable, graphConfig?.channelSignConfig)
                    ? Math.abs(norm)
                    : norm;
                };
                const snapRow = activeSnapshot?.rows[idx];
                const rawEventT = snapRow ? snapRow.rawTimeSec : getStepEventTime(s);
                const dispTimeSec = snapRow ? snapRow.displayTimeSec : useRelativeTime ? rawEventT - t0 : rawEventT;
                const xDisp = isInvalidStep ? null : snapRow ? snapRow.xDisplay : applyCellRule(relativeToOrigin ? s.x - x0 : s.x, 'x');
                const yDisp = isInvalidStep ? null : snapRow ? snapRow.yDisplay : applyCellRule(relativeToOrigin ? s.y - y0 : s.y, 'y');
                const zDisp =
                  isInvalidStep || isMonocularOnly
                    ? null
                    : snapRow
                    ? snapRow.zDisplay
                    : s.z !== undefined && s.z !== null && Number.isFinite(s.z)
                    ? applyCellRule(relativeToOrigin ? s.z - z0 : s.z, 'z')
                    : null;
                const slantR = isInvalidStep
                  ? null
                  : snapRow
                  ? relativeToOrigin
                    ? snapRow.displacementMag
                    : Math.hypot(snapRow.xGlobal, snapRow.yGlobal, snapRow.zGlobal ?? 0)
                  : relativeToOrigin
                  ? Math.hypot(s.x - x0, s.y - y0, (s.z ?? 0) - z0)
                  : s.slantRange ?? Math.hypot(s.x, s.y, s.z ?? 0);
                const azimDisp = isInvalidStep ? null : applyCellRule(s.yaw ?? s.azimuthDeg, 'yaw');
                const elevDisp = isInvalidStep ? null : applyCellRule(s.pitch ?? s.elevationDeg, 'pitch');
                const vxDisp = isInvalidStep ? null : snapRow ? snapRow.vx : applyCellRule(s.vx, 'vx');
                const vyDisp = isInvalidStep ? null : snapRow ? snapRow.vy : applyCellRule(s.vy, 'vy');
                const vzDisp = isInvalidStep || isMonocularOnly ? null : snapRow ? snapRow.vz : applyCellRule(s.vz, 'vz');
                const axDisp = isInvalidStep ? null : snapRow ? snapRow.ax : applyCellRule(s.ax, 'ax');
                const ayDisp = isInvalidStep ? null : snapRow ? snapRow.ay : applyCellRule(s.ay, 'ay');
                const vDisp = !isInvalidStep ? (snapRow ? snapRow.speed : s.v ?? null) : null;
                const machDisp = !isInvalidStep ? (snapRow ? snapRow.mach : s.machNumber ?? null) : null;
                const gDisp = !isInvalidStep ? (snapRow ? snapRow.gForce : s.gForce ?? null) : null;
                const aDisp = !isInvalidStep ? (snapRow ? snapRow.accelMag : s.a ?? null) : null;
                const hasDualSourceFrames =
                  analysisMode === '3D' &&
                  (s.sourceCam1Frame !== undefined || s.sourceCam2Frame !== undefined);
                const handleRowClick = () => {
                  setSelectedStepKey(rowStepKey);
                  if (
                    analysisMode === '3D' &&
                    onSelectEventTime &&
                    s.eventTimeSec !== undefined &&
                    Number.isFinite(s.eventTimeSec)
                  ) {
                    onSelectEventTime(
                      s.eventTimeSec,
                      s.sourceCam1Frame ?? s.frame,
                      s.sourceCam2Frame ?? s.cam2Frame
                    );
                    return;
                  }
                  onSelectFrame(s.frame);
                };
                return (
                  <tr
                    key={rowStepKey}
                    onClick={handleRowClick}
                    className={`cursor-pointer transition-colors ${
                      isActive
                        ? 'bg-[#2563EB] text-white font-bold'
                        : isRejected || isOccluded
                        ? 'bg-[#FEF2F2] hover:bg-[#FEE2E2] text-[#991B1B]'
                        : idx % 2 === 0
                        ? 'bg-white hover:bg-[#F1F3F5] text-[#1E293B]'
                        : 'bg-[#F8FAFC] hover:bg-[#F1F3F5] text-[#1E293B]'
                    }`}
                  >
                    <td
                      className={`py-1 px-2 text-center border-r border-[#E2E8F0] font-semibold ${
                        isActive ? 'text-white' : isRejected || isOccluded ? 'text-[#B91C1C]' : 'text-[#64748B]'
                      }`}
                      title={
                        isRejected
                          ? s.rejectionReason ||
                            (s.rejectionCode
                              ? `${s.rejectionCode} — Rejected triangulation observation`
                              : 'Rejected observation (degenerate triangulation or outlier)')
                          : isOccluded
                          ? 'Occluded / invalid 6-DOF pose solve (valid: false)'
                          : hasDualSourceFrames
                          ? `Cam 1 F#${s.sourceCam1Frame ?? '—'} | Cam 2 F#${s.sourceCam2Frame ?? '—'}${
                              s.eventTimeSec !== undefined ? ` | τ = ${s.eventTimeSec.toFixed(4)} s` : ''
                            }${isMonocularOnly ? ' | Monocular observation (not yet triangulated)' : ''}`
                          : undefined
                      }
                    >
                      <span>
                        {hasDualSourceFrames
                          ? `${s.sourceCam1Frame ?? '·'}/${s.sourceCam2Frame ?? '·'}`
                          : s.frame}
                      </span>
                      {isRejected && (
                        <span
                          className={`ml-1 text-[8.5px] font-bold px-0.5 rounded-[1px] ${
                            isActive ? 'bg-red-300/30 text-white' : 'bg-red-100 text-red-700'
                          }`}
                          title={
                            s.rejectionReason ||
                            (s.rejectionCode
                              ? `${s.rejectionCode} — Rejected triangulation observation`
                              : 'Rejected observation (degenerate triangulation or outlier)')
                          }
                        >
                          [REJECTED]
                        </span>
                      )}
                      {!isRejected && isOccluded && (
                        <span
                          className={`ml-1 text-[8.5px] font-bold px-0.5 rounded-[1px] ${
                            isActive ? 'bg-amber-300/30 text-white' : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          [OCCLUDED]
                        </span>
                      )}
                      {isMonocularOnly && (
                        <span
                          className={`ml-1 text-[8.5px] font-bold px-0.5 rounded-[1px] ${
                            isActive ? 'bg-slate-200/30 text-white' : 'bg-slate-200 text-slate-700'
                          }`}
                          title="Single-camera observation preserved outside stereo overlap window (not triangulated in 3D)"
                        >
                          MONO
                        </span>
                      )}
                      {isInterpolatedAny && (
                        <span
                          className={`ml-1 text-[8.5px] font-bold px-0.5 rounded-[1px] ${
                            isActive ? 'bg-amber-400/30 text-amber-200' : 'bg-amber-100 text-amber-700'
                          }`}
                          title={`Monotone PCHIP temporally interpolated sample (Δt=${((s.temporalDeltaSeconds || 0) * 1e3).toFixed(2)} ms)`}
                        >
                          PCHIP
                        </span>
                      )}
                    </td>
                    <td className="py-1 px-2 border-r border-[#cccccc] font-semibold">
                      {Number.isFinite(dispTimeSec) ? formatStepTime(dispTimeSec) : '—'}
                    </td>
                    <td className="py-1 px-2 border-r border-[#cccccc] font-medium">
                      {xDisp !== null ? xDisp.toFixed(4) : '—'}
                    </td>
                    <td className="py-1 px-2 border-r border-[#cccccc] font-medium">
                      {yDisp !== null ? yDisp.toFixed(4) : '—'}
                    </td>
                    {viewMode === 'defense' ? (
                      <>
                        {hasZ && (
                          <td
                            className="py-1 px-2 border-r border-[#cccccc] font-medium"
                            title={s.isInterpolatedCam2 ? 'Triangulated using sub-frame spline-interpolated Camera 2 ray' : undefined}
                          >
                            {zDisp !== null ? zDisp.toFixed(4) : '—'}
                            {zDisp !== null && s.isInterpolatedCam2 && (
                              <span className={`text-[9px] font-bold ml-0.5 ${isActive ? 'text-amber-300' : 'text-amber-600'}`}>
                                *
                              </span>
                            )}
                          </td>
                        )}
                        <td className="py-1 px-2 border-r border-[#cccccc] font-bold">
                          {slantR !== null ? slantR.toFixed(4) : '—'}
                        </td>
                        <td className="py-1 px-2 border-r border-[#cccccc]">
                          {azimDisp !== null ? `${azimDisp.toFixed(2)}°` : '—'}
                        </td>
                        <td className="py-1 px-2 border-r border-[#cccccc]">
                          {elevDisp !== null ? `${elevDisp.toFixed(2)}°` : '—'}
                        </td>
                        <td className="py-1 px-2 border-r border-[#cccccc] font-bold text-amber-700">
                          {vDisp !== null ? vDisp.toFixed(2) : '—'}
                        </td>
                        <td className="py-1 px-2 border-r border-[#cccccc] font-bold text-blue-700">
                          {machDisp !== null ? `M ${machDisp.toFixed(3)}` : '—'}
                        </td>
                        <td className="py-1 px-2 border-r border-[#cccccc] font-bold text-red-700">
                          {gDisp !== null
                            ? `${gDisp >= 1000 ? gDisp.toExponential(2) : gDisp.toFixed(1)} g`
                            : '—'}
                        </td>
                        <td className="py-1 px-2 border-r border-[#cccccc]">
                          {aDisp !== null
                            ? aDisp >= 10000
                              ? aDisp.toExponential(3)
                              : aDisp.toFixed(2)
                            : '—'}
                        </td>
                      </>
                    ) : (
                      <>
                        {hasZ && (
                          <td className="py-1 px-2 border-r border-[#cccccc] font-medium">
                            {zDisp !== null ? zDisp.toFixed(4) : '—'}
                          </td>
                        )}
                        {hasZ && (
                          <td
                            className="py-1 px-2 border-r border-[#cccccc] font-mono text-[#065f46]"
                            title="2D Reprojection residual in pixels. 3D reconstruction error available when independent ground truth is supplied."
                          >
                            {!isInvalidStep && s.triangulationResidual != null && Number.isFinite(s.triangulationResidual)
                              ? s.triangulationResidual.toFixed(2)
                              : !isInvalidStep && s.residual != null && Number.isFinite(s.residual)
                              ? s.residual.toFixed(2)
                              : '—'}
                          </td>
                        )}
                        <td className="py-1 px-2 border-r border-[#cccccc]">
                          {vxDisp !== null ? vxDisp.toFixed(3) : '—'}
                        </td>
                        <td className="py-1 px-2 border-r border-[#cccccc]">
                          {vyDisp !== null ? vyDisp.toFixed(3) : '—'}
                        </td>
                        {hasZ && (
                          <td className="py-1 px-2 border-r border-[#cccccc]">
                            {vzDisp !== null ? vzDisp.toFixed(3) : '—'}
                          </td>
                        )}
                        <td className="py-1 px-2 border-r border-[#cccccc] font-bold">
                          {vDisp !== null ? vDisp.toFixed(3) : '—'}
                        </td>
                        <td className="py-1 px-2 border-r border-[#cccccc]">
                          {axDisp !== null ? axDisp.toFixed(2) : '—'}
                        </td>
                        <td className="py-1 px-2 border-r border-[#cccccc]">
                          {ayDisp !== null ? ayDisp.toFixed(2) : '—'}
                        </td>
                        <td className="py-1 px-2 border-r border-[#cccccc] font-semibold">
                          {aDisp !== null ? aDisp.toFixed(2) : '—'}
                        </td>
                      </>
                    )}
                    {(() => {
                      const fmErr = stepKeyErrorMap.get(rowStepKey) ?? frameErrorMap.get(s.frame);
                      const errPct = fmErr?.errorPct ?? 0;
                      const accPct = fmErr?.accuracyPct ?? 100;
                      const resAbs = fmErr?.absoluteUncertainty ?? 0;
                      const isOutlier = Boolean(fmErr?.isOutlier2Sigma);
                      return (
                        <>
                          <td
                            className="py-1 px-2 border-r border-[#cccccc]"
                            title={
                              isOutlier
                                ? `Exceeds 95% (2-Sigma = ±${errorReport.p95ErrorPct.toFixed(
                                    2
                                  )}%) Error Threshold — Click row to scrub video playhead`
                                : `Within 95% confidence envelope`
                            }
                          >
                            {isOutlier ? (
                              <span
                                className={`inline-flex items-center px-1.5 py-0.2 text-[10px] font-bold border ${
                                  isActive
                                    ? 'bg-red-700 text-white border-red-300'
                                    : 'bg-[#FEF2F2] text-[#DC2626] border-[#FECACA]'
                                }`}
                              >
                                ±{errPct.toFixed(2)}% [2σ]
                              </span>
                            ) : (
                              <span className={isActive ? 'text-white' : 'text-[#0F172A]'}>
                                ±{errPct.toFixed(2)}%
                              </span>
                            )}
                          </td>
                          <td
                            className={`py-1 px-2 border-r border-[#cccccc] font-bold ${
                              isActive ? 'text-white' : 'text-[#15803D]'
                            }`}
                          >
                            {accPct.toFixed(2)}%
                          </td>
                          <td
                            className={`py-1 px-2 border-r border-[#cccccc] ${
                              isActive ? 'text-white' : 'text-[#334155]'
                            }`}
                          >
                            {formatCompactAbsoluteError(resAbs, errorReport.unit)}
                          </td>
                        </>
                      );
                    })()}
                    <td className="py-1 px-2 text-center">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeletePoint(s.frame);
                        }}
                        className={`p-0.5 rounded transition-colors ${
                          isActive
                            ? 'text-white hover:text-red-300'
                            : 'text-[#666666] hover:text-[#8b0000]'
                        }`}
                        title="Delete step point"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <div className="h-full flex flex-col items-center justify-center text-[#555555] text-xs p-4">
            <p className="font-semibold text-black">No data recorded for this track.</p>
            <p className="text-[11px] text-[#555555] mt-1">
              Click on video frames or press Shift+Click to record position steps.
            </p>
          </div>
        )}
      </div>
    </div>
  );
});
TableView.displayName = 'TableView';
