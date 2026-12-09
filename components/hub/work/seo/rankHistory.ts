/** The SEO rank history's arithmetic, kept pure so it is tested without a DOM.
 *
 *  The dashboard used to know only the rolling last 12 rank snapshots. The
 *  backend now keeps every day's rank check permanently and serves it from
 *  `GET /api/seo-geo/history/{brand}` in windows of at most 366 days. This
 *  module decides which windows make up "all of it", stitches them, and turns
 *  the days into what the chart and the keyword table draw.
 *
 *  Honesty rules, same as the rest of the console:
 *  - **A day with no check is a gap, never a zero.** The series is split
 *    wherever consecutive checks are more than a day apart, and only days that
 *    were checked carry a point.
 *  - **Shares, not counts.** The tracked keyword set follows the brand's seeds
 *    and keyword clusters, so it changes over time; a rising count could be
 *    more keywords, not better ranks. The line is the page-one share; the
 *    counts ride along for the readout.
 *  - **A day that tracked nothing has no share.** Brands measured through
 *    Search Console store days with `tracked: 0` — that is not 0% on page one.
 */

import { apiStatus, type SeoHistory, type SeoRankDay } from "../../../../lib/api";

/** The first day the permanent history could hold. The backend's store began
 *  in November 2026; nothing before 1 Nov 2026 was kept or is recoverable (see
 *  the SEO history contract), so asking for anything older only buys reads. */
export const SEO_HISTORY_BEGINS = "2026-11-01";

/** The backend's ceiling on one request's window, inclusive. */
export const SEO_HISTORY_MAX_DAYS = 366;

const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` → ms at UTC midnight, or NaN. */
export function dayMs(day: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return Number.NaN;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  // Reject a day that rolled over (2026-02-30 → 2 Mar).
  const back = new Date(t);
  return back.getUTCDate() === +m[3] && back.getUTCMonth() === +m[2] - 1 ? t : Number.NaN;
}

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Today as the server dates it (UTC), which is what `to` defaults to there. */
export function utcToday(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** The windows that together cover `begins..today`, newest first, each at most
 *  `maxDays` long. One window today; a second once the history passes a year.
 *  An unparseable or reversed range yields the single default window (no
 *  `from`/`to`), which the server answers with its own last 90 days. */
export function historyWindows(
  today: string,
  begins: string = SEO_HISTORY_BEGINS,
  maxDays: number = SEO_HISTORY_MAX_DAYS,
): { from?: string; to?: string }[] {
  const end = dayMs(today);
  const start = dayMs(begins);
  if (!Number.isFinite(end) || !Number.isFinite(start) || start > end || maxDays < 1) return [{}];
  const out: { from: string; to: string }[] = [];
  let to = end;
  while (to >= start) {
    const from = Math.max(start, to - (maxDays - 1) * DAY_MS);
    out.push({ from: isoDay(from), to: isoDay(to) });
    to = from - DAY_MS;
  }
  return out;
}

/** Several windows' answers as one history. Days are unique across windows;
 *  should two windows ever both carry a day, the later-listed copy is dropped. */
export function stitchHistory(pages: readonly SeoHistory[]): {
  rankDays: SeoRankDay[];
  store: string;
  from: string | null;
} {
  const byDay = new Map<string, SeoRankDay>();
  for (const p of pages) {
    for (const d of p.rank_days || []) if (!byDay.has(d.day)) byDay.set(d.day, d);
  }
  const rankDays = [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const froms = pages.map((p) => p.from).filter(Boolean).sort();
  return {
    rankDays,
    // "offline" anywhere means the permanent history was not what was read.
    store: pages.some((p) => p.history_store === "offline") ? "offline" : pages[0]?.history_store || "firestore",
    from: froms[0] ?? null,
  };
}

/** What the card says when the history route is not there at all.
 *
 *  A backend from before the history answers the path with FastAPI's own 404
 *  `"Not Found"`; the route itself answers an unknown brand with `"Unknown
 *  brand"`. The two are told apart by that detail because the route sends no
 *  code — the same reading `fetchBlob` documents for a document route not yet
 *  deployed. */
export const HISTORY_NOT_DEPLOYED =
  "The server answering is from before the rank history. It arrives with the next backend update.";

/** A failed history read, with a missing route turned into words a reader can
 *  act on. Anything else passes through unchanged — an abort stays an abort. */
export function historyReadError(e: unknown): unknown {
  if (apiStatus(e) === 404 && e instanceof Error && e.message.trim() === "Not Found") {
    return new Error(HISTORY_NOT_DEPLOYED);
  }
  return e;
}

/* ---------------------------------------------------------------- series -- */

export interface RankPoint {
  day: string;
  /** whole days since the first plotted day — the x position on a true time axis */
  x: number;
  tracked: number;
  top3: number;
  top10: number;
  unranked: number;
  /** page-one share, 0-100 */
  top10Share: number;
  /** top-three share, 0-100 */
  top3Share: number;
}

export interface RankSeries {
  points: RankPoint[];
  /** runs of consecutive checked days, as indexes into `points`; a missing day
   *  ends a run, so the line never crosses a day nobody checked */
  segments: number[][];
  /** days in the history that tracked no keyword at all */
  untrackedDays: number;
  /** calendar days from the first to the last plotted point, inclusive */
  spanDays: number;
}

export function rankSeries(rankDays: readonly SeoRankDay[]): RankSeries {
  const usable = rankDays.filter((d) => d.tracked > 0 && Number.isFinite(dayMs(d.day)));
  const untrackedDays = rankDays.filter((d) => !(d.tracked > 0)).length;
  if (!usable.length) return { points: [], segments: [], untrackedDays, spanDays: 0 };
  const origin = dayMs(usable[0].day);
  const points: RankPoint[] = usable.map((d) => ({
    day: d.day,
    x: Math.round((dayMs(d.day) - origin) / DAY_MS),
    tracked: d.tracked,
    top3: d.top3,
    top10: d.top10,
    unranked: d.unranked,
    top10Share: Math.round((d.top10 / d.tracked) * 100),
    top3Share: Math.round((d.top3 / d.tracked) * 100),
  }));
  const segments: number[][] = [];
  points.forEach((p, i) => {
    if (i > 0 && p.x - points[i - 1].x === 1) segments[segments.length - 1].push(i);
    else segments.push([i]);
  });
  return { points, segments, untrackedDays, spanDays: points[points.length - 1].x + 1 };
}

/* -------------------------------------------------------------- keywords -- */

export interface KeywordRow {
  keyword: string;
  /** null = not in the top 10 on that day */
  first: number | null;
  firstDay: string;
  latest: number | null;
  latestDay: string;
  /** the best place it has held; null when it has never reached the top 10 */
  best: number | null;
  daysTracked: number;
  /** tracked on the newest checked day */
  current: boolean;
  /** places gained since its first check (positive = better); null when
   *  either end was outside the top 10 */
  gained: number | null;
}

/** Every keyword the history has tracked. A keyword absent from a day's
 *  `positions` was not tracked that day — it does not count as unranked. */
export function keywordRows(rankDays: readonly SeoRankDay[]): KeywordRow[] {
  const tracked = rankDays.filter((d) => d.tracked > 0);
  if (!tracked.length) return [];
  const newest = tracked[tracked.length - 1].day;
  const rows = new Map<string, KeywordRow>();
  for (const d of tracked) {
    for (const [keyword, raw] of Object.entries(d.positions || {})) {
      const pos = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
      const row = rows.get(keyword);
      if (!row) {
        rows.set(keyword, {
          keyword, first: pos, firstDay: d.day, latest: pos, latestDay: d.day, best: pos,
          daysTracked: 1, current: d.day === newest, gained: null,
        });
        continue;
      }
      row.latest = pos;
      row.latestDay = d.day;
      row.daysTracked += 1;
      row.current = d.day === newest;
      if (pos !== null && (row.best === null || pos < row.best)) row.best = pos;
    }
  }
  for (const r of rows.values()) {
    r.gained = r.first !== null && r.latest !== null && r.daysTracked > 1 ? r.first - r.latest : null;
  }
  const rank = (p: number | null) => (p === null ? 99 : p);
  return [...rows.values()].sort((a, b) =>
    Number(b.current) - Number(a.current)
    || rank(a.latest) - rank(b.latest)
    || a.keyword.localeCompare(b.keyword));
}

/** A place as the SEO console writes it: "#4", or "not in top 10". */
export function placeWords(p: number | null): string {
  return p === null ? "not in top 10" : `#${p}`;
}

/** "18 Nov" from `YYYY-MM-DD`, with the year when it is not `now`'s. */
export function dayWords(day: string, now = new Date()): string {
  const t = dayMs(day);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const label = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  return d.getUTCFullYear() !== now.getUTCFullYear() ? `${label} ${d.getUTCFullYear()}` : label;
}

/** The card's one sentence: where the brand stands now, and where it started. */
export function rankHeadline(series: RankSeries, now = new Date()): string {
  const pts = series.points;
  if (!pts.length) return "";
  const last = pts[pts.length - 1];
  const head = `${last.top10} of ${last.tracked} tracked keyword${last.tracked === 1 ? " is" : "s are"} on page 1`
    + (last.top3 > 0 ? ` (${last.top3} in the top 3)` : "");
  if (pts.length === 1) return `${head}, from the one rank check on record (${dayWords(last.day, now)}).`;
  const first = pts[0];
  const move = last.top10Share > first.top10Share ? "up from" : last.top10Share < first.top10Share ? "down from" : "level with";
  return `${head} — ${move} ${first.top10} of ${first.tracked} on ${dayWords(first.day, now)}.`;
}
