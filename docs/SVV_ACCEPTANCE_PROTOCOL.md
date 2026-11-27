# Software Verification, Validation & Range Acceptance Protocol (SVV)
## Optical Trajectory Metrology Workstation (`v1.0.0`)

| Document Field | Value |
| :--- | :--- |
| **Document ID** | `OTMW-SVV-001` |
| **Software Version** | `1.0.0` |
| **Software Classification** | Offline Post-Flight / Ground Optical Trajectory Analysis Tool (Non-Flight-Critical Ground Support Software) |
| **Applicable Standards** | NABL-141 Issue 04; JCGM 100:2008 (GUM); IS/ISO/IEC 17025:2017 (Cl. 7.8.2 & 7.8.6); ISO 1151-1; FIPS 180-4 |

---

## 1. Two-Tier Verification & Validation Boundary

This protocol enforces a strict separation between **software mathematical/structural verification (Tier 1)** and **independent physical range/laboratory qualification (Tier 2)**. Software self-tests never substitute for physical calibration of cameras, scale bars, timecode generators, or environmental sensors.

| Verification Tier | Verification Domain | Evidence Produced | Responsible Authority |
| :--- | :--- | :--- | :--- |
| **Tier 1 — Software-Verified (Deterministic / Offline)** | Numerical algorithm accuracy (`BIST-01`..`BIST-06`), 200+ automated Vitest regression tests, TypeScript strict compiler & zero-violation AST audit (`npm run lint`), 100% bidirectional RTM closure, ISO 17025 Cl. 7.8.2.1 report structure, Electron air-gap CSP/sandbox configuration, and SHA-256 release artifact integrity. | `SHA256SUMS.txt`, `SBOM.json`, BIST JSON/HTML qualification report, Vitest/lint CI log. | Software Engineering & SQA |
| **Tier 2 — Independent Physical Lab / Range V&V (Outside Software Scope)** | Physical CSIR-NPL / NABL calibration of reference scale bars and 3D control frames, optical camera/lens calibration on range mounts, hardware IRIG-B timecode lock and jitter characterization, calibrated ambient temperature/pressure/humidity sensors, physical drop-test or surveyed witness-target trajectory comparison, and physical air-gap network isolation inspection of the target PC. | Accredited calibration certificates, range witness-target validation report, IT/Range security sign-off. | Metrology Lab (CSIR-NPL / NABL), Range Instrumentation Authority & Range Safety Officer (RSO) |

---

## 2. Offline Windows Installation Qualification (IQ) & Operational Qualification (OQ) Checklist

Execute all steps on the target air-gapped Windows x64 workstation (network interfaces disconnected).

| Step ID | Phase | Procedure | Pass Criteria | Result (`PASS`/`FAIL`) |
| :--- | :---: | :--- | :--- | :---: |
| **IQ-01** | IQ | Run PowerShell `Get-FileHash <artifact> -Algorithm SHA256` on the Setup/Portable `.exe`, unpacked `resources\ffmpeg.exe`, `SBOM.json`, `THIRD_PARTY_NOTICES.txt`, and `docs\*.md`. Compare against `SHA256SUMS.txt`. | 100% lowercase SHA-256 hex digest match on every relative entry in `SHA256SUMS.txt`. | `[ ]` |
| **IQ-02** | IQ | Verify absence of legacy `java/` and `libjs/` directories inside `win-unpacked/` and confirm `THIRD_PARTY_NOTICES.txt` clean-room declaration. | Zero legacy GPL Java/SwingJS files present; `v1.0.0` version string matches across installer and docs. | `[ ]` |
| **IQ-03** | IQ | Launch installed/portable application with Ethernet/Wi-Fi disabled. Inspect Windows Resource Monitor / firewall logs during launch and operation. | Application opens cleanly; zero outbound `http://` or `https://` connections initiated or permitted. | `[ ]` |
| **OQ-01** | OQ | Open **System BIST** modal (`Metrology` / `BIST` toolbar) and execute all 6 built-in self-tests (`BIST-01` through `BIST-06`). Export Qualification JSON and HTML reports. | `6/6 PASS` (`overallPassed === true`), version `1.0.0`, valid 64-char canonical SHA-256 digest stamped in report. | `[ ]` |
| **OQ-02** | OQ | Load a local test video (MP4/AVI/MOV/CINE) and verify frame-accurate scrubbing and automatic chunked SHA-256 media digest computation without network access. | Frames decode cleanly offline; 64-char FIPS 180-4 SHA-256 digest matches external `Get-FileHash` on the same media file. | `[ ]` |
| **OQ-03** | OQ | In 3D Stereo mode, set dual-camera anchor frames (`Set Anchor`) on an interior frame (e.g., Cam 1 F#4 <-> Cam 2 F#28) and inspect Data Table, Graph Plotter, and Audit Trail. | Table, Graph, and Metrology Grade update immediately; interior anchor maps to `tau = 0.0000 s`; pre-trigger frames retain negative `tau < 0`; `ANCHOR_SYNC` entry appended with `+05:30 (IST)`. | `[ ]` |
| **OQ-04** | OQ | Verify degenerate 180-degree opposing-camera / near-parallel ray geometry rejection in 3D DLT calibration/triangulation check. | Degenerate rays are cleanly rejected (`ANTI_PARALLEL_OPPOSING_CAMERAS` / `PRINCIPAL_PLANE`) with zero `NaN` coordinates emitted. | `[ ]` |
| **OQ-05** | OQ | Enter an expired calibration certificate date (`validUntilIso < testDateIso`) and an elevated ambient temperature ($T = 35.0\,^\circ\text{C}$, steel bar). Export PDF Report and Certified CSV. | Nominal $L_0$ remains unmutated; thermal scale factor & Cramer (1993) $a(T,P,RH)$ update; expired certificate triggers grade cap & Method Deviations notice; PDF and CSV display `v1.0.0`, `+05:30 (IST)` issue timestamp, Test Date, Active Profile ID, Scope Statement, Non-Partial Reproduction Clause, and `Hash Chain: INTACT`. | `[ ]` |
| **OQ-06** | OQ | Load a deliberately modified `.trk` audit trail (tamper test fixture) and export/verify audit status. | Verification immediately flags `TAMPER DETECTED` with exact broken sequence number. | `[ ]` |

---

## 3. Formal SQA Code-Walkthrough Checklist

| Check ID | Audit Criterion | Automated Gate Command / File | Status |
| :--- | :--- | :--- | :---: |
| **SQA-01** | TypeScript strict compilation (`strict: true`, `noImplicitReturns: true`, `noFallthroughCasesInSwitch: true`) | `npx tsc --noEmit` | `[ ]` |
| **SQA-02** | Zero `@ts-ignore`/`@ts-expect-error`, zero explicit `any` in core+video, zero `as unknown as` in core, zero missing core exported return types, zero silent `catch` in core+Electron, zero `Math.random()`, zero banned JS/DOM constructs | `npm run lint` (`scripts/staticComplianceAudit.mjs`) | `[ ]` |
| **SQA-03** | 100% bidirectional RTM closure (`docs/SRS_GROUND_SUPPORT.md` <-> `docs/REQUIREMENTS_TRACEABILITY_MATRIX.md` <-> `@req` source files <-> `tests/*.test.ts`) | `npx vitest run tests/regulatoryComplianceGate.test.ts` | `[ ]` |
| **SQA-04** | Full unit, numerical validation, media reliability, anchor commit, provenance, and pre-flight test suite pass | `npx vitest run` | `[ ]` |
| **SQA-05** | Clean-room packaging exclusions (`!java/**`, `!libjs/**`, `!tests/**`, `!docs/**`), Electron `sandbox: true` + `AIR_GAPPED_CSP`, and production bundle compilation | `npm run build` & `tests/exePreFlight.test.ts` | `[ ]` |

---

## 4. Formal Acceptance & Sign-Off Sheet

| Role / Authority | Printed Name & Designation | Organization / Unit | Signature | Date (`YYYY-MM-DD`) |
| :--- | :--- | :--- | :--- | :--- |
| **Optical Metrology Analyst** | | | | |
| **Software Quality Assurance (SQA) Reviewer** | | | | |
| **Metrology / Calibration Authority (Tier 2)** | | | | |
| **Range Safety Officer (RSO) / Approving Authority** | | | | |
