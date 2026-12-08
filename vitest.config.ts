// Vitest runner (issue #22 setup, consolidated by #35). Two projects, Node
// environment only — no DOM plugins are loaded for tests:
// - `unit`: tests/unit, no services.
// - `integration`: tests/integration against a disposable PostgreSQL 16 at
//   TEST_DATABASE_URL; each file gets its own clone of a freshly migrated
//   template (tests/integration/harness). Files skip when it is unset unless
//   INTEGRATION_REQUIRED=1, which `npm run test:integration` sets.
// Coverage gates only the critical modules (TR-13: authorization,
// entitlement, validation, export) at 100% branches — no global percentage.
import { defineConfig } from "vitest/config";

const CRITICAL_MODULES = [
  // Authorization: fail-closed gates, same-origin, session → entitlement →
  // owner composition at the care server-function boundary
  "src/server/digital-gate.ts",
  "src/server/auth/guard.ts",
  "src/server/auth/origin.ts",
  "src/server/care/children-fns.ts",
  "src/server/care/templates-fns.ts",
  "src/server/care/logs-fns.ts",
  // Entitlement
  "src/server/billing/access-mapping.ts",
  "src/server/billing/entitlement.ts",
  "src/server/billing/reconcile.ts",
  // Validation: config/mode, template/entry values, body bound, error envelope
  "src/server/runtime-config.ts",
  "src/domain/sheet-config.ts",
  "src/domain/care-values.ts",
  "src/server/body-limit.ts",
  "src/server/envelope.ts",
  // Export
  "src/server/care/export.ts",
  "src/server/handlers/export.ts",
  // Log redaction (FR-38)
  "src/server/observability/redact.ts",
  "src/server/observability/logger.ts",
];

export default defineConfig({
  test: {
    environment: "node",
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      reporter: ["text-summary", "json-summary", "html"],
      reportsDirectory: "coverage",
      thresholds: Object.fromEntries(
        CRITICAL_MODULES.map((file) => [file, { branches: 100 }]),
      ),
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          globalSetup: ["tests/integration/harness/global-setup.ts"],
          setupFiles: ["tests/integration/harness/per-file-database.ts"],
        },
      },
    ],
  },
});
