import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { InboxProfile, InboxStatus, InboxTab, InboxTabs } from "@/lib/api";
import { ApiError, RequestTimeoutError } from "../../../lib/api";
import {
  CHAT_CLIENT_TIMEOUT_MS, CHAT_FAIL_BUSY, CHAT_FAIL_EMPTY, CHAT_FAIL_INTERNAL, CHAT_FAIL_LONG, CHAT_FAIL_MODEL,
  CHAT_FAIL_SERVER, CHAT_FAIL_SETUP, CHAT_FAIL_SHEET, CHAT_FAIL_TIMEOUT, CHAT_LIVE_READING, CHAT_MAX_CHARS, CHAT_PAUSED,
  CHAT_PLACEHOLDER, CHAT_READ_CAP, CHAT_REPORT_EMPTY, CHAT_REPORT_HELP, CHAT_REPORT_OFF, CHAT_REPORT_PLACEHOLDER,
  CHAT_SENT_BODY, CHAT_STARTERS, CHAT_STORY, CHAT_TITLE, NO_CHAT_LIMITS,
  asksLeft, chatAskFailure, chatAskedAsOf, chatAsOf, chatBlocks, chatCap, chatCharsLeft, chatCitesResolved,
  chatClearBody, chatClearFail, chatCut, chatEarlier, chatFrom, chatLang, chatLeft, chatLimit, chatLimitLine, chatLimitsFull,
  chatLive, chatMore, chatOn, chatParts, chatReportFailure, chatReportLimit, chatScopeLine, chatTextOk, citeDay,
  citeLine, combineHistory, disconnectDialogText, disconnectRowText, drawChat, mergeExchange, newClientId,
  offersReport, openOnArrival, readChatHistory, readChatLimits, readChatReported, readChatSent, readChatTurn,
  sameMessage, storedCount,
  type ChatBlock, type ChatCite, type ChatExchange,
  DEFAULT_RESERVED, DEFERRED_TEXT, FILTERED_TEXT, MODEL_PAUSED_TEXT, TABS_READY_REST, TABS_READY_SECOND,
  TABS_WORKING_BODY, TABS_WORKING_STORY,
  TABS_EDIT, TABS_HIDDEN_IN, TABS_NO_ANSWER, TABS_OFF_REASON, TABS_OWN_NOW, TABS_OWN_NOW_READING, TABS_OWN_STORY,
  TAB_ABOUT_FOLD, TAB_ABOUT_MAX, aboutCharsLeft, aboutFolds, isFirstList, startEditForm, tabsReason,
  addOwnRow, alwaysOnLine, appendSuggestions, checkForm, checkRow, choicesOf, cleanTabText, clockDay, countLine,
  describeRow, disconnectNotice, editTabForm, exampleLine, facts, firstError, freshForForm, hasRead, headline,
  inboxNotice, isDirty, keptChoices, listNames, minutesToGo, nameProblem, newTabForm, orderingNotice, readReturn,
  readTabs, recheckHelps, removeRow, renameRow, rowNote, rowSide, serverTabErrors, sheetCheckSentence,
  sheetCheckShort, stateOf, stripReturn, tabCounts, tabErrorText, tabLine, tabsBand, tabsNothingSaved, tickLabel,
  tickRow, trimStop,
  type InboxState, type Suggestion, type TabForm, type TabItem, type WorkTabsBand,
} from "./inbox";
import * as inboxModule from "./inbox";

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
  it("draws the own-tabs band for an older backend: neither profile nor tabs", () => {
    expect(as(band(mk()), "own")).toEqual({ kind: "own", story: TABS_OWN_STORY, fixed: null, edit: TABS_EDIT });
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

  it("without a `tabs` key, still draws the band: her own tabs, no suggestions", () => {
    // The shipped contract sends no `tabs` key when the proposal is off for
    // her, even though `profile` is there.
    expect(kindOf(mk({ profile: profile() }))).toBe("own");
    expect(kindOf(mk({ profile: profile({ state: "off", suggest_left: null }) }))).toBe("own");
    expect(kindOf(on({ profile: profile() }))).toBe("ready");
  });

  it("with the proposal off for this account, tabs or not, draws the own-tabs band", () => {
    expect(kindOf(on({ profile: profile({ state: "off" }), tabs: tabsOf({ items: [tab()] }) }))).toBe("own");
    const b = as(band(on({ profile: profile({ state: "off" }), tabs: tabsOf({ fixed: ["Act within 3 days"] }) })), "own");
    expect(b.fixed).toBe("Always on: Act within 3 days. It is already in your sheet.");
    // A `tabs` key and no `profile` key: no suggestions to speak of either.
    expect(kindOf(on())).toBe("own");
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

  it("(a) says she need not wait: her own tabs now, the agent's when reading finishes", () => {
    const b = as(band(on({ profile: profile({ state: "waiting" }), backfill: { state: "running", done: 1200, total: 4800 } })), "reading");
    expect(b.own).toBe("You can add your own tabs now. The agent's suggestions still come when reading finishes.");
    expect(b.own).toBe(TABS_OWN_NOW_READING);
    // The reading story itself is unchanged.
    expect(b.story).toBe("Suggestions come after the first read of your mail.");
    expect(b.edit).toBe("Edit tabs");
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
    expect(b.own).toBe("You can add your own tabs now.");
    expect(b.own).toBe(TABS_OWN_NOW);
    // `reading` is never sent; an unknown state guesses nothing about
    // suggestions, and leaves her own tabs.
    expect(kindOf(on({ profile: { state: "reading" } as unknown as InboxProfile }))).toBe("own");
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
      kind: "declined", action: "see", line: "No work tabs. The agent's 3 suggestions are kept in case you want them.", edit: TABS_EDIT,
    });
    expect(as(band(on({ profile: profile({ tabs: SUGGESTIONS!.slice(0, 1) }), tabs: tabsOf(dismissed) })), "declined")).toEqual({
      kind: "declined", action: "see", line: "No work tabs. The agent's suggestion is kept in case you want it.", edit: TABS_EDIT,
    });
    expect(as(band(on({ profile: profile({ state: "not_enough", tabs: [] }), tabs: tabsOf(dismissed) })), "declined")).toEqual({
      kind: "declined", action: "add", line: "No work tabs. You can add one whenever you like.", edit: TABS_EDIT,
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
    expect(tabErrorText("about_too_long", { n: 1001 })).toBe("Keep the description to 1000 characters. This one has 1,001.");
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
    const f = describeRow(renameRow(form, rid!, "Finance"), rid!, "x".repeat(1001));
    const checked = checkForm(f, DEFAULT_RESERVED, 7);
    expect(checked.errors.o0).toEqual({ about: "Keep the description to 1000 characters. This one has 1,001." });
    expect(firstError(checked)).toEqual({ rid: "o0", field: "about" });
    // 1000 is allowed; the old 120 no longer is the limit.
    expect(checkForm(describeRow(f, rid!, "x".repeat(1000)), DEFAULT_RESERVED, 7).errors.o0).toBeUndefined();
    expect(checkForm(describeRow(f, rid!, "x".repeat(121)), DEFAULT_RESERVED, 7).errors.o0).toBeUndefined();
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
    const own = describeRow(renameRow(form, rid!, "Finance"), rid!, "y".repeat(1030));
    const laid = serverTabErrors({ errors: [{ index: 1, field: "about", code: "too_long" }] }, choicesOf(own).rids, own, 7);
    expect(laid?.form.errors.o0?.about).toBe("Keep the description to 1000 characters. This one has 1,030.");
    // The server's own sentence wins when it sends one.
    const said = serverTabErrors(
      { errors: [{ index: 1, field: "about", code: "too_long", message: "Keep the description to 1000 characters. This one has 1030." }] },
      choicesOf(own).rids, own, 7);
    expect(said?.form.errors.o0?.about).toBe("Keep the description to 1000 characters. This one has 1030.");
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

describe("work tabs: Edit tabs in every state the band is drawn", () => {
  /** One payload per state of the band, each a connected inbox with a good sheet. */
  const STATES: [WorkTabsBand["kind"], InboxStatus][] = [
    ["reading", on({ profile: profile({ state: "waiting" }), backfill: { state: "running", done: 300, total: 4800 } })],
    ["working", on({ profile: profile({ state: "requested" }) })],
    ["ready", on({ profile: profile() })],
    ["few", on({ profile: profile({ state: "not_enough", reason_code: "few_conversations", seen: { conversations: 23, days: 6 } }) })],
    ["no_groups", on({ profile: profile({ state: "not_enough", reason_code: "no_clear_groups" }) })],
    ["unavailable", on({ profile: profile({ state: "unavailable", reason_code: "no_time" }) })],
    ["declined", on({ profile: profile(), tabs: tabsOf({ dismissed_at: before(5) }) })],
    ["list", mk({ tabs: tabsOf({ items: [tab()] }) })],
    ["reconnect", mk({ tabs: tabsOf({ items: [tab()], reconnected_at: before(20) }) })],
    // The proposal is off for her (`profile.state` "off", or no `tabs` key at
    // all), but she is connected and her sheet is fine: editing still works.
    ["own", on({ profile: profile({ state: "off" }) })],
    ["own", mk({ profile: profile({ state: "off" }) })],
    ["own", mk()],
  ];

  it.each(STATES)("%s carries the Edit tabs entry point", (kind, s) => {
    const b = band(s);
    expect(b?.kind).toBe(kind);
    expect(b?.edit).toBe("Edit tabs");
    expect(b?.edit).toBe(TABS_EDIT);
  });

  it("is there in every inbox state that draws the band, whatever the pipe is doing", () => {
    const drawn: InboxState[] = ["paused", "read_failed", "backfilling", "waiting", "healthy"];
    for (const [, s] of STATES) {
      for (const st of drawn) expect(tabsBand(s, st, NOW)?.edit).toBe(TABS_EDIT);
    }
  });

  it("is not there, and nor is the band, where the band is hidden", () => {
    expect(TABS_HIDDEN_IN).toEqual(["off", "first_run", "disconnected", "no_sheet", "sheet_bad"]);
    for (const [, s] of STATES) {
      for (const st of TABS_HIDDEN_IN) expect(tabsBand(s, st, NOW)).toBeNull();
    }
  });
});

describe("work tabs: Edit tabs before there is any tab", () => {
  it("lists the suggestions unticked, then one empty row of her own, and puts her in it", () => {
    const { form, focus } = startEditForm([], [sug("a", "Billing", 9), sug("b", "Hiring", 4)], 7, 2);
    expect(form.mode).toBe("edit");
    expect(form.version).toBe(2);
    expect(form.rows.map((r) => [r.origin, r.name, r.on])).toEqual([
      ["suggestion", "Billing", false], ["suggestion", "Hiring", false], ["own", "", true],
    ]);
    expect(focus).toBe("o0:name");
    expect(isFirstList(form)).toBe(true);
    // An empty row is not a change yet.
    expect(isDirty(form)).toBe(false);
    expect(countLine(form, 7)).toEqual({ text: "No changes yet.", blocked: true, limit: false });
  });

  it("with no suggestion either (still reading), is just the empty row", () => {
    const { form, focus } = startEditForm([], [], 7);
    expect(form.rows.map((r) => [r.origin, r.name, r.on])).toEqual([["own", "", true]]);
    expect(focus).toBe("o0:name");
  });

  it("with tabs, is the usual Edit tabs, starting on the first checkbox", () => {
    const { form, focus } = startEditForm([item({ id: "x" })], [sug("a", "Billing", 9)], 7, 4);
    expect(form).toEqual(editTabForm([item({ id: "x" })], [sug("a", "Billing", 9)], 4));
    expect(focus).toBe("t0:check");
    expect(isFirstList(form)).toBe(false);
  });

  it("the empty row never stands in the way of ticking a suggestion: not checked, not sent", () => {
    const f = tickRow(startEditForm([], [sug("a", "Billing", 9)], 7).form, "s0", true, 7);
    expect(countLine(f, 7)).toBeNull();
    expect(checkForm(f, DEFAULT_RESERVED, 7).errors).toEqual({});
    expect(checkRow(f, "o0", DEFAULT_RESERVED).errors.o0).toBeUndefined();
    expect(choicesOf(f)).toEqual({ items: [{ id: null, key: "a", name: "Billing", about: null }], rids: ["s0"] });
  });

  it("once she types in it, it is a tab like any other", () => {
    const named = renameRow(startEditForm([], [], 7).form, "o0", "Finance");
    expect(isDirty(named)).toBe(true);
    expect(countLine(named, 7)).toBeNull();
    expect(choicesOf(named).items).toEqual([{ id: null, key: null, name: "Finance", about: null }]);
    // A description with no name still needs the name.
    const aboutOnly = describeRow(startEditForm([], [], 7).form, "o0", "Bank and tax");
    expect(checkForm(aboutOnly, DEFAULT_RESERVED, 7).errors.o0?.name).toBe("Give this tab a name.");
  });

  it("her first list with nothing that would be sent is blocked, never saved empty", () => {
    const f = tickRow(renameRow(startEditForm([], [], 7).form, "o0", "Finance"), "o0", false, 7);
    expect(countLine(f, 7)).toEqual({ text: "No tab is ticked. Tick at least one, or choose Cancel.", blocked: true, limit: false });
  });

  it("the empty row does not use up a place under the cap", () => {
    const f = startEditForm([], [sug("a", "A1", 3)], 1).form;
    expect(tickRow(f, "s0", true, 1).rows[0].on).toBe(true);
  });

  it("in the question, a blank row of her own is still checked: she pressed Add for it", () => {
    const { form } = addOwnRow(newTabForm([sug("a", "Billing", 9)], 7), 7);
    expect(checkForm(form, DEFAULT_RESERVED, 7).errors.o0?.name).toBe("Give this tab a name.");
  });
});

describe("work tabs: a description up to 1000 characters", () => {
  it("is held to the server's limit of 1000", () => {
    expect(TAB_ABOUT_MAX).toBe(1000);
  });

  it("the counter stays quiet until 100 from the limit, counts down, then says how far over", () => {
    expect(aboutCharsLeft("")).toBeNull();
    expect(aboutCharsLeft("x".repeat(899))).toBeNull();
    expect(aboutCharsLeft("x".repeat(900))).toBe("100 characters left");
    expect(aboutCharsLeft("x".repeat(999))).toBe("1 character left");
    expect(aboutCharsLeft("x".repeat(1000))).toBe("0 characters left");
    expect(aboutCharsLeft("x".repeat(1001))).toBe("1 character too many");
    expect(aboutCharsLeft("x".repeat(2240))).toBe("1,240 characters too many");
  });

  it("counts as the server does: cleaned, and in characters rather than UTF-16 units", () => {
    expect(aboutCharsLeft(`  ${"x".repeat(950)} \n\n `)).toBe("50 characters left");
    expect(aboutCharsLeft("😀".repeat(950))).toBe("50 characters left");
  });

  it("folds past the old 120 characters, and only then", () => {
    expect(TAB_ABOUT_FOLD).toBe(120);
    expect(aboutFolds("x".repeat(120))).toBe(false);
    expect(aboutFolds("x".repeat(121))).toBe(true);
    expect(aboutFolds("😀".repeat(120))).toBe(false);
  });

  it("is kept whole wherever it is read: a suggestion, a tab, a form row", () => {
    const long = `${"Invoices, payment follow-ups and disputes. ".repeat(23)}End.`.trim();
    expect(long.length).toBeGreaterThan(900);
    const s = on({
      profile: profile({ tabs: [{ key: "k9", name: "Billing", about: long, conversations: 9 }] }),
      tabs: tabsOf({ items: [tab({ about: long })] }),
    });
    const r = readTabs(s);
    expect(r.profile?.suggestions[0].about).toBe(long);
    expect(r.tabs?.items[0].about).toBe(long);
    expect(tabLine(r.tabs!.items[0], null, NOW).about).toBe(long);
    expect(editTabForm(r.tabs!.items, []).rows[0].about).toBe(long);
    expect(newTabForm(r.profile!.suggestions, 7).rows[0].about).toBe(long);
  });
});

describe("work tabs: a refused write", () => {
  it("says a 404 plainly: work tabs are not kept for this account", () => {
    const e = new ApiError("Work tabs are not switched on for this account.", 404, { detail: "Work tabs are not switched on for this account." });
    expect(tabsReason(e)).toBe(TABS_OFF_REASON);
    expect(tabsNothingSaved(tabsReason(e))).toBe("Nothing was saved — work tabs are not switched on for your account.");
  });

  it("keeps a timeout's words and the server's sentence; otherwise the server did not answer", () => {
    const late = new RequestTimeoutError(30_000);
    expect(tabsReason(late)).toBe(late.message);
    expect(tabsReason(new ApiError("The list of tabs is missing, so nothing was saved.", 400, { detail: "x" })))
      .toBe("The list of tabs is missing, so nothing was saved.");
    expect(tabsReason(new ApiError("Request failed (502)", 502, null))).toBe(TABS_NO_ANSWER);
    expect(tabsReason(new ApiError("Request failed", 500, {}))).toBe(TABS_NO_ANSWER);
    expect(tabsReason(new TypeError("Failed to fetch"))).toBe(TABS_NO_ANSWER);
  });
});

describe("work tabs: how the band draws Edit tabs and the description", () => {
  const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
  /** The code alone: the file's own comments name what it draws. */
  const code = (rel: string) => src(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/^\s*\/\/.*$/gm, "");
  const tsx = code("./InboxTabs.tsx");

  it("is the accent's filled button at full height, with the pencil glyph", () => {
    const button = tsx.slice(tsx.indexOf("const editButton"), tsx.indexOf("const headSide"));
    expect(button).toContain('className="btn btn--mark"');
    expect(button).not.toMatch(/btn--sm|btn--quiet|aside--go/);
    expect(button).toContain('<Ic name="draft" />');
    expect(button).toContain("{band.edit}");
    // One step larger than the panel's other buttons (`.btn` is 34px / 13px).
    expect(src("../../../app/agenthub.css")).toContain(
      ".inbox .tabs__top > .btn--mark { min-height: 40px; padding: 0 18px; font-size: 15px; font-weight: 600; box-shadow: var(--shadow-sm); }",
    );
  });

  it("sits in the head of every state without a form, and of the question's form, never behind a menu", () => {
    expect(tsx).toContain("aside={headSide(opts.links ?? null, editButton(false))}");
    expect(tsx).toContain("aside={headSide(links, !edit && editButton(true))}");
    // "Change tabs" was the same action under another name.
    expect(tsx).not.toContain("Change tabs");
    expect(tsx).not.toMatch(/<details|<menu|role="menu"/);
  });

  it("draws her own description as a textarea with no hard cut, and its counter", () => {
    const area = tsx.slice(tsx.indexOf("<textarea"), tsx.indexOf("/>", tsx.indexOf("<textarea")));
    expect(area).toContain("id={`${id}-desc`}");
    expect(area).not.toContain("maxLength");
    expect(tsx).toContain("aboutCharsLeft(row.about)");
    expect(tsx).toContain("<AboutText id={`${id}-about`} text={row.about} inForm />");
    expect(tsx).toContain("<AboutText text={l.about} />");
  });

  it("says every one of its own words in English", () => {
    const notEnglish = /[ऀ-ॿ]|\b(kya|karna|chahiye|hai|hain|mein|aaj|nahi|kaun|aap)\b/i;
    const lines = Object.entries(inboxModule).filter(([k, v]) => k.startsWith("TABS_") && typeof v === "string");
    expect(lines.length).toBeGreaterThan(25);
    for (const [, v] of lines) expect(v).not.toMatch(notEnglish);
    expect(src("./InboxTabs.tsx")).not.toMatch(/[ऀ-ॿ]/);
  });
});

/* ================================================================ chat == */

/* "Ask about your mail" (a12 chat P1). Fixtures are shaped like
 * api-contract.md as amended by decisions.md. Times are built in the
 * machine's own zone, so the "today"/"yesterday" and clock lines read the
 * same wherever the suite runs. */

const CNOW = new Date(2026, 11, 9, 16, 0);
/** A local moment on day `d` of December 2026, as ISO. */
const dec = (d: number, h = 9, m = 0) => new Date(2026, 11, d, h, m).toISOString();
const MAIL = (id: string) => `https://mail.google.com/mail/u/?authuser=ceo%40example.com#all/${id}`;
const CID = "8f0c2d1e-1111-4111-8111-111111111111";

const chatOnStatus = (over: Partial<InboxStatus> = {}): InboxStatus => mk({ chat: { state: "on", cap: 30 }, ...over });

const turnRaw = (over: Record<string, unknown> = {}, answer: Record<string, unknown> = {}) => ({
  id: "c_3fa9c01b2e",
  client_id: CID,
  at: dec(9, 15, 41),
  question: { text: "Invoice wale mail ka kya hua?" },
  answer: {
    kind: "answer",
    text: "Priya ne Dec 3 ko November ka invoice bheja tha, aur aapne abhi tak reply nahi kiya. [1]\n\nAccounts se Dec 7 ko ek reminder bhi aaya hai. [2]",
    citations: [
      { n: 1, message_id: "18c2", url: MAIL("18c2"), title: "Invoice #4471 for November", from: "Priya Sharma", date: "2026-12-03", source: "inbox" },
      { n: 2, message_id: "18c3", url: MAIL("18c3"), title: "Reminder: invoice #4471", from: "Accounts Team", date: "2026-12-07", source: "open" },
    ],
    proposals: [],
    ticket: null,
    scope: { as_of: dec(9, 14, 5), rows_searched: 400, rows_since: "2026-12-06", open_seen: 200, open_total: 685, backfill_running: false },
    ...answer,
  },
  ...over,
});

const ex = (over: Partial<ChatExchange> = {}): ChatExchange => ({
  key: "k1", id: "c_1", clientId: "k1", at: CNOW.getTime(), kind: "question", text: "Aaj kya karna chahiye?",
  answer: { kind: "answer", text: "Teen kaam.", cites: [], scope: null }, ref: null, status: "done", fail: null,
  restored: false, ...over,
});

const cite = (n: number, over: Partial<ChatCite> = {}): ChatCite => ({
  n, url: MAIL(`m${n}`), from: "Priya Sharma", title: `Subject ${n}`, date: "2026-12-03", ...over,
});

const coded = (status: number, body: Record<string, unknown>) => new ApiError("Request failed", status, body);

describe("chat: when the band is drawn", () => {
  it("is drawn when the status says on and her mail has been read", () => {
    expect(drawChat(chatOnStatus())).toBe(true);
    expect(chatOn(chatOnStatus())).toBe(true);
  });

  it("draws nothing with no chat key, a null one, off, or a state this build does not know", () => {
    expect(drawChat(mk())).toBe(false);
    expect(drawChat(mk({ chat: null }))).toBe(false);
    expect(drawChat(mk({ chat: { state: "off", cap: 30 } }))).toBe(false);
    expect(drawChat(mk({ chat: { state: "beta" } }))).toBe(false);
    expect(drawChat(mk({ chat: {} }))).toBe(false);
    expect(drawChat(mk({ chat: "on" as never }))).toBe(false);
  });

  it("draws nothing before the first read, without Gmail (a revoked grant too), with a bad sheet, or with a12 off", () => {
    expect(drawChat(chatOnStatus({ last_poll: { at: null, ok: null, messages_read: null, error: null } }))).toBe(false);
    expect(drawChat(chatOnStatus({ gmail: { connected: false, address: null, connected_at: null } }))).toBe(false);
    expect(drawChat(chatOnStatus({ sheet: { ...mk().sheet, check: "not_shared" } }))).toBe(false);
    expect(drawChat(chatOnStatus({ sheet: { id: null, url: null, title: null, check: null, checked_at: null } }))).toBe(false);
    expect(drawChat(chatOnStatus({ enabled: false }))).toBe(false);
  });

  it("is drawn while the 90-day read runs, while the AI service is paused, and after a failed read", () => {
    const reading = chatOnStatus({ backfill: { state: "running", done: 400, total: 3400 } });
    expect(stateOf(reading)).toBe("backfilling");
    expect(drawChat(reading)).toBe(true);
    const paused = chatOnStatus({ model_breaker: { open: true, open_until: null, reason: null, since: before(30), status: 402 } });
    expect(stateOf(paused)).toBe("paused");
    expect(drawChat(paused)).toBe(true);
    const failed = chatOnStatus({ last_poll: { at: before(3), ok: false, messages_read: null, error: "Gmail timed out" } });
    expect(stateOf(failed)).toBe("read_failed");
    expect(drawChat(failed)).toBe(true);
  });

  it("reads the day's cap from the status only when it is a real number", () => {
    expect(chatCap(chatOnStatus())).toBe(30);
    expect(chatCap(mk({ chat: { state: "on" } }))).toBeNull();
    expect(chatCap(mk({ chat: { state: "on", cap: 0 } }))).toBeNull();
    expect(chatCap(mk({ chat: { state: "on", cap: "30" as never } }))).toBeNull();
    expect(chatCap(mk())).toBeNull();
  });
});

describe("chat: reading a turn with defaults", () => {
  it("reads a contract-shaped answer whole", () => {
    const t = readChatTurn(turnRaw())!;
    expect(t).toMatchObject({
      key: CID, id: "c_3fa9c01b2e", clientId: CID, at: Date.parse(dec(9, 15, 41)), kind: "question",
      text: "Invoice wale mail ka kya hua?", ref: null, status: "done", fail: null, restored: false,
    });
    expect(t.answer?.kind).toBe("answer");
    expect(t.answer?.cites).toEqual([
      { n: 1, url: MAIL("18c2"), from: "Priya Sharma", title: "Invoice #4471 for November", date: "2026-12-03" },
      { n: 2, url: MAIL("18c3"), from: "Accounts Team", title: "Reminder: invoice #4471", date: "2026-12-07" },
    ]);
    expect(t.answer?.scope).toEqual({
      asOf: dec(9, 14, 5), rows: 400, since: "2026-12-06", openSeen: 200, openTotal: 685, reading: false,
    });
    expect(readChatTurn(turnRaw(), true)?.restored).toBe(true);
  });

  it("follows only an https link the server built, under `url` or the contract's `link`", () => {
    const one = (c: Record<string, unknown>) => readChatTurn(turnRaw({}, { citations: [c] }))!.answer!.cites[0];
    expect(one({ n: 1, link: MAIL("x") }).url).toBe(MAIL("x"));
    expect(one({ n: 1, url: MAIL("y"), link: MAIL("x") }).url).toBe(MAIL("y"));
    expect(one({ n: 1, url: "javascript:alert(1)" }).url).toBeNull();
    expect(one({ n: 1, url: "http://mail.google.com/x" }).url).toBeNull();
    expect(one({ n: 1, url: "not a url" }).url).toBeNull();
    expect(one({ n: 1 }).url).toBeNull();
  });

  it("cleans sender and subject, numbers a citation by position when it has no `n`, and drops a bad date", () => {
    const c = readChatTurn(turnRaw({}, { citations: [{ title: "Pay‮ment\ndue", from: "‏Rahul", date: "Dec 3" }] }))!.answer!.cites[0];
    expect(c).toEqual({ n: 1, url: null, from: "Rahul", title: "Payment due", date: null });
    expect(readChatTurn(turnRaw({}, { citations: [null, "x", { n: 0 }] }))!.answer!.cites).toEqual([
      { n: 3, url: null, from: "", title: "", date: null },
    ]);
  });

  it("keeps a kind it does not know, with its citations, so it can be drawn as plain text", () => {
    const t = readChatTurn(turnRaw({}, { kind: "action_offer" }))!;
    expect(t.answer?.kind).toBe("action_offer");
    expect(t.answer?.cites).toHaveLength(2);
    expect(readChatTurn(turnRaw({}, { kind: undefined }))!.answer?.kind).toBe("answer");
  });

  it("reads a report, marked on its answer or on the turn, with its reference", () => {
    const onAnswer = readChatTurn(turnRaw({ question: { text: "Upcoming mein done cheezein dikh rahi hain" } }, {
      kind: "report", text: "", citations: [], ticket: { ref: "A12-7F3K2Q", filed_at: dec(9, 15, 42) },
    }))!;
    expect(onAnswer).toMatchObject({ kind: "report", ref: "A12-7F3K2Q", answer: null, text: "Upcoming mein done cheezein dikh rahi hain" });
    const onTurn = readChatTurn({ id: "r1", kind: "report", question: { text: "Sheet galat hai" }, ticket: { ref: "A12-AB12CD" } })!;
    expect(onTurn).toMatchObject({ key: "r1", kind: "report", ref: "A12-AB12CD", answer: null });
  });

  it("is not a turn without an id, without her words, or a question with no answer", () => {
    expect(readChatTurn(null)).toBeNull();
    expect(readChatTurn("turn")).toBeNull();
    expect(readChatTurn(turnRaw({ id: null, client_id: null }))).toBeNull();
    expect(readChatTurn(turnRaw({ question: { text: "  " } }))).toBeNull();
    expect(readChatTurn(turnRaw({ question: null }))).toBeNull();
    expect(readChatTurn(turnRaw({ answer: null }))).toBeNull();
    // Keyed by its id when the client id is missing.
    expect(readChatTurn(turnRaw({ client_id: null }))?.key).toBe("c_3fa9c01b2e");
  });

  it("reads scope fields with defaults: only `backfill_running: true` is a running read", () => {
    const s = (scope: unknown) => readChatTurn(turnRaw({}, { scope }))!.answer!.scope;
    expect(s(undefined)).toBeNull();
    expect(s({ as_of: "yesterday", rows_searched: -1, rows_since: "soon", open_seen: "200", backfill_running: "yes" })).toEqual({
      asOf: null, rows: null, since: null, openSeen: null, openTotal: null, reading: false,
    });
    expect(s({ backfill_running: true })?.reading).toBe(true);
  });

  it("reads history oldest first, as restored, and skips what is not a turn", () => {
    const h = readChatHistory({
      state: "on", turns: [turnRaw({ id: "a", client_id: "ca" }), { junk: true }, turnRaw({ id: "b", client_id: "cb" })],
      limits: { used: 7, cap: 30, resets_at: "2026-12-09T18:30:00Z" }, tickets_left: 4,
    });
    expect(h.turns.map((t) => t.key)).toEqual(["ca", "cb"]);
    expect(h.turns.every((t) => t.restored)).toBe(true);
    expect(h.limits).toEqual({ used: 7, cap: 30, resetsAt: Date.parse("2026-12-09T18:30:00Z"), full: false, reads: false });
    expect(h.ticketsLeft).toBe(4);
    expect(readChatHistory(undefined)).toEqual({ turns: [], limits: null, ticketsLeft: null });
    expect(readChatHistory({ turns: "x", limits: [], tickets_left: "4" })).toEqual({ turns: [], limits: null, ticketsLeft: null });
  });

  it("reads limits, and knows the day is used up when used reaches the cap", () => {
    expect(readChatLimits({ used: 30, cap: 30 })?.full).toBe(true);
    expect(readChatLimits({ used: 3, cap: 0 })).toEqual({ used: 3, cap: null, resetsAt: null, full: false, reads: false });
    expect(readChatLimits(null)).toBeNull();
  });

  it("reads a question's 200, and a 200 with nothing readable in it as no turn", () => {
    const sent = readChatSent({ turn: turnRaw(), limits: { used: 8, cap: 30 }, replayed: false });
    expect(sent.turn?.key).toBe(CID);
    expect(sent.limits?.used).toBe(8);
    expect(readChatSent({})).toEqual({ turn: null, limits: null });
  });

  it("always has a receipt for a report's 200, and never makes up a reference", () => {
    const full = readChatReported({
      turn: { id: "r1", client_id: "cr", kind: "report", question: { text: "Sheet galat" }, ticket: { ref: "A12-7F3K2Q" } },
      tickets_left: 4,
    }, "Sheet galat", "cr", 1);
    expect(full.receipt).toMatchObject({ key: "cr", kind: "report", ref: "A12-7F3K2Q", text: "Sheet galat" });
    expect(full.ticketsLeft).toBe(4);
    // No turn: her words, no reference.
    expect(readChatReported({}, "Sheet galat", "cr", 5).receipt).toEqual({
      key: "cr", id: null, clientId: "cr", at: 5, kind: "report", text: "Sheet galat", answer: null, ref: null,
      status: "done", fail: null, restored: false,
    });
    // A turn with no words and no client id: hers are used, and its reference kept.
    const bare = readChatReported({ turn: { id: "r2", answer: { kind: "report", ticket: { ref: "A12-QQQQQQ" } } } }, "Sheet galat", "cr");
    expect(bare.receipt).toMatchObject({ key: "cr", id: "r2", ref: "A12-QQQQQQ", text: "Sheet galat", kind: "report" });
  });
});

describe("chat: replay by client id", () => {
  const waiting = ex({ key: CID, id: null, clientId: CID, status: "waiting", answer: null });

  it("answers the waiting exchange in place, keeping its key and its place", () => {
    const before1 = ex({ key: "a", clientId: "a", id: "c_a" });
    const after1 = ex({ key: "b", clientId: "b", id: "c_b" });
    const turn = readChatTurn(turnRaw())!;
    const next = mergeExchange([before1, waiting, after1], turn, CID);
    expect(next.map((x) => x.key)).toEqual(["a", CID, "b"]);
    expect(next[1]).toMatchObject({ status: "done", id: "c_3fa9c01b2e" });
  });

  it("never draws a replayed turn twice", () => {
    const turn = readChatTurn(turnRaw())!;
    const once = mergeExchange([waiting], turn, CID);
    const twice = mergeExchange(once, turn, CID);
    expect(twice).toHaveLength(1);
    // The same turn already read back from history, with the waiting copy.
    const both = mergeExchange([{ ...turn, restored: true }, waiting], turn, CID);
    expect(both).toHaveLength(1);
    expect(both[0].restored).toBe(true);
  });

  it("adds a turn it does not answer at the end", () => {
    const other = readChatTurn(turnRaw({ id: "c_new", client_id: "cnew" }))!;
    expect(mergeExchange([waiting], other).map((x) => x.key)).toEqual([CID, "cnew"]);
  });

  it("lays late history under this visit's exchanges, without drawing one twice", () => {
    const stored = readChatTurn(turnRaw({ id: "c_old", client_id: "old" }), true)!;
    const alsoMine = readChatTurn(turnRaw(), true)!;
    expect(combineHistory([stored, alsoMine], [waiting]).map((x) => x.key)).toEqual(["old", CID]);
    expect(combineHistory([stored], [])).toEqual([stored]);
  });

  it("re-sends a failed message with its client id only when the words are unchanged", () => {
    const bound = { text: "Invoice wale mail ka kya hua?", clientId: CID };
    expect(sameMessage("Invoice wale mail ka kya hua?", bound)).toBe(true);
    expect(sameMessage("  Invoice wale mail ka kya hua?\n", bound)).toBe(true);
    expect(sameMessage("Invoice wale mail ka kya hua", bound)).toBe(false);
    expect(sameMessage("anything", null)).toBe(false);
  });

  it("makes a fresh UUID for every message", () => {
    const ids = Array.from({ length: 50 }, newClientId);
    expect(new Set(ids).size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // The backend's own rule for `client_id` (ChatTextIn): 8–64 of [A-Za-z0-9_-].
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it("makes a UUID without randomUUID too (an insecure context)", () => {
    const c = globalThis.crypto;
    Object.defineProperty(c, "randomUUID", { value: undefined, configurable: true, writable: true });
    try {
      expect(newClientId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    } finally {
      delete (c as { randomUUID?: unknown }).randomUUID;
    }
    expect(typeof globalThis.crypto.randomUUID).toBe("function");
  });
});

describe("chat: which past exchange is open on arrival", () => {
  it("is the newest, only when she sent it today", () => {
    const old = ex({ key: "old", at: new Date(2026, 11, 8, 9, 12).getTime() });
    const today = ex({ key: "today", at: new Date(2026, 11, 9, 9, 12).getTime() });
    expect(openOnArrival([old, today], CNOW)).toBe("today");
    expect(openOnArrival([today, old], CNOW)).toBeNull();
    expect(openOnArrival([old], CNOW)).toBeNull();
  });

  it("is nothing for an empty thread or a turn with no time", () => {
    expect(openOnArrival([], CNOW)).toBeNull();
    expect(openOnArrival([ex({ at: null })], CNOW)).toBeNull();
  });

  it("counts a report as an exchange", () => {
    expect(openOnArrival([ex({ key: "r", kind: "report", answer: null, ref: "A12-7F3K2Q", at: CNOW.getTime() })], CNOW)).toBe("r");
  });
});

describe("chat: a failed question, by code", () => {
  const text = (e: unknown) => {
    const f = chatAskFailure(e);
    return f.kind === "fail" ? f.text : f.kind;
  };

  it("says the AI service is not responding for every model-side code", () => {
    for (const code of ["model_failed", "model_paused", "offline"]) {
      expect(text(coded(503, { code, message: "The model could not answer." }))).toBe(CHAT_FAIL_MODEL);
    }
  });

  it("names a timeout, and says the server did not respond for a network drop or an uncoded failure", () => {
    expect(text(new RequestTimeoutError(CHAT_CLIENT_TIMEOUT_MS))).toBe(CHAT_FAIL_TIMEOUT);
    expect(text(new TypeError("Failed to fetch"))).toBe(CHAT_FAIL_SERVER);
    expect(text(new ApiError("Request failed (502)", 502, null))).toBe(CHAT_FAIL_SERVER);
    // An uncoded 404 (a backend without the route) is not quoted at her.
    expect(text(new ApiError("Not Found", 404, { detail: "Not Found" }))).toBe(CHAT_FAIL_SERVER);
    // FastAPI's own schema refusal is a frontend bug, not a sentence for her.
    expect(text(new ApiError("Request failed", 422, { detail: [{ loc: ["body", "text"], msg: "x" }] }))).toBe(CHAT_FAIL_SERVER);
  });

  it("gives the sheet, a busy lock and an over-long message their own lines", () => {
    expect(text(coded(503, { code: "sheet_unreachable" }))).toBe(CHAT_FAIL_SHEET);
    expect(text(coded(409, { code: "busy" }))).toBe(CHAT_FAIL_BUSY);
    expect(text(coded(422, { code: "too_long" }))).toBe(CHAT_FAIL_LONG);
    expect(CHAT_FAIL_LONG).toBe("Not answered — it's longer than 1,000 characters. Shorten it and ask again.");
  });

  it("sends her to the head, and reads the status again, when Gmail or the sheet changed under it", () => {
    for (const code of ["not_connected", "no_sheet", "sheet_layout"]) {
      expect(chatAskFailure(coded(409, { code }))).toEqual({ kind: "fail", text: CHAT_FAIL_SETUP, setup: true });
    }
    expect(chatAskFailure(coded(409, { code: "busy" }))).toMatchObject({ setup: false });
  });

  it("is the day's limit on a 429, with when it resets, at the top level or inside `detail`", () => {
    expect(chatAskFailure(coded(429, { code: "daily_cap", resets_at: "2026-12-09T18:30:00Z" })))
      .toEqual({ kind: "limit", resetsAt: Date.parse("2026-12-09T18:30:00Z"), reads: false });
    expect(chatAskFailure(coded(429, { detail: { code: "daily_cap", resets_at: "2026-12-09T18:30:00Z" } })))
      .toEqual({ kind: "limit", resetsAt: Date.parse("2026-12-09T18:30:00Z"), reads: false });
    expect(chatAskFailure(coded(429, {}))).toEqual({ kind: "limit", resetsAt: null, reads: false });
  });

  it("is a limit too on a 429 `read_cap`, marked as the sheet's reads, with when it resets", () => {
    const readCap = coded(429, {
      code: "read_cap",
      message: "The agent has looked at your sheet as many times as it can today. You can ask again after midnight, India time.",
      resets_at: "2026-12-10T18:30:00+00:00",
    });
    expect(chatAskFailure(readCap)).toEqual({ kind: "limit", resetsAt: Date.parse("2026-12-10T18:30:00+00:00"), reads: true });
    expect(chatAskFailure(coded(429, { detail: { code: "read_cap" } }))).toEqual({ kind: "limit", resetsAt: null, reads: true });
  });

  it("keeps the sheet's lines when its refusals carry a `retry_at`", () => {
    const retry_at = "2026-12-10T10:20:00+00:00";
    expect(chatAskFailure(coded(409, { code: "sheet_layout", message: "x", retry_at })))
      .toEqual({ kind: "fail", text: CHAT_FAIL_SETUP, setup: true });
    expect(chatAskFailure(coded(503, { code: "sheet_unreachable", message: "x", retry_at })))
      .toEqual({ kind: "fail", text: CHAT_FAIL_SHEET, setup: false });
  });

  it("is off only for a 403 coded off; any other 403 is a failure like the rest", () => {
    expect(chatAskFailure(coded(403, { code: "off", message: "Chat is not switched on for this account." }))).toEqual({ kind: "off" });
    expect(text(coded(403, { code: "scope", message: "This account can only use GEO." })))
      .toBe("Not answered — This account can only use GEO. Nothing here is a partial answer.");
  });

  it("quotes a coded refusal it has no line for, in its own words", () => {
    expect(text(coded(400, { code: "new_thing", message: "Something new happened." })))
      .toBe("Not answered — Something new happened. Nothing here is a partial answer.");
    expect(text(coded(400, { detail: { code: "new_thing", message: "Inside detail." } })))
      .toBe("Not answered — Inside detail. Nothing here is a partial answer.");
    expect(text(coded(400, { code: "new_thing" }))).toBe(CHAT_FAIL_SERVER);
  });

  it("gives the backend's `empty` and `internal` their own lines, never quoting its sentence", () => {
    expect(text(coded(422, { code: "empty", message: "Type something first." }))).toBe(CHAT_FAIL_EMPTY);
    expect(text(coded(500, { code: "internal", message: "Something went wrong on our side (logged). Please try again." })))
      .toBe(CHAT_FAIL_INTERNAL);
    expect(CHAT_FAIL_INTERNAL).toBe("Not answered — something went wrong on our side. Nothing here is a partial answer. Try again.");
    expect(chatAskFailure(coded(500, { code: "internal" }))).toMatchObject({ setup: false });
  });
});

describe("chat: a failed report, by code", () => {
  const text = (e: unknown) => {
    const f = chatReportFailure(e);
    return f.kind === "fail" ? f.text : f.kind;
  };

  it("keeps her words and says why, for every failure", () => {
    expect(text(coded(502, { code: "ticket_not_saved", message: "The report could not be saved, so the team has not been told. Please try again." })))
      .toBe("Not sent — the report couldn't be saved, so the team hasn't been told. Your message is still here; send it again.");
    expect(text(new TypeError("Failed to fetch")))
      .toBe("Not sent — the server didn't respond. Your message is still here; send it again.");
    expect(text(new RequestTimeoutError(90_000)))
      .toBe("Not sent — the server didn't respond. Your message is still here; send it again.");
    expect(text(coded(422, { code: "too_long" })))
      .toBe("Not sent — it's longer than 1,000 characters. Your message is still here; send it again.");
    expect(text(coded(400, { code: "x", message: "The team inbox is full." })))
      .toBe("Not sent — The team inbox is full. Your message is still here; send it again.");
  });

  it("is the report limit on a 429 or `ticket_cap`, and never asks her to resend while switched off", () => {
    expect(chatReportFailure(coded(429, { code: "ticket_cap" }))).toEqual({ kind: "limit" });
    expect(chatReportFailure(coded(429, {}))).toEqual({ kind: "limit" });
    expect(text(coded(403, { code: "off" }))).toBe(CHAT_REPORT_OFF);
    expect(CHAT_REPORT_OFF).not.toContain("send it again");
  });

  it("says what failed when clearing did not happen", () => {
    expect(chatClearFail(new TypeError("Failed to fetch"))).toBe("Nothing was cleared — the server didn't respond.");
    expect(chatClearFail(coded(503, { code: "x", message: "Try in a minute." }))).toBe("Nothing was cleared — Try in a minute.");
  });

  it("gives the backend's report codes their own lines: a report in flight, an empty one, an internal failure", () => {
    expect(text(coded(409, { code: "busy", message: "Your previous report is still being sent. Wait for it, then try again." })))
      .toBe("Not sent — your last report is still being sent. Your message is still here; send it again.");
    expect(text(coded(422, { code: "empty", message: "Type something first." }))).toBe(CHAT_REPORT_EMPTY);
    expect(text(coded(500, { code: "internal", message: "Something went wrong on our side (logged). Please try again." })))
      .toBe("Not sent — something went wrong on our side. Your message is still here; send it again.");
    expect(chatReportFailure(coded(429, { code: "ticket_cap", message: "x", resets_at: "2026-12-09T18:30:00+00:00" })))
      .toEqual({ kind: "limit" });
  });

  it("reads FastAPI's own 422 (a `detail` array, no code) as a generic failure, for reports and clearing", () => {
    const schema = new ApiError("Request failed", 422, { detail: [{ loc: ["body", "client_id"], msg: "x" }] });
    expect(text(schema)).toBe("Not sent — the server didn't respond. Your message is still here; send it again.");
    expect(chatClearFail(schema)).toBe("Nothing was cleared — the server didn't respond.");
    expect(chatClearFail(coded(500, { code: "internal", message: "Something went wrong on our side (logged). Please try again." })))
      .toBe("Nothing was cleared — something went wrong on our side.");
  });
});

describe("chat: the backend's own shapes (f8043cf)", () => {
  const link = MAIL("18c2");
  const question = {
    id: "c_3fa9c01b2e", client_id: CID, at: "2026-12-09T10:11:00+00:00", kind: "question",
    question: { text: "Invoice wale mail ka kya hua?" },
    answer: {
      kind: "answer", text: "Priya ne November ka invoice bheja tha. [1]", proposals: [], ticket: null,
      citations: [{ n: 1, message_id: "18c2", url: link, link, title: "Invoice #4471", from: "Priya Sharma", date: "2026-12-03", source: "inbox" }],
      scope: { as_of: "2026-12-09T10:05:00+00:00", rows_searched: 400, rows_since: "2026-12-06", open_seen: 0, open_total: 0, backfill_running: false },
    },
    ticket: null,
  };
  const report = {
    id: "c_9b1d2e3f4a", client_id: "8f0c2d1e-2222-4222-8222-222222222222", at: "2026-12-09T10:12:00+00:00", kind: "report",
    question: { text: "Upcoming mein done cheezein dikh rahi hain" }, answer: null,
    ticket: { ref: "A12-7F3K2Q", filed_at: "2026-12-09T10:12:00+00:00" },
  };
  const limits = { used: 3, cap: 30, resets_at: "2026-12-09T18:30:00+00:00" };
  const readLimits = { used: 3, cap: 30, resetsAt: Date.parse(limits.resets_at), full: false, reads: false };

  it("reads a question turn: her words, the answer, the one server-built link, the sender from `from`", () => {
    const t = readChatTurn(question)!;
    expect(t).toMatchObject({ key: CID, id: "c_3fa9c01b2e", kind: "question", text: "Invoice wale mail ka kya hua?", ref: null });
    expect(t.at).toBe(Date.parse(question.at));
    expect(t.answer).toMatchObject({ kind: "answer", text: "Priya ne November ka invoice bheja tha. [1]" });
    expect(t.answer!.cites).toEqual([{ n: 1, url: link, from: "Priya Sharma", title: "Invoice #4471", date: "2026-12-03" }]);
  });

  it("says nothing about open conversations when the Worktree is not the agent's (open_seen 0)", () => {
    expect(chatScopeLine(readChatTurn(question)!.answer!.scope, CNOW)).toBe("Searched your newest 400 emails (since Dec 6).");
  });

  it("reads a report turn: no answer, the reference from the turn's own ticket", () => {
    expect(readChatTurn(report)).toMatchObject({
      key: report.client_id, id: "c_9b1d2e3f4a", kind: "report", answer: null, ref: "A12-7F3K2Q", text: report.question.text,
    });
  });

  it("reads history: turns oldest first, the day's count, the reports left", () => {
    const h = readChatHistory({ state: "on", turns: [question, report], limits, tickets_left: 4 });
    expect(h.turns.map((t) => t.kind)).toEqual(["question", "report"]);
    expect(h.turns.every((t) => t.restored)).toBe(true);
    expect(h.limits).toEqual(readLimits);
    expect(h.ticketsLeft).toBe(4);
  });

  it("reads a sent question the same whether or not it was a replay", () => {
    for (const replayed of [false, true]) {
      const s = readChatSent({ turn: question, limits, replayed });
      expect(s.turn).toMatchObject({ key: CID, kind: "question", restored: false });
      expect(s.limits).toEqual(readLimits);
    }
  });

  it("reads a filed report: the server's reference and reports left, and none left says the numberless limit", () => {
    const r = readChatReported({ turn: report, tickets_left: 0, replayed: false }, "her typed words", "local-id");
    expect(r.receipt).toMatchObject({ key: report.client_id, kind: "report", answer: null, ref: "A12-7F3K2Q", text: report.question.text });
    expect(r.ticketsLeft).toBe(0);
    expect(chatReportLimit(null)).not.toMatch(/\d/);
  });

  it("reads a clear: no turns, the day's count kept, the reports left untouched", () => {
    expect(readChatHistory({ turns: [], limits })).toEqual({ turns: [], limits: readLimits, ticketsLeft: null });
  });

  it("holds the textarea to the server's 1000 characters", () => {
    expect(CHAT_MAX_CHARS).toBe(1000);
    expect(readFileSync(new URL("./InboxChat.tsx", import.meta.url), "utf8")).toContain("maxLength={CHAT_MAX_CHARS}");
  });
});

describe("chat: the answer text", () => {
  const cites = [cite(1), cite(2)];
  const flat = (b: ChatBlock) => (b.list ? b.items.flat() : b.parts)
    .map((p) => ("cite" in p ? `{${p.cite.n}}` : p.text)).join("");

  it("splits paragraphs on blank lines and turns markers into citations; the first block is the verdict", () => {
    const blocks = chatBlocks("Priya ne invoice bheja tha. [1]\n\nReminder bhi aaya [2].", cites);
    expect(blocks.map(flat)).toEqual(["Priya ne invoice bheja tha. {1}", "Reminder bhi aaya {2}."]);
    expect(chatCitesResolved(blocks)).toBe(true);
  });

  it("drops a marker with no citation, with the space before it", () => {
    expect(chatParts("Due on Friday [9].", cites)).toEqual([{ text: "Due on Friday." }]);
    expect(chatParts("Due [9] on Friday", cites)).toEqual([{ text: "Due on Friday" }]);
    expect(chatCitesResolved(chatBlocks("Nothing cited [7].", cites))).toBe(false);
  });

  it("draws `- `, `• ` and `1. ` lines as lists, inside or after a paragraph", () => {
    const blocks = chatBlocks("Do kaam overdue hain:\n- Rahul ko quote [1]\n• GST filing [2]\n\n1. Pehla\n2. Doosra", cites);
    expect(blocks.map((b) => b.list)).toEqual([false, true, true]);
    expect(blocks.map(flat)).toEqual(["Do kaam overdue hain:", "Rahul ko quote {1}GST filing {2}", "PehlaDoosra"]);
  });

  it("keeps HTML, markdown links and long bracketed numbers as the text they are", () => {
    const blocks = chatBlocks("<b>Paid</b> [click](https://evil.example) in [2024]", cites);
    expect(blocks.map(flat)).toEqual(["<b>Paid</b> [click](https://evil.example) in [2024]"]);
  });

  it("cuts a long answer at a block boundary, never below the verdict, and not at all when it fits", () => {
    const para = (k: number) => "x".repeat(k);
    expect(chatCut(chatBlocks(`${para(100)}\n\n${para(100)}`, []))).toBe(2);
    expect(chatCut(chatBlocks(`${para(300)}\n\n${para(250)}\n\n${para(200)}\n\n${para(10)}`, []))).toBe(2);
    expect(chatCut(chatBlocks(`${para(900)}\n\n${para(10)}`, []))).toBe(1);
    expect(chatCut([])).toBe(0);
  });

  it("reads Devanagari with a Hindi voice and leaves Roman Hinglish alone", () => {
    expect(chatLang("आज तीन काम हैं")).toBe("hi");
    expect(chatLang("Aaj teen kaam hain")).toBeUndefined();
  });
});

describe("chat: the lines around an answer", () => {
  it("dates an email as Today, Yesterday, Dec 3, or with the year when it is another one", () => {
    expect(citeDay("2026-12-09", CNOW)).toBe("Today");
    expect(citeDay("2026-12-08", CNOW)).toBe("Yesterday");
    expect(citeDay("2026-12-03", CNOW)).toBe("Dec 3");
    expect(citeDay("2025-12-03", CNOW)).toBe("Dec 3, 2025");
    expect(citeDay(null, CNOW)).toBeNull();
    expect(citeDay("soon", CNOW)).toBeNull();
  });

  it("writes an email line as sender · subject · date, with (no subject) for an empty one", () => {
    expect(citeLine(cite(1), CNOW)).toBe("Priya Sharma · Subject 1 · Dec 3");
    expect(citeLine(cite(1, { title: "", from: "", date: null }), CNOW)).toBe("(no subject)");
    expect(chatFrom(1)).toBe("From 1 email");
    expect(chatFrom(2)).toBe("From 2 emails");
    expect(chatMore(1)).toBe("Show 1 more email");
    expect(chatMore(4)).toBe("Show 4 more emails");
  });

  it("says how fresh the mail was, and when a restored exchange was asked", () => {
    expect(chatAsOf(dec(9, 14, 5), CNOW)).toBe("From mail read up to 14:05");
    expect(chatAsOf(dec(8, 14, 5), CNOW)).toBe("From mail read up to 14:05 yesterday");
    expect(chatAsOf(null, CNOW)).toBeNull();
    expect(chatAskedAsOf(new Date(2026, 11, 9, 9, 12).getTime(), dec(9, 9, 10), CNOW))
      .toBe("Asked today at 09:12. From mail read up to 09:10.");
    expect(chatAskedAsOf(new Date(2026, 11, 8, 9, 12).getTime(), null, CNOW)).toBe("Asked yesterday at 09:12.");
    expect(chatAskedAsOf(new Date(2026, 11, 3, 9, 12).getTime(), null, CNOW)).toBe("Asked Dec 3 at 09:12.");
    expect(chatAskedAsOf(null, null, CNOW)).toBeNull();
  });

  it("states the real window a not-found searched, never the whole inbox's count", () => {
    const scope = readChatTurn(turnRaw())!.answer!.scope;
    expect(chatScopeLine(scope, CNOW))
      .toBe("Searched your newest 400 emails (since Dec 6) and your top 200 of 685 open conversations.");
    const base = { asOf: null, rows: null, since: null, openSeen: null, openTotal: null, reading: false };
    expect(chatScopeLine({ ...base, rows: 400 }, CNOW)).toBe("Searched your newest 400 emails.");
    expect(chatScopeLine({ ...base, openSeen: 43, openTotal: 43 }, CNOW)).toBe("Searched your top 43 open conversations.");
    expect(chatScopeLine({ ...base, openSeen: 1 }, CNOW)).toBe("Searched your top 1 open conversation.");
    expect(chatScopeLine({ ...base, rows: 0, openSeen: 0 }, CNOW)).toBeNull();
    expect(chatScopeLine(null, CNOW)).toBeNull();
  });

  it("counts what sits behind the earlier fold", () => {
    expect(chatEarlier([ex()])).toBe("1 earlier question");
    expect(chatEarlier([ex(), ex({ key: "b" })])).toBe("2 earlier questions");
    expect(chatEarlier([ex({ kind: "report" })])).toBe("1 earlier report");
    expect(chatEarlier([ex(), ex({ key: "b", kind: "report" })])).toBe("2 earlier questions and reports");
  });

  it("tells the clear dialog how many it deletes, and that reports stay with the team", () => {
    expect(chatClearBody(6)).toBe("This deletes all 6 questions and answers here, for good. Problems you sent to the team stay with the team.");
    expect(chatClearBody(1)).toBe("This deletes the question and answer here, for good. Problems you sent to the team stay with the team.");
    expect(storedCount([ex(), ex({ key: "w", id: null, status: "waiting" }), ex({ key: "f", id: null, status: "failed" })])).toBe(1);
  });

  it("announces only short sentences", () => {
    expect(chatLive(ex({ status: "waiting" }))).toBe(CHAT_LIVE_READING);
    expect(chatLive(ex({ status: "failed", fail: CHAT_FAIL_MODEL }))).toBe(CHAT_FAIL_MODEL);
    expect(chatLive(ex())).toBe("Answered.");
    expect(chatLive(ex({ answer: { kind: "answer", text: "", cites: [cite(1), cite(2)], scope: null } }))).toBe("Answered, from 2 emails.");
    expect(chatLive(ex({ answer: { kind: "not_found", text: "", cites: [], scope: null } }))).toBe("Answered: nothing found in your mail.");
    expect(chatLive(ex({ kind: "report", answer: null, ref: "A12-7F3K2Q" }))).toBe("Sent to the team. Reference A12-7F3K2Q.");
    expect(chatLive(ex({ kind: "report", answer: null, ref: null }))).toBe("Sent to the team.");
  });

  it("offers a report only on a finished ticket_offer answer", () => {
    expect(offersReport(ex({ answer: { kind: "ticket_offer", text: "", cites: [], scope: null } }))).toBe(true);
    expect(offersReport(ex({ answer: { kind: "out_of_scope", text: "", cites: [], scope: null } }))).toBe(false);
    expect(offersReport(ex({ status: "waiting", answer: { kind: "ticket_offer", text: "", cites: [], scope: null } }))).toBe(false);
  });
});

describe("chat: limits", () => {
  const RESET = Date.parse("2026-12-09T18:30:00Z");

  it("counts questions left from the day's limits, the status cap standing in until they load", () => {
    expect(asksLeft({ used: 27, cap: 30, resetsAt: RESET, full: false, reads: false }, null, new Date(RESET - 1))).toBe(3);
    expect(asksLeft({ used: 7, cap: null, resetsAt: null, full: false, reads: false }, 30)).toBe(23);
    expect(asksLeft(NO_CHAT_LIMITS, 30)).toBeNull();
    expect(asksLeft({ used: 40, cap: 30, resetsAt: null, full: false, reads: false }, null)).toBe(0);
  });

  it("is used up after a 429 until the day turns over", () => {
    const full = chatLimitsFull(NO_CHAT_LIMITS, 30, RESET);
    expect(full).toEqual({ used: 30, cap: 30, resetsAt: RESET, full: true, reads: false });
    expect(asksLeft(full, 30, new Date(RESET - 1))).toBe(0);
    expect(asksLeft(full, 30, new Date(RESET))).toBe(30);
    expect(asksLeft(chatLimitsFull(NO_CHAT_LIMITS, null, null), null)).toBe(0);
  });

  it("holds Ask the same way after a `read_cap`, leaving the question count as it was", () => {
    const before = { used: 12, cap: 30, resetsAt: null, full: false, reads: false };
    const held = chatLimitsFull(before, 30, RESET, true);
    expect(held).toEqual({ used: 12, cap: 30, resetsAt: RESET, full: true, reads: true });
    expect(asksLeft(held, 30, new Date(RESET - 1))).toBe(0);
    expect(asksLeft(held, 30, new Date(RESET))).toBe(30);
    // The `limits` object never says why; a fresh read is the question count alone.
    expect(readChatLimits({ used: 12, cap: 30, resets_at: "2026-12-09T18:30:00Z" })).toMatchObject({ full: false, reads: false });
  });

  it("says why Ask is held: her sheet's reads, or the day's questions", () => {
    const held = chatLimitsFull(NO_CHAT_LIMITS, 30, RESET, true);
    expect(chatLimitLine(held, 30)).toBe(CHAT_READ_CAP);
    expect(CHAT_READ_CAP).toBe(
      "The agent has read your sheet as many times as it can today. You can ask again after midnight, India time. Reporting a problem still works.",
    );
    expect(chatLimitLine(chatLimitsFull(NO_CHAT_LIMITS, 30, RESET), null)).toBe(chatLimit(30));
    expect(chatLimitLine(chatLimitsFull(NO_CHAT_LIMITS, null, null), 25)).toBe(chatLimit(25));
  });

  it("says the limit with the number when it is known", () => {
    expect(chatLimit(30)).toBe("You've asked 30 questions today, the most for one day. Ask again tomorrow; reporting a problem still works.");
    expect(chatLimit(null)).toBe("You've asked the most questions for one day. Ask again tomorrow; reporting a problem still works.");
    expect(chatReportLimit(5)).toBe("You've sent 5 reports today, the most for one day. You can send more tomorrow.");
    expect(chatReportLimit(null)).toBe("You've sent the most reports for one day. You can send more tomorrow.");
  });

  it("shows the quiet count only from 1 to 3 left", () => {
    expect(chatLeft(4)).toBeNull();
    expect(chatLeft(3)).toBe("3 questions left today.");
    expect(chatLeft(1)).toBe("1 question left today.");
    expect(chatLeft(0)).toBeNull();
    expect(chatLeft(null)).toBeNull();
  });

  it("counts characters only within 50 of the cap, as a person counts them", () => {
    expect(chatCharsLeft("x".repeat(949))).toBeNull();
    expect(chatCharsLeft("x".repeat(950))).toBe("50 characters left");
    expect(chatCharsLeft("x".repeat(999))).toBe("1 character left");
    expect(chatCharsLeft("😀".repeat(960))).toBe("40 characters left");
    expect(chatTextOk("   ")).toBe(false);
    expect(chatTextOk(` ${"x".repeat(CHAT_MAX_CHARS)} `)).toBe(true);
    expect(chatTextOk("x".repeat(CHAT_MAX_CHARS + 1))).toBe(false);
  });

  it("gives up 5 seconds after the server's 28-second budget", () => {
    expect(CHAT_CLIENT_TIMEOUT_MS).toBe(33_000);
  });
});

describe("chat: the words", () => {
  it("are the spec's", () => {
    expect(CHAT_TITLE).toBe("Ask about your mail");
    expect(CHAT_STORY).toBe("Answers come from your own mail and sheet, with a link to every email used. The agent can't change your sheet yet.");
    expect(CHAT_STARTERS).toEqual(["What should I do today?", "What's waiting on my reply?", "Which deadlines are overdue?"]);
    expect(CHAT_PLACEHOLDER).toBe("Ask about your mail");
    expect(CHAT_REPORT_PLACEHOLDER).toBe("e.g. Upcoming still shows things I've already done");
    expect(CHAT_PAUSED).toBe("Answers are paused while the AI service is away. Reporting a problem still works.");
    expect(CHAT_REPORT_HELP).toBe("The team that runs Inbox Triage gets this, with your email address. The agent can't change your sheet yet, so a person looks at it.");
    expect(CHAT_SENT_BODY).toBe("Nothing in your sheet has changed — the agent can't edit it yet. A person on the team looks at this next.");
  });

  it("never tell her something was fixed, submitted or logged", () => {
    const all = [CHAT_STORY, CHAT_PAUSED, CHAT_REPORT_HELP, CHAT_SENT_BODY, CHAT_FAIL_MODEL, CHAT_FAIL_SETUP].join(" ").toLowerCase();
    for (const word of ["fixed", "submitted", "logged"]) expect(all).not.toContain(word);
  });

  it("are English only: no Devanagari or Hinglish in the starters, the placeholders or any of the band's own lines", () => {
    // Owner, 2026-12-10: the team reads English. Her answers still follow her language.
    const notEnglish = /[ऀ-ॿ]|\b(kya|karna|chahiye|hai|hain|mein|aaj|nahi|kaun)\b/i;
    for (const s of [...CHAT_STARTERS, CHAT_PLACEHOLDER, CHAT_REPORT_PLACEHOLDER]) expect(s).not.toMatch(notEnglish);
    expect(CHAT_PLACEHOLDER).not.toMatch(/english|hindi|hinglish/i);
    const lines = Object.entries(inboxModule).filter(([k, v]) => k.startsWith("CHAT_") && typeof v === "string");
    expect(lines.length).toBeGreaterThan(40);
    for (const [, v] of lines) expect(v).not.toMatch(notEnglish);
    const src = readFileSync(new URL("./InboxChat.tsx", import.meta.url), "utf8");
    expect(src).not.toMatch(/[ऀ-ॿ]/);
    expect(src).not.toMatch(/\b(kya|karna|chahiye)\b/i);
  });
});

describe("chat: Disconnect says the history goes too, only while chat is on", () => {
  const A = "ceo@example.com";

  it("names her questions and answers when chat is on", () => {
    expect(disconnectRowText(A, true)).toBe("Stops reading ceo@example.com, deletes the stored rows, your questions and answers, and this workspace's copy of your Google permission, and asks Google to remove the permission too. Your sheet is not touched.");
    expect(disconnectDialogText(A, true)).toBe("The agent stops reading ceo@example.com and forgets what it read: the stored rows, your questions and answers, and this workspace's copy of your Google permission are deleted, and Google is asked to remove the permission. Problems you sent to the team stay with the team. Your sheet is untouched — every row already written stays, and so do your Status and Notes.");
  });

  it("reads exactly as before chat when it is off", () => {
    expect(disconnectRowText(A, false)).toBe("Stops reading ceo@example.com, deletes the stored rows and this workspace's copy of your Google permission, and asks Google to remove the permission too. Your sheet is not touched.");
    expect(disconnectDialogText(A, false)).toBe("The agent stops reading ceo@example.com and forgets what it read: the stored rows and this workspace's copy of your Google permission are deleted, and Google is asked to remove the permission. Your sheet is untouched — every row already written stays, and so do your Status and Notes.");
  });
});

describe("chat: what the band never does", () => {
  const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
  /** The code alone: the files' own comments say what they never do. */
  const code = (rel: string) => src(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it("never touches localStorage or sessionStorage: answers quote her mail", () => {
    for (const file of ["./InboxChat.tsx", "./inbox.ts"]) {
      expect(code(file)).not.toMatch(/localStorage|sessionStorage|indexedDB/);
    }
  });

  it("never builds a mail link and never renders HTML", () => {
    expect(code("./InboxChat.tsx")).not.toMatch(/mail\.google\.com|dangerouslySetInnerHTML/);
  });

  it("is never red: no alarm colour in its styles and no error tone in its toasts", () => {
    const rules = code("../../../app/agenthub.css").split("\n").filter((l) => l.includes(".inbox .mailask"));
    expect(rules.length).toBeGreaterThan(10);
    for (const line of rules) expect(line).not.toMatch(/--gap|--proxy|is-bad/);
    expect(code("./InboxChat.tsx")).not.toMatch(/"error"\)|is-bad/);
  });

  it("never borrows a block class another stylesheet already owns", () => {
    // `.ask` is the admin inbox row in hub-live.css (a two-column grid with a rule and a
    // left mark); the band first shipped under that name and laid itself out as one.
    expect(code("./InboxChat.tsx")).toContain('className="band mailask"');
    const sheets = readdirSync(new URL("../../../app/", import.meta.url)).filter((f) => f.endsWith(".css") && f !== "agenthub.css");
    expect(sheets).toContain("hub-live.css");
    for (const sheet of sheets) expect(code(`../../../app/${sheet}`)).not.toMatch(/\.mailask\b/);
  });
});
