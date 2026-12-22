import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBookshelfRename, assertBookshelfCreationCapacity, createBookshelfRecord, createDefaultBookshelf,
  createLibraryDomain, planInPlaceBookshelfDeletion, readBookshelfCreation, readBookshelfDeletion, readBookshelfRename,
} from "../backend/domain/library.mjs";
import {
  LIBRARY_LIMITS, bookshelfNameKey, decodeLibraryCommandJson, normalizeLegacyBook, validateBookRecord,
} from "../backend/domain/library-schema.mjs";

const id = (n) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const generation = id(1);
const at = "2026-12-14T16:00:00.000Z";
const later = "2026-12-14T16:10:00.000Z";
const revision = { expectedGeneration: generation, expectedEntityRevision: 3 };
const defaultShelf = { id: id(2), name: "My Library", isDefault: true, entityRevision: 3, createdAt: at, updatedAt: at };
const otherShelf = { ...defaultShelf, id: id(3), name: "Poetry", isDefault: false };
const bookInput = {
  title: "Leaves of Grass", author: "Walt Whitman", pages: 290, progress: 10, status: "currently-reading",
  bookshelfId: otherShelf.id,
};
const book = { ...bookInput, id: id(4), entityRevision: 3, createdAt: at, updatedAt: at };
const createFields = { expectedGeneration: generation, ...bookInput };

function domain({ books = [book], bookshelves = [defaultShelf, otherShelf], ...overrides } = {}) {
  return createLibraryDomain({ activeGeneration: generation, books, bookshelves, at: later, ...overrides });
}

test("creation assigns distinct immutable random UUID v4 IDs and server metadata", () => {
  const library = domain();
  const entries = [library.createBook(createFields), library.createBook(createFields),
    library.createBookshelf({ expectedGeneration: generation, name: " New Shelf " }), createDefaultBookshelf(later)];
  assert.equal(new Set(entries.map(({ id }) => id)).size, 4);
  for (const entry of entries) {
    assert.match(entry.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(entry.entityRevision, 0);
    assert.equal(entry.createdAt, later);
    assert.equal(entry.updatedAt, later);
    assert.ok(Object.isFrozen(entry));
  }
  assert.equal(entries[0].isbn, "");
  assert.equal(entries[0].notes, "");
  assert.equal(entries[0].classification, "");
  assert.equal(entries[0].category, "");
  assert.equal(entries[0].startDate, null);
  assert.equal(entries[2].name, "New Shelf");
  assert.equal(entries[2].isDefault, false);
  assert.equal(entries[3].isDefault, true);
});

test("ordinary book fields are strict and bounded in UTF-8 bytes", () => {
  const library = domain();
  const invalid = [
    { title: " \u2003" }, { author: true }, { title: "\ud800" }, { title: "é".repeat(257) },
    { isbn: null }, { isbn: "x".repeat(65) }, { notes: [] }, { notes: "é".repeat(4097) },
    { category: "📕".repeat(33) }, { classification: "Poetry" }, { classification: null },
    { status: "reading" }, { pages: "3" }, { pages: 0 }, { pages: 2.5 }, { pages: Number.MAX_VALUE },
    { pages: NaN }, { progress: Infinity }, { progress: -1 }, { progress: 1.5 }, { progress: 291 },
    { startDate: "" }, { endDate: "2026-02-29" }, { startDate: "2026-02-01\n" },
    { startDate: "2026-02-01T00:00:00Z" }, { startDate: "0000-02-01" },
    { bookshelfId: `${otherShelf.id}\n` },
  ];
  for (const fields of invalid) assert.throws(() => library.createBook({ ...createFields, ...fields }));
  const plainText = "<b>notes</b>\nRead again.";
  const entry = library.createBook({ ...createFields, title: "é".repeat(256), notes: plainText,
    isbn: "Alternate print identifier", pages: 100_000, progress: 100_000, startDate: "2000-02-29", endDate: null });
  assert.equal(entry.startDate, "2000-02-29");
  assert.equal(entry.endDate, null);
  assert.equal(entry.notes, plainText);
  assert.equal(entry.isbn, "Alternate print identifier");
  for (const status of ["currently-reading", "not-started", "on-hold", "completed", "dnf"]) {
    assert.equal(library.createBook({ ...createFields, status }).status, status);
  }
});

test("commands reject unknown and authority fields and non-data properties", () => {
  const library = domain();
  for (const key of ["id", "owner", "ownerId", "userId", "role", "generationId", "generation", "revision",
    "entityRevision", "libraryRevision", "isDefault", "createdAt", "updatedAt", "pk", "sk", "bookIds", "coverUrl",
    "__proto__", "constructor", Symbol("authority")]) {
    assert.throws(() => library.createBook({ ...createFields, [key]: "foreign" }), { code: "INVALID_FIELDS" });
    assert.throws(() => library.renameBookshelf(otherShelf.id, { ...revision, name: "Valid", [key]: "foreign" }),
      { code: "INVALID_FIELDS" });
  }
  const unsafe = Object.defineProperty({ ...createFields }, "title", { get() { assert.fail("getter executed"); } });
  assert.throws(() => library.createBook(unsafe), { code: "INVALID_FIELDS" });
  assert.throws(() => library.createBook(Object.create(createFields)), { code: "INVALID_FIELDS" });
  assert.throws(() => library.createBook({ ...createFields, expectedEntityRevision: 0 }), { code: "INVALID_FIELDS" });
  assert.throws(() => library.createBookshelf({ expectedGeneration: generation, name: "🙃".repeat(33) }),
    { code: "INVALID_FIELDS", field: "name" });
  assert.throws(() => domain({ bookshelves: [defaultShelf, { ...otherShelf, bookIds: [] }] }), { code: "INVALID_FIELDS" });
});

test("raw JSON and flat command limits reject oversized or complex payloads", () => {
  const json = JSON.stringify(createFields);
  const padded = json.padEnd(LIBRARY_LIMITS.commandBytes, " ");
  assert.equal(domain().createBook(decodeLibraryCommandJson(padded)).title, bookInput.title);
  assert.throws(() => decodeLibraryCommandJson(`${padded} `), { code: "LIMIT_EXCEEDED" });
  assert.throws(() => decodeLibraryCommandJson(`"${"é".repeat(8192)}"`), { code: "LIMIT_EXCEEDED" });
  assert.throws(() => decodeLibraryCommandJson("{"), { code: "INVALID_FIELDS" });
  assert.throws(() => domain().createBook(decodeLibraryCommandJson('{"title":{"nested":[1]}}')), { code: "INVALID_FIELDS" });
  assert.throws(() => domain().createBook({ ...createFields, notes: "\n".repeat(8192) }), { code: "LIMIT_EXCEEDED" });
});

test("the default is identified by its flag and cannot be renamed or deleted", () => {
  const renamedDefault = { ...defaultShelf, name: "  Imported home shelf " };
  const shelfNamedMyLibrary = { ...otherShelf, name: "My Library" };
  const library = domain({ bookshelves: [renamedDefault, shelfNamedMyLibrary] });
  assert.equal(library.defaultBookshelf.name, "Imported home shelf");
  assert.throws(() => library.renameBookshelf(renamedDefault.id, { ...revision, name: "Changing it" }),
    { code: "DEFAULT_PROTECTED" });
  assert.throws(() => library.planBookshelfDeletion(renamedDefault.id, revision), { code: "DEFAULT_PROTECTED" });
  assert.equal(library.renameBookshelf(otherShelf.id, { ...revision, name: " Different " }).name, "Different");
  assert.throws(() => domain({ books: [], bookshelves: [] }), { code: "INVALID_DEFAULT" });
  assert.throws(() => domain({ bookshelves: [otherShelf] }), { code: "INVALID_DEFAULT" });
  assert.throws(() => domain({ bookshelves: [defaultShelf, { ...otherShelf, isDefault: true }] }), { code: "INVALID_DEFAULT" });
  assert.throws(() => domain({ bookshelves: [{ ...defaultShelf, isDefault: "true" }, otherShelf] }), { code: "INVALID_FIELDS" });
});

test("stateless bookshelf command helpers enforce bounds, trimming, default protection, and revision limits", () => {
  const createCmd = readBookshelfCreation({ expectedGeneration: generation, name: "  New Shelf  " });
  assert.deepEqual(createCmd, { expectedGeneration: generation, name: "New Shelf" });
  assert.throws(() => readBookshelfCreation({ expectedGeneration: generation, name: "   " }), { code: "INVALID_FIELDS", field: "name" });
  assert.throws(() => readBookshelfCreation({ expectedGeneration: generation, name: "Valid", isDefault: true }), { code: "INVALID_FIELDS" });
  assert.doesNotThrow(() => assertBookshelfCreationCapacity(LIBRARY_LIMITS.bookshelves - 1));
  assert.throws(() => assertBookshelfCreationCapacity(LIBRARY_LIMITS.bookshelves), { code: "LIMIT_EXCEEDED" });
  const created = createBookshelfRecord("  New Shelf  ", later);
  assert.equal(created.name, "New Shelf");
  assert.equal(created.isDefault, false);
  assert.equal(created.entityRevision, 0);
  assert.equal(created.createdAt, later);
  assert.equal(created.updatedAt, later);

  const renameCmd = readBookshelfRename(otherShelf.id, { ...revision, name: "  Renamed  " });
  assert.deepEqual(renameCmd, { id: otherShelf.id, ...revision, name: "Renamed" });
  assert.throws(() => readBookshelfRename("bad-id", { ...revision, name: "Valid" }), TypeError);
  assert.throws(() => applyBookshelfRename(defaultShelf, "Changed", later), { code: "DEFAULT_PROTECTED" });
  const renamed = applyBookshelfRename(otherShelf, "  Renamed  ", later);
  assert.equal(renamed.id, otherShelf.id);
  assert.equal(renamed.name, "Renamed");
  assert.equal(renamed.isDefault, false);
  assert.equal(renamed.entityRevision, 4);
  assert.equal(renamed.createdAt, at);
  assert.equal(renamed.updatedAt, later);
  assert.throws(() => applyBookshelfRename({ ...otherShelf, entityRevision: Number.MAX_SAFE_INTEGER }, "Renamed", later),
    { code: "LIMIT_EXCEEDED" });

  // Stateless structural bookshelf deletion helpers.
  assert.deepEqual(readBookshelfDeletion(otherShelf.id, revision), { id: otherShelf.id, ...revision });
  assert.throws(() => readBookshelfDeletion(otherShelf.id, { ...revision, destinationBookshelfId: defaultShelf.id }),
    { code: "INVALID_FIELDS" });
  assert.throws(() => planInPlaceBookshelfDeletion({ bookshelf: defaultShelf, defaultBookshelf: defaultShelf, affectedBooks: [], at: later }),
    { code: "DEFAULT_PROTECTED" });
  const legacyBook = { ...book, pages: 290.5, progress: 10.25 };
  const singlePlan = planInPlaceBookshelfDeletion({
    bookshelf: otherShelf, defaultBookshelf: defaultShelf, affectedBooks: [legacyBook], at: later,
  });
  assert.equal(singlePlan.requiresGeneration, false);
  assert.equal(singlePlan.affectedBookCount, 1);
  assert.equal(singlePlan.destinationBookshelfId, defaultShelf.id);
  assert.equal(singlePlan.reassignments[0].book.bookshelfId, defaultShelf.id);
  assert.equal(singlePlan.reassignments[0].book.pages, 290.5);
  assert.equal(singlePlan.reassignments[0].book.entityRevision, 4);
  const over = Array.from({ length: LIBRARY_LIMITS.inPlaceShelfReassignments + 1 }, (_, i) => ({ ...book, id: id(200 + i) }));
  const overPlan = planInPlaceBookshelfDeletion({ bookshelf: otherShelf, defaultBookshelf: defaultShelf, affectedBooks: over, at: later });
  assert.equal(overPlan.requiresGeneration, true);
  assert.equal(overPlan.affectedBookCount, LIBRARY_LIMITS.inPlaceShelfReassignments + 1);
  assert.throws(() => planInPlaceBookshelfDeletion({
    bookshelf: otherShelf, defaultBookshelf: defaultShelf,
    affectedBooks: [{ ...book, entityRevision: Number.MAX_SAFE_INTEGER }], at: later,
  }), { code: "LIMIT_EXCEEDED" });
});

test("normalized names collide for creation, rename and library validation", () => {
  const cafe = { id: id(5), name: "Café", isDefault: false, entityRevision: 0, createdAt: at, updatedAt: at };
  const library = domain({ bookshelves: [defaultShelf, otherShelf, cafe] });
  assert.equal(bookshelfNameKey("  CAFE\u0301  "), "café");
  assert.throws(() => library.createBookshelf({ expectedGeneration: generation, name: " CAFE\u0301  " }), { code: "DUPLICATE_NAME" });
  assert.throws(() => library.renameBookshelf(otherShelf.id, { ...revision, name: " CAFE\u0301 " }), { code: "DUPLICATE_NAME" });
  assert.equal(library.renameBookshelf(otherShelf.id, { ...revision, name: "POETRY" }).name, "POETRY");
  assert.equal(library.createBookshelf({ expectedGeneration: generation, name: "Cafe" }).name, "Cafe");
  assert.throws(() => domain({ bookshelves: [defaultShelf, otherShelf, { ...cafe, name: " POETRY " }] }), { code: "DUPLICATE_NAME" });
});

test("Unicode simple case variants share a name key while distinct letters stay distinct", () => {
  const greekShelf = { ...otherShelf, id: id(5), name: "  ΛΟΓΟΣ " };
  const library = domain({ bookshelves: [defaultShelf, otherShelf, greekShelf] });
  assert.equal(bookshelfNameKey("ΛΟΓΟΣ"), bookshelfNameKey("λογος"));
  assert.equal(bookshelfNameKey("ΛΟΓΟΣ"), bookshelfNameKey("λογοσ"));
  const equivalents = [["S", "ſ"], ["Β", "ϐ"], ["Μ", "µ"], ["ẞ", "ß"], ["İ", "i\u0307"], ["\uFB05", "\uFB06"]];
  for (const [left, right] of equivalents) {
    assert.equal(bookshelfNameKey(left), bookshelfNameKey(right));
  }
  assert.notEqual(bookshelfNameKey("I"), bookshelfNameKey("ı"));
  assert.notEqual(bookshelfNameKey("ß"), bookshelfNameKey("ss"));
  assert.notEqual(bookshelfNameKey("\uFB05"), bookshelfNameKey("st"));
  assert.throws(() => library.createBookshelf({ expectedGeneration: generation, name: "λογοσ" }), { code: "DUPLICATE_NAME" });
  assert.throws(() => library.renameBookshelf(otherShelf.id, { ...revision, name: "λογος" }), { code: "DUPLICATE_NAME" });
  assert.throws(() => domain({ bookshelves: [defaultShelf, greekShelf, { ...otherShelf, name: "λογοσ" }] }),
    { code: "DUPLICATE_NAME" });
  assert.equal(library.renameBookshelf(greekShelf.id, { ...revision, name: "λόγος" }).name, "λόγος");
});

test("book membership follows only the canonical bookshelf ID in the owner snapshot", () => {
  const library = domain();
  const missing = id(55);
  assert.throws(() => domain({ books: [{ ...book, bookshelfId: missing }] }), { code: "NOT_FOUND" });
  assert.throws(() => domain({ books: [book, book] }), { code: "DUPLICATE_ID" });
  assert.throws(() => domain({ bookshelves: [defaultShelf, otherShelf, { ...otherShelf, name: "Distinct" }] }),
    { code: "DUPLICATE_ID" });
  assert.throws(() => library.createBook({ ...createFields, bookshelfId: missing }), { code: "NOT_FOUND" });
  assert.throws(() => library.moveBook(id(55), { ...revision, bookshelfId: defaultShelf.id }), { code: "NOT_FOUND" });
  assert.throws(() => library.moveBook(book.id, { ...revision, bookshelfId: missing }), { code: "NOT_FOUND" });
  assert.throws(() => library.moveBook(book.id, revision), TypeError);
  assert.throws(() => library.updateBook(book.id, { ...revision, bookshelfId: missing }), { code: "NOT_FOUND" });
  const moved = library.moveBook(book.id, { ...revision, bookshelfId: defaultShelf.id });
  assert.equal(moved.id, book.id);
  assert.equal(moved.bookshelfId, defaultShelf.id);
  assert.equal(moved.createdAt, at);
  assert.equal(moved.updatedAt, later);
  assert.equal(moved.entityRevision, 4);
  assert.equal(book.bookshelfId, otherShelf.id);
});

test("existing entity commands enforce both optimistic tokens", () => {
  const library = domain();
  const mutations = [
    (version) => library.moveBook(book.id, { ...version, bookshelfId: defaultShelf.id }),
    (version) => library.updateBook(book.id, { ...version, title: "New" }),
    (version) => library.planBookDeletion(book.id, version),
    (version) => library.renameBookshelf(otherShelf.id, { ...version, name: "New" }),
    (version) => library.planBookshelfDeletion(otherShelf.id, version),
  ];
  for (const mutate of mutations) {
    assert.throws(() => mutate({ expectedGeneration: generation }), TypeError);
    assert.throws(() => mutate({ expectedEntityRevision: 3 }), TypeError);
    assert.throws(() => mutate({ ...revision, expectedEntityRevision: "3" }), TypeError);
    assert.throws(() => mutate({ ...revision, expectedGeneration: id(10) }), { code: "STALE_GENERATION" });
    assert.throws(() => mutate({ ...revision, expectedEntityRevision: 2 }), { code: "STALE_REVISION" });
    assert.doesNotThrow(() => mutate(revision));
  }
  assert.throws(() => library.createBook({ ...createFields, expectedGeneration: id(10) }), { code: "STALE_GENERATION" });
  assert.throws(() => library.updateBook(book.id, revision), { code: "INVALID_FIELDS" });
  assert.throws(() => library.updateBook(book.id, { ...revision, pages: 9 }), { code: "INVALID_FIELDS", field: "progress" });
  assert.equal(library.updateBook(book.id, { ...revision, title: "New" }).title, "New");
  assert.deepEqual(library.planBookDeletion(book.id, revision), { id: book.id, ...revision });
  const maxRevisionBook = { ...book, entityRevision: Number.MAX_SAFE_INTEGER };
  assert.throws(() => domain({ books: [maxRevisionBook] }).updateBook(book.id,
    { ...revision, expectedEntityRevision: maxRevisionBook.entityRevision, title: "New" }), { code: "LIMIT_EXCEEDED" });
});

test("shelf deletion plans all reassignment or identifies the generation fallback", () => {
  const small = domain({ books: [book, { ...book, id: id(5), bookshelfId: defaultShelf.id }] })
    .planBookshelfDeletion(otherShelf.id, revision);
  assert.equal(small.requiresGeneration, false);
  assert.equal(small.bookshelfId, otherShelf.id);
  assert.equal(small.destinationBookshelfId, defaultShelf.id);
  assert.equal(small.expectedGeneration, generation);
  assert.equal(small.expectedEntityRevision, 3);
  assert.equal(small.affectedBookCount, 1);
  assert.equal(small.reassignments[0].book.id, book.id);
  assert.equal(small.reassignments[0].book.bookshelfId, defaultShelf.id);
  assert.equal(small.reassignments[0].expectedEntityRevision, 3);
  assert.equal(small.reassignments[0].book.entityRevision, 4);
  assert.ok(Object.isFrozen(small.reassignments));
  const bound = LIBRARY_LIMITS.inPlaceShelfReassignments;
  for (const count of [0, bound, bound + 1]) {
    const books = Array.from({ length: count }, (_, index) => ({ ...book, id: id(100 + index) }));
    const plan = domain({ books }).planBookshelfDeletion(otherShelf.id, revision);
    assert.equal(plan.affectedBookCount, count);
    assert.equal(plan.requiresGeneration, count > bound);
    assert.equal(plan.reassignments?.length, count > bound ? undefined : count);
  }
});

test("collection bounds reject oversized snapshots and new entities at capacity", () => {
  assert.throws(() => domain({ books: Array(LIBRARY_LIMITS.books + 1) }), { code: "LIMIT_EXCEEDED" });
  assert.throws(() => domain({ bookshelves: Array(LIBRARY_LIMITS.bookshelves + 1) }), { code: "LIMIT_EXCEEDED" });
  const books = Array.from({ length: LIBRARY_LIMITS.books }, (_, index) => ({ ...book, id: id(10 + index) }));
  const moreShelves = Array.from({ length: LIBRARY_LIMITS.bookshelves - 2 }, (_, index) => ({
    ...otherShelf, id: id(10 + index), name: `Shelf ${index}`,
  }));
  const library = domain({ books, bookshelves: [defaultShelf, otherShelf, ...moreShelves] });
  assert.throws(() => library.createBook(createFields), { code: "LIMIT_EXCEEDED" });
  assert.throws(() => library.createBookshelf({ expectedGeneration: generation, name: "New" }), { code: "LIMIT_EXCEEDED" });
  assert.equal(library.moveBook(books[0].id, { ...revision, bookshelfId: defaultShelf.id }).bookshelfId, defaultShelf.id);
});

test("validated V3-shaped Book data preserves supported IDs and fields on the separate compatibility path", () => {
  const legacy = {
    ...bookInput, id: "ABCDEF00-ABCD-4ABC-8ABC-1234567890AB", pages: 290.5, progress: 10.25,
    classification: "Poetry", category: "Picked by V3 readers", isbn: "Free text", startDate: "", endDate: null,
    createdAt: "2026-12-14T09:00:00-07:00", updatedAt: "2026-12-14T17:00:00.00+0100",
  };
  const record = normalizeLegacyBook(legacy, 1);
  assert.equal(record.id, legacy.id);
  assert.equal(record.pages, 290.5);
  assert.equal(record.progress, 10.25);
  assert.equal(record.classification, "poetry");
  assert.equal(record.category, legacy.category);
  assert.equal(record.isbn, legacy.isbn);
  assert.equal(record.notes, "");
  assert.equal(record.startDate, null);
  assert.equal(record.createdAt, at);
  assert.equal(record.updatedAt, at);
  assert.throws(() => normalizeLegacyBook(legacy, 3), { code: "INVALID_FIELDS", field: "classification" });
  assert.throws(() => normalizeLegacyBook({ ...legacy, createdAt: "2026-02-30T00:00:00Z" }, 1));
  assert.throws(() => normalizeLegacyBook({ ...legacy, createdAt: "2026-12-14T00:00:00Z\n" }, 1));
  assert.throws(() => validateBookRecord({ ...record, updatedAt: "2026-12-13T16:00:00.000Z" }));
  const library = domain({ books: [record] });
  const expected = { ...revision, expectedEntityRevision: 0 };
  const revised = library.updateBook(record.id, { ...expected, notes: "Revisited" });
  assert.equal(revised.pages, record.pages);
  assert.equal(revised.progress, record.progress);
  assert.equal(library.moveBook(record.id, { ...expected, bookshelfId: defaultShelf.id }).id, record.id);
  assert.throws(() => library.updateBook(record.id, { ...expected, pages: 291.25 }), { code: "INVALID_FIELDS" });
});

test("seeded properties cover Unicode name collisions and canonical membership", () => {
  let state = 0x015cafe;
  function next() {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state;
  }
  const labels = ["Café", "Ångström", "Crème", "Bücher", "Äventyr", "École", "Ōsaka", "Česká"];
  for (let index = 0; index < 128; index += 1) {
    const name = `${labels[(next() >>> 16) % labels.length]} ${index}`;
    const randomShelf = { ...otherShelf, id: id(500 + index), name };
    const library = domain({ bookshelves: [defaultShelf, otherShelf, randomShelf] });
    const alias = `\u2003${name.toUpperCase().normalize("NFD")} `;
    assert.equal(bookshelfNameKey(name), bookshelfNameKey(alias));
    assert.throws(() => library.createBookshelf({ expectedGeneration: generation, name: alias }), { code: "DUPLICATE_NAME" });
    const move = library.moveBook(book.id, { ...revision, bookshelfId: randomShelf.id });
    assert.equal(move.bookshelfId, randomShelf.id);
    assert.doesNotThrow(() => domain({ books: [move], bookshelves: [defaultShelf, randomShelf] }));
    assert.throws(() => domain({ books: [move], bookshelves: [defaultShelf] }), { code: "NOT_FOUND" });
    const badValues = [null, true, [], {}, Number.NaN, `${next()}`];
    assert.throws(() => library.createBook({ ...createFields, pages: badValues[(next() >>> 16) % badValues.length] }));
  }
});
