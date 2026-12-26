# opencode-zai-usage

Z.ai GLM Coding Plan quota & usage for [OpenCode](https://opencode.ai) v2 — one
token-efficient tool, a live status-line badge, and sessions that resume on
their own after a quota limit. No installer, no config surgery, no extra agent
round-trips, zero runtime dependencies.

## What you get

- **`zai_usage` tool** — compact, accurate quota report for the agent to call
  on demand: 5-hour credit window, weekly limit, and monthly MCP tool usage,
  each with percentage, progress bar, and reset time, plus derived absolute
  credits for your plan tier. `detail: true` adds the 24-hour model/tool
  breakdown and a pricing reference block; `wait: true` blocks until an
  exhausted window resets.
- **Status-line badge** — `ZAI 21% · 2h 41m · wk 1% · 5d 3h` in the prompt
  footer (5-hour and weekly window, each with its reset countdown), always
  current (refreshed as usage events land). Color-coded at 60% and 90% of
  whichever window is closest to its limit, with a `· peak` marker during
  peak hours and `· resume 14:03` while sessions wait for a reset. It sits
  beside the working directory in the status row and steps down as that space
  narrows: the peak tag and the weekly countdown go first, then the 5-hour
  countdown, the weekly share, down to `ZAI 21%` (nothing below 8 columns),
  and steps back up as room returns.
  While sessions wait, the resume time outlasts every other tag
  (`ZAI · resume 14:03`). Zero model calls, and it re-syncs on its own after a
  service restart.
- **`/zai` command** — instant dialog with the full quota table, credits, and
  pricing (your selected model highlighted). Zero model calls.
- **Auto-resume** — a step that hits a Z.ai quota limit is held until the
  window resets instead of failing. See [Resumes on its own](#resumes-on-its-own).

## Credits & pricing

The monitoring API reports percentages of your **credit** allowance
(docs.z.ai/devpack/overview), not raw tokens. The plugin derives absolute
credits from the plan tier the API reports (Lite 2,000/10,000, Pro
12,000/60,000, Max 28,000/140,000 per 5h/week) and shows reference pricing:

- Peak hours are Mon–Fri 14:00–18:00 SGT; everything else is off-peak at
  0.5× credits. The badge flags peak windows and the dialog counts down to
  the next transition.
- Model credit multipliers (GLM-5.4: 4.6/1.1/16, GLM-5.3: 6.9/1.7/24,
  GLM-5.3-Flash: 2.3/0.56/8 for input/cached/output) and the MCP per-call
  cost (1.2) come from the docs. While the limited-time Flash offer is
  running (Nov 24, 2026 – Jan 31, 2027), the dialog also notes its 0.5× rate.

These constants live in `src/pricing.ts` with their source and check date —
quota percentages always come live from the API, and static values are never
mixed into live numbers. The China plan publishes the same table and the
same peak hours (docs.bigmodel.cn/cn/coding-plan/overview), so everything
here applies to both.

## Resumes on its own

A step that fails on a Z.ai quota limit does not end the session. The plugin
takes over OpenCode's retry decision:

- **Quota limits** (5-hour window: 1308, 1316, 1318, 1320; weekly: 1310, 1317,
  1319, 1321): the session is held until the reset named in the error, plus a
  minute of grace and up to two minutes of random spread — sessions and
  machines that share a reset do not resume in lockstep. A hold is at most
  24 h, and a session waits for at most three distinct resets; beyond that the
  step fails fast, with the reset time in its error.
- **A reset that is already past** while the limit still answers: the session
  asks again every 2–5 minutes, up to four times, then fails fast.
- **Rate limits and overloads** (1302, 1305) and transient failures keep
  OpenCode's short retry ramp, then lengthen to about a minute — an outage
  of a few minutes no longer kills the step.
- **Permanent errors** (no balance, plan expired, model not in the plan, …)
  are never retried: retrying only adds request frequency.

While a session is held, the badge shows `· resume 14:03` (`×2` when more
wait) and turns amber instead of red; `/zai` lists the holds. The wait belongs
to the session — `Esc` stops it — and the badge clears when it resumes.

**Off-peak by choice.** Credits cost half outside peak hours, so with the
[`deferPeak`](#options) option a session whose reset falls inside them is not
resumed into the peak: it waits until peak ends, at most four hours longer,
and the badge shows that later time.

**Models can wait too.** While a window is exhausted, every `zai_usage` report
ends with one line saying so. Calling it with `wait: true` blocks until the
reset (at most six hours away), re-checking every minute — waiting sessions
share one check — and returns fresh numbers under a headline such as
`Waited 1h 02m for the 5-hour window to reset (14:03).`

## Install

```sh
opencode plugin add robindubreuil/opencode-zai-usage#v0.2.1
```

One command: installs the plugin at that tag and registers it in your global
OpenCode configuration. Needs OpenCode 2.2.3 or newer: the plugin is
type-checked against the plugin SDK, and tested on 2.6.7.

A tag stays where it is, so `opencode plugin update` finds nothing newer. To
upgrade, remove the old spec and add the new tag — `opencode plugin remove`
takes the spec exactly as configured, tag included. `opencode plugin list`
shows what is installed. To follow the 0.2.x releases on its own, install
`robindubreuil/opencode-zai-usage#semver:^0.2.0` instead: OpenCode resolves a
version range whenever its plugins start — at server start, after a
configuration change, then every 24 hours — and takes in the newest matching
release without being asked.

Prefer manual configuration? Reference the tag (or a local checkout) in
`~/.config/opencode/opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["robindubreuil/opencode-zai-usage#v0.2.1"] // or: "/absolute/path/to/opencode-zai-usage"
}
```

Authenticate as usual with `/connect` → **Z.AI Coding Plan**. That's the whole
setup.

## How it works

```
Z.ai monitoring API            OpenCode server                TUI
────────────────────           ─────────────────              ─────────────────
 /api/monitor/usage/  ──fetch──▶ zai-usage plugin   ──RPC──▶  badge + /zai
 quota/limit               (credentials · shared cache ·       dialog
 model-usage *             usage events)
 tool-usage  *
```

- **Credentials** come from OpenCode's integration layer
  (`ctx.integration.connection`), never from parsing files. Falls back to
  `ZHIPU_API_KEY` (or legacy `ZAI_API_KEY`) when no connection exists.
- **One fetch, many consumers**: one quota cache per account for the whole
  server process. OpenCode loads the plugin once per project directory, and
  every copy shares that cache, with in-flight deduplication, to serve the
  tool, the badge, the dialog and the retry decisions. Usage events
  (`session.usage.updated` — every model call of every session, including
  parallel ones — and the end of each run) refresh it, at most one fetch per
  30 s across the process; a 5-minute refresh covers usage made elsewhere, and
  each waited-for reset is followed by one refresh of its own.
- **The API key never leaves the server plugin.** The TUI talks to it over
  the plugin RPC channel and receives parsed snapshots only.
- **Only percentages are reported for token windows** — the monitoring API
  does not expose absolute plan limits, so none are invented.
- **Retry decisions** are made in OpenCode's `retry` hook, by a pure policy
  (`src/retry.ts`) with no host imports. Reset times are read in the
  provider's clock, measured from each quota response, so a skewed local
  clock never wakes a session early. The quota is refreshed right after every
  reset that was waited for, badge and dialogs included.

## Platforms

Both Z.ai global (`api.z.ai`, integrations `zai-coding-plan`/`zai`) and China
(`open.bigmodel.cn`, integrations `zhipuai-coding-plan`/`zhipuai`) are
supported and detected from whichever integration you connected. Env-var
users on the China endpoint set the [`platform` option](#options).

## Options

```jsonc
{
  "plugins": [{ "package": "robindubreuil/opencode-zai-usage#v0.2.1", "options": { "platform": "cn", "deferPeak": true } }]
}
```

- `platform` — `"cn"` or `"global"` (default), for the env-var route only.
- `deferPeak` — `true` holds sessions through peak hours; see
  [Off-peak by choice](#resumes-on-its-own).

## Development

```sh
npm install
npm run check        # typecheck
npm run smoke        # policy + render checks, then a live API test (prints parsed quota, never the key)
```

`scripts/smoke.ts` always runs the pure checks and exits 1 on failure. The
live part reads credentials the same way the plugin does, minus the
integration layer, and is skipped without a token.

**Local loading**: directory plugins need entry files at the package root, so
`index.ts` and `tui.tsx` re-export from `src/` (they are excluded from the npm
package via `files`, where `exports` takes over). Point `plugins` at this
directory and restart the service; `opencode plugin list` and
`opencode api get /api/plugin` know it a few seconds after the restart — about
ten on a fresh clone, while the plugins load.

## License

MIT
