import { UserSettings } from "../../core/game/UserSettings";

const settings = new UserSettings();

// Whether performance mode is on. UserSettings caches its reads, so this is
// cheap enough for the HUD panels that ask on every tick.
export function lowEndMode(): boolean {
  return settings.lowEndMode();
}
