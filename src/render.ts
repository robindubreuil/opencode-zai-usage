/**
 * Output rendering for Z.ai usage data.
 *
 * Pure module. Four surfaces, one set of formatting helpers:
 *  - renderMarkdown  → `zai_usage` tool output (token-efficient markdown)
 *  - renderPlain     → `/zai` TUI dialog (aligned plain text)
 *  - badgeText       → status-line badge (`ZAI 21% · 2h 41m · wk 1% · 5d 3h`)
 *
 * Quota limits are credit allowances (see docs.z.ai/devpack/overview), so
 * windows are labelled as credits and absolute values are derived from the
 * plan tier reported by the API — never invented.
 */

import type { ModelUsage, QuotaSnapshot, ToolUsage, WindowUsage } from "./zai"
import type { Waiting } from "./retry"
import { FLASH_PROMO, MCP_CREDIT_PER_CALL, MODEL_MULTIPLIERS, MODEL_NAMES, OFF_PEAK_RATE, PLAN_CREDITS, canonicalModel, peakStatus } from "./pricing"

export interface UsagePayload extends QuotaSnapshot {
  readonly platform?: "global" | "cn"
  readonly fetchedAt?: number
}

export interface MarkdownOptions {
  readonly model?: ModelUsage
  readonly tools?: ToolUsage
  readonly selectedModelID?: string
  /** Include the reference pricing block (detail mode). */
  readonly pricing?: boolean
  /** Leads the report — the outcome of a `wait: true` call. */
  readonly headline?: string
  readonly now?: number
}

export interface PlainOptions {
  readonly selectedModelID?: string
  /** Sessions on hold until a quota reset. */
  readonly waiting?: readonly Waiting[]
  readonly now?: number
}

/** A window counts as exhausted when the API reports it fully used. */
const EXHAUSTED_PCT = 100

export const isExhausted = (window: WindowUsage | undefined): boolean => (window?.percentage ?? 0) >= EXHAUSTED_PCT

const LABEL_5H = "5h credits"
const LABEL_WEEKLY = "Weekly credits"
const LABEL_MCP = "MCP tools"

const numberFormat = new Intl.NumberFormat("en-US")

export const thousands = (value: number): string => numberFormat.format(value)

export function short(value: number): string {
  if (value >= 1e9) return `${(value / 1e9).toFixed(1)}B`
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`
  return String(value)
}

export function bar(percentage: number, width = 10): string {
  const clamped = Math.min(100, Math.max(0, percentage))
  const filled = Math.round((clamped / 100) * width)
  return "█".repeat(filled) + "░".repeat(width - filled)
}

export function countdown(ms: number): string {
  if (ms <= 0) return "now"
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return "<1m"
  const days = Math.floor(minutes / 1_440)
  const hours = Math.floor((minutes % 1_440) / 60)
  const mins = minutes % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${mins}m`
}

/** Local clock time; includes the weekday when the reset is more than a day out. */
export function clock(at: number, now = Date.now()): string {
  const date = new Date(at)
  const time = date.toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit" })
  if (at - now >= 86_400_000) return `${date.toLocaleDateString("en-US", { weekday: "short" })} ${time}`
  return time
}

function monthDay(at: number): string {
  return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

/** `<countdown> (<clock>)`, e.g. `2h 41m (21:00)` or `3d 13h (Sat 15:02)`. */
function resetCell(resetAt: number | undefined, now: number): string {
  if (resetAt === undefined || resetAt <= now) return "—"
  return `${countdown(resetAt - now)} (${clock(resetAt, now)})`
}

/**
 * The time-boxed Flash discount (`GLM-5.3-Flash · 0.5× credits until Jan 31`), or nothing once
 * the offer has ended. The day comes from the cutoff itself, so the two cannot disagree.
 */
function promoLine(now: number): string | undefined {
  if (now >= FLASH_PROMO.endsAt) return undefined
  return `GLM-5.3-Flash · ${FLASH_PROMO.rate}× credits until ${monthDay(FLASH_PROMO.endsAt - 1)}`
}

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase()
}

function header(payload: UsagePayload): string {
  const plan = payload.plan ? ` — ${titleCase(payload.plan)}` : ""
  const region = payload.platform === "cn" ? " · CN" : ""
  return `### Z.ai Coding Plan${plan}${region}`
}

interface Row {
  readonly label: string
  readonly percentage: number
  readonly resetAt?: number
  readonly extra?: string
}

function rowsOf(payload: UsagePayload): Row[] {
  const rows: Row[] = []
  if (payload.fiveHour) rows.push({ label: LABEL_5H, ...payload.fiveHour })
  if (payload.weekly) rows.push({ label: LABEL_WEEKLY, ...payload.weekly })
  if (payload.mcp) {
    rows.push({
      label: LABEL_MCP,
      percentage: payload.mcp.percentage,
      resetAt: payload.mcp.resetAt,
      extra: `${thousands(payload.mcp.used)}/${thousands(payload.mcp.total)}`,
    })
  }
  return rows
}

/** Absolute credits derived from the API percentage and the documented plan allowance. */
function creditsLine(payload: UsagePayload, compact = false): string | undefined {
  const plan = payload.plan ? PLAN_CREDITS[payload.plan.toLowerCase()] : undefined
  if (!plan) return undefined
  const window = (pct: number | undefined, total: number) =>
    pct === undefined ? undefined : `≈${thousands(Math.round((pct / 100) * total))}/${thousands(total)}`
  const fiveHour = payload.fiveHour ? window(payload.fiveHour.percentage, plan.fiveHour) : undefined
  const weekly = payload.weekly ? window(payload.weekly.percentage, plan.weekly) : undefined
  const weeklyLabel = compact ? "wk" : "weekly"
  const parts = [
    fiveHour && `5h ${fiveHour}`,
    weekly && `${weeklyLabel} ${weekly}`,
  ].filter((part): part is string => part !== undefined)
  return parts.length > 0 ? parts.join(" · ") : undefined
}

// ---------------------------------------------------------------------------
// Pricing block (reference data from docs.z.ai/devpack/overview)
// ---------------------------------------------------------------------------

function sgtClock(at: number): string {
  // Transition instants are always at 14:00 or 18:00 SGT; render that fixed clock time.
  return new Date(at).toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit", timeZone: "Asia/Singapore" })
}

function modelLine(key: string, selected: boolean, plain: boolean): string {
  const entry = MODEL_MULTIPLIERS[key]
  if (!entry) return ""
  const marker = selected ? (plain ? " (selected)" : " **(selected)**") : ""
  return `- ${MODEL_NAMES[key] ?? key}${marker}: in ×${entry.input} · cached ×${entry.cached} · out ×${entry.output}`
}

function pricingLines(selectedModelID: string | undefined, now: number, plain: boolean): string[] {
  const status = peakStatus(now)
  const state = status.peak ? "peak — 1× credits" : `off-peak — ${OFF_PEAK_RATE}× credits`
  const verb = status.peak ? "ends" : "next peak"
  const when = `${sgtClock(status.transitionsAt)} SGT (${countdown(status.transitionsAt - now)})`
  const bold = (text: string) => (plain ? text : `**${text}**`)
  const selectedKey = selectedModelID !== undefined ? canonicalModel(selectedModelID) : undefined

  const lines = [
    `${bold("Pricing")} — peak hours Mon–Fri 14:00–18:00 SGT · off-peak ${OFF_PEAK_RATE}× · per docs.z.ai`,
    `- Now: ${bold(state)} — ${verb} ${when}`,
  ]
  for (const key of Object.keys(MODEL_MULTIPLIERS)) {
    const line = modelLine(key, key === selectedKey, plain)
    if (line) lines.push(line)
  }
  const promo = promoLine(now)
  if (promo) lines.push(`- Promo (limited-time offer): ${promo}`)
  lines.push(`- MCP tools (search/reader/zread): ${MCP_CREDIT_PER_CALL} credits/call`)
  return lines
}

// ---------------------------------------------------------------------------
// Tool output (markdown)
// ---------------------------------------------------------------------------

/** One line, only while a window is exhausted: nothing else tells the model that waiting is an option. */
function hintLine(payload: UsagePayload): string | undefined {
  const windows: string[] = []
  if (isExhausted(payload.fiveHour)) windows.push("5-hour")
  if (isExhausted(payload.weekly)) windows.push("weekly")
  if (windows.length === 0) return undefined
  const label = windows.join(" and ")
  return `${label.charAt(0).toUpperCase()}${label.slice(1)} window${windows.length > 1 ? "s" : ""} exhausted. Sessions on Z.ai resume by themselves at the reset; \`wait: true\` blocks until then.`
}

export function renderMarkdown(payload: UsagePayload, options: MarkdownOptions = {}): string {
  const now = options.now ?? Date.now()
  const lines: string[] = [header(payload), ""]
  if (options.headline) lines.push(options.headline, "")

  const table = rowsOf(payload).map((row) => {
    const extra = row.extra ? ` · \`${row.extra}\`` : ""
    const reset = row.label === LABEL_MCP && row.resetAt !== undefined ? monthDay(row.resetAt) : resetCell(row.resetAt, now)
    return `| ${row.label} | ${Math.round(row.percentage)}% \`${bar(row.percentage)}\`${extra} | ${reset} |`
  })
  lines.push(
    "| Window | Usage | Resets |",
    "| --- | --- | --- |",
    ...(table.length > 0 ? table : ["| no quota data returned | | |"]),
  )

  const credits = creditsLine(payload)
  if (credits) lines.push("", `**Credits**: ${credits}`)

  if (options.model) {
    const models = options.model.models
      .slice(0, 3)
      .map((entry) => `${entry.name} ${short(entry.tokens)}`)
      .join(" · ")
    lines.push("", `**24h usage**: ${thousands(options.model.tokens)} tokens · ${thousands(options.model.calls)} calls${models ? ` — ${models}` : ""}`)
  }
  if (options.tools && (options.tools.searches > 0 || options.tools.webReads > 0 || options.tools.zread > 0)) {
    lines.push(`**24h tools**: ${thousands(options.tools.searches)} searches · ${thousands(options.tools.webReads)} web reads · ${thousands(options.tools.zread)} zread`)
  }

  // Pricing facts are documented for the global plan only.
  if (options.pricing && payload.platform !== "cn") {
    lines.push("", ...pricingLines(options.selectedModelID, now, false))
  }
  const hint = options.headline ? undefined : hintLine(payload)
  if (hint) lines.push("", hint)
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// TUI dialog (plain text, narrow-safe: every line fits ~50 columns)
// ---------------------------------------------------------------------------

function pricingPlain(selectedModelID: string | undefined, now: number): string[] {
  const status = peakStatus(now)
  // SGT, to match the legend line right below it; the countdown carries the local "when".
  const transition = `${sgtClock(status.transitionsAt)} SGT (in ${countdown(status.transitionsAt - now)})`
  const lines = [
    status.peak ? `Peak 1× · ends ${transition}` : `Off-peak 0.5× · next peak ${transition}`,
    "  peak = Mon–Fri 14:00–18:00 SGT · docs.z.ai",
  ]
  const selectedKey = selectedModelID !== undefined ? canonicalModel(selectedModelID) : undefined
  for (const key of Object.keys(MODEL_MULTIPLIERS)) {
    const entry = MODEL_MULTIPLIERS[key]
    const prefix = key === selectedKey ? "* " : ""
    lines.push(`${prefix}${MODEL_NAMES[key] ?? key} · in ${entry.input} · cached ${entry.cached} · out ${entry.output}`)
  }
  const promo = promoLine(now)
  if (promo) lines.push(`Promo · ${promo}`)
  const legend = selectedKey !== undefined ? " · * = selected" : ""
  lines.push(`MCP tools · ${MCP_CREDIT_PER_CALL} credits/call${legend}`)
  return lines
}

/** `5h → 14:03 ×2`: one line per window and wake time, sessions counted. */
function resumeLines(waiting: readonly Waiting[], now: number): string[] {
  const counts = new Map<string, number>()
  for (const entry of waiting) {
    const line = `${entry.window === "fiveHour" ? "5h" : "weekly"} → ${clock(entry.at, now)}`
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  return [...counts].map(([line, count]) => (count > 1 ? `${line} ×${count}` : line))
}

export function renderPlain(payload: UsagePayload, options: PlainOptions = {}): string {
  const now = options.now ?? Date.now()
  const lines: string[] = [header(payload).replace(/^### /, ""), ""]

  const row = (label: string, percentage: number, tail: string) =>
    `${label.padEnd(5)}${String(Math.round(percentage)).padStart(3)}% ${bar(percentage)}  ${tail}`.trimEnd()

  if (payload.fiveHour) {
    const window = payload.fiveHour
    const tail = window.resetAt !== undefined && window.resetAt > now ? `in ${countdown(window.resetAt - now)} → ${clock(window.resetAt, now)}` : ""
    lines.push(row("5h", window.percentage, tail))
  }
  if (payload.weekly) {
    const window = payload.weekly
    const tail = window.resetAt !== undefined && window.resetAt > now ? `in ${countdown(window.resetAt - now)} → ${clock(window.resetAt, now)}` : ""
    lines.push(row("week", window.percentage, tail))
  }
  if (payload.mcp) {
    const mcp = payload.mcp
    const reset = mcp.resetAt !== undefined && mcp.resetAt > now ? ` · resets ${monthDay(mcp.resetAt)}` : ""
    lines.push(row("mcp", mcp.percentage, `${thousands(mcp.used)}/${thousands(mcp.total)}${reset}`))
  }

  const credits = creditsLine(payload, true)
  if (credits) lines.push("", `Credits  ${credits}`)

  if (payload.platform === "global") {
    lines.push("", ...pricingPlain(options.selectedModelID, now))
  }

  const resuming = options.waiting?.filter((entry) => entry.at > now) ?? []
  if (resuming.length > 0) lines.push("", "Resuming by itself (Esc stops the wait):", ...resumeLines(resuming, now).map((line) => `  ${line}`))
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// Status-line badge
// ---------------------------------------------------------------------------

/** `<pct>%` plus the reset countdown while it is still in the future. */
function windowText(window: WindowUsage, now: number, withReset = true): string {
  const suffix = withReset && window.resetAt !== undefined && window.resetAt > now ? ` · ${countdown(window.resetAt - now)}` : ""
  return `${Math.round(window.percentage)}%${suffix}`
}

/** Sessions still on hold: the soonest wake time, and how many wait. */
function liveWaiting(waiting: readonly Waiting[], now: number): Waiting[] {
  return waiting.filter((entry) => entry.at > now).sort((a, b) => a.at - b.at)
}

/** Options for {@link badgeText}. */
export interface BadgeOptions {
  /**
   * Columns the badge may take. Tags are left out, least important first, until it fits;
   * with nothing left but the `ZAI` label it is not shown at all.
   */
  maxWidth?: number
}

/** Terminal columns of a badge: every character in it is one column wide. */
const cols = (text: string) => [...text].length

/**
 * Compact badge for the footer's status slot, where it shares one cell with
 * the directory. At rest the 5-hour window, then the weekly one:
 * `ZAI 21% · 2h 41m · wk 1% · 5d 3h`, plus ` · peak` during peak hours.
 * While sessions wait, when they resume takes the countdowns' place — it is
 * the reset that matters now: `ZAI 21% · wk 1% · resume 19:39`.
 *
 * Given `maxWidth`, the badge steps down to what fits: the peak tag and the
 * weekly countdown go first, then the 5-hour countdown, then the weekly
 * percentage, then (while sessions wait) everything but the resume time.
 */
export function badgeText(
  payload: UsagePayload,
  now: number = Date.now(),
  waiting: readonly Waiting[] = [],
  options: BadgeOptions = {},
): string | undefined {
  const fiveHour = payload.fiveHour
  const weekly = payload.weekly
  if (!fiveHour && !weekly) return undefined
  const held = liveWaiting(waiting, now)
  const resume = held.length > 0 ? `resume ${clock(held[0].at, now)}${held.length > 1 ? ` ×${held.length}` : ""}` : undefined
  const line = (...tags: (string | false | undefined)[]) => `ZAI ${tags.filter(Boolean).join(" · ")}`
  const atRest = resume === undefined
  const five = fiveHour && windowText(fiveHour, now, atRest)
  const week = weekly && `wk ${windowText(weekly, now, atRest)}`
  const fiveOnly = fiveHour && `${Math.round(fiveHour.percentage)}%`
  const weekOnly = weekly && `wk ${Math.round(weekly.percentage)}%`
  const peak = peakStatus(now).peak && "peak"
  const bare = line(fiveOnly ?? weekOnly)
  const ladder =
    resume === undefined
      ? [line(five, week, peak), line(five, week), line(five, weekOnly), line(fiveOnly, weekOnly), bare]
      : [line(five, week, peak, resume), line(five, week, resume), five && line(five, resume), `ZAI · ${resume}`, bare]
  return ladder.find((text) => text !== undefined && (options.maxWidth === undefined || cols(text) <= options.maxWidth))
}

/** Badge color from the most consumed window, so a busy week still turns the badge mid-window. A session on hold is handled, so it warns rather than alarms. */
export function badgeLevel(payload: UsagePayload, waiting: readonly Waiting[] = []): "normal" | "warning" | "error" {
  if (waiting.some((entry) => entry.at > Date.now())) return "warning"
  const percentage = Math.max(payload.fiveHour?.percentage ?? 0, payload.weekly?.percentage ?? 0)
  if (percentage >= 90) return "error"
  if (percentage >= 60) return "warning"
  return "normal"
}
