/**
 * What an idle timeline costs: the now marker asks for a frame only when it
 * will look different, lazy requests drain without help from it, and a frame
 * does no work for events nobody can see.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DARK_THEME } from "../core/theme.js";
import { DEFAULT_RULE } from "../core/rule.js";
import { createTimelineSource, type TimelineDataset, type TimelineEvent } from "./timeline.js";
import type { LaneView } from "./view.js";

const YEAR_MS = 31556952e3;
const HOUR = 3600e3;
const DAY = 24 * HOUR;

/** records every call and assignment, so two draws compare as strings */
function recorder() {
  const log: string[] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get(_t, p) {
      if (p === "measureText") return (s: string) => ({ width: s.length * 6 });
      return (...a: unknown[]) => {
        log.push(`${String(p)}(${a.join()})`);
        return { addColorStop() {} };
      };
    },
    set(_t, p, v) {
      log.push(`${String(p)}=${String(v)}`);
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, log };
}

const dataset = (extra: Partial<TimelineDataset> = {}): TimelineDataset => ({
  title: "t",
  tracks: [{ cat: "a", label: "a", color: "#60a5fa" }],
  statics: [],
  oldestYBP: 5,
  futureYears: 1,
  ...extra,
});

function boot(ds: TimelineDataset, spanMs: number) {
  const src = createTimelineSource({ logAxis: false, dataset: ds });
  const height = 800;
  const zoomY = height / (spanMs / YEAR_MS);
  const view: LaneView = {
    width: 1200,
    height,
    zoomY,
    scrollY: src.worldForTMs(Date.now()) - height / 2 / zoomY,
  };
  const draw = () => {
    const { ctx, log } = recorder();
    src.draw(ctx, view, {
      theme: DARK_THEME,
      rule: DEFAULT_RULE,
      size: view,
      lodStep: 1,
      pointer: null,
      safeTop: 0,
    });
    return log;
  };
  return { src, view, draw };
}

describe("now marker refresh", () => {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };
  let clock = 0;
  let timers: { id: number; at: number; fn: () => void }[] = [];
  beforeEach(() => {
    clock = Math.floor(real.now() / 60e3) * 60e3 + 10_250; // 10.25 s into a minute
    timers = [];
    let id = 0;
    Date.now = () => clock;
    globalThis.setTimeout = ((fn: () => void, ms = 0) => {
      timers.push({ id: ++id, at: clock + ms, fn });
      return id;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((x: number) => {
      timers = timers.filter((t) => t.id !== x);
    }) as typeof clearTimeout;
  });
  afterEach(() => {
    Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout });
    Date.now = real.now;
  });

  /** let `ms` pass; every requested update draws. Returns the redraws */
  const idle = (h: ReturnType<typeof boot>, ms: number) => {
    let redraws = 0;
    h.src.setOnUpdate(() => {
      redraws++;
      h.draw();
    });
    h.draw();
    const end = clock + ms;
    for (;;) {
      const next = timers.sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > end) break;
      clock = next.at;
      timers.shift();
      next.fn();
    }
    clock = end;
    return redraws;
  };

  test("a month on screen redraws about twice a minute, not 30 times a second", () => {
    const n = idle(boot(dataset(), 30 * DAY), 60_000);
    expect(n).toBeGreaterThanOrEqual(1);
    expect(n).toBeLessThanOrEqual(4);
  });

  test("the marker never lags by more than half a pixel", () => {
    const h = boot(dataset(), 8 * 60_000); // 800 px = 8 min → 1.67 px/s
    const n = idle(h, 6_000);
    expect(n).toBeGreaterThanOrEqual(19); // 10 px in half-pixel steps
    expect(n).toBeLessThan(30);
  });

  test("the label ticks over on time", () => {
    const h = boot(dataset(), 2 * DAY); // HH:MM label, line crawls
    h.draw();
    // 49.75 s left in this minute: the 30 s cap comes first, then the tick
    expect(timers).toHaveLength(1);
    expect(timers[0]!.at - clock).toBe(30_000);
    clock += 30_000;
    h.draw();
    expect(timers).toHaveLength(1);
    expect(timers[0]!.at - clock).toBe(19_751);
  });

  test("a zoom re-arms at the new cadence; off screen nothing is armed", () => {
    const h = boot(dataset(), 30 * DAY);
    h.draw();
    expect(timers[0]!.at - clock).toBeGreaterThan(1000);
    h.view.zoomY = 800 / (60_000 / YEAR_MS); // one minute tall
    h.view.scrollY = h.src.worldForTMs(clock) - 400 / h.view.zoomY;
    h.draw();
    expect(timers).toHaveLength(1);
    expect(timers[0]!.at - clock).toBeLessThan(50);
    h.view.scrollY += 1;
    h.draw();
    expect(timers).toHaveLength(0);
  });

  test("a now hook that follows host state is watched, and redraws on a change only", () => {
    const start = clock;
    let tMs = start;
    const now = () => ({ y: (start - tMs) / YEAR_MS, tMs });
    const h = boot(dataset({ now }), 30 * DAY);
    expect(idle(h, 3_000)).toBe(0);
    let seen = 0;
    h.src.setOnUpdate(() => seen++);
    tMs += DAY; // the host jumped: 27 px
    const t = timers.shift()!;
    expect(t.at - clock).toBeLessThanOrEqual(33);
    clock = t.at;
    t.fn();
    expect(seen).toBe(1);
  });

  test("nowRefreshMs restores a steady frame rate", () => {
    const n = idle(boot(dataset({ nowRefreshMs: 33 }), 30 * DAY), 3_300);
    expect(n).toBeGreaterThanOrEqual(99);
  });

  test("nowRefreshMs: Infinity never asks for a longer wait than setTimeout can hold", () => {
    const h = boot(dataset({ nowRefreshMs: Infinity }), 1000 * YEAR_MS);
    h.src.setFold("millennium");
    h.view.zoomY = 0.05;
    h.view.scrollY = h.src.worldForTMs(clock) - 5;
    h.draw();
    expect(timers.length).toBeGreaterThan(0);
    for (const t of timers) expect(t.at - clock).toBeLessThan(2 ** 31);
  });

  test("the global fold's tick follows the same rule", () => {
    const h = boot(dataset(), 30 * DAY);
    h.src.setFold("day");
    h.view.zoomY = 80;
    h.view.scrollY = h.src.worldForTMs(clock) - 5;
    const n = idle(h, 60_000); // ~1100 px per day → half a pixel per 39 s
    expect(n).toBeGreaterThanOrEqual(1);
    expect(n).toBeLessThanOrEqual(4);
  });
});

describe("lazyFetch", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  for (const [name, respond] of [
    ["empty", async () => new Response("null", { status: 404 })],
    ["failing", async () => Promise.reject(new Error("offline"))],
  ] as const)
    test(`a queue past the cap drains with ${name} responses and now off screen`, async () => {
      const urls: string[] = [];
      globalThis.fetch = ((url: string) => {
        urls.push(url);
        return respond();
      }) as unknown as typeof fetch;
      const h = boot(
        dataset({
          fetch(_view, api) {
            for (let i = 0; i < 10; i++) api.lazyFetch(`k${i}`, `https://example.test/${i}`, () => []);
          },
        }),
        30 * DAY,
      );
      h.view.scrollY += 1; // a year away from now
      let updates = 0;
      h.src.setOnUpdate(() => {
        updates++;
        h.draw();
      });
      h.draw();
      expect(urls).toHaveLength(4);
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
      expect(new Set(urls).size).toBe(10);
      expect(urls).toHaveLength(10);
      expect(updates).toBeLessThanOrEqual(10); // and then it goes quiet
    });
});

describe("folding track aggregation", () => {
  const ev = (tMs: number, more: Partial<TimelineEvent> = {}): TimelineEvent => ({
    y: (Date.now() - tMs) / YEAR_MS,
    tMs,
    label: `e${tMs}`,
    imp: 0.5,
    influence: 10,
    cat: "a",
    ...more,
  });

  test("events outside the visible rows cost nothing and change nothing", () => {
    const now = Date.now();
    const near = Array.from({ length: 200 }, (_, i) => ev(now - (i % 60) * 5 * HOUR));
    let reads = 0;
    const far = Array.from({ length: 200 }, (_, i) =>
      Object.defineProperty(ev(now - (400 + i) * DAY), "mass", {
        get: () => (reads++, 50),
        enumerable: true,
      }),
    );
    // keep the clock out of it; 60rem makes hour cells wide enough for a count
    const opts = { now: () => ({ y: -1, tMs: now }), foldMaxContentRem: 60 };
    const a = boot(dataset({ ...opts, statics: near }), 30 * DAY);
    const b = boot(dataset({ ...opts, statics: [...near, ...far] }), 30 * DAY);
    b.view.scrollY = a.view.scrollY; // booted a moment later
    const want = a.draw();
    const drawn = b.draw().slice(0, want.length); // then the "N off screen" chip
    expect(reads).toBe(0);
    expect(drawn).toEqual(want);
    // …and the cells really were on the canvas
    expect(drawn.some((l) => /^fillText\([4-9],/.test(l))).toBe(true);
  });

  test("a precision window reaching the view is kept though its instant is not", () => {
    const mid = Date.UTC(2024, 6, 1);
    const opts = { now: () => ({ y: -1, tMs: mid }) };
    const year = ev(Date.UTC(2024, 0, 1), { precision: { kind: "calendar", unit: "year" } });
    const frame = (statics: TimelineEvent[]) => {
      const h = boot(dataset({ ...opts, statics }), 14 * DAY);
      h.view.scrollY = h.src.worldForTMs(mid);
      return h.draw();
    };
    expect(frame([year]).length).toBeGreaterThan(frame([]).length);
  });

  test("the root font size is read once per draw, not per event", () => {
    const g = globalThis as Record<string, unknown>;
    const had = { document: g.document, getComputedStyle: g.getComputedStyle };
    let reads = 0;
    let fontSize = "16px";
    g.document = { documentElement: {} };
    g.getComputedStyle = () => (reads++, { fontSize });
    try {
      const now = Date.now();
      const h = boot(dataset({ statics: Array.from({ length: 300 }, (_, i) => ev(now - i * HOUR)) }), 30 * DAY);
      const small = h.draw();
      expect(reads).toBe(1);
      h.src.eventAt(600, 790, h.view); // empty space: every event is tried
      expect(reads).toBe(2); // hit-tests between draws read it afresh
      fontSize = "24px";
      expect(h.draw()).not.toEqual(small);
      expect(reads).toBe(3);
    } finally {
      for (const [k, v] of Object.entries(had)) v === undefined ? delete g[k] : (g[k] = v);
    }
  });
});
