/**
 * The url=/app=/handler= dispatch logic behind <Upstream>. Each Upstream
 * compiles down to a servable <Route> whose handler is one of the three
 * functions this module builds -- see compile.ts.
 *
 * `url="ipfs://<cid>/<path>"` (EXAMPLE) is a real scheme `createUrlUpstream`
 * recognizes -- the same idea as `@johnhenry/fileable`'s `<File src=
 * "ipfs://...">` and `@johnhenry/servable`'s own `<Route src="ipfs://...">`,
 * one layer up: instead of resolving one file, an entire `<Upstream>`
 * forwards a whole domain/prefix straight at a gateway. `fetch()` itself
 * has no `ipfs:` protocol handler at all, so unlike the other two layers
 * this can't just be "one more branch in the same fetch call" -- the
 * eventual outgoing request has to be rewritten to a real `https://`
 * gateway URL before `fetch()` ever sees it, done once per request inside
 * the same forwarding handler this module already builds.
 */
import type { BackendEntry, RouteContext } from "@johnhenry/servable";
import { HostableError } from "./types.js";
import type { UpstreamHandler } from "./types.js";

const DEFAULT_IPFS_GATEWAY = "https://ipfs.io/ipfs/";

/**
 * Where a failed `<Upstream url=>` fetch records which backend and which
 * request it was for (#22): set on the error `fetch()` threw, which is then
 * rethrown unchanged. `hostable serve`'s `E_UPSTREAM` event reads it. It
 * travels with the error, so concurrent requests to different backends are
 * each attributed to their own. `Symbol.for`, so a CLI and a gateway module
 * that load separate copies of this package still agree on it.
 */
export const UPSTREAM_FAILURE: unique symbol = Symbol.for("@johnhenry/hostable.upstream-failure") as never;

export interface UpstreamFailure {
  /** The failed `<Upstream url=>`'s entry in the `routes` event's `backends`. */
  backend: BackendEntry;
  /** The gateway request's method. */
  method: string;
  /** The gateway request's path and query, as the `request` event reports it (before any Group prefix is stripped). */
  path: string;
}

/** What a failed upstream `fetch()` means to the client: 504 for `timeout=`, 502 for unreachable, else not an upstream failure. */
export function upstreamFailureStatus(error: unknown): 502 | 504 | undefined {
  const e = error as { name?: string; message?: string; code?: unknown; [UPSTREAM_FAILURE]?: UpstreamFailure } | null | undefined;
  if (e?.name === "AbortError" || e?.name === "TimeoutError") return 504;
  // Node and Deno. The reason is in `cause`; Deno gives it no code.
  if (e instanceof TypeError && e.message === "fetch failed") return 502;
  // Bun has other texts, and a code on the error itself. Many kinds of error have a code, so this counts only for a
  // `url=` fetch. An ERR_ code there means that the call was wrong (ERR_INVALID_ARG_VALUE), except for TLS.
  if (e?.[UPSTREAM_FAILURE] && typeof e.code === "string" && !/^ERR_(?!TLS|SSL)/.test(e.code)) return 502;
  return undefined;
}

/**
 * Used by the adapters: answers 502/504 when an `<Upstream url=>` fetch fails
 * and no `<ErrorBoundary>` caught it, as `hostable serve` does. Everything else
 * still throws, and `compiled.fetch()` itself is unchanged.
 */
export function withUpstreamStatus<T extends { fetch(req: Request): Response | Promise<Response> }>(compiled: T): T {
  return {
    ...compiled,
    fetch: async (req: Request): Promise<Response> => {
      try {
        return await compiled.fetch(req);
      } catch (error) {
        const status = upstreamFailureStatus(error);
        const failure = status && (error as { [UPSTREAM_FAILURE]?: UpstreamFailure })[UPSTREAM_FAILURE];
        if (!status || !failure) throw error;
        console.warn(`hostable: ${status === 504 ? "upstream timed out" : "upstream unreachable"}: ${failure.backend.url}`);
        return new globalThis.Response(status === 504 ? "Gateway Timeout" : "Bad Gateway", { status });
      }
    },
  };
}

/** `ipfs://<cid>/<path>` -> `${gateway}<cid>/<path>` -- same translation fileable/servable's own `ipfs://` support uses. */
function rewriteIpfsUrl(target: URL, gateway: string): URL {
  const rest = `${target.hostname}${target.pathname}`;
  return new URL(gateway.endsWith("/") ? `${gateway}${rest}` : `${gateway}/${rest}`);
}

/** Anything shaped like `{fetch(request): Promise<Response>}` -- a compiled servable app, a dialback Server, or a caller's own adaptor. */
export interface FetchLike {
  fetch(request: Request): Response | Promise<Response>;
}

/**
 * Hop-by-hop headers per RFC 9110 SS7.6.1 -- meaningful only for a single
 * transport hop, never meant to be forwarded by a proxy. Stripped from both
 * the outgoing (proxied) request and the returned response.
 */
const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** An HTTP field name (RFC 9110 SS5.1). `Headers.delete()` throws on anything else. */
const FIELD_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Removes the hop-by-hop headers above, plus any the message's own `Connection` header names. */
function stripHopByHop(headers: Headers): Headers {
  const cleaned = new Headers(headers);
  for (const option of (headers.get("connection") ?? "").split(",")) {
    const name = option.trim();
    if (FIELD_NAME.test(name)) cleaned.delete(name);
  }
  for (const name of HOP_BY_HOP_HEADERS) cleaned.delete(name);
  return cleaned;
}

/** The content codings Node's `fetch()` undoes itself. */
const DECODED_BY_FETCH = new Set(["gzip", "x-gzip", "deflate", "br", "zstd"]);

/**
 * `fetch()` hands back a decoded body under the backend's original
 * `content-encoding` and `content-length`, which then describe bytes nobody
 * will see. Drops both when that happened: there is a body (not HEAD, 204,
 * 304) and `fetch()` knows every coding listed.
 */
function stripDecodedEncoding(headers: Headers, body: unknown): Headers {
  const encoding = headers.get("content-encoding");
  if (body && encoding && encoding.split(",").every((c) => DECODED_BY_FETCH.has(c.trim().toLowerCase()))) {
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  return headers;
}

/**
 * Sets `X-Forwarded-Host`/`-Proto`/`-For` from the gateway's own view of the
 * request, discarding whatever the client sent. `-For` needs the client's
 * socket, which only leserve (the Node adapter) attaches, as `req.raw`.
 */
function setForwardedHeaders(headers: Headers, req: Request, incoming: URL): void {
  for (const name of ["forwarded", "x-forwarded-for", "x-forwarded-port"]) headers.delete(name);
  headers.set("x-forwarded-host", incoming.host);
  headers.set("x-forwarded-proto", incoming.protocol.slice(0, -1));
  const address = (req as { raw?: { socket?: { remoteAddress?: string } } }).raw?.socket?.remoteAddress;
  if (address) headers.set("x-forwarded-for", address);
}

/** A whole-segment URLPattern parameter, e.g. `:tenant`. */
const PARAM_SEGMENT = /^:[A-Za-z_$][\w$]*$/;

/**
 * Strips `prefix` from `pathname` -- the same "serve what's *inside* this
 * scope" rule fileable-mount already uses. `prefix` is the Host/Group
 * scope's own accumulated basePath; an empty prefix (root-mounted Upstream)
 * leaves the path untouched. A `:name` segment in the prefix matches any one
 * non-empty segment; other URLPattern syntax is compared literally.
 */
function stripPrefix(pathname: string, prefix: string): string {
  if (!prefix || prefix === "/") return pathname;
  const wanted = prefix.replace(/\/$/, "").split("/");
  const got = pathname.split("/");
  const matches =
    got.length >= wanted.length && wanted.every((segment, i) => (PARAM_SEGMENT.test(segment) ? got[i] !== "" : got[i] === segment));
  return matches ? "/" + got.slice(wanted.length).join("/") : pathname;
}

/** Builds the forwarding handler for `url=` -- a real reverse proxy via fetch(). */
export function createUrlUpstream(
  target: string,
  prefix: string,
  timeout?: number,
  ipfsGateway: string = DEFAULT_IPFS_GATEWAY,
  backend?: BackendEntry,
  forwardedHeaders?: boolean,
): UpstreamHandler {
  return async (req: Request): Promise<Response> => {
    const incoming = new URL(req.url);
    let targetUrl = new URL(target);
    const strippedPath = stripPrefix(incoming.pathname, prefix); // always starts with "/"
    const targetBasePath = targetUrl.pathname === "/" ? "" : targetUrl.pathname.replace(/\/$/, "");
    targetUrl.pathname = targetBasePath + strippedPath;
    // The target's own query comes first, then the request's.
    targetUrl.search = [targetUrl.search.slice(1), incoming.search.slice(1)].filter(Boolean).join("&");
    if (targetUrl.protocol === "ipfs:") {
      targetUrl = rewriteIpfsUrl(targetUrl, ipfsGateway);
    }

    const headers = stripHopByHop(req.headers);
    if (forwardedHeaders) setForwardedHeaders(headers, req, incoming);
    const controller = timeout !== undefined ? new AbortController() : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), timeout) : undefined;
    try {
      const upstreamRes = await fetch(targetUrl, {
        method: req.method,
        headers,
        body: req.body,
        redirect: "manual",
        signal: controller?.signal,
        // @ts-expect-error -- duplex is required by Node's fetch when a body is a stream, not yet in lib.dom.d.ts.
        duplex: req.body ? "half" : undefined,
      }).catch((error: unknown) => {
        if (backend && error !== null && typeof error === "object") {
          const failure: UpstreamFailure = { backend, method: req.method, path: incoming.pathname + incoming.search };
          Object.defineProperty(error, UPSTREAM_FAILURE, { value: failure, configurable: true });
        }
        throw error;
      });
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: stripDecodedEncoding(stripHopByHop(upstreamRes.headers), upstreamRes.body),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

/** Builds the forwarding handler for `app=` -- an in-process Fetch-shaped backend, zero network hop. */
export function createAppUpstream(app: FetchLike, prefix: string): UpstreamHandler {
  return async (req: Request): Promise<Response> => {
    const incoming = new URL(req.url);
    const rewritten = new URL(incoming);
    rewritten.pathname = stripPrefix(incoming.pathname, prefix);
    const forwarded = new Request(rewritten, req);
    return app.fetch(forwarded);
  };
}

/** `handler=` needs no wrapping -- it's already the exact shape compile.ts feeds to servable's Route. */
export function createHandlerUpstream(handler: UpstreamHandler): UpstreamHandler {
  return handler;
}

export function resolveUpstreamHandler(
  props: { url?: unknown; app?: unknown; handler?: unknown; timeout?: unknown; forwardedHeaders?: unknown },
  prefix: string,
  path: string,
  ipfsGateway?: string,
  backend?: BackendEntry,
): UpstreamHandler {
  const hasUrl = props.url !== undefined;
  const hasApp = props.app !== undefined;
  const hasHandler = props.handler !== undefined;
  if ([hasUrl, hasApp, hasHandler].filter(Boolean).length !== 1) {
    throw new HostableError("<Upstream> requires exactly one of `url`, `app`, or `handler`", path);
  }
  if (hasUrl) {
    const timeout = props.timeout as number | undefined;
    return createUrlUpstream(props.url as string, prefix, timeout, ipfsGateway, backend, Boolean(props.forwardedHeaders));
  }
  if (hasApp) return createAppUpstream(props.app as FetchLike, prefix);
  return createHandlerUpstream(props.handler as UpstreamHandler);
}
