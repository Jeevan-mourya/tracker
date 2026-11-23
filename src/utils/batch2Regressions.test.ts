import { describe, it, expect } from 'vitest';
import {
  fuseStereoCameraStreams,
  cameraMetricToPixel,
} from './stereoTemporalFusion';
import {
  DEFAULT_GRAPH_CONFIG,
  deriveSixChannelSeries,
  unwrapAngleSequenceDeg,
  computeCumulativePathLengthMap,
  getStepUniqueKey,
} from './sixChannelGraphing';
import { resolveStereoHitTestPoint } from '../components/DualVideoPlayerView';
import {
  serializeProject,
  validateAndParseProject,
  generateKinematicsCSV,
} from './projectPersistence';
import type {
  Calibration,
  CameraMetricCalibration,
  CameraObservationStep,
  ClipSettings,
  GraphConfig,
  PointStep,
  Track,
  TriangulationConfig,
} from '../types';

function makeClip(overrides: Partial<ClipSettings>): ClipSettings {
  const fps = overrides.fps ?? 30;
  const totalFrames = overrides.totalFrames ?? 200;
  return {
    startFrame: overrides.startFrame ?? 0,
    endFrame: overrides.endFrame ?? totalFrames - 1,
    stepSize: overrides.stepSize ?? 1,
    fps,
    startTime: overrides.startTime ?? 0,
    frameDt: 1 / fps,
    dt: 1 / fps,
    totalFrames,
    playbackFps: 30,
    ...overrides,
  };
}

function makeMetric(
  pxPerMeter: number,
  originPx: { x: number; y: number },
  axisAngleRad = 0
): CameraMetricCalibration {
  return {
    originPx: { ...originPx },
    axisAngleRad,
    stickP1: { x: originPx.x, y: originPx.y },
    stickP2: { x: originPx.x + pxPerMeter, y: originPx.y },
    stickLengthM: 1.0,
    pxPerMeter,
    visible: true,
    locked: true,
    unit: 'm',
  };
}

function makeBaseTriangulation(
  cam1Metric: CameraMetricCalibration,
  cam2Metric: CameraMetricCalibration,
  cam2Clip: ClipSettings,
  overrides: Partial<TriangulationConfig> = {}
): TriangulationConfig {
  return {
    method: 'orthogonal-front-side',
    pixelsPerMeterCam1: cam1Metric.pxPerMeter,
    pixelsPerMeterCam2: cam2Metric.pxPerMeter,
    originCam1: cam1Metric.originPx,
    originCam2: cam2Metric.originPx,
    baselineMeters: 1.5,
    convergenceAngleDeg: 90,
    fpsCam1: 30,
    fpsCam2: cam2Clip.fps,
    temporalInterpolation: 'pchip',
    sharedAxisFusionMode: 'precision-weighted',
    calibrated: true,
    meanResidualMeters: 0,
    clipCam2: cam2Clip,
    cam1Metric,
    cam2Metric,
    syncConfig: {
      anchorFrameCam1: 5,
      anchorFrameCam2: 71,
      fpsCam1: 30,
      fpsCam2: cam2Clip.fps,
      toleranceSec: 0.005,
      playbackMaster: 'both',
      syncMode: 'exact-fps',
    },
    ...overrides,
  };
}

describe('Batch 2 Regressions (C5, C6, C7, C11, H5, M1, M2, M4)', () => {
  it('(a) C6: clicking 1st Cam 2 point after 15 Cam 1 marks preserves all 15 Cam 1 observations without erasure', () => {
    const cam1Clip = makeClip({ startFrame: 5, endFrame: 19, fps: 30, totalFrames: 100 });
    const cam2Clip = makeClip({ startFrame: 71, endFrame: 85, fps: 30, totalFrames: 150 });
    const cam1Metric = makeMetric(400, { x: 200, y: 500 });
    const cam2Metric = makeMetric(200, { x: 150, y: 400 });

    const stepsCam1: CameraObservationStep[] = [];
    for (let k = 0; k < 15; k++) {
      const tau = k / 30;
      const p1 = cameraMetricToPixel(1.2 * tau, 0.8 * tau, cam1Metric);
      stepsCam1.push({ frame: 5 + k, px: p1.px, py: p1.py });
    }

    // Only a single click in Cam 2 at frame 71 (tau = 0)
    const p2Start = cameraMetricToPixel(-0.5, 0.0, cam2Metric);
    const stepsCam2: CameraObservationStep[] = [{ frame: 71, px: p2Start.px, py: p2Start.py }];

    const tri = makeBaseTriangulation(cam1Metric, cam2Metric, cam2Clip);
    const result = fuseStereoCameraStreams({
      stepsCam1,
      stepsCam2,
      cam1Clip,
      cam2Clip,
      cam1Metric,
      cam2Metric,
      triangulation: tri,
      syncConfig: tri.syncConfig,
    });

    // All 15 Cam 1 observations must be preserved — zero erasure!
    expect(result.steps.length).toBe(15);

    const overlapStep = result.steps[0];
    expect(overlapStep.sourceCam1Frame).toBe(5);
    expect(overlapStep.sourceCam2Frame).toBe(71);
    expect(overlapStep.isMonocularOnly).toBe(false);
    expect(overlapStep.z).toBeCloseTo(-0.5, 3);

    const monoSteps = result.steps.slice(1);
    expect(monoSteps.length).toBe(14);
    for (let i = 0; i < monoSteps.length; i++) {
      expect(monoSteps[i].sourceCam1Frame).toBe(6 + i);
      expect(monoSteps[i].isMonocularOnly).toBe(true);
      expect(monoSteps[i].monocularCamera).toBe('cam1');
      expect(Number.isFinite(monoSteps[i].x)).toBe(true);
      expect(Number.isFinite(monoSteps[i].y)).toBe(true);
    }
  });

  it('(b) C5/C6/M2: multi-rate 240 fps vs 30 fps fusion emits unique stepKeys, sorts strictly by eventTimeSec across all 5 graph modes with zero bogus null gaps, and computes exact span-lock frame indices', () => {
    const cam1Clip = makeClip({ startFrame: 10, endFrame: 15, fps: 30, totalFrames: 100 });
    const cam2Clip = makeClip({ startFrame: 100, endFrame: 140, fps: 240, totalFrames: 300 });
    const cam1Metric = makeMetric(400, { x: 200, y: 500 });
    const cam2Metric = makeMetric(250, { x: 180, y: 420 });

    const stepsCam1: CameraObservationStep[] = [];
    for (let k = 0; k <= 5; k++) {
      const tau = k / 30;
      const p1 = cameraMetricToPixel(2.0 * tau, 1.0 * tau, cam1Metric);
      stepsCam1.push({ frame: 10 + k, px: p1.px, py: p1.py });
    }

    // 240 fps Cam 2: 8 frames per Cam 1 frame, so multiple steps round to the same sourceCam1Frame
    const stepsCam2: CameraObservationStep[] = [];
    for (let j = 0; j <= 40; j += 2) {
      const tau = j / 240;
      const p2 = cameraMetricToPixel(0.6 * tau, 1.0 * tau, cam2Metric);
      stepsCam2.push({ frame: 100 + j, px: p2.px, py: p2.py });
    }

    const tri = makeBaseTriangulation(cam1Metric, cam2Metric, cam2Clip, {
      fpsCam1: 30,
      fpsCam2: 240,
      syncConfig: {
        anchorFrameCam1: 10,
        anchorFrameCam2: 100,
        fpsCam1: 30,
        fpsCam2: 240,
        toleranceSec: 0.005,
        playbackMaster: 'both',
        syncMode: 'exact-fps',
      },
    });

    const fused = fuseStereoCameraStreams({
      stepsCam1,
      stepsCam2,
      cam1Clip,
      cam2Clip,
      cam1Metric,
      cam2Metric,
      triangulation: tri,
      syncConfig: tri.syncConfig,
    });

    expect(fused.steps.length).toBeGreaterThanOrEqual(21);

    // Every emitted stepKey must be unique even when rounded step.frame repeats across 240 fps knots
    const keySet = new Set(fused.steps.map((s) => s.stepKey));
    expect(keySet.size).toBe(fused.steps.length);
    const frameSet = new Set(fused.steps.map((s) => s.frame));
    expect(frameSet.size).toBeLessThan(fused.steps.length); // confirms rounded frame collisions occurred and were disambiguated by stepKey

    // Attach smooth rotational angles crossing ±180° and shuffle input order to prove chronological sorting by eventTimeSec
    const enrichedSteps: PointStep[] = fused.steps.map((s, idx) => ({
      ...s,
      yaw: 170 + idx * 2 > 180 ? 170 + idx * 2 - 360 : 170 + idx * 2,
      pitch: idx * 0.5,
      roll: idx * 0.25,
    }));
    const shuffledSteps = [...enrichedSteps].reverse();

    // Unwrap angles & cumulative path length must map every unique stepKey without collision
    const yawMap = unwrapAngleSequenceDeg(shuffledSteps, 'yaw');
    const pathMap = computeCumulativePathLengthMap(shuffledSteps, null);
    expect(yawMap.size).toBe(enrichedSteps.length);
    expect(pathMap.size).toBe(enrichedSteps.length);
    const firstKey = getStepUniqueKey(enrichedSteps[0]);
    const lastKey = getStepUniqueKey(enrichedSteps[enrichedSteps.length - 1]);
    expect(yawMap.get(lastKey)! - yawMap.get(firstKey)!).toBeCloseTo(
      (enrichedSteps.length - 1) * 2,
      4
    );
    expect(pathMap.get(lastKey)!).toBeGreaterThan(pathMap.get(firstKey)!);

    // Verify all 5 graph viewModes sort strictly by eventTimeSec with ZERO bogus null gap rows
    const viewModes: GraphConfig['viewMode'][] = [
      'dual-sync',
      'overlay',
      'multi-stack',
      'telemetry-6dof',
      'single',
    ];
    for (const viewMode of viewModes) {
      const cfg: GraphConfig = {
        ...DEFAULT_GRAPH_CONFIG,
        viewMode,
        varX: 't',
        varY: 'x',
        useRelativeTime: false,
      };
      const { points, panel1ErrorReport } = deriveSixChannelSeries(shuffledSteps, cfg, true);
      expect(points.length).toBe(enrichedSteps.length);
      expect(points.some((p) => p.observationStatus === 'missing')).toBe(false);

      // Strictly increasing eventTimeSec & unique stepKeys
      const derivedKeys = new Set<string>();
      for (let i = 0; i < points.length; i++) {
        derivedKeys.add(points[i].stepKey);
        if (i > 0) {
          expect(points[i].eventTimeSec!).toBeGreaterThan(points[i - 1].eventTimeSec!);
        }
      }
      expect(derivedKeys.size).toBe(enrichedSteps.length);
      expect(panel1ErrorReport.frameMetrics.length).toBe(enrichedSteps.length);
      expect(panel1ErrorReport.frameMetrics[0].stepKey).toBe(points[0].stepKey);
    }

    // Verify M2: span-lock computes exact sourceCam1Frame / sourceCam2Frame via mapEventTimeToCameraFrames
    // Cam 1: frames 0..10 @ 30 fps (span 10 frames), Cam 2: frames 50..70 @ 30 fps (span 20 frames)
    // Midpoint tau (0.5 * 10/30) must map to Cam 1 frame 5 and Cam 2 frame 60 (NOT 55!)
    const spanCam1Clip = makeClip({ startFrame: 0, endFrame: 10, fps: 30, totalFrames: 50 });
    const spanCam2Clip = makeClip({ startFrame: 50, endFrame: 70, fps: 30, totalFrames: 100 });
    const spanTri = makeBaseTriangulation(cam1Metric, cam2Metric, spanCam2Clip, {
      fpsCam1: 30,
      fpsCam2: 30,
      syncConfig: {
        anchorFrameCam1: 0,
        anchorFrameCam2: 50,
        fpsCam1: 30,
        fpsCam2: 30,
        toleranceSec: 0.005,
        playbackMaster: 'both',
        syncMode: 'span-lock',
      },
    });
    const spanStepsCam1: CameraObservationStep[] = [
      { frame: 0, ...cameraMetricToPixel(0, 0, cam1Metric) },
      { frame: 5, ...cameraMetricToPixel(1, 0.5, cam1Metric) },
      { frame: 10, ...cameraMetricToPixel(2, 1.0, cam1Metric) },
    ];
    const spanStepsCam2: CameraObservationStep[] = [
      { frame: 50, ...cameraMetricToPixel(0, 0, cam2Metric) },
      { frame: 60, ...cameraMetricToPixel(0.5, 0.5, cam2Metric) },
      { frame: 70, ...cameraMetricToPixel(1.0, 1.0, cam2Metric) },
    ];
    const spanResult = fuseStereoCameraStreams({
      stepsCam1: spanStepsCam1,
      stepsCam2: spanStepsCam2,
      cam1Clip: spanCam1Clip,
      cam2Clip: spanCam2Clip,
      cam1Metric,
      cam2Metric,
      triangulation: spanTri,
      syncConfig: spanTri.syncConfig,
    });
    expect(spanResult.steps.length).toBe(3);
    const midStep = spanResult.steps[1];
    expect(midStep.sourceCam1Frame).toBe(5);
    expect(midStep.sourceCam2Frame).toBe(60);
    expect(midStep.cam2Frame).toBe(60);
  });

  it('(c) C7: dragging Cam 2 point at Frame 71 while Cam 2 is on Frame 75 targets native Frame 71 (not Frame 75 or Cam 1 frame)', () => {
    const track: Pick<Track, 'steps' | 'stepsCam1' | 'stepsCam2'> = {
      steps: [
        {
          frame: 5,
          time: 0,
          eventTimeSec: 0,
          sourceCam1Frame: 5,
          sourceCam2Frame: 71,
          x: 0,
          y: 0,
          z: 0,
          px: 50,
          py: 60,
          cam2Px: 120,
          cam2Py: 200,
        },
        {
          frame: 9,
          time: 4 / 30,
          eventTimeSec: 4 / 30,
          sourceCam1Frame: 9,
          sourceCam2Frame: 75,
          x: 1,
          y: 0,
          z: 0.4,
          px: 190,
          py: 60,
          cam2Px: 240,
          cam2Py: 200,
        },
      ],
      stepsCam1: [
        { frame: 5, px: 50, py: 60 },
        { frame: 9, px: 190, py: 60 },
      ],
      stepsCam2: [
        { frame: 71, px: 120, py: 200 },
        { frame: 75, px: 240, py: 200 },
      ],
    };

    // User clicks near Cam 2 Frame 71's marker (120, 200) even though Cam 2 playhead is at Frame 75
    const hitCam2 = resolveStereoHitTestPoint('cam2', 122, 198, 12, track);
    expect(hitCam2).not.toBeNull();
    expect(hitCam2!.frame).toBe(71); // Must target Frame 71, NOT Frame 75 and NOT Cam 1 Frame 5!

    // User clicks near Cam 1 Frame 9's marker (190, 60)
    const hitCam1 = resolveStereoHitTestPoint('cam1', 191, 61, 12, track);
    expect(hitCam1).not.toBeNull();
    expect(hitCam1!.frame).toBe(9);
  });

  it('(d) C11/M1: empty project serialization preserves tracks:[], restores currentFrameCam2, never clones cam1Clip->cam2Clip, and exports multi-track CSV with eventTimeSec & source frames', () => {
    const cam1Clip = makeClip({ startFrame: 12, endFrame: 88, fps: 60, totalFrames: 120 });
    const calibration: Calibration = {
      active: true,
      pointA: { x: 100, y: 100 },
      pointB: { x: 500, y: 100 },
      realLength: 1.0,
      worldLength: 1.0,
      scale: 400,
      unit: 'm',
      visible: true,
      locked: false,
    };

    // Serialize an EMPTY 3D project with NO clipCam2 configured and currentFrameCam2 = 73
    const savedEmpty = serializeProject({
      analysisMode: '3D',
      experimentTitle: 'Empty Reset Project',
      tracks: [],
      clip: cam1Clip,
      calibration,
      axes: {
        origin: { x: 320, y: 240 },
        angle: 0,
        visible: true,
        locked: false,
        gridVisible: false,
      },
      triangulation: {
        method: 'orthogonal-front-side',
        pixelsPerMeterCam1: 400,
        pixelsPerMeterCam2: 350,
        originCam1: { x: 320, y: 240 },
        originCam2: { x: 300, y: 220 },
        baselineMeters: 1.5,
        convergenceAngleDeg: 90,
        fpsCam1: 60,
        fpsCam2: 30,
        temporalInterpolation: 'pchip',
        calibrated: false,
        meanResidualMeters: 0,
        // Intentionally NO clipCam2
      },
      currentFrame: 14,
      currentFrameCam2: 73,
    });

    // Serialization must NOT clone cam1Clip into cam2Clip, camera2.clip, or triangulation.clipCam2
    expect(savedEmpty.cam2Clip).toBeUndefined();
    expect(savedEmpty.camera2?.clip).toBeUndefined();
    expect(savedEmpty.triangulation?.clipCam2).toBeUndefined();
    expect(savedEmpty.currentFrame).toBe(14);
    expect(savedEmpty.currentFrameCam2).toBe(73);

    const parsed = validateAndParseProject(savedEmpty);
    expect(parsed.valid).toBe(true);
    expect(parsed.data).toBeDefined();
    expect(parsed.data!.tracks).toEqual([]); // Must preserve empty tracks array so open clears stale tracks
    expect(parsed.data!.currentFrame).toBe(14);
    expect(parsed.data!.currentFrameCam2).toBe(73);
    expect(parsed.data!.cam2Clip).toBeUndefined();
    expect(parsed.data!.camera2?.clip).toBeUndefined();
    expect(parsed.data!.triangulation?.clipCam2).toBeUndefined();

    // Multi-track CSV export must include BOTH tracks, eventTimeSec, sourceCam1Frame, sourceCam2Frame
    const multiTracks: Track[] = [
      {
        id: 't1',
        name: 'Missile Nose',
        color: '#ff0000',
        mass: 1.0,
        visible: true,
        footprint: 'diamond',
        showVectors: true,
        showTrails: true,
        showLabels: true,
        steps: [
          {
            frame: 5,
            time: 0.999, // legacy time intentionally different from eventTimeSec
            eventTimeSec: 0.0,
            sourceCam1Frame: 5,
            sourceCam2Frame: 71,
            x: 0.1,
            y: 0.2,
            z: -0.3,
            px: 100,
            py: 200,
            cam2Px: 150,
            cam2Py: 210,
          },
        ],
      },
      {
        id: 't2',
        name: 'Booster, Tail',
        color: '#00ff00',
        mass: 2.0,
        visible: true,
        footprint: 'circle',
        showVectors: true,
        showTrails: true,
        showLabels: true,
        steps: [
          {
            frame: 6,
            time: 0.888,
            eventTimeSec: 0.033333,
            sourceCam1Frame: 6,
            sourceCam2Frame: 72,
            x: 0.4,
            y: 0.5,
            z: -0.6,
            px: 110,
            py: 205,
            cam2Px: 160,
            cam2Py: 215,
          },
        ],
      },
    ];

    const csv = generateKinematicsCSV(multiTracks);
    const lines = csv.trim().split('\n');
    expect(lines.length).toBe(3); // header + 2 tracks
    expect(lines[0]).toContain('Track,Frame,sourceCam1Frame,sourceCam2Frame,Time_s');
    expect(lines[1]).toContain('Missile Nose,5,5,71,0.000000');
    expect(lines[2]).toContain('"Booster, Tail",6,6,72,0.033333');
  });
});
