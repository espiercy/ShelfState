import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import health from "../backend/health.cjs";
import { createLibraryDomain } from "../backend/domain/library.mjs";
import { BOOK_FIELDS, LIBRARY_LIMITS, decodeLibraryCommandJson } from "../backend/domain/library-schema.mjs";
import { ACCOUNT_ROLES, ACCOUNT_STATUSES, FRESH_AUTH_MILLISECONDS, normalizeInvitationEmail } from "../contracts/identity-session.mjs";
import { LIBRARY_ROUTES } from "../contracts/library-http.mjs";
import { APPLICATION_ORIGIN, CALLBACK_PATH, CSRF_HEADER, CSRF_COOKIE, LOGIN_PATH, LOGOUT_PATH, SESSION_COOKIE } from "../contracts/oauth.mjs";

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
const uploadPath = "/api/v1/imports/uploads";
const importsPath = "/api/v1/imports";
const exportsPath = "/api/v1/exports";
const downloadPath = "/api/v1/exports/{operationId}/download";
const operationsPath = "/api/v1/operations/{operationId}";
const libraryCompatibilityPath = `${libraryPath}/compatibility`;
const migrationsPath = "/api/v1/migrations";
const accountPath = "/api/v1/account";
const accountDeletionPath = `${accountPath}/deletion`;
const deletionRecoveryPath = `${accountDeletionPath}/recovery`;
const cancelDeletionPath = `${accountDeletionPath}/cancel`;
const adminInvitationsPath = "/api/v1/admin/invitations";
const adminInvitationPath = `${adminInvitationsPath}/{invitationId}`;
const adminAccountsPath = "/api/v1/admin/accounts";
const adminAccountPath = `${adminAccountsPath}/{userId}`;
const disableAccountPath = `${adminAccountPath}/disable`;
const enableAccountPath = `${adminAccountPath}/enable`;
const registrationModePath = "/api/v1/admin/registration-mode";
const inventory = {
  [libraryPath]: ["get", "put"], [booksPath]: ["get", "post"], [bookPath]: ["get", "patch", "delete"],
  [shelvesPath]: ["get", "post"], [shelfPath]: ["get", "patch"], [deletionPath]: ["post"],
};
const asyncInventory = {
  [uploadPath]: ["post"], [importsPath]: ["post"], [exportsPath]: ["post"], [downloadPath]: ["post"], [operationsPath]: ["get"],
};
const accountInventory = {
  [accountPath]: ["get"], [accountDeletionPath]: ["get", "post"], [deletionRecoveryPath]: ["get"],
  [cancelDeletionPath]: ["post"], [adminInvitationsPath]: ["get", "post"], [adminInvitationPath]: ["delete"],
  [adminAccountsPath]: ["get"], [adminAccountPath]: ["get"], [disableAccountPath]: ["post"],
  [enableAccountPath]: ["post"], [registrationModePath]: ["get", "put"],
};
const migrationInventory = { [libraryCompatibilityPath]: ["get"], [migrationsPath]: ["post"] };
const applicationInventory = { ...inventory, ...asyncInventory, ...accountInventory, ...migrationInventory };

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
  assert.equal(spec.info.version, "1.3.0");
  for (const [source, document] of Object.entries(documents)) checkReferences(document, source);
  assert.deepEqual(spec.servers, auth.servers);
  assert.deepEqual(spec.servers, [{ url: APPLICATION_ORIGIN }]);
  assert.deepEqual(new Set(Object.keys(spec.paths)), new Set([healthPath, ...Object.keys(auth.paths), ...Object.keys(applicationInventory)]));
  const expectedLibraryRoutes = Object.entries(inventory).flatMap(([path, methods]) =>
    methods.map((method) => `${method.toUpperCase()} ${path}`)).sort();
  assert.deepEqual(Object.values(LIBRARY_ROUTES).sort(), expectedLibraryRoutes);

  const operationIds = new Set();
  for (const [path, definition] of Object.entries(spec.paths)) {
    const pathItem = definition.$ref ? reference(definition.$ref) : definition;
    const methods = Object.keys(pathItem).filter((key) => key !== "parameters");
    assert.deepEqual(new Set(methods), new Set(applicationInventory[path] ?? Object.keys(auth.paths[path] ?? { get: {} })));
    for (const method of methods) {
      const endpoint = pathItem[method];
      assert.match(endpoint.operationId, /^[a-z][A-Za-z0-9]+$/);
      assert.ok(!operationIds.has(endpoint.operationId), endpoint.operationId);
      operationIds.add(endpoint.operationId);
      assert.ok(Object.keys(endpoint.responses).some((code) => /^2\d\d$|^303$/.test(code)));
      if (applicationInventory[path]) {
        const inputs = declaredParameters(path, method);
        assert.equal(new Set(inputs.map(({ in: location, name }) => `${location}:${name}`)).size, inputs.length);
        assert.deepEqual(inputs.filter((input) => input.in === "path").map(({ name, required }) => [name, required]),
          [...path.matchAll(/\{([^}]+)\}/g)].map((match) => [match[1], true]));
      }
    }
  }
  assert.equal(operationIds.size, 41);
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
  const libraryErrors = new Set();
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
        if (Number(status) >= 400) libraryErrors.add(reply);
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
  assert.equal(reference(responses.Conflict.headers["Retry-After"].$ref), spec.components.headers.RetryAfter);
  assert.match(operation(booksPath, "post").description, /409 LIBRARY_BUSY with Retry-After: 1/);
  for (const reply of libraryErrors) {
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

test("transfer and operation routes require owner sessions and apply CSRF and replay protections", () => {
  const needsKey = new Set([uploadPath, importsPath, exportsPath]);
  const hasBody = new Set([uploadPath, importsPath]);
  const hasLookup = new Set([importsPath, downloadPath, operationsPath]);
  const successStatus = { [uploadPath]: 200, [importsPath]: 202, [exportsPath]: 202, [downloadPath]: 200, [operationsPath]: 200 };
  for (const [path, [method]] of Object.entries(asyncInventory)) {
    const endpoint = operation(path, method);
    const inputs = declaredParameters(path, method);
    const unsafe = method === "post";
    assert.deepEqual(endpoint.security, [unsafe ? { applicationSession: [], sessionCsrf: [] } : { applicationSession: [] }]);
    assert.equal(inputs.includes(reference(parameters.Origin.$ref)), unsafe);
    assert.equal(inputs.includes(parameters.IdempotencyKey), needsKey.has(path));
    assert.ok(inputs.includes(parameters.ClientBuild));
    assert.ok(inputs.every((input) => input.in !== "query"));
    assert.equal(endpoint.requestBody !== undefined, hasBody.has(path));
    if (endpoint.requestBody) {
      assert.equal(endpoint.requestBody.required, true);
      assert.deepEqual(Object.keys(endpoint.requestBody.content), [json]);
      assert.equal(endpoint.requestBody["x-maxBodyBytes"], 4096);
    }
    assert.equal(endpoint.responses[403] !== undefined, unsafe);
    assert.equal(endpoint.responses[415] !== undefined, hasBody.has(path));
    assert.equal(endpoint.responses[404] !== undefined, hasLookup.has(path));
    if (endpoint.responses[404]) assert.equal(reference(endpoint.responses[404].$ref), responses.NotFound);
    for (const [status, name] of [[400, "BadRequest"], [401, "Unauthorized"], [429, "TooManyRequests"], [503, "Unavailable"]]) {
      assert.equal(reference(endpoint.responses[status].$ref), responses[name]);
    }
    assert.equal(reference(endpoint.responses[429].$ref).headers["Retry-After"].$ref, "#/components/headers/RetryAfter");
    assert.deepEqual(Object.keys(endpoint.responses).filter((status) => status.startsWith("2")), [String(successStatus[path])]);
    for (const entry of Object.values(endpoint.responses)) {
      const reply = entry.$ref ? reference(entry.$ref) : entry;
      assert.equal(reply.headers["Cache-Control"].$ref, "#/components/headers/NoStore");
      assert.deepEqual(Object.keys(reply.content), [json]);
    }
  }
  const transferConflict = responses.TransferConflict.content[json].schema.oneOf;
  assert.equal(reference(transferConflict[0].$ref), responses.Conflict.content[json].schema);
  assert.equal(reference(transferConflict[1].allOf[0].$ref), schemas.Error);
});

test("transfer grants describe one bounded HTTPS action and expose only the authorized grant and file metadata", () => {
  const upload = operation(uploadPath, "post");
  const metadata = upload.requestBody.content[json].example;
  const uploadReply = upload.responses[200];
  const downloadReply = operation(downloadPath, "post").responses[200];
  const uploadExample = uploadReply.content[json].examples.upload.value;
  const downloadExample = downloadReply.content[json].examples.download.value;
  const sample = "{}\n";
  assert.equal(reference(upload.requestBody.content[json].schema.$ref), schemas.CreateImportUpload);
  assert.equal(schemas.CreateImportUpload.additionalProperties, false);
  assert.deepEqual(schemas.CreateImportUpload.required, ["contentType", "sizeBytes", "checksumSha256"]);
  assert.equal(metadata.sizeBytes, Buffer.byteLength(sample));
  assert.equal(metadata.checksumSha256, createHash("sha256").update(sample).digest("base64"));
  assert.equal(schemas.TransferSizeBytes.minimum, 1);
  assert.equal(schemas.TransferSizeBytes.maximum, 128 * 1024 * 1024);
  assert.equal(uploadExample.headers["Content-Type"], json);
  assert.equal(uploadExample.headers["If-None-Match"], "*");
  assert.equal(uploadExample.headers["x-amz-checksum-sha256"], metadata.checksumSha256);
  assert.equal(downloadExample.fileName, "shelfstate-export.json");
  assert.equal(downloadExample.checksumSha256, metadata.checksumSha256);
  for (const [reply, method, example, component, fields] of [
    [uploadReply, "PUT", uploadExample, schemas.ImportUploadAuthorization, ["uploadId", "availableUntil", "transfer", "headers"]],
    [downloadReply, "GET", downloadExample, schemas.ExportDownloadAuthorization, ["transfer", "fileName", "contentType", "sizeBytes", "checksumSha256"]],
  ]) {
    assert.equal(reference(reply.content[json].schema.$ref), component);
    assert.equal(component.additionalProperties, false);
    assert.deepEqual(Object.keys(component.properties), fields);
    assert.deepEqual(Object.keys(example), fields);
    assert.equal(reference(reply.headers["Referrer-Policy"].$ref).schema.const, "no-referrer");
    assert.equal(reply.headers.Location, undefined);
    assert.equal(component.properties.transfer.additionalProperties, false);
    assert.equal(component.properties.transfer.properties.expiresInSeconds.maximum, 300);
    assert.equal(component.properties.transfer.properties.method.const, method);
    assert.equal(example.transfer.method, method);
    const url = new URL(example.transfer.url);
    assert.equal(url.protocol, "https:");
    assert.ok(url.hostname.endsWith(".example.invalid"));
    assert.equal(url.search, "");
  }
  assert.ok(Date.parse(uploadExample.transfer.expiresAt) <= Date.parse(uploadExample.availableUntil));
});

test("import requires an explicit mode, matching snapshot preconditions and mode-specific choices", () => {
  const { schema, examples } = operation(importsPath, "post").requestBody.content[json];
  assert.equal(reference(schema.$ref), schemas.StartLibraryImport);
  assert.equal(schemas.StartLibraryImport.oneOf.length, 2);
  const baseFields = ["uploadId", "expectedGeneration", "expectedLibraryRevision", "mode"];
  for (const [mode, field] of [["merge", "conflictStrategy"], ["replace", "confirmReplace"]]) {
    const branch = schemas.StartLibraryImport.oneOf.find((candidate) => candidate.properties.mode.const === mode);
    const fields = [...baseFields, field];
    assert.equal(branch.additionalProperties, false);
    assert.deepEqual(branch.required, fields);
    assert.deepEqual(Object.keys(branch.properties), fields);
    assert.deepEqual(Object.keys(examples[mode].value), fields);
    assert.equal(reference(branch.properties.expectedGeneration.$ref), schemas.GenerationId);
    assert.equal(reference(branch.properties.expectedLibraryRevision.$ref), schemas.Revision);
    if (mode === "merge") assert.deepEqual(branch.properties[field].enum, ["keep-current", "use-imported"]);
    if (mode === "replace") assert.equal(branch.properties[field].const, true);
  }
});

test("async command receipts and operation status distinguish pending, success and safe failure", () => {
  for (const path of [importsPath, exportsPath, deletionPath]) {
    const reply = operation(path, "post").responses[202];
    assert.equal(reference(reply.content[json].schema.$ref), schemas.OperationAccepted);
    assert.equal(reference(reply.headers.Location.$ref), spec.components.headers.OperationLocation);
    const { operationId, statusUrl } = reply.content[json].example;
    assert.equal(statusUrl, operationsPath.replace("{operationId}", operationId));
  }
  const reply = operation(operationsPath, "get").responses[200];
  assert.equal(reference(reply.headers["Retry-After"].$ref), spec.components.headers.RetryAfter);
  assert.equal(reference(reply.content[json].schema.$ref), schemas.LibraryOperation);
  assert.equal(schemas.LibraryOperation.additionalProperties, false);
  assert.deepEqual(schemas.LibraryOperation.properties.state.enum, ["QUEUED", "RUNNING", "SUCCEEDED", "FAILED"]);
  const [pending, succeeded, failed] = schemas.LibraryOperation.oneOf;
  assert.equal(pending.properties.result, false);
  assert.equal(pending.properties.failure, false);
  assert.equal(succeeded.properties.failure, false);
  assert.deepEqual(succeeded.required, ["result"]);
  assert.equal(failed.properties.result, false);
  assert.deepEqual(failed.required, ["failure"]);
  assert.equal(schemas.AsyncBookshelfDeletionResult.properties.reassignedBookCount.maximum, LIBRARY_LIMITS.books);
  assert.deepEqual(Object.keys(schemas.OperationFailure.properties), Object.keys(schemas.Error.properties));
  assert.equal(schemas.OperationFailure.properties.fieldIssues.maxItems, schemas.Error.properties.fieldIssues.maxItems);
  const examples = reply.content[json].examples;
  const completed = examples.exportSucceeded.value;
  assert.equal(completed.result.downloadRequestUrl, downloadPath.replace("{operationId}", completed.operationId));
  for (const { value } of Object.values(examples)) {
    assert.ok(!JSON.stringify(value).includes("https://"));
  }
  const issue = examples.importFailed.value.failure.fieldIssues[0];
  assert.match(issue.field, new RegExp(schemas.OperationFieldIssue.properties.field.pattern));
  for (const name of ["ExportResult", "ImportResult", "AsyncBookshelfDeletionResult", "OperationFailure"]) {
    assert.equal(schemas[name].additionalProperties, false);
  }
});

test("account and administration routes apply current authorization, exact Origin, fresh auth and replay requirements", () => {
  const origin = reference(parameters.Origin.$ref);
  for (const [path, methods] of Object.entries(accountInventory)) {
    for (const method of methods) {
      const endpoint = operation(path, method);
      const changesState = method !== "get";
      const requiresAdmin = path.startsWith("/api/v1/admin/");
      const startsRecovery = path === deletionRecoveryPath;
      assert.deepEqual(endpoint.security, startsRecovery ? [] : [changesState
        ? { applicationSession: [], sessionCsrf: [] } : { applicationSession: [] }]);
      const inputs = declaredParameters(path, method);
      assert.equal(inputs.includes(origin), changesState);
      assert.equal(inputs.includes(parameters.IdempotencyKey), changesState);
      assert.equal(endpoint["x-requiredRole"], requiresAdmin ? "ADMIN" : undefined);
      assert.equal(endpoint["x-freshAuthMaxAgeSeconds"], changesState ? FRESH_AUTH_MILLISECONDS / 1000 : undefined);
      if (startsRecovery) continue;
      for (const [status, name] of [[400, "BadRequest"], [401, "Unauthorized"], [429, "TooManyRequests"], [503, "Unavailable"]]) {
        assert.equal(reference(endpoint.responses[status].$ref), responses[name]);
      }
      if (changesState || requiresAdmin) {
        assert.equal(reference(endpoint.responses[403].$ref), changesState ? responses.FreshAccountForbidden : responses.AccountForbidden);
      }
      assert.equal(endpoint.responses[415] !== undefined, endpoint.requestBody !== undefined);
      if (endpoint.requestBody) {
        assert.equal(endpoint.requestBody.required, true);
        assert.equal(endpoint.requestBody["x-maxBodyBytes"], 4096);
        assert.deepEqual(Object.keys(endpoint.requestBody.content), [json]);
      }
      for (const [status, entry] of Object.entries(endpoint.responses)) {
        const reply = entry.$ref ? reference(entry.$ref) : entry;
        assert.equal(reply.headers["Cache-Control"].$ref, "#/components/headers/NoStore");
        if (status === "204") assert.equal(reply.content, undefined);
        else assert.deepEqual(Object.keys(reply.content), [json]);
      }
    }
  }
});

test("account deletion binds confirmations and recovery to the existing browser callback and current request", () => {
  const initiate = operation(accountDeletionPath, "post");
  const request = initiate.requestBody.content[json];
  const cancel = operation(cancelDeletionPath, "post");
  const cancellation = cancel.requestBody.content[json];
  const recovery = operation(deletionRecoveryPath, "get");
  const pending = operation(accountDeletionPath, "get");
  assert.equal(reference(request.schema.$ref), schemas.RequestAccountDeletion);
  assert.equal(reference(cancellation.schema.$ref), schemas.CancelAccountDeletion);
  for (const [shape, fields, confirm] of [
    [schemas.RequestAccountDeletion, ["expectedAccountRevision", "confirmDeletion"], "confirmDeletion"],
    [schemas.CancelAccountDeletion, ["deletionRequestId", "confirmCancellation"], "confirmCancellation"],
  ]) {
    assert.equal(shape.additionalProperties, false);
    assert.deepEqual(shape.required, fields);
    assert.deepEqual(Object.keys(shape.properties), fields);
    assert.equal(shape.properties[confirm].const, true);
  }
  assert.equal(pending["x-sessionPurpose"], "deletion-recovery");
  assert.equal(cancel["x-sessionPurpose"], "deletion-recovery");
  assert.equal(initiate["x-sessionPurpose"], undefined);
  assert.deepEqual(declaredParameters(deletionRecoveryPath, "get"), []);
  assert.match(recovery.description, new RegExp(CALLBACK_PATH));
  const navigation = recovery.responses[303].headers;
  assert.equal(reference(navigation.Location.$ref), auth.paths[LOGIN_PATH].get.responses[303].headers.Location);
  assert.equal(reference(navigation["Set-Cookie"].$ref), auth.paths[LOGIN_PATH].get.responses[303].headers["Set-Cookie"]);
  assert.equal(reference(recovery.responses[400].$ref), auth.paths[LOGIN_PATH].get.responses[400]);
  const receipt = initiate.responses[202];
  assert.equal(reference(receipt.content[json].schema.$ref), schemas.PendingAccountDeletion);
  assert.equal(reference(pending.responses[200].content[json].schema.$ref), schemas.PendingAccountDeletion);
  const { deletionRequestId, requestedAt, deletionDueAt } = receipt.content[json].example;
  assert.equal(cancellation.example.deletionRequestId, deletionRequestId);
  assert.equal(Date.parse(deletionDueAt) - Date.parse(requestedAt), 7 * 24 * 60 * 60 * 1000);
  for (const reply of [receipt, cancel.responses[204]]) {
    assert.equal(reference(reply.headers["Set-Cookie"].$ref), auth.paths[LOGOUT_PATH].post.responses[204].headers["Set-Cookie"]);
  }
});

test("admin account contracts expose minimal metadata, bounded lists and conditional enable and disable commands", () => {
  assert.deepEqual(schemas.AccountMetadata.properties.role.enum, ACCOUNT_ROLES);
  assert.deepEqual(schemas.AccountMetadata.properties.status.enum, ACCOUNT_STATUSES);
  assert.deepEqual(Object.keys(schemas.AccountMetadata.properties), ["userId", "role", "status", "accountRevision"]);
  assert.equal(schemas.AccountMetadata.additionalProperties, false);
  for (const [path, name, item] of [[adminAccountsPath, "AdminAccountPage", "AccountMetadata"],
    [adminInvitationsPath, "AdminInvitationPage", "InvitationMetadata"]]) {
    const inputs = declaredParameters(path, "get");
    assert.ok(inputs.includes(parameters.PageLimit));
    assert.ok(inputs.includes(parameters.AdminCursor));
    const { schema } = operation(path, "get").responses[200].content[json];
    const page = reference(schema.$ref);
    assert.equal(page, schemas[name]);
    assert.equal(page.additionalProperties, false);
    assert.deepEqual(page.required, ["items"]);
    assert.equal(page.properties.items.maxItems, parameters.PageLimit.schema.maximum);
    assert.equal(reference(page.properties.items.items.$ref), schemas[item]);
    assert.equal(reference(page.properties.nextCursor.$ref), schemas.AdminCursor);
  }
  for (const [path, output, state] of [[disableAccountPath, "DisabledAccount", "DISABLED"], [enableAccountPath, "CurrentAccount", "ACTIVE"]]) {
    const endpoint = operation(path, "post");
    const { schema, example } = endpoint.responses[200].content[json];
    assert.equal(reference(endpoint.requestBody.content[json].schema.$ref), schemas.AccountTransition);
    assert.deepEqual(schemas.AccountTransition.required, ["expectedAccountRevision"]);
    assert.equal(schemas.AccountTransition.additionalProperties, false);
    assert.equal(reference(schema.$ref), schemas[output]);
    assert.equal(schemas[output].allOf[1].properties.status.const, state);
    assert.equal(example.status, state);
    assert.equal(reference(endpoint.responses[404].$ref), responses.NotFound);
  }
  const own = operation(accountPath, "get");
  assert.ok(declaredParameters(accountPath, "get").every(({ name }) => name !== "userId"));
  assert.equal(reference(own.responses[200].content[json].schema.$ref), schemas.CurrentAccount);
});

test("invitations keep an opaque lifecycle and registration supports the two approved modes", () => {
  const issue = operation(adminInvitationsPath, "post");
  const { schema, example } = issue.requestBody.content[json];
  assert.equal(reference(schema.$ref), schemas.CreateInvitation);
  assert.deepEqual(schemas.CreateInvitation.required, ["email", "expiresInSeconds"]);
  assert.equal(schemas.CreateInvitation.additionalProperties, false);
  assert.equal(example.email, normalizeInvitationEmail(example.email));
  assert.match(example.email, new RegExp(schemas.CreateInvitation.properties.email.pattern));
  assert.equal(schemas.CreateInvitation.properties.email.maxLength, 254);
  const receipt = issue.responses[201];
  assert.equal(reference(receipt.content[json].schema.$ref), schemas.InvitationMetadata);
  assert.deepEqual(Object.keys(schemas.InvitationMetadata.properties), ["invitationId", "status", "createdAt", "expiresAt"]);
  assert.deepEqual(schemas.InvitationMetadata.properties.status.enum, ["PENDING", "CONSUMED", "REVOKED", "EXPIRED"]);
  assert.equal(schemas.InvitationMetadata.additionalProperties, false);
  const invite = receipt.content[json].example;
  assert.equal(Date.parse(invite.expiresAt) - Date.parse(invite.createdAt), example.expiresInSeconds * 1000);
  const location = reference(receipt.headers.Location.$ref);
  assert.match(adminInvitationPath.replace("{invitationId}", invite.invitationId), new RegExp(location.schema.pattern));
  assert.equal(operation(adminInvitationPath, "delete").requestBody, undefined);
  assert.deepEqual(schemas.RegistrationMode.enum, ["INVITE_ONLY", "CLOSED"]);
  assert.equal(schemas.SetRegistrationMode.additionalProperties, false);
  assert.deepEqual(schemas.SetRegistrationMode.required, ["mode", "expectedRevision"]);
  assert.equal(reference(operation(registrationModePath, "put").requestBody.content[json].schema.$ref), schemas.SetRegistrationMode);
});

test("account and administration errors preserve the shared envelope and declare safe lifecycle conflicts", () => {
  const freshError = responses.FreshAccountForbidden.content[json];
  const genericForbidden = responses.AccountForbidden.content[json];
  assert.equal(reference(genericForbidden.schema.$ref), responses.Forbidden.content[json].schema);
  assert.equal(reference(freshError.schema.oneOf[0].$ref), reference(genericForbidden.schema.$ref));
  assert.equal(reference(freshError.schema.oneOf[1].allOf[0].$ref), schemas.Error);
  assert.equal(freshError.example.code, "FRESH_AUTH_REQUIRED");
  const [common, lifecycle] = responses.AccountConflict.content[json].schema.oneOf;
  assert.equal(reference(common.allOf[0].$ref), responses.Conflict.content[json].schema);
  assert.deepEqual(common.allOf[1].properties.code.enum, ["IDEMPOTENCY_CONFLICT", "CLIENT_UPDATE_REQUIRED"]);
  assert.equal(reference(lifecycle.allOf[0].$ref), schemas.Error);
  const codes = lifecycle.allOf[1].oneOf.map(({ properties }) => properties.code.const);
  for (const value of ["STALE_ACCOUNT_REVISION", "DELETION_REQUEST_CONFLICT", "DELETION_GRACE_EXPIRED",
    "INVITATION_STATE_CONFLICT", "REGISTRATION_CLOSED", "ACCOUNT_STATE_CONFLICT"]) {
    assert.ok(codes.includes(value));
  }
});

test("migration routes require owner sessions and compare only the current source expectations", () => {
  const readiness = operation(libraryCompatibilityPath, "get");
  const migrate = operation(migrationsPath, "post");
  assert.deepEqual(readiness.security, [{ applicationSession: [] }]);
  assert.deepEqual(declaredParameters(libraryCompatibilityPath, "get"), [parameters.ClientBuild]);
  assert.equal(readiness.requestBody, undefined);
  assert.deepEqual(migrate.security, [{ applicationSession: [], sessionCsrf: [] }]);
  assert.deepEqual(declaredParameters(migrationsPath, "post"), [reference(parameters.Origin.$ref), parameters.IdempotencyKey, parameters.ClientBuild]);
  assert.equal(migrate.requestBody.required, true);
  assert.equal(migrate.requestBody["x-maxBodyBytes"], 4096);
  assert.deepEqual(Object.keys(migrate.requestBody.content), [json]);
  const command = migrate.requestBody.content[json];
  const shape = reference(command.schema.$ref);
  assert.equal(shape, schemas.StartLibraryMigration);
  assert.equal(shape.additionalProperties, false);
  assert.deepEqual(shape.required, ["expectedGeneration", "expectedLibraryRevision", "expectedSchemaVersion"]);
  assert.deepEqual(Object.keys(shape.properties), shape.required);
  assert.deepEqual(Object.keys(command.examples.sourcePreconditions.value), shape.required);
  assert.equal(reference(shape.properties.expectedGeneration.$ref), schemas.GenerationId);
  assert.equal(reference(shape.properties.expectedLibraryRevision.$ref), schemas.Revision);
  const version = reference(shape.properties.expectedSchemaVersion.$ref);
  assert.equal(version, schemas.PersistedLibrarySchemaVersion);
  assert.equal(version.type, "integer");
  assert.equal(version.minimum, 1);
  assert.equal(version.maximum, Number.MAX_SAFE_INTEGER);
  assert.equal(version.enum, undefined);
});

test("migration compatibility distinguishes readiness and update-required conflicts using shared errors", () => {
  const readiness = operation(libraryCompatibilityPath, "get");
  const migrate = operation(migrationsPath, "post");
  assert.equal(reference(readiness.responses[200].content[json].schema.$ref), schemas.LibraryCompatibility);
  assert.equal(schemas.LibraryCompatibility.additionalProperties, false);
  assert.deepEqual(schemas.LibraryCompatibility.required, ["status", "schemaVersion", "library"]);
  assert.deepEqual(schemas.LibraryCompatibility.properties.status.enum, ["COMPATIBLE", "MIGRATION_REQUIRED"]);
  assert.equal(reference(schemas.LibraryCompatibility.properties.library.$ref), schemas.LibraryMetadata);
  assert.deepEqual(Object.keys(readiness.responses), ["200", "400", "401", "409", "429", "503"]);
  assert.deepEqual(Object.keys(migrate.responses), ["202", "400", "401", "403", "409", "415", "429", "503"]);
  for (const endpoint of [readiness, migrate]) {
    for (const [status, name] of [[400, "BadRequest"], [401, "Unauthorized"], [429, "TooManyRequests"], [503, "Unavailable"]]) {
      assert.equal(reference(endpoint.responses[status].$ref), responses[name]);
    }
  }
  assert.equal(reference(migrate.responses[403].$ref), responses.Forbidden);
  assert.equal(reference(migrate.responses[415].$ref), responses.UnsupportedMediaType);
  const compatibility = reference(readiness.responses[409].$ref).content[json].schema.allOf;
  const [migration, noChange] = reference(migrate.responses[409].$ref).content[json].schema.oneOf;
  const conflict = responses.Conflict.content[json].schema;
  assert.equal(reference(compatibility[0].$ref), conflict);
  assert.deepEqual(compatibility[1].properties.code.enum, ["CLIENT_UPDATE_REQUIRED", "LIBRARY_UPDATE_REQUIRED", "LIBRARY_NOT_INITIALIZED"]);
  assert.equal(reference(migration.allOf[0].$ref), conflict);
  assert.deepEqual(migration.allOf[1].properties.code.enum, [...compatibility[1].properties.code.enum,
    "STALE_GENERATION", "STALE_LIBRARY_REVISION", "LIBRARY_BUSY", "IDEMPOTENCY_CONFLICT"]);
  assert.equal(reference(noChange.allOf[0].$ref), schemas.Error);
  assert.equal(noChange.allOf[1].properties.code.const, "MIGRATION_NOT_REQUIRED");
});

test("migration reuses the operation receipt, owner status endpoint and sanitized terminal failure", () => {
  const receipt = operation(migrationsPath, "post").responses[202];
  const { schema, example } = receipt.content[json];
  assert.equal(reference(schema.$ref), schemas.OperationAccepted);
  assert.equal(example.statusUrl, operationsPath.replace("{operationId}", example.operationId));
  assert.equal(reference(receipt.headers.Location.$ref), spec.components.headers.OperationLocation);
  assert.equal(reference(receipt.headers["Retry-After"].$ref), spec.components.headers.RetryAfter);
  const status = operation(operationsPath, "get");
  assert.equal(reference(status.responses[404].$ref), responses.NotFound);
  const result = reference(status.responses[200].content[json].schema.$ref);
  assert.equal(result, schemas.LibraryOperation);
  assert.deepEqual(result.properties.kind.enum, ["IMPORT", "EXPORT", "BOOKSHELF_DELETE", "MIGRATION"]);
  const [pending, completed, failed] = result.oneOf;
  assert.equal(pending.properties.result, false);
  assert.equal(failed.properties.result, false);
  assert.equal(reference(result.properties.failure.$ref), schemas.OperationFailure);
  assert.ok(failed.if.properties.kind.enum.includes("MIGRATION"));
  const migration = completed.oneOf.find(({ properties }) => properties.kind.const === "MIGRATION");
  assert.equal(reference(migration.properties.result.$ref), schemas.LibraryMigrationResult);
  assert.equal(schemas.LibraryMigrationResult.additionalProperties, false);
  assert.deepEqual(schemas.LibraryMigrationResult.required, ["sourceSchemaVersion", "targetSchemaVersion", "library"]);
  assert.equal(reference(schemas.LibraryMigrationResult.properties.library.$ref), schemas.LibraryMetadata);
});

test("the consolidated WP-016 boundary limits public routes, mutation authority and exposed credentials", () => {
  const publicPaths = new Set([healthPath, LOGIN_PATH, CALLBACK_PATH, deletionRecoveryPath]);
  const replaySensitive = new Set([
    "createBook", "createBookshelf", "deleteBookshelfAndReassign", "createImportUpload", "startLibraryImport",
    "startLibraryExport", "requestAccountDeletion", "cancelAccountDeletion", "createInvitation", "revokeInvitation",
    "disableAccount", "enableAccount", "setRegistrationMode", "startLibraryMigration",
  ]);
  assert.deepEqual(Object.keys(spec.components.securitySchemes).sort(), ["applicationSession", "sessionCsrf"]);
  for (const [path, definition] of Object.entries(spec.paths)) {
    const item = definition.$ref ? reference(definition.$ref) : definition;
    for (const [method, endpoint] of Object.entries(item)) {
      if (method === "parameters") continue;
      const unsafe = method !== "get";
      const expectedSecurity = publicPaths.has(path) ? [] : [unsafe
        ? { applicationSession: [], sessionCsrf: [] } : { applicationSession: [] }];
      assert.deepEqual(endpoint.security ?? [], expectedSecurity, `${method} ${path}`);
      const inputs = definition.$ref
        ? (endpoint.parameters ?? []).map((input) => input.$ref ? reference(input.$ref, authName) : input)
        : declaredParameters(path, method);
      assert.equal(inputs.some((input) => input.name === "Origin" && input.required && input.schema.const === APPLICATION_ORIGIN), unsafe);
      assert.equal(inputs.includes(parameters.IdempotencyKey), replaySensitive.has(endpoint.operationId));
      assert.equal(endpoint["x-requiredRole"], path.startsWith("/api/v1/admin/") ? "ADMIN" : undefined);
      for (const [status, value] of Object.entries(endpoint.responses)) {
        const reply = value.$ref ? reference(value.$ref, definition.$ref ? authName : rootName) : value;
        assert.deepEqual(Object.keys(reply.content ?? {}), ["204", "303"].includes(status) ? [] : [json]);
      }
    }
  }
  for (const document of Object.values(documents)) {
    assert.doesNotMatch(JSON.stringify(document), /"(?:access_?token|refresh_?token|id_?token|client_?secret|pkce_?verifier|worker_?credentials|session_?identifier)"\s*:/i);
  }
});
