import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createAccount, createIdentityMap, normalizeInvitationEmail } from "../../contracts/identity-session.mjs";
import { PersistenceConflictError } from "../persistence/identity-account-repository.mjs";
import { isValidatedExternalIdentity } from "./cognito-oauth.mjs";

const retryDelays = [0, 25, 75, 150];
const denied = () => new Error("Unable to resolve account.");

export function createAccountProvisioner({ repository, issuer, now = () => new Date() }) {
  async function readBoundAccount(identity) {
    const mapping = await repository.getIdentityMap(identity.subject);
    if (!mapping) return undefined;
    // A legacy subject-only item cannot prove issuer ownership. It still
    // occupies this identity's key and must never cause fresh provisioning.
    if (mapping.issuer !== issuer || mapping.status !== "ACTIVE") throw denied();
    const account = await repository.getAccount(mapping.userId);
    if (account?.status !== "ACTIVE") throw denied();
    return Object.freeze({
      userId: account.userId, role: account.role, status: account.status, sessionVersion: account.sessionVersion,
    });
  }

  return async function resolveAccount(identity) {
    if (!isValidatedExternalIdentity(identity) || identity.issuer !== issuer) throw denied();
    let userId;
    for (const wait of retryDelays) {
      if (wait) await delay(wait);
      const linked = await readBoundAccount(identity);
      if (linked) return linked;
      if (identity.emailVerified !== true) throw denied();
      const email = normalizeInvitationEmail(identity.email);
      const invitation = await repository.getInvitation(email);
      const createdAt = now().toISOString();
      if (invitation?.status !== "PENDING" || invitation.createdAt > createdAt || invitation.expiresAt <= createdAt) {
        // The same subject may have won between the map and invitation reads.
        const winner = await readBoundAccount(identity);
        if (winner) return winner;
        throw denied();
      }

      userId ??= randomUUID();
      const account = createAccount({ createdAt, userId });
      const identityMap = createIdentityMap({ createdAt, issuer, subject: identity.subject, userId });
      try {
        await repository.provisionInvitedAccount({ account, identityMap, invitation });
      } catch (error) {
        if (error instanceof PersistenceConflictError) continue;
        throw error;
      }
      const established = await readBoundAccount(identity);
      if (established) return established;
      throw denied();
    }
    const winner = await readBoundAccount(identity);
    if (winner) return winner;
    throw denied();
  };
}
