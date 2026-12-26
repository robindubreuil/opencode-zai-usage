/**
 * Dev-only checks (not shipped):
 *
 *   npx tsx scripts/smoke.ts [global|cn]
 *
 * Pure checks of the retry policy and the renderers always run and exit 1 on failure.
 * The live part reads a token from ZHIPU_API_KEY/ZAI_API_KEY or OpenCode's auth store,
 * prints parsed output — never the token — and is skipped without one.
 */

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { FLASH_PROMO } from "../src/pricing"
import { badgeLevel, badgeText, clock, countdown, renderMarkdown, renderPlain, type UsagePayload } from "../src/render"
import type { UsageSnapshot } from "../src/rpc"
import {
  DUE_RETRY_MS,
  MAX_DUE_RETRIES,
  MAX_HOLD_MS,
  MAX_WAITS_PER_SESSION,
  MIN_GAP_MS,
  RESET_GRACE_MS,
  RetryPolicy,
  TAIL_MAX_MS,
  WAKE_SPREAD_MS,
  classify,
  holdOf,
  parseReset,
  type DecideInput,
  type Plan,
  type Waiting,
} from "../src/retry"
import { QuotaStore } from "../src/store"
import { ZaiError, failureOf, fetchModelUsage, fetchQuotaSnapshot, fetchToolUsage, type Platform, type QuotaSnapshot } from "../src/zai"
import { mock } from "node:test"

// ---------------------------------------------------------------------------
// Pure checks
// ---------------------------------------------------------------------------

let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) return
  failed++
  console.error(`✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const between = (value: number, low: number, high: number) => value >= low && value <= high

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** Sat Nov 28 2026, 20:00 Beijing. */
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0)
/** `2026-11-29 09:03:03` Beijing. */
const RESET_5H = Date.UTC(2026, 10, 29, 1, 3, 3)
/** `2026-12-14 22:26:11` Beijing — the real weekly sample. */
const RESET_WEEKLY = Date.UTC(2026, 11, 14, 14, 26, 11)
const fixed = (value: number) => () => value
const base = { retry: true as const, delay: 2_000 }
const input = (plan: Plan, extra: Partial<DecideInput> = {}): DecideInput => ({
  providerID: "zai-coding-plan",
  sessionID: "ses_a",
  plan,
  attempt: 2,
  base,
  now: NOW,
  ...extra,
})

// --- classification --------------------------------------------------------

// The three real bodies from opencode.db.
const body1308 = JSON.stringify({
  error: { code: "1308", message: "Usage limit reached for 5 hour. Your limit will reset at 2026-11-29 09:03:03" },
})
const body1310 = JSON.stringify({
  error: { code: "1310", message: "Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-12-14 22:26:11" },
})
const body1302 = JSON.stringify({ error: { code: "1302", message: "Rate limit reached for requests" } })

check("1308 → 5-hour quota with a Beijing-time stamp", same(classify({ type: "provider.quota", status: 429, response: { body: body1308 } }), { kind: "quota", window: "fiveHour", resetAt: RESET_5H }))
check("1310 → weekly quota", same(classify({ type: "provider.quota", status: 429, response: { body: body1310 } }), { kind: "quota", window: "weekly", resetAt: RESET_WEEKLY }))
check("1302 → rate limit", same(classify({ type: "provider.rate-limit", status: 429, response: { body: body1302 } }), { kind: "rate-limit" }))
check("1305 overload → rate limit", same(classify({ status: 503, response: { body: '{"error":{"code":"1305"}}' } }), { kind: "rate-limit" }))

// Other official shapes.
const quotaError = (body: string) => classify({ type: "provider.quota", status: 429, response: { body } })
check("1318 with the plural 'Resets at'", same(quotaError('{"error":{"code":"1318","message":"Resets at 2026-12-14 18:39:10"}}'), { kind: "quota", window: "fiveHour", resetAt: Date.UTC(2026, 11, 14, 10, 39, 10) }))
check("Chinese BigModel body", same(quotaError('{"error":{"code":"1308","message":"已达到 5 小时用量上限，将在 2026-09-06 09:04:58 重置。"}}'), { kind: "quota", window: "fiveHour", resetAt: Date.UTC(2026, 8, 6, 1, 4, 58) }))
check("underscore date separator", parseReset("resets at 2026-12-14_18:39:10") === Date.UTC(2026, 11, 14, 10, 39, 10))
check("explicit zone wins over Beijing", parseReset("resets at 2026-11-29T01:03:03Z") === RESET_5H)
check("explicit numeric zone", parseReset("2026-11-29 09:03:03+08:00") === RESET_5H)
check("Anthropic shape, numeric code", same(quotaError('{"type":"error","error":{"type":"rate_limit_error","code":1310,"message":"[1310][x] weekly"}}'), { kind: "quota", window: "weekly" }))
check("1317 is a 7-day cap", same(quotaError('{"error":{"code":"1317"}}'), { kind: "quota", window: "weekly" }))
check("impossible date → no stamp", parseReset("reset at 2026-13-45 00:00:00") === undefined)
check("no stamp in prose", parseReset("Rate limit reached for requests") === undefined)
check("5-digit code is not truncated to a known one", same(classify({ status: 429, response: { body: '{"error":{"code":"13081"}}' } }), { kind: "rate-limit" }))
check("host says quota, error names no stamp", same(quotaError('{"error":{"code":"13081"}}'), { kind: "quota", window: "fiveHour" }))

// Terminal: retrying only adds request frequency.
for (const code of [1113, 1309, 1311, 1313, 1314, 1315]) {
  check(`${code} is terminal`, same(classify({ status: 429, response: { body: `{"error":{"code":"${code}"}}` } }), { kind: "terminal" }))
}
for (const status of [400, 401, 402, 403, 404, 413]) {
  check(`${status} without a code is terminal`, same(classify({ status, message: "nope" }), { kind: "terminal" }))
}

// No code at all: status and the host's type decide.
check("provider.quota names a weekly reset", same(classify({ type: "provider.quota", status: 429, message: "Weekly limit reached, resets at 2026-12-14 22:26:11" }), { kind: "quota", window: "weekly", resetAt: RESET_WEEKLY }))
check("429 without a stamp is a rate limit", same(classify({ status: 429 }), { kind: "rate-limit" }))
check("provider.rate-limit", same(classify({ type: "provider.rate-limit" }), { kind: "rate-limit" }))
check("transport error is transient", same(classify({ type: "provider.transport", message: "ECONNRESET" }), { kind: "transient" }))
check("malformed body on a 5xx is transient", same(classify({ status: 502, response: { body: "<html>bad gateway" } }), { kind: "transient" }))

// --- decisions -------------------------------------------------------------

{
  const policy = new RetryPolicy({ random: fixed(0) })
  const plan = classify({ type: "provider.quota", status: 429, response: { body: body1308 } })
  const first = policy.decide(input(plan))
  check("hold wakes at reset + grace", same(first.decision, { retry: true, delay: RESET_5H + RESET_GRACE_MS - NOW }), first)
  check("hold reports what it waits for", same(first.waiting, { sessionID: "ses_a", window: "fiveHour", resetAt: RESET_5H, at: RESET_5H + RESET_GRACE_MS }))
  const second = policy.decide(input(plan, { sessionID: "ses_b" }))
  check("a second session on the same reset is spaced", second.decision.delay === RESET_5H + RESET_GRACE_MS - NOW + MIN_GAP_MS, second)
  const third = policy.decide(input(plan, { sessionID: "ses_c" }))
  check("… and a third", third.decision.delay === RESET_5H + RESET_GRACE_MS - NOW + 2 * MIN_GAP_MS, third)
}
{
  const policy = new RetryPolicy({ random: fixed(0.999) })
  const result = policy.decide(input({ kind: "quota", window: "fiveHour", resetAt: RESET_5H }))
  check("spread is random within WAKE_SPREAD_MS", result.decision.retry && between(result.decision.delay!, RESET_5H + RESET_GRACE_MS - NOW, RESET_5H + RESET_GRACE_MS + WAKE_SPREAD_MS - NOW), result)
}
{
  const policy = new RetryPolicy({ random: fixed(0) })
  const weekly = classify({ type: "provider.quota", status: 429, response: { body: body1310 } })
  const far = policy.decide(input(weekly))
  check("weekly reset further than 24 h → fail fast", same(far.decision, { retry: false }), far)
  const soon = policy.decide(input(weekly, { now: Date.UTC(2026, 11, 14, 10, 0, 0) }))
  check("… within 24 h → hold", soon.decision.retry && soon.decision.delay === RESET_WEEKLY + RESET_GRACE_MS - Date.UTC(2026, 11, 14, 10, 0, 0), soon)
  check("24 h boundary holds", policy.decide(input({ kind: "quota", window: "weekly", resetAt: NOW + MAX_HOLD_MS })).decision.retry === true)
}
{
  // Each re-arm is decided after the previous one fired, so the clock moves between rounds.
  const policy = new RetryPolicy({ random: fixed(0) })
  const delays: number[] = []
  for (let round = 0; round < MAX_DUE_RETRIES; round++) {
    delays.push(policy.decide(input({ kind: "quota", window: "fiveHour", resetAt: NOW - MINUTE }, { now: NOW + round * 3 * MINUTE })).decision.delay!)
  }
  check("a past reset re-arms within DUE_RETRY_MS", delays.length === MAX_DUE_RETRIES && delays.every((delay) => delay === DUE_RETRY_MS[0]), delays)
  check("… then fails fast", same(policy.decide(input({ kind: "quota", window: "fiveHour", resetAt: NOW - MINUTE }, { now: NOW + 9 * MINUTE })).decision, { retry: false }))
  check("another stamp re-arms again", policy.decide(input({ kind: "quota", window: "fiveHour", resetAt: NOW - 2 * MINUTE })).decision.retry === true)
  const long = new RetryPolicy({ random: fixed(0.999) }).decide(input({ kind: "quota", window: "fiveHour", resetAt: NOW - MINUTE })).decision.delay!
  check("re-arm spread", between(long, DUE_RETRY_MS[0], DUE_RETRY_MS[1]), long)
}
{
  const policy = new RetryPolicy({ random: fixed(0) })
  const hold = (hours: number) => policy.decide(input({ kind: "quota", window: "fiveHour", resetAt: NOW + hours * HOUR })).decision.retry
  check("three distinct resets hold", hold(1) === true && hold(2) === true && hold(3) === true)
  check("the fourth is refused", same(policy.decide(input({ kind: "quota", window: "fiveHour", resetAt: NOW + 4 * HOUR })).decision, { retry: false }))
  check("a reset already waited for is not a new one (abort → re-prompt)", hold(2) === true)
}
{
  const policy = new RetryPolicy({ random: fixed(0) })
  const snapshot = { weekly: { percentage: 100, resetAt: NOW + HOUR } }
  const fromApi = policy.decide(input({ kind: "quota", window: "weekly" }, { snapshot }))
  check("no stamp in the error → the usage API's reset", same(fromApi.waiting, { sessionID: "ses_a", window: "weekly", resetAt: NOW + HOUR, at: NOW + HOUR + RESET_GRACE_MS }), fromApi)
  const hinted = policy.decide(input({ kind: "quota", window: "fiveHour", resetAt: undefined, retryAfterMs: 10 * MINUTE }))
  check("… or the provider's Retry-After", hinted.decision.retry && hinted.decision.delay === 10 * MINUTE + RESET_GRACE_MS, hinted)
  const past = policy.decide(input({ kind: "quota", window: "weekly", resetAt: NOW - MINUTE }, { snapshot }))
  check("a past stamp beats a future API reset (the limiter decides)", past.decision.retry && past.decision.delay === DUE_RETRY_MS[0], past)
}
{
  const policy = new RetryPolicy({ random: fixed(0) })
  check("terminal stops a retry the host wanted", same(policy.decide(input({ kind: "terminal" })).decision, { retry: false }))
  const refused = { retry: false as const }
  check("terminal respects a host refusal", same(policy.decide(input({ kind: "terminal" }, { base: refused })).decision, refused))
  check("a quota hold overrides a host refusal", policy.decide(input({ kind: "quota", window: "fiveHour", resetAt: NOW + HOUR }, { base: refused })).decision.retry === true)
  check("transient respects a host refusal", same(policy.decide(input({ kind: "transient" }, { base: refused })).decision, refused))
}
{
  // A fresh policy per call: spacing is tested below, on its own.
  const tail = (plan: Plan, attempt: number) => new RetryPolicy({ random: fixed(0) }).decide(input(plan, { attempt })).decision.delay!
  check("transient keeps the host ramp at attempt 2", tail({ kind: "transient" }, 2) === base.delay)
  check("… and at attempt 4", tail({ kind: "transient" }, 4) === base.delay)
  check("transient tail at attempt 5 is 5 s ×(1–1.5)", tail({ kind: "transient" }, 5) === 5_000)
  check("rate limit lengthens from attempt 3", tail({ kind: "rate-limit" }, 3) === 10_000)
  const wide = (plan: Plan, attempt: number) => new RetryPolicy({ random: fixed(0.999) }).decide(input(plan, { attempt })).decision.delay!
  check("random factor", wide({ kind: "transient" }, 5) === 5_000 * 1.4995)
  check("… is capped below TAIL_MAX_MS", wide({ kind: "rate-limit" }, 5) === 40_000 * 1.4995)
  check("tail caps at TAIL_MAX_MS, whatever the draw", wide({ kind: "rate-limit" }, 11) === TAIL_MAX_MS)
  const spaced = new RetryPolicy({ random: fixed(0) })
  const late = (sessionID: string) => spaced.decide(input({ kind: "transient" }, { attempt: 9, sessionID })).decision.delay!
  check("tails of different sessions are spaced", late("ses_a") === TAIL_MAX_MS && late("ses_b") === TAIL_MAX_MS + MIN_GAP_MS && late("ses_c") === TAIL_MAX_MS + 2 * MIN_GAP_MS)
}
{
  // Wednesday Dec 16 2026, 15:00 Beijing — peak hours, on both plans.
  const peak = Date.UTC(2026, 11, 16, 7, 0, 0)
  const plan: Plan = { kind: "quota", window: "fiveHour", resetAt: peak }
  const at = (policy: RetryPolicy) => policy.decide(input(plan, { now: peak - HOUR })).decision.delay!
  check("default: resume at the reset, peak or not", at(new RetryPolicy({ random: fixed(0) })) === HOUR + RESET_GRACE_MS)
  check("deferPeak holds until peak ends", at(new RetryPolicy({ random: fixed(0), deferPeak: true })) === 4 * HOUR + RESET_GRACE_MS)
}
check("MAX_WAITS_PER_SESSION is 3", MAX_WAITS_PER_SESSION === 3)

{
  // The retry hook runs in the session's own location; every other one lists the hold from the host's event.
  const at = NOW + MINUTE
  const unstamped = { type: "provider.quota", status: 429 }
  check(
    "a scheduled quota retry is a hold, wherever the session lives",
    same(holdOf("ses_x", { ...unstamped, message: "Resets at 2026-11-29 09:03:03+08:00" }, at, undefined, NOW), { sessionID: "ses_x", window: "fiveHour", resetAt: RESET_5H, at }),
  )
  check("… at the host's instant, whatever the policy proposed", holdOf("ses_x", unstamped, at, { fiveHour: { percentage: 100, resetAt: RESET_5H } }, NOW)?.at === at)
  check("no stamp in the error → the usage API's reset", holdOf("ses_x", unstamped, at, { fiveHour: { percentage: 100, resetAt: RESET_5H } }, NOW)?.resetAt === RESET_5H)
  check("… else none", same(holdOf("ses_x", unstamped, at, undefined, NOW), { sessionID: "ses_x", window: "fiveHour", at }))
  check("a past stamp stays what the limiter named", holdOf("ses_x", { ...unstamped, message: "Resets at 2026-11-28 09:03:03+08:00" }, at, undefined, NOW)?.resetAt === Date.UTC(2026, 10, 28, 1, 3, 3))
  check("other retries are not holds", holdOf("ses_x", { type: "provider.transport", message: "ECONNRESET" }, at, undefined, NOW) === undefined && holdOf("ses_x", { status: 429 }, at, undefined, NOW) === undefined)
}

// --- render: holds and waits ------------------------------------------------

const burnt = {
  plan: "pro",
  platform: "global" as const,
  fetchedAt: NOW,
  fiveHour: { percentage: 100, resetAt: NOW + HOUR },
  weekly: { percentage: 12, resetAt: NOW + 3 * 24 * HOUR },
}
const held: Waiting[] = [
  { sessionID: "ses_a", window: "fiveHour", resetAt: RESET_5H, at: RESET_5H + RESET_GRACE_MS },
  { sessionID: "ses_b", window: "fiveHour", resetAt: RESET_5H, at: RESET_5H + RESET_GRACE_MS + MINUTE },
]
const badge = badgeText(burnt, NOW, held)!
check("badge shows the soonest resume time and counts the rest", badge.endsWith(` · resume ${clock(RESET_5H + RESET_GRACE_MS, NOW)} ×2`), badge)
check("a stale hold leaves the badge", badgeText(burnt, NOW, [{ ...held[0], at: NOW - 1 }]) === badgeText(burnt, NOW))
// A weekday at 15:00 in Singapore: peak hours on the global plan, both windows still running.
const peakNow = Date.UTC(2026, 11, 16, 7)
const live = { ...burnt, fiveHour: { percentage: 100, resetAt: peakNow + HOUR }, weekly: { percentage: 12, resetAt: peakNow + 3 * 24 * HOUR } }
const inPeak = badgeText(live, peakNow)!
check("peak hours are tagged", inPeak.endsWith(" · peak"), inPeak)
// The badge steps down to the columns it is given, dropping the least important tags first: every rung fits its own width, one column less shows the next.
const width = (text: string) => [...text].length
const pct = (window: { percentage: number }) => `${Math.round(window.percentage)}%`
const share = (window: { percentage: number; resetAt: number }, at = peakNow) => `${pct(window)} · ${countdown(window.resetAt - at)}`
const resume = (at: number, now: number, count = 1) => `resume ${clock(at, now)}${count > 1 ? ` ×${count}` : ""}`
const fitted = (maxWidth: number, at = peakNow, wait: readonly Waiting[] = [], payload: UsagePayload = live) => badgeText(payload, at, wait, { maxWidth })!
const steps = (rungs: (string | undefined)[], at = peakNow, wait: readonly Waiting[] = [], payload: UsagePayload = live) => {
  const distinct = rungs.filter((rung, i): rung is string => rung !== undefined && rung !== rungs[i - 1])
  return distinct.every((rung, i) => fitted(width(rung), at, wait, payload) === rung && fitted(width(rung) - 1, at, wait, payload) === distinct[i + 1])
}
check("a budget that fits costs nothing", fitted(width(inPeak)) === inPeak)
check(
  "the peak tag goes first, then the weekly countdown, the 5-hour one, the weekly share, then nothing",
  steps([inPeak, `ZAI ${share(live.fiveHour)} · wk ${share(live.weekly)}`, `ZAI ${share(live.fiveHour)} · wk ${pct(live.weekly)}`, `ZAI ${pct(live.fiveHour)} · wk ${pct(live.weekly)}`, `ZAI ${pct(live.fiveHour)}`]),
  [fitted(width(inPeak) - 1), fitted(7)],
)
const resumeAt = clock(RESET_5H + RESET_GRACE_MS, NOW)
const heldPeak = held.map((entry, i) => ({ ...entry, at: peakNow + HOUR + i * MINUTE }))
const heldRungs = (count: number) => [
  `ZAI ${pct(live.fiveHour)} · wk ${pct(live.weekly)} · peak · ${resume(peakNow + HOUR, peakNow, count)}`,
  `ZAI ${pct(live.fiveHour)} · wk ${pct(live.weekly)} · ${resume(peakNow + HOUR, peakNow, count)}`,
  `ZAI ${pct(live.fiveHour)} · ${resume(peakNow + HOUR, peakNow, count)}`,
  `ZAI · ${resume(peakNow + HOUR, peakNow, count)}`,
  `ZAI ${pct(live.fiveHour)}`,
]
check(
  "while sessions wait the resume time outlives every share",
  badge.endsWith(` · resume ${resumeAt} ×2`) && steps(heldRungs(2), peakNow, heldPeak) && steps(heldRungs(1), peakNow, heldPeak.slice(0, 1)),
  [fitted(20, peakNow, heldPeak), fitted(7, peakNow, heldPeak)],
)
const weeklyOnly = { ...burnt, fiveHour: undefined }
check(
  "a weekly-only plan reads the same",
  badgeText(weeklyOnly, NOW) === `ZAI wk ${share(burnt.weekly, NOW)}` && steps([`ZAI wk ${pct(burnt.weekly)} · ${resume(RESET_5H + RESET_GRACE_MS, NOW)}`, `ZAI · ${resume(RESET_5H + RESET_GRACE_MS, NOW)}`, `ZAI wk ${pct(burnt.weekly)}`], NOW, [held[0]], weeklyOnly),
  [badgeText(weeklyOnly, NOW), badgeText(weeklyOnly, NOW, [held[0]], { maxWidth: 17 })],
)
check("a hold warns rather than alarms", badgeLevel(burnt, [{ ...held[0], at: Date.now() + HOUR }]) === "warning" && badgeLevel(burnt) === "error")

const report = renderMarkdown(burnt, { now: NOW })
check("an exhausted window comes with the wait hint", report.split("\n").at(-1)?.includes("`wait: true`") === true, report)
const healthy = { ...burnt, fiveHour: { percentage: 40, resetAt: NOW + HOUR } }
check("a healthy report carries no hint", !renderMarkdown(healthy, { now: NOW }).includes("wait: true"))
const led = renderMarkdown(burnt, { now: NOW, headline: "Waited 1h 0m for the 5-hour window to reset (14:00)." })
check("a headline leads the report and replaces the hint", led.includes("### Z.ai Coding Plan — Pro\n\nWaited 1h 0m") && !led.includes("`wait: true`"), led)

const dialog = renderPlain(burnt, { now: NOW, waiting: held })
check(
  "the dialog lists holds",
  dialog.includes(`Resuming by itself (Esc stops the wait):\n  5h → ${clock(RESET_5H + RESET_GRACE_MS, NOW)}\n  5h → ${clock(RESET_5H + RESET_GRACE_MS + MINUTE, NOW)}`),
  dialog,
)
check("holds group by wake time", renderPlain(burnt, { now: NOW, waiting: [held[0], { ...held[0], sessionID: "ses_c" }] }).includes("→ " + clock(RESET_5H + RESET_GRACE_MS, NOW) + " ×2"))
const widest = Math.max(...dialog.split("\n").map((line) => line.length))
check("dialog lines stay narrow", widest <= 49, widest)

// --- render: limited-time offer ---------------------------------------------

// Anchored to the deadline, not to the calendar: the offer ran out once while a hard-coded
// label and an older cutoff disagreed with the docs.
const offering = FLASH_PROMO.endsAt - HOUR
const lastOfferDay = new Date(FLASH_PROMO.endsAt - 1).toLocaleDateString("en-US", { month: "short", day: "numeric" })
const offered = renderPlain(burnt, { now: offering })
check("the promo line names the offer's last day", offered.includes(`Promo · GLM-5.3-Flash · 0.5× credits until ${lastOfferDay}`), offered)
check("… and still fits the dialog", Math.max(...offered.split("\n").map((line) => line.length)) <= 49, offered)
check("… in the report's pricing block too", renderMarkdown(burnt, { now: offering, pricing: true }).includes(`0.5× credits until ${lastOfferDay}`))
{
  // The China plan publishes the same table, so it gets the same pricing.
  const china = { ...burnt, platform: "cn" as const }
  check("… on the China plan too, dialog and report", renderPlain(china, { now: offering }).includes(`0.5× credits until ${lastOfferDay}`) && renderMarkdown(china, { now: offering, pricing: true }).includes(`0.5× credits until ${lastOfferDay}`))
}
check("… and drops out once the offer has ended", !renderPlain(burnt, { now: FLASH_PROMO.endsAt }).includes("Promo"))

// --- store: one cache per account, shared by every location ------------------

{
  // Two locations of one server process boot at the same moment: the case the cache exists for.
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: NOW })
  const quota: QuotaSnapshot = { plan: "pro", fiveHour: { percentage: 40, resetAt: RESET_5H }, weekly: { percentage: 12, resetAt: RESET_WEEKLY } }
  let fetches = 0
  /** Answers at once, with the provider clock 1.5 s ahead of ours. */
  const load = async (onSkew: (skewMs: number) => void) => {
    fetches++
    onSkew(1_500)
    return quota
  }
  const account = { token: "sk-smoke", platform: "global" as const }

  const north = QuotaStore.open(account)
  const south = QuotaStore.open(account)
  check("same account, same process → one cache", north === south)
  check("… while another account, or platform, gets its own", QuotaStore.open({ ...account, token: "sk-other" }) !== north && QuotaStore.open({ ...account, platform: "cn" }) !== north)

  const [first, second] = await Promise.all([north.get(0, load), south.get(0, load)])
  check("two locations booting fetch once", fetches === 1 && first === second && first.platform === "global" && first.fetchedAt === NOW)
  check("the provider clock skew is measured once for all", north.skewMs === 1_500 && north.peek(0) === first && north.last === first)

  check("a fresh cache serves without a fetch", (await north.get(30_000, load)) === first && fetches === 1)
  mock.timers.tick(1)
  check("… while a forced get fetches again", (await south.get(0, load)) !== first && fetches === 2)
  check("… and lands for both", north.last === south.last && south.fresh(0))

  // A failure crosses as plain data: whoever joined the fetch gets an error of its own module.
  let flaky = 0
  const failing = async () => {
    if (++flaky === 1) throw new ZaiError("server", "502 Bad Gateway", 502)
    return quota
  }
  const east = QuotaStore.open({ ...account, token: "sk-flaky" })
  const failed = await east.get(0, failing).then(
    () => "ok",
    (error: unknown) => error,
  )
  check("a failed fetch surfaces as the caller's own error, hints intact", failed instanceof ZaiError && failed.kind === "server" && failed.message === "502 Bad Gateway" && !east.busy && east.last === undefined)
  check("… and leaves nothing behind: the next get fetches again", (await east.get(0, failing)) !== undefined && flaky === 2)
  const plain = await QuotaStore.open({ ...account, token: "sk-plain" })
    .get(0, async () => {
      throw new TypeError("fetch failed")
    })
    .then(() => "", (error: Error) => error.message)
  check("other errors keep their message", plain === "fetch failed")
  // The fetch was another location's: its module copy throws a `ZaiError` class of its own, which `instanceof` here does not know.
  const module = "../src/zai"
  const foreign: typeof import("../src/zai") = await import(`${module}?another-location`)
  const relayed = await QuotaStore.open({ ...account, token: "sk-west" })
    .get(0, async () => {
      throw new foreign.ZaiError("auth", "Z.ai rejected the credentials (HTTP 401).", 401)
    })
    .then(() => "ok", (error: unknown) => error)
  check("a failure thrown by another location's copy keeps its kind", relayed instanceof ZaiError && relayed.kind === "auth" && relayed.message.includes("401"))
  check("… while an error that only looks like one keeps its message and nothing more", failureOf({ name: "ZaiError", kind: "mystery", message: "odd" }).kind === undefined)
  mock.timers.reset()
}

if (failed) {
  console.error(`${failed} check(s) failed`)
  process.exit(1)
}
console.log("pure checks passed")

// ---------------------------------------------------------------------------
// Live part (optional)
// ---------------------------------------------------------------------------

function tokenFromAuthStore(): string | undefined {
  try {
    const auth = JSON.parse(readFileSync(join(homedir(), ".local/share/opencode/auth.json"), "utf8")) as Record<string, { key?: string }>
    return auth["zai-coding-plan"]?.key ?? auth["zai"]?.key ?? auth["zhipuai-coding-plan"]?.key ?? auth["zhipuai"]?.key
  } catch {
    return undefined
  }
}

const platform: Platform = process.argv[2] === "cn" ? "cn" : "global"
const token = process.env.ZHIPU_API_KEY ?? process.env.ZAI_API_KEY ?? tokenFromAuthStore()

if (!token) {
  console.log("No token found (ZHIPU_API_KEY, ZAI_API_KEY, or OpenCode auth store) — live part skipped.")
  process.exit(0)
}

const signal = AbortSignal.timeout(30_000)
const quota = await fetchQuotaSnapshot(token, platform, signal)
const [model, tools] = await Promise.all([
  fetchModelUsage(token, platform, signal).catch(() => undefined),
  fetchToolUsage(token, platform, signal).catch(() => undefined),
])

const payload = { ...quota, platform, fetchedAt: Date.now() }
const options = { model, tools, selectedModelID: "glm-5.4", pricing: true }
console.log(renderMarkdown(payload, options))
console.log(`\n--- badge (level ${badgeLevel(payload)}) ---\n${badgeText(payload) ?? "(none)"}`)
const plain = renderPlain(payload, options)
console.log("\n--- /zai dialog (plain) ---\n" + plain)
console.log(`\nwidest dialog line: ${Math.max(...plain.split("\n").map((line) => line.length))} columns`)
