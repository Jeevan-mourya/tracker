/**
 * @module performanceWatchdog
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard Offline Main-Thread Responsiveness & Long-Task Watchdog (Zero Network Telemetry)
 * @determinism 100% Local-Only Diagnostics (No External Transmission)
 * @units Frames Per Second (fps) | Milliseconds (ms) | Megabytes (MB)
 */

export interface PerformanceWatchdogSnapshot {
  running: boolean;
  renderFps: number;
  longTaskCount: number;
  maxStallMs: number;
  lastStallMs: number | null;
  activeWorkers: number;
  workerStatus: 'idle' | 'active' | 'fallback';
  jsHeapUsedMb: number | null;
  jsHeapLimitMb: number | null;
  uptimeSec: number;
}

interface PerformanceMemoryLike {
  usedJSHeapSize: number;
  totalJSHeapSize: number;
  jsHeapSizeLimit: number;
}

class MainThreadPerformanceWatchdog {
  private running = false;
  private rafId: number | null = null;
  private longTaskObserver: PerformanceObserver | null = null;
  private startedAtMs = 0;
  private lastRafMs = 0;
  private frameTimesMs: number[] = [];
  private longTaskCount = 0;
  private maxStallMs = 0;
  private lastStallMs: number | null = null;
  private activeWorkers = 0;
  private workerStatus: 'idle' | 'active' | 'fallback' = 'idle';
  private listeners = new Set<(snap: PerformanceWatchdogSnapshot) => void>();
  private notifyTimer: ReturnType<typeof setInterval> | null = null;

  public start(): void {
    if (this.running || typeof window === 'undefined' || typeof performance === 'undefined') {
      return;
    }
    this.running = true;
    this.startedAtMs = performance.now();
    this.lastRafMs = this.startedAtMs;

    // 1. Observe W3C Long Tasks (>50ms) when supported by Chromium/Electron
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        const supported: unknown = Reflect.get(PerformanceObserver, 'supportedEntryTypes');
        if (Array.isArray(supported) && supported.includes('longtask')) {
          this.longTaskObserver = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              if (entry.duration > 50) {
                this.recordStall(entry.duration);
              }
            }
          });
          this.longTaskObserver.observe({ entryTypes: ['longtask'] });
        }
      } catch (err) {
        console.warn(
          '[WATCHDOG] PerformanceObserver(longtask) unavailable; using rAF frame-gap fallback:',
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    // 2. Lightweight rAF cadence monitor (samples FPS & catches >50ms frame gaps when tab is visible)
    const tick = (now: number) => {
      if (!this.running) return;
      const dt = now - this.lastRafMs;
      this.lastRafMs = now;

      if (dt > 0 && dt < 2000) {
        this.frameTimesMs.push(dt);
        if (this.frameTimesMs.length > 60) {
          this.frameTimesMs.shift();
        }
        // Only count stalls while document is foreground/visible so background tab throttling isn't misreported
        const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible';
        if (isVisible && dt > 50 && !this.longTaskObserver) {
          this.recordStall(dt);
        } else if (isVisible && dt > 85) {
          // Record severe frame drops (>85ms) even if PerformanceObserver missed synchronous compositor hitch
          this.maxStallMs = Math.max(this.maxStallMs, dt);
        }
      }
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);

    this.notifyTimer = setInterval(() => {
      if (this.listeners.size > 0) {
        const snap = this.getSnapshot();
        for (const fn of this.listeners) {
          fn(snap);
        }
      }
    }, 500);
  }

  public stop(): void {
    this.running = false;
    if (this.rafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.longTaskObserver) {
      try {
        this.longTaskObserver.disconnect();
      } catch (err) {
        console.warn('[WATCHDOG] Observer disconnect notice:', err instanceof Error ? err.message : String(err));
      }
      this.longTaskObserver = null;
    }
    if (this.notifyTimer !== null) {
      clearInterval(this.notifyTimer);
      this.notifyTimer = null;
    }
  }

  public recordStall(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 50) return;
    this.longTaskCount += 1;
    this.lastStallMs = Number(durationMs.toFixed(1));
    if (durationMs > this.maxStallMs) {
      this.maxStallMs = Number(durationMs.toFixed(1));
    }
  }

  public setWorkerStatus(activeWorkers: number, status: 'idle' | 'active' | 'fallback'): void {
    this.activeWorkers = Math.max(0, Math.floor(activeWorkers));
    this.workerStatus = status;
  }

  public resetCounters(): void {
    this.longTaskCount = 0;
    this.maxStallMs = 0;
    this.lastStallMs = null;
    this.frameTimesMs = [];
    if (this.listeners.size > 0) {
      const snap = this.getSnapshot();
      for (const fn of this.listeners) {
        fn(snap);
      }
    }
  }

  public subscribe(listener: (snap: PerformanceWatchdogSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getSnapshot(): PerformanceWatchdogSnapshot {
    let renderFps = 0;
    if (this.frameTimesMs.length > 0) {
      const avgDt =
        this.frameTimesMs.reduce((acc, v) => acc + v, 0) / this.frameTimesMs.length;
      if (avgDt > 0.5) {
        renderFps = Math.min(240, Math.round(1000 / avgDt));
      }
    }

    let jsHeapUsedMb: number | null = null;
    let jsHeapLimitMb: number | null = null;
    if (typeof performance !== 'undefined') {
      const rawMem: unknown = Reflect.get(performance, 'memory');
      if (rawMem && typeof rawMem === 'object') {
        const mem = rawMem as Partial<PerformanceMemoryLike>;
        if (
          typeof mem.usedJSHeapSize === 'number' &&
          Number.isFinite(mem.usedJSHeapSize) &&
          typeof mem.jsHeapSizeLimit === 'number' &&
          Number.isFinite(mem.jsHeapSizeLimit)
        ) {
          jsHeapUsedMb = Number((mem.usedJSHeapSize / (1024 * 1024)).toFixed(1));
          jsHeapLimitMb = Number((mem.jsHeapSizeLimit / (1024 * 1024)).toFixed(1));
        }
      }
    }

    const uptimeSec =
      this.startedAtMs > 0 && typeof performance !== 'undefined'
        ? Math.max(0, Math.round((performance.now() - this.startedAtMs) / 1000))
        : 0;

    return {
      running: this.running,
      renderFps,
      longTaskCount: this.longTaskCount,
      maxStallMs: this.maxStallMs,
      lastStallMs: this.lastStallMs,
      activeWorkers: this.activeWorkers,
      workerStatus: this.workerStatus,
      jsHeapUsedMb,
      jsHeapLimitMb,
      uptimeSec,
    };
  }
}

export const performanceWatchdog = new MainThreadPerformanceWatchdog();
