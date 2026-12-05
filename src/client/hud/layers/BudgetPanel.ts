import { html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import { EventBus, GameEvent } from "../../../core/EventBus";
import {
  Budget,
  BUDGET_MAX_PER_AREA,
  BudgetArea,
  budgetTotal,
  HOUSING_GROWTH_PERMILLE,
  HOUSING_MAX_TROOPS_PERMILLE,
  MILITARY_SPEED_PERMILLE,
  TRADE_GOLD_PERMILLE,
  ZERO_BUDGET,
} from "../../../core/game/Budget";
import { Controller } from "../../Controller";
import { SendSetBudgetIntentEvent } from "../../Transport";
import { renderNumber, translateText } from "../../Utils";
import { GameView } from "../../view";

export class ShowBudgetPanelEvent implements GameEvent {}

// One percentage point of level is worth this many tenths of a percent.
function bonusPercent(level: number, permille: number): string {
  const tenths = level * permille;
  return tenths % 10 === 0 ? `${tenths / 10}` : (tenths / 10).toFixed(1);
}

/**
 * The state budget: GDP at the top, then one slider per area saying what share
 * of income is invested there. The sliders send on release, not while they are
 * dragged — an intent per pixel would eat the intent rate limit.
 */
@customElement("budget-panel")
export class BudgetPanel extends LitElement implements Controller {
  public game: GameView;
  public eventBus: EventBus;

  @state() private isVisible = false;
  @state() private draft: Budget = { ...ZERO_BUDGET };
  @state() private levels: Budget = { ...ZERO_BUDGET };
  @state() private gdp = 0;
  // Set while a slider is held, so a server update does not yank it back.
  private dragging = false;

  createRenderRoot() {
    return this;
  }

  init() {
    this.eventBus.on(ShowBudgetPanelEvent, () => {
      this.isVisible = !this.isVisible;
      if (this.isVisible) this.pull(true);
    });
  }

  getTickIntervalMs() {
    return 500;
  }

  tick() {
    if (!this.isVisible) return;
    this.pull(false);
  }

  private pull(resetDraft: boolean) {
    const me = this.game?.myPlayer();
    if (!me) return;
    this.gdp = me.gdp();
    this.levels = me.budgetLevels();
    if (resetDraft || !this.dragging) this.draft = me.budget();
  }

  private close() {
    this.isVisible = false;
  }

  private onInput(area: BudgetArea, e: Event) {
    this.dragging = true;
    const value = Number((e.target as HTMLInputElement).value);
    this.draft = { ...this.draft, [area]: value };
  }

  private onChange() {
    this.dragging = false;
    this.eventBus.emit(
      new SendSetBudgetIntentEvent(
        this.draft.housing,
        this.draft.military,
        this.draft.trade,
      ),
    );
  }

  private renderArea(
    area: BudgetArea,
    title: string,
    effect: string,
    accent: string,
  ) {
    const value = this.draft[area];
    const level = this.levels[area];
    return html`
      <div class="flex flex-col gap-1">
        <div class="flex items-baseline justify-between gap-2">
          <span class="font-bold text-white">${title}</span>
          <span class="tabular-nums font-bold ${accent}">${value}%</span>
        </div>
        <input
          type="range"
          min="0"
          max=${BUDGET_MAX_PER_AREA}
          step="1"
          .value=${String(value)}
          @input=${(e: Event) => this.onInput(area, e)}
          @change=${() => this.onChange()}
          class="w-full h-1.5 accent-aquarius cursor-pointer"
        />
        <div class="flex items-baseline justify-between gap-2 text-xs">
          <span class="text-slate-300">${effect}</span>
          <span class="text-slate-400 tabular-nums whitespace-nowrap"
            >${translateText("budget_panel.built_up", { level })}</span
          >
        </div>
      </div>
    `;
  }

  render() {
    if (!this.isVisible) return null;
    const invested = budgetTotal(this.draft);
    const bill = Math.floor((this.gdp * invested) / 100);
    return html`
      <div
        class="fixed inset-0 bg-black/60 backdrop-blur-xs z-2000 flex items-center justify-center p-4"
        @click=${(e: Event) => {
          if (e.target === e.currentTarget) this.close();
        }}
        @contextmenu=${(e: Event) => e.preventDefault()}
      >
        <div
          class="bg-slate-800 border border-slate-600 rounded-lg max-w-md w-full max-h-[85vh] overflow-y-auto"
        >
          <div
            class="flex items-center justify-between p-4 border-b border-slate-600"
          >
            <h2 class="text-lg font-bold text-white">
              ${translateText("budget_panel.title")}
            </h2>
            <button
              class="text-slate-300 hover:text-white text-xl leading-none px-2"
              aria-label=${translateText("budget_panel.close")}
              @click=${() => this.close()}
            >
              ✕
            </button>
          </div>
          <div class="p-4 flex flex-col gap-4 text-sm">
            <div
              class="flex items-baseline justify-between gap-2 rounded-md border border-yellow-400/60 px-3 py-2"
            >
              <span class="text-slate-200"
                >${translateText("budget_panel.gdp")}</span
              >
              <span class="font-bold text-yellow-400 tabular-nums"
                >${translateText("budget_panel.per_minute", {
                  gold: renderNumber(this.gdp),
                })}</span
              >
            </div>
            <p class="text-slate-300 text-xs">
              ${translateText("budget_panel.intro")}
            </p>
            ${this.renderArea(
              "housing",
              translateText("budget_panel.housing"),
              translateText("budget_panel.housing_effect", {
                max: bonusPercent(
                  this.draft.housing,
                  HOUSING_MAX_TROOPS_PERMILLE,
                ),
                growth: bonusPercent(
                  this.draft.housing,
                  HOUSING_GROWTH_PERMILLE,
                ),
              }),
              "text-green-400",
            )}
            ${this.renderArea(
              "military",
              translateText("budget_panel.military"),
              translateText("budget_panel.military_effect", {
                speed: bonusPercent(
                  this.draft.military,
                  MILITARY_SPEED_PERMILLE,
                ),
              }),
              "text-red-400",
            )}
            ${this.renderArea(
              "trade",
              translateText("budget_panel.trade"),
              translateText("budget_panel.trade_effect", {
                gold: bonusPercent(this.draft.trade, TRADE_GOLD_PERMILLE),
              }),
              "text-sky-400",
            )}
            <div
              class="flex flex-col gap-1 border-t border-slate-600 pt-3 text-slate-200"
            >
              <div class="flex justify-between gap-2">
                <span>${translateText("budget_panel.treasury")}</span>
                <span class="font-bold tabular-nums">${100 - invested}%</span>
              </div>
              <div class="flex justify-between gap-2">
                <span>${translateText("budget_panel.cost")}</span>
                <span class="font-bold tabular-nums text-orange-400"
                  >${translateText("budget_panel.per_minute", {
                    gold: renderNumber(bill),
                  })}</span
                >
              </div>
            </div>
            <p class="text-slate-400 text-xs">
              ${translateText("budget_panel.ramp_hint")}
            </p>
          </div>
        </div>
      </div>
    `;
  }
}
