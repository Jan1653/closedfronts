import { Execution, Game, MessageType, Player, PlayerType } from "../game/Game";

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
// Siege: the opponents come at full strength until the humans have lost most
// of what they held, someone is knocked out, or the time is up.
const SIEGE_OPPONENT_BOOST = 200;
const SIEGE_MAX_TICKS = 4800;
const SIEGE_BROKEN_PERCENT = 45; // of the humans' peak land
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
  private peakHumanTiles = 0;
  private startHumans = -1;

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
    if (this.startHumans < 0) {
      this.startHumans = humans.length;
      this.announce("events_display.bastion_siege");
    }
    if (humanTiles > this.peakHumanTiles) this.peakHumanTiles = humanTiles;

    if (this.phase === "siege") {
      const broken =
        humanTiles * 100 <= this.peakHumanTiles * SIEGE_BROKEN_PERCENT;
      const lostPlayer = humans.length < this.startHumans;
      const timeUp = ticks - this.phaseStartedAt >= SIEGE_MAX_TICKS;
      if (broken || lostPlayer || timeUp) {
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
      for (const o of opponents) this.setBoosts(o, SIEGE_OPPONENT_BOOST);
      for (const h of humans) this.setBoosts(h, 100);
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
