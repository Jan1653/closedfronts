import { NaturalDisasterType } from "../src/core/game/Game";
import { setup } from "./util/Setup";

describe("disaster length", () => {
  test("a drought lasts a minute by default", async () => {
    const game = await setup("half_land_half_ocean", {}, []);
    const config = game.config();
    expect(config.disasterDurationPercent()).toBe(100);
    expect(config.disasterDurationTicks(NaturalDisasterType.Drought)).toBe(600);
    expect(config.disasterDurationTicks(NaturalDisasterType.Flood)).toBe(900);
  });

  test("the lobby setting scales every disaster", async () => {
    const short = await setup(
      "half_land_half_ocean",
      { disasterDurationPercent: 50 },
      [],
    );
    expect(
      short.config().disasterDurationTicks(NaturalDisasterType.Drought),
    ).toBe(300);
    const long = await setup(
      "half_land_half_ocean",
      { disasterDurationPercent: 300 },
      [],
    );
    expect(
      long.config().disasterDurationTicks(NaturalDisasterType.Drought),
    ).toBe(1800);
    expect(
      long.config().disasterDurationTicks(NaturalDisasterType.Tsunami),
    ).toBe(900);
  });
});
