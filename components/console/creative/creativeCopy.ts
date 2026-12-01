/** The brochure and flyer journey's fixed vocabulary, in one place.
 *
 *  Three kinds of thing live here and nowhere else:
 *
 *  1. **What the backend says** — run states, progress states, refusal codes,
 *     slot origins, flag codes. A component or a decision that compares against
 *     one of these names it; none of them is typed out twice.
 *  2. **Numbers** — how long before "still planning", how often the run is
 *     checked, which page counts are offered.
 *  3. **Words** — every label, sentence and question the screens show that does
 *     not depend on the run's data. Sentences that do (a count, a list, a page
 *     number) are built by the function in `creativeFlow.ts` that owns the
 *     rule behind them, from the pieces here.
 *
 *  The components draw; they do not word. A change of wording is a change to
 *  this file, and a new backend code is a new line here before it is a branch
 *  anywhere.
 *
 *  No imports on purpose: this is the bottom of the journey's module graph.
 */

/* ============================ what the backend says ======================== */

/** `run.state` while the planner waits for answers. No plan exists then. */
export const RUN_AWAITING_ANSWERS = "AWAITING_ANSWERS";

/** `run.progress.state`. */
export const PROGRESS = {
  idle: "idle",
  generating: "generating",
  failed: "failed",
  done: "done",
} as const;

/** `run.pages[].status`. */
export const PAGE_STATUS = { waiting: "waiting", making: "making", done: "done" } as const;

/** `code` on a refusal the screens act on. */
export const REFUSAL = {
  inProgress: "generation_in_progress",
  cannotFit: "text_cannot_fit",
  invalidFact: "invalid_fact",
  photosMissing: "photos_missing",
  notEnough: "not_enough_material",
} as const;

/** `questions.status` when even a small piece is not possible. */
export const QUESTIONS_NOT_ENOUGH = "not_enough_material";

/** The status of a request body the backend could not accept. Its reply lists
 *  what was wrong, field by field. */
export const HTTP_UNPROCESSABLE = 422;

/** `plan.source`. */
export const SOURCE = { llm: "llm", manual: "manual" } as const;

/** `slot.origin`. */
export const ORIGIN = { user: "user", agent: "agent", brand: "brand" } as const;

/** `page.image.kind`. */
export const IMAGE_KIND = { photo: "photo", brandBackground: "brand_background" } as const;

/** `flag.code` on a rendered page. */
export const FLAG = { standIn: "stand_in_image", shrunk: "text_shrunk", noLogo: "no_logo" } as const;

/** `question.kind`. */
export const QUESTION_KIND = { line: "line", list: "list", choice: "choice" } as const;

/** `need.status` for an extra that has been supplied. */
export const NEED_FILLED = "filled";

/** `facts.copy_mode`. */
export const COPY_MODE = { assist: "assist", exactOnly: "exact_only" } as const;

/** The creative types this journey is for, and the types-list key of each. */
export const PIECE_TYPES = ["brochure", "flyer"] as const;

/** How the two pieces differ, said once. Every "only for a brochure" or "only
 *  for a flyer" in the journey reads one of these rather than naming a type.
 *
 *  - `pageCount`  the person may choose how many pages it has
 *  - `onePage`    it is one page: progress is a sentence, not a count
 *  - `kinds`      the plan has a kind the person can change
 *  - `canBeOff`   the backend may not offer it yet; the setup screen waits
 *                 for the type list before drawing a form for it */
export const PIECE_TRAITS = {
  brochure: { pageCount: true, onePage: false, kinds: false, canBeOff: false },
  flyer: { pageCount: false, onePage: true, kinds: true, canBeOff: true },
} as const;

export const PDF_MIME = "application/pdf";
export const PDF_NAME = /\.pdf$/i;

/** The only schemes a link built from supplied text may carry: a web address,
 *  an email, a phone number. Anything else — and anything that is not a full
 *  address — is drawn as plain text, never as something to click. */
export const LINK_SCHEMES = ["https:", "http:", "mailto:", "tel:"] as const;

/** The paper sizes this screen can offer, in the order it lists them. */
export const PAPER_SIZES = ["letter", "a4"] as const;

/** Facts paths an answer or an extra is written to: `group.field`. */
export const FACT_GROUPS = {
  contact: ["name", "phone", "email", "website", "address"],
  event: ["date", "time", "venue", "speaker"],
  cta: ["label", "url"],
} as const;

/** Need keys that are a fact on their own rather than `group.field`. */
export const NEED_KEY = { priceLine: "price_line", testimonial: "testimonial", finalCopy: "final_copy" } as const;

/* ================================= numbers ================================= */

/** Placeholders: nothing in the repo measures plan or generation time yet.
 *  Both only change what the screen *says* while it waits. Neither decides
 *  that a generation has stopped: that is the server's call (`progress.stale`),
 *  because a client timer that offered "Make it again" during a long but live
 *  generation would bill for the images twice. */
export const PLAN_SLOW_AFTER_MS = 30_000;
export const MAKE_SLOW_AFTER_MS = 90_000;
/** "Checking again every few seconds." */
export const CHECK_EVERY_MS = 3_000;
/** One wedged status check must not hold the loop for the default 90 s. */
export const CHECK_TIMEOUT_MS = 20_000;
/** Consecutive failed checks before the screen says it cannot reach the server. */
export const UNREACHABLE_AFTER_CHECKS = 2;
/** How often the waiting screens re-read the clock. */
export const CLOCK_TICK_MS = 1_000;
/** A whole, as the progress bar counts it. */
export const PERCENT = 100;
/** How long a downloaded file's object URL is kept before it is released. */
export const DOWNLOAD_URL_LIFE_MS = 4_000;
/** "From your brief: …" — how much of it. */
export const BRIEF_ECHO_CHARS = 140;
/** A chosen page count is honoured when the material can fill it. */
export const PAGE_COUNTS = [4, 6, 8] as const;
/** Page cards pulsing while a brochure is planned and no count was chosen. */
export const PLANNING_CARDS = 3;
/** Rows of a text box before it grows or scrolls. */
export const TEXT_ROWS = { brief: 3, slot: 3, copy: 8, answer: 2, list: 4 } as const;

/* ================================== words ================================== */

export const PIECE_WORDS = {
  brochure: { Piece: "Brochure", piece: "brochure" },
  flyer: { Piece: "Flyer", piece: "flyer" },
} as const;

export const PAPER_LABEL = { letter: "US Letter (8.5 × 11 in)", a4: "A4 (210 × 297 mm)" } as const;
export const PAPER_SHORT = { letter: "US Letter", a4: "A4" } as const;

/** The frontend's own three steps. Not shown on setup. */
export const FLOW_STEPS = ["Plan", "Make", "Review and download"] as const;

/** The studio's type row, after "Social post": this screen's names, in its order. */
export const TYPE_ROW = [
  { key: "carousel", label: "Carousel" },
  { key: "brochure", label: "Brochure" },
  { key: "flyer", label: "Flyer" },
  { key: "presentation", label: "Presentation" },
  { key: "blog", label: "Blog visuals" },
] as const;

/** The type the studio's own form makes; never a button that opens a flow. */
export const SOCIAL_TYPE = "social";

export const FLYER_KINDS = [
  { key: "event", label: "Event", line: "Planned as an event flyer." },
  { key: "service", label: "Service one-pager", line: "Planned as a service one-pager." },
  { key: "promo", label: "Promotion", line: "Planned as a promotion." },
] as const;

/** One field of an optional-details group: its key in the facts, its label,
 *  the word the closed row uses for it, and an example when one helps. */
export interface DetailField {
  name: string;
  label: string;
  word: string;
  example?: string;
  multiline?: boolean;
}

/** The groups that are a set of named fields. */
export const DETAIL_FIELDS: Record<"event" | "contact" | "testimonial" | "cta", readonly DetailField[]> = {
  event: [
    { name: "date", label: "Date", word: "date", example: "Thursday, March 12" },
    { name: "time", label: "Time", word: "time", example: "2:00–3:00 PM ET" },
    { name: "venue", label: "Venue or link", word: "venue or link" },
    { name: "speaker", label: "Speaker", word: "speaker" },
  ],
  contact: [
    { name: "name", label: "Name", word: "name" },
    { name: "phone", label: "Phone", word: "phone" },
    { name: "email", label: "Email", word: "email" },
    { name: "website", label: "Website", word: "website" },
    { name: "address", label: "Address", word: "address" },
  ],
  testimonial: [
    { name: "quote", label: "Quote", word: "quote", multiline: true },
    { name: "author", label: "Who said it", word: "who said it" },
    { name: "role", label: "Their role or company", word: "role or company" },
  ],
  cta: [
    { name: "label", label: "Button or line", word: "button or line", example: "Book a free call" },
    { name: "url", label: "Web address", word: "web address" },
  ],
};

/** The contact field the brand kit pre-fills. */
export const KIT_FIELD = "website";

/** One optional-details group: its title, the hint under it, and the piece it
 *  is for when it is not for both. */
export interface DetailGroupDef {
  title: string;
  hint: string;
  only?: (typeof PIECE_TYPES)[number];
}

/** The groups, in the order they are drawn. */
export const DETAIL_GROUPS = {
  copy: {
    title: "Words to use exactly",
    hint: "Paste it as it should read, with a blank line between sections. It is printed word for word; the agent only decides which page each part goes on.",
  },
  event: { title: "Event details", hint: "Printed as written.", only: "flyer" },
  contact: { title: "Contact details", hint: "Printed as written. Leave a field blank to leave it off." },
  testimonial: {
    title: "Client testimonial",
    hint: "Real quotes only. Left blank, no testimonial is printed.",
    only: "brochure",
  },
  cta: { title: "Call to action", hint: "Printed as written." },
  price: { title: "Offer or price line", hint: "Printed as written." },
  format: { title: "Format", hint: "" },
} satisfies Record<string, DetailGroupDef>;

/** A piece the backend may not offer yet: what its setup screen says, and the
 *  piece it offers instead. */
export const SWITCHED_OFF: Partial<Record<(typeof PIECE_TYPES)[number], { line: string; instead: (typeof PIECE_TYPES)[number]; insteadLabel: string }>> = {
  flyer: { line: "Flyers aren't switched on yet.", instead: "brochure", insteadLabel: "Make a brochure instead" },
};

const tryAgain = "Try again";
const editBrief = "Edit the brief";
const backToPlan = "Back to the plan";
const planMy = (piece: string) => `Plan my ${piece}`;
const notPrintShop = "Not a print-shop file: no bleed, no crop marks, not CMYK.";
const flattened =
  "Words and pictures are flattened into each page, so it can't be edited in Canva, Figma, InDesign or PowerPoint. Change words here instead.";

/** How the backend's validation layer prefixes a sentence one of its own
 *  checks wrote, and the parts of a field path that mean nothing to a reader. */
export const VALIDATION_PREFIX = "Value error, ";
export const VALIDATION_PATH_NOISE = ["body", "facts", "answers"] as const;

/** A refused fact's `message` is the slot's key, this, then the reason. */
export const FACT_MESSAGE_JOIN = ": ";

export const COPY = {
  example: (text: string) => `e.g. ${text}`,
  loading: "Loading…",
  tryAgain,
  listJoin: ", ",
  and: " and ",
  ellipsis: "…",
  /** A field the backend refused, and why: "Contact email: …". */
  fieldProblem: (where: string, why: string) => (where ? `${where}: ${why}` : why),

  /* ---- outside the journey: the ways in ---- */
  studio: {
    typeLabel: "What are you making?",
    social: "Social post",
    socialNote: "Social post: a PNG you build in four steps.",
    typesFailed: "Other creative types didn't load.",
    brandGone: (name: string) => `${name} is no longer in the brand list — choose a brand first.`,
  },
  briefDialog: {
    hint: "This starts a social creative. Making a brochure or a flyer? Start it here:",
  },

  /* ---- S1 ---- */
  setup: {
    back: "All creative types",
    story: {
      brochure:
        "Say what it's for. You'll read every page's words before anything is made, then download a PDF. Photos are generated for you; your own photos can't be added yet.",
      flyer:
        "Say what it's for. You'll read the words before anything is made, then download a one-page PDF. Photos are generated for you; your own photos can't be added yet.",
    },
    briefExample: {
      brochure:
        "e.g. A services overview for small law firms: what our virtual legal assistants do, how onboarding works, and how to book a call.",
      flyer: "e.g. A free webinar for managing partners on hiring virtual paralegals.",
    },
    briefLabel: (piece: string) => `What is this ${piece} for?`,
    briefMissing: (piece: string) => `Say what the ${piece} is for. One sentence is enough.`,
    brand: "Brand",
    brandsLoading: "Loading brands…",
    brandsFailed: "The brand list didn't load.",
    brandsFailedNoReason: "The server didn't answer.",
    brandGoneOption: (name: string) => `${name} — no longer listed`,
    brandGone: (name: string) =>
      `${name} is no longer in the brand list — it may have been archived. Choose a brand to keep going.`,
    toolDown: (Piece: string) =>
      `${Piece}s can't be made right now. The PDF tool on the server is unavailable. Tell the hub's administrator.`,
    typesFailed: "Couldn't load the creative types",
    detailsToggle: "I have details to include (optional)",
    detailsToggleAdded: (n: number) => `I have details to include (${n} added)`,
    cantYet: "What this can't do yet",
    cantYetItems: (piece: string) => [
      "Photos are generated for you; your own photos can't be added yet.",
      `A ${piece} can't be reopened after you close or refresh this tab yet. Download it when it's done.`,
      "Folded layouts (tri-fold, bi-fold). Pages are flat, US Letter or A4.",
      notPrintShop,
      flattened,
    ],
    plan: planMy,
    starting: "Starting…",
    underPlan:
      "Planning uses only what you and your brand kit have given. If something is missing, I'll ask before writing. No photos are generated until you approve.",
  },

  /* ---- section 3: the optional details ---- */
  details: {
    notAdded: "Not added",
    added: "Added",
    kitWebsite: "website from the brand kit",
    pagesByAgent: "Pages decided by the agent",
    copyParts: (n: number) => `${n} ${n === 1 ? "part" : "parts"}`,
    copyExactOnly: ", only these words",
    pages: (n: number) => `${n} pages`,
    finalCopy: "Your final copy",
    exactOnly: "Use only these words. Don't write anything extra.",
    priceLine: "Offer or price line",
    priceExample: "From $12 an hour, no setup fee",
    paperSize: "Paper size",
    pageCount: "Pages",
    pagesAgent: "Let the agent decide",
  },

  /* ---- S2 ---- */
  planning: {
    heading: (piece: string) => `Planning your ${piece}`,
    body: "Reading your brief, your details and your brand kit, then planning the pages. No photos are generated yet.",
    bodyAfterAnswers: "Planning the pages from your brief and your answers. No photos are generated yet.",
    slow: "Still planning. A long brief or a lot of supplied copy takes longer.",
    echo: (text: string) => `From your brief: “${text}”`,
    back: "Back to the brief",
  },

  /* ---- S2-Q ---- */
  questions: {
    heading: (piece: string) => `I need a little more to plan this ${piece}`,
    story: (piece: string) =>
      `I only write what you or your brand kit have given me, and there isn't enough yet to fill a ${piece}. Nothing has been written and no photos have been generated.`,
    headingAgain: (n: number) => (n === 1 ? "Still missing one thing" : `Still missing ${n} things`),
    storyAgain:
      "Your answers covered part of it. These are still open. Nothing has been written and no photos have been generated.",
    /** "Answer these", from a plan that left things out: a plan does exist, so
     *  this story cannot say nothing has been written. */
    storyReopened: (piece: string) =>
      `The ${piece} was planned without these. Answer what you can and it is planned again with them.`,
    listHint: "One per line.",
    blank: (k: number) => `${k} left blank. If I can plan without them, they are left out and listed on the plan.`,
    blankAskAgain: " If I can't, I'll ask once more.",
    earlier: (m: number) => `What you already answered (${m})`,
    plan: planMy,
    withGaps: "Make it with what I gave",
    withGapsNote: (piece: string) =>
      `A smaller ${piece}. Anything I don't have is left out and listed, never filled in.`,
    editBrief,
    nothingAnswered: "Answer at least one, or choose “Make it with what I gave”.",
    notEnough: (piece: string) =>
      `There isn't enough to make even a small ${piece}. Answer at least one of these, or add more to the brief.`,
    refused: "Your answers couldn't be sent.",
  },

  /* ---- S2-F ---- */
  planFailed: {
    heading: "The plan couldn't be written",
    fallback: "The planning step didn't finish.",
    nothingMade: "Nothing was made and no photos were generated. Your brief and details are unchanged.",
    tryAgain,
    editBrief,
  },

  /* ---- S3 ---- */
  plan: {
    headingOne: "The plan: one page",
    heading: (n: number) => `The plan: ${n} pages`,
    headingUnread: "The plan",
    unread:
      "This plan came back without its page-by-page words, so it can't be read here before it is made. Nothing was made.",
    story: "These are the words that will be printed. Change anything, then make it. No photos have been generated yet.",
    source: {
      llm: "Worded by the agent using only what you and your brand kit gave. No new services, benefits or numbers.",
      manual: "Built only from the words you supplied. Nothing was added.",
    },
    tag: {
      user: "Your words",
      agent: "Reworded from what you gave",
      brand: "From the brand kit",
    },
    kindChange: "Change",
    kindConfirm: "Change the kind of flyer? The plan is written again and your changes to this page will be lost.",
    unplaced: (n: number) =>
      `${n} ${n === 1 ? "part" : "parts"} of your supplied copy ${n === 1 ? "isn't" : "aren't"} on any page yet.`,
    unplacedHint: "Paste each into the page where it belongs.",
    /** A collapsed row. These are the agent's lines, not the person's: nothing here says "your", and nothing invites pasting. */
    agentDropped: (n: number) => `The agent left out ${n} ${n === 1 ? "line" : "lines"} it couldn't trace to what you gave`,
    leftOutTitle: (n: number) => `Left out (${n})`,
    leftOut: (piece: string, list: string) =>
      `I didn't have these, so the ${piece} is smaller. Nothing was filled in: ${list}.`,
    answerThese: "Answer these",
    answerTheseConfirm:
      "Go back to the questions? The plan is written again and your changes to these pages will be lost.",
    fewerPages: (asked: number, n: number) =>
      `You asked for ${asked} pages. There is material for ${n}, so the plan has ${n}.`,
    extrasTitle: (n: number) => `You can also add (${n})`,
    extrasIntro: "Optional. Add what you have. Anything left blank is left out. Nothing is made up.",
    add: "Add",
    adding: "Adding…",
    addedTo: (pageNo: number) => `Added to page ${pageNo}.`,
    added: "Added.",
    addFailed: "That couldn't be added.",
    addNotPlaced: "Saved, but the plan still lists this as needed.",
    noWords: "This page has no words on it.",
    over: (k: number) => `${k} over. Long text is set smaller to fit.`,
    pageHeading: (pageNo: number, title: string) => (title ? `Page ${pageNo} · ${title}` : `Page ${pageNo}`),
    photo: (scene: string) => `Photo: generated — “${scene}”`,
    photoNoScene: "Photo: generated.",
    brandBackground: "Background: brand background, shared across pages.",
    paperSize: "Paper size",
    cost: (images: string, piece: string) =>
      `Making it generates ${images} for the whole ${piece}. This is the paid step.`,
    costNone: (piece: string) => `Making it generates no images for the whole ${piece}.`,
    imagesOne: "1 image",
    images: (k: number) => `${k} images`,
    imagesUnknown: "the images",
    notSupplied: (list: string) => `Not supplied, so left out: ${list}.`,
    make: (piece: string) => `Make the ${piece}`,
    editBrief,
    editBriefConfirm: "Go back to the brief? Your changes to these pages will be lost.",
    notSaved: "Your changes couldn't be saved, so nothing was made.",
    notStarted: (piece: string) => `The ${piece} couldn't be started, so nothing was made.`,
    saveFallback: "The save didn't finish.",
    makeFallback: "The request didn't finish.",
    tryAgain,
    fitLead: "Too long to fit, even at the smallest size.",
    fitLeadOn: (pageNo: number) => `Too long to fit on page ${pageNo}, even at the smallest size.`,
    fitToMake: (piece: string) => `Shorten it to make the ${piece}.`,
    fitToAdd: "Shorten it to add it.",
    fitToUpdate: "Shorten it, then update the page.",
    fitOnePage: (pageNo: number) => `Nothing was made. Shorten the marked text on page ${pageNo} first.`,
    fitPages: (list: string) => `Nothing was made. Shorten the marked text on pages ${list} first.`,
    fitUnplaced: "Nothing was made. Some of the text is too long to fit, even at the smallest size.",
    factLead: "This can't be used as written.",
    factToMake: (piece: string) => `Fix it to make the ${piece}.`,
    factToUpdate: "Fix it, then update the page.",
    nothingMade: "Nothing was made.",
    factOnePage: (pageNo: number) => `Fix the marked text on page ${pageNo} first.`,
    factPages: (list: string) => `Fix the marked text on pages ${list} first.`,
    factUnplaced: "Some of the details can't be used as written.",
    decided: (n: number) => `How the agent decided (${n})`,
    grounded: (n: number) => `Grounded in ${n} brand reference${n === 1 ? "" : "s"}`,
  },

  /* ---- S4 ---- */
  making: {
    heading: (piece: string) => `Making your ${piece}`,
    pages: (done: number, total: number) => `Page ${done} of ${total} done.`,
    barLabel: (piece: string) => `Pages of your ${piece} made`,
    flyer: (images: string) => `Generating ${images} and setting the words.`,
    flyerWordsOnly: "Setting the words.",
    status: { waiting: "Waiting", making: "Making…", done: "Done" },
    tabNote: (piece: string) => `Keep this tab open. A ${piece} can't be reopened after a refresh yet.`,
    slow: "Still working. This page is taking longer than usual.",
    dropped: (piece: string) =>
      `The connection dropped, but your ${piece} is still being made. Checking again every few seconds.`,
    unreachable: (piece: string) =>
      `Can't reach the server. Your ${piece} may still be being made. This page will catch up when the connection returns.`,
    /** Said only when the server reports the run stale. How long that takes is
     *  the server's number, so the sentence does not name one. */
    stalled: "No progress for a while. It may have stopped.",
    keepWaiting: "Keep waiting",
    makeAgain: "Make it again",
    stillRunning: "It's still being made, so nothing new was started.",
  },

  /* ---- S4-F ---- */
  makeFailed: {
    heading: (piece: string) => `The ${piece} couldn't be finished`,
    unchanged: "Your plan and your words are unchanged.",
    pagesMade: (done: number, total: number) => ` ${done} of ${total} pages were made before it stopped.`,
    again: (images: string) => ` Trying again makes every page again and generates ${images} again.`,
    notStarted: "That try didn't start.",
    tryAgain,
    backToPlan,
  },

  /* ---- S5 ---- */
  result: {
    heading: (piece: string) => `Your ${piece} is ready`,
    pagesCount: (n: number) => `${n} ${n === 1 ? "page" : "pages"}`,
    pdf: "PDF",
    pdfSized: (size: string) => `PDF, ${size}`,
    summaryJoin: " · ",
    preview: (caption: string) => `${caption}, preview`,
    editWords: "Edit words",
    flag: {
      standIn: "Plain brand background. The photo wasn't generated.",
      shrunk: "Text set smaller to fit.",
      noLogo: "No logo. This brand's kit has none.",
    },
    standIn: (k: number, n: number) =>
      `${k} of ${n} pages use a plain brand background because their photo couldn't be generated.`,
    standInOnePage: "The page uses a plain brand background because its photo couldn't be generated.",
    standInRetry: (piece: string) => `To try those photos again, make the ${piece} again.`,
    noPreviews: (piece: string) => `Page previews didn't come back for this ${piece}. Download the PDF to see it.`,
    leftOut: (list: string) => `Left out because it wasn't supplied: ${list}.`,
    add: "Add",
    ownSection: (piece: string) =>
      `This needs its own section. To add it, go back to the plan and make the ${piece} again. That generates new photos.`,
    backToPlan,
    tabNote: (piece: string) =>
      `Download it before you leave. A ${piece} can't be reopened after you close or refresh this tab yet.`,
    about: "About this file",
    aboutItems: ["A PDF for screens and office printers.", notPrintShop, flattened],
    noPdf: "This run finished without a PDF file, so there is nothing to download.",
    download: "Download PDF",
    downloaded: (name: string) => `Downloaded ${name}.`,
    downloadFailed: "The download didn't finish.",
    changed: "Changed since your last download.",
    startNew: "Start a new one",
    leave: (piece: string) =>
      `Leave this ${piece}? It can't be reopened once you leave. Download it first if you want to keep it.`,
  },

  /* ---- S6 ---- */
  editPage: {
    note: "Changing words doesn't generate a new photo.",
    update: "Update this page",
    close: "Close",
    updating: (pageNo: number) => `Updating page ${pageNo}…`,
    done: (pageNo: number) => `Page ${pageNo} updated. The PDF includes this change.`,
    failed: (pageNo: number) => `Page ${pageNo} couldn't be updated. The page is as it was before.`,
    fallback: "The update didn't finish.",
    tryAgain,
    photosMissing: (piece: string) =>
      `The photos from the last time this ${piece} was made are no longer available, so a single page can't be set again. To change its words, go back to the plan and make the ${piece} again. That generates new photos.`,
    backToPlan,
  },

  steps: "Steps",
} as const;
