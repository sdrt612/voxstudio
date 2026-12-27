"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type AutoSaveStatus = "idle" | "dirty" | "saving" | "saved" | "error";

export interface AutoSaveSnapshot {
  status: AutoSaveStatus;
  errorMessage: string | null;
}

export interface AutoSaveControllerOptions<T> {
  delayMs?: number;
  getFingerprint: (value: T) => string;
  onSave: (value: T, resourceKey: string) => Promise<void>;
  onStateChange?: (snap: AutoSaveSnapshot) => void;
}

/**
 * Pure, framework-agnostic auto-save state machine.
 * Guards against:
 * 1. Saving immediately on initial load / hydration.
 * 2. Cross-resource overwrites when switching episodes while a debounce timer is pending.
 * 3. Overlapping saves losing newer edits made while a request is in flight.
 */
export class AutoSaveController<T> {
  private delayMs: number;
  private getFingerprint: (value: T) => string;
  private onSave: (value: T, resourceKey: string) => Promise<void>;
  private onStateChange?: (snap: AutoSaveSnapshot) => void;

  private resourceKey = "";
  private hydratedVersion = -1;
  private lastSavedFp: string | null = null;
  private latestValue: T | null = null;
  private latestFp: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private savingPromise: Promise<boolean> | null = null;
  private enabled = false;
  private disposed = false;

  public status: AutoSaveStatus = "idle";
  public errorMessage: string | null = null;

  constructor(options: AutoSaveControllerOptions<T>) {
    this.delayMs = options.delayMs ?? 800;
    this.getFingerprint = options.getFingerprint;
    this.onSave = options.onSave;
    this.onStateChange = options.onStateChange;
  }

  public setCallbacks(
    getFingerprint: (value: T) => string,
    onSave: (value: T, resourceKey: string) => Promise<void>,
  ): void {
    this.getFingerprint = getFingerprint;
    this.onSave = onSave;
  }

  private emit(status: AutoSaveStatus, errorMessage: string | null = null): void {
    this.status = status;
    this.errorMessage = errorMessage;
    this.onStateChange?.({ status, errorMessage });
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Inform the controller of the current enabled flag, resource identifier,
   * hydration version, and latest value snapshot.
   */
  public sync(
    enabled: boolean,
    resourceKey: string,
    hydratedVersion: number,
    value: T | null,
  ): void {
    this.enabled = enabled;

    // Resource switch or explicit server hydration resets the baseline without saving.
    if (resourceKey !== this.resourceKey || hydratedVersion !== this.hydratedVersion) {
      this.clearTimer();
      this.resourceKey = resourceKey;
      this.hydratedVersion = hydratedVersion;
      this.latestValue = value;
      const fp = value !== null ? this.getFingerprint(value) : null;
      this.latestFp = fp;
      this.lastSavedFp = fp;
      this.emit("idle", null);
      return;
    }

    this.latestValue = value;
    if (!enabled || !resourceKey || value === null) {
      this.clearTimer();
      return;
    }

    const fp = this.getFingerprint(value);
    this.latestFp = fp;
    if (this.lastSavedFp === null) {
      this.lastSavedFp = fp;
      return;
    }
    if (fp === this.lastSavedFp) {
      if (this.status === "dirty") {
        this.clearTimer();
        this.emit("idle", null);
      }
      return;
    }

    this.emit("dirty", null);
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flushNow();
    }, this.delayMs);
  }

  /** Mark a specific fingerprint as already persisted (e.g., after server action). */
  public markSaved(fp?: string): void {
    this.clearTimer();
    if (fp !== undefined) {
      this.lastSavedFp = fp;
    } else if (this.latestFp !== null) {
      this.lastSavedFp = this.latestFp;
    }
    this.emit("saved", null);
  }

  public async flushNow(): Promise<boolean> {
    this.clearTimer();
    if (!this.enabled || !this.resourceKey || this.latestValue === null || this.disposed) {
      return true;
    }
    const targetFp = this.latestFp ?? this.getFingerprint(this.latestValue);
    if (targetFp === this.lastSavedFp) {
      return true;
    }
    if (this.savingPromise) {
      const prevOk = await this.savingPromise;
      if (!prevOk) return false;
      // Retry if newer edits arrived while previous request was in flight
      if (this.latestFp && this.latestFp !== this.lastSavedFp) {
        return this.flushNow();
      }
      return true;
    }

    const capturedKey = this.resourceKey;
    const capturedVersion = this.hydratedVersion;
    const capturedValue = this.latestValue;
    const capturedFp = targetFp;

    this.emit("saving", null);
    const run = (async (): Promise<boolean> => {
      try {
        await this.onSave(capturedValue, capturedKey);
        if (this.disposed) return true;
        // Only update baseline if still on the same resource & hydration version.
        if (this.resourceKey === capturedKey && this.hydratedVersion === capturedVersion) {
          this.lastSavedFp = capturedFp;
          if (this.latestFp !== capturedFp) {
            this.emit("dirty", null);
            this.clearTimer();
            this.timer = setTimeout(() => {
              this.timer = null;
              void this.flushNow();
            }, this.delayMs);
          } else {
            this.emit("saved", null);
          }
        }
        return true;
      } catch (err) {
        if (!this.disposed && this.resourceKey === capturedKey) {
          this.emit("error", err instanceof Error ? err.message : "自动保存失败");
        }
        return false;
      } finally {
        this.savingPromise = null;
      }
    })();

    this.savingPromise = run;
    return run;
  }

  public dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }
}

export function formatAutoSaveLabel(status: AutoSaveStatus): string {
  switch (status) {
    case "dirty":
      return "待保存…";
    case "saving":
      return "保存中…";
    case "saved":
      return "已自动保存";
    case "error":
      return "保存失败 · 点击重试";
    default:
      return "";
  }
}

export function useAutoSave<T>({
  enabled,
  resourceKey,
  hydratedVersion,
  data,
  getFingerprint,
  delayMs = 800,
  onSave,
}: {
  enabled: boolean;
  resourceKey: string;
  hydratedVersion: number;
  data: T | null;
  getFingerprint: (value: T) => string;
  delayMs?: number;
  onSave: (value: T, resourceKey: string) => Promise<void>;
}) {
  const [snap, setSnap] = useState<AutoSaveSnapshot>({ status: "idle", errorMessage: null });
  const controllerRef = useRef<AutoSaveController<T> | null>(null);

  if (!controllerRef.current) {
    controllerRef.current = new AutoSaveController<T>({
      delayMs,
      getFingerprint,
      onSave,
      onStateChange: (next) => setSnap(next),
    });
  }

  useEffect(() => {
    controllerRef.current?.setCallbacks(getFingerprint, onSave);
  }, [getFingerprint, onSave]);

  useEffect(() => {
    controllerRef.current?.sync(enabled, resourceKey, hydratedVersion, data);
  }, [enabled, resourceKey, hydratedVersion, data]);

  useEffect(() => {
    const ctrl = controllerRef.current;
    return () => {
      ctrl?.dispose();
    };
  }, []);

  useEffect(() => {
    if (snap.status !== "dirty" && snap.status !== "saving") return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [snap.status]);

  const flushNow = useCallback(async () => {
    return (await controllerRef.current?.flushNow()) ?? true;
  }, []);

  const markSaved = useCallback((fp?: string) => {
    controllerRef.current?.markSaved(fp);
  }, []);

  return {
    status: snap.status,
    statusLabel: formatAutoSaveLabel(snap.status),
    errorMessage: snap.errorMessage,
    flushNow,
    markSaved,
  };
}
