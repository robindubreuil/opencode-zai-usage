/**
 * GLM Coding Plan pricing facts — the same on both plans.
 *
 * Sources: https://docs.z.ai/devpack/overview and
 * https://docs.bigmodel.cn/cn/coding-plan/overview (both checked 2026-12:
 * one credit table, one set of coefficients, one peak window, one Flash offer).
 * These are reference values for display only — never used to fabricate
 * live quota numbers, which always come from the monitoring API.
 */

export interface Multipliers {
  readonly input: number
  readonly cached: number
  readonly output: number
}

/** Standard credit multipliers per model, keyed by normalized model id. */
export const MODEL_MULTIPLIERS: Readonly<Record<string, Multipliers>> = {
  "glm-5.4": { input: 4.6, cached: 1.1, output: 16 },
  "glm-5.3": { input: 6.9, cached: 1.7, output: 24 },
  "glm-5.3-flash": { input: 2.3, cached: 0.56, output: 8 },
}

/**
 * Limited-time offer on docs.z.ai (Nov 24, 2026 – Jan 31, 2027; the docs extended it from
 * Dec 24): GLM-5.3-Flash usage charged at half its standard rate. The promo line drops out
 * on its own and names its last day from `endsAt`, never from a second copy of the date.
 */
export const FLASH_PROMO = { rate: 0.5, endsAt: Date.UTC(2027, 0, 31, 16) } as const // end of Jan 31, UTC+8

/** Older model ids mapped onto their current successor, so legacy ids still get a multiplier. */
const MODEL_ALIASES: Readonly<Record<string, string>> = {
  "glm-5.2": "glm-5.3",
  "glm-5.1": "glm-5.3",
  "glm-4.7": "glm-5.3-flash",
}

/** Resolve a model id to its canonical multiplier table key. */
export function canonicalModel(modelID: string): string | undefined {
  const normalized = modelID.toLowerCase().split(/[#?]/)[0].trim().split("/").pop()!.trim()
  return normalized in MODEL_MULTIPLIERS ? normalized : MODEL_ALIASES[normalized]
}

/** Display names for the multiplier table keys. */
export const MODEL_NAMES: Readonly<Record<string, string>> = {
  "glm-5.4": "GLM-5.4",
  "glm-5.3": "GLM-5.3",
  "glm-5.3-flash": "GLM-5.3-Flash",
}

export interface PlanCredits {
  readonly fiveHour: number
  readonly weekly: number
}

/** Credit allowances per plan tier. */
export const PLAN_CREDITS: Readonly<Record<string, PlanCredits>> = {
  lite: { fiveHour: 2_000, weekly: 10_000 },
  pro: { fiveHour: 12_000, weekly: 60_000 },
  max: { fiveHour: 28_000, weekly: 140_000 },
}

/** MCP tools (web search, web reader, zread) cost per call. */
export const MCP_CREDIT_PER_CALL = 1.2

/** Off-peak hours are charged at this fraction of the standard credit rate. */
export const OFF_PEAK_RATE = 0.5

// ---------------------------------------------------------------------------
// Peak window: Monday–Friday, 14:00–18:00 Singapore time (UTC+8, no DST).
// ---------------------------------------------------------------------------

const SGT_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 86_400_000

export interface PeakStatus {
  readonly peak: boolean
  /** UTC ms when the current status flips. */
  readonly transitionsAt: number
}

function sgtToUtc(date: Date, hour: number): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, 0, 0, 0) - SGT_OFFSET_MS
}

export function peakStatus(now: number = Date.now()): PeakStatus {
  const sgt = new Date(now + SGT_OFFSET_MS)
  const weekday = sgt.getUTCDay() // 0 Sun … 6 Sat
  const hour = sgt.getUTCHours()

  if (weekday >= 1 && weekday <= 5 && hour >= 14 && hour < 18) {
    return { peak: true, transitionsAt: sgtToUtc(sgt, 18) }
  }

  // Off-peak: the next weekday 14:00 SGT strictly after now.
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(sgt.getTime() + offset * DAY_MS)
    const candidateWeekday = day.getUTCDay()
    if (candidateWeekday < 1 || candidateWeekday > 5) continue
    const candidate = sgtToUtc(day, 14)
    if (candidate > now) return { peak: false, transitionsAt: candidate }
  }
  return { peak: false, transitionsAt: now } // unreachable: a weekday always occurs within 7 days
}
