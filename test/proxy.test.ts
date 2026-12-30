// How <Upstream url=> treats what passes through it.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { compile, describeRoutes, Gateway, Group, Upstream, ErrorBoundary } from "../src/index.js";
import { serve } from "../adapters/node.js";
import { toWorker } from "../adapters/cloudflare.js";

async function withBackend(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const echoUrl = (req: http.IncomingMessage, res: http.ServerResponse) => res.end(req.url);
const echoHeaders = (req: http.IncomingMessage, res: http.ServerResponse) => res.end(JSON.stringify(req.headers));

const text = "hello compressed world ".repeat(10);
const encoders: Record<string, (s: string) => Buffer> = {
  gzip: gzipSync,
  deflate: deflateSync,
  br: brotliCompressSync,
  zstd: zstdCompressSync,
};

for (const [encoding, encode] of Object.entries(encoders)) {
  test(`url= drops content-encoding and content-length from a ${encoding} response fetch() decoded`, async () => {
    const body = encode(text);
    await withBackend(
      (_req, res) => {
        res.writeHead(200, { "content-encoding": encoding, "content-length": String(body.length) });
        res.end(body);
      },
      async (baseUrl) => {
        const compiled = await compile(Gateway({ children: Upstream({ url: baseUrl }) }));
        const res = await compiled.fetch(new Request("http://x/"));
        assert.equal(res.headers.get("content-encoding"), null);
        assert.equal(res.headers.get("content-length"), null);
        assert.equal(await res.text(), text);
      },
    );
  });
}

test("url= keeps content-encoding for an encoding fetch() does not decode, and both headers on HEAD", async () => {
  await withBackend(
    (req, res) => {
      const encoding = req.url === "/unknown" ? "x-custom" : "gzip";
      res.writeHead(200, { "content-encoding": encoding, "content-length": "4" });
      res.end(req.method === "HEAD" ? undefined : "abcd");
    },
    async (baseUrl) => {
      const compiled = await compile(Gateway({ children: Upstream({ url: baseUrl }) }));
      const unknown = await compiled.fetch(new Request("http://x/unknown"));
      assert.equal(unknown.headers.get("content-encoding"), "x-custom");
      assert.equal(unknown.headers.get("content-length"), "4");
      assert.equal(await unknown.text(), "abcd");
      const head = await compiled.fetch(new Request("http://x/head", { method: "HEAD" }));
      assert.equal(head.headers.get("content-encoding"), "gzip");
      assert.equal(head.headers.get("content-length"), "4");
    },
  );
});

test("url= keeps its own query string and appends the request's", async () => {
  await withBackend(echoUrl, async (baseUrl) => {
    const compiled = await compile(Gateway({ children: Upstream({ url: `${baseUrl}/base?key=abc` }) }));
    assert.equal(await (await compiled.fetch(new Request("http://x/x?a=1&a=%202"))).text(), "/base/x?key=abc&a=1&a=%202");
    assert.equal(await (await compiled.fetch(new Request("http://x/x"))).text(), "/base/x?key=abc");
  });
});

test("url= does not forward headers nominated by Connection, in either direction", async () => {
  await withBackend(
    (req, res) => {
      res.writeHead(200, { connection: "keep-alive, x-backend-hop", "x-backend-hop": "1", "x-real": "1" });
      res.end(JSON.stringify(req.headers));
    },
    async (baseUrl) => {
      const compiled = await compile(Gateway({ children: Upstream({ url: baseUrl }) }));
      const res = await compiled.fetch(
        // The second token is not a valid header name and must be ignored, not thrown on.
        new Request("http://x/", { headers: { connection: "X-Client-Hop, not a name", "x-client-hop": "1", "x-kept": "1" } }),
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-backend-hop"), null);
      assert.equal(res.headers.get("x-real"), "1");
      const seen = (await res.json()) as Record<string, string>;
      assert.equal(seen["x-client-hop"], undefined);
      assert.equal(seen["x-kept"], "1");
    },
  );
});

test("a <Group> without a prefix does not change backend paths", async () => {
  await withBackend(echoUrl, async (baseUrl) => {
    const tree = Gateway({
      children: Group({
        children: [
          Upstream({ path: "/u", url: baseUrl }),
          Group({ prefix: "/api", children: Upstream({ url: baseUrl }) }),
        ],
      }),
    });
    assert.deepEqual((await describeRoutes(tree)).backends.map((b) => b.path), ["/u", "/api/*"]);
    const compiled = await compile(tree);
    assert.equal(await (await compiled.fetch(new Request("http://x/api/users"))).text(), "/users");
  });
});

test("a parameterised <Group> prefix is stripped for url= and app=", async () => {
  await withBackend(echoUrl, async (baseUrl) => {
    const app = { fetch: (req: Request) => new Response(new URL(req.url).pathname) };
    const compiled = await compile(
      Gateway({
        children: [
          Group({ prefix: "/t/:tenant", children: Upstream({ url: baseUrl }) }),
          Group({ prefix: "/a/:id/v1/", children: Upstream({ app }) }),
        ],
      }),
    );
    const body = async (path: string) => (await compiled.fetch(new Request(`http://x${path}`))).text();
    assert.equal(await body("/t/acme/users?q=1"), "/users?q=1");
    assert.equal(await body("/t/acme/"), "/");
    assert.equal(await body("/a/7/v1/things/2"), "/things/2");
  });
});

test("url= with forwardedHeaders sets X-Forwarded-Host and -Proto, replacing what the client sent", async () => {
  await withBackend(echoHeaders, async (baseUrl) => {
    const compiled = await compile(Gateway({ children: Upstream({ url: baseUrl, forwardedHeaders: true }) }));
    const spoofed = { "x-forwarded-for": "203.0.113.9", "x-forwarded-host": "evil.test", forwarded: "host=evil.test" };
    const res = await compiled.fetch(new Request("https://public.example.com:8443/", { headers: spoofed }));
    const seen = (await res.json()) as Record<string, string>;
    assert.equal(seen["x-forwarded-host"], "public.example.com:8443");
    assert.equal(seen["x-forwarded-proto"], "https");
    assert.equal(seen["x-forwarded-for"], undefined);
    assert.equal(seen["forwarded"], undefined);
  });
});

test("url= without forwardedHeaders passes the client's X-Forwarded-* through and adds none", async () => {
  await withBackend(echoHeaders, async (baseUrl) => {
    const compiled = await compile(Gateway({ children: Upstream({ url: baseUrl }) }));
    const res = await compiled.fetch(new Request("http://public.example.com/", { headers: { "x-forwarded-for": "203.0.113.9" } }));
    const seen = (await res.json()) as Record<string, string>;
    assert.equal(seen["x-forwarded-for"], "203.0.113.9");
    assert.equal(seen["x-forwarded-host"], undefined);
  });
});

async function listening(compiled: Parameters<typeof serve>[0], run: (base: string) => Promise<void>): Promise<void> {
  let port = 0;
  let ready!: () => void;
  const started = new Promise<void>((resolve) => (ready = resolve));
  const handle = serve(compiled, {
    port: 0,
    hostname: "127.0.0.1",
    onListen: (info) => {
      port = info.port;
      ready();
    },
  });
  await started;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    handle.server!.closeAllConnections!();
    await new Promise<void>((resolve) => handle.server!.close(() => resolve()));
  }
}

test("forwardedHeaders gets X-Forwarded-For from the Node adapter's socket", async () => {
  await withBackend(echoHeaders, async (baseUrl) => {
    const compiled = await compile(Gateway({ children: Upstream({ url: baseUrl, forwardedHeaders: true }) }));
    await listening(compiled, async (base) => {
      const seen = (await (await fetch(base, { headers: { "x-forwarded-for": "203.0.113.9" } })).json()) as Record<string, string>;
      assert.equal(seen["x-forwarded-for"], "127.0.0.1");
    });
  });
});

/** A port nothing is listening on. */
async function closedPort(): Promise<string> {
  let url = "";
  await withBackend(echoUrl, async (baseUrl) => void (url = baseUrl));
  return url;
}

test("adapters answer 502 for an unreachable url= backend and 504 for its timeout; fetch() still throws", async () => {
  const down = await closedPort();
  await withBackend(
    () => {},
    async (slow) => {
      const compiled = await compile(
        Gateway({
          children: [
            Upstream({ path: "/down", url: down }),
            Upstream({ path: "/slow", url: slow, timeout: 50 }),
            Upstream({ path: "/bug", handler: () => Promise.reject(new TypeError("fetch failed")) }),
          ],
        }),
      );
      await assert.rejects(async () => compiled.fetch(new Request("http://x/down")), TypeError);
      await listening(compiled, async (base) => {
        assert.equal((await fetch(`${base}/down`)).status, 502);
        assert.equal((await fetch(`${base}/slow`)).status, 504);
        assert.equal((await fetch(`${base}/bug`)).status, 500);
      });
      const worker = toWorker(compiled);
      const res = await (worker.fetch as (req: Request) => Promise<Response>)(new Request("http://x/down"));
      assert.equal(res.status, 502);
    },
  );
});

test("<ErrorBoundary> still sees a failed url= fetch", async () => {
  const down = await closedPort();
  const compiled = await compile(
    Gateway({ children: ErrorBoundary({ handler: () => new Response("caught", { status: 503 }), children: Upstream({ url: down }) }) }),
  );
  await listening(compiled, async (base) => {
    const res = await fetch(base);
    assert.equal(res.status, 503);
    assert.equal(await res.text(), "caught");
  });
});

test('a bare <Group> prefix is matched by a second <Upstream path="/">', async () => {
  const app = { fetch: (req: Request) => new Response(new URL(req.url).pathname) };
  const compiled = await compile(
    Gateway({ children: Group({ prefix: "/api", children: [Upstream({ path: "/", app }), Upstream({ app })] }) }),
  );
  for (const [path, seen] of [["/api", "/"], ["/api/", "/"], ["/api/x", "/x"]]) {
    assert.equal(await (await compiled.fetch(new Request(`http://x${path}`))).text(), seen);
  }
});

test("Bun's fetch() errors count as unreachable for a url= backend, by their code", async (t) => {
  // As Bun 1.2.17 (Error) and 1.5.0 (TypeError) throw them; scripts/check-upstream-status.mjs runs under Bun itself.
  const bunError = (code: string, Class: ErrorConstructor = TypeError) => Object.assign(new Class("Unable to connect."), { code });
  let error: Error = bunError("ECONNREFUSED");
  t.mock.method(globalThis, "fetch", () => Promise.reject(error));
  t.mock.method(console, "warn", () => {});
  const compiled = await compile(
    Gateway({
      children: [
        Upstream({ path: "/down", url: "http://127.0.0.1:1" }),
        Upstream({ path: "/own", handler: () => Promise.reject(bunError("ECONNREFUSED")) }),
      ],
    }),
  );
  const worker = toWorker(compiled) as { fetch(req: Request): Promise<Response> };
  for (const e of [
    bunError("ECONNREFUSED"),
    bunError("ConnectionRefused", Error),
    bunError("ECONNRESET", Error),
    bunError("ENOTFOUND"),
    bunError("DEPTH_ZERO_SELF_SIGNED_CERT"),
    bunError("ERR_TLS_CERT_ALTNAME_INVALID"),
  ]) {
    error = e;
    assert.equal((await worker.fetch(new Request("http://x/down"))).status, 502, (e as Error & { code: string }).code);
  }
  // A wrong call is not the backend's fault, and a handler's own error is not an upstream failure.
  for (const e of [bunError("ERR_INVALID_ARG_VALUE"), new TypeError("no code")]) {
    error = e;
    await assert.rejects(worker.fetch(new Request("http://x/down")), e);
  }
  await assert.rejects(worker.fetch(new Request("http://x/own")), { code: "ECONNREFUSED" });
});
