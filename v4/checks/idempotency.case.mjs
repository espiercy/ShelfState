import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createApplicationSessions } from "../backend/auth/application-session.mjs";
import {
  createIdempotencyClaim, identifyIdempotentRequest, inspectIdempotency, settleIdempotencyClaim,
} from "../backend/domain/idempotency.mjs";
import { PersistenceConflictError } from "../backend/persistence/identity-account-repository.mjs";
import { createLibraryRepository, SYNTHETIC_IDEMPOTENCY_OPERATION } from "../backend/persistence/library-repository.mjs";
import { createSession, generateOpaqueIdentifier } from "../contracts/identity-session.mjs";
import { LIBRARY_ITEM_TYPES, libraryIdempotencyProofKey } from "../contracts/library-persistence.mjs";
import { createMemoryPort } from "./support/persistence-memory.mjs";

const OWNER = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const SOURCE = "00000000-0000-4000-8000-000000000003";
const TARGET = "ABCDEF00-ABCD-1ABC-8ABC-1234567890AB";
const OPERATION = "00000000-0000-4000-8000-000000000005";
const AT = "2026-12-15T16:00:00.501Z";
const SETTLED = "2026-12-15T16:00:01.000Z";
const LAST = "2026-12-16T16:00:00.500Z";
const EXPIRED = "2026-12-16T16:00:00.501Z";
const KEY = "synthetic-request_1.~";
const COMMAND = {
  operationType: "shelf.delete", idempotencyKey: KEY, targetId: TARGET, content: null,
  preconditions: { expectedGeneration: SOURCE, expectedEntityRevision: 2 },
};
const NO_CONTENT = { kind: "NO_CONTENT" };
const TABLE = "library-idempotency-test";

function withPrincipal(use, { userId = OWNER, role = "USER", status = "ACTIVE", accountVersion = 1 } = {}) {
  const sessionIdentifier = generateOpaqueIdentifier();
  const session = createSession({
    userId, sessionIdentifier, sessionVersion: 1, cognitoSubject: "synthetic-identity", csrfToken: generateOpaqueIdentifier(),
    serverTokenBundle: "{}", createdAt: AT, authenticatedAt: AT,
    idleExpiresAt: "2026-12-15T17:00:00.000Z", absoluteExpiresAt: "2026-12-15T17:00:00.000Z",
  });
  const auth = createApplicationSessions({
    sessions: { getValidSession: async ({ sessionIdentifier: supplied }) => supplied === sessionIdentifier ? session : undefined },
    accounts: { getAccount: async () => ({ userId, role, status, sessionVersion: accountVersion }) },
    now: () => new Date(AT),
  });
  return auth.withAuthenticatedPrincipal(sessionIdentifier, use);
}

test("the key gate matches the approved OpenAPI alphabet and bounds", async () => {
  const api = JSON.parse(await readFile(new URL("../contracts/api.openapi.json", import.meta.url), "utf8"));
  const schema = api.components.parameters.IdempotencyKey.schema;
  const approved = new RegExp(schema.pattern);
  await withPrincipal((principal) => {
    for (const key of ["0", "Ab9._~-", KEY, "Z".repeat(schema.maxLength)]) {
      assert.match(key, approved);
      const request = identifyIdempotentRequest(principal, { ...COMMAND, idempotencyKey: key });
      const digest = createHash("sha256").update(key).digest("hex");
      assert.equal(request.sk, `IDEMPOTENCY#shelf.delete#${digest}`);
    }
    for (const key of ["", "Z".repeat(schema.maxLength + 1), " a", "a ", "a\n", "a\r", "one,two", "a+b", "a#b",
      "a/b", "a=b", "é", "🙂", ["valid"], 1, null]) {
      assert.throws(() => identifyIdempotentRequest(principal, { ...COMMAND, idempotencyKey: key }), /request key/);
    }
  });
});

test("fingerprint version one sorts JSON objects and preserves semantic values and array order", () => withPrincipal((principal) => {
  const command = { ...COMMAND, content: { z: [{ b: "Café", a: 0 }, false], a: { "2": true, "10": null } } };
  const reordered = {
    ...command, content: { a: { "10": null, "2": true }, z: [{ a: -0, b: "Café" }, false] },
    preconditions: { expectedEntityRevision: 2, expectedGeneration: SOURCE },
  };
  const vector = '{"content":{"a":{"10":null,"2":true},"z":[{"a":0,"b":"Café"},false]},'
    + `"operationType":"shelf.delete","preconditions":{"expectedEntityRevision":2,"expectedGeneration":"${SOURCE}"},`
    + `"targetId":"${TARGET}","version":1}`;
  const request = identifyIdempotentRequest(principal, command);
  assert.equal(request.fingerprintVersion, 1);
  assert.equal(request.fingerprint, createHash("sha256").update(vector).digest("hex"));
  assert.equal(identifyIdempotentRequest(principal, reordered).fingerprint, request.fingerprint);
  reordered.content.z.reverse();
  assert.notEqual(identifyIdempotentRequest(principal, reordered).fingerprint, request.fingerprint);
  assert.equal(Object.isFrozen(request), true);
}));

test("all request identity inputs participate without widening owner scope", () => withPrincipal((principal) => {
  const request = identifyIdempotentRequest(principal, COMMAND);
  for (const changed of [
    { operationType: "shelf.rename" }, { targetId: TARGET.toLowerCase() }, { targetId: null },
    { content: {} }, { content: { name: "Poetry" } },
    { preconditions: { ...COMMAND.preconditions, expectedEntityRevision: 3 } },
    { preconditions: { ...COMMAND.preconditions, expectedGeneration: OTHER } },
  ]) {
    assert.notEqual(identifyIdempotentRequest(principal, { ...COMMAND, ...changed }).fingerprint, request.fingerprint);
  }
  for (const key of ["content", "preconditions", "targetId"]) {
    const command = { ...COMMAND };
    delete command[key];
    assert.throws(() => identifyIdempotentRequest(principal, command), /fields/);
  }
  assert.throws(() => identifyIdempotentRequest(principal, { ...COMMAND, userId: OTHER }), /fields/);
}));

test("fingerprinting rejects non-JSON, unsafe, and over-budget input without evaluating accessors", () => withPrincipal((principal) => {
  const getter = Object.defineProperty({}, "notes", { enumerable: true, get() { assert.fail("Accessor executed"); } });
  const values = [undefined, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 1n, () => {}, new Date(AT),
    Buffer.from("sample"), "\ud800", [, 1], Object.assign([1], { extra: 2 }),
    JSON.parse('{"__proto__":1}'), { [Symbol("hidden")]: 1 }, getter, { a: "é".repeat(17_000) },
    { a: "x".repeat(17_000), b: "x".repeat(17_000) }, { a: Array(1024).fill(0) }];
  const cycle = {};
  cycle.self = cycle;
  for (const value of [...values, cycle]) {
    assert.throws(() => identifyIdempotentRequest(principal, { ...COMMAND, content: { value } }), TypeError);
  }
}));

test("request scope requires the live server principal and separates owners and operation types", async () => {
  assert.throws(() => identifyIdempotentRequest({ userId: OWNER, role: "ADMIN" }, COMMAND), /authenticated server principal/);
  let escaped;
  await withPrincipal(async (owner) => {
    const request = identifyIdempotentRequest(owner, COMMAND);
    escaped = request;
    const item = createIdempotencyClaim(request, AT);
    const anotherOperation = identifyIdempotentRequest(owner, { ...COMMAND, operationType: "book.create" });
    assert.notEqual(anotherOperation.sk, request.sk);
    assert.throws(() => inspectIdempotency(anotherOperation, item, AT), /scope/);
    assert.throws(() => inspectIdempotency({ ...request }, item, AT), /authenticated server principal/);
    await withPrincipal((other) => {
      const foreign = identifyIdempotentRequest(other, COMMAND);
      assert.equal(request.sk, foreign.sk);
      assert.notEqual(request.pk, foreign.pk);
      assert.throws(() => inspectIdempotency(foreign, item, AT), /scope/);
    }, { userId: OTHER, role: "ADMIN" });
  });
  assert.throws(() => inspectIdempotency(escaped, undefined, AT), /authenticated server principal/);
  assert.throws(() => createIdempotencyClaim(escaped, AT), /authenticated server principal/);
});

test("first request, in-progress retry, content conflict and original result are distinct", async () => {
  let item;
  const result = { kind: "RESOURCE", statusCode: 201, resourceId: TARGET };
  await withPrincipal((principal) => {
    const request = identifyIdempotentRequest(principal, COMMAND);
    assert.deepEqual(inspectIdempotency(request, undefined, AT), { outcome: "START" });
    const claim = createIdempotencyClaim(request, AT);
    assert.equal(claim.state, "IN_PROGRESS");
    assert.deepEqual(inspectIdempotency(request, claim, AT), { outcome: "IN_PROGRESS", retryAfterSeconds: 1 });
    const conflict = identifyIdempotentRequest(principal, { ...COMMAND, targetId: OTHER });
    assert.deepEqual(inspectIdempotency(conflict, claim, AT), { outcome: "CONFLICT", code: "IDEMPOTENCY_CONFLICT" });
    item = JSON.parse(JSON.stringify(settleIdempotencyClaim(request, claim, claim.claimId, result, SETTLED)));
    assert.equal(item.state, "COMPLETED");
    assert.deepEqual(inspectIdempotency(conflict, item, SETTLED), { outcome: "CONFLICT", code: "IDEMPOTENCY_CONFLICT" });
  });
  await withPrincipal((principal) => {
    const request = identifyIdempotentRequest(principal, COMMAND);
    assert.deepEqual(inspectIdempotency(request, item, SETTLED), { outcome: "REPLAY", result });
  });
  for (const options of [{ status: "DISABLED" }, { accountVersion: 2 }]) {
    assert.equal(await withPrincipal(() => assert.fail("Revoked authentication authorized replay"), options), undefined);
  }
});

test("settlement stores only a bounded result reference or a predefined terminal failure code", () => withPrincipal((principal) => {
  const privateText = "Synthetic private request content";
  const request = identifyIdempotentRequest(principal, { ...COMMAND, content: { notes: privateText } });
  const claim = createIdempotencyClaim(request, AT);
  for (const result of [
    { kind: "OPERATION", operationId: OPERATION }, NO_CONTENT, { kind: "ERROR", code: "STALE_LIBRARY_REVISION" },
    { kind: "ERROR", code: "STRUCTURAL_OPERATION_UNAVAILABLE" },
    { kind: "BOOKSHELF_CREATED", resourceId: TARGET, generationId: SOURCE, libraryRevision: 5, createdAt: AT },
    { kind: "BOOKSHELF_DELETED", deletedBookshelfId: TARGET, destinationBookshelfId: OTHER,
      reassignedBookCount: 96, generationId: SOURCE, libraryRevision: 5 },
  ]) {
    const record = settleIdempotencyClaim(request, claim, claim.claimId, result, SETTLED);
    assert.deepEqual(inspectIdempotency(request, record, SETTLED), { outcome: "REPLAY", result });
    assert.equal(record.state, result.kind === "ERROR" ? "FAILED" : "COMPLETED");
    assert.equal(Object.isFrozen(record.result), true);
    const wire = JSON.stringify(record);
    for (const value of [KEY, privateText, "expectedEntityRevision"]) assert.ok(!wire.includes(value));
    assert.throws(() => settleIdempotencyClaim(request, record, claim.claimId, result, SETTLED), /settlement/);
  }
  for (const result of [
    { kind: "OPERATION", operationId: OPERATION, signedUrl: "https://example.invalid/" },
    { kind: "RESOURCE", statusCode: 201, resourceId: TARGET, body: { notes: privateText } },
    { kind: "RESOURCE", statusCode: 503, resourceId: TARGET },
    { kind: "BOOKSHELF_CREATED", resourceId: TARGET, generationId: SOURCE, libraryRevision: 0, createdAt: AT },
    { kind: "BOOKSHELF_CREATED", resourceId: TARGET, generationId: SOURCE, libraryRevision: 1, createdAt: AT, name: "Leaked" },
    { kind: "BOOKSHELF_DELETED", deletedBookshelfId: TARGET, destinationBookshelfId: TARGET,
      reassignedBookCount: 0, generationId: SOURCE, libraryRevision: 5 },
    { kind: "BOOKSHELF_DELETED", deletedBookshelfId: TARGET, destinationBookshelfId: OTHER,
      reassignedBookCount: 97, generationId: SOURCE, libraryRevision: 5 },
    { kind: "BOOKSHELF_DELETED", deletedBookshelfId: TARGET, destinationBookshelfId: OTHER,
      reassignedBookCount: -1, generationId: SOURCE, libraryRevision: 5 },
    { kind: "BOOKSHELF_DELETED", deletedBookshelfId: TARGET, destinationBookshelfId: OTHER,
      reassignedBookCount: 1, generationId: SOURCE, libraryRevision: 0 },
    { kind: "NO_CONTENT", headers: { "Set-Cookie": "synthetic" } },
    { kind: "ERROR", code: "STALE_LIBRARY_REVISION", message: "Upstream exception and trace" },
    { kind: "ERROR", code: "SERVICE_UNAVAILABLE" },
  ]) {
    assert.throws(() => settleIdempotencyClaim(request, claim, claim.claimId, result, SETTLED), TypeError);
  }
}));

test("expiry is exclusive and an expired or superseded attempt cannot settle", () => withPrincipal((principal) => {
  const request = identifyIdempotentRequest(principal, COMMAND);
  const old = createIdempotencyClaim(request, AT);
  const completed = settleIdempotencyClaim(request, old, old.claimId, NO_CONTENT, LAST);
  assert.equal(old.createdAt, AT);
  assert.equal(old.expiresAt, EXPIRED);
  assert.equal(old.cleanupAfterEpochSeconds, Math.ceil(Date.parse(EXPIRED) / 1000));
  assert.deepEqual(inspectIdempotency(request, old, LAST), { outcome: "IN_PROGRESS", retryAfterSeconds: 1 });
  assert.deepEqual(inspectIdempotency(request, completed, LAST), { outcome: "REPLAY", result: NO_CONTENT });
  assert.deepEqual(inspectIdempotency(request, completed, EXPIRED), { outcome: "EXPIRED", expiredClaimId: old.claimId });
  assert.deepEqual(inspectIdempotency(request, undefined, EXPIRED), { outcome: "START" });
  const different = identifyIdempotentRequest(principal, { ...COMMAND, targetId: OTHER });
  assert.deepEqual(inspectIdempotency(different, old, EXPIRED), { outcome: "EXPIRED", expiredClaimId: old.claimId });
  assert.throws(() => settleIdempotencyClaim(request, old, old.claimId, NO_CONTENT, EXPIRED), /settlement/);
  const replacement = createIdempotencyClaim(request, EXPIRED);
  assert.notEqual(replacement.claimId, old.claimId);
  assert.throws(() => settleIdempotencyClaim(request, replacement, old.claimId, NO_CONTENT, EXPIRED), /settlement/);
  assert.equal(settleIdempotencyClaim(request, replacement, replacement.claimId, NO_CONTENT, EXPIRED).state, "COMPLETED");
}));

test("unsupported and malformed records fail closed before replay or expiry reuse", () => withPrincipal((principal) => {
  const request = identifyIdempotentRequest(principal, COMMAND);
  const claim = createIdempotencyClaim(request, AT);
  assert.throws(() => inspectIdempotency(request, claim, "2026-12-15T16:00:00.500Z"), /precedes/);
  for (const changed of [
    { contractVersion: 2 }, { fingerprintVersion: 2 }, { state: "QUEUED" }, { cleanupAfterEpochSeconds: 1 },
    { result: NO_CONTENT }, { claimId: "unknown" }, { expiresAt: AT }, { pk: `USER#${OTHER}` },
  ]) {
    assert.throws(() => inspectIdempotency(request, { ...claim, ...changed }, EXPIRED), TypeError);
  }
  const terminal = settleIdempotencyClaim(request, claim, claim.claimId, NO_CONTENT, SETTLED);
  assert.throws(() => inspectIdempotency(request, { ...terminal, state: "FAILED" }, SETTLED), /settlement/);
  assert.throws(() => inspectIdempotency(request, { ...terminal, settledAt: EXPIRED }, SETTLED), /settlement/);
}));

function syntheticRequest(principal, content = { marker: "synthetic" }) {
  return identifyIdempotentRequest(principal, {
    operationType: SYNTHETIC_IDEMPOTENCY_OPERATION, idempotencyKey: KEY, targetId: null, content, preconditions: {},
  });
}

function repositoryFixture() {
  const memory = createMemoryPort();
  let clock = AT;
  let transfer = memory.execute;
  return {
    memory,
    repository: createLibraryRepository({ tableName: TABLE, now: () => new Date(clock), execute: (...args) => transfer(...args) }),
    setClock(at) { clock = at; },
    intercept(wrapper) { transfer = (operation, input) => wrapper(operation, input, memory.execute); },
    proofs: () => [...memory.items.values()].filter((item) => item.itemType === LIBRARY_ITEM_TYPES.IDEMPOTENCY_PROOF),
  };
}

test("the first synthetic command commits a guarded settlement and one durable proof together", () => withPrincipal(async (principal) => {
  const { repository, memory, proofs } = repositoryFixture();
  const request = syntheticRequest(principal, { marker: "private-validated-input" });
  assert.deepEqual(await repository.getIdempotency(request), { outcome: "START" });
  const claim = await repository.claimIdempotency(request);
  assert.equal(claim.outcome, "CLAIMED");
  assert.deepEqual(await repository.getIdempotency(request), { outcome: "IN_PROGRESS", retryAfterSeconds: 1 });
  const result = await repository.commitSyntheticIdempotencyMutation(request, claim.claimId);
  assert.deepEqual(result, { kind: "RESOURCE", statusCode: 201, resourceId: proofs()[0].id });
  const { input: transaction } = memory.calls.find(({ operation }) => operation === "TransactWriteItems");
  const [{ Put: settlement }, { Put: proof }] = transaction.TransactItems;
  assert.equal(transaction.TransactItems.length, 2);
  assert.equal(settlement.Item.pk, proof.Item.pk);
  assert.equal(proof.Item.sk, libraryIdempotencyProofKey(result.resourceId));
  assert.equal(proof.ConditionExpression, "attribute_not_exists(#pk)");
  assert.equal(settlement.ConditionExpression, "#type = :type AND #version = :version AND #fingerprintVersion = :fingerprintVersion"
    + " AND #fingerprint = :fingerprint AND #claim = :claim AND #state = :pending"
    + " AND #created = :created AND #expires = :expires AND #expires > :now");
  assert.equal(settlement.ExpressionAttributeValues[":claim"], claim.claimId);
  assert.equal(settlement.ExpressionAttributeValues[":fingerprint"], request.fingerprint);
  assert.equal(settlement.ExpressionAttributeValues[":now"], AT);
  assert.equal(settlement.Item.state, "COMPLETED");
  assert.deepEqual(settlement.Item.result, result);
  assert.ok(!JSON.stringify(transaction).includes("private-validated-input"));
  assert.ok(memory.calls.filter(({ operation }) => operation === "GetItem").every(({ input }) => input.ConsistentRead));
  assert.deepEqual(await repository.claimIdempotency(request), { outcome: "REPLAY", result });
}));

test("competing first claims and duplicate settlements converge on one proof and the original result", () => withPrincipal(async (principal) => {
  const { repository, memory, proofs } = repositoryFixture();
  const request = syntheticRequest(principal);
  const attempts = await Promise.all([repository.claimIdempotency(request), repository.claimIdempotency(request)]);
  assert.equal(memory.calls.filter(({ operation }) => operation === "PutItem").length, 2);
  assert.deepEqual(attempts.map(({ outcome }) => outcome).sort(), ["CLAIMED", "IN_PROGRESS"]);
  const { claimId } = attempts.find(({ outcome }) => outcome === "CLAIMED");
  const result = await Promise.all([
    repository.commitSyntheticIdempotencyMutation(request, claimId), repository.commitSyntheticIdempotencyMutation(request, claimId),
  ]);
  assert.deepEqual(result[0], result[1]);
  assert.equal(memory.calls.filter(({ operation }) => operation === "TransactWriteItems").length, 2);
  assert.equal(proofs().length, 1);
  assert.equal(proofs()[0].id, result[0].resourceId);
}));

test("different inputs conflict against a matching key both before and after settlement", () => withPrincipal(async (principal) => {
  const { repository, memory } = repositoryFixture();
  const request = syntheticRequest(principal);
  const other = syntheticRequest(principal, { marker: "another input" });
  const { claimId } = await repository.claimIdempotency(request);
  const conflict = { outcome: "CONFLICT", code: "IDEMPOTENCY_CONFLICT" };
  assert.deepEqual(await repository.claimIdempotency(other), conflict);
  await assert.rejects(repository.commitSyntheticIdempotencyMutation(other, claimId), PersistenceConflictError);
  await repository.commitSyntheticIdempotencyMutation(request, claimId);
  assert.deepEqual(await repository.claimIdempotency(other), conflict);
  assert.equal(memory.calls.filter(({ operation }) => operation === "PutItem").length, 1);
  assert.equal(memory.calls.filter(({ operation }) => operation === "TransactWriteItems").length, 1);
}));

test("the retained row expires exactly on schedule and can be replaced without TTL cleanup", () => withPrincipal(async (principal) => {
  const { repository, memory, setClock, proofs } = repositoryFixture();
  const request = syntheticRequest(principal);
  const first = await repository.claimIdempotency(request);
  setClock(LAST);
  assert.deepEqual(await repository.getIdempotency(request), { outcome: "IN_PROGRESS", retryAfterSeconds: 1 });
  setClock(EXPIRED);
  assert.deepEqual(await repository.getIdempotency(request), { outcome: "EXPIRED", expiredClaimId: first.claimId });
  await assert.rejects(repository.commitSyntheticIdempotencyMutation(request, first.claimId), PersistenceConflictError);
  const replacements = await Promise.all([repository.claimIdempotency(request), repository.claimIdempotency(request)]);
  assert.deepEqual(replacements.map(({ outcome }) => outcome).sort(), ["CLAIMED", "IN_PROGRESS"]);
  const second = replacements.find(({ outcome }) => outcome === "CLAIMED");
  assert.notEqual(second.claimId, first.claimId);
  const puts = memory.calls.filter(({ operation }) => operation === "PutItem");
  assert.equal(puts.length, 3);
  for (const { input } of puts.slice(1)) {
    assert.equal(input.ConditionExpression, "attribute_not_exists(#pk) OR (#type = :type AND #version = :version"
      + " AND #claim = :priorClaim AND #expires = :priorExpiry AND #expires <= :now)");
    assert.equal(input.ExpressionAttributeValues[":priorClaim"], first.claimId);
    assert.equal(input.ExpressionAttributeValues[":priorExpiry"], EXPIRED);
  }
  await assert.rejects(repository.commitSyntheticIdempotencyMutation(request, first.claimId), PersistenceConflictError);
  assert.equal(memory.calls.filter(({ operation }) => operation === "TransactWriteItems").length, 0);
  await repository.commitSyntheticIdempotencyMutation(request, second.claimId);
  assert.equal(proofs().length, 1);
}));

test("the settlement transaction rolls back the proof when the observed claim is superseded before commit", () => withPrincipal(async (principal) => {
  const { repository, intercept, setClock, proofs } = repositoryFixture();
  const request = syntheticRequest(principal);
  const first = await repository.claimIdempotency(request);
  let replacement;
  intercept(async (operation, input, execute) => {
    if (operation === "TransactWriteItems") {
      setClock(EXPIRED);
      replacement = await repository.claimIdempotency(request);
    }
    return execute(operation, input);
  });
  await assert.rejects(repository.commitSyntheticIdempotencyMutation(request, first.claimId), PersistenceConflictError);
  assert.equal(replacement.outcome, "CLAIMED");
  assert.notEqual(replacement.claimId, first.claimId);
  assert.equal(proofs().length, 0);
  assert.deepEqual(await repository.getIdempotency(request), { outcome: "IN_PROGRESS", retryAfterSeconds: 1 });
}));

test("failure of the proof write condition leaves the original claim pending", () => withPrincipal(async (principal) => {
  const { repository, intercept, proofs } = repositoryFixture();
  const request = syntheticRequest(principal);
  const { claimId } = await repository.claimIdempotency(request);
  let preexisting;
  intercept(async (operation, input, execute) => {
    if (operation === "TransactWriteItems") {
      const proof = input.TransactItems[1].Put;
      preexisting = { ...proof.Item, createdAt: "2026-12-14T16:00:00.000Z" };
      await execute("PutItem", { ...proof, Item: preexisting });
    }
    return execute(operation, input);
  });
  await assert.rejects(repository.commitSyntheticIdempotencyMutation(request, claimId), PersistenceConflictError);
  assert.deepEqual(proofs(), [preexisting]);
  assert.deepEqual(await repository.getIdempotency(request), { outcome: "IN_PROGRESS", retryAfterSeconds: 1 });
}));

test("a lost claim response returns the original claim only after a strong read proves it", () => withPrincipal(async (principal) => {
  const { repository, memory, intercept, proofs } = repositoryFixture();
  let written;
  intercept(async (operation, input, execute) => {
    const reply = await execute(operation, input);
    if (operation === "PutItem" && input.Item.state === "IN_PROGRESS") {
      written = input.Item;
      throw new Error("claim response lost");
    }
    return reply;
  });
  const request = syntheticRequest(principal);
  const claim = await repository.claimIdempotency(request);
  assert.deepEqual(claim, { outcome: "CLAIMED", claimId: written.claimId });
  assert.deepEqual(memory.calls.map(({ operation }) => operation), ["GetItem", "PutItem", "GetItem"]);
  assert.equal(proofs().length, 0);
}));

test("a lost transaction response and interrupted reconciliation replay the committed result from a new session", async () => {
  const { repository, memory, intercept, proofs } = repositoryFixture();
  const lost = new Error("settlement response lost");
  let readUnavailable = false;
  intercept(async (operation, input, execute) => {
    if (operation === "GetItem" && readUnavailable) {
      readUnavailable = false;
      throw new Error("strong read failed");
    }
    const reply = await execute(operation, input);
    if (operation === "TransactWriteItems") {
      readUnavailable = true;
      throw lost;
    }
    return reply;
  });
  await withPrincipal(async (principal) => {
    const request = syntheticRequest(principal);
    const { claimId } = await repository.claimIdempotency(request);
    await assert.rejects(repository.commitSyntheticIdempotencyMutation(request, claimId), (error) => error === lost);
  });
  assert.equal(proofs().length, 1);
  await withPrincipal(async (principal) => {
    const decision = await repository.claimIdempotency(syntheticRequest(principal));
    assert.deepEqual(decision, { outcome: "REPLAY", result: { kind: "RESOURCE", statusCode: 201, resourceId: proofs()[0].id } });
  });
  assert.equal(memory.calls.filter(({ operation }) => operation === "TransactWriteItems").length, 1);
  assert.equal(proofs().length, 1);
});

test("definitive failure is conditional and replays without a proof mutation", () => withPrincipal(async (principal) => {
  const { repository, memory, proofs } = repositoryFixture();
  const request = syntheticRequest(principal);
  const { claimId } = await repository.claimIdempotency(request);
  const result = { kind: "ERROR", code: "STALE_LIBRARY_REVISION" };
  assert.deepEqual(await repository.failIdempotency(request, claimId, result.code), result);
  assert.deepEqual(await repository.claimIdempotency(request), { outcome: "REPLAY", result });
  await assert.rejects(repository.commitSyntheticIdempotencyMutation(request, claimId), PersistenceConflictError);
  assert.equal(memory.calls.filter(({ operation }) => operation === "TransactWriteItems").length, 0);
  assert.equal(proofs().length, 0);
}));

test("repository reads require a genuine request and identical keys remain separate across owners", () => withPrincipal(async (owner) => {
  const { repository, memory, proofs } = repositoryFixture();
  const own = syntheticRequest(owner);
  await assert.rejects(repository.getIdempotency({ ...own }), /authenticated server principal/);
  assert.equal(memory.calls.length, 0);
  const first = await repository.claimIdempotency(own);
  await withPrincipal(async (administrator) => {
    const other = syntheticRequest(administrator);
    assert.deepEqual(await repository.getIdempotency(other), { outcome: "START" });
    const second = await repository.claimIdempotency(other);
    assert.notEqual(second.claimId, first.claimId);
    await assert.rejects(repository.commitSyntheticIdempotencyMutation(other, first.claimId), PersistenceConflictError);
    await repository.commitSyntheticIdempotencyMutation(other, second.claimId);
    assert.equal(proofs()[0].pk, other.pk);
  }, { userId: OTHER, role: "ADMIN" });
  assert.deepEqual(await repository.getIdempotency(own), { outcome: "IN_PROGRESS", retryAfterSeconds: 1 });
  await repository.commitSyntheticIdempotencyMutation(own, first.claimId);
  assert.deepEqual(new Set(proofs().map(({ pk }) => pk)), new Set([`USER#${OWNER}`, `USER#${OTHER}`]));
}));
