import type { LeadStatus } from "@/lib/types";
import { localDayStartAfter } from "@/lib/outreach/schedule";

/**
 * Follow-up cadence: days to wait AFTER the previous email in the thread
 * before sending follow-up N. Widening gaps (4 → 7 → 10 days, i.e. roughly
 * day 4, day 11, day 21) match the consensus of cold-outreach benchmarks:
 * most replies arrive within the first two follow-ups, each later touch
 * earns fewer replies and more spam complaints, and three follow-ups is
 * where the curve flattens.
 */
export const FOLLOWUP_GAP_DAYS: Record<number, number> = { 1: 4, 2: 7, 3: 10 };
export const MAX_FOLLOWUPS = 3;

/**
 * Lead statuses in which an automated follow-up is still appropriate. Any
 * other status (interested, back_burner, booked, not_interested, junk, ...) means a human
 * or a reply has moved the lead on, and the sequence must stop.
 */
export const FOLLOWUP_ELIGIBLE_STATUSES: LeadStatus[] = [
  "reached_out",
  "followup_1",
  "followup_2",
];

export function followupStatusForStep(step: number): LeadStatus {
  return `followup_${Math.min(Math.max(step, 1), 3)}` as LeadStatus;
}

/** 0 for reached_out/new, N for followup_N; terminal statuses return -1. */
export function stepOfStatus(status: LeadStatus): number {
  const m = /^followup_(\d)$/.exec(status);
  if (m) return Number(m[1]);
  return status === "reached_out" || status === "new" ? 0 : -1;
}

/**
 * The earliest moment follow-up `step` may go out: the start of the local day
 * (recipient's time zone) `gap` days after the previous email. The send
 * schedule then picks a slot on or after it: weekday business hours, or
 * Sat/Sun 9am-5pm (follow-ups may go out on weekends; holidays roll forward).
 */
export function followupEarliest(previousSentAt: Date, step: number, tz: string): number {
  const gap = FOLLOWUP_GAP_DAYS[step] ?? FOLLOWUP_GAP_DAYS[MAX_FOLLOWUPS];
  return localDayStartAfter(previousSentAt.getTime(), gap, tz);
}
