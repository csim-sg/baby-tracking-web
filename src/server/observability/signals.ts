/**
 * Operational signals that are not tied to one request (issue #33; AC-16;
 * FR-40/FR-43; ARCH-002 failure modes "Unknown/missing DEPLOYMENT_MODE →
 * Readiness log and /readyz").
 *
 * Both functions log state the application has ALREADY computed — they run
 * no query, start no timer and change no behaviour:
 *
 * - `emitStartupEvent` writes the configuration-derived state once per
 *   process when the server handler graph loads ("Readiness log"): the mode
 *   label, the digital/launch flags, and the configuration PROBLEMS as
 *   `VARIABLE_NAME: detail` (variable names and static detail text only —
 *   never a value).
 * - `logReadinessChange` is called by `/readyz` and writes one line only
 *   when the readiness outcome differs from the previous evaluation, with
 *   the names of the failed dependency checks and the offending variable
 *   names — the "why" that the bare 200/503 request line cannot carry.
 */
import { parseRuntimeConfig } from "../runtime-config";
import type { DigitalReadiness } from "../readiness";
import type { DependencyNameToken } from "./events";
import { logEvent } from "./logger";

type GlobalWithSignals = typeof globalThis & {
  /** Process-wide: the boot line is written at most once per process. */
  __toddlebook_app_started__?: boolean;
  /** Process-wide: the previous readiness signature (single instance, TR-10). */
  __toddlebook_readiness_signature__?: string;
};

/**
 * Boot line. Idempotent per process; safe to call from every bundled copy.
 * Reads the live environment only — the record's `mode` label is derived
 * from the same source, so the two can never disagree.
 */
export function emitStartupEvent(): void {
  const store = globalThis as GlobalWithSignals;
  if (store.__toddlebook_app_started__) {
    return;
  }
  store.__toddlebook_app_started__ = true;
  const config = parseRuntimeConfig(process.env);
  logEvent("app.started", {
    digital_enabled: config.digitalEnabled,
    launch_disabled: config.launchDisabled,
    config_problems: config.problems.map(
      (problem) => `${problem.variable}: ${problem.detail}`,
    ),
  });
}

/** What counts as "the same readiness outcome" between two evaluations. */
function readinessSignature(readiness: DigitalReadiness): string {
  return JSON.stringify([
    readiness.mode,
    readiness.ready,
    readiness.launchDisabled,
    readiness.checks
      .filter((check) => check.status !== "ok")
      .map((check) => `${check.name}:${check.status}`),
    readiness.problems.map((problem) => problem.variable),
  ]);
}

/** Logs a readiness transition (ok → not ok, not ok → ok, or a new reason). */
export function logReadinessChange(readiness: DigitalReadiness): void {
  const store = globalThis as GlobalWithSignals;
  const signature = readinessSignature(readiness);
  if (store.__toddlebook_readiness_signature__ === signature) {
    return;
  }
  store.__toddlebook_readiness_signature__ = signature;
  logEvent(
    "readiness.changed",
    {
      ready: readiness.ready,
      // Every check result carries the catalog name it was registered
      // under (`DependencyName`); `CheckResult.name` is only typed wider.
      failed_checks: readiness.checks
        .filter((check) => check.status !== "ok")
        .map((check) => check.name as DependencyNameToken),
      problem_variables: readiness.problems.map((problem) => problem.variable),
    },
    { level: readiness.ready ? "info" : "warn" },
  );
}
