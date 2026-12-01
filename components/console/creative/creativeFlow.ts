/** The brochure and flyer journey's decisions, with no React and no DOM.
 *
 *  `CreativeAgent.tsx` draws seven screens (setup, planning, questions, plan
 *  review, making, result, edit a page). Which one is on screen, what a press
 *  may send, and what happens after a request is refused are decisions rather
 *  than drawing, so they live here and are proved in `creativeFlow.test.ts`
 *  the way `lib/requestPolicy.ts` and `gd2/autoPilot.ts` keep theirs provable.
 *
 *  Four promises this module exists to keep:
 *
 *  1. **One paid generation per press.** Making a piece generates images, and
 *     images cost money. `PressGate` admits one press at a time, `makePiece`
 *     sends at most one generate call, and after any refusal it reads the run
 *     once and lets the server's `progress.state` choose the screen instead of
 *     offering the button again.
 *  2. **Ask, don't invent.** When the planner has too little it returns
 *     questions and no plan. Answers go back as typed; a question left blank
 *     is left blank, and "make it with what I gave" plans without it.
 *  3. **Nothing invented here either.** A field the backend does not serve is
 *     `null`, never a default dressed as a fact: no page count becomes an
 *     image count, no missing paper list becomes "US Letter".
 *  4. **Supplied words stay the user's.** Facts are built from what was typed
 *     and nothing else, so a blank group sends nothing.
 *
 *  Every word, wire code and number used here is named in `creativeCopy.ts`.
 *  Runtime imports are relative on purpose: vitest runs these modules without
 *  the `@/` alias.
 */

import {
  ApiError, apiBody, apiCode, apiStatus,
  type CreativeAnswer, type CreativeArtifact, type CreativeFacts, type CreativeLeftOut, type CreativeNeed,
  type CreativePageEdit, type CreativePageFlag, type CreativePaperSize, type CreativePlan,
  type CreativePlanPage, type CreativePlanSlot, type CreativeQuestion, type CreativeRun,
  type CreativeTypesReply,
} from "../../../lib/api";
import { describeFailure } from "../../../lib/load";
import {
  BRIEF_ECHO_CHARS, COPY, COPY_MODE, DETAIL_FIELDS, DETAIL_GROUPS, FACT_GROUPS, FACT_MESSAGE_JOIN, FLAG, FLYER_KINDS,
  HTTP_UNPROCESSABLE, IMAGE_KIND, KIT_FIELD, LINK_SCHEMES, MAKE_SLOW_AFTER_MS, NEED_FILLED, NEED_KEY,
  ORIGIN, PAGE_STATUS, PAPER_SHORT, PAPER_SIZES, PDF_MIME, PDF_NAME, PERCENT, PIECE_TRAITS, PIECE_TYPES, PIECE_WORDS,
  PLAN_SLOW_AFTER_MS, PROGRESS, QUESTIONS_NOT_ENOUGH, QUESTION_KIND, REFUSAL, RUN_AWAITING_ANSWERS, SOCIAL_TYPE, SOURCE,
  SWITCHED_OFF, TYPE_ROW, UNREACHABLE_AFTER_CHECKS, VALIDATION_PATH_NOISE, VALIDATION_PREFIX,
  type DetailGroupDef,
} from "./creativeCopy";

/* ------------------------------- the piece -------------------------------- */

export type PieceType = (typeof PIECE_TYPES)[number];

export const isPieceType = (v: unknown): v is PieceType =>
  typeof v === "string" && (PIECE_TYPES as readonly string[]).includes(v);

/** `Piece` heads a screen, `piece` sits inside a sentence. */
export const pieceWords = (type: PieceType): { Piece: string; piece: string } => PIECE_WORDS[type];

/** "1 image" or "4 images" — the count is always the backend's. */
export const imagesPhrase = (k: number): string => (k === 1 ? COPY.plan.imagesOne : COPY.plan.images(k));

/** "2", "2 and 4", "2, 3 and 5". */
const numberList = (ns: readonly number[]): string =>
  ns.length < 2 ? String(ns[0] ?? "") : `${ns.slice(0, -1).join(COPY.listJoin)}${COPY.and}${ns[ns.length - 1]}`;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/* -------------------------- what a refusal says --------------------------- */

/** A request body the backend could not accept, as sentences: one per field
 *  it named, each saying which field and why. Empty for any other rejection.
 *  Without this a bad email or an over-long answer would read "Request
 *  failed", with nothing to say which field to fix. */
export function fieldProblems(e: unknown): string[] {
  if (apiStatus(e) !== HTTP_UNPROCESSABLE) return [];
  const rows: unknown = apiBody(e).detail;
  if (!Array.isArray(rows)) return [];
  const out: string[] = [];
  for (const row of rows) {
    if (!isRecord(row) || typeof row.msg !== "string") continue;
    const why = row.msg.startsWith(VALIDATION_PREFIX) ? row.msg.slice(VALIDATION_PREFIX.length) : row.msg;
    const path = (Array.isArray(row.loc) ? row.loc : [])
      .filter((part): part is string => typeof part === "string")
      .filter((part) => !(VALIDATION_PATH_NOISE as readonly string[]).includes(part))
      .join(" ")
      .replace(/[._]+/g, " ")
      .trim();
    const where = path ? path[0].toUpperCase() + path.slice(1) : "";
    out.push(COPY.fieldProblem(where, why));
  }
  return out;
}

/** What to tell the person about a rejected request: the field the backend
 *  named, else the backend's own sentence, else `fallback`. */
export const refusalSentence = (e: unknown, fallback: string): string =>
  fieldProblems(e)[0] ?? describeFailure(e, fallback);

const refusedAs = (e: unknown, code: string): boolean => apiCode(e) === code;

/* ------------------------------ entry points ------------------------------ */

/** Which flow the art workspace's route asks for. `openWork("art", "",
 *  "brochure")` writes `#/w/art/brochure`, and a reload parses that hash with
 *  "brochure" as the *subject*, so both places are read. Anything else — the
 *  studio, a run id, another section — is the studio's own business. */
export function startTypeFromRoute(
  work: { subject: string; section: string } | null | undefined,
): PieceType | null {
  if (!work) return null;
  const named = work.section || work.subject;
  return isPieceType(named) ? named : null;
}

/** The studio's "What are you making?" row, after "Social post": the types the
 *  backend lists, under this screen's own names and in its own order. A type
 *  the backend does not list has no button — so Flyer appears with the
 *  backend's flyer type, not before — and one this screen has no name for
 *  keeps the backend's label. */
export function typeRow(types: readonly { key: string; label: string }[]): { key: string; label: string }[] {
  const listed = new Set(types.map((t) => t.key));
  const known = TYPE_ROW.filter((t) => listed.has(t.key)).map((t) => ({ key: t.key, label: t.label }));
  const others = types
    .filter((t) => t.key !== SOCIAL_TYPE && !TYPE_ROW.some((k) => k.key === t.key))
    .map((t) => ({ key: t.key, label: t.label || t.key }));
  return [...known, ...others];
}

/* A brief typed in the hub's brief dialog has to reach the setup screen, which
   lives in another tree behind a route change. One slot, read once. */
let handedBrief = "";

/** Leave a brief for the setup screen that is about to open. */
export function handBrief(text: string): void {
  handedBrief = text.trim() ? text : "";
}

/** Collect it. Empty when nothing was left, and empty the second time. */
export function takeBrief(): string {
  const text = handedBrief;
  handedBrief = "";
  return text;
}

/* -------------------------------- the paper ------------------------------- */

export const isPaperSize = (v: unknown): v is CreativePaperSize =>
  typeof v === "string" && (PAPER_SIZES as readonly string[]).includes(v);

/** The sizes the backend says it makes, in the order this screen lists them.
 *  Empty when it lists none: then no size control is drawn and no size is
 *  sent, because a choice the backend would ignore is not a choice. */
export function paperSizesOf(meta: Pick<CreativeTypesReply, "paper_sizes"> | null | undefined): CreativePaperSize[] {
  const raw: readonly unknown[] = Array.isArray(meta?.paper_sizes) ? meta.paper_sizes : [];
  const keys = raw.map((row) => (typeof row === "string" ? row : isRecord(row) ? row.key : null));
  return PAPER_SIZES.filter((size) => keys.includes(size));
}

/** The size to start on: the backend's default when it offers it, else the
 *  first it offers, else none. */
export function defaultPaperSize(
  meta: Pick<CreativeTypesReply, "paper_sizes" | "default_paper_size"> | null | undefined,
): CreativePaperSize | null {
  const sizes = paperSizesOf(meta);
  const named = meta?.default_paper_size;
  if (isPaperSize(named) && sizes.includes(named)) return named;
  return sizes[0] ?? null;
}

/** A piece the backend may not offer yet ships with its type: until the type
 *  list names it, its entry says so instead of offering a form whose first
 *  call is refused. The answer is what to say and what to offer instead, or
 *  null — and unknown (the list has not loaded) is not "off". */
export function switchedOff(
  type: PieceType,
  meta: Pick<CreativeTypesReply, "types"> | null | undefined,
): (typeof SWITCHED_OFF)[PieceType] | null {
  if (!meta || meta.types.some((t) => t.key === type)) return null;
  return SWITCHED_OFF[type] ?? null;
}

/** Whether the setup screen has to hear the type list before drawing a form:
 *  only for a piece that can be off, and only until the list has settled. */
export const awaitsTypeList = (type: PieceType, settled: boolean): boolean =>
  PIECE_TRAITS[type].canBeOff && !settled;

/** The server's PDF engine is missing: planning would work and making could not. */
export const pdfToolDown = (
  type: PieceType,
  meta: Pick<CreativeTypesReply, "engines"> | null | undefined,
): boolean => !!meta && meta.engines?.[type] === false;

/* ---------------------------- optional details ---------------------------- */

export interface PieceDetails {
  finalCopy: string;
  /** "Use only these words. Don't write anything extra." */
  exactOnly: boolean;
  event: { date: string; time: string; venue: string; speaker: string };
  contact: { name: string; phone: string; email: string; website: string; address: string };
  testimonial: { quote: string; author: string; role: string };
  cta: { label: string; url: string };
  priceLine: string;
  /** Null when the backend offers no sizes. */
  paperSize: CreativePaperSize | null;
  /** Brochure only: printed pages, cover included. Null is "Let the agent decide". */
  pageCount: number | null;
}

export const emptyDetails = (): PieceDetails => ({
  finalCopy: "",
  exactOnly: false,
  event: { date: "", time: "", venue: "", speaker: "" },
  contact: { name: "", phone: "", email: "", website: "", address: "" },
  testimonial: { quote: "", author: "", role: "" },
  cta: { label: "", url: "" },
  priceLine: "",
  paperSize: null,
  pageCount: null,
});

export type DetailGroup = keyof typeof DETAIL_GROUPS;

/** The groups that are a set of named fields, as the details screen draws them. */
export type FieldGroup = keyof typeof DETAIL_FIELDS;

/** The group Format lives in: a paper size, and a page count where the piece
 *  has one to choose. */
const FORMAT: DetailGroup = "format";

/** What the two things outside the form say about a group: the brand kit's
 *  website (pre-filled into contact details) and the paper sizes on offer. */
export interface DetailsContext {
  kitWebsite: string;
  paperSizes: readonly CreativePaperSize[];
  defaultPaper: CreativePaperSize | null;
}

export const NO_CONTEXT: DetailsContext = { kitWebsite: "", paperSizes: [], defaultPaper: null };

/** The groups a piece offers, in the order they are drawn: each group that is
 *  for this piece, and Format only when it has something in it — a page count
 *  to choose, or a paper size on offer. */
export function detailGroups(type: PieceType, ctx: DetailsContext = NO_CONTEXT): DetailGroup[] {
  const defs = DETAIL_GROUPS as Record<DetailGroup, DetailGroupDef>;
  return (Object.keys(defs) as DetailGroup[]).filter((group) => {
    if (defs[group].only && defs[group].only !== type) return false;
    return group !== FORMAT || PIECE_TRAITS[type].pageCount || ctx.paperSizes.length > 0;
  });
}

/** The user's own copy, split on blank lines into parts that are each placed
 *  whole. The words inside a part are not touched. */
export function splitCopy(text: string): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** The words for the fields of a group that hold something. */
const filled = (group: FieldGroup, values: Record<string, string>): string[] =>
  DETAIL_FIELDS[group].filter((f) => (values[f.name] ?? "").trim()).map((f) => f.word);

/** A website still equal to the kit's is the kit's, not something the user added. */
const websiteIsKits = (d: PieceDetails, ctx: DetailsContext): boolean =>
  !!ctx.kitWebsite && d.contact[KIT_FIELD].trim() === ctx.kitWebsite;

/** The word the contact summary uses for the field the kit pre-fills. */
const websiteWord = DETAIL_FIELDS.contact.find((f) => f.name === KIT_FIELD)?.word;

/** A group's state beside its name: "Not added", or what is in it. */
export function groupSummary(d: PieceDetails, group: DetailGroup, ctx: DetailsContext = NO_CONTEXT): string {
  const words = COPY.details;
  const or = (list: string[]) => (list.length ? list.join(COPY.listJoin) : words.notAdded);
  switch (group) {
    case "copy": {
      const parts = splitCopy(d.finalCopy).length;
      if (!parts) return words.notAdded;
      return `${words.copyParts(parts)}${d.exactOnly ? words.copyExactOnly : ""}`;
    }
    case "event": return or(filled("event", d.event));
    case "contact": {
      const list = filled("contact", d.contact);
      if (!websiteIsKits(d, ctx)) return or(list);
      return or(list.map((w) => (w === websiteWord ? words.kitWebsite : w)));
    }
    case "testimonial": return or(filled("testimonial", d.testimonial));
    case "cta": return or(filled("cta", d.cta));
    case "price": return d.priceLine.trim() ? words.added : words.notAdded;
    case "format": {
      const paper = d.paperSize ? PAPER_SHORT[d.paperSize] : "";
      const pages = d.pageCount ? words.pages(d.pageCount) : "";
      return [paper, pages].filter(Boolean).join(COPY.listJoin) || words.pagesByAgent;
    }
  }
}

/** Whether the user put something in a group — the count on the closed
 *  toggle. Defaults and the kit's own website are not something they added. */
export function groupAdded(d: PieceDetails, group: DetailGroup, ctx: DetailsContext = NO_CONTEXT): boolean {
  switch (group) {
    case "copy": return splitCopy(d.finalCopy).length > 0;
    case "event": return filled("event", d.event).length > 0;
    case "contact": {
      const list = filled("contact", d.contact);
      return websiteIsKits(d, ctx) ? list.length > 1 : list.length > 0;
    }
    case "testimonial": return filled("testimonial", d.testimonial).length > 0;
    case "cta": return filled("cta", d.cta).length > 0;
    case "price": return !!d.priceLine.trim();
    case "format": return d.pageCount !== null || (d.paperSize !== null && d.paperSize !== ctx.defaultPaper);
  }
}

export const detailsAdded = (d: PieceDetails, type: PieceType, ctx: DetailsContext = NO_CONTEXT): number =>
  detailGroups(type, ctx).filter((g) => groupAdded(d, g, ctx)).length;

export const detailsToggleLabel = (added: number): string =>
  added > 0 ? COPY.setup.detailsToggleAdded(added) : COPY.setup.detailsToggle;

/** The fields that hold something, trimmed at the ends and otherwise as typed. */
function trimmed<T extends Record<string, string>>(fields: T): Partial<T> {
  const out: Partial<Record<string, string>> = {};
  for (const [k, v] of Object.entries(fields)) if (v.trim()) out[k] = v.trim();
  return out as Partial<T>;
}

/** The facts to send: exactly what was typed, for the groups this piece has.
 *  A blank field is left out — except a website the user cleared while the
 *  kit has one, which is sent empty so "leave it off" is not read as "not
 *  supplied, use the kit's". */
export function factsOf(d: PieceDetails, type: PieceType, ctx: DetailsContext = NO_CONTEXT): CreativeFacts {
  const facts: CreativeFacts = {};
  const groups = detailGroups(type, ctx);

  const copy = splitCopy(d.finalCopy);
  if (copy.length) {
    facts.final_copy = copy;
    facts.copy_mode = d.exactOnly ? COPY_MODE.exactOnly : COPY_MODE.assist;
  }
  if (groups.includes("event")) {
    const event = trimmed(d.event);
    if (Object.keys(event).length) facts.event = event;
  }
  const contact = trimmed(d.contact);
  if (ctx.kitWebsite && !d.contact.website.trim()) contact.website = "";
  if (Object.keys(contact).length) facts.contact = contact;
  if (groups.includes("testimonial")) {
    const testimonial = trimmed(d.testimonial);
    if (Object.keys(testimonial).length) facts.testimonial = testimonial;
  }
  const cta = trimmed(d.cta);
  if (Object.keys(cta).length) facts.cta = cta;
  if (d.priceLine.trim()) facts.price_line = d.priceLine.trim();
  return facts;
}

/** Keep the contact website in step with the brand's kit. It follows the kit
 *  while it still holds the previous kit's value (or nothing was ever there);
 *  anything the user typed, or cleared on purpose, is left alone. */
export function withKitWebsite(d: PieceDetails, previousKit: string, nextKit: string): PieceDetails {
  if (previousKit === nextKit) return d;
  if (d.contact.website.trim() !== previousKit) return d;
  return { ...d, contact: { ...d.contact, website: nextKit } };
}

/** The one question. Supplying final copy answers it too. */
export function setupProblem(type: PieceType, brief: string, d: PieceDetails): string | null {
  if (brief.trim() || splitCopy(d.finalCopy).length) return null;
  return COPY.setup.briefMissing(pieceWords(type).piece);
}

/* ---- facts written from a single value: an extra, or an answer ---- */

/** `contact.phone`, `event.date`, `cta.url`, … or the price line: a fact that
 *  is one line of text at a known place. */
const factPlace = (key: string): { group: keyof typeof FACT_GROUPS; field: string } | "price" | null => {
  if (key === NEED_KEY.priceLine) return "price";
  const [group, field, ...rest] = key.split(".");
  if (rest.length || !field || !(group in FACT_GROUPS)) return null;
  const g = group as keyof typeof FACT_GROUPS;
  return (FACT_GROUPS[g] as readonly string[]).includes(field) ? { group: g, field } : null;
};

export interface NeedField {
  name: string;
  label: string;
  multiline?: boolean;
}

/** The one-value field every single-fact extra is filled with. */
const VALUE = "value";

/** The inputs an extra is filled with, or null when it cannot be filled here:
 *  a key this screen has no place for is shown as a line, not given a field
 *  that would go nowhere. */
export function needFields(need: Pick<CreativeNeed, "key" | "label">): NeedField[] | null {
  if (need.key === NEED_KEY.testimonial) {
    return DETAIL_FIELDS.testimonial.map((f) => ({
      name: f.name, label: f.label, ...(f.multiline ? { multiline: true } : {}),
    }));
  }
  if (need.key === NEED_KEY.finalCopy) return [{ name: VALUE, label: COPY.details.finalCopy, multiline: true }];
  if (factPlace(need.key)) return [{ name: VALUE, label: need.label }];
  return null;
}

/** Whether "Add" has something to add: the first of its fields. */
export function needReady(key: string, values: Record<string, string>): boolean {
  const first = needFields({ key, label: "" })?.[0];
  return !!first && !!(values[first.name] ?? "").trim();
}

/** The details with one extra filled in — the same record the setup screen
 *  edits, so the full facts go with every save and "Edit the brief" shows what
 *  was added. Null for an extra that is not fillable. */
export function applyNeed(d: PieceDetails, key: string, values: Record<string, string>): PieceDetails | null {
  const value = (values[VALUE] ?? "").trim();
  if (key === NEED_KEY.testimonial) {
    return {
      ...d,
      testimonial: {
        quote: (values.quote ?? "").trim(),
        author: (values.author ?? "").trim(),
        role: (values.role ?? "").trim(),
      },
    };
  }
  if (key === NEED_KEY.finalCopy) {
    return { ...d, finalCopy: d.finalCopy.trim() ? `${d.finalCopy.trim()}\n\n${value}` : value };
  }
  const place = factPlace(key);
  if (!place) return null;
  if (place === "price") return { ...d, priceLine: value };
  const group = { ...d[place.group], [place.field]: value };
  return { ...d, [place.group]: group };
}

/* --------------------------------- screens -------------------------------- */

/** What the person last asked for. The server can outrank it: a generation in
 *  progress is on screen whatever was pressed.
 *
 *  - `setup`        no run yet, or "Edit the brief"
 *  - `planning`     a plan or answers request is in flight
 *  - `plan_failed`  that request was refused
 *  - `questions`    "Answer these": back to the questions from a plan
 *  - `plan`         show what planning gave — the plan, or its questions
 *  - `making`       Make was pressed and that press has not been answered yet
 *  - `follow`       a generation exists for this run; the server picks the screen
 */
export type FlowPhase = "setup" | "planning" | "plan_failed" | "questions" | "plan" | "making" | "follow";

export type FlowScreen =
  | "setup" | "planning" | "plan_failed" | "questions" | "plan" | "making" | "make_failed" | "result";

type RunLike = Pick<CreativeRun, "plan" | "progress"> & Partial<Pick<CreativeRun, "state">>;

/** The planner asked instead of writing: the run holds questions and no plan. */
export const awaitingAnswers = (run: Partial<Pick<CreativeRun, "state">> | null | undefined): boolean =>
  run?.state === RUN_AWAITING_ANSWERS;

export function screenFor(phase: FlowPhase, run: RunLike | null): FlowScreen {
  // Server truth first. While it reports a generation in progress, the plan —
  // and with it the button that pays for another — is never drawn.
  if (run?.progress?.state === PROGRESS.generating) return "making";
  // What planning gave when it gave no plan: its questions, else nothing.
  const unplanned: FlowScreen = awaitingAnswers(run) ? "questions" : "setup";
  switch (phase) {
    case "setup": return "setup";
    case "planning": return "planning";
    case "plan_failed": return "plan_failed";
    case "questions": return run ? "questions" : "setup";
    // The press replaces the button before its first network call, and holds
    // the screen there until the server has answered for *this* press: a
    // "failed" or "done" left by an earlier attempt is not its answer.
    case "making": return "making";
    case "plan": return run?.plan ? "plan" : unplanned;
    case "follow": {
      if (!run?.plan) return unplanned;
      if (run.progress?.state === PROGRESS.failed) return "make_failed";
      if (run.progress?.state === PROGRESS.done) return "result";
      return "plan";
    }
  }
}

export function stepIndex(screen: FlowScreen): number | null {
  switch (screen) {
    case "setup": return null;
    case "planning": case "plan_failed": case "questions": case "plan": return 0;
    case "making": case "make_failed": return 1;
    case "result": return 2;
  }
}

/** Status checks run for as long as the making screen is up — past a dropped
 *  request, past a failed check — and stop only on `done` or `failed`. */
export const keepChecking = (screen: FlowScreen): boolean => screen === "making";

/* -------------------------------- planning -------------------------------- */

export interface PlanApi {
  create(body: {
    creative_type: string;
    brand_id: string | null;
    brief: string;
    facts?: CreativeFacts;
    paper_size?: CreativePaperSize;
    page_count?: number | null;
  }): Promise<CreativeRun>;
  intent(id: string, body: {
    brief: string;
    facts: CreativeFacts;
    paper_size?: CreativePaperSize;
    page_count: number | null;
  }): Promise<CreativeRun>;
  plan(id: string, body: { flyer_kind?: string; proceed_with_gaps?: boolean }): Promise<CreativeRun>;
  answer(id: string, body: { answers: Record<string, CreativeAnswer>; proceed_with_gaps?: boolean }): Promise<CreativeRun>;
}

export interface PlanInput {
  type: PieceType;
  brandId: string | null;
  brief: string;
  facts: CreativeFacts;
  paperSize: CreativePaperSize | null;
  pageCount: number | null;
  /** The run already open, to plan again rather than file a second one. */
  run: Pick<CreativeRun, "id" | "brand_id" | "creative_type"> | null;
  /** Flyer only: the kind the user chose on the plan. */
  flyerKind?: string;
}

/** What a plan or an answers request came to.
 *
 *  - `plan`         a plan to read
 *  - `questions`    the planner asked instead; no plan and no copy exist
 *  - `not_enough`   even a small piece is not possible; the question(s) that
 *                   would unblock it
 *  - `in_progress`  refused because this run is being made right now
 *  - `failed`       anything else. `settled` is false when the request was cut
 *                   rather than answered — a dropped connection, our own
 *                   deadline — so the server may still be writing that plan.
 */
export type PlanOutcome =
  | { kind: "plan"; run: CreativeRun }
  | { kind: "questions"; run: CreativeRun }
  | { kind: "not_enough"; run: CreativeRun | null; reason: string; questions: CreativeQuestion[] }
  | { kind: "in_progress"; run: CreativeRun | null; reason: string }
  | { kind: "failed"; run: CreativeRun | null; reason: string; settled: boolean };

/** The run a later plan may re-brief, or null when a new one has to be filed.
 *  Never a run whose plan call might still be running on the server: two
 *  plans racing on one run would leave the server holding words that are not
 *  the ones on screen. */
export const reusableRun = (outcome: PlanOutcome): CreativeRun | null =>
  outcome.kind === "failed" && !outcome.settled ? null : outcome.run;

/** A run can be planned again when it is this piece for this brand. A change
 *  of brand needs a new run: the kit is bound when the run is created. */
export const canReplan = (input: Pick<PlanInput, "type" | "brandId" | "run">): boolean =>
  !!input.run
  && input.run.creative_type === input.type
  && (!input.brandId || input.run.brand_id === input.brandId);

/** What a 2xx reply is: questions, a plan, or — with neither — a failure. A
 *  reply without a plan is never drawn as an empty one. */
function planReply(run: CreativeRun): PlanOutcome {
  if (awaitingAnswers(run)) return { kind: "questions", run };
  if (run.plan) return { kind: "plan", run };
  return { kind: "failed", run, reason: COPY.planFailed.fallback, settled: true };
}

/** What a rejection is. The planner's "not enough" and "being made right now"
 *  are answers, not failures; so is any refusal the server worded. */
function planRefusal(e: unknown, run: CreativeRun | null): PlanOutcome {
  const reason = refusalSentence(e, COPY.planFailed.fallback);
  if (refusedAs(e, REFUSAL.notEnough)) {
    // The refusal is not the run, but it says what the run now holds: no
    // plan, and the question(s) that would unblock it. The run on screen is
    // brought in step, the way the backend left its own.
    const body = apiBody(e);
    const questions = questionRows(body.questions);
    const waiting: CreativeRun | null = run && {
      ...run,
      plan: null,
      plan_approved: false,
      state: RUN_AWAITING_ANSWERS,
      questions: {
        status: QUESTIONS_NOT_ENOUGH,
        questions,
        reason,
        ...(typeof body.round === "number" ? { round: body.round } : {}),
      },
    };
    return { kind: "not_enough", run: waiting, reason, questions };
  }
  if (refusedAs(e, REFUSAL.inProgress)) return { kind: "in_progress", run, reason };
  return { kind: "failed", run, reason, settled: e instanceof ApiError };
}

/** Write the plan: file the run (or re-brief the open one), then plan it.
 *  Words only — nothing here can generate an image, by construction: the API
 *  this is handed has no generate call. `onRun` hears of the run the moment it
 *  is filed — that is when "Starting…" becomes the planning screen. */
export async function planPiece(
  api: PlanApi,
  input: PlanInput,
  onRun?: (run: CreativeRun) => void,
): Promise<PlanOutcome> {
  let run: CreativeRun | null = null;
  // Only a piece that has a page count to choose sends one.
  const pageCount = PIECE_TRAITS[input.type].pageCount ? input.pageCount : null;
  try {
    if (canReplan(input) && input.run) {
      // Everything is sent, blank or not: a detail removed on "Edit the brief"
      // must leave the run too. Null is "the agent decides".
      run = await api.intent(input.run.id, {
        brief: input.brief,
        facts: input.facts,
        ...(input.paperSize ? { paper_size: input.paperSize } : {}),
        page_count: pageCount,
      });
    } else {
      run = await api.create({
        creative_type: input.type,
        brand_id: input.brandId,
        brief: input.brief,
        ...(Object.keys(input.facts).length ? { facts: input.facts } : {}),
        ...(input.paperSize ? { paper_size: input.paperSize } : {}),
        ...(pageCount ? { page_count: pageCount } : {}),
      });
    }
    onRun?.(run);
    return planReply(await api.plan(run.id, input.flyerKind ? { flyer_kind: input.flyerKind } : {}));
  } catch (e) {
    return planRefusal(e, run);
  }
}

/** Send the answers and plan again. `proceedWithGaps` is "Make it with what I
 *  gave": the planner does not ask again — it plans, leaving out what is still
 *  missing, or says there is not enough for even a small piece. */
export async function answerPiece(
  api: Pick<PlanApi, "answer">,
  input: { run: CreativeRun; answers: Record<string, CreativeAnswer>; proceedWithGaps: boolean },
): Promise<PlanOutcome> {
  try {
    return planReply(await api.answer(input.run.id, {
      answers: input.answers,
      ...(input.proceedWithGaps ? { proceed_with_gaps: true } : {}),
    }));
  } catch (e) {
    return planRefusal(e, input.run);
  }
}

/** "From your brief: …" — the first characters of it. */
export function briefEcho(brief: string): string {
  const chars = Array.from(brief.trim().replace(/\s+/g, " "));
  return chars.length > BRIEF_ECHO_CHARS
    ? `${chars.slice(0, BRIEF_ECHO_CHARS).join("")}${COPY.ellipsis}`
    : chars.join("");
}

/* -------------------------------- questions ------------------------------- */

/** What was typed for each question, by its key. A choice holds its value; a
 *  list holds its lines as typed. */
export type Answers = Record<string, string>;

/** Question rows as the screen draws them: each with a key and a question.
 *  Anything else in the list is dropped rather than drawn as a blank field. */
export function questionRows(raw: unknown): CreativeQuestion[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((q): q is CreativeQuestion =>
    isRecord(q) && typeof q.key === "string" && !!q.key && typeof q.question === "string" && !!q.question.trim());
}

/** The questions the run is waiting on, in the order sent. */
export const openQuestions = (run: Pick<CreativeRun, "questions"> | null | undefined): CreativeQuestion[] =>
  questionRows(run?.questions?.questions);

/** Whether this is a second ask: the planner has already had one set of
 *  answers. Rounds count from 1. */
export const askedAgain = (run: Pick<CreativeRun, "questions" | "question_round"> | null | undefined): boolean =>
  (run?.questions?.round ?? run?.question_round ?? 0) > 1;

/** The field a question is answered in. With no kind sent it is a text box
 *  that grows; a choice with no options to choose from is one too. */
export type FieldKind = "line" | "list" | "choice" | "text";

export function fieldKind(q: Pick<CreativeQuestion, "kind" | "choices">): FieldKind {
  if (q.kind === QUESTION_KIND.line) return "line";
  if (q.kind === QUESTION_KIND.list) return "list";
  if (q.kind === QUESTION_KIND.choice && Array.isArray(q.choices) && q.choices.length > 0) return "choice";
  return "text";
}

export const isAnswered = (answers: Answers, q: Pick<CreativeQuestion, "key">): boolean =>
  !!(answers[q.key] ?? "").trim();

/** Every question seen so far, by key, the newest wording kept. The planner
 *  sends only what is still open, so the earlier ones are remembered here: it
 *  is what lets earlier answers stay editable, and "Answer these" reopen. */
export function rememberQuestions(
  asked: readonly CreativeQuestion[],
  incoming: readonly CreativeQuestion[],
): CreativeQuestion[] {
  const fresh = new Set(incoming.map((q) => q.key));
  return [...asked.filter((q) => !fresh.has(q.key)), ...incoming];
}

/** Earlier questions that are not open now and still hold an answer — the
 *  collapsed "What you already answered" row. */
export function earlierAnswered(
  asked: readonly CreativeQuestion[],
  open: readonly CreativeQuestion[],
  answers: Answers,
): CreativeQuestion[] {
  const openKeys = new Set(open.map((q) => q.key));
  return asked.filter((q) => !openKeys.has(q.key) && isAnswered(answers, q));
}

/** What goes to the backend: every answer that holds something, as typed — a
 *  list as its lines, anything else as one text. A blank is not sent: a blank
 *  is not an answer, and nothing is filled in for it. */
export function answersBody(asked: readonly CreativeQuestion[], answers: Answers): Record<string, CreativeAnswer> {
  const body: Record<string, CreativeAnswer> = {};
  for (const q of asked) {
    if (!isAnswered(answers, q)) continue;
    const typed = answers[q.key];
    body[q.key] = fieldKind(q) === "list"
      ? typed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      : typed.trim();
  }
  return body;
}

/** The questions to show when someone comes back from a plan to fill what it
 *  left out: the question as it was asked, or — for something the planner
 *  left out without asking — its label, with no "why" made up for it. */
export function reopenedQuestions(
  asked: readonly CreativeQuestion[],
  leftOut: readonly CreativeLeftOut[],
): CreativeQuestion[] {
  return leftOut.map((row) => asked.find((q) => q.key === row.key) ?? { key: row.key, question: row.label });
}

/** `first` ask, asked `again` after answers, or `reopened` from a plan. */
export type QuestionsMode = "first" | "again" | "reopened";

export const questionsMode = (
  run: Pick<CreativeRun, "state" | "questions" | "question_round"> | null,
): QuestionsMode => (!awaitingAnswers(run) ? "reopened" : askedAgain(run) ? "again" : "first");

export const questionsHeading = (type: PieceType, mode: QuestionsMode, open: number): string =>
  mode === "first" ? COPY.questions.heading(pieceWords(type).piece) : COPY.questions.headingAgain(open);

export function questionsStory(type: PieceType, mode: QuestionsMode): string {
  const { piece } = pieceWords(type);
  if (mode === "first") return COPY.questions.story(piece);
  return mode === "again" ? COPY.questions.storyAgain : COPY.questions.storyReopened(piece);
}

/** "{k} left blank…" — only when some are answered and some are not. On a
 *  first ask the planner may ask once more; after that it will not, so the
 *  line does not promise it. */
export function blankLine(open: readonly CreativeQuestion[], answers: Answers, mode: QuestionsMode): string | null {
  const blank = open.filter((q) => !isAnswered(answers, q)).length;
  if (blank === 0 || blank === open.length) return null;
  return `${COPY.questions.blank(blank)}${mode === "first" ? COPY.questions.blankAskAgain : ""}`;
}

/** The planner said there is not enough for even a small piece: the round on
 *  the run is that answer, not an ordinary ask. */
export const notEnoughMaterial = (run: Pick<CreativeRun, "questions"> | null | undefined): boolean =>
  run?.questions?.status === QUESTIONS_NOT_ENOUGH;

export const notEnoughLine = (type: PieceType): string => COPY.questions.notEnough(pieceWords(type).piece);

/** The details with the answers that are a single fact folded in — a date, a
 *  link, a phone number. The backend places those by code as facts, and every
 *  later save sends the full facts, so an answer kept only in the answers
 *  would be wiped by the next save. Answers that are material (points, a
 *  message) stay answers. */
export function detailsWithAnswers(d: PieceDetails, asked: readonly CreativeQuestion[], answers: Answers): PieceDetails {
  let next = d;
  for (const q of asked) {
    if (!isAnswered(answers, q) || !factPlace(q.key)) continue;
    next = applyNeed(next, q.key, { [VALUE]: answers[q.key] }) ?? next;
  }
  return next;
}

/* ------------------------------- plan review ------------------------------ */

/** The pages of a plan as the review draws them: every printed page, cover
 *  first, in the reply's order, each with its text slots (`plan.slot_pages`).
 *  Null when the plan does not carry them — then the words cannot be read
 *  before the paid step, so the review says so and making is not offered. */
export function reviewPages(plan: CreativePlan | null | undefined): CreativePlanPage[] | null {
  const raw: readonly unknown[] | null = Array.isArray(plan?.slot_pages) ? plan.slot_pages : null;
  if (!raw || raw.length === 0) return null;
  const pages: CreativePlanPage[] = [];
  for (const row of raw) {
    if (!isRecord(row)) return null;
    const page = row as Partial<CreativePlanPage>;
    if (typeof page.index !== "number" || !Array.isArray(page.slots)) return null;
    const slots: CreativePlanSlot[] = [];
    for (const s of page.slots as readonly unknown[]) {
      if (!isRecord(s)) return null;
      const slot = s as Partial<CreativePlanSlot>;
      if (typeof slot.key !== "string" || !slot.key) return null;
      slots.push({
        ...slot,
        key: slot.key,
        label: typeof slot.label === "string" && slot.label.trim() ? slot.label : slot.key,
        value: typeof slot.value === "string" ? slot.value : "",
      });
    }
    pages.push({ ...page, index: page.index, title: typeof page.title === "string" ? page.title : "", slots });
  }
  return pages;
}

/** The number a plan page is called on the review: its place in the list.
 *  `index` is only how the backend names it in a call. */
export function pageNumber(pages: readonly Pick<CreativePlanPage, "index">[], index: number): number | null {
  const at = pages.findIndex((p) => p.index === index);
  return at < 0 ? null : at + 1;
}

export const pageHeading = (pageNo: number, title: string): string => COPY.plan.pageHeading(pageNo, title.trim());

/** Slot values being edited, keyed by page and slot. */
export type SlotEdits = Record<string, string>;

export const slotId = (pageIndex: number, slotKey: string): string => `${pageIndex}:${slotKey}`;

export function seedEdits(pages: readonly CreativePlanPage[]): SlotEdits {
  const edits: SlotEdits = {};
  for (const page of pages) for (const slot of page.slots) edits[slotId(page.index, slot.key)] = slot.value;
  return edits;
}

export const slotValue = (edits: SlotEdits, pageIndex: number, slot: CreativePlanSlot): string =>
  edits[slotId(pageIndex, slot.key)] ?? slot.value;

/** What a save sends: only the slots that differ from the plan, so the ones
 *  left alone stay exactly as the server holds them. */
export function changedPages(pages: readonly CreativePlanPage[], edits: SlotEdits): CreativePageEdit[] {
  const out: CreativePageEdit[] = [];
  for (const page of pages) {
    const slots = page.slots
      .filter((slot) => slotValue(edits, page.index, slot) !== slot.value)
      .map((slot) => ({ key: slot.key, value: slotValue(edits, page.index, slot) }));
    if (slots.length) out.push({ index: page.index, slots });
  }
  return out;
}

/** Whose words a slot holds: supplied and printed as given, the agent's
 *  wording of supplied material, or the brand kit's. A slot the user edits
 *  becomes theirs; an empty slot is nobody's; an origin this screen does not
 *  know is not guessed. */
export function slotTag(slot: CreativePlanSlot, value: string, touched = false): string | null {
  if (!value.trim()) return null;
  if (touched || value !== slot.value || slot.origin === ORIGIN.user) return COPY.plan.tag.user;
  if (slot.origin === ORIGIN.agent) return COPY.plan.tag.agent;
  if (slot.origin === ORIGIN.brand) return COPY.plan.tag.brand;
  return null;
}

/** Characters past the suggested length. Zero when there is none. */
export function overBy(slot: Pick<CreativePlanSlot, "max_chars">, value: string): number {
  const max = slot.max_chars;
  if (typeof max !== "number" || max <= 0) return 0;
  return Math.max(0, Array.from(value).length - max);
}

export const overLine = (over: number): string => COPY.plan.over(over);

export const planHeading = (pages: number): string =>
  pages === 1 ? COPY.plan.headingOne : COPY.plan.heading(pages);

export function sourceLine(source: string | undefined): string | null {
  if (source === SOURCE.llm) return COPY.plan.source.llm;
  if (source === SOURCE.manual) return COPY.plan.source.manual;
  return null;
}

export function pictureLine(image: CreativePlanPage["image"]): string | null {
  if (image?.kind === IMAGE_KIND.photo) {
    const scene = (image.scene ?? "").trim();
    return scene ? COPY.plan.photo(scene) : COPY.plan.photoNoScene;
  }
  if (image?.kind === IMAGE_KIND.brandBackground) return COPY.plan.brandBackground;
  return null;
}

/** The backend's image count as words, or the words for "not told". */
const imagesWords = (count: unknown): string =>
  typeof count === "number" && count > 0 ? imagesPhrase(count) : COPY.plan.imagesUnknown;

/** The count is `plan.image_count` and nothing else: images are not one per
 *  page, so it is never derived from the pages. Unknown, the sentence still
 *  says this is the paid step — it just does not put a number on it. */
export function costLine(type: PieceType, imageCount: number | null | undefined): string {
  const { piece } = pieceWords(type);
  if (imageCount === 0) return COPY.plan.costNone(piece);
  return COPY.plan.cost(imagesWords(imageCount), piece);
}

/** The plan's kind, for a piece that has kinds: the plan's `variant`. */
export const planKindOf = (
  type: PieceType,
  plan: Pick<CreativePlan, "variant"> | null | undefined,
): string | undefined => (PIECE_TRAITS[type].kinds ? plan?.variant || undefined : undefined);

export const flyerKindLine = (kind: string | undefined): string | null =>
  FLYER_KINDS.find((k) => k.key === kind)?.line ?? null;

/** The lines of a list that hold something, each once. */
const lines = (list: unknown): string[] =>
  [...new Set((Array.isArray(list) ? list : []).filter((part): part is string => typeof part === "string" && !!part.trim()))];

/** Parts of the user's OWN copy that are on no page yet (`unplaced_copy`).
 *  These are theirs, so the review lists them and says where to paste them. */
export const copyNotPlaced = (plan: Pick<CreativePlan, "unplaced_copy"> | null | undefined): string[] =>
  lines(plan?.unplaced_copy);

/** Lines the AGENT drafted that nothing the user gave backs up, so the planner
 *  dropped them (`dropped_copy`). They are not the user's words and are never
 *  listed as such: offering one for pasting would invite printing a claim
 *  nobody supplied. They are shown apart, quietly, as what was left out. */
export const agentDropped = (plan: Pick<CreativePlan, "dropped_copy"> | null | undefined): string[] =>
  lines(plan?.dropped_copy);

export const unplacedLine = (n: number): string => COPY.plan.unplaced(n);

/** The optional extras still open: everything the plan lists that has not been
 *  supplied. Essentials are not here — those are asked as questions. */
export const openNeeds = (plan: CreativePlan | null | undefined): CreativeNeed[] =>
  (Array.isArray(plan?.needs) ? plan.needs : []).filter(
    (n): n is CreativeNeed => isRecord(n) && typeof n.key === "string" && typeof n.label === "string" && n.status !== NEED_FILLED,
  );

/** What the plan left out because it was not supplied. */
export const leftOutRows = (plan: Pick<CreativePlan, "left_out"> | null | undefined): CreativeLeftOut[] =>
  (Array.isArray(plan?.left_out) ? plan.left_out : []).filter(
    (row): row is CreativeLeftOut => isRecord(row) && typeof row.key === "string" && typeof row.label === "string",
  );

const labels = (rows: readonly { label: string }[]): string =>
  [...new Set(rows.map((r) => r.label))].join(COPY.listJoin);

/** "I didn't have these, so the brochure is smaller…" — the Left out block. */
export const planLeftOutLine = (type: PieceType, rows: readonly CreativeLeftOut[]): string | null =>
  rows.length ? COPY.plan.leftOut(pieceWords(type).piece, labels(rows)) : null;

/** Beside the Make button: everything that will not be on the piece because it
 *  was not supplied — what was left out, and any extra still unfilled. */
export const notSuppliedLine = (
  leftOut: readonly CreativeLeftOut[],
  extras: readonly CreativeNeed[],
): string | null => (leftOut.length + extras.length ? COPY.plan.notSupplied(labels([...leftOut, ...extras])) : null);

/** A chosen page count is honoured when the material can fill it. When it
 *  cannot, the plan is smaller and says so; no page is padded. */
export const fewerPagesLine = (asked: number | null, planned: number): string | null =>
  asked !== null && planned < asked ? COPY.plan.fewerPages(asked, planned) : null;

/** An extra is added when the reply's plan no longer lists it as open. */
export const needGone = (plan: CreativePlan | null | undefined, key: string): boolean =>
  !openNeeds(plan).some((n) => n.key === key);

export const addedLine = (pageNo: number | null): string => (pageNo ? COPY.plan.addedTo(pageNo) : COPY.plan.added);

/* ---- too long to fit ---- */

export interface FitError {
  /** The plan index of the page. */
  page_index: number;
  slot_key: string;
  chars_over?: number;
}

/** The slots a save, a page update or a generate call refused because their
 *  text cannot fit even at the smallest size. Null for every other rejection,
 *  and for a refusal that names no slot — that one is shown as the failure it
 *  is. */
export function cannotFit(e: unknown): FitError[] | null {
  if (!refusedAs(e, REFUSAL.cannotFit)) return null;
  const fits = refusalRows(e).filter((row): row is FitError =>
    isRecord(row) && typeof row.page_index === "number" && typeof row.slot_key === "string");
  return fits.length ? fits : null;
}

/** `errors` on a refusal: at the top of its body, or one level down. */
function refusalRows(e: unknown): unknown[] {
  const body = apiBody(e);
  const raw: unknown = Array.isArray(body.errors) ? body.errors : isRecord(body.detail) ? body.detail.errors : null;
  return Array.isArray(raw) ? raw : [];
}

export type FitPlace = "make" | "need" | "page";

/** `pageNo` is null when the refusal names a page this screen cannot number. */
export function fitSlotLine(type: PieceType, pageNo: number | null, place: FitPlace): string {
  const lead = pageNo ? COPY.plan.fitLeadOn(pageNo) : COPY.plan.fitLead;
  const then = place === "need" ? COPY.plan.fitToAdd
    : place === "page" ? COPY.plan.fitToUpdate
      : COPY.plan.fitToMake(pieceWords(type).piece);
  return `${lead} ${then}`;
}

/** Each page once, in reading order. */
const pagesOnce = (pageNos: readonly number[]): number[] => [...new Set(pageNos)].sort((a, b) => a - b);

/** Beside the Make button, in place of the "couldn't be saved" banner. */
export function fitSummary(pageNos: readonly number[]): string {
  const pages = pagesOnce(pageNos);
  if (pages.length === 0) return COPY.plan.fitUnplaced;
  return pages.length === 1 ? COPY.plan.fitOnePage(pages[0]) : COPY.plan.fitPages(numberList(pages));
}

/* ---- a slot the server would not take ---- */

/** A slot a save, a page update or a generate call refused. The typed text
 *  stays in its field; the mark sits under it until that text changes. */
export interface SlotMark {
  /** The plan index of the page. */
  page_index: number;
  slot_key: string;
  /** `fit`: too long to fit, even at the smallest size. `fact`: a value the
   *  supplied fact this slot shows cannot hold. */
  why: "fit" | "fact";
  /** The server's own reason, as a sentence. Only a refused fact has one. */
  said?: string;
}

export const fitMarks = (fits: readonly FitError[]): SlotMark[] =>
  fits.map((fit) => ({ page_index: fit.page_index, slot_key: fit.slot_key, why: "fit" }));

/** The server writes a refused fact's reason as "<slot key>: <reason>". The
 *  field's own label already says which one, so the key is not repeated. */
function factSentence(slotKey: string, message: unknown): string {
  const raw = typeof message === "string" ? message.trimStart() : "";
  const lead = `${slotKey}${FACT_MESSAGE_JOIN}`;
  const why = (raw.startsWith(lead) ? raw.slice(lead.length) : raw).trim();
  if (!why) return COPY.plan.factLead;
  const sentence = why[0].toUpperCase() + why.slice(1);
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

/** The slots a save or a page update refused because what was typed into a
 *  slot that shows a supplied fact (a contact detail, a testimonial, the call
 *  to action, an event detail, the price line) is not a value that fact can
 *  hold. Nothing was saved. Null for every other rejection, and for a refusal
 *  that names no slot — that one is shown as the failure it is. */
export function invalidFacts(e: unknown): SlotMark[] | null {
  if (!refusedAs(e, REFUSAL.invalidFact)) return null;
  const marks: SlotMark[] = [];
  for (const row of refusalRows(e)) {
    if (!isRecord(row) || typeof row.page_index !== "number" || typeof row.slot_key !== "string") continue;
    marks.push({
      page_index: row.page_index, slot_key: row.slot_key, why: "fact", said: factSentence(row.slot_key, row.message),
    });
  }
  return marks.length ? marks : null;
}

/** The slots a rejected save or page update names, whichever way it refused
 *  them. Null for every other rejection. */
export function refusedSlots(e: unknown): SlotMark[] | null {
  const fits = cannotFit(e);
  return fits ? fitMarks(fits) : invalidFacts(e);
}

/** Where a mark is drawn: on the plan review, or on the one page open for
 *  editing on the result. */
export type MarkPlace = Exclude<FitPlace, "need">;

/** The sentence under a refused slot. `pageNo` is null when the refusal names
 *  a page this screen cannot number. */
export function markLine(type: PieceType, pageNo: number | null, place: MarkPlace, mark: SlotMark): string {
  if (mark.why === "fit") return fitSlotLine(type, pageNo, place);
  const then = place === "page" ? COPY.plan.factToUpdate : COPY.plan.factToMake(pieceWords(type).piece);
  return `${mark.said ?? COPY.plan.factLead} ${then}`;
}

/** Slot key to the sentence under it, for the marks of one page. */
export const markLines = (
  marks: readonly SlotMark[], type: PieceType, pageNo: number | null, place: MarkPlace,
): Map<string, string> => new Map(marks.map((mark) => [mark.slot_key, markLine(type, pageNo, place, mark)]));

/** One refusal is one kind, so any of its marks says which. */
const factRefused = (marks: readonly SlotMark[]): boolean => marks.some((mark) => mark.why === "fact");

/** Which pages hold the text to fix. */
function factWhere(pageNos: readonly number[]): string {
  const pages = pagesOnce(pageNos);
  if (pages.length === 0) return COPY.plan.factUnplaced;
  return pages.length === 1 ? COPY.plan.factOnePage(pages[0]) : COPY.plan.factPages(numberList(pages));
}

/** Beside the Make button, in place of the "couldn't be saved" banner. */
export const marksSummary = (marks: readonly SlotMark[], pageNos: readonly number[]): string =>
  factRefused(marks) ? `${COPY.plan.nothingMade} ${factWhere(pageNos)}` : fitSummary(pageNos);

/** On an extra's own row, when adding it was refused over a slot. Text that
 *  is too long may be the extra itself, so the row says where it could not
 *  fit. A refused fact never is: an extra travels as a fact and is checked as
 *  one, so the refusal is about text already typed on a page, and the row
 *  points there. `pageNos` are the marked pages, in the marks' order. */
export const addRefusedLine = (type: PieceType, marks: readonly SlotMark[], pageNos: readonly (number | null)[]): string =>
  factRefused(marks)
    ? `${COPY.plan.addFailed} ${factWhere(pageNos.filter((n): n is number => n !== null))}`
    : fitSlotLine(type, pageNos[0] ?? null, "need");

/** The marks a refused Add leaves on the pages: the refused facts, which are
 *  text typed there. Text that is too long stays on the extra's own row. */
export const typedOnPages = (marks: readonly SlotMark[]): SlotMark[] => marks.filter((mark) => mark.why === "fact");

/* --------------------------------- making --------------------------------- */

const pressSuffix = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** One press at a time.
 *
 *  A button's `disabled` lags a render; two clicks inside one frame both reach
 *  the handler. The gate does not lag: the second `begin()` gets null, so only
 *  one press ever reaches the network. The id it hands out travels with the
 *  generate call, which is how the server can refuse a second generation for
 *  a run that is already making one. */
export class PressGate {
  private held: string | null = null;

  /** Take the gate. Null while another press holds it. `force` is only for
   *  "Make it again" — offered once the server calls the run stale — which
   *  supersedes a press whose request never came back. */
  begin(force = false): string | null {
    if (this.held && !force) return null;
    this.held = pressSuffix();
    return this.held;
  }

  /** Release it — a no-op for a press that has been superseded. */
  end(id: string): void {
    if (this.held === id) this.held = null;
  }

  /** Whether `id` is still the press in charge. A superseded press must not
   *  write what it eventually hears back. */
  holds(id: string): boolean {
    return this.held === id;
  }

  get busy(): boolean {
    return this.held !== null;
  }
}

/** Run `work` under the gate. Null when another press already holds it. */
export async function pressOnce<T>(
  gate: PressGate,
  work: (pressId: string) => Promise<T>,
  force = false,
): Promise<T | null> {
  const id = gate.begin(force);
  if (!id) return null;
  try {
    return await work(id);
  } finally {
    gate.end(id);
  }
}

export interface PlanSaveBody {
  pages: CreativePageEdit[];
  facts: CreativeFacts;
  paper_size?: CreativePaperSize;
}

export interface MakeApi {
  save(id: string, body: PlanSaveBody): Promise<CreativeRun>;
  approve(id: string): Promise<CreativeRun>;
  generate(id: string, pressId: string): Promise<CreativeRun>;
  read(id: string): Promise<CreativeRun>;
}

export interface MakeInput {
  run: CreativeRun;
  pressId: string;
  /** What "Make the piece" saves first. Null for "Try again" and "Make it
   *  again": the plan on the server is already the saved one. */
  save: PlanSaveBody | null;
}

/** Why the screen is attached to a generation.
 *  - `answered`     the generate call itself answered
 *  - `dropped`      the call was cut, and the run is still being made
 *  - `in_progress`  the server refused because one is already running
 *  - `finished`     the call was cut or refused, and the run has since ended */
export type AttachReason = "answered" | "dropped" | "in_progress" | "finished";

export type MakeOutcome =
  /** Text that cannot fit, refused by the save or by the generate call's own
   *  check. Nothing was made. */
  | { kind: "cannot_fit"; fits: FitError[] }
  /** A value a supplied fact cannot hold, refused by the save. Nothing was
   *  saved, nothing was made, and no generate call was sent. */
  | { kind: "fact_refused"; marks: SlotMark[] }
  /** The save failed. Nothing was made, and no generate call was sent. */
  | { kind: "not_saved"; reason: string }
  /** No generation exists for this press: show the request's own error. */
  | { kind: "not_started"; reason: string; run: CreativeRun }
  /** A generation exists. `run.progress.state` chooses the screen. */
  | { kind: "attached"; run: CreativeRun; why: AttachReason }
  /** A call was refused and the run could not be read either. Stay on the
   *  making screen and decide at the next check that gets through. */
  | { kind: "unknown"; pending: PendingDecision };

/** A rejected call still waiting for one successful read of the run. */
export interface PendingDecision {
  before: CreativeRun;
  pressId: string;
  reason: string;
  /** The refusal was the server's "already in progress". */
  inProgress: boolean;
}

/** Everything about a generation that changes when a new one runs. Used to
 *  tell this press's result from one an earlier press left behind. */
export function generationMark(run: Pick<CreativeRun, "progress" | "artifacts" | "pages">): string {
  const p = run.progress;
  return JSON.stringify([
    p?.state ?? null, p?.done ?? null, p?.total ?? null, p?.reason ?? null, p?.updated_at ?? null,
    (run.artifacts ?? []).map((a) => [a.name, a.bytes, a.ref]),
    (run.pages ?? []).map((pg) => [pg.index, pg.status ?? null, pg.preview_url ?? null]),
  ]);
}

const isTerminal = (state: string | undefined): boolean => state === PROGRESS.failed || state === PROGRESS.done;

/** The run's generation has ended, one way or the other. */
export const hasEnded = (run: Pick<CreativeRun, "progress">): boolean => isTerminal(run.progress?.state);

/** Whether a run that reads `failed` or `done` ended *for this press*, rather
 *  than carrying what an earlier attempt left behind. The press id the
 *  backend echoes settles it; without one, the before and after marks do. */
function endedForPress(before: CreativeRun, pressId: string, read: CreativeRun): boolean {
  const echoed = read.progress?.press_id;
  if (echoed) return echoed === pressId;
  return generationMark(before) !== generationMark(read);
}

/** After any rejection of the generate request: one read of the run, and its
 *  `progress.state` decides.
 *
 *  - `generating` → attach, and keep checking.
 *  - `failed` / `done` → that screen — when the result is this press's. A
 *    terminal state left by an earlier attempt is not: drawing it would show
 *    an old failure for a new one, or an old PDF as the result of words that
 *    were never set.
 *  - anything else (`idle`, nothing) → no generation exists; the request's own
 *    error is the news.
 */
export function afterGenerateRejected(pending: PendingDecision, after: CreativeRun): MakeOutcome {
  const state = after.progress?.state;
  if (state === PROGRESS.generating) {
    return { kind: "attached", run: after, why: pending.inProgress ? "in_progress" : "dropped" };
  }
  // "Already in progress" named a generation that has since ended: that is
  // the piece, whoever's press started it.
  if (isTerminal(state) && (pending.inProgress || endedForPress(pending.before, pending.pressId, after))) {
    return { kind: "attached", run: after, why: "finished" };
  }
  return { kind: "not_started", reason: pending.reason, run: after };
}

/** A press that has not been answered yet — or was accepted without the run
 *  saying what state it is in — and the run as it stood before it. */
export interface OpenPress {
  before: CreativeRun;
  pressId: string;
  /** The generate call answered. Until it has, a finished run on a status
   *  check is left for the call itself to report. */
  accepted: boolean;
}

/** Whether a status check shows this press's generation, so the server's
 *  state can take the screen over. `generating` always is. A terminal state is
 *  only once the call was accepted and the run is not the one left behind. */
export function checkShowsPress(press: OpenPress, read: CreativeRun): boolean {
  const state = read.progress?.state;
  if (state === PROGRESS.generating) return true;
  return isTerminal(state) && press.accepted && endedForPress(press.before, press.pressId, read);
}

/** The server named a state a generation can be in. An accepted press whose
 *  reply carries none (or `idle`) stays on the making screen until a check does. */
export const hasKnownState = (run: Pick<CreativeRun, "progress">): boolean =>
  run.progress?.state === PROGRESS.generating || isTerminal(run.progress?.state);

/** One press of "Make the piece", "Try again" or "Make it again".
 *
 *  Save, then approve, then generate — and never the next step after a
 *  refusal. A saved plan needs approving again, so every save is followed by
 *  an approval, and a plan that is not approved is approved before it is
 *  made. At most one generate call leaves here per press; a rejection is
 *  followed by exactly one read of the run, never by a second attempt.
 *
 *  Save, plan and page render all wait while a generation runs, and say so
 *  with the same refusal generate does: that is a generation to attach to,
 *  not a failure to offer the button after. */
export async function makePiece(api: MakeApi, input: MakeInput): Promise<MakeOutcome> {
  const id = input.run.id;
  let current = input.run;

  /** One read of the run, and its state decides. */
  const decide = async (e: unknown, fallback: string): Promise<MakeOutcome> => {
    const pending: PendingDecision = {
      before: current,
      pressId: input.pressId,
      reason: refusalSentence(e, fallback),
      inProgress: refusedAs(e, REFUSAL.inProgress),
    };
    let after: CreativeRun;
    try {
      after = await api.read(id);
    } catch {
      return { kind: "unknown", pending };
    }
    return afterGenerateRejected(pending, after);
  };

  if (input.save) {
    try {
      current = await api.save(id, input.save);
    } catch (e) {
      const fits = cannotFit(e);
      if (fits) return { kind: "cannot_fit", fits };
      const marks = invalidFacts(e);
      if (marks) return { kind: "fact_refused", marks };
      if (refusedAs(e, REFUSAL.inProgress)) return decide(e, COPY.plan.saveFallback);
      return { kind: "not_saved", reason: refusalSentence(e, COPY.plan.saveFallback) };
    }
  }
  if (!current.plan_approved) {
    try {
      current = await api.approve(id);
    } catch (e) {
      if (refusedAs(e, REFUSAL.inProgress)) return decide(e, COPY.plan.makeFallback);
      return { kind: "not_started", reason: refusalSentence(e, COPY.plan.makeFallback), run: current };
    }
  }

  try {
    return { kind: "attached", run: await api.generate(id, input.pressId), why: "answered" };
  } catch (e) {
    const outcome = await decide(e, COPY.plan.makeFallback);
    // The generate call checks the fit before anything is spent. With no
    // generation to attach to, its refusal is the marks to show.
    const fits = cannotFit(e);
    return fits && outcome.kind === "not_started" ? { kind: "cannot_fit", fits } : outcome;
  }
}

/* ---- the clock ---- */

export const planningSlow = (elapsedMs: number): boolean => elapsedMs >= PLAN_SLOW_AFTER_MS;

/** The server says this generation has stopped beating. Only then is "Make it
 *  again" offered: a second press during a long but live generation would
 *  bill for the images twice, and only the server can tell the two apart.
 *  Absent — an older backend — is not stale. */
export const isStale = (run: Pick<CreativeRun, "progress"> | null | undefined): boolean =>
  run?.progress?.state === PROGRESS.generating && run.progress.stale === true;

/** What the making screen says about a wait.
 *  - `none`     nothing: pages are landing, or it has not been long
 *  - `slow`     "Still working." — neutral, and all a client clock may say
 *  - `stalled`  the server calls the run stale: "Keep waiting" or "Make it again"
 *
 *  The clock only chooses *when* to speak. After "Keep waiting" it starts
 *  again, so a stale run is offered once more a while later; it is never the
 *  clock that calls a run stale. */
export type MakingNotice = "none" | "slow" | "stalled";

export function makingNotice(run: Pick<CreativeRun, "progress"> | null, quietMs: number): MakingNotice {
  if (quietMs < MAKE_SLOW_AFTER_MS) return "none";
  return isStale(run) ? "stalled" : "slow";
}

/** What "a change" is: a page finishing or starting. The heartbeat is left out
 *  on purpose — a run that keeps beating while no page lands is still one the
 *  person should be told about. */
export function progressMark(run: Pick<CreativeRun, "progress" | "pages"> | null): string {
  if (!run) return "";
  return JSON.stringify([
    run.progress?.state ?? null, run.progress?.done ?? null,
    (run.pages ?? []).map((pg) => [pg.index, pg.status ?? null, !!pg.preview_url]),
  ]);
}

/* ---- links ---- */

/** The address to put behind a link made from supplied text — a website, an
 *  email, a phone number — or null when it must be drawn as plain text.
 *
 *  Only a full address with an allowed scheme is ever a link. Text the user or
 *  a brand kit supplied is never trusted to be one: `javascript:`, `data:` and
 *  the rest are refused, and so is anything with no scheme at all, because
 *  guessing one would turn text into a destination nobody wrote. The address
 *  returned is the parser's own reading, so tabs and newlines hidden inside a
 *  scheme cannot survive into the page. */
export function safeLinkHref(text: unknown): string | null {
  if (typeof text !== "string" || !text.trim()) return null;
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  return (LINK_SCHEMES as readonly string[]).includes(url.protocol) ? url.href : null;
}

export type ConnectionNote = "unreachable" | "dropped" | null;

/** Which of the two connection sentences the making screen shows. Failing
 *  checks outrank a dropped request: "checking again every few seconds" is not
 *  true while the checks themselves are not getting through. */
export function connectionNote(s: { dropped: boolean; failedChecks: number }): ConnectionNote {
  if (s.failedChecks >= UNREACHABLE_AFTER_CHECKS) return "unreachable";
  return s.dropped ? "dropped" : null;
}

export function connectionLine(type: PieceType, note: ConnectionNote): string | null {
  const { piece } = pieceWords(type);
  if (note === "unreachable") return COPY.making.unreachable(piece);
  if (note === "dropped") return COPY.making.dropped(piece);
  return null;
}

/* ---- pages while they are made, and after ---- */

export type TileStatus = (typeof PAGE_STATUS)[keyof typeof PAGE_STATUS] | null;

export interface PageTile {
  /** The page's place in the piece, from 1 — what it is called on screen. */
  pageNo: number;
  /** The plan page whose words it carries. Two rendered pages share one when
   *  copy runs onto another page. Null when the backend did not say. */
  planIndex: number | null;
  title: string;
  /** Null when the backend sent no row for the page: nothing is claimed. */
  status: TileStatus;
  previewUrl: string | null;
  flags: CreativePageFlag[];
}

/** One tile per rendered page, in order, as the run reports them. Before the
 *  run reports any — and in the moment between a press and the server's first
 *  word on it (`fresh`), when the rows on the run are an earlier attempt's —
 *  one tile per plan page, waiting. */
export function pageTiles(
  run: Pick<CreativeRun, "plan" | "pages">,
  opts: { fresh?: boolean } = {},
): PageTile[] {
  const planned = reviewPages(run.plan) ?? [];
  const made = opts.fresh ? [] : (Array.isArray(run.pages) ? run.pages : []);
  if (made.length === 0) {
    return planned.map((page, at) => ({
      pageNo: at + 1,
      planIndex: page.index,
      title: page.title,
      status: opts.fresh ? PAGE_STATUS.waiting : null,
      previewUrl: null,
      flags: [],
    }));
  }
  return made.map((row, at) => {
    const planIndex = typeof row.plan_index === "number" ? row.plan_index : null;
    const previewUrl = row.preview_url || null;
    const status: TileStatus = previewUrl || row.status === PAGE_STATUS.done ? PAGE_STATUS.done
      : row.status === PAGE_STATUS.making ? PAGE_STATUS.making
        : PAGE_STATUS.waiting;
    const flags = row.flags;
    return {
      pageNo: at + 1,
      planIndex,
      title: row.title || planned.find((p) => p.index === planIndex)?.title || "",
      status,
      previewUrl,
      flags: Array.isArray(flags) ? flags.filter((f) => isRecord(f) && typeof f.code === "string") : [],
    };
  });
}

/** What a tile says under its caption while the piece is made: "Waiting",
 *  "Making…", or "Done" for a finished page whose preview has not landed yet.
 *  Nothing once the preview is there, and nothing the backend did not say. */
export const tileStatusLine = (tile: Pick<PageTile, "status" | "previewUrl">): string | null =>
  tile.status === null || tile.previewUrl ? null : COPY.making.status[tile.status];

/** "Page 2 of 5 done." — from the run's own progress. `total` is rendered
 *  pages, which can be more than the plan's when copy runs onto another page,
 *  so it is never taken from the plan. A flyer gets a sentence, not a count;
 *  and until the server has spoken for this press (`fresh`), nothing is
 *  counted from what an earlier attempt left. */
export function progressLine(
  type: PieceType,
  run: Pick<CreativeRun, "plan" | "progress">,
  opts: { fresh?: boolean } = {},
): { line: string | null; percent: number | null } {
  if (PIECE_TRAITS[type].onePage) {
    const k = run.plan?.image_count;
    return { line: k === 0 ? COPY.making.flyerWordsOnly : COPY.making.flyer(imagesWords(k)), percent: null };
  }
  const p = run.progress;
  if (opts.fresh || !p || !(p.total > 0)) return { line: null, percent: null };
  const done = Math.max(0, Math.min(p.done, p.total));
  return { line: COPY.making.pages(done, p.total), percent: Math.round((done / p.total) * PERCENT) };
}

/** The sentence under the failed heading. The page count is the run's own, and
 *  left out when it gave none. */
export function failedLine(run: Pick<CreativeRun, "plan" | "progress">): string {
  const p = run.progress;
  const made = p && p.total > 0 ? COPY.makeFailed.pagesMade(Math.max(0, Math.min(p.done, p.total)), p.total) : "";
  return `${COPY.makeFailed.unchanged}${made}${COPY.makeFailed.again(imagesWords(run.plan?.image_count))}`;
}

/* --------------------------------- result --------------------------------- */

/** Whether a reply is the whole run. Every creative call answers with one;
 *  putting anything else where the run goes would drop the person out of a
 *  result they cannot reopen, so it is checked. */
export const isRunReply = (reply: unknown): reply is CreativeRun =>
  isRecord(reply) && typeof reply.id === "string" && Array.isArray(reply.artifacts) && "plan" in reply;

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export const pdfOf = (run: Pick<CreativeRun, "artifacts">): CreativeArtifact | null =>
  (run.artifacts ?? []).find((a) => a.mime === PDF_MIME || PDF_NAME.test(a.name)) ?? null;

/** "5 pages · US Letter · PDF, 2.4 MB". The page count and the paper size are
 *  the file's own; what the file does not say, the summary does not either. */
export function resultSummary(run: Pick<CreativeRun, "artifacts" | "pages">): string {
  const pdf = pdfOf(run);
  const pages = pdf?.page_count ?? run.pages?.length ?? 0;
  const paper = pdf?.paper_size;
  const parts: string[] = [];
  if (pages > 0) parts.push(COPY.result.pagesCount(pages));
  if (isPaperSize(paper)) parts.push(PAPER_SHORT[paper]);
  parts.push(pdf ? COPY.result.pdfSized(fmtBytes(pdf.bytes)) : COPY.result.pdf);
  return parts.join(COPY.result.summaryJoin);
}

/** A flag is always a sentence. A code this screen does not know shows the
 *  backend's own message, as given. */
export function flagText(flag: CreativePageFlag): string {
  if (flag.code === FLAG.standIn) return COPY.result.flag.standIn;
  if (flag.code === FLAG.shrunk) return COPY.result.flag.shrunk;
  if (flag.code === FLAG.noLogo) return COPY.result.flag.noLogo;
  return (flag.message ?? "").trim();
}

export const hasFlag = (tile: Pick<PageTile, "flags">, code: string): boolean =>
  tile.flags.some((f) => f.code === code);

export function standInSummary(tiles: readonly PageTile[]): string | null {
  const k = tiles.filter((t) => hasFlag(t, FLAG.standIn)).length;
  if (!k) return null;
  return tiles.length === 1 ? COPY.result.standInOnePage : COPY.result.standIn(k, tiles.length);
}

export const standInRetryLine = (type: PieceType): string => COPY.result.standInRetry(pieceWords(type).piece);

/** The backend's own sentence when the file's photos are not all the model's
 *  and no page says so. About the photos only: words the user wrote are not a
 *  stand-in. */
export const fileStandIn = (pdf: CreativeArtifact | null): string | null =>
  pdf && pdf.photos_ai === false ? (pdf.fallback_reason ?? "").trim() || null : null;

/** The page-render call was refused because the photos the last make used are
 *  not held any more. Not a failure to retry: the piece has to be made again. */
export const photosMissing = (e: unknown): boolean => refusedAs(e, REFUSAL.photosMissing);

export interface LeftOutItem {
  key: string;
  label: string;
  /** It has an empty slot on a plan page that exists: "Add" opens that page
   *  there. Otherwise it needs a section of its own. */
  canAdd: boolean;
  pageIndex: number | null;
  slotKey: string | null;
}

/** Everything that is not on the piece because it was not supplied: what the
 *  plan left out at the questions, and every optional extra still open. */
export function leftOutItems(run: Pick<CreativeRun, "plan">): LeftOutItem[] {
  const pages = reviewPages(run.plan) ?? [];
  const extras = openNeeds(run.plan).map((need): LeftOutItem => {
    const page = typeof need.page_index === "number" ? pages.find((p) => p.index === need.page_index) : undefined;
    const slotKey = (need.slot_keys ?? []).find((k) => page?.slots.some((s) => s.key === k)) ?? null;
    const canAdd = !!page && slotKey !== null;
    return { key: need.key, label: need.label, canAdd, pageIndex: canAdd && page ? page.index : null, slotKey: canAdd ? slotKey : null };
  });
  const asked = leftOutRows(run.plan)
    .filter((row) => !extras.some((e) => e.key === row.key))
    .map((row): LeftOutItem => ({ key: row.key, label: row.label, canAdd: false, pageIndex: null, slotKey: null }));
  return [...asked, ...extras];
}

export const leftOutLine = (items: readonly LeftOutItem[]): string | null =>
  items.length ? COPY.result.leftOut(labels(items)) : null;

/** Said once when anything left out has no slot to go in. */
export const ownSectionLine = (type: PieceType, items: readonly LeftOutItem[]): string | null =>
  items.some((i) => !i.canAdd) ? COPY.result.ownSection(pieceWords(type).piece) : null;

/* ------------------------------- leave guard ------------------------------ */

export interface LeaveState {
  screen: FlowScreen;
  /** Answers have been typed on the questions screen. */
  answersTyped: boolean;
  /** The plan on screen carries the person's own changes. */
  planEdited: boolean;
  /** The PDF on screen has been downloaded, and not changed since. */
  downloaded: boolean;
}

/** Whether closing or refreshing the tab would lose something that cannot be
 *  reopened: a plan being written, answers typed, a piece being made, a plan
 *  with edits, or a result not yet downloaded. */
export function warnOnUnload(s: LeaveState): boolean {
  if (s.screen === "planning" || s.screen === "making") return true;
  if (s.screen === "questions") return s.answersTyped;
  if (s.screen === "plan") return s.planEdited;
  if (s.screen === "result") return !s.downloaded;
  return false;
}

/** The question to ask before leaving a result in the app, or null when there
 *  is nothing to lose. */
export function leaveConfirm(type: PieceType, s: LeaveState): string | null {
  if (s.screen !== "result" || s.downloaded) return null;
  return COPY.result.leave(pieceWords(type).piece);
}
