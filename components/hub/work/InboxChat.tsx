"use client";

/** Inbox Triage — "Ask about your mail" (a12 chat P1).
 *
 *  She asks about her own mail and work and gets a short answer with the
 *  emails behind it; when something in the sheet looks wrong she hands it to a
 *  person with "Report a problem". The agent changes nothing, and the band
 *  says so before she asks.
 *
 *  Every sentence and every rule comes from `./inbox.ts` (the chat section),
 *  where it is tested. This file draws, holds the thread and the typed text,
 *  and does what a payload cannot: send, move focus and scroll. Its state
 *  lives here and nowhere else: the 60-second status poll never rebuilds it,
 *  and nothing is written to localStorage or sessionStorage, because answers
 *  quote her mail.
 *
 *  Answers arrive whole (never streamed) and are drawn as plain text: no
 *  HTML, no markdown, and no link the server did not build.
 */

import { Fragment, memo, useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  apiCode, apiStatus, inboxChatClear, inboxChatHistory, inboxChatReport, inboxChatSend, isAbortError,
} from "@/lib/api";
import { useHub } from "../context";
import { RuleHead, Wait } from "../ui";
import {
  CHAT_ASK, CHAT_ASK_AGAIN, CHAT_ASK_BUSY, CHAT_CITES_LABEL, CHAT_CITES_SHOWN, CHAT_CITE_SR, CHAT_CLEAR,
  CHAT_CLEARED_TOAST, CHAT_CLEAR_BUSY, CHAT_CLEAR_GO, CHAT_CLEAR_KEEP, CHAT_CLEAR_TITLE, CHAT_CLIENT_TIMEOUT_MS,
  CHAT_FAIL_SERVER, CHAT_HISTORY_FAIL, CHAT_HISTORY_LOADING, CHAT_HISTORY_QUIET_MS, CHAT_HISTORY_RETRY,
  CHAT_INPUT_LABEL, CHAT_LIVE_READING, CHAT_MAX_CHARS, CHAT_NOT_FOUND_TIP, CHAT_NO_SUBJECT, CHAT_OFFER_REPORT,
  CHAT_OFF_TOAST, CHAT_PARTIAL, CHAT_PAUSED, CHAT_PLACEHOLDER, CHAT_READING, CHAT_READ_CAP, CHAT_REPORT_CANCEL,
  CHAT_REPORT_HELP, CHAT_REPORT_LABEL, CHAT_REPORT_OPEN, CHAT_REPORT_PLACEHOLDER, CHAT_REPORT_SEND, CHAT_REPORT_SENDING,
  CHAT_SENT_BODY, CHAT_SENT_TAG, CHAT_SHOW_ALL, CHAT_SHOW_FEWER, CHAT_SHOW_LESS, CHAT_SLOW_MS, CHAT_STARTERS,
  CHAT_STORY, CHAT_TITLE, CHAT_WAIT, CHAT_WAIT_LONG, NO_CHAT_LIMITS,
  asksLeft, chatAskFailure, chatAskedAsOf, chatAsOf, chatBlocks, chatCharsLeft, chatCitesResolved, chatClearBody,
  chatClearFail, chatCut, chatEarlier, chatFrom, chatLang, chatLeft, chatLimit, chatLimitLine, chatLimitsFull,
  chatLive, chatMore, chatRef, chatReportFailure, chatReportLimit, chatScopeLine, chatTextOk, citeLine, combineHistory, mergeExchange,
  newClientId, offersReport, openOnArrival, readChatHistory, readChatReported, readChatSent, sameMessage,
  storedCount,
  type BoundText, type ChatAnswer, type ChatCite, type ChatExchange, type ChatLimits, type ChatPart,
} from "./inbox";

const TITLE_ID = "inbox-ask-title";
const INPUT_ID = "inbox-ask-input";
/** The line that says why Ask or Send is held (paused, or a day's limit). */
const NOTE_ID = "inbox-ask-note";
const COUNT_ID = "inbox-ask-count";
const HELP_ID = "inbox-ask-help";
const ERR_ID = "inbox-ask-err";
const CLEAR_TITLE_ID = "inbox-ask-clear-title";

type Mode = "ask" | "report";
type HistoryPhase = "loading" | "ready" | "failed";
/** Who opened report mode, so Cancel can give focus back to it. */
type Opener = { kind: "button" } | { kind: "offer"; key: string };
type FocusTo = "box" | "box-end" | "heading" | "opener";

/** A key as a DOM id: client ids are UUIDs, but a server id is not ours. */
const domId = (key: string) => key.replace(/[^A-Za-z0-9_-]/g, "_");

const flip = (set: ReadonlySet<string>, key: string): ReadonlySet<string> => {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
};

const motion = (): ScrollBehavior =>
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

export const InboxChat = memo(function InboxChat({ paused, reading, cap, reload, onOff, onHold }: {
  /** The AI service is paused for everyone: Ask is held, Report still works. */
  paused: boolean;
  /** The first 90-day read is still running. */
  reading: boolean;
  /** Questions a day as the status says; the chat routes' own count wins. */
  cap: number | null;
  /** Read the status again (a refusal said Gmail or the sheet changed). */
  reload: () => void;
  /** The switch is off for her: the workspace stops drawing the band. */
  onOff: () => void;
  /** True while a request is in flight or report text is typed: the band is
   *  kept even if the status poll says it should go. */
  onHold: (hold: boolean) => void;
}) {
  const { toast } = useHub();

  const [thread, setThread] = useState<ChatExchange[]>([]);
  const [history, setHistory] = useState<HistoryPhase>("loading");
  const [quiet, setQuiet] = useState(true);
  /** Exchanges read back on arrival that sit behind "N earlier questions". */
  const [earlier, setEarlier] = useState<ReadonlySet<string>>(new Set());
  const [limits, setLimits] = useState<ChatLimits>(NO_CHAT_LIMITS);
  const [ticketsLeft, setTicketsLeft] = useState<number | null>(null);

  const [text, setText] = useState("");
  const [mode, setMode] = useState<Mode>("ask");
  /** A failed question's words, back in the box with their client id. */
  const [bound, setBound] = useState<BoundText | null>(null);
  /** A report's words and client id while it is unconfirmed, so sending the
   *  same words again after a failure is the same report, not a second one. */
  const [reportBound, setReportBound] = useState<BoundText | null>(null);
  const [slow, setSlow] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [reportErr, setReportErr] = useState<string | null>(null);
  const [live, setLive] = useState("");
  const [whole, setWhole] = useState<ReadonlySet<string>>(new Set());
  const [allCites, setAllCites] = useState<ReadonlySet<string>>(new Set());

  const [clearOpen, setClearOpen] = useState(false);
  const [clearBusy, setClearBusy] = useState(false);
  const [clearErr, setClearErr] = useState<string | null>(null);

  const [focusTo, setFocusTo] = useState<FocusTo | null>(null);
  const [scrollTo, setScrollTo] = useState<string | null>(null);

  const head = useRef<HTMLHeadingElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const reportBtn = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const keepBtn = useRef<HTMLButtonElement>(null);
  const opener = useRef<Opener>({ kind: "button" });
  /** `<key>:q`, `<key>:a` and `<key>:offer` for each exchange on screen. */
  const marks = useRef(new Map<string, HTMLElement>());
  const mark = useCallback((name: string) => (el: HTMLElement | null) => {
    if (el) marks.current.set(name, el);
    else marks.current.delete(name);
  }, []);

  // What the handlers below read after an `await`: the box may have been
  // typed in, or switched to report mode, while the request was out.
  const textRef = useRef(text);
  const modeRef = useRef(mode);
  const threadRef = useRef(thread);
  textRef.current = text;
  modeRef.current = mode;
  threadRef.current = thread;

  const asking = thread.some((x) => x.status === "waiting");
  const left = asksLeft(limits, cap);
  const atLimit = left === 0;
  const askHeld = atLimit || paused;
  const reportsOut = ticketsLeft === 0;

  /* ------------------------------------------------------------ history -- */

  const loadHistory = useCallback(async (signal?: AbortSignal) => {
    setHistory("loading");
    setQuiet(true);
    const t = setTimeout(() => setQuiet(false), CHAT_HISTORY_QUIET_MS);
    try {
      const read = readChatHistory(await inboxChatHistory({ signal }));
      const session = threadRef.current;
      const merged = combineHistory(read.turns, session);
      const mine = new Set(session.map((x) => x.key));
      const open = openOnArrival(read.turns);
      setEarlier(new Set(merged.filter((x) => !mine.has(x.key) && x.key !== open).map((x) => x.key)));
      setThread(merged);
      if (read.limits) setLimits(read.limits);
      setTicketsLeft(read.ticketsLeft);
      setHistory("ready");
    } catch (e: unknown) {
      if (isAbortError(e)) return;
      if (apiStatus(e) === 403 && apiCode(e) === "off") {
        onOff();
        return;
      }
      setHistory("failed");
    } finally {
      clearTimeout(t);
    }
  }, [onOff]);

  useEffect(() => {
    const ctl = new AbortController();
    void loadHistory(ctl.signal);
    return () => ctl.abort();
  }, [loadHistory]);

  /* ------------------------------------------------------ hold, timers -- */

  const hold = asking || reporting || clearBusy || (mode === "report" && text.trim() !== "");
  useEffect(() => { onHold(hold); }, [hold, onHold]);
  useEffect(() => () => onHold(false), [onHold]);

  // "Still reading" is said once, after 8 s, not as a ticking count.
  useEffect(() => {
    if (!asking) {
      setSlow(false);
      return;
    }
    const t = setTimeout(() => setSlow(true), CHAT_SLOW_MS);
    return () => clearTimeout(t);
  }, [asking]);

  /* -------------------------------------------------- focus and scroll -- */

  useEffect(() => {
    if (focusTo === null) return;
    if (focusTo === "heading") {
      head.current?.focus();
    } else if (focusTo === "opener") {
      const o = opener.current;
      const el = o.kind === "offer" ? marks.current.get(`${o.key}:offer`) : reportBtn.current;
      (el ?? box.current)?.focus();
    } else {
      const el = box.current;
      if (el) {
        el.focus();
        if (focusTo === "box-end") el.setSelectionRange(el.value.length, el.value.length);
      }
    }
    setFocusTo(null);
  }, [focusTo]);

  // `nearest` on the whole block: a short one comes fully into view, a tall
  // one is aligned by its top, so the top of an answer is always what shows.
  useEffect(() => {
    if (scrollTo === null) return;
    marks.current.get(scrollTo)?.scrollIntoView({ block: "nearest", behavior: motion() });
    setScrollTo(null);
  }, [scrollTo]);

  /** Whether her question is still on screen: if she scrolled away while
   *  waiting, the answer landing does not pull her back. */
  const inView = (key: string): boolean => {
    const el = marks.current.get(`${key}:q`);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < window.innerHeight;
  };

  // The box grows with what she types, to five lines, then scrolls.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    const cs = window.getComputedStyle(el);
    const px = (v: string) => Number.parseFloat(v) || 0;
    const frame = px(cs.paddingTop) + px(cs.paddingBottom) + px(cs.borderTopWidth) + px(cs.borderBottomWidth);
    const max = (px(cs.lineHeight) || 20) * 5 + frame;
    const want = el.scrollHeight + px(cs.borderTopWidth) + px(cs.borderBottomWidth);
    el.style.height = `${Math.min(want, max)}px`;
    el.style.overflowY = want > max ? "auto" : "hidden";
  }, [text, mode]);

  /* -------------------------------------------------------------- asking -- */

  /** Her words back in the box after a failure, when the box is still empty
   *  and in ask mode, bound to their client id so sending them unchanged is a
   *  retry rather than a second question. */
  const restore = (q: string, clientId: string) => {
    if (modeRef.current !== "ask" || textRef.current.trim() !== "") return;
    setText(q);
    setBound({ text: q, clientId });
  };

  const send = async (q: string, clientId: string, drop: string | null) => {
    setThread((t) => {
      const base = drop ? t.filter((x) => !(x.clientId === drop && x.status === "failed")) : t;
      const at = base.findIndex((x) => x.clientId === clientId);
      if (at >= 0) return base.map((x, i) => (i === at ? { ...x, status: "waiting", fail: null } : x));
      return [...base, {
        key: clientId, id: null, clientId, at: Date.now(), kind: "question", text: q, answer: null, ref: null,
        status: "waiting", fail: null, restored: false,
      }];
    });
    setLive(CHAT_LIVE_READING);
    setScrollTo(`${clientId}:q`);
    try {
      const res = readChatSent(await inboxChatSend(q, clientId, { timeoutMs: CHAT_CLIENT_TIMEOUT_MS }));
      if (res.limits) setLimits(res.limits);
      const turn = res.turn;
      if (!turn) {
        // A 200 with nothing readable in it is not an answer. The retry sends
        // the same client id, so whatever was stored is replayed, not re-asked.
        setThread((t) => t.map((x) => (x.clientId === clientId ? { ...x, status: "failed", fail: CHAT_FAIL_SERVER } : x)));
        restore(q, clientId);
        setLive(CHAT_FAIL_SERVER);
        return;
      }
      const follow = inView(clientId);
      setThread((t) => mergeExchange(t, turn, clientId));
      setBound((b) => (b?.clientId === clientId ? null : b));
      setLive(chatLive(turn));
      if (follow) setScrollTo(`${clientId}:a`);
    } catch (e: unknown) {
      const f = chatAskFailure(e);
      if (f.kind === "off") {
        toast(CHAT_OFF_TOAST, "warn");
        onOff();
        return;
      }
      if (f.kind === "limit") {
        // Not a failed answer: today's questions, or today's reads of her
        // sheet, are used up.
        setThread((t) => t.filter((x) => x.clientId !== clientId));
        setLimits((l) => chatLimitsFull(l, cap, f.resetsAt, f.reads));
        restore(q, clientId);
        setLive(f.reads ? CHAT_READ_CAP : chatLimit(limits.cap ?? cap));
        return;
      }
      setThread((t) => t.map((x) => (x.clientId === clientId ? { ...x, status: "failed", fail: f.text } : x)));
      restore(q, clientId);
      setLive(f.text);
      if (f.setup) reload();
    }
  };

  const askFromBox = () => {
    const q = text.trim();
    if (asking || askHeld || !chatTextOk(q)) return;
    const again = sameMessage(q, bound);
    const clientId = again && bound ? bound.clientId : newClientId();
    // She rewrote a failed question: the rewrite replaces it.
    const drop = !again && bound ? bound.clientId : null;
    setText("");
    setBound(null);
    setFocusTo("box");
    void send(q, clientId, drop);
  };

  const askStarter = (q: string) => {
    if (asking || askHeld) return;
    setFocusTo("box");
    void send(q, newClientId(), null);
  };

  /* ------------------------------------------------------------ reporting -- */

  const enterReport = (from: Opener, prefill: string | null) => {
    opener.current = from;
    setMode("report");
    setReportErr(null);
    if (prefill && textRef.current.trim() === "") {
      setText(prefill);
      setBound(null);
    }
    setFocusTo("box-end");
  };

  const cancelReport = () => {
    if (reporting) return;
    setMode("ask");
    setReportErr(null);
    setFocusTo("opener");
  };

  const sendReport = async () => {
    const q = text.trim();
    if (reporting || reportsOut || !chatTextOk(q)) return;
    const clientId = sameMessage(q, reportBound) && reportBound ? reportBound.clientId : newClientId();
    setReportBound({ text: q, clientId });
    setReporting(true);
    setReportErr(null);
    try {
      const res = await inboxChatReport(q, clientId);
      const { receipt, ticketsLeft: tl } = readChatReported(res, q, clientId);
      setThread((t) => mergeExchange(t, receipt));
      if (tl !== null) setTicketsLeft(tl);
      setText("");
      setBound(null);
      setReportBound(null);
      setMode("ask");
      setLive(chatLive(receipt));
      setFocusTo("box");
      setScrollTo(`${receipt.key}:q`);
    } catch (e: unknown) {
      const f = chatReportFailure(e);
      if (f.kind === "limit") setTicketsLeft(0);
      else setReportErr(f.text);
      setFocusTo("box");
    } finally {
      setReporting(false);
    }
  };

  /* ------------------------------------------------------------- clearing -- */

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (clearOpen && !el.open) {
      setClearErr(null);
      el.showModal();
      setTimeout(() => keepBtn.current?.focus(), 40);
    } else if (!clearOpen && el.open) {
      el.close();
    }
  }, [clearOpen]);

  const clear = async () => {
    setClearBusy(true);
    setClearErr(null);
    try {
      const read = readChatHistory(await inboxChatClear());
      setThread(read.turns);
      setEarlier(new Set());
      setWhole(new Set());
      setAllCites(new Set());
      if (read.limits) setLimits(read.limits);
      setHistory("ready");
      setClearOpen(false);
      toast(CHAT_CLEARED_TOAST, "ok");
      setFocusTo("heading");
    } catch (e: unknown) {
      if (apiStatus(e) === 403 && apiCode(e) === "off") {
        setClearOpen(false);
        onOff();
        return;
      }
      setClearErr(chatClearFail(e));
    } finally {
      setClearBusy(false);
    }
  };

  /* ------------------------------------- stable callbacks for exchanges -- */

  // The thread is memoised per exchange, so typing in the box does not redraw
  // every answer. Its callbacks are stable and read the latest state.
  const latest = useRef({ askAgain: (_ex: ChatExchange) => {}, offer: (_ex: ChatExchange) => {} });
  latest.current.askAgain = (ex: ChatExchange) => {
    if (asking || askHeld || !ex.clientId) return;
    if (bound?.clientId === ex.clientId) {
      setText("");
      setBound(null);
    }
    void send(ex.text, ex.clientId, null);
  };
  latest.current.offer = (ex: ChatExchange) => enterReport({ kind: "offer", key: ex.key }, ex.text);
  const onAskAgain = useCallback((ex: ChatExchange) => latest.current.askAgain(ex), []);
  const onOffer = useCallback((ex: ChatExchange) => latest.current.offer(ex), []);
  const onWhole = useCallback((key: string) => setWhole((s) => flip(s, key)), []);
  const onCites = useCallback((key: string) => setAllCites((s) => flip(s, key)), []);

  /* --------------------------------------------------------------- render -- */

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape" && mode === "report") {
      e.preventDefault();
      cancelReport();
      return;
    }
    if (e.key !== "Enter" || e.shiftKey) return;
    // Devanagari and phonetic keyboards compose on Enter: never send a
    // half-typed word.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (mode === "report") void sendReport();
    else askFromBox();
  };

  const stored = storedCount(thread);
  const busy = asking || reporting || clearBusy;
  const earlierList = thread.filter((x) => earlier.has(x.key));
  const shown = thread.filter((x) => !earlier.has(x.key));
  const empty = history === "ready" && thread.length === 0;
  const canRetry = !asking && !askHeld;

  const holdLine = mode === "report"
    ? (reportsOut ? chatReportLimit(null) : null)
    : atLimit ? chatLimitLine(limits, cap) : paused ? CHAT_PAUSED : null;
  const countLine = mode === "ask" && !holdLine ? chatLeft(left) : null;
  const charsLine = chatCharsLeft(text);
  const typed = text.trim() !== "";
  const describedBy = [
    mode === "report" ? HELP_ID : null,
    mode === "report" && reportErr ? ERR_ID : null,
    holdLine ? NOTE_ID : null,
    countLine || charsLine ? COUNT_ID : null,
  ].filter(Boolean).join(" ") || undefined;

  const item = (ex: ChatExchange) => (
    <li key={ex.key}>
      <Exchange
        ex={ex}
        slow={ex.status === "waiting" && slow}
        whole={whole.has(ex.key)}
        allCites={allCites.has(ex.key)}
        canRetry={canRetry}
        mark={mark}
        onAskAgain={onAskAgain}
        onOffer={onOffer}
        onWhole={onWhole}
        onCites={onCites}
      />
    </li>
  );

  return (
    <section className="band mailask" aria-labelledby={TITLE_ID}>
      <RuleHead
        title={CHAT_TITLE}
        id={TITLE_ID}
        headRef={head}
        note={CHAT_STORY}
        more={reading ? <span className="hook__note">{CHAT_READING}</span> : undefined}
        aside={stored > 0 && !busy ? (
          <span className="aside">
            <button type="button" className="aside--go" onClick={() => setClearOpen(true)}>{CHAT_CLEAR}</button>
          </span>
        ) : undefined}
      />
      <p className="sr" role="status" aria-live="polite">{live}</p>

      {history === "loading" && !quiet && <Wait what={CHAT_HISTORY_LOADING} />}
      {history === "failed" && (
        <p className="hook__note mailask__histfail">
          {CHAT_HISTORY_FAIL}{" "}
          <button type="button" className="aside--go" onClick={() => void loadHistory()}>{CHAT_HISTORY_RETRY}</button>
        </p>
      )}

      {/* The starters sit where the thread will be, and only once history has
          loaded empty: a returning reader never sees them flash. */}
      {empty && mode === "ask" && (
        <div className="mailask__starters">
          {CHAT_STARTERS.map((q) => (
            <button key={q} type="button" className="chip" disabled={asking || askHeld} onClick={() => askStarter(q)}>
              {q}
            </button>
          ))}
        </div>
      )}

      {earlierList.length > 0 && (
        <details className="shut mailask__earlier">
          <summary>{chatEarlier(earlierList)}</summary>
          <ol className="mailask__thread">{earlierList.map(item)}</ol>
        </details>
      )}
      {shown.length > 0 && <ol className="mailask__thread">{shown.map(item)}</ol>}

      <div className="mailask__compose">
        {mode === "report"
          ? <label className="mailask__label" htmlFor={INPUT_ID}>{CHAT_REPORT_LABEL}</label>
          : <label className="sr" htmlFor={INPUT_ID}>{CHAT_INPUT_LABEL}</label>}
        <div className="mailask__box">
          <textarea
            id={INPUT_ID}
            ref={box}
            rows={1}
            value={text}
            maxLength={CHAT_MAX_CHARS}
            placeholder={mode === "report" ? CHAT_REPORT_PLACEHOLDER : CHAT_PLACEHOLDER}
            readOnly={reporting}
            aria-describedby={describedBy}
            onChange={(e) => {
              setText(e.target.value);
              if (reportErr) setReportErr(null);
            }}
            onKeyDown={onKey}
          />
          {mode === "ask" && (
            <>
              <button
                type="button"
                className="btn btn--solid"
                disabled={asking || !typed}
                aria-disabled={askHeld ? true : undefined}
                aria-describedby={askHeld ? NOTE_ID : undefined}
                onClick={askFromBox}
              >
                {asking ? CHAT_ASK_BUSY : CHAT_ASK}
              </button>
              <button
                ref={reportBtn}
                type="button"
                className="btn btn--quiet"
                onClick={() => enterReport({ kind: "button" }, null)}
              >
                {CHAT_REPORT_OPEN}
              </button>
            </>
          )}
        </div>
        {mode === "report" && (
          <>
            <p className="hook__note" id={HELP_ID}>{CHAT_REPORT_HELP}</p>
            <div className="mailask__acts">
              <button
                type="button"
                className="btn btn--solid"
                disabled={reporting || !typed}
                aria-disabled={reportsOut ? true : undefined}
                aria-describedby={reportsOut ? NOTE_ID : undefined}
                onClick={() => void sendReport()}
              >
                {reporting ? CHAT_REPORT_SENDING : CHAT_REPORT_SEND}
              </button>
              <button type="button" className="btn btn--quiet" disabled={reporting} onClick={cancelReport}>
                {CHAT_REPORT_CANCEL}
              </button>
            </div>
            {reportErr && <p className="err" id={ERR_ID} role="alert">{reportErr}</p>}
          </>
        )}
        {holdLine && <p className="hook__note" id={NOTE_ID}>{holdLine}</p>}
        {(countLine || charsLine) && (
          <p className="hook__note" id={COUNT_ID}>{[countLine, charsLine].filter(Boolean).join(" ")}</p>
        )}
      </div>

      <dialog
        className="dialog"
        ref={dialog}
        aria-labelledby={CLEAR_TITLE_ID}
        onClose={() => setClearOpen(false)}
        onCancel={(e) => {
          if (clearBusy) e.preventDefault();
          else setClearOpen(false);
        }}
      >
        {clearOpen && (
          <>
            <h2 id={CLEAR_TITLE_ID}>{CHAT_CLEAR_TITLE}</h2>
            <p>{chatClearBody(stored)}</p>
            {clearErr && <p className="err" role="alert">{clearErr}</p>}
            <div className="dialog__actions">
              <button ref={keepBtn} type="button" className="btn btn--quiet" onClick={() => setClearOpen(false)}>
                {CHAT_CLEAR_KEEP}
              </button>
              <button type="button" className="btn btn--solid" disabled={clearBusy} onClick={() => void clear()}>
                {clearBusy ? CHAT_CLEAR_BUSY : CHAT_CLEAR_GO}
              </button>
            </div>
          </>
        )}
      </dialog>
    </section>
  );
});

/* ------------------------------------------------------------- exchanges -- */

type Toggle = (key: string) => void;

/** One exchange: her words, then the wait, the answer, the failure, or the
 *  receipt. Memoised: it redraws only when its own exchange changes. */
const Exchange = memo(function Exchange({
  ex, slow, whole, allCites, canRetry, mark, onAskAgain, onOffer, onWhole, onCites,
}: {
  ex: ChatExchange;
  slow: boolean;
  whole: boolean;
  allCites: boolean;
  canRetry: boolean;
  mark: (name: string) => (el: HTMLElement | null) => void;
  onAskAgain: (ex: ChatExchange) => void;
  onOffer: (ex: ChatExchange) => void;
  onWhole: Toggle;
  onCites: Toggle;
}) {
  const qid = `inbox-ask-q-${domId(ex.key)}`;
  const waiting = ex.status === "waiting";
  return (
    <article className="qa" aria-labelledby={qid} aria-busy={waiting || undefined}>
      <p className="qa__q" id={qid} ref={mark(`${ex.key}:q`)} lang={chatLang(ex.text)}>{ex.text}</p>
      {waiting && (
        <p className="qa__wait">
          <span className="qa__dots" aria-hidden="true"><i /><i /><i /></span>
          {slow ? CHAT_WAIT_LONG : CHAT_WAIT}
        </p>
      )}
      {ex.status === "failed" && (
        <div className="qa__a" ref={mark(`${ex.key}:a`)}>
          <div className="qa__warn mailask__fail">
            {ex.fail}
            <div className="mailask__acts">
              <button type="button" className="btn btn--quiet btn--sm" disabled={!canRetry} onClick={() => onAskAgain(ex)}>
                {CHAT_ASK_AGAIN}
              </button>
            </div>
          </div>
        </div>
      )}
      {ex.status === "done" && ex.kind === "report" && (
        <div className="qa__a" ref={mark(`${ex.key}:a`)}>
          <p className="mailask__sent">
            <span className="tag is-on">{CHAT_SENT_TAG}</span>
            {ex.ref && <span>{chatRef(ex.ref)}</span>}
          </p>
          <p>{CHAT_SENT_BODY}</p>
        </div>
      )}
      {ex.status === "done" && ex.answer && (
        <Answer
          ex={ex}
          a={ex.answer}
          whole={whole}
          allCites={allCites}
          mark={mark}
          onOffer={onOffer}
          onWhole={onWhole}
          onCites={onCites}
        />
      )}
    </article>
  );
});

/** An answer: the verdict in full ink, the rest in secondary ink, then the
 *  emails it stood on, then how fresh its mail was. Any kind this build does
 *  not know is drawn the same way, as plain text with its citations. */
function Answer({ ex, a, whole, allCites, mark, onOffer, onWhole, onCites }: {
  ex: ChatExchange;
  a: ChatAnswer;
  whole: boolean;
  allCites: boolean;
  mark: (name: string) => (el: HTMLElement | null) => void;
  onOffer: (ex: ChatExchange) => void;
  onWhole: Toggle;
  onCites: Toggle;
}) {
  const now = new Date();
  const blocks = chatBlocks(a.text, a.cites);
  const numbered = chatCitesResolved(blocks);
  const cut = chatCut(blocks);
  const visible = whole ? blocks : blocks.slice(0, cut);
  const lang = chatLang(a.text);
  const notFound = a.kind === "not_found";
  const cites = notFound ? [] : a.cites;
  const listed = allCites ? cites : cites.slice(0, CHAT_CITES_SHOWN);
  const asOf = a.scope?.asOf ?? null;
  const foot = ex.restored ? chatAskedAsOf(ex.at, asOf, now) : chatAsOf(asOf, now);
  const scope = notFound ? chatScopeLine(a.scope, now) : null;
  const partial = a.scope?.reading === true;

  return (
    <div className="qa__a" ref={mark(`${ex.key}:a`)}>
      {visible.map((b, i) => (b.list ? (
        <ul key={i} className={`mailask__list${i === 0 ? " mailask__verdict" : ""}`} lang={lang}>
          {b.items.map((parts, j) => <li key={j}><Parts parts={parts} /></li>)}
        </ul>
      ) : (
        <p key={i} className={i === 0 ? "mailask__verdict" : undefined} lang={lang}><Parts parts={b.parts} /></p>
      )))}
      {cut < blocks.length && (
        <p className="mailask__foot">
          <button type="button" className="aside--go" aria-expanded={whole} onClick={() => onWhole(ex.key)}>
            {whole ? CHAT_SHOW_LESS : CHAT_SHOW_ALL}
          </button>
        </p>
      )}
      {/* Where a "not found" looked: the real window, in English chrome, and
          the tip only when rephrasing could help (not while still reading). */}
      {scope && <p>{partial ? scope : `${scope} ${CHAT_NOT_FOUND_TIP}`}</p>}
      {cites.length > 0 && (
        <div>
          <p className="mailask__lead">{chatFrom(cites.length)}</p>
          <ul className="mailask__cites" aria-label={CHAT_CITES_LABEL}>
            {listed.map((c) => <li key={c.n}><CiteLine c={c} numbered={numbered} now={now} /></li>)}
          </ul>
          {cites.length > CHAT_CITES_SHOWN && (
            <p className="mailask__lead">
              <button type="button" className="aside--go" aria-expanded={allCites} onClick={() => onCites(ex.key)}>
                {allCites ? CHAT_SHOW_FEWER : chatMore(cites.length - CHAT_CITES_SHOWN)}
              </button>
            </p>
          )}
        </div>
      )}
      {partial && <p className="mailask__foot">{CHAT_PARTIAL}</p>}
      {foot && <p className="mailask__foot">{foot}</p>}
      {offersReport(ex) && (
        <div className="mailask__acts">
          <button type="button" className="btn btn--quiet btn--sm" ref={mark(`${ex.key}:offer`)} onClick={() => onOffer(ex)}>
            {CHAT_OFFER_REPORT}
          </button>
        </div>
      )}
    </div>
  );
}

/** Answer text and its citation chips. Text nodes only: React escapes them,
 *  so a quoted `<b>` or `[link](url)` reads as exactly that. */
function Parts({ parts }: { parts: ChatPart[] }) {
  return (
    <>
      {parts.map((p, i) => ("cite" in p ? <Marker key={i} c={p.cite} /> : <Fragment key={i}>{p.text}</Fragment>))}
    </>
  );
}

/** An inline `[n]`: the citation's number as a chip, opening the email. */
function Marker({ c }: { c: ChatCite }) {
  const label = `Email ${c.n}: ${c.title || CHAT_NO_SUBJECT}`;
  if (c.url) {
    return (
      <a className="tabchip mailask__mark" href={c.url} target="_blank" rel="noreferrer" aria-label={label}>{c.n}</a>
    );
  }
  return (
    <span className="tabchip mailask__mark">
      <span className="sr">{label}</span>
      <span aria-hidden="true">{c.n}</span>
    </span>
  );
}

/** One email line, opening Gmail in a new tab when the server sent a link. */
function CiteLine({ c, numbered, now }: { c: ChatCite; numbered: boolean; now: Date }) {
  const body = (
    <>
      {numbered && <span className="mailask__n">{c.n}</span>}
      {citeLine(c, now)}
    </>
  );
  if (!c.url) return <span>{body}</span>;
  return (
    <a href={c.url} target="_blank" rel="noreferrer">
      {body}
      <span className="sr"> {CHAT_CITE_SR}</span>
    </a>
  );
}
