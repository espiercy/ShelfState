import { timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { DEV_COGNITO_LOGIN } from "../../contracts/cognito-login.mjs";
import { hashIdentitySubject, hashOpaqueIdentifier } from "../../contracts/identity-session.mjs";

const MAX_TOKEN_RESPONSE_BYTES = 32 * 1024;
const CLOCK_SKEW_SECONDS = 5;
const validatedIdentities = new WeakMap();

export function isValidatedExternalIdentity(identity) {
  return validatedIdentities.has(identity);
}

async function readTokenJson(response) {
  if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    await response.body?.cancel();
    throw new Error("Cognito token exchange rejected.");
  }
  const body = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await body.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_TOKEN_RESPONSE_BYTES) {
        await body.cancel();
        throw new Error("Cognito token response too large.");
      }
      chunks.push(value);
    }
  } finally {
    body.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
}

async function readTokenResponse(response) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Cognito token exchange rejected.");
  }
  const value = await readTokenJson(response);
  if (typeof value?.id_token !== "string" || value.id_token.length === 0) {
    throw new Error("Cognito ID token missing.");
  }
  return { id_token: value.id_token, access_token: value.access_token, refresh_token: value.refresh_token };
}

export function createCognitoOAuth({
  userPoolId,
  clientId,
  managedLoginPrefix,
  request = fetch,
  now = () => new Date(),
}) {
  if (!/^us-west-2_[A-Za-z0-9]{1,45}$/.test(userPoolId ?? "")
    || !/^[a-z0-9]{1,128}$/.test(clientId ?? "")
    || !/^shelfstate-v4-dev-auth-\d{12}$/.test(managedLoginPrefix ?? "")) {
    throw new TypeError("Explicit development Cognito provider binding is required.");
  }

  const domain = "https://" + managedLoginPrefix + ".auth.us-west-2.amazoncognito.com";
  const issuer = "https://cognito-idp.us-west-2.amazonaws.com/" + userPoolId;
  const keys = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"), {
    cacheMaxAge: 5 * 60 * 1000,
    cooldownDuration: 5000,
    timeoutDuration: 3000,
    [customFetch]: request,
  });

  function requestTokens(parameters) {
    return request(new URL("/oauth2/token", domain).href, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...parameters, client_id: clientId }),
    });
  }

  async function verifyRefreshedToken(token, tokenUse, cognitoSubjectHash, startedAt) {
    const { payload } = await jwtVerify(token, keys, {
      algorithms: ["RS256"], issuer, currentDate: now(),
      ...(tokenUse === "id" && { audience: clientId }),
      requiredClaims: ["iat", "exp", "sub", "token_use"],
    });
    if (payload.token_use !== tokenUse || (tokenUse === "id" ? payload.aud : payload.client_id) !== clientId
      || !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp)
      || payload.iat < startedAt - CLOCK_SKEW_SECONDS || payload.iat > Math.floor(now().getTime() / 1000) + CLOCK_SKEW_SECONDS
      || payload.exp <= payload.iat || payload.exp <= Math.floor(now().getTime() / 1000)
      || typeof payload.sub !== "string" || !/^[\x21-\x7e]{1,128}$/.test(payload.sub)
      || hashIdentitySubject(payload.sub) !== cognitoSubjectHash) {
      throw new Error("Cognito refreshed credentials do not match the session.");
    }
  }

  return Object.freeze({
    issuer,
    serverTokenBundle(identity) {
      const tokens = validatedIdentities.get(identity)?.tokens;
      if (!tokens || Object.values(tokens).some(token => typeof token !== "string" || !token.length)) {
        throw new Error("Cognito session tokens unavailable.");
      }
      return JSON.stringify(tokens);
    },

    freshAuthenticationTime(identity) {
      return validatedIdentities.get(identity)?.freshAuthenticatedAt;
    },

    authorizationUrl({ state, codeChallenge, nonce, reauthenticate = false }) {
      const url = new URL("/oauth2/authorize", domain);
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: DEV_COGNITO_LOGIN.callbackUrl,
        response_type: "code",
        scope: DEV_COGNITO_LOGIN.scopes.join(" "),
        code_challenge_method: DEV_COGNITO_LOGIN.codeChallengeMethod,
        code_challenge: codeChallenge,
        state,
        nonce,
        ...(reauthenticate && { prompt: "login" }),
      });
      return url.href;
    },

    async exchangeAndValidate({ code, transaction }) {
      const response = await requestTokens({
        grant_type: "authorization_code",
        redirect_uri: DEV_COGNITO_LOGIN.callbackUrl,
        code,
        code_verifier: transaction.pkceVerifier,
      });
      const tokens = await readTokenResponse(response);
      const checkedAt = now();
      const reauthenticate = Boolean(transaction.reauthSessionHash);

      const { payload } = await jwtVerify(tokens.id_token, keys, {
        algorithms: ["RS256"],
        issuer,
        audience: clientId,
        currentDate: checkedAt,
        requiredClaims: ["iat", "exp", "sub", "nonce", "token_use", ...(reauthenticate ? ["auth_time"] : [])],
      });

      const checkedAtSeconds = Math.floor(checkedAt.getTime() / 1000);
      const startedAtSeconds = Math.floor(Date.parse(transaction.createdAt) / 1000);
      if (payload.aud !== clientId || payload.token_use !== "id"
        || !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp)
        || payload.iat < startedAtSeconds - CLOCK_SKEW_SECONDS
        || payload.iat > checkedAtSeconds + CLOCK_SKEW_SECONDS || payload.exp <= payload.iat
        || payload.exp <= Math.floor(now().getTime() / 1000)
        || typeof payload.sub !== "string" || !/^[\x21-\x7e]{1,128}$/.test(payload.sub)
        || typeof payload.email !== "string" || !/^[^\s\p{Cc}]{1,254}$/u.test(payload.email)
        || typeof payload.nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(payload.nonce)
        || !timingSafeEqual(Buffer.from(hashOpaqueIdentifier(payload.nonce), "hex"), Buffer.from(transaction.nonceHash, "hex"))) {
        throw new Error("Cognito ID token does not match the login transaction.");
      }

      if (reauthenticate && (!Number.isSafeInteger(payload.auth_time)
        // Cognito timestamps use whole seconds. The creation second cannot
        // establish whether authentication occurred before or after initiation.
        || payload.auth_time <= startedAtSeconds || payload.auth_time > payload.iat
        || payload.auth_time > Math.floor(now().getTime() / 1000))) {
        throw new Error("Cognito did not establish fresh authentication.");
      }
      const identity = Object.freeze({
        issuer,
        subject: payload.sub,
        email: payload.email,
        emailVerified: payload.email_verified === true,
      });
      validatedIdentities.set(identity, {
        tokens,
        ...(reauthenticate && { freshAuthenticatedAt: new Date(payload.auth_time * 1000).toISOString() }),
      });
      return identity;
    },

    async refreshSessionTokens({ serverTokenBundle, cognitoSubjectHash }) {
      const previous = JSON.parse(serverTokenBundle);
      if (typeof previous?.refresh_token !== "string" || !previous.refresh_token.length) {
        throw new Error("Cognito refresh credentials unavailable.");
      }
      const startedAt = Math.floor(now().getTime() / 1000);
      const response = await requestTokens({ grant_type: "refresh_token", refresh_token: previous.refresh_token });
      if (response.status === 400) {
        const failure = await readTokenJson(response);
        if (failure?.error === "invalid_grant") return undefined;
        throw new Error("Cognito refresh unavailable.");
      }
      const tokens = await readTokenResponse(response);
      if (tokens.refresh_token === undefined) tokens.refresh_token = previous.refresh_token;
      if (Object.values(tokens).some(token => typeof token !== "string" || !token.length)) {
        throw new Error("Cognito refreshed credentials unavailable.");
      }
      await verifyRefreshedToken(tokens.id_token, "id", cognitoSubjectHash, startedAt);
      await verifyRefreshedToken(tokens.access_token, "access", cognitoSubjectHash, startedAt);
      return JSON.stringify(tokens);
    },
  });
}
