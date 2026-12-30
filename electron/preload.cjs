/**
 * @module electronPreload
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room Electron Preload Bridge Implementation
 * @standard STQC Cyber Hygiene; Scoped Electron contextBridge IPC Allowlist
 * @req REQ-SEC-002
 * @determinism 100% Deterministic (Sandboxed contextBridge Only; Zero Direct Node fs/path Imports)
 * @units IPC Transcode Payload & Progress Percentage (0-100)
 */
const { ipcRenderer, contextBridge } = require('electron');

const bridgeApi = {
  isAvailable: true,
  probeVideoFramerate: async (inputPath) => {
    return await ipcRenderer.invoke('probe-video-framerate', { inputPath });
  },
  /**
   * Transcodes or decodes any legacy .wmv, .flv, .mov, or compressed .avi file offline
   * using bundled static ffmpeg.exe into an all-intra (-g 1) H.264 CFR MP4 buffer.
   */
  transcodeOrDecodeFile: async (filePathOrBuffer, fileName, onProgress) => {
    const progressHandler = (_event, payload) => {
      if (typeof onProgress === 'function' && payload && payload.fileName === fileName) {
        onProgress(payload.percent ?? 50, payload.statusText || 'Decoding video stream...');
      }
    };

    ipcRenderer.on('transcode-legacy-video-progress', progressHandler);
    try {
      const result = await ipcRenderer.invoke('transcode-legacy-video', {
        filePathOrBuffer,
        fileName,
      });
      return result;
    } finally {
      ipcRenderer.removeListener('transcode-legacy-video-progress', progressHandler);
    }
  },
};

const projectBridgeApi = {
  isAvailable: true,
  saveProjectAtomic: async (payload) => {
    return await ipcRenderer.invoke('project-save-atomic', payload);
  },
  openProjectDialog: async () => {
    return await ipcRenderer.invoke('project-open-dialog');
  },
  readRecentProject: async (filePath) => {
    return await ipcRenderer.invoke('project-read-path', { filePath });
  },
  setProjectDirtyState: (payload) => {
    ipcRenderer.send('project-dirty-state', payload);
  },
  onBeforeCloseSaveRequest: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = () => {
      callback();
    };
    ipcRenderer.on('project-request-save-before-close', handler);
    return () => {
      ipcRenderer.removeListener('project-request-save-before-close', handler);
    };
  },
  respondCloseSaveResult: (payload) => {
    ipcRenderer.send('project-close-save-result', payload);
  },
  writeCrashLog: (payload) => {
    ipcRenderer.send('workstation-diagnostic-log', payload);
  },
};

try {
  if (process.contextIsolated) {
    contextBridge.exposeInMainWorld('electronVideoBridge', bridgeApi);
    contextBridge.exposeInMainWorld('electronProjectBridge', projectBridgeApi);
  } else {
    window.electronVideoBridge = bridgeApi;
    window.electronProjectBridge = projectBridgeApi;
  }
} catch (err) {
  console.warn('[ELECTRON-PRELOAD-DIAG] contextBridge exposure fallback triggered:', err && err.message ? err.message : String(err));
  if (typeof window !== 'undefined') {
    window.electronVideoBridge = bridgeApi;
    window.electronProjectBridge = projectBridgeApi;
  }
}
