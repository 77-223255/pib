// A prompt must appear exactly once in the client's view, no matter when the
// connection is opened, dropped or re-opened around it.
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { Client, send, startServer } from "./harness.mjs";

type Act =
  | { op: "connect" }
  | { op: "drop" }
  | { op: "send"; text: string };

type State = { sent: string[]; connected: boolean };
type Snap = { connected: boolean; hello: number; omitted: number; messages: string[]; userTexts: string[]; queued: number };
type Session = Awaited<ReturnType<typeof open>>;

async function open() {
  const server = await startServer();
  const client = new Client(server.base);
  return {
    server,
    client,
    async connect() {
      const before = client.view.hello;
      client.connect();
      await client.waitHello(before);
    },
    async drop() {
      client.drop();
    },
    async send(text: string) {
      const before = client.view.settled;
      const userBefore = client.view.userTexts.length;
      await send(server.base, text);
      if (client.view.connected) {
        await client.waitFor(
          () => client.view.settled > before && client.view.userTexts.length > userBefore,
          5000,
        );
      }
    },
    snap(): Snap {
      return { ...client.view };
    },
    async close() {
      client.drop();
      await server.stop();
    },
  };
}

const pib = host<Session, Act, void, Snap>({
  open,
  act: (s, a) => (a.op === "connect" ? s.connect() : a.op === "drop" ? s.drop() : s.send(a.text)),
  observe: (s) => s.snap(),
  close: (s) => s.close(),
});

export default test<Act, State, { pib: typeof pib }>({
  id: "pib-protocol",
  description: "one prompt, one message; reconnect keeps the view honest",
  maxSteps: 8,
  hosts: { pib },
  state: (): State => ({ sent: [], connected: false }),
  choices(w): Choice<Act>[] {
    const out: Choice<Act>[] = [
      choice<Act>({ op: "connect" }, 2),
      choice<Act>({ op: "drop" }),
      choice<Act>({ op: "send", text: "q" + w.state.sent.length }),
    ];
    return out;
  },
  act(w, a) {
    if (a.op === "send") w.state.sent.push(a.text);
    if (a.op === "connect") w.state.connected = true;
    if (a.op === "drop") w.state.connected = false;
    return w.hosts.pib.send(a);
  },
  check(w) {
    const snap = w.snapshots.pib;
    if (!snap) return;
    expect(snap.connected, "connection").toEqual(w.state.connected);
    if (!snap.connected) return;
    for (const text of w.state.sent) {
      const n = snap.userTexts.filter((m) => m === text).length;
      expect(n, `user messages reading "${text}"`).toEqual(1);
    }
  },
});
