// The state budget: what share of a player's income (their GDP) is invested in
// each area instead of landing in the treasury. Whole percentages only, so the
// simulation stays deterministic.
export interface Budget {
  // Housing: more people fit, and the population grows faster.
  housing: number;
  // Military: attacks advance faster.
  military: number;
  // Trade: trade ships and trains pay more.
  trade: number;
}

export const BUDGET_AREAS = ["housing", "military", "trade"] as const;
export type BudgetArea = (typeof BUDGET_AREAS)[number];

// Most that can go into one area. Three areas at the cap leave 10% of income.
export const BUDGET_MAX_PER_AREA = 30;

// Bonus per invested percentage point, in tenths of a percent.
// 30% housing: +24% max troops, +30% growth. 30% military: +45% attack speed.
// 30% trade: +60% trade and train gold.
export const HOUSING_MAX_TROOPS_PERMILLE = 8;
export const HOUSING_GROWTH_PERMILLE = 10;
export const MILITARY_SPEED_PERMILLE = 15;
export const TRADE_GOLD_PERMILLE = 20;

// A level creeps one point toward its target every this many ticks: money
// takes time to turn into houses and barracks, so flicking a slider in the
// middle of a fight does not pay off at once.
export const BUDGET_RAMP_TICKS = 20;

// GDP is re-measured every this many ticks.
export const GDP_WINDOW_TICKS = 50;

export const ZERO_BUDGET: Readonly<Budget> = {
  housing: 0,
  military: 0,
  trade: 0,
};

function clampArea(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(BUDGET_MAX_PER_AREA, Math.floor(value)));
}

export function clampBudget(b: Budget): Budget {
  return {
    housing: clampArea(b.housing),
    military: clampArea(b.military),
    trade: clampArea(b.trade),
  };
}

export function budgetTotal(b: Budget): number {
  return b.housing + b.military + b.trade;
}

// One number on the wire instead of an object: cheap to diff every tick.
export function packBudget(b: Budget): number {
  return b.housing + b.military * 100 + b.trade * 10_000;
}

export function unpackBudget(packed: number | undefined): Budget {
  const n = Math.max(0, Math.floor(packed ?? 0));
  return clampBudget({
    housing: n % 100,
    military: Math.floor(n / 100) % 100,
    trade: Math.floor(n / 10_000) % 100,
  });
}
