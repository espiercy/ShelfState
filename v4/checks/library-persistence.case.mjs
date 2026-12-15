import assert from "node:assert/strict";
import test from "node:test";
import { createApplicationSessions } from "../backend/auth/application-session.mjs";
import { createLibraryRepository } from "../backend/persistence/library-repository.mjs";
import { createIdentityAccountRepository, PersistenceConflictError } from "../backend/persistence/identity-account-repository.mjs";
import { createSessionAuthRepository } from "../backend/persistence/session-auth-repository.mjs";
import { createAccount, createSession, generateOpaqueIdentifier } from "../contracts/identity-session.mjs";
import {
  libraryBookKey, libraryBookshelfKey, libraryGenerationKey, libraryGenerationPrefix, libraryIdempotencyKey,
  libraryOperationKey, libraryPartitionKey, parseLibraryControl, parseLibraryGenerationItem,
} from "../contracts/library-persistence.mjs";
import { createMemoryPort } from "./support/persistence-memory.mjs";

const OWNER = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const SOURCE = "00000000-0000-4000-8000-000000000003";
const STAGED = "00000000-0000-4000-8000-000000000004";
const OPERATION = "00000000-0000-4000-8000-000000000005";
const ATTEMPT = "00000000-0000-4000-8000-000000000006";
const BOOK = "ABCDEF00-ABCD-1ABC-8ABC-1234567890AB";
const SHELF = "00000000-0000-4000-8000-000000000007";
const TABLE = "library-test";
const MADE = "2026-12-13T18:00:00.000Z";
const CLOCK = "2026-12-13T18:01:00.000Z";
const EXPIRES = "2026-12-13T19:00:00.000Z";

const ownerPk = libraryPartitionKey(OWNER);
const book = { pk: ownerPk, sk: libraryBookKey(SOURCE, BOOK), contractVersion: 1, generationId: SOURCE,
  itemType: "Book", id: BOOK, bookshelfId: SHELF, entityRevision: 2, createdAt: MADE, updatedAt: CLOCK };
const shelf = { pk: ownerPk, sk: libraryBookshelfKey(SOURCE, SHELF), contractVersion: 1, generationId: SOURCE,
  itemType: "Bookshelf", id: SHELF, entityRevision: 0, createdAt: MADE, updatedAt: CLOCK };
const control = { pk: ownerPk, sk: "CONTROL", contractVersion: 1, itemType: "LibraryControl",
  activeGeneration: SOURCE, libraryRevision: 4,
  activeOperation: { operationId: OPERATION, attemptId: ATTEMPT, sourceGeneration: SOURCE, sourceLibraryRevision: 4, expiresAt: EXPIRES } };

async function withPrincipal(use, { userId = OWNER, role = "USER", status = "ACTIVE", sessionVersion = 0, at = CLOCK } = {}) {
  const { execute } = createMemoryPort();
  const accounts = createIdentityAccountRepository({ execute, tableName: "accounts-test" });
  const sessions = createSessionAuthRepository({ execute, tableName: "session-test" });
  const sessionIdentifier = generateOpaqueIdentifier();
  await accounts.createAccount(createAccount({ userId, role, status, createdAt: MADE }));
  await sessions.createSession(createSession({ userId, sessionIdentifier, sessionVersion,
    cognitoSubject: "fixture", csrfToken: generateOpaqueIdentifier(), serverTokenBundle: "{}",
    createdAt: MADE, authenticatedAt: MADE, idleExpiresAt: EXPIRES, absoluteExpiresAt: EXPIRES }));
  const auth = createApplicationSessions({ sessions, accounts, now: () => new Date(at) });
  return auth.withAuthenticatedPrincipal(sessionIdentifier, use);
}

async function collectPages(pages) {
  const collected = [];
  for await (const page of pages) collected.push(page);
  return collected;
}

test("library key contracts preserve legacy UUID text and separate every item family", () => {
  assert.equal(ownerPk, `USER#${OWNER}`);
  assert.equal(book.sk, `GEN#${SOURCE}#BOOK#${BOOK}`);
  assert.equal(shelf.sk, `GEN#${SOURCE}#SHELF#${SHELF}`);
  assert.equal(libraryGenerationKey(SOURCE), `GEN#${SOURCE}#META`);
  assert.equal(libraryOperationKey(OPERATION), `OPERATION#${OPERATION}`);
  const requestKey = "client-request";
  const first = libraryIdempotencyKey("book.create", requestKey);
  assert.match(first, /^IDEMPOTENCY#book\.create#[0-9a-f]{64}$/);
  assert.equal(first, libraryIdempotencyKey("book.create", requestKey));
  assert.notEqual(first, libraryIdempotencyKey("shelf.create", requestKey));
  assert.notEqual(first, libraryIdempotencyKey("book.create", "client-other"));
  assert.throws(() => libraryBookKey(SOURCE + "#CONTROL", BOOK), /generation/);
  assert.throws(() => libraryBookshelfKey(SOURCE, "USER#other"), /bookshelf ID/);
});

test("library codecs verify record scope, revision, timestamps, and the CONTROL fence", () => {
  assert.deepEqual(parseLibraryControl(control, ownerPk), control);
  assert.deepEqual(parseLibraryGenerationItem(book, ownerPk, SOURCE), book);
  assert.deepEqual(parseLibraryGenerationItem(shelf, ownerPk, SOURCE), shelf);
  assert.throws(() => parseLibraryControl({ ...control, contractVersion: 2 }, ownerPk), /contract/);
  assert.throws(() => parseLibraryControl({ ...control, libraryRevision: 5 }, ownerPk), /fence/);
  assert.throws(() => parseLibraryGenerationItem({ ...book, entityRevision: -1 }, ownerPk, SOURCE), /revision/);
  assert.throws(() => parseLibraryGenerationItem({ ...book, updatedAt: "2026-02-30T00:00:00.000Z" }, ownerPk, SOURCE), /timestamp/);
  assert.throws(() => parseLibraryGenerationItem({ ...book, generationId: STAGED }, ownerPk, SOURCE), /generation/);
  assert.throws(() => parseLibraryGenerationItem({ ...shelf, bookIds: [] }, ownerPk, SOURCE), /reverse book membership/);
});

test("strong exact reads use only the authenticated owner's partition, including for ADMIN", () => withPrincipal(async owner => {
  const calls = [];
  const repository = createLibraryRepository({ tableName: TABLE, execute: async (operation, input) => {
    calls.push({ operation, ...input });
    const item = [control, book, shelf].find(row => row.pk === input.Key.pk && row.sk === input.Key.sk);
    return item ? { Item: item } : {};
  } });
  assert.ok(Object.isFrozen(owner));
  assert.deepEqual(await repository.getControl(owner), control);
  assert.deepEqual(await repository.getBook(owner, SOURCE, BOOK), book);
  assert.deepEqual(await repository.getBookshelf(owner, SOURCE, SHELF), shelf);
  await withPrincipal(async admin => {
    assert.equal(await repository.getBook(admin, SOURCE, BOOK), undefined);
    assert.equal(await repository.getBook(admin, SOURCE, SHELF), undefined);
    await assert.rejects(repository.getControl(JSON.parse(JSON.stringify(admin))), /server principal/);
  }, { userId: OTHER, role: "ADMIN" });
  assert.deepEqual(calls.map(call => call.Key.pk), [ownerPk, ownerPk, ownerPk, libraryPartitionKey(OTHER), libraryPartitionKey(OTHER)]);
  assert.ok(calls.every(call => call.operation === "GetItem" && call.TableName === TABLE && call.ConsistentRead));
  await assert.rejects(repository.getControl({ ...owner }), /server principal/);
  assert.equal(calls.length, 5);
}));

test("the server principal requires an active account and a current unexpired session", async () => {
  const denied = () => assert.fail("An ineligible session received a principal.");
  assert.equal(await withPrincipal(denied, { status: "DISABLED" }), undefined);
  assert.equal(await withPrincipal(denied, { sessionVersion: 1 }), undefined);
  assert.equal(await withPrincipal(denied, { at: EXPIRES }), undefined);
});

test("principal and pagination authorization expire when the authenticated operation exits", async () => {
  let requests = 0;
  const repository = createLibraryRepository({ tableName: TABLE, execute: async () => {
    requests++;
    return { Items: [book], LastEvaluatedKey: { pk: ownerPk, sk: book.sk } };
  } });
  const { principal, pages } = await withPrincipal(async principal => {
    const pages = repository.readGenerationPages(principal, SOURCE);
    assert.deepEqual(await pages.next(), { done: false, value: [book] });
    return { principal, pages };
  });
  await assert.rejects(repository.getControl(principal), /server principal/);
  await assert.rejects(pages.next(), /server principal/);
  let interrupted;
  await assert.rejects(withPrincipal(principal => {
    interrupted = principal;
    throw new Error("interrupted");
  }), /interrupted/);
  await assert.rejects(repository.getControl(interrupted), /server principal/);
  assert.equal(requests, 1);
});

test("generation pages use strongly consistent owner-prefix queries and internal continuation keys", () => withPrincipal(async owner => {
  const calls = [];
  const continuation = { pk: ownerPk, sk: book.sk };
  const repository = createLibraryRepository({ tableName: TABLE, execute: async (operation, input) => {
    calls.push({ operation, ...input });
    return calls.length === 1 ? { Items: [book], LastEvaluatedKey: continuation } : { Items: [shelf], LastEvaluatedKey: {} };
  } });
  assert.deepEqual(await collectPages(repository.readGenerationPages(owner, SOURCE)), [[book], [shelf]]);
  assert.deepEqual(calls.map(call => call.ExclusiveStartKey), [undefined, continuation]);
  for (const call of calls) {
    assert.ok(call.ConsistentRead && call.operation === "Query" && call.TableName === TABLE);
    assert.match(call.KeyConditionExpression, /#pk = :pk AND begins_with\(#sk, :prefix\)/);
    assert.deepEqual(call.ExpressionAttributeValues, { ":pk": ownerPk, ":prefix": libraryGenerationPrefix(SOURCE) });
  }
}));

test("foreign records, foreign cursors, and repeated cursors fail closed", () => withPrincipal(async owner => {
  const foreign = { ...book, pk: libraryPartitionKey(OTHER) };
  const cancelled = createLibraryRepository({ tableName: TABLE, execute: async () => ({ Item: foreign }) });
  await assert.rejects(cancelled.getBook(owner, SOURCE, BOOK), /different key/);
  const wrongItem = createLibraryRepository({ tableName: TABLE, execute: async () => ({ Items: [foreign] }) });
  await assert.rejects(collectPages(wrongItem.readGenerationPages(owner, SOURCE)), /requested key/);
  const foreignCursor = createLibraryRepository({ tableName: TABLE, execute: async () => ({
    LastEvaluatedKey: { pk: foreign.pk, sk: book.sk },
  }) });
  await assert.rejects(collectPages(foreignCursor.readGenerationPages(owner, SOURCE)), /continuation key/);
  const repeatedCursor = createLibraryRepository({ tableName: TABLE, execute: async () => ({
    LastEvaluatedKey: { pk: ownerPk, sk: book.sk },
  }) });
  await assert.rejects(collectPages(repeatedCursor.readGenerationPages(owner, SOURCE)), /continuation key/);
}));

test("staging atomically checks the owner's live CONTROL fence and conditionally creates one metadata row", () => withPrincipal(async owner => {
  const params = { generationId: STAGED, sourceGeneration: SOURCE, sourceLibraryRevision: 4, operationId: OPERATION, attemptId: ATTEMPT };
  const calls = [];
  let cancellation;
  const repository = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), execute: async (operation, input) => {
    calls.push({ operation, input });
    if (cancellation) throw cancellation;
  } });
  const staged = await repository.stageGeneration(owner, { ...params, pk: libraryPartitionKey(OTHER) });
  assert.equal(calls[0].operation, "TransactWriteItems");
  const [{ ConditionCheck: check }, { Put: put }] = calls[0].input.TransactItems;
  assert.equal(calls[0].input.TransactItems.length, 2);
  assert.deepEqual(check.Key, { pk: ownerPk, sk: "CONTROL" });
  assert.equal(check.TableName, TABLE);
  for (const condition of ["#generation = :generation", "#revision = :revision", "#fence.#source = :generation",
    "#fence.#sourceRevision = :revision", "#fence.#operation = :operation", "#fence.#attempt = :attempt", "#fence.#expiry > :now"]) {
    assert.ok(check.ConditionExpression.includes(condition));
  }
  assert.deepEqual(check.ExpressionAttributeValues, { ":control": "LibraryControl", ":version": 1, ":generation": SOURCE,
    ":revision": 4, ":operation": OPERATION, ":attempt": ATTEMPT, ":now": CLOCK });
  assert.equal(put.TableName, TABLE);
  assert.equal(put.ConditionExpression, "attribute_not_exists(#pk)");
  assert.deepEqual(parseLibraryGenerationItem(staged, ownerPk, STAGED), put.Item);
  await assert.rejects(repository.stageGeneration(owner, { ...params, generationId: SOURCE }), /distinct ID/);
  assert.equal(calls.length, 1);

  cancellation = Object.assign(new Error("stale or already staged"), { name: "TransactionCanceledException",
    CancellationReasons: [{ Code: "ConditionalCheckFailed" }, { Code: "None" }] });
  await assert.rejects(repository.stageGeneration(owner, params), PersistenceConflictError);
  cancellation = Object.assign(new Error("invalid request"), { name: "TransactionCanceledException",
    CancellationReasons: [{ Code: "ValidationError" }] });
  await assert.rejects(repository.stageGeneration(owner, params), error => error === cancellation);
  assert.equal(calls.length, 3);
}));
