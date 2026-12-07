import { LitElement, css, html } from "lit";
import { customElement, state } from "lit/decorators.js";
import { Scenario } from "../../../core/game/Scenario";
import { Controller } from "../../Controller";
import { translateText } from "../../Utils";
import { GameView } from "../../view";

const INTRO_MS = 6000;

/**
 * The title card a scenario opens with: once the spawn phase is over, the
 * scenario's name slams onto the screen and fades — the cue that this is not
 * a normal game.
 */
@customElement("scenario-intro")
export class ScenarioIntro extends LitElement implements Controller {
  public game: GameView;

  @state() private visible = false;
  private shown = false;

  static styles = css`
    .wrap {
      position: fixed;
      inset: 0;
      z-index: 1500;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      pointer-events: none;
      background: radial-gradient(
        ellipse at center,
        rgba(60, 0, 0, 0.55) 0%,
        rgba(0, 0, 0, 0.85) 75%
      );
      animation: veil 6s ease-in-out forwards;
    }
    .wrap.pandemic {
      background: radial-gradient(
        ellipse at center,
        rgba(20, 60, 10, 0.55) 0%,
        rgba(0, 0, 0, 0.85) 75%
      );
    }
    .title {
      font-family: inherit;
      font-weight: 900;
      font-size: clamp(1.5rem, 6.5vw, 5rem);
      letter-spacing: 0.05em;
      max-width: 94vw;
      text-align: center;
      overflow-wrap: anywhere;
      text-transform: uppercase;
      color: #ef4444;
      text-shadow:
        0 0 24px rgba(239, 68, 68, 0.8),
        0 4px 0 #450a0a;
      animation: slam 6s cubic-bezier(0.2, 0.9, 0.2, 1) forwards;
    }
    .pandemic .title {
      color: #a3e635;
      text-shadow:
        0 0 24px rgba(163, 230, 53, 0.8),
        0 4px 0 #1a2e05;
    }
    .wrap.empire {
      background: radial-gradient(
        ellipse at center,
        rgba(70, 50, 0, 0.55) 0%,
        rgba(0, 0, 0, 0.85) 75%
      );
    }
    .empire .title {
      color: #facc15;
      text-shadow:
        0 0 24px rgba(250, 204, 21, 0.8),
        0 4px 0 #422006;
    }
    .sub {
      margin-top: 1rem;
      max-width: 40rem;
      padding: 0 1.5rem;
      text-align: center;
      font-size: clamp(0.9rem, 2.2vw, 1.25rem);
      color: #e5e7eb;
      animation: rise 6s ease-out forwards;
    }
    @keyframes veil {
      0% {
        opacity: 0;
      }
      8%,
      80% {
        opacity: 1;
      }
      100% {
        opacity: 0;
      }
    }
    @keyframes slam {
      0% {
        transform: scale(3);
        opacity: 0;
      }
      10% {
        transform: scale(0.96);
        opacity: 1;
      }
      14% {
        transform: scale(1.03);
      }
      18%,
      100% {
        transform: scale(1);
      }
    }
    @keyframes rise {
      0%,
      18% {
        opacity: 0;
        transform: translateY(12px);
      }
      30%,
      100% {
        opacity: 1;
        transform: translateY(0);
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .wrap,
      .title,
      .sub {
        animation-duration: 6s;
        animation-name: veil;
      }
    }
  `;

  getTickIntervalMs() {
    return 250;
  }

  tick() {
    if (this.shown || !this.game) return;
    if (this.game.config().scenario() === null) {
      this.shown = true;
      return;
    }
    if (this.game.inSpawnPhase()) return;
    this.shown = true;
    this.visible = true;
    setTimeout(() => (this.visible = false), INTRO_MS);
  }

  render() {
    if (!this.visible) return null;
    const scenario = this.game.config().scenario();
    let look = "";
    let title = translateText("scenario.zombies");
    let sub = translateText("scenario.zombies_desc");
    if (scenario === Scenario.Pandemic) {
      look = "pandemic";
      title = translateText("scenario.pandemic");
      sub = translateText("scenario.pandemic_desc");
    } else if (scenario === Scenario.HolyEmpire) {
      look = "empire";
      title = translateText("scenario.holy_empire");
      sub = translateText("scenario.holy_empire_desc");
    }
    return html`
      <div class="wrap ${look}">
        <div class="title">${title}</div>
        <div class="sub">${sub}</div>
      </div>
    `;
  }
}
