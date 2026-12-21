import { timingSafeEqual } from "node:crypto";
import {
  createSession,
  FRESH_AUTH_MILLISECONDS,
  generateOpaqueIdentifier,
  hashIdentitySubject,
  hashOpaqueIdentifier,
  isSessionFresh,
  isSessionValid,
  parseSession,
  SESSION_ABSOLUTE_MILLISECONDS,
  SESSION_IDLE_MILLISECONDS,
} from "../../contracts/identity-session.mjs";
import { OPAQUE_BROWSER_VALUE } from "../../contracts/oauth.mjs";

const authenticatedPrincipals = new WeakSet();

export function isAuthenticatedPrincipal(value) {
  return authenticatedPrincipals.has(value);
}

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

  async function getReauthenticationSession(sessionIdentifier, reauthSessionHash) {
    if (!sessionIdentifier || hashOpaqueIdentifier(sessionIdentifier) !== reauthSessionHash) return undefined;
    return (await authenticate(sessionIdentifier))?.session;
  }

  async function usePrincipal(account, use) {
    const { userId, role, sessionVersion } = account;
    const principal = Object.freeze({ userId, role, sessionVersion });
    authenticatedPrincipals.add(principal);
    try {
      return await use(principal);
    } finally {
      authenticatedPrincipals.delete(principal);
    }
  }

  return Object.freeze({
    // Scope the server-only principal to an authenticated operation.
    async withAuthenticatedPrincipal(sessionIdentifier, use) {
      const authenticated = await authenticate(sessionIdentifier);
      if (!authenticated) return undefined;
      return usePrincipal(authenticated.account, use);
    },

    async withAuthenticatedMutation(credentials, use) {
      const { account, failure } = await authenticateMutation(credentials);
      if (failure) return { failure };
      return { result: await usePrincipal(account, use) };
    },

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

    authenticateMutation,
    getReauthenticationSession,

    async requireFreshMutation(credentials) {
      const { session, account, failure } = await authenticateMutation(credentials);
      if (failure) return { failure };
      if (!isSessionFresh(session, now())) return { failure: "fresh-auth-required" };
      return { principal: { userId: account.userId, role: account.role, sessionVersion: account.sessionVersion } };
    },

    async reauthenticate({ sessionIdentifier, transaction, externalIdentity }) {
      const session = await getReauthenticationSession(sessionIdentifier, transaction.reauthSessionHash);
      const authenticatedAt = provider.freshAuthenticationTime(externalIdentity);
      if (!session || !authenticatedAt || hashIdentitySubject(externalIdentity.subject) !== session.cognitoSubjectHash) return undefined;

      const mapping = await accounts.getIdentityMap(externalIdentity.subject);
      const checkedAt = now();
      const freshUntil = Math.min(Date.parse(authenticatedAt) + FRESH_AUTH_MILLISECONDS,
        Date.parse(session.idleExpiresAt), Date.parse(session.absoluteExpiresAt));
      if (mapping?.status !== "ACTIVE" || mapping.issuer !== externalIdentity.issuer || mapping.userId !== session.userId
        || checkedAt.getTime() >= Date.parse(transaction.expiresAt) || checkedAt.getTime() >= freshUntil) return undefined;

      const nextIdentifier = generateOpaqueIdentifier();
      const csrfToken = generateOpaqueIdentifier();
      const sessionIdHash = hashOpaqueIdentifier(nextIdentifier);
      const { tokenRefresh, ...previous } = session;
      const replacement = parseSession({
        ...previous,
        pk: `SESSION#${sessionIdHash}`,
        sessionIdHash,
        csrfTokenHash: hashOpaqueIdentifier(csrfToken),
        serverTokenBundle: provider.serverTokenBundle(externalIdentity),
        freshAuthenticatedAt: authenticatedAt,
        freshAuthExpiresAt: new Date(freshUntil).toISOString(),
      });
      if (!await sessions.rotateSession({ session, replacement, now: checkedAt })) return undefined;
      // A concurrent global logout can advance the Account while the session
      // transaction commits. The replacement keeps the original version.
      const current = await authenticate(nextIdentifier);
      if (!current || !isSessionFresh(current.session, now()) || now().getTime() >= Date.parse(transaction.expiresAt)) return undefined;
      return { sessionIdentifier: nextIdentifier, csrfToken, absoluteExpiresAt: replacement.absoluteExpiresAt };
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
