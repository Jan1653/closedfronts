import { DirectorExecution } from "../src/core/execution/DirectorExecution";
import { PlayerExecution } from "../src/core/execution/PlayerExecution";
import {
  Game,
  GameStyle,
  Player,
  PlayerInfo,
  PlayerType,
  Relation,
} from "../src/core/game/Game";
import { TileRef } from "../src/core/game/GameMap";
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

async function start(mode: "adaptive" | "bastion") {
  const game = await setup("plains", { director: mode }, [
    new PlayerInfo("p", PlayerType.Human, "client01", "p_id"),
  ]);
  const human: Player = game.player("p_id");
  const nation = game.addPlayer(
    new PlayerInfo("Nation", PlayerType.Nation, null, "n_id"),
  );
  const land = landTiles(game);
  // Human holds the first 100 land tiles, the nation the last 100.
  for (let i = 0; i < 100; i++) human.conquer(land[i]);
  for (let i = 0; i < 100; i++) nation.conquer(land[land.length - 1 - i]);
  game.addExecution(new DirectorExecution(mode));
  return { game, human, nation, land };
}

describe("game director", () => {
  test("config: off by default and in the OpenFront ruleset", async () => {
    const plain = await setup("half_land_half_ocean", {}, []);
    expect(plain.config().director()).toBeNull();
    const styled = await setup(
      "half_land_half_ocean",
      { director: "bastion", gameStyle: GameStyle.OpenFront },
      [],
    );
    expect(styled.config().director()).toBeNull();
    const legacy = await setup(
      "half_land_half_ocean",
      { scenarioAdaptive: true },
      [],
    );
    expect(legacy.config().director()).toBe("adaptive");
  });

  test("adaptive: opponents grow stronger while the humans gain ground", async () => {
    const { game, human, nation, land } = await start("adaptive");
    executeTicks(game, 60); // first look: remembers where things stand
    expect(nation.boost("troops")).toBe(100);
    for (let i = 100; i < 160; i++) human.conquer(land[i]);
    executeTicks(game, 300);
    expect(nation.boost("troops")).toBe(110);
    expect(nation.boost("gold")).toBe(110);
    expect(human.boost("troops")).toBe(100);
    // ...and turn on the human who is ahead.
    expect(nation.relation(human)).toBe(Relation.Hostile);
  });

  test("adaptive: opponents ease off when the humans lose ground", async () => {
    const { game, human, nation } = await start("adaptive");
    executeTicks(game, 60);
    let dropped = 0;
    for (const t of [...human.tiles()]) {
      if (dropped++ >= 40) break;
      human.relinquish(t);
    }
    executeTicks(game, 300);
    expect(nation.boost("troops")).toBe(85);
  });

  const dropTiles = (human: Player, count: number) => {
    let dropped = 0;
    for (const t of [...human.tiles()]) {
      if (dropped++ >= count) break;
      human.relinquish(t);
    }
  };

  test("bastion: a siege first, then quiet help once everyone is broken", async () => {
    const { game, human, nation } = await start("bastion");
    executeTicks(game, 60);
    // Siege: full pressure, everyone hostile, no help.
    expect(nation.boost("troops")).toBe(200);
    expect(human.boost("troops")).toBe(100);
    expect(nation.relation(human)).toBe(Relation.Hostile);

    // The human loses most of what they held — but the siege does not let
    // up before its minimum time, and it grows harder by the minute.
    dropTiles(human, 70);
    executeTicks(game, 600);
    expect(nation.boost("troops")).toBeGreaterThan(200);
    expect(human.boost("troops")).toBe(100);

    executeTicks(game, 900);
    // Stand: the humans are helped, the opponents held back.
    expect(human.boost("troops")).toBeGreaterThan(100);
    expect(human.boost("gold")).toBeGreaterThan(100);
    expect(nation.boost("troops")).toBeLessThanOrEqual(130);
  });

  test("bastion: the strong are slowed during the siege", async () => {
    const { game, human, land } = await start("bastion");
    const second = game.addPlayer(
      new PlayerInfo("q", PlayerType.Human, "client02", "q_id"),
    );
    for (let i = 300; i < 320; i++) second.conquer(land[i]);
    for (let i = 100; i < 260; i++) human.conquer(land[i]);
    executeTicks(game, 60);
    expect(human.boost("troops")).toBeLessThan(100);
    expect(second.boost("troops")).toBe(100);
  });

  test("bastion: at the floor a human is shielded from computer players", async () => {
    const { game, human, nation } = await start("bastion");
    executeTicks(game, 5);
    expect(human.isShielded()).toBe(false);
    expect(nation.canAttackPlayer(human)).toBe(true);
    dropTiles(human, 40); // 60 left: below the floor of 80
    executeTicks(game, 2);
    expect(human.isShielded()).toBe(true);
    expect(nation.canAttackPlayer(human)).toBe(false);
    // The shield lapses once they are back above the floor.
    for (const t of landTiles(game).slice(1000, 1100)) human.conquer(t);
    executeTicks(game, 150);
    expect(human.isShielded()).toBe(false);
  });

  test("bastion: a wiped-out human is put back around their capital", async () => {
    const { game, human, land } = await start("bastion");
    human.setSpawnTile(land[0]);
    game.addExecution(new PlayerExecution(human));
    executeTicks(game, 5);
    dropTiles(human, 1000);
    expect(human.isAlive()).toBe(false);
    executeTicks(game, 3);
    expect(human.isAlive()).toBe(true);
    expect(human.isShielded()).toBe(true);
    // ...and still grows afterwards.
    human.setTroops(1000);
    executeTicks(game, 50);
    expect(human.troops()).toBeGreaterThan(1000);
  });

  test("bastion: the finale starts once the humans hold most of the land", async () => {
    const { game, human, nation, land } = await start("bastion");
    executeTicks(game, 60);
    dropTiles(human, 70);
    executeTicks(game, 1500); // stand
    expect(human.boost("troops")).toBeGreaterThan(100);
    for (let i = 0; i < 400; i++) human.conquer(land[i]);
    executeTicks(game, 300); // finale
    expect(nation.boost("troops")).toBe(180);
    expect(human.boost("troops")).toBe(130);
    // The finale is for keeps: no shield at the floor any more.
    dropTiles(human, 10_000);
    executeTicks(game, 3);
    expect(human.isAlive()).toBe(false);
  });
});
