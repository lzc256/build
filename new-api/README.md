# Build version

The workflow follows upstream `main` on scheduled builds. A manual workflow
run can select a different upstream ref; patches target the current upstream layout.

The `build-version` patch writes the checked-out upstream commit's committer date
in `Asia/Shanghai` and its seven-character hash to `VERSION`, for example
`2026-07-04 23:42:03 (1ae7574)`. The upstream Dockerfile embeds this value in both
the frontend and backend, including the `/api/status` version displayed by the UI.
The date describes the source commit, not when the image was built. A runtime
`VERSION` environment variable overrides the embedded backend version.

# Active custom patches

- `balance-script`: sandboxed JavaScript channel balance scripts, state persistence and result messages; a script answers for every channel type, including a plugin channel whose plugin reports no balance.
- `self-use-default-price`: use model ratio 0.5 for unconfigured models in self-use mode.
- `billing-header-filter`: remove Claude Code billing-header markers from forwarded requests.
- `oauth-step-up`: offer linked OAuth for sensitive browser actions even with a password,
  Passkey or 2FA enrolled; prefer it in the dialog. Login second-factor policy,
  provider/account binding checks and single-use operation proofs stay in place.
  For built-in OIDC and custom providers with the `openid` scope, step-up requests
  include `prompt=login` and `max_age=0` to request fresh authentication from the
  identity provider (including Pocket ID). Ordinary login is unchanged.
- `build-version`: embed the checked-out source commit date and hash.
- `privacy-masking`: adds a builtin `request-mask` request plugin backed by
  magpie's rule engine, plus an optional AstrLink Guard local PII model. Secrets
  and personal data become stable placeholders before relay and are restored in
  responses (including SSE), with a metadata-only admin dashboard. Model files
  and magpie source are fetched at build/runtime, not stored in this repo; see
  `patches/privacy-masking/README.md`.
- `secondary-domain`: treat every host other than `ServerAddress` as a restricted
  entry point. A secondary domain answers `/api/status` as if the primary address,
  OIDC, Passkey and third-party sign-in had never been configured, and keeps
  payment redirects and Midjourney image URLs on the address the browser is
  using. Its sign-in endpoints answer like a stock instance whose provider is not
  configured, so nothing reveals that another address exists. See "Secondary
  domain" below.
- `channel-archive`: pure frontend channel archiving. A manually disabled channel
  whose name contains `.archived` is hidden from the list by default; a toolbar
  toggle (localStorage), row/bulk archive and unarchive actions, and an English
  note in the "Delete All Disabled" confirmation expose it. The channel table
  defaults to 100 rows per page and shows the visible/archived-adjusted total
  next to the original total as `22 (31)` (current page only). The implementation
  lives in a new `web/src/features/channels/channel-archive.tsx`; existing files
  only receive small hook insertions, and no locale files change. Backend data
  and routing are untouched.

Protocol conversion and model configuration use the upstream implementation.
The legacy `classic-build` script remains on disk but is not used by this workflow.

# Secondary domain

`ServerAddress` is the primary address: the one address that is fully featured.
Any other host the instance answers on is a secondary entry point. Visitors of a
secondary domain must not learn that the primary one exists, so there:

- `/api/status` returns an empty `server_address`, disabled `oidc_*`/`passkey_*`
  and no third-party provider ids. The SPA builds its links from
  `window.location.origin` when these values are empty, so it needs no change and
  shows only password sign-in.
- The sign-in endpoints answer exactly like a stock instance whose provider is
  not configured, instead of rejecting with a code of their own. A dedicated
  response — a `403`, a bespoke error code — would itself announce that this
  instance has another, hidden address:
  - `POST /api/oauth/state` → the body an unknown provider gets
    (`Invalid parameters`).
  - `GET /api/oauth/{provider}` → the body an unknown provider gets
    (`Unknown OAuth provider`).
  - WeChat, Passkey login and Passkey second factor → their own "not enabled"
    or "method unavailable" responses, produced by the same branches that run on
    a site without them.
  - Telegram keeps its permanent `410 TELEGRAM_LEGACY_AUTH_REMOVED`, so it needs
    no guard at all.
- `GET /api/verify/methods` drops linked-provider step-up verification, so
  sensitive actions fall back to the password.
- Payment return URLs, Stripe success/cancel URLs and Midjourney image URLs use
  the address of the request, so a buyer on the secondary domain stays there.

Deployment notes:

- `SERVER_ADDRESS` must name the primary domain (e.g. `https://panel.example.com`).
  Leave it empty only for a single-address deployment; an empty value keeps every
  request primary. The patch drops the upstream `http://localhost:3000`
  compile-time default so a fresh install cannot be mistaken for a secondary one.
- The primary/secondary decision reads `X-Forwarded-Proto` and `X-Forwarded-Host`,
  so the reverse proxy must **overwrite** them rather than pass client values
  through:

  ```nginx
  proxy_set_header Host              $host;
  proxy_set_header X-Forwarded-Host  $host;    # not $http_x_forwarded_host
  proxy_set_header X-Forwarded-Proto $scheme;
  ```

  With `$host`, a client-supplied header is discarded and the split cannot be
  spoofed; if the client can choose the value, it can pose as the primary site.
- Both origins must be listed for session cookies:
  `SESSION_COOKIE_SECURE=true` and
  `SESSION_COOKIE_TRUSTED_URL=https://panel.example.com,https://shop.example.net`.
  Cookies carry no `Domain` attribute, so each domain keeps its own session.
- Epay (易支付) needs no fixed callback in its dashboard: `notify_url` and
  `return_url` are sent per order. Both follow the buyer's address, because these
  parameters are handed to the browser and posted to the cashier page — letting
  `notify_url` name the primary address published it on every checkout. The
  webhook then arrives on whichever domain the buyer used, so every domain the
  instance answers on must be publicly reachable.
- `CustomCallbackAddress` is honoured on the primary address only, and the Waffo
  `notify`/`return` overrides likewise: on a secondary domain they are ignored in
  favour of the request address, since a configured value names the primary
  domain and would resurface in the checkout payload. The password-reset link
  follows the request address for the same reason.
- The identity provider still needs `https://panel.example.com/oauth/oidc`
  registered. The secondary domain never starts an OIDC flow, so it needs none.
- Remaining, intentional leaks to review by content: `TaskPublicAddress`
  (pin it, or task artifact URLs fall back to `ServerAddress`), the
  administrator-authored `Notice`, `About`, `HomePageContent`, `DocsLink` and the
  console `ApiInfo` list. Do not put primary-domain links there.
- Administrators signed in on the secondary domain still see the full settings
  page, including `ServerAddress` and the OIDC configuration, because
  `/api/option/` is an authenticated admin endpoint.

# Balance Script Documentation

This document describes the custom balance script feature for new-api channels.

## Overview

Balance scripts fetch a channel balance by running a short JavaScript program on
the embedded moejs engine — the one new-api already runs its task plugins on.
Nothing is spawned: the script runs in-process, so there is no interpreter binary,
no extra module and no wrapper process.

**Important**: Scripts MUST call `newapi.balance.set()` to return the balance.
`print()`, `require()` and file/process/socket access do not exist.

## When a script runs

A script in the channel's `settings.balance_script` answers before any built-in
answer, for every channel type:

- a built-in channel type (OpenAI dashboard billing, DeepSeek, SiliconFlow, …)
  uses the script instead of its own query;
- an Advanced Custom channel uses the script instead of its configured balance
  endpoint;
- a Task Plugin channel (type 61) uses the script even when its plugin exports
  no `buildBalanceRequest`/`parseBalance` hooks — the plugin channel otherwise
  has no balance query at all. The `Query Balance` action is offered for such a
  channel, and the scheduled update of all balances queries it too;
- a multi-key channel joins its keys into `CHANNEL_KEY` (`,` separated) and sets
  `CHANNEL_IS_MULTI_KEY` to `"1"`, so the script decides how to report one
  balance for all of them.

Without a script, every channel type keeps its stock behaviour: the plugin
channel asks its plugin, and a plugin without balance hooks still answers that
it reports none.

### Dependency handling

moejs is already a dependency of upstream new-api, which runs its task plugins on
it, so the patch adds nothing to `go.mod`/`go.sum` and the image needs no extra
build step. The engine is alpha and its API may still change: an upstream bump
that reshapes what this patch calls fails the build, not the running service. The
patch keeps that surface small — create a runtime, compile a classic script,
install host functions, convert values, interrupt.

### Resource limits and trust model

moejs budgets the memory one runtime keeps and can be interrupted from another
goroutine, so the envelope is:

| Guard | Value | Why |
|---|---|---|
| wall clock | 30s | `Runtime.Interrupt`, polled between VM instructions |
| retained memory | 128MB | `Options.MemoryLimit`; the engine measures what the run still holds, so garbage does not count, and stops the script itself |
| per fetch | 10s, 16 calls, 1MB body | bounds the one call that cannot be interrupted |
| oversized single results | — | `repeat`, `padStart`, `padEnd` and `new ArrayBuffer` throw a catchable `RangeError` once past what the budget leaves |
| dynamic code | 1MiB of source | the engine's default `MaxDynamicSource` caps `eval` and `new Function` |
| collected text / state / source | 72KiB / 64KiB / 64KiB | what the script logs, persists and is itself |

Scripts still run **in the server process**: the engine stops a runaway script by
interrupt — which runs no `catch` or `finally` — or by the memory budget, and a
panic escaping a host function is recovered into a script error. Treat
`ChannelWrite` as a trusted-admin permission: a script reads the channel's key and
writes its balance, so do not hand it to people who may write hostile scripts. If
that ever changes, the answer is process isolation (subprocess plus rlimit/cgroup),
not a different engine.

## API Reference

### `newapi.environ` (object, read-only)

Channel input parameters:

| Key | Description |
|-----|-------------|
| `CHANNEL_BASE_URL` | Channel's base URL |
| `CHANNEL_KEY` | API key (for multi-key channels: all keys joined with `,`) |
| `CHANNEL_TYPE` | Channel type integer, as string |
| `CHANNEL_ID` | Channel ID, as string |
| `CHANNEL_IS_MULTI_KEY` | `"1"` if multi-key channel, `"0"` otherwise |

### `newapi.fetch(options)` — The Only Way Out

```js
const r = newapi.fetch({
  url: "https://example.com/v1/user/balance",  // required
  method: "GET",                                // optional, default GET
  headers: { Authorization: "Bearer " + key },   // optional
  body: "{\"a\":1}",                           // optional
});
// r -> { status: 200, headers: { ... }, body: "..." }
```

`options` may also be a plain URL string. `fetch` throws on failure, so wrap it
in `try`/`catch` when a provider has several endpoints.

| Limit | Value |
|-------|-------|
| Schemes | `http`, `https` only |
| Per-request timeout | 10s |
| Response body | 1 MiB (larger responses throw) |
| Calls per run | 16 |
| Redirects | 3 |
| Private / loopback / link-local targets | rejected |

### `newapi.state` — State Persistence

For saving login tokens, session data, etc. across balance checks.

| Method | Description |
|--------|-------------|
| `state.get()` | Previous state as parsed JSON, or `{}` on first run |
| `state.getRaw()` | Previous state as a raw string, or `""` on first run |
| `state.save(obj)` | Save state (any JSON-serializable value) |
| `state.saveRaw(s)` | Save a raw string |

State size limit: 65536 bytes. State is only written when the script saves it.

### `newapi.balance` — Result Output (Required)

| Method | Description |
|--------|-------------|
| `balance.set(value)` | Set channel balance (number). **Must be called at least once.** |

### `newapi.debug` — Result Message

| Method | Description |
|--------|-------------|
| `debug.log(...args)` | Collects a message line; arguments are joined with spaces |

Multiple calls produce multiple lines in the channel's result message. Total
message text is capped at 72 KiB; further lines are dropped.

## JavaScript Environment

Scripts are classic JavaScript, sloppy mode unless they start with `"use strict"`,
so an implicit global (`x = 1`) still works. Standard ECMAScript is available and
nothing else: `JSON`, `Math`, `Date`, `String`/`Array`/`Object` methods, regular
expressions, `try`/`catch`, `class`, closures, `let`/`const`, template strings,
`Promise`, `BigInt`, `Proxy`. There is no `require()`, no `process`, no timers and
no `print()`. Each run gets its own runtime, and the builtins it shares are frozen:
patching a prototype is ignored in sloppy mode and throws in strict mode.

## Example Scripts

### Basic Balance Fetch

```js
const url = newapi.environ.CHANNEL_BASE_URL + "/v1/user/balance";
const resp = newapi.fetch({
  url: url,
  headers: { Authorization: "Bearer " + newapi.environ.CHANNEL_KEY },
});
const data = JSON.parse(resp.body);

newapi.balance.set(data.balance);
```

### With State Persistence (Login Token)

```js
const s = newapi.state.get(); // {} on the first run
let token = s.token;

if (!token) {
  const login = newapi.fetch({
    url: newapi.environ.CHANNEL_BASE_URL + "/v1/login",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "user", password: "pass" }),
  });
  token = JSON.parse(login.body).token;
  s.token = token;
  newapi.state.save(s);
}

const resp = newapi.fetch({
  url: newapi.environ.CHANNEL_BASE_URL + "/v1/user/balance",
  headers: { Authorization: "Bearer " + token },
});
const data = JSON.parse(resp.body);

newapi.balance.set(data.balance);

if (data.new_token) {
  s.token = data.new_token;
  newapi.state.save(s);
}
```

### Picking A Field From A Provider List

```js
const PROVIDER = "trae-global";      // data[].provider
const WINDOW = "Dollar Usage";       // windows[].name
const AMOUNT_KEY = "remaining";      // field used as amount
const LIMIT_KEY = "limit";           // field used as the cap

const resp = newapi.fetch({
  url: newapi.environ.CHANNEL_BASE_URL + "/v1/magpie/quotas",
  headers: { Authorization: "Bearer " + newapi.environ.CHANNEL_KEY },
});

let item = {};
for (const provider of JSON.parse(resp.body).data) {
  if (provider.provider === PROVIDER) { item = provider; break; }
}

let win = {};
for (const window of item.windows || []) {
  if (window.name === WINDOW) { win = window; break; }
}
if (!win.name && (item.windows || []).length) { win = item.windows[0]; }

newapi.debug.log(item.name + " [" + win.name + "]");
newapi.balance.set(win[AMOUNT_KEY] || 0);
```

### Debugging

```js
newapi.debug.log("Channel:", newapi.environ.CHANNEL_ID);
const resp = newapi.fetch(newapi.environ.CHANNEL_BASE_URL + "/v1/user/balance");
newapi.debug.log("Response:", resp.status, resp.body);
newapi.balance.set(JSON.parse(resp.body).balance);
```

## Security and Limits

There is no process sandbox any more; isolation comes from the engine's empty
environment plus caps at every entry point:

1. **No host capability by default**: a fresh moejs runtime knows ECMAScript and
   the `newapi` object this patch installs. File system, processes, sockets and
   `require()` are not exposed.
2. **Single egress path**: `newapi.fetch()` is the only network call, restricted
   to `http`/`https`, and it refuses loopback, private, link-local and multicast
   addresses (it dials the resolved IP itself, so DNS answers cannot change
   between the check and the connection).
3. **Entry-point limits**: 30s wall clock (the VM is interrupted, not killed),
   10s per request, 1 MiB per response, 16 fetches per run, 128 MiB of retained
   memory, 72 KiB of messages, 64 KiB of state, 64 KiB of script source.
4. **Panic isolation**: an exception escaping the engine is returned as a script
   error instead of crashing the process.

Every size above is enforced by the host or by the engine, so a runaway script is
stopped instead of being allowed to exhaust the process. What a script may still
do with the balance and the key it is handed is bounded by `ChannelWrite`, so
script authors are expected to be trusted channel administrators.

## Error Handling

Script errors are returned as `balance script error: ...` with the position of
the failure:

```
balance script error: TypeError: Cannot read properties of null (reading 'foo')
    at <balance_script>:2:1
```

Common errors:

- `balance script error: ...` — the script threw (message includes line/column)
- `balance script error: newapi.balance.set() was never called` — no result set
- `balance script error: balance script timed out after 30s` — exceeded 30s
- `balance script error: balance script kept more than 128 MB in memory` — exceeded the memory budget
- `newapi.fetch(): unsupported scheme "file", only http and https are allowed`
- `newapi.fetch(): address 127.0.0.1 is not allowed` — private target blocked
- `newapi.fetch(): called more than 16 times`
- `newapi.fetch(): response body exceeds 1048576 bytes`
- `balance script error: TypeError: balance script state exceeds 65536 bytes`
- `balance script error: TypeError: newapi.state.save() value is not JSON serializable: TypeError: Converting circular structure to JSON`
- `balance script exceeds 65536 bytes` — the source itself is too large

## Migrating from the goja engine

An earlier version of this patch ran balance scripts on goja. `newapi` kept its
shape and the limits did not move, but six behaviours follow the new engine:

- `newapi.balance.set("abc")` now throws `newapi.balance.set() requires a number`
  instead of storing NaN. Coerce first when the value comes from JSON:
  `const n = Number(value); if (!Number.isFinite(n)) throw new Error("no balance");`
- `newapi.state.save()` serializes with `JSON.stringify`: a `Date` keeps its
  milliseconds, an `undefined` or function member is dropped instead of being
  stored as `null`, keys keep insertion order, and `NaN`/`Infinity` become
  `null` — only a cycle is an error now.
- `newapi.state.get()` parses the stored state once. State that an older build
  wrote double-encoded reads back as a string; peel it once and save it again:
  `let s = newapi.state.get(); if (typeof s === "string") s = JSON.parse(s); newapi.state.save(s);`
- `newapi.fetch()` wants strings: `url`, `method`, `body` and every header value
  must be a string, otherwise the decoder throws its own message
  (`json: cannot unmarshal number into Go struct field balanceFetchOptions.headers.a of type string`).
  The old `options must be an object or a URL string` and `headers must be an object`
  messages are gone.
- `newapi.debug.log()` no longer hides a throwing `toString()`: the exception
  reaches the script and fails the run.
- Recursion is no longer cut at 256 frames; the engine's own depth limit applies.

A script that only uses string headers and a numeric balance needs no change.
