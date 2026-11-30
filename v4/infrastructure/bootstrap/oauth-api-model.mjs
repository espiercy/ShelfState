import assert from "node:assert/strict";
import { digest, object } from "../../scripts/release/schema.mjs";
import { cognitoLoginDomainPrefix } from "./cognito-login-contract.mjs";
import { FAMILY_POLICY_DEFINITIONS } from "../lib/identity-session-model.mjs";

export const AUTH_ACCOUNT = "710058944513";
export const AUTH_REGION = "us-west-2";
export const AUTH_NAME = "shelfstate-v4-dev-auth";
export const AUTH_TABLE = "shelfstate-v4-dev-session-auth";
export const AUTH_API_ID = "k5w1uhxlp4";
export const AUTH_STACK_ARN = `arn:aws:cloudformation:${AUTH_REGION}:${AUTH_ACCOUNT}:stack/shelfstate-v4-dev-library-api/da4ab2b0-d775-11f1-a24f-06fff293be0f`;
export const AUTH_WEST_BASELINE = Object.freeze([
  "07e866cd04012c1ff86d6a60f9ffc6ded95685550245316bd3d00de9a1ad96fe",
  "9349adc39734562a4a82a2dd11e3a7028674718275c354b1b093a50e5a6956cc",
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
export const AUTH_ENV = Object.freeze({
  SHELFSTATE_COGNITO_USER_POOL_ID: "us-west-2_CE9uHxYds",
  SHELFSTATE_COGNITO_CLIENT_ID: "36kg1h1ervlsrqp0pt6silfduu",
  SHELFSTATE_COGNITO_MANAGED_LOGIN_PREFIX: cognitoLoginDomainPrefix(AUTH_ACCOUNT),
  SHELFSTATE_SESSION_AUTH_TABLE: AUTH_TABLE,
});

export function oauthCode(asset) {
  object(asset, ["sha256", "versionId"], "Version-pinned auth ZIP");
  digest(asset.sha256);
  // Some S3 version IDs use base64 punctuation.
  assert.match(asset.versionId, /^[A-Za-z0-9./_+=-]{1,1024}$/);
  assert.notEqual(asset.versionId, "null", "S3 object versioning required");
  return { S3Bucket: AUTH_ASSET_BUCKET, S3Key: `wp010/${asset.sha256}.zip`, S3ObjectVersion: asset.versionId };
}

const authFamily = FAMILY_POLICY_DEFINITIONS.find(definition => definition.family === "auth-transaction");
const tableArn = `arn:aws:dynamodb:${AUTH_REGION}:${AUTH_ACCOUNT}:table/${AUTH_TABLE}`;
const leadingKeys = "dynamodb:LeadingKeys";
const key = `${authFamily.keyPrefix}*`;
const dataScope = { Action: [...authFamily.actions], Resource: tableArn };
const dataConditions = { "ForAllValues:StringLike": { [leadingKeys]: key }, Null: { [leadingKeys]: "false" } };
const logScope = { Action: ["logs:CreateLogStream", "logs:PutLogEvents"], Resource: `${AUTH_LOG_ARN}:log-stream:*` };
const environmentDecrypt = {
  Action: "kms:Decrypt",
  Resource: `arn:aws:kms:${AUTH_REGION}:${AUTH_ACCOUNT}:key/733c67fd-8f34-489d-8927-909986e76955`,
};
const environmentContext = { "kms:EncryptionContext:aws:lambda:FunctionArn": AUTH_FUNCTION_ARN };
const transactionTableDecrypt = {
  Action: "kms:Decrypt",
  Resource: `arn:aws:kms:${AUTH_REGION}:${AUTH_ACCOUNT}:key/bb9ab842-cdc6-41d7-97e0-cd108b8d14fd`,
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

// Separately owned, like the WP-007 runtime boundary. The explicit denies
// also constrain grants made directly to role sessions by resource policies.
export function oauthRuntimeBoundary() {
  return { Version: "2012-10-17", Statement: [
    { Effect: "Allow", ...structuredClone(dataScope), Condition: structuredClone(dataConditions) },
    ...oauthLogWrites().Statement,
    { Effect: "Deny", NotAction: [...dataScope.Action, ...logScope.Action, environmentDecrypt.Action], Resource: "*" },
    { Effect: "Deny", Action: [...dataScope.Action], NotResource: dataScope.Resource },
    { Effect: "Deny", Action: [...logScope.Action], NotResource: logScope.Resource },
    { Effect: "Deny", ...structuredClone(dataScope), Condition: { Null: { [leadingKeys]: "true" } } },
    { Effect: "Deny", ...structuredClone(dataScope), Condition: { "ForAnyValue:StringNotLike": { [leadingKeys]: key } } },
    // The AWS-managed key policies grant these decrypts. Bound each to its own
    // key and request context, including DynamoDB's forward access session.
    { Effect: "Allow", ...environmentDecrypt, Condition: { StringEquals: { ...environmentContext } } },
    { Effect: "Allow", ...transactionTableDecrypt, Condition: { StringEquals: { ...transactionTableDecryptConditions } } },
    { Effect: "Deny", Action: "kms:Decrypt", NotResource: [environmentDecrypt.Resource, transactionTableDecrypt.Resource] },
    { Effect: "Deny", ...environmentDecrypt, Condition: { StringNotEquals: { ...environmentContext } } },
    // Separate denies reject any individual missing or mismatched condition.
    ...Object.entries(transactionTableDecryptConditions).map(([condition, value]) => ({
      Effect: "Deny", ...transactionTableDecrypt, Condition: { StringNotEquals: { [condition]: value } },
    })),
  ] };
}
