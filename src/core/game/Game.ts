import { Config } from "../configuration/Config";
import { AbstractGraph } from "../pathfinding/algorithms/AbstractGraph";
import { PathFinder } from "../pathfinding/types";
import { AllPlayersStats, ClientID } from "../Schemas";
import { formatPlayerDisplayName } from "../Util";
import { Budget } from "./Budget";
import { GameMap, TileRef } from "./GameMap";
import {
  GameUpdate,
  GameUpdateType,
  PlayerUpdate,
  UnitUpdate,
} from "./GameUpdates";
import { MotionPlanRecord } from "./MotionPlans";
import { RailNetwork } from "./RailNetwork";
import { ResourceType } from "./ResourceDeposits";
import { Stats } from "./Stats";
import { ReadonlyTileSet } from "./TileSet";
import { UnitPredicate } from "./UnitGrid";

function isEnumValue<T extends Record<string, string | number>>(
  enumObj: T,
  value: unknown,
): value is T[keyof T] {
  return Object.values(enumObj).includes(value as T[keyof T]);
}

export type PlayerID = string;
export type Tick = number;
export type Gold = bigint;

/**
 * A non-aggression pact between two players.
 *
 * Unlike an alliance it grants nothing — no shared vision, no ally status, no
 * "friendly" relation. It only forbids taking the other side's LAND. Ships,
 * trade and sea structures stay completely fair game, which is the whole point:
 * you can agree to leave each other's borders alone while still fighting over
 * the ocean.
 *
 * Both sides agreed on a `penalty` up front. Whoever breaks the pact pays that
 * much gold to the other side — so it has teeth without needing a betrayal
 * debuff.
 */
export interface NonAggressionPact {
  id(): number;
  other(player: Player): Player;
  /** Gold the breaker owes the other side. */
  penalty(): Gold;
  createdAt(): Tick;
}

/** A pending pact offer, waiting for the recipient to accept or reject. */
export interface NonAggressionPactRequest {
  requestor(): Player;
  recipient(): Player;
  penalty(): Gold;
  createdAt(): Tick;
  accept(): void;
  reject(): void;
}

export type WarshipState = {
  state: "patrolling" | "retreating" | "docked";
  patrolTile?: TileRef;
  retreatPort?: TileRef;
  isInCombat?: boolean;
  // Explicit player order: capture this structure (unit id). Lets a warship
  // seize a neutral water structure on command — auto-capture only happens
  // against owners the warship's owner is at war with.
  captureTargetId?: number;
  // Warship hull class (small/normal/large/ultra); fixed at build time.
  // Undefined = normal. Shared by every ship that carries warshipState.
  shipClass?: ShipClass;
  // Ultra warship / atomic submarine: ordered ashore to seize exactly this
  // land tile (cleared once taken or unreachable).
  landTargetTile?: TileRef;
  lastCombatTick: number;
  // Veterancy level (0–max) plus a shared integer progress meter fed by
  // transport kills and trade captures (see UnitImpl.addVeterancyProgress).
  veterancy: number;
  veterancyProgress: number;
};

export type TransportShipState = {
  isRetreating: boolean;
  troops: number;
};

export const AllPlayers = "AllPlayers" as const;

// export type GameUpdates = Record<GameUpdateType, GameUpdate[]>;
// Create a type that maps GameUpdateType to its corresponding update type
type UpdateTypeMap<T extends GameUpdateType> = Extract<GameUpdate, { type: T }>;

// Then use it to create the record type
export type GameUpdates = {
  [K in GameUpdateType]: UpdateTypeMap<K>[];
};

export interface MapPos {
  x: number;
  y: number;
}

export enum Difficulty {
  Easy = "Easy",
  Medium = "Medium",
  Hard = "Hard",
  Impossible = "Impossible",
}
export const isDifficulty = (value: unknown): value is Difficulty =>
  isEnumValue(Difficulty, value);

export type Team = string;

export interface SpawnArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type TeamGameSpawnAreas = Record<string, SpawnArea[]>;

export const Duos = "Duos" as const;
export const Trios = "Trios" as const;
export const Quads = "Quads" as const;
export const HumansVsNations = "Humans Vs Nations" as const;

export const ColoredTeams: Record<string, Team> = {
  Red: "Red",
  Blue: "Blue",
  Teal: "Teal",
  Purple: "Purple",
  Yellow: "Yellow",
  Orange: "Orange",
  Green: "Green",
  Bot: "Bot",
  Humans: "Humans",
  Nations: "Nations",
} as const;

// GameMapType and the maps list are generated from
// map-generator/assets/maps/<map>/info.json by the map-generator
// (`npm run gen-maps`).
export {
  GameMapType,
  mapCategoryOrder,
  maps,
  type GameMapName,
  type MapCategory,
  type MapInfo,
} from "./Maps.gen";

/**
 * Which ruleset a game runs.
 *
 * `OpenFront` strips this fork's own gameplay back out — the units below, the
 * oil and mining economies, natural disasters and the warship hull classes —
 * so a lobby can play the game the upstream way. Everything that is not part
 * of the game itself stays on regardless: joining late, catching up, custom
 * maps, team assignment, the lobby options.
 */
export enum GameStyle {
  ClosedFronts = "ClosedFronts",
  OpenFront = "OpenFront",
}

export enum GameType {
  Singleplayer = "Singleplayer",
  Public = "Public",
  Private = "Private",
}
export const isGameType = (value: unknown): value is GameType =>
  isEnumValue(GameType, value);

export enum GameMode {
  FFA = "Free For All",
  Team = "Team",
}

export enum RankedType {
  OneVOne = "1v1",
}

export const isGameMode = (value: unknown): value is GameMode =>
  isEnumValue(GameMode, value);

export enum GameMapSize {
  Compact = "Compact",
  Normal = "Normal",
}

export interface PublicGameModifiers {
  isCompact?: boolean;
  isRandomSpawn?: boolean;
  isCrowded?: boolean;
  isHardNations?: boolean;
  startingGold?: number;
  goldMultiplier?: number;
  isAlliancesDisabled?: boolean;
  isPortsDisabled?: boolean;
  isNukesDisabled?: boolean;
  isSAMsDisabled?: boolean;
  isPeaceTime?: boolean;
  isWaterNukes?: boolean;
}

export interface UnitInfo {
  cost: (game: Game, player: Player) => Gold;
  maxHealth?: number;
  damage?: number;
  constructionDuration?: number;
  upgradable?: boolean;
}

function unitTypeGroup<T extends readonly UnitType[]>(types: T) {
  return {
    types,
    has(type: UnitType): type is T[number] {
      return (types as readonly UnitType[]).includes(type);
    },
  };
}

export enum UnitType {
  TransportShip = "Transport",
  Warship = "Warship",
  // Cheap harmless boat: wanders its patrol area and earns a trickle of gold
  // from fishing. Not attacked outside of war.
  FishingBoat = "Fishing Boat",
  // Unarmed scout: reveals enemy submarines in its scan radius. Only
  // attackable from very close range, and not attacked outside of war.
  PatrolBoat = "Patrol Boat",
  // Hidden hunter: invisible to enemies unless scanned by a patrol boat or
  // lighthouse. Fires torpedoes; warships are harder for it to hit.
  Submarine = "Submarine",
  // The most expensive ship: a hidden missile platform (nukes can launch from
  // it), tougher torpedoes, and it can seize a single land tile like the
  // ultra warship.
  AtomicSubmarine = "Atomic Submarine",
  Shell = "Shell",
  SAMMissile = "SAMMissile",
  Port = "Port",
  AtomBomb = "Atom Bomb",
  HydrogenBomb = "Hydrogen Bomb",
  // Electric bomb (EMP): flies + detonates like a nuke, but instead of
  // destroying it DEACTIVATES every structure in the blast for a while — they
  // stop working and grey out. Lets you take ground without wrecking the infra.
  ElectricBomb = "Electric Bomb",
  TradeShip = "Trade Ship",
  MissileSilo = "Missile Silo",
  DefensePost = "Defense Post",
  SAMLauncher = "SAM Launcher",
  City = "City",
  MIRV = "MIRV",
  MIRVWarhead = "MIRV Warhead",
  Train = "Train",
  Factory = "Factory",
  WaterTollStation = "Water Toll Station",
  Wall = "Wall",
  OilPump = "Oil Pump",
  // Raises your oil storage capacity. Stack/upgrade for more; without any, your
  // tank is tiny and pumps quickly overflow (excess auto-sells for a pittance).
  OilStorage = "Oil Storage",
  // Repairs disaster-disabled structures in its radius and slightly lowers the
  // chance that a natural disaster strikes there; oil pumps in its radius
  // don't blow up in heatwaves.
  EmergencyStation = "Emergency Station",
  // Coastal/offshore structure with a huge scan radius: reveals enemy
  // submarines like a patrol boat and slowly heals own boats in range. Built
  // on water it can be captured by warships like oil pumps / toll stations.
  Lighthouse = "Lighthouse",
  // Digs whatever the tile under it holds — coal, copper or diamond (see
  // ResourceDeposits). Acts as a rail station, so a factory linked to it can
  // load the output onto trains. The seam runs out eventually: coal takes an
  // age, copper and diamond go quickly.
  Mine = "Mine",
}

// Warship hull classes: one UnitType, different size/strength/price. The class
// is fixed at build time (warshipState.shipClass).
export type ShipClass = "small" | "normal" | "large" | "ultra";

// Effective-max-health multiplier per hull class (also used by the client's
// health bars). The ultra is a floating fortress — and the only surface ship
// that can seize a land tile.
//
// The multipliers have to earn their price tag: the base warship hull is 1000,
// so an ultra at 4x was 4000 HP for 10M gold while the atomic submarine got
// 10000 HP for 12M. It died like a slightly tougher warship and cost like a
// flagship. The ultra now matches the atomic sub's hull — it is the surface
// counterpart, visible (and therefore easier to focus) but 2M cheaper.
export const SHIP_CLASS_HEALTH: Record<ShipClass, number> = {
  small: 0.7,
  normal: 1,
  large: 2.4,
  ultra: 8,
};

// Shell-damage multiplier per hull class.
export const SHIP_CLASS_DAMAGE: Record<ShipClass, number> = {
  small: 0.7,
  normal: 1,
  large: 1.6,
  ultra: 3.5,
};

// Natural disasters: announced ~1 minute ahead, then active for a while.
// Each type can be disabled per game (GameConfig.disabledDisasters).
export enum NaturalDisasterType {
  // No new oil is produced for the whole (long) duration.
  Drought = "Drought",
  // A region floods: every structure in it is disabled until an Emergency
  // Station repairs it.
  Flood = "Flood",
  // A slab of terrain slides: every structure on it is disabled until
  // repaired.
  Landslide = "Landslide",
  // Every oil pump not covered by an Emergency Station has a 50% total chance
  // to blow up over the heatwave's duration.
  Heatwave = "Heatwave",
  // A wave rolls across a patch of open sea: every surface ship caught inside
  // has a 50% chance of being sunk. Submarines dive under it and are safe.
  Tsunami = "Tsunami",
}

export enum TrainType {
  Engine = "Engine",
  TailEngine = "TailEngine",
  Carriage = "Carriage",
}

export const Nukes = unitTypeGroup([
  UnitType.AtomBomb,
  UnitType.HydrogenBomb,
  UnitType.MIRVWarhead,
  UnitType.MIRV,
] as const);

export const BuildableAttacks = unitTypeGroup([
  UnitType.AtomBomb,
  UnitType.HydrogenBomb,
  UnitType.ElectricBomb,
  UnitType.MIRV,
  UnitType.Warship,
] as const);

// Buyable ships (the "Ships" build tab). The plain Warship stays in
// BuildableAttacks for compatibility; its hull class is chosen in the tab.
export const BuildableShips = unitTypeGroup([
  UnitType.FishingBoat,
  UnitType.PatrolBoat,
  UnitType.Submarine,
  UnitType.AtomicSubmarine,
] as const);

export const Structures = unitTypeGroup([
  UnitType.City,
  UnitType.DefensePost,
  UnitType.SAMLauncher,
  UnitType.MissileSilo,
  UnitType.Port,
  UnitType.Factory,
  UnitType.WaterTollStation,
  UnitType.Wall,
  UnitType.OilPump,
  UnitType.OilStorage,
  UnitType.EmergencyStation,
  UnitType.Lighthouse,
  UnitType.Mine,
] as const);

/**
 * The unit types this fork added. `GameStyle.OpenFront` disables every one of
 * them; upstream has no such thing as a submarine, a wall or an oil pump.
 */
export const CLOSEDFRONTS_ONLY_UNITS: readonly UnitType[] = [
  UnitType.AtomicSubmarine,
  UnitType.ElectricBomb,
  UnitType.EmergencyStation,
  UnitType.FishingBoat,
  UnitType.Lighthouse,
  UnitType.Mine,
  UnitType.OilPump,
  UnitType.OilStorage,
  UnitType.PatrolBoat,
  UnitType.Submarine,
  UnitType.Wall,
  UnitType.WaterTollStation,
] as const;

export const BuildMenus = unitTypeGroup([
  ...Structures.types,
  ...BuildableAttacks.types,
  ...BuildableShips.types,
] as const);

export const PlayerBuildable = unitTypeGroup([
  ...BuildMenus.types,
  UnitType.TransportShip,
] as const);

export type PlayerBuildableUnitType = (typeof PlayerBuildable.types)[number];

export interface OwnerComp {
  owner: Player;
}

export type TrajectoryTile = {
  tile: TileRef;
  targetable: boolean;
};
export interface UnitParamsMap {
  [UnitType.TransportShip]: {
    troops?: number;
    targetTile?: TileRef;
  };

  [UnitType.Warship]: {
    patrolTile: TileRef;
    shipClass?: ShipClass;
  };

  [UnitType.FishingBoat]: {
    patrolTile: TileRef;
  };

  [UnitType.PatrolBoat]: {
    patrolTile: TileRef;
  };

  [UnitType.Submarine]: {
    patrolTile: TileRef;
  };

  [UnitType.AtomicSubmarine]: {
    patrolTile: TileRef;
  };

  [UnitType.Shell]: Record<string, never>;

  [UnitType.SAMMissile]: Record<string, never>;

  [UnitType.Port]: Record<string, never>;

  [UnitType.AtomBomb]: {
    targetTile?: number;
    trajectory: TrajectoryTile[];
  };

  [UnitType.HydrogenBomb]: {
    targetTile?: number;
    trajectory: TrajectoryTile[];
  };

  [UnitType.ElectricBomb]: {
    targetTile?: number;
    trajectory: TrajectoryTile[];
  };

  [UnitType.TradeShip]: {
    targetUnit: Unit;
    lastSetSafeFromPirates?: number;
  };

  [UnitType.Train]: {
    trainType: TrainType;
    targetUnit?: Unit;
    loaded?: boolean;
  };

  [UnitType.Factory]: Record<string, never>;

  [UnitType.MissileSilo]: Record<string, never>;

  [UnitType.DefensePost]: Record<string, never>;

  [UnitType.SAMLauncher]: Record<string, never>;

  [UnitType.City]: Record<string, never>;

  [UnitType.WaterTollStation]: Record<string, never>;

  [UnitType.Wall]: Record<string, never>;

  [UnitType.OilPump]: Record<string, never>;

  [UnitType.OilStorage]: Record<string, never>;

  [UnitType.EmergencyStation]: Record<string, never>;

  [UnitType.Lighthouse]: Record<string, never>;

  [UnitType.Mine]: Record<string, never>;

  [UnitType.MIRV]: {
    targetTile?: number;
  };

  [UnitType.MIRVWarhead]: {
    targetTile?: number;
  };
}

// Type helper to get params type for a specific unit type
export type UnitParams<T extends UnitType> = UnitParamsMap[T];

export type AllUnitParams = UnitParamsMap[keyof UnitParamsMap];

export enum Relation {
  Hostile = 0,
  Distrustful = 1,
  Neutral = 2,
  Friendly = 3,
}

export type DevRateKind = "gold" | "troops" | "oil";
export type BoostKind = "gold" | "troops";

export class Nation {
  constructor(
    public readonly spawnCell: Cell | undefined,
    public readonly playerInfo: PlayerInfo,
  ) {}
}

export class Cell {
  public index: number;

  private strRepr: string;

  constructor(
    public readonly x: number,
    public readonly y: number,
  ) {
    this.strRepr = `Cell[${this.x},${this.y}]`;
  }

  pos(): MapPos {
    return {
      x: this.x,
      y: this.y,
    };
  }

  toString(): string {
    return this.strRepr;
  }
}

export enum TerrainType {
  Plains,
  Highland,
  Mountain,
  Ocean,
  Impassable,
}

export enum PlayerType {
  Bot = "BOT",
  Human = "HUMAN",
  Nation = "NATION",
}

export interface Execution {
  isActive(): boolean;
  activeDuringSpawnPhase(): boolean;
  init(mg: Game, ticks: number): void;
  tick(ticks: number): void;
}

export interface Attack {
  id(): string;
  retreating(): boolean;
  retreated(): boolean;
  orderRetreat(): void;
  executeRetreat(): void;
  target(): Player | TerraNullius;
  attacker(): Player;
  troops(): number;
  setTroops(troops: number): void;
  isActive(): boolean;
  delete(): void;
  // The tile the attack originated from, mostly used for boat attacks.
  sourceTile(): TileRef | null;
  addBorderTile(tile: TileRef): void;
  removeBorderTile(tile: TileRef): void;
  clearBorder(): void;
  borderSize(): number;
  clusteredPositions(): TileRef[];
}

export interface AllianceRequest {
  accept(): void;
  reject(): void;
  requestor(): Player;
  recipient(): Player;
  createdAt(): Tick;
  status(): "pending" | "accepted" | "rejected";
}

export interface Alliance {
  requestor(): Player;
  recipient(): Player;
  createdAt(): Tick;
  expiresAt(): Tick;
  other(player: Player): Player;
}

export interface MutableAlliance extends Alliance {
  expire(): void;
  other(player: Player): Player;
  bothAgreedToExtend(): boolean;
  addExtensionRequest(player: Player): void;
  id(): number;
  extend(): void;
  onlyOneAgreedToExtend(): boolean;

  agreedToExtend(player: Player): boolean;
}

export class PlayerInfo {
  public readonly displayName: string;

  constructor(
    public readonly name: string,
    public readonly playerType: PlayerType,
    // null if tribe.
    public readonly clientID: ClientID | null,
    // TODO: make player id the small id
    public readonly id: PlayerID,
    public readonly isLobbyCreator: boolean = false,
    public readonly clanTag: string | null = null,
    public readonly friends: ClientID[] = [],
  ) {
    this.displayName = formatPlayerDisplayName(this.name, this.clanTag);
  }
}

export function isUnit(unit: unknown): unit is Unit {
  return (
    unit &&
    typeof unit === "object" &&
    "isUnit" in unit &&
    typeof unit.isUnit === "function" &&
    unit.isUnit()
  );
}

export interface Unit {
  isUnit(): this is Unit;

  // Common properties.
  id(): number;
  type(): UnitType;
  owner(): Player;
  info(): UnitInfo;
  isMarkedForDeletion(): boolean;
  markForDeletion(): void;
  isOverdueDeletion(): boolean;
  delete(displayMessage?: boolean, destroyer?: Player): void;
  tile(): TileRef;
  lastTile(): TileRef;
  move(tile: TileRef): void;
  isActive(): boolean;
  setOwner(owner: Player): void;
  touch(): void;
  hash(): number;
  toUpdate(): UnitUpdate;
  hasTrainStation(): boolean;
  setTrainStation(trainStation: boolean): void;
  wasDestroyedByEnemy(): boolean;
  destroyer(): Player | undefined;

  // Train
  trainType(): TrainType | undefined;
  isLoaded(): boolean | undefined;
  setLoaded(loaded: boolean): void;

  // Targeting
  setTargetTile(cell: TileRef | undefined): void;
  targetTile(): TileRef | undefined;
  setTrajectoryIndex(i: number): void;
  trajectoryIndex(): number;
  trajectory(): TrajectoryTile[];
  setTargetUnit(unit: Unit | undefined): void;
  targetUnit(): Unit | undefined;
  setTargetedBySAM(targeted: boolean): void;
  targetedBySAM(): boolean;
  setReachedTarget(): void;
  reachedTarget(): boolean;
  isTargetable(): boolean;
  setTargetable(targetable: boolean): void;

  // Health
  hasHealth(): boolean;
  warshipState(): WarshipState;
  updateWarshipState(update: Partial<WarshipState>): void;
  transportShipState(): TransportShipState;
  updateTransportShipState(update: Partial<TransportShipState>): void;
  health(): number;
  /** Effective max health, including any warship veterancy bonus. */
  maxHealth(): number;
  modifyHealth(delta: number, attacker?: Player): void;

  // Warship veterancy
  /** Current veterancy level from warshipState (0 for non-warships). */
  veterancy(): number;
  /** Record this warship destroying an enemy unit (drives veterancy gain). */
  recordKill(targetType: UnitType): void;
  /** Record this warship capturing a trade ship (drives veterancy gain). */
  recordTradeCapture(): void;

  // Troops
  setTroops(troops: number): void;
  troops(): number;

  // --- UNIT SPECIFIC ---

  // SAMs & Missile Silos
  launch(): void;
  reloadMissile(): void;
  isInCooldown(): boolean;
  missileTimerQueue(): number[];

  // Trade Ships
  setSafeFromPirates(): void; // Only for trade ships
  isSafeFromPirates(): boolean; // Only for trade ships

  // Construction phase on structures
  isUnderConstruction(): boolean;
  setUnderConstruction(underConstruction: boolean): void;

  // Warship-capture progress on capturable water structures (0..1), synced to
  // the client for the capture bar.
  captureProgress(): number;
  setCaptureProgress(progress: number): void;

  // Repair a disabled structure (EMP / disaster): clears the disable window so
  // it works again. Used by the Emergency Station.
  clearDisable(): void;

  // Submarine spotting: a patrol boat / lighthouse ping makes the sub
  // targetable until the given tick (its execution clears the flag after).
  spot(untilTick: Tick): void;
  spottedUntilTick(): Tick;

  // Electric-bomb deactivation: while disabled a structure does nothing (its
  // execution skips work) and renders greyed. disableUntil extends the window;
  // isDisabled() is time-based so it auto-clears.
  isDisabled(): boolean;
  disableUntil(untilTick: number): void;
  disabledUntilTick(): number;

  // Upgradable Structures
  level(): number;

  /**
   * Mined goods piled up on this unit. A mine fills it as it digs; a factory's
   * departing train empties the mines it is linked to; a port holds what rail
   * has delivered, which then sweetens arriving trade ships. One resource at a
   * time per unit — mixing coal into a diamond pile would only lose the
   * distinction that makes them worth different money.
   */
  freight(): { type: ResourceType; amount: number } | null;

  /** Add to the pile. A different resource replaces a pile it outvalues. */
  addFreight(type: ResourceType, amount: number): void;

  /** Take up to `max` units of `type`; returns how much was actually there. */
  takeFreight(type: ResourceType, max: number): number;
  increaseLevel(): void;
  decreaseLevel(destroyer?: Player): void;
}

export interface TerraNullius {
  isPlayer(): false;
  id(): null;
  clientID(): ClientID;
  smallID(): number;
}

export interface Embargo {
  createdAt: Tick;
  isTemporary: boolean;
  target: Player;
}

export interface Player {
  // Basic Info
  smallID(): number;
  info(): PlayerInfo;
  name(): string;
  displayName(): string;
  clientID(): ClientID | null;
  id(): PlayerID;
  type(): PlayerType;
  isPlayer(): this is Player;
  toString(): string;
  isLobbyCreator(): boolean;

  // State & Properties
  isAlive(): boolean;
  isTraitor(): boolean;
  markTraitor(): void;
  // Doomsday Clock (anti-stall): marked when below the rising territory bar.
  inDoomsdayClock(): boolean;
  doomsdayClockTicks(): number;
  enterDoomsdayClock(): void;
  clearDoomsdayClock(): void;
  largestClusterBoundingBox: { min: Cell; max: Cell } | null;
  lastTileChange(): Tick;

  isDisconnected(): boolean;
  markDisconnected(isDisconnected: boolean): void;

  hasSpawned(): boolean;
  setSpawnTile(spawnTile: TileRef): void;
  spawnTile(): TileRef | undefined;

  // Territory
  tiles(): ReadonlySet<TileRef>;
  borderTiles(): ReadonlyTileSet;
  numTilesOwned(): number;
  conquer(tile: TileRef): void;
  relinquish(tile: TileRef): void;

  // Resources & Troops
  gold(): Gold;
  addGold(toAdd: Gold, tile?: TileRef): void;
  removeGold(toRemove: Gold): Gold;
  oil(): number;
  updateOil(): void;
  // Gold earned per minute, re-measured every few seconds.
  gdp(): number;
  // The budget the player asked for, and how far each area has been built up.
  budget(): Budget;
  budgetLevels(): Budget;
  setBudget(budget: Budget): void;
  // Charges the budget and moves the levels; once per tick.
  tickBudget(): void;
  // Testing aids; see Config.devToolsAllowed for who may use them.
  devRate(kind: DevRateKind): number;
  setDevRate(kind: DevRateKind, rate: number): void;
  // Last Bastion's protection of a player's last ground; see PlayerImpl.
  isShielded(): boolean;
  shieldUntil(tick: Tick): void;
  deathHandled(): boolean;
  setDeathHandled(handled: boolean): void;
  // Hidden handicap in percent (100 = unchanged); see PlayerImpl.
  boost(kind: BoostKind): number;
  setBoost(kind: BoostKind, percent: number): void;
  devRefillOil(): void;
  // Deduct a discrete amount of oil (clamped at 0) — e.g. the fuel a launched
  // ship or a train passing a station burns.
  useOil(amount: number): void;
  oilSpeedFactor(): number;
  troops(): number;
  setTroops(troops: number): void;
  addTroops(troops: number): void;
  removeTroops(troops: number): number;

  // Rücksender: captured-nuke stockpile. A high-level SAM (see
  // Config.samCaptureChancePercent) may bank an intercepted bomb here; the
  // owner can then launch one of that type for free (see PlayerImpl.buildUnit).
  nukeStockpile(type: UnitType): number;
  addNukeToStockpile(type: UnitType): void;

  // Units
  // Fixed-arity + array overloads instead of a rest parameter: the rest array
  // would be allocated on every call, and this is one of the hottest calls in
  // the simulation. With no arguments the player's live unit array is
  // returned — do not mutate it; typed queries return a fresh snapshot array.
  units(): Unit[];
  units(types: readonly UnitType[]): Unit[];
  units(type: UnitType, type2?: UnitType, type3?: UnitType): Unit[];
  unitCount(type: UnitType): number;
  unitsConstructed(type: UnitType): number;
  unitsOwned(type: UnitType): number;
  buildableUnits(
    tile: TileRef | null,
    units?: readonly PlayerBuildableUnitType[],
  ): BuildableUnit[];
  canBuild(
    type: UnitType,
    targetTile: TileRef,
    validTiles?: TileRef[] | null,
    // Price to check against instead of the type's standard cost — see
    // buildUnit's knownCost.
    knownCost?: Gold | null,
  ): TileRef | false;
  buildUnit<T extends UnitType>(
    type: T,
    spawnTile: TileRef,
    params: UnitParams<T>,
    // Price to charge instead of the type's standard cost. Warship hull
    // classes carry their own flat price, which can sit below the base
    // warship price the type itself reports.
    knownCost?: Gold | null,
  ): Unit;

  // Returns the existing unit that can be upgraded,
  // or false if it cannot be upgraded.
  // New units of the same type can upgrade existing units.
  // e.g. if a place a new city here, can it upgrade an existing city?
  findUnitToUpgrade(type: UnitType, targetTile: TileRef): Unit | false;
  canUpgradeUnit(unit: Unit): boolean;
  upgradeUnit(unit: Unit): void;
  captureUnit(unit: Unit): void;

  // Relations & Diplomacy
  nearby(): (Player | TerraNullius)[];
  sharesBorderWith(other: Player | TerraNullius): boolean;
  relation(other: Player): Relation;
  allRelationsSorted(): { player: Player; relation: Relation }[];
  updateRelation(other: Player, delta: number): void;
  decayRelations(): void;
  isOnSameTeam(other: Player): boolean;
  // Either allied or on same team.
  isFriendly(other: Player, treatAFKFriendly?: boolean): boolean;
  team(): Team | null;
  incomingAllianceRequests(): AllianceRequest[];
  outgoingAllianceRequests(): AllianceRequest[];
  alliances(): MutableAlliance[];
  expiredAlliances(): Alliance[];
  allies(): Player[];
  isAlliedWith(other: Player): boolean;
  allianceWith(other: Player): MutableAlliance | null;
  allianceInfo(other: Player): AllianceInfo | null;
  canSendAllianceRequest(other: Player): boolean;
  breakAlliance(alliance: Alliance): void;
  removeAllAlliances(): void;
  createAllianceRequest(recipient: Player): AllianceRequest | null;
  betrayals(): number;

  // Non-aggression pacts — a lighter promise than an alliance: neither side may
  // take the other's LAND, but ships and sea structures stay fair game, there is
  // no shared vision and no ally status. Breaking one costs the agreed penalty.
  nonAggressionPacts(): NonAggressionPact[];
  nonAggressionPactWith(other: Player): NonAggressionPact | null;
  hasNonAggressionPactWith(other: Player): boolean;
  incomingPactRequests(): NonAggressionPactRequest[];
  outgoingPactRequests(): NonAggressionPactRequest[];
  canSendPactRequest(other: Player): boolean;
  breakNonAggressionPact(pact: NonAggressionPact): void;

  // Targeting
  canTarget(other: Player): boolean;
  target(other: Player): void;
  targets(): Player[];
  transitiveTargets(): Player[];

  // Communication
  canSendEmoji(recipient: Player | typeof AllPlayers): boolean;
  outgoingEmojis(): EmojiMessage[];
  sendEmoji(recipient: Player | typeof AllPlayers, emoji: string): void;
  canSendQuickChat(recipient: Player): boolean;
  recordQuickChat(recipient: Player): void;

  // Donation
  canDonateGold(recipient: Player): boolean;
  canDonateTroops(recipient: Player): boolean;
  canDonateOil(recipient: Player): boolean;
  donateOil(recipient: Player, amount: number): boolean;
  donateTroops(recipient: Player, troops: number): boolean;
  donateGold(recipient: Player, gold: Gold): boolean;
  canDeleteUnit(): boolean;
  recordDeleteUnit(): void;
  canEmbargoAll(): boolean;
  recordEmbargoAll(): void;

  // Embargo
  hasEmbargoAgainst(other: Player): boolean;
  tradingPartners(): Player[];
  addEmbargo(other: Player, isTemporary: boolean): void;
  getEmbargoes(): Embargo[];
  stopEmbargo(other: Player): void;
  endTemporaryEmbargo(other: Player): void;
  canTrade(other: Player): boolean;

  // Attacking.
  canAttack(tile: TileRef): boolean;
  canAttackPlayer(player: Player, treatAFKFriendly?: boolean): boolean;
  /** canAttackPlayer plus the non-aggression-pact check (land only). */
  canAttackLandOf(player: Player): boolean;
  isImmune(): boolean;

  createAttack(
    target: Player | TerraNullius,
    troops: number,
    sourceTile: TileRef | null,
    border: Set<number>,
  ): Attack;
  outgoingAttacks(): Attack[];
  incomingAttacks(): Attack[];
  orderRetreat(attackID: string): void;
  executeRetreat(attackID: string): void;

  // Misc
  toUpdate(
    statsOut?: number[],
    attackTroopsOut?: number[],
  ): PlayerUpdate | null;
  playerProfile(): PlayerProfile;
  // WARNING: this operation is expensive.
  bestTransportShipSpawn(tile: TileRef): TileRef | false;
}

export interface Game extends GameMap {
  // Map & Dimensions
  isOnMap(cell: Cell): boolean;
  width(): number;
  height(): number;
  map(): GameMap;
  miniMap(): GameMap;
  forEachTile(fn: (tile: TileRef) => void): void;
  // Zero-allocation neighbor iteration (cardinal only), in the same N, S, W, E
  // order as neighbors().
  forEachNeighbor(tile: TileRef, callback: (neighbor: TileRef) => void): void;
  // Writes the cardinal neighbors of ref into out (same N, S, W, E order as
  // neighbors()) and returns the count. Reuse out across calls to avoid
  // allocation.
  neighbors4(ref: TileRef, out: TileRef[]): number;
  // Zero-allocation neighbor iteration for performance-critical cluster calculation
  // Alternative to neighborsWithDiag() that returns arrays
  // Avoids creating intermediate arrays and uses a callback for better performance
  forEachNeighborWithDiag(
    tile: TileRef,
    callback: (neighbor: TileRef) => void,
  ): void;

  // Player Management
  player(id: PlayerID): Player;
  players(): Player[];
  allPlayers(): Player[];
  playerByClientID(id: ClientID): Player | null;
  playerBySmallID(id: number): Player | TerraNullius;
  hasPlayer(id: PlayerID): boolean;
  // Without a team, team games pick one by the usual rules.
  addPlayer(playerInfo: PlayerInfo, team?: Team | null): Player;
  terraNullius(): TerraNullius;
  owner(ref: TileRef): Player | TerraNullius;

  teams(): Team[];
  teamSpawnArea(team: Team): SpawnArea | undefined;

  // Alliances
  expireAlliance(alliance: Alliance): void;

  // Immunity timer
  isSpawnImmunityActive(): boolean;
  isNationSpawnImmunityActive(): boolean;
  elapsedGameSeconds(): number;

  // Game State
  ticks(): Tick;

  /**
   * Units of coal / copper / diamond still in the ground at `tile` — capacity
   * for that seam minus everything mined out of it so far. 0 once it is worked out
   * (and for tiles that never held anything). Persisting this per TILE, not per
   * mine, is what stops a player from rebuilding on an exhausted seam to reset
   * it.
   */
  remainingResourceAt(tile: TileRef): number;

  /**
   * Take up to `amount` units out of `tile`, returning how much was actually
   * there. Extends the tile's mined total, so the seam thins out for good.
   */
  extractResourceAt(tile: TileRef, amount: number): number;
  inSpawnPhase(): boolean;
  endSpawnPhase(): void;
  executeNextTick(): GameUpdates;
  // Drought (natural disaster): while active, no new oil is produced.
  isDroughtActive(): boolean;
  setDroughtActive(active: boolean): void;
  drainPackedTileUpdates(): Uint32Array;
  recordMotionPlan(record: MotionPlanRecord): void;
  // Whether at least one unit of this type exists anywhere. Cheap.
  hasUnitOfType(type: UnitType): boolean;
  // After restoring a snapshot: queue a complete view of the game for the
  // next tick's updates. See GameImpl.
  resyncViews(pristine: GameMap): void;
  drainPackedMotionPlans(): Uint32Array | null;
  drainPackedPlayerUpdates(): Float64Array | null;
  drainPackedAttackUpdates(): Float64Array | null;
  setWinner(winner: Player | Team, allPlayersStats: AllPlayersStats): void;
  getWinner(): Player | Team | null;
  config(): Config;
  isPaused(): boolean;
  setPaused(paused: boolean): void;

  // Units
  unit(id: number): Unit | undefined;
  // See Player.units() for why this is not a rest parameter.
  units(): Unit[];
  units(types: readonly UnitType[]): Unit[];
  units(type: UnitType, type2?: UnitType, type3?: UnitType): Unit[];
  unitCount(type: UnitType): number;
  unitInfo(type: UnitType): UnitInfo;
  hasUnitNearby(
    tile: TileRef,
    searchRange: number,
    type: UnitType,
    playerId?: PlayerID,
    includeUnderConstruction?: boolean,
  ): boolean;
  anyUnitNearby(
    tile: TileRef,
    searchRange: number,
    types: readonly UnitType[],
    predicate: (unit: Unit) => boolean,
    playerId?: PlayerID,
    includeUnderConstruction?: boolean,
  ): boolean;
  nearbyUnits(
    tile: TileRef,
    searchRange: number,
    types: UnitType | readonly UnitType[],
    predicate?: UnitPredicate,
    includeUnderConstruction?: boolean,
  ): Array<{ unit: Unit; distSquared: number }>;

  addExecution(...exec: Execution[]): void;
  displayMessage(
    message: string,
    type: MessageType,
    playerID: PlayerID | null,
    goldAmount?: bigint,
    params?: Record<string, string | number>,
    unitID?: number,
    focusPlayerID?: PlayerID,
  ): void;
  displayIncomingUnit(
    unitID: number,
    message: string,
    type: MessageType,
    playerID: PlayerID | null,
  ): void;

  displayChat(
    message: string,
    category: string,
    target: PlayerID | undefined,
    playerID: PlayerID | null,
    isFrom: boolean,
    recipient: string,
  ): void;

  // Nations
  nations(): Nation[];

  numTilesWithFallout(): number;
  stats(): Stats;

  addUpdate(update: GameUpdate): void;
  railNetwork(): RailNetwork;
  conquerPlayer(conqueror: Player, conquered: Player): void;
  miniWaterHPA(): PathFinder<number> | null;
  miniWaterGraph(): AbstractGraph | null;
  getWaterComponent(tile: TileRef): number | null;
  hasWaterComponent(tile: TileRef, component: number): boolean;
  /**
   * Returns the approximate number of water tiles in the component
   * containing `tile`, or null if the tile has no water component. Useful for
   * filtering tiny water bodies (e.g. preventing AI port placement on ponds).
   */
  getWaterComponentSize(tile: TileRef): number | null;
  /**
   * Returns the set of water components that `player` shares with at least one
   * valid trade partner (cached). Used by nation AI for port-placement
   * heuristics. `null` means no usable water body for ports.
   */
  sharedWaterComponents(player: Player): Set<number> | null;
  /** Incremented each time the water navigation graph is rebuilt (e.g. after nuke terrain change). */
  waterGraphVersion(): number;

  /** Queue a land tile for conversion to water (batched every few ticks). Tile must be unowned. */
  queueWaterConversion(tile: TileRef): void;
}

export interface PlayerActions {
  canAttack: boolean;
  buildableUnits: BuildableUnit[];
  canSendEmojiAllPlayers: boolean;
  canEmbargoAll?: boolean;
  interaction?: PlayerInteraction;
}

export interface BuildableUnit {
  canBuild: TileRef | false;
  // unit id of the existing unit that can be upgraded, or false if it cannot be upgraded.
  canUpgrade: number | false;
  type: PlayerBuildableUnitType;
  cost: Gold;
  overlappingRailroads: TileRef[];
  ghostRailPaths: TileRef[][];
  // Number of captured bombs of this type held in the Rücksender stockpile
  // (0 for non-nuke types). When > 0 the next build of this type is free.
  stockpile: number;
}

export interface PlayerProfile {
  relations: Record<number, Relation>;
  alliances: number[];
}

export interface PlayerBorderTiles {
  borderTiles: ReadonlySet<TileRef>;
}

export interface AllianceInfo {
  expiresAt: Tick;
  inExtensionWindow: boolean;
  myPlayerAgreedToExtend: boolean;
  otherAgreedToExtend: boolean;
  canExtend: boolean;
}

export interface PlayerInteraction {
  sharedBorder: boolean;
  canSendEmoji: boolean;
  canSendAllianceRequest: boolean;
  canBreakAlliance: boolean;
  canTarget: boolean;
  canDonateGold: boolean;
  canDonateTroops: boolean;
  canDonateOil: boolean;
  canEmbargo: boolean;
  allianceInfo?: AllianceInfo;
}

export interface EmojiMessage {
  message: string;
  senderID: number;
  recipientID: number | typeof AllPlayers;
  createdAt: Tick;
}

export enum MessageType {
  ATTACK_FAILED,
  ATTACK_CANCELLED,
  ATTACK_REQUEST,
  CONQUERED_PLAYER,
  MIRV_INBOUND,
  NUKE_INBOUND,
  NUKE_DETONATED,
  HYDROGEN_BOMB_INBOUND,
  NAVAL_INVASION_INBOUND,
  SAM_MISS,
  SAM_HIT,
  CAPTURED_ENEMY_UNIT,
  UNIT_DESTROYED,
  ALLIANCE_ACCEPTED,
  ALLIANCE_REJECTED,
  ALLIANCE_REQUEST,
  ALLIANCE_BROKEN,
  ALLIANCE_EXPIRED,
  DONATION_SENT,
  DONATION_RECEIVED,
  CHAT,
  RENEW_ALLIANCE,
}

// Message categories used for filtering events in the EventsDisplay
export enum MessageCategory {
  ATTACK = "ATTACK",
  NUKE = "NUKE",
  ALLIANCE = "ALLIANCE",
  TRADE = "TRADE",
  CHAT = "CHAT",
}

// Ensures that all message types are included in a category
export const MESSAGE_TYPE_CATEGORIES: Record<MessageType, MessageCategory> = {
  [MessageType.ATTACK_FAILED]: MessageCategory.ATTACK,
  [MessageType.ATTACK_CANCELLED]: MessageCategory.ATTACK,
  [MessageType.ATTACK_REQUEST]: MessageCategory.ATTACK,
  [MessageType.CONQUERED_PLAYER]: MessageCategory.ATTACK,
  [MessageType.MIRV_INBOUND]: MessageCategory.NUKE,
  [MessageType.NUKE_INBOUND]: MessageCategory.NUKE,
  [MessageType.NUKE_DETONATED]: MessageCategory.NUKE,
  [MessageType.HYDROGEN_BOMB_INBOUND]: MessageCategory.NUKE,
  [MessageType.NAVAL_INVASION_INBOUND]: MessageCategory.ATTACK,
  [MessageType.SAM_MISS]: MessageCategory.ATTACK,
  [MessageType.SAM_HIT]: MessageCategory.ATTACK,
  [MessageType.CAPTURED_ENEMY_UNIT]: MessageCategory.ATTACK,
  [MessageType.UNIT_DESTROYED]: MessageCategory.ATTACK,
  [MessageType.ALLIANCE_ACCEPTED]: MessageCategory.ALLIANCE,
  [MessageType.ALLIANCE_REJECTED]: MessageCategory.ALLIANCE,
  [MessageType.ALLIANCE_REQUEST]: MessageCategory.ALLIANCE,
  [MessageType.ALLIANCE_BROKEN]: MessageCategory.ALLIANCE,
  [MessageType.ALLIANCE_EXPIRED]: MessageCategory.ALLIANCE,
  [MessageType.RENEW_ALLIANCE]: MessageCategory.ALLIANCE,
  [MessageType.DONATION_SENT]: MessageCategory.TRADE,
  [MessageType.DONATION_RECEIVED]: MessageCategory.TRADE,
  [MessageType.CHAT]: MessageCategory.CHAT,
} as const;

/**
 * Get the category of a message type
 */
export function getMessageCategory(messageType: MessageType): MessageCategory {
  return MESSAGE_TYPE_CATEGORIES[messageType];
}

export interface NameViewData {
  x: number;
  y: number;
  size: number;
}
