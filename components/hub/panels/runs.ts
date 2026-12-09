/** The Runs panel's decisions, kept pure so they can be tested without a DOM.
 *
 *  The record used to arrive as one capped list: the caller's newest 500 rows,
 *  which on a busy account was about two days, filtered after the fact. It now
 *  arrives in pages — the agent filter runs in the query, and a cursor walks
 *  back through the whole record — and admins get a second list, the team's.
 *
 *  Three rules this module exists to hold:
 *
 *  1. **Only a null cursor is the end.** A page can come back with no rows and
 *     still carry a cursor, when the filters examined their ceiling before
 *     finding a match. That is "keep looking", never "there are no runs".
 *  2. **A failure is never an empty list.** A 403, an index still building and
 *     an unreadable store each get their own words, chosen by the reply's
 *     status and `code` — never by matching the sentence.
 *  3. **Who ran it is said plainly.** A teammate's email, or "Scheduled" for
 *     the scheduler's own rows — not `cron@scheduler`.
 */

import { apiCode, apiStatus, type RunRow } from "../../../lib/api";
import type { Viewer } from "../model";

/** Rows asked for per page. The first page with no agent picked is cut from the
 *  overview the facets already read, so it costs nothing extra; every other
 *  page costs `limit + 1` reads. */
export const RUNS_PAGE_SIZE = 100;

/** The identity the scheduler files its rows under. */
export const SCHEDULER_USER = "cron@scheduler";

export type RunsScope = "mine" | "team";

/** The admin's team view mirrors the backend's `require_admin`. A GEO-only
 *  account is refused by the scope wall whatever its role, so it is never
 *  offered a view that would 403. */
export function canSeeTeamRuns(viewer: Viewer): boolean {
  return !!viewer.is_admin && !viewer.is_geo_only;
}

/** The scope actually read. A non-admin can never end up on the team list,
 *  even from state left over after a role change. */
export function effectiveScope(asked: RunsScope, viewer: Viewer): RunsScope {
  return asked === "team" && canSeeTeamRuns(viewer) ? "team" : "mine";
}

/** Who filed a row, in the words the table shows. `scheduled` is optional on
 *  the wire (a backend from before the team view does not send it), so the
 *  scheduler's identity is the fallback. */
export function runWho(row: Pick<RunRow, "user"> & { scheduled?: boolean }): { label: string; scheduled: boolean } {
  const user = (row.user || "").trim();
  const scheduled = row.scheduled ?? user === SCHEDULER_USER;
  if (scheduled) return { label: "Scheduled", scheduled: true };
  return { label: user || "Not recorded", scheduled: false };
}

/* ------------------------------------------------------------ the list -- */

/** The rows on screen and where the next page starts. */
export interface RunsList {
  rows: RunRow[];
  /** `null` = the record ended (or the server does not page — see `paged`). */
  next: string | null;
  /** Pages read into this list, the first included. */
  pages: number;
  /** Rows the last page examined, and how many of them it kept — what lets an
   *  empty page say "none of the next N matched" instead of "nothing here". */
  lastScanned: number | null;
  lastKept: number;
  /** False when the server sent no `next_cursor` at all: a backend from before
   *  paging. It then has no "end of the record" to announce either. */
  paged: boolean;
}

interface PageLike {
  runs: RunRow[];
  next_cursor?: string | null;
  page_scanned?: number;
}

const byNewest = (a: RunRow, b: RunRow): number =>
  a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0;

/** Every row of both, once each, newest first. A row present in both takes the
 *  incoming copy, which is the fresher read (a run that was going is now
 *  done). Nothing already on screen is dropped: a row that slid from the first
 *  page into the second between two reads must not vanish, nor appear twice. */
export function mergeRuns(have: readonly RunRow[], incoming: readonly RunRow[]): RunRow[] {
  const byId = new Map<string, RunRow>();
  for (const r of have) byId.set(r.id, r);
  for (const r of incoming) byId.set(r.id, r);
  return [...byId.values()].sort(byNewest);
}

export function firstList(page: PageLike): RunsList {
  return {
    rows: [...page.runs],
    next: page.next_cursor ?? null,
    pages: 1,
    lastScanned: page.page_scanned ?? null,
    lastKept: page.runs.length,
    paged: page.next_cursor !== undefined,
  };
}

/** The next page, appended. The cursor moves to the one this page handed back. */
export function moreList(list: RunsList, page: PageLike): RunsList {
  return {
    rows: mergeRuns(list.rows, page.runs),
    next: page.next_cursor ?? null,
    pages: list.pages + 1,
    lastScanned: page.page_scanned ?? null,
    lastKept: page.runs.length,
    paged: true,
  };
}

/** The first page read again (a live poll, a revision bump) over a list the
 *  reader may already have walked back through. Older pages are kept and so is
 *  their cursor; only a list still on its first page takes the fresh cursor. */
export function refreshList(list: RunsList, page: PageLike): RunsList {
  if (list.pages <= 1) return firstList(page);
  return { ...list, rows: mergeRuns(list.rows, page.runs) };
}

/* ------------------------------------------------------------- failures -- */

export type RunsFailureKind = "forbidden" | "index" | "unreadable" | "bad_cursor" | "not_deployed" | "other";

export interface RunsFailure {
  kind: RunsFailureKind;
  title: string;
  message: string;
  /** "Try again" helps; for a bad cursor only starting the list over does. */
  action: "retry" | "restart" | null;
}

const INDEX_WORDS = "This view of the record is still being set up — a database index is not ready yet. "
  + "Nothing is lost; try again in a few minutes.";

/** What to say about a failed read, chosen by status and code. `message` is
 *  the sentence `lib/load` already settled on (the server's own `detail`, or a
 *  timeout's or a dropped connection's words). */
export function runsFailure(e: unknown, message: string, scope: RunsScope): RunsFailure {
  const status = apiStatus(e);
  const code = apiCode(e);
  if (status === 403) {
    return scope === "team"
      ? {
          kind: "forbidden",
          title: "The team view is for admins",
          message: "This account can read its own runs only. Your own record is under Your runs.",
          action: null,
        }
      : { kind: "forbidden", title: "This record is not open to this account", message, action: null };
  }
  if (code === "runs_index_missing") {
    return { kind: "index", title: "This view is still being set up", message: message || INDEX_WORDS, action: "retry" };
  }
  if (code === "runs_unreadable") {
    return { kind: "unreadable", title: "The record could not be read just now", message, action: "retry" };
  }
  if (code === "runs_bad_cursor") {
    return {
      kind: "bad_cursor",
      title: "That page is no longer valid",
      message: "The list changed underneath it. Start the list again from the newest run.",
      action: "restart",
    };
  }
  if (status === 404 && scope === "team") {
    return {
      kind: "not_deployed",
      title: "The team view is not on this server yet",
      message: "The server answering is from before the team view. It arrives with the next backend update; your own runs are unaffected.",
      action: "retry",
    };
  }
  return { kind: "other", title: "The record could not be read.", message, action: "retry" };
}

/* ---------------------------------------------------------------- words -- */

/** The empty state, which has three different true answers. */
export function emptyWords(list: RunsList, filtered: boolean, scope: RunsScope): { title: string; body: string; lookFurther: boolean } {
  if (list.next !== null) {
    return {
      title: "Nothing matched yet",
      body: list.lastScanned
        ? `None of the ${list.lastScanned.toLocaleString("en-US")} runs examined so far matched. Older runs have not been looked at yet.`
        : "None of the runs examined so far matched. Older runs have not been looked at yet.",
      lookFurther: true,
    };
  }
  if (filtered) {
    return { title: "Nothing matches those filters", body: "Clear a filter to see the rest of the work.", lookFurther: false };
  }
  return scope === "team"
    ? { title: "Nobody has run anything yet", body: "Runs from every teammate and the scheduler land here.", lookFurther: false }
    : {
        title: "Nothing has run yet",
        body: "Hand a specialist a brief and its run lands here — finished, failed or still going.",
        lookFurther: false,
      };
}

/** The line under the table: what Load more will do, or that there is nothing
 *  further back. Says nothing at all for a server that does not page. */
export function moreWords(list: RunsList): string {
  if (list.next === null) return list.paged && list.rows.length > 0 ? "That is the whole record." : "";
  if (list.pages > 1 && list.lastKept === 0 && list.lastScanned) {
    return `None of the last ${list.lastScanned.toLocaleString("en-US")} runs examined matched. Older runs are still to look through.`;
  }
  return "Older runs are still to load.";
}

/** The header line. `total` is the caller's own stored count, or null when it
 *  could not be counted (and is absent on the team view, which has no count). */
export function headlineWords(scope: RunsScope, loaded: number, total: number | null | undefined): string {
  const shown = `${loaded.toLocaleString("en-US")} shown`;
  if (scope === "team") return `team record · ${shown}`;
  return total === null || total === undefined ? shown : `${total.toLocaleString("en-US")} stored · ${shown}`;
}
