import { describe, expect, it } from 'vitest';
import type {
  CameraObservationStep,
  ClipSettings,
  Track,
  TriangulationConfig,
} from '../src/types';
import { resolveMetrologyStandardsProfile } from '../src/config/metrologyStandardsProfile';
import {
  appendAuditTrailEntry,
  verifyAuditTrailIntegrity,
  type AuditTrailEntry,
} from '../src/utils/auditTrail';
import {
  DEFAULT_GRAPH_CONFIG,
  deriveSixChannelSeries,
} from '../src/utils/sixChannelGraphing';
import { commitStereoSyncState } from '../src/utils/stereoAnchorCommit';
import {
  computeEventTimeSpanInfo,
  mapEventTimeToCameraFrames,
} from '../src/utils/stereoSync';

function buildFixture(fpsCam1 = 100, fpsCam2 = 100): {
  clipCam1: ClipSettings;
  triangulation: TriangulationConfig;
  track: Track;
} {
  const clipCam1: ClipSettings = {
    startFrame: 0,
    endFrame: 29,
    stepSize: 1,
    fps: fpsCam1,
    startTime: 0,
    totalFrames: 30,
    frameDt: 1 / fpsCam1,
    dt: 1 / fpsCam1,
    initialized: true,
    userTrimmed: false,
  };

  const clipCam2: ClipSettings = {
    startFrame: 0,
    endFrame: 59,
    stepSize: 1,
    fps: fpsCam2,
    startTime: 0,
    totalFrames: 60,
    frameDt: 1 / fpsCam2,
    dt: 1 / fpsCam2,
    initialized: true,
    userTrimmed: false,
  };

  const pxPerMeter = 200;
  const origin1 = { x: 100, y: 400 };
  const origin2 = { x: 100, y: 400 };

  // True physical motion parameterized by physical event time tau (where F1=4 <-> F2=28 is tau=0)
  // x(tau) = 0.20 + 2.5 * tau, y(tau) = 1.20 - 0.5 * 9.81 * tau^2, z(tau) = 0.15 + 1.2 * tau
  const stepsCam1: CameraObservationStep[] = [];
  for (let f1 = 0; f1 <= 19; f1++) {
    const tau = (f1 - 4) / fpsCam1;
    const x = 0.2 + 2.5 * tau;
    const y = 1.2 - 0.5 * 9.81 * tau * tau;
    stepsCam1.push({
      frame: f1,
      px: origin1.x + x * pxPerMeter,
      py: origin1.y - y * pxPerMeter,
    });
  }

  const stepsCam2: CameraObservationStep[] = [];
  for (let f2 = 20; f2 <= 50; f2++) {
    const tau = (f2 - 28) / fpsCam2;
    const z = 0.15 + 1.2 * tau;
    const y = 1.2 - 0.5 * 9.81 * tau * tau;
    stepsCam2.push({
      frame: f2,
      px: origin2.x + z * pxPerMeter,
      py: origin2.y - y * pxPerMeter,
    });
  }

  const triangulation: TriangulationConfig = {
    method: 'orthogonal-front-side',
    calibrationMode: 'synthetic_demo',
    pixelsPerMeterCam1: pxPerMeter,
    pixelsPerMeterCam2: pxPerMeter,
    originCam1: origin1,
    originCam2: origin2,
    baselineMeters: 3.0,
    convergenceAngleDeg: 90,
    calibrated: true,
    meanResidualMeters: 0.002,
    fpsCam1,
    fpsCam2,
    clipCam2,
    syncConfig: {
      anchorFrameCam1: 0,
      anchorFrameCam2: 20,
      fpsCam1,
      fpsCam2,
      toleranceSec: 0.005,
      playbackMaster: 'both',
      syncMode: 'exact-fps',
    },
  };

  const track: Track = {
    id: 'trk-stereo-1',
    name: 'Store A (Stereo)',
    color: '#2563EB',
    mass: 1.5,
    footprint: 'circle',
    steps: [],
    stepsCam1,
    stepsCam2,
    visible: true,
    showVectors: true,
    showTrails: true,
    showLabels: true,
  };

  return { clipCam1, triangulation, track };
}

describe('Live Set Anchor End-to-End Commit, Plot Tare, Metrology Report & IST Audit Trail', () => {
  it('immediately re-fuses tracks, preserves raw streams, shifts F#4<->F#28 to tau=0 with negative pre-trigger times, refreshes Plot + NABL-141 report, and appends ANCHOR_SYNC audit entry on a single commit cycle', () => {
    const fps = 100;
    const profile = resolveMetrologyStandardsProfile('NABL141_DEFAULT');
    const { clipCam1, triangulation, track } = buildFixture(fps, fps);

    // Snapshot raw camera observations before any commit to verify zero mutation
    const rawCam1Snapshot = JSON.parse(JSON.stringify(track.stepsCam1));
    const rawCam2Snapshot = JSON.parse(JSON.stringify(track.stepsCam2));

    // Initial state at anchor (0, 20)
    const initialCommit = commitStereoSyncState({
      prevTracks: [track],
      prevClip: clipCam1,
      prevTriangulation: triangulation,
      analysisMode: '3D',
      activeTrackId: track.id,
      reasonLabel: 'Initial Stereo Fusion',
      metrologyProfile: profile,
      thermalScaleFactor: 1.0,
    });

    const prevTrack = initialCommit.nextTracks[0];
    const prevTri = initialCommit.mergedTriangulation;
    expect(prevTrack.steps.length).toBeGreaterThan(0);

    const plotBefore = deriveSixChannelSeries(
      prevTrack.steps,
      { ...DEFAULT_GRAPH_CONFIG, varY: 'y', varX: 't', useRelativeTime: true, referenceFrameT0: null },
      true,
      {
        analysisMode: '3d_stereo',
        fps,
        triangulation: prevTri,
        profile,
      }
    );

    let auditTrail: AuditTrailEntry[] = [];

    // Trigger unified Set Anchor commit to (4, 28) — exact same pipeline as App.tsx commitStereoSyncAndRefuse
    const anchorCommit = commitStereoSyncState({
      prevTracks: initialCommit.nextTracks,
      prevClip: initialCommit.nextClip,
      prevTriangulation: prevTri,
      analysisMode: '3D',
      activeTrackId: track.id,
      nextTriangulation: {
        syncConfig: {
          ...prevTri.syncConfig!,
          anchorFrameCam1: 4,
          anchorFrameCam2: 28,
          fpsCam1: fps,
          fpsCam2: fps,
        },
      },
      reasonLabel: 'Set Anchor to Current (4 <-> 28)',
      metrologyProfile: profile,
      thermalScaleFactor: 1.0,
    });

    const nextTrack = anchorCommit.nextTracks[0];
    const nextTri = anchorCommit.mergedTriangulation;

    // Append IST audit trail entry using the exact commit payload
    auditTrail = appendAuditTrailEntry(auditTrail, {
      analystId: 'Range Safety Officer',
      category: anchorCommit.auditCategory,
      summary: anchorCommit.auditSummary,
      statePayload: anchorCommit.auditDetails,
      now: () => new Date('2026-11-25T10:00:00.000Z'),
    });

    // (a) Raw stepsCam1 [0..19] & stepsCam2 [20..50] counts and coordinates 100% preserved & unmutated
    expect(nextTrack.stepsCam1).toHaveLength(20);
    expect(nextTrack.stepsCam2).toHaveLength(31);
    expect(nextTrack.stepsCam1).toEqual(rawCam1Snapshot);
    expect(nextTrack.stepsCam2).toEqual(rawCam2Snapshot);
    expect(nextTrack).not.toBe(prevTrack);
    expect(nextTrack.steps).not.toBe(prevTrack.steps);
    expect(anchorCommit.cam1Touched).toBe(false);
    expect(anchorCommit.nextClip.userTrimmed).toBe(false);

    // (b) F#4 <-> F#28 becomes exact eventTimeSec === 0.000
    const anchorStep = nextTrack.steps.find(
      (s) => s.sourceCam1Frame === 4 && s.sourceCam2Frame === 28
    );
    expect(anchorStep).toBeDefined();
    expect(anchorStep!.eventTimeSec).toBeCloseTo(0.0, 9);
    expect(anchorStep!.time).toBeCloseTo(0.0, 9);
    expect(anchorStep!.rejected).not.toBe(true);
    expect(anchorStep!.x).toBeCloseTo(0.2, 3);
    expect(anchorStep!.y).toBeCloseTo(1.2, 3);
    expect(anchorStep!.z).toBeCloseTo(0.15, 3);

    // (c) Pre-trigger steps F#0..3 carry exact negative eventTimeSec < 0
    for (let f1 = 0; f1 <= 3; f1++) {
      const preStep = nextTrack.steps.find((s) => s.sourceCam1Frame === f1);
      expect(preStep).toBeDefined();
      const expectedTau = (f1 - 4) / fps;
      expect(preStep!.eventTimeSec).toBeCloseTo(expectedTau, 9);
      expect(preStep!.eventTimeSec!).toBeLessThan(0);
      expect(preStep!.sourceCam2Frame).toBe(24 + f1);
    }

    // (d) Derived 6-channel plot series & NABL-141 metrology error reports update immediately with fresh object refs
    // Verify BOTH default (referenceFrameT0: null) AND anchor-synced (referenceFrameT0: 4) configs
    const plotAfterDefaultT0 = deriveSixChannelSeries(
      nextTrack.steps,
      { ...DEFAULT_GRAPH_CONFIG, varY: 'y', varX: 't', useRelativeTime: true, referenceFrameT0: null },
      true,
      {
        analysisMode: '3d_stereo',
        fps,
        triangulation: nextTri,
        profile,
      }
    );

    const plotAfterSyncedT0 = deriveSixChannelSeries(
      nextTrack.steps,
      { ...DEFAULT_GRAPH_CONFIG, varY: 'y', varX: 't', useRelativeTime: true, referenceFrameT0: 4 },
      true,
      {
        analysisMode: '3d_stereo',
        fps,
        triangulation: nextTri,
        profile,
      }
    );

    for (const plotAfter of [plotAfterDefaultT0, plotAfterSyncedT0]) {
      expect(plotAfter.panel1ErrorReport).not.toBe(plotBefore.panel1ErrorReport);
      expect(plotAfter.panel2ErrorReport).not.toBe(plotBefore.panel2ErrorReport);
      expect(plotAfter.referenceStep?.frame).toBe(4);
      expect(plotAfter.referenceStep?.eventTimeSec).toBeCloseTo(0.0, 9);

      const anchorPlotPt = plotAfter.points.find((p) => p.frame === 4 && p.observationStatus === 'observed');
      expect(anchorPlotPt).toBeDefined();
      expect(anchorPlotPt!.plotTime).toBeCloseTo(0.0, 6);
      expect(anchorPlotPt!.xVal).toBeCloseTo(0.0, 6);

      for (let f1 = 0; f1 <= 3; f1++) {
        const preStep = nextTrack.steps.find(
          (s) => !s.isMonocularOnly && s.sourceCam1Frame === f1
        );
        expect(preStep).toBeDefined();
        const prePt = plotAfter.points.find((p) => p.stepKey === preStep!.stepKey);
        expect(prePt).toBeDefined();
        expect(prePt!.observationStatus).toBe('observed');
        expect(prePt!.plotTime).toBeCloseTo((f1 - 4) / fps, 6);
        expect(prePt!.plotTime!).toBeLessThan(0);
        expect(prePt!.xVal!).toBeLessThan(0);
      }

      // Metric parity improves dramatically once F#4 <-> F#28 aligns the true shared Y trajectory
      expect(nextTri.metricParity?.sharedAxisRmsMm ?? 999).toBeLessThan(0.5);
      expect(nextTri.metricParity?.sharedAxisRmsMm ?? 999).toBeLessThan(
        prevTri.metricParity?.sharedAxisRmsMm ?? 0
      );
      expect(plotAfter.panel1ErrorReport.metrologyGrade).toBeDefined();
      expect(Number.isFinite(plotAfter.panel1ErrorReport.expandedUncertaintyAbs)).toBe(true);
      expect(Number.isFinite(plotAfter.panel1ErrorReport.coverageFactorK)).toBe(true);
    }

    // Verify Master Event-Time Clock at tau = 0 locks both viewports directly on (4, 28)
    const spanInfo = computeEventTimeSpanInfo(
      anchorCommit.nextClip,
      nextTri.clipCam2!,
      'exact-fps',
      { anchorFrameCam1: 4, anchorFrameCam2: 28 }
    );
    expect(spanInfo.minTauSec).toBeLessThan(0);
    expect(spanInfo.maxTauSec).toBeGreaterThan(0);
    const mappedAtZero = mapEventTimeToCameraFrames(
      0,
      anchorCommit.nextClip,
      nextTri.clipCam2!,
      'exact-fps',
      0,
      { anchorFrameCam1: 4, anchorFrameCam2: 28 }
    );
    expect(mappedAtZero.frameCam1).toBe(4);
    expect(mappedAtZero.frameCam2).toBe(28);

    // (e) Exactly one ANCHOR_SYNC entry appended to IST audit trail with verified hash chain
    expect(anchorCommit.anchorChanged).toBe(true);
    expect(anchorCommit.auditCategory).toBe('ANCHOR_SYNC');
    expect(auditTrail).toHaveLength(1);
    expect(auditTrail[0].category).toBe('ANCHOR_SYNC');
    expect(auditTrail[0].summary).toContain('Cam1 F#4 <-> Cam2 F#28');
    expect(auditTrail[0].istTimestamp).toMatch(/\+05:30 \(IST\)$/);
    expect(verifyAuditTrailIntegrity(auditTrail).intact).toBe(true);
  });

  it('supports consecutive rapid anchor updates without stale closures and keeps interior anchor pinned at tau=0 in span-lock mode', () => {
    const fps = 100;
    const profile = resolveMetrologyStandardsProfile('NABL141_DEFAULT');
    const { clipCam1, triangulation, track } = buildFixture(fps, fps);

    const first = commitStereoSyncState({
      prevTracks: [track],
      prevClip: clipCam1,
      prevTriangulation: triangulation,
      analysisMode: '3D',
      activeTrackId: track.id,
      nextTriangulation: {
        syncConfig: {
          ...triangulation.syncConfig!,
          anchorFrameCam1: 4,
          anchorFrameCam2: 28,
          syncMode: 'span-lock',
        },
      },
      reasonLabel: 'Lock Span Anchor (4 <-> 28)',
      metrologyProfile: profile,
    });

    const anchorAtFirst = first.nextTracks[0].steps.find(
      (s) => s.sourceCam1Frame === 4 && s.sourceCam2Frame === 28
    );
    expect(anchorAtFirst).toBeDefined();
    expect(anchorAtFirst!.eventTimeSec).toBeCloseTo(0.0, 9);

    // Rapid second commit immediately chained onto first commit output
    const second = commitStereoSyncState({
      prevTracks: first.nextTracks,
      prevClip: first.nextClip,
      prevTriangulation: first.mergedTriangulation,
      analysisMode: '3D',
      activeTrackId: track.id,
      nextTriangulation: {
        syncConfig: {
          ...first.mergedTriangulation.syncConfig!,
          anchorFrameCam1: 7,
          anchorFrameCam2: 31,
          syncMode: 'exact-fps',
        },
      },
      reasonLabel: 'Re-lock Anchor (7 <-> 31)',
      metrologyProfile: profile,
    });

    expect(second.nextTracks[0]).not.toBe(first.nextTracks[0]);
    expect(second.nextTracks[0].stepsCam1).toHaveLength(20);
    expect(second.nextTracks[0].stepsCam2).toHaveLength(31);
    const anchorAtSecond = second.nextTracks[0].steps.find(
      (s) => s.sourceCam1Frame === 7 && s.sourceCam2Frame === 31
    );
    expect(anchorAtSecond).toBeDefined();
    expect(anchorAtSecond!.eventTimeSec).toBeCloseTo(0.0, 9);
    const f4AfterSecond = second.nextTracks[0].steps.find((s) => s.sourceCam1Frame === 4);
    expect(f4AfterSecond?.eventTimeSec).toBeCloseTo(-3 / fps, 9);
  });
});
