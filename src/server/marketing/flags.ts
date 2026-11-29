/**
 * The `MARKETING_ENABLED` release/kill flag (SPEC-003 S3, issue #53;
 * ADR-003 §1 acceptance conditions 1–2).
 *
 * Contract (binding, ADR-003):
 * - Cloud-only. The flag is IGNORED in self-host and in any unknown/missing
 *   deployment mode — self-host must have no consent UI, marketing code
 *   surface or marketing egress.
 * - Default off. Absent, empty, or any value other than `true` (case- and
 *   whitespace-tolerant) keeps marketing inert: the `/app/settings` marketing
 *   section is not rendered, consent server functions return a non-committal
 *   no-op, and no consent row is written outside the test harness.
 * - It is an optional `process.env` read INSIDE `src/server/marketing` —
 *   deliberately NOT in `runtime-config` required variables (it cannot
 *   affect readiness), NOT in `server-flags`/the `/` render graph, and never
 *   shipped to the client. The flag is a release control, never a consent
 *   substitute.
 *
 * Pure function over an env record so the fail-closed matrix is
 * unit-testable without process mutation.
 */

export type MarketingEnv = Record<string, string | undefined>;

function flagValue(raw: string | undefined): boolean {
  return (raw ?? "").trim().toLowerCase() === "true";
}

export function marketingEnabled(env: MarketingEnv = process.env): boolean {
  if ((env.DEPLOYMENT_MODE ?? "").trim().toLowerCase() !== "cloud") {
    return false;
  }
  return flagValue(env.MARKETING_ENABLED);
}
