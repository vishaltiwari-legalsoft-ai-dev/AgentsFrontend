/** The window every GEO figure is read over, and the words for it.
 *
 *  The workspace used to ask for the last 30 days, so a brand last checked on
 *  4 Nov opened in December on an empty screen with a month of answers on
 *  disk. It now opens on the brand's whole history, with 90 and 30 days as
 *  narrower choices — and every sentence about the window is written from what
 *  the server says it MEASURED (`coverage`, `days`), never from the span that
 *  was asked for. Those can differ: an older backend clamps 90 to 30, and a
 *  brand's "all" begins on its first check, not on a round number.
 *
 *  Pure, so it is tested in `span.test.ts` without a DOM.
 */

import { apiStatus, type GeoCoverage, type GeoDays } from "../../../../lib/api";

export type GeoSpan = "all" | 90 | 30;

/** What the workspace opens on: everything stored. */
export const GEO_DEFAULT_SPAN: GeoSpan = "all";

export const GEO_SPANS: readonly { id: GeoSpan; label: string }[] = [
  { id: "all", label: "All time" },
  { id: 90, label: "90 days" },
  { id: 30, label: "30 days" },
];

/** The widest span a backend from before whole-history windows accepts. It
 *  took a number of days, clamped to 1..30, and answered `days=all` (and a
 *  rescan of more than 30 days) with a 422. */
export const LEGACY_SPAN = 30;

/** Ask for a span, and if the server refuses it as malformed, ask again for
 *  the widest window an older backend serves.
 *
 *  Vercel puts this frontend live minutes before Cloud Run has the matching
 *  backend; in that window `days=all` is a 422. Retrying on 30 shows real
 *  figures, and the copy says "the last 30 days" because it reads what the
 *  server measured — the fallback never pretends to be the whole history. */
export async function askSpan<T>(span: GeoDays, ask: (days: GeoDays) => Promise<T>): Promise<T> {
  try {
    return await ask(span);
  } catch (e: unknown) {
    if (span !== LEGACY_SPAN && apiStatus(e) === 422) return ask(LEGACY_SPAN);
    throw e;
  }
}

/** Weekly bars to ask the history for: every week of the span, within the
 *  backend's ceiling of 52. */
export function weeksFor(span: GeoSpan): number {
  return span === "all" ? 52 : Math.min(52, Math.ceil(span / 7) + 1);
}

/* ---------------------------------------------------------------- dates -- */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "4 Nov", with the year added when it is not this year. Takes a calendar
 *  day (`2026-11-04`, `20261104`) as written, or a timestamp in the reader's
 *  own zone. "" for anything unparseable — never "Invalid Date". */
export function shortDate(value: string | null | undefined, now = new Date()): string {
  const raw = (value ?? "").trim();
  if (!raw) return "";
  let y: number, m: number, d: number;
  const day = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(raw);
  if (day) {
    y = +day[1]; m = +day[2]; d = +day[3];
    if (m < 1 || m > 12 || d < 1 || d > 31) return "";
  } else {
    const t = new Date(raw);
    if (Number.isNaN(t.getTime())) return "";
    y = t.getFullYear(); m = t.getMonth() + 1; d = t.getDate();
  }
  return `${d} ${MONTHS[m - 1]}${y !== now.getFullYear() ? ` ${y}` : ""}`;
}

/* ---------------------------------------------------------------- words -- */

/** What the figures on screen were measured over. `coverage` is optional on
 *  the wire; without it, `days` (always sent, always the measured span) is
 *  what the copy falls back to. */
export interface WindowFacts {
  days: number;
  coverage?: GeoCoverage | null;
}

const isAll = (w: WindowFacts): boolean => w.coverage?.span === "all";

const daysOf = (w: WindowFacts): number => (w.coverage ? w.coverage.days : w.days);

/** The window as the end of a sentence: "since 11 Aug", "in the last 30 days".
 *  A whole history that has never been checked has no first day: "so far". */
export function windowPhrase(w: WindowFacts, now = new Date()): string {
  if (isAll(w)) {
    const from = shortDate(w.coverage?.from, now);
    return from ? `since ${from}` : "so far";
  }
  const days = daysOf(w);
  return days === 1 ? "in the last day" : `in the last ${days.toLocaleString("en-US")} days`;
}

/** The window as a headline fragment: "history since 11 Aug", "last 30 days". */
export function windowHeadline(w: WindowFacts, now = new Date()): string {
  if (isAll(w)) {
    const from = shortDate(w.coverage?.from, now);
    return from ? `history since ${from}` : "no checks yet";
  }
  const days = daysOf(w);
  return days === 1 ? "last day" : `last ${days.toLocaleString("en-US")} days`;
}

/** What the loading line says is being read, from the span that was asked
 *  for — it is the one sentence written before the server has answered. */
export function spanReading(span: GeoSpan): string {
  return span === "all" ? "the whole history" : `the last ${span} days`;
}

/** "Last checked 4 Nov" from `last_checked_at`.
 *
 *  Three different answers, kept apart: a date; `null`, which the server sends
 *  for a brand never checked (or whose config it could not read) — "No check
 *  on record" is true of both; and absent, from a backend that predates the
 *  field, which gets nothing at all rather than a guess. */
export function lastCheckedWords(at: string | null | undefined, now = new Date()): string | null {
  if (at === undefined) return null;
  const d = shortDate(at, now);
  return d ? `Last checked ${d}` : "No check on record";
}

/** The Overview's statement when the window holds no measured answer.
 *
 *  A brand with old data must never look empty. When the server knows a check
 *  happened before a shorter window began, the words say when and `offerAll`
 *  lets the screen offer the whole history in one press. */
export function emptyWindowWords(
  w: WindowFacts & { lastCheckedAt?: string | null },
  now = new Date(),
): { statement: string; hint: string | null; offerAll: boolean } {
  const checked = shortDate(w.lastCheckedAt, now);
  if (isAll(w)) {
    return checked
      ? {
          statement: "No stored answer could be measured yet.",
          hint: `Last checked ${checked}, but nothing that check stored carried a usable answer.`,
          offerAll: false,
        }
      : { statement: "Nothing has been measured yet.", hint: null, offerAll: false };
  }
  const days = daysOf(w);
  const statement = `Nothing was measured in the last ${days.toLocaleString("en-US")} day${days === 1 ? "" : "s"}.`;
  if (!checked || !w.lastCheckedAt) return { statement, hint: null, offerAll: true };
  // Before or inside this window? The window's first day is `coverage.from`
  // when the server sent it, else `days` back from today.
  const start = w.coverage?.from
    ? new Date(`${w.coverage.from}T00:00:00Z`).getTime()
    : now.getTime() - days * 86_400_000;
  const at = new Date(w.lastCheckedAt).getTime();
  if (Number.isFinite(at) && Number.isFinite(start) && at < start) {
    return { statement, hint: `Last checked ${checked}, before this window began. All time shows what it found.`, offerAll: true };
  }
  return { statement, hint: `Last checked ${checked}, but none of its answers could be measured.`, offerAll: false };
}
