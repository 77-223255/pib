# pib

A minimal, terminal-like web UI for the [pi](https://pi.dev) coding agent. Input, send, stop.
Markdown, LaTeX, tool calls, images. No sidebar, no settings, no extra panels.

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
pib        # start the server and open the page, or open the existing one
pib stop   # stop it
```

One server, one pi session. `pib` starts the agent in the directory it is first run in; running it
again opens the page it already serves instead of starting a second one.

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

`/new` `/resume` `/compact` `/name` `/session` `/thinking` `/model` `/clone` `/copy` `/add`
`/export` `/quit`

`/resume` lists the sessions of this folder, `/resume all` every session, `Ctrl+D` twice deletes one.
`/thinking` and `/model` open pickers; `/model` has a search field. `/quit` stops the server and
leaves the session file. pi skills are not listed in `/` but still run when typed (`/skill:name`).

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

pib listens on `127.0.0.1` only. To reach it from another device:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:4780   # https://<machine>.<tailnet>.ts.net
tailscale serve reset                                    # stop sharing
```

It has no login of its own: anyone your tailnet ACLs allow can run commands as you through the agent.
Keep it on `serve` and never `funnel`.

## Notes

- The server spawns `pi --mode rpc` and streams its JSONL events over SSE; prompts and aborts go back
  over HTTP. Reloading mid-run replays the events, so the streaming answer and the running call come
  back.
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
- Type is in `rem`, so the browser's own font size scales the text. Static files revalidate behind
  the cached copy, so a reload paints at once instead of waiting for the stylesheet, and the service
  worker is network-first with a cache behind it, so a dead tunnel still shows the last shell.
- Binds `127.0.0.1` and checks the `Origin` header on POST. `PIB_PORT`, `PIB_MODEL`, `PIB_PROVIDER`
  and `PIB_NO_OPEN` change the defaults.
