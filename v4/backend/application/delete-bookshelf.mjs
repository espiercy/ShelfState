import { isAuthenticatedPrincipal } from "../auth/application-session.mjs";
import { BOOKSHELF_DELETE_OPERATION, identifyIdempotentRequest } from "../domain/idempotency.mjs";
import { planInPlaceBookshelfDeletion, readBookshelfDeletion } from "../domain/library.mjs";
import { LibraryDomainError } from "../domain/library-schema.mjs";
import { assertLibraryTimestamp } from "../../contracts/library-persistence.mjs";
import { PersistenceConflictError } from "../persistence/identity-account-repository.mjs";

const ERRORS = Object.freeze({
  INVALID_REQUEST: "Request is invalid.",
  RESOURCE_NOT_FOUND: "Resource not found.",
  STALE_GENERATION: "The active library has changed.",
  STALE_ENTITY_REVISION: "The resource has changed.",
  STALE_LIBRARY_REVISION: "The library snapshot has changed.",
  DEFAULT_BOOKSHELF_PROTECTED: "The default bookshelf is protected.",
  IDEMPOTENCY_CONFLICT: "The idempotency key was already used for a different request.",
  LIBRARY_BUSY: "A library operation is in progress.",
  LIBRARY_LIMIT_REACHED: "The library size limit has been reached.",
  LIBRARY_UPDATE_REQUIRED: "The library must be updated before continuing.",
  STRUCTURAL_OPERATION_UNAVAILABLE: "This change requires asynchronous processing that is not available yet.",
});

const failure = code => new LibraryDomainError(code, ERRORS[code]);
const needsClaim = ({ outcome }) => outcome === "START" || outcome === "EXPIRED";

function deletedBookshelf(command, receipt) {
  if (receipt.kind !== "BOOKSHELF_DELETED" || receipt.deletedBookshelfId !== command.id
    || receipt.generationId !== command.expectedGeneration || receipt.destinationBookshelfId === command.id) {
    throw new TypeError("Bookshelf deletion receipt does not match the requested command.");
  }
  return Object.freeze({
    library: Object.freeze({ generationId: receipt.generationId, libraryRevision: receipt.libraryRevision }),
    deletedBookshelfId: receipt.deletedBookshelfId,
    destinationBookshelfId: receipt.destinationBookshelfId,
    reassignedBookCount: receipt.reassignedBookCount,
  });
}

function existingResult(decision, command) {
  if (decision.outcome === "CONFLICT") throw failure("IDEMPOTENCY_CONFLICT");
  if (decision.outcome === "IN_PROGRESS") return decision;
  if (decision.outcome === "REPLAY") {
    if (decision.result.kind === "ERROR") {
      if (!Object.hasOwn(ERRORS, decision.result.code)) throw new TypeError("Unexpected Bookshelf deletion error receipt.");
      throw failure(decision.result.code);
    }
    return deletedBookshelf(command, decision.result);
  }
  throw new TypeError("Unexpected Bookshelf deletion claim state.");
}

function stripStorageFields({ pk, sk, itemType, contractVersion, generationId, ...record }) {
  return record;
}

export async function deleteBookshelf({ library, principal, bookshelfId, input, idempotencyKey, at = new Date().toISOString() }) {
  if (!isAuthenticatedPrincipal(principal)) throw new TypeError("An authenticated server principal is required.");
  assertLibraryTimestamp(at);
  let command, request;
  try {
    command = readBookshelfDeletion(bookshelfId, input);
    request = identifyIdempotentRequest(principal, {
      operationType: BOOKSHELF_DELETE_OPERATION,
      idempotencyKey,
      targetId: command.id,
      content: null,
      preconditions: {
        expectedGeneration: command.expectedGeneration,
        expectedEntityRevision: command.expectedEntityRevision,
      },
    });
  } catch (error) {
    if (error instanceof LibraryDomainError || error instanceof TypeError) throw failure("INVALID_REQUEST");
    throw error;
  }

  const previous = await library.getIdempotency(request);
  if (!needsClaim(previous)) return existingResult(previous, command);

  async function readContext() {
    let context;
    try {
      context = await library.readBookshelfDeletionContext(principal, {
        bookshelfId: command.id,
        expectedGeneration: command.expectedGeneration,
        expectedEntityRevision: command.expectedEntityRevision,
      });
    } catch (error) {
      if (error?.code === "LIBRARY_NOT_INITIALIZED") throw failure("RESOURCE_NOT_FOUND");
      throw error;
    }
    if (context.bookshelf === undefined) throw failure("RESOURCE_NOT_FOUND");
    if (context.bookshelf.entityRevision !== command.expectedEntityRevision) throw failure("STALE_ENTITY_REVISION");
    if (context.bookshelf.isDefault) throw failure("DEFAULT_BOOKSHELF_PROTECTED");
    if (context.overThreshold) throw failure("STRUCTURAL_OPERATION_UNAVAILABLE");

    let plan;
    try {
      plan = planInPlaceBookshelfDeletion({
        bookshelf: stripStorageFields(context.bookshelf),
        defaultBookshelf: stripStorageFields(context.defaultBookshelf),
        affectedBooks: context.affectedBooks.map(stripStorageFields),
        at,
      });
    } catch (error) {
      if (error?.code === "DEFAULT_PROTECTED") throw failure("DEFAULT_BOOKSHELF_PROTECTED");
      if (error?.code === "LIMIT_EXCEEDED") throw failure("LIBRARY_LIMIT_REACHED");
      throw error;
    }
    if (plan.requiresGeneration) throw failure("STRUCTURAL_OPERATION_UNAVAILABLE");
    return { library: context.library, plan, affectedRows: context.affectedBooks };
  }

  let prepared;
  try {
    prepared = await readContext();
  } catch (error) {
    // A competing request may have settled while affected Books were being checked.
    if (!Object.hasOwn(ERRORS, error?.code)) throw error;
    const current = await library.getIdempotency(request);
    if (!needsClaim(current)) return existingResult(current, command);
    throw error;
  }

  const claim = await library.claimIdempotency(request);
  if (claim.outcome !== "CLAIMED") return existingResult(claim, command);

  const rowById = new Map(prepared.affectedRows.map(row => [row.id, row]));
  const reassignments = prepared.plan.reassignments.map(({ expectedEntityRevision, book }) => {
    const { pk, sk, itemType, contractVersion, generationId } = rowById.get(book.id);
    return { expectedEntityRevision, item: { ...book, pk, sk, itemType, contractVersion, generationId } };
  });

  let receipt;
  try {
    receipt = await library.commitBookshelfDeletion(principal, {
      sourceGeneration: prepared.library.generationId,
      sourceLibraryRevision: prepared.library.libraryRevision,
      deletedBookshelfId: command.id,
      destinationBookshelfId: prepared.plan.destinationBookshelfId,
      expectedEntityRevision: command.expectedEntityRevision,
      reassignments,
      idempotency: { request, claimId: claim.claimId },
    });
  } catch (error) {
    if (!(error instanceof PersistenceConflictError)) throw error;
    let code;
    try {
      const current = await readContext();
      code = current.library.libraryRevision === prepared.library.libraryRevision
        ? "LIBRARY_BUSY" : "STALE_LIBRARY_REVISION";
    } catch (readError) {
      if (!Object.hasOwn(ERRORS, readError?.code)) throw readError;
      code = readError.code;
    }
    await library.failIdempotency(request, claim.claimId, code);
    throw failure(code);
  }
  return deletedBookshelf(command, receipt);
}
