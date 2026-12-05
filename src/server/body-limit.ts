/**
 * Request-body bound helpers (issue #34; TR-12 "Request bodies MUST be
 * bounded (JSON ≤ 64 KB except export)").
 *
 * The bound must count bytes ACTUALLY RECEIVED, never the client's
 * `Content-Length` (which is advisory: it may be absent with chunked
 * transfer encoding, or under-declared). `readBodyWithLimit` reads the raw
 * stream under a hard cumulative cap and stops — without buffering a byte
 * past the cap — the moment the cap is exceeded.
 *
 * On overflow the reader is released but NOT cancelled: cancelling a Node
 * request stream destroys the socket before the rejection response can be
 * written, and the client would see a reset instead of the typed status.
 * The abandoned remainder is left to the server's own post-response
 * handling (Node discards an unread request body once the response ends).
 *
 * Pure helpers — no framework import — so the nitro middleware, the Stripe
 * webhook handler and the unit tests share one implementation.
 */

export type BoundedBody =
  | { ok: true; bytes: Uint8Array<ArrayBuffer> }
  | { ok: false };

/** TR-12: request bodies are bounded (JSON ≤ 64 KB). */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * Reads `body` to a byte buffer under a hard cumulative cap of `limit`
 * bytes. The accumulating buffer never exceeds `limit` bytes.
 */
export async function readBodyWithLimit(
  body: ReadableStream<Uint8Array> | null | undefined,
  limit: number,
): Promise<BoundedBody> {
  if (!body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    received += value.byteLength;
    if (received > limit) {
      reader.releaseLock();
      return { ok: false };
    }
    chunks.push(value);
  }
  reader.releaseLock();
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

const BODY_READ_METHODS = new Set([
  "arrayBuffer",
  "blob",
  "bytes",
  "formData",
  "json",
  "text",
]);

/**
 * Wraps `request` so every body read (`body`, `json`, `text`, `formData`,
 * `arrayBuffer`, `blob`, `bytes`) is served from `bytes` — the already
 * bounded buffer — instead of the network stream. Everything else (method,
 * url, headers, signal, the server runtime's own `ip`/`context`
 * augmentations) passes through to the ORIGINAL object: proxying rather
 * than rebuilding a `Request` keeps those augmentations intact. Each read
 * gets a fresh view, so the body can be read more than once.
 */
export function requestWithBufferedBody<T extends object>(
  request: T,
  bytes: Uint8Array<ArrayBuffer>,
): T {
  const contentType =
    (request as { headers?: Headers }).headers?.get("content-type") ??
    "application/json";
  /** A fresh readable view of the bounded buffer (re-readable). */
  const buffered = () =>
    new Response(bytes, { headers: { "content-type": contentType } });
  /** Serves one body-read method from the bounded buffer. */
  const read = (method: string): Promise<unknown> => {
    const response = buffered();
    switch (method) {
      case "arrayBuffer":
        return response.arrayBuffer();
      case "blob":
        return response.blob();
      case "bytes":
        return typeof response.bytes === "function"
          ? response.bytes()
          : response.arrayBuffer().then((buffer) => new Uint8Array(buffer));
      case "formData":
        return response.formData();
      case "json":
        return response.json();
      default:
        return response.text();
    }
  };
  return new Proxy(request, {
    get(target, prop) {
      if (prop === "body") {
        return buffered().body;
      }
      if (prop === "bodyUsed") {
        return true;
      }
      if (typeof prop === "string" && BODY_READ_METHODS.has(prop)) {
        return () => read(prop);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The declared `Content-Length`, or NaN when absent or not a digit string. */
export function declaredContentLength(headers: Headers): number {
  const raw = headers.get("content-length");
  return raw !== null && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
}
