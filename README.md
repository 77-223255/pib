# pib

A minimal, terminal-like web UI for the [pi](https://pi.dev) coding agent. Input, send, stop.
Markdown, LaTeX, tool calls, images. No sidebar, no settings, no extra panels.

## Requirements

- Node.js 22.19 or newer
- pi installed and authenticated (`~/.pi/agent`)

## Install

```bash
npm link           # expose the `pib` command
```

The browser builds (marked, KaTeX, highlight.js) are committed under `public/vendor`, so running pib
needs no dependencies. To rebuild them: `npm install && npm run vendor`.

## Run

```bash
pib        # start the server and open the page, or open the existing one
pib stop   # stop it
```

One server, one pi session. `pib` starts the agent in the directory it is first run in; running it
again opens the existing page instead of starting a second server or tab.

## As an app

Chromium-based browsers install pib as an app: Android Chrome turns it into a WebAPK with its own
icon and splash screen, and on the desktop `omarchy webapp install "pib" http://127.0.0.1:4780` puts
a launcher in the app menu (Chrome runs the page in its own window). Both read the same manifest,
served at `/manifest.webmanifest` with the current theme's color, so the system bar and the splash
screen match the desktop. On a phone, open the tailnet URL in Chrome and use *Add to Home screen*.

`public/sw.js` exists only so the page stays installable; it caches nothing, because pib serves
every asset with `cache-control: no-store` and the transcript arrives over SSE. The manifest's
colors are fixed rather than taken from the desktop theme: the splash screen belongs to the app.

On a phone the viewport is told to resize with the keyboard (`interactive-widget=resizes-content`),
so the composer rides above it instead of disappearing underneath, and the prompt field grows to
16px on touch screens so Chrome does not zoom the page when it is focused. The enter key is labelled
send. The page opts out of Chrome's translate prompt: pib streams into the transcript and repaints
it, which would wipe anything the translator had put there.

## From another device (Tailscale)

pib listens on `127.0.0.1` only. Share it inside your tailnet with `tailscale serve` (MagicDNS and
HTTPS must be enabled for the tailnet; tailscaled issues the certificate on first use and renews it):

```bash
tailscale serve --bg --https=443 http://127.0.0.1:4780   # https://<machine>.<tailnet>.ts.net
tailscale serve status                                   # shows the URL
tailscale serve reset                                    # stop sharing
```

The URL is the machine's MagicDNS name, so it is fixed: `https://omarchy.tailfe49e0.ts.net/` keeps
working from any device in the tailnet for as long as the machine is called `omarchy`. A node that
was answered before its certificate existed fails with a TLS error until tailscaled finishes the
ACME order; `tailscale cert <name>` shows the state and retrying a minute later usually completes it.

`pib` binds 4780 (or the next free port) and `tailscale serve` keeps pointing at 4780, so the URL
serves whichever `pib` is running and answers 502 while none is. Two things to keep in mind: the URL
follows the port, so a second `pib` that lands on 4781 is not the one behind it, and `tailscale
serve` only proxies — it adds no login.

Optionally, run a server as a user service instead of a terminal `pib` (use a port the CLI will not
take, e.g. 4790, or point `serve` at whatever it uses):

```ini
[Unit]
Description=pib — pi web UI, reachable from the tailnet
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=%h
ExecStart=%h/.local/share/mise/installs/node/latest/bin/node %h/Projects/code/pib/server.mjs --port 4790 --cwd %h
Environment=PATH=%h/.local/share/mise/installs/node/latest/bin:%h/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/share/omarchy/bin
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

```bash
loginctl enable-linger "$USER"   # start at boot, no login session needed
systemctl --user enable --now pib
systemctl --user restart pib     # after changing the port or cwd
journalctl --user -u pib -f      # logs
```

Without HTTPS certificates, `tailscale serve --bg --http=8080 4780` serves plain HTTP on the
tailnet instead.

pib has no login of its own: anyone your tailnet ACLs allow can run commands as you through the
agent, so keep it on `tailscale serve` and never `funnel`. POSTs are accepted when their Origin
matches the Host they arrived on, so the proxy works while cross-site requests stay blocked.

## Keys

| Action | Key |
| --- | --- |
| send, or steer while running | `Enter` |
| newline | `Shift`+`Enter` |
| stop, and pull queued prompts back into the editor | `Esc` or `■` |
| jump to the newest message when scrolled up | click `↓` |
| remove the last image or text tag | `Backspace` on an empty prompt |

In menus: `↑`/`↓` move, `Enter` select, `Esc` close, `Tab` completes a slash command.

## Slash commands

`/new` `/resume` `/compact` `/name` `/session` `/thinking` `/model` `/clone` `/copy` `/add`
`/export` `/quit`

- `/resume` lists sessions of the current folder; `/resume all` (or `Tab`) shows every session.
  `Ctrl+D` twice deletes one; the current session is protected.
- `/thinking` and `/model` open pickers; `/model` has a search field. `/export [path]` writes HTML.
- `/quit` stops the pib server (like `pib stop`) and disconnects the page; the session file stays.
- pi skills are not listed in `/`; they still run when typed (`/skill:name`).

## Input

Images can be pasted, dropped, or picked with `/add` (on a phone that is the system picker, and the
only way to reach the camera or the gallery). Tap any image — in a reply, in a tool box or in the
composer — to open it at its own size and scroll around it; tap it again to fit the width, `Esc` or
`×` to close. They appear in the
composer at their natural size, capped at
`min(28vh, 300px)`; the attachment area is capped at `min(32vh, 340px)` and scrolls, so many images
cannot grow the composer without bound. The prompt stops growing at five lines and scrolls; a pasted
block over 12 lines becomes a `▤ N lines` tag. Enter sends, Shift+Enter breaks the line, and the
`↑` button next to the prompt sends the same way — it is there for touch screens.

While the agent runs, a new prompt is queued by pi (steering) instead of joining the transcript. It
stays pinned below the live answer, labelled `queued`, and moves into the conversation only when pi
delivers it; one prompt is one bubble, even when the page and the server disagree about whether a
run is in progress. Delivery order and batching are pi's own (one steering message at a time by
default). Stopping (Esc / ■) clears the queue and puts its text back in the editor, so an
interrupted queue does not start another run.

`$...$` and `$$...$$` render with KaTeX. Code is highlighted with highlight.js, in the theme's own
colours. Every tool call is one block, and each tool wears a colour the theme names (read blue, bash
orange, edit magenta, and so on); when a theme repeats a hue, the later role takes another lightness of
its own hue first — the family stays — and only turns the wheel once those levels are spent. A running call is quieter, with a dashed edge and a
trailing ellipsis; a failed one turns red, name and error together. Thinking keeps a quiet hue of
its own, at full strength while the model is still writing. Inside, tools get their own
layout: bash (command and full output), read/write (highlighted source), edit (coloured diff),
codemode (highlighted script); other tools show their arguments and output. Folded, the bar says what
the call touched — a path, a command, a query — and nothing else. Opened, that line wraps instead of
being cut, and the row grows out of the folded bar on the same spring. Closing folds back on an
ease-out — quicker than the way in, and without the spring: a fold that bounces open again reads as
hesitation.
Output is never cut: long output scrolls inside the block, and pi's truncation note still names the
full-output file. Images and errors from tool results are shown in the same block.

## Notes

- The server spawns `pi --mode rpc` and streams the JSONL event stream over SSE; prompts and aborts
  go back over HTTP. One page, one session, one child process. Reloading mid-run replays the
  events since the last save, so the streaming answer and the running tool come back.
- Markdown links open in a new tab; the chat itself never navigates away.
- The transcript follows the newest line, including images that decode after the frame is painted.
  Scrolling up stops the follow; the `↓` arrow jumps back to the newest line.
- A reply can show a local image with `![alt](/absolute/path.png)`; pib serves image files under your
  home directory or `/tmp` through `/api/media`. Data URLs work too.
- Sessions are pi's own, under `~/.pi/agent/sessions`.
- Theme colors come from the current Omarchy theme (`colors.toml`); the font from `omarchy font
  current`, which reads fontconfig. Every colour on the page is one of the theme's: its eight roles
  are seated one at a time, so a provider, a thinking level, a tool and a syntax token never wear the
  same colour by accident, and a theme that names eight distinct colours keeps all eight where its
  author put them. The text tiers are the theme's foreground stepped toward its background, so they
  are a hierarchy on any palette. Both follow the desktop live: a new theme or font
  reaches the open page without a restart. Every size is in `rem`, so the browser's own font-size setting
  scales the whole UI (rem and em; KaTeX keeps its own math fonts).
- The line above the composer is the context meter: it fills with the share of the window in use,
  green, yellow past 70%, red past 90%. While the agent runs a light sweeps along the filled part;
  idle, the line sits still.
- The status bar is a name and a provider: the model in grey, the provider in green. The thinking
  level keeps its moving hue.
- Binds `127.0.0.1` only and checks the `Origin` header on POST. Optional environment:
  `PIB_PORT`, `PIB_MODEL`, `PIB_PROVIDER`, `PIB_NO_OPEN`.
