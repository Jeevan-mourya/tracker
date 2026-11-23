import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import {
  CameraMetricCalibration,
  CameraObservationStep,
  ClipSettings,
  GraphConfig,
  GraphDisplayMode,
  PointStep,
  Track,
  TriangulationConfig,
} from '../src/types';
import {
  createIndependentDefaultClip,
  resolveEffectiveClipCam2,
} from '../src/utils/stereoSync';
import {
  cameraMetricToPixel,
  fuseStereoCameraStreams,
} from '../src/utils/stereoTemporalFusion';
import { computeKinematics3D } from '../src/utils/triangulation';
import {
  DEFAULT_GRAPH_CONFIG,
  deriveSixChannelSeries,
} from '../src/utils/sixChannelGraphing';
import {
  loadZipOrTrzBundle,
  serializeAndValidateTrk,
  serializeProject,
  validateAndParseProject,
} from '../src/utils/projectPersistence';
import { buildCertifiedDefenseTelemetryCSV } from '../src/components/TableView';

describe('Gate 3 — End-to-End Defense Workflow Acceptance Test', () => {
  const G = 9.81;

  const cam1Metric: CameraMetricCalibration = {
    pxPerMeter: 600, // Close camera
    originPx: { x: 640, y: 120 },
    axisAngleDeg: 0,
    unit: 'm',
    isCalibrated: true,
  };

  const cam2Metric: CameraMetricCalibration = {
    pxPerMeter: 150, // Far camera (4x lower resolution)
    originPx: { x: 320, y: 120 },
    axisAngleDeg: 0,
    unit: 'm',
    isCalibrated: true,
  };

  const baseTriangulation: TriangulationConfig = {
    enabled: true,
    method: 'orthogonal-front-side',
    calibrationMode: 'metric_orthogonal',
    baselineMeters: 2.5,
    angleBetweenCamerasDeg: 90,
    camera1View: 'front',
    camera2View: 'side',
    pixelsPerMeterCam1: 600,
    pixelsPerMeterCam2: 150,
    originCam1: { x: 640, y: 120 },
    originCam2: { x: 320, y: 120 },
    fpsCam1: 30,
    fpsCam2: 60,
    cam1Metric,
    cam2Metric,
    sharedAxisFusionMode: 'precision-weighted',
  };

  it('executes full dual-camera isolation -> monocular-to-3D boundary -> 4+1 cadence parabolic fusion -> 5 graph modes -> rejected/occluded .trk & .zip round-trip', async () => {
    // -------------------------------------------------------------------------
    // STAGE 1: Independent Cam 1 (100f @ 30fps) & Cam 2 (250f @ 60fps) + Trim Isolation
    // -------------------------------------------------------------------------
    const initCam1 = createIndependentDefaultClip(30, 100);
    const initCam2 = createIndependentDefaultClip(60, 250);

    expect(initCam1.totalFrames).toBe(100);
    expect(initCam1.fps).toBe(30);
    expect(initCam2.totalFrames).toBe(250);
    expect(initCam2.fps).toBe(60);

    const cam1Clip: ClipSettings = {
      ...initCam1,
      startFrame: 5,
      endFrame: 19,
      stepSize: 1,
      userTrimmed: true,
    };

    const cam2Clip: ClipSettings = {
      ...initCam2,
      startFrame: 71,
      endFrame: 88,
      stepSize: 1,
      userTrimmed: true,
    };

    // Assert Cam 2 stays 100% untouched even if Cam 1 is re-trimmed or hydrated
    const mutatedCam1: ClipSettings = { ...cam1Clip, startFrame: 2, endFrame: 42, fps: 120, totalFrames: 500 };
    const resolvedCam2AfterCam1Edit = resolveEffectiveClipCam2(
      { ...baseTriangulation, clipCam2: cam2Clip },
      mutatedCam1,
      { totalFrames: 250, fps: 60 }
    );
    expect(resolvedCam2AfterCam1Edit.startFrame).toBe(71);
    expect(resolvedCam2AfterCam1Edit.endFrame).toBe(88);
    expect(resolvedCam2AfterCam1Edit.totalFrames).toBe(250);
    expect(resolvedCam2AfterCam1Edit.fps).toBe(60);

    // -------------------------------------------------------------------------
    // STAGE 2: 15 Cam 1 points (5..19) + 1 Cam 2 point (71) -> zero erasure & zero Z-derivative spike
    // -------------------------------------------------------------------------
    const trueX = (t: number) => 0.8 * t;
    const trueY = (t: number) => -0.5 * G * t * t;
    const trueZ = (t: number) => 1.5 + 0.4 * t; // Non-zero Z offset (1.5 m) to expose any bogus 0 -> 1.5 m Z-spike!

    const stepsCam1: CameraObservationStep[] = [];
    for (let f = 5; f <= 19; f++) {
      const tau = (f - cam1Clip.startFrame) / cam1Clip.fps;
      const px = cameraMetricToPixel(trueX(tau), trueY(tau), cam1Metric);
      stepsCam1.push({
        frame: f,
        px: px.px,
        py: px.py,
        timestampSec: tau,
        metricX: trueX(tau),
        metricY: trueY(tau),
      });
    }

    const firstCam2Px = cameraMetricToPixel(trueZ(0), trueY(0), cam2Metric);
    const singleCam2Step: CameraObservationStep[] = [
      {
        frame: 71,
        px: firstCam2Px.px,
        py: firstCam2Px.py,
        timestampSec: 0,
        metricX: trueZ(0),
        metricY: trueY(0),
      },
    ];

    const partialFusion = fuseStereoCameraStreams({
      stepsCam1,
      stepsCam2: singleCam2Step,
      cam1Clip,
      cam2Clip,
      cam1Metric,
      cam2Metric,
      triangulation: { ...baseTriangulation, clipCam2: cam2Clip },
    });

    // All 15 Cam 1 observations must be preserved (zero erasure on 1st Cam 2 click!)
    expect(partialFusion.steps.length).toBe(15);
    const overlapCount = partialFusion.steps.filter((s) => !s.isMonocularOnly).length;
    const monoCount = partialFusion.steps.filter((s) => s.isMonocularOnly).length;
    expect(overlapCount).toBe(1);
    expect(monoCount).toBe(14);

    // Verify computeKinematics3D & deriveSixChannelSeries produce ZERO bogus Z-velocity/acceleration spikes
    // across the 3D (z=1.5m) -> monocular (z=undefined) boundary!
    const partialKin = computeKinematics3D(partialFusion.steps, 1.0);
    for (const s of partialKin) {
      expect(s.vz).toBeNull();
      expect(s.az).toBeNull();
      if (s.v !== null && s.v !== undefined) {
        // Without a bogus (0 - 1.5) / (1/30) = -45 m/s spike, true 2D speed stays < 6 m/s
        expect(s.v).toBeLessThan(8.0);
      }
    }

    const partialSgSeries = deriveSixChannelSeries(partialKin, {
      ...DEFAULT_GRAPH_CONFIG,
      varX: 't',
      varY: 'vz',
      filterConfig: { type: 'savgol', windowSize: 5, polyOrder: 2, cutoffHz: 45 },
    });
    for (const pt of partialSgSeries.points) {
      expect(pt.ySigned).toBeNull();
    }

    // -------------------------------------------------------------------------
    // STAGE 3: Record remaining Cam 2 points (72..88) with 4-even + 1-jump cadence on parabolic drop
    // -------------------------------------------------------------------------
    // 18 Cam 2 frames (71..88): build a physical 4-even + 1-jump (dropped frame every 5th interval)
    // sequence over [0, T_span] WITHOUT container PTS so local step-ratio cadence recovery runs!
    const numCam2 = 18; // frames 71..88
    const multiplicities: number[] = [];
    for (let k = 0; k < numCam2 - 1; k++) {
      // Every 5th interval (k = 4, 9, 14) is a 2x jump (1 dropped frame)
      multiplicities.push((k + 1) % 5 === 0 ? 2 : 1);
    }
    const cumSteps: number[] = [0];
    for (const m of multiplicities) {
      cumSteps.push(cumSteps[cumSteps.length - 1] + m);
    }
    const totalNominalSpanSec = (cam2Clip.endFrame - cam2Clip.startFrame) / cam2Clip.fps; // 17/60 s
    const totalMult = cumSteps[cumSteps.length - 1];

    const stepsCam2: CameraObservationStep[] = [];
    for (let i = 0; i < numCam2; i++) {
      const f = 71 + i;
      const trueTau = (cumSteps[i] / totalMult) * totalNominalSpanSec;
      const px = cameraMetricToPixel(trueZ(trueTau), trueY(trueTau), cam2Metric);
      stepsCam2.push({
        frame: f,
        px: px.px,
        py: px.py,
        // Intentionally omit container PTS (timestampSec) to exercise local cadence recovery
        metricX: trueZ(trueTau),
        metricY: trueY(trueTau),
      });
    }

    // -------------------------------------------------------------------------
    // STAGE 4: Fuse streams -> verify all 5 graph modes & < 1.0 mm shared-axis RMS
    // -------------------------------------------------------------------------
    const fullFusion = fuseStereoCameraStreams({
      stepsCam1,
      stepsCam2,
      cam1Clip,
      cam2Clip,
      cam1Metric,
      cam2Metric,
      triangulation: { ...baseTriangulation, clipCam2: cam2Clip },
      syncConfig: {
        anchorFrameCam1: cam1Clip.startFrame,
        anchorFrameCam2: cam2Clip.startFrame,
        playbackMaster: 'both',
        syncMode: 'exact-fps',
        useLocalCadenceRecovery: true,
      },
    });

    expect(fullFusion.cadenceCam2.irregularCadenceDetected).toBe(true);
    expect(fullFusion.cadenceCam2.timestampSource).toBe('local-cadence-recovery');
    expect(fullFusion.metricParity.sharedAxisRmsMm).not.toBeNull();
    expect(fullFusion.metricParity.sharedAxisRmsMm!).toBeLessThan(1.0);
    expect(fullFusion.steps.length).toBeGreaterThanOrEqual(18);

    // Strictly monotonic eventTimeSec starting at 0.000 s
    expect(fullFusion.steps[0].eventTimeSec).toBeCloseTo(0, 6);
    for (let i = 1; i < fullFusion.steps.length; i++) {
      expect(fullFusion.steps[i].eventTimeSec!).toBeGreaterThan(
        fullFusion.steps[i - 1].eventTimeSec!
      );
      // Verify zero Frame 19 -> 71 time jump (total span < 0.6 s)
      expect(fullFusion.steps[i].eventTimeSec! - fullFusion.steps[i - 1].eventTimeSec!).toBeLessThan(0.05);
    }

    // Verify all 5 graph display modes produce strictly monotonic time, zero bogus null gaps,
    // and start at 0.000 s
    const graphModes: GraphDisplayMode[] = [
      'dual-sync',
      'overlay',
      'single',
      'multi-stack',
      'telemetry-6dof',
    ];

    for (const displayMode of graphModes) {
      const cfg: GraphConfig = {
        ...DEFAULT_GRAPH_CONFIG,
        displayMode,
        varX: 't',
        varY: 'y',
        useRelativeTime: true,
        relativeToOrigin: false,
      };
      const series = deriveSixChannelSeries(fullFusion.steps, cfg, true, {
        analysisMode: '3d_stereo',
        fps: 60,
      });

      expect(series.points.length).toBe(fullFusion.steps.length);
      expect(series.points[0].plotTime).toBeCloseTo(0, 6);
      for (let i = 0; i < series.points.length; i++) {
        expect(series.points[i].observationStatus).not.toBe('missing');
        expect(series.points[i].ySigned).not.toBeNull();
        if (i > 0) {
          expect(series.points[i].plotTime!).toBeGreaterThan(series.points[i - 1].plotTime!);
        }
      }
    }

    // -------------------------------------------------------------------------
    // STAGE 5: Rejected (NaN) & Occluded (valid: false) Steps + .trk & .zip Cold-Reload Round-Trip
    // -------------------------------------------------------------------------
    const lastTau = fullFusion.steps[fullFusion.steps.length - 1].eventTimeSec!;
    const rejectedStep: PointStep = {
      stepKey: 'stereo-rejected-test',
      frame: 20,
      time: lastTau + 0.02,
      eventTimeSec: lastTau + 0.02,
      px: 640,
      py: 200,
      x: Number.NaN,
      y: Number.NaN,
      z: Number.NaN,
      rejected: true,
      sourceCam1Frame: 20,
      sourceCam2Frame: 89,
    };

    const occludedStep: PointStep = {
      stepKey: 'stereo-occluded-test',
      frame: 21,
      time: lastTau + 0.04,
      eventTimeSec: lastTau + 0.04,
      px: 640,
      py: 210,
      x: Number.NaN,
      y: Number.NaN,
      z: Number.NaN,
      valid: false,
      sourceCam1Frame: 21,
      sourceCam2Frame: 90,
    };

    const stepsWithEdgeCases: PointStep[] = [
      ...fullFusion.steps,
      rejectedStep,
      occludedStep,
    ];

    // Verify Plot series emits clean null gaps (for Recharts connectNulls={false}) & zero NaN values
    const edgeSeries = deriveSixChannelSeries(stepsWithEdgeCases, {
      ...DEFAULT_GRAPH_CONFIG,
      varX: 't',
      varY: 'y',
    });
    const rejPt = edgeSeries.points.find((p) => p.stepKey === 'stereo-rejected-test');
    const occPt = edgeSeries.points.find((p) => p.stepKey === 'stereo-occluded-test');
    expect(rejPt?.observationStatus).toBe('rejected');
    expect(rejPt?.ySigned).toBeNull();
    expect(occPt?.observationStatus).toBe('missing');
    expect(occPt?.ySigned).toBeNull();

    const testTrack: Track = {
      id: 'track-defense-1',
      name: 'Store CG',
      color: '#2563eb',
      mass: 12.5,
      footprint: 'diamond',
      steps: stepsWithEdgeCases,
      stepsCam1,
      stepsCam2,
      visible: true,
      showVectors: true,
      showTrails: true,
      showLabels: true,
    };

    // Verify Defense CSV export produces zero 'NaN' strings and does not throw
    const csvOutput = buildCertifiedDefenseTelemetryCSV(
      testTrack,
      cam1Clip,
      '3D',
      DEFAULT_GRAPH_CONFIG,
      'defense'
    );
    expect(csvOutput).not.toContain('NaN');
    expect(csvOutput.length).toBeGreaterThan(200);

    const monocular6DoFConfig = {
      intrinsics: {
        fx: 1450,
        fy: 1450,
        cx: 640,
        cy: 360,
        width: 1280,
        height: 720,
        distortion: { k1: -0.02, k2: 0.004, p1: 0, p2: 0, k3: 0 },
      },
      referenceMarkers: [
        { id: 'M1', name: 'Nose', group: 'M' as const, x: 0, y: 0, z: 0 },
      ],
    };

    const customGraphConfig: GraphConfig = {
      ...DEFAULT_GRAPH_CONFIG,
      displayMode: 'multi-stack',
      varY: 'y',
      varX: 't',
      coordConvention: 'NED_Z_DOWN',
      filterConfig: { type: 'savgol', windowSize: 7, polyOrder: 2, cutoffHz: 45 },
    };

    const projectData = serializeProject({
      analysisMode: '3D',
      experimentTitle: 'E2E_Drop_Test_Store_Sep',
      videoNameCam1: 'cam1_close_30fps.mp4',
      videoNameCam2: 'cam2_far_60fps.mp4',
      currentFrame: 12,
      currentFrameCam2: 79,
      clip: cam1Clip,
      clipCam2: cam2Clip,
      axes: {
        origin: { x: 640, y: 120 },
        angle: 0,
        visible: true,
        locked: false,
        gridVisible: true,
      },
      calibration: {
        point1: { x: 0, y: 0 },
        point2: { x: 600, y: 0 },
        worldLength: 1,
        unit: 'm',
        scale: 600,
        pixelsPerMeter: 600,
        visible: true,
      },
      calibrationCam2: {
        point1: { x: 0, y: 0 },
        point2: { x: 150, y: 0 },
        worldLength: 1,
        unit: 'm',
        scale: 150,
        pixelsPerMeter: 150,
        visible: true,
      },
      triangulation: { ...baseTriangulation, clipCam2: cam2Clip },
      tracks: [testTrack],
      activeTrackId: testTrack.id,
      graphConfig: customGraphConfig,
      monocular6DoFConfig,
    });

    // 5A: Serialize & cold-reload .TRK JSON (missing video files)
    const trkResult = serializeAndValidateTrk(projectData);
    expect(trkResult.valid).toBe(true);
    if (!trkResult.valid) throw new Error(trkResult.error);

    // Ensure raw JSON serialized NaN cleanly to null (RFC-8259 compliant)
    const parsedRawJson = JSON.parse(trkResult.trkString);
    const rawRej = parsedRawJson.tracks[0].steps.find((s: any) => s.stepKey === 'stereo-rejected-test');
    const rawOcc = parsedRawJson.tracks[0].steps.find((s: any) => s.stepKey === 'stereo-occluded-test');
    expect(rawRej.x).toBeNull();
    expect(rawOcc.x).toBeNull();

    const trkRestored = validateAndParseProject(trkResult.trkString);
    expect(trkRestored.valid).toBe(true);
    expect(trkRestored.data).toBeDefined();

    // 5B: Serialize & cold-reload .ZIP archive with compression: 'STORE' for video entries (simulate missing video via project-only zip AND verify STORE option on video entry)
    const zip = new JSZip();
    zip.file('project.trk', trkResult.trkString, { compression: 'DEFLATE' });
    // Add a tiny dummy video entry using compression: 'STORE' (zero-compression streaming policy)
    zip.file('cam1_close_30fps.mp4', new Uint8Array([0x00, 0x00, 0x00, 0x18]), { compression: 'STORE' });
    const zipBytes = await zip.generateAsync({ type: 'uint8array' });
    // Also build a cold-reload ZIP with NO video files to prove missing-video tolerance
    const coldZip = new JSZip();
    coldZip.file('project.trk', trkResult.trkString, { compression: 'DEFLATE' });
    const coldZipBytes = await coldZip.generateAsync({ type: 'uint8array' });

    const makeNodeFile = (bytes: Uint8Array, name: string): File =>
      new File([bytes], name, { type: 'application/zip' });

    // Verify STORE entry unpacks cleanly
    const zipWithVideoRestored = await loadZipOrTrzBundle(makeNodeFile(zipBytes, 'e2e_bundle.zip'));
    expect(zipWithVideoRestored.valid).toBe(true);
    expect(zipWithVideoRestored.videoFileCam1?.name).toBe('cam1_close_30fps.mp4');

    // Verify cold reload with missing video files restores 100% state with zero exceptions
    const coldZipRestored = await loadZipOrTrzBundle(makeNodeFile(coldZipBytes, 'e2e_cold.zip'));
    expect(coldZipRestored.valid).toBe(true);
    expect(coldZipRestored.videoFileCam1).toBeUndefined();
    expect(coldZipRestored.videoFileCam2).toBeUndefined();

    for (const restored of [trkRestored.data!, coldZipRestored.data!]) {
      expect(restored.tracks.length).toBe(1);
      expect(restored.tracks[0].stepsCam1?.length).toBe(15);
      expect(restored.tracks[0].stepsCam2?.length).toBe(18);
      expect(restored.cam1Clip?.startFrame).toBe(5);
      expect(restored.cam1Clip?.endFrame).toBe(19);
      expect(restored.cam1Clip?.fps).toBe(30);
      expect(restored.cam2Clip?.startFrame).toBe(71);
      expect(restored.cam2Clip?.endFrame).toBe(88);
      expect(restored.cam2Clip?.fps).toBe(60);
      expect(restored.currentFrameCam2).toBe(79);
      expect(restored.cam1Metric?.pxPerMeter).toBe(600);
      expect(restored.cam2Metric?.pxPerMeter).toBe(150);
      expect(restored.monocular6DoFConfig?.intrinsics?.fx).toBe(1450);
      expect(restored.graphConfig?.displayMode).toBe('multi-stack');
      expect(restored.graphConfig?.coordConvention).toBe('NED_Z_DOWN');

      // Crucial: rejected & valid: false steps must NOT be overwritten to x=0, y=0 on load!
      const restoredRej = restored.tracks[0].steps.find((s) => s.stepKey === 'stereo-rejected-test');
      const restoredOcc = restored.tracks[0].steps.find((s) => s.stepKey === 'stereo-occluded-test');
      expect(restoredRej?.rejected).toBe(true);
      expect(Number.isNaN(restoredRej?.x)).toBe(true);
      expect(restoredOcc?.valid).toBe(false);
      expect(Number.isNaN(restoredOcc?.x)).toBe(true);
    }
  });
});
