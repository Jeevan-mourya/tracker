# Software Design Description (SDD)
## Optical Trajectory Metrology Workstation — Clean-Room System Architecture

| Document Field | Value |
| :--- | :--- |
| **Document ID** | `OTMW-SDD-001` |
| **Software Version** | `1.0.0` |
| **Software Classification** | Offline Post-Flight / Ground Optical Trajectory Analysis Tool (Non-Flight-Critical Ground Support Software) |
| **Origin Declaration** | Indigenous Clean-Room TypeScript/Electron Implementation — Zero Legacy GPL Java/SwingJS Source Compiled or Distributed; Air-Gapped Local Execution Only (Zero Outbound Network Calls) |
| **Traceability Basis** | `docs/SRS_GROUND_SUPPORT.md` (`REQ-SYNC`, `REQ-GEO`, `REQ-MET`, `REQ-PRV`, `REQ-SEC`) |

---

## 1. Layered Clean-Room Architecture

The workstation separates deterministic numerical computation, regulatory configuration, cryptographic provenance, UI presentation, and Electron OS/subprocess isolation into five strict layers:

```
+------------------------------------------------------------------------------+
|  LAYER 5: ELECTRON AIR-GAPPED HOST (electron/main.cjs, electron/preload.cjs) |
|  - BrowserWindow: sandbox:true, contextIsolation:true, nodeIntegration:false |
|  - webSecurity:true, AIR_GAPPED_CSP, onBeforeRequest HTTP(S) blocker         |
|  - Scoped IPC: transcode-legacy-video -> unpacked local ffmpeg.exe           |
+--------------------------------------+---------------------------------------+
                                       | contextBridge (window.electronVideoBridge)
+--------------------------------------v---------------------------------------+
|  LAYER 4: REACT UI & VISUALIZATION LAYER (src/App.tsx, src/components/*)     |
|  - DualVideoPlayerView, VideoPlayerView, PlotView, TableView                 |
|  - Modals: Triangulation, ClipSettings, Metrology, BIST, ReportBuilder       |
|  - Pure presentation + state dispatch (zero numerical physics solvers)       |
+--------------------------------------+---------------------------------------+
                                       | Pure function calls (immutable inputs)
+--------------------------------------v---------------------------------------+
|  LAYER 3: METROLOGY, PROVENANCE & REPORTING CORE (src/utils/*)               |
|  - Sync & Fusion: stereoSync.ts, stereoAnchorCommit.ts, stereoTemporalFusion |
|  - Calibration & 3D: calibration.ts, triangulation.ts, physics.ts            |
|  - Uncertainty & Physics: metrologyErrorEngine.ts, metrologicalTraceability  |
|  - Provenance & BIST: provenanceHash.ts, auditTrail.ts, bistVerificationSuite|
|  - Reports: reportNarrativeBuilder.ts, pdfLayoutEngine.ts, generatePdfReport |
|  - Persistence & Diagnostics: projectSerializer.ts, projectPersistence.ts,   |
|    diagnosticLog.ts                                                          |
+--------------------------------------+---------------------------------------+
                                       |
+--------------------------------------v---------------------------------------+
|  LAYER 2: CORE NUMERICAL MATH & MEDIA DECODERS (src/math/*, src/video/*)     |
|  - src/math/monocular6DoF.ts (3x3 Jacobi SVD Kabsch, POSIT, LM PnP)          |
|  - src/math/autoTracker.ts (deterministic sub-pixel template tracker)        |
|  - src/video/* (chunked AVI/MOV/GIF/CINE/MRAW/TIFF/sequence frame loaders)   |
+--------------------------------------+---------------------------------------+
                                       |
+--------------------------------------v---------------------------------------+
|  LAYER 1: IMMUTABLE CONFIGURATION & RELEASE SSOT (src/config/*)              |
|  - src/config/appReleaseMeta.ts (APP_VERSION, ISO 17025 clauses, clean-room) |
|  - src/config/metrologyStandardsProfile.ts (NABL-141, Table G.2, alpha table)|
+------------------------------------------------------------------------------+
```

---

## 2. End-to-End Deterministic Data Flow

```
 [Local Media Files] --(chunked SHA-256, zero full-RAM copy)--> [Media Provenance Digest]
         |
         v
 [UnifiedFrameSource / videoPtsExtractor.ts] (monotonic PTS, dt > 0)
         |
         v
 [Manual / AutoTracker Pixel Observations] --> Raw Immutable Streams (stepsCam1, stepsCam2)
         |
         v
 [stereoAnchorCommit.ts -> stereoSync.ts] (tau = t - t_anchor; preserves tau < 0;
         |                                 Event Span Lock pins interior anchor at tau = 0)
         v
 [stereoTemporalFusion.ts] (Fritsch-Carlson PCHIP onto common event-time grid)
         |
         v
 [metrologicalTraceability.ts] (non-mutating L_eff = L_0 * (1 + alpha*(T - 20)),
         |                      Cramer 1993 / Davis 1992 a(T, P, RH), cert expiry check)
         v
 [calibration.ts / triangulation.ts / monocular6DoF.ts / physics.ts]
   - Brown-Conrady undistortion (bounded Newton-Raphson)
   - Hartley 11-param DLT + Householder QR 4x3 + opposing-camera/principal-plane guards
   - 3x3 Jacobi SVD Kabsch + LM PnP (6-DOF)
   - Non-uniform Fritsch-Carlson PCHIP kinematics (v, a, omega, alpha)
         |
         v
 [metrologyErrorEngine.ts] (NABL-141/GUM Type A+B RSS, Welch-Satterthwaite nu_eff,
         |                  Table G.2 k_95.45, Cl. 7.8.6 Guard-Band conformity)
         v
 [auditTrail.ts] (GENESIS-linked SHA-256 UTC+05:30 IST operational ledger)
         |
         v
 [generatePdfReport.ts / pdfLayoutEngine.ts / TableView.tsx Certified CSV]
   - Live verifyAuditTrailIntegrity (INTACT vs TAMPER DETECTED)
   - ISO 17025 Cl. 7.8.2.1 Scope, Non-Partial Reproduction, Method Deviations, +05:30 (IST)
```

---

## 3. Core Architectural Invariants

1. **Non-Mutating Calibration & Raw Observation Preservation:**
   - Stored nominal scale-bar length $L_0$ (at $20.0\,^\circ\text{C}$) is never overwritten when ambient temperature $T$ changes; thermal expansion scaling is computed purely at evaluation time (`REQ-MET-005`).
   - Raw per-camera observations (`stepsCam1`, `stepsCam2`) are preserved unmodified across stereo anchor updates and re-fusion cycles (`REQ-SYNC-001`).
2. **Bounded Iterative Execution & Finite Arithmetic Guards:**
   - Every iterative numerical solver uses an explicit named iteration bound (`MAX_JACOBI_SVD_SWEEPS = 30`, `MAX_JACOBI_SVD12_SWEEPS = 35`, `MAX_BROWN_CONRADY_ITERATIONS = 25`, `MAX_UNDISTORT_NEWTON_ITERATIONS = 15`, `MAX_POSIT_ITERATIONS = 10`, `MAX_SAMPLING_PASSES = 64`, `MAX_TABLE_PROBE_ITERATIONS = 10_000`) and validates finite inputs/outputs (`Number.isFinite`) to eliminate infinite loops and silent `NaN` propagation (`REQ-SEC-003`).
3. **100% Deterministic Execution:**
   - Zero `Math.random()` calls exist anywhere in `src/` or `electron/`. UI entity identifiers use monotonic counters (`nextDeterministicUiId` in `src/utils/diagnosticLog.ts`), and timestamps in reports/BIST accept injectable clock functions (`now?: () => Date`) for bit-reproducible tests.
4. **Structured Diagnostic Handling:**
   - Core modules and Electron scripts never use empty `catch {}` blocks. Recoverable non-fatal failures invoke `recordSwallowedException(scope, error, context)` (in-memory bounded ring buffer) or emit prefixed `[ELECTRON-DIAG]` / `[ELECTRON-PRELOAD-DIAG]` warnings.
5. **Single Source of Truth for Release & Regulatory Metadata:**
   - `src/config/appReleaseMeta.ts` reads `package.json` `"version"` once (`1.0.0`), freezes `APP_RELEASE_META`, and supplies `APP_VERSION`, `SOFTWARE_CLASSIFICATION`, `CLEAN_ROOM_DECLARATION`, `APPLICABLE_STANDARDS`, `ISO_17025_DISCLOSURES`, and `formatIso17025MethodDeviations(...)` to PDF reports, Certified CSV headers, and BIST exports.

---

## 4. Electron Air-Gap Security Boundary

`electron/main.cjs` and `electron/preload.cjs` enforce defense-in-depth process and network isolation (`REQ-SEC-001`, `REQ-SEC-002`):

| Security Control | Configured Value | Implementation Location |
| :--- | :--- | :--- |
| **Renderer OS Sandbox** | `sandbox: true` | `electron/main.cjs` (`BrowserWindow.webPreferences`) |
| **Context Isolation** | `contextIsolation: true` | `electron/main.cjs` (`BrowserWindow.webPreferences`) |
| **Node.js Integration in Renderer** | `nodeIntegration: false` | `electron/main.cjs` (`BrowserWindow.webPreferences`) |
| **Web Security / Same-Origin** | `webSecurity: true` | `electron/main.cjs` (`BrowserWindow.webPreferences`) |
| **Content-Security-Policy** | `AIR_GAPPED_CSP` (`default-src 'self' 'unsafe-inline' blob: data:; script-src 'self' 'unsafe-inline'; connect-src 'self' blob: data:; ...`) | `electron/main.cjs` (`session.defaultSession.webRequest.onHeadersReceived`) |
| **Outbound Network Filter** | Cancels all `http://` and `https://` requests (excluding dev loopback when `NODE_ENV === 'development'`) | `electron/main.cjs` (`session.defaultSession.webRequest.onBeforeRequest`) |
| **Preload Surface** | Uses strictly `ipcRenderer` and `contextBridge` (zero direct Node `fs`/`path` imports); exposes only `window.electronVideoBridge.transcodeOrDecodeFile` | `electron/preload.cjs` |
| **Legacy Codec Subprocess** | Spawns unpacked local `ffmpeg.exe` via `child_process.spawn` with argument array (no shell interpolation) | `electron/main.cjs` (`ipcMain.handle('transcode-legacy-video', ...)`) |

---

## 5. Verification & Validation Boundary (Tier 1 vs. Tier 2)

- **Tier 1 (Software-Verified):** Architectural isolation settings (`sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`, `AIR_GAPPED_CSP`), clean-room packaging exclusions (`!java/**`, `!libjs/**`, `!tests/**`, `!docs/**`), static AST compliance, and pure numerical data flows are verified automatically on every build by `npm run lint` and `npx vitest run`.
- **Tier 2 (Physical Lab / Range V&V):** Host Windows OS hardening, physical network interface air-gapping, antivirus/whitelisting policy, and field instrumentation interfaces remain the responsibility of the Range IT / QA authority during site Installation Qualification (IQ).
