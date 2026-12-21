import { OPAQUE_BROWSER_VALUE } from "../../contracts/oauth.mjs";

export function readOpaqueCookie(cookies, name) {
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

export function response(statusCode, { location, cookies, json, requestId, retryAfter } = {}) {
  return {
    statusCode,
    headers: {
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      ...(location && { Location: location }),
      ...(json && { "Content-Type": "application/json" }),
      ...(requestId && { "X-Request-Id": requestId }),
      ...(retryAfter && { "Retry-After": String(retryAfter) }),
    },
    ...(cookies && { cookies }),
    body: json ? JSON.stringify(json) : "",
    isBase64Encoded: false,
  };
}
