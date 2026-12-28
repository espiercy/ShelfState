import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, fsyncSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand,
  TransactGetCommand, TransactWriteCommand, UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { createBook } from "../backend/application/create-book.mjs";
import { createBookshelf } from "../backend/application/create-bookshelf.mjs";
import { deleteBook } from "../backend/application/delete-book.mjs";
import { deleteBookshelf } from "../backend/application/delete-bookshelf.mjs";
import { renameBookshelf } from "../backend/application/rename-bookshelf.mjs";
import { updateBook } from "../backend/application/update-book.mjs";
import { createApplicationSessions } from "../backend/auth/application-session.mjs";
import { BOOK_CREATE_OPERATION, identifyIdempotentRequest } from "../backend/domain/idempotency.mjs";
import { bookshelfNameKey, LIBRARY_LIMITS } from "../backend/domain/library-schema.mjs";
import {
  createIdentityAccountRepository, PersistenceConflictError,
} from "../backend/persistence/identity-account-repository.mjs";
import { createLibraryRepository, LibraryReadError } from "../backend/persistence/library-repository.mjs";
import { createSessionAuthRepository } from "../backend/persistence/session-auth-repository.mjs";
import {
  createAccount, createSession, SESSION_ABSOLUTE_MILLISECONDS, SESSION_IDLE_MILLISECONDS,
} from "../contracts/identity-session.mjs";
import {
  LIBRARY_CONTRACT_VERSION, LIBRARY_CONTROL_KEY, LIBRARY_ITEM_TYPES,
  libraryBookKey, libraryBookshelfKey, libraryGenerationKey, libraryPartitionKey,
} from "../contracts/library-persistence.mjs";
import { APPLICATION_ORIGIN, CSRF_HEADER, SESSION_COOKIE } from "../contracts/oauth.mjs";
import {
  AUTH_ACCOUNT, AUTH_API_ID, AUTH_IDENTITY_TABLE, AUTH_REGION, AUTH_TABLE,
} from "../infrastructure/bootstrap/oauth-api-model.mjs";
import { LIBRARY_LOG_NAME, LIBRARY_TABLE } from "../infrastructure/bootstrap/wp020-library.mjs";

export const QUALIFICATION_SCHEMA = "shelfstate.wp022-library-concurrency/v1";
export const PROFILE = "shelfstate-wp006b-maintenance-readback";
export const ROLE = "AWSReservedSSO_AccountMaintenanceAdmin_1178646f7cac3937";
export const DIRECT_API_ORIGIN = `https://${AUTH_API_ID}.execute-api.${AUTH_REGION}.amazonaws.com`;
export const DEFAULT_TABLES = Object.freeze({
  library: LIBRARY_TABLE,
  session: AUTH_TABLE,
  account: AUTH_IDENTITY_TABLE,
});
export const SCENARIO_IDS = Object.freeze([
  "S01_parallel_write_read_matrix",
  "S02_stale_generation_current_entity_revision",
  "S03_current_generation_stale_entity_revision",
  "S04_duplicate_retry_lost_response",
  "S05_lease_expiry_takeover",
  "S06_stale_worker_activation",
  "S07_partial_staging",
  "S08_shelf_name_race",
  "S09_structural_delete_race",
  "S10_cross_owner_probes",
  "S11_coherent_pagination_during_activation",
]);

const LEAK_PATTERNS = [
  /ConditionalCheckFailed/i, /TransactionCanceled/i, /ValidationException/i,
  /AccessDenied/i, /ProvisionedThroughput/i, /USER#[0-9a-f-]{36}/i,
  /GEN#[0-9a-f-]{36}/i, /SESSION#[0-9a-f]{16,}/i, /ACCOUNT#[0-9a-f-]{36}/i,
  /IDEMPOTENCY#/i, /stack\s*trace|\bat\s+\S+\.(?:m?js|ts):\d+/i,
  /arn:aws:/i, /shelfstate-v4-dev-/i,
];

const ERROR_CODES = new Set([
  "INVALID_REQUEST", "INVALID_CURSOR", "AUTH_REQUIRED", "REQUEST_FORBIDDEN",
  "RESOURCE_NOT_FOUND", "STALE_GENERATION", "STALE_ENTITY_REVISION",
  "STALE_LIBRARY_REVISION", "BOOKSHELF_NAME_CONFLICT", "DEFAULT_BOOKSHELF_PROTECTED",
  "IDEMPOTENCY_CONFLICT", "LIBRARY_BUSY", "LIBRARY_NOT_INITIALIZED",
  "LIBRARY_LIMIT_REACHED", "LIBRARY_UPDATE_REQUIRED",
  "STRUCTURAL_OPERATION_UNAVAILABLE", "UNSUPPORTED_MEDIA_TYPE",
  "RATE_LIMITED", "SERVICE_UNAVAILABLE",
]);

export function createSeededGenerator(seed) {
  assert.ok(typeof seed === "string" && seed.length >= 1 && seed.length <= 128, "Seed must be a non-empty string.");
  let counter = 0;
  function bytes(label, length = 16) {
    counter += 1;
    const chunks = [];
    let part = 0;
    while (Buffer.concat(chunks).length < length) {
      chunks.push(createHash("sha256").update(`${seed}\u0000${counter}\u0000${label}\u0000${part}`).digest());
      part += 1;
    }
    return Buffer.concat(chunks).subarray(0, length);
  }
  function uuid(label = "uuid") {
    const b = Buffer.from(bytes(label, 16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const hex = b.toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }
  function opaque(label = "opaque", byteLength = 32) {
    return bytes(label, byteLength).toString("base64url");
  }
  return { uuid, opaque, bytes };
}

export function planRepeatFixtures({ seed, repeatIndex, createdAt = new Date().toISOString() }) {
  assert.ok(Number.isInteger(repeatIndex) && repeatIndex >= 0, "repeatIndex must be a non-negative integer.");
  const gen = createSeededGenerator(`${seed}:repeat:${repeatIndex}`);
  const createdMs = Date.parse(createdAt);
  assert.ok(Number.isFinite(createdMs), "createdAt must be a valid ISO timestamp.");
  function makeOwner(label) {
    const userId = gen.uuid(`${label}:userId`);
    const sessionIdentifier = gen.opaque(`${label}:session`, 32);
    const csrfToken = gen.opaque(`${label}:csrf`, 32);
    const cognitoSubject = `wp022:${seed}:r${repeatIndex}:${label}:${userId}`;
    const account = createAccount({ createdAt, role: "USER", status: "ACTIVE", userId });
    const session = createSession({
      absoluteExpiresAt: new Date(createdMs + SESSION_ABSOLUTE_MILLISECONDS).toISOString(),
      authenticatedAt: createdAt,
      cognitoSubject,
      createdAt,
      csrfToken,
      idleExpiresAt: new Date(createdMs + SESSION_IDLE_MILLISECONDS).toISOString(),
      serverTokenBundle: "synthetic-wp022-qualification-fixture",
      sessionIdentifier,
      sessionVersion: 0,
      userId,
    });
    return {
      label,
      userId,
      cognitoSubject,
      libraryPk: libraryPartitionKey(userId),
      account,
      session,
      sessionIdentifier,
      csrfToken,
      cookieHeader: `${SESSION_COOKIE}=${sessionIdentifier}`,
    };
  }
  return {
    repeatIndex,
    seed,
    createdAt,
    cursorKey: gen.bytes("local-cursor-key", 32),
    owners: [makeOwner("ownerA"), makeOwner("ownerB")],
  };
}

export function sanitizeOwnerPlan(plan) {
  return {
    repeatIndex: plan.repeatIndex,
    seed: plan.seed,
    createdAt: plan.createdAt,
    owners: plan.owners.map(o => ({
      label: o.label,
      userId: o.userId,
      cognitoSubjectHash: o.session.cognitoSubjectHash,
      libraryPk: o.libraryPk,
      accountPk: o.account.pk,
      sessionPk: o.session.pk,
    })),
  };
}

const READ_OPERATIONS = new Set(["GetItem", "Query", "TransactGetItems"]);

export function sumCapacity(operation, consumed) {
  if (!consumed) return { rcu: 0, wcu: 0 };
  const list = Array.isArray(consumed) ? consumed : [consumed];
  let rcu = 0;
  let wcu = 0;
  for (const entry of list) {
    if (!entry) continue;
    const hasSplit = entry.ReadCapacityUnits !== undefined || entry.WriteCapacityUnits !== undefined;
    if (hasSplit) {
      rcu += Number(entry.ReadCapacityUnits ?? 0);
      wcu += Number(entry.WriteCapacityUnits ?? 0);
    } else if (entry.CapacityUnits !== undefined) {
      if (READ_OPERATIONS.has(operation)) rcu += Number(entry.CapacityUnits);
      else wcu += Number(entry.CapacityUnits);
    }
  }
  return { rcu, wcu };
}

export function createMetricsCollector() {
  const operations = {};
  const httpCalls = [];
  function recordDynamo({ operation, latencyMs, rcu, wcu, requestId, errorName, reasons }) {
    const slot = operations[operation] ??= {
      count: 0, errors: 0, rcu: 0, wcu: 0, latenciesMs: [],
      cancellationCodes: {},
    };
    slot.count += 1;
    slot.rcu += rcu;
    slot.wcu += wcu;
    slot.latenciesMs.push(Number(latencyMs.toFixed(2)));
    if (errorName) slot.errors += 1;
    for (const code of reasons ?? []) {
      if (code && code !== "None") slot.cancellationCodes[code] = (slot.cancellationCodes[code] ?? 0) + 1;
    }
    return { requestId, errorName, reasons };
  }
  function recordHttp({ method, path, status, latencyMs, originType }) {
    httpCalls.push({ method, path, status, latencyMs: Number(latencyMs.toFixed(2)), originType });
  }
  function summarize() {
    const dynamo = {};
    let totalRcu = 0;
    let totalWcu = 0;
    let totalOps = 0;
    for (const [op, slot] of Object.entries(operations)) {
      const sorted = [...slot.latenciesMs].sort((a, b) => a - b);
      const sum = sorted.reduce((a, b) => a + b, 0);
      totalRcu += slot.rcu;
      totalWcu += slot.wcu;
      totalOps += slot.count;
      dynamo[op] = {
        count: slot.count,
        errors: slot.errors,
        rcu: Number(slot.rcu.toFixed(2)),
        wcu: Number(slot.wcu.toFixed(2)),
        minMs: sorted[0] ?? 0,
        avgMs: sorted.length ? Number((sum / sorted.length).toFixed(2)) : 0,
        p95Ms: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0,
        maxMs: sorted.at(-1) ?? 0,
        cancellationCodes: slot.cancellationCodes,
      };
    }
    const httpLatencies = httpCalls.map(c => c.latencyMs).sort((a, b) => a - b);
    const httpSum = httpLatencies.reduce((a, b) => a + b, 0);
    return {
      dynamo: {
        totalOperations: totalOps,
        totalRcu: Number(totalRcu.toFixed(2)),
        totalWcu: Number(totalWcu.toFixed(2)),
        byOperation: dynamo,
      },
      http: {
        totalRequests: httpCalls.length,
        minMs: httpLatencies[0] ?? 0,
        avgMs: httpLatencies.length ? Number((httpSum / httpLatencies.length).toFixed(2)) : 0,
        p95Ms: httpLatencies[Math.min(httpLatencies.length - 1, Math.floor(httpLatencies.length * 0.95))] ?? 0,
        maxMs: httpLatencies.at(-1) ?? 0,
      },
    };
  }
  return { recordDynamo, recordHttp, summarize };
}

export function createDynamoQualificationPort(client, metrics = createMetricsCollector()) {
  const database = DynamoDBDocumentClient.from(client);
  const commands = {
    GetItem: GetCommand,
    PutItem: PutCommand,
    UpdateItem: UpdateCommand,
    DeleteItem: DeleteCommand,
    Query: QueryCommand,
    TransactGetItems: TransactGetCommand,
    TransactWriteItems: TransactWriteCommand,
  };
  return {
    metrics,
    async execute(operation, input, hooks = {}) {
      const Command = commands[operation];
      assert.ok(Command, `Unsupported DynamoDB operation: ${operation}`);
      const payload = { ReturnConsumedCapacity: "TOTAL", ...input };
      const command = new Command(payload);
      let dispatchedAt;
      command.middlewareStack.add(next => args => {
        dispatchedAt = performance.now();
        hooks.onDispatch?.(dispatchedAt);
        return next(args);
      }, { step: "finalizeRequest", priority: "low", name: "markWp022Dispatch", override: true });
      const started = performance.now();
      try {
        const response = await database.send(command, { abortSignal: AbortSignal.timeout(15_000) });
        const settledAt = performance.now();
        const { rcu, wcu } = sumCapacity(operation, response.ConsumedCapacity);
        const requestId = response.$metadata?.requestId;
        metrics.recordDynamo({
          operation,
          latencyMs: settledAt - (dispatchedAt ?? started),
          rcu,
          wcu,
          requestId,
        });
        hooks.onSettle?.({ dispatchedAt: dispatchedAt ?? started, settledAt, requestId, rcu, wcu });
        return response;
      } catch (error) {
        const settledAt = performance.now();
        const requestId = error.$metadata?.requestId;
        const reasons = error.CancellationReasons?.map(r => r.Code) ?? [];
        metrics.recordDynamo({
          operation,
          latencyMs: settledAt - (dispatchedAt ?? started),
          rcu: 0,
          wcu: 0,
          requestId,
          errorName: error.name,
          reasons,
        });
        hooks.onSettle?.({
          dispatchedAt: dispatchedAt ?? started,
          settledAt,
          requestId,
          errorName: error.name,
          reasons,
        });
        throw error;
      }
    },
    close: () => client.destroy(),
  };
}

export function assertSanitizedErrorResponse(res, expectedStatus, expectedCode, context) {
  assert.equal(res.status, expectedStatus, `${context}: expected status ${expectedStatus}, got ${res.status} (${JSON.stringify(res.json)})`);
  assert.ok(res.json && typeof res.json === "object", `${context}: expected JSON error envelope`);
  assert.equal(res.json.code, expectedCode, `${context}: expected error code ${expectedCode}, got ${res.json.code}`);
  assert.ok(ERROR_CODES.has(res.json.code), `${context}: unapproved error code ${res.json.code}`);
  assert.equal(typeof res.json.message, "string", `${context}: expected safe string message`);
  const allowedKeys = new Set(["code", "message", "correlationId", "issues"]);
  for (const key of Object.keys(res.json)) {
    assert.ok(allowedKeys.has(key), `${context}: unexpected error envelope field "${key}"`);
  }
  const serialized = JSON.stringify(res.json);
  for (const pattern of LEAK_PATTERNS) {
    assert.equal(pattern.test(serialized), false, `${context}: error leaked sensitive/AWS detail (${pattern})`);
  }
}

export function createHttpQualificationClient({
  edgeOrigin = APPLICATION_ORIGIN,
  directOrigin = DIRECT_API_ORIGIN,
  minSpacingMs = 1250,
  preRacePauseMs = 2500,
  transport = fetch,
  metrics = createMetricsCollector(),
} = {}) {
  let lastRequestAt = 0;
  async function send({ method, path, headers = {}, body, originType = "edge", skipSpacing = false }) {
    if (!skipSpacing && minSpacingMs > 0) {
      const waitMs = Math.max(0, minSpacingMs - (Date.now() - lastRequestAt));
      if (waitMs > 0) await delay(waitMs);
    }
    const base = originType === "direct" ? directOrigin : edgeOrigin;
    const url = `${base}${path}`;
    const started = performance.now();
    const res = await transport(url, {
      method,
      headers,
      ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    const latencyMs = performance.now() - started;
    lastRequestAt = Date.now();
    const text = await res.text();
    let json = null;
    if (text) {
      try { json = JSON.parse(text); } catch { json = null; }
    }
    metrics.recordHttp({ method, path, status: res.status, latencyMs, originType });
    assert.notEqual(res.status, 429, `Unexpected 429 RATE_LIMITED on ${method} ${path} (${originType})`);
    return {
      status: res.status,
      latencyMs,
      requestId: res.headers.get("x-request-id"),
      cacheControl: res.headers.get("cache-control"),
      location: res.headers.get("location"),
      retryAfter: res.headers.get("retry-after"),
      via: res.headers.get("via"),
      json,
    };
  }
  async function racePair(reqA, reqB) {
    if (preRacePauseMs > 0) await delay(preRacePauseMs);
    const out = await Promise.all([
      send({ ...reqA, skipSpacing: true }),
      send({ ...reqB, skipSpacing: true }),
    ]);
    lastRequestAt = Date.now();
    return out;
  }
  return { send, racePair };
}

function authHeaders(owner, extra = {}) {
  return {
    Cookie: owner.cookieHeader,
    Origin: APPLICATION_ORIGIN,
    [CSRF_HEADER]: owner.csrfToken,
    ...extra,
  };
}

function buildConditionalDelete(tableName, keyObj, row) {
  const entries = Object.entries(row);
  return {
    TableName: tableName,
    Key: keyObj,
    ConditionExpression: entries.map((_, i) => `#f${i} = :v${i}`).join(" AND "),
    ExpressionAttributeNames: Object.fromEntries(entries.map(([k], i) => [`#f${i}`, k])),
    ExpressionAttributeValues: Object.fromEntries(entries.map(([, v], i) => [`:v${i}`, v])),
  };
}

async function queryAllOwnerLibraryRows(execute, tableName, pk) {
  const rows = [];
  let exclusiveStartKey;
  do {
    const res = await execute("Query", {
      TableName: tableName,
      KeyConditionExpression: "#pk = :pk",
      ExpressionAttributeNames: { "#pk": "pk" },
      ExpressionAttributeValues: { ":pk": pk },
      ConsistentRead: true,
      ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
    });
    for (const item of res.Items ?? []) rows.push(item);
    exclusiveStartKey = res.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return rows;
}

export async function verifyKeysUnused(execute, tables, ownerSpecs) {
  for (const owner of ownerSpecs) {
    const [acc, sess, libRows] = await Promise.all([
      execute("GetItem", { TableName: tables.account, Key: { pk: owner.accountPk }, ConsistentRead: true }),
      execute("GetItem", { TableName: tables.session, Key: { pk: owner.sessionPk }, ConsistentRead: true }),
      queryAllOwnerLibraryRows(execute, tables.library, owner.libraryPk),
    ]);
    assert.equal(acc.Item, undefined, `Planned account key already exists: ${owner.accountPk}`);
    assert.equal(sess.Item, undefined, `Planned session key already exists: ${owner.sessionPk}`);
    assert.equal(libRows.length, 0, `Planned library partition is not empty: ${owner.libraryPk}`);
  }
}

export async function cleanQualificationFixtures(execute, tables, ownerSpecs) {
  const deleted = { library: 0, session: 0, account: 0 };
  const allowedLibraryPks = new Set(ownerSpecs.map(o => o.libraryPk));
  for (const owner of ownerSpecs) {
    const libRows = await queryAllOwnerLibraryRows(execute, tables.library, owner.libraryPk);
    for (const row of libRows) {
      assert.ok(allowedLibraryPks.has(row.pk) && row.pk === owner.libraryPk,
        `Refusing cleanup: unexpected library partition ${row.pk}`);
      await execute("DeleteItem", buildConditionalDelete(tables.library, { pk: row.pk, sk: row.sk }, row));
      deleted.library += 1;
    }

    const sessRes = await execute("GetItem", {
      TableName: tables.session, Key: { pk: owner.sessionPk }, ConsistentRead: true,
    });
    if (sessRes.Item !== undefined) {
      assert.equal(sessRes.Item.pk, owner.sessionPk, "Refusing cleanup: session pk mismatch.");
      assert.equal(sessRes.Item.userId, owner.userId, "Refusing cleanup: unexpected session userId.");
      assert.equal(sessRes.Item.cognitoSubjectHash, owner.cognitoSubjectHash, "Refusing cleanup: unexpected session cognitoSubjectHash.");
      await execute("DeleteItem", buildConditionalDelete(tables.session, { pk: owner.sessionPk }, sessRes.Item));
      deleted.session += 1;
    }

    const accRes = await execute("GetItem", {
      TableName: tables.account, Key: { pk: owner.accountPk }, ConsistentRead: true,
    });
    if (accRes.Item !== undefined) {
      assert.equal(accRes.Item.pk, owner.accountPk, "Refusing cleanup: account pk mismatch.");
      assert.equal(accRes.Item.userId, owner.userId, "Refusing cleanup: unexpected account userId.");
      await execute("DeleteItem", buildConditionalDelete(tables.account, { pk: owner.accountPk }, accRes.Item));
      deleted.account += 1;
    }
  }

  const remaining = { library: 0, session: 0, account: 0 };
  for (const owner of ownerSpecs) {
    remaining.library += (await queryAllOwnerLibraryRows(execute, tables.library, owner.libraryPk)).length;
    if ((await execute("GetItem", { TableName: tables.session, Key: { pk: owner.sessionPk }, ConsistentRead: true })).Item) {
      remaining.session += 1;
    }
    if ((await execute("GetItem", { TableName: tables.account, Key: { pk: owner.accountPk }, ConsistentRead: true })).Item) {
      remaining.account += 1;
    }
  }
  assert.deepEqual(remaining, { library: 0, session: 0, account: 0 },
    `Cleanup verification failed; remaining rows: ${JSON.stringify(remaining)}`);
  return { deleted, remaining, allAbsentVerified: true };
}

export async function auditLibraryInvariants(execute, tableName, libraryPk, { expectedMinimumGenerations = 1 } = {}) {
  const rows = await queryAllOwnerLibraryRows(execute, tableName, libraryPk);
  const controls = rows.filter(r => r.sk === LIBRARY_CONTROL_KEY);
  assert.equal(controls.length, 1, `${libraryPk}: expected exactly 1 CONTROL row, found ${controls.length}`);
  const control = controls[0];
  assert.equal(control.itemType, LIBRARY_ITEM_TYPES.CONTROL);
  assert.equal(control.contractVersion, LIBRARY_CONTRACT_VERSION);
  assert.ok(Number.isSafeInteger(control.libraryRevision) && control.libraryRevision >= 0);
  assert.equal(control.activeOperation, undefined, `${libraryPk}: lingering activeOperation fence found at end of repeat`);

  const activeGen = control.activeGeneration;
  const activeMeta = rows.find(r => r.sk === libraryGenerationKey(activeGen));
  assert.ok(activeMeta && activeMeta.itemType === LIBRARY_ITEM_TYPES.GENERATION,
    `${libraryPk}: active generation metadata missing for ${activeGen}`);
  const allMetas = rows.filter(r => r.itemType === LIBRARY_ITEM_TYPES.GENERATION);
  assert.ok(allMetas.length >= expectedMinimumGenerations,
    `${libraryPk}: expected at least ${expectedMinimumGenerations} generation metadata rows`);

  const activeShelves = rows.filter(r => r.itemType === LIBRARY_ITEM_TYPES.BOOKSHELF && r.generationId === activeGen);
  const activeBooks = rows.filter(r => r.itemType === LIBRARY_ITEM_TYPES.BOOK && r.generationId === activeGen);
  const defaults = activeShelves.filter(s => s.isDefault === true);
  assert.equal(defaults.length, 1, `${libraryPk}: expected exactly 1 default shelf in active generation, got ${defaults.length}`);

  const shelfIds = new Set();
  const shelfNames = new Set();
  for (const shelf of activeShelves) {
    assert.equal("bookIds" in shelf, false, `${libraryPk}: forbidden reverse bookIds attribute on shelf ${shelf.id}`);
    assert.equal(shelfIds.has(shelf.id), false, `${libraryPk}: duplicate shelf id ${shelf.id}`);
    shelfIds.add(shelf.id);
    const key = bookshelfNameKey(shelf.name);
    assert.equal(shelfNames.has(key), false, `${libraryPk}: duplicate normalized shelf name "${shelf.name}"`);
    shelfNames.add(key);
  }
  for (const book of activeBooks) {
    assert.ok(shelfIds.has(book.bookshelfId),
      `${libraryPk}: dangling book ${book.id} references missing bookshelfId ${book.bookshelfId}`);
  }
  return {
    totalRows: rows.length,
    activeGeneration: activeGen,
    libraryRevision: control.libraryRevision,
    generationCount: allMetas.length,
    activeBookshelfCount: activeShelves.length,
    activeBookCount: activeBooks.length,
  };
}

function makeSyntheticBookRow(pk, gen, shelfId, id, index, at) {
  return {
    pk,
    sk: libraryBookKey(gen, id),
    itemType: LIBRARY_ITEM_TYPES.BOOK,
    contractVersion: LIBRARY_CONTRACT_VERSION,
    generationId: gen,
    id,
    entityRevision: 0,
    createdAt: at,
    updatedAt: at,
    title: `WP022 Book ${index}`,
    author: "WP-022 Fixture",
    pages: 100,
    progress: 0,
    status: "not-started",
    classification: "",
    category: "",
    isbn: "",
    notes: "",
    startDate: null,
    endDate: null,
    bookshelfId: shelfId,
  };
}

function makeSyntheticShelfRow(pk, gen, shelfId, name, isDefault, at) {
  return {
    pk,
    sk: libraryBookshelfKey(gen, shelfId),
    itemType: LIBRARY_ITEM_TYPES.BOOKSHELF,
    contractVersion: LIBRARY_CONTRACT_VERSION,
    generationId: gen,
    id: shelfId,
    entityRevision: 0,
    createdAt: at,
    updatedAt: at,
    name,
    isDefault,
  };
}

function hasOverlap(observations) {
  return observations.length >= 2
    && observations.every(o => Number.isFinite(o.dispatchedAt) && Number.isFinite(o.settledAt))
    && Math.max(...observations.map(o => o.dispatchedAt)) < Math.min(...observations.map(o => o.settledAt));
}

function distinctRequestIds(observations) {
  const ids = observations.map(o => o.requestId).filter(id => typeof id === "string" && id.length > 0);
  return ids.length === observations.length && new Set(ids).size === observations.length;
}

function createWriteBarrier(expectedOp, parties = 2, timeoutMs = 5000) {
  let arrived = 0;
  let released = false;
  let releaseFn;
  const ready = new Promise(resolve => { releaseFn = resolve; });
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    releaseFn();
  };
  const timer = setTimeout(release, timeoutMs);
  return {
    release,
    async wait(operation) {
      if (operation !== expectedOp || released) return;
      arrived += 1;
      if (arrived >= parties) release();
      else await ready;
    },
  };
}

function withObservedExecute(baseExecute, bucket, barrier) {
  return async (operation, input) => {
    if (barrier) await barrier.wait(operation);
    const obs = { operation };
    bucket.push(obs);
    try {
      return await baseExecute(operation, input, {
        onDispatch: t => { obs.dispatchedAt = t; },
        onSettle: meta => Object.assign(obs, meta),
      });
    } catch (error) {
      obs.errorName = obs.errorName ?? error.name;
      throw error;
    }
  };
}

export async function runQualificationRepeat({
  execute,
  http,
  tables = DEFAULT_TABLES,
  plan,
  record = () => {},
  requireRealOverlap = true,
  syncWallClock = false,
}) {
  const [ownerA, ownerB] = plan.owners;
  const ownerSpecs = sanitizeOwnerPlan(plan).owners;
  const gen = createSeededGenerator(`${plan.seed}:run:${plan.repeatIndex}`);
  // In live mode, backdate direct-repo timestamps slightly behind local Date.now() so minor workstation-to-Lambda
  // NTP skew cannot cause Lambda to reject newly written records as "in the future".
  const LIVE_CLOCK_SAFETY_MS = 15_000;
  let logicalMs = Date.parse(plan.createdAt) + 1000;
  const currentMs = () => (syncWallClock ? Date.now() - LIVE_CLOCK_SAFETY_MS : logicalMs);
  const wallNowMs = () => (syncWallClock ? Date.now() : logicalMs);
  const stepDate = (advanceMs = 5) => {
    if (syncWallClock) return new Date(Date.now() - LIVE_CLOCK_SAFETY_MS);
    logicalMs += advanceMs;
    return new Date(logicalMs);
  };
  const liveNow = () => new Date(currentMs());

  const accountsRepo = createIdentityAccountRepository({ execute, tableName: tables.account });
  const sessionsRepo = createSessionAuthRepository({ execute, tableName: tables.session });
  const appSessions = createApplicationSessions({ sessions: sessionsRepo, accounts: accountsRepo, now: liveNow });
  const makeLibraryRepo = (customExecute = execute, customNow = liveNow) => createLibraryRepository({
    execute: customExecute,
    tableName: tables.library,
    cursorKey: plan.cursorKey,
    now: customNow,
  });

  const withOwner = (owner, fn) => appSessions.withAuthenticatedPrincipal(owner.sessionIdentifier, async principal => {
    assert.ok(principal, `Expected authenticated principal for ${owner.label}`);
    return fn(principal);
  });

  await verifyKeysUnused(execute, tables, ownerSpecs);
  record({ event: "repeat-keys-verified-unused", repeatIndex: plan.repeatIndex, owners: ownerSpecs });

  const scenarioResults = {};
  const putRowIfAbsent = (tableName, item) => execute("PutItem", {
    TableName: tableName,
    Item: item,
    ConditionExpression: "attribute_not_exists(#pk)",
    ExpressionAttributeNames: { "#pk": "pk" },
  });

  try {
    // Seed both isolated synthetic accounts and sessions.
    await putRowIfAbsent(tables.account, ownerA.account);
    await putRowIfAbsent(tables.session, ownerA.session);
    await putRowIfAbsent(tables.account, ownerB.account);
    await putRowIfAbsent(tables.session, ownerB.session);

    // Initialize Owner A & Owner B through deployed HTTP API (plus concurrent init race on Owner B).
    const initA = await http.send({ method: "PUT", path: "/api/v1/library", headers: authHeaders(ownerA) });
    assert.equal(initA.status, 204, `Owner A init failed: ${initA.status}`);
    const [initB1, initB2] = await http.racePair(
      { method: "PUT", path: "/api/v1/library", headers: authHeaders(ownerB) },
      { method: "PUT", path: "/api/v1/library", headers: authHeaders(ownerB) },
    );
    assert.equal(initB1.status, 204, `Owner B concurrent init #1 failed: ${initB1.status}`);
    assert.equal(initB2.status, 204, `Owner B concurrent init #2 failed: ${initB2.status}`);

    const libA = await http.send({ method: "GET", path: "/api/v1/library", headers: { Cookie: ownerA.cookieHeader } });
    assert.equal(libA.status, 200);
    const gen1 = libA.json.library.generationId;
    const defaultShelfA = libA.json.items.find(x => x.kind === "bookshelf" && x.resource?.isDefault)?.resource;
    assert.ok(defaultShelfA?.id, "Missing default shelf for Owner A");

    const libB = await http.send({ method: "GET", path: "/api/v1/library", headers: { Cookie: ownerB.cookieHeader } });
    assert.equal(libB.status, 200);
    const genB = libB.json.library.generationId;

    // -------------------------------------------------------------------------
    // S01: Parallel write/read matrix (competing Book updates + concurrent read/write)
    // -------------------------------------------------------------------------
    {
      const createBookRes = await http.send({
        method: "POST",
        path: "/api/v1/books",
        headers: authHeaders(ownerA, { "Content-Type": "application/json", "Idempotency-Key": `s01-book-${gen.uuid("s01b")}` }),
        body: {
          expectedGeneration: gen1, title: "S01 Base Book", author: "WP-022", pages: 200, progress: 0,
          status: "not-started", bookshelfId: defaultShelfA.id,
        },
      });
      assert.equal(createBookRes.status, 201);
      const bookId = createBookRes.json.item.id;
      const revBefore = createBookRes.json.library.libraryRevision;

      // Direct-repository parallel Book update race (measured DynamoDB overlap).
      const obsA = [];
      const obsB = [];
      const barrierS01 = createWriteBarrier("TransactWriteItems");
      const atRace = stepDate().toISOString();
      const [u1, u2] = await withOwner(ownerA, principal => Promise.allSettled([
        updateBook({
          library: makeLibraryRepo(withObservedExecute(execute, obsA, barrierS01)),
          principal,
          bookId,
          input: { expectedGeneration: gen1, expectedEntityRevision: 0, title: "S01 Winner A" },
          at: atRace,
        }).finally(barrierS01.release),
        updateBook({
          library: makeLibraryRepo(withObservedExecute(execute, obsB, barrierS01)),
          principal,
          bookId,
          input: { expectedGeneration: gen1, expectedEntityRevision: 0, title: "S01 Winner B" },
          at: atRace,
        }).finally(barrierS01.release),
      ]));
      const fulfilled = [u1, u2].filter(r => r.status === "fulfilled");
      const rejected = [u1, u2].filter(r => r.status === "rejected");
      assert.equal(fulfilled.length, 1, "S01: exactly one competing Book update must commit");
      assert.equal(rejected.length, 1, "S01: exactly one competing Book update must fail");
      assert.ok(["STALE_ENTITY_REVISION", "STALE_LIBRARY_REVISION", "LIBRARY_BUSY"].includes(rejected[0].reason?.code),
        `S01: unexpected loser code ${rejected[0].reason?.code}`);
      const txObs = [obsA.find(o => o.operation === "TransactWriteItems"), obsB.find(o => o.operation === "TransactWriteItems")].filter(Boolean);
      const overlap = hasOverlap(txObs);
      const distinctIds = distinctRequestIds(txObs);
      assert.equal(fulfilled[0].value.item.entityRevision, 1);
      assert.equal(fulfilled[0].value.library.libraryRevision, revBefore + 1);

      // HTTP concurrent read + write pair.
      const [readDuringWrite, patchDuringRead] = await http.racePair(
        { method: "GET", path: "/api/v1/library", headers: { Cookie: ownerA.cookieHeader } },
        {
          method: "PATCH",
          path: `/api/v1/books/${bookId}`,
          headers: authHeaders(ownerA, { "Content-Type": "application/json" }),
          body: { expectedGeneration: gen1, expectedEntityRevision: 1, progress: 50, status: "currently-reading" },
        },
      );
      assert.equal(readDuringWrite.status, 200);
      assert.equal(patchDuringRead.status, 200);
      const readBook = readDuringWrite.json.items.find(x => x.kind === "book" && x.resource.id === bookId)?.resource;
      assert.ok(readBook && (readBook.entityRevision === 1 || readBook.entityRevision === 2));
      assert.equal(patchDuringRead.json.item.entityRevision, 2);

      scenarioResults.S01_parallel_write_read_matrix = {
        status: !requireRealOverlap || (overlap && distinctIds) ? "PASS" : "PARTIAL",
        overlap,
        distinctIds,
        loserCode: rejected[0].reason?.code,
        readObservedRevision: readBook.entityRevision,
        finalEntityRevision: patchDuringRead.json.item.entityRevision,
      };
    }

    // -------------------------------------------------------------------------
    // S02: Stale generation + current entity revision (DATA-004)
    // -------------------------------------------------------------------------
    let gen2;
    let g2DefaultShelfId;
    let g2BookId;
    let g2ShelfId;
    {
      const repo = makeLibraryRepo();
      const ctrl = await withOwner(ownerA, p => repo.getControl(p));
      gen2 = gen.uuid("s02-gen2");
      g2DefaultShelfId = gen.uuid("s02-def-shelf");
      g2ShelfId = gen.uuid("s02-extra-shelf");
      g2BookId = gen.uuid("s02-book");
      const opId = gen.uuid("s02-op");
      const baseMs = currentMs();
      const at = new Date(baseMs).toISOString();

      await withOwner(ownerA, async p => {
        const fence = await makeLibraryRepo(execute, () => new Date(baseMs)).acquireWriterFence(p, {
          sourceGeneration: ctrl.activeGeneration,
          sourceLibraryRevision: ctrl.libraryRevision,
          operationId: opId,
        });
        await makeLibraryRepo(execute, () => new Date(baseMs)).stageGeneration(p, {
          generationId: gen2,
          sourceGeneration: ctrl.activeGeneration,
          sourceLibraryRevision: ctrl.libraryRevision,
          operationId: opId,
          attemptId: fence.attemptId,
        });
        await putRowIfAbsent(tables.library, makeSyntheticShelfRow(ownerA.libraryPk, gen2, g2DefaultShelfId, "My Library", true, at));
        await putRowIfAbsent(tables.library, makeSyntheticShelfRow(ownerA.libraryPk, gen2, g2ShelfId, "S02 Shelf", false, at));
        await putRowIfAbsent(tables.library, makeSyntheticBookRow(ownerA.libraryPk, gen2, g2ShelfId, g2BookId, 1, at));
        await makeLibraryRepo(execute, () => new Date(baseMs)).markGenerationReady(p, { generationId: gen2, fence });
        await makeLibraryRepo(execute, () => new Date(baseMs)).activateGeneration(p, { generationId: gen2, fence });
      });

      const beforeCtrl = await withOwner(ownerA, p => repo.getControl(p));
      assert.equal(beforeCtrl.activeGeneration, gen2);

      // Supply STALE expectedGeneration (gen1) with VALID expectedEntityRevision (0) across all 4 item mutations!
      const stalePatchBook = await http.send({
        method: "PATCH",
        path: `/api/v1/books/${g2BookId}`,
        headers: authHeaders(ownerA, { "Content-Type": "application/json" }),
        body: { expectedGeneration: gen1, expectedEntityRevision: 0, title: "Should Fail" },
      });
      assertSanitizedErrorResponse(stalePatchBook, 409, "STALE_GENERATION", "S02 patch book");

      const staleDeleteBook = await http.send({
        method: "DELETE",
        path: `/api/v1/books/${g2BookId}?expectedGeneration=${gen1}&expectedEntityRevision=0`,
        headers: authHeaders(ownerA),
      });
      assertSanitizedErrorResponse(staleDeleteBook, 409, "STALE_GENERATION", "S02 delete book");

      const staleRenameShelf = await http.send({
        method: "PATCH",
        path: `/api/v1/bookshelves/${g2ShelfId}`,
        headers: authHeaders(ownerA, { "Content-Type": "application/json" }),
        body: { expectedGeneration: gen1, expectedEntityRevision: 0, name: "Should Fail" },
      });
      assertSanitizedErrorResponse(staleRenameShelf, 409, "STALE_GENERATION", "S02 rename shelf");

      const staleDeleteShelf = await http.send({
        method: "POST",
        path: `/api/v1/bookshelves/${g2ShelfId}/delete`,
        headers: authHeaders(ownerA, { "Content-Type": "application/json", "Idempotency-Key": `s02-del-${gen.uuid("s02d")}` }),
        body: { expectedGeneration: gen1, expectedEntityRevision: 0 },
      });
      assertSanitizedErrorResponse(staleDeleteShelf, 409, "STALE_GENERATION", "S02 delete shelf");

      const afterCtrl = await withOwner(ownerA, p => repo.getControl(p));
      assert.equal(afterCtrl.libraryRevision, beforeCtrl.libraryRevision, "S02: revision must not advance on stale generation");

      scenarioResults.S02_stale_generation_current_entity_revision = {
        status: "PASS",
        activeGeneration: gen2,
        staleGeneration: gen1,
        rejectedMutations: 4,
      };
    }

    // -------------------------------------------------------------------------
    // S03: Current generation + stale entity revision
    // -------------------------------------------------------------------------
    {
      // Advance g2BookId and g2ShelfId to entityRevision 1 first.
      const advBook = await http.send({
        method: "PATCH",
        path: `/api/v1/books/${g2BookId}`,
        headers: authHeaders(ownerA, { "Content-Type": "application/json" }),
        body: { expectedGeneration: gen2, expectedEntityRevision: 0, title: "S03 Rev 1 Book" },
      });
      assert.equal(advBook.status, 200);
      assert.equal(advBook.json.item.entityRevision, 1);

      const advShelf = await http.send({
        method: "PATCH",
        path: `/api/v1/bookshelves/${g2ShelfId}`,
        headers: authHeaders(ownerA, { "Content-Type": "application/json" }),
        body: { expectedGeneration: gen2, expectedEntityRevision: 0, name: "S03 Rev 1 Shelf" },
      });
      assert.equal(advShelf.status, 200);
      assert.equal(advShelf.json.item.entityRevision, 1);

      const staleRevBookPatch = await http.send({
        method: "PATCH",
        path: `/api/v1/books/${g2BookId}`,
        headers: authHeaders(ownerA, { "Content-Type": "application/json" }),
        body: { expectedGeneration: gen2, expectedEntityRevision: 0, title: "Stale" },
      });
      assertSanitizedErrorResponse(staleRevBookPatch, 409, "STALE_ENTITY_REVISION", "S03 patch book");

      const staleRevBookDel = await http.send({
        method: "DELETE",
        path: `/api/v1/books/${g2BookId}?expectedGeneration=${gen2}&expectedEntityRevision=0`,
        headers: authHeaders(ownerA),
      });
      assertSanitizedErrorResponse(staleRevBookDel, 409, "STALE_ENTITY_REVISION", "S03 delete book");

      const staleRevShelfPatch = await http.send({
        method: "PATCH",
        path: `/api/v1/bookshelves/${g2ShelfId}`,
        headers: authHeaders(ownerA, { "Content-Type": "application/json" }),
        body: { expectedGeneration: gen2, expectedEntityRevision: 0, name: "Stale" },
      });
      assertSanitizedErrorResponse(staleRevShelfPatch, 409, "STALE_ENTITY_REVISION", "S03 rename shelf");

      const staleRevShelfDel = await http.send({
        method: "POST",
        path: `/api/v1/bookshelves/${g2ShelfId}/delete`,
        headers: authHeaders(ownerA, { "Content-Type": "application/json", "Idempotency-Key": `s03-del-${gen.uuid("s03d")}` }),
        body: { expectedGeneration: gen2, expectedEntityRevision: 0 },
      });
      assertSanitizedErrorResponse(staleRevShelfDel, 409, "STALE_ENTITY_REVISION", "S03 delete shelf");

      scenarioResults.S03_current_generation_stale_entity_revision = {
        status: "PASS",
        rejectedMutations: 4,
      };
    }

    // -------------------------------------------------------------------------
    // S04: Duplicate retry / lost-response recovery & expired claim replacement
    // -------------------------------------------------------------------------
    {
      // 4a. Direct-repo fault-injected lost-response recovery on createBook.
      const lostKey = `s04-lost-${gen.uuid("s04l")}`;
      let injectedLost = false;
      const faultyExecute = async (operation, input, hooks) => {
        const res = await execute(operation, input, hooks);
        if (operation === "TransactWriteItems" && !injectedLost) {
          injectedLost = true;
          throw Object.assign(new Error("Simulated lost response after DynamoDB commit"), { name: "TimeoutError" });
        }
        return res;
      };
      const bookInput = {
        expectedGeneration: gen2, title: "S04 Lost Response Book", author: "WP-022", pages: 120,
        progress: 0, status: "not-started", bookshelfId: g2DefaultShelfId,
      };
      const atLost = stepDate().toISOString();
      const firstAttempt = await withOwner(ownerA, p => createBook({
        library: makeLibraryRepo(faultyExecute, () => new Date(atLost)), principal: p, input: bookInput, idempotencyKey: lostKey, at: atLost,
      }));
      assert.equal(injectedLost, true, "S04: lost-response fault must have triggered");
      assert.ok(firstAttempt.item?.id, "S04: createBook should recover committed receipt on readback");

      // Replay via deployed HTTP API with same key & semantic payload -> returns exact original ID & revision!
      const httpReplay = await http.send({
        method: "POST",
        path: "/api/v1/books",
        headers: authHeaders(ownerA, { "Content-Type": "application/json", "Idempotency-Key": lostKey }),
        body: bookInput,
      });
      assert.equal(httpReplay.status, 201);
      assert.equal(httpReplay.json.item.id, firstAttempt.item.id);
      assert.equal(httpReplay.json.library.libraryRevision, firstAttempt.library.libraryRevision);

      // Mismatched payload with same key -> 409 IDEMPOTENCY_CONFLICT.
      const httpConflict = await http.send({
        method: "POST",
        path: "/api/v1/books",
        headers: authHeaders(ownerA, { "Content-Type": "application/json", "Idempotency-Key": lostKey }),
        body: { ...bookInput, title: "Different Title" },
      });
      assertSanitizedErrorResponse(httpConflict, 409, "IDEMPOTENCY_CONFLICT", "S04 idempotency conflict");

      // 4b. Expired claim conditional replacement (API-014 / PRIV-003).
      const expKey = `s04-exp-${gen.uuid("s04e")}`;
      const pastClock = new Date(currentMs() - 25 * 60 * 60 * 1000);
      const pastRepo = makeLibraryRepo(execute, () => pastClock);
      await withOwner(ownerA, async p => {
        const req = identifyIdempotentRequest(p, {
          operationType: BOOK_CREATE_OPERATION,
          idempotencyKey: expKey,
          targetId: null,
          content: { title: "Expired" },
          preconditions: { expectedGeneration: gen2 },
        });
        const claimed = await pastRepo.claimIdempotency(req);
        assert.equal(claimed.outcome, "CLAIMED");
        // Now using current clock (> 24h later), createBook replaces expired claim and commits!
        const atReplace = stepDate().toISOString();
        const replaced = await createBook({
          library: makeLibraryRepo(execute, () => new Date(atReplace)),
          principal: p,
          input: { ...bookInput, title: "S04 Replaced Expired Claim" },
          idempotencyKey: expKey,
          at: atReplace,
        });
        assert.ok(replaced.item?.id);
      });

      scenarioResults.S04_duplicate_retry_lost_response = {
        status: "PASS",
        lostResponseInjected: injectedLost,
        recoveredBookId: firstAttempt.item.id,
        expiredClaimReplaced: true,
      };
    }

    // -------------------------------------------------------------------------
    // S05: Lease expiry & takeover + live fence blocking HTTP mutations
    // -------------------------------------------------------------------------
    {
      const acqMs = wallNowMs();
      const repo = makeLibraryRepo(execute, () => new Date(acqMs));
      const ctrl = await withOwner(ownerA, p => repo.getControl(p));
      const op1 = gen.uuid("s05-op1");
      const fence1 = await withOwner(ownerA, p => repo.acquireWriterFence(p, {
        sourceGeneration: ctrl.activeGeneration,
        sourceLibraryRevision: ctrl.libraryRevision,
        operationId: op1,
      }));

      // Live fence blocks deployed HTTP ordinary mutation with 409 LIBRARY_BUSY!
      const blockedHttp = await http.send({
        method: "PATCH",
        path: `/api/v1/books/${g2BookId}`,
        headers: authHeaders(ownerA, { "Content-Type": "application/json" }),
        body: { expectedGeneration: gen2, expectedEntityRevision: 1, title: "Blocked By Fence" },
      });
      assertSanitizedErrorResponse(blockedHttp, 409, "LIBRARY_BUSY", "S05 live fence HTTP block");

      // Competing live acquire fails.
      await withOwner(ownerA, p => assert.rejects(
        repo.acquireWriterFence(p, {
          sourceGeneration: ctrl.activeGeneration,
          sourceLibraryRevision: ctrl.libraryRevision,
          operationId: gen.uuid("s05-op-compete"),
        }),
        PersistenceConflictError,
      ));

      // Renewal extends lease deadline.
      const renewClock = () => new Date(acqMs + 5000);
      const renewed = await withOwner(ownerA, p => makeLibraryRepo(execute, renewClock).renewWriterFence(p, fence1));
      assert.ok(renewed.expiresAt > fence1.expiresAt, "S05: renewWriterFence must extend expiry");

      // Advance controlled clock to exact expiry boundary and race two takeover acquisitions!
      const expiryMs = Date.parse(renewed.expiresAt);
      const exactExpiryClock = () => new Date(expiryMs);
      const tkObs1 = [];
      const tkObs2 = [];
      const barrierS05 = createWriteBarrier("UpdateItem");
      const [tk1, tk2] = await withOwner(ownerA, p => Promise.allSettled([
        makeLibraryRepo(withObservedExecute(execute, tkObs1, barrierS05), exactExpiryClock).acquireWriterFence(p, {
          sourceGeneration: ctrl.activeGeneration,
          sourceLibraryRevision: ctrl.libraryRevision,
          operationId: gen.uuid("s05-takeover-1"),
        }).finally(barrierS05.release),
        makeLibraryRepo(withObservedExecute(execute, tkObs2, barrierS05), exactExpiryClock).acquireWriterFence(p, {
          sourceGeneration: ctrl.activeGeneration,
          sourceLibraryRevision: ctrl.libraryRevision,
          operationId: gen.uuid("s05-takeover-2"),
        }).finally(barrierS05.release),
      ]));
      const tkWins = [tk1, tk2].filter(r => r.status === "fulfilled");
      const tkLosses = [tk1, tk2].filter(r => r.status === "rejected");
      assert.equal(tkWins.length, 1, "S05: exactly one takeover must succeed");
      assert.equal(tkLosses.length, 1, "S05: losing takeover must fail");
      assert.ok(tkLosses[0].reason instanceof PersistenceConflictError);
      const fence2 = tkWins[0].value;
      assert.notEqual(fence2.attemptId, fence1.attemptId);
      const tkOps = [tkObs1.find(o => o.operation === "UpdateItem"), tkObs2.find(o => o.operation === "UpdateItem")].filter(Boolean);
      const overlap = hasOverlap(tkOps);
      const distinctIds = distinctRequestIds(tkOps);

      // Superseded holder cannot renew or release; fence2 releases cleanly (removing activeOperation)!
      await withOwner(ownerA, async p => {
        await assert.rejects(makeLibraryRepo(execute, exactExpiryClock).renewWriterFence(p, renewed), PersistenceConflictError);
        await assert.rejects(makeLibraryRepo(execute, exactExpiryClock).releaseWriterFence(p, renewed), PersistenceConflictError);
        await makeLibraryRepo(execute, exactExpiryClock).releaseWriterFence(p, fence2);
      });

      // Ordinary HTTP mutation succeeds once fence is released.
      const afterRelease = await http.send({
        method: "PATCH",
        path: `/api/v1/books/${g2BookId}`,
        headers: authHeaders(ownerA, { "Content-Type": "application/json" }),
        body: { expectedGeneration: gen2, expectedEntityRevision: 1, title: "S05 Unblocked" },
      });
      assert.equal(afterRelease.status, 200);
      assert.equal(afterRelease.json.item.entityRevision, 2);

      scenarioResults.S05_lease_expiry_takeover = {
        status: !requireRealOverlap || (overlap && distinctIds) ? "PASS" : "PARTIAL",
        overlap,
        distinctIds,
        liveFenceBlockedHttp: true,
        supersededHolderRejected: true,
      };
    }

    // -------------------------------------------------------------------------
    // S06: Stale worker activation & competing activation deliveries
    // -------------------------------------------------------------------------
    let gen3;
    let g3DefaultShelfId;
    let g3BookId;
    {
      // Acquire Worker 1's lease 70s in the past so its 60s expiry is already elapsed at currentMs() (no future timestamps!).
      const nowMs = currentMs();
      const staleMs = nowMs - 70_000;
      const staleRepo = makeLibraryRepo(execute, () => new Date(staleMs));
      const ctrl = await withOwner(ownerA, p => staleRepo.getControl(p));
      const staleGen = gen.uuid("s06-stale-gen");
      const staleOp = gen.uuid("s06-stale-op");
      const atStale = new Date(staleMs).toISOString();
      const staleFence = await withOwner(ownerA, async p => {
        const f = await staleRepo.acquireWriterFence(p, {
          sourceGeneration: ctrl.activeGeneration,
          sourceLibraryRevision: ctrl.libraryRevision,
          operationId: staleOp,
        });
        await staleRepo.stageGeneration(p, {
          generationId: staleGen,
          sourceGeneration: ctrl.activeGeneration,
          sourceLibraryRevision: ctrl.libraryRevision,
          operationId: staleOp,
          attemptId: f.attemptId,
        });
        await putRowIfAbsent(tables.library, makeSyntheticShelfRow(ownerA.libraryPk, staleGen, gen.uuid("s06-sd"), "My Library", true, atStale));
        await staleRepo.markGenerationReady(p, { generationId: staleGen, fence: f });
        return f;
      });

      // Worker 2 takes over at currentMs() (> staleFence.expiresAt) and stages gen3!
      const winRepo = makeLibraryRepo(execute, () => new Date(nowMs));
      gen3 = gen.uuid("s06-gen3");
      g3DefaultShelfId = gen.uuid("s06-g3-def");
      g3BookId = gen.uuid("s06-g3-book");
      const winOp = gen.uuid("s06-win-op");
      const atWin = new Date(nowMs).toISOString();
      const winFence = await withOwner(ownerA, async p => {
        const f = await winRepo.acquireWriterFence(p, {
          sourceGeneration: ctrl.activeGeneration,
          sourceLibraryRevision: ctrl.libraryRevision,
          operationId: winOp,
        });
        await winRepo.stageGeneration(p, {
          generationId: gen3,
          sourceGeneration: ctrl.activeGeneration,
          sourceLibraryRevision: ctrl.libraryRevision,
          operationId: winOp,
          attemptId: f.attemptId,
        });
        await putRowIfAbsent(tables.library, makeSyntheticShelfRow(ownerA.libraryPk, gen3, g3DefaultShelfId, "My Library", true, atWin));
        await putRowIfAbsent(tables.library, makeSyntheticBookRow(ownerA.libraryPk, gen3, g3DefaultShelfId, g3BookId, 1, atWin));
        await winRepo.markGenerationReady(p, { generationId: gen3, fence: f });
        return f;
      });

      // Stale worker attempts activation -> MUST fail!
      await withOwner(ownerA, p => assert.rejects(
        winRepo.activateGeneration(p, { generationId: staleGen, fence: staleFence }),
        PersistenceConflictError,
      ));

      // Duplicate competing activation deliveries for winFence (with deterministic lost-response fault on winner)!
      const actObs1 = [];
      const actObs2 = [];
      const barrierS06 = createWriteBarrier("TransactWriteItems");
      let lostInjected = false;
      const makeFaultyActExec = bucket => async (op, inp, hooks) => {
        await barrierS06.wait(op);
        const obs = { operation: op };
        bucket.push(obs);
        try {
          const res = await execute(op, inp, {
            onDispatch: t => { obs.dispatchedAt = t; hooks?.onDispatch?.(t); },
            onSettle: meta => { Object.assign(obs, meta); hooks?.onSettle?.(meta); },
          });
          if (op === "TransactWriteItems" && !lostInjected) {
            lostInjected = true;
            throw Object.assign(new Error("Simulated lost activation response"), { name: "TimeoutError" });
          }
          return res;
        } catch (error) {
          obs.errorName = obs.errorName ?? error.name;
          throw error;
        }
      };
      const [a1, a2] = await withOwner(ownerA, p => Promise.allSettled([
        makeLibraryRepo(makeFaultyActExec(actObs1), () => new Date(nowMs)).activateGeneration(p, { generationId: gen3, fence: winFence }).finally(barrierS06.release),
        makeLibraryRepo(makeFaultyActExec(actObs2), () => new Date(nowMs)).activateGeneration(p, { generationId: gen3, fence: winFence }).finally(barrierS06.release),
      ]));
      assert.equal(lostInjected, true, "S06: lost-response fault must have triggered on the winning activation");
      const actFulfilled = [a1, a2].filter(r => r.status === "fulfilled").map(r => r.value);
      const actRejected = [a1, a2].filter(r => r.status === "rejected").map(r => r.reason);
      assert.ok(actFulfilled.length >= 1, "S06: at least one competing activation delivery must succeed");
      const winnerReceipt = actFulfilled[0];
      assert.equal(winnerReceipt.activeGeneration, gen3);
      assert.equal(winnerReceipt.libraryRevision, ctrl.libraryRevision + 1, "S06: libraryRevision must increment once");
      for (const receipt of actFulfilled.slice(1)) {
        assert.deepEqual(receipt, winnerReceipt, "S06: duplicate activation deliveries must converge on identical receipt");
      }
      for (const err of actRejected) {
        assert.ok(err instanceof PersistenceConflictError, `S06: unexpected activation rejection ${err?.name}`);
        // A competing delivery canceled by in-flight TransactionConflict must converge on retry without double increment.
        const recovered = await withOwner(ownerA, p => winRepo.activateGeneration(p, { generationId: gen3, fence: winFence }));
        assert.deepEqual(recovered, winnerReceipt, "S06: retry after activation conflict must converge on identical receipt");
      }
      const actOps = [actObs1.find(o => o.operation === "TransactWriteItems"), actObs2.find(o => o.operation === "TransactWriteItems")].filter(Boolean);
      const overlap = hasOverlap(actOps);
      const distinctIds = distinctRequestIds(actOps);

      scenarioResults.S06_stale_worker_activation = {
        status: !requireRealOverlap || (overlap && distinctIds) ? "PASS" : "PARTIAL",
        overlap,
        distinctIds,
        lostResponseInjected: lostInjected,
        staleWorkerRejected: true,
        convergedAfterConflict: actRejected.length > 0,
        activatedGeneration: gen3,
      };
    }

    // -------------------------------------------------------------------------
    // S07: Partial staging (unready generation cannot activate; active state intact)
    // -------------------------------------------------------------------------
    {
      const repo = makeLibraryRepo();
      const ctrlBefore = await withOwner(ownerA, p => repo.getControl(p));
      const partialGen = gen.uuid("s07-partial");
      const partialOp = gen.uuid("s07-op");
      const atPartial = stepDate().toISOString();
      await withOwner(ownerA, async p => {
        const fence = await repo.acquireWriterFence(p, {
          sourceGeneration: ctrlBefore.activeGeneration,
          sourceLibraryRevision: ctrlBefore.libraryRevision,
          operationId: partialOp,
        });
        await repo.stageGeneration(p, {
          generationId: partialGen,
          sourceGeneration: ctrlBefore.activeGeneration,
          sourceLibraryRevision: ctrlBefore.libraryRevision,
          operationId: partialOp,
          attemptId: fence.attemptId,
        });
        // Write 1 partial row and DO NOT call markGenerationReady!
        await putRowIfAbsent(tables.library, makeSyntheticBookRow(ownerA.libraryPk, partialGen, g3DefaultShelfId, gen.uuid("s07-b"), 99, atPartial));
        await assert.rejects(
          repo.activateGeneration(p, { generationId: partialGen, fence }),
          PersistenceConflictError,
        );
        await repo.releaseWriterFence(p, fence);
      });

      const ctrlAfter = await withOwner(ownerA, p => repo.getControl(p));
      assert.equal(ctrlAfter.activeGeneration, ctrlBefore.activeGeneration);
      assert.equal(ctrlAfter.libraryRevision, ctrlBefore.libraryRevision);
      const httpCheck = await http.send({ method: "GET", path: "/api/v1/library", headers: { Cookie: ownerA.cookieHeader } });
      assert.equal(httpCheck.status, 200);
      assert.equal(httpCheck.json.library.generationId, gen3);
      assert.equal(httpCheck.json.items.some(i => i.kind === "book" && i.resource.title === "WP022 Book 99"), false);

      scenarioResults.S07_partial_staging = {
        status: "PASS",
        unreadyActivationRejected: true,
        activeGenerationUntouched: true,
      };
    }

    // -------------------------------------------------------------------------
    // S08: Shelf-name race (HTTP concurrent create + repo concurrent rename vs create)
    // -------------------------------------------------------------------------
    let racedShelfId;
    {
      // 8a. Deployed HTTP simultaneous case-collision race (max-2 burst).
      const [r1, r2] = await http.racePair(
        {
          method: "POST",
          path: "/api/v1/bookshelves",
          headers: authHeaders(ownerA, { "Content-Type": "application/json", "Idempotency-Key": `s08-a-${gen.uuid("s08a")}` }),
          body: { expectedGeneration: gen3, name: "Qualify Café" },
        },
        {
          method: "POST",
          path: "/api/v1/bookshelves",
          headers: authHeaders(ownerA, { "Content-Type": "application/json", "Idempotency-Key": `s08-b-${gen.uuid("s08b")}` }),
          body: { expectedGeneration: gen3, name: "  QUALIFY CAFE\u0301  " },
        },
      );
      const httpWins = [r1, r2].filter(r => r.status === 201);
      const httpLosses = [r1, r2].filter(r => r.status === 409);
      assert.equal(httpWins.length, 1, `S08 HTTP race expected 1 winner, got ${JSON.stringify([r1.status, r2.status])}`);
      assert.equal(httpLosses.length, 1);
      assert.ok(["BOOKSHELF_NAME_CONFLICT", "STALE_LIBRARY_REVISION", "LIBRARY_BUSY"].includes(httpLosses[0].json?.code));
      assertSanitizedErrorResponse(httpLosses[0], 409, httpLosses[0].json.code, "S08 HTTP race loser");
      racedShelfId = httpWins[0].json.item.id;

      // 8b. Direct-repo concurrent rename vs create targeting the same normalized name!
      const obsRen = [];
      const obsCre = [];
      const barrierS08 = createWriteBarrier("TransactWriteItems");
      const atS08 = stepDate().toISOString();
      const [renRes, creRes] = await withOwner(ownerA, p => Promise.allSettled([
        renameBookshelf({
          library: makeLibraryRepo(withObservedExecute(execute, obsRen, barrierS08)),
          principal: p,
          bookshelfId: racedShelfId,
          input: { expectedGeneration: gen3, expectedEntityRevision: 0, name: "Shared Target" },
          at: atS08,
        }).finally(barrierS08.release),
        createBookshelf({
          library: makeLibraryRepo(withObservedExecute(execute, obsCre, barrierS08)),
          principal: p,
          input: { expectedGeneration: gen3, name: "  SHARED TARGET  " },
          idempotencyKey: `s08-cre-${gen.uuid("s08c")}`,
          at: atS08,
        }).finally(barrierS08.release),
      ]));
      const repoWins = [renRes, creRes].filter(r => r.status === "fulfilled");
      const repoLosses = [renRes, creRes].filter(r => r.status === "rejected");
      assert.equal(repoWins.length, 1, "S08: rename vs create collision must have exactly 1 winner");
      assert.equal(repoLosses.length, 1);
      assert.ok(["BOOKSHELF_NAME_CONFLICT", "STALE_LIBRARY_REVISION", "LIBRARY_BUSY"].includes(repoLosses[0].reason?.code));
      const txOps = [obsRen.find(o => o.operation === "TransactWriteItems"), obsCre.find(o => o.operation === "TransactWriteItems")].filter(Boolean);
      const overlap = hasOverlap(txOps);
      const distinctIds = distinctRequestIds(txOps);

      scenarioResults.S08_shelf_name_race = {
        status: !requireRealOverlap || (overlap && distinctIds) ? "PASS" : "PARTIAL",
        overlap,
        distinctIds,
        httpLoserCode: httpLosses[0].json.code,
        repoLoserCode: repoLosses[0].reason?.code,
      };
    }

    // -------------------------------------------------------------------------
    // S09: Structural delete race (deleteBookshelf vs concurrent Book write + 97-book bound)
    // -------------------------------------------------------------------------
    {
      // Create a fresh shelf & 1 Book on it.
      const s09ShelfRes = await http.send({
        method: "POST",
        path: "/api/v1/bookshelves",
        headers: authHeaders(ownerA, { "Content-Type": "application/json", "Idempotency-Key": `s09-sh-${gen.uuid("s09s")}` }),
        body: { expectedGeneration: gen3, name: "S09 Structural Race" },
      });
      assert.equal(s09ShelfRes.status, 201);
      const s09ShelfId = s09ShelfRes.json.item.id;

      const s09BookRes = await http.send({
        method: "POST",
        path: "/api/v1/books",
        headers: authHeaders(ownerA, { "Content-Type": "application/json", "Idempotency-Key": `s09-bk-${gen.uuid("s09b")}` }),
        body: {
          expectedGeneration: gen3, title: "S09 Contended Book", author: "WP-022", pages: 150, progress: 0,
          status: "not-started", bookshelfId: s09ShelfId,
        },
      });
      assert.equal(s09BookRes.status, 201);
      const s09BookId = s09BookRes.json.item.id;

      // Race structural deleteBookshelf(s09ShelfId) vs updateBook(s09BookId) in real DynamoDB!
      const obsDel = [];
      const obsUpd = [];
      const barrierS09 = createWriteBarrier("TransactWriteItems");
      const atS09 = stepDate().toISOString();
      const [delRace, updRace] = await withOwner(ownerA, p => Promise.allSettled([
        deleteBookshelf({
          library: makeLibraryRepo(withObservedExecute(execute, obsDel, barrierS09)),
          principal: p,
          bookshelfId: s09ShelfId,
          input: { expectedGeneration: gen3, expectedEntityRevision: 0 },
          idempotencyKey: `s09-del-${gen.uuid("s09d")}`,
          at: atS09,
        }).finally(barrierS09.release),
        updateBook({
          library: makeLibraryRepo(withObservedExecute(execute, obsUpd, barrierS09)),
          principal: p,
          bookId: s09BookId,
          input: { expectedGeneration: gen3, expectedEntityRevision: 0, progress: 25, status: "currently-reading" },
          at: atS09,
        }).finally(barrierS09.release),
      ]));
      const raceWins = [delRace, updRace].filter(r => r.status === "fulfilled");
      const raceLosses = [delRace, updRace].filter(r => r.status === "rejected");
      assert.equal(raceWins.length, 1, "S09: deleteBookshelf vs updateBook must have exactly 1 winner");
      assert.equal(raceLosses.length, 1);
      assert.ok(
        ["RESOURCE_NOT_FOUND", "STALE_ENTITY_REVISION", "STALE_LIBRARY_REVISION", "LIBRARY_BUSY"].includes(raceLosses[0].reason?.code),
        `S09: unexpected loser code ${raceLosses[0].reason?.code}`,
      );
      const txOps = [obsDel.find(o => o.operation === "TransactWriteItems"), obsUpd.find(o => o.operation === "TransactWriteItems")].filter(Boolean);
      const overlap = hasOverlap(txOps);
      const distinctIds = distinctRequestIds(txOps);

      // Verify post-race invariant: if delete won, book is on default shelf; if update won, fresh delete succeeds!
      const bookCheck = await http.send({
        method: "GET",
        path: `/api/v1/books/${s09BookId}`,
        headers: { Cookie: ownerA.cookieHeader },
      });
      assert.equal(bookCheck.status, 200);
      if (delRace.status === "fulfilled") {
        assert.equal(bookCheck.json.item.bookshelfId, g3DefaultShelfId);
        assert.equal(bookCheck.json.item.entityRevision, 1);
      } else {
        assert.equal(bookCheck.json.item.bookshelfId, s09ShelfId);
        assert.equal(bookCheck.json.item.entityRevision, 1);
        const followDel = await http.send({
          method: "POST",
          path: `/api/v1/bookshelves/${s09ShelfId}/delete`,
          headers: authHeaders(ownerA, { "Content-Type": "application/json", "Idempotency-Key": `s09-fd-${gen.uuid("s09fd")}` }),
          body: { expectedGeneration: gen3, expectedEntityRevision: 0 },
        });
        assert.equal(followDel.status, 200);
        assert.equal(followDel.json.reassignedBookCount, 1);
      }

      // Over-threshold 97-Book shelf rejection -> 409 STRUCTURAL_OPERATION_UNAVAILABLE, zero partial writes.
      const overShelfRes = await http.send({
        method: "POST",
        path: "/api/v1/bookshelves",
        headers: authHeaders(ownerA, { "Content-Type": "application/json", "Idempotency-Key": `s09-ov-${gen.uuid("s09ov")}` }),
        body: { expectedGeneration: gen3, name: "S09 Over 97" },
      });
      assert.equal(overShelfRes.status, 201);
      const overShelfId = overShelfRes.json.item.id;
      const seedAt = stepDate().toISOString();
      const overBookIds = [];
      for (let i = 0; i < LIBRARY_LIMITS.inPlaceShelfReassignments + 1; i += 1) {
        const id = gen.uuid(`s09-97-${i}`);
        overBookIds.push(id);
        await putRowIfAbsent(tables.library, makeSyntheticBookRow(ownerA.libraryPk, gen3, overShelfId, id, 200 + i, seedAt));
      }
      const overDel = await http.send({
        method: "POST",
        path: `/api/v1/bookshelves/${overShelfId}/delete`,
        headers: authHeaders(ownerA, { "Content-Type": "application/json", "Idempotency-Key": `s09-od-${gen.uuid("s09od")}` }),
        body: { expectedGeneration: gen3, expectedEntityRevision: 0 },
      });
      assertSanitizedErrorResponse(overDel, 409, "STRUCTURAL_OPERATION_UNAVAILABLE", "S09 over-threshold delete");
      const sampleRow = await execute("GetItem", {
        TableName: tables.library,
        Key: { pk: ownerA.libraryPk, sk: libraryBookKey(gen3, overBookIds[0]) },
        ConsistentRead: true,
      });
      assert.equal(sampleRow.Item?.bookshelfId, overShelfId);
      assert.equal(sampleRow.Item?.entityRevision, 0);

      scenarioResults.S09_structural_delete_race = {
        status: !requireRealOverlap || (overlap && distinctIds) ? "PASS" : "PARTIAL",
        overlap,
        distinctIds,
        winner: delRace.status === "fulfilled" ? "deleteBookshelf" : "updateBook",
        loserCode: raceLosses[0].reason?.code,
        overThresholdRejectedZeroPartialWrites: true,
      };
    }

    // -------------------------------------------------------------------------
    // S10: Cross-owner probes (Edge + Direct API + Repository)
    // -------------------------------------------------------------------------
    {
      const pageA = await http.send({
        method: "GET",
        path: "/api/v1/books?limit=1",
        headers: { Cookie: ownerA.cookieHeader },
      });
      assert.equal(pageA.status, 200);
      assert.ok(pageA.json.nextCursor, "S10: expected nextCursor from Owner A books");

      const edgeCrossBook = await http.send({
        method: "GET",
        path: `/api/v1/books/${g3BookId}`,
        headers: { Cookie: ownerB.cookieHeader },
        originType: "edge",
      });
      assertSanitizedErrorResponse(edgeCrossBook, 404, "RESOURCE_NOT_FOUND", "S10 edge cross-owner book");

      const directCrossBook = await http.send({
        method: "GET",
        path: `/api/v1/books/${g3BookId}`,
        headers: { Cookie: ownerB.cookieHeader },
        originType: "direct",
      });
      assertSanitizedErrorResponse(directCrossBook, 404, "RESOURCE_NOT_FOUND", "S10 direct cross-owner book");

      const crossCursor = await http.send({
        method: "GET",
        path: `/api/v1/books?limit=1&cursor=${encodeURIComponent(pageA.json.nextCursor)}`,
        headers: { Cookie: ownerB.cookieHeader },
      });
      assertSanitizedErrorResponse(crossCursor, 400, "INVALID_CURSOR", "S10 cross-owner cursor");

      const crossDeleteShelf = await http.send({
        method: "POST",
        path: `/api/v1/bookshelves/${racedShelfId}/delete`,
        headers: authHeaders(ownerB, { "Content-Type": "application/json", "Idempotency-Key": `s10-cd-${gen.uuid("s10cd")}` }),
        body: { expectedGeneration: genB, expectedEntityRevision: 0 },
      });
      assertSanitizedErrorResponse(crossDeleteShelf, 404, "RESOURCE_NOT_FOUND", "S10 cross-owner delete shelf");

      const directUnauth = await http.send({
        method: "GET",
        path: "/api/v1/library",
        originType: "direct",
      });
      assertSanitizedErrorResponse(directUnauth, 401, "AUTH_REQUIRED", "S10 direct unauth");

      scenarioResults.S10_cross_owner_probes = {
        status: "PASS",
        edgeAndDirectParityVerified: true,
        crossOwnerCursorRejected: true,
      };
    }

    // -------------------------------------------------------------------------
    // S11: Coherent pagination during activation (HTTP cursor + repo whole-snapshot)
    // -------------------------------------------------------------------------
    {
      // 11a. Deployed HTTP paged cursor invalidated by generation activation!
      const p1 = await http.send({
        method: "GET",
        path: "/api/v1/books?limit=1",
        headers: { Cookie: ownerA.cookieHeader },
      });
      assert.equal(p1.status, 200);
      assert.ok(p1.json.nextCursor);

      const repo = makeLibraryRepo();
      const ctrlBefore = await withOwner(ownerA, p => repo.getControl(p));
      const gen4 = gen.uuid("s11-gen4");
      const g4Def = gen.uuid("s11-g4-def");
      const g4Book = gen.uuid("s11-g4-book");
      const op4 = gen.uuid("s11-op4");
      const ms4 = currentMs();
      const at4 = new Date(ms4).toISOString();
      const activateGen4 = () => withOwner(ownerA, async p => {
        const r4 = makeLibraryRepo(execute, () => new Date(ms4));
        const f = await r4.acquireWriterFence(p, {
          sourceGeneration: ctrlBefore.activeGeneration,
          sourceLibraryRevision: ctrlBefore.libraryRevision,
          operationId: op4,
        });
        await r4.stageGeneration(p, {
          generationId: gen4,
          sourceGeneration: ctrlBefore.activeGeneration,
          sourceLibraryRevision: ctrlBefore.libraryRevision,
          operationId: op4,
          attemptId: f.attemptId,
        });
        await putRowIfAbsent(tables.library, makeSyntheticShelfRow(ownerA.libraryPk, gen4, g4Def, "My Library", true, at4));
        await putRowIfAbsent(tables.library, makeSyntheticBookRow(ownerA.libraryPk, gen4, g4Def, g4Book, 400, at4));
        await r4.markGenerationReady(p, { generationId: gen4, fence: f });
        return r4.activateGeneration(p, { generationId: gen4, fence: f });
      });

      // 11b. Direct-repo whole-snapshot read with mid-read activation injected after first Query!
      let midReadActivated = false;
      const interleavedExecute = async (operation, input, hooks) => {
        const res = await execute(operation, input, hooks);
        if (operation === "Query" && !midReadActivated && input.ExpressionAttributeValues?.[":pk"] === ownerA.libraryPk) {
          midReadActivated = true;
          await activateGen4();
        }
        return res;
      };
      const snapshot = await withOwner(ownerA, p => makeLibraryRepo(interleavedExecute).readLibrarySnapshot(p));
      assert.equal(midReadActivated, true, "S11: mid-read activation hook must have fired");
      assert.equal(snapshot.library.generationId, gen4, "S11: snapshot must recover coherent target generation");
      assert.equal(snapshot.items.length, 2, "S11: snapshot must contain only gen4 items (zero mixed items)");
      assert.ok(snapshot.items.some(i => i.kind === "book" && i.resource.id === g4Book));
      assert.ok(snapshot.items.some(i => i.kind === "bookshelf" && i.resource.id === g4Def));

      // Now use the gen3 HTTP continuation cursor -> MUST reject with 409 STALE_GENERATION!
      const stalePage2 = await http.send({
        method: "GET",
        path: `/api/v1/books?limit=1&cursor=${encodeURIComponent(p1.json.nextCursor)}`,
        headers: { Cookie: ownerA.cookieHeader },
      });
      assertSanitizedErrorResponse(stalePage2, 409, "STALE_GENERATION", "S11 mid-pagination activation cursor");

      scenarioResults.S11_coherent_pagination_during_activation = {
        status: "PASS",
        midReadActivationInjected: midReadActivated,
        recoveredGeneration: snapshot.library.generationId,
        recoveredItemCount: snapshot.items.length,
        staleCursorRejected: true,
      };
    }

    // Formal final-state invariant audit across both synthetic owners!
    const auditA = await auditLibraryInvariants(execute, tables.library, ownerA.libraryPk, { expectedMinimumGenerations: 4 });
    const auditB = await auditLibraryInvariants(execute, tables.library, ownerB.libraryPk, { expectedMinimumGenerations: 1 });

    const allPassed = SCENARIO_IDS.every(id => scenarioResults[id]?.status === "PASS");
    const repeatSummary = {
      repeatIndex: plan.repeatIndex,
      result: allPassed ? "PASS" : "PARTIAL",
      scenarios: scenarioResults,
      invariantAudit: { ownerA: auditA, ownerB: auditB },
    };
    record({ event: "repeat-complete", ...repeatSummary });
    return repeatSummary;
  } finally {
    const cleanup = await cleanQualificationFixtures(execute, tables, ownerSpecs);
    record({ event: "repeat-cleanup", repeatIndex: plan.repeatIndex, ...cleanup });
  }
}

export async function runQualificationSuite({
  execute,
  http,
  tables = DEFAULT_TABLES,
  seed = "wp022-default",
  repeats = 1,
  baseTimestamp,
  record = () => {},
  requireRealOverlap = true,
}) {
  assert.ok(Number.isInteger(repeats) && repeats >= 1 && repeats <= 10, "repeats must be an integer between 1 and 10.");
  const syncWallClock = baseTimestamp === undefined;
  const results = [];
  for (let i = 0; i < repeats; i += 1) {
    // Backdate live seeded sessions by 60s so minor workstation-to-Lambda NTP skew never causes 401 AUTH_REQUIRED.
    const createdAt = baseTimestamp ?? new Date(Date.now() - 60_000).toISOString();
    const plan = planRepeatFixtures({ seed, repeatIndex: i, createdAt });
    const res = await runQualificationRepeat({ execute, http, tables, plan, record, requireRealOverlap, syncWallClock });
    results.push(res);
  }
  const passed = results.every(r => r.result === "PASS");
  return {
    result: passed ? "PASS" : "PARTIAL",
    seed,
    repeats,
    scenarioCount: SCENARIO_IDS.length,
    repeatsSummary: results,
  };
}

function runAwsCli(args, env) {
  return JSON.parse(execFileSync("aws", [...args, "--no-cli-pager"], {
    env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 20_000, windowsHide: true,
  }));
}

function developmentAwsContext() {
  const awsEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^AWS_/i.test(name)));
  const { AccessKeyId: accessKeyId, SecretAccessKey: secretAccessKey, SessionToken: sessionToken, Expiration: expiration } =
    runAwsCli(["configure", "export-credentials", "--profile", PROFILE, "--format", "process"], awsEnv);
  assert.ok(sessionToken && Date.parse(expiration) > Date.now() + 300_000, "Fresh approved SSO credentials (>=5m) are required.");
  const scopedEnv = {
    ...awsEnv,
    AWS_CONFIG_FILE: process.platform === "win32" ? "NUL" : "/dev/null",
    AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "true",
    AWS_ACCESS_KEY_ID: accessKeyId,
    AWS_SECRET_ACCESS_KEY: secretAccessKey,
    AWS_SESSION_TOKEN: sessionToken,
  };
  const actor = runAwsCli(["sts", "get-caller-identity", "--region", AUTH_REGION, "--output", "json"], scopedEnv);
  assert.equal(actor.Account, AUTH_ACCOUNT, "Unexpected AWS account.");
  assert.ok(actor.Arn?.startsWith(`arn:aws:sts::${AUTH_ACCOUNT}:assumed-role/${ROLE}/`), "Unexpected AWS maintenance identity.");
  const client = new DynamoDBClient({
    region: AUTH_REGION,
    endpoint: `https://dynamodb.${AUTH_REGION}.amazonaws.com`,
    maxAttempts: 1,
    credentials: { accessKeyId, secretAccessKey, sessionToken },
  });
  return { client, scopedEnv, actor };
}

function inspectCloudWatch(scopedEnv, startTimeIso, endTimeIso) {
  const startMs = Date.parse(startTimeIso);
  const endMs = Date.parse(endTimeIso) + 60_000;
  const eventsRes = runAwsCli([
    "logs", "filter-log-events",
    "--region", AUTH_REGION,
    "--log-group-name", LIBRARY_LOG_NAME,
    "--start-time", String(startMs),
    "--end-time", String(endMs),
    "--limit", "20",
    "--output", "json",
  ], scopedEnv);
  const warnOrErrorEvents = (eventsRes.events ?? []).length;

  const cwMetric = (namespace, metricName, dimName, dimValue, stat = "Sum") => {
    try {
      const res = runAwsCli([
        "cloudwatch", "get-metric-statistics",
        "--region", AUTH_REGION,
        "--namespace", namespace,
        "--metric-name", metricName,
        "--dimensions", `Name=${dimName},Value=${dimValue}`,
        "--start-time", new Date(startMs - 60_000).toISOString(),
        "--end-time", new Date(endMs + 60_000).toISOString(),
        "--period", "60",
        "--statistics", stat,
        "--output", "json",
      ], scopedEnv);
      const pts = res.Datapoints ?? [];
      const total = stat === "Maximum"
        ? Math.max(0, ...pts.map(p => Number(p.Maximum ?? 0)))
        : pts.reduce((a, p) => a + Number(p[stat] ?? 0), 0);
      return { datapoints: pts.length, value: Number(total.toFixed(2)) };
    } catch {
      return { datapoints: 0, value: null };
    }
  };

  return {
    logGroup: LIBRARY_LOG_NAME,
    warnOrErrorEvents,
    dynamodb: {
      consumedReadCapacityUnits: cwMetric("AWS/DynamoDB", "ConsumedReadCapacityUnits", "TableName", LIBRARY_TABLE, "Sum"),
      consumedWriteCapacityUnits: cwMetric("AWS/DynamoDB", "ConsumedWriteCapacityUnits", "TableName", LIBRARY_TABLE, "Sum"),
      transactionConflict: cwMetric("AWS/DynamoDB", "TransactionConflict", "TableName", LIBRARY_TABLE, "Sum"),
    },
    lambda: {
      errors: cwMetric("AWS/Lambda", "Errors", "FunctionName", "shelfstate-v4-dev-library-api", "Sum"),
      throttles: cwMetric("AWS/Lambda", "Throttles", "FunctionName", "shelfstate-v4-dev-library-api", "Sum"),
      maxConcurrentExecutions: cwMetric("AWS/Lambda", "ConcurrentExecutions", "FunctionName", "shelfstate-v4-dev-library-api", "Maximum"),
    },
  };
}

export function parseCliArgs(argv) {
  const mode = argv[0];
  assert.ok(["--execute-development", "--cleanup-development"].includes(mode),
    "Mode must be --execute-development or --cleanup-development.");
  const evidence = argv[1];
  assert.ok(evidence && isAbsolute(evidence), "Supply one absolute private evidence path outside the repository.");
  let seed = "wp022-dev";
  let repeats = 3;
  for (let i = 2; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    assert.ok(value !== undefined, `Missing value for ${flag}`);
    if (flag === "--seed") seed = value;
    else if (flag === "--repeats") {
      repeats = Number(value);
      assert.ok(Number.isInteger(repeats) && repeats >= 1 && repeats <= 10, "--repeats must be 1..10.");
    } else {
      throw new assert.AssertionError({ message: `Unknown argument: ${flag}` });
    }
  }
  return { mode, evidence, seed, repeats };
}

async function main(argv) {
  const { mode, evidence, seed, repeats } = parseCliArgs(argv);
  const root = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
  const directory = realpathSync(dirname(evidence));
  const fromRepo = relative(root, directory);
  assert.ok(isAbsolute(fromRepo) || fromRepo === ".." || fromRepo.startsWith(`..${sep}`),
    "Keep private qualification evidence outside the repository.");
  const evidencePath = resolve(directory, relative(dirname(evidence), evidence));

  let recoveryOwners = null;
  if (mode === "--cleanup-development") {
    assert.equal(realpathSync(evidencePath), evidencePath, "Recovery must use the exact original evidence file.");
    const lines = readFileSync(evidencePath, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const header = lines[0];
    assert.equal(header.schema, QUALIFICATION_SCHEMA, "Unexpected qualification evidence schema.");
    assert.equal(header.target?.account, AUTH_ACCOUNT, "Unexpected evidence account.");
    assert.equal(header.target?.region, AUTH_REGION, "Unexpected evidence region.");
    assert.ok(isDeepStrictEqual(header.target?.tables, DEFAULT_TABLES), "Unexpected evidence tables.");
    assert.ok(Number.isSafeInteger(header.ownerPid) && header.ownerPid > 1, "Original process PID missing.");
    assert.throws(() => process.kill(header.ownerPid, 0), { code: "ESRCH" }, "Original qualification process may still be active.");
    recoveryOwners = lines
      .filter(entry => entry.event === "repeat-keys-verified-unused")
      .flatMap(entry => entry.owners ?? []);
    assert.ok(recoveryOwners.length > 0, "No journaled owner plans found for cleanup recovery.");
  }

  const { client, scopedEnv } = developmentAwsContext();
  const metrics = createMetricsCollector();
  const port = createDynamoQualificationPort(client, metrics);
  const handle = openSync(evidencePath, recoveryOwners ? "a" : "ax", 0o600);
  const record = value => {
    appendFileSync(handle, `${JSON.stringify(value)}\n`);
    fsyncSync(handle);
  };

  try {
    if (recoveryOwners) {
      const cleanup = await cleanQualificationFixtures(port.execute, DEFAULT_TABLES, recoveryOwners);
      record({ event: "cleanup-recovery", ...cleanup });
      console.log(JSON.stringify({ result: "CLEANUP_VERIFIED", ...cleanup }, null, 2));
      return;
    }

    const startedAt = new Date().toISOString();
    record({
      schema: QUALIFICATION_SCHEMA,
      target: { account: AUTH_ACCOUNT, region: AUTH_REGION, tables: DEFAULT_TABLES, edgeOrigin: APPLICATION_ORIGIN },
      ownerPid: process.pid,
      seed,
      repeats,
      startedAt,
    });
    const http = createHttpQualificationClient({ metrics });
    const suite = await runQualificationSuite({
      execute: port.execute,
      http,
      tables: DEFAULT_TABLES,
      seed,
      repeats,
      record,
      requireRealOverlap: true,
    });
    await delay(5000);
    const finishedAt = new Date().toISOString();
    const cloudwatch = inspectCloudWatch(scopedEnv, startedAt, finishedAt);
    const summary = {
      ...suite,
      startedAt,
      finishedAt,
      metrics: metrics.summarize(),
      cloudwatch,
    };
    record({ event: "qualification-summary", ...summary });
    assert.equal(cloudwatch.warnOrErrorEvents, 0,
      `Expected 0 WARN/ERROR Lambda log events, observed ${cloudwatch.warnOrErrorEvents}`);
    console.log(JSON.stringify(summary, null, 2));
    if (summary.result !== "PASS") process.exitCode = 2;
  } finally {
    closeSync(handle);
    port.close();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => {
    const type = /^[A-Za-z]+(?:Error|Exception)$/.test(error.name) ? error.name : "UnexpectedError";
    const detail = error instanceof assert.AssertionError ? error.message.split("\n", 1)[0] : error.message;
    console.error(JSON.stringify({ result: "STOPPED", type, detail }));
    process.exitCode = 1;
  });
}
