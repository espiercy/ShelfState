import { isAuthenticatedPrincipal } from "../auth/application-session.mjs";
import { BOOK_CREATE_OPERATION, identifyIdempotentRequest } from "../domain/idempotency.mjs";
import { assertBookCreationCapacity, createBookRecord, readBookCreation } from "../domain/library.mjs";
import { LibraryDomainError } from "../domain/library-schema.mjs";
import { assertLibraryTimestamp, LIBRARY_CONTRACT_VERSION, LIBRARY_ITEM_TYPES, libraryBookKey } from "../../contracts/library-persistence.mjs";
import { PersistenceConflictError } from "../persistence/identity-account-repository.mjs";

const ERRORS = Object.freeze({
  INVALID_REQUEST: "Request is invalid.", RESOURCE_NOT_FOUND: "Resource not found.",
  STALE_GENERATION: "The active library has changed.", STALE_LIBRARY_REVISION: "The library snapshot has changed.",
  IDEMPOTENCY_CONFLICT: "The idempotency key was already used for a different request.",
  LIBRARY_BUSY: "A library operation is in progress.", LIBRARY_LIMIT_REACHED: "The library size limit has been reached.",
  LIBRARY_UPDATE_REQUIRED: "The library must be updated before continuing.",
});

const failure = code => new LibraryDomainError(code, ERRORS[code]);
const needsClaim = ({ outcome }) => outcome === "START" || outcome === "EXPIRED";

function createdBook(command, receipt) {
  if (receipt.kind !== "BOOK_CREATED" || receipt.generationId !== command.expectedGeneration) {
    throw new TypeError("Book creation receipt does not match the requested generation.");
  }
  return Object.freeze({
    library: Object.freeze({ generationId: receipt.generationId, libraryRevision: receipt.libraryRevision }),
    item: Object.freeze({ ...command.fields, id: receipt.resourceId, entityRevision: 0,
      createdAt: receipt.createdAt, updatedAt: receipt.createdAt }),
  });
}

function existingResult(decision, command) {
  if (decision.outcome === "CONFLICT") throw failure("IDEMPOTENCY_CONFLICT");
  if (decision.outcome === "IN_PROGRESS") return decision;
  if (decision.outcome === "REPLAY") {
    if (decision.result.kind === "ERROR") {
      if (!Object.hasOwn(ERRORS, decision.result.code)) throw new TypeError("Unexpected Book creation error receipt.");
      throw failure(decision.result.code);
    }
    return createdBook(command, decision.result);
  }
  throw new TypeError("Unexpected Book creation claim state.");
}

export async function createBook({ library, principal, input, idempotencyKey, at = new Date().toISOString() }) {
  if (!isAuthenticatedPrincipal(principal)) throw new TypeError("An authenticated server principal is required.");
  assertLibraryTimestamp(at);
  let command, request;
  try {
    command = readBookCreation(input);
    request = identifyIdempotentRequest(principal, { operationType: BOOK_CREATE_OPERATION, idempotencyKey,
      targetId: null, content: command.fields, preconditions: { expectedGeneration: command.expectedGeneration } });
  } catch (error) {
    if (error instanceof LibraryDomainError || error instanceof TypeError) throw failure("INVALID_REQUEST");
    throw error;
  }

  const previous = await library.getIdempotency(request);
  if (!needsClaim(previous)) return existingResult(previous, command);

  async function readContext() {
    try {
      const context = await library.readBookCreationContext(principal, {
        expectedGeneration: command.expectedGeneration, bookshelfId: command.fields.bookshelfId,
      });
      if (context.destination === undefined) throw failure("RESOURCE_NOT_FOUND");
      assertBookCreationCapacity(context.bookCount);
      return context.library;
    } catch (error) {
      if (error?.code === "LIBRARY_NOT_INITIALIZED") throw failure("RESOURCE_NOT_FOUND");
      if (error?.code === "LIMIT_EXCEEDED") throw failure("LIBRARY_LIMIT_REACHED");
      throw error;
    }
  }

  let snapshot;
  try {
    snapshot = await readContext();
  } catch (error) {
    // A competing request may have settled while the destination was being checked.
    if (!Object.hasOwn(ERRORS, error?.code)) throw error;
    const current = await library.getIdempotency(request);
    if (!needsClaim(current)) return existingResult(current, command);
    throw error;
  }

  const claim = await library.claimIdempotency(request);
  if (claim.outcome !== "CLAIMED") return existingResult(claim, command);
  const book = createBookRecord(command.fields, at);
  let receipt;
  try {
    receipt = await library.commitOrdinaryWrite(principal, {
      sourceGeneration: snapshot.generationId, sourceLibraryRevision: snapshot.libraryRevision,
      item: { ...book, pk: request.pk, sk: libraryBookKey(snapshot.generationId, book.id),
        itemType: LIBRARY_ITEM_TYPES.BOOK, contractVersion: LIBRARY_CONTRACT_VERSION, generationId: snapshot.generationId },
      idempotency: { request, claimId: claim.claimId },
    });
  } catch (error) {
    // Only a definite rejection can produce a failed receipt. Uncertain writes use the repository's readback.
    if (!(error instanceof PersistenceConflictError)) throw error;
    let code;
    try {
      const current = await readContext();
      code = current.libraryRevision === snapshot.libraryRevision ? "LIBRARY_BUSY" : "STALE_LIBRARY_REVISION";
    } catch (readError) {
      if (!Object.hasOwn(ERRORS, readError?.code)) throw readError;
      code = readError.code;
    }
    await library.failIdempotency(request, claim.claimId, code);
    throw failure(code);
  }
  return createdBook(command, receipt);
}
