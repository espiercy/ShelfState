import { randomUUID } from "node:crypto";
import { createBook } from "../application/create-book.mjs";
import { createBookshelf } from "../application/create-bookshelf.mjs";
import { deleteBook } from "../application/delete-book.mjs";
import { deleteBookshelf } from "../application/delete-bookshelf.mjs";
import { renameBookshelf } from "../application/rename-bookshelf.mjs";
import { updateBook } from "../application/update-book.mjs";
import { decodeLibraryCommandJson, LIBRARY_LIMITS, LibraryDomainError } from "../domain/library-schema.mjs";
import { LibraryReadError } from "../persistence/library-repository.mjs";
import { PersistenceConflictError } from "../persistence/identity-account-repository.mjs";
import { validateLibraryResourceId } from "../../contracts/library-persistence.mjs";
import { BOOKS_PATH, BOOKSHELVES_PATH, LIBRARY_ROUTES } from "../../contracts/library-http.mjs";
import { APPLICATION_ORIGIN, CSRF_HEADER, SESSION_COOKIE } from "../../contracts/oauth.mjs";
import { readOpaqueCookie, response } from "./api-gateway.mjs";

const routes = new Set(Object.values(LIBRARY_ROUTES));
const errors = Object.freeze({
  INVALID_REQUEST: [400, "Request is invalid."],
  INVALID_CURSOR: [400, "Continuation is invalid."],
  AUTH_REQUIRED: [401, "Authentication required."],
  REQUEST_FORBIDDEN: [403, "Request forbidden."],
  RESOURCE_NOT_FOUND: [404, "Resource not found."],
  STALE_GENERATION: [409, "The active library has changed."],
  STALE_ENTITY_REVISION: [409, "The resource has changed."],
  STALE_LIBRARY_REVISION: [409, "The library snapshot has changed."],
  BOOKSHELF_NAME_CONFLICT: [409, "That bookshelf name is already in use."],
  DEFAULT_BOOKSHELF_PROTECTED: [409, "The default bookshelf is protected."],
  IDEMPOTENCY_CONFLICT: [409, "The idempotency key was already used for a different request."],
  LIBRARY_BUSY: [409, "A library operation is in progress."],
  LIBRARY_NOT_INITIALIZED: [409, "Initialize the library first."],
  LIBRARY_LIMIT_REACHED: [409, "The library size limit has been reached."],
  LIBRARY_UPDATE_REQUIRED: [409, "The library must be updated before continuing."],
  STRUCTURAL_OPERATION_UNAVAILABLE: [409, "This change requires asynchronous processing that is not available yet."],
  UNSUPPORTED_MEDIA_TYPE: [415, "Send an application/json request."],
  RATE_LIMITED: [429, "Too many requests."],
  SERVICE_UNAVAILABLE: [503, "Service temporarily unavailable."],
});

function errorResponse(code, requestId, retryAfter) {
  const [statusCode, message] = errors[code];
  return response(statusCode, { requestId, retryAfter, json: { code, message, correlationId: requestId } });
}

export function libraryUnavailable(requestId = randomUUID()) {
  return errorResponse("SERVICE_UNAVAILABLE", requestId);
}

function invalidRequest() {
  throw new LibraryDomainError("INVALID_REQUEST", "Request is invalid.");
}

function readQuery(event, allowed) {
  const raw = event.rawQueryString ?? "";
  if (typeof raw !== "string" || raw.length > 4096) invalidRequest();
  const input = {};
  for (const [key, value] of new URLSearchParams(raw)) {
    if (!allowed.includes(key) || Object.hasOwn(input, key)) invalidRequest();
    input[key] = value;
  }
  return input;
}

function decimal(value) {
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) invalidRequest();
  const number = Number(value);
  if (!Number.isSafeInteger(number)) invalidRequest();
  return number;
}

function requireNoBody(event) {
  if (event.body !== undefined && event.body !== null && event.body !== "") invalidRequest();
}

function readJson(event) {
  const type = event.headers?.["content-type"];
  if (typeof type !== "string" || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(type)
    || (event.headers?.["content-encoding"] !== undefined && event.headers["content-encoding"] !== "identity")) {
    throw new LibraryDomainError("UNSUPPORTED_MEDIA_TYPE", "Send an application/json request.");
  }
  let body = event.body;
  if (typeof body !== "string" || !body.isWellFormed()) invalidRequest();
  if (event.isBase64Encoded) {
    if (body.length > 4 * Math.ceil(LIBRARY_LIMITS.commandBytes / 3)) invalidRequest();
    const bytes = Buffer.from(body, "base64");
    if (bytes.length > LIBRARY_LIMITS.commandBytes || bytes.toString("base64") !== body) invalidRequest();
    try {
      body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      invalidRequest();
    }
  }
  try {
    return decodeLibraryCommandJson(body);
  } catch (error) {
    if (error instanceof LibraryDomainError) invalidRequest();
    throw error;
  }
}

function getRoute(event) {
  const method = event?.requestContext?.http?.method;
  const path = event?.rawPath;
  if (event?.version !== "2.0" || typeof path !== "string" || path.length > 256) return {};
  let bookId;
  let bookshelfId;
  let route = `${method} ${path}`;
  if (path.startsWith(BOOKS_PATH + "/")) {
    const segment = path.slice(BOOKS_PATH.length + 1);
    if (segment && !segment.includes("/")) {
      bookId = segment;
      route = `${method} ${BOOKS_PATH}/{bookId}`;
    }
  } else if (path.startsWith(BOOKSHELVES_PATH + "/")) {
    const rest = path.slice(BOOKSHELVES_PATH.length + 1);
    if (rest.endsWith("/delete")) {
      const segment = rest.slice(0, -"/delete".length);
      if (segment && !segment.includes("/")) {
        bookshelfId = segment;
        route = `${method} ${BOOKSHELVES_PATH}/{bookshelfId}/delete`;
      }
    } else if (rest && !rest.includes("/")) {
      bookshelfId = rest;
      route = `${method} ${BOOKSHELVES_PATH}/{bookshelfId}`;
    }
  }
  return routes.has(route) ? { route, bookId, bookshelfId, mutation: method !== "GET" } : {};
}

function translateError(error, route, requestId) {
  if (error instanceof LibraryDomainError || error instanceof LibraryReadError) {
    const { code } = error;
    if (code === "LIBRARY_NOT_INITIALIZED"
      && (route === LIBRARY_ROUTES.GetBook || route === LIBRARY_ROUTES.GetBookshelf)) {
      return errorResponse("RESOURCE_NOT_FOUND", requestId);
    }
    if (Object.hasOwn(errors, code)) return errorResponse(code, requestId);
  }
  if (error instanceof PersistenceConflictError) return errorResponse("LIBRARY_BUSY", requestId);
  if (["ThrottlingException", "ProvisionedThroughputExceededException", "RequestLimitExceeded"].includes(error?.name)) {
    return errorResponse("RATE_LIMITED", requestId);
  }
  return libraryUnavailable(requestId);
}

export function createLibraryHandler({ library, applicationSessions }) {
  async function dispatch({ event, route, bookId, bookshelfId, principal, requestId }) {
    const build = event.headers?.["x-shelfstate-client-build"];
    if (build !== undefined && (typeof build !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/.test(build))) invalidRequest();
    if (route === LIBRARY_ROUTES.Load || route === LIBRARY_ROUTES.ListBooks || route === LIBRARY_ROUTES.ListBookshelves) {
      requireNoBody(event);
      const query = readQuery(event, ["limit", "cursor"]);
      if (query.limit !== undefined) query.limit = decimal(query.limit);
      const collection = route === LIBRARY_ROUTES.Load ? "library"
        : route === LIBRARY_ROUTES.ListBooks ? "books" : "bookshelves";
      const json = await library.readLibraryPage(principal, { ...query, collection });
      return response(200, { requestId, json });
    }
    if (route === LIBRARY_ROUTES.DeleteBook) {
      requireNoBody(event);
      const input = readQuery(event, ["expectedGeneration", "expectedEntityRevision"]);
      input.expectedEntityRevision = decimal(input.expectedEntityRevision);
      await deleteBook({ library, principal, bookId, input });
      return response(204, { requestId });
    }

    readQuery(event, []);
    if (route === LIBRARY_ROUTES.CreateBook) {
      const outcome = await createBook({ library, principal, input: readJson(event), idempotencyKey: event.headers?.["idempotency-key"] });
      if (outcome.outcome === "IN_PROGRESS") return errorResponse("LIBRARY_BUSY", requestId, outcome.retryAfterSeconds);
      return response(201, { requestId, json: outcome, location: BOOKS_PATH + "/" + outcome.item.id });
    }
    if (route === LIBRARY_ROUTES.UpdateBook) {
      const json = await updateBook({ library, principal, bookId, input: readJson(event) });
      return response(200, { requestId, json });
    }
    if (route === LIBRARY_ROUTES.CreateBookshelf) {
      const outcome = await createBookshelf({ library, principal, input: readJson(event), idempotencyKey: event.headers?.["idempotency-key"] });
      if (outcome.outcome === "IN_PROGRESS") return errorResponse("LIBRARY_BUSY", requestId, outcome.retryAfterSeconds);
      return response(201, { requestId, json: outcome, location: BOOKSHELVES_PATH + "/" + outcome.item.id });
    }
    if (route === LIBRARY_ROUTES.RenameBookshelf) {
      const json = await renameBookshelf({ library, principal, bookshelfId, input: readJson(event) });
      return response(200, { requestId, json });
    }
    if (route === LIBRARY_ROUTES.DeleteBookshelf) {
      const outcome = await deleteBookshelf({ library, principal, bookshelfId, input: readJson(event), idempotencyKey: event.headers?.["idempotency-key"] });
      if (outcome.outcome === "IN_PROGRESS") return errorResponse("LIBRARY_BUSY", requestId, outcome.retryAfterSeconds);
      return response(200, { requestId, json: outcome });
    }
    requireNoBody(event);
    if (route === LIBRARY_ROUTES.Initialize) {
      await library.initializeLibrary(principal);
      return response(204, { requestId });
    }
    if (route === LIBRARY_ROUTES.GetBookshelf) {
      try {
        validateLibraryResourceId(bookshelfId, "bookshelf ID");
      } catch {
        invalidRequest();
      }
      const json = await library.readCurrentBookshelf(principal, bookshelfId);
      return json ? response(200, { requestId, json }) : errorResponse("RESOURCE_NOT_FOUND", requestId);
    }
    try {
      validateLibraryResourceId(bookId, "book ID");
    } catch {
      invalidRequest();
    }
    const json = await library.readCurrentBook(principal, bookId);
    return json ? response(200, { requestId, json }) : errorResponse("RESOURCE_NOT_FOUND", requestId);
  }

  return async function handler(event, requestId = randomUUID()) {
    const { route, bookId, bookshelfId, mutation } = getRoute(event);
    if (!route) return errorResponse("RESOURCE_NOT_FOUND", requestId);
    if (mutation && event.headers?.origin !== APPLICATION_ORIGIN) return errorResponse("REQUEST_FORBIDDEN", requestId);
    const sessionIdentifier = readOpaqueCookie(event.cookies, SESSION_COOKIE);
    if (!sessionIdentifier) return errorResponse("AUTH_REQUIRED", requestId);

    const use = principal => dispatch({ event, route, bookId, bookshelfId, principal, requestId });
    try {
      if (!mutation) {
        return await applicationSessions.withAuthenticatedPrincipal(sessionIdentifier, use) ?? errorResponse("AUTH_REQUIRED", requestId);
      }
      const { failure, result } = await applicationSessions.withAuthenticatedMutation(
        { sessionIdentifier, csrfToken: event.headers?.[CSRF_HEADER] }, use,
      );
      if (failure) return errorResponse(failure === "forbidden" ? "REQUEST_FORBIDDEN" : "AUTH_REQUIRED", requestId);
      return result;
    } catch (error) {
      return translateError(error, route, requestId);
    }
  };
}
