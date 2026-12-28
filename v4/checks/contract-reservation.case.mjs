import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const contractDirectory = path.resolve(testDirectory, "../contracts");

test("only approved V4 contracts occupy the reserved contract area", async () => {
  const entries = await readdir(contractDirectory);
  assert.deepEqual(entries.sort(), [
    ".gitkeep", "api.openapi.json", "cognito-login.mjs", "identity-session.mjs", "library-http.mjs",
    "library-persistence.mjs", "oauth.mjs", "oauth.openapi.json",
  ]);
});
