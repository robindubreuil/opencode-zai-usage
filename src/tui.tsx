/** @jsxImportSource @opentui/solid */
/**
 * CLI plugin: live quota badge in the status line + `/zai` command, including
 * when sessions held at a quota limit resume.
 *
 * Zero model calls, zero credentials. All data arrives through the
 * `zai-usage` RPC served by the server plugin in `src/index.ts`.
 */

import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import { ZaiUsageRpc, type UsageSnapshot, type WaitingList } from "./rpc"
import type { Waiting } from "./retry"
import { badgeLevel, badgeText, renderPlain } from "./render"

const BADGE_MAX_AGE_MS = 60_000
const DIALOG_MAX_AGE_MS = 15_000

/**
 * Right after startup the server is still booting: TUI RPC calls are
 * location-less, so the server resolves them against its default location,
 * which loads lazily on that very request. Until its plugins are registered
 * (~1.4 s observed on a cold start) the call fails with `rpc.unavailable`; the
 * very first request can instead be answered with HTTP 503 `service_starting`.
 * Both are worth retrying; everything else is a real answer.
 */
const RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000]
/** Pause before re-subscribing to the event stream after it drops. */
const RECONNECT_DELAY_MS = 2_000

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** RPC failures arrive as plain `{ type, message, data? }` objects; transport failures as `Error`s. */
const failureType = (error: unknown): string | undefined => {
  const type = (error as { type?: unknown } | null | undefined)?.type
  return typeof type === "string" ? type : undefined
}

/** Undeclared HTTP statuses surface as `ClientError`s with the status under `cause`. */
const httpStatus = (error: unknown): number | undefined => {
  const candidate = error as { name?: unknown; reason?: unknown; cause?: { status?: unknown } } | null | undefined
  if (candidate?.name !== "ClientError" || candidate.reason !== "UnexpectedStatus") return undefined
  return typeof candidate.cause?.status === "number" ? candidate.cause.status : undefined
}

const booting = (error: unknown): boolean => failureType(error) === "rpc.unavailable" || httpStatus(error) === 503

const describe = (error: unknown): string => {
  const candidate = error as { data?: { message?: string }; message?: string }
  return candidate?.data?.message ?? candidate?.message ?? "Usage is unavailable right now. Try again in a moment."
}

export default Plugin.define({
  id: "zai-usage.tui",
  async setup(context) {
    const zai = context.client.rpc(ZaiUsageRpc)
    const theme = context.theme

    const [snapshot, setSnapshot] = createSignal<UsageSnapshot | undefined>(undefined)
    // Sessions the server put on hold until a quota reset; the badge shows when they resume.
    const [waiting, setWaiting] = createSignal<readonly Waiting[]>([])
    // Ticker so countdowns in the badge stay fresh even between refreshes.
    const [tick, setTick] = createSignal(0)
    const timer = setInterval(() => {
      setTick((value) => value + 1)
      // A wake time that has passed means the session is asking again; the server's next event tells the rest.
      setWaiting((list) => {
        const live = list.filter((entry) => entry.at > Date.now())
        return live.length === list.length ? list : live
      })
    }, 60_000)

    const get = async (maxAgeMs: number): Promise<UsageSnapshot> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return (await zai.get({ maxAgeMs })) as unknown as UsageSnapshot
        } catch (error) {
          const delay = RETRY_DELAYS_MS[attempt]
          if (delay === undefined || !booting(error)) throw error
          await sleep(delay)
        }
      }
    }

    const pull = async (maxAgeMs: number) => {
      try {
        setSnapshot(await get(maxAgeMs))
      } catch (error) {
        // Keep the last known badge through transient failures; hide it only when Z.ai is not configured.
        if (failureType(error) === "no_credentials") setSnapshot(undefined)
      }
    }
    const pullWaiting = async () => {
      try {
        setWaiting(((await zai.waiting({})) as unknown as WaitingList).waiting)
      } catch {
        // The next event or reconnect restores the list.
      }
    }
    void pull(BADGE_MAX_AGE_MS)
    void pullWaiting()

    // The server refreshes after each session goes idle and pushes updates.
    // The client's `events.on` gives up after the first failure, so drive the
    // stream ourselves: whenever it drops (boot race, server restart), wait,
    // re-pull, and subscribe again.
    const stream = new AbortController()
    const follow = async (event: "refreshed" | "waiting", apply: (data: unknown) => void, repull: () => void) => {
      for (;;) {
        try {
          for await (const update of zai.events.subscribe(event, { signal: stream.signal })) apply(update.data)
        } catch {
          // Dropped while the server was unavailable.
        }
        if (stream.signal.aborted) return
        await sleep(RECONNECT_DELAY_MS)
        repull()
      }
    }
    void follow("refreshed", (data) => setSnapshot(data as unknown as UsageSnapshot), () => void pull(BADGE_MAX_AGE_MS))
    void follow("waiting", (data) => setWaiting((data as unknown as WaitingList).waiting), () => void pullWaiting())

    const removeSlot = context.ui.slot({
      append: "prompt.footer.status",
      render: () => {
        void tick()
        const current = snapshot()
        const held = waiting()
        const text = current && badgeText(current, Date.now(), held)
        if (!current || !text) return null
        const level = badgeLevel(current, held)
        const fg =
          level === "error"
            ? theme.text.feedback.error.base
            : level === "warning"
              ? theme.text.feedback.warning.base
              : theme.text.muted
        return <text fg={fg}>{text}</text>
      },
    })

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
              setSnapshot(fresh)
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
      clearInterval(timer)
      stream.abort()
      removeSlot()
    }
  },
})
