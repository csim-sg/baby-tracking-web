// Security regression tests for the RPC-boundary decision (issue #34;
// TR-12 request-body bound; SPEC §Security "Non-GET server functions
// require a same-origin request"; ADR-002 §1 control 1).
//
// `secureRpcRequest` is the pure decision the Nitro middleware
// (src/server/handlers/security-middleware.ts) applies to every
// `/_serverFn/**` request BEFORE the framework parses the body. The
// framework reads the body before any validator or handler runs, so the
// handler-level checks alone were never a boundary: measured on the #24–#29
// build, a 70 KB declared body and an unbounded chunked body were both
// parsed in full before the handler's 422. The same position lets the
// boundary require that a request document BE JSON before the framework's
// parser sees it (that parser does not catch its own failures). The wiring
// itself (statuses and headers on the wire) is proven on the production
// build by scripts/e2e/security.mjs.
import { describe, expect, it } from "vitest";

import {
  isJsonObjectDocument,
  isRpcPath,
  RPC_PREFIX,
  secureRpcRequest,
} from "../../src/server/handlers/security-middleware";
import { MAX_BODY_BYTES } from "../../src/server/body-limit";

const APP = "https://toddlebook.example";

const encoder = new TextEncoder();

function headersOf(entries: Record<string, string>): Headers {
  return new Headers(entries);
}

const SAME_ORIGIN = { origin: APP, "content-type": "application/json" };

/** A body stream recording the chunks a consumer actually read (HWM 0: no
 * pre-pull at construction, so an untouched body shows no pulls). */
function bodyOf(chunks: number, chunkBytes = 8) {
  const pulled: number[] = [];
  const chunk = new Uint8Array(chunkBytes).fill(65);
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled.length >= chunks) {
          controller.close();
          return;
        }
        pulled.push(pulled.length);
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, pulled };
}

const post = (entries: Record<string, string>) => ({
  method: "POST",
  headers: headersOf(entries),
  allowedOrigins: [APP],
});

describe("isRpcPath", () => {
  it("matches the server-function mount only", () => {
    expect(RPC_PREFIX).toBe("/_serverFn/");
    expect(isRpcPath("/_serverFn/abc")).toBe(true);
    expect(isRpcPath("/_serverFn/")).toBe(true);
    expect(isRpcPath("/")).toBe(false);
    expect(isRpcPath("/app")).toBe(false);
    expect(isRpcPath("/app/_serverFn/abc")).toBe(false);
    expect(isRpcPath("/_serverFnX/abc")).toBe(false);
    expect(isRpcPath("/api/_serverFn/abc")).toBe(false);
    expect(isRpcPath("/_serverfn/abc")).toBe(false);
  });
});

describe("secureRpcRequest — same-origin at the RPC boundary", () => {
  it("passes the APP_URL origin", async () => {
    const decision = await secureRpcRequest({
      ...post({ origin: APP }),
      body: null,
    });
    // A POST without a body passes with an empty bounded buffer.
    expect(decision).toEqual({ kind: "pass", bytes: new Uint8Array(0) });
  });

  it("passes the Referer origin when Origin is absent", async () => {
    const decision = await secureRpcRequest({
      ...post({ referer: `${APP}/sign-in?return=%2Fapp` }),
      body: null,
    });
    expect(decision.kind).toBe("pass");
  });

  it("rejects a foreign Origin with the typed 403 envelope", async () => {
    for (const origin of [
      "https://evil.example",
      "https://toddlebook.example.evil.example",
      "http://toddlebook.example",
      "https://toddlebook.example:8443",
      "null",
    ]) {
      const decision = await secureRpcRequest({
        ...post({ origin }),
        body: null,
      });
      expect(decision.kind, origin).toBe("reject");
      if (decision.kind === "reject") {
        expect(decision.response.status, origin).toBe(403);
        const body = (await decision.response.json()) as {
          ok: boolean;
          error: { code: string; message: string };
        };
        expect(body.ok).toBe(false);
        expect(body.error.code).toBe("FORBIDDEN");
        // The rejection never echoes the rejected origin.
        expect(JSON.stringify(body)).not.toContain(origin);
      }
    }
  });

  it("rejects a missing origin (never trusted)", async () => {
    const decision = await secureRpcRequest({
      ...post({}),
      body: null,
    });
    expect(decision.kind).toBe("reject");
  });

  it("rejects a foreign Referer", async () => {
    const decision = await secureRpcRequest({
      ...post({ referer: "https://evil.example/app" }),
      body: null,
    });
    expect(decision.kind).toBe("reject");
  });

  it("requires BOTH a same-origin `Sec-Fetch-Site` and an allowlisted origin", async () => {
    // The browser's header cannot be set from a page, so when present it
    // must say `same-origin` — compared exactly, as the framework does.
    for (const value of ["SAME-ORIGIN", "Same-Origin", "cross-site", "same-site", "none", "x", ""]) {
      expect(
        (
          await secureRpcRequest({
            ...post({ "sec-fetch-site": value, origin: APP }),
            body: null,
          })
        ).kind,
        JSON.stringify(value),
      ).toBe("reject");
    }
    // …and it is not enough on its own. The handler guard behind this
    // boundary (`originIsAllowed`) always requires the allowlisted
    // Origin/Referer; a request admitted here on the header alone was
    // refused there, after its body had been read. The two layers agree.
    const disagreements: Record<string, string>[] = [
      { "sec-fetch-site": "same-origin" },
      { "sec-fetch-site": "same-origin", origin: "https://evil.example" },
      { "sec-fetch-site": "same-origin", referer: "https://evil.example/app" },
    ];
    for (const entries of disagreements) {
      const decision = await secureRpcRequest({
        ...post(entries),
        body: null,
      });
      expect(decision.kind, JSON.stringify(entries)).toBe("reject");
      if (decision.kind === "reject") {
        expect(decision.response.status, JSON.stringify(entries)).toBe(403);
      }
    }
    expect(
      (
        await secureRpcRequest({
          ...post({ "sec-fetch-site": "same-origin", origin: APP }),
          body: null,
        })
      ).kind,
    ).toBe("pass");
    expect(
      (
        await secureRpcRequest({
          ...post({ "sec-fetch-site": "same-origin", referer: `${APP}/sign-in` }),
          body: null,
        })
      ).kind,
    ).toBe("pass");
  });

  it("applies to READS too (a cross-site GET cannot ride the session)", async () => {
    const decision = await secureRpcRequest({
      method: "GET",
      headers: headersOf({ origin: "https://evil.example" }),
      body: null,
      allowedOrigins: [APP],
    });
    expect(decision.kind).toBe("reject");
  });

  it("leaves the origin decision to the framework when no APP_URL allowlist exists", async () => {
    // A digital-disabled deployment must keep serving `/` and its
    // render-flag server function (FR-01/FR-02).
    const decision = await secureRpcRequest({
      method: "GET",
      headers: headersOf({ origin: "https://evil.example" }),
      body: null,
      allowedOrigins: [],
    });
    expect(decision).toEqual({ kind: "pass", bytes: null });
  });
});

describe("secureRpcRequest — the body bound at read time", () => {
  it("does not touch the body of GET/HEAD requests", async () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const { stream, pulled } = bodyOf(3);
      const decision = await secureRpcRequest({
        method,
        headers: headersOf({ origin: APP }),
        body: stream,
        allowedOrigins: [APP],
      });
      expect(decision, method).toEqual({ kind: "pass", bytes: null });
      expect(pulled, method).toEqual([]);
    }
  });

  it("rejects a declared over-cap length with 422 WITHOUT reading a byte", async () => {
    const { stream, pulled } = bodyOf(1);
    const decision = await secureRpcRequest({
      ...post({ ...SAME_ORIGIN, "content-length": String(MAX_BODY_BYTES + 1) }),
      body: stream,
    });
    expect(decision.kind).toBe("reject");
    expect(pulled).toEqual([]);
    if (decision.kind === "reject") {
      expect(decision.response.status).toBe(422);
      const body = await decision.response.json();
      expect(body).toEqual({
        ok: false,
        error: { code: "VALIDATION", message: "Request body too large." },
      });
    }
  });

  it("rejects a chunked body that crosses the cap (no Content-Length at all)", async () => {
    const { stream } = bodyOf(9, 8 * 1024); // 72 KB in 8 KB chunks
    const decision = await secureRpcRequest({
      ...post(SAME_ORIGIN),
      body: stream,
    });
    expect(decision.kind).toBe("reject");
  });

  it("rejects an UNDER-declared body by the bytes actually received", async () => {
    const { stream } = bodyOf(9, 8 * 1024);
    const decision = await secureRpcRequest({
      ...post({ ...SAME_ORIGIN, "content-length": "10" }),
      body: stream,
    });
    expect(decision.kind).toBe("reject");
  });

  it("hands a JSON body at the cap to the framework from the bounded buffer", async () => {
    const wrapper = '{"pad":""}';
    const document = `{"pad":"${"a".repeat(MAX_BODY_BYTES - wrapper.length)}"}`;
    const bytes = encoder.encode(document);
    expect(bytes.byteLength).toBe(MAX_BODY_BYTES);
    const decision = await secureRpcRequest({
      ...post({ ...SAME_ORIGIN, "content-length": String(MAX_BODY_BYTES) }),
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < bytes.length; offset += 4096) {
            controller.enqueue(bytes.slice(offset, offset + 4096));
          }
          controller.close();
        },
      }),
    });
    expect(decision.kind).toBe("pass");
    if (decision.kind === "pass") {
      expect(decision.bytes?.byteLength).toBe(MAX_BODY_BYTES);
    }
  });

  it("returns an empty buffer for a POST without a body or content type", async () => {
    const decision = await secureRpcRequest({
      ...post({ origin: APP }),
      body: null,
    });
    expect(decision).toEqual({ kind: "pass", bytes: new Uint8Array(0) });
  });

  it("honours an injected cap", async () => {
    const { stream } = bodyOf(3, 10);
    const decision = await secureRpcRequest({
      ...post(SAME_ORIGIN),
      body: stream,
      maxBodyBytes: 25,
    });
    expect(decision.kind).toBe("reject");
  });

  it("answers a body stream that fails mid-read, instead of throwing", async () => {
    // A client that goes away mid-request errors the stream. Left to escape,
    // the rejection reaches the framework, which reports it raw on stderr
    // and records a 500 for a request nobody can answer.
    for (const chunksBeforeFailure of [0, 1, 3]) {
      let pulled = 0;
      const decision = await secureRpcRequest({
        ...post(SAME_ORIGIN),
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            if (pulled > chunksBeforeFailure) {
              controller.error(new Error("aborted"));
              return;
            }
            controller.enqueue(new Uint8Array(8).fill(97));
          },
        }),
      });
      expect(decision.kind, `after ${chunksBeforeFailure} chunk(s)`).toBe("reject");
      if (decision.kind === "reject") {
        expect(decision.response.status).toBe(422);
        expect(await decision.response.json()).toEqual({
          ok: false,
          error: {
            code: "VALIDATION",
            message: "Request body could not be read.",
          },
        });
      }
    }
  });

  it("bounds PUT/PATCH as well as POST", async () => {
    for (const method of ["PUT", "PATCH"]) {
      const { stream } = bodyOf(9, 8 * 1024);
      const decision = await secureRpcRequest({
        ...post(SAME_ORIGIN),
        method,
        body: stream,
      });
      expect(decision.kind, method).toBe("reject");
    }
  });
});

describe("secureRpcRequest — the RPC document is JSON before the framework parses it", () => {
  const INVALID_PAYLOAD = {
    ok: false,
    error: {
      code: "VALIDATION",
      message: "Request payload must be a JSON object.",
    },
  };

  const streamOf = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(text));
        controller.close();
      },
    });

  const postBody = (entries: Record<string, string>, body: string | null) => ({
    ...post(entries),
    ...(body === null ? { body: null } : { body: streamOf(body) }),
  });

  /** The rejection for `input`, asserting it is one and carrying `INVALID_PAYLOAD`. */
  async function rejected(input: Parameters<typeof secureRpcRequest>[0]) {
    const decision = await secureRpcRequest(input);
    expect(decision.kind).toBe("reject");
    if (decision.kind !== "reject") {
      throw new Error("unreachable");
    }
    expect(decision.response.status).toBe(422);
    expect(await decision.response.json()).toEqual(INVALID_PAYLOAD);
    return decision.response;
  }

  it("rejects a body that is not JSON, without echoing it", async () => {
    const decision = await secureRpcRequest(
      postBody(SAME_ORIGIN, "LOG-INJECT-PROBE 0123456789 zzzzzzzzzzzz"),
    );
    expect(decision.kind).toBe("reject");
    if (decision.kind === "reject") {
      const text = await decision.response.text();
      expect(text).not.toContain("LOG-INJECT");
      expect(JSON.parse(text)).toEqual(INVALID_PAYLOAD);
    }
  });

  it("rejects a truncated JSON body", async () => {
    await rejected(
      postBody(SAME_ORIGIN, '{"data":{"nickname":"LOG-INJECT-PROBE"'),
    );
  });

  it("rejects an EMPTY body declared as application/json", async () => {
    await rejected({
      ...post({ ...SAME_ORIGIN, "content-length": "0" }),
      body: null,
    });
  });

  it("rejects a JSON document whose top level is not an object", async () => {
    // Each one throws inside the framework's deserializer, which reads the
    // document's members first.
    for (const document of ["null", "5", '"text"', "[]", "true"]) {
      const response = await rejected(postBody(SAME_ORIGIN, document));
      expect(response.status, document).toBe(422);
    }
  });

  it("rejects bytes that are not UTF-8", async () => {
    const decision = await secureRpcRequest({
      ...post(SAME_ORIGIN),
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0x7b, 0xc3, 0x28, 0x7d])); // "{" <invalid> "}"
          controller.close();
        },
      }),
    });
    expect(decision.kind).toBe("reject");
  });

  it("rejects a body under a form content type, even a well-formed one", async () => {
    // The framework would hand the body to its FormData parser instead.
    for (const contentType of [
      "multipart/form-data; boundary=x",
      "application/x-www-form-urlencoded",
    ]) {
      const decision = await secureRpcRequest(
        postBody({ ...SAME_ORIGIN, "content-type": contentType }, '{"data":{}}'),
      );
      expect(decision.kind, contentType).toBe("reject");
    }
  });

  it("rejects a body with no content type, or a non-JSON one", async () => {
    await rejected(postBody({ origin: APP }, '{"data":{}}'));
    await rejected(
      postBody({ ...SAME_ORIGIN, "content-type": "text/plain" }, '{"data":{}}'),
    );
  });

  it("still bounds first: an over-cap JSON body is 'too large', not 'invalid'", async () => {
    const decision = await secureRpcRequest({
      ...post(SAME_ORIGIN),
      body: streamOf(`["${"a".repeat(MAX_BODY_BYTES)}"]`),
    });
    expect(decision.kind).toBe("reject");
    if (decision.kind === "reject") {
      const body = await decision.response.json();
      expect(body.error.message).toBe("Request body too large.");
    }
  });

  it("passes a well-formed JSON object from the bounded buffer, byte for byte", async () => {
    for (const contentType of [
      "application/json",
      "application/json; charset=utf-8",
      "Application/JSON",
    ]) {
      const document = '{"data":{"nickname":"Ada"},"context":null}';
      const decision = await secureRpcRequest(
        postBody({ ...SAME_ORIGIN, "content-type": contentType }, document),
      );
      expect(decision.kind, contentType).toBe("pass");
      if (decision.kind === "pass") {
        // The framework re-reads the document itself from these bytes.
        expect(decision.bytes).toEqual(encoder.encode(document));
      }
    }
  });

  it("isJsonObjectDocument decides on the decoded document only", () => {
    expect(isJsonObjectDocument(encoder.encode("{}"))).toBe(true);
    expect(isJsonObjectDocument(encoder.encode('{"t":{"t":10},"f":127,"m":[]}'))).toBe(true);
    expect(isJsonObjectDocument(new Uint8Array(0))).toBe(false);
    expect(isJsonObjectDocument(encoder.encode("[{}]"))).toBe(false);
    // 2000 nested arrays parse; the top level is what decides.
    expect(isJsonObjectDocument(encoder.encode("[".repeat(2000) + "]".repeat(2000)))).toBe(false);
  });

  it("rejects a malformed payload query parameter on a GET", async () => {
    for (const payload of ["{bad", "null", "5", "[]", '"text"', "LOG-INJECT"]) {
      const decision = await secureRpcRequest({
        method: "GET",
        headers: headersOf({ origin: APP }),
        body: null,
        payloadQuery: payload,
        allowedOrigins: [APP],
      });
      expect(decision.kind, JSON.stringify(payload)).toBe("reject");
      if (decision.kind === "reject") {
        expect(await decision.response.json()).toEqual(INVALID_PAYLOAD);
      }
    }
  });

  it("passes a JSON object payload query parameter, and a GET without one", async () => {
    // An empty parameter is the framework's own "no input" case.
    for (const payload of [undefined, null, "", "{}", '{"data":{"id":"x"}}']) {
      const decision = await secureRpcRequest({
        method: "GET",
        headers: headersOf({ origin: APP }),
        body: null,
        payloadQuery: payload,
        allowedOrigins: [APP],
      });
      expect(decision, String(payload)).toEqual({ kind: "pass", bytes: null });
    }
  });

  it("checks the GET document without touching a body", async () => {
    const { stream, pulled } = bodyOf(3);
    const decision = await secureRpcRequest({
      method: "GET",
      headers: headersOf({ origin: APP }),
      body: stream,
      payloadQuery: "not json",
      allowedOrigins: [APP],
    });
    expect(decision.kind).toBe("reject");
    expect(pulled).toEqual([]);
  });
});

describe("secureRpcRequest — rejection responses carry TR-14 and no-store", () => {
  it("every rejection is JSON, no-store, nosniff, no-referrer-leak, frame-denied", async () => {
    const rejections = [
      await secureRpcRequest({
        ...post({ origin: "https://evil.example" }),
        body: null,
      }),
      await secureRpcRequest({
        ...post({ ...SAME_ORIGIN, "content-length": String(MAX_BODY_BYTES + 1) }),
        body: null,
      }),
      await secureRpcRequest({
        ...post(SAME_ORIGIN),
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("not json"));
            controller.close();
          },
        }),
      }),
    ];
    for (const decision of rejections) {
      expect(decision.kind).toBe("reject");
      if (decision.kind !== "reject") {
        continue;
      }
      const { headers } = decision.response;
      expect(headers.get("content-type")).toBe("application/json");
      expect(headers.get("cache-control")).toBe("no-store");
      expect(headers.get("x-content-type-options")).toBe("nosniff");
      expect(headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(headers.get("x-frame-options")).toBe("DENY");
    }
  });
});

describe("encoder sanity used above", () => {
  it("8 KB × 9 exceeds the 64 KB cap", () => {
    expect(8 * 1024 * 9).toBeGreaterThan(MAX_BODY_BYTES);
    expect(encoder.encode("a").byteLength).toBe(1);
  });
});
