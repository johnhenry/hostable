// Checks the adapters' answers for a failed `<Upstream url=>` under Bun or
// Deno, whose fetch() errors differ from Node's. Run after `npm run build`:
//   bun scripts/check-upstream-status.mjs
//   deno run -A scripts/check-upstream-status.mjs
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { compile, Gateway, Upstream } from "../dist/src/index.js";

const runtime = globalThis.Bun ? "bun" : globalThis.Deno ? "deno" : "node";
const { serve } = await import(`../dist/adapters/${runtime}.js`);

/** A raw TCP server; resolves to its port. */
const listen = (onConnection) =>
  new Promise((resolve) => {
    const server = createServer((socket) => {
      socket.on("error", () => {});
      onConnection(socket);
    });
    server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, server }));
  });
const url = (port, scheme = "http") => `${scheme}://127.0.0.1:${port}/`;

const free = await listen(() => {});
await new Promise((resolve) => free.server.close(resolve));
const gateway = await listen(() => {});
await new Promise((resolve) => gateway.server.close(resolve));
const hangs = await listen(() => {});
const closes = await listen((socket) => socket.once("data", () => socket.end()));

const compiled = await compile(
  Gateway({
    children: [
      Upstream({ path: "/refused", url: url(free.port) }),
      Upstream({ path: "/closed", url: url(closes.port) }),
      Upstream({ path: "/not-tls", url: url(closes.port, "https") }),
      Upstream({ path: "/no-such-host", url: "http://backend.invalid/" }),
      Upstream({ path: "/slow", url: url(hangs.port), timeout: 100 }),
    ],
  }),
);
serve(compiled, { port: gateway.port, hostname: "127.0.0.1" });

for (const [path, expected] of [["refused", 502], ["closed", 502], ["not-tls", 502], ["no-such-host", 502], ["slow", 504]]) {
  const res = await fetch(url(gateway.port) + path);
  await res.text();
  assert.equal(res.status, expected, `${runtime}: /${path}`);
}
console.log(`ok: ${runtime} answers 502 and 504 for failed upstreams`);
process.exit(0);
