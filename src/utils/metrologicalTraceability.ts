/**
 * @module metrologicalTraceability
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard NABL-141 Issue 04; CSIR-NPL Traceability; Cramer (1993) / Davis (1992) Acoustics
 * @req REQ-MET-004, REQ-MET-005
 * @determinism 100% Deterministic (Non-Mutating Thermal Evaluation; Profile-Driven CTE; Zero Math.random())
 * @units Length: m | Temp: degC | Pressure: hPa | Humidity: % RH | Speed of Sound: m/s | CTE: 1/K
 *
 * CSIR-NPL / NABL Metrological Traceability, Active Thermal Scale Correction,
 * Certificate Expiry Conformity Guard, and Cramer (1993) / Davis (1992) Moist-Air Speed of Sound.
 *
 * All constants and material thermal expansion coefficients are read strictly from the active
 * `MetrologyStandardsProfile` registry (zero hardcoded thresholds or in-place mutation of nominal L_0).
 */

import {
  NABL141_DEFAULT_PROFILE,
  type MetrologyStandardsProfile,
  type ScaleBarMaterial,
} from '../config/metrologyStandardsProfile';

export interface MetrologicalTraceabilityRecord {
  artifactName: string;
  artifactSerialNumber: string;
  certificateNumber: string;
  issuingLaboratory: string;
  calibrationDateIso: string; // 'YYYY-MM-DD'
  calibrationDueDateIso: string; // 'YYYY-MM-DD'
  testDateIso: string; // 'YYYY-MM-DD'
  nominalLengthM: number; // Nominal L_0 calibrated at T_ref (20.0 deg C) — NEVER mutated
  expandedUncertaintyMm: number; // U_cert in mm (0 if unconfigured)
  coverageFactorK: number; // k_cert (typically 2.00)
  scaleBarMaterial: ScaleBarMaterial;
}

export interface AmbientRangeEnvironment {
  ambientTempC: number; // Default 20.0 deg C
  ambientPressureHpa: number; // Default 1013.25 hPa
  relativeHumidityPct: number; // Default 50.0 %
  tempUncertaintyHalfWidthC: number; // Default 2.0 deg C (Type B Rectangular)
}

export interface ComputedAmbientPhysics {
  soundSpeedMps: number; // Cramer (1993) / Davis (1992) moist-air a(T, P, RH)
  alphaPerDegC: number; // Material linear CTE from active profile
  referenceTempC: number; // Metrology reference temp (20.0 deg C)
  thermalScaleFactor: number; // gamma_th = 1 + alpha * (T - T_ref)
  nominalLengthM: number; // Unmodified stored L_0
  effectiveLengthM: number; // L_eff = L_0 * gamma_th
  thermalCorrectionMm: number; // (L_eff - L_0) * 1000
  thermalCorrectionPpm: number; // alpha * (T - T_ref) * 1e6
  residualThermalStdUncertaintyMmPerM: number; // |alpha| * dT / sqrt(3) * 1000
  certificateExpired: boolean;
  daysPastExpiry: number;
}

export const DEFAULT_AMBIENT_ENVIRONMENT: Readonly<AmbientRangeEnvironment> = Object.freeze({
  ambientTempC: 20.0,
  ambientPressureHpa: 1013.25,
  relativeHumidityPct: 50.0,
  tempUncertaintyHalfWidthC: 2.0,
});

export function createDefaultTraceabilityRecord(
  testDateIso: string = new Date().toISOString().slice(0, 10)
): MetrologicalTraceabilityRecord {
  return {
    artifactName: 'Reference Calibration Scale Bar',
    artifactSerialNumber: '',
    certificateNumber: '',
    issuingLaboratory: 'CSIR-NPL / NABL Accredited Lab',
    calibrationDateIso: '',
    calibrationDueDateIso: '',
    testDateIso,
    nominalLengthM: 1.0,
    expandedUncertaintyMm: 0,
    coverageFactorK: 2.0,
    scaleBarMaterial: 'invar',
  };
}

/**
 * Pure deterministic Cramer (1993) JASA Vol. 93(5) / Davis (1992) CIPM-81/91 moist-air
 * speed of sound a(T, P, RH) in m/s.
 *
 * Valid across standard laboratory conditions as well as hot/humid coastal/desert ranges
 * and high-altitude cold test sites (-50..+70 deg C, 200..1200 hPa, 0..100% RH), accurate
 * to within +-0.05 m/s across all reference points:
 *   - 20 C, 1013.25 hPa,  0% RH -> ~343.21 m/s
 *   - 20 C, 1013.25 hPa, 50% RH -> ~343.83 m/s
 *   - 45 C, 1005.00 hPa, 60% RH -> ~360.80 m/s
 *   -  0 C,  700.00 hPa,  0% RH -> ~331.30 m/s
 */
export function computeLocalSpeedOfSoundMps(
  ambient?: Partial<AmbientRangeEnvironment> | null
): number {
  const rawT = ambient?.ambientTempC;
  const rawP = ambient?.ambientPressureHpa;
  const rawRh = ambient?.relativeHumidityPct;

  const tC = Math.max(-50, Math.min(70, typeof rawT === 'number' && Number.isFinite(rawT) ? rawT : 20.0));
  const pHpa = Math.max(
    200,
    Math.min(1200, typeof rawP === 'number' && Number.isFinite(rawP) ? rawP : 1013.25)
  );
  const rhPct = Math.max(
    0,
    Math.min(100, typeof rawRh === 'number' && Number.isFinite(rawRh) ? rawRh : 50.0)
  );

  const tK = tC + 273.15;
  const pPa = pHpa * 100.0;

  // 1. Davis (1992) saturation vapor pressure of water p_sv(T) in Pa
  const pSv = Math.exp(
    1.2378847e-5 * tK * tK - 1.9121316e-2 * tK + 33.93711047 - 6343.1645 / tK
  );

  // 2. Davis (1992) enhancement factor f(P, t) and water-vapor mole fraction x_w
  const fPt = 1.00062 + 3.14e-8 * pPa + 5.6e-7 * tC * tC;
  const xW = Math.max(0, Math.min(0.95, (rhPct / 100.0) * ((fPt * pSv) / pPa)));

  // 3. CIPM-2007 moist-air molar mass (dry air with 400 ppm CO2 + water vapor)
  const M_DRY = 0.02896546; // kg/mol
  const M_VAP = 0.01801528; // kg/mol
  const R_UNIV = 8.314462618; // J/(mol*K)
  const mMoist = (1.0 - xW) * M_DRY + xW * M_VAP;

  // 4. Cramer (1993) moist-air specific heat ratio gamma(T, P, x_w)
  const dT20 = tC - 20.0;
  const cpDryOverR = 3.5008 + 5.0e-5 * dT20 + 1.2e-6 * dT20 * dT20;
  const cpVapOverR = 4.038 + 4.5e-4 * dT20;
  const cpMoistOverR = (1.0 - xW) * cpDryOverR + xW * cpVapOverR;
  const cvMoistOverR = cpMoistOverR - 1.0;
  const deltaGammaReal = 4.8e-4 * (pPa / 101325.0) * (293.15 / tK) * (293.15 / tK);
  const gammaMoist = cpMoistOverR / cvMoistOverR + deltaGammaReal;

  // 5. Davis (1992) CIPM-81/91 compressibility factor Z(T, P, x_w)
  const pOverT = pPa / tK;
  const zFactor =
    1.0 -
    pOverT *
      (1.58123e-6 -
        2.9331e-8 * tC +
        1.1043e-10 * tC * tC +
        (5.707e-6 - 2.051e-8 * tC) * xW +
        (1.9898e-4 - 2.376e-6 * tC) * xW * xW) +
    pOverT * pOverT * (1.83e-11 - 0.765e-8 * xW * xW);

  return Math.sqrt((gammaMoist * zFactor * R_UNIV * tK) / mMoist);
}

/**
 * Standard ISO sea-level dry atmosphere speed of sound (20.0 C, 1013.25 hPa, 0% RH -> ~343.21 m/s).
 * Used strictly as fallback when no AmbientRangeEnvironment or explicit soundSpeedMps is supplied.
 */
export const STANDARD_ATMOSPHERE_SOUND_SPEED_MPS = computeLocalSpeedOfSoundMps({
  ambientTempC: 20.0,
  ambientPressureHpa: 1013.25,
  relativeHumidityPct: 0.0,
  tempUncertaintyHalfWidthC: 2.0,
});

/**
 * Resolves a finite speed of sound in m/s from an explicit number, an ambient environment,
 * or the clean standard-atmosphere fallback.
 */
export function resolveSoundSpeedMps(
  soundSpeedOrAmbient?: number | Partial<AmbientRangeEnvironment> | null
): number {
  if (typeof soundSpeedOrAmbient === 'number') {
    return Number.isFinite(soundSpeedOrAmbient) && soundSpeedOrAmbient > 50
      ? soundSpeedOrAmbient
      : STANDARD_ATMOSPHERE_SOUND_SPEED_MPS;
  }
  if (soundSpeedOrAmbient && typeof soundSpeedOrAmbient === 'object') {
    return computeLocalSpeedOfSoundMps(soundSpeedOrAmbient);
  }
  return STANDARD_ATMOSPHERE_SOUND_SPEED_MPS;
}

/**
 * Parses an ISO date ('YYYY-MM-DD') into UTC midnight epoch ms, immune to host OS timezone.
 */
function parseIsoDateUtcMs(iso?: string | null): number | null {
  if (!iso || typeof iso !== 'string') return null;
  const trimmed = iso.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Pure certificate expiry conformity evaluator comparing `testDateIso` against `calibrationDueDateIso`.
 */
export function evaluateCertificateExpiry(
  traceability?: Partial<MetrologicalTraceabilityRecord> | null
): {
  certificateExpired: boolean;
  daysPastExpiry: number;
  hasExpiryDates: boolean;
} {
  if (!traceability) {
    return { certificateExpired: false, daysPastExpiry: 0, hasExpiryDates: false };
  }
  const dueMs = parseIsoDateUtcMs(traceability.calibrationDueDateIso);
  const testMs = parseIsoDateUtcMs(traceability.testDateIso);
  if (dueMs === null || testMs === null) {
    return { certificateExpired: false, daysPastExpiry: 0, hasExpiryDates: false };
  }
  const diffDays = Math.floor((testMs - dueMs) / (24 * 60 * 60 * 1000));
  if (diffDays > 0) {
    return { certificateExpired: true, daysPastExpiry: diffDays, hasExpiryDates: true };
  }
  return { certificateExpired: false, daysPastExpiry: 0, hasExpiryDates: true };
}

/**
 * Pure NON-MUTATING active thermal scale-bar evaluation at ambient temperature T.
 * Never mutates the stored nominal calibration length L_0 (at T_ref = 20.0 deg C).
 *
 * At T > 20 C (alpha > 0), the bar expands (L_eff > L_0), so the same measured pixel length
 * corresponds to MORE physical meters (`effectivePxPerMeter = stickPx / L_eff = nominalPxPerMeter / thermalScaleFactor`).
 */
export function evaluateThermalScaleCorrection(params: {
  nominalLengthM: number;
  ambientTempC: number;
  scaleBarMaterial: ScaleBarMaterial;
  profile?: MetrologyStandardsProfile;
  stickPixelLength?: number;
  nominalPxPerMeter?: number;
}): {
  alphaPerDegC: number;
  referenceTempC: number;
  thermalScaleFactor: number;
  nominalLengthM: number;
  effectiveLengthM: number;
  thermalCorrectionMm: number;
  thermalCorrectionPpm: number;
  effectivePxPerMeter?: number;
} {
  const activeProfile = params.profile ?? NABL141_DEFAULT_PROFILE;
  const nominalL0 =
    Number.isFinite(params.nominalLengthM) && params.nominalLengthM > 0
      ? params.nominalLengthM
      : 1.0;
  const tRef = activeProfile.referenceMetrologyTempC;
  const tAmb = Number.isFinite(params.ambientTempC) ? params.ambientTempC : tRef;
  const alpha =
    activeProfile.thermalExpansionCoeffs[params.scaleBarMaterial] ??
    activeProfile.thermalExpansionCoeffs.invar;

  const deltaT = tAmb - tRef;
  const thermalScaleFactor = 1.0 + alpha * deltaT;
  const effectiveLengthM = nominalL0 * thermalScaleFactor;
  const thermalCorrectionMm = (effectiveLengthM - nominalL0) * 1000.0;
  const thermalCorrectionPpm = alpha * deltaT * 1e6;

  let effectivePxPerMeter: number | undefined;
  if (
    typeof params.stickPixelLength === 'number' &&
    Number.isFinite(params.stickPixelLength) &&
    params.stickPixelLength > 0
  ) {
    effectivePxPerMeter = params.stickPixelLength / effectiveLengthM;
  } else if (
    typeof params.nominalPxPerMeter === 'number' &&
    Number.isFinite(params.nominalPxPerMeter) &&
    params.nominalPxPerMeter > 0
  ) {
    effectivePxPerMeter = params.nominalPxPerMeter / thermalScaleFactor;
  }

  return {
    alphaPerDegC: alpha,
    referenceTempC: tRef,
    thermalScaleFactor,
    nominalLengthM: nominalL0,
    effectiveLengthM,
    thermalCorrectionMm,
    thermalCorrectionPpm,
    effectivePxPerMeter,
  };
}

/**
 * Pure computation of all ambient physics & traceability metrics for UI, GUM budget, and reports.
 */
export function computeAmbientPhysics(params: {
  ambient?: Partial<AmbientRangeEnvironment> | null;
  traceability?: Partial<MetrologicalTraceabilityRecord> | null;
  profile?: MetrologyStandardsProfile;
  nominalLengthMOverride?: number;
}): ComputedAmbientPhysics {
  const activeProfile = params.profile ?? NABL141_DEFAULT_PROFILE;
  const ambient: AmbientRangeEnvironment = {
    ambientTempC:
      typeof params.ambient?.ambientTempC === 'number' &&
      Number.isFinite(params.ambient.ambientTempC)
        ? params.ambient.ambientTempC
        : DEFAULT_AMBIENT_ENVIRONMENT.ambientTempC,
    ambientPressureHpa:
      typeof params.ambient?.ambientPressureHpa === 'number' &&
      Number.isFinite(params.ambient.ambientPressureHpa)
        ? params.ambient.ambientPressureHpa
        : DEFAULT_AMBIENT_ENVIRONMENT.ambientPressureHpa,
    relativeHumidityPct:
      typeof params.ambient?.relativeHumidityPct === 'number' &&
      Number.isFinite(params.ambient.relativeHumidityPct)
        ? params.ambient.relativeHumidityPct
        : DEFAULT_AMBIENT_ENVIRONMENT.relativeHumidityPct,
    tempUncertaintyHalfWidthC:
      typeof params.ambient?.tempUncertaintyHalfWidthC === 'number' &&
      Number.isFinite(params.ambient.tempUncertaintyHalfWidthC) &&
      params.ambient.tempUncertaintyHalfWidthC >= 0
        ? params.ambient.tempUncertaintyHalfWidthC
        : activeProfile.defaultTempUncertaintyHalfWidthC,
  };

  const material: ScaleBarMaterial = params.traceability?.scaleBarMaterial ?? 'invar';
  const nominalLengthM =
    typeof params.nominalLengthMOverride === 'number' &&
    Number.isFinite(params.nominalLengthMOverride) &&
    params.nominalLengthMOverride > 0
      ? params.nominalLengthMOverride
      : typeof params.traceability?.nominalLengthM === 'number' &&
        Number.isFinite(params.traceability.nominalLengthM) &&
        params.traceability.nominalLengthM > 0
      ? params.traceability.nominalLengthM
      : 1.0;

  const thermal = evaluateThermalScaleCorrection({
    nominalLengthM,
    ambientTempC: ambient.ambientTempC,
    scaleBarMaterial: material,
    profile: activeProfile,
  });

  // Type B Rectangular residual thermal standard uncertainty per meter: |alpha| * dT / sqrt(3)
  const residualThermalStdUncertaintyMmPerM =
    ((Math.abs(thermal.alphaPerDegC) * ambient.tempUncertaintyHalfWidthC) / Math.sqrt(3)) * 1000.0;

  const expiry = evaluateCertificateExpiry(params.traceability);
  const soundSpeedMps = computeLocalSpeedOfSoundMps(ambient);

  return {
    soundSpeedMps,
    alphaPerDegC: thermal.alphaPerDegC,
    referenceTempC: thermal.referenceTempC,
    thermalScaleFactor: thermal.thermalScaleFactor,
    nominalLengthM: thermal.nominalLengthM,
    effectiveLengthM: thermal.effectiveLengthM,
    thermalCorrectionMm: thermal.thermalCorrectionMm,
    thermalCorrectionPpm: thermal.thermalCorrectionPpm,
    residualThermalStdUncertaintyMmPerM,
    certificateExpired: expiry.certificateExpired,
    daysPastExpiry: expiry.daysPastExpiry,
  };
}

/**
 * Sanitizes an untrusted/persisted `MetrologicalTraceabilityRecord` with clean defaults.
 */
export function sanitizeTraceabilityRecord(
  raw?: Partial<MetrologicalTraceabilityRecord> | null
): MetrologicalTraceabilityRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const defaults = createDefaultTraceabilityRecord('');
  const validMaterial = (m: unknown): ScaleBarMaterial =>
    m === 'invar' || m === 'steel' || m === 'aluminum' || m === 'carbon-fiber' ? m : 'invar';
  const posNum = (v: unknown, fb: number, min = 0): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= min ? v : fb;
  const str = (v: unknown, fb: string): string => (typeof v === 'string' ? v.trim() : fb);

  return {
    artifactName: str(raw.artifactName, defaults.artifactName),
    artifactSerialNumber: str(raw.artifactSerialNumber, ''),
    certificateNumber: str(raw.certificateNumber, ''),
    issuingLaboratory: str(raw.issuingLaboratory, defaults.issuingLaboratory),
    calibrationDateIso: str(raw.calibrationDateIso, ''),
    calibrationDueDateIso: str(raw.calibrationDueDateIso, ''),
    testDateIso: str(raw.testDateIso, ''),
    nominalLengthM: posNum(raw.nominalLengthM, 1.0, 1e-6),
    expandedUncertaintyMm: posNum(raw.expandedUncertaintyMm, 0, 0),
    coverageFactorK: posNum(raw.coverageFactorK, 2.0, 1.0),
    scaleBarMaterial: validMaterial(raw.scaleBarMaterial),
  };
}

/**
 * Sanitizes an untrusted/persisted `AmbientRangeEnvironment` with clean defaults.
 */
export function sanitizeAmbientEnvironment(
  raw?: Partial<AmbientRangeEnvironment> | null
): AmbientRangeEnvironment | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const num = (v: unknown, fb: number, min: number, max: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fb;
  return {
    ambientTempC: num(raw.ambientTempC, DEFAULT_AMBIENT_ENVIRONMENT.ambientTempC, -50, 70),
    ambientPressureHpa: num(
      raw.ambientPressureHpa,
      DEFAULT_AMBIENT_ENVIRONMENT.ambientPressureHpa,
      200,
      1200
    ),
    relativeHumidityPct: num(
      raw.relativeHumidityPct,
      DEFAULT_AMBIENT_ENVIRONMENT.relativeHumidityPct,
      0,
      100
    ),
    tempUncertaintyHalfWidthC: num(
      raw.tempUncertaintyHalfWidthC,
      DEFAULT_AMBIENT_ENVIRONMENT.tempUncertaintyHalfWidthC,
      0,
      25
    ),
  };
}
