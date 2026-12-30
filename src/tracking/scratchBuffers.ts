/**
 * @module tracking/scratchBuffers
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard Zero-Allocation Reusable Typed-Array Memory Pool
 * @req REQ-GEO-001
 * @determinism 100% Deterministic
 *
 * Pre-allocated, lazily-grown scratch buffers shared across per-frame CV operations
 * (luminance conversion, foreground residual, 2D integral images, coarse pyramid,
 * PSR evaluation grid, and temporal median sorting) so per-pixel and per-frame hot
 * loops perform ZERO garbage-collected TypedArray allocations.
 */

export class TrackerScratchBuffers {
  private luminanceBuf: Float32Array = new Float32Array(0);
  private foregroundBuf: Float32Array = new Float32Array(0);
  private coarseBuf: Float32Array = new Float32Array(0);
  private integralSumBuf: Float64Array = new Float64Array(0);
  private integralSqBuf: Float64Array = new Float64Array(0);
  private psrGridBuf: Float32Array = new Float32Array(81);
  private icLkSampleBuf: Float32Array = new Float32Array(0);
  private icLkGxBuf: Float32Array = new Float32Array(0);
  private icLkGyBuf: Float32Array = new Float32Array(0);
  private medianSortBuf: Float32Array = new Float32Array(16);
  private prevRoiCopyBuf: Float32Array = new Float32Array(0);
  private borderSampleBuf: Float32Array = new Float32Array(256);
  private pyr2Buf: Float32Array = new Float32Array(0);
  private pyr4Buf: Float32Array = new Float32Array(0);
  private pyrSatSumBuf: Float64Array = new Float64Array(0);
  private pyrSatSqBuf: Float64Array = new Float64Array(0);

  public getLuminance(pixelCount: number): Float32Array {
    if (this.luminanceBuf.length < pixelCount) {
      this.luminanceBuf = new Float32Array(pixelCount);
    }
    return this.luminanceBuf.subarray(0, pixelCount);
  }

  public getForeground(pixelCount: number): Float32Array {
    if (this.foregroundBuf.length < pixelCount) {
      this.foregroundBuf = new Float32Array(pixelCount);
    }
    return this.foregroundBuf.subarray(0, pixelCount);
  }

  public getCoarse(pixelCount: number): Float32Array {
    if (this.coarseBuf.length < pixelCount) {
      this.coarseBuf = new Float32Array(pixelCount);
    }
    return this.coarseBuf.subarray(0, pixelCount);
  }

  public getIntegralSum(cellCount: number): Float64Array {
    if (this.integralSumBuf.length < cellCount) {
      this.integralSumBuf = new Float64Array(cellCount);
    }
    return this.integralSumBuf.subarray(0, cellCount);
  }

  public getIntegralSq(cellCount: number): Float64Array {
    if (this.integralSqBuf.length < cellCount) {
      this.integralSqBuf = new Float64Array(cellCount);
    }
    return this.integralSqBuf.subarray(0, cellCount);
  }

  public getPsrGrid(cellCount: number): Float32Array {
    if (this.psrGridBuf.length < cellCount) {
      this.psrGridBuf = new Float32Array(cellCount);
    }
    return this.psrGridBuf.subarray(0, cellCount);
  }

  public getIcLkSample(patchPixels: number): Float32Array {
    if (this.icLkSampleBuf.length < patchPixels) {
      this.icLkSampleBuf = new Float32Array(patchPixels);
    }
    return this.icLkSampleBuf.subarray(0, patchPixels);
  }

  public getIcLkGx(patchPixels: number): Float32Array {
    if (this.icLkGxBuf.length < patchPixels) {
      this.icLkGxBuf = new Float32Array(patchPixels);
    }
    return this.icLkGxBuf.subarray(0, patchPixels);
  }

  public getIcLkGy(patchPixels: number): Float32Array {
    if (this.icLkGyBuf.length < patchPixels) {
      this.icLkGyBuf = new Float32Array(patchPixels);
    }
    return this.icLkGyBuf.subarray(0, patchPixels);
  }

  public getMedianSort(count: number): Float32Array {
    if (this.medianSortBuf.length < count) {
      this.medianSortBuf = new Float32Array(count);
    }
    return this.medianSortBuf.subarray(0, count);
  }

  public getPrevRoiCopy(pixelCount: number): Float32Array {
    if (this.prevRoiCopyBuf.length < pixelCount) {
      this.prevRoiCopyBuf = new Float32Array(pixelCount);
    }
    return this.prevRoiCopyBuf.subarray(0, pixelCount);
  }

  public getBorderSamples(count: number): Float32Array {
    if (this.borderSampleBuf.length < count) {
      this.borderSampleBuf = new Float32Array(count);
    }
    return this.borderSampleBuf.subarray(0, count);
  }

  public getPyr2(pixelCount: number): Float32Array {
    if (this.pyr2Buf.length < pixelCount) {
      this.pyr2Buf = new Float32Array(pixelCount);
    }
    return this.pyr2Buf.subarray(0, pixelCount);
  }

  public getPyr4(pixelCount: number): Float32Array {
    if (this.pyr4Buf.length < pixelCount) {
      this.pyr4Buf = new Float32Array(pixelCount);
    }
    return this.pyr4Buf.subarray(0, pixelCount);
  }

  public getPyrSatSum(cellCount: number): Float64Array {
    if (this.pyrSatSumBuf.length < cellCount) {
      this.pyrSatSumBuf = new Float64Array(cellCount);
    }
    return this.pyrSatSumBuf.subarray(0, cellCount);
  }

  public getPyrSatSq(cellCount: number): Float64Array {
    if (this.pyrSatSqBuf.length < cellCount) {
      this.pyrSatSqBuf = new Float64Array(cellCount);
    }
    return this.pyrSatSqBuf.subarray(0, cellCount);
  }
}

export function createTrackerScratchBuffers(): TrackerScratchBuffers {
  return new TrackerScratchBuffers();
}
