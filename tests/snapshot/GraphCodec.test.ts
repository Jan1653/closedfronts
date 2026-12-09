import {
  decodeGraph,
  encodeGraph,
  SnapshotClass,
  SnapshotError,
} from "../../src/core/snapshot/GraphCodec";

class Point {
  constructor(
    public x: number,
    public y: number,
  ) {}
  sum() {
    return this.x + this.y;
  }
}
class Node {
  next: Node | null = null;
  constructor(public value: number) {}
}

const classes = new Map<string, SnapshotClass>([
  ["Point", Point],
  ["Node", Node],
]);

const roundTrip = (v: unknown, known?: [unknown, string][]) =>
  decodeGraph(encodeGraph(v, { classes, known: new Map(known ?? []) }), {
    classes,
    known: new Map((known ?? []).map(([o, k]) => [k, o])),
  });

describe("GraphCodec", () => {
  test("primitives keep their exact value", () => {
    const v = [
      0,
      -0,
      1,
      -1,
      2 ** 31,
      -(2 ** 31),
      1.5,
      NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER,
      "",
      "äöü 🎮",
      true,
      false,
      null,
      undefined,
      123456789012345678901234567890n,
      -5n,
    ];
    const out = roundTrip(v) as unknown[];
    expect(out.length).toBe(v.length);
    out.forEach((x, i) => expect(Object.is(x, v[i])).toBe(true));
  });

  test("class instances come back on their prototype with their fields", () => {
    const p = roundTrip(new Point(3, 4)) as Point;
    expect(p).toBeInstanceOf(Point);
    expect(p.sum()).toBe(7);
  });

  test("identity and cycles survive", () => {
    const a = new Node(1);
    const b = new Node(2);
    a.next = b;
    b.next = a;
    const shared = { tag: "s" };
    const root = { a, b, list: [shared, shared] };
    const out = roundTrip(root) as typeof root;
    expect(out.a.next).toBe(out.b);
    expect(out.b.next).toBe(out.a);
    expect(out.list[0]).toBe(out.list[1]);
  });

  test("Maps and Sets keep object keys and order", () => {
    const k1 = new Point(1, 1);
    const k2 = new Point(2, 2);
    const m = new Map<unknown, unknown>([
      [k2, "two"],
      [k1, "one"],
      ["s", k1],
    ]);
    const s = new Set<unknown>([k1, 5, "x"]);
    const out = roundTrip({ m, s, k1 }) as {
      m: Map<unknown, unknown>;
      s: Set<unknown>;
      k1: Point;
    };
    expect([...out.m.values()]).toEqual(["two", "one", out.k1]);
    expect(out.m.get(out.k1)).toBe("one");
    expect(out.s.has(out.k1)).toBe(true);
    expect([...out.s]).toEqual([out.k1, 5, "x"]);
  });

  test("typed arrays that share a buffer still share it", () => {
    const buf = new ArrayBuffer(16);
    const a = new Uint8Array(buf);
    const b = new Uint32Array(buf, 4, 2);
    b[0] = 0xdeadbeef;
    const out = roundTrip({ a, b }) as { a: Uint8Array; b: Uint32Array };
    expect(out.b[0]).toBe(0xdeadbeef);
    out.a[4] = 0;
    expect(out.b[0]).toBe(0xdeadbe00);
    expect(out.a.buffer).toBe(out.b.buffer);
  });

  test("sparse arrays keep their holes", () => {
    const arr: number[] = [];
    arr[0] = 1;
    arr[3] = 4;
    const out = roundTrip(arr) as number[];
    expect(out.length).toBe(4);
    expect(1 in out).toBe(false);
    expect(out[3]).toBe(4);
  });

  test("known objects travel by name", () => {
    const cfg = { config: true };
    const other = { config: true };
    const out = decodeGraph(
      encodeGraph({ cfg }, { classes, known: new Map([[cfg, "config"]]) }),
      { classes, known: new Map([["config", other]]) },
    ) as { cfg: unknown };
    expect(out.cfg).toBe(other);
  });

  test("functions, unregistered classes and WeakMaps are refused with a path", () => {
    class Unknown {}
    expect(() => encodeGraph({ a: { b: () => 1 } }, { classes })).toThrow(
      /function at a\.b/,
    );
    expect(() => encodeGraph({ u: new Unknown() }, { classes })).toThrow(
      SnapshotError,
    );
    expect(() => encodeGraph({ w: new WeakMap() }, { classes })).toThrow(
      /WeakMap/,
    );
  });

  test("corrupt input is rejected, not half-built", () => {
    const bytes = encodeGraph({ a: [1, 2, 3] }, { classes });
    expect(() =>
      decodeGraph(bytes.slice(0, bytes.length - 2), { classes }),
    ).toThrow(SnapshotError);
    const bad = bytes.slice();
    bad[0] ^= 0xff;
    expect(() => decodeGraph(bad, { classes })).toThrow(/not a snapshot/);
  });
});
