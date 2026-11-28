import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { createSessionAuthRepository } from "../persistence/session-auth-repository.mjs";
import { createCognitoOAuth } from "./cognito-oauth.mjs";
import { createOAuthHandlers, oauthUnavailable } from "./oauth-handlers.mjs";

const commands = Object.freeze({ GetItem: GetCommand, PutItem: PutCommand, UpdateItem: UpdateCommand });
let runtime;

export async function handler(event) {
  try {
    if (!runtime) {
      const provider = createCognitoOAuth({
        userPoolId: process.env.SHELFSTATE_COGNITO_USER_POOL_ID,
        clientId: process.env.SHELFSTATE_COGNITO_CLIENT_ID,
        managedLoginPrefix: process.env.SHELFSTATE_COGNITO_MANAGED_LOGIN_PREFIX,
      });
      const tableName = process.env.SHELFSTATE_SESSION_AUTH_TABLE;
      if (tableName !== "shelfstate-v4-dev-session-auth") {
        throw new TypeError("Explicit development session-auth table is required.");
      }
      const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-west-2" }));
      const authTransactions = createSessionAuthRepository({
        execute: (operation, input) => client.send(new commands[operation](input)),
        tableName,
      });
      runtime = createOAuthHandlers({ authTransactions, provider });
    }
    return await runtime.handler(event);
  } catch {
    // Do not log errors from SDKs or request data. They can contain secrets.
    return oauthUnavailable();
  }
}
