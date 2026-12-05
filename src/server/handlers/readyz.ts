// Readiness endpoint (FR-43): 200 only when configuration is valid and the
// digital dependencies are reachable; otherwise 503 with a structured reason
// naming the missing/invalid variable or failed dependency. Values of
// configuration variables are never included.
//
// The side-effect imports register the `database` (#23), `auth` and `smtp`
// (#24) and `stripe` (#29) dependency checks when this module loads at
// SERVER START (not on first request), so a cold-start /readyz answers
// truthfully (FR-43; #22 carry-forward #4). Registration is idempotent by
// name+modes on the process-wide registry. Since #29 a launch-enabled cloud
// evaluates `stripe` too (config-derived presence, no network probe): 200
// is correct only when every catalog entry is ok — never claim readiness
// from a single check.
//
// Issue #33: each evaluation is observed by the structured logger, which
// writes one `readiness.changed` line when the outcome (ready, failed
// checks, offending variables) differs from the previous one — the "why"
// behind a 200→503 flip. Logging is best-effort and never alters the
// status or the body below.
import { defineEventHandler, setResponseStatus } from "nitro/h3";

import "../db/register-database-check";
import "../auth/register-checks";
import "../billing/register-checks";
import { logReadinessChange } from "../observability/signals";
import { getDigitalReadiness } from "../readiness";

export default defineEventHandler(async (event) => {
  const readiness = await getDigitalReadiness();
  logReadinessChange(readiness);
  setResponseStatus(event, readiness.ready ? 200 : 503);
  return {
    status: readiness.ready ? "ok" : "unavailable",
    mode: readiness.mode,
    digitalEnabled: readiness.digitalEnabled,
    launchDisabled: readiness.launchDisabled,
    problems: readiness.problems,
    checks: readiness.checks,
  };
});
