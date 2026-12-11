/** Inbox Triage — the decisions behind the workspace, with no React in them.
 *
 *  The screen answers one question: is my inbox landing in my sheet, and if
 *  not, which one thing do I fix. Every sentence it shows follows from the
 *  status payload alone, so the reading of that payload lives here, provable
 *  in `inbox.test.ts`, and `InboxWorkspace.tsx` only draws what these return.
 *
 *  Two things are load-bearing:
 *
 *  1. **One state at a time.** The payload can carry several facts that each
 *     deserve the headline — a sheet that stopped being writable *and* a read
 *     that failed. `stateOf` ranks them so the page names the one thing to fix
 *     first, rather than two sentences arguing over the statement.
 *  2. **"Disconnected" is not in the payload.** After a disconnect the server
 *     keeps the sheet and forgets the Gmail grant, which is the same shape as
 *     an account that named its sheet before ever connecting. The workspace
 *     says which happened, because only it saw the button pressed.
 */

import type {
  InboxProfileReason, InboxProfileState, InboxSheetCheck, InboxStatus, InboxTabChoice, InboxTabState,
} from "@/lib/api";
// Relative, not `@/`: vitest has no alias, and this import is not type-only.
import { ApiError, apiBody, apiCode, apiStatus, isTimeoutError } from "../../../lib/api";
import { ago, clock, until } from "../format";
import { Cap, n, word } from "../model";

/** How often the open workspace re-reads the status. The backend reads mail
 *  every five minutes; a minute is enough to see a poll land without the
 *  reader pressing refresh. */
export const INBOX_POLL_MS = 60_000;

/** The backend's own cadence, named once so the arithmetic and the copy that
 *  explains it cannot drift apart. */
export const READ_SIZE = 200;
export const READ_EVERY_MIN = 5;
export const BACKFILL_DAYS = 90;

/* ---------------------------------------------------------------- state -- */

export type InboxState =
  /** Not switched on for this account. Nothing on the page can be changed. */
  | "off"
  /** Enabled, Gmail not connected. The sheet may or may not be named. */
  | "first_run"
  /** Gmail was disconnected in this session; the sheet survives on the server. */
  | "disconnected"
  /** Gmail connected, no sheet named yet. */
  | "no_sheet"
  /** A sheet is named but the last check found it cannot be written to. */
  | "sheet_bad"
  /** Set up, and the global model breaker is holding every inbox: the AI
   *  service refused the agent's account. Not this inbox's failure, so it is
   *  never said in red (see `modelPaused`). */
  | "paused"
  /** Set up, but the last read failed. */
  | "read_failed"
  /** Set up, reading the last 90 days. */
  | "backfilling"
  /** Set up, nothing read yet. */
  | "waiting"
  | "healthy";

export function stateOf(s: InboxStatus, opts: { afterDisconnect?: boolean } = {}): InboxState {
  if (!s.enabled) return "off";
  if (!s.gmail.connected) return opts.afterDisconnect ? "disconnected" : "first_run";
  if (!s.sheet.id) return "no_sheet";
  if (s.sheet.check !== "ok") return "sheet_bad";
  // The global pause outranks everything below it: while it holds, nothing is
  // read for anyone, and a read it failed is not this inbox's to fix.
  if (modelPaused(s)) return "paused";
  // A failed read outranks a running backfill: the backfill is what is being
  // interrupted, and the failure is the thing to fix.
  if (s.last_poll.ok === false) return "read_failed";
  if (s.backfill.state === "running") return "backfilling";
  if (!s.last_poll.at) return "waiting";
  return "healthy";
}

export const isConnected = (s: InboxStatus): boolean => s.gmail.connected;
export const isSheetOk = (s: InboxStatus): boolean => s.sheet.id !== null && s.sheet.check === "ok";

/** Whether the global model breaker is what is holding this inbox. OWNER
 *  RULE: red is only for true alarms, and a pause on the agent's own AI
 *  account is not this reader's failure.
 *
 *  Only while mail would otherwise land (Gmail connected, sheet writable):
 *  a revoked grant or an unwritable sheet is this inbox's own problem and
 *  keeps its own treatment. A failed last read counts as the breaker's when
 *  it happened at or after the pause began — the fire that tripped it is
 *  stamped with the very moment the pause starts, and every fire after is
 *  skipped without writing a read. A failure from before the pause is this
 *  inbox's own and keeps its red. With either time missing or unreadable,
 *  the failure is read as the breaker's. A backend that sends no
 *  `model_breaker` is never paused. */
export function modelPaused(s: InboxStatus): boolean {
  const breaker = s.model_breaker;
  if (breaker?.open !== true) return false;
  if (!s.enabled || !isConnected(s) || !isSheetOk(s)) return false;
  if (s.last_poll.ok !== false) return true;
  const since = typeof breaker.since === "string" ? Date.parse(breaker.since) : Number.NaN;
  const at = typeof s.last_poll.at === "string" ? Date.parse(s.last_poll.at) : Number.NaN;
  if (Number.isNaN(since) || Number.isNaN(at)) return true;
  return at >= since;
}

/* ---------------------------------------------------------------- sheet -- */

/** The sentence under the sheet input for what the last check found. `null`
 *  when there is nothing wrong to say. */
export function sheetCheckSentence(check: InboxSheetCheck | null, serviceAccount: string): string | null {
  switch (check) {
    case "ok":
      return null;
    case "not_shared":
      return `That sheet is not shared with ${serviceAccount}. Open it in Google Sheets, press Share, add that address as an Editor, then save again.`;
    case "not_found":
      return "No sheet was found at that link or ID. Check it is a Google Sheet, not a Doc or a folder, and that the ID was pasted whole.";
    case "not_editable":
      return `That sheet is shared with ${serviceAccount}, but only to view. Change its access to Editor, then save again.`;
    case "not_yours":
      return "That sheet is not one you own or can edit, so nothing was written to it. Use a sheet you own, then save again.";
    case "mr_source":
      return "That sheet is one the Marketing Research agent reads, so nothing was written to it — inbox mail is kept out of team-wide sheets. Use a sheet you own, then save again.";
    default:
      return "The sheet has not been checked since it was named. Press Check again.";
  }
}

/** Whether "Check again" can change the answer. A Marketing Research sheet is
 *  refused for what it is, not for how it is shared, so re-checking the same
 *  sheet only repeats the refusal — the fix is a different sheet. */
export const recheckHelps = (check: InboxSheetCheck | null): boolean =>
  check !== "ok" && check !== "mr_source";

/** The short form beside the row's tag, for when the full sentence is already
 *  under the input. */
export function sheetCheckShort(check: InboxSheetCheck | null): string {
  switch (check) {
    case "ok": return "Writable";
    case "not_shared": return "Not shared with the agent's address";
    case "not_found": return "No sheet at that link or ID";
    case "not_editable": return "Shared to view only";
    case "not_yours": return "Not a sheet you own";
    case "mr_source": return "A Marketing Research sheet";
    default: return "Not checked yet";
  }
}

/** The backend's sentence for an Inbox tab it could not put in newest-first
 *  order, exactly as sent, or `null` when there is nothing to say.
 *
 *  Both fields are read as possibly missing: a backend from before the rule
 *  sends neither, and this page is deployed ahead of it. `blocked` without a
 *  sentence says nothing, because the reason is the server's to give and is
 *  not guessed at here.
 *
 *  It is only said while mail is landing — Gmail connected and the sheet
 *  writable. The server keeps the sheet, and this note with it, through a
 *  disconnect, and the note's own words ("New mail is still added at the
 *  top") would not be true then. */
export function orderingNotice(s: InboxStatus): string | null {
  if (!isConnected(s) || !isSheetOk(s)) return null;
  if (s.sheet.ordering !== "blocked") return null;
  const note: unknown = s.sheet.ordering_note;
  return typeof note === "string" && note.trim() !== "" ? note : null;
}

/* -------------------------------------------------------------- notices -- */

/** A moment as a clock time in the reader's zone, with the day said only when
 *  it is not today: "14:05", "14:05 yesterday", "09:30 tomorrow", "14:05 on
 *  November 26". "" for a timestamp it cannot parse. A pause can outlast a
 *  day, so a bare clock time would point at the wrong one. */
export function clockDay(iso: string, now = new Date()): string {
  const t = clock(iso);
  if (!t) return "";
  const d = new Date(iso);
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  // Rounded, so a day either side of a clock change still counts as one.
  const days = Math.round((startOf(d) - startOf(now)) / 86_400_000);
  if (days === 0) return t;
  if (days === -1) return `${t} yesterday`;
  if (days === 1) return `${t} tomorrow`;
  return `${t} on ${d.toLocaleDateString("en-US", { day: "numeric", month: "long" })}`;
}

export type InboxNoticeKind = "model_paused" | "sheet_paused" | "deferred" | "filtered" | "ordering_blocked";

/** One line beside a running pipe. Never a state of its own: the headline and
 *  the facts read exactly as they would without it. */
export interface InboxNotice {
  kind: InboxNoticeKind;
  /** `attention` is the console's amber, "look at this"; `info` a quiet
   *  neutral note. There is no red: in none of these is mail lost. */
  tone: "attention" | "info";
  text: string;
  /** A smaller second line, or null. */
  small: string | null;
  /** Where it is drawn: under the headline when it is about the pipe as a
   *  whole, in the Sheet row when it is about the Inbox tab itself. */
  place: "pipe" | "sheet";
}

export const MODEL_PAUSED_TEXT =
  "Summaries are paused — the AI service isn't accepting requests right now. Your mail is safe and queued; rows fill in automatically when it's back.";
export const DEFERRED_TEXT =
  "Catching up — new mail is queued and will be added shortly. Nothing is lost.";
/** OWNER DECISION: a filter on the Inbox tab is fully supported. Said as
 *  information, and it never asks the reader to remove it. */
export const FILTERED_TEXT =
  "Your Inbox tab has a filter on — that's fine. New mail is still added at the top.";

const sheetPausedText = (when: string): string =>
  `Google Sheets isn't answering for this sheet right now. We'll try again ${when ? `at ${when}` : "shortly"}; your mail is queued.`;

/** The one notice the workspace shows, or `null`.
 *
 *  At most one, in this order: the AI service paused (global) > Google Sheets
 *  not answering for this sheet > a postponed poll > the Inbox tab's order
 *  (a filter she keeps, or a sort the server could not do). The first is the
 *  reason nothing else is moving, so it speaks for the rest.
 *
 *  Every field is read as possibly missing or malformed: a backend from
 *  before it sends no key, and that must show nothing. Like `orderingNotice`,
 *  it is only said while mail is landing — Gmail connected and the sheet
 *  writable — since "your mail is queued" is not true otherwise, and the
 *  headline already names the one thing to fix. No notice carries a button:
 *  each resolves on its own. */
export function inboxNotice(s: InboxStatus, now = new Date()): InboxNotice | null {
  if (!s.enabled || !isConnected(s) || !isSheetOk(s)) return null;

  const model = s.model_breaker;
  if (model?.open === true) {
    const since = typeof model.since === "string" ? clockDay(model.since, now) : "";
    return {
      kind: "model_paused", tone: "attention", place: "pipe",
      text: MODEL_PAUSED_TEXT, small: since ? `Paused since ${since}` : null,
    };
  }

  const sheet = s.sheet_breaker;
  if (sheet?.open === true) {
    // A time the clock has already passed is not promised: the next fire
    // after it is the retry, so it reads "shortly".
    const until = typeof sheet.open_until === "string" ? sheet.open_until : "";
    const when = Date.parse(until) > now.getTime() ? clockDay(until, now) : "";
    return { kind: "sheet_paused", tone: "attention", place: "pipe", text: sheetPausedText(when), small: null };
  }

  const count = s.deferred?.count;
  if (typeof count === "number" && count > 0) {
    return { kind: "deferred", tone: "info", place: "pipe", text: DEFERRED_TEXT, small: null };
  }

  // The server's own note for `filtered` is not quoted: the panel's sentence
  // is the owner's, and it is the same whatever the server's wording.
  if (s.sheet.ordering === "filtered") {
    return { kind: "filtered", tone: "info", place: "sheet", text: FILTERED_TEXT, small: null };
  }
  const blocked = orderingNotice(s);
  if (blocked) {
    return { kind: "ordering_blocked", tone: "attention", place: "sheet", text: blocked, small: null };
  }
  return null;
}

/* ------------------------------------------------------------- backfill -- */

/** Minutes until the backfill is done at the backend's cadence. A backfill
 *  still marked running has at least one more read to do, so the floor is one
 *  read rather than the zero the bare arithmetic gives when `done` has caught
 *  up with `total`. */
export function minutesToGo(done: number, total: number): number {
  const left = Math.max(0, total - done);
  return Math.max(1, Math.ceil(left / READ_SIZE)) * READ_EVERY_MIN;
}

/* ------------------------------------------------------------- headline -- */

/** The statement, split so the marked phrase can be a `<b>`. */
export interface Statement {
  pre: string;
  strong: string;
  post: string;
}

export interface Headline {
  /** The header's second line. */
  sub: string;
  statement: Statement;
  lede: string;
}

const messages = (v: number): string => `${n(v)} message${v === 1 ? "" : "s"}`;

/** `"…sentence."` → `"…sentence"`, so a server sentence can be quoted inside
 *  one of ours without ending it twice. */
export const trimStop = (s: string): string => s.trim().replace(/\.$/, "");

const HEALTHY_LEDE_HEAD =
  "Your sheet is the dashboard: Status and Notes are yours to fill, and the Upcoming tab lists deadlines nearest first.";

/** Google's permissions page, where a person removes a grant themselves. */
export const GOOGLE_PERMISSIONS_URL = "https://myaccount.google.com/permissions";

/** Said whenever the disconnect reply did not carry `google_revoked: true` —
 *  including an older backend that does not send the field at all. */
const UNCONFIRMED_REVOKE =
  "This hub's copy of your Google permission was deleted, but Google did not confirm the permission itself was removed. To remove it yourself, open myaccount.google.com/permissions and remove access for this app.";

/** The toast after a disconnect. Only an explicit `google_revoked: true`
 *  earns the claim that Google's permission is gone. */
export function disconnectNotice(res: { google_revoked?: boolean }): { text: string; tone: "ok" | "warn" } {
  return res.google_revoked === true
    ? { text: "Disconnected. Your Google permission was removed, and your sheet was left as it is.", tone: "ok" }
    : { text: `Disconnected, and your sheet was left as it is. ${UNCONFIRMED_REVOKE}`, tone: "warn" };
}

export function headline(
  state: InboxState,
  s: InboxStatus,
  /** `googleRevoked` is what the disconnect in this session answered; it is
   *  only read in the `disconnected` state, and anything but `true` is said
   *  as unconfirmed. */
  ctx: { email: string; now?: Date; googleRevoked?: boolean },
): Headline {
  const now = ctx.now ?? new Date();
  const address = s.gmail.address || "your account";

  switch (state) {
    case "off":
      return {
        sub: "not switched on for this account",
        statement: { pre: "Inbox Triage is ", strong: "not switched on", post: " for this account." },
        lede: `It is switched on per account by the people who run this workspace, not from here. If it should be on for you, ask them to add ${ctx.email}. Nothing on this page can be changed until then.`,
      };

    case "first_run":
      return {
        sub: "not connected",
        statement: { pre: "Nothing is being read yet. ", strong: "Two steps", post: " to start: connect Gmail, then name the sheet." },
        lede: "This agent reads your Gmail inbox and writes one row per message to a Google Sheet you own — date, sender, subject, a category, a summary, any deadline, and a link back to the message. The sheet is where you work; this page only shows whether the pipe is running. It never sends, labels, deletes or marks anything as read.",
      };

    case "disconnected":
      return {
        sub: "disconnected",
        statement: { pre: "Disconnected. ", strong: "Nothing is being read.", post: " Your sheet was not touched." },
        lede: ctx.googleRevoked === true
          ? "Connect Gmail again to resume."
          : `${UNCONFIRMED_REVOKE} Connect Gmail again to resume.`,
      };

    case "no_sheet":
      return {
        sub: "connected · no sheet yet",
        statement: { pre: "Gmail is connected as ", strong: address, post: ". Nothing is written until a sheet is named." },
        lede: "Make the sheet, share it with the address below as an Editor — the agent writes as that account, not as you — then paste its link here.",
      };

    case "sheet_bad": {
      const reason = sheetCheckSentence(s.sheet.check, s.service_account_email)
        ?? "The sheet could not be written to.";
      return {
        sub: "sheet not writable",
        statement: { pre: "The sheet ", strong: "can't be written to", post: ", so nothing new is landing." },
        lede: `${reason} Reading pauses until it is fixed.`,
      };
    }

    case "paused":
      // The notice under this says why, in full; the head only says what is
      // true for the reader, and that there is nothing for them to do.
      return {
        sub: "paused · mail is queued",
        statement: { pre: "", strong: "Paused", post: " — mail is queued." },
        lede: "Nothing to do on your side: reading resumes on its own, and nothing already in the sheet is affected.",
      };

    case "read_failed": {
      const when = s.last_poll.at ? ago(s.last_poll.at, now) : "";
      const again = s.next_poll_at ? until(s.next_poll_at, now) : "on the next read";
      const why = s.last_poll.error
        ? `${trimStop(s.last_poll.error)}.`
        : "No reason was recorded for the failure.";
      return {
        sub: `last read failed${when ? ` ${when}` : ""}`,
        statement: { pre: "The last read ", strong: "failed", post: `${when ? ` ${when}` : ""}. It tries again ${again}.` },
        lede: `${why} Nothing already in the sheet is affected.`,
      };
    }

    case "backfilling": {
      const { done, total } = s.backfill;
      if (total === null) {
        return {
          sub: `reading the last ${BACKFILL_DAYS} days · ${n(done)} so far`,
          statement: { pre: `Reading the last ${BACKFILL_DAYS} days. `, strong: messages(done), post: " so far." },
          lede: `About ${READ_SIZE} every five minutes. Rows appear in the sheet as each read lands — you can start working it now.`,
        };
      }
      return {
        sub: `reading the last ${BACKFILL_DAYS} days · ${n(done)} of ${n(total)}`,
        statement: { pre: `Reading the last ${BACKFILL_DAYS} days. `, strong: `${n(done)} of ${n(total)} messages`, post: " done." },
        lede: `About ${READ_SIZE} every five minutes, so roughly ${minutesToGo(done, total)} minutes to go. Rows appear in the sheet as each read lands — you can start working it now.`,
      };
    }

    case "waiting": {
      const when = s.next_poll_at ? until(s.next_poll_at, now) : "within five minutes";
      return {
        sub: "waiting for the first read",
        statement: { pre: "Set up. ", strong: "The first read", post: ` lands ${when}.` },
        lede: `Rows appear in the sheet as each read lands. ${HEALTHY_LEDE_HEAD}`,
      };
    }

    case "healthy": {
      const when = s.last_poll.at ? ago(s.last_poll.at, now) : "";
      const rows = s.rows_24h;
      const review = s.needs_review;
      // The needs-review clause describes rows that exist only when the count
      // is above zero; with none, the lede stops at the head.
      const reviewLine = review <= 0
        ? ""
        : ` ${review === 1 ? "One message is" : `${Cap(word(review))} messages are`} marked needs review — the summary could not be read, so the row carries only the sender, subject and link.`;
      return {
        sub: `running · last read ${when}`,
        statement: rows > 0
          ? { pre: "Running. ", strong: `${n(rows)} row${rows === 1 ? "" : "s"}`, post: ` written in the last 24 hours, last read ${when}.` }
          : { pre: "Running. ", strong: "Nothing new", post: ` in the last 24 hours — last read ${when}, the inbox is quiet.` },
        lede: `${HEALTHY_LEDE_HEAD}${reviewLine}`,
      };
    }
  }
}

/* ---------------------------------------------------------------- facts -- */

export interface Fact {
  label: string;
  value: string;
  /** The `st` dot beside the value, for the one fact that has an outcome.
   *  `paused` is the amber of the model breaker, never the red of `failed`. */
  tone?: "done" | "failed" | "paused";
}

/** The four figures under "What it has done". Only meaningful once something
 *  has been read — the caller draws a `Blank` before that. */
export function facts(s: InboxStatus, now = new Date()): Fact[] {
  const at = s.last_poll.at;
  const read = s.last_poll.messages_read;
  const last = at
    ? `${ago(at, now)}${read === null ? "" : ` · ${messages(read)}`}`
    : "never";
  return [
    {
      label: "Last read",
      value: last,
      // While paused the dot answers "is reading working right now" in amber,
      // whatever the last read's own outcome was.
      tone: modelPaused(s) ? "paused"
        : s.last_poll.ok === true ? "done" : s.last_poll.ok === false ? "failed" : undefined,
    },
    { label: "Rows written, last 24 h", value: n(s.rows_24h) },
    { label: "Marked needs review", value: n(s.needs_review) },
    { label: "Next read", value: s.next_poll_at ? until(s.next_poll_at, now) : "not scheduled" },
  ];
}

/** Whether there is anything to put under "What it has done" yet. The sheet
 *  has to be writable as well as Gmail connected: figures left over from a
 *  sheet that has since been changed or broken would read as current. */
export const hasRead = (s: InboxStatus): boolean =>
  s.gmail.connected && s.sheet.check === "ok" && s.last_poll.at !== null;

/* ------------------------------------------------------- the OAuth return -- */

/** What `/oauth/google` left in the hash query when it sent the browser back
 *  here: `#/w/inbox?connected=1` or `#/w/inbox?error=…`. */
export interface ReturnFlags {
  connected: boolean;
  error: string | null;
}

export const NO_RETURN: ReturnFlags = { connected: false, error: null };

export function readReturn(hash: string): ReturnFlags {
  const q = hash.indexOf("?");
  if (q < 0) return NO_RETURN;
  const params = new URLSearchParams(hash.slice(q + 1));
  const error = params.get("error");
  return {
    connected: params.get("connected") === "1",
    error: error !== null && error.trim() ? error : null,
  };
}

/** The hash with its query taken off, so a reload or a bookmark does not
 *  replay the toast. */
export function stripReturn(hash: string): string {
  const q = hash.indexOf("?");
  return q < 0 ? hash : hash.slice(0, q);
}

/* =========================================================== work tabs == */

/* The Work tabs band (a12 v2, S5). Once the agent has read the last 90 days
 * it proposes kinds of work as tabs, and she confirms on this one band: on
 * the first connect, and again after a reconnect. The words and states are
 * the UX spec's (`ux-tabs-screen.md`); the data is the S5 API contract's,
 * which wins where the two differ.
 *
 * House rule: every field is read with a default, because this page deploys
 * ahead of the backend. With neither `profile` nor `tabs` in the payload the
 * band is not drawn at all. Nothing here is red or amber: no state of the
 * band is an alarm, and nothing is lost in any of them. */

export const TAB_NAME_MIN = 2;
export const TAB_NAME_MAX = 30;
/** The server's own limit (`ABOUT_MAX_CHARS`), raised from 120 on 2026-12-11. */
export const TAB_ABOUT_MAX = 1000;
/** The "N characters left" line under her description appears this close to
 *  the limit, and not before: a counter from the first keystroke is noise. */
export const TAB_ABOUT_WARN = 100;
/** A description longer than this (the old limit, which always fitted) is
 *  drawn two lines high with "Show more", so one long row cannot push the
 *  rest of the band out of view. */
export const TAB_ABOUT_FOLD = 120;
/** Each sample subject is cut to this many characters, ellipsis included. */
export const EXAMPLE_CUT = 60;
export const DEFAULT_MAX_TABS = 7;
/** The agent's own tab titles. The payload's `tabs.reserved` wins. */
export const DEFAULT_RESERVED: readonly string[] = [
  "Inbox", "Upcoming", "Worktree", "Dashboard", "Act within 3 days", "Long-term",
];
const STALE_SUGGESTIONS_DAYS = 30;
const SLOW_TAB_MINUTES = 15;

export const TABS_READING_STORY = "Suggestions come after the first read of your mail.";
export const TABS_WORKING_STORY = "Working out your kinds of work.";
export const TABS_WORKING_BODY =
  "The agent is looking across your last 90 days of mail. This usually takes 5 to 10 minutes. You can leave this page; the suggestions will be here when you come back.";
export const TABS_READY_SECOND =
  "Tick the ones you want as tabs in your sheet. Rename any of them. Your Inbox tab, with your Status and Notes, does not change.";
export const TABS_READY_REST = "Mail that fits none of these stays on your Inbox and Worktree tabs, as it is today.";
export const TABS_LATER = "You can change all of this later.";
export const TABS_EDIT_STORY = "Rename a tab, turn one off, or add your own. Changes reach your sheet within 5 minutes.";
/** The one way into the form, drawn the same in every state of the band. */
export const TABS_EDIT = "Edit tabs";
/** Edit tabs before she has any tab: nothing to rename or turn off yet. */
export const TABS_EDIT_FIRST_STORY = "Add the tabs you want. They appear in your sheet within 5 minutes.";
/** While the first read runs: her own tabs do not have to wait for it. */
export const TABS_OWN_NOW_READING =
  "You can add your own tabs now. The agent's suggestions still come when reading finishes.";
export const TABS_OWN_NOW = "You can add your own tabs now.";
/** No suggestions for this account (or a backend that sends none): her own
 *  tabs only. */
export const TABS_OWN_STORY = "Add your own tabs to sort your mail by kind of work.";
export const TABS_NONE_TICKED_EDIT = "No tab is ticked. Tick at least one, or choose Cancel.";
/** A 404 from a write: the server does not keep work tabs for this account. */
export const TABS_OFF_REASON = "work tabs are not switched on for your account";
export const TABS_ABOUT_MORE = "Show more";
export const TABS_ABOUT_LESS = "Show less";
export const TABS_SUGGEST_AGAIN_NOTE =
  "The agent looks at your last 90 days again and adds any new kinds it finds to this list, unticked. Your current tabs are not changed.";
export const TABS_LOOKING = "Looking for more kinds of work. This usually takes 5 to 10 minutes.";
export const TABS_NOTHING_NEW = "Nothing new to suggest.";
export const TABS_NEW_READY = "New suggestions are ready.";
export const TABS_SUGGEST_LIMIT = "Asked 3 times today. You can ask again tomorrow.";
export const TABS_SAVED_NEW = "Saved. Your tabs appear in your sheet within 5 minutes.";
export const TABS_SAVED_EDIT = "Saved. Your sheet is updated within 5 minutes.";
export const TABS_CONFLICT = "This list was changed somewhere else since you opened it, so nothing was saved.";
export const TABS_OWN_HINT = "A description helps the agent decide what belongs here.";
export const TABS_FEW_NOTE = "Newsletters and automated alerts are not counted.";
export const TABS_EXAMPLES_FAILED = "Examples could not be loaded.";
/** "network or 5xx" when nothing better came back. */
export const TABS_NO_ANSWER = "the server did not answer";

export const tabsNothingSaved = (reason: string): string => `Nothing was saved — ${trimStop(reason) || TABS_NO_ANSWER}.`;

/** Why a write failed, for the failure line. A 404 is the server saying work
 *  tabs are not kept for this account: said plainly, and the band stays (her
 *  typing with it) rather than vanishing. A timeout keeps its own words; a
 *  refusal with a sentence of the server's keeps that; anything else is "the
 *  server did not answer", as the spec asks for network errors and 5xx. */
export function tabsReason(e: unknown): string {
  if (apiStatus(e) === 404) return TABS_OFF_REASON;
  if (isTimeoutError(e)) return e.message;
  if (e instanceof ApiError && e.body && e.message.trim() && e.message !== "Request failed") return e.message;
  return TABS_NO_ANSWER;
}
export const tabsBroughtBack = (name: string): string =>
  `Saved. ${name} comes back within 5 minutes, filled from your mail. What the old tab held is not restored.`;

/* ------------------------------------------------- reading the payload -- */

export interface Suggestion {
  key: string;
  name: string;
  about: string;
  conversations: number;
}

export interface TabItem {
  id: string;
  name: string;
  about: string;
  /** `null` for a state this build does not know: drawn with no word. */
  state: InboxTabState | null;
  open: number | null;
  yourMove: number | null;
  key: string | null;
  gid: number | null;
  createdAt: number | null;
  /** When its state last changed: "Taking longer than usual" counts from it,
   *  not from `createdAt` (a tab turned back on was created long ago). */
  stateAt: number | null;
}

export interface ProfileRead {
  /** `null` for a state this build does not know: said as nothing. */
  state: InboxProfileState | null;
  reason: InboxProfileReason | null;
  reasonText: string;
  seen: { conversations: number; days: number | null; span: number | null } | null;
  need: { conversations: number; days: number } | null;
  at: number | null;
  suggestions: Suggestion[];
  /** `null` when the server did not say. */
  suggestLeft: number | null;
}

export interface TabsListRead {
  items: TabItem[];
  answeredAt: number | null;
  dismissedAt: number | null;
  reconnectedAt: number | null;
  max: number;
  reserved: readonly string[];
  /** Names of the fixed tabs that exist or will exist for her. */
  fixedLive: string[];
  /** Her list's version as loaded; sent back on every PUT (0 before tabs). */
  version: number;
  routing: { done: number; total: number } | null;
}

export interface TabsRead {
  profile: ProfileRead | null;
  tabs: TabsListRead | null;
}

const PROFILE_STATES: readonly InboxProfileState[] =
  ["off", "waiting", "requested", "ready", "not_enough", "unavailable"];
const PROFILE_REASONS: readonly InboxProfileReason[] =
  ["few_conversations", "no_clear_groups", "model_paused", "no_time", "bad_answer", "error"];
const TAB_STATES: readonly InboxTabState[] =
  ["being_made", "filling", "ours", "deleted", "claimed", "failed", "off"];
/** The contract sends fixed tabs as plain names. An object form (`{name,
 *  state}`, the screen spec's draft) counts only in one of these states. */
const FIXED_LIVE = new Set(["live", "ours", "filling"]);

const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strOf = (v: unknown): string => (typeof v === "string" ? v : "");
const stamp = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
};
const oneOf = <T extends string>(v: unknown, all: readonly T[]): T | null =>
  typeof v === "string" && (all as readonly string[]).includes(v) ? v as T : null;

function readSuggestion(v: unknown): Suggestion | null {
  const o = obj(v);
  if (!o) return null;
  const key = strOf(o.key);
  const name = strOf(o.name).trim();
  if (!key || !name) return null;
  return { key, name, about: strOf(o.about).trim(), conversations: Math.max(0, num(o.conversations) ?? 0) };
}

function readItem(v: unknown): TabItem | null {
  const o = obj(v);
  if (!o) return null;
  const id = strOf(o.id);
  const name = strOf(o.name).trim();
  if (!id || !name) return null;
  return {
    id, name,
    about: strOf(o.about).trim(),
    state: oneOf(o.state, TAB_STATES),
    open: num(o.open),
    yourMove: num(o.your_move),
    key: strOf(o.key) || null,
    gid: num(o.gid),
    createdAt: stamp(o.created_at),
    stateAt: stamp(o.state_at),
  };
}

function readProfile(p: Record<string, unknown>): ProfileRead {
  const seen = obj(p.seen);
  const need = obj(p.need);
  const seenN = num(seen?.conversations);
  const needN = num(need?.conversations);
  const needD = num(need?.days);
  const list = Array.isArray(p.tabs) ? p.tabs : [];
  return {
    state: oneOf(p.state, PROFILE_STATES),
    reason: oneOf(p.reason_code, PROFILE_REASONS),
    reasonText: strOf(p.reason).trim(),
    seen: seenN === null ? null : { conversations: seenN, days: num(seen?.days), span: num(seen?.span_days) },
    need: needN === null || needD === null ? null : { conversations: needN, days: needD },
    at: stamp(p.at),
    suggestions: list.map(readSuggestion).filter((x): x is Suggestion => x !== null),
    suggestLeft: num(p.suggest_left),
  };
}

function readTabList(t: Record<string, unknown>): TabsListRead {
  const max = num(t.max_tabs);
  const reserved = Array.isArray(t.reserved)
    ? t.reserved.filter((r): r is string => typeof r === "string" && r.trim() !== "")
    : [];
  const fixed = Array.isArray(t.fixed) ? t.fixed : [];
  const routing = obj(t.routing);
  const done = num(routing?.done);
  const total = num(routing?.total);
  return {
    items: (Array.isArray(t.items) ? t.items : []).map(readItem).filter((x): x is TabItem => x !== null),
    answeredAt: stamp(t.answered_at),
    dismissedAt: stamp(t.dismissed_at),
    reconnectedAt: stamp(t.reconnected_at),
    max: max !== null && max >= 1 ? Math.floor(max) : DEFAULT_MAX_TABS,
    reserved: reserved.length ? reserved : DEFAULT_RESERVED,
    fixedLive: fixed
      .map((f) => {
        if (typeof f === "string") return f.trim();
        const o = obj(f);
        return o && FIXED_LIVE.has(strOf(o.state)) ? strOf(o.name).trim() : "";
      })
      .filter(Boolean),
    version: Math.max(0, Math.floor(num(t.version) ?? 0)),
    routing: done !== null && total !== null ? { done, total } : null,
  };
}

/** The two new keys of the status payload, each `null` when absent or not an
 *  object, and every field inside given its default. */
export function readTabs(s: InboxStatus): TabsRead {
  const p = obj(s.profile);
  const t = obj(s.tabs);
  return { profile: p ? readProfile(p) : null, tabs: t ? readTabList(t) : null };
}

/** A tab the agent still keeps (or is about to): not turned off, not deleted
 *  by her in Sheets. */
export const isKept = (t: TabItem): boolean => t.state !== "off" && t.state !== "deleted";

/* ------------------------------------------------------------- words -- */

const fold = (s: string): string => cleanTabText(s).toLowerCase();

/** "A", "A and B", "A, B and C". */
export function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

const conversations = (v: number): string => `${n(v)} conversation${v === 1 ? "" : "s"}`;
const daysWord = (v: number): string => `${n(v)} day${v === 1 ? "" : "s"}`;

/** The "Always on" line, from the fixed tabs the server says are live. `short`
 *  is the confirmed list's form. `null` when none is live yet. */
export function alwaysOnLine(names: string[], short = false): string | null {
  if (!names.length) return null;
  const list = listNames(names);
  if (short) return `Always on: ${list}.`;
  return names.length === 1
    ? `Always on: ${list}. It is already in your sheet.`
    : `Always on: ${list}. These are already in your sheet.`;
}

/** "9 December", the date a stale set of suggestions was made. */
const dayMonth = (t: number): string =>
  new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "long" });

export function readyStory(p: ProfileRead | null): string {
  const seen = p?.seen;
  if (!seen) return "The agent read your recent mail. Most of your work falls into these kinds.";
  if (seen.span === null) {
    return `The agent read ${conversations(seen.conversations)} from your recent mail. Most of your work falls into these kinds.`;
  }
  return `The agent read your last ${n(seen.span)} days of mail: ${conversations(seen.conversations)}. Most of your work falls into these kinds.`;
}

/** "Suggested on 9 December." when the suggestions are more than 30 days old. */
export function staleLine(p: ProfileRead | null, now = new Date()): string | null {
  if (!p || p.at === null) return null;
  return now.getTime() - p.at > STALE_SUGGESTIONS_DAYS * 86_400_000 ? `Suggested on ${dayMonth(p.at)}.` : null;
}

/** The count beside a confirmed tab. */
export function tabCounts(open: number, yourMove: number | null): string {
  if (open <= 0) return "Nothing open";
  if (yourMove === null || yourMove <= 0) return `${n(open)} open`;
  return `${n(open)} open · ${yourMove === 1 ? "1 needs you" : `${n(yourMove)} need you`}`;
}

/** The sheet's own address pointed at one tab. */
export const sheetTabHref = (url: string, gid: number): string => `${url.split("#")[0]}#gid=${gid}`;

/** One confirmed tab as the short list draws it. */
export interface TabLine {
  id: string;
  name: string;
  about: string;
  /** Plain right-hand text: counts, or "Filling in". */
  right: string | null;
  /** A `.tag` word on the right instead. */
  tag: string | null;
  /** A `.hook__note` under the name. */
  note: string | null;
  /** Only for a tab that exists in the sheet and whose `gid` is known. */
  href: string | null;
  muted: boolean;
  action: "bring_back" | "rename" | null;
}

const TAKING_LONGER = "Taking longer than usual. The agent tries again at every read.";

export function tabLine(t: TabItem, sheetUrl: string | null, now = new Date()): TabLine {
  const base: TabLine = {
    id: t.id, name: t.name, about: t.about, right: null, tag: null, note: null, href: null, muted: false, action: null,
  };
  const link = sheetUrl && t.gid !== null ? sheetTabHref(sheetUrl, t.gid) : null;
  switch (t.state) {
    case "being_made": {
      const slow = t.stateAt !== null && now.getTime() - t.stateAt > SLOW_TAB_MINUTES * 60_000;
      return { ...base, tag: "Being made", note: slow ? TAKING_LONGER : null };
    }
    // The contract's `failed`: the spec has one honest sentence for a tab that
    // did not get made, and it is this one.
    case "failed":
      return { ...base, tag: "Being made", note: TAKING_LONGER };
    case "filling":
      return { ...base, right: "Filling in", href: link };
    case "ours":
      return { ...base, right: t.open === null ? "Filling in" : tabCounts(t.open, t.yourMove), href: link };
    case "off":
      return { ...base, tag: "Off", muted: true };
    case "deleted":
      return {
        ...base, tag: "Deleted in your sheet", muted: true, action: "bring_back",
        note: "You deleted this tab in your sheet, so the agent stopped filling it.",
      };
    case "claimed":
      return {
        ...base, tag: "Name already used", action: "rename",
        note: `Your sheet already has a tab named “${t.name}” that the agent did not make, so it did not add this one.`,
      };
    default:
      return base;
  }
}

/* ---------------------------------------------------------- the band -- */

/** Where the headline already names the one thing to fix, the band is not
 *  drawn: nothing about tabs matters until mail can land, and a tab could
 *  not be filled. These are the only states without the band. */
export const TABS_HIDDEN_IN: readonly InboxState[] = ["off", "first_run", "disconnected", "no_sheet", "sheet_bad"];

/** What the band says, by state. Every one of them is drawn with the "Edit
 *  tabs" button (`edit`, on `WorkTabsBand`): she can always shape her own
 *  list, whatever the agent is doing. */
export type WorkTabsBody =
  /** 5.1 (a): the first 90-day read is still running. `own`: her tabs need
   *  not wait for it. */
  | { kind: "reading"; story: string; body: string; own: string; fixed: string | null }
  /** 5.1 (b): the suggestions are being worked out. */
  | { kind: "working"; story: string; body: string; own: string }
  /** No suggestions here: work tabs' proposal is off for this account, the
   *  payload has no `tabs` or no `profile` key (an older backend), or a
   *  profile state this build does not know. Her own tabs only. */
  | { kind: "own"; story: string; fixed: string | null }
  /** 5.2: the question itself. Drawn as the form. */
  | {
      kind: "ready"; story: string; stale: string | null; second: string; fixed: string | null; rest: string;
      suggestions: Suggestion[]; canSuggest: boolean;
    }
  /** 5.11: too little mail yet. */
  | { kind: "few"; story: string; body: string; note: string; add: string; fixed: string | null }
  /** 5.12: plenty of mail, no groups distinct enough. */
  | { kind: "no_groups"; story: string; body: string; add: string; canSuggest: boolean }
  /** 5.13: an honest failure. */
  | { kind: "unavailable"; story: string; body: string; canSuggest: boolean }
  /** 5.8: "Not now" was pressed for this connection. */
  | { kind: "declined"; line: string; action: "see" | "add" }
  /** After a reconnect with tabs: keep them, or change them. */
  | { kind: "reconnect"; story: string; ask: string; rows: TabLine[]; keepToast: string }
  /** 5.7: tabs exist. `fresh` counts suggestions newer than her last answer
   *  that are not tabs yet; `working` is a Suggest again still running. */
  | { kind: "list"; story: string; rows: TabLine[]; fixed: string | null; working: boolean; fresh: number; canSuggest: boolean };

/** The band as drawn: what it says, plus the words of its "Edit tabs" button,
 *  which every drawn state has. */
export type WorkTabsBand = WorkTabsBody & { edit: string };

/** At or after the moment of the reconnect, if there was one. */
const thisConnection = (at: number | null, reconnectedAt: number | null): boolean =>
  at !== null && (reconnectedAt === null || at >= reconnectedAt);

/** Suggestions that are not a tab already: neither the same key nor, folded,
 *  the same name. */
export function unmatched(suggestions: Suggestion[], taken: { key: string | null; name: string }[]): Suggestion[] {
  const keys = new Set(taken.map((t) => t.key).filter((k): k is string => k !== null));
  const names = new Set(taken.map((t) => fold(t.name)));
  return suggestions.filter((s) => !keys.has(s.key) && !names.has(fold(s.name)));
}

const UNAVAILABLE_REASON: Partial<Record<InboxProfileReason, string>> = {
  model_paused: "The AI service isn't accepting requests right now.",
  no_time: "It ran out of time on this read.",
  bad_answer: "The answer it got back did not pass its own checks, so nothing is shown.",
};

function unavailableBody(p: ProfileRead, inboxPaused: boolean): string {
  // While the AI service is paused, mail is not being read; "your mail is
  // still read" would be false, so the paused form is said whatever the code.
  if (p.reason === "model_paused" || inboxPaused) {
    return "The AI service isn't accepting requests right now. The agent asks again on its own when it is back.";
  }
  const known = p.reason ? UNAVAILABLE_REASON[p.reason] : undefined;
  const sentence = known ?? (p.reasonText ? `${trimStop(p.reasonText)}.` : "No reason was recorded.");
  return `${sentence} Nothing else is affected: your mail is still read and your sheet is still updated.`;
}

/** Few conversations or no clear groups. The two are never said the same way:
 *  a reader with 1,800 conversations must not read "not enough mail". With
 *  no code, the numbers decide. */
function isNoGroups(p: ProfileRead): boolean {
  if (p.reason === "no_clear_groups") return true;
  if (p.reason === "few_conversations") return false;
  return p.seen !== null && p.need !== null
    && p.seen.conversations >= p.need.conversations
    && (p.seen.days === null || p.seen.days >= p.need.days);
}

function fewBody(p: ProfileRead): string {
  const tail = p.need
    ? `It suggests tabs once it has seen about ${n(p.need.conversations)} conversations over at least ${n(p.need.days)} days, and it does that on its own.`
    : "It suggests tabs once it has seen more, and it does that on its own.";
  if (!p.seen) return p.need ? tail : "It suggests tabs once it has seen enough of your mail, and it does that on its own.";
  const over = p.seen.days === null ? "" : ` over ${daysWord(p.seen.days)}`;
  return `So far the agent has seen ${conversations(p.seen.conversations)}${over}. ${tail}`;
}

function noGroupsBody(p: ProfileRead): string {
  const tail = "did not find groups distinct enough to make into tabs. It does not guess.";
  if (!p.seen) return `The agent ${tail}`;
  const from = p.seen.span === null ? "your recent mail" : `your last ${n(p.seen.span)} days`;
  return `The agent read ${conversations(p.seen.conversations)} from ${from} and ${tail}`;
}

/** The list's story: pending first, then how many it keeps up to date, then
 *  the sorting progress when the server sends it. */
function listStory(items: TabItem[], routing: TabsListRead["routing"]): string {
  const pending = items.some((t) => t.state === "being_made" || t.state === "failed");
  const made = items.filter((t) => t.state === "filling" || t.state === "ours").length;
  const head = pending
    ? "Saved. The agent adds these to your sheet at its next read, within 5 minutes, then fills them."
    : made === 1 ? "The agent keeps 1 work tab up to date in your sheet."
    : made > 1 ? `The agent keeps ${n(made)} work tabs up to date in your sheet.`
    : "The agent is not keeping any work tab up to date.";
  const sorting = routing && routing.total > 0 && routing.done < routing.total
    ? ` Sorting your open conversations into them: ${n(routing.done)} of ${n(routing.total)}.`
    : "";
  return head + sorting;
}

/** What the Work tabs band says, or `null` when it is not drawn: only in
 *  `TABS_HIDDEN_IN`, where the headline names something more basic.
 *
 *  In order: hidden > her own tabs only (no `tabs` key, or the proposal is
 *  off for this account) > the reconnect question (tabs exist, Gmail was
 *  connected again and she has not answered since) > the confirmed list >
 *  declined for this connection > the profile's own state. */
export function tabsBand(s: InboxStatus, state: InboxState, now = new Date()): WorkTabsBand | null {
  if (TABS_HIDDEN_IN.includes(state)) return null;
  return { ...bandBody(s, state, now), edit: TABS_EDIT };
}

function bandBody(s: InboxStatus, state: InboxState, now: Date): WorkTabsBody {
  const { profile, tabs } = readTabs(s);
  const ownOnly = (): WorkTabsBody => ({ kind: "own", story: TABS_OWN_STORY, fixed: alwaysOnLine(tabs?.fixedLive ?? []) });
  // No `tabs` key: the backend keeps no work tabs for this account (or is
  // older than them); proposal off: the agent suggests none. Either way the
  // agent has nothing to say, and she can still make her own.
  if (!tabs || profile?.state === "off") return ownOnly();

  const items = tabs?.items ?? [];
  const reconnectedAt = tabs?.reconnectedAt ?? null;
  const answered = thisConnection(tabs?.answeredAt ?? null, reconnectedAt);
  const dismissed = thisConnection(tabs?.dismissedAt ?? null, reconnectedAt);
  const suggestions = profile?.suggestions ?? [];
  const fixed = tabs?.fixedLive ?? [];
  const canSuggest = profile?.suggestLeft !== 0;
  const kept = items.filter(isKept);

  if (reconnectedAt !== null && !answered && !dismissed && kept.length > 0) {
    const one = kept.length === 1;
    return {
      kind: "reconnect",
      story: "Gmail is connected again. Your work tabs are kept as they were.",
      ask: one
        ? "Shall the agent go on filling this tab, or do you want to change it?"
        : `Shall the agent go on filling these ${n(kept.length)} tabs, or do you want to change them?`,
      rows: kept.map((t) => ({ ...tabLine(t, null, now), right: null, tag: null, note: null })),
      keepToast: one ? "Saved. The agent goes on filling your work tab." : "Saved. The agent goes on filling your work tabs.",
    };
  }

  if (items.length > 0) {
    const answeredAt = tabs?.answeredAt ?? null;
    const newer = profile?.state === "ready" && profile.at !== null && (answeredAt === null || profile.at > answeredAt);
    return {
      kind: "list",
      story: listStory(items, tabs?.routing ?? null),
      rows: items.map((t) => tabLine(t, s.sheet.url, now)),
      fixed: alwaysOnLine(fixed, true),
      working: profile?.state === "requested",
      fresh: newer ? unmatched(suggestions, items).length : 0,
      canSuggest,
    };
  }

  if (dismissed) {
    const k = suggestions.length;
    return k >= 2
      ? { kind: "declined", action: "see", line: `No work tabs. The agent's ${n(k)} suggestions are kept in case you want them.` }
      : k === 1
        ? { kind: "declined", action: "see", line: "No work tabs. The agent's suggestion is kept in case you want it." }
        : { kind: "declined", action: "add", line: "No work tabs. You can add one whenever you like." };
  }

  if (!profile) return ownOnly();
  const noGroups = (): WorkTabsBody => ({
    kind: "no_groups",
    story: "No clear kinds of work to suggest.",
    body: noGroupsBody(profile),
    add: "You can add tabs of your own, or ask again once more mail has come in.",
    canSuggest,
  });

  switch (profile.state) {
    case "waiting": {
      const { done, total } = s.backfill;
      const tail = "When that finishes, the agent works out your kinds of work and shows them here.";
      return {
        kind: "reading",
        story: TABS_READING_STORY,
        body: total === null ? `${messages(done)} read so far. ${tail}` : `${n(done)} of ${n(total)} messages read. ${tail}`,
        own: TABS_OWN_NOW_READING,
        fixed: alwaysOnLine(fixed),
      };
    }
    case "requested":
      return { kind: "working", story: TABS_WORKING_STORY, body: TABS_WORKING_BODY, own: TABS_OWN_NOW };
    case "ready":
      if (!suggestions.length) return noGroups();
      return {
        kind: "ready",
        story: readyStory(profile),
        stale: staleLine(profile, now),
        second: TABS_READY_SECOND,
        fixed: alwaysOnLine(fixed),
        rest: TABS_READY_REST,
        suggestions,
        canSuggest,
      };
    case "not_enough":
      if (isNoGroups(profile)) return noGroups();
      return {
        kind: "few",
        story: "Not enough mail yet to tell your kinds of work apart.",
        body: fewBody(profile),
        note: TABS_FEW_NOTE,
        add: "You can add a tab of your own now.",
        fixed: alwaysOnLine(fixed),
      };
    case "unavailable":
      return {
        kind: "unavailable",
        story: "The agent could not suggest tabs this time.",
        body: unavailableBody(profile, state === "paused"),
        canSuggest,
      };
    default:
      // A state this build does not know: say nothing about suggestions.
      return ownOnly();
  }
}

/* ------------------------------------------------------- names: rules -- */

/** Before any rule: line breaks become spaces, control and direction-override
 *  characters go, runs of spaces collapse, both ends are trimmed. */
export function cleanTabText(raw: string): string {
  return raw
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Characters, as a person counts them (code points, not UTF-16 units). */
export const charCount = (s: string): number => [...s].length;

/** The contract's 422 codes, plus the two only this side checks before
 *  sending (an empty ticked row, an over-long description). */
export type TabErrorCode =
  | "empty" | "too_short" | "too_long" | "bad_character" | "leading_symbol" | "duplicate" | "reserved"
  | "used_in_sheet" | "too_many" | "about_too_long";

/** The spec's exact sentence for each rule. */
export function tabErrorText(code: TabErrorCode, ctx: { n?: number; name?: string; max?: number } = {}): string {
  switch (code) {
    case "empty": return "Give this tab a name.";
    case "too_short": return `Use at least ${TAB_NAME_MIN} characters.`;
    case "too_long": return `Keep the name to ${TAB_NAME_MAX} characters. This one has ${n(ctx.n ?? 0)}.`;
    case "bad_character": return "A tab name can't use \\ / ? * [ ] or a colon.";
    case "leading_symbol": return "Start the name with a letter or a number.";
    case "duplicate": return `Two tabs can't share a name. “${ctx.name ?? ""}” is already in this list.`;
    case "reserved": return `“${ctx.name ?? ""}” is one of the agent's own tabs. Choose another name.`;
    case "used_in_sheet":
      return `Your sheet already has a tab named “${ctx.name ?? ""}”. Choose another name, or rename that tab in your sheet.`;
    case "too_many": return limitLine(ctx.max ?? DEFAULT_MAX_TABS);
    case "about_too_long": return `Keep the description to ${TAB_ABOUT_MAX} characters. This one has ${n(ctx.n ?? 0)}.`;
  }
}

const BAD_CHARS = /[\\/?*[\]:]/;
const LEADING_SYMBOL = /^[=+\-@']/;

/** The first rule a name breaks, or `null`. `others` are the names it must
 *  not repeat (case and spacing ignored); `reserved` the agent's own tabs. */
export function nameProblem(
  raw: string,
  ctx: { others: string[]; reserved: readonly string[] },
): { code: TabErrorCode; text: string } | null {
  const name = cleanTabText(raw);
  const len = charCount(name);
  const say = (code: TabErrorCode, extra: { n?: number; name?: string } = {}) => ({ code, text: tabErrorText(code, extra) });
  if (len === 0) return say("empty");
  if (len < TAB_NAME_MIN) return say("too_short");
  if (len > TAB_NAME_MAX) return say("too_long", { n: len });
  if (BAD_CHARS.test(name)) return say("bad_character");
  if (LEADING_SYMBOL.test(name)) return say("leading_symbol");
  const folded = name.toLowerCase();
  const own = ctx.reserved.find((r) => fold(r) === folded);
  if (own) return say("reserved", { name: cleanTabText(own) });
  if (ctx.others.some((o) => fold(o) === folded)) return say("duplicate", { name });
  return null;
}

export function aboutProblem(raw: string): { code: TabErrorCode; text: string } | null {
  const len = charCount(cleanTabText(raw));
  return len > TAB_ABOUT_MAX ? { code: "about_too_long", text: tabErrorText("about_too_long", { n: len }) } : null;
}

/** The quiet line under her description: nothing until it is within
 *  `TAB_ABOUT_WARN` of the limit, then what is left, then how far over.
 *  Counted as the server counts, after cleaning. */
export function aboutCharsLeft(raw: string): string | null {
  const left = TAB_ABOUT_MAX - charCount(cleanTabText(raw));
  if (left > TAB_ABOUT_WARN) return null;
  if (left >= 0) return `${n(left)} character${left === 1 ? "" : "s"} left`;
  return `${n(-left)} character${left === -1 ? "" : "s"} too many`;
}

/** Whether a description is drawn folded, two lines high with "Show more". */
export const aboutFolds = (about: string): boolean => charCount(about) > TAB_ABOUT_FOLD;

export const limitLine = (max: number): string =>
  `${n(max)} work tabs is the most the agent keeps. Untick one to add another.`;

/* -------------------------------------------------------------- form -- */

export type TabRowOrigin = "suggestion" | "tab" | "own";

/** One row of the form. `was` is how it stood when the form opened, so the
 *  row notes and "No changes yet." can be decided. */
export interface TabRow {
  /** A short client id (`s0`, `t3`, `o1`): safe inside a DOM id. */
  rid: string;
  origin: TabRowOrigin;
  key: string | null;
  id: string | null;
  name: string;
  about: string;
  /** Suggestions only. */
  conversations: number | null;
  on: boolean;
  /** An existing tab's state; `null` for the others. */
  state: InboxTabState | null;
  /** An existing tab's right-hand word, frozen with the form. */
  side: string | null;
  was: { name: string; about: string; on: boolean };
}

export interface TabRowErrors {
  name?: string;
  about?: string;
}

export interface TabForm {
  /** `new`: "Make these tabs" / "Not now". `edit`: "Save changes" / "Cancel". */
  mode: "new" | "edit";
  /** `tabs.version` when the form opened. Sent back on save, so a list that
   *  moved meanwhile is refused (409) rather than overwritten. */
  version: number;
  rows: TabRow[];
  errors: Record<string, TabRowErrors>;
}

const suggestionRow = (s: Suggestion, rid: string, on: boolean): TabRow => ({
  rid, origin: "suggestion", key: s.key, id: null, name: s.name, about: s.about, conversations: s.conversations,
  on, state: null, side: null, was: { name: s.name, about: s.about, on },
});

/** The question's form: every suggestion ticked, except that when the agent
 *  proposes more than `max`, only the `max` largest by conversation count
 *  start ticked. */
export function newTabForm(suggestions: Suggestion[], max: number, version = 0): TabForm {
  const ticked = new Set(
    suggestions
      .map((s, i) => ({ i, c: s.conversations }))
      .sort((a, b) => b.c - a.c || a.i - b.i)
      .slice(0, max)
      .map((x) => x.i),
  );
  return { mode: "new", version, rows: suggestions.map((s, i) => suggestionRow(s, `s${i}`, ticked.has(i))), errors: {} };
}

/** "Edit tabs": every tab a row, ticked while the agent keeps it, then the
 *  suggestions not yet made into tabs, unticked. */
export function editTabForm(items: TabItem[], suggestions: Suggestion[], version = 0): TabForm {
  const rows: TabRow[] = items.map((t, i) => {
    const line = tabLine(t, null);
    const on = isKept(t);
    return {
      rid: `t${i}`, origin: "tab", key: t.key, id: t.id, name: t.name, about: t.about, conversations: null,
      on, state: t.state, side: line.tag ?? line.right, was: { name: t.name, about: t.about, on },
    };
  });
  const extra = unmatched(suggestions, items).map((s, j) => suggestionRow(s, `s${j}`, false));
  return { mode: "edit", version, rows: [...rows, ...extra], errors: {} };
}

/** Edit tabs before she has any tab: no tab rows in the form. */
export const isFirstList = (form: TabForm): boolean => !form.rows.some((r) => r.origin === "tab");

/** "Edit tabs", pressed from any state of the band. With tabs, it is
 *  `editTabForm`. With none yet, the same form plus one empty row of her own
 *  to type in, so it never opens on nothing: the suggestions, if any,
 *  unticked in the agent's order, then the empty row. `focus` is the field to
 *  put her in: the empty row's name when there is one. */
export function startEditForm(
  items: TabItem[], suggestions: Suggestion[], max: number, version = 0,
): { form: TabForm; focus: string | null } {
  const base = editTabForm(items, suggestions, version);
  if (items.length > 0) return { form: base, focus: base.rows[0] ? `${base.rows[0].rid}:check` : null };
  const { form, rid } = addOwnRow(base, max);
  return { form, focus: rid ? `${rid}:name` : base.rows[0] ? `${base.rows[0].rid}:check` : null };
}

/** A row of her own with nothing typed in it. In Edit tabs such a row is not
 *  a change, is not checked and is not sent, so the empty row the form opens
 *  with never stands in the way of ticking a suggestion. (In the question it
 *  is still checked: there she pressed "Add a tab of my own" for it.) */
const blankOwn = (r: TabRow): boolean =>
  r.origin === "own" && cleanTabText(r.name) === "" && cleanTabText(r.about) === "";
const idle = (form: TabForm, r: TabRow): boolean => form.mode === "edit" && blankOwn(r);

const nextRid = (form: TabForm, prefix: string): string => {
  let i = 0;
  const used = new Set(form.rows.map((r) => r.rid));
  while (used.has(`${prefix}${i}`)) i += 1;
  return `${prefix}${i}`;
};

export const tickedCount = (form: TabForm): number => form.rows.filter((r) => r.on && !idle(form, r)).length;
export const atLimit = (form: TabForm, max: number): boolean => tickedCount(form) >= max;

/** Tick or untick. Ticking past `max` is refused: the row stays as it was. */
export function tickRow(form: TabForm, rid: string, on: boolean, max: number): TabForm {
  const row = form.rows.find((r) => r.rid === rid);
  if (!row || row.on === on) return form;
  if (on && atLimit(form, max)) return form;
  const errors = { ...form.errors };
  // An unticked row is not validated, so it carries no error.
  if (!on) delete errors[rid];
  return { ...form, rows: form.rows.map((r) => (r.rid === rid ? { ...r, on } : r)), errors };
}

/** An error clears as soon as its field changes. */
export function renameRow(form: TabForm, rid: string, name: string): TabForm {
  const { name: _gone, ...rest } = form.errors[rid] ?? {};
  return {
    ...form,
    rows: form.rows.map((r) => (r.rid === rid ? { ...r, name } : r)),
    errors: { ...form.errors, [rid]: rest },
  };
}

export function describeRow(form: TabForm, rid: string, about: string): TabForm {
  const { about: _gone, ...rest } = form.errors[rid] ?? {};
  return {
    ...form,
    rows: form.rows.map((r) => (r.rid === rid ? { ...r, about } : r)),
    errors: { ...form.errors, [rid]: rest },
  };
}

/** "Add a tab of my own": a ticked, empty row at the end. Refused at `max`.
 *  Returns the form and the new row's id (or `null` when refused). */
export function addOwnRow(form: TabForm, max: number): { form: TabForm; rid: string | null } {
  if (atLimit(form, max)) return { form, rid: null };
  const rid = nextRid(form, "o");
  const row: TabRow = {
    rid, origin: "own", key: null, id: null, name: "", about: "", conversations: null,
    on: true, state: null, side: null, was: { name: "", about: "", on: true },
  };
  return { form: { ...form, rows: [...form.rows, row] }, rid };
}

/** "Remove": only a row of her own that was never saved. */
export function removeRow(form: TabForm, rid: string): TabForm {
  const row = form.rows.find((r) => r.rid === rid);
  if (!row || row.origin !== "own") return form;
  const errors = { ...form.errors };
  delete errors[rid];
  return { ...form, rows: form.rows.filter((r) => r.rid !== rid), errors };
}

/** New suggestions that arrived while the form was open, added unticked at
 *  the end; what she typed is untouched. */
export function appendSuggestions(form: TabForm, suggestions: Suggestion[]): TabForm {
  const fresh = unmatched(suggestions, form.rows);
  if (!fresh.length) return form;
  let next = form;
  for (const s of fresh) next = { ...next, rows: [...next.rows, suggestionRow(s, nextRid(next, "s"), false)] };
  return next;
}

/** Suggestions the open form does not list yet. */
export const freshForForm = (form: TabForm, suggestions: Suggestion[]): number =>
  unmatched(suggestions, form.rows).length;

/** One field, when it loses focus. A name must not repeat any other ticked
 *  row's; an unticked row is not validated. */
export function checkRow(form: TabForm, rid: string, reserved: readonly string[]): TabForm {
  const row = form.rows.find((r) => r.rid === rid);
  if (!row) return form;
  if (!row.on || idle(form, row)) {
    const errors = { ...form.errors };
    delete errors[rid];
    return { ...form, errors };
  }
  const others = form.rows.filter((r) => r.on && r.rid !== rid && !idle(form, r)).map((r) => r.name);
  const name = nameProblem(row.name, { others, reserved });
  const about = row.origin === "own" ? aboutProblem(row.about) : null;
  const errs: TabRowErrors = {};
  if (name) errs.name = name.text;
  if (about) errs.about = about.text;
  return { ...form, errors: { ...form.errors, [rid]: errs } };
}

/** Every ticked row, on the primary action. A repeated name is marked on the
 *  later row, so the first keeps its name and the second is the one to fix. */
export function checkForm(form: TabForm, reserved: readonly string[], max: number): TabForm {
  const errors: Record<string, TabRowErrors> = {};
  const seen: string[] = [];
  let ticked = 0;
  for (const row of form.rows) {
    if (!row.on || idle(form, row)) continue;
    ticked += 1;
    const errs: TabRowErrors = {};
    const name = nameProblem(row.name, { others: seen, reserved });
    if (name) errs.name = name.text;
    else if (ticked > max) errs.name = limitLine(max);
    if (row.origin === "own") {
      const about = aboutProblem(row.about);
      if (about) errs.about = about.text;
    }
    seen.push(row.name);
    if (errs.name || errs.about) errors[row.rid] = errs;
  }
  return { ...form, errors };
}

/** The first field in error, in screen order, for focus. */
export function firstError(form: TabForm): { rid: string; field: "name" | "about" } | null {
  for (const row of form.rows) {
    const e = form.errors[row.rid];
    if (e?.name) return { rid: row.rid, field: "name" };
    if (e?.about) return { rid: row.rid, field: "about" };
  }
  return null;
}

/** In Edit tabs: whether anything differs from how the form opened. A row of
 *  her own counts once something is typed in it. */
export function isDirty(form: TabForm): boolean {
  return form.rows.some((r) =>
    (r.origin === "own" && !blankOwn(r))
    || r.on !== r.was.on
    || (r.on && (cleanTabText(r.name) !== cleanTabText(r.was.name) || cleanTabText(r.about) !== cleanTabText(r.was.about))));
}

/** The line above the buttons (`role="status"`). `blocked` puts
 *  `aria-disabled` on the primary; `limit` means the line is the cap's, which
 *  the disabled checkboxes and "Add a tab of my own" point at. `null`: no
 *  line (Edit tabs with changes, under the cap). */
export function countLine(form: TabForm, max: number): { text: string; blocked: boolean; limit: boolean } | null {
  const k = tickedCount(form);
  if (form.mode === "edit") {
    if (!isDirty(form)) return { text: "No changes yet.", blocked: true, limit: false };
    // Her first list, with nothing in it that would be sent: saving it would
    // only record an empty answer.
    if (isFirstList(form) && !form.rows.some((r) => r.on && !idle(form, r))) {
      return { text: TABS_NONE_TICKED_EDIT, blocked: true, limit: false };
    }
    return k >= max ? { text: limitLine(max), blocked: false, limit: true } : null;
  }
  if (k === 0) return { text: "No tab is ticked. Tick at least one, or choose Not now.", blocked: true, limit: false };
  if (k >= max) return { text: limitLine(max), blocked: false, limit: true };
  return { text: k === 1 ? "1 tab will be added to your sheet." : `${n(k)} tabs will be added to your sheet.`, blocked: false, limit: false };
}

/** The note under a row in Edit tabs as she changes it, or `null`. */
export function rowNote(row: TabRow): string | null {
  if (row.origin !== "tab") return null;
  const made = row.state === "filling" || row.state === "ours";
  if (row.was.on && !row.on && made) {
    return "The agent will stop updating this tab. It stays in your sheet until you delete it there.";
  }
  if (!row.was.on && row.on && row.state === "off") return "The agent will keep this tab up to date again.";
  if (!row.was.on && row.on && row.state === "deleted") return "The agent will add this tab again, filled from your mail.";
  const renamed = cleanTabText(row.name) !== "" && cleanTabText(row.name) !== cleanTabText(row.was.name);
  if (row.on && made && renamed) return "The tab is renamed in your sheet too.";
  return null;
}

/** The checkbox's name. Sample subjects are never part of it. */
export function tickLabel(row: TabRow, mode: TabForm["mode"]): string {
  const name = cleanTabText(row.name) || (row.origin === "own" ? "your new tab" : "this tab");
  return mode === "edit" && row.origin === "tab" ? `Keep the ${name} tab` : `Make a tab for ${name}`;
}

/** The right-hand column of a row. */
export function rowSide(row: TabRow): string | null {
  if (row.origin === "own") return "Yours";
  if (row.origin === "suggestion") return conversations(row.conversations ?? 0);
  return row.side;
}

/** The PUT rows: the ticked rows, cleaned, in screen order, and which row
 *  each index came from (a 422's `index` points into this list).
 *
 *  An existing tab is named by its `id` alone; a kept suggestion by its
 *  `key`; a tab of her own by neither. `about` is sent only for her own tab,
 *  where she typed it: `null` keeps the stored description, and a
 *  suggestion's model-written one could not be fixed by her if the server
 *  refused it. */
export function choicesOf(form: TabForm): { items: InboxTabChoice[]; rids: string[] } {
  const ticked = form.rows.filter((r) => r.on && !idle(form, r));
  return {
    items: ticked.map((r) => ({
      id: r.origin === "tab" ? r.id : null,
      key: r.origin === "suggestion" ? r.key : null,
      name: cleanTabText(r.name),
      about: r.origin === "own" ? cleanTabText(r.about) || null : null,
    })),
    rids: ticked.map((r) => r.rid),
  };
}

/** The tabs she keeps as they stand ("Keep these tabs"), plus one deleted
 *  tab brought back ("Bring it back"). */
export function keptChoices(items: TabItem[], bringBack: string | null = null): InboxTabChoice[] {
  return items
    .filter((t) => isKept(t) || t.id === bringBack)
    .map((t) => ({ id: t.id, key: null, name: t.name, about: null }));
}

const SERVER_CODES: Record<string, TabErrorCode> = {
  empty: "empty", too_short: "too_short", short: "too_short", too_long: "too_long", long: "too_long",
  bad_character: "bad_character", chars: "bad_character", leading_symbol: "leading_symbol", start: "leading_symbol",
  duplicate: "duplicate", reserved: "reserved", used_in_sheet: "used_in_sheet", in_sheet: "used_in_sheet",
  too_many: "too_many", about_too_long: "about_too_long", about_long: "about_too_long",
};

/** A 422's `errors[{index, field, code, message}]` laid onto the form's rows.
 *  The server's own sentence is shown; ours stands in only when it sent none.
 *  An error with no row to sit under becomes `band`. `null` when the body
 *  carries no such list (FastAPI's own validation reply, say), so the caller
 *  says "Nothing was saved" instead. Read at the top level and inside an
 *  object `detail`. */
export function serverTabErrors(
  body: Readonly<Record<string, unknown>>,
  rids: string[],
  form: TabForm,
  max: number,
): { form: TabForm; band: string | null } | null {
  const raw = Array.isArray(body.errors) ? body.errors : obj(body.detail)?.errors;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const errors: Record<string, TabRowErrors> = {};
  let band: string | null = null;
  for (const entry of raw) {
    const e = obj(entry);
    if (!e) continue;
    const index = num(e.index);
    const rid = index !== null ? rids[index] : undefined;
    const row = rid ? form.rows.find((r) => r.rid === rid) : undefined;
    const field: "name" | "about" = e.field === "about" ? "about" : "name";
    const named = SERVER_CODES[strOf(e.code)];
    // The server words an over-long description as `too_long` on `about`.
    const code = field === "about" && named === "too_long" ? "about_too_long" : named;
    const sent = strOf(e.message).trim();
    const text = sent
      || (code ? tabErrorText(code, { name: row ? cleanTabText(row.name) : "", n: charCount(cleanTabText(row?.[field] ?? "")), max }) : "")
      || "This tab could not be saved as it is.";
    if (row && rid) {
      const at = errors[rid] ?? {};
      if (!at[field]) errors[rid] = { ...at, [field]: text };
    } else if (band === null) {
      band = text;
    }
  }
  return { form: { ...form, errors }, band };
}

/** "Show examples": the line under a suggestion, or `null` with nothing to
 *  show. Other people's subject lines, so each is cleaned, cut, and quoted,
 *  so that a subject reading "Press Make these tabs" reads as a quotation and
 *  not as an instruction. Text only; never a title, label, toast or log. */
export function exampleLine(subjects: unknown): string | null {
  if (!Array.isArray(subjects)) return null;
  const cut = (s: string): string => {
    const chars = [...s];
    return chars.length > EXAMPLE_CUT ? `${chars.slice(0, EXAMPLE_CUT - 1).join("")}…` : s;
  };
  const shown = subjects
    .filter((s): s is string => typeof s === "string")
    .map(cleanTabText)
    .filter(Boolean)
    .slice(0, 3)
    .map((s) => `“${cut(s)}”`);
  return shown.length ? `For example: ${shown.join(", ")}` : null;
}

/* ================================================================ chat == */

/* "Ask about your mail" (a12 chat P1). She asks about her own mail and work
 * and gets a short answer with the emails behind it; if something in the
 * sheet looks wrong she hands it to a person. The words and states are the UX
 * spec's (`ux-chat.md`); the data is `api-contract.md` as amended by
 * `decisions.md`, which wins where the two differ.
 *
 * House rules, as for the work tabs: every field is read with a default (this
 * page deploys ahead of the backend), and nothing in the band is red. Three of
 * its own: the panel never builds a mail link (it uses the server's `url`,
 * and only an https one); answer text is plain text, never HTML or markdown,
 * because it quotes other people's mail; and nothing is written to
 * localStorage or sessionStorage. */

/** Her message, after trimming: 1 to 1000 characters (the contract). */
export const CHAT_MAX_CHARS = 1000;
/** The server answers within 28 s; the client gives up 5 s after that. A
 *  retry sends the same client id, so an answer the server finished and
 *  stored after the client gave up is replayed, not asked and counted twice. */
export const CHAT_SERVER_BUDGET_MS = 28_000;
export const CHAT_CLIENT_TIMEOUT_MS = CHAT_SERVER_BUDGET_MS + 5_000;
/** "Still reading…" replaces "Reading your mail…" after this long, once. */
export const CHAT_SLOW_MS = 8_000;
/** History says it is loading only after this long, so a fast read never
 *  flashes a loading line. */
export const CHAT_HISTORY_QUIET_MS = 400;
/** Email lines shown before "Show N more emails". */
export const CHAT_CITES_SHOWN = 5;
/** A long answer is cut at a block boundary near here. */
export const CHAT_CUT_CHARS = 600;
const CHAT_CHARS_WARN = 50;
const CHAT_LEFT_WARN = 3;

export const CHAT_TITLE = "Ask about your mail";
export const CHAT_STORY =
  "Answers come from your own mail and sheet, with a link to every email used. The agent can't change your sheet yet.";
export const CHAT_READING =
  "Still reading your last 90 days, so answers may miss older mail until that finishes.";
/** Each is sent exactly as if typed. The band's own words are English only
 *  (owner, 2026-12-10); an answer still follows the language she asks in. */
export const CHAT_STARTERS: readonly string[] = [
  "What should I do today?", "What's waiting on my reply?", "Which deadlines are overdue?",
];
export const CHAT_INPUT_LABEL = "Your question";
export const CHAT_PLACEHOLDER = "Ask about your mail";
export const CHAT_ASK = "Ask";
export const CHAT_ASK_BUSY = "Reading…";
export const CHAT_REPORT_OPEN = "Report a problem";
export const CHAT_WAIT = "Reading your mail…";
export const CHAT_WAIT_LONG = "Still reading. Most answers take up to 15 seconds.";
export const CHAT_CITES_LABEL = "Emails this answer used";
export const CHAT_CITE_SR = "(opens in Gmail)";
export const CHAT_NO_SUBJECT = "(no subject)";
export const CHAT_PARTIAL = "Older mail is still being read, so this may be incomplete.";
export const CHAT_NOT_FOUND_TIP = "Try the sender's name, or a word from the subject.";
export const CHAT_SHOW_ALL = "Show the whole answer";
export const CHAT_SHOW_LESS = "Show less";
export const CHAT_SHOW_FEWER = "Show fewer";
export const CHAT_OFFER_REPORT = "Report this to the team";
export const CHAT_ASK_AGAIN = "Ask again";
export const CHAT_FAIL_MODEL =
  "Not answered — the AI service isn't responding right now. Nothing here is a partial answer. Try again in a few minutes.";
export const CHAT_FAIL_SERVER = "Not answered — the server didn't respond. Nothing here is a partial answer.";
export const CHAT_FAIL_TIMEOUT = "Not answered — it took too long. Nothing here is a partial answer.";
/* The lines below answer backend codes (f8043cf) the UX spec has no line for. */
export const CHAT_FAIL_SHEET =
  "Not answered — your sheet couldn't be read just now. Nothing here is a partial answer. Try again in a few minutes.";
export const CHAT_FAIL_BUSY = "Not answered — your last question is still being answered. Try again in a moment.";
export const CHAT_FAIL_SETUP =
  "Not answered — the agent can't read your mail or sheet right now. The top of this page says what to fix.";
export const CHAT_FAIL_LONG =
  `Not answered — it's longer than ${n(CHAT_MAX_CHARS)} characters. Shorten it and ask again.`;
/** 422 `empty`: the server found nothing once the spaces were trimmed. */
export const CHAT_FAIL_EMPTY = "Not answered — there was no question in it. Type one and ask again.";
/** 500 `internal`: the server answered, with a failure of its own. */
export const CHAT_INTERNAL = "something went wrong on our side";
export const CHAT_FAIL_INTERNAL = `Not answered — ${CHAT_INTERNAL}. Nothing here is a partial answer. Try again.`;
export const CHAT_PAUSED = "Answers are paused while the AI service is away. Reporting a problem still works.";
export const CHAT_OFF_TOAST = "Asking was switched off for your account, so that question wasn't answered.";
export const CHAT_REPORT_LABEL = "What's wrong?";
export const CHAT_REPORT_PLACEHOLDER = "e.g. Upcoming still shows things I've already done";
export const CHAT_REPORT_HELP =
  "The team that runs Inbox Triage gets this, with your email address. The agent can't change your sheet yet, so a person looks at it.";
export const CHAT_REPORT_SEND = "Send to the team";
export const CHAT_REPORT_SENDING = "Sending…";
export const CHAT_REPORT_CANCEL = "Cancel";
export const CHAT_SENT_TAG = "Sent to the team";
export const CHAT_SENT_BODY =
  "Nothing in your sheet has changed — the agent can't edit it yet. A person on the team looks at this next.";
/** "Network or 5xx" when nothing better came back. */
export const CHAT_NO_ANSWER = "the server didn't respond";
export const CHAT_HISTORY_LOADING = "Loading your earlier questions";
export const CHAT_HISTORY_FAIL = "Your earlier questions couldn't be loaded. New questions still work.";
export const CHAT_HISTORY_RETRY = "Try again";
export const CHAT_CLEAR = "Clear history";
export const CHAT_CLEAR_TITLE = "Clear your questions?";
export const CHAT_CLEAR_KEEP = "Keep them";
export const CHAT_CLEAR_GO = "Clear";
export const CHAT_CLEAR_BUSY = "Clearing…";
export const CHAT_CLEARED_TOAST = "Your questions were cleared.";
export const CHAT_LIVE_READING = "Reading your mail.";

/* ------------------------------------------------------ when it is drawn -- */

const chatSwitch = (s: InboxStatus): Record<string, unknown> | null => obj(s.chat);

/** Switched on for her. Absent, `null`, `"off"` or any state this build does
 *  not know is off. */
export const chatOn = (s: InboxStatus): boolean => chatSwitch(s)?.state === "on";

/** Questions a day, as the status says; `null` when it says nothing. */
export function chatCap(s: InboxStatus): number | null {
  const cap = num(chatSwitch(s)?.cap);
  return cap !== null && cap >= 1 ? Math.floor(cap) : null;
}

/** Whether the band is drawn: switched on, and her mail read at least once
 *  with Gmail connected and the sheet writable. In every other state the
 *  head already names the one fix, and a chat over no fresh mail would answer
 *  from stale data. A running 90-day read, a paused AI service and a failed
 *  last read all keep it (each says so in its own way). */
export const drawChat = (s: InboxStatus): boolean => s.enabled && chatOn(s) && hasRead(s);
/* ------------------------------------------------------ reading the wire -- */

export interface ChatCite {
  n: number;
  /** The server's link to the email, or `null` when it sent no https one. */
  url: string | null;
  from: string;
  title: string;
  /** `YYYY-MM-DD`, or `null`. */
  date: string | null;
}

/** What one answer actually searched (decisions.md §5). */
export interface ChatScope {
  /** The last successful read of her mail the answer used (ISO). */
  asOf: string | null;
  rows: number | null;
  since: string | null;
  openSeen: number | null;
  openTotal: number | null;
  /** The first 90-day read was still running when it answered. */
  reading: boolean;
}

export interface ChatAnswer {
  /** As sent; an unknown kind is drawn as plain text with its citations. */
  kind: string;
  text: string;
  cites: ChatCite[];
  scope: ChatScope | null;
}

/** One exchange in the thread: a question and its answer, or a report and
 *  its receipt. */
export interface ChatExchange {
  /** Stable for the life of the exchange (its client id, else its id), so a
   *  reply landing on it does not remount it. */
  key: string;
  /** The server's turn id; `null` until the server has stored it. */
  id: string | null;
  clientId: string | null;
  /** When she sent it (ms), or `null`. */
  at: number | null;
  kind: "question" | "report";
  /** Her words, exactly. */
  text: string;
  answer: ChatAnswer | null;
  /** A report's reference, shown verbatim. */
  ref: string | null;
  /** Local only: everything the server returned is `done`. */
  status: "done" | "waiting" | "failed";
  /** The failure line, while `failed`. */
  fail: string | null;
  /** Read from history on arrival, not sent in this visit. */
  restored: boolean;
}

/** Only an https link is followed; anything else draws the line as text. */
const httpsOnly = (v: unknown): string | null => {
  const s = strOf(v).trim();
  if (!s) return null;
  try {
    return new URL(s).protocol === "https:" ? s : null;
  } catch {
    return null;
  }
};

const count = (v: unknown): number | null => {
  const c = num(v);
  return c !== null && c >= 0 ? Math.floor(c) : null;
};

function readCite(v: unknown, i: number): ChatCite | null {
  const o = obj(v);
  if (!o) return null;
  const at = num(o.n);
  const date = strOf(o.date);
  return {
    n: at !== null && at >= 1 ? Math.floor(at) : i + 1,
    // The server sends `url` and `link` as the same server-built link; `link` only backs up a missing `url`.
    url: httpsOnly(o.url) ?? httpsOnly(o.link),
    from: cleanTabText(strOf(o.from)),
    title: cleanTabText(strOf(o.title)),
    date: /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 10) : null,
  };
}

function readScope(v: unknown): ChatScope | null {
  const o = obj(v);
  if (!o) return null;
  const since = strOf(o.rows_since).trim();
  return {
    asOf: stamp(o.as_of) === null ? null : strOf(o.as_of),
    rows: count(o.rows_searched),
    since: since && localDate(since) ? since : null,
    openSeen: count(o.open_seen),
    openTotal: count(o.open_total),
    reading: o.backfill_running === true,
  };
}

/** One turn off the wire, or `null` when it is not one (no id, no words, or
 *  a question with no answer, which the server never stores). A report is
 *  `kind: "report"` with `answer: null` and its `ticket` on the turn
 *  (backend f8043cf); an answer whose own `kind` is `"report"`, or a ticket
 *  on the answer, is still read the same way. */
export function readChatTurn(raw: unknown, restored = false): ChatExchange | null {
  const o = obj(raw);
  if (!o) return null;
  const id = strOf(o.id) || null;
  const clientId = strOf(o.client_id) || null;
  const key = clientId ?? id;
  const text = strOf(obj(o.question)?.text);
  if (!key || !text.trim()) return null;
  const a = obj(o.answer);
  const report = o.kind === "report" || a?.kind === "report";
  if (!report && !a) return null;
  const ticket = obj(a?.ticket) ?? obj(o.ticket);
  const answer: ChatAnswer | null = a && !report ? {
    kind: strOf(a.kind) || "answer",
    text: strOf(a.text),
    cites: (Array.isArray(a.citations) ? a.citations : [])
      .map(readCite)
      .filter((c): c is ChatCite => c !== null),
    scope: readScope(a.scope),
  } : null;
  return {
    key, id, clientId,
    at: stamp(o.at),
    kind: report ? "report" : "question",
    text,
    answer,
    ref: strOf(ticket?.ref).trim() || null,
    status: "done",
    fail: null,
    restored,
  };
}

export interface ChatLimits {
  used: number | null;
  cap: number | null;
  /** When the day's count starts again (ms), or `null`. */
  resetsAt: number | null;
  /** The server said the day's questions are used up. */
  full: boolean;
  /** …and the reason is her sheet's day of reads (429 `read_cap`), not the
   *  question count: `used` is left as it was. The `limits` object never
   *  carries this, so it lasts until `resetsAt` or the next `limits` read. */
  reads: boolean;
}

export const NO_CHAT_LIMITS: ChatLimits = { used: null, cap: null, resetsAt: null, full: false, reads: false };

/** `null` when the reply carried no `limits` object: keep what is known. */
export function readChatLimits(raw: unknown): ChatLimits | null {
  const o = obj(raw);
  if (!o) return null;
  const used = count(o.used);
  const capRaw = count(o.cap);
  const cap = capRaw !== null && capRaw >= 1 ? capRaw : null;
  return { used, cap, resetsAt: stamp(o.resets_at), full: used !== null && cap !== null && used >= cap, reads: false };
}

export interface ChatHistoryRead {
  turns: ChatExchange[];
  limits: ChatLimits | null;
  ticketsLeft: number | null;
}

export function readChatHistory(raw: unknown): ChatHistoryRead {
  const o = obj(raw);
  const list = Array.isArray(o?.turns) ? o.turns : [];
  return {
    turns: list.map((t) => readChatTurn(t, true)).filter((t): t is ChatExchange => t !== null),
    limits: readChatLimits(o?.limits),
    ticketsLeft: count(o?.tickets_left),
  };
}

/** A question's 200: the answered turn (`null` when unreadable) and the
 *  day's count. */
export function readChatSent(raw: unknown): { turn: ChatExchange | null; limits: ChatLimits | null } {
  const o = obj(raw);
  return { turn: readChatTurn(o?.turn), limits: readChatLimits(o?.limits) };
}

/** A report's 200. A 200 means it was saved, so there is always a receipt:
 *  the server's turn when it sent a readable one, else her words with no
 *  reference, because a reference is never made up here. */
export function readChatReported(
  raw: unknown, text: string, clientId: string, now = Date.now(),
): { receipt: ChatExchange; ticketsLeft: number | null } {
  const o = obj(raw);
  const turn = obj(o?.turn);
  const said = strOf(obj(turn?.question)?.text).trim() !== "";
  const read = turn
    ? readChatTurn({ ...turn, kind: "report", client_id: strOf(turn.client_id) || clientId, question: said ? turn.question : { text } })
    : null;
  return {
    receipt: read ?? {
      key: clientId, id: null, clientId, at: now, kind: "report", text, answer: null, ref: null,
      status: "done", fail: null, restored: false,
    },
    ticketsLeft: count(o?.tickets_left),
  };
}

/* ------------------------------------------------- the thread, in order -- */

/** Lays a server turn onto the thread. It takes the place of the exchange it
 *  answers (`localKey`, or the same client id: a reply, or a replay of a turn
 *  already stored) and keeps that exchange's key, so it is answered in place.
 *  No turn is ever drawn twice; anything else is added at the end. */
export function mergeExchange(thread: ChatExchange[], ex: ChatExchange, localKey: string | null = null): ChatExchange[] {
  const same = (x: ChatExchange): boolean =>
    (localKey !== null && x.key === localKey)
    || (ex.clientId !== null && x.clientId === ex.clientId)
    || (ex.id !== null && x.id === ex.id);
  const at = thread.findIndex(same);
  if (at < 0) return [...thread, ex];
  const kept: ChatExchange = { ...ex, key: thread[at].key, restored: thread[at].restored };
  return thread.flatMap((x, i) => (i === at ? [kept] : same(x) ? [] : [x]));
}

/** History that lands after she has already sent something: the stored turns
 *  first, without any this visit already shows. */
export function combineHistory(history: ChatExchange[], session: ChatExchange[]): ChatExchange[] {
  const mine = new Set(session.flatMap((x) => [x.clientId, x.id]).filter((v): v is string => v !== null));
  const dup = (h: ChatExchange) => (h.clientId !== null && mine.has(h.clientId)) || (h.id !== null && mine.has(h.id));
  return [...history.filter((h) => !dup(h)), ...session];
}

/** Which past exchange is open on arrival: only the newest, and only if she
 *  sent it today in her browser's date. Yesterday's answer to "what should I
 *  do today?" must not greet her open, looking current. */
export function openOnArrival(turns: ChatExchange[], now = new Date()): string | null {
  const last = turns[turns.length - 1];
  if (!last || last.at === null) return null;
  return dayOffset(last.at, now) === 0 ? last.key : null;
}

/** A failed message whose words are back in the box. Sent again unchanged,
 *  it keeps its client id (the retry is a replay); edited, it is a new one. */
export interface BoundText {
  text: string;
  clientId: string;
}

export const sameMessage = (text: string, bound: BoundText | null): boolean =>
  bound !== null && text.trim() === bound.text;

/** A UUID, made once per typed message. */
export function newClientId(): string {
  const c = globalThis.crypto;
  if (typeof c.randomUUID === "function") return c.randomUUID();
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Sendable: 1 to `CHAT_MAX_CHARS` characters once trimmed. */
export function chatTextOk(text: string): boolean {
  const len = charCount(text.trim());
  return len > 0 && len <= CHAT_MAX_CHARS;
}

/** An answer that offers to hand the problem to the team. */
export const offersReport = (ex: ChatExchange): boolean =>
  ex.kind === "question" && ex.status === "done" && ex.answer?.kind === "ticket_offer";

/** Turns the server holds, which "Clear history" deletes. */
export const storedCount = (thread: ChatExchange[]): number =>
  thread.filter((x) => x.id !== null && x.status === "done").length;

/* ------------------------------------------------------------- limits -- */

/** Questions left today, or `null` while unknown. Past `resetsAt` the day
 *  has turned over and the count starts again. */
export function asksLeft(l: ChatLimits, fallbackCap: number | null, now = new Date()): number | null {
  if (l.resetsAt !== null && now.getTime() >= l.resetsAt) return l.cap ?? fallbackCap;
  if (l.full) return 0;
  const cap = l.cap ?? fallbackCap;
  if (cap === null || l.used === null) return null;
  return Math.max(0, cap - l.used);
}

/** The limits after a 429: used up until `resetsAt`. A `read_cap` (`reads`)
 *  holds the same way but leaves the question count as it was. */
export const chatLimitsFull = (
  l: ChatLimits, fallbackCap: number | null, resetsAt: number | null, reads = false,
): ChatLimits => {
  const cap = l.cap ?? fallbackCap;
  return { used: reads ? l.used : cap ?? l.used, cap, resetsAt: resetsAt ?? l.resetsAt, full: true, reads };
};

export const chatLimit = (cap: number | null): string =>
  cap === null
    ? "You've asked the most questions for one day. Ask again tomorrow; reporting a problem still works."
    : `You've asked ${n(cap)} questions today, the most for one day. Ask again tomorrow; reporting a problem still works.`;

/** 429 `read_cap`: the agent's day of reads of her sheet is spent, apart from
 *  the question count. Calm, like the question limit. */
export const CHAT_READ_CAP =
  "The agent has read your sheet as many times as it can today. You can ask again after midnight, India time. Reporting a problem still works.";

/** The line under a held Ask, by why it is held. */
export const chatLimitLine = (l: ChatLimits, fallbackCap: number | null): string =>
  l.reads ? CHAT_READ_CAP : chatLimit(l.cap ?? fallbackCap);

/** The quiet count under the input, only from 1 to 3 left. */
export function chatLeft(left: number | null): string | null {
  if (left === null || left < 1 || left > CHAT_LEFT_WARN) return null;
  return left === 1 ? "1 question left today." : `${n(left)} questions left today.`;
}

/** Only within 50 characters of the cap. */
export function chatCharsLeft(text: string): string | null {
  const left = CHAT_MAX_CHARS - charCount(text);
  if (left > CHAT_CHARS_WARN) return null;
  const k = Math.max(0, left);
  return `${n(k)} character${k === 1 ? "" : "s"} left`;
}

/** The API sends no report cap, so the number is said only when known. */
export const chatReportLimit = (max: number | null): string =>
  max === null
    ? "You've sent the most reports for one day. You can send more tomorrow."
    : `You've sent ${n(max)} reports today, the most for one day. You can send more tomorrow.`;

/* ----------------------------------------------------------- failures -- */

/** A coded refusal's own sentence (`{code, message}`, top level or inside an
 *  object `detail`). Only a coded reply is quoted: an uncoded 404 or 500 has
 *  nothing in it written for her. */
function codedSentence(e: unknown): string {
  if (apiCode(e) === null) return "";
  const body = apiBody(e);
  const top = body.message;
  if (typeof top === "string" && top.trim()) return top.trim();
  const inner = obj(body.detail)?.message;
  return typeof inner === "string" ? inner.trim() : "";
}

const codedField = (e: unknown, key: string): unknown => {
  const body = apiBody(e);
  return body[key] ?? obj(body.detail)?.[key];
};

export type ChatAskFailure =
  /** Drawn in the exchange, with "Ask again". `setup`: the panel's own state
   *  changed under it (Gmail or the sheet), so the status is read again. */
  | { kind: "fail"; text: string; setup: boolean }
  /** 429: her words go back in the box and the limit line shows. `reads`:
   *  the sheet-read cap (`read_cap`), not the question count (`daily_cap`). */
  | { kind: "limit"; resetsAt: number | null; reads: boolean }
  /** 403 `off`: the band goes, and a toast says the question was not answered. */
  | { kind: "off" };

const askFail = (text: string, setup = false): ChatAskFailure => ({ kind: "fail", text, setup });

/** What a failed question says, chosen by its code and never by wording. */
export function chatAskFailure(e: unknown): ChatAskFailure {
  if (isTimeoutError(e)) return askFail(CHAT_FAIL_TIMEOUT);
  const status = apiStatus(e);
  const code = apiCode(e);
  if (status === 403 && code === "off") return { kind: "off" };
  if (status === 429 || code === "daily_cap" || code === "read_cap") {
    return { kind: "limit", resetsAt: stamp(codedField(e, "resets_at")), reads: code === "read_cap" };
  }
  switch (code) {
    case "model_paused":
    case "model_failed":
    case "offline":
      return askFail(CHAT_FAIL_MODEL);
    case "sheet_unreachable":
      return askFail(CHAT_FAIL_SHEET);
    case "busy":
      return askFail(CHAT_FAIL_BUSY);
    case "not_connected":
    case "no_sheet":
    case "sheet_layout":
      return askFail(CHAT_FAIL_SETUP, true);
    case "too_long":
      return askFail(CHAT_FAIL_LONG);
    case "empty":
      return askFail(CHAT_FAIL_EMPTY);
    case "internal":
      return askFail(CHAT_FAIL_INTERNAL);
    default: {
      const said = codedSentence(e);
      return askFail(said ? `Not answered — ${trimStop(said)}. Nothing here is a partial answer.` : CHAT_FAIL_SERVER);
    }
  }
}

export const chatReportFail = (reason: string): string =>
  `Not sent — ${trimStop(reason) || CHAT_NO_ANSWER}. Your message is still here; send it again.`;
export const CHAT_REPORT_OFF =
  "Not sent — reporting was switched off for your account. Your message is still here.";
export const CHAT_REPORT_EMPTY = "Not sent — there was nothing in it. Type what's wrong, then send it.";

export type ChatReportFailure = { kind: "fail"; text: string } | { kind: "limit" };

/** What a failed report says. Her words stay in the box in every case. */
export function chatReportFailure(e: unknown): ChatReportFailure {
  const code = apiCode(e);
  if (apiStatus(e) === 429 || code === "ticket_cap") return { kind: "limit" };
  if (isTimeoutError(e)) return { kind: "fail", text: chatReportFail(CHAT_NO_ANSWER) };
  switch (code) {
    case "ticket_not_saved":
      return { kind: "fail", text: chatReportFail("the report couldn't be saved, so the team hasn't been told") };
    case "off":
      return { kind: "fail", text: CHAT_REPORT_OFF };
    case "too_long":
      return { kind: "fail", text: chatReportFail(`it's longer than ${n(CHAT_MAX_CHARS)} characters`) };
    case "busy":
      return { kind: "fail", text: chatReportFail("your last report is still being sent") };
    case "empty":
      return { kind: "fail", text: CHAT_REPORT_EMPTY };
    case "internal":
      return { kind: "fail", text: chatReportFail(CHAT_INTERNAL) };
    default:
      return { kind: "fail", text: chatReportFail(codedSentence(e)) };
  }
}

/** The clear dialog's own error line. (A 403 `off` never reaches it: the
 *  band goes instead.) */
export const chatClearFail = (e: unknown): string =>
  `Nothing was cleared — ${apiCode(e) === "internal" ? CHAT_INTERNAL : trimStop(codedSentence(e)) || CHAT_NO_ANSWER}.`;

/* ---------------------------------------------------- the answer text -- */

export type ChatPart = { text: string } | { cite: ChatCite };
export type ChatBlock = { list: false; parts: ChatPart[] } | { list: true; items: ChatPart[][] };

const MARKER = /\[(\d{1,2})\]/g;
const LIST_LINE = /^(?:[-•]\s+|\d{1,2}[.)]\s+)/;

/** One line, with its `[n]` markers as citations. A marker with no citation
 *  of that number is dropped, along with the space before it when
 *  punctuation or the end of the line follows. */
export function chatParts(line: string, cites: ChatCite[]): ChatPart[] {
  const byN = new Map(cites.map((c) => [c.n, c]));
  const parts: ChatPart[] = [];
  const push = (text: string) => {
    if (!text) return;
    const prev = parts[parts.length - 1];
    if (prev && "text" in prev) prev.text += text;
    else parts.push({ text });
  };
  let last = 0;
  for (const m of line.matchAll(MARKER)) {
    const at = m.index ?? 0;
    push(line.slice(last, at));
    last = at + m[0].length;
    const cite = byN.get(Number(m[1]));
    if (cite) {
      parts.push({ cite });
      continue;
    }
    const prev = parts[parts.length - 1];
    const rest = line.slice(last);
    if (prev && "text" in prev && (rest === "" || /^[\s.,;:!?)]/.test(rest))) prev.text = prev.text.replace(/\s+$/, "");
  }
  push(line.slice(last));
  return parts;
}

/** The answer as blocks: paragraphs split on blank lines, and runs of lines
 *  starting `- `, `• ` or `1. ` as lists. Everything else is the text exactly
 *  as written; nothing is read as HTML or markdown. */
export function chatBlocks(text: string, cites: ChatCite[]): ChatBlock[] {
  const blocks: ChatBlock[] = [];
  for (const para of text.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/)) {
    let run: string[] = [];
    let items: ChatPart[][] = [];
    const flushText = () => {
      if (run.length) blocks.push({ list: false, parts: chatParts(run.join(" "), cites) });
      run = [];
    };
    const flushList = () => {
      if (items.length) blocks.push({ list: true, items });
      items = [];
    };
    for (const line of para.split("\n").map((l) => l.trim()).filter(Boolean)) {
      if (LIST_LINE.test(line)) {
        flushText();
        items.push(chatParts(line.replace(LIST_LINE, ""), cites));
      } else {
        flushList();
        run.push(line);
      }
    }
    flushText();
    flushList();
  }
  return blocks;
}

/** Whether any marker in the text found its citation: only then are the
 *  email lines numbered. */
export const chatCitesResolved = (blocks: ChatBlock[]): boolean =>
  blocks.some((b) => (b.list ? b.items.flat() : b.parts).some((p) => "cite" in p));

const blockChars = (b: ChatBlock): number =>
  (b.list ? b.items.flat() : b.parts).reduce((k, p) => k + ("text" in p ? p.text.length : 3), 0);

/** How many blocks a long answer shows before "Show the whole answer": cut at
 *  a block boundary near `limit` characters, never mid-sentence, and never
 *  fewer than the first (the verdict). All of them when it fits. */
export function chatCut(blocks: ChatBlock[], limit = CHAT_CUT_CHARS): number {
  let total = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    total += blockChars(blocks[i]);
    if (total > limit) return Math.max(1, i);
  }
  return blocks.length;
}

/** `lang` for an answer: Devanagari is read with a Hindi voice. Roman
 *  Hinglish and English keep the page's own. */
export const chatLang = (text: string): string | undefined => (/[ऀ-ॿ]/.test(text) ? "hi" : undefined);

/* ---------------------------------------------------------- the lines -- */

const emailsN = (v: number): string => `${n(v)} email${v === 1 ? "" : "s"}`;

/** A `YYYY-MM-DD` (a local day) or an ISO moment, as a local `Date`. */
function localDate(v: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t);
}

/** Whole days from today to `t` in her zone: 0 today, -1 yesterday. */
function dayOffset(t: number, now: Date): number {
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  return Math.round((startOf(new Date(t)) - startOf(now)) / 86_400_000);
}

/** "Dec 3", or "Dec 3, 2025" in another year (en-US, as `clockDay`). */
const shortDay = (d: Date, now: Date): string =>
  d.toLocaleDateString("en-US", d.getFullYear() === now.getFullYear()
    ? { month: "short", day: "numeric" }
    : { month: "short", day: "numeric", year: "numeric" });

/** An email's date: "Today", "Yesterday", "Dec 3", "Dec 3, 2025". */
export function citeDay(date: string | null, now = new Date()): string | null {
  const d = date ? localDate(date) : null;
  if (!d) return null;
  const days = dayOffset(d.getTime(), now);
  if (days === 0) return "Today";
  if (days === -1) return "Yesterday";
  return shortDay(d, now);
}

/** One email line: sender · subject · date. */
export function citeLine(c: ChatCite, now = new Date()): string {
  return [c.from, c.title || CHAT_NO_SUBJECT, citeDay(c.date, now)].filter(Boolean).join(" · ");
}

export const chatFrom = (k: number): string => `From ${emailsN(k)}`;
export const chatMore = (k: number): string => `Show ${k === 1 ? "1 more email" : `${n(k)} more emails`}`;

/** The freshness line of an answer asked in this visit. */
export function chatAsOf(asOf: string | null, now = new Date()): string | null {
  const t = asOf ? clockDay(asOf, now) : "";
  return t ? `From mail read up to ${t}` : null;
}

/** The first foot line of an exchange read back from history. */
export function chatAskedAsOf(at: number | null, asOf: string | null, now = new Date()): string | null {
  let asked = "";
  if (at !== null) {
    const t = clock(new Date(at).toISOString());
    const days = dayOffset(at, now);
    const when = days === 0 ? `today at ${t}` : days === -1 ? `yesterday at ${t}` : `${shortDay(new Date(at), now)} at ${t}`;
    asked = `Asked ${when}.`;
  }
  const t = asOf ? clockDay(asOf, now) : "";
  const read = t ? `From mail read up to ${t}.` : "";
  return [asked, read].filter(Boolean).join(" ") || null;
}

/** Where an answer looked, as the real window searched (decisions.md §5),
 *  never the whole inbox's count as if all of it was read. `null` when the
 *  answer says nothing about it. */
export function chatScopeLine(s: ChatScope | null, now = new Date()): string | null {
  if (!s) return null;
  const sinceAt = s.since ? localDate(s.since) : null;
  const since = sinceAt ? shortDay(sinceAt, now) : null;
  const mail = s.rows !== null && s.rows > 0
    ? `your newest ${emailsN(s.rows)}${since ? ` (since ${since})` : ""}`
    : null;
  const seen = s.openSeen ?? 0;
  const of = s.openTotal !== null && s.openTotal > seen ? ` of ${n(s.openTotal)}` : "";
  const open = seen > 0
    ? `your top ${n(seen)}${of} open conversation${seen === 1 && !of ? "" : "s"}`
    : null;
  if (!mail && !open) return null;
  return `Searched ${[mail, open].filter(Boolean).join(" and ")}.`;
}

/** "6 earlier questions", "1 earlier report", "6 earlier questions and reports". */
export function chatEarlier(ex: ChatExchange[]): string {
  const reports = ex.filter((x) => x.kind === "report").length;
  const questions = ex.length - reports;
  if (reports === 0) return questions === 1 ? "1 earlier question" : `${n(questions)} earlier questions`;
  if (questions === 0) return reports === 1 ? "1 earlier report" : `${n(reports)} earlier reports`;
  return `${n(ex.length)} earlier questions and reports`;
}

export function chatClearBody(stored: number): string {
  const what = stored === 1 ? "the question and answer" : `all ${n(stored)} questions and answers`;
  return `This deletes ${what} here, for good. Problems you sent to the team stay with the team.`;
}

export const chatRef = (ref: string): string => `Reference ${ref}`;

/** The one short sentence the band's polite live region says. The thread is
 *  not a live region: a long answer read aloud unasked is hostile. */
export function chatLive(ex: ChatExchange): string {
  if (ex.status === "waiting") return CHAT_LIVE_READING;
  if (ex.status === "failed") return ex.fail ?? CHAT_FAIL_SERVER;
  if (ex.kind === "report") return ex.ref ? `Sent to the team. Reference ${ex.ref}.` : "Sent to the team.";
  if (ex.answer?.kind === "not_found") return "Answered: nothing found in your mail.";
  const k = ex.answer?.cites.length ?? 0;
  return k === 0 ? "Answered." : `Answered, from ${emailsN(k)}.`;
}

/* ----------------------------------------------- Disconnect (UX §12) -- */

/* Disconnect deletes her chat history too (decisions.md §3), so both
 * Disconnect sentences say so, but only while chat is on for her: with it off
 * the page reads exactly as it did before chat. */

export function disconnectRowText(address: string, chat: boolean): string {
  return chat
    ? `Stops reading ${address}, deletes the stored rows, your questions and answers, and this workspace's copy of your Google permission, and asks Google to remove the permission too. Your sheet is not touched.`
    : `Stops reading ${address}, deletes the stored rows and this workspace's copy of your Google permission, and asks Google to remove the permission too. Your sheet is not touched.`;
}

export function disconnectDialogText(address: string, chat: boolean): string {
  return chat
    ? `The agent stops reading ${address} and forgets what it read: the stored rows, your questions and answers, and this workspace's copy of your Google permission are deleted, and Google is asked to remove the permission. Problems you sent to the team stay with the team. Your sheet is untouched — every row already written stays, and so do your Status and Notes.`
    : `The agent stops reading ${address} and forgets what it read: the stored rows and this workspace's copy of your Google permission are deleted, and Google is asked to remove the permission. Your sheet is untouched — every row already written stays, and so do your Status and Notes.`;
}
