// Request-boundary regression tests for the withdrawal handler's bounded
// body read (issue #53, reviewer loop 1 P2; SPEC-003 S3; TR-12).
//
// The defect: the nitro event buffered the WHOLE unauthenticated POST
// (`event.req.text()`) before the declared 64 KiB check, and that check
// trusted Content-Length — so chunked, absent or under-declared lengths
// forced unbounded buffering/CPU on a public endpoint. The fix reads the
// raw stream with a hard cumulative byte cap (cancelling mid-read on
// exceed) AFTER the method/flag/origin gates.
//
// These tests drive the real `handleWithdrawalRequest` core with real
// ReadableStream bodies (exactly what the nitro event now hands over) and
// track how many bytes the handler actually consumed, proving rejection
// happens BEFORE unbounded allocation. The production wiring (real socket
// → nitro → `event.req.body`) is exercised end-to-end by the built-server
// E2E chunked probe (scripts/e2e/marketing-consent.mjs).
import { describe, expect, it } from "vitest";

import {
  MAX_BODY_BYTES,
  handleWithdrawalRequest,
  readBodyTextWithLimit,
} from "../../src/server/handlers/marketing-withdraw";
import { withdrawalOutcomeResponse } from "../../src/server/marketing/http-responses";

// Point the lazily-created application pool at a guaranteed-dead local
// endpoint so the fail-closed limiter branch is deterministic (the module
// registry of this file is isolated from the other suites).
process.env.DATABASE_URL = "postgresql://127.0.0.1:1/none";

const CHUNK_BYTES = 8 * 1024;
const OVERFLOW_CHUNKS = 64; // 64 × 8 KiB = 512 KiB ≫ 64 KiB cap
const TOTAL_BYTES = CHUNK_BYTES * OVERFLOW_CHUNKS;

const FLAG_ON_ENV: Record<string, string | undefined> = {
  DEPLOYMENT_MODE: "cloud",
  MARKETING_ENABLED: "true",
  APP_URL: "https://boundary.test",
};

function flagOnHeaders(extra: Record<string, string> = {}): Headers {
  return new Headers({
    "content-type": "application/x-www-form-urlencoded",
    origin: "https://boundary.test",
    ...extra,
  });
}

/**
 * A pull-based chunked body source (no Content-Length involved): each
 * consumer read pulls exactly one chunk and is counted, so the recorded
 * consumption is the number of bytes the handler actually pulled before it
 * stopped reading. Chunks are generated lazily — nothing is pre-buffered.
 * `cancelled` records a stream cancellation.
 */
function trackedChunkedBody(
  chunkCount: number,
  trackers: ReturnType<typeof freshTrackers>,
): ReadableStream<Uint8Array> {
  let nextChunk = 0;
  return new ReadableStream(
    {
      pull(controller) {
        if (nextChunk >= chunkCount) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(CHUNK_BYTES);
        chunk.fill(0x61); // 'a'
        nextChunk += 1;
        trackers.consumedBytes.value += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        trackers.cancelled.value = true;
      },
    },
    // highWaterMark 0: the source never prefetches — every pull is an
    // actual consumer read, so the counter measures bytes the handler
    // truly received (not queue-side generation).
    { highWaterMark: 0 },
  );
}

/**
 * A pull-based body source from explicit chunks (same tracking as above) —
 * used for small under-limit bodies.
 */
function trackedBodyFromChunks(
  chunks: Uint8Array[],
  trackers: ReturnType<typeof freshTrackers>,
): ReadableStream<Uint8Array> {
  let nextChunk = 0;
  return new ReadableStream(
    {
      pull(controller) {
        if (nextChunk >= chunks.length) {
          controller.close();
          return;
        }
        const chunk = chunks[nextChunk++];
        trackers.consumedBytes.value += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        trackers.cancelled.value = true;
      },
    },
    { highWaterMark: 0 },
  );
}

function freshTrackers() {
  return {
    consumedBytes: { value: 0 },
    cancelled: { value: false },
  };
}

describe("withdrawal handler bounded body read (issue #53 P2 fix; TR-12)", () => {
  it("rejects an oversized CHUNKED body with no Content-Length before unbounded buffering", async () => {
    const trackers = freshTrackers();
    const response = await handleWithdrawalRequest({
      method: "POST",
      headers: flagOnHeaders(), // deliberately NO content-length header
      ip: "192.0.2.10",
      body: trackedChunkedBody(OVERFLOW_CHUNKS, trackers),
      env: FLAG_ON_ENV,
    });

    // Documented generic response, byte-identical to the uniform outcome
    // page (no oversize-specific status or wording).
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(await withdrawalOutcomeResponse().text());
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");

    // The handler consumed a bounded prefix of the 512 KiB stream — never
    // the whole body — and cancelled the source mid-read.
    expect(trackers.cancelled.value).toBe(true);
    expect(trackers.consumedBytes.value).toBeLessThan(TOTAL_BYTES);
    expect(trackers.consumedBytes.value).toBeLessThanOrEqual(
      MAX_BODY_BYTES + 2 * CHUNK_BYTES,
    );
  });

  it("rejects an oversized body whose Content-Length lies (under-declares)", async () => {
    const trackers = freshTrackers();
    const response = await handleWithdrawalRequest({
      method: "POST",
      headers: flagOnHeaders({ "content-length": "16" }), // lies about 512 KiB
      ip: "192.0.2.11",
      body: trackedChunkedBody(OVERFLOW_CHUNKS, trackers),
      env: FLAG_ON_ENV,
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(await withdrawalOutcomeResponse().text());
    expect(trackers.cancelled.value).toBe(true);
    expect(trackers.consumedBytes.value).toBeLessThan(TOTAL_BYTES);
    expect(trackers.consumedBytes.value).toBeLessThanOrEqual(
      MAX_BODY_BYTES + 2 * CHUNK_BYTES,
    );
  });

  it("rejects a declared-oversize Content-Length without reading any body byte", async () => {
    const trackers = freshTrackers();
    const response = await handleWithdrawalRequest({
      method: "POST",
      headers: flagOnHeaders({ "content-length": String(MAX_BODY_BYTES + 1) }),
      ip: "192.0.2.12",
      body: trackedChunkedBody(OVERFLOW_CHUNKS, trackers),
      env: FLAG_ON_ENV,
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(await withdrawalOutcomeResponse().text());
    // Fast path: the well-behaved oversized client's body is never pulled.
    expect(trackers.consumedBytes.value).toBe(0);
    expect(trackers.cancelled.value).toBe(false);
  });

  it("reads nothing for flag-off and cross-origin POSTs (bound precedes the read)", async () => {
    const offTrackers = freshTrackers();
    const flagOff = await handleWithdrawalRequest({
      method: "POST",
      headers: flagOnHeaders(),
      ip: "192.0.2.13",
      body: trackedChunkedBody(OVERFLOW_CHUNKS, offTrackers),
      env: {
        DEPLOYMENT_MODE: "cloud",
        MARKETING_ENABLED: "false",
        APP_URL: "https://boundary.test",
      },
    });
    expect(flagOff.status).toBe(200);
    expect(await flagOff.text()).toBe(await withdrawalOutcomeResponse().text());
    expect(offTrackers.consumedBytes.value).toBe(0);

    const crossTrackers = freshTrackers();
    const crossOrigin = await handleWithdrawalRequest({
      method: "POST",
      headers: flagOnHeaders({ origin: "https://evil.example" }),
      ip: "192.0.2.14",
      body: trackedChunkedBody(OVERFLOW_CHUNKS, crossTrackers),
      env: FLAG_ON_ENV,
    });
    expect(crossOrigin.status).toBe(403);
    expect(crossTrackers.consumedBytes.value).toBe(0);
  });

  it("an UNDER-LIMIT chunked body passes the bound and reaches the next stage", async () => {
    // A small chunked body (two chunks, no Content-Length) is read in full;
    // with the store unreachable the fail-closed limiter answers 429 —
    // proof the request progressed PAST the body bound (an oversized body
    // never reaches the limiter; the tests above return the uniform 200
    // before rate limiting).
    const bodyText = `token=under-limit-${"a".repeat(64)}`;
    const bytes = new TextEncoder().encode(bodyText);
    const half = Math.floor(bytes.byteLength / 2);
    const trackers = freshTrackers();
    const response = await handleWithdrawalRequest({
      method: "POST",
      headers: flagOnHeaders(), // no content-length: chunked-style upload
      ip: "192.0.2.15",
      body: trackedBodyFromChunks(
        [bytes.slice(0, half), bytes.slice(half)],
        trackers,
      ),
      env: FLAG_ON_ENV,
    });

    expect(trackers.consumedBytes.value).toBe(bytes.byteLength);
    expect(trackers.cancelled.value).toBe(false);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBeTruthy();
  });

  it("readBodyTextWithLimit decodes an under-limit stream intact", async () => {
    const text = "token=abc&extra=1";
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(text);
        controller.enqueue(bytes.slice(0, 6));
        controller.enqueue(bytes.slice(6));
        controller.close();
      },
    });
    const read = await readBodyTextWithLimit(stream, MAX_BODY_BYTES);
    expect(read).toEqual({ ok: true, text });
  });
});
