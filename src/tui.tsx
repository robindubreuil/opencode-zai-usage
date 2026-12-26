/** @jsxImportSource @opentui/solid */
/**
 * CLI plugin: live quota badge in the status line + `/zai` command, including
 * when sessions held at a quota limit resume.
 *
 * Zero model calls, zero credentials. All data arrives through the
 * `zai-usage` RPC served by the server plugin in `src/index.ts`.
 */

import { Plugin } from "@opencode/plugin/tui"
import type { Renderable } from "@opentui/core"
import { createSignal } from "solid-js"
import { ZaiUsageRpc, type UsageSnapshot, type WaitingList } from "./rpc"
import type { Waiting } from "./retry"
import { badgeLevel, badgeText, renderPlain } from "./render"
import { peakStatus } from "./pricing"

const BADGE_MAX_AGE_MS = 60_000
const DIALOG_MAX_AGE_MS = 15_000
/**
 * Columns the badge leaves to the directory it shares the status row with:
 * enough for the tail of a path (`/…/projects/zlink`), which the host keeps
 * by truncating from the front. The badge steps down to fit the rest.
 */
const DIRECTORY_MIN_COLS = 14
/** How often the badge is read again in case the host moved it; see `cell` below. */
const WATCHDOG_MS = 250

/**
 * Right after startup the server is still booting: TUI RPC calls are
 * location-less, so the server resolves them against its default location,
 * which loads lazily on that very request. Until its plugins are registered
 * (~1.4 s observed on a cold start) the call fails with `rpc.unavailable`; the
 * very first request can instead be answered with HTTP 503 `service_starting`.
 * Both are worth retrying, as is a server that is down or restarting (the
 * client reports that as a `Transport` failure); everything else is a real answer.
 */
const RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000]
/** Pause before listening again once the event stream drops; also between sync attempts while the server is still booting. */
const RECONNECT_DELAY_MS = 2_000
/** How long a sync keeps up that fast pace for a server that is still unreachable. */
const BOOT_BUDGET_MS = 30_000
/** Past the budget the server is down or its plugin is not coming up: one look this often, until it answers. */
const IDLE_POLL_MS = 10_000

/** Resolves after `ms`, or as soon as `signal` aborts, so teardown never waits on a timer. */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const stop = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop)
      resolve()
    }, ms)
    if (signal.aborted) stop()
    else signal.addEventListener("abort", stop, { once: true })
  })

/** RPC failures arrive as plain `{ type, message, data? }` objects; transport failures as `Error`s. */
const failureType = (error: unknown): string | undefined => {
  const type = (error as { type?: unknown } | null | undefined)?.type
  return typeof type === "string" ? type : undefined
}

/** The host's typed client reports its own failures as `ClientError`s; `reason` names the kind. */
const clientReason = (error: unknown): string | undefined => {
  const candidate = error as { name?: unknown; reason?: unknown } | null | undefined
  return candidate?.name === "ClientError" && typeof candidate.reason === "string" ? candidate.reason : undefined
}

/** Undeclared HTTP statuses surface as `ClientError`s with the status under `cause`. */
const httpStatus = (error: unknown): number | undefined => {
  const candidate = error as { cause?: { status?: unknown } } | null | undefined
  return clientReason(error) === "UnexpectedStatus" && typeof candidate?.cause?.status === "number"
    ? candidate.cause.status
    : undefined
}

/** The server is still booting or cannot be reached at all: worth retrying. Everything else is a real answer. */
const unreachable = (error: unknown): boolean =>
  failureType(error) === "rpc.unavailable" || httpStatus(error) === 503 || clientReason(error) === "Transport"

const describe = (error: unknown): string => {
  const candidate = error as { data?: { message?: string }; message?: string }
  return candidate?.data?.message ?? candidate?.message ?? "Usage is unavailable right now. Try again in a moment."
}

export default Plugin.define({
  id: "zai-usage.tui",
  async setup(context) {
    const zai = context.client.rpc(ZaiUsageRpc)
    const theme = context.theme
    // Aborted when the plugin is torn down; every request and wait below ends with it.
    const stream = new AbortController()
    const untilDisposed = { signal: stream.signal }

    const [snapshot, setSnapshot] = createSignal<UsageSnapshot | undefined>(undefined)
    // Sessions the server put on hold until a quota reset; the badge shows when they resume.
    const [waiting, setWaiting] = createSignal<readonly Waiting[]>([])
    // Countdowns, peak hours and wake times pass on their own schedule: one
    // timer, re-armed for whichever comes next, re-renders the badge right then.
    const [tick, setTick] = createSignal(0)
    /**
     * Width of the status cell the badge shares with the directory, as the
     * host lays it out (measured on 2.6.7): about 40 columns on the home
     * screen, whose prompt keeps an 80-column box and centres it in wider
     * terminals, and in a session whatever the view leaves beside its key
     * hints. An empty box stretched across the row reports the row's width on
     * every resize; the badge reports where it landed, and what the host keeps
     * to its right is whatever the row does not give it. Undefined until both
     * are known, and the badge then shows in full.
     *
     * A resize is not the only way the cell changes: the host adds and drops
     * siblings to the right of the badge (the IDE selection label, its own
     * counters), which moves the badge without resizing it, and nothing
     * reports that. So the badge box is the probe and it stays mounted even
     * when its text is empty for lack of room; a watchdog reads it again,
     * which is what brings a hidden badge back.
     */
    const [cell, setCell] = createSignal<number | undefined>(undefined)
    let row: number | undefined
    let rightOfBadge: number | undefined
    const measure = () => row !== undefined && rightOfBadge !== undefined && setCell(row - rightOfBadge)
    const senseRow = function (this: Renderable) {
      row = this.width
      measure()
    }
    const senseBadge = function (this: Renderable) {
      // `x` counts from the root and the row may sit anywhere, so the badge's
      // offset is read against its own row.
      const rowBox = this.parent
      if (rowBox) {
        row = rowBox.width
        rightOfBadge = rowBox.width - (this.x - rowBox.x) - this.width
      }
      measure()
    }
    // The badge box of the moment; the host replaces it whenever the slot
    // goes empty and comes back, so it is looked up through `ref`.
    let badge: Renderable | undefined
    const capture = (node: Renderable) => {
      badge = node
    }
    let due: NodeJS.Timeout | undefined
    /** The instant a countdown to `resetAt` next changes: its minute marks are set by the reset, not by the wall clock. */
    const nextFlip = (resetAt: number | undefined, now: number): number | undefined =>
      resetAt === undefined || resetAt <= now ? undefined : resetAt - Math.floor((resetAt - now) / 60_000) * 60_000
    const arm = (list: readonly Waiting[]) => {
      clearTimeout(due)
      const now = Date.now()
      const current = snapshot()
      const upcoming = [nextFlip(current?.fiveHour?.resetAt, now), nextFlip(current?.weekly?.resetAt, now), peakStatus(now).transitionsAt, ...list.map((entry) => entry.at)].filter(
        (at): at is number => at !== undefined && at > now,
      )
      if (upcoming.length === 0) return
      due = setTimeout(() => {
        setTick((value) => value + 1)
        // A wake time that has passed means the session is asking again; the server's next event tells the rest.
        const live = list.filter((entry) => entry.at > Date.now())
        if (live.length !== list.length) setWaiting(live)
        arm(live)
      }, Math.min(...upcoming) - now + 1)
    }
    /** New numbers: show them, and look out for their next change. */
    const showSnapshot = (fresh: UsageSnapshot | undefined) => {
      setSnapshot(fresh)
      arm(waiting())
    }
    /** A new waiting list: show it, and wake at its soonest resume. */
    const showWaiting = (list: readonly Waiting[]) => {
      setWaiting(list)
      arm(list)
    }

    /** One RPC call through the retry ladder above; any other failure propagates at once. */
    async function attempt<T>(run: () => Promise<T>, retries = RETRY_DELAYS_MS.length): Promise<T> {
      for (let rung = 0; ; rung++) {
        try {
          return await run()
        } catch (error) {
          if (rung >= retries || !unreachable(error) || stream.signal.aborted) throw error
          await pause(RETRY_DELAYS_MS[rung], stream.signal)
        }
      }
    }
    const get = (maxAgeMs: number, retries?: number): Promise<UsageSnapshot> =>
      attempt(async () => (await zai.get({ maxAgeMs }, untilDisposed)) as unknown as UsageSnapshot, retries)

    // When the server was first found unreachable; cleared as soon as it answers again.
    let outage: number | undefined
    /** A failed pull is an answer unless the server is unreachable, which starts the outage clock. */
    const settle = (error: unknown): boolean => {
      if (!unreachable(error)) return true
      outage ??= Date.now()
      return false
    }

    /** Refresh the badge; resolves false only when the server stayed unreachable. */
    const pull = async (maxAgeMs: number, retries?: number): Promise<boolean> => {
      try {
        showSnapshot(await get(maxAgeMs, retries))
        return true
      } catch (error) {
        // Keep the last known badge through transient failures; hide it only when Z.ai is not configured.
        if (failureType(error) === "no_credentials") showSnapshot(undefined)
        return settle(error)
      }
    }
    const pullWaiting = async (retries?: number): Promise<boolean> => {
      try {
        showWaiting((await attempt(async () => (await zai.waiting({}, untilDisposed)) as unknown as WaitingList, retries)).waiting)
        return true
      } catch (error) {
        return settle(error)
      }
    }

    /**
     * Bring the badge and the waiting list up to date. For one boot budget,
     * counted from the first unreachable answer, every round runs the full
     * ladder and starts again RECONNECT_DELAY_MS later; past that the server is
     * down or its plugin is not coming up, so it gets a single probe every
     * IDLE_POLL_MS instead, for as long as it takes. Resolves false only once
     * the plugin is torn down.
     */
    const sync = async (): Promise<boolean> => {
      for (;;) {
        if (stream.signal.aborted) return false
        const booting = outage === undefined || Date.now() - outage < BOOT_BUDGET_MS
        const retries = booting ? undefined : 0
        if ((await Promise.all([pullWaiting(retries), pull(BADGE_MAX_AGE_MS, retries)])).every(Boolean)) {
          outage = undefined
          return true
        }
        await pause(booting ? RECONNECT_DELAY_MS : IDLE_POLL_MS, stream.signal)
      }
    }

    /** Deliver one event type until the stream drops or the signal aborts; never rejects. */
    const listen = async (event: "refreshed" | "waiting", signal: AbortSignal) => {
      try {
        for await (const update of await zai.events.subscribe(event, { signal })) {
          if (event === "refreshed") showSnapshot(update.data as unknown as UsageSnapshot)
          else showWaiting((update.data as unknown as WaitingList).waiting)
        }
      } catch {
        // Dropped while the server was unavailable.
      }
    }

    // The server refreshes after each session goes idle and pushes updates. The
    // client's `events.on` gives up after the first failure, so drive the stream
    // ourselves: listen until it drops (boot race, server restart), then start
    // over. Listeners are registered before the pulls so that an event raised in
    // between is delivered rather than missed.
    const follow = async () => {
      for (;;) {
        if (stream.signal.aborted) return
        const round = new AbortController()
        const signal = AbortSignal.any([stream.signal, round.signal])
        const dropped = Promise.race([listen("refreshed", signal), listen("waiting", signal)])
        if (!(await sync())) return
        await dropped
        round.abort()
        await pause(RECONNECT_DELAY_MS, stream.signal)
      }
    }
    void follow()

    /**
     * Whether the boxes below are in the tree. They mount with the first
     * numbers and stay mounted from then on, empty when there are none
     * (Z.ai logged out meanwhile): the host's slot is trusted to insert them
     * once, never to bring them back after it has gone empty.
     */
    let mounted = false
    const removeSlot = context.ui.slot({
      append: "prompt.footer.status",
      render: () => {
        void tick()
        const current = snapshot()
        // No numbers and nothing shown yet: no badge and no probe, and the directory keeps the whole row.
        if (!current && !mounted) return null
        mounted = true
        const held = waiting()
        const width = cell()
        // Short on room, the text steps down, to empty at the worst; the box
        // stays mounted either way, as the probe that brings it back.
        const text = (current && badgeText(current, Date.now(), held, { maxWidth: width === undefined ? undefined : width - DIRECTORY_MIN_COLS })) ?? ""
        const level = current ? badgeLevel(current, held) : "normal"
        const fg =
          level === "error"
            ? theme.text.feedback.error.base
            : level === "warning"
              ? theme.text.feedback.warning.base
              : theme.text.muted
        return (
          <>
            <box position="absolute" left={0} right={0} height={0} onSizeChange={senseRow} />
            <box style={{ flexShrink: 0 }} onSizeChange={senseBadge} ref={capture}>
              <text fg={fg} wrapMode="none">
                {text}
              </text>
            </box>
          </>
        )
      },
    })
    // Re-read the probe this often; a frame laid out since the last look is
    // all it takes for a moved badge to be measured at its new place. Nothing
    // re-renders unless the cell actually changed.
    const watchdog = setInterval(() => {
      if (badge && !badge.isDestroyed) senseBadge.call(badge)
    }, WATCHDOG_MS)

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "zai.usage.show",
          title: "Z.ai usage",
          group: "Z.ai",
          palette: true,
          slash: { name: "zai" },
          run: async () => {
            try {
              const fresh = await get(DIALOG_MAX_AGE_MS)
              showSnapshot(fresh)
              // Widest line of the plain render is 49 columns, inside the 54-column content area
              // of the default `medium` dialog (measured against the v2.4.3 TUI).
              await context.ui.dialog.alert({
                title: "Z.ai Coding Plan",
                message: renderPlain(fresh, { selectedModelID: context.ui.model.current()?.modelID, waiting: waiting() }),
              })
            } catch (error) {
              await context.ui.dialog.alert({ title: "Z.ai usage", message: describe(error) })
            }
          },
        },
      ],
    }))

    return () => {
      clearInterval(watchdog)
      clearTimeout(due)
      stream.abort()
      removeSlot()
    }
  },
})
