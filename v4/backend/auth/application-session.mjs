import {
  createSession,
  generateOpaqueIdentifier,
  isSessionValid,
  SESSION_ABSOLUTE_MILLISECONDS,
  SESSION_IDLE_MILLISECONDS,
} from "../../contracts/identity-session.mjs";

export function createApplicationSessions({ sessions, accounts, now = () => new Date() }) {
  return Object.freeze({
    async issue({ account, cognitoSubject, serverTokenBundle }) {
      if (account?.status !== "ACTIVE") throw new Error("Account is unavailable for session issuance.");
      const created = now();
      const sessionIdentifier = generateOpaqueIdentifier();
      await sessions.createSession(createSession({
        absoluteExpiresAt: new Date(created.getTime() + SESSION_ABSOLUTE_MILLISECONDS).toISOString(),
        // This timestamps application sign-in. Fresh-auth proof is a separate flow.
        authenticatedAt: created.toISOString(),
        cognitoSubject,
        createdAt: created.toISOString(),
        csrfToken: generateOpaqueIdentifier(),
        idleExpiresAt: new Date(created.getTime() + SESSION_IDLE_MILLISECONDS).toISOString(),
        serverTokenBundle,
        sessionIdentifier,
        sessionVersion: account.sessionVersion,
        userId: account.userId,
      }));
      return sessionIdentifier;
    },

    async current(sessionIdentifier) {
      const session = await sessions.getValidSession({ sessionIdentifier, now: now() });
      if (!session) return undefined;

      const account = await accounts.getAccount(session.userId);
      const checkedAt = now();
      if (account?.status !== "ACTIVE" || account.sessionVersion !== session.sessionVersion
        || !isSessionValid(session, checkedAt)) return undefined;

      if (!await sessions.recordSessionActivity({ session, now: checkedAt })
        || now().getTime() >= Date.parse(session.absoluteExpiresAt)) return undefined;
      return { userId: account.userId, role: account.role };
    },
  });
}
