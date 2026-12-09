import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ApiError, type SeoHistory, type SeoRankDay } from "../../../../lib/api";
import {
  HISTORY_NOT_DEPLOYED,
  SEO_HISTORY_BEGINS,
  dayMs,
  dayWords,
  historyReadError,
  historyWindows,
  keywordRows,
  placeWords,
  rankHeadline,
  rankSeries,
  stitchHistory,
  utcToday,
} from "./rankHistory";

const NOW = new Date("2026-12-10T12:00:00Z");

const day = (d: string, over: Partial<SeoRankDay> = {}): SeoRankDay => ({
  day: d, tracked: 15, top3: 2, top10: 6, unranked: 9, positions: {}, checked_at: null, ...over,
});

const page = (rank_days: SeoRankDay[], over: Partial<SeoHistory> = {}): SeoHistory => ({
  brand_id: "legal-soft", from: "2026-11-01", to: "2026-12-10", history_store: "firestore",
  rank_days, runs: [], runs_truncated: false, ...over,
});

describe("historyWindows — all of it, not the last 12 days", () => {
  it("covers the whole history from its first possible day in one request today", () => {
    expect(historyWindows("2026-12-10")).toEqual([{ from: SEO_HISTORY_BEGINS, to: "2026-12-10" }]);
  });

  it("splits into windows of at most 366 days once the history passes a year, newest first", () => {
    const w = historyWindows("2028-01-10", "2026-11-01");
    expect(w).toEqual([
      { from: "2027-01-10", to: "2028-01-10" },
      { from: "2026-11-01", to: "2027-01-09" },
    ]);
    for (const x of w) {
      const days = (dayMs(x.to!) - dayMs(x.from!)) / 86_400_000 + 1;
      expect(days).toBeLessThanOrEqual(366);
    }
  });

  it("leaves no day uncovered and none covered twice", () => {
    const w = historyWindows("2029-06-30", "2026-11-01", 100);
    const sorted = [...w].reverse();
    expect(sorted[0].from).toBe("2026-11-01");
    expect(sorted[sorted.length - 1].to).toBe("2029-06-30");
    for (let i = 1; i < sorted.length; i++) {
      expect(dayMs(sorted[i].from!) - dayMs(sorted[i - 1].to!)).toBe(86_400_000);
    }
  });

  it("falls back to the server's own default for a nonsense range rather than asking for nothing", () => {
    expect(historyWindows("not-a-day")).toEqual([{}]);
    expect(historyWindows("2026-10-01")).toEqual([{}]);
  });

  it("dates today the way the server does — UTC", () => {
    expect(utcToday(new Date("2026-12-10T23:30:00Z"))).toBe("2026-12-10");
  });
});

describe("stitchHistory", () => {
  it("joins windows oldest first, each day once", () => {
    const a = page([day("2027-01-10"), day("2027-01-11")], { from: "2027-01-10" });
    const b = page([day("2026-11-18"), day("2027-01-10", { top10: 99 })], { from: "2026-11-01" });
    const s = stitchHistory([a, b]);
    expect(s.rankDays.map((d) => d.day)).toEqual(["2026-11-18", "2027-01-10", "2027-01-11"]);
    expect(s.rankDays[1].top10).toBe(6);
    expect(s.from).toBe("2026-11-01");
  });

  it("says when the permanent history was not what was read", () => {
    expect(stitchHistory([page([], { history_store: "offline" })]).store).toBe("offline");
    expect(stitchHistory([page([])]).store).toBe("firestore");
  });
});

describe("rankSeries — a missing day is a gap, never a zero", () => {
  it("breaks the line where a day went unchecked", () => {
    const s = rankSeries([day("2026-11-18"), day("2026-11-19"), day("2026-11-22"), day("2026-11-23")]);
    expect(s.points.map((p) => p.x)).toEqual([0, 1, 4, 5]);
    expect(s.segments).toEqual([[0, 1], [2, 3]]);
    expect(s.spanDays).toBe(6);
  });

  it("plots shares, so a growing keyword set does not read as better ranks", () => {
    const s = rankSeries([day("2026-11-18", { tracked: 10, top10: 5, top3: 1 }), day("2026-11-19", { tracked: 20, top10: 6, top3: 2 })]);
    expect(s.points.map((p) => p.top10Share)).toEqual([50, 30]);
    expect(s.points.map((p) => p.top3Share)).toEqual([10, 10]);
  });

  it("a day that tracked nothing has no share and no point — not 0%", () => {
    const s = rankSeries([day("2026-11-18", { tracked: 0, top10: 0, top3: 0 }), day("2026-11-19")]);
    expect(s.points.map((p) => p.day)).toEqual(["2026-11-19"]);
    expect(s.untrackedDays).toBe(1);
  });

  it("a brand that only ever tracked nothing has an empty series", () => {
    const s = rankSeries([day("2026-11-18", { tracked: 0 }), day("2026-11-19", { tracked: 0 })]);
    expect(s.points).toEqual([]);
    expect(s.untrackedDays).toBe(2);
  });
});

describe("keywordRows", () => {
  const days = [
    day("2026-11-18", { positions: { "legal virtual assistant": 6, "law firm answering service": null, "old seed": 9 } }),
    day("2026-11-19", { positions: { "legal virtual assistant": 4, "law firm answering service": null } }),
    day("2026-12-09", { positions: { "legal virtual assistant": 3, "law firm answering service": 9, "new cluster": null } }),
  ];
  const rows = keywordRows(days);
  const of = (k: string) => rows.find((r) => r.keyword === k)!;

  it("reads first, latest and best place per keyword", () => {
    expect(of("legal virtual assistant")).toMatchObject({ first: 6, latest: 3, best: 3, gained: 3, daysTracked: 3, current: true });
  });

  it("a keyword absent from the newest day is no longer tracked — not unranked", () => {
    expect(of("old seed")).toMatchObject({ current: false, latest: 9, latestDay: "2026-11-18" });
  });

  it("outside the top 10 is null and claims no change", () => {
    expect(of("law firm answering service")).toMatchObject({ first: null, latest: 9, gained: null });
    expect(of("new cluster")).toMatchObject({ latest: null, best: null, gained: null });
  });

  it("lists what is tracked now first, best place first", () => {
    expect(rows.map((r) => r.keyword)).toEqual([
      "legal virtual assistant", "law firm answering service", "new cluster", "old seed",
    ]);
  });
});

describe("words", () => {
  it("writes a place the way the SEO console does", () => {
    expect(placeWords(4)).toBe("#4");
    expect(placeWords(null)).toBe("not in top 10");
  });

  it("dates a day in UTC, with the year when it is not this year's", () => {
    expect(dayWords("2026-11-18", NOW)).toBe("18 Nov");
    expect(dayWords("2025-11-18", NOW)).toBe("18 Nov 2025");
    expect(dayWords("2026-02-30", NOW)).toBe("");
  });

  it("the headline says where the brand stands and where it started", () => {
    const s = rankSeries([day("2026-11-18", { tracked: 15, top10: 6, top3: 2 }), day("2026-12-09", { tracked: 15, top10: 7, top3: 3 })]);
    expect(rankHeadline(s, NOW)).toBe("7 of 15 tracked keywords are on page 1 (3 in the top 3) — up from 6 of 15 on 18 Nov.");
  });

  it("one check is said as one check", () => {
    const s = rankSeries([day("2026-12-09", { tracked: 1, top10: 0, top3: 0 })]);
    expect(rankHeadline(s, NOW)).toBe("0 of 1 tracked keyword is on page 1, from the one rank check on record (9 Dec).");
  });
});

describe("historyReadError — honest failures", () => {
  it("a backend from before the route says so in words", () => {
    const e = historyReadError(new ApiError("Not Found", 404, { detail: "Not Found" }));
    expect((e as Error).message).toBe(HISTORY_NOT_DEPLOYED);
  });

  it("an unknown brand keeps the server's own words", () => {
    const e = historyReadError(new ApiError("Unknown brand", 404, { detail: "Unknown brand" }));
    expect((e as Error).message).toBe("Unknown brand");
  });

  it("a failed read is a failure, passed through — never an empty history", () => {
    const boom = new ApiError("Internal Server Error", 500, null);
    expect(historyReadError(boom)).toBe(boom);
  });
});

describe("SeoDashboard wiring", () => {
  const src = readFileSync(new URL("./SeoDashboard.tsx", import.meta.url), "utf8");

  it("reads every window of the history, not the rolling 12 snapshots", () => {
    expect(src).toContain("historyWindows(utcToday()).map((w) => seoHistory(brandId, w,");
  });

  it("shows the rank history even for a brand with no crawl", () => {
    const start = src.indexOf("if (!run) {");
    expect(start).toBeGreaterThan(-1);
    const noRun = src.slice(start, src.indexOf("const s = run.summary;", start));
    expect(noRun).toContain("<RankHistoryCard brandId={brandId} />");
  });
});
