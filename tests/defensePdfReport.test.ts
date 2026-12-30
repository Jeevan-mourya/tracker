import { describe, expect, it } from 'vitest';
import { inflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import type {
  Calibration,
  ClipSettings,
  CoordinateAxes,
  PointStep,
  Track,
  TriangulationConfig,
} from '../src/types';
import {
  A4_HEIGHT_PT,
  A4_WIDTH_PT,
  CONTENT_WIDTH_PT,
  WordPdfDocumentEngine,
  formatWordFooterLeft,
  sanitizeWinAnsiAscii,
} from '../src/utils/pdfLayoutEngine';
import {
  ReportSnapshotItem,
  ReportSnapshotLayout,
  buildReportNarrativePackage,
  computeSixDofAngularRates,
  createDefaultDefenseReportConfig,
  resolveVirtualPointClearanceM,
  selectEvenlySpacedFrames,
  selectPhysicalMilestoneFrames,
  selectTelemetryTableRows,
} from '../src/utils/reportNarrativeBuilder';
import {
  REPORT_GRAPH_CATALOG,
  SPATIAL_3D_VIEW_CATALOG,
  buildDefenseTechnicalPdfBytes,
  buildExtendedKinematicsTableSpec,
  buildSixDofExtendedTableSpec,
  buildTelemetryTableSpec,
  computeTrackSummary,
  getAvailableReportGraphs,
} from '../src/utils/generatePdfReport';

// Valid 1x1 blue PNG data URL (RFC 2083 compliant, embeds cleanly in pdf-lib)
const VALID_PNG_1X1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function makeCalibration(): Calibration {
  return {
    pointA: { x: 100, y: 200 },
    pointB: { x: 300, y: 200 },
    worldLength: 1.0,
    scale: 200,
    pixelsPerMeter: 200,
    unit: 'm',
    visible: true,
    active: true,
    isCalibrated: true,
  };
}

function makeAxes(): CoordinateAxes {
  return {
    origin: { x: 100, y: 400 },
    angle: 0,
    visible: true,
  };
}

function make2DTrack(count: number = 40, fps: number = 1000): Track {
  const steps: PointStep[] = [];
  for (let i = 0; i < count; i++) {
    const t = i / fps;
    const x = 12.5 * t;
    const y = 8.0 * t - 4.905 * t * t;
    const vx = 12.5;
    const vy = 8.0 - 9.81 * t;
    const v = Math.hypot(vx, vy);
    const a = 9.81;
    steps.push({
      frame: i,
      time: t,
      px: 100 + x * 200,
      py: 400 - y * 200,
      x,
      y,
      vx,
      vy,
      v,
      ax: 0,
      ay: -9.81,
      a,
    });
  }
  return {
    id: 'trk-2d',
    name: 'Projectile α-1 (±0.5 µm)',
    color: '#2563EB',
    mass: 2.5,
    steps,
    visible: true,
  };
}

function make3DStereoTrack(count: number = 35, fps: number = 2000): Track {
  const steps: PointStep[] = [];
  for (let i = 0; i < count; i++) {
    const t = i / fps;
    const x = 40 * t;
    const y = 3.2 * t;
    const z = 15 * t - 4.905 * t * t;
    const vx = 40;
    const vy = 3.2;
    const vz = 15 - 9.81 * t;
    const v = Math.hypot(vx, vy, vz);
    steps.push({
      frame: i,
      time: t,
      px: 120 + i * 8,
      py: 350 - i * 4,
      cam1Px: 120 + i * 8,
      cam1Py: 350 - i * 4,
      cam2Px: 180 + i * 6,
      cam2Py: 340 - i * 5,
      x,
      y,
      z,
      vx,
      vy,
      vz,
      v,
      ax: 0,
      ay: 0,
      az: -9.81,
      a: 9.81,
      triangulationResidual: i === 18 ? 0.0145 : 0.0021,
    });
  }
  return {
    id: 'trk-3d',
    name: 'Stereo Dart 3D',
    color: '#0284C7',
    mass: 4.2,
    steps,
    visible: true,
  };
}

function make6DoFTrack(count: number = 45, fps: number = 500): Track {
  const steps: PointStep[] = [];
  for (let i = 0; i < count; i++) {
    const t = i / fps;
    const x = -0.4 * t;
    const y = 0.08 * t;
    const z = 2.4 * t * t; // Z-down drop
    const pitchDeg = -18.5 * Math.sin((Math.PI * i) / (count - 1));
    const yawDeg = 3.2 * (i / count);
    const rollDeg = 6.4 * (i / count);
    const v = Math.hypot(-0.4, 0.08, 4.8 * t);
    const clearance = i === 17 ? 0.042 : 0.28 + Math.abs(i - 17) * 0.02;
    steps.push({
      frame: i,
      time: t,
      px: 200 + i * 4,
      py: 200 + i * 5,
      x,
      y,
      z,
      vx: -0.4,
      vy: 0.08,
      vz: 4.8 * t,
      v,
      ax: 0,
      ay: 0,
      az: 4.8,
      a: 4.8,
      pitch: pitchDeg,
      yaw: yawDeg,
      elevationDeg: pitchDeg,
      azimuthDeg: yawDeg,
      rollDeg,
      roll: rollDeg,
      pnpReprojectionErrorPx: i === 29 ? 2.4 : 0.35,
      virtualPoints: {
        NoseTip: { x: x + 0.8, y, z: z + 0.1, clearanceMeters: clearance + 0.05 },
        TailFinUpper: { x: x - 0.8, y, z: z - 0.1, clearanceMeters: clearance },
      },
    });
  }
  return {
    id: 'trk-6dof',
    name: 'Store Mk-82 6-DOF',
    color: '#0F172A',
    mass: 227.0,
    steps,
    visible: true,
  };
}

function makeSnapshots(count: number, layout: ReportSnapshotLayout): ReportSnapshotItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `snap-${idx}`,
    dataUrl: VALID_PNG_1X1,
    mimeType: 'image/png',
    kind: idx % 3 === 0 ? 'video-keyframe' : idx % 3 === 1 ? 'fiducial-zoom' : 'external-reference',
    title: `Milestone Figure ${idx + 1} (θ = ${idx * 2}°, ±2σ)`,
    caption: `Verified optical capture at Frame ${idx * 4} with Δt = 0.004 s and sub-pixel lock.`,
    frameIndex: idx * 4,
    timestampSec: idx * 0.004,
    included: true,
    layout,
  }));
}

describe('Official Word-Style Defense Technical PDF Engine & Report Builder', () => {
  it('sanitizes Greek, scientific, and Unicode characters to strict WinAnsi ASCII', () => {
    const raw = 'Pitch θ = -12.4° ± 0.3° | 2σ bound ≤ 1.5% | Δt = 0.25 µs → Grade A';
    const clean = sanitizeWinAnsiAscii(raw);
    expect(clean).toContain('theta');
    expect(clean).toContain('deg');
    expect(clean).toContain('+/-');
    expect(clean).toContain('2-Sigma');
    expect(clean).toContain('dt');
    expect(clean).toContain('us');
    // Every character must be strictly printable ASCII (0x20..0x7E)
    for (let i = 0; i < clean.length; i++) {
      const code = clean.charCodeAt(i);
      expect(code).toBeGreaterThanOrEqual(0x20);
      expect(code).toBeLessThanOrEqual(0x7e);
    }
  });

  it('generates valid multi-page A4 Word-style PDFs across 2D, 3D Stereo, and 6-DOF modes without WinAnsi errors', async () => {
    const cal = makeCalibration();
    const axes = makeAxes();

    // 1. 2D Mode (Default Compact Title Block on Page 1)
    const clip2D: ClipSettings = {
      startFrame: 0,
      endFrame: 39,
      stepSize: 1,
      fps: 1000,
      totalFrames: 40,
      cameraModel: 'Phantom v2512',
    };
    const cfg2D = createDefaultDefenseReportConfig('Ballistic 2D Test (±2σ, Δt = 1 µs)');
    cfg2D.analystNotes = 'Observed nominal launch at θ₀ = 32.5° with 2σ residual ≤ 0.8%.';
    const res2D = await buildDefenseTechnicalPdfBytes({
      config: cfg2D,
      track: make2DTrack(40, 1000),
      clip: clip2D,
      calibration: cal,
      axes,
      analysisMode: '2D',
      snapshots: makeSnapshots(2, 'pair-2up'),
    });
    expect(res2D.pdfBytes.byteLength).toBeGreaterThan(2000);
    const doc2D = await PDFDocument.load(res2D.pdfBytes);
    expect(doc2D.getPageCount()).toBe(res2D.pageCount);
    expect(doc2D.getPageCount()).toBeGreaterThanOrEqual(2);
    const p1Size = doc2D.getPage(0).getSize();
    expect(Math.abs(p1Size.width - A4_WIDTH_PT)).toBeLessThan(0.5);
    expect(Math.abs(p1Size.height - A4_HEIGHT_PT)).toBeLessThan(0.5);

    // 2. 3D Stereo Mode (Dedicated Cover Page toggled ON + IRIG-B timing)
    const clip3D: ClipSettings = {
      startFrame: 0,
      endFrame: 34,
      stepSize: 1,
      fps: 2000,
      totalFrames: 35,
      cameraModel: 'Photron FASTCAM SA-Z',
    };
    const tri: TriangulationConfig = {
      baselineMeters: 2.45,
      convergenceAngleDeg: 88.5,
      dltMethod: '11-Parameter DLT',
      meanResidualMeters: 0.0024,
      pixelsPerMeterCam1: 220,
      pixelsPerMeterCam2: 215,
      syncConfig: {
        anchorFrameCam1: 0,
        anchorFrameCam2: 0,
        fpsCam1: 2000,
        fpsCam2: 2000,
        toleranceSec: 0.0005,
        playbackMaster: 'cam1',
        irigOriginIso: '2026:142:14:32:10.000450',
        subFrameResidualSec: 0.000125,
      },
    };
    const cfg3D = createDefaultDefenseReportConfig('Stereo 3D DLT Range Run');
    cfg3D.includeDedicatedCoverPage = true;
    const res3D = await buildDefenseTechnicalPdfBytes({
      config: cfg3D,
      track: make3DStereoTrack(35, 2000),
      clip: clip3D,
      calibration: cal,
      axes,
      analysisMode: '3D',
      triangulation: tri,
      media: {
        fileNameCam1: 'cam1_run04.cine',
        fileNameCam2: 'cam2_run04.mraw',
        irigOriginIso: '2026:142:14:32:10.000450',
        irigResidualSec: 0.000125,
      },
      snapshots: makeSnapshots(4, 'pair-2up'),
    });
    const doc3D = await PDFDocument.load(res3D.pdfBytes);
    expect(doc3D.getPageCount()).toBe(res3D.pageCount);
    expect(doc3D.getPageCount()).toBeGreaterThanOrEqual(3);

    // 3. Monocular 6-DOF Store Separation Mode
    const clip6Dof: ClipSettings = {
      startFrame: 0,
      endFrame: 44,
      stepSize: 1,
      fps: 500,
      totalFrames: 45,
      cameraModel: 'Phantom Flex4K',
    };
    const cfg6Dof = createDefaultDefenseReportConfig('Store Separation 6-DOF Wing Pylon Test');
    const res6Dof = await buildDefenseTechnicalPdfBytes({
      config: cfg6Dof,
      track: make6DoFTrack(45, 500),
      clip: clip6Dof,
      calibration: cal,
      axes,
      analysisMode: '6DOF',
      snapshots: makeSnapshots(3, 'full-1up'),
    });
    const doc6Dof = await PDFDocument.load(res6Dof.pdfBytes);
    expect(doc6Dof.getPageCount()).toBe(res6Dof.pageCount);
    expect(doc6Dof.getPageCount()).toBeGreaterThanOrEqual(3);
  });

  it('handles 0, 1, 5, and 10 arbitrary snapshots across 1-up, 2-up, and 2x2 layouts cleanly', async () => {
    const cal = makeCalibration();
    const axes = makeAxes();
    const track = make2DTrack(30, 500);
    const clip: ClipSettings = {
      startFrame: 0,
      endFrame: 29,
      stepSize: 1,
      fps: 500,
      totalFrames: 30,
    };

    const cases: Array<{ count: number; layout: ReportSnapshotLayout }> = [
      { count: 0, layout: 'pair-2up' },
      { count: 1, layout: 'full-1up' },
      { count: 5, layout: 'pair-2up' },
      { count: 10, layout: 'grid-2x2' },
    ];

    const pageCounts: number[] = [];
    for (const c of cases) {
      const cfg = createDefaultDefenseReportConfig(`Snapshot Grid Test (${c.count} snaps)`);
      const res = await buildDefenseTechnicalPdfBytes({
        config: cfg,
        track,
        clip,
        calibration: cal,
        axes,
        analysisMode: '2D',
        snapshots: makeSnapshots(c.count, c.layout),
      });
      const loaded = await PDFDocument.load(res.pdfBytes);
      expect(loaded.getPageCount()).toBe(res.pageCount);
      expect(res.includedSnapshotCount).toBe(c.count);
      pageCounts.push(res.pageCount);
    }

    // 10 snapshots must produce strictly more pages than 0 snapshots
    expect(pageCounts[3]).toBeGreaterThan(pageCounts[0]);
  });

  it('builds value-driven formal narratives reflecting actual kinematics, metrology grade, IRIG-B epoch, and 6-DOF clearance', () => {
    const cal = makeCalibration();
    const axes = makeAxes();
    const track6Dof = make6DoFTrack(45, 500);
    const clip: ClipSettings = {
      startFrame: 0,
      endFrame: 44,
      stepSize: 1,
      fps: 500,
      totalFrames: 45,
      cameraModel: 'Phantom TMX 7510',
    };

    const narrative = buildReportNarrativePackage({
      track: track6Dof,
      clip,
      calibration: cal,
      axes,
      analysisMode: '6DOF',
      media: {
        fileNameCam1: 'pylon_drop_09.cine',
        irigOriginIso: '2026:201:09:15:00.123456',
        irigResidualSec: 0.00025,
      },
    });

    // Must cite exact Metrology Grade and numeric accuracy (or U_95.45 in Micro-Displacement Regime)
    expect(narrative.section1VerdictBanner).toContain(`Grade ${narrative.errorReport.metrologyGrade}`);
    if (narrative.errorReport.isMicroDisplacementRegime) {
      expect(narrative.section1Paragraphs.join(' ')).toContain('Micro-Displacement Regime');
      expect(narrative.section1Paragraphs.join(' ')).toContain('U_95.45');
    } else {
      expect(narrative.section1Paragraphs.join(' ')).toContain(
        narrative.errorReport.overallAccuracyPct.toFixed(2)
      );
    }
    // Must preserve IRIG-B epoch and dt residual in Section 2 config table
    const configFlat = narrative.section2ConfigRows.map((r) => r.join(' ')).join(' | ');
    expect(configFlat).toContain('2026:201:09:15:00.123456');
    expect(configFlat).toContain('+0.2500 ms');
    // Must report 6-DOF pitch extrema and minimum clearance frame (frame 17, 0.042 m)
    expect(narrative.minClearanceFrame).toBe(17);
    expect(narrative.minClearanceMeters).toBeCloseTo(0.042, 3);
    expect(narrative.section4SixDofParagraph).toContain('Frame 17');
    expect(narrative.section4SixDofParagraph).toContain('0.042');
    expect(narrative.section4SixDofParagraph).toContain('TailFinUpper');
  });

  it('Safeguard #2: deduplicates colliding milestones to 4 distinct frames and falls back to 1 snap for single-frame media', () => {
    // Colliding events: constant velocity where peak lands on frame 0 (same as start)
    const collidingSteps: PointStep[] = Array.from({ length: 20 }, (_, i) => ({
      frame: i,
      time: i / 100,
      px: i * 10,
      py: 100,
      x: i * 0.1,
      y: 0,
      vx: 10,
      vy: 0,
      v: i === 0 ? 10 : 5, // Peak velocity lands on Frame 0 (collides with Start)
      ax: 0,
      ay: 0,
      a: 0,
    }));

    const milestones = selectPhysicalMilestoneFrames({
      steps: collidingSteps,
      clipStartFrame: 0,
      clipEndFrame: 19,
      totalFrames: 20,
      fps: 100,
      analysisMode: '2D',
    });

    expect(milestones).toHaveLength(4);
    const uniqueFrames = new Set(milestones.map((m) => m.frame));
    expect(uniqueFrames.size).toBe(4);
    expect(milestones[0].frame).toBe(0);
    expect(milestones[milestones.length - 1].frame).toBe(19);

    // Single-frame media fallback (totalFrames === 1 -> exactly 1 snapshot)
    const singleFrameTargets = selectPhysicalMilestoneFrames({
      steps: [collidingSteps[0]],
      clipStartFrame: 0,
      clipEndFrame: 0,
      totalFrames: 1,
      fps: 30,
      analysisMode: '2D',
    });
    expect(singleFrameTargets).toHaveLength(1);
    expect(singleFrameTargets[0].frame).toBe(0);

    // Evenly spaced batch selector respects requested count and bounds
    const evenly6 = selectEvenlySpacedFrames({
      steps: collidingSteps,
      clipStartFrame: 0,
      clipEndFrame: 19,
      totalFrames: 20,
      fps: 100,
      count: 6,
    });
    expect(evenly6).toHaveLength(6);
    expect(evenly6[0].frame).toBe(0);
    expect(evenly6[5].frame).toBe(19);
  });

  it('Safeguard #3: guarantees Start, End, Peak, Min Clearance, and Worst Error markers in 25-row summary and auto-paginates 130-row complete dataset', async () => {
    const cal = makeCalibration();
    const axes = makeAxes();
    const track6Dof = make6DoFTrack(60, 500);
    const clip6Dof: ClipSettings = {
      startFrame: 0,
      endFrame: 59,
      stepSize: 1,
      fps: 500,
      totalFrames: 60,
    };

    const narrative = buildReportNarrativePackage({
      track: track6Dof,
      clip: clip6Dof,
      calibration: cal,
      axes,
      analysisMode: '6DOF',
    });

    const summary25 = selectTelemetryTableRows({
      steps: track6Dof.steps,
      mode: 'summary-25',
      errorReport: narrative.errorReport,
      analysisMode: '6DOF',
    });

    expect(summary25.length).toBeLessThanOrEqual(25);
    const allMarkers = summary25.flatMap((r) => r.markers);
    expect(allMarkers).toContain('START');
    expect(allMarkers).toContain('END');
    expect(allMarkers).toContain('PEAK');
    expect(allMarkers).toContain('MIN CLR');
    if (narrative.errorReport.worstFrameIndex >= 0) {
      expect(allMarkers).toContain('MAX ERR');
      const worstRow = summary25.find(
        (r) => r.step.frame === narrative.errorReport.worstFrameIndex
      );
      expect(worstRow).toBeDefined();
      expect(worstRow?.markers).toContain('MAX ERR');
    }

    // Complete 130-row multi-page pagination test
    const longTrack = make2DTrack(130, 1000);
    const longClip: ClipSettings = {
      startFrame: 0,
      endFrame: 129,
      stepSize: 1,
      fps: 1000,
      totalFrames: 130,
    };
    const cfgComplete = createDefaultDefenseReportConfig('Long 130-Frame Complete Table Test');
    cfgComplete.tableMode = 'complete';

    const resLong = await buildDefenseTechnicalPdfBytes({
      config: cfgComplete,
      track: longTrack,
      clip: longClip,
      calibration: cal,
      axes,
      analysisMode: '2D',
      snapshots: [],
    });

    expect(resLong.selectedRowCount).toBe(130);
    expect(resLong.pageCount).toBeGreaterThanOrEqual(4);
    const parsedLong = await PDFDocument.load(resLong.pdfBytes);
    expect(parsedLong.getPageCount()).toBe(resLong.pageCount);
  });

  it('Mod #3 & #4: enforces strict zero-duplicate routing (4.3 plots vs 5.0 visual snaps) and mixed-layout row packing with lone trailing 2-up flush', async () => {
    const cal = makeCalibration();
    const axes = makeAxes();
    const track = make3DStereoTrack(30, 1000);
    const clip: ClipSettings = {
      startFrame: 0,
      endFrame: 29,
      stepSize: 1,
      fps: 1000,
      totalFrames: 30,
    };

    // Mixed queue: 2 graph/3D items (must go ONLY to Section 4.3) + 5 visual items across mixed layouts
    // (1 full-1up + 3 pair-2up leaving 1 lone trailing 2-up + 1 grid-2x2) with long multi-line captions
    const mixedQueue: ReportSnapshotItem[] = [
      {
        id: 'curated-graph-1',
        dataUrl: VALID_PNG_1X1,
        mimeType: 'image/png',
        kind: 'trajectory-graph',
        title: 'Curated Velocity Plot',
        caption: 'User-curated Publication-Light graph that must suppress autoGraphSnapshots duplication.',
        included: true,
        layout: 'pair-2up',
      },
      {
        id: 'curated-3d-1',
        dataUrl: VALID_PNG_1X1,
        mimeType: 'image/png',
        kind: 'spatial-3d',
        title: 'Curated 3D Isometric Trajectory',
        caption: '3D spatial view with extended analytical commentary spanning multiple lines inside a 2-up cell.',
        included: true,
        layout: 'pair-2up',
      },
      {
        id: 'vis-1',
        dataUrl: VALID_PNG_1X1,
        mimeType: 'image/png',
        kind: 'stereo-pair',
        title: 'Stereo Pair Launch Frame',
        caption: 'Full-width stereo pair inspection.',
        frameIndex: 0,
        timestampSec: 0,
        included: true,
        layout: 'full-1up',
      },
      {
        id: 'vis-2',
        dataUrl: VALID_PNG_1X1,
        mimeType: 'image/png',
        kind: 'video-keyframe',
        title: 'Mid-Flight Keyframe',
        caption: 'Long multi-line caption verifying that left and right cells advance vertically by max(leftCellHeight, rightCellHeight) + rowGap without colliding into the next row.',
        frameIndex: 10,
        timestampSec: 0.01,
        included: true,
        layout: 'pair-2up',
      },
      {
        id: 'vis-3',
        dataUrl: VALID_PNG_1X1,
        mimeType: 'image/png',
        kind: 'fiducial-zoom',
        title: '8x Sub-Pixel Loupe',
        caption: 'Short caption.',
        frameIndex: 15,
        timestampSec: 0.015,
        included: true,
        layout: 'pair-2up',
      },
      {
        id: 'vis-4',
        dataUrl: VALID_PNG_1X1,
        mimeType: 'image/png',
        kind: 'external-reference',
        title: 'Lone Trailing 2-Up Reference',
        caption: 'Trailing odd 2-up item must flush cleanly in 2-column width without stretching.',
        included: true,
        layout: 'pair-2up',
      },
    ];

    // Also pass autoGraphSnapshots to prove they are NOT duplicated when curated graphs exist
    const autoGraphs: ReportSnapshotItem[] = [
      {
        id: 'auto-1',
        dataUrl: VALID_PNG_1X1,
        mimeType: 'image/png',
        kind: 'trajectory-graph',
        title: 'Auto Graph Should Be Skipped',
        caption: 'Should not duplicate curated graphs.',
        included: true,
        layout: 'full-1up',
      },
    ];

    const cfg = createDefaultDefenseReportConfig('Mixed Layout & Strict Routing Test');
    const res = await buildDefenseTechnicalPdfBytes({
      config: cfg,
      track,
      clip,
      calibration: cal,
      axes,
      analysisMode: '3D',
      snapshots: mixedQueue,
      autoGraphSnapshots: autoGraphs,
    });

    // Exactly 2 figures routed to Section 4.3 (curated graph + spatial-3d; auto graph skipped)
    expect(res.section4FigureCount).toBe(2);
    // Exactly 4 visual figures routed to Section 5.0 (stereo-pair, video-keyframe, fiducial-zoom, external-reference)
    expect(res.section5FigureCount).toBe(4);
    expect(res.section4FigureCount + res.section5FigureCount).toBe(mixedQueue.length);

    const parsed = await PDFDocument.load(res.pdfBytes);
    expect(parsed.getPageCount()).toBe(res.pageCount);
  });

  it('Mod #6: hard-wraps ultra-long unbroken filenames inside narrow cells and sums Section 6.0 columns strictly to 451.28 pt across 2D, 3D, and 6-DOF', async () => {
    const engine = await WordPdfDocumentEngine.create();
    const longFile =
      'PHANTOM_VEO1310_RANGE_TEST_CELL_04_BALLISTIC_TRIAL_2026_11_19_HIGH_SPEED_RAW_FOOTAGE_CAM01.cine';
    const maxCellWidthPt = 110;
    const wrapped = engine.wrapText(longFile, engine.fontMono, 8.0, maxCellWidthPt);
    expect(wrapped.length).toBeGreaterThanOrEqual(4);
    for (const line of wrapped) {
      expect(engine.fontMono.widthOfTextAtSize(line, 8.0)).toBeLessThanOrEqual(maxCellWidthPt + 0.5);
    }

    // Verify Section 6.0 column width totals equal CONTENT_WIDTH_PT (451.28 pt) in every mode
    const sampleRow = selectTelemetryTableRows({
      steps: make6DoFTrack(10, 500).steps,
      mode: 'summary-25',
      analysisMode: '6DOF',
    });

    for (const mode of ['2D', '3D', '6DOF'] as const) {
      const spec = buildTelemetryTableSpec(mode, sampleRow);
      const totalWidth = spec.columns.reduce((sum, c) => sum + c.width, 0);
      expect(Math.abs(totalWidth - CONTENT_WIDTH_PT)).toBeLessThan(0.01);
    }

    // Verify full PDF with an ultra-long unbroken filename in Section 2 compiles cleanly
    const cfg = createDefaultDefenseReportConfig('Long Filename Hard-Wrap Verification');
    const res = await buildDefenseTechnicalPdfBytes({
      config: cfg,
      track: make6DoFTrack(20, 500),
      clip: { startFrame: 0, endFrame: 19, stepSize: 1, fps: 500, totalFrames: 20 },
      calibration: makeCalibration(),
      axes: makeAxes(),
      analysisMode: '6DOF',
      media: { fileNameCam1: longFile },
      snapshots: [],
    });
    const doc = await PDFDocument.load(res.pdfBytes);
    expect(doc.getPageCount()).toBe(res.pageCount);
  });

  it('stamps neutral official footer metadata and contains zero TrackEye or Tracker Optical Metrology branding in PDF text, metadata, or narrative', async () => {
    // 1. Verify all three neutral footer formatting modes
    expect(
      formatWordFooterLeft({
        footerLabel: 'Flight Test Range Cell 4',
        testId: 'FT-2026-09',
        generatedDateTime: '2026-11-19 10:42',
      })
    ).toBe('Flight Test Range Cell 4 | Generated: 2026-11-19 10:42');

    expect(
      formatWordFooterLeft({
        footerLabel: '',
        testId: 'FT-2026-09',
        generatedDateTime: '2026-11-19 10:42',
      })
    ).toBe('Test ID: FT-2026-09 | Generated: 2026-11-19 10:42');

    expect(
      formatWordFooterLeft({
        footerLabel: '   ',
        testId: '',
        generatedDateTime: '2026-11-19 10:42',
      })
    ).toBe('Generated: 2026-11-19 10:42');

    // 2. Build a full PDF and inspect every metadata field, decompressed PDF content stream, and narrative string
    const cfg = createDefaultDefenseReportConfig('Neutral Official Ballistic Report');
    cfg.testId = 'RANGE-TEST-77';
    cfg.footerLabel = '';

    const res = await buildDefenseTechnicalPdfBytes({
      config: cfg,
      track: make2DTrack(25, 1000),
      clip: { startFrame: 0, endFrame: 24, stepSize: 1, fps: 1000, totalFrames: 25 },
      calibration: makeCalibration(),
      axes: makeAxes(),
      analysisMode: '2D',
      snapshots: makeSnapshots(2, 'pair-2up'),
    });

    const doc = await PDFDocument.load(res.pdfBytes);
    const metaFields = [
      doc.getTitle() ?? '',
      doc.getSubject() ?? '',
      doc.getCreator() ?? '',
      doc.getProducer() ?? '',
      doc.getAuthor() ?? '',
    ].join(' | ');

    // Decompress all FlateDecode content streams and decode pdf-lib <HEX> Tj strings
    const decodePdfHexTj = (streamStr: string): string => {
      const chunks: string[] = [];
      const hexRe = /<([0-9A-Fa-f]+)>\s*Tj/g;
      let m: RegExpExecArray | null;
      while ((m = hexRe.exec(streamStr)) !== null) {
        chunks.push(Buffer.from(m[1], 'hex').toString('latin1'));
      }
      return chunks.join('\n');
    };

    const extractedText: string[] = [];
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFRawStream) {
        const filter = obj.dict.get(PDFName.of('Filter'));
        const bytes = obj.getContents();
        let rawStr = '';
        if (filter && filter.toString().includes('FlateDecode')) {
          try {
            rawStr = inflateSync(Buffer.from(bytes)).toString('latin1');
          } catch {
            // Skip image streams or non-text compressed streams
          }
        } else {
          rawStr = Buffer.from(bytes).toString('latin1');
        }
        if (rawStr) {
          extractedText.push(rawStr);
          const decoded = decodePdfHexTj(rawStr);
          if (decoded) extractedText.push(decoded);
        }
      }
    }

    const narrativeFlat = [
      res.narrative.section1VerdictBanner,
      ...res.narrative.section1Paragraphs,
      res.narrative.section2Paragraph,
      ...res.narrative.section2ConfigRows.flat(),
      res.narrative.section3CalibrationParagraph,
      res.narrative.section3ErrorBudgetParagraph,
      res.narrative.section4KinematicsParagraph,
      res.narrative.section4PlotInterpretation,
    ].join(' ');

    const combinedText = `${metaFields}\n${extractedText.join('\n')}\n${narrativeFlat}`;
    expect(combinedText).not.toMatch(/trackeye/i);
    expect(combinedText).not.toMatch(/tracker optical metrology/i);
    expect(combinedText).toContain('Test ID: RANGE-TEST-77 | Generated:');
    expect(combinedText).toContain(`Page ${res.pageCount} of ${res.pageCount}`);
  });

  it('supports flexible official document authoring (Objective, Test Article, Custom Sections, Conclusions, Custom Signatories, Multi-Track) and complete defense drop-test values', async () => {
    const cal = makeCalibration();
    const axes = makeAxes();
    const trackPrimary = make6DoFTrack(40, 500);
    const trackSecondary = make3DStereoTrack(30, 500);
    const clip: ClipSettings = {
      startFrame: 0,
      endFrame: 39,
      stepSize: 1,
      fps: 500,
      totalFrames: 40,
      cameraModel: 'Phantom v2512',
    };

    const cfg = createDefaultDefenseReportConfig('Mk-82 Wing Pylon Drop Separation Qualification');
    cfg.documentSubtitle = 'Official Flight Test Qualification Deliverable';
    cfg.testObjective =
      'Verify safe aerodynamic separation of inert Mk-82 test article under 1g release conditions with minimum pylon clearance >= 40 mm.';
    cfg.conclusionsAndRecommendations =
      'Store achieved clean positive separation with zero structural interference. Recommended for clearance envelope expansion.';
    cfg.testArticle = {
      storeDesignation: 'Inert Mk-82 Mod-4',
      releaseHeightM: '14.2 m AGL',
      carrierPlatform: 'Static Drop Tower Rig-B',
      ejectorSystem: 'BRU-32 Twin Ejector',
      ambientConditions: '22 C, 1013 hPa, 2 kt crosswind',
      targetSpec: 'Min Pylon Clearance >= 40.0 mm',
    };
    cfg.customSections = [
      {
        id: 'cs-1',
        title: 'Range Safety & Optical Sightline Verification',
        body: 'Dual orthogonal optical towers maintained unobstructed target lock across the full drop corridor.',
        placement: 'after-exec',
      },
      {
        id: 'cs-2',
        title: 'Post-Drop Recovery Inspection',
        body: 'No fin deformation or lug scuffing observed upon recovery pad inspection.',
        placement: 'before-signoff',
      },
    ];
    cfg.signOffRoles = [
      { id: 'r1', role: 'Lead Metrology Engineer', name: 'Dr. A. Sharma', date: '2026-11-23' },
      { id: 'r2', role: 'Flight Test Director', name: 'Col. R. Verma', date: '2026-11-23' },
      { id: 'r3', role: 'Quality Assurance Officer', name: 'S. Nair', date: '' },
    ];
    cfg.includeDropTestSummary = true;
    cfg.includeExtendedVelocityTable = true;
    cfg.includeMultiTrackComparison = true;

    const res = await buildDefenseTechnicalPdfBytes({
      config: cfg,
      track: trackPrimary,
      allTracks: [trackPrimary, trackSecondary],
      clip,
      calibration: cal,
      axes,
      analysisMode: '6DOF',
      snapshots: [],
    });

    // Verify full drop-test and 6-DOF narrative tables are populated
    const summaryLabels = res.narrative.section4SummaryRows.map((r) => r[0]);
    expect(summaryLabels).toContain('Vx Velocity (m/s)');
    expect(summaryLabels).toContain('Vy Velocity (m/s)');
    expect(summaryLabels).toContain('Vz Velocity (m/s)');
    expect(summaryLabels).toContain('Ax Accel (m/s^2)');
    expect(summaryLabels).toContain('Load Factor (G)');
    expect(summaryLabels).toContain('Mach Number (a = 343.21 m/s)');
    expect(summaryLabels.some((l) => l.startsWith('Kinetic Energy KE'))).toBe(true);

    const dropLabels = res.narrative.section4DropTestRows.map((r) => r[0]);
    expect(dropLabels).toContain('Time of Flight / Observation Window');
    expect(dropLabels).toContain('Initial Release Velocity (t0)');
    expect(dropLabels).toContain('Terminal / Impact Velocity (t_end)');
    expect(dropLabels).toContain('Measured Mean Vertical Accel vs. 1g');
    expect(dropLabels).toContain('6-DOF Peak Angular Rates (Roll / Pitch / Yaw)');
    expect(dropLabels).toContain('Minimum Store-to-Pylon Virtual Clearance');

    expect(res.narrative.section2TestArticleRows).not.toBeNull();
    expect(res.narrative.section4MultiTrackRows).toHaveLength(2);
    expect(res.narrative.section4SixDofRows?.some((r) => r[0].includes('Pitch Rate'))).toBe(true);

    // Inspect decompressed PDF text to verify custom official content rendered cleanly
    const doc = await PDFDocument.load(res.pdfBytes);
    expect(doc.getPageCount()).toBe(res.pageCount);
    const decodePdfHexTj = (streamStr: string): string => {
      const chunks: string[] = [];
      const hexRe = /<([0-9A-Fa-f]+)>\s*Tj/g;
      let m: RegExpExecArray | null;
      while ((m = hexRe.exec(streamStr)) !== null) {
        chunks.push(Buffer.from(m[1], 'hex').toString('latin1'));
      }
      return chunks.join('\n');
    };
    const allTextParts: string[] = [];
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFRawStream) {
        const filter = obj.dict.get(PDFName.of('Filter'));
        const bytes = obj.getContents();
        let rawStr = '';
        if (filter && filter.toString().includes('FlateDecode')) {
          try {
            rawStr = inflateSync(Buffer.from(bytes)).toString('latin1');
          } catch {
            // skip image streams
          }
        } else {
          rawStr = Buffer.from(bytes).toString('latin1');
        }
        if (rawStr) allTextParts.push(decodePdfHexTj(rawStr));
      }
    }
    const fullText = allTextParts.join('\n');
    expect(fullText).toContain('Inert Mk-82 Mod-4');
    expect(fullText).toContain('Range Safety & Optical Sightline Verification');
    expect(fullText).toContain('Post-Drop Recovery Inspection');
    expect(fullText).toContain('Flight Test Director');
    expect(fullText).toContain('Col. R. Verma');
    expect(fullText).toContain('Table 6.2:');
    expect(fullText).not.toMatch(/trackeye/i);
  });

  it('guards drop-test summary & telemetry tables against NaN/rejected/monocular steps and exposes complete graph & 5-angle 3D catalogs', () => {
    const base3D = make3DStereoTrack(12, 1000);
    // Inject a rejected DLT point (NaN) at the end and a monocular-only point in the middle
    base3D.steps[5] = {
      ...base3D.steps[5],
      isMonocularOnly: true,
      z: undefined,
      vz: undefined,
      az: undefined,
      eventTimeSec: 0.0052,
    };
    base3D.steps.push({
      frame: 12,
      time: 0.012,
      eventTimeSec: 0.012,
      px: 220,
      py: 300,
      x: Number.NaN,
      y: Number.NaN,
      z: Number.NaN,
      rejected: true,
    });

    const summary = computeTrackSummary(base3D, 1000, true);
    expect(summary).not.toBeNull();
    expect(Number.isFinite(summary!.totalDisplacement)).toBe(true);
    expect(Number.isFinite(summary!.maxVelocity)).toBe(true);
    expect(Number.isFinite(summary!.pathLength!)).toBe(true);
    expect(summary!.rejectedStepCount).toBe(1);
    expect(summary!.monocularStepCount).toBe(1);

    const rows = selectTelemetryTableRows({
      steps: base3D.steps,
      mode: 'complete',
      analysisMode: '3D',
    });
    const spec3D = buildTelemetryTableSpec('3D', rows);
    // 3D residual column must be Res (px) and NOT multiplied by 1000
    expect(spec3D.columns.some((c) => c.header === 'Res (px)')).toBe(true);
    // Monocular row (index 5) must show '--' for Z and [MONO] tag, and use eventTimeSec 0.0052
    expect(spec3D.rows[5][0]).toContain('[MONO]');
    expect(spec3D.rows[5][1]).toBe('0.0052');
    expect(spec3D.rows[5][4]).toBe('--');
    // Rejected row (last) must show '--' for X, Y, Z and [REJ] tag (never NaN)
    const rejRow = spec3D.rows[spec3D.rows.length - 1];
    expect(rejRow[0]).toContain('[REJ]');
    expect(rejRow[2]).toBe('--');
    expect(rejRow[3]).toBe('--');
    expect(rejRow[4]).toBe('--');
    expect(spec3D.rows.flat().join(' ')).not.toContain('NaN');

    // Table 6.2 Extended Kinematics column widths must strictly sum to CONTENT_WIDTH_PT in all modes
    for (const mode of ['2D', '3D', '6DOF'] as const) {
      const extSpec = buildExtendedKinematicsTableSpec(mode, rows, 4.2);
      const totalW = extSpec.columns.reduce((acc, c) => acc + c.width, 0);
      expect(Math.abs(totalW - CONTENT_WIDTH_PT)).toBeLessThan(0.01);
      expect(extSpec.rows.flat().join(' ')).not.toContain('NaN');
    }

    // Verify full 20-graph catalog (13 translational + 2 sensor + 5 6-DOF) & 7-angle 3D multi-view catalog coverage
    expect(REPORT_GRAPH_CATALOG.length).toBe(20);
    expect(getAvailableReportGraphs('2D', make2DTrack(10, 500)).length).toBe(13);
    expect(getAvailableReportGraphs('2D', make2DTrack(10, 500), true).length).toBe(15);
    // Track with reprojectionRMSE + virtualPoints + 6-DOF attitude unlocks 18 presets without sensor and all 20 with reference sensor
    const rich6Dof = make6DoFTrack(10, 500);
    rich6Dof.steps.forEach((s) => {
      s.reprojectionRMSE = 0.42;
    });
    expect(getAvailableReportGraphs('6DOF', rich6Dof, false).length).toBe(18);
    expect(getAvailableReportGraphs('6DOF', rich6Dof, true).length).toBe(20);
    expect(SPATIAL_3D_VIEW_CATALOG.map((v) => v.id)).toEqual([
      'isometric',
      'oblique-rear',
      'oblique-front-left',
      'high-oblique',
      'front-xy',
      'side-zy',
      'top-xz',
    ]);
  });

  it('reads canonical clearanceM & virtualPoint names, computes 6-DOF angular accelerations/Table 4.4/Table 6.3, merges 3D & 2D figures independently, and renders full official document chrome', async () => {
    // Build a realistic 6-DOF store separation track using canonical src/types.ts fields
    const steps: PointStep[] = Array.from({ length: 30 }, (_, i) => {
      const t = i / 500;
      const rollDeg = 4.0 * Math.sin(20 * t);
      const pitchDeg = -14.0 * Math.sin(15 * t);
      const yawDeg = 3.5 * t * 10;
      const finClrM = i === 12 ? 0.0365 : 0.14 + Math.abs(i - 12) * 0.012;
      const noseClrM = 0.22 + i * 0.008;
      return {
        frame: i,
        time: t,
        eventTimeSec: t,
        px: 200 + i * 3,
        py: 180 + i * 4,
        x: -0.3 * t,
        y: 0.05 * t,
        z: 4.905 * t * t,
        vx: -0.3,
        vy: 0.05,
        vz: 9.81 * t,
        v: Math.hypot(-0.3, 0.05, 9.81 * t),
        ax: 0,
        ay: 0,
        az: 9.81,
        a: 9.81,
        roll: rollDeg,
        rollDeg,
        pitch: pitchDeg,
        elevationDeg: pitchDeg,
        yaw: yawDeg,
        azimuthDeg: yawDeg,
        omegaRoll: 80 * Math.cos(20 * t),
        omegaPitch: -210 * Math.cos(15 * t),
        omegaYaw: 35,
        alphaRoll: -1600 * Math.sin(20 * t),
        alphaPitch: 3150 * Math.sin(15 * t),
        alphaYaw: 0,
        reprojectionRMSE: i === 18 ? 1.85 : 0.42,
        sigmaX: 0.0012,
        sigmaY: 0.0014,
        sigmaZ: 0.0028,
        sigmaRoll: 0.22,
        sigmaPitch: 0.18,
        sigmaYaw: 0.25,
        virtualPoints: {
          vp_nose: {
            name: 'Nose Fuze Tip',
            x: 0.9,
            y: 0,
            z: 0.1 + i * 0.01,
            clearanceM: noseClrM,
          },
          vp_aft_fin: {
            name: 'Aft Upper Stabilizer Fin',
            x: -0.95,
            y: 0.12,
            z: 0.05 + i * 0.01,
            clearanceM: finClrM,
          },
        },
      };
    });
    const canonical6DofTrack: Track = {
      id: 'trk-canon-6dof',
      name: 'Store Separation Canonical 6-DOF',
      color: '#0F172A',
      mass: 227.0,
      steps,
      visible: true,
    };

    // 1. Verify resolveVirtualPointClearanceM prefers canonical clearanceM over norm(x,y,z)
    expect(resolveVirtualPointClearanceM(steps[12].virtualPoints!.vp_aft_fin)).toBeCloseTo(0.0365, 5);

    // 2. Verify computeSixDofAngularRates returns angular accelerations and uses solver alpha* when provided
    const angStats = computeSixDofAngularRates(steps);
    expect(angStats.maxPitchRate).toBeGreaterThan(150);
    expect(angStats.maxPitchAccel).toBeGreaterThan(1000);
    expect(angStats.pitchAccels).toHaveLength(steps.length);

    // 3. Verify Table 6.3 column widths sum strictly to CONTENT_WIDTH_PT
    const selRows = selectTelemetryTableRows({
      steps,
      mode: 'summary-25',
      analysisMode: '6DOF',
    });
    const spec63 = buildSixDofExtendedTableSpec(steps, selRows);
    const totalW63 = spec63.columns.reduce((acc, c) => acc + c.width, 0);
    expect(Math.abs(totalW63 - CONTENT_WIDTH_PT)).toBeLessThan(0.01);
    expect(spec63.rows.flat().join(' ')).not.toContain('NaN');
    expect(spec63.rows.some((r) => r[9] === '36.5')).toBe(true); // 0.0365 m -> 36.5 mm

    // 4. Verify full official document authoring + independent 3D/2D figure merging
    const cfg = createDefaultDefenseReportConfig('Official Wing-Pylon Store Separation Report');
    cfg.programOrContract = 'CONTRACT-DRDO-2026-SEP-04';
    cfg.distributionStatement = 'DISTRIBUTION STATEMENT C: Authorized for defense range personnel only.';
    cfg.organizationLogoDataUrl = VALID_PNG_1X1;
    cfg.executiveSummaryOverride =
      'Custom analyst executive summary confirming 36.5 mm minimum Aft Upper Stabilizer Fin clearance.';
    cfg.referencesAndStandards =
      'MIL-HDBK-1763 Aircraft/Stores Compatibility\nIRIG Standard 200-04 Time Code Formats';
    cfg.revisionHistory = [
      { id: 'rev-1', revision: 'Rev 1.0', date: '2026-11-20', author: 'Dr. A. Sharma', description: 'Initial draft release' },
      { id: 'rev-2', revision: 'Rev 1.1', date: '2026-11-24', author: 'Col. R. Verma', description: 'Approved final 6-DOF clearance table' },
    ];
    cfg.customSections = [
      { id: 'c1', title: 'Custom After Exec', body: 'Body 1.', placement: 'after-exec' },
      { id: 'c2', title: 'Custom After Config', body: 'Body 2.', placement: 'after-config' },
      { id: 'c3', title: 'Custom After Calibration', body: 'Body 3.', placement: 'after-calibration' },
      { id: 'c4', title: 'Custom After Kinematics', body: 'Body 4.', placement: 'after-kinematics' },
      { id: 'c5', title: 'Custom Before Signoff', body: 'Body 5.', placement: 'before-signoff' },
    ];
    cfg.includeSixDofExtendedTable = true;

    // Pass 1 curated spatial-3d snap AND 1 auto trajectory-graph snap -> BOTH must appear in Section 4.3!
    const curated3DOnly: ReportSnapshotItem[] = [
      {
        id: 'curated-3d-only',
        dataUrl: VALID_PNG_1X1,
        mimeType: 'image/png',
        kind: 'spatial-3d',
        title: 'Custom Az 60 El 35 View',
        caption: 'Curated 3D camera angle should not suppress auto 2D graphs.',
        included: true,
        layout: 'pair-2up',
      },
    ];
    const auto2DGraph: ReportSnapshotItem[] = [
      {
        id: 'auto-2d-graph',
        dataUrl: VALID_PNG_1X1,
        mimeType: 'image/png',
        kind: 'trajectory-graph',
        title: 'Auto Velocity Plot',
        caption: 'Must remain included alongside curated 3D view.',
        included: true,
        layout: 'pair-2up',
      },
    ];

    const res = await buildDefenseTechnicalPdfBytes({
      config: cfg,
      track: canonical6DofTrack,
      clip: { startFrame: 0, endFrame: 29, stepSize: 1, fps: 500, totalFrames: 30 },
      calibration: makeCalibration(),
      axes: makeAxes(),
      analysisMode: '6DOF',
      snapshots: curated3DOnly,
      autoGraphSnapshots: auto2DGraph,
    });

    // Independent kind merge: 1 curated spatial-3d + 1 auto trajectory-graph = 2 Section 4 figures
    expect(res.section4FigureCount).toBe(2);
    // Table 4.4 clearance envelope populated with human-readable virtual point names
    expect(res.narrative.section4ClearanceEnvelopeRows).toHaveLength(2);
    expect(res.narrative.section4ClearanceEnvelopeRows![0][0]).toBe('Aft Upper Stabilizer Fin');
    expect(res.narrative.minClearanceMeters).toBeCloseTo(0.0365, 4);
    expect(res.narrative.minClearanceFrame).toBe(12);
    // Table 4.3 6-DOF rows include angular accelerations, PnP RMSE, and SE(3) 1-sigma bounds
    const sixDofLabels = res.narrative.section4SixDofRows!.map((r) => r[0]);
    expect(sixDofLabels).toContain('Pitch Accel alpha_theta (deg/s^2)');
    expect(sixDofLabels).toContain('PnP Reprojection RMSE (px)');
    expect(sixDofLabels).toContain('SE(3) 1-Sigma Pos. RSS (mm)');
    expect(sixDofLabels).toContain('SE(3) 1-Sigma Max Att. (deg)');

    // Verify rendered PDF text contains all official sections, Table 4.4, Table 6.3, and zero TrackEye strings
    const doc = await PDFDocument.load(res.pdfBytes);
    expect(doc.getPageCount()).toBe(res.pageCount);
    const decodePdfHexTj = (streamStr: string): string => {
      const chunks: string[] = [];
      const hexRe = /<([0-9A-Fa-f]+)>\s*Tj/g;
      let m: RegExpExecArray | null;
      while ((m = hexRe.exec(streamStr)) !== null) {
        chunks.push(Buffer.from(m[1], 'hex').toString('latin1'));
      }
      return chunks.join('\n');
    };
    const parts: string[] = [];
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFRawStream) {
        const filter = obj.dict.get(PDFName.of('Filter'));
        const bytes = obj.getContents();
        let rawStr = '';
        if (filter && filter.toString().includes('FlateDecode')) {
          try {
            rawStr = inflateSync(Buffer.from(bytes)).toString('latin1');
          } catch {
            // skip image streams
          }
        } else {
          rawStr = Buffer.from(bytes).toString('latin1');
        }
        if (rawStr) parts.push(decodePdfHexTj(rawStr));
      }
    }
    const text = parts.join('\n');
    expect(text).toContain('CONTRACT-DRDO-2026-SEP-04');
    expect(text).toContain('DISTRIBUTION STATEMENT C');
    expect(text).toContain('Custom analyst executive summary');
    expect(text).toContain('Table 4.4:');
    expect(text).toContain('Aft Upper Stabilizer Fin');
    expect(text).toContain('Table 6.3:');
    expect(text).toContain('MIL-HDBK-1763');
    expect(text).toContain('Rev 1.1');
    expect(text).toContain('Custom After Exec');
    expect(text).toContain('Custom After Config');
    expect(text).toContain('Custom After Calibration');
    expect(text).toContain('Custom After Kinematics');
    expect(text).toContain('Custom Before Signoff');
    expect(text).not.toMatch(/trackeye/i);
  });
});
