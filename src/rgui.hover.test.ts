/**
 * Hover without a drag must not repaint a settled canvas — but it must keep
 * repainting whenever the picture can still change, or the host takes part in
 * every frame. Frames are counted by pumping requestAnimationFrame by hand.
 */
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRgui, type Rgui, type RguiOptions } from "./rgui.js";
import type { GraphNode } from "./core/graph.js";

afterAll(() => GlobalRegistrator.unregister());

/** happy-dom has no canvas backend: every 2-D call is a no-op */
const stubCtx = () =>
  new Proxy({} as CanvasRenderingContext2D, {
    get(_t, p) {
      if (p === "measureText") return () => ({ width: 10 });
      if (p === "createLinearGradient" || p === "createPattern")
        return () => ({ addColorStop() {} });
      if (typeof p === "string" && /^[a-z]/.test(p)) return () => {};
      return undefined;
    },
    set: () => true,
  });

let queue: FrameRequestCallback[] = [];
const realRaf = globalThis.requestAnimationFrame;
let viewer: Rgui | null = null;
let canvas: HTMLCanvasElement;
beforeEach(() => {
  queue = [];
  globalThis.requestAnimationFrame = (cb) => queue.push(cb);
});
afterEach(() => {
  viewer?.destroy();
  viewer = null;
  globalThis.requestAnimationFrame = realRaf;
});

/** run the pending frame, if any; returns whether there was one */
const frame = () => {
  const run = queue;
  queue = [];
  for (const cb of run) cb(performance.now());
  return run.length > 0;
};

const ptr = (type: string, ox: number, oy: number) => {
  const e = new Event(type, { bubbles: true });
  return Object.assign(e, {
    offsetX: ox,
    offsetY: oy,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    pointerId: 1,
    isPrimary: true,
    shiftKey: false,
  });
};
let px = 500;
/** `n` hover moves, each followed by a frame slot; returns the repaints */
const hover = (n: number) => {
  let frames = 0;
  for (let i = 0; i < n; i++) {
    canvas.dispatchEvent(ptr("pointermove", px++, 400));
    if (frame()) frames++;
  }
  return frames;
};

function boot(options: RguiOptions = {}, node: Partial<GraphNode> = {}) {
  canvas = document.createElement("canvas");
  const c = canvas as unknown as Record<string, unknown>;
  c.getContext = () => stubCtx();
  c.setPointerCapture = () => {};
  Object.defineProperty(canvas, "clientWidth", { value: 800 });
  Object.defineProperty(canvas, "clientHeight", { value: 600 });
  document.body.appendChild(canvas);
  viewer = createRgui(canvas, {
    graph: {
      nodes: [
        { id: "a", title: "A", category: "model", x: 0, y: 0, w: 256, h: 192, inputs: [], outputs: [], fields: [], ...node },
      ],
      edges: [],
    },
    view: { x: 0, y: 0, k: 1 },
    ...options,
  });
  while (frame());
  return viewer;
}

describe("hover without a drag", () => {
  test("stops repainting once the picture has settled", () => {
    boot();
    // frame N reads what frame N-1 left behind, so a couple may still land
    expect(hover(10)).toBe(2);
    expect(hover(20)).toBe(0);
  });

  test("a change makes the next hovers settle again", () => {
    const v = boot();
    hover(5);
    v.setView({ x: 40, y: 0, k: 1 });
    frame();
    expect(hover(10)).toBe(2);
  });

  test("field arrows still ease back after a zoom-out", () => {
    const v = boot();
    hover(5);
    v.setView({ x: 0, y: 0, k: 0.8 });
    frame();
    // -1 → 1 in steps of 0.05
    const n = hover(80);
    expect(n).toBeGreaterThanOrEqual(40);
    expect(n).toBeLessThan(45);
  });

  test("a drag repaints on every move", () => {
    boot();
    hover(5);
    canvas.dispatchEvent(ptr("pointerdown", 60, 60));
    frame();
    expect(hover(10)).toBe(10);
  });

  test("host code that runs per frame keeps its hover frames", () => {
    const body = () => {};
    const hosts: [RguiOptions, Partial<GraphNode>][] = [
      [{ onFrame() {} }, {}],
      [{ layers: [() => {}] }, {}],
      [{ summarize: () => null }, {}],
      [{}, { body }],
      [{}, { draw: body }],
      [{}, { busy: true }],
      [{}, { busy: () => false }],
      [{}, { remote: () => false }],
      [{}, { shared: () => false }],
      [{}, { overlay: { el: document.createElement("div"), scale: "fit" } }],
    ];
    for (const [options, node] of hosts) {
      boot(options, node);
      expect(hover(10)).toBe(10);
      viewer!.destroy();
    }
  });

  test("hoverRepaint overrides the detection both ways", () => {
    boot({ hoverRepaint: true });
    expect(hover(10)).toBe(10);
    viewer!.destroy();
    boot({ hoverRepaint: false, onFrame() {} });
    expect(hover(10)).toBe(2);
  });

  test("the debug readout ends on the last pointer position", async () => {
    const debug = document.createElement("div");
    boot({ debug });
    hover(30);
    const last = px - 1;
    await new Promise((r) => setTimeout(r, 130));
    expect(debug.innerHTML).toContain(`${last}, 400 wu`);
  });
});
