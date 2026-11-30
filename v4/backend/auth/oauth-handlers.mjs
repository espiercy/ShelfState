import { createHash } from "node:crypto";
import {
  AUTH_BINDING_COOKIE,
  AUTH_TRANSACTION_SECONDS,
  CALLBACK_PATH,
  isLoginReturnPath,
  LOGIN_PATH,
  LOGIN_RETURN_PATHS,
} from "../../contracts/oauth.mjs";
import { createAuthTransaction, generateOpaqueIdentifier } from "../../contracts/identity-session.mjs";

const OPAQUE_VALUE = /^[A-Za-z0-9_-]{43}$/;
const RESPONSE_HEADERS = Object.freeze({
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
});

function bindingCookie(value, maxAge) {
  // The __Host- prefix enforces host-only storage and prevents domain-cookie
  // shadowing. Browsers require Path=/ for this prefix.
  return AUTH_BINDING_COOKIE + "=" + value + "; Path=/; Max-Age=" + maxAge
    + "; Secure; HttpOnly; SameSite=Lax";
}

const CLEAR_BINDING = bindingCookie("", 0);

function readBinding(cookies) {
  if (!Array.isArray(cookies)) return undefined;
  const values = [];
  for (const header of cookies) {
    if (typeof header !== "string" || header.length > 8192) return undefined;
    for (const cookie of header.split(/[;,]/)) {
      const separator = cookie.indexOf("=");
      if (separator >= 0 && cookie.slice(0, separator).trim() === AUTH_BINDING_COOKIE) {
        values.push(cookie.slice(separator + 1).trim());
      }
    }
  }
  return values.length === 1 && OPAQUE_VALUE.test(values[0]) ? values[0] : undefined;
}

function readQuery(raw) {
  if (typeof raw !== "string" || raw.length > 4096) {
    throw new Error("Invalid OAuth query.");
  }
  return new URLSearchParams(raw);
}

function response(statusCode, { location, cookie, error } = {}) {
  return {
    statusCode,
    headers: {
      ...RESPONSE_HEADERS,
      ...(location && { Location: location }),
      ...(error && { "Content-Type": "application/json" }),
    },
    ...(cookie && { cookies: [cookie] }),
    body: error ? JSON.stringify(error) : "",
    isBase64Encoded: false,
  };
}

function oauthFailure(statusCode = 400) {
  return response(statusCode, {
    cookie: CLEAR_BINDING,
    error: { code: "AUTH_FLOW_FAILED", message: "Unable to complete sign-in." },
  });
}

export function createOAuthHandlers({ authTransactions, provider, resolveAccount, now = () => new Date() }) {
  if (typeof resolveAccount !== "function") throw new TypeError("Account resolution is required.");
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
      const state = generateOpaqueIdentifier();
      const pkceVerifier = generateOpaqueIdentifier();
      const nonce = generateOpaqueIdentifier();
      const browserBinding = generateOpaqueIdentifier();
      const codeChallenge = createHash("sha256").update(pkceVerifier).digest("base64url");
      const createdAt = now();
      const expiresAt = new Date(createdAt.getTime() + AUTH_TRANSACTION_SECONDS * 1000);
      const transaction = createAuthTransaction({
        allowedReturnPaths: LOGIN_RETURN_PATHS,
        browserBinding,
        createdAt: createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        nonce,
        pkceVerifier,
        returnPath,
        state,
      });
      const location = provider.authorizationUrl({ state, codeChallenge, nonce });
      await authTransactions.createAuthTransaction(transaction);
      return response(303, { location, cookie: bindingCookie(browserBinding, AUTH_TRANSACTION_SECONDS) });
    } catch {
      return oauthFailure(503);
    }
  }

  // The result is private to the backend. The HTTP adapter exposes only a redirect.
  async function complete({ rawQueryString, cookies }) {
    const query = readQuery(rawQueryString);
    const states = query.getAll("state");
    const browserBinding = readBinding(cookies);
    if (states.length !== 1 || !OPAQUE_VALUE.test(states[0]) || !browserBinding) {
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

    const externalIdentity = await provider.exchangeAndValidate({ code: codes[0], transaction });
    if (now().getTime() >= Date.parse(transaction.expiresAt)) {
      throw new Error("OAuth transaction expired during validation.");
    }
    const account = await resolveAccount(externalIdentity);
    return Object.freeze({ externalIdentity, account, returnPath: transaction.returnPath });
  }

  async function handler(event) {
    if (event?.version === "2.0" && event.requestContext?.http?.method === "GET") {
      if (event.rawPath === LOGIN_PATH) return begin(event.rawQueryString);
      if (event.rawPath === CALLBACK_PATH) {
        try {
          const result = await complete(event);
          return response(303, { location: result.returnPath, cookie: CLEAR_BINDING });
        } catch {
          return oauthFailure();
        }
      }
    }
    return response(404, { error: { code: "NOT_FOUND", message: "Not found." } });
  }

  return Object.freeze({ handler, complete });
}

export function oauthUnavailable() {
  return oauthFailure(503);
}
