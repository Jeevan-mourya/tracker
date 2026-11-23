import { describe, it, expect, vi, afterEach } from 'vitest';
import { AviHighSpeedLoader } from './aviHighSpeedLoader';
import { ImageSequenceLoader } from './imageSequenceLoader';

interface MockBitmap extends ImageBitmap {
  id: number;
  closed: boolean;
}

function makeMockBitmapFactory(width: number, height: number, delayMs = 8) {
  let nextId = 1;
  const created: MockBitmap[] = [];
  const fn = vi.fn(async (): Promise<ImageBitmap> => {
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    const bmp: MockBitmap = {
      id: nextId++,
      width,
      height,
      closed: false,
      close() {
        this.closed = true;
      },
    };
    created.push(bmp);
    return bmp;
  });
  return { fn, created };
}

describe('Video Frame Loader Cache Hygiene & 128 MB VRAM Budget (Fix H2)', () => {
  const originalCreateImageBitmap = globalThis.createImageBitmap;

  afterEach(() => {
    globalThis.createImageBitmap = originalCreateImageBitmap;
  });

  it('deduplicates concurrent AviHighSpeedLoader.getFrameBitmap calls, closes overwritten & evicted ImageBitmaps, and enforces <= 128 MB budget', async () => {
    // 4K RGBA frame = 3840 * 2160 * 4 = 33,177,600 bytes (~31.64 MiB) -> max 4 frames fit in 128 MiB
    const width = 3840;
    const height = 2160;
    const frameBytes = width * height * 4;
    const { fn, created } = makeMockBitmapFactory(width, height, 10);
    globalThis.createImageBitmap = fn as unknown as typeof createImageBitmap;

    const frameCount = 10;
    const dummyChunk = new Uint8Array(frameCount * 64);
    const blob = new Blob([dummyChunk], { type: 'video/x-msvideo' });
    const loader = new AviHighSpeedLoader(blob, '4k_highspeed.avi', 120);

    loader.metadata = {
      fileName: '4k_highspeed.avi',
      fileSizeBytes: dummyChunk.byteLength,
      width,
      height,
      isTopDown: true,
      bitCount: 24,
      compressionFourCC: 'MJPG',
      compressionCode: 0x47504a4d,
      fps: 1000,
      totalFrames: frameCount,
      durationSec: frameCount / 1000,
      isOpenDML: false,
      indexType: 'legacy_idx1',
      indexMemoryBytes: frameCount * 16,
      sourceKind: 'avi',
    };

    const offsets = new Float64Array(frameCount);
    const sizes = new Uint32Array(frameCount);
    const flags = new Uint8Array(frameCount);
    for (let i = 0; i < frameCount; i++) {
      offsets[i] = i * 64;
      sizes[i] = 64;
      flags[i] = 1;
    }
    loader.frameIndex = { count: frameCount, offsets, sizes, flags };

    // 1. Concurrent getFrameBitmap(0) calls must deduplicate into a SINGLE decode
    const [b0a, b0b, b0c] = await Promise.all([
      loader.getFrameBitmap(0),
      loader.getFrameBitmap(0),
      loader.getFrameBitmap(0),
    ]);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(b0a).toBe(b0b);
    expect(b0b).toBe(b0c);
    expect(loader.cacheBytesUsed).toBe(frameBytes);

    // 2. Overwriting an existing key in bitmap cache must close the replaced ImageBitmap
    const replacementBmp: MockBitmap = {
      id: 999,
      width,
      height,
      closed: false,
      close() {
        this.closed = true;
      },
    };
    (loader as unknown as { cacheBitmap: (idx: number, bmp: ImageBitmap) => void }).cacheBitmap(
      0,
      replacementBmp
    );
    expect(created[0].closed).toBe(true);
    expect(replacementBmp.closed).toBe(false);
    expect(loader.cacheBytesUsed).toBe(frameBytes);

    // 3. Decode frames 1..9 sequentially -> total uncompressed would be > 316 MiB,
    //    must evict & close old ImageBitmaps to stay strictly <= 128 MiB
    const MAX_BUDGET = 128 * 1024 * 1024;
    for (let f = 1; f < frameCount; f++) {
      const bmp = await loader.getFrameBitmap(f);
      expect(bmp).not.toBeNull();
      expect(loader.cacheBytesUsed).toBeLessThanOrEqual(MAX_BUDGET);
    }

    // Replacement bitmap for frame 0 must have been evicted and closed
    expect(replacementBmp.closed).toBe(true);
    const closedCount = created.filter((b) => b.closed).length + (replacementBmp.closed ? 1 : 0);
    const activeCount = loader.cachedBitmapCount;
    expect(activeCount).toBeLessThanOrEqual(Math.floor(MAX_BUDGET / frameBytes));
    expect(closedCount).toBeGreaterThanOrEqual(frameCount - activeCount);

    // 4. dispose() closes every remaining cached ImageBitmap and zeroes tracked bytes
    loader.dispose();
    expect(loader.cacheBytesUsed).toBe(0);
    expect(loader.cachedBitmapCount).toBe(0);
    expect(created.every((b) => b.closed)).toBe(true);
  });

  it('deduplicates concurrent ImageSequenceLoader.getFrameBitmap calls and enforces <= 128 MB cache cap', async () => {
    const width = 3840;
    const height = 2160;
    const { fn, created } = makeMockBitmapFactory(width, height, 6);
    globalThis.createImageBitmap = fn as unknown as typeof createImageBitmap;

    const files = Array.from({ length: 8 }, (_, idx) => {
      return new File([new Uint8Array(32)], `frame_${String(idx).padStart(4, '0')}.png`, {
        type: 'image/png',
      });
    });

    const seqLoader = ImageSequenceLoader.fromFiles(files, 1000, 120);
    await seqLoader.initialize();

    const [f1a, f1b] = await Promise.all([
      seqLoader.getFrameBitmap(1),
      seqLoader.getFrameBitmap(1),
    ]);
    expect(f1a).toBe(f1b);
    expect(fn).toHaveBeenCalledTimes(2); // 1 during initialize() probe of frame 0 + 1 for frame 1

    const MAX_BUDGET = 128 * 1024 * 1024;
    for (let i = 2; i < files.length; i++) {
      await seqLoader.getFrameBitmap(i);
      expect(seqLoader.cacheBytesUsed).toBeLessThanOrEqual(MAX_BUDGET);
    }

    expect(created.some((b) => b.closed)).toBe(true);
    seqLoader.dispose();
    expect(seqLoader.cacheBytesUsed).toBe(0);
    expect(created.every((b) => b.closed)).toBe(true);
  });
});
