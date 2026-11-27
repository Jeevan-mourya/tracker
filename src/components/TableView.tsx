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
  conditionStepsForGraphing,
  getChannelPolaritySign,
  isChannelRectifiedPositive,
  formatSignMatrixSummary,
  deriveSixChannelSeries,
  getStepUniqueKey,
  DEFAULT_GRAPH_CONFIG,
} from '../utils/sixChannelGraphing';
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
  triangulation?: TriangulationConfig;
  calibration?: Calibration;
  irigOriginIso?: string;
  metrologyProfile?: MetrologyStandardsProfile;
  traceability?: MetrologicalTraceabilityRecord;
  ambientEnvironment?: AmbientRangeEnvironment;
  provenanceHashes?: ProvenanceHashRecord;
  auditTrail?: AuditTrailEntry[];
  onExportCsvComplete?: (info: { csvSha256: string; fileName: string }) => void;
  onSelectFrame: (frame: number) => void;
  onSelectEventTime?: (tauSec: number, cam1Frame?: number, cam2Frame?: number) => void;
  onDeletePoint: (frame: number) => void;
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

  const steps = conditionStepsForGraphing(
    rawSteps,
    filterCfg,
    refFrameMode,
    activeVirtPtId,
    localSoundSpeedMps
  );
  const sorted = [...steps].sort((a, b) => {
    if (a.eventTimeSec !== undefined || b.eventTimeSec !== undefined) {
      const dt = (a.eventTimeSec ?? a.time) - (b.eventTimeSec ?? b.time);
      if (Math.abs(dt) > 1e-9) return dt;
    }
    return a.frame - b.frame;
  });
  const refT0Frame = graphConfig?.referenceFrameT0 ?? sorted[0]?.frame ?? 0;
  const refStep = sorted.find((s) => s.frame === refT0Frame) || sorted[0];

  const filterLabel =
    filterCfg.type === 'savgol'
      ? `Savitzky-Golay (window=${filterCfg.windowSize || 7}, polyOrder=${filterCfg.polyOrder || 2})`
      : filterCfg.type === 'butterworth'
      ? `Zero-Phase 4th-Order Butterworth LP (cutoff=${filterCfg.cutoffHz || 45} Hz)`
      : 'Raw (Unfiltered)';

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
    ...modeSpecificHeaderLines,
    `# Event-Zero Tare Frame (t0): Frame #${refStep.frame} (t0 = ${refStep.time.toFixed(6)} s)`,
    `# Derivative Conditioning Filter: ${filterLabel}`,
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

    const rows = sorted.map((s) => {
      const tVal = s.eventTimeSec ?? s.time;
      const refTVal = refStep.eventTimeSec ?? refStep.time;
      const relTime = tVal - refTVal;
      const isBad = Boolean(s.rejected) || s.valid === false || !Number.isFinite(s.x) || !Number.isFinite(s.y);
      if (isBad) {
        return [
          s.frame.toString(),
          formatStepTime(tVal),
          safeFmt(relTime, 6),
          ...new Array(33).fill(''),
        ];
      }
      const dx = applyChannelRule(s.x - (Number.isFinite(refStep.x) ? refStep.x : 0), 'x');
      const dy = applyChannelRule(s.y - (Number.isFinite(refStep.y) ? refStep.y : 0), 'y');
      const hasZVal = !s.isMonocularOnly && s.z !== undefined && Number.isFinite(s.z);
      const dz = hasZVal
        ? applyChannelRule(s.z! - (Number.isFinite(refStep.z ?? NaN) ? refStep.z! : 0), 'z')
        : null;
      const dist3d = Math.hypot(
        s.x - (Number.isFinite(refStep.x) ? refStep.x : 0),
        s.y - (Number.isFinite(refStep.y) ? refStep.y : 0),
        hasZVal ? s.z! - (Number.isFinite(refStep.z ?? NaN) ? refStep.z! : 0) : 0
      );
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
      const vx = s.vx != null && Number.isFinite(s.vx) ? applyChannelRule(s.vx, 'vx') : null;
      const vy = s.vy != null && Number.isFinite(s.vy) ? applyChannelRule(s.vy, 'vy') : null;
      const vz = !s.isMonocularOnly && s.vz != null && Number.isFinite(s.vz) ? applyChannelRule(s.vz, 'vz') : null;
      const ax = s.ax != null && Number.isFinite(s.ax) ? applyChannelRule(s.ax, 'ax') : null;
      const ay = s.ay != null && Number.isFinite(s.ay) ? applyChannelRule(s.ay, 'ay') : null;
      const az = !s.isMonocularOnly && s.az != null && Number.isFinite(s.az) ? applyChannelRule(s.az, 'az') : null;
      const omegaRoll = applyChannelRule(s.omegaRoll ?? 0, 'omegaRoll');
      const omegaPitch = applyChannelRule(s.omegaPitch ?? 0, 'omegaPitch');
      const omegaYaw = applyChannelRule(s.omegaYaw ?? 0, 'omegaYaw');
      const rmsPx = s.triangulationResidual ?? s.residual ?? 0;

      return [
        s.frame.toString(),
        formatStepTime(tVal),
        safeFmt(relTime, 6),
        safeFmt(dx, 5),
        safeFmt(dy, 5),
        safeFmt(dz, 5),
        safeFmt(dist3d, 5),
        safeFmt(roll, 3),
        safeFmt(pitch, 3),
        safeFmt(yaw, 3),
        safeFmt(vx, 4),
        safeFmt(vy, 4),
        safeFmt(vz, 4),
        safeFmt(s.v, 4),
        safeFmt(ax, 4),
        safeFmt(ay, 4),
        safeFmt(az, 4),
        safeFmt(s.a, 4),
        safeFmt(omegaRoll, 3),
        safeFmt(omegaPitch, 3),
        safeFmt(omegaYaw, 3),
        safeFmt(s.machNumber, 4),
        safeFmt(s.gForce, 3),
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
        safeFmt(frameErrorLookup.get(s.frame)?.errorPct ?? 0, 4),
        safeFmt(frameErrorLookup.get(s.frame)?.accuracyPct ?? 100, 4),
        safeFmt(frameErrorLookup.get(s.frame)?.absoluteUncertainty ?? 0, 5),
      ];
    });

    return [...metadataHeaderLines, headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
  }

  // Standard Kinematics CSV with metadata header
  const hasZ = sorted.some((s) => s.z !== undefined);
  const headers = hasZ
    ? [
        'Frame',
        `time_${effectiveUnit}`,
        'time_seconds',
        'x_m',
        'y_m',
        'z_m',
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
        'vx_mps',
        'vy_mps',
        'v_mps',
        'ax_mps2',
        'ay_mps2',
        'a_mps2',
        'KE_J',
        'PE_J',
        'Error_Pct',
        'Accuracy_Pct',
        'Residual_Abs',
      ];

  const rows = sorted.map((s) => {
    const fmErr = frameErrorLookup.get(s.frame);
    const tVal = s.eventTimeSec ?? s.time;
    const isBad = Boolean(s.rejected) || s.valid === false || !Number.isFinite(s.x) || !Number.isFinite(s.y);
    const base = [
      s.frame.toString(),
      formatStepTime(tVal),
      Number.isFinite(tVal) ? tVal.toExponential(6) : '',
      !isBad && Number.isFinite(s.x) ? s.x.toFixed(5) : '',
      !isBad && Number.isFinite(s.y) ? s.y.toFixed(5) : '',
    ];
    if (hasZ) {
      base.push(!isBad && !s.isMonocularOnly && s.z !== undefined && Number.isFinite(s.z) ? s.z.toFixed(5) : '');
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
    base.push(s.vx?.toFixed(5) ?? '', s.vy?.toFixed(5) ?? '');
    if (hasZ) {
      base.push(s.vz?.toFixed(5) ?? '');
    }
    base.push(s.v?.toFixed(5) ?? '', s.ax?.toFixed(5) ?? '', s.ay?.toFixed(5) ?? '');
    if (hasZ) {
      base.push(s.az?.toFixed(5) ?? '');
    }
    base.push(
      s.a?.toFixed(5) ?? '',
      s.kineticEnergy?.toFixed(5) ?? '',
      s.potentialEnergy?.toFixed(5) ?? '',
      (fmErr?.errorPct ?? 0).toFixed(4),
      (fmErr?.accuracyPct ?? 100).toFixed(4),
      (fmErr?.absoluteUncertainty ?? 0).toFixed(5)
    );
    return base;
  });

  return [...metadataHeaderLines, headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

export const buildDefenseTelemetryCSV = buildCertifiedDefenseTelemetryCSV;

export const TableView: React.FC<TableViewProps> = ({
  tracks,
  activeTrackId,
  currentFrame,
  clip,
  analysisMode = '2D',
  graphConfig,
  triangulation,
  calibration,
  irigOriginIso,
  metrologyProfile,
  traceability,
  ambientEnvironment,
  provenanceHashes,
  auditTrail,
  onExportCsvComplete,
  onSelectFrame,
  onSelectEventTime,
  onDeletePoint,
}) => {
  const [copied, setCopied] = useState(false);
  const [viewMode, setViewMode] = useState<'standard' | 'defense'>('defense'); // Default to defense for high-speed & ballistics
  const [tableTimeUnit, setTableTimeUnit] = useState<'auto' | 's' | 'ms' | 'us' | 'ns'>(clip?.timeUnit || 'auto');

  const activeTrack = tracks.find((t) => t.id === activeTrackId) || tracks[0];
  const localSoundSpeedMps = resolveSoundSpeedMps(ambientEnvironment);
  const steps = React.useMemo(() => {
    const raw = activeTrack ? activeTrack.steps : [];
    if (raw.length === 0) return [];
    return conditionStepsForGraphing(
      raw,
      graphConfig?.filterConfig ?? { type: 'raw', windowSize: 7, polyOrder: 2, cutoffHz: 45 },
      graphConfig?.referenceFrameMode ?? 'M_wrt_L',
      graphConfig?.activeVirtualPointId,
      localSoundSpeedMps
    );
  }, [
    activeTrack,
    graphConfig?.filterConfig,
    graphConfig?.referenceFrameMode,
    graphConfig?.activeVirtualPointId,
    localSoundSpeedMps,
  ]);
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

  const timeHeader = effectiveUnit === 'us' ? 't (µs)' : effectiveUnit === 'ms' ? 't (ms)' : 't (s)';

  const formatStepTime = (tSec: number): string => {
    if (effectiveUnit === 'us') {
      return (tSec * 1e6).toFixed(2);
    } else if (effectiveUnit === 'ms') {
      return (tSec * 1000).toFixed(3);
    } else {
      return tSec < 0.001 ? tSec.toExponential(4) : tSec.toFixed(5);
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
    const csvStr = buildCertifiedDefenseTelemetryCSV(
      activeTrack,
      clip,
      analysisMode,
      graphConfig,
      viewMode,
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
    const csvStr = buildCertifiedDefenseTelemetryCSV(
      activeTrack,
      clip,
      analysisMode,
      graphConfig,
      viewMode,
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
          </div>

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

      {/* Table Content with Fixed Header & Alternating Zebra Striping */}
      <div className="flex-1 overflow-auto bg-white">
        {steps.length > 0 ? (
          <table className="w-full text-left font-mono border-collapse text-[11px]">
            <thead className="bg-[#E2E8F0] sticky top-0 z-10 border-b border-[#CBD5E1] text-[#1E293B] font-bold select-none whitespace-nowrap">
              {viewMode === 'defense' ? (
                <tr>
                  <th className="py-1.5 px-2 text-center w-10 border-r border-[#CBD5E1]">F#</th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1] bg-[#EFF6FF] text-[#1D4ED8]">
                    {timeHeader}
                  </th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">x (m)</th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">y (m)</th>
                  {hasZ && <th className="py-1.5 px-2 border-r border-[#CBD5E1]">z (m)</th>}
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">Slant R (m)</th>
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
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">x (m)</th>
                  <th className="py-1.5 px-2 border-r border-[#CBD5E1]">y (m)</th>
                  {hasZ && <th className="py-1.5 px-2 border-r border-[#CBD5E1]">z (m)</th>}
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
                const isActive =
                  selectedStepKey && steps.some((st, stIdx) => getStepUniqueKey(st, stIdx) === selectedStepKey && ((st.sourceCam1Frame ?? st.frame) === currentFrame || st.frame === currentFrame))
                    ? rowStepKey === selectedStepKey
                    : matchesCurrentFrame;
                const isRejected = Boolean(s.rejected);
                const isOccluded = s.valid === false;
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
                const xDisp = isInvalidStep ? null : applyCellRule(s.x, 'x');
                const yDisp = isInvalidStep ? null : applyCellRule(s.y, 'y');
                const zDisp =
                  isInvalidStep ||
                  (isMonocularOnly && (s.z === undefined || s.z === null)) ||
                  s.z === undefined ||
                  s.z === null ||
                  !Number.isFinite(s.z)
                    ? null
                    : applyCellRule(s.z, 'z');
                const slantR = isInvalidStep
                  ? null
                  : s.slantRange !== null && s.slantRange !== undefined && Number.isFinite(s.slantRange)
                  ? s.slantRange
                  : Math.hypot(s.x, s.y, zDisp !== null ? (s.z ?? 0) : 0);
                const azimDisp = isInvalidStep ? null : applyCellRule(s.yaw ?? s.azimuthDeg, 'yaw');
                const elevDisp = isInvalidStep ? null : applyCellRule(s.pitch ?? s.elevationDeg, 'pitch');
                const vxDisp = isInvalidStep ? null : applyCellRule(s.vx, 'vx');
                const vyDisp = isInvalidStep ? null : applyCellRule(s.vy, 'vy');
                const vzDisp = isInvalidStep || isMonocularOnly ? null : applyCellRule(s.vz, 'vz');
                const axDisp = isInvalidStep ? null : applyCellRule(s.ax, 'ax');
                const ayDisp = isInvalidStep ? null : applyCellRule(s.ay, 'ay');
                const vDisp = !isInvalidStep && s.v !== null && s.v !== undefined && Number.isFinite(s.v) ? s.v : null;
                const machDisp =
                  !isInvalidStep && s.machNumber !== null && s.machNumber !== undefined && Number.isFinite(s.machNumber)
                    ? s.machNumber
                    : null;
                const gDisp =
                  !isInvalidStep && s.gForce !== null && s.gForce !== undefined && Number.isFinite(s.gForce)
                    ? s.gForce
                    : null;
                const aDisp = !isInvalidStep && s.a !== null && s.a !== undefined && Number.isFinite(s.a) ? s.a : null;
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
                      {Number.isFinite(s.eventTimeSec ?? s.time) ? formatStepTime(s.eventTimeSec ?? s.time) : '—'}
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
};
