import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ApiError, type RunRow } from "../../../lib/api";
import {
  RUNS_PAGE_SIZE,
  SCHEDULER_USER,
  canSeeTeamRuns,
  effectiveScope,
  emptyWords,
  firstList,
  headlineWords,
  mergeRuns,
  moreList,
  moreWords,
  refreshList,
  runWho,
  runsFailure,
} from "./runs";

let seq = 0;

const row = (over: Partial<RunRow> = {}): RunRow => {
  const id = over.id ?? `r${++seq}`;
  return {
    id,
    run_id: id,
    agent_id: "a10",
    agent_name: "GEO",
    brand: null,
    brand_id: null,
    action: "cron_poll",
    title: "Scheduled AI answer check — 1 brand",
    state: "done",
    status_raw: "completed",
    created_at: "2026-12-08T20:02:08+00:00",
    updated_at: "2026-12-08T20:02:08+00:00",
    day: "2026-12-08",
    took_seconds: null,
    image: null,
    user: "asha@legalsoft.com",
    ...over,
  };
};

const at = (day: number, hh = "10") => `2026-12-${String(day).padStart(2, "0")}T${hh}:00:00+00:00`;

describe("canSeeTeamRuns — the Team toggle is for admins only", () => {
  it("is offered to an admin", () => {
    expect(canSeeTeamRuns({ is_admin: true })).toBe(true);
  });

  it("is hidden from a member, and from a session that never carried the flag", () => {
    expect(canSeeTeamRuns({ is_admin: false })).toBe(false);
    expect(canSeeTeamRuns({})).toBe(false);
  });

  it("is hidden from a creator who is not also an admin — the backend gate reads is_admin only", () => {
    expect(canSeeTeamRuns({ is_creator: true })).toBe(false);
  });

  it("is hidden from a GEO-only admin, whom the scope wall refuses whatever the role", () => {
    expect(canSeeTeamRuns({ is_admin: true, is_geo_only: true })).toBe(false);
  });
});

describe("effectiveScope", () => {
  it("keeps an admin on the team list they asked for", () => {
    expect(effectiveScope("team", { is_admin: true })).toBe("team");
  });

  it("never puts a non-admin on the team list, even from leftover state", () => {
    expect(effectiveScope("team", { is_admin: false })).toBe("mine");
    expect(effectiveScope("team", {})).toBe("mine");
  });

  it("leaves 'mine' alone for everyone", () => {
    expect(effectiveScope("mine", { is_admin: true })).toBe("mine");
  });
});

describe("runWho — who ran it, said plainly", () => {
  it("labels the scheduler's rows Scheduled, not cron@scheduler", () => {
    expect(runWho({ user: SCHEDULER_USER, scheduled: true })).toEqual({ label: "Scheduled", scheduled: true });
  });

  it("falls back to the scheduler's identity when an older backend sends no `scheduled`", () => {
    expect(runWho({ user: "cron@scheduler" })).toEqual({ label: "Scheduled", scheduled: true });
  });

  it("names a teammate by the email the row carries", () => {
    expect(runWho({ user: "asha@legalsoft.com", scheduled: false })).toEqual({ label: "asha@legalsoft.com", scheduled: false });
  });

  it("trusts the server's flag over the address", () => {
    expect(runWho({ user: "asha@legalsoft.com", scheduled: true }).label).toBe("Scheduled");
  });

  it("says a blank owner was not recorded rather than drawing nothing", () => {
    expect(runWho({ user: "  " }).label).toBe("Not recorded");
  });
});

describe("mergeRuns", () => {
  it("keeps every row once, newest first", () => {
    const a = row({ id: "a", created_at: at(8) });
    const b = row({ id: "b", created_at: at(7) });
    const c = row({ id: "c", created_at: at(6) });
    expect(mergeRuns([a, b], [b, c]).map((r) => r.id)).toEqual(["a", "b", "c"]);
  });

  it("takes the fresher copy of a row present in both", () => {
    const going = row({ id: "x", state: "running" });
    const done = row({ id: "x", state: "done" });
    expect(mergeRuns([going], [done])[0].state).toBe("done");
  });

  it("does not mutate either list", () => {
    const have = [row({ id: "p" })];
    mergeRuns(have, [row({ id: "q" })]);
    expect(have).toHaveLength(1);
  });
});

describe("Load more paging", () => {
  const p1 = [row({ id: "1", created_at: at(9) }), row({ id: "2", created_at: at(8) })];
  const p2 = [row({ id: "3", created_at: at(7) }), row({ id: "4", created_at: at(6) })];

  it("a first page with a cursor offers more", () => {
    const list = firstList({ runs: p1, next_cursor: "c1", page_scanned: 2 });
    expect(list.next).toBe("c1");
    expect(list.pages).toBe(1);
    expect(list.paged).toBe(true);
  });

  it("appends the next page and moves to its cursor", () => {
    const list = moreList(firstList({ runs: p1, next_cursor: "c1", page_scanned: 2 }), {
      runs: p2, next_cursor: "c2", page_scanned: 2,
    });
    expect(list.rows.map((r) => r.id)).toEqual(["1", "2", "3", "4"]);
    expect(list.next).toBe("c2");
    expect(list.pages).toBe(2);
  });

  it("only a null cursor ends the list", () => {
    const end = moreList(firstList({ runs: p1, next_cursor: "c1" }), { runs: p2, next_cursor: null, page_scanned: 2 });
    expect(end.next).toBeNull();
    expect(moreWords(end)).toBe("That is the whole record.");
  });

  it("an empty page with a cursor is 'keep looking', never the end", () => {
    const list = moreList(firstList({ runs: p1, next_cursor: "c1" }), { runs: [], next_cursor: "c2", page_scanned: 500 });
    expect(list.next).toBe("c2");
    expect(moreWords(list)).toBe("None of the last 500 runs examined matched. Older runs are still to look through.");
  });

  it("a row that slid between pages appears once", () => {
    const list = moreList(firstList({ runs: p1, next_cursor: "c1" }), { runs: [p1[1], ...p2], next_cursor: null });
    expect(list.rows.map((r) => r.id)).toEqual(["1", "2", "3", "4"]);
  });

  it("a backend from before paging sends no cursor: no Load more, and no false 'end of the record'", () => {
    const list = firstList({ runs: p1 });
    expect(list.next).toBeNull();
    expect(list.paged).toBe(false);
    expect(moreWords(list)).toBe("");
  });

  it("a live re-read keeps the pages already walked back through, and their cursor", () => {
    const walked = moreList(firstList({ runs: p1, next_cursor: "c1" }), { runs: p2, next_cursor: "c2" });
    const fresh = [row({ id: "0", created_at: at(10) }), { ...p1[0], state: "done" as const }];
    const after = refreshList(walked, { runs: fresh, next_cursor: "c1-new" });
    expect(after.rows.map((r) => r.id)).toEqual(["0", "1", "2", "3", "4"]);
    expect(after.next).toBe("c2");
    expect(after.pages).toBe(2);
  });

  it("a live re-read of a list still on its first page takes the fresh cursor", () => {
    const after = refreshList(firstList({ runs: p1, next_cursor: "c1" }), { runs: p1, next_cursor: "c1b" });
    expect(after.next).toBe("c1b");
  });

  it("asks for a page size inside the backend's 1..500", () => {
    expect(RUNS_PAGE_SIZE).toBeGreaterThanOrEqual(1);
    expect(RUNS_PAGE_SIZE).toBeLessThanOrEqual(500);
  });
});

describe("runsFailure — the honest error states", () => {
  const err = (status: number, body: Record<string, unknown>, message = String(body.detail ?? "")) =>
    new ApiError(message, status, body);

  it("a 403 on the team view says it is for admins — not an empty list", () => {
    const f = runsFailure(err(403, { detail: "Admin only" }), "Admin only", "team");
    expect(f.kind).toBe("forbidden");
    expect(f.title).toBe("The team view is for admins");
    expect(f.action).toBeNull();
  });

  it("a missing index is 'still being set up', in the server's own words, with a retry", () => {
    const detail = "This view of the record is still being set up — a database index is not ready yet. Nothing is lost; try again in a few minutes.";
    const f = runsFailure(err(503, { detail, code: "runs_index_missing" }), detail, "mine");
    expect(f.kind).toBe("index");
    expect(f.title).toBe("This view is still being set up");
    expect(f.message).toBe(detail);
    expect(f.action).toBe("retry");
  });

  it("an unreadable store is its own state", () => {
    const f = runsFailure(err(503, { detail: "The record could not be read just now.", code: "runs_unreadable" }), "The record could not be read just now.", "team");
    expect(f.kind).toBe("unreadable");
    expect(f.action).toBe("retry");
  });

  it("a rejected cursor offers to start the list again, not to retry the same cursor", () => {
    const f = runsFailure(err(422, { detail: "That page of the record is no longer valid — reload the list.", code: "runs_bad_cursor" }), "x", "mine");
    expect(f.kind).toBe("bad_cursor");
    expect(f.action).toBe("restart");
  });

  it("a 404 on the team route is a backend from before it", () => {
    expect(runsFailure(err(404, { detail: "Not Found" }), "Not Found", "team").kind).toBe("not_deployed");
  });

  it("branches on the code, never on the wording", () => {
    const f = runsFailure(err(503, { detail: "reworded entirely", code: "runs_index_missing" }), "reworded entirely", "mine");
    expect(f.kind).toBe("index");
  });

  it("anything else keeps the sentence lib/load settled on", () => {
    const f = runsFailure(new Error("Couldn't reach the server"), "Couldn't reach the server", "mine");
    expect(f.kind).toBe("other");
    expect(f.message).toBe("Couldn't reach the server");
  });
});

describe("emptyWords", () => {
  it("an empty page that still has a cursor offers to look further back", () => {
    const w = emptyWords(firstList({ runs: [], next_cursor: "c", page_scanned: 500 }), true, "team");
    expect(w.lookFurther).toBe(true);
    expect(w.title).toBe("Nothing matched yet");
    expect(w.body).toContain("500 runs examined");
  });

  it("a filtered list that truly ended says so", () => {
    expect(emptyWords(firstList({ runs: [], next_cursor: null }), true, "mine").title).toBe("Nothing matches those filters");
  });

  it("an unfiltered empty record is the only 'nothing has run'", () => {
    expect(emptyWords(firstList({ runs: [], next_cursor: null }), false, "mine").title).toBe("Nothing has run yet");
  });
});

describe("headlineWords", () => {
  it("counts the caller's own stored runs", () => {
    expect(headlineWords("mine", 100, 1516)).toBe("1,516 stored · 100 shown");
  });

  it("never prints an uncounted total as a number", () => {
    expect(headlineWords("mine", 100, null)).toBe("100 shown");
  });

  it("the team list has no total to claim", () => {
    expect(headlineWords("team", 40, undefined)).toBe("team record · 40 shown");
  });
});

describe("RunsView wiring", () => {
  const src = readFileSync(new URL("./RunsView.tsx", import.meta.url), "utf8");

  it("gates the Team toggle on canSeeTeamRuns(user) and nothing else", () => {
    expect(src).toContain("const teamAllowed = canSeeTeamRuns(user);");
    expect(src).toMatch(/const scopeChoice = teamAllowed \?/);
    expect(src.match(/user\??\.\s*is_(admin|creator)/g) || []).toEqual([]);
  });

  it("reads the scope through effectiveScope, so the team route is never asked for a non-admin", () => {
    expect(src).toContain("effectiveScope(askedScope, user)");
    expect(src).toMatch(/scope === "team"\s*\?\s*listTeamRuns/);
  });

  it("pages with Load more instead of one capped list", () => {
    expect(src).toContain("listRunsMore(");
    expect(src).toContain('"Load more"');
    expect(src).not.toMatch(/limit:\s*200/);
  });
});
