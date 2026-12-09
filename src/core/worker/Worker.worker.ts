import { assetUrl } from "../AssetUrls";
import { FetchGameMapLoader } from "../game/FetchGameMapLoader";
import { ErrorUpdate, GameUpdateViewData } from "../game/GameUpdates";
import { createGameRunner, GameRunner } from "../GameRunner";
import {
  AttackClusteredPositionsResultMessage,
  InitializedMessage,
  MainThreadMessage,
  PlayerActionsResultMessage,
  PlayerBorderTilesResultMessage,
  PlayerBuildablesResultMessage,
  PlayerProfileResultMessage,
  TransportShipSpawnResultMessage,
  WorkerMessage,
} from "./WorkerMessages";

const ctx: Worker = self as any;
globalThis.__ASSET_MANIFEST__ = __ASSET_MANIFEST__;
let gameRunner: Promise<GameRunner> | null = null;
const mapLoader = new FetchGameMapLoader((path) => assetUrl(`maps/${path}`));
// Yield threshold; not a backlog cap. Used to avoid monopolizing the worker task
// and flooding the main thread with messages during catch-up.
const MAX_TICKS_BEFORE_YIELD = 4;

// Yield threshold while "catch up now" is armed: the player has explicitly
// asked to trade a short freeze for a much shorter catch-up, so we run far more
// ticks per worker task slice (each slice still ends with one batched postMessage,
// so no update is skipped and the client's mirror stays in sync).
const INSTANT_CATCH_UP_TICKS_BEFORE_YIELD = 250;

// Set by the "instant_catch_up" message; cleared as soon as the backlog is gone.
let instantCatchUp = false;

let drainScheduled = false;
let draining = false;
let drainRequested = false;

// Behind by more than this many turns, the worker works through them in
// time-boxed slices instead of a few ticks at a time.
const CATCH_UP_BACKLOG = 20;
const CATCH_UP_SLICE_MS = 40;

// Next-task scheduling without setTimeout's 4 ms minimum delay for nested
// timers, which alone added roughly a millisecond per tick while catching up.
const drainChannel = new MessageChannel();
drainChannel.port1.onmessage = () => {
  void drain().catch((e) => {
    console.error("Worker drain failed:", e);
  });
};

function scheduleDrain(): void {
  drainRequested = true;
  if (drainScheduled || draining) {
    return;
  }
  drainScheduled = true;
  drainChannel.port2.postMessage(null);
}

async function drain(): Promise<void> {
  drainScheduled = false;
  if (draining) {
    return;
  }
  if (!gameRunner) {
    return;
  }

  draining = true;
  drainRequested = false;
  let shouldContinue: boolean;
  try {
    const gr = await gameRunner;
    if (!gr) {
      return;
    }

    const batch: GameUpdateViewData[] = [];
    const onTickUpdate = (gu: GameUpdateViewData | ErrorUpdate) => {
      if (!("updates" in gu)) {
        if ("errMsg" in gu) {
          sendMessage({ type: "game_error", error: gu } as WorkerMessage);
        }
        return;
      }
      batch.push(gu);
    };

    // Temporarily route tick callbacks into this drain's batch.
    tickUpdateSink = onTickUpdate;

    // Far behind (joining, or a slow stretch): run ticks for a fixed slice
    // of time, then yield once. Level with the server: a few ticks per task.
    const catchingUp = instantCatchUp || gr.pendingTurns() > CATCH_UP_BACKLOG;
    const maxTicks = instantCatchUp
      ? INSTANT_CATCH_UP_TICKS_BEFORE_YIELD
      : catchingUp
        ? Number.MAX_SAFE_INTEGER
        : MAX_TICKS_BEFORE_YIELD;
    const sliceEnds = performance.now() + CATCH_UP_SLICE_MS;
    let ticksRun = 0;
    while (ticksRun < maxTicks && gr.pendingTurns() > 0) {
      const ok = gr.executeNextTick(gr.pendingTurns());
      if (!ok) {
        break;
      }
      ticksRun++;
      if (catchingUp && !instantCatchUp && performance.now() >= sliceEnds) {
        break;
      }
    }

    tickUpdateSink = null;

    sendGameUpdateBatch(batch);

    shouldContinue = gr.pendingTurns() > 0;
    // Back to the gentle pace once we're level with the server again.
    if (!shouldContinue) {
      instantCatchUp = false;
    }
  } finally {
    tickUpdateSink = null;
    draining = false;
  }

  if (shouldContinue || drainRequested) {
    scheduleDrain();
  }
}

let tickUpdateSink: ((gu: GameUpdateViewData | ErrorUpdate) => void) | null =
  null;

async function gzip(bytes: Uint8Array): Promise<ArrayBuffer> {
  const stream = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

async function gunzip(data: ArrayBuffer): Promise<Uint8Array> {
  const stream = new Blob([data])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function gameUpdate(gu: GameUpdateViewData | ErrorUpdate) {
  tickUpdateSink?.(gu);
}

function sendGameUpdateBatch(gameUpdates: GameUpdateViewData[]): void {
  if (gameUpdates.length === 0) {
    return;
  }

  const transfers: Transferable[] = [];
  for (const gu of gameUpdates) {
    transfers.push(gu.packedTileUpdates.buffer);
    if (gu.packedMotionPlans) {
      transfers.push(gu.packedMotionPlans.buffer);
    }
    if (gu.packedPlayerUpdates) {
      transfers.push(gu.packedPlayerUpdates.buffer);
    }
    if (gu.packedAttackUpdates) {
      transfers.push(gu.packedAttackUpdates.buffer);
    }
  }

  ctx.postMessage(
    {
      type: "game_update_batch",
      gameUpdates,
    } as WorkerMessage,
    transfers,
  );
}

function sendMessage(message: WorkerMessage) {
  ctx.postMessage(message);
}

ctx.addEventListener("message", async (e: MessageEvent<MainThreadMessage>) => {
  const message = e.data;

  switch (message.type) {
    case "init":
      try {
        // Set before createGameRunner so map fetches via mapLoader pick up the
        // CDN base. Workers have no `window`, so AssetUrls falls back to this.
        globalThis.__CDN_BASE__ = message.cdnBase;
        gameRunner = createGameRunner(
          message.gameStartInfo,
          message.clientID,
          mapLoader,
          gameUpdate,
        ).then((gr) => {
          sendMessage({
            type: "initialized",
            id: message.id,
          } as InitializedMessage);
          return gr;
        });
      } catch (error) {
        console.error("Failed to initialize game runner:", error);
        throw error;
      }
      break;

    case "turn":
      if (!gameRunner) {
        throw new Error("Game runner not initialized");
      }

      try {
        const gr = await gameRunner;
        gr.addTurn(message.turn);
        scheduleDrain();
      } catch (error) {
        console.error("Failed to process turn:", error);
        throw error;
      }
      break;

    case "create_snapshot": {
      try {
        const gr = await gameRunner!;
        const tick = gr.game.ticks();
        const data = await gzip(gr.createSnapshot());
        ctx.postMessage(
          {
            type: "create_snapshot_result",
            id: message.id,
            tick,
            data,
          } as WorkerMessage,
          [data],
        );
      } catch (error) {
        console.error("snapshot failed:", error);
        sendMessage({
          type: "create_snapshot_result",
          id: message.id,
          tick: 0,
          data: null,
          error: String(error),
        } as WorkerMessage);
      }
      break;
    }

    case "restore_snapshot": {
      try {
        const gr = await gameRunner!;
        const bytes = await gunzip(message.data);
        const tick = gr.restoreSnapshot(bytes);
        sendMessage({
          type: "restore_snapshot_result",
          id: message.id,
          tick,
        } as WorkerMessage);
      } catch (error) {
        console.error("restoring the snapshot failed:", error);
        sendMessage({
          type: "restore_snapshot_result",
          id: message.id,
          tick: null,
          error: String(error),
        } as WorkerMessage);
      }
      break;
    }

    case "instant_catch_up":
      // Arm the fast drain and kick one off right away — the player is staring
      // at the "Catching up…" banner waiting for it.
      instantCatchUp = true;
      scheduleDrain();
      break;

    case "player_actions":
      if (!gameRunner) {
        throw new Error("Game runner not initialized");
      }

      try {
        const actions = (await gameRunner).playerActions(
          message.playerID,
          message.x,
          message.y,
          message.units,
        );
        sendMessage({
          type: "player_actions_result",
          id: message.id,
          result: actions,
        } as PlayerActionsResultMessage);
      } catch (error) {
        console.error("Failed to get actions:", error);
        throw error;
      }
      break;
    case "player_buildables":
      if (!gameRunner) {
        throw new Error("Game runner not initialized");
      }

      try {
        const buildables = (await gameRunner).playerBuildables(
          message.playerID,
          message.x,
          message.y,
          message.units,
        );
        sendMessage({
          type: "player_buildables_result",
          id: message.id,
          result: buildables,
        } as PlayerBuildablesResultMessage);
      } catch (error) {
        console.error("Failed to get buildables:", error);
        throw error;
      }
      break;
    case "player_profile":
      if (!gameRunner) {
        throw new Error("Game runner not initialized");
      }

      try {
        const profile = (await gameRunner).playerProfile(message.playerID);
        sendMessage({
          type: "player_profile_result",
          id: message.id,
          result: profile,
        } as PlayerProfileResultMessage);
      } catch (error) {
        console.error("Failed to get profile:", error);
        throw error;
      }
      break;
    case "player_border_tiles":
      if (!gameRunner) {
        throw new Error("Game runner not initialized");
      }

      try {
        const borderTiles = (await gameRunner).playerBorderTiles(
          message.playerID,
        );
        sendMessage({
          type: "player_border_tiles_result",
          id: message.id,
          result: borderTiles,
        } as PlayerBorderTilesResultMessage);
      } catch (error) {
        console.error("Failed to get border tiles:", error);
        throw error;
      }
      break;
    case "attack_clustered_positions":
      if (!gameRunner) {
        throw new Error("Game runner not initialized");
      }

      try {
        const attacks = (await gameRunner).attackClusteredPositions(
          message.playerID,
          message.attackID,
        );
        sendMessage({
          type: "attack_clustered_positions_result",
          id: message.id,
          attacks,
        } as AttackClusteredPositionsResultMessage);
      } catch (error) {
        console.error("Failed to get attack front line centers:", error);
        sendMessage({
          type: "attack_clustered_positions_result",
          id: message.id,
          attacks: [],
        } as AttackClusteredPositionsResultMessage);
      }
      break;
    case "transport_ship_spawn":
      if (!gameRunner) {
        throw new Error("Game runner not initialized");
      }

      try {
        const spawnTile = (await gameRunner).bestTransportShipSpawn(
          message.playerID,
          message.targetTile,
        );
        sendMessage({
          type: "transport_ship_spawn_result",
          id: message.id,
          result: spawnTile,
        } as TransportShipSpawnResultMessage);
      } catch (error) {
        console.error("Failed to spawn transport ship:", error);
      }
      break;
    default:
      console.warn("Unknown message :", message);
  }
});

// Error handling
ctx.addEventListener("error", (error) => {
  console.error("Worker error:", error);
});

ctx.addEventListener("unhandledrejection", (event) => {
  console.error("Unhandled promise rejection in worker:", event);
});
