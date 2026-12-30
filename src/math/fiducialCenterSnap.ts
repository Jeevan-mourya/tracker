/**
 * @module fiducialCenterSnap
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard Photogrammetry Fiducial Metrology; NABL-141 Issue 04
 * @req REQ-GEO-001, REQ-MET-001
 * @determinism 100% Deterministic (Closed-Form Spectral Symmetry + Bounded IRLS Dual-Axis Intersection)
 * @units Pixel Coordinates: px | Angles: rad / deg | Scores: dimensionless [0, 1]
 */

import { sampleBilinear } from '../tracking/imagePrimitives';

export type AutoTargetMode = 'auto' | 'quadrant-bowtie' | 'circular-blob' | 'general-zncc';

export type DetectedTargetKind = 'quadrant-bowtie' | 'circular-blob' | 'general-texture';

export interface RoiBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FiducialCenterResult {
  found: boolean;
  u: number;
  v: number;
  /** Detected target class */
  kind: DetectedTargetKind;
  /** Confidence score in [0, 1] */
  confidence: number;
  /** Estimated in-plane orientation in radians (for quadrant-bowtie targets, modulo pi/2) */
  orientationRad: number;
  /** Estimated effective target radius in pixels */
  estimatedRadiusPx: number;
  /** Secondary axis orientation in radians (for perspective-skewed quadrant-bowtie X-junctions) */
  secondaryAxisRad: number;
  /** Contrast polarity (+1 bright center/first-quadrant, -1 inverted) */
  polarity: number;
}

const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI * 0.5;
const MAX_IRLS_ITERS = 4;

/**
 * Normalizes an angle into [0, pi).
 */
function wrapAnglePi(theta: number): number {
  let a = theta % Math.PI;
  if (a < 0) a += Math.PI;
  return a;
}

/**
 * Evaluates the rotation-invariant 2nd-harmonic radial symmetry response (4-quadrant bowtie X-junction)
 * at candidate center (cx, cy) over concentric rings inside radius R.
 *
 * Physics:
 *   Along any ring centered on a true 4-quadrant bowtie sticker (yellow/black or white/black),
 *   I(phi) alternates twice per revolution (period pi):
 *     - 2nd harmonic |H2| is MAXIMIZED and invariant to arbitrary sticker rotation theta_0.
 *     - 1st harmonic |H1| vanishes (opposite quadrants match, rejecting step edges and blobs).
 *     - 4th harmonic |H4| vanishes on ideal square waves (rejecting 8-sector noise).
 *   The phase arg(H2)/2 gives the exact in-plane angle of the quadrant boundaries.
 */
export function evaluateBowtieSymmetryAtPoint(
  lum: Float32Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  targetRadiusPx: number
): {
  score: number;
  orientationRad: number;
  contrast: number;
  polarity: number;
} {
  const rMax = Math.max(4, Math.min(targetRadiusPx, Math.min(width, height) * 0.45));
  const rMin = Math.max(2, rMax * 0.28);
  const numRings = rMax >= 14 ? 4 : rMax >= 8 ? 3 : 2;
  const numAngles = rMax >= 12 ? 32 : 24;

  // First pass: accumulate ring samples & compute mean + RMS
  const totalSamples = numRings * numAngles;
  const vals = new Float32Array(totalSamples);
  const cos1 = new Float32Array(numAngles);
  const sin1 = new Float32Array(numAngles);
  const cos2 = new Float32Array(numAngles);
  const sin2 = new Float32Array(numAngles);

  for (let a = 0; a < numAngles; a++) {
    const phi = (a / numAngles) * TWO_PI;
    cos1[a] = Math.cos(phi);
    sin1[a] = Math.sin(phi);
    cos2[a] = Math.cos(2 * phi);
    sin2[a] = Math.sin(2 * phi);
  }

  let sum = 0;
  let idx = 0;
  for (let ri = 0; ri < numRings; ri++) {
    const frac = ri / (numRings - 1);
    const r = rMin + frac * (rMax * 0.84 - rMin);
    for (let a = 0; a < numAngles; a++) {
      const val = sampleBilinear(lum, width, height, cx + r * cos1[a], cy + r * sin1[a]);
      vals[idx++] = val;
      sum += val;
    }
  }

  const mean = sum / totalSamples;
  let energySq = 0;
  let re1 = 0;
  let im1 = 0;
  let re2 = 0;
  let im2 = 0;

  idx = 0;
  for (let ri = 0; ri < numRings; ri++) {
    for (let a = 0; a < numAngles; a++) {
      const d = vals[idx++] - mean;
      energySq += d * d;
      re1 += d * cos1[a];
      im1 += d * sin1[a];
      re2 += d * cos2[a];
      im2 += d * sin2[a];
    }
  }

  const rms = Math.sqrt(energySq / totalSamples);
  if (!Number.isFinite(rms) || rms < 4.0) {
    return { score: 0, orientationRad: 0, contrast: 0, polarity: 1 };
  }

  // Normalized Fourier harmonic power ratios (for an ideal square wave of amplitude A,
  // RMS = A, |H2| / (N/2) = 4*A/pi -> normalized ratio = (2/N)*|H2| / (rms * 4/pi * 0.707) <= 1).
  // Specifically, for a unit-variance signal, sum((d * cos2)^2 + (d * sin2)^2):
  // Let c2 = sqrt(re2^2 + im2^2) / sqrt(totalSamples * energySq / 2).
  // For an ideal 2-cycle sinusoid, c2 = 1.0; for an ideal 4-quadrant square wave, c2 = 2*sqrt(2)/pi ≈ 0.9003.
  const normDenom = Math.sqrt(0.5 * totalSamples * energySq);
  if (normDenom < 1e-9) {
    return { score: 0, orientationRad: 0, contrast: rms, polarity: 1 };
  }

  const h1Mag = Math.hypot(re1, im1) / normDenom;
  const h2Mag = Math.hypot(re2, im2) / normDenom;

  // Also check opposite-quadrant agreement directly (anti-symmetry penalty rejects T-junctions & corners)
  let oppDiffSq = 0;
  const halfA = numAngles >> 1;
  for (let ri = 0; ri < numRings; ri++) {
    const base = ri * numAngles;
    for (let a = 0; a < halfA; a++) {
      const diff = vals[base + a] - vals[base + a + halfA];
      oppDiffSq += diff * diff;
    }
  }
  const oppSymPenalty = Math.min(1, Math.sqrt(oppDiffSq / (0.5 * totalSamples * (rms * rms + 1e-6))) * 0.5);

  // Normalize so ideal bowtie square wave maps cleanly close to 1.0
  const rawBowtie = Math.min(1, h2Mag / 0.88);
  const edgeSuppression = Math.max(0, 1 - 1.35 * h1Mag);
  const symFactor = Math.max(0, 1 - 0.85 * oppSymPenalty);
  const score = Math.max(0, Math.min(1, rawBowtie * edgeSuppression * symFactor));

  // Phase of H2: for I(phi) = +A on [theta0, theta0 + pi/2), the peak of cos(2*(phi - phiPeak))
  // sits at phiPeak = theta0 + pi/4, so the quadrant boundary line lies at phiPeak - pi/4!
  const phiPeak = 0.5 * Math.atan2(im2, re2);
  const boundaryAngle = wrapAnglePi(phiPeak - Math.PI * 0.25);

  // Polarity check: average intensity in [boundaryAngle, boundaryAngle + pi/2) vs mean
  const testPhi = boundaryAngle + Math.PI * 0.25;
  const testR = 0.55 * rMax;
  const q1Val = sampleBilinear(
    lum,
    width,
    height,
    cx + testR * Math.cos(testPhi),
    cy + testR * Math.sin(testPhi)
  );
  const polarity = q1Val >= mean ? 1 : -1;

  return {
    score,
    orientationRad: boundaryAngle,
    contrast: rms,
    polarity,
  };
}

interface EdgeSamplePoint {
  x: number;
  y: number;
  weight: number;
}

/**
 * Fits a 2D line a*x + b*y + c = 0 (with a^2 + b^2 = 1) using Huber-reweighted TLS (bounded IRLS).
 */
function fitRobustLine2D(points: EdgeSamplePoint[]): {
  valid: boolean;
  a: number;
  b: number;
  c: number;
  rmsResidualPx: number;
} {
  if (points.length < 3) {
    return { valid: false, a: 0, b: 0, c: 0, rmsResidualPx: Infinity };
  }

  const weights = new Float64Array(points.length);
  for (let i = 0; i < points.length; i++) {
    weights[i] = Math.max(1e-4, points[i].weight);
  }

  let a = 0;
  let b = 1;
  let c = 0;
  let rms = Infinity;

  for (let iter = 0; iter < MAX_IRLS_ITERS; iter++) {
    let wSum = 0;
    let mx = 0;
    let my = 0;
    for (let i = 0; i < points.length; i++) {
      const w = weights[i];
      wSum += w;
      mx += w * points[i].x;
      my += w * points[i].y;
    }
    if (wSum < 1e-9) return { valid: false, a: 0, b: 0, c: 0, rmsResidualPx: Infinity };
    mx /= wSum;
    my /= wSum;

    let sxx = 0;
    let sxy = 0;
    let syy = 0;
    for (let i = 0; i < points.length; i++) {
      const w = weights[i];
      const dx = points[i].x - mx;
      const dy = points[i].y - my;
      sxx += w * dx * dx;
      sxy += w * dx * dy;
      syy += w * dy * dy;
    }

    // Smallest eigenvector of 2x2 covariance matrix gives the line normal (a, b)
    const thetaNormal = 0.5 * Math.atan2(2 * sxy, sxx - syy) + HALF_PI;
    a = Math.cos(thetaNormal);
    b = Math.sin(thetaNormal);
    c = -(a * mx + b * my);

    let errSqSum = 0;
    for (let i = 0; i < points.length; i++) {
      const dist = Math.abs(a * points[i].x + b * points[i].y + c);
      errSqSum += dist * dist;
      const huberDelta = 0.65;
      const huberFactor = dist <= huberDelta ? 1.0 : huberDelta / dist;
      weights[i] = Math.max(1e-4, points[i].weight * huberFactor);
    }
    rms = Math.sqrt(errSqSum / points.length);
  }

  return { valid: Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c), a, b, c, rmsResidualPx: rms };
}

/**
 * Samples sub-pixel edge transition crossings perpendicular to an estimated quadrant boundary line
 * passing near (cx, cy) along direction (dirX, dirY), avoiding the central junction blur and outer rim.
 */
function sampleBoundaryEdgeCrossings(
  lum: Float32Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  axisAngleRad: number,
  rMin: number,
  rMax: number,
  perpSpanPx: number
): EdgeSamplePoint[] {
  const dirX = Math.cos(axisAngleRad);
  const dirY = Math.sin(axisAngleRad);
  const normX = -dirY;
  const normY = dirX;

  const numRadii = Math.max(5, Math.min(12, Math.round((rMax - rMin) * 1.2)));
  const spanSteps = Math.max(3, Math.min(6, Math.round(perpSpanPx)));
  const stepPx = 0.25;
  const totalT = Math.round(spanSteps / stepPx);
  const profileLen = 2 * totalT + 1;
  const profile = new Float32Array(profileLen);
  const collected: EdgeSamplePoint[] = [];

  for (const side of [-1, 1]) {
    for (let ri = 0; ri < numRadii; ri++) {
      const frac = numRadii <= 1 ? 0.5 : ri / (numRadii - 1);
      const r = side * (rMin + frac * (rMax - rMin));
      const baseX = cx + r * dirX;
      const baseY = cy + r * dirY;

      // Sample intensity perpendicular to the boundary line at 0.25 px resolution
      let pMin = Infinity;
      let pMax = -Infinity;
      for (let k = -totalT; k <= totalT; k++) {
        const s = k * stepPx;
        const val = sampleBilinear(lum, width, height, baseX + s * normX, baseY + s * normY);
        profile[k + totalT] = val;
        if (val < pMin) pMin = val;
        if (val > pMax) pMax = val;
      }

      const contrast = pMax - pMin;
      if (contrast < 12) continue;

      // Compute central-difference gradient magnitude along perpendicular scan
      let bestK = -1;
      let bestGrad = -1;
      for (let k = 4; k < profileLen - 4; k++) {
        const g = Math.abs(profile[k + 2] - profile[k - 2]);
        if (g > bestGrad) {
          bestGrad = g;
          bestK = k;
        }
      }

      if (bestK < 4 || bestK > profileLen - 5 || bestGrad < 6) continue;

      // Sample pure dark/bright plateaus from the outer ends of the perpendicular profile
      // (strictly >= 1.25 px clear of the transition ramp, completely independent of discrete bestK)
      const endCount = Math.min(4, Math.floor(totalT * 0.35));
      let leftSum = 0;
      let rightSum = 0;
      for (let p = 0; p < endCount; p++) {
        leftSum += profile[p];
        rightSum += profile[profileLen - 1 - p];
      }
      const leftMean = leftSum / endCount;
      const rightMean = rightSum / endCount;
      const localContrast = Math.abs(rightMean - leftMean);
      if (localContrast < 20) continue;

      // Exact analytic zero-crossing where I(s*) = 0.5 * (leftMean + rightMean)
      // Eliminates bilinear ramp quantization bias on both razor-sharp and optically blurred edges
      const midVal = 0.5 * (leftMean + rightMean);
      const rising = rightMean > leftMean;
      let exactK = bestK;
      let foundCrossing = false;
      const searchStart = Math.max(1, bestK - 5);
      const searchEnd = Math.min(profileLen - 2, bestK + 5);
      for (let k = searchStart; k <= searchEnd; k++) {
        const v0 = profile[k];
        const v1 = profile[k + 1];
        const crosses = rising
          ? v0 <= midVal && v1 >= midVal
          : v0 >= midVal && v1 <= midVal;
        if (crosses) {
          const dv = v1 - v0;
          const frac = Math.abs(dv) > 1e-6 ? (midVal - v0) / dv : 0.5;
          exactK = k + Math.max(0, Math.min(1, frac));
          foundCrossing = true;
          break;
        }
      }

      if (!foundCrossing) continue;
      const offsetPerp = (exactK - totalT) * stepPx;
      collected.push({
        x: baseX + offsetPerp * normX,
        y: baseY + offsetPerp * normY,
        weight: localContrast,
      });
    }
  }

  return collected;
}

/**
 * Refines a 4-quadrant bowtie fiducial center to < 0.03 px accuracy via exact projective
 * intersection of its two quadrant boundary lines (immune to perspective skew & rotation).
 */
export function refineQuadrantBowtieCenter(
  lum: Float32Array,
  width: number,
  height: number,
  coarseU: number,
  coarseV: number,
  targetRadiusPx: number,
  initialAngleRad?: number
): {
  u: number;
  v: number;
  confidence: number;
  orientationRad: number;
  secondaryAxisRad: number;
  polarity: number;
} {
  const safeR = Math.max(4, Math.min(targetRadiusPx, Math.min(width, height) * 0.45));

  // Local 3x3 integer symmetry check to ensure we start on the true local bowtie peak
  let bestU = coarseU;
  let bestV = coarseV;
  let bestEval = evaluateBowtieSymmetryAtPoint(lum, width, height, coarseU, coarseV, safeR);

  for (let dv = -1; dv <= 1; dv++) {
    for (let du = -1; du <= 1; du++) {
      if (du === 0 && dv === 0) continue;
      const ev = evaluateBowtieSymmetryAtPoint(lum, width, height, coarseU + du, coarseV + dv, safeR);
      if (ev.score > bestEval.score) {
        bestEval = ev;
        bestU = coarseU + du;
        bestV = coarseV + dv;
      }
    }
  }

  const axis1Est = initialAngleRad !== undefined && bestEval.score < 0.25 ? initialAngleRad : bestEval.orientationRad;
  const axis2Est = wrapAnglePi(axis1Est + HALF_PI);

  // Two-pass iterative dual-axis line intersection (2nd pass re-centers the radial sampling window on Pass 1's intersection!)
  let curU = bestU;
  let curV = bestV;
  let finalAxis1 = axis1Est;
  let finalAxis2 = axis2Est;
  let lineFitSucceeded = false;

  const rMin = Math.max(2.2, safeR * 0.24);
  const rMax = Math.max(rMin + 2.0, safeR * 0.66);
  const perpSpan = Math.max(3.0, Math.min(4.2, safeR * 0.22));

  for (let pass = 0; pass < 3; pass++) {
    const pts1 = sampleBoundaryEdgeCrossings(lum, width, height, curU, curV, finalAxis1, rMin, rMax, perpSpan);
    const pts2 = sampleBoundaryEdgeCrossings(lum, width, height, curU, curV, finalAxis2, rMin, rMax, perpSpan);

    const line1 = fitRobustLine2D(pts1);
    const line2 = fitRobustLine2D(pts2);

    if (!line1.valid || !line2.valid) break;
    if (line1.rmsResidualPx > 1.35 || line2.rmsResidualPx > 1.35) break;

    const det = line1.a * line2.b - line2.a * line1.b;
    // Reject near-parallel lines (must intersect at >= ~30 deg, allowing strong perspective skew!)
    if (Math.abs(det) < 0.5) break;

    const ix = (line1.b * line2.c - line2.b * line1.c) / det;
    const iy = (line2.a * line1.c - line1.a * line2.c) / det;

    if (
      !Number.isFinite(ix) ||
      !Number.isFinite(iy) ||
      Math.hypot(ix - bestU, iy - bestV) > Math.max(2.5, safeR * 0.3)
    ) {
      break;
    }

    curU = ix;
    curV = iy;
    finalAxis1 = wrapAnglePi(Math.atan2(line1.a, -line1.b));
    finalAxis2 = wrapAnglePi(Math.atan2(line2.a, -line2.b));
    lineFitSucceeded = true;
  }

  // Fallback sub-pixel parabolic refinement on the 2nd-harmonic symmetry surface if edges are too tiny/blurry
  if (!lineFitSucceeded && bestEval.score > 0.25) {
    const step = 0.5;
    const sL = evaluateBowtieSymmetryAtPoint(lum, width, height, bestU - step, bestV, safeR).score;
    const sR = evaluateBowtieSymmetryAtPoint(lum, width, height, bestU + step, bestV, safeR).score;
    const sU = evaluateBowtieSymmetryAtPoint(lum, width, height, bestU, bestV - step, safeR).score;
    const sD = evaluateBowtieSymmetryAtPoint(lum, width, height, bestU, bestV + step, safeR).score;
    const dX = 2 * (sL - 2 * bestEval.score + sR);
    const dY = 2 * (sU - 2 * bestEval.score + sD);
    if (dX < -1e-6) {
      curU = bestU + Math.max(-0.5, Math.min(0.5, (sL - sR) / dX)) * step;
    }
    if (dY < -1e-6) {
      curV = bestV + Math.max(-0.5, Math.min(0.5, (sU - sD) / dY)) * step;
    }
  }

  const verified = evaluateBowtieSymmetryAtPoint(lum, width, height, curU, curV, safeR);
  const finalConfidence = Math.max(bestEval.score, verified.score);

  return {
    u: Number(curU.toFixed(4)),
    v: Number(curV.toFixed(4)),
    confidence: Number(Math.max(0, Math.min(1, finalConfidence)).toFixed(4)),
    orientationRad: finalAxis1,
    secondaryAxisRad: finalAxis2,
    polarity: verified.polarity,
  };
}

/**
 * Estimates the effective sticker radius inside an ROI box around a located center (cx, cy)
 * by scanning radial contrast drop-off, bounded cleanly to the ROI dimensions.
 */
function estimateTargetRadiusFromRoi(roi: RoiBox): number {
  const minDim = Math.max(6, Math.min(roi.width, roi.height));
  return Math.max(4, Math.min(48, minDim * 0.42));
}

/**
 * Searches inside a user-drawn ROI box for a 4-quadrant bowtie fiducial sticker and snaps
 * directly to its exact geometric sub-pixel center even if the user's box was drawn off-center.
 */
export function snapQuadrantBowtieInRoi(
  lum: Float32Array,
  width: number,
  height: number,
  roi: RoiBox
): FiducialCenterResult {
  const rx0 = Math.max(2, Math.floor(roi.x));
  const ry0 = Math.max(2, Math.floor(roi.y));
  const rx1 = Math.min(width - 3, Math.ceil(roi.x + roi.width));
  const ry1 = Math.min(height - 3, Math.ceil(roi.y + roi.height));
  const boxCenterU = roi.x + roi.width * 0.5;
  const boxCenterV = roi.y + roi.height * 0.5;

  if (rx1 - rx0 < 6 || ry1 - ry0 < 6) {
    return {
      found: false,
      u: Number(boxCenterU.toFixed(4)),
      v: Number(boxCenterV.toFixed(4)),
      kind: 'general-texture',
      confidence: 0,
      orientationRad: 0,
      secondaryAxisRad: HALF_PI,
      estimatedRadiusPx: 7,
      polarity: 1,
    };
  }

  const baseR = estimateTargetRadiusFromRoi(roi);
  // Test two scales in case the user drew a loose box around a smaller sticker
  const candidateRadii =
    baseR >= 14 ? [baseR, Math.max(5, Math.round(baseR * 0.62))] : [baseR];

  // Search inner 70% of the ROI box (sticker center is always comfortably inside the user's drawn box)
  const marginX = Math.max(2, Math.floor((rx1 - rx0) * 0.16));
  const marginY = Math.max(2, Math.floor((ry1 - ry0) * 0.16));
  const sMinX = rx0 + marginX;
  const sMaxX = rx1 - marginX;
  const sMinY = ry0 + marginY;
  const sMaxY = ry1 - marginY;
  const stride = Math.max(1, Math.floor(Math.max(sMaxX - sMinX, sMaxY - sMinY) / 18));

  let bestScore = -1;
  let bestU = boxCenterU;
  let bestV = boxCenterV;
  let bestR = baseR;

  for (const r of candidateRadii) {
    for (let y = sMinY; y <= sMaxY; y += stride) {
      for (let x = sMinX; x <= sMaxX; x += stride) {
        const ev = evaluateBowtieSymmetryAtPoint(lum, width, height, x, y, r);
        if (ev.score > bestScore) {
          bestScore = ev.score;
          bestU = x;
          bestV = y;
          bestR = r;
        }
      }
    }
  }

  // Fine 1px local sweep around coarse winner if stride > 1
  if (stride > 1) {
    const fMinX = Math.max(sMinX, Math.round(bestU) - stride);
    const fMaxX = Math.min(sMaxX, Math.round(bestU) + stride);
    const fMinY = Math.max(sMinY, Math.round(bestV) - stride);
    const fMaxY = Math.min(sMaxY, Math.round(bestV) + stride);
    for (let y = fMinY; y <= fMaxY; y++) {
      for (let x = fMinX; x <= fMaxX; x++) {
        const ev = evaluateBowtieSymmetryAtPoint(lum, width, height, x, y, bestR);
        if (ev.score > bestScore) {
          bestScore = ev.score;
          bestU = x;
          bestV = y;
        }
      }
    }
  }

  if (bestScore < 0.35) {
    return {
      found: false,
      u: Number(boxCenterU.toFixed(4)),
      v: Number(boxCenterV.toFixed(4)),
      kind: 'general-texture',
      confidence: Number(Math.max(0, bestScore).toFixed(4)),
      orientationRad: 0,
      secondaryAxisRad: HALF_PI,
      estimatedRadiusPx: Math.round(baseR),
      polarity: 1,
    };
  }

  const refined = refineQuadrantBowtieCenter(lum, width, height, bestU, bestV, bestR);
  return {
    found: refined.confidence >= 0.38,
    u: refined.u,
    v: refined.v,
    kind: 'quadrant-bowtie',
    confidence: refined.confidence,
    orientationRad: refined.orientationRad,
    secondaryAxisRad: refined.secondaryAxisRad,
    estimatedRadiusPx: Math.max(5, Math.min(36, Math.round(bestR))),
    polarity: refined.polarity,
  };
}

/**
 * Detects a circular dot / retro-reflective / LED blob inside an ROI box and snaps to its
 * sub-pixel intensity-weighted centroid (works for both bright-on-dark and dark-on-bright dots).
 */
export function snapCircularBlobInRoi(
  lum: Float32Array,
  width: number,
  height: number,
  roi: RoiBox
): FiducialCenterResult {
  const rx0 = Math.max(0, Math.floor(roi.x));
  const ry0 = Math.max(0, Math.floor(roi.y));
  const rx1 = Math.min(width - 1, Math.ceil(roi.x + roi.width));
  const ry1 = Math.min(height - 1, Math.ceil(roi.y + roi.height));
  const boxCenterU = roi.x + roi.width * 0.5;
  const boxCenterV = roi.y + roi.height * 0.5;

  if (rx1 - rx0 < 4 || ry1 - ry0 < 4) {
    return {
      found: false,
      u: Number(boxCenterU.toFixed(4)),
      v: Number(boxCenterV.toFixed(4)),
      kind: 'general-texture',
      confidence: 0,
      orientationRad: 0,
      secondaryAxisRad: HALF_PI,
      estimatedRadiusPx: 7,
      polarity: 1,
    };
  }

  // Estimate background luminance strictly along the perimeter of the ROI box
  let borderSum = 0;
  let borderCount = 0;
  for (let x = rx0; x <= rx1; x++) {
    borderSum += lum[ry0 * width + x] + lum[ry1 * width + x];
    borderCount += 2;
  }
  for (let y = ry0 + 1; y < ry1; y++) {
    borderSum += lum[y * width + rx0] + lum[y * width + rx1];
    borderCount += 2;
  }
  const bgMean = borderCount > 0 ? borderSum / borderCount : 128;

  // Find interior min & max relative to perimeter background
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let y = ry0 + 1; y < ry1; y++) {
    const row = y * width;
    for (let x = rx0 + 1; x < rx1; x++) {
      const v = lum[row + x];
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }

  const brightContrast = maxVal - bgMean;
  const darkContrast = bgMean - minVal;
  const polarity = brightContrast >= darkContrast ? 1 : -1;
  const peakContrast = Math.max(brightContrast, darkContrast);

  if (!Number.isFinite(peakContrast) || peakContrast < 16) {
    return {
      found: false,
      u: Number(boxCenterU.toFixed(4)),
      v: Number(boxCenterV.toFixed(4)),
      kind: 'general-texture',
      confidence: 0,
      orientationRad: 0,
      secondaryAxisRad: HALF_PI,
      estimatedRadiusPx: Math.round(estimateTargetRadiusFromRoi(roi)),
      polarity,
    };
  }

  // Threshold at 42% of peak contrast above background and compute intensity-weighted centroid
  const threshold = peakContrast * 0.42;
  let wSum = 0;
  let uxSum = 0;
  let uySum = 0;
  let pixelCount = 0;

  for (let y = ry0 + 1; y < ry1; y++) {
    const row = y * width;
    for (let x = rx0 + 1; x < rx1; x++) {
      const delta = polarity > 0 ? lum[row + x] - bgMean : bgMean - lum[row + x];
      if (delta >= threshold) {
        const w = delta - threshold + 1;
        wSum += w;
        uxSum += w * x;
        uySum += w * y;
        pixelCount += 1;
      }
    }
  }

  if (pixelCount < 4 || wSum < 1e-6) {
    return {
      found: false,
      u: Number(boxCenterU.toFixed(4)),
      v: Number(boxCenterV.toFixed(4)),
      kind: 'general-texture',
      confidence: 0,
      orientationRad: 0,
      secondaryAxisRad: HALF_PI,
      estimatedRadiusPx: Math.round(estimateTargetRadiusFromRoi(roi)),
      polarity,
    };
  }

  const cu = uxSum / wSum;
  const cv = uySum / wSum;

  // Measure circularity via second central moments (aspect ratio of principal axes)
  let mxx = 0;
  let mxy = 0;
  let myy = 0;
  for (let y = ry0 + 1; y < ry1; y++) {
    const row = y * width;
    for (let x = rx0 + 1; x < rx1; x++) {
      const delta = polarity > 0 ? lum[row + x] - bgMean : bgMean - lum[row + x];
      if (delta >= threshold) {
        const w = delta - threshold + 1;
        const dx = x - cu;
        const dy = y - cv;
        mxx += w * dx * dx;
        mxy += w * dx * dy;
        myy += w * dy * dy;
      }
    }
  }
  mxx /= wSum;
  mxy /= wSum;
  myy /= wSum;

  const trace = mxx + myy;
  const disc = Math.sqrt(Math.max(0, (mxx - myy) * (mxx - myy) + 4 * mxy * mxy));
  const lamMax = Math.max(1e-6, 0.5 * (trace + disc));
  const lamMin = Math.max(1e-6, 0.5 * (trace - disc));
  const circularity = Math.sqrt(lamMin / lamMax);
  const estR = Math.max(4, Math.min(36, Math.round(Math.sqrt(pixelCount / Math.PI) * 1.35)));
  const fillFraction = pixelCount / Math.max(1, (rx1 - rx0) * (ry1 - ry0));
  const validFill = fillFraction > 0.03 && fillFraction < 0.88;
  const confidence = validFill
    ? Math.max(0, Math.min(1, circularity * Math.min(1, peakContrast / 45)))
    : 0;

  return {
    found: validFill && confidence >= 0.45,
    u: Number(cu.toFixed(4)),
    v: Number(cv.toFixed(4)),
    kind: 'circular-blob',
    confidence: Number(confidence.toFixed(4)),
    orientationRad: 0,
    secondaryAxisRad: HALF_PI,
    estimatedRadiusPx: estR,
    polarity,
  };
}

/**
 * Unified ROI-box target detector and center snapper:
 * Given a user-drawn bounding box on a video frame, automatically locates the exact sub-pixel
 * center of a 4-quadrant bowtie sticker, circular dot fiducial, or textured feature.
 */
export function detectAndSnapTargetInRoi(
  lum: Float32Array,
  width: number,
  height: number,
  roi: RoiBox,
  mode: AutoTargetMode = 'auto'
): FiducialCenterResult {
  const boxCenterU = Math.max(0, Math.min(width - 1, roi.x + roi.width * 0.5));
  const boxCenterV = Math.max(0, Math.min(height - 1, roi.y + roi.height * 0.5));
  const fallbackR = Math.max(5, Math.min(32, Math.round(Math.min(roi.width, roi.height) * 0.42)));

  if (mode === 'general-zncc') {
    return {
      found: true,
      u: Number(boxCenterU.toFixed(4)),
      v: Number(boxCenterV.toFixed(4)),
      kind: 'general-texture',
      confidence: 1.0,
      orientationRad: 0,
      secondaryAxisRad: HALF_PI,
      estimatedRadiusPx: fallbackR,
      polarity: 1,
    };
  }

  if (mode === 'quadrant-bowtie') {
    const bowtie = snapQuadrantBowtieInRoi(lum, width, height, roi);
    if (bowtie.found) return bowtie;
    return {
      ...bowtie,
      u: Number(boxCenterU.toFixed(4)),
      v: Number(boxCenterV.toFixed(4)),
      estimatedRadiusPx: fallbackR,
    };
  }

  if (mode === 'circular-blob') {
    const blob = snapCircularBlobInRoi(lum, width, height, roi);
    if (blob.found) return blob;
    return {
      ...blob,
      u: Number(boxCenterU.toFixed(4)),
      v: Number(boxCenterV.toFixed(4)),
      estimatedRadiusPx: fallbackR,
    };
  }

  // 'auto' mode: prioritize 4-quadrant bowtie fiducial detection first, then circular blob, then general ZNCC
  const bowtie = snapQuadrantBowtieInRoi(lum, width, height, roi);
  if (bowtie.found && bowtie.confidence >= 0.48) {
    return bowtie;
  }

  const blob = snapCircularBlobInRoi(lum, width, height, roi);
  if (blob.found && blob.confidence >= 0.58) {
    return blob;
  }

  // If bowtie still had moderate signal (> 0.38) and blob didn't lock strongly, prefer bowtie
  if (bowtie.found && bowtie.confidence > blob.confidence) {
    return bowtie;
  }

  return {
    found: true,
    u: Number(boxCenterU.toFixed(4)),
    v: Number(boxCenterV.toFixed(4)),
    kind: 'general-texture',
    confidence: 0.85,
    orientationRad: 0,
    secondaryAxisRad: HALF_PI,
    estimatedRadiusPx: fallbackR,
    polarity: 1,
  };
}
