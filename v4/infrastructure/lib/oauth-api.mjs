import { Fn } from "aws-cdk-lib";
import { CfnIntegration, CfnRoute } from "aws-cdk-lib/aws-apigatewayv2";
import { CfnRole } from "aws-cdk-lib/aws-iam";
import { CfnFunction, CfnPermission } from "aws-cdk-lib/aws-lambda";
import { CfnLogGroup } from "aws-cdk-lib/aws-logs";
import {
  ACCOUNT_PROVISIONING_PHASE, AUTH_ACCOUNT, AUTH_BOUNDARY_ARN, AUTH_DATA_POLICY_ARN, AUTH_ENV, AUTH_LOG_NAME,
  AUTH_NAME, AUTH_PATHS, AUTH_PROVISIONING_ENV, AUTH_PROVISIONING_POLICY_NAME, AUTH_REGION, AUTH_TIMEOUT,
  oauthAccountProvisioningPolicy, oauthCode, oauthLogWrites,
} from "../bootstrap/oauth-api-model.mjs";

export function addOAuthApi(stack, api, asset, phase) {
  const code = oauthCode(asset, phase);
  const provisioning = phase === ACCOUNT_PROVISIONING_PHASE;
  const stable = (resource, id) => { resource.overrideLogicalId(id); return resource; };
  const logs = stable(new CfnLogGroup(stack, "AuthLogGroup", {
    logGroupName: AUTH_LOG_NAME, retentionInDays: 7,
  }), "AuthLogGroup");
  const role = stable(new CfnRole(stack, "AuthRole", {
    roleName: AUTH_NAME, permissionsBoundary: AUTH_BOUNDARY_ARN,
    assumeRolePolicyDocument: { Version: "2012-10-17", Statement: [
      { Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "lambda.amazonaws.com" } },
    ] },
    managedPolicyArns: [AUTH_DATA_POLICY_ARN],
    policies: [
      { policyName: "AuthLogWrites", policyDocument: oauthLogWrites() },
      ...(provisioning ? [{ policyName: AUTH_PROVISIONING_POLICY_NAME, policyDocument: oauthAccountProvisioningPolicy() }] : []),
    ],
  }), "AuthRole");
  const handler = stable(new CfnFunction(stack, "AuthFunction", {
    functionName: AUTH_NAME, runtime: "nodejs24.x", handler: "backend/auth/handler.handler",
    architectures: ["arm64"], memorySize: 256, timeout: AUTH_TIMEOUT,
    reservedConcurrentExecutions: 2, role: role.attrArn,
    code: { s3Bucket: code.S3Bucket, s3Key: code.S3Key, s3ObjectVersion: code.S3ObjectVersion },
    environment: { variables: provisioning ? AUTH_PROVISIONING_ENV : AUTH_ENV },
    loggingConfig: { logGroup: logs.ref, logFormat: "JSON", applicationLogLevel: "FATAL", systemLogLevel: "WARN" },
  }), "AuthFunction");
  handler.addResourceDependency(logs);
  const integration = stable(new CfnIntegration(stack, "AuthIntegration", {
    apiId: api.ref, integrationType: "AWS_PROXY", integrationMethod: "POST", integrationUri: handler.attrArn,
    payloadFormatVersion: "2.0", timeoutInMillis: AUTH_TIMEOUT * 1000,
  }), "AuthIntegration");
  for (const [kind, path] of Object.entries(AUTH_PATHS)) {
    const permissionId = `Auth${kind}InvokePermission`;
    const permission = stable(new CfnPermission(stack, permissionId, {
      action: "lambda:InvokeFunction", functionName: handler.attrArn, principal: "apigateway.amazonaws.com",
      sourceAccount: AUTH_ACCOUNT,
      sourceArn: Fn.join("", [`arn:aws:execute-api:${AUTH_REGION}:${AUTH_ACCOUNT}:`, api.ref, `/$default/GET${path}`]),
    }), permissionId);
    const routeId = `Auth${kind}Route`;
    const route = stable(new CfnRoute(stack, routeId, {
      apiId: api.ref, routeKey: `GET ${path}`, authorizationType: "NONE",
      target: Fn.join("/", ["integrations", integration.ref]),
    }), routeId);
    route.addResourceDependency(permission);
  }
}
