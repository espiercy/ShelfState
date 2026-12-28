import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packageLambda } from "./package-auth-lambda.mjs";

const sources = [
  "backend/http/library-runtime.mjs", "backend/http/library-handlers.mjs", "backend/http/api-gateway.mjs",
  "backend/auth/application-session.mjs",
  "backend/application/book-mutation.mjs", "backend/application/create-book.mjs",
  "backend/application/update-book.mjs", "backend/application/delete-book.mjs",
  "backend/application/create-bookshelf.mjs", "backend/application/rename-bookshelf.mjs",
  "backend/application/delete-bookshelf.mjs",
  "backend/domain/idempotency.mjs", "backend/domain/library.mjs", "backend/domain/library-schema.mjs",
  "backend/persistence/identity-account-repository.mjs", "backend/persistence/session-auth-repository.mjs",
  "backend/persistence/library-repository.mjs", "backend/persistence/library-cursor.mjs",
  "contracts/library-http.mjs", "contracts/library-persistence.mjs", "contracts/oauth.mjs",
  "contracts/cognito-login.mjs", "contracts/identity-session.mjs",
];
const dependencies = ["@aws-sdk/client-dynamodb", "@aws-sdk/lib-dynamodb", "@aws-sdk/client-secrets-manager"];

export function packageLibraryLambda(destination) {
  return packageLambda(destination, sources, dependencies);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 3, "Pass the output ZIP path");
  console.log(JSON.stringify(packageLibraryLambda(process.argv[2])));
}
