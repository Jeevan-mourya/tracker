import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';

import {
  APP_RELEASE_META,
  APP_VERSION as META_APP_VERSION,
  CLEAN_ROOM_DECLARATION,
  ISO_17025_DISCLOSURES,
} from '../src/config/appReleaseMeta';
import { APP_VERSION } from '../src/config/appVersion';
import { NABL141_DEFAULT_PROFILE } from '../src/config/metrologyStandardsProfile';
import { runBistVerificationSuite } from '../src/utils/bistVerificationSuite';
import { appendAuditTrailEntry } from '../src/utils/auditTrail';
import { computeCanonicalObjectSha256Hex, computeSha256Hex } from '../src/utils/provenanceHash';
import { createDefaultTraceabilityRecord } from '../src/utils/metrologicalTraceability';
import {
  buildReportNarrativePackage,
  createDefaultDefenseReportConfig,
} from '../src/utils/reportNarrativeBuilder';
import { buildDefenseTechnicalPdfBytes } from '../src/utils/generatePdfReport';
import { buildCertifiedDefenseTelemetryCSV } from '../src/components/TableView';
import type {
  AmbientRangeEnvironment,
  Calibration,
  ClipSettings,
  CoordinateAxes,
  MetrologicalTraceabilityRecord,
  Track,
} from '../src/types';

const ROOT_DIR = path.resolve(__dirname, '..');

function walkFiles(dirPath: string, extensions: readonly string[]): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dirPath)) return results;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath, extensions));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function getScriptKind(filePath: string): ts.ScriptKind {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (filePath.endsWith('.ts')) return ts.ScriptKind.TS;
  if (filePath.endsWith('.cjs') || filePath.endsWith('.mjs') || filePath.endsWith('.js')) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.Unknown;
}

function isInDir(filePath: string, targetDir: string): boolean {
  const normalized = path.resolve(filePath);
  const base = path.resolve(targetDir) + path.sep;
  return normalized.startsWith(base);
}

function hasExportModifier(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods && mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function decodePdfHexTj(streamStr: string): string {
  const chunks: string[] = [];
  const hexMatches = streamStr.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g);
  for (const m of hexMatches) {
    const hex = m[1];
    let s = '';
    for (let i = 0; i + 1 < hex.length; i += 2) {
      s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
    }
    if (s) chunks.push(s);
  }
  const parenMatches = streamStr.matchAll(/\(([^()]*)\)\s*Tj/g);
  for (const m of parenMatches) {
    if (m[1]) chunks.push(m[1]);
  }
  return chunks.join(' ');
}

async function extractAllPdfText(pdfBytes: Uint8Array): Promise<string> {
  const doc = await PDFDocument.load(pdfBytes);
  const parts: string[] = [
    doc.getTitle() || '',
    doc.getSubject() || '',
    doc.getCreator() || '',
    doc.getProducer() || '',
  ];
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFRawStream) {
      const filter = obj.dict.get(PDFName.of('Filter'));
      const bytes = obj.getContents();
      let rawStr = '';
      if (filter && filter.toString().includes('FlateDecode')) {
        try {
          rawStr = inflateSync(Buffer.from(bytes)).toString('latin1');
        } catch {
          // Non-text / binary image streams are skipped cleanly
        }
      } else {
        rawStr = Buffer.from(bytes).toString('latin1');
      }
      if (rawStr) {
        parts.push(rawStr);
        const decoded = decodePdfHexTj(rawStr);
        if (decoded) parts.push(decoded);
      }
    }
  }
  return parts.join('\n');
}

function makeSyntheticTrack(): Track {
  const fps = 100;
  const steps = Array.from({ length: 20 }, (_, i) => {
    const t = i / fps;
    const x = 1.5 * t;
    const y = -0.5 * 9.80665 * t * t;
    const vx = 1.5;
    const vy = -9.80665 * t;
    const v = Math.hypot(vx, vy);
    return {
      frame: i,
      time: t,
      pixelX: 100 + x * 400,
      pixelY: 400 - y * 400,
      x,
      y,
      vx,
      vy,
      v,
      ax: 0,
      ay: -9.80665,
      a: 9.80665,
      gForce: 1.0,
      kineticEnergy: 0.5 * 2.0 * v * v,
      potentialEnergy: 2.0 * 9.80665 * y,
      totalEnergy: 0.5 * 2.0 * v * v + 2.0 * 9.80665 * y,
    };
  });
  return {
    id: 'trk-reg-1',
    name: 'Test Store Alpha',
    color: '#2563EB',
    mass: 2.0,
    visible: true,
    steps,
  };
}

describe('Batch IV Regulatory, Security, ISO 17025 & Bidirectional RTM Gate', () => {
  // =========================================================================
  // 1. VERSION & RELEASE METADATA PARITY
  // =========================================================================
  it('1. enforces single-source-of-truth version parity, immutability, and factual clean-room declaration', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')) as {
      version: string;
    };

    const fixedNow = () => new Date('2026-11-26T04:00:00.000Z');
    const bistReport = runBistVerificationSuite({ now: fixedNow });

    expect(pkg.version).toBe('1.0.0');
    expect(APP_RELEASE_META.version).toBe(pkg.version);
    expect(META_APP_VERSION).toBe(pkg.version);
    expect(APP_VERSION).toBe(pkg.version);
    expect(bistReport.softwareVersion).toBe(pkg.version);
    expect(bistReport.overallPassed).toBe(true);
    expect(bistReport.checks.length).toBe(6);

    expect(Object.isFrozen(APP_RELEASE_META)).toBe(true);
    expect(Object.isFrozen(ISO_17025_DISCLOSURES)).toBe(true);

    // Must never make contradictory "zero dependencies" claim
    expect(CLEAN_ROOM_DECLARATION).not.toMatch(/zero\s+(external\s+)?(runtime\s+)?dependencies/i);
    expect(CLEAN_ROOM_DECLARATION).toContain('Indigenous Clean-Room TypeScript/Electron Implementation');
    expect(CLEAN_ROOM_DECLARATION).toContain('Zero Legacy GPL Java/SwingJS Source Compiled or Distributed');
    expect(CLEAN_ROOM_DECLARATION).toContain('Air-Gapped Local Execution Only');
  });

  // =========================================================================
  // 2. STATIC AST & CYBER-HYGIENE ENFORCEMENT (src/** + electron/*.cjs)
  // =========================================================================
  it('2. enforces zero TypeScript AST, type-safety, silent-catch, Math.random, and banned-construct violations across src/ and electron/', () => {
    const coreStrictDirs = [
      path.join(ROOT_DIR, 'src', 'config'),
      path.join(ROOT_DIR, 'src', 'math'),
      path.join(ROOT_DIR, 'src', 'utils'),
    ];
    const videoDir = path.join(ROOT_DIR, 'src', 'video');
    const electronDir = path.join(ROOT_DIR, 'electron');

    const filesToAudit = [
      ...walkFiles(path.join(ROOT_DIR, 'src'), ['.ts', '.tsx']),
      ...walkFiles(electronDir, ['.cjs', '.mjs', '.js']),
    ];
    expect(filesToAudit.length).toBeGreaterThanOrEqual(80);

    const violations: string[] = [];

    for (const filePath of filesToAudit) {
      const sourceText = fs.readFileSync(filePath, 'utf8');
      const relPath = path.relative(ROOT_DIR, filePath).replace(/\\/g, '/');
      const sf = ts.createSourceFile(
        filePath,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
        getScriptKind(filePath)
      );

      const isCoreStrict = coreStrictDirs.some((d) => isInDir(filePath, d));
      const isVideo = isInDir(filePath, videoDir);
      const isElectron = isInDir(filePath, electronDir);
      const isTsFile = filePath.endsWith('.ts') || filePath.endsWith('.tsx');

      const loc = (pos: number): string => {
        const lc = sf.getLineAndCharacterOfPosition(pos);
        return `${lc.line + 1}:${lc.character + 1}`;
      };

      // Rule A: Zero @ts-ignore / @ts-expect-error
      for (const m of sourceText.matchAll(/@ts-(ignore|expect-error)\b/g)) {
        violations.push(`[no-ts-suppression] ${relPath}:${loc(m.index ?? 0)} (${m[0]})`);
      }

      const visit = (node: ts.Node): void => {
        // Rule B: Zero explicit `any` across core + src/video/
        if (isTsFile && (isCoreStrict || isVideo) && node.kind === ts.SyntaxKind.AnyKeyword) {
          violations.push(`[no-explicit-any] ${relPath}:${loc(node.getStart(sf))}`);
        }

        // Rule C: Zero `as unknown as` across production core + src/video/ modules
        const isTestFile = /\.test\.tsx?$/.test(filePath);
        if (
          isTsFile &&
          !isTestFile &&
          (isCoreStrict || isVideo) &&
          ts.isAsExpression(node) &&
          ts.isAsExpression(node.expression) &&
          node.expression.type.kind === ts.SyntaxKind.UnknownKeyword
        ) {
          violations.push(`[no-double-unknown-cast] ${relPath}:${loc(node.getStart(sf))}`);
        }

        // Rule D: Zero missing explicit return types on exported functions in core
        if (
          isTsFile &&
          isCoreStrict &&
          ts.isFunctionDeclaration(node) &&
          hasExportModifier(node) &&
          node.body &&
          !node.type
        ) {
          const fnName = node.name ? node.name.getText(sf) : '<anonymous>';
          violations.push(`[missing-return-type] ${relPath}:${loc(node.getStart(sf))} (${fnName})`);
        }

        // Rule E: Zero empty/silent catch blocks in core + electron
        if ((isCoreStrict || isElectron) && ts.isCatchClause(node)) {
          if (node.block.statements.length === 0) {
            violations.push(`[no-empty-catch] ${relPath}:${loc(node.getStart(sf))}`);
          }
        }

        // Rule F & G: Zero banned constructs & zero Math.random() across all src/ + electron/
        if (ts.isCallExpression(node)) {
          const expr = node.expression;
          if (ts.isIdentifier(expr) && expr.text === 'eval') {
            violations.push(`[no-eval] ${relPath}:${loc(node.getStart(sf))}`);
          }
          if (
            ts.isPropertyAccessExpression(expr) &&
            ts.isIdentifier(expr.expression) &&
            expr.expression.text === 'Math' &&
            expr.name.text === 'random'
          ) {
            violations.push(`[no-math-random] ${relPath}:${loc(node.getStart(sf))}`);
          }
          if (ts.isIdentifier(expr) && expr.text === 'fetch' && node.arguments.length > 0) {
            const arg0 = node.arguments[0];
            if (
              (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) &&
              /^https?:\/\//i.test(arg0.text)
            ) {
              violations.push(`[no-external-fetch] ${relPath}:${loc(node.getStart(sf))} (${arg0.text})`);
            }
          }
        }

        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
          const ctorName = node.expression.text;
          if (ctorName === 'Function' || ctorName === 'XMLHttpRequest' || ctorName === 'WebSocket') {
            violations.push(`[no-banned-ctor] ${relPath}:${loc(node.getStart(sf))} (new ${ctorName})`);
          }
        }

        if (
          ts.isPropertyAccessExpression(node) &&
          (node.name.text === 'innerHTML' || node.name.text === 'outerHTML')
        ) {
          violations.push(`[no-inner-html] ${relPath}:${loc(node.getStart(sf))}`);
        }

        if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'dangerouslySetInnerHTML') {
          violations.push(`[no-dangerously-set-inner-html] ${relPath}:${loc(node.getStart(sf))}`);
        }

        ts.forEachChild(node, visit);
      };

      visit(sf);
    }

    expect(violations, `AST compliance violations detected:\n${violations.join('\n')}`).toEqual([]);
  }, 20000);

  // =========================================================================
  // 3. IS/ISO/IEC 17025:2017 CLAUSE 7.8.2.1 REPORT & CSV COMPLIANCE
  // =========================================================================
  it('3. verifies IS/ISO/IEC 17025 Cl. 7.8.2.1 disclosures, IST issue timestamp, version, method deviations, and INTACT vs TAMPER DETECTED in CSV & PDF', async () => {
    const fixedClock = () => new Date('2026-11-26T04:00:00.000Z'); // 2026-11-26T09:30:00+05:30 (IST)
    const expectedIst = '2026-11-26T09:30:00+05:30 (IST)';
    const track = makeSyntheticTrack();
    const clip: ClipSettings = {
      startFrame: 0,
      endFrame: 19,
      stepSize: 1,
      fps: 100,
      totalFrames: 20,
    };
    const calibration: Calibration = {
      pointA: { x: 0, y: 0 },
      pointB: { x: 400, y: 0 },
      realLength: 1.0,
      unit: 'm',
      visible: true,
      lensCalibrated: false, // triggers explicit lens distortion method deviation notice
    };
    const axes: CoordinateAxes = {
      origin: { x: 100, y: 400 },
      angle: 0,
      visible: true,
    };
    const traceability: MetrologicalTraceabilityRecord = {
      ...createDefaultTraceabilityRecord('2026-11-25'),
      nominalLengthM: 1.0,
      certificateNumber: 'CSIR-NPL/2026/REG-001',
      issuingLaboratory: 'CSIR-NPL New Delhi',
      calibrationDateIso: '2026-01-10',
      calibrationDueDateIso: '2027-01-10',
      testDateIso: '2026-11-25',
      scaleBarMaterial: 'invar',
    };
    const ambient: AmbientRangeEnvironment = {
      ambientTempC: 25.0,
      ambientPressureHpa: 1013.25,
      relativeHumidityPct: 50.0,
      tempUncertaintyHalfWidthC: 0.5,
    };
    const provenanceHashes = {
      cam1VideoSha256: computeSha256Hex('reg-gate-cam1'),
      cam1VideoFilename: 'range_test_cam1.mp4',
      projectCanonicalSha256: computeCanonicalObjectSha256Hex({ test: 'REG-17025' }),
    };

    let intactChain = appendAuditTrailEntry([], {
      analystId: 'SQA Engineer',
      category: 'CALIBRATION',
      summary: 'Scale bar initialized at 1.000 m',
      statePayload: { L0: 1.0 },
      now: fixedClock,
    });
    intactChain = appendAuditTrailEntry(intactChain, {
      analystId: 'SQA Engineer',
      category: 'EXPORT',
      summary: 'Prepared ISO 17025 report',
      statePayload: { version: '1.0.0' },
      now: fixedClock,
    });

    const tamperedChain = intactChain.map((entry, idx) =>
      idx === 1 ? { ...entry, summary: 'ALTERED SUMMARY WITHOUT REHASH' } : entry
    );

    // --- 3A. Certified CSV (Intact) ---
    const csvIntact = buildCertifiedDefenseTelemetryCSV(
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
        auditTrail: intactChain,
        now: fixedClock,
      }
    );

    expect(csvIntact).toContain('Software Version: v1.0.0');
    expect(csvIntact).toContain(expectedIst);
    expect(csvIntact).toContain('Test Execution Date (ISO): 2026-11-25');
    expect(csvIntact).toContain('Metrology Standards Profile: NABL141_DEFAULT');
    expect(csvIntact).toContain('Method Deviations / Exclusions (IS/ISO/IEC 17025 Cl. 7.8.2.1):');
    expect(csvIntact).toContain('2D lens radial distortion uncalibrated');
    expect(csvIntact).toContain(ISO_17025_DISCLOSURES.testItemScopeStatement);
    expect(csvIntact).toContain(ISO_17025_DISCLOSURES.nonPartialReproductionClause);
    expect(csvIntact).toContain('Hash Chain: INTACT');
    expect(csvIntact).not.toContain('TAMPER DETECTED');

    // --- 3B. Certified CSV (Tampered) ---
    const csvTampered = buildCertifiedDefenseTelemetryCSV(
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
        auditTrail: tamperedChain,
        now: fixedClock,
      }
    );
    expect(csvTampered).toContain('TAMPER DETECTED');

    // --- 3C. Narrative & PDF (Intact) ---
    const config = createDefaultDefenseReportConfig('ISO 17025 Regulatory Gate Report');
    config.testDate = '2026-11-25';
    config.testId = 'REG-17025-01';

    const narrativeIntact = buildReportNarrativePackage({
      config,
      track,
      clip,
      calibration,
      axes,
      analysisMode: '2D',
      metrologyProfile: NABL141_DEFAULT_PROFILE,
      traceability,
      ambientEnvironment: ambient,
      provenanceHashes,
      auditTrail: intactChain,
    });
    expect(narrativeIntact.activeProfileId).toBe('NABL141_DEFAULT');
    expect(narrativeIntact.testItemScopeStatement).toContain('Scope of Results');
    expect(narrativeIntact.nonPartialReproductionClause).toContain('shall not be reproduced except in full');
    expect(narrativeIntact.methodDeviationsStatement).toContain('2D lens radial distortion uncalibrated');
    expect(narrativeIntact.provenanceAppendix?.auditVerification.intact).toBe(true);

    const pdfIntact = await buildDefenseTechnicalPdfBytes({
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
      auditTrail: intactChain,
      now: fixedClock,
    });
    const pdfIntactText = await extractAllPdfText(pdfIntact.pdfBytes);
    expect(pdfIntactText).toContain(expectedIst);
    expect(pdfIntactText).toContain('v1.0.0');
    expect(pdfIntactText).toContain('2026-11-25');
    expect(pdfIntactText).toContain('NABL141_DEFAULT');
    expect(pdfIntactText).toContain('Scope of Results');
    expect(pdfIntactText).toContain('shall not be reproduced except in full');
    expect(pdfIntactText).toContain('2D lens radial distortion uncalibrated');
    expect(pdfIntactText).toContain('Hash Chain: INTACT');
    expect(pdfIntactText).not.toContain('TAMPER DETECTED');

    // --- 3D. PDF (Tampered) ---
    const pdfTampered = await buildDefenseTechnicalPdfBytes({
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
      auditTrail: tamperedChain,
      now: fixedClock,
    });
    expect(pdfTampered.narrative.provenanceAppendix?.auditVerification.intact).toBe(false);
    expect(pdfTampered.narrative.provenanceAppendix?.auditVerification.brokenAtSeq).toBe(2);
    const pdfTamperedText = await extractAllPdfText(pdfTampered.pdfBytes);
    expect(pdfTamperedText).toContain('TAMPER DETECTED');
  });

  // =========================================================================
  // 4. 100% BIDIRECTIONAL RTM CLOSURE (SRS <-> RTM <-> @req SOURCE <-> TESTS)
  // =========================================================================
  it('4. enforces 100% bidirectional traceability closure across docs/SRS, docs/RTM, @req source headers, and Vitest files', () => {
    const requiredDocs = [
      'docs/SRS_GROUND_SUPPORT.md',
      'docs/SDD_SYSTEM_ARCHITECTURE.md',
      'docs/ALGORITHM_MATHEMATICAL_BASIS.md',
      'docs/REQUIREMENTS_TRACEABILITY_MATRIX.md',
      'docs/SVV_ACCEPTANCE_PROTOCOL.md',
    ];
    for (const docRel of requiredDocs) {
      const abs = path.join(ROOT_DIR, docRel);
      expect(fs.existsSync(abs), `Required SQA document missing: ${docRel}`).toBe(true);
    }

    const srsText = fs.readFileSync(path.join(ROOT_DIR, 'docs/SRS_GROUND_SUPPORT.md'), 'utf8');
    const rtmText = fs.readFileSync(
      path.join(ROOT_DIR, 'docs/REQUIREMENTS_TRACEABILITY_MATRIX.md'),
      'utf8'
    );

    const srsReqIds = new Set<string>(srsText.match(/REQ-[A-Z]+-\d{3}/g) || []);
    expect(srsReqIds.size).toBe(25);

    const rtmReqIds = new Set<string>();
    const rtmLines = rtmText.split(/\r?\n/);

    for (const line of rtmLines) {
      if (!line.trim().startsWith('|')) continue;
      const cells = line
        .split('|')
        .slice(1, -1)
        .map((c) => c.trim());
      if (cells.length < 5) continue;

      const reqMatch = cells[0].match(/REQ-[A-Z]+-\d{3}/);
      if (!reqMatch) continue;
      const reqId = reqMatch[0];
      expect(rtmReqIds.has(reqId), `Duplicate RTM row for ${reqId}`).toBe(false);
      rtmReqIds.add(reqId);

      // Extract implementing source file paths from column 3
      const sourceFiles = Array.from(cells[2].matchAll(/`([^`]+)`/g)).map((m) => m[1]);
      expect(
        sourceFiles.length,
        `RTM row ${reqId} must list at least one implementing source file`
      ).toBeGreaterThan(0);

      for (const srcRel of sourceFiles) {
        const srcAbs = path.join(ROOT_DIR, srcRel);
        expect(fs.existsSync(srcAbs), `RTM source file missing for ${reqId}: ${srcRel}`).toBe(true);
        const srcContent = fs.readFileSync(srcAbs, 'utf8');
        const reqTagLines = srcContent.match(/@req[^\r\n]*/g) || [];
        const hasExactReq = reqTagLines.some((tagLine) =>
          new RegExp(`\\b${reqId}\\b`).test(tagLine)
        );
        expect(
          hasExactReq,
          `Source file ${srcRel} referenced by RTM row ${reqId} must contain "@req" citing ${reqId}`
        ).toBe(true);
      }

      // Extract test file paths from column 4
      const testTokens = Array.from(cells[3].matchAll(/`([^`]+)`/g))
        .map((m) => m[1])
        .filter((tok) => tok.endsWith('.test.ts') || tok.endsWith('.test.tsx'));
      expect(
        testTokens.length,
        `RTM row ${reqId} must list at least one automated Vitest file`
      ).toBeGreaterThan(0);

      for (const testRel of testTokens) {
        const testAbs = path.join(ROOT_DIR, testRel);
        expect(fs.existsSync(testAbs), `RTM test file missing for ${reqId}: ${testRel}`).toBe(true);
      }
    }

    // Exact set equality: 0 missing from RTM, 0 orphans in RTM
    const missingFromRtm = [...srsReqIds].filter((id) => !rtmReqIds.has(id));
    const orphansInRtm = [...rtmReqIds].filter((id) => !srsReqIds.has(id));
    expect(missingFromRtm, `SRS requirements missing from RTM: ${missingFromRtm.join(', ')}`).toEqual([]);
    expect(orphansInRtm, `Orphan RTM requirements not in SRS: ${orphansInRtm.join(', ')}`).toEqual([]);
  });

  // =========================================================================
  // 5. ELECTRON SECURITY & CLEAN-ROOM CI PACKAGING GATE
  // =========================================================================
  it('5. verifies Electron sandbox/air-gap security controls, clean-room .asar exclusions, and Windows CI SQA manifest bundling', () => {
    const mainCjs = fs.readFileSync(path.join(ROOT_DIR, 'electron/main.cjs'), 'utf8');
    const preloadCjs = fs.readFileSync(path.join(ROOT_DIR, 'electron/preload.cjs'), 'utf8');

    expect(mainCjs).toMatch(/sandbox:\s*true/);
    expect(mainCjs).toMatch(/contextIsolation:\s*true/);
    expect(mainCjs).toMatch(/nodeIntegration:\s*false/);
    expect(mainCjs).toMatch(/webSecurity:\s*true/);
    expect(mainCjs).toContain('AIR_GAPPED_CSP');
    expect(mainCjs).toContain('onHeadersReceived');
    expect(mainCjs).toContain('onBeforeRequest');

    // Preload must not directly import Node fs/path/child_process when sandbox: true is enabled
    expect(preloadCjs).not.toMatch(/require\(\s*['"](node:)?(fs|path|child_process)['"]\s*\)/);
    expect(preloadCjs).toContain('contextBridge');

    // Clean-room packaging exclusions in package.json & electron-builder.json
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')) as {
      build?: { files?: string[] };
    };
    const eb = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'electron-builder.json'), 'utf8')) as {
      files?: string[];
    };

    for (const exclusion of ['!java/**', '!libjs/**', '!tests/**', '!docs/**']) {
      expect(pkg.build?.files, `package.json build.files missing ${exclusion}`).toContain(exclusion);
      expect(eb.files, `electron-builder.json files missing ${exclusion}`).toContain(exclusion);
    }

    // Windows CI workflow gates, strict YAML syntax validation, docs copy, relative-path SHA256SUMS.txt, and upload artifact
    const ciYmlPath = path.join(ROOT_DIR, '.github/workflows/build-windows-exe.yml');
    const ciYml = fs.readFileSync(ciYmlPath, 'utf8');

    // Guard against YAML-breaking tabs and column-0 PowerShell here-strings inside `run: |`
    expect(ciYml).not.toContain('\t');
    expect(ciYml).not.toMatch(/^\s*["']@\s*$/m);

    // Strictly parse with js-yaml so invalid GitHub Actions YAML syntax fails locally before push
    const require = createRequire(import.meta.url);
    const jsYaml = require('js-yaml') as { load: (content: string) => unknown };
    const parsedWorkflow = jsYaml.load(ciYml) as {
      name?: string;
      jobs?: { build?: { 'runs-on'?: string; steps?: Array<{ name?: string; run?: string; uses?: string; with?: Record<string, unknown> }> } };
    };
    expect(parsedWorkflow).toBeTruthy();
    expect(parsedWorkflow.jobs?.build?.['runs-on']).toBe('windows-latest');
    const steps = parsedWorkflow.jobs?.build?.steps ?? [];
    expect(steps.length).toBeGreaterThanOrEqual(8);
    expect(steps.some((s) => typeof s.run === 'string' && s.run.includes('npm run lint'))).toBe(true);
    expect(steps.some((s) => typeof s.run === 'string' && s.run.includes('npx vitest run'))).toBe(true);
    const uploadStep = steps.find((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/upload-artifact'));
    expect(uploadStep).toBeDefined();
    expect(String(uploadStep?.with?.path ?? '')).toContain('release-exe/docs/*.md');
    expect(String(uploadStep?.with?.path ?? '')).toContain('release-exe/SHA256SUMS.txt');
    expect(String(uploadStep?.with?.path ?? '')).toContain('release-exe/SBOM.json');
    expect(String(uploadStep?.with?.path ?? '')).toContain('release-exe/THIRD_PARTY_NOTICES.txt');

    expect(ciYml).toContain('npm run lint');
    expect(ciYml).toContain('npx vitest run');
    expect(ciYml).toContain('Copy-Item -Path "docs/*.md" -Destination $docsDestDir');
    expect(ciYml).toContain('[System.IO.Path]::GetRelativePath');
    expect(ciYml).toContain('SHA256SUMS.txt');
    expect(ciYml).toContain('release-exe/docs/*.md');
  });
});
