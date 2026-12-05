import { Budget } from "../game/Budget";
import { Execution, Game, Player } from "../game/Game";

export class SetBudgetExecution implements Execution {
  constructor(
    private readonly player: Player,
    private readonly budget: Budget,
  ) {}

  init(mg: Game, _: number): void {
    if (!mg.config().budgetEconomy()) return;
    this.player.setBudget(this.budget);
  }

  tick(_: number): void {}

  isActive(): boolean {
    return false;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }
}
