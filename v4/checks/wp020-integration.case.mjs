import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { before } from "node:test";
import { App } from "aws-cdk-lib";
import { BOOKSHELF_ROUTES, LIBRARY_ROUTES, WP020_LIBRARY_ROUTES } from "../contracts/library-http.mjs";
import {
  AUTH_ACCOUNT, AUTH_IDENTITY_TABLE, AUTH_REGION, AUTH_TABLE, IDENTITY_SESSION_TABLE_KEY,
  LAMBDA_ENVIRONMENT_KEY, SESSION_INTEGRATION_PHASE,
} from "../infrastructure/bootstrap/oauth-api-model.mjs";
import { ALL_VIEWER_EXCEPT_HOST_HEADER_POLICY_ID, CACHING_DISABLED_POLICY_ID } from "../infrastructure/bootstrap/edge-routing-contract.mjs";
import {
  LIBRARY_CURSOR_SECRET, LIBRARY_RUNTIME_NAME, LIBRARY_TABLE, WP020_LIBRARY_PHASE, WP021_BOOKSHELF_PHASE,
  libraryRuntimeBoundary, libraryRuntimePolicy,
} from "../infrastructure/bootstrap/wp020-library.mjs";
import { resolveEnvironmentConfig } from "../infrastructure/lib/environment.mjs";
import { validateWp020Assembly, validateWp021Assembly } from "../infrastructure/lib/template-guards.mjs";
import { createEnvironmentTopology } from "../infrastructure/lib/topology.mjs";
import { packageLibraryLambda } from "../scripts/package-library-lambda.mjs";
import { hash } from "../scripts/release/schema.mjs";
import { credentialFreeEnvironment } from "../scripts/release/offline-environment.mjs";
import { decision } from "./support/bootstrap-policy-evaluator.mjs";

const config = resolveEnvironmentConfig("dev", { SHELFSTATE_DEV_AWS_ACCOUNT_ID: AUTH_ACCOUNT });
const asset = digit => ({ sha256: digit.repeat(64), versionId: "OfflinePreview" });
const bindings = { auth: asset("1"), library: asset("2") };
const templateFor = (assembly, capability) => assembly.stacks.find(stack => stack.template.Metadata.ShelfState.Capability === capability).template;
let assembly;
let wp021Assembly;
let baseline;
before(() => {
  const app = new App({ analyticsReporting: false });
  createEnvironmentTopology(app, config, { initializationPhase: WP020_LIBRARY_PHASE, initializationBindings: bindings });
  assembly = app.synth();
  validateWp020Assembly(assembly, config, bindings);
  const wp021App = new App({ analyticsReporting: false });
  createEnvironmentTopology(wp021App, config, { initializationPhase: WP021_BOOKSHELF_PHASE, initializationBindings: bindings });
  wp021Assembly = wp021App.synth();
  validateWp021Assembly(wp021Assembly, config, bindings);
  const prior = new App({ analyticsReporting: false });
  createEnvironmentTopology(prior, config, { initializationPhase: SESSION_INTEGRATION_PHASE, initializationBindings: bindings.auth });
  baseline = prior.synth();
});

test("WP-020 adds one isolated Library Lambda and the seven exact route grants while preserving Auth", () => {
  const api = templateFor(assembly, "library-api").Resources;
  const prior = templateFor(baseline, "library-api").Resources;
  assert.equal(Object.keys(api).length - Object.keys(prior).length, 20);
  for (const [id, resource] of Object.entries(prior)) assert.deepEqual(api[id], resource, id);
  assert.deepEqual(templateFor(assembly, "cognito-login"), templateFor(baseline, "cognito-login"));
  assert.deepEqual(api.LibraryRuntimeRole.Properties.AssumeRolePolicyDocument.Statement, [
    { Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "lambda.amazonaws.com" } },
  ]);
  assert.equal(api.LibraryFunction.Properties.FunctionName, LIBRARY_RUNTIME_NAME);
  assert.deepEqual(api.LibraryFunction.Properties.Role, { "Fn::GetAtt": ["LibraryRuntimeRole", "Arn"] });
  assert.deepEqual(api.LibraryFunction.Properties.Environment.Variables, {
    SHELFSTATE_IDENTITY_ACCOUNT_TABLE: AUTH_IDENTITY_TABLE,
    SHELFSTATE_SESSION_AUTH_TABLE: AUTH_TABLE,
    SHELFSTATE_LIBRARY_TABLE: LIBRARY_TABLE,
    SHELFSTATE_LIBRARY_CURSOR_SECRET_ARN: { Ref: "LibraryCursorSecret" },
  });
  assert.deepEqual(api.LibraryIntegration.Properties.IntegrationUri, { "Fn::GetAtt": ["LibraryFunction", "Arn"] });
  assert.equal(api.LibraryIntegration.Properties.PayloadFormatVersion, "2.0");
  for (const [kind, key] of Object.entries(WP020_LIBRARY_ROUTES)) {
    const route = api[`Library${kind}Route`].Properties;
    const grant = api[`Library${kind}InvokePermission`].Properties;
    assert.equal(route.AuthorizationType, "NONE");
    assert.equal(route.RouteKey, key);
    assert.equal(grant.Principal, "apigateway.amazonaws.com");
    assert.equal(grant.SourceAccount, AUTH_ACCOUNT);
    assert.equal(grant.Action, "lambda:InvokeFunction");
    assert.deepEqual(grant.FunctionName, { "Fn::GetAtt": ["LibraryFunction", "Arn"] });
    assert.equal(grant.SourceArn["Fn::Join"][1].at(-1), `/$default/${key.replace(" ", "").replace("{bookId}", "*")}`);
  }
});

test("Library forwarding is uncached and path-bounded, and the retained cursor secret is generated in AWS", () => {
  const api = templateFor(assembly, "library-api");
  const secret = api.Resources.LibraryCursorSecret;
  assert.equal(secret.Properties.Name, LIBRARY_CURSOR_SECRET);
  assert.equal(secret.Properties.SecretString, undefined);
  assert.deepEqual(secret.Properties.GenerateSecretString, { PasswordLength: 64, ExcludeUppercase: true,
    ExcludePunctuation: true, ExcludeCharacters: "ghijklmnopqrstuvwxyz", RequireEachIncludedType: false });
  assert.equal(secret.DeletionPolicy, "Retain");
  assert.equal(secret.UpdateReplacePolicy, "Retain");
  const edge = templateFor(assembly, "edge-delivery").Resources.Distribution.Properties.DistributionConfig;
  const old = templateFor(baseline, "edge-delivery").Resources.Distribution.Properties.DistributionConfig;
  const added = edge.CacheBehaviors.filter(row => !old.CacheBehaviors.some(prior => prior.PathPattern === row.PathPattern));
  assert.deepEqual(added.map(row => row.PathPattern), ["/api/v1/library", "/api/v1/books", "/api/v1/books/*"]);
  for (const row of added) {
    assert.deepEqual(row.AllowedMethods, ["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "POST", "DELETE"]);
    assert.deepEqual(row.CachedMethods, ["GET", "HEAD"]);
    assert.equal(row.CachePolicyId, CACHING_DISABLED_POLICY_ID);
    assert.equal(row.OriginRequestPolicyId, ALL_VIEWER_EXCEPT_HOST_HEADER_POLICY_ID);
    assert.equal(row.TargetOriginId, "api");
  }
  assert.deepEqual(edge.CacheBehaviors.at(-1), old.CacheBehaviors.at(-1));
  assert.deepEqual(edge.Origins, old.Origins);
  assert.deepEqual(edge.WebACLId, old.WebACLId);
  assert.deepEqual(edge.ViewerCertificate, old.ViewerCertificate);
});

test("Library runtime effective policy permits the required call shapes and excludes other capabilities", () => {
  const table = name => `arn:aws:dynamodb:${AUTH_REGION}:${AUTH_ACCOUNT}:table/${name}`;
  const library = table(LIBRARY_TABLE);
  const secret = `arn:aws:secretsmanager:${AUTH_REGION}:${AUTH_ACCOUNT}:secret:${LIBRARY_CURSOR_SECRET}-Sample`;
  const identity = libraryRuntimePolicy(secret);
  const boundary = libraryRuntimeBoundary(secret);
  assert.ok(JSON.stringify(boundary).length <= 6144);
  const owner = { "dynamodb:LeadingKeys": ["USER#fixture"] };
  const write = (fields, transactional = true) => ({ ...owner, "dynamodb:Attributes": fields,
    ...(transactional && { "dynamodb:EnclosingOperation": "TransactWriteItems" }) });
  const claim = ["pk", "sk", "itemType", "contractVersion", "claimId", "state", "fingerprint", "fingerprintVersion",
    "createdAt", "expiresAt", "cleanupAfterEpochSeconds", "settledAt", "result"];
  const control = ["pk", "sk", "itemType", "contractVersion", "activeGeneration", "libraryRevision", "activeOperation", "expiresAt"];
  const bookRevision = ["pk", "sk", "itemType", "contractVersion", "entityRevision"];
  const envContext = { "kms:EncryptionContext:aws:lambda:FunctionArn": `arn:aws:lambda:${AUTH_REGION}:${AUTH_ACCOUNT}:function:${LIBRARY_RUNTIME_NAME}` };
  const authContext = { "kms:ViaService": `dynamodb.${AUTH_REGION}.amazonaws.com`,
    "kms:EncryptionContext:aws:dynamodb:tableName": AUTH_TABLE, "kms:EncryptionContext:aws:dynamodb:subscriberId": AUTH_ACCOUNT };
  const allowed = [
    ["dynamodb:GetItem", table(AUTH_TABLE), { "dynamodb:LeadingKeys": ["SESSION#test"] }],
    ["dynamodb:GetItem", table(AUTH_IDENTITY_TABLE), { "dynamodb:LeadingKeys": ["ACCOUNT#test"] }],
    ["dynamodb:GetItem", library, owner], ["dynamodb:Query", library, owner],
    ["dynamodb:PutItem", library, write(claim, false)], ["dynamodb:PutItem", library, write(claim)],
    ["dynamodb:PutItem", library, write(["pk", "sk", "itemType", "contractVersion", "activeGeneration", "libraryRevision"])],
    ["dynamodb:PutItem", library, write(["pk", "sk", "itemType", "generationId", "attemptId", "operationId", "createdAt"])],
    ["dynamodb:PutItem", library, write([...bookRevision, "name", "isDefault", "generationId"])],
    ["dynamodb:PutItem", library, write([...bookRevision, "title", "author", "bookshelfId", "updatedAt"])],
    ["dynamodb:UpdateItem", library, write(control)], ["dynamodb:DeleteItem", library, write(bookRevision)],
    ["secretsmanager:GetSecretValue", secret, { "secretsmanager:VersionStage": "AWSCURRENT" }],
    ["kms:Decrypt", LAMBDA_ENVIRONMENT_KEY, envContext], ["kms:Decrypt", IDENTITY_SESSION_TABLE_KEY, authContext],
  ];
  for (const args of allowed) {
    for (const document of [identity, boundary]) assert.equal(decision(document, ...args), "allow", args[0]);
  }
  const denied = [
    ["dynamodb:GetItem", table(AUTH_TABLE), { "dynamodb:LeadingKeys": ["AUTH_TRANSACTION#test"] }],
    ["dynamodb:GetItem", table(AUTH_IDENTITY_TABLE), { "dynamodb:LeadingKeys": ["IDENTITY#test"] }],
    ["dynamodb:PutItem", table(AUTH_TABLE), { "dynamodb:LeadingKeys": ["SESSION#test"] }],
    ["dynamodb:Query", library, {}],
    ["dynamodb:Query", library, { "dynamodb:LeadingKeys": ["USER#ok", "ACCOUNT#bad"] }],
    ["dynamodb:GetItem", library, { ...owner, "dynamodb:EnclosingOperation": "TransactGetItems" }],
    ["dynamodb:GetItem", table("unrelated"), owner],
    ["dynamodb:Scan", library, owner],
    ["dynamodb:ConditionCheckItem", library, write(bookRevision)],
    ["dynamodb:PutItem", library, write([...claim, "title"], false)],
    ["dynamodb:UpdateItem", library, write(control, false)],
    ["dynamodb:UpdateItem", library, write([...control, "activation", "readyAt"])],
    ["dynamodb:DeleteItem", library, write(bookRevision, false)],
    ["secretsmanager:GetSecretValue", secret, { "secretsmanager:VersionStage": "AWSPREVIOUS" }],
    ["secretsmanager:GetSecretValue", secret + "-other", { "secretsmanager:VersionStage": "AWSCURRENT" }],
    ["kms:Decrypt", LAMBDA_ENVIRONMENT_KEY, { "kms:EncryptionContext:aws:lambda:FunctionArn": envContext["kms:EncryptionContext:aws:lambda:FunctionArn"] + "-other" }],
    ["kms:Decrypt", IDENTITY_SESSION_TABLE_KEY, { ...authContext, "kms:EncryptionContext:aws:dynamodb:tableName": LIBRARY_TABLE }],
  ];
  for (const args of denied) assert.notEqual(decision(identity, ...args), "allow", args[0]);
  for (const args of denied.filter(([action, , context]) => !(action === "dynamodb:PutItem" && context["dynamodb:Attributes"]?.includes("title")))) {
    assert.equal(decision(boundary, ...args), "explicitDeny", args[0]);
  }
});

test("WP-020 synthesis rejects nondevelopment targets and unrelated template drift", () => {
  const prod = resolveEnvironmentConfig("prod", { SHELFSTATE_PROD_AWS_ACCOUNT_ID: AUTH_ACCOUNT });
  assert.throws(() => createEnvironmentTopology(new App(), prod, { initializationPhase: WP020_LIBRARY_PHASE, initializationBindings: bindings }));
  const modify = (capability, change) => ({ stacks: assembly.stacks.map(artifact => {
    const template = structuredClone(artifact.template);
    if (template.Metadata.ShelfState.Capability === capability) change(template.Resources);
    return { stackName: artifact.stackName, environment: artifact.environment, terminationProtection: artifact.terminationProtection, template };
  }) });
  assert.throws(() => validateWp020Assembly(modify("library-api", r => { r.AuthFunction.Properties.Timeout = 1; }), config, bindings));
  assert.throws(() => validateWp020Assembly(modify("library-api", r => { r.LibraryRuntimeRole.Properties.ManagedPolicyArns = ["*"]; }), config, bindings));
  assert.throws(() => validateWp020Assembly(modify("library-api", r => { r.LibraryIntegration.Properties.IntegrationUri = "other"; }), config, bindings));
  assert.throws(() => validateWp020Assembly(modify("library-api", r => { r.LibraryDeleteBookInvokePermission.Properties.SourceArn = "*"; }), config, bindings));
  assert.throws(() => validateWp020Assembly(modify("edge-delivery", r => { r.Distribution.Properties.DistributionConfig.WebACLId = ""; }), config, bindings));
});

test("WP-021 adds the five bookshelf routes, two uncached edge behaviors, and transactional isDefault delete attribute", () => {
  const api = templateFor(wp021Assembly, "library-api").Resources;
  const wp020Api = templateFor(assembly, "library-api").Resources;
  const prior = templateFor(baseline, "library-api").Resources;
  assert.equal(Object.keys(api).length - Object.keys(prior).length, 30);
  assert.equal(Object.keys(api).length - Object.keys(wp020Api).length, 10);
  for (const [id, resource] of Object.entries(prior)) assert.deepEqual(api[id], resource, id);
  assert.deepEqual(templateFor(wp021Assembly, "cognito-login"), templateFor(baseline, "cognito-login"));
  assert.equal(api.LibraryFunction.Properties.Code.S3Key, `wp021/${bindings.library.sha256}.zip`);
  assert.equal(Object.keys(BOOKSHELF_ROUTES).length, 5);
  for (const [kind, key] of Object.entries(LIBRARY_ROUTES)) {
    const route = api[`Library${kind}Route`].Properties;
    const grant = api[`Library${kind}InvokePermission`].Properties;
    assert.equal(route.AuthorizationType, "NONE");
    assert.equal(route.RouteKey, key);
    assert.equal(grant.Principal, "apigateway.amazonaws.com");
    assert.equal(grant.SourceAccount, AUTH_ACCOUNT);
    assert.equal(grant.Action, "lambda:InvokeFunction");
    assert.deepEqual(grant.FunctionName, { "Fn::GetAtt": ["LibraryFunction", "Arn"] });
    assert.equal(grant.SourceArn["Fn::Join"][1].at(-1), `/$default/${key.replace(" ", "").replace(/\{[^}]+\}/g, "*")}`);
  }
  assert.equal(
    api.LibraryDeleteBookshelfInvokePermission.Properties.SourceArn["Fn::Join"][1].at(-1),
    "/$default/POST/api/v1/bookshelves/*/delete",
  );

  const edge = templateFor(wp021Assembly, "edge-delivery").Resources.Distribution.Properties.DistributionConfig;
  const wp020Edge = templateFor(assembly, "edge-delivery").Resources.Distribution.Properties.DistributionConfig;
  const addedEdge = edge.CacheBehaviors.filter(row => !wp020Edge.CacheBehaviors.some(old => old.PathPattern === row.PathPattern));
  assert.deepEqual(addedEdge.map(row => row.PathPattern), ["/api/v1/bookshelves", "/api/v1/bookshelves/*"]);
  for (const row of addedEdge) {
    assert.deepEqual(row.AllowedMethods, ["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "POST", "DELETE"]);
    assert.deepEqual(row.CachedMethods, ["GET", "HEAD"]);
    assert.equal(row.CachePolicyId, CACHING_DISABLED_POLICY_ID);
    assert.equal(row.OriginRequestPolicyId, ALL_VIEWER_EXCEPT_HOST_HEADER_POLICY_ID);
    assert.equal(row.TargetOriginId, "api");
  }
  assert.deepEqual(edge.CacheBehaviors.at(-1), wp020Edge.CacheBehaviors.at(-1));
  assert.deepEqual(edge.Origins, wp020Edge.Origins);
  assert.deepEqual(edge.WebACLId, wp020Edge.WebACLId);

  const libraryArn = `arn:aws:dynamodb:${AUTH_REGION}:${AUTH_ACCOUNT}:table/${LIBRARY_TABLE}`;
  const secret = `arn:aws:secretsmanager:${AUTH_REGION}:${AUTH_ACCOUNT}:secret:${LIBRARY_CURSOR_SECRET}-Sample`;
  const identity = libraryRuntimePolicy(secret, WP021_BOOKSHELF_PHASE);
  const boundary = libraryRuntimeBoundary(secret);
  const shelfDelete = {
    "dynamodb:LeadingKeys": ["USER#fixture"],
    "dynamodb:Attributes": ["pk", "sk", "itemType", "contractVersion", "entityRevision", "isDefault"],
    "dynamodb:EnclosingOperation": "TransactWriteItems",
  };
  assert.equal(decision(identity, "dynamodb:DeleteItem", libraryArn, shelfDelete), "allow");
  assert.equal(decision(boundary, "dynamodb:DeleteItem", libraryArn, shelfDelete), "allow");
  // Non-transactional DeleteItem and unapproved attributes remain denied.
  assert.notEqual(decision(identity, "dynamodb:DeleteItem", libraryArn, { ...shelfDelete, "dynamodb:EnclosingOperation": undefined }), "allow");
  assert.equal(decision(boundary, "dynamodb:DeleteItem", libraryArn, { ...shelfDelete, "dynamodb:EnclosingOperation": undefined }), "explicitDeny");
  assert.notEqual(decision(identity, "dynamodb:DeleteItem", libraryArn, { ...shelfDelete, "dynamodb:Attributes": [...shelfDelete["dynamodb:Attributes"], "title"] }), "allow");

  const prod = resolveEnvironmentConfig("prod", { SHELFSTATE_PROD_AWS_ACCOUNT_ID: AUTH_ACCOUNT });
  assert.throws(() => createEnvironmentTopology(new App(), prod, { initializationPhase: WP021_BOOKSHELF_PHASE, initializationBindings: bindings }));
  const modifyWp021 = (capability, change) => ({ stacks: wp021Assembly.stacks.map(artifact => {
    const template = structuredClone(artifact.template);
    if (template.Metadata.ShelfState.Capability === capability) change(template.Resources);
    return { stackName: artifact.stackName, environment: artifact.environment, terminationProtection: artifact.terminationProtection, template };
  }) });
  assert.throws(() => validateWp021Assembly(modifyWp021("library-api", r => { r.LibraryDeleteBookshelfInvokePermission.Properties.SourceArn = "*"; }), config, bindings));
  assert.throws(() => validateWp021Assembly(modifyWp021("edge-delivery", r => { r.Distribution.Properties.DistributionConfig.CacheBehaviors.shift(); }), config, bindings));
});

test("the versionable Library ZIP loads the handler and its pinned runtime dependencies in isolation", () => {
  const tempRoot = resolve(tmpdir());
  const root = mkdtempSync(join(tempRoot, "shelfstate-wp020-test-"));
  try {
    const zip = join(root, "library.zip");
    assert.equal(packageLibraryLambda(zip).sha256, hash(readFileSync(zip)));
    const extracted = join(root, "extract");
    mkdirSync(extracted);
    const [program, args] = process.platform === "win32" ? ["tar.exe", ["-xf", zip]] : ["unzip", ["-q", zip]];
    execFileSync(program, args, { cwd: extracted });
    const result = execFileSync(process.execPath, ["--input-type=module", "-e",
      "import { handler } from './backend/http/library-runtime.mjs'; process.stdout.write(typeof handler);"],
    { cwd: extracted, env: credentialFreeEnvironment(), encoding: "utf8" });
    assert.equal(result, "function");
    assert.equal(existsSync(join(extracted, "backend", "auth", "handler.mjs")), false);
    assert.equal(existsSync(join(extracted, "node_modules", "aws-cdk-lib")), false);
  } finally {
    assert.equal(dirname(root), tempRoot);
    rmSync(root, { recursive: true, force: true });
  }
});
