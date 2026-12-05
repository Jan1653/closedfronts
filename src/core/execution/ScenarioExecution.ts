import {
  Difficulty,
  Execution,
  Game,
  MessageType,
  Player,
  PlayerInfo,
  PlayerType,
  Structures,
  Unit,
} from "../game/Game";
import {
  Scenario,
  SCENARIO_ADAPT_DOWN_PERCENT,
  SCENARIO_ADAPT_UP_PERCENT,
  SCENARIO_FIRST_WAVE_DELAY_TICKS,
  SCENARIO_INTENSITY_MAX_PERCENT,
  SCENARIO_INTENSITY_MIN_PERCENT,
  SCENARIO_WAVE_INTERVAL_TICKS,
} from "../game/Scenario";
import { PseudoRandom } from "../PseudoRandom";
import { GameID } from "../Schemas";
import { simpleHash } from "../Util";
import { SpawnExecution } from "./SpawnExecution";

const BASE_INTENSITY: Record<Difficulty, number> = {
  [Difficulty.Easy]: 60,
  [Difficulty.Medium]: 100,
  [Difficulty.Hard]: 150,
  [Difficulty.Impossible]: 220,
};

// Troops a fresh horde starts with at 100% intensity, and what every living
// horde is reinforced by each wave.
const HORDE_START_TROOPS = 30_000;
const HORDE_REINFORCE_TROOPS = 15_000;
// Hordes alive at once, so a long game does not drown in players.
const HORDE_CAP = 24;
// How long an overrun / quarantined structure stays out of action.
const STRUCTURE_OUTAGE_TICKS = 900;
// Share of their troops an outbreak costs a player at 100% intensity when the
// whole map is still infected (percent).
const OUTBREAK_TROOP_LOSS_PERCENT = 12;
// Relief gold for the weakest human each wave, per 100% intensity.
const RELIEF_GOLD = 150_000;

/**
 * Runs a scenario: brings its enemies onto the map in waves, breaks things,
 * and — with adaptive difficulty on — watches how the humans are doing and
 * turns the pressure up or down to match.
 *
 * Everything here is integer maths on a seeded PRNG: it runs on every client
 * and has to come out the same on all of them.
 */
export class ScenarioExecution implements Execution {
  private mg: Game;
  private random: PseudoRandom;
  private active = true;
  private wave = 0;
  private nextWaveAt = -1;
  private intensity = 100;
  private baseIntensity = 100;
  // Humans' land (permille of the map) and head count at the last evaluation.
  private lastHumanShare = -1;
  private lastHumansAlive = -1;
  private readonly hordeIDs: string[] = [];

  constructor(
    private readonly gameID: GameID,
    private readonly scenario: Scenario,
  ) {
    this.random = new PseudoRandom(simpleHash(gameID) + 7);
  }

  init(mg: Game, _ticks: number): void {
    this.mg = mg;
    const { difficulty } = mg.config().gameConfig();
    this.baseIntensity = BASE_INTENSITY[difficulty];
    this.intensity = this.baseIntensity;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  isActive(): boolean {
    return this.active;
  }

  tick(ticks: number): void {
    if (this.nextWaveAt < 0) {
      this.nextWaveAt = ticks + SCENARIO_FIRST_WAVE_DELAY_TICKS;
      this.mg.displayMessage(
        `events_display.scenario_intro_${this.scenario.toLowerCase()}`,
        MessageType.CHAT,
        null,
      );
      return;
    }
    if (ticks < this.nextWaveAt) return;
    this.nextWaveAt = ticks + SCENARIO_WAVE_INTERVAL_TICKS;

    const humans = this.humans();
    if (humans.length === 0) {
      this.active = false;
      return;
    }
    this.adapt(humans);
    this.wave++;

    if (this.scenario === Scenario.Zombies) {
      this.zombieWave(humans, ticks);
    } else {
      this.pandemicWave(humans, ticks);
    }
    this.relief(humans);
  }

  // ── Adaptive difficulty ──────────────────────────────────────────────────

  // Looks at how the humans did since the last wave. Gained ground with nobody
  // lost: they can take more. Lost ground or a player: ease off.
  private adapt(humans: Player[]): void {
    const land = Math.max(1, this.mg.numLandTiles());
    let tiles = 0;
    for (const h of humans) tiles += h.numTilesOwned();
    const share = Math.floor((tiles * 1000) / land);
    const alive = humans.length;

    if (this.mg.config().scenarioAdaptive() && this.lastHumanShare >= 0) {
      const lostPlayer = alive < this.lastHumansAlive;
      // "Gained" means at least a tenth more land than last time.
      const gained = share * 10 >= this.lastHumanShare * 11;
      const lost = share < this.lastHumanShare;
      if (lostPlayer || lost) {
        this.intensity -= Math.floor(
          (this.baseIntensity * SCENARIO_ADAPT_DOWN_PERCENT) / 100,
        );
      } else if (gained) {
        this.intensity += Math.floor(
          (this.baseIntensity * SCENARIO_ADAPT_UP_PERCENT) / 100,
        );
      }
      this.intensity = Math.max(
        SCENARIO_INTENSITY_MIN_PERCENT,
        Math.min(SCENARIO_INTENSITY_MAX_PERCENT, this.intensity),
      );
    }
    this.lastHumanShare = share;
    this.lastHumansAlive = alive;
  }

  // ── Zombies ──────────────────────────────────────────────────────────────

  private zombieWave(humans: Player[], ticks: number): void {
    const hordes = this.livingHordes();
    // Every horde still standing swells.
    const reinforce = this.scaled(HORDE_REINFORCE_TROOPS) * this.wave;
    for (const horde of hordes) horde.addTroops(reinforce);

    // New hordes rise: one per human, more as the intensity climbs.
    const wanted = Math.max(
      1,
      Math.floor((humans.length * this.intensity) / 100),
    );
    const room = Math.max(0, HORDE_CAP - hordes.length);
    const count = Math.min(wanted, room);
    for (let i = 0; i < count; i++) {
      this.spawnHorde(
        `Zombies ${this.wave}-${i + 1}`,
        this.scaled(HORDE_START_TROOPS) * this.wave,
      );
    }

    this.mg.displayMessage(
      "events_display.scenario_zombie_wave",
      MessageType.NAVAL_INVASION_INBOUND,
      null,
      undefined,
      { wave: this.wave, hordes: count },
    );

    // From the third wave on, the dead overrun something the humans built.
    if (this.wave >= 3) this.knockOutStructure(humans, ticks);
  }

  // ── Pandemic ─────────────────────────────────────────────────────────────

  private pandemicWave(humans: Player[], ticks: number): void {
    // The sealed-off world: infected zones are seeded once, across the map.
    if (this.wave === 1) {
      const zones = Math.min(HORDE_CAP, 6 + humans.length * 3);
      for (let i = 0; i < zones; i++) {
        this.spawnHorde(`Infected ${i + 1}`, this.scaled(HORDE_START_TROOPS));
      }
    }

    // An outbreak costs lives in proportion to how much of the world is still
    // infected — win land back and it loses its teeth.
    const land = Math.max(1, this.mg.numLandTiles());
    let infectedTiles = 0;
    for (const zone of this.livingHordes()) {
      infectedTiles += zone.numTilesOwned();
      zone.addTroops(this.scaled(HORDE_REINFORCE_TROOPS));
    }
    const infectedPermille = Math.floor((infectedTiles * 1000) / land);
    // 12% at full intensity on a fully infected map; capped at 40%.
    const lossPermille = Math.min(
      400,
      Math.floor(
        (OUTBREAK_TROOP_LOSS_PERCENT * 10 * this.intensity * infectedPermille) /
          (100 * 1000),
      ) + (infectedPermille > 0 ? 10 : 0),
    );
    if (lossPermille > 0) {
      for (const h of humans) {
        h.removeTroops(Math.floor((h.troops() * lossPermille) / 1000));
      }
    }
    this.mg.displayMessage(
      "events_display.scenario_outbreak",
      MessageType.NUKE_DETONATED,
      null,
      undefined,
      {
        loss: Math.floor(lossPermille / 10),
        infected: Math.floor(infectedPermille / 10),
      },
    );

    // Quarantine: every other outbreak shuts one structure for a while.
    if (this.wave % 2 === 0) this.knockOutStructure(humans, ticks);
  }

  // ── Shared pieces ────────────────────────────────────────────────────────

  private scaled(amount: number): number {
    return Math.floor((amount * this.intensity) / 100);
  }

  private humans(): Player[] {
    return this.mg
      .players()
      .filter((p) => p.type() === PlayerType.Human && p.isAlive());
  }

  private livingHordes(): Player[] {
    const hordes: Player[] = [];
    for (const id of this.hordeIDs) {
      if (!this.mg.hasPlayer(id)) continue;
      const p = this.mg.player(id);
      if (p.isAlive()) hordes.push(p);
    }
    return hordes;
  }

  // A horde is a bot player that appears on free land; the extra troops arrive
  // a moment later, once it has spawned.
  private spawnHorde(name: string, troops: number): void {
    const id = this.random.nextID();
    this.hordeIDs.push(id);
    this.mg.addExecution(
      new SpawnExecution(
        this.gameID,
        new PlayerInfo(name, PlayerType.Bot, null, id),
      ),
      new HordeTroopsExecution(id, troops, (t) => this.joinExistingHorde(t)),
    );
  }

  private joinExistingHorde(troops: number): void {
    const hordes = this.livingHordes();
    if (hordes.length === 0) return;
    hordes[this.random.nextInt(0, hordes.length)].addTroops(troops);
  }

  private knockOutStructure(humans: Player[], ticks: number): void {
    const candidates: Unit[] = [];
    for (const h of humans) {
      for (const u of h.units()) {
        if (
          Structures.has(u.type()) &&
          u.isActive() &&
          !u.isUnderConstruction() &&
          !u.isDisabled()
        ) {
          candidates.push(u);
        }
      }
    }
    if (candidates.length === 0) return;
    const victim = candidates[this.random.nextInt(0, candidates.length)];
    victim.disableUntil(ticks + STRUCTURE_OUTAGE_TICKS);
    this.mg.displayMessage(
      "events_display.scenario_structure_lost",
      MessageType.UNIT_DESTROYED,
      victim.owner().id(),
      undefined,
      { unit: victim.type() },
    );
  }

  // The weakest human gets a relief shipment, so nobody is out of the game
  // while the rest of the team carries on.
  private relief(humans: Player[]): void {
    if (humans.length < 2) return;
    let weakest = humans[0];
    for (const h of humans) {
      if (h.numTilesOwned() < weakest.numTilesOwned()) weakest = h;
    }
    const gold = BigInt(this.scaled(RELIEF_GOLD));
    weakest.addGold(gold);
    this.mg.displayMessage(
      "events_display.scenario_relief",
      MessageType.DONATION_RECEIVED,
      weakest.id(),
      gold,
    );
  }
}

// Hands a freshly spawned horde its troops. Waits for the spawn to land (it
// runs in a later tick) and gives up if the map had no room for it.
class HordeTroopsExecution implements Execution {
  private mg: Game;
  private active = true;
  private waited = 0;

  constructor(
    private readonly playerID: string,
    private readonly troops: number,
    private readonly fallback: (troops: number) => void,
  ) {}

  init(mg: Game, _ticks: number): void {
    this.mg = mg;
  }

  tick(_ticks: number): void {
    this.waited++;
    if (this.mg.hasPlayer(this.playerID)) {
      const p = this.mg.player(this.playerID);
      if (p.hasSpawned()) {
        p.addTroops(this.troops);
        this.active = false;
        return;
      }
    }
    if (this.waited > 20) {
      // No free land left for a new horde: its numbers join one that exists.
      this.active = false;
      this.fallback(this.troops);
    }
  }

  isActive(): boolean {
    return this.active;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }
}
