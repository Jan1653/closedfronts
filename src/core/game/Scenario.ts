// Scenarios: a game with a story. The map and teams are set up as usual; the
// scenario brings its own enemy (zombie hordes, infected zones, a holy
// empire) and its own events on top, through ScenarioExecution.
export enum Scenario {
  // Hordes rise near the players in waves, march on them and turn their
  // people into more zombies.
  Zombies = "Zombies",
  // The world is infected. The infection creeps across borders and breaks
  // out inside your own land until you win the world back.
  Pandemic = "Pandemic",
  // One giant holy empire against everyone, with its order of knights.
  HolyEmpire = "HolyEmpire",
}

// The empire's name on the map. A proper name, so it is not translated.
export const HOLY_EMPIRE_NAME = "Heiliges Reich";

// Ticks between two waves / outbreaks / crusades (10 ticks = 1 second).
export const SCENARIO_WAVE_INTERVAL_TICKS = 1200;
// The first wave comes this long after the spawn phase: time to take some
// land and raise an army. At 15 seconds a horde ate players before they moved.
export const SCENARIO_FIRST_WAVE_DELAY_TICKS = 450;
// How often the infection creeps across a border.
export const SCENARIO_INFECTION_INTERVAL_TICKS = 50;

// Intensity is a percentage: 100 is the scenario as designed.
export const SCENARIO_INTENSITY_MIN_PERCENT = 40;
export const SCENARIO_INTENSITY_MAX_PERCENT = 400;

// With a game director running, how far one wave's evaluation moves the
// intensity, as a percentage of the chosen difficulty's base. It climbs
// slower than it falls, so a team that gets hammered recovers.
export const SCENARIO_ADAPT_UP_PERCENT = 15;
export const SCENARIO_ADAPT_DOWN_PERCENT = 25;
