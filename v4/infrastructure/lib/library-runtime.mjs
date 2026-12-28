import { Fn, RemovalPolicy } from "aws-cdk-lib";
import { CfnIntegration, CfnRoute } from "aws-cdk-lib/aws-apigatewayv2";
import { CfnManagedPolicy, CfnRole } from "aws-cdk-lib/aws-iam";
import { CfnFunction, CfnPermission } from "aws-cdk-lib/aws-lambda";
import { CfnLogGroup } from "aws-cdk-lib/aws-logs";
import { CfnSecret } from "aws-cdk-lib/aws-secretsmanager";
import { LIBRARY_ROUTES, WP020_LIBRARY_ROUTES } from "../../contracts/library-http.mjs";
import { AUTH_ACCOUNT, AUTH_IDENTITY_TABLE, AUTH_REGION, AUTH_TABLE } from "../bootstrap/oauth-api-model.mjs";
import {
  libraryCode, LIBRARY_CURSOR_SECRET, LIBRARY_LOG_NAME, LIBRARY_RUNTIME_BOUNDARY, LIBRARY_RUNTIME_NAME,
  LIBRARY_TABLE, libraryRuntimeBoundary, libraryRuntimePolicy, WP020_LIBRARY_PHASE, WP021_BOOKSHELF_PHASE,
} from "../bootstrap/wp020-library.mjs";

export function addLibraryRuntime(stack, api, artifact, phase = WP020_LIBRARY_PHASE) {
  const code = libraryCode(artifact, phase);
  const routes = phase === WP021_BOOKSHELF_PHASE ? LIBRARY_ROUTES : WP020_LIBRARY_ROUTES;
  const stable = (resource, id) => { resource.overrideLogicalId(id); return resource; };
  const cursor = stable(new CfnSecret(stack, "LibraryCursorSecret", {
    name: LIBRARY_CURSOR_SECRET,
    description: "Server-only key shared by the development Library API for pagination",
    generateSecretString: { passwordLength: 64, excludeUppercase: true, excludePunctuation: true,
      excludeCharacters: "ghijklmnopqrstuvwxyz", requireEachIncludedType: false },
  }), "LibraryCursorSecret");
  cursor.applyRemovalPolicy(RemovalPolicy.RETAIN);
  const logs = stable(new CfnLogGroup(stack, "LibraryLogGroup", {
    logGroupName: LIBRARY_LOG_NAME, retentionInDays: 7,
  }), "LibraryLogGroup");
  const boundary = stable(new CfnManagedPolicy(stack, "LibraryRuntimeBoundary", {
    managedPolicyName: LIBRARY_RUNTIME_BOUNDARY, policyDocument: libraryRuntimeBoundary(cursor.ref),
  }), "LibraryRuntimeBoundary");
  const role = stable(new CfnRole(stack, "LibraryRuntimeRole", {
    roleName: LIBRARY_RUNTIME_NAME,
    permissionsBoundary: boundary.ref,
    assumeRolePolicyDocument: { Version: "2012-10-17", Statement: [
      { Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "lambda.amazonaws.com" } },
    ] },
    policies: [{ policyName: "LibraryApiAccess", policyDocument: libraryRuntimePolicy(cursor.ref, phase) }],
  }), "LibraryRuntimeRole");
  const timeout = 15;
  const handler = stable(new CfnFunction(stack, "LibraryFunction", {
    functionName: LIBRARY_RUNTIME_NAME, runtime: "nodejs24.x", handler: "backend/http/library-runtime.handler",
    architectures: ["arm64"], memorySize: 256, timeout, reservedConcurrentExecutions: 2,
    role: role.attrArn,
    code: { s3Bucket: code.S3Bucket, s3Key: code.S3Key, s3ObjectVersion: code.S3ObjectVersion },
    environment: { variables: {
      SHELFSTATE_IDENTITY_ACCOUNT_TABLE: AUTH_IDENTITY_TABLE,
      SHELFSTATE_SESSION_AUTH_TABLE: AUTH_TABLE,
      SHELFSTATE_LIBRARY_TABLE: LIBRARY_TABLE,
      SHELFSTATE_LIBRARY_CURSOR_SECRET_ARN: cursor.ref,
    } },
    loggingConfig: { logGroup: logs.ref, logFormat: "JSON", applicationLogLevel: "WARN", systemLogLevel: "WARN" },
  }), "LibraryFunction");
  handler.addResourceDependency(logs);
  const integration = stable(new CfnIntegration(stack, "LibraryIntegration", {
    apiId: api.ref, integrationType: "AWS_PROXY", integrationMethod: "POST", integrationUri: handler.attrArn,
    payloadFormatVersion: "2.0", timeoutInMillis: timeout * 1000,
  }), "LibraryIntegration");
  for (const [kind, routeKey] of Object.entries(routes)) {
    const permissionId = `Library${kind}InvokePermission`;
    const permissionPath = routeKey.replace(" ", "").replace(/\{[^}]+\}/g, "*");
    const permission = stable(new CfnPermission(stack, permissionId, {
      action: "lambda:InvokeFunction", functionName: handler.attrArn, principal: "apigateway.amazonaws.com",
      sourceAccount: AUTH_ACCOUNT,
      sourceArn: Fn.join("", [`arn:aws:execute-api:${AUTH_REGION}:${AUTH_ACCOUNT}:`, api.ref, `/$default/${permissionPath}`]),
    }), permissionId);
    const routeId = `Library${kind}Route`;
    const route = stable(new CfnRoute(stack, routeId, {
      apiId: api.ref, routeKey, authorizationType: "NONE",
      target: Fn.join("/", ["integrations", integration.ref]),
    }), routeId);
    route.addResourceDependency(permission);
  }
}
