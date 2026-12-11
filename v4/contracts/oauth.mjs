import { DEV_COGNITO_LOGIN } from "./cognito-login.mjs";

export const LOGIN_PATH = "/api/v1/auth/login";
export const CALLBACK_PATH = new URL(DEV_COGNITO_LOGIN.callbackUrl).pathname;
export const CURRENT_SESSION_PATH = "/api/v1/auth/session";
export const LOGIN_RETURN_PATHS = Object.freeze(["/"]);
export const AUTH_TRANSACTION_SECONDS = 10 * 60;
export const AUTH_BINDING_COOKIE = "__Host-shelfstate-v4-auth-binding";
export const SESSION_COOKIE = "__Host-shelfstate-v4-session";

export function isLoginReturnPath(path) {
  return LOGIN_RETURN_PATHS.includes(path);
}
