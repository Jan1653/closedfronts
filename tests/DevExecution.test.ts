import { createHash } from "crypto";
import { DevExecution } from "../src/core/execution/DevExecution";
import { PlayerExecution } from "../src/core/execution/PlayerExecution";
import { PlayerInfo, PlayerType } from "../src/core/game/Game";
import { IntentSchema } from "../src/core/Schemas";
import { devKeyValid } from "../src/server/DevKey";
import { setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

async function start() {
  const game = await setup("half_land_half_ocean", {}, [
    new PlayerInfo("p", PlayerType.Human, "client01", "p_id"),
  ]);
  const p = game.player("p_id");
  p.conquer(game.ref(1, 1));
  game.addExecution(new PlayerExecution(p));
  return { game, p };
}

describe("dev tools", () => {
  test("gives gold and troops", async () => {
    const { game, p } = await start();
    executeTicks(game, 2);
    const gold = p.gold();
    game.addExecution(new DevExecution(p, "gold", 500_000));
    game.addExecution(new DevExecution(p, "troops", 1_000));
    executeTicks(game, 1);
    expect(p.gold() - gold).toBeGreaterThanOrEqual(500_000n);
    expect(p.troops()).toBeGreaterThanOrEqual(1_000);
  });

  test("the gold rate multiplies income and is clamped", async () => {
    const { game, p } = await start();
    const base = game.config().goldAdditionRate(p);
    game.addExecution(new DevExecution(p, "gold_rate", 5000));
    executeTicks(game, 2);
    expect(p.devRate("gold")).toBe(100);
    expect(game.config().goldAdditionRate(p)).toBe(base * 100n);
  });

  test("the intent schema accepts a key and bounds it", () => {
    const ok = IntentSchema.safeParse({
      type: "dev",
      action: "gold",
      value: 5,
      key: "x",
    });
    expect(ok.success).toBe(true);
    const tooLong = IntentSchema.safeParse({
      type: "dev",
      action: "gold",
      value: 5,
      key: "x".repeat(201),
    });
    expect(tooLong.success).toBe(false);
  });
});

describe("dev key check", () => {
  const saved = process.env.DEV_PANEL_HASH;
  afterEach(() => {
    if (saved === undefined) delete process.env.DEV_PANEL_HASH;
    else process.env.DEV_PANEL_HASH = saved;
  });

  test("off when no hash is configured", () => {
    delete process.env.DEV_PANEL_HASH;
    expect(devKeyValid("anything")).toBe(false);
    process.env.DEV_PANEL_HASH = "not-a-hash";
    expect(devKeyValid("anything")).toBe(false);
  });

  test("accepts only the matching key", () => {
    process.env.DEV_PANEL_HASH = createHash("sha256")
      .update("unit-test-key")
      .digest("hex");
    expect(devKeyValid("unit-test-key")).toBe(true);
    expect(devKeyValid("unit-test-keY")).toBe(false);
    expect(devKeyValid("")).toBe(false);
    expect(devKeyValid(undefined)).toBe(false);
    expect(devKeyValid(42)).toBe(false);
  });
});
