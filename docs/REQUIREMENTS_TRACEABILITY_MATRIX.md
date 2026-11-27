# Requirements Traceability Matrix (RTM)
## Optical Trajectory Metrology Workstation (`v1.0.0`)

| Document Field | Value |
| :--- | :--- |
| **Document ID** | `OTMW-RTM-001` |
| **Software Version** | `1.0.0` |
| **SRS Reference** | `docs/SRS_GROUND_SUPPORT.md` (`OTMW-SRS-001`) |
| **Automated Closure Gate** | `tests/regulatoryComplianceGate.test.ts` (enforces 100% bidirectional SRS <-> RTM <-> `@req` source <-> Vitest closure) |

---

## 1. Bidirectional Traceability Table

Every `REQ-*` ID below maps 1:1 to `docs/SRS_GROUND_SUPPORT.md`, to implementing source file(s) carrying matching `@req` JSDoc annotations, and to automated verification test file(s) / BIST check IDs.

| Requirement ID | Requirement Summary | Implementing Source File(s) (`@req` Annotated) | Verification Test File(s) & BIST ID | Verification Method |
| :--- | :--- | :--- | :--- | :--- |
| `REQ-SYNC-001` | Canonical single-entry dual-camera anchor commit & live stereo refusion | `src/utils/stereoAnchorCommit.ts`, `src/utils/stereoSync.ts` | `tests/anchorLiveUpdate.test.ts`, `tests/stereoSync.test.ts` | Automated Test |
| `REQ-SYNC-002` | Negative pre-trigger time preservation (`tau < 0`) across fusion, playback & graphing | `src/utils/stereoSync.ts`, `src/utils/sixChannelGraphing.ts` | `tests/anchorLiveUpdate.test.ts`, `tests/stereoMultiRateSync.test.ts` | Automated Test |
| `REQ-SYNC-003` | Event Span Lock piecewise linear anchor mapping (`tau = 0` pinned at interior anchor) | `src/utils/stereoSync.ts` | `tests/stereoSync.test.ts`, `src/utils/stereoSyncIsolation.test.ts` | Automated Test |
| `REQ-SYNC-004` | IRIG-B external timecode alignment & sub-frame residual logging | `src/utils/stereoSync.ts`, `src/utils/stereoTemporalFusion.ts` | `tests/formalStandardsGate.test.ts`, `tests/stereoMultiRateSync.test.ts` | Automated Test; Physical Lab V&V |
| `REQ-SYNC-005` | Strictly monotonic non-uniform PTS extraction & multi-rate PCHIP temporal fusion | `src/utils/stereoTemporalFusion.ts`, `src/utils/videoPtsExtractor.ts` | `src/utils/stereoTemporalFusion.test.ts`, `tests/unifiedMediaEngine.test.ts` | Automated Test |
| `REQ-GEO-001` | Hartley-normalized 11-parameter DLT calibration & conditioning gate | `src/utils/calibration.ts`, `src/config/metrologyStandardsProfile.ts` | `tests/calibration.validation_gate.test.ts`, `tests/calibration.mathematics_audit.test.ts` (`BIST-01`) | Automated Test; On-Site BIST; Physical Lab V&V |
| `REQ-GEO-002` | Handedness-invariant projective ray orientation, opposing-camera & principal-plane guards | `src/utils/triangulation.ts` | `tests/triangulation.robust.test.ts`, `tests/dltCloseWide.test.ts` (`BIST-01`) | Automated Test; On-Site BIST |
| `REQ-GEO-003` | Bounded 3x3 Jacobi SVD Kabsch rigid-body pose & LM PnP on 50:1 slender bodies | `src/math/monocular6DoF.ts` | `tests/defenseUpgrades.test.ts`, `tests/formalStandardsGate.test.ts` (`BIST-02`) | Automated Test; On-Site BIST |
| `REQ-GEO-004` | Brown-Conrady 5-parameter distortion forward & bounded Newton-Raphson inverse | `src/utils/calibration.ts`, `src/math/monocular6DoF.ts` | `tests/calibration.validation_gate.test.ts`, `tests/formalStandardsGate.test.ts` (`BIST-03`) | Automated Test; On-Site BIST; Physical Lab V&V |
| `REQ-GEO-005` | Non-uniform Fritsch-Carlson PCHIP differentiation for translational & rotational kinematics | `src/utils/physics.ts`, `src/utils/triangulation.ts` | `tests/formalStandardsGate.test.ts`, `tests/e2eWorkflowAcceptance.test.ts` (`BIST-04`) | Automated Test; On-Site BIST |
| `REQ-GEO-006` | ISO 1151-1 / ENU & NED sign convention consistency across kinematics & plotting | `src/utils/sixChannelGraphing.ts`, `src/utils/physics.ts` | `tests/graphPlotting.test.ts`, `tests/defenseUpgrades.test.ts` | Automated Test |
| `REQ-MET-001` | NABL-141 Issue 04 / JCGM 100 (GUM) bottom-up Type A & Type B RSS uncertainty propagation | `src/utils/metrologyErrorEngine.ts`, `src/config/metrologyStandardsProfile.ts` | `tests/metrologyErrorEngine.test.ts`, `tests/formalStandardsGate.test.ts` (`BIST-05`) | Automated Test; On-Site BIST |
| `REQ-MET-002` | Welch-Satterthwaite effective DOF (`nu_eff`) & conservative Table G.2 coverage factor (`k_95.45`) | `src/utils/metrologyErrorEngine.ts`, `src/config/metrologyStandardsProfile.ts` | `tests/metrologyErrorEngine.test.ts`, `tests/formalStandardsGate.test.ts` (`BIST-05`) | Automated Test; On-Site BIST |
| `REQ-MET-003` | IS/ISO/IEC 17025 Clause 7.8.6 guard-band conformity rule (`w = U_95.45`) & micro-displacement guard | `src/utils/metrologyErrorEngine.ts`, `src/config/metrologyStandardsProfile.ts` | `tests/metrologyErrorEngine.test.ts`, `tests/formalStandardsGate.test.ts` (`BIST-06`) | Automated Test; On-Site BIST |
| `REQ-MET-004` | CSIR-NPL / NABL certificate expiry detection & automatic metrology grade capping | `src/utils/metrologicalTraceability.ts`, `src/utils/metrologyErrorEngine.ts` | `tests/traceabilityProvenance.test.ts` | Automated Test; Physical Lab V&V |
| `REQ-MET-005` | Non-mutating thermal scale bar correction, residual `u_dT` & Cramer (1993) / Davis (1992) speed of sound | `src/utils/metrologicalTraceability.ts`, `src/utils/metrologyErrorEngine.ts` | `tests/traceabilityProvenance.test.ts` | Automated Test; Physical Lab V&V |
| `REQ-MET-006` | IS/ISO/IEC 17025 Cl. 7.8.2.1 mandatory report disclosures, IST issue timestamp, version parity & method deviations | `src/config/appReleaseMeta.ts`, `src/utils/pdfLayoutEngine.ts`, `src/utils/reportNarrativeBuilder.ts`, `src/utils/generatePdfReport.ts` | `tests/defensePdfReport.test.ts`, `tests/regulatoryComplianceGate.test.ts` | Automated Test |
| `REQ-PRV-001` | Deterministic FIPS 180-4 chunked SHA-256 media & canonical sorted-key project state hashing | `src/utils/provenanceHash.ts`, `src/utils/projectSerializer.ts` | `tests/traceabilityProvenance.test.ts`, `src/utils/projectSerializer.test.ts` | Automated Test |
| `REQ-PRV-002` | Append-only GENESIS hash-chained IST operational audit trail & Schema v2 persistence | `src/utils/auditTrail.ts`, `src/utils/projectPersistence.ts` | `tests/traceabilityProvenance.test.ts`, `tests/anchorLiveUpdate.test.ts` | Automated Test |
| `REQ-PRV-003` | Live cryptographic audit trail verification & explicit tamper detection in PDF and CSV exports | `src/utils/auditTrail.ts`, `src/utils/reportNarrativeBuilder.ts`, `src/utils/generatePdfReport.ts` | `tests/traceabilityProvenance.test.ts`, `tests/regulatoryComplianceGate.test.ts` | Automated Test |
| `REQ-PRV-004` | Deterministic six-check in-app Built-In Self-Test (BIST) suite for air-gapped target PC qualification | `src/utils/bistVerificationSuite.ts`, `src/config/appReleaseMeta.ts` | `tests/formalStandardsGate.test.ts`, `tests/regulatoryComplianceGate.test.ts` (`BIST-01`, `BIST-02`, `BIST-03`, `BIST-04`, `BIST-05`, `BIST-06`) | Automated Test; On-Site BIST |
| `REQ-SEC-001` | Air-gapped Electron `AIR_GAPPED_CSP` & outbound HTTP(S) network request blocking | `electron/main.cjs` | `tests/formalStandardsGate.test.ts`, `tests/regulatoryComplianceGate.test.ts` | Automated Test; Static AST Audit; Physical Lab V&V |
| `REQ-SEC-002` | Electron process isolation (`sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`) & scoped IPC preload | `electron/main.cjs`, `electron/preload.cjs` | `tests/exePreFlight.test.ts`, `tests/regulatoryComplianceGate.test.ts` | Automated Test; Static AST Audit |
| `REQ-SEC-003` | Deterministic coding-standard enforcement (zero explicit `any`, zero silent `catch`, zero `Math.random()`, zero banned constructs, bounded solvers) | `src/utils/diagnosticLog.ts`, `src/math/monocular6DoF.ts`, `src/utils/calibration.ts`, `src/utils/triangulation.ts` | `tests/regulatoryComplianceGate.test.ts` | Static AST Audit; Automated Test |
| `REQ-SEC-004` | Clean-room packaging exclusions (`!java/**`, `!libjs/**`, `!tests/**`, `!docs/**`), relative-path `SHA256SUMS.txt` & offline QA doc bundle | `src/config/appReleaseMeta.ts`, `electron/main.cjs` | `tests/exePreFlight.test.ts`, `tests/regulatoryComplianceGate.test.ts` | Automated Test |

---

## 2. Verification & Validation Boundary (Tier 1 vs. Tier 2)

- **Tier 1 (Software-Verified):** 25/25 requirements achieve automated bidirectional closure (`SRS -> RTM -> @req source -> Vitest/BIST/Static AST Audit`) verified on every build by `tests/regulatoryComplianceGate.test.ts`.
- **Tier 2 (Physical Lab / Range V&V):** Requirements tagged with `Physical Lab V&V` (`REQ-SYNC-004`, `REQ-GEO-001`, `REQ-GEO-004`, `REQ-MET-004`, `REQ-MET-005`, `REQ-SEC-001`) additionally require physical range artifact calibration, hardware timecode validation, and target-workstation network isolation inspection prior to operational deployment per `docs/SVV_ACCEPTANCE_PROTOCOL.md`.
