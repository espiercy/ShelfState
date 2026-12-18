import { createHash } from "node:crypto";

export const LIBRARY_CONTRACT_VERSION = 1;
export const LIBRARY_OWNER_KEY_PREFIX = "USER#";
export const LIBRARY_CONTROL_KEY = "CONTROL";
export const LIBRARY_ITEM_TYPES = Object.freeze({
  CONTROL: "LibraryControl",
  GENERATION: "LibraryGeneration",
  BOOK: "Book",
  BOOKSHELF: "Bookshelf",
  IDEMPOTENCY: "Idempotency",
  IDEMPOTENCY_PROOF: "IdempotencyProof",
});

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RESOURCE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function uuid(value, name, pattern = UUID_V4) {
  if (typeof value !== "string" || !pattern.test(value)) throw new TypeError(`Invalid ${name}.`);
  return value;
}

export function validateLibraryGenerationId(value) {
  return uuid(value, "library generation");
}

export function validateLibraryResourceId(value, name = "library resource ID") {
  return uuid(value, name, RESOURCE_UUID);
}

export function libraryPartitionKey(userId) {
  return `${LIBRARY_OWNER_KEY_PREFIX}${uuid(userId, "library owner")}`;
}

export function libraryGenerationPrefix(generationId) {
  return `GEN#${validateLibraryGenerationId(generationId)}#`;
}

export function libraryGenerationKey(generationId) {
  return `${libraryGenerationPrefix(generationId)}META`;
}

export function libraryBookPrefix(generationId) {
  return `${libraryGenerationPrefix(generationId)}BOOK#`;
}

export function libraryBookKey(generationId, bookId) {
  return `${libraryBookPrefix(generationId)}${validateLibraryResourceId(bookId, "book ID")}`;
}

export function libraryBookshelfPrefix(generationId) {
  return `${libraryGenerationPrefix(generationId)}SHELF#`;
}

export function libraryBookshelfKey(generationId, bookshelfId) {
  return `${libraryBookshelfPrefix(generationId)}${validateLibraryResourceId(bookshelfId, "bookshelf ID")}`;
}

export function libraryIdempotencyKey(operationType, requestKey) {
  if (typeof operationType !== "string" || !/^[a-z][a-z0-9.-]{0,63}$/.test(operationType)) {
    throw new TypeError("Invalid library idempotency operation scope.");
  }
  if (typeof requestKey !== "string" || !/^[A-Za-z0-9._~-]{1,128}$/.test(requestKey)) {
    throw new TypeError("Invalid library idempotency request key.");
  }
  return `IDEMPOTENCY#${operationType}#${createHash("sha256").update(requestKey).digest("hex")}`;
}

export function libraryOperationKey(operationId) {
  return `OPERATION#${uuid(operationId, "library operation ID")}`;
}

export function libraryIdempotencyProofKey(proofId) {
  return `IDEMPOTENCY_PROOF#${uuid(proofId, "idempotency proof ID")}`;
}

export function assertLibraryTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new TypeError("Invalid library UTC timestamp.");
  }
}

export function assertLibraryRevision(revision) {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new TypeError("Invalid library revision.");
}

function assertItem(item, key, itemType) {
  if (item?.contractVersion !== LIBRARY_CONTRACT_VERSION || item.itemType !== itemType
    || item.pk !== key.pk || item.sk !== key.sk) {
    throw new TypeError("Library item does not match the requested key and contract.");
  }
}

export function parseLibraryOperationFence(fence) {
  libraryOperationKey(fence?.operationId);
  uuid(fence.attemptId, "library operation attempt ID");
  validateLibraryGenerationId(fence.sourceGeneration);
  assertLibraryRevision(fence.sourceLibraryRevision);
  assertLibraryTimestamp(fence.expiresAt);
  return Object.freeze({ ...fence });
}

export function parseLibraryControl(item, pk) {
  assertItem(item, { pk, sk: LIBRARY_CONTROL_KEY }, LIBRARY_ITEM_TYPES.CONTROL);
  uuid(item.activeGeneration, "active library generation");
  assertLibraryRevision(item.libraryRevision);
  if (item.activeOperation === undefined) return Object.freeze({ ...item });

  const fence = parseLibraryOperationFence(item.activeOperation);
  if (fence.sourceGeneration !== item.activeGeneration || fence.sourceLibraryRevision !== item.libraryRevision) {
    throw new TypeError("Library operation fence does not match CONTROL.");
  }
  return Object.freeze({ ...item, activeOperation: fence });
}

export function createStagedGeneration({ pk, generationId, operationId, attemptId, createdAt }) {
  libraryOperationKey(operationId);
  uuid(attemptId, "library operation attempt ID");
  assertLibraryTimestamp(createdAt);
  return Object.freeze({
    pk, sk: libraryGenerationKey(generationId), itemType: LIBRARY_ITEM_TYPES.GENERATION,
    contractVersion: LIBRARY_CONTRACT_VERSION, generationId, operationId, attemptId, createdAt,
  });
}

export function parseLibraryGenerationItem(item, pk, generationId) {
  const type = item?.itemType;
  if (type === LIBRARY_ITEM_TYPES.GENERATION) {
    assertItem(item, { pk, sk: libraryGenerationKey(generationId) }, type);
    libraryOperationKey(item.operationId);
    uuid(item.attemptId, "library operation attempt ID");
  } else if (type === LIBRARY_ITEM_TYPES.BOOK || type === LIBRARY_ITEM_TYPES.BOOKSHELF) {
    const isBook = type === LIBRARY_ITEM_TYPES.BOOK;
    const sk = isBook ? libraryBookKey(generationId, item.id) : libraryBookshelfKey(generationId, item.id);
    assertItem(item, { pk, sk }, type);
    assertLibraryRevision(item.entityRevision);
    assertLibraryTimestamp(item.updatedAt);
    if (item.updatedAt < item.createdAt) throw new TypeError("Library item update predates creation.");
    if (isBook) validateLibraryResourceId(item.bookshelfId, "bookshelf ID");
    if (Object.hasOwn(item, "bookIds")) throw new TypeError("Library items cannot store reverse book membership.");
  } else {
    throw new TypeError("Unexpected library generation item type.");
  }
  if (item.generationId !== generationId) throw new TypeError("Library item has the wrong generation.");
  assertLibraryTimestamp(item.createdAt);
  if (type === LIBRARY_ITEM_TYPES.GENERATION) {
    const { readyAt, activation } = item;
    if (readyAt !== undefined) {
      assertLibraryTimestamp(readyAt);
      if (readyAt < item.createdAt) throw new TypeError("Library generation readiness predates staging.");
    }
    if (activation !== undefined) {
      const { previousGeneration, libraryRevision, activatedAt } = activation;
      validateLibraryGenerationId(previousGeneration);
      assertLibraryRevision(libraryRevision);
      assertLibraryTimestamp(activatedAt);
      if (previousGeneration === generationId || libraryRevision === 0 || readyAt === undefined || activatedAt < readyAt) {
        throw new TypeError("Invalid Library generation activation receipt.");
      }
      return Object.freeze({ ...item, activation: Object.freeze({ previousGeneration, libraryRevision, activatedAt }) });
    }
  }
  return Object.freeze({ ...item });
}
