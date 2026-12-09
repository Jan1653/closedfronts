import { placeName, placeSpawnName } from "../client/hud/NameBoxCalculator";
import { Config } from "./configuration/Config";
import { DirectorExecution } from "./execution/DirectorExecution";
import { DoomsdayClockExecution } from "./execution/DoomsdayClockExecution";
import { Executor } from "./execution/ExecutionManager";
import { NaturalDisasterExecution } from "./execution/NaturalDisasterExecution";
import { RecomputeRailClusterExecution } from "./execution/RecomputeRailClusterExecution";
import { ScenarioExecution } from "./execution/ScenarioExecution";
import { SpawnTimerExecution } from "./execution/SpawnTimerExecution";
import { WinCheckExecution } from "./execution/WinCheckExecution";
import {
  AllPlayers,
  BuildableUnit,
  Game,
  GameType,
  GameUpdates,
  NameViewData,
  Nation,
  Player,
  PlayerActions,
  PlayerBorderTiles,
  PlayerBuildableUnitType,
  PlayerID,
  PlayerInfo,
  PlayerProfile,
  PlayerType,
  UnitType,
} from "./game/Game";
import { createGame } from "./game/GameImpl";
import { TileRef } from "./game/GameMap";
import { GameMapLoader } from "./game/GameMapLoader";
import { ErrorUpdate, GameUpdateViewData } from "./game/GameUpdates";
import { createNationsForGame } from "./game/NationCreation";
import { HOLY_EMPIRE_NAME, Scenario } from "./game/Scenario";
import {
  buildCustomTerrainMapData,
  loadTerrainMap as loadGameMap,
} from "./game/TerrainMapLoader";
import { PseudoRandom } from "./PseudoRandom";
import { ClientID, GameStartInfo, Turn } from "./Schemas";
import {
  decodeGameSnapshot,
  encodeGameSnapshot,
} from "./snapshot/GameSnapshot";
import { simpleHash } from "./Util";

export async function createGameRunner(
  gameStart: GameStartInfo,
  clientID: ClientID | undefined,
  mapLoader: GameMapLoader,
  callBack: (gu: GameUpdateViewData | ErrorUpdate) => void,
): Promise<GameRunner> {
  const config = new Config(gameStart.config, null, false);
  const gameMap = gameStart.config.customMap
    ? buildCustomTerrainMapData(gameStart.config.customMap)
    : await loadGameMap(
        gameStart.config.gameMap,
        gameStart.config.gameMapSize,
        mapLoader,
      );
  const random = new PseudoRandom(simpleHash(gameStart.gameID));

  const humans = gameStart.players.map((p) => {
    return new PlayerInfo(
      p.username,
      PlayerType.Human,
      p.clientID,
      random.nextID(),
      p.isLobbyCreator ?? false,
      p.clanTag,
      p.friends ?? [],
    );
  });

  let nations = createNationsForGame(
    gameStart,
    gameMap.nations,
    gameMap.additionalNations,
    humans.length,
    random,
  );
  // Holy empire scenario: one giant nation instead of the map's many. It
  // takes the first nation's capital when the map names one. The other
  // scenarios play without nations at all.
  if (config.scenario() !== null && config.scenario() !== Scenario.HolyEmpire) {
    nations = [];
  }
  if (config.scenario() === Scenario.HolyEmpire) {
    nations = [
      new Nation(
        nations[0]?.spawnCell,
        new PlayerInfo(
          HOLY_EMPIRE_NAME,
          PlayerType.Nation,
          null,
          random.nextID(),
        ),
      ),
    ];
  }

  const game: Game = createGame(
    humans,
    nations,
    gameMap.gameMap,
    gameMap.miniGameMap,
    config,
    gameMap.teamGameSpawnAreas,
  );

  const gr = new GameRunner(
    game,
    new Executor(game, gameStart.gameID, clientID),
    callBack,
  );
  gr.init();
  return gr;
}

/**
 * Backlog (in turns) above which name placements are deferred. Matches the
 * client's frame-skip threshold: above it nothing is drawn, so nothing needs
 * placing.
 */
const NAME_PLACEMENT_SKIP_BACKLOG = 8;

// Every player's name is re-placed once in this many ticks.
const NAME_PLACEMENT_PERIOD = 30;

export class GameRunner {
  private turns: Turn[] = [];
  private currTurn = 0;
  private isExecuting = false;

  private playerViewData: Record<PlayerID, NameViewData> = {};
  /** A placement pass was skipped while catching up and still owes a redo. */
  private namePlacementsDeferred = false;
  private namePlacementCursor = 0;

  constructor(
    public game: Game,
    private execManager: Executor,
    private callBack: (gu: GameUpdateViewData | ErrorUpdate) => void,
  ) {}

  init() {
    if (this.game.config().gameConfig().gameType !== GameType.Singleplayer) {
      this.game.addExecution(new SpawnTimerExecution(this.execManager));
    }
    if (this.game.config().spawnNations()) {
      this.game.addExecution(...this.execManager.nationExecutions());
    }
    if (this.game.config().isRandomSpawn()) {
      this.game.addExecution(...this.execManager.spawnPlayers());
    }
    if (this.game.config().bots() > 0) {
      this.game.addExecution(
        ...this.execManager.spawnTribes(this.game.config().bots()),
      );
    }
    this.game.addExecution(new WinCheckExecution());
    const director = this.game.config().director();
    if (director !== null) {
      this.game.addExecution(new DirectorExecution(director));
    }
    const scenario = this.game.config().scenario();
    if (scenario !== null) {
      this.game.addExecution(
        new ScenarioExecution(this.execManager.gameID, scenario),
      );
    }
    if (this.game.config().doomsdayClockConfig().enabled) {
      this.game.addExecution(new DoomsdayClockExecution());
    }
    if (this.game.config().enabledNaturalDisasters().length > 0) {
      this.game.addExecution(new NaturalDisasterExecution());
    }
    if (!this.game.config().isUnitDisabled(UnitType.Factory)) {
      this.game.addExecution(
        new RecomputeRailClusterExecution(this.game.railNetwork()),
      );
    }
  }

  public addTurn(turn: Turn): void {
    this.turns.push(turn);
  }

  public executeNextTick(pendingTurns?: number): boolean {
    if (this.isExecuting) {
      return false;
    }
    if (this.currTurn >= this.turns.length) {
      return false;
    }
    this.isExecuting = true;

    this.game.addExecution(
      ...this.execManager.createExecs(this.turns[this.currTurn]),
    );
    this.currTurn++;

    const wasInSpawnPhase = this.game.inSpawnPhase();
    let updates: GameUpdates;
    let tickExecutionDuration: number;

    try {
      const startTime = performance.now();
      updates = this.game.executeNextTick();
      const endTime = performance.now();
      tickExecutionDuration = endTime - startTime;
    } catch (error: unknown) {
      if (error instanceof Error) {
        console.error("Game tick error:", error.message);
        this.callBack({
          errMsg: error.message,
          stack: error.stack,
        } as ErrorUpdate);
      } else {
        console.error("Game tick error:", error);
      }
      this.isExecuting = false;
      return false;
    }

    // Track whether placements were recomputed this tick — the record is
    // only attached to the update when it could have changed, so the main
    // thread doesn't structured-clone an identical ~all-players record on
    // every other tick.
    let viewDataChanged = false;
    if (this.game.inSpawnPhase()) {
      for (const p of this.game.players()) {
        if (p.type() !== PlayerType.Human && p.type() !== PlayerType.Nation) {
          continue;
        }
        if (p.spawnTile() === undefined) continue;
        this.playerViewData[p.id()] = placeSpawnName(this.game, p);
        viewDataChanged = true;
      }
    }

    const spawnJustEnded = wasInSpawnPhase && !this.game.inSpawnPhase();
    // placeName rasters a player's territory to find where the label fits.
    // Cheap enough once, but it runs for EVERY player, and it is pure
    // presentation — while a backlog is being worked off the client draws
    // nothing (see ClientGameRunner), so every placement computed on the way
    // through is discarded unseen. Skip them while behind and do a single
    // pass once we are level again.
    // Every player is re-placed once per NAME_PLACEMENT_PERIOD ticks — but a
    // slice per tick rather than all of them on one tick, which was a
    // recurring hitch every three seconds on a slow machine. Only the slice
    // goes to the view; it merges it into what it has.
    const fullPass =
      spawnJustEnded || this.game.ticks() < 3 || this.namePlacementsDeferred;
    const behind = (pendingTurns ?? 0) > NAME_PLACEMENT_SKIP_BACKLOG;
    let nameViewData: Record<PlayerID, NameViewData> | undefined;
    if (behind) {
      this.namePlacementsDeferred = true;
    } else if (fullPass) {
      this.namePlacementsDeferred = false;
      for (const p of this.game.players()) {
        this.playerViewData[p.id()] = placeName(this.game, p);
      }
      viewDataChanged = true;
    } else {
      const players = this.game.players();
      const count = Math.ceil(players.length / NAME_PLACEMENT_PERIOD);
      if (count > 0) {
        nameViewData = {};
        for (let i = 0; i < count; i++) {
          this.namePlacementCursor =
            (this.namePlacementCursor + 1) % players.length;
          const p = players[this.namePlacementCursor];
          const data = placeName(this.game, p);
          this.playerViewData[p.id()] = data;
          nameViewData[p.id()] = data;
        }
      }
    }

    const packedTileUpdates = this.game.drainPackedTileUpdates();
    const packedMotionPlans = this.game.drainPackedMotionPlans();
    const packedPlayerUpdates = this.game.drainPackedPlayerUpdates();
    const packedAttackUpdates = this.game.drainPackedAttackUpdates();

    this.callBack({
      tick: this.game.ticks(),
      packedTileUpdates,
      ...(packedMotionPlans ? { packedMotionPlans } : {}),
      ...(packedPlayerUpdates ? { packedPlayerUpdates } : {}),
      ...(packedAttackUpdates ? { packedAttackUpdates } : {}),
      updates: updates,
      ...(viewDataChanged
        ? { playerNameViewData: this.playerViewData }
        : nameViewData !== undefined
          ? { playerNameViewData: nameViewData }
          : {}),
      tickExecutionDuration: tickExecutionDuration,
      pendingTurns: pendingTurns ?? 0,
    });
    this.isExecuting = false;
    return true;
  }

  /**
   * The whole simulation as bytes, between two ticks. A player joining late
   * starts from this instead of re-simulating the game from the first tick.
   */
  public createSnapshot(): Uint8Array {
    if (this.isExecuting) {
      throw new Error("cannot snapshot in the middle of a tick");
    }
    return encodeGameSnapshot({
      game: this.game,
      executorRandom: this.execManager.randomState(),
    });
  }

  /**
   * Replaces this runner's game with the one in `bytes`, which must come from
   * a game started with the same settings and the same build. Returns the
   * tick the snapshot was taken at; the turns to add next are the ones after
   * it.
   */
  public restoreSnapshot(bytes: Uint8Array): number {
    // The runner's own game is still untouched: its map is the pristine one
    // to compare the restored map against.
    const pristine = this.game.map();
    const state = decodeGameSnapshot(bytes, this.game.config());
    this.game = state.game;
    this.game.resyncViews(pristine);
    this.execManager.useGame(state.game, state.executorRandom);
    this.turns = [];
    this.currTurn = 0;
    this.playerViewData = {};
    this.namePlacementsDeferred = true;
    return state.tick;
  }

  public pendingTurns(): number {
    return Math.max(0, this.turns.length - this.currTurn);
  }

  public playerBuildables(
    playerID: PlayerID,
    x?: number,
    y?: number,
    units?: readonly PlayerBuildableUnitType[],
  ): BuildableUnit[] {
    const player = this.game.player(playerID);
    const tile =
      x !== undefined && y !== undefined ? this.game.ref(x, y) : null;
    return player.buildableUnits(tile, units);
  }

  public playerActions(
    playerID: PlayerID,
    x?: number,
    y?: number,
    units?: readonly PlayerBuildableUnitType[] | null,
  ): PlayerActions {
    const player = this.game.player(playerID);
    const tile =
      x !== undefined && y !== undefined ? this.game.ref(x, y) : null;
    const actions = {
      canAttack: tile !== null && player.canAttack(tile),
      buildableUnits: units === null ? [] : player.buildableUnits(tile, units),
      canSendEmojiAllPlayers: player.canSendEmoji(AllPlayers),
      canEmbargoAll: player.canEmbargoAll(),
    } as PlayerActions;

    if (tile !== null && this.game.hasOwner(tile)) {
      const other = this.game.owner(tile) as Player;
      actions.interaction = {
        sharedBorder: player.sharesBorderWith(other),
        canSendEmoji: player.canSendEmoji(other),
        canTarget: player.canTarget(other),
        canSendAllianceRequest: player.canSendAllianceRequest(other),
        canBreakAlliance: player.isAlliedWith(other),
        canDonateGold: player.canDonateGold(other),
        canDonateTroops: player.canDonateTroops(other),
        canDonateOil: player.canDonateOil(other),
        canEmbargo: !player.hasEmbargoAgainst(other),
        allianceInfo: player.allianceInfo(other) ?? undefined,
      };
    }

    return actions;
  }

  public playerProfile(playerID: number): PlayerProfile {
    const player = this.game.playerBySmallID(playerID);
    if (!player.isPlayer()) {
      throw new Error(`player with id ${playerID} not found`);
    }
    return player.playerProfile();
  }
  public playerBorderTiles(playerID: PlayerID): PlayerBorderTiles {
    const player = this.game.player(playerID);
    if (!player.isPlayer()) {
      throw new Error(`player with id ${playerID} not found`);
    }
    return {
      // Copy into a plain Set: this result crosses the worker boundary via
      // structured clone, which TileSet does not survive.
      borderTiles: new Set(player.borderTiles()),
    } as PlayerBorderTiles;
  }

  public attackClusteredPositions(
    playerID: number,
    attackID?: string,
  ): { id: string; positions: { x: number; y: number }[] }[] {
    const player = this.game.playerBySmallID(playerID);
    if (!player.isPlayer())
      throw new Error(`player with id ${playerID} not found`);
    const all = [...player.outgoingAttacks(), ...player.incomingAttacks()];
    const attacks = attackID ? all.filter((a) => a.id() === attackID) : all;

    return attacks.map((a) => ({
      id: a.id(),
      positions: a.clusteredPositions().map((tile) => ({
        x: this.game.map().x(tile),
        y: this.game.map().y(tile),
      })),
    }));
  }

  public bestTransportShipSpawn(
    playerID: PlayerID,
    targetTile: TileRef,
  ): TileRef | false {
    const player = this.game.player(playerID);
    if (!player.isPlayer()) {
      throw new Error(`player with id ${playerID} not found`);
    }
    return player.bestTransportShipSpawn(targetTile);
  }
}
