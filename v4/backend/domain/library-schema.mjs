import {
  assertLibraryRevision, assertLibraryTimestamp, validateLibraryResourceId,
} from "../../contracts/library-persistence.mjs";

export const LIBRARY_LIMITS = Object.freeze({
  commandBytes: 16_384,
  titleBytes: 512,
  authorBytes: 512,
  notesBytes: 8_192,
  isbnBytes: 64,
  categoryBytes: 128,
  shelfNameBytes: 128,
  pages: 100_000,
  books: 2_000,
  bookshelves: 200,
  inPlaceShelfReassignments: 96,
});

const STATUSES = new Set(["currently-reading", "not-started", "on-hold", "completed", "dnf"]);
const CLASSIFICATIONS = new Set(["", "fiction", "non-fiction", "poetry"]);
export const BOOK_FIELDS = Object.freeze([
  "title", "author", "pages", "progress", "startDate", "endDate", "isbn", "notes",
  "classification", "category", "status", "bookshelfId",
]);
const METADATA = ["id", "entityRevision", "createdAt", "updatedAt"];
const BOOK_RECORD_FIELDS = [...BOOK_FIELDS, ...METADATA];
const SHELF_RECORD_FIELDS = ["name", "isDefault", ...METADATA];

export class LibraryDomainError extends Error {
  constructor(code, message, field) {
    super(message);
    this.name = "LibraryDomainError";
    this.code = code;
    if (field !== undefined) this.field = field;
  }
}

function invalid(field) {
  throw new LibraryDomainError("INVALID_FIELDS", `Invalid library field: ${field}.`, field);
}

function overLimit() {
  throw new LibraryDomainError("LIMIT_EXCEEDED", "Library command exceeds its size limit.");
}

function flatFields(input, allowed, command = false) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) invalid("object");
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) invalid("object");
  const keys = Reflect.ownKeys(input);
  if (keys.length > allowed.length) invalid("fields");

  const fields = Object.create(null);
  let textBytes = 0;
  for (const key of keys) {
    if (!allowed.includes(key)) invalid("fields");
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) invalid(key);
    const { value } = descriptor;
    if (value !== null && typeof value !== "string" && typeof value !== "boolean"
      && !Number.isFinite(value)) invalid(key);
    if (command && typeof value === "string") {
      if (value.length > LIBRARY_LIMITS.commandBytes) overLimit();
      textBytes += Buffer.byteLength(value);
      if (textBytes > LIBRARY_LIMITS.commandBytes) overLimit();
    }
    fields[key] = value;
  }
  if (command && Buffer.byteLength(JSON.stringify(fields)) > LIBRARY_LIMITS.commandBytes) overLimit();
  return fields;
}

export function readLibraryCommand(input, allowed) {
  return flatFields(input, allowed, true);
}

// Apply the wire-size limit before decoding. The specific command still validates the decoded fields.
export function decodeLibraryCommandJson(body) {
  if (typeof body !== "string") invalid("body");
  if (body.length > LIBRARY_LIMITS.commandBytes || Buffer.byteLength(body) > LIBRARY_LIMITS.commandBytes) overLimit();
  try {
    return JSON.parse(body);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return invalid("body");
  }
}

function boundedText(value, field, maxBytes, { nonblank = false } = {}) {
  if (typeof value !== "string" || value.length > maxBytes || Buffer.byteLength(value) > maxBytes
    || !value.isWellFormed() || (nonblank && !value.trim())) invalid(field);
  return value;
}

export function bookshelfName(value) {
  return boundedText(value, "name", LIBRARY_LIMITS.shelfNameBytes, { nonblank: true }).trim();
}

export function bookshelfNameKey(value) {
  let key = "";
  for (const character of bookshelfName(value).normalize("NFC")) {
    const lower = character.toLowerCase();
    // The long-s and ordinary st ligatures fold together. Their uppercase form expands to ST.
    const candidate = character === "\uFB05" ? "\uFB06" : character.toUpperCase().toLowerCase();
    // Unicode simple case folding covers equivalent forms left distinct by lowercasing alone.
    // Check the candidate to avoid conflating characters such as I and dotless ı.
    const equivalent = candidate === lower || new RegExp(`^${RegExp.escape(character)}$`, "iu").test(candidate);
    key += equivalent ? candidate : lower;
  }
  return key.normalize("NFC");
}

function dateOnly(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length !== 10 || !/^\d{4}-\d\d-\d\d$/.test(value)
    || value.startsWith("0000")) invalid(field);
  const instant = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(instant.getTime()) || instant.toISOString().slice(0, 10) !== value) invalid(field);
  return value;
}

function pageCount(value, field, allowHistoricalPageCounts) {
  const validNumber = allowHistoricalPageCounts ? Number.isFinite : Number.isSafeInteger;
  if (!validNumber(value) || value < 0 || (field === "pages" && value === 0) || value > LIBRARY_LIMITS.pages) invalid(field);
  return value;
}

const bookFieldReaders = Object.freeze({
  title: value => boundedText(value, "title", LIBRARY_LIMITS.titleBytes, { nonblank: true }),
  author: value => boundedText(value, "author", LIBRARY_LIMITS.authorBytes, { nonblank: true }),
  pages: (value, historical) => pageCount(value, "pages", historical),
  progress: (value, historical) => pageCount(value, "progress", historical),
  status(value) {
    if (!STATUSES.has(value)) invalid("status");
    return value;
  },
  classification(value = "") {
    if (!CLASSIFICATIONS.has(value)) invalid("classification");
    return value;
  },
  isbn: (value = "") => boundedText(value, "isbn", LIBRARY_LIMITS.isbnBytes),
  notes: (value = "") => boundedText(value, "notes", LIBRARY_LIMITS.notesBytes),
  category: (value = "") => boundedText(value, "category", LIBRARY_LIMITS.categoryBytes),
  startDate: value => dateOnly(value, "startDate"),
  endDate: value => dateOnly(value, "endDate"),
  bookshelfId: value => validateLibraryResourceId(value, "bookshelf ID"),
});

export function bookFields(input, { allowHistoricalPageCounts = false, partial = false } = {}) {
  const fields = {};
  for (const field of BOOK_FIELDS) {
    if (!partial || Object.hasOwn(input, field)) fields[field] = bookFieldReaders[field](input[field], allowHistoricalPageCounts);
  }
  if (fields.progress > fields.pages) invalid("progress");
  return fields;
}

function metadata({ id, entityRevision, createdAt, updatedAt }) {
  validateLibraryResourceId(id);
  assertLibraryRevision(entityRevision);
  assertLibraryTimestamp(createdAt);
  assertLibraryTimestamp(updatedAt);
  if (updatedAt < createdAt) invalid("updatedAt");
  return { id, entityRevision, createdAt, updatedAt };
}

export function validateBookRecord(input) {
  const fields = flatFields(input, BOOK_RECORD_FIELDS);
  return Object.freeze({ ...metadata(fields), ...bookFields(fields, { allowHistoricalPageCounts: true }) });
}

export function validateBookshelfRecord(input) {
  const fields = flatFields(input, SHELF_RECORD_FIELDS);
  if (typeof fields.isDefault !== "boolean") invalid("isDefault");
  return Object.freeze({ ...metadata(fields), name: bookshelfName(fields.name), isDefault: fields.isDefault });
}

function legacyInstant(value, field) {
  if (typeof value !== "string" || value.length > 40) invalid(field);
  const match = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/.exec(value);
  if (!match || match[0] !== value) invalid(field);
  dateOnly(match[1], field);
  const time = new Date(value);
  if (!Number.isFinite(time.getTime())) invalid(field);
  return time.toISOString();
}

// For future import callers after version-specific membership conversion. No online command uses this path.
export function normalizeLegacyBook(input, schemaVersion) {
  if (![1, 2, 3].includes(schemaVersion)) invalid("schemaVersion");
  const fields = flatFields(input, [...BOOK_FIELDS, "id", "createdAt", "updatedAt"]);
  if (schemaVersion === 1 && fields.classification === "Poetry") fields.classification = "poetry";
  if (fields.startDate === "") fields.startDate = null;
  if (fields.endDate === "") fields.endDate = null;
  fields.createdAt = legacyInstant(fields.createdAt, "createdAt");
  fields.updatedAt = legacyInstant(fields.updatedAt, "updatedAt");
  return validateBookRecord({ ...fields, entityRevision: 0 });
}
