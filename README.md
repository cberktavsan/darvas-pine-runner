# darvas-pine-runner

A standalone runner for [Pine Script](https://www.tradingview.com/pine-script-docs/) indicators. It wraps
[PineTS](https://github.com/LuxAlgo/PineTS) in a Web Worker behind a static page. An embedding
application opens the page in a sandboxed iframe, sends a script plus candles with `postMessage`,
and receives plot series and drawings as JSON.

The runner is a separate program with its own origin. It stores nothing, calls no network, and
knows nothing about the application that embeds it. Any page can use it through the protocol below.

License: AGPL-3.0-only (see `LICENSE`). PineTS is AGPL-3.0 as well.

The same runner also works as an HTTP server that runs each script in a Deno process with no
permissions. See [Server mode](#server-mode).

## Why an iframe

PineTS transpiles Pine to JavaScript and evaluates it with `new Function`. A script therefore runs
with the full privileges of its JavaScript context. Running user scripts in an ordinary server
process would let a script read `process.env` or call `fetch`. In browser mode the runner keeps
scripts in the visitor's browser, inside a sandboxed iframe on the runner's own origin. The embedding page's cookies and storage are on
another origin, so a script cannot read them.

The page's Content-Security-Policy is `connect-src 'none'`, and the worker that runs the script is
started from a blob URL, so it inherits that policy: `fetch`, `XMLHttpRequest` and `WebSocket` fail
inside a script. The policy has to allow `'unsafe-eval'` because PineTS needs it. A script can waste
the visitor's own CPU and nothing else, and the host page terminates the worker when a run exceeds
its time budget. `bun run dev` serves the worker as a normal module without this policy; test the
network block against `bun run build` and `bun run preview`.

Use `sandbox="allow-scripts allow-same-origin"`, not `allow-scripts` alone: an opaque origin makes
the CSP `'self'` source match nothing, which blocks the runner's own scripts.

## Embedding

```html
<iframe src="https://pine.example.com/" sandbox="allow-scripts allow-same-origin" hidden></iframe>
```

```js
const frame = document.querySelector("iframe");
window.addEventListener("message", (event) => {
  if (event.source !== frame.contentWindow) return;
  if (event.data.type === "pine-runner:ready") console.log("pinets", event.data.pinets);
  if (event.data.type === "pine-runner:result") console.log(event.data);
});
frame.contentWindow.postMessage(
  {
    type: "pine-runner:run",
    id: "run-1",
    source: '//@version=6\nindicator("EMA")\nplot(ta.ema(close, 20))',
    timeframe: "60",
    symbol: "BTCUSDT",
    candles: { time: [...], open: [...], high: [...], low: [...], close: [...], volume: [...] },
    timeoutMs: 10000,
  },
  "https://pine.example.com",
);
```

The runner answers to `event.source` with the sender's origin.

## Protocol

Types live in `src/protocol.ts`.

### `pine-runner:ready` (runner to host)

Sent once after the page loads. Carries `protocol` (currently `2`) and the `pinets` version.

### `pine-runner:run` (host to runner)

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | Echoed in the reply. |
| `source` | string | Pine Script v1 to v6, or PineTS JavaScript syntax. Scripts older than v5 are rewritten to v5 first (see below). |
| `candles` | columnar OHLCV | `time` is the bar open time in milliseconds since epoch. All columns share one length. |
| `candlesBuffer`, `candleCount` | ArrayBuffer and number, optional | The same bars packed as Float64 rows of `time, open, high, low, close, volume`, and how many there are. See below. |
| `timeframe` | string | TradingView format: `1`, `5`, `15`, `60`, `240`, `D`, `W`, `M`. |
| `symbol` | string, optional | Exposed to the script as `syminfo.ticker`. |
| `syminfo` | object, optional | `prefix`, `description`, `type`, `basecurrency`, `currency`, `timezone`, `session` of the chart's instrument. `syminfo.tickerid` is `prefix:symbol`. A field left out reads as na (`""`); timezone and session default to `Etc/UTC` and `24x7`. Fundamentals are always na. |
| `inputs` | object, optional | Input overrides keyed by the Pine variable name. |
| `timeoutMs` | number, optional | Default 10000, maximum 60000. |

Two runs execute at once, each in a Web Worker of its own. Further runs wait in arrival order.

A run that carries `candlesBuffer` and `candleCount` reads its bars from the buffer, and `candles`
may then be empty or left out. Name the buffer in the transfer list and it moves to the runner
without a copy:

```js
const { buffer, count } = packCandlesFloat64(candles); // src/protocol.ts
frame.contentWindow.postMessage(
  { type: "pine-runner:run", id: "run-2", source, timeframe: "60", candlesBuffer: buffer, candleCount: count },
  "https://pine.example.com",
  [buffer],
);
```

The runner ignores a run whose buffer holds fewer than `candleCount` bars.

### `pine-runner:cancel` (host to runner)

`{ type: "pine-runner:cancel", id }` gives up a run. A run that still waits never starts. A run
in progress stops at once: the runner terminates its worker and boots a new one. Either way the
runner answers the run with `{ id, ok: false, error: { message: "cancelled" } }`, and no later
result arrives for that id. A cancel for a run that has already answered, or that another window
sent, does nothing.

### `pine-runner:result` (runner to host)

`{ id, ok: true, result }` or `{ id, ok: false, error: { message, line?, column? } }`.

`result` contains:

- `title`, `shortTitle`, `overlay` from the `indicator()` or `strategy()` declaration, and
  `format`, `precision` and `scale` when the script set them.
- `inputs`: one entry per `input.*` call with `id`, `varId`, `title`, `type`, `defval`, bounds,
  `options` (an `input.enum` lists its titles), `group`, `inline`, `tooltip`, `confirm`, `display`,
  and `value`, the value this run used. An override in the request's `inputs` that names no input
  or that the input rejects is skipped and listed in `warnings`.
- `plots`: every visual call in declaration order. `style` is the PineTS style token: `line`,
  `style_histogram`, `style_columns`, `style_area`, `style_stepline`, `style_circles`,
  `style_cross`, `hline`, `fill`, `shape`, `char`, `background`, `barcolor`, `candle`, `bar`.
  `options` holds the remaining call arguments (`color`, `linewidth`, `plot1`/`plot2` for fills,
  `shape`/`location`/`text` for shapes). `points` has one entry per bar with `value` as a number,
  a boolean for shapes and chars, a four-number array for candles, or `null` for `na`. A point's
  `color`, and a `plotcandle` point's `wickColor` and `borderColor`, are present when the script
  coloured that bar (absent when the bar's colour is na); `shape`, `location` and `height` are
  present where they differ from the plot's options, as on every `plotarrow` bar.
- `labels`, `lines`, `boxes`, `tables`, `polylines`, `linefills`: the final state of drawing
  objects, as PineTS stores them. `x` coordinates are bar indexes unless the object's `xloc` is
  `bt` (bar time). A linefill carries copies of its lines as `line1` and `line2`.
- `alerts`: every bar's `alertcondition()` events (when the condition held) and `alert()` calls,
  with `type`, `id`, `time` (the bar's open), `title`, `message` and `freq`. PineTS would record
  them on the realtime bar only; the runner asks for all of them. At most the newest 5,000.
- `logs`: the script's `log.info`, `log.warning` and `log.error` lines as `{ level, time, message }`,
  the newest 1,000. The runner collects everything printed to the console during a run, so a
  script never writes to the page's console or to the server child's stdout.
- `strategy`: for a `strategy()` script, `closedTrades` and `openTrades`, each with `entryId`,
  `direction`, `quantity`, `entryTime`, `entryPrice` and, once closed, `exitId`, `exitTime`,
  `exitPrice` and `profit`.
- `warnings`: runtime warnings PineTS collected.
- `upgradedFromVersion`: the script's original `//@version` when the runner rewrote it, else `null`.
- `durationMs`: wall-clock time of the run.

### `pine-runner:data-request` (runner to host) and `pine-runner:data-response` (host to runner)

The runner has no network access. When a script reads another symbol or timeframe with
`request.security()`, or declares `indicator(timeframe=...)` (see below), the runner asks the
embedding page for those candles:

```json
{ "type": "pine-runner:data-request", "runId": "run-1", "requestId": "data-1",
  "symbol": "BTCUSDT", "timeframe": "D", "from": 1701475200000, "to": 1704067199999 }
```

`from`, `to` and `limit` are present when the script's range is known. The embedder answers with
the same ids:

```json
{ "type": "pine-runner:data-response", "runId": "run-1", "requestId": "data-1",
  "ok": true, "candles": { "time": [], "open": [], "high": [], "low": [], "close": [], "volume": [] } }
```

or `{ ..., "ok": false, "error": "no data" }`, which fails the run with that message. The embedder
has 15 seconds per request; the wait does not count against the script's time budget. A run may
make at most 12 data requests. The chart's own symbol and timeframe are served from the run
request and never asked for.

The embedder decides what it serves. Treat the request as untrusted input: it comes from a user
script, so validate the symbol and timeframe and serve only data the user may read.

A ticker reaches the embedder with the exchange prefix the script wrote, so `BINANCE:BTCUSDT` is
asked for as `BINANCE:BTCUSDT` and the embedder can read that exchange or refuse the prefix. PineTS
keeps only the text between a ticker's first and second `:`, so `src/exchange-prefix.ts` wraps the
symbol of each `request.security` and `request.security_lower_tf` call before PineTS runs, and the
provider puts the colons back. The chart's own ticker, bare or under `syminfo.prefix`, is asked for
as the run request's `symbol`.

### Fundamentals

`request.financial`, `request.earnings`, `request.economic`, `request.dividends` and
`request.splits` have no data source in PineTS, which answers na. Before PineTS runs,
`src/fundamentals.ts` rewrites each call into a daily `request.security` on a reserved symbol,
which the embedder answers like any other series:

| Call | Symbol the embedder is asked for |
| --- | --- |
| `request.financial(sym, id, period)` | `DARVAS_FINANCIAL\|<sym>\|<id>\|<period>` |
| `request.earnings(sym, earnings.actual)` | `DARVAS_EARNINGS\|<sym>\|earnings_actual` |
| `request.economic(country, field)` | `DARVAS_ECONOMIC\|<country>\|<field>` |
| `request.dividends(sym, dividends.gross)` | `DARVAS_DIVIDENDS\|<sym>\|dividends_gross` |
| `request.splits(sym, splits.numerator)` | `DARVAS_SPLITS\|<sym>\|splits_numerator` or `_denominator` |

`<sym>` keeps its exchange prefix (`NASDAQ:AAPL`); the chart's own ticker, as `syminfo.tickerid`
names it, becomes the run request's `symbol`. The embedder answers one bar a day with open, high,
low and close set to the value public by that day's end and volume 1 on a day the value changed.
With `gaps = barmerge.gaps_on` the script reads the value only on the bar where it changed. A
series the embedder cannot serve fails the run with its message, or is na when the script passes
`ignore_invalid_symbol = true`; `request.economic` is always na then. The `currency` argument is
ignored. PineTS keeps its na for what the rewrite leaves alone: period `FH`, `earnings.estimate`,
`earnings.standardized`, `dividends.net` and a field that is not a literal constant.

## What the runner adds to PineTS

The runner pins PineTS 0.13.1 and works around what that release gets wrong or cannot serve:

- `for i = a to b by -1` counts the wrong way in PineTS; `src/loop-step.ts` passes the step's size.
- The bare `ta.tr` reads as `ta.tr(true)`; `src/true-range.ts` writes out `ta.tr(false)`, so the
  first bar is na as in Pine.
- `ticker.heikinashi()` series are built by the provider from the plain candles. Renko, Kagi,
  Line Break and Point & Figure tickers and library `import`s fail with a message that names them
  (`src/unsupported.ts`), because PineTS would silently run them on standard chart bars or fail
  to transpile them.
- `indicator(timeframe="D", timeframe_gaps=...)` runs the script on that timeframe of the chart
  symbol, which the runner asks for with one data request, and moves the values onto the chart's
  bars as TradingView shows them (`src/timeframe.ts`). PineTS ignores the argument and would run
  on the chart's bars. A script bar's value appears on the last chart bar inside it: on a higher
  timeframe the bar that closes it, on a lower one the last intrabar. With gaps, the default, the
  other chart bars are na and a bar still open when the chart ends shows nothing. Without gaps
  each chart bar repeats the latest value and the open bar shows on the last chart bar. Alerts
  move with the values. As on TradingView, such a script cannot draw labels, lines, boxes,
  tables, polylines or linefills. The argument must be a string literal; one the runner cannot
  read before the run fails with a message instead of running on the wrong bars.
- `time_close` is the next bar's open, as on TradingView.

Known gaps left in PineTS 0.13.1: `a == (b == c)` drops the parentheses (so
`barstate.isfirst == (bar_index == 0)` is false), `ta.supertrend`'s direction is na on its warm-up
bars where TradingView says 1, and `alertcondition()` messages keep their `{{close}}` placeholders.

### Why not PineTS 0.14.0

PineTS 0.14.0 (13 November 2026) fixes those three and more. It is a GitHub release, not a
pre-release, but it is not on npm, where `latest` is still 0.13.1 (checked 26 November 2026). Its
git tag holds no `dist/` and no build script that runs on install, so a git dependency cannot
install it. Built from the tag (commit `d65a16c`) in a container without network, with PineTS's
committed `*.index.ts` files instead of the ones its build regenerates in directory order, the
four bundles match the release's sha256 digests byte for byte, so a vendored tarball would be
reproducible. The runner did not adopt it because it refuses scripts that 0.13.1 and TradingView run.
0.14.0 charges allocations against a memory budget of 64 MB per run that an embedder cannot
raise, and it charges a `var` array again on every bar: on 1,000 bars a top-level
`var array<float> a = array.new_float(20000)` stops with "Script execution budget exceeded: memory
bytes". Of 623 measured public scripts the CFB indicator (mihakralj, `momentum/cfb.pine`) fails
that way; the others ran as on 0.13.1, one more feature probe passed and the supertrend warm-up
was fixed. Two runner changes come with the upgrade:
`setMaxLoops` counts the loop iterations of the whole run instead of one loop, so `MAX_LOOPS` has
to rise, and scripts without `//@version` are refused, so the runner has to read them as v1, as
TradingView does. Try again with the next release, or once 0.14.x reaches npm.

## Legacy scripts

PineTS accepts v5 and v6 only. `src/legacy.ts` rewrites v1 to v4 source into v5 before it runs:
`study()` to `indicator()`, the `ta.`, `math.`, `str.` and `request.` namespaces, typed `input()`
calls, the removed `transp` argument, `iff()`, and the bare colour and style names of v3. Names the
script declares itself are left alone. The rewrite keeps line numbers, so error locations match the
original source. It is a syntactic translation: results can differ from TradingView where v4 and v5
semantics differ, and `upgradedFromVersion` lets the embedder say so.

## Development

```bash
bun install
bun run dev        # http://localhost:5174
bun test
bun run typecheck
bun run build      # dist/
bun run preview    # serves dist/ on 5174
```

## Deployment

`dist/` is static and uses relative asset URLs, so any web server can serve it from any path.
Serve it from a registrable domain other than the embedding application's. A subdomain of the
application's domain is same-site with it, so a script that escaped the sandbox could set the
application's cookies. The policy lives in a meta tag in `index.html` and holds even where the
server sets no headers.

`scripts/deploy-browser.sh` builds one commit and installs it on your own web server over SSH:

```bash
scripts/deploy-browser.sh <commit> deploy@pine.example.com /var/www/pine-runner
```

It exports the commit with `git archive` and runs `bun install --frozen-lockfile`, the tests, the
typecheck and the build in that copy, so nothing uncommitted ships. It writes the commit to
`commit.txt`, copies `dist/` to `releases/<commit>/` under the web root and moves the `current`
symlink there with one rename. `PINE_RUNNER_DEPLOY_TARGET` and `PINE_RUNNER_DEPLOY_ROOT` can replace
the last two arguments. `https://pine.example.com/commit.txt` names the live build. A rollback
points `current` at an earlier release:

```bash
ssh deploy@pine.example.com \
  'cd /var/www/pine-runner && ln -sfn releases/<commit> current.next && mv -T current.next current'
```

`deploy/nginx.conf` is a vhost for that layout. It repeats the policy as a header and adds HSTS,
`nosniff` and `no-referrer`. Files under `assets/` have hashed names and are cached for a year;
browsers revalidate `index.html` on every load, so they pick up a release at once. It compresses
with Brotli and gzip. Brotli needs the ngx_brotli module, and nginx does not start on those lines
without it, so install the module or delete them. Port 80 serves
the webroot for `certbot certonly --webroot` and redirects everything else to HTTPS, and certbot's
renewal timer keeps using that webroot.

AGPL-3.0 gives the users of a hosted runner the right to its source, so deploy commits that are
public.

## Server mode

`bun run build:server` writes two bundles to `dist-server/`:

- `main.js`, an HTTP server for [Deno](https://deno.com). `scripts/serve.sh` starts it with only
  the permissions it needs: listening on its address, reading its `PINE_RUNNER_*` settings and
  starting Deno again.
- `child.js`, which runs one script. Each run gets a process of its own, with an empty
  environment and no permission except reading one PineTS switch by name. It has no network, no
  file system and no subprocesses, reads the request from stdin and writes the answer to stdout,
  which carries nothing else: a script's console output goes into `logs`, and anything printed
  outside a run goes to stderr, which the server drops. The server kills it once the answer is
  in, or after 10 seconds.

Starting Deno and loading `child.js` takes about 185 ms, longer than many runs. The server
therefore boots children before requests arrive and keeps them waiting on stdin
(`src/server/pool.ts`). A child writes an empty line once it has loaded and its answer as one
line of JSON after that. A request takes a waiting child, hands it the job and kills it when
the answer line ends, so no process ever runs a second script. The server keeps
`PINE_RUNNER_WARM_SIZE` children waiting, boots their replacements only while no script runs (a
boot beside a running script slows the script), as many at once as it has run slots, and starts a
child on the spot when none waits. A burst no larger than the pool never waits for a boot, and
each waiting child costs memory: about 60 MB resident under Deno 2.9, half of it shared with the
other children.

A child that boots to wait runs a fixed warm-up job (`src/server/warm-up.ts`) before its empty
line and throws the answer away, so V8 has compiled PineTS before the request's script arrives.
That cuts the run by about a third and adds about 55 ms to a boot that no request waits for. A
child started on the spot skips it, because there it would cost more than it saves. The job is a
constant script on generated bars. It carries no request data and draws nothing, because PineTS
numbers labels, lines, boxes, tables, polylines and linefills with counters that outlive a run.
`src/server/warm-up.test.ts` checks that a warmed child answers a job exactly as a cold one.

Settings: `PINE_RUNNER_TOKEN` (required, 32 characters or more), `PINE_RUNNER_HOST` (default
`127.0.0.1`), `PINE_RUNNER_PORT` (default `8787`), `PINE_RUNNER_CONCURRENCY` (default `2`), the
run slots, and `PINE_RUNNER_WARM_SIZE` (default four per run slot), the waiting children. Deno
must be allowed to read each one: `scripts/serve.sh` and `deploy/pine-runner.service` list them in
`--allow-env`. A server that may not read `PINE_RUNNER_WARM_SIZE` uses the default.

```
POST /run            Authorization: Bearer <token>      X-Pine-Priority: interactive | background
{ "source": "...", "candles": { "time": [...], ... }, "timeframe": "60", "symbol": "BTCUSDT",
  "syminfo": { "prefix": "BINANCE", "type": "crypto" }, "inputs": { "len": 21 }, "series": [] }
```

The answer is `{ "ok": true, "result": RunResult }`, `{ "ok": false, "error": RunError }`, or
`{ "ok": false, "needs": [{ "symbol", "timeframe", "limit"?, "from"?, "to"? }] }`. `needs` lists
the series a script read with `request.security` that the request did not carry. The runner has no
network, so the caller fetches those candles and posts the run again with them in `series`. A
`series` entry may carry `"error": "<message>"` instead of `candles` for a series the caller
cannot serve; the script then sees it as an embedder failure, as in a browser run.

Every answer also carries `timingsMs`, the server's own stages in milliseconds (`ServerRunTimings`
in `src/server/contract.ts`): `queueMs` waiting for a run slot, `sandboxMs` getting a booted
child (near zero when one was waiting), `runMs` from handing over the request until the answer
arrived, and `serializeMs` reading the child's answer and writing the HTTP answer. A caller that
times the whole request can subtract their sum to see its network share. When no child can boot,
`POST /run` answers 503 with `{ "error": "NO_SANDBOX" }`.

At most 32 requests wait for a run slot. `X-Pine-Priority: interactive` marks a run a person is
waiting on; without the header, or with any other value, a run is background. A free slot goes to
the oldest interactive request, and to a background one only when no interactive request waits.
With 32 waiting, a background request is answered 503 with `{ "error": "BUSY" }`. An interactive
one takes the place of the newest waiting background request, which gets the 503, and is refused
itself only when all 32 are interactive.

`GET /health` needs no token and answers `{ "ok": true, "running", "waiting", "idle",
"waitingInteractive", "waitingBackground" }`: runs in progress, requests waiting for a slot,
booted children waiting for a job, and the waiting requests by lane.

`bun run load-test` starts the built server under Deno, posts 50 runs at once, 10 of them
interactive, and prints the percentiles of `timingsMs` by lane. It fails when an interactive run
is refused, when the interactive `queueMs` p99 is over 200 ms, or when the `sandboxMs` p50 of all
runs is over 5 ms. The `sandboxMs` bound needs a pool that covers half the burst, for example
`PINE_RUNNER_WARM_SIZE=32`. `scripts/load-test.ts` lists its arguments.

Deno's permissions are the first wall, not the only one. Run the server on a host that holds no
secrets, as an unprivileged user, with the listener on loopback, outbound traffic blocked and
memory and CPU capped for the whole service. `deploy/pine-runner.service` is a systemd unit that
does this.
