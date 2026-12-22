import { isAuthenticatedPrincipal } from "../auth/application-session.mjs";
import { applyBookshelfRename, readBookshelfRename } from "../domain/library.mjs";
import { bookshelfNameKey, LibraryDomainError, validateBookshelfRecord } from "../domain/library-schema.mjs";
import { assertLibraryTimestamp } from "../../contracts/library-persistence.mjs";
import { PersistenceConflictError } from "../persistence/identity-account-repository.mjs";

const invalidRequest = () => new LibraryDomainError("INVALID_REQUEST", "Request is invalid.");
const notFound = () => new LibraryDomainError("RESOURCE_NOT_FOUND", "Resource not found.");

export async function renameBookshelf({ library, principal, bookshelfId, input, at = new Date().toISOString() }) {
  if (!isAuthenticatedPrincipal(principal)) throw new TypeError("An authenticated server principal is required.");
  assertLibraryTimestamp(at);
  let command;
  try {
    command = readBookshelfRename(bookshelfId, input);
  } catch (error) {
    if (error instanceof LibraryDomainError || error instanceof TypeError) throw invalidRequest();
    throw error;
  }

  const normalizedKey = bookshelfNameKey(command.name);

  async function readContext() {
    let context;
    try {
      context = await library.readBookshelfRenameContext(principal, {
        bookshelfId: command.id,
        expectedGeneration: command.expectedGeneration,
      });
    } catch (error) {
      if (error?.code === "LIBRARY_NOT_INITIALIZED") throw notFound();
      throw error;
    }
    if (context.bookshelf === undefined) throw notFound();
    if (context.bookshelf.entityRevision !== command.expectedEntityRevision) {
      throw new LibraryDomainError("STALE_ENTITY_REVISION", "The resource has changed.");
    }
    if (context.bookshelf.isDefault) {
      throw new LibraryDomainError("DEFAULT_BOOKSHELF_PROTECTED", "The default bookshelf is protected.");
    }
    if (context.bookshelves.some(shelf => shelf.id !== command.id && bookshelfNameKey(shelf.name) === normalizedKey)) {
      throw new LibraryDomainError("BOOKSHELF_NAME_CONFLICT", "That bookshelf name is already in use.");
    }
    return context;
  }

  const { library: snapshot, bookshelf } = await readContext();
  const { pk, sk, itemType, contractVersion, generationId, ...record } = bookshelf;
  let renamed;
  try {
    renamed = applyBookshelfRename(record, command.name, at);
  } catch (error) {
    if (error?.code === "DEFAULT_PROTECTED") {
      throw new LibraryDomainError("DEFAULT_BOOKSHELF_PROTECTED", "The default bookshelf is protected.");
    }
    if (error?.code === "LIMIT_EXCEEDED") {
      throw new LibraryDomainError("LIBRARY_LIMIT_REACHED", "The library size limit has been reached.");
    }
    if (error?.code === "INVALID_FIELDS") throw invalidRequest();
    throw error;
  }
  const item = validateBookshelfRecord(renamed);

  try {
    await library.commitOrdinaryWrite(principal, {
      sourceGeneration: snapshot.generationId,
      sourceLibraryRevision: snapshot.libraryRevision,
      expectedEntityRevision: command.expectedEntityRevision,
      item: { ...renamed, pk, sk, itemType, contractVersion, generationId },
    });
  } catch (error) {
    if (!(error instanceof PersistenceConflictError)) throw error;
    const current = await readContext();
    if (current.library.libraryRevision !== snapshot.libraryRevision) {
      throw new LibraryDomainError("STALE_LIBRARY_REVISION", "The library snapshot has changed.");
    }
    throw new LibraryDomainError("LIBRARY_BUSY", "A library operation is in progress.");
  }

  return Object.freeze({
    library: Object.freeze({ ...snapshot, libraryRevision: snapshot.libraryRevision + 1 }),
    item,
  });
}
