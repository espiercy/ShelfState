import { App } from "aws-cdk-lib";
import { resolveEnvironmentConfig } from "../lib/environment.mjs";
import { createEnvironmentTopology } from "../lib/topology.mjs";
import { validateFoundationAssembly, validateIdentitySessionAssembly, validateDevCognitoLoginAssembly, validateLocalApiAssembly, validateLocalCertificateAssembly, validateLocalStaticEdgeAssembly, validateLocalEdgeRoutingAssembly, validateLocalEdgeWafAssembly, validateWp012Assembly, validateLibraryPersistenceAssembly, validateWp020Assembly, validateWp021Assembly } from "../lib/template-guards.mjs";
import { SESSION_INTEGRATION_PHASE } from "../bootstrap/oauth-api-model.mjs";
import { LIBRARY_PERSISTENCE_PHASE } from "../bootstrap/library-persistence-contract.mjs";
import { WP020_LIBRARY_PHASE, WP021_BOOKSHELF_PHASE } from "../bootstrap/wp020-library.mjs";

const app = new App();
const environmentName = app.node.tryGetContext("shelfstateEnvironment");
const config = resolveEnvironmentConfig(environmentName, process.env);

const phase = app.node.tryGetContext("shelfstateInitializationPhase");
const bindings = app.node.tryGetContext("shelfstateInitializationBindings");
const implementationPhase = app.node.tryGetContext("shelfstateImplementationPhase");
createEnvironmentTopology(app, config, { ...(phase === undefined ? {} : { initializationPhase: phase }),
  ...(implementationPhase === undefined ? {} : { implementationPhase }),
  ...(bindings === undefined ? {} : { initializationBindings: bindings }) });
const assembly = app.synth();
if (implementationPhase === "cognito-login") validateDevCognitoLoginAssembly(assembly, config);
else if (implementationPhase === LIBRARY_PERSISTENCE_PHASE) validateLibraryPersistenceAssembly(assembly, config);
else if (implementationPhase !== undefined) validateIdentitySessionAssembly(assembly, config, implementationPhase);
else if (phase === undefined) validateFoundationAssembly(assembly, config);
else if (phase === SESSION_INTEGRATION_PHASE) validateWp012Assembly(assembly, config, bindings);
else if (phase === WP020_LIBRARY_PHASE) validateWp020Assembly(assembly, config, bindings);
else if (phase === WP021_BOOKSHELF_PHASE) validateWp021Assembly(assembly, config, bindings);
else if (phase === "certificate") validateLocalCertificateAssembly(assembly, config, phase);
else if (phase === "edge-static") validateLocalStaticEdgeAssembly(assembly, config, phase, bindings);
else if (phase === "edge-routing") validateLocalEdgeRoutingAssembly(assembly, config, phase, bindings);
else if (phase === "edge-waf") validateLocalEdgeWafAssembly(assembly, config, phase);
else validateLocalApiAssembly(assembly, config, phase, bindings);
