import { describe, it, expect } from 'vitest';
import {
  computeZeroSafeErrorPct,
  computeFilterNoiseAttenuationFactor,
  classifyMetrologyGrade,
  compute2DKinematicsErrorMetrics,
  compute3DStereoTriangulationErrorMetrics,
  compute6DofPoseErrorMetrics,
  computeSeriesErrorAnalysis,
  buildMetrologyAuditBudget,
} from '../src/utils/metrologyErrorEngine';
import {
  deriveSixChannelSeries,
  DEFAULT_GRAPH_CONFIG,
} from '../src/utils/sixChannelGraphing';
import { buildCertifiedDefenseTelemetryCSV } from '../src/components/TableView';
import { renderPublicationPlotSVG } from '../src/components/PlotView';
import { PointStep, Track } from '../src/types';

describe('Range-Safety Metrological Error Percentage & Accuracy Certification Engine', () => {
  it('1. Zero-Crossing Stability: produces finite, bounded Error % when Z = 0.000 m and Pitch = 0.000 deg', () => {
    // Exact zero crossing with zero span and zero value
    const errZero = computeZeroSafeErrorPct(0.0015, 0.0, 0.0, 1.0);
    expect(Number.isFinite(errZero)).toBe(true);
    expect(Number.isNaN(errZero)).toBe(false);
    expect(errZero).toBeGreaterThan(0);
    expect(errZero).toBeLessThan(5);

    // Trajectory crossing Z = 0.000 m and Pitch = 0.000 deg at Frame 2
    const steps: PointStep[] = [
      { frame: 0, time: 0.0, px: 100, py: 200, x: 0.5, y: 0.2, z: -0.4, pitch: -4.0, sigmaZ: 0.0012, sigmaPitch: 0.08 },
      { frame: 1, time: 0.01, px: 110, py: 205, x: 0.6, y: 0.1, z: -0.2, pitch: -2.0, sigmaZ: 0.0012, sigmaPitch: 0.08 },
      { frame: 2, time: 0.02, px: 120, py: 210, x: 0.7, y: 0.0, z: 0.0, pitch: 0.0, sigmaZ: 0.0012, sigmaPitch: 0.08 },
      { frame: 3, time: 0.03, px: 130, py: 215, x: 0.8, y: -0.1, z: 0.2, pitch: 2.0, sigmaZ: 0.0012, sigmaPitch: 0.08 },
      { frame: 4, time: 0.04, px: 140, py: 220, x: 0.9, y: -0.2, z: 0.4, pitch: 4.0, sigmaZ: 0.0012, sigmaPitch: 0.08 },
    ];

    const zDerived = deriveSixChannelSeries(
      steps,
      { ...DEFAULT_GRAPH_CONFIG, varY: 'z', varX: 't', relativeToOrigin: false },
      true,
      { analysisMode: '6dof', fps: 100 }
    );

    for (const pt of zDerived.points) {
      expect(Number.isFinite(pt.errorPct)).toBe(true);
      expect(Number.isFinite(pt.accuracyPct)).toBe(true);
      expect(pt.errorPct!).toBeGreaterThanOrEqual(0);
      expect(pt.errorPct!).toBeLessThan(100);
    }

    const pitchDerived = deriveSixChannelSeries(
      steps,
      { ...DEFAULT_GRAPH_CONFIG, varY: 'pitch', varX: 't', relativeToOrigin: false },
      true,
      { analysisMode: '6dof', fps: 100 }
    );

    for (const pt of pitchDerived.points) {
      expect(Number.isFinite(pt.errorPct)).toBe(true);
      expect(Number.isFinite(pt.accuracyPct)).toBe(true);
    }
  });

  it('2. Filter-Attenuated Derivative Error Propagation (eta_filt): prevents 1000+ fps explosion', () => {
    const dt = 0.001; // 1,000 fps
    const etaRaw = computeFilterNoiseAttenuationFactor(dt, {
      type: 'raw',
      windowSize: 7,
      polyOrder: 2,
      cutoffHz: 45,
    });
    const etaButter = computeFilterNoiseAttenuationFactor(dt, {
      type: 'butterworth',
      windowSize: 7,
      polyOrder: 2,
      cutoffHz: 45,
    });
    const etaSavgol = computeFilterNoiseAttenuationFactor(dt, {
      type: 'savgol',
      windowSize: 11,
      polyOrder: 2,
      cutoffHz: 45,
    });

    expect(etaRaw).toBe(1.0);
    // At 1000 fps with fc = 45 Hz, sqrt(2 * 45 * 0.001) = sqrt(0.09) = 0.30
    expect(etaButter).toBeCloseTo(0.3, 2);
    expect(etaButter).toBeLessThan(etaRaw);
    expect(etaSavgol).toBeLessThan(etaRaw);

    // High-speed 1000 fps velocity series error with vs without Butterworth attenuation
    const highSpeedSteps: PointStep[] = Array.from({ length: 20 }, (_, i) => ({
      frame: i,
      time: i * 0.001,
      px: 100 + i * 5,
      py: 200 + i * 3,
      x: i * 0.02,
      y: i * 0.01,
      z: i * 0.03,
      vx: 20,
      vy: 10,
      vz: 30,
      v: 37.4,
      sigmaZ: 0.0008,
    }));

    const vzFiltered = computeSeriesErrorAnalysis({
      steps: highSpeedSteps,
      frames: highSpeedSteps.map((s) => s.frame),
      yValues: highSpeedSteps.map((s) => s.vz ?? 30),
      xValues: highSpeedSteps.map((s) => s.time),
      varY: 'vz',
      varX: 't',
      transformModeY: 'signed',
      config: {
        ...DEFAULT_GRAPH_CONFIG,
        varY: 'vz',
        varX: 't',
        filterConfig: { type: 'butterworth', windowSize: 7, polyOrder: 2, cutoffHz: 35 },
      },
      context: { analysisMode: '6dof', fps: 1000 },
    });

    const vzRaw = computeSeriesErrorAnalysis({
      steps: highSpeedSteps,
      frames: highSpeedSteps.map((s) => s.frame),
      yValues: highSpeedSteps.map((s) => s.vz ?? 30),
      xValues: highSpeedSteps.map((s) => s.time),
      varY: 'vz',
      varX: 't',
      transformModeY: 'signed',
      config: {
        ...DEFAULT_GRAPH_CONFIG,
        varY: 'vz',
        varX: 't',
        filterConfig: { type: 'raw', windowSize: 7, polyOrder: 2, cutoffHz: 35 },
      },
      context: { analysisMode: '6dof', fps: 1000 },
    });

    expect(vzFiltered.filterAttenuationFactor).toBeLessThan(
      vzRaw.filterAttenuationFactor
    );
    expect(vzFiltered.absoluteRMSE).toBeLessThan(vzRaw.absoluteRMSE);
    expect(vzFiltered.rmsErrorPct).toBeLessThan(vzRaw.rmsErrorPct);
  });

  it('3. Synthetic Calibration across Modes A (2D), B (3D Stereo DLT), and C (6-DOF + Lever-Arm)', () => {
    // Mode A: 2D Kinematics
    const raw2D = [0.0, 0.251, 0.499, 0.752, 1.001, 1.249, 1.500];
    const smooth2D = [0.0, 0.250, 0.500, 0.750, 1.000, 1.250, 1.500];
    const modeA = compute2DKinematicsErrorMetrics({
      calibrationStickPx: 500,
      subPixelSigmaPx: 0.15,
      rawSeries: raw2D,
      smoothedSeries: smooth2D,
      characteristicLengthMeters: 1.5,
    });
    expect(modeA.combinedErrorPct).toBeGreaterThan(0);
    expect(modeA.combinedErrorPct).toBeLessThan(0.5);

    // Mode B: 3D Stereo DLT Triangulation
    const modeB = compute3DStereoTriangulationErrorMetrics({
      reprojErrCam1Px: 0.22,
      reprojErrCam2Px: 0.24,
      raySkewMeters: 0.0014,
      speedMps: 15.0,
      syncTimingJitterSec: 0.00005,
      max3DDisplacementMeters: 2.0,
      calibrationVolumeLengthMeters: 2.5,
    });
    expect(modeB.error3DPct).toBeGreaterThan(0);
    expect(modeB.error3DPct).toBeLessThan(0.5);

    // Mode C: Monocular 6-DOF PnP + Virtual Point Lever-Arm cross-product amplification
    const modeCCG = compute6DofPoseErrorMetrics({
      rmsePnpPx: 0.25,
      bboxDiagonalPx: 340,
      sigmaPosMeters: 0.0015,
      sigmaAttDeg: [0.08, 0.08, 0.08],
      leverArmMeters: [0, 0, 0], // CG
      spanPosMeters: 1.5,
      spanAttDeg: 12.0,
    });

    const modeCNose = compute6DofPoseErrorMetrics({
      rmsePnpPx: 0.25,
      bboxDiagonalPx: 340,
      sigmaPosMeters: 0.0015,
      sigmaAttDeg: [0.08, 0.08, 0.08],
      leverArmMeters: [1.85, 0, 0], // Nose Tip lever arm
      spanPosMeters: 1.5,
      spanAttDeg: 12.0,
    });

    expect(modeCNose.virtualPointSigmaMeters).toBeGreaterThan(
      modeCCG.virtualPointSigmaMeters
    );
    expect(classifyMetrologyGrade(0.36).grade).toBe('A');
    expect(classifyMetrologyGrade(1.25).grade).toBe('B');
    expect(classifyMetrologyGrade(2.45).grade).toBe('C');
  });

  it('4. Dual-Unit Parametric Error Synthesis (varX !== "t") & Folded-Normal Clamping on |q|', () => {
    const steps: PointStep[] = [
      { frame: 0, time: 0.0, px: 100, py: 200, x: 0.0, y: 0.0, z: -0.0005, v: 10, pitch: 0.5, roll: -1.0, sigmaZ: 0.002, sigmaPitch: 0.08, sigmaRoll: 0.1 },
      { frame: 1, time: 0.02, px: 120, py: 210, x: 0.2, y: 0.1, z: 0.0002, v: 15, pitch: 2.5, roll: 0.5, sigmaZ: 0.002, sigmaPitch: 0.08, sigmaRoll: 0.1 },
      { frame: 2, time: 0.04, px: 140, py: 220, x: 0.4, y: 0.2, z: 0.15, v: 20, pitch: 5.0, roll: 2.0, sigmaZ: 0.002, sigmaPitch: 0.08, sigmaRoll: 0.1 },
    ];

    // Parametric plot: Pitch vs Velocity (varX = 'v', varY = 'pitch')
    const paramDerived = deriveSixChannelSeries(
      steps,
      {
        ...DEFAULT_GRAPH_CONFIG,
        varY: 'pitch',
        varX: 'v',
        transformMode: 'abs',
        relativeToOrigin: false,
      },
      false,
      { analysisMode: '6dof', fps: 50 }
    );

    expect(paramDerived.panel1ErrorReport.isParametric).toBe(true);
    expect(paramDerived.panel1ErrorReport.xUnit).toBe('m/s');
    expect(paramDerived.panel1ErrorReport.unit).toBe('°');
    expect(paramDerived.panel1ErrorReport.xAbsoluteRMSE).toBeDefined();

    // Check Folded-Normal Clamping: lower bounds on positive-rectified curves must never be < 0
    const zAbsDerived = deriveSixChannelSeries(
      steps,
      {
        ...DEFAULT_GRAPH_CONFIG,
        varY: 'z',
        varX: 't',
        transformMode: 'abs',
        relativeToOrigin: false,
      },
      true,
      { analysisMode: '6dof', fps: 50 }
    );

    for (const pt of zAbsDerived.points) {
      if (pt.yDistLower !== null) {
        expect(pt.yDistLower).toBeGreaterThanOrEqual(0);
      }
      if (pt.yActiveLower !== null && pt.yActiveLower !== undefined) {
        expect(pt.yActiveLower).toBeGreaterThanOrEqual(0);
      }
    }

    const budget = buildMetrologyAuditBudget(zAbsDerived.panel1ErrorReport);
    expect(budget.length).toBeGreaterThanOrEqual(3);
  });

  it('5. Certified Defense Telemetry CSV & Publication SVG include Metrological Accuracy Summary', () => {
    const track: Track = {
      id: 'trk-cert-1',
      name: 'Store_Separation_Run1',
      color: '#2563EB',
      mass: 120,
      footprint: 'circle',
      visible: true,
      showVectors: true,
      showTrails: true,
      showLabels: true,
      steps: [
        { frame: 10, time: 0.0, px: 200, py: 300, x: 0.0, y: 0.0, z: 0.0, vx: 0, vy: 0, vz: 0, v: 0, sigmaZ: 0.0014 },
        { frame: 11, time: 0.01, px: 215, py: 320, x: 0.1, y: 0.02, z: 0.25, vx: 10, vy: 2, vz: 25, v: 27, sigmaZ: 0.0014 },
        { frame: 12, time: 0.02, px: 230, py: 345, x: 0.2, y: 0.04, z: 0.55, vx: 10, vy: 2, vz: 30, v: 31.6, sigmaZ: 0.0014 },
      ],
    };

    const csv = buildCertifiedDefenseTelemetryCSV(
      track,
      { startFrame: 10, endFrame: 12, stepSize: 1, fps: 100 },
      '6DOF',
      DEFAULT_GRAPH_CONFIG,
      'defense',
      's'
    );

    expect(csv).toContain('# METROLOGICAL UNCERTAINTY & CONFORMITY SUMMARY (NABL-141 / IS/ISO/IEC 17025:2017)');
    expect(csv).toContain('# Overall Spatial Accuracy:');
    expect(csv).toContain('# Span-Normalized RMS Error (NRMSE):');
    expect(csv).toContain('# Expanded Uncertainty (U_95.45):');
    expect(csv).toContain('# Metrology Grade: Grade');
    expect(csv).toContain('IS/ISO/IEC 17025:2017 Cl. 7.8.6');
    expect(csv).toContain('Error_Pct,Accuracy_Pct,Residual_Abs');

    const svg = renderPublicationPlotSVG(track, DEFAULT_GRAPH_CONFIG);
    expect(svg).toContain('Accuracy:');
    expect(svg).toContain('NRMSE:');
    expect(svg).toContain('Grade ');
  });

  it('6. Exact JCGM 100 Table G.2 Knots, Clause G.4.1 Conservative Truncation & Welch-Satterthwaite nu_eff', async () => {
    const {
      lookupGumCoverageFactorK9545,
      computeWelchSatterthwaiteNuEff,
    } = await import('../src/utils/metrologyErrorEngine');

    // Exact JCGM 100 Table G.2 (p = 95.45%) knots
    expect(lookupGumCoverageFactorK9545(10)).toBeCloseTo(2.28, 3);
    expect(lookupGumCoverageFactorK9545(12)).toBeCloseTo(2.23, 3);
    expect(lookupGumCoverageFactorK9545(14)).toBeCloseTo(2.20, 3);
    expect(lookupGumCoverageFactorK9545(15)).toBeCloseTo(2.18, 3);
    expect(lookupGumCoverageFactorK9545(20)).toBeCloseTo(2.13, 3);
    expect(lookupGumCoverageFactorK9545(50)).toBeCloseTo(2.05, 3);
    expect(lookupGumCoverageFactorK9545(Infinity)).toBeCloseTo(2.0, 3);

    // Clause G.4.1 conservative truncation (floor nu_eff so k is never underestimated)
    expect(lookupGumCoverageFactorK9545(12.9)).toBeCloseTo(2.23, 3);
    expect(lookupGumCoverageFactorK9545(14.99)).toBeCloseTo(2.20, 3);

    // Welch-Satterthwaite effective DOF: single Type A term with nu=10 -> nu_eff = 10
    const nuPureA = computeWelchSatterthwaiteNuEff([{ standardUncertainty: 0.002, degreesOfFreedom: 10 }]);
    expect(nuPureA).toBeCloseTo(10, 4);

    // Pure Type B terms -> nu_eff = Infinity -> k = 2.00
    const nuPureB = computeWelchSatterthwaiteNuEff([
      { standardUncertainty: 0.001, degreesOfFreedom: Infinity },
      { standardUncertainty: 0.002, degreesOfFreedom: Infinity },
    ]);
    expect(nuPureB).toBe(Infinity);
    expect(lookupGumCoverageFactorK9545(nuPureB)).toBe(2.0);
  });

  it('7. IS/ISO/IEC 17025:2017 Clause 7.8.6 Guard-Band Conformity States (Upper Tolerance & Lower 6-DOF Clearance)', async () => {
    const { evaluateClause786GuardBand } = await import('../src/utils/metrologyErrorEngine');

    // Upper tolerance: CONFORMING iff y + U <= T
    const conf = evaluateClause786GuardBand({
      id: 'gb-upper-conf',
      label: 'Upper Tolerance Pass',
      measuredValue: 0.0012,
      expandedUncertainty: 0.0005,
      toleranceLimit: 0.005,
      boundDirection: 'upper',
      unit: 'm',
    });
    expect(conf.status).toBe('CONFORMING');

    // INDETERMINATE / GUARD-BAND RISK iff y <= T < y + U
    const indet = evaluateClause786GuardBand({
      id: 'gb-upper-indet',
      label: 'Upper Tolerance Guard Band',
      measuredValue: 0.0046,
      expandedUncertainty: 0.0008,
      toleranceLimit: 0.005,
      boundDirection: 'upper',
      unit: 'm',
    });
    expect(indet.status).toBe('INDETERMINATE / GUARD-BAND RISK');

    // NON-CONFORMING iff y > T
    const nonConf = evaluateClause786GuardBand({
      id: 'gb-upper-fail',
      label: 'Upper Tolerance Fail',
      measuredValue: 0.0062,
      expandedUncertainty: 0.0005,
      toleranceLimit: 0.005,
      boundDirection: 'upper',
      unit: 'm',
    });
    expect(nonConf.status).toBe('NON-CONFORMING');

    // Lower-bounded 6-DOF clearance: CONFORMING iff clearance - U >= SafeLimit
    const clrIndet = evaluateClause786GuardBand({
      id: 'gb-lower-clr',
      label: 'Store-to-Pylon Clearance',
      measuredValue: 0.052, // 52 mm
      expandedUncertainty: 0.005, // 5 mm -> 47 mm < 50 mm safe limit
      toleranceLimit: 0.05, // 50 mm
      boundDirection: 'lower',
      unit: 'm',
    });
    expect(clrIndet.status).toBe('INDETERMINATE / GUARD-BAND RISK');
  });

  it('8. Clean 3D Stereo DLT (30/30 fps, 0.15 px, 0.63 mm skew, 2.05 m span) gets Grade A, 0% sync, non-double-counted skew, ignores phantom Roll; Orthogonal Dual-Stick caps at Grade B with Res N/A', async () => {
    const {
      evaluateModeMetrologyReport,
      formatMetrologyGradeDisplay,
    } = await import('../src/utils/metrologyErrorEngine');
    const { buildTelemetryTableSpec } = await import('../src/utils/generatePdfReport');
    const { selectTelemetryTableRows } = await import('../src/utils/reportNarrativeBuilder');

    const stereoSteps: PointStep[] = Array.from({ length: 30 }, (_, i) => {
      const t = i / 30;
      const x = i * (2.05 / 29);
      const y = 1.2 - 0.5 * 9.81 * t * t * 0.12;
      const z = 0.05 * Math.sin(i * 0.2);
      return {
        frame: i,
        time: t,
        eventTimeSec: t,
        px: 200 + i * 25,
        py: 300 + i * 5,
        x,
        y,
        z,
        vx: 2.1,
        vy: -0.5,
        vz: 0.02,
        v: 2.16,
        reprojErrorPx: 0.15,
        triangulationResidual: 0.15,
        triangulationSkewMm: 0.63,
        reconstructionError3D: 0.00063,
        isInterpolated: false,
      };
    });

    const dltTri: any = {
      method: 'convergent-stereo',
      calibrationMode: 'empirical_measured',
      calibrated: true,
      pixelsPerMeterCam1: 400,
      pixelsPerMeterCam2: 400,
      originCam1: { x: 0, y: 0 },
      originCam2: { x: 0, y: 0 },
      baselineMeters: 2.0,
      convergenceAngleDeg: 55,
      meanResidualMeters: 0.00063,
      fpsCam1: 30,
      fpsCam2: 30,
      dltCam1: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      dltCam2: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    };

    const cal400: any = {
      active: true,
      pointA: { x: 0, y: 0 },
      pointB: { x: 400, y: 0 },
      realLength: 1.0,
      unit: 'm',
      scale: 400,
      pixelsPerMeter: 400,
      locked: true,
      visible: true,
    };

    const reportDLT = evaluateModeMetrologyReport({
      steps: stereoSteps,
      context: {
        analysisMode: '3D',
        triangulation: dltTri,
        calibration: cal400,
        fps: 30,
      },
    });

    expect(reportDLT.grade).toBe('A');
    expect(formatMetrologyGradeDisplay(reportDLT.grade, reportDLT.gradeLabel)).toBe(
      'Grade A (PRECISION ANALYTICAL (NABL-141 VERIFIED))'
    );
    expect(reportDLT.overallAccuracyPct).toBeGreaterThan(99);
    expect(reportDLT.meanReprojResidualPx).toBeCloseTo(0.15, 2);

    // Synchronous 30/30 fps pair -> temporal sync row MUST be 0.0% and NEVER say Catmull-Rom
    const syncRow = reportDLT.budgetBreakdown.find((r) => r.category === 'temporal_sync');
    expect(syncRow).toBeDefined();
    expect(syncRow!.standardUncertainty).toBe(0);
    expect(syncRow!.sharePct).toBe(0);
    for (const row of reportDLT.budgetBreakdown) {
      expect(row.name).not.toMatch(/Catmull-Rom/i);
      expect(row.description).not.toMatch(/Catmull-Rom/i);
      expect(row.standardRef).not.toMatch(/RCC 253|ITTC/i);
    }

    // Variance shares must sum strictly to ~100%
    const shareSum = reportDLT.budgetBreakdown.reduce((s, r) => s + r.sharePct, 0);
    expect(shareSum).toBeCloseTo(100, 0);

    // Even if user's graphConfig has stale varY: 'roll', 3D Stereo MUST still certify Grade A!
    const derivedWithStaleRoll = deriveSixChannelSeries(
      stereoSteps,
      { ...DEFAULT_GRAPH_CONFIG, varY: 'roll' },
      true,
      { analysisMode: '3D', triangulation: dltTri, calibration: cal400, fps: 30 }
    );
    expect(derivedWithStaleRoll.panel1ErrorReport.metrologyGrade).toBe('A');
    expect(derivedWithStaleRoll.panel1ErrorReport.overallAccuracyPct).toBeGreaterThan(99);

    // Orthogonal Dual-Stick without empirical DLT MUST cap at Grade B & emit null reproj -> 'N/A' in Table 6.1
    const orthoTri: any = {
      method: 'orthogonal-front-side',
      calibrationMode: 'idealized_demo',
      calibrated: true,
      pixelsPerMeterCam1: 400,
      pixelsPerMeterCam2: 400,
      originCam1: { x: 0, y: 0 },
      originCam2: { x: 0, y: 0 },
      baselineMeters: 2.0,
      convergenceAngleDeg: 90,
      meanResidualMeters: 0.0005,
      fpsCam1: 30,
      fpsCam2: 30,
    };
    const reportOrtho = evaluateModeMetrologyReport({
      steps: stereoSteps.map((s) => ({ ...s, reprojErrorPx: undefined, triangulationResidual: undefined })),
      context: {
        analysisMode: '3D',
        triangulation: orthoTri,
        calibration: cal400,
        fps: 30,
      },
    });
    expect(reportOrtho.grade).toBe('B');
    expect(reportOrtho.meanReprojResidualPx).toBeNull();
    expect(reportOrtho.isDltCalibrated).toBe(false);

    const selRows = selectTelemetryTableRows({
      steps: stereoSteps.slice(0, 5),
      mode: 'complete',
      analysisMode: '3D',
    });
    const orthoSpec = buildTelemetryTableSpec('3D', selRows, false);
    expect(orthoSpec.rows[0][7]).toBe('N/A'); // Res (px) column
  });

  it('9. 2D Planar Mode: Type B sqrt(3) divisors, uncalibrated lens distortion 0.15% with notice vs 0 when Brown-Conrady calibrated, zero 3D terms', async () => {
    const { evaluateModeMetrologyReport } = await import('../src/utils/metrologyErrorEngine');

    const steps2D: PointStep[] = Array.from({ length: 25 }, (_, i) => ({
      frame: i,
      time: i / 60,
      px: 100 + i * 24,
      py: 400 - i * 12,
      x: i * 0.08,
      y: 1.0 - i * 0.04,
      vx: 4.8,
      vy: -2.4,
      v: 5.36,
    }));

    const uncalReport = evaluateModeMetrologyReport({
      steps: steps2D,
      context: {
        analysisMode: '2D',
        calibration: {
          active: true,
          pointA: { x: 0, y: 0 },
          pointB: { x: 300, y: 0 },
          realLength: 1.0,
          unit: 'm',
          scale: 300,
          pixelsPerMeter: 300,
          locked: true,
          visible: true,
          lensDistortionCalibrated: false,
        },
        fps: 60,
      },
    });

    expect(uncalReport.lensDistortionNotice).toBeTruthy();
    const lensRow = uncalReport.budgetBreakdown.find((r) => r.category === 'distortion');
    expect(lensRow).toBeDefined();
    expect(lensRow!.uncertaintyType).toBe('Type B');
    expect(lensRow!.distribution).toBe('Rectangular');
    expect(lensRow!.divisor).toBeCloseTo(Math.sqrt(3), 4);
    expect(lensRow!.standardUncertainty).toBeGreaterThan(0);

    // Every budget row must satisfy halfWidth / divisor === standardUncertainty
    for (const row of uncalReport.budgetBreakdown) {
      if (row.halfWidth !== undefined && row.divisor && row.standardUncertainty !== undefined) {
        expect(row.halfWidth / row.divisor).toBeCloseTo(row.standardUncertainty, 8);
      }
      // Zero 3D stereo skew or multi-camera sync terms in 2D mode
      expect(row.category).not.toBe('temporal_sync');
      expect(row.name).not.toMatch(/DLT|Stereo Ray|Skew/i);
    }

    // Calibrated Brown-Conrady lens sets u_dist = 0 and omits uncalibrated notice
    const calReport = evaluateModeMetrologyReport({
      steps: steps2D,
      context: {
        analysisMode: '2D',
        calibration: {
          active: true,
          pointA: { x: 0, y: 0 },
          pointB: { x: 300, y: 0 },
          realLength: 1.0,
          unit: 'm',
          scale: 300,
          pixelsPerMeter: 300,
          locked: true,
          visible: true,
          lensDistortionCalibrated: true,
          lensDistortion: { enabled: true, k1: -0.02, k2: 0.001 },
        },
        fps: 60,
      },
    });
    expect(calReport.lensDistortionNotice).toBeNull();
    const calLensRow = calReport.budgetBreakdown.find((r) => r.category === 'distortion');
    expect(calLensRow!.standardUncertainty).toBe(0);
  });

  it('10. Micro-Displacement Regime (S < 0.10 m): suppresses NRMSE %, grades by absolute U_95.45, emits N/A (Micro-Displacement Regime) across CSV/SVG/Report', async () => {
    const { evaluateModeMetrologyReport } = await import('../src/utils/metrologyErrorEngine');

    const microSteps: PointStep[] = Array.from({ length: 20 }, (_, i) => ({
      frame: i,
      time: i / 100,
      px: 500 + i * 2,
      py: 500 + i * 1,
      x: i * 0.002, // Total span ~ 0.04 m (< 0.10 m threshold)
      y: i * 0.001,
      vx: 0.2,
      vy: 0.1,
      v: 0.2236,
    }));

    const microCal: any = {
      active: true,
      pointA: { x: 0, y: 0 },
      pointB: { x: 1000, y: 0 },
      realLength: 1.0,
      unit: 'm',
      scale: 1000,
      pixelsPerMeter: 1000,
      locked: true,
      visible: true,
      lensDistortionCalibrated: true,
    };

    const microReport = evaluateModeMetrologyReport({
      steps: microSteps,
      context: {
        analysisMode: '2D',
        calibration: microCal,
        fps: 100,
      },
    });

    expect(microReport.isMicroDisplacementRegime).toBe(true);
    expect(microReport.spanNormalizedNrmsePct).toBeNull();
    expect(microReport.expandedU9545Meters).toBeLessThanOrEqual(0.002); // <= 2.0 mm -> Grade A
    expect(microReport.grade).toBe('A');

    const microTrack: Track = {
      id: 'trk-micro',
      name: 'Micro_Vib_Test',
      color: '#2563EB',
      mass: 0.5,
      footprint: 'circle',
      visible: true,
      showVectors: false,
      showTrails: true,
      showLabels: true,
      steps: microSteps,
    };

    const csv = buildCertifiedDefenseTelemetryCSV(
      microTrack,
      { startFrame: 0, endFrame: 19, stepSize: 1, fps: 100 },
      '2D',
      { ...DEFAULT_GRAPH_CONFIG, varY: 'y' },
      'standard',
      's',
      undefined,
      undefined,
      microCal
    );
    expect(csv).toContain('N/A (Micro-Displacement Regime)');
    expect(csv).not.toContain('M_wrt_L');
    expect(csv).not.toContain('vp-cg');

    const svg = renderPublicationPlotSVG(
      microTrack,
      { ...DEFAULT_GRAPH_CONFIG, varY: 'y' },
      undefined,
      'publication-light',
      undefined,
      undefined,
      '2d',
      { calibration: microCal, fps: 100 }
    );
    expect(svg).toContain('N/A (Micro-Displacement Regime)');
    expect(svg).not.toContain('M_wrt_L');
    expect(svg).not.toContain('vp-cg');
  });

  it('11. Monocular 6-DOF Split Translational (mm) & Rotational (deg) Grading and Grade C Downgrade on Occlusion > 10% or Angular 1-Sigma > 1.5 deg', async () => {
    const { evaluateModeMetrologyReport } = await import('../src/utils/metrologyErrorEngine');

    // Clean 6-DOF store separation sequence
    const clean6Dof: PointStep[] = Array.from({ length: 20 }, (_, i) => ({
      frame: i,
      time: i / 500,
      px: 400 + i * 5,
      py: 300 + i * 8,
      x: i * 0.08,
      y: 0.02 * i,
      z: i * 0.06,
      rollDeg: i * 0.5,
      pitch: -i * 0.8,
      yaw: i * 0.3,
      sigmaX: 0.0012,
      sigmaY: 0.0012,
      sigmaZ: 0.0015,
      sigmaRoll: 0.12,
      sigmaPitch: 0.1,
      sigmaYaw: 0.12,
      reprojectionRMSE: 0.28,
      visibleMarkerCountM: 8,
      valid: true,
    }));

    const cleanReport = evaluateModeMetrologyReport({
      steps: clean6Dof,
      context: { analysisMode: '6DOF', fps: 500 },
    });
    expect(cleanReport.translationalReport).toBeDefined();
    expect(cleanReport.rotationalReport).toBeDefined();
    expect(cleanReport.rotationalReport!.budgetBreakdown.length).toBeGreaterThanOrEqual(2);
    expect(cleanReport.grade).toBe('A');

    // Occluded / poor attitude 6-DOF sequence (> 10% invalid frames & sigmaPitch > 1.5 deg) -> MUST downgrade to Grade C
    const degraded6Dof: PointStep[] = clean6Dof.map((s, idx) => ({
      ...s,
      valid: idx < 4 ? false : true, // 20% occlusion (> 10%)
      sigmaPitch: 2.1, // > 1.5 deg
    }));

    const degradedReport = evaluateModeMetrologyReport({
      steps: degraded6Dof,
      context: { analysisMode: '6DOF', fps: 500 },
    });
    expect(degradedReport.grade).toBe('C');
    expect(degradedReport.rotationalReport!.grade).toBe('C');
    expect(degradedReport.gradeGateReasons.length).toBeGreaterThan(0);
  });

  it('12. Rig-Aware Gravity Axis Binding (orthogonal-front-side uses Y even under NED_Z_DOWN), Leak-Free 3D Report Narrative, & 7-Column Table 3.1 PDF Build', async () => {
    const {
      resolvePhysicalGravityAxis,
      buildReportNarrativePackage,
      createDefaultDefenseReportConfig,
    } = await import('../src/utils/reportNarrativeBuilder');
    const { buildDefenseTechnicalPdfBytes } = await import('../src/utils/generatePdfReport');

    // Front+Side Orthogonal 3D rig MUST bind gravity strictly to Y even when global graphConfig has NED_Z_DOWN
    const gravOrthoFrontSide = resolvePhysicalGravityAxis({
      analysisMode: '3D',
      triangulation: {
        method: 'orthogonal-front-side',
        pixelsPerMeterCam1: 400,
        pixelsPerMeterCam2: 400,
        originCam1: { x: 0, y: 0 },
        originCam2: { x: 0, y: 0 },
        baselineMeters: 2.0,
        convergenceAngleDeg: 90,
        calibrated: true,
        meanResidualMeters: 0.0005,
      },
      coordConvention: 'NED_Z_DOWN',
    });
    expect(gravOrthoFrontSide.axis).toBe('Y');

    // Monocular 6-DOF under NED_Z_DOWN binds gravity to Z
    const grav6DofNed = resolvePhysicalGravityAxis({
      analysisMode: '6DOF',
      coordConvention: 'NED_Z_DOWN',
    });
    expect(grav6DofNed.axis).toBe('Z');

    // Build full 3D Stereo narrative & PDF — verify 7 GUM columns, zero GRADE C - GRADE C duplication, zero M_wrt_L / RCC 253 leaks
    const steps3D: PointStep[] = Array.from({ length: 24 }, (_, i) => {
      const t = i / 30;
      return {
        frame: i,
        time: t,
        eventTimeSec: t,
        px: 200 + i * 20,
        py: 300 + i * 10,
        x: i * 0.08,
        y: 1.5 - 0.5 * 9.80665 * t * t * 0.2,
        z: 0.04 * i,
        vx: 2.4,
        vy: -1.96 * t,
        vz: 1.2,
        v: Math.hypot(2.4, -1.96 * t, 1.2),
        ax: 0,
        ay: -9.8,
        az: 0,
        a: 9.8,
        reprojErrorPx: 0.16,
        triangulationSkewMm: 0.55,
      };
    });

    const track3D: Track = {
      id: 'trk-3d-clean',
      name: 'Mass A',
      color: '#2563EB',
      mass: 2.5,
      footprint: 'circle',
      visible: true,
      showVectors: true,
      showTrails: true,
      showLabels: true,
      steps: steps3D,
    };

    const tri3D: any = {
      method: 'convergent-stereo',
      calibrationMode: 'empirical_measured',
      calibrated: true,
      pixelsPerMeterCam1: 400,
      pixelsPerMeterCam2: 400,
      originCam1: { x: 0, y: 0 },
      originCam2: { x: 0, y: 0 },
      baselineMeters: 2.2,
      convergenceAngleDeg: 52,
      meanResidualMeters: 0.00055,
      fpsCam1: 30,
      fpsCam2: 30,
      dltCam1: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      dltCam2: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    };

    const cal3D: any = {
      active: true,
      pointA: { x: 0, y: 0 },
      pointB: { x: 400, y: 0 },
      realLength: 1.0,
      unit: 'm',
      scale: 400,
      pixelsPerMeter: 400,
      locked: true,
      visible: true,
    };

    const axes3D: any = {
      origin: { x: 0, y: 0 },
      angle: 0,
      visible: true,
      locked: false,
      gridVisible: false,
    };

    const clip3D: any = {
      startFrame: 0,
      endFrame: 23,
      stepSize: 1,
      fps: 30,
      startTime: 0,
      frameDt: 1 / 30,
      dt: 1 / 30,
      totalFrames: 24,
    };

    const narrative = buildReportNarrativePackage({
      track: track3D,
      clip: clip3D,
      calibration: cal3D,
      axes: axes3D,
      analysisMode: '3D',
      triangulation: tri3D,
      graphConfig: { ...DEFAULT_GRAPH_CONFIG, varY: 'roll', coordConvention: 'NED_Z_DOWN' },
    });

    expect(narrative.errorReport.metrologyGrade).toBe('A');
    expect(narrative.section1VerdictBanner).not.toMatch(/GRADE [ABC]\s*-\s*GRADE [ABC]/i);
    expect(narrative.section1VerdictBanner).not.toMatch(/RCC 253|ITTC/i);
    expect(narrative.section3ErrorBudgetParagraph).toContain('NABL-141');
    expect(narrative.section3ErrorBudgetParagraph).toContain('k_95.45');
    expect(narrative.section3BudgetRows.length).toBeGreaterThanOrEqual(4);
    expect(narrative.section3BudgetRows[0].length).toBe(7); // 7 NABL-141 GUM columns

    // Ensure 3D narrative never leaks M_wrt_L or vp-cg
    const joinedNarrative = [
      ...narrative.section1Paragraphs,
      narrative.section1VerdictBanner,
      narrative.section2Paragraph,
      narrative.section3CalibrationParagraph,
      narrative.section3ErrorBudgetParagraph,
      narrative.section4KinematicsParagraph,
    ].join('\n');
    expect(joinedNarrative).not.toContain('M_wrt_L');
    expect(joinedNarrative).not.toContain('vp-cg');
    expect(joinedNarrative).not.toContain('Catmull-Rom');
    expect(joinedNarrative).not.toContain('RCC 253');

    // Build actual PDF bytes cleanly without WinAnsi errors
    const pdfRes = await buildDefenseTechnicalPdfBytes({
      config: createDefaultDefenseReportConfig(track3D.name),
      track: track3D,
      clip: clip3D,
      calibration: cal3D,
      axes: axes3D,
      analysisMode: '3D',
      triangulation: tri3D,
      graphConfig: { ...DEFAULT_GRAPH_CONFIG, varY: 'roll', coordConvention: 'NED_Z_DOWN' },
    });
    expect(pdfRes.pdfBytes.byteLength).toBeGreaterThan(2000);
    expect(pdfRes.pageCount).toBeGreaterThanOrEqual(2);
  });
});

