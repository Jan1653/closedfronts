import { ScenarioExecution } from "../src/core/execution/ScenarioExecution";
import {
  Difficulty,
  Game,
  GameStyle,
  Player,
  PlayerInfo,
  PlayerType,
} from "../src/core/game/Game";
import { TileRef } from "../src/core/game/GameMap";
import {
  HOLY_EMPIRE_NAME,
  Scenario,
  SCENARIO_FIRST_WAVE_DELAY_TICKS,
} from "../src/core/game/Scenario";
import { setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

function landTiles(game: Game): TileRef[] {
  const tiles: TileRef[] = [];
  for (let y = 0; y < game.height(); y++) {
    for (let x = 0; x < game.width(); x++) {
      const t = game.ref(x, y);
      if (game.isLand(t) && !game.isImpassable(t)) tiles.push(t);
    }
  }
  return tiles;
}

async function start(
  scenario: Scenario,
  config = {},
  humanTiles = 1,
  map = "half_land_half_ocean",
): Promise<{ game: Game; p: Player; exec: ScenarioExecution }> {
  const game = await setup(
    map,
    { scenario, difficulty: Difficulty.Medium, ...config },
    [new PlayerInfo("p", PlayerType.Human, "client01", "p_id")],
  );
  const p = game.player("p_id");
  const land = landTiles(game);
  for (let i = 0; i < humanTiles; i++) p.conquer(land[i]);
  p.setSpawnTile(land[0]);
  const exec = new ScenarioExecution("game0001", scenario);
  game.addExecution(exec);
  return { game, p, exec };
}

const hordes = (game: Game, prefix: string) =>
  game
    .allPlayers()
    .filter(
      (pl) => pl.type() === PlayerType.Nation && pl.name().startsWith(prefix),
    );

describe("scenarios", () => {
  test("config: off by default, off in the OpenFront ruleset", async () => {
    const plain = await setup("half_land_half_ocean", {}, []);
    expect(plain.config().scenario()).toBeNull();
    const styled = await setup(
      "half_land_half_ocean",
      { scenario: Scenario.Zombies, gameStyle: GameStyle.OpenFront },
      [],
    );
    expect(styled.config().scenario()).toBeNull();
  });

  test("a scenario plays without the usual tribes", async () => {
    const game = await setup(
      "half_land_half_ocean",
      { scenario: Scenario.Zombies, bots: 50 },
      [],
    );
    expect(game.config().bots()).toBe(0);
  });

  test("zombies: a horde rises with the first wave, with land and troops", async () => {
    const { game, exec } = await start(Scenario.Zombies);
    executeTicks(game, SCENARIO_FIRST_WAVE_DELAY_TICKS - 10);
    expect(hordes(game, "Zombies")).toHaveLength(0);
    executeTicks(game, 60);
    const first = hordes(game, "Zombies");
    expect(first).toHaveLength(1);
    expect(first[0].numTilesOwned()).toBeGreaterThan(0);
    expect(first[0].troops()).toBeGreaterThan(0);
    expect(exec.isHorde(first[0])).toBe(true);
  });

  test("zombies: the infection takes border tiles and turns the people on them", async () => {
    const { game, p, exec } = await start(Scenario.Zombies, {}, 400, "plains");
    p.addTroops(200_000);
    executeTicks(game, 2);
    // Put a horde right on the human's border.
    const mine = new Set(p.tiles());
    let edge: TileRef | null = null;
    for (const t of landTiles(game)) {
      if (mine.has(t) || game.hasOwner(t)) continue;
      if (game.neighbors(t).some((n) => mine.has(n))) {
        edge = t;
        break;
      }
    }
    expect(edge).not.toBeNull();
    const horde: Player = (exec as any).createHorde(
      "Zombies test",
      10_000,
      edge,
      2,
      false,
      true,
    );
    expect(horde).not.toBeNull();
    const tilesBefore = p.numTilesOwned();
    const troopsBefore = p.troops();
    const hordeTroops = horde.troops();
    (exec as any).spreadInfection();
    expect(p.numTilesOwned()).toBeLessThan(tilesBefore);
    expect(p.troops()).toBeLessThan(troopsBefore);
    expect(horde.troops()).toBeGreaterThan(hordeTroops);
  });

  test("zombies: with no free land left, the dead rise inside the player's borders", async () => {
    const { game, p, exec } = await start(Scenario.Zombies, {}, 1, "plains");
    for (const t of landTiles(game)) p.conquer(t);
    executeTicks(game, 2);
    const before = p.numTilesOwned();
    expect(before).toBeGreaterThan(200);
    const horde: Player | null = (exec as any).breakOutInside(
      "Zombies inside",
      5_000,
      p,
      true,
    );
    expect(horde).not.toBeNull();
    expect(horde!.numTilesOwned()).toBeGreaterThan(0);
    expect(p.numTilesOwned()).toBe(before - horde!.numTilesOwned());
  });

  test("pandemic: infected zones are seeded across the map", async () => {
    const { game } = await start(Scenario.Pandemic);
    executeTicks(game, SCENARIO_FIRST_WAVE_DELAY_TICKS + 50);
    expect(hordes(game, "Infected").length).toBeGreaterThan(0);
  });

  test("holy empire: the empire gets its realm, its army and its strength", async () => {
    const { game } = await start(Scenario.HolyEmpire);
    const empire = game.addPlayer(
      new PlayerInfo(HOLY_EMPIRE_NAME, PlayerType.Nation, null, "empire_id"),
    );
    const land = landTiles(game);
    const capital = land[land.length - 1];
    empire.conquer(capital);
    empire.setSpawnTile(capital);
    executeTicks(game, 5);
    expect(empire.numTilesOwned()).toBeGreaterThan(100);
    expect(empire.troops()).toBeGreaterThanOrEqual(250_000);
    expect(empire.boost("troops")).toBeGreaterThan(100);
    // First crusade: the knights arrive.
    const before = empire.troops();
    executeTicks(game, SCENARIO_FIRST_WAVE_DELAY_TICKS + 50);
    expect(empire.troops()).toBeGreaterThan(before);
  });

  test("the same game plays out the same way twice", async () => {
    const a = await start(Scenario.Zombies, { director: "adaptive" }, 50);
    const b = await start(Scenario.Zombies, { director: "adaptive" }, 50);
    executeTicks(a.game, 2700);
    executeTicks(b.game, 2700);
    const snap = (g: Game) =>
      g
        .allPlayers()
        .map((pl) => `${pl.name()}:${pl.numTilesOwned()}:${pl.troops()}`)
        .sort();
    expect(snap(a.game)).toEqual(snap(b.game));
  });
});

describe("scenario play style", () => {
  test("together: hordes join the enemy side, never the humans", async () => {
    const { GameMode, HumansVsNations, ColoredTeams } =
      await import("../src/core/game/Game");
    const game = await setup(
      "plains",
      {
        scenario: Scenario.Zombies,
        gameMode: GameMode.Team,
        playerTeams: HumansVsNations,
      },
      [new PlayerInfo("p", PlayerType.Human, "client01", "p_id")],
    );
    const p = game.player("p_id");
    expect(p.team()).toBe(ColoredTeams.Humans);
    const land = landTiles(game);
    for (let i = 0; i < 50; i++) p.conquer(land[i]);
    p.setSpawnTile(land[0]);
    const exec = new ScenarioExecution("game0001", Scenario.Zombies);
    game.addExecution(exec);
    executeTicks(game, 2);
    const horde: Player = (exec as any).createHorde(
      "Zombies team",
      5_000,
      land[land.length - 1],
      3,
      false,
      true,
    );
    expect(horde.team()).toBe(ColoredTeams.Nations);
    expect(horde.isFriendly(p)).toBe(false);
  });
});
