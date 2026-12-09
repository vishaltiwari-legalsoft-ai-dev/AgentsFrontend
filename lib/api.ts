/**
 * API client for the AgentOS backend (FastAPI on Cloud Run).
 *
 * Auth: a Google ID token is exchanged for an app JWT, stored client-side and
 * sent as a Bearer token on every request. A 401 triggers the registered
 * unauthorized handler (so the app can log the user out cleanly).
 */

import {
  createDeadline, deadlineFor, RequestTimeoutError,
  type Deadline, type RequestOptions,
} from "./requestPolicy";
/** The UI lab's demo mode (see lib/demo.ts): on only when a build explicitly
 *  sets NEXT_PUBLIC_PREVIEW_NO_AUTH=1 (next.config.mjs sets no default). The
 *  fixture module is loaded lazily and only on that path, so a live build
 *  never ships or evaluates it. */
const DEMO_MODE = process.env.NEXT_PUBLIC_PREVIEW_NO_AUTH === "1";

export { isAbortError, isTimeoutError, NO_TIMEOUT, RequestSequence, RequestTimeoutError } from "./requestPolicy";
export type { RequestOptions, RequestTicket } from "./requestPolicy";

export const API_URL =
  process.env.NEXT_PUBLIC_API_URL?.replace(/\/$/, "") || "http://localhost:8080";

/** Vercel's serverless-function payload ceiling — the platform's limit, not
 *  ours. Every browser request reaches the backend through the same-origin
 *  relay (`app/backend/[...path]/route.ts`), and Vercel refuses a body over
 *  this with a plain-text 413 before the route runs, so the backend never sees
 *  it and no `detail` comes back. Decimal, the conservative reading of "4.5 MB". */
export const RELAY_BODY_LIMIT_BYTES = 4_500_000;

/** "6.2 MB" — decimal megabytes to one place, the unit the limit is stated in. */
export const megabytes = (bytes: number): string => `${(bytes / 1_000_000).toFixed(1)} MB`;

/* ------------------------------ Auth plumbing ---------------------------- */

let authToken: string | null = null;
let onUnauthorized: (() => void) | null = null;

export function setAuthToken(token: string | null): void {
  authToken = token;
}

export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

/** A non-2xx reply, carrying the status alongside the message.
 *
 *  Still a plain `Error` with the backend's own `detail` as its message, so the
 *  ~150 call sites that read `e.message` are untouched. What it adds is the one
 *  thing that string could not carry: a *refusal* (the backend saying "valid
 *  request, but no — here is why") and a *failure* (something broke) look
 *  identical as prose, and telling them apart by matching on that prose is how
 *  a reworded sentence silently turns one into the other. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The reply's JSON object, when it sent one. Routes that answer
     *  `{code, reason, detail, ...}` put what a screen branches on here, so a
     *  state is chosen by its code and never by matching the wording. */
    readonly body: Readonly<Record<string, unknown>> | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** The HTTP status behind a rejection, or null when it never got that far — a
 *  network drop, a timeout, an abort. */
export const apiStatus = (e: unknown): number | null =>
  e instanceof ApiError ? e.status : null;

/** FastAPI's `HTTPException(detail={...})` arrives as `{"detail": {code,
 *  message}}`: the coded refusal one level down. Null for a string `detail`,
 *  a validation array, or no body. */
const nestedDetail = (body: Readonly<Record<string, unknown>> | null | undefined): Record<string, unknown> | null => {
  const d = body?.detail;
  return d && typeof d === "object" && !Array.isArray(d) ? d as Record<string, unknown> : null;
};

/** The `code` a coded error reply carried, or null — a route that sends none,
 *  a backend older than the code, or no reply at all. Read at the top level
 *  (`{code, detail}`) first, then inside an object `detail`. */
export const apiCode = (e: unknown): string | null => {
  if (!(e instanceof ApiError)) return null;
  if (typeof e.body?.code === "string") return e.body.code;
  const inner = nestedDetail(e.body)?.code;
  return typeof inner === "string" ? inner : null;
};

/** The rest of a coded error reply (`billed`, `unsupported`, `errors`…), or an
 *  empty object. Every field read from it needs its own default. */
export const apiBody = (e: unknown): Readonly<Record<string, unknown>> =>
  (e instanceof ApiError && e.body) || {};

async function readErrorReply(response: Response): Promise<{ message: string; body: Record<string, unknown> | null }> {
  try {
    const data: unknown = await response.json();
    const body = data && typeof data === "object" && !Array.isArray(data)
      ? data as Record<string, unknown> : null;
    // A coded refusal's `message` is written for the reader, same as a string
    // `detail`; before this it collapsed to "Request failed".
    const inner = nestedDetail(body)?.message;
    const message = typeof body?.detail === "string" ? body.detail
      : typeof inner === "string" && inner.trim() ? inner
      : "Request failed";
    return { message, body };
  } catch {
    // A reply with no JSON body never came from the backend. The one such
    // reply with a known cause is the relay's 413: Vercel refused the body on
    // its size (`RELAY_BODY_LIMIT_BYTES`), so say that in words rather than a
    // bare status. Every other status keeps the plain fallback.
    const message = response.status === 413
      ? `The upload is larger than the console accepts (${megabytes(RELAY_BODY_LIMIT_BYTES)}).`
      : `Request failed (${response.status})`;
    return { message, body: null };
  }
}

async function parseError(response: Response): Promise<string> {
  return (await readErrorReply(response)).message;
}

/** A non-2xx reply as an `ApiError`, carrying its status and its JSON body. */
async function apiError(response: Response): Promise<ApiError> {
  const { message, body } = await readErrorReply(response);
  return new ApiError(message, response.status, body);
}

/** The single choke point for every call in this file, so the deadline and the
 *  cancellation signal only have to be got right once.
 *
 *  Without a signal, a backend that never answers (blocked on an untimed
 *  upstream call) left this promise pending for the life of the tab: every
 *  `finally { setBusy(false) }` in the app is unreachable in that state and the
 *  UI reads "Working…" for ever. The deadline comes from `requestPolicy`, which
 *  gives model/crawl/render endpoints minutes and everything else 90 seconds;
 *  pass `timeoutMs` in `opts` to override it for one call.
 *
 *  The two ways a call can be cut short are kept distinct on purpose: our own
 *  deadline throws `RequestTimeoutError` (a real failure, show it), while a
 *  caller's `signal` rejects with the plain `AbortError` that `isAbortError()`
 *  recognises (a supersession or an unmount — say nothing). */
async function send(
  path: string,
  init: RequestInit,
  opts: RequestOptions,
): Promise<{ response: Response; deadline: Deadline; timedOut: () => RequestTimeoutError }> {
  const headers = new Headers(init.headers ?? {});
  if (authToken) headers.set("Authorization", `Bearer ${authToken}`);
  const deadline = createDeadline(path, init.method, opts);
  const timedOut = () => new RequestTimeoutError(deadlineFor(path, init.method, opts.timeoutMs));
  let response: Response;
  // Demo mode answers known GETs locally before the network is asked —
  // writes and unknown paths fall through and fail as honestly as ever.
  const demo = DEMO_MODE ? (await import("./demo")).demoAnswer(path, init.method || "GET") : null;
  if (demo) {
    response = new Response(JSON.stringify(demo.body), {
      status: demo.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  } else {
  try {
    response = await fetch(`${API_URL}${path}`, { ...init, headers, signal: deadline.signal });
  } catch (e) {
    deadline.clear();
    // `expired` is the only way to tell our timer's abort from the caller's:
    // both surface as the same AbortError out of fetch.
    if (deadline.expired) throw timedOut();
    throw e;
  }
  }
  if (response.status === 401) {
    deadline.clear();
    onUnauthorized?.();
    throw new Error("Your session expired — please sign in again.");
  }
  return { response, deadline, timedOut };
}

/** Returns the raw `Response` for a body we *stream* rather than parse. The
 *  deadline covers up to the response headers only; whoever reads the body owns
 *  that part — which is right for a multi-megabyte PDF or image download that
 *  legitimately takes longer than any deadline, and wrong for everything else.
 *
 *  `fetchBlob` below is its only caller, deliberately: 22 call sites used to
 *  reach for this and hand-roll the rest of `requestJson`, and 11 of them were
 *  parsing JSON with the deadline already disarmed — a reply that stalled after
 *  the headers hung for the life of the tab. Reach for a verb, not for this. */
async function request(
  path: string,
  init: RequestInit = {},
  opts: RequestOptions = {},
): Promise<Response> {
  const { response, deadline } = await send(path, init, opts);
  deadline.clear();
  return response;
}

/** The JSON path — the shape ~150 of the functions below use. Here the deadline
 *  stays armed until the body has been read, so a reply that stalls halfway
 *  through fails like any other timeout instead of hanging. */
async function requestJson<T>(
  path: string,
  init: RequestInit,
  opts?: RequestOptions,
): Promise<T> {
  const { response, deadline, timedOut } = await send(path, init, opts ?? {});
  try {
    if (!response.ok) throw await apiError(response);
    return (await response.json()) as T;
  } catch (e) {
    if (deadline.expired) throw timedOut();
    throw e;
  } finally {
    deadline.clear();
  }
}

/* The verbs. Every call in this file goes through one of these, so the deadline
 * rules, the auth header, the 401 handling and the error shape are decided once
 * here instead of being re-typed (and half-remembered) at the call site. */

async function getJson<T>(path: string, opts?: RequestOptions): Promise<T> {
  return requestJson<T>(path, {}, opts);
}

async function postJson<T>(path: string, body: unknown, opts?: RequestOptions): Promise<T> {
  return requestJson<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, opts);
}

async function putJson<T>(path: string, body: unknown, opts?: RequestOptions): Promise<T> {
  return requestJson<T>(path, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, opts);
}

/** DELETE. Every delete endpoint this backend exposes answers 200 with a small
 *  JSON body (`{deleted: id}` and friends) rather than 204, so the reply is read
 *  like any other — which is what keeps the deadline armed through it. Callers
 *  that don't care what came back just ignore the result. */
async function deleteJson<T>(path: string, opts?: RequestOptions): Promise<T> {
  return requestJson<T>(path, { method: "DELETE" }, opts);
}

/** Multipart upload with a JSON reply. No `Content-Type` header on purpose: the
 *  browser must set it itself so the multipart boundary matches the body. */
async function sendForm<T>(path: string, form: FormData, opts?: RequestOptions): Promise<T> {
  return requestJson<T>(path, { method: "POST", body: form }, opts);
}

/** A body we stream instead of parsing — an artifact, a font, a report PDF, the
 *  extension bundle. This and `fetchFile` are the only places `request()` is
 *  called: the deadline is released once the headers land, so a large download
 *  is never cut off mid-stream by a timer meant for a slow *server*, not a slow
 *  *transfer*. */
async function fetchBlob(
  path: string,
  init: RequestInit = {},
  opts?: RequestOptions,
): Promise<Blob> {
  const response = await request(path, init, opts);
  // `ApiError`, not a bare `Error`, for the same reason `requestJson` throws
  // one: a document route that is not deployed yet answers 404 with FastAPI's
  // own "Not Found", and a caller that can read the status can say that in
  // words instead of printing two vague ones. Still an `Error`, so the call
  // sites that only read `.message` are untouched.
  if (!response.ok) throw await apiError(response);
  return response.blob();
}

/** The filename a `Content-Disposition` header names, or null. Prefers the
 *  RFC 5987 `filename*=UTF-8''…` form when both are sent. */
export function dispositionFilename(header: string | null): string | null {
  const h = header || "";
  const m = /filename\*=(?:UTF-8'')?"?([^";]+)"?/i.exec(h) || /filename="?([^";]+)"?/i.exec(h);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

/** `fetchBlob` plus the name the server gave the file, for a download the
 *  backend names itself (the PR Writer's export). Same deadline discipline. */
async function fetchFile(
  path: string,
  init: RequestInit = {},
  opts?: RequestOptions,
): Promise<{ blob: Blob; filename: string | null }> {
  const response = await request(path, init, opts);
  if (!response.ok) throw await apiError(response);
  return { blob: await response.blob(), filename: dispositionFilename(response.headers.get("Content-Disposition")) };
}

/** `fetchBlob` read as text — for a document the console shows inside a
 *  sandboxed `<iframe srcdoc>` rather than navigating to it. Report HTML must
 *  never become an object URL: a `blob:` URL inherits this origin, and this
 *  origin holds the login token. */
async function fetchText(
  path: string,
  init?: RequestInit,
  opts?: RequestOptions,
): Promise<string> {
  return (await fetchBlob(path, init, opts)).text();
}

/** `fetchBlob` as an object URL, for an `<img src>` or an `<a download>` click.
 *  Callers own the URL and should revoke it when they're done with it. Never
 *  for HTML — see `fetchText`. */
async function blobUrl(
  path: string,
  init?: RequestInit,
  opts?: RequestOptions,
): Promise<string> {
  return URL.createObjectURL(await fetchBlob(path, init, opts));
}

/* --------------------------------- Types --------------------------------- */

export interface User {
  id: string;
  email: string;
  name: string;
  picture: string;
  is_admin: boolean;
  // Top-tier owner role (above Super Admin): may manage secrets/integrations.
  is_creator?: boolean;
  /** May shape the shared brand registry from the GEO panel: add a brand,
   *  switch its scheduled check, remove it. A creator is one implicitly, and
   *  the backend derives that — never re-derive it here or the two copies drift.
   *
   *  Optional because a session signed in before the backend carried the flag
   *  has a stored user without it; absent must read as "not an editor", which
   *  hides the controls rather than offering ones that would 403. */
  is_geo_editor?: boolean;
  /** The backend's scope wall: this account is allowed sign-in, the shell's
   *  four reads, the SEO/GEO overview and all 25 `/api/geo/*` routes, and is
   *  refused everything else with a 403. The console reads it to stop offering
   *  what the backend will not serve — see `components/hub/model.ts`.
   *
   *  Optional for the same reason as `is_geo_editor`: a session stored before
   *  the wall shipped carries no field, and absent must read as `false` — the
   *  console then behaves for that reader exactly as it does today. */
  is_geo_only?: boolean;
}

export interface GalleryItem {
  file_name: string;
  file_type: string;
  view_url: string;
  is_image: boolean;
}

export interface LibraryBrand {
  id: string;
  brand_name: string;
  creative_count: number;
  creatives: GalleryItem[];
}

export interface AdminUser {
  id: string;
  email: string;
  name: string;
  picture: string;
  provider: string;
  created_at: string;
  last_login: string;
}

export interface MonthlyStat {
  month: string;
  count: number;
  by_brand: Record<string, number>;
}

export interface Analytics {
  total_requests: number;
  monthly: MonthlyStat[];
  by_brand: Record<string, number>;
  by_category: Record<string, number>;
}

/* --------------------------------- Auth ---------------------------------- */

/** The one call that deliberately does NOT use the transport above, and must
 *  stay that way.
 *
 *  `send()` treats every 401 as "your session expired" — it fires the
 *  unauthorized handler (which logs you out) and replaces the server's message
 *  with a generic one. That is right for the ~150 calls made *with* a session
 *  and wrong for the one call made to *get* one: this endpoint answers 401 with
 *  the actual reason a sign-in was refused ("Invalid Google credential: …",
 *  "Google account email is not verified"), and the person at the login screen
 *  needs to read that, not "please sign in again" while already signing in.
 *  Routing it through `postJson` would swallow the only useful thing the server
 *  said. The missing deadline is a smaller cost than a lying error message —
 *  fixing it means giving `send()` a no-401-handling mode, which is an auth
 *  change, not a refactor. */
export async function googleLogin(
  credential: string,
): Promise<{ token: string; user: User }> {
  // Send the browser's timezone so the backend can stamp run rows with local
  // time (falls back to UTC server-side if unavailable).
  let timezone = "";
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    timezone = "";
  }
  const response = await fetch(`${API_URL}/api/auth/google`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ credential, timezone }),
  });
  if (!response.ok) throw new Error(await parseError(response));
  return (await response.json()) as { token: string; user: User };
}

/* ------------------------------ Library / data --------------------------- */

export async function loadLibrary(perBrand = 24, opts?: RequestOptions): Promise<LibraryBrand[]> {
  const data = await getJson<{ brands: LibraryBrand[] }>(
    `/api/library?per_brand=${perBrand}`,
    opts,
  );
  return data.brands;
}

/* --------------------------------- Admin --------------------------------- */

export async function getAdminUsers(): Promise<{ users: AdminUser[]; total: number }> {
  return getJson("/api/admin/users");
}

export async function getAdminAnalytics(): Promise<Analytics> {
  return getJson("/api/admin/analytics");
}

/* ------------------------ Usage by your team, by people ------------------ */

/** How a row on the chart was tied to an account. `none` means the person has
 *  not signed in yet; `ambiguous` means two accounts look like them and nothing
 *  was attached. Neither is a count of zero. */
export type TeamMatch = "email" | "name" | "ambiguous" | "none";

export interface TeamReportee {
  name: string;
  title: string;
  email: string | null;
  user_id: string | null;
  match: TeamMatch;
  last_login: string | null;
  today: number;
  week: number;
  month: number;
  /** Runs this month by hub agent id (`a1`, `a2`, …); names via `AGENTS`. */
  by_agent: Record<string, number>;
  last_run_at: string | null;
  /** False when this person's record could not be read. The counts above are
   *  then not figures, and must not be shown as any number — 0 included. */
  read_ok: boolean;
}

export interface TeamUsageTeam {
  manager: { name: string; title: string };
  /** The three windows the counts cover, as the backend drew them:
   *  `YYYY-MM-DD`, `YYYY-MM-DD`, `YYYY-MM`. */
  today: string;
  week_from: string;
  month: string;
  reportees: TeamReportee[];
  totals: { today: number; week: number; month: number };
}

export interface HumansUser {
  user_id: string;
  email: string;
  name: string;
  runs: number;
  /** Runs this month by hub agent id, when the backend sends it (additive,
   *  2026-10-08). Absent or empty means no chips, never "no runs". */
  by_agent?: Record<string, number>;
}

export interface HumansMonth {
  year_month: string;
  runs: number;
  users: number;
  by_user: HumansUser[];
}

/** One calendar day of agent runs by people. Humans only: scheduled (cron)
 *  runs are never counted, on any day. */
export interface HumansDay {
  /** `YYYY-MM-DD`, a calendar day in the viewer's timezone. */
  day: string;
  /** Agent runs people started that day. */
  runs: number;
  /** Distinct people who ran anything that day. */
  people: number;
}

export interface HumansUsage {
  months: HumansMonth[];
  /** The backend's own sentence about what is left out. Shown verbatim. */
  excluded: string;
  /** The last 60 calendar days in the viewer's timezone, oldest first, every
   *  day present (a day nobody ran anything is a zero, not a gap), today last.
   *  Today is a partial day — it is still going — so it is never a figure to
   *  compare. Humans only; cron excluded. Additive (2026-10-09): absent on an
   *  older backend, and then the board offers no trend. */
  daily?: HumansDay[];
}

export interface TeamUsage {
  generated_at: string;
  viewer: { manager: boolean; admin: boolean; matched_as: string | null };
  /** Null unless the viewer is a sub-manager on the chart. */
  team: TeamUsageTeam | null;
  /** Null unless the viewer is an admin. */
  humans: HumansUsage | null;
}

/** What the viewer's reportees asked of the agents (today, week, month) and,
 *  for an admin, agent runs by humans per month. Both sections are null for a
 *  plain member; a viewer can be both. */
export function teamUsage(months = 3, opts?: RequestOptions): Promise<TeamUsage> {
  return getJson(`/api/usage/team?months=${months}`, opts);
}

// Admin-only runtime settings (OpenRouter key + model ids). The key is never
// returned in full — only a masked hint and whether it's set.
export interface AdminSettings {
  openrouter: {
    api_key_set: boolean;
    api_key_hint: string;
    api_key_source: "override" | "env" | "unset";
    model: string;
    fast_model: string;
    image_model: string;
    vision_model: string;
  };
  sources: Record<string, "override" | "env">;
  // Secret API keys (OpenRouter + GEO engine keys), masked with provenance.
  keys: Record<string, { set: boolean; hint: string; source: "override" | "env" | "unset" }>;
  // Curated model choices, keyed by runtime-config field, for dropdowns.
  catalog: Record<AgentModelField, ModelOption[]>;
}

export interface AdminSettingsPatch {
  openrouter_api_key?: string;
  openrouter_model?: string;
  openrouter_fast_model?: string;
  openrouter_image_model?: string;
  openrouter_vision_model?: string;
  perplexity_api_key?: string;
  gemini_api_key?: string;
  openai_api_key?: string;
}

export function getAdminSettings(): Promise<AdminSettings> {
  return getJson("/api/admin/settings");
}

export function updateAdminSettings(patch: AdminSettingsPatch): Promise<AdminSettings> {
  return postJson("/api/admin/settings", patch);
}

export function testOpenRouterKey(): Promise<{ ok: boolean; label?: string; is_free_tier?: boolean }> {
  return postJson("/api/admin/settings/test", {});
}

/* ----------------------------- Image library ----------------------------- */
/* Admin-only gallery: the final creative of every COMPLETED Graphics Designer
   run, archived to GCS at Stage-4 approval and listed newest-first. */

export interface ImageLibraryItem {
  run_id: string;
  user_id: string;
  user_email: string;
  brand: string | null;
  brand_id: string | null;
  summary: string;
  headline: string;
  aspect_ratio: string | null;
  completed_at: string;
  /** A fresh signed GCS URL, or an API proxy path (starts with "/api/"). */
  view_url: string;
}

export function getImageLibrary(limit = 200): Promise<{ items: ImageLibraryItem[]; total: number }> {
  return getJson(`/api/admin/image-library?limit=${limit}`);
}

/** Proxy-served gallery images need the Bearer header, so fetch as a blob and
 *  hand back an object URL (callers should revoke it on unmount). */
export async function imageLibraryBlob(path: string): Promise<string> {
  return blobUrl(path);
}

/* --------------------------- Database viewer ----------------------------- */
/* Admin-only, read-only inspection of the Firestore collections, rendered as  */
/* tables — so the team can see the data really living in the database.        */

export interface DbCollection {
  name: string;
  label: string;
  description: string;
  // null = the count couldn't be read (database unreachable), not "empty".
  count: number | null;
  // Deep link to this collection in the Firebase console.
  console_url?: string;
}

export interface DbCollectionsResponse {
  collections: DbCollection[];
  connected: boolean;
  database: string;
  project: string;
  // Deep link to the database root in the Firebase console.
  console_url?: string;
}

export interface DbCollectionData {
  name: string;
  label: string;
  description: string;
  count: number | null;
  returned: number;
  limit: number;
  columns: string[];
  rows: Record<string, unknown>[];
}

export function getDbCollections(opts?: RequestOptions): Promise<DbCollectionsResponse> {
  return getJson("/api/admin/db/collections", opts);
}

export function getDbCollection(
  name: string,
  limit = 50,
  opts?: RequestOptions,
): Promise<DbCollectionData> {
  return getJson(`/api/admin/db/collections/${encodeURIComponent(name)}?limit=${limit}`, opts);
}

// Delete the superseded telemetry collections (creative_events, sessions,
// requests, conversations). Requires confirm === "DELETE". Operational data is
// never touched.
export function purgeTelemetry(
  confirm: string,
): Promise<{ deleted: Record<string, number>; kept: string }> {
  return postJson("/api/admin/db/purge-telemetry", { confirm });
}

/* ------------------------------ The record ------------------------------- */
/* Every run the signed-in caller has filed, across every agent. Backed by
   GET /api/runs, which reads the `runs` collection scoped to their user id.

   Two fields are absent on purpose and the console must not invent them: a run
   carries no token count and no cost, because the activity trail was never
   asked to record either. `took_seconds` is null for an append-only row, which
   is stamped once — a duration of zero would read as an instant run.          */

export type RunState = "done" | "running" | "queued" | "failed";

export interface RunRow {
  id: string;
  run_id: string;
  agent_id: string;
  agent_name: string;
  brand: string | null;
  brand_id: string | null;
  action: string;
  title: string;
  state: RunState;
  /** Exactly what the backend stored, for the opened row. */
  status_raw: string;
  created_at: string;
  updated_at: string;
  day: string;
  took_seconds: number | null;
  /** The picture the run made, when it made one. */
  image: string | null;
  /** Who filed the row: a teammate's email, or `cron@scheduler` for scheduled
   *  work. */
  user: string;
  /** True when the scheduler filed this row. Optional: a backend from before
   *  the team view does not send it — read it through `runWho()` in
   *  `components/hub/panels/runs.ts`, which falls back to `user`. */
  scheduled?: boolean;
}

/** The first page of `GET /api/runs` — the list plus the overview the facets
 *  and the week block are counted from. */
export interface RunsPage {
  runs: RunRow[];
  /** Resumes the list after its last row; `null` is the only "the record
   *  ended". A page can hold fewer than `limit` rows — even none — and still
   *  carry a cursor, when the filters examined their 500-row ceiling first.
   *  Optional: a backend from before paging does not send it, and absent must
   *  read as "no further page", never as an error. */
  next_cursor?: string | null;
  /** Rows the list examined for this page. Optional, as above. */
  page_scanned?: number;
  continuation?: false;
  /** Every run this caller has ever filed. `null` when the count could not be
   *  read — never rendered as 0, which would claim they had never run one. */
  total: number | null;
  /** How many of the newest rows the filter and the facets looked at. */
  scanned: number;
  scan_limit: number;
  /** False when the read hit its cap, so the panel can say its counts are of a
   *  window rather than of the whole record. */
  window_complete: boolean;
  facets: {
    agents: { id: string; name: string; count: number }[];
    brands: { name: string; count: number }[];
    states: Partial<Record<RunState, number>>;
  };
  /** One seven-day window, shared by every figure that says "this week" — so a
   *  headline can never disagree with the list beneath it. */
  week: {
    from: string;
    done: number;
    running: number;
    queued: number;
    failed: number;
    total: number;
    by_agent: { id: string; name: string; count: number }[];
  };
  live: { running: number; queued: number };
}

/** Every page after the first: rows and the next cursor only — no overview
 *  re-read, so none of the facet, total or week keys. */
export interface RunsContinuation {
  runs: RunRow[];
  next_cursor: string | null;
  page_scanned: number;
  continuation: true;
}

/** `GET /api/runs/team` — every teammate's runs and the scheduler's, admins
 *  only. No facets, total or week block: those would need a whole-team scan. */
export interface TeamRunsPage {
  runs: RunRow[];
  next_cursor: string | null;
  page_scanned: number;
  scope: "team";
  agent: string;
}

export interface RunsQuery {
  limit?: number;
  agent?: string;
  state?: string;
  brand?: string;
  q?: string;
}

/** The query string every runs route shares. A cursor is only valid for the
 *  list that minted it, so the same filters ride along on every page. */
function runsQueryString(query: RunsQuery, cursor?: string | null): string {
  const qs = new URLSearchParams();
  if (query.limit) qs.set("limit", String(query.limit));
  if (query.agent && query.agent !== "all") qs.set("agent", query.agent);
  if (query.state && query.state !== "all") qs.set("state", query.state);
  if (query.brand && query.brand !== "all") qs.set("brand", query.brand);
  if (query.q) qs.set("q", query.q);
  if (cursor) qs.set("cursor", cursor);
  const tail = qs.toString();
  return tail ? `?${tail}` : "";
}

export function listRuns(query: RunsQuery = {}, opts?: RequestOptions): Promise<RunsPage> {
  return getJson<RunsPage>(`/api/runs${runsQueryString(query)}`, opts);
}

/** The next page of the caller's own record, from the cursor the previous page
 *  handed back. A 503 `runs_index_missing` / `runs_unreadable` or a 422
 *  `runs_bad_cursor` arrives as an `ApiError` — read it with `apiCode`. */
export function listRunsMore(query: RunsQuery, cursor: string, opts?: RequestOptions): Promise<RunsContinuation> {
  return getJson<RunsContinuation>(`/api/runs${runsQueryString(query, cursor)}`, opts);
}

/** Admins only: a non-admin is refused 403 before anything is read. */
export function listTeamRuns(query: RunsQuery, cursor?: string | null, opts?: RequestOptions): Promise<TeamRunsPage> {
  return getJson<TeamRunsPage>(`/api/runs/team${runsQueryString(query, cursor)}`, opts);
}

/* ---------------------------- News banner -------------------------------- */
/* A single announcement set by the creator; shown to every signed-in user.   */

export interface NewsBanner {
  text: string;
  updated_at: string;
}

export function getNews(): Promise<NewsBanner> {
  return getJson<NewsBanner>("/api/news");
}

export function updateNews(text: string): Promise<NewsBanner> {
  return postJson<NewsBanner>("/api/news", { text });
}

/* --------------------- Agent configuration (creator) --------------------- */
/* Per-agent model overrides, managed only by the creator account.          */

export interface ModelOption {
  id: string;
  name: string;
  provider: string;
  /** Curated entries carry one; live OpenRouter entries may not. */
  description?: string;
  recommended?: boolean;
  /** Quality tier for dropdown grouping: "flagship" | "balanced" | "fast". */
  tier?: string;
}

/** A model field that can be overridden per agent (matches backend slugs). */
/** Must stay in step with AGENT_OVERRIDE_FIELDS in the backend's
 *  app/services/runtime_config.py. A field the backend serves but this union
 *  omits is dropped silently by AgentConfigView's FIELD_ORDER filter, so the
 *  control simply never renders — add new fields to both. */
export type AgentModelField =
  | "openrouter_model"
  | "openrouter_fast_model"
  | "openrouter_image_model"
  | "openrouter_vision_model"
  | "gd_planner_model"
  | "gd_polish_image_model";

export interface AgentConfigItem {
  id: string;
  name: string;
  role: string;
  category: string;
  live: boolean;
  /** The model fields this agent actually consumes — the only dropdowns shown. */
  fields: AgentModelField[];
  /** Explicit per-agent choice ("" = inherit the global default). Keys ⊆ fields. */
  overrides: Partial<Record<AgentModelField, string>>;
  /** What the agent actually uses right now (agent → global → env). Keys ⊆ fields. */
  effective: Partial<Record<AgentModelField, string>>;
}

export interface AgentConfigResponse {
  agents: AgentConfigItem[];
  fields: AgentModelField[];
  catalog: Record<AgentModelField, ModelOption[]>;
  /** Display labels for the tier groups, keyed by tier slug. */
  tier_labels?: Record<string, string>;
  global_defaults: Record<AgentModelField, string>;
}

export type AgentConfigPatch = Partial<Record<AgentModelField, string>>;

export function getAgentConfig(opts?: RequestOptions): Promise<AgentConfigResponse> {
  return getJson("/api/admin/agents", opts);
}

export function updateAgentConfig(
  agentId: string,
  patch: AgentConfigPatch,
): Promise<AgentConfigResponse> {
  return postJson(`/api/admin/agents/${agentId}`, patch);
}

/* ----------------------- Graphic Designer pipeline ----------------------- */
/* The 4-stage ad-creative pipeline (backend: graphics_designer_agent).      */

export interface GdDiff {
  token: string;
  find: string;
  replace: string;
  count: number;
}

export interface GdAttempt {
  attempt: number;
  variant: string;
  artifact: string;
  url: string;
  prompt?: string;
  prompt_hash?: string;
  diffs?: GdDiff[];
  warnings?: string[];
  provider?: string;
  method?: string;
  // Honest per-generation remix metadata: ai=true only for a real LLM rewrite.
  remix?: { ai: boolean; axis: string; fallback_reason?: string };
  // Stage-3 Text Optimizer: one attempt per style, sharing a set_id. ai=true
  // only when the image really came from the model; fallbacks carry the reason.
  style?: string;
  style_label?: string;
  ai?: boolean;
  fallback_reason?: string | null;
  qa?: string;
  set_id?: string;
  fonts?: Record<string, string>;
  // Step 5: the user's retouch request this attempt was generated from.
  tweak_instruction?: string;
  created_at: string;
}

export interface GdApproved {
  attempt: number;
  variant: string;
  artifact: string;
  url: string;
}

export interface GdStage {
  variant: string | null;
  attempts: GdAttempt[];
  approved: GdApproved | null;
}

export interface GdRun {
  id: string;
  user_id: string;
  brand_id: string | null;
  state: string;
  config: {
    font: string;
    aspect_ratio: string;
    text_placement?: string;
    cta_placement?: string;
    element_placement?: string;
    element_styles?: Record<string, GdElementStyle>;
    subheadings?: GdSubheading[];
    // Stage-3 free-drag coordinates per element id (headline / subheading-N / cta).
    layout?: Record<string, GdLayoutEntry>;
    shapes?: GdShape[];
    // Canva-style free elements (emoji / icon / sticker / uploaded image).
    elements?: GdElement[];
    logo_layout?: GdLogoLayout;
    custom_gradient?: GdCustomGradient | null;
    custom_element?: GdCustomElement | null;
    subject_asset_ref?: string | null;
    background_asset_ref?: string | null;
    remix_enabled?: boolean;
    creative_brief?: Record<string, string>;
    creative_type?: string;
    // Stage-3 Text Optimizer: free-text placement/style notes for the polish prompts.
    polish_notes?: string;
    use_ai_compositor: boolean;
    tokens: Record<string, string>;
    tokens_approved: Record<string, boolean>;
  };
  stages: Record<string, GdStage>;
  logo: { artifact: string } | null;
  manifest_log: Record<string, unknown>[];
  tokens_ready: boolean;
  created_at: string;
  updated_at: string;
}

// Per-element Stage-3 styling for the deterministic renderer. `placement`,
// `size_pct` and the pixel nudge are omitted for the inline highlight (it follows
// the headline); `color` is omitted for the CTA (its orange button is locked).
// `size_pct` is the element's size as a % of the canvas width; `offset_x`/`offset_y`
// are a pixel nudge from the placement anchor.
export interface GdElementStyle {
  font?: string;
  color?: string;
  placement?: string;
  align?: string; // "left" | "center" | "right" — line alignment inside the box
  size_pct?: number;
  offset_x?: number;
  offset_y?: number;
}

// Stage-3 free-drag coordinate for one element. x/y ∈ [0,1] place the element's
// `anchor` point on the canvas; w ∈ (0,1] is its max width as a fraction of width.
export interface GdLayoutEntry {
  x: number;
  y: number;
  w: number;
  anchor: string;
}

// One Stage-3 shape / infographic element (rect, circle, triangle, arrow,
// divider, callout, or a named icon). Positioned by absolute coords like text.
export interface GdShape {
  id: string;
  kind: string;
  x: number;
  y: number;
  w: number;
  h: number;
  anchor: string;
  fill: string;
  stroke: string | null;
  stroke_w: number;
  radius: number;
  icon: string | null;
  text: string;
  z: number;
}

// One Stage-3 sub-heading line (the dynamic 1–5 list, replacing the old fixed
// subtext1/subtext2). Each line is independently styled, placed and approved.
export interface GdSubheading {
  text: string;
  font?: string;
  color?: string;
  align?: string;
  size_pct?: number;
  placement?: string;
  offset_x?: number;
  offset_y?: number;
  approved?: boolean;
}

// One row of the emoji catalogue served by GET /api/gd/elements.
export interface EmojiRow {
  char: string;
  name: string;
  category: string;
  file: string;
}

// One Stage-3 free element (emoji / icon / sticker / uploaded image). Positioned
// by absolute coords like shapes; `ref` identifies the asset (emoji char, icon
// key, sticker key, or an uploaded-image ref from gdElementUpload).
export interface GdElement {
  id: string;
  kind: "emoji" | "icon" | "sticker" | "image";
  x: number;
  y: number;
  w: number;
  h: number;
  anchor: string;
  z: number;
  rotation: number;
  opacity: number;
  ref: string;
  fill: string;
}

// Stage-4 logo placement controls (deterministic compositor).
export interface GdLogoLayout {
  position: string;
  size_pct: number | null;
  margin_pct: number;
  offset_x: number;
  offset_y: number;
}

export interface GdStage3Element {
  key: string;
  label: string;
  token: string;
  placeable: boolean;
  colorable: boolean;
  sizable: boolean;
  placement_kind: "text" | "cta";
}

export interface GdTextColor {
  key: string;
  label: string;
  swatch: string;
  phrase: string;
}

export interface GdVariant {
  id: string;
  title: string;
  desc: string;
  angle?: string;
  category?: string;
  css_gradient?: string;
  subject?: string; // Stage-2 element variants supply this instead of a prompt file
  prompt_file?: string; // Stage-1 variants only
}

// A per-creative, temporary AI gradient (Stage 1). Lives on the run config only —
// never added to the canonical prompt library. Selected with variant id "AI".
export interface GdCustomGradient {
  id: string; // always "AI"
  cid?: string; // curated/llm id, used to exclude already-seen picks on regenerate
  title: string;
  desc: string;
  prompt: string;
  css_gradient: string;
  source?: string; // "agent" | "agent+llm"
}

export interface GdGradientSuggestion {
  type: "gradient";
  state: "proposed";
  source: string;
  ai: boolean;
  gradient: GdCustomGradient;
  note: string;
  // Set when the LLM path failed and a curated brand preset was served instead
  // (ai is false) — surfaced to the user so a preset is never passed off as AI.
  fallback_reason?: string;
}

// A per-creative, temporary AI element (Stage 2). Lives on the run config only —
// never added to the catalogue. Selected with variant id "AI".
export interface GdCustomElement {
  id: string; // always "AI"
  cid?: string;
  title: string;
  desc: string;
  category: string;
  subject: string;
  source?: string; // "agent" | "agent+llm"
}

export interface GdElementSuggestion {
  type: "element";
  state: "proposed";
  source: string;
  ai: boolean;
  element: GdCustomElement;
  note: string;
}

export interface GdExplorePick {
  id: string;
  title: string;
  category: string;
  reason: string;
}

export interface GdExplore {
  type: "explore";
  ai: boolean;
  picks: GdExplorePick[];
  wildcard: GdExplorePick | null;
  idea: string;
  note: string;
}

export interface GdAspectRatio {
  ar: string;
  label: string;
  dimensions: string;
  w: number;
  h: number;
  orientation: string;
  default: boolean;
}

export interface GdQuestion {
  id: string;
  question: string;
  options: { id: string; label: string }[];
}

// One turn of the pre-generation discovery conversation (Steps 1–2). `kind`
// drives rendering: "choice" = chips only, "text" = free text only,
// "choice_text" = chips with a free-text override.
export interface GdDiscoveryQuestion {
  id: string;
  group: "intent" | "context";
  kind: "choice" | "text" | "choice_text";
  prompt: string;
  options?: { id: string; label: string }[];
  placeholder?: string;
  optional?: boolean;
}

// One message in the strategist conversation (agent ⇄ user).
export interface GdChatMessage {
  role: "agent" | "user";
  text: string;
}

// One agent turn returned by the conversational strategist (kind:"chat").
export interface GdChatTurn {
  type: "chat";
  state: string;
  source: string;
  reply: string;
  brief: Record<string, string>;
  done: boolean;
  direction: GdDirection | null;
}

// The synthesized creative direction returned after the discovery conversation.
export interface GdDirection {
  type: "direction";
  state: string;
  source: string;
  summary: string;
  concept: string;
  concept_title: string;
  concept_rationale: string;
  tone: string;
  palette_hint: string;
  copy_angle: string;
  highlights: string[];
}

export interface GdBrandOption {
  id: string;
  name: string;
}

export interface GdConfig {
  brand_id: string;
  brand_name: string;
  stage1_variants: GdVariant[];
  stage2_variants: GdVariant[];
  stage2_categories: string[];
  stage2_placements: { key: string; label: string; row: number; col: number }[];
  fonts: string[];
  font_family: string;
  font_variants: { name: string; weight: number; style: string; file: string }[];
  text_placements: { key: string; label: string; phrase: string }[];
  cta_placements: { key: string; label: string; phrase: string }[];
  text_colors: GdTextColor[];
  stage3_elements: GdStage3Element[];
  text_size_pct_min: number;
  text_size_pct_max: number;
  default_text_size_pct: Record<string, number>;
  text_offset_px_range: number;
  subheading_min: number;
  subheading_max: number;
  anchors: string[];
  shape_kinds: string[];
  icon_keys: string[];
  logo_positions: { key: string; label: string; row: number; col: number }[];
  logo_size_pct_min: number;
  logo_size_pct_max: number;
  logo_offset_px_range: number;
  aspect_ratios: GdAspectRatio[];
  brand_kit_block: string;
  locked_colors: {
    gradient: string[];
    text: string;
    accent: string;
    headline_highlight: { from: string; to: string; direction: string };
    cta: { from: string; to: string; direction: string; shadow: string };
  };
  stage1_source_note: string;
  onboarding_questions: GdQuestion[];
  discovery_questions: GdDiscoveryQuestion[];
  content_tokens: string[];
}

export interface GdHookSuggestion {
  headlines: { headline: string; highlight: string }[];
  ctas: { cta: string }[];
  subtext_pairs: { subtext1: string; subtext2: string }[];
}

/* ---------------- Self-serve brands (company-wide, shared) ----------------- */
// `GET /api/gd/brands` answers with `BrandSummary` rows. Every field here is
// read with a default because the frontend deploys minutes before the backend
// (Vercel 1 min vs Cloud Run 4–6 min): the old reply carried `{id, name}` and
// `default` only, and a picker that dies on a missing field takes the studio
// down for the length of that window.

export type GdBrandSource = "user" | "builtin";

export interface GdBrandSummary {
  brand_id: string;
  name: string;
  slug: string;
  source: GdBrandSource;
  /** Built-in packs are read-only; only a user-created brand takes a PATCH. */
  editable: boolean;
  logo_url: string | null;
  primary_colors: string[];
  has_kit: boolean;
  reference_count: number;
  /** The kit's website, when the list reply carries one. The brochure and
   *  flyer setup pre-fills its contact details from it; absent, nothing is
   *  pre-filled. */
  website?: string;
}

export interface GdBrandAsset { path: string; url: string; name: string }

export type GdBrandReferenceKind = "creative" | "reference";

export interface GdBrandReference {
  ref_id: string;
  /** Signed view URL; empty when the object could not be signed — the sheet
   *  draws a plain tile for it rather than a broken image. */
  url: string;
  kind: GdBrandReferenceKind;
  creative_type: string | null;
  note: string;
  created_at: string;
}

export interface GdBrandColors { primary: string[]; secondary: string[]; accent: string[] }

export interface GdBrandDetail extends GdBrandSummary {
  archived_at: string | null;
  created_by: string | null;
  tone_of_voice: string;
  /** Empty when none is stored. */
  website: string;
  fonts: string[];
  colors: GdBrandColors;
  assets: { logos: GdBrandAsset[]; fonts: GdBrandAsset[]; guidelines: GdBrandAsset[] };
  references: GdBrandReference[];
  /** The most references one brand may hold; the sheet shows `n / cap`. */
  reference_cap: number;
}

/** The JSON body of a create (all of it) or a PATCH (any subset). */
export interface GdBrandInput {
  name: string;
  /** At least one `#RRGGBB` on create. */
  primary_colors: string[];
  secondary_colors?: string[];
  accent_colors?: string[];
  fonts?: string[];
  tone_of_voice?: string;
  website?: string;
}

export type GdBrandAssetKind = "logo" | "font" | "guidelines";

/** What the backend actually sent, before the defaults below make it a
 *  `GdBrandSummary`. Every field is optional on purpose — see the note above. */
type RawBrandSummary = Partial<GdBrandSummary> & { id?: string };

const brandSummary = (raw: RawBrandSummary): GdBrandSummary => ({
  brand_id: raw.brand_id ?? raw.id ?? "",
  name: raw.name ?? "",
  slug: raw.slug ?? "",
  source: raw.source ?? "builtin",
  editable: raw.editable ?? false,
  logo_url: raw.logo_url ?? null,
  primary_colors: Array.isArray(raw.primary_colors) ? raw.primary_colors : [],
  has_kit: raw.has_kit ?? false,
  reference_count: raw.reference_count ?? 0,
  ...(typeof raw.website === "string" && raw.website.trim() ? { website: raw.website.trim() } : {}),
});

/** A brand detail as the backend actually sent it — every field optional, the
 *  same deploy-skew rule as `RawBrandSummary`. */
type RawBrandDetail = RawBrandSummary & Partial<Omit<GdBrandDetail, keyof GdBrandSummary | "references" | "assets">> & {
  references?: Partial<GdBrandReference>[];
  assets?: Partial<GdBrandDetail["assets"]>;
};

const brandReference = (raw: Partial<GdBrandReference>): GdBrandReference => ({
  ref_id: raw.ref_id ?? "",
  url: raw.url ?? "",
  kind: raw.kind === "creative" ? "creative" : "reference",
  creative_type: raw.creative_type ?? null,
  note: raw.note ?? "",
  created_at: raw.created_at ?? "",
});

const brandDetail = (raw: RawBrandDetail): GdBrandDetail => ({
  ...brandSummary(raw),
  archived_at: raw.archived_at ?? null,
  created_by: raw.created_by ?? null,
  tone_of_voice: raw.tone_of_voice ?? "",
  website: raw.website ?? "",
  fonts: Array.isArray(raw.fonts) ? raw.fonts : [],
  colors: {
    primary: raw.colors?.primary ?? [],
    secondary: raw.colors?.secondary ?? [],
    accent: raw.colors?.accent ?? [],
  },
  assets: {
    logos: raw.assets?.logos ?? [],
    fonts: raw.assets?.fonts ?? [],
    guidelines: raw.assets?.guidelines ?? [],
  },
  references: (raw.references ?? []).map(brandReference).filter((r) => r.ref_id),
  reference_cap: raw.reference_cap ?? 200,
});

/** Every brand the studio can produce for, built in and user-made alike.
 *  `default` is the one to preselect: the backend's pick when it names one,
 *  else the first row. */
export async function gdBrands(
  opts?: RequestOptions,
): Promise<{ brands: GdBrandSummary[]; default: string }> {
  const raw = await getJson<{ brands?: RawBrandSummary[]; default?: string }>("/api/gd/brands", opts);
  const brands = (raw.brands ?? []).map(brandSummary).filter((b) => b.brand_id);
  const def = raw.default && brands.some((b) => b.brand_id === raw.default)
    ? raw.default
    : (brands[0]?.brand_id ?? "");
  return { brands, default: def };
}

/** The picker's view of `gdBrands` — `{id, name}` rows — kept for the callers
 *  that only need a name per id. */
export const gdListBrands = (): Promise<{ brands: GdBrandOption[]; default: string }> =>
  gdBrands().then((r) => ({
    brands: r.brands.map((b) => ({ id: b.brand_id, name: b.name })),
    default: r.default,
  }));

export const gdBrand = (brandId: string, opts?: RequestOptions) =>
  getJson<{ brand: RawBrandDetail }>(`/api/gd/brands/${encodeURIComponent(brandId)}`, opts)
    .then((r) => brandDetail(r.brand));

/** 201 `{brand}`; 409 `brand_exists`; 422 on bad input. */
export const gdCreateBrand = (body: GdBrandInput) =>
  postJson<{ brand: RawBrandDetail }>("/api/gd/brands", body).then((r) => brandDetail(r.brand));

/** Partial update; 409 `brand_not_editable` for a built-in pack. */
export const gdPatchBrand = (brandId: string, body: Partial<GdBrandInput>) =>
  requestJson<{ brand: RawBrandDetail }>(`/api/gd/brands/${encodeURIComponent(brandId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then((r) => brandDetail(r.brand));

/** Logo / font / guidelines files for one brand. 413 too large, 415 wrong
 *  type — the sheet checks both before sending, so those replies are the
 *  backend disagreeing with the client's limits, and are shown as they come. */
export function gdUploadBrandAssets(
  brandId: string,
  kind: GdBrandAssetKind,
  files: File[],
): Promise<GdBrandDetail> {
  const form = new FormData();
  form.append("kind", kind);
  for (const f of files) form.append("files", f, f.name);
  return sendForm<{ brand: RawBrandDetail }>(
    `/api/gd/brands/${encodeURIComponent(brandId)}/assets`,
    form,
  ).then((r) => brandDetail(r.brand));
}

/** Reference images / past creatives — at most 10 per request. 409
 *  `reference_cap_reached` once the brand holds `reference_cap`. */
export function gdUploadBrandReferences(
  brandId: string,
  files: File[],
  meta: { kind?: GdBrandReferenceKind; creative_type?: string; note?: string } = {},
): Promise<{ references: GdBrandReference[]; reference_count: number }> {
  const form = new FormData();
  for (const f of files) form.append("files", f, f.name);
  if (meta.kind) form.append("kind", meta.kind);
  if (meta.creative_type) form.append("creative_type", meta.creative_type);
  if (meta.note) form.append("note", meta.note);
  return sendForm<{ references?: Partial<GdBrandReference>[]; reference_count?: number }>(
    `/api/gd/brands/${encodeURIComponent(brandId)}/references`,
    form,
  ).then((r) => {
    const references = (r.references ?? []).map(brandReference).filter((x) => x.ref_id);
    return { references, reference_count: r.reference_count ?? references.length };
  });
}

/** DELETE that answers 204 with no body — unlike every other delete here, so
 *  `deleteJson` (which reads a JSON reply) is the wrong verb for it. */
async function deleteNoContent(path: string, opts?: RequestOptions): Promise<void> {
  const { response, deadline } = await send(path, { method: "DELETE" }, opts ?? {});
  try {
    if (!response.ok) throw await apiError(response);
  } finally {
    deadline.clear();
  }
}

export const gdDeleteBrandReference = (brandId: string, refId: string) =>
  deleteNoContent(
    `/api/gd/brands/${encodeURIComponent(brandId)}/references/${encodeURIComponent(refId)}`,
  );

/** Admin only — the sheet hides the button for everyone else. */
export const gdArchiveBrand = (brandId: string) =>
  deleteNoContent(`/api/gd/brands/${encodeURIComponent(brandId)}`);

/** Brands whose kit data has been ingested — the setup-screen readiness strip. */
export interface GdIngestedBrand {
  id: string;
  name: string;
  logo_url: string | null;
  primary_colors: string[];
  counts: { fonts: number; logos: number; reference_assets?: number };
  source?: string | null;
}

export const gdIngestedBrands = (opts?: RequestOptions) =>
  getJson<{ brands: GdIngestedBrand[] }>("/api/gd/ingested-brands", opts);

const _brandQuery = (brand?: string | null) =>
  brand ? `?brand=${encodeURIComponent(brand)}` : "";

export const gdGetConfig = (brand?: string | null) =>
  getJson<GdConfig>(`/api/gd/config${_brandQuery(brand)}`);

export const gdCreateRun = (
  brandId?: string | null,
  init?: { aspect_ratio?: string; creative_type?: string; creative_brief?: Record<string, string>; remix_enabled?: boolean },
) => postJson<GdRun>("/api/gd/runs", { brand_id: brandId ?? null, ...(init ?? {}) });

/* ---------------- Brand Reference Library (ingestion + retrieval) --------- */
// Test/debug surface so a human can SEE which reference creatives the agent
// picks up for a given brand + creative type + brief. Backed by /api/ref-library.

export interface RefRecord {
  id: string;
  brand_id: string;
  brand_name: string;
  creative_type: string;
  file_name: string;
  width: number;
  height: number;
  aspect_ratio: string;
  orientation: string;
  format_match: boolean;
  palette: string[];
  tags: string[];
  summary: string;
  source: string;
  _score?: number;
  _why?: string[];
}

export interface RefDriveSyncResult {
  source: string;
  folder_id: string;
  downloaded: number;
  ingested: number;
  mirrored_to_gcs: number;
  by_type: Record<string, number>;
  skipped_folders: string[];
}

/** Pull on-brand reference creatives from the shared Google Drive folder into
 *  the library (admin/creator only). Backed by POST /api/ref-library/sync-drive. */
export const gdRefSyncDrive = (useLlm = false) =>
  postJson<RefDriveSyncResult>(`/api/ref-library/sync-drive?use_llm=${useLlm}`, {});

export const gdUpdateConfig = (
  id: string,
  body: {
    font?: string;
    aspect_ratio?: string;
    text_placement?: string;
    cta_placement?: string;
    element_placement?: string;
    element_styles?: Record<string, GdElementStyle>;
    subheadings?: GdSubheading[];
    layout?: Record<string, GdLayoutEntry | null>;
    shapes?: GdShape[];
    elements?: GdElement[];
    logo_layout?: Partial<GdLogoLayout>;
    custom_gradient?: GdCustomGradient | null;
    custom_element?: GdCustomElement | null;
    subject_asset_ref?: string | null;
    background_asset_ref?: string | null;
    remix_enabled?: boolean;
    creative_brief?: Record<string, string>;
    polish_notes?: string;
    use_ai_compositor?: boolean;
    tokens?: Record<string, string>;
    token_approvals?: Record<string, { approved: boolean; source?: string; original_suggestion?: string }>;
  },
) => postJson<GdRun>(`/api/gd/runs/${id}/config`, body);

// Stage 3 with the Text Optimizer returns the brand_strict attempt as `attempt`
// plus ALL styled siblings in `attempts` (absent on single-attempt generates).
export const gdGenerate = (id: string, stage: number, variant?: string) =>
  postJson<{ attempt: GdAttempt; attempts?: GdAttempt[]; run: GdRun }>(
    `/api/gd/runs/${id}/generate`, { stage, variant });

// AI Suggest Placement — vision-first: a micro-subagent looks at the approved
// Stage-2 image and judges zone / text colour / density; the arranger computes
// exact coords ("source": "vision"). Falls back to the metadata-only arranger
// ("source": "deterministic"). The caller applies it via gdUpdateConfig or
// discards. Does not persist server-side.
export type GdPlacementSuggestion = {
  layout: Record<string, GdLayoutEntry>;
  shapes?: GdShape[];
  element_styles?: Record<string, GdElementStyle>;
  text_color?: string;
  source?: "vision" | "deterministic";
  reason?: string;
};
export const gdSuggestPlacement = (id: string) =>
  postJson<GdPlacementSuggestion>(`/api/gd/runs/${id}/suggest-placement`, {});

export const gdApprove = (id: string, stage: number, attempt?: number) =>
  postJson<GdRun>(`/api/gd/runs/${id}/approve`, { stage, attempt });

// Step 5: guardrailed retouch of the approved final. Rejections surface the
// guardrail violations as the error message; nothing is stored server-side.
export const gdTweak = (id: string, instruction: string) =>
  postJson<{ attempt: GdAttempt; run: GdRun }>(`/api/gd/runs/${id}/tweak`, { instruction });

export const gdBack = (id: string, stage: number) =>
  postJson<GdRun>(`/api/gd/runs/${id}/back`, { stage });

export const gdSuggest = (id: string, body: Record<string, unknown>) =>
  postJson<Record<string, unknown>>(`/api/gd/runs/${id}/suggest`, body);

/** Auto-mode plan: the AI's picks for all four stages, validated server-side
 *  against the run's real pack inventory. */
export interface GdPlan {
  version: number;
  brief: string;
  concept: string;
  gradient: { cid: string; reason: string };
  element: { cid: string; reason: string };
  text: { headline: string; highlight: string; subline: string; cta: string; reason: string };
  logo: { logo_id: string | null; reason: string };
  layout?: GdPlanLayout;
}

/** Binding wireframe zones planned from the brief (spec 2026-07-14). */
export interface GdPlanLayout {
  subject_cell: string;
  headline_zone: string;
  sub_zone: string;
  cta_zone: string;
  logo_corner: string;
}

export const gdPlan = (id: string, brief: string) =>
  postJson<{ plan: GdPlan; run: GdRun }>(`/api/gd/runs/${id}/plan`, { brief });

export interface GdBrandLogoVariant {
  id: string;
  name: string;
  thumb: string; // data-URL thumbnail
}

export async function gdBrandLogos(id: string) {
  return getJson<{ logos: GdBrandLogoVariant[]; brand_name: string }>(
    `/api/gd/runs/${id}/brand-logos`,
  );
}

export async function gdStage4(
  id: string,
  logo: File | null,
  useAi: boolean,
  logoId?: string | null,
): Promise<{ attempt: GdAttempt; run: GdRun }> {
  const form = new FormData();
  // Omitting the file makes the backend fall back to the picked/brand logo.
  if (logo) form.append("logo", logo);
  form.append("use_ai", String(useAi));
  if (!logo && logoId) form.append("logo_id", logoId);
  return sendForm<{ attempt: GdAttempt; run: GdRun }>(`/api/gd/runs/${id}/stage4`, form);
}

/** Artifacts require the Bearer header, so fetch as a blob and hand back an
 *  object URL (callers should revoke it on unmount). */
export async function gdArtifactBlob(path: string): Promise<string> {
  return blobUrl(path);
}

/** Live Stage-3 overlay preview: renders the real (deterministic) text overlay
 *  at a small size and returns an object URL. `tokens`/`subheading_texts` carry
 *  the unsaved edits so the preview matches what Generate will produce. */
export async function gdTextPreview(
  id: string,
  body: { tokens?: Record<string, string>; subheading_texts?: string[] },
): Promise<string> {
  return blobUrl(`/api/gd/runs/${id}/text-preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Stage-3 element catalogue (emoji / icon / sticker keys + the per-run cap). */
export const gdElements = () =>
  getJson<{ emoji: EmojiRow[]; icons: string[]; stickers: string[]; max_elements: number }>(
    "/api/gd/elements",
  );

/** Upload a custom image element for one run; returns a `ref` to use in a
 *  GdElement with kind "image". Multipart — no JSON Content-Type so the
 *  browser sets the boundary; auth header still comes from `sendForm()`. */
export async function gdElementUpload(runId: string, file: File): Promise<{ ref: string }> {
  const form = new FormData();
  form.append("file", file);
  return sendForm<{ ref: string }>(`/api/gd/runs/${runId}/elements/upload`, form);
}

/** Fetch one brand font file (validated server-side against the pack) as an
 *  object URL, for FontFace registration so the editor canvas shows TRUE
 *  brand typography. Callers should revoke the URL after the face loads. */
export async function gdFontBlob(name: string, brand?: string | null): Promise<string> {
  return blobUrl(
    `/api/gd/fonts/${encodeURIComponent(name)}${brand ? `?brand=${encodeURIComponent(brand)}` : ""}`,
  );
}

/** Upload an image for a run. role="subject"/"background": the deterministic
 *  composite modes — store the returned `ref` via gdUpdateConfig
 *  ({ subject_asset_ref } / { background_asset_ref }) and generate with variant
 *  "UPLOAD" (Pillow composite, no image model). role="prompt": an image the
 *  user attached WITH the brief — the backend appends it to
 *  config.prompt_image_refs (max 3, deduped) and Stage-1/2 AI generation
 *  manipulates/incorporates it as the brief directs. */
export async function gdSubjectUpload(
  runId: string,
  file: File,
  role: "subject" | "background" | "prompt" = "subject",
): Promise<{ ref: string }> {
  const form = new FormData();
  form.append("file", file);
  return sendForm<{ ref: string }>(`/api/gd/runs/${runId}/subject/upload?role=${role}`, form);
}

/* ---------------- Creative Agent (brochures / decks / carousels / blogs) --- */
// Standard social posts use the Graphics Studio editor (gd* above). Everything
// else routes to the dedicated Creative Agent: plan → review → generate a real
// PDF / PPTX / image set, manually or autonomously. Backed by /api/creative.
//
// Brochure and flyer carry more than the other three: the plan is a list of
// pages made of text slots, facts the user supplied are printed as written,
// and each made page comes back with a preview and its flags. Every field of
// that contract is optional here on purpose — the frontend deploys minutes
// before the backend (Vercel 1 min vs Cloud Run 4–6 min), and a screen that
// reads a field the old reply does not carry must say so, never invent it.

export interface CreativeTypeMeta {
  key: string;
  label: string;
  aspect_ratio: string;
  orientation: string;
  multi_frame: boolean;
  output_format: "image" | "image_set" | "pdf" | "pptx";
  notes: string;
  unit: string;
  default_count: number;
  min_count: number;
  max_count: number;
}

export interface CreativeStep {
  key: string;
  label: string;
  detail: string;
}

export interface CreativeDecision {
  step: string;
  decision: string;
  rationale: string;
  source: "agent" | "user";
  timestamp: string;
}

/** The two paper sizes a brochure or flyer is made at. */
export type CreativePaperSize = "letter" | "a4";

export interface CreativeArtifact {
  name: string;
  mime: string;
  ref: string;
  bytes: number;
  url: string;
  /** False when the file is not wholly a model's work; `fallback_reason` is
   *  the backend's own sentence for why. */
  ai?: boolean;
  fallback_reason?: string | null;
  /** Brochure and flyer PDFs. `photos_ai` is about the photos only — false
   *  when a page carries a stand-in the image model did not make.
   *  `copy_source` says who wrote the words; `paper_size` and `page_count` are
   *  what the file was made at. */
  photos_ai?: boolean;
  copy_source?: string;
  paper_size?: string;
  page_count?: number;
}

/* What the user supplied, printed as written. The planner never rewrites
   these; a part it could not place comes back in `plan.unplaced_copy`. */
export interface CreativeContact { name?: string; phone?: string; email?: string; website?: string; address?: string }
export interface CreativeTestimonial { quote?: string; author?: string; role?: string }
export interface CreativeEventFacts { date?: string; time?: string; venue?: string; speaker?: string }
export interface CreativeCta { label?: string; url?: string }

export interface CreativeFacts {
  contact?: CreativeContact;
  testimonial?: CreativeTestimonial;
  /** The user's own copy, already split into parts on blank lines. */
  final_copy?: string[];
  /** "exact_only": the plan holds only the user's words (`plan.source` is
   *  then "manual"). */
  copy_mode?: "assist" | "exact_only";
  event?: CreativeEventFacts;
  price_line?: string;
  cta?: CreativeCta;
}

/** An optional extra the piece could carry that the user has not given.
 *  `key` is a facts path ("contact.phone", "testimonial", "event.date"…). */
export interface CreativeNeed {
  key: string;
  label: string;
  /** The plan page it would land on, and the slots it would fill there. Null
   *  page and no slots when it needs a page of its own. */
  page_index?: number | null;
  slot_keys?: string[] | null;
  status?: "open" | "filled";
}

/** Something the plan left out because it was not supplied. `key` is the key
 *  of the question that asked for it. */
export interface CreativeLeftOut {
  key: string;
  label: string;
}

export interface CreativePlanSlot {
  key: string;
  label: string;
  value: string;
  multiline?: boolean;
  /** The suggested length. Longer text is set smaller, within limits. */
  max_chars?: number | null;
  /** Whose words: "user" (supplied, printed as given), "agent" (the agent's
   *  wording of supplied material) or "brand" (from the brand kit). */
  origin?: string;
  optional?: boolean;
}

/** One plan page as the review draws it: `plan.slot_pages[]`. `index` is the
 *  plan index (0 = the cover, or the flyer) — the name save, render and
 *  refusals use for the page. */
export interface CreativePlanPage {
  index: number;
  title: string;
  template?: string;
  slots: CreativePlanSlot[];
  image?: { kind: string; scene?: string | null } | null;
}

export interface CreativePageFlag {
  code: string;
  message: string;
}

/** One rendered page of a brochure or flyer. Copy that continues onto another
 *  page gives two rendered pages one `plan_index`: that is the plan page whose
 *  words they carry. */
export interface CreativeRunPage {
  index: number;
  plan_index?: number;
  title: string;
  /** "waiting" | "making" | "done". */
  status?: string;
  preview_url?: string | null;
  flags?: CreativePageFlag[];
}

/** One thing the planner asks for instead of inventing it. */
export interface CreativeQuestion {
  key: string;
  question: string;
  why?: string;
  example?: string;
  /** A short name, for lists of what was left out. */
  label?: string;
  /** "line" (one answer), "list" (several, one per line) or "choice". */
  kind?: string;
  choices?: { value: string; label: string }[];
}

/** A round of questions: what the run holds while it waits for answers, and
 *  no plan. `round` counts from 1. */
export interface CreativeQuestionRound {
  status: string;
  questions: CreativeQuestion[];
  /** What the planner did find in the brief, the details and the brand kit. */
  understood?: string[];
  round?: number;
  reason?: string;
  variant?: string;
}

export interface CreativePlan {
  creative_type: string;
  count: number;
  /** Brochure and flyer: "llm" (the agent wrote words on these pages) or
   *  "manual" (none of the words are the agent's). The other three types say
   *  "agent+llm" or "template". */
  source: string;
  grounded: boolean;
  rationale: string;
  decisions: CreativeDecision[];
  frames?: { index: number; role: string; headline: string; body: string; visual: string }[];
  slides?: { index: number; title: string; bullets: string[]; notes: string }[];
  cover?: { title: string; subtitle?: string; visual?: string };
  inline?: { caption: string; visual: string }[];
  /* Brochure and flyer: the planner's template-shaped plan (`type`, `source`,
     `cover`, `pages`, `variant`… — `creative/types.py` on the backend) plus
     the view the API adds for the client: `slot_pages`, `needs` rows,
     `unplaced_copy`, `left_out`, `dropped_copy`, `paper_size`, `image_count`.
     The client reads the view; the template-shaped `pages` are not its to
     interpret. */
  type?: "brochure" | "flyer";
  pages?: unknown[];
  /** Every printed page in order, cover first, each as text slots. */
  slot_pages?: CreativePlanPage[];
  needs?: CreativeNeed[];
  /** Parts of the USER's own copy the plan could not place. Theirs to paste. */
  unplaced_copy?: string[];
  left_out?: CreativeLeftOut[];
  /** Lines the AGENT drafted that could not be traced to anything the user
   *  gave, so the planner dropped them. Never the user's copy, and never
   *  offered back for pasting. */
  dropped_copy?: string[];
  /** Paid image calls for the whole document — not one per page. */
  image_count?: number;
  /** Flyer: "event" | "service" | "promo". */
  variant?: string;
  paper_size?: string;
}

export interface CreativeProgress {
  done: number;
  /** Rendered pages. More than the plan's pages when copy runs onto another. */
  total: number;
  /** "idle" | "generating" | "failed" | "done". A page being set again also
   *  reads "generating", with `mode: "page_render"`. */
  state?: string;
  mode?: string;
  /** Why it failed, in a sentence written for the reader. */
  reason?: string;
  started_at?: string;
  /** Heartbeat: when the backend last touched this generation. */
  updated_at?: string;
  /** The server's own verdict that a "generating" run has stopped beating and
   *  may be made again. Never inferred on the client: a timer that guessed
   *  wrong during a long but live generation would bill twice. */
  stale?: boolean;
  /** The press this generation belongs to. */
  press_id?: string;
  spend?: { image_calls?: number | null; pages_rendered?: number };
}

export interface CreativeRun {
  id: string;
  user_id: string;
  brand_id: string;
  brand_name: string;
  creative_type: string;
  output_format: string;
  /** Carousel only: "text" (per-slide copy) or "images_only" (image + logo). */
  text_mode?: "text" | "images_only";
  autonomous: boolean;
  autonomous_ack: boolean;
  /** "AWAITING_ANSWERS": the planner asked instead of writing — `questions`
   *  holds the round and `plan` is null. */
  state: "INTENT" | "STRATEGY" | "LAYOUT" | "OUTPUT" | "DONE" | "AWAITING_ANSWERS";
  brief: string;
  intent: Record<string, unknown>;
  plan: CreativePlan | null;
  /** Saving edits clears it: an edited plan is approved again before it is made. */
  plan_approved: boolean;
  references: RefRecord[];
  grounding: string;
  decision_log: CreativeDecision[];
  artifacts: CreativeArtifact[];
  /** Live generation progress (present while/after Step 4 runs). */
  progress?: CreativeProgress;
  /** Brochure and flyer: one row per rendered page. */
  pages?: CreativeRunPage[];
  /** Brochure and flyer: the open question round, or null. */
  questions?: CreativeQuestionRound | null;
  question_round?: number;
}

export interface CreativeTypesReply {
  types: CreativeTypeMeta[];
  steps: CreativeStep[];
  autonomous_warning: string;
  engines: Record<string, boolean>;
  /** The paper sizes the backend makes brochures and flyers at. Absent on a
   *  backend that does not take a size, and then none is offered. */
  paper_sizes?: string[];
  default_paper_size?: string;
}

export const creativeTypes = () => getJson<CreativeTypesReply>("/api/creative/types");

/** What a brochure or flyer run takes beyond the brief. `page_count` is the
 *  printed pages, cover included, and a brochure's only (a flyer with one is
 *  refused); leave it out to let the agent decide. It is honoured when the
 *  material can fill it — otherwise the planner asks. */
export interface CreativePieceInputs {
  facts?: CreativeFacts;
  paper_size?: CreativePaperSize;
  page_count?: number | null;
}

export const creativeCreate = (body: {
  creative_type: string;
  brand_id?: string | null;
  brief?: string;
  autonomous?: boolean;
  text_mode?: "text" | "images_only";
} & CreativePieceInputs) => postJson<CreativeRun>("/api/creative/runs", body);

export const creativeGet = (id: string, opts?: RequestOptions) =>
  getJson<CreativeRun>(`/api/creative/runs/${id}`, opts);

/** Change what an open run was asked for, before planning it again. `facts`
 *  and `page_count` replace what the run holds when sent; a new brief starts
 *  the planner's questions afresh. */
export const creativeIntent = (id: string, body: { brief?: string } & CreativePieceInputs) =>
  postJson<CreativeRun>(`/api/creative/runs/${id}/intent`, body);

export const creativeAcknowledge = (id: string) =>
  postJson<CreativeRun>(`/api/creative/runs/${id}/acknowledge`, {});

/** Plan the run. For a brochure or flyer the reply is a plan, or — when the
 *  material is thin — a round of questions and no plan (`state:
 *  "AWAITING_ANSWERS"`). `proceed_with_gaps` plans without asking, leaving
 *  out what is missing; when even that is not possible the call is refused
 *  with `code: "not_enough_material"`. */
export const creativePlan = (
  id: string,
  body: { count?: number | null; use_llm?: boolean; flyer_kind?: string; proceed_with_gaps?: boolean } = {},
) => postJson<CreativeRun>(`/api/creative/runs/${id}/plan`, body);

/** An answer to one of the planner's questions: text, or lines for a list. */
export type CreativeAnswer = string | string[];

/** Answer the planner's questions and plan again. The reply is the whole run:
 *  a plan, or the questions still open. Same `proceed_with_gaps` and
 *  `not_enough_material` as `creativePlan`. */
export const creativeAnswer = (
  id: string,
  body: { answers: Record<string, CreativeAnswer>; proceed_with_gaps?: boolean },
) => postJson<CreativeRun>(`/api/creative/runs/${id}/answers`, body);

/** Carousel text mode: push the user's exact per-slide headline/sub-text into the
 *  plan before generation. */
export const creativeUpdatePlanText = (
  id: string,
  frames: { index: number; headline?: string; body?: string }[],
) => postJson<CreativeRun>(`/api/creative/runs/${id}/plan/text`, { frames });

/** One page's edited words: only the slots that changed. */
export interface CreativePageEdit {
  index: number;
  slots: { key: string; value: string }[];
}

/** Brochure and flyer: save slot edits, supplied facts and the paper size in
 *  one call. Slots not named are left as they were, the facts sent replace
 *  the run's, and the reply's plan is the truth — and needs approving again.
 *  Text that cannot fit even at the smallest size is refused with `code:
 *  "text_cannot_fit"` and `errors: [{page_index, slot_key, chars_over}]`;
 *  while a generation runs it is refused with `generation_in_progress`. */
export const creativeSavePlan = (
  id: string,
  body: { pages?: CreativePageEdit[]; facts?: CreativeFacts; paper_size?: CreativePaperSize },
) => postJson<CreativeRun>(`/api/creative/runs/${id}/plan/text`, body);

export const creativeApprove = (id: string) =>
  postJson<CreativeRun>(`/api/creative/runs/${id}/plan/approve`, {});

/** `pressId` names the press that asked for this generation, so a second call
 *  while one is running is refused with `code: "generation_in_progress"`
 *  instead of paying for the images twice. */
export const creativeGenerate = (id: string, pressId?: string) =>
  postJson<CreativeRun>(`/api/creative/runs/${id}/generate`, pressId ? { press_id: pressId } : {});

/** Set one made page again from its words; `index` is the plan index.
 *  Generates no image; the reply is the whole run, rebuilt with the photos
 *  the last make used. Refuses text that cannot fit the same way
 *  `creativeSavePlan` does, and with `code: "photos_missing"` when those
 *  photos are no longer held. */
export const creativeRenderPage = (
  id: string,
  index: number,
  slots: { key: string; value: string }[],
) => postJson<CreativeRun>(`/api/creative/runs/${id}/pages/${index}/render`, { slots });

export const creativeAutonomous = (
  id: string,
  body: { count?: number | null; use_llm?: boolean } = {},
) => postJson<CreativeRun>(`/api/creative/runs/${id}/autonomous`, body);

export const creativeOverride = (id: string) =>
  postJson<CreativeRun>(`/api/creative/runs/${id}/override`, {});

/** Download a produced artifact (PDF/PPTX/PNG/zip) with the auth header, as an
 *  object URL (callers should revoke it after triggering the download). */
export async function creativeArtifactBlob(url: string): Promise<string> {
  return blobUrl(url);
}

/* ----------------------- Marketing Research agent ------------------------ */
// Backed by /api/mr. Data enters via CSV export upload; reports render as HTML.

export type MrPlatform = "google_ads" | "meta" | "hubspot";

export const MR_REPORT_KINDS = [
  "daily_summary",
  "weekly_summary",
  "monthly_summary",
  "quarterly_summary",
  "threshold_alert",
  "competitor_digest",
  "opportunity_report",
  "utm_attribution",
  "icp_signal",
  "daily_movement",
] as const;
export type MrReportKind = (typeof MR_REPORT_KINDS)[number];

/** The two board kinds, deliberately kept out of `MR_REPORT_KINDS`.
 *
 *  Those ten are the campaign reports: one period, a model-written narrative,
 *  built one at a time at `POST /api/mr/reports/{kind}` — which answers 422 for
 *  a board kind and names the route that does build it. The board report takes
 *  **two** periods, is nobody's narrative (it is the roll-up tab's own
 *  arithmetic) and comes from `POST /api/mr/board-report`.
 *
 *  They do share the one run rail, so `GET /api/mr/runs` lists them and
 *  `GET /api/mr/runs/{id}` reads them back — which is why the run types below
 *  accept both, and why a panel that maps a run to a label has to handle a kind
 *  that is not one of the ten. */
export const MR_BOARD_KINDS = ["board_report", "board_report_comparison"] as const;
export type MrBoardKind = (typeof MR_BOARD_KINDS)[number];

/** The vendor performance report, also kept out of the ten: one month, built
 *  at `POST /api/mr/vendor-report` (which `POST /api/mr/reports/{kind}` names
 *  with a 422), no model in it, and filed on the same run rail. */
export const MR_VENDOR_KINDS = ["vendor_report"] as const;
export type MrVendorKind = (typeof MR_VENDOR_KINDS)[number];

/** Any kind the run rail can hand back. */
export type MrAnyReportKind = MrReportKind | MrBoardKind | MrVendorKind;

export const isBoardKind = (kind: string): kind is MrBoardKind =>
  (MR_BOARD_KINDS as readonly string[]).includes(kind);

export const isVendorKind = (kind: string): kind is MrVendorKind =>
  (MR_VENDOR_KINDS as readonly string[]).includes(kind);

/** One of the ten campaign kinds — the only ones the narrative reader opens. */
export const isCampaignKind = (kind: string): kind is MrReportKind =>
  (MR_REPORT_KINDS as readonly string[]).includes(kind);

export interface MrDataGap {
  source: string;
  message: string;
}

export interface MrIngestResult {
  dataset_id: string;
  platform: string; // MrPlatform for CSVs, "pdf:<filename>" for PDF uploads
  metrics: number;
  leads: number;
  gaps: MrDataGap[];
}

export interface MrDataset {
  id: string;
  platform: string;
  generated_at?: string | null;
  metrics: number;
  leads: number;
  gaps: MrDataGap[];
  /** Who brought the file in. Optional: a backend that keeps one copy per
   *  person never sent it. */
  created_by?: string | null;
  /** Whether THIS caller may delete it. `false` means the delete would answer
   *  403, so a control that deletes must not be drawn; absent means the backend
   *  has no opinion and the control is drawn as it always was. The hub's Data
   *  panel lists these files and has no delete control, so nothing there reads
   *  this yet. */
  can_delete?: boolean;
}

export interface MrConnector {
  key: string;
  label: string;
  logo: string | null;
  category: string;
  status: "connected" | "needs_setup" | "available";
  detail: string;
}

export interface MrConfig {
  spreadsheet_id: string;
  spreadsheet_url: string;
  year: number;
  competitors: { name: string; url: string }[];
  schedule: { report: string; cadence: string }[];
  thresholds: Record<string, number>;
}

export interface MrReport {
  id: string;
  kind: MrReportKind;
  generated_at: string;
  user_id: string;
  agent_id: string;
  sources?: MrSource[];
  structured: Record<string, unknown>;
  markdown: string;
  html: string;
}

export interface MrRunSummary {
  /** Both the ten campaign kinds and the two board kinds come back here — one
   *  run rail, one listing. A caller that maps this to a label must survive a
   *  kind it has no entry for. */
  id: string;
  kind: MrAnyReportKind;
  generated_at: string;
  period?: string | null;
}

export type MrMetricStatus = "good" | "warn" | "bad" | "na";

export interface MrChannelAgg {
  spend: number;
  leads: number;
  qualified_leads: number;
  demos_booked: number;
  demos_completed: number;
  cost_per_lead?: number | null;
  cost_per_qualified_lead?: number | null;
  cost_per_demo_booked: number | null;
  cost_per_demo_completed: number | null;
  cac?: number | null;
  goal?: {
    cpd_booked_low: number;
    cpd_booked_high: number;
    cpd_completed_low: number;
    cpd_completed_high: number;
  } | null;
  status?: Partial<Record<string, MrMetricStatus>>;
}

export interface MrFlagGroup {
  metric: string | null;
  level: string;
  count: number;
  text: string;
}

export interface MrSource {
  platform: string;
  generated_at: string | null;
  metrics: number;
  leads: number;
}

export interface MrOverview {
  has_data: boolean;
  month: string | null;
  totals: MrChannelAgg | null;
  channels: Record<string, MrChannelAgg>;
  flag_summary: MrFlagGroup[];
  /** The lead sheet's month block for the overview month (null until connected). */
  lead_quality?: MrLeadMonth | null;
  sources: MrSource[];
}

export const mrOverview = () => getJson<MrOverview>("/api/mr/overview");

export interface MrDeltaField { delta: number | null; mtd: number | null; corrected: boolean }
export interface MrRateField { value: number | null; mode: "recomputed" | "mtd" }
export interface MrDeltaBlock {
  additive: Record<string, MrDeltaField>;
  rates: Record<string, MrRateField>;
}
export interface MrVendorDelta {
  vendor: string;
  vendor_slug: string;
  date: string;
  since: string | null;
  days: number;
  month_start: boolean;
  corrected: boolean;
  blocks: { team_overall: MrDeltaBlock; channels: Record<string, MrDeltaBlock> };
}
export interface MrSnapshotCaptureResult {
  date: string;
  tabs: { tab: string; slug?: string; captured?: boolean; skipped?: boolean; error?: string }[];
  exported: string[];
}
export interface MrSnapshotMeta {
  vendor: string; vendor_slug: string; gid: number; date: string; month: string; captured_at: string;
}

export const mrSnapshotCapture = () =>
  postJson<MrSnapshotCaptureResult>("/api/mr/snapshots/capture", {});
export const mrSnapshotDeltas = () => getJson<MrVendorDelta[]>("/api/mr/snapshots/deltas");
export const mrSnapshots = () => getJson<MrSnapshotMeta[]>("/api/mr/snapshots");

export interface MrSnapshotDoc {
  vendor: string; vendor_slug: string; gid: number; date: string; month: string; captured_at: string;
  canonical: { team_overall: Record<string, unknown>; channels: Record<string, Record<string, unknown>> };
}
export interface MrVendorDetail {
  vendor: string; vendor_slug: string; gid: number;
  dates: string[];
  snapshot: MrSnapshotDoc;
  delta: MrVendorDelta;
}
export const mrVendorDetail = (slug: string, date?: string, opts?: RequestOptions) =>
  getJson<MrVendorDetail>(`/api/mr/snapshots/vendor/${slug}${date ? `?date_iso=${date}` : ""}`, opts);

export interface MrMonthRow {
  month: string; spend: number; leads: number; qualified_leads: number;
  demos_booked: number; demos_completed: number; cpql: number | null;
}
export interface MrChannelPoint { month: string; spend: number; leads: number; qualified_leads: number }
export interface MrTrendVendor {
  vendor: string; spend_mtd: number; leads: number; qualified_leads: number;
  cpql: number | null; spend_series: { month: string; spend: number }[];
}
/** `kind` is the routing key — the board sends pace to the hero and efficiency to
 *  the vendor chart. Never re-derive it by matching words in `text`: the pace
 *  sentence mentions "qualified leads" and used to match both. */
export interface MrInsight {
  kind?: "pace" | "efficiency" | "mover";
  level: "good" | "warn" | "info";
  text: string;
}
export interface MrTrends {
  has_data: boolean; month: string | null;
  monthly: MrMonthRow[];
  channels: Record<string, MrChannelPoint[]>;
  vendors: MrTrendVendor[];
  insights: MrInsight[];
}
export const mrTrends = () => getJson<MrTrends>("/api/mr/trends");

export interface MrPortfolio {
  date: string; month: string; vendors: number;
  total_budget: number; total_spend: number; budget_utilized_pct: number | null;
  leads: number; qualified_leads: number; cost_per_qualified_lead: number | null;
  qual_demos_booked: number; cost_per_qual_demo_booked: number | null;
  demos_completed: number; cost_per_demo_completed: number | null;
  show_rate_pct: number | null; services_sold: number;
  pacing: { day: number; days_in_month: number; expected_pct: number };
  benchmarks: { cpqdb_max: number; ql_ratio_min: number; show_rate_min: number; cac_target: number; cpql_red: number };
}
export const mrPortfolio = (opts?: RequestOptions) =>
  getJson<MrPortfolio>("/api/mr/snapshots/portfolio", opts);

/* Lead-analysis sheet: per-vendor Meeting Outcome / Deal Stage picture + the
   five lead-quality flags. Auto-detected from any connected workbook. */
export interface MrLeadFlag { level: string; message: string; metric: string }
export interface MrLeadVendor {
  campaign: string; slug: string; matched_vendor: string | null;
  booked: number; completed: number; no_show: number; canceled: number;
  bad_lead: number; pending: number; other: number; resolved: number;
  completed_rate_pct: number | null; no_show_rate_pct: number | null;
  canceled_rate_pct: number | null; bad_lead_rate_pct: number | null;
  deal_stages: Record<string, number>;
  services_sold: number; amount: number; mrr: number;
  brands: Record<string, number>; sources: Record<string, number>;
  tracker: {
    leads: number; qualified_leads: number; demos_booked: number;
    ql_ratio_pct: number | null; booking_rate_pct: number | null;
  } | null;
  flags: MrLeadFlag[];
  story: string;
}
export interface MrLeadTotals {
  booked: number; completed: number; no_show: number; canceled: number;
  bad_lead: number; pending: number; other: number; resolved: number;
  completed_rate_pct: number | null; no_show_rate_pct: number | null;
  canceled_rate_pct: number | null; bad_lead_rate_pct: number | null;
  services_sold: number; amount: number; mrr: number;
  brands: Record<string, number>; sources: Record<string, number>;
}
export interface MrLeadMonth {
  vendors: MrLeadVendor[];
  totals: MrLeadTotals;
  flag_count: number;
}
export interface MrLeadAnalysis {
  has_data: boolean;
  hint?: string;
  generated_at?: string;
  source_label?: string;
  tab?: string;
  gaps?: string[];
  months?: Record<string, MrLeadMonth>;
  latest_month?: string | null;
  unmatched_campaigns?: string[];
}
export const mrLeadAnalysis = () => getJson<MrLeadAnalysis>("/api/mr/lead-analysis");

/** Upload one platform's CSV export and normalize it into a dataset. */
export async function mrIngest(file: File, platform: MrPlatform): Promise<MrIngestResult> {
  const form = new FormData();
  form.append("file", file);
  form.append("platform", platform);
  return sendForm<MrIngestResult>("/api/mr/ingest", form);
}

export interface MrSheetTabResult {
  tab: string;
  dataset_id?: string;
  metrics?: number;
  gaps?: MrDataGap[];
  error?: string;
}
export interface MrSheetIngestResult {
  spreadsheet_id: string;
  year: number;
  tabs: MrSheetTabResult[];
  /** "ok" | "partial" | "fresh".
   *
   *  "partial" means some component kept its PREVIOUS data.
   *
   *  "fresh" (HTTP 200, `tabs: []`, nothing ingested) means the cron or a
   *  colleague already pulled the team's workbook data within the last couple
   *  of minutes, so nothing was fetched. It is a success — and, being newer
   *  than any pull this reader could make, the reply carries `last_pulled_at`.
   *  Older backends never send it. */
  status?: string;
  /** Why, in plain words. The backend has always sent these; the console used
   *  to drop them, which is how a pull that ingested zero tracker tabs still
   *  reported success and left weeks-old figures on screen. */
  degraded?: string[];
  ingested?: number;
  /** ISO time of the pull a "fresh" reply stands on. Optional: absent on every
   *  other status and on every backend that predates the cooldown. */
  last_pulled_at?: string | null;
}

/** Pull Legal Soft's live Google-Sheets performance tracker (brand tabs).
 *
 *  `force` bypasses the "already fresh" cooldown. It is sent only when a reader
 *  has just been told the data is up to date and chose to pull anyway — a
 *  normal pull sends no `force` at all, so an older backend never sees it. */
export const mrIngestSheet = (
  body: { gid?: string; brand?: string; year?: number; force?: boolean } = {},
) => postJson<MrSheetIngestResult>("/api/mr/ingest-sheet", body);

export const mrDatasets = () => getJson<MrDataset[]>("/api/mr/datasets");

/** Remove one ingested file/pull; its numbers leave the dashboard immediately. */
export async function mrDeleteDataset(id: string): Promise<void> {
  await deleteJson<{ deleted: string }>(`/api/mr/datasets/${id}`);
}

/** Upload a PDF report — text is extracted and metrics parsed into a dataset. */
export async function mrIngestPdf(file: File): Promise<MrIngestResult> {
  const form = new FormData();
  form.append("file", file);
  return sendForm<MrIngestResult>("/api/mr/ingest-pdf", form);
}

export const mrConnectors = (opts?: RequestOptions) =>
  getJson<MrConnector[]>("/api/mr/connectors", opts);

export const mrConfig = () => getJson<MrConfig>("/api/mr/config");

export interface MrChannelGoalFields {
  cpd_booked_low: number; cpd_booked_high: number;
  cpd_completed_low: number; cpd_completed_high: number;
  completed_demo_pct: number;
}
export interface MrTargets {
  thresholds: Record<string, number>;
  channel_goals: Record<string, MrChannelGoalFields>;
  edited: boolean;
}
export const mrGetTargets = () => getJson<MrTargets>("/api/mr/targets");
export const mrSaveTargets = (body: {
  thresholds?: Record<string, number>;
  channel_goals?: Record<string, Partial<MrChannelGoalFields>>;
  reset?: boolean;
}) => postJson<MrTargets>("/api/mr/targets", body);

export interface MrTabProfile {
  title: string;
  gid: number;
  kind: string;
  granularity: string;
  date_range: string | null;
  platforms: string[];
  metrics: string[];
  summary: string;
  useful: boolean;
  hidden: boolean;
}

/** One figure the answer stands on, keyed by the `[f12]`-style marker the answer
 *  text carries. The console prints where it came from — never the value: the
 *  answer already says the number, and reformatting it here would be a second
 *  opinion about a unit this type does not pin down. */
export interface MrAskFact {
  id: string;
  label: string;
  value?: number | string | null;
  unit?: string | null;
  /** The tab it was read from — namespaced `<sheet> · <tab>` for a secondary sheet. */
  tab: string;
  /** `YYYY-MM`, or the label the backend wrote. */
  month?: string | null;
  /** What kind of figure it is: month to date, a total, a daily value, … */
  basis?: string | null;
}

/** A tab the read cut short: `rows` is how many rows were left out of it. */
export interface MrAskOmission {
  tab: string;
  rows: number;
}

/** What `POST /api/mr/ask` answers.
 *
 *  Every field after `used_tabs` is optional and MUST be read with a default:
 *  Vercel ships in about a minute and Cloud Run in four to six, so this console
 *  runs against a backend that has not started sending them for a window on
 *  every deploy. Absent reads as "this backend said nothing", which is never
 *  the same as "this was checked" — see `askProvenance`, `askPeriodLabel`,
 *  `askCaveat` and `citeTokens` in `components/console/mr/format.ts`, the one
 *  place that decides what each absence means. */
export interface MrAskAnswer {
  question: string;
  /** Kept for old readers. On an older backend this is often the granularity
   *  the question implied ("monthly"), not a period — the console reads
   *  `period_label` instead and shows nothing when it is absent. */
  timeframe: string | null;
  answer: string;
  used_tabs: string[];
  /** `false` when the text is the workbook's own listing rather than a model's
   *  answer. Absent reads as `true`: an older backend sent the text and nothing
   *  else, and a model wrote it. */
  ai?: boolean;
  /** Why it is not model-written, in the backend's words. */
  fallback_reason?: string | null;
  /** The period the question resolved to, ready to print ("July 2026"). */
  period_label?: string | null;
  /** The figures the answer's `[id]` markers point at. */
  facts?: MrAskFact[];
  /** Numbers in the answer text that could not be matched to a fact. */
  unverified_numbers?: string[];
  /** Tabs the read left rows out of. */
  omitted?: MrAskOmission[];
}

export interface MrSheetSource {
  id: string;
  label: string;
  primary: boolean;
  include_in_dashboard: boolean;
  added_at?: string;
  /** Who connected it. `null` on rows written before the field existed — "no
   *  store ever recorded an owner", which is not the same as "owned by nobody"
   *  and is why those rows stay listed for everyone. */
  added_by?: string | null;
  /** Whether **this** caller may disconnect it. `DELETE /api/mr/sources/{id}`
   *  answers 403 when it is false, so the console has to stop offering the
   *  button rather than let the click earn the error.
   *
   *  Optional on purpose: this field and the 403 shipped together, so a reply
   *  without it came from a backend that has no gate at all — see
   *  `mayDisconnect` in `components/console/mr/format.ts`, which is the one
   *  place that decides what absence means. */
  can_remove?: boolean;
}
export interface MrSheetSources {
  enabled: boolean;
  service_account: string;
  sources: MrSheetSource[];
}

export const mrSources = () => getJson<MrSheetSources>("/api/mr/sources");

/** Connect another Google Sheet by pasted link; returns the agent's first-pass read of its tabs. */
export const mrAddSource = (url: string) =>
  postJson<{ source: MrSheetSource; tabs: MrTabProfile[]; tab_count: number }>("/api/mr/sources", { url });

/** Disconnect a secondary sheet — the agent stops reading it immediately. */
export async function mrDeleteSource(id: string): Promise<void> {
  await deleteJson<{ removed: string }>(`/api/mr/sources/${id}`);
}

export const mrWorkbook = () => getJson<{ tabs: MrTabProfile[]; count: number }>("/api/mr/workbook");

export const mrWorkbookScan = () =>
  postJson<{ tabs: MrTabProfile[]; count: number }>("/api/mr/workbook/scan", {});

export const mrAsk = (question: string, timeframe?: string) =>
  postJson<MrAskAnswer>("/api/mr/ask", { question, timeframe });

export interface MrReportPeriod {
  period: string;   // "2026-07" | "2026-Q3"
  label: string;    // "July 2026" | "Q3 2026"
  current: boolean; // the month/quarter containing yesterday
}

export interface MrReportPeriods {
  months: MrReportPeriod[];
  quarters: MrReportPeriod[];
}

export const mrReportPeriods = () =>
  getJson<MrReportPeriods>("/api/mr/report-periods");

export const mrBuildReport = (kind: MrReportKind, period?: string) =>
  postJson<MrReport>(`/api/mr/reports/${kind}`, period ? { period } : {});

export const mrListRuns = () => getJson<MrRunSummary[]>("/api/mr/runs");

export const mrGetRun = (id: string) => getJson<MrReport>(`/api/mr/runs/${id}`);

/* -------------------------------- board report ---------------------------- */

/** One published row of the ledger. A single-period report fills `value`; a
 *  comparison fills `a`/`b` and the three derived fields. `null` is **absent**,
 *  never zero — the whole point of the coverage block below. */
export interface MrBoardRow {
  key: string;
  label: string;
  group: string;
  format: string;
  polarity: string;
  basis?: string | null;
  value?: number | null;
  a?: number | null;
  b?: number | null;
  delta?: number | null;
  change_pct?: number | null;
  improved?: boolean | null;
}

/** What one column of the report could fill, and why the rest is blank.
 *
 *  Computed per request against the capture sitting in the store, so it
 *  describes THIS pull rather than the catalog: against production today the
 *  report fills 13 of 38, because the capture predates the roll-up parser
 *  learning the other rows. A thin capture and a thin quarter are different
 *  facts and this is what tells them apart. */
export interface MrBoardCoverageColumn {
  column: string;           // "Q1 2026" — the column heading
  period: string;           // "2026-Q1"
  months: string[];
  filled: string[];         // metric keys that carry a number
  absent: string[];         // metric keys that do not
  absent_reasons: Record<string, string>;  // key -> why, in the reader's terms
  filled_count: number;
  metric_count: number;
}

export interface MrBoardCoverage {
  columns: MrBoardCoverageColumn[];
  metric_count: number;
  /** Why the channel table is withheld rather than zeroed. */
  channel_reconciliation?: string;
}

export interface MrBoardStructured {
  generator: string;
  cache_key: string;
  columns: string[];
  periods: { key: string; label: string; months: string[] }[];
  groups: string[];
  rows: MrBoardRow[];
  /** Period totals the roll-up withheld, each naming the months it withheld
   *  for. A partly-covered period is partial, not shorter. */
  gaps: string[];
  /** The day the figures behind this report were pulled from the sheet. */
  captured_on?: string;
  /** Optional because a backend older than the coverage block simply does not
   *  send it, and "the report did not say" must not render as "0 of 0". */
  coverage?: MrBoardCoverage;
}

/** The board report as it comes off the run rail. Deliberately not `MrReport`:
 *  no model writes any part of this, so it carries no `markdown` and no `html`
 *  — `ai: false` with a reason is the honest provenance, not a degradation. */
export interface MrBoardReport {
  id: string;
  kind: MrBoardKind;
  generated_at: string;
  user_id: string;
  agent_id: string;
  sources?: MrSource[];
  structured: MrBoardStructured;
  ai?: boolean;
  fallback_reason?: string;
  /** True when this exact report (same periods, same capture, same generator)
   *  was already in the store and was handed back rather than derived again. */
  reused?: boolean;
}

/** Build — or re-serve — one board report.
 *
 *  `period` alone gives the one-column report; `compareTo` adds column B. The
 *  two columns are only "A" and "B", so month-vs-month, quarter-vs-quarter and
 *  year-vs-year are the same request. A period is `YYYY-MM`, `YYYY-Qn` or
 *  `YYYY`; a window the tracker holds nothing for is a 422 carrying the
 *  server's own sentence, never a substituted period. `MR_BOARD_REPORT` off
 *  answers 404 — this deployment builds no board reports at all. */
export const mrBuildBoardReport = (period: string, compareTo?: string) =>
  postJson<MrBoardReport>("/api/mr/board-report",
    compareTo ? { period, compare_to: compareTo } : { period });

/** The same run, read back as a board report. Same URL as `mrGetRun` — one run
 *  rail serves both — as a separate function rather than a union return so the
 *  campaign panels keep reading the narrative shape they were written for. The
 *  listing says which kind a run is; that is what picks the reader. */
export const mrGetBoardRun = (id: string) => getJson<MrBoardReport>(`/api/mr/runs/${id}`);

/** The board report as a document. Both endpoints are authenticated, so the
 *  bytes are fetched with the caller's token: an `<a href>` straight to the
 *  endpoint would arrive without one and 401.
 *
 *  The HTML comes back as **text**, for a sandboxed `<iframe srcdoc>` — never
 *  as an object URL. A `blob:` URL opened in a tab runs in this origin, next to
 *  the login token. The PDF is a file to save, so it stays an object URL. */
export const mrBoardReportHtml = (id: string) =>
  fetchText(`/api/mr/board-report/${id}/html`);
export const mrBoardReportPdfUrl = (id: string) =>
  blobUrl(`/api/mr/board-report/${id}/pdf`);

/* ---------------------------- vendor performance -------------------------- */

export interface MrVendorMonth {
  year_month: string; // "2026-09"
  label: string;      // "September 2026"
}

/** The month picker, and the two switches the band reads before it draws. */
export interface MrVendorPeriods {
  /** `MR_VENDOR_REPORT` on this server. Off, the band and every vendor row in
   *  the history are not drawn at all. */
  enabled: boolean;
  /** Whether the PDF renderer is configured. Off, the PDF button is disabled
   *  with a sentence rather than offered and then failed. */
  pdf_available: boolean;
  pdf_unavailable_reason: string | null;
  /** Months with a vendor sweep, newest first. */
  months: MrVendorMonth[];
  /** Which template the next build uses. `null` when the server did not say —
   *  a backend older than team templates, where it is always the built-in. */
  template: MrTemplateLine | null;
}

/** The band's one-line "which template" answer. `kind: null` is the server
 *  saying it could not read its template store — not a claim of the built-in. */
export interface MrTemplateLine {
  kind: string | null;
  number: number | null;
  /** The email the change was recorded under, and the name to show. A
   *  backend older than names sends none; the email stands in. */
  set_by: string | null;
  set_by_name: string | null;
  set_at: string | null;
}

/** What a backend that does not build vendor reports amounts to. */
export const MR_VENDOR_OFF: MrVendorPeriods = {
  enabled: false, pdf_available: false, pdf_unavailable_reason: null, months: [], template: null,
};

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> =>
  (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});

function readTemplateLine(raw: unknown): MrTemplateLine | null {
  if (!raw || typeof raw !== "object") return null;
  const t = obj(raw);
  return { kind: str(t.kind), number: num(t.number), set_by: str(t.set_by),
           set_by_name: str(t.set_by_name), set_at: str(t.set_at) };
}

/** The periods reply, with every field read against a default.
 *
 *  Vercel ships in about a minute and Cloud Run in four to six, so for a few
 *  minutes this console talks to a backend that may send none of these. Absent
 *  `enabled` is OFF (draw nothing); absent `pdf_available` is "ask the server"
 *  — the PDF route answers 503 with its own reason, so an enabled button can
 *  only fail honestly, while a wrongly disabled one would hide a working PDF. */
export function readVendorPeriods(raw: unknown): MrVendorPeriods {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const months = Array.isArray(r.months)
    ? r.months.flatMap((m): MrVendorMonth[] => {
        const ym = (m as Record<string, unknown> | null)?.year_month;
        const label = (m as Record<string, unknown> | null)?.label;
        return typeof ym === "string" && ym
          ? [{ year_month: ym, label: typeof label === "string" && label ? label : ym }]
          : [];
      })
    : [];
  return {
    enabled: r.enabled === true,
    pdf_available: r.pdf_available !== false,
    pdf_unavailable_reason:
      typeof r.pdf_unavailable_reason === "string" ? r.pdf_unavailable_reason : null,
    months,
    template: readTemplateLine(r.template),
  };
}

/** `GET /api/mr/vendor-report/periods`. Answers 200 with `enabled: false` when
 *  the switch is off; a 404 is a backend that predates the route, which for the
 *  panel is the same thing — no band. Anything else is a real failure. */
export async function mrVendorReportPeriods(): Promise<MrVendorPeriods> {
  try {
    return readVendorPeriods(await getJson<unknown>("/api/mr/vendor-report/periods"));
  } catch (e) {
    if (apiStatus(e) === 404) return MR_VENDOR_OFF;
    throw e;
  }
}

/** One figure the report prints as a dash, and why. */
export interface MrVendorMissing {
  metric: string;
  label: string;
  /** The vendors it is missing for, or `"portfolio"` for a portfolio total. */
  vendors: string[] | "portfolio";
  reason: string;
}

/** Which template a run was built with: `{kind, number, id}`, kind `builtin`,
 *  `layout` or `html`. A built-in build made while the team had its own
 *  template says why: `fallback` (the team template failed on this report, with
 *  the reason) or `override_of` (it would have worked; the built-in was chosen). */
export interface MrVendorTemplate {
  kind: string;
  number?: number | null;
  id?: string | null;
  fallback?: { number?: number | null; id?: string | null; reason?: string | null } | null;
  override_of?: { number?: number | null; id?: string | null } | null;
}

/** The parts of `structured` the panel reads. The document itself is the
 *  server's HTML — the panel never re-derives it from these. */
export interface MrVendorStructured {
  year_month?: string;
  month_label?: string;
  /** Optional: a run that does not carry it says nothing about missing
   *  figures, which must not render as "none missing". */
  missing?: MrVendorMissing[];
  [key: string]: unknown;
}

/** A vendor run, as built or as read back off the run rail. `links` and
 *  `reused` come only with a build; the rail's copy has neither. */
export interface MrVendorRun {
  id: string;
  kind: MrVendorKind;
  generated_at: string;
  built_at?: string;
  sweep_date?: string;
  template?: MrVendorTemplate;
  reused?: boolean;
  links?: { html?: string; pdf?: string };
  structured: MrVendorStructured;
  sources?: MrSource[];
  ai?: boolean;
  fallback_reason?: string;
}

/** Build — or re-serve — the vendor report for one month. No `year_month` is
 *  the newest month with a sweep. No `template` is the workspace's active one;
 *  `builtin: true` sends `template: "builtin"`, the only way a build uses the
 *  built-in while the team has its own — the server never swaps it silently.
 *
 *  Refusals are coded: 422 `empty_month` / `invalid_month` /
 *  `invalid_template`, and 409 `template_failed` (with `can_use_builtin`) when
 *  the team template cannot render this report. Nothing is built on either. */
export const mrBuildVendorReport = (yearMonth?: string, opts: { builtin?: boolean } = {}) =>
  postJson<MrVendorRun>("/api/mr/vendor-report", {
    ...(yearMonth ? { year_month: yearMonth } : {}),
    ...(opts.builtin ? { template: "builtin" } : {}),
  });

/** The same run read back off the rail — same URL as `mrGetRun`, typed for
 *  the vendor reader. */
export const mrGetVendorRun = (id: string) => getJson<MrVendorRun>(`/api/mr/runs/${id}`);

/** The vendor report as a document: HTML as text for the sandboxed viewer,
 *  and the PDF as a file to save. */
export const mrVendorReportHtml = (id: string) =>
  fetchText(`/api/mr/vendor-report/${id}/html`);
export const mrVendorReportPdfUrl = (id: string) =>
  blobUrl(`/api/mr/vendor-report/${id}/pdf`);

/* --------------------------- team report templates ------------------------ */
// `/api/mr/report-templates*`. The template is the WORKSPACE's, and any member
// may read a sample, save a version or switch — no admin gate, by the owner's
// decision. Every reply below is read through a function that gives each field
// a default, because for a few minutes after a deploy this console can be
// talking to a backend that sends none of them.

/** One section of a layout: `{type, title, options}`, `type` from the
 *  renderer's section registry. The UI reorders, shows/hides and renames; it
 *  never edits `options` or the theme — those go back to the server untouched. */
export interface MrLayoutSection {
  type: string;
  title: string | null;
  options: Record<string, unknown>;
}

export interface MrLayout {
  /** The sample's colours and fonts. Opaque here: passed back as it came. */
  theme?: Record<string, unknown>;
  sections: MrLayoutSection[];
}

/** A saved template version, or the built-in (`id: "builtin"`). */
export interface MrTemplateVersion {
  id: string;
  kind: string;                 // builtin | layout | html
  number: number | null;
  source_kind: string | null;   // pdf | image | html | builder
  filename: string | null;
  /** Emails, as the change was recorded; `_name` is who to show. A backend
   *  older than names sends none, and the email stands in. */
  created_by: string | null;
  created_by_name: string | null;
  created_at: string | null;
  /** Who last made this version the active one, and when. */
  set_by: string | null;
  set_by_name: string | null;
  set_at: string | null;
  active: boolean;
}

export interface MrTemplatePlaceholder {
  token: string;                // "{{total_spend}}" / "{{table:vendor_scorecard}}"
  /** "Total Spend" / "Vendor scorecard" — for a block, the section's name as
   *  the report prints it. Null from a backend older than the field. */
  title: string | null;
  description: string;
  /** `scalar`, or the section's kind — one of `MR_PLACEHOLDER_KINDS` today;
   *  a kind the server adds later is still a string here, never a crash. */
  kind: string;
  /** A scalar's format (`money`, `pct`, `int`, `date`, `text`). Null for a
   *  block, and from a backend that does not send it — the listing route does
   *  not yet; the description carries the word instead. */
  format: string | null;
  /** The live value from the newest month ("$2,737"); null with no figures. */
  example: string | null;
}

/** The placeholder kinds the renderer's registry has, as the listing sends
 *  them. `cards` is `{{cards:vendor_detail}}`, the per-vendor card grid. */
export const MR_PLACEHOLDER_KINDS = [
  "scalar", "band", "tiles", "chart", "table", "list", "block", "note", "cards",
] as const;
export type MrPlaceholderKind = (typeof MR_PLACEHOLDER_KINDS)[number];

export interface MrTemplateListing {
  enabled: boolean;
  active: MrTemplateVersion | null;
  /** Saved versions, newest first. The built-in is not among them. */
  versions: MrTemplateVersion[];
  placeholders: MrTemplatePlaceholder[];
  examples_from: MrVendorMonth | null;
  /** Sample readings the workspace has left today; null when not said. */
  readings_left_today: number | null;
  readings_per_day: number | null;
  /** The built-in template's own layout, to arrange by hand from without a
   *  round trip. Null from a backend older than the field; the layout route
   *  (`mrTemplateLayout("builtin")`) answers the same thing. */
  default_layout: MrLayout | null;
}

export const MR_TEMPLATES_OFF: MrTemplateListing = {
  enabled: false, active: null, versions: [], placeholders: [], examples_from: null,
  readings_left_today: null, readings_per_day: null, default_layout: null,
};

/** A layout as the server sent it, or null when it is not one. Sections that
 *  are not `{type: string}` are dropped rather than guessed at. */
export function readLayout(raw: unknown): MrLayout | null {
  const r = obj(raw);
  if (!Array.isArray(r.sections)) return null;
  const sections = r.sections.flatMap((s): MrLayoutSection[] => {
    const o = obj(s);
    return typeof o.type === "string" && o.type
      ? [{ type: o.type, title: str(o.title), options: obj(o.options) }]
      : [];
  });
  const theme = obj(r.theme);
  return Object.keys(theme).length ? { theme, sections } : { sections };
}

function readVersion(raw: unknown): MrTemplateVersion | null {
  const v = obj(raw);
  const id = str(v.id);
  if (!id) return null;
  return {
    id,
    kind: str(v.kind) || (id === "builtin" ? "builtin" : "layout"),
    number: num(v.number),
    source_kind: str(v.source_kind),
    filename: str(v.filename),
    created_by: str(v.created_by),
    created_by_name: str(v.created_by_name),
    created_at: str(v.created_at),
    set_by: str(v.set_by),
    set_by_name: str(v.set_by_name),
    set_at: str(v.set_at),
    active: v.active === true,
  };
}

export function readTemplateListing(raw: unknown): MrTemplateListing {
  const r = obj(raw);
  if (r.enabled !== true) return MR_TEMPLATES_OFF;
  const ex = obj(r.examples_from);
  return {
    enabled: true,
    active: readVersion(r.active),
    versions: Array.isArray(r.versions)
      ? r.versions.flatMap((v) => { const read = readVersion(v); return read ? [read] : []; })
      : [],
    placeholders: Array.isArray(r.placeholders)
      ? r.placeholders.flatMap((p): MrTemplatePlaceholder[] => {
          const o = obj(p);
          const token = str(o.token);
          return token
            ? [{ token, title: str(o.title), description: str(o.description) || "",
                 kind: str(o.kind) || "scalar",
                 format: str(o.format),
                 example: typeof o.example === "string" ? o.example : null }]
            : [];
        })
      : [],
    examples_from: str(ex.year_month)
      ? { year_month: str(ex.year_month)!, label: str(ex.label) || str(ex.year_month)! }
      : null,
    readings_left_today: num(r.readings_left_today),
    readings_per_day: num(obj(r.limits).readings_per_day),
    default_layout: readLayout(r.default_layout),
  };
}

/** `GET /api/mr/report-templates`. `enabled: false` (or a 404 from a backend
 *  older than the route) hides everything template-related. */
export async function mrReportTemplates(): Promise<MrTemplateListing> {
  try {
    return readTemplateListing(await getJson<unknown>("/api/mr/report-templates"));
  } catch (e) {
    if (apiStatus(e) === 404) return MR_TEMPLATES_OFF;
    throw e;
  }
}

export interface MrTemplateUpload {
  filename: string | null;
  kind: string | null;
  size: number | null;
}

export interface MrTemplatePreview {
  preview_html: string | null;
  /** Why there is no preview, in words to show. */
  preview_unavailable_reason: string | null;
  /** …and as a code to act on: `no_data` and `store_unavailable` leave Save
   *  open (the server re-checks on save), `template_failed` holds it. Null
   *  with a preview, or from a backend older than the code — where Save stays
   *  open and the server's re-check is the guard. */
  preview_unavailable_code: string | null;
}

/** A PDF, a picture, or a designed HTML page with no placeholders
 *  (`html_sample`), read by the model into a layout. Nothing is saved. */
export interface MrTemplateSampleReading extends MrTemplatePreview {
  source_kind: "pdf" | "image" | "html_sample";
  upload: MrTemplateUpload;
  layout: MrLayout;
  /** For an HTML sample: what the sanitizer took out before the reader saw
   *  it, by kind (`scripts`, `handlers`, `external_urls`…), zero counts
   *  dropped. Empty for a PDF or picture, and from a backend older than it. */
  removed: Record<string, number>;
  /** Sections the sample has that no figures exist for — left out, not invented. */
  unsupported: { title: string; description: string }[];
  /** Every sample section that is not in `layout`, each with why: the
   *  unsupported ones first, then duplicates the reader dropped. Empty when
   *  nothing was left out — and from a backend older than the field, where
   *  `unsupported` is the whole story. */
  left_out: MrLeftOut[];
  matched_count: number | null;
  readings_left_today: number | null;
}

/** One sample section that is not in the template, and the reason. */
export interface MrLeftOut {
  title: string;
  reason: string;
}

/** `left_out` as the extract route sends it — on its 200 body and on its 422
 *  `nothing_matched` body alike. Anything that is not a list is "none said". */
export function readLeftOut(raw: unknown): MrLeftOut[] {
  return Array.isArray(raw)
    ? raw.map((u) => ({ title: str(obj(u).title) || "A section", reason: str(obj(u).reason) || "" }))
    : [];
}

/** One reason an HTML template cannot be saved. */
export interface MrTemplateProblem {
  line: number | null;
  placeholder: string | null;
  message: string;
  suggestion: string | null;
}

/** An HTML file, checked. No model call, no reading spent. */
export interface MrTemplateHtmlCheck extends MrTemplatePreview {
  source_kind: "html";
  upload: MrTemplateUpload;
  /** What a save stores — the file with everything unsafe taken out. */
  sanitized_html: string | null;
  errors: MrTemplateProblem[];
  /** What was taken out, by kind (`scripts`, `handlers`, `external_urls`…). */
  removed: Record<string, number>;
  placeholders_used: string[];
  can_save: boolean;
}

export type MrTemplateReading = MrTemplateSampleReading | MrTemplateHtmlCheck;

function readUpload(raw: unknown): MrTemplateUpload {
  const u = obj(raw);
  return { filename: str(u.filename), kind: str(u.kind), size: num(u.size) };
}

export function readTemplateProblems(raw: unknown): MrTemplateProblem[] {
  return Array.isArray(raw)
    ? raw.map((e) => {
        const o = obj(e);
        return {
          line: num(o.line), placeholder: str(o.placeholder),
          message: str(o.message) || "This template has a problem the server did not describe.",
          suggestion: str(o.suggestion),
        };
      })
    : [];
}

/** The sanitizer's counts, keeping only the kinds that were actually taken out. */
function readRemoved(raw: unknown): Record<string, number> {
  const removed: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj(raw))) {
    if (typeof v === "number" && v > 0) removed[k] = v;
  }
  return removed;
}

function readPreview(r: Record<string, unknown>): MrTemplatePreview {
  return {
    preview_html: typeof r.preview_html === "string" && r.preview_html ? r.preview_html : null,
    preview_unavailable_reason: str(r.preview_unavailable_reason),
    preview_unavailable_code: str(r.preview_unavailable_code),
  };
}

/** The extract answer, either shape. The server decides what the file is from
 *  its bytes; an answer this console cannot read is a failure, not a guess. */
export function readTemplateReading(raw: unknown): MrTemplateReading {
  const r = obj(raw);
  if (r.source_kind === "html") {
    return {
      source_kind: "html",
      upload: readUpload(r.upload),
      sanitized_html: typeof r.sanitized_html === "string" && r.sanitized_html ? r.sanitized_html : null,
      errors: readTemplateProblems(r.errors),
      removed: readRemoved(r.removed),
      placeholders_used: Array.isArray(r.placeholders_used)
        ? r.placeholders_used.filter((p): p is string => typeof p === "string") : [],
      // Absent is "cannot save": a save button the server never offered would
      // only be refused.
      can_save: r.can_save === true,
      ...readPreview(r),
    };
  }
  const layout = readLayout(r.layout);
  if ((r.source_kind === "pdf" || r.source_kind === "image" || r.source_kind === "html_sample") && layout) {
    return {
      source_kind: r.source_kind,
      upload: readUpload(r.upload),
      layout,
      removed: readRemoved(r.removed),
      unsupported: Array.isArray(r.unsupported)
        ? r.unsupported.map((u) => ({ title: str(obj(u).title) || "A section",
                                       description: str(obj(u).description) || "" }))
        : [],
      left_out: readLeftOut(r.left_out),
      matched_count: num(r.matched_count),
      readings_left_today: num(r.readings_left_today),
      ...readPreview(r),
    };
  }
  throw new Error("The server answered the sample in a shape this console does not read. Nothing was saved.");
}

/** Read a sample report — PDF, PNG, JPEG or HTML; the server decides the path.
 *  A PDF or picture is one model call, metered per workspace per day; an HTML
 *  file is checked and costs no reading — unless it has no placeholders at
 *  all, when it is a designed sample and is read like a PDF (`html_sample`). Refusals are coded: 422
 *  `invalid_file` and the reader's upload codes, 413 `too_large` (refused
 *  before auth, on the body's size), 429 `rate_limited`, 503/502 for the reader
 *  itself — each with `billed` and `readings_left_today` — and, for an HTML
 *  file, 503 `check_unavailable` when the checker could not run. */
export async function mrReadTemplateSample(file: File): Promise<MrTemplateReading> {
  const form = new FormData();
  form.append("file", file, file.name);
  return readTemplateReading(await sendForm<unknown>("/api/mr/report-templates/extract", form));
}

/** Preview a layout arranged by hand, in the newest month's real figures.
 *  Nothing is saved. 422 `invalid_layout` carries the reason. */
export async function mrPreviewTemplateLayout(layout: MrLayout): Promise<MrTemplatePreview> {
  return readPreview(obj(await postJson<unknown>("/api/mr/report-templates/preview", { layout })));
}

export type MrTemplateSave =
  | { source_kind: "pdf" | "image" | "html_sample" | "builder"; filename?: string | null; layout: MrLayout }
  | { source_kind: "html"; filename?: string | null; html: string };

/** Save a version for the whole workspace; it becomes the active one. The
 *  server re-checks everything. 422 `template_invalid` (with `errors` for
 *  HTML), `invalid_layout`, `invalid_template`, `too_large`; 413 `too_large`
 *  on the body's size; 503 `check_unavailable` when HTML could not be checked. */
export async function mrSaveTemplate(body: MrTemplateSave): Promise<MrTemplateVersion | null> {
  const r = obj(await postJson<unknown>("/api/mr/report-templates", body));
  return readVersion(r.version) ?? readVersion(r.active);
}

/** One version's sections, to arrange by hand from: `{id, kind, number, layout}`.
 *  `"builtin"` is the built-in's. The version list carries no bodies, so this
 *  is one read when arranging starts. Refusals are coded: 404 `not_found` (not
 *  this workspace's), 422 `not_a_layout` (an HTML version has no sections). */
export interface MrTemplateLayout {
  id: string;
  kind: string;
  number: number | null;
  layout: MrLayout;
}

export async function mrTemplateLayout(id: string): Promise<MrTemplateLayout> {
  const r = obj(await getJson<unknown>(
    `/api/mr/report-templates/${encodeURIComponent(id)}/layout`));
  const layout = readLayout(r.layout);
  if (!layout || !layout.sections.length) {
    throw new Error("The server sent no sections for that template, so there is nothing to arrange.");
  }
  return { id: str(r.id) || id, kind: str(r.kind) || "layout", number: num(r.number), layout };
}

/** Make a saved version — or `"builtin"` — the one the team's next report uses. */
export async function mrActivateTemplate(id: string): Promise<MrTemplateVersion | null> {
  const r = obj(await postJson<unknown>(
    `/api/mr/report-templates/${encodeURIComponent(id)}/activate`, {}));
  return readVersion(r.active);
}

/** The documented HTML starter, as a file to save. The bytes are re-typed as
 *  `application/octet-stream` before they become an object URL: this is a
 *  download, and a `blob:` URL that a browser would render as HTML runs in
 *  this origin. Callers revoke the URL. */
export async function mrTemplateStarterFileUrl(): Promise<string> {
  const blob = await fetchBlob("/api/mr/report-templates/starter.html");
  return URL.createObjectURL(new Blob([blob], { type: "application/octet-stream" }));
}

/** Download-report PDFs — the console panels rendered server-side in the same
 *  format. Returns an object URL ready for an <a download> click. */
async function mrPdfBlobUrl(path: string): Promise<string> {
  return blobUrl(path);
}
export const mrReportPdfUrl = (id: string) => mrPdfBlobUrl(`/api/mr/runs/${id}/pdf`);
export const mrVendorPdfUrl = (slug: string, date?: string) =>
  mrPdfBlobUrl(`/api/mr/snapshots/vendor/${slug}/pdf${date ? `?date_iso=${date}` : ""}`);
export const mrLeadsPdfUrl = (month?: string) =>
  mrPdfBlobUrl(`/api/mr/lead-analysis/pdf${month ? `?month=${month}` : ""}`);

/* ------------------------------ SEO agent (a2) ---------------------------- */

/** One path segment from a value that may have come from the address bar —
 *  the SEO workspace opens `#/w/seo/<brand>/…`, and that brand id reaches
 *  these builders. `encodeURIComponent` keeps a `/` or `?` from adding
 *  segments or a query. A bare `.` or `..` survives it, and the URL parser
 *  resolves those as dot-segments even percent-encoded, so they are refused
 *  outright. Every builder that uses this is `async`, so the refusal is a
 *  rejected promise like any other failure, never a throw at the call site. */
export function pathSegment(value: string): string {
  if (value === "." || value === "..") throw new Error("That brand isn't in the SEO list.");
  return encodeURIComponent(value);
}

export interface SeoBrand {
  id: string;
  name: string;
  domain: string;
  gsc_property: string;
  seeds: string[];
  enabled: boolean;
}

export interface SeoRunNums {
  /** "search-console" = impression-based numbers; "rank-tracking" = live SERP positions only. */
  mode?: "search-console" | "rank-tracking";
  clicks_28d: number;
  clicks_prev_28d: number;
  impressions_28d: number;
  avg_position: number;
  est_potential_clicks: number;
  tracked?: number;
  top3?: number;
  top10?: number;
  unranked?: number;
  moved_up?: number;
  moved_down?: number;
}

export interface SeoBrandCard {
  brand: SeoBrand;
  gsc_connected?: boolean;
  /** The brand's Search Console truth — absent on a backend older than the
   *  console relay, where `gsc_connected` is all there is. */
  gsc?: SeoGscStatus;
  headline?: string | null;
  last_run: {
    at: string;
    summary: SeoRunNums;
    degraded: string[];
    todo_count: number;
    topic_count: number;
  } | null;
}

export interface SeoOverview {
  sources: {
    /** True only when some brand really has Search Console behind it. */
    gsc: boolean;
    /** Whether the Connect button can work on this server. Absent on an older
     *  backend, where the connect flow could not finish — read as false. */
    gsc_connect?: boolean;
    serp: boolean;
  };
  brands: SeoBrandCard[];
}

export type SeoTodoStatus = "todo" | "assigned" | "done";

export interface SeoTodo {
  id: string;
  kind: string;
  page: string;
  query: string;
  action: string;
  why: string;
  est_monthly_clicks: number | null;
  position: number;
  impressions: number | null;
  status: SeoTodoStatus;
  /** Site-review to-dos: content / structure / trust / other; page-advice
   *  items: internal-links / cta. Absent on older runs. */
  category?: string;
  /** Every page this fix applies to — absent ([]) on older runs. */
  pages?: string[];
  /** "page-advice": one Fix-list item standing for advice the page rows used
   *  to repeat. Absent on everything else. */
  origin?: string;
}

export interface SeoTopic {
  keyword: string;
  source: string;
  priority: "high" | "medium" | "low";
  impact: string;
  angle: string;
  volume_est: number | null;
  volume_label: string;
  trend: "rising" | "falling" | "flat" | "new";
  difficulty: string | null;
  est_monthly_clicks: number | null;
  why: string;
  score: number;
  /** Search intent (e.g. "informational", "commercial") — absent on old persisted runs. */
  intent?: string;
  /** True when this topic was excluded from the live Top-10 to avoid cannibalizing an existing page. */
  avoided?: boolean;
  /** Why this topic was avoided, e.g. "overlaps https://example.com/page" — null/absent when not avoided. */
  avoided_reason?: string | null;
  /** For a Google suggestion, the seed it was suggested for — absent on runs
   *  that predate it. */
  from_seed?: string | null;
  /** This keyword is also Fix-list item #n (1-based); the why-text says so. */
  also_in_fix?: number | null;
  /** A typed seed that overlaps an existing page: the page to refresh instead. */
  refresh_url?: string | null;
  /** For a typed seed we already rank top 3 for: "we rank #n", shown in place
   *  of the difficulty chip. Field names provisional — both read. */
  difficulty_label?: string | null;
  own_rank?: number | null;
}

export interface SeoGaTotals {
  sessions: number;
  users: number;
  new_users: number;
  engagement_rate: number;
  avg_session_sec: number;
  pageviews: number;
}

/** Live Google Analytics (GA4) overview — null when GA isn't shared with the service account. */
export interface SeoGa {
  property: string;
  property_name: string;
  totals: SeoGaTotals;
  prev_totals: SeoGaTotals;
  top_pages: { path: string; views: number; sessions: number }[];
  channels: { channel: string; sessions: number; prev_sessions: number }[];
  key_events: { event: string; count: number }[];
}

export interface SeoRun {
  brand_id: string;
  at: string;
  trigger: string;
  degraded: string[];
  summary: SeoRunNums;
  insights: string[];
  todos: SeoTodo[];
  topics: SeoTopic[];
  ga?: SeoGa | null;
  /** Fixes cut from the list by its cap — absent (0) on older runs. */
  todos_not_shown?: number;
}

export const seoOverview = (opts?: RequestOptions) =>
  getJson<SeoOverview>("/api/seo-geo/overview", opts);

export interface SeoGscStatus {
  connected: boolean;
  property: string | null;
  /** Who connected it and when — absent on a backend older than the relay. */
  connected_by?: string | null;
  connected_at?: string | null;
  /** The property set for the shared service account, when one is. */
  service_account_property?: string | null;
  /** The latest run's summary is in Search Console mode. */
  reading?: boolean;
  /** A stored grant is for a different site than this brand's — `connected`
   *  is then false. Absent (false) on older backends. */
  mismatch?: boolean;
}

export interface SeoSiteIssue {
  insight: string;
  evidence: string;
  action: string;
  priority: "high" | "medium" | "low";
  category: "content" | "structure" | "trust" | "other";
  /** The crawled page the finding cites — absent on reviews stored before grounding. */
  url?: string;
}

/** A missing topic that is already in the blog plan (`in_blog_plan`, 1-based)
 *  is pointed at, not repeated. */
export interface SeoMissingTopic {
  topic?: string;
  /** Read too, defensively. */
  text?: string;
  keyword?: string;
  in_blog_plan?: number | null;
}

/** What the expert review's evidence check kept and threw away. */
export interface SeoReviewGrounding {
  kept?: number;
  dropped?: {
    reason: string;
    insight: string;
    detail: string;
    /** invented-number: which text cited the figures — the finding itself
     *  ("insight") or the evidence behind it ("evidence") — and which figures.
     *  Absent on reviews stored before. */
    field?: "insight" | "evidence";
    numbers?: string[];
    evidence?: string;
  }[];
}

export interface SeoSiteReview {
  at: string;
  page_count: number;
  positioning: string;
  scorecard?: Record<string, { grade: number; note: string }>;
  strengths: string[];
  issues: SeoSiteIssue[];
  suggested_seeds: string[];
  covered_topics: string[];
  missing_topics: string[];
  /** The same topics, each with its 1-based place among the live blog-plan
   *  topics (null: not in the plan). Absent on older backends. */
  missing_topics_detail?: SeoMissingTopic[] | null;
  degraded: string[];
  /** Null/absent on reviews stored before the evidence check existed. */
  grounding?: SeoReviewGrounding | null;
}

export interface SeoPlanItem {
  source: string;
  /** Kept for older consoles; a newer one shows `label` / the Fix-list link. */
  action: string;
  detail: string;
  /** At most eight words. Absent on older backends. */
  label?: string;
  /** The Fix-list item this move is — null for keyword and audit moves. */
  ref_todo_id?: string | null;
  /** Its 1-based position in `run.todos`. */
  ref_index?: number | null;
}

export const seoBrandDetail = async (id: string, opts?: RequestOptions) =>
  getJson<{
    brand: SeoBrand;
    run: SeoRun | null;
    gsc?: SeoGscStatus;
    plan?: SeoPlanItem[];
    site_review?: SeoSiteReview | null;
  }>(`/api/seo-geo/brands/${pathSegment(id)}`, opts);

export const seoAnalyzeSite = async (brandId: string) =>
  postJson<SeoSiteReview>(`/api/seo-geo/site-review/${pathSegment(brandId)}`, {});

export const seoOauthStart = async (brandId: string) =>
  getJson<{ url: string }>(`/api/seo-geo/oauth/start/${pathSegment(brandId)}`);

/** Finish the Search Console connect with what Google sent back to
 *  `/oauth/google`. The bearer ties the grant to this member; the state names
 *  the brand. Refusals are coded under `detail` (`gsc_state_*` 400,
 *  `gsc_scope_not_granted` / `gsc_no_property` 422, `gsc_exchange_failed` /
 *  `gsc_google_unavailable` 502, `gsc_oauth_unconfigured` / `gsc_offline` 503)
 *  with a `message` written for the reader. */
export const seoOauthComplete = (code: string, state: string) =>
  postJson<{ brand_id: string; gsc: SeoGscStatus }>("/api/seo-geo/oauth/complete", { code, state });

export const seoOauthDisconnect = async (brandId: string) =>
  postJson<{ connected: boolean }>(`/api/seo-geo/oauth/disconnect/${pathSegment(brandId)}`, {});

export const seoRunBrand = async (id: string) =>
  postJson<{ at: string; summary: SeoRunNums; degraded: string[]; todo_count: number; topic_count: number }>(
    `/api/seo-geo/run/${pathSegment(id)}`,
    {},
  );

export const seoSaveBrand = (b: { id?: string; name: string; domain: string; gsc_property?: string; seeds?: string[] }) =>
  postJson<{ brands: SeoBrand[] }>("/api/seo-geo/brands", b);

export async function seoDeleteBrand(id: string): Promise<{ brands: SeoBrand[] }> {
  return deleteJson<{ brands: SeoBrand[] }>(`/api/seo-geo/brands/${pathSegment(id)}`);
}

export const seoSetTodoStatus = async (brandId: string, todoId: string, status: SeoTodoStatus) =>
  postJson<{ id: string; status: SeoTodoStatus }>(`/api/seo-geo/todos/${pathSegment(brandId)}/${pathSegment(todoId)}`, { status });

/* ------------------------ SEO agent: researcher layer --------------------- */

export interface SeoCluster {
  name: string;
  intent: "informational" | "commercial" | "transactional" | "navigational" | "local";
  keywords: string[];
  volume_est: number;
  best_position: number | null;
  coverage: "gap" | "weak" | "ranking";
  opportunity: number;
  tier: "high" | "medium" | "watch";
  recommendation: string;
  owned_by?: string[];
  aio_present?: boolean;
}

export interface SeoKeywordLab {
  brand_id: string;
  at: string;
  keyword_count: number;
  degraded: string[];
  clusters: SeoCluster[];
  gaps: string[];
}

export interface SeoRankShift {
  keyword: string;
  position: number | null;
  previous: number | null;
  delta: number | null;
  top: string[];
}

export interface SeoSitemapEntry {
  at: string;
  total: number;
  new_urls: string[];
  new_count: number;
  first_check: boolean;
}

export interface SeoCompetitors {
  tracked: string[];
  suggested: string[];
  shifts: SeoRankShift[];
  feed: Record<string, SeoSitemapEntry>;
}

export interface SeoBrief {
  id: string;
  keyword: string;
  at: string;
  intent: string;
  target_keywords: string[];
  outline: { heading: string; note: string }[];
  questions: string[];
  entities: string[];
  target_word_count: number;
  /** May be empty: nothing is recommended without evidence. */
  schema_recommended: string[];
  /** Why those types, or why none — absent ("") on older briefs. */
  schema_note?: string;
  internal_links: string[];
  who_ranks: { domain: string; title: string; position: number }[];
  our_position: number | null;
  aio_present: boolean;
  degraded: string[];
}

export interface SeoAuditIssue {
  issue: string;
  severity: "high" | "medium" | "low";
  count: number;
  pages: string[];
  fix: string;
  /** Which finding this is, for its evidence — absent (null) on older reports:
   *  title-template, title-long, template-alt, page-alt, decorative-alt,
   *  schema-error, schema-fit. */
  kind?: string | null;
  /** title-template: the shared ending and its length. */
  suffix?: string;
  suffix_chars?: number;
  /** template-alt: the header/footer image sources. */
  srcs?: string[];
  /** page-alt: images per page; schema-error: the parse error per page. */
  examples?: { page: string; srcs?: string[]; error?: string }[];
  /** decorative-alt: information, not a defect — unscored. */
  informational?: boolean;
  images?: number;
  /** schema-fit: the type, the reason it fits (said once), and the pages —
   *  each with its own `reason` only where it differs, and FAQ pages with the
   *  Q&A `pairs` counted. Older reports put a reason on every page. */
  schema_type?: string;
  reason?: string;
  evidence?: { page: string; reason?: string; pairs?: number }[];
}

export interface SeoSiteCheck {
  name: string;
  ok: boolean;
  note: string;
  fix: string;
}

export interface SeoAuditReport {
  brand_id: string;
  at: string;
  pages_checked: number;
  pages_ok: number;
  health_score: number;
  site_checks?: SeoSiteCheck[];
  issues: SeoAuditIssue[];
}

export interface SeoDraftScore {
  score: number;
  verdict: "publish-ready" | "needs work" | "rework";
  keyword: string;
  word_count: number;
  checks: { name: string; ok: boolean; note: string; weight: number }[];
}

export interface SeoUpdatePlan {
  page: string;
  at: string;
  query: string;
  our_position: number | null;
  suggestions: string[];
}

export const seoKeywordLab = async (brandId: string, opts?: RequestOptions) =>
  getJson<{ lab: SeoKeywordLab | null }>(`/api/seo-geo/keywords/${pathSegment(brandId)}`, opts);

export const seoRunKeywordLab = async (brandId: string) =>
  postJson<SeoKeywordLab>(`/api/seo-geo/keywords/${pathSegment(brandId)}/run`, {});

export const seoCompetitors = async (brandId: string, opts?: RequestOptions) =>
  getJson<SeoCompetitors>(`/api/seo-geo/competitors/${pathSegment(brandId)}`, opts);

/** One day that had a rank check. A day with no check has no row at all —
 *  draw it as a gap, never as zero. */
export interface SeoRankDay {
  day: string;               // YYYY-MM-DD
  tracked: number;
  top3: number;
  top10: number;
  unranked: number;
  /** keyword → Serper top-10 place, or null when no page of the brand is in
   *  the top 10. A keyword absent from a day was not tracked that day. */
  positions: Record<string, number | null>;
  /** when that day's (last) check ran; null for backfilled and rolling days */
  checked_at: string | null;
}

/** A run as the history lists it — no todos, topics or GA. */
export interface SeoHistoryRun {
  run_id: string;
  day: string;
  recorded_at: string | null;
  source: string;            // "live" | "backfill:<db>" | "latest"
  trigger: string;
  status: "ok" | "degraded";
  degraded_reasons: string[];
  degraded: string[];
  summary: Record<string, unknown>;
  insights: string[];
  todo_count: number;
  todos_not_shown: number;
  gsc_rows: number | null;
}

export interface SeoHistory {
  brand_id: string;
  from: string;
  to: string;
  /** "firestore" = the permanent history; "offline" = local dev, last 12 days */
  history_store: string;
  /** oldest first */
  rank_days: SeoRankDay[];
  /** newest first, at most 100 */
  runs: SeoHistoryRun[];
  runs_truncated: boolean;
}

/** The brand's permanent SEO history over `from..to` (YYYY-MM-DD, inclusive;
 *  at most 366 days a request). A failed read is a 500, never an empty list. */
export const seoHistory = async (
  brandId: string,
  window: { from?: string; to?: string } = {},
  opts?: RequestOptions,
) => {
  const qs = new URLSearchParams();
  if (window.from) qs.set("from", window.from);
  if (window.to) qs.set("to", window.to);
  const tail = qs.toString();
  return getJson<SeoHistory>(`/api/seo-geo/history/${pathSegment(brandId)}${tail ? `?${tail}` : ""}`, opts);
};

export async function seoSetCompetitors(brandId: string, domains: string[]): Promise<{ tracked: string[] }> {
  return putJson<{ tracked: string[] }>(`/api/seo-geo/competitors/${pathSegment(brandId)}`, { domains });
}

export const seoTrackCompetitors = async (brandId: string) =>
  postJson<{ shifts: SeoRankShift[]; feed: Record<string, SeoSitemapEntry>; degraded: string[] }>(
    `/api/seo-geo/competitors/${pathSegment(brandId)}/track`,
    {},
  );

/** Top-5 competitor profiles: visibility, keywords they beat us on, and a
 *  content feed with honestly labelled reach estimates (never a bare number). */
export interface SeoCompetitorPost {
  url: string;
  title: string;
  topic: string;
  est_monthly_clicks: number | null;
  estimate_basis: string;
}

export interface SeoCompetitorProfile {
  domain: string;
  /** Null when there are no tracked keywords to compute visibility from —
   *  distinct from a real 0%; render "—" (matches avg_position's pattern). */
  visibility_pct: number | null;
  avg_position: number | null;
  keywords_won: { keyword: string; their_position: number; our_position: number | null }[];
  recent_posts: SeoCompetitorPost[];
  hot_topics: string[];
}

export interface SeoCompetitorProfilesDoc {
  at: string;
  notes: string[];
  profiles: SeoCompetitorProfile[];
}

export const seoCompetitorProfiles = async (brandId: string, opts?: RequestOptions) =>
  getJson<{ profiles: SeoCompetitorProfilesDoc | null }>(`/api/seo-geo/competitors/${pathSegment(brandId)}/profiles`, opts);

export const seoCompetitorProfilesRefresh = async (brandId: string) =>
  postJson<SeoCompetitorProfilesDoc>(`/api/seo-geo/competitors/${pathSegment(brandId)}/profiles/refresh`, {});

export const seoBriefs = async (brandId: string, opts?: RequestOptions) =>
  getJson<{ briefs: SeoBrief[] }>(`/api/seo-geo/briefs/${pathSegment(brandId)}`, opts);

export const seoBuildBrief = async (brandId: string, keyword: string) =>
  postJson<SeoBrief>(`/api/seo-geo/briefs/${pathSegment(brandId)}`, { keyword });

export const seoAuditReport = async (brandId: string, opts?: RequestOptions) =>
  getJson<{ report: SeoAuditReport | null }>(`/api/seo-geo/audit/${pathSegment(brandId)}`, opts);

export const seoRunAudit = async (brandId: string) =>
  postJson<SeoAuditReport>(`/api/seo-geo/audit/${pathSegment(brandId)}/run`, {});

export const seoDraftScore = async (brandId: string, text: string, keyword: string) =>
  postJson<SeoDraftScore>(`/api/seo-geo/draft-score/${pathSegment(brandId)}`, { text, keyword });

export const seoUpdatePlan = async (brandId: string, page: string) =>
  postJson<SeoUpdatePlan>(`/api/seo-geo/update-plan/${pathSegment(brandId)}`, { page });

export const seoAsk = async (brandId: string, question: string) =>
  postJson<{ question: string; answer: string }>(`/api/seo-geo/ask/${pathSegment(brandId)}`, { question });

/* ---------------------------------------------------------------- blog writer (a9) */

export interface BwCounts {
  sitemap_urls: number;
  blog_urls: number;
  titled: number;
}

export interface BwBrand {
  id: string;
  name: string;
  domain: string;
  inventory: { counts: BwCounts; scanned: string } | null;
  voice: { studied: string; count: number } | null;
}

export interface BwVoice {
  brand_id: string;
  studied: string;
  posts_read: string[];
  count: number;
  profile: Record<string, string | string[]>;
}

export interface BwInventory {
  domain: string;
  scanned: string;
  posts: { url: string; title: string }[];
  counts: BwCounts;
  notes: string[];
}

export interface BwEvidence {
  id: string;
  claim: string;
  quote: string;
  url: string;
  source_name: string;
  source_class: "studies" | "experts" | "news" | "anecdotes" | "competitors" | string;
  date: string;
  credibility: string;
}

export interface BwRound {
  n: number;
  at: string;
  queries: { angle: string; q: string; hits: number }[];
  read: string[];
  added: number;
  gaps: string[];
}

export interface BwBlock {
  id: string;
  kind: "intro" | "section" | "conclusion" | string;
  heading: string;
  text: string;
  cites: string[];
  history: string[];
  last_comment?: string;
}

export interface BwDraft {
  meta: { title: string; description: string; slug: string };
  blocks: BwBlock[];
  internal_links: { url: string; title: string }[];
  notes: string[];
  /** True once the house writing guidelines line-edit has run on every block. */
  guidelines_applied?: boolean;
}

export interface BwVisual {
  n: number;
  section: string;
  type: string;
  theme: string;
  prompt: string;
  rationale: string;
}

export interface BwRunSummary {
  id: string;
  brand_id: string;
  brand_name: string;
  topic: string;
  created: string;
  status: string;
  /** Who started the run. Empty on the two pre-ownership legacy rows. */
  user_id?: string;
  /** The author's display name, on an admin's list only. */
  by?: string;
}

export interface BwRun {
  id: string;
  brand_id: string;
  brand_name: string;
  domain: string;
  topic: string;
  notes: string;
  /** Who started the run. Empty on the two pre-ownership legacy runs. */
  user_id?: string;
  created: string;
  status: "research" | "saturated" | "capped";
  rounds: BwRound[];
  ledger: BwEvidence[];
  gaps: string[];
  draft: BwDraft | null;
  visuals: { items: BwVisual[]; notes: string[] } | null;
}

export type BwExportFormat = "md" | "html" | "txt" | "visuals-md" | "visuals-txt";

export const bwBrands = () => getJson<{ brands: BwBrand[] }>("/api/blog/brands");

export const bwInventory = (brandId: string) => getJson<BwInventory>(`/api/blog/brands/${brandId}/inventory`);

export const bwScanInventory = (brandId: string) => postJson<BwInventory>(`/api/blog/brands/${brandId}/inventory`, {});

export const bwVoice = (brandId: string) => getJson<BwVoice>(`/api/blog/brands/${brandId}/voice`);

export const bwStudyVoice = (brandId: string) => postJson<BwVoice>(`/api/blog/brands/${brandId}/voice`, {});

export const bwRuns = () => getJson<{ runs: BwRunSummary[] }>("/api/blog/runs");

export const bwRun = (id: string) => getJson<BwRun>(`/api/blog/runs/${id}`);

export const bwCreateRun = (p: { brand_id: string; topic: string; notes?: string }) =>
  postJson<BwRun>("/api/blog/runs", p);

export const bwResearchStep = (id: string) => postJson<BwRun>(`/api/blog/runs/${id}/research/step`, {});

export const bwBuildDraft = (id: string) => postJson<BwRun>(`/api/blog/runs/${id}/draft`, {});

export const bwCommentBlock = (id: string, blockId: string, comment: string) =>
  postJson<BwRun>(`/api/blog/runs/${id}/blocks/${blockId}/comment`, { comment });

export const bwPlanVisuals = (id: string) => postJson<BwRun>(`/api/blog/runs/${id}/visuals`, {});

export async function bwExport(id: string, format: BwExportFormat): Promise<Blob> {
  return fetchBlob(`/api/blog/runs/${id}/export?format=${format}`, { method: "GET" });
}

/* ---------------------------------------------------------------- PR writer (a13) */
// The contract is `docs/pr-writer-api.md`; these types are its §4 as serialised.
// Every reply is passed through `normaliseRun` / `normaliseSummary`
// (components/hub/work/pr.ts) before a screen reads it, because Vercel and
// Cloud Run deploy at different times and a field added on one side must read
// as its default on the other.

export interface PrUserRef { id: string; name: string }
export type PrStepId = "intake" | "screen" | "research" | "draft" | "package" | "notes";
export type PrStepState = "pending" | "running" | "done" | "partial" | "failed";
export type PrRole = "owner" | "comms_lead" | "brand_owner" | "legal" | "fallback_admin" | "participant";
export type PrContentType =
  | "press_release" | "media_advisory" | "product_launch" | "partnership"
  | "milestone" | "award" | "event" | "thought_leadership";
export type PrRunStatus =
  | "writing" | "needs_details" | "escalated" | "step_failed" | "draft"
  | "in_review" | "changes_asked" | "approved" | "withdrawn" | "closed";
export type PrNeedsYou = "details" | "clearance" | "sign_off" | null;
export type PrPackageSection = "seo" | "distribution" | "snippets" | "reviewer_notes";
export type PrSectionState = "pending" | "done" | "failed";

export interface PrStep {
  id: PrStepId;
  state: PrStepState;
  started_at: string | null;
  finished_at: string | null;
  /** Per step (contract §4): intake {content_type, content_type_label,
   *  audience}, screen {escalated, category}, research {sources_read,
   *  facts_found, partial, sources, notes}, draft {words, quotes_pending},
   *  package {sections}, notes {notes}. Read through `pr.ts`, with defaults. */
  result: Record<string, unknown> | null;
  error: { code: string; message: string; at: string; attempts: number } | null;
}

export interface PrParticipant {
  user: PrUserRef;
  roles: PrRole[];
  added_by: PrUserRef | null;
  added_at: string;
}

export interface PrCan {
  run_steps: boolean;
  answer_clarify: boolean;
  add_escalation_note: boolean;
  withdraw: boolean;
  clear_escalation: boolean;
  keep_paused: boolean;
  close_escalation: boolean;
  /** Also covers verify and remove claim. */
  revise: boolean;
  send_for_review: boolean;
  record_quote_approval: boolean;
  approve: boolean;
  add_people: boolean;
  export: boolean;
}

export interface PrVersionSummary {
  version: string;
  created_at: string;
  created_by: PrUserRef | null;
  kind: "draft" | "revision" | "claim_removed" | "verification" | "review_lock";
  what_changed: string;
  quote_resets: { quote_id: string; speaker_name: string }[];
  locked: boolean;
  locked_at: string | null;
}

export interface PrBlock {
  /** "release_line" | "headline" | "subheadline" | "dateline" | "b1"… |
   *  "boilerplate-1" | "media_contact" | "end". */
  id: string;
  /** Those, or a body kind: lede, context, quote, detail, cta… */
  kind: string;
  text: string;
  /** Only body blocks (b1…) can be revised. */
  revisable: boolean;
  quote_id: string | null;
  claim_ids: string[];
  cites: string[];
  last_comment: string | null;
}

export interface PrClaim {
  id: string;
  n: number;
  text: string;
  /** "" for a placeholder outside a body block. */
  block_id: string;
  /** The text is a `[VERIFY: …]` token: Mark verified needs a `value`. */
  placeholder: boolean;
  source: { kind: "brief" | "brand_card" | "newsroom" | "web" | "reviewer" | "none"; label: string; url: string | null; date: string | null };
  date_checked: string | null;
  status: "sourced" | "needs_confirmation" | "verified" | "removed";
  status_reason: string;
  owner_to_confirm: string | null;
  verified: { by: PrUserRef; note: string; at: string } | null;
}

export interface PrQuote {
  /** The quote's block id. */
  id: string;
  block_id: string;
  speaker_name: string;
  speaker_title: string;
  organization: string | null;
  text: string;
  /** Sent back when recording an approval, so it binds to this text. */
  text_hash: string;
  approval: { state: "pending" | "approved"; recorded_by: PrUserRef | null; evidence: string | null; at: string | null };
  reset_in_version: string | null;
}

export interface PrMarker {
  id: string;
  kind: "verify" | "missing" | "quote_pending";
  block_id: string;
  token: string;
  label: string;
  claim_id: string | null;
  quote_id: string | null;
  resolved: boolean;
}

export interface PrVersion extends PrVersionSummary {
  headlines: { text: string; chars: number; recommended: boolean }[];
  subheadline: { recommended: string; alternate: string };
  news_angle: string;
  blocks: PrBlock[];
  claims: PrClaim[];
  quotes: PrQuote[];
  markers: PrMarker[];
}

export type PrClarifyKey = "why_now" | "audience" | "key_facts" | "spokespeople" | "release_timing" | "partner_details";

export interface PrClarify {
  state: "open" | "answered" | "skipped";
  fields: { key: PrClarifyKey; label: string; guess: string | null; answer: string | null }[];
  content_type: { value: PrContentType; guessed: boolean; options: { value: PrContentType; label: string }[] };
  answered_at: string | null;
}

export type PrEscalationNoteKind = "requester" | "keep_paused" | "clear" | "close" | "withdraw";

export interface PrEscalation {
  state: "paused" | "cleared" | "closed" | "withdrawn";
  category: string;
  category_label: string;
  excerpt: string;
  /** The screen's one-sentence reason. */
  reason: string;
  raised_at: string | null;
  clearer: { role: "legal" | "comms_lead" | "fallback_admin"; user: PrUserRef | null };
  notes: { kind: PrEscalationNoteKind; by: PrUserRef; at: string; text: string }[];
}

export interface PrSignoffRow {
  id: string;
  kind: "role" | "quote";
  label: string;
  assignee: PrUserRef | null;
  fallback: boolean;
  unassigned: boolean;
  state: "waiting" | "signed_off" | "changes_asked" | "pending" | "approved";
  version: string | null;
  by: PrUserRef | null;
  at: string | null;
  note: string | null;
  viewer_can_act: boolean;
}

export interface PrBlockers { verify: number; missing: number; pending_quotes: number }

export interface PrSignoffs {
  version: string | null;
  rows: PrSignoffRow[];
  summary: { signed: number; total: number };
  blockers: PrBlockers;
  approved: boolean;
  can_approve: boolean;
}

export interface PrPackage {
  based_on_version: string;
  sections: Record<PrPackageSection, { state: PrSectionState; error: string | null }>;
  seo: {
    seo_title: string; meta_description: string; slug: string;
    internal_links: { url: string; anchor: string }[];
    external_link: { url: string; why: string } | null;
    images: { description: string; alt_text: string }[];
    hashtags: string[]; social_summary: string;
    primary_keyword: string; secondary_keywords: string[];
  } | null;
  distribution: {
    channels: { channel: string; why: string; outlet_examples: string[]; timing: string; pitch_angle: string; reporter_beat: string }[];
    wire: { recommended: boolean; circuit: string; timing: string; notes: string };
    embargo_notes: string;
  } | null;
  snippets: { linkedin_post: string; social_summary: string; reporter_pitch: string } | null;
  reviewer_notes: { kind: "assumption" | "open_question" | "risk" | "checklist"; text: string }[] | null;
}

export interface PrRun {
  id: string;
  brand_id: string;
  brand_name: string;
  brand_domain: string;
  has_card: boolean;
  news: string;
  facts: string;
  owner: PrUserRef;
  created_at: string;
  updated_at: string;
  status: PrRunStatus;
  next_step: PrStepId | null;
  steps: PrStep[];
  content_type: PrContentType | null;
  content_type_label: string | null;
  audience: string | null;
  clarify: PrClarify | null;
  escalation: PrEscalation | null;
  reviewers: { comms_lead: PrUserRef | null; brand_owner: PrUserRef | null; legal: PrUserRef | null };
  fallback_admins: PrUserRef[];
  participants: PrParticipant[];
  viewer_role: PrRole;
  viewer_roles: PrRole[];
  needs_you: PrNeedsYou;
  can: PrCan;
  current_version: string | null;
  versions: PrVersionSummary[];
  draft: PrVersion | null;
  markers: PrBlockers;
  signoffs: PrSignoffs;
  package: PrPackage | null;
}

export interface PrRunSummary {
  id: string;
  brand_id: string;
  brand_name: string;
  news: string;
  headline: string | null;
  content_type_label: string | null;
  owner: PrUserRef;
  is_owner: boolean;
  created_at: string;
  updated_at: string;
  status: PrRunStatus;
  next_step: PrStepId | null;
  running_step: PrStepId | null;
  failed_step: PrStepId | null;
  current_version: string | null;
  signoff_summary: { signed: number; total: number } | null;
  needs_you: PrNeedsYou;
  viewer_role: PrRole;
}

export interface PrBrand {
  id: string;
  name: string;
  domain: string;
  has_card: boolean;
  card_sections_complete: number;
  card_sections_total: number;
}

export type PrCardSection = "reviewers" | "identity" | "boilerplate" | "messaging" | "proof_points"
  | "spokespeople" | "product_names" | "avoid" | "media_contact" | "press_kit" | "keywords";

export interface PrBrandCard {
  reviewers: { comms_lead: PrUserRef | null; brand_owner: PrUserRef | null; legal: PrUserRef | null };
  identity: { legal_name: string; short_name: string; website: string; newsroom_url: string;
    hq_city: string; hq_state: string; dateline: string };
  boilerplate: { text: string; approved_by: string; approved_on: string | null;
    changed_by: PrUserRef | null; changed_at: string | null };
  messaging: { mission: string; positioning: string; key_messages: string[] };
  proof_points: { claim: string; source: string; date: string }[];
  spokespeople: { name: string; title: string; topics: string; quote_style: string; approval_contact: string }[];
  product_names: string[];
  avoid: { words: string[]; competitor_policy: string };
  media_contact: { name: string; title: string; email: string; phone: string };
  press_kit: { label: string; url: string }[];
  keywords: string[];
}

export type PrBrandCardInput = Omit<PrBrandCard, "reviewers" | "boilerplate"> & {
  reviewers: { comms_lead: string | null; brand_owner: string | null; legal: string | null };
  boilerplate: { text: string };
};

export interface PrBrandCardResponse {
  brand_id: string;
  brand_name: string;
  exists: boolean;
  revision: number;
  updated_at: string | null;
  updated_by: PrUserRef | null;
  can_edit: boolean;
  /** Only an admin named by exact address may change who reviews. Everyone
   *  else sends the current reviewer ids back unchanged. */
  can_edit_reviewers: boolean;
  sections: Partial<Record<PrCardSection, boolean>>;
  card: PrBrandCard | null;
}

export interface PrMember { id: string; name: string; email: string }

/** `POST /brands/{id}/card/suggest`: a draft of the card read off the brand's
 *  public pages. Nothing is saved by it; the editor merges it into the form
 *  and the reader saves through the ordinary PUT. Reviewers are never
 *  suggested, and an omitted section means nothing was found. */
export type PrSuggestConfidence = "high" | "medium" | "low";
export type PrSuggestSection = Exclude<PrCardSection, "reviewers">;
export interface PrCardSuggestionRaw {
  /** The section's value in the card's own shape (contract §5). */
  value: unknown;
  /** Page URLs from `read_pages` whose text supports the value. */
  sources: string[];
  /** high = verbatim on the page; medium = paraphrase; low = weak overlap. */
  confidence: PrSuggestConfidence;
  note: string | null;
}
export interface PrCardSuggestResponse {
  brand_id: string;
  generated_at: string;
  /** Exactly the pages read, in order. */
  read_pages: { url: string; title: string }[];
  /** Keyed by the card's section keys; an absent key = nothing found. */
  suggestions: Partial<Record<PrSuggestSection, PrCardSuggestionRaw>>;
}

export type PrExportFormat = "docx" | "md";
export type PrEscalationAction = "clear" | "keep-paused" | "close" | "withdraw" | "notes";

const prRunPath = (runId: string) => `/api/pr/runs/${pathSegment(runId)}`;

export const prBrands = async (opts?: RequestOptions) =>
  getJson<{ brands: PrBrand[] }>("/api/pr/brands", opts);

export const prCard = async (brandId: string, opts?: RequestOptions) =>
  getJson<PrBrandCardResponse>(`/api/pr/brands/${pathSegment(brandId)}/card`, opts);

export const prSaveCard = async (
  brandId: string,
  body: { base_revision: number; card: PrBrandCardInput; boilerplate_approval?: { approved_by: string; approved_on: string } },
) => putJson<PrBrandCardResponse>(`/api/pr/brands/${pathSegment(brandId)}/card`, body);

export const prSuggestCard = async (brandId: string, opts?: RequestOptions) =>
  postJson<PrCardSuggestResponse>(`/api/pr/brands/${pathSegment(brandId)}/card/suggest`, {}, opts);

export const prMembers = async (opts?: RequestOptions) =>
  getJson<{ members: PrMember[] }>("/api/pr/members", opts);

export const prRuns = async (brandId?: string, opts?: RequestOptions) =>
  getJson<{ runs: PrRunSummary[] }>(
    brandId ? `/api/pr/runs?brand_id=${encodeURIComponent(brandId)}` : "/api/pr/runs",
    opts,
  );

/** Runs intake and screen before it answers (up to two model calls), so it
 *  rides the slow deadline. There is no idempotency token: the callers keep
 *  their button disabled while this is in flight. */
export const prCreateRun = async (body: { brand_id: string; news: string; facts?: string }) =>
  postJson<PrRun>("/api/pr/runs", body);

export const prRun = async (runId: string, opts?: RequestOptions) => getJson<PrRun>(prRunPath(runId), opts);

export const prVersion = async (runId: string, version: string, opts?: RequestOptions) =>
  getJson<PrVersion>(`${prRunPath(runId)}/versions/${pathSegment(version)}`, opts);

export const prStep = async (runId: string, step: PrStepId) =>
  postJson<PrRun>(`${prRunPath(runId)}/steps/${pathSegment(step)}`, {});

export const prClarify = async (
  runId: string,
  body: { mode: "answers" | "placeholders"; answers?: Partial<Record<PrClarifyKey, string>>; content_type?: PrContentType },
) => postJson<PrRun>(`${prRunPath(runId)}/clarify`, body);

/** The five escalation writes share one shape: a note (optional only on
 *  withdraw), and the fresh run back. */
export const prEscalation = async (runId: string, action: PrEscalationAction, note: string) =>
  postJson<PrRun>(`${prRunPath(runId)}/escalation/${action}`, note || action !== "withdraw" ? { note } : {});

export const prRevise = async (runId: string, blockId: string, comment: string, version: string) =>
  postJson<PrRun>(`${prRunPath(runId)}/blocks/${pathSegment(blockId)}/revise`, { comment, version });

/** Writes a new version. A `[VERIFY: x]` placeholder needs the confirmed
 *  `value`, which replaces the token wherever it is printed. */
export const prVerifyClaim = async (runId: string, claimId: string, body: { version: string; note: string; value?: string }) =>
  postJson<PrRun>(`${prRunPath(runId)}/claims/${pathSegment(claimId)}/verify`, body);

export const prRemoveClaim = async (runId: string, claimId: string, version: string) =>
  postJson<PrRun>(`${prRunPath(runId)}/claims/${pathSegment(claimId)}/remove`, { version });

export const prSendForReview = async (runId: string, version: string) =>
  postJson<PrRun>(`${prRunPath(runId)}/review`, { version });

export const prSignOff = async (runId: string, rowId: string, version: string) =>
  postJson<PrRun>(`${prRunPath(runId)}/signoffs/${pathSegment(rowId)}/sign-off`, { version });

export const prAskChanges = async (runId: string, rowId: string, version: string, note: string) =>
  postJson<PrRun>(`${prRunPath(runId)}/signoffs/${pathSegment(rowId)}/ask-changes`, { version, note });

/** The comms lead's explicit "Mark approved" — the only way a run becomes
 *  `approved`. `409 approval_blocked` carries `blockers: string[]`. */
export const prApprove = async (runId: string, version: string) =>
  postJson<PrRun>(`${prRunPath(runId)}/approve`, { version });

export const prRecordQuote = async (runId: string, quoteId: string, evidence: string, textHash: string) =>
  postJson<PrRun>(`${prRunPath(runId)}/quotes/${pathSegment(quoteId)}/approval`, { evidence, text_hash: textHash });

export const prAddPeople = async (runId: string, userIds: string[]) =>
  postJson<PrRun>(`${prRunPath(runId)}/participants`, { user_ids: userIds });

/** The export is a file. The backend names it (`Content-Disposition`, the
 *  blueprint naming); `filename` is null when the header did not come
 *  through, and the caller falls back to a name of its own. */
export async function prExport(
  runId: string,
  format: PrExportFormat,
  version?: string,
): Promise<{ blob: Blob; filename: string | null }> {
  const q = new URLSearchParams({ format });
  if (version) q.set("v", version);
  return fetchFile(`${prRunPath(runId)}/export?${q.toString()}`, { method: "GET" });
}

/* --------------------------- SEO agent: Pages ------------------------------ */
// Per-page traffic + crawl intel: where analytics and the site crawl disagree,
// what's underperforming, and what to do about each page.

export interface SeoPageIntel {
  path: string;
  /** Null for pages known only from GA/GSC — never crawled into the corpus
   *  (see the "not-crawled" flag), so there's no on-page fact to source these from. */
  url: string | null;
  title: string | null;
  views: number;
  sessions: number;
  engagement_rate: number;
  clicks: number;
  impressions: number;
  position: number | null;
  best_query: string | null;
  /** Beyond content/structure/trust flags, "not-crawled" = seen in analytics but
   *  absent from the site crawl; its recommendation explains why. */
  flags: string[];
  recommendation: string;
  /** True only when THIS page's recommendation came from the AI pass (top-traffic
   *  slice + successful call). Older persisted docs lack the field — falsy is the
   *  honest default ("Rule:"), never assume AI wrote it. */
  ai?: boolean;
  /** Where `recommendation` came from; absent reads as "rule". "flags" means
   *  `recommendation` is empty on purpose — the chips are the message. */
  rec_source?: "ai" | "rule" | "flags";
  /** The row's one-word verdict when `rec_source` is "flags": "healthy",
   *  "thin-content", "meta-long", "not-crawled" — more may come. Not part of
   *  `flags`. Absent (null) on older docs. */
  rec_chip?: string | null;
  /** What the AI line is about (title, meta, internal-links, cta, …). */
  rec_category?: string | null;
  word_count: number;
}

/** AI page advice the evidence check kept and threw away. */
export interface SeoPagesGrounding {
  kept?: number;
  dropped?: { path: string; reason: string; recommendation: string; detail: string }[];
}

export interface SeoPagesDoc {
  brand_id: string;
  at: string;
  ai: boolean;
  notes: string[];
  /** Absent on docs built before the evidence check. */
  grounding?: SeoPagesGrounding;
  /** Advice that moved off the rows to one Fix-list item per category.
   *  `todo_id` null: the item is the run's page-advice to-do of that category. */
  fix_items?: { category: string; paths: string[]; todo_id: string | null }[];
  pages: SeoPageIntel[];
}

export const seoPages = async (id: string, opts?: RequestOptions) =>
  getJson<{ pages: SeoPagesDoc | null }>(`/api/seo-geo/pages/${pathSegment(id)}`, opts);

export const seoPagesRefresh = async (id: string) =>
  postJson<SeoPagesDoc>(`/api/seo-geo/pages/${pathSegment(id)}/refresh`, {});

/* ---- GEO agent (a10): AI answer visibility ---- */

export type GeoEngineId = "perplexity" | "gemini" | "chatgpt" | "aio" | "ai_mode";

/** How an engine's answers are actually obtained. `proxy` means an OpenRouter
 *  stand-in model answered — NOT the consumer product whose name is on the
 *  chip. The panel must never render proxy and native identically. `serpapi`
 *  and `dataforseo` are both the real consumer Google surface, fetched by
 *  different vendors. */
export type GeoEngineMode = "native" | "proxy" | "serpapi" | "dataforseo" | "off" | "unknown";

export interface GeoEngineStatus {
  connected: boolean;
  mode: GeoEngineMode;
  model: string;   // e.g. "google-ai-overview" / "google-ai-mode" for the SERP engines
  means: string;   // plain-language sentence, rendered verbatim as the tooltip
}

/** What an engine IS, as opposed to whether it is reachable: how it is asked,
 *  and therefore why its answer count differs from the engine beside it.
 *
 *  `kind` is deliberately not a union — a kind this build has never heard of
 *  must read as "not a billed search engine", not fail to compile. */
export interface GeoEngineSpec {
  label: string;
  /** "chat" is sampled repeatedly; "serp" is a billed Google snapshot */
  kind: string;
  /** readings of each question one check buys */
  runs_per_prompt: number;
  /** the prompt intents this engine is spent on; null = every question. The
   *  billed engines skip the brand-intent ones, which already name the brand. */
  intents: string[] | null;
}

export interface GeoGlobalConfig {
  engines: Record<GeoEngineId, boolean>;
  engine_status?: Record<string, GeoEngineStatus>;
  /** engine id -> display label, from the backend's own spec table */
  engine_labels?: Record<string, string>;
  /** engine id -> how it is asked. Optional per the deploy-skew law; without it
   *  the panel states the arithmetic and claims no cadence. Read this rather
   *  than mirroring `SERP_ENGINES` / `CHAT_RUNS_PER_PROMPT` as constants — a
   *  copy of a fact starts lying the day the fact changes. */
  engine_specs?: Record<string, GeoEngineSpec>;
  default_runs: number;
  default_daily_cap: number;
  /** joint monthly ceiling for the billed SERP engines (AIO + AI Mode) */
  default_aio_monthly_cap?: number;
}

export interface GeoBrandRow {
  id: string;
  name: string;
  domain: string;
  prompts: number;
  recent_answers: number;
  calls_used_today: number;
  competitors: number;
  /** The scheduled check, as the list route now reports it per brand — so the
   *  Brands screen draws a row's switch without one `poll/status` call each.
   *
   *  All three are optional and MUST be read through `checkOf()` in
   *  `components/console/geo/schedule.ts`. Vercel puts this frontend live about
   *  a minute after a push and Cloud Run four to six minutes after; in that
   *  window the list answers without them, and a row that renders "off" or
   *  crashes on a missing field is the deploy skew that has taken this console
   *  down before. `next_due_at` is null for a brand that has never completed a
   *  sweep — it is due on the next run, not on an invented date. */
  auto_poll?: boolean;
  poll_interval_days?: number;
  next_due_at?: string | null;
  /** When the engines last answered for this brand — including a check the
   *  cron's wall clock cut short. `null`: never checked, or the config could
   *  not be read. Absent: a backend from before the field. Read it through
   *  `lastCheckedWords()` in `geo/edits.ts`, which keeps the three apart. */
  last_checked_at?: string | null;
  /** The last check that ran to the end; can be older than `last_checked_at`. */
  last_completed_at?: string | null;
}

/** The span every GEO window route takes: a number of days, or the brand's
 *  whole history. */
export type GeoDays = number | "all";

/** Which days a GEO window's figures actually cover — what the copy says
 *  instead of the span that was asked for. */
export interface GeoCoverage {
  span: "all" | "days";
  /** calendar days measured, from..to inclusive; 0 = never checked */
  days: number;
  /** first day of the measured range; null when never checked */
  from: string | null;
  /** today (UTC) */
  to: string;
  first_answer_day: string | null;
  last_answer_day: string | null;
  days_with_answers: number;
}

/** What `POST /api/geo/brands` answers with (201).
 *
 *  `auto_poll` and `poll_interval_days` are read back off the document that was
 *  actually written and are null when that seed failed — in which case
 *  `warning` says so. Reporting the schedule we intended would be a claim about
 *  a brand whose stored schedule is now something else. */
export interface GeoBrandCreated {
  brand: SeoBrand;
  prompts: number;
  auto_poll: boolean | null;
  poll_interval_days: number | null;
  warning: string | null;
  next_steps?: string[];
}

/** Self-serve create: a name and the site's address, nothing else. GEO-editor
 *  only. The brand lands with NO questions and the scheduled check OFF.
 *
 *  Two refusals are ordinary answers here rather than failures, and the caller
 *  must keep them apart by `apiStatus`: 409 = that brand is already in the
 *  shared registry, 422 = what was typed is not a brand. Both carry the
 *  backend's own sentence as the message. */
export const geoCreateBrand = (body: { name: string; url: string }) =>
  postJson<GeoBrandCreated>("/api/geo/brands", body);

export interface GeoPrompt {
  id: string;
  text: string;
  intent: "brand" | "category" | "problem";
  stage: "awareness" | "consideration" | "purchase";
  enabled: boolean;
  source?: "ai" | "custom";   // custom = team-written, survives regeneration
  /** buyer-persona key; "" or absent = untagged (prompts saved before personas existed) */
  persona?: string;
}

/** A buyer persona the prompt universe is segmented by. */
export interface GeoPersona {
  key: string;
  label: string;
  description: string;
}

/** The prompt-universe document, as every prompts endpoint returns it.
 *  `personas` is optional on the wire — a backend from before personas existed
 *  simply does not send it. */
export interface GeoPromptUniverse {
  brand_id: string;
  prompts: GeoPrompt[];
  personas?: GeoPersona[];
  updated_at?: string;
}

/** Which engines a new question is sent to — and therefore what it costs.
 *
 *  A question that does not name the brand is also put to Google's search
 *  engines, and every one of those calls is billed; a question that already
 *  names the brand goes only to the chat engines. Both create endpoints now
 *  REQUIRE it, and it is required here too: the client-side default of
 *  "category" was quietly buying search calls for every hand-typed question.
 *
 *  Deliberately narrower than `GeoPrompt["intent"]`. The generator still writes
 *  "problem" questions and the store still holds them, so they keep displaying
 *  and keep round-tripping through a save — they are simply not a thing a
 *  person is offered when writing one. */
export type GeoAskedIntent = "category" | "brand";

export const geoAddCustomPrompt = (brandId: string, text: string, intent: GeoAskedIntent) =>
  postJson<GeoPromptUniverse>(`/api/geo/brands/${brandId}/prompts/custom`, { text, intent });

/** One pasted list, one prompt per line. Partial acceptance is the NORMAL
 *  outcome and answers 200: `skipped` carries the per-line reasons, and
 *  `total` is the universe size after the paste, not the number added. */
export interface GeoPromptsBulkResult {
  added: GeoPrompt[];
  skipped: { text: string; reason: string }[];
  total: number;
  universe: GeoPromptUniverse;
}

export const geoAddPromptsBulk = (
  brandId: string,
  body: { text: string; intent: GeoAskedIntent; persona?: string; stage?: string },
) => postJson<GeoPromptsBulkResult>(`/api/geo/brands/${brandId}/prompts/bulk`, body);

/** Replace the persona list; an empty list clears it. Prompts tagged with a
 *  persona that disappears here are untagged in the same write. Omitting `key`
 *  lets the store slug one from the label. */
export const geoSavePersonas = (
  brandId: string,
  body: { personas: { key?: string; label: string; description?: string }[] },
) => putJson<GeoPromptUniverse>(`/api/geo/brands/${brandId}/personas`, body);

export interface GeoCompetitor {
  key: string;
  name: string;
  aliases: string[];
  /** what their citations are counted against. Optional: without it the
   *  comparison falls back to an alias that looks like a hostname, and if
   *  there is none their citation rate reads "no domain", not 0%. */
  domain?: string;
}

export interface GeoBrandConfig {
  brand_id: string;
  aliases: Record<string, string[]>;
  competitors: GeoCompetitor[];
  daily_cap: number;
  /** spend ceiling for the per-call SERP engines (AIO + AI Mode), joint across
   *  both, per calendar month */
  aio_monthly_cap?: number;
  /** days between scheduled sweeps (cron fires daily and honours this) */
  poll_interval_days?: number;
  auto_poll?: boolean;
  last_poll_completed_at?: string;
  /** The brand's registry flag, echoed back by `PUT config` — it lives on the
   *  shared brand record, not in this document. `false` is the removal: the
   *  brand leaves GEO, the SEO Analyst, Blog Writer and Issues at once, and
   *  every stored measurement, question set and Search Console grant is kept.
   *  `true` puts it back. Optional: a `GET config` predating it does not send
   *  it, and absent must read as on. */
  enabled?: boolean;
}

export interface GeoPollProgress {
  done: number;
  total: number;
  calls_used_today: number;
  daily_cap: number;
  capped: boolean;
  engines: string[];
  date: string;
  /** The backend's own stop signal: set when a whole batch errors or several
   *  consecutive batches fail. `done` counts only non-errored answers, so
   *  without this a dead provider key would never satisfy `done >= total`. */
  terminal: boolean;
  terminal_reason: string | null;
  /** WHICH refusal this is: `lease_held` (a check is running right now),
   *  `already_checked_today` (this brand's one manual check per day is used),
   *  `daily_cap` (today's engine budget is spent), `engine_failed` (the
   *  providers stopped answering). Null on a healthy step.
   *
   *  A code rather than something to match out of `terminal_reason`, for the
   *  reason the backend states: four refusals need four different sentences and
   *  four different offers, and prose is not an API. Never string-match the
   *  reason — read this. */
  stop_code: string | null;
  /** When the refusal clears: seconds away for `lease_held`, the next UTC
   *  midnight for the two day-keyed ones, null for a dead engine. It is what
   *  lets the button say when it frees up instead of sitting dead. */
  unlocks_at: string | null;
  /** The account already running a check on this brand. Set only alongside
   *  `stop_code: "lease_held"` — a refusal reserves nothing and bills nothing. */
  lease_held_by: string | null;
  /** The joint monthly SERP budget for AI Overviews and AI Mode is spent, so
   *  those two engines dropped out of this check and the rest carried on.
   *  `aio_credits_month` is what has been drawn against that budget so far. */
  aio_capped: boolean;
  aio_credits_month: number;
}

export interface GeoMentionStats {
  rate: number | null;
  stdev: number | null;
  n_prompts: number;
  n_answers: number;
}

export interface GeoMetricBlock {
  mention: GeoMentionStats;
  sov: {
    share: Record<string, number | null>;
    credit: Record<string, number>;
    unclaimed_answers: number;
    n_answers: number;
  };
  citation: { rate: number | null; n_answers_with_citations: number; cited_answers: number };
  source_mix: { domain: string; count: number; share: number }[];
  n_answers: number;
  /** rows a brand could actually have been named in — the denominator every
   *  rate above uses. Printing `n_answers` beside a rate describes two
   *  different populations. */
  n_measured?: number;
  n_errors: number;
  /** answers where Google published no AI Overview at all (AIO only) */
  n_no_aio?: number;
  /** what ONE check of this engine owes for the brand's current question list.
   *
   *  **Per check, where every other count in this block is per window** — the
   *  two are the same number only on a window holding a single check. Scale it
   *  by `GeoReport.n_sweeps` before using it as a denominator; pairing it with
   *  `n_answers` unscaled renders "350 of 70 asked".
   *
   *  It excludes nothing: a failed call and a query Google published no
   *  overview for are both inside it, so `n_answers` — not `n_measured` — is
   *  the numerator that matches it.
   *
   *  `null` from a caller with no question list in hand, absent from a backend
   *  that predates the field. Both mean "we cannot say how many were asked
   *  for", and neither means zero. */
  n_expected?: number | null;
  /** answers counted per measurement surface ("native" | "openrouter" |
   *  "serpapi" | "unknown") — every rate above is only as good as this */
  via_mix?: Record<string, number>;
}

export interface GeoPromptRollup {
  prompt_id: string;
  text: string;
  intent: string;
  /** persona key the prompt is tagged with; "" or absent = untagged */
  persona?: string;
  n: number;
  self_rate: number;
  cited_rate: number;
  rivals: { key: string; count: number }[];
  engines_hit: string[];
}

/** Per buyer persona: how often the brand is named and cited on that persona's
 *  questions. The `""` persona is the unassigned bucket — answers polled before
 *  prompts carried a persona — and stays visible on purpose. */
export interface GeoPersonaRollup {
  persona: string;
  n_prompts: number;
  n_answers: number;
  mention_rate: number | null;
  cited_rate: number | null;
}

export interface GeoReport {
  brand_id: string;
  /** The MEASURED span in calendar days — the clamped N, or first check to
   *  today for `all`. Never the raw query value. */
  days: number;
  /** Which days the figures cover. Optional per the deploy-skew law: a backend
   *  from before whole-history windows does not send it, and the copy then
   *  falls back to "the last {days} days". */
  coverage?: GeoCoverage;
  /** "Last checked 3 Nov": the newest of the config's stamps and the newest
   *  answer this window read. Optional, as above. */
  last_checked_at?: string | null;
  blended: GeoMetricBlock;
  engines: Record<string, GeoMetricBlock>;
  source_gap: { domain: string; count: number; example_prompt_ids: string[] }[];
  competitors: Record<string, GeoMentionStats>;
  competitor_names: Record<string, string>;
  /** engine -> ISO time it last produced a usable answer, even if that fell
   *  outside this report's window */
  engine_last_seen?: Record<string, string>;
  /** checks this brand actually ran inside `days`. What scales the per-check
   *  `n_expected` into a window expectation; zero is a real answer (no check in
   *  this period) and is never a divisor. Optional per the deploy-skew law. */
  n_sweeps?: number;
  /** the month's billed-search budget is spent, so Google's two engines are
   *  dropped from checks and their counts are frozen.
   *
   *  Read THESE, not `GeoPollProgress.aio_capped`: the `aio_*` names are
   *  compatibility aliases for the same facts, and they read as though only AI
   *  Overview were affected when the guard covers both Google engines. Being
   *  here rather than only on a poll step is what lets the pause survive a
   *  refresh — a brand whose credit ran out three weeks ago used to open as an
   *  ordinary stale number. */
  search_credit_spent?: boolean;
  search_credit_used?: number;
  search_credit_limit?: number;
  /** when the pause began; null unless it is spent right now */
  serp_capped_since?: string | null;
  prompt_rollup?: GeoPromptRollup[];
  /** optional per deploy-skew law: absent from a backend that predates personas */
  persona_rollup?: GeoPersonaRollup[];
}

export interface GeoAnswer {
  engine: string;
  model: string;
  text: string;
  citations: { url: string; domain: string; title: string }[];
  latency_ms: number;
  error: string | null;
  prompt_id: string;
  prompt_text: string;
  intent: string;
  run: number;
  at: string;
  mentions?: Record<string, number>;
  brand_mentioned?: boolean;
  brand_position?: number | null;
  brand_cited?: boolean;
  sentiment?: "positive" | "neutral" | "negative" | null;
  via?: string;       // "native" | "openrouter" | "serpapi" | "dataforseo" — the surface measured
  no_aio?: boolean;   // Google showed no AI Overview for this query (excluded from rates)
  /** persona key of the prompt at poll time; "" or absent = untagged */
  persona?: string;
}

/** Where the brand's sweep stands when nobody is watching a progress bar.
 *  `next_due_at` is null only when the brand has never completed a sweep — an
 *  invented date would be worse than saying so. */
export interface GeoPollStatus {
  brand_id: string;
  pending: number;
  done: number;
  total: number;
  auto_poll: boolean;
  interval_days: number;
  last_completed_at: string | null;
  next_due_at: string | null;
  due_now: boolean;
  due_reason: string;
  /** What "Check now" may do *before* anyone presses it. One manual check per
   *  brand per day, whoever clicks; these say whether today's is spent, who
   *  spent it, and when the next unlocks. Optional because Vercel puts the
   *  frontend live four to six minutes before Cloud Run has the matching
   *  backend: absent must read as "not used", never as "blocked". */
  manual_check_used?: boolean;
  manual_check_by?: string | null;
  manual_check_unlocks_at?: string | null;
}

export const geoPollStatus = (brandId: string, req?: RequestOptions) =>
  getJson<GeoPollStatus>(`/api/geo/brands/${brandId}/poll/status`, req);

export const geoConfig = (opts?: RequestOptions) =>
  getJson<GeoGlobalConfig>("/api/geo/config", opts);

export const geoBrands = (req?: RequestOptions) =>
  getJson<{ brands: GeoBrandRow[] }>("/api/geo/brands", req);

export const geoPrompts = (brandId: string, req?: RequestOptions) =>
  getJson<GeoPromptUniverse>(`/api/geo/brands/${brandId}/prompts`, req);

export const geoGeneratePrompts = (brandId: string) =>
  postJson<GeoPromptUniverse>(
    `/api/geo/brands/${brandId}/prompts/generate`, {},
  );

/** Replace the universe whole. A prompt whose `persona` key is ABSENT keeps
 *  whatever persona the store already has for it (an editor built before
 *  personas existed must not untag the universe by round-tripping it);
 *  `persona: ""` untags explicitly. */
export async function geoSavePrompts(brandId: string, prompts: GeoPrompt[]): Promise<GeoPromptUniverse> {
  return putJson<GeoPromptUniverse>(`/api/geo/brands/${brandId}/prompts`, { prompts });
}

export const geoBrandConfig = (brandId: string) =>
  getJson<GeoBrandConfig>(`/api/geo/brands/${brandId}/config`);

/** Patch the brand's GEO config. An omitted field is left untouched.
 *
 *  `enabled` is the odd one out and is deliberately in the same list: it writes
 *  the SHARED brand registry rather than this config document, so `false` here
 *  removes the brand from the SEO Analyst, Blog Writer and Issues as well as
 *  from GEO — reversibly, and with every stored measurement kept. It is the
 *  only field on this route a reader must be warned about before pressing.
 *  GEO-editor only; a member gets 403. */
export async function geoSaveBrandConfig(
  brandId: string,
  patch: Partial<Pick<GeoBrandConfig,
    "aliases" | "competitors" | "daily_cap" | "aio_monthly_cap" | "poll_interval_days"
    | "auto_poll" | "enabled">>,
): Promise<GeoBrandConfig> {
  return putJson<GeoBrandConfig>(`/api/geo/brands/${brandId}/config`, patch);
}

/** One resumable slice of a check: up to `batch_size` real, paid engine calls,
 *  bounded server-side so the request returns rather than holding the line for
 *  a whole sweep. A full check is many of these, driven by the loop in
 *  `components/hub/work/geo/pollLoop.ts`.
 *
 *  `poll_token` names the LOOP, not the step: the same value on every step of
 *  one press of Check now is what holds the brand's lease from the first batch
 *  to the last, so a second person is refused consistently instead of the two
 *  of them trading the brand between batches. Omitting it is still valid and
 *  falls back to per-step leasing — the backend cleans the value and never
 *  rejects it, so a token is never worth a 422 in the middle of a check. */
export const geoPollStep = (
  brandId: string,
  body: { engines?: string[]; runs?: number; batch_size?: number; poll_token?: string } = {},
  req?: RequestOptions,
) => postJson<GeoPollProgress>(`/api/geo/brands/${brandId}/poll/step`, body, req);

export const geoReport = (brandId: string, days: GeoDays = 7, req?: RequestOptions) =>
  getJson<GeoReport>(`/api/geo/brands/${brandId}/report?days=${days}`, req);

/** At most 200 answers, newest first. `total` counts every match in the span,
 *  so it can be larger than `answers.length`. */
export interface GeoAnswersPage {
  answers: GeoAnswer[];
  total: number;
  /** Both optional per the deploy-skew law. */
  days?: number;
  coverage?: GeoCoverage;
}

export const geoAnswers = (
  brandId: string,
  opts: { prompt_id?: string; engine?: string; days?: GeoDays } = {},
  req?: RequestOptions,
) => {
  const p = new URLSearchParams();
  if (opts.prompt_id) p.set("prompt_id", opts.prompt_id);
  if (opts.engine) p.set("engine", opts.engine);
  if (opts.days) p.set("days", String(opts.days));
  const qs = p.toString();
  return getJson<GeoAnswersPage>(
    `/api/geo/brands/${brandId}/answers${qs ? `?${qs}` : ""}`,
    req,
  );
};

/* ------------- GEO competitor comparison (a10) --------------------------- */

/** One tracked entity — us or a rival — scored on exactly the answers the
 *  brand was scored on, so the two can be read side by side. */
export interface GeoComparisonRow {
  key: string;
  name: string;
  is_self: boolean;
  /** the domain their citations are counted against; "" = none on record */
  domain: string;
  mention: GeoMentionStats;
  /** null = no domain on record, so the citation rate is UNKNOWN. Never draw
   *  it as a zero — that reads as "never cited", which we did not measure. */
  citation: { rate: number | null; n_answers_with_citations: number; cited_answers: number } | null;
  sov_share: number | null;
  sov_credit: number | null;
  /** mean 1-based order they are named in; lower is better, null = never named */
  avg_position: number | null;
  /** the exact strings this rate was matched on, derived from the name and
   *  domain. A 0% beside the names we searched for is debuggable; a bare 0%
   *  sends someone hunting for a bug that is really a spelling.
   *  OPTIONAL on purpose: a browser can be running this build against the
   *  previous API for minutes after a deploy — see `matchNames`. */
  match_names?: string[];
  per_engine: Record<string, number | null>;
  /** Question-level scoreboard against us; null on our own row.
   *  Compared by RATE, not by "appeared at least once" — presence saturates
   *  over a week and would score every question a tie. */
  vs_self: {
    n_prompts: number;
    ahead: number;        // questions the engines name us on more often
    behind: number;       // questions they own
    tied: number;         // same rate, both present
    both_absent: number;  // open ground: neither of us is ever named
    behind_prompt_ids: string[];
  } | null;
}

export interface GeoQuestionRow {
  prompt_id: string;
  text: string;
  intent: string;
  n: number;
  rates: Record<string, number>;
  self_rate: number;
  rivals_ahead: { key: string; name: string; rate: number }[];
  leader: string;
  engines: string[];
}

/** A domain cited on our questions that belongs to nobody we track yet — the
 *  discovery half: who else is in the answer. */
export interface GeoUntrackedDomain {
  domain: string;
  count: number;
  answers_you_absent: number;
  /** distinct questions the domain was cited on (optional per deploy-skew law) */
  n_questions?: number;
  example_prompt_ids: string[];
}

export interface GeoComparison {
  brand_id: string;
  days: number;
  entities: string[];
  names: Record<string, string>;
  domains: Record<string, string>;
  rows: GeoComparisonRow[];
  questions: GeoQuestionRow[];
  untracked_domains: GeoUntrackedDomain[];
  n_answers: number;
  n_measured: number;
  tracked_competitors: number;
  /** Optional per the deploy-skew law. */
  coverage?: GeoCoverage;
}

export const geoComparison = (brandId: string, days: GeoDays = 7, req?: RequestOptions) =>
  getJson<GeoComparison>(`/api/geo/brands/${brandId}/comparison?days=${days}`, req);

/** What a re-read of stored answers changed. Zero engine calls: nothing is
 *  re-asked, only re-parsed with the current competitor list. */
export interface GeoRescanResult {
  brand_id: string;
  days: number;
  answers_scanned: number;
  answers_updated: number;
  days_updated: string[];
  entities: string[];
  /** characters of each answer that were stored — a name past this point was
   *  never kept and only a real poll can recover it */
  text_cap: number;
}

export const geoRescan = (brandId: string, days: GeoDays = 7) =>
  postJson<GeoRescanResult>(`/api/geo/brands/${brandId}/rescan`, { days });

/* ------------- GEO score history (a10 performance dashboard) ------------- */

/** One measured day. `score` is null when nothing in it was measurable —
 *  an empty sweep scores nothing, it does not score zero.
 *
 *  `source: "unfinished"` is a day that holds answers but never banked a point
 *  (the check was cut short, or measured fewer than `min_point_answers`). It
 *  is computed on read from that day's own answers, never stored, and always
 *  `partial` — draw it as provisional, never as a settled score. */
export interface GeoHistoryPoint {
  date: string;              // YYYYMMDD
  /** when the engines answered — not when the request ran */
  at: string;
  source: "sweep" | "backfill" | "unfinished";
  score: number | null;
  components: Record<string, number>;
  /** renormalised over the components that COULD be measured, so the bars add
   *  up to the score above them */
  weights: Record<string, number>;
  missing: string[];
  mention_rate: number | null;
  /** Measured over answers that carry citations AT ALL — a smaller population
   *  than `n_measured`. It cannot be combined with `mention_rate` to derive how
   *  many answers both named and linked you; use `n_named` / `n_named_cited`,
   *  which are counted over one denominator. */
  citation_rate: number | null;
  sov_self: number | null;
  n_measured: number;
  /** Answers that named you, out of `n_measured`. Absent on points stored
   *  before the split was recorded — the panel must then draw no split rather
   *  than invent one. */
  n_named?: number;
  /** Answers that named you AND linked your site, out of `n_measured`. */
  n_named_cited?: number;
  n_answers: number;
  n_prompts: number;
  engines: Record<string, number | null>;
  competitors: Record<string, number | null>;
  /** measured on far fewer answers than the series' best — real, but thin */
  partial?: boolean;
}

export interface GeoTrendMove {
  change: number | null;
  direction: "up" | "down" | "flat" | "unknown";
}

/** One ISO week of sweeps, derived on read from the per-sweep points. A week
 *  with no sweep is ABSENT rather than drawn as zero, so `delta_score` is
 *  against the previous week that actually has a score. */
export interface GeoWeeklyPoint {
  week: string;            // e.g. "2026-W35"
  start: string;           // YYYYMMDD of that week's Monday
  score: number | null;
  mention_rate: number | null;
  citation_rate: number | null;
  n_sweeps: number;
  /** every sweep that week was thin — the bar is provisional, not a cliff */
  all_partial: boolean;
  delta_score: number | null;
}

/** One sweep's own record: when it ran, what stopped it, which engines it
 *  reached — what a human reads when a chart point looks wrong. */
export interface GeoRunLogEntry {
  id: string;
  recorded_at: string;
  day: string;             // YYYYMMDD
  /** null when nothing in the sweep produced a timestamped record */
  started_at: string | null;
  finished_at: string;
  duration_s: number | null;
  trigger: string;         // "cron" | "manual" — who started it
  steps: number;
  done: number;
  total: number;
  completed: boolean;
  /** "completed", or the terminal reason when the sweep stopped short */
  stopped_because: string;
  terminal_reason: string | null;
  /** engines that produced at least one usable answer, in the panel's order */
  engines: string[];
  calls: number;
  /** engine id -> calls that errored */
  errors: Record<string, number>;
  /** queries where Google published no AI answer at all (not an error) */
  no_aio: number;
  score: number | null;
  /** where the Action Plan stood when this sweep ran; null = no plan yet */
  plan_progress: { done: number; total: number } | null;
}

export interface GeoHistory {
  brand_id: string;
  /** the clamped N, or for `all` its first point to today (0 = nothing) */
  days: number;
  /** Optional per the deploy-skew law. */
  span?: "all" | "days";
  /** how many of `points` are `source: "unfinished"`. Optional, as above. */
  n_unfinished?: number;
  points: GeoHistoryPoint[];
  /** BOTH optional per the deploy-skew law: a backend from before the rollup
   *  and run log existed simply does not send them. */
  weekly?: GeoWeeklyPoint[];
  runs?: GeoRunLogEntry[];
  trend: {
    current: GeoHistoryPoint | null;
    previous: GeoHistoryPoint | null;
    first: GeoHistoryPoint | null;
    since_last: GeoTrendMove;
    since_start: GeoTrendMove;
    n_points: number;
  };
  component_labels: Record<string, string>;
  min_point_answers: number;
  names: Record<string, string>;
  backfill_days: number;
}

/** `weeks` is how many weeks of `weekly` to roll up (the backend's default is
 *  12, its ceiling 52); omitted, the backend decides. */
export const geoHistory = (brandId: string, days: GeoDays = 90, req?: RequestOptions, weeks?: number) =>
  getJson<GeoHistory>(
    `/api/geo/brands/${brandId}/history?days=${days}${weeks ? `&weeks=${weeks}` : ""}`,
    req,
  );

/* --------------------- GEO Action Plan (a10 strategy) -------------------- */

/** The place an action happens, resolved from the discovered venue list rather
 *  than from whatever the strategist model typed. `null` = work on our own
 *  site. Never a name the backend could not verify — those actions are dropped
 *  before they reach here. */
export interface GeoStrategyVenue {
  name: string;
  url: string;
  kind: "community" | "listicle" | "review" | "forum" | "video";
  cited_where_absent: number;
  examples: { title: string; url: string }[];
}

export interface GeoStrategyAction {
  id: string;
  title: string;
  venue: GeoStrategyVenue | null;
  deliverable: string;
  /** 2-4 short imperative steps; empty on plans saved before steps existed */
  steps?: string[];
  detail: string;
  owner_role: string;
  effort: "low" | "medium" | "high";
  impact: "low" | "medium" | "high";
  kpi: string;
  /** the model's KPI was off-list and was coerced to the nearest allowed one —
   *  the target sentence may read slightly off its KPI */
  kpi_coerced?: boolean;
  target: string;
  /** what doing this is expected to move, in the plan's own words */
  expected_impact?: string;
  why_evidence: string;
  status: "todo" | "in_progress" | "done" | "skipped";
  status_at?: string;
  /** free text — a name, an email, "the agency"; "" or absent = unassigned */
  assignee?: string;
  assigned_at?: string;
}

/** A fortnight of work. Waves arrive calendar-ordered from the backend. */
export interface GeoStrategyWave {
  weeks: string;
  title: string;
  objective: string;
  why_evidence: string;
  actions: GeoStrategyAction[];
}

export interface GeoStrategyBaseline {
  measured_at: string;
  n_answers: number;
  mention_rate: number;
  citation_rate: number;
  sov_self: number;
  aio_named_rate: number;
  aio_cited_rate: number;
  source_gap_top_count: number;
  missing_questions_count: number;
  winning_questions_count: number;
  [key: string]: unknown;
}

export interface GeoStrategy {
  summary: string;
  waves: GeoStrategyWave[];
  monitoring: { cadence: string; review_ritual: string; leading_indicators: string[] };
  expectations: string;
  baseline: GeoStrategyBaseline;
  /** provenance of the venue list this plan was built from */
  venues?: {
    category: string;
    counts: Record<string, number>;
    searched: number;
    complete: boolean;
    errors: string[];
  };
  /** actions refused because they named a venue we could not verify — shown,
   *  not swallowed: a plan that silently shrank is worth investigating */
  dropped_actions?: { title: string; venue: string; reason: string }[];
  generated_at: string;
}

export interface GeoStrategyDoc {
  brand_id: string;
  current: GeoStrategy | null;
  history?: { generated_at: string; summary: string }[];
}

export const geoStrategyGet = (brandId: string, req?: RequestOptions) =>
  getJson<GeoStrategyDoc>(`/api/geo/brands/${brandId}/strategy`, req);

export const geoStrategyGenerate = (brandId: string) =>
  postJson<GeoStrategyDoc>(`/api/geo/brands/${brandId}/strategy/generate`, {});

/** Move an action and/or hand it to someone. Either field alone is a valid
 *  request; `assignee: ""` clears the assignment. */
export async function geoStrategyActionUpdate(
  brandId: string, actionId: string,
  body: { status?: GeoStrategyAction["status"]; assignee?: string },
): Promise<GeoStrategyDoc> {
  return putJson<GeoStrategyDoc>(
    `/api/geo/brands/${brandId}/strategy/actions/${actionId}`,
    body,
  );
}

/** @deprecated Use `geoStrategyActionUpdate` — same endpoint, wider body. */
export const geoStrategyActionStatus = (
  brandId: string, actionId: string, status: GeoStrategyAction["status"],
): Promise<GeoStrategyDoc> => geoStrategyActionUpdate(brandId, actionId, { status });

/* ------------- GEO Content Optimizer (a10, Layers 1-6) ------------------- */

export interface OptimizerGap { kind: string; priority: number; message: string }

export interface OptimizerTermEntry {
  term: string;
  display: string;
  importance: number;
  prevalence: number;
  range: [number, number];
  confidence: string;
  brand?: boolean;
}

export interface OptimizerSubtopicCoverage {
  label: string;
  covered: boolean;
  best_sim: number;
  evidence: string;
}

export interface OptimizerBand {
  feature: string;
  n: number;
  kind: string;
  lo?: number | null;
  hi?: number | null;
  median?: number | null;
  modes?: number[] | null;
  confidence: string;
  note: string;
}

export interface OptimizerReport {
  total: number;
  term_coverage: number;
  semantic_coverage: number | null;
  structure_fit: number;
  stuffing_penalty: number;
  winners_median: number | null;
  degraded: string[];
  gaps: OptimizerGap[];
  /** the mirror of `gaps`: what the draft already does the way the winners do.
   *  Optional per deploy-skew law — absent on reports scored before it existed. */
  strengths?: { kind: string; message: string }[];
  draft_features: Record<string, number>;
  subtopic_coverage: OptimizerSubtopicCoverage[];
  draft_term_counts: Record<string, number>;
}

export interface OptimizerAnalysis {
  meta: {
    analysis_id: string;
    keyword: string;
    locale: string;
    created_at: string;
    n_docs: number;
    article_share: number;
    warnings: string[];
    degraded: string[];
    volatility: string;
    aio_present: boolean;
    paa: string[];
  };
  results: { rank: number; url: string; title: string; page_type: string; excluded: string; flags: string[] }[];
  term_profile: OptimizerTermEntry[];
  subtopics: { label: string; suggested_heading: string; doc_idxs: number[] }[];
  structure_bands: Record<string, OptimizerBand>;
  winners_median_score: number | null;
  last_report?: OptimizerReport;
  disclaimer: string;
}

export interface OptimizerIndexRow {
  id: string;
  keyword: string;
  locale: string;
  created_at: string;
  n_docs: number;
  score: number | null;
  /** the page-check verdict label, when the analysis carries one. Optional AND
   *  nullable: rows written before page checks existed do not send it. */
  verdict?: string | null;
  /** the checked page's URL; "" when a pasted draft was checked */
  source_url?: string;
}

/* ------------- GEO Page check (a10) -------------------------------------- */

/** "Will publishing this page help or hurt?" — the whole read, brand-scoped.
 *  Replaces the old un-scoped /api/geo/optimizer/* endpoints, which are
 *  DELETED from the backend. */

export interface GeoPageCheckVerdict {
  label: "likely helps" | "needs work" | "likely cannibalizes" | "cannot tell";
  reasons: string[];
  confidence: "high" | "medium" | "low";
}

export interface GeoPageCheckBlock {
  /** "" when a pasted draft was checked rather than a live URL */
  source_url: string;
  target_query: string;
  /** where the target query came from — "given" is the user's own keyword */
  target_query_source: "given" | "page_title" | "draft_heading";
  verdict: GeoPageCheckVerdict;
  pros: { kind: string; message: string }[];
  /** gaps plus unanswered People-Also-Ask questions; `priority` is present on
   *  the gap-derived rows */
  cons: { kind: string; priority?: number; message: string }[];
  cannibalization: {
    risk: "high" | "medium" | "low" | "unknown";
    evidence: { kind: "serp" | "corpus" | "gsc"; url: string; detail: string }[];
    note: string;
  };
  page_flags: string[];
  checked_at: string;
  disclaimer: string;
}

/** The full analysis document: the optimizer snapshot plus the page-check
 *  block. `page_check` is optional — analyses stored by the old optimizer
 *  never got one. */
export interface GeoPageCheckDoc extends OptimizerAnalysis {
  page_check?: GeoPageCheckBlock;
}

/** One page (URL) or one draft against today's winners for its target query,
 *  plus a cannibalization read against the brand's own pages. Exactly one of
 *  `url` / `draft`. Costs a SERP sweep; re-scoring against the pinned snapshot
 *  (`geoPageCheckRescore`) never re-spends. */
export const geoPageCheck = (
  brandId: string,
  body: { url?: string; draft?: string; keyword?: string; locale?: string },
) => postJson<GeoPageCheckDoc>(`/api/geo/brands/${brandId}/page-check`, body);

export const geoPageChecks = (brandId: string, req?: RequestOptions) =>
  getJson<{ analyses: OptimizerIndexRow[] }>(`/api/geo/brands/${brandId}/page-checks`, req);

export const geoPageCheckGet = (brandId: string, id: string) =>
  getJson<GeoPageCheckDoc>(`/api/geo/brands/${brandId}/page-checks/${id}`);

/** Deterministic re-score of an edited draft against the PINNED snapshot — no
 *  new SERP call. Refresh = run `geoPageCheck` again explicitly. */
export const geoPageCheckRescore = (brandId: string, id: string, body: { draft: string }) =>
  postJson<OptimizerReport>(`/api/geo/brands/${brandId}/page-checks/${id}/rescore`, body);

/* ------------- Issues (the console's own record of what is wrong) -------- */

export interface IssueFix {
  label: string;
  /** workspace slug the fix lives in — "seo" | "geo" */
  workspace: string;
  /** the subject to open it on — a brand id */
  subject: string;
  /** a section id of that workspace */
  section: string;
}

export interface Issue {
  /** stable across reads — hash of (area, brand, code), so a row can be keyed */
  id: string;
  severity: "high" | "medium" | "low";
  /** "seo" | "geo" | "runs" */
  area: string;
  brand_id: string;
  brand: string;
  code: string;
  title: string;
  detail: string;
  /** where to go to fix it; null = nowhere specific to send anyone */
  fix: IssueFix | null;
  since: string | null;
}

/** Most severe first. A source that could not be read arrives as a
 *  low-severity issue of its own — never as an empty, healthy-looking list. */
export interface IssuesPayload {
  issues: Issue[];
  counts: { high: number; medium: number; low: number };
  generated_at: string;
}

export const getIssues = (req?: RequestOptions) =>
  getJson<IssuesPayload>("/api/issues", req);

/* ------------- Asks (feedback, problems and agent requests) ------------- */
/* What people send from the console's three forms. Anyone signed in can file
   one; the inbox and its status changes are admin-only. */

export type AskKind = "feedback" | "issue" | "agent";
export type AskStatus = "new" | "seen" | "done";

/** The body of `POST /api/asks`. `note` is the text every kind carries; the
 *  rest belong to one kind each. `page` is the hash the form was opened from. */
export interface AskBody {
  kind: AskKind;
  note?: string;
  where?: string;
  name?: string;
  job?: string;
  gets?: string;
  cadence?: string;
  page?: string;
}

export interface Ask {
  id: string;
  kind: AskKind;
  /** The form's fields as sent — `note`, `where`, `name`, `job`, `gets`, `cadence`. */
  fields: Record<string, string>;
  from: { user_id: string; email: string; name: string };
  page: string;
  status: AskStatus;
  created_at: string;
  updated_at: string;
}

export interface AskList {
  /** Newest first. */
  asks: Ask[];
  total: number;
  /** How many are still `new` — the rail badge's figure. */
  new: number;
}

/** What the backend actually sent. Every field optional, the same deploy-skew
 *  rule as `RawBrandSummary`: the console reads a new field with a default. */
type RawAsk = Partial<Omit<Ask, "from" | "fields">> & {
  fields?: Record<string, unknown>;
  from?: Partial<Ask["from"]>;
};

const ASK_KINDS: readonly AskKind[] = ["feedback", "issue", "agent"];
const ASK_STATUSES: readonly AskStatus[] = ["new", "seen", "done"];

const ask = (raw: RawAsk): Ask => {
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw.fields ?? {})) {
    if (typeof v === "string") fields[k] = v;
  }
  return {
    id: raw.id ?? "",
    kind: ASK_KINDS.includes(raw.kind as AskKind) ? (raw.kind as AskKind) : "feedback",
    fields,
    from: { user_id: raw.from?.user_id ?? "", email: raw.from?.email ?? "", name: raw.from?.name ?? "" },
    page: raw.page ?? "",
    status: ASK_STATUSES.includes(raw.status as AskStatus) ? (raw.status as AskStatus) : "new",
    created_at: raw.created_at ?? "",
    updated_at: raw.updated_at ?? raw.created_at ?? "",
  };
};

/** 201 `{id, created_at}`; 422 when the text is missing; 502 on a failed write. */
export const submitAsk = (body: AskBody) =>
  postJson<{ id: string; created_at: string }>("/api/asks", body);

/** Admin only. Newest first; `limit` caps the rows, not `total` or `new`. */
export async function listAsks(
  status: "all" | "new" = "all",
  limit = 200,
  opts?: RequestOptions,
): Promise<AskList> {
  const raw = await getJson<{ asks?: RawAsk[]; total?: number; new?: number }>(
    `/api/admin/asks?status=${status}&limit=${limit}`, opts,
  );
  const asks = (raw.asks ?? []).map(ask).filter((a) => a.id);
  return {
    asks,
    total: raw.total ?? asks.length,
    new: raw.new ?? asks.filter((a) => a.status === "new").length,
  };
}

/** Admin only. Answers with the updated ask. */
export const setAskStatus = (id: string, status: AskStatus) =>
  postJson<RawAsk>(`/api/admin/asks/${encodeURIComponent(id)}/status`, { status }).then(ask);

/* ------------- Schedule (the cron jobs that drive the agents) ------------ */

export interface CronSchedule { cron: string; timezone: string }
export interface CronAttempt { time: string; ok: boolean }

export interface CronJob {
  id: string;
  /** the registry's curated name; null on a job the registry does not know */
  name: string | null;
  agent_id: string | null;
  agent_label: string | null;
  /** "POST /api/geo/cron/poll" form */
  endpoint: string;
  purpose: string | null;
  why_time: string | null;
  schedule: CronSchedule | null;
  state: "ENABLED" | "PAUSED" | null;
  last_attempt: CronAttempt | null;
  next_time: string | null;
  /** "live_only" = firing in production with no registry entry (name, purpose
   *  and why_time null); "registry_only" = expected by the backend but absent
   *  from the scheduler — a dead cron — with `schedule` carrying the expected
   *  values. When `scheduler_ok` is false EVERY row arrives "registry_only",
   *  because expectations were all that could be read. */
  origin: "live_registered" | "live_only" | "registry_only";
}

/** `scheduler_ok: false` is the honest-partial state: the rows are the
 *  registry's expectations only, and every live field is null. */
export interface CronJobsPayload {
  generated_at: string;
  scheduler_ok: boolean;
  scheduler_error: string | null;
  jobs: CronJob[];
}

export const getCronJobs = (req?: RequestOptions) =>
  getJson<CronJobsPayload>("/api/cron/jobs", req);

/* ------------- Inbox Triage (a12): Gmail to a sheet, read-only ----------- */

/** What the last look at the named sheet found. `null` means it has not been
 *  looked at since it was named.
 *
 *  - `not_yours` — the signed-in person does not own the sheet and cannot edit
 *    it; nothing was written.
 *  - `mr_source` — a sheet the Marketing Research agent reads, refused so that
 *    recruiting mail never lands in a team-wide sheet; nothing was written. */
export type InboxSheetCheck =
  | "ok" | "not_shared" | "not_found" | "not_editable" | "not_yours" | "mr_source";

/** What the agent did about putting the Inbox tab in newest-first order.
 *  `applied` and `already` mean it is in order; `pending` that the sort has
 *  not been tried yet; `blocked` that it was tried and something in the sheet
 *  is in the way — mail is still written, and `ordering_note` says what.
 *  `filtered` (since 2026-10-19) is a basic filter the reader keeps on the
 *  tab: a supported way of working, not a fault — the tab is not re-sorted,
 *  mail is still added at the top, and nothing is retried. */
export type InboxSheetOrdering = "applied" | "already" | "pending" | "blocked" | "filtered";

/** Google Sheets could not be reached for this account's sheet on several
 *  polls in a row, so polling waits until `open_until`. `open` is the
 *  server's answer at `generated_at`; `open_until` is null while closed. */
export interface InboxSheetBreaker {
  open: boolean;
  open_until: string | null;
  failures: number;
}

/** GLOBAL — the same for every caller. The AI service refused the agent's
 *  account, so no inbox is summarised until one probe call succeeds. Every
 *  key but `open` is null while it is closed, and `open` stays true past
 *  `open_until` until a probe actually closes it. */
export interface InboxModelBreaker {
  open: boolean;
  open_until: string | null;
  /** The server's sentence. The panel says its own, calmer one instead. */
  reason: string | null;
  since: string | null;
  /** The provider's HTTP status that opened it. Not shown. */
  status: number | null;
}

/** This inbox's polls postponed for want of time in the scheduled run, since
 *  the last one that completed. `count` is 0 and the rest null once one does. */
export interface InboxDeferred {
  at: string | null;
  reason: string | null;
  count: number;
}

/** One account's pipe, whole. Every write below answers with this same
 *  object, so a workspace never has to re-read after acting. */
export interface InboxStatus {
  /** Switched on per account by whoever runs the deployment; nothing below
   *  can be changed from the console while this is false. */
  enabled: boolean;
  /** The account the agent writes to the sheet as. The sheet has to be shared
   *  with it as an Editor. */
  service_account_email: string;
  gmail: {
    connected: boolean;
    address: string | null;
    connected_at: string | null;
  };
  sheet: {
    id: string | null;
    url: string | null;
    title: string | null;
    check: InboxSheetCheck | null;
    checked_at: string | null;
    /** Both optional: a backend from before the rule sends neither key, and
     *  the frontend deploys ahead of the backend. Absent is read as null. */
    ordering?: InboxSheetOrdering | null;
    /** The backend's own sentence, present when `ordering` is `blocked` or
     *  `filtered`. Only the `blocked` one is shown verbatim. */
    ordering_note?: string | null;
  };
  /** The three below are optional for the same reason: the frontend deploys
   *  ahead of the backend, and a backend from before them sends no key.
   *  Absent is read as "nothing to say". `sheet_breaker` since 2026-10-19,
   *  `model_breaker` and `deferred` since 2026-12-01. */
  sheet_breaker?: InboxSheetBreaker | null;
  model_breaker?: InboxModelBreaker | null;
  deferred?: InboxDeferred | null;
  /** The work-tabs question (a12 v2, S5). Both optional and read with a
   *  default everywhere: a backend from before them sends neither key, and
   *  then the Work tabs band is not drawn at all. */
  profile?: InboxProfile | null;
  tabs?: InboxTabs | null;
  /** "Ask about your mail" (a12 chat P1). Optional and read with a default:
   *  absent, `null`, or any state but `"on"` means the band is not drawn. */
  chat?: InboxChatSwitch | null;
  /** The first pass over the last 90 days. `total` is null until it is known;
   *  `state` is null for an account that has never connected Gmail (the
   *  backend has no backfill document to read a state from yet). */
  backfill: {
    state: "not_started" | "running" | "done" | null;
    done: number;
    total: number | null;
  };
  last_poll: {
    at: string | null;
    ok: boolean | null;
    messages_read: number | null;
    error: string | null;
  };
  next_poll_at: string | null;
  rows_24h: number;
  needs_review: number;
  generated_at: string;
}

export const inboxStatus = (req?: RequestOptions) =>
  getJson<InboxStatus>("/api/inbox/status", req);

/** Where to send the browser for Google's consent screen. 503 with a `detail`
 *  when the deployment lacks the OAuth secret or the token key. */
export const inboxOauthStart = () =>
  postJson<{ url: string }>("/api/inbox/oauth/start", {});

/** Finish the exchange with what Google sent back to `/oauth/google`. The
 *  bearer on the call is what ties the grant to this account. */
export const inboxOauthComplete = (code: string, state: string) =>
  postJson<InboxStatus>("/api/inbox/oauth/complete", { code, state });

/** Name the sheet by link or ID. 400 with a `detail` for a reference that
 *  cannot be parsed; anything the sheet itself is wrong about is answered in
 *  `sheet.check`, not as an error. */
export const inboxSetSheet = (ref: string) =>
  putJson<InboxStatus>("/api/inbox/sheet", { ref });

export const inboxCheckSheet = () =>
  postJson<InboxStatus>("/api/inbox/sheet/check", {});

/** The disconnect reply: the usual status, plus whether Google confirmed the
 *  grant was revoked. Optional because an older backend does not send it; a
 *  missing field is read as "not confirmed", never as success. */
export interface InboxDisconnectResult extends InboxStatus {
  google_revoked?: boolean;
}

/** Stops reading, deletes the stored rows and the hub's copy of the Google
 *  permission, and asks Google to revoke the grant — `google_revoked` says
 *  whether Google confirmed it. The sheet is not touched, and the server keeps
 *  its reference. */
export const inboxDisconnect = () =>
  postJson<InboxDisconnectResult>("/api/inbox/disconnect", {});

/* ---------- Inbox Triage work tabs (a12 v2, S5 contract as shipped) ------- */

/** Where the agent's own reading of the last 90 days stands.
 *
 *  - `off` — not on for this account: no `tabs` key, every route 404s, and
 *    the band says nothing.
 *  - `waiting` — the first read of the mail is still running.
 *  - `requested` — suggestions are being worked out now (a run is due).
 *  - `ready` — `tabs` below are the suggestions.
 *  - `not_enough` — `reason_code` says whether there was too little mail or
 *    no groups distinct enough; the two are never said the same way.
 *  - `unavailable` — an honest failure; "Try again" asks once more. */
export type InboxProfileState =
  | "off" | "waiting" | "requested" | "ready" | "not_enough" | "unavailable";

export type InboxProfileReason =
  | "few_conversations" | "no_clear_groups" | "model_paused" | "no_time" | "bad_answer" | "error";

/** One kind of work the agent proposes as a tab. Its sample subjects are not
 *  here: they are other people's words and come only from
 *  `inboxTabsExamples`, on request. */
export interface InboxProfileSuggestion {
  key: string;
  name: string;
  about: string;
  conversations: number;
}

export interface InboxProfile {
  state: InboxProfileState;
  reason_code?: InboxProfileReason | null;
  /** The server's own sentence, only while `unavailable` (never mail text). */
  reason?: string | null;
  /** `days` is days with mail; `span_days` how far back was read (null for a
   *  record from before it). */
  seen?: { conversations: number; days: number; span_days?: number | null } | null;
  /** The "not enough" thresholds, never hard-coded on this side. */
  need?: { conversations: number; days: number } | null;
  at?: string | null;
  /** Only while `ready`. */
  tabs?: InboxProfileSuggestion[] | null;
  /** "Suggest again" calls left today (UTC day); null while `off`. */
  suggest_left?: number | null;
}

/** A work tab's life. `being_made` until the agent's next read makes it in
 *  the sheet; `filling` until its first fill; `ours` once it is kept up to
 *  date; `off` when she left it out of her list (it stays in her sheet);
 *  `deleted` when she deleted it in Sheets; `claimed` when a tab of hers
 *  already had that title; `failed` when the agent could not make it (it
 *  keeps trying). */
export type InboxTabState =
  | "being_made" | "filling" | "ours" | "deleted" | "claimed" | "failed" | "off";

export interface InboxTab {
  id: string;
  name: string;
  about?: string | null;
  source?: "suggested" | "own";
  state: InboxTabState;
  open?: number | null;
  your_move?: number | null;
  /** The suggestion it came from; null for her own. */
  key?: string | null;
  /** Its sheet tab id, only while `filling` or `ours`. */
  gid?: number | null;
  /** When it was first saved. */
  created_at?: string | null;
  /** When its state last changed: dates "Taking longer than usual". */
  state_at?: string | null;
}

/** Absent from the status payload unless work tabs are on for the caller. */
export interface InboxTabs {
  items: InboxTab[];
  answered_at?: string | null;
  dismissed_at?: string | null;
  /** Set by a reconnect when she has tabs: the question is asked again. */
  reconnected_at?: string | null;
  max_tabs?: number;
  reserved?: string[];
  /** The fixed tabs that exist or will exist for her (may be [] or one). */
  fixed?: string[] | null;
  /** Her list's version: sent back on every PUT (0 before she has tabs). */
  version?: number;
  /** Not sent yet; read with a default for when it is. */
  routing?: { done: number; total: number } | null;
}

/** One tab she wants ON. `id` = an existing tab (a rename keeps its sheet
 *  tab; an off, deleted or failed one comes back). `key` = a suggestion she
 *  kept. Neither = a new tab of her own. `about: null` keeps the stored
 *  description; a string replaces it. */
export interface InboxTabChoice {
  id: string | null;
  key: string | null;
  name: string;
  about: string | null;
}

/** The full list she wants, with `version` as the list was loaded. Anything
 *  she had and left out turns off, never deleted from her sheet. 200
 *  `{tabs}`; 422 `{errors: [{index, field, code, message}]}`; 409 `{code:
 *  "stale"}` when her list moved since (reload and start again); 400 without
 *  `version`. Nothing is made in the sheet by this call. */
export const inboxTabsSave = (version: number, items: InboxTabChoice[]) =>
  putJson<{ tabs: InboxTabs }>("/api/inbox/tabs", { version, items });

/** "Suggest again" / "Try again". 202 with the new profile state; at most 3 a
 *  day, then 429 `{code: "limit"}`. */
export const inboxTabsSuggest = () =>
  postJson<{ profile?: Partial<InboxProfile> | null }>("/api/inbox/tabs/suggest", {});

/** "Not now", stored on the server so the sheet's pointer can go away. */
export const inboxTabsDismiss = () =>
  postJson<{ tabs: InboxTabs }>("/api/inbox/tabs/dismiss", {});

/** At most three subject lines for one suggestion, cut by the server. Asked
 *  for only when "Show examples" is pressed, and kept only in memory. */
export const inboxTabsExamples = (key: string, req?: RequestOptions) =>
  getJson<{ key: string; subjects: string[] }>(
    `/api/inbox/tabs/examples?key=${encodeURIComponent(key)}`, req);

/* ------------- Inbox Triage chat (a12 chat P1: "Ask about your mail") ------
 *
 * Every wire shape of the chat lives in this one block, and every field is
 * read through `readChatTurn` / `readChatHistory` / `readChatLimits` in
 * `components/hub/work/inbox.ts`, so a renamed field is a change here and
 * there, nowhere else. The shapes are the backend's as built (f8043cf,
 * `app/routers/inbox.py` + `pipeline.chat_*`). Every field is still optional
 * because this page can deploy ahead of the backend: a missing one is read
 * as "nothing to say", never as a value.
 *
 * Refusals are `{code, message}` at the top level (the caps add `resets_at`;
 * `sheet_layout` and `sheet_unreachable` may add `retry_at`, which the panel
 * does not read): 403 `off` · 409 `not_connected` `no_sheet` `sheet_layout`
 * `busy` · 422 `empty` `too_long` (over 1000 characters, after trimming) ·
 * 429 `daily_cap` `read_cap` (her sheet's reads for the day, apart from the
 * question count) `ticket_cap` · 502 `ticket_not_saved` · 503 `model_paused`
 * `sheet_unreachable` `model_failed` `offline` · 500 `internal`. FastAPI's own
 * 422 (`detail` array) carries no code and is read as a generic failure. */

/** `chat` in the status payload. */
export interface InboxChatSwitch {
  state?: "off" | "on" | string | null;
  /** Questions a day. The chat routes' own `limits.cap` wins once loaded. */
  cap?: number | null;
}

/** One email an answer stood on. `url` is built by the server (with
 *  `authuser` set to her connected address); the panel never builds one.
 *  `link` carries the same link. The sender is `from`. */
export interface InboxChatCitation {
  n?: number | null;
  message_id?: string | null;
  url?: string | null;
  link?: string | null;
  title?: string | null;
  from?: string | null;
  /** `YYYY-MM-DD`. */
  date?: string | null;
  source?: string | null;
}

/** What the answer actually searched (decisions.md §5). */
export interface InboxChatScope {
  /** The last successful read of her mail the answer used. */
  as_of?: string | null;
  rows_searched?: number | null;
  rows_since?: string | null;
  open_seen?: number | null;
  open_total?: number | null;
  backfill_running?: boolean | null;
}

export interface InboxChatTicket {
  /** `A12-` and six characters, shown verbatim. */
  ref?: string | null;
  filed_at?: string | null;
}

export interface InboxChatAnswer {
  /** P1: answer | not_found | clarify | out_of_scope | ticket_offer. Anything
   *  else is drawn as plain text with its citations. `text` carries `[n]`
   *  markers that match `citations[].n`. */
  kind?: string | null;
  text?: string | null;
  citations?: InboxChatCitation[] | null;
  /** Always [] in P1; reserved for P2. Not read. */
  proposals?: unknown[] | null;
  ticket?: InboxChatTicket | null;
  scope?: InboxChatScope | null;
}

/** One exchange: her words (`question.text`) and what came back. A question
 *  is `kind: "question"` with an `answer` and `ticket: null`; a problem
 *  report is `kind: "report"` with `answer: null` and its `ticket` here. */
export interface InboxChatTurn {
  id?: string | null;
  client_id?: string | null;
  at?: string | null;
  kind?: string | null;
  question?: { text?: string | null } | null;
  answer?: InboxChatAnswer | null;
  ticket?: InboxChatTicket | null;
}

/** Her questions today. Resets at midnight Asia/Kolkata (`resets_at`). */
export interface InboxChatLimits {
  used?: number | null;
  cap?: number | null;
  resets_at?: string | null;
}

export interface InboxChatHistory {
  state?: string | null;
  turns?: InboxChatTurn[] | null;
  limits?: InboxChatLimits | null;
  tickets_left?: number | null;
}

export interface InboxChatSent {
  turn?: InboxChatTurn | null;
  limits?: InboxChatLimits | null;
  /** True when `client_id` matched a stored turn: nothing new was counted. */
  replayed?: boolean | null;
}

export interface InboxChatReported {
  turn?: InboxChatTurn | null;
  tickets_left?: number | null;
  replayed?: boolean | null;
}

export interface InboxChatCleared {
  turns?: InboxChatTurn[] | null;
  limits?: InboxChatLimits | null;
}

/** Her history, oldest first. One Firestore read. 403 `{code: "off"}` when the
 *  switch does not cover her. */
export const inboxChatHistory = (req?: RequestOptions) =>
  getJson<InboxChatHistory>("/api/inbox/chat?limit=20", req);

/** One question, answered whole (never streamed). `clientId` is made once per
 *  typed message and sent again on a retry, so a retry replays rather than
 *  asks twice. Refusals are `{code, message}` at the top level. */
export const inboxChatSend = (text: string, clientId: string, req?: RequestOptions) =>
  postJson<InboxChatSent>("/api/inbox/chat/messages", { text, client_id: clientId }, req);

/** A problem report to the team. No model call, so it works while asking is
 *  paused or capped; idempotent on `clientId`. */
export const inboxChatReport = (text: string, clientId: string, req?: RequestOptions) =>
  postJson<InboxChatReported>("/api/inbox/chat/reports", { text, client_id: clientId }, req);

/** Clears her turns. The day's count is kept; reports stay with the team. */
export const inboxChatClear = (req?: RequestOptions) =>
  deleteJson<InboxChatCleared>("/api/inbox/chat", req);
