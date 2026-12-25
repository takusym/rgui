/**
 * What a frame may cost, and that paying less changes nothing. Cost is counted
 * as property reads, not milliseconds: an all-pairs loop over N nodes shows up
 * as ~N² reads however fast or busy the machine is.
 */
import { describe, expect, test } from "bun:test";
import { drawGraph } from "../render/graphLayer";
import { containmentOf, type Graph, type GraphNode } from "./graph";
import { buildRenderGraph } from "./lod";
import {
  computePortLayout,
  flushSegments,
  forEachNearPair,
  packOverlaps,
  resolveOverlap,
  type Rect,
} from "./pack";
import { groupFanout } from "./signal";

/** repeatable pseudo-random numbers in [0, 1) */
function prng(seed: number) {
  let s = seed;
  return () =>
    (s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
}

const mkNode = (id: string, x: number, y: number): GraphNode => ({
  id,
  title: id,
  category: "model",
  x,
  y,
  w: 256,
  h: 192,
  inputs: [{ id: "i", label: "i", kind: "image" }],
  outputs: [{ id: "o", label: "o", kind: "image" }],
  fields: [],
});

/** a √n × √n arrangement with clear gaps, every node wired to the next */
function gridGraph(n: number): Graph {
  const cols = Math.ceil(Math.sqrt(n));
  const nodes = Array.from({ length: n }, (_, i) =>
    mkNode(`n${i}`, (i % cols) * 448, Math.floor(i / cols) * 384),
  );
  const edges = nodes.slice(1).map((b, i) => ({
    from: { node: nodes[i]!.id, port: "o" },
    to: { node: b.id, port: "i" },
  }));
  return { nodes, edges };
}

/** nodes on a coarse lattice: plenty of flush contacts and overlaps */
function randomNodes(rand: () => number, n: number): GraphNode[] {
  return Array.from({ length: n }, (_, i) => ({
    ...mkNode(
      `n${i}`,
      Math.floor(rand() * 16) * 64 + (rand() - 0.5) * 0.03,
      Math.floor(rand() * 16) * 64 + (rand() - 0.5) * 0.03,
    ),
    w: 64 * (1 + Math.floor(rand() * 4)),
    parent: i > 3 && rand() < 0.3 ? `n${Math.floor(rand() * 3)}` : undefined,
  }));
}

/** count every read of `key` on the given objects while `run` runs */
function readsOf<T extends object>(
  objects: T[],
  key: keyof T,
  run: () => void,
): number {
  let reads = 0;
  for (const o of objects) {
    const value = o[key];
    Object.defineProperty(o, key, {
      enumerable: true,
      get: () => (reads++, value),
    });
  }
  run();
  return reads;
}

const stubCtx = () =>
  new Proxy({} as CanvasRenderingContext2D, {
    get(_t, p) {
      if (p === "measureText") return () => ({ width: 10 });
      return () => ({ addColorStop() {} });
    },
    set: () => true,
  });

describe("frame cost grows with the graph, not with its square", () => {
  const N = 400; // all pairs: ~80 000

  test("flushSegments", () => {
    const { nodes } = gridGraph(N);
    expect(readsOf(nodes, "x", () => flushSegments(nodes))).toBeLessThan(10 * N);
  });

  test("computePortLayout", () => {
    const g = gridGraph(N);
    const reads = readsOf(g.edges, "from", () =>
      computePortLayout(g, g.nodes, []),
    );
    expect(reads).toBeLessThan(10 * N);
  });

  test("buildRenderGraph: flow order", () => {
    const g = gridGraph(N);
    expect(
      readsOf(g.edges, "from", () => buildRenderGraph(g, 1)),
    ).toBeLessThan(20 * N);
  });

  test("buildRenderGraph: merging small nodes by distance", () => {
    const g = gridGraph(N);
    expect(
      readsOf(g.nodes, "x", () => buildRenderGraph(g, 0.2)),
    ).toBeLessThan(80 * N);
  });

  test("drawGraph: fan-out policy", () => {
    const g = gridGraph(N);
    // every node feeds the next two
    g.edges = g.nodes.slice(2).flatMap((_, i) =>
      [1, 2].map((d) => ({
        from: { node: `n${i}`, port: "o" },
        to: { node: `n${i + d}`, port: "i" },
      })),
    );
    expect(
      readsOf(g.nodes, "id", () =>
        drawGraph(stubCtx(), { x: 0, y: 0, k: 1 }, g),
      ),
    ).toBeLessThan(120 * N);
  });

  test("packOverlaps only asks about containment where rects overlap", () => {
    const { nodes } = gridGraph(N);
    nodes[1]!.x = nodes[0]!.x + 128;
    let asked = 0;
    packOverlaps(nodes, () => (asked++, false));
    expect(asked).toBeLessThan(10);
    expect(nodes[0]!.x + nodes[0]!.w).toBe(nodes[1]!.x);
  });
});

describe("same answers as the all-pairs definitions", () => {
  test("forEachNearPair never misses a pair, and never repeats one", () => {
    const rand = prng(1);
    for (let round = 0; round < 200; round++) {
      const tall = round % 2 === 0;
      const rects: Rect[] = Array.from({ length: 30 }, () => ({
        x: Math.floor(rand() * (tall ? 3 : 40)) * 10,
        y: Math.floor(rand() * (tall ? 40 : 3)) * 10,
        w: Math.floor(rand() * 4) * 10,
        h: Math.floor(rand() * 4) * 10,
      }));
      // coordinates a sweep cannot order must fall back, not go missing
      if (round % 10 === 8) rects[7]!.x = NaN;
      if (round % 10 === 9) rects[7]!.w = -20;
      const pad = Math.floor(rand() * 3) * 10;
      const seen: string[] = [];
      forEachNearPair(rects, pad, (i, j) => {
        expect(i).toBeLessThan(j);
        seen.push(`${i}|${j}`);
      });
      expect(new Set(seen).size).toBe(seen.length);
      for (let i = 0; i < rects.length; i++)
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i]!;
          const b = rects[j]!;
          const gapX = Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w);
          const gapY = Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h);
          if (gapX <= pad && gapY <= pad) expect(seen).toContain(`${i}|${j}`);
        }
    }
  });

  test("forEachNearPair stops when the visitor says so", () => {
    const rects = Array.from({ length: 5 }, () => ({ x: 0, y: 0, w: 1, h: 1 }));
    let visits = 0;
    forEachNearPair(rects, 0, () => ++visits === 2);
    expect(visits).toBe(2);
  });

  test("flushSegments keeps node order", () => {
    const rand = prng(2);
    let found = 0;
    for (let round = 0; round < 60; round++) {
      const nodes = randomNodes(rand, 40);
      const expected: string[] = [];
      for (let i = 0; i < nodes.length; i++)
        for (let j = i + 1; j < nodes.length; j++)
          for (const s of flushSegments([nodes[i]!, nodes[j]!]))
            expected.push(JSON.stringify(s));
      expect(flushSegments(nodes).map((s) => JSON.stringify(s))).toEqual(
        expected,
      );
      found += expected.length;
    }
    expect(found).toBeGreaterThan(500);
  });

  test("buildRenderGraph merges the same blocks with and without the sweep", () => {
    const rand = prng(3);
    let merged = 0;
    for (let round = 0; round < 60; round++) {
      const nodes = randomNodes(rand, 40).map((n) => ({
        ...n,
        x: n.x * 6,
        y: n.y * 6,
      }));
      const edges = nodes.map((n) => ({
        from: { node: n.id, port: "o" },
        to: { node: `n${Math.floor(rand() * nodes.length)}`, port: "i" },
      }));
      for (const k of [0.3, 0.1, 0.03]) {
        const swept = buildRenderGraph({ nodes, edges }, k);
        // an explicit identity transform takes the all-pairs path
        const all = buildRenderGraph({ nodes, edges }, k, undefined, [1, 0, 0, 1]);
        expect(swept).toEqual(all);
        merged += swept.pseudo.filter((p) => p.members.length > 1).length;
      }
    }
    expect(merged).toBeGreaterThan(100);
  });

  test("packOverlaps equals resolveOverlap node by node", () => {
    const rand = prng(4);
    for (let round = 0; round < 60; round++) {
      const nodes = randomNodes(rand, 30);
      const { related } = containmentOf(nodes);
      const expected = nodes.map((n) => ({ ...n }));
      for (let pass = 0; pass < 3; pass++)
        for (const c of expected) {
          const others = expected.filter((o) => !related(c.id, o.id));
          Object.assign(c, resolveOverlap(c, c.x, c.y, others));
        }
      const packed = nodes.map((n) => ({ ...n }));
      packOverlaps(packed, related);
      expect(packed).toEqual(expected);
    }
  });

  test("port layout tells ports apart when ids contain the key separator", () => {
    // "n/in/x" + "y" and "n" + "x/in/y" would share one joined key
    const a = mkNode("n/in/x", 0, 0);
    a.inputs = [{ id: "y", label: "y", kind: "image" }];
    const src = mkNode("src", 600, 0);
    const g: Graph = {
      nodes: [a, src],
      edges: [
        { from: { node: "src", port: "o" }, to: { node: "n", port: "x/in/y" } },
      ],
    };
    // not a's wire: the port stays on its home side instead of following it
    const layout = computePortLayout(g, g.nodes, []);
    expect(layout.get("n/in/x/in/y")!.edge).toBe("left");
  });

  test("groupFanout reads the same policy through an index", () => {
    const n = mkNode("a", 0, 0);
    n.outputs = [{ id: "o", label: "o", kind: "image", fanout: "split" }];
    const g: Graph = { nodes: [n], edges: [], fanout: { "b.o": "route" } };
    const index = new Map(g.nodes.map((m) => [m.id, m]));
    for (const id of ["a", "b", "missing"])
      expect(groupFanout(g, id, "o", index)).toBe(groupFanout(g, id, "o"));
    expect(groupFanout(g, "a", "o", index)).toBe("split");
  });
});
