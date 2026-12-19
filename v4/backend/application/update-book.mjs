import { validateLibraryResourceId } from "../../contracts/library-persistence.mjs";
import { applyBookPatch, readBookUpdate } from "../domain/library.mjs";
import { LibraryDomainError, validateBookRecord } from "../domain/library-schema.mjs";
import { PersistenceConflictError } from "../persistence/identity-account-repository.mjs";

const notFound = () => new LibraryDomainError("RESOURCE_NOT_FOUND", "Resource not found.");
const invalidRequest = () => new LibraryDomainError("INVALID_REQUEST", "Request is invalid.");

export async function updateBook({ library, principal, bookId, input, at = new Date().toISOString() }) {
  let patch;
  try {
    validateLibraryResourceId(bookId, "book ID");
    patch = readBookUpdate(input);
  } catch (error) {
    if (error instanceof LibraryDomainError || error instanceof TypeError) throw invalidRequest();
    throw error;
  }

  async function readContext() {
    let context;
    try {
      context = await library.readBookUpdateContext(principal, {
        bookId, expectedGeneration: patch.expectedGeneration, bookshelfId: patch.changes.bookshelfId,
      });
    } catch (error) {
      if (error?.code === "LIBRARY_NOT_INITIALIZED") throw notFound();
      throw error;
    }
    if (context.book === undefined) throw notFound();
    if (context.book.entityRevision !== patch.expectedEntityRevision) {
      throw new LibraryDomainError("STALE_ENTITY_REVISION", "The resource has changed.");
    }
    if (context.destination === undefined) throw notFound();
    return context;
  }

  const { library: snapshot, book } = await readContext();
  const { pk, sk, itemType, contractVersion, generationId, ...record } = book;
  let updated;
  try {
    updated = applyBookPatch(record, patch.changes, at);
  } catch (error) {
    if (error?.code === "INVALID_FIELDS") throw invalidRequest();
    if (error?.code === "LIMIT_EXCEEDED") {
      throw new LibraryDomainError("LIBRARY_LIMIT_REACHED", "The library size limit has been reached.");
    }
    throw error;
  }
  const item = validateBookRecord(updated);
  try {
    await library.commitOrdinaryWrite(principal, {
      sourceGeneration: snapshot.generationId, sourceLibraryRevision: snapshot.libraryRevision,
      expectedEntityRevision: patch.expectedEntityRevision,
      item: { ...updated, pk, sk, itemType, contractVersion, generationId },
    });
  } catch (error) {
    if (!(error instanceof PersistenceConflictError)) throw error;
    const current = await readContext();
    if (current.library.libraryRevision !== snapshot.libraryRevision) {
      throw new LibraryDomainError("STALE_LIBRARY_REVISION", "The library snapshot has changed.");
    }
    throw new LibraryDomainError("LIBRARY_BUSY", "A library operation is in progress.");
  }
  return Object.freeze({ library: Object.freeze({ ...snapshot, libraryRevision: snapshot.libraryRevision + 1 }), item });
}
