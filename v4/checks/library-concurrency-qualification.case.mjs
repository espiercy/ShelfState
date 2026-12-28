import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { createApplicationSessions } from "../backend/auth/application-session.mjs";
import { createLibraryHandler } from "../backend/http/library-handlers.mjs";
import { createIdentityAccountRepository } from "../backend/persistence/identity-account-repository.mjs";
import { createLibraryRepository } from "../backend/persistence/library-repository.mjs";
import { createSessionAuthRepository } from "../backend/persistence/session-auth-repository.mjs";
import {
  LIBRARY_CONTRACT_VERSION, LIBRARY_CONTROL_KEY, LIBRARY_ITEM_TYPES,
  libraryBookKey, libraryBookshelfKey, libraryGenerationKey,
} from "../contracts/library-persistence.mjs";
import { APPLICATION_ORIGIN } from "../contracts/oauth.mjs";
import {
  assertSanitizedErrorResponse,
  auditLibraryInvariants,
  cleanQualificationFixtures,
  createDynamoQualificationPort,
  createHttpQualificationClient,
  createMetricsCollector,
  createSeededGenerator,
  DEFAULT_TABLES,
  DIRECT_API_ORIGIN,
  parseCliArgs,
  planRepeatFixtures,
  runQualificationRepeat,
  runQualificationSuite,
  sanitizeOwnerPlan,
  SCENARIO_IDS,
  sumCapacity,
  verifyKeysUnused,
} from "../scripts/qualify-library-concurrency.mjs";
import { createMemoryPort } from "./support/persistence-memory.mjs";

function createHarnessTestEnvironment({
  delayMs = 0,
  serializeWrites = false,
  baseTimestamp = "2026-12-28T12:00:00.000Z",
} = {}) {
  const memory = createMemoryPort();
  const metrics = createMetricsCollector();
  const compoundKey = (tableName, pk, sk) => tableName + "\u0000" + pk + (sk === undefined ? "" : "\u0000" + sk);
  let reqSeq = 0;
  let writeTail = Promise.resolve();

  async function runOne(operation, input, hooks = {}) {
    const dispatchedAt = performance.now();
    hooks.onDispatch?.(dispatchedAt);
    if (delayMs > 0 && (operation === "TransactWriteItems" || operation === "UpdateItem")) {
      await delay(delayMs);
    }
    reqSeq += 1;
    const requestId = `mem-req-${reqSeq}`;
    try {
      let response;
      if (operation === "Query" && input.KeyConditionExpression === "#pk = :pk") {
        const pk = input.ExpressionAttributeValues[":pk"];
        const partition = compoundKey(input.TableName, pk);
        const matches = [...memory.items.entries()]
          .filter(([key]) => key.startsWith(partition + "\u0000"))
          .map(([, row]) => structuredClone(row))
          .sort((a, b) => (a.sk < b.sk ? -1 : 1));
        response = { Items: matches, ConsumedCapacity: { ReadCapacityUnits: 1 } };
      } else if (operation === "DeleteItem" && input.ConditionExpression?.includes("#f0 = :v0")) {
        const key = compoundKey(input.TableName, input.Key.pk, input.Key.sk);
        const existing = memory.items.get(key);
        if (!existing) {
          throw Object.assign(new Error("condition failed"), { name: "ConditionalCheckFailedException" });
        }
        const names = input.ExpressionAttributeNames;
        const values = input.ExpressionAttributeValues;
        for (let i = 0; Object.hasOwn(names, `#f${i}`); i += 1) {
          if (!isDeepStrictEqual(existing[names[`#f${i}`]], values[`:v${i}`])) {
            throw Object.assign(new Error("condition failed"), { name: "ConditionalCheckFailedException" });
          }
        }
        memory.items.delete(key);
        response = { ConsumedCapacity: { WriteCapacityUnits: 1 } };
      } else {
        response = await memory.execute(operation, input);
        response = {
          ...response,
          ConsumedCapacity: operation.startsWith("Get") || operation === "Query"
            ? { ReadCapacityUnits: 1 }
            : { WriteCapacityUnits: operation === "TransactWriteItems" ? 4 : 1 },
        };
      }
      const settledAt = performance.now();
      const rcu = Number(response.ConsumedCapacity?.ReadCapacityUnits ?? 0);
      const wcu = Number(response.ConsumedCapacity?.WriteCapacityUnits ?? 0);
      metrics.recordDynamo({ operation, latencyMs: settledAt - dispatchedAt, rcu, wcu, requestId });
      hooks.onSettle?.({ dispatchedAt, settledAt, requestId, rcu, wcu });
      return response;
    } catch (error) {
      const settledAt = performance.now();
      const reasons = error.CancellationReasons?.map(r => r.Code) ?? [];
      metrics.recordDynamo({
        operation, latencyMs: settledAt - dispatchedAt, rcu: 0, wcu: 0, requestId,
        errorName: error.name, reasons,
      });
      hooks.onSettle?.({ dispatchedAt, settledAt, requestId, errorName: error.name, reasons });
      throw error;
    }
  }

  function execute(operation, input, hooks = {}) {
    if (!serializeWrites || (operation !== "TransactWriteItems" && operation !== "UpdateItem")) {
      return runOne(operation, input, hooks);
    }
    const next = writeTail.then(() => runOne(operation, input, hooks), () => runOne(operation, input, hooks));
    writeTail = next.then(() => delay(2), () => delay(2));
    return next;
  }

  const fixedNow = () => new Date(Date.parse(baseTimestamp) + 10_000);
  const accounts = createIdentityAccountRepository({ execute, tableName: DEFAULT_TABLES.account });
  const sessions = createSessionAuthRepository({ execute, tableName: DEFAULT_TABLES.session });
  const applicationSessions = createApplicationSessions({ sessions, accounts, now: fixedNow });
  const library = createLibraryRepository({
    execute,
    tableName: DEFAULT_TABLES.library,
    cursorKey: Buffer.alloc(32, 77),
    now: fixedNow,
  });
  const handler = createLibraryHandler({ library, applicationSessions });

  async function transport(url, options) {
    const parsed = new URL(url);
    assert.ok(
      parsed.origin === APPLICATION_ORIGIN || parsed.origin === DIRECT_API_ORIGIN,
      `Unexpected HTTP origin: ${parsed.origin}`,
    );
    const headers = Object.fromEntries(
      Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const cookies = headers.cookie ? [headers.cookie] : [];
    const path = parsed.pathname;
    let routeKey;
    const pathParameters = {};
    if (path === "/api/v1/library") routeKey = `${options.method} /api/v1/library`;
    else if (path === "/api/v1/books") routeKey = `${options.method} /api/v1/books`;
    else if (path.startsWith("/api/v1/books/")) {
      routeKey = `${options.method} /api/v1/books/{bookId}`;
      pathParameters.bookId = path.slice("/api/v1/books/".length);
    } else if (path === "/api/v1/bookshelves") routeKey = `${options.method} /api/v1/bookshelves`;
    else if (path.startsWith("/api/v1/bookshelves/") && path.endsWith("/delete")) {
      routeKey = `${options.method} /api/v1/bookshelves/{bookshelfId}/delete`;
      pathParameters.bookshelfId = path.slice("/api/v1/bookshelves/".length, -"/delete".length);
    } else if (path.startsWith("/api/v1/bookshelves/")) {
      routeKey = `${options.method} /api/v1/bookshelves/{bookshelfId}`;
      pathParameters.bookshelfId = path.slice("/api/v1/bookshelves/".length);
    }
    const event = {
      version: "2.0",
      routeKey,
      rawPath: path,
      rawQueryString: parsed.search.startsWith("?") ? parsed.search.slice(1) : "",
      headers,
      cookies,
      pathParameters,
      body: options.body,
      isBase64Encoded: false,
      requestContext: { http: { method: options.method, path } },
    };
    const res = await handler(event);
    const resHeaders = new Map(Object.entries(res.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      status: res.statusCode,
      headers: { get: name => resHeaders.get(name.toLowerCase()) ?? null },
      text: async () => res.body ?? "",
    };
  }

  const http = createHttpQualificationClient({
    minSpacingMs: 0,
    preRacePauseMs: 0,
    transport,
    metrics,
  });

  return { memory, metrics, execute, http };
}

test("seeded generator and owner plan are deterministic and sanitize secrets", () => {
  const g1 = createSeededGenerator("seed-alpha");
  const g2 = createSeededGenerator("seed-alpha");
  assert.equal(g1.uuid("a"), g2.uuid("a"));
  assert.match(g1.uuid("b"), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  const p1 = planRepeatFixtures({ seed: "seed-alpha", repeatIndex: 0, createdAt: "2026-12-28T12:00:00.000Z" });
  const p2 = planRepeatFixtures({ seed: "seed-alpha", repeatIndex: 0, createdAt: "2026-12-28T12:00:00.000Z" });
  const p3 = planRepeatFixtures({ seed: "seed-alpha", repeatIndex: 1, createdAt: "2026-12-28T12:00:00.000Z" });
  assert.deepEqual(sanitizeOwnerPlan(p1), sanitizeOwnerPlan(p2));
  assert.notEqual(p1.owners[0].userId, p3.owners[0].userId);

  const sanitizedText = JSON.stringify(sanitizeOwnerPlan(p1));
  assert.equal(sanitizedText.includes(p1.owners[0].sessionIdentifier), false);
  assert.equal(sanitizedText.includes(p1.owners[0].csrfToken), false);
  assert.equal(sanitizedText.includes(p1.owners[0].cookieHeader), false);
});

test("full 11-scenario WP-022 qualification suite passes repeatedly with overlap, metrics, and zero residual rows", async () => {
  const baseTimestamp = "2026-12-28T12:00:00.000Z";
  const env = createHarnessTestEnvironment({ delayMs: 6, baseTimestamp });
  const journal = [];
  const suite = await runQualificationSuite({
    execute: env.execute,
    http: env.http,
    tables: DEFAULT_TABLES,
    seed: "offline-wp022",
    repeats: 2,
    baseTimestamp,
    record: entry => journal.push(entry),
    requireRealOverlap: true,
  });

  assert.equal(suite.result, "PASS");
  assert.equal(suite.repeats, 2);
  assert.equal(suite.scenarioCount, 11);
  for (const rep of suite.repeatsSummary) {
    assert.equal(rep.result, "PASS");
    assert.deepEqual(Object.keys(rep.scenarios).sort(), [...SCENARIO_IDS].sort());
    for (const id of SCENARIO_IDS) {
      assert.equal(rep.scenarios[id].status, "PASS", `Expected ${id} to PASS`);
    }
    assert.equal(rep.scenarios.S01_parallel_write_read_matrix.overlap, true);
    assert.equal(rep.scenarios.S04_duplicate_retry_lost_response.lostResponseInjected, true);
    assert.equal(rep.scenarios.S05_lease_expiry_takeover.overlap, true);
    assert.equal(rep.scenarios.S06_stale_worker_activation.overlap, true);
    assert.equal(rep.scenarios.S06_stale_worker_activation.lostResponseInjected, true);
    assert.equal(rep.scenarios.S08_shelf_name_race.overlap, true);
    assert.equal(rep.scenarios.S09_structural_delete_race.overlap, true);
    assert.equal(rep.scenarios.S11_coherent_pagination_during_activation.midReadActivationInjected, true);
  }

  const summary = env.metrics.summarize();
  assert.ok(summary.dynamo.totalOperations > 100);
  assert.ok(summary.dynamo.totalRcu > 0);
  assert.ok(summary.dynamo.totalWcu > 0);
  assert.ok(summary.http.totalRequests > 20);
  assert.equal(env.memory.items.size, 0, "Expected zero remaining rows after conditional exact-key cleanup");
  assert.equal(journal.filter(e => e.event === "repeat-cleanup" && e.allAbsentVerified).length, 2);
});

test("overlap detector flags PARTIAL when competing DynamoDB transactions do not overlap", async () => {
  const baseTimestamp = "2026-12-28T12:00:00.000Z";
  const env = createHarnessTestEnvironment({ delayMs: 2, serializeWrites: true, baseTimestamp });
  const plan = planRepeatFixtures({ seed: "no-overlap-seed", repeatIndex: 0, createdAt: baseTimestamp });
  const result = await runQualificationRepeat({
    execute: env.execute,
    http: env.http,
    tables: DEFAULT_TABLES,
    plan,
    requireRealOverlap: true,
  });
  assert.equal(result.result, "PARTIAL");
  assert.equal(result.scenarios.S01_parallel_write_read_matrix.status, "PARTIAL");
  assert.equal(env.memory.items.size, 0);
});

test("cleanup refuses unexpected rows and preflight refuses already-occupied keys", async () => {
  const baseTimestamp = "2026-12-28T12:00:00.000Z";
  const env = createHarnessTestEnvironment({ baseTimestamp });
  const plan = planRepeatFixtures({ seed: "refusal-seed", repeatIndex: 0, createdAt: baseTimestamp });
  const ownerSpecs = sanitizeOwnerPlan(plan).owners;

  // Seed a foreign session record at the planned session key with a different userId & subject hash!
  const foreignSession = {
    ...plan.owners[0].session,
    userId: "00000000-0000-4000-8000-ffffffffffff",
    cognitoSubjectHash: "f".repeat(64),
  };
  await env.execute("PutItem", {
    TableName: DEFAULT_TABLES.session,
    Item: foreignSession,
    ConditionExpression: "attribute_not_exists(#pk)",
    ExpressionAttributeNames: { "#pk": "pk" },
  });

  await assert.rejects(
    verifyKeysUnused(env.execute, DEFAULT_TABLES, ownerSpecs),
    /already exists/,
  );
  await assert.rejects(
    cleanQualificationFixtures(env.execute, DEFAULT_TABLES, ownerSpecs),
    /Refusing cleanup: unexpected session userId/,
  );
  // Confirm the foreign row was NOT deleted!
  const preserved = await env.execute("GetItem", {
    TableName: DEFAULT_TABLES.session,
    Key: { pk: ownerSpecs[0].sessionPk },
    ConsistentRead: true,
  });
  assert.equal(preserved.Item?.cognitoSubjectHash, "f".repeat(64));
});

test("resumable cleanup deletes interrupted partial fixture rows and verifies absence", async () => {
  const baseTimestamp = "2026-12-28T12:00:00.000Z";
  const env = createHarnessTestEnvironment({ baseTimestamp });
  const plan = planRepeatFixtures({ seed: "resume-seed", repeatIndex: 0, createdAt: baseTimestamp });
  const ownerSpecs = sanitizeOwnerPlan(plan).owners;
  await env.execute("PutItem", { TableName: DEFAULT_TABLES.account, Item: plan.owners[0].account });
  await env.execute("PutItem", { TableName: DEFAULT_TABLES.session, Item: plan.owners[0].session });

  const cleaned = await cleanQualificationFixtures(env.execute, DEFAULT_TABLES, ownerSpecs);
  assert.equal(cleaned.allAbsentVerified, true);
  assert.deepEqual(cleaned.deleted, { library: 0, session: 1, account: 1 });
  assert.deepEqual(cleaned.remaining, { library: 0, session: 0, account: 0 });
  assert.equal(env.memory.items.size, 0);
});

test("invariant auditor rejects lingering fence, dangling book reference, forbidden bookIds, and missing default", async () => {
  const env = createHarnessTestEnvironment();
  const pk = "USER#00000000-0000-4000-8000-000000000099";
  const g = "00000000-0000-4000-8000-000000000100";
  const defId = "00000000-0000-4000-8000-000000000101";
  const bookId = "00000000-0000-4000-8000-000000000102";
  const at = "2026-12-28T12:00:00.000Z";
  const set = item => env.memory.items.set(`${DEFAULT_TABLES.library}\u0000${item.pk}\u0000${item.sk}`, item);

  // Valid baseline
  set({ pk, sk: LIBRARY_CONTROL_KEY, itemType: LIBRARY_ITEM_TYPES.CONTROL, contractVersion: LIBRARY_CONTRACT_VERSION, activeGeneration: g, libraryRevision: 0 });
  set({ pk, sk: libraryGenerationKey(g), itemType: LIBRARY_ITEM_TYPES.GENERATION, contractVersion: LIBRARY_CONTRACT_VERSION, generationId: g });
  set({ pk, sk: libraryBookshelfKey(g, defId), itemType: LIBRARY_ITEM_TYPES.BOOKSHELF, contractVersion: LIBRARY_CONTRACT_VERSION, generationId: g, id: defId, name: "My Library", isDefault: true, entityRevision: 0, createdAt: at, updatedAt: at });
  set({ pk, sk: libraryBookKey(g, bookId), itemType: LIBRARY_ITEM_TYPES.BOOK, contractVersion: LIBRARY_CONTRACT_VERSION, generationId: g, id: bookId, bookshelfId: defId, entityRevision: 0, createdAt: at, updatedAt: at });

  const ok = await auditLibraryInvariants(env.execute, DEFAULT_TABLES.library, pk);
  assert.equal(ok.activeBookCount, 1);

  // Dangling bookshelfId
  set({ pk, sk: libraryBookKey(g, bookId), itemType: LIBRARY_ITEM_TYPES.BOOK, contractVersion: LIBRARY_CONTRACT_VERSION, generationId: g, id: bookId, bookshelfId: "00000000-0000-4000-8000-000000009999", entityRevision: 0, createdAt: at, updatedAt: at });
  await assert.rejects(auditLibraryInvariants(env.execute, DEFAULT_TABLES.library, pk), /dangling book/);

  // Restore book, add forbidden bookIds to shelf
  set({ pk, sk: libraryBookKey(g, bookId), itemType: LIBRARY_ITEM_TYPES.BOOK, contractVersion: LIBRARY_CONTRACT_VERSION, generationId: g, id: bookId, bookshelfId: defId, entityRevision: 0, createdAt: at, updatedAt: at });
  set({ pk, sk: libraryBookshelfKey(g, defId), itemType: LIBRARY_ITEM_TYPES.BOOKSHELF, contractVersion: LIBRARY_CONTRACT_VERSION, generationId: g, id: defId, name: "My Library", isDefault: true, bookIds: [bookId], entityRevision: 0, createdAt: at, updatedAt: at });
  await assert.rejects(auditLibraryInvariants(env.execute, DEFAULT_TABLES.library, pk), /bookIds/);

  // Restore shelf, inject lingering fence
  set({ pk, sk: libraryBookshelfKey(g, defId), itemType: LIBRARY_ITEM_TYPES.BOOKSHELF, contractVersion: LIBRARY_CONTRACT_VERSION, generationId: g, id: defId, name: "My Library", isDefault: true, entityRevision: 0, createdAt: at, updatedAt: at });
  set({ pk, sk: LIBRARY_CONTROL_KEY, itemType: LIBRARY_ITEM_TYPES.CONTROL, contractVersion: LIBRARY_CONTRACT_VERSION, activeGeneration: g, libraryRevision: 0, activeOperation: { operationId: g } });
  await assert.rejects(auditLibraryInvariants(env.execute, DEFAULT_TABLES.library, pk), /lingering activeOperation/);
});

test("error sanitizer, HTTP client rate-limit guard, and CLI argument validation enforce boundaries", async () => {
  assertSanitizedErrorResponse(
    { status: 409, json: { code: "STALE_GENERATION", message: "The active library has changed.", correlationId: "req-1" } },
    409, "STALE_GENERATION", "valid envelope",
  );
  assert.throws(() => assertSanitizedErrorResponse(
    { status: 409, json: { code: "STALE_GENERATION", message: "ConditionalCheckFailedException on USER#12345678-1234-4123-8123-1234567890ab" } },
    409, "STALE_GENERATION", "leaked AWS error",
  ), /leaked sensitive/);
  assert.throws(() => assertSanitizedErrorResponse(
    { status: 409, json: { code: "STALE_GENERATION", message: "Safe", debug: "raw" } },
    409, "STALE_GENERATION", "extra envelope field",
  ), /unexpected error envelope field/);

  // HTTP client rejects 429 RATE_LIMITED and enforces sequential spacing
  const timestamps = [];
  const client = createHttpQualificationClient({
    minSpacingMs: 25,
    preRacePauseMs: 20,
    transport: async url => {
      timestamps.push(Date.now());
      if (url.endsWith("/rate-limited")) {
        return { status: 429, headers: { get: () => null }, text: async () => '{"code":"RATE_LIMITED"}' };
      }
      return { status: 200, headers: { get: () => null }, text: async () => "{}" };
    },
  });
  await client.send({ method: "GET", path: "/api/v1/library" });
  await client.send({ method: "GET", path: "/api/v1/library" });
  assert.ok(timestamps[1] - timestamps[0] >= 20, "Expected sequential HTTP spacing");
  await assert.rejects(client.send({ method: "GET", path: "/rate-limited" }), /Unexpected 429 RATE_LIMITED/);

  // CLI args validation
  const abs = process.platform === "win32" ? "C:\\temp\\wp022.ndjson" : "/tmp/wp022.ndjson";
  assert.deepEqual(parseCliArgs(["--execute-development", abs, "--seed", "s1", "--repeats", "3"]), {
    mode: "--execute-development", evidence: abs, seed: "s1", repeats: 3,
  });
  assert.throws(() => parseCliArgs(["--invalid", abs]));
  assert.throws(() => parseCliArgs(["--execute-development", "relative/path.ndjson"]));
  assert.throws(() => parseCliArgs(["--execute-development", abs, "--repeats", "11"]));
});

test("sumCapacity attributes single-item CapacityUnits to rcu for reads and wcu for writes", () => {
  assert.deepEqual(sumCapacity("GetItem", { TableName: "t", CapacityUnits: 0.5 }), { rcu: 0.5, wcu: 0 });
  assert.deepEqual(sumCapacity("Query", { TableName: "t", CapacityUnits: 2.5 }), { rcu: 2.5, wcu: 0 });
  assert.deepEqual(sumCapacity("PutItem", { TableName: "t", CapacityUnits: 1 }), { rcu: 0, wcu: 1 });
  assert.deepEqual(sumCapacity("UpdateItem", { TableName: "t", CapacityUnits: 1 }), { rcu: 0, wcu: 1 });
  assert.deepEqual(sumCapacity("DeleteItem", { TableName: "t", CapacityUnits: 1 }), { rcu: 0, wcu: 1 });
  assert.deepEqual(
    sumCapacity("TransactWriteItems", [{ TableName: "t", WriteCapacityUnits: 6 }, { TableName: "t", ReadCapacityUnits: 2 }]),
    { rcu: 2, wcu: 6 },
  );
  assert.equal(typeof createDynamoQualificationPort, "function");
});

test("S06 recovers cleanly when a competing activation hits TransactionConflict before winning commit is visible", async () => {
  const baseTimestamp = "2026-12-28T12:00:00.000Z";
  const env = createHarnessTestEnvironment({ delayMs: 6, baseTimestamp });
  const seenActivationSks = new Set();
  let conflictedSk = null;
  let winningCommitDone = false;
  // Simulate DynamoDB canceling the duplicate concurrent activation on the same generation with TransactionConflict
  // while the winning transaction is still in flight, so immediate GetItem readback misses and retry converges.
  const conflictExecute = async (operation, input, hooks) => {
    if (operation === "TransactWriteItems" && input.TransactItems?.[1]?.Update?.UpdateExpression === "SET #activation = :activation") {
      const sk = input.TransactItems[1].Update.Key.sk;
      if (seenActivationSks.has(sk) && !conflictedSk) {
        conflictedSk = sk;
        const dispatchedAt = performance.now();
        hooks?.onDispatch?.(dispatchedAt);
        await delay(1);
        const settledAt = performance.now();
        const err = Object.assign(new Error("Transaction conflict"), {
          name: "TransactionCanceledException",
          CancellationReasons: [{ Code: "TransactionConflict" }, { Code: "None" }],
          $metadata: { requestId: "tx-conflict-req" },
        });
        hooks?.onSettle?.({ dispatchedAt, settledAt, requestId: "tx-conflict-req", errorName: err.name, reasons: ["TransactionConflict", "None"] });
        throw err;
      }
      seenActivationSks.add(sk);
      const res = await env.execute(operation, input, hooks);
      if (conflictedSk === sk) winningCommitDone = true;
      return res;
    }
    if (operation === "GetItem" && conflictedSk && !winningCommitDone && input.Key?.sk === conflictedSk) {
      return { Item: undefined };
    }
    return env.execute(operation, input, hooks);
  };
  const plan = planRepeatFixtures({ seed: "s06-tx-conflict", repeatIndex: 0, createdAt: baseTimestamp });
  const res = await runQualificationRepeat({
    execute: conflictExecute,
    http: env.http,
    tables: DEFAULT_TABLES,
    plan,
    requireRealOverlap: true,
  });
  assert.equal(res.result, "PASS");
  assert.equal(res.scenarios.S06_stale_worker_activation.status, "PASS");
  assert.equal(res.scenarios.S06_stale_worker_activation.lostResponseInjected, true);
  assert.equal(res.scenarios.S06_stale_worker_activation.convergedAfterConflict, true);
  assert.equal(env.memory.items.size, 0);
});
