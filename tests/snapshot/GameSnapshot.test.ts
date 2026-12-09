import { DirectorExecution } from "../../src/core/execution/DirectorExecution";
import { NationExecution } from "../../src/core/execution/NationExecution";
import { PlayerExecution } from "../../src/core/execution/PlayerExecution";
import { ScenarioExecution } from "../../src/core/execution/ScenarioExecution";
import { SpawnExecution } from "../../src/core/execution/SpawnExecution";
import { TribeSpawner } from "../../src/core/execution/TribeSpawner";
import {
  Difficulty,
  Game,
  Nation,
  PlayerInfo,
  PlayerType,
} from "../../src/core/game/Game";
import { Scenario } from "../../src/core/game/Scenario";
import {
  decodeGameSnapshot,
  encodeGameSnapshot,
  gameStateDigest,
  readStatics,
  StaticState,
  writeStatics,
} from "../../src/core/snapshot/GameSnapshot";
import { setup } from "../util/Setup";

const GAME_ID = "snapgame";

/**
 * Two games in one process share the simulation's static fields. To compare
 * an original with its restored copy fairly, each keeps its own statics and
 * they are swapped in around every tick.
 */
class Runner {
  private statics: StaticState;
  constructor(public game: Game) {
    this.statics = cloneStatics(readStatics());
  }
  ticks(n: number) {
    writeStatics(this.statics);
    for (let i = 0; i < n; i++) this.game.executeNextTick();
    this.statics = cloneStatics(readStatics());
  }
  run<T>(fn: () => T): T {
    writeStatics(this.statics);
    const out = fn();
    this.statics = cloneStatics(readStatics());
    return out;
  }
}

function cloneStatics(s: StaticState): StaticState {
  return { ...s, recentMirvTargets: new Map(s.recentMirvTargets) };
}

async function busyGame(
  map: string,
  extra: Record<string, unknown> = {},
  humans: PlayerInfo[] = [],
): Promise<Game> {
  const game = await setup(
    map,
    { difficulty: Difficulty.Hard, ...extra },
    humans,
    undefined,
    undefined,
    false,
  );
  // Nations and tribes spawn wherever there is room, like a real lobby.
  for (let i = 0; i < 12; i++) {
    const info = new PlayerInfo(
      `Nation ${i}`,
      PlayerType.Nation,
      null,
      `n${i}`,
    );
    game.addExecution(
      new NationExecution(GAME_ID, new Nation(undefined, info)),
    );
  }
  game.addExecution(...new TribeSpawner(game, GAME_ID).spawnTribes(25));
  for (const h of humans) {
    game.addExecution(new SpawnExecution(GAME_ID, h));
  }
  for (let i = 0; i < 80; i++) game.executeNextTick();
  game.endSpawnPhase();
  return game;
}

// Runs the original until `at`, snapshots it, then runs both for `after`
// ticks and checks they never drift apart.
async function checkSnapshotKeepsDeterminism(
  game: Game,
  at: number,
  after: number,
) {
  const original = new Runner(game);
  original.ticks(at);

  const started = performance.now();
  const bytes = original.run(() =>
    encodeGameSnapshot({ game: original.game, executorRandom: null }),
  );
  const encodeMs = performance.now() - started;

  const decodeStart = performance.now();
  // Decode with the receiver's own statics: decode writes the snapshot's.
  const restored = original.run(() => {
    const state = decodeGameSnapshot(bytes, original.game.config());
    return new Runner(state.game);
  });
  const decodeMs = performance.now() - decodeStart;

  console.log(
    `snapshot at tick ${original.game.ticks()}: ${(bytes.length / 1e6).toFixed(2)} MB, encode ${encodeMs.toFixed(0)} ms, decode ${decodeMs.toFixed(0)} ms`,
  );

  expect(gameStateDigest(restored.game)).toBe(gameStateDigest(original.game));
  for (let done = 0; done < after; done += 100) {
    original.ticks(100);
    restored.ticks(100);
    expect(restored.game.ticks()).toBe(original.game.ticks());
    expect(gameStateDigest(restored.game)).toBe(gameStateDigest(original.game));
  }
  // And the restored game can itself be snapshotted again.
  const again = restored.run(() =>
    encodeGameSnapshot({ game: restored.game, executorRandom: null }),
  );
  expect(again.length).toBeGreaterThan(0);
}

describe("game snapshots", () => {
  test(
    "a restored world game plays on exactly like the original",
    async () => {
      const game = await busyGame("world");
      await checkSnapshotKeepsDeterminism(game, 1500, 1500);
    },
    10 * 60 * 1000,
  );

  test(
    "scenario, director and the fork's economy survive a snapshot",
    async () => {
      const human = new PlayerInfo("p", PlayerType.Human, "client01", "p_id");
      const game = await busyGame(
        "world",
        { scenario: Scenario.Zombies, director: "bastion" },
        [human],
      );
      game.addExecution(
        new ScenarioExecution(GAME_ID, Scenario.Zombies),
        new DirectorExecution("bastion"),
      );
      const p = game.player("p_id");
      if (!p.hasSpawned()) {
        // Random spawn may not have found room on the test map.
        for (const t of game.player("n0").tiles()) {
          p.conquer(t);
          break;
        }
        game.addExecution(new PlayerExecution(p));
      }
      p.setBudget({ housing: 20, military: 10, trade: 10 });
      await checkSnapshotKeepsDeterminism(game, 1500, 1500);
    },
    10 * 60 * 1000,
  );
});
