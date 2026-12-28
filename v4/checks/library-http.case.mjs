import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createLibraryRuntime } from "../backend/http/library-runtime.mjs";
import { createIdentityAccountRepository } from "../backend/persistence/identity-account-repository.mjs";
import { createSessionAuthRepository } from "../backend/persistence/session-auth-repository.mjs";
import { createAccount, createSession, generateOpaqueIdentifier } from "../contracts/identity-session.mjs";
import { BOOKS_PATH, BOOKSHELVES_PATH, LIBRARY_PATH } from "../contracts/library-http.mjs";
import { libraryBookKey, libraryBookshelfKey, libraryPartitionKey } from "../contracts/library-persistence.mjs";
import { APPLICATION_ORIGIN, CSRF_HEADER, SESSION_COOKIE } from "../contracts/oauth.mjs";
import { createMemoryPort } from "./support/persistence-memory.mjs";

const env = {
  SHELFSTATE_IDENTITY_ACCOUNT_TABLE: "shelfstate-v4-dev-identity-account",
  SHELFSTATE_SESSION_AUTH_TABLE: "shelfstate-v4-dev-session-auth",
  SHELFSTATE_LIBRARY_TABLE: "shelfstate-v4-dev-library",
  SHELFSTATE_LIBRARY_CURSOR_SECRET_ARN: "arn:aws:secretsmanager:us-west-2:710058944513:secret:shelfstate-v4-dev-library-cursor-Sample",
};
const table = env.SHELFSTATE_LIBRARY_TABLE;
const key = "book-creation-1";
const requestId = "test-request-42";
const json = reply => JSON.parse(reply.body);

function expectReply(reply, status, code) {
  assert.equal(reply.statusCode, status, reply.body);
  assert.equal(reply.headers["X-Request-Id"], requestId);
  assert.equal(reply.headers["Cache-Control"], "no-store");
  if (status === 204) {
    assert.equal(reply.body, "");
    assert.equal(reply.headers["Content-Type"], undefined);
  } else {
    assert.equal(reply.headers["Content-Type"], "application/json");
  }
  if (code) {
    assert.deepEqual(Object.keys(json(reply)).sort(), ["code", "correlationId", "message"]);
    assert.equal(json(reply).code, code);
    assert.equal(json(reply).correlationId, requestId);
  }
  return reply;
}

async function fixture({ intercept, status = "ACTIVE" } = {}) {
  const memory = createMemoryPort();
  const execute = (operation, input) => intercept ? intercept(operation, input, memory.execute) : memory.execute(operation, input);
  const accounts = createIdentityAccountRepository({ execute, tableName: env.SHELFSTATE_IDENTITY_ACCOUNT_TABLE });
  const sessions = createSessionAuthRepository({ execute, tableName: env.SHELFSTATE_SESSION_AUTH_TABLE });
  const secretReads = [];
  const bindings = { env, execute, async readSecret(input) {
    secretReads.push(input);
    return "a1".repeat(32);
  } };
  const handler = await createLibraryRuntime(bindings);
  async function createUser(accountStatus = "ACTIVE") {
    const userId = randomUUID();
    const sessionIdentifier = generateOpaqueIdentifier();
    const csrfToken = generateOpaqueIdentifier();
    const start = new Date(Date.now() - 60_000).toISOString();
    const expires = new Date(Date.now() + 3_600_000).toISOString();
    await accounts.createAccount(createAccount({ userId, role: "USER", status: accountStatus, createdAt: start }));
    await sessions.createSession(createSession({ userId, sessionIdentifier, csrfToken, sessionVersion: 0,
      cognitoSubject: "fixture", serverTokenBundle: "internal-token-bundle", createdAt: start,
      authenticatedAt: start, idleExpiresAt: expires, absoluteExpiresAt: expires }));
    return { userId, sessionIdentifier, csrfToken };
  }
  const owner = await createUser(status);
  function send(method, path, { user = owner, query = "", body, headers = {}, ...options } = {}, use = handler) {
    return use({
      version: "2.0", rawPath: path, rawQueryString: query, requestContext: { http: { method } },
      cookies: [SESSION_COOKIE + "=" + user.sessionIdentifier],
      headers: { origin: APPLICATION_ORIGIN, [CSRF_HEADER]: user.csrfToken, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: body === null || typeof body === "string" ? body : JSON.stringify(body) }),
      ...options,
    }, requestId);
  }
  async function initialize() {
    expectReply(await send("PUT", LIBRARY_PATH), 204);
    const page = json(expectReply(await send("GET", LIBRARY_PATH), 200));
    const shelf = page.items.find(item => item.resource.isDefault).resource;
    const input = { expectedGeneration: page.library.generationId, bookshelfId: shelf.id, title: "Example",
      author: "Author", pages: 10, progress: 0, status: "not-started" };
    return { shelf, input, initial: page.library };
  }
  const post = (body, options = {}) => send("POST", BOOKS_PATH, { body, headers: { "idempotency-key": key }, ...options });
  return { ...memory, accounts, owner, secretReads, bindings, createUser, send, post, initialize };
}

test("Library HTTP initializes once and presents the complete Book CRUD and move contract", async () => {
  const f = await fixture();
  expectReply(await f.send("GET", LIBRARY_PATH), 409, "LIBRARY_NOT_INITIALIZED");
  const { initial, shelf, input } = await f.initialize();
  assert.equal(initial.libraryRevision, 0);
  expectReply(await f.send("PUT", LIBRARY_PATH, { body: null }), 204);
  assert.equal(f.calls.filter(call => call.operation === "TransactWriteItems").length, 1);

  const id = randomUUID();
  const pk = libraryPartitionKey(f.owner.userId);
  const generationId = initial.generationId;
  await f.execute("PutItem", { TableName: table, ConditionExpression: "attribute_not_exists(#pk)",
    Item: { ...shelf, id, name: "Destination", isDefault: false, pk, sk: libraryBookshelfKey(generationId, id),
      itemType: "Bookshelf", contractVersion: 1, generationId } });

  const created = expectReply(await f.post(input), 201);
  const book = json(created);
  const location = BOOKS_PATH + "/" + book.item.id;
  assert.equal(created.headers.Location, location);
  assert.equal(book.library.libraryRevision, 1);
  assert.equal(book.item.entityRevision, 0);
  assert.deepEqual(json(expectReply(await f.send("GET", location), 200)), book);
  assert.deepEqual(json(expectReply(await f.send("GET", BOOKS_PATH), 200)).items, [book.item]);

  const moved = json(expectReply(await f.send("PATCH", location, { body: {
    expectedGeneration: generationId, expectedEntityRevision: 0, bookshelfId: id,
  } }), 200));
  assert.deepEqual(moved.library, { generationId, libraryRevision: 2 });
  assert.equal(moved.item.id, book.item.id);
  assert.equal(moved.item.entityRevision, 1);
  assert.equal(moved.item.bookshelfId, id);
  const query = `expectedGeneration=${generationId}&expectedEntityRevision=1`;
  expectReply(await f.send("DELETE", location, { query }), 204);
  expectReply(await f.send("DELETE", location, { query }), 404, "RESOURCE_NOT_FOUND");
  expectReply(await f.send("GET", location), 404, "RESOURCE_NOT_FOUND");
  assert.equal(json(await f.send("GET", LIBRARY_PATH)).library.libraryRevision, 3);
  assert.ok(f.calls.filter(({ input }) => input.TableName === table && input.Key).every(({ input }) => input.Key.pk === pk));
  assert.doesNotMatch(created.body, /internal-token-bundle|contractVersion|\bpk\b/);
});

test("Library HTTP pagination shares the cursor key across runtimes and binds the collection, owner and revision", async () => {
  const f = await fixture();
  const { input } = await f.initialize();
  expectReply(await f.post(input), 201);
  const page = json(expectReply(await f.send("GET", LIBRARY_PATH, { query: "limit=1" }), 200));
  assert.equal(page.items.length, 1);
  const query = "limit=1&cursor=" + encodeURIComponent(page.nextCursor);
  const secondRuntime = await createLibraryRuntime(f.bindings);
  const next = json(expectReply(await f.send("GET", LIBRARY_PATH, { query }, secondRuntime), 200));
  assert.deepEqual(next.library, page.library);
  assert.notDeepEqual(next.items, page.items);
  assert.ok(f.secretReads.length === 2 && f.secretReads.every(input =>
    input.SecretId === env.SHELFSTATE_LIBRARY_CURSOR_SECRET_ARN && input.VersionStage === "AWSCURRENT"));
  expectReply(await f.send("GET", BOOKS_PATH, { query }), 400, "INVALID_CURSOR");
  const other = await f.createUser();
  expectReply(await f.send("GET", LIBRARY_PATH, { query, user: other }), 400, "INVALID_CURSOR");
  expectReply(await f.post({ ...input, title: "Second book" }, { headers: { "idempotency-key": "create-2" } }), 201);
  expectReply(await f.send("GET", LIBRARY_PATH, { query }), 409, "STALE_LIBRARY_REVISION");
  const books = json(expectReply(await f.send("GET", BOOKS_PATH, { query: "limit=1" }), 200));
  assert.equal(json(expectReply(await f.send("GET", BOOKS_PATH, { query: "limit=1&cursor=" + books.nextCursor }), 200)).items.length, 1);
});

test("Library HTTP rejects absent, disabled or untrusted sessions and unsafe Origin or CSRF before Library access", async () => {
  const f = await fixture();
  const disabled = await f.createUser("DISABLED");
  const before = structuredClone(f.items);
  expectReply(await f.send("GET", BOOKS_PATH, { cookies: [], headers: { authorization: "Bearer synthetic" } }), 401, "AUTH_REQUIRED");
  expectReply(await f.send("PUT", LIBRARY_PATH, { user: disabled }), 401, "AUTH_REQUIRED");
  for (const headers of [{ origin: undefined }, { origin: APPLICATION_ORIGIN + ".invalid" },
    { [CSRF_HEADER]: undefined }, { [CSRF_HEADER]: disabled.csrfToken }]) {
    expectReply(await f.send("PUT", LIBRARY_PATH, { headers }), 403, "REQUEST_FORBIDDEN");
  }
  expectReply(await f.send("PUT", LIBRARY_PATH, { cookies: [
    SESSION_COOKIE + "=" + f.owner.sessionIdentifier, SESSION_COOKIE + "=" + f.owner.sessionIdentifier,
  ] }), 401, "AUTH_REQUIRED");
  expectReply(await f.send("POST", LIBRARY_PATH), 404, "RESOURCE_NOT_FOUND");
  assert.ok(f.calls.every(({ input }) => input.TableName !== table));
  assert.deepEqual(f.items, before);
});

test("Library HTTP rejects malformed wire inputs without Library operations", async () => {
  const f = await fixture();
  const { input } = await f.initialize();
  const location = BOOKS_PATH + "/" + randomUUID();
  f.calls.length = 0;
  const before = structuredClone(f.items);
  for (const options of [
    { body: "{" }, { body: JSON.stringify(input) + " ".repeat(16_384) }, { body: { ...input, ownerId: f.owner.userId } },
    { body: "not base64", isBase64Encoded: true }, { body: "/w==", isBase64Encoded: true },
    { body: input, headers: { "idempotency-key": "first,second" } }, { body: input, headers: {} },
  ]) {
    expectReply(await f.send("POST", BOOKS_PATH, { headers: { "idempotency-key": key }, ...options }), 400, "INVALID_REQUEST");
  }
  expectReply(await f.send("POST", BOOKS_PATH, { body: input, headers: { "content-type": "text/plain" } }), 415, "UNSUPPORTED_MEDIA_TYPE");
  expectReply(await f.send("PATCH", location, { body: { expectedGeneration: input.expectedGeneration, title: "Example" } }), 400, "INVALID_REQUEST");
  for (const token of ["", "1e0", "1.0", "-1", "9007199254740992", "1&expectedEntityRevision=1", "0&ownerId=test"]) {
    expectReply(await f.send("DELETE", location, { query: `expectedGeneration=${input.expectedGeneration}&expectedEntityRevision=${token}` }),
      400, "INVALID_REQUEST");
  }
  expectReply(await f.send("DELETE", location, { body: "{}", query: `expectedGeneration=${input.expectedGeneration}&expectedEntityRevision=0` }),
    400, "INVALID_REQUEST");
  expectReply(await f.send("GET", BOOKS_PATH, { query: "limit=1&limit=2" }), 400, "INVALID_REQUEST");
  expectReply(await f.send("GET", BOOKS_PATH + "/invalid-id"), 400, "INVALID_REQUEST");
  assert.ok(f.calls.every(({ input }) => input.TableName !== table));
  assert.deepEqual(f.items, before);
  const encoded = Buffer.from(JSON.stringify(input), "utf8").toString("base64");
  expectReply(await f.post(encoded, { isBase64Encoded: true }), 201);
});

test("Book HTTP rejects foreign and stale writes with no state change and revalidates every replay", async () => {
  const f = await fixture();
  const { input } = await f.initialize();
  const first = expectReply(await f.post(input), 201);
  const location = first.headers.Location;
  const other = await f.createUser();
  expectReply(await f.send("PUT", LIBRARY_PATH, { user: other }), 204);
  const otherLibrary = json(await f.send("GET", LIBRARY_PATH, { user: other }));
  const before = structuredClone(f.items);
  expectReply(await f.send("GET", location, { user: other }), 404, "RESOURCE_NOT_FOUND");
  expectReply(await f.send("PATCH", location, { user: other, body: {
    expectedGeneration: otherLibrary.library.generationId, expectedEntityRevision: 0, title: "Denied",
  } }), 404, "RESOURCE_NOT_FOUND");
  expectReply(await f.send("DELETE", location, { query: `expectedGeneration=${randomUUID()}&expectedEntityRevision=0` }), 409, "STALE_GENERATION");
  expectReply(await f.send("DELETE", location, { query: `expectedGeneration=${input.expectedGeneration}&expectedEntityRevision=1` }),
    409, "STALE_ENTITY_REVISION");
  const replay = expectReply(await f.post(input), 201);
  assert.equal(replay.body, first.body);
  assert.equal(replay.headers.Location, location);
  expectReply(await f.post({ ...input, title: "Conflicting input" }), 409, "IDEMPOTENCY_CONFLICT");
  expectReply(await f.post(input, { headers: { "idempotency-key": key, [CSRF_HEADER]: other.csrfToken } }), 403, "REQUEST_FORBIDDEN");
  assert.deepEqual(f.items, before);
  await f.accounts.incrementSessionVersion({ userId: f.owner.userId, expectedVersion: 0 });
  f.calls.length = 0;
  expectReply(await f.post(input), 401, "AUTH_REQUIRED");
  assert.ok(f.calls.every(({ input }) => input.TableName !== table));
});

test("matching pending Book creation returns retry guidance and then replays the original result", async () => {
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await fixture({ async intercept(operation, input, execute) {
    if (operation === "TransactWriteItems" && input.TransactItems[0].Put?.Item.itemType === "Idempotency") {
      reached.resolve();
      await release.promise;
    }
    return execute(operation, input);
  } });
  const { input } = await f.initialize();
  const first = f.post(input);
  try {
    await Promise.race([reached.promise, first.then(reply => assert.fail(reply.body))]);
    const pending = expectReply(await f.post(input), 409, "LIBRARY_BUSY");
    assert.equal(pending.headers["Retry-After"], "1");
    expectReply(await f.post({ ...input, title: "Other input" }), 409, "IDEMPOTENCY_CONFLICT");
  } finally {
    release.resolve();
  }
  const created = expectReply(await first, 201);
  assert.equal(expectReply(await f.post(input), 201).body, created.body);
  assert.equal(f.calls.filter(call => call.operation === "TransactWriteItems").length, 2);
});

test("Library HTTP sanitizes SDK failures and validates the cursor secret before serving requests", async () => {
  let failure;
  const f = await fixture({ intercept(operation, input, execute) {
    if (input.TableName === table && failure) throw Object.assign(new Error("sensitive internal error"), { name: failure });
    return execute(operation, input);
  } });
  failure = "AccessDeniedException";
  assert.doesNotMatch(expectReply(await f.send("GET", LIBRARY_PATH), 503, "SERVICE_UNAVAILABLE").body, /sensitive/);
  failure = "ThrottlingException";
  expectReply(await f.send("GET", LIBRARY_PATH), 429, "RATE_LIMITED");
  await assert.rejects(createLibraryRuntime({ ...f.bindings, readSecret: async () => "invalid" }), /cursor key/);
  await assert.rejects(createLibraryRuntime({ ...f.bindings, env: { ...env, SHELFSTATE_LIBRARY_CURSOR_SECRET_ARN: "other" } }), /bindings/);
});

test("Bookshelf HTTP supports full CRUD, rename, bounded delete/reassign, pagination, and over-threshold rejection", async () => {
  const f = await fixture();
  const missingId = randomUUID();
  // Before initialization: collection endpoints return 409 LIBRARY_NOT_INITIALIZED; item endpoints return 404.
  expectReply(await f.send("GET", BOOKSHELVES_PATH), 409, "LIBRARY_NOT_INITIALIZED");
  expectReply(await f.send("POST", BOOKSHELVES_PATH, {
    headers: { "idempotency-key": "shelf-preinit" },
    body: { expectedGeneration: randomUUID(), name: "Poetry" },
  }), 409, "LIBRARY_NOT_INITIALIZED");
  expectReply(await f.send("GET", `${BOOKSHELVES_PATH}/${missingId}`), 404, "RESOURCE_NOT_FOUND");
  expectReply(await f.send("PATCH", `${BOOKSHELVES_PATH}/${missingId}`, {
    body: { expectedGeneration: randomUUID(), expectedEntityRevision: 0, name: "Poetry" },
  }), 404, "RESOURCE_NOT_FOUND");
  expectReply(await f.send("POST", `${BOOKSHELVES_PATH}/${missingId}/delete`, {
    headers: { "idempotency-key": "del-preinit" },
    body: { expectedGeneration: randomUUID(), expectedEntityRevision: 0 },
  }), 404, "RESOURCE_NOT_FOUND");

  const { initial, shelf: defaultShelf, input: bookInput } = await f.initialize();
  const gen = initial.generationId;

  // Create bookshelf (201 + Location + trimmed name + idempotent replay + conflict).
  const createRes = expectReply(await f.send("POST", BOOKSHELVES_PATH, {
    headers: { "idempotency-key": "shelf-create-1" },
    body: { expectedGeneration: gen, name: "  Poetry  " },
  }), 201);
  const created = json(createRes);
  const shelfLoc = `${BOOKSHELVES_PATH}/${created.item.id}`;
  assert.equal(createRes.headers.Location, shelfLoc);
  assert.equal(created.item.name, "Poetry");
  assert.equal(created.item.isDefault, false);
  assert.equal(created.item.entityRevision, 0);
  assert.deepEqual(created.library, { generationId: gen, libraryRevision: 1 });
  assert.equal(expectReply(await f.send("POST", BOOKSHELVES_PATH, {
    headers: { "idempotency-key": "shelf-create-1" },
    body: { expectedGeneration: gen, name: "Poetry" },
  }), 201).body, createRes.body);
  expectReply(await f.send("POST", BOOKSHELVES_PATH, {
    headers: { "idempotency-key": "shelf-create-1" },
    body: { expectedGeneration: gen, name: "Different" },
  }), 409, "IDEMPOTENCY_CONFLICT");

  // Duplicate normalized name conflicts.
  expectReply(await f.send("POST", BOOKSHELVES_PATH, {
    headers: { "idempotency-key": "shelf-create-dup" },
    body: { expectedGeneration: gen, name: "  POETRY " },
  }), 409, "BOOKSHELF_NAME_CONFLICT");

  // GET single bookshelf + paged list across second runtime instance.
  assert.deepEqual(json(expectReply(await f.send("GET", shelfLoc), 200)), created);
  const page1 = json(expectReply(await f.send("GET", BOOKSHELVES_PATH, { query: "limit=1" }), 200));
  assert.equal(page1.items.length, 1);
  assert.ok(page1.nextCursor);
  const secondRuntime = await createLibraryRuntime(f.bindings);
  const page2 = json(expectReply(await f.send("GET", BOOKSHELVES_PATH,
    { query: "limit=1&cursor=" + encodeURIComponent(page1.nextCursor) }, secondRuntime), 200));
  assert.equal(page2.items.length, 1);
  assert.deepEqual(new Set([page1.items[0].id, page2.items[0].id]), new Set([defaultShelf.id, created.item.id]));
  expectReply(await f.send("GET", BOOKS_PATH, { query: "limit=1&cursor=" + encodeURIComponent(page1.nextCursor) }), 400, "INVALID_CURSOR");

  // Rename non-default shelf + default shelf protection + duplicate conflict.
  expectReply(await f.send("PATCH", `${BOOKSHELVES_PATH}/${defaultShelf.id}`, {
    body: { expectedGeneration: gen, expectedEntityRevision: 0, name: "Changed" },
  }), 409, "DEFAULT_BOOKSHELF_PROTECTED");
  expectReply(await f.send("PATCH", shelfLoc, {
    body: { expectedGeneration: gen, expectedEntityRevision: 0, name: "  my library " },
  }), 409, "BOOKSHELF_NAME_CONFLICT");
  const renamed = json(expectReply(await f.send("PATCH", shelfLoc, {
    body: { expectedGeneration: gen, expectedEntityRevision: 0, name: "  Classic Poetry  " },
  }), 200));
  assert.equal(renamed.item.name, "Classic Poetry");
  assert.equal(renamed.item.entityRevision, 1);
  assert.equal(renamed.library.libraryRevision, 2);

  // Create a book on the non-default shelf, then delete the shelf atomically (reassigns book to default).
  const bookRes = json(expectReply(await f.post({ ...bookInput, bookshelfId: created.item.id },
    { headers: { "idempotency-key": "book-on-poetry" } }), 201));
  assert.equal(bookRes.library.libraryRevision, 3);
  expectReply(await f.send("POST", `${BOOKSHELVES_PATH}/${defaultShelf.id}/delete`, {
    headers: { "idempotency-key": "del-default" },
    body: { expectedGeneration: gen, expectedEntityRevision: 0 },
  }), 409, "DEFAULT_BOOKSHELF_PROTECTED");
  const delRes = expectReply(await f.send("POST", `${shelfLoc}/delete`, {
    headers: { "idempotency-key": "del-poetry" },
    body: { expectedGeneration: gen, expectedEntityRevision: 1 },
  }), 200);
  const deleted = json(delRes);
  assert.deepEqual(deleted, {
    library: { generationId: gen, libraryRevision: 4 },
    deletedBookshelfId: created.item.id,
    destinationBookshelfId: defaultShelf.id,
    reassignedBookCount: 1,
  });
  // Idempotent replay returns identical 200 BookshelfDeletion.
  assert.equal(expectReply(await f.send("POST", `${shelfLoc}/delete`, {
    headers: { "idempotency-key": "del-poetry" },
    body: { expectedGeneration: gen, expectedEntityRevision: 1 },
  }), 200).body, delRes.body);
  expectReply(await f.send("GET", shelfLoc), 404, "RESOURCE_NOT_FOUND");
  const movedBook = json(expectReply(await f.send("GET", `${BOOKS_PATH}/${bookRes.item.id}`), 200));
  assert.equal(movedBook.item.bookshelfId, defaultShelf.id);
  assert.equal(movedBook.item.entityRevision, 1);

  // Over-threshold (97 Books) returns 409 STRUCTURAL_OPERATION_UNAVAILABLE with zero partial writes.
  const largeShelf = json(expectReply(await f.send("POST", BOOKSHELVES_PATH, {
    headers: { "idempotency-key": "shelf-large" },
    body: { expectedGeneration: gen, name: "Large Shelf" },
  }), 201)).item;
  const pk = libraryPartitionKey(f.owner.userId);
  const nowIso = new Date().toISOString();
  for (let i = 0; i < 97; i++) {
    const bid = randomUUID();
    await f.execute("PutItem", {
      TableName: table, ConditionExpression: "attribute_not_exists(#pk)",
      Item: {
        pk, sk: libraryBookKey(gen, bid), itemType: "Book", contractVersion: 1, generationId: gen,
        id: bid, entityRevision: 0, createdAt: nowIso, updatedAt: nowIso,
        title: `Book ${i}`, author: "Author", pages: 10, progress: 0, status: "not-started",
        classification: "", category: "", isbn: "", notes: "", startDate: null, endDate: null,
        bookshelfId: largeShelf.id,
      },
    });
  }
  const beforeOver = structuredClone(f.items);
  expectReply(await f.send("POST", `${BOOKSHELVES_PATH}/${largeShelf.id}/delete`, {
    headers: { "idempotency-key": "del-large" },
    body: { expectedGeneration: gen, expectedEntityRevision: 0 },
  }), 409, "STRUCTURAL_OPERATION_UNAVAILABLE");
  assert.deepEqual(f.items, beforeOver);
});

test("Bookshelf HTTP enforces Origin, CSRF, auth, path validation, non-disclosing 404, and in-progress retry", async () => {
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  let hold = false;
  const f = await fixture({ async intercept(operation, input, execute) {
    if (hold && operation === "TransactWriteItems" && input.TransactItems[0].Put?.Item.itemType === "Idempotency") {
      hold = false;
      reached.resolve();
      await release.promise;
    }
    return execute(operation, input);
  } });
  const { initial } = await f.initialize();
  const gen = initial.generationId;
  const other = await f.createUser();
  const created = json(expectReply(await f.send("POST", BOOKSHELVES_PATH, {
    headers: { "idempotency-key": "sec-shelf" },
    body: { expectedGeneration: gen, name: "Owned Shelf" },
  }), 201)).item;
  const shelfLoc = `${BOOKSHELVES_PATH}/${created.id}`;

  // Origin & CSRF enforced on all 3 bookshelf mutations.
  for (const [method, path, body, extraHeaders] of [
    ["POST", BOOKSHELVES_PATH, { expectedGeneration: gen, name: "Blocked" }, { "idempotency-key": "k1" }],
    ["PATCH", shelfLoc, { expectedGeneration: gen, expectedEntityRevision: 0, name: "Blocked" }, {}],
    ["POST", `${shelfLoc}/delete`, { expectedGeneration: gen, expectedEntityRevision: 0 }, { "idempotency-key": "k2" }],
  ]) {
    expectReply(await f.send(method, path, { body, headers: { ...extraHeaders, origin: "https://evil.example" } }), 403, "REQUEST_FORBIDDEN");
    expectReply(await f.send(method, path, { body, headers: { ...extraHeaders, [CSRF_HEADER]: other.csrfToken } }), 403, "REQUEST_FORBIDDEN");
    expectReply(await f.send(method, path, { body, cookies: [], headers: extraHeaders }), 401, "AUTH_REQUIRED");
  }

  // Cross-owner isolation (non-disclosing 404) & malformed path/body rejections.
  expectReply(await f.send("GET", shelfLoc, { user: other }), 404, "RESOURCE_NOT_FOUND");
  expectReply(await f.send("PATCH", shelfLoc, { user: other, body: { expectedGeneration: gen, expectedEntityRevision: 0, name: "X" } }), 404, "RESOURCE_NOT_FOUND");
  expectReply(await f.send("POST", `${shelfLoc}/delete`, { user: other, headers: { "idempotency-key": "other-del" },
    body: { expectedGeneration: gen, expectedEntityRevision: 0 } }), 404, "RESOURCE_NOT_FOUND");
  for (const [method, path] of [
    ["POST", `${BOOKSHELVES_PATH}//delete`],
    ["POST", `${BOOKSHELVES_PATH}/${created.id}/extra/delete`],
    ["GET", `${shelfLoc}/delete`],
    ["DELETE", shelfLoc],
  ]) {
    expectReply(await f.send(method, path), 404, "RESOURCE_NOT_FOUND");
  }
  expectReply(await f.send("GET", `${BOOKSHELVES_PATH}/not-a-uuid`), 400, "INVALID_REQUEST");
  expectReply(await f.send("POST", BOOKSHELVES_PATH, {
    headers: { "idempotency-key": "bad-ct", "content-type": "text/plain" },
    body: JSON.stringify({ expectedGeneration: gen, name: "Plain" }),
  }), 415, "UNSUPPORTED_MEDIA_TYPE");
  expectReply(await f.send("POST", `${shelfLoc}/delete`, {
    headers: { "idempotency-key": "override-dest" },
    body: { expectedGeneration: gen, expectedEntityRevision: 0, destinationBookshelfId: created.id },
  }), 400, "INVALID_REQUEST");
  expectReply(await f.send("POST", `${shelfLoc}/delete`, {
    headers: {},
    body: { expectedGeneration: gen, expectedEntityRevision: 0 },
  }), 400, "INVALID_REQUEST");

  // Matching pending bookshelf delete returns 409 LIBRARY_BUSY with Retry-After: 1, then replays 200.
  hold = true;
  const delReq = () => f.send("POST", `${shelfLoc}/delete`, {
    headers: { "idempotency-key": "concurrent-del" },
    body: { expectedGeneration: gen, expectedEntityRevision: 0 },
  });
  const first = delReq();
  try {
    await Promise.race([reached.promise, first.then(r => assert.fail(r.body))]);
    const busy = expectReply(await delReq(), 409, "LIBRARY_BUSY");
    assert.equal(busy.headers["Retry-After"], "1");
  } finally {
    release.resolve();
  }
  const done = expectReply(await first, 200);
  assert.equal(expectReply(await delReq(), 200).body, done.body);
});
