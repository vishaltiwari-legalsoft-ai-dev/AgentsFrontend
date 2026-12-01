/* Same-origin relay to the Cloud Run backend.
 *
 * The org's Domain Restricted Sharing policy forbids `allUsers` on Cloud Run —
 * and silently re-strips it when granted — so the browser never calls the
 * backend directly in production. It calls this route (same origin as the
 * page), which forwards to Cloud Run. Bodies are streamed both ways, so
 * responses are not buffered against the platform's body-size ceiling.
 *
 * Google identity token: OFF unless BACKEND_ID_TOKEN=on. agentsbackend runs
 * with run.googleapis.com/invoker-iam-disabled=true, so Cloud Run checks no
 * Google identity; the only auth is the app's own JWT in Authorization, which
 * FastAPI verifies. Minting from GCP_SA_KEY bought nothing and tied every
 * request to one service-account key — when that key was disabled, the relay
 * answered 503 "invalid_grant" to every call until it was re-enabled.
 *
 * BACKEND_ID_TOKEN=on mints again, for a service whose invoker IAM is on. A
 * missing key or a failed mint is never the user's error: the request goes
 * out without a token (Cloud Run then decides), one warning line is logged,
 * and minting rests for MINT_BACKOFF_MS. A minted token rides in
 * X-Serverless-Authorization, which Cloud Run verifies and strips — the app's
 * Authorization header is never touched.
 *
 * Local dev never comes through here: NEXT_PUBLIC_API_URL is unset there, so
 * lib/api.ts talks to localhost:8080 directly. Production sets it to
 * "/backend", which lands every /backend/api/* request on this file.
 */
import type { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const UPSTREAM =
  process.env.BACKEND_ORIGIN ||
  "https://agentsbackend-255561670915.us-central1.run.app";

import { GoogleAuth } from "google-auth-library";

// Hand-rolled signing is exactly the kind of crypto that fails only in
// production, so the official client mints when minting is on.
let auth: GoogleAuth | null = null;
const MINT_BACKOFF_MS = 60_000;
let mintRestingUntil = 0;

function mintingOn(): boolean {
  return (process.env.BACKEND_ID_TOKEN ?? "").trim().toLowerCase() === "on";
}

/** First line of an error, with anything token- or key-shaped cut out. */
function safeReason(exc: unknown): string {
  const msg = exc instanceof Error ? exc.message : String(exc);
  return (msg.split("\n")[0] ?? "")
    .replace(/-----BEGIN[\s\S]*/g, "[key material removed]")
    .replace(/eyJ[\w-]*\.[\w-]*\.?[\w-]*/g, "[token removed]")
    .slice(0, 160);
}

function withoutToken(reason: string): null {
  mintRestingUntil = Date.now() + MINT_BACKOFF_MS;
  console.warn(`backend relay: forwarding without a Google identity token (${reason})`);
  return null;
}

/** A Cloud Run identity token, or null when minting is off or failed. */
async function identityToken(): Promise<string | null> {
  if (!mintingOn() || Date.now() < mintRestingUntil) return null;
  const raw = process.env.GCP_SA_KEY;
  if (!raw) return withoutToken("GCP_SA_KEY is not set");
  try {
    // A parse error can quote the input, so its message is never logged.
    auth ||= new GoogleAuth({ credentials: JSON.parse(raw) });
  } catch {
    return withoutToken("GCP_SA_KEY is not valid JSON");
  }
  try {
    const client = await auth.getIdTokenClient(UPSTREAM);
    return await client.idTokenProvider.fetchIdToken(UPSTREAM);
  } catch (exc) {
    return withoutToken(`minting failed: ${safeReason(exc)}`);
  }
}

async function relay(
  req: NextRequest,
  ctx: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const { path } = await ctx.params;
  const search = new URL(req.url).search;
  const target = `${UPSTREAM}/${path.map(encodeURIComponent).join("/")}${search}`;

  const headers = new Headers(req.headers);
  // hop-by-hop and origin-bound headers must not be forwarded; a caller's own
  // X-Serverless-Authorization never reaches Cloud Run — only one minted here
  for (const h of ["host", "connection", "content-length", "accept-encoding", "x-serverless-authorization"]) {
    headers.delete(h);
  }
  const token = await identityToken();
  if (token) headers.set("X-Serverless-Authorization", `Bearer ${token}`);

  const body = req.method === "GET" || req.method === "HEAD" ? undefined : req.body;
  const upstream = await fetch(target, {
    method: req.method,
    headers,
    body,
    redirect: "manual",
    // required by undici whenever a request body is a stream
    ...(body ? { duplex: "half" as const } : {}),
  });

  const out = new Headers(upstream.headers);
  // recomputed by the platform for the re-streamed body
  for (const h of ["content-encoding", "content-length", "transfer-encoding"]) {
    out.delete(h);
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export {
  relay as GET,
  relay as POST,
  relay as PUT,
  relay as PATCH,
  relay as DELETE,
  relay as HEAD,
};
