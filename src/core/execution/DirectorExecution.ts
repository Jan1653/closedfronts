import { Execution, Game, MessageType, Player, PlayerType } from "../game/Game";
import { PlayerExecution } from "./PlayerExecution";

export type DirectorMode = "adaptive" | "bastion";

// How often the director looks at the game (ticks; 10 = 1 second).
const EVAL_INTERVAL_TICKS = 300;

// ── Adaptive ──────────────────────────────────────────────────────────────
// Pressure is the opponents' growth and income in percent.
const ADAPTIVE_MIN = 60;
const ADAPTIVE_MAX = 250;
const ADAPTIVE_STEP_UP = 10;
const ADAPTIVE_STEP_DOWN = 15;

// ── Last Bastion ──────────────────────────────────────────────────────────
// Siege: the opponents come at full strength, and harder every minute, until
// EVERY human is down to a fraction of what they once held — or the time is
// up. The strong are hit first and hardest.
const SIEGE_OPPONENT_BOOST = 200;
const SIEGE_OPPONENT_BOOST_PER_MINUTE = 25;
const SIEGE_OPPONENT_BOOST_MAX = 400;
const SIEGE_MIN_TICKS = 1200; // nobody is "broken" before they held anything
const SIEGE_MAX_TICKS = 6000;
const SIEGE_BROKEN_PERCENT = 35; // of a human's own peak land
// During the siege a human above the team's average grows slower, down to
// this (percent). It is the strong who have to fall.
const SIEGE_STRONG_HUMAN_BOOST_MIN = 60;

// The last ground. A human is never driven below this: at the floor they are
// shielded — computer players cannot take their land, attacks already on the
// way are called off, and bombs do not strip it. Only the finale is for keeps.
const FLOOR_TILES = 80;
const FLOOR_PERCENT_OF_PEAK = 8;
const SHIELD_TICKS = 100; // renewed every tick while at the floor
// Should a human be wiped out anyway (a bomb, another human), they are put
// back on a patch around their capital.
const REVIVE_RADIUS = 5;
const REVIVE_TROOPS = 25_000;
const REVIVE_SHIELD_TICKS = 900;
// Stand: quiet help for the humans, steered toward a share of the map that
// climbs slowly, so the comeback is earned rather than handed over.
const STAND_TARGET_START = 250; // permille of the contested land
const STAND_TARGET_PER_MINUTE = 25;
const STAND_TARGET_MAX = 620;
const STAND_HUMAN_BOOST_MAX = 350;
const STAND_OPPONENT_BOOST_MIN = 60;
const STAND_OPPONENT_BOOST_MAX = 130;
// Finale: once the humans hold this much, the opponents throw in everything.
const FINALE_AT = 600;
const FINALE_LOST_AT = 450;
const FINALE_OPPONENT_BOOST = 180;
const FINALE_HUMAN_BOOST = 130;

type BastionPhase = "siege" | "stand" | "finale";

/**
 * The game director. It watches how the humans are doing against the
 * computer-run players and steers the latter — how fast they grow and whom
 * they turn on — so the game stays a fight for players of any strength.
 *
 * It only ever touches two things: a player's hidden growth/income handicap
 * (Player.setBoost) and how the computer players feel about a human
 * (updateRelation — they attack whoever they are hostile to). Integer maths
 * throughout: this runs on every client and must agree on all of them.
 */
export class DirectorExecution implements Execution {
  private mg: Game;
  private active = true;
  private nextEvalAt = -1;
  private startedAt = -1;

  // Adaptive
  private pressure = 100;
  private lastShare = -1;
  private lastHumansAlive = -1;

  // Bastion
  private phase: BastionPhase = "siege";
  private phaseStartedAt = -1;
  private announcedSiege = false;
  // Every human who was ever in the game, with the most land they held.
  private readonly peaks = new Map<string, number>();

  constructor(private readonly mode: DirectorMode) {}

  init(mg: Game, _ticks: number): void {
    this.mg = mg;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  isActive(): boolean {
    return this.active;
  }

  tick(ticks: number): void {
    if (this.startedAt < 0) {
      this.startedAt = ticks;
      this.phaseStartedAt = ticks;
      this.nextEvalAt = ticks + 50;
      return;
    }
    // Every tick, not just on evaluation: a player can go from a province to
    // nothing in a few seconds.
    if (this.mode === "bastion") this.guardLastGround(ticks);

    if (ticks < this.nextEvalAt) return;
    this.nextEvalAt = ticks + EVAL_INTERVAL_TICKS;

    const humans = this.alive(PlayerType.Human);
    const opponents = [
      ...this.alive(PlayerType.Nation),
      ...this.alive(PlayerType.Bot),
    ];
    if (humans.length === 0 || opponents.length === 0) {
      // Nobody left to steer, or nobody left to steer for: stand down.
      for (const p of [...humans, ...opponents]) this.setBoosts(p, 100);
      this.active = false;
      return;
    }

    let humanTiles = 0;
    for (const h of humans) humanTiles += h.numTilesOwned();
    let opponentTiles = 0;
    for (const o of opponents) opponentTiles += o.numTilesOwned();
    const share = Math.floor(
      (humanTiles * 1000) / Math.max(1, humanTiles + opponentTiles),
    );

    if (this.mode === "adaptive") {
      this.adaptive(humans, opponents, share);
    } else {
      this.bastion(humans, opponents, share, humanTiles, ticks);
    }
  }

  // ── Adaptive ────────────────────────────────────────────────────────────

  private adaptive(humans: Player[], opponents: Player[], share: number) {
    if (this.lastShare >= 0) {
      const lostPlayer = humans.length < this.lastHumansAlive;
      // "Clearly" means by more than 3% of what they had.
      const gained = share * 100 >= this.lastShare * 103;
      const lost = share * 100 <= this.lastShare * 97;
      if (lostPlayer || lost) this.pressure -= ADAPTIVE_STEP_DOWN;
      else if (gained) this.pressure += ADAPTIVE_STEP_UP;
      this.pressure = clamp(this.pressure, ADAPTIVE_MIN, ADAPTIVE_MAX);
    }
    this.lastShare = share;
    this.lastHumansAlive = humans.length;

    for (const o of opponents) this.setBoosts(o, this.pressure);
    // While the humans are on top, the computer players gang up on the
    // strongest of them and leave the weakest some room.
    if (this.pressure > 100) this.focus(humans, opponents, false);
  }

  // ── Last Bastion ────────────────────────────────────────────────────────

  private bastion(
    humans: Player[],
    opponents: Player[],
    share: number,
    humanTiles: number,
    ticks: number,
  ) {
    if (!this.announcedSiege) {
      this.announcedSiege = true;
      this.announce("events_display.bastion_siege");
    }
    const elapsed = ticks - this.phaseStartedAt;

    if (this.phase === "siege") {
      // Broken means broken for everyone: each human down to a fraction of
      // their own best, or already on their last ground.
      let allBroken = true;
      for (const h of humans) {
        const peak = this.peaks.get(h.id()) ?? h.numTilesOwned();
        const tiles = h.numTilesOwned();
        if (
          tiles * 100 > peak * SIEGE_BROKEN_PERCENT &&
          tiles > this.floorOf(h)
        ) {
          allBroken = false;
        }
      }
      const timeUp = elapsed >= SIEGE_MAX_TICKS;
      if ((allBroken && elapsed >= SIEGE_MIN_TICKS) || timeUp) {
        this.enter("stand", ticks);
        this.announce("events_display.bastion_stand");
      }
    } else if (this.phase === "stand") {
      if (share >= FINALE_AT) {
        this.enter("finale", ticks);
        this.announce("events_display.bastion_finale");
      }
    } else if (share <= FINALE_LOST_AT) {
      // The last battle is going badly: back to holding the line.
      this.enter("stand", ticks);
    }

    if (this.phase === "siege") {
      const opponentBoost = Math.min(
        SIEGE_OPPONENT_BOOST_MAX,
        SIEGE_OPPONENT_BOOST +
          Math.floor(elapsed / 600) * SIEGE_OPPONENT_BOOST_PER_MINUTE,
      );
      for (const o of opponents) this.setBoosts(o, opponentBoost);
      // The strong fall first: whoever holds more than the team's average
      // grows slower, the further ahead the slower.
      const average = Math.max(1, Math.floor(humanTiles / humans.length));
      for (const h of humans) {
        const ahead = Math.floor(
          ((h.numTilesOwned() - average) * 40) / average,
        );
        this.setBoosts(
          h,
          clamp(100 - Math.max(0, ahead), SIEGE_STRONG_HUMAN_BOOST_MIN, 100),
        );
      }
      this.focus(humans, opponents, true);
      return;
    }

    if (this.phase === "finale") {
      for (const o of opponents) this.setBoosts(o, FINALE_OPPONENT_BOOST);
      for (const h of humans) this.setBoosts(h, FINALE_HUMAN_BOOST);
      this.focus(humans, opponents, true);
      return;
    }

    // Stand. The target share creeps up with time; the further the humans
    // are below it, the more help they get and the less the opponents do.
    const minutes = Math.floor((ticks - this.phaseStartedAt) / 600);
    const target = Math.min(
      STAND_TARGET_MAX,
      STAND_TARGET_START + minutes * STAND_TARGET_PER_MINUTE,
    );
    const error = target - share; // permille; positive = humans behind
    const humanBoost = clamp(
      100 + Math.floor(error / 2),
      100,
      STAND_HUMAN_BOOST_MAX,
    );
    const opponentBoost = clamp(
      100 - Math.floor(error / 4),
      STAND_OPPONENT_BOOST_MIN,
      STAND_OPPONENT_BOOST_MAX,
    );
    for (const o of opponents) this.setBoosts(o, opponentBoost);

    // Each human gets help according to how they are doing within the team:
    // the one who is behind gets more, the one carrying it gets less.
    let total = 0;
    for (const h of humans) total += h.numTilesOwned();
    const average = Math.max(1, Math.floor(total / humans.length));
    for (const h of humans) {
      const behind = Math.floor(((average - h.numTilesOwned()) * 60) / average);
      this.setBoosts(
        h,
        clamp(humanBoost + clamp(behind, -40, 60), 100, STAND_HUMAN_BOOST_MAX),
      );
      // Someone hanging on by a thread gets fresh troops, so being overrun
      // early is a low point and not the end.
      const max = this.mg.config().maxTroops(h);
      if (h.troops() * 5 < max) h.addTroops(Math.floor(max / 4));
    }
    this.focus(humans, opponents, false);
  }

  // ── The last ground ─────────────────────────────────────────────────────

  private floorOf(human: Player): number {
    const peak = this.peaks.get(human.id()) ?? 0;
    return Math.max(
      FLOOR_TILES,
      Math.floor((peak * FLOOR_PERCENT_OF_PEAK) / 100),
    );
  }

  // Keeps every human in the game until the finale. Runs every tick.
  private guardLastGround(ticks: number) {
    for (const p of this.mg.allPlayers()) {
      if (p.type() !== PlayerType.Human) continue;
      const tiles = p.numTilesOwned();
      const known = this.peaks.get(p.id());
      if (known === undefined) {
        // Not on the map yet: nothing to guard, and not a casualty.
        if (tiles === 0) continue;
        this.peaks.set(p.id(), tiles);
      } else if (tiles > known) {
        this.peaks.set(p.id(), tiles);
      }
      if (this.phase === "finale") continue;

      if (tiles === 0) {
        this.revive(p, ticks);
        continue;
      }
      if (tiles <= this.floorOf(p)) {
        p.shieldUntil(ticks + SHIELD_TICKS);
        // Call off what is already marching on them.
        for (const attack of p.incomingAttacks()) {
          if (attack.attacker().type() !== PlayerType.Human) attack.delete();
        }
      }
    }
  }

  // Puts a wiped-out human back on a patch around their capital.
  private revive(human: Player, ticks: number) {
    const capital = human.spawnTile();
    if (capital === undefined) return;
    const cx = this.mg.x(capital);
    const cy = this.mg.y(capital);
    let claimed = 0;
    for (let dy = -REVIVE_RADIUS; dy <= REVIVE_RADIUS; dy++) {
      for (let dx = -REVIVE_RADIUS; dx <= REVIVE_RADIUS; dx++) {
        if (dx * dx + dy * dy > REVIVE_RADIUS * REVIVE_RADIUS) continue;
        const x = cx + dx;
        const y = cy + dy;
        if (!this.mg.isValidCoord(x, y)) continue;
        const tile = this.mg.ref(x, y);
        if (!this.mg.isLand(tile) || this.mg.isImpassable(tile)) continue;
        // Never from another human: this is not a way to steal a teammate's
        // capital.
        const owner = this.mg.owner(tile);
        if (owner.isPlayer() && owner.type() === PlayerType.Human) continue;
        human.conquer(tile);
        claimed++;
      }
    }
    if (claimed === 0) return;
    human.addTroops(REVIVE_TROOPS);
    human.shieldUntil(ticks + REVIVE_SHIELD_TICKS);
    // Their PlayerExecution may already have wound them down; if so they
    // need a new one, or they would never grow again.
    if (human.deathHandled()) {
      human.setDeathHandled(false);
      this.mg.addExecution(new PlayerExecution(human));
    }
  }

  private enter(phase: BastionPhase, ticks: number) {
    this.phase = phase;
    this.phaseStartedAt = ticks;
  }

  // ── Shared ──────────────────────────────────────────────────────────────

  // Turns the computer players on the humans. With `everyone` they are
  // hostile to all of them; otherwise to the strongest human only, while the
  // weakest is left alone (when there is more than one).
  private focus(humans: Player[], opponents: Player[], everyone: boolean) {
    let strongest = humans[0];
    let weakest = humans[0];
    for (const h of humans) {
      if (h.numTilesOwned() > strongest.numTilesOwned()) strongest = h;
      if (h.numTilesOwned() < weakest.numTilesOwned()) weakest = h;
    }
    for (const o of opponents) {
      for (const h of humans) {
        if (o.isFriendly(h)) continue;
        if (everyone || h === strongest) {
          o.updateRelation(h, -200);
        } else if (h === weakest && humans.length > 1) {
          o.updateRelation(h, 40);
        }
      }
    }
  }

  private setBoosts(player: Player, percent: number) {
    player.setBoost("troops", percent);
    player.setBoost("gold", percent);
  }

  private alive(type: PlayerType): Player[] {
    return this.mg.players().filter((p) => p.type() === type && p.isAlive());
  }

  private announce(key: string) {
    this.mg.displayMessage(key, MessageType.CHAT, null);
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
