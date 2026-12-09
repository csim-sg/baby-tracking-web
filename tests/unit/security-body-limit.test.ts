// Security regression tests for the request-body bound helpers (issue #34;
// TR-12 "Request bodies MUST be bounded (JSON ≤ 64 KB except export)").
//
// The bound counts bytes ACTUALLY RECEIVED, never a declared Content-Length,
// so chunked, absent or under-declared lengths cannot bypass it. On overflow
// the reader is released but not cancelled (cancelling a Node request stream
// destroys the socket before the rejection can be written).
import { describe, expect, it } from "vitest";

import {
  declaredContentLength,
  MAX_BODY_BYTES,
  readBodyWithLimit,
  requestWithBufferedBody,
} from "../../src/server/body-limit";

const encoder = new TextEncoder();

// highWaterMark 0: the source is pulled ONLY when a read asks for a chunk,
// so "pulled" counts what the consumer actually read (a default stream
// pre-pulls one chunk at construction).
function streamOf(chunks: Uint8Array[], onPull?: (index: number) => void) {
  let index = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        onPull?.(index);
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(chunks[index]!);
        index += 1;
      },
    },
    { highWaterMark: 0 },
  );
}

describe("MAX_BODY_BYTES (TR-12)", () => {
  it("is 64 KB", () => {
    expect(MAX_BODY_BYTES).toBe(64 * 1024);
  });
});

describe("readBodyWithLimit", () => {
  it("returns an empty buffer for an absent body", async () => {
    for (const body of [null, undefined]) {
      const result = await readBodyWithLimit(body, 10);
      expect(result).toEqual({ ok: true, bytes: new Uint8Array(0) });
    }
  });

  it("concatenates multi-chunk bodies under the cap", async () => {
    const text = "hello bounded world";
    const bytes = encoder.encode(text);
    const result = await readBodyWithLimit(
      streamOf([bytes.slice(0, 5), bytes.slice(5, 9), bytes.slice(9)]),
      1024,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(new TextDecoder().decode(result.bytes)).toBe(text);
    }
  });

  it("accepts a body of exactly the cap", async () => {
    const bytes = new Uint8Array(16).fill(7);
    const result = await readBodyWithLimit(streamOf([bytes]), 16);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bytes.byteLength).toBe(16);
    }
  });

  it("rejects one byte over the cap and reads no chunk past the overflow", async () => {
    const pulls: number[] = [];
    const chunk = new Uint8Array(8).fill(1);
    // 3 chunks of 8 bytes against a cap of 20: the third overflows.
    const stream = streamOf([chunk, chunk, chunk, chunk], (index) =>
      pulls.push(index),
    );
    const result = await readBodyWithLimit(stream, 20);
    expect(result).toEqual({ ok: false });
    // Pulled chunks 0, 1, 2 — never the fourth.
    expect(pulls).toEqual([0, 1, 2]);
  });

  it("releases — and does not cancel — the reader on overflow", async () => {
    let cancelled = 0;
    let released = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelled += 1;
      },
    });
    const result = await readBodyWithLimit(stream, 16);
    expect(result.ok).toBe(false);
    released = !stream.locked;
    expect(released).toBe(true);
    expect(cancelled).toBe(0);
  });

  it("counts BYTES, not characters (a multi-byte character is 3 bytes)", async () => {
    // "中" is U+4E2D — three UTF-8 bytes.
    const bytes = encoder.encode("中中"); // 6 bytes
    expect(bytes.byteLength).toBe(6);
    expect((await readBodyWithLimit(streamOf([bytes]), 6)).ok).toBe(true);
    expect((await readBodyWithLimit(streamOf([bytes]), 5)).ok).toBe(false);
  });

  it("propagates a transport failure (a truncated body is never valid)", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("aborted"));
      },
    });
    await expect(readBodyWithLimit(stream, 16)).rejects.toThrow("aborted");
  });
});

describe("declaredContentLength", () => {
  it("parses a digit string and reports NaN otherwise", () => {
    const headers = (value?: string) =>
      value === undefined ? new Headers() : new Headers({ "content-length": value });
    expect(declaredContentLength(headers("0"))).toBe(0);
    expect(declaredContentLength(headers("65536"))).toBe(65536);
    expect(declaredContentLength(headers(" 65536 "))).toBe(65536);
    expect(declaredContentLength(headers())).toBeNaN();
    expect(declaredContentLength(headers(""))).toBeNaN();
    expect(declaredContentLength(headers("12a"))).toBeNaN();
    expect(declaredContentLength(headers("-5"))).toBeNaN();
    expect(declaredContentLength(headers("1e3"))).toBeNaN();
    expect(declaredContentLength(headers("+7"))).toBeNaN();
  });
});

describe("requestWithBufferedBody", () => {
  /** A request-like object with a private field, like the server runtime's. */
  class FakeRequest {
    #peer = "10.0.0.9";
    method = "POST";
    url = "http://127.0.0.1:3000/_serverFn/abc";
    headers: Headers;
    context = { clientAddress: "10.0.0.9" };
    constructor(contentType: string) {
      this.headers = new Headers({ "content-type": contentType });
    }
    get ip() {
      return this.#peer;
    }
    get body() {
      throw new Error("the network stream must not be read");
    }
    async json() {
      throw new Error("the network stream must not be read");
    }
  }

  /** The proxied request: the original object plus the body-read methods. */
  type Buffered<T extends object> = T &
    Pick<Request, "json" | "text" | "formData" | "arrayBuffer" | "body" | "bodyUsed"> & {
      bytes?: () => Promise<Uint8Array>;
    };

  const buffered = <T extends object>(
    request: T,
    bytes: Uint8Array<ArrayBuffer>,
  ): Buffered<T> =>
    requestWithBufferedBody(request, bytes) as unknown as Buffered<T>;

  it("serves json() from the bounded buffer", async () => {
    const payload = { data: { nickname: "Mia", note: "中" } };
    const request = buffered(
      new FakeRequest("application/json"),
      encoder.encode(JSON.stringify(payload)),
    );
    expect(await request.json()).toEqual(payload);
  });

  it("serves text(), arrayBuffer(), bytes() and body from the buffer", async () => {
    const text = "token=abc&x=1";
    const bytes = encoder.encode(text);
    const request = buffered(
      new FakeRequest("text/plain"),
      bytes,
    );
    expect(await request.text()).toBe(text);
    expect(new Uint8Array(await request.arrayBuffer())).toEqual(bytes);
    expect(await (request as { bytes?: () => Promise<Uint8Array> }).bytes?.()).toEqual(bytes);
    const streamed = await new Response(request.body).arrayBuffer();
    expect(new Uint8Array(streamed)).toEqual(bytes);
    expect(request.bodyUsed).toBe(true);
  });

  it("serves formData() with the original multipart content type", async () => {
    const boundary = "----bound";
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="token"',
      "",
      "abc",
      `--${boundary}--`,
      "",
    ].join("\r\n");
    const request = buffered(
      new FakeRequest(`multipart/form-data; boundary=${boundary}`),
      encoder.encode(body),
    );
    const form = await request.formData();
    expect(form.get("token")).toBe("abc");
  });

  it("is re-readable (each read gets a fresh view)", async () => {
    const request = buffered(
      new FakeRequest("application/json"),
      encoder.encode('{"a":1}'),
    );
    expect(await request.json()).toEqual({ a: 1 });
    expect(await request.json()).toEqual({ a: 1 });
  });

  it("passes everything else through to the ORIGINAL object", async () => {
    const original = new FakeRequest("application/json");
    const request = buffered(original, new Uint8Array(0));
    expect(request).toBeInstanceOf(FakeRequest);
    expect(request.method).toBe("POST");
    expect(request.url).toBe(original.url);
    expect(request.headers.get("content-type")).toBe("application/json");
    expect(request.context.clientAddress).toBe("10.0.0.9");
    // A prototype getter reading a PRIVATE field still sees the original.
    expect(request.ip).toBe("10.0.0.9");
  });

  it("an empty buffer behaves like an empty body", async () => {
    const request = buffered(
      new FakeRequest("application/json"),
      new Uint8Array(0),
    );
    expect(await request.text()).toBe("");
    await expect(request.json()).rejects.toThrow();
  });

  it("serves blob() and defaults the content type to JSON when none is declared", async () => {
    const request = requestWithBufferedBody(
      { method: "POST" },
      encoder.encode('{"a":1}'),
    ) as unknown as Pick<Request, "blob" | "json">;
    const blob = await request.blob();
    expect(blob.type).toBe("application/json");
    expect(await blob.text()).toBe('{"a":1}');
    expect(await request.json()).toEqual({ a: 1 });
  });

  it("serves bytes() through arrayBuffer() on runtimes without Response#bytes", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(Response.prototype, "bytes");
    Object.defineProperty(Response.prototype, "bytes", {
      configurable: true,
      value: undefined,
    });
    try {
      const bytes = encoder.encode("abc");
      const request = buffered(new FakeRequest("text/plain"), bytes);
      expect(await request.bytes?.()).toEqual(bytes);
    } finally {
      if (descriptor) {
        Object.defineProperty(Response.prototype, "bytes", descriptor);
      } else {
        delete (Response.prototype as { bytes?: unknown }).bytes;
      }
    }
  });

  it("binds pass-through methods to the ORIGINAL object", () => {
    class WithMethod extends FakeRequest {
      #secret = "peer-only";
      reveal() {
        return this.#secret;
      }
    }
    const request = buffered(new WithMethod("application/json"), new Uint8Array(0));
    expect(request.reveal()).toBe("peer-only");
  });
});
