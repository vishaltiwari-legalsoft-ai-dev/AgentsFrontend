"use client";

/** Runs — the record, in the shape you compare work in.
 *
 *  One line a run, every fact in its own column, sorted on any of them, with the
 *  artifact opening as a detail row underneath.
 *
 *  The prototype's table had a **Cost** column and totalled it in the footer.
 *  There is no such column here, and its absence is the point: `runs` rows carry
 *  who, what, which agent and when, and nothing about tokens or dollars, because
 *  the activity trail was never asked to record them. A cost column filled from
 *  an account-level 30-day figure divided by a run count would look exactly like
 *  a measurement and be a guess. The footer totals what the record can stand
 *  behind — how many runs, and how long they took where anybody timed them.
 *
 *  The record arrives a page at a time. The specialist filter runs in the
 *  backend's query, so picking one reads that specialist's whole record rather
 *  than the newest two days of everything filtered after the fact, and Load more
 *  walks back through it. Admins get a second list — the team's, scheduled runs
 *  included — and every decision about paging, failures and who-ran-it lives in
 *  `runs.ts`, where it is tested.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  listRuns, listRunsMore, listTeamRuns,
  type RunRow, type RunState, type RunsPage, type RunsQuery,
} from "@/lib/api";
import { useLoadSession } from "@/lib/load";
import { useHeadline, useHub } from "../context";
import { LIVE_AGENTS, WORKSPACE_SLUG, canOpenAgent, n } from "../model";
import { Ic } from "../Sprite";
import { Facet, PageHead, RuleHead, STATE_LABEL, Wait } from "../ui";
import { RunRowCard } from "../RunLedger";
import { clock, dayLabel, took } from "../format";
import {
  RUNS_PAGE_SIZE, canSeeTeamRuns, effectiveScope, emptyWords, firstList, headlineWords, moreList,
  moreWords, refreshList, runWho, runsFailure,
  type RunsFailure, type RunsList, type RunsScope,
} from "./runs";

type SortKey = "state" | "title" | "agent" | "who" | "brand" | "action" | "when" | "took";

interface Col {
  key: SortKey;
  label: string;
  /** the field-type mark in the header, the way a base names its columns */
  icon: string;
  num?: boolean;
  wide?: boolean;
  value: (r: RunRow) => string | number | null;
}

// Problems first when you sort by state: a failed run is the one you came
// looking for.
const STATE_RANK: Record<RunState, number> = { failed: 0, running: 1, queued: 2, done: 3 };

const COLS: Col[] = [
  { key: "state", label: "State", icon: "check", value: (r) => STATE_RANK[r.state] },
  { key: "title", label: "Run", icon: "text", wide: true, value: (r) => r.title.toLowerCase() },
  { key: "agent", label: "Specialist", icon: "user", value: (r) => r.agent_name.toLowerCase() },
  { key: "brand", label: "Brand", icon: "vendors", value: (r) => (r.brand || "").toLowerCase() },
  { key: "action", label: "What was filed", icon: "layers", value: (r) => r.action.toLowerCase() },
  { key: "when", label: "Started", icon: "plan", num: true, value: (r) => r.created_at },
  // A run nobody timed has no place in a duration ranking, so it sinks.
  { key: "took", label: "Took", icon: "clock", num: true, value: (r) => r.took_seconds },
];

/** The team view's extra column, after the specialist: who filed the row. */
const WHO_COL: Col = { key: "who", label: "Ran by", icon: "user", value: (r) => runWho(r).label.toLowerCase() };

const STATES: RunState[] = ["done", "running", "failed", "queued"];

/** Poll while anything is moving — the same cadence `useRuns` keeps. */
const LIVE_POLL_MS = 20_000;

/** How long the search box waits for typing to stop before it asks. Every
 *  question to a filtered list examines up to 500 rows. */
const SEARCH_SETTLE_MS = 300;

export function RunsView() {
  const { user, revision, openWork, toast } = useHub();
  const [askedScope, setAskedScope] = useState<RunsScope>("mine");
  const scope = effectiveScope(askedScope, user);
  const teamAllowed = canSeeTeamRuns(user);
  const [agent, setAgent] = useState("all");
  const [state, setState] = useState<string>("all");
  const [brand, setBrand] = useState("all");
  const [q, setQ] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "when", dir: -1 });

  const settledQ = useSettled(q.trim(), SEARCH_SETTLE_MS);
  // The team list has no brand facets to pick from, so a brand chosen on the
  // caller's own list does not follow it across.
  const brandAsked = scope === "team" ? "all" : brand;
  const rec = useRunsRecord(scope, { agent, state, brand: brandAsked, q: settledQ }, revision);
  const list = rec.list;
  // The facets, total and week block describe the caller's whole overview
  // window, not the filtered list, so they stay true across a filter change.
  const overview = scope === "mine" ? rec.overview : null;

  useHeadline(list ? headlineWords(scope, list.rows.length, overview?.total) : "reading the record");

  const cols = useMemo(
    () => (scope === "team" ? [...COLS.slice(0, 3), WHO_COL, ...COLS.slice(3)] : COLS),
    [scope],
  );

  const sorted = useMemo(() => {
    if (!list) return [];
    const col = cols.find((c) => c.key === sort.key) || cols.find((c) => c.key === "when")!;
    return [...list.rows].sort((a, b) => {
      const x = col.value(a);
      const y = col.value(b);
      if (x === null || x === undefined) return 1;
      if (y === null || y === undefined) return -1;
      if (x === y) return a.created_at < b.created_at ? 1 : -1;
      return (x > y ? 1 : -1) * sort.dir;
    });
  }, [list, sort, cols]);

  const filtered = agent !== "all" || state !== "all" || brandAsked !== "all" || q.trim() !== "";

  const clear = () => {
    setAgent("all"); setState("all"); setBrand("all"); setQ("");
  };

  const switchScope = (next: RunsScope) => {
    if (next === askedScope) return;
    setAskedScope(next);
    setOpenId(null);
    // Sorting by who ran it only exists on the team list; leaving it falls
    // back to newest first.
    if (sort.key === "who") setSort({ key: "when", dir: -1 });
  };

  const openAgent = (agentId: string) => {
    const slug = WORKSPACE_SLUG[agentId];
    if (!slug) {
      toast("That specialist has no workspace yet.", "warn");
      return;
    }
    openWork(slug);
  };

  // The record spans every specialist and this reader may not be able to open
  // all of them, so the row's way out is offered per specialist, not per page.
  const mayOpen = (agentId: string) => canOpenAgent(agentId, user);

  /** Admins only: whose record this is. Hidden entirely for anyone else, so a
   *  non-admin is never offered a list the server would refuse. */
  const scopeChoice = teamAllowed ? (
    <div className="facets" role="group" aria-label="Whose runs">
      <Facet on={scope === "mine"} label="Your runs" onClick={() => switchScope("mine")} />
      <Facet on={scope === "team"} label="Team" onClick={() => switchScope("team")} />
    </div>
  ) : null;

  const failed = overview ? overview.facets.states.failed || 0 : null;
  const totalKnown = overview ? overview.total : null;
  // The facet counts and the failure count are taken over the overview — the
  // newest `scan_limit` rows. When that window is the whole record they are
  // totals; when it is not, the list below can walk far past it, so a count
  // beside a chip would read as a total it is not. Then the chips carry none
  // and the failure count says what it was counted over.
  const countsAreTotals = overview?.window_complete === true;
  const newest = overview ? n(overview.scanned) : "";

  const head = scope === "team" ? (
    <PageHead
      statement={<>Every run <b>across the team</b> is kept, scheduled ones included.</>}
      lede="Each row says who ran it; runs the scheduler started say Scheduled. The scheduler files many runs a day, so picking a specialist gives a list you can read."
    />
  ) : (
    <PageHead
      statement={
        // No overview, no claim: "none of them failed" is a count, and it is
        // only said once the count has been read.
        failed === null
          ? "Every run is kept, including the ones that failed."
          : !countsAreTotals
            ? failed === 0
              ? <>Every run is kept, and <b>none of the newest {newest} failed</b>.</>
              : <>Every run is kept — <b>{n(failed)} of the newest {newest} failed</b>.</>
            : failed === 0
              ? <>Every run is kept, and <b>none of them failed</b>.</>
              : <>Every run is kept, including the <b>{failed === 1 ? "one that failed" : `${n(failed)} that failed`}</b>.</>
      }
      lede={
        !overview
          ? rec.phase === "failed" ? "The list below could not be read." : "Reading the record."
          : <>
              {totalKnown === null
                ? "The total could not be counted just now. "
                : `${n(totalKnown)} runs are stored across your specialists. `}
              Newest first, a page at a time — Load more at the foot of the list goes further back.
              Narrow it below.
            </>
      }
    />
  );

  // Nothing read yet for this record, and nothing failed: the only honest
  // thing to draw is the wait.
  if (!list && rec.phase !== "failed") {
    return (
      <>
        {head}
        {scopeChoice}
        <Wait what="Reading the record" rows={6} />
      </>
    );
  }

  const empty = list && list.rows.length === 0 ? emptyWords(list, filtered, scope) : null;
  const tail = list ? moreWords(list) : "";

  return (
    <>
      {head}

      {scopeChoice}

      <div className="facets" role="group" aria-label="Specialist">
        <Facet on={agent === "all"} label="All specialists" onClick={() => setAgent("all")} />
        {/* An early specialist does not file its runs here yet, so it gets no
            chip: a zero beside its name would be a false count. */}
        {LIVE_AGENTS.filter((a) => !a.early).map((a) => {
          // Counts come from the caller's own overview, and only when it is the
          // whole record. The team list has no overview at all, so its chips
          // carry no count rather than a wrong one.
          const f = overview?.facets.agents.find((x) => x.id === a.id);
          return (
            <Facet
              key={a.id}
              on={agent === a.id}
              label={a.name}
              count={countsAreTotals ? f?.count ?? 0 : null}
              onClick={() => setAgent(a.id)}
            />
          );
        })}
      </div>

      {overview && overview.facets.brands.length > 0 && (
        <div className="facets" role="group" aria-label="Brand">
          <Facet on={brand === "all"} label="Every brand" onClick={() => setBrand("all")} />
          {overview.facets.brands.map((b) => (
            <Facet key={b.name} on={brand === b.name} label={b.name} count={countsAreTotals ? b.count : null} onClick={() => setBrand(b.name)} />
          ))}
        </div>
      )}

      <div className="facets" role="group" aria-label="Outcome" style={{ marginBottom: 20 }}>
        <Facet on={state === "all"} label="Any outcome" onClick={() => setState("all")} />
        {STATES.map((s) => (
          <Facet
            key={s}
            on={state === s}
            label={STATE_LABEL[s]}
            count={countsAreTotals ? overview?.facets.states[s] ?? 0 : null}
            onClick={() => setState(s)}
          />
        ))}
      </div>

      <RuleHead
        title={filtered ? "Filtered" : "Everything"}
        note="Sorting covers the runs loaded so far. Open a run for what it made."
        aside={
          <label className="find">
            <span className="vh">
              {scope === "team"
                ? "Filter these runs by name, specialist, brand or who ran them"
                : "Filter these runs by name, specialist or brand"}
            </span>
            <Ic name="search" />
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              autoComplete="off"
              placeholder={scope === "team" ? "Filter by run, brand or person" : "Filter by run or brand"}
            />
          </label>
        }
      />

      {rec.refreshFailure && (
        <p className="help" role="status" style={{ marginBottom: 12 }}>
          The newest page could not be re-read just now ({rec.refreshFailure.message}). What is
          shown was read earlier.
        </p>
      )}

      {!list ? (
        // The first page failed. The filters above stay usable — an index
        // still building for one specialist must not strand the reader on it.
        rec.failure && <RunsFailureBox failure={rec.failure} onRetry={rec.reload} />
      ) : empty ? (
        <div className="empty">
          <h4>{empty.title}</h4>
          <p>{empty.body}</p>
          {empty.lookFurther ? (
            <button type="button" className="btn btn--quiet btn--sm" onClick={rec.loadMore} disabled={rec.more.busy || rec.stale}>
              {rec.more.busy ? "Looking…" : "Look further back"}
            </button>
          ) : filtered ? (
            <button type="button" className="btn btn--quiet btn--sm" onClick={clear}>Clear filters</button>
          ) : null}
        </div>
      ) : (
        <div className="tw tw--air">
          <table className="rt">
            <caption className="vh">Runs, sortable by any column</caption>
            <thead>
              <tr>
                <th scope="col" className="rnum" aria-label="Row" />
                {cols.map((c) => {
                  const on = sort.key === c.key;
                  return (
                    <th
                      key={c.key}
                      scope="col"
                      className={`${c.num ? "num" : ""}${c.wide ? " wide" : ""}`}
                      aria-sort={on ? (sort.dir === 1 ? "ascending" : "descending") : "none"}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setSort((s) => (s.key === c.key ? { key: c.key, dir: (s.dir * -1) as 1 | -1 } : { key: c.key, dir: c.key === "when" ? -1 : 1 }))
                        }
                      >
                        <Ic name={c.icon} />
                        {c.label}
                        <i aria-hidden="true">{on ? (sort.dir === 1 ? "▲" : "▼") : "◆"}</i>
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {sorted.map((r, i) => {
                const open = r.id === openId;
                const d = took(r.took_seconds);
                return (
                  <RunTableRow
                    key={r.id}
                    run={r}
                    row={i + 1}
                    open={open}
                    duration={d}
                    showWho={scope === "team"}
                    onToggle={() => setOpenId(open ? null : r.id)}
                    onOpenWorkspace={openAgent}
                    canOpenWorkspace={mayOpen}
                    cols={cols.length + 1}
                  />
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={cols.length - 1}>
                  {n(list.rows.length)} record{list.rows.length === 1 ? "" : "s"} loaded
                  {totalKnown !== null && !filtered && list.rows.length < totalKnown ? ` of ${n(totalKnown)} stored` : ""}
                </td>
                <td className="num dim">total</td>
                <td className="num">{totalTook(list.rows)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {list && !empty && (list.next !== null || tail) && (
        <div className="inline" style={{ marginTop: 14, alignItems: "center", gap: 12 }}>
          {list.next !== null && (
            <button
              type="button"
              className="btn btn--quiet btn--sm"
              onClick={rec.loadMore}
              disabled={rec.more.busy || rec.stale}
            >
              <Ic name="down" />
              {rec.more.busy ? "Loading…" : "Load more"}
            </button>
          )}
          {tail && <p className="help" aria-live="polite" style={{ margin: 0 }}>{tail}</p>}
        </div>
      )}

      {rec.more.failure && (
        <div style={{ marginTop: 12 }}>
          <RunsFailureBox
            failure={rec.more.failure}
            onRetry={rec.more.failure.action === "restart" ? rec.restart : rec.loadMore}
          />
        </div>
      )}

      <section className="band">
        <RuleHead
          title="What is standing behind this"
          note="The record carries who ran what, on which agent, against which brand, and when."
        />
        <p className="lede" style={{ maxWidth: "72ch" }}>
          It does not carry a cost or a token count for a single run, because nothing writes one —
          so there is no spend column here, rather than a spend column filled with an estimate. The
          account-level 30-day figures in the header come straight from OpenRouter and are the real
          measure of what this console spends.
        </p>
      </section>
    </>
  );
}

/** A failed read in its own words — an index still building is not an outage,
 *  and neither is an admin-only refusal. Never an empty list. */
function RunsFailureBox({ failure, onRetry }: { failure: RunsFailure; onRetry: () => void }) {
  return (
    <div className="oops" role="alert">
      <Ic name="x" />
      <div>
        <b>{failure.title}</b>
        <p>{failure.message}</p>
        {failure.action && (
          <div className="oops__act">
            <button type="button" className="btn btn--quiet btn--sm" onClick={onRetry}>
              {failure.action === "restart" ? "Start the list again" : "Try again"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function totalTook(runs: RunRow[]): string {
  const secs = runs.map((r) => r.took_seconds).filter((s): s is number => s !== null && s > 0);
  if (!secs.length) return "—";
  const total = secs.reduce((a, b) => a + b, 0);
  return took(total) || "—";
}

function RunTableRow({
  run, row, open, duration, showWho, onToggle, onOpenWorkspace, canOpenWorkspace, cols,
}: {
  run: RunRow;
  row: number;
  open: boolean;
  duration: string | null;
  showWho: boolean;
  onToggle: () => void;
  onOpenWorkspace: (agentId: string) => void;
  canOpenWorkspace: (agentId: string) => boolean;
  cols: number;
}) {
  const who = showWho ? runWho(run) : null;
  return (
    <>
      <tr className={`rt__r ${run.state}${open ? " is-open" : ""}`}>
        <td className="rnum">{row}</td>
        <td><span className={`st ${run.state}`}><i />{STATE_LABEL[run.state]}</span></td>
        <td className="wide">
          <button type="button" className="rt__open" aria-expanded={open} title={run.title} onClick={onToggle}>
            <span>{run.title}</span>
            <Ic name="chevron" />
          </button>
        </td>
        <td>
          <span className="rt__who">
            <span className="rt__ai" data-a={run.agent_id} aria-hidden="true"><Ic name={run.agent_id} /></span>
            <em>{run.agent_name}</em>
          </span>
        </td>
        {who && (
          <td>{who.scheduled ? <span className="rt__tag">{who.label}</span> : <span className="dim">{who.label}</span>}</td>
        )}
        <td>{run.brand ? <span className="rt__tag">{run.brand}</span> : <span className="dim">—</span>}</td>
        <td><span className="dim">{run.action || "—"}</span></td>
        <td className="num dim">
          {dayLabel(run.created_at)[0]} <span className="rt__hm">{clock(run.created_at)}</span>
        </td>
        <td className={`num${duration ? "" : " dim"}`}>{duration || "—"}</td>
      </tr>
      {open && (
        <tr className="rt__d">
          <td colSpan={cols}>
            <RunRowCard
              run={run}
              open
              onToggle={onToggle}
              onOpenWorkspace={onOpenWorkspace}
              canOpenWorkspace={canOpenWorkspace}
            />
          </td>
        </tr>
      )}
    </>
  );
}

/* ------------------------------------------------------------- loading -- */

/** A value that only changes once it has stopped changing for `ms`. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

interface MoreState {
  busy: boolean;
  failure: RunsFailure | null;
}

const IDLE: MoreState = { busy: false, failure: null };

interface RecordState {
  /** The list this state belongs to — scope and filters, as one key. */
  key: string;
  phase: "loading" | "ready" | "failed";
  /** The caller's own first page — facets, total, week, live. Null on the team
   *  list, which has none. */
  overview: RunsPage | null;
  list: RunsList | null;
  /** Why the first page failed, when nothing is on screen to keep. */
  failure: RunsFailure | null;
  /** A background re-read failed over a list that is still on screen. */
  refreshFailure: RunsFailure | null;
  more: MoreState;
}

const START: RecordState = {
  key: "", phase: "loading", overview: null, list: null, failure: null, refreshFailure: null, more: IDLE,
};

/** The record, a page at a time. Built on `LoadSession` directly rather than
 *  `session.run`, because a failure here has to keep its status and code —
 *  "an index is still building" and "admins only" are different screens — and
 *  `Load<T>` keeps only the sentence. */
function useRunsRecord(
  scope: RunsScope,
  filters: { agent: string; state: string; brand: string; q: string },
  revision: number,
) {
  const session = useLoadSession();
  const { agent, state, brand, q } = filters;
  const key = `${scope}|${agent}|${state}|${brand}|${q}`;
  const [rec, setRec] = useState<RecordState>(START);
  const [beat, setBeat] = useState(0);
  const recRef = useRef(rec);
  recRef.current = rec;
  const lastKey = useRef<string | null>(null);
  const lastScope = useRef<RunsScope | null>(null);

  const reload = useCallback(() => setBeat((b) => b + 1), []);

  useEffect(() => {
    const query: RunsQuery = { limit: RUNS_PAGE_SIZE, agent, state, brand, q };
    const attempt = session.begin("runs-first");
    if (lastKey.current !== key) {
      // A new list: a page still in flight for the old one has nowhere to land.
      session.begin("runs-more");
      lastKey.current = key;
      // A narrower filter can keep the old rows up until its answer lands.
      // Another person's record cannot: the team's rows drawn under "Your
      // runs" for a second would be a false statement about whose they are.
      const scopeChanged = lastScope.current !== null && lastScope.current !== scope;
      lastScope.current = scope;
      setRec((prev) => (scopeChanged ? START : { ...prev, more: IDLE }));
    }
    const ask: Promise<RunsPage | { runs: RunRow[]; next_cursor: string | null; page_scanned: number }> =
      scope === "team"
        ? listTeamRuns(query, null, { signal: attempt.signal })
        : listRuns(query, { signal: attempt.signal });
    ask.then(
      (page) => {
        if (!attempt.current()) return;
        setRec((prev) => {
          const same = prev.key === key && prev.list !== null;
          return {
            key,
            phase: "ready",
            overview: scope === "mine" ? (page as RunsPage) : null,
            // The old list stays on screen while a new filter is read, and is
            // replaced whole when it lands — never merged into rows that
            // answered a different question.
            list: same ? refreshList(prev.list!, page) : firstList(page),
            failure: null,
            refreshFailure: null,
            more: same ? prev.more : IDLE,
          };
        });
      },
      (e: unknown) => {
        const message = attempt.failure(e, "The record could not be read.");
        if (message === null) return;
        const failure = runsFailure(e, message, scope);
        setRec((prev) => {
          // A re-read of the list already on screen keeps it, and says so.
          if (prev.key === key && prev.list !== null) return { ...prev, refreshFailure: failure };
          // The caller's overview describes their whole window, not this
          // filter, so a failed filter keeps it; another scope's does not.
          const overview = prev.key.startsWith(`${scope}|`) ? prev.overview : null;
          return { ...START, key, phase: "failed", failure, overview };
        });
      },
    );
  }, [session, key, scope, agent, state, brand, q, revision, beat]);

  const loadMore = useCallback(() => {
    const cur = recRef.current;
    if (!cur.list || cur.list.next === null || cur.more.busy || cur.key !== key) return;
    const cursor = cur.list.next;
    const listKey = cur.key;
    const query: RunsQuery = { limit: RUNS_PAGE_SIZE, agent, state, brand, q };
    const attempt = session.begin("runs-more");
    setRec((prev) => ({ ...prev, more: { busy: true, failure: null } }));
    const ask = scope === "team"
      ? listTeamRuns(query, cursor, { signal: attempt.signal })
      : listRunsMore(query, cursor, { signal: attempt.signal });
    ask.then(
      (page) => {
        if (!attempt.current()) return;
        setRec((prev) => (prev.key !== listKey || !prev.list
          ? prev
          : { ...prev, list: moreList(prev.list, page), more: IDLE }));
      },
      (e: unknown) => {
        const message = attempt.failure(e, "The next page could not be read.");
        if (message === null) return;
        setRec((prev) => (prev.key !== listKey
          ? prev
          : { ...prev, more: { busy: false, failure: runsFailure(e, message, scope) } }));
      },
    );
  }, [session, key, scope, agent, state, brand, q]);

  /** A cursor the server no longer accepts: drop the walked-back pages and read
   *  the list from the newest run again. */
  const restart = useCallback(() => {
    setRec((prev) => ({ ...prev, list: null, phase: "loading", more: IDLE }));
    reload();
  }, [reload]);

  const live = scope === "mine" ? rec.overview?.live : undefined;
  const moving = !!live && (live.running > 0 || live.queued > 0);
  useEffect(() => {
    if (!moving) return;
    const t = setInterval(reload, LIVE_POLL_MS);
    return () => clearInterval(t);
  }, [moving, reload]);

  // The rows on screen answer an older question while a new filter is read;
  // Load more would walk the old list, so it waits.
  const stale = rec.key !== key;

  return {
    phase: rec.phase,
    overview: rec.overview,
    list: rec.list,
    failure: rec.failure,
    refreshFailure: rec.refreshFailure,
    more: rec.more,
    stale,
    reload,
    loadMore,
    restart,
  };
}
