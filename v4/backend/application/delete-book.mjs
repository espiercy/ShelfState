import { readBookDeletion } from "../domain/library.mjs";
import { LibraryDomainError } from "../domain/library-schema.mjs";
import { commitBookMutation, readBookForMutation } from "./book-mutation.mjs";

export async function deleteBook({ library, principal, bookId, input }) {
  let plan;
  try {
    plan = readBookDeletion(bookId, input);
  } catch (error) {
    if (error instanceof LibraryDomainError || error instanceof TypeError) {
      throw new LibraryDomainError("INVALID_REQUEST", "Request is invalid.");
    }
    throw error;
  }

  const readContext = () => readBookForMutation(
    () => library.readBookDeletionContext(principal, { bookId: plan.id, expectedGeneration: plan.expectedGeneration }),
    plan.expectedEntityRevision,
  );
  const { library: snapshot } = await readContext();
  await commitBookMutation(library, principal, {
    sourceGeneration: snapshot.generationId, sourceLibraryRevision: snapshot.libraryRevision,
    expectedEntityRevision: plan.expectedEntityRevision, deleteBookId: plan.id,
  }, readContext);
}
