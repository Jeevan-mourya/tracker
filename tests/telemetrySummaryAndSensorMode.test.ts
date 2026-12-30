import { describe, expect, it } from 'vitest';
import type { GraphConfig, PointStep, Track } from '../src/types';
import { computeKinematics } from '../src/utils/physics';
import {
  DEFAULT_GRAPH_CONFIG,
  applyReleaseFromRestBoundary,
  deriveSixChannelSeries,
  prepareTaredAndConditionedSteps,
} from '../src/utils/sixChannelGraphing';
import {
  computeOfficialParameterSummary,
  formatOfficialParameterSummaryTSV,
} from '../src/utils/telemetryParametersSummary';
import { buildReportNarrativePackage } from '../src/utils/reportNarrativeBuilder';
import { buildCertifiedDefenseTelemetryCSV } from '../src/components/TableView';

/**
 * Generates a realistic missile/store vertical free-fall drop test starting from rest
 * at an offset world coordinate (x0 = 0.30 m, y0 = 2.40 m) and offset video timestamp
 * (t0 = 1.25 s) — reproducing the exact 0.3 m / ~1.2 m/s initial offset reported in drop tests.
 */
function buildOffsetFreeFallTrack(numFrames = 16, dt = 0.05): Track {
  const g = 9.80665;
  const x0 = 0.3;
  const y0 = 2.4;
  const t0 = 1.25;

  const rawSteps: PointStep[] = [];
  for (let i = 0; i < numFrames; i++) {
    const tau = i * dt;
    const y = y0 - 0.5 * g * tau * tau;
    rawSteps.push({
      frame: 100 + i,
      time: t0 + tau,
      px: 300,
      py: 200 + i * 10,
      x: x0,
      y,
    });
  }

  const steps = computeKinematics(rawSteps, 5.0);
  return {
    id: 'trk-drop-01',
    name: 'Missile Store Drop A',
    color: '#2563EB',
    mass: 5.0,
    steps,
    visible: true,
    showVelocity: true,
    showAcceleration: false,
    showTrail: true,
  };
}

describe('Drop-test origin tare, v(t0)=0 release boundary, and official parameter summary', () => {
  it('eliminates initial forward-difference velocity offset at t0 when releaseFromRestAtT0 is enabled without mutating interior frames', () => {
    const track = buildOffsetFreeFallTrack(16, 0.05);

    // Without release-from-rest boundary, forward difference at t0 produces ~0.5*g*dt (~0.245 m/s)
    expect(track.steps[0].v).toBeGreaterThan(0.2);

    const bounded = applyReleaseFromRestBoundary(track.steps, track.steps[0].frame, 343.21);
    expect(bounded[0].vx).toBe(0);
    expect(bounded[0].vy).toBe(0);
    expect(bounded[0].v).toBe(0);
    expect(bounded[0].machNumber).toBe(0);
    expect(bounded[0].kineticEnergy).toBe(0);

    // Interior and terminal samples remain completely untouched
    expect(bounded[5].v).toBeCloseTo(track.steps[5].v ?? 0, 8);
    expect(bounded[15].v).toBeCloseTo(track.steps[15].v ?? 0, 8);

    // Forward acceleration at t0 stays physically near 1g
    expect(Math.abs(bounded[0].ay ?? 0)).toBeGreaterThan(8.5);
    expect(Math.abs(bounded[0].ay ?? 0)).toBeLessThan(11.0);
  });

  it('tares position and time to (0,0,0) at t0 and syncs deriveSixChannelSeries velocity to 0 m/s', () => {
    const track = buildOffsetFreeFallTrack(16, 0.05);
    const cfg: GraphConfig = {
      ...DEFAULT_GRAPH_CONFIG,
      varX: 't',
      varY: 'v',
      relativeToOrigin: true,
      useRelativeTime: true,
      releaseFromRestAtT0: true,
      plotStyleMode: 'sensor',
    };

    const prepared = prepareTaredAndConditionedSteps(track.steps, cfg, 343.21);
    expect(prepared.origin.x0).toBeCloseTo(0.3, 6);
    expect(prepared.origin.y0).toBeCloseTo(2.4, 6);
    expect(prepared.origin.t0).toBeCloseTo(1.25, 6);
    expect(prepared.steps[0].v).toBe(0);

    const speedSeries = deriveSixChannelSeries(track.steps, cfg, true);
    expect(speedSeries.points[0].xVal).toBeCloseTo(0, 6);
    expect(speedSeries.points[0].ySigned).toBeCloseTo(0, 6);
    expect(speedSeries.points[speedSeries.points.length - 1].ySigned ?? 0).toBeGreaterThan(6.5);

    const posSeries = deriveSixChannelSeries(
      track.steps,
      { ...cfg, varY: 'y' },
      true
    );
    expect(posSeries.points[0].xVal).toBeCloseTo(0, 6);
    expect(posSeries.points[0].ySigned).toBeCloseTo(0, 6);
  });

  it('computes accurate Official Parameter Summary and TSV matching flight-test kinematics', () => {
    const track = buildOffsetFreeFallTrack(16, 0.05);
    const cfg: GraphConfig = {
      ...DEFAULT_GRAPH_CONFIG,
      relativeToOrigin: true,
      useRelativeTime: true,
      releaseFromRestAtT0: true,
    };

    const summary = computeOfficialParameterSummary({
      track,
      graphConfig: cfg,
      analysisMode: '2D',
      soundSpeedMps: 343.21,
    });

    expect(summary).not.toBeNull();
    if (!summary) return;

    const totalT = 15 * 0.05; // 0.75 s
    const expectedDrop = 0.5 * 9.80665 * totalT * totalT;

    expect(summary.originTareActive).toBe(true);
    expect(summary.releaseFromRestActive).toBe(true);
    expect(summary.durationSec).toBeCloseTo(totalT, 5);
    expect(summary.releaseSpeedMps).toBe(0);
    expect(summary.dropHeightM).toBeCloseTo(expectedDrop, 4);
    expect(summary.netDisplacementM).toBeCloseTo(expectedDrop, 4);
    expect(summary.pathLengthM).toBeCloseTo(expectedDrop, 4);
    expect(summary.peakSpeedMps).toBeGreaterThan(6.8);
    expect(summary.meanSpeedMps).toBeGreaterThan(3.0);
    expect(summary.meanSpeedMps).toBeLessThan(summary.peakSpeedMps);
    expect(summary.peakGForce).toBeCloseTo(1.0, 1);

    const speedRow = summary.rows.find((r) => r.id === 'v');
    expect(speedRow).toBeDefined();
    expect(speedRow?.highlight).toBe(true);
    expect(speedRow?.initial).toBe(0);
    expect(speedRow?.mean).toBeCloseTo(summary.meanSpeedMps, 6);

    const yRow = summary.rows.find((r) => r.id === 'y');
    expect(yRow?.initial).toBeCloseTo(0, 6);

    const tsv = formatOfficialParameterSummaryTSV(summary);
    expect(tsv).toContain('Parameter\tUnit\tRelease (t0)\tMean\tMin\tMin @ t(s)\tPeak\tPeak @ t(s)\tTerminal (t_end)\tNet Delta');
    expect(tsv).toContain('Total Speed |v|');
    expect(tsv).toContain('Release v(t0)=0 Boundary: ON');
  });

  it('synchronizes PDF Narrative Tables (4.1 & 4.2) and Certified CSV with origin tare and v(t0)=0', () => {
    const track = buildOffsetFreeFallTrack(16, 0.05);
    const cfg: GraphConfig = {
      ...DEFAULT_GRAPH_CONFIG,
      relativeToOrigin: true,
      useRelativeTime: true,
      releaseFromRestAtT0: true,
    };

    const summary = computeOfficialParameterSummary({
      track,
      graphConfig: cfg,
      analysisMode: '2D',
      soundSpeedMps: 343.21,
    });
    expect(summary).not.toBeNull();

    const narrative = buildReportNarrativePackage({
      track,
      allTracks: [track],
      analysisMode: '2D',
      clip: { startFrame: 100, stepSize: 1, endFrame: 115, fps: 20 },
      calibration: {
        pointA: { x: 0, y: 0 },
        pointB: { x: 100, y: 0 },
        worldLength: 1.0,
        pixelsPerMeter: 100,
        visible: true,
        scale: 100,
      },
      axes: {
        origin: { x: 0, y: 0 },
        angle: 0,
        visible: true,
      },
      graphConfig: cfg,
    });

    const releaseRow = narrative.section4DropTestRows.find(
      (r) => r[0] === 'Initial Release Velocity (t0)'
    );
    const meanRow = narrative.section4DropTestRows.find(
      (r) => r[0] === 'Mean Resultant Velocity (Overall)'
    );
    const tareRow = narrative.section4DropTestRows.find(
      (r) => r[0] === 'Reference Origin Tare & Release Boundary'
    );

    expect(releaseRow?.[1]).toContain('0.000 m/s');
    expect(meanRow?.[1]).toContain(`${summary!.meanSpeedMps.toFixed(3)} m/s`);
    expect(tareRow?.[1]).toContain('Stationary Release Enforced');

    // Table 4.1 [Channel, Min, Max, Mean, Span]: tared ΔY runs from 0.0000 m (Max at t0) to -2.7581 m (Min)
    const yStatRow = narrative.section4SummaryRows.find((r) => r[0].includes('Y '));
    expect(yStatRow?.[2]).toBe('0.0000');
    expect(Number(yStatRow?.[1])).toBeCloseTo(-summary!.dropHeightM, 3);

    const csv = buildCertifiedDefenseTelemetryCSV(
      track,
      { startFrame: 100, stepSize: 1, endFrame: 115, fps: 20 },
      '2D',
      cfg,
      'defense'
    );
    expect(csv).toContain('Release-From-Rest Boundary Condition: ACTIVE (v(t0) = 0.0000 m/s');
  });
});
