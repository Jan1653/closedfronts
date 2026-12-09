/**
 * Turns an arbitrary object graph into bytes and back, keeping object
 * identity, cycles, class instances, Maps, Sets and typed arrays (including
 * views that share one buffer).
 *
 * This is what makes a game snapshot possible: the simulation's whole state —
 * map, players, units, every running execution with its AI and random number
 * generators — is one graph rooted at the Game. Encoding it field by field
 * and rebuilding instances on their own prototypes yields an exact copy that
 * goes on simulating exactly like the original.
 *
 * Classes are named through a registry, never through `constructor.name`:
 * a production build minifies class names and two classes may end up with
 * the same one. Objects whose identity must survive the trip (module-level
 * constants, the Config, shared functions) are passed as "known" objects and
 * travel as a name only.
 */

// Tags. One byte each.
const T_UNDEFINED = 0;
const T_NULL = 1;
const T_TRUE = 2;
const T_FALSE = 3;
const T_INT = 4; // zigzag varint, for safe integers within 32 bits
const T_FLOAT = 5; // float64
const T_STRING_NEW = 6; // utf8, enters the string table
const T_STRING_REF = 7; // index into the string table
const T_BIGINT = 8; // decimal string
const T_REF = 9; // back-reference to an already decoded object
const T_ARRAY = 10;
const T_HOLE = 11; // missing element in a sparse array
const T_OBJECT = 12; // plain object (or null prototype)
const T_INSTANCE = 13; // class instance, prototype from the registry
const T_MAP = 14;
const T_SET = 15;
const T_TYPED = 16; // view on a buffer
const T_BUFFER = 17; // ArrayBuffer
const T_SHARED_BUFFER = 18; // SharedArrayBuffer
const T_KNOWN = 19; // an object passed in `known`
const T_NULL_PROTO = 20; // plain object created with Object.create(null)
const T_DATAVIEW = 21;
const T_CUSTOM = 22; // class with its own compact form (see `custom`)

const MAGIC = 0x4e534643; // "CFSN"
const VERSION = 1;

type TypedArray =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array
  | BigInt64Array
  | BigUint64Array;

const TYPED_KINDS: (new (
  buffer: ArrayBufferLike,
  byteOffset: number,
  length: number,
) => TypedArray)[] = [
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
];

const TYPED_KIND_NAMES = [
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
];

// The constructors a graph may contain, by a stable name. `Function` rather
// than a constructor type: some simulation classes have private constructors.
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export type SnapshotClass = Function;
export type ClassRegistry = ReadonlyMap<string, SnapshotClass>;

/**
 * A compact form for one class: `encode` turns an instance into plain data
 * (no references back into the graph), `decode` builds an equivalent
 * instance from it. For classes whose fields are mostly a derived index.
 */
export interface CustomCodec {
  encode(obj: object): unknown;
  decode(data: unknown): object;
}

export interface EncodeOptions {
  classes: ClassRegistry;
  // Keyed by the class's registry name.
  custom?: ReadonlyMap<string, CustomCodec>;
  // Objects (or functions) that travel by name instead of by value.
  known?: ReadonlyMap<unknown, string>;
  // Diagnostics only: record the path of every value that cannot be encoded
  // here (and write undefined) instead of failing on the first.
  problems?: string[];
}

export interface DecodeOptions {
  classes: ClassRegistry;
  custom?: ReadonlyMap<string, CustomCodec>;
  known?: ReadonlyMap<string, unknown>;
}

export class SnapshotError extends Error {}

export class Problem extends Error {}

// ── Byte writer ────────────────────────────────────────────────────────────

export class Writer {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;
  private readonly encoder = new TextEncoder();

  constructor(initial = 1 << 20) {
    this.buf = new Uint8Array(initial);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.pos + extra) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  byte(b: number): void {
    this.ensure(1);
    this.buf[this.pos++] = b;
  }

  uvarint(n: number): void {
    // Non-negative integers below 2^53.
    this.ensure(10);
    while (n >= 0x80) {
      this.buf[this.pos++] = (n % 0x80) | 0x80;
      n = Math.floor(n / 0x80);
    }
    this.buf[this.pos++] = n;
  }

  u32(n: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, n, true);
    this.pos += 4;
  }

  f64(n: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, n, true);
    this.pos += 8;
  }

  bytes(src: Uint8Array): void {
    this.uvarint(src.length);
    this.ensure(src.length);
    this.buf.set(src, this.pos);
    this.pos += src.length;
  }

  utf8(s: string): void {
    this.bytes(this.encoder.encode(s));
  }

  mark(): number {
    return this.pos;
  }

  reset(pos: number): void {
    this.pos = pos;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

export class Reader {
  private pos = 0;
  private readonly view: DataView;
  private readonly decoder = new TextDecoder();

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  private need(n: number): void {
    if (this.pos + n > this.buf.length) {
      throw new SnapshotError("snapshot is truncated");
    }
  }

  byte(): number {
    this.need(1);
    return this.buf[this.pos++];
  }

  uvarint(): number {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 8; i++) {
      const b = this.byte();
      result += (b & 0x7f) * scale;
      if ((b & 0x80) === 0) return result;
      scale *= 0x80;
    }
    throw new SnapshotError("varint too long");
  }

  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  f64(): number {
    this.need(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  bytes(): Uint8Array {
    const len = this.uvarint();
    this.need(len);
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  utf8(): string {
    return this.decoder.decode(this.bytes());
  }

  done(): boolean {
    return this.pos === this.buf.length;
  }
}

// ── Encoding ───────────────────────────────────────────────────────────────

function zigzag(n: number): number {
  return n >= 0 ? n * 2 : -n * 2 - 1;
}

function unzigzag(n: number): number {
  return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
}

export function encodeGraph(root: unknown, options: EncodeOptions): Uint8Array {
  const w = new Writer();
  const ids = new Map<object, number>();
  const strings = new Map<string, number>();
  const classNames = new Map<SnapshotClass, string>();
  for (const [name, ctor] of options.classes) {
    if (classNames.has(ctor)) {
      throw new SnapshotError(`class registered twice: ${name}`);
    }
    classNames.set(ctor, name);
  }
  const known = options.known ?? new Map<unknown, string>();
  // Path of the value being written, for error messages only.
  const path: string[] = [];

  const str = (s: string): void => {
    const idx = strings.get(s);
    if (idx !== undefined) {
      w.byte(T_STRING_REF);
      w.uvarint(idx);
      return;
    }
    strings.set(s, strings.size);
    w.byte(T_STRING_NEW);
    w.utf8(s);
  };

  const fail = (what: string): never => {
    const message = `${what} at ${path.join(".") || "<root>"}`;
    if (options.problems === undefined) throw new SnapshotError(message);
    throw new Problem(message);
  };

  const fields = (obj: object): void => {
    const keys = Object.keys(obj);
    w.uvarint(keys.length);
    for (const key of keys) {
      str(key);
      path.push(key);
      value((obj as Record<string, unknown>)[key]);
      path.pop();
    }
  };

  // In diagnostic mode a problem is recorded and the value written as
  // undefined, so the walk goes on and finds the next one.
  const value = (v: unknown): void => {
    if (options.problems === undefined) {
      valueStrict(v);
      return;
    }
    const mark = w.mark();
    try {
      valueStrict(v);
    } catch (e) {
      if (!(e instanceof Problem)) throw e;
      w.reset(mark);
      w.byte(T_UNDEFINED);
      if (options.problems.length < 200) options.problems.push(e.message);
    }
  };

  const valueStrict = (v: unknown): void => {
    switch (typeof v) {
      case "undefined":
        w.byte(T_UNDEFINED);
        return;
      case "boolean":
        w.byte(v ? T_TRUE : T_FALSE);
        return;
      case "number":
        if (
          Number.isInteger(v) &&
          v >= -0x7fffffff &&
          v <= 0x7fffffff &&
          !Object.is(v, -0)
        ) {
          w.byte(T_INT);
          w.uvarint(zigzag(v));
        } else {
          w.byte(T_FLOAT);
          w.f64(v);
        }
        return;
      case "string":
        str(v);
        return;
      case "bigint":
        w.byte(T_BIGINT);
        w.utf8(v.toString());
        return;
      case "symbol":
        fail("cannot snapshot a symbol");
        return;
      case "function": {
        const name = known.get(v);
        if (name === undefined) fail("cannot snapshot a function");
        w.byte(T_KNOWN);
        str(name!);
        return;
      }
    }
    if (v === null) {
      w.byte(T_NULL);
      return;
    }
    const obj = v as object;
    const knownName = known.get(obj);
    if (knownName !== undefined) {
      w.byte(T_KNOWN);
      str(knownName);
      return;
    }
    const seen = ids.get(obj);
    if (seen !== undefined) {
      w.byte(T_REF);
      w.uvarint(seen);
      return;
    }
    ids.set(obj, ids.size);

    if (Array.isArray(obj)) {
      w.byte(T_ARRAY);
      w.uvarint(obj.length);
      for (let i = 0; i < obj.length; i++) {
        if (!(i in obj)) {
          w.byte(T_HOLE);
          continue;
        }
        path.push(String(i));
        value(obj[i]);
        path.pop();
      }
      return;
    }
    if (obj instanceof Map) {
      if (obj.constructor !== Map) fail("Map subclasses are not supported");
      w.byte(T_MAP);
      w.uvarint(obj.size);
      for (const [k, val] of obj) {
        path.push("<key>");
        value(k);
        path.pop();
        path.push(`[${typeof k === "object" ? "obj" : String(k)}]`);
        value(val);
        path.pop();
      }
      return;
    }
    if (obj instanceof Set) {
      if (obj.constructor !== Set) fail("Set subclasses are not supported");
      w.byte(T_SET);
      w.uvarint(obj.size);
      for (const item of obj) {
        path.push("<item>");
        value(item);
        path.pop();
      }
      return;
    }
    const builtin = Object.prototype.toString.call(obj);
    if (builtin === "[object ArrayBuffer]") {
      w.byte(T_BUFFER);
      w.bytes(new Uint8Array(obj as ArrayBuffer));
      return;
    }
    if (builtin === "[object SharedArrayBuffer]") {
      w.byte(T_SHARED_BUFFER);
      w.bytes(new Uint8Array(obj as SharedArrayBuffer));
      return;
    }
    if (obj instanceof DataView) {
      w.byte(T_DATAVIEW);
      path.push("<buffer>");
      value(obj.buffer);
      path.pop();
      w.uvarint(obj.byteOffset);
      w.uvarint(obj.byteLength);
      return;
    }
    if (ArrayBuffer.isView(obj)) {
      // By the built-in tag, not the constructor: a Node Buffer is a
      // Uint8Array subclass, and arrays from another realm have other
      // constructors. Either comes back as the plain typed array.
      const tag = Object.prototype.toString.call(obj).slice(8, -1);
      const kind = TYPED_KIND_NAMES.indexOf(tag);
      if (kind < 0) fail("unsupported typed array");
      const ta = obj as TypedArray;
      w.byte(T_TYPED);
      w.byte(kind);
      path.push("<buffer>");
      value(ta.buffer);
      path.pop();
      w.uvarint(ta.byteOffset);
      w.uvarint(ta.length);
      return;
    }
    if (obj instanceof WeakMap || obj instanceof WeakSet) {
      fail("cannot snapshot a WeakMap/WeakSet (register it as known)");
    }
    if (obj instanceof Promise) fail("cannot snapshot a Promise");
    if (obj instanceof Date) fail("cannot snapshot a Date");

    const proto = Object.getPrototypeOf(obj);
    if (proto === Object.prototype) {
      w.byte(T_OBJECT);
      fields(obj);
      return;
    }
    if (proto === null) {
      w.byte(T_NULL_PROTO);
      fields(obj);
      return;
    }
    const ctor = proto.constructor as SnapshotClass | undefined;
    const name = ctor === undefined ? undefined : classNames.get(ctor);
    if (name === undefined || ctor!.prototype !== proto) {
      fail(
        `unregistered class ${ctor?.name ?? "<anonymous>"} (add it to the snapshot class registry)`,
      );
    }
    const custom = options.custom?.get(name!);
    if (custom !== undefined) {
      w.byte(T_CUSTOM);
      str(name!);
      path.push(`<${name}>`);
      value(custom.encode(obj));
      path.pop();
      return;
    }
    w.byte(T_INSTANCE);
    str(name!);
    fields(obj);
  };

  w.u32(MAGIC);
  w.uvarint(VERSION);
  value(root);
  return w.finish();
}

// ── Decoding ───────────────────────────────────────────────────────────────

export function decodeGraph(
  bytes: Uint8Array,
  options: DecodeOptions,
): unknown {
  const r = new Reader(bytes);
  if (r.u32() !== MAGIC) throw new SnapshotError("not a snapshot");
  const version = r.uvarint();
  if (version !== VERSION) {
    throw new SnapshotError(`unsupported snapshot version ${version}`);
  }
  const objects: unknown[] = [];
  const strings: string[] = [];
  const known = options.known ?? new Map<string, unknown>();

  const readString = (tag: number): string => {
    if (tag === T_STRING_NEW) {
      const s = r.utf8();
      strings.push(s);
      return s;
    }
    if (tag === T_STRING_REF) {
      const idx = r.uvarint();
      if (idx >= strings.length) throw new SnapshotError("bad string ref");
      return strings[idx];
    }
    throw new SnapshotError(`expected a string, got tag ${tag}`);
  };

  const fields = (target: Record<string, unknown>): void => {
    const n = r.uvarint();
    for (let i = 0; i < n; i++) {
      const key = readString(r.byte());
      // Own data property, even where the prototype has an accessor or the
      // key is "__proto__".
      Object.defineProperty(target, key, {
        value: value(),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  };

  const bufferOf = (v: unknown): ArrayBufferLike => {
    if (
      v instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== "undefined" &&
        v instanceof SharedArrayBuffer)
    ) {
      return v;
    }
    throw new SnapshotError("typed array without a buffer");
  };

  // `tag` is passed in when the caller already read it (arrays peek at each
  // element's tag to spot holes).
  const value = (tag: number = r.byte()): unknown => {
    switch (tag) {
      case T_UNDEFINED:
        return undefined;
      case T_NULL:
        return null;
      case T_TRUE:
        return true;
      case T_FALSE:
        return false;
      case T_INT:
        return unzigzag(r.uvarint());
      case T_FLOAT:
        return r.f64();
      case T_STRING_NEW:
      case T_STRING_REF:
        return readString(tag);
      case T_BIGINT:
        return BigInt(r.utf8());
      case T_REF: {
        const idx = r.uvarint();
        if (idx >= objects.length) throw new SnapshotError("bad object ref");
        return objects[idx];
      }
      case T_KNOWN: {
        const name = readString(r.byte());
        if (!known.has(name)) {
          throw new SnapshotError(`unknown shared object "${name}"`);
        }
        return known.get(name);
      }
      case T_ARRAY: {
        const len = r.uvarint();
        const arr: unknown[] = new Array(len);
        objects.push(arr);
        for (let i = 0; i < len; i++) {
          const elementTag = r.byte();
          if (elementTag === T_HOLE) continue;
          arr[i] = value(elementTag);
        }
        return arr;
      }
      case T_OBJECT: {
        const obj: Record<string, unknown> = {};
        objects.push(obj);
        fields(obj);
        return obj;
      }
      case T_NULL_PROTO: {
        const obj = Object.create(null) as Record<string, unknown>;
        objects.push(obj);
        fields(obj);
        return obj;
      }
      case T_INSTANCE: {
        const name = readString(r.byte());
        const ctor = options.classes.get(name);
        if (ctor === undefined) {
          throw new SnapshotError(`snapshot names unknown class "${name}"`);
        }
        const obj = Object.create(ctor.prototype) as Record<string, unknown>;
        objects.push(obj);
        fields(obj);
        return obj;
      }
      case T_CUSTOM: {
        const name = readString(r.byte());
        const custom = options.custom?.get(name);
        if (custom === undefined) {
          throw new SnapshotError(`no compact form registered for "${name}"`);
        }
        // Reserve the id: the instance exists only once its data is read.
        const slot = objects.length;
        objects.push(undefined);
        const obj = custom.decode(value());
        objects[slot] = obj;
        return obj;
      }
      case T_MAP: {
        const map = new Map<unknown, unknown>();
        objects.push(map);
        const n = r.uvarint();
        for (let i = 0; i < n; i++) {
          const k = value();
          map.set(k, value());
        }
        return map;
      }
      case T_SET: {
        const set = new Set<unknown>();
        objects.push(set);
        const n = r.uvarint();
        for (let i = 0; i < n; i++) set.add(value());
        return set;
      }
      case T_BUFFER: {
        const src = r.bytes();
        const buf = new ArrayBuffer(src.length);
        new Uint8Array(buf).set(src);
        objects.push(buf);
        return buf;
      }
      case T_SHARED_BUFFER: {
        const src = r.bytes();
        const buf =
          typeof SharedArrayBuffer !== "undefined"
            ? new SharedArrayBuffer(src.length)
            : new ArrayBuffer(src.length);
        new Uint8Array(buf).set(src);
        objects.push(buf);
        return buf;
      }
      case T_DATAVIEW: {
        // Reserve the slot first: the buffer gets the next id.
        const slot = objects.length;
        objects.push(undefined);
        const buffer = bufferOf(value());
        const view = new DataView(buffer, r.uvarint(), r.uvarint());
        objects[slot] = view;
        return view;
      }
      case T_TYPED: {
        const kind = r.byte();
        const ctor = TYPED_KINDS[kind];
        if (ctor === undefined) throw new SnapshotError("bad typed array");
        const slot = objects.length;
        objects.push(undefined);
        const buffer = bufferOf(value());
        const view = new ctor(buffer, r.uvarint(), r.uvarint());
        objects[slot] = view;
        return view;
      }
      default:
        throw new SnapshotError(`bad tag ${tag}`);
    }
  };

  const root = value();
  if (!r.done()) throw new SnapshotError("trailing bytes in snapshot");
  return root;
}
