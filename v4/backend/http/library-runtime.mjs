import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { createApplicationSessions } from "../auth/application-session.mjs";
import { createIdentityAccountRepository } from "../persistence/identity-account-repository.mjs";
import { createLibraryRepository } from "../persistence/library-repository.mjs";
import { createSessionAuthRepository } from "../persistence/session-auth-repository.mjs";
import { createLibraryHandler, libraryUnavailable } from "./library-handlers.mjs";

const commands = { GetItem: GetCommand, PutItem: PutCommand, Query: QueryCommand, TransactWriteItems: TransactWriteCommand };
const region = "us-west-2";

export async function createLibraryRuntime({ env, execute, readSecret }) {
  const {
    SHELFSTATE_IDENTITY_ACCOUNT_TABLE: accountTable,
    SHELFSTATE_SESSION_AUTH_TABLE: sessionTable,
    SHELFSTATE_LIBRARY_TABLE: libraryTable,
    SHELFSTATE_LIBRARY_CURSOR_SECRET_ARN: cursorSecret,
  } = env;
  if (accountTable !== "shelfstate-v4-dev-identity-account" || sessionTable !== "shelfstate-v4-dev-session-auth"
    || libraryTable !== "shelfstate-v4-dev-library"
    || typeof cursorSecret !== "string"
    || !/^arn:aws:secretsmanager:us-west-2:710058944513:secret:shelfstate-v4-dev-library-cursor-[A-Za-z0-9]{6}$/.test(cursorSecret)) {
    throw new TypeError("Explicit development Library runtime bindings are required.");
  }
  const key = await readSecret({ SecretId: cursorSecret, VersionStage: "AWSCURRENT" });
  if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) {
    throw new TypeError("Invalid Library cursor key.");
  }
  const library = createLibraryRepository({ execute, tableName: libraryTable, cursorKey: Buffer.from(key, "hex") });
  const accounts = createIdentityAccountRepository({ execute, tableName: accountTable });
  const sessions = createSessionAuthRepository({ execute, tableName: sessionTable });
  return createLibraryHandler({ library, applicationSessions: createApplicationSessions({ accounts, sessions }) });
}

let runtime;
export async function handler(event, context) {
  const requestId = context?.awsRequestId;
  try {
    if (!runtime) {
      const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
      const secrets = new SecretsManagerClient({ region });
      runtime = await createLibraryRuntime({
        env: process.env,
        execute: (operation, input) => dynamo.send(new commands[operation](input)),
        readSecret: async input => (await secrets.send(new GetSecretValueCommand(input))).SecretString,
      });
    }
    return await runtime(event, requestId);
  } catch {
    return libraryUnavailable(requestId);
  }
}
