/**
 * Process-wide quota cache: one snapshot, one in-flight fetch and one clock
 * skew per account, shared by every plugin instance in the server process.
 *
 * OpenCode loads the plugin once per location (project directory) into the
 * same process. Module state is not shared between those instances —
 * `globalThis` is — so without this cache, N live locations would mean N
 * snapshots and N lockstep fetches for one account, on every usage event.
 *
 * Only data lives here. Timers, holds and the channel to a location's
 * clients stay with each instance, and an instance settles its own account
 * before every touch: nothing stays bound to an account that was switched
 * away from or logged out. A failure crosses as plain data, since each
 * module copy has its own error classes.
 */

import type { UsageSnapshot } from "./rpc"
import { errorOf, failureOf, type Failure, type Platform, type QuotaSnapshot } from "./zai"

/** Keyed per account, so two accounts never read each other's numbers. */
export interface Account {
  readonly token: string
  readonly platform: Platform
}

/** The quota fetch of the caller that starts it; only that caller's runs. */
export type Load = (onSkew: (skewMs: number) => void) => Promise<QuotaSnapshot>

/** A fetch's outcome. Never a rejected promise, so a shared failure is data too. */
type Outcome = { readonly snapshot: UsageSnapshot } | { readonly failure: Failure }

const keyOf = (account: Account) => `${account.platform}\n${account.token}`

/** Lives on `globalThis`: the one object every location's module copy shares. */
const REGISTRY = Symbol.for("opencode-zai-usage.stores")
const registry = (): Map<string, QuotaStore> => {
  const root = globalThis as unknown as Record<symbol, Map<string, QuotaStore> | undefined>
  return (root[REGISTRY] ??= new Map())
}

export class QuotaStore {
  /** The provider's clock minus the local one, as last measured on a quota response. */
  skewMs = 0
  private inflight: Promise<Outcome> | undefined
  private cache: { readonly snapshot: UsageSnapshot; readonly at: number } | undefined

  private constructor(private readonly account: Account) {}

  /** The cache of this account, created on first use: same account, same process → same cache. */
  static open(account: Account): QuotaStore {
    const key = keyOf(account)
    const stores = registry()
    let store = stores.get(key)
    if (!store) stores.set(key, (store = new QuotaStore(account)))
    return store
  }

  /** Whether this cache serves the given account. */
  serves(account: Account): boolean {
    return keyOf(account) === keyOf(this.account)
  }

  /** The last snapshot, however old: what a failed fetch falls back to. */
  get last(): UsageSnapshot | undefined {
    return this.cache?.snapshot
  }

  /** The cached snapshot when no older than `maxAgeMs`. */
  peek(maxAgeMs: number): UsageSnapshot | undefined {
    const cached = this.cache
    return cached && Date.now() - cached.at <= maxAgeMs ? cached.snapshot : undefined
  }

  /** Fresh enough to serve without a fetch. */
  fresh(maxAgeMs: number): boolean {
    return this.peek(maxAgeMs) !== undefined
  }

  get busy(): boolean {
    return this.inflight !== undefined
  }

  /** The cached snapshot when no older than `minAgeMs`, else what a shared fetch returns. */
  async get(minAgeMs: number, load: Load): Promise<UsageSnapshot> {
    return this.peek(minAgeMs) ?? this.fetch(load)
  }

  /** One fetch at a time; concurrent callers share it. The clear-up hangs off the shared promise itself, so a late joiner can never drop a newer fetch. */
  private fetch(load: Load): Promise<UsageSnapshot> {
    this.inflight ??= load((skew) => {
      this.skewMs = skew
    })
      .then(
        (quota): Outcome => {
          const snapshot: UsageSnapshot = { ...quota, platform: this.account.platform, fetchedAt: Date.now() }
          this.cache = { snapshot, at: Date.now() }
          return { snapshot }
        },
        (error): Outcome => ({ failure: failureOf(error) }),
      )
      .finally(() => {
        this.inflight = undefined
      })
    return this.inflight.then((outcome) => {
      if ("failure" in outcome) throw errorOf(outcome.failure)
      return outcome.snapshot
    })
  }
}
