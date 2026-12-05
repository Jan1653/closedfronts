import { PlayerInfo, PlayerType, UnitType } from "../src/core/game/Game";
import { setup } from "./util/Setup";

describe("economy rebalance", () => {
  test("a new oil storage level arrives full and is not sold as overflow", async () => {
    const game = await setup("half_land_half_ocean", { instantBuild: true }, [
      new PlayerInfo("p", PlayerType.Human, "client01", "p_id"),
    ]);
    const p = game.player("p_id");
    p.conquer(game.ref(1, 1));
    p.addGold(10_000_000n);
    const config = game.config();
    expect(p.oil()).toBe(config.baseMaxOil());
    const goldBefore = p.gold();
    p.buildUnit(UnitType.OilStorage, game.ref(1, 1), {});
    const paid = goldBefore - p.gold();
    for (let i = 0; i < 5; i++) p.updateOil();
    expect(config.maxOil(p)).toBe(
      config.baseMaxOil() + config.oilStorageBonus(),
    );
    // Full tank, minus a few ticks of upkeep — and no overflow gold appeared.
    expect(p.oil()).toBeGreaterThan(config.oilStorageBonus());
    expect(goldBefore - p.gold()).toBe(paid);
  });

  test("overflow sells for more once a storage tank exists", async () => {
    const game = await setup("half_land_half_ocean", { instantBuild: true }, [
      new PlayerInfo("p", PlayerType.Human, "client01", "p_id"),
    ]);
    const p = game.player("p_id");
    const config = game.config();
    expect(config.oilSellDivisor(p)).toBe(12);
    p.conquer(game.ref(1, 1));
    p.addGold(10_000_000n);
    p.buildUnit(UnitType.OilStorage, game.ref(1, 1), {});
    expect(config.oilSellDivisor(p)).toBe(4);
  });
});
