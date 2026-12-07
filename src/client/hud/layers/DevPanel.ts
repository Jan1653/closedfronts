import { LitElement, html } from "lit";
import { customElement, state } from "lit/decorators.js";
import { EventBus } from "../../../core/EventBus";
import { DevIntent } from "../../../core/Schemas";
import { Controller } from "../../Controller";
import { SendDevIntentEvent } from "../../Transport";
import { GameView } from "../../view";

// The server decides whether a key is right; the client holds nothing to
// compare against. Worker 0 always exists.
async function keyAccepted(key: string): Promise<boolean> {
  try {
    const res = await fetch("/w0/api/dev_check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key }),
    });
    return res.status === 204;
  } catch {
    return false;
  }
}

type Mode = "hidden" | "prompt" | "open";

@customElement("dev-panel")
export class DevPanel extends LitElement implements Controller {
  public game: GameView;
  public eventBus: EventBus;

  @state() private mode: Mode = "hidden";
  @state() private troops = 100_000;
  @state() private gold = 1_000_000;
  @state() private goldRate = 1;
  @state() private troopRate = 1;
  @state() private oilRate = 1;
  // Kept in memory only, for this page; "Sperren" forgets it.
  private key: string | null = null;

  createRenderRoot() {
    return this;
  }

  init() {
    window.addEventListener("keydown", this.onKeyDown, true);
    window.addEventListener("keyup", this.onKeyUp, true);
  }

  // The game's own shortcuts fire on keyup and ignore Ctrl/Alt, so releasing D
  // here also toggled the performance overlay (Shift+D). Swallow that keyup.
  private swallowKeyUp = false;

  private onKeyUp = (e: KeyboardEvent) => {
    if (!this.swallowKeyUp || e.code !== "KeyD") return;
    this.swallowKeyUp = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  private onKeyDown = (e: KeyboardEvent) => {
    if (!(e.ctrlKey && e.shiftKey && e.altKey && e.code === "KeyD")) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    this.swallowKeyUp = true;
    if (this.mode !== "hidden") {
      this.mode = "hidden";
      return;
    }
    this.mode = this.key !== null ? "open" : "prompt";
    if (this.mode === "prompt") {
      void this.updateComplete.then(() =>
        this.querySelector<HTMLInputElement>("input[type=password]")?.focus(),
      );
    }
  };

  private async onPromptKey(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.key === "Escape") {
      this.mode = "hidden";
      return;
    }
    if (e.key !== "Enter") return;
    const input = e.target as HTMLInputElement;
    const key = input.value;
    input.value = "";
    const ok = key !== "" && (await keyAccepted(key));
    this.key = ok ? key : null;
    this.mode = ok ? "open" : "hidden";
  }

  private send(action: DevIntent["action"], value: number) {
    const clean = Math.max(0, Math.min(1_000_000_000, Math.floor(value)));
    if (this.key === null) return;
    this.eventBus.emit(new SendDevIntentEvent(action, clean, this.key));
  }

  private numberInput(
    value: number,
    onChange: (n: number) => void,
    max: number,
  ) {
    return html`<input
      type="number"
      min="0"
      max=${max}
      .value=${String(value)}
      @keydown=${(e: Event) => e.stopPropagation()}
      @input=${(e: Event) =>
        onChange(Number((e.target as HTMLInputElement).value) || 0)}
      class="w-28 px-1 py-0.5 rounded-sm bg-gray-900 text-white text-xs border border-slate-600 tabular-nums"
    />`;
  }

  private row(label: string, input: unknown, onClick: () => void, cta: string) {
    return html`<div class="flex items-center justify-between gap-2">
      <span class="text-slate-200">${label}</span>
      <span class="flex items-center gap-1">
        ${input}
        <button
          class="px-2 py-0.5 rounded-sm bg-sky-700 hover:bg-sky-600 text-white text-xs font-bold"
          @click=${onClick}
        >
          ${cta}
        </button>
      </span>
    </div>`;
  }

  render() {
    if (this.mode === "hidden") return null;
    if (this.mode === "prompt") {
      return html`<input
        type="password"
        autocomplete="off"
        aria-label="code"
        @keydown=${(e: KeyboardEvent) => this.onPromptKey(e)}
        @blur=${() => {
          // The field also loses focus when it is replaced by the panel.
          if (this.mode === "prompt") this.mode = "hidden";
        }}
        class="fixed top-1 left-1/2 -translate-x-1/2 z-2000 w-32 px-1 py-0.5 rounded-sm bg-black/70 text-white text-xs border border-slate-600"
      />`;
    }
    const me = this.game?.myPlayer();
    return html`
      <div
        class="fixed top-10 left-1/2 -translate-x-1/2 z-2000 w-80 bg-slate-800/95 border border-slate-600 rounded-lg p-3 flex flex-col gap-2 text-xs"
        @contextmenu=${(e: Event) => e.preventDefault()}
      >
        <div class="flex items-center justify-between">
          <span class="font-bold text-white">Debug</span>
          <button
            class="text-slate-300 hover:text-white px-1"
            @click=${() => (this.mode = "hidden")}
          >
            ✕
          </button>
        </div>
        ${me
          ? ""
          : html`<div class="text-orange-400">Kein eigener Spieler.</div>`}
        ${this.row(
          "Truppen geben",
          this.numberInput(this.troops, (n) => (this.troops = n), 1e9),
          () => this.send("troops", this.troops),
          "Geben",
        )}
        ${this.row(
          "Gold geben",
          this.numberInput(this.gold, (n) => (this.gold = n), 1e9),
          () => this.send("gold", this.gold),
          "Geben",
        )}
        ${this.row(
          "Gold-Multiplikator (1–100)",
          this.numberInput(this.goldRate, (n) => (this.goldRate = n), 100),
          () => this.send("gold_rate", this.goldRate),
          "Setzen",
        )}
        ${this.row(
          "Truppen-Multiplikator (1–100)",
          this.numberInput(this.troopRate, (n) => (this.troopRate = n), 100),
          () => this.send("troop_rate", this.troopRate),
          "Setzen",
        )}
        ${this.row(
          "Öl-Multiplikator (1–100)",
          this.numberInput(this.oilRate, (n) => (this.oilRate = n), 100),
          () => this.send("oil_rate", this.oilRate),
          "Setzen",
        )}
        ${this.row("Öltank", "", () => this.send("oil", 0), "Auffüllen")}
        <div class="flex justify-end gap-2 pt-1">
          <button
            class="px-2 py-0.5 rounded-sm bg-slate-600 hover:bg-slate-500 text-white text-xs"
            @click=${() => (this.mode = "hidden")}
          >
            Ausblenden
          </button>
          <button
            class="px-2 py-0.5 rounded-sm bg-red-800 hover:bg-red-700 text-white text-xs"
            @click=${() => {
              this.key = null;
              this.mode = "hidden";
            }}
          >
            Sperren
          </button>
        </div>
      </div>
    `;
  }
}
