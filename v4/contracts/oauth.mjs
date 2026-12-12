import { DEV_COGNITO_LOGIN } from "./cognito-login.mjs";

export const LOGIN_PATH = "/api/v1/auth/login";
export const CALLBACK_PATH = new URL(DEV_COGNITO_LOGIN.callbackUrl).pathname;
export const APPLICATION_ORIGIN = new URL(DEV_COGNITO_LOGIN.callbackUrl).origin;
export const CURRENT_SESSION_PATH = "/api/v1/auth/session";
export const SESSION_REFRESH_PATH = "/api/v1/auth/session/refresh";
export const REAUTHENTICATE_PATH = "/api/v1/auth/reauthenticate";
export const LOGOUT_PATH = "/api/v1/auth/logout";
export const GLOBAL_LOGOUT_PATH = "/api/v1/auth/logout-all";
export const LOGIN_RETURN_PATHS = Object.freeze(["/"]);
export const AUTH_TRANSACTION_SECONDS = 10 * 60;
export const AUTH_BINDING_COOKIE = "__Host-shelfstate-v4-auth-binding";
export const SESSION_COOKIE = "__Host-shelfstate-v4-session";
export const CSRF_COOKIE = "__Host-shelfstate-v4-csrf";
export const CSRF_HEADER = "x-csrf-token";
export const OPAQUE_BROWSER_VALUE = /^[A-Za-z0-9_-]{43}$/;

export function isLoginReturnPath(path) {
  return LOGIN_RETURN_PATHS.includes(path);
}
