import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1.";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_LENGTH = 2048;

export function createLibraryCursorCodec(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new TypeError("Library cursors require a 32-byte key.");
  const secret = Buffer.from(key);
  const context = scope => Buffer.from(JSON.stringify(["ShelfState Library cursor v1", ...scope]));

  return Object.freeze({
    encode(scope, position) {
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv("aes-256-gcm", secret, nonce);
      cipher.setAAD(context(scope));
      const body = Buffer.concat([cipher.update(JSON.stringify(position), "utf8"), cipher.final()]);
      return VERSION + Buffer.concat([nonce, body, cipher.getAuthTag()]).toString("base64url");
    },

    decode(scope, cursor) {
      if (typeof cursor !== "string" || cursor.length > MAX_LENGTH || !cursor.startsWith(VERSION)) return undefined;
      const encoded = cursor.slice(VERSION.length);
      const bytes = Buffer.from(encoded, "base64url");
      if (bytes.length <= NONCE_BYTES + TAG_BYTES || bytes.toString("base64url") !== encoded) return undefined;

      try {
        const decipher = createDecipheriv("aes-256-gcm", secret, bytes.subarray(0, NONCE_BYTES));
        decipher.setAAD(context(scope));
        decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
        const body = Buffer.concat([decipher.update(bytes.subarray(NONCE_BYTES, -TAG_BYTES)), decipher.final()]);
        return JSON.parse(body.toString("utf8"));
      } catch {
        return undefined;
      }
    },
  });
}
