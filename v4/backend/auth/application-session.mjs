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

export function createApplicationSessions({ sessions, accounts, provider, now = () => new Date() }) {
  async function authenticate(sessionIdentifier) {
    const session = await sessions.getValidSession({ sessionIdentifier, now: now() });
    if (!session) return undefined;

    const account = await accounts.getAccount(session.userId);
    const checkedAt = now();
    if (account?.status !== "ACTIVE" || account.sessionVersion !== session.sessionVersion
      || !isSessionValid(session, checkedAt)) return undefined;
    return { session, account, checkedAt };
  }

  async function authenticateMutation({ sessionIdentifier, csrfToken }) {
    const authenticated = await authenticate(sessionIdentifier);
    if (!authenticated) return { failure: "unauthenticated" };
    if (typeof csrfToken !== "string" || !OPAQUE_BROWSER_VALUE.test(csrfToken)
      || !timingSafeEqual(Buffer.from(hashOpaqueIdentifier(csrfToken), "hex"),
        Buffer.from(authenticated.session.csrfTokenHash, "hex"))) return { failure: "forbidden" };
    return authenticated;
  }

  async function getClaimedSession(sessionIdentifier, tokenRefresh) {
    const authenticated = await authenticate(sessionIdentifier);
    if (authenticated?.session.tokenRefresh === tokenRefresh) return authenticated.session;
    return undefined;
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
      const { session, failure } = await authenticateMutation({ sessionIdentifier, csrfToken });
      if (failure) return failure;
      const revoked = allSessions
        ? await accounts.incrementSessionVersion({ userId: session.userId, expectedVersion: session.sessionVersion })
        : await sessions.deleteSession({ session, now: now() });
      return revoked ? "revoked" : "unauthenticated";
    },

    async refresh({ sessionIdentifier, csrfToken }) {
      const { session, failure } = await authenticateMutation({ sessionIdentifier, csrfToken });
      if (failure) return failure;
      const claimed = await sessions.claimTokenRefresh({ session, now: now() });
      if (!claimed) return await authenticate(sessionIdentifier) ? "refresh-conflict" : "unauthenticated";

      const beforeExchange = await getClaimedSession(sessionIdentifier, claimed.tokenRefresh);
      if (!beforeExchange) return "unauthenticated";
      const serverTokenBundle = await provider.refreshSessionTokens(beforeExchange);

      const current = await getClaimedSession(sessionIdentifier, claimed.tokenRefresh);
      if (!current) return "unauthenticated";
      if (serverTokenBundle === undefined) {
        // An explicit invalid grant requires a new sign-in for this session.
        await sessions.deleteSession({ session: current, now: now() });
        return "unauthenticated";
      }
      const saved = await sessions.completeTokenRefresh({ session: current, serverTokenBundle, now: now() });
      // Global logout changes the Account separately. Even if it wins during the
      // write, the stored session retains its obsolete version and cannot authorize.
      if (!await authenticate(sessionIdentifier)) return "unauthenticated";
      return saved ? "refreshed" : "refresh-conflict";
    },
  });
}
