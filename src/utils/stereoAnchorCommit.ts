/**
 * @module stereoAnchorCommit
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard NABL-141 Issue 04; Deterministic Stereo Synchronization Commit Pipeline
 * @req REQ-SYNC-001
 * @determinism 100% Deterministic (Single Canonical Sync Commit; Raw Observation Stream Preservation)
 * @units Time: s | Frame Index | Length: m
 */
import type {
  AnalysisMode,
  AuditActionCategory,
  CameraMetricCalibration,
  ClipSettings,
  PointStep,
  Track,
  TriangulationConfig,
} from '../types';
import type { MetrologyStandardsProfile } from '../config/metrologyStandardsProfile';
import { computeKinematics } from './physics';
import {
  createIndependentDefaultClip,
  frameToPhysicalTestTime,
  mapCam1ToCam2,
  normalizeStereoSyncConfig,
  resolveEffectiveClipCam2,
} from './stereoSync';
import {
  buildCameraMetricFromLegacy,
  fuseStereoCameraStreams,
} from './stereoTemporalFusion';
import {
  computeKinematics3D,
  resolveCalibratedDLTMatrices,
  triangulateDLT,
  triangulateDLTRobust,
} from './triangulation';

export interface StereoSyncCommitInput {
  prevTracks: Track[];
  prevClip: ClipSettings;
  prevTriangulation: TriangulationConfig;
  analysisMode: AnalysisMode;
  activeTrackId: string;
  nextTriangulation?: Partial<TriangulationConfig>;
  nextCam1Clip?: Partial<ClipSettings>;
  nextCam2Clip?: Partial<ClipSettings>;
  reasonLabel?: string;
  metrologyProfile?: MetrologyStandardsProfile;
  thermalScaleFactor?: number;
}

export interface StereoSyncCommitResult {
  nextClip: ClipSettings;
  cam1Touched: boolean;
  timeUnitChanged: boolean;
  mergedTriangulation: TriangulationConfig;
  nextTracks: Track[];
  activeFusedCount: number;
  anchorChanged: boolean;
  prevAnchorCam1: number;
  prevAnchorCam2: number;
  nextAnchorCam1: number;
  nextAnchorCam2: number;
  auditCategory: AuditActionCategory;
  auditSummary: string;
  auditDetails: Record<string, unknown>;
  calibrationWarning?: string;
}

/**
 * Resolves independent per-camera metric calibrations for Cam 1 & Cam 2,
 * applying non-mutating active thermal scale correction purely at evaluation time.
 */
export function resolveCameraMetricsWithThermalScale(
  triCfg: TriangulationConfig,
  thermalScaleFactor = 1.0
): {
  cam1Metric: CameraMetricCalibration;
  cam2Metric: CameraMetricCalibration;
} {
  const baseCam1: CameraMetricCalibration = triCfg.cam1Metric
    ? {
        ...triCfg.cam1Metric,
        originPx: triCfg.originCam1 || triCfg.cam1Metric.originPx,
        pxPerMeter: triCfg.pixelsPerMeterCam1 || triCfg.cam1Metric.pxPerMeter || 240,
      }
    : buildCameraMetricFromLegacy(
        triCfg.calibrationCam1,
        triCfg.originCam1,
        triCfg.pixelsPerMeterCam1 || 240,
        0
      );

  const baseCam2: CameraMetricCalibration = triCfg.cam2Metric
    ? {
        ...triCfg.cam2Metric,
        originPx: triCfg.originCam2 || triCfg.cam2Metric.originPx,
        pxPerMeter: triCfg.pixelsPerMeterCam2 || triCfg.cam2Metric.pxPerMeter || 240,
      }
    : buildCameraMetricFromLegacy(
        triCfg.calibrationCam2,
        triCfg.originCam2,
        triCfg.pixelsPerMeterCam2 || 240,
        0
      );

  const invThermal =
    Number.isFinite(thermalScaleFactor) && thermalScaleFactor > 0
      ? 1 / thermalScaleFactor
      : 1;

  return {
    cam1Metric: {
      ...baseCam1,
      pxPerMeter: baseCam1.pxPerMeter * invThermal,
    },
    cam2Metric: {
      ...baseCam2,
      pxPerMeter: baseCam2.pxPerMeter * invThermal,
    },
  };
}

/**
 * Pure, synchronous, stale-free stereo track refusion over an existing Track[] array
 * using resolved `nextClip` and `mergedTriangulation`.
 *
 * Guarantees:
 * - Never mutates input `tracks`, `steps`, `stepsCam1`, or `stepsCam2`.
 * - Always returns brand-new Track objects and brand-new `steps` array references.
 * - Preserves raw `stepsCam1` & `stepsCam2` observations 100% untouched.
 */
export function refuseTracksForStereoConfig(
  prevTracks: Track[],
  nextClip: ClipSettings,
  mergedTriangulation: TriangulationConfig,
  analysisMode: AnalysisMode,
  activeTrackId: string,
  options?: {
    metrologyProfile?: MetrologyStandardsProfile;
    thermalScaleFactor?: number;
  }
): {
  nextTracks: Track[];
  activeFusedCount: number;
  activeParity: TriangulationConfig['metricParity'];
  activeCad1: TriangulationConfig['cadenceCam1'];
  activeCad2: TriangulationConfig['cadenceCam2'];
  dltValid: boolean;
  calibrationWarning?: string;
} {
  const metrologyProfile = options?.metrologyProfile;
  const thermalScaleFactor = options?.thermalScaleFactor ?? 1.0;

  const nextFps1 = Math.max(0.001, nextClip.fps || mergedTriangulation.fpsCam1 || 30);
  const effectiveCam2Clip = resolveEffectiveClipCam2(mergedTriangulation, nextClip);
  const nextFps2 = Math.max(
    0.001,
    effectiveCam2Clip.fps || mergedTriangulation.fpsCam2 || 30
  );
  const nextSync = normalizeStereoSyncConfig(
    mergedTriangulation.syncConfig,
    nextFps1,
    nextFps2
  );

  let activeParity = mergedTriangulation.metricParity;
  let activeCad1 = mergedTriangulation.cadenceCam1;
  let activeCad2 = mergedTriangulation.cadenceCam2;

  if (analysisMode !== '3D') {
    const nextTracks = prevTracks.map((trk) => {
      const recomputedSteps = trk.steps.map((step) => ({
        ...step,
        time: (step.frame - nextClip.startFrame) / nextFps1 + (nextClip.startTime || 0),
      }));
      return {
        ...trk,
        steps: computeKinematics(recomputedSteps, trk.mass),
      };
    });
    const activeTrk =
      nextTracks.find((t) => t.id === activeTrackId) || nextTracks[0];
    return {
      nextTracks,
      activeFusedCount: activeTrk?.steps.length ?? 0,
      activeParity,
      activeCad1,
      activeCad2,
      dltValid: mergedTriangulation.calibrated,
      calibrationWarning: undefined,
    };
  }

  const dltResolved = resolveCalibratedDLTMatrices(mergedTriangulation);
  let calibrationWarning: string | undefined = dltResolved.valid
    ? undefined
    : dltResolved.error;
  const { cam1Metric, cam2Metric } = resolveCameraMetricsWithThermalScale(
    mergedTriangulation,
    thermalScaleFactor
  );

  const nextTracks = prevTracks.map((trk) => {
    const hasSplitStreams =
      (trk.stepsCam1 && trk.stepsCam1.length > 0) ||
      (trk.stepsCam2 && trk.stepsCam2.length > 0);

    if (hasSplitStreams) {
      const fused = fuseStereoCameraStreams({
        stepsCam1: trk.stepsCam1 || [],
        stepsCam2: trk.stepsCam2 || [],
        cam1Clip: nextClip,
        cam2Clip: effectiveCam2Clip,
        cam1Metric,
        cam2Metric,
        triangulation: mergedTriangulation,
        syncConfig: nextSync,
        massKg: trk.mass,
        profile: metrologyProfile,
      });

      if (trk.id === activeTrackId) {
        activeParity = fused.metricParity;
        activeCad1 = fused.cadenceCam1;
        activeCad2 = fused.cadenceCam2;
        if (fused.calibrationWarning) {
          calibrationWarning = fused.calibrationWarning;
        }
      }

      return {
        ...trk,
        steps: [...fused.steps],
      };
    }

    // Legacy 3D tracks (no separated stepsCam1/stepsCam2): recompute signed eventTimeSec + DLT + 3D kinematics
    const recomputedSteps: PointStep[] = trk.steps.map((step) => {
      const eventTau = frameToPhysicalTestTime(
        step.frame,
        nextSync.anchorFrameCam1,
        nextFps1
      );
      const t1 = eventTau + (nextClip.startTime || 0);
      const f2 =
        step.cam2Frame ??
        mapCam1ToCam2(
          step.frame,
          nextSync.anchorFrameCam1,
          nextSync.anchorFrameCam2,
          nextFps1,
          nextFps2,
          effectiveCam2Clip.totalFrames,
          effectiveCam2Clip.startFrame,
          effectiveCam2Clip.endFrame
        ).frameCam2;
      const t2 =
        frameToPhysicalTestTime(f2, nextSync.anchorFrameCam2, nextFps2) +
        (effectiveCam2Clip.startTime || 0);

      const c1Px = step.cam1?.px ?? step.cam1Px;
      const c1Py = step.cam1?.py ?? step.cam1Py;
      const c2Px = step.cam2?.px ?? step.cam2Px;
      const c2Py = step.cam2?.py ?? step.cam2Py;

      if (
        c1Px !== undefined &&
        c1Py !== undefined &&
        c2Px !== undefined &&
        c2Py !== undefined
      ) {
        if (!dltResolved.valid || !dltResolved.dltCam1 || !dltResolved.dltCam2) {
          return {
            ...step,
            time: eventTau,
            eventTimeSec: eventTau,
            cam1Time: t1,
            cam2Time: t2,
            cam2Frame: f2,
            sourceCam1Frame: step.sourceCam1Frame ?? step.frame,
            sourceCam2Frame: step.sourceCam2Frame ?? f2,
            x: Number.NaN,
            y: Number.NaN,
            z: Number.NaN,
            rejected: true,
            rejectionCode: 'UNCALIBRATED_DLT' as const,
            rejectionReason: dltResolved.error || 'Uncalibrated DLT matrices',
            residual: undefined,
            triangulationResidual: undefined,
            reconstructionError3D: null,
          };
        }

        const tri = triangulateDLT(
          c1Px,
          c1Py,
          dltResolved.dltCam1,
          c2Px,
          c2Py,
          dltResolved.dltCam2,
          { profile: metrologyProfile }
        );
        if (tri) {
          const err3D =
            step.referenceX != null &&
            step.referenceY != null &&
            step.referenceZ != null
              ? Math.hypot(
                  tri.x - step.referenceX,
                  tri.y - step.referenceY,
                  tri.z - step.referenceZ
                )
              : null;
          return {
            ...step,
            time: eventTau,
            eventTimeSec: eventTau,
            cam1Time: t1,
            cam2Time: t2,
            cam2Frame: f2,
            sourceCam1Frame: step.sourceCam1Frame ?? step.frame,
            sourceCam2Frame: step.sourceCam2Frame ?? f2,
            x: tri.x,
            y: tri.y,
            z: tri.z,
            rejected: false,
            rejectionCode: undefined,
            rejectionReason: undefined,
            residual: tri.residual,
            triangulationResidual: tri.residual,
            reconstructionError3D: err3D,
          };
        }

        const diag = triangulateDLTRobust(
          c1Px,
          c1Py,
          dltResolved.dltCam1,
          c2Px,
          c2Py,
          dltResolved.dltCam2,
          { profile: metrologyProfile }
        );
        return {
          ...step,
          time: eventTau,
          eventTimeSec: eventTau,
          cam1Time: t1,
          cam2Time: t2,
          cam2Frame: f2,
          sourceCam1Frame: step.sourceCam1Frame ?? step.frame,
          sourceCam2Frame: step.sourceCam2Frame ?? f2,
          x: Number.NaN,
          y: Number.NaN,
          z: Number.NaN,
          rejected: true,
          rejectionCode: diag.rejectionCode,
          rejectionReason: diag.rejectionReason,
          residual: undefined,
          triangulationResidual: undefined,
          reconstructionError3D: null,
        };
      }

      return {
        ...step,
        time: eventTau,
        eventTimeSec: eventTau,
        cam1Time: t1,
        cam2Time: t2,
        cam2Frame: f2,
      };
    });

    const validOnly = recomputedSteps.filter(
      (st) => !st.rejected && Number.isFinite(st.x) && Number.isFinite(st.y)
    );
    const kinValid = computeKinematics3D(validOnly, trk.mass);
    const kinByFrame = new Map<number, PointStep>();
    for (const kv of kinValid) kinByFrame.set(kv.frame, kv);
    const mergedSteps = recomputedSteps.map((st) =>
      st.rejected ? st : kinByFrame.get(st.frame) || st
    );

    return {
      ...trk,
      steps: mergedSteps,
    };
  });

  const activeTrk =
    nextTracks.find((t) => t.id === activeTrackId) || nextTracks[0];

  return {
    nextTracks,
    activeFusedCount: activeTrk?.steps.length ?? 0,
    activeParity,
    activeCad1,
    activeCad2,
    dltValid: dltResolved.valid,
    calibrationWarning,
  };
}

/**
 * Canonical, pure, synchronous state transition for ALL stereo sync, anchor,
 * calibration, and clip-settings updates across the entire application.
 */
export function commitStereoSyncState(
  input: StereoSyncCommitInput
): StereoSyncCommitResult {
  const {
    prevTracks,
    prevClip,
    prevTriangulation,
    analysisMode,
    activeTrackId,
    nextTriangulation,
    nextCam1Clip,
    nextCam2Clip,
    reasonLabel = 'Update Stereo Sync',
    metrologyProfile,
    thermalScaleFactor = 1.0,
  } = input;

  // 1. Resolve Cam 1 clip updates while strictly isolating Cam 1 vs Cam 2
  const cam1TrimKeys = Object.keys(nextCam1Clip || {}).filter(
    (k) => k !== 'timeUnit'
  );
  const cam1Touched = cam1TrimKeys.length > 0;
  const timeUnitChanged =
    nextCam1Clip?.timeUnit !== undefined &&
    nextCam1Clip.timeUnit !== prevClip.timeUnit;

  const nextClip: ClipSettings = cam1Touched
    ? {
        ...prevClip,
        ...nextCam1Clip,
        userTrimmed: true,
        initialized: true,
      }
    : timeUnitChanged
    ? {
        ...prevClip,
        timeUnit: nextCam1Clip!.timeUnit,
      }
    : prevClip;

  // 2. Resolve Cam 2 clip updates (NEVER clone Cam 1 clip into Cam 2 unless Cam 2 was explicitly touched)
  const existingClipCam2 = prevTriangulation.clipCam2;
  const explicitCam2Patch = nextCam2Clip ?? nextTriangulation?.clipCam2;
  const cam2Touched = Boolean(explicitCam2Patch);

  const nextFps1 = Math.max(
    0.001,
    (cam1Touched ? nextClip.fps : undefined) ??
      nextTriangulation?.syncConfig?.fpsCam1 ??
      nextTriangulation?.fpsCam1 ??
      nextClip.fps ??
      prevTriangulation.fpsCam1 ??
      30
  );

  const nextFps2 = Math.max(
    0.001,
    explicitCam2Patch?.fps ??
      nextTriangulation?.syncConfig?.fpsCam2 ??
      nextTriangulation?.fpsCam2 ??
      existingClipCam2?.fps ??
      prevTriangulation.fpsCam2 ??
      30
  );

  const nextClipCam2: ClipSettings | undefined = cam2Touched
    ? {
        ...(existingClipCam2 ??
          createIndependentDefaultClip(
            nextFps2,
            explicitCam2Patch!.totalFrames ?? 10000
          )),
        ...explicitCam2Patch!,
        fps: nextFps2,
        userTrimmed:
          explicitCam2Patch!.userTrimmed !== undefined
            ? explicitCam2Patch!.userTrimmed
            : true,
        initialized: true,
      }
    : existingClipCam2
    ? { ...existingClipCam2 }
    : undefined;

  const prevSync = normalizeStereoSyncConfig(
    prevTriangulation.syncConfig,
    prevClip.fps || prevTriangulation.fpsCam1 || 30,
    existingClipCam2?.fps || prevTriangulation.fpsCam2 || 30
  );

  const nextSync = normalizeStereoSyncConfig(
    {
      ...prevTriangulation.syncConfig,
      ...(nextTriangulation?.syncConfig || {}),
      fpsCam1: nextFps1,
      fpsCam2: nextFps2,
    },
    nextFps1,
    nextFps2
  );

  const preFusionTri: TriangulationConfig = {
    ...prevTriangulation,
    ...(nextTriangulation || {}),
    fpsCam1: nextFps1,
    fpsCam2: nextFps2,
    syncConfig: nextSync,
    ...(nextClipCam2 ? { clipCam2: nextClipCam2 } : {}),
  };

  // 3. Synchronously re-fuse every track with the resolved configuration
  const refusion = refuseTracksForStereoConfig(
    prevTracks,
    nextClip,
    preFusionTri,
    analysisMode,
    activeTrackId,
    { metrologyProfile, thermalScaleFactor }
  );

  const mergedTriangulation: TriangulationConfig = {
    ...preFusionTri,
    calibrated:
      preFusionTri.method === 'convergent-stereo' ||
      preFusionTri.calibrationMode === 'empirical_measured'
        ? refusion.dltValid
        : preFusionTri.calibrated,
    metricParity: refusion.activeParity,
    cadenceCam1: refusion.activeCad1,
    cadenceCam2: refusion.activeCad2,
  };

  const anchorChanged =
    nextSync.anchorFrameCam1 !== prevSync.anchorFrameCam1 ||
    nextSync.anchorFrameCam2 !== prevSync.anchorFrameCam2;

  const isCalibrationEdit = Boolean(
    nextTriangulation &&
      (nextTriangulation.dltCam1 !== undefined ||
        nextTriangulation.dltCam2 !== undefined ||
        nextTriangulation.baselineMeters !== undefined ||
        nextTriangulation.method !== undefined ||
        nextTriangulation.pixelsPerMeterCam1 !== undefined ||
        nextTriangulation.pixelsPerMeterCam2 !== undefined ||
        nextTriangulation.originCam1 !== undefined ||
        nextTriangulation.originCam2 !== undefined ||
        nextTriangulation.calibrationCam1 !== undefined ||
        nextTriangulation.calibrationCam2 !== undefined)
  );

  const auditCategory: AuditActionCategory = anchorChanged
    ? 'ANCHOR_SYNC'
    : isCalibrationEdit
    ? 'CALIBRATION'
    : 'CLIP_EDIT';

  const auditSummary = anchorChanged
    ? `Stereo anchor locked: Cam1 F#${nextSync.anchorFrameCam1} <-> Cam2 F#${nextSync.anchorFrameCam2} (${reasonLabel}, re-fused ${refusion.activeFusedCount} pts)`
    : isCalibrationEdit
    ? `3D Stereo calibration updated (${mergedTriangulation.method}, baseline=${mergedTriangulation.baselineMeters.toFixed(3)} m, anchor Cam1 F#${nextSync.anchorFrameCam1} <-> Cam2 F#${nextSync.anchorFrameCam2})`
    : `Clip & stereo timing updated: Cam1 F${nextClip.startFrame}-${nextClip.endFrame} @ ${nextFps1} fps (${reasonLabel})`;

  return {
    nextClip,
    cam1Touched,
    timeUnitChanged,
    mergedTriangulation,
    nextTracks: refusion.nextTracks,
    activeFusedCount: refusion.activeFusedCount,
    anchorChanged,
    prevAnchorCam1: prevSync.anchorFrameCam1,
    prevAnchorCam2: prevSync.anchorFrameCam2,
    nextAnchorCam1: nextSync.anchorFrameCam1,
    nextAnchorCam2: nextSync.anchorFrameCam2,
    auditCategory,
    auditSummary,
    auditDetails: {
      reason: reasonLabel,
      anchorFrameCam1: nextSync.anchorFrameCam1,
      anchorFrameCam2: nextSync.anchorFrameCam2,
      prevAnchorFrameCam1: prevSync.anchorFrameCam1,
      prevAnchorFrameCam2: prevSync.anchorFrameCam2,
      syncMode: nextSync.syncMode,
      fpsCam1: nextFps1,
      fpsCam2: nextFps2,
      fusedPointCount: refusion.activeFusedCount,
    },
    calibrationWarning: refusion.calibrationWarning,
  };
}
