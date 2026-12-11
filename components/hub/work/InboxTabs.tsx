"use client";

/** Inbox Triage — the Work tabs band (a12 v2).
 *
 *  Once the agent has read the last 90 days it proposes kinds of work as tabs
 *  in her sheet, and she confirms on this one band: on the first connect, and
 *  again after a reconnect ("Keep these tabs"). It sits under the page head in
 *  every state and only changes height.
 *
 *  "Edit tabs" is the band's largest control, at the top right of its head in
 *  every state it is drawn in — while the agent is still reading, too — so
 *  she never has to wait for the agent, or hunt, to shape her own list. Only
 *  the open Edit tabs form itself goes without it.
 *
 *  Every sentence and every rule comes from `./inbox.ts` (`tabsBand`, the form
 *  functions, the name rules), where it is tested. This file draws, holds the
 *  open form, and does what a payload cannot: send, move focus, and keep the
 *  status poll from replacing a form that is open or sending.
 *
 *  Sample subjects are other people's words: fetched only when "Show
 *  examples" is pressed, held in memory only, drawn as plain text under the
 *  about line, and never put in a title, label, toast or log.
 */

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  apiBody, apiCode, apiStatus, inboxTabsDismiss, inboxTabsExamples, inboxTabsSave, inboxTabsSuggest,
  type InboxProfile, type InboxStatus,
} from "@/lib/api";
import { useHub } from "../context";
import { Ic } from "../Sprite";
import { RuleHead } from "../ui";
import {
  DEFAULT_MAX_TABS, DEFAULT_RESERVED, TABS_ABOUT_LESS, TABS_ABOUT_MORE, TABS_CONFLICT, TABS_EDIT_FIRST_STORY,
  TABS_EDIT_STORY, TABS_EXAMPLES_FAILED, TABS_LATER, TABS_LOOKING, TABS_NEW_READY, TABS_NOTHING_NEW, TABS_OWN_HINT,
  TABS_READING_STORY, TABS_READY_REST, TABS_READY_SECOND, TABS_SAVED_EDIT, TABS_SAVED_NEW, TABS_SUGGEST_AGAIN_NOTE,
  TABS_SUGGEST_LIMIT, TABS_WORKING_STORY,
  aboutCharsLeft, aboutFolds, addOwnRow, alwaysOnLine, atLimit, checkForm, checkRow, choicesOf, countLine, describeRow,
  exampleLine, firstError, freshForForm, appendSuggestions, isFirstList, keptChoices, newTabForm, readTabs, readyStory,
  removeRow, renameRow, rowNote, rowSide, serverTabErrors, staleLine, startEditForm, tabsBand, tabsBroughtBack,
  tabsNothingSaved, tabsReason, tickLabel, tickRow, trimStop, type InboxState, type TabForm, type TabLine, type TabRow,
} from "./inbox";

const TITLE_ID = "inbox-tabs-title";
const COUNT_ID = "inbox-tabs-count";
const LIST_ID = "inbox-tabs-list";

/** `bring:<id>` names the one row whose "Bring it back" is in flight. */
type Busy = "save" | "dismiss" | "suggest" | "keep" | `bring:${string}` | null;
/** Where focus goes after the next render: a named control, or a row field
 *  as `"<rid>:check" | "<rid>:name" | "<rid>:about"`. */
type FocusTo = "heading" | "add" | "side" | "edit" | "err" | string;
type Field = HTMLInputElement | HTMLTextAreaElement;

/** On the form's buttons and checkboxes: a press does not take focus out of
 *  the name being typed. Leaving a field checks it, and the error line that
 *  check inserts moves everything under it; a button that moves between the
 *  press and the release never gets its click. So the field keeps focus, the
 *  click lands, and the primary action checks every row and moves focus
 *  itself. Keyboard use is unaffected. */
const keepFocus = (e: { preventDefault: () => void }) => e.preventDefault();

/** Enter in a name only leaves the field (which validates it). Tabs are made
 *  only from the button, so a rename never makes tabs. The description is a
 *  textarea, where Enter is a new line as anywhere else; line breaks become
 *  spaces when it is saved (`cleanTabText`). */
const enterLeaves = (e: KeyboardEvent<HTMLInputElement>) => {
  if (e.key === "Enter") {
    e.preventDefault();
    e.currentTarget.blur();
  }
};

export function InboxTabsBand({ data, state, patch, reload }: {
  data: InboxStatus;
  state: InboxState;
  /** Lay a write's answer onto the latest status, never a stale copy. */
  patch: (f: (s: InboxStatus) => InboxStatus) => void;
  reload: () => void;
}) {
  const { toast } = useHub();
  const band = tabsBand(data, state);
  const read = readTabs(data);
  const max = read.tabs?.max ?? DEFAULT_MAX_TABS;
  const reserved = read.tabs?.reserved ?? DEFAULT_RESERVED;
  /** Her list's version as now loaded; a form keeps the one it opened with. */
  const version = read.tabs?.version ?? 0;
  const items = read.tabs?.items ?? [];
  const suggestions = read.profile?.suggestions ?? [];

  const [form, setForm] = useState<TabForm | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [failure, setFailure] = useState<string | null>(null);
  /** The form that was open when "Edit tabs" was pressed (the question, say),
   *  so Cancel goes back to it as she left it rather than dropping it. */
  const backTo = useRef<TabForm | null>(null);
  /** `null` = hidden. Keyed by suggestion key; never written to storage. */
  const [examples, setExamples] = useState<Record<string, string | null> | null>(null);
  const [exLoading, setExLoading] = useState(false);
  const [exFailed, setExFailed] = useState(false);
  const exTicket = useRef(0);
  /** "Suggest again" was pressed in this visit, so "Nothing new" can be said. */
  const [asked, setAsked] = useState(false);
  const [limited, setLimited] = useState(false);
  const [askErr, setAskErr] = useState<string | null>(null);
  const [focusTo, setFocusTo] = useState<FocusTo | null>(null);

  const head = useRef<HTMLHeadingElement>(null);
  const addBtn = useRef<HTMLButtonElement>(null);
  const sideBtn = useRef<HTMLButtonElement>(null);
  const editBtn = useRef<HTMLButtonElement>(null);
  const errLine = useRef<HTMLParagraphElement>(null);
  const fields = useRef(new Map<string, Field>());
  const field = (key: string) => (el: Field | null) => {
    if (el) fields.current.set(key, el);
    else fields.current.delete(key);
  };

  // The question's form opens by itself and is then held: the 60-second poll
  // re-reads the status, but never replaces a form she may be typing in. The
  // first frame draws the same form the effect then freezes.
  const kind = band?.kind ?? null;
  const readyForm = !form && band?.kind === "ready" ? newTabForm(band.suggestions, max, version) : null;
  useEffect(() => {
    if (kind === "ready") setForm((f) => f ?? newTabForm(suggestions, max, version));
    // Only on entering `ready`: a later poll must not rebuild it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);
  // A band that is no longer drawn (Gmail disconnected, say) drops its form.
  useEffect(() => {
    if (kind === null) {
      setForm(null);
      setExamples(null);
      setFailure(null);
      backTo.current = null;
    }
  }, [kind]);

  const cur = form ?? readyForm;

  useEffect(() => {
    if (focusTo === null) return;
    const el = focusTo === "heading" ? head.current
      : focusTo === "add" ? addBtn.current
      : focusTo === "side" ? sideBtn.current
      : focusTo === "edit" ? editBtn.current
      : focusTo === "err" ? errLine.current
      : fields.current.get(focusTo) ?? null;
    el?.focus();
    setFocusTo(null);
  }, [focusTo]);

  // A 409 reloads the status, which can swap the view under the error line
  // (the form becomes the list) and drop focus to the page. Put it back on
  // the line that says why, unless she has already moved on.
  useEffect(() => {
    if (!failure) return;
    const now = document.activeElement;
    if (!now || now === document.body) errLine.current?.focus();
  }, [kind, failure]);

  const locked = busy !== null;
  // From the profile, not the band: Edit tabs can be opened from any state,
  // and most bands do not carry it. No profile key (an older backend) means
  // there is nothing to ask; nor while the first read runs, which makes the
  // first suggestions on its own.
  const canSuggest = read.profile !== null && read.profile.state !== "off" && read.profile.state !== "waiting"
    && read.profile.suggestLeft !== 0 && !limited;

  /* ------------------------------------------------------------ the form -- */

  const firstCheck = (f: TabForm | null): FocusTo | null => (f?.rows[0] ? `${f.rows[0].rid}:check` : null);

  const tick = (rid: string, on: boolean) => {
    if (!cur || locked) return;
    setForm(tickRow(cur, rid, on, max));
  };
  const rename = (rid: string, v: string) => cur && setForm(renameRow(cur, rid, v));
  const describe = (rid: string, v: string) => cur && setForm(describeRow(cur, rid, v));
  const leave = (rid: string) => cur && setForm(checkRow(cur, rid, reserved));

  const addOwn = () => {
    if (locked) return;
    const base: TabForm = cur ?? { mode: "new", version, rows: [], errors: {} };
    const { form: next, rid } = addOwnRow(base, max);
    if (!rid) return; // at the cap: the button is aria-disabled, its line says why
    setForm(next);
    setFocusTo(`${rid}:name`);
  };
  const remove = (rid: string) => {
    if (!cur || locked) return;
    setForm(removeRow(cur, rid));
    setFocusTo("add");
  };

  /** "Edit tabs", from any state. With no tab yet the form opens with one
   *  empty row of her own, focused, and the suggestions unticked. */
  const openEdit = (focusTabId: string | null = null) => {
    if (locked) return;
    backTo.current = cur && cur.mode === "new" ? cur : null;
    const { form: next, focus } = startEditForm(items, suggestions, max, version);
    setForm(next);
    setFailure(null);
    setExamples(null);
    const row = focusTabId ? next.rows.find((r) => r.id === focusTabId) : null;
    setFocusTo(row ? `${row.rid}:name` : focus);
  };
  /** Cancel in Edit tabs: back to the form she came from, if any, else to the
   *  band; focus back on "Edit tabs" either way. */
  const cancelEdit = () => {
    if (locked) return;
    const back = backTo.current;
    backTo.current = null;
    setForm(back);
    setFailure(null);
    setExamples(null);
    setFocusTo("edit");
  };
  const seeSuggestions = () => {
    const next = newTabForm(suggestions, max, version);
    setForm(next);
    setFocusTo(firstCheck(next));
  };
  const closeForm = (to: FocusTo) => {
    setForm(null);
    setFailure(null);
    setExamples(null);
    backTo.current = null;
    setFocusTo(to);
  };

  /** The answer every write shares. 409: her list moved somewhere else, so
   *  say so in the server's words, reload, and start again from the list as it
   *  now stands. `true` when handled. A 404 (no work tabs kept for this
   *  account) is not handled here: it is a failure like any other, said in
   *  words by `tabsReason`, with the band and whatever she typed left in
   *  place. */
  const refused = (e: unknown): boolean => {
    if (apiStatus(e) === 409) {
      const sent = apiBody(e).message;
      const inner = e instanceof Error && e.message !== "Request failed" ? e.message.trim() : "";
      setFailure(typeof sent === "string" && sent.trim() ? sent.trim() : inner || TABS_CONFLICT);
      setForm(null);
      setExamples(null);
      backTo.current = null;
      setFocusTo("err");
      reload();
      return true;
    }
    return false;
  };

  const save = async () => {
    if (!cur || locked) return;
    const line = countLine(cur, max);
    if (line?.blocked) {
      // aria-disabled stays focusable; pressing it shows where to start.
      if (cur.mode === "new") setFocusTo(firstCheck(cur));
      return;
    }
    const checked = checkForm(cur, reserved, max);
    const first = firstError(checked);
    setForm(checked);
    if (first) {
      setFocusTo(`${first.rid}:${first.field}`);
      return;
    }
    setFailure(null);
    setBusy("save");
    const { items: chosen, rids } = choicesOf(checked);
    try {
      const res = await inboxTabsSave(checked.version, chosen);
      const tabs = res?.tabs;
      if (tabs) patch((s) => ({ ...s, tabs }));
      setForm(null);
      setExamples(null);
      backTo.current = null;
      // Her first list is new tabs, wherever the form was opened from.
      toast(checked.mode === "edit" && !isFirstList(checked) ? TABS_SAVED_EDIT : TABS_SAVED_NEW, "ok");
      setFocusTo("heading");
      reload();
    } catch (e: unknown) {
      if (refused(e)) return;
      if (apiStatus(e) === 422) {
        const laid = serverTabErrors(apiBody(e), rids, checked, max);
        if (laid) {
          setForm(laid.form);
          if (laid.band) setFailure(laid.band);
          const f = firstError(laid.form);
          setFocusTo(f ? `${f.rid}:${f.field}` : "err");
          return;
        }
      }
      setFailure(tabsNothingSaved(tabsReason(e)));
      setFocusTo("err");
    } finally {
      setBusy(null);
    }
  };

  /** "Not now". On the question itself it is stored on the server, so the
   *  sheet's pointer can go away; on a form opened from a quieter state it
   *  only closes the form. */
  const notNow = async () => {
    if (locked) return;
    if (band?.kind !== "ready") {
      closeForm(band?.kind === "declined" ? "side" : "add");
      return;
    }
    setFailure(null);
    setBusy("dismiss");
    try {
      const res = await inboxTabsDismiss();
      const tabs = res?.tabs;
      if (tabs) patch((s) => ({ ...s, tabs: { ...(s.tabs ?? { items: [] }), ...tabs } }));
      closeForm("side");
    } catch (e: unknown) {
      if (refused(e)) return;
      setFailure(tabsNothingSaved(tabsReason(e)));
      setFocusTo("err");
    } finally {
      setBusy(null);
    }
  };

  /** "Keep these tabs" (after a reconnect) and "Bring it back" (a tab she
   *  deleted in Sheets): the same PUT, with the list as it stands. */
  const sendKept = async (bringBack: string | null, done: string) => {
    if (locked) return;
    setFailure(null);
    setBusy(bringBack === null ? "keep" : `bring:${bringBack}`);
    try {
      const res = await inboxTabsSave(version, keptChoices(items, bringBack));
      const tabs = res?.tabs;
      if (tabs) patch((s) => ({ ...s, tabs }));
      toast(done, "ok");
      setFocusTo("heading");
      reload();
    } catch (e: unknown) {
      if (refused(e)) return;
      setFailure(tabsNothingSaved(tabsReason(e)));
      setFocusTo("err");
    } finally {
      setBusy(null);
    }
  };

  const suggest = async () => {
    if (locked) return;
    setBusy("suggest");
    setAskErr(null);
    try {
      const res = await inboxTabsSuggest();
      const next: Partial<InboxProfile> = res?.profile ?? { state: "requested" };
      patch((s) => ({ ...s, profile: { ...(s.profile ?? { state: "requested" }), ...next } as InboxProfile }));
      setAsked(true);
      // The question's own form gives way to "Working out your kinds of work";
      // Edit tabs stays open, and new kinds join it unticked when they come.
      if (cur?.mode === "new") closeForm("heading");
      reload();
    } catch (e: unknown) {
      if (refused(e)) return;
      if (apiStatus(e) === 429 || apiCode(e) === "limit") setLimited(true);
      else setAskErr(`The agent was not asked — ${trimStop(tabsReason(e))}.`);
    } finally {
      setBusy(null);
    }
  };

  const toggleExamples = useCallback(async () => {
    const ticket = ++exTicket.current;
    if (examples !== null || exLoading) {
      setExamples(null);
      setExLoading(false);
      setExFailed(false);
      return;
    }
    const keys = (cur?.rows ?? [])
      .filter((r) => r.origin === "suggestion" && r.key)
      .map((r) => r.key as string);
    setExLoading(true);
    setExFailed(false);
    const got = await Promise.allSettled(keys.map((k) => inboxTabsExamples(k)));
    if (ticket !== exTicket.current) return; // hidden again, or asked again, meanwhile
    const shown: Record<string, string | null> = {};
    let ok = 0;
    got.forEach((r, i) => {
      if (r.status === "fulfilled") {
        ok += 1;
        shown[keys[i]] = exampleLine(r.value?.subjects);
      } else if (apiStatus(r.reason) === 404) {
        // Not in her proposal (any more): no samples for that row, not a failure.
        ok += 1;
        shown[keys[i]] = null;
      }
    });
    setExamples(shown);
    setExFailed(keys.length > 0 && ok === 0);
    setExLoading(false);
  }, [examples, exLoading, cur]);

  /* -------------------------------------------------------------- render -- */

  if (!band) return null;

  const failLine = failure && (
    <p className="err" role="alert" tabIndex={-1} ref={errLine}>{failure}</p>
  );
  const askLines = (
    <>
      {limited && <span className="hook__note">{TABS_SUGGEST_LIMIT}</span>}
      {askErr && <p className="err" role="alert">{askErr}</p>}
    </>
  );

  /** "Edit tabs": the accent's filled button at full height, top right of
   *  the head, in every view but the open Edit tabs form. In a form she is
   *  typing in, a press does not take focus out of the field (`keepFocus`). */
  const editButton = (inForm: boolean) => (
    <button
      ref={editBtn}
      type="button"
      className="btn btn--mark"
      disabled={locked}
      onMouseDown={inForm ? keepFocus : undefined}
      onClick={() => openEdit()}
    >
      <Ic name="draft" />
      {band.edit}
    </button>
  );
  /** The head's right-hand side: any quiet links, then "Edit tabs". */
  const headSide = (links: ReactNode, edit: ReactNode) => (
    <div className="tabs__top">
      {links}
      {edit}
    </div>
  );

  /* ---- the form: the question (new) or Edit tabs (edit) ---- */
  if (cur) {
    const edit = cur.mode === "edit";
    const first = edit && isFirstList(cur);
    const line = countLine(cur, max);
    const limit = atLimit(cur, max);
    const hasSuggestions = cur.rows.some((r) => r.origin === "suggestion");
    const exampleKeys = cur.rows.some((r) => r.origin === "suggestion" && r.key);
    const working = read.profile?.state === "requested";
    const reading = read.profile?.state === "waiting";
    const fresh = read.profile?.state === "ready" ? freshForForm(cur, suggestions) : 0;
    const saving = busy === "save";
    const stale = !edit && hasSuggestions ? staleLine(read.profile) : null;

    const story = edit ? (first ? TABS_EDIT_FIRST_STORY : TABS_EDIT_STORY)
      : hasSuggestions ? readyStory(read.profile)
      : band.kind === "few" || band.kind === "no_groups" || band.kind === "unavailable" ? band.story
      : null;

    const more = edit ? (
      <>
        {working ? <span className="hook__note" role="status">{first ? TABS_WORKING_STORY : TABS_LOOKING}</span>
          : reading ? <span className="hook__note">{TABS_READING_STORY}</span>
          : fresh > 0 ? (
            <span className="hook__note" role="status">
              {TABS_NEW_READY}{" "}
              <button type="button" className="aside--go" disabled={locked} onMouseDown={keepFocus} onClick={() => setForm(appendSuggestions(cur, suggestions))}>
                Show them
              </button>
            </span>
          )
          : asked ? <span className="hook__note" role="status">{TABS_NOTHING_NEW}</span>
          : canSuggest ? <span className="hook__note">{TABS_SUGGEST_AGAIN_NOTE}</span>
          : null}
        {askLines}
      </>
    ) : (
      <>
        {stale && <span className="hook__note">{stale}</span>}
        {askLines}
      </>
    );

    // Only while suggestions are listed; tabs that already exist show none.
    const showEx = exampleKeys;
    const exOpen = examples !== null || exLoading;
    const showSuggest = canSuggest && (edit ? !working : stale !== null);
    const links = (showEx || showSuggest) && (
      <span className="aside">
        {showEx && (
          <button type="button" className="aside--go" aria-expanded={exOpen} disabled={locked} onMouseDown={keepFocus} onClick={() => void toggleExamples()}>
            {exOpen ? "Hide examples" : "Show examples"}
          </button>
        )}
        {showSuggest && (
          <button type="button" className="aside--go" disabled={locked} onMouseDown={keepFocus} onClick={() => void suggest()}>
            Suggest again
          </button>
        )}
      </span>
    );

    // Edit tabs shows none (it lists her tabs); her first list does, as the
    // question does.
    const fixed = edit && !first ? null : alwaysOnLine(read.tabs?.fixedLive ?? []);

    return (
      <section className="band tabs" aria-labelledby={TITLE_ID} aria-busy={locked || undefined}>
        <RuleHead
          title="Work tabs"
          id={TITLE_ID}
          headRef={head}
          note={story ? <span role="status">{story}</span> : undefined}
          more={more}
          aside={headSide(links, !edit && editButton(true))}
        />
        {!edit && hasSuggestions && <p className="tabs__second">{TABS_READY_SECOND}</p>}
        {exFailed && <p className="hook__note tabs__exfail">{TABS_EXAMPLES_FAILED}</p>}

        {cur.rows.length > 0 && (
          <>
            <p className="sr" id={LIST_ID}>{edit ? "Your tabs" : "Suggested tabs"}</p>
            <ul className="rows tabs__list" aria-labelledby={LIST_ID}>
              {cur.rows.map((row) => (
                <FormRow
                  key={row.rid}
                  row={row}
                  mode={cur.mode}
                  errors={cur.errors[row.rid] ?? {}}
                  example={examples && row.origin === "suggestion" && row.key ? examples[row.key] ?? null : null}
                  locked={locked}
                  capped={limit && !row.on}
                  field={field}
                  onTick={tick}
                  onRename={rename}
                  onDescribe={describe}
                  onLeave={leave}
                  onRemove={remove}
                />
              ))}
            </ul>
          </>
        )}

        {fixed && <p className="prio__from">{fixed}</p>}
        {!edit && hasSuggestions && <p className="prio__from">{TABS_READY_REST}</p>}

        <div className="tabs__add">
          <button
            ref={addBtn}
            type="button"
            className="btn btn--quiet btn--sm"
            disabled={locked}
            aria-disabled={limit ? true : undefined}
            aria-describedby={limit ? COUNT_ID : undefined}
            onMouseDown={keepFocus}
            onClick={addOwn}
          >
            Add a tab of my own
          </button>
        </div>

        <p className="tabs__count" id={COUNT_ID} role="status">{line?.text ?? ""}</p>
        {failLine}
        <div className="tabs__acts">
          <button
            type="button"
            className="btn btn--solid"
            disabled={locked}
            aria-disabled={line?.blocked ? true : undefined}
            aria-describedby={line?.blocked ? COUNT_ID : undefined}
            onMouseDown={keepFocus}
            onClick={() => void save()}
          >
            {saving ? (edit ? "Saving…" : "Making tabs…") : edit ? "Save changes" : "Make these tabs"}
          </button>
          {edit ? (
            <button type="button" className="btn btn--quiet" disabled={locked} onMouseDown={keepFocus} onClick={cancelEdit}>
              Cancel
            </button>
          ) : (
            <button type="button" className="btn btn--quiet" disabled={locked} onMouseDown={keepFocus} onClick={() => void notNow()}>
              Not now
            </button>
          )}
        </div>
        {!edit && <p className="hook__note tabs__later">{TABS_LATER}</p>}
      </section>
    );
  }

  /* ---- every state without a form ---- */

  /** One state's band. Its failure line follows the body, unless the body
   *  places it itself (`inline`, for the two with rows and a button under
   *  them). */
  const section = (
    story: string | null,
    body: ReactNode,
    opts: { more?: ReactNode; links?: ReactNode; inline?: boolean } = {},
  ) => (
    <section className="band tabs" aria-labelledby={TITLE_ID} aria-busy={locked || undefined}>
      <RuleHead
        title="Work tabs"
        id={TITLE_ID}
        headRef={head}
        note={story ? <span role="status">{story}</span> : undefined}
        more={opts.more}
        aside={headSide(opts.links ?? null, editButton(false))}
      />
      {body}
      {!opts.inline && failLine}
    </section>
  );

  const addButton = (
    <button ref={addBtn} type="button" className="btn btn--quiet" disabled={locked} onClick={addOwn}>
      Add a tab of my own
    </button>
  );
  const suggestButton = (label: string) => (
    <button type="button" className="btn btn--quiet" disabled={locked} onClick={() => void suggest()}>
      {busy === "suggest" ? "Asking…" : label}
    </button>
  );

  switch (band.kind) {
    case "own":
      return section(band.story, band.fixed && <p className="prio__from">{band.fixed}</p>);

    case "reading":
      return section(band.story, (
        <>
          <p className="tabs__say">{band.body}</p>
          <p className="tabs__say">{band.own}</p>
          {band.fixed && <p className="prio__from">{band.fixed}</p>}
        </>
      ));

    case "working":
      return section(band.story, (
        <>
          <p className="tabs__say"><span className="st running"><i aria-hidden="true" /></span>{band.body}</p>
          <p className="tabs__say">{band.own}</p>
        </>
      ));

    case "few":
      return section(band.story, (
        <>
          <p className="tabs__say">{band.body}</p>
          <span className="hook__note">{band.note}</span>
          <p className="tabs__say tabs__gap">{band.add}</p>
          <div className="tabs__acts">{addButton}</div>
          {band.fixed && <p className="prio__from">{band.fixed}</p>}
        </>
      ));

    case "no_groups":
      return section(band.story, (
        <>
          <p className="tabs__say">{band.body}</p>
          <p className="tabs__say">{band.add}</p>
          <div className="tabs__acts">
            {addButton}
            {canSuggest && suggestButton("Suggest again")}
          </div>
          {!band.canSuggest && !limited && <span className="hook__note">{TABS_SUGGEST_LIMIT}</span>}
          {askLines}
        </>
      ));

    case "unavailable":
      return section(band.story, (
        <>
          <p className="tabs__say">{band.body}</p>
          <div className="tabs__acts">
            {canSuggest && suggestButton("Try again")}
            {addButton}
          </div>
          {!band.canSuggest && !limited && <span className="hook__note">{TABS_SUGGEST_LIMIT}</span>}
          {askLines}
        </>
      ));

    case "declined":
      return section(null, (
        <p className="prio__from tabs__declined">
          {band.line}{" "}
          <button
            ref={sideBtn}
            type="button"
            className="aside--go"
            disabled={locked}
            onClick={band.action === "see" ? seeSuggestions : addOwn}
          >
            {band.action === "see" ? "See suggestions" : "Add a tab"}
          </button>
        </p>
      ));

    // "Change tabs" was this question's second answer; "Edit tabs" at the top
    // is the same action, so the question keeps one button of its own.
    case "reconnect":
      return section(band.story, (
        <>
          <p className="tabs__say">{band.ask}</p>
          <ul className="rows tabs__list" aria-label="Your work tabs">
            {band.rows.map((l) => <ReadRow key={l.id} line={l} showAbout />)}
          </ul>
          {failLine}
          <div className="tabs__acts">
            <button
              type="button"
              className="btn btn--solid"
              disabled={locked}
              onClick={() => void sendKept(null, band.keepToast)}
            >
              {busy === "keep" ? "Saving…" : "Keep these tabs"}
            </button>
          </div>
          <p className="hook__note tabs__later">{TABS_LATER}</p>
        </>
      ), { inline: true });

    case "list": {
      const nothingNew = asked && !band.working && band.fresh === 0
        && (read.profile?.state === "ready" || read.profile?.state === "not_enough");
      const more = (
        <>
          {band.working ? <span className="hook__note" role="status">{TABS_LOOKING}</span>
            : band.fresh > 0 ? (
              <span className="hook__note" role="status">
                {TABS_NEW_READY}{" "}
                <button type="button" className="aside--go" disabled={locked} onClick={() => openEdit()}>Show them</button>
              </span>
            )
            : nothingNew ? <span className="hook__note" role="status">{TABS_NOTHING_NEW}</span>
            : null}
          {askLines}
        </>
      );
      return section(band.story, (
        <>
          <ul className="rows tabs__list" aria-label="Your work tabs">
            {band.rows.map((l) => (
              <ReadRow
                key={l.id}
                line={l}
                locked={locked}
                bringing={busy === `bring:${l.id}`}
                onBringBack={() => void sendKept(l.id, tabsBroughtBack(l.name))}
                onRename={() => openEdit(l.id)}
              />
            ))}
          </ul>
          {failLine}
          {band.fixed && <p className="prio__from">{band.fixed}</p>}
        </>
      ), { more, inline: true });
    }
  }
}

/* ------------------------------------------------------------------ rows -- */

/** One row of the form: checkbox, then the name (and, for a tab of her own,
 *  the description and Remove), then the count. */
function FormRow({
  row, mode, errors, example, locked, capped, field, onTick, onRename, onDescribe, onLeave, onRemove,
}: {
  row: TabRow;
  mode: TabForm["mode"];
  errors: { name?: string; about?: string };
  /** The examples line, already cleaned and quoted; `null` when hidden. */
  example: string | null;
  locked: boolean;
  /** Unticked at the cap: the checkbox says why instead of ticking. */
  capped: boolean;
  field: (key: string) => (el: Field | null) => void;
  onTick: (rid: string, on: boolean) => void;
  onRename: (rid: string, v: string) => void;
  onDescribe: (rid: string, v: string) => void;
  onLeave: (rid: string) => void;
  onRemove: (rid: string) => void;
}) {
  const id = `inbox-tab-${row.rid}`;
  const own = row.origin === "own";
  const note = mode === "edit" ? rowNote(row) : null;
  const left = own ? aboutCharsLeft(row.about) : null;
  const aboutDescribedBy = [
    errors.about ? `${id}-derr` : null,
    left ? `${id}-left` : null,
    `${id}-hint`,
  ].filter(Boolean).join(" ");
  const describedBy = [
    !own && row.about ? `${id}-about` : null,
    `${id}-side`,
    own ? `${id}-hint` : null,
    errors.name ? `${id}-err` : null,
  ].filter(Boolean).join(" ");

  return (
    <li className={`trow${row.on ? "" : " is-off"}`}>
      <input
        ref={field(`${row.rid}:check`)}
        type="checkbox"
        onMouseDown={keepFocus}
        checked={row.on}
        disabled={locked}
        aria-disabled={capped ? true : undefined}
        aria-describedby={capped ? COUNT_ID : undefined}
        aria-label={tickLabel(row, mode)}
        onChange={(e) => onTick(row.rid, e.target.checked)}
      />
      <div className="trow__b">
        <label className="sr" htmlFor={`${id}-name`}>{own ? "Name of your tab" : "Tab name"}</label>
        <input
          ref={field(`${row.rid}:name`)}
          id={`${id}-name`}
          className="inp trow__name"
          type="text"
          autoComplete="off"
          value={row.name}
          placeholder={own ? "Tab name" : undefined}
          disabled={locked}
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={describedBy || undefined}
          onChange={(e) => onRename(row.rid, e.target.value)}
          onBlur={() => onLeave(row.rid)}
          onKeyDown={enterLeaves}
        />
        {errors.name && <p className="err" id={`${id}-err`} role="alert">{errors.name}</p>}
        {own ? (
          <>
            <label className="sr" htmlFor={`${id}-desc`}>What goes in this tab (optional)</label>
            {/* No `maxLength`: a long paste is kept whole and the line under
                it says how far over it is, rather than cut off unseen. */}
            <textarea
              ref={field(`${row.rid}:about`)}
              id={`${id}-desc`}
              className="inp trow__desc"
              rows={3}
              autoComplete="off"
              value={row.about}
              placeholder="What goes in it (optional)"
              disabled={locked}
              aria-invalid={errors.about ? true : undefined}
              aria-describedby={aboutDescribedBy}
              onChange={(e) => onDescribe(row.rid, e.target.value)}
              onBlur={() => onLeave(row.rid)}
            />
            {errors.about && <p className="err" id={`${id}-derr`} role="alert">{errors.about}</p>}
            {left && <span className="hook__note" id={`${id}-left`}>{left}</span>}
            <span className="hook__note" id={`${id}-hint`}>{TABS_OWN_HINT}</span>
          </>
        ) : (
          row.about && <AboutText id={`${id}-about`} text={row.about} inForm />
        )}
        {example && <span className="trow__ex">{example}</span>}
        {mode === "edit" && row.origin === "suggestion" && <span className="tag">Suggested</span>}
        {mode === "edit" && row.origin === "tab" && <span className="hook__note" role="status">{note ?? ""}</span>}
      </div>
      <div className="trow__n">
        <span id={`${id}-side`}>{rowSide(row)}</span>
        {own && (
          <button
            type="button"
            className="aside--go"
            aria-label="Remove this tab from the list"
            disabled={locked}
            onMouseDown={keepFocus}
            onClick={() => onRemove(row.rid)}
          >
            Remove
          </button>
        )}
      </div>
    </li>
  );
}

/** One confirmed tab, read-only: the name (a link once it is in the sheet),
 *  then its state on the right. */
function ReadRow({ line: l, showAbout = false, locked = false, bringing = false, onBringBack, onRename }: {
  line: TabLine;
  showAbout?: boolean;
  locked?: boolean;
  bringing?: boolean;
  onBringBack?: () => void;
  onRename?: () => void;
}) {
  return (
    <li className={`trow is-read${l.muted ? " is-off" : ""}`}>
      <div className="trow__b">
        {l.href ? (
          <a className="trow__name" href={l.href} target="_blank" rel="noreferrer" aria-label={`Open the ${l.name} tab in your sheet`}>
            {l.name}
          </a>
        ) : (
          <b className="trow__name">{l.name}</b>
        )}
        {showAbout && l.about && <AboutText text={l.about} />}
        {l.note && <span className="hook__note">{l.note}</span>}
      </div>
      <div className="trow__n">
        {l.tag ? <span className="tag">{l.tag}</span> : l.right && <span>{l.right}</span>}
        {l.action === "bring_back" && onBringBack && (
          <button
            type="button"
            className="btn btn--quiet btn--sm"
            disabled={locked}
            aria-label={`Bring back the ${l.name} tab`}
            onClick={onBringBack}
          >
            {bringing ? "Saving…" : "Bring it back"}
          </button>
        )}
        {l.action === "rename" && onRename && (
          <button type="button" className="btn btn--quiet btn--sm" disabled={locked} onClick={onRename}>
            Rename
          </button>
        )}
      </div>
    </li>
  );
}

/** A tab's description as text. Up to `TAB_ABOUT_FOLD` characters it is drawn
 *  whole, as before; longer, two lines high with "Show more", so a 1,000
 *  character description cannot push the rest of the band out of view. The
 *  full text is always in the DOM (a screen reader reads it all), and the
 *  button appears only when the two lines really cut it off at this width. */
function AboutText({ text, id, inForm = false }: { text: string; id?: string; inForm?: boolean }) {
  const folds = aboutFolds(text);
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(folds);
  const box = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const el = box.current;
    if (!el || !folds || open) return;
    const check = () => setCut(el.scrollHeight > el.clientHeight + 1);
    check();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(check);
    watch.observe(el);
    return () => watch.disconnect();
  }, [folds, open, text]);

  return (
    <>
      <span ref={box} id={id} className={`trow__about${folds && !open ? " is-folded" : ""}`}>{text}</span>
      {folds && (cut || open) && (
        <button
          type="button"
          className="aside--go trow__more"
          aria-expanded={open}
          aria-controls={id}
          onMouseDown={inForm ? keepFocus : undefined}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? TABS_ABOUT_LESS : TABS_ABOUT_MORE}
        </button>
      )}
    </>
  );
}
