import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createApplicationSessions } from "../backend/auth/application-session.mjs";
import {
  createIdempotencyClaim, identifyIdempotentRequest, inspectIdempotency, settleIdempotencyClaim,
} from "../backend/domain/idempotency.mjs";
import { createSession, generateOpaqueIdentifier } from "../contracts/identity-session.mjs";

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
