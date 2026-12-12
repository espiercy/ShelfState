import { createHash } from "node:crypto";
import {
  APPLICATION_ORIGIN,
  AUTH_BINDING_COOKIE,
  AUTH_TRANSACTION_SECONDS,
  CALLBACK_PATH,
  CSRF_COOKIE,
  CSRF_HEADER,
  CURRENT_SESSION_PATH,
  GLOBAL_LOGOUT_PATH,
  isLoginReturnPath,
  LOGIN_PATH,
  LOGIN_RETURN_PATHS,
  LOGOUT_PATH,
  OPAQUE_BROWSER_VALUE,
  REAUTHENTICATE_PATH,
  SESSION_COOKIE,
  SESSION_REFRESH_PATH,
} from "../../contracts/oauth.mjs";
import { createAuthTransaction, generateOpaqueIdentifier, SESSION_ABSOLUTE_MILLISECONDS } from "../../contracts/identity-session.mjs";

const SESSION_COOKIE_SECONDS = SESSION_ABSOLUTE_MILLISECONDS / 1000;
const RESPONSE_HEADERS = Object.freeze({
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
});

function hostCookie(name, value, maxAge) {
  // The __Host- prefix enforces host-only storage and prevents domain-cookie
  // shadowing. Browsers require Path=/ for this prefix.
  return name + "=" + value + "; Path=/; Max-Age=" + maxAge
    + "; Secure" + (name === CSRF_COOKIE ? "" : "; HttpOnly") + "; SameSite=Lax";
}

const CLEAR_BINDING = hostCookie(AUTH_BINDING_COOKIE, "", 0);

function readOpaqueCookie(cookies, name) {
  if (!Array.isArray(cookies)) return undefined;
  const values = [];
  for (const header of cookies) {
    if (typeof header !== "string" || header.length > 8192) return undefined;
    for (const cookie of header.split(/[;,]/)) {
      const separator = cookie.indexOf("=");
      if (separator >= 0 && cookie.slice(0, separator).trim() === name) {
        values.push(cookie.slice(separator + 1).trim());
      }
    }
  }
  return values.length === 1 && OPAQUE_BROWSER_VALUE.test(values[0]) ? values[0] : undefined;
}

function readQuery(raw) {
  if (typeof raw !== "string" || raw.length > 4096) {
    throw new Error("Invalid OAuth query.");
  }
  return new URLSearchParams(raw);
}

function response(statusCode, { location, cookies, json } = {}) {
  return {
    statusCode,
    headers: {
      ...RESPONSE_HEADERS,
      ...(location && { Location: location }),
      ...(json && { "Content-Type": "application/json" }),
    },
    ...(cookies && { cookies }),
    body: json ? JSON.stringify(json) : "",
    isBase64Encoded: false,
  };
}

function oauthFailure(statusCode = 400) {
  return response(statusCode, {
    cookies: [CLEAR_BINDING],
    json: { code: "AUTH_FLOW_FAILED", message: "Unable to complete sign-in." },
  });
}

function sessionUnavailable() {
  return response(503, { json: { code: "SESSION_UNAVAILABLE", message: "Session unavailable." } });
}

function authRequired() {
  return response(401, { json: { code: "AUTH_REQUIRED", message: "Authentication required." } });
}

function requestForbidden() {
  return response(403, { json: { code: "REQUEST_FORBIDDEN", message: "Request forbidden." } });
}

function isSessionMutationRequest(event) {
  return event?.version === "2.0" && event.requestContext?.http?.method === "POST"
    && [LOGOUT_PATH, GLOBAL_LOGOUT_PATH, SESSION_REFRESH_PATH, REAUTHENTICATE_PATH].includes(event.rawPath);
}

export function createOAuthHandlers({ authTransactions, applicationSessions, provider, resolveAccount, now = () => new Date() }) {
  if (typeof resolveAccount !== "function") throw new TypeError("Account resolution is required.");
  async function prepareAuthorization(returnPath, reauthSession) {
    const state = generateOpaqueIdentifier();
    const pkceVerifier = generateOpaqueIdentifier();
    const nonce = generateOpaqueIdentifier();
    const browserBinding = generateOpaqueIdentifier();
    const codeChallenge = createHash("sha256").update(pkceVerifier).digest("base64url");
    const createdAt = now();
    const expiresAt = new Date(Math.min(createdAt.getTime() + AUTH_TRANSACTION_SECONDS * 1000,
      reauthSession ? Date.parse(reauthSession.idleExpiresAt) : Infinity));
    const transaction = createAuthTransaction({
      allowedReturnPaths: LOGIN_RETURN_PATHS,
      browserBinding,
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      nonce,
      pkceVerifier,
      returnPath,
      reauthSessionHash: reauthSession?.sessionIdHash,
      state,
    });
    const location = provider.authorizationUrl({ state, codeChallenge, nonce, reauthenticate: Boolean(reauthSession) });
    await authTransactions.createAuthTransaction(transaction);
    const cookieSeconds = Math.ceil((expiresAt.getTime() - createdAt.getTime()) / 1000);
    return { location, cookies: [hostCookie(AUTH_BINDING_COOKIE, browserBinding, cookieSeconds)] };
  }

  async function begin(rawQueryString) {
    let returnPath;
    try {
      const query = readQuery(rawQueryString);
      const returnedPaths = query.getAll("returnTo");
      returnPath = returnedPaths[0] ?? LOGIN_RETURN_PATHS[0];
      if (returnedPaths.length > 1 || !isLoginReturnPath(returnPath)) return oauthFailure();
    } catch {
      return oauthFailure();
    }

    try {
      return response(303, await prepareAuthorization(returnPath));
    } catch {
      return oauthFailure(503);
    }
  }

  // The result is private to the backend. The HTTP adapter issues the redirect and cookies.
  async function complete({ rawQueryString, cookies }) {
    const query = readQuery(rawQueryString);
    const states = query.getAll("state");
    const browserBinding = readOpaqueCookie(cookies, AUTH_BINDING_COOKIE);
    if (states.length !== 1 || !OPAQUE_BROWSER_VALUE.test(states[0]) || !browserBinding) {
      throw new Error("OAuth callback did not bind to a login attempt.");
    }

    // A bound callback is terminal even when Cognito returns an error or the
    // exchange fails. Only the conditional writer can obtain the verifier.
    const transaction = await authTransactions.consumeAuthTransaction({
      browserBinding,
      now: now(),
      state: states[0],
    });
    const codes = query.getAll("code");
    if (query.has("error") || /%(?![a-f\d]{2})/i.test(rawQueryString)
      || codes.length !== 1 || !/^[\x21-\x7e]{1,2048}$/.test(codes[0])
      || now().getTime() >= Date.parse(transaction.expiresAt)
      || !isLoginReturnPath(transaction.returnPath)) {
      throw new Error("OAuth callback rejected.");
    }

    const sessionIdentifier = transaction.reauthSessionHash ? readOpaqueCookie(cookies, SESSION_COOKIE) : undefined;
    if (transaction.reauthSessionHash
      && (!await applicationSessions.getReauthenticationSession(sessionIdentifier, transaction.reauthSessionHash)
        || now().getTime() >= Date.parse(transaction.expiresAt))) throw new Error("Reauthentication session unavailable.");

    const externalIdentity = await provider.exchangeAndValidate({ code: codes[0], transaction });
    if (now().getTime() >= Date.parse(transaction.expiresAt)) {
      throw new Error("OAuth transaction expired during validation.");
    }
    if (transaction.reauthSessionHash) {
      const reauthenticated = await applicationSessions.reauthenticate({ sessionIdentifier, transaction, externalIdentity });
      if (!reauthenticated) throw new Error("Reauthentication rejected.");
      return Object.freeze({ reauthenticated, returnPath: transaction.returnPath });
    }
    const account = await resolveAccount(externalIdentity);
    if (now().getTime() >= Date.parse(transaction.expiresAt)) {
      throw new Error("OAuth transaction expired during account resolution.");
    }
    return Object.freeze({ externalIdentity, account, returnPath: transaction.returnPath });
  }

  async function currentSession(event) {
    const sessionIdentifier = readOpaqueCookie(event.cookies, SESSION_COOKIE);
    const fetchSite = event.headers?.["sec-fetch-site"];
    // A navigation from another origin must not extend the session's idle window.
    if (sessionIdentifier && fetchSite !== "cross-site" && fetchSite !== "same-site") {
      try {
        const principal = await applicationSessions.current(sessionIdentifier);
        if (principal) return response(200, { json: principal });
      } catch {
        return sessionUnavailable();
      }
    }
    return authRequired();
  }

  async function mutateSession(event) {
    if (event.headers?.origin !== APPLICATION_ORIGIN) return requestForbidden();
    const sessionIdentifier = readOpaqueCookie(event.cookies, SESSION_COOKIE);
    if (!sessionIdentifier) return authRequired();

    try {
      const credentials = { sessionIdentifier, csrfToken: event.headers[CSRF_HEADER] };
      if (event.rawPath === REAUTHENTICATE_PATH) {
        const { session, failure } = await applicationSessions.authenticateMutation(credentials);
        if (failure === "forbidden") return requestForbidden();
        if (failure) return authRequired();
        const { location, cookies } = await prepareAuthorization(LOGIN_RETURN_PATHS[0], session);
        return response(200, { cookies, json: { authorizationUrl: location } });
      }
      const outcome = event.rawPath === SESSION_REFRESH_PATH
        ? await applicationSessions.refresh(credentials)
        : await applicationSessions.logout({ ...credentials, allSessions: event.rawPath === GLOBAL_LOGOUT_PATH });
      if (outcome === "forbidden") return requestForbidden();
      if (outcome === "refreshed") return response(204);
      if (outcome === "refresh-conflict") {
        return response(409, { json: { code: "REFRESH_CONFLICT", message: "Refresh could not proceed." } });
      }
      if (outcome !== "revoked") return authRequired();
      return response(204, { cookies: [hostCookie(SESSION_COOKIE, "", 0), hostCookie(CSRF_COOKIE, "", 0)] });
    } catch {
      return sessionUnavailable();
    }
  }

  async function handler(event) {
    if (isSessionMutationRequest(event)) return mutateSession(event);
    if (event?.version === "2.0" && event.requestContext?.http?.method === "GET") {
      if (event.rawPath === LOGIN_PATH) return begin(event.rawQueryString);
      if (event.rawPath === CALLBACK_PATH) {
        let result;
        try {
          result = await complete(event);
        } catch {
          return oauthFailure();
        }
        try {
          const { sessionIdentifier, csrfToken, absoluteExpiresAt } = result.reauthenticated ?? await applicationSessions.issue({
            account: result.account,
            cognitoSubject: result.externalIdentity.subject,
            serverTokenBundle: provider.serverTokenBundle(result.externalIdentity),
          });
          const cookieSeconds = absoluteExpiresAt
            ? Math.max(0, Math.floor((Date.parse(absoluteExpiresAt) - now().getTime()) / 1000)) : SESSION_COOKIE_SECONDS;
          return response(303, {
            location: result.returnPath,
            cookies: [
              CLEAR_BINDING,
              hostCookie(SESSION_COOKIE, sessionIdentifier, cookieSeconds),
              hostCookie(CSRF_COOKIE, csrfToken, cookieSeconds),
            ],
          });
        } catch {
          return oauthFailure(503);
        }
      }
      if (event.rawPath === CURRENT_SESSION_PATH) return currentSession(event);
    }
    return response(404, { json: { code: "NOT_FOUND", message: "Not found." } });
  }

  return Object.freeze({ handler, complete });
}

export function oauthUnavailable(event) {
  if (isSessionMutationRequest(event)
    || (event?.version === "2.0" && event.rawPath === CURRENT_SESSION_PATH && event.requestContext?.http?.method === "GET")) {
    return sessionUnavailable();
  }
  return oauthFailure(503);
}
