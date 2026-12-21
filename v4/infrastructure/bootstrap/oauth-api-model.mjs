import assert from "node:assert/strict";
import { digest, object } from "../../scripts/release/schema.mjs";
import { cognitoLoginDomainPrefix } from "./cognito-login-contract.mjs";
import { FAMILY_POLICY_DEFINITIONS } from "../lib/identity-session-model.mjs";
import { CURRENT_SESSION_PATH, GLOBAL_LOGOUT_PATH, LOGOUT_PATH, REAUTHENTICATE_PATH, SESSION_REFRESH_PATH } from "../../contracts/oauth.mjs";

export const AUTH_ACCOUNT = "710058944513";
export const AUTH_REGION = "us-west-2";
export const AUTH_NAME = "shelfstate-v4-dev-auth";
export const AUTH_TABLE = "shelfstate-v4-dev-session-auth";
export const AUTH_IDENTITY_TABLE = "shelfstate-v4-dev-identity-account";
export const ACCOUNT_PROVISIONING_PHASE = "account-provisioning";
export const SESSION_INTEGRATION_PHASE = "wp012-integration";
export const AUTH_SESSION_POLICY_NAME = "AuthSessionOperations";
export const AUTH_PROVISIONING_POLICY_NAME = "AuthAccountProvisioning";
export const AUTH_API_ID = "k5w1uhxlp4";
export const AUTH_STACK_ARN = `arn:aws:cloudformation:${AUTH_REGION}:${AUTH_ACCOUNT}:stack/shelfstate-v4-dev-library-api/da4ab2b0-d775-11f1-a24f-06fff293be0f`;
export const AUTH_WEST_BASELINE = Object.freeze([
  "07e866cd04012c1ff86d6a60f9ffc6ded95685550245316bd3d00de9a1ad96fe",
  "9349adc39734562a4a82a2dd11e3a7028674718275c354b1b093a50e5a6956cc",
]);
export const AUTH_WEST_STEADY = Object.freeze([
  "dfb039471226c2576a172ed9db284c92a58afc4abd8a7e875d4ebb51685693f7",
  "4d3c92abc94c2e0928406f100e76b1825022f8945ca0edf5167e7dd08e3fff42",
]);
export const AUTH_ASSET_BUCKET = `cdk-hnb659fds-assets-${AUTH_ACCOUNT}-${AUTH_REGION}`;
export const AUTH_BOUNDARY_ARN = `arn:aws:iam::${AUTH_ACCOUNT}:policy/ShelfStateV4DevAuthBoundary`;
export const AUTH_DATA_POLICY_ARN = `arn:aws:iam::${AUTH_ACCOUNT}:policy/${AUTH_NAME}-transaction-persistence`;
export const AUTH_ROLE_ARN = `arn:aws:iam::${AUTH_ACCOUNT}:role/${AUTH_NAME}`;
export const AUTH_FUNCTION_ARN = `arn:aws:lambda:${AUTH_REGION}:${AUTH_ACCOUNT}:function:${AUTH_NAME}`;
export const AUTH_LOG_NAME = `/aws/lambda/${AUTH_NAME}`;
export const AUTH_LOG_ARN = `arn:aws:logs:${AUTH_REGION}:${AUTH_ACCOUNT}:log-group:${AUTH_LOG_NAME}`;
export const AUTH_TIMEOUT = 15;
export const AUTH_PATHS = Object.freeze({ Login: "/api/v1/auth/login", Callback: "/api/v1/auth/callback" });
export const AUTH_SESSION_ROUTES = Object.freeze({
  CurrentSession: `GET ${CURRENT_SESSION_PATH}`,
  Logout: `POST ${LOGOUT_PATH}`,
  GlobalLogout: `POST ${GLOBAL_LOGOUT_PATH}`,
  SessionRefresh: `POST ${SESSION_REFRESH_PATH}`,
  Reauthenticate: `POST ${REAUTHENTICATE_PATH}`,
});
export const AUTH_ENV = Object.freeze({
  SHELFSTATE_COGNITO_USER_POOL_ID: "us-west-2_CE9uHxYds",
  SHELFSTATE_COGNITO_CLIENT_ID: "36kg1h1ervlsrqp0pt6silfduu",
  SHELFSTATE_COGNITO_MANAGED_LOGIN_PREFIX: cognitoLoginDomainPrefix(AUTH_ACCOUNT),
  SHELFSTATE_SESSION_AUTH_TABLE: AUTH_TABLE,
});
export const AUTH_PROVISIONING_ENV = Object.freeze({ ...AUTH_ENV, SHELFSTATE_IDENTITY_ACCOUNT_TABLE: AUTH_IDENTITY_TABLE });

export function oauthCode(asset, phase = "oauth-api") {
  assert.ok(["oauth-api", ACCOUNT_PROVISIONING_PHASE, SESSION_INTEGRATION_PHASE].includes(phase), "Expected a development auth phase");
  object(asset, ["sha256", "versionId"], "Version-pinned auth ZIP");
  digest(asset.sha256);
  // Some S3 version IDs use base64 punctuation.
  assert.match(asset.versionId, /^[A-Za-z0-9./_+=-]{1,1024}$/);
  assert.notEqual(asset.versionId, "null", "S3 object versioning required");
  const packagePrefix = { "oauth-api": "wp010", [ACCOUNT_PROVISIONING_PHASE]: "wp011", [SESSION_INTEGRATION_PHASE]: "wp012" }[phase];
  return { S3Bucket: AUTH_ASSET_BUCKET, S3Key: `${packagePrefix}/${asset.sha256}.zip`, S3ObjectVersion: asset.versionId };
}

const authFamily = FAMILY_POLICY_DEFINITIONS.find(definition => definition.family === "auth-transaction");
const tableArn = `arn:aws:dynamodb:${AUTH_REGION}:${AUTH_ACCOUNT}:table/${AUTH_TABLE}`;
const leadingKeys = "dynamodb:LeadingKeys";
const key = `${authFamily.keyPrefix}*`;
const dataScope = { Action: [...authFamily.actions], Resource: tableArn };
const dataConditions = { "ForAllValues:StringLike": { [leadingKeys]: key }, Null: { [leadingKeys]: "false" } };
const identityTableArn = `arn:aws:dynamodb:${AUTH_REGION}:${AUTH_ACCOUNT}:table/${AUTH_IDENTITY_TABLE}`;
const enclosingOperation = "dynamodb:EnclosingOperation";
const transactionWrite = "TransactWriteItems";
const accountWriteKeys = ["ACCOUNT#*", "IDENTITY#*"];
const sessionKey = "SESSION#*";
const accountKey = "ACCOUNT#*";
const attributes = "dynamodb:Attributes";
const returnValues = "dynamodb:ReturnValues";
// DynamoDB includes conditional-expression attributes in this context.
const accountVersionAttributes = ["pk", "itemType", "userId", "status", "sessionVersion"];
const invitationWriteKey = "INVITATION#*";
const identityOperations = [
  { action: "dynamodb:GetItem", keys: [...accountWriteKeys, invitationWriteKey] },
  { action: "dynamodb:PutItem", keys: accountWriteKeys, transactional: true },
  { action: "dynamodb:UpdateItem", keys: invitationWriteKey, transactional: true },
];
const logScope = { Action: ["logs:CreateLogStream", "logs:PutLogEvents"], Resource: `${AUTH_LOG_ARN}:log-stream:*` };
export const LAMBDA_ENVIRONMENT_KEY = `arn:aws:kms:${AUTH_REGION}:${AUTH_ACCOUNT}:key/733c67fd-8f34-489d-8927-909986e76955`;
export const IDENTITY_SESSION_TABLE_KEY = `arn:aws:kms:${AUTH_REGION}:${AUTH_ACCOUNT}:key/bb9ab842-cdc6-41d7-97e0-cd108b8d14fd`;
const environmentDecrypt = {
  Action: "kms:Decrypt",
  Resource: LAMBDA_ENVIRONMENT_KEY,
};
const environmentContext = { "kms:EncryptionContext:aws:lambda:FunctionArn": AUTH_FUNCTION_ARN };
const transactionTableDecrypt = {
  Action: "kms:Decrypt",
  Resource: IDENTITY_SESSION_TABLE_KEY,
};
const transactionTableDecryptConditions = {
  "kms:ViaService": `dynamodb.${AUTH_REGION}.amazonaws.com`,
  "kms:EncryptionContext:aws:dynamodb:tableName": AUTH_TABLE,
  "kms:EncryptionContext:aws:dynamodb:subscriberId": AUTH_ACCOUNT,
};

export function oauthLogWrites() {
  return { Version: "2012-10-17", Statement: [{ Effect: "Allow", ...structuredClone(logScope) }] };
}

export function oauthTransactionPolicy() {
  return { Version: "2012-10-17", Statement: [{ Effect: "Allow", ...structuredClone(dataScope),
    Condition: { "ForAllValues:StringLike": { [leadingKeys]: [key] } } }] };
}

export function oauthAccountProvisioningPolicy() {
  return { Version: "2012-10-17", Statement: identityOperations.map(({ action, keys, transactional }) => ({
    Effect: "Allow", Action: action, Resource: identityTableArn,
    Condition: {
      "ForAllValues:StringLike": { [leadingKeys]: structuredClone(keys) },
      Null: { [leadingKeys]: "false" },
      ...(transactional && { StringEquals: { [enclosingOperation]: transactionWrite } }),
    },
  })) };
}

const sessionActions = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem"];

export function oauthSessionPolicy() {
  return { Version: "2012-10-17", Statement: [
    { Effect: "Allow", Action: [...sessionActions], Resource: tableArn,
      Condition: { "ForAllValues:StringLike": { [leadingKeys]: sessionKey }, Null: { [leadingKeys]: "false" } } },
    { Effect: "Allow", Action: "dynamodb:UpdateItem", Resource: identityTableArn,
      Condition: {
        "ForAllValues:StringLike": { [leadingKeys]: accountKey },
        "ForAllValues:StringEquals": { [attributes]: [...accountVersionAttributes] },
        Null: { [leadingKeys]: "false", [attributes]: "false" },
        StringNotEquals: { [enclosingOperation]: transactionWrite },
        StringEqualsIfExists: { [returnValues]: "NONE" },
      } },
  ] };
}

export function oauthSessionRuntimeBoundary() {
  const dynamoActions = [...new Set([...dataScope.Action, ...sessionActions])];
  const tables = [tableArn, identityTableArn];
  const deny = (Action, Resource, Condition) => ({ Effect: "Deny", Action, Resource, ...(Condition && { Condition }) });
  const denyKeys = (action, table, keys) => deny(action, table, { "ForAnyValue:StringNotLike": { [leadingKeys]: keys } });
  const update = "dynamodb:UpdateItem";
  const accountUpdate = { "ForAnyValue:StringLike": { [leadingKeys]: accountKey } };
  const policy = { Version: "2012-10-17", Statement: [
    { Effect: "Allow", Action: dynamoActions, Resource: tables },
    ...oauthLogWrites().Statement,
    { Effect: "Deny", NotAction: [...dynamoActions, ...logScope.Action, environmentDecrypt.Action], Resource: "*" },
    { Effect: "Deny", Action: "dynamodb:*", NotResource: tables },
    { Effect: "Deny", Action: [...logScope.Action], NotResource: logScope.Resource },
    deny("dynamodb:*", "*", { Null: { [leadingKeys]: "true" } }),
    denyKeys(["dynamodb:GetItem", "dynamodb:PutItem"], tableArn, [key, sessionKey]),
    denyKeys(update, tableArn, key),
    denyKeys("dynamodb:DeleteItem", "*", sessionKey),
    deny("dynamodb:DeleteItem", identityTableArn),
    denyKeys("dynamodb:GetItem", identityTableArn, [...accountWriteKeys, invitationWriteKey]),
    denyKeys("dynamodb:PutItem", identityTableArn, [...accountWriteKeys]),
    denyKeys(update, identityTableArn, [accountKey, invitationWriteKey]),
    deny("dynamodb:PutItem", identityTableArn, { StringNotEquals: { [enclosingOperation]: transactionWrite } }),
    deny(update, "*", { "ForAnyValue:StringLike": { [leadingKeys]: invitationWriteKey },
      StringNotEquals: { [enclosingOperation]: transactionWrite } }),
    deny(update, "*", { ...accountUpdate, StringEquals: { [enclosingOperation]: transactionWrite } }),
    deny(update, "*", { ...accountUpdate, Null: { [attributes]: "true" } }),
    deny(update, "*", { ...accountUpdate, "ForAnyValue:StringNotEquals": { [attributes]: [...accountVersionAttributes] } }),
    deny(update, "*", { ...accountUpdate, Null: { [returnValues]: "false" }, StringNotEquals: { [returnValues]: "NONE" } }),
    ...oauthRuntimeBoundary().Statement.filter(statement => statement.Action === "kms:Decrypt"),
  ] };
  const size = JSON.stringify(policy).length;
  assert.ok(size <= 6144, `WP-012 runtime boundary exceeds the IAM managed-policy size limit (${size})`);
  return policy;
}

// Separately owned, like the WP-007 runtime boundary. The explicit denies
// also constrain grants made directly to role sessions by resource policies.
export function oauthRuntimeBoundary({ identityAccount = true } = {}) {
  const dynamoContext = {
    ...transactionTableDecryptConditions,
    ...(identityAccount && { "kms:EncryptionContext:aws:dynamodb:tableName": [AUTH_TABLE, AUTH_IDENTITY_TABLE] }),
  };
  return { Version: "2012-10-17", Statement: [
    { Effect: "Allow", ...structuredClone(dataScope), Condition: structuredClone(dataConditions) },
    ...oauthLogWrites().Statement,
    { Effect: "Deny", NotAction: [...dataScope.Action, ...logScope.Action, environmentDecrypt.Action], Resource: "*" },
    { Effect: "Deny", Action: [...dataScope.Action], NotResource: identityAccount ? [dataScope.Resource, identityTableArn] : dataScope.Resource },
    { Effect: "Deny", Action: [...logScope.Action], NotResource: logScope.Resource },
    { Effect: "Deny", ...structuredClone(dataScope), Condition: { Null: { [leadingKeys]: "true" } } },
    { Effect: "Deny", ...structuredClone(dataScope), Condition: { "ForAnyValue:StringNotLike": { [leadingKeys]: key } } },
    ...(identityAccount ? [
      ...oauthAccountProvisioningPolicy().Statement,
      { Effect: "Deny", Action: [...dataScope.Action], Resource: identityTableArn, Condition: { Null: { [leadingKeys]: "true" } } },
      ...identityOperations.map(({ action, keys }) => ({
        Effect: "Deny", Action: action, Resource: identityTableArn,
        Condition: { "ForAnyValue:StringNotLike": { [leadingKeys]: structuredClone(keys) } },
      })),
      { Effect: "Deny", Action: identityOperations.filter(({ transactional }) => transactional).map(({ action }) => action),
        Resource: identityTableArn, Condition: { StringNotEquals: { [enclosingOperation]: transactionWrite } } },
    ] : []),
    // The AWS-managed key policies grant these decrypts. Bound each to its own
    // key and request context, including DynamoDB's forward access session.
    { Effect: "Allow", ...environmentDecrypt, Condition: { StringEquals: { ...environmentContext } } },
    { Effect: "Allow", ...transactionTableDecrypt, Condition: { StringEquals: structuredClone(dynamoContext) } },
    { Effect: "Deny", Action: "kms:Decrypt", NotResource: [environmentDecrypt.Resource, transactionTableDecrypt.Resource] },
    { Effect: "Deny", ...environmentDecrypt, Condition: { StringNotEquals: { ...environmentContext } } },
    // Separate denies reject any individual missing or mismatched condition.
    ...Object.entries(dynamoContext).map(([condition, value]) => ({
      Effect: "Deny", ...transactionTableDecrypt, Condition: { StringNotEquals: { [condition]: value } },
    })),
  ] };
}
