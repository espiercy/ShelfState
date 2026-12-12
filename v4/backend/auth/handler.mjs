import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { createIdentityAccountRepository } from "../persistence/identity-account-repository.mjs";
import { createSessionAuthRepository } from "../persistence/session-auth-repository.mjs";
import { createAccountProvisioner } from "./account-provisioning.mjs";
import { createApplicationSessions } from "./application-session.mjs";
import { createCognitoOAuth } from "./cognito-oauth.mjs";
import { createOAuthHandlers, oauthUnavailable } from "./oauth-handlers.mjs";

const commands = Object.freeze({
  DeleteItem: DeleteCommand, GetItem: GetCommand, PutItem: PutCommand, UpdateItem: UpdateCommand, TransactWriteItems: TransactWriteCommand,
});
let runtime;

export async function handler(event) {
  try {
    if (!runtime) {
      const provider = createCognitoOAuth({
        userPoolId: process.env.SHELFSTATE_COGNITO_USER_POOL_ID,
        clientId: process.env.SHELFSTATE_COGNITO_CLIENT_ID,
        managedLoginPrefix: process.env.SHELFSTATE_COGNITO_MANAGED_LOGIN_PREFIX,
      });
      const sessionAuthTable = process.env.SHELFSTATE_SESSION_AUTH_TABLE;
      const identityAccountTable = process.env.SHELFSTATE_IDENTITY_ACCOUNT_TABLE;
      if (sessionAuthTable !== "shelfstate-v4-dev-session-auth" || identityAccountTable !== "shelfstate-v4-dev-identity-account") {
        throw new TypeError("Explicit development authentication tables are required.");
      }
      const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-west-2" }));
      const execute = (operation, input) => client.send(new commands[operation](input));
      const authTransactions = createSessionAuthRepository({ execute, tableName: sessionAuthTable });
      const accounts = createIdentityAccountRepository({ execute, tableName: identityAccountTable });
      runtime = createOAuthHandlers({
        authTransactions,
        applicationSessions: createApplicationSessions({ sessions: authTransactions, accounts, provider }),
        provider,
        resolveAccount: createAccountProvisioner({ repository: accounts, issuer: provider.issuer }),
      });
    }
    return await runtime.handler(event);
  } catch {
    // Do not log errors from SDKs or request data. They can contain secrets.
    return oauthUnavailable(event);
  }
}
