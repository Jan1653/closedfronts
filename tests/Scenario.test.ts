import { ScenarioExecution } from "../src/core/execution/ScenarioExecution";
import {
  Difficulty,
  Game,
  GameStyle,
  Player,
  PlayerInfo,
  PlayerType,
} from "../src/core/game/Game";
import { Scenario } from "../src/core/game/Scenario";
import { setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

async function start(
  scenario: Scenario,
  config = {},
): Promise<{ game: Game; p: Player }> {
  const game = await setup(
    "half_land_half_ocean",
    { scenario, difficulty: Difficulty.Medium, ...config },
    [new PlayerInfo("p", PlayerType.Human, "client01", "p_id")],
  );
  const p = game.player("p_id");
  p.conquer(game.ref(1, 1));
  game.addExecution(new ScenarioExecution("game0001", scenario));
  return { game, p };
}

const hordes = (game: Game, prefix: string) =>
  game
    .allPlayers()
    .filter(
      (pl) => pl.type() === PlayerType.Bot && pl.name().startsWith(prefix),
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

  test("zombies: a horde rises with the first wave and gets its troops", async () => {
    const { game } = await start(Scenario.Zombies);
    executeTicks(game, 140);
    expect(hordes(game, "Zombies")).toHaveLength(0);
    executeTicks(game, 60);
    const first = hordes(game, "Zombies");
    expect(first).toHaveLength(1);
    expect(first[0].numTilesOwned()).toBeGreaterThan(0);
    expect(first[0].troops()).toBeGreaterThanOrEqual(30_000);
  });

  test("zombies: later waves make the hordes stronger", async () => {
    const { game } = await start(Scenario.Zombies);
    executeTicks(game, 200);
    const early = hordes(game, "Zombies").reduce((s, h) => s + h.troops(), 0);
    executeTicks(game, 1200 * 2 + 50);
    const all = hordes(game, "Zombies");
    const late = all.reduce((s, h) => s + h.troops(), 0);
    expect(all.length).toBeGreaterThanOrEqual(1);
    expect(late).toBeGreaterThan(early);
  });

  test("pandemic: infected zones are seeded and an outbreak costs troops", async () => {
    const { game, p } = await start(Scenario.Pandemic);
    p.addTroops(100_000);
    const before = p.troops();
    executeTicks(game, 200 + 1200);
    expect(hordes(game, "Infected").length).toBeGreaterThan(0);
    expect(p.troops()).toBeLessThan(before);
  });

  test("the same game plays out the same way twice", async () => {
    const a = await start(Scenario.Zombies, { scenarioAdaptive: true });
    const b = await start(Scenario.Zombies, { scenarioAdaptive: true });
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
