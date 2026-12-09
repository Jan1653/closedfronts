/**
 * End-to-end check of game snapshots on a real production map.
 *
 * Plays a busy game (bots and nations, the fork's whole economy) up to a
 * tick, snapshots it, restores the snapshot into a second runner built from
 * scratch the way a joining client builds one, and then runs both side by
 * side, comparing their full state every 100 ticks. Any drift is a bug in
 * the snapshot.
 *
 *   npx tsx tests/perf/fullgame/SnapshotCheck.ts [--map world] [--bots 400]
 *     [--at 3000] [--after 2000] [--seed snapcheck] [--scenario Zombies]
 *     [--director bastion]
 */
import path from "path";
import { fileURLToPath } from "url";
import zlib from "zlib";
import { Config } from "../../../src/core/configuration/Config";
import { Executor } from "../../../src/core/execution/ExecutionManager";
import {
  Difficulty,
  GameMapSize,
  GameMapType,
  GameMode,
  GameType,
} from "../../../src/core/game/Game";
import { createGame } from "../../../src/core/game/GameImpl";
import { createNationsForGame } from "../../../src/core/game/NationCreation";
import { loadTerrainMap } from "../../../src/core/game/TerrainMapLoader";
import { GameRunner } from "../../../src/core/GameRunner";
import { PseudoRandom } from "../../../src/core/PseudoRandom";
import { GameConfig, GameStartInfo } from "../../../src/core/Schemas";
import { snapshotClasses } from "../../../src/core/snapshot/ClassRegistry.gen";
import {
  gameStateDigest,
  readStatics,
  StaticState,
  writeStatics,
} from "../../../src/core/snapshot/GameSnapshot";
import { encodeGraph } from "../../../src/core/snapshot/GraphCodec";
import { simpleHash } from "../../../src/core/Util";
import { NodeGameMapLoader } from "./NodeGameMapLoader";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

async function buildRunner(
  gameConfig: GameConfig,
  gameStart: GameStartInfo,
): Promise<GameRunner> {
  const config = new Config(gameConfig, null, false);
  const terrain = await loadTerrainMap(
    gameConfig.gameMap,
    gameConfig.gameMapSize,
    new NodeGameMapLoader(path.join(ROOT, "resources/maps")),
  );
  const random = new PseudoRandom(simpleHash(gameStart.gameID));
  const nations = createNationsForGame(
    gameStart,
    terrain.nations,
    terrain.additionalNations,
    0,
    random,
  );
  const game = createGame(
    [],
    nations,
    terrain.gameMap,
    terrain.miniGameMap,
    config,
    terrain.teamGameSpawnAreas,
  );
  const runner = new GameRunner(
    game,
    new Executor(game, gameStart.gameID, undefined),
    (gu) => {
      if ("errMsg" in gu) throw new Error(`${gu.errMsg}\n${gu.stack ?? ""}`);
    },
  );
  runner.init();
  return runner;
}

// Each runner keeps its own copy of the simulation's static fields; they are
// swapped in around its ticks so the two games cannot influence each other.
class Side {
  private statics: StaticState;
  turn = 0;
  constructor(public runner: GameRunner) {
    this.statics = clone(readStatics());
  }
  with<T>(fn: () => T): T {
    writeStatics(this.statics);
    try {
      return fn();
    } finally {
      this.statics = clone(readStatics());
    }
  }
  ticks(n: number): void {
    this.with(() => {
      for (let i = 0; i < n; i++) {
        this.runner.addTurn({ turnNumber: this.turn++, intents: [] });
        if (!this.runner.executeNextTick()) throw new Error("tick failed");
      }
    });
  }
}

function clone(s: StaticState): StaticState {
  return { ...s, recentMirvTargets: new Map(s.recentMirvTargets) };
}

async function main(): Promise<void> {
  console.debug = () => {};
  const map = arg("map", GameMapType.World) as GameMapType;
  const at = Number(arg("at", "3000"));
  const after = Number(arg("after", "2000"));
  const scenario = arg("scenario", "");
  const director = arg("director", "");
  const gameConfig: GameConfig = {
    gameMap: map,
    gameMapSize: GameMapSize.Normal,
    gameMode: GameMode.FFA,
    gameType: GameType.Public,
    difficulty: Difficulty.Hard,
    nations: "default",
    donateGold: false,
    donateTroops: false,
    bots: Number(arg("bots", "400")),
    infiniteGold: false,
    infiniteTroops: false,
    instantBuild: false,
    randomSpawn: false,
    ...(scenario ? { scenario: scenario as never } : {}),
    ...(director ? { director: director as never } : {}),
  };
  const gameStart: GameStartInfo = {
    gameID: arg("seed", "snapcheck"),
    lobbyCreatedAt: 0,
    config: gameConfig,
    players: [],
  };

  const original = new Side(await buildRunner(gameConfig, gameStart));
  let t = performance.now();
  original.ticks(at);
  const g = original.runner.game;
  console.log(
    `played ${at} turns in ${((performance.now() - t) / 1000).toFixed(1)} s: ` +
      `${g.players().filter((p) => p.isAlive()).length} players alive, ${g.units().length} units`,
  );

  // List everything that cannot be snapshotted, all at once.
  const problems: string[] = [];
  original.with(() =>
    encodeGraph(
      { game: original.runner.game },
      {
        classes: snapshotClasses(),
        known: new Map([[original.runner.game.config(), "config"]]),
        problems,
      },
    ),
  );
  if (problems.length > 0) {
    const uniq = [
      ...new Set(
        problems.map((p) =>
          p.replace(/\.\d+(?=\.|$)/g, ".N").replace(/\[[^\]]*\]/g, "[k]"),
        ),
      ),
    ];
    console.error(["NOT SNAPSHOTTABLE:", ...uniq].join("\n"));
    process.exit(1);
  }

  if (process.argv.includes("--sizes")) {
    // Where the bytes go: each top-level field of the game on its own
    // (shared objects are counted in every field that reaches them).
    const game = original.runner.game as unknown as Record<string, unknown>;
    const rows: [string, number, number][] = [];
    original.with(() => {
      for (const key of Object.keys(game)) {
        const raw = encodeGraph(game[key], {
          classes: snapshotClasses(),
          known: new Map([[original.runner.game.config(), "config"]]),
        });
        rows.push([key, raw.length, zlib.gzipSync(raw).length]);
      }
    });
    rows.sort((a, b) => b[2] - a[2]);
    for (const [k, raw, gzl] of rows.slice(0, 15)) {
      console.log(
        `  ${k.padEnd(28)} ${(raw / 1e6).toFixed(2)} MB raw  ${(gzl / 1e6).toFixed(2)} MB gzip`,
      );
    }
  }

  t = performance.now();
  const bytes = original.with(() => original.runner.createSnapshot());
  const encodeMs = performance.now() - t;
  const gz = zlib.gzipSync(bytes, { level: 6 });

  // The joining side: its own runner from the lobby settings, then restore.
  const joinerRunner = await buildRunner(gameConfig, gameStart);
  const joiner = new Side(joinerRunner);
  t = performance.now();
  const tick = joiner.with(() => joinerRunner.restoreSnapshot(bytes));
  const decodeMs = performance.now() - t;
  joiner.turn = original.turn;
  console.log(
    `snapshot at tick ${tick}: ${(bytes.length / 1e6).toFixed(2)} MB raw, ` +
      `${(gz.length / 1e6).toFixed(2)} MB gzip, encode ${encodeMs.toFixed(0)} ms, ` +
      `restore ${decodeMs.toFixed(0)} ms`,
  );

  const check = (label: string) => {
    const a = original.with(() => gameStateDigest(original.runner.game));
    const b = joiner.with(() => gameStateDigest(joiner.runner.game));
    if (a !== b) {
      console.error(`DRIFT ${label}: ${a} vs ${b}`);
      process.exit(1);
    }
  };
  check(`right after restore (tick ${tick})`);
  for (let done = 0; done < after; done += 100) {
    original.ticks(100);
    joiner.ticks(100);
    check(`at tick ${original.runner.game.ticks()}`);
  }
  console.log(
    `OK: identical for ${after} ticks after the snapshot (tick ${original.runner.game.ticks()})`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
