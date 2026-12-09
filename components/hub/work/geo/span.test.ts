import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ApiError, type GeoCoverage } from "../../../../lib/api";
import {
  GEO_DEFAULT_SPAN,
  GEO_SPANS,
  LEGACY_SPAN,
  askSpan,
  emptyWindowWords,
  lastCheckedWords,
  shortDate,
  spanReading,
  weeksFor,
  windowHeadline,
  windowPhrase,
} from "./span";

const NOW = new Date("2026-12-10T12:00:00Z");

const cov = (over: Partial<GeoCoverage> = {}): GeoCoverage => ({
  span: "all",
  days: 121,
  from: "2026-08-11",
  to: "2026-12-09",
  first_answer_day: "2026-08-11",
  last_answer_day: "2026-11-03",
  days_with_answers: 2,
  ...over,
});

describe("the all-time default", () => {
  it("opens on the whole history", () => {
    expect(GEO_DEFAULT_SPAN).toBe("all");
  });

  it("offers All time, 90 days and 30 days, in that order", () => {
    expect(GEO_SPANS.map((s) => s.label)).toEqual(["All time", "90 days", "30 days"]);
    expect(GEO_SPANS.map((s) => s.id)).toEqual(["all", 90, 30]);
  });

  it("is what the workspace starts on, and the old 30-day constant is gone", () => {
    const src = readFileSync(new URL("../GeoWorkspace.tsx", import.meta.url), "utf8");
    expect(src).toContain("useState<GeoSpan>(GEO_DEFAULT_SPAN)");
    expect(src).not.toContain("GEO_DAYS");
  });

  it("every window section's follow-up read asks for the span on screen, not a fixed number", () => {
    for (const file of ["Answers.tsx", "Overview.tsx", "Trend.tsx", "Competitors.tsx"]) {
      const src = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      expect(src, file).toContain("askSpan(data.span");
    }
  });
});

describe("askSpan — deploy skew", () => {
  it("asks for the span it was given", async () => {
    const ask = vi.fn(async (d: number | "all") => d);
    expect(await askSpan("all", ask)).toBe("all");
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("retries on the widest legacy window when an older backend refuses `all` with a 422", async () => {
    const ask = vi.fn(async (d: number | "all") => {
      if (d === "all") throw new ApiError("value is not a valid integer", 422);
      return d;
    });
    expect(await askSpan("all", ask)).toBe(LEGACY_SPAN);
    expect(ask.mock.calls.map((c) => c[0])).toEqual(["all", 30]);
  });

  it("does the same for 90, which an older rescan refuses", async () => {
    const ask = vi.fn(async (d: number | "all") => {
      if (d === 90) throw new ApiError("less than or equal to 30", 422);
      return d;
    });
    expect(await askSpan(90, ask)).toBe(30);
  });

  it("does not loop when 30 itself is refused", async () => {
    const ask = vi.fn(async () => { throw new ApiError("no", 422); });
    await expect(askSpan(30, ask)).rejects.toThrow("no");
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("passes any other failure straight through", async () => {
    const ask = vi.fn(async () => { throw new ApiError("Unknown brand", 404); });
    await expect(askSpan("all", ask)).rejects.toThrow("Unknown brand");
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

describe("shortDate", () => {
  it("writes a calendar day as written, with no time-zone shift", () => {
    expect(shortDate("2026-11-04", NOW)).toBe("4 Nov");
    expect(shortDate("20261104", NOW)).toBe("4 Nov");
  });

  it("adds the year when it is not this year's", () => {
    expect(shortDate("2025-11-04", NOW)).toBe("4 Nov 2025");
  });

  it("never prints Invalid Date", () => {
    expect(shortDate("", NOW)).toBe("");
    expect(shortDate(null, NOW)).toBe("");
    expect(shortDate("yesterday", NOW)).toBe("");
    expect(shortDate("2026-13-01", NOW)).toBe("");
  });
});

describe("last_checked_at rendering", () => {
  it("reads a timestamp as 'Last checked 3 Nov'", () => {
    expect(lastCheckedWords("2026-11-03T09:19:00+00:00", NOW)).toBe("Last checked 3 Nov");
  });

  it("says 'No check on record' for an explicit null — never checked, or unreadable", () => {
    expect(lastCheckedWords(null, NOW)).toBe("No check on record");
  });

  it("says nothing at all when an older backend did not send the field", () => {
    expect(lastCheckedWords(undefined, NOW)).toBeNull();
  });

  it("is what the brand rows render", () => {
    const src = readFileSync(new URL("./Brands.tsx", import.meta.url), "utf8");
    expect(src).toContain("lastCheckedWords(row.last_checked_at, now)");
  });
});

describe("window words read what the server measured", () => {
  it("names a whole history by its first day", () => {
    expect(windowPhrase({ days: 121, coverage: cov() }, NOW)).toBe("since 11 Aug");
    expect(windowHeadline({ days: 121, coverage: cov() }, NOW)).toBe("history since 11 Aug");
  });

  it("a whole history never checked has no first day", () => {
    const never = cov({ days: 0, from: null, first_answer_day: null, last_answer_day: null, days_with_answers: 0 });
    expect(windowPhrase({ days: 0, coverage: never }, NOW)).toBe("so far");
    expect(windowHeadline({ days: 0, coverage: never }, NOW)).toBe("no checks yet");
  });

  it("names a bounded window by its measured days", () => {
    const c = cov({ span: "days", days: 30, from: "2026-11-10" });
    expect(windowPhrase({ days: 30, coverage: c }, NOW)).toBe("in the last 30 days");
    expect(windowHeadline({ days: 30, coverage: c }, NOW)).toBe("last 30 days");
  });

  it("an older backend without coverage falls back to `days` — what it really measured", () => {
    // Asked for all, served 30 by the legacy fallback: the copy says 30.
    expect(windowPhrase({ days: 30 }, NOW)).toBe("in the last 30 days");
    expect(windowHeadline({ days: 30, coverage: null }, NOW)).toBe("last 30 days");
  });

  it("the loading line names what was asked for", () => {
    expect(spanReading("all")).toBe("the whole history");
    expect(spanReading(90)).toBe("the last 90 days");
  });
});

describe("emptyWindowWords — a brand with old data never looks empty", () => {
  it("a 30-day window after a 3 Nov check says when, and offers all time", () => {
    const w = emptyWindowWords({
      days: 30,
      coverage: cov({ span: "days", days: 30, from: "2026-11-10", days_with_answers: 0 }),
      lastCheckedAt: "2026-11-03T09:19:00+00:00",
    }, NOW);
    expect(w.statement).toBe("Nothing was measured in the last 30 days.");
    expect(w.hint).toBe("Last checked 3 Nov, before this window began. All time shows what it found.");
    expect(w.offerAll).toBe(true);
  });

  it("works off `days` when an older backend sent no coverage", () => {
    const w = emptyWindowWords({ days: 30, lastCheckedAt: "2026-11-03T09:19:00+00:00" }, NOW);
    expect(w.offerAll).toBe(true);
    expect(w.hint).toContain("Last checked 3 Nov");
  });

  it("a check inside the window that measured nothing does not send the reader to all time", () => {
    const w = emptyWindowWords({
      days: 30,
      coverage: cov({ span: "days", days: 30, from: "2026-11-10" }),
      lastCheckedAt: "2026-12-08T12:00:00+00:00",
    }, NOW);
    expect(w.offerAll).toBe(false);
    expect(w.hint).toBe("Last checked 8 Dec, but none of its answers could be measured.");
  });

  it("a whole history with no check at all is the one true 'nothing yet'", () => {
    const w = emptyWindowWords({ days: 0, coverage: cov({ days: 0, from: null }), lastCheckedAt: null }, NOW);
    expect(w).toEqual({ statement: "Nothing has been measured yet.", hint: null, offerAll: false });
  });
});

describe("weeksFor", () => {
  it("asks for every week of the whole history, up to the backend's 52", () => {
    expect(weeksFor("all")).toBe(52);
  });

  it("covers a bounded span with a week to spare", () => {
    expect(weeksFor(30)).toBe(6);
    expect(weeksFor(90)).toBe(14);
  });
});
