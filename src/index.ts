/**
 * Server plugin: `zai_usage` tool, `zai-usage` RPC, and the quota retry policy.
 *
 * Credentials come from OpenCode's integration layer — never from the
 * filesystem. Every location (project directory) loaded into the server
 * process shares one quota cache per account (`store.ts`): one fetch serves
 * the tool, the badge, the dialog and the retry decisions, deduplicated in
 * flight, and refreshed whenever a session reports usage or finishes a run.
 *
 * A session that hits a Z.ai quota limit is held until the window resets
 * instead of failing its step — `retry.ts` decides for how long — so it
 * resumes on its own. Sessions on hold are listed over RPC for the badge
 * and the `/zai` dialog, and `zai_usage` can block until the reset.
 */

import { Plugin } from "@opencode/plugin"
import { ZaiUsageRpc, type UsageSnapshot } from "./rpc"
import { clock, countdown, isExhausted, renderMarkdown } from "./render"
import { RESET_GRACE_MS, RetryPolicy, classify, holdOf, type Decision, type QuotaWindow, type Waiting } from "./retry"
import { QuotaStore } from "./store"
import { CredentialsError, ZaiError, fetchModelUsage, fetchQuotaSnapshot, fetchToolUsage, type Platform } from "./zai"

/** Z.ai integrations in OpenCode, most specific first. */
const INTEGRATION_IDS = ["zai-coding-plan", "zai", "zhipuai-coding-plan", "zhipuai"] as const

const INTEGRATION_PLATFORM: Record<(typeof INTEGRATION_IDS)[number], Platform> = {
  "zai-coding-plan": "global",
  zai: "global",
  "zhipuai-coding-plan": "cn",
  zhipuai: "cn",
}

/** Tool-visible cache lifetime: fresh enough to avoid fetch storms, stale enough to feel instant. */
const TOOL_MAX_AGE_MS = 10_000
/** Minimum age before event-triggered background refreshes fetch again. */
const REFRESH_MIN_AGE_MS = 30_000
/** Guaranteed refresh floor covering usage that never fires local events. */
const DRIFT_INTERVAL_MS = 5 * 60_000
/** The drift tick fetches only once the cache is nearly as old as the interval: a fetch another location started counts, so staggered ticks still cost one per interval. */
const DRIFT_MIN_AGE_MS = DRIFT_INTERVAL_MS - 30_000
/** A reset poll is satisfied by a fetch that just landed: every location polls the same reset at once, around one fetch. */
const RESET_POLL_MIN_AGE_MS = 1_000
/** A `wait: true` call re-checks the quota this often … */
const WAIT_SLICE_MS = 60_000
/** … and never waits for a reset further away than this. */
const WAIT_MAX_MS = 6 * 60 * 60_000
/** A session still listed this long after its wake time did not resume; it stops showing. */
const WAITING_LINGER_MS = 10 * 60_000

const SECOND = 1_000

/** Only an answer the host can act on replaces its own decision. */
const usable = (decision: Decision): decision is { readonly retry: false } | { readonly retry: true; readonly delay: number } =>
  !decision.retry || (decision.delay !== undefined && Number.isFinite(decision.delay) && decision.delay >= 0)

interface Credentials {
  readonly token: string
  readonly platform: Platform
}

function explain(error: unknown): string {
  if (!(error instanceof ZaiError)) return error instanceof Error ? error.message : String(error)
  switch (error.kind) {
    case "auth":
      return `${error.message} Re-authenticate via /connect, then retry.`
    case "server":
      return `${error.message} Try again later.`
    default:
      return error.message
  }
}

export default Plugin.define({
  id: "zai-usage",
  async setup(ctx) {
    // Env fallback platform only matters when no integration connection exists.
    const envPlatform: Platform = ctx.options?.platform === "cn" ? "cn" : "global"
    /** Z.ai provider ids are the same ids as the integrations holding their credentials. */
    const providerPlatform: ReadonlyMap<string, Platform> = new Map(Object.entries(INTEGRATION_PLATFORM))

    const resolveCredentials = async (): Promise<Credentials | undefined> => {
      for (const id of INTEGRATION_IDS) {
        try {
          const connection = await ctx.integration.connection.active(id)
          if (!connection) continue
          const credential = await ctx.integration.connection.resolve(connection)
          if (credential && credential.type === "key" && typeof credential.key === "string" && credential.key) {
            return { token: credential.key, platform: INTEGRATION_PLATFORM[id] }
          }
        } catch {
          // Integration unavailable — try the next candidate.
        }
      }
      // Env names follow OpenCode's integration methods (ZHIPU_API_KEY); ZAI_API_KEY kept for compatibility.
      const token = process.env.ZHIPU_API_KEY ?? process.env.ZAI_API_KEY
      return token ? { token, platform: envPlatform } : undefined
    }

    const policy = new RetryPolicy(ctx.options?.deferPeak === true ? { deferPeak: true } : {})

    // --- process-wide quota cache ---------------------------------------------
    //
    // The cache holds the account's snapshot, in-flight fetch and clock skew
    // for every location in this process. Timers and clients stay here: a
    // trigger of this instance fetches into the cache when it is stale, and
    // whatever is newer than this instance's clients last heard goes to them.

    /** The cache of the current account, opened on first use. */
    let current: QuotaStore | undefined
    /** What this instance's clients last heard, by `fetchedAt`. */
    let announced: number | undefined
    /** The provider's clock minus the local one, as last measured on a quota response. */
    const skewMs = () => current?.skewMs ?? 0
    /** Now in the provider's clock — the clock its reset stamps are in. */
    const providerNow = () => Date.now() + skewMs()
    /** A provider-clock stamp in the local clock. */
    const localTime = (stamp: number) => stamp - skewMs()

    // --- sessions on hold ----------------------------------------------------
    //
    // `at` is in the local clock, like the host's events: it is a time to show
    // the user, not a reset stamp.

    /** Sessions on hold, soonest wake first. */
    const currentWaiting = (): Waiting[] => [...waiting.values()].sort((a, b) => a.at - b.at)
    const waiting = new Map<string, Waiting>()
    const expiry = new Map<string, NodeJS.Timeout>()
    const emitWaiting = () => void registration.events.emit("waiting", { waiting: currentWaiting() }).catch(() => {})

    const forgetWaiting = (sessionID: string) => {
      clearTimeout(expiry.get(sessionID))
      expiry.delete(sessionID)
      if (waiting.delete(sessionID)) emitWaiting()
    }

    const trackWaiting = (entry: Waiting) => {
      clearTimeout(expiry.get(entry.sessionID))
      waiting.set(entry.sessionID, entry)
      expiry.set(entry.sessionID, setTimeout(forgetWaiting, Math.max(0, entry.at + WAITING_LINGER_MS - Date.now()), entry.sessionID))
      emitWaiting()
      if (entry.resetAt !== undefined) scheduleResetPoll(entry.resetAt)
    }

    /** Resets to poll, by whole second. */
    const resetTimers = new Map<number, NodeJS.Timeout>()
    /** One refresh just after each reset, so the badge shows the new window even when no session asks again. */
    const scheduleResetPoll = (resetAt: number) => {
      const stamp = Math.floor(resetAt / SECOND)
      if (resetTimers.has(stamp)) return
      resetTimers.set(
        stamp,
        setTimeout(
          () => {
            resetTimers.delete(stamp)
            refreshIfStale(RESET_POLL_MIN_AGE_MS)
          },
          Math.max(0, localTime(resetAt) + RESET_GRACE_MS - Date.now()),
        ),
      )
    }

    /** Tells this instance's clients, once per snapshot. */
    const announce = (snapshot: UsageSnapshot) => {
      if (snapshot.fetchedAt === announced) return
      announced = snapshot.fetchedAt
      void registration.events.emit("refreshed", snapshot).catch(() => {})
    }

    /**
     * The current account's snapshot, fetching when the cache is older than
     * `minAgeMs`. The account is settled first on every call, so a switch or a
     * logout is seen at once — never a snapshot of the account just left.
     */
    const sync = async (minAgeMs: number): Promise<UsageSnapshot> => {
      const credentials = await resolveCredentials()
      if (!credentials) throw new CredentialsError()
      const store = QuotaStore.open(credentials)
      // Another account than last time: its newest snapshot is news, however old.
      if (store !== current) announced = undefined
      current = store
      const snapshot = await store.get(minAgeMs, (onSkew) => fetchQuotaSnapshot(credentials.token, credentials.platform, undefined, onSkew))
      // The account changed while the fetch was out: those numbers are not ours to show.
      if (current !== store) return sync(minAgeMs)
      announce(snapshot)
      return snapshot
    }

    const refresh = (): Promise<UsageSnapshot> => sync(0)

    /** Fetch when the cache is older than `minAgeMs`; a failure waits for the next trigger. A newer snapshot another location fetched is passed on without one. */
    const refreshIfStale = (minAgeMs: number) => void sync(minAgeMs).catch(() => {})

    /** Keeps the numbers current however quiet this location is. */
    const driftTimer = setInterval(() => refreshIfStale(DRIFT_MIN_AGE_MS), DRIFT_INTERVAL_MS)

    const registration = await ctx.rpc.register(ZaiUsageRpc, {
      get: async (input, context) => {
        const raw = input as { maxAgeMs?: number }
        const maxAgeMs =
          typeof raw.maxAgeMs === "number" && Number.isFinite(raw.maxAgeMs) && raw.maxAgeMs >= 0 ? raw.maxAgeMs : 60_000
        try {
          return await sync(maxAgeMs)
        } catch (error) {
          const message = explain(error)
          if (error instanceof CredentialsError) return context.error("no_credentials", message, { message })
          return context.error("unavailable", message, { message })
        }
      },
      waiting: async () => ({ waiting: currentWaiting() }),
    })

    // The host asks once per failed attempt and goes with the last answer.
    try {
      await ctx.session.hook("retry", (retry) => {
        try {
          const platform = providerPlatform.get(retry.model.providerID)
          if (!platform) return
          const plan = classify(retry.error)
          const { decision } = policy.decide({
            providerID: retry.model.providerID,
            sessionID: retry.sessionID,
            plan,
            attempt: retry.attempt,
            base: retry.decision,
            now: providerNow(),
            snapshot: current?.last,
            platform,
          })
          if (!usable(decision)) return
          retry.decision = decision
          // The usage API is the fallback reset time when an error names none: keep it current.
          if (plan.kind === "quota") refreshIfStale(0)
        } catch {
          // A fault in the policy must not take the host's own retry down with it.
        }
      })
    } catch (error) {
      console.error(`[zai-usage] retry hook unavailable: ${explain(error)}`)
    }

    // --- waiting inside the tool ---------------------------------------------

    /** The earliest exhausted window whose reset is known, still ahead, and near enough to be worth waiting for. */
    const exhaustedWindow = (snapshot: UsageSnapshot): { window: QuotaWindow; resetAt: number } | undefined => {
      const now = providerNow()
      const soonest = (["fiveHour", "weekly"] as const)
        .flatMap((window) => {
          const resetAt = snapshot[window]?.resetAt
          return isExhausted(snapshot[window]) && resetAt !== undefined && resetAt > now && resetAt - now <= WAIT_MAX_MS ? [{ window, resetAt }] : []
        })
        .sort((a, b) => a.resetAt - b.resetAt)
      return soonest[0]
    }

    interface Watcher {
      users: number
      /** Resolves once the window is no longer exhausted. */
      done: Promise<void>
      resolve: () => void
      timer: NodeJS.Timeout | undefined
    }

    /** One poll loop per reset, shared by every waiter: a slice costs one fetch however many sessions wait. */
    const watchers = new Map<string, Watcher>()
    const joinWatcher = (key: string, resetAt: number): Promise<void> => {
      const existing = watchers.get(key)
      if (existing) {
        existing.users++
        return existing.done
      }
      let resolve!: () => void
      const watcher: Watcher = { users: 1, done: new Promise<void>((done) => (resolve = done)), resolve, timer: undefined }
      watchers.set(key, watcher)
      const poll = async () => {
        try {
          const current = exhaustedWindow(await refresh())
          if (!current || current.resetAt !== resetAt) watcher.resolve()
        } catch {
          // Unreachable for now; the next slice may succeed.
        }
        if (watchers.get(key) === watcher) watcher.timer = setTimeout(poll, WAIT_SLICE_MS)
      }
      watcher.timer = setTimeout(poll, WAIT_SLICE_MS)
      return watcher.done
    }
    const leaveWatcher = (key: string) => {
      const watcher = watchers.get(key)
      if (!watcher || --watcher.users > 0) return
      clearTimeout(watcher.timer)
      watchers.delete(key)
    }

    type Outcome = "reset" | "recovered" | "stopped"

    /** Waits for `resetAt` (provider clock), ending early once the window recovers or the call is stopped. */
    const waitUntil = (key: string, resetAt: number, signal: AbortSignal): Promise<Outcome> =>
      new Promise((resolve) => {
        // Once only, and it leaves only a watcher it joined: the watcher is shared, and its
        // poll can still resolve after a guard or a stop has ended this wait.
        let joined = false
        let finished = false
        const finish = (outcome: Outcome) => {
          if (finished) return
          finished = true
          clearTimeout(guard)
          signal.removeEventListener("abort", stop)
          if (joined) leaveWatcher(key)
          resolve(outcome)
        }
        const stop = () => finish("stopped")
        const guard = setTimeout(() => finish("reset"), Math.max(0, localTime(resetAt) - Date.now()))
        if (signal.aborted) return stop()
        signal.addEventListener("abort", stop, { once: true })
        joined = true
        void joinWatcher(key, resetAt).then(() => finish("recovered"))
      })

    const waitForReset = async (snapshot: UsageSnapshot, signal: AbortSignal): Promise<string> => {
      const started = Date.now()
      const target = exhaustedWindow(snapshot)
      // Nothing to wait for: the report alone says whether a window is exhausted.
      if (!target) return renderMarkdown(snapshot)

      const { window, resetAt } = target
      const outcome = await waitUntil(`${window}:${Math.floor(resetAt / SECOND)}`, resetAt, signal)
      // Fresh numbers for the verdict; if they cannot be had, the last known ones still tell the story.
      snapshot = await refresh().catch(() => snapshot)

      const label = window === "fiveHour" ? "5-hour" : "weekly"
      const reset = clock(localTime(resetAt))
      const spent = countdown(Date.now() - started)
      if (outcome === "recovered") return renderMarkdown(snapshot, { headline: `The ${label} window is no longer exhausted (checked after ${spent}).` })
      if (outcome === "stopped") {
        return renderMarkdown(snapshot, { headline: `Stopped waiting after ${spent}. The ${label} window resets at ${reset}.` })
      }
      // The usage API only turns over once a request is served, so it can still read 100% here.
      const lag = isExhausted(snapshot[window]) ? " The usage API still shows it exhausted — it lags until a request is served; try now." : ""
      return renderMarkdown(snapshot, { headline: `Waited ${spent} for the ${label} window to reset (${reset}).${lag}` })
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "zai_usage",
        description:
          "Report the user's Z.ai GLM Coding Plan quota — 5-hour token window, weekly limit, and MCP tool usage, with reset times. Use when asked about quota, usage, limits, or remaining credits, and to check whether an exhausted window has recovered. wait: true blocks until it resets.",
        input: {
          type: "object",
          properties: {
            detail: {
              type: "boolean",
              description: "Include the 24-hour model and tool usage breakdown (two extra API calls)",
            },
            wait: {
              type: "boolean",
              description: "Block until an exhausted window resets (up to 6 h away; re-checks every minute)",
            },
          },
          additionalProperties: false,
        },
        async execute(args, context) {
          // Reading the signal opts the call into a cooperative stop, which a long wait needs.
          const signal = context.signal
          const { detail, wait } = args as { detail?: boolean; wait?: boolean }

          let snapshot: UsageSnapshot
          try {
            // A wait starts from fresh numbers whatever the cache says.
            snapshot = await sync(wait ? 0 : TOOL_MAX_AGE_MS)
          } catch (error) {
            throw new Error(explain(error))
          }

          if (wait) return { content: await waitForReset(snapshot, signal) }
          if (!detail) return { content: renderMarkdown(snapshot) }

          // The primary quota call already succeeded; detail rows degrade gracefully.
          const credentials = await resolveCredentials()
          if (!credentials) return { content: renderMarkdown(snapshot) }
          const [model, tools] = await Promise.allSettled([
            fetchModelUsage(credentials.token, credentials.platform, context.signal),
            fetchToolUsage(credentials.token, credentials.platform, context.signal),
          ])

          // Best effort: highlight the calling session's model in the pricing block.
          let selectedModelID: string | undefined
          try {
            const session = await ctx.session.get({ sessionID: context.sessionID })
            selectedModelID = session.model?.id
          } catch {
            // Session lookup is optional.
          }

          return {
            content: renderMarkdown(snapshot, {
              model: model.status === "fulfilled" ? model.value : undefined,
              tools: tools.status === "fulfilled" ? tools.value : undefined,
              selectedModelID,
              pricing: true,
            }),
          }
        },
      })
    })

    // Keep the badge current.
    //
    // `session.usage.updated` fires on every model call of every session —
    // including parallel ones — so refreshes track live consumption mid-run.
    // The end of an execution (succeeded, failed or interrupted) covers what
    // slips through, as `session.idle` still does on hosts that publish it.
    // All share the same age gate and the cache's in-flight dedup, capping
    // fetches at one per REFRESH_MIN_AGE_MS for the whole process. The drift
    // interval guarantees convergence for usage that happens elsewhere
    // (another machine or tool on the same plan).
    //
    // A hold ends when its session is back — usage recorded again — or when
    // its execution ends without resuming. Current hosts publish no
    // `session.idle` (verified on 2.6.7), so without these a hold would only
    // leave the list when its linger ran out, ten minutes after the wake.
    //
    // The events reach every location's instance, whichever location the
    // session lives in: a hold decided by another location's hook is listed
    // here too, from `session.retry.scheduled`.

    // The host honors `types` by registering a typed subscription on its event bus (verified
    // against the v2.4.3 bundle), so the loop only wakes for these — plus the stream's own
    // `server.connected`, when a refetch after a reconnect is welcome.
    const EXECUTION_END = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] as const
    const controller = new AbortController()
    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.usage.updated", "session.idle", "session.retry.scheduled", ...EXECUTION_END],
        signal: controller.signal,
      })) {
        const { sessionID } = event.data
        if (event.type === "session.retry.scheduled") {
          // The host's final instant rules. A session retried for other reasons is not ours to list.
          const held = holdOf(sessionID, event.data.error, event.data.at, current?.last, providerNow())
          if (held) trackWaiting(held)
        } else if (event.type !== "session.usage.updated" || waiting.has(sessionID)) {
          forgetWaiting(sessionID)
        }
        refreshIfStale(REFRESH_MIN_AGE_MS)
      }
    })()

    // Prime the badge — from the process-wide cache when a sibling location
    // fetched recently, so N locations booting cost one fetch. Missing
    // credentials are the normal "Z.ai not set up" case, so they stay quiet.
    void sync(REFRESH_MIN_AGE_MS).catch((error) => {
      if (!(error instanceof CredentialsError)) console.error(`[zai-usage] initial fetch failed: ${explain(error)}`)
    })

    return () => {
      clearInterval(driftTimer)
      for (const timer of resetTimers.values()) clearTimeout(timer)
      for (const timer of expiry.values()) clearTimeout(timer)
      for (const watcher of watchers.values()) clearTimeout(watcher.timer)
      controller.abort()
    }
  },
})
