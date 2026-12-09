import {
  ColoredTeams,
  Difficulty,
  Execution,
  Game,
  GameMode,
  HumansVsNations,
  MessageType,
  Player,
  PlayerInfo,
  PlayerType,
  Structures,
  Unit,
} from "../game/Game";
import { TileRef } from "../game/GameMap";
import {
  HOLY_EMPIRE_NAME,
  Scenario,
  SCENARIO_ADAPT_DOWN_PERCENT,
  SCENARIO_ADAPT_UP_PERCENT,
  SCENARIO_FIRST_WAVE_DELAY_TICKS,
  SCENARIO_INFECTION_INTERVAL_TICKS,
  SCENARIO_INTENSITY_MAX_PERCENT,
  SCENARIO_INTENSITY_MIN_PERCENT,
  SCENARIO_WAVE_INTERVAL_TICKS,
} from "../game/Scenario";
import { PseudoRandom } from "../PseudoRandom";
import { GameID } from "../Schemas";
import { simpleHash } from "../Util";
import { AttackExecution } from "./AttackExecution";
import { PlayerExecution } from "./PlayerExecution";

const BASE_INTENSITY: Record<Difficulty, number> = {
  [Difficulty.Easy]: 60,
  [Difficulty.Medium]: 100,
  [Difficulty.Hard]: 150,
  [Difficulty.Impossible]: 220,
};

// ── Hordes and infected zones ──────────────────────────────────────────────
// A horde's size is measured against the players it hunts: a fresh one starts
// with this share of the average human's troops at 100% intensity, and every
// living horde is reinforced by the second share each wave. Fixed numbers
// either flattened a player in the first minute or meant nothing later on.
const HORDE_START_PERCENT = 70;
const HORDE_REINFORCE_PERCENT = 25;
// ...but never less than this, so an early horde is still a horde.
const HORDE_MIN_TROOPS = 6_000;
// A horde's own growth, as a share of the intensity. Below 100 on purpose: it
// has no cities to feed and should live off what the waves bring.
const HORDE_GROWTH_PERCENT = 60;
// It rises this far from a player's capital (tiles), close enough to matter.
const HORDE_RISE_MIN_DIST = 20;
const HORDE_RISE_MAX_DIST = 70;
// Hordes alive at once, so a long game does not drown in players.
const HORDE_CAP = 24;
// Land a horde rises on, and what an outbreak inside a player's land takes.
const HORDE_SPAWN_RADIUS = 5;
const OUTBREAK_RADIUS = 4;
// Candidate tiles looked at when choosing where a horde rises; the one
// nearest a human wins, so the dead come up where the living are.
const HORDE_SPAWN_SAMPLES = 60;
// A horde thinks this often, and throws this share of its troops at a target.
const HORDE_THINK_TICKS = 20;
const HORDE_ATTACK_PERCENT = 55;
// Over empty land it only drifts: a small share, and not on every thought.
// Left to spread freely it outgrew every player before they had a city.
const HORDE_DRIFT_PERCENT = 12;
const HORDE_DRIFT_EVERY = 3;
// Border tiles a horde takes from one human per infection pulse at 100%.
const INFECTION_TILES_PER_PULSE = 2;
// Border tiles scanned per horde and pulse; bounds the cost on huge borders.
const INFECTION_SCAN_LIMIT = 600;

// How long an overrun / quarantined / interdicted structure stays out of action.
const STRUCTURE_OUTAGE_TICKS = 900;
// Relief gold for the weakest human each wave, per 100% intensity.
const RELIEF_GOLD = 150_000;

// ── Holy empire ────────────────────────────────────────────────────────────
// Land the empire is granted around its capital: a base radius plus more per
// human it faces.
const EMPIRE_RADIUS_BASE = 35;
const EMPIRE_RADIUS_PER_HUMAN = 10;
const EMPIRE_RADIUS_MAX = 90;
const EMPIRE_START_TROOPS = 250_000;
const EMPIRE_START_GOLD = 5_000_000;
// Its growth and income: a base plus more per human, scaled by intensity.
const EMPIRE_BOOST_BASE = 130;
const EMPIRE_BOOST_PER_HUMAN = 35;
// Knights that ride out with each crusade at 100% intensity (times the wave).
const KNIGHTS_PER_CRUSADE = 60_000;

/**
 * Runs a scenario: brings its enemy onto the map, has it act, and lets things
 * happen to the players. With a game director running it also watches how
 * the humans are doing and turns its own pressure up or down to match.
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
  private nextInfectionAt = -1;
  private intensity = 100;
  private baseIntensity = 100;
  // Humans' land (permille of the map) and head count at the last evaluation.
  private lastHumanShare = -1;
  private lastHumansAlive = -1;
  private readonly hordeIDs = new Set<string>();
  // People each human lost to the infection since the last wave report.
  private readonly zombified = new Map<string, number>();
  private empireReady = false;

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

  isHorde(player: Player): boolean {
    return this.hordeIDs.has(player.id());
  }

  tick(ticks: number): void {
    if (this.nextWaveAt < 0) {
      this.nextWaveAt = ticks + SCENARIO_FIRST_WAVE_DELAY_TICKS;
      this.nextInfectionAt = ticks + SCENARIO_FIRST_WAVE_DELAY_TICKS;
      this.announce(
        `events_display.scenario_intro_${this.scenario.toLowerCase()}`,
      );
      return;
    }

    if (this.scenario === Scenario.HolyEmpire && !this.empireReady) {
      this.raiseEmpire();
    }

    if (
      this.scenario !== Scenario.HolyEmpire &&
      ticks >= this.nextInfectionAt
    ) {
      this.nextInfectionAt = ticks + SCENARIO_INFECTION_INTERVAL_TICKS;
      this.spreadInfection();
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

    switch (this.scenario) {
      case Scenario.Zombies:
        this.zombieWave(humans, ticks);
        break;
      case Scenario.Pandemic:
        this.pandemicWave(humans, ticks);
        break;
      case Scenario.HolyEmpire:
        this.crusade(humans, ticks);
        break;
    }
    this.reportZombified();
    this.relief(humans);
  }

  // ── Adaptive pressure ────────────────────────────────────────────────────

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
    const reinforce = this.hordeTroops(humans, HORDE_REINFORCE_PERCENT);
    for (const horde of hordes) horde.addTroops(reinforce);

    // New hordes rise: one per human, more as the intensity climbs.
    const wanted = Math.max(
      1,
      Math.floor((humans.length * this.intensity) / 100),
    );
    const room = Math.max(0, HORDE_CAP - hordes.length);
    let risen = 0;
    for (let i = 0; i < Math.min(wanted, room); i++) {
      const troops = this.hordeTroops(humans, HORDE_START_PERCENT);
      const horde =
        this.riseOnFreeLand(
          `Zombies ${this.wave}-${i + 1}`,
          troops,
          humans,
          true,
        ) ??
        // No free land left: the dead rise inside the strongest player's
        // own borders instead.
        this.breakOutInside(
          `Zombies ${this.wave}-${i + 1}`,
          troops,
          this.strongest(humans),
          true,
        );
      if (horde !== null) risen++;
    }

    this.mg.displayMessage(
      "events_display.scenario_zombie_wave",
      MessageType.NAVAL_INVASION_INBOUND,
      null,
      undefined,
      { wave: this.wave, hordes: risen },
    );

    // From the third wave on, the dead overrun something the humans built.
    if (this.wave >= 3) {
      this.knockOutStructure(
        humans,
        ticks,
        "events_display.scenario_structure_lost",
      );
    }
  }

  // ── Pandemic ─────────────────────────────────────────────────────────────

  private pandemicWave(humans: Player[], ticks: number): void {
    // The sealed-off world: infected zones are seeded once, across the map.
    if (this.wave === 1) {
      const zones = Math.min(HORDE_CAP, 6 + humans.length * 3);
      for (let i = 0; i < zones; i++) {
        this.riseOnFreeLand(
          `Infected ${i + 1}`,
          this.hordeTroops(humans, HORDE_START_PERCENT),
          humans,
          false,
        );
      }
    }
    for (const zone of this.livingHordes()) {
      zone.addTroops(this.hordeTroops(humans, HORDE_REINFORCE_PERCENT));
    }

    // From the second wave on the infection breaks out INSIDE a player's
    // land: a new infected pocket behind their own lines. It hits the
    // strongest player; with a full roster of zones nothing new appears.
    let victim: Player | null = null;
    if (this.wave >= 2 && this.livingHordes().length < HORDE_CAP) {
      victim = this.strongest(humans);
      const pocket = this.breakOutInside(
        `Infected ${this.wave}-${this.hordeIDs.size + 1}`,
        this.hordeTroops(humans, HORDE_START_PERCENT),
        victim,
        false,
      );
      if (pocket === null) victim = null;
    }

    const land = Math.max(1, this.mg.numLandTiles());
    let infectedTiles = 0;
    for (const zone of this.livingHordes()) {
      infectedTiles += zone.numTilesOwned();
    }
    this.mg.displayMessage(
      victim === null
        ? "events_display.scenario_pandemic_status"
        : "events_display.scenario_outbreak",
      MessageType.NUKE_DETONATED,
      null,
      undefined,
      {
        infected: Math.floor((infectedTiles * 100) / land),
        name: victim?.displayName() ?? "",
      },
    );

    // Quarantine: every other wave shuts one structure for a while.
    if (this.wave % 2 === 0) {
      this.knockOutStructure(
        humans,
        ticks,
        "events_display.scenario_structure_lost",
      );
    }
  }

  // ── Holy empire ──────────────────────────────────────────────────────────

  private empire(): Player | null {
    for (const p of this.mg.players()) {
      if (p.type() === PlayerType.Nation && p.name() === HOLY_EMPIRE_NAME) {
        return p.isAlive() ? p : null;
      }
    }
    return null;
  }

  // Once the empire has spawned: hand it its realm, its army and its treasury.
  private raiseEmpire(): void {
    const empire = this.empire();
    if (empire === null || !empire.hasSpawned()) return;
    const capital = empire.spawnTile();
    if (capital === undefined) return;
    this.empireReady = true;

    const humans = this.humans().length;
    const radius = Math.min(
      EMPIRE_RADIUS_MAX,
      EMPIRE_RADIUS_BASE + EMPIRE_RADIUS_PER_HUMAN * humans,
    );
    this.claimDisc(empire, capital, radius, false);
    empire.addTroops(this.scaled(EMPIRE_START_TROOPS) * Math.max(1, humans));
    empire.addGold(
      BigInt(this.scaled(EMPIRE_START_GOLD)) * BigInt(Math.max(1, humans)),
    );
    this.strengthenEmpire(empire, humans);
    // An army drilled for war and cities built for it.
    empire.setBudget({ housing: 30, military: 30, trade: 0 });
  }

  // The more humans it faces, the stronger it grows.
  private strengthenEmpire(empire: Player, humans: number): void {
    const boost = this.scaled(
      EMPIRE_BOOST_BASE + EMPIRE_BOOST_PER_HUMAN * Math.max(1, humans),
    );
    empire.setBoost("troops", boost);
    empire.setBoost("gold", boost);
  }

  private crusade(humans: Player[], ticks: number): void {
    const empire = this.empire();
    if (empire === null) {
      if (this.empireReady) {
        this.announce("events_display.scenario_empire_fallen");
        this.active = false;
      }
      return;
    }
    // Without a director the boost follows the head count; with one, the
    // director owns it and this would only fight it.
    if (this.mg.config().director() === null) {
      this.strengthenEmpire(empire, humans.length);
    }
    for (const h of humans) {
      if (!empire.isFriendly(h)) empire.updateRelation(h, -200);
    }

    // The order of knights rides out against the strongest player in reach.
    const knights = this.scaled(KNIGHTS_PER_CRUSADE) * this.wave;
    empire.addTroops(knights);
    let target: Player | null = null;
    for (const h of humans) {
      if (empire.isFriendly(h) || !empire.sharesBorderWith(h)) continue;
      if (target === null || h.numTilesOwned() > target.numTilesOwned()) {
        target = h;
      }
    }
    if (target !== null) {
      this.mg.addExecution(new AttackExecution(knights, empire, target.id()));
    }
    this.mg.displayMessage(
      target === null
        ? "events_display.scenario_knights_muster"
        : "events_display.scenario_crusade",
      MessageType.NAVAL_INVASION_INBOUND,
      null,
      undefined,
      { wave: this.wave, name: target?.displayName() ?? "" },
    );

    // Interdict: every third crusade the church shuts something down.
    if (this.wave % 3 === 0) {
      this.knockOutStructure(
        humans,
        ticks,
        "events_display.scenario_interdict",
      );
    }
  }

  // ── Infection ────────────────────────────────────────────────────────────

  // The infection creeps: each horde takes a few tiles off every human it
  // touches, and the people living there turn — they leave the human's army
  // and join the horde.
  private spreadInfection(): void {
    const perPulse = Math.max(
      1,
      Math.floor((INFECTION_TILES_PER_PULSE * this.intensity) / 100),
    );
    for (const horde of this.livingHordes()) {
      const taken = new Map<Player, TileRef[]>();
      let scanned = 0;
      for (const border of horde.borderTiles()) {
        if (++scanned > INFECTION_SCAN_LIMIT) break;
        this.mg.forEachNeighbor(border, (t) => {
          if (!this.mg.isLand(t) || !this.mg.hasOwner(t)) return;
          const owner = this.mg.owner(t);
          if (!owner.isPlayer() || owner.type() !== PlayerType.Human) return;
          let list = taken.get(owner);
          if (list === undefined) {
            list = [];
            taken.set(owner, list);
          }
          if (list.length < perPulse && !list.includes(t)) list.push(t);
        });
      }
      for (const [human, tiles] of taken) {
        if (!human.isAlive() || horde.isFriendly(human)) continue;
        // The people on those tiles: the human's troops spread over his land.
        const perTile = Math.floor(
          human.troops() / Math.max(1, human.numTilesOwned()),
        );
        let turned = 0;
        for (const t of tiles) {
          // The scan is a snapshot; skip what changed hands since.
          if (this.mg.owner(t) !== human) continue;
          // Never the last tile: the infection does not finish a player off.
          if (human.numTilesOwned() <= 1) break;
          horde.conquer(t);
          turned += perTile;
        }
        if (turned > 0) {
          human.removeTroops(turned);
          horde.addTroops(turned);
          this.zombified.set(
            human.id(),
            (this.zombified.get(human.id()) ?? 0) + turned,
          );
        }
      }
    }
  }

  // One line per wave instead of one per pulse.
  private reportZombified(): void {
    for (const [id, count] of this.zombified) {
      if (count <= 0 || !this.mg.hasPlayer(id)) continue;
      this.mg.displayMessage(
        this.scenario === Scenario.Pandemic
          ? "events_display.scenario_infected_people"
          : "events_display.scenario_zombified",
        MessageType.UNIT_DESTROYED,
        id,
        undefined,
        { count },
      );
    }
    this.zombified.clear();
  }

  // ── Bringing a horde onto the map ────────────────────────────────────────

  // A horde on free land, as close to a human as a handful of samples gets.
  private riseOnFreeLand(
    name: string,
    troops: number,
    humans: Player[],
    aggressive: boolean,
  ): Player | null {
    const width = this.mg.width();
    const height = this.mg.height();

    // First choice: a ring around one of the players' capitals.
    const homes: TileRef[] = [];
    for (const h of humans) {
      const home = h.spawnTile();
      if (home !== undefined) homes.push(home);
    }
    if (homes.length > 0) {
      for (let i = 0; i < HORDE_SPAWN_SAMPLES; i++) {
        const home = homes[this.random.nextInt(0, homes.length)];
        const dx = this.random.nextInt(
          -HORDE_RISE_MAX_DIST,
          HORDE_RISE_MAX_DIST,
        );
        const dy = this.random.nextInt(
          -HORDE_RISE_MAX_DIST,
          HORDE_RISE_MAX_DIST,
        );
        if (dx * dx + dy * dy < HORDE_RISE_MIN_DIST * HORDE_RISE_MIN_DIST) {
          continue;
        }
        const x = this.mg.x(home) + dx;
        const y = this.mg.y(home) + dy;
        if (!this.mg.isValidCoord(x, y)) continue;
        const tile = this.mg.ref(x, y);
        if (!this.isFree(tile)) continue;
        return this.createHorde(
          name,
          troops,
          tile,
          HORDE_SPAWN_RADIUS,
          false,
          aggressive,
        );
      }
    }

    // Otherwise anywhere free, as near a player as a handful of samples gets.
    let best: TileRef | null = null;
    let bestDist = Number.MAX_SAFE_INTEGER;
    for (let i = 0; i < HORDE_SPAWN_SAMPLES; i++) {
      const tile = this.mg.ref(
        this.random.nextInt(0, width),
        this.random.nextInt(0, height),
      );
      if (!this.isFree(tile)) continue;
      let dist = Number.MAX_SAFE_INTEGER;
      for (const h of humans) {
        const home = h.spawnTile();
        if (home === undefined) continue;
        const d = this.mg.euclideanDistSquared(tile, home);
        if (d < dist) dist = d;
      }
      // Near, but not on top of them: keep a little distance from a capital.
      if (dist < 15 * 15) continue;
      if (best === null || dist < bestDist) {
        bestDist = dist;
        best = tile;
      }
    }
    if (best === null) return null;
    return this.createHorde(
      name,
      troops,
      best,
      HORDE_SPAWN_RADIUS,
      false,
      aggressive,
    );
  }

  // A horde in the middle of a human's land, taking the ground under it.
  private breakOutInside(
    name: string,
    troops: number,
    victim: Player,
    aggressive: boolean,
  ): Player | null {
    const count = victim.numTilesOwned();
    if (count < 200) return null; // too small to lose a pocket
    const index = this.random.nextInt(0, count);
    let center: TileRef | null = null;
    let i = 0;
    for (const t of victim.tiles()) {
      if (i++ === index) {
        center = t;
        break;
      }
    }
    if (center === null) return null;
    return this.createHorde(
      name,
      troops,
      center,
      OUTBREAK_RADIUS,
      true,
      aggressive,
    );
  }

  private createHorde(
    name: string,
    troops: number,
    center: TileRef,
    radius: number,
    takeFromHumans: boolean,
    aggressive: boolean,
  ): Player | null {
    const id = this.random.nextID();
    // A nation by type, though it runs its own mind (HordeExecution): a tribe
    // may only hold a third of the troops a nation can, which left the hordes
    // too thin to worry anyone.
    // In a team game the dead join the enemy side — never a human team.
    const { gameMode, playerTeams } = this.mg.config().gameConfig();
    const team =
      gameMode !== GameMode.Team
        ? null
        : playerTeams === HumansVsNations
          ? ColoredTeams.Nations
          : ColoredTeams.Bot;
    const horde = this.mg.addPlayer(
      new PlayerInfo(name, PlayerType.Nation, null, id),
      team,
    );
    if (this.claimDisc(horde, center, radius, takeFromHumans) === 0) {
      return null;
    }
    this.hordeIDs.add(id);
    horde.setSpawnTile(center);
    horde.addTroops(troops);
    horde.setBoost(
      "troops",
      Math.floor((this.intensity * HORDE_GROWTH_PERCENT) / 100),
    );
    this.mg.addExecution(
      new PlayerExecution(horde),
      new HordeExecution(horde, this, aggressive),
    );
    return horde;
  }

  // Gives `player` every tile within `radius` of `center` that is free — or,
  // with `takeFromHumans`, that a human holds. Returns how many it got.
  private claimDisc(
    player: Player,
    center: TileRef,
    radius: number,
    takeFromHumans: boolean,
  ): number {
    const cx = this.mg.x(center);
    const cy = this.mg.y(center);
    let claimed = 0;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy > radius * radius) continue;
        const x = cx + dx;
        const y = cy + dy;
        if (!this.mg.isValidCoord(x, y)) continue;
        const tile = this.mg.ref(x, y);
        if (!this.mg.isLand(tile) || this.mg.isImpassable(tile)) continue;
        if (this.mg.hasOwner(tile)) {
          const owner = this.mg.owner(tile);
          if (
            !takeFromHumans ||
            !owner.isPlayer() ||
            owner.type() !== PlayerType.Human ||
            owner.numTilesOwned() <= 1
          ) {
            continue;
          }
        }
        player.conquer(tile);
        claimed++;
      }
    }
    return claimed;
  }

  private isFree(tile: TileRef): boolean {
    return (
      this.mg.isLand(tile) &&
      !this.mg.isImpassable(tile) &&
      !this.mg.hasOwner(tile)
    );
  }

  // ── Shared pieces ────────────────────────────────────────────────────────

  // Troops for a horde: a share of what the average human fields right now,
  // scaled by the intensity.
  private hordeTroops(humans: Player[], percent: number): number {
    let total = 0;
    for (const h of humans) total += h.troops();
    const average = Math.floor(total / Math.max(1, humans.length));
    return Math.max(
      HORDE_MIN_TROOPS,
      this.scaled(Math.floor((average * percent) / 100)),
    );
  }

  private scaled(amount: number): number {
    return Math.floor((amount * this.intensity) / 100);
  }

  private announce(key: string): void {
    this.mg.displayMessage(key, MessageType.CHAT, null);
  }

  private humans(): Player[] {
    return this.mg
      .players()
      .filter((p) => p.type() === PlayerType.Human && p.isAlive());
  }

  private strongest(humans: Player[]): Player {
    let best = humans[0];
    for (const h of humans) {
      if (h.numTilesOwned() > best.numTilesOwned()) best = h;
    }
    return best;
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

  private knockOutStructure(
    humans: Player[],
    ticks: number,
    messageKey: string,
  ): void {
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
      messageKey,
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

/**
 * A horde's mind. Tribes wander into whatever is next to them; a horde wants
 * the living. Every couple of seconds it looks at who it touches and throws
 * most of what it has at a human — then at anyone else who is not a horde —
 * and only spreads over empty land when nobody is in reach.
 *
 * A passive horde (an infected zone) never marches: it holds its ground and
 * leaves the spreading to the infection.
 */
export class HordeExecution implements Execution {
  private mg: Game;
  private active = true;
  private readonly offset: number;
  private thoughts = 0;

  constructor(
    private readonly horde: Player,
    private readonly scenario: ScenarioExecution,
    private readonly aggressive: boolean,
  ) {
    this.offset = simpleHash(horde.id()) % HORDE_THINK_TICKS;
  }

  init(mg: Game, _ticks: number): void {
    this.mg = mg;
  }

  isActive(): boolean {
    return this.active;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  tick(ticks: number): void {
    if (!this.horde.isAlive()) {
      this.active = false;
      return;
    }
    if (!this.aggressive) return;
    if (ticks % HORDE_THINK_TICKS !== this.offset) return;

    // In an object: assignments inside the neighbour callback are invisible
    // to the type checker on plain locals.
    const seen: { human: Player | null; other: Player | null; free: boolean } =
      { human: null, other: null, free: false };
    const self = this.horde.smallID();
    for (const border of this.horde.borderTiles()) {
      this.mg.forEachNeighbor(border, (t) => {
        if (!this.mg.isLand(t) || this.mg.isImpassable(t)) return;
        if (this.mg.ownerID(t) === self) return;
        if (!this.mg.hasOwner(t)) {
          if (!this.mg.hasFallout(t)) seen.free = true;
          return;
        }
        const owner = this.mg.owner(t);
        if (!owner.isPlayer() || this.scenario.isHorde(owner)) return;
        if (this.horde.isFriendly(owner)) return;
        if (owner.type() === PlayerType.Human) {
          // The weakest human in reach goes down first.
          if (seen.human === null || owner.troops() < seen.human.troops()) {
            seen.human = owner;
          }
        } else if (
          seen.other === null ||
          owner.troops() < seen.other.troops()
        ) {
          seen.other = owner;
        }
      });
    }

    const target: Player | null = seen.human ?? seen.other;
    if (target === null) {
      if (!seen.free) return;
      if (++this.thoughts % HORDE_DRIFT_EVERY !== 0) return;
    }
    const targetID =
      target === null ? this.mg.terraNullius().id() : target.id();
    // One attack per target at a time: reinforcing it every think would just
    // split the horde into dribbles.
    for (const attack of this.horde.outgoingAttacks()) {
      const t = attack.target();
      if ((t.isPlayer() ? t.id() : this.mg.terraNullius().id()) === targetID) {
        return;
      }
    }
    const troops = Math.floor(
      (this.horde.troops() *
        (target === null ? HORDE_DRIFT_PERCENT : HORDE_ATTACK_PERCENT)) /
        100,
    );
    if (troops < 100) return;
    this.mg.addExecution(new AttackExecution(troops, this.horde, targetID));
  }
}
