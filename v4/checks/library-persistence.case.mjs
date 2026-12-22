import assert from "node:assert/strict";
import test from "node:test";
import { createBook } from "../backend/application/create-book.mjs";
import { createBookshelf } from "../backend/application/create-bookshelf.mjs";
import { deleteBook } from "../backend/application/delete-book.mjs";
import { deleteBookshelf } from "../backend/application/delete-bookshelf.mjs";
import { renameBookshelf } from "../backend/application/rename-bookshelf.mjs";
import { updateBook } from "../backend/application/update-book.mjs";
import { createApplicationSessions } from "../backend/auth/application-session.mjs";
import { identifyIdempotentRequest } from "../backend/domain/idempotency.mjs";
import { createLibraryRepository, LibraryReadError } from "../backend/persistence/library-repository.mjs";
import { createIdentityAccountRepository, PersistenceConflictError } from "../backend/persistence/identity-account-repository.mjs";
import { createSessionAuthRepository } from "../backend/persistence/session-auth-repository.mjs";
import { LIBRARY_LIMITS } from "../backend/domain/library-schema.mjs";
import { createAccount, createSession, generateOpaqueIdentifier } from "../contracts/identity-session.mjs";
import {
  createStagedGeneration, libraryBookKey, libraryBookPrefix, libraryBookshelfKey, libraryBookshelfPrefix,
  libraryGenerationKey, libraryGenerationPrefix, libraryIdempotencyKey,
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
const { activeOperation, ...unfencedControl } = control;
const source = { sourceGeneration: SOURCE, sourceLibraryRevision: 4, operationId: OPERATION };
const bookWrite = { ...source, expectedEntityRevision: book.entityRevision, item: { ...book, entityRevision: 3 } };
const activationRequest = { generationId: STAGED, fence: activeOperation };
const cursorKey = Buffer.alloc(32, 49);
const readableBook = { ...book, title: "Source book", author: "Example", pages: 80, progress: 1, status: "currently-reading" };
const defaultShelf = { ...shelf, name: "My Library", isDefault: true };
const DESTINATION = "00000000-0000-4000-8000-000000000008";
const destination = { ...shelf, id: DESTINATION, sk: libraryBookshelfKey(SOURCE, DESTINATION), name: "Reference", isDefault: false };
const patchRevision = { expectedGeneration: SOURCE, expectedEntityRevision: book.entityRevision };
const createInput = { expectedGeneration: SOURCE, title: "New Book", author: "Example", pages: 90, progress: 0,
  status: "not-started", bookshelfId: SHELF, notes: "Only belongs on the Book row" };
const createKey = "create-book-test";
const sourceMetadata = createStagedGeneration({ pk: ownerPk, generationId: SOURCE, operationId: OPERATION, attemptId: ATTEMPT, createdAt: MADE });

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

async function seedLibraryItem(execute, item = unfencedControl) {
  await execute("PutItem", {
    TableName: TABLE, Item: item, ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": "pk" },
  });
}

async function seedReadableLibrary(execute, state = unfencedControl) {
  for (const item of [state, readableBook, defaultShelf, sourceMetadata]) await seedLibraryItem(execute, item);
}

const readFailure = code => error => error instanceof LibraryReadError && error.code === code;
const createBookCommand = (library, principal, input = createInput, idempotencyKey = createKey) =>
  createBook({ library, principal, input, idempotencyKey, at: CLOCK });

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

test("initialization atomically creates one CONTROL, generation metadata row, and default shelf", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const initialized = await repository.initializeLibrary(owner);
  const [read, write] = calls;
  assert.equal(calls.length, 2);
  assert.deepEqual(read, { operation: "GetItem", input: { TableName: TABLE, ConsistentRead: true, Key: { pk: ownerPk, sk: "CONTROL" } } });
  assert.equal(write.operation, "TransactWriteItems");
  assert.equal(write.input.TransactItems.length, 3);
  const [controlRow, generation, defaultShelf] = write.input.TransactItems.map(({ Put }) => {
    assert.equal(Put.TableName, TABLE);
    assert.equal(Put.ConditionExpression, "attribute_not_exists(#pk)");
    assert.equal(Put.ExpressionAttributeNames["#pk"], "pk");
    assert.equal(Put.Item.pk, ownerPk);
    return Put.Item;
  });
  const generationId = initialized.activeGeneration;
  assert.deepEqual(controlRow, { pk: ownerPk, sk: "CONTROL", itemType: "LibraryControl", contractVersion: 1,
    activeGeneration: generationId, libraryRevision: 0 });
  assert.deepEqual(await repository.getControl(owner), initialized);
  assert.deepEqual(await repository.getGeneration(owner, generationId), generation);
  assert.equal(generation.createdAt, CLOCK);
  assert.deepEqual(await repository.getBookshelf(owner, generationId, defaultShelf.id), defaultShelf);
  assert.deepEqual(defaultShelf, { pk: ownerPk, sk: libraryBookshelfKey(generationId, defaultShelf.id), itemType: "Bookshelf",
    contractVersion: 1, generationId, id: defaultShelf.id, name: "My Library", isDefault: true, entityRevision: 0,
    createdAt: CLOCK, updatedAt: CLOCK });
  assert.equal(items.size, 3);
}));

test("concurrent initialization converges on the winner and repeated requests only read CONTROL", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const [first, second] = await Promise.all([repository.initializeLibrary(owner), repository.initializeLibrary(owner)]);
  const writeCalls = calls.filter(call => call.operation === "TransactWriteItems");
  assert.equal(writeCalls.length, 2);
  assert.notEqual(writeCalls[0].input.TransactItems[0].Put.Item.activeGeneration,
    writeCalls[1].input.TransactItems[0].Put.Item.activeGeneration);
  assert.deepEqual(first, second);
  assert.equal(items.size, 3);
  const persisted = structuredClone(items);
  const earlierCalls = calls.length;
  assert.deepEqual(await repository.initializeLibrary(owner), first);
  assert.deepEqual(calls.slice(earlierCalls), [{ operation: "GetItem", input: {
    TableName: TABLE, ConsistentRead: true, Key: { pk: ownerPk, sk: "CONTROL" },
  } }]);
  assert.deepEqual(items, persisted);
}));

test("an already initialized library keeps its revision, fence, and entities", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  for (const entity of [control, book, shelf]) await seedLibraryItem(execute, entity);
  const before = structuredClone(items);
  const repository = createLibraryRepository({ tableName: TABLE, execute });
  assert.deepEqual(await repository.initializeLibrary(owner), control);
  assert.deepEqual(items, before);
  assert.equal(calls.at(-1).operation, "GetItem");
  assert.equal(calls.length, 4);
}));

test("initialization reads back a confirmed contention winner that was still in flight", () => withPrincipal(async owner => {
  const { execute, items } = createMemoryPort();
  const otherRequest = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const contention = Object.assign(new Error("CONTROL in flight"), { name: "TransactionCanceledException",
    CancellationReasons: ["TransactionConflict", "None", "None"].map(Code => ({ Code })) });
  let submitted = false;
  let readbacks = 0;
  let winner;
  const repository = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), execute: async (operation, input) => {
    if (operation === "TransactWriteItems") {
      assert.equal(submitted, false);
      submitted = true;
      throw contention;
    }
    assert.equal(input.ConsistentRead, true);
    if (submitted && ++readbacks === 2) winner = await otherRequest.initializeLibrary(owner);
    return execute(operation, input);
  } });
  assert.deepEqual(await repository.initializeLibrary(owner), winner);
  assert.equal(readbacks, 2);
  assert.equal(items.size, 3);
}));

test("initialization recovers a committed result after losing the transaction response", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  const lost = Object.assign(new Error("response lost"), { name: "TimeoutError" });
  const repository = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), execute: async (operation, input) => {
    const response = await execute(operation, input);
    if (operation === "TransactWriteItems") throw lost;
    return response;
  } });
  const result = await repository.initializeLibrary(owner);
  assert.deepEqual(result, calls[1].input.TransactItems[0].Put.Item);
  assert.deepEqual(calls.map(call => call.operation), ["GetItem", "TransactWriteItems", "GetItem"]);
  assert.ok(calls.filter(call => call.operation === "GetItem").every(call => call.input.ConsistentRead));
  assert.equal(items.size, 3);
}));

test("initialization stops after two strong readbacks when a timed-out write is still unconfirmed", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  const lost = Object.assign(new Error("response lost"), { name: "TimeoutError" });
  let writes = 0;
  const repository = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), execute: (operation, input) => {
    if (operation === "TransactWriteItems") {
      writes++;
      throw lost;
    }
    return execute(operation, input);
  } });
  await assert.rejects(repository.initializeLibrary(owner), error => error === lost);
  assert.equal(writes, 1);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.operation === "GetItem" && call.input.ConsistentRead));
  assert.equal(items.size, 0);
}));

test("a colliding default shelf rolls back CONTROL and generation metadata", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  let present;
  const repository = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), execute: async (operation, input) => {
    if (operation === "TransactWriteItems") {
      present = { ...input.TransactItems[2].Put.Item, name: "Preexisting shelf" };
      await seedLibraryItem(execute, present);
    }
    return execute(operation, input);
  } });
  await assert.rejects(repository.initializeLibrary(owner), error => error.name === "TransactionCanceledException"
    && error.CancellationReasons.map(reason => reason.Code).join(",") === "None,None,ConditionalCheckFailed");
  assert.equal(calls.length, 3);
  assert.deepEqual([...items.values()], [present]);
  assert.equal(await repository.getControl(owner), undefined);
  assert.equal(await repository.getGeneration(owner, present.generationId), undefined);
}));

test("a concurrent initialized library cannot mask unrelated transaction failures", () => withPrincipal(async owner => {
  const errors = [
    Object.assign(new Error("access denied"), { name: "AccessDeniedException" }),
    Object.assign(new Error("bad metadata"), { name: "TransactionCanceledException",
      CancellationReasons: ["ConditionalCheckFailed", "ValidationError", "None"].map(Code => ({ Code })) }),
    Object.assign(new Error("timeout without this commit"), { name: "TimeoutError" }),
  ];
  for (const failure of errors) {
    const { execute } = createMemoryPort();
    const otherRequest = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
    let reads = 0;
    let winner;
    const repository = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), execute: async (operation, input) => {
      if (operation === "TransactWriteItems") {
        winner = await otherRequest.initializeLibrary(owner);
        assert.notEqual(winner.activeGeneration, input.TransactItems[0].Put.Item.activeGeneration);
        throw failure;
      }
      reads++;
      return execute(operation, input);
    } });
    await assert.rejects(repository.initializeLibrary(owner), error => error === failure);
    assert.equal(reads, failure.name === "TimeoutError" ? 2 : 1);
    assert.deepEqual(await otherRequest.getControl(owner), winner);
  }
}));

test("initialization derives separate namespaces from genuine principals, including ADMIN", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const first = await repository.initializeLibrary(owner);
  await withPrincipal(async other => {
    assert.equal(await repository.getControl(other), undefined);
    const second = await repository.initializeLibrary(other);
    assert.notEqual(second.activeGeneration, first.activeGeneration);
    assert.equal(second.pk, libraryPartitionKey(OTHER));
    assert.equal([...items.values()].filter(item => item.pk === second.pk).length, 3);
  }, { userId: OTHER, role: "ADMIN" });
  assert.deepEqual(await repository.getControl(owner), first);
  assert.equal([...items.values()].filter(item => item.pk === ownerPk).length, 3);
  const before = calls.length;
  await assert.rejects(repository.initializeLibrary({ ...owner }), /server principal/);
  assert.equal(calls.length, before);
}));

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

test("coherent pages match a whole snapshot and expose only active-generation resources", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  await seedReadableLibrary(execute);
  await seedLibraryItem(execute, { ...readableBook, sk: libraryBookKey(STAGED, BOOK), generationId: STAGED, title: "Inactive book" });
  await seedLibraryItem(execute, { ...readableBook, pk: libraryPartitionKey(OTHER), title: "Foreign book" });
  const repository = createLibraryRepository({ tableName: TABLE, execute, cursorKey });
  const first = await repository.readLibraryPage(owner, { limit: 1 });
  const second = await repository.readLibraryPage(owner, { limit: 1, cursor: first.nextCursor });
  const third = await repository.readLibraryPage(owner, { limit: 1, cursor: second.nextCursor });
  const expected = { generationId: SOURCE, libraryRevision: 4 };
  assert.deepEqual([first.library, second.library, third.library], [expected, expected, expected]);
  assert.match(first.nextCursor, /^[A-Za-z0-9._~-]+$/);
  assert.deepEqual(second.items, []);
  assert.ok(!Object.hasOwn(third, "nextCursor"));
  const items = [...first.items, ...third.items];
  assert.deepEqual(items.map(item => item.kind), ["book", "bookshelf"]);
  assert.equal(items[0].resource.title, "Source book");
  assert.ok(items.every(({ resource }) => !["pk", "sk", "generationId", "contractVersion", "itemType"].some(key => Object.hasOwn(resource, key))));
  assert.deepEqual(await repository.readLibrarySnapshot(owner), { library: expected, items });
  assert.deepEqual((await repository.readLibraryPage(owner, { collection: "books" })).items, [items[0].resource]);
  assert.deepEqual((await repository.readLibraryPage(owner, { collection: "bookshelves" })).items, [items[1].resource]);
  const queries = calls.filter(({ operation }) => operation === "Query").map(({ input }) => input);
  assert.deepEqual(queries.slice(0, 3).map(query => query.ExclusiveStartKey?.sk), [undefined, book.sk, sourceMetadata.sk]);
  assert.ok(queries.every(query => query.ConsistentRead && query.ExpressionAttributeValues[":pk"] === ownerPk));
  assert.deepEqual(queries.slice(-2).map(query => query.ExpressionAttributeValues[":prefix"]), [libraryBookPrefix(SOURCE), libraryBookshelfPrefix(SOURCE)]);
  assert.deepEqual(queries.map(query => query.Limit), [1, 1, 1, 100, 25, 25]);
}));

test("whole-library reads discard all buffered pages when activation changes the generation", () => withPrincipal(async owner => {
  const { execute } = createMemoryPort();
  await seedReadableLibrary(execute, control);
  await seedLibraryItem(execute, { ...readableBook, sk: libraryBookKey(STAGED, BOOK), generationId: STAGED, title: "Activated book" });
  await seedLibraryItem(execute, { ...defaultShelf, sk: libraryBookshelfKey(STAGED, SHELF), generationId: STAGED });
  const writer = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  await writer.stageGeneration(owner, { ...activeOperation, generationId: STAGED });
  await writer.markGenerationReady(owner, activationRequest);
  const order = [];
  let sourcePages = 0;
  const reader = createLibraryRepository({ tableName: TABLE, async execute(operation, input) {
    order.push(operation);
    if (operation !== "Query") return execute(operation, input);
    if (input.ExpressionAttributeValues[":prefix"] === libraryGenerationPrefix(SOURCE) && ++sourcePages === 2) {
      await writer.activateGeneration(owner, activationRequest);
    }
    return execute(operation, { ...input, Limit: 1 });
  } });
  const result = await reader.readLibrarySnapshot(owner);
  assert.deepEqual(result.library, { generationId: STAGED, libraryRevision: 5 });
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].resource.title, "Activated book");
  assert.equal(sourcePages, 3);
  assert.deepEqual(order, ["GetItem", "Query", "Query", "Query", "GetItem", "GetItem", "Query", "Query", "Query", "GetItem"]);
}));

test("fresh page reads can restart once after an ordinary mutation and reject further changes", () => withPrincipal(async owner => {
  for (const changes of [1, 2]) {
    const { execute } = createMemoryPort();
    await seedReadableLibrary(execute);
    const writer = createLibraryRepository({ tableName: TABLE, execute });
    const calls = [];
    let currentBook = readableBook;
    let writes = 0;
    const reader = createLibraryRepository({ tableName: TABLE, cursorKey, async execute(operation, input) {
      calls.push(operation);
      const result = await execute(operation, input);
      if (operation === "Query" && writes < changes) {
        const revised = { ...currentBook, title: "Updated book " + (writes + 1), entityRevision: currentBook.entityRevision + 1 };
        await writer.commitOrdinaryWrite(owner, { sourceGeneration: SOURCE, sourceLibraryRevision: 4 + writes,
          expectedEntityRevision: currentBook.entityRevision, item: revised });
        currentBook = revised;
        writes++;
      }
      return result;
    } });
    if (changes === 1) {
      const page = await reader.readLibraryPage(owner, { limit: 1 });
      assert.deepEqual(page.library, { generationId: SOURCE, libraryRevision: 5 });
      assert.equal(page.items[0].resource.title, "Updated book 1");
    } else {
      await assert.rejects(reader.readLibraryPage(owner, { limit: 1 }), readFailure("STALE_LIBRARY_REVISION"));
    }
    assert.deepEqual(calls, ["GetItem", "Query", "GetItem", "GetItem", "Query", "GetItem"]);
  }
}));

test("verified continuations reject stale generation or revision before querying and never restart in flight", () => withPrincipal(async owner => {
  const { execute } = createMemoryPort();
  await seedReadableLibrary(execute);
  const writer = createLibraryRepository({ tableName: TABLE, execute });
  const trace = [];
  let substitute;
  let changeInFlight = false;
  const repository = createLibraryRepository({ tableName: TABLE, cursorKey, async execute(operation, input) {
    trace.push(operation);
    if (operation === "GetItem" && substitute) return { Item: substitute };
    const result = await execute(operation, input);
    if (operation === "Query" && changeInFlight) {
      await writer.commitOrdinaryWrite(owner, { ...bookWrite, item: { ...readableBook, entityRevision: 3 } });
    }
    return result;
  } });
  const { nextCursor: cursor } = await repository.readLibraryPage(owner, { limit: 1 });
  for (const [generation, code] of [[STAGED, "STALE_GENERATION"], [SOURCE, "STALE_LIBRARY_REVISION"]]) {
    substitute = { ...unfencedControl, activeGeneration: generation, libraryRevision: 5 };
    trace.length = 0;
    await assert.rejects(repository.readLibraryPage(owner, { limit: 1, cursor }), readFailure(code));
    assert.deepEqual(trace, ["GetItem"]);
  }
  substitute = undefined;
  trace.length = 0;
  changeInFlight = true;
  await assert.rejects(repository.readLibraryPage(owner, { limit: 1, cursor }), readFailure("STALE_LIBRARY_REVISION"));
  assert.deepEqual(trace, ["GetItem", "Query", "GetItem"]);
}));

test("invalid, tampered, and out-of-scope cursors share one error before CONTROL is read", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  await seedReadableLibrary(execute);
  const repository = createLibraryRepository({ tableName: TABLE, cursorKey, execute });
  const { nextCursor: cursor } = await repository.readLibraryPage(owner, { limit: 1 });
  const tampered = cursor.slice(0, 16) + (cursor[16] === "A" ? "B" : "A") + cursor.slice(17);
  const before = calls.length;
  const invalid = error => readFailure("INVALID_CURSOR")(error) && error.message === "Continuation is invalid.";
  for (const query of [{ cursor: "garbage" }, { cursor: "x".repeat(2049) }, { cursor: tampered, limit: 1 },
    { cursor, limit: 2 }, { cursor, limit: 1, collection: "bookshelves" }]) {
    await assert.rejects(repository.readLibraryPage(owner, query), invalid);
  }
  const otherKey = createLibraryRepository({ tableName: TABLE, execute, cursorKey: Buffer.alloc(32, 14) });
  await assert.rejects(otherKey.readLibraryPage(owner, { cursor, limit: 1 }), invalid);
  await withPrincipal(async other => {
    await assert.rejects(repository.readLibraryPage(other, { cursor, limit: 1 }), invalid);
  }, { userId: OTHER, role: "ADMIN" });
  assert.equal(calls.length, before);
  await assert.rejects(repository.readLibraryPage(owner, { limit: 51 }), readFailure("INVALID_REQUEST"));
  await assert.rejects(repository.readLibraryPage(owner, { extra: "unbound" }), readFailure("INVALID_REQUEST"));
}));

test("missing and unsupported libraries fail without a query or initialization", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  const repository = createLibraryRepository({ tableName: TABLE, execute, cursorKey });
  await assert.rejects(repository.readLibraryPage(owner), readFailure("LIBRARY_NOT_INITIALIZED"));
  await seedLibraryItem(execute, { ...unfencedControl, contractVersion: 2 });
  await assert.rejects(repository.readLibrarySnapshot(owner), readFailure("LIBRARY_UPDATE_REQUIRED"));
  assert.deepEqual(calls.map(call => call.operation), ["GetItem", "PutItem", "GetItem"]);
}));

test("Book PATCH edits and moves while preserving identity and omitted persisted fields", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  const historical = { ...readableBook, pages: 80.5, progress: 1.25, category: "Archive", endDate: null };
  for (const item of [unfencedControl, historical, defaultShelf, destination]) await seedLibraryItem(execute, item);
  const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const first = await updateBook({ library, principal: owner, bookId: BOOK, input: { ...patchRevision, title: "Corrected title" }, at: CLOCK });
  assert.deepEqual(first.library, { generationId: SOURCE, libraryRevision: 5 });
  const edited = { ...historical, title: "Corrected title", entityRevision: 3 };
  assert.deepEqual(await library.getBook(owner, SOURCE, BOOK), edited);

  const next = await updateBook({ library, principal: owner, bookId: BOOK,
    input: { ...patchRevision, expectedEntityRevision: 3, bookshelfId: DESTINATION }, at: CLOCK });
  assert.deepEqual(next.library, { generationId: SOURCE, libraryRevision: 6 });
  assert.deepEqual(next.item, { ...first.item, bookshelfId: DESTINATION, entityRevision: 4 });
  assert.equal(next.item.id, BOOK);
  assert.ok(!Object.hasOwn(next.item, "pk"));
  assert.deepEqual(await library.getBook(owner, SOURCE, BOOK), { ...edited, bookshelfId: DESTINATION, entityRevision: 4 });
  assert.deepEqual(await library.getBookshelf(owner, SOURCE, SHELF), defaultShelf);
  assert.deepEqual(await library.getBookshelf(owner, SOURCE, DESTINATION), destination);
  assert.deepEqual(await library.getControl(owner), { ...unfencedControl, libraryRevision: 6 });
  const writes = calls.filter(x => x.operation === "TransactWriteItems");
  assert.equal(writes.length, 2);
  assert.ok(writes.every(x => x.input.TransactItems.length === 2));
  assert.ok(calls.filter(x => x.operation === "GetItem").every(x => x.input.ConsistentRead && x.input.Key.pk === ownerPk));
}));

test("Book PATCH uses one safe 404 for absent, foreign, and inactive Books and destinations", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  await seedReadableLibrary(execute);
  const otherPk = libraryPartitionKey(OTHER);
  const foreignBook = "00000000-0000-4000-8000-000000000009";
  const absent = "00000000-0000-4000-8000-000000000010";
  await seedLibraryItem(execute, { ...readableBook, pk: otherPk, id: foreignBook, sk: libraryBookKey(SOURCE, foreignBook) });
  await seedLibraryItem(execute, { ...readableBook, id: foreignBook, generationId: STAGED, sk: libraryBookKey(STAGED, foreignBook) });
  await seedLibraryItem(execute, { ...destination, pk: otherPk });
  await seedLibraryItem(execute, { ...destination, generationId: STAGED, sk: libraryBookshelfKey(STAGED, DESTINATION) });
  const before = structuredClone(items);
  const library = createLibraryRepository({ tableName: TABLE, execute });
  const notFound = { code: "RESOURCE_NOT_FOUND", message: "Resource not found." };
  for (const bookId of [absent, foreignBook]) {
    await assert.rejects(updateBook({ library, principal: owner, bookId, input: { ...patchRevision, title: "Edit" } }), notFound);
  }
  for (const bookshelfId of [absent, DESTINATION]) {
    await assert.rejects(updateBook({ library, principal: owner, bookId: BOOK, input: { ...patchRevision, bookshelfId } }), notFound);
  }
  assert.deepEqual(items, before);
  assert.ok(calls.every(x => x.operation !== "TransactWriteItems"));
  assert.ok(calls.filter(x => x.operation === "GetItem").every(x => x.input.Key.pk === ownerPk
    && (x.input.Key.sk === "CONTROL" || x.input.Key.sk.startsWith(libraryGenerationPrefix(SOURCE)))));
  const earlier = calls.length;
  await assert.rejects(updateBook({ library, principal: { ...owner }, bookId: BOOK, input: { ...patchRevision, title: "Edit" } }), /server principal/);
  assert.equal(calls.length, earlier);
}));

test("Book PATCH rejects invalid input before reads and stale generation or entity revision before writes", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  await seedReadableLibrary(execute);
  const before = structuredClone(items);
  const earlier = calls.length;
  const library = createLibraryRepository({ tableName: TABLE, execute });
  for (const patch of [{}, { title: " " }, { progress: 2.5 }, { userId: OTHER }]) {
    await assert.rejects(updateBook({ library, principal: owner, bookId: BOOK, input: { ...patchRevision, ...patch } }), { code: "INVALID_REQUEST" });
  }
  assert.equal(calls.length, earlier);
  await assert.rejects(updateBook({ library, principal: owner, bookId: BOOK,
    input: { ...patchRevision, expectedGeneration: STAGED, title: "Edit" } }), { code: "STALE_GENERATION" });
  assert.deepEqual(calls.slice(earlier).map(x => x.input.Key), [{ pk: ownerPk, sk: "CONTROL" }]);
  await assert.rejects(updateBook({ library, principal: owner, bookId: BOOK,
    input: { ...patchRevision, expectedEntityRevision: 1, title: "Edit" } }), { code: "STALE_ENTITY_REVISION" });
  assert.deepEqual(items, before);
  assert.ok(calls.every(x => x.operation !== "TransactWriteItems"));
}));

test("Book PATCH detects an entity revision change during coherent preparation", () => withPrincipal(async owner => {
  const memory = createMemoryPort();
  await seedReadableLibrary(memory.execute);
  const writer = createLibraryRepository({ tableName: TABLE, execute: memory.execute });
  const concurrent = { ...readableBook, entityRevision: 3, title: "Concurrent edit" };
  let changed = false;
  const library = createLibraryRepository({ tableName: TABLE, async execute(operation, input) {
    const result = await memory.execute(operation, input);
    if (!changed && operation === "GetItem" && input.Key.sk === defaultShelf.sk) {
      changed = true;
      await writer.commitOrdinaryWrite(owner, { ...bookWrite, item: concurrent });
    }
    return result;
  } });
  await assert.rejects(updateBook({ library, principal: owner, bookId: BOOK, input: { ...patchRevision, title: "Stale edit" } }),
    { code: "STALE_ENTITY_REVISION" });
  assert.ok(changed);
  assert.equal(memory.calls.filter(x => x.operation === "TransactWriteItems").length, 1);
  assert.deepEqual(await library.getBook(owner, SOURCE, BOOK), concurrent);
  assert.deepEqual(await library.getControl(owner), { ...unfencedControl, libraryRevision: 5 });
}));

test("Book PATCH cannot commit a move if the destination is removed after validation", () => withPrincipal(async owner => {
  const { execute, items } = createMemoryPort();
  await seedReadableLibrary(execute);
  await seedLibraryItem(execute, destination);
  let cancellation;
  const library = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(operation, input) {
    if (operation !== "TransactWriteItems") return execute(operation, input);
    // Simulate a committed structural change between the coherent read and the PATCH transaction.
    const [removed] = [...items].find(([, row]) => row.sk === destination.sk);
    const [controlKey] = [...items].find(([, row]) => row.sk === "CONTROL");
    items.delete(removed);
    items.set(controlKey, { ...unfencedControl, libraryRevision: 5 });
    try { return await execute(operation, input); } catch (error) {
      cancellation = error.CancellationReasons;
      throw error;
    }
  } });
  await assert.rejects(updateBook({ library, principal: owner, bookId: BOOK, input: { ...patchRevision, bookshelfId: DESTINATION } }),
    { code: "RESOURCE_NOT_FOUND", message: "Resource not found." });
  assert.deepEqual(cancellation, [{ Code: "ConditionalCheckFailed" }, { Code: "None" }]);
  assert.deepEqual(await library.getBook(owner, SOURCE, BOOK), readableBook);
  assert.deepEqual(await library.getControl(owner), { ...unfencedControl, libraryRevision: 5 });
  assert.equal(await library.getBookshelf(owner, SOURCE, DESTINATION), undefined);
}));

test("Book PATCH rejects a writer fence acquired just before commit without advancing either revision", () => withPrincipal(async owner => {
  const { execute } = createMemoryPort();
  await seedReadableLibrary(execute);
  const writer = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  let fence;
  const library = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(operation, input) {
    if (operation === "TransactWriteItems") fence = await writer.acquireWriterFence(owner, source);
    return execute(operation, input);
  } });
  await assert.rejects(updateBook({ library, principal: owner, bookId: BOOK, input: { ...patchRevision, title: "Edit" } }),
    { code: "LIBRARY_BUSY" });
  assert.ok(fence);
  assert.deepEqual(await library.getBook(owner, SOURCE, BOOK), readableBook);
  assert.deepEqual(await library.getControl(owner), { ...unfencedControl, activeOperation: fence });
}));

test("Book DELETE removes one Book, advances the Library once, and returns 404 on repeat", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  await seedReadableLibrary(execute);
  const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const command = { library, principal: owner, bookId: BOOK, input: patchRevision };

  assert.equal(await deleteBook(command), undefined);
  assert.equal(await library.getBook(owner, SOURCE, BOOK), undefined);
  assert.deepEqual(await library.getControl(owner), { ...unfencedControl, libraryRevision: 5 });
  assert.deepEqual(await library.getBookshelf(owner, SOURCE, SHELF), defaultShelf);
  assert.deepEqual(await library.getGeneration(owner, SOURCE), sourceMetadata);
  await assert.rejects(deleteBook(command), { code: "RESOURCE_NOT_FOUND", message: "Resource not found." });

  const writes = calls.filter(call => call.operation === "TransactWriteItems");
  assert.equal(writes.length, 1);
  const [controlWrite, bookWrite] = writes[0].input.TransactItems;
  assert.equal(writes[0].input.TransactItems.length, 2);
  assert.deepEqual(controlWrite.Update.Key, { pk: ownerPk, sk: "CONTROL" });
  assert.deepEqual(bookWrite.Delete.Key, { pk: ownerPk, sk: readableBook.sk });
  assert.equal(bookWrite.Delete.ConditionExpression, "#type = :type AND #version = :version AND #entityRevision = :entityRevision");
  assert.deepEqual(bookWrite.Delete.ExpressionAttributeValues, { ":type": "Book", ":version": 1, ":entityRevision": 2 });
  assert.ok(calls.filter(call => call.operation === "GetItem").every(call => call.input.ConsistentRead));
  assert.deepEqual(await library.getControl(owner), { ...unfencedControl, libraryRevision: 5 });
}));

test("Book DELETE gives the same 404 for absent, foreign, and inactive Books", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  await seedLibraryItem(execute);
  await seedLibraryItem(execute, { ...readableBook, pk: libraryPartitionKey(OTHER) });
  await seedLibraryItem(execute, { ...readableBook, generationId: STAGED, sk: libraryBookKey(STAGED, BOOK) });
  const before = structuredClone(items);
  const library = createLibraryRepository({ tableName: TABLE, execute });
  const notFound = { code: "RESOURCE_NOT_FOUND", message: "Resource not found." };
  await assert.rejects(deleteBook({ library, principal: owner, bookId: BOOK, input: patchRevision }), notFound);
  await assert.rejects(deleteBook({ library, principal: owner, bookId: "00000000-0000-4000-8000-000000000010", input: patchRevision }), notFound);
  assert.ok(calls.filter(call => call.operation === "GetItem").every(({ input }) =>
    input.ConsistentRead && input.Key.pk === ownerPk && (input.Key.sk === "CONTROL" || input.Key.sk.startsWith(libraryBookPrefix(SOURCE)))));
  assert.equal(calls.filter(call => call.operation === "TransactWriteItems").length, 0);
  assert.deepEqual(items, before);
}));

test("Book DELETE validates both preconditions and rejects stale values before a transaction", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  await seedReadableLibrary(execute);
  const library = createLibraryRepository({ tableName: TABLE, execute });
  const command = { library, principal: owner, bookId: BOOK, input: patchRevision };
  const before = structuredClone(items);
  calls.length = 0;
  for (const invalid of [
    { ...command, bookId: "invalid" },
    { ...command, input: { expectedEntityRevision: 2 } },
    { ...command, input: { expectedGeneration: SOURCE } },
    { ...command, input: { ...patchRevision, ownerId: OTHER } },
  ]) {
    await assert.rejects(deleteBook(invalid), { code: "INVALID_REQUEST" });
  }
  assert.equal(calls.length, 0);
  await assert.rejects(deleteBook({ ...command, input: { ...patchRevision, expectedGeneration: STAGED } }), { code: "STALE_GENERATION" });
  await assert.rejects(deleteBook({ ...command, input: { ...patchRevision, expectedEntityRevision: 1 } }), { code: "STALE_ENTITY_REVISION" });
  assert.equal(calls.filter(call => call.operation === "TransactWriteItems").length, 0);
  assert.deepEqual(items, before);
}));

test("Book DELETE rolls back when a Book or Library revision changes before commit", () => withPrincipal(async owner => {
  for (const changeBook of [true, false]) {
    const { execute, items } = createMemoryPort();
    await seedReadableLibrary(execute);
    const writer = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
    const changed = changeBook ? { ...readableBook, title: "Concurrent edit" } : { ...defaultShelf, name: "Concurrent rename" };
    let afterEdit;
    let cancellation;
    const library = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(operation, input) {
      if (operation !== "TransactWriteItems") return execute(operation, input);
      await writer.commitOrdinaryWrite(owner, { ...source, expectedEntityRevision: changed.entityRevision,
        item: { ...changed, entityRevision: changed.entityRevision + 1 } });
      afterEdit = structuredClone(items);
      try { return await execute(operation, input); } catch (error) {
        cancellation = error.CancellationReasons;
        throw error;
      }
    } });
    await assert.rejects(deleteBook({ library, principal: owner, bookId: BOOK, input: patchRevision }),
      { code: changeBook ? "STALE_ENTITY_REVISION" : "STALE_LIBRARY_REVISION" });
    assert.deepEqual(cancellation, [{ Code: "ConditionalCheckFailed" }, { Code: changeBook ? "ConditionalCheckFailed" : "None" }]);
    assert.deepEqual(items, afterEdit);
    assert.deepEqual(await writer.getControl(owner), { ...unfencedControl, libraryRevision: 5 });
  }
}));

test("Book DELETE rejects a fence acquired before commit and preserves the fenced state", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  await seedReadableLibrary(execute);
  const writer = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  let fence;
  let fenced;
  const library = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(operation, input) {
    if (operation === "TransactWriteItems") {
      fence = await writer.acquireWriterFence(owner, source);
      fenced = structuredClone(items);
    }
    return execute(operation, input);
  } });
  await assert.rejects(deleteBook({ library, principal: owner, bookId: BOOK, input: patchRevision }), { code: "LIBRARY_BUSY" });
  assert.equal(calls.filter(call => call.operation === "TransactWriteItems").length, 1);
  assert.deepEqual(items, fenced);
  assert.deepEqual(await writer.getControl(owner), { ...unfencedControl, activeOperation: fence });
  assert.deepEqual(await writer.getBook(owner, SOURCE, BOOK), readableBook);
}));

test("Book POST creates at revision zero and commits the Book, CONTROL, and bounded receipt together", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  await seedReadableLibrary(execute);
  const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const created = await createBookCommand(library, owner);
  assert.match(created.item.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(created.item.entityRevision, 0);
  assert.equal(created.item.createdAt, CLOCK);
  assert.equal(created.item.updatedAt, CLOCK);
  assert.deepEqual(created.library, { generationId: SOURCE, libraryRevision: 5 });
  const [{ input: { TransactItems } }] = calls.filter(x => x.operation === "TransactWriteItems");
  assert.equal(TransactItems.length, 3);
  const [{ Put: settlement }, { Update: controlUpdate }, { Put: insert }] = TransactItems;
  assert.equal(settlement.Item.state, "COMPLETED");
  assert.deepEqual(settlement.Item.result, { kind: "BOOK_CREATED", resourceId: created.item.id, generationId: SOURCE,
    libraryRevision: 5, createdAt: CLOCK });
  assert.ok(!JSON.stringify(settlement.Item).includes(createInput.notes));
  assert.equal(insert.ConditionExpression, "attribute_not_exists(#pk)");
  assert.equal(insert.Item.pk, ownerPk);
  assert.equal(insert.Item.sk, libraryBookKey(SOURCE, created.item.id));
  assert.equal(controlUpdate.ExpressionAttributeValues[":revision"], 4);
  assert.match(controlUpdate.ConditionExpression, /attribute_not_exists\(#fence\) OR #fence\.#expiry <= :now/);
  assert.deepEqual(await library.getBook(owner, SOURCE, created.item.id), insert.Item);
  assert.deepEqual(await library.getControl(owner), { ...unfencedControl, libraryRevision: 5 });
  assert.equal(items.size, 6);
}));

test("Book POST validates input and the idempotency key before reads", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  const library = createLibraryRepository({ tableName: TABLE, execute });
  for (const invalid of [{ ...createInput, pages: 5.5 }, { ...createInput, title: " " }, { ...createInput, pk: ownerPk },
    { ...createInput, expectedEntityRevision: 0 }, { ...createInput, progress: 91 }]) {
    await assert.rejects(createBookCommand(library, owner, invalid), { code: "INVALID_REQUEST" });
  }
  await assert.rejects(createBookCommand(library, owner, createInput, "invalid key"), { code: "INVALID_REQUEST" });
  await assert.rejects(createBookCommand(library, { ...owner }), /server principal/);
  assert.equal(calls.length, 0);
}));

test("Book POST makes absent, foreign, and inactive destinations indistinguishable", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  await seedReadableLibrary(execute);
  await seedLibraryItem(execute, { ...destination, pk: libraryPartitionKey(OTHER) });
  await seedLibraryItem(execute, { ...destination, generationId: STAGED, sk: libraryBookshelfKey(STAGED, DESTINATION) });
  const before = structuredClone(items);
  const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  for (const bookshelfId of [DESTINATION, "00000000-0000-4000-8000-000000000010"]) {
    await assert.rejects(createBookCommand(library, owner, { ...createInput, bookshelfId }),
      { code: "RESOURCE_NOT_FOUND", message: "Resource not found." });
  }
  assert.deepEqual(items, before);
  assert.ok(calls.filter(x => x.operation === "GetItem").every(x => x.input.ConsistentRead && x.input.Key.pk === ownerPk));
  assert.ok(!calls.some(x => x.operation === "TransactWriteItems"));
}));

test("Book POST enforces the collection limit using coherent Book-only pages", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  await seedLibraryItem(execute);
  await seedLibraryItem(execute, defaultShelf);
  for (let index = 0; index < LIBRARY_LIMITS.books; index++) {
    const id = "17000000-0000-4000-8000-" + String(index).padStart(12, "0");
    await seedLibraryItem(execute, { ...readableBook, id, sk: libraryBookKey(SOURCE, id) });
  }
  const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  await assert.rejects(createBookCommand(library, owner), { code: "LIBRARY_LIMIT_REACHED" });
  const pages = calls.filter(x => x.operation === "Query");
  assert.ok(pages.length > 1);
  assert.ok(pages.every(x => x.input.ConsistentRead && x.input.ExpressionAttributeValues[":prefix"] === libraryBookPrefix(SOURCE)));
  assert.ok(!calls.some(x => x.operation === "TransactWriteItems"));
  assert.equal(items.size, LIBRARY_LIMITS.books + 2);
}));

test("Book POST rolls back a rejected transaction and settles the definite failure for replay", () => withPrincipal(async owner => {
  for (const conflict of ["destination", "fence", "collision"]) {
    const memory = createMemoryPort();
    await seedReadableLibrary(memory.execute);
    await seedLibraryItem(memory.execute, destination);
    const writer = createLibraryRepository({ tableName: TABLE, execute: memory.execute, now: () => new Date(CLOCK) });
    let candidate, existing, cancellation;
    const library = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(operation, input) {
      if (operation !== "TransactWriteItems") return memory.execute(operation, input);
      assert.equal(candidate, undefined, "The rejected mutation must not be retried.");
      candidate = input.TransactItems[2].Put.Item;
      if (conflict === "destination") {
        // Model a committed structural change after the create command captured its snapshot.
        const [removed] = [...memory.items].find(([, row]) => row.sk === destination.sk);
        const [controlKey] = [...memory.items].find(([, row]) => row.sk === "CONTROL");
        memory.items.delete(removed);
        memory.items.set(controlKey, { ...unfencedControl, libraryRevision: 5 });
      } else if (conflict === "fence") {
        await writer.acquireWriterFence(owner, source);
      } else {
        existing = { ...candidate, title: "Existing Book with colliding ID" };
        await seedLibraryItem(memory.execute, existing);
      }
      try { return await memory.execute(operation, input); } catch (error) {
        cancellation = error.CancellationReasons;
        throw error;
      }
    } });
    const input = { ...createInput, bookshelfId: DESTINATION };
    const code = conflict === "destination" ? "RESOURCE_NOT_FOUND" : "LIBRARY_BUSY";
    await assert.rejects(createBookCommand(library, owner, input), { code });
    assert.deepEqual(cancellation.map(x => x.Code), conflict === "collision"
      ? ["None", "None", "ConditionalCheckFailed"] : ["None", "ConditionalCheckFailed", "None"]);
    assert.deepEqual(await library.getBook(owner, SOURCE, candidate.id), existing);
    assert.equal((await library.getControl(owner)).libraryRevision, conflict === "destination" ? 5 : 4);
    assert.deepEqual(await library.getBook(owner, SOURCE, BOOK), readableBook);
    const failed = [...memory.items.values()].find(x => x.itemType === "Idempotency");
    assert.equal(failed.state, "FAILED");
    assert.deepEqual(failed.result, { kind: "ERROR", code });
    const calls = memory.calls.length;
    await assert.rejects(createBookCommand(library, owner, input), { code });
    assert.deepEqual(memory.calls.slice(calls).map(x => x.operation), ["GetItem"]);
  }
}));

test("Book POST returns in-progress guidance and rejects changed input while the first claim is live", () => withPrincipal(async owner => {
  const memory = createMemoryPort();
  await seedReadableLibrary(memory.execute);
  const second = createLibraryRepository({ tableName: TABLE, execute: memory.execute, now: () => new Date(CLOCK) });
  const first = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(operation, input) {
    if (operation === "TransactWriteItems") {
      assert.deepEqual(await createBookCommand(second, owner), { outcome: "IN_PROGRESS", retryAfterSeconds: 1 });
      await assert.rejects(createBookCommand(second, owner, { ...createInput, title: "Conflicting title" }),
        { code: "IDEMPOTENCY_CONFLICT" });
      await assert.rejects(createBookCommand(second, owner, { ...createInput, expectedGeneration: STAGED }),
        { code: "IDEMPOTENCY_CONFLICT" });
    }
    return memory.execute(operation, input);
  } });
  const created = await createBookCommand(first, owner);
  assert.deepEqual(await createBookCommand(second, owner), created);
  assert.equal(memory.calls.filter(x => x.operation === "TransactWriteItems").length, 1);
  assert.equal((await second.getControl(owner)).libraryRevision, 5);
}));

test("Book POST reconstructs the original result after the Book and library revision change", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  await seedReadableLibrary(execute);
  const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const original = await createBookCommand(library, owner);
  await updateBook({ library, principal: owner, bookId: original.item.id, at: CLOCK,
    input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, title: "Later edit" } });
  const before = structuredClone(items);
  const earlier = calls.length;
  // The explicit empty ISBN and the omitted ISBN have the same normalized command identity.
  assert.deepEqual(await createBookCommand(library, owner, { ...createInput, isbn: "" }), original);
  assert.deepEqual(calls.slice(earlier).map(x => x.operation), ["GetItem"]);
  assert.deepEqual(items, before);
  await assert.rejects(createBookCommand(library, owner, { ...createInput, notes: "Other notes" }), { code: "IDEMPOTENCY_CONFLICT" });
  assert.equal((await library.getControl(owner)).libraryRevision, 6);
  assert.equal((await library.getBook(owner, SOURCE, original.item.id)).title, "Later edit");
}));

test("Book POST recovers a committed response lost after the write, including on the next retry", () => withPrincipal(async owner => {
  for (const lostReadback of [false, true]) {
    const memory = createMemoryPort();
    await seedReadableLibrary(memory.execute);
    const stopped = new Error("commit response lost");
    let committed, interrupt = false;
    const library = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(operation, input) {
      if (interrupt && operation === "GetItem") {
        interrupt = false;
        throw new Error("receipt readback unavailable");
      }
      const response = await memory.execute(operation, input);
      if (operation === "TransactWriteItems") {
        committed = input.TransactItems[2].Put.Item;
        interrupt = lostReadback;
        throw stopped;
      }
      return response;
    } });
    if (lostReadback) await assert.rejects(createBookCommand(library, owner), error => error === stopped);
    else assert.equal((await createBookCommand(library, owner)).item.id, committed.id);
    const recovered = await createBookCommand(library, owner);
    assert.equal(recovered.item.id, committed.id);
    assert.deepEqual(recovered.library, { generationId: SOURCE, libraryRevision: 5 });
    assert.equal(memory.calls.filter(x => x.operation === "TransactWriteItems").length, 1);
  }
}));

test("Book POST preserves a pending claim when a write outcome cannot be confirmed", () => withPrincipal(async owner => {
  const memory = createMemoryPort();
  await seedReadableLibrary(memory.execute);
  const uncertain = Object.assign(new Error("transaction response timed out"), { name: "TimeoutError" });
  let attempts = 0;
  const library = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), execute(operation, input) {
    if (operation === "TransactWriteItems") {
      attempts++;
      throw uncertain;
    }
    return memory.execute(operation, input);
  } });
  await assert.rejects(createBookCommand(library, owner), error => error === uncertain);
  assert.deepEqual(await createBookCommand(library, owner), { outcome: "IN_PROGRESS", retryAfterSeconds: 1 });
  assert.equal(attempts, 1);
  assert.deepEqual(await library.getControl(owner), unfencedControl);
  const claim = [...memory.items.values()].find(x => x.itemType === "Idempotency");
  assert.equal(claim.state, "IN_PROGRESS");
  assert.ok(!Object.hasOwn(claim, "result"));
  assert.equal(memory.items.size, 5);
}));

test("Book POST isolates identical idempotency keys and Book writes by authenticated owner", () => withPrincipal(async owner => {
  const memory = createMemoryPort();
  await seedReadableLibrary(memory.execute);
  const otherPk = libraryPartitionKey(OTHER);
  await seedLibraryItem(memory.execute, { ...unfencedControl, pk: otherPk });
  const library = createLibraryRepository({ tableName: TABLE, execute: memory.execute, now: () => new Date(CLOCK) });
  const first = await createBookCommand(library, owner);
  await withPrincipal(async other => {
    await assert.rejects(createBookCommand(library, other), { code: "RESOURCE_NOT_FOUND" });
    await seedLibraryItem(memory.execute, { ...defaultShelf, pk: otherPk });
    const second = await createBookCommand(library, other);
    assert.notEqual(second.item.id, first.item.id);
    assert.equal(await library.getBook(other, SOURCE, first.item.id), undefined);
    assert.equal(await library.getBook(owner, SOURCE, second.item.id), undefined);
    assert.equal((await library.getControl(other)).libraryRevision, 5);
  }, { userId: OTHER, role: "ADMIN" });
  const claims = [...memory.items.values()].filter(x => x.itemType === "Idempotency");
  assert.deepEqual(new Set(claims.map(x => x.pk)), new Set([ownerPk, otherPk]));
  assert.equal(new Set(claims.map(x => x.sk)).size, 1);
  assert.deepEqual(await createBookCommand(library, owner), first);
}));

test("an ordinary write conditionally changes the entity and advances CONTROL in one transaction", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  await seedLibraryItem(execute);
  await seedLibraryItem(execute, book);
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  assert.deepEqual(await repository.commitOrdinaryWrite(owner, bookWrite), { kind: "RESOURCE", statusCode: 200, resourceId: BOOK });
  const { input } = calls.find(call => call.operation === "TransactWriteItems");
  const [{ Update: update }, { Put: put }] = input.TransactItems;
  assert.equal(input.TransactItems.length, 2);
  assert.deepEqual(update.Key, { pk: ownerPk, sk: "CONTROL" });
  assert.equal(update.TableName, TABLE);
  assert.equal(update.ConditionExpression, "#type = :control AND #version = :version AND #generation = :generation"
    + " AND #revision = :revision AND (attribute_not_exists(#fence) OR #fence.#expiry <= :now)");
  assert.equal(update.UpdateExpression, "SET #revision = #revision + :one REMOVE #fence");
  assert.deepEqual(update.ExpressionAttributeValues, {
    ":control": "LibraryControl", ":version": 1, ":generation": SOURCE, ":revision": 4, ":now": CLOCK, ":one": 1,
  });
  assert.equal(put.TableName, TABLE);
  assert.deepEqual(put.Item, bookWrite.item);
  assert.equal(put.ConditionExpression, "#type = :type AND #version = :version AND #entityRevision = :entityRevision");
  assert.equal(put.ExpressionAttributeValues[":entityRevision"], book.entityRevision);
  assert.deepEqual(await repository.getBook(owner, SOURCE, BOOK), bookWrite.item);
  assert.deepEqual(await repository.getControl(owner), { ...unfencedControl, libraryRevision: 5 });
  await assert.rejects(repository.acquireWriterFence(owner, source), PersistenceConflictError);
}));

test("a writer fence acquired after the CONTROL read rejects the entire ordinary transaction", () => withPrincipal(async owner => {
  const { execute } = createMemoryPort();
  await seedLibraryItem(execute);
  await seedLibraryItem(execute, book);
  const fenceRepository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  assert.deepEqual(await fenceRepository.getControl(owner), unfencedControl);
  let fence;
  const repository = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), execute: async (operation, input) => {
    if (operation === "TransactWriteItems") fence = await fenceRepository.acquireWriterFence(owner, source);
    return execute(operation, input);
  } });
  await assert.rejects(repository.commitOrdinaryWrite(owner, bookWrite), PersistenceConflictError);
  assert.ok(fence);
  assert.deepEqual(await repository.getBook(owner, SOURCE, BOOK), book);
  assert.deepEqual(await repository.getControl(owner), { ...unfencedControl, activeOperation: fence });
}));

test("an ordinary write can remove an expired fence and advance CONTROL at the expiry boundary", () => withPrincipal(async owner => {
  const { execute } = createMemoryPort();
  await seedLibraryItem(execute, control);
  await seedLibraryItem(execute, book);
  let clock = "2026-12-13T18:59:59.999Z";
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(clock) });
  await assert.rejects(repository.commitOrdinaryWrite(owner, bookWrite), PersistenceConflictError);
  assert.deepEqual(await repository.getControl(owner), control);
  clock = EXPIRES;
  await repository.commitOrdinaryWrite(owner, bookWrite);
  assert.deepEqual(await repository.getControl(owner), { ...unfencedControl, libraryRevision: 5 });
  assert.deepEqual(await repository.getBook(owner, SOURCE, BOOK), bookWrite.item);
  await assert.rejects(repository.renewWriterFence(owner, activeOperation), PersistenceConflictError);
}));

test("stale generation, Library revision, and entity revision each reject an ordinary write atomically", () => withPrincipal(async owner => {
  const { execute } = createMemoryPort();
  const inactiveBook = { ...book, generationId: STAGED, sk: libraryBookKey(STAGED, BOOK) };
  await seedLibraryItem(execute);
  await seedLibraryItem(execute, book);
  await seedLibraryItem(execute, inactiveBook);
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  await assert.rejects(repository.commitOrdinaryWrite(owner, { ...bookWrite, sourceGeneration: STAGED,
    item: { ...inactiveBook, entityRevision: 3 } }), PersistenceConflictError);
  await assert.rejects(repository.commitOrdinaryWrite(owner, { ...bookWrite, sourceLibraryRevision: 3 }), PersistenceConflictError);
  await assert.rejects(repository.commitOrdinaryWrite(owner, { ...bookWrite, expectedEntityRevision: 1, item: book }), PersistenceConflictError);
  await assert.rejects(repository.commitOrdinaryWrite(owner, { ...bookWrite, sourceLibraryRevision: Number.MAX_SAFE_INTEGER }), /revision/);
  assert.deepEqual(await repository.getBook(owner, SOURCE, BOOK), book);
  assert.deepEqual(await repository.getBook(owner, STAGED, BOOK), inactiveBook);
  assert.deepEqual(await repository.getControl(owner), unfencedControl);
}));

test("ordinary writes keep entity and idempotency keys inside the authenticated owner's partition", () => withPrincipal(async owner => {
  const { execute } = createMemoryPort();
  const otherPk = libraryPartitionKey(OTHER);
  const otherControl = { ...unfencedControl, pk: otherPk };
  await seedLibraryItem(execute);
  await seedLibraryItem(execute, book);
  await seedLibraryItem(execute, otherControl);
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const request = identifyIdempotentRequest(owner, {
    operationType: "book.update", idempotencyKey: "owner-write", targetId: BOOK, content: {}, preconditions: {},
  });
  const { claimId } = await repository.claimIdempotency(request);
  await withPrincipal(async other => {
    await assert.rejects(repository.commitOrdinaryWrite(other, bookWrite), /requested key/);
    const ownWrite = { ...bookWrite, item: { ...bookWrite.item, pk: otherPk } };
    await assert.rejects(repository.commitOrdinaryWrite(other, { ...ownWrite, idempotency: { request, claimId } }), /scope/);
    await assert.rejects(repository.commitOrdinaryWrite(other, ownWrite), PersistenceConflictError);
    assert.deepEqual(await repository.getControl(other), otherControl);
  }, { userId: OTHER, role: "ADMIN" });
  assert.deepEqual(await repository.getBook(owner, SOURCE, BOOK), book);
  assert.deepEqual(await repository.getControl(owner), unfencedControl);
  assert.equal((await repository.getIdempotency(request)).outcome, "IN_PROGRESS");
}));

test("idempotent creation settles with the fenced write and recovers the receipt after a lost response", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  await seedLibraryItem(execute, control);
  let clock = CLOCK;
  const repository = createLibraryRepository({ tableName: TABLE, now: () => new Date(clock), execute: async (operation, input) => {
    const reply = await execute(operation, input);
    if (operation === "TransactWriteItems") throw new Error("response lost after commit");
    return reply;
  } });
  const request = identifyIdempotentRequest(owner, {
    operationType: "bookshelf.create", idempotencyKey: "fenced-create", targetId: null,
    content: { name: "New shelf" }, preconditions: { expectedGeneration: SOURCE },
  });
  const { claimId } = await repository.claimIdempotency(request);
  const write = { ...source, item: { ...shelf, name: "New shelf" }, idempotency: { request, claimId } };
  await assert.rejects(repository.commitOrdinaryWrite(owner, write), PersistenceConflictError);
  assert.equal(await repository.getBookshelf(owner, SOURCE, SHELF), undefined);
  assert.deepEqual(await repository.getControl(owner), control);
  assert.equal((await repository.getIdempotency(request)).outcome, "IN_PROGRESS");

  clock = EXPIRES;
  const receipt = { kind: "BOOKSHELF_CREATED", resourceId: SHELF, generationId: SOURCE, libraryRevision: 5, createdAt: MADE };
  assert.deepEqual(await repository.commitOrdinaryWrite(owner, write), receipt);
  assert.deepEqual(await repository.commitOrdinaryWrite(owner, write), receipt);
  const transactions = calls.filter(call => call.operation === "TransactWriteItems");
  assert.equal(transactions.length, 2);
  for (const { input } of transactions) {
    assert.equal(input.TransactItems.length, 3);
    const [{ Put: settlement }, { Update: update }, { Put: insert }] = input.TransactItems;
    assert.equal(settlement.Item.pk, update.Key.pk);
    assert.equal(settlement.ExpressionAttributeValues[":claim"], claimId);
    assert.deepEqual(settlement.Item.result, receipt);
    assert.deepEqual(insert.Item, write.item);
    assert.equal(insert.ConditionExpression, "attribute_not_exists(#pk)");
  }
  assert.deepEqual(await repository.getIdempotency(request), { outcome: "REPLAY", result: receipt });
  assert.deepEqual(await repository.getBookshelf(owner, SOURCE, SHELF), write.item);
  assert.deepEqual(await repository.getControl(owner), { ...unfencedControl, libraryRevision: 5 });
}));

test("two writer-fence acquisitions against the same CONTROL snapshot have one winner", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  await seedLibraryItem(execute);
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const observed = await repository.getControl(owner);
  const contenders = { operationId: OPERATION, sourceGeneration: observed.activeGeneration, sourceLibraryRevision: observed.libraryRevision };
  const [winner, rejected] = await Promise.allSettled([
    repository.acquireWriterFence(owner, { ...contenders, attemptId: ATTEMPT, expiresAt: EXPIRES, pk: libraryPartitionKey(OTHER) }),
    repository.acquireWriterFence(owner, contenders),
  ]);
  assert.equal(winner.status, "fulfilled");
  const fence = winner.value;
  assert.notEqual(fence.attemptId, ATTEMPT);
  assert.equal(fence.expiresAt, "2026-12-13T18:02:00.000Z");
  assert.equal(rejected.status, "rejected");
  assert.ok(rejected.reason instanceof PersistenceConflictError);
  assert.deepEqual(await repository.getControl(owner), { ...observed, activeOperation: fence });

  const updates = calls.filter(call => call.operation === "UpdateItem");
  assert.equal(updates.length, 2);
  for (const { input } of updates) {
    assert.deepEqual(input.Key, { pk: ownerPk, sk: "CONTROL" });
    assert.equal(input.UpdateExpression, "SET #fence = :fence");
    assert.equal(input.ConditionExpression, "#type = :control AND #version = :version AND #generation = :generation"
      + " AND #revision = :revision AND (attribute_not_exists(#fence) OR #fence.#expiry <= :now)");
  }
  assert.notEqual(updates[0].input.ExpressionAttributeValues[":fence"].attemptId,
    updates[1].input.ExpressionAttributeValues[":fence"].attemptId);
}));

test("writer-fence acquisition conflicts on a changed generation, changed revision, or missing CONTROL", () => withPrincipal(async owner => {
  const { execute } = createMemoryPort();
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  await assert.rejects(repository.acquireWriterFence(owner, source), PersistenceConflictError);
  assert.equal(await repository.getControl(owner), undefined);
  await seedLibraryItem(execute, { ...unfencedControl, activeGeneration: STAGED, libraryRevision: 5 });
  await assert.rejects(repository.acquireWriterFence(owner, { ...source, sourceLibraryRevision: 5 }), PersistenceConflictError);
  await assert.rejects(repository.acquireWriterFence(owner, { ...source, sourceGeneration: STAGED }), PersistenceConflictError);
  assert.deepEqual(await repository.getControl(owner), { ...unfencedControl, activeGeneration: STAGED, libraryRevision: 5 });
}));

test("renewal extends the current fence once for the observed expiry and release clears only the fence", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  await seedLibraryItem(execute);
  let clock = CLOCK;
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(clock) });
  const fence = await repository.acquireWriterFence(owner, source);
  clock = "2026-12-13T18:01:30.000Z";
  const renewed = await repository.renewWriterFence(owner, fence);
  assert.deepEqual(renewed, { ...fence, expiresAt: "2026-12-13T18:02:30.000Z" });
  assert.deepEqual(await repository.getControl(owner), { ...unfencedControl, activeOperation: renewed });
  await assert.rejects(repository.renewWriterFence(owner, fence), PersistenceConflictError);
  clock = CLOCK;
  await assert.rejects(repository.renewWriterFence(owner, renewed), PersistenceConflictError);
  await repository.releaseWriterFence(owner, fence);
  assert.deepEqual(await repository.getControl(owner), unfencedControl);

  const [, renewal, ...remainingUpdates] = calls.filter(call => call.operation === "UpdateItem").map(call => call.input);
  const release = remainingUpdates.at(-1);
  const ownsFence = "#type = :control AND #version = :version AND #generation = :generation AND #revision = :revision"
    + " AND #fence.#source = :generation AND #fence.#sourceRevision = :revision"
    + " AND #fence.#operation = :operation AND #fence.#attempt = :attempt";
  assert.equal(renewal.ConditionExpression, ownsFence
    + " AND #fence.#expiry > :now AND #fence.#expiry = :observedExpiry AND #fence.#expiry <= :nextExpiry");
  assert.equal(renewal.UpdateExpression, "SET #fence.#expiry = :nextExpiry");
  assert.equal(release.ConditionExpression, ownsFence);
  assert.equal(release.UpdateExpression, "REMOVE #fence");
}));

test("an expired fence can be taken over and its superseded attempt can no longer renew, release, or stage", () => withPrincipal(async owner => {
  const { execute } = createMemoryPort();
  await seedLibraryItem(execute, control);
  let clock = "2026-12-13T18:59:59.999Z";
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(clock) });
  await assert.rejects(repository.acquireWriterFence(owner, source), PersistenceConflictError);
  clock = EXPIRES;
  await assert.rejects(repository.renewWriterFence(owner, activeOperation), PersistenceConflictError);
  await assert.rejects(repository.stageGeneration(owner, { ...activeOperation, generationId: STAGED }), PersistenceConflictError);
  const successor = await repository.acquireWriterFence(owner, source);
  assert.notEqual(successor.attemptId, activeOperation.attemptId);
  await assert.rejects(repository.renewWriterFence(owner, activeOperation), PersistenceConflictError);
  await assert.rejects(repository.releaseWriterFence(owner, activeOperation), PersistenceConflictError);
  await assert.rejects(repository.stageGeneration(owner, { ...activeOperation, generationId: STAGED }), PersistenceConflictError);
  assert.equal(await repository.getGeneration(owner, STAGED), undefined);
  const staged = await repository.stageGeneration(owner, { ...successor, generationId: STAGED });
  assert.deepEqual(await repository.getGeneration(owner, STAGED), staged);
  assert.deepEqual(await repository.getControl(owner), { ...unfencedControl, activeOperation: successor });
}));

test("another owner cannot renew, release, or stage under a foreign writer fence", () => withPrincipal(async owner => {
  const { execute } = createMemoryPort();
  const otherControl = { ...unfencedControl, pk: libraryPartitionKey(OTHER) };
  await seedLibraryItem(execute);
  await seedLibraryItem(execute, otherControl);
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const fence = await repository.acquireWriterFence(owner, source);
  await assert.rejects(repository.releaseWriterFence({ ...owner }, fence), /server principal/);
  await withPrincipal(async other => {
    const otherFence = await repository.acquireWriterFence(other, { ...source, pk: ownerPk });
    await assert.rejects(repository.renewWriterFence(other, fence), PersistenceConflictError);
    await assert.rejects(repository.releaseWriterFence(other, fence), PersistenceConflictError);
    await assert.rejects(repository.stageGeneration(other, { ...fence, generationId: STAGED }), PersistenceConflictError);
    assert.deepEqual(await repository.getControl(other), { ...otherControl, activeOperation: otherFence });
    assert.equal(await repository.getGeneration(other, STAGED), undefined);
  }, { userId: OTHER, role: "ADMIN" });
  assert.deepEqual(await repository.getControl(owner), { ...unfencedControl, activeOperation: fence });
  assert.equal(await repository.getGeneration(owner, STAGED), undefined);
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

test("activation atomically switches CONTROL to the ready generation and leaves the previous data retained", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  await seedLibraryItem(execute, control);
  await seedLibraryItem(execute, book);
  const stagedBook = { ...book, generationId: STAGED, sk: libraryBookKey(STAGED, BOOK) };
  await seedLibraryItem(execute, stagedBook);
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  await repository.stageGeneration(owner, { ...activeOperation, generationId: STAGED });
  await repository.markGenerationReady(owner, activationRequest);
  assert.deepEqual(await repository.getControl(owner), control);
  await assert.rejects(repository.commitOrdinaryWrite(owner, bookWrite), PersistenceConflictError);

  const receipt = { previousGeneration: SOURCE, libraryRevision: 5, activatedAt: CLOCK };
  assert.deepEqual(await repository.activateGeneration(owner, activationRequest), { activeGeneration: STAGED, ...receipt });
  const [ready, activation] = calls.filter(call => call.operation === "TransactWriteItems" && call.input.TransactItems[1]?.Update)
    .map(call => call.input.TransactItems);
  const liveCondition = "#type = :control AND #version = :version AND #generation = :generation AND #revision = :revision"
    + " AND #fence.#source = :generation AND #fence.#sourceRevision = :revision"
    + " AND #fence.#operation = :operation AND #fence.#attempt = :attempt AND #fence.#expiry > :now";
  const generationCondition = "#type = :type AND #version = :version AND #generation = :generation"
    + " AND #operation = :operation AND #attempt = :attempt AND attribute_not_exists(#activation)";
  assert.equal(ready.length, 2);
  assert.deepEqual(ready[0].ConditionCheck.Key, { pk: ownerPk, sk: "CONTROL" });
  assert.equal(ready[0].ConditionCheck.ConditionExpression, liveCondition);
  assert.equal(ready[1].Update.ConditionExpression, generationCondition + " AND #createdAt <= :now");
  assert.equal(ready[1].Update.UpdateExpression, "SET #readyAt = if_not_exists(#readyAt, :now)");
  assert.equal(activation.length, 2);
  const [{ Update: update }, { Update: metadata }] = activation;
  assert.deepEqual(update.Key, { pk: ownerPk, sk: "CONTROL" });
  assert.equal(update.ConditionExpression, liveCondition);
  assert.equal(update.UpdateExpression, "SET #generation = :nextGeneration, #revision = :nextRevision REMOVE #fence");
  assert.deepEqual(update.ExpressionAttributeValues, {
    ":control": "LibraryControl", ":version": 1, ":generation": SOURCE, ":revision": 4, ":operation": OPERATION,
    ":attempt": ATTEMPT, ":now": CLOCK, ":nextGeneration": STAGED, ":nextRevision": 5,
  });
  assert.deepEqual(metadata.Key, { pk: ownerPk, sk: libraryGenerationKey(STAGED) });
  assert.equal(metadata.ConditionExpression, generationCondition + " AND #readyAt <= :now");
  assert.deepEqual(metadata.ExpressionAttributeValues[":activation"], receipt);
  assert.deepEqual(await repository.getControl(owner), { ...unfencedControl, activeGeneration: STAGED, libraryRevision: 5 });
  assert.deepEqual((await repository.getGeneration(owner, STAGED)).activation, receipt);
  await assert.rejects(repository.commitOrdinaryWrite(owner, { ...bookWrite, sourceLibraryRevision: 5 }), PersistenceConflictError);
  assert.deepEqual(await repository.getBook(owner, SOURCE, BOOK), book);
  await repository.commitOrdinaryWrite(owner, { ...bookWrite, sourceGeneration: STAGED,
    sourceLibraryRevision: 5, item: { ...stagedBook, entityRevision: 3 } });
  assert.deepEqual(await repository.getControl(owner), { ...unfencedControl, activeGeneration: STAGED, libraryRevision: 6 });
}));

test("missing or unfinished staging rolls back activation and leaves the live fence in place", () => withPrincipal(async owner => {
  const { execute } = createMemoryPort();
  await seedLibraryItem(execute, control);
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  await assert.rejects(repository.markGenerationReady(owner, activationRequest), PersistenceConflictError);
  await assert.rejects(repository.activateGeneration(owner, activationRequest), PersistenceConflictError);
  const staged = await repository.stageGeneration(owner, { ...activeOperation, generationId: STAGED });
  await assert.rejects(repository.activateGeneration(owner, activationRequest), PersistenceConflictError);
  assert.deepEqual(await repository.getControl(owner), control);
  assert.deepEqual(await repository.getGeneration(owner, STAGED), staged);
}));

test("activation rejects stale source generation and revision even for a ready target", () => withPrincipal(async owner => {
  const { execute } = createMemoryPort();
  await seedLibraryItem(execute, control);
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const staged = await repository.stageGeneration(owner, { ...activeOperation, generationId: STAGED });
  await repository.markGenerationReady(owner, activationRequest);
  await assert.rejects(repository.activateGeneration(owner, { ...activationRequest,
    fence: { ...activeOperation, sourceGeneration: OTHER } }), PersistenceConflictError);
  await assert.rejects(repository.activateGeneration(owner, { ...activationRequest,
    fence: { ...activeOperation, sourceLibraryRevision: 3 } }), PersistenceConflictError);
  assert.deepEqual(await repository.getControl(owner), control);
  assert.deepEqual(await repository.getGeneration(owner, STAGED), { ...staged, readyAt: CLOCK });
}));

test("activation rejects expired attempts and prevents a successor from publishing their staged data", () => withPrincipal(async owner => {
  const { execute } = createMemoryPort();
  await seedLibraryItem(execute, control);
  let clock = CLOCK;
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(clock) });
  await repository.stageGeneration(owner, { ...activeOperation, generationId: STAGED });
  await repository.markGenerationReady(owner, activationRequest);
  const ready = await repository.getGeneration(owner, STAGED);
  clock = EXPIRES;
  await assert.rejects(repository.markGenerationReady(owner, activationRequest), PersistenceConflictError);
  await assert.rejects(repository.activateGeneration(owner, activationRequest), PersistenceConflictError);
  assert.deepEqual(await repository.getControl(owner), control);

  const successor = await repository.acquireWriterFence(owner, source);
  const successorRequest = { ...activationRequest, fence: successor };
  await assert.rejects(repository.activateGeneration(owner, activationRequest), PersistenceConflictError);
  await assert.rejects(repository.markGenerationReady(owner, successorRequest), PersistenceConflictError);
  await assert.rejects(repository.activateGeneration(owner, successorRequest), PersistenceConflictError);
  assert.deepEqual(await repository.getControl(owner), { ...unfencedControl, activeOperation: successor });
  assert.deepEqual(await repository.getGeneration(owner, STAGED), ready);
}));

test("activation never uses staged metadata from another owner even with matching IDs", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  const otherControl = { ...control, pk: libraryPartitionKey(OTHER) };
  await seedLibraryItem(execute, control);
  await seedLibraryItem(execute, otherControl);
  const repository = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const staged = await repository.stageGeneration(owner, { ...activeOperation, generationId: STAGED });
  await repository.markGenerationReady(owner, activationRequest);
  await withPrincipal(async other => {
    await assert.rejects(repository.markGenerationReady(other, activationRequest), PersistenceConflictError);
    await assert.rejects(repository.activateGeneration(other, { ...activationRequest, pk: ownerPk }), PersistenceConflictError);
    assert.deepEqual(await repository.getControl(other), otherControl);
    assert.equal(await repository.getGeneration(other, STAGED), undefined);
    const { input } = calls.filter(call => call.operation === "TransactWriteItems").at(-1);
    assert.ok(input.TransactItems.every(({ Update }) => Update.Key.pk === otherControl.pk));
  }, { userId: OTHER, role: "ADMIN" });
  assert.deepEqual(await repository.getControl(owner), control);
  assert.deepEqual(await repository.getGeneration(owner, STAGED), { ...staged, readyAt: CLOCK });
}));

test("an activation retry recovers the exact committed receipt after a lost response", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  await seedLibraryItem(execute, control);
  let clock = CLOCK;
  let lost = false;
  const repository = createLibraryRepository({ tableName: TABLE, now: () => new Date(clock), execute: async (operation, input) => {
    const result = await execute(operation, input);
    if (operation === "TransactWriteItems" && input.TransactItems[1]?.Update?.UpdateExpression === "SET #activation = :activation") {
      lost = true;
      throw new Error("response lost after commit");
    }
    return result;
  } });
  await repository.stageGeneration(owner, { ...activeOperation, generationId: STAGED });
  await repository.markGenerationReady(owner, activationRequest);
  const receipt = { activeGeneration: STAGED, previousGeneration: SOURCE, libraryRevision: 5, activatedAt: CLOCK };
  assert.deepEqual(await repository.activateGeneration(owner, activationRequest), receipt);
  assert.ok(lost);
  assert.ok(calls.at(-1).input.ConsistentRead);
  clock = EXPIRES;
  assert.deepEqual(await repository.activateGeneration(owner, activationRequest), receipt);
  await assert.rejects(repository.activateGeneration(owner, { ...activationRequest,
    fence: { ...activeOperation, sourceLibraryRevision: 3 } }), PersistenceConflictError);
  assert.deepEqual(await repository.getControl(owner), { ...unfencedControl, activeGeneration: STAGED, libraryRevision: 5 });
}));

const createShelfInput = { expectedGeneration: SOURCE, name: "  Poetry  " };
const createShelfKey = "create-shelf-test";
const createShelfCommand = (library, principal, input = createShelfInput, idempotencyKey = createShelfKey) =>
  createBookshelf({ library, principal, input, idempotencyKey, at: CLOCK });

test("Bookshelf GET and list return owner-scoped shelves coherently and hide foreign or inactive records", () => withPrincipal(async owner => {
  const { execute, calls } = createMemoryPort();
  const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK), cursorKey });
  await assert.rejects(library.readCurrentBookshelf(owner, "invalid"), /bookshelf ID/);
  assert.equal(calls.length, 0);
  await assert.rejects(library.readCurrentBookshelf(owner, SHELF), readFailure("LIBRARY_NOT_INITIALIZED"));

  await seedReadableLibrary(execute);
  await seedLibraryItem(execute, destination);
  await seedLibraryItem(execute, { ...destination, pk: libraryPartitionKey(OTHER), id: "00000000-0000-4000-8000-000000000019",
    sk: libraryBookshelfKey(SOURCE, "00000000-0000-4000-8000-000000000019") });
  await seedLibraryItem(execute, { ...destination, generationId: STAGED, id: "00000000-0000-4000-8000-000000000020",
    sk: libraryBookshelfKey(STAGED, "00000000-0000-4000-8000-000000000020") });

  const current = await library.readCurrentBookshelf(owner, DESTINATION);
  assert.deepEqual(current, {
    library: { generationId: SOURCE, libraryRevision: 4 },
    item: { id: DESTINATION, name: "Reference", isDefault: false, entityRevision: 0, createdAt: MADE, updatedAt: CLOCK },
  });
  assert.equal(await library.readCurrentBookshelf(owner, "00000000-0000-4000-8000-000000000019"), undefined);
  assert.equal(await library.readCurrentBookshelf(owner, "00000000-0000-4000-8000-000000000020"), undefined);

  const page1 = await library.readLibraryPage(owner, { collection: "bookshelves", limit: 1 });
  assert.equal(page1.items.length, 1);
  assert.ok(page1.nextCursor);
  const page2 = await library.readLibraryPage(owner, { collection: "bookshelves", limit: 1, cursor: page1.nextCursor });
  assert.equal(page2.items.length, 1);
  assert.deepEqual(new Set([page1.items[0].id, page2.items[0].id]), new Set([SHELF, DESTINATION]));
  assert.ok(page1.items.every(item => !Object.hasOwn(item, "bookIds")));
}));

test("Bookshelf POST creates a trimmed non-default shelf and commits entity, CONTROL, and bounded receipt together", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  await seedReadableLibrary(execute);
  const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const created = await createShelfCommand(library, owner);
  assert.match(created.item.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(created.item.name, "Poetry");
  assert.equal(created.item.isDefault, false);
  assert.equal(created.item.entityRevision, 0);
  assert.equal(created.item.createdAt, CLOCK);
  assert.equal(created.item.updatedAt, CLOCK);
  assert.deepEqual(created.library, { generationId: SOURCE, libraryRevision: 5 });

  const [{ input: { TransactItems } }] = calls.filter(x => x.operation === "TransactWriteItems");
  assert.equal(TransactItems.length, 3);
  const [{ Put: settlement }, { Update: controlUpdate }, { Put: insert }] = TransactItems;
  assert.equal(settlement.Item.state, "COMPLETED");
  assert.deepEqual(settlement.Item.result, { kind: "BOOKSHELF_CREATED", resourceId: created.item.id,
    generationId: SOURCE, libraryRevision: 5, createdAt: CLOCK });
  assert.ok(!JSON.stringify(settlement.Item).includes("Poetry"));
  assert.equal(insert.ConditionExpression, "attribute_not_exists(#pk)");
  assert.equal(insert.Item.pk, ownerPk);
  assert.equal(insert.Item.sk, libraryBookshelfKey(SOURCE, created.item.id));
  assert.equal(insert.Item.isDefault, false);
  assert.equal(controlUpdate.ExpressionAttributeValues[":revision"], 4);
  assert.deepEqual(await library.getBookshelf(owner, SOURCE, created.item.id), insert.Item);
  assert.deepEqual(await library.getControl(owner), { ...unfencedControl, libraryRevision: 5 });
  assert.equal(items.size, 6);
}));

test("Bookshelf POST validates input, key, and principal before storage reads and rejects uninitialized or stale libraries", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  for (const invalid of [
    { expectedGeneration: SOURCE, name: "   " },
    { expectedGeneration: SOURCE, name: "🙃".repeat(33) },
    { expectedGeneration: SOURCE, name: "Valid", isDefault: true },
    { expectedGeneration: SOURCE, name: "Valid", expectedEntityRevision: 0 },
    { expectedGeneration: SOURCE, name: "Valid", userId: OTHER },
    { expectedGeneration: "not-a-uuid", name: "Valid" },
  ]) {
    await assert.rejects(createShelfCommand(library, owner, invalid), { code: "INVALID_REQUEST" });
  }
  await assert.rejects(createShelfCommand(library, owner, createShelfInput, "invalid key"), { code: "INVALID_REQUEST" });
  await assert.rejects(createShelfCommand(library, { ...owner }), /server principal/);
  assert.equal(calls.length, 0);

  await assert.rejects(createShelfCommand(library, owner), { code: "LIBRARY_NOT_INITIALIZED" });
  assert.equal(items.size, 0);

  await seedReadableLibrary(execute);
  const beforeStale = calls.length;
  await assert.rejects(createShelfCommand(library, owner, { expectedGeneration: STAGED, name: "Poetry" }),
    { code: "STALE_GENERATION" });
  assert.ok(!calls.slice(beforeStale).some(x => x.operation === "PutItem" || x.operation === "TransactWriteItems"));
}));

test("Bookshelf POST enforces Unicode/NFC case-insensitive name uniqueness and the 200-shelf collection limit", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  await seedReadableLibrary(execute);
  const cafeId = "00000000-0000-4000-8000-000000000030";
  const greekId = "00000000-0000-4000-8000-000000000031";
  await seedLibraryItem(execute, { ...destination, id: cafeId, sk: libraryBookshelfKey(SOURCE, cafeId), name: "Café" });
  await seedLibraryItem(execute, { ...destination, id: greekId, sk: libraryBookshelfKey(SOURCE, greekId), name: "ΛΟΓΟΣ" });
  const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });

  for (const collision of [" my library ", "MY LIBRARY", "  CAFE\u0301 ", "λογος", "λογοσ"]) {
    await assert.rejects(createShelfCommand(library, owner, { expectedGeneration: SOURCE, name: collision }),
      { code: "BOOKSHELF_NAME_CONFLICT", message: "That bookshelf name is already in use." });
  }
  assert.ok(!calls.some(x => x.operation === "TransactWriteItems"));

  for (let index = 3; index < LIBRARY_LIMITS.bookshelves; index++) {
    const id = "21000000-0000-4000-8000-" + String(index).padStart(12, "0");
    await seedLibraryItem(execute, { ...destination, id, sk: libraryBookshelfKey(SOURCE, id), name: `Shelf ${index}` });
  }
  const before = items.size;
  await assert.rejects(createShelfCommand(library, owner, { expectedGeneration: SOURCE, name: "Shelf 200" }),
    { code: "LIBRARY_LIMIT_REACHED" });
  const queries = calls.filter(x => x.operation === "Query");
  assert.ok(queries.length >= 2);
  assert.ok(queries.every(x => x.input.ConsistentRead && x.input.ExpressionAttributeValues[":prefix"] === libraryBookshelfPrefix(SOURCE)));
  assert.equal(items.size, before);
}));

test("Bookshelf POST settles definite conflicts on concurrent name collision, revision drift, and live fence", () => withPrincipal(async owner => {
  for (const conflict of ["name", "revision", "fence"]) {
    const memory = createMemoryPort();
    await seedReadableLibrary(memory.execute);
    const writer = createLibraryRepository({ tableName: TABLE, execute: memory.execute, now: () => new Date(CLOCK) });
    let candidate;
    const library = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(operation, input) {
      if (operation !== "TransactWriteItems") return memory.execute(operation, input);
      assert.equal(candidate, undefined, "Rejected Bookshelf create must not retry automatically.");
      candidate = input.TransactItems[2].Put.Item;
      if (conflict === "name") {
        await createBookshelf({ library: writer, principal: owner,
          input: { expectedGeneration: SOURCE, name: "POETRY" }, idempotencyKey: "winner-key", at: CLOCK });
      } else if (conflict === "revision") {
        await createBookshelf({ library: writer, principal: owner,
          input: { expectedGeneration: SOURCE, name: "History" }, idempotencyKey: "other-key", at: CLOCK });
      } else {
        await writer.acquireWriterFence(owner, source);
      }
      return memory.execute(operation, input);
    } });
    const expectedCode = conflict === "name" ? "BOOKSHELF_NAME_CONFLICT"
      : conflict === "revision" ? "STALE_LIBRARY_REVISION" : "LIBRARY_BUSY";
    await assert.rejects(createShelfCommand(library, owner), { code: expectedCode });
    assert.equal(await writer.getBookshelf(owner, SOURCE, candidate.id), undefined);
    const callsBeforeReplay = memory.calls.length;
    await assert.rejects(createShelfCommand(library, owner), { code: expectedCode });
    assert.deepEqual(memory.calls.slice(callsBeforeReplay).map(x => x.operation), ["GetItem"]);
  }
}));

test("Bookshelf POST reconstructs original creation after later rename, enforces replay conflicts, and isolates owners", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  await seedReadableLibrary(execute);
  const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  const original = await createShelfCommand(library, owner);
  await renameBookshelf({ library, principal: owner, bookshelfId: original.item.id, at: CLOCK,
    input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, name: "Classic Poetry" } });

  const before = structuredClone(items);
  const earlier = calls.length;
  // Leading/trailing spaces normalize to the exact same semantic shelf name.
  assert.deepEqual(await createShelfCommand(library, owner, { expectedGeneration: SOURCE, name: "Poetry" }), original);
  assert.deepEqual(calls.slice(earlier).map(x => x.operation), ["GetItem"]);
  assert.deepEqual(items, before);
  // Different casing is a different display name and must conflict on the same key.
  await assert.rejects(createShelfCommand(library, owner, { expectedGeneration: SOURCE, name: "POETRY" }),
    { code: "IDEMPOTENCY_CONFLICT" });
  assert.equal((await library.getBookshelf(owner, SOURCE, original.item.id)).name, "Classic Poetry");

  // Another owner (including ADMIN) can use the exact same shelf name and idempotency key in their own partition.
  const otherPk = libraryPartitionKey(OTHER);
  await seedLibraryItem(execute, { ...unfencedControl, pk: otherPk });
  await seedLibraryItem(execute, { ...defaultShelf, pk: otherPk });
  await withPrincipal(async other => {
    const otherCreated = await createShelfCommand(library, other);
    assert.notEqual(otherCreated.item.id, original.item.id);
    assert.equal(await library.getBookshelf(other, SOURCE, original.item.id), undefined);
    assert.equal(await library.getBookshelf(owner, SOURCE, otherCreated.item.id), undefined);
  }, { userId: OTHER, role: "ADMIN" });
}));

test("Bookshelf POST preserves a pending claim on uncertain write and recovers a lost commit response", () => withPrincipal(async owner => {
  const uncertainMemory = createMemoryPort();
  await seedReadableLibrary(uncertainMemory.execute);
  const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
  const uncertainLib = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), execute(op, input) {
    if (op === "TransactWriteItems") throw timeout;
    return uncertainMemory.execute(op, input);
  } });
  await assert.rejects(createShelfCommand(uncertainLib, owner), err => err === timeout);
  assert.deepEqual(await createShelfCommand(uncertainLib, owner), { outcome: "IN_PROGRESS", retryAfterSeconds: 1 });

  const lostMemory = createMemoryPort();
  await seedReadableLibrary(lostMemory.execute);
  const lostErr = new Error("response lost after commit");
  let committed;
  const lostLib = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(op, input) {
    const res = await lostMemory.execute(op, input);
    if (op === "TransactWriteItems") {
      committed = input.TransactItems[2].Put.Item;
      throw lostErr;
    }
    return res;
  } });
  const recovered = await createShelfCommand(lostLib, owner);
  assert.equal(recovered.item.id, committed.id);
  assert.deepEqual(recovered.library, { generationId: SOURCE, libraryRevision: 5 });
  assert.deepEqual(await createShelfCommand(lostLib, owner), recovered);
  assert.equal(lostMemory.calls.filter(x => x.operation === "TransactWriteItems").length, 1);
}));

test("Bookshelf PATCH renames non-default shelves, allows self-case updates, and protects default and uniqueness", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  await seedReadableLibrary(execute);
  await seedLibraryItem(execute, destination);
  const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });

  // Input validation before reads.
  const before = calls.length;
  for (const invalid of [
    { bookshelfId: "bad-id", input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, name: "Valid" } },
    { bookshelfId: DESTINATION, input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, name: "  " } },
    { bookshelfId: DESTINATION, input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, name: "Valid", isDefault: true } },
    { bookshelfId: DESTINATION, input: { expectedGeneration: SOURCE, name: "Valid" } },
  ]) {
    await assert.rejects(renameBookshelf({ library, principal: owner, ...invalid, at: CLOCK }), { code: "INVALID_REQUEST" });
  }
  await assert.rejects(renameBookshelf({ library, principal: { ...owner }, bookshelfId: DESTINATION,
    input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, name: "Valid" }, at: CLOCK }), /server principal/);
  assert.equal(calls.length, before);

  // Default shelf protection skips full shelf query.
  const beforeDefault = calls.length;
  await assert.rejects(renameBookshelf({ library, principal: owner, bookshelfId: SHELF,
    input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, name: "Renamed Default" }, at: CLOCK }),
    { code: "DEFAULT_BOOKSHELF_PROTECTED", message: "The default bookshelf is protected." });
  assert.equal(calls.slice(beforeDefault).filter(x => x.operation === "Query").length, 0);

  // Stale revision on default shelf reports STALE_ENTITY_REVISION before DEFAULT_BOOKSHELF_PROTECTED.
  await assert.rejects(renameBookshelf({ library, principal: owner, bookshelfId: SHELF,
    input: { expectedGeneration: SOURCE, expectedEntityRevision: 1, name: "Renamed Default" }, at: CLOCK }),
    { code: "STALE_ENTITY_REVISION" });

  // Collision with default shelf name.
  await assert.rejects(renameBookshelf({ library, principal: owner, bookshelfId: DESTINATION,
    input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, name: "  my library " }, at: CLOCK }),
    { code: "BOOKSHELF_NAME_CONFLICT" });

  // Self-case rename succeeds and advances revisions once.
  const selfCase = await renameBookshelf({ library, principal: owner, bookshelfId: DESTINATION,
    input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, name: "  REFERENCE " }, at: CLOCK });
  assert.deepEqual(selfCase, {
    library: { generationId: SOURCE, libraryRevision: 5 },
    item: { id: DESTINATION, name: "REFERENCE", isDefault: false, entityRevision: 1, createdAt: MADE, updatedAt: CLOCK },
  });

  // Normal rename succeeds and advances revisions again.
  const renamed = await renameBookshelf({ library, principal: owner, bookshelfId: DESTINATION,
    input: { expectedGeneration: SOURCE, expectedEntityRevision: 1, name: "  Reading List  " }, at: CLOCK });
  assert.deepEqual(renamed, {
    library: { generationId: SOURCE, libraryRevision: 6 },
    item: { id: DESTINATION, name: "Reading List", isDefault: false, entityRevision: 2, createdAt: MADE, updatedAt: CLOCK },
  });
  assert.equal((await library.getBookshelf(owner, SOURCE, DESTINATION)).name, "Reading List");
  assert.equal((await library.getControl(owner)).libraryRevision, 6);

  // Stale generation and stale entity revision reject before commit.
  await assert.rejects(renameBookshelf({ library, principal: owner, bookshelfId: DESTINATION,
    input: { expectedGeneration: STAGED, expectedEntityRevision: 2, name: "Other" }, at: CLOCK }), { code: "STALE_GENERATION" });
  await assert.rejects(renameBookshelf({ library, principal: owner, bookshelfId: DESTINATION,
    input: { expectedGeneration: SOURCE, expectedEntityRevision: 1, name: "Other" }, at: CLOCK }), { code: "STALE_ENTITY_REVISION" });

  // Absent, foreign (including ADMIN), inactive-generation, and uninitialized targets are indistinguishable 404.
  await seedLibraryItem(execute, { ...destination, generationId: STAGED, id: "00000000-0000-4000-8000-000000000041",
    sk: libraryBookshelfKey(STAGED, "00000000-0000-4000-8000-000000000041") });
  await assert.rejects(renameBookshelf({ library, principal: owner, bookshelfId: "00000000-0000-4000-8000-000000000041",
    input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, name: "Other" }, at: CLOCK }),
    { code: "RESOURCE_NOT_FOUND", message: "Resource not found." });
  await withPrincipal(async other => {
    await assert.rejects(renameBookshelf({ library, principal: other, bookshelfId: DESTINATION,
      input: { expectedGeneration: SOURCE, expectedEntityRevision: 2, name: "Stolen" }, at: CLOCK }),
      { code: "RESOURCE_NOT_FOUND", message: "Resource not found." });
  }, { userId: OTHER, role: "ADMIN" });
  assert.equal((await library.getBookshelf(owner, SOURCE, DESTINATION)).name, "Reading List");
}));

test("Bookshelf PATCH classifies concurrent name collision, revision drift, entity drift, and live fence on rollback", () => withPrincipal(async owner => {
  for (const conflict of ["name", "entity", "revision", "fence"]) {
    const memory = createMemoryPort();
    await seedReadableLibrary(memory.execute);
    await seedLibraryItem(memory.execute, destination);
    const writer = createLibraryRepository({ tableName: TABLE, execute: memory.execute, now: () => new Date(CLOCK) });
    const library = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(operation, input) {
      if (operation === "TransactWriteItems") {
        if (conflict === "name") {
          await createBookshelf({ library: writer, principal: owner,
            input: { expectedGeneration: SOURCE, name: "target name" }, idempotencyKey: "race-name", at: CLOCK });
        } else if (conflict === "entity") {
          await renameBookshelf({ library: writer, principal: owner, bookshelfId: DESTINATION,
            input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, name: "Concurrent Rename" }, at: CLOCK });
        } else if (conflict === "revision") {
          await createBookshelf({ library: writer, principal: owner,
            input: { expectedGeneration: SOURCE, name: "Unrelated" }, idempotencyKey: "race-rev", at: CLOCK });
        } else {
          await writer.acquireWriterFence(owner, source);
        }
      }
      return memory.execute(operation, input);
    } });
    const expectedCode = conflict === "name" ? "BOOKSHELF_NAME_CONFLICT"
      : conflict === "entity" ? "STALE_ENTITY_REVISION"
        : conflict === "revision" ? "STALE_LIBRARY_REVISION" : "LIBRARY_BUSY";
    await assert.rejects(renameBookshelf({ library, principal: owner, bookshelfId: DESTINATION,
      input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, name: "Target Name" }, at: CLOCK }), { code: expectedCode });
    assert.equal((await writer.getBookshelf(owner, SOURCE, DESTINATION)).name,
      conflict === "entity" ? "Concurrent Rename" : "Reference");
  }
}));

test("Bookshelf PATCH succeeds at 200 shelves with exact-Limit trailing cursor and fails closed at 201 shelves", () => withPrincipal(async owner => {
  const memory = createMemoryPort();
  await seedReadableLibrary(memory.execute);
  await seedLibraryItem(memory.execute, destination);
  for (let index = 2; index < LIBRARY_LIMITS.bookshelves; index++) {
    const id = "22000000-0000-4000-8000-" + String(index).padStart(12, "0");
    await seedLibraryItem(memory.execute, { ...destination, id, sk: libraryBookshelfKey(SOURCE, id), name: `Extra ${index}` });
  }
  // Reproduce DynamoDB Query behavior where an exact-Limit final page still returns LastEvaluatedKey,
  // followed by an empty terminal page with no LastEvaluatedKey.
  let queryCount = 0;
  const trailingLibrary = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(op, input) {
    const res = await memory.execute(op, input);
    if (op === "Query") {
      queryCount++;
      if (!res.LastEvaluatedKey && res.Items?.length === input.Limit && res.Items.length > 0) {
        const last = res.Items.at(-1);
        return { ...res, LastEvaluatedKey: { pk: last.pk, sk: last.sk } };
      }
    }
    return res;
  } });
  const renamed = await renameBookshelf({ library: trailingLibrary, principal: owner, bookshelfId: DESTINATION,
    input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, name: "Valid At 200" }, at: CLOCK });
  assert.equal(renamed.item.name, "Valid At 200");
  assert.equal(renamed.item.entityRevision, 1);
  assert.equal(queryCount, 3);

  // Adding a 201st shelf must fail closed with LIBRARY_LIMIT_REACHED.
  const overflowId = "22000000-0000-4000-8000-" + String(LIBRARY_LIMITS.bookshelves).padStart(12, "0");
  await seedLibraryItem(memory.execute, { ...destination, id: overflowId, sk: libraryBookshelfKey(SOURCE, overflowId), name: "Extra 200" });
  await assert.rejects(renameBookshelf({ library: trailingLibrary, principal: owner, bookshelfId: DESTINATION,
    input: { expectedGeneration: SOURCE, expectedEntityRevision: 1, name: "Blocked At 201" }, at: CLOCK }),
    { code: "LIBRARY_LIMIT_REACHED" });
}));

const deleteShelfInput = { expectedGeneration: SOURCE, expectedEntityRevision: 0 };
const deleteShelfKey = "delete-shelf-test";
const deleteShelfCommand = (library, principal, bookshelfId = DESTINATION, input = deleteShelfInput, idempotencyKey = deleteShelfKey) =>
  deleteBookshelf({ library, principal, bookshelfId, input, idempotencyKey, at: CLOCK });

test("Bookshelf DELETE validates input, forbids destination override, protects default, and hides foreign or absent shelves", () => withPrincipal(async owner => {
  const { execute, calls, items } = createMemoryPort();
  const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
  for (const invalid of [
    { bookshelfId: "bad-id", input: deleteShelfInput, key: deleteShelfKey },
    { bookshelfId: DESTINATION, input: { expectedGeneration: SOURCE }, key: deleteShelfKey },
    { bookshelfId: DESTINATION, input: { expectedEntityRevision: 0 }, key: deleteShelfKey },
    { bookshelfId: DESTINATION, input: { ...deleteShelfInput, destinationBookshelfId: SHELF }, key: deleteShelfKey },
    { bookshelfId: DESTINATION, input: { ...deleteShelfInput, bookshelfId: SHELF }, key: deleteShelfKey },
    { bookshelfId: DESTINATION, input: { ...deleteShelfInput, userId: OTHER }, key: deleteShelfKey },
    { bookshelfId: DESTINATION, input: deleteShelfInput, key: "invalid key" },
  ]) {
    await assert.rejects(deleteShelfCommand(library, owner, invalid.bookshelfId, invalid.input, invalid.key),
      { code: "INVALID_REQUEST" });
  }
  await assert.rejects(deleteShelfCommand(library, { ...owner }), /server principal/);
  assert.equal(calls.length, 0);

  // Uninitialized library returns non-disclosing RESOURCE_NOT_FOUND with no claim created.
  await assert.rejects(deleteShelfCommand(library, owner), { code: "RESOURCE_NOT_FOUND", message: "Resource not found." });
  assert.equal(items.size, 0);

  await seedReadableLibrary(execute);
  await seedLibraryItem(execute, destination);
  await seedLibraryItem(execute, { ...destination, generationId: STAGED, id: "00000000-0000-4000-8000-000000000061",
    sk: libraryBookshelfKey(STAGED, "00000000-0000-4000-8000-000000000061") });

  // Default shelf protection skips shelf/book queries.
  const beforeDefault = calls.length;
  await assert.rejects(deleteShelfCommand(library, owner, SHELF),
    { code: "DEFAULT_BOOKSHELF_PROTECTED", message: "The default bookshelf is protected." });
  assert.equal(calls.slice(beforeDefault).filter(x => x.operation === "Query").length, 0);

  // Stale entity revision on default shelf reports STALE_ENTITY_REVISION before DEFAULT_BOOKSHELF_PROTECTED.
  await assert.rejects(deleteShelfCommand(library, owner, SHELF, { expectedGeneration: SOURCE, expectedEntityRevision: 1 }),
    { code: "STALE_ENTITY_REVISION" });

  // Stale generation and stale entity revision on non-default shelf.
  await assert.rejects(deleteShelfCommand(library, owner, DESTINATION, { expectedGeneration: STAGED, expectedEntityRevision: 0 }),
    { code: "STALE_GENERATION" });
  await assert.rejects(deleteShelfCommand(library, owner, DESTINATION, { expectedGeneration: SOURCE, expectedEntityRevision: 2 }),
    { code: "STALE_ENTITY_REVISION" });

  // Inactive-generation, absent, and cross-owner (including ADMIN) targets are indistinguishable 404.
  for (const id of ["00000000-0000-4000-8000-000000000061", "00000000-0000-4000-8000-000000000062"]) {
    await assert.rejects(deleteShelfCommand(library, owner, id), { code: "RESOURCE_NOT_FOUND", message: "Resource not found." });
  }
  await withPrincipal(async other => {
    await assert.rejects(deleteShelfCommand(library, other, DESTINATION), { code: "RESOURCE_NOT_FOUND", message: "Resource not found." });
  }, { userId: OTHER, role: "ADMIN" });

  // Defense-in-depth: repository refuses deleting the default shelf at the DynamoDB condition boundary.
  const request = identifyIdempotentRequest(owner, {
    operationType: "bookshelf.delete", idempotencyKey: "direct-default-guard", targetId: SHELF,
    content: null, preconditions: deleteShelfInput,
  });
  const { claimId } = await library.claimIdempotency(request);
  await assert.rejects(library.commitBookshelfDeletion(owner, {
    sourceGeneration: SOURCE, sourceLibraryRevision: 4, deletedBookshelfId: SHELF,
    destinationBookshelfId: DESTINATION, expectedEntityRevision: 0, reassignments: [],
    idempotency: { request, claimId },
  }), PersistenceConflictError);
  assert.deepEqual(await library.getBookshelf(owner, SOURCE, SHELF), defaultShelf);
}));

test("Bookshelf DELETE atomically handles 0, 1 (with legacy pages), and 96 Books and rejects 97+ with zero partial writes", () => withPrincipal(async owner => {
  const bound = LIBRARY_LIMITS.inPlaceShelfReassignments;
  for (const count of [0, 1, bound, bound + 1]) {
    const { execute, calls, items } = createMemoryPort();
    await seedReadableLibrary(execute);
    await seedLibraryItem(execute, destination);
    const affectedIds = [];
    for (let index = 0; index < count; index++) {
      const id = "31000000-0000-4000-8000-" + String(index).padStart(12, "0");
      affectedIds.push(id);
      await seedLibraryItem(execute, {
        ...readableBook,
        id,
        sk: libraryBookKey(SOURCE, id),
        bookshelfId: DESTINATION,
        entityRevision: 2,
        ...(count === 1 ? { pages: 290.5, progress: 10.25 } : {}),
      });
    }
    const library = createLibraryRepository({ tableName: TABLE, execute, now: () => new Date(CLOCK) });
    const before = structuredClone(items);
    const beforeCalls = calls.length;

    if (count > bound) {
      await assert.rejects(deleteShelfCommand(library, owner),
        { code: "STRUCTURAL_OPERATION_UNAVAILABLE", message: "This change requires asynchronous processing that is not available yet." });
      assert.deepEqual(items, before);
      assert.ok(!calls.slice(beforeCalls).some(x => x.operation === "PutItem" || x.operation === "TransactWriteItems"));
      continue;
    }

    const result = await deleteShelfCommand(library, owner);
    assert.deepEqual(result, {
      library: { generationId: SOURCE, libraryRevision: 5 },
      deletedBookshelfId: DESTINATION,
      destinationBookshelfId: SHELF,
      reassignedBookCount: count,
    });
    const [{ input: { TransactItems } }] = calls.filter(x => x.operation === "TransactWriteItems");
    assert.equal(TransactItems.length, 3 + count);
    assert.ok(TransactItems.length <= 100);
    assert.equal(TransactItems[2].Delete.ConditionExpression.includes("#isDefault = :isDefault"), true);
    assert.equal(await library.getBookshelf(owner, SOURCE, DESTINATION), undefined);
    assert.deepEqual(await library.getBookshelf(owner, SOURCE, SHELF), defaultShelf);
    assert.deepEqual(await library.getBook(owner, SOURCE, BOOK), readableBook);
    assert.equal((await library.getControl(owner)).libraryRevision, 5);
    for (const id of affectedIds) {
      const moved = await library.getBook(owner, SOURCE, id);
      assert.equal(moved.bookshelfId, SHELF);
      assert.equal(moved.entityRevision, 3);
      assert.equal(moved.updatedAt, CLOCK);
      assert.equal(Object.hasOwn(moved, "bookIds"), false);
      if (count === 1) {
        assert.equal(moved.pages, 290.5);
        assert.equal(moved.progress, 10.25);
      }
    }
    // Matching replay returns exact original BookshelfDeletion without writing.
    const callsBeforeReplay = calls.length;
    assert.deepEqual(await deleteShelfCommand(library, owner), result);
    assert.deepEqual(calls.slice(callsBeforeReplay).map(x => x.operation), ["GetItem"]);
    // Mismatched preconditions on same key return IDEMPOTENCY_CONFLICT.
    await assert.rejects(deleteShelfCommand(library, owner, DESTINATION, { expectedGeneration: SOURCE, expectedEntityRevision: 1 }),
      { code: "IDEMPOTENCY_CONFLICT" });
  }
}));

test("Bookshelf DELETE rolls back completely and settles definite failure on concurrent mutations and over-threshold race", () => withPrincipal(async owner => {
  for (const conflict of ["book-edit", "shelf-rename", "shelf-gone", "over-threshold", "fence"]) {
    const memory = createMemoryPort();
    await seedReadableLibrary(memory.execute);
    await seedLibraryItem(memory.execute, destination);
    const affectedCount = conflict === "over-threshold" ? LIBRARY_LIMITS.inPlaceShelfReassignments : 1;
    const affectedIds = [];
    for (let index = 0; index < affectedCount; index++) {
      const id = "32000000-0000-4000-8000-" + String(index).padStart(12, "0");
      affectedIds.push(id);
      await seedLibraryItem(memory.execute, { ...readableBook, id, sk: libraryBookKey(SOURCE, id), bookshelfId: DESTINATION, entityRevision: 0 });
    }
    const writer = createLibraryRepository({ tableName: TABLE, execute: memory.execute, now: () => new Date(CLOCK) });
    let injected = false;
    const library = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(operation, input) {
      if (operation === "TransactWriteItems" && !injected) {
        injected = true;
        if (conflict === "book-edit") {
          await updateBook({ library: writer, principal: owner, bookId: affectedIds[0], at: CLOCK,
            input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, title: "Concurrent Book Edit" } });
        } else if (conflict === "shelf-rename") {
          await renameBookshelf({ library: writer, principal: owner, bookshelfId: DESTINATION, at: CLOCK,
            input: { expectedGeneration: SOURCE, expectedEntityRevision: 0, name: "Renamed Before Delete" } });
        } else if (conflict === "shelf-gone") {
          await deleteShelfCommand(writer, owner, DESTINATION, deleteShelfInput, "other-delete-key");
        } else if (conflict === "over-threshold") {
          await createBook({ library: writer, principal: owner, idempotencyKey: "book-97", at: CLOCK,
            input: { ...createInput, bookshelfId: DESTINATION } });
        } else {
          await writer.acquireWriterFence(owner, source);
        }
      }
      return memory.execute(operation, input);
    } });

    const expectedCode = conflict === "book-edit" ? "STALE_LIBRARY_REVISION"
      : conflict === "shelf-rename" ? "STALE_ENTITY_REVISION"
        : conflict === "shelf-gone" ? "RESOURCE_NOT_FOUND"
          : conflict === "over-threshold" ? "STRUCTURAL_OPERATION_UNAVAILABLE" : "LIBRARY_BUSY";
    await assert.rejects(deleteShelfCommand(library, owner), { code: expectedCode });
    if (conflict !== "shelf-gone") {
      // Zero partial reassignments or deletion occurred.
      assert.ok(await writer.getBookshelf(owner, SOURCE, DESTINATION));
      for (const id of affectedIds) {
        assert.equal((await writer.getBook(owner, SOURCE, id)).bookshelfId, DESTINATION);
      }
    }
    // Failed receipt replays deterministically with a single GetItem.
    const callsBeforeReplay = memory.calls.length;
    await assert.rejects(deleteShelfCommand(library, owner), { code: expectedCode });
    assert.deepEqual(memory.calls.slice(callsBeforeReplay).map(x => x.operation), ["GetItem"]);
  }
}));

test("Bookshelf DELETE handles in-progress retry, lost commit response, uncertain write, and 2000-Book trailing cursor", () => withPrincipal(async owner => {
  // In-progress retry while live claim is open + lost response recovery.
  const lostMemory = createMemoryPort();
  await seedReadableLibrary(lostMemory.execute);
  await seedLibraryItem(lostMemory.execute, destination);
  const second = createLibraryRepository({ tableName: TABLE, execute: lostMemory.execute, now: () => new Date(CLOCK) });
  const lostErr = new Error("response lost after commit");
  const first = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(op, input) {
    if (op === "TransactWriteItems") {
      assert.deepEqual(await deleteShelfCommand(second, owner), { outcome: "IN_PROGRESS", retryAfterSeconds: 1 });
      const res = await lostMemory.execute(op, input);
      throw lostErr;
    }
    return lostMemory.execute(op, input);
  } });
  const recovered = await deleteShelfCommand(first, owner);
  assert.deepEqual(recovered, {
    library: { generationId: SOURCE, libraryRevision: 5 },
    deletedBookshelfId: DESTINATION,
    destinationBookshelfId: SHELF,
    reassignedBookCount: 0,
  });
  assert.deepEqual(await deleteShelfCommand(second, owner), recovered);

  // Uncertain write preserves IN_PROGRESS claim.
  const timeoutMemory = createMemoryPort();
  await seedReadableLibrary(timeoutMemory.execute);
  await seedLibraryItem(timeoutMemory.execute, destination);
  const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
  const timeoutLib = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), execute(op, input) {
    if (op === "TransactWriteItems") throw timeout;
    return timeoutMemory.execute(op, input);
  } });
  await assert.rejects(deleteShelfCommand(timeoutLib, owner), err => err === timeout);
  assert.deepEqual(await deleteShelfCommand(timeoutLib, owner), { outcome: "IN_PROGRESS", retryAfterSeconds: 1 });

  // Exactly 2000 total Books with DynamoDB exact-Limit trailing cursor succeeds; 2001 total Books fails closed.
  const maxMemory = createMemoryPort();
  await seedLibraryItem(maxMemory.execute);
  await seedLibraryItem(maxMemory.execute, defaultShelf);
  await seedLibraryItem(maxMemory.execute, destination);
  for (let index = 0; index < LIBRARY_LIMITS.books; index++) {
    const id = "33000000-0000-4000-8000-" + String(index).padStart(12, "0");
    await seedLibraryItem(maxMemory.execute, {
      ...readableBook, id, sk: libraryBookKey(SOURCE, id),
      bookshelfId: index === 0 ? DESTINATION : SHELF, entityRevision: 0,
    });
  }
  const trailingLib = createLibraryRepository({ tableName: TABLE, now: () => new Date(CLOCK), async execute(op, input) {
    const res = await maxMemory.execute(op, input);
    if (op === "Query" && !res.LastEvaluatedKey && res.Items?.length === input.Limit && res.Items.length > 0) {
      const last = res.Items.at(-1);
      return { ...res, LastEvaluatedKey: { pk: last.pk, sk: last.sk } };
    }
    return res;
  } });
  const okAt2000 = await deleteShelfCommand(trailingLib, owner, DESTINATION, deleteShelfInput, "max-2000-ok");
  assert.equal(okAt2000.reassignedBookCount, 1);

  // Re-add a non-default shelf + 2001st Book and verify fail-closed LIBRARY_LIMIT_REACHED.
  const extraShelfId = "00000000-0000-4000-8000-000000000077";
  await seedLibraryItem(maxMemory.execute, { ...destination, id: extraShelfId, sk: libraryBookshelfKey(SOURCE, extraShelfId), name: "Overflow" });
  const book2001Id = "33000000-0000-4000-8000-000000002000";
  await seedLibraryItem(maxMemory.execute, { ...readableBook, id: book2001Id, sk: libraryBookKey(SOURCE, book2001Id), bookshelfId: SHELF });
  await assert.rejects(deleteShelfCommand(trailingLib, owner, extraShelfId, deleteShelfInput, "over-2000-fail"),
    { code: "LIBRARY_LIMIT_REACHED" });
}));
