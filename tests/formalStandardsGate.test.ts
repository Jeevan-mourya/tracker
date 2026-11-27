import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  NABL141_DEFAULT_PROFILE,
  STRICT_AEROSPACE_OPTICAL_PROFILE,
  cloneMetrologyProfile,
} from '../src/config/metrologyStandardsProfile';
import { evaluateModeMetrologyReport } from '../src/utils/metrologyErrorEngine';
import {
  BIST_SUITE_VERSION,
  DEFAULT_SOFTWARE_VERSION,
  runBistVerificationSuite,
} from '../src/utils/bistVerificationSuite';
import { APP_VERSION } from '../src/config/appVersion';
import { formatWordFooterLeft } from '../src/utils/pdfLayoutEngine';
import { buildBistQualificationHtmlReport } from '../src/components/BistVerificationModal';
import { PointStep } from '../src/types';

const ROOT_DIR = path.resolve(__dirname, '..');

function listTsFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFilesRecursive(fullPath));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

describe('Formal Defence & NABL-141 Standards Gate', () => {
  it('1. Enforces strict determinism: zero Math.random() in src/math/, metrologyErrorEngine.ts, and bistVerificationSuite.ts', () => {
    const mathFiles = listTsFilesRecursive(path.join(ROOT_DIR, 'src', 'math'));
    const targets = [
      ...mathFiles,
      path.join(ROOT_DIR, 'src', 'utils', 'metrologyErrorEngine.ts'),
      path.join(ROOT_DIR, 'src', 'utils', 'bistVerificationSuite.ts'),
    ];

    expect(targets.length).toBeGreaterThanOrEqual(4);

    const offenders: string[] = [];
    for (const filePath of targets) {
      const content = fs.readFileSync(filePath, 'utf-8');
      if (/\bMath\.random\s*\(/.test(content)) {
        offenders.push(path.relative(ROOT_DIR, filePath));
      }
    }

    expect(offenders).toEqual([]);
  });

  it('2. Softcoded profile switching dynamically alters grades and Clause 7.8.6 conformity verdicts without code changes', () => {
    // Clean 2D planar track spanning 1.2 m (30 samples at 60 fps, pxPerMeter = 300)
    const steps: PointStep[] = [];
    const fps = 60;
    for (let i = 0; i < 30; i++) {
      const t = i / fps;
      const x = 0.04 * i;
      const y = -0.5 * 9.80665 * t * t;
      steps.push({
        frame: i,
        t,
        px: 100 + x * 300,
        py: 500 - y * 300,
        x,
        y,
        z: 0,
      });
    }

    const baseContext = {
      analysisMode: '2d' as const,
      fps,
      pxPerMeter: 300,
      hasLensCalibration: false,
      calibrationStickPx: 200,
      calibrationRealLengthM: 0.6667,
    };

    const defaultReport = evaluateModeMetrologyReport({
      steps,
      context: {
        ...baseContext,
        profile: NABL141_DEFAULT_PROFILE,
      },
    });

    const strictReport = evaluateModeMetrologyReport({
      steps,
      context: {
        ...baseContext,
        profile: STRICT_AEROSPACE_OPTICAL_PROFILE,
      },
    });

    // Build a custom ultra-tight profile that forces Grade C & NON-CONFORMING on the same telemetry
    const customTight = cloneMetrologyProfile(NABL141_DEFAULT_PROFILE);
    customTight.profileId = 'CUSTOM';
    customTight.gates2D.gradeAExpandedPct = 0.05;
    customTight.gates2D.gradeBExpandedPct = 0.1;
    customTight.gates2D.gradeANrmsePct = 0.05;
    customTight.gates2D.gradeBNrmsePct = 0.1;
    customTight.gates2D.guardBandSpatialLimitPct = 0.1;

    const customTightReport = evaluateModeMetrologyReport({
      steps,
      context: {
        ...baseContext,
        profile: customTight,
      },
    });

    // Build a custom relaxed profile that yields Grade A & CONFORMING on the same telemetry
    const customRelaxed = cloneMetrologyProfile(NABL141_DEFAULT_PROFILE);
    customRelaxed.profileId = 'CUSTOM';
    customRelaxed.gates2D.gradeAExpandedPct = 5.0;
    customRelaxed.gates2D.gradeBExpandedPct = 10.0;
    customRelaxed.gates2D.gradeANrmsePct = 5.0;
    customRelaxed.gates2D.gradeBNrmsePct = 10.0;
    customRelaxed.gates2D.guardBandSpatialLimitPct = 15.0;

    const customRelaxedReport = evaluateModeMetrologyReport({
      steps,
      context: {
        ...baseContext,
        profile: customRelaxed,
      },
    });

    expect(defaultReport.profileId).toBe('NABL141_DEFAULT');
    expect(strictReport.profileId).toBe('STRICT_AEROSPACE_OPTICAL');
    expect(customTightReport.profileId).toBe('CUSTOM');
    expect(customRelaxedReport.profileId).toBe('CUSTOM');

    expect(customRelaxedReport.grade).toBe('A');
    expect(customRelaxedReport.guardBandStatus).toBe('CONFORMING');

    expect(customTightReport.grade).toBe('C');
    expect(customTightReport.guardBandStatus).not.toBe('CONFORMING');
  });

  it('3. BIST executes 6/6 analytical checks passing and emits byte-identical canonicalReportSha256 independent of elapsedMs', () => {
    const fixedClock = () => new Date('2026-11-25T10:00:00.000Z');

    const run1 = runBistVerificationSuite({
      profile: NABL141_DEFAULT_PROFILE,
      softwareVersion: '1.0.0',
      now: fixedClock,
    });
    const run2 = runBistVerificationSuite({
      profile: NABL141_DEFAULT_PROFILE,
      softwareVersion: '1.0.0',
      now: fixedClock,
    });

    expect(run1.suiteVersion).toBe(BIST_SUITE_VERSION);
    expect(run1.overallPassed).toBe(true);
    expect(run1.passedCount).toBe(6);
    expect(run1.totalCount).toBe(6);
    expect(run1.checks.map((c) => c.id)).toEqual([
      'BIST-01',
      'BIST-02',
      'BIST-03',
      'BIST-04',
      'BIST-05',
      'BIST-06',
    ]);
    for (const chk of run1.checks) {
      expect(chk.passed, `${chk.id} failed: ${chk.detail}`).toBe(true);
    }

    expect(run1.executedIstTimestamp).toBe('2026-11-25T15:30:00+05:30 (IST)');
    expect(run1.canonicalReportSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(run2.canonicalReportSha256).toBe(run1.canonicalReportSha256);

    // Verify HTML export strictly escapes untrusted profile labels (XSS protection)
    const injectedHtml = buildBistQualificationHtmlReport({
      ...run1,
      profileLabel: '<script>alert("xss")</script>',
    });
    expect(injectedHtml).not.toContain('<script>alert("xss")</script>');
    expect(injectedHtml).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
  });

  it('4. Verifies Electron air-gap CSP/isolation, clean-room GPL exclusions, CI release manifest, and safe BIST download revocation', () => {
    // 4a. Electron main process hardening (Revision #6)
    const electronMain = fs.readFileSync(path.join(ROOT_DIR, 'electron', 'main.cjs'), 'utf-8');
    expect(electronMain).toContain('webSecurity: true');
    expect(electronMain).toContain('contextIsolation: true');
    expect(electronMain).toContain('nodeIntegration: false');
    expect(electronMain).not.toContain('disable-web-security');
    expect(electronMain).not.toContain('allowRunningInsecureContent: true');
    expect(electronMain).toContain("worker-src 'self' blob:");
    expect(electronMain).toContain("font-src 'self' data:");
    expect(electronMain).toContain('onHeadersReceived');
    expect(electronMain).toContain('onBeforeRequest');
    expect(electronMain).toContain('callback({ cancel: true })');

    // 4b. Clean-room GPL exclusions in electron-builder.json and package.json
    const builderCfg = JSON.parse(
      fs.readFileSync(path.join(ROOT_DIR, 'electron-builder.json'), 'utf-8')
    );
    expect(builderCfg.files).toContain('!java/**');
    expect(builderCfg.files).toContain('!libjs/**');
    expect(builderCfg.files).toContain('!tests/**');
    expect(builderCfg.files).toContain('!README_SWINGJS.txt');

    const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf-8'));
    expect(pkgJson.version).toBe('1.0.0');
    expect(APP_VERSION).toBe(pkgJson.version);
    expect(DEFAULT_SOFTWARE_VERSION).toBe(pkgJson.version);
    expect(
      formatWordFooterLeft({
        footerLabel: 'Range Lab',
        testId: 'T-01',
        generatedDateTime: '2026-11-25 12:00',
        softwareVersion: APP_VERSION,
      })
    ).toContain(`v${pkgJson.version}`);
    expect(pkgJson.build.files).toContain('!java/**');
    expect(pkgJson.build.files).toContain('!libjs/**');

    // 4c. CI release manifest & clean-room verification in build-windows-exe.yml
    const workflowYml = fs.readFileSync(
      path.join(ROOT_DIR, '.github', 'workflows', 'build-windows-exe.yml'),
      'utf-8'
    );
    expect(workflowYml).toContain('Clean-Room GPL');
    expect(workflowYml).toContain('Get-FileHash');
    expect(workflowYml).toContain('SHA256SUMS.txt');
    expect(workflowYml).toContain('SBOM.json');
    expect(workflowYml).toContain('THIRD_PARTY_NOTICES.txt');
    expect(workflowYml).toContain('npm ls --json --omit=dev');

    // 4d. Deferred URL.revokeObjectURL in BistVerificationModal.tsx
    const bistModalSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'components', 'BistVerificationModal.tsx'),
      'utf-8'
    );
    expect(bistModalSrc).toMatch(/setTimeout\(\(\)\s*=>\s*URL\.revokeObjectURL\(url\),\s*5000\)/);
  });
});
