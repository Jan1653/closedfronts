import { NationMIRVBehavior } from "../execution/nation/NationMIRVBehavior";
import { SeaBuildExecution } from "../execution/SeaBuildExecution";
import { TradeShipExecution } from "../execution/TradeShipExecution";
import { TransportShipExecution } from "../execution/TransportShipExecution";
import { Game } from "../game/Game";
import { TileSet } from "../game/TileSet";
import { MinHeap } from "../pathfinding/algorithms/PriorityQueue";
import { PseudoRandom } from "../PseudoRandom";
import { snapshotClasses } from "./ClassRegistry.gen";
import {
  CustomCodec,
  decodeGraph,
  encodeGraph,
  SnapshotError,
} from "./GraphCodec";

/**
 * A complete, exact copy of a running game's simulation, so a player joining
 * late can start from it instead of re-simulating every tick since the start.
 *
 * Everything that steers the simulation lives in one graph rooted at the Game
 * — except a handful of static fields, which are carried alongside, and the
 * Executor's random generator, which lives in the GameRunner. The Config is
 * not copied: both sides build it from the same lobby settings, so it travels
 * as a name and the receiver plugs in its own.
 */
export interface GameSnapshotState {
  game: Game;
  // The GameRunner's Executor random generator (spawn IDs from intents).
  executorRandom: PseudoRandom | null;
}

interface SnapshotRoot {
  v: number;
  tick: number;
  game: Game;
  executorRandom: PseudoRandom | null;
  statics: StaticState;
}

const ROOT_VERSION = 1;

// Static class fields that steer the simulation. They outlive any one game in
// a process, so they must travel with the snapshot.
export interface StaticState {
  seaBuildStagger: number;
  tradeShipStagger: number;
  transportShipStagger: number;
  recentMirvTargets: Map<unknown, unknown>;
}

type StaticHolder = Record<string, unknown>;

export function readStatics(): StaticState {
  return {
    seaBuildStagger: (SeaBuildExecution as unknown as StaticHolder)
      .staggerCounter as number,
    tradeShipStagger: (TradeShipExecution as unknown as StaticHolder)
      ._staggerCounter as number,
    transportShipStagger: (TransportShipExecution as unknown as StaticHolder)
      ._staggerCounter as number,
    recentMirvTargets: (NationMIRVBehavior as unknown as StaticHolder)
      .recentMirvTargets as Map<unknown, unknown>,
  };
}

export function writeStatics(s: StaticState): void {
  (SeaBuildExecution as unknown as StaticHolder).staggerCounter =
    s.seaBuildStagger;
  (TradeShipExecution as unknown as StaticHolder)._staggerCounter =
    s.tradeShipStagger;
  (TransportShipExecution as unknown as StaticHolder)._staggerCounter =
    s.transportShipStagger;
  (NationMIRVBehavior as unknown as StaticHolder).recentMirvTargets =
    s.recentMirvTargets;
}

// Compact forms. A TileSet is its tiles in insertion order; the hash index
// that makes up most of its bytes (and compresses badly) is rebuilt on
// restore. Iteration order — the only thing the simulation can observe —
// is the insertion order, so the rebuilt set behaves exactly the same.
const CUSTOM: ReadonlyMap<string, CustomCodec> = new Map<string, CustomCodec>([
  [
    "game/TileSet.ts#TileSet",
    {
      encode: (obj) => Uint32Array.from(obj as TileSet),
      decode: (data) => new TileSet(data as Uint32Array),
    },
  ],
  // A heap is its live entries; the rest of its buffers is never read
  // before being written.
  [
    "pathfinding/algorithms/PriorityQueue.ts#MinHeap",
    {
      encode: (obj) => {
        const h = obj as unknown as MinHeapFields;
        return {
          capacity: h.capacity,
          heap: h.heap.slice(0, h.size),
          priorities: h.priorities.slice(0, h.size),
        };
      },
      decode: (data) => {
        const d = data as {
          capacity: number;
          heap: Int32Array;
          priorities: Float32Array;
        };
        const h = Object.create(MinHeap.prototype) as MinHeapFields;
        h.capacity = d.capacity;
        h.size = d.heap.length;
        h.heap = new Int32Array(d.capacity);
        h.heap.set(d.heap);
        h.priorities = new Float32Array(d.capacity);
        h.priorities.set(d.priorities);
        return h as unknown as object;
      },
    },
  ],
  // Search scratch: stamp-tagged arrays (an entry counts only if its stamp is
  // the current search's) and buffers each search writes before it reads.
  // Sent as their sizes only and restored empty — every search starts by
  // moving to a new stamp, so empty and stale are the same to it.
  scratch("pathfinding/algorithms/BFS.Grid.ts#BFSGrid", [
    "visitedStamp",
    "queue",
    "dist",
  ]),
  scratch("pathfinding/algorithms/AStar.WaterBounded.ts#AStarWaterBounded", [
    "closedStamp",
    "gScoreStamp",
    "gScore",
    "cameFrom",
  ]),
]);

interface MinHeapFields {
  capacity: number;
  size: number;
  heap: Int32Array;
  priorities: Float32Array;
}

type ScratchArray = Uint32Array | Int32Array | Uint16Array;

// A codec that sends every field as usual except the named typed arrays,
// which travel as their kind and length and come back zeroed.
function scratch(name: string, fields: string[]): [string, CustomCodec] {
  const kinds: Record<string, new (n: number) => ScratchArray> = {
    Uint32Array,
    Int32Array,
    Uint16Array,
  };
  return [
    name,
    {
      encode: (obj) => {
        const out: Record<string, unknown> = {};
        for (const [key, v] of Object.entries(obj)) {
          if (fields.includes(key)) {
            const kind = Object.prototype.toString.call(v).slice(8, -1);
            if (!(kind in kinds)) {
              throw new SnapshotError(`${name}.${key} is not scratch`);
            }
            out[key] = { scratch: kind, length: (v as ScratchArray).length };
          } else {
            out[key] = v;
          }
        }
        return out;
      },
      decode: (data) => {
        const ctor = snapshotClasses().get(name);
        if (ctor === undefined) throw new SnapshotError(`no class ${name}`);
        const obj = Object.create(ctor.prototype) as Record<string, unknown>;
        for (const [key, v] of Object.entries(data as object)) {
          if (fields.includes(key)) {
            const d = v as { scratch: string; length: number };
            obj[key] = new kinds[d.scratch](d.length);
          } else {
            obj[key] = v;
          }
        }
        return obj;
      },
    },
  ];
}

export function encodeGameSnapshot(state: GameSnapshotState): Uint8Array {
  const root: SnapshotRoot = {
    v: ROOT_VERSION,
    tick: state.game.ticks(),
    game: state.game,
    executorRandom: state.executorRandom,
    statics: readStatics(),
  };
  return encodeGraph(root, {
    classes: snapshotClasses(),
    custom: CUSTOM,
    known: new Map<unknown, string>([[state.game.config(), "config"]]),
  });
}

/**
 * Rebuilds the game from a snapshot. `config` is the receiver's own Config,
 * built from the same lobby settings as the sender's. Also restores the
 * static fields, so call it only in a process that runs this one game (the
 * game worker), or in tests.
 */
export function decodeGameSnapshot(
  bytes: Uint8Array,
  config: unknown,
): GameSnapshotState & { tick: number } {
  const root = decodeGraph(bytes, {
    classes: snapshotClasses(),
    custom: CUSTOM,
    known: new Map<string, unknown>([["config", config]]),
  }) as SnapshotRoot;
  if (
    root === null ||
    typeof root !== "object" ||
    root.v !== ROOT_VERSION ||
    typeof root.tick !== "number" ||
    root.game === undefined
  ) {
    throw new SnapshotError("snapshot has an unexpected shape");
  }
  writeStatics(root.statics);
  return {
    tick: root.tick,
    game: root.game,
    executorRandom: root.executorRandom,
  };
}

/**
 * A digest of what the players see and fight over: every tile's state and
 * every player's and unit's numbers. Two games that agree on this after
 * running the same turns did not drift apart.
 */
export function gameStateDigest(game: Game): number {
  let h = 2166136261;
  const mix = (n: number) => {
    h ^= n | 0;
    h = Math.imul(h, 16777619);
    h ^= Math.floor(n / 4294967296) | 0;
    h = Math.imul(h, 16777619);
  };
  const map = game.map();
  for (let t = 0; t < map.width() * map.height(); t++) {
    mix(map.ownerID(t));
    mix(map.isLand(t) ? 1 : 0);
    mix(map.hasFallout(t) ? 1 : 0);
  }
  mix(game.ticks());
  for (const p of game.allPlayers()) {
    mix(p.smallID());
    mix(Math.round(p.troops()));
    mix(Number(p.gold() % 1000000007n));
    mix(Math.round(p.oil()));
    mix(p.numTilesOwned());
    for (const u of p.units()) {
      mix(u.id());
      mix(u.tile());
      mix(Math.round(u.health()));
      mix(u.level());
    }
  }
  return h >>> 0;
}
