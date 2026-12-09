import { Execution, Game, PlayerInfo, UnitType } from "../game/Game";
import { PseudoRandom } from "../PseudoRandom";
import { ClientID, GameID, StampedIntent, Turn } from "../Schemas";
import { simpleHash } from "../Util";
import { AllianceExtensionExecution } from "./alliance/AllianceExtensionExecution";
import { AllianceRejectExecution } from "./alliance/AllianceRejectExecution";
import { AllianceRequestExecution } from "./alliance/AllianceRequestExecution";
import { BreakAllianceExecution } from "./alliance/BreakAllianceExecution";
import { AttackExecution } from "./AttackExecution";
import { BoatRetreatExecution } from "./BoatRetreatExecution";
import { ConstructionExecution } from "./ConstructionExecution";
import { DeleteUnitExecution } from "./DeleteUnitExecution";
import { DevExecution } from "./DevExecution";
import { DonateGoldExecution } from "./DonateGoldExecution";
import { DonateOilExecution } from "./DonateOilExecution";
import { DonateTroopsExecution } from "./DonateTroopExecution";
import { EmbargoAllExecution } from "./EmbargoAllExecution";
import { EmbargoExecution } from "./EmbargoExecution";
import { EmojiExecution } from "./EmojiExecution";
import { LateJoinExecution } from "./LateJoinExecution";
import { MarkDisconnectedExecution } from "./MarkDisconnectedExecution";
import { MoveWarshipExecution } from "./MoveWarshipExecution";
import { NationExecution } from "./NationExecution";
import { NoOpExecution } from "./NoOpExecution";
import {
  BreakPactExecution,
  PactReplyExecution,
  PactRequestExecution,
} from "./pact/PactExecutions";
import { PauseExecution } from "./PauseExecution";
import { QuickChatExecution } from "./QuickChatExecution";
import { RetreatExecution } from "./RetreatExecution";
import { SeaBuildExecution } from "./SeaBuildExecution";
import { SetBudgetExecution } from "./SetBudgetExecution";
import { SpawnExecution } from "./SpawnExecution";
import { TargetPlayerExecution } from "./TargetPlayerExecution";
import { TransportShipExecution } from "./TransportShipExecution";
import { TribeSpawner } from "./TribeSpawner";
import { UpgradeStructureExecution } from "./UpgradeStructureExecution";
import { PlayerSpawner } from "./utils/PlayerSpawner";
import { WallLineExecution } from "./WallLineExecution";

export class Executor {
  // private random = new PseudoRandom(999)
  private random: PseudoRandom;

  constructor(
    private mg: Game,
    public readonly gameID: GameID,
    private clientID: ClientID | undefined,
  ) {
    // Add one to avoid id collisions with tribes.
    this.random = new PseudoRandom(simpleHash(gameID) + 1);
  }

  // For game snapshots: the random generator travels with the game.
  randomState(): PseudoRandom {
    return this.random;
  }

  // After a snapshot was restored: work on the restored game from now on.
  useGame(game: Game, random: PseudoRandom | null): void {
    this.mg = game;
    if (random !== null) this.random = random;
  }

  createExecs(turn: Turn): Execution[] {
    return turn.intents.map((i) => this.createExec(i));
  }

  createExec(intent: StampedIntent): Execution {
    // Late join is the one intent whose player does NOT exist yet — it is what
    // creates them — so it has to be handled before the lookup below.
    if (intent.type === "lateJoin") {
      return new LateJoinExecution(
        intent.playerID,
        intent.joinerClientID,
        intent.username,
        intent.clanTag,
      );
    }

    const player = this.mg.playerByClientID(intent.clientID);
    if (!player) {
      console.warn(`player with clientID ${intent.clientID} not found`);
      return new NoOpExecution();
    }

    // create execution
    switch (intent.type) {
      case "attack": {
        return new AttackExecution(
          intent.troops,
          player,
          intent.targetID,
          null,
        );
      }
      case "cancel_attack":
        return new RetreatExecution(player, intent.attackID);
      case "cancel_boat":
        return new BoatRetreatExecution(player, intent.unitID);
      case "move_warship":
        return new MoveWarshipExecution(
          player,
          intent.unitIds,
          intent.tile,
          intent.targetUnitId,
        );
      case "spawn":
        return new SpawnExecution(this.gameID, player.info(), intent.tile);
      case "boat":
        return new TransportShipExecution(player, intent.dst, intent.troops);
      case "allianceRequest":
        return new AllianceRequestExecution(player, intent.recipient);
      case "allianceReject":
        return new AllianceRejectExecution(intent.requestor, player);
      case "breakAlliance":
        return new BreakAllianceExecution(player, intent.recipient);
      case "pactRequest":
        return new PactRequestExecution(
          player,
          intent.recipient,
          BigInt(intent.penalty),
        );
      case "pactReply":
        return new PactReplyExecution(
          player,
          intent.requestor,
          intent.accepted,
        );
      case "breakPact":
        return new BreakPactExecution(player, intent.other);
      case "targetPlayer":
        return new TargetPlayerExecution(player, intent.target);
      case "emoji":
        return new EmojiExecution(player, intent.recipient, intent.emoji);
      case "donate_troops":
        return new DonateTroopsExecution(
          player,
          intent.recipient,
          intent.troops,
        );
      case "donate_gold":
        return new DonateGoldExecution(player, intent.recipient, intent.gold);
      case "donate_oil":
        return new DonateOilExecution(player, intent.recipient, intent.oil);
      case "embargo":
        return new EmbargoExecution(player, intent.targetID, intent.action);
      case "embargo_all":
        return new EmbargoAllExecution(player, intent.action);
      case "dev":
        return new DevExecution(player, intent.action, intent.value);
      case "set_budget":
        return new SetBudgetExecution(player, {
          housing: intent.housing,
          military: intent.military,
          trade: intent.trade,
        });
      case "build_unit": {
        // Water structures are built out at sea by a transport ship that must
        // sail there first (and can be sunk en route): the toll station always,
        // and an oil pump when it sits on a sea deposit. Land structures build
        // in place as usual.
        const atSea =
          intent.unit === UnitType.WaterTollStation ||
          ((intent.unit === UnitType.OilPump ||
            intent.unit === UnitType.Lighthouse) &&
            this.mg.isWater(intent.tile));
        if (atSea) {
          return new SeaBuildExecution(player, intent.unit, intent.tile);
        }
        // Wall drag-build: tile2 = drag start, tile = drag end → build the whole
        // line at once (endpoints charged, interior free). Non-drag wall builds
        // (no tile2) fall through to the normal single-wall path.
        if (intent.unit === UnitType.Wall && intent.tile2 !== undefined) {
          return new WallLineExecution(player, intent.tile2, intent.tile);
        }
        return new ConstructionExecution(
          player,
          intent.unit,
          intent.tile,
          intent.rocketDirectionUp,
          intent.count ?? 1,
          intent.shipClass,
          intent.srcTile,
        );
      }
      case "allianceExtension": {
        return new AllianceExtensionExecution(player, intent.recipient);
      }

      case "upgrade_structure":
        return new UpgradeStructureExecution(
          player,
          intent.unitId,
          intent.count ?? 1,
        );
      case "delete_unit":
        return new DeleteUnitExecution(player, intent.unitId);
      case "quick_chat":
        return new QuickChatExecution(
          player,
          intent.recipient,
          intent.quickChatKey,
          intent.target,
        );
      case "mark_disconnected":
        return new MarkDisconnectedExecution(player, intent.isDisconnected);
      case "toggle_pause":
        return new PauseExecution(player, intent.paused);
      default:
        throw new Error(`intent type ${intent} not found`);
    }
  }

  spawnTribes(numTribes: number): SpawnExecution[] {
    return new TribeSpawner(this.mg, this.gameID).spawnTribes(numTribes);
  }

  spawnPlayers(): SpawnExecution[] {
    return new PlayerSpawner(this.mg, this.gameID).spawnPlayers();
  }

  // A random-location spawn for a player who never picked a tile. Used at
  // spawn-phase end so someone who didn't choose still gets territory (a
  // SpawnExecution with no tile spawns at a random valid location).
  spawnPlayerExecution(playerInfo: PlayerInfo): SpawnExecution {
    return new SpawnExecution(this.gameID, playerInfo);
  }

  nationExecutions(): Execution[] {
    const execs: Execution[] = [];
    for (const nation of this.mg.nations()) {
      execs.push(new NationExecution(this.gameID, nation));
    }
    return execs;
  }
}
