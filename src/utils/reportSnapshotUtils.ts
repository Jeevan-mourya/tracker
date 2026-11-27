/**
 * Memory-Safe Snapshot Normalization, Lightweight Text-Default Persistence,
 * and Detached Offscreen Tier-2 Video Frame Extraction Utilities.
 *
 * - Keeps Base64 snapshot images strictly in memory-only React state (never localStorage).
 * - Persists only lightweight text defaults (Author, Facility, Classification, Reviewer).
 * - Encodes video/stereo/loupe frames as JPEG (quality 0.90, max width 1600 px).
 * - Normalizes any attached external image through an offscreen canvas to PNG or JPEG
 *   for guaranteed pdf-lib embedPng / embedJpg compatibility.
 * - Uses temporary detached offscreen <video> elements (cleaned up immediately) for
 *   Tier-2 batch keyframe extraction so the live viewport <video> and SeekController
 *   are never disturbed.
 */

import { recordSwallowedException } from './diagnosticLog';

export const REPORT_DEFAULTS_STORAGE_KEY = 'tracker_defense_report_defaults_v1';

export interface PersistedReportTextDefaults {
  author?: string;
  facility?: string;
  classification?: string;
  reviewerName?: string;
  footerLabel?: string;
}

export function loadReportConfigDefaults(): PersistedReportTextDefaults {
  if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') {
    return {};
  }
  try {
    const raw = localStorage.getItem(REPORT_DEFAULTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    return {
      author: typeof parsed.author === 'string' && parsed.author.trim() ? parsed.author : undefined,
      facility:
        typeof parsed.facility === 'string' && parsed.facility.trim() ? parsed.facility : undefined,
      classification:
        typeof parsed.classification === 'string' && parsed.classification.trim()
          ? parsed.classification
          : undefined,
      reviewerName:
        typeof parsed.reviewerName === 'string' && parsed.reviewerName.trim()
          ? parsed.reviewerName
          : undefined,
      footerLabel:
        typeof parsed.footerLabel === 'string' ? parsed.footerLabel : undefined,
    };
  } catch {
    return {};
  }
}

export function saveReportConfigDefaults(defaults: PersistedReportTextDefaults): void {
  if (typeof localStorage === 'undefined' || typeof localStorage.setItem !== 'function') {
    return;
  }
  try {
    // Strictly whitelist lightweight text fields — NEVER store snapshots or Base64 data
    const payload: PersistedReportTextDefaults = {
      author: defaults.author?.slice(0, 120),
      facility: defaults.facility?.slice(0, 160),
      classification: defaults.classification?.slice(0, 120),
      reviewerName: defaults.reviewerName?.slice(0, 120),
      footerLabel: defaults.footerLabel?.slice(0, 160),
    };
    localStorage.setItem(REPORT_DEFAULTS_STORAGE_KEY, JSON.stringify(payload));
  } catch (err: unknown) {
    recordSwallowedException('reportSnapshotUtils.saveReportConfigDefaults', err);
  }
}

/**
 * Encodes an HTMLCanvasElement to high-quality JPEG (0.90) capped at maxWidth (1600 px),
 * compositing over a solid white background so transparent edges never turn black in JPEG.
 */
export function encodeCanvasToReportJpeg(
  sourceCanvas: HTMLCanvasElement,
  maxWidth: number = 1600,
  quality: number = 0.9
): { dataUrl: string; width: number; height: number; mimeType: 'image/jpeg' } | null {
  if (!sourceCanvas || sourceCanvas.width <= 0 || sourceCanvas.height <= 0) return null;
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;

  try {
    const srcW = sourceCanvas.width;
    const srcH = sourceCanvas.height;
    const scale = srcW > maxWidth ? maxWidth / srcW : 1;
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));

    const target = document.createElement('canvas');
    target.width = outW;
    target.height = outH;
    const ctx = target.getContext('2d');
    if (!ctx) return null;

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, outW, outH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(sourceCanvas, 0, 0, outW, outH);

    const dataUrl = target.toDataURL('image/jpeg', quality);
    if (!dataUrl || !dataUrl.startsWith('data:image/jpeg')) {
      return null;
    }
    return { dataUrl, width: outW, height: outH, mimeType: 'image/jpeg' };
  } catch {
    return null;
  }
}

/**
 * Normalizes any uploaded external image file (PNG, JPG, WebP, BMP, etc.) through an
 * offscreen canvas into clean PNG (for PNG inputs) or JPEG 0.90 (for photographic inputs),
 * capped at maxWidth (1600 px), guaranteeing pdf-lib embedPng / embedJpg compatibility.
 */
export async function normalizeExternalImageFile(
  file: File,
  maxWidth: number = 1600,
  quality: number = 0.9
): Promise<{
  dataUrl: string;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
} | null> {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null;
  }

  const preferPng = file.type === 'image/png' || /\.png$/i.test(file.name);

  // Path A: createImageBitmap (fast, respects EXIF orientation in modern browsers)
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(file);
      const scale = bitmap.width > maxWidth ? maxWidth / bitmap.width : 1;
      const outW = Math.max(1, Math.round(bitmap.width * scale));
      const outH = Math.max(1, Math.round(bitmap.height * scale));

      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, outW, outH);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, outW, outH);

      const mimeType: 'image/png' | 'image/jpeg' = preferPng ? 'image/png' : 'image/jpeg';
      const dataUrl = preferPng
        ? canvas.toDataURL('image/png')
        : canvas.toDataURL('image/jpeg', quality);
      if (!dataUrl.startsWith('data:image/')) return null;
      return { dataUrl, mimeType, width: outW, height: outH };
    } catch (err: unknown) {
      recordSwallowedException('reportSnapshotUtils.normalizeExternalImageFile.bitmap', err, file.name);
    } finally {
      try {
        bitmap?.close();
      } catch (closeErr: unknown) {
        recordSwallowedException('reportSnapshotUtils.normalizeExternalImageFile.bitmapClose', closeErr);
      }
    }
  }

  // Path B: HTMLImageElement + object URL fallback
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const natW = img.naturalWidth || img.width || 1;
        const natH = img.naturalHeight || img.height || 1;
        const scale = natW > maxWidth ? maxWidth / natW : 1;
        const outW = Math.max(1, Math.round(natW * scale));
        const outH = Math.max(1, Math.round(natH * scale));

        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, outW, outH);
        ctx.drawImage(img, 0, 0, outW, outH);

        const mimeType: 'image/png' | 'image/jpeg' = preferPng ? 'image/png' : 'image/jpeg';
        const dataUrl = preferPng
          ? canvas.toDataURL('image/png')
          : canvas.toDataURL('image/jpeg', quality);
        resolve(dataUrl.startsWith('data:image/') ? { dataUrl, mimeType, width: outW, height: outH } : null);
      } catch {
        resolve(null);
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(null);
    };
    img.src = objectUrl;
  });
}

/**
 * Seeks a temporary detached offscreen HTML5 <video> element pointed at `videoUrl`
 * to extract a single frame onto `targetCtx` without disturbing the live viewport <video>
 * or colliding with Phase 2's SeekController. Always cleans up the temporary video immediately.
 */
export async function drawDetachedVideoFrameToContext(params: {
  videoUrl: string;
  targetFrame: number;
  containerFps: number;
  ctx: CanvasRenderingContext2D;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
}): Promise<boolean> {
  const { videoUrl, targetFrame, containerFps, ctx, dx, dy, dw, dh } = params;
  if (!videoUrl || typeof document === 'undefined') return false;

  const tempVideo = document.createElement('video');
  tempVideo.muted = true;
  tempVideo.playsInline = true;
  tempVideo.preload = 'auto';
  tempVideo.crossOrigin = 'anonymous';

  try {
    tempVideo.src = videoUrl;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('detached video metadata timeout')), 4000);
      tempVideo.onloadedmetadata = () => {
        clearTimeout(timer);
        resolve();
      };
      tempVideo.onerror = () => {
        clearTimeout(timer);
        reject(new Error('detached video load error'));
      };
    });

    const safeFps = Math.max(0.001, containerFps || 30);
    const maxDur = Number.isFinite(tempVideo.duration) && tempVideo.duration > 0 ? tempVideo.duration : 0;
    const seekTime = Math.max(
      0,
      Math.min(Math.max(0, maxDur - 0.001), targetFrame / safeFps)
    );

    if (Math.abs(tempVideo.currentTime - seekTime) > 0.0005 || tempVideo.readyState < 2) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 3000);
        const finish = () => {
          clearTimeout(timer);
          resolve();
        };
        tempVideo.onseeked = finish;
        tempVideo.onloadeddata = () => {
          if (Math.abs(tempVideo.currentTime - seekTime) <= 0.001) finish();
        };
        tempVideo.currentTime = seekTime;
      });
    }

    if (tempVideo.readyState >= 2 && tempVideo.videoWidth > 0 && tempVideo.videoHeight > 0) {
      ctx.drawImage(tempVideo, dx, dy, dw, dh);
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    try {
      tempVideo.pause();
      tempVideo.onloadedmetadata = null;
      tempVideo.onseeked = null;
      tempVideo.onloadeddata = null;
      tempVideo.onerror = null;
      tempVideo.removeAttribute('src');
      tempVideo.load();
    } catch (err: unknown) {
      recordSwallowedException('reportSnapshotUtils.drawDetachedVideoFrameToContext.cleanup', err);
    }
  }
}
