# Software Requirements Specification (SRS)
## Optical Trajectory Metrology Workstation — Ground Support Software

| Document Field | Value |
| :--- | :--- |
| **Document ID** | `OTMW-SRS-001` |
| **Software Version** | `1.0.0` |
| **Software Classification** | Offline Post-Flight / Ground Optical Trajectory Analysis Tool (Non-Flight-Critical Ground Support Software) |
| **Origin Declaration** | Indigenous Clean-Room TypeScript/Electron Implementation — Zero Legacy GPL Java/SwingJS Source Compiled or Distributed; Air-Gapped Local Execution Only (Zero Outbound Network Calls) |
| **Applicable Standards** | NABL-141 Issue 04; JCGM 100:2008 (GUM); IS/ISO/IEC 17025:2017 (Cl. 7.8.2 & 7.8.6); ISO 1151-1; FIPS 180-4 |
| **Primary Unit System** | SI (`m`, `s`, `m/s`, `m/s^2`, `kg`, `J`, `deg`/`rad`, `degC`, `hPa`, `% RH`, `px`) |

---

## 1. Scope and Operating Environment

This Software Requirements Specification (SRS) defines the atomic, testable functional, metrological, provenance, and cyber-hygiene requirements for the **Optical Trajectory Metrology Workstation (`v1.0.0`)**.

- **Intended Use:** Offline post-flight optical trajectory extraction, dual-camera 3D triangulation, monocular 6-DOF rigid-body pose estimation, JCGM 100 / NABL-141 uncertainty propagation, and IS/ISO/IEC 17025:2017 technical report generation on standalone Windows x64 workstations.
- **Explicit Exclusion:** This software is strictly non-flight-critical ground-support analysis software. It does not interface with live airborne avionics, range flight-termination actuators, or real-time telemetry uplinks.
- **Operating Environment:** Air-gapped Windows 10/11 x64 desktop (Electron sandboxed renderer + local unpacked `ffmpeg.exe` subprocess) with zero outbound network connectivity.

---

## 2. Verification & Validation Boundary (Tier 1 vs. Tier 2)

| Verification Tier | Scope | Authority & Artifacts |
| :--- | :--- | :--- |
| **Tier 1 — Software-Verified (Automated / Deterministic)** | Numerical correctness of DLT, Kabsch/PnP, Brown-Conrady, Fritsch-Carlson PCHIP, GUM/Welch-Satterthwaite/Table G.2 propagation, guard-band decision logic, SHA-256 hash-chaining, ISO 17025 report formatting, static AST rules, and Electron air-gap policy against synthetic analytical ground truth. | Automated Vitest suite (`tests/*.test.ts`), `npm run lint` (`tsc --noEmit` + `scripts/staticComplianceAudit.mjs`), and in-app 6-check Built-In Self-Test (`BIST-01`..`BIST-06`). |
| **Tier 2 — Independent Physical Lab / Range V&V (Outside Software Scope)** | Physical accuracy of range cameras, CSIR-NPL scale-bar artifact calibration certificates, optical lens distortion calibration under field temperature gradients, hardware IRIG-B timecode generator lock/jitter, range barometer/hygrometer/thermometer calibration, physical drop-test witness targets, and workstation physical air-gap inspection. | Accredited metrology laboratory (CSIR-NPL / NABL), Range Instrumentation Authority, and Range Safety Officer (RSO) per `docs/SVV_ACCEPTANCE_PROTOCOL.md`. |

---

## 3. Atomic Functional, Metrological, Provenance & Security Requirements

### 3.1 Stereo Synchronization & Temporal Integrity (`REQ-SYNC`)

- **`REQ-SYNC-001` (Canonical Dual-Camera Anchor Commit & Live Stereo Refusion):** Every operator action that modifies stereo anchor frames (`anchorFrameCam1`, `anchorFrameCam2`), sync mode, camera frame rates (`fpsCam1`, `fpsCam2`), or trimmed clip windows shall pass through a single pure commit pipeline (`commitStereoSyncAndRefuse` / `buildStereoAnchorCommitPlan`) that synchronously re-fuses raw per-camera observations (`stepsCam1`, `stepsCam2`) without mutating raw observations and records an `ANCHOR_SYNC` audit entry.
- **`REQ-SYNC-002` (Negative Pre-Trigger Time Preservation):** Relative event time $\tau = t - t_{\text{anchor}}$ (in `s`) shall preserve negative pre-trigger values ($\tau < 0\text{ s}$) across stereo fusion, playback scrubbing, data tables, and 6-channel graphing without clamping $\tau$ to $0$.
- **`REQ-SYNC-003` (Event Span Lock Piecewise Linear Anchor Mapping):** Under `Event Span Lock` synchronization mode, Camera 2 frame mapping shall evaluate piecewise linearly around the active anchor pair (`[start..anchor] -> [minTau, 0]` and `[anchor..end] -> [0, maxTau]`) so interior anchors remain pinned strictly at $\tau = 0\text{ s}$.
- **`REQ-SYNC-004` (IRIG-B Timecode Alignment & Sub-Frame Residual Logging):** When external IRIG-B epoch timestamps are configured, the synchronization engine shall compute absolute UTC/IST epoch offset and sub-frame synchronization residual (in `s` and `ms`), propagate temporal skew into 3D motion uncertainty, and emit the IRIG-B epoch and residual in Certified CSV and PDF reports.
- **`REQ-SYNC-005` (Monotonic Non-Uniform PTS Extraction & Multi-Rate Fusion):** Media presentation timestamps (PTS, in `s`) extracted from container/raw frame sources shall be strictly monotonic ($\Delta t_i > 0$), and multi-rate dual-camera streams (`fpsCam1 != fpsCam2`) shall be fused onto the common event-time grid via shape-preserving Fritsch-Carlson PCHIP interpolation without ringing overshoot.

### 3.2 Optical Calibration, 3D Triangulation & 6-DOF Kinematics (`REQ-GEO`)

- **`REQ-GEO-001` (Hartley-Normalized 11-Parameter DLT Calibration & Conditioning Gate):** Empirical 3D camera calibration shall apply isotropic Hartley 2D/3D normalization prior to solving the 11-parameter Direct Linear Transform (DLT) projection matrix $P \in \mathbb{R}^{3\times 4}$ via bounded Jacobi SVD, denormalize analytically, and enforce profile-driven matrix condition number and reprojection residual cutoffs (`maxConditionNumber`, `maxReprojRejectionPx`).
- **`REQ-GEO-002` (Handedness-Invariant Projective Ray Orientation & Degenerate-Geometry Guards):** 3D DLT triangulation shall solve the row-normalized $4\times 3$ least-squares system via Householder QR (`solveLeastSquaresQR4x3`), orient projective depth sign ($w_c > 0$) against the calibration control-point centroid (invariant to image-v-down / world-Y-up handedness), and reject degenerate rays failing minimum stereo convergence angle, anti-parallel opposing cameras ($\hat{v}_1 \cdot \hat{v}_2 < -\cos\theta_{\min}$), or principal-plane singularities.
- **`REQ-GEO-003` (Bounded 3×3 Jacobi SVD Kabsch Pose & LM PnP on Slender 50:1 Bodies):** Monocular 6-DOF pose recovery shall compute 3D rigid-body rotation $R \in SO(3)$ ($\det(R) = +1$) and translation $t \in \mathbb{R}^3$ via bounded 3×3 Jacobi SVD (`MAX_JACOBI_SVD_SWEEPS = 30`) and bounded Levenberg-Marquardt PnP refinement, achieving rotation error $< 10^{-9}\text{ rad}$ on noiseless 50:1 aspect-ratio slender-body marker constellations.
- **`REQ-GEO-004` (Brown-Conrady 5-Parameter Distortion Forward & Bounded Inverse):** Optical distortion compensation shall implement forward Brown-Conrady radial/tangential distortion $(k_1, k_2, p_1, p_2, k_3)$ and bounded Newton-Raphson inversion (`MAX_BROWN_CONRADY_ITERATIONS`, `MAX_UNDISTORT_NEWTON_ITERATIONS`) with finite input/output guards and round-trip pixel recovery error $< 10^{-6}\text{ px}$.
- **`REQ-GEO-005` (Non-Uniform Fritsch-Carlson PCHIP Kinematics):** Translational velocity ($\text{m/s}$), translational acceleration ($\text{m/s}^2$), and rotational rates ($\text{deg/s}$, $\text{deg/s}^2$) over uniform or non-uniform timestamps shall be differentiated via monotonic Fritsch-Carlson PCHIP derivatives, recovering constant gravitational acceleration ($g = 9.80665\text{ m/s}^2$) on noiseless non-uniform parabolic drop trajectories to $< 10^{-9}\text{ m/s}^2$.
- **`REQ-GEO-006` (ISO 1151-1 / ENU & NED Sign Convention Consistency):** All translational axes, Euler attitude angles (Roll, Pitch, Yaw), body rates, and plotted channels shall apply the active coordinate convention (`ENU_Z_UP`, `ISO_1151_NED`, or configured range axis polarity) consistently across numerical outputs, tables, and 6-channel plots.

### 3.3 Metrology Uncertainty, Ambient Range Physics & ISO 17025 Reporting (`REQ-MET`)

- **`REQ-MET-001` (NABL-141 / JCGM 100 Bottom-Up Uncertainty Propagation):** The metrology error engine shall propagate independent Type A (statistical repeatability) and Type B (sub-pixel localization, calibration scale, lens distortion, temporal synchronization, thermal residual) standard uncertainties by root-sum-square (RSS) to obtain combined standard uncertainty $u_c$ (in `m` or `deg`), keeping derivative noise bounds ($\sigma_v$, $\sigma_a$) segregated from positional RSS.
- **`REQ-MET-002` (Welch-Satterthwaite $\nu_{\text{eff}}$ & Conservative Table G.2 Coverage Factor):** Effective degrees of freedom $\nu_{\text{eff}}$ shall be computed via the Welch-Satterthwaite formula, floored per JCGM 100 Clause G.4.1, and mapped to Student's $t$ coverage factor $k_{95.45}(\nu_{\text{eff}})$ via conservative GUM Table G.2 lookup/interpolation to yield expanded uncertainty $U_{95.45} = k_{95.45} \cdot u_c$.
- **`REQ-MET-003` (IS/ISO/IEC 17025 Clause 7.8.6 Guard-Band Conformity Rule):** Conformity against active profile tolerance limits $T$ shall apply Guarded Acceptance with guard band $w = U_{95.45}$ (`CONFORMING` iff $y + U \le T$, `INDETERMINATE / GUARD-BAND RISK` iff $y \le T < y + U$, `NON-CONFORMING` iff $y > T$; false-accept risk $\le 2.28\%$), excluding relative span-normalized NRMSE% when spatial span $S < 0.10\text{ m}$ (micro-displacement regime).
- **`REQ-MET-004` (CSIR-NPL / NABL Certificate Expiry Guard):** Calibration traceability evaluation shall compare test execution date (`testDateIso`) against certificate expiry date (`validUntilIso`); if expired, the metrology engine shall flag `certificateExpired = true`, record overdue days, and cap maximum metrology grade per the active standards profile.
- **`REQ-MET-005` (Non-Mutating Thermal Scale Correction & Moist-Air Speed of Sound):** Active thermal expansion compensation shall never mutate nominal stored calibration length $L_0$ (at $20.0\,^\circ\text{C}$); it shall evaluate $L_{\text{eff}} = L_0 [1 + \alpha (T - 20.0)]$ purely at evaluation time using profile material $\alpha$ (`invar`, `steel`, `aluminum`, `carbon-fiber`), add residual thermal uncertainty $u_{\Delta T}$, and compute local moist-air speed of sound $a(T, P, RH)$ (in `m/s`) via Cramer (1993) with Davis (1992) saturation vapor pressure for Mach number evaluation.
- **`REQ-MET-006` (IS/ISO/IEC 17025 Clause 7.8.2.1 Mandatory Report Disclosures & IST Timestamps):** Technical PDF reports and Certified CSV exports shall source software version (`1.0.0`), classification, clean-room declaration, and Clause 7.8.2.1 disclosures from `src/config/appReleaseMeta.ts`, stamp deterministic `+05:30 (IST)` report issue timestamps distinct from test execution date, display active standards profile ID, render explicit Method Deviations / Exclusions, and include Test-Item Scope and Non-Partial Reproduction clauses without footer overlap.

### 3.4 Cryptographic Provenance, IST Audit Trail & On-Site BIST (`REQ-PRV`)

- **`REQ-PRV-001` (Deterministic FIPS 180-4 Chunked SHA-256 Digesting):** Media files (chunked without full-file RAM buffering) and canonical sorted-key JSON project states shall be hashed deterministically using FIPS 180-4 SHA-256 (`64`-character lowercase hexadecimal digest), producing identical hashes across browsers, Electron, and Node.js runtimes.
- **`REQ-PRV-002` (Append-Only Hash-Chained IST Operational Audit Trail):** Calibration, anchor synchronization, ambient/traceability edits, and report exports shall append immutable entries linked cryptographically from `GENESIS` via SHA-256 with `UTC+05:30 (IST)` timestamps and persist across Schema v2 project save/load cycles.
- **`REQ-PRV-003` (Live Audit Trail Verification & Tamper Detection in Exports):** PDF reports (Appendix A) and Certified CSV headers shall execute live `verifyAuditTrailIntegrity` at export time and explicitly emit `INTACT` when valid or `TAMPER DETECTED` with the first broken sequence index when any entry or hash link is altered.
- **`REQ-PRV-004` (Deterministic Six-Check In-App BIST Suite):** The workstation shall provide an offline deterministic Built-In Self-Test (`runBistVerificationSuite`) executing 6 analytical ground-truth checks (`BIST-01` DLT, `BIST-02` 50:1 Kabsch SVD, `BIST-03` Brown-Conrady round-trip, `BIST-04` non-uniform PCHIP gravity, `BIST-05` GUM Table G.2 & Welch-Satterthwaite, `BIST-06` IS/ISO/IEC 17025 Cl. 7.8.6 Guard-Band conformity boundaries) with deterministic FIPS 180-4 canonical SHA-256 report digest and JSON/HTML export.

### 3.5 Air-Gap Security, Coding Discipline & Clean-Room Packaging (`REQ-SEC`)

- **`REQ-SEC-001` (Air-Gapped Electron CSP & Outbound Network Blocking):** The Electron main process shall inject strict `AIR_GAPPED_CSP` response headers and intercept `session.defaultSession.webRequest.onBeforeRequest` to cancel all outbound `http://` and `https://` network requests outside development loopback.
- **`REQ-SEC-002` (Strict Electron Process Isolation & Scoped IPC Bridge):** All Electron renderer `BrowserWindow` instances shall enforce `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and `webSecurity: true`, exposing only the strictly allowlisted `window.electronVideoBridge` IPC transcode method via `contextBridge` in `electron/preload.cjs`.
- **`REQ-SEC-003` (Deterministic Coding-Standard & Cyber-Hygiene Gate):** Core TypeScript and Electron source modules shall pass strict compilation (`strict: true`, `noImplicitReturns: true`, `noFallthroughCasesInSwitch: true`) and automated TypeScript AST auditing with zero `@ts-ignore`/`@ts-expect-error`, zero explicit `any` in `src/config/`, `src/math/`, `src/utils/`, and `src/video/`, zero `as unknown as` in core modules, zero missing exported return types in core modules, zero empty `catch` blocks in core and Electron modules, zero `Math.random()` calls, zero banned constructs (`eval`, `new Function`, `.innerHTML`, `dangerouslySetInnerHTML`, `XMLHttpRequest`, `WebSocket`, external `http(s)://` `fetch`), and bounded iterative numerical solvers with finite guards.
- **`REQ-SEC-004` (Clean-Room Packaging Exclusions & Relative-Path Release Manifest):** Production Electron `.asar` packaging configs (`package.json` and `electron-builder.json`) shall explicitly exclude `!java/**`, `!libjs/**`, `!tests/**`, and `!docs/**`, while the Windows CI pipeline shall enforce `npm run lint` and `npx vitest run`, copy `docs/*.md` into `release-exe/docs/`, emit `release-exe/SHA256SUMS.txt` using strictly relative artifact paths, and upload the complete offline QA artifact bundle.
