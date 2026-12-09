import { ConstructionExecution } from "../src/core/execution/ConstructionExecution";
import { UpgradeStructureExecution } from "../src/core/execution/UpgradeStructureExecution";
import { PlayerInfo, PlayerType, UnitType } from "../src/core/game/Game";
import { IntentSchema } from "../src/core/Schemas";
import { setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

async function start() {
  const game = await setup(
    "plains",
    { infiniteGold: true, instantBuild: true },
    [
      new PlayerInfo("a", PlayerType.Human, "client01", "a_id"),
      new PlayerInfo("b", PlayerType.Human, "client02", "b_id"),
    ],
  );
  const a = game.player("a_id");
  const b = game.player("b_id");
  for (let x = 0; x < 30; x++)
    for (let y = 0; y < 30; y++) a.conquer(game.ref(x, y));
  for (let x = 60; x < 90; x++)
    for (let y = 60; y < 90; y++) b.conquer(game.ref(x, y));
  return { game, a, b };
}

describe("build limits", () => {
  test("the schemas take batches of up to 100", () => {
    const build = IntentSchema.safeParse({
      type: "build_unit",
      unit: UnitType.City,
      tile: 5,
      count: 100,
    });
    expect(build.success).toBe(true);
    const upgrade = IntentSchema.safeParse({
      type: "upgrade_structure",
      unit: UnitType.City,
      unitId: 1,
      count: 100,
    });
    expect(upgrade.success).toBe(true);
    expect(
      IntentSchema.safeParse({
        type: "build_unit",
        unit: UnitType.City,
        tile: 5,
        count: 101,
      }).success,
    ).toBe(false);
  });

  test("one upgrade intent adds several levels", async () => {
    const { game, a } = await start();
    const city = a.buildUnit(UnitType.City, game.ref(10, 10), {});
    game.addExecution(new UpgradeStructureExecution(a, city.id(), 7));
    executeTicks(game, 2);
    expect(city.level()).toBe(8);
  });

  test("a salvo uses every free slot of an upgraded silo", async () => {
    const { game, a } = await start();
    const silo = a.buildUnit(UnitType.MissileSilo, game.ref(10, 10), {});
    game.addExecution(new UpgradeStructureExecution(a, silo.id(), 3));
    executeTicks(game, 2);
    expect(silo.level()).toBe(4);
    game.addExecution(
      new ConstructionExecution(
        a,
        UnitType.AtomBomb,
        game.ref(75, 75),
        undefined,
        4,
      ),
    );
    executeTicks(game, 3);
    // All four slots fired, not just one per silo.
    expect(silo.missileTimerQueue().length).toBe(4);
  });
});
