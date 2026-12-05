/**
 * POST /api/stripe/webhook — the signed, idempotent Stripe webhook
 * endpoint (issue #29; FR-26/FR-30/FR-31/FR-32/FR-33; AC-09/AC-11;
 * TR-07; SPEC §Contracts "Webhook contract").
 *
 * Contract (SPEC): verify `Stripe-Signature` against the RAW body, insert
 * the event id idempotently, apply the subscription upsert, return a
 * small JSON body. Invalid signature → 400; unhandled but valid event →
 * 200 after recording; transient failure → 5xx so Stripe retries. The
 * endpoint is 404 in self-host and fails closed (503/404) whenever the
 * digital surface is not ready.
 *
 * NOT a server function: it has no session, no origin guard, and MUST NOT
 * inherit the server functions' 64 KB body bound — signature verification
 * reads the RAW body (Stripe signs the exact bytes). A modest 1 MB raw
 * bound remains as a memory/DoS guard; Stripe events are far smaller. Since
 * issue #34 that bound is enforced at READ time (the raw stream is read
 * under a hard cumulative cap; a declared over-length is rejected without
 * reading), never after the body was buffered.
 *
 * Observability (FR-30/FR-38; issue #33): the structured logger writes one
 * `billing.webhook_processed` or `billing.webhook_failed` line per
 * delivery, correlated with the request line by `request_id`. A webhook
 * log carries the event ID, type and outcome ONLY — and the id/type only
 * AFTER the signature verified. The payload, customer, subscription, card
 * data and email are never logged; the durable record remains the
 * `stripe_event` row (id/type/outcome only).
 *
 * Defense in depth: the gate middleware admits exactly this path and
 * carries the fail-closed contract; the handler re-checks readiness and
 * the mode itself before touching Stripe.
 */
import { defineEventHandler } from "nitro/h3";

import {
  declaredContentLength,
  readBodyWithLimit,
} from "../body-limit";
import { gateResponseFor } from "../digital-gate";
import { logEvent } from "../observability/logger";
import { getDigitalReadiness } from "../readiness";
import { billingNow } from "../billing/billing-clock";
import { getStripeClient } from "../billing/stripe-client";
import {
  processStripeEvent,
  type ParsedStripeEvent,
} from "../billing/webhook-core";

/** Memory guard for the raw body (Stripe events are far smaller). */
const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/** Every outcome of this endpoint carries these (no caching anywhere). */
export const WEBHOOK_JSON_HEADERS: Record<string, string> = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
};

/** 405: POST only. Needs no readiness, database or Stripe. */
export function methodNotAllowedResponse(): Response {
  return new Response(
    JSON.stringify({
      error: "method_not_allowed",
      detail: "Stripe delivers webhooks with POST.",
    }),
    { status: 405, headers: WEBHOOK_JSON_HEADERS },
  );
}

/** 400: absent/invalid signature — never retried by Stripe (permanent). */
export function invalidSignatureResponse(): Response {
  return new Response(JSON.stringify({ error: "invalid_signature" }), {
    status: 400,
    headers: WEBHOOK_JSON_HEADERS,
  });
}

/** 413: raw body over the memory guard. */
export function payloadTooLargeResponse(): Response {
  return new Response(JSON.stringify({ error: "payload_too_large" }), {
    status: 413,
    headers: WEBHOOK_JSON_HEADERS,
  });
}

/** 503: transient processing failure — Stripe retries (FR-30/TR-07). */
export function retryableFailureResponse(): Response {
  return new Response(JSON.stringify({ error: "webhook_retryable" }), {
    status: 503,
    headers: WEBHOOK_JSON_HEADERS,
  });
}

/**
 * The request core, factored out of the nitro event so tests can drive
 * the real statuses/bodies in-process (the handler wiring is proven by
 * the built-server E2E/smoke).
 */
export async function handleStripeWebhookRequest(input: {
  method: string;
  headers: Headers;
  rawBody: string;
}): Promise<Response> {
  if (input.method !== "POST") {
    return methodNotAllowedResponse();
  }
  // The verified event id/type, once the signature has checked out. Only
  // from that point on may a webhook log name the event.
  let verifiedIdentity: { event_id: string; event_type: string } | undefined;
  try {
    // Defense in depth: the same fail-closed gate the middleware applies.
    // gateResponseFor("webhook", …) answers 404 for self-host/unknown
    // modes (FR-26) and 404 for launch-disabled cloud (FR-44).
    const readiness = await getDigitalReadiness();
    if (
      !readiness.ready ||
      readiness.launchDisabled ||
      readiness.mode !== "cloud"
    ) {
      const { status, body } = gateResponseFor("webhook", readiness);
      if (status === 503) {
        // The 5xx Stripe retries: a failure the webhook-failure alert counts.
        logEvent(
          "billing.webhook_failed",
          { reason: "surface_not_ready" },
          { level: "error" },
        );
      }
      // 404 (self-host, launch-disabled) is the contract, not a failure.
      return new Response(JSON.stringify(body), {
        status,
        headers: WEBHOOK_JSON_HEADERS,
      });
    }

    const declaredLength = Number(input.headers.get("content-length") ?? "0");
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > MAX_WEBHOOK_BODY_BYTES
    ) {
      logEvent("billing.webhook_failed", { reason: "payload_too_large" });
      return payloadTooLargeResponse();
    }
    if (Buffer.byteLength(input.rawBody, "utf8") > MAX_WEBHOOK_BODY_BYTES) {
      logEvent("billing.webhook_failed", { reason: "payload_too_large" });
      return payloadTooLargeResponse();
    }

    const signature = input.headers.get("stripe-signature");
    if (!signature) {
      // Unverified input: no event id/type is trusted or logged.
      logEvent("billing.webhook_failed", { reason: "invalid_signature" });
      return invalidSignatureResponse();
    }

    // FR-30: verify the signature against the RAW body. Any verification
    // failure (bad digest, stale timestamp outside tolerance, wrong
    // secret) is the permanent 400.
    let event: ParsedStripeEvent;
    try {
      event = getStripeClient().webhooks.constructEvent(
        input.rawBody,
        signature,
        process.env.STRIPE_WEBHOOK_SECRET ?? "",
      ) as unknown as ParsedStripeEvent;
    } catch {
      logEvent("billing.webhook_failed", { reason: "invalid_signature" });
      return invalidSignatureResponse();
    }
    if (typeof event?.id !== "string" || typeof event?.type !== "string") {
      logEvent("billing.webhook_failed", { reason: "invalid_signature" });
      return invalidSignatureResponse();
    }
    // Verified from here on: the event id/type may be logged.
    verifiedIdentity = { event_id: event.id, event_type: event.type };

    // Durable, idempotent processing; duplicates ack 2xx without
    // reprocessing (TR-07). A transient database failure throws → 503.
    const result = await processStripeEvent(event, { now: billingNow() });
    logEvent("billing.webhook_processed", {
      ...verifiedIdentity,
      outcome: result.kind === "duplicate" ? "duplicate" : result.outcome,
    });
    return new Response(
      JSON.stringify({
        received: true,
        ...(result.kind === "duplicate" ? { duplicate: true } : {}),
      }),
      { status: 200, headers: WEBHOOK_JSON_HEADERS },
    );
  } catch {
    // Transient (database/Stripe) failure: 5xx so Stripe retries (FR-30).
    logEvent(
      "billing.webhook_failed",
      { reason: "transient_failure", ...verifiedIdentity },
      { level: "error" },
    );
    return retryableFailureResponse();
  }
}

export default defineEventHandler(async (event) => {
  const method = event.req.method ?? "GET";
  const headers = event.req.headers;
  // Gate BEFORE reading the body (issue #34): a non-POST (405) and every
  // non-serving state — self-host/unknown mode, launch-disabled, digital
  // dependencies down — answer without consuming a byte, so the endpoint
  // keeps its 404/503 contract whatever the caller sends.
  const readiness = await getDigitalReadiness();
  if (
    method !== "POST" ||
    !readiness.ready ||
    readiness.launchDisabled ||
    readiness.mode !== "cloud"
  ) {
    return handleStripeWebhookRequest({ method, headers, rawBody: "" });
  }
  // TR-12 bound at READ time: a declared length over the guard is rejected
  // without reading; the raw stream is then read under a hard cumulative
  // cap, so a chunked or under-declared body cannot be buffered wholesale
  // before the handler's own check (the previous `event.req.text()` read
  // everything first). Both refusals answer before the request core runs,
  // so each writes the SAME failure event the core writes for its own
  // 413 (issue #33): an over-cap delivery still counts for the
  // webhook-failure alert.
  if (declaredContentLength(headers) > MAX_WEBHOOK_BODY_BYTES) {
    logEvent("billing.webhook_failed", { reason: "payload_too_large" });
    return payloadTooLargeResponse();
  }
  const read = await readBodyWithLimit(event.req.body, MAX_WEBHOOK_BODY_BYTES);
  if (!read.ok) {
    logEvent("billing.webhook_failed", { reason: "payload_too_large" });
    return payloadTooLargeResponse();
  }
  return handleStripeWebhookRequest({
    method,
    headers,
    rawBody: new TextDecoder().decode(read.bytes),
  });
});
