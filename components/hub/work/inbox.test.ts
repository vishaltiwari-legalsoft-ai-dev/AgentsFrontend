import { describe, expect, it } from "vitest";
import type { InboxProfile, InboxStatus, InboxTab, InboxTabs } from "@/lib/api";
import {
  DEFAULT_RESERVED, DEFERRED_TEXT, FILTERED_TEXT, MODEL_PAUSED_TEXT, TABS_READY_REST, TABS_READY_SECOND,
  TABS_WORKING_BODY, TABS_WORKING_STORY,
  addOwnRow, alwaysOnLine, appendSuggestions, checkForm, checkRow, choicesOf, cleanTabText, clockDay, countLine,
  describeRow, disconnectNotice, editTabForm, exampleLine, facts, firstError, freshForForm, hasRead, headline,
  inboxNotice, isDirty, keptChoices, listNames, minutesToGo, nameProblem, newTabForm, orderingNotice, readReturn,
  readTabs, recheckHelps, removeRow, renameRow, rowNote, rowSide, serverTabErrors, sheetCheckSentence,
  sheetCheckShort, stateOf, stripReturn, tabCounts, tabErrorText, tabLine, tabsBand, tabsNothingSaved, tickLabel,
  tickRow, trimStop,
  type Suggestion, type TabForm, type TabItem, type WorkTabsBand,
} from "./inbox";

/* Every sentence on the workspace follows from the status payload, so these
 * pin the reading of it: which state a payload lands in, what the header and
 * the statement say there, and the small arithmetic and parsing around it.
 * `now` is explicit throughout so nothing depends on the machine's clock. */

const NOW = new Date("2026-09-18T10:00:00Z");
const before = (mins: number) => new Date(NOW.getTime() - mins * 60_000).toISOString();
const after = (mins: number) => new Date(NOW.getTime() + mins * 60_000).toISOString();

const SA = "inbox-triage@agentos.iam.gserviceaccount.com";
const EMAIL = "vishal@legalsoft.com";

/** The healthy payload; each test overrides one branch of it. */
const mk = (over: Partial<InboxStatus> = {}): InboxStatus => ({
  enabled: true,
  service_account_email: SA,
  gmail: { connected: true, address: "vishal@legalsoft.com", connected_at: before(600) },
  sheet: {
    id: "1AbC", url: "https://docs.google.com/spreadsheets/d/1AbC", title: "Inbox",
    check: "ok", checked_at: before(300),
  },
  backfill: { state: "done", done: 1240, total: 1240 },
  last_poll: { at: before(3), ok: true, messages_read: 12, error: null },
  next_poll_at: after(2),
  rows_24h: 57,
  needs_review: 3,
  generated_at: NOW.toISOString(),
  ...over,
});

const head = (s: InboxStatus, opts: { afterDisconnect?: boolean; googleRevoked?: boolean } = {}) =>
  headline(stateOf(s, opts), s, { email: EMAIL, now: NOW, googleRevoked: opts.googleRevoked });

const text = (s: InboxStatus, opts?: { afterDisconnect?: boolean }) => {
  const h = head(s, opts);
  return h.statement.pre + h.statement.strong + h.statement.post;
};

/* -------------------------------------------------------------- stateOf -- */

describe("stateOf", () => {
  it("is off before anything else, whatever else the payload says", () => {
    expect(stateOf(mk({ enabled: false }))).toBe("off");
    expect(stateOf(mk({ enabled: false, gmail: { connected: false, address: null, connected_at: null } }))).toBe("off");
  });

  it("is the first run while Gmail is not connected, sheet or no sheet", () => {
    const off = { connected: false, address: null, connected_at: null };
    expect(stateOf(mk({ gmail: off }))).toBe("first_run");
    expect(stateOf(mk({ gmail: off, sheet: { id: null, url: null, title: null, check: null, checked_at: null } }))).toBe("first_run");
  });

  it("is disconnected only when this session pressed the button", () => {
    const off = { connected: false, address: null, connected_at: null };
    expect(stateOf(mk({ gmail: off }), { afterDisconnect: true })).toBe("disconnected");
    // The flag means nothing once Gmail is connected again.
    expect(stateOf(mk(), { afterDisconnect: true })).toBe("healthy");
  });

  it("wants a sheet once Gmail is connected", () => {
    expect(stateOf(mk({ sheet: { id: null, url: null, title: null, check: null, checked_at: null } }))).toBe("no_sheet");
  });

  it("names a sheet that cannot be written to, including one not checked yet", () => {
    const sheet = mk().sheet;
    expect(stateOf(mk({ sheet: { ...sheet, check: "not_shared" } }))).toBe("sheet_bad");
    expect(stateOf(mk({ sheet: { ...sheet, check: "not_found" } }))).toBe("sheet_bad");
    expect(stateOf(mk({ sheet: { ...sheet, check: "not_editable" } }))).toBe("sheet_bad");
    expect(stateOf(mk({ sheet: { ...sheet, check: "not_yours" } }))).toBe("sheet_bad");
    expect(stateOf(mk({ sheet: { ...sheet, check: "mr_source" } }))).toBe("sheet_bad");
    expect(stateOf(mk({ sheet: { ...sheet, check: null } }))).toBe("sheet_bad");
  });

  it("puts a failed read ahead of a running backfill", () => {
    const s = mk({
      backfill: { state: "running", done: 400, total: 1240 },
      last_poll: { at: before(3), ok: false, messages_read: null, error: "Gmail answered 429." },
    });
    expect(stateOf(s)).toBe("read_failed");
  });

  it("is backfilling while the first pass is running", () => {
    expect(stateOf(mk({ backfill: { state: "running", done: 400, total: 1240 } }))).toBe("backfilling");
  });

  it("is waiting when set up but nothing has been read", () => {
    expect(stateOf(mk({
      backfill: { state: "not_started", done: 0, total: null },
      last_poll: { at: null, ok: null, messages_read: null, error: null },
    }))).toBe("waiting");
  });

  it("is healthy otherwise", () => {
    expect(stateOf(mk())).toBe("healthy");
  });
});

/* ------------------------------------------------------------- headline -- */

describe("headline", () => {
  it("off: says who switches it on, and names the reader's address", () => {
    const h = head(mk({ enabled: false }));
    expect(h.sub).toBe("not switched on for this account");
    expect(text(mk({ enabled: false }))).toBe("Inbox Triage is not switched on for this account.");
    expect(h.statement.strong).toBe("not switched on");
    expect(h.lede).toContain(`ask them to add ${EMAIL}`);
  });

  it("first run: two steps", () => {
    const s = mk({ gmail: { connected: false, address: null, connected_at: null } });
    expect(head(s).sub).toBe("not connected");
    expect(text(s)).toBe("Nothing is being read yet. Two steps to start: connect Gmail, then name the sheet.");
    expect(head(s).statement.strong).toBe("Two steps");
  });

  it("disconnected: nothing is being read, the sheet was not touched", () => {
    const s = mk({ gmail: { connected: false, address: null, connected_at: null } });
    const h = head(s, { afterDisconnect: true, googleRevoked: true });
    expect(h.sub).toBe("disconnected");
    expect(text(s, { afterDisconnect: true })).toBe("Disconnected. Nothing is being read. Your sheet was not touched.");
    expect(h.lede).toBe("Connect Gmail again to resume.");
  });

  it("disconnected without Google's confirmation says so, and where to remove it", () => {
    const s = mk({ gmail: { connected: false, address: null, connected_at: null } });
    for (const googleRevoked of [false, undefined]) {
      const lede = head(s, { afterDisconnect: true, googleRevoked }).lede;
      expect(lede).toBe(
        "This hub's copy of your Google permission was deleted, but Google did not confirm the permission itself was removed. To remove it yourself, open myaccount.google.com/permissions and remove access for this app. Connect Gmail again to resume.",
      );
    }
  });

  it("no sheet: names the connected address", () => {
    const s = mk({ sheet: { id: null, url: null, title: null, check: null, checked_at: null } });
    expect(head(s).sub).toBe("connected · no sheet yet");
    expect(head(s).statement.strong).toBe("vishal@legalsoft.com");
    expect(text(s)).toBe("Gmail is connected as vishal@legalsoft.com. Nothing is written until a sheet is named.");
  });

  it("sheet bad: the reason, then that reading pauses", () => {
    const s = mk({ sheet: { ...mk().sheet, check: "not_shared" } });
    const h = head(s);
    expect(h.sub).toBe("sheet not writable");
    expect(text(s)).toBe("The sheet can't be written to, so nothing new is landing.");
    expect(h.lede).toBe(
      `That sheet is not shared with ${SA}. Open it in Google Sheets, press Share, add that address as an Editor, then save again. Reading pauses until it is fixed.`,
    );
  });

  it("read failed: when, when it tries again, and the server's reason once", () => {
    const s = mk({ last_poll: { at: before(7), ok: false, messages_read: null, error: "Gmail answered 429." } });
    const h = head(s);
    expect(h.sub).toBe("last read failed 7 minutes ago");
    expect(text(s)).toBe("The last read failed 7 minutes ago. It tries again in 2 minutes.");
    expect(h.statement.strong).toBe("failed");
    expect(h.lede).toBe("Gmail answered 429. Nothing already in the sheet is affected.");
  });

  it("read failed with no reason recorded still says something true", () => {
    const s = mk({ last_poll: { at: before(7), ok: false, messages_read: null, error: null }, next_poll_at: null });
    const h = head(s);
    expect(text(s)).toBe("The last read failed 7 minutes ago. It tries again on the next read.");
    expect(h.lede).toBe("No reason was recorded for the failure. Nothing already in the sheet is affected.");
  });

  it("backfilling: done of total, and the minutes to go", () => {
    const s = mk({ backfill: { state: "running", done: 400, total: 1240 } });
    const h = head(s);
    expect(h.sub).toBe("reading the last 90 days · 400 of 1,240");
    expect(text(s)).toBe("Reading the last 90 days. 400 of 1,240 messages done.");
    expect(h.statement.strong).toBe("400 of 1,240 messages");
    // 840 left, five reads of 200, five minutes each.
    expect(h.lede).toContain("so roughly 25 minutes to go");
  });

  it("backfilling with no total counts what is done and promises no minutes", () => {
    const s = mk({ backfill: { state: "running", done: 400, total: null } });
    const h = head(s);
    expect(h.sub).toBe("reading the last 90 days · 400 so far");
    expect(text(s)).toBe("Reading the last 90 days. 400 messages so far.");
    expect(h.lede).not.toContain("minutes to go");
  });

  it("waiting: the first read is due", () => {
    const s = mk({
      backfill: { state: "not_started", done: 0, total: null },
      last_poll: { at: null, ok: null, messages_read: null, error: null },
    });
    expect(head(s).sub).toBe("waiting for the first read");
    expect(text(s)).toBe("Set up. The first read lands in 2 minutes.");
  });

  it("healthy: rows in the last day, and the needs-review count", () => {
    const h = head(mk());
    expect(h.sub).toBe("running · last read 3 minutes ago");
    expect(text(mk())).toBe("Running. 57 rows written in the last 24 hours, last read 3 minutes ago.");
    expect(h.statement.strong).toBe("57 rows");
    expect(h.lede).toContain("Three messages are marked needs review — the summary could not be read");
  });

  it("healthy with nothing new says the inbox is quiet", () => {
    const s = mk({ rows_24h: 0, needs_review: 1 });
    expect(text(s)).toBe("Running. Nothing new in the last 24 hours — last read 3 minutes ago, the inbox is quiet.");
    expect(head(s).statement.strong).toBe("Nothing new");
    expect(head(s).lede).toContain("One message is marked needs review");
  });

  it("healthy with one row does not say rows", () => {
    expect(head(mk({ rows_24h: 1 })).statement.strong).toBe("1 row");
  });
});

/* ---------------------------------------------------------- arithmetic -- */

describe("minutesToGo", () => {
  it("is reads of 200 at five minutes each, rounded up", () => {
    expect(minutesToGo(0, 1000)).toBe(25);
    expect(minutesToGo(0, 1001)).toBe(30);
    expect(minutesToGo(850, 1000)).toBe(5);
    expect(minutesToGo(999, 1000)).toBe(5);
  });

  it("never says zero for a backfill that is still running", () => {
    expect(minutesToGo(1000, 1000)).toBe(5);
    expect(minutesToGo(1200, 1000)).toBe(5);
  });
});

/* --------------------------------------------------------- sheet check -- */

describe("sheetCheckSentence", () => {
  it("says nothing when the sheet is fine", () => {
    expect(sheetCheckSentence("ok", SA)).toBeNull();
  });

  it("names the service account in the sharing sentences", () => {
    expect(sheetCheckSentence("not_shared", SA)).toBe(
      `That sheet is not shared with ${SA}. Open it in Google Sheets, press Share, add that address as an Editor, then save again.`,
    );
    expect(sheetCheckSentence("not_editable", SA)).toBe(
      `That sheet is shared with ${SA}, but only to view. Change its access to Editor, then save again.`,
    );
  });

  it("tells a wrong link from a wrong share", () => {
    expect(sheetCheckSentence("not_found", SA)).toBe(
      "No sheet was found at that link or ID. Check it is a Google Sheet, not a Doc or a folder, and that the ID was pasted whole.",
    );
  });

  it("tells a sheet that is not yours, and a Marketing Research sheet, to use one you own", () => {
    const notYours = sheetCheckSentence("not_yours", SA);
    const mr = sheetCheckSentence("mr_source", SA);
    expect(notYours).toBe(
      "That sheet is not one you own or can edit, so nothing was written to it. Use a sheet you own, then save again.",
    );
    expect(mr).toBe(
      "That sheet is one the Marketing Research agent reads, so nothing was written to it — inbox mail is kept out of team-wide sheets. Use a sheet you own, then save again.",
    );
    // Sharing with the agent is not the fix for either, so neither names it.
    expect(notYours).not.toContain(SA);
    expect(mr).not.toContain(SA);
  });

  it("puts the refusal reason in the sheet-bad lede", () => {
    const h = head(mk({ sheet: { ...mk().sheet, check: "mr_source" } }));
    expect(h.sub).toBe("sheet not writable");
    expect(h.lede).toBe(
      "That sheet is one the Marketing Research agent reads, so nothing was written to it — inbox mail is kept out of team-wide sheets. Use a sheet you own, then save again. Reading pauses until it is fixed.",
    );
    expect(head(mk({ sheet: { ...mk().sheet, check: "not_yours" } })).lede).toContain("Use a sheet you own");
  });

  it("offers Check again only where re-checking the same sheet can change the answer", () => {
    expect(recheckHelps("ok")).toBe(false);
    expect(recheckHelps("mr_source")).toBe(false);
    for (const c of ["not_shared", "not_found", "not_editable", "not_yours", null] as const) {
      expect(recheckHelps(c)).toBe(true);
    }
  });

  it("has a sentence for a sheet not checked yet", () => {
    expect(sheetCheckSentence(null, SA)).toContain("not been checked");
  });

  it("has a short form for each", () => {
    expect(sheetCheckShort("ok")).toBe("Writable");
    expect(sheetCheckShort("not_shared")).toBe("Not shared with the agent's address");
    expect(sheetCheckShort("not_found")).toBe("No sheet at that link or ID");
    expect(sheetCheckShort("not_editable")).toBe("Shared to view only");
    expect(sheetCheckShort("not_yours")).toBe("Not a sheet you own");
    expect(sheetCheckShort("mr_source")).toBe("A Marketing Research sheet");
    expect(sheetCheckShort(null)).toBe("Not checked yet");
  });
});

/* ------------------------------------------------------- orderingNotice -- */

describe("orderingNotice", () => {
  /** The backend's sentence, as it writes it. */
  const NOTE =
    "The Inbox tab has not been put in newest-first order yet: a filter is hiding 343 rows (rows 2-344), and Google Sheets sorts around hidden rows. Show every row (Data > Remove filter, or clear the filter's conditions). New mail is still added at the top. The agent tries the sort again every hour.";

  /** What a backend from before the rule answers, as it arrives off the wire:
   *  no `ordering` and no `ordering_note` key anywhere in it. */
  const OLD_BODY = JSON.stringify({
    enabled: true,
    service_account_email: SA,
    gmail: { connected: true, address: EMAIL, connected_at: before(600) },
    sheet: {
      id: "1AbC", url: "https://docs.google.com/spreadsheets/d/1AbC", title: "Inbox",
      check: "ok", checked_at: before(300),
    },
    backfill: { state: "done", done: 1240, total: 1240 },
    last_poll: { at: before(3), ok: true, messages_read: 12, error: null },
    next_poll_at: after(2),
    rows_24h: 57,
    needs_review: 3,
    generated_at: NOW.toISOString(),
  });

  const blocked = (note?: unknown): InboxStatus => {
    const s = JSON.parse(OLD_BODY) as InboxStatus;
    const sheet = s.sheet as Record<string, unknown>;
    sheet.ordering = "blocked";
    if (note !== undefined) sheet.ordering_note = note;
    return s;
  };

  it("says the backend's sentence, unchanged, when the tab is blocked", () => {
    expect(orderingNotice(blocked(NOTE))).toBe(NOTE);
    const other =
      "The Inbox tab is in newest-first order, but Google Sheets did not let the agent record that (HTTP 429), so it will look again. New mail is still added at the top. The agent tries again every hour.";
    expect(orderingNotice(blocked(other))).toBe(other);
  });

  it("is a notice beside a running pipe, not a state of its own", () => {
    const s = blocked(NOTE);
    expect(stateOf(s)).toBe("healthy");
    expect(head(s)).toEqual(head(mk()));
    expect(facts(s, NOW)).toEqual(facts(mk(), NOW));
  });

  it("says nothing to a backend that sends neither field", () => {
    const old = JSON.parse(OLD_BODY) as InboxStatus;
    expect("ordering" in old.sheet).toBe(false);
    expect("ordering_note" in old.sheet).toBe(false);
    expect(orderingNotice(old)).toBeNull();
    expect(stateOf(old)).toBe("healthy");
    expect(head(old)).toEqual(head(mk()));
    expect(facts(old, NOW)).toEqual(facts(mk(), NOW));
    // The fixture every other test here uses has neither key either.
    expect(orderingNotice(mk())).toBeNull();
  });

  it("says nothing when the fields are null, or the tab is in order or not tried yet", () => {
    const sheet = mk().sheet;
    expect(orderingNotice(mk({ sheet: { ...sheet, ordering: null, ordering_note: null } }))).toBeNull();
    expect(orderingNotice(mk({ sheet: { ...sheet, ordering: undefined, ordering_note: undefined } }))).toBeNull();
    for (const ordering of ["applied", "already", "pending"] as const) {
      expect(orderingNotice(mk({ sheet: { ...sheet, ordering, ordering_note: null } }))).toBeNull();
      // A sentence left behind beside a settled answer is not shown.
      expect(orderingNotice(mk({ sheet: { ...sheet, ordering, ordering_note: NOTE } }))).toBeNull();
    }
  });

  it("says nothing for an answer it does not know", () => {
    const s = blocked(NOTE);
    (s.sheet as Record<string, unknown>).ordering = "reordering";
    expect(orderingNotice(s)).toBeNull();
  });

  it("blocked without a sentence says nothing, and does not throw", () => {
    for (const note of [undefined, null, "", "   ", 0, 42, {}, []]) {
      expect(() => orderingNotice(blocked(note))).not.toThrow();
      expect(orderingNotice(blocked(note))).toBeNull();
    }
  });

  it("is not said while no mail is landing", () => {
    // The server keeps the sheet, and its note, through a disconnect.
    const off = { connected: false, address: null, connected_at: null };
    expect(orderingNotice({ ...blocked(NOTE), gmail: off })).toBeNull();
    const s = blocked(NOTE);
    expect(orderingNotice({ ...s, sheet: { ...s.sheet, check: "not_shared" } })).toBeNull();
    expect(orderingNotice({ ...s, sheet: { ...s.sheet, id: null } })).toBeNull();
  });
});

/* --------------------------------------------------------- inboxNotice -- */
/* Added 2026-12-01 with the backend's model breaker and deferral record. The
 * page shows at most one notice, in the order model breaker > sheet breaker >
 * deferred > the Inbox tab's order, never in red, and nothing at all for a
 * backend that sends none of the fields. Times are built with the local-time
 * Date constructor, so every expected clock string holds in any zone. */

describe("clockDay", () => {
  const now = new Date(2026, 10, 30, 15, 30);
  const at = (day: number, h: number, m: number) => new Date(2026, 10, day, h, m).toISOString();

  it("is the bare clock time today", () => {
    expect(clockDay(at(30, 9, 5), now)).toBe("09:05");
    expect(clockDay(at(30, 23, 59), now)).toBe("23:59");
  });

  it("says yesterday or tomorrow beside the time", () => {
    expect(clockDay(at(29, 22, 40), now)).toBe("22:40 yesterday");
    expect(clockDay(new Date(2026, 11, 1, 8, 15).toISOString(), now)).toBe("08:15 tomorrow");
  });

  it("names the date further away", () => {
    expect(clockDay(at(26, 14, 5), now)).toBe("14:05 on November 26");
  });

  it("says nothing about a timestamp it cannot parse", () => {
    expect(clockDay("not a date", now)).toBe("");
    expect(clockDay("", now)).toBe("");
  });
});

describe("inboxNotice", () => {
  const LNOW = new Date(2026, 10, 30, 15, 30);
  const local = (h: number, m: number, day = 30) => new Date(2026, 10, day, h, m).toISOString();

  const MODEL_OPEN = {
    open: true, open_until: local(15, 45), since: local(9, 5), status: 402,
    reason: "OpenRouter refused the a12 account: HTTP 402. Every inbox is paused.",
  };
  const MODEL_CLOSED = { open: false, open_until: null, reason: null, since: null, status: null };
  const SHEET_OPEN = { open: true, open_until: local(16, 0), failures: 3 };
  const SHEET_CLOSED = { open: false, open_until: null, failures: 0 };
  const DEFERRED_ONE = { at: local(15, 25), reason: "This poll was postponed.", count: 1 };
  const DEFERRED_NONE = { at: null, reason: null, count: 0 };
  const sheet = mk().sheet;
  const FILTERED = { ...sheet, ordering: "filtered" as const, ordering_note: "Filter active on the Inbox tab." };
  const BLOCKED = { ...sheet, ordering: "blocked" as const, ordering_note: "A merged cell is in the way." };

  /** What a backend from before any of these answers: none of the keys. */
  const OLD_BODY = JSON.stringify(mk());

  const quiet = (over: Partial<InboxStatus> = {}): InboxStatus => mk({
    model_breaker: MODEL_CLOSED, sheet_breaker: SHEET_CLOSED, deferred: DEFERRED_NONE, ...over,
  });
  const notice = (s: InboxStatus) => inboxNotice(s, LNOW);

  it("model breaker: the pause, amber, under the headline, with when it started", () => {
    expect(notice(quiet({ model_breaker: MODEL_OPEN }))).toEqual({
      kind: "model_paused", tone: "attention", place: "pipe",
      text: "Summaries are paused — the AI service isn't accepting requests right now. Your mail is safe and queued; rows fill in automatically when it's back.",
      small: "Paused since 09:05",
    });
  });

  it("model breaker: a pause from an earlier day names the day", () => {
    const since = local(22, 40, 29);
    expect(notice(quiet({ model_breaker: { ...MODEL_OPEN, since } }))?.small).toBe("Paused since 22:40 yesterday");
    const older = local(14, 5, 26);
    expect(notice(quiet({ model_breaker: { ...MODEL_OPEN, since: older } }))?.small).toBe("Paused since 14:05 on November 26");
  });

  it("model breaker: no start time on record drops the small line, not the notice", () => {
    for (const since of [null, "", "garbage"]) {
      const n = notice(quiet({ model_breaker: { ...MODEL_OPEN, since } }));
      expect(n?.kind).toBe("model_paused");
      expect(n?.small).toBeNull();
    }
    // The cron's fallback view when it could not re-read the breaker.
    const bare = { open: true, open_until: null, reason: null, since: null, status: null };
    expect(notice(quiet({ model_breaker: bare }))?.kind).toBe("model_paused");
  });

  it("model breaker: open past its own open_until is still a pause until a probe closes it", () => {
    const past = { ...MODEL_OPEN, open_until: local(14, 0) };
    expect(notice(quiet({ model_breaker: past }))?.kind).toBe("model_paused");
  });

  it("model breaker: never quotes the server's reason or its status code", () => {
    const n = notice(quiet({ model_breaker: MODEL_OPEN }));
    expect(n?.text).toBe(MODEL_PAUSED_TEXT);
    expect(`${n?.text} ${n?.small}`).not.toMatch(/402|OpenRouter|refused/);
  });

  it("sheet breaker: says when it tries again, in local time", () => {
    expect(notice(quiet({ sheet_breaker: SHEET_OPEN }))).toEqual({
      kind: "sheet_paused", tone: "attention", place: "pipe",
      text: "Google Sheets isn't answering for this sheet right now. We'll try again at 16:00; your mail is queued.",
      small: null,
    });
    const tomorrow = { ...SHEET_OPEN, open_until: new Date(2026, 11, 1, 0, 30).toISOString() };
    expect(notice(quiet({ sheet_breaker: tomorrow }))?.text).toContain("We'll try again at 00:30 tomorrow;");
  });

  it("sheet breaker: a retry time missing, unreadable or already passed reads 'shortly'", () => {
    const shortly = "Google Sheets isn't answering for this sheet right now. We'll try again shortly; your mail is queued.";
    for (const open_until of [null, "", "garbage", local(15, 0)]) {
      expect(notice(quiet({ sheet_breaker: { ...SHEET_OPEN, open_until } }))?.text).toBe(shortly);
    }
  });

  it("deferred: a quiet note while any poll is postponed, nothing at zero", () => {
    expect(notice(quiet({ deferred: DEFERRED_ONE }))).toEqual({
      kind: "deferred", tone: "info", place: "pipe",
      text: "Catching up — new mail is queued and will be added shortly. Nothing is lost.",
      small: null,
    });
    expect(notice(quiet({ deferred: { ...DEFERRED_ONE, count: 4 } }))?.text).toBe(DEFERRED_TEXT);
    expect(notice(quiet({ deferred: DEFERRED_NONE }))).toBeNull();
  });

  it("filtered: information in the Sheet row, never a warning", () => {
    const n = notice(quiet({ sheet: FILTERED }));
    expect(n).toEqual({
      kind: "filtered", tone: "info", place: "sheet",
      text: "Your Inbox tab has a filter on — that's fine. New mail is still added at the top.",
      small: null,
    });
  });

  it("filtered: never asks the reader to remove the filter, whatever the server's note says", () => {
    const old = "Show every row (Data > Remove filter, or clear the filter's conditions).";
    for (const ordering_note of [old, null, undefined, ""]) {
      const n = notice(quiet({ sheet: { ...FILTERED, ordering_note } }));
      expect(n?.tone).toBe("info");
      expect(n?.text).toBe(FILTERED_TEXT);
      expect(n?.text).not.toMatch(/remove|clear|turn off|warning/i);
    }
  });

  it("filtered: is not a state, so the headline and facts read as on a sorted tab", () => {
    const s = quiet({ sheet: FILTERED });
    expect(stateOf(s)).toBe("healthy");
    expect(head(s)).toEqual(head(mk()));
    expect(facts(s, NOW)).toEqual(facts(mk(), NOW));
    expect(orderingNotice(s)).toBeNull();
  });

  it("a blocked sort keeps the server's sentence, amber, in the Sheet row", () => {
    expect(notice(quiet({ sheet: BLOCKED }))).toEqual({
      kind: "ordering_blocked", tone: "attention", place: "sheet",
      text: "A merged cell is in the way.", small: null,
    });
  });

  // Everything at once, then take each away in rank order: each step must
  // surface the next one down, so no two can swap places unseen.
  it.each<[string, Partial<InboxStatus>, string | null]>([
    ["all four", { model_breaker: MODEL_OPEN, sheet_breaker: SHEET_OPEN, deferred: DEFERRED_ONE, sheet: FILTERED }, "model_paused"],
    ["no model breaker", { sheet_breaker: SHEET_OPEN, deferred: DEFERRED_ONE, sheet: FILTERED }, "sheet_paused"],
    ["no breakers", { deferred: DEFERRED_ONE, sheet: FILTERED }, "deferred"],
    ["only the filter", { sheet: FILTERED }, "filtered"],
    ["a blocked sort under a postponed poll", { deferred: DEFERRED_ONE, sheet: BLOCKED }, "deferred"],
    ["model breaker over a blocked sort", { model_breaker: MODEL_OPEN, sheet: BLOCKED }, "model_paused"],
    ["sheet breaker over a postponed poll", { sheet_breaker: SHEET_OPEN, deferred: DEFERRED_ONE }, "sheet_paused"],
    ["nothing", {}, null],
  ])("priority: %s → %s", (_label, over, want) => {
    expect(notice(quiet(over))?.kind ?? null).toBe(want);
  });

  it("shows nothing to a backend that sends none of the fields", () => {
    const old = JSON.parse(OLD_BODY) as InboxStatus;
    for (const key of ["model_breaker", "sheet_breaker", "deferred"]) expect(key in old).toBe(false);
    expect("ordering" in old.sheet).toBe(false);
    expect(notice(old)).toBeNull();
    expect(notice(mk())).toBeNull();
  });

  it("shows nothing when the fields are null, closed, or arrive in a shape it does not know", () => {
    expect(notice(mk({ model_breaker: null, sheet_breaker: null, deferred: null }))).toBeNull();
    expect(notice(quiet())).toBeNull();
    const odd = JSON.parse(OLD_BODY) as Record<string, unknown>;
    for (const junk of ["open", 1, true, [], {}, { open: "true" }, { open: 1 }, { count: "3" }, { count: Number.NaN }]) {
      const s = { ...odd, model_breaker: junk, sheet_breaker: junk, deferred: junk } as unknown as InboxStatus;
      expect(() => notice(s)).not.toThrow();
      expect(notice(s)).toBeNull();
    }
    const unknownOrder = { ...odd, sheet: { ...sheet, ordering: "reordering" } } as unknown as InboxStatus;
    expect(notice(unknownOrder)).toBeNull();
  });

  it("is not said while no mail is landing — the headline names the fix then", () => {
    const loud = { model_breaker: MODEL_OPEN, sheet_breaker: SHEET_OPEN, deferred: DEFERRED_ONE };
    const off = { connected: false, address: null, connected_at: null };
    expect(notice(quiet({ ...loud, gmail: off }))).toBeNull();
    expect(notice(quiet({ ...loud, sheet: { ...FILTERED, check: "not_shared" } }))).toBeNull();
    expect(notice(quiet({ ...loud, sheet: { ...sheet, id: null } }))).toBeNull();
    expect(notice(quiet({ ...loud, enabled: false }))).toBeNull();
  });

  it("is never red: every notice is amber or info, and only the pauses and a blocked sort are amber", () => {
    const cases: Array<Partial<InboxStatus>> = [
      { model_breaker: MODEL_OPEN }, { sheet_breaker: SHEET_OPEN }, { deferred: DEFERRED_ONE },
      { sheet: FILTERED }, { sheet: BLOCKED },
    ];
    const tones = cases.map((over) => [notice(quiet(over))?.kind, notice(quiet(over))?.tone]);
    expect(tones).toEqual([
      ["model_paused", "attention"], ["sheet_paused", "attention"], ["deferred", "info"],
      ["filtered", "info"], ["ordering_blocked", "attention"],
    ]);
  });

  it("the Sheets pause and a postponed poll are notices only, never a state of their own", () => {
    // The model breaker is the one that also moves the headline (`paused`).
    const s = quiet({ sheet_breaker: SHEET_OPEN, deferred: DEFERRED_ONE });
    expect(stateOf(s)).toBe("healthy");
    expect(head(s)).toEqual(head(mk()));
  });
});

/* --------------------------------------------------------------- paused -- */
/* Coordinator decision 2026-12-01, the owner's standing rule that red is only
 * for true alarms: while the global model breaker is open, the headline says
 * "Paused — mail is queued" with an amber dot, never "The last read failed"
 * and never the red dot. A real per-user failure (Gmail revoked, a sheet that
 * cannot be written to, or a read that failed before the pause began) keeps
 * its existing treatment. */

describe("paused by the model breaker", () => {
  const SINCE = before(10);
  const BREAKER = { open: true, open_until: after(20), since: SINCE, status: 402, reason: "OpenRouter refused the a12 account: HTTP 402." };
  /** The fire that tripped the breaker: stamped with the pause's own start. */
  const TRIPPED = { at: SINCE, ok: false, messages_read: 0, error: "OpenRouter refused the a12 account: HTTP 402. Every inbox is paused." };
  const paused = (over: Partial<InboxStatus> = {}) => mk({ model_breaker: BREAKER, last_poll: TRIPPED, ...over });
  const allText = (s: InboxStatus) => {
    const h = head(s);
    return [h.sub, h.statement.pre, h.statement.strong, h.statement.post, h.lede].join(" ");
  };

  it("breaker open plus last_poll.ok=false: the paused headline, and no red anywhere", () => {
    const s = paused();
    expect(stateOf(s)).toBe("paused");
    const h = head(s);
    expect(h.sub).toBe("paused · mail is queued");
    expect(text(s)).toBe("Paused — mail is queued.");
    expect(h.statement.strong).toBe("Paused");
    expect(h.lede).toBe("Nothing to do on your side: reading resumes on its own, and nothing already in the sheet is affected.");
    expect(allText(s)).not.toMatch(/fail/i);
    const f = facts(s, NOW);
    expect(f[0]).toEqual({ label: "Last read", value: "10 minutes ago · 0 messages", tone: "paused" });
    expect(f.some((x) => x.tone === "failed")).toBe(false);
    // The notice under it is the amber one, not a second alarm.
    expect(inboxNotice(s, NOW)?.kind).toBe("model_paused");
    expect(inboxNotice(s, NOW)?.tone).toBe("attention");
  });

  it("a failure stamped after the pause began, or with no time, is still the breaker's", () => {
    expect(stateOf(paused({ last_poll: { ...TRIPPED, at: before(4) } }))).toBe("paused");
    expect(stateOf(paused({ last_poll: { ...TRIPPED, at: null } }))).toBe("paused");
    // No start time on record (or one it cannot read): read as the breaker's.
    expect(stateOf(paused({ model_breaker: { ...BREAKER, since: null } }))).toBe("paused");
    expect(stateOf(paused({ model_breaker: { ...BREAKER, since: "garbage" } }))).toBe("paused");
  });

  it("an inbox whose own fire was skipped by the breaker shows paused, with the amber dot", () => {
    // Fires are skipped while it is open, so the last read on record is the
    // good one from before it.
    const s = mk({ model_breaker: BREAKER });
    expect(stateOf(s)).toBe("paused");
    expect(text(s)).toBe("Paused — mail is queued.");
    expect(facts(s, NOW)[0].tone).toBe("paused");
  });

  it("outranks a running backfill and a first read still due", () => {
    expect(stateOf(mk({ model_breaker: BREAKER, backfill: { state: "running", done: 400, total: 1240 } }))).toBe("paused");
    expect(stateOf(mk({
      model_breaker: BREAKER,
      backfill: { state: "not_started", done: 0, total: null },
      last_poll: { at: null, ok: null, messages_read: null, error: null },
    }))).toBe("paused");
  });

  it("a read that failed before the pause began is this inbox's own, and keeps its red", () => {
    const own = { at: before(30), ok: false, messages_read: 0, error: "Google Sheets could not be reached." };
    const s = paused({ last_poll: own });
    expect(stateOf(s)).toBe("read_failed");
    expect(text(s)).toBe("The last read failed 30 minutes ago. It tries again in 2 minutes.");
    expect(facts(s, NOW)[0].tone).toBe("failed");
  });

  it("a revoked grant or an unwritable sheet keeps its own treatment", () => {
    // A revoke sets `connected: false` on the server.
    const revoked = paused({ gmail: { connected: false, address: EMAIL, connected_at: null } });
    expect(stateOf(revoked)).toBe("first_run");
    expect(stateOf(revoked, { afterDisconnect: true })).toBe("disconnected");
    expect(facts(revoked, NOW)[0].tone).toBe("failed");
    const unwritable = paused({ sheet: { ...mk().sheet, check: "not_shared" } });
    expect(stateOf(unwritable)).toBe("sheet_bad");
    expect(head(unwritable).statement.strong).toBe("can't be written to");
    expect(stateOf(paused({ sheet: { ...mk().sheet, check: "not_yours" } }))).toBe("sheet_bad");
    expect(stateOf(paused({ enabled: false }))).toBe("off");
  });

  it("a closed breaker, or a backend that sends none, leaves a failed read as it was", () => {
    const closed = { open: false, open_until: null, reason: null, since: null, status: null };
    for (const model_breaker of [closed, null, undefined]) {
      const s = mk({ model_breaker, last_poll: TRIPPED });
      expect(stateOf(s)).toBe("read_failed");
      expect(facts(s, NOW)[0].tone).toBe("failed");
    }
    const old = JSON.parse(JSON.stringify(mk({ last_poll: TRIPPED }))) as InboxStatus;
    expect("model_breaker" in old).toBe(false);
    expect(stateOf(old)).toBe("read_failed");
    for (const junk of ["open", 1, { open: "true" }, { open: 1 }]) {
      const s = { ...old, model_breaker: junk } as unknown as InboxStatus;
      expect(stateOf(s)).toBe("read_failed");
    }
  });
});

/* ---------------------------------------------------------------- facts -- */

describe("facts", () => {
  it("draws the last read with its outcome and its count", () => {
    const f = facts(mk(), NOW);
    expect(f.map((x) => x.label)).toEqual(["Last read", "Rows written, last 24 h", "Marked needs review", "Next read"]);
    expect(f[0]).toEqual({ label: "Last read", value: "3 minutes ago · 12 messages", tone: "done" });
    expect(f[1].value).toBe("57");
    expect(f[2].value).toBe("3");
    expect(f[3].value).toBe("in 2 minutes");
  });

  it("marks a failed read, and leaves the count off when none was recorded", () => {
    const f = facts(mk({ last_poll: { at: before(7), ok: false, messages_read: null, error: "x" } }), NOW);
    expect(f[0]).toEqual({ label: "Last read", value: "7 minutes ago", tone: "failed" });
  });

  it("is only worth drawing once something has been read", () => {
    expect(hasRead(mk())).toBe(true);
    expect(hasRead(mk({ last_poll: { at: null, ok: null, messages_read: null, error: null } }))).toBe(false);
    expect(hasRead(mk({ gmail: { connected: false, address: null, connected_at: null } }))).toBe(false);
  });

  it("is not drawn from a sheet that is gone or broken, even with a read on record", () => {
    // The figures would be a previous sheet's, read as this one's.
    expect(hasRead(mk({ sheet: { id: null, url: null, title: null, check: null, checked_at: null } }))).toBe(false);
    expect(hasRead(mk({ sheet: { ...mk().sheet, check: "not_shared" } }))).toBe(false);
    expect(hasRead(mk({ sheet: { ...mk().sheet, check: "not_yours" } }))).toBe(false);
    expect(hasRead(mk({ sheet: { ...mk().sheet, check: "mr_source" } }))).toBe(false);
    expect(hasRead(mk({ sheet: { ...mk().sheet, check: null } }))).toBe(false);
  });
});

/* -------------------------------------------------------- OAuth return -- */

describe("readReturn", () => {
  it("reads a successful return", () => {
    expect(readReturn("#/w/inbox?connected=1")).toEqual({ connected: true, error: null });
  });

  it("reads an error, decoded", () => {
    expect(readReturn("#/w/inbox?error=The%20state%20did%20not%20match.")).toEqual({
      connected: false, error: "The state did not match.",
    });
  });

  it("reads nothing from a plain workspace hash", () => {
    expect(readReturn("#/w/inbox")).toEqual({ connected: false, error: null });
    expect(readReturn("")).toEqual({ connected: false, error: null });
  });

  it("treats an empty error as no error", () => {
    expect(readReturn("#/w/inbox?error=")).toEqual({ connected: false, error: null });
  });
});

describe("stripReturn", () => {
  it("takes the query off and leaves the route", () => {
    expect(stripReturn("#/w/inbox?connected=1")).toBe("#/w/inbox");
    expect(stripReturn("#/w/inbox")).toBe("#/w/inbox");
  });
});

describe("trimStop", () => {
  it("drops one trailing full stop so a quoted sentence is not ended twice", () => {
    expect(trimStop("Gmail answered 429.")).toBe("Gmail answered 429");
    expect(trimStop("Gmail answered 429")).toBe("Gmail answered 429");
    expect(trimStop("  spaced. ")).toBe("spaced");
  });
});

/* ------------------------------------- pinned 2026-09-18 (tester pass) -- */

describe("stateOf precedence, as one table", () => {
  // Every problem at once, then take them away in rank order: each step must
  // surface the next one down, so no two states can ever swap places unseen.
  const offGmail = { connected: false, address: null, connected_at: null };
  const noSheet = { id: null, url: null, title: null, check: null, checked_at: null };
  const badSheet = { ...mk().sheet, check: "not_shared" as const };
  const notYours = { ...mk().sheet, check: "not_yours" as const };
  const mrSheet = { ...mk().sheet, check: "mr_source" as const };
  const failedRead = { at: before(3), ok: false, messages_read: null, error: "Gmail answered 429." };
  const noRead = { at: null, ok: null, messages_read: null, error: null };
  const running = { state: "running" as const, done: 10, total: 100 };

  const rows: Array<[string, Partial<InboxStatus>, { afterDisconnect?: boolean }, string]> = [
    ["everything wrong, not enabled", { enabled: false, gmail: offGmail, sheet: noSheet, last_poll: failedRead, backfill: running }, { afterDisconnect: true }, "off"],
    ["enabled, not connected, after a disconnect", { gmail: offGmail, sheet: badSheet, last_poll: failedRead, backfill: running }, { afterDisconnect: true }, "disconnected"],
    ["enabled, not connected", { gmail: offGmail, sheet: badSheet, last_poll: failedRead, backfill: running }, {}, "first_run"],
    ["connected, no sheet, a failed read on record", { sheet: noSheet, last_poll: failedRead, backfill: running }, {}, "no_sheet"],
    ["connected, bad sheet, a failed read on record", { sheet: badSheet, last_poll: failedRead, backfill: running }, {}, "sheet_bad"],
    ["connected, not-yours sheet, a failed read on record", { sheet: notYours, last_poll: failedRead, backfill: running }, {}, "sheet_bad"],
    ["connected, MR sheet, a failed read on record", { sheet: mrSheet, last_poll: failedRead, backfill: running }, {}, "sheet_bad"],
    ["not connected, MR sheet, after a disconnect", { gmail: offGmail, sheet: mrSheet }, { afterDisconnect: true }, "disconnected"],
    ["not enabled, not-yours sheet", { enabled: false, sheet: notYours }, {}, "off"],
    ["good sheet, failed read, backfill running", { last_poll: failedRead, backfill: running }, {}, "read_failed"],
    ["good sheet, backfill running, nothing read yet", { last_poll: noRead, backfill: running }, {}, "backfilling"],
    ["good sheet, not started, nothing read yet", { last_poll: noRead, backfill: { state: "not_started", done: 0, total: null } }, {}, "waiting"],
    ["good sheet, backfill done, a good read", {}, {}, "healthy"],
  ];

  it.each(rows)("%s → %s", (_label, over, opts, want) => {
    expect(stateOf(mk(over), opts)).toBe(want);
  });

  it("a failed read with no time on record is still a failed read", () => {
    expect(stateOf(mk({ last_poll: { at: null, ok: false, messages_read: null, error: "x" } }))).toBe("read_failed");
  });

  it("an unknown (null) read outcome is not a failure", () => {
    expect(stateOf(mk({ last_poll: { at: before(3), ok: null, messages_read: 0, error: null } }))).toBe("healthy");
  });
});

describe("readReturn edge cases", () => {
  it("reports both flags when Google's return carries both, so the error is never dropped", () => {
    expect(readReturn("#/w/inbox?connected=1&error=Access%20denied.")).toEqual({
      connected: true, error: "Access denied.",
    });
    expect(readReturn("#/w/inbox?error=Access%20denied.&connected=1")).toEqual({
      connected: true, error: "Access denied.",
    });
  });

  it("counts only connected=1 as a success", () => {
    expect(readReturn("#/w/inbox?connected=true").connected).toBe(false);
    expect(readReturn("#/w/inbox?connected=0").connected).toBe(false);
    expect(readReturn("#/w/inbox?connected=").connected).toBe(false);
  });

  it("treats a whitespace-only error as no error, and keeps a real one verbatim", () => {
    expect(readReturn("#/w/inbox?error=%20%20").error).toBeNull();
    expect(readReturn("#/w/inbox?error=a%26b%3Dc").error).toBe("a&b=c");
  });

  it("takes the first error when the query repeats it", () => {
    expect(readReturn("#/w/inbox?error=first&error=second").error).toBe("first");
  });
});

describe("minutesToGo at its boundaries", () => {
  it.each([
    [0, 0, 5],       // nothing known left, still running: one read
    [0, 1, 5],
    [0, 200, 5],     // exactly one read
    [0, 201, 10],    // one message over tips into a second read
    [0, 400, 10],
    [0, 401, 15],
    [199, 400, 10],  // 201 left
    [200, 400, 5],   // 200 left
  ])("done %i of %i -> %i minutes", (done, total, want) => {
    expect(minutesToGo(done, total)).toBe(want);
  });

  it("is a whole number of reads, never below one, and never grows as work is done", () => {
    for (let total = 0; total <= 1000; total += 37) {
      let previous = Infinity;
      for (let done = 0; done <= total + 50; done += 13) {
        const m = minutesToGo(done, total);
        expect(m % 5).toBe(0);
        expect(m).toBeGreaterThanOrEqual(5);
        expect(m).toBeLessThanOrEqual(previous);
        previous = m;
      }
    }
  });
});

describe("healthy headline with nothing to review", () => {
  it("does not explain an unreadable summary that did not happen", () => {
    // The commonest healthy payload: rows landing, nothing marked needs review.
    // The needs-review clause ("the summary could not be read, so the row
    // carries only the sender, subject and link") describes rows that exist
    // only when the count is above zero.
    const lede = head(mk({ needs_review: 0 })).lede;
    expect(lede).not.toContain("could not be read");
    expect(lede).not.toMatch(/\b(no|zero) messages are marked needs review\b/i);
  });
});

describe("healthy headline needs-review clause", () => {
  it("explains the unreadable summary only when the count is above zero", () => {
    expect(head(mk({ needs_review: 0 })).lede).toBe(
      "Your sheet is the dashboard: Status and Notes are yours to fill, and the Upcoming tab lists deadlines nearest first.",
    );
    expect(head(mk({ needs_review: 1 })).lede).toContain(
      "One message is marked needs review — the summary could not be read, so the row carries only the sender, subject and link.",
    );
  });
});

describe("disconnectNotice", () => {
  it("claims Google's permission is gone only when Google confirmed it", () => {
    expect(disconnectNotice({ google_revoked: true })).toEqual({
      text: "Disconnected. Your Google permission was removed, and your sheet was left as it is.",
      tone: "ok",
    });
  });

  it("says the hub's copy went but Google did not confirm, when false or missing", () => {
    const want = {
      text: "Disconnected, and your sheet was left as it is. This hub's copy of your Google permission was deleted, but Google did not confirm the permission itself was removed. To remove it yourself, open myaccount.google.com/permissions and remove access for this app.",
      tone: "warn",
    };
    expect(disconnectNotice({ google_revoked: false })).toEqual(want);
    // An older backend that does not send the field: never read as success.
    expect(disconnectNotice({})).toEqual(want);
  });
});

describe("OAuth error round trip", () => {
  it("a backend refusal sentence survives the page's encoding and the hash read intact", () => {
    // /oauth/google puts `e.message` (the backend's detail) through
    // encodeURIComponent; the workspace reads it back with readReturn and
    // quotes it in the toast.
    const detail =
      "You are signed in as vishal@legalsoft.com, but Google connected other+inbox@gmail.com — connect the Gmail account you signed in with. Nothing was stored.";
    const back = readReturn(`#/w/inbox?error=${encodeURIComponent(detail)}`);
    expect(back).toEqual({ connected: false, error: detail });
    expect(`Gmail was not connected — ${trimStop(back.error ?? "")}.`).toBe(`Gmail was not connected — ${detail}`);
  });
});

/* ============================================================ work tabs == */

/* The Work tabs band (a12 v2, S5). These pin which state a payload lands in,
 * every sentence the band says there (word for word from the UX spec), the
 * name rules, and the form's arithmetic. The payload's two new keys are read
 * with defaults throughout: an older backend sends neither. */

const SUGGESTIONS: InboxProfile["tabs"] = [
  { key: "k1", name: "Hiring", about: "Candidates, interviews and offers", conversations: 42 },
  { key: "k2", name: "Client billing", about: "Invoices and payment follow-ups", conversations: 31 },
  { key: "k3", name: "Vendor contracts", about: "Renewals and terms with suppliers", conversations: 18 },
];

const profile = (over: Partial<InboxProfile> = {}): InboxProfile => ({
  state: "ready",
  reason_code: null,
  seen: { conversations: 1834, days: 88, span_days: 90 },
  need: { conversations: 60, days: 14 },
  at: before(30),
  tabs: SUGGESTIONS,
  ...over,
});

const tab = (over: Partial<InboxTab> = {}): InboxTab => ({
  id: "t1", name: "Hiring", about: "Candidates, interviews and offers", source: "suggested",
  state: "ours", open: 12, your_move: 5, ...over,
});

const tabsOf = (over: Partial<InboxTabs> = {}): InboxTabs => ({
  items: [], answered_at: null, dismissed_at: null, reconnected_at: null, max_tabs: 7,
  reserved: [...DEFAULT_RESERVED], fixed: [], version: 0, ...over,
});

/** The healthy payload with work tabs on: the `tabs` key is present only
 *  then, and without it the band is never drawn. */
const on = (over: Partial<InboxStatus> = {}): InboxStatus => mk({ tabs: tabsOf(), ...over });

const band = (s: InboxStatus): WorkTabsBand | null => tabsBand(s, stateOf(s), NOW);
const kindOf = (s: InboxStatus) => band(s)?.kind ?? null;
/** Narrow to one kind or fail the test. */
function as<K extends WorkTabsBand["kind"]>(b: WorkTabsBand | null, kind: K): Extract<WorkTabsBand, { kind: K }> {
  expect(b?.kind).toBe(kind);
  return b as Extract<WorkTabsBand, { kind: K }>;
}

const sug = (key: string, name: string, conversations: number): Suggestion => ({ key, name, about: "", conversations });
const item = (over: Partial<TabItem> = {}): TabItem => ({
  id: "t1", name: "Hiring", about: "", state: "ours", open: 3, yourMove: 1, key: null, gid: null, createdAt: null, stateAt: null,
  ...over,
});

describe("work tabs: reading the payload with defaults", () => {
  it("is null for both keys from a backend that sends neither", () => {
    expect(readTabs(mk())).toEqual({ profile: null, tabs: null });
  });

  it("gives every missing or malformed field its default", () => {
    const s = mk({
      profile: { state: "ready", tabs: [{ key: "", name: "x" }, { key: "k", name: "  Ok  " }, null] } as unknown as InboxProfile,
      tabs: { items: [{ id: "a", name: "A", state: "weird" }, { id: "", name: "B", state: "ours" }], max_tabs: 0, reserved: [] } as unknown as InboxTabs,
    });
    const r = readTabs(s);
    expect(r.profile?.suggestions).toEqual([{ key: "k", name: "Ok", about: "", conversations: 0 }]);
    expect(r.profile?.seen).toBeNull();
    expect(r.profile?.need).toBeNull();
    expect(r.profile?.suggestLeft).toBeNull();
    expect(r.tabs?.items.map((t) => [t.id, t.state])).toEqual([["a", null]]);
    expect(r.tabs?.max).toBe(7);
    expect(r.tabs?.reserved).toEqual(DEFAULT_RESERVED);
    expect(r.tabs?.fixedLive).toEqual([]);
    expect(r.tabs?.routing).toBeNull();
  });

  it("reads the fixed tabs as the plain names the server sends", () => {
    expect(readTabs(mk({ tabs: tabsOf({ fixed: ["Act within 3 days", " Long-term "] }) })).tabs?.fixedLive)
      .toEqual(["Act within 3 days", "Long-term"]);
    // The screen spec's draft object form still counts only when live.
    const drafted = [{ name: "Act within 3 days", state: "live" }, { name: "Long-term", state: "pending" }];
    expect(readTabs(mk({ tabs: { ...tabsOf(), fixed: drafted as unknown as string[] } })).tabs?.fixedLive)
      .toEqual(["Act within 3 days"]);
  });

  it("reads the list's version, 0 when absent or malformed", () => {
    expect(readTabs(mk({ tabs: tabsOf({ version: 3 }) })).tabs?.version).toBe(3);
    expect(readTabs(mk({ tabs: { items: [] } })).tabs?.version).toBe(0);
    expect(readTabs(mk({ tabs: { items: [], version: -2 } })).tabs?.version).toBe(0);
  });

  it("reads when a tab's state last changed", () => {
    const r = readTabs(mk({ tabs: tabsOf({ items: [tab({ state_at: before(20), created_at: before(9000) })] }) }));
    expect(r.tabs?.items[0].stateAt).toBe(Date.parse(before(20)));
    expect(r.tabs?.items[0].createdAt).toBe(Date.parse(before(9000)));
  });
});

describe("work tabs: when the band is drawn at all", () => {
  it("draws nothing for an older backend: neither profile nor tabs", () => {
    expect(band(mk())).toBeNull();
  });

  it("draws nothing while the headline names a more basic fix", () => {
    const p = { profile: profile(), tabs: tabsOf() };
    const off = { connected: false, address: null, connected_at: null };
    expect(band(mk({ ...p, enabled: false }))).toBeNull();
    expect(band(mk({ ...p, gmail: off }))).toBeNull();
    expect(tabsBand(mk({ ...p, gmail: off }), "disconnected", NOW)).toBeNull();
    expect(band(mk({ ...p, sheet: { id: null, url: null, title: null, check: null, checked_at: null } }))).toBeNull();
    expect(band(mk({ ...p, sheet: { ...mk().sheet, check: "not_shared" } }))).toBeNull();
  });

  it("draws nothing without a `tabs` key: work tabs are not on for this account", () => {
    // The shipped contract sends no `tabs` key when the feature is off, even
    // though `profile` is there.
    expect(band(mk({ profile: profile() }))).toBeNull();
    expect(band(mk({ profile: profile({ state: "off", suggest_left: null }) }))).toBeNull();
    expect(kindOf(on({ profile: profile() }))).toBe("ready");
  });

  it("draws nothing when the feature is off for this account, tabs or not", () => {
    expect(band(on({ profile: profile({ state: "off" }), tabs: tabsOf({ items: [tab()] }) }))).toBeNull();
  });

  it("is drawn while the pipe is running, backfilling, waiting, paused or failing", () => {
    const p = { profile: profile() };
    expect(kindOf(on(p))).toBe("ready");
    expect(kindOf(on({ ...p, backfill: { state: "running", done: 10, total: 100 } }))).toBe("ready");
    expect(kindOf(on({ ...p, last_poll: { at: null, ok: null, messages_read: null, error: null } }))).toBe("ready");
    expect(kindOf(on({ ...p, last_poll: { at: before(3), ok: false, messages_read: null, error: "x" } }))).toBe("ready");
  });
});

describe("work tabs: 5.1 reading the mailbox", () => {
  it("(a) says how far the first read is, from the backfill's own numbers", () => {
    const b = as(band(on({ profile: profile({ state: "waiting" }), backfill: { state: "running", done: 1200, total: 4800 } })), "reading");
    expect(b.story).toBe("Suggestions come after the first read of your mail.");
    expect(b.body).toBe("1,200 of 4,800 messages read. When that finishes, the agent works out your kinds of work and shows them here.");
    expect(b.fixed).toBeNull();
  });

  it("(a) without a total says how many so far", () => {
    const b = as(band(on({ profile: profile({ state: "waiting" }), backfill: { state: "running", done: 400, total: null } })), "reading");
    expect(b.body).toBe("400 messages read so far. When that finishes, the agent works out your kinds of work and shows them here.");
  });

  it("(a) names the always-on tabs only once the server says they are in the sheet", () => {
    const fixed = ["Act within 3 days", "Long-term"];
    const b = as(band(on({ profile: profile({ state: "waiting" }), tabs: tabsOf({ fixed }) })), "reading");
    expect(b.fixed).toBe("Always on: Act within 3 days and Long-term. These are already in your sheet.");
  });

  it("(b) is one calm sentence while suggestions are worked out, with no number", () => {
    const b = as(band(on({ profile: profile({ state: "requested" }) })), "working");
    expect(b.story).toBe(TABS_WORKING_STORY);
    expect(b.body).toBe(TABS_WORKING_BODY);
    expect(b.body).not.toMatch(/%/);
    // `reading` is never sent; an unknown state says nothing rather than guess.
    expect(band(on({ profile: { state: "reading" } as unknown as InboxProfile }))).toBeNull();
  });
});

describe("work tabs: 5.2 suggestions ready", () => {
  it("says what was read, then the question's own lines", () => {
    const b = as(band(on({ profile: profile() })), "ready");
    expect(b.story).toBe("The agent read your last 90 days of mail: 1,834 conversations. Most of your work falls into these kinds.");
    expect(b.second).toBe(TABS_READY_SECOND);
    expect(b.rest).toBe(TABS_READY_REST);
    expect(b.stale).toBeNull();
    expect(b.suggestions.map((x) => x.name)).toEqual(["Hiring", "Client billing", "Vendor contracts"]);
    expect(b.canSuggest).toBe(true);
  });

  it("without span_days, says it read from the recent mail", () => {
    const b = as(band(on({ profile: profile({ seen: { conversations: 240, days: 30 } }) })), "ready");
    expect(b.story).toBe("The agent read 240 conversations from your recent mail. Most of your work falls into these kinds.");
  });

  it("dates suggestions older than 30 days", () => {
    const b = as(band(on({ profile: profile({ at: "2026-08-10T09:00:00Z" }) })), "ready");
    expect(b.stale).toBe("Suggested on 10 August.");
    const fresh = as(band(on({ profile: profile({ at: "2026-08-25T09:00:00Z" }) })), "ready");
    expect(fresh.stale).toBeNull();
  });

  it("says the always-on line in the singular for one live fixed tab, and omits it for none", () => {
    expect(alwaysOnLine(["Act within 3 days"])).toBe("Always on: Act within 3 days. It is already in your sheet.");
    expect(alwaysOnLine([])).toBeNull();
    expect(alwaysOnLine(["Act within 3 days", "Long-term"], true)).toBe("Always on: Act within 3 days and Long-term.");
  });

  it("a ready profile with no suggestions is said as no clear kinds, never as an empty list", () => {
    expect(kindOf(on({ profile: profile({ tabs: [] }) }))).toBe("no_groups");
  });
});

describe("work tabs: 5.11 / 5.12 not enough, told apart", () => {
  it("few conversations: the numbers seen and the payload's own thresholds", () => {
    const b = as(band(on({
      profile: profile({ state: "not_enough", reason_code: "few_conversations", seen: { conversations: 23, days: 6 }, need: { conversations: 80, days: 20 } }),
    })), "few");
    expect(b.story).toBe("Not enough mail yet to tell your kinds of work apart.");
    expect(b.body).toBe("So far the agent has seen 23 conversations over 6 days. It suggests tabs once it has seen about 80 conversations over at least 20 days, and it does that on its own.");
    expect(b.note).toBe("Newsletters and automated alerts are not counted.");
    expect(b.add).toBe("You can add a tab of your own now.");
  });

  it("few conversations: singulars", () => {
    const b = as(band(on({
      profile: profile({ state: "not_enough", reason_code: "few_conversations", seen: { conversations: 1, days: 1 } }),
    })), "few");
    expect(b.body).toMatch(/^So far the agent has seen 1 conversation over 1 day\. /);
  });

  it("no clear groups: never 'not enough mail', for 1,834 conversations", () => {
    const b = as(band(on({ profile: profile({ state: "not_enough", reason_code: "no_clear_groups" }) })), "no_groups");
    expect(b.story).toBe("No clear kinds of work to suggest.");
    expect(b.body).toBe("The agent read 1,834 conversations from your last 90 days and did not find groups distinct enough to make into tabs. It does not guess.");
    expect(b.add).toBe("You can add tabs of your own, or ask again once more mail has come in.");
    expect(`${b.story} ${b.body}`).not.toMatch(/not enough/i);
  });

  it("with no reason code, the numbers decide which it is", () => {
    expect(kindOf(on({ profile: profile({ state: "not_enough" }) }))).toBe("no_groups");
    expect(kindOf(on({ profile: profile({ state: "not_enough", seen: { conversations: 20, days: 4 } }) }))).toBe("few");
  });
});

describe("work tabs: 5.13 could not suggest", () => {
  const un = (over: Partial<InboxProfile>, s: Partial<InboxStatus> = {}) =>
    as(band(on({ profile: profile({ state: "unavailable", ...over }), ...s })), "unavailable");
  const TAIL = " Nothing else is affected: your mail is still read and your sheet is still updated.";

  it("gives each reason its sentence", () => {
    expect(un({ reason_code: "no_time" }).body).toBe(`It ran out of time on this read.${TAIL}`);
    expect(un({ reason_code: "bad_answer" }).body).toBe(`The answer it got back did not pass its own checks, so nothing is shown.${TAIL}`);
    // The server's sentence, trimmed, with exactly one full stop.
    expect(un({ reason_code: "error", reason: "  Sheets refused the call. " }).body).toBe(`Sheets refused the call.${TAIL}`);
    expect(un({ reason_code: "error", reason: "Sheets refused the call" }).body).toBe(`Sheets refused the call.${TAIL}`);
    expect(un({ reason_code: "error", reason: "" }).body).toBe(`No reason was recorded.${TAIL}`);
    expect(un({ reason_code: null }).body).toBe(`No reason was recorded.${TAIL}`);
    expect(un({}).story).toBe("The agent could not suggest tabs this time.");
  });

  it("for a paused AI service drops 'your mail is still read', which would be false", () => {
    const want = "The AI service isn't accepting requests right now. The agent asks again on its own when it is back.";
    expect(un({ reason_code: "model_paused" }).body).toBe(want);
    // And whenever the global breaker holds the inbox, whatever the code says.
    const paused = { model_breaker: { open: true, open_until: null, reason: null, since: before(10), status: 402 } };
    expect(un({ reason_code: "no_time" }, paused).body).toBe(want);
  });

  it("offers Try again until the day's asks are used up", () => {
    expect(un({}).canSuggest).toBe(true);
    expect(un({ suggest_left: 2 }).canSuggest).toBe(true);
    expect(un({ suggest_left: 0 }).canSuggest).toBe(false);
  });
});

describe("work tabs: 5.8 declined", () => {
  const dismissed = { dismissed_at: before(5) };

  it("keeps the suggestions and says how many", () => {
    expect(as(band(on({ profile: profile(), tabs: tabsOf(dismissed) })), "declined")).toEqual({
      kind: "declined", action: "see", line: "No work tabs. The agent's 3 suggestions are kept in case you want them.",
    });
    expect(as(band(on({ profile: profile({ tabs: SUGGESTIONS!.slice(0, 1) }), tabs: tabsOf(dismissed) })), "declined")).toEqual({
      kind: "declined", action: "see", line: "No work tabs. The agent's suggestion is kept in case you want it.",
    });
    expect(as(band(on({ profile: profile({ state: "not_enough", tabs: [] }), tabs: tabsOf(dismissed) })), "declined")).toEqual({
      kind: "declined", action: "add", line: "No work tabs. You can add one whenever you like.",
    });
  });

  it("a decline from before a reconnect does not count: the question is asked again", () => {
    const s = mk({ profile: profile(), tabs: tabsOf({ dismissed_at: before(600), reconnected_at: before(60) }) });
    expect(kindOf(s)).toBe("ready");
  });
});

describe("work tabs: after a reconnect", () => {
  const items = [tab(), tab({ id: "t2", name: "Client billing", about: "Invoices", state: "filling", open: null, your_move: null })];

  it("asks to keep or change the tabs she has, without re-proposing", () => {
    const s = mk({ profile: profile({ state: "requested" }), tabs: tabsOf({ items, answered_at: before(9000), reconnected_at: before(20) }) });
    const b = as(band(s), "reconnect");
    expect(b.story).toBe("Gmail is connected again. Your work tabs are kept as they were.");
    expect(b.ask).toBe("Shall the agent go on filling these 2 tabs, or do you want to change them?");
    expect(b.rows.map((r) => [r.name, r.about, r.right, r.tag])).toEqual([
      ["Hiring", "Candidates, interviews and offers", null, null],
      ["Client billing", "Invoices", null, null],
    ]);
    expect(b.keepToast).toBe("Saved. The agent goes on filling your work tabs.");
  });

  it("in the singular for one tab, and leaves out tabs she turned off or deleted", () => {
    const s = mk({ tabs: tabsOf({ items: [tab(), tab({ id: "t9", name: "Old", state: "off" })], reconnected_at: before(20) }) });
    const b = as(band(s), "reconnect");
    expect(b.ask).toBe("Shall the agent go on filling this tab, or do you want to change it?");
    expect(b.rows.map((r) => r.name)).toEqual(["Hiring"]);
    expect(b.keepToast).toBe("Saved. The agent goes on filling your work tab.");
  });

  it("is answered once she saves or keeps after the reconnect", () => {
    const s = mk({ tabs: tabsOf({ items, reconnected_at: before(20), answered_at: before(5) }) });
    expect(kindOf(s)).toBe("list");
  });
});

describe("work tabs: 5.7 the confirmed list", () => {
  it("says the tabs are being made while any is pending", () => {
    const b = as(band(mk({ tabs: tabsOf({ items: [tab({ state: "being_made" }), tab({ id: "t2", state: "ours" })], answered_at: before(1) }) })), "list");
    expect(b.story).toBe("Saved. The agent adds these to your sheet at its next read, within 5 minutes, then fills them.");
  });

  it("then how many it keeps up to date, with the sorting progress when sent", () => {
    const one = as(band(mk({ tabs: tabsOf({ items: [tab()] }) })), "list");
    expect(one.story).toBe("The agent keeps 1 work tab up to date in your sheet.");
    const two = as(band(mk({
      tabs: tabsOf({ items: [tab(), tab({ id: "t2", state: "filling" }), tab({ id: "t3", state: "off" })], routing: { done: 140, total: 600 } }),
    })), "list");
    expect(two.story).toBe("The agent keeps 2 work tabs up to date in your sheet. Sorting your open conversations into them: 140 of 600.");
    const sorted = as(band(mk({ tabs: tabsOf({ items: [tab()], routing: { done: 600, total: 600 } }) })), "list");
    expect(sorted.story).toBe("The agent keeps 1 work tab up to date in your sheet.");
  });

  it("ends with the short always-on line", () => {
    const b = as(band(mk({ tabs: tabsOf({ items: [tab()], fixed: ["Act within 3 days", "Long-term"] }) })), "list");
    expect(b.fixed).toBe("Always on: Act within 3 days and Long-term.");
  });

  it("counts new suggestions only when they are newer than her last answer", () => {
    const items = [tab({ key: "k1" })];
    const newer = as(band(on({ profile: profile({ at: before(5) }), tabs: tabsOf({ items, answered_at: before(60) }) })), "list");
    expect(newer.fresh).toBe(2);
    const older = as(band(on({ profile: profile({ at: before(90) }), tabs: tabsOf({ items, answered_at: before(60) }) })), "list");
    expect(older.fresh).toBe(0);
    const working = as(band(on({ profile: profile({ state: "requested" }), tabs: tabsOf({ items }) })), "list");
    expect(working.working).toBe(true);
  });

  it("draws each tab state in words, never colour alone", () => {
    const url = "https://docs.google.com/spreadsheets/d/1AbC/edit#gid=0";
    expect(tabLine(item({ state: "being_made", stateAt: Date.parse(before(5)) }), url, NOW))
      .toMatchObject({ tag: "Being made", note: null, href: null, action: null });
    expect(tabLine(item({ state: "being_made", stateAt: Date.parse(before(16)) }), url, NOW).note)
      .toBe("Taking longer than usual. The agent tries again at every read.");
    // Counted from the last state change, not creation: a tab turned back on
    // was created long ago and is not late.
    expect(tabLine(item({ state: "being_made", createdAt: Date.parse(before(9000)), stateAt: Date.parse(before(2)) }), url, NOW).note)
      .toBeNull();
    expect(tabLine(item({ state: "failed" }), url, NOW))
      .toMatchObject({ tag: "Being made", note: "Taking longer than usual. The agent tries again at every read." });
    expect(tabLine(item({ state: "filling", gid: 42 }), url, NOW))
      .toMatchObject({ right: "Filling in", href: "https://docs.google.com/spreadsheets/d/1AbC/edit#gid=42" });
    expect(tabLine(item({ state: "ours", open: 12, yourMove: 5, gid: 7 }), url, NOW))
      .toMatchObject({ right: "12 open · 5 need you", href: "https://docs.google.com/spreadsheets/d/1AbC/edit#gid=7" });
    // No gid, no link: a link to the sheet would not open that tab.
    expect(tabLine(item({ state: "ours" }), url, NOW).href).toBeNull();
    expect(tabLine(item({ state: "ours", open: null }), url, NOW).right).toBe("Filling in");
    expect(tabLine(item({ state: "off" }), url, NOW)).toMatchObject({ tag: "Off", muted: true });
    expect(tabLine(item({ state: "deleted" }), url, NOW)).toMatchObject({
      tag: "Deleted in your sheet", muted: true, action: "bring_back",
      note: "You deleted this tab in your sheet, so the agent stopped filling it.",
    });
    expect(tabLine(item({ state: "claimed", name: "Billing" }), url, NOW)).toMatchObject({
      tag: "Name already used", action: "rename",
      note: "Your sheet already has a tab named “Billing” that the agent did not make, so it did not add this one.",
    });
    expect(tabLine(item({ state: null }), url, NOW)).toMatchObject({ tag: null, right: null, note: null });
  });

  it("words the counts", () => {
    expect(tabCounts(12, 5)).toBe("12 open · 5 need you");
    expect(tabCounts(12, 1)).toBe("12 open · 1 needs you");
    expect(tabCounts(12, 0)).toBe("12 open");
    expect(tabCounts(12, null)).toBe("12 open");
    expect(tabCounts(0, 0)).toBe("Nothing open");
    expect(tabCounts(1200, 30)).toBe("1,200 open · 30 need you");
  });
});

describe("work tabs: names", () => {
  const ctx = { others: [] as string[], reserved: DEFAULT_RESERVED };
  const say = (name: string, c = ctx) => nameProblem(name, c)?.text ?? null;

  it("cleans before checking: line breaks, control and direction characters, runs of spaces", () => {
    expect(cleanTabText("  Client \n\n billing\t ")).toBe("Client billing");
    expect(cleanTabText("Hir\u0007ing\u202E")).toBe("Hiring");
    expect(say("  Hiring  ")).toBeNull();
  });

  it("gives each rule its exact sentence", () => {
    expect(say("   ")).toBe("Give this tab a name.");
    expect(say("H")).toBe("Use at least 2 characters.");
    expect(say("Hi")).toBeNull();
    expect(say("a".repeat(30))).toBeNull();
    expect(say("a".repeat(31))).toBe("Keep the name to 30 characters. This one has 31.");
    expect(say("Client/billing")).toBe("A tab name can't use \\ / ? * [ ] or a colon.");
    for (const c of ["\\", "?", "*", "[", "]", ":"]) expect(say(`Bill${c}ing`)).toBe("A tab name can't use \\ / ? * [ ] or a colon.");
    for (const c of ["=", "+", "-", "@", "'"]) expect(say(`${c}Billing`)).toBe("Start the name with a letter or a number.");
  });

  it("counts characters as people do, not UTF-16 units", () => {
    expect(say("😀".repeat(30))).toBeNull();
    expect(say("😀".repeat(31))).toBe("Keep the name to 30 characters. This one has 31.");
  });

  it("refuses the agent's own tabs, case ignored, from the payload's list", () => {
    expect(say("long-TERM")).toBe("“Long-term” is one of the agent's own tabs. Choose another name.");
    expect(say("Finance")).toBeNull();
    expect(say("Finance", { others: [], reserved: ["Finance"] })).toBe("“Finance” is one of the agent's own tabs. Choose another name.");
  });

  it("refuses a repeated name, case and spacing ignored", () => {
    expect(say("client  BILLING", { others: ["Client billing"], reserved: DEFAULT_RESERVED }))
      .toBe("Two tabs can't share a name. “client BILLING” is already in this list.");
  });

  it("words the server-only rules", () => {
    expect(tabErrorText("used_in_sheet", { name: "Billing" }))
      .toBe("Your sheet already has a tab named “Billing”. Choose another name, or rename that tab in your sheet.");
    expect(tabErrorText("too_many", { max: 7 })).toBe("7 work tabs is the most the agent keeps. Untick one to add another.");
    expect(tabErrorText("about_too_long", { n: 121 })).toBe("Keep the description to 120 characters. This one has 121.");
  });

  it("lists names the way the band says them", () => {
    expect(listNames(["A"])).toBe("A");
    expect(listNames(["A", "B"])).toBe("A and B");
    expect(listNames(["A", "B", "C"])).toBe("A, B and C");
  });
});

describe("work tabs: the form", () => {
  const five = [sug("a", "A1", 5), sug("b", "B1", 50), sug("c", "C1", 20), sug("d", "D1", 40), sug("e", "E1", 30)];

  it("ticks every suggestion, or only the largest when there are more than the cap", () => {
    expect(newTabForm(five, 7).rows.every((r) => r.on)).toBe(true);
    const capped = newTabForm(five, 3);
    expect(capped.rows.filter((r) => r.on).map((r) => r.name)).toEqual(["B1", "D1", "E1"]);
    // The agent's order is kept on screen.
    expect(capped.rows.map((r) => r.name)).toEqual(["A1", "B1", "C1", "D1", "E1"]);
  });

  it("refuses a tick past the cap, and an unticked row drops its error", () => {
    let f = newTabForm(five, 3);
    expect(tickRow(f, "s0", true, 3)).toBe(f);
    f = { ...f, errors: { s1: { name: "x" } } };
    const off = tickRow(f, "s1", false, 3);
    expect(off.errors.s1).toBeUndefined();
    expect(tickRow(off, "s0", true, 3).rows[0].on).toBe(true);
  });

  it("clears an error as soon as its field changes, and only that field's", () => {
    const f: TabForm = { mode: "new", version: 0, rows: newTabForm(five, 7).rows, errors: { s0: { name: "n", about: "a" } } };
    expect(renameRow(f, "s0", "A2").errors.s0).toEqual({ about: "a" });
    expect(describeRow(f, "s0", "x").errors.s0).toEqual({ name: "n" });
  });

  it("adds a ticked empty row of her own, refused at the cap; only that kind can be removed", () => {
    const f = newTabForm(five.slice(0, 2), 3);
    const { form, rid } = addOwnRow(f, 3);
    expect(rid).toBe("o0");
    expect(form.rows[2]).toMatchObject({ origin: "own", name: "", on: true });
    expect(addOwnRow(form, 3).rid).toBeNull();
    expect(removeRow(form, "o0").rows).toHaveLength(2);
    expect(removeRow(form, "s0")).toBe(form);
  });

  it("checks ticked rows only, and marks the later of two equal names", () => {
    let f = newTabForm([sug("a", "Billing", 9), sug("b", "billing", 8), sug("c", "Inbox", 7), sug("d", "", 6)], 7);
    f = tickRow(f, "s3", false, 7);
    const checked = checkForm(f, DEFAULT_RESERVED, 7);
    expect(checked.errors.s0).toBeUndefined();
    expect(checked.errors.s1?.name).toBe("Two tabs can't share a name. “billing” is already in this list.");
    expect(checked.errors.s2?.name).toBe("“Inbox” is one of the agent's own tabs. Choose another name.");
    expect(checked.errors.s3).toBeUndefined();
    expect(firstError(checked)).toEqual({ rid: "s1", field: "name" });
  });

  it("checks one field on leaving it against every other ticked row", () => {
    const f = newTabForm([sug("a", "Billing", 9), sug("b", "Billing", 8)], 7);
    expect(checkRow(f, "s0", DEFAULT_RESERVED).errors.s0?.name).toMatch(/^Two tabs can't share a name\./);
  });

  it("checks a description of her own, and puts the about error after the name's", () => {
    const { form, rid } = addOwnRow(newTabForm([], 7), 7);
    const f = describeRow(renameRow(form, rid!, "Finance"), rid!, "x".repeat(121));
    const checked = checkForm(f, DEFAULT_RESERVED, 7);
    expect(checked.errors.o0).toEqual({ about: "Keep the description to 120 characters. This one has 121." });
    expect(firstError(checked)).toEqual({ rid: "o0", field: "about" });
  });

  it("says the count line, and blocks the primary when nothing is ticked", () => {
    const f = newTabForm(five.slice(0, 3), 7);
    expect(countLine(f, 7)).toEqual({ text: "3 tabs will be added to your sheet.", blocked: false, limit: false });
    const one = tickRow(tickRow(f, "s0", false, 7), "s1", false, 7);
    expect(countLine(one, 7)?.text).toBe("1 tab will be added to your sheet.");
    const none = tickRow(one, "s2", false, 7);
    expect(countLine(none, 7)).toEqual({ text: "No tab is ticked. Tick at least one, or choose Not now.", blocked: true, limit: false });
    expect(countLine(f, 3)).toEqual({ text: "3 work tabs is the most the agent keeps. Untick one to add another.", blocked: false, limit: true });
  });

  it("in Edit tabs: every tab a row, then the suggestions not yet tabs, unticked", () => {
    const items = [item({ id: "x", name: "Hiring", key: "k1" }), item({ id: "y", name: "Old", state: "off" }), item({ id: "z", name: "Gone", state: "deleted" })];
    const f = editTabForm(items, readTabs(mk({ profile: profile() })).profile!.suggestions);
    expect(f.rows.map((r) => [r.origin, r.name, r.on])).toEqual([
      ["tab", "Hiring", true], ["tab", "Old", false], ["tab", "Gone", false],
      ["suggestion", "Client billing", false], ["suggestion", "Vendor contracts", false],
    ]);
    expect(rowSide(f.rows[0])).toBe("3 open · 1 needs you");
    expect(rowSide(f.rows[1])).toBe("Off");
    expect(rowSide(f.rows[3])).toBe("31 conversations");
    expect(countLine(f, 7)).toEqual({ text: "No changes yet.", blocked: true, limit: false });
    expect(isDirty(f)).toBe(false);
    expect(countLine(tickRow(f, "s0", true, 7), 7)).toBeNull();
  });

  it("in Edit tabs: notes what each change does", () => {
    const items = [item({ id: "x", name: "Hiring" }), item({ id: "y", name: "Old", state: "off" }), item({ id: "z", name: "Gone", state: "deleted" })];
    let f = editTabForm(items, []);
    f = tickRow(f, "t0", false, 7);
    expect(rowNote(f.rows[0])).toBe("The agent will stop updating this tab. It stays in your sheet until you delete it there.");
    f = tickRow(f, "t1", true, 7);
    expect(rowNote(f.rows[1])).toBe("The agent will keep this tab up to date again.");
    f = tickRow(f, "t2", true, 7);
    expect(rowNote(f.rows[2])).toBe("The agent will add this tab again, filled from your mail.");
    const renamed = renameRow(editTabForm(items, []), "t0", "Recruiting");
    expect(rowNote(renamed.rows[0])).toBe("The tab is renamed in your sheet too.");
    expect(isDirty(renamed)).toBe(true);
    expect(rowNote(editTabForm(items, []).rows[0])).toBeNull();
  });

  it("names each checkbox for the current name, never for a sample subject", () => {
    const f = editTabForm([item({ name: "Hiring" })], [sug("k", "Billing", 3)]);
    expect(tickLabel(f.rows[0], "edit")).toBe("Keep the Hiring tab");
    expect(tickLabel(f.rows[1], "edit")).toBe("Make a tab for Billing");
    expect(tickLabel(renameRow(f, "s0", "  Client  billing ").rows[1], "new")).toBe("Make a tab for Client billing");
    const own = addOwnRow(newTabForm([], 7), 7).form.rows[0];
    expect(tickLabel(own, "new")).toBe("Make a tab for your new tab");
    expect(rowSide(own)).toBe("Yours");
  });

  it("adds suggestions that arrive while the form is open, unticked, keeping what she typed", () => {
    const f = renameRow(newTabForm([sug("a", "Billing", 9)], 7), "s0", "Invoices");
    const more = [sug("a", "Billing", 9), sug("b", "Hiring", 4)];
    expect(freshForForm(f, more)).toBe(1);
    const next = appendSuggestions(f, more);
    expect(next.rows.map((r) => [r.name, r.on])).toEqual([["Invoices", true], ["Hiring", false]]);
    expect(appendSuggestions(next, more)).toBe(next);
  });

  it("sends the ticked rows, cleaned, in screen order: a tab by id, a suggestion by key, her own by neither", () => {
    let f = editTabForm([item({ id: "x", name: "Hiring", key: "k1", about: "People" })], [sug("k2", "Billing", 3)], 4);
    f = tickRow(renameRow(f, "s0", "  Client \n billing "), "s0", true, 7);
    const { form, rid } = addOwnRow(f, 7);
    f = describeRow(renameRow(form, rid!, "Finance"), rid!, "  Bank and tax  ");
    expect(choicesOf(f)).toEqual({
      items: [
        // `about: null` keeps the stored description; only her own tab sends one.
        { id: "x", key: null, name: "Hiring", about: null },
        { id: null, key: "k2", name: "Client billing", about: null },
        { id: null, key: null, name: "Finance", about: "Bank and tax" },
      ],
      rids: ["t0", "s0", "o0"],
    });
    const { form: blank, rid: r2 } = addOwnRow(newTabForm([], 7), 7);
    expect(choicesOf(renameRow(blank, r2!, "Travel")).items).toEqual([{ id: null, key: null, name: "Travel", about: null }]);
  });

  it("keeps the version the form opened with", () => {
    expect(newTabForm(five, 7, 3).version).toBe(3);
    expect(newTabForm(five, 7).version).toBe(0);
    expect(editTabForm([item()], [], 9).version).toBe(9);
    // Every edit carries it along.
    const f = newTabForm(five, 7, 5);
    expect(renameRow(tickRow(addOwnRow(f, 7).form, "s0", false, 7), "s1", "X").version).toBe(5);
    expect(checkForm(f, DEFAULT_RESERVED, 7).version).toBe(5);
  });

  it("keeps the list as it stands, plus one deleted tab brought back: by id, stored text kept", () => {
    const items = [item({ id: "a", name: "A", key: "k1", about: "x" }), item({ id: "b", name: "B", state: "off" }), item({ id: "c", name: "C", state: "deleted" })];
    expect(keptChoices(items)).toEqual([{ id: "a", key: null, name: "A", about: null }]);
    expect(keptChoices(items, "c").map((c) => c.id)).toEqual(["a", "c"]);
  });
});

describe("work tabs: the server's 422", () => {
  const f = tickRow(newTabForm([sug("a", "Billing", 9), sug("b", "Hiring", 8), sug("c", "Vendors", 7)], 7), "s1", false, 7);
  const { rids } = choicesOf(f);

  it("words an over-long description the server sent without a message, and puts too_many under the row past the cap", () => {
    const { form, rid } = addOwnRow(newTabForm([sug("a", "Billing", 9)], 7), 7);
    const own = describeRow(renameRow(form, rid!, "Finance"), rid!, "y".repeat(130));
    const laid = serverTabErrors({ errors: [{ index: 1, field: "about", code: "too_long" }] }, choicesOf(own).rids, own, 7);
    expect(laid?.form.errors.o0?.about).toBe("Keep the description to 120 characters. This one has 130.");
    const many = newTabForm(Array.from({ length: 8 }, (_, i) => sug(`k${i}`, `Kind ${i}`, 10 - i)), 8);
    const capped = serverTabErrors(
      { errors: [{ index: 7, field: "items", code: "too_many", message: "7 work tabs is the most the agent keeps. Untick one to add another." }] },
      choicesOf(many).rids, many, 7);
    expect(capped?.form.errors.s7?.name).toBe("7 work tabs is the most the agent keeps. Untick one to add another.");
  });

  it("puts each error under the row its index points at, in the server's words", () => {
    const body = { errors: [{ index: 1, field: "name", code: "used_in_sheet", message: "Your sheet already has a tab named “Vendors”. Choose another name, or rename that tab in your sheet." }] };
    const laid = serverTabErrors(body, rids, f, 7);
    expect(rids).toEqual(["s0", "s2"]);
    expect(laid?.form.errors.s2?.name).toBe(body.errors[0].message);
    expect(laid?.band).toBeNull();
  });

  it("reads the list inside a FastAPI `detail` too, and words a code it got no message for", () => {
    const laid = serverTabErrors({ detail: { errors: [{ index: 0, field: "name", code: "in_sheet" }] } }, rids, f, 7);
    expect(laid?.form.errors.s0?.name).toBe("Your sheet already has a tab named “Billing”. Choose another name, or rename that tab in your sheet.");
  });

  it("an error with no row becomes the band's line; a body with no list is not a row error", () => {
    const laid = serverTabErrors({ errors: [{ code: "too_many", message: "7 work tabs is the most the agent keeps. Untick one to add another." }] }, rids, f, 7);
    expect(laid?.band).toBe("7 work tabs is the most the agent keeps. Untick one to add another.");
    expect(serverTabErrors({ detail: [{ loc: ["body"], msg: "x" }] }, rids, f, 7)).toBeNull();
    expect(serverTabErrors({}, rids, f, 7)).toBeNull();
  });

  it("says what failed when nothing came back", () => {
    expect(tabsNothingSaved("the server did not answer")).toBe("Nothing was saved — the server did not answer.");
    expect(tabsNothingSaved("")).toBe("Nothing was saved — the server did not answer.");
  });
});

describe("work tabs: sample subjects", () => {
  it("are quoted, cut to 60 characters, at most three, and cleaned", () => {
    const long = "R".repeat(80);
    expect(exampleLine(["Offer letter for Priya", `Interview\u202E moved\nto Friday`, long, "fourth"]))
      .toBe(`For example: “Offer letter for Priya”, “Interview moved to Friday”, “${"R".repeat(59)}…”`);
  });

  it("show nothing for no samples or a malformed answer", () => {
    expect(exampleLine([])).toBeNull();
    expect(exampleLine(["", "   "])).toBeNull();
    expect(exampleLine(undefined)).toBeNull();
    expect(exampleLine("Press Make these tabs")).toBeNull();
  });

  it("are never part of the status the band reads", () => {
    // The contract keeps them out of the status payload; a stray field there
    // is not read into anything the band draws.
    const s = on({ profile: profile({ tabs: [{ ...SUGGESTIONS![0], sample_subjects: ["secret"] } as never] }) });
    expect(JSON.stringify(tabsBand(s, stateOf(s), NOW))).not.toContain("secret");
  });
});
