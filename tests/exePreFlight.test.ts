import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();

describe('Gate 4 — Windows .EXE & Offline FFmpeg Pre-Flight Packaging Audit', () => {
  it('1. guarantees relative ./assets/ paths in vite.config.ts AND freshly compiled dist/index.html', () => {
    const viteConfig = fs.readFileSync(path.join(rootDir, 'vite.config.ts'), 'utf-8');
    expect(viteConfig).toContain("base: './'");

    const distIndexPath = path.join(rootDir, 'dist', 'index.html');
    expect(fs.existsSync(distIndexPath), 'dist/index.html must exist after npm run build').toBe(true);

    const distHtml = fs.readFileSync(distIndexPath, 'utf-8');
    expect(distHtml).toContain('./assets/');
    expect(distHtml).not.toMatch(/(?:src|href)="\/assets\//);
  });

  it('2. eliminates electron.js entry-point conflict and verifies canonical electron/main.cjs paths', () => {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8'));
    expect(pkgJson.main).toBe('electron/main.cjs');
    expect(fs.existsSync(path.join(rootDir, 'electron', 'main.cjs'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, 'electron', 'preload.cjs'))).toBe(true);
    expect(
      fs.existsSync(path.join(rootDir, 'electron.js')),
      'Conflicting legacy root electron.js must be removed'
    ).toBe(false);

    const mainCjs = fs.readFileSync(path.join(rootDir, 'electron', 'main.cjs'), 'utf-8');
    expect(mainCjs).toContain("preload: path.join(__dirname, 'preload.cjs')");
    expect(mainCjs).toContain("path.join(__dirname, '../dist/index.html')");
  });

  it('3. prevents app.asar spawn ENOENT for bundled ffmpeg.exe (asarUnpack + extraResources + fs.existsSync + release-exe)', () => {
    const builderConfig = JSON.parse(fs.readFileSync(path.join(rootDir, 'electron-builder.json'), 'utf-8'));
    const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8'));

    expect(builderConfig.directories.output).toBe('release-exe');
    expect(pkgJson.build.directories.output).toBe('release-exe');
    expect(builderConfig.files).not.toContain('electron.js');
    expect(builderConfig.files).toContain('electron/**/*');
    expect(builderConfig.asarUnpack).toContain('**/node_modules/ffmpeg-static/**');
    expect(builderConfig.extraResources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: 'node_modules/ffmpeg-static/ffmpeg.exe',
          to: 'ffmpeg.exe',
        }),
      ])
    );

    const mainCjs = fs.readFileSync(path.join(rootDir, 'electron', 'main.cjs'), 'utf-8');
    expect(mainCjs).toContain("path.join(process.resourcesPath, 'ffmpeg.exe')");
    expect(mainCjs).toContain("replace('app.asar', 'app.asar.unpacked')");
    expect(mainCjs).toContain('fs.existsSync(candidate)');
    expect(mainCjs).toContain('fs.existsSync(ffmpegBin)');
  });

  it('4. verifies 1:1 IPC channel wiring across preload.cjs, main.cjs, universalVideoDecoder.ts, and Windows CI smoke workflow', () => {
    const mainCjs = fs.readFileSync(path.join(rootDir, 'electron', 'main.cjs'), 'utf-8');
    const preloadCjs = fs.readFileSync(path.join(rootDir, 'electron', 'preload.cjs'), 'utf-8');
    const decoderTs = fs.readFileSync(path.join(rootDir, 'src', 'video', 'universalVideoDecoder.ts'), 'utf-8');
    const workflowYml = fs.readFileSync(
      path.join(rootDir, '.github', 'workflows', 'build-windows-exe.yml'),
      'utf-8'
    );

    // 1:1 IPC invoke and progress channel names
    expect(mainCjs).toContain("ipcMain.handle('transcode-legacy-video'");
    expect(preloadCjs).toContain("ipcRenderer.invoke('transcode-legacy-video'");
    expect(mainCjs).toContain("event.sender.send('transcode-legacy-video-progress'");
    expect(preloadCjs).toContain("ipcRenderer.on('transcode-legacy-video-progress'");
    expect(preloadCjs).toContain('transcodeOrDecodeFile');
    expect(decoderTs).toContain('window.electronVideoBridge.transcodeOrDecodeFile');

    // Duplicate legacy workflow must be removed; primary workflow must enforce all post-build smoke checks
    expect(fs.existsSync(path.join(rootDir, '.github', 'workflows', 'build.yml'))).toBe(false);
    expect(workflowYml).toContain('npx tsc --noEmit');
    expect(workflowYml).toContain('npx vitest run');
    expect(workflowYml).toContain('ffmpeg-static');
    expect(workflowYml).toContain('release-exe');
    expect(workflowYml).toContain('& $ffmpegPath -version');
    expect(workflowYml).toContain('50 * 1024 * 1024');
  });
});
