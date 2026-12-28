import assert from "node:assert/strict";
import { BOOK_FIELDS } from "../../backend/domain/library-schema.mjs";
import { BOOKS_PATH, BOOKSHELVES_PATH, LIBRARY_PATH } from "../../contracts/library-http.mjs";
import { LIBRARY_OWNER_KEY_PREFIX } from "../../contracts/library-persistence.mjs";
import { digest, object } from "../../scripts/release/schema.mjs";
import {
  AUTH_ACCOUNT, AUTH_ASSET_BUCKET, AUTH_IDENTITY_TABLE, AUTH_REGION, AUTH_TABLE, IDENTITY_SESSION_TABLE_KEY,
  LAMBDA_ENVIRONMENT_KEY, oauthCode, SESSION_INTEGRATION_PHASE,
} from "./oauth-api-model.mjs";
import { assertWp012Development } from "./wp012-integration.mjs";

export const WP020_LIBRARY_PHASE = "wp020-library";
export const WP021_BOOKSHELF_PHASE = "wp021-bookshelves";
export const WP020_WRITE_PATHS = Object.freeze([LIBRARY_PATH, BOOKS_PATH, BOOKS_PATH + "/*"]);
export const WP021_WRITE_PATHS = Object.freeze([...WP020_WRITE_PATHS, BOOKSHELVES_PATH, BOOKSHELVES_PATH + "/*"]);
export const LIBRARY_RUNTIME_NAME = "shelfstate-v4-dev-library-api";
export const LIBRARY_TABLE = "shelfstate-v4-dev-library";
export const LIBRARY_CURSOR_SECRET = "shelfstate-v4-dev-library-cursor";
export const LIBRARY_RUNTIME_BOUNDARY = "ShelfStateV4DevLibraryBoundary";
export const LIBRARY_LOG_NAME = `/aws/lambda/${LIBRARY_RUNTIME_NAME}`;
const functionArn = `arn:aws:lambda:${AUTH_REGION}:${AUTH_ACCOUNT}:function:${LIBRARY_RUNTIME_NAME}`;
const logArn = `arn:aws:logs:${AUTH_REGION}:${AUTH_ACCOUNT}:log-group:${LIBRARY_LOG_NAME}:log-stream:*`;
const tableArn = name => `arn:aws:dynamodb:${AUTH_REGION}:${AUTH_ACCOUNT}:table/${name}`;
const sessionArn = tableArn(AUTH_TABLE);
const accountArn = tableArn(AUTH_IDENTITY_TABLE);
const libraryArn = tableArn(LIBRARY_TABLE);

export function libraryCode(asset, phase = WP020_LIBRARY_PHASE) {
  assert.ok([WP020_LIBRARY_PHASE, WP021_BOOKSHELF_PHASE].includes(phase), "Unsupported Library phase");
  object(asset, ["sha256", "versionId"], "Version-pinned Library ZIP");
  digest(asset.sha256);
  assert.match(asset.versionId, /^[A-Za-z0-9./_+=-]{1,1024}$/);
  assert.notEqual(asset.versionId, "null");
  const prefix = phase === WP021_BOOKSHELF_PHASE ? "wp021" : "wp020";
  return { S3Bucket: AUTH_ASSET_BUCKET, S3Key: `${prefix}/${asset.sha256}.zip`, S3ObjectVersion: asset.versionId };
}

export function assertWp020Bindings(config, bindings, phase = WP020_LIBRARY_PHASE) {
  assertWp012Development(config);
  object(bindings, ["auth", "library"], "Explicit existing Auth and new Library assets");
  oauthCode(bindings.auth, SESSION_INTEGRATION_PHASE);
  libraryCode(bindings.library, phase);
}

const leading = "dynamodb:LeadingKeys";
const attributes = "dynamodb:Attributes";
const enclosing = "dynamodb:EnclosingOperation";
const returnValues = "dynamodb:ReturnValues";
const stage = "secretsmanager:VersionStage";
const transaction = "TransactWriteItems";
const ownerKey = LIBRARY_OWNER_KEY_PREFIX + "*";
const reads = ["dynamodb:GetItem", "dynamodb:Query"];
const writes = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"];
const logs = ["logs:CreateLogStream", "logs:PutLogEvents"];
const getSecret = "secretsmanager:GetSecretValue";
const decrypt = "kms:Decrypt";
const row = ["pk", "sk", "itemType", "contractVersion"];
const claims = [...row, "fingerprintVersion", "fingerprint", "claimId", "state", "createdAt", "expiresAt",
  "cleanupAfterEpochSeconds", "settledAt", "result"];
const control = [...row, "activeGeneration", "libraryRevision", "activeOperation", "expiresAt"];
const entities = [...row, "generationId", "id", "createdAt", "updatedAt", "entityRevision", ...BOOK_FIELDS, "name", "isDefault"];
const transactionPut = [...new Set([...claims, ...control, ...entities, "operationId", "attemptId"])]
  .filter(name => name !== "activeOperation");
const deleteBook = [...row, "entityRevision"];
const deleteEntity = phase => phase === WP021_BOOKSHELF_PHASE ? [...deleteBook, "isDefault"] : deleteBook;

function scopedKeys(key) {
  return { "ForAllValues:StringLike": { [leading]: key }, Null: { [leading]: "false" } };
}

function scopedWrite(fields, transactional) {
  return {
    ...scopedKeys(ownerKey),
    "ForAllValues:StringEquals": { [attributes]: fields },
    Null: { [leading]: "false", [attributes]: "false", ...(!transactional && { [enclosing]: "true" }) },
    ...(transactional && { StringEquals: { [enclosing]: transaction } }),
    StringEqualsIfExists: { [returnValues]: "NONE" },
  };
}

const viaSecretsManager = `secretsmanager.${AUTH_REGION}.amazonaws.com`;
const envKms = { "kms:EncryptionContext:aws:lambda:FunctionArn": functionArn };
const authKms = { "kms:ViaService": `dynamodb.${AUTH_REGION}.amazonaws.com`,
  "kms:EncryptionContext:aws:dynamodb:tableName": [AUTH_TABLE, AUTH_IDENTITY_TABLE],
  "kms:EncryptionContext:aws:dynamodb:subscriberId": AUTH_ACCOUNT };

export function libraryRuntimePolicy(secretArn, phase = WP020_LIBRARY_PHASE) {
  assert.ok([WP020_LIBRARY_PHASE, WP021_BOOKSHELF_PHASE].includes(phase), "Unsupported Library phase");
  const allow = (Action, Resource, Condition) => ({ Effect: "Allow", Action, Resource, ...(Condition && { Condition }) });
  return { Version: "2012-10-17", Statement: [
    allow("dynamodb:GetItem", sessionArn, { ...scopedKeys("SESSION#*"), Null: { [leading]: "false", [enclosing]: "true" } }),
    allow("dynamodb:GetItem", accountArn, { ...scopedKeys("ACCOUNT#*"), Null: { [leading]: "false", [enclosing]: "true" } }),
    allow(reads, libraryArn, { ...scopedKeys(ownerKey), Null: { [leading]: "false", [enclosing]: "true" } }),
    allow(writes[0], libraryArn, scopedWrite(claims, false)),
    allow(writes[0], libraryArn, scopedWrite(transactionPut, true)),
    allow(writes[1], libraryArn, scopedWrite(control, true)),
    allow(writes[2], libraryArn, scopedWrite(deleteEntity(phase), true)),
    allow(logs, logArn),
    allow(getSecret, secretArn, { StringEquals: { [stage]: "AWSCURRENT" } }),
    allow(decrypt, LAMBDA_ENVIRONMENT_KEY, { StringEquals: envKms }),
    allow(decrypt, IDENTITY_SESSION_TABLE_KEY, { StringEquals: authKms }),
  ] };
}

export function libraryRuntimeBoundary(secretArn) {
  const identity = libraryRuntimePolicy(secretArn);
  const deny = (Action, Resource, Condition) => ({ Effect: "Deny", Action, Resource, ...(Condition && { Condition }) });
  const dynamo = "dynamodb:*";
  const data = [sessionArn, accountArn, libraryArn];
  // The inline identity policy also constrains DynamoDB attributes and return
  // values. The boundary independently caps resources, actions and key families.
  const policy = { Version: "2012-10-17", Statement: [
    { Effect: "Allow", Action: [...reads, ...writes], Resource: data },
    ...identity.Statement.filter(statement => statement.Resource !== libraryArn && statement.Action !== "dynamodb:GetItem"),
    { Effect: "Deny", NotAction: [...reads, ...writes, ...logs, getSecret, decrypt], Resource: "*" },
    { Effect: "Deny", Action: dynamo, NotResource: data },
    { Effect: "Deny", Action: logs, NotResource: logArn },
    { Effect: "Deny", Action: getSecret, NotResource: secretArn },
    deny(getSecret, secretArn, { StringNotEquals: { [stage]: "AWSCURRENT" } }),
    deny(dynamo, "*", { Null: { [leading]: "true" } }),
    ...[[sessionArn, "SESSION#*"], [accountArn, "ACCOUNT#*"], [libraryArn, ownerKey]].map(([arn, key]) =>
      deny(dynamo, arn, { "ForAnyValue:StringNotLike": { [leading]: key } })),
    deny(["dynamodb:Query", ...writes], [sessionArn, accountArn]),
    deny(reads, "*", { Null: { [enclosing]: "false" } }),
    deny(writes.slice(1), libraryArn, { StringNotEquals: { [enclosing]: transaction } }),
    deny(writes[1], libraryArn, { "ForAnyValue:StringNotEquals": { [attributes]: control } }),
    // AWS's managed Secrets Manager key needs no identity grant. Avoid blocking
    // only the service's decrypt for this exact secret.
    { Effect: "Deny", Action: decrypt, NotResource: [LAMBDA_ENVIRONMENT_KEY, IDENTITY_SESSION_TABLE_KEY],
      Condition: { StringNotEquals: { "kms:ViaService": viaSecretsManager } } },
    deny(decrypt, "*", { StringEquals: { "kms:ViaService": viaSecretsManager },
      StringNotEquals: { "kms:EncryptionContext:SecretARN": secretArn } }),
    ...[[LAMBDA_ENVIRONMENT_KEY, envKms], [IDENTITY_SESSION_TABLE_KEY, authKms]].flatMap(([arn, context]) =>
      Object.entries(context).map(([name, value]) => deny(decrypt, arn, { StringNotEquals: { [name]: value } }))),
  ] };
  return policy;
}
