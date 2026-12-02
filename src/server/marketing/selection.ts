/**
 * Allowlisted, fail-closed suggestion selection (SPEC-003 S4, issue #61;
 * FR-12/FR-13/FR-13a; ADR-003 §1/§5/§8/§10).
 *
 * Eligibility composition (tech-lead record on issue #61, binding): the
 * `/app` layout gate (`getAppGate`) already resolves session, verification
 * and LOCKED state, and #29 revokes every session at the locked
 * transition — a locked or purge-pending account cannot hold a session
 * (the #31 retention predicate is a strict subset of `locked`). Selection
 * therefore relies on a valid session + `MARKETING_ENABLED` + a CURRENT
 * `marketing_data` grant and fails closed on everything unknown. This
 * module must not import billing (ADR-003 §8; enforced by
 * tests/unit/marketing-boundary.test.ts).
 *
 * Fail-closed contract:
 * - Flag absent/false (or mode not cloud) → null and NO CARE READ AT ALL:
 *   the aggregate below is never reached, so the flag-off path never
 *   touches care data (binding guardrail).
 * - Consent anything but `granted` at the ACTIVE text version — none,
 *   withdrawn, stale_version, unavailable — → null (a stale version is
 *   not consent; withdrawal stops selection immediately).
 * - Any consent-store, aggregate or rule error → null. There is never a
 *   fallback to unconsented data (SPEC-003 "Reliability").
 * - On demand ONLY: nothing is persisted — no signal, profile, count,
 *   timestamp or any other row is written anywhere (ADR-003 §3).
 * - At most one suggestion, in rule order; the payload is generic
 *   category/sample metadata only (see rules.ts).
 *
 * The returned match is INTERNAL to the server (it carries the matched
 * rule id for rule-order coverage); `getMarketingSettings` is the
 * server-function boundary and maps it through `toSuggestionPayload`
 * before anything reaches the client (ADR-003 §5/§6).
 */

import { countRoutineDays } from "../care/routine-days";
import type { Db } from "../db/client";
import { getDatabasePool } from "../db/pool";
import { consentStateForUser, type MarketingExecutor } from "./consent";
import { MARKETING_CONSENT_TEXT_VERSION } from "./consent-text";
import { marketingEnabled, type MarketingEnv } from "./flags";
import {
  evaluateRuleSet,
  MARKETING_RULE_SET_V1,
  ruleWindow,
  type RuleMatch,
} from "./rules";

/** The one purpose this slice selects for (marketing_email is a later,
 * separately approved slice). */
const SELECTION_PURPOSE = "marketing_data" as const;

export type SelectionInput = {
  /** The account owner (the resolved session's user id). */
  userId: string;
  /** Env override for tests; defaults to the live process env. */
  env?: MarketingEnv;
  /** Evaluation instant override for tests; defaults to now. */
  now?: Date;
  /** Consent-store executor override (tests); defaults to the shared pool. */
  executor?: MarketingExecutor;
  /** Care-aggregate Drizzle executor override (tests); defaults to getDb. */
  db?: Db;
};

/**
 * Resolves the account's at-most-one suggestion, or null. NEVER throws:
 * every failure mode resolves to "no suggestion" (fail closed).
 */
export async function selectSuggestionForAccount(
  input: SelectionInput,
): Promise<RuleMatch | null> {
  try {
    // Release/kill control FIRST: while disabled there is no selection and
    // no care read (ADR-003 acceptance condition 2; issue #61 guardrail).
    if (!marketingEnabled(input.env)) {
      return null;
    }
    const executor = input.executor ?? getDatabasePool();
    const state = await consentStateForUser(
      executor,
      input.userId,
      SELECTION_PURPOSE,
      MARKETING_CONSENT_TEXT_VERSION,
    );
    if (state.kind !== "granted") {
      return null;
    }
    const { from, to } = ruleWindow(input.now ?? new Date());
    const counts = await countRoutineDays({
      ownerId: input.userId,
      labels: MARKETING_RULE_SET_V1.map((rule) => rule.label),
      from,
      to,
      ...(input.db === undefined ? {} : { db: input.db }),
    });
    return evaluateRuleSet(counts);
  } catch {
    // Fail closed: an unknown or failed check never produces a suggestion.
    return null;
  }
}
