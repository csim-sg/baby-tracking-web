// Static security guards (issue #34). Structural checks — over the real
// syntax trees, not regexes over text where a tree can answer — that fail
// when a future change quietly drops one of the controls this issue put in
// place. They cover code that has no runtime surface here (a missing guard
// on a NEW server function, a reintroduced private envelope copy, a client
// price field) and are meant to protect the functions #30/#31/#33 add.
//
//   A  every POST server function guards first (`await guardMutation(...)`)
//   B  every envelope-returning handler runs inside `withErrorBoundary`
//   C  a payload property is read only after a record gate
//   D  the envelope code list exists in exactly one module
//   E  no Sentry anywhere in the client (package, import, document)
//   F  GTM exists only in the root document behind the route-aware flag
//   G  no direct console/stdout logging in request-handling modules
//   H  no string-built SQL
//   I  no server function accepts price/amount/currency/customer input
//   J  the RPC security middleware is registered ahead of the digital gate
//      and one application-wide route rule carries the TR-14 headers
//   K  every navigation sink is a local path or passes safeReturnPath
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();

function walk(dir: string, keep: (file: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full, keep));
    } else if (keep(full)) {
      out.push(full);
    }
  }
  return out.sort();
}

const isSource = (file: string) =>
  /\.tsx?$/.test(file) && !file.endsWith("routeTree.gen.ts");
const SERVER_FILES = walk(join(ROOT, "src", "server"), isSource);
const ROUTE_FILES = walk(join(ROOT, "src", "routes"), isSource);
const ALL_SOURCE = walk(join(ROOT, "src"), isSource);
const rel = (file: string) => relative(ROOT, file);

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.ES2022,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

// ---------------------------------------------------------------------------
// Server-function discovery
// ---------------------------------------------------------------------------

type ServerFn = {
  name: string;
  file: string;
  method: string;
  hasValidator: boolean;
  /** The expression passed to `.handler(...)`. */
  handlerArg: ts.Expression | undefined;
  /** The function inside `.handler(...)` (inside the wrapper, if any). */
  handlerFn: ts.ArrowFunction | ts.FunctionExpression | undefined;
  /** The wrapper callee when the handler argument is a call. */
  wrapper: string | undefined;
  /** Type-alias names declared in the same file as `Envelope<…>`. */
  envelopeAliases: Set<string>;
};

function isFunctionLike(
  node: ts.Node,
): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

/** `export type X = Envelope<…>` (or a chain of such aliases) in a file. */
function envelopeAliasesOf(sourceFile: ts.SourceFile): Set<string> {
  const direct = new Map<string, ts.TypeNode>();
  const visit = (node: ts.Node) => {
    if (ts.isTypeAliasDeclaration(node)) {
      direct.set(node.name.text, node.type);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  const isEnvelopeNode = (type: ts.TypeNode | undefined, seen = new Set<string>()): boolean => {
    if (!type) {
      return false;
    }
    if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
      const name = type.typeName.text;
      if (name === "Envelope") {
        return true;
      }
      if (seen.has(name)) {
        return false;
      }
      seen.add(name);
      return isEnvelopeNode(direct.get(name), seen);
    }
    return false;
  };
  const aliases = new Set<string>();
  for (const [name, type] of direct) {
    if (isEnvelopeNode(type)) {
      aliases.add(name);
    }
  }
  return aliases;
}

function findServerFns(file: string): ServerFn[] {
  const sourceFile = parse(file);
  const aliases = envelopeAliasesOf(sourceFile);
  const found: ServerFn[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "handler"
    ) {
      // Walk the receiver chain (`.validator(...).handler(...)`) to the
      // `createServerFn(...)` call.
      let current: ts.Expression = node.expression.expression;
      let hasValidator = false;
      let create: ts.CallExpression | undefined;
      for (;;) {
        if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
          if (current.expression.name.text === "validator") {
            hasValidator = true;
          }
          current = current.expression.expression;
        } else if (
          ts.isCallExpression(current) &&
          ts.isIdentifier(current.expression) &&
          current.expression.text === "createServerFn"
        ) {
          create = current;
          break;
        } else {
          break;
        }
      }
      if (!create) {
        return;
      }
      let method = "GET";
      const options = create.arguments[0];
      if (options && ts.isObjectLiteralExpression(options)) {
        for (const property of options.properties) {
          if (
            ts.isPropertyAssignment(property) &&
            property.name.getText(sourceFile) === "method" &&
            ts.isStringLiteral(property.initializer)
          ) {
            method = property.initializer.text;
          }
        }
      }
      const handlerArg = node.arguments[0];
      let handlerFn: ts.ArrowFunction | ts.FunctionExpression | undefined;
      let wrapper: string | undefined;
      if (handlerArg && isFunctionLike(handlerArg)) {
        handlerFn = handlerArg;
      } else if (
        handlerArg &&
        ts.isCallExpression(handlerArg) &&
        ts.isIdentifier(handlerArg.expression)
      ) {
        wrapper = handlerArg.expression.text;
        const inner = handlerArg.arguments[0];
        if (inner && isFunctionLike(inner)) {
          handlerFn = inner;
        }
      }
      let name = "<anonymous>";
      for (let parent: ts.Node | undefined = node; parent; parent = parent.parent) {
        if (ts.isVariableDeclaration(parent)) {
          name = parent.name.getText(sourceFile);
          break;
        }
      }
      found.push({
        name,
        file,
        method,
        hasValidator,
        handlerArg,
        handlerFn,
        wrapper,
        envelopeAliases: aliases,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

const SERVER_FNS = SERVER_FILES.flatMap(findServerFns);
const label = (fn: ServerFn) => `${rel(fn.file)} → ${fn.name}`;

/** True when the handler's declared result is an `Envelope<…>`. */
function returnsEnvelope(fn: ServerFn): boolean {
  if (!fn.handlerFn?.type) {
    return false;
  }
  const text = fn.handlerFn.type.getText();
  const inner = /^Promise<(.+)>$/.exec(text.trim())?.[1]?.trim();
  if (!inner) {
    return false;
  }
  return inner.startsWith("Envelope<") || fn.envelopeAliases.has(inner);
}

// ---------------------------------------------------------------------------
// A — every POST server function guards first
// ---------------------------------------------------------------------------

describe("A — every POST server function guards first (origin/CSRF + readiness)", () => {
  it("there are POST server functions to guard (the check is not vacuous)", () => {
    expect(SERVER_FNS.filter((fn) => fn.method === "POST").length).toBeGreaterThanOrEqual(20);
  });

  it("the first statement of every POST handler is `await guardMutation(...)`", () => {
    const offenders: string[] = [];
    for (const fn of SERVER_FNS) {
      if (fn.method !== "POST") {
        continue;
      }
      const body = fn.handlerFn?.body;
      const first =
        body && ts.isBlock(body) ? body.statements[0] : undefined;
      const guarded =
        !!first &&
        ts.isExpressionStatement(first) &&
        ts.isAwaitExpression(first.expression) &&
        ts.isCallExpression(first.expression.expression) &&
        ts.isIdentifier(first.expression.expression.expression) &&
        first.expression.expression.expression.text === "guardMutation";
      if (!guarded) {
        offenders.push(label(fn));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("only POST server functions mutate (no GET handler calls guardMutation)", () => {
    const offenders = SERVER_FNS.filter(
      (fn) => fn.method === "GET" && fn.handlerFn?.getText().includes("guardMutation("),
    ).map(label);
    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// B — the error boundary on every envelope-returning handler
// ---------------------------------------------------------------------------

describe("B — every envelope-returning handler runs inside withErrorBoundary", () => {
  it("no envelope-returning handler is left unwrapped", () => {
    const offenders = SERVER_FNS.filter(
      (fn) => returnsEnvelope(fn) && fn.wrapper !== "withErrorBoundary",
    ).map(label);
    expect(offenders).toEqual([]);
  });

  it("withErrorBoundary wraps only envelope-returning handlers (it answers with an envelope)", () => {
    const offenders = SERVER_FNS.filter(
      (fn) => fn.wrapper === "withErrorBoundary" && !returnsEnvelope(fn),
    ).map(label);
    expect(offenders).toEqual([]);
  });

  it("the wrapped set is the whole digital mutation/read surface (not vacuous)", () => {
    const wrapped = SERVER_FNS.filter((fn) => fn.wrapper === "withErrorBoundary");
    // 9 auth + 4 children + 5 templates + 4 logs + 3 entries.
    expect(wrapped.length).toBe(25);
    for (const expected of [
      "signUp",
      "signIn",
      "signOut",
      "signOutAll",
      "forgotPassword",
      "resetPassword",
      "changePassword",
      "verifyEmailToken",
      "resendVerification",
      "listChildrenFn",
      "createChildFn",
      "updateChildFn",
      "deleteChildFn",
      "listTemplatesFn",
      "getTemplateFn",
      "createTemplateFn",
      "updateTemplateFn",
      "deleteTemplateFn",
      "listLogsFn",
      "getLogFn",
      "createLogFn",
      "deleteLogFn",
      "createEntryFn",
      "updateEntryFn",
      "deleteEntryFn",
    ]) {
      expect(wrapped.map((fn) => fn.name)).toContain(expected);
    }
  });
});

// ---------------------------------------------------------------------------
// C — payload property access is gated
// ---------------------------------------------------------------------------

const GATE_CALLEES = new Set(["payloadRejection", "payloadGate", "payloadProblem"]);

describe("C — a payload property is read only after a record gate", () => {
  function firstUngatedAccess(fn: ServerFn): string | null {
    if (!fn.handlerFn) {
      return null;
    }
    let gatePosition = Number.POSITIVE_INFINITY;
    let access: ts.PropertyAccessExpression | undefined;
    const visit = (node: ts.Node) => {
      if (
        access === undefined &&
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "data" &&
        // `data?.x` is null-safe by construction; only a plain `data.x`
        // can throw on a null/array/primitive payload.
        !node.questionDotToken
      ) {
        access = node;
      }
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        GATE_CALLEES.has(node.expression.text)
      ) {
        gatePosition = Math.min(gatePosition, node.getStart(fn.handlerFn?.getSourceFile()));
      }
      // Stop descending once the first access is known and a gate was seen.
      ts.forEachChild(node, visit);
    };
    visit(fn.handlerFn);
    if (!access) {
      return null;
    }
    const accessPosition = access.getStart(fn.handlerFn.getSourceFile());
    return accessPosition < gatePosition
      ? `${label(fn)}: ${access.getText()} before a payload gate`
      : null;
  }

  // The single exempt reader (pinned by the test that follows).
  const NULL_SAFE_WITHOUT_GATE = new Set([
    join("src", "server", "marketing", "withdraw-page.ts"),
  ]);

  it("every handler that reads `data.<field>` gates the payload first", () => {
    const offenders = SERVER_FNS.filter((fn) => !NULL_SAFE_WITHOUT_GATE.has(rel(fn.file)))
      .map(firstUngatedAccess)
      .filter((entry): entry is string => entry !== null);
    expect(offenders).toEqual([]);
  });

  it("the one ungated reader is null-safe by construction (SPEC-003 read-only view)", () => {
    // src/server/marketing/withdraw-page.ts reads `typeof data?.token ===
    // "string" ? data.token : ""` — the optional chain makes the payload
    // shape irrelevant and the view mutates nothing, so it needs no record
    // gate. Pin that shape: a future plain read there must get a gate.
    const text = readFileSync(
      join(ROOT, "src", "server", "marketing", "withdraw-page.ts"),
      "utf8",
    );
    expect(text).toContain(
      'typeof data?.token === "string" ? data.token : ""',
    );
  });

  it("the handlers that read a payload DO have validators (cast-only validators are gated above)", () => {
    const readers = SERVER_FNS.filter(
      (fn) => fn.handlerFn?.getText().includes("data.") === true,
    );
    expect(readers.length).toBeGreaterThanOrEqual(20);
    for (const fn of readers) {
      expect(fn.hasValidator, label(fn)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// D — one envelope, one code list
// ---------------------------------------------------------------------------

describe("D — the envelope code list exists in exactly one module", () => {
  it("no module but src/server/envelope.ts declares the full code union", () => {
    const offenders = ALL_SOURCE.filter((file) => {
      if (rel(file) === join("src", "server", "envelope.ts")) {
        return false;
      }
      return /\|\s*"RATE_LIMITED"/.test(readFileSync(file, "utf8"));
    }).map(rel);
    expect(offenders).toEqual([]);
  });

  it("every envelope-returning server function imports its envelope type from the shared module", () => {
    const files = new Set(
      SERVER_FNS.filter(returnsEnvelope).map((fn) => fn.file),
    );
    for (const file of files) {
      expect(readFileSync(file, "utf8"), rel(file)).toMatch(
        /from\s+"\.\.?\/(\.\.\/)*envelope"/,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// E — no Sentry in the client
// ---------------------------------------------------------------------------

describe("E — no client error-reporting SDK (Sentry) ships", () => {
  it("is not a dependency", () => {
    const pkg = JSON.parse(
      readFileSync(join(ROOT, "package.json"), "utf8"),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const names = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ];
    expect(names.filter((name) => /sentry/i.test(name))).toEqual([]);
  });

  it("is neither imported nor referenced anywhere in src (no SDK loader, no DSN)", () => {
    const offenders = ALL_SOURCE.filter((file) =>
      /sentry/i.test(readFileSync(file, "utf8")),
    ).map(rel);
    // The one permitted mention is this guard's own documentation.
    expect(offenders.filter((file) => !file.includes("security-boundaries"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// F — GTM only in the root document behind the route-aware flag
// ---------------------------------------------------------------------------

describe("F — GTM exists only in the root document, behind the route-aware flag", () => {
  it("the googletagmanager script is referenced only in src/routes/__root.tsx", () => {
    const offenders = ALL_SOURCE.filter(
      (file) =>
        /googletagmanager/i.test(readFileSync(file, "utf8")) &&
        rel(file) !== join("src", "routes", "__root.tsx"),
    ).map(rel);
    expect(offenders).toEqual([]);
  });

  it("in the root document the GTM <script> is guarded by `gtmEnabled &&`", () => {
    const sourceFile = parse(join(ROOT, "src", "routes", "__root.tsx"));
    let scriptNodes = 0;
    let guarded = 0;
    const ancestors = (node: ts.Node) => {
      const out: ts.Node[] = [];
      for (let p = node.parent; p; p = p.parent) {
        out.push(p);
      }
      return out;
    };
    const visit = (node: ts.Node) => {
      if (
        (ts.isStringLiteral(node) || ts.isJsxText(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        /googletagmanager/i.test(node.text)
      ) {
        scriptNodes += 1;
        const isGuarded = ancestors(node).some(
          (ancestor) =>
            ts.isBinaryExpression(ancestor) &&
            ancestor.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
            ts.isIdentifier(ancestor.left) &&
            ancestor.left.text === "gtmEnabled",
        );
        if (isGuarded) {
          guarded += 1;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    expect(scriptNodes).toBeGreaterThan(0);
    expect(guarded).toBe(scriptNodes);
  });

  it("the flag enables GTM for cloud `/` only (route-aware, mode-aware)", () => {
    const text = readFileSync(
      join(ROOT, "src", "server", "server-flags.ts"),
      "utf8",
    );
    expect(text).toContain('pathname === "/"');
    expect(text).toContain('.value === "cloud"');
    expect(text).toContain("isDigitalPath(pathname)");
  });
});

// ---------------------------------------------------------------------------
// G — no direct logging in request-handling modules
// ---------------------------------------------------------------------------

describe("G — request-handling server modules perform no direct logging", () => {
  const ALLOWED: Record<string, number> = {
    // The single boot line (active/inactive only — never a variable value).
    [join("src", "server", "billing", "billing-clock.ts")]: 1,
  };

  it("no console.* or process.stdout/stderr.write outside the allowlist", () => {
    const offenders: string[] = [];
    for (const file of SERVER_FILES) {
      const sourceFile = parse(file);
      let count = 0;
      const visit = (node: ts.Node) => {
        const callee = ts.isCallExpression(node) ? node.expression.getText() : "";
        if (
          /^console\.\w+$/.test(callee) ||
          /^process\.(stdout|stderr)\.write$/.test(callee)
        ) {
          count += 1;
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
      const allowed = ALLOWED[rel(file)] ?? 0;
      if (count > allowed) {
        offenders.push(`${rel(file)}: ${count} > ${allowed}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// H — no string-built SQL
// ---------------------------------------------------------------------------

describe("H — no string-built SQL (SPEC §Threats: Drizzle parameterization)", () => {
  // The only non-literal statement texts in the server surface: templates
  // that interpolate a MODULE CONSTANT (never request data) with every
  // value bound through a positional parameter.
  const CONSTANT_INTERPOLATIONS: Record<string, string[]> = {
    [join("src", "server", "auth", "rate-limit.ts")]: ["RATE_LIMIT_TABLE"],
    [join("src", "server", "auth", "register-checks.ts")]: ["columns"],
    [join("src", "server", "db", "database-check.ts")]: ["columns"],
  };

  it("no sql.raw and no String.raw", () => {
    const offenders: string[] = [];
    for (const file of SERVER_FILES) {
      const sourceFile = parse(file);
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "raw"
        ) {
          offenders.push(`${rel(file)}:${node.getStart()} ${node.expression.getText()}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    expect(offenders).toEqual([]);
  });

  it("every raw .query(statement) takes a literal or a constant-interpolated template", () => {
    const offenders: string[] = [];
    for (const file of SERVER_FILES) {
      const allowed = CONSTANT_INTERPOLATIONS[rel(file)] ?? [];
      const sourceFile = parse(file);
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "query"
        ) {
          const statement = node.arguments[0];
          const ok =
            !statement ||
            ts.isStringLiteral(statement) ||
            ts.isNoSubstitutionTemplateLiteral(statement) ||
            // An executor adapter forwarding its own parameter.
            (ts.isIdentifier(statement) && statement.text === "sql") ||
            (ts.isTemplateExpression(statement) &&
              statement.templateSpans.every(
                (span) =>
                  ts.isIdentifier(span.expression) &&
                  allowed.includes(span.expression.text),
              ));
          if (!ok) {
            offenders.push(
              `${rel(file)}:${statement.getStart()} dynamic SQL text in .query()`,
            );
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    expect(offenders).toEqual([]);
  });

  it("the allowlisted constant interpolations really are constants", () => {
    const rateLimit = readFileSync(
      join(ROOT, "src", "server", "auth", "rate-limit.ts"),
      "utf8",
    );
    expect(rateLimit).toContain('export const RATE_LIMIT_TABLE = "rate_limit";');
    for (const file of [
      join(ROOT, "src", "server", "auth", "register-checks.ts"),
      join(ROOT, "src", "server", "db", "database-check.ts"),
    ]) {
      // `columns` is derived from a module-constant table list with
      // positional parameters — never from a request.
      expect(readFileSync(file, "utf8")).toMatch(
        /const columns = \w+\.map\([\s\S]{0,120}to_regclass\(\$\$\{/,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// I — no client-supplied price / amount / currency / customer
// ---------------------------------------------------------------------------

describe("I — no server function accepts price, amount, currency or customer input (FR-28)", () => {
  const FORBIDDEN = [
    "price",
    "priceid",
    "amount",
    "unitamount",
    "currency",
    "customer",
    "customerid",
    "stripecustomer",
    "stripecustomerid",
    "stripesubscriptionid",
    "plan",
    "quantity",
  ];

  it("no validator type or payload allowlist names one", () => {
    const offenders: string[] = [];
    for (const file of SERVER_FILES) {
      const sourceFile = parse(file);
      const visit = (node: ts.Node) => {
        // `.validator((d: unknown) => d as { … })` — the cast-only
        // validator callback, which declares the accepted payload keys.
        const isValidatorCast =
          ts.isAsExpression(node) &&
          ts.isTypeLiteralNode(node.type) &&
          ts.isArrowFunction(node.parent) &&
          ts.isCallExpression(node.parent.parent) &&
          ts.isPropertyAccessExpression(node.parent.parent.expression) &&
          node.parent.parent.expression.name.text === "validator";
        if (isValidatorCast) {
          for (const member of node.type.members) {
            const name = member.getText().split(/[?:\s]/)[0] ?? "";
            if (FORBIDDEN.includes(name.toLowerCase())) {
              offenders.push(`${rel(file)}: validator field ${name}`);
            }
          }
        }
        // `payloadRejection(data, [ … ])` and siblings
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          GATE_CALLEES.has(node.expression.text)
        ) {
          const list = node.arguments[1];
          if (list && ts.isArrayLiteralExpression(list)) {
            for (const element of list.elements) {
              const name = ts.isStringLiteral(element)
                ? element.text
                : element.getText();
              if (FORBIDDEN.includes(name.toLowerCase())) {
                offenders.push(`${rel(file)}: payload field ${name}`);
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    expect(offenders).toEqual([]);
  });

  it("the offer's price id comes from the environment only (STRIPE_PRICE_ID)", () => {
    // FR-28: the server selects the price from configuration; a client never
    // supplies it. Every read of the variable is an environment read.
    const files = ALL_SOURCE.filter((file) =>
      readFileSync(file, "utf8").includes("STRIPE_PRICE_ID"),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const sourceFile = parse(file);
      const visit = (node: ts.Node) => {
        if (
          ts.isIdentifier(node) &&
          node.text === "STRIPE_PRICE_ID" &&
          ts.isPropertyAccessExpression(node.parent)
        ) {
          // `env.STRIPE_PRICE_ID` where `env` is a parameter defaulting
          // to process.env, or `process.env.STRIPE_PRICE_ID`.
          const object = node.parent.expression.getText();
          expect(["process.env", "env"], `${rel(file)}: ${node.parent.getText()}`).toContain(object);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
  });
});

// ---------------------------------------------------------------------------
// J — the RPC middleware ordering and the TR-14 route rules
// ---------------------------------------------------------------------------

describe("J — Nitro wiring: RPC security middleware first, TR-14 rules complete", () => {
  const config = readFileSync(join(ROOT, "vite.config.ts"), "utf8");

  it("the security middleware is registered before the digital gate, both as middleware", () => {
    // Indices INSIDE the serverHandlers array (the header comment mentions
    // both files long before the registration).
    const arrayStart = config.indexOf("const serverHandlers = [");
    const array = config.slice(arrayStart, config.indexOf("\n];", arrayStart));
    const security = array.indexOf("security-middleware.ts");
    const gate = array.indexOf("digital-gate-middleware.ts");
    expect(security).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(security);
    // Each registration object sits between a `{` and its handler file.
    const handlerBlock = (file: string) =>
      array.slice(array.lastIndexOf("{", array.indexOf(file)), array.indexOf(file));
    expect(handlerBlock("security-middleware.ts")).toContain("middleware: true");
    expect(handlerBlock("digital-gate-middleware.ts")).toContain("middleware: true");
  });

  it("ONE application-wide route rule carries the TR-14 set — the free page and unknown paths included", () => {
    // "The app MUST send" (SPEC TR-14). The measured #24–#29 build left
    // `/`, unknown paths, the RPC mount, the webhook and the health
    // endpoints without all three headers; per-route enumeration is what
    // let those gaps exist.
    expect(config).toContain('"/**": { headers: securityHeaders }');
    expect(config).toContain('"X-Content-Type-Options": "nosniff"');
    expect(config).toContain('"Referrer-Policy": "strict-origin-when-cross-origin"');
    expect(config).toContain('"X-Frame-Options": "DENY"');
    // No strict CSP was slipped in (a separate parity/security decision).
    expect(config).not.toMatch(/Content-Security-Policy/i);
  });

  it("the /marketing/** withdrawal documents keep their stricter no-store + no-referrer rule", () => {
    // The token arrives in a query/form value no cache or referrer may
    // retain; the app-wide rule must not have replaced the specific one.
    const start = config.indexOf('"/marketing/**": {');
    expect(start).toBeGreaterThan(0);
    const block = config.slice(start, config.indexOf("},", start));
    expect(block).toContain('"Cache-Control": "no-store"');
    expect(block).toContain('"Referrer-Policy": "no-referrer"');
    expect(block).toContain('"X-Content-Type-Options": "nosniff"');
    expect(block).toContain('"X-Frame-Options": "DENY"');
  });
});

// ---------------------------------------------------------------------------
// K — navigation sinks
// ---------------------------------------------------------------------------

describe("K — every navigation sink is a local path or passes safeReturnPath", () => {
  function sinks(file: string): Array<{ text: string; argument: ts.Expression }> {
    const sourceFile = parse(file);
    const out: Array<{ text: string; argument: ts.Expression }> = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        /^(window\.)?location\.(assign|replace)$/.test(node.expression.getText())
      ) {
        const argument = node.arguments[0];
        if (argument) {
          out.push({ text: node.getText(), argument });
        }
      }
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        /^(window\.)?location\.href$/.test(node.left.getText())
      ) {
        out.push({ text: node.getText(), argument: node.right });
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return out;
  }

  function isLocalSink(argument: ts.Expression): boolean {
    if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) {
      return argument.text.startsWith("/") && !argument.text.startsWith("//");
    }
    if (
      ts.isCallExpression(argument) &&
      ts.isIdentifier(argument.expression) &&
      argument.expression.text === "safeReturnPath"
    ) {
      return true;
    }
    if (ts.isTemplateExpression(argument)) {
      const head = argument.head.text;
      return head.startsWith("/") && !head.startsWith("//") && !head.includes("\\");
    }
    if (ts.isConditionalExpression(argument)) {
      return isLocalSink(argument.whenTrue) && isLocalSink(argument.whenFalse);
    }
    // Anything else (a variable, a concatenation) is not provably local.
    return false;
  }

  it("window.location sinks take a local literal, a local template or safeReturnPath(...)", () => {
    const offenders: string[] = [];
    let sinkCount = 0;
    for (const file of ROUTE_FILES) {
      for (const sink of sinks(file)) {
        sinkCount += 1;
        if (!isLocalSink(sink.argument)) {
          offenders.push(`${rel(file)}: ${sink.text}`);
        }
      }
    }
    expect(sinkCount).toBeGreaterThanOrEqual(9);
    expect(offenders).toEqual([]);
  });

  it("the search-parameter `return` reaches a navigation sink only through safeReturnPath", () => {
    // Any template that embeds the unvalidated search parameter must keep it
    // inside encodeURIComponent(...) (a query value, never the path).
    const offenders: string[] = [];
    for (const file of ROUTE_FILES) {
      const sourceFile = parse(file);
      const visit = (node: ts.Node) => {
        if (ts.isTemplateExpression(node) && node.head.text.includes("return=")) {
          for (const span of node.templateSpans) {
            const expression = span.expression;
            const encoded =
              ts.isCallExpression(expression) &&
              ts.isIdentifier(expression.expression) &&
              expression.expression.text === "encodeURIComponent";
            if (!encoded) {
              offenders.push(`${rel(file)}: \`${node.getText()}\``);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    expect(offenders).toEqual([]);
  });
});
