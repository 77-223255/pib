# pib

A minimal, terminal-like web UI for the [pi](https://pi.dev) coding agent. Input, send, stop.
Markdown, LaTeX, tool calls, images. No sidebar, no settings, no extra panels.

[![version](https://img.shields.io/github/v/tag/77-223255/pib?label=version&color=8a8a8d)](https://github.com/77-223255/pib/tags)

![pib](docs/hero.png)

## Install

Node 22.19 or newer, and pi installed and authenticated (`~/.pi/agent`).

```bash
npm link     # expose the `pib` command
```

`public/vendor` holds the browser builds of marked, KaTeX and highlight.js, so running pib needs no
dependencies; `npm install && npm run vendor` rebuilds them.

## Run

```bash
pib         # a new session in this folder
pib stop    # stop the server and every session; waits for pi to finish
pib reload  # stop the same way, then start again
```

One server, many sessions: a page is a pi session. `pib` in another folder opens another, and
`/new` or `/resume` switches this page while the others keep running. A session lives in its URL
(`/s/<id>`): reloading, opening the link on a phone, or restarting the server comes back to it.

## Keys

| Action | Key |
| --- | --- |
| send, or steer while running | `Enter` |
| newline | `Shift`+`Enter` |
| stop, and pull queued prompts back into the editor | `Esc` or `■` |
| jump to the newest message when scrolled up | click `↓` |
| remove the last image or text tag | `Backspace` on an empty prompt |

Menus: `↑`/`↓` move, `Enter` selects, `Esc` closes, `Tab` completes a command in `/` and switches the
scope in `/resume`.

## Commands

`/new` `/resume` `/compact` `/thinking` `/model` `/add`

`/new` switches this page to a fresh session; `/resume` lists this folder's sessions (`/resume all`
every session, `Ctrl+D` twice deletes). `/thinking` and `/model` open pickers; `/model` has a search
field. Stopping is terminal-only: `pib stop` waits for pi to finish a run or compaction and prints
the time. Closing a page only leaves its session behind, ready for `/resume`. pi skills are not
listed in `/` but still run when typed (`/skill:name`).

## Appearance

Colours come from the current Omarchy theme (`colors.toml`), the font from `omarchy font current`, and
both follow the desktop without a restart. The theme's eight colours are seated one per role, so a
provider, a thinking level and a tool never wear the same one by accident; syntax tokens borrow the
same eight, which is why a keyword and an edit are the same family. The text tiers are the foreground
stepped toward the background, which is what keeps a light theme light.

![three themes](docs/themes.png)

A row rises into place on a spring when it first appears, and opening a call grows it out of its bar.
Closing folds it back on an ease-out, without the spring — the way out is quicker than the way in.
`prefers-reduced-motion` turns all of it off.

![opening and closing a call](docs/spring.gif)

## As an app, or from another device

Chromium installs pib as an app — `omarchy webapp install "pib" http://127.0.0.1:4780` — and Android
Chrome turns it into a WebAPK; on a phone, open the tailnet URL in Chrome and *Add to Home screen*.
The app starts at `/` with a new session; a `/s/<id>` link can be bookmarked or shared and opens the
same conversation. Two devices on one session are two viewers, both seeing the answer as it is
written, including one that joins mid-run.

pib listens on `127.0.0.1` only. To reach it from another device:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:4780   # https://<machine>.<tailnet>.ts.net
tailscale serve reset                                    # stop sharing
```

It has no login of its own: anyone your tailnet ACLs allow can run commands as you through the agent.
Keep it on `serve` and never `funnel`.

## Notes

- One `pi --mode rpc` per open session; reloading or joining mid-run replays the in-flight answer
  and continues live. The page shows the last three user turns; earlier turns stay in the session
  file and the agent's context, so ask the agent if you need them. An idle session with no viewer is
  closed after thirty seconds (`PIB_SESSION_IDLE`); its file and URL remain.
- A local image in a reply (`![alt](/absolute/path.png)`) loads through `/api/media`, which serves
  image files under your home directory and `/tmp` only. Images can be pasted, dropped, or picked
  with `/add`; tap one to open it at its own size.
- While the agent runs, a new prompt is queued by pi and pinned under the answer until it is
  delivered; `Esc` pulls it back into the editor.
- Output is never cut: long output scrolls inside its block, and pi's truncation note still names the
  full-output file.
- The transcript follows the newest line, in a glide rather than a jump. Scrolling up stops the
  follow; the `↓` arrow brings it back.
- The line above the composer is the context meter — green, yellow past 70%, red past 90% — and the
  status bar carries the folder, the model, the provider and the thinking level.
- Type is in `rem`, so the browser's own font size scales the text. Static files are named by their
  content, so a reload paints from cache instead of waiting for the stylesheet; the service worker is
  network-first with a cache behind it, so a dead tunnel still shows the last shell.
- Binds `127.0.0.1` and checks the `Origin` header on POST. `PIB_PORT`, `PIB_MODEL`, `PIB_PROVIDER`,
  `PIB_SESSION_IDLE` (seconds; `off` keeps idle sessions open) and `PIB_NO_OPEN` change the defaults.
