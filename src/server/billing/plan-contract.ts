/**
 * The cloud plan contract: the one definition of what the single cloud plan
 * costs and how its price is written (issue #30; FR-28, FR-34; review P2 on
 * PR #75).
 *
 * SPEC-002 FR-28/FR-34 and OD-07/OD-14 settle the offer at SGD 5 per month.
 * That founder-approved initial price is spelled out below. A different price
 * is a founder decision and a SPEC change — never an environment-variable
 * edit: `STRIPE_PRICE_ID` only selects which Stripe Price is offered, and
 * `billing.checkout` refuses to create a Checkout session unless that Price
 * matches `CLOUD_PLAN_PRICE`.
 *
 * Three things MUST change together, and nothing else may spell the price:
 *  1. this contract;
 *  2. the price `/app/billing` promises — it renders `CLOUD_PLAN_COPY` only;
 *  3. `tests/unit/billing-plan-contract.test.ts`, which pins both to the
 *     approved values and proves they describe the same price.
 *
 * Imports nothing, so it is safe to import from server code and from the
 * billing page's client bundle.
 */

/**
 * The Stripe Price terms of the plan, mirroring the Stripe Price fields of the
 * same names. `unitAmount` is in the smallest currency unit: 500 is SGD 5.00.
 */
export const CLOUD_PLAN_PRICE = {
  currency: "sgd",
  unitAmount: 500,
  interval: "month",
  intervalCount: 1,
} as const;

/**
 * Everything `/app/billing` says about the price and how often it bills.
 */
export const CLOUD_PLAN_COPY = {
  /** In a sentence: "SGD 5 / month". */
  perPeriod: "SGD 5 / month",
  /** Button label and policy line: "SGD 5/month". */
  perPeriodCompact: "SGD 5/month",
  /** How often the plan bills: "monthly". */
  cadence: "monthly",
} as const;
