/* The relay must never fail a user's request over a Google identity token.
 * When the service-account key behind GCP_SA_KEY was disabled, every call
 * answered 503 "invalid_grant" — these pin the behaviour that replaced it. */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from "vitest";
import { NextRequest } from "next/server";

const google = vi.hoisted(() => {
  const mint = vi.fn<(audience: string) => Promise<string>>();
  const constructed = vi.fn<(opts: unknown) => void>();
  class GoogleAuth {
    constructor(opts: unknown) {
      constructed(opts);
    }
    async getIdTokenClient() {
      return { idTokenProvider: { fetchIdToken: mint } };
    }
  }
  return { mint, constructed, GoogleAuth };
});
vi.mock("google-auth-library", () => ({ GoogleAuth: google.GoogleAuth }));

const ORIGIN = "https://backend.test";
const APP_JWT = "Bearer app-session-jwt";
const KEY_SECRET = "test-private-key-material";
const FAKE_KEY = JSON.stringify({
  type: "service_account",
  client_email: "relay@test.iam.gserviceaccount.com",
  private_key: KEY_SECRET,
});

type Init = RequestInit & { duplex?: "half" };
type Fetch = (url: string, init: Init) => Promise<Response>;
let fetchMock: Mock<Fetch>;
let warn: MockInstance<typeof console.warn>;

/** A fresh copy of the route, so its module-level auth and back-off reset. */
async function route() {
  vi.resetModules();
  return import("./route");
}

function call(path: string[], init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const req = new NextRequest(`https://console.test/backend/${path.join("/")}`, {
    method: init.method ?? "GET",
    headers: init.headers,
    body: init.body,
  });
  return { req, ctx: { params: Promise.resolve({ path }) } };
}

function sent(i = 0): { url: string; headers: Headers; init: Init } {
  const [url, init] = fetchMock.mock.calls[i];
  return { url, headers: new Headers(init.headers), init };
}

function logged(): string {
  return warn.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
}

beforeEach(() => {
  google.mint.mockReset();
  google.constructed.mockReset();
  vi.stubEnv("BACKEND_ORIGIN", ORIGIN);
  vi.stubEnv("BACKEND_ID_TOKEN", "");
  vi.stubEnv("GCP_SA_KEY", "");
  fetchMock = vi.fn<Fetch>(async () => Response.json({ status: "ok", env: "production" }));
  vi.stubGlobal("fetch", fetchMock);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  warn.mockRestore();
});

describe("backend relay without a service-account key", () => {
  it("forwards with no Google token by default, even when GCP_SA_KEY is set", async () => {
    vi.stubEnv("GCP_SA_KEY", FAKE_KEY);
    const { GET } = await route();
    const { req, ctx } = call(["api", "health"], { headers: { Authorization: APP_JWT } });

    const res = await GET(req, ctx);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", env: "production" });
    const { url, headers } = sent();
    expect(url).toBe(`${ORIGIN}/api/health`);
    expect(headers.get("x-serverless-authorization")).toBeNull();
    expect(headers.get("authorization")).toBe(APP_JWT);
    expect(google.constructed).not.toHaveBeenCalled();
    expect(google.mint).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("forwards with no token when minting is on but no key is configured", async () => {
    vi.stubEnv("BACKEND_ID_TOKEN", "on");
    const { GET } = await route();
    const { req, ctx } = call(["api", "health"], { headers: { Authorization: APP_JWT } });

    const res = await GET(req, ctx);

    expect(res.status).toBe(200);
    expect(sent().headers.get("x-serverless-authorization")).toBeNull();
    expect(sent().headers.get("authorization")).toBe(APP_JWT);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(logged()).toContain("GCP_SA_KEY is not set");
  });

  it("forwards with no token when minting throws, and never answers invalid_grant", async () => {
    vi.stubEnv("BACKEND_ID_TOKEN", "on");
    vi.stubEnv("GCP_SA_KEY", FAKE_KEY);
    google.mint.mockRejectedValue(new Error("invalid_grant: Invalid JWT Signature."));
    const { GET } = await route();
    const { req, ctx } = call(["api", "health"], { headers: { Authorization: APP_JWT } });

    const res = await GET(req, ctx);

    expect(google.mint).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("invalid_grant");
    expect(sent().headers.get("x-serverless-authorization")).toBeNull();
    expect(sent().headers.get("authorization")).toBe(APP_JWT);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(logged()).toContain("minting failed: invalid_grant");
    expect(logged()).not.toContain(KEY_SECRET);
  });

  it("rests minting after a failure instead of retrying it on every request", async () => {
    vi.stubEnv("BACKEND_ID_TOKEN", "on");
    vi.stubEnv("GCP_SA_KEY", FAKE_KEY);
    google.mint.mockRejectedValue(new Error("invalid_grant: Invalid JWT Signature."));
    const { GET } = await route();

    for (let i = 0; i < 3; i++) {
      const { req, ctx } = call(["api", "health"]);
      expect((await GET(req, ctx)).status).toBe(200);
    }

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(google.mint).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("never logs a key that is not valid JSON", async () => {
    vi.stubEnv("BACKEND_ID_TOKEN", "on");
    vi.stubEnv("GCP_SA_KEY", `{"private_key":"${KEY_SECRET}"`);
    const { GET } = await route();
    const { req, ctx } = call(["api", "health"]);

    expect((await GET(req, ctx)).status).toBe(200);
    expect(sent().headers.get("x-serverless-authorization")).toBeNull();
    expect(logged()).toContain("GCP_SA_KEY is not valid JSON");
    expect(logged()).not.toContain(KEY_SECRET);
  });

  it("drops a caller-supplied X-Serverless-Authorization", async () => {
    const { GET } = await route();
    const { req, ctx } = call(["api", "health"], {
      headers: { Authorization: APP_JWT, "X-Serverless-Authorization": "Bearer forged" },
    });

    await GET(req, ctx);

    expect(sent().headers.get("x-serverless-authorization")).toBeNull();
    expect(sent().headers.get("authorization")).toBe(APP_JWT);
  });
});

describe("backend relay with minting on and a working key", () => {
  it("adds the token as X-Serverless-Authorization and keeps the app's Authorization", async () => {
    vi.stubEnv("BACKEND_ID_TOKEN", "on");
    vi.stubEnv("GCP_SA_KEY", FAKE_KEY);
    google.mint.mockResolvedValue("google-id-token");
    const { POST } = await route();
    const { req, ctx } = call(["api", "runs"], {
      method: "POST",
      headers: { Authorization: APP_JWT, "Content-Type": "application/json" },
      body: JSON.stringify({ q: 1 }),
    });

    const res = await POST(req, ctx);

    expect(res.status).toBe(200);
    expect(google.mint).toHaveBeenCalledWith(ORIGIN);
    const { url, headers, init } = sent();
    expect(url).toBe(`${ORIGIN}/api/runs`);
    expect(headers.get("x-serverless-authorization")).toBe("Bearer google-id-token");
    expect(headers.get("authorization")).toBe(APP_JWT);
    expect(init.method).toBe("POST");
    expect(await new Response(init.body).text()).toBe('{"q":1}');
    expect(warn).not.toHaveBeenCalled();
  });
});
