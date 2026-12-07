import { Execution, Game, Player } from "../game/Game";

export type DevAction =
  | "troops"
  | "gold"
  | "oil"
  | "gold_rate"
  | "troop_rate"
  | "oil_rate";

export class DevExecution implements Execution {
  constructor(
    private readonly player: Player,
    private readonly action: DevAction,
    private readonly value: number,
  ) {}

  init(mg: Game, _: number): void {
    // No check here on purpose: in multiplayer the server only lets this
    // intent into a turn after verifying the sender's key (GameServer).
    const value = Math.floor(this.value);
    if (!(value >= 0)) return;
    switch (this.action) {
      case "troops":
        this.player.addTroops(value);
        break;
      case "gold":
        this.player.addGold(BigInt(value));
        break;
      case "oil":
        // useOil with a negative amount would be a hack; refill via the tank.
        this.player.devRefillOil();
        break;
      case "gold_rate":
        this.player.setDevRate("gold", value);
        break;
      case "troop_rate":
        this.player.setDevRate("troops", value);
        break;
      case "oil_rate":
        this.player.setDevRate("oil", value);
        break;
    }
  }

  tick(_: number): void {}

  isActive(): boolean {
    return false;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }
}
