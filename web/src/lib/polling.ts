import { useEffect } from "react";
import type { PostDTO } from "../../../src/shared/api";

const LIVE_MS = 5000;
/** setTimeout fires immediately for delays over 2^31-1 ms (~24.8 days). */
const MAX_DELAY = 2 ** 31 - 1;

const isLive = (p: PostDTO) => p.status === "publishing" || p.deliveries.some((d) => d.status === "running");

/**
 * Keeps post views current without a reload: polls every 5 s while something is
 * publishing, and wakes up when the next scheduled post falls due (it then turns
 * into "publishing" and the 5 s polling takes over).
 */
export function usePostRefresh(posts: PostDTO[] | null, refresh: () => void) {
  const live = posts?.some(isLive) ?? false;
  const nextDue = posts?.reduce((min, p) => (p.status === "scheduled" && p.scheduledAt != null ? Math.min(min, p.scheduledAt) : min), Infinity) ?? Infinity;

  useEffect(() => {
    if (!live) return;
    const id = setInterval(refresh, LIVE_MS);
    return () => clearInterval(id);
  }, [live, refresh]);

  useEffect(() => {
    if (live || !Number.isFinite(nextDue)) return;
    // A little after the due time, so the alarm has had a chance to run; past-due posts re-check every 5 s.
    const id = setTimeout(refresh, Math.min(Math.max(nextDue - Date.now(), 0) + LIVE_MS, MAX_DELAY));
    return () => clearTimeout(id);
    // `posts` is new after every refresh, so a post that is late starts the next check.
  }, [live, nextDue, refresh, posts]);
}
