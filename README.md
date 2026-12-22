# pib

A quiet web interface for [pi](https://pi.dev).

Markdown, LaTeX, tools, images. No sidebar, no settings, no extra panels.

![pib](docs/hero.png)

![Omarchy themes: Gruvbox, Catppuccin Latte, Nord](docs/themes.png)

## Run

Node 26.15.1+ and an authenticated pi:

```bash
npm link
pib
```

pib prints a URL. Open it.

`pib stop` waits for pi to finish. `pib reload` restarts.

![tool calls](docs/tools.png)

![opening a tool call](docs/demo.gif)

One URL, one session. The same conversation follows you to another device. Switch sessions or start a new one any time — a run keeps going in the background.

Stop from the terminal, never from the page.

## Other commands

```bash
pib status [--json]       # running state, lease, health, index and viewer counts
pib doctor [--json]       # Node, pi, config, lease, server, log and session index checks
pib config [check]        # layered config values and where each came from
pib index rebuild         # rebuild the derived SQLite session index from JSONL
```

## Another device

pib listens on `127.0.0.1` only. Share it inside your tailnet:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:4780
tailscale serve status                                   # https://<machine>.<tailnet>.ts.net
tailscale serve reset                                    # stop sharing
```

A `/s/<id>` link opens the same conversation on another device; two devices are two viewers of one pi session. pib has no login: anyone your tailnet ACLs allow can run commands as you. Keep it on `serve`, never `funnel`. Behind a proxy that changes the Host header, set `PIB_ALLOWED_HOSTS` to the hostname you actually use.

## Architecture

pib is a small server plus a static client; pi's JSONL session files remain the
source of truth.

- `server.mjs` — composition root: config → theme → session store/pool → HTTP.
- `src/pi-rpc.mjs` — one pi RPC child: strict JSONL framing, request ids, timeouts.
- `src/session-pool.mjs` — runtime pool, SSE fan-out, replay journal, backpressure, idle close, session handlers.
- `src/session-store.mjs` — rebuildable SQLite index of session heads (`~/.cache/pib/index.sqlite`); JSONL stays authoritative. Corrupt/old indexes are discarded and rebuilt; a missing DB never loses sessions.
- `src/http-app.mjs` / `src/http-util.mjs` / `src/security.mjs` — `/api/v1` routing (legacy `/api/*` aliases stay for cached pages), host/origin/cross-site admission.
- `src/static.mjs` / `src/theme.mjs` — shell, manifest, media, theme palette and font.
- `src/config.mjs` — layered config: defaults < `~/.config/pib/config.json` (or `PIB_CONFIG`) < environment < CLI flags.
- `src/supervisor.mjs` — keeps the server alive across crashes with bounded exponential backoff; a clean shutdown (exit 0) ends it.
- `src/observability.mjs` — event-loop stall watch exposed in `/api/v1/health` and `pib doctor`.
- `public/core.js` — pure transcript projection (also imported by Node tests).
- `public/store.js` — front-end store, four-state holds (`loading | unavailable | failed | ready`), session-note reducer.
- `public/app.js` — DOM wiring and rendering (ES module).

Protocol v1: every SSE event carries `v: 1` and a per-session monotonic `seq`
(hello/replay envelopes exempt; replay events carry their own `seq`). The client
ignores unknown protocol versions rather than guessing at event shapes.

### Config file

Optional `~/.config/pib/config.json` (JSON):

```json
{
  "port": 4780,
  "pi": "pi",
  "model": "",
  "provider": "",
  "allowedHosts": ["my-host.tailnet.ts.net"],
  "sessionIdle": 30,
  "font": ""
}
```

Environment overrides: `PIB_PORT`, `PIB_PI`, `PIB_MODEL`, `PIB_PROVIDER`,
`PIB_ALLOWED_HOSTS` (comma-separated), `PIB_SESSION_IDLE` (`off` disables idle
close), `PIB_FONT`, `PIB_CONFIG`. CLI `--port` overrides all of them.
`pib config check` prints each value with its source and reports problems.

### Tests

```bash
npm test
```

Tests use Node's built-in test runner with a scripted fake pi RPC process
(`test/support/fake-pi.mjs`) and a crashing fixture for the supervisor. They
cover protocol envelopes, config precedence, session index rebuild/corruption,
security admission, transcript projection, four-state holds, SSE integration,
CLI lifecycle (`open/status/doctor/reload/stop`) and supervisor backoff.
