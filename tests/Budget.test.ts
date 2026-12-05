import { PlayerExecution } from "../src/core/execution/PlayerExecution";
import { SetBudgetExecution } from "../src/core/execution/SetBudgetExecution";
import { packBudget, unpackBudget } from "../src/core/game/Budget";
import {
  Game,
  GameStyle,
  Player,
  PlayerInfo,
  PlayerType,
} from "../src/core/game/Game";
import { setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

async function start(config = {}): Promise<{ game: Game; p: Player }> {
  const game = await setup("half_land_half_ocean", config, [
    new PlayerInfo("p", PlayerType.Human, "client01", "p_id"),
  ]);
  const p = game.player("p_id");
  p.conquer(game.ref(1, 1));
  game.addExecution(new PlayerExecution(p));
  return { game, p };
}

describe("state budget", () => {
  test("pack and unpack round-trip, and clamp", () => {
    const b = { housing: 30, military: 7, trade: 12 };
    expect(unpackBudget(packBudget(b))).toEqual(b);
    expect(unpackBudget(999_999)).toEqual({
      housing: 30,
      military: 30,
      trade: 30,
    });
    expect(unpackBudget(undefined)).toEqual({
      housing: 0,
      military: 0,
      trade: 0,
    });
  });

  test("gdp measures gold income per minute", async () => {
    const { game, p } = await start();
    executeTicks(game, 200);
    const perTick = Number(game.config().goldAdditionRate(p));
    expect(p.gdp()).toBe(perTick * 600);
  });

  test("an untouched budget changes nothing", async () => {
    const { game, p } = await start();
    const before = game.config().maxTroops(p);
    executeTicks(game, 200);
    expect(p.budgetLevels()).toEqual({ housing: 0, military: 0, trade: 0 });
    expect(game.config().maxTroops(p)).toBe(before);
  });

  test("housing ramps up, raises max troops and costs a share of income", async () => {
    const { game, p } = await start();
    executeTicks(game, 100);
    const maxBefore = game.config().maxTroops(p);
    game.addExecution(
      new SetBudgetExecution(p, { housing: 10, military: 0, trade: 0 }),
    );
    executeTicks(game, 100);
    // One point per 20 ticks: not there yet.
    const mid = p.budgetLevels().housing;
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(10);
    executeTicks(game, 200);
    expect(p.budgetLevels().housing).toBe(10);
    expect(game.config().maxTroops(p)).toBe(Math.floor(maxBefore * 1.08));

    // 10% of the income is spent rather than banked.
    const perTick = game.config().goldAdditionRate(p);
    const goldBefore = p.gold();
    executeTicks(game, 100);
    expect(p.gold() - goldBefore).toBe((perTick * 100n * 90n) / 100n);
  });

  test("values above the cap are clamped", async () => {
    const { game, p } = await start();
    game.addExecution(
      new SetBudgetExecution(p, { housing: 99, military: -5, trade: 31 }),
    );
    executeTicks(game, 2);
    expect(p.budget()).toEqual({ housing: 30, military: 0, trade: 30 });
  });

  test("trade investment raises trade ship gold", async () => {
    const { game, p } = await start();
    const base = game.config().tradeShipGold(300, p);
    game.addExecution(
      new SetBudgetExecution(p, { housing: 0, military: 0, trade: 30 }),
    );
    executeTicks(game, 700);
    expect(p.budgetLevels().trade).toBe(30);
    expect(game.config().tradeShipGold(300, p)).toBe((base * 160n) / 100n);
  });

  test("the original OpenFront ruleset ignores the budget", async () => {
    const { game, p } = await start({ gameStyle: GameStyle.OpenFront });
    game.addExecution(
      new SetBudgetExecution(p, { housing: 30, military: 30, trade: 30 }),
    );
    executeTicks(game, 200);
    expect(p.budget()).toEqual({ housing: 0, military: 0, trade: 0 });
    expect(p.gdp()).toBe(0);
  });
});
