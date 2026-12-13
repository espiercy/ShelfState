import assert from "node:assert/strict";
import test from "node:test";
import { authTransactionKey, hashOpaqueIdentifier, sessionKey } from "../contracts/identity-session.mjs";
import { APPLICATION_ORIGIN, CALLBACK_PATH } from "../contracts/oauth.mjs";
import { belongsToBoundaryFixture, planBoundaryFixture, verifyBoundCallback } from "../scripts/verify-identity-boundary.mjs";

test("WP-013 plans exact fixture keys without persisting browser credentials", () => {
  const plan = planBoundaryFixture("synthetic-cognito-subject");
  assert.equal(plan.transaction.pk, authTransactionKey(plan.secrets.state));
  assert.equal(plan.transaction.browserBindingHash, hashOpaqueIdentifier(plan.secrets.browserBinding));
  assert.equal(plan.session.pk, sessionKey(plan.secrets.sessionIdentifier));
  assert.equal(plan.session.userId, plan.account.userId);
  assert.equal(plan.session.sessionVersion, plan.account.sessionVersion);
  assert.equal(plan.session.serverTokenBundle, "{}");
  const { pkceVerifier, ...journaledTransaction } = plan.transaction;
  const journal = JSON.stringify([plan.account, plan.session, journaledTransaction]);
  for (const value of Object.values(plan.secrets)) assert.ok(!journal.includes(value));
});

test("WP-013 intercepts exactly the callback for the planned state", () => {
  const { secrets: { state } } = planBoundaryFixture("synthetic-cognito-subject");
  const url = `${APPLICATION_ORIGIN}${CALLBACK_PATH}?state=${state}&code=owned-test-code`;
  assert.equal(verifyBoundCallback(url, state), url);
  assert.throws(() => verifyBoundCallback(url, "another-state"), /state differs/);
  assert.throws(() => verifyBoundCallback(`${url}&state=${state}`, state), /state differs/);
  assert.throws(() => verifyBoundCallback(url.replace(APPLICATION_ORIGIN, "https://example.invalid"), state), /origin differs/);
  assert.throws(() => verifyBoundCallback(`${url}&error=access_denied`, state), /authorization code/);
});

test("WP-013 cleanup accepts only owned rows through their planned state changes", () => {
  const now = Date.now();
  const { account, session, transaction } = planBoundaryFixture("synthetic-cognito-subject", now);
  const changed = new Date(now + 2000).toISOString();
  const { pkceVerifier, ...plannedTransaction } = transaction;
  assert.ok(belongsToBoundaryFixture({ ...account, status: "DISABLED", updatedAt: changed }, account));
  assert.ok(belongsToBoundaryFixture({ ...plannedTransaction, status: "USED", usedAt: changed }, plannedTransaction));
  assert.ok(belongsToBoundaryFixture({ ...session, lastActivityAt: changed }, session));
  assert.throws(() => belongsToBoundaryFixture({ ...account, role: "ADMIN" }, account), /Unexpected item/);
  assert.throws(() => belongsToBoundaryFixture({ ...session, csrfTokenHash: "a".repeat(64) }, session), /Unexpected item/);
});
