import { describe, it, expect } from 'vitest';
import type {
  Calibration,
  ClipSettings,
  CoordinateAxes,
  GraphConfig,
  PointStep,
  ReferenceSensorCsvDataset,
  Track,
} from '../src/types';
import { DEFAULT_GRAPH_CONFIG } from '../src/utils/sixChannelGraphing';
import {
  STANDARD_GRAVITY_MPS2,
  buildCoordinateConventionPreset,
  buildTelemetrySnapshot,
  buildTestProfileGraphPatch,
  parseReferenceSensorCsv,
} from '../src/utils/telemetrySnapshot';
import {
  buildCustomTelemetryChartModel,
  buildReportPresetChartModel,
  buildTelemetryChartModel,
  getAvailableCustomReportChannels,
  renderTelemetryChartSVG,
} from '../src/utils/telemetryChartRenderer';
import {
  buildReportNarrativePackage,
  createDefaultDefenseReportConfig,
  getDefaultReportGraphsForProfile,
  type CustomReportGraphSpec,
  type ReportGraphPresetId,
} from '../src/utils/reportNarrativeBuilder';
import {
  buildDefenseTechnicalPdfBytes,
  generateCustomTestGraphs,
  getAvailableReportGraphs,
} from '../src/utils/generatePdfReport';
import { buildCertifiedDefenseTelemetryCSV } from '../src/components/TableView';
import {
  serializeAndValidateTrk,
  validateAndParseProject,
} from '../src/utils/projectPersistence';

const DEFAULT_AXES: CoordinateAxes = {
  origin: { x: 0, y: 0 },
  angle: 0,
  visible: true,
};

const DEFAULT_CALIBRATION: Calibration = {
  pointA: { x: 0, y: 0 },
  pointB: { x: 100, y: 0 },
  x1: 0,
  y1: 0,
  x2: 100,
  y2: 0,
  worldLength: 1.0,
  pixelsPerMeter: 100,
  scale: 100,
  visible: true,
};

function make3DDropGlideTrack(fps = 100, count = 61): Track {
  const steps: PointStep[] = [];
  for (let i = 0; i < count; i++) {
    const t = i / fps;
    const x = 1.8 * t;
    const y = 0.45 * t;
    // Solver world frame: +Z is Upward, so free-fall moves along -Z
    const z = -0.5 * STANDARD_GRAVITY_MPS2 * t * t;
    steps.push({
      frame: i,
      time: t,
      eventTimeSec: t,
      px: 100 + x * 100,
      py: 100 - z * 100,
      x,
      y,
      z,
      valid: true,
    });
  }
  return {
    id: 'track-3d-drop',
    name: 'Store Drop Article A',
    color: '#2563EB',
    mass: 12.5,
    visible: true,
    steps,
  };
}

function make1000FpsStationaryThenFreeFallTrack(): Track {
  const fps = 1000;
  const releaseFrame = 30;
  const totalFrames = 150;
  const steps: PointStep[] = [];
  for (let i = 0; i <= totalFrames; i++) {
    const t = i / fps;
    const dtFall = Math.max(0, (i - releaseFrame) / fps);
    // Solver world frame (+Z Up): stationary at z=0 for i<=30, then pure free-fall z = -0.5*g*dt^2
    const z = -0.5 * STANDARD_GRAVITY_MPS2 * dtFall * dtFall;
    steps.push({
      frame: i,
      time: t,
      eventTimeSec: t,
      px: 200,
      py: 200 - z * 1000,
      x: 0,
      y: 0,
      z,
      valid: true,
    });
  }
  return {
    id: 'track-imu-1000fps',
    name: '1000fps Drop IMU Check',
    color: '#1D4ED8',
    mass: 20.0,
    visible: true,
    steps,
  };
}

function makeReferenceSensorForTrack(track: Track): ReferenceSensorCsvDataset {
  const lines = ['time_s,speed_mps'];
  for (const s of track.steps) {
    const t = s.time;
    const vz = STANDARD_GRAVITY_MPS2 * t;
    const vRef = Math.hypot(1.8, 0.45, vz) + 0.03 * Math.sin(t * 15);
    lines.push(`${t.toFixed(5)},${vRef.toFixed(5)}`);
  }
  const parsed = parseReferenceSensorCsv(lines.join('\n'), 'onboard_imu_ref.csv', 'v');
  if (!parsed) {
    throw new Error('Failed to parse synthetic reference sensor CSV');
  }
  return parsed;
}

describe('Unified Coordinate Convention, IMU Specific Force & 14-Graph Translational Suite', () => {
  it('flips signed axes consistently across Snapshot, CSV, SVG, and PDF narrative while keeping pathLength s(t) and speed |v|(t) strictly invariant', () => {
    const track = make3DDropGlideTrack(100, 61);
    const clip: ClipSettings = { startFrame: 0, endFrame: 60, fps: 100, stepSize: 1 };

    const nedCfg: GraphConfig = {
      ...DEFAULT_GRAPH_CONFIG,
      relativeToOrigin: true,
      useRelativeTime: true,
      coordinateConvention: buildCoordinateConventionPreset('AEROSPACE_NED'),
      coordConvention: 'NED_Z_DOWN',
      accelFrameMode: 'kinematic',
      filterConfig: { type: 'raw', windowSize: 7, polyOrder: 2, cutoffHz: 45 },
    };

    const enuCfg: GraphConfig = {
      ...nedCfg,
      coordinateConvention: buildCoordinateConventionPreset('RANGE_ENU'),
      coordConvention: 'ENU_Z_UP',
    };

    const customCfg: GraphConfig = {
      ...nedCfg,
      coordinateConvention: buildCoordinateConventionPreset('CUSTOM', {
        signX: -1,
        signY: 1,
        signZ: -1,
        verticalAxis: 'Z',
        positiveDown: true,
      }),
    };

    const snapNed = buildTelemetrySnapshot({ track, graphConfig: nedCfg, analysisMode: '3D', clip });
    const snapEnu = buildTelemetrySnapshot({ track, graphConfig: enuCfg, analysisMode: '3D', clip });
    const snapCustom = buildTelemetrySnapshot({ track, graphConfig: customCfg, analysisMode: '3D', clip });

    expect(snapNed).not.toBeNull();
    expect(snapEnu).not.toBeNull();
    expect(snapCustom).not.toBeNull();

    // Check interior frame #30 (t = 0.30 s)
    const rowNed = snapNed!.rows[30];
    const rowEnu = snapEnu!.rows[30];
    const rowCustom = snapCustom!.rows[30];

    // NED has +Z Downward -> positive zDisplay, positive vz, positive az (~ +9.80665), positive gz (~ +1.0g)
    expect(rowNed.dz).not.toBeNull();
    expect(rowEnu.dz).not.toBeNull();
    expect(rowNed.dz!).toBeGreaterThan(0.4);
    expect(rowEnu.dz!).toBeCloseTo(-rowNed.dz!, 6);
    expect(rowNed.vz!).toBeGreaterThan(2.5);
    expect(rowEnu.vz!).toBeCloseTo(-rowNed.vz!, 6);
    expect(rowNed.az!).toBeCloseTo(STANDARD_GRAVITY_MPS2, 2);
    expect(rowEnu.az!).toBeCloseTo(-STANDARD_GRAVITY_MPS2, 2);
    expect(rowNed.gz!).toBeCloseTo(1.0, 2);
    expect(rowEnu.gz!).toBeCloseTo(-1.0, 2);

    // Custom flips X relative to NED while keeping Z identical to NED
    expect(rowCustom.dx).toBeCloseTo(-rowNed.dx, 6);
    expect(rowCustom.vx!).toBeCloseTo(-rowNed.vx!, 6);
    expect(rowCustom.dz!).toBeCloseTo(rowNed.dz!, 6);

    // Scalar invariants MUST be bit-for-bit identical (within floating-point epsilon)
    expect(rowEnu.pathLength).toBeCloseTo(rowNed.pathLength, 8);
    expect(rowCustom.pathLength).toBeCloseTo(rowNed.pathLength, 8);
    expect(rowEnu.displacementMag).toBeCloseTo(rowNed.displacementMag, 8);
    expect(rowCustom.displacementMag).toBeCloseTo(rowNed.displacementMag, 8);
    expect(rowEnu.speed!).toBeCloseTo(rowNed.speed!, 8);
    expect(rowCustom.speed!).toBeCloseTo(rowNed.speed!, 8);
    expect(snapEnu!.summary.pathLengthM).toBeCloseTo(snapNed!.summary.pathLengthM, 8);
    expect(snapEnu!.summary.peakSpeedMps).toBeCloseTo(snapNed!.summary.peakSpeedMps, 8);

    // CSV parity check
    const csvNed = buildCertifiedDefenseTelemetryCSV(track, clip, '3D', nedCfg, 'defense', 's');
    const csvEnu = buildCertifiedDefenseTelemetryCSV(track, clip, '3D', enuCfg, 'defense', 's');
    expect(csvNed).toContain('# Coordinate & Sign Convention: Aerospace NED');
    expect(csvEnu).toContain('# Coordinate & Sign Convention: Range ENU');

    const parseCsvRow = (csv: string, frameNum: number): Record<string, number> => {
      const lines = csv.split('\n').filter((l) => !l.startsWith('#') && l.trim().length > 0);
      const headers = lines[0].split(',');
      const target = lines.slice(1).find((l) => l.startsWith(`${frameNum},`));
      expect(target).toBeDefined();
      const vals = target!.split(',');
      const out: Record<string, number> = {};
      headers.forEach((h, idx) => {
        out[h] = Number(vals[idx]);
      });
      return out;
    };

    const csvRowNed = parseCsvRow(csvNed, 30);
    const csvRowEnu = parseCsvRow(csvEnu, 30);
    expect(csvRowNed.dZ_m).toBeGreaterThan(0.4);
    expect(csvRowEnu.dZ_m).toBeCloseTo(-csvRowNed.dZ_m, 4);
    expect(csvRowEnu.vz_mps).toBeCloseTo(-csvRowNed.vz_mps, 3);
    expect(csvRowEnu.az_mps2).toBeCloseTo(-csvRowNed.az_mps2, 2);
    expect(csvRowEnu.Gz).toBeCloseTo(-csvRowNed.Gz, 2);
    expect(csvRowEnu.Path_Distance_m).toBeCloseTo(csvRowNed.Path_Distance_m, 4);
    expect(csvRowEnu.Speed_mps).toBeCloseTo(csvRowNed.Speed_mps, 3);

    // SVG parity check
    const svgNed = renderTelemetryChartSVG(buildTelemetryChartModel(snapNed!, { channel: 'vz' }), 800, 460);
    const svgEnu = renderTelemetryChartSVG(buildTelemetryChartModel(snapEnu!, { channel: 'vz' }), 800, 460);
    expect(svgNed).toContain(snapNed!.coordinateConvention.shortTag);
    expect(svgEnu).toContain(snapEnu!.coordinateConvention.shortTag);
    expect(svgNed).not.toContain('NaN');
    expect(svgEnu).not.toContain('NaN');

    // Narrative & PDF summary parity check
    const narNed = buildReportNarrativePackage({
      track,
      clip,
      calibration: DEFAULT_CALIBRATION,
      axes: DEFAULT_AXES,
      analysisMode: '3D',
      graphConfig: nedCfg,
      telemetrySnapshot: snapNed,
    });
    const narEnu = buildReportNarrativePackage({
      track,
      clip,
      calibration: DEFAULT_CALIBRATION,
      axes: DEFAULT_AXES,
      analysisMode: '3D',
      graphConfig: enuCfg,
      telemetrySnapshot: snapEnu,
    });

    const coordRowNed = narNed.section2ConfigRows.find((r) => r[0] === 'Coordinate & Sign Convention');
    const coordRowEnu = narEnu.section2ConfigRows.find((r) => r[0] === 'Coordinate & Sign Convention');
    expect(coordRowNed?.[1]).toContain('Aerospace NED');
    expect(coordRowEnu?.[1]).toContain('Range ENU');
  });

  it('computes exact Onboard IMU Specific Force (a - g) on a 1000 fps stationary-then-free-fall drop in AEROSPACE_NED', () => {
    const track = make1000FpsStationaryThenFreeFallTrack();
    const clip: ClipSettings = { startFrame: 0, endFrame: 150, fps: 1000, stepSize: 1 };

    const imuCfg: GraphConfig = {
      ...DEFAULT_GRAPH_CONFIG,
      relativeToOrigin: true,
      useRelativeTime: true,
      coordinateConvention: buildCoordinateConventionPreset('AEROSPACE_NED'),
      coordConvention: 'NED_Z_DOWN',
      accelFrameMode: 'specific_force_imu',
      filterConfig: { type: 'raw', windowSize: 7, polyOrder: 2, cutoffHz: 45 },
    };

    const kinCfg: GraphConfig = {
      ...imuCfg,
      accelFrameMode: 'kinematic',
    };

    const snapImu = buildTelemetrySnapshot({ track, graphConfig: imuCfg, analysisMode: '3D', clip });
    const snapKin = buildTelemetrySnapshot({ track, graphConfig: kinCfg, analysisMode: '3D', clip });

    expect(snapImu).not.toBeNull();
    expect(snapKin).not.toBeNull();

    // Stationary pre-release interior frames (frames 10..20):
    // Kinematic: az = 0, gz = 0g, |G| = 0g
    // IMU (a - g) in NED where g_ned = +9.80665: f_z = 0 - 9.80665 = -9.80665 m/s^2, gz = -1.000g, |G| = +1.000g
    for (let f = 10; f <= 20; f++) {
      const rImu = snapImu!.rows[f];
      const rKin = snapKin!.rows[f];
      expect(rImu.gz!).toBeCloseTo(-1.0, 3);
      expect(rImu.gForce!).toBeCloseTo(1.0, 3);
      expect(rKin.gz!).toBeCloseTo(0.0, 3);
      expect(rKin.gForce!).toBeCloseTo(0.0, 3);
    }

    // Free-fall interior frames (frames 50..130):
    // Kinematic: az = +9.80665, gz = +1.000g, |G| = +1.000g
    // IMU (a - g): f_z = +9.80665 - 9.80665 = 0.000 m/s^2, gz = 0.000g, |G| = 0.000g
    for (let f = 50; f <= 130; f += 10) {
      const rImu = snapImu!.rows[f];
      const rKin = snapKin!.rows[f];
      expect(Math.abs(rImu.gz!)).toBeLessThan(0.005);
      expect(rImu.gForce!).toBeLessThan(0.005);
      expect(rKin.gz!).toBeCloseTo(1.0, 2);
      expect(rKin.gForce!).toBeCloseTo(1.0, 2);
    }
  });

  it('renders valid clipped-free SVGs for all 14+ translational/sensor graphs and embeds cleanly in PDF and .trk round-trip', async () => {
    const track = make3DDropGlideTrack(100, 61);
    const clip: ClipSettings = { startFrame: 0, endFrame: 60, fps: 100, stepSize: 1 };
    const sensor = makeReferenceSensorForTrack(track);
    const dropPatch = buildTestProfileGraphPatch('drop_test', '3D');

    const cfg: GraphConfig = {
      ...DEFAULT_GRAPH_CONFIG,
      ...dropPatch,
      showTheoreticalFreeFallRef: true,
    };

    const snapshot = buildTelemetrySnapshot({
      track,
      graphConfig: cfg,
      analysisMode: '3D',
      clip,
      calibration: DEFAULT_CALIBRATION,
      referenceSensor: sensor,
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot!.sensorComparison).not.toBeNull();

    const allPresets: ReportGraphPresetId[] = [
      'net-displacement-time',
      'distance-vs-displacement',
      'drop-depth-time',
      'position-xyz-time',
      'speed-time',
      'velocity-components-time',
      'accel-gforce-time',
      'accel-components-time',
      'gload-components-time',
      'speed-vs-drop',
      'trajectory-yx',
      'mach-flightpath-time',
      'energy-mach-time',
      'sensor-overlay-time',
      'sensor-residual-time',
    ];

    for (const preset of allPresets) {
      const model = buildReportPresetChartModel(snapshot!, preset, {
        referenceSensor: sensor,
        showTheoreticalFreeFallRef: true,
      });
      expect(model, `Expected chart model for preset ${preset}`).not.toBeNull();
      const svg = renderTelemetryChartSVG(model!, 960, 520, 'publication-light');
      expect(svg.startsWith('<svg')).toBe(true);
      expect(svg.endsWith('</svg>')).toBe(true);
      expect(svg).not.toContain('NaN');
      expect(svg).not.toContain('Infinity');
      if (preset === 'drop-depth-time') {
        expect(model!.extraTraces?.some((t) => t.label.includes('½gt²'))).toBe(true);
      }
      if (preset === 'speed-vs-drop') {
        expect(model!.extraTraces?.some((t) => t.label.includes('√(2gh)'))).toBe(true);
      }
    }

    // Default Report Builder presets include Component G-Load for Drop Test & Ballistic and auto-include Sensor graphs
    const dropDefaults = getDefaultReportGraphsForProfile('drop_test', '3D', true);
    expect(dropDefaults).toContain('gload-components-time');
    expect(dropDefaults).toContain('drop-depth-time');
    expect(dropDefaults).toContain('distance-vs-displacement');
    expect(dropDefaults).toContain('sensor-overlay-time');
    expect(dropDefaults).toContain('sensor-residual-time');

    const availableWithSensor = getAvailableReportGraphs('3D', track, true);
    expect(availableWithSensor.some((g) => g.id === 'sensor-residual-time')).toBe(true);
    expect(availableWithSensor.some((g) => g.id === 'gload-components-time')).toBe(true);

    // PDF export compiles cleanly with valid %PDF header
    const pdfRes = await buildDefenseTechnicalPdfBytes({
      config: createDefaultDefenseReportConfig('Drop Verification Test'),
      track,
      allTracks: [track],
      clip,
      calibration: DEFAULT_CALIBRATION,
      axes: DEFAULT_AXES,
      analysisMode: '3D',
      graphConfig: cfg,
      snapshots: [],
      telemetrySnapshot: snapshot,
      referenceSensor: sensor,
    });
    expect(pdfRes.pdfBytes.byteLength).toBeGreaterThan(2000);
    expect(new TextDecoder().decode(pdfRes.pdfBytes.slice(0, 5))).toBe('%PDF-');

    // .trk persistence round-trip preserves CoordinateConventionConfig, AccelFrameMode, TestProfileId & showTheoreticalFreeFallRef
    const validatedTrk = serializeAndValidateTrk({
      analysisMode: '3D',
      clip,
      calibration: DEFAULT_CALIBRATION,
      axes: DEFAULT_AXES,
      tracks: [track],
      graphConfig: cfg,
    });
    expect(validatedTrk.valid).toBe(true);
    const parsedTrk = validateAndParseProject(validatedTrk.trkString);
    expect(parsedTrk.valid).toBe(true);
    if (parsedTrk.valid && parsedTrk.data) {
      expect(parsedTrk.data.graphConfig?.coordinateConvention?.preset).toBe('AEROSPACE_NED');
      expect(parsedTrk.data.graphConfig?.accelFrameMode).toBe('kinematic');
      expect(parsedTrk.data.graphConfig?.testProfile).toBe('drop_test');
      expect(parsedTrk.data.graphConfig?.showTheoreticalFreeFallRef).toBe(true);
    }
  });

  it('supports extensible Custom Report Graphs (single-axis ΔX vs t, custom subsets, non-time X-vs-Y, and PDF integration)', async () => {
    const track = make3DDropGlideTrack(100, 61);
    const clip: ClipSettings = { startFrame: 0, endFrame: 60, fps: 100, stepSize: 1 };
    const cfg: GraphConfig = {
      ...DEFAULT_GRAPH_CONFIG,
      ...buildTestProfileGraphPatch('drop_test', '3D'),
    };
    const snap3D = buildTelemetrySnapshot({
      track,
      graphConfig: cfg,
      analysisMode: '3D',
      clip,
      calibration: DEFAULT_CALIBRATION,
    })!;

    // 1) Single-axis ΔX vs t alone (no ΔY/ΔZ clutter)
    const dxOnlySpec: CustomReportGraphSpec = {
      id: 'custom-dx-only',
      xChannel: 't',
      yChannels: ['dx'],
      enabled: true,
    };
    const dxModel = buildCustomTelemetryChartModel(snap3D, dxOnlySpec, { rawSteps: track.steps });
    expect(dxModel).not.toBeNull();
    expect(dxModel!.points.length).toBe(61);
    expect(dxModel!.extraTraces?.length ?? 0).toBe(0);
    expect(dxModel!.title).toContain('ΔX');
    expect(dxModel!.points[0].y).toBeCloseTo(0, 9);
    expect(dxModel!.points[60].y).toBeCloseTo(1.8 * 0.6, 4);
    const dxSvg = renderTelemetryChartSVG(dxModel!, 760, 380, 'publication-light');
    expect(dxSvg).toContain('<svg');
    expect(dxSvg).not.toContain('NaN');

    // Verify coordinate sign-flip parity on custom ΔX(t)
    const snapFlipX = buildTelemetrySnapshot({
      track,
      graphConfig: {
        ...cfg,
        coordinateConvention: buildCoordinateConventionPreset('CUSTOM', {
          signX: -1,
          signY: 1,
          signZ: -1,
          verticalAxis: 'Z',
          positiveDown: true,
        }),
      },
      analysisMode: '3D',
      clip,
      calibration: DEFAULT_CALIBRATION,
    })!;
    const dxFlipModel = buildCustomTelemetryChartModel(snapFlipX, dxOnlySpec, { rawSteps: track.steps })!;
    expect(dxFlipModel.points[60].y).toBeCloseTo(-1.8 * 0.6, 4);

    // 2) Custom subset overlay: ΔX + ΔZ vs t (without ΔY)
    const subsetSpec: CustomReportGraphSpec = {
      id: 'custom-dx-dz',
      xChannel: 't',
      yChannels: ['dx', 'dz'],
      title: 'Downrange & Vertical Drop Only',
      enabled: true,
    };
    const subsetModel = buildCustomTelemetryChartModel(snap3D, subsetSpec, { rawSteps: track.steps })!;
    expect(subsetModel.title).toBe('Downrange & Vertical Drop Only');
    expect(subsetModel.extraTraces?.length).toBe(1);
    expect(subsetModel.extraTraces?.[0].label).toContain('ΔZ');

    // 3) Arbitrary non-time X-vs-Y plot: Speed vs Drop Depth with √(2gh) vacuum ref
    const phaseSpec: CustomReportGraphSpec = {
      id: 'custom-v-vs-drop',
      xChannel: 'dropDepth',
      yChannels: ['speed'],
      showTheoreticalRef: true,
      enabled: true,
    };
    const phaseModel = buildCustomTelemetryChartModel(snap3D, phaseSpec, { rawSteps: track.steps })!;
    expect(phaseModel.xLabel).toContain('Drop');
    expect(phaseModel.extraTraces?.some((t) => t.label.includes('√(2gh)'))).toBe(true);

    // 4) Mode-aware channel registry hides Z channels in 2D mode and exposes them in 3D
    const channels3D = getAvailableCustomReportChannels(snap3D, track.steps, '3D').map((c) => c.id);
    expect(channels3D).toContain('dz');
    expect(channels3D).toContain('vz');
    expect(channels3D).toContain('gz');

    const track2D: Track = {
      ...track,
      id: 'track-2d',
      steps: track.steps.map((s) => ({ ...s, z: undefined, vz: undefined, az: undefined })),
    };
    const snap2D = buildTelemetrySnapshot({
      track: track2D,
      graphConfig: { ...DEFAULT_GRAPH_CONFIG, ...buildTestProfileGraphPatch('drop_test', '2D') },
      analysisMode: '2D',
      clip,
      calibration: DEFAULT_CALIBRATION,
    })!;
    const channels2D = getAvailableCustomReportChannels(snap2D, track2D.steps, '2D').map((c) => c.id);
    expect(channels2D).toContain('dx');
    expect(channels2D).not.toContain('dz');
    expect(channels2D).not.toContain('vz');

    // 5) generateCustomTestGraphs produces valid snapshot items (in node without DOM canvas, returns [] gracefully; verify function contract & PDF compatibility)
    const customSnaps = generateCustomTestGraphs({
      customSpecs: [dxOnlySpec, subsetSpec, phaseSpec],
      track,
      clip,
      calibration: DEFAULT_CALIBRATION,
      axes: DEFAULT_AXES,
      analysisMode: '3D',
      graphConfig: cfg,
      telemetrySnapshot: snap3D,
    });
    expect(Array.isArray(customSnaps)).toBe(true);
    const pdfOut = await buildDefenseTechnicalPdfBytes({
      config: createDefaultDefenseReportConfig('Custom Axis Report'),
      track,
      allTracks: [track],
      clip,
      calibration: DEFAULT_CALIBRATION,
      axes: DEFAULT_AXES,
      analysisMode: '3D',
      graphConfig: cfg,
      snapshots: customSnaps,
      telemetrySnapshot: snap3D,
    });
    expect(new TextDecoder().decode(pdfOut.pdfBytes.slice(0, 5))).toBe('%PDF-');
  });
});
