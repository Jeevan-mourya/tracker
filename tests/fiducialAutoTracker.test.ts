import { describe, it, expect } from 'vitest';
import {
  DEFAULT_AUTO_TRACKER_CONFIG,
  autoTrackSequenceWithReportOnFrameSource,
  detectAndSnapTargetInRoi,
  evaluateBowtieSymmetryAtPoint,
  refineQuadrantBowtieCenter,
  snapCircularBlobInRoi,
} from '../src/math/autoTracker';
import type {
  UnifiedFrameMetadata,
  UnifiedFrameSource,
  RawLumaFrame,
} from '../src/video/unifiedFrameSource';

/**
 * Renders an anti-aliased 4x4 supersampled 4-quadrant photogrammetry bowtie sticker
 * (yellow/black or white/black) into a Float32Array luminance buffer (0..255).
 * Supports arbitrary sub-pixel center (cx, cy), in-plane rotation angleRad,
 * optional affine perspective shear/aspect distortion, and subtle deterministic texture/blur.
 */
function renderBowtieStickerLuma(
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  angleRad: number,
  options?: {
    bgLuma?: number;
    brightLuma?: number;
    darkLuma?: number;
    scaleX?: number;
    scaleY?: number;
    shearX?: number;
    invertedPolarity?: boolean;
    addBackgroundDistractors?: boolean;
  }
): Float32Array {
  const bgLuma = options?.bgLuma ?? 132;
  const brightLuma = options?.brightLuma ?? 238; // Yellow/white quadrant luminance
  const darkLuma = options?.darkLuma ?? 24;      // Matte black quadrant luminance
  const scaleX = options?.scaleX ?? 1.0;
  const scaleY = options?.scaleY ?? 1.0;
  const shearX = options?.shearX ?? 0.0;
  const inverted = options?.invertedPolarity ?? false;

  const lum = new Float32Array(width * height);
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const sub = 12;
  const invSub = 1 / sub;
  const invSubSq = 1 / (sub * sub);
  const rSq = radius * radius;

  // Inverse of 2x2 affine distortion matrix A = [[scaleX, shearX], [0, scaleY]]
  const detA = scaleX * scaleY;
  const invA00 = scaleY / detA;
  const invA01 = -shearX / detA;
  const invA11 = scaleX / detA;

  const bound = radius * Math.max(scaleX, scaleY) + Math.abs(shearX) * radius + 2.5;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const dyApprox = Math.abs(y - cy);
    for (let x = 0; x < width; x++) {
      if (dyApprox > bound || Math.abs(x - cx) > bound) {
        let bg = bgLuma;
        if (options?.addBackgroundDistractors) {
          bg += 8 * Math.sin(x * 0.09) + 6 * Math.cos(y * 0.07);
        }
        lum[row + x] = Math.max(0, Math.min(255, bg));
        continue;
      }
      let acc = 0;
      for (let sy = 0; sy < sub; sy++) {
        const py = y + (sy + 0.5) * invSub - 0.5 - cy;
        for (let sx = 0; sx < sub; sx++) {
          const px = x + (sx + 0.5) * invSub - 0.5 - cx;

          // Undo affine perspective distortion to sticker's canonical plane
          const ux = invA00 * px + invA01 * py;
          const uy = invA11 * py;

          // Undo in-plane rotation
          const rx = cosA * ux + sinA * uy;
          const ry = -sinA * ux + cosA * uy;

          const dSq = rx * rx + ry * ry;
          if (dSq <= rSq) {
            const quadBright = rx * ry >= 0;
            const isBright = inverted ? !quadBright : quadBright;
            acc += isBright ? brightLuma : darkLuma;
          } else {
            let bg = bgLuma;
            if (options?.addBackgroundDistractors) {
              // Mild deterministic riveted-fuselage gradient & panel line far from sticker
              bg += 8 * Math.sin(x * 0.09) + 6 * Math.cos(y * 0.07);
            }
            acc += bg;
          }
        }
      }
      lum[row + x] = Math.max(0, Math.min(255, acc * invSubSq));
    }
  }
  return lum;
}

/**
 * Applies a separable 3x3 Gaussian blur ([1, 2, 1] / 4) to simulate camera optics / mild defocus.
 */
function applyGaussianBlur3x3(lum: Float32Array, width: number, height: number): Float32Array {
  const tmp = new Float32Array(width * height);
  const out = new Float32Array(width * height);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < width - 1 ? x + 1 : width - 1;
      tmp[row + x] = 0.25 * lum[row + xm] + 0.5 * lum[row + x] + 0.25 * lum[row + xp];
    }
  }
  for (let y = 0; y < height; y++) {
    const ym = (y > 0 ? y - 1 : 0) * width;
    const y0 = y * width;
    const yp = (y < height - 1 ? y + 1 : height - 1) * width;
    for (let x = 0; x < width; x++) {
      out[y0 + x] = 0.25 * tmp[ym + x] + 0.5 * tmp[y0 + x] + 0.25 * tmp[yp + x];
    }
  }
  return out;
}

/**
 * Renders an anti-aliased circular retro-reflective dot / LED fiducial on dark background.
 */
function renderCircularDotLuma(
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  bgLuma = 30,
  dotLuma = 240
): Float32Array {
  const lum = new Float32Array(width * height);
  const sub = 4;
  const invSub = 1 / sub;
  const invSubSq = 1 / (sub * sub);
  const rSq = radius * radius;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let sy = 0; sy < sub; sy++) {
        const dy = y + (sy + 0.5) * invSub - 0.5 - cy;
        for (let sx = 0; sx < sub; sx++) {
          const dx = x + (sx + 0.5) * invSub - 0.5 - cx;
          acc += dx * dx + dy * dy <= rSq ? dotLuma : bgLuma;
        }
      }
      lum[row + x] = acc * invSubSq;
    }
  }
  return lum;
}

/**
 * Creates a headless UnifiedFrameSource backed by synthetic Float32Array luma frames.
 */
function createSyntheticFrameSource(
  width: number,
  height: number,
  fps: number,
  frames: Float32Array[]
): UnifiedFrameSource {
  const metadata: UnifiedFrameMetadata = {
    fileName: 'synthetic_fiducial_test.cine',
    fileSizeBytes: width * height * frames.length,
    width,
    height,
    isTopDown: true,
    bitCount: 8,
    compressionFourCC: 'RAW ',
    compressionCode: 0,
    fps,
    totalFrames: frames.length,
    durationSec: frames.length / fps,
    isOpenDML: false,
    indexType: 'cine_pimage',
    indexMemoryBytes: 0,
    sourceKind: 'cine',
    bitDepth: 8,
  };

  return {
    metadata,
    width,
    height,
    totalFrames: frames.length,
    fps,
    durationSec: frames.length / fps,
    sourceKind: 'cine',
    async initialize(): Promise<UnifiedFrameMetadata> {
      return metadata;
    },
    async getFrame(): Promise<ImageBitmap | null> {
      return null;
    },
    async getFrameBitmap(): Promise<ImageBitmap | null> {
      return null;
    },
    async getFrameImageData(frameIndex: number): Promise<ImageData | null> {
      const f = frames[frameIndex];
      if (!f) return null;
      const data = new Uint8ClampedArray(width * height * 4);
      for (let i = 0; i < f.length; i++) {
        const v = Math.max(0, Math.min(255, Math.round(f[i])));
        const idx = i * 4;
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
        data[idx + 3] = 255;
      }
      return { width, height, data, colorSpace: 'srgb' } as ImageData;
    },
    async getRawLumaFrame(frameIndex: number): Promise<RawLumaFrame | null> {
      const f = frames[frameIndex];
      if (!f) return null;
      return {
        width,
        height,
        bitDepth: 8,
        maxValue: 255,
        data: f,
      };
    },
    dispose(): void {
      // No GPU resources allocated in headless synthetic source
    },
  };
}

describe('Photogrammetry Fiducial & ROI Box Auto-Tracker Engine', () => {
  it('snaps off-center ROI boxes onto the exact sub-pixel center of a 4-quadrant bowtie sticker across arbitrary rotations', () => {
    const width = 160;
    const height = 160;
    const trueU = 82.37;
    const trueV = 77.64;
    const radius = 16;
    const testAnglesDeg = [0, 17, 45, 73, 128, 215];

    for (const deg of testAnglesDeg) {
      const lum = renderBowtieStickerLuma(
        width,
        height,
        trueU,
        trueV,
        radius,
        (deg * Math.PI) / 180,
        { addBackgroundDistractors: true }
      );

      // Simulate user drawing a loose, noticeably off-center selection box (+6.4, -4.8 px offset)
      const roiBox = {
        x: trueU - 20 + 6.4,
        y: trueV - 20 - 4.8,
        width: 44,
        height: 42,
      };

      const detected = detectAndSnapTargetInRoi(lum, width, height, roiBox, 'auto');
      expect(detected.found).toBe(true);
      expect(detected.kind).toBe('quadrant-bowtie');
      expect(detected.confidence).toBeGreaterThan(0.65);

      const errPx = Math.hypot(detected.u - trueU, detected.v - trueV);
      expect(errPx).toBeLessThan(0.08);
    }
  });

  it('locks onto perspective-skewed and optically blurred bowtie stickers without eccentricity bias', () => {
    const width = 180;
    const height = 180;
    const trueU = 91.28;
    const trueV = 86.72;
    const rawLum = renderBowtieStickerLuma(
      width,
      height,
      trueU,
      trueV,
      18,
      (28 * Math.PI) / 180,
      {
        scaleX: 1.0,
        scaleY: 0.72, // Foreshortened ellipse (~44° viewing obliquity)
        shearX: 0.24, // Skewed non-orthogonal quadrant axes
        addBackgroundDistractors: true,
      }
    );
    const blurred = applyGaussianBlur3x3(rawLum, width, height);

    const roiBox = {
      x: trueU - 24 - 4.5,
      y: trueV - 22 + 3.8,
      width: 52,
      height: 46,
    };

    const detected = detectAndSnapTargetInRoi(blurred, width, height, roiBox, 'quadrant-bowtie');
    expect(detected.found).toBe(true);
    expect(detected.kind).toBe('quadrant-bowtie');

    const errPx = Math.hypot(detected.u - trueU, detected.v - trueV);
    expect(errPx).toBeLessThan(0.12);
  });

  it('tracks an accelerating and continuously spinning (>280 deg) 4-quadrant sticker across 21 frames with sub-pixel accuracy and zero drift', async () => {
    const width = 220;
    const height = 260;
    const totalFrames = 21;
    const stickerRadius = 15;

    // Ground-truth free-fall parabola + horizontal drift + 14 deg/frame continuous spin (280 deg total)
    const gt: Array<{ u: number; v: number; deg: number }> = [];
    const frames: Float32Array[] = [];

    for (let f = 0; f < totalFrames; f++) {
      const u = 48.35 + 5.6 * f + 0.06 * f * f;
      const v = 34.8 + 1.8 * f + 0.36 * f * f;
      const deg = 12 + 14 * f;
      gt.push({ u, v, deg });
      frames.push(
        renderBowtieStickerLuma(width, height, u, v, stickerRadius, (deg * Math.PI) / 180, {
          addBackgroundDistractors: true,
        })
      );
    }

    const source = createSyntheticFrameSource(width, height, 100, frames);

    // User draws an off-center selection box around Frame 0 sticker
    const seedRoi = {
      x: gt[0].u - 19 + 5.0,
      y: gt[0].v - 19 - 4.0,
      width: 40,
      height: 40,
    };

    const report = await autoTrackSequenceWithReportOnFrameSource(
      source,
      0,
      totalFrames - 1,
      1,
      seedRoi.x + seedRoi.width / 2,
      seedRoi.y + seedRoi.height / 2,
      {
        ...DEFAULT_AUTO_TRACKER_CONFIG,
        targetMode: 'auto',
        roiBox: seedRoi,
        templateRadius: 15,
        searchRadius: 28,
        rotationInvariant: true,
        useVelocityPrediction: true,
        useAccelerationPrediction: true,
        trackDirection: 'forward',
      }
    );

    expect(report.stoppedReason).toBe('completed');
    expect(report.detectedTargetKind).toBe('quadrant-bowtie');
    expect(report.points.length).toBe(totalFrames);

    let sumErr = 0;
    let maxErr = 0;
    for (let i = 0; i < totalFrames; i++) {
      const pt = report.points[i];
      expect(pt.frame).toBe(i);
      const err = Math.hypot(pt.u - gt[i].u, pt.v - gt[i].v);
      sumErr += err;
      if (err > maxErr) maxErr = err;
    }

    const meanErr = sumErr / totalFrames;
    expect(meanErr).toBeLessThan(0.10);
    expect(maxErr).toBeLessThan(0.18);
  });

  it('auto-detects and tracks circular retro-reflective dot fiducials with sub-pixel centroid precision', async () => {
    const width = 160;
    const height = 160;
    const totalFrames = 10;
    const gt: Array<{ u: number; v: number }> = [];
    const frames: Float32Array[] = [];

    for (let f = 0; f < totalFrames; f++) {
      const u = 42.4 + 6.2 * f;
      const v = 50.65 + 3.4 * f + 0.15 * f * f;
      gt.push({ u, v });
      frames.push(renderCircularDotLuma(width, height, u, v, 8.5));
    }

    const seedRoi = {
      x: gt[0].u - 16 + 3.5,
      y: gt[0].v - 16 - 3.0,
      width: 34,
      height: 34,
    };

    const snap = snapCircularBlobInRoi(frames[0], width, height, seedRoi);
    expect(snap.found).toBe(true);
    expect(snap.kind).toBe('circular-blob');
    expect(Math.hypot(snap.u - gt[0].u, snap.v - gt[0].v)).toBeLessThan(0.08);

    const source = createSyntheticFrameSource(width, height, 100, frames);
    const report = await autoTrackSequenceWithReportOnFrameSource(
      source,
      0,
      totalFrames - 1,
      1,
      seedRoi.x + seedRoi.width / 2,
      seedRoi.y + seedRoi.height / 2,
      {
        ...DEFAULT_AUTO_TRACKER_CONFIG,
        targetMode: 'auto',
        roiBox: seedRoi,
        templateRadius: 11,
        searchRadius: 24,
      }
    );

    expect(report.stoppedReason).toBe('completed');
    expect(report.detectedTargetKind).toBe('circular-blob');
    expect(report.points.length).toBe(totalFrames);

    for (let i = 0; i < totalFrames; i++) {
      const err = Math.hypot(report.points[i].u - gt[i].u, report.points[i].v - gt[i].v);
      expect(err).toBeLessThan(0.10);
    }
  });

  it('tracks bidirectionally from a mid-sequence seed frame and returns chronologically sorted frames without duplicates', async () => {
    const width = 200;
    const height = 160;
    const totalFrames = 17; // frames 0..16, seed at frame 8
    const seedFrame = 8;
    const gt: Array<{ u: number; v: number }> = [];
    const frames: Float32Array[] = [];

    for (let f = 0; f < totalFrames; f++) {
      const u = 32.2 + 7.5 * f;
      const v = 80.4 + 14 * Math.sin(f * 0.25);
      gt.push({ u, v });
      frames.push(
        renderBowtieStickerLuma(width, height, u, v, 14, (f * 9 * Math.PI) / 180)
      );
    }

    const source = createSyntheticFrameSource(width, height, 100, frames);
    const seedRoi = {
      x: gt[seedFrame].u - 18 + 3.2,
      y: gt[seedFrame].v - 18 - 2.6,
      width: 38,
      height: 38,
    };

    const report = await autoTrackSequenceWithReportOnFrameSource(
      source,
      seedFrame,
      totalFrames - 1,
      1,
      seedRoi.x + seedRoi.width / 2,
      seedRoi.y + seedRoi.height / 2,
      {
        ...DEFAULT_AUTO_TRACKER_CONFIG,
        targetMode: 'auto',
        roiBox: seedRoi,
        templateRadius: 14,
        searchRadius: 24,
        trackDirection: 'bidirectional',
        rangeStartFrame: 0,
      }
    );

    expect(report.stoppedReason).toBe('completed');
    expect(report.points.length).toBe(totalFrames);

    // Strictly monotonic 0..16 with no duplicate seedFrame
    let sumErr = 0;
    for (let i = 0; i < totalFrames; i++) {
      expect(report.points[i].frame).toBe(i);
      const err = Math.hypot(report.points[i].u - gt[i].u, report.points[i].v - gt[i].v);
      sumErr += err;
      expect(err).toBeLessThan(0.15);
    }
    expect(sumErr / totalFrames).toBeLessThan(0.08);
  });

  it('rejects sharp step edges as false bowtie detections and halts cleanly on uniform flat regions', async () => {
    const width = 128;
    const height = 128;

    // 1. Sharp vertical step edge (should NOT trigger quadrant-bowtie)
    const stepEdge = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        stepEdge[y * width + x] = x < 64 ? 30 : 230;
      }
    }
    const edgeSym = evaluateBowtieSymmetryAtPoint(stepEdge, width, height, 64, 64, 14);
    expect(edgeSym.score).toBeLessThan(0.35);

    const edgeDetect = detectAndSnapTargetInRoi(
      stepEdge,
      width,
      height,
      { x: 46, y: 46, width: 36, height: 36 },
      'auto'
    );
    expect(edgeDetect.kind).not.toBe('quadrant-bowtie');

    // 2. Uniform flat background (refine should return low confidence and tracker stops with flat_template)
    const flat = new Float32Array(width * height).fill(128);
    const refinedFlat = refineQuadrantBowtieCenter(flat, width, height, 64, 64, 14);
    expect(refinedFlat.confidence).toBeLessThan(0.25);

    const flatSource = createSyntheticFrameSource(width, height, 60, [flat, flat, flat]);
    const flatReport = await autoTrackSequenceWithReportOnFrameSource(
      flatSource,
      0,
      2,
      1,
      64,
      64,
      {
        ...DEFAULT_AUTO_TRACKER_CONFIG,
        targetMode: 'auto',
      }
    );
    expect(flatReport.stoppedReason).toBe('flat_template');
    expect(flatReport.points.length).toBe(0);
  });
});
