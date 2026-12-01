/** The brochure and flyer journey's decisions, proved without a DOM, a network
 *  or a clock — `creativeFlow.ts` is the journey's logic layer and this is its
 *  safety net beside `tsc`.
 *
 *  Each block is a promise the screens make. The ones that matter most:
 *
 *  - a Home chip, a Ctrl K entry and a reload all land on the setup screen,
 *    and nothing is filed until a plan is asked for;
 *  - when the material is thin the planner asks, and the screens show its
 *    questions and no page text; answers go back as typed, a blank stays
 *    blank, and "make it with what I gave" never asks again;
 *  - planning writes words only — it cannot reach the generate call;
 *  - one press makes one generation: a save that fails, or text that cannot
 *    fit, sends no generate call, and a second press sends nothing at all;
 *  - after a refused or dropped generate request the run is read once and the
 *    server's state picks the screen — the Make button is never offered again
 *    while a generation exists, and only the server may call a run stale;
 *  - a field the backend does not serve is left unsaid, never filled in.
 *
 *  Client calls are `vi.fn()` stand-ins for `lib/api`, the way
 *  `gd2/autoPilot.test.ts` injects its stage API. Fixtures are in the shape
 *  the backend serves (`app/routers/creative_agent.py`): the plan's pages are
 *  `slot_pages`, and a rendered page names its plan page by `plan_index`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ApiError, RequestTimeoutError,
  type CreativePlan, type CreativePlanPage, type CreativeQuestion, type CreativeRun, type CreativeRunPage,
  type CreativeTypesReply,
} from "../../../lib/api";
import { JOBS } from "../../hub/jobs";
import { routeFromHash, routeToHash, agentById } from "../../hub/model";
import { WORKSPACES } from "../../hub/workspaces";
import {
  CHECK_EVERY_MS, CHECK_TIMEOUT_MS, CLOCK_TICK_MS, COPY, DETAIL_GROUPS, FLOW_STEPS, FLYER_KINDS, LINK_SCHEMES,
  MAKE_SLOW_AFTER_MS, PAGE_COUNTS, PIECE_TRAITS, PIECE_TYPES, PLAN_SLOW_AFTER_MS, PROGRESS, REFUSAL,
  RUN_AWAITING_ANSWERS, UNREACHABLE_AFTER_CHECKS,
} from "./creativeCopy";
import {
  NO_CONTEXT, PressGate,
  addRefusedLine, addedLine, agentDropped, afterGenerateRejected, answerPiece, answersBody, applyNeed, askedAgain,
  awaitingAnswers, awaitsTypeList, blankLine, briefEcho, canReplan, cannotFit, changedPages, checkShowsPress, connectionLine,
  connectionNote, copyNotPlaced, costLine, defaultPaperSize, detailGroups, detailsAdded, detailsToggleLabel,
  detailsWithAnswers, earlierAnswered, emptyDetails, factsOf, failedLine, fewerPagesLine, fieldKind,
  fieldProblems, fileStandIn, fitMarks, fitSlotLine, fitSummary, flagText, flyerKindLine, fmtBytes, generationMark,
  groupSummary, handBrief, hasEnded, hasKnownState, imagesPhrase, invalidFacts, isPieceType, isRunReply, isStale,
  keepChecking, leaveConfirm, leftOutItems, leftOutLine, leftOutRows, makePiece, makingNotice, markLine, markLines,
  marksSummary, needFields,
  needGone, needReady, notEnoughLine, notEnoughMaterial, notSuppliedLine, openNeeds, openQuestions, overBy,
  overLine, ownSectionLine, pageHeading, pageNumber, pageTiles, paperSizesOf, pdfOf, pdfToolDown,
  photosMissing, pictureLine, pieceWords, planHeading, planKindOf, planLeftOutLine, planPiece, planningSlow,
  pressOnce, progressLine, progressMark, questionRows, questionsHeading, questionsMode, questionsStory,
  refusalSentence, refusedSlots, rememberQuestions, reopenedQuestions, resultSummary, reusableRun, reviewPages,
  safeLinkHref, screenFor, seedEdits, setupProblem, slotId, slotTag, sourceLine, splitCopy, standInRetryLine,
  standInSummary, startTypeFromRoute, stepIndex, switchedOff, takeBrief, tileStatusLine, typeRow, typedOnPages,
  unplacedLine, warnOnUnload, withKitWebsite,
  type DetailsContext, type FlowPhase, type MakeApi, type PendingDecision, type PieceDetails, type PlanApi,
} from "./creativeFlow";

/* -------------------------------- fixtures -------------------------------- */

/** A plan page as served in `plan.slot_pages`. Index 0 is the cover. */
const page = (index: number, over: Partial<CreativePlanPage> = {}): CreativePlanPage => ({
  index,
  title: `Page title ${index}`,
  template: index === 0 ? "cover" : "card_grid",
  slots: [
    { key: "heading", label: "Heading", value: `Heading ${index}`, max_chars: 40, origin: "agent" },
    { key: "body", label: "Body", value: `Body ${index}`, multiline: true, max_chars: 200, origin: "agent" },
  ],
  image: { kind: "photo", scene: "a bright office" },
  ...over,
});

const plan = (over: Partial<CreativePlan> = {}): CreativePlan => ({
  creative_type: "brochure",
  type: "brochure",
  count: 2,
  source: "llm",
  grounded: true,
  rationale: "",
  decisions: [],
  slot_pages: [page(0), page(1), page(2)],
  needs: [],
  unplaced_copy: [],
  left_out: [],
  dropped_copy: [],
  image_count: 2,
  paper_size: "letter",
  ...over,
});

const run = (over: Partial<CreativeRun> = {}): CreativeRun => ({
  id: "c1",
  user_id: "u",
  brand_id: "legalsoft",
  brand_name: "LegalSoft",
  creative_type: "brochure",
  output_format: "pdf",
  autonomous: false,
  autonomous_ack: false,
  state: "LAYOUT",
  brief: "A services overview",
  intent: {},
  plan: plan(),
  plan_approved: false,
  references: [],
  grounding: "",
  decision_log: [],
  artifacts: [],
  ...over,
});

const BEAT = "2026-12-01T10:00:00+00:00";
const generating = (done = 0, total = 3, over: Partial<NonNullable<CreativeRun["progress"]>> = {}) =>
  run({ state: "OUTPUT", plan_approved: true, progress: { done, total, state: "generating", mode: "generate", updated_at: BEAT, ...over } });
const failed = (reason = "The image model refused the request.") =>
  run({ state: "OUTPUT", plan_approved: true, progress: { done: 1, total: 3, state: "failed", reason, updated_at: BEAT } });
const pdf = { name: "brochure.pdf", mime: "application/pdf", ref: "3f9a0b1c2d3e4f50", bytes: 2_516_582, url: "/api/creative/runs/c1/artifact/brochure.pdf" };
/** The rendered pages of a finished run: one per plan page. */
const rows = (n = 3): CreativeRunPage[] => Array.from({ length: n }, (_, i) => ({
  index: i + 1, plan_index: i, title: `Page title ${i}`, status: "done", preview_url: `/api/creative/runs/c1/artifact/page-0${i + 1}.jpg`, flags: [],
}));
const done = (over: Partial<CreativeRun> = {}) =>
  run({ state: "DONE", plan_approved: true, progress: { done: 3, total: 3, state: "done", updated_at: BEAT }, artifacts: [pdf], pages: rows(), ...over });

/** The planner's own questions for a brochure (`document_spec.json`). */
const Q = {
  message: { key: "message", label: "Main message", kind: "line", question: "What is this brochure about, in one sentence — what do you offer, and to whom?", why: "Everything in the brochure is built around this; it will not be guessed.", example: "Northwind repairs and services office printers across the city." },
  points: { key: "points", label: "Points to list", kind: "list", question: "What services or benefits should the brochure list? One per line.", why: "A brochure needs your real points; they will not be made up.", example: "Same-day repairs\nService contracts\nToner delivery" },
  cta: { key: "cta.label", label: "Next step for the reader", kind: "line", question: "What should the reader do next?", why: "A brochure needs a clear next step; it will not be invented.", example: "Book a free assessment" },
  kind: { key: "flyer_kind", label: "Kind of flyer", kind: "choice", choices: [{ value: "event", label: "An event" }, { value: "service", label: "A service" }, { value: "promo", label: "A promotion" }], question: "Is this flyer for an event, a service, or a promotion?", why: "Each kind needs different details." },
} satisfies Record<string, CreativeQuestion>;

/** A run as the backend leaves it when the planner asks: no plan. */
const asking = (round: number, questions: CreativeQuestion[], status = "needs_input") =>
  run({ plan: null, state: "AWAITING_ANSWERS", question_round: round, questions: { status, questions, understood: [], round } });

const dropped = () => new TypeError("Failed to fetch");
const OFFLINE = "Couldn't reach the server — check your connection and try again.";
/** A coded refusal as the backend sends it: `{code, detail, ...}`. */
const refusal = (status: number, code: string, detail: string, extra: Record<string, unknown> = {}) =>
  new ApiError(detail, status, { code, detail, ...extra });
/** A plain refusal: `{detail: "<sentence>"}`. */
const plain = (status: number, detail: string) => new ApiError(detail, status, { detail });
const IN_PROGRESS = "This piece is already being made. Wait for it to finish — nothing new was started and nothing extra was spent.";

const details = (over: Partial<PieceDetails> = {}): PieceDetails => ({ ...emptyDetails(), ...over });

/* ------------------------------ entry points ------------------------------ */

describe("entry points — a chip, Ctrl K and a reload all reach the setup screen", () => {
  it("offers Brochure and Flyer on Home as places to open, not briefs to file", () => {
    const chips = JOBS.a1.filter((j) => j.section);
    expect(chips).toEqual([
      { label: "Brochure", spec: "PDF · several pages", section: "brochure" },
      { label: "Flyer", spec: "PDF · one page", section: "flyer" },
    ]);
    // A chip with a `brief` opens the brief dialog, which files a social run.
    // These two carry none, so Home takes them to the workspace instead.
    for (const chip of chips) expect(chip.brief).toBeUndefined();
    expect(JOBS.a1.some((j) => j.label === "Brochure page")).toBe(false);
  });

  it("opens the flow the route names, whether the name sits in the section or the subject", () => {
    expect(startTypeFromRoute({ subject: "", section: "brochure" })).toBe("brochure");
    expect(startTypeFromRoute({ subject: "", section: "flyer" })).toBe("flyer");
    // A reload parses `#/w/art/brochure` with "brochure" as the subject.
    expect(startTypeFromRoute({ subject: "flyer", section: "" })).toBe("flyer");
  });

  it("survives a reload: the hash a chip writes parses back to the same flow", () => {
    for (const type of PIECE_TYPES) {
      const hash = routeToHash({ panel: "home", work: { slug: "art", subject: "", section: type } });
      expect(hash).toBe(`#/w/art/${type}`);
      expect(startTypeFromRoute(routeFromHash(hash, {}).work)).toBe(type);
    }
  });

  it("leaves every other art route to the studio", () => {
    expect(startTypeFromRoute(null)).toBeNull();
    expect(startTypeFromRoute({ subject: "", section: "" })).toBeNull();
    expect(startTypeFromRoute({ subject: "", section: "studio" })).toBeNull();
    // The brief dialog opens the studio on the run it filed.
    expect(startTypeFromRoute({ subject: "run_8f2", section: "studio" })).toBeNull();
    expect(startTypeFromRoute(routeFromHash("#/w/art", {}).work)).toBeNull();
    expect(startTypeFromRoute(routeFromHash("#/w/art/kit", {}).work)).toBeNull();
  });

  it("gives Ctrl K a Brochure and a Flyer entry under the Graphic Designer", () => {
    const art = WORKSPACES.find((w) => w.slug === "art");
    const designer = agentById("a1");
    // The palette labels a section "<section> — <specialist>" and opens it
    // with `openWork(slug, "", section.id)`.
    const entries = (art?.sections ?? []).map((s) => ({ label: `${s.label} — ${designer?.name}`, section: s.id }));
    for (const type of PIECE_TYPES) {
      const hit = entries.filter((e) => e.label.toLowerCase().includes(type));
      expect(hit).toEqual([{ label: `${pieceWords(type).Piece} — Graphic Designer`, section: type }]);
      expect(startTypeFromRoute({ subject: "", section: hit[0].section })).toBe(type);
    }
  });

  it("says what the Graphic Designer makes without the old claims", () => {
    const designer = agentById("a1");
    expect(designer?.desc).toBe("Produces on-brand social creatives, ad variants, brochures and flyers from a written brief.");
    expect(designer?.makes).toBe("A finished PNG for a social creative, or a PDF for a brochure or flyer. You approve the work before it is made.");
  });

  it("knows the two pieces from every other creative type", () => {
    expect(isPieceType("brochure")).toBe(true);
    expect(isPieceType("flyer")).toBe(true);
    expect(isPieceType("carousel")).toBe(false);
    expect(isPieceType("social")).toBe(false);
    expect(isPieceType(undefined)).toBe(false);
    expect(pieceWords("brochure")).toEqual({ Piece: "Brochure", piece: "brochure" });
    expect(pieceWords("flyer")).toEqual({ Piece: "Flyer", piece: "flyer" });
  });
});

describe("the studio's type row", () => {
  const listed = (keys: string[]) => keys.map((key) => ({ key, label: `backend ${key}` }));

  it("names the types the backend lists, in this screen's order and words", () => {
    expect(typeRow(listed(["blog", "presentation", "flyer", "brochure", "carousel"]))).toEqual([
      { key: "carousel", label: "Carousel" },
      { key: "brochure", label: "Brochure" },
      { key: "flyer", label: "Flyer" },
      { key: "presentation", label: "Presentation" },
      { key: "blog", label: "Blog visuals" },
    ]);
  });

  it("has no Flyer button until the backend lists the flyer type", () => {
    const row = typeRow(listed(["carousel", "presentation", "brochure", "blog"]));
    expect(row.map((t) => t.key)).toEqual(["carousel", "brochure", "presentation", "blog"]);
  });

  it("leaves only Social post when the types did not load, and keeps a type it has no name for", () => {
    expect(typeRow([])).toEqual([]);
    expect(typeRow([{ key: "poster", label: "Poster" }, { key: "social", label: "Social Post" }])).toEqual([
      { key: "poster", label: "Poster" },
    ]);
  });
});

describe("the brief, handed from the brief dialog to the setup screen", () => {
  it("is collected once, exactly as typed", () => {
    handBrief("A services overview for small law firms.");
    expect(takeBrief()).toBe("A services overview for small law firms.");
    expect(takeBrief()).toBe("");
  });

  it("hands over nothing when nothing was typed", () => {
    handBrief("   ");
    expect(takeBrief()).toBe("");
    // ...and a later blank does not leave an earlier brief behind.
    handBrief("First");
    handBrief("");
    expect(takeBrief()).toBe("");
  });
});

/* ---------------------------------- setup --------------------------------- */

describe("setup — one question, then go", () => {
  it("asks for the one thing, in the piece's own word", () => {
    expect(setupProblem("brochure", "", emptyDetails())).toBe("Say what the brochure is for. One sentence is enough.");
    expect(setupProblem("flyer", "   ", emptyDetails())).toBe("Say what the flyer is for. One sentence is enough.");
  });

  it("needs nothing else: the brief alone lets planning start", () => {
    expect(setupProblem("brochure", "A services overview.", emptyDetails())).toBeNull();
    // ...and with only the brief filled, nothing else is sent or made up.
    expect(factsOf(emptyDetails(), "brochure")).toEqual({});
    expect(factsOf(emptyDetails(), "flyer")).toEqual({});
    expect(detailsAdded(emptyDetails(), "brochure")).toBe(0);
    expect(detailsToggleLabel(0)).toBe("I have details to include (optional)");
  });

  it("does not ask for a brief when the final copy is supplied", () => {
    expect(setupProblem("flyer", "", details({ finalCopy: "Free webinar\n\nThursday at 2" }))).toBeNull();
  });

  it("says, under the button, that it uses only what was given and asks if something is missing", () => {
    expect(COPY.setup.underPlan).toBe(
      "Planning uses only what you and your brand kit have given. If something is missing, I'll ask before writing. No photos are generated until you approve.",
    );
    expect(COPY.setup.plan("brochure")).toBe("Plan my brochure");
    expect(COPY.setup.starting).toBe("Starting…");
  });

  it("counts what was added on the closed toggle", () => {
    const d = details({ contact: { ...emptyDetails().contact, phone: "555 0100", email: "a@b.co" }, priceLine: "From $12 an hour" });
    expect(detailsAdded(d, "brochure")).toBe(2);
    expect(detailsToggleLabel(2)).toBe("I have details to include (2 added)");
  });

  it("offers event details to a flyer and a testimonial to a brochure — from the groups' own table", () => {
    expect(detailGroups("flyer")).toEqual(["copy", "event", "contact", "cta", "price"]);
    expect(detailGroups("brochure")).toEqual(["copy", "contact", "testimonial", "cta", "price", "format"]);
    // Format reaches a flyer only when there is a paper size to choose.
    const withSizes: DetailsContext = { ...NO_CONTEXT, paperSizes: ["letter", "a4"], defaultPaper: "letter" };
    expect(detailGroups("flyer", withSizes)).toEqual(["copy", "event", "contact", "cta", "price", "format"]);
    // The rule is data, not a branch on the type's name.
    expect(DETAIL_GROUPS.event.only).toBe("flyer");
    expect(DETAIL_GROUPS.testimonial.only).toBe("brochure");
    expect(PIECE_TRAITS.brochure.pageCount).toBe(true);
    expect(PIECE_TRAITS.flyer.pageCount).toBe(false);
    expect(Object.values(DETAIL_GROUPS).map((g) => g.title)).toEqual([
      "Words to use exactly", "Event details", "Contact details", "Client testimonial", "Call to action",
      "Offer or price line", "Format",
    ]);
  });

  it("offers only page counts the backend accepts for a brochure", () => {
    // Printed pages, cover included; the backend takes 3 to 9.
    expect([...PAGE_COUNTS]).toEqual([4, 6, 8]);
    for (const n of PAGE_COUNTS) expect(n >= 3 && n <= 9).toBe(true);
  });

  it("says each group's state beside its name", () => {
    const d = details({
      finalCopy: "One\n\nTwo\n\nThree",
      exactOnly: true,
      event: { date: "Thursday, March 12", time: "2:00–3:00 PM ET", venue: "", speaker: "" },
      contact: { name: "", phone: "555 0100", email: "a@b.co", website: "", address: "" },
      cta: { label: "Book a free call", url: "" },
      priceLine: "From $12 an hour",
      pageCount: 6,
      paperSize: "a4",
    });
    expect(groupSummary(emptyDetails(), "contact")).toBe("Not added");
    expect(groupSummary(d, "contact")).toBe("phone, email");
    expect(groupSummary(d, "event")).toBe("date, time");
    expect(groupSummary(d, "copy")).toBe("3 parts, only these words");
    expect(groupSummary(details({ finalCopy: "One" }), "copy")).toBe("1 part");
    expect(groupSummary(d, "cta")).toBe("button or line");
    expect(groupSummary(d, "price")).toBe("Added");
    expect(groupSummary(d, "testimonial")).toBe("Not added");
    expect(groupSummary(d, "format")).toBe("A4, 6 pages");
    expect(groupSummary(emptyDetails(), "format")).toBe("Pages decided by the agent");
  });
});

describe("supplied facts — exactly what was typed, and nothing else", () => {
  it("splits the final copy on blank lines and leaves each part whole", () => {
    expect(splitCopy("Welcome to the firm.\nWe answer in a day.\n\n\nBook a call:\n  555 0100\r\n\r\nThank you")).toEqual([
      "Welcome to the firm.\nWe answer in a day.",
      "Book a call:\n  555 0100",
      "Thank you",
    ]);
    expect(splitCopy("  \n\n  ")).toEqual([]);
  });

  it("sends each group under its facts name", () => {
    const d = details({
      finalCopy: "Line one\n\nLine two",
      exactOnly: true,
      contact: { name: "Ana Ruiz", phone: " 555 0100 ", email: "", website: "legalsoft.com", address: "" },
      testimonial: { quote: "They answered in a day.", author: "J. Smith", role: "Managing Partner" },
      cta: { label: "Book a free call", url: "legalsoft.com/call" },
      priceLine: " From $12 an hour, no setup fee ",
    });
    expect(factsOf(d, "brochure")).toEqual({
      final_copy: ["Line one", "Line two"],
      copy_mode: "exact_only",
      contact: { name: "Ana Ruiz", phone: "555 0100", website: "legalsoft.com" },
      testimonial: { quote: "They answered in a day.", author: "J. Smith", role: "Managing Partner" },
      cta: { label: "Book a free call", url: "legalsoft.com/call" },
      price_line: "From $12 an hour, no setup fee",
    });
  });

  it("marks the copy as assist unless told to use only those words, and never sends the mode without copy", () => {
    expect(factsOf(details({ finalCopy: "Line" }), "flyer").copy_mode).toBe("assist");
    // "Use only my words" without copy is refused by the backend; it is not sent.
    expect(factsOf(details({ exactOnly: true }), "flyer")).toEqual({});
  });

  it("keeps a flyer's event off a brochure and a brochure's testimonial off a flyer", () => {
    const d = details({
      event: { date: "Thursday, March 12", time: "", venue: "Zoom", speaker: "" },
      testimonial: { quote: "Great.", author: "", role: "" },
    });
    expect(factsOf(d, "flyer")).toEqual({ event: { date: "Thursday, March 12", venue: "Zoom" } });
    expect(factsOf(d, "brochure")).toEqual({ testimonial: { quote: "Great." } });
  });

  it("pre-fills the contact website from the brand kit without calling it something the user added", () => {
    const ctx: DetailsContext = { ...NO_CONTEXT, kitWebsite: "legalsoft.com" };
    const d = withKitWebsite(emptyDetails(), "", "legalsoft.com");
    expect(d.contact.website).toBe("legalsoft.com");
    expect(detailsAdded(d, "brochure", ctx)).toBe(0);
    expect(groupSummary(d, "contact", ctx)).toBe("website from the brand kit");
    expect(factsOf(d, "brochure", ctx)).toEqual({ contact: { website: "legalsoft.com" } });
    // Once they add something of their own, the group counts.
    const more = { ...d, contact: { ...d.contact, phone: "555 0100" } };
    expect(detailsAdded(more, "brochure", ctx)).toBe(1);
    expect(groupSummary(more, "contact", ctx)).toBe("phone, website from the brand kit");
  });

  it("follows a change of brand, but never over what the user typed or cleared", () => {
    const fromKit = withKitWebsite(emptyDetails(), "", "legalsoft.com");
    expect(withKitWebsite(fromKit, "legalsoft.com", "berry.example").contact.website).toBe("berry.example");
    expect(withKitWebsite(fromKit, "legalsoft.com", "").contact.website).toBe("");
    const typed = { ...fromKit, contact: { ...fromKit.contact, website: "my-own.example" } };
    expect(withKitWebsite(typed, "legalsoft.com", "berry.example").contact.website).toBe("my-own.example");
    const cleared = { ...fromKit, contact: { ...fromKit.contact, website: "" } };
    expect(withKitWebsite(cleared, "legalsoft.com", "berry.example").contact.website).toBe("");
    expect(withKitWebsite(typed, "legalsoft.com", "legalsoft.com")).toBe(typed);
  });

  it("sends a cleared website as empty when the kit has one, so it is left off rather than refilled", () => {
    const ctx: DetailsContext = { ...NO_CONTEXT, kitWebsite: "legalsoft.com" };
    expect(factsOf(emptyDetails(), "flyer", ctx)).toEqual({ contact: { website: "" } });
    expect(factsOf(emptyDetails(), "flyer")).toEqual({});
  });
});

describe("what the backend offers — said only when it says so", () => {
  const types = (keys: string[]) => ({ types: keys.map((key) => ({ key })) }) as Parameters<typeof switchedOff>[1];

  it("offers the paper sizes the backend lists, in this screen's order", () => {
    expect(paperSizesOf({ paper_sizes: ["a4", "letter"] })).toEqual(["letter", "a4"]);
    expect(paperSizesOf({ paper_sizes: ["letter"] })).toEqual(["letter"]);
    expect(paperSizesOf({ paper_sizes: ["a5", "letter"] })).toEqual(["letter"]);
  });

  it("offers no paper size when the backend lists none — a choice it would ignore is not a choice", () => {
    expect(paperSizesOf(null)).toEqual([]);
    expect(paperSizesOf({})).toEqual([]);
    expect(defaultPaperSize({})).toBeNull();
    expect(emptyDetails().paperSize).toBeNull();
  });

  it("starts on the backend's default size when it offers it", () => {
    expect(defaultPaperSize({ paper_sizes: ["letter", "a4"], default_paper_size: "a4" })).toBe("a4");
    expect(defaultPaperSize({ paper_sizes: ["letter", "a4"] })).toBe("letter");
    expect(defaultPaperSize({ paper_sizes: ["a4"], default_paper_size: "letter" })).toBe("a4");
  });

  it("says flyers are not switched on only once the type list has loaded without one", () => {
    expect(switchedOff("flyer", types(["carousel", "brochure"]))).toEqual({
      line: "Flyers aren't switched on yet.", instead: "brochure", insteadLabel: "Make a brochure instead",
    });
    expect(switchedOff("flyer", types(["carousel", "brochure", "flyer"]))).toBeNull();
    // Not loaded is not "off".
    expect(switchedOff("flyer", null)).toBeNull();
    // A brochure has no "not switched on" to say: its form is drawn and the
    // server answers.
    expect(switchedOff("brochure", types(["carousel"]))).toBeNull();
  });

  it("waits for the type list only for a piece that can be off", () => {
    expect(awaitsTypeList("flyer", false)).toBe(true);
    expect(awaitsTypeList("flyer", true)).toBe(false);
    expect(awaitsTypeList("brochure", false)).toBe(false);
  });

  it("knows when the server's PDF tool is missing", () => {
    expect(pdfToolDown("brochure", { engines: { brochure: false } })).toBe(true);
    expect(pdfToolDown("brochure", { engines: { brochure: true } })).toBe(false);
    expect(pdfToolDown("flyer", { engines: { brochure: true, flyer: false } })).toBe(true);
    expect(pdfToolDown("brochure", null)).toBe(false);
  });
});

/* --------------------------------- screens -------------------------------- */

describe("which screen is up — server truth first", () => {
  it("starts on setup, and shows planning and its failure before any run exists", () => {
    expect(screenFor("setup", null)).toBe("setup");
    expect(screenFor("planning", null)).toBe("planning");
    expect(screenFor("plan_failed", null)).toBe("plan_failed");
  });

  it("shows the plan once it exists", () => {
    expect(screenFor("plan", run())).toBe("plan");
    expect(screenFor("plan", null)).toBe("setup");
    expect(screenFor("plan", run({ plan: null }))).toBe("setup");
  });

  it("shows the questions when the planner asked instead of writing", () => {
    const waiting = asking(1, [Q.message, Q.points]);
    expect(awaitingAnswers(waiting)).toBe(true);
    expect(screenFor("plan", waiting)).toBe("questions");
    expect(screenFor("follow", waiting)).toBe("questions");
    // The request that will answer them is planning; "Edit the brief" is setup.
    expect(screenFor("planning", waiting)).toBe("planning");
    expect(screenFor("setup", waiting)).toBe("setup");
    // ...and nothing on that run is a page.
    expect(reviewPages(waiting.plan)).toBeNull();
  });

  it("goes back to the questions from a plan on 'Answer these'", () => {
    expect(screenFor("questions", run())).toBe("questions");
    expect(screenFor("questions", null)).toBe("setup");
  });

  it("returns to setup on 'Edit the brief' even with a plan in hand", () => {
    expect(screenFor("setup", run())).toBe("setup");
    expect(screenFor("planning", run())).toBe("planning");
    expect(screenFor("plan_failed", run())).toBe("plan_failed");
  });

  it("never draws the plan, the questions or their buttons while the server reports a generation", () => {
    const phases: FlowPhase[] = ["setup", "planning", "plan_failed", "questions", "plan", "making", "follow"];
    for (const phase of phases) expect(screenFor(phase, generating())).toBe("making");
  });

  it("replaces the button with the making screen on the press, before any call has answered", () => {
    expect(screenFor("making", run())).toBe("making");
    // An earlier attempt's "failed" or "done" is not this press's answer.
    expect(screenFor("making", failed())).toBe("making");
    expect(screenFor("making", done())).toBe("making");
  });

  it("follows the server once a generation exists", () => {
    expect(screenFor("follow", generating())).toBe("making");
    expect(screenFor("follow", failed())).toBe("make_failed");
    expect(screenFor("follow", done())).toBe("result");
    // A new plan puts progress back to idle: that is a plan to read again.
    expect(screenFor("follow", run({ progress: { done: 0, total: 0, state: "idle" } }))).toBe("plan");
  });

  it("shows the plan again after 'Back to the plan', whatever the last attempt left on the run", () => {
    expect(screenFor("plan", failed())).toBe("plan");
    expect(screenFor("plan", done())).toBe("plan");
  });

  it("has three steps of its own, and none on setup", () => {
    expect([...FLOW_STEPS]).toEqual(["Plan", "Make", "Review and download"]);
    expect(stepIndex("setup")).toBeNull();
    expect(stepIndex("planning")).toBe(0);
    expect(stepIndex("plan_failed")).toBe(0);
    expect(stepIndex("questions")).toBe(0);
    expect(stepIndex("plan")).toBe(0);
    expect(stepIndex("making")).toBe(1);
    expect(stepIndex("make_failed")).toBe(1);
    expect(stepIndex("result")).toBe(2);
  });

  it("keeps checking for as long as the making screen is up, and stops on done or failed", () => {
    expect(keepChecking(screenFor("follow", generating()))).toBe(true);
    expect(keepChecking(screenFor("making", run()))).toBe(true);
    expect(keepChecking(screenFor("follow", done()))).toBe(false);
    expect(keepChecking(screenFor("follow", failed()))).toBe(false);
    expect(keepChecking("plan")).toBe(false);
    expect(keepChecking("questions")).toBe(false);
  });
});

/* -------------------------------- planning -------------------------------- */

const planApi = (over: Partial<PlanApi> = {}): PlanApi => ({
  create: vi.fn(async () => run({ plan: null, state: "INTENT" })),
  intent: vi.fn(async () => run({ plan: null, state: "STRATEGY" })),
  plan: vi.fn(async () => run()),
  answer: vi.fn(async () => run()),
  ...over,
});

const planInput = (over: Partial<Parameters<typeof planPiece>[1]> = {}): Parameters<typeof planPiece>[1] => ({
  type: "brochure",
  brandId: "legalsoft",
  brief: "A services overview for small law firms.",
  facts: {},
  paperSize: null,
  pageCount: null,
  run: null,
  ...over,
});

const rejects = (e: unknown) => vi.fn(async () => { throw e; });

describe("planning — words only", () => {
  it("files the run, then plans it, and reaches nothing else", async () => {
    const api = planApi();
    const outcome = await planPiece(api, planInput());
    expect(outcome.kind).toBe("plan");
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledWith({
      creative_type: "brochure",
      brand_id: "legalsoft",
      brief: "A services overview for small law firms.",
    });
    expect(api.plan).toHaveBeenCalledWith("c1", {});
    expect(api.intent).not.toHaveBeenCalled();
    expect(api.answer).not.toHaveBeenCalled();
    // The API a plan is handed has no generate call: planning — and answering
    // its questions — cannot pay for an image by construction.
    expect(Object.keys(api).sort()).toEqual(["answer", "create", "intent", "plan"]);
  });

  it("files nothing before the press: with only the brief, the first call is the create", async () => {
    const api = planApi();
    expect(api.create).not.toHaveBeenCalled();
    await planPiece(api, planInput());
    expect(vi.mocked(api.create).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(api.plan).mock.invocationCallOrder[0]);
  });

  it("sends the details, the paper size and the page count with the create", async () => {
    const api = planApi();
    await planPiece(api, planInput({ facts: { price_line: "From $12" }, paperSize: "a4", pageCount: 6 }));
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({
      facts: { price_line: "From $12" }, paper_size: "a4", page_count: 6,
    }));
  });

  it("never sends a page count for a flyer — the backend refuses one", async () => {
    const api = planApi();
    await planPiece(api, planInput({ type: "flyer", pageCount: 6 }));
    expect(vi.mocked(api.create).mock.calls[0][0]).not.toHaveProperty("page_count");
    // ...and on a re-brief it is sent as "the agent decides", never a number.
    const open = run({ creative_type: "flyer" });
    await planPiece(api, planInput({ type: "flyer", pageCount: 6, run: open }));
    expect(api.intent).toHaveBeenCalledWith("c1", expect.objectContaining({ page_count: null }));
  });

  it("re-briefs the open run after 'Edit the brief' instead of filing another", async () => {
    const api = planApi();
    const outcome = await planPiece(api, planInput({ run: run(), brief: "A shorter overview.", facts: {}, pageCount: null }));
    expect(outcome.kind).toBe("plan");
    expect(api.create).not.toHaveBeenCalled();
    // Everything is sent, blank or not: what is sent replaces what the run
    // holds, so a detail removed leaves the run too.
    expect(api.intent).toHaveBeenCalledWith("c1", { brief: "A shorter overview.", facts: {}, page_count: null });
    expect(api.plan).toHaveBeenCalledWith("c1", {});
  });

  it("files a new run when the brand changed, because the kit is bound at creation", async () => {
    const api = planApi();
    await planPiece(api, planInput({ run: run(), brandId: "berry" }));
    expect(api.intent).not.toHaveBeenCalled();
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(canReplan({ type: "brochure", brandId: "legalsoft", run: run() })).toBe(true);
    expect(canReplan({ type: "flyer", brandId: "legalsoft", run: run() })).toBe(false);
    expect(canReplan({ type: "brochure", brandId: "legalsoft", run: null })).toBe(false);
  });

  it("passes the chosen flyer kind to the plan call", async () => {
    const api = planApi();
    await planPiece(api, planInput({ type: "flyer", run: run({ creative_type: "flyer" }), flyerKind: "promo" }));
    expect(api.plan).toHaveBeenCalledWith("c1", { flyer_kind: "promo" });
  });

  it("tells the caller the run is filed before the plan answers", async () => {
    const seen: string[] = [];
    const api = planApi({ plan: vi.fn(async () => { seen.push("plan"); return run(); }) });
    await planPiece(api, planInput(), () => seen.push("filed"));
    expect(seen).toEqual(["filed", "plan"]);
  });

  it("fails with the server's own sentence, and with no plan and no page text anywhere", async () => {
    // A planning failure is a 400 whose `detail` is written for the reader.
    const api = planApi({ plan: rejects(plain(400, "The brief names no service to describe.")) });
    const outcome = await planPiece(api, planInput());
    expect(outcome).toEqual({
      kind: "failed",
      run: expect.objectContaining({ id: "c1", plan: null }),
      reason: "The brief names no service to describe.",
      settled: true,
    });
    expect(reviewPages(outcome.run?.plan)).toBeNull();
    expect(screenFor("plan_failed", outcome.run)).toBe("plan_failed");
  });

  it("falls back to its own sentence when the failure carries none", async () => {
    const api = planApi({ plan: rejects(new Error("")) });
    expect(await planPiece(api, planInput())).toMatchObject({ kind: "failed", reason: "The planning step didn't finish." });
    expect(COPY.planFailed.fallback).toBe("The planning step didn't finish.");
  });

  it("treats a reply with neither a plan nor questions as a failure, never as an empty plan", async () => {
    const api = planApi({ plan: vi.fn(async () => run({ plan: null })) });
    expect(await planPiece(api, planInput())).toMatchObject({ kind: "failed", reason: COPY.planFailed.fallback });
  });

  it("fails honestly when the run could not even be filed, and plans nothing", async () => {
    const api = planApi({ create: rejects(dropped()) });
    expect(await planPiece(api, planInput())).toEqual({ kind: "failed", run: null, reason: OFFLINE, settled: false });
    expect(api.plan).not.toHaveBeenCalled();
  });

  it("re-briefs a run only when no plan call can still be running on it", async () => {
    // Refused by the server: that plan call is over.
    const refused = await planPiece(planApi({ plan: rejects(plain(400, "No.")) }), planInput());
    expect(reusableRun(refused)).toMatchObject({ id: "c1" });
    // Cut mid-plan — a dropped connection, or our own deadline: the server
    // may still be writing that plan. Planning the same run again would race
    // it and could leave the server holding words that are not on screen.
    const cut = await planPiece(planApi({ plan: rejects(dropped()) }), planInput());
    expect(cut).toMatchObject({ kind: "failed", settled: false, reason: OFFLINE });
    expect(reusableRun(cut)).toBeNull();
    const timedOut = await planPiece(planApi({ plan: rejects(new RequestTimeoutError(600_000)) }), planInput());
    expect(reusableRun(timedOut)).toBeNull();
    // A plan, or a round of questions, is the run to keep.
    expect(reusableRun(await planPiece(planApi(), planInput()))).toMatchObject({ id: "c1" });
    const asked = await planPiece(planApi({ plan: vi.fn(async () => asking(1, [Q.message])) }), planInput());
    expect(reusableRun(asked)).toMatchObject({ id: "c1" });
  });

  it("is told, not failed, when the run is being made right now", async () => {
    // Plan, save, intent and page render all wait while a generation runs.
    const api = planApi({ plan: rejects(refusal(409, "generation_in_progress", IN_PROGRESS, { progress: { state: "generating" } })) });
    expect(await planPiece(api, planInput({ run: run() }))).toMatchObject({ kind: "in_progress", reason: IN_PROGRESS });
  });

  it("echoes the first 140 characters of the brief", () => {
    expect(briefEcho("  A services\n overview.  ")).toBe("A services overview.");
    expect(briefEcho("x".repeat(200))).toBe(`${"x".repeat(140)}…`);
    expect(briefEcho("   ")).toBe("");
    expect(COPY.planning.echo("A services overview.")).toBe("From your brief: “A services overview.”");
  });

  it("says what it is doing while it plans, before and after answers", () => {
    expect(COPY.planning.heading("flyer")).toBe("Planning your flyer");
    expect(COPY.planning.body).toBe("Reading your brief, your details and your brand kit, then planning the pages. No photos are generated yet.");
    expect(COPY.planning.bodyAfterAnswers).toBe("Planning the pages from your brief and your answers. No photos are generated yet.");
  });
});

/* -------------------------------- questions ------------------------------- */

describe("ask, don't invent — the questions round", () => {
  const answers = { message: " We repair office printers across the city. ", points: "Same-day repairs\n\n  Service contracts \nToner delivery", "cta.label": "" };

  it("a thin brief gets questions and no plan: no page card, no page text, no generate call", async () => {
    const api = planApi({ plan: vi.fn(async () => asking(1, [Q.message, Q.points, Q.cta])) });
    const outcome = await planPiece(api, planInput({ brief: "A brochure about our services" }));
    expect(outcome.kind).toBe("questions");
    if (outcome.kind !== "questions") throw new Error("unreachable");
    expect(openQuestions(outcome.run).map((q) => q.key)).toEqual(["message", "points", "cta.label"]);
    expect(openQuestions(outcome.run).length).toBeLessThanOrEqual(5);
    expect(outcome.run.plan).toBeNull();
    expect(reviewPages(outcome.run.plan)).toBeNull();
    expect(pageTiles(outcome.run)).toEqual([]);
    expect(screenFor("plan", outcome.run)).toBe("questions");
    expect(Object.keys(api)).not.toContain("generate");
  });

  it("asks → answers → plan: the answers go back as typed and the plan comes back", async () => {
    const waiting = asking(1, [Q.message, Q.points, Q.cta]);
    const api = planApi();
    const outcome = await answerPiece(api, {
      run: waiting,
      answers: answersBody(openQuestions(waiting), answers),
      proceedWithGaps: false,
    });
    expect(api.answer).toHaveBeenCalledTimes(1);
    // A line is one text, a list is its lines, and a blank is not sent at all.
    expect(api.answer).toHaveBeenCalledWith("c1", {
      answers: {
        message: "We repair office printers across the city.",
        points: ["Same-day repairs", "Service contracts", "Toner delivery"],
      },
    });
    expect(outcome.kind).toBe("plan");
    expect(screenFor("plan", outcome.run)).toBe("plan");
    expect(api.plan).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
  });

  it("a second round shows only what is still open, with the earlier answers kept", async () => {
    const first = asking(1, [Q.message, Q.points, Q.cta]);
    const second = asking(2, [Q.cta]);
    const outcome = await answerPiece(planApi({ answer: vi.fn(async () => second) }), {
      run: first, answers: answersBody(openQuestions(first), answers), proceedWithGaps: false,
    });
    expect(outcome.kind).toBe("questions");
    if (outcome.kind !== "questions") throw new Error("unreachable");
    expect(askedAgain(first)).toBe(false);
    expect(askedAgain(outcome.run)).toBe(true);
    expect(questionsMode(first)).toBe("first");
    expect(questionsMode(outcome.run)).toBe("again");
    const open = openQuestions(outcome.run);
    expect(open.map((q) => q.key)).toEqual(["cta.label"]);
    // Every question seen is remembered, so the earlier answers stay editable.
    const asked = rememberQuestions(openQuestions(first), open);
    expect(asked.map((q) => q.key)).toEqual(["message", "points", "cta.label"]);
    expect(earlierAnswered(asked, open, answers).map((q) => q.key)).toEqual(["message", "points"]);
    expect(COPY.questions.earlier(2)).toBe("What you already answered (2)");
    // They go back with the next reply too, so an edit to one is not lost.
    expect(Object.keys(answersBody(asked, { ...answers, "cta.label": "Book a free assessment" })))
      .toEqual(["message", "points", "cta.label"]);
  });

  it("words the first ask and the second differently, and never says a plan was written", () => {
    expect(questionsHeading("brochure", "first", 3)).toBe("I need a little more to plan this brochure");
    expect(questionsStory("brochure", "first")).toBe(
      "I only write what you or your brand kit have given me, and there isn't enough yet to fill a brochure. Nothing has been written and no photos have been generated.",
    );
    expect(questionsHeading("brochure", "again", 2)).toBe("Still missing 2 things");
    expect(questionsHeading("flyer", "again", 1)).toBe("Still missing one thing");
    expect(questionsStory("flyer", "again")).toBe(
      "Your answers covered part of it. These are still open. Nothing has been written and no photos have been generated.",
    );
    // Back from a plan, a plan does exist: that story must not say otherwise.
    expect(questionsStory("brochure", "reopened")).not.toContain("Nothing has been written");
  });

  it("partial answers: says how many are blank, and promises a second ask only on the first", () => {
    const open = [Q.message, Q.points, Q.cta];
    expect(blankLine(open, answers, "first")).toBe(
      "1 left blank. If I can plan without them, they are left out and listed on the plan. If I can't, I'll ask once more.",
    );
    // After a second ask the planner does not ask again, so the line does not say it will.
    expect(blankLine(open, { message: "x" }, "again")).toBe(
      "2 left blank. If I can plan without them, they are left out and listed on the plan.",
    );
    // All answered, or none: there is nothing partial to say.
    expect(blankLine(open, { message: "a", points: "b", "cta.label": "c" }, "first")).toBeNull();
    expect(blankLine(open, {}, "first")).toBeNull();
    expect(COPY.questions.nothingAnswered).toBe("Answer at least one, or choose “Make it with what I gave”.");
  });

  it("'Make it with what I gave' sends what was typed and leave to plan around the rest", async () => {
    const waiting = asking(1, [Q.message, Q.points, Q.cta]);
    const smaller = run({ plan: plan({ slot_pages: [page(0), page(1)], left_out: [{ key: "cta.label", label: "Next step for the reader" }] }) });
    const api = planApi({ answer: vi.fn(async () => smaller) });
    const outcome = await answerPiece(api, { run: waiting, answers: answersBody(openQuestions(waiting), answers), proceedWithGaps: true });
    expect(api.answer).toHaveBeenCalledWith("c1", expect.objectContaining({ proceed_with_gaps: true }));
    // It never asks again: the reply is a plan, with what it left out listed.
    expect(outcome.kind).toBe("plan");
    expect(leftOutRows(outcome.run?.plan).map((r) => r.label)).toEqual(["Next step for the reader"]);
    expect(planLeftOutLine("brochure", leftOutRows(outcome.run?.plan))).toBe(
      "I didn't have these, so the brochure is smaller. Nothing was filled in: Next step for the reader.",
    );
    // With nothing typed at all, it still goes — with no answers made up.
    await answerPiece(api, { run: waiting, answers: answersBody(openQuestions(waiting), {}), proceedWithGaps: true });
    expect(api.answer).toHaveBeenLastCalledWith("c1", { answers: {}, proceed_with_gaps: true });
    expect(COPY.questions.withGaps).toBe("Make it with what I gave");
    expect(COPY.questions.withGapsNote("brochure")).toBe("A smaller brochure. Anything I don't have is left out and listed, never filled in.");
  });

  it("not enough even with gaps: stays on the questions, with the one that would unblock it", async () => {
    const waiting = asking(2, [Q.cta]);
    const detail = "Not enough to make even a short brochure: Main message is missing.";
    const api = planApi({ answer: rejects(refusal(422, "not_enough_material", detail, { questions: [Q.message], round: 2 })) });
    const outcome = await answerPiece(api, { run: waiting, answers: {}, proceedWithGaps: true });
    expect(outcome).toMatchObject({ kind: "not_enough", reason: detail, questions: [Q.message] });
    if (outcome.kind !== "not_enough" || !outcome.run) throw new Error("unreachable");
    // The run on screen is brought in step with what the backend now holds.
    expect(outcome.run.plan).toBeNull();
    expect(outcome.run.state).toBe(RUN_AWAITING_ANSWERS);
    expect(notEnoughMaterial(outcome.run)).toBe(true);
    expect(openQuestions(outcome.run)).toEqual([Q.message]);
    expect(screenFor("plan", outcome.run)).toBe("questions");
    expect(notEnoughLine("brochure")).toBe("There isn't enough to make even a small brochure. Answer at least one of these, or add more to the brief.");
    // An ordinary ask is not that.
    expect(notEnoughMaterial(waiting)).toBe(false);
    expect(notEnoughMaterial(run())).toBe(false);
    // The same refusal from the plan call is the same answer.
    const fromPlan = await planPiece(planApi({ plan: rejects(refusal(422, "not_enough_material", detail, { questions: [Q.message], round: 0 })) }), planInput());
    expect(fromPlan).toMatchObject({ kind: "not_enough", questions: [Q.message] });
    expect(notEnoughMaterial(fromPlan.run)).toBe(true);
  });

  it("an answer the backend refuses is a failure with its sentence, never a plan", async () => {
    const waiting = asking(1, [Q.message]);
    const unknown = await answerPiece(planApi({ answer: rejects(plain(400, "'colour' does not answer any of the agent's questions.")) }), { run: waiting, answers: { colour: "blue" }, proceedWithGaps: false });
    expect(unknown).toMatchObject({ kind: "failed", settled: true, reason: "'colour' does not answer any of the agent's questions." });
    const busy = await answerPiece(planApi({ answer: rejects(refusal(409, "generation_in_progress", IN_PROGRESS)) }), { run: waiting, answers: {}, proceedWithGaps: false });
    expect(busy).toMatchObject({ kind: "in_progress", reason: IN_PROGRESS });
    const cut = await answerPiece(planApi({ answer: rejects(dropped()) }), { run: waiting, answers: {}, proceedWithGaps: false });
    expect(cut).toMatchObject({ kind: "failed", settled: false, reason: OFFLINE });
    expect(reusableRun(cut)).toBeNull();
  });

  it("draws each question in the field its kind asks for", () => {
    expect(fieldKind(Q.message)).toBe("line");
    expect(fieldKind(Q.points)).toBe("list");
    expect(fieldKind(Q.kind)).toBe("choice");
    // No kind sent: a text box that grows. A choice with nothing to choose
    // from is one too, rather than an empty row of cards.
    expect(fieldKind({ key: "x", question: "?" } as CreativeQuestion)).toBe("text");
    expect(fieldKind({ kind: "choice", choices: [] })).toBe("text");
    expect(fieldKind({ kind: "essay" })).toBe("text");
    expect(COPY.questions.listHint).toBe("One per line.");
    expect(COPY.example("Book a free assessment")).toBe("e.g. Book a free assessment");
    // A choice goes back as its value.
    expect(answersBody([Q.kind], { flyer_kind: "event" })).toEqual({ flyer_kind: "event" });
  });

  it("drops anything in the list that is not a question", () => {
    expect(questionRows([Q.message, { key: "x" }, { question: "?" }, null, "points", { key: "", question: "?" }])).toEqual([Q.message]);
    expect(questionRows(undefined)).toEqual([]);
    expect(openQuestions(run())).toEqual([]);
    expect(openQuestions(null)).toEqual([]);
  });

  it("folds an answer that is a single fact into the details, so later saves carry it", () => {
    const asked: CreativeQuestion[] = [Q.message, Q.cta, { key: "event.date", question: "What is the date of the event?" }];
    const next = detailsWithAnswers(emptyDetails(), asked, { message: "We repair printers.", "cta.label": "Book a free assessment", "event.date": "Saturday, March 6, 2027" });
    expect(next.cta.label).toBe("Book a free assessment");
    expect(next.event.date).toBe("Saturday, March 6, 2027");
    // Every later save sends the full facts; without this they would be wiped.
    expect(factsOf(next, "flyer")).toEqual({ event: { date: "Saturday, March 6, 2027" }, cta: { label: "Book a free assessment" } });
    // Material is not a fact: it stays an answer.
    expect(detailsWithAnswers(emptyDetails(), [Q.message, Q.points], { message: "x", points: "a\nb" })).toEqual(emptyDetails());
    // A blank answer changes nothing.
    expect(detailsWithAnswers(details({ cta: { label: "Call us", url: "" } }), [Q.cta], { "cta.label": " " }).cta.label).toBe("Call us");
  });

  it("'Answer these' reopens what the plan left out, as it was asked", () => {
    const asked = [Q.message, Q.points, Q.cta];
    const leftOut = [{ key: "cta.label", label: "Next step for the reader" }, { key: "page_count", label: "Pages" }];
    const reopened = reopenedQuestions(asked, leftOut);
    expect(reopened[0]).toBe(Q.cta);
    // Something left out without ever being asked gets its label as the
    // question, and no "why" made up for it.
    expect(reopened[1]).toEqual({ key: "page_count", question: "Pages" });
    expect(questionsMode(run())).toBe("reopened");
    expect(COPY.plan.answerThese).toBe("Answer these");
    expect(COPY.plan.answerTheseConfirm).toBe("Go back to the questions? The plan is written again and your changes to these pages will be lost.");
  });
});

/* --------------------------------- refusals ------------------------------- */

describe("what a refusal says", () => {
  /** FastAPI's validation reply: one row per field it could not accept. */
  const invalid = (rows: { loc: (string | number)[]; msg: string }[]) =>
    new ApiError("Request failed", 422, { detail: rows.map((r) => ({ type: "value_error", ...r })) });

  it("names the field the backend could not accept, in its own words", () => {
    const email = invalid([{ loc: ["body", "facts", "contact", "email"], msg: "Value error, the contact email is not an email address" }]);
    expect(fieldProblems(email)).toEqual(["Contact email: the contact email is not an email address"]);
    expect(refusalSentence(email, "fallback")).toBe("Contact email: the contact email is not an email address");
    const link = invalid([{ loc: ["body", "facts", "cta", "url"], msg: "Value error, a web address must start with http://, https:// or a domain name" }]);
    expect(refusalSentence(link, "fallback")).toBe("Cta url: a web address must start with http://, https:// or a domain name");
    const cap = invalid([{ loc: ["body", "facts", "price_line"], msg: "Value error, must be at most 200 characters" }]);
    expect(refusalSentence(cap, "fallback")).toBe("Price line: must be at most 200 characters");
    const pages = invalid([{ loc: ["body", "page_count"], msg: "Input should be less than or equal to 9" }]);
    expect(refusalSentence(pages, "fallback")).toBe("Page count: Input should be less than or equal to 9");
    // A check on the whole body has no field to name.
    const answers = invalid([{ loc: ["body", "answers"], msg: "Value error, each answer must be at most 2000 characters" }]);
    expect(refusalSentence(answers, "fallback")).toBe("each answer must be at most 2000 characters");
    const exact = invalid([{ loc: ["body", "facts"], msg: "Value error, 'use only my words' needs your own copy — paste it, or let the agent write around it" }]);
    expect(refusalSentence(exact, "fallback")).toBe("'use only my words' needs your own copy — paste it, or let the agent write around it");
  });

  it("uses the backend's sentence for everything else, and its own only when there is none", () => {
    expect(refusalSentence(plain(400, "A flyer is always one page — leave the page count out."), "fallback"))
      .toBe("A flyer is always one page — leave the page count out.");
    expect(refusalSentence(refusal(409, "generation_in_progress", IN_PROGRESS), "fallback")).toBe(IN_PROGRESS);
    expect(refusalSentence(dropped(), "fallback")).toBe(OFFLINE);
    expect(refusalSentence(new Error(""), "fallback")).toBe("fallback");
    expect(fieldProblems(plain(422, "A coded refusal, not a field list."))).toEqual([]);
    expect(fieldProblems(dropped())).toEqual([]);
  });
});

/* ------------------------------- plan review ------------------------------ */

describe("plan review — every page, every word, before the paid step", () => {
  it("draws every page of the plan from `slot_pages`, cover first, with all its slots", () => {
    const pages = reviewPages(plan());
    expect(pages?.map((p) => p.index)).toEqual([0, 1, 2]);
    expect(pages?.every((p) => p.slots.length === 2)).toBe(true);
    expect(pages?.flatMap((p) => p.slots.map((s) => s.value))).toEqual([
      "Heading 0", "Body 0", "Heading 1", "Body 1", "Heading 2", "Body 2",
    ]);
  });

  it("never reads the planner's template-shaped `pages` as page words", () => {
    // What the planner keeps for the renderer. The client's pages are the view.
    const template = [{ template: "card_grid", heading: "What we do", cards: [] }];
    expect(reviewPages(plan({ slot_pages: undefined, pages: template }))).toBeNull();
    expect(reviewPages(plan({ slot_pages: [] }))).toBeNull();
    expect(reviewPages(null)).toBeNull();
    // One unreadable page spoils the review: no partial plan is drawn.
    expect(reviewPages(plan({ slot_pages: [page(0), { index: 1, title: "x" } as unknown as CreativePlanPage] }))).toBeNull();
  });

  it("reads a slot's missing label and value without inventing either", () => {
    const pages = reviewPages(plan({ slot_pages: [{ index: 0, title: "Cover", slots: [{ key: "title" } as never] }] }));
    expect(pages?.[0].slots[0]).toMatchObject({ key: "title", label: "title", value: "" });
  });

  it("numbers pages by their place: plan index 0, the cover, is page 1", () => {
    const pages = [page(0), page(1), page(2)];
    expect(pageNumber(pages, 0)).toBe(1);
    expect(pageNumber(pages, 2)).toBe(3);
    expect(pageNumber(pages, 7)).toBeNull();
    expect(pageHeading(2, "How it works")).toBe("Page 2 · How it works");
    expect(pageHeading(2, "  ")).toBe("Page 2");
  });

  it("saves only the slots that changed, by plan index, so the rest stay as the server holds them", () => {
    const pages = [page(0), page(1)];
    const edits = seedEdits(pages);
    expect(changedPages(pages, edits)).toEqual([]);
    edits[slotId(1, "heading")] = "A new heading";
    expect(changedPages(pages, edits)).toEqual([{ index: 1, slots: [{ key: "heading", value: "A new heading" }] }]);
    // Clearing a slot is a change too.
    edits[slotId(0, "body")] = "";
    expect(changedPages(pages, edits)).toEqual([
      { index: 0, slots: [{ key: "body", value: "" }] },
      { index: 1, slots: [{ key: "heading", value: "A new heading" }] },
    ]);
  });

  it("tags whose words a slot holds: supplied, reworded, or the brand kit's", () => {
    const agent = page(1).slots[0];
    expect(slotTag(agent, agent.value)).toBe("Reworded from what you gave");
    expect(slotTag({ ...agent, origin: "user" }, agent.value)).toBe("Your words");
    expect(slotTag({ ...agent, origin: "brand" }, agent.value)).toBe("From the brand kit");
    // A slot the user edits becomes theirs — and stays theirs once saved.
    expect(slotTag(agent, "My own heading")).toBe("Your words");
    expect(slotTag({ ...agent, origin: "brand" }, "my-own.example")).toBe("Your words");
    expect(slotTag(agent, agent.value, true)).toBe("Your words");
    // Nothing in the slot is nobody's words; an unknown origin is not guessed.
    expect(slotTag(agent, "  ")).toBeNull();
    expect(slotTag({ ...agent, origin: "supplied" }, agent.value)).toBeNull();
    expect(slotTag({ ...agent, origin: undefined }, agent.value)).toBeNull();
  });

  it("counts characters past the suggested length without blocking", () => {
    expect(overBy({ max_chars: 10 }, "exactly 10")).toBe(0);
    expect(overBy({ max_chars: 10 }, "this is too long")).toBe(6);
    expect(overBy({ max_chars: 3 }, "👍👍👍👍")).toBe(1);
    expect(overBy({ max_chars: null }, "anything")).toBe(0);
    expect(overBy({}, "anything")).toBe(0);
    expect(overLine(6)).toBe("6 over. Long text is set smaller to fit.");
  });

  it("heads the plan by its page count", () => {
    expect(planHeading(5)).toBe("The plan: 5 pages");
    expect(planHeading(1)).toBe("The plan: one page");
  });

  it("says where the words came from, only for the two sources it knows", () => {
    expect(sourceLine("llm")).toBe("Worded by the agent using only what you and your brand kit gave. No new services, benefits or numbers.");
    expect(sourceLine("manual")).toBe("Built only from the words you supplied. Nothing was added.");
    expect(sourceLine("template")).toBeNull();
    expect(sourceLine(undefined)).toBeNull();
  });

  it("says what each page's picture is", () => {
    expect(pictureLine({ kind: "photo", scene: "a bright office" })).toBe("Photo: generated — “a bright office”");
    expect(pictureLine({ kind: "photo", scene: null })).toBe("Photo: generated.");
    expect(pictureLine({ kind: "brand_background", scene: null })).toBe("Background: brand background, shared across pages.");
    expect(pictureLine(null)).toBeNull();
    expect(pictureLine({ kind: "illustration" })).toBeNull();
  });

  it("puts the backend's image count on the paid step, and never one derived from the pages", () => {
    expect(imagesPhrase(1)).toBe("1 image");
    expect(imagesPhrase(4)).toBe("4 images");
    // Paid image calls for the whole document: two for a nine-page brochure too.
    expect(costLine("brochure", 2)).toBe("Making it generates 2 images for the whole brochure. This is the paid step.");
    expect(costLine("flyer", 1)).toBe("Making it generates 1 image for the whole flyer. This is the paid step.");
    // Not served: still the paid step, with no number put on it.
    expect(costLine("brochure", undefined)).toBe("Making it generates the images for the whole brochure. This is the paid step.");
    expect(costLine("brochure", 0)).toBe("Making it generates no images for the whole brochure.");
  });

  it("reads a flyer's kind from the plan's `variant`, and a brochure has none", () => {
    expect(planKindOf("flyer", plan({ variant: "event" }))).toBe("event");
    expect(planKindOf("flyer", plan())).toBeUndefined();
    expect(planKindOf("flyer", null)).toBeUndefined();
    expect(planKindOf("brochure", plan({ variant: "event" }))).toBeUndefined();
    expect(flyerKindLine("event")).toBe("Planned as an event flyer.");
    expect(flyerKindLine("service")).toBe("Planned as a service one-pager.");
    expect(flyerKindLine("promo")).toBe("Planned as a promotion.");
    expect(flyerKindLine(undefined)).toBeNull();
    expect(flyerKindLine("poster")).toBeNull();
    expect(FLYER_KINDS.map((k) => [k.key, k.label])).toEqual([["event", "Event"], ["service", "Service one-pager"], ["promo", "Promotion"]]);
  });

  it("lists only the person's own unplaced copy under the 'paste it' banner", () => {
    // `unplaced_copy` is theirs. `dropped_copy` is the AGENT's: lines it
    // drafted that nothing they gave backs up. It never joins this list.
    const p = plan({ unplaced_copy: ["Our promise", " ", "Our promise"], dropped_copy: ["Free toner for life"] });
    expect(copyNotPlaced(p)).toEqual(["Our promise"]);
    expect(copyNotPlaced(plan({ dropped_copy: ["Free toner for life"] }))).toEqual([]);
    expect(copyNotPlaced(plan())).toEqual([]);
    expect(copyNotPlaced(null)).toEqual([]);
    expect(unplacedLine(1)).toBe("1 part of your supplied copy isn't on any page yet.");
    expect(unplacedLine(3)).toBe("3 parts of your supplied copy aren't on any page yet.");
  });

  it("shows what the agent dropped apart from it: not theirs, and nothing to paste", () => {
    const p = plan({ unplaced_copy: ["Our promise"], dropped_copy: ["Free toner for life", "", "Free toner for life", "Rated #1 in the city"] });
    expect(agentDropped(p)).toEqual(["Free toner for life", "Rated #1 in the city"]);
    expect(agentDropped(p)).not.toContain("Our promise");
    expect(agentDropped(plan())).toEqual([]);
    expect(agentDropped(null)).toEqual([]);
    // Its one line says whose lines these are and why they are gone — with no
    // "your copy", and no invitation to put them on a page.
    expect(COPY.plan.agentDropped(1)).toBe("The agent left out 1 line it couldn't trace to what you gave");
    expect(COPY.plan.agentDropped(2)).toBe("The agent left out 2 lines it couldn't trace to what you gave");
    for (const n of [1, 2]) {
      expect(COPY.plan.agentDropped(n)).not.toMatch(/your (supplied )?copy|paste/i);
    }
  });

  it("says so when the plan has fewer pages than asked, and pads nothing", () => {
    expect(fewerPagesLine(8, 5)).toBe("You asked for 8 pages. There is material for 5, so the plan has 5.");
    expect(fewerPagesLine(6, 6)).toBeNull();
    expect(fewerPagesLine(null, 5)).toBeNull();
  });

  it("lists, beside the Make button, everything that will not be on the piece", () => {
    const leftOut = [{ key: "points", label: "Points to list" }];
    const extras = [{ key: "contact.phone", label: "Phone" }, { key: "testimonial", label: "Client testimonial" }];
    expect(notSuppliedLine(leftOut, extras)).toBe("Not supplied, so left out: Points to list, Phone, Client testimonial.");
    expect(notSuppliedLine([], extras)).toBe("Not supplied, so left out: Phone, Client testimonial.");
    expect(notSuppliedLine([], [])).toBeNull();
    expect(COPY.plan.leftOutTitle(2)).toBe("Left out (2)");
    expect(planLeftOutLine("flyer", [])).toBeNull();
  });

  it("asks before going back to the brief with edits", () => {
    expect(COPY.plan.editBriefConfirm).toBe("Go back to the brief? Your changes to these pages will be lost.");
    expect(COPY.plan.make("flyer")).toBe("Make the flyer");
  });
});

describe("optional extras — blanks to fill, never filled in", () => {
  const needs = [
    { key: "contact.phone", label: "Phone", page_index: 2, slot_keys: ["contact.phone"], status: "open" as const },
    { key: "testimonial", label: "Client testimonial", page_index: null, slot_keys: [], status: "open" as const },
    { key: "cta.url", label: "Link", page_index: 2, slot_keys: ["url"], status: "filled" as const },
  ];

  it("lists what is still open, under a title that says it is optional", () => {
    expect(openNeeds(plan({ needs })).map((n) => n.key)).toEqual(["contact.phone", "testimonial"]);
    expect(openNeeds(plan({ needs: undefined }))).toEqual([]);
    expect(COPY.plan.extrasTitle(2)).toBe("You can also add (2)");
    expect(COPY.plan.extrasIntro).toBe("Optional. Add what you have. Anything left blank is left out. Nothing is made up.");
  });

  it("gives each extra the inputs it takes", () => {
    expect(needFields(needs[0])).toEqual([{ name: "value", label: "Phone" }]);
    expect(needFields(needs[1])).toEqual([
      { name: "quote", label: "Quote", multiline: true },
      { name: "author", label: "Who said it" },
      { name: "role", label: "Their role or company" },
    ]);
    expect(needFields({ key: "final_copy", label: "Your copy" })).toEqual([{ name: "value", label: "Your final copy", multiline: true }]);
    for (const key of ["event.date", "event.venue", "cta.label", "cta.url", "price_line", "contact.address"]) {
      expect(needFields({ key, label: key })).toHaveLength(1);
    }
    // A key this screen has no place for gets no field that would go nowhere.
    expect(needFields({ key: "contact.fax", label: "Fax" })).toBeNull();
    expect(needFields({ key: "contact.phone.mobile", label: "Mobile" })).toBeNull();
    expect(needFields({ key: "logo", label: "Logo" })).toBeNull();
  });

  it("adds nothing until there is something to add", () => {
    expect(needReady("contact.phone", {})).toBe(false);
    expect(needReady("contact.phone", { value: "  " })).toBe(false);
    expect(needReady("contact.phone", { value: "555 0100" })).toBe(true);
    expect(needReady("testimonial", { author: "J. Smith" })).toBe(false);
    expect(needReady("testimonial", { quote: "Great." })).toBe(true);
    expect(needReady("logo", { value: "x" })).toBe(false);
  });

  it("writes a filled extra into the same details the setup screen edits", () => {
    const d = emptyDetails();
    expect(applyNeed(d, "contact.phone", { value: " 555 0100 " })?.contact.phone).toBe("555 0100");
    expect(applyNeed(d, "event.date", { value: "Thursday, March 12" })?.event.date).toBe("Thursday, March 12");
    expect(applyNeed(d, "cta.url", { value: "legalsoft.com/call" })?.cta.url).toBe("legalsoft.com/call");
    expect(applyNeed(d, "price_line", { value: "From $12" })?.priceLine).toBe("From $12");
    expect(applyNeed(d, "testimonial", { quote: "Great.", author: "J. Smith", role: "" })?.testimonial)
      .toEqual({ quote: "Great.", author: "J. Smith", role: "" });
    expect(applyNeed(details({ finalCopy: "One" }), "final_copy", { value: "Two" })?.finalCopy).toBe("One\n\nTwo");
    // So the full facts go with the save — which replaces what the run holds.
    const next = applyNeed(details({ priceLine: "From $12" }), "contact.phone", { value: "555 0100" });
    expect(factsOf(next as PieceDetails, "brochure")).toEqual({ contact: { phone: "555 0100" }, price_line: "From $12" });
    expect(applyNeed(d, "logo", { value: "x" })).toBeNull();
    expect(applyNeed(d, "contact.fax", { value: "x" })).toBeNull();
    expect(d).toEqual(emptyDetails());
  });

  it("calls an extra added only when the reply's plan no longer lists it open", () => {
    expect(needGone(plan({ needs: [needs[1]] }), "contact.phone")).toBe(true);
    expect(needGone(plan({ needs: [{ ...needs[0], status: "filled" }] }), "contact.phone")).toBe(true);
    expect(needGone(plan({ needs }), "contact.phone")).toBe(false);
    expect(addedLine(3)).toBe("Added to page 3.");
    expect(addedLine(null)).toBe("Added.");
  });
});

describe("too long to fit — refused, marked, and nothing made", () => {
  const errors = [{ page_index: 1, slot_key: "heading", chars_over: 14 }, { page_index: 2, slot_key: "cards.0.bullets.1", chars_over: 3 }];
  const detail = "Some text is too long to fit on its page, even at the smallest readable size. Shorten the marked text and try again — nothing was changed.";

  it("reads the slots a save refused, by plan index and slot path", () => {
    expect(cannotFit(refusal(422, "text_cannot_fit", detail, { errors }))).toEqual(errors);
    // The same refusal one level down is read too.
    expect(cannotFit(new ApiError(detail, 422, { detail: { code: "text_cannot_fit", message: detail, errors } }))).toEqual(errors);
  });

  it("is no such refusal for any other rejection, or one that names no slot", () => {
    expect(cannotFit(refusal(409, "generation_in_progress", IN_PROGRESS, { errors }))).toBeNull();
    expect(cannotFit(refusal(422, "text_cannot_fit", detail))).toBeNull();
    expect(cannotFit(refusal(422, "text_cannot_fit", detail, { errors: [{ page: 1 }] }))).toBeNull();
    expect(cannotFit(new Error("text_cannot_fit"))).toBeNull();
    expect(cannotFit(dropped())).toBeNull();
  });

  it("says so under the slot, in the words for where it happened", () => {
    expect(fitSlotLine("brochure", 2, "make")).toBe("Too long to fit on page 2, even at the smallest size. Shorten it to make the brochure.");
    expect(fitSlotLine("flyer", 1, "make")).toBe("Too long to fit on page 1, even at the smallest size. Shorten it to make the flyer.");
    expect(fitSlotLine("brochure", 3, "need")).toBe("Too long to fit on page 3, even at the smallest size. Shorten it to add it.");
    expect(fitSlotLine("brochure", 2, "page")).toBe("Too long to fit on page 2, even at the smallest size. Shorten it, then update the page.");
    expect(fitSlotLine("brochure", null, "need")).toBe("Too long to fit, even at the smallest size. Shorten it to add it.");
  });

  it("names the pages beside the Make button", () => {
    expect(fitSummary([2])).toBe("Nothing was made. Shorten the marked text on page 2 first.");
    expect(fitSummary([2, 2])).toBe("Nothing was made. Shorten the marked text on page 2 first.");
    expect(fitSummary([4, 2])).toBe("Nothing was made. Shorten the marked text on pages 2 and 4 first.");
    expect(fitSummary([5, 2, 3])).toBe("Nothing was made. Shorten the marked text on pages 2, 3 and 5 first.");
    // A refusal for a page this screen cannot number still says nothing was made.
    expect(fitSummary([])).toBe("Nothing was made. Some of the text is too long to fit, even at the smallest size.");
  });
});

describe("a fact that cannot be used — refused, marked with the server's reason, and nothing made", () => {
  // Written by hand in the shape `_refuse_bad_fact_edits` answers with
  // (`app/routers/creative_agent.py`): the captured contract fixture has no
  // such reply. Each `message` is the slot's key, then the fact's own check.
  const errors = [
    { page_index: 3, slot_key: "contact.email", message: "contact.email: the contact email is not an email address" },
    { page_index: 1, slot_key: "cta.url", message: "cta.url: must be at most 200 characters" },
  ];
  const detail = "contact.email: the contact email is not an email address; cta.url: must be at most 200 characters.";
  const refused = (rows: unknown[] = errors) => refusal(422, "invalid_fact", detail, { errors: rows });
  const email = { page_index: 3, slot_key: "contact.email", why: "fact" as const, said: "The contact email is not an email address." };
  const link = { page_index: 1, slot_key: "cta.url", why: "fact" as const, said: "Must be at most 200 characters." };

  it("reads each slot the save refused, with the server's reason as a sentence", () => {
    // The field's own label says which detail it is, so the slot key the
    // server writes in front of the reason is not shown again.
    expect(invalidFacts(refused())).toEqual([email, link]);
    // The same refusal one level down is read too.
    expect(invalidFacts(new ApiError(detail, 422, { detail: { code: "invalid_fact", message: detail, errors } }))).toEqual([email, link]);
    // A reason that is already a sentence, or has no key in front, is shown as it is.
    expect(invalidFacts(refused([{ page_index: 2, slot_key: "price", message: "Write the price as it should be printed." }])))
      .toEqual([{ page_index: 2, slot_key: "price", why: "fact", said: "Write the price as it should be printed." }]);
    // Another slot's key in front is not this row's to strip.
    expect(invalidFacts(refused([{ page_index: 2, slot_key: "price", message: "event.date: not a date" }])))
      .toEqual([{ page_index: 2, slot_key: "price", why: "fact", said: "Event.date: not a date." }]);
    // A row that names a slot and gives no reason is still marked.
    expect(invalidFacts(refused([{ page_index: 2, slot_key: "price" }, { page_index: 2, slot_key: "event.date", message: "event.date: " }])))
      .toEqual([
        { page_index: 2, slot_key: "price", why: "fact", said: "This can't be used as written." },
        { page_index: 2, slot_key: "event.date", why: "fact", said: "This can't be used as written." },
      ]);
  });

  it("is no such refusal for any other rejection, or one that names no slot", () => {
    expect(invalidFacts(refusal(422, "text_cannot_fit", detail, { errors }))).toBeNull();
    expect(invalidFacts(refusal(409, "generation_in_progress", IN_PROGRESS, { errors }))).toBeNull();
    expect(invalidFacts(refusal(422, "invalid_fact", detail))).toBeNull();
    expect(invalidFacts(refused([{ page: 1, message: "contact.email: no" }]))).toBeNull();
    expect(invalidFacts(new Error("invalid_fact"))).toBeNull();
    expect(invalidFacts(dropped())).toBeNull();
    // With no slot to mark it is the failure it is, in the server's own words.
    expect(refusalSentence(refusal(422, "invalid_fact", detail), "fallback")).toBe(detail);
    // The fit refusal does not read it either: the two never cross.
    expect(cannotFit(refused())).toBeNull();
  });

  it("either refusal comes back as marks, each knowing which kind it is", () => {
    const fits = [{ page_index: 1, slot_key: "heading", chars_over: 14 }];
    expect(refusedSlots(refused())).toEqual([email, link]);
    expect(refusedSlots(refusal(422, "text_cannot_fit", "Too long.", { errors: fits })))
      .toEqual([{ page_index: 1, slot_key: "heading", why: "fit" }]);
    expect(fitMarks(fits)).toEqual([{ page_index: 1, slot_key: "heading", why: "fit" }]);
    expect(refusedSlots(plain(400, "There is no brochure plan to edit yet — plan first."))).toBeNull();
    expect(refusedSlots(dropped())).toBeNull();
  });

  it("says the server's reason under the slot, then what to do where it happened", () => {
    expect(markLine("brochure", 4, "make", email)).toBe("The contact email is not an email address. Fix it to make the brochure.");
    expect(markLine("flyer", 1, "make", link)).toBe("Must be at most 200 characters. Fix it to make the flyer.");
    expect(markLine("brochure", 4, "page", email)).toBe("The contact email is not an email address. Fix it, then update the page.");
    // Text that is too long keeps the words it always had.
    const fit = fitMarks([{ page_index: 1, slot_key: "heading" }])[0];
    expect(markLine("brochure", 2, "make", fit)).toBe(fitSlotLine("brochure", 2, "make"));
    expect(markLine("brochure", null, "page", fit)).toBe(fitSlotLine("brochure", null, "page"));
    // One page's marks, by the slot each sits under.
    expect([...markLines([email, link], "brochure", 4, "make")]).toEqual([
      ["contact.email", "The contact email is not an email address. Fix it to make the brochure."],
      ["cta.url", "Must be at most 200 characters. Fix it to make the brochure."],
    ]);
    expect(markLines([], "brochure", 4, "make").size).toBe(0);
  });

  it("names the pages beside the Make button, and never asks for a fact to be shortened", () => {
    expect(marksSummary([email], [4])).toBe("Nothing was made. Fix the marked text on page 4 first.");
    expect(marksSummary([email, link], [4, 2, 4])).toBe("Nothing was made. Fix the marked text on pages 2 and 4 first.");
    // A refusal for a page this screen cannot number still says nothing was made.
    expect(marksSummary([email], [])).toBe("Nothing was made. Some of the details can't be used as written.");
    // Text that is too long keeps its own summary.
    const fit = fitMarks([{ page_index: 1, slot_key: "heading" }]);
    expect(marksSummary(fit, [2])).toBe(fitSummary([2]));
    expect(marksSummary(fit, [])).toBe(fitSummary([]));
  });

  it("an Add refused over a fact points at the page the text was typed on, and marks it there", () => {
    // An extra travels as a fact and is checked as one, so `invalid_fact` on an
    // Add is about text already typed on a page: the mark goes there, and the
    // extra's row says where to look.
    expect(typedOnPages([email, link])).toEqual([email, link]);
    expect(addRefusedLine("brochure", [email], [4])).toBe("That couldn't be added. Fix the marked text on page 4 first.");
    expect(addRefusedLine("brochure", [email, link], [4, null])).toBe("That couldn't be added. Fix the marked text on page 4 first.");
    expect(addRefusedLine("brochure", [email], [null])).toBe("That couldn't be added. Some of the details can't be used as written.");
    // Text that is too long may be the extra itself: it stays on the extra's
    // row, in the words it always had, and no page is marked.
    const fit = fitMarks([{ page_index: 2, slot_key: "testimonial.quote" }]);
    expect(typedOnPages(fit)).toEqual([]);
    expect(addRefusedLine("brochure", fit, [3])).toBe(fitSlotLine("brochure", 3, "need"));
    expect(addRefusedLine("brochure", fit, [null])).toBe(fitSlotLine("brochure", null, "need"));
  });
});

/* --------------------------------- making --------------------------------- */

const makeApi = (over: Partial<MakeApi> = {}): MakeApi => ({
  // A save answers with the plan unapproved: an edited plan is approved again.
  save: vi.fn(async () => run({ plan_approved: false })),
  approve: vi.fn(async () => run({ plan_approved: true, state: "OUTPUT" })),
  generate: vi.fn(async () => done()),
  read: vi.fn(async () => generating()),
  ...over,
});

const SAVE = { pages: [{ index: 1, slots: [{ key: "heading", value: "New" }] }], facts: {}, paper_size: "letter" as const };
const order = (fn: unknown) => vi.mocked(fn as () => unknown).mock.invocationCallOrder[0];

describe("one press — save, approve, generate, and never the next step after a refusal", () => {
  it("saves, then approves, then generates, carrying the press id", async () => {
    const api = makeApi();
    const outcome = await makePiece(api, { run: run(), pressId: "press-1", save: SAVE });
    expect(outcome).toMatchObject({ kind: "attached", why: "answered" });
    expect(api.save).toHaveBeenCalledWith("c1", SAVE);
    expect(api.generate).toHaveBeenCalledWith("c1", "press-1");
    expect(order(api.save)).toBeLessThan(order(api.approve));
    expect(order(api.approve)).toBeLessThan(order(api.generate));
    expect(api.read).not.toHaveBeenCalled();
  });

  it("approves again after every save, even a plan that was approved before", async () => {
    // Saving clears the approval on the server: generating without approving
    // again would be refused.
    const api = makeApi();
    await makePiece(api, { run: run({ plan_approved: true }), pressId: "p", save: SAVE });
    expect(api.approve).toHaveBeenCalledTimes(1);
    expect(order(api.save)).toBeLessThan(order(api.approve));
  });

  it("skips the save for 'Try again', and the approval too when the plan is still approved", async () => {
    const api = makeApi();
    await makePiece(api, { run: failed(), pressId: "p", save: null });
    expect(api.save).not.toHaveBeenCalled();
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.generate).toHaveBeenCalledTimes(1);
  });

  it("approves first when 'Try again' meets a plan that is no longer approved", async () => {
    // An extra was added from "Back to the plan": that save cleared the approval.
    const api = makeApi();
    await makePiece(api, { run: run({ plan_approved: false, progress: { done: 1, total: 3, state: "failed" } }), pressId: "p", save: null });
    expect(api.save).not.toHaveBeenCalled();
    expect(api.approve).toHaveBeenCalledTimes(1);
    expect(order(api.approve)).toBeLessThan(order(api.generate));
  });

  it("sends no generate call when the save fails", async () => {
    const api = makeApi({ save: rejects(plain(400, "There is no brochure plan to edit yet — plan first.")) });
    expect(await makePiece(api, { run: run(), pressId: "p", save: SAVE }))
      .toEqual({ kind: "not_saved", reason: "There is no brochure plan to edit yet — plan first." });
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.generate).not.toHaveBeenCalled();
    expect(api.read).not.toHaveBeenCalled();
  });

  it("sends no generate call when the save says the text cannot fit", async () => {
    const errors = [{ page_index: 1, slot_key: "heading", chars_over: 9 }];
    const api = makeApi({ save: rejects(refusal(422, "text_cannot_fit", "Too long.", { errors })) });
    expect(await makePiece(api, { run: run(), pressId: "p", save: SAVE })).toEqual({ kind: "cannot_fit", fits: errors });
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("422 invalid_fact from the save: the marks with the server's reason, nothing approved, nothing made", async () => {
    const message = "contact.email: the contact email is not an email address";
    const errors = [{ page_index: 3, slot_key: "contact.email", message }];
    const api = makeApi({ save: rejects(refusal(422, "invalid_fact", `${message}.`, { errors })) });
    expect(await makePiece(api, { run: run(), pressId: "p", save: SAVE })).toEqual({
      kind: "fact_refused",
      marks: [{ page_index: 3, slot_key: "contact.email", why: "fact", said: "The contact email is not an email address." }],
    });
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.generate).not.toHaveBeenCalled();
    expect(api.read).not.toHaveBeenCalled();
  });

  it("sends no generate call when the approval is refused, and reports that request's own error", async () => {
    const api = makeApi({ approve: rejects(plain(400, "There is no plan to approve yet — plan first.")) });
    const outcome = await makePiece(api, { run: run(), pressId: "p", save: SAVE });
    expect(outcome).toMatchObject({ kind: "not_started", reason: "There is no plan to approve yet — plan first." });
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("attaches to the running generation when the save itself is told one is in progress", async () => {
    // The save waits while a generation runs. That is a generation to follow,
    // not a failure to offer the button after.
    const api = makeApi({ save: rejects(refusal(409, "generation_in_progress", IN_PROGRESS)), read: vi.fn(async () => generating(1)) });
    const outcome = await makePiece(api, { run: run(), pressId: "p", save: SAVE });
    expect(outcome).toMatchObject({ kind: "attached", why: "in_progress" });
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.generate).not.toHaveBeenCalled();
    expect(api.read).toHaveBeenCalledTimes(1);
  });

  it("reads the run exactly once after a rejected generate call, and never calls generate again", async () => {
    const api = makeApi({ generate: rejects(dropped()) });
    await makePiece(api, { run: run(), pressId: "p", save: SAVE });
    expect(api.generate).toHaveBeenCalledTimes(1);
    expect(api.read).toHaveBeenCalledTimes(1);
    expect(api.read).toHaveBeenCalledWith("c1");
  });
});

describe("after a rejected generate call — the server's state decides", () => {
  const press = (before: CreativeRun, over: Partial<PendingDecision> = {}): PendingDecision => ({
    before, pressId: "press-2", reason: "The request didn't finish.", inProgress: false, ...over,
  });
  const GENERIC = "Generation stopped partway because of an internal error, so this run will not finish — please try again.";

  it("dropped mid-run: stays on the making screen and keeps checking — the connection dropped, the run did not", async () => {
    const api = makeApi({ generate: rejects(dropped()), read: vi.fn(async () => generating(2)) });
    const outcome = await makePiece(api, { run: run(), pressId: "p", save: SAVE });
    expect(outcome).toMatchObject({ kind: "attached", why: "dropped" });
    if (outcome.kind !== "attached") throw new Error("unreachable");
    expect(screenFor("follow", outcome.run)).toBe("making");
    expect(keepChecking(screenFor("follow", outcome.run))).toBe(true);
    // ...and no phase can put the plan back while it is.
    expect(screenFor("plan", outcome.run)).toBe("making");
    // When a later check reports it finished, the result is up by itself.
    expect(screenFor("follow", done())).toBe("result");
  });

  it("409 generation_in_progress: attaches to the one running, and starts nothing", async () => {
    const api = makeApi({
      generate: rejects(refusal(409, "generation_in_progress", IN_PROGRESS, { progress: { state: "generating", done: 1, total: 3 } })),
      read: vi.fn(async () => generating(1)),
    });
    const outcome = await makePiece(api, { run: generating(), pressId: "p", save: null });
    expect(outcome).toMatchObject({ kind: "attached", why: "in_progress" });
    expect(api.generate).toHaveBeenCalledTimes(1);
    expect(COPY.making.stillRunning).toBe("It's still being made, so nothing new was started.");
  });

  it("422 text_cannot_fit from the generate call's own check: the marks, and nothing made", async () => {
    // The plan fit when it was saved; the check before generation says no.
    const errors = [{ page_index: 2, slot_key: "body", chars_over: 40 }];
    const api = makeApi({ generate: rejects(refusal(422, "text_cannot_fit", "Too long.", { errors })), read: vi.fn(async () => run({ plan_approved: true })) });
    expect(await makePiece(api, { run: run(), pressId: "p", save: SAVE })).toEqual({ kind: "cannot_fit", fits: errors });
    expect(api.generate).toHaveBeenCalledTimes(1);
    expect(api.read).toHaveBeenCalledTimes(1);
  });

  it("400: no generation exists, so the request's own sentence is the news", async () => {
    const skeleton = "This plan has no words on its pages yet — fill it in before making it.";
    const api = makeApi({ generate: rejects(plain(400, skeleton)), read: vi.fn(async () => run({ plan_approved: true })) });
    expect(await makePiece(api, { run: run(), pressId: "p", save: SAVE })).toMatchObject({ kind: "not_started", reason: skeleton });
    // Progress back at idle is not a generation either.
    const idle = makeApi({ generate: rejects(plain(400, skeleton)), read: vi.fn(async () => run({ progress: { done: 0, total: 0, state: "idle" } })) });
    expect(await makePiece(idle, { run: run(), pressId: "p", save: SAVE })).toMatchObject({ kind: "not_started", reason: skeleton });
  });

  it("500 after the run started: the run's own failure is shown as a failure", async () => {
    // A server error partway through. The run records it under this press.
    const after = run({ plan_approved: true, progress: { done: 1, total: 3, state: "failed", reason: GENERIC, press_id: "press-5", updated_at: BEAT } });
    const api = makeApi({ generate: rejects(plain(500, GENERIC)), read: vi.fn(async () => after) });
    const outcome = await makePiece(api, { run: run(), pressId: "press-5", save: SAVE });
    expect(outcome).toMatchObject({ kind: "attached", why: "finished" });
    if (outcome.kind !== "attached") throw new Error("unreachable");
    expect(screenFor("follow", outcome.run)).toBe("make_failed");
    expect(outcome.run.progress?.reason).toBe(GENERIC);
  });

  it("500 before anything started: a failure with the server's sentence, and no generation claimed", async () => {
    // A server bug before the run was taken (no owner, say). Nothing changed.
    const api = makeApi({ generate: rejects(plain(500, GENERIC)), read: vi.fn(async () => run({ plan_approved: true })) });
    expect(await makePiece(api, { run: run(), pressId: "p", save: SAVE })).toMatchObject({ kind: "not_started", reason: GENERIC });
  });

  it("503: the engine or the store is down, said in the server's words", async () => {
    const engine = "This server cannot make PDF files right now — its PDF engine is not installed. Nothing was generated.";
    const api = makeApi({ generate: rejects(plain(503, engine)), read: vi.fn(async () => run({ plan_approved: true })) });
    expect(await makePiece(api, { run: run(), pressId: "p", save: SAVE })).toMatchObject({ kind: "not_started", reason: engine });
    // A store fault after the pages were made is recorded on the run.
    const store = "The piece was made but its files could not be saved — file storage is unavailable. Your last saved version is unchanged. Please try again.";
    const recorded = run({ plan_approved: true, progress: { done: 3, total: 3, state: "failed", reason: store, press_id: "press-7" } });
    const lost = makeApi({ generate: rejects(plain(503, store)), read: vi.fn(async () => recorded) });
    const outcome = await makePiece(lost, { run: run(), pressId: "press-7", save: SAVE });
    expect(outcome).toMatchObject({ kind: "attached", why: "finished" });
  });

  it("done: shows the result this press produced", async () => {
    const mine = done({ progress: { done: 3, total: 3, state: "done", press_id: "p" } });
    const api = makeApi({ generate: rejects(dropped()), read: vi.fn(async () => mine) });
    const outcome = await makePiece(api, { run: run(), pressId: "p", save: SAVE });
    expect(outcome).toMatchObject({ kind: "attached", why: "finished" });
    if (outcome.kind !== "attached") throw new Error("unreachable");
    expect(screenFor("follow", outcome.run)).toBe("result");
  });

  it("an old failure still on the run is not this press's failure", () => {
    // "Try again" after a failure, refused before it started: the run reads
    // "failed" exactly as it did before the press.
    const before = failed("The image model refused the request.");
    const outcome = afterGenerateRejected(press(before, { reason: OFFLINE }), failed("The image model refused the request."));
    expect(outcome).toMatchObject({ kind: "not_started", reason: OFFLINE });
  });

  it("an old result still on the run is not the result of words that were never set", () => {
    const before = done();
    expect(afterGenerateRejected(press(before), done())).toMatchObject({ kind: "not_started" });
    // A new file is a new generation: its opaque ref changes when the file does.
    const remade = done({ artifacts: [{ ...pdf, ref: "aa11bb22cc33dd44" }] });
    expect(afterGenerateRejected(press(before), remade)).toMatchObject({ kind: "attached", why: "finished" });
    expect(generationMark(before)).not.toBe(generationMark(remade));
    expect(generationMark(before)).toBe(generationMark(done()));
  });

  it("the press id the backend echoes settles whose result it is", () => {
    const mine = done({ progress: { done: 3, total: 3, state: "done", press_id: "press-2" } });
    const earlier = done({ progress: { done: 3, total: 3, state: "done", press_id: "press-1" } });
    expect(afterGenerateRejected(press(run()), mine)).toMatchObject({ kind: "attached", why: "finished" });
    // Different from before, but named for another press: not this one's.
    expect(afterGenerateRejected(press(run()), earlier)).toMatchObject({ kind: "not_started" });
  });

  it("'already in progress' that has since ended is the piece, whoever started it", () => {
    expect(afterGenerateRejected(press(generating(), { inProgress: true }), done())).toMatchObject({ kind: "attached", why: "finished" });
    expect(afterGenerateRejected(press(done(), { inProgress: true }), done())).toMatchObject({ kind: "attached", why: "finished" });
  });

  it("cannot read the run either: decides nothing, stays on making, and settles at the next check that gets through", async () => {
    const api = makeApi({ generate: rejects(dropped()), read: rejects(dropped()) });
    const before = run({ plan_approved: true });
    const outcome = await makePiece(api, { run: before, pressId: "press-9", save: null });
    expect(outcome).toEqual({
      kind: "unknown",
      pending: { before, pressId: "press-9", reason: OFFLINE, inProgress: false },
    });
    expect(api.generate).toHaveBeenCalledTimes(1);
    if (outcome.kind !== "unknown") throw new Error("unreachable");
    // The press keeps the making screen up; no plan, no button.
    expect(screenFor("making", before)).toBe("making");
    expect(afterGenerateRejected(outcome.pending, generating(1))).toMatchObject({ kind: "attached", why: "dropped" });
    expect(afterGenerateRejected(outcome.pending, done({ progress: { done: 3, total: 3, state: "done", press_id: "press-9" } })))
      .toMatchObject({ kind: "attached", why: "finished" });
    expect(afterGenerateRejected(outcome.pending, before)).toMatchObject({ kind: "not_started", reason: OFFLINE });
  });
});

describe("one paid generation — the press gate", () => {
  it("admits one press and turns the second away until the first has settled", () => {
    const gate = new PressGate();
    const first = gate.begin();
    expect(first).toEqual(expect.any(String));
    // The id travels as `press_id`, which the backend accepts as this shape.
    expect(first).toMatch(/^[A-Za-z0-9._:-]+$/);
    expect((first as string).length).toBeLessThanOrEqual(100);
    expect(gate.busy).toBe(true);
    expect(gate.begin()).toBeNull();
    gate.end(first as string);
    expect(gate.busy).toBe(false);
    const second = gate.begin();
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
  });

  it("pressing Make twice quickly sends exactly one save, one approval and one generate", async () => {
    const gate = new PressGate();
    let release: (r: CreativeRun) => void = () => undefined;
    const api = makeApi({ generate: vi.fn(() => new Promise<CreativeRun>((resolve) => { release = resolve; })) });
    const work = (pressId: string) => makePiece(api, { run: run(), pressId, save: SAVE });
    const first = pressOnce(gate, work);
    const second = pressOnce(gate, work);
    expect(await second).toBeNull();
    await vi.waitFor(() => expect(api.generate).toHaveBeenCalledTimes(1));
    release(done());
    expect(await first).toMatchObject({ kind: "attached", why: "answered" });
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(api.approve).toHaveBeenCalledTimes(1);
    expect(api.generate).toHaveBeenCalledTimes(1);
    // Settled: the gate is free for a deliberate next press.
    expect(gate.busy).toBe(false);
  });

  it("releases the gate when the press throws, so a failure never locks the button for good", async () => {
    const gate = new PressGate();
    await expect(pressOnce(gate, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(gate.busy).toBe(false);
  });

  it("'Try again' and 'Make it again' while a run is going start nothing new", async () => {
    const api = makeApi({ generate: rejects(refusal(409, "generation_in_progress", IN_PROGRESS)), read: vi.fn(async () => generating(2)) });
    const gate = new PressGate();
    for (const from of [failed(), generating(1)]) {
      const outcome = await pressOnce(gate, (pressId) => makePiece(api, { run: from, pressId, save: null }), true);
      expect(outcome).toMatchObject({ kind: "attached", why: "in_progress" });
    }
    // One call per press, each refused by the server; neither press retried.
    expect(api.generate).toHaveBeenCalledTimes(2);
    expect(api.save).not.toHaveBeenCalled();
  });

  it("'Make it again' supersedes a press whose request never came back, and the old press knows", () => {
    const gate = new PressGate();
    const stuck = gate.begin() as string;
    const again = gate.begin(true) as string;
    expect(again).not.toBe(stuck);
    expect(gate.holds(again)).toBe(true);
    expect(gate.holds(stuck)).toBe(false);
    // The old press finishing must not free the gate under the new one.
    gate.end(stuck);
    expect(gate.busy).toBe(true);
    gate.end(again);
    expect(gate.busy).toBe(false);
  });
});

describe("an unanswered press and the status checks", () => {
  const open = (accepted: boolean, before: CreativeRun = run()) => ({ before, pressId: "press-3", accepted });

  it("lets the server take the screen as soon as a check shows it generating", () => {
    expect(checkShowsPress(open(false), generating())).toBe(true);
    expect(checkShowsPress(open(true), generating())).toBe(true);
  });

  it("ignores a terminal state left by an earlier attempt", () => {
    expect(checkShowsPress(open(true, failed()), failed())).toBe(false);
    expect(checkShowsPress(open(true, done()), done())).toBe(false);
    expect(checkShowsPress(open(true), run())).toBe(false);
    expect(checkShowsPress(open(true), run({ progress: { done: 0, total: 0, state: "idle" } }))).toBe(false);
  });

  it("leaves a finished run to the generate call until that call has been accepted", () => {
    expect(checkShowsPress(open(false), done())).toBe(false);
    expect(checkShowsPress(open(true), done())).toBe(true);
    expect(checkShowsPress(open(true), failed())).toBe(true);
  });

  it("knows a reply that names a generation's state from one that does not", () => {
    expect(hasKnownState(generating())).toBe(true);
    expect(hasKnownState(failed())).toBe(true);
    expect(hasKnownState(done())).toBe(true);
    expect(hasKnownState(run())).toBe(false);
    expect(hasKnownState(run({ progress: { done: 0, total: 0, state: "idle" } }))).toBe(false);
    expect(hasEnded(done())).toBe(true);
    expect(hasEnded(failed())).toBe(true);
    expect(hasEnded(generating())).toBe(false);
    expect(hasEnded(run())).toBe(false);
  });
});

describe("the clock — it may say 'still working'; only the server may say 'stopped'", () => {
  it("says planning is slow after 30 seconds", () => {
    expect(PLAN_SLOW_AFTER_MS).toBe(30_000);
    expect(planningSlow(29_999)).toBe(false);
    expect(planningSlow(30_000)).toBe(true);
  });

  it("says making is still working after 90 quiet seconds — and nothing stronger, however long it has been", () => {
    expect(MAKE_SLOW_AFTER_MS).toBe(90_000);
    expect(makingNotice(generating(), 0)).toBe("none");
    expect(makingNotice(generating(), 89_999)).toBe("none");
    expect(makingNotice(generating(), 90_000)).toBe("slow");
    // Five minutes, fifteen, an hour: a live generation is never called
    // stalled by this page's clock, so "Make it again" is never offered on it.
    for (const quiet of [300_000, 900_000, 3_600_000]) expect(makingNotice(generating(), quiet)).toBe("slow");
    expect(makingNotice(generating(1, 3, { stale: false }), 3_600_000)).toBe("slow");
  });

  it("offers 'Make it again' only when the server itself calls the run stale", () => {
    const stale = generating(1, 3, { stale: true });
    expect(isStale(stale)).toBe(true);
    expect(makingNotice(stale, 90_000)).toBe("stalled");
    // Absent — an older backend — is not stale, and neither is anything but true.
    expect(isStale(generating())).toBe(false);
    expect(isStale(generating(1, 3, { stale: false }))).toBe(false);
    expect(isStale(generating(1, 3, { stale: "true" as unknown as boolean }))).toBe(false);
    expect(isStale(null)).toBe(false);
    // Stale is about a run still marked generating: a finished one is not it.
    expect(isStale(done({ progress: { done: 3, total: 3, state: "done", stale: true } }))).toBe(false);
    // After "Keep waiting" the clock starts again, so the offer waits too.
    expect(makingNotice(stale, 0)).toBe("none");
    // The sentence names no number: how long "stale" takes is the server's.
    expect(COPY.making.stalled).toBe("No progress for a while. It may have stopped.");
    expect(COPY.making.stalled).not.toMatch(/\d/);
    expect(COPY.making.slow).toBe("Still working. This page is taking longer than usual.");
  });

  it("restarts the quiet clock when a page starts or lands, and not on a heartbeat alone", () => {
    const base = generating(1);
    expect(progressMark(base)).toBe(progressMark(generating(1)));
    expect(progressMark(base)).not.toBe(progressMark(generating(2)));
    const started = { ...base, pages: [{ index: 1, plan_index: 0, title: "", status: "making" }] };
    const landed = { ...base, pages: [{ index: 1, plan_index: 0, title: "", status: "making", preview_url: "/p/1.jpg" }] };
    expect(progressMark(base)).not.toBe(progressMark(started));
    expect(progressMark(started)).not.toBe(progressMark(landed));
    expect(progressMark(generating(1, 3, { updated_at: "10:00" }))).toBe(progressMark(generating(1, 3, { updated_at: "10:04" })));
    expect(progressMark(null)).toBe("");
  });

  it("checks every few seconds, and gives one check far less than a request's default wait", () => {
    expect(CHECK_EVERY_MS).toBe(3_000);
    expect(CHECK_TIMEOUT_MS).toBeLessThan(90_000);
    expect(UNREACHABLE_AFTER_CHECKS).toBe(2);
    expect(CLOCK_TICK_MS).toBeLessThanOrEqual(CHECK_EVERY_MS);
  });

  it("says the connection dropped while the run goes on, without calling it a failure", () => {
    expect(connectionNote({ dropped: false, failedChecks: 0 })).toBeNull();
    expect(connectionNote({ dropped: true, failedChecks: 0 })).toBe("dropped");
    expect(connectionNote({ dropped: true, failedChecks: 1 })).toBe("dropped");
    expect(connectionLine("brochure", "dropped"))
      .toBe("The connection dropped, but your brochure is still being made. Checking again every few seconds.");
    expect(connectionLine("flyer", null)).toBeNull();
  });

  it("says it cannot reach the server once the checks themselves are failing", () => {
    expect(connectionNote({ dropped: false, failedChecks: 1 })).toBeNull();
    expect(connectionNote({ dropped: false, failedChecks: 2 })).toBe("unreachable");
    // ...which outranks "checking again every few seconds".
    expect(connectionNote({ dropped: true, failedChecks: 3 })).toBe("unreachable");
    expect(connectionLine("flyer", "unreachable"))
      .toBe("Can't reach the server. Your flyer may still be being made. This page will catch up when the connection returns.");
  });
});

describe("pages while they are made — rendered pages, matched to the plan by `plan_index`", () => {
  /** While a generation runs: status only, previews land at the end. */
  const live: CreativeRunPage[] = [
    { index: 1, plan_index: 0, title: "Cover", status: "done", preview_url: null, flags: [] },
    { index: 2, plan_index: 1, title: "What we do", status: "making", preview_url: null, flags: [] },
    { index: 3, plan_index: 1, title: "What we do", status: "waiting", preview_url: null, flags: [] },
    { index: 4, plan_index: 2, title: "", status: "waiting", preview_url: null, flags: [] },
  ];

  it("draws one tile per rendered page, in order, each naming its plan page", () => {
    const tiles = pageTiles(run({ pages: live }));
    expect(tiles.map((t) => [t.pageNo, t.planIndex, t.status, t.title])).toEqual([
      [1, 0, "done", "Cover"],
      [2, 1, "making", "What we do"],
      // Copy that ran onto another page: a second rendered page, the same plan page.
      [3, 1, "waiting", "What we do"],
      // A row with no title takes its plan page's.
      [4, 2, "waiting", "Page title 2"],
    ]);
    expect(tiles).toHaveLength(4);
    expect(reviewPages(run().plan)).toHaveLength(3);
  });

  it("finds the editable plan page behind a rendered page, and both halves of a page that ran on", () => {
    const tiles = pageTiles(done({ pages: [...rows(2), { index: 3, plan_index: 1, title: "", status: "done", preview_url: "/p/3.jpg", flags: [] }, { index: 4, plan_index: 2, title: "", status: "done", preview_url: "/p/4.jpg", flags: [] }] }));
    const planPages = reviewPages(plan()) ?? [];
    const behind = tiles.map((t) => planPages.find((p) => p.index === t.planIndex)?.index);
    expect(behind).toEqual([0, 1, 1, 2]);
    // A row the backend did not match is not guessed at.
    expect(pageTiles(done({ pages: [{ index: 1, title: "", status: "done", preview_url: "/p/1.jpg" }] }))[0].planIndex).toBeNull();
  });

  it("says each tile's status, and 'Done' for a finished page whose preview has not landed", () => {
    const tiles = pageTiles(run({ pages: live }));
    expect(tiles.map(tileStatusLine)).toEqual(["Done", "Making…", "Waiting", "Waiting"]);
    // Once the preview is there the picture says it.
    expect(pageTiles(done()).map(tileStatusLine)).toEqual([null, null, null]);
  });

  it("claims nothing about pages before the run reports any", () => {
    const tiles = pageTiles(run());
    expect(tiles.map((t) => [t.pageNo, t.planIndex, t.status])).toEqual([[1, 0, null], [2, 1, null], [3, 2, null]]);
    expect(tiles.map(tileStatusLine)).toEqual([null, null, null]);
  });

  it("shows every plan page waiting between a press and the server's first word, not an earlier attempt's pages", () => {
    const tiles = pageTiles(done(), { fresh: true });
    expect(tiles.map((t) => [t.status, t.previewUrl])).toEqual([["waiting", null], ["waiting", null], ["waiting", null]]);
  });

  it("counts pages from the run's own progress — its total is rendered pages, not the plan's", () => {
    expect(progressLine("brochure", generating(2, 3))).toEqual({ line: "Page 2 of 3 done.", percent: 67 });
    expect(progressLine("brochure", generating(0, 3))).toEqual({ line: "Page 0 of 3 done.", percent: 0 });
    // Three plan pages, five rendered: the count is the run's.
    expect(progressLine("brochure", generating(4, 5))).toEqual({ line: "Page 4 of 5 done.", percent: 80 });
    expect(progressLine("brochure", generating(5, 5)).percent).toBe(100);
    // Nothing is counted before the run says anything, or from an earlier attempt.
    expect(progressLine("brochure", run())).toEqual({ line: null, percent: null });
    expect(progressLine("brochure", run({ progress: { done: 0, total: 0, state: "idle" } }))).toEqual({ line: null, percent: null });
    expect(progressLine("brochure", failed(), { fresh: true })).toEqual({ line: null, percent: null });
  });

  it("gives a one-page piece a sentence instead of a bar", () => {
    const flyer = (image_count?: number) =>
      run({ creative_type: "flyer", plan: plan({ slot_pages: [page(0)], image_count }), progress: { done: 0, total: 1, state: "generating" } });
    expect(progressLine("flyer", flyer(2))).toEqual({ line: "Generating 2 images and setting the words.", percent: null });
    expect(progressLine("flyer", flyer(1)).line).toBe("Generating 1 image and setting the words.");
    expect(progressLine("flyer", flyer(undefined)).line).toBe("Generating the images and setting the words.");
    expect(progressLine("flyer", flyer(0)).line).toBe("Setting the words.");
    expect(PIECE_TRAITS.flyer.onePage).toBe(true);
  });

  it("says what a failure left behind and what trying again costs", () => {
    expect(failedLine(failed())).toBe(
      "Your plan and your words are unchanged. 1 of 3 pages were made before it stopped. Trying again makes every page again and generates 2 images again.",
    );
    // No page count the run did not give, and no image count either.
    const vague = run({ plan: plan({ image_count: undefined }), progress: { done: 0, total: 0, state: "failed" } });
    expect(failedLine(vague)).toBe(
      "Your plan and your words are unchanged. Trying again makes every page again and generates the images again.",
    );
  });
});

/* --------------------------------- result --------------------------------- */

describe("the result — what it is, and what is not what it seems", () => {
  it("only puts a whole run where the run goes", () => {
    expect(isRunReply(done())).toBe(true);
    expect(isRunReply({ page: { index: 2 }, artifacts: [pdf] })).toBe(false);
    expect(isRunReply({ id: "c1", artifacts: [pdf] })).toBe(false);
    expect(isRunReply({ id: "c1", plan: null })).toBe(false);
    expect(isRunReply(null)).toBe(false);
    expect(isRunReply("ok")).toBe(false);
  });

  it("finds the PDF among the run's files", () => {
    expect(pdfOf(done())).toEqual(pdf);
    expect(pdfOf(done({ artifacts: [{ ...pdf, mime: "application/octet-stream" }] }))?.name).toBe("brochure.pdf");
    expect(pdfOf(done({ artifacts: [{ ...pdf, name: "cover.png", mime: "image/png" }] }))).toBeNull();
    expect(pdfOf(run())).toBeNull();
  });

  it("summarises the file from what the file says", () => {
    expect(fmtBytes(2_516_582)).toBe("2.4 MB");
    expect(resultSummary(done({ artifacts: [{ ...pdf, page_count: 5, paper_size: "letter" }] }))).toBe("5 pages · US Letter · PDF, 2.4 MB");
    expect(resultSummary(done({ artifacts: [{ ...pdf, page_count: 1, paper_size: "a4" }] }))).toBe("1 page · A4 · PDF, 2.4 MB");
    // Without the file's own count, the rendered pages are counted.
    expect(resultSummary(done())).toBe("3 pages · PDF, 2.4 MB");
    expect(resultSummary(done({ artifacts: [{ ...pdf, paper_size: "tabloid" }] }))).toBe("3 pages · PDF, 2.4 MB");
  });

  it("says each flag as a sentence, and an unknown one in the backend's words", () => {
    expect(flagText({ code: "stand_in_image", message: "x" })).toBe("Plain brand background. The photo wasn't generated.");
    expect(flagText({ code: "text_shrunk", message: "x" })).toBe("Text set smaller to fit.");
    expect(flagText({ code: "no_logo", message: "x" })).toBe("No logo. This brand's kit has none.");
    expect(flagText({ code: "low_contrast", message: " The heading is hard to read on this photo. " }))
      .toBe("The heading is hard to read on this photo.");
  });

  it("counts the pages on a stand-in background above the pages", () => {
    const flagged = (indexes: number[]) => pageTiles(done({
      pages: rows().map((row) => ({ ...row, flags: indexes.includes(row.index) ? [{ code: "stand_in_image", message: "" }] : [] })),
    }));
    expect(standInSummary(flagged([2, 3]))).toBe("2 of 3 pages use a plain brand background because their photo couldn't be generated.");
    expect(standInSummary(flagged([]))).toBeNull();
    expect(standInRetryLine("brochure")).toBe("To try those photos again, make the brochure again.");
    const onePage = pageTiles(done({ pages: [{ ...rows(1)[0], flags: [{ code: "stand_in_image", message: "" }] }] }));
    expect(standInSummary(onePage)).toBe("The page uses a plain brand background because its photo couldn't be generated.");
  });

  it("carries the backend's sentence when the file's photos are not all the model's — and only then", () => {
    expect(fileStandIn({ ...pdf, photos_ai: false, fallback_reason: "The image model was unavailable." })).toBe("The image model was unavailable.");
    expect(fileStandIn({ ...pdf, photos_ai: true })).toBeNull();
    // `ai: false` alone is about the words: copy the user wrote is not a stand-in.
    expect(fileStandIn({ ...pdf, ai: false, copy_source: "user", fallback_reason: "Built from your own words." })).toBeNull();
    expect(fileStandIn(pdf)).toBeNull();
    expect(fileStandIn(null)).toBeNull();
  });

  it("lists what was left out, with 'Add' only where a plan page has the empty slot", () => {
    const closing = page(2, { slots: [{ key: "contact.phone", label: "Phone", value: "" }, { key: "contact.email", label: "Email", value: "" }] });
    const r = done({
      plan: plan({
        slot_pages: [page(0), page(1), closing],
        left_out: [{ key: "points", label: "Points to list" }],
        needs: [
          { key: "contact.phone", label: "Phone", page_index: 2, slot_keys: ["contact.phone"], status: "open" },
          { key: "testimonial", label: "Client testimonial", page_index: null, slot_keys: [], status: "open" },
          { key: "contact.email", label: "Email", page_index: 9, slot_keys: ["contact.email"], status: "open" },
          { key: "price_line", label: "Price", page_index: 2, slot_keys: ["price"], status: "filled" },
        ],
      }),
    });
    const items = leftOutItems(r);
    expect(leftOutLine(items)).toBe("Left out because it wasn't supplied: Points to list, Phone, Client testimonial, Email.");
    expect(items.map((i) => [i.key, i.canAdd, i.pageIndex, i.slotKey])).toEqual([
      // Left out at the questions: it has no slot to go in.
      ["points", false, null, null],
      ["contact.phone", true, 2, "contact.phone"],
      ["testimonial", false, null, null],
      // A plan page that does not exist.
      ["contact.email", false, null, null],
    ]);
    // Said once, for anything with nowhere to go — a testimonial or not.
    expect(ownSectionLine("brochure", items)).toBe(
      "This needs its own section. To add it, go back to the plan and make the brochure again. That generates new photos.",
    );
    expect(ownSectionLine("brochure", items.filter((i) => i.canAdd))).toBeNull();
    expect(leftOutLine([])).toBeNull();
  });

  it("tells a page render refused for missing photos from one to try again", () => {
    const detail = "This page cannot be set again without generating a new image: an image from the last time this piece was made was not kept, or was never made. Make the whole piece again to edit single pages — that generates new images.";
    expect(photosMissing(refusal(409, "photos_missing", detail))).toBe(true);
    expect(photosMissing(refusal(409, "generation_in_progress", IN_PROGRESS))).toBe(false);
    expect(photosMissing(dropped())).toBe(false);
    // Said plainly: the photos are gone, and the piece has to be made again.
    expect(COPY.editPage.photosMissing("brochure")).toBe(
      "The photos from the last time this brochure was made are no longer available, so a single page can't be set again. To change its words, go back to the plan and make the brochure again. That generates new photos.",
    );
    // The same call's other refusals keep their own meaning.
    expect(cannotFit(refusal(422, "text_cannot_fit", "Too long.", { errors: [{ page_index: 1, slot_key: "heading", chars_over: 2 }] }))).toHaveLength(1);
  });
});

/* ---------------------------------- links --------------------------------- */

describe("links from supplied text — a web address, an email, a phone number, or plain text", () => {
  it("allows only http, https, mailto and tel", () => {
    expect([...LINK_SCHEMES]).toEqual(["https:", "http:", "mailto:", "tel:"]);
    expect(safeLinkHref("https://legalsoft.com/call")).toBe("https://legalsoft.com/call");
    expect(safeLinkHref("  http://legalsoft.com  ")).toBe("http://legalsoft.com/");
    expect(safeLinkHref("mailto:hello@legalsoft.com")).toBe("mailto:hello@legalsoft.com");
    expect(safeLinkHref("tel:+15550100")).toBe("tel:+15550100");
    expect(safeLinkHref("HTTPS://LEGALSOFT.COM")).toBe("https://legalsoft.com/");
  });

  it("draws anything else as plain text", () => {
    for (const bad of [
      "javascript:alert(1)", "JavaScript:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)",
      "java\nscript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)",
      "file:///etc/passwd", "blob:https://legalsoft.com/1", "ftp://legalsoft.com", "ws://legalsoft.com",
    ]) {
      expect(safeLinkHref(bad)).toBeNull();
    }
  });

  it("never guesses a scheme for text that has none", () => {
    // A bare domain, an address or a number as typed is text, not a destination.
    for (const text of ["legalsoft.com", "www.legalsoft.com/call", "//evil.example", "hello@legalsoft.com", "555 0100", "/api/creative/runs", "", "   "]) {
      expect(safeLinkHref(text)).toBeNull();
    }
    expect(safeLinkHref(null)).toBeNull();
    expect(safeLinkHref(42)).toBeNull();
    expect(safeLinkHref({ href: "https://legalsoft.com" })).toBeNull();
  });
});

/* --------------------------------- wiring --------------------------------- */

/** The decisions above are only promises if the screens are wired to them, and
 *  vitest here runs without a DOM. These read the source the way
 *  `components/hub/format.test.ts` pins `useHeadline`: each is one line of
 *  wiring whose removal would silently undo a promise. */
describe("the screens are wired to these decisions", () => {
  const source = (...path: string[]) => readFileSync(join(__dirname, "..", "..", ...path), "utf8");
  const host = source("console", "CreativeAgent.tsx");
  const studio = source("console", "gd2", "GraphicsStudioV2.tsx");
  // Everything from the brochure and flyer banner down is that journey's.
  const pieceFlow = host.slice(host.indexOf("Brochure · flyer"));
  const journey: Record<string, string> = {
    "CreativeAgent.tsx (brochure · flyer)": pieceFlow,
    "DetailsSection.tsx": source("console", "creative", "DetailsSection.tsx"),
    "NeedsList.tsx": source("console", "creative", "NeedsList.tsx"),
    "PageCopyEditor.tsx": source("console", "creative", "PageCopyEditor.tsx"),
    "PagePreviewGrid.tsx": source("console", "creative", "PagePreviewGrid.tsx"),
    "QuestionsList.tsx": source("console", "creative", "QuestionsList.tsx"),
  };

  it("opens the workspace from a chip without a brief, instead of filing a run", () => {
    const home = source("hub", "panels", "HomeView.tsx");
    expect(home).toContain("onClick={() => (j.brief ? onBrief(agent.id) : onOpen(agent.id, j.section))}");
    expect(home).toMatch(/if \(slug\) openWork\(slug, "", section \|\| ""\);/);
  });

  it("opens a Ctrl K section by its id, and the route's flow in the studio", () => {
    expect(source("hub", "Palette.tsx")).toContain('run: () => onOpenWork(w.slug, "", s.id),');
    const panel = source("hub", "PanelSwitch.tsx");
    expect(panel).toContain("startType={startTypeFromRoute(route.work)}");
    expect(panel).toContain('onStartType={(type) => openWork("art", "", type ?? "")}');
  });

  it("files nothing from the brief dialog's brochure and flyer links, and hands the brief over", () => {
    const dialog = source("hub", "BriefDialog.tsx");
    expect(COPY.briefDialog.hint).toBe("This starts a social creative. Making a brochure or a flyer? Start it here:");
    expect(dialog).toContain("{COPY.briefDialog.hint}");
    expect(dialog).toMatch(/const startPiece = useCallback\(\(type: PieceType\) => \{[\s\S]{0,160}handBrief\(text\);\s*onClose\(\);\s*onOpenWork\("art", "", type\);/);
    expect(studio).toMatch(/const handed = takeBrief\(\);\s*if \(handed\) setBrief\(/);
  });

  it("shares one brief between the studio and the setup screen", () => {
    // The studio owns it and hands it down; the flow host keeps none of its own.
    expect(studio).toContain("brief={brief}");
    expect(studio).toContain("onBriefChange={setBrief}");
    expect(host).not.toMatch(/\[brief, setBrief\] = useState/);
    expect(pieceFlow).toMatch(/value=\{brief\}[\s\S]{0,400}onBriefChange\(e\.target\.value\);/);
  });

  it("shows every type as a button, and no longer sends anything to 'the Creative Agent'", () => {
    expect(COPY.studio.typeLabel).toBe("What are you making?");
    expect(COPY.studio.social).toBe("Social post");
    expect(COPY.studio.socialNote).toBe("Social post: a PNG you build in four steps.");
    expect(COPY.studio.typesFailed).toBe("Other creative types didn't load.");
    expect(COPY.tryAgain).toBe("Try again");
    expect(studio).toMatch(/typeRow\(creaTypes\)\.map\(/);
    expect(studio).toContain("{COPY.studio.typesFailed}");
    expect(studio).not.toContain('id="gd2type"');
    expect(studio).not.toContain("Open the Creative Agent");
  });

  it("makes none of the claims the studio could not support, and stamps this build", () => {
    for (const claim of ["in seconds", "under 30 seconds", "100% on-brand", "10,000+", "Blazing fast", "Loved by creators"]) {
      expect(studio).not.toContain(claim);
    }
    expect(studio).toContain("Built from your brand kit.");
    expect(studio).toMatch(/Describe your idea in plain words\.[\s\S]{0,80}The studio drafts the design, the copy and the visuals, and you approve each step\./);
    expect(studio).not.toContain('STUDIO_BUILD = "2026-07-14.7"');
    expect(studio).toMatch(/const STUDIO_BUILD = "2026-12-\d\d\.\d+";/);
  });

  it("keeps the details closed until asked, and asks for nothing the setup removed", () => {
    expect(journey["DetailsSection.tsx"]).toContain("const [open, setOpen] = useState(false);");
    for (const gone of ["Autonomous", "Section count", "Regenerate", "AutonomousWarning", "creativeAutonomous"]) {
      expect(pieceFlow).not.toContain(gone);
    }
  });

  it("can only reach the generate call through one gated press", () => {
    // In the brochure and flyer journey the generate call is named once — as
    // a member of the API `makePiece` is handed — and that API is used once,
    // inside the press gate.
    expect(pieceFlow.match(/creativeGenerate/g)).toHaveLength(1);
    expect(pieceFlow).toMatch(/generate: creativeGenerate,/);
    expect(pieceFlow.match(/MAKE_API/g)).toHaveLength(2);
    expect(pieceFlow).toMatch(/void pressOnce\(\s*gate\.current,\s*async \(pressId\) => \{[\s\S]{0,1600}await makePiece\(MAKE_API, \{ run: before, pressId, save \}\);/);
    // ...and the making screen is up before that await: the press sets the
    // phase first.
    expect(pieceFlow).toMatch(/async \(pressId\) => \{[\s\S]{0,400}setPhase\("making"\);[\s\S]{0,1400}await makePiece\(/);
    // Planning and answering are handed an API with no generate in it.
    expect(pieceFlow).toMatch(/const PLAN_API: PlanApi = \{\s*create: creativeCreate,\s*intent: creativeIntent,\s*plan: creativePlan,\s*answer: creativeAnswer,\s*\};/);
  });

  it("sends answers through the one answers call, with or without leave to plan around gaps", () => {
    expect(pieceFlow.match(/answerPiece\(/g)).toHaveLength(1);
    expect(pieceFlow).toMatch(/onClick=\{\(\) => void sendAnswers\(false\)\}[\s\S]{0,400}onClick=\{\(\) => void sendAnswers\(true\)\}/);
    // Nothing answered is said on the screen, not sent.
    expect(pieceFlow).toMatch(/if \(!proceedWithGaps && !open\.some\(\(q\) => isAnswered\(answers, q\)\)\) \{\s*setAnswerProblem\(COPY\.questions\.nothingAnswered\);/);
  });

  it("offers only the person's own copy for pasting, and draws the agent's dropped lines apart", () => {
    expect(pieceFlow).toContain("const unplaced = copyNotPlaced(plan);");
    expect(pieceFlow).toContain("const dropped = agentDropped(plan);");
    // The paste hint is said once, in the block that lists `unplaced` — and
    // that block knows nothing of what the agent dropped.
    expect(pieceFlow.match(/COPY\.plan\.unplacedHint/g)).toHaveLength(1);
    const banner = /\{unplaced\.length > 0 \? \([\s\S]*?COPY\.plan\.unplacedHint[\s\S]*?\) : null\}/.exec(pieceFlow)?.[0] ?? "";
    expect(banner).toContain("unplacedLine(unplaced.length)");
    expect(banner).not.toContain("dropped");
    // The dropped lines get their own folded row, under their own line.
    expect(pieceFlow).toMatch(/\{dropped\.length > 0 \? \([\s\S]{0,300}label=\{COPY\.plan\.agentDropped\(dropped\.length\)\}/);
  });

  it("a refused slot — too long, or a fact that cannot be used — goes back to the plan with its typed text and its mark", () => {
    // Both refusals settle the same way: the press is over, the plan is back
    // up with the marks, and nothing between here and there touches the edits.
    expect(pieceFlow).toMatch(/case "cannot_fit":\s*case "fact_refused":\s*press\.current = null;\s*setFresh\(false\);\s*setMarks\(outcome\.kind === "cannot_fit" \? fitMarks\(outcome\.fits\) : outcome\.marks\);\s*setMarkFocus\(\(n\) => n \+ 1\);\s*setPhase\("plan"\);\s*return;/);
    // Each page's editor is handed the sentence for each of its marked slots,
    // on the plan review and on the one page open on the result.
    expect(pieceFlow).toContain('const pageMarks = markLines(marks.filter((mark) => mark.page_index === page.index), type, pageNo, "make");');
    expect(pieceFlow).toContain("marks={pageMarks}");
    expect(pieceFlow).toContain('const openMarks = markLines(pageUpdate.kind === "refused" ? pageUpdate.marks : [], type, openNo, "page");');
    expect(pieceFlow).toContain("marks={openMarks}");
    // The Add and the page update read either refusal; neither reads only one.
    expect(pieceFlow.match(/refusedSlots\(e\)/g)).toHaveLength(2);
    expect(pieceFlow).not.toContain("cannotFit(");
    // A mark clears when its own text changes, and only then.
    expect(pieceFlow).toContain("setMarks((m) => m.filter((x) => !(x.page_index === pageIndex && x.slot_key === slotKey)));");
    // The field itself is flagged, and the sentence is tied to it — text, not colour alone.
    const editor = journey["PageCopyEditor.tsx"];
    expect(editor).toContain("const refused = marks?.get(slot.key);");
    expect(editor).toContain('"aria-invalid": !!refused || undefined,');
    expect(editor).toContain("{refused ? <span className=\"crea-slot__note\" id={`${id}-mark`}>{refused}</span> : null}");
  });

  it("offers 'Make it again' only inside the notice the server's stale flag raises", () => {
    expect(pieceFlow.match(/COPY\.making\.makeAgain/g)).toHaveLength(1);
    expect(pieceFlow).toMatch(/\{notice === "stalled" \? \([\s\S]{0,700}COPY\.making\.makeAgain/);
    expect(pieceFlow).toContain('const notice = screen === "making" ? makingNotice(run, now - quietSince) : "none";');
  });

  it("checks status for as long as the making screen is up, not for as long as a request lives", () => {
    expect(pieceFlow).toContain("const checking = keepChecking(screen) && runId !== null;");
    expect(pieceFlow).toMatch(/\}, \[checking, runId, session\]\);/);
  });

  it("draws no link from supplied text except through the scheme check", () => {
    for (const [name, text] of Object.entries(journey)) {
      // No anchor at all today; one added later has to take its address from
      // `safeLinkHref`, which is the only place a scheme is allowed.
      const anchors = text.match(/<a\s[^>]*href=\{[^}]*\}/g) ?? [];
      for (const anchor of anchors) expect(`${name}: ${anchor}`).toContain("safeLinkHref(");
      expect(`${name}: ${/dangerouslySetInnerHTML|window\.open\(|location\.(href|assign|replace)/.exec(text)?.[0] ?? "clean"}`).toBe(`${name}: clean`);
    }
    // The one address set in code is the PDF fetched with the session's own
    // token, as an object URL — never text someone supplied.
    expect(pieceFlow.match(/\.href = /g)).toHaveLength(1);
    expect(pieceFlow).toMatch(/const url = await creativeArtifactBlob\(pdf\.url\);\s*const a = document\.createElement\("a"\);\s*a\.href = url;/);
    // A preview address is only used as it is when it is a web address.
    expect(journey["PagePreviewGrid.tsx"]).toContain("const direct = /^https?:\\/\\//i.test(art.url);");
  });
});

/** The owner's rule: nothing hardcoded in the components to make things work.
 *  Words, wire codes and numbers live in `creativeCopy.ts` (and the sentences
 *  with logic in them in `creativeFlow.ts`); a component names them. */
describe("the components hold no words, wire codes or numbers of their own", () => {
  const source = (...path: string[]) => readFileSync(join(__dirname, "..", "..", ...path), "utf8");
  const host = source("console", "CreativeAgent.tsx");
  const files: Record<string, string> = {
    "CreativeAgent.tsx (brochure · flyer)": host.slice(host.indexOf("Brochure · flyer")),
    "DetailsSection.tsx": source("console", "creative", "DetailsSection.tsx"),
    "NeedsList.tsx": source("console", "creative", "NeedsList.tsx"),
    "PageCopyEditor.tsx": source("console", "creative", "PageCopyEditor.tsx"),
    "PagePreviewGrid.tsx": source("console", "creative", "PagePreviewGrid.tsx"),
    "QuestionsList.tsx": source("console", "creative", "QuestionsList.tsx"),
  };
  /** Comments explain; they are not what the screen shows. */
  const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it("draws no sentence that is not named in the copy module", () => {
    for (const [name, text] of Object.entries(files)) {
      // A JSX text node with a letter in it: `>Some words</`.
      const literal = />[^<>{}]*[A-Za-z][^<>{}]*<\//.exec(code(text));
      expect(`${name}: ${literal?.[0] ?? "none"}`).toBe(`${name}: none`);
      // ...or a quoted sentence handed to an attribute or a toast.
      const quoted = /(?:aria-label|placeholder|title|alt)="[^"{]*[A-Za-z]/.exec(code(text));
      expect(`${name}: ${quoted?.[0] ?? "none"}`).toBe(`${name}: none`);
    }
  });

  it("compares against no backend code it typed out itself", () => {
    const wire = [
      PROGRESS.generating, REFUSAL.cannotFit, REFUSAL.invalidFact, REFUSAL.inProgress, REFUSAL.photosMissing,
      REFUSAL.notEnough, RUN_AWAITING_ANSWERS, "needs_input", "stand_in_image", "text_shrunk", "no_logo", "brand_background",
      "exact_only", "application/pdf", "page_render",
    ];
    for (const [name, text] of Object.entries(files)) {
      for (const word of wire) expect(`${name}: ${code(text).includes(`"${word}"`) ? word : "clean"}`).toBe(`${name}: clean`);
    }
  });

  it("carries no timing, limit or size as a bare number", () => {
    for (const [name, text] of Object.entries(files)) {
      const number = /(?<![\w.#-])\d{3,}(?![\w%])/.exec(code(text));
      expect(`${name}: ${number?.[0] ?? "none"}`).toBe(`${name}: none`);
      expect(`${name}: ${/rows=\{\d/.exec(code(text))?.[0] ?? "none"}`).toBe(`${name}: none`);
    }
  });

  it("never branches on a piece's name where a trait says the same thing", () => {
    for (const [name, text] of Object.entries(files)) {
      const branch = /type === "(?:brochure|flyer)"|=== "(?:letter|a4)"/.exec(code(text));
      expect(`${name}: ${branch?.[0] ?? "none"}`).toBe(`${name}: none`);
    }
  });
});

/* ------------------------------- leave guard ------------------------------ */

describe("leave guard — warn only when something cannot be got back", () => {
  const state = (over: Partial<Parameters<typeof warnOnUnload>[0]>) =>
    ({ screen: "setup" as const, answersTyped: false, planEdited: false, downloaded: false, ...over });

  it("warns the browser while planning and while making", () => {
    expect(warnOnUnload(state({ screen: "planning" }))).toBe(true);
    expect(warnOnUnload(state({ screen: "making" }))).toBe(true);
  });

  it("warns on the questions once answers have been typed", () => {
    expect(warnOnUnload(state({ screen: "questions" }))).toBe(false);
    expect(warnOnUnload(state({ screen: "questions", answersTyped: true }))).toBe(true);
  });

  it("warns on a plan only once it carries the person's own edits", () => {
    expect(warnOnUnload(state({ screen: "plan" }))).toBe(false);
    expect(warnOnUnload(state({ screen: "plan", planEdited: true }))).toBe(true);
  });

  it("warns on a result until it has been downloaded, and again after a later change", () => {
    expect(warnOnUnload(state({ screen: "result" }))).toBe(true);
    expect(warnOnUnload(state({ screen: "result", downloaded: true }))).toBe(false);
  });

  it("does not warn where nothing would be lost", () => {
    expect(warnOnUnload(state({ screen: "setup", planEdited: true, answersTyped: true }))).toBe(false);
    expect(warnOnUnload(state({ screen: "plan_failed" }))).toBe(false);
    expect(warnOnUnload(state({ screen: "make_failed", planEdited: true }))).toBe(false);
  });

  it("asks before leaving a result in the app, in the piece's own word", () => {
    expect(leaveConfirm("brochure", state({ screen: "result" })))
      .toBe("Leave this brochure? It can't be reopened once you leave. Download it first if you want to keep it.");
    expect(leaveConfirm("flyer", state({ screen: "result" })))
      .toBe("Leave this flyer? It can't be reopened once you leave. Download it first if you want to keep it.");
  });

  it("does not ask once it is downloaded, or on any other screen", () => {
    expect(leaveConfirm("brochure", state({ screen: "result", downloaded: true }))).toBeNull();
    expect(leaveConfirm("brochure", state({ screen: "plan", planEdited: true }))).toBeNull();
    expect(leaveConfirm("brochure", state({ screen: "making" }))).toBeNull();
  });
});

/* ------------------------- the backend's real replies ------------------------- */

/** Replies the backend really sent, captured by its contract test (see the
 *  fixture's `_about`) — not fixtures written to look like them. Each block
 *  runs the screens' decisions against one journey step, so a key the backend
 *  renames, retypes or stops sending fails here, beside the decision it breaks. */
describe("the backend's own replies — every decision run against what it really sends", () => {
  type Captured = { status: number; body: unknown };
  const fixture = JSON.parse(readFileSync(join(__dirname, "creativeContract.fixture.json"), "utf8")) as {
    replies: Record<string, Captured>;
  };
  const reply = (name: string): Captured => {
    const found = fixture.replies[name];
    if (!found) throw new Error(`no captured reply named ${name}`);
    return found;
  };
  const runOf = (name: string): CreativeRun => {
    const found = reply(name);
    expect(found.status, name).toBe(200);
    expect(isRunReply(found.body), name).toBe(true);
    return found.body as CreativeRun;
  };
  /** A refusal as `lib/api.ts` builds it from the reply (`readErrorReply`). */
  const refusalOf = (name: string): ApiError => {
    const found = reply(name);
    const body = found.body as Record<string, unknown>;
    return new ApiError(typeof body.detail === "string" ? body.detail : "Request failed", found.status, body);
  };
  const KNOWN_STATES = ["INTENT", "STRATEGY", "LAYOUT", "OUTPUT", "DONE", RUN_AWAITING_ANSWERS];

  it("every run reply is a whole run, in a state and a progress state the screens know", () => {
    const runs = Object.entries(fixture.replies).filter(([, r]) => r.status === 200 && isRunReply(r.body));
    expect(runs.length).toBeGreaterThanOrEqual(12);
    for (const [name, r] of runs) {
      const body = r.body as CreativeRun;
      expect(KNOWN_STATES, name).toContain(body.state);
      if (body.progress) expect(Object.values(PROGRESS), name).toContain(body.progress.state);
      if (body.plan) expect(reviewPages(body.plan), name).not.toBeNull();
    }
  });

  it("the type list: brochure and flyer offered, their paper sizes and default read as sent", () => {
    const types = reply("types").body as CreativeTypesReply;
    expect(paperSizesOf(types)).toEqual(["letter", "a4"]);
    expect(defaultPaperSize(types)).toBe("letter");
    expect(switchedOff("flyer", types)).toBeNull();          // captured with the flyer switched on
    expect(typeRow(types.types).map((t) => t.key)).toEqual(expect.arrayContaining(["brochure", "flyer"]));
  });

  it("a thin brief: the questions screen, at most five questions, and no page text", async () => {
    const outcome = await planPiece(
      planApi({ create: vi.fn(async () => runOf("create")), plan: vi.fn(async () => runOf("plan_questions")) }),
      planInput({ brief: "Make a brochure for Northwind." }),
    );
    if (outcome.kind !== "questions") throw new Error(`expected questions, got ${outcome.kind}`);
    expect(screenFor("plan", outcome.run)).toBe("questions");
    expect(questionsMode(outcome.run)).toBe("first");
    const open = openQuestions(outcome.run);
    expect(open.length).toBeGreaterThan(0);
    expect(open.length).toBeLessThanOrEqual(5);
    for (const q of open) expect(fieldKind(q)).not.toBe("text");   // the backend sends each question's kind
    expect(reviewPages(outcome.run.plan)).toBeNull();
    expect(pageTiles(outcome.run)).toEqual([]);
  });

  it("answers: a second round shows only what is still open, then the plan with what was left out", async () => {
    const first = runOf("plan_questions");
    const again = await answerPiece(planApi({ answer: vi.fn(async () => runOf("answers_questions_again")) }), {
      run: first, answers: { message: "Northwind repairs office printers for small firms" }, proceedWithGaps: false,
    });
    if (again.kind !== "questions") throw new Error(`expected questions, got ${again.kind}`);
    expect(askedAgain(again.run)).toBe(true);
    expect(questionsMode(again.run)).toBe("again");
    const firstKeys = openQuestions(first).map((q) => q.key);
    const openKeys = openQuestions(again.run).map((q) => q.key);
    expect(openKeys).not.toContain("message");
    expect(openKeys.every((k) => firstKeys.includes(k))).toBe(true);

    const planned = await answerPiece(planApi({ answer: vi.fn(async () => runOf("answers_plan_ready")) }), {
      run: again.run, answers: { points: ["same-day repairs", "service contracts"] }, proceedWithGaps: false,
    });
    if (planned.kind !== "plan") throw new Error(`expected a plan, got ${planned.kind}`);
    expect(screenFor("plan", planned.run)).toBe("plan");
    const left = leftOutRows(planned.run.plan);
    expect(left.map((r) => r.key)).toEqual(["cta.label"]);
    expect(planLeftOutLine("brochure", left)).toContain(left[0].label);
    expect(leftOutItems(planned.run).map((i) => i.key)).toContain("cta.label");
  });

  it("never shows a line the agent invented, and the planner dropped, as the person's own copy", () => {
    // Backend contract (`creative/types.py`): `dropped_copy` holds the AGENT's
    // lines that could not be traced to anything the person gave — repaired
    // once, then dropped. The review's "not placed" banner says "parts of your
    // supplied copy … Paste each into the page where it belongs": listing an
    // invented claim there invites the person to print it.
    const planned = runOf("answers_plan_ready");
    const dropped = planned.plan?.dropped_copy ?? [];
    expect(dropped).toEqual(["Free toner for life"]);
    const given = JSON.stringify([planned.brief, planned.intent, (planned as unknown as { facts?: unknown }).facts])
      .toLowerCase();
    for (const line of dropped) expect(given).not.toContain(line.toLowerCase());
    for (const line of dropped) expect(copyNotPlaced(planned.plan)).not.toContain(line);
  });

  it("not enough material: the refusal's question becomes the screen, and the stored run agrees", async () => {
    const created = runOf("create");
    const outcome = await planPiece(
      planApi({ create: vi.fn(async () => created), plan: rejects(refusalOf("error_not_enough_material")) }),
      planInput(),
    );
    if (outcome.kind !== "not_enough") throw new Error(`expected not_enough, got ${outcome.kind}`);
    const sent = (reply("error_not_enough_material").body as { questions: CreativeQuestion[] }).questions;
    expect(outcome.questions.map((q) => q.key)).toEqual(sent.map((q) => q.key));
    expect(notEnoughMaterial(outcome.run)).toBe(true);
    expect(screenFor("plan", outcome.run)).toBe("questions");
    const stored = runOf("run_not_enough_material");
    expect(notEnoughMaterial(stored)).toBe(true);
    expect(screenFor("plan", stored)).toBe("questions");
    expect(openQuestions(stored).map((q) => q.key)).toEqual(sent.map((q) => q.key));
  });

  it("the plan review: every page with its words, the paid images as the backend counts them, supplied facts tagged as the person's", () => {
    const planned = runOf("plan_ready");
    const pages = reviewPages(planned.plan);
    if (!pages || !planned.plan) throw new Error("the plan carries no slot pages");
    expect(pages.length).toBe(planned.plan.slot_pages?.length);
    expect(pages[0].index).toBe(0);
    expect(planHeading(pages.length)).toBe(`The plan: ${pages.length} pages`);
    const imageCount = planned.plan.image_count;
    if (typeof imageCount !== "number") throw new Error("the plan carries no image count");
    expect(costLine("brochure", imageCount)).toBe(
      `Making it generates ${imagesPhrase(imageCount)} for the whole brochure. This is the paid step.`);
    const contact = pages[pages.length - 1].slots.filter((s) => s.key.startsWith("contact.") && s.value);
    expect(contact.length).toBeGreaterThan(0);
    for (const slot of contact) expect(slotTag(slot, slot.value)).toBe(COPY.plan.tag.user);
    for (const p of pages) expect(pictureLine(p.image)).not.toBeNull();
    expect(sourceLine(planned.plan.source)).toBe(COPY.plan.source.llm);
  });

  it("one press: the captured save, approve and generate replies attach the screen to the made piece", async () => {
    const api = makeApi({
      save: vi.fn(async () => runOf("save")),
      approve: vi.fn(async () => runOf("approve")),
      generate: vi.fn(async () => runOf("generate")),
    });
    const outcome = await makePiece(api, { run: runOf("plan_ready"), pressId: "press-1", save: SAVE });
    if (outcome.kind !== "attached") throw new Error(`expected attached, got ${outcome.kind}`);
    expect(outcome.why).toBe("answered");
    expect(runOf("save").plan_approved).toBe(false);          // a saved plan is approved again
    expect(api.approve).toHaveBeenCalledTimes(1);
    expect(outcome.run.progress?.press_id).toBe("press-1");
    expect(screenFor("follow", outcome.run)).toBe("result");
    expect(hasEnded(outcome.run)).toBe(true);
  });

  it("a second press while one is making: the 409 attaches to the running generation, never a second one", async () => {
    const api = makeApi({
      generate: rejects(refusalOf("error_generation_in_progress")),
      read: vi.fn(async () => runOf("run_generating")),
    });
    const outcome = await makePiece(api, { run: runOf("approve"), pressId: "press-2", save: null });
    expect(outcome).toMatchObject({ kind: "attached", why: "in_progress" });
    expect(api.generate).toHaveBeenCalledTimes(1);
    expect(api.read).toHaveBeenCalledTimes(1);
    const making = runOf("run_generating");
    expect(screenFor("plan", making)).toBe("making");
    expect(isStale(making)).toBe(false);
    expect(makingNotice(making, MAKE_SLOW_AFTER_MS)).toBe("slow");
    const tiles = pageTiles(making);
    expect(tiles.map((t) => t.status)).toEqual((making.pages ?? []).map((p) => p.status));
    expect(tiles.every((t) => t.previewUrl === null)).toBe(true);
  });

  it("the result: previews per page, the file's own page count and paper, and an honest file line", () => {
    const made = runOf("run_done");
    const tiles = pageTiles(made);
    expect(tiles.length).toBe(made.pages?.length);
    expect(tiles.every((t) => t.status === "done" && !!t.previewUrl)).toBe(true);
    const file = pdfOf(made);
    if (!file) throw new Error("no PDF on the made run");
    expect(resultSummary(made)).toBe(`${file.page_count} pages · US Letter · PDF, ${fmtBytes(file.bytes)}`);
    expect(fileStandIn(file)).toBeNull();                       // every photo was the model's
    expect(standInSummary(tiles)).toBeNull();
    const rendered = runOf("page_render");
    expect(rendered.progress?.mode).toBe("page_render");
    expect(rendered.progress?.spend?.image_calls).toBe(0);
    expect(generationMark(rendered)).not.toBe(generationMark(made));
  });

  it("a failed make: the failed screen, with the backend's own sentence and its page count", () => {
    const failedRun = runOf("run_failed");
    expect(screenFor("follow", failedRun)).toBe("make_failed");
    expect(failedRun.progress?.reason).toBeTruthy();
    expect(failedLine(failedRun)).toContain(`${failedRun.progress?.done} of ${failedRun.progress?.total}`);
  });

  it("every refusal is read by its code, never by its wording", () => {
    expect(cannotFit(refusalOf("error_text_cannot_fit"))).toEqual(
      (reply("error_text_cannot_fit").body as { errors: unknown[] }).errors);
    expect(cannotFit(refusalOf("error_photos_missing"))).toBeNull();
    expect(photosMissing(refusalOf("error_photos_missing"))).toBe(true);
    expect(fieldProblems(refusalOf("error_validation"))).toEqual(["Contact email: the contact email is not an email address"]);
    expect(refusalSentence(refusalOf("error_plain_refusal"), "fallback"))
      .toBe((reply("error_plain_refusal").body as { detail: string }).detail);
    expect(reply("error_not_found")).toEqual({ status: 404, body: { detail: "Run not found" } });
  });

  it("the flyer: one page, its kind from the plan's own `variant`", () => {
    const flyer = runOf("flyer_plan_ready");
    const pages = reviewPages(flyer.plan);
    expect(pages?.map((p) => p.index)).toEqual([0]);
    expect(planHeading(1)).toBe("The plan: one page");
    expect(planKindOf("flyer", flyer.plan)).toBe("event");
    expect(flyerKindLine(planKindOf("flyer", flyer.plan))).toBe("Planned as an event flyer.");
    const imageCount = flyer.plan?.image_count;
    if (typeof imageCount !== "number") throw new Error("the flyer plan carries no image count");
    expect(progressLine("flyer", flyer).line).toBe(`Generating ${imagesPhrase(imageCount)} and setting the words.`);
  });
});
