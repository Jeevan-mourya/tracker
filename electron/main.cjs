/**
 * @module electronMain
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room Electron Host Implementation
 * @standard STQC Cyber Hygiene; Air-Gapped Electron Process & Network Isolation Policy
 * @req REQ-SEC-001, REQ-SEC-002, REQ-SEC-004
 * @determinism 100% Deterministic (sandbox:true, contextIsolation:true, nodeIntegration:false, webSecurity:true, AIR_GAPPED_CSP)
 * @units Local File Paths & Binary Video Buffers (Zero Outbound Network Calls)
 */
const { app, BrowserWindow, ipcMain, session, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

// Ensure hardware acceleration for smooth video & 3D canvas rendering and local media playback
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const AIR_GAPPED_CSP =
  "default-src 'self' 'unsafe-inline' blob: data:; " +
  "script-src 'self' 'unsafe-inline'; " +
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' blob: data:; " +
  "media-src 'self' blob: data: file:; " +
  "worker-src 'self' blob:; " +
  "font-src 'self' data:; " +
  "connect-src 'self' blob: data:;";

function configureAirGappedSecurityPolicy() {
  const defaultSession = session.defaultSession;
  if (!defaultSession) return;

  // Enforce strict offline Content-Security-Policy on all local responses
  defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = { ...(details.responseHeaders || {}) };
    delete responseHeaders['Content-Security-Policy'];
    delete responseHeaders['content-security-policy'];
    responseHeaders['Content-Security-Policy'] = [AIR_GAPPED_CSP];
    callback({ responseHeaders });
  });

  // Strictly block outbound http:// and https:// network requests (zero-telemetry air-gap enforcement)
  defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = String(details.url || '');
    const isHttp = /^https?:\/\//i.test(url);
    if (isHttp) {
      const isDevLoopback =
        process.env.NODE_ENV === 'development' &&
        /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url);
      if (!isDevLoopback) {
        callback({ cancel: true });
        return;
      }
    }
    callback({ cancel: false });
  });
}

let mainWindow = null;

const MAX_RECOVERY_JSON_BYTES = 50 * 1024 * 1024;
let projectDirtyState = {
  dirty: false,
  recoveryJson: '',
  defaultFileName: 'tracker_project.trk',
};
let forceCloseApproved = false;
let closeGuardInFlight = false;
let unresponsiveDialogOpen = false;

/**
 * Strictly local offline crash & diagnostic logger writing to `userData/logs/crash.log`.
 * Zero external network telemetry.
 */
function appendLocalCrashLog(category, detail) {
  try {
    const logDir = path.join(app.getPath('userData'), 'logs');
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    const logPath = path.join(logDir, 'crash.log');
    const serialized =
      typeof detail === 'string'
        ? detail
        : (() => {
            try {
              return JSON.stringify(detail);
            } catch {
              return String(detail);
            }
          })();
    const line = `[${new Date().toISOString()}] [${String(category || 'DIAG')}] ${serialized}\n`;
    fs.appendFileSync(logPath, line, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.warn(
      '[ELECTRON-CRASH-LOG] Failed to write local crash log:',
      err && err.message ? err.message : String(err)
    );
  }
}

ipcMain.on('project-dirty-state', (_event, payload) => {
  if (!payload || typeof payload !== 'object') return;
  const dirty = Boolean(payload.dirty);
  const rawRecovery = typeof payload.recoveryJson === 'string' ? payload.recoveryJson : '';
  const safeRecovery =
    rawRecovery.length > 0 && Buffer.byteLength(rawRecovery, 'utf8') <= MAX_RECOVERY_JSON_BYTES
      ? rawRecovery
      : projectDirtyState.recoveryJson;
  projectDirtyState = {
    dirty,
    recoveryJson: dirty ? safeRecovery : '',
    defaultFileName:
      typeof payload.defaultFileName === 'string' && payload.defaultFileName.trim()
        ? payload.defaultFileName.trim()
        : projectDirtyState.defaultFileName,
  };
});

ipcMain.on('workstation-diagnostic-log', (_event, payload) => {
  if (!payload || typeof payload !== 'object') return;
  appendLocalCrashLog(payload.category || 'RENDERER', payload.detail || payload);
});

/**
 * Resolves the bundled offline ffmpeg.exe binary from extraResources or ffmpeg-static.
 */
function resolveBundledFfmpegPath() {
  const candidates = [];

  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'ffmpeg.exe'));
    candidates.push(path.join(process.resourcesPath, 'ffmpeg'));
    candidates.push(path.join(process.resourcesPath, 'bin', 'ffmpeg.exe'));
    candidates.push(path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'ffmpeg-static', 'ffmpeg.exe'));
  }

  candidates.push(path.join(__dirname, '..', 'resources', 'ffmpeg.exe'));
  candidates.push(path.join(__dirname, '..', 'resources', 'ffmpeg'));

  try {
    const ffmpegStaticPath = require('ffmpeg-static');
    if (ffmpegStaticPath) {
      candidates.push(ffmpegStaticPath.replace('app.asar', 'app.asar.unpacked'));
      candidates.push(ffmpegStaticPath);
    }
  } catch (err) {
    console.warn('[ELECTRON-DIAG] Optional ffmpeg-static module unavailable:', err && err.message ? err.message : String(err));
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'ffmpeg';
}

function resolveBundledFfprobePath() {
  const candidates = [];
  const exeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';

  const bundledFfmpeg = resolveBundledFfmpegPath();
  if (bundledFfmpeg && bundledFfmpeg !== 'ffmpeg') {
    candidates.push(path.join(path.dirname(bundledFfmpeg), exeName));
  }

  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'bin', exeName));
    candidates.push(path.join(process.resourcesPath, 'ffmpeg', exeName));
    candidates.push(path.join(process.resourcesPath, exeName));
  }

  candidates.push(path.join(__dirname, '..', 'resources', 'bin', exeName));

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return 'ffprobe';
}

function parseFfprobeFraction(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0.1 && raw <= 1000000 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '0/0') return null;
  const slash = trimmed.indexOf('/');
  if (slash > 0) {
    const num = Number(trimmed.slice(0, slash));
    const den = Number(trimmed.slice(slash + 1));
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) {
      const val = num / den;
      return val > 0.1 && val <= 1000000 ? val : null;
    }
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0.1 && parsed <= 1000000 ? parsed : null;
}

/**
 * IPC Handler: Deterministic offline ffprobe container framerate & frame-count extraction.
 * Queries r_frame_rate, avg_frame_rate, nb_frames, duration, width, height, and CFR/VFR status.
 */
ipcMain.handle('probe-video-framerate', async (_event, payload) => {
  const inputPath = payload && typeof payload.inputPath === 'string' ? payload.inputPath.trim() : '';
  if (!inputPath || !fs.existsSync(inputPath)) {
    return { ok: false, error: 'Input video path does not exist on disk.' };
  }

  const ffprobeBin = resolveBundledFfprobePath();
  const args = [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=r_frame_rate,avg_frame_rate,nb_frames,duration,width,height',
    '-show_entries',
    'format=duration',
    inputPath,
  ];

  return new Promise((resolve) => {
    const proc = spawn(ffprobeBin, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve(result);
    };

    const killTimer = setTimeout(() => {
      try {
        proc.kill();
      } catch (err) {
        console.warn('[ffprobe] kill failed:', err && err.message ? err.message : String(err));
      }
      finish({ ok: false, error: 'ffprobe timed out.' });
    }, 6000);

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    proc.on('error', (err) => {
      finish({ ok: false, error: err && err.message ? err.message : 'ffprobe spawn failed.' });
    });
    proc.on('close', (code) => {
      if (code !== 0 || !stdout.trim()) {
        finish({ ok: false, error: stderr.trim() || `ffprobe exited with code ${code}` });
        return;
      }
      try {
        const parsed = JSON.parse(stdout);
        const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : null;
        if (!stream) {
          finish({ ok: false, error: 'No video stream found in container.' });
          return;
        }
        const rFrameRate = parseFfprobeFraction(stream.r_frame_rate);
        const avgFrameRate = parseFfprobeFraction(stream.avg_frame_rate);
        const containerFps = avgFrameRate || rFrameRate;
        if (!containerFps) {
          finish({ ok: false, error: 'ffprobe returned no valid frame rate.' });
          return;
        }
        const isVfr =
          Boolean(rFrameRate && avgFrameRate) &&
          Math.abs(rFrameRate - avgFrameRate) / Math.max(rFrameRate, avgFrameRate) > 0.025;
        const nbFramesRaw = Number(stream.nb_frames);
        const streamDurRaw = Number(stream.duration);
        const fmtDurRaw = parsed.format ? Number(parsed.format.duration) : NaN;
        const durationSec =
          Number.isFinite(streamDurRaw) && streamDurRaw > 0
            ? streamDurRaw
            : Number.isFinite(fmtDurRaw) && fmtDurRaw > 0
              ? fmtDurRaw
              : null;
        const frameCount =
          Number.isFinite(nbFramesRaw) && nbFramesRaw > 0
            ? Math.round(nbFramesRaw)
            : durationSec
              ? Math.max(1, Math.round(durationSec * containerFps))
              : null;
        const width = Number.isFinite(Number(stream.width)) && Number(stream.width) > 0 ? Number(stream.width) : null;
        const height = Number.isFinite(Number(stream.height)) && Number(stream.height) > 0 ? Number(stream.height) : null;

        finish({
          ok: true,
          rFrameRate,
          avgFrameRate,
          containerFps,
          frameCount,
          durationSec,
          width,
          height,
          isVfr,
        });
      } catch (parseErr) {
        finish({
          ok: false,
          error: parseErr instanceof Error ? parseErr.message : 'Failed to parse ffprobe JSON.',
        });
      }
    });
  });
});

/**
 * IPC Handler: Transcodes .wmv, .flv, .mov, and compressed .avi files 100% offline
 * into an all-intra (-g 1) CFR H.264 MP4 stream for sub-frame accurate kinematic scrubbing.
 */
ipcMain.handle('transcode-legacy-video', async (event, payload) => {
  const { filePathOrBuffer, fileName = 'capture.wmv' } = payload || {};
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-codec-bridge-'));
  const safeBase = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
  const inputPath =
    typeof filePathOrBuffer === 'string' && fs.existsSync(filePathOrBuffer)
      ? filePathOrBuffer
      : path.join(tmpDir, safeBase);
  const outputPath = path.join(tmpDir, `${safeBase}_all_intra.mp4`);

  try {
    if (typeof filePathOrBuffer !== 'string') {
      const nodeBuf = Buffer.from(filePathOrBuffer);
      fs.writeFileSync(inputPath, nodeBuf);
    }

    const ffmpegBin = resolveBundledFfmpegPath();
    if (!ffmpegBin || (ffmpegBin !== 'ffmpeg' && !fs.existsSync(ffmpegBin))) {
      throw new Error(
        `Bundled offline FFmpeg binary was not found on disk (${ffmpegBin || 'null'}). Verify extraResources/asarUnpack packaging.`
      );
    }

    event.sender.send('transcode-legacy-video-progress', {
      fileName,
      percent: 15,
      statusText: `Decoding WMV/FLV Codec for Frame-Accurate Analysis (15%)...`,
    });

    await new Promise((resolve, reject) => {
      const args = [
        '-y',
        '-i',
        inputPath,
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '18',
        '-g',
        '1',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-an',
        outputPath,
      ];

      const proc = spawn(ffmpegBin, args, { windowsHide: true });
      let durationSec = 0;

      proc.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        const durMatch = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (durMatch) {
          durationSec =
            parseInt(durMatch[1], 10) * 3600 +
            parseInt(durMatch[2], 10) * 60 +
            parseFloat(durMatch[3]);
        }
        const timeMatch = text.match(/time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (timeMatch && durationSec > 0) {
          const curSec =
            parseInt(timeMatch[1], 10) * 3600 +
            parseInt(timeMatch[2], 10) * 60 +
            parseFloat(timeMatch[3]);
          const pct = Math.max(15, Math.min(95, Math.round((curSec / durationSec) * 100)));
          event.sender.send('transcode-legacy-video-progress', {
            fileName,
            percent: pct,
            statusText: `Decoding WMV/FLV Codec for Frame-Accurate Analysis (${pct}%)...`,
          });
        }
      });

      proc.on('error', (err) => reject(err));
      proc.on('close', (code) => {
        if (code === 0 && fs.existsSync(outputPath)) {
          resolve();
        } else {
          reject(new Error(`FFmpeg exited with code ${code}`));
        }
      });
    });

    const outBuf = fs.readFileSync(outputPath);
    const arrayBuffer = outBuf.buffer.slice(outBuf.byteOffset, outBuf.byteOffset + outBuf.byteLength);

    return {
      success: true,
      mp4Buffer: arrayBuffer,
      mp4FilePath: outputPath,
    };
  } catch (err) {
    return {
      success: false,
      error: err && err.message ? err.message : 'Offline FFmpeg transcode failed',
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      console.warn('[ELECTRON-DIAG] Temporary transcode directory cleanup failed:', cleanupErr && cleanupErr.message ? cleanupErr.message : String(cleanupErr));
    }
  }
});

const MAX_PROJECT_READ_BYTES = 250 * 1024 * 1024;
const ALLOWED_PROJECT_EXTENSIONS = new Set(['.trk', '.json', '.zip', '.trz']);
const approvedProjectPaths = new Set();

/**
 * Atomic project file writer:
 * 1. Writes UTF-8 payload to a sibling temporary file (`<target>.<pid>.<ts>.tmp`)
 * 2. Flushes kernel buffers via `fs.fsyncSync(fd)` before closing
 * 3. Reads back the temporary file and verifies byte length, SHA-256 hash, and JSON/XML syntax
 * 4. Atomically renames temp file over target path so truncated/corrupt files are never left on disk
 */
function atomicWriteAndVerifyProjectFile(targetPath, contentString, formatKind) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('Target project file path is empty.');
  }
  if (typeof contentString !== 'string' || contentString.length === 0) {
    throw new Error('Project payload is empty; refusing to overwrite target file.');
  }

  const resolvedTarget = path.resolve(targetPath);
  const parentDir = path.dirname(resolvedTarget);
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }

  const expectedBuf = Buffer.from(contentString, 'utf8');
  const expectedSha256 = crypto.createHash('sha256').update(expectedBuf).digest('hex');
  const tmpPath = `${resolvedTarget}.${process.pid}.${Date.now()}.tmp`;

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    let offset = 0;
    while (offset < expectedBuf.length) {
      const written = fs.writeSync(fd, expectedBuf, offset, expectedBuf.length - offset);
      if (written <= 0) {
        throw new Error('Short write while flushing temporary project file.');
      }
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    // Read-back verification BEFORE atomic rename
    const readBackBuf = fs.readFileSync(tmpPath);
    if (readBackBuf.length !== expectedBuf.length) {
      throw new Error(
        `Read-back size mismatch (${readBackBuf.length} vs ${expectedBuf.length} bytes).`
      );
    }
    const actualSha256 = crypto.createHash('sha256').update(readBackBuf).digest('hex');
    if (actualSha256 !== expectedSha256) {
      throw new Error('Read-back SHA-256 verification failed before atomic rename.');
    }

    const readBackText = readBackBuf.toString('utf8');
    if (formatKind === 'xml') {
      const opens = (readBackText.match(/<object\b/gi) || []).length;
      const closes = (readBackText.match(/<\/object>/gi) || []).length;
      if (opens === 0 || opens !== closes) {
        throw new Error('Read-back XML structure verification failed.');
      }
    } else {
      const parsed = JSON.parse(readBackText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Read-back JSON root verification failed.');
      }
    }

    fs.renameSync(tmpPath, resolvedTarget);
    return {
      filePath: resolvedTarget,
      fileName: path.basename(resolvedTarget),
      byteLength: expectedBuf.length,
      fileSha256: expectedSha256,
    };
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        console.warn('[ELECTRON-DIAG] Failed to close temp project fd:', closeErr && closeErr.message ? closeErr.message : String(closeErr));
      }
    }
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (unlinkErr) {
        console.warn('[ELECTRON-DIAG] Failed to clean up temp project file:', unlinkErr && unlinkErr.message ? unlinkErr.message : String(unlinkErr));
      }
    }
    throw err;
  }
}

ipcMain.handle('project-save-atomic', async (_event, payload) => {
  try {
    const {
      content,
      defaultFileName = 'tracker_project.trk',
      targetPath,
      forceSaveAs = false,
      formatKind = 'json',
    } = payload || {};

    let resolvedTarget =
      !forceSaveAs && typeof targetPath === 'string' && targetPath.trim()
        ? path.resolve(targetPath.trim())
        : null;

    if (!resolvedTarget) {
      const filters =
        formatKind === 'xml'
          ? [
              { name: 'OSP Tracker XML Project (*.trk)', extensions: ['trk', 'xml'] },
              { name: 'All Files', extensions: ['*'] },
            ]
          : [
              { name: 'Tracker Project (*.trk)', extensions: ['trk'] },
              { name: 'JSON Project (*.json)', extensions: ['json'] },
              { name: 'All Files', extensions: ['*'] },
            ];
      const dialogResult = await dialog.showSaveDialog(mainWindow || undefined, {
        title: formatKind === 'xml' ? 'Export OSP Tracker XML (.trk)' : 'Save Project (.trk)',
        defaultPath: defaultFileName,
        filters,
      });
      if (dialogResult.canceled || !dialogResult.filePath) {
        return { success: false, cancelled: true };
      }
      resolvedTarget = path.resolve(dialogResult.filePath);
    }

    const written = atomicWriteAndVerifyProjectFile(resolvedTarget, content, formatKind);
    approvedProjectPaths.add(written.filePath);
    if (formatKind !== 'xml') {
      projectDirtyState = {
        ...projectDirtyState,
        dirty: false,
        recoveryJson: '',
      };
    }
    return {
      success: true,
      ...written,
    };
  } catch (err) {
    return {
      success: false,
      error: err && err.message ? err.message : 'Atomic project save failed',
    };
  }
});

ipcMain.handle('project-open-dialog', async () => {
  try {
    const dialogResult = await dialog.showOpenDialog(mainWindow || undefined, {
      title: 'Open Tracker Project or Bundle',
      properties: ['openFile'],
      filters: [
        { name: 'Tracker Projects & Bundles (*.trk, *.json, *.zip, *.trz)', extensions: ['trk', 'json', 'zip', 'trz'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (dialogResult.canceled || !dialogResult.filePaths || dialogResult.filePaths.length === 0) {
      return { success: false, cancelled: true };
    }
    const chosenPath = path.resolve(dialogResult.filePaths[0]);
    const stat = fs.statSync(chosenPath);
    if (!stat.isFile()) {
      return { success: false, error: 'Selected path is not a readable file.' };
    }
    if (stat.size > MAX_PROJECT_READ_BYTES) {
      return {
        success: false,
        error: `Selected project file exceeds 250 MB safety cap (${(stat.size / (1024 * 1024)).toFixed(1)} MB).`,
      };
    }
    const buf = fs.readFileSync(chosenPath);
    const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    approvedProjectPaths.add(chosenPath);
    return {
      success: true,
      filePath: chosenPath,
      fileName: path.basename(chosenPath),
      arrayBuffer,
    };
  } catch (err) {
    return {
      success: false,
      error: err && err.message ? err.message : 'Failed to open project file from disk',
    };
  }
});

ipcMain.handle('project-read-path', async (_event, payload) => {
  try {
    const rawPath = payload && typeof payload.filePath === 'string' ? payload.filePath.trim() : '';
    if (!rawPath) {
      return { success: false, error: 'No project file path provided.' };
    }
    const resolvedPath = path.resolve(rawPath);
    const ext = path.extname(resolvedPath).toLowerCase();
    if (!approvedProjectPaths.has(resolvedPath) && !ALLOWED_PROJECT_EXTENSIONS.has(ext)) {
      return {
        success: false,
        error: `Refused to read unsupported file extension "${ext || '(none)'}".`,
      };
    }
    if (!fs.existsSync(resolvedPath)) {
      return {
        success: false,
        error: `Project file no longer exists on disk: ${resolvedPath}`,
      };
    }
    const stat = fs.statSync(resolvedPath);
    if (!stat.isFile() || stat.size > MAX_PROJECT_READ_BYTES) {
      return {
        success: false,
        error: 'Target project path is invalid or exceeds 250 MB safety cap.',
      };
    }
    const buf = fs.readFileSync(resolvedPath);
    const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    approvedProjectPaths.add(resolvedPath);
    return {
      success: true,
      filePath: resolvedPath,
      fileName: path.basename(resolvedPath),
      arrayBuffer,
    };
  } catch (err) {
    return {
      success: false,
      error: err && err.message ? err.message : 'Failed to read recent project file',
    };
  }
});

function getAppIcon() {
  const rootDir = path.join(__dirname, '..');
  const icoPath = path.join(rootDir, 'build', 'icon.ico');
  const pngPath = path.join(rootDir, 'build', 'icon.png');
  const publicPng = path.join(rootDir, 'public', 'icon.png');
  const publicIco = path.join(rootDir, 'public', 'icon.ico');

  if (process.platform === 'win32') {
    if (fs.existsSync(icoPath)) return icoPath;
    if (fs.existsSync(publicIco)) return publicIco;
  }
  if (fs.existsSync(pngPath)) return pngPath;
  if (fs.existsSync(publicPng)) return publicPng;
  return undefined;
}

function createWindow() {
  const icon = getAppIcon();

  mainWindow = new BrowserWindow({
    width: 1366,
    height: 860,
    minWidth: 1080,
    minHeight: 650,
    icon,
    title: 'Tracker Video Analysis - 2D, 3D Stereo & 6-DOF Kinematics Workstation',
    backgroundColor: '#181B20',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });

  const devUrl = process.env.ELECTRON_START_URL;
  const distIndex = path.join(__dirname, '../dist/index.html');

  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else if (fs.existsSync(distIndex)) {
    mainWindow.loadFile(distIndex);
  } else {
    mainWindow.loadURL('http://localhost:3000').catch(() => {
      mainWindow.loadFile(path.join(__dirname, '..', 'index.html'));
    });
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // Graceful unsaved-changes close guard: flushes atomic recovery snapshot before prompting Save/Discard/Cancel
  mainWindow.on('close', (event) => {
    if (forceCloseApproved || !projectDirtyState.dirty) {
      return;
    }
    event.preventDefault();
    if (closeGuardInFlight) return;
    closeGuardInFlight = true;

    (async () => {
      try {
        if (projectDirtyState.recoveryJson) {
          try {
            const recoveryPath = path.join(
              app.getPath('userData'),
              'recovery',
              'autosave_recovery.trk'
            );
            atomicWriteAndVerifyProjectFile(recoveryPath, projectDirtyState.recoveryJson, 'json');
          } catch (recErr) {
            appendLocalCrashLog('close-recovery-write-failed', {
              message: recErr && recErr.message ? recErr.message : String(recErr),
            });
          }
        }

        if (!mainWindow || mainWindow.isDestroyed()) {
          closeGuardInFlight = false;
          return;
        }

        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: 'Unsaved Metrology Changes',
          message: 'You have unsaved changes in this tracking project.',
          detail:
            'A crash-safe recovery snapshot has been flushed locally. Select Save to save your .trk file before exiting, Discard to close without saving, or Cancel to continue working.',
          buttons: ['Save', 'Discard', 'Cancel'],
          defaultId: 0,
          cancelId: 2,
          noLink: true,
        });

        if (response === 2) {
          closeGuardInFlight = false;
          return;
        }

        if (response === 1) {
          projectDirtyState.dirty = false;
          forceCloseApproved = true;
          closeGuardInFlight = false;
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.close();
          }
          return;
        }

        // Response 0: Save before closing (bounded with 15s safety timeout so close never hangs)
        const saveResult = await new Promise((resolve) => {
          let settled = false;
          const onResult = (_ev, res) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(Boolean(res && res.saved));
          };
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            ipcMain.removeListener('project-close-save-result', onResult);
            appendLocalCrashLog('close-save-timeout', { timeoutMs: 15000 });
            resolve(false);
          }, 15000);
          ipcMain.once('project-close-save-result', onResult);
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('project-request-save-before-close');
          } else {
            clearTimeout(timer);
            ipcMain.removeListener('project-close-save-result', onResult);
            resolve(false);
          }
        });

        if (saveResult) {
          projectDirtyState.dirty = false;
          forceCloseApproved = true;
          closeGuardInFlight = false;
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.close();
          }
        } else {
          closeGuardInFlight = false;
        }
      } catch (guardErr) {
        appendLocalCrashLog('close-guard-error', {
          message: guardErr && guardErr.message ? guardErr.message : String(guardErr),
        });
        closeGuardInFlight = false;
      }
    })();
  });

  // Render-process crash recovery handler (writes local crash log, zero telemetry)
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    appendLocalCrashLog('render-process-gone', {
      reason: details ? details.reason : 'unknown',
      exitCode: details ? details.exitCode : -1,
    });
    if (!details || details.reason === 'clean-exit') return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    dialog
      .showMessageBox(mainWindow, {
        type: 'error',
        title: 'Workstation Renderer Interrupted',
        message: 'The graphics/analysis renderer exited unexpectedly.',
        detail: `Reason: ${details.reason} (code ${details.exitCode}). A local diagnostic entry was saved to userData/logs/crash.log. Reload to recover your auto-saved session?`,
        buttons: ['Reload Workstation', 'Close'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      .then(({ response }) => {
        if (response === 0 && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.reload();
        }
      })
      .catch((dlgErr) => {
        appendLocalCrashLog('render-gone-dialog-error', String(dlgErr));
      });
  });

  // Main-window unresponsive recovery handler
  mainWindow.on('unresponsive', () => {
    appendLocalCrashLog('window-unresponsive', {
      pid: process.pid,
      dirty: projectDirtyState.dirty,
    });
    if (unresponsiveDialogOpen || !mainWindow || mainWindow.isDestroyed()) return;
    unresponsiveDialogOpen = true;
    dialog
      .showMessageBox(mainWindow, {
        type: 'warning',
        title: 'Workstation Temporarily Busy',
        message: 'The workstation interface is taking longer than expected to respond.',
        detail:
          'You can wait for the current computation to finish or reload the workstation (auto-saved data is preserved locally).',
        buttons: ['Keep Waiting', 'Reload Workstation'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      .then(({ response }) => {
        unresponsiveDialogOpen = false;
        if (response === 1 && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.reload();
        }
      })
      .catch((dlgErr) => {
        unresponsiveDialogOpen = false;
        appendLocalCrashLog('unresponsive-dialog-error', String(dlgErr));
      });
  });

  mainWindow.on('closed', () => {
    forceCloseApproved = false;
    closeGuardInFlight = false;
    unresponsiveDialogOpen = false;
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  configureAirGappedSecurityPolicy();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
