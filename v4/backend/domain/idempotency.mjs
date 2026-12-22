import { createHash, randomBytes } from "node:crypto";
import { isAuthenticatedPrincipal } from "../auth/application-session.mjs";
import {
  assertLibraryTimestamp, LIBRARY_ITEM_TYPES, libraryIdempotencyKey, libraryOperationKey, libraryPartitionKey,
  assertLibraryRevision, validateLibraryGenerationId, validateLibraryResourceId,
} from "../../contracts/library-persistence.mjs";
import { LIBRARY_LIMITS } from "./library-schema.mjs";

const RECORD_VERSION = 1;
const FINGERPRINT_VERSION = 1;
const REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_FINGERPRINT_BYTES = 32 * 1024;
const MAX_FINGERPRINT_DEPTH = 8;
const MAX_FINGERPRINT_NODES = 1024;
const HEX_256 = /^[0-9a-f]{64}$/;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const principalForRequest = new WeakMap();
export const BOOK_CREATE_OPERATION = "book.create";
export const BOOKSHELF_CREATE_OPERATION = "bookshelf.create";
export const BOOKSHELF_DELETE_OPERATION = "bookshelf.delete";

const REQUEST_FIELDS = ["operationType", "idempotencyKey", "targetId", "content", "preconditions"];
const CLAIM_FIELDS = ["pk", "sk", "itemType", "contractVersion", "fingerprintVersion", "fingerprint", "claimId",
  "state", "createdAt", "expiresAt", "cleanupAfterEpochSeconds"];
const TERMINAL_FIELDS = [...CLAIM_FIELDS, "settledAt", "result"];
const TERMINAL_ERROR_CODES = new Set([
  "INVALID_REQUEST", "RESOURCE_NOT_FOUND", "STALE_GENERATION", "STALE_ENTITY_REVISION", "STALE_LIBRARY_REVISION",
  "BOOKSHELF_NAME_CONFLICT", "DEFAULT_BOOKSHELF_PROTECTED", "ACCOUNT_STATE_CONFLICT", "REGISTRATION_CLOSED",
  "LIBRARY_BUSY", "LIBRARY_LIMIT_REACHED", "LIBRARY_UPDATE_REQUIRED", "STRUCTURAL_OPERATION_UNAVAILABLE",
]);

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownData(value, key) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
    throw new TypeError("Expected an enumerable idempotency data field.");
  }
  return descriptor.value;
}

function expectFields(value, fields) {
  if (!isPlainObject(value) || Reflect.ownKeys(value).length !== fields.length) {
    throw new TypeError("Unexpected idempotency fields.");
  }
  for (const field of fields) ownData(value, field);
}

// Hash validated semantic JSON only. The version fixes object ordering and JSON scalar encoding.
function fingerprintRequest(input) {
  const hash = createHash("sha256");
  let bytes = 0;
  let nodes = 0;

  function add(json) {
    bytes += Buffer.byteLength(json);
    if (bytes > MAX_FINGERPRINT_BYTES) throw new TypeError("Idempotency fingerprint input is too large.");
    hash.update(json);
  }

  function addString(text) {
    if (text.length > MAX_FINGERPRINT_BYTES || !text.isWellFormed()) {
      throw new TypeError("Invalid idempotency fingerprint text.");
    }
    add(JSON.stringify(text));
  }

  function visit(value, depth) {
    if (++nodes > MAX_FINGERPRINT_NODES || depth > MAX_FINGERPRINT_DEPTH) {
      throw new TypeError("Idempotency fingerprint input is too complex.");
    }
    if (typeof value === "string") return addString(value);
    if (value === null || typeof value === "boolean" || (Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER)) {
      return add(JSON.stringify(value));
    }
    if (Array.isArray(value)) {
      if (value.length > MAX_FINGERPRINT_NODES || Reflect.ownKeys(value).length !== value.length + 1) {
        throw new TypeError("Invalid idempotency fingerprint array.");
      }
      add("[");
      for (let index = 0; index < value.length; index++) {
        if (index > 0) add(",");
        visit(ownData(value, index), depth + 1);
      }
      return add("]");
    }
    if (!isPlainObject(value)) throw new TypeError("Idempotency fingerprint requires JSON data.");
    const keys = Reflect.ownKeys(value);
    if (keys.length > MAX_FINGERPRINT_NODES || keys.some((key) => typeof key !== "string" || UNSAFE_KEYS.has(key))) {
      throw new TypeError("Invalid idempotency fingerprint object keys.");
    }
    add("{");
    for (const [index, key] of keys.sort().entries()) {
      if (index > 0) add(",");
      addString(key);
      add(":");
      visit(ownData(value, key), depth + 1);
    }
    add("}");
  }

  visit(input, 0);
  return hash.digest("hex");
}

function requirePrincipal(principal) {
  if (!isAuthenticatedPrincipal(principal)) throw new TypeError("An authenticated server principal is required.");
}

export function idempotencyRequestKey(request) {
  requirePrincipal(principalForRequest.get(request));
  return { pk: request.pk, sk: request.sk };
}

// Operation scope, target, normalized content and all required preconditions come from the server command boundary.
// A bodyless command passes null for content. A collection command passes null for targetId.
export function identifyIdempotentRequest(principal, command) {
  requirePrincipal(principal);
  expectFields(command, REQUEST_FIELDS);
  const { operationType, idempotencyKey, targetId, content, preconditions } = command;
  if (targetId !== null) validateLibraryResourceId(targetId);
  if ((content !== null && !isPlainObject(content)) || !isPlainObject(preconditions)) {
    throw new TypeError("Expected normalized idempotency content and preconditions.");
  }
  const request = Object.freeze({
    pk: libraryPartitionKey(principal.userId),
    sk: libraryIdempotencyKey(operationType, idempotencyKey),
    fingerprintVersion: FINGERPRINT_VERSION,
    fingerprint: fingerprintRequest({ version: FINGERPRINT_VERSION, operationType, targetId, content, preconditions }),
  });
  principalForRequest.set(request, principal);
  return request;
}

function validatedResult(result) {
  const kind = ownData(result, "kind");
  switch (kind) {
    case "RESOURCE":
      expectFields(result, ["kind", "statusCode", "resourceId"]);
      if (![200, 201, 202].includes(result.statusCode)) throw new TypeError("Invalid idempotency resource status.");
      validateLibraryResourceId(result.resourceId);
      break;
    case "BOOK_CREATED":
    case "BOOKSHELF_CREATED":
      expectFields(result, ["kind", "resourceId", "generationId", "libraryRevision", "createdAt"]);
      validateLibraryResourceId(result.resourceId);
      validateLibraryGenerationId(result.generationId);
      assertLibraryRevision(result.libraryRevision);
      if (result.libraryRevision === 0) throw new TypeError("Invalid entity creation result revision.");
      assertLibraryTimestamp(result.createdAt);
      break;
    case "BOOKSHELF_DELETED":
      expectFields(result, ["kind", "deletedBookshelfId", "destinationBookshelfId", "reassignedBookCount", "generationId", "libraryRevision"]);
      validateLibraryResourceId(result.deletedBookshelfId, "deleted bookshelf ID");
      validateLibraryResourceId(result.destinationBookshelfId, "destination bookshelf ID");
      if (result.deletedBookshelfId === result.destinationBookshelfId) {
        throw new TypeError("Deleted and destination bookshelves must be distinct.");
      }
      if (!Number.isSafeInteger(result.reassignedBookCount) || result.reassignedBookCount < 0
        || result.reassignedBookCount > LIBRARY_LIMITS.inPlaceShelfReassignments) {
        throw new TypeError("Invalid Bookshelf deletion reassignment count.");
      }
      validateLibraryGenerationId(result.generationId);
      assertLibraryRevision(result.libraryRevision);
      if (result.libraryRevision === 0) throw new TypeError("Invalid Bookshelf deletion result revision.");
      break;
    case "OPERATION":
      expectFields(result, ["kind", "operationId"]);
      libraryOperationKey(result.operationId);
      break;
    case "NO_CONTENT":
      expectFields(result, ["kind"]);
      break;
    case "ERROR":
      expectFields(result, ["kind", "code"]);
      if (!TERMINAL_ERROR_CODES.has(result.code)) throw new TypeError("Invalid idempotency failure code.");
      break;
    default:
      throw new TypeError("Invalid idempotency result kind.");
  }
  return Object.freeze({ ...result });
}

function parseRecord(request, item) {
  const state = ownData(item, "state");
  if (state !== "IN_PROGRESS" && state !== "COMPLETED" && state !== "FAILED") {
    throw new TypeError("Invalid idempotency record state.");
  }
  expectFields(item, state === "IN_PROGRESS" ? CLAIM_FIELDS : TERMINAL_FIELDS);
  if (item.pk !== request.pk || item.sk !== request.sk || item.itemType !== LIBRARY_ITEM_TYPES.IDEMPOTENCY
    || item.contractVersion !== RECORD_VERSION || item.fingerprintVersion !== FINGERPRINT_VERSION
    || typeof item.fingerprint !== "string" || !HEX_256.test(item.fingerprint)
    || typeof item.claimId !== "string" || !HEX_256.test(item.claimId)) {
    throw new TypeError("Idempotency record scope or version is invalid.");
  }
  assertLibraryTimestamp(item.createdAt);
  assertLibraryTimestamp(item.expiresAt);
  const expiry = Date.parse(item.expiresAt);
  if (expiry - Date.parse(item.createdAt) !== REPLAY_WINDOW_MS || item.cleanupAfterEpochSeconds !== Math.ceil(expiry / 1000)) {
    throw new TypeError("Invalid idempotency record expiry.");
  }
  if (state === "IN_PROGRESS") return Object.freeze({ ...item });
  assertLibraryTimestamp(item.settledAt);
  const result = validatedResult(item.result);
  if (item.settledAt < item.createdAt || item.settledAt >= item.expiresAt || (state === "FAILED") !== (result.kind === "ERROR")) {
    throw new TypeError("Invalid idempotency record settlement.");
  }
  return Object.freeze({ ...item, result });
}

export function inspectIdempotency(request, item, at = new Date().toISOString()) {
  requirePrincipal(principalForRequest.get(request));
  assertLibraryTimestamp(at);
  if (item === undefined) return Object.freeze({ outcome: "START" });
  const record = parseRecord(request, item);
  if (at < (record.settledAt ?? record.createdAt)) throw new TypeError("Idempotency clock precedes record state.");
  if (at >= record.expiresAt) {
    return Object.freeze({ outcome: "EXPIRED", expiredClaimId: record.claimId });
  }
  if (request.fingerprint !== record.fingerprint) {
    return Object.freeze({ outcome: "CONFLICT", code: "IDEMPOTENCY_CONFLICT" });
  }
  if (record.state === "IN_PROGRESS") return Object.freeze({ outcome: "IN_PROGRESS", retryAfterSeconds: 1 });
  return Object.freeze({ outcome: "REPLAY", result: record.result });
}

// Build a candidate row. The repository must claim it conditionally before performing any mutation.
export function createIdempotencyClaim(request, at = new Date().toISOString()) {
  requirePrincipal(principalForRequest.get(request));
  assertLibraryTimestamp(at);
  const expiry = Date.parse(at) + REPLAY_WINDOW_MS;
  const expiresAt = new Date(expiry).toISOString();
  assertLibraryTimestamp(expiresAt);
  return Object.freeze({
    ...request,
    itemType: LIBRARY_ITEM_TYPES.IDEMPOTENCY,
    contractVersion: RECORD_VERSION,
    claimId: randomBytes(32).toString("hex"),
    state: "IN_PROGRESS",
    createdAt: at,
    expiresAt,
    cleanupAfterEpochSeconds: Math.ceil(expiry / 1000),
  });
}

// Build the terminal row for the exact live claim. Persist it with the guarded mutation in one transaction.
export function settleIdempotencyClaim(request, item, claimId, result, at = new Date().toISOString()) {
  requirePrincipal(principalForRequest.get(request));
  assertLibraryTimestamp(at);
  const record = parseRecord(request, item);
  if (record.state !== "IN_PROGRESS" || record.claimId !== claimId || record.fingerprint !== request.fingerprint
    || at < record.createdAt || at >= record.expiresAt) {
    throw new TypeError("Idempotency claim is no longer eligible for settlement.");
  }
  const safeResult = validatedResult(result);
  return Object.freeze({
    ...record,
    state: safeResult.kind === "ERROR" ? "FAILED" : "COMPLETED",
    settledAt: at,
    result: safeResult,
  });
}
