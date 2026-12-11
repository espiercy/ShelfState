import { timingSafeEqual } from "node:crypto";
import {
  createSession,
  generateOpaqueIdentifier,
  hashOpaqueIdentifier,
  isSessionValid,
  SESSION_ABSOLUTE_MILLISECONDS,
  SESSION_IDLE_MILLISECONDS,
} from "../../contracts/identity-session.mjs";
import { OPAQUE_BROWSER_VALUE } from "../../contracts/oauth.mjs";

export function createApplicationSessions({ sessions, accounts, now = () => new Date() }) {
  async function authenticate(sessionIdentifier) {
    const session = await sessions.getValidSession({ sessionIdentifier, now: now() });
    if (!session) return undefined;

    const account = await accounts.getAccount(session.userId);
    const checkedAt = now();
    if (account?.status !== "ACTIVE" || account.sessionVersion !== session.sessionVersion
      || !isSessionValid(session, checkedAt)) return undefined;
    return { session, account, checkedAt };
  }

  return Object.freeze({
    async issue({ account, cognitoSubject, serverTokenBundle }) {
      if (account?.status !== "ACTIVE") throw new Error("Account is unavailable for session issuance.");
      const created = now();
      const sessionIdentifier = generateOpaqueIdentifier();
      const csrfToken = generateOpaqueIdentifier();
      await sessions.createSession(createSession({
        absoluteExpiresAt: new Date(created.getTime() + SESSION_ABSOLUTE_MILLISECONDS).toISOString(),
        // This timestamps application sign-in. Fresh-auth proof is a separate flow.
        authenticatedAt: created.toISOString(),
        cognitoSubject,
        createdAt: created.toISOString(),
        csrfToken,
        idleExpiresAt: new Date(created.getTime() + SESSION_IDLE_MILLISECONDS).toISOString(),
        serverTokenBundle,
        sessionIdentifier,
        // Preserve the version observed by the callback. Authorization checks
        // the current account version even when issuance races global logout.
        sessionVersion: account.sessionVersion,
        userId: account.userId,
      }));
      return { sessionIdentifier, csrfToken };
    },

    async current(sessionIdentifier) {
      const authenticated = await authenticate(sessionIdentifier);
      if (!authenticated) return undefined;
      const { session, account, checkedAt } = authenticated;
      if (!await sessions.recordSessionActivity({ session, now: checkedAt })
        || now().getTime() >= Date.parse(session.absoluteExpiresAt)) return undefined;
      return { userId: account.userId, role: account.role };
    },

    async logout({ sessionIdentifier, csrfToken, allSessions = false }) {
      const authenticated = await authenticate(sessionIdentifier);
      if (!authenticated) return "unauthenticated";
      const { session } = authenticated;
      if (typeof csrfToken !== "string" || !OPAQUE_BROWSER_VALUE.test(csrfToken)
        || !timingSafeEqual(Buffer.from(hashOpaqueIdentifier(csrfToken), "hex"), Buffer.from(session.csrfTokenHash, "hex"))) {
        return "forbidden";
      }
      const revoked = allSessions
        ? await accounts.incrementSessionVersion({ userId: session.userId, expectedVersion: session.sessionVersion })
        : await sessions.deleteSession({ session, now: now() });
      return revoked ? "revoked" : "unauthenticated";
    },
  });
}
