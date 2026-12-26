/**
 * Generates the Coraza allowlist for the Grimmory version pinned in
 * apps/grimmory/docker-compose.yml from that release's OpenAPI document.
 *
 *   bun scripts/grimmory-waf/generate.ts           write the rules
 *   bun scripts/grimmory-waf/generate.ts --check   fail if the committed rules are stale
 *
 * Needs a Java runtime (11+) for OAShield. The OpenAPI document is treated as
 * untrusted input: only an allowlisted subset of SecLang can reach the output.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { ARG_NAME_OVERRIDES, MULTI_SEGMENT_PATHS, QUERY_PARAM_OVERRIDES, SCHEMA_OVERRIDES } from "./overrides";

const OASHIELD_VERSION = "0.2.0";
const OASHIELD_SHA256 = "e2cbddb7867b95a6f1d4e3c3b3939a047e09f2334fe346cf75bc4ad7bc2164e3";

const ROOT = path.resolve(import.meta.dir, "../..");
const APP_DIR = path.join(ROOT, "apps/grimmory");
const CONF_FILE = path.join(APP_DIR, "coraza/grimmory-coraza.conf");
// Rejects malformed JSON, which Coraza does not report through REQBODY_ERROR.
// OAShield's own schema.json is not used: it only lists definitions, so it
// accepts any JSON, and Coraza 3.8 refuses to load its draft-07 syntax.
const SCHEMA_RULE_PATH = "/opt/coraza/rules.d/grimmory-schema.json";

const FIRST_RULE_ID = 4210001;
const METHODS = ["get", "put", "post", "delete", "patch", "options", "head"];

type Json = any;

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

const fail = (message: string): never => {
  throw new Error(message);
};

const download = async (url: string) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) fail(`GET ${url} returned ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
};

export const readGrimmoryVersion = (compose: string) => {
  const match = compose.match(/^\s*image:\s*grimmory\/grimmory:(v\d+\.\d+\.\d+)(?:@sha256:[0-9a-f]{64})?\s*$/m);
  return match?.[1] ?? fail("No pinned grimmory/grimmory:vX.Y.Z image found in docker-compose.yml");
};

const getOashield = async () => {
  const cacheDir = path.join(homedir(), ".cache/ladral-appstore");
  const jar = path.join(cacheDir, `oashield-cli-${OASHIELD_VERSION}.jar`);
  const cached = await readFile(jar).catch(() => null);
  if (cached && sha256(cached) === OASHIELD_SHA256) return jar;

  const data = await download(
    `https://github.com/cognitivegears/oashield/releases/download/v${OASHIELD_VERSION}/oashield-cli.jar`,
  );
  if (sha256(data) !== OASHIELD_SHA256) fail("oashield-cli.jar does not match the pinned SHA-256");
  await mkdir(cacheDir, { recursive: true });
  await writeFile(jar, data);
  return jar;
};

// --- OpenAPI document -------------------------------------------------------

type Operation = {
  method: string;
  path: string;
  op: Json;
  arrayParams: Set<string>;
  /** OAShield's camel-cased name -> name on the wire */
  wireNames: Map<string, string>;
  /** Regexes for JSON names below properties the document leaves untyped */
  freeFormNames: string[];
  multipart: boolean;
};

const camelCase = (name: string) => name.replace(/[-_]+(\w)/g, (_, c: string) => c.toUpperCase());

/** Finds untyped values (`{}`, bare objects, root maps), for which OAShield allows no nested names. */
const findFreeForm = (schema: Json, resolve: (s: Json) => Json, name = "json", depth = 0): string[] => {
  const s = resolve(schema) ?? {};
  // OAShield flattens five levels as well
  if (depth > 5) return [];
  if (s.properties) {
    return Object.entries<Json>(s.properties).flatMap(([key, value]) =>
      findFreeForm(value, resolve, `${name}\\.${key.replace(/[^\w]/g, "\\$&")}`, depth + 1),
    );
  }
  if (s.items) return findFreeForm(s.items, resolve, `${name}\\.\\d{1,9}`, depth + 1);
  if (s.oneOf || s.anyOf || s.allOf || s.enum) return [];
  const types = [s.type].flat();
  return types.includes("object") || s.type === undefined ? [`${name}\\..{1,256}`] : [];
};

/** Corrects the document in place and returns its operations. */
export const patchSpec = (spec: Json): Operation[] => {
  const resolve = (schema: Json): Json =>
    schema?.$ref ? resolve(spec.components.schemas[schema.$ref.split("/").pop()]) : schema;

  for (const [name, properties] of Object.entries(SCHEMA_OVERRIDES)) {
    const schema = spec.components.schemas[name];
    if (!schema?.properties) fail(`Schema override matches no schema anymore: ${name}`);
    schema.properties = { ...properties, ...schema.properties };
  }

  const operations: Operation[] = [];

  for (const [route, item] of Object.entries<Json>(spec.paths)) {
    // Spring wildcards: the Kobo and Komga catch-alls and Komga stubs. A regex for
    // them would allow any path below the prefix, so they stay denied.
    if (route.includes("*")) {
      delete spec.paths[route];
      continue;
    }

    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      op.parameters ??= [];

      // springdoc emits Spring's bound objects (Pageable, ...) as one object-typed
      // parameter; on the wire they are separate parameters.
      op.parameters = op.parameters.flatMap((param: Json) => {
        const schema = resolve(param.schema);
        if (param.in !== "query" || !schema?.properties) return [param];
        return Object.entries<Json>(schema.properties).map(([name, property]) => ({
          name,
          in: "query",
          required: false,
          schema: property,
        }));
      });

      // Undeclared path parameters make OAShield emit broken or missing patterns.
      for (const [, name] of route.matchAll(/\{(\w+)\}/g)) {
        if (!op.parameters.some((p: Json) => p.in === "path" && p.name === name)) {
          op.parameters.push({ name, in: "path", required: true, schema: { type: "string" } });
        }
      }

      // File parts show up in FILES, not ARGS, so a rule requiring them as an
      // argument would reject every upload. Some uploads are also declared as JSON.
      let multipart = false;
      const content = op.requestBody?.content;
      for (const [mediaType, media] of Object.entries<Json>(content ?? {})) {
        const schema = resolve(media.schema);
        const files = Object.entries<Json>(schema?.properties ?? {}).filter(([, p]) => p.format === "binary");
        if (files.length === 0) continue;
        multipart = true;
        const properties = Object.fromEntries(Object.entries<Json>(schema.properties).filter(([, p]) => p.format !== "binary"));
        const names = files.map(([name]) => name);
        delete content[mediaType];
        content["multipart/form-data"] = {
          schema: { ...schema, properties, required: (schema.required ?? []).filter((r: string) => !names.includes(r)) },
        };
      }

      const arrayParams = new Set<string>(
        op.parameters
          .filter((p: Json) => p.in === "query" && [resolve(p.schema)?.type].flat().includes("array"))
          .map((p: Json) => p.name),
      );
      operations.push({ method: method.toUpperCase(), path: route, op, arrayParams, wireNames: new Map(), freeFormNames: [], multipart });
    }
  }

  for (const { method, path: route, reason } of ARG_NAME_OVERRIDES) {
    if (!operations.some((o) => o.method === method && route.test(o.path))) fail(`Override matches no operation anymore: ${reason}`);
  }
  for (const route of MULTI_SEGMENT_PATHS) {
    if (!operations.some((o) => o.path === route)) fail(`Override matches no operation anymore: ${route}`);
  }
  for (const override of QUERY_PARAM_OVERRIDES) {
    const targets = operations.filter((o) => o.method === override.method.toUpperCase() && override.path.test(o.path));
    if (targets.length === 0) fail(`Override matches no operation anymore: ${override.reason}`);
    for (const { op } of targets) {
      for (const [name, schema] of Object.entries(override.params)) {
        if (op.parameters.some((p: Json) => p.in === "query" && p.name === name)) continue;
        op.parameters.push({ name, in: "query", required: false, schema });
      }
    }
  }

  for (const { op, wireNames, freeFormNames } of operations) {
    const json = op.requestBody?.content?.["application/json"];
    if (json) freeFormNames.push(...findFreeForm(json.schema, resolve));

    const names = op.parameters.filter((p: Json) => p.in === "query").map((p: Json) => p.name);
    for (const [mediaType, media] of Object.entries<Json>(op.requestBody?.content ?? {})) {
      if (mediaType !== "application/json") names.push(...Object.keys(resolve(media.schema)?.properties ?? {}));
    }
    for (const name of names) wireNames.set(camelCase(name), name);
  }

  return operations;
};

// --- SecLang ----------------------------------------------------------------

const RULE = /^SecRule (\S+) "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)"$/;
const ACTION = /^SecAction "((?:[^"\\]|\\.)*)"$/;
const MARKER = /^SecMarker [A-Za-z0-9_]+$/;
const VARIABLE = /^&?(?:ARGS|ARGS_GET|ARGS_POST|ARGS_NAMES|REQUEST_HEADERS|REQUEST_COOKIES|REQUEST_FILENAME|REQUEST_METHOD|REQUEST_BODY|REQBODY_ERROR)(?::\S+)?$/;
const OPERATOR = /^(?:!?@rx .*|!?@within [A-Z ]+|!?@(?:eq|gt|lt) -?[0-9.]+)$/;
const ALLOWED_ACTION =
  /^(?:id:\d+|phase:[12]|pass|deny|status:403|log|nolog|auditlog|chain|t:(?:none|length|urlDecodeUni|normalizePath|lowercase)|allow:request|skipAfter:[A-Za-z0-9_]+|msg:'[^'\\]*'|ctl:requestBodyProcessor=(?:JSON|XML))$/;

const splitActions = (actions: string) => actions.match(/(?:'[^']*'|[^,'])+/g) ?? [];

/**
 * Spec content ends up inside directives. Refuse anything outside the small set
 * this generator needs, e.g. SecRuleEngine, Include, exec or ctl:ruleEngine.
 */
export const assertSafe = (line: string) => {
  const bad = (): never => fail(`Refusing to emit unexpected directive: ${line.slice(0, 300)}`);
  if (/[\r\n]|\\$/.test(line)) bad();
  if (line === "" || line.startsWith("# ") || MARKER.test(line)) return;
  const rule = line.match(RULE);
  const action = line.match(ACTION);
  if (!rule && !action) bad();
  if (rule) {
    if (!VARIABLE.test(rule[1]!)) bad();
    if (!OPERATOR.test(rule[2]!) && rule[2] !== `@validateSchema ${SCHEMA_RULE_PATH}`) bad();
  }
  if (!splitActions(rule ? rule[3]! : action![1]!).every((a) => ALLOWED_ACTION.test(a))) bad();
};

const FLOAT = String.raw`-?([0-9]{1,15}(\.[0-9]{1,15})?|\.[0-9]{1,15})`;
// Doubles serialize with up to 17 significant digits and may use an exponent.
const FLOAT_FIXED = String.raw`-?(?:[0-9]{1,20}(?:\.[0-9]{1,20})?|\.[0-9]{1,20})(?:[eE][+-]?[0-9]{1,3})?`;

/** Fixes one rule. May return additional rules. */
const rewriteRule = (line: string, operation: Operation, required: Set<string>): string[] => {
  const match = line.match(RULE);
  if (!match) return [line];
  let [, variable, operator, actions] = match as unknown as [string, string, string, string];
  const extra: string[] = [];

  if (variable === "REQUEST_FILENAME" && MULTI_SEGMENT_PATHS.includes(operation.path)) {
    operator = operator.replace(/\(\?:\[\^\/\]\+\)\$$/, ".+$");
  }
  // Spring serves HEAD through GET handlers.
  if (variable === "REQUEST_METHOD") operator = operator.replace("@within GET", "@within GET HEAD");

  if (variable === "ARGS_NAMES") {
    for (const name of operation.freeFormNames) operator = operator.replace(/\)\$$/, () => `|${name})$`);
    for (const { method, path: route, pattern } of ARG_NAME_OVERRIDES) {
      if (operation.method !== method || !route.test(operation.path)) continue;
      operator = operator.replace(/\)\$$/, () => `|${pattern})$`);
    }
  }

  variable = variable.replace(/^(&?ARGS_(?:GET|POST):)(\w+)$/, (whole, prefix, name) => {
    const wireName = operation.wireNames.get(name) ?? fail(`Unknown parameter ${name} in ${operation.method} ${operation.path}`);
    return prefix + wireName;
  });

  const target = variable.match(/^ARGS(?:_GET|_POST)?:(.+)$/)?.[1];
  if (target && operator.startsWith("!@rx ")) {
    let rx = operator.slice(5);
    // Patterns copied from the spec may be unanchored and would match substrings.
    if (!rx.startsWith("^") || !rx.endsWith("$")) rx = `^(?:${rx})$`;
    rx = rx.replace("[0-9]{1,19}", "-?[0-9]{1,19}").replace(FLOAT, FLOAT_FIXED);
    // No minLength in the spec means empty strings are valid.
    rx = rx.replace(/^\^\.\+\$$/, "^.*$");

    // Go caps repetition at 1000. Enforce longer limits on the byte length instead
    // (at most 3 bytes per UTF-16 unit, so valid text is never rejected).
    rx = rx.replace(/\{(\d+),(\d+)\}/g, (whole, min, max) => {
      if (Number(max) <= 1000) return whole;
      if (Number(max) < 2 ** 31 - 1) {
        extra.push(`SecRule ${variable} "@gt ${Number(max) * 3}" "${actions.replace("phase:2,", "phase:2,t:none,t:length,")}"`);
      }
      return `{${min},}`;
    });

    if (operation.arrayParams.has(target) && !/^\^\.[*+]\$$/.test(rx)) {
      const item = rx.slice(1, -1);
      rx = `^(?:${item})(?:,(?:${item}))*$`;
    }
    // JSON null and "" both arrive as an empty value; Jackson accepts null for
    // every property that is not explicitly required.
    if (/^\/?\^?(?:\(\?i\))?json/.test(target) && !required.has(target) && rx !== "^.*$") {
      rx = `^(?:${rx.slice(1, -1)})?$`;
    }
    operator = `!@rx ${rx}`;
  } else if (target && operator === "@lt 1" && !required.has(target) && !variable.startsWith("&")) {
    // Same, but numeric operators read an empty value as 0.
    operator = String.raw`!@rx ^(?:0*[1-9][0-9]*(?:\.[0-9]+)?)?$`;
  }

  // Multipart text fields and query parameters are merged by Spring.
  if (operation.multipart) variable = variable.replace(/ARGS_(?:GET|POST):/, "ARGS:");

  return [`SecRule ${variable} "${operator}" "${actions}"`, ...extra];
};

type Block = { operation: Operation; lines: string[] };

/** Turns OAShield's per-tag files into blocks, one per operation. */
export const parseBlocks = (source: string, operations: Operation[]): Block[] => {
  const blocks: Block[] = [];
  const parts = source.split(/^# (\w+): ([A-Z]+) (\/\S*)$/m);
  for (let i = 1; i < parts.length; i += 4) {
    const [, method, route, body] = parts.slice(i, i + 4) as [string, string, string, string];
    const operation =
      operations.find((o) => o.method === method && o.path === route) ?? fail(`Unknown operation ${method} ${route}`);
    const lines = body.split("\n").filter((l) => l.trim() !== "" && !l.startsWith("#"));

    const required = new Set<string>();
    for (const line of lines) {
      const name = line.match(/^SecRule &ARGS(?:_GET|_POST)?:(\S+) "@eq 0" "id:/)?.[1];
      if (name) required.add(name);
    }
    blocks.push({ operation, lines: lines.flatMap((l) => rewriteRule(l, operation, required)) });
  }

  const seen = new Set(blocks.map((b) => `${b.operation.method} ${b.operation.path}`));
  for (const o of operations) {
    if (!seen.has(`${o.method} ${o.path}`)) fail(`OAShield emitted no rules for ${o.method} ${o.path}`);
  }
  return blocks;
};

/** Literal segments before parameters, like Spring, so /books/ids wins over /books/{id}. */
const compareRoutes = (a: Operation, b: Operation) => {
  const key = (o: Operation) => o.path.replace(/\{[^}]+\}/g, "\u{10FFFF}") + "\0" + o.method;
  return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
};

export const renderConf = (blocks: Block[], header: string[]) => {
  let id = FIRST_RULE_ID;
  const out = [
    ...header,
    "",
    '# Body parsing happens between phase 1 and 2, so the processor is selected in phase 1.',
    'SecRule REQUEST_HEADERS:Content-Type "@rx (?i)^application/(?:[a-z0-9.+-]+\\+)?json" "id:0,phase:1,pass,nolog,ctl:requestBodyProcessor=JSON"',
  ];

  for (const { operation, lines } of [...blocks].sort((a, b) => compareRoutes(a.operation, b.operation))) {
    out.push("", `# ${operation.method} ${operation.path}`, ...lines);
  }

  // The path is decoded and normalized first; otherwise /%61pi/... or //api/...
  // would reach the backend as an API call without passing the allowlist.
  const PATH = "t:none,t:urlDecodeUni,t:normalizePath,t:lowercase";
  out.push(
    "",
    "# Default deny for everything else below the API prefixes",
    "SecMarker FAILED_API_CHECKS",
    `SecRule REQUEST_FILENAME "@rx ^/*(?:api|komga)(?:[/;]|$)" "id:0,phase:2,${PATH},deny,status:403,log,auditlog,msg:'Unknown API endpoint'"`,
    "",
    "# The rest is the web client and its WebSocket, which only need GET and HEAD",
    `SecRule REQUEST_METHOD "!@rx ^(?:GET|HEAD)$" "id:0,phase:2,t:none,deny,status:403,log,auditlog,msg:'Method not allowed outside the API'"`,
  );

  const rendered = out.map((line) =>
    line.startsWith("#") ? line : line.replace(/\bid:\d+/, () => `id:${id++}`).replace(",block,", ",deny,status:403,"),
  );
  rendered.forEach(assertSafe);
  return rendered.join("\n") + "\n";
};

// --- main -------------------------------------------------------------------

const main = async () => {
  const check = process.argv.includes("--check");
  const version = readGrimmoryVersion(await readFile(path.join(APP_DIR, "docker-compose.yml"), "utf-8"));
  const specUrl = `https://github.com/grimmory-tools/grimmory/releases/download/${version}/openapi.json`;
  const [jar, rawSpec] = await Promise.all([getOashield(), download(specUrl)]);

  const spec = JSON.parse(new TextDecoder().decode(rawSpec));
  const operations = patchSpec(spec);

  const work = await mkdtemp(path.join(tmpdir(), "grimmory-waf-"));
  try {
    const specFile = path.join(work, "openapi.json");
    const outDir = path.join(work, "out");
    await writeFile(specFile, JSON.stringify(spec));

    const properties = [
      "engineFlavor=coraza",
      "includeEngineConfig=false",
      `schemaRulePath=${SCHEMA_RULE_PATH}`,
      "basePath=",
    ].join(",");
    const proc = Bun.spawnSync(
      ["java", "-cp", jar, "org.openapitools.codegen.OpenAPIGenerator", "generate", "-g", "modsecurity3", "-i", specFile, "-o", outDir, "--additional-properties", properties],
      { cwd: work, stdout: "pipe", stderr: "pipe" },
    );
    if (proc.exitCode !== 0) {
      fail(`OAShield failed:\n${(proc.stdout.toString() + proc.stderr.toString()).slice(-4000)}`);
    }

    const files = (await readdir(outDir)).filter((f) => f.endsWith("Api.conf")).sort();
    const sources = await Promise.all(files.map((f) => readFile(path.join(outDir, f), "utf-8")));

    const conf = renderConf(parseBlocks(sources.join("\n"), operations), [
      "# Generated by scripts/grimmory-waf/generate.ts. Do not edit.",
      `# Grimmory: ${version}`,
      `# openapi.json SHA-256: ${sha256(rawSpec)}`,
      `# OAShield: ${OASHIELD_VERSION}`,
    ]);

    if (check) {
      if ((await readFile(CONF_FILE, "utf-8").catch(() => "")) !== conf) {
        fail(`WAF rules are stale for Grimmory ${version}. Run: bun scripts/grimmory-waf/generate.ts`);
      }
      console.log(`WAF rules are up to date for Grimmory ${version}`);
      return;
    }

    await writeFile(CONF_FILE, conf);
    console.log(`Generated WAF rules for Grimmory ${version}: ${operations.length} operations`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};

if (import.meta.main) {
  await main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
