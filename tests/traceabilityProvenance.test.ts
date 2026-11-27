import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import {
  DEFAULT_AMBIENT_ENVIRONMENT,
  AmbientRangeEnvironment,
  MetrologicalTraceabilityRecord,
  computeAmbientPhysics,
  computeLocalSpeedOfSoundMps,
  createDefaultTraceabilityRecord,
  evaluateCertificateExpiry,
  evaluateThermalScaleCorrection,
} from '../src/utils/metrologicalTraceability';
import {
  canonicalJsonStringify,
  computeCanonicalObjectSha256Hex,
  computeFileSha256Hex,
  computeSha256Hex,
} from '../src/utils/provenanceHash';
import {
  appendAuditTrailEntry,
  formatIstTimestamp,
  verifyAuditTrailIntegrity,
} from '../src/utils/auditTrail';
import { NABL141_DEFAULT_PROFILE } from '../src/config/metrologyStandardsProfile';
import { computeKinematics } from '../src/utils/physics';
import { computeKinematics3D } from '../src/utils/triangulation';
import { velocityToMach } from '../src/utils/highSpeedCameras';
import { DEFAULT_GRAPH_CONFIG, conditionStepsForGraphing } from '../src/utils/sixChannelGraphing';
import { computeSeriesErrorAnalysis } from '../src/utils/metrologyErrorEngine';
import {
  buildDefenseTechnicalPdfBytes,
  computeTrackSummary,
} from '../src/utils/generatePdfReport';
import { createDefaultDefenseReportConfig } from '../src/utils/reportNarrativeBuilder';
import { buildCertifiedDefenseTelemetryCSV } from '../src/components/TableView';
import {
  serializeProject,
  validateAndParseProject,
} from '../src/utils/projectPersistence';
import { Calibration, ClipSettings, CoordinateAxes, PointStep, Track } from '../src/types';

function makeLinearTrack(speedMps: number = 34.3, count: number = 25, fps: number = 100): Track {
  const steps: PointStep[] = [];
  for (let i = 0; i < count; i++) {
    const t = i / fps;
    const x = speedMps * t;
    const y = 0.0;
    const z = 0.0;
    steps.push({
      frame: i,
      time: t,
      eventTimeSec: t,
      px: 100 + i * 20,
      py: 200,
      x,
      y,
      z,
      vx: speedMps,
      vy: 0,
      vz: 0,
      v: speedMps,
      ax: 0,
      ay: 0,
      az: 0,
      a: 0,
      valid: true,
    });
  }
  return {
    id: 'trk-batch2',
    name: 'Test Store A',
    color: '#2563EB',
    mass: 2.5,
    steps,
    visible: true,
  };
}

describe('Batch II — CSIR-NPL Traceability, Cramer (1993) Physics, SHA-256 Provenance & IST Audit Trail', () => {
  // =========================================================================
  // TEST 1: CRAMER (1993) SPEED OF SOUND & DYNAMIC MACH PROPAGATION
  // =========================================================================
  describe('1. Cramer (1993) / Davis (1992) Speed of Sound & Dynamic Mach Propagation', () => {
    it('matches reference moist-air speed of sound points within +/-0.05 m/s', () => {
      const aDry20 = computeLocalSpeedOfSoundMps({
        ambientTempC: 20.0,
        ambientPressureHpa: 1013.25,
        relativeHumidityPct: 0.0,
        tempUncertaintyHalfWidthC: 1.0,
      });
      const aHumid20 = computeLocalSpeedOfSoundMps({
        ambientTempC: 20.0,
        ambientPressureHpa: 1013.25,
        relativeHumidityPct: 50.0,
        tempUncertaintyHalfWidthC: 1.0,
      });
      const aHotHumid45 = computeLocalSpeedOfSoundMps({
        ambientTempC: 45.0,
        ambientPressureHpa: 1005.0,
        relativeHumidityPct: 60.0,
        tempUncertaintyHalfWidthC: 1.0,
      });
      const aColdHighAlt0 = computeLocalSpeedOfSoundMps({
        ambientTempC: 0.0,
        ambientPressureHpa: 700.0,
        relativeHumidityPct: 0.0,
        tempUncertaintyHalfWidthC: 1.0,
      });

      expect(Math.abs(aDry20 - 343.21)).toBeLessThanOrEqual(0.05);
      expect(Math.abs(aHumid20 - 343.83)).toBeLessThanOrEqual(0.05);
      expect(Math.abs(aHotHumid45 - 360.8)).toBeLessThanOrEqual(0.05);
      expect(Math.abs(aColdHighAlt0 - 331.3)).toBeLessThanOrEqual(0.05);
    });

    it('propagates dynamic local a(T, P, RH) across velocityToMach, 2D/3D kinematics, graphing, and track summary', () => {
      const hotEnv: AmbientRangeEnvironment = {
        ambientTempC: 45.0,
        ambientPressureHpa: 1005.0,
        relativeHumidityPct: 60.0,
        tempUncertaintyHalfWidthC: 1.0,
      };
      const aHot = computeLocalSpeedOfSoundMps(hotEnv);
      const aStd = computeLocalSpeedOfSoundMps(DEFAULT_AMBIENT_ENVIRONMENT);
      expect(aHot).toBeGreaterThan(360.7);

      const speed = 360.8;
      expect(velocityToMach(speed, hotEnv)).toBeCloseTo(speed / aHot, 6);
      expect(velocityToMach(speed, DEFAULT_AMBIENT_ENVIRONMENT)).toBeCloseTo(speed / aStd, 6);
      expect(velocityToMach(speed, hotEnv)).toBeLessThan(velocityToMach(speed, DEFAULT_AMBIENT_ENVIRONMENT));

      const rawTrack = makeLinearTrack(speed, 15, 100);
      const kin2D = computeKinematics(rawTrack.steps, rawTrack.mass, 9.81, aHot);
      const mid2D = kin2D[Math.floor(kin2D.length / 2)];
      expect(mid2D.machNumber).toBeCloseTo(speed / aHot, 3);

      const kin3D = computeKinematics3D(rawTrack.steps, rawTrack.mass, 9.81, aHot);
      const mid3D = kin3D[Math.floor(kin3D.length / 2)];
      expect(mid3D.machNumber).toBeCloseTo(speed / aHot, 3);

      const conditioned = conditionStepsForGraphing(
        rawTrack.steps,
        { type: 'raw', windowSize: 7, polyOrder: 2, cutoffHz: 45 },
        'M_wrt_L',
        undefined,
        aHot
      );
      expect(conditioned[5].machNumber).toBeCloseTo(speed / aHot, 3);

      const summaryHot = computeTrackSummary(rawTrack, 100, true, 'Y', aHot);
      const summaryStd = computeTrackSummary(rawTrack, 100, true, 'Y', aStd);
      expect(summaryHot?.machNumber).toBeCloseTo(Number((speed / aHot).toFixed(3)), 3);
      expect(summaryStd?.machNumber).toBeCloseTo(Number((speed / aStd).toFixed(3)), 3);
      expect(summaryHot!.machNumber!).toBeLessThan(summaryStd!.machNumber!);
    });
  });

  // =========================================================================
  // TEST 2: NON-MUTATING THERMAL CORRECTION, CSIR-NPL GUM ROWS & EXPIRY CAP
  // =========================================================================
  describe('2. Non-Mutating Thermal Scale Correction, CSIR-NPL GUM Budget & Expiry Guard', () => {
    it('evaluates +577.5 ppm on an Aluminum scale bar at 45 deg C without mutating L_0 across repeated calls', () => {
      const ambient45: AmbientRangeEnvironment = {
        ambientTempC: 45.0,
        ambientPressureHpa: 1013.25,
        relativeHumidityPct: 50.0,
        tempUncertaintyHalfWidthC: 2.0,
      };
      const traceability: MetrologicalTraceabilityRecord = {
        ...createDefaultTraceabilityRecord('2026-06-01'),
        nominalLengthM: 1.0,
        scaleBarMaterial: 'aluminum',
        calibrationDateIso: '2026-01-01',
        calibrationDueDateIso: '2027-01-01',
        testDateIso: '2026-06-01',
        expandedUncertaintyMm: 0.2,
        coverageFactorK: 2.0,
      };

      const nominalBefore = traceability.nominalLengthM;
      const eval1 = evaluateThermalScaleCorrection({
        nominalLengthM: traceability.nominalLengthM,
        ambientTempC: ambient45.ambientTempC,
        scaleBarMaterial: traceability.scaleBarMaterial,
        profile: NABL141_DEFAULT_PROFILE,
        stickPixelLength: 500,
      });
      const eval2 = evaluateThermalScaleCorrection({
        nominalLengthM: traceability.nominalLengthM,
        ambientTempC: ambient45.ambientTempC,
        scaleBarMaterial: traceability.scaleBarMaterial,
        profile: NABL141_DEFAULT_PROFILE,
        stickPixelLength: 500,
      });

      // +23.1e-6 * (45 - 20) = +577.5 ppm -> factor = 1.0005775
      expect(eval1.thermalCorrectionPpm).toBeCloseTo(577.5, 4);
      expect(eval1.thermalScaleFactor).toBeCloseTo(1.0005775, 7);
      expect(eval1.effectiveLengthM).toBeCloseTo(1.0005775, 7);
      expect(eval1.effectivePxPerMeter).toBeCloseTo(500 / 1.0005775, 6);

      // Non-mutating invariant: L_0 unchanged and repeated evaluations never compound gamma_th^2
      expect(traceability.nominalLengthM).toBe(nominalBefore);
      expect(eval2.effectiveLengthM).toBe(eval1.effectiveLengthM);
      expect(eval2.thermalScaleFactor).toBe(eval1.thermalScaleFactor);

      const phys = computeAmbientPhysics({
        ambient: ambient45,
        traceability,
        profile: NABL141_DEFAULT_PROFILE,
      });
      // u_dT = (23.1e-6 * 2.0 * 1000) / sqrt(3) mm/m
      expect(phys.residualThermalStdUncertaintyMmPerM).toBeCloseTo(
        (23.1e-6 * 2.0 * 1000) / Math.sqrt(3),
        7
      );
    });

    it('injects CSIR-NPL Type B Normal and thermal residual Type B Rectangular GUM rows and caps expired certs at Grade B', () => {
      const steps: PointStep[] = [];
      for (let i = 0; i < 30; i++) {
        const t = i / 100;
        steps.push({
          frame: i,
          time: t,
          eventTimeSec: t,
          px: 100 + i * 20,
          py: 100 + i * 10,
          x: i * 0.1,
          y: i * 0.05,
          valid: true,
        });
      }
      const calibration: Calibration = {
        pointA: { x: 0, y: 0 },
        pointB: { x: 1000, y: 0 },
        realLength: 1.0,
        unit: 'm',
        visible: true,
        lensCalibrated: true,
      };
      const ambient45: AmbientRangeEnvironment = {
        ambientTempC: 45.0,
        ambientPressureHpa: 1013.25,
        relativeHumidityPct: 40.0,
        tempUncertaintyHalfWidthC: 2.0,
      };
      const validCert: MetrologicalTraceabilityRecord = {
        ...createDefaultTraceabilityRecord('2026-06-01'),
        nominalLengthM: 1.0,
        scaleBarMaterial: 'aluminum',
        calibrationDateIso: '2026-01-01',
        calibrationDueDateIso: '2027-01-01',
        testDateIso: '2026-06-01',
        expandedUncertaintyMm: 0.2,
        coverageFactorK: 2.0,
      };
      const expiredCert: MetrologicalTraceabilityRecord = {
        ...validCert,
        calibrationDueDateIso: '2026-05-01',
        testDateIso: '2026-06-01', // 31 days overdue
      };

      const expiryCheck = evaluateCertificateExpiry(expiredCert);
      expect(expiryCheck.certificateExpired).toBe(true);
      expect(expiryCheck.daysPastExpiry).toBe(31);

      const graphCfg = {
        ...DEFAULT_GRAPH_CONFIG,
        varX: 't' as const,
        varY: 'x' as const,
        filterConfig: { type: 'raw' as const, windowSize: 7, polyOrder: 2, cutoffHz: 45 },
      };
      const frames = steps.map((s) => s.frame);
      const xVals = steps.map((s) => s.time);
      const yVals = steps.map((s) => s.x);

      const reportValid = computeSeriesErrorAnalysis({
        steps,
        frames,
        yValues: yVals,
        xValues: xVals,
        varY: 'x',
        varX: 't',
        transformModeY: 'raw',
        config: graphCfg,
        context: {
          analysisMode: '2d',
          calibration,
          fps: 100,
          profile: NABL141_DEFAULT_PROFILE,
          traceability: validCert,
          ambientEnvironment: ambient45,
        },
      });

      const reportExpired = computeSeriesErrorAnalysis({
        steps,
        frames,
        yValues: yVals,
        xValues: xVals,
        varY: 'x',
        varX: 't',
        transformModeY: 'raw',
        config: graphCfg,
        context: {
          analysisMode: '2d',
          calibration,
          fps: 100,
          profile: NABL141_DEFAULT_PROFILE,
          traceability: expiredCert,
          ambientEnvironment: ambient45,
        },
      });

      // Verify CSIR-NPL Type B Normal row & thermal Type B Rectangular row in GUM budget
      const certRow = reportValid.budgetBreakdown?.find((b) =>
        b.id.includes('scale-cert')
      );
      const thermalRow = reportValid.budgetBreakdown?.find((b) =>
        b.id.includes('thermal-residual')
      );
      expect(certRow).toBeDefined();
      expect(certRow?.uncertaintyType).toBe('Type B');
      expect(certRow?.distribution).toBe('Normal');
      expect(certRow?.divisor).toBeCloseTo(2.0, 5);
      expect(certRow?.degreesOfFreedom).toBe(Infinity);

      expect(thermalRow).toBeDefined();
      expect(thermalRow?.uncertaintyType).toBe('Type B');
      expect(thermalRow?.distribution).toBe('Rectangular');
      expect(thermalRow?.divisor).toBeCloseTo(Math.sqrt(3), 5);
      expect(thermalRow?.degreesOfFreedom).toBe(Infinity);

      // Valid cert achieves Grade A; expired cert is strictly capped at Grade B
      expect(reportValid.metrologyGrade).toBe('A');
      expect(reportValid.certificateExpired).toBe(false);
      expect(reportExpired.certificateExpired).toBe(true);
      expect(reportExpired.daysPastExpiry).toBe(31);
      expect(reportExpired.certificateExpiryNotice).toContain('EXPIRED CALIBRATION CERTIFICATE');
      expect(reportExpired.metrologyGrade).toBe('B');
    });
  });

  // =========================================================================
  // TEST 3: CANONICAL JSON & MULTI-CHUNK SHA-256 + ABORTSIGNAL
  // =========================================================================
  describe('3. Canonical JSON Serialization & Incremental FIPS 180-4 SHA-256', () => {
    it('produces key-order-invariant canonical JSON handling -0, NaN, Infinity, and undefined', () => {
      const a = {
        z: 1,
        a: -0,
        nested: { b: undefined, y: NaN, x: Infinity, ok: 'hello' },
        arr: [1, -0, NaN, undefined, 'x'],
      };
      const b = {
        arr: [1, 0, null, null, 'x'],
        a: 0,
        nested: { ok: 'hello', x: null, y: null },
        z: 1,
      };
      expect(canonicalJsonStringify(a)).toBe(canonicalJsonStringify(b));
      expect(computeCanonicalObjectSha256Hex(a)).toBe(computeCanonicalObjectSha256Hex(b));
    });

    it('matches Node crypto SHA-256 bit-for-bit across strings, empty input, and 5 MiB multi-chunk Blob', async () => {
      const nodeSha = (data: string | Uint8Array) =>
        crypto.createHash('sha256').update(data).digest('hex');

      expect(computeSha256Hex('')).toBe(nodeSha(''));
      expect(computeSha256Hex('NABL-141 Issue 04 / CSIR-NPL Traceability')).toBe(
        nodeSha('NABL-141 Issue 04 / CSIR-NPL Traceability')
      );

      // 5 MiB deterministic payload crossing the 4 MiB default chunk boundary
      const sizeBytes = 5 * 1024 * 1024 + 137;
      const buf = new Uint8Array(sizeBytes);
      for (let i = 0; i < sizeBytes; i++) {
        buf[i] = (i * 31 + 17) & 0xff;
      }
      const expectedHex = nodeSha(buf);
      const progressEvents: number[] = [];
      const blob = new Blob([buf]);

      const computedHex = await computeFileSha256Hex(blob, {
        onProgress: (pct) => progressEvents.push(pct),
      });

      expect(computedHex).toBe(expectedHex);
      expect(progressEvents.length).toBeGreaterThanOrEqual(2);
      expect(progressEvents[progressEvents.length - 1]).toBe(1);
    });

    it('cancels in-flight chunked SHA-256 cleanly when AbortSignal fires', async () => {
      const buf = new Uint8Array(5 * 1024 * 1024);
      const blob = new Blob([buf]);
      const controller = new AbortController();

      await expect(
        computeFileSha256Hex(blob, {
          chunkSizeBytes: 1024 * 1024,
          signal: controller.signal,
          onProgress: () => {
            controller.abort();
          },
        })
      ).rejects.toThrow(/abort/i);
    });
  });

  // =========================================================================
  // TEST 4: IST AUDIT TRAIL, TAMPER DETECTION, PDF APPENDIX & SCHEMA V2 ROUND-TRIP
  // =========================================================================
  describe('4. Hash-Chained IST Audit Trail, PDF Appendix & ProjectSchemaV2 Persistence', () => {
    it('formats UTC timestamps deterministically in UTC+05:30 IST including midnight rollover', () => {
      const ist1 = formatIstTimestamp(new Date('2026-11-25T10:00:00.000Z'));
      expect(ist1).toBe('2026-11-25T15:30:00+05:30 (IST)');

      const istRollover = formatIstTimestamp(new Date('2026-11-25T18:45:12.000Z'));
      expect(istRollover).toBe('2026-11-26T00:15:12+05:30 (IST)');
    });

    it('verifies intact audit chains and detects summary tampering, sequence tampering, and chain breaks', () => {
      let chain = appendAuditTrailEntry([], {
        analystId: 'Dr. Rao',
        category: 'CALIBRATION',
        summary: '2D scale stick set to 1.000 m',
        statePayload: { realLength: 1.0 },
        now: () => new Date('2026-11-25T08:00:00.000Z'),
      });
      chain = appendAuditTrailEntry(chain, {
        analystId: 'Dr. Rao',
        category: 'FILTER_CHANGE',
        summary: 'Switched to Savitzky-Golay (win=7)',
        statePayload: { type: 'savgol', windowSize: 7 },
        now: () => new Date('2026-11-25T08:05:00.000Z'),
      });
      chain = appendAuditTrailEntry(chain, {
        analystId: 'Dr. Rao',
        category: 'EXPORT',
        summary: 'Exported certified PDF report',
        statePayload: { pages: 4 },
        now: () => new Date('2026-11-25T08:10:00.000Z'),
      });

      expect(chain[0].previousEntryHashSha256).toBe('GENESIS');
      expect(chain[1].previousEntryHashSha256).toBe(chain[0].entryHashSha256);

      const intactResult = verifyAuditTrailIntegrity(chain);
      expect(intactResult).toEqual({ intact: true, verifiedCount: 3 });

      // Tamper with summary on entry #2
      const tamperedSummary = chain.map((e, i) =>
        i === 1 ? { ...e, summary: 'TAMPERED FILTER NOTE' } : e
      );
      const summaryCheck = verifyAuditTrailIntegrity(tamperedSummary);
      expect(summaryCheck.intact).toBe(false);
      expect(summaryCheck.brokenAtSeq).toBe(2);

      // Tamper with seq on entry #3
      const tamperedSeq = chain.map((e, i) => (i === 2 ? { ...e, seq: 99 } : e));
      const seqCheck = verifyAuditTrailIntegrity(tamperedSeq);
      expect(seqCheck.intact).toBe(false);
      expect(seqCheck.brokenAtSeq).toBe(3);
    });

    it('renders Appendix A with Hash Chain: INTACT in PDF & Certified CSV and round-trips through ProjectSchemaV2', async () => {
      const track = makeLinearTrack(50.0, 20, 100);
      const clip: ClipSettings = {
        startFrame: 0,
        endFrame: 19,
        stepSize: 1,
        fps: 100,
        totalFrames: 20,
      };
      const calibration: Calibration = {
        pointA: { x: 0, y: 0 },
        pointB: { x: 500, y: 0 },
        realLength: 1.0,
        unit: 'm',
        visible: true,
        lensCalibrated: true,
      };
      const axes: CoordinateAxes = {
        origin: { x: 0, y: 0 },
        angle: 0,
        visible: true,
      };
      const traceability: MetrologicalTraceabilityRecord = {
        ...createDefaultTraceabilityRecord('2026-11-25'),
        nominalLengthM: 1.0,
        certificateNumber: 'NPL/CAL/2026/0042',
        issuingLaboratory: 'CSIR-NPL New Delhi',
        calibrationDateIso: '2026-01-15',
        calibrationDueDateIso: '2027-01-15',
        testDateIso: '2026-11-25',
        scaleBarMaterial: 'invar',
      };
      const ambient: AmbientRangeEnvironment = {
        ambientTempC: 35.0,
        ambientPressureHpa: 1008.0,
        relativeHumidityPct: 55.0,
        tempUncertaintyHalfWidthC: 1.0,
      };
      const provenanceHashes = {
        cam1VideoSha256: computeSha256Hex('synthetic-cam1-stream'),
        cam1VideoFilename: 'drop_run_01.mp4',
        projectCanonicalSha256: computeCanonicalObjectSha256Hex({ test: 'TRK-B2' }),
      };
      let auditTrail = appendAuditTrailEntry([], {
        analystId: 'QA Lead',
        category: 'CALIBRATION',
        summary: 'Invar scale bar calibrated at 1.000 m',
        statePayload: { L0: 1.0 },
        now: () => new Date('2026-11-25T09:00:00.000Z'),
      });
      auditTrail = appendAuditTrailEntry(auditTrail, {
        analystId: 'QA Lead',
        category: 'TRACEABILITY_UPDATE',
        summary: 'CSIR-NPL certificate attached',
        statePayload: traceability,
        now: () => new Date('2026-11-25T09:05:00.000Z'),
      });

      // 1. Certified CSV contains Standards Profile, CSIR-NPL cert, local sound speed, SHA-256 & Hash Chain: INTACT
      const csv = buildCertifiedDefenseTelemetryCSV(
        track,
        clip,
        '2D',
        undefined,
        'defense',
        's',
        undefined,
        undefined,
        calibration,
        {
          metrologyProfile: NABL141_DEFAULT_PROFILE,
          traceability,
          ambientEnvironment: ambient,
          provenanceHashes,
          auditTrail,
        }
      );
      expect(csv).toContain('Metrology Standards Profile: NABL141_DEFAULT');
      expect(csv).toContain('NPL/CAL/2026/0042');
      expect(csv).toContain(provenanceHashes.cam1VideoSha256);
      expect(csv).toContain('Hash Chain: INTACT (2 entries)');

      // 2. PDF generation includes Provenance Appendix & Hash Chain: INTACT
      const config = createDefaultDefenseReportConfig('Batch II Traceability Test');
      const pdfRes = await buildDefenseTechnicalPdfBytes({
        config,
        track,
        allTracks: [track],
        clip,
        calibration,
        axes,
        analysisMode: '2D',
        metrologyProfile: NABL141_DEFAULT_PROFILE,
        traceability,
        ambientEnvironment: ambient,
        provenanceHashes,
        auditTrail,
      });
      expect(pdfRes.pdfBytes.byteLength).toBeGreaterThan(2000);
      expect(pdfRes.narrative.provenanceAppendix).toBeDefined();
      expect(pdfRes.narrative.provenanceAppendix?.auditVerification.intact).toBe(true);
      expect(pdfRes.narrative.provenanceAppendix?.auditRows.length).toBe(2);
      expect(pdfRes.narrative.provenanceAppendix?.provenanceRows.length).toBeGreaterThanOrEqual(2);
      const expectedLocalA = computeLocalSpeedOfSoundMps(ambient);
      expect(pdfRes.narrative.soundSpeedMps).toBeCloseTo(expectedLocalA, 5);

      // 3. ProjectSchemaV2 serialization & validation round-trip
      const saved = serializeProject({
        analysisMode: '2D',
        experimentTitle: 'Batch II Round-Trip',
        currentExpId: 'exp-b2',
        activeTrackId: track.id,
        currentFrame: 0,
        isSynthetic: true,
        calibration,
        axes,
        clip,
        tracks: [track],
        metrologyProfile: NABL141_DEFAULT_PROFILE,
        traceability,
        ambientEnvironment: ambient,
        provenanceHashes,
        auditTrail,
      });
      const parsed = validateAndParseProject(JSON.stringify(saved));
      expect(parsed.valid).toBe(true);
      expect(parsed.data?.traceability?.certificateNumber).toBe('NPL/CAL/2026/0042');
      expect(parsed.data?.ambientEnvironment?.ambientTempC).toBe(35.0);
      expect(parsed.data?.provenanceHashes?.cam1VideoSha256).toBe(
        provenanceHashes.cam1VideoSha256
      );
      expect(parsed.data?.auditTrail?.length).toBe(2);
      expect(verifyAuditTrailIntegrity(parsed.data?.auditTrail ?? []).intact).toBe(true);
    });
  });
});
