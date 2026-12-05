// Scenarios: a game with a story. The map and teams are set up as usual; the
// scenario adds its own cast (zombie hordes, infected zones) and its own
// events on top, through ScenarioExecution.
export enum Scenario {
  // Hordes rise out of the wilderness in waves and overrun whatever they reach.
  Zombies = "Zombies",
  // The world starts sealed off and infected. Outbreaks thin your people until
  // you win the land back.
  Pandemic = "Pandemic",
}

// Ticks between two waves / outbreaks (10 ticks = 1 second).
export const SCENARIO_WAVE_INTERVAL_TICKS = 1200;
// The first wave comes this long after the spawn phase.
export const SCENARIO_FIRST_WAVE_DELAY_TICKS = 150;

// Intensity is a percentage: 100 is the scenario as designed.
export const SCENARIO_INTENSITY_MIN_PERCENT = 40;
export const SCENARIO_INTENSITY_MAX_PERCENT = 400;

// Adaptive difficulty: how far one evaluation moves the intensity, as a
// percentage of the chosen difficulty's base. It climbs slower than it falls,
// so a team that gets hammered recovers.
export const SCENARIO_ADAPT_UP_PERCENT = 15;
export const SCENARIO_ADAPT_DOWN_PERCENT = 25;
