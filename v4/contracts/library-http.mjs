export const LIBRARY_PATH = "/api/v1/library";
export const BOOKS_PATH = "/api/v1/books";
const BOOK_PATH = BOOKS_PATH + "/{bookId}";
export const BOOKSHELVES_PATH = "/api/v1/bookshelves";
const BOOKSHELF_PATH = BOOKSHELVES_PATH + "/{bookshelfId}";
const BOOKSHELF_DELETE_PATH = BOOKSHELF_PATH + "/delete";

export const WP020_LIBRARY_ROUTES = Object.freeze({
  Load: `GET ${LIBRARY_PATH}`,
  Initialize: `PUT ${LIBRARY_PATH}`,
  ListBooks: `GET ${BOOKS_PATH}`,
  CreateBook: `POST ${BOOKS_PATH}`,
  GetBook: `GET ${BOOK_PATH}`,
  UpdateBook: `PATCH ${BOOK_PATH}`,
  DeleteBook: `DELETE ${BOOK_PATH}`,
});

export const BOOKSHELF_ROUTES = Object.freeze({
  ListBookshelves: `GET ${BOOKSHELVES_PATH}`,
  CreateBookshelf: `POST ${BOOKSHELVES_PATH}`,
  GetBookshelf: `GET ${BOOKSHELF_PATH}`,
  RenameBookshelf: `PATCH ${BOOKSHELF_PATH}`,
  DeleteBookshelf: `POST ${BOOKSHELF_DELETE_PATH}`,
});

export const LIBRARY_ROUTES = Object.freeze({
  ...WP020_LIBRARY_ROUTES,
  ...BOOKSHELF_ROUTES,
});
