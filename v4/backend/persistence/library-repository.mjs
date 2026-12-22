import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isAuthenticatedPrincipal } from "../auth/application-session.mjs";
import {
  BOOK_CREATE_OPERATION, BOOKSHELF_CREATE_OPERATION, BOOKSHELF_DELETE_OPERATION,
  createIdempotencyClaim, idempotencyRequestKey, inspectIdempotency, settleIdempotencyClaim,
} from "../domain/idempotency.mjs";
import { createDefaultBookshelf } from "../domain/library.mjs";
import { LIBRARY_LIMITS, validateBookRecord, validateBookshelfRecord } from "../domain/library-schema.mjs";
import {
  assertLibraryRevision, assertLibraryTimestamp, createStagedGeneration, LIBRARY_CONTRACT_VERSION, LIBRARY_CONTROL_KEY, LIBRARY_ITEM_TYPES,
  libraryBookKey, libraryBookPrefix, libraryBookshelfKey, libraryBookshelfPrefix, libraryGenerationKey, libraryGenerationPrefix, libraryIdempotencyProofKey,
  libraryPartitionKey, parseLibraryControl, parseLibraryGenerationItem, parseLibraryOperationFence, validateLibraryGenerationId, validateLibraryResourceId,
} from "../../contracts/library-persistence.mjs";
import { PersistenceConflictError } from "./identity-account-repository.mjs";
import { createLibraryCursorCodec } from "./library-cursor.mjs";

const PAGE_SIZE = 100;
const PAGE_PREFIXES = Object.freeze({ library: libraryGenerationPrefix, books: libraryBookPrefix, bookshelves: libraryBookshelfPrefix });
const MAX_SNAPSHOT_QUERIES = LIBRARY_LIMITS.books + LIBRARY_LIMITS.bookshelves + 2;
const READ_ERRORS = Object.freeze({
  INVALID_CURSOR: "Continuation is invalid.", INVALID_REQUEST: "Request is invalid.",
  LIBRARY_LIMIT_REACHED: "The library size limit has been reached.", LIBRARY_NOT_INITIALIZED: "Initialize the library first.",
  LIBRARY_UPDATE_REQUIRED: "The library must be updated before continuing.", STALE_GENERATION: "The active library has changed.",
  STALE_LIBRARY_REVISION: "The library snapshot has changed.",
});
const INITIALIZATION_READBACK_DELAY_MS = 50;
const WRITER_FENCE_LEASE_MS = 60_000;
const LIVE_FENCE_CONDITION = "#fence.#expiry > :now";
export const SYNTHETIC_IDEMPOTENCY_OPERATION = "idempotency.proof";
const SYNTHETIC_IDEMPOTENCY_PREFIX = `IDEMPOTENCY#${SYNTHETIC_IDEMPOTENCY_OPERATION}#`;
const BOOK_CREATE_IDEMPOTENCY_PREFIX = `IDEMPOTENCY#${BOOK_CREATE_OPERATION}#`;
const BOOKSHELF_CREATE_IDEMPOTENCY_PREFIX = `IDEMPOTENCY#${BOOKSHELF_CREATE_OPERATION}#`;
const BOOKSHELF_DELETE_IDEMPOTENCY_PREFIX = `IDEMPOTENCY#${BOOKSHELF_DELETE_OPERATION}#`;

export class LibraryReadError extends Error {
  constructor(code) {
    super(READ_ERRORS[code]);
    this.name = "LibraryReadError";
    this.code = code;
  }
}

function parseReadControl(item, pk) {
  if (item.itemType === LIBRARY_ITEM_TYPES.CONTROL && Number.isSafeInteger(item.contractVersion)
    && item.contractVersion > 0 && item.contractVersion !== LIBRARY_CONTRACT_VERSION) {
    throw new LibraryReadError("LIBRARY_UPDATE_REQUIRED");
  }
  return parseLibraryControl(item, pk);
}

function changedSnapshot(expected, current) {
  if (current?.activeGeneration !== expected.activeGeneration) return "STALE_GENERATION";
  if (current.libraryRevision !== expected.libraryRevision) return "STALE_LIBRARY_REVISION";
  return undefined;
}

function cursorPosition(decoded, prefixFor) {
  if (!Array.isArray(decoded) || decoded.length !== 3) throw new LibraryReadError("INVALID_CURSOR");
  const [activeGeneration, libraryRevision, after] = decoded;
  try {
    assertLibraryRevision(libraryRevision);
    const prefix = prefixFor(activeGeneration);
    if (typeof after === "string" && after.startsWith(prefix) && after.length > prefix.length) {
      return { activeGeneration, libraryRevision, after };
    }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  throw new LibraryReadError("INVALID_CURSOR");
}

function publicPageItems(items, collection) {
  return Object.freeze(items.filter(item => item.itemType !== LIBRARY_ITEM_TYPES.GENERATION).map(item => {
    const { pk, sk, generationId, itemType, contractVersion, ...fields } = item;
    const isBook = itemType === LIBRARY_ITEM_TYPES.BOOK;
    const resource = isBook ? validateBookRecord(fields) : validateBookshelfRecord(fields);
    return collection === "library" ? Object.freeze({ kind: isBook ? "book" : "bookshelf", resource }) : resource;
  }));
}

function putIfAbsent(tableName, item) {
  return {
    TableName: tableName, Item: item,
    ConditionExpression: "attribute_not_exists(#pk)",
    ExpressionAttributeNames: { "#pk": "pk" },
  };
}

function putIdempotencyClaim(tableName, candidate, expired) {
  const put = putIfAbsent(tableName, candidate);
  if (!expired) return put;
  return {
    ...put,
    ConditionExpression: `${put.ConditionExpression} OR (#type = :type AND #version = :version`
      + " AND #claim = :priorClaim AND #expires = :priorExpiry AND #expires <= :now)",
    ExpressionAttributeNames: {
      ...put.ExpressionAttributeNames, "#type": "itemType", "#version": "contractVersion", "#claim": "claimId", "#expires": "expiresAt",
    },
    ExpressionAttributeValues: {
      ":type": expired.itemType, ":version": expired.contractVersion, ":priorClaim": expired.claimId,
      ":priorExpiry": expired.expiresAt, ":now": candidate.createdAt,
    },
  };
}

function putIdempotencySettlement(tableName, terminal) {
  return {
    TableName: tableName, Item: terminal,
    ConditionExpression: "#type = :type AND #version = :version AND #fingerprintVersion = :fingerprintVersion"
      + " AND #fingerprint = :fingerprint AND #claim = :claim AND #state = :pending"
      + " AND #created = :created AND #expires = :expires AND #expires > :now",
    ExpressionAttributeNames: {
      "#type": "itemType", "#version": "contractVersion", "#fingerprintVersion": "fingerprintVersion", "#fingerprint": "fingerprint",
      "#claim": "claimId", "#state": "state", "#created": "createdAt", "#expires": "expiresAt",
    },
    ExpressionAttributeValues: {
      ":type": terminal.itemType, ":version": terminal.contractVersion, ":fingerprintVersion": terminal.fingerprintVersion,
      ":fingerprint": terminal.fingerprint, ":claim": terminal.claimId, ":pending": "IN_PROGRESS",
      ":created": terminal.createdAt, ":expires": terminal.expiresAt, ":now": terminal.settledAt,
    },
  };
}

function isTransactionContention(error) {
  return error?.name === "TransactionCanceledException" && (!error.CancellationReasons?.length
    || error.CancellationReasons.every(({ Code }) => ["None", "ConditionalCheckFailed", "TransactionConflict"].includes(Code)));
}

function initializationControlConflict(error) {
  const reasons = error?.CancellationReasons;
  if (error?.name !== "TransactionCanceledException" || reasons?.length !== 3) return undefined;
  const [control, metadata, shelf] = reasons;
  if (metadata?.Code !== "None" || shelf?.Code !== "None") return undefined;
  if (control?.Code === "ConditionalCheckFailed" || control?.Code === "TransactionConflict") return control.Code;
  return undefined;
}

function initializationOutcomeUnknown(error) {
  const status = error?.$metadata?.httpStatusCode;
  return (status >= 500 && status < 600)
    || ["TimeoutError", "RequestTimeout", "RequestTimeoutException", "AbortError", "InternalServerError"].includes(error?.name);
}

function ownerPartition(principal) {
  if (!isAuthenticatedPrincipal(principal)) throw new TypeError("An authenticated server principal is required.");
  return libraryPartitionKey(principal.userId);
}

function controlCondition(tableName, pk, { sourceGeneration, sourceLibraryRevision }) {
  return {
    TableName: tableName, Key: { pk, sk: LIBRARY_CONTROL_KEY },
    ConditionExpression: "#type = :control AND #version = :version AND #generation = :generation AND #revision = :revision",
    ExpressionAttributeNames: {
      "#type": "itemType", "#version": "contractVersion", "#generation": "activeGeneration", "#revision": "libraryRevision",
      "#fence": "activeOperation",
    },
    ExpressionAttributeValues: {
      ":control": LIBRARY_ITEM_TYPES.CONTROL, ":version": LIBRARY_CONTRACT_VERSION, ":generation": sourceGeneration,
      ":revision": sourceLibraryRevision,
    },
  };
}

function availableFenceCondition(tableName, pk, source, at) {
  const control = controlCondition(tableName, pk, source);
  return {
    ...control,
    ConditionExpression: control.ConditionExpression + " AND (attribute_not_exists(#fence) OR #fence.#expiry <= :now)",
    ExpressionAttributeNames: { ...control.ExpressionAttributeNames, "#expiry": "expiresAt" },
    ExpressionAttributeValues: { ...control.ExpressionAttributeValues, ":now": at },
  };
}

function ownedFenceCondition(tableName, pk, fence) {
  const control = controlCondition(tableName, pk, fence);
  return {
    ...control,
    ConditionExpression: control.ConditionExpression + " AND #fence.#source = :generation AND #fence.#sourceRevision = :revision"
      + " AND #fence.#operation = :operation AND #fence.#attempt = :attempt",
    ExpressionAttributeNames: {
      ...control.ExpressionAttributeNames, "#source": "sourceGeneration", "#sourceRevision": "sourceLibraryRevision",
      "#operation": "operationId", "#attempt": "attemptId",
    },
    ExpressionAttributeValues: {
      ...control.ExpressionAttributeValues, ":operation": fence.operationId, ":attempt": fence.attemptId,
    },
  };
}

function liveFenceCondition(tableName, pk, fence, at) {
  assertLibraryTimestamp(at);
  const condition = ownedFenceCondition(tableName, pk, fence);
  return {
    ...condition,
    ConditionExpression: condition.ConditionExpression + ` AND ${LIVE_FENCE_CONDITION}`,
    ExpressionAttributeNames: { ...condition.ExpressionAttributeNames, "#expiry": "expiresAt" },
    ExpressionAttributeValues: { ...condition.ExpressionAttributeValues, ":now": at },
  };
}

function generationAttemptCondition(tableName, pk, generationId, fence) {
  if (generationId === fence.sourceGeneration) throw new TypeError("A staged generation needs a distinct ID.");
  return {
    TableName: tableName, Key: { pk, sk: libraryGenerationKey(generationId) },
    ConditionExpression: "#type = :type AND #version = :version AND #generation = :generation"
      + " AND #operation = :operation AND #attempt = :attempt AND attribute_not_exists(#activation)",
    ExpressionAttributeNames: {
      "#type": "itemType", "#version": "contractVersion", "#generation": "generationId", "#operation": "operationId",
      "#attempt": "attemptId", "#readyAt": "readyAt", "#activation": "activation",
    },
    ExpressionAttributeValues: {
      ":type": LIBRARY_ITEM_TYPES.GENERATION, ":version": LIBRARY_CONTRACT_VERSION, ":generation": generationId,
      ":operation": fence.operationId, ":attempt": fence.attemptId,
    },
  };
}

function ordinaryEntityCondition(itemType, expectedRevision) {
  return {
    ConditionExpression: "#type = :type AND #version = :version AND #entityRevision = :entityRevision",
    ExpressionAttributeNames: { "#type": "itemType", "#version": "contractVersion", "#entityRevision": "entityRevision" },
    ExpressionAttributeValues: {
      ":type": itemType, ":version": LIBRARY_CONTRACT_VERSION, ":entityRevision": expectedRevision,
    },
  };
}

export function createLibraryRepository({ execute, tableName, now = () => new Date(), cursorKey }) {
  if (typeof execute !== "function" || typeof tableName !== "string" || !/^[A-Za-z0-9_.-]{3,255}$/.test(tableName)) {
    throw new TypeError("Library persistence requires an explicit table name and execute operation port.");
  }
  const cursors = cursorKey === undefined ? undefined : createLibraryCursorCodec(cursorKey);

  async function getStrong(pk, sk) {
    const { Item: item } = await execute("GetItem", { TableName: tableName, ConsistentRead: true, Key: { pk, sk } });
    if (item !== undefined && (item.pk !== pk || item.sk !== sk)) {
      throw new TypeError("Library lookup returned a different key.");
    }
    return item;
  }

  async function readControl(pk, parse = parseLibraryControl) {
    const item = await getStrong(pk, LIBRARY_CONTROL_KEY);
    return item === undefined ? undefined : parse(item, pk);
  }

  async function queryGenerationPage(pk, generationId, prefix, limit, after) {
    const { Items: items = [], LastEvaluatedKey: next } = await execute("Query", {
      TableName: tableName, ConsistentRead: true, Limit: limit,
      KeyConditionExpression: "#pk = :pk AND begins_with(#sk, :prefix)",
      ExpressionAttributeNames: { "#pk": "pk", "#sk": "sk" },
      ExpressionAttributeValues: { ":pk": pk, ":prefix": prefix },
      ...(after !== undefined && { ExclusiveStartKey: { pk, sk: after } }),
    });
    const done = next === undefined || (next && Object.getPrototypeOf(next) === Object.prototype && Object.keys(next).length === 0);
    if (!done && (next?.pk !== pk || typeof next.sk !== "string" || !next.sk.startsWith(prefix)
      || (after !== undefined && next.sk <= after))) {
      throw new TypeError("Library pagination returned an invalid continuation key.");
    }
    const page = items.map(item => {
      const parsed = parseLibraryGenerationItem(item, pk, generationId);
      if (!parsed.sk.startsWith(prefix)) throw new TypeError("Library query returned an item outside its prefix.");
      return parsed;
    });
    return { page, next: done ? undefined : next.sk };
  }

  async function readCoherently(pk, position, read) {
    // A continuation already exposed a snapshot. Only fresh reads can discard and restart.
    for (let retries = position ? 0 : 1; ; retries--) {
      const before = await readControl(pk, parseReadControl);
      if (before === undefined) throw new LibraryReadError("LIBRARY_NOT_INITIALIZED");
      const stale = position && changedSnapshot(position, before);
      if (stale) throw new LibraryReadError(stale);

      const result = await read(before.activeGeneration);
      const after = await readControl(pk, parseReadControl);
      const changed = changedSnapshot(before, after);
      if (!changed) return { library: Object.freeze({ generationId: before.activeGeneration, libraryRevision: before.libraryRevision }), result };
      if (!retries) throw new LibraryReadError(changed);
    }
  }

  async function getGenerationItem(principal, generationId, sk) {
    const pk = ownerPartition(principal);
    const item = await getStrong(pk, sk);
    return item === undefined ? undefined : parseLibraryGenerationItem(item, pk, generationId);
  }

  async function readActiveBookshelves(pk, generationId, { failOverLimit = false } = {}) {
    const prefix = libraryBookshelfPrefix(generationId);
    const max = failOverLimit ? LIBRARY_LIMITS.bookshelves + 1 : LIBRARY_LIMITS.bookshelves;
    const bookshelves = [];
    let after;
    do {
      const limit = Math.min(PAGE_SIZE, max - bookshelves.length);
      const { page, next } = await queryGenerationPage(pk, generationId, prefix, limit, after);
      if (page.length === 0 && next !== undefined) throw new TypeError("Bookshelf pagination did not advance.");
      bookshelves.push(...page);
      after = next;
    } while (after !== undefined && bookshelves.length < max);
    if (failOverLimit && bookshelves.length > LIBRARY_LIMITS.bookshelves) {
      throw new LibraryReadError("LIBRARY_LIMIT_REACHED");
    }
    return Object.freeze(bookshelves);
  }

  async function readBookMutationContext(principal, { bookId, expectedGeneration, bookshelfId }, includeDestination) {
    const pk = ownerPartition(principal);
    const { library, result } = await readCoherently(pk, undefined, async generationId => {
      if (generationId !== expectedGeneration) throw new LibraryReadError("STALE_GENERATION");
      const book = await getGenerationItem(principal, generationId, libraryBookKey(generationId, bookId));
      if (book === undefined || !includeDestination) return { book };
      const destination = await getGenerationItem(principal, generationId,
        libraryBookshelfKey(generationId, bookshelfId ?? book.bookshelfId));
      return { book, destination };
    });
    return { library, ...result };
  }

  async function updateWriterFence(input) {
    try {
      await execute("UpdateItem", input);
    } catch (error) {
      if (error?.name === "ConditionalCheckFailedException") {
        throw new PersistenceConflictError("Library writer fence could not be changed.");
      }
      throw error;
    }
  }

  function transactWrite(items) {
    return execute("TransactWriteItems", { ClientRequestToken: randomUUID(), TransactItems: items });
  }

  async function readIdempotency(request) {
    const { pk, sk } = idempotencyRequestKey(request);
    const item = await getStrong(pk, sk);
    const at = now().toISOString();
    return { item, at, decision: inspectIdempotency(request, item, at) };
  }

  async function readAfterWriteFailure(read, error) {
    try {
      return await read();
    } catch {
      throw error;
    }
  }

  async function settleIdempotency(request, claimId, kind, buildResult) {
    const { item, at, decision } = await readIdempotency(request);
    if (decision.outcome === "REPLAY" && item.claimId === claimId && decision.result.kind === kind) return decision.result;
    if (decision.outcome !== "IN_PROGRESS" || item.claimId !== claimId) {
      throw new PersistenceConflictError("Idempotency claim is no longer eligible for settlement.");
    }

    const { result, writes = [] } = buildResult(item.pk, at);
    const terminal = settleIdempotencyClaim(request, item, claimId, result, at);
    const put = putIdempotencySettlement(tableName, terminal);
    try {
      if (writes.length) {
        await transactWrite([{ Put: put }, ...writes]);
      } else {
        await execute("PutItem", put);
      }
      return terminal.result;
    } catch (error) {
      const observed = await readAfterWriteFailure(() => readIdempotency(request), error);
      if (observed.decision.outcome === "REPLAY" && observed.item.claimId === claimId && observed.decision.result.kind === kind) {
        return observed.decision.result;
      }
      if (error?.name === "ConditionalCheckFailedException" || isTransactionContention(error)) {
        throw new PersistenceConflictError("Idempotency settlement could not be committed.");
      }
      throw error;
    }
  }

  return Object.freeze({
    async getIdempotency(request) {
      return (await readIdempotency(request)).decision;
    },

    async claimIdempotency(request) {
      const { item, at, decision } = await readIdempotency(request);
      if (decision.outcome !== "START" && decision.outcome !== "EXPIRED") return decision;

      const claim = createIdempotencyClaim(request, at);
      const claimed = Object.freeze({ outcome: "CLAIMED", claimId: claim.claimId });
      try {
        await execute("PutItem", putIdempotencyClaim(tableName, claim, item));
        return claimed;
      } catch (error) {
        const observed = await readAfterWriteFailure(() => readIdempotency(request), error);
        if (observed.decision.outcome === "IN_PROGRESS" && observed.item.claimId === claim.claimId) return claimed;
        if (error?.name !== "ConditionalCheckFailedException") throw error;
        if (observed.decision.outcome === "START" || observed.decision.outcome === "EXPIRED") {
          throw new PersistenceConflictError("Idempotency claim changed. Retry the request.");
        }
        return observed.decision;
      }
    },

    failIdempotency(request, claimId, code) {
      return settleIdempotency(request, claimId, "ERROR", () => ({ result: { kind: "ERROR", code } }));
    },

    async commitSyntheticIdempotencyMutation(request, claimId) {
      const { sk } = idempotencyRequestKey(request);
      if (!sk.startsWith(SYNTHETIC_IDEMPOTENCY_PREFIX)) {
        throw new TypeError("A synthetic idempotency operation is required.");
      }
      return settleIdempotency(request, claimId, "RESOURCE", (pk, at) => {
        const id = randomUUID();
        const proof = {
          pk, sk: libraryIdempotencyProofKey(id), itemType: LIBRARY_ITEM_TYPES.IDEMPOTENCY_PROOF,
          contractVersion: LIBRARY_CONTRACT_VERSION, id, createdAt: at,
        };
        return {
          result: { kind: "RESOURCE", statusCode: 201, resourceId: id },
          writes: [{ Put: putIfAbsent(tableName, proof) }],
        };
      });
    },

    // The caller supplies a validated entity or an exact Book ID and the observed preconditions.
    async commitOrdinaryWrite(principal, { sourceGeneration, sourceLibraryRevision, expectedEntityRevision, item, deleteBookId, idempotency }) {
      const pk = ownerPartition(principal);
      assertLibraryRevision(sourceLibraryRevision);
      assertLibraryRevision(sourceLibraryRevision + 1);
      validateLibraryGenerationId(sourceGeneration);
      const creating = expectedEntityRevision === undefined;
      if (!creating) assertLibraryRevision(expectedEntityRevision);
      let entityWrite;
      let result;
      let creatingBook = false;
      let creatingBookshelf = false;
      if (deleteBookId !== undefined) {
        if (creating || item !== undefined || idempotency !== undefined) throw new TypeError("Book deletion requires an existing entity revision and a Book ID.");
        entityWrite = { Delete: {
          TableName: tableName, Key: { pk, sk: libraryBookKey(sourceGeneration, deleteBookId) },
          ...ordinaryEntityCondition(LIBRARY_ITEM_TYPES.BOOK, expectedEntityRevision),
        } };
        result = Object.freeze({ kind: "NO_CONTENT" });
      } else {
        const entity = parseLibraryGenerationItem(item, pk, sourceGeneration);
        if (entity.itemType !== LIBRARY_ITEM_TYPES.BOOK && entity.itemType !== LIBRARY_ITEM_TYPES.BOOKSHELF) {
          throw new TypeError("Ordinary writes require a Library entity.");
        }
        if (entity.entityRevision !== (creating ? 0 : expectedEntityRevision + 1)) {
          throw new TypeError("Invalid next Library entity revision.");
        }
        if (creating && idempotency === undefined) throw new TypeError("Library entity creation requires an idempotency claim.");

        creatingBook = creating && entity.itemType === LIBRARY_ITEM_TYPES.BOOK;
        creatingBookshelf = creating && entity.itemType === LIBRARY_ITEM_TYPES.BOOKSHELF;
        result = creatingBook || creatingBookshelf
          ? Object.freeze({ kind: creatingBook ? "BOOK_CREATED" : "BOOKSHELF_CREATED", resourceId: entity.id,
            generationId: sourceGeneration, libraryRevision: sourceLibraryRevision + 1, createdAt: entity.createdAt })
          : Object.freeze({ kind: "RESOURCE", statusCode: 200, resourceId: entity.id });
        entityWrite = { Put: creating ? putIfAbsent(tableName, entity) : {
          TableName: tableName, Item: entity, ...ordinaryEntityCondition(entity.itemType, expectedEntityRevision),
        } };
      }
      const buildWrites = at => {
        assertLibraryTimestamp(at);
        const control = availableFenceCondition(tableName, pk, { sourceGeneration, sourceLibraryRevision }, at);
        return [{ Update: {
          ...control,
          UpdateExpression: "SET #revision = #revision + :one REMOVE #fence",
          ExpressionAttributeValues: { ...control.ExpressionAttributeValues, ":one": 1 },
        } }, entityWrite];
      };

      if (idempotency !== undefined) {
        const { request, claimId } = idempotency;
        const key = idempotencyRequestKey(request);
        if (key.pk !== pk || key.sk.startsWith(SYNTHETIC_IDEMPOTENCY_PREFIX)
          || key.sk.startsWith(BOOKSHELF_DELETE_IDEMPOTENCY_PREFIX)
          || key.sk.startsWith(BOOK_CREATE_IDEMPOTENCY_PREFIX) !== creatingBook
          || key.sk.startsWith(BOOKSHELF_CREATE_IDEMPOTENCY_PREFIX) !== creatingBookshelf) {
          throw new TypeError("Invalid ordinary Library idempotency scope.");
        }
        return settleIdempotency(request, claimId, result.kind, (_pk, at) => ({ result, writes: buildWrites(at) }));
      }

      const writes = buildWrites(now().toISOString());
      try {
        await transactWrite(writes);
      } catch (error) {
        if (isTransactionContention(error)) throw new PersistenceConflictError("Ordinary Library write could not be committed.");
        throw error;
      }
      return result;
    },

    async commitBookshelfDeletion(principal, {
      sourceGeneration, sourceLibraryRevision, deletedBookshelfId, destinationBookshelfId,
      expectedEntityRevision, reassignments, idempotency,
    }) {
      const pk = ownerPartition(principal);
      assertLibraryRevision(sourceLibraryRevision);
      assertLibraryRevision(sourceLibraryRevision + 1);
      validateLibraryGenerationId(sourceGeneration);
      validateLibraryResourceId(deletedBookshelfId, "deleted bookshelf ID");
      validateLibraryResourceId(destinationBookshelfId, "destination bookshelf ID");
      if (deletedBookshelfId === destinationBookshelfId) {
        throw new TypeError("Deleted and destination bookshelves must be distinct.");
      }
      assertLibraryRevision(expectedEntityRevision);
      if (!Array.isArray(reassignments) || reassignments.length > LIBRARY_LIMITS.inPlaceShelfReassignments) {
        throw new TypeError("Bounded Bookshelf deletion exceeds in-place reassignment limit.");
      }
      if (!idempotency) throw new TypeError("Bookshelf deletion requires an idempotency claim.");
      const { request, claimId } = idempotency;
      const key = idempotencyRequestKey(request);
      if (key.pk !== pk || !key.sk.startsWith(BOOKSHELF_DELETE_IDEMPOTENCY_PREFIX)) {
        throw new TypeError("Invalid Bookshelf deletion idempotency scope.");
      }

      const seenBooks = new Set();
      const validated = reassignments.map(({ expectedEntityRevision: bookRevision, item }) => {
        assertLibraryRevision(bookRevision);
        const book = parseLibraryGenerationItem(item, pk, sourceGeneration);
        if (book.itemType !== LIBRARY_ITEM_TYPES.BOOK || book.bookshelfId !== destinationBookshelfId
          || book.entityRevision !== bookRevision + 1 || seenBooks.has(book.id)) {
          throw new TypeError("Invalid Book reassignment in Bookshelf deletion.");
        }
        seenBooks.add(book.id);
        return { bookRevision, book };
      });

      const result = Object.freeze({
        kind: "BOOKSHELF_DELETED",
        deletedBookshelfId,
        destinationBookshelfId,
        reassignedBookCount: validated.length,
        generationId: sourceGeneration,
        libraryRevision: sourceLibraryRevision + 1,
      });

      const buildWrites = at => {
        assertLibraryTimestamp(at);
        const control = availableFenceCondition(tableName, pk, { sourceGeneration, sourceLibraryRevision }, at);
        const shelfCondition = ordinaryEntityCondition(LIBRARY_ITEM_TYPES.BOOKSHELF, expectedEntityRevision);
        return [
          { Update: {
            ...control,
            UpdateExpression: "SET #revision = #revision + :one REMOVE #fence",
            ExpressionAttributeValues: { ...control.ExpressionAttributeValues, ":one": 1 },
          } },
          { Delete: {
            TableName: tableName,
            Key: { pk, sk: libraryBookshelfKey(sourceGeneration, deletedBookshelfId) },
            ConditionExpression: shelfCondition.ConditionExpression + " AND #isDefault = :isDefault",
            ExpressionAttributeNames: { ...shelfCondition.ExpressionAttributeNames, "#isDefault": "isDefault" },
            ExpressionAttributeValues: { ...shelfCondition.ExpressionAttributeValues, ":isDefault": false },
          } },
          ...validated.map(({ bookRevision, book }) => ({ Put: {
            TableName: tableName,
            Item: book,
            ...ordinaryEntityCondition(LIBRARY_ITEM_TYPES.BOOK, bookRevision),
          } })),
        ];
      };

      return settleIdempotency(request, claimId, result.kind, (_pk, at) => ({ result, writes: buildWrites(at) }));
    },

    async initializeLibrary(principal) {
      const pk = ownerPartition(principal);
      const existing = await readControl(pk, parseReadControl);
      if (existing !== undefined) return existing;

      const createdAt = now().toISOString();
      const generationId = randomUUID();
      const control = parseLibraryControl({
        pk, sk: LIBRARY_CONTROL_KEY, itemType: LIBRARY_ITEM_TYPES.CONTROL, contractVersion: LIBRARY_CONTRACT_VERSION,
        activeGeneration: generationId, libraryRevision: 0,
      }, pk);
      const generation = createStagedGeneration({ pk, generationId, operationId: randomUUID(), attemptId: randomUUID(), createdAt });
      const bookshelf = createDefaultBookshelf(createdAt);
      const shelf = {
        ...bookshelf, pk, sk: libraryBookshelfKey(generationId, bookshelf.id), generationId,
        itemType: LIBRARY_ITEM_TYPES.BOOKSHELF, contractVersion: LIBRARY_CONTRACT_VERSION,
      };

      try {
        await transactWrite([control, generation, shelf].map(item => ({ Put: putIfAbsent(tableName, item) })));
        return control;
      } catch (error) {
        const conflict = initializationControlConflict(error);
        const uncertain = initializationOutcomeUnknown(error);
        if (!conflict && !uncertain) throw error;

        const confirm = () => readControl(pk, parseReadControl);
        let persisted = await readAfterWriteFailure(confirm, error);
        if (persisted === undefined && (conflict === "TransactionConflict" || uncertain)) {
          await delay(INITIALIZATION_READBACK_DELAY_MS);
          persisted = await readAfterWriteFailure(confirm, error);
        }
        // An uncertain response needs proof of this transaction's generation.
        if (persisted !== undefined && (conflict || persisted.activeGeneration === generationId)) return persisted;
        throw error;
      }
    },

    async getControl(principal) {
      return readControl(ownerPartition(principal));
    },

    async acquireWriterFence(principal, { sourceGeneration, sourceLibraryRevision, operationId }) {
      const pk = ownerPartition(principal);
      const clock = now();
      const fence = parseLibraryOperationFence({
        operationId, attemptId: randomUUID(), sourceGeneration, sourceLibraryRevision,
        expiresAt: new Date(clock.getTime() + WRITER_FENCE_LEASE_MS).toISOString(),
      });
      const condition = availableFenceCondition(tableName, pk, fence, clock.toISOString());
      await updateWriterFence({
        ...condition,
        UpdateExpression: "SET #fence = :fence",
        ExpressionAttributeValues: { ...condition.ExpressionAttributeValues, ":fence": fence },
      });
      return fence;
    },

    async renewWriterFence(principal, observedFence) {
      const pk = ownerPartition(principal);
      const fence = parseLibraryOperationFence(observedFence);
      const clock = now();
      const renewed = parseLibraryOperationFence({ ...fence,
        expiresAt: new Date(clock.getTime() + WRITER_FENCE_LEASE_MS).toISOString(),
      });
      const condition = ownedFenceCondition(tableName, pk, fence);
      await updateWriterFence({
        ...condition,
        ConditionExpression: condition.ConditionExpression + ` AND ${LIVE_FENCE_CONDITION}`
          + " AND #fence.#expiry = :observedExpiry AND #fence.#expiry <= :nextExpiry",
        UpdateExpression: "SET #fence.#expiry = :nextExpiry",
        ExpressionAttributeNames: { ...condition.ExpressionAttributeNames, "#expiry": "expiresAt" },
        ExpressionAttributeValues: {
          ...condition.ExpressionAttributeValues,
          ":now": clock.toISOString(), ":observedExpiry": fence.expiresAt, ":nextExpiry": renewed.expiresAt,
        },
      });
      return renewed;
    },

    async releaseWriterFence(principal, observedFence) {
      const pk = ownerPartition(principal);
      const condition = ownedFenceCondition(tableName, pk, parseLibraryOperationFence(observedFence));
      await updateWriterFence({
        ...condition,
        UpdateExpression: "REMOVE #fence",
      });
    },

    getGeneration(principal, generationId) {
      return getGenerationItem(principal, generationId, libraryGenerationKey(generationId));
    },

    getBook(principal, generationId, bookId) {
      return getGenerationItem(principal, generationId, libraryBookKey(generationId, bookId));
    },

    async readCurrentBook(principal, bookId) {
      const pk = ownerPartition(principal);
      const { library, result } = await readCoherently(pk, undefined, generationId =>
        getGenerationItem(principal, generationId, libraryBookKey(generationId, bookId)));
      return result === undefined ? undefined : Object.freeze({ library, item: publicPageItems([result], "books")[0] });
    },

    getBookshelf(principal, generationId, bookshelfId) {
      return getGenerationItem(principal, generationId, libraryBookshelfKey(generationId, bookshelfId));
    },

    async readCurrentBookshelf(principal, bookshelfId) {
      const pk = ownerPartition(principal);
      validateLibraryResourceId(bookshelfId, "bookshelf ID");
      const { library, result } = await readCoherently(pk, undefined, generationId =>
        getGenerationItem(principal, generationId, libraryBookshelfKey(generationId, bookshelfId)));
      return result === undefined ? undefined : Object.freeze({ library, item: publicPageItems([result], "bookshelves")[0] });
    },

    async readBookshelfCreationContext(principal, { expectedGeneration }) {
      const pk = ownerPartition(principal);
      const { library, result } = await readCoherently(pk, undefined, async generationId => {
        if (generationId !== expectedGeneration) throw new LibraryReadError("STALE_GENERATION");
        return { bookshelves: await readActiveBookshelves(pk, generationId) };
      });
      return { library, ...result };
    },

    async readBookshelfRenameContext(principal, { bookshelfId, expectedGeneration }) {
      const pk = ownerPartition(principal);
      validateLibraryResourceId(bookshelfId, "bookshelf ID");
      const { library, result } = await readCoherently(pk, undefined, async generationId => {
        if (generationId !== expectedGeneration) throw new LibraryReadError("STALE_GENERATION");
        const bookshelf = await getGenerationItem(principal, generationId, libraryBookshelfKey(generationId, bookshelfId));
        if (bookshelf === undefined || bookshelf.isDefault) return { bookshelf };
        return { bookshelf, bookshelves: await readActiveBookshelves(pk, generationId, { failOverLimit: true }) };
      });
      return { library, ...result };
    },

    async readBookshelfDeletionContext(principal, { bookshelfId, expectedGeneration, expectedEntityRevision }) {
      const pk = ownerPartition(principal);
      validateLibraryResourceId(bookshelfId, "bookshelf ID");
      assertLibraryRevision(expectedEntityRevision);
      const { library, result } = await readCoherently(pk, undefined, async generationId => {
        if (generationId !== expectedGeneration) throw new LibraryReadError("STALE_GENERATION");
        const bookshelf = await getGenerationItem(principal, generationId, libraryBookshelfKey(generationId, bookshelfId));
        if (bookshelf === undefined || bookshelf.entityRevision !== expectedEntityRevision || bookshelf.isDefault) {
          return { bookshelf };
        }
        const bookshelves = await readActiveBookshelves(pk, generationId, { failOverLimit: true });
        const defaults = bookshelves.filter(shelf => shelf.isDefault);
        if (defaults.length !== 1 || defaults[0].id === bookshelf.id) {
          throw new TypeError("Active library must have exactly one default bookshelf.");
        }
        const defaultBookshelf = defaults[0];
        const prefix = libraryBookPrefix(generationId);
        const maxBooks = LIBRARY_LIMITS.books + 1;
        const affectedBooks = [];
        let totalBooks = 0;
        let overThreshold = false;
        let after;
        do {
          const limit = Math.min(PAGE_SIZE, maxBooks - totalBooks);
          const { page, next } = await queryGenerationPage(pk, generationId, prefix, limit, after);
          if (page.length === 0 && next !== undefined) throw new TypeError("Book pagination did not advance.");
          totalBooks += page.length;
          for (const book of page) {
            if (book.bookshelfId === bookshelf.id) {
              affectedBooks.push(book);
              if (affectedBooks.length > LIBRARY_LIMITS.inPlaceShelfReassignments) {
                overThreshold = true;
                break;
              }
            }
          }
          after = next;
        } while (!overThreshold && after !== undefined && totalBooks < maxBooks);
        if (!overThreshold && totalBooks > LIBRARY_LIMITS.books) {
          throw new LibraryReadError("LIBRARY_LIMIT_REACHED");
        }
        return { bookshelf, defaultBookshelf, affectedBooks: Object.freeze(affectedBooks), overThreshold };
      });
      return { library, ...result };
    },

    readBookUpdateContext(principal, query) {
      return readBookMutationContext(principal, query, true);
    },

    readBookDeletionContext(principal, query) {
      return readBookMutationContext(principal, query, false);
    },

    async readBookCreationContext(principal, { expectedGeneration, bookshelfId }) {
      const pk = ownerPartition(principal);
      const { library, result } = await readCoherently(pk, undefined, async generationId => {
        if (generationId !== expectedGeneration) throw new LibraryReadError("STALE_GENERATION");
        const destination = await getGenerationItem(principal, generationId, libraryBookshelfKey(generationId, bookshelfId));
        if (destination === undefined) return { destination };
        const prefix = libraryBookPrefix(generationId);
        let bookCount = 0;
        let after;
        do {
          const limit = Math.min(PAGE_SIZE, LIBRARY_LIMITS.books - bookCount);
          const { page, next } = await queryGenerationPage(pk, generationId, prefix, limit, after);
          if (page.length === 0 && next !== undefined) throw new TypeError("Book count pagination did not advance.");
          bookCount += page.length;
          after = next;
        } while (after !== undefined && bookCount < LIBRARY_LIMITS.books);
        return { destination, bookCount };
      });
      return { library, ...result };
    },

    async readLibraryPage(principal, query = {}) {
      const pk = ownerPartition(principal);
      if (!cursors) throw new TypeError("A Library cursor key is required for paged reads.");
      if (!query || Object.getPrototypeOf(query) !== Object.prototype
        || Object.keys(query).some(key => !["collection", "limit", "cursor"].includes(key))) {
        throw new LibraryReadError("INVALID_REQUEST");
      }
      const { collection = "library", limit = 25, cursor } = query;
      if (typeof collection !== "string" || !Object.hasOwn(PAGE_PREFIXES, collection)
        || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new LibraryReadError("INVALID_REQUEST");

      const prefixFor = PAGE_PREFIXES[collection];
      const scope = [tableName, pk, collection, limit];
      const position = cursor === undefined ? undefined : cursorPosition(cursors.decode(scope, cursor), prefixFor);
      const { library, result: { page, next } } = await readCoherently(pk, position,
        generationId => queryGenerationPage(pk, generationId, prefixFor(generationId), limit, position?.after));
      const items = publicPageItems(page, collection);
      return Object.freeze({ library, items,
        ...(next !== undefined && { nextCursor: cursors.encode(scope, [library.generationId, library.libraryRevision, next]) }),
      });
    },

    async readLibrarySnapshot(principal) {
      const pk = ownerPartition(principal);
      const { library, result } = await readCoherently(pk, undefined, async generationId => {
        const items = [];
        const counts = { Book: 0, Bookshelf: 0 };
        const prefix = libraryGenerationPrefix(generationId);
        let after;
        for (let pages = 0; pages < MAX_SNAPSHOT_QUERIES; pages++) {
          const { page, next } = await queryGenerationPage(pk, generationId, prefix, PAGE_SIZE, after);
          for (const item of page) {
            if (item.itemType === LIBRARY_ITEM_TYPES.GENERATION) continue;
            counts[item.itemType]++;
            items.push(item);
          }
          if (counts.Book > LIBRARY_LIMITS.books || counts.Bookshelf > LIBRARY_LIMITS.bookshelves) break;
          if (next === undefined) return items;
          after = next;
        }
        throw new LibraryReadError("LIBRARY_LIMIT_REACHED");
      });
      return Object.freeze({ library, items: publicPageItems(result, "library") });
    },

    // The caller captures the generation from server state. A coherent whole-library read must recheck CONTROL.
    async *readGenerationPages(principal, generationId) {
      const prefix = libraryGenerationPrefix(generationId);
      let after;
      do {
        const pk = ownerPartition(principal);
        const { page, next } = await queryGenerationPage(pk, generationId, prefix, PAGE_SIZE, after);
        after = next;
        yield page;
      } while (after !== undefined);
    },

    async stageGeneration(principal, { generationId, sourceGeneration, sourceLibraryRevision, operationId, attemptId }) {
      const pk = ownerPartition(principal);
      assertLibraryRevision(sourceLibraryRevision);
      validateLibraryGenerationId(sourceGeneration);
      if (sourceGeneration === generationId) throw new TypeError("A staged generation needs a distinct ID.");

      const clock = now().toISOString();
      const item = createStagedGeneration({ pk, generationId, operationId, attemptId, createdAt: clock });
      const condition = liveFenceCondition(tableName, pk, { sourceGeneration, sourceLibraryRevision, operationId, attemptId }, clock);
      try {
        await transactWrite([
          { ConditionCheck: condition },
          { Put: putIfAbsent(tableName, item) },
        ]);
      } catch (error) {
        if (isTransactionContention(error)) {
          throw new PersistenceConflictError("Staged library generation could not be created.");
        }
        throw error;
      }
      return item;
    },

    // The trusted worker records readiness after it has finished staging and validated the full generation.
    async markGenerationReady(principal, { generationId, fence: observedFence }) {
      const pk = ownerPartition(principal);
      const fence = parseLibraryOperationFence(observedFence);
      const at = now().toISOString();
      const check = liveFenceCondition(tableName, pk, fence, at);
      const staged = generationAttemptCondition(tableName, pk, generationId, fence);
      try {
        await transactWrite([
          { ConditionCheck: check },
          { Update: {
            ...staged,
            ConditionExpression: staged.ConditionExpression + " AND #createdAt <= :now",
            UpdateExpression: "SET #readyAt = if_not_exists(#readyAt, :now)",
            ExpressionAttributeNames: { ...staged.ExpressionAttributeNames, "#createdAt": "createdAt" },
            ExpressionAttributeValues: { ...staged.ExpressionAttributeValues, ":now": at },
          } },
        ]);
      } catch (error) {
        if (isTransactionContention(error)) throw new PersistenceConflictError("Staged Library generation could not be marked ready.");
        throw error;
      }
    },

    async activateGeneration(principal, { generationId, fence: observedFence }) {
      const pk = ownerPartition(principal);
      const fence = parseLibraryOperationFence(observedFence);
      const libraryRevision = fence.sourceLibraryRevision + 1;
      assertLibraryRevision(libraryRevision);
      const at = now().toISOString();
      const current = liveFenceCondition(tableName, pk, fence, at);
      const staged = generationAttemptCondition(tableName, pk, generationId, fence);
      const activation = { previousGeneration: fence.sourceGeneration, libraryRevision, activatedAt: at };
      try {
        await transactWrite([
          { Update: {
            ...current,
            UpdateExpression: "SET #generation = :nextGeneration, #revision = :nextRevision REMOVE #fence",
            ExpressionAttributeValues: { ...current.ExpressionAttributeValues, ":nextGeneration": generationId, ":nextRevision": libraryRevision },
          } },
          { Update: {
            ...staged,
            ConditionExpression: staged.ConditionExpression + " AND #readyAt <= :now",
            UpdateExpression: "SET #activation = :activation",
            ExpressionAttributeValues: { ...staged.ExpressionAttributeValues, ":now": at, ":activation": activation },
          } },
        ]);
        return Object.freeze({ activeGeneration: generationId, ...activation });
      } catch (error) {
        // Reconcile a retry or uncertain commit against the durable receipt from the exact attempt.
        const recorded = await readAfterWriteFailure(() => getGenerationItem(principal, generationId, staged.Key.sk), error);
        if (recorded?.operationId === fence.operationId && recorded.attemptId === fence.attemptId
          && recorded.activation?.previousGeneration === fence.sourceGeneration && recorded.activation.libraryRevision === libraryRevision) {
          return Object.freeze({ activeGeneration: generationId, ...recorded.activation });
        }
        if (isTransactionContention(error)) throw new PersistenceConflictError("Staged Library generation could not be activated.");
        throw error;
      }
    },
  });
}
