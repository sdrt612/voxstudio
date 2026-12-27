"use client";

import { useCallback, useEffect, useState } from "react";

import { api, type EpisodeLockInfo } from "@/lib/api";

export interface EpisodeLockState {
  isOwner: boolean;
  isReadOnlyByLock: boolean;
  lockedByName: string | null;
  lock: EpisodeLockInfo | null;
  takeoverLock: () => Promise<boolean>;
}

/**
 * Acquires and renews a 30s soft edit lock lease for the active episode (heartbeat every 12s).
 * Releases the lock cleanly when unmounting or switching episodes.
 */
export function useEpisodeLock(episodeId: string | null | undefined): EpisodeLockState {
  const [isOwner, setIsOwner] = useState(true);
  const [lock, setLock] = useState<EpisodeLockInfo | null>(null);

  useEffect(() => {
    if (!episodeId) {
      setIsOwner(true);
      setLock(null);
      return;
    }
    let active = true;

    const acquire = async () => {
      try {
        const res = await api.acquireEpisodeLock(episodeId);
        if (!active) return;
        setIsOwner(res.is_owner);
        setLock(res.lock);
      } catch {
        // Offline / single-user fallback: never block local editing
        if (!active) return;
        setIsOwner(true);
      }
    };

    void acquire();
    const timer = window.setInterval(() => {
      void acquire();
    }, 12000);

    return () => {
      active = false;
      window.clearInterval(timer);
      void api.releaseEpisodeLock(episodeId).catch(() => undefined);
    };
  }, [episodeId]);

  const takeoverLock = useCallback(async (): Promise<boolean> => {
    if (!episodeId) return false;
    try {
      const res = await api.takeoverEpisodeLock(episodeId);
      setIsOwner(true);
      setLock(res.lock);
      return true;
    } catch {
      return false;
    }
  }, [episodeId]);

  const isReadOnlyByLock = Boolean(lock && !isOwner);
  return {
    isOwner,
    isReadOnlyByLock,
    lockedByName: isReadOnlyByLock ? lock?.display_name ?? lock?.username ?? "其他成员" : null,
    lock,
    takeoverLock,
  };
}
