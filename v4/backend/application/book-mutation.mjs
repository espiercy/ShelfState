import { LibraryDomainError } from "../domain/library-schema.mjs";
import { PersistenceConflictError } from "../persistence/identity-account-repository.mjs";

export const bookResourceNotFound = () => new LibraryDomainError("RESOURCE_NOT_FOUND", "Resource not found.");

export async function readBookForMutation(read, expectedEntityRevision) {
  let context;
  try {
    context = await read();
  } catch (error) {
    if (error?.code === "LIBRARY_NOT_INITIALIZED") throw bookResourceNotFound();
    throw error;
  }
  if (context.book === undefined) throw bookResourceNotFound();
  if (context.book.entityRevision !== expectedEntityRevision) {
    throw new LibraryDomainError("STALE_ENTITY_REVISION", "The resource has changed.");
  }
  return context;
}

export async function commitBookMutation(library, principal, mutation, readContext) {
  try {
    await library.commitOrdinaryWrite(principal, mutation);
  } catch (error) {
    if (!(error instanceof PersistenceConflictError)) throw error;
    const current = await readContext();
    if (current.library.libraryRevision !== mutation.sourceLibraryRevision) {
      throw new LibraryDomainError("STALE_LIBRARY_REVISION", "The library snapshot has changed.");
    }
    throw new LibraryDomainError("LIBRARY_BUSY", "A library operation is in progress.");
  }
}
