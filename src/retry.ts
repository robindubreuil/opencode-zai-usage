/**
 * Retry policy for Z.ai failures — pure: no host imports, no I/O, injectable clock and RNG.
 *
 * The host asks plugins once per failed attempt with its own decision and lets the last
 * plugin override it (`session.retry` hook). Everything here decides that override:
 *
 *  - classify()    maps a provider error to a plan
 *  - RetryPolicy   turns a plan into a decision and spaces the wake-ups this server schedules
 *
 * Error facts: https://docs.z.ai/api-reference/api-code (checked 2026-12). Reset stamps in
 * error bodies are zone-less Beijing wall-clock time (UTC+8) — five independent
 * measurements agree; Z.ai documents no zone.
 */

import { peakStatus } from "./pricing"
import type { Platform, WindowUsage } from "./zai"

/** The slice of the host's error the policy reads — structural, so tests need no host types. */
export interface ErrorLike {
  readonly type?: string
  readonly message?: string
  readonly status?: number
  /** Raw response body, whatever its encoding. */
  readonly response?: { readonly body?: string }
  /** Provider-requested wait counted from the failure (the host fills it from Retry-After). */
  readonly retryAfterMs?: number
}

export type QuotaWindow = "fiveHour" | "weekly"

interface QuotaPlan {
  readonly kind: "quota"
  readonly window: QuotaWindow
  /** The limiter's own stamp when the error names one. */
  readonly resetAt?: number
  /** Wait the provider asked for, as a fallback when it named no stamp. */
  readonly retryAfterMs?: number
}

export type Plan =
  | QuotaPlan
  /** Concurrency limit (1302) or overload (1305): a longer wait recovers better than a quick one. */
  | { readonly kind: "rate-limit" }
  /** Anything else the host still retries: transport, 5xx, malformed replies. */
  | { readonly kind: "transient" }
  /** Permanent until the user acts — retrying only adds request frequency. */
  | { readonly kind: "terminal" }

/** A quota wait ends this long after the stated reset: arriving early only re-hits the limit and spends a retry. */
export const RESET_GRACE_MS = 60_000
/** Random extra wait, so sessions that share nothing but the reset instant (other hosts, other tools) do not resume in lockstep. */
export const WAKE_SPREAD_MS = 120_000
/** Minimum spacing between two wake-ups this server schedules for the same reset. */
export const MIN_GAP_MS = 10_000
/** Longest automatic hold. Further out the session fails fast, with the reset time in its error. */
export const MAX_HOLD_MS = 24 * 60 * 60_000
/** Distinct resets a session may wait for: a window that is burnt again at once must not hold it for hours. */
export const MAX_WAITS_PER_SESSION = 3
/** When the reset is past but the limit still answers, ask again this often … */
export const DUE_RETRY_MS: readonly [number, number] = [2 * 60_000, 5 * 60_000]
/** … at most this many times per stamp, then fail fast. */
export const MAX_DUE_RETRIES = 4
/** The tail's own wait never exceeds this; spacing a tail out from other sessions' may add TAIL_MAX_PUSH_MS. */
export const TAIL_MAX_MS = 60_000
/** A tail may be pushed back this far to respect MIN_GAP_MS, so many sessions cannot delay each other without bound. */
const TAIL_MAX_PUSH_MS = 20_000
/** Same bound for a re-arm, whose own spread is already minutes. */
const DUE_MAX_PUSH_MS = 60_000
/** Planned wake-ups older than this stop influencing new ones. */
const REGISTRY_KEEP_MS = 10 * 60_000
/** Ledger entries beyond this are dropped wholesale; one entry is tiny and only quota errors write one. */
const LEDGER_MAX = 10_000

/** Documented caps of the 5-hour window. */
const FIVE_HOUR_CODES = new Set([1308, 1316, 1318, 1320])
/** Documented caps of the 7-day window. */
const WEEKLY_CODES = new Set([1310, 1317, 1319, 1321])
/** Concurrency/rate limit (1302) and overload (1305). */
const THROTTLE_CODES = new Set([1302, 1305])
/** No balance (1113), plan expired (1309), model not in the plan (1311), fair-usage flag (1313), enterprise-only resources (1314, 1315). */
const TERMINAL_CODES = new Set([1113, 1309, 1311, 1313, 1314, 1315])
/** Requests the provider rejects as they are: retrying the same one is pointless. */
const TERMINAL_STATUS = new Set([400, 401, 402, 403, 404, 413])

const SECOND = 1_000

/** `"code":"1308"` (OpenAI and BigModel shapes) or `"code":1308` (Anthropic shape), followed by a delimiter. */
function readCode(body: string | undefined, message: string | undefined): number | undefined {
  for (const text of [body, message]) {
    if (!text) continue
    const match = /"code"\s*:\s*"?(\d{1,4})"?(?=[,\s}\]])/.exec(text)
    if (match) return Number(match[1])
  }
  return undefined
}

// `2026-11-29 09:03:03`, with `T` or `_` instead of the space (the latter seen once in the wild),
// optionally with an explicit zone; without one it is Beijing wall-clock time.
const STAMP = /(\d{4})-(\d{2})-(\d{2})[ T_-](\d{1,2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?/

/** Epoch ms of the first reset stamp in `text`, or undefined when there is none or it is not a real date. */
export function parseReset(text: string | undefined): number | undefined {
  if (!text) return undefined
  const match = STAMP.exec(text)
  if (!match) return undefined
  const [year, month, day, hour, minute] = match.slice(1, 6).map(Number)
  const wall = Date.UTC(year, month - 1, day, hour, minute, Number(match[6] ?? 0))
  const date = new Date(wall)
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute
  ) {
    return undefined
  }
  const zone = match[7]
  if (!zone) return wall - 8 * 60 * 60_000
  const digits = zone === "Z" ? "0000" : zone.slice(1).replace(":", "")
  const offset = (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2))) * 60_000
  return wall - (zone.startsWith("-") ? -offset : offset)
}

const stampOf = (body: string | undefined, message: string | undefined): number | undefined =>
  parseReset(body) ?? parseReset(message)

/** Map a provider error to a plan. Known Z.ai codes win; status and the host's type classify the rest. */
export function classify(error: ErrorLike): Plan {
  const body = error.response?.body
  const message = error.message
  const code = readCode(body, message)
  const status = error.status
  if (code !== undefined) {
    if (TERMINAL_CODES.has(code)) return { kind: "terminal" }
    if (FIVE_HOUR_CODES.has(code)) return { kind: "quota", window: "fiveHour", resetAt: stampOf(body, message) }
    if (WEEKLY_CODES.has(code)) return { kind: "quota", window: "weekly", resetAt: stampOf(body, message) }
    if (THROTTLE_CODES.has(code)) return { kind: "rate-limit" }
  }
  if (status !== undefined && TERMINAL_STATUS.has(status)) return { kind: "terminal" }
  if (error.type === "provider.quota" || error.type === "provider.rate-limit" || status === 429) {
    const resetAt = stampOf(body, message)
    if (resetAt !== undefined || error.type === "provider.quota") {
      const text = `${message ?? ""}\n${body ?? ""}`
      return {
        kind: "quota",
        window: /weekly|month|7[- ]day/i.test(text) ? "weekly" : "fiveHour",
        resetAt,
        retryAfterMs: error.retryAfterMs,
      }
    }
    return { kind: "rate-limit" }
  }
  return { kind: "transient" }
}

/** Spaces the wake-ups one server schedules, so a fan-out never retries in lockstep. */
export class WakeRegistry {
  private readonly planned = new Map<string, number[]>()

  constructor(
    private readonly minGapMs = MIN_GAP_MS,
    private readonly keepMs = REGISTRY_KEEP_MS,
  ) {}

  /** Forget wake-ups too far in the past to collide with a new one. */
  prune(now: number): void {
    for (const [key, times] of this.planned) {
      const live = times.filter((at) => at >= now - this.keepMs)
      if (live.length === 0) this.planned.delete(key)
      else if (live.length !== times.length) this.planned.set(key, live)
    }
  }

  /**
   * The first instant at or after `earliest` that sits `minGapMs` away from every wake-up already
   * planned for `key`. Past `maxPushMs` the bound wins over the spacing.
   */
  schedule(key: string, earliest: number, now: number, maxPushMs = Number.POSITIVE_INFINITY): number {
    const times = this.planned.get(key) ?? []
    let at = earliest
    for (let guard = 0; guard < LEDGER_MAX; guard++) {
      const clash = times.find((other) => Math.abs(other - at) < this.minGapMs)
      if (clash === undefined || at - earliest >= maxPushMs) break
      at = clash + this.minGapMs
    }
    times.push(at)
    this.planned.set(key, times)
    return at
  }
}

/** Mirrors the host's `SessionRetryDecision`. */
export interface Decision {
  readonly retry: boolean
  readonly delay?: number
}

/** A session put on hold until a quota reset. */
export interface Waiting {
  readonly sessionID: string
  readonly window: QuotaWindow
  /** The reset being waited for; absent when the error named none. */
  readonly resetAt?: number
  /** When the session asks again. */
  readonly at: number
}

export interface DecideInput {
  readonly providerID: string
  readonly sessionID: string
  readonly plan: Plan
  /** The host's counter for the coming retry; 2 is the first one. */
  readonly attempt: number
  /** The host's own decision. */
  readonly base: Decision
  /** Now, in the provider's clock (see the skew handling in `index.ts`). */
  readonly now: number
  /** Last known windows — the fallback reset time when the error names none. */
  readonly snapshot?: { readonly fiveHour?: WindowUsage; readonly weekly?: WindowUsage }
  readonly platform?: Platform
}

export interface DecisionResult {
  readonly decision: Decision
  /** Present when this decision put the session on hold for a quota reset. */
  readonly waiting?: Waiting
}

/** The reset a quota plan waits for. The error's own stamp rules. The usage API stands in only when the error names none: a stamp in the past means the limiter runs late, and the API may already describe the next window. */
function resetOf(plan: QuotaPlan, snapshot: DecideInput["snapshot"], now: number): number | undefined {
  const future = (at: number | undefined): number | undefined => (at !== undefined && at > now ? at : undefined)
  return (
    future(plan.resetAt) ??
    future(plan.resetAt === undefined ? snapshot?.[plan.window]?.resetAt : undefined) ??
    future(plan.retryAfterMs !== undefined && plan.retryAfterMs > 0 ? now + plan.retryAfterMs : undefined)
  )
}

/**
 * The hold a scheduled retry of `error` puts `sessionID` on, at the host's
 * instant — absent unless it waits for a quota reset.
 *
 * The retry hook runs in the session's own location only, but its event
 * reaches every location's plugin instance, so each lists the hold from it.
 */
export function holdOf(sessionID: string, error: ErrorLike, at: number, snapshot: DecideInput["snapshot"], now: number): Waiting | undefined {
  const plan = classify(error)
  if (plan.kind !== "quota") return undefined
  return { sessionID, window: plan.window, resetAt: resetOf(plan, snapshot, now) ?? plan.resetAt, at }
}

export interface PolicyOptions {
  readonly random?: () => number
  /** Hold through peak hours (global plan only): credits cost half off-peak. */
  readonly deferPeak?: boolean
}

export class RetryPolicy {
  private readonly registry = new WakeRegistry()
  /** Resets each session has waited for, in whole seconds. */
  private readonly waits = new Map<string, Set<number>>()
  /** Re-arms so far, per session and stamp. */
  private readonly dues = new Map<string, number>()

  constructor(private readonly options: PolicyOptions = {}) {}

  decide(input: DecideInput): DecisionResult {
    const { plan, base, now } = input
    const random = this.options.random ?? Math.random
    this.registry.prune(now)

    if (plan.kind === "terminal") return { decision: base.retry ? { retry: false } : base }
    if (plan.kind === "quota") return this.quota(plan, input, random)

    // Rate limits and transient failures keep the host's short ramp and only get a longer tail
    // once retries pile up: a blip costs nothing, an outage of a few minutes no longer kills the
    // step. Host ramp (opencode 2.6.7): min(2 s × 2^(n-1), 10 s), jittered ±20 % — about 2, 4, 8,
    // then 10 s — for at most ten retries.
    if (!base.retry) return { decision: base }
    const rateLimit = plan.kind === "rate-limit"
    const attempt = Number.isFinite(input.attempt) ? input.attempt : 2
    const from = rateLimit ? 3 : 5
    // Jittered up to half, then capped, so the cap holds for every draw.
    const floor =
      attempt >= from ? Math.min(TAIL_MAX_MS, (rateLimit ? 10 : 5) * SECOND * 2 ** (attempt - from) * (1 + random() / 2)) : 0
    const earliest = now + Math.max(base.delay ?? 0, floor)
    const at = this.registry.schedule(`${input.providerID}:tail`, earliest, now, TAIL_MAX_PUSH_MS)
    return { decision: { retry: true, delay: at - now } }
  }

  private quota(plan: QuotaPlan, input: DecideInput, random: () => number): DecisionResult {
    const { sessionID, providerID, now } = input
    const resetAt = resetOf(plan, input.snapshot, now)
    const stamp = plan.resetAt === undefined ? undefined : Math.floor(plan.resetAt / SECOND)
    const key = `${providerID}:${plan.window}:${stamp ?? "none"}`
    const hold = (at: number, resetAt: number | undefined): DecisionResult => ({
      decision: { retry: true, delay: at - now },
      waiting: { sessionID, window: plan.window, resetAt, at },
    })

    if (resetAt !== undefined) {
      const reset = Math.floor(resetAt / SECOND)
      const waited = this.waits.get(sessionID)
      const capped = !waited?.has(reset) && (waited?.size ?? 0) >= MAX_WAITS_PER_SESSION
      if (resetAt - now > MAX_HOLD_MS || capped) return { decision: { retry: false } }

      const spread = (target: number) => target + RESET_GRACE_MS + random() * WAKE_SPREAD_MS
      let wake = spread(resetAt)
      if (this.options.deferPeak && input.platform !== "cn") {
        const peak = peakStatus(wake)
        if (peak.peak && peak.transitionsAt - now <= MAX_HOLD_MS) wake = spread(peak.transitionsAt)
      }
      if (this.waits.size >= LEDGER_MAX) this.waits.clear()
      this.waits.set(sessionID, waited ?? new Set([reset]))
      waited?.add(reset)
      return hold(this.registry.schedule(key, wake, now), resetAt)
    }

    // The reset is past (or unnamed) and the limit still answers: the limiter runs late, or
    // the fresh budget is already gone. Ask again a few times, spaced, then give up.
    const dueKey = `${sessionID}:${stamp ?? "none"}`
    const dues = this.dues.get(dueKey) ?? 0
    if (dues >= MAX_DUE_RETRIES) return { decision: { retry: false } }
    if (this.dues.size >= LEDGER_MAX) this.dues.clear()
    this.dues.set(dueKey, dues + 1)
    const [shortest, longest] = DUE_RETRY_MS
    return hold(
      this.registry.schedule(key, now + shortest + random() * (longest - shortest), now, DUE_MAX_PUSH_MS),
      plan.resetAt,
    )
  }
}
