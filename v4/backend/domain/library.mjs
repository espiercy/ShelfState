import { randomUUID } from "node:crypto";
import {
  assertLibraryRevision, assertLibraryTimestamp, validateLibraryGenerationId, validateLibraryResourceId,
} from "../../contracts/library-persistence.mjs";
import {
  BOOK_FIELDS, LIBRARY_LIMITS, LibraryDomainError, bookFields, bookshelfName, bookshelfNameKey,
  readLibraryCommand, validateBookRecord, validateBookshelfRecord,
} from "./library-schema.mjs";

const CREATE = ["expectedGeneration"];
const MODIFY = [...CREATE, "expectedEntityRevision"];
const BOOK_CREATE = [...CREATE, ...BOOK_FIELDS];
const BOOK_UPDATE = [...MODIFY, ...BOOK_FIELDS];
const SHELF_CREATE = [...CREATE, "name"];
const SHELF_RENAME = [...MODIFY, "name"];
const BOOK_MOVE = [...MODIFY, "bookshelfId"];

function fail(code, message, field) {
  throw new LibraryDomainError(code, message, field);
}

function checkCollection(items, limit, field) {
  if (!Array.isArray(items)) fail("INVALID_FIELDS", "Expected a library collection.", field);
  if (items.length > limit) fail("LIMIT_EXCEEDED", "Library collection exceeds its size limit.", field);
}

function newEntity(at, fields) {
  return Object.freeze({ id: randomUUID(), entityRevision: 0, createdAt: at, updatedAt: at, ...fields });
}

function revise(current, at, changes) {
  if (current.entityRevision === Number.MAX_SAFE_INTEGER) {
    fail("LIMIT_EXCEEDED", "Library entity revision cannot be incremented.");
  }
  return Object.freeze({
    ...current, ...changes,
    entityRevision: current.entityRevision + 1,
    updatedAt: at < current.updatedAt ? current.updatedAt : at,
  });
}

export function createDefaultBookshelf(at = new Date().toISOString()) {
  assertLibraryTimestamp(at);
  return newEntity(at, { name: "My Library", isDefault: true });
}

export function readBookCreation(input) {
  const { expectedGeneration, ...supplied } = readLibraryCommand(input, BOOK_CREATE);
  validateLibraryGenerationId(expectedGeneration);
  return { expectedGeneration, fields: bookFields(supplied) };
}

export function assertBookCreationCapacity(bookCount) {
  if (bookCount >= LIBRARY_LIMITS.books) fail("LIMIT_EXCEEDED", "Library book limit reached.");
}

export function createBookRecord(fields, at) {
  assertLibraryTimestamp(at);
  return newEntity(at, fields);
}

export function readBookUpdate(input) {
  const { expectedGeneration, expectedEntityRevision, ...supplied } = readLibraryCommand(input, BOOK_UPDATE);
  validateLibraryGenerationId(expectedGeneration);
  assertLibraryRevision(expectedEntityRevision);
  if (!Object.keys(supplied).length) fail("INVALID_FIELDS", "A Book update requires at least one editable field.");
  const changes = bookFields(supplied, { partial: true });
  return { expectedGeneration, expectedEntityRevision, changes };
}

export function applyBookPatch(current, changes, at) {
  assertLibraryTimestamp(at);
  bookFields({ ...current, ...changes }, { allowHistoricalPageCounts: true });
  return revise(current, at, changes);
}

export function readBookDeletion(id, input) {
  validateLibraryResourceId(id, "book ID");
  const { expectedGeneration, expectedEntityRevision } = readLibraryCommand(input, MODIFY);
  validateLibraryGenerationId(expectedGeneration);
  assertLibraryRevision(expectedEntityRevision);
  return Object.freeze({ id, expectedGeneration, expectedEntityRevision });
}

export function readBookshelfCreation(input) {
  const { expectedGeneration, name } = readLibraryCommand(input, SHELF_CREATE);
  validateLibraryGenerationId(expectedGeneration);
  return Object.freeze({ expectedGeneration, name: bookshelfName(name) });
}

export function assertBookshelfCreationCapacity(bookshelfCount) {
  if (bookshelfCount >= LIBRARY_LIMITS.bookshelves) fail("LIMIT_EXCEEDED", "Library bookshelf limit reached.");
}

export function createBookshelfRecord(name, at) {
  assertLibraryTimestamp(at);
  return newEntity(at, { name: bookshelfName(name), isDefault: false });
}

export function readBookshelfRename(id, input) {
  validateLibraryResourceId(id, "bookshelf ID");
  const { expectedGeneration, expectedEntityRevision, name } = readLibraryCommand(input, SHELF_RENAME);
  validateLibraryGenerationId(expectedGeneration);
  assertLibraryRevision(expectedEntityRevision);
  return Object.freeze({ id, expectedGeneration, expectedEntityRevision, name: bookshelfName(name) });
}

export function applyBookshelfRename(current, name, at) {
  assertLibraryTimestamp(at);
  if (current.isDefault) fail("DEFAULT_PROTECTED", "The default bookshelf cannot be renamed or deleted.");
  return revise(current, at, { name: bookshelfName(name) });
}

export function readBookshelfDeletion(id, input) {
  validateLibraryResourceId(id, "bookshelf ID");
  const { expectedGeneration, expectedEntityRevision } = readLibraryCommand(input, MODIFY);
  validateLibraryGenerationId(expectedGeneration);
  assertLibraryRevision(expectedEntityRevision);
  return Object.freeze({ id, expectedGeneration, expectedEntityRevision });
}

export function planInPlaceBookshelfDeletion({ bookshelf, defaultBookshelf, affectedBooks, at }) {
  assertLibraryTimestamp(at);
  if (bookshelf.isDefault) fail("DEFAULT_PROTECTED", "The default bookshelf cannot be renamed or deleted.");
  if (!defaultBookshelf?.isDefault || defaultBookshelf.id === bookshelf.id) {
    fail("INVALID_DEFAULT", "The library must have exactly one default bookshelf.");
  }
  if (affectedBooks.length > LIBRARY_LIMITS.inPlaceShelfReassignments) {
    return Object.freeze({
      requiresGeneration: true,
      affectedBookCount: affectedBooks.length,
      destinationBookshelfId: defaultBookshelf.id,
    });
  }
  const reassignments = affectedBooks.map((book) => {
    if (book.bookshelfId !== bookshelf.id) fail("INVALID_FIELDS", "Affected Book does not belong to the deleted bookshelf.", "bookshelfId");
    const updated = validateBookRecord(revise(book, at, { bookshelfId: defaultBookshelf.id }));
    return Object.freeze({ expectedEntityRevision: book.entityRevision, book: updated });
  });
  return Object.freeze({
    requiresGeneration: false,
    affectedBookCount: reassignments.length,
    destinationBookshelfId: defaultBookshelf.id,
    reassignments: Object.freeze(reassignments),
  });
}

// Build rules for one authoritative owner/generation snapshot. Commands produce immutable candidates.
// A later persistence caller must still apply CONTROL and entity preconditions atomically.
export function createLibraryDomain({ activeGeneration, books, bookshelves, at = new Date().toISOString() }) {
  validateLibraryGenerationId(activeGeneration);
  assertLibraryTimestamp(at);
  checkCollection(books, LIBRARY_LIMITS.books, "books");
  checkCollection(bookshelves, LIBRARY_LIMITS.bookshelves, "bookshelves");

  const shelvesById = new Map();
  const shelvesByName = new Map();
  const booksById = new Map();
  let defaultBookshelf;

  function requireShelf(id) {
    validateLibraryResourceId(id, "bookshelf ID");
    if (!shelvesById.has(id)) fail("NOT_FOUND", "Bookshelf was not found in this library.", "bookshelfId");
  }

  function requireUniqueShelfName(name, id) {
    const existing = shelvesByName.get(bookshelfNameKey(name));
    if (existing !== undefined && existing !== id) fail("DUPLICATE_NAME", "Bookshelf name is already in use.", "name");
  }

  function checkGeneration(fields) {
    validateLibraryGenerationId(fields.expectedGeneration);
    if (fields.expectedGeneration !== activeGeneration) fail("STALE_GENERATION", "Active generation has changed.");
  }

  function currentEntity(collection, id, fields) {
    checkGeneration(fields);
    validateLibraryResourceId(id);
    assertLibraryRevision(fields.expectedEntityRevision);
    const current = collection.get(id);
    if (!current) fail("NOT_FOUND", "Library entity was not found.");
    if (current.entityRevision !== fields.expectedEntityRevision) fail("STALE_REVISION", "Entity revision has changed.");
    return current;
  }

  function requireNonDefault(shelf) {
    if (shelf.isDefault) fail("DEFAULT_PROTECTED", "The default bookshelf cannot be renamed or deleted.");
  }

  for (const input of bookshelves) {
    const shelf = validateBookshelfRecord(input);
    if (shelvesById.has(shelf.id)) fail("DUPLICATE_ID", "Duplicate Bookshelf identifier.");
    requireUniqueShelfName(shelf.name);
    if (shelf.isDefault) {
      if (defaultBookshelf) fail("INVALID_DEFAULT", "The library must have exactly one default bookshelf.");
      defaultBookshelf = shelf;
    }
    shelvesByName.set(bookshelfNameKey(shelf.name), shelf.id);
    shelvesById.set(shelf.id, shelf);
  }
  if (!defaultBookshelf) fail("INVALID_DEFAULT", "The library must have exactly one default bookshelf.");

  for (const input of books) {
    const book = validateBookRecord(input);
    if (booksById.has(book.id)) fail("DUPLICATE_ID", "Duplicate Book identifier.");
    requireShelf(book.bookshelfId);
    booksById.set(book.id, book);
  }

  return Object.freeze({
    defaultBookshelf,
    createBook(input) {
      const command = readBookCreation(input);
      checkGeneration(command);
      assertBookCreationCapacity(booksById.size);
      requireShelf(command.fields.bookshelfId);
      return createBookRecord(command.fields, at);
    },
    updateBook(id, input) {
      const patch = readBookUpdate(input);
      const book = currentEntity(booksById, id, patch);
      const updated = applyBookPatch(book, patch.changes, at);
      requireShelf(updated.bookshelfId);
      return updated;
    },
    moveBook(id, input) {
      const fields = readLibraryCommand(input, BOOK_MOVE);
      const book = currentEntity(booksById, id, fields);
      requireShelf(fields.bookshelfId);
      return revise(book, at, { bookshelfId: fields.bookshelfId });
    },
    planBookDeletion(id, input) {
      const plan = readBookDeletion(id, input);
      currentEntity(booksById, id, plan);
      return plan;
    },
    createBookshelf(input) {
      const fields = readLibraryCommand(input, SHELF_CREATE);
      checkGeneration(fields);
      if (shelvesById.size >= LIBRARY_LIMITS.bookshelves) fail("LIMIT_EXCEEDED", "Library bookshelf limit reached.");
      const name = bookshelfName(fields.name);
      requireUniqueShelfName(name);
      return newEntity(at, { name, isDefault: false });
    },
    renameBookshelf(id, input) {
      const fields = readLibraryCommand(input, SHELF_RENAME);
      const shelf = currentEntity(shelvesById, id, fields);
      requireNonDefault(shelf);
      const name = bookshelfName(fields.name);
      requireUniqueShelfName(name, id);
      return revise(shelf, at, { name });
    },
    planBookshelfDeletion(id, input) {
      const fields = readLibraryCommand(input, MODIFY);
      const shelf = currentEntity(shelvesById, id, fields);
      requireNonDefault(shelf);
      const affected = [...booksById.values()].filter((book) => book.bookshelfId === shelf.id);
      const plan = {
        bookshelfId: shelf.id,
        expectedGeneration: activeGeneration,
        expectedEntityRevision: shelf.entityRevision,
        destinationBookshelfId: defaultBookshelf.id,
        affectedBookCount: affected.length,
      };
      if (affected.length > LIBRARY_LIMITS.inPlaceShelfReassignments) {
        return Object.freeze({ ...plan, requiresGeneration: true });
      }
      const reassignments = affected.map((book) => Object.freeze({
        expectedEntityRevision: book.entityRevision,
        book: revise(book, at, { bookshelfId: defaultBookshelf.id }),
      }));
      return Object.freeze({ ...plan, requiresGeneration: false, reassignments: Object.freeze(reassignments) });
    },
  });
}
