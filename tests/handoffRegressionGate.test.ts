import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();

function readSrc(...segments: string[]): string {
  return fs.readFileSync(path.join(rootDir, ...segments), 'utf-8');
}

describe('Gate 2 — Static Regression Gate (Zero Runtime Trap Regressions)', () => {
  it('1. defers URL.revokeObjectURL via setTimeout after .click() in App.tsx and projectPersistence.ts', () => {
    const files = [
      { label: 'src/App.tsx', content: readSrc('src', 'App.tsx') },
      { label: 'src/utils/projectPersistence.ts', content: readSrc('src', 'utils', 'projectPersistence.ts') },
    ];

    for (const { label, content } of files) {
      const clickRegex = /\.click\(\s*\)/g;
      let match: RegExpExecArray | null;
      let checkedDownloads = 0;

      while ((match = clickRegex.exec(content)) !== null) {
        const afterClick = content.slice(match.index, match.index + 320);
        if (!afterClick.includes('revokeObjectURL')) continue;
        checkedDownloads++;

        // Extract code between .click() and URL.revokeObjectURL
        const revokePos = afterClick.indexOf('revokeObjectURL');
        const between = afterClick.slice(0, revokePos);
        expect(
          between.includes('setTimeout'),
          `${label} synchronously revokes ObjectURL immediately after .click() without setTimeout deferral`
        ).toBe(true);
      }

      expect(checkedDownloads, `${label} should contain deferred ObjectURL download cleanup`).toBeGreaterThan(0);
    }
  });

  it('2. does NOT re-sort conditioned series by raw a.frame - b.frame inside deriveSixChannelSeries', () => {
    const content = readSrc('src', 'utils', 'sixChannelGraphing.ts');
    const fnStart = content.indexOf('export function deriveSixChannelSeries(');
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = content.slice(fnStart, fnStart + 4500);

    expect(fnBody).toContain('compareStepsChronologically');
    expect(fnBody).not.toMatch(/\[\s*\.\.\.\s*conditioned\s*\]\.sort\(\s*\(\s*a\s*,\s*b\s*\)\s*=>\s*a\.frame\s*-\s*b\.frame\s*\)/);
  });

  it('3. does NOT gate PnP/LM validity on ACS-origin t[2] > 0.05 or t_cand[2] > 0.05 in monocular6DoF.ts', () => {
    const content = readSrc('src', 'math', 'monocular6DoF.ts');
    const codeOnly = content
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/\bt\[2\]\s*>\s*0\.05\b/);
    expect(codeOnly).not.toMatch(/\bt_cand\[2\]\s*>\s*0\.05\b/);
    expect(codeOnly).toContain('verifyMarkerCheirality');
  });

  it('4. does NOT silently fall back to orthogonal coordinates when triangulateDLT returns null in stereoTemporalFusion.ts', () => {
    const content = readSrc('src', 'utils', 'stereoTemporalFusion.ts');
    const triIdx = content.indexOf('const tri = triangulateDLT(');
    expect(triIdx).toBeGreaterThan(-1);

    const branchSlice = content.slice(triIdx, triIdx + 900);
    expect(branchSlice).toContain('stepRejected = true');
    expect(branchSlice).toContain('worldX = NaN');
    expect(branchSlice).not.toMatch(/else\s*\{[\s\S]{0,250}worldX\s*=\s*m1x/);
  });

  it('5. wires Navbar Auto-Tracker menu item to onOpenAutoTracker -> AutoTrackerModal using real ZNCC math', () => {
    const navbar = readSrc('src', 'components', 'Navbar.tsx');
    const app = readSrc('src', 'App.tsx');
    const modal = readSrc('src', 'components', 'AutoTrackerModal.tsx');

    const menuLabelIdx = navbar.indexOf('Auto-Tracker (ZNCC Sub-Pixel Template)...');
    expect(menuLabelIdx).toBeGreaterThan(-1);
    const buttonStart = navbar.lastIndexOf('<button', menuLabelIdx);
    expect(buttonStart).toBeGreaterThan(-1);
    const menuBlock = navbar.slice(buttonStart, menuLabelIdx + 80);
    expect(menuBlock).toContain('onOpenAutoTracker');
    expect(menuBlock).not.toContain('onOpen6DoF');

    expect(app).toContain('onOpenAutoTracker={() => setIsAutoTrackerOpen(true)}');
    expect(app).toContain('<AutoTrackerModal');

    expect(modal).toMatch(/from\s+['"]\.\.\/math\/autoTracker['"]/);
    expect(modal).toContain('autoTrackSequenceOnVideoUrl');
    expect(modal).toContain('autoTrackSequenceWithReportOnFrameSource');

    const autoTrackerMath = readSrc('src', 'math', 'autoTracker.ts');
    expect(autoTrackerMath).toContain('extractTemplatePatch');
    expect(autoTrackerMath).toContain('evaluateZNCCAtPoint');
    expect(autoTrackerMath).toContain('matchTemplateZNCCSubPixel');
  });

  it('6. resolveEffectiveClipCam2 in stereoSync.ts NEVER clones clipCam1.totalFrames or clipCam1.endFrame', () => {
    const content = readSrc('src', 'utils', 'stereoSync.ts');
    const fnStart = content.indexOf('export function resolveEffectiveClipCam2(');
    expect(fnStart).toBeGreaterThan(-1);
    const nextFn = content.indexOf('\nexport ', fnStart + 20);
    const fnBody = content.slice(fnStart, nextFn > fnStart ? nextFn : fnStart + 2000);

    expect(fnBody).not.toContain('clipCam1.totalFrames');
    expect(fnBody).not.toContain('clipCam1.endFrame');
    expect(fnBody).not.toContain('clipCam1.startFrame');
  });

  it('7. enforces neutral branding with zero TrackEye or Tracker Optical Metrology Workstation references across reports, UI, math, and Electron chrome', () => {
    const filesToAudit = [
      ['index.html'],
      ['metadata.json'],
      ['electron', 'main.cjs'],
      ['src', 'components', 'Navbar.tsx'],
      ['src', 'components', 'DefenseReportBuilderModal.tsx'],
      ['src', 'components', 'TableView.tsx'],
      ['src', 'utils', 'generatePdfReport.ts'],
      ['src', 'utils', 'pdfLayoutEngine.ts'],
      ['src', 'utils', 'triangulation.ts'],
      ['src', 'math', 'monocular6DoF.ts'],
    ];

    for (const segments of filesToAudit) {
      const content = readSrc(...segments);
      expect(content, `${segments.join('/')} must not contain "TrackEye"`).not.toMatch(/TrackEye/i);
      expect(
        content,
        `${segments.join('/')} must not contain "Tracker Optical Metrology"`
      ).not.toMatch(/Tracker Optical Metrology/i);
    }
  });
});
