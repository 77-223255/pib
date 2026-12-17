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

## Another device

pib listens on `127.0.0.1` only. Share it inside your tailnet:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:4780
tailscale serve status                                   # https://<machine>.<tailnet>.ts.net
tailscale serve reset                                    # stop sharing
```

A `/s/<id>` link opens the same conversation on another device; two devices are two viewers of one pi session. pib has no login: anyone your tailnet ACLs allow can run commands as you. Keep it on `serve`, never `funnel`. Behind a proxy that changes the Host header, set `PIB_ALLOWED_HOSTS` to the hostname you actually use.
