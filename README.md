# pib

A quiet web interface for [pi](https://pi.dev).

Markdown, LaTeX, tools, images. No sidebar, no settings, no extra panels.

![pib](docs/hero.png)

![Omarchy themes: Gruvbox, Catppuccin Latte, Nord](docs/themes.png)

## Run

Node 22.19+ and an authenticated pi:

```bash
npm link
pib
```

pib prints a URL. Open it.

`pib stop` waits for pi to finish. `pib reload` restarts.

![tool calls](docs/tools.png)

![opening a tool call](docs/demo.gif)

One URL, one session. The same conversation follows you to another device.

Stop from the terminal, never from the page.
