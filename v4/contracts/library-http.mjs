export const LIBRARY_PATH = "/api/v1/library";
export const BOOKS_PATH = "/api/v1/books";
const BOOK_PATH = BOOKS_PATH + "/{bookId}";

export const LIBRARY_ROUTES = Object.freeze({
  Load: `GET ${LIBRARY_PATH}`,
  Initialize: `PUT ${LIBRARY_PATH}`,
  ListBooks: `GET ${BOOKS_PATH}`,
  CreateBook: `POST ${BOOKS_PATH}`,
  GetBook: `GET ${BOOK_PATH}`,
  UpdateBook: `PATCH ${BOOK_PATH}`,
  DeleteBook: `DELETE ${BOOK_PATH}`,
});
