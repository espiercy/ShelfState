import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import health from "../backend/health.cjs";
import { createLibraryDomain } from "../backend/domain/library.mjs";
import { BOOK_FIELDS, LIBRARY_LIMITS, decodeLibraryCommandJson } from "../backend/domain/library-schema.mjs";
import { APPLICATION_ORIGIN, CSRF_HEADER, CSRF_COOKIE, SESSION_COOKIE } from "../contracts/oauth.mjs";

const rootName = "./api.openapi.json";
const authName = "./oauth.openapi.json";
const documents = {
  [rootName]: JSON.parse(await readFile(new URL(`../contracts/${rootName}`, import.meta.url), "utf8")),
  [authName]: JSON.parse(await readFile(new URL(`../contracts/${authName}`, import.meta.url), "utf8")),
};
const spec = documents[rootName];
const auth = documents[authName];
const { parameters, schemas, responses } = spec.components;
const json = "application/json";
const libraryPath = "/api/v1/library";
const booksPath = "/api/v1/books";
const bookPath = "/api/v1/books/{bookId}";
const shelvesPath = "/api/v1/bookshelves";
const shelfPath = "/api/v1/bookshelves/{bookshelfId}";
const deletionPath = `${shelfPath}/delete`;
const healthPath = "/api/v1/health";
const inventory = {
  [libraryPath]: ["get", "put"], [booksPath]: ["get", "post"], [bookPath]: ["get", "patch", "delete"],
  [shelvesPath]: ["get", "post"], [shelfPath]: ["get", "patch"], [deletionPath]: ["post"],
};

function reference(target, source = rootName) {
  const [file = "", fragment] = target.split("#");
  const document = file || source;
  assert.ok(Object.hasOwn(documents, document), `unexpected reference file ${file}`);
  assert.ok(fragment.startsWith("/"), `expected JSON pointer in ${target}`);
  let value = documents[document];
  for (const part of fragment.slice(1).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    assert.ok(value && Object.hasOwn(value, key), `unresolved reference ${target}`);
    value = value[key];
  }
  return value;
}

function checkReferences(value, source) {
  if (!value || typeof value !== "object") return;
  if (value.$ref) reference(value.$ref, source);
  for (const child of Object.values(value)) checkReferences(child, source);
}

function operation(path, method) {
  return spec.paths[path][method];
}

function declaredParameters(path, method) {
  return [...(spec.paths[path].parameters ?? []), ...(operation(path, method).parameters ?? [])]
    .map(({ $ref }) => reference(reference($ref).$ref ?? $ref));
}

test("the OpenAPI 3.1 documents parse, references resolve, and explicit route inventories match", () => {
  assert.equal(spec.openapi, "3.1.0");
  assert.equal(spec.info.version, "1.0.0");
  for (const [source, document] of Object.entries(documents)) checkReferences(document, source);
  assert.deepEqual(spec.servers, auth.servers);
  assert.deepEqual(spec.servers, [{ url: APPLICATION_ORIGIN }]);
  assert.deepEqual(new Set(Object.keys(spec.paths)), new Set([healthPath, ...Object.keys(auth.paths), ...Object.keys(inventory)]));

  const operationIds = new Set();
  for (const [path, definition] of Object.entries(spec.paths)) {
    const pathItem = definition.$ref ? reference(definition.$ref) : definition;
    const methods = Object.keys(pathItem).filter((key) => key !== "parameters");
    assert.deepEqual(new Set(methods), new Set(inventory[path] ?? Object.keys(auth.paths[path] ?? { get: {} })));
    for (const method of methods) {
      const endpoint = pathItem[method];
      assert.match(endpoint.operationId, /^[a-z][A-Za-z0-9]+$/);
      assert.ok(!operationIds.has(endpoint.operationId), endpoint.operationId);
      operationIds.add(endpoint.operationId);
      assert.ok(Object.keys(endpoint.responses).some((code) => /^2\d\d$|^303$/.test(code)));
      if (inventory[path]) {
        const inputs = declaredParameters(path, method);
        assert.equal(new Set(inputs.map(({ in: location, name }) => `${location}:${name}`)).size, inputs.length);
        assert.deepEqual(inputs.filter((input) => input.in === "path").map(({ name, required }) => [name, required]),
          [...path.matchAll(/\{([^}]+)\}/g)].map((match) => [match[1], true]));
      }
    }
  }
  assert.equal(operationIds.size, 20);
});

test("the consolidated document preserves the deployed auth operations and public health response", async () => {
  for (const [path, definition] of Object.entries(auth.paths)) {
    assert.deepEqual(reference(spec.paths[path].$ref), definition, path);
  }
  for (const name of ["applicationSession", "sessionCsrf"]) {
    assert.deepEqual(reference(spec.components.securitySchemes[name].$ref), auth.components.securitySchemes[name]);
  }
  assert.equal(auth.components.securitySchemes.applicationSession.name, SESSION_COOKIE);
  assert.equal(auth.components.securitySchemes.sessionCsrf.name.toLowerCase(), CSRF_HEADER);
  assert.match(auth.components.securitySchemes.sessionCsrf.description, new RegExp(CSRF_COOKIE));
  assert.equal(spec.security, undefined);
  const liveContract = await health.handler();
  const endpoint = operation(healthPath, "get");
  assert.deepEqual(endpoint.security, []);
  const documented = endpoint.responses[liveContract.statusCode];
  assert.deepEqual(JSON.parse(liveContract.body), documented.content[liveContract.headers["Content-Type"]].example);
  assert.equal(reference(reference(documented.headers["Cache-Control"].$ref).$ref).schema.const, liveContract.headers["Cache-Control"]);
});

test("all library mutations require both session and CSRF, exact Origin, and keys on replay-sensitive commands", () => {
  const replaySensitive = new Set(["createBook", "createBookshelf", "deleteBookshelfAndReassign"]);
  const approvedOrigin = reference(parameters.Origin.$ref);
  assert.deepEqual(approvedOrigin, { name: "Origin", in: "header", required: true, schema: { type: "string", const: APPLICATION_ORIGIN } });
  assert.equal(parameters.IdempotencyKey.schema.maxLength, 128);
  assert.equal(parameters.IdempotencyKey.in, "header");
  assert.equal(parameters.IdempotencyKey.name, "Idempotency-Key");
  assert.equal(parameters.IdempotencyKey.required, true);
  for (const [path, methods] of Object.entries(inventory)) {
    for (const method of methods) {
      const endpoint = operation(path, method);
      const unsafe = method !== "get";
      assert.deepEqual(endpoint.security, [unsafe ? { applicationSession: [], sessionCsrf: [] } : { applicationSession: [] }]);
      const inputs = declaredParameters(path, method);
      assert.equal(inputs.includes(approvedOrigin), unsafe);
      assert.equal(inputs.includes(parameters.IdempotencyKey), replaySensitive.has(endpoint.operationId));
      assert.ok(inputs.includes(parameters.ClientBuild));
    }
  }
  assert.equal(operation(libraryPath, "get").requestBody, undefined);
  assert.deepEqual(Object.keys(operation(libraryPath, "put").responses).filter((status) => status.startsWith("2")), ["204"]);
  assert.equal(operation(libraryPath, "put").requestBody, undefined);
  assert.equal(operation(bookPath, "delete").requestBody, undefined);
  for (const key of ["ExpectedGeneration", "ExpectedEntityRevision"]) {
    assert.equal(parameters[key].in, "query");
    assert.equal(parameters[key].required, true);
    assert.ok(declaredParameters(bookPath, "delete").includes(parameters[key]));
  }
});

test("request schemas match WP-015 field allowlists, optimistic tokens and bounds", () => {
  const createTokens = ["expectedGeneration"];
  const modifyTokens = [...createTokens, "expectedEntityRevision"];
  const commands = [
    [booksPath, "post", "CreateBook", [...createTokens, ...BOOK_FIELDS],
      [...createTokens, "title", "author", "pages", "progress", "status", "bookshelfId"]],
    [bookPath, "patch", "UpdateBook", [...modifyTokens, ...BOOK_FIELDS], modifyTokens],
    [shelvesPath, "post", "CreateBookshelf", [...createTokens, "name"]],
    [shelfPath, "patch", "RenameBookshelf", [...modifyTokens, "name"]],
    [deletionPath, "post", "DeleteBookshelf", modifyTokens],
  ];
  for (const [path, method, name, fields, required = fields] of commands) {
    const endpoint = operation(path, method);
    assert.equal(endpoint.requestBody.required, true);
    assert.equal(endpoint.requestBody["x-maxBodyBytes"], LIBRARY_LIMITS.commandBytes);
    assert.deepEqual(Object.keys(endpoint.requestBody.content), [json]);
    const shape = reference(endpoint.requestBody.content[json].schema.$ref);
    assert.equal(shape, schemas[name]);
    assert.equal(shape.type, "object");
    assert.equal(shape.additionalProperties, false);
    assert.deepEqual(new Set(Object.keys(shape.properties)), new Set(fields));
    assert.deepEqual(new Set(shape.required), new Set(required));
    for (const [key, type] of [["expectedGeneration", "GenerationId"], ["expectedEntityRevision", "Revision"]]) {
      if (shape.properties[key]) assert.equal(reference(shape.properties[key].$ref), schemas[type]);
    }
  }
  assert.equal(schemas.UpdateBook.minProperties, 3);
  assert.deepEqual(Object.keys(schemas.Book.properties).filter((field) => schemas.Book.properties[field].readOnly),
    ["id", "entityRevision", "createdAt", "updatedAt"]);
  assert.equal(schemas.Bookshelf.properties.isDefault.readOnly, true);
  const bytes = {
    BookTitle: "titleBytes", BookAuthor: "authorBytes", BookNotes: "notesBytes", IsbnText: "isbnBytes",
    BookCategory: "categoryBytes", ShelfName: "shelfNameBytes",
  };
  for (const [name, limit] of Object.entries(bytes)) {
    assert.equal(schemas[name]["x-maxUtf8Bytes"], LIBRARY_LIMITS[limit]);
    assert.equal(schemas[name].maxLength, LIBRARY_LIMITS[limit]);
  }
  assert.equal(schemas.NewPageCount.maximum, LIBRARY_LIMITS.pages);
  assert.equal(schemas.NewPageProgress.maximum, LIBRARY_LIMITS.pages);
  assert.equal(schemas.NewPageCount.type, "integer");
  assert.equal(schemas.NewPageProgress.type, "integer");
  assert.equal(schemas.Book.properties.pages.type, "number");
  assert.equal(schemas.Book.properties.progress.type, "number");
  assert.equal(schemas.BookshelfDeletion.properties.reassignedBookCount.maximum, LIBRARY_LIMITS.inPlaceShelfReassignments);
});

test("the documented JSON commands and example records conform to the accepted Library domain", () => {
  const snapshot = operation(libraryPath, "get").responses[200].content[json].example;
  const shelf = snapshot.items.find(({ kind }) => kind === "bookshelf").resource;
  const book = snapshot.items.find(({ kind }) => kind === "book").resource;
  const another = { ...shelf, id: "00000000-0000-4000-8000-000000000004", name: "Favorites", isDefault: false, entityRevision: 2 };
  const library = createLibraryDomain({ activeGeneration: snapshot.library.generationId, books: [book], bookshelves: [shelf, another] });
  const example = (path, method) => decodeLibraryCommandJson(JSON.stringify(operation(path, method).requestBody.content[json].example));
  assert.equal(library.createBook(example(booksPath, "post")).bookshelfId, shelf.id);
  assert.equal(library.updateBook(book.id, example(bookPath, "patch")).bookshelfId, another.id);
  assert.equal(library.createBookshelf(example(shelvesPath, "post")).isDefault, false);
  assert.equal(library.renameBookshelf(another.id, example(shelfPath, "patch")).name, "Poetry");
  const plan = library.planBookshelfDeletion(another.id, example(deletionPath, "post"));
  assert.equal(plan.destinationBookshelfId, shelf.id);
  assert.throws(() => library.planBookshelfDeletion(another.id, { ...example(deletionPath, "post"), destinationBookshelfId: shelf.id }));
});

test("library response statuses, owner non-disclosure and error envelopes stay consistent", () => {
  const lookupEndpoints = new Set(["getBook", "createBook", "updateBook", "deleteBook", "getBookshelf", "renameBookshelf", "deleteBookshelfAndReassign"]);
  for (const [path, methods] of Object.entries(inventory)) {
    for (const method of methods) {
      const endpoint = operation(path, method);
      for (const [status, name] of [[400, "BadRequest"], [401, "Unauthorized"], [409, "Conflict"], [429, "TooManyRequests"], [503, "Unavailable"]]) {
        assert.equal(reference(endpoint.responses[status].$ref), responses[name]);
      }
      assert.equal(endpoint.responses[403] !== undefined, method !== "get");
      assert.equal(endpoint.responses[415] !== undefined, endpoint.requestBody !== undefined);
      assert.equal(endpoint.responses[404] !== undefined, lookupEndpoints.has(endpoint.operationId));
      if (endpoint.responses[404]) assert.equal(reference(endpoint.responses[404].$ref), responses.NotFound);
      if (endpoint.responses[204]) assert.equal(endpoint.responses[204].content, undefined);
      for (const [status, entry] of Object.entries(endpoint.responses)) {
        const reply = entry.$ref ? reference(entry.$ref) : entry;
        assert.deepEqual(reply.headers["Cache-Control"], { $ref: "#/components/headers/NoStore" });
        assert.deepEqual(reply.headers["X-Request-Id"], { $ref: "#/components/headers/RequestId" });
        if (status !== "204") assert.deepEqual(Object.keys(reply.content), [json]);
      }
    }
  }
  assert.equal(schemas.Error.additionalProperties, false);
  assert.deepEqual(schemas.Error.required, ["code", "message"]);
  assert.equal(schemas.Error.properties.fieldIssues.maxItems, 10);
  assert.equal(schemas.FieldIssue.additionalProperties, false);
  for (const name of ["TooManyRequests", "Unavailable"]) {
    assert.equal(reference(responses[name].headers["Retry-After"].$ref), spec.components.headers.RetryAfter);
  }
  for (const reply of Object.values(responses)) {
    const { schema: envelope, example } = reply.content[json];
    assert.equal(reference(envelope.allOf[0].$ref), schemas.Error);
    const variant = (envelope.allOf[1].oneOf ?? [envelope.allOf[1]])
      .find(({ properties }) => properties.code.const === example.code);
    assert.equal(variant.properties.message.const, example.message);
    assert.match(example.correlationId, new RegExp(schemas.Error.properties.correlationId.pattern));
  }
  const conflicts = new Set(responses.Conflict.content[json].schema.allOf[1].oneOf.map(({ properties }) => properties.code.const));
  for (const code of ["CLIENT_UPDATE_REQUIRED", "STALE_GENERATION", "STALE_ENTITY_REVISION", "STALE_LIBRARY_REVISION",
    "IDEMPOTENCY_CONFLICT", "LIBRARY_BUSY", "DEFAULT_BOOKSHELF_PROTECTED", "STRUCTURAL_OPERATION_UNAVAILABLE"]) {
    assert.ok(conflicts.has(code), code);
  }
});

test("pagination is bounded and structural deletion returns an atomic result or an owned operation reference", () => {
  for (const [path, name] of [[libraryPath, "LibraryPage"], [booksPath, "BookPage"], [shelvesPath, "BookshelfPage"]]) {
    const query = declaredParameters(path, "get");
    assert.ok(query.includes(parameters.PageLimit));
    assert.ok(query.includes(parameters.Cursor));
    const page = reference(operation(path, "get").responses[200].content[json].schema.$ref);
    assert.equal(page, schemas[name]);
    assert.deepEqual(page.required, ["library", "items"]);
    assert.equal(reference(page.properties.library.$ref), schemas.LibraryMetadata);
    assert.equal(reference(page.properties.nextCursor.$ref), schemas.Cursor);
    assert.equal(page.properties.items.maxItems, parameters.PageLimit.schema.maximum);
  }
  const deletion = operation(deletionPath, "post").responses;
  assert.equal(reference(deletion[200].content[json].schema.$ref), schemas.BookshelfDeletion);
  const { schema, example } = deletion[202].content[json];
  assert.equal(reference(schema.$ref), schemas.OperationAccepted);
  assert.equal(example.statusUrl, `/api/v1/operations/${example.operationId}`);
  assert.match(example.statusUrl, new RegExp(schemas.OperationStatusUrl.pattern));
  assert.equal(reference(deletion[202].headers.Location.$ref), spec.components.headers.OperationLocation);
});
