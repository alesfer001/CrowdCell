import { ScopeError, SendOutcomeUnknownError, SessionBalanceError, SessionPolicyError, SessionStoreConflict } from "ckb-session-kit";

/**
 * How the pledge session code reads ckb-session-kit's errors. Packages only, no app imports,
 * so node --test runs it as is (pledgeSessionErrors.test.mjs).
 */

/**
 * Whether the session refused to pay, before anything was sent: it has expired or the
 * pledge is out of its scope (ScopeError), it can't cover the pledge or its fee
 * (SessionBalanceError), or the kit refused the transaction (SessionPolicyError). The wallet
 * can pay instead. A send whose outcome is unknown is not one of these.
 */
export function isSessionRefusal(err: unknown): boolean {
  return err instanceof ScopeError || err instanceof SessionBalanceError || err instanceof SessionPolicyError;
}

/**
 * A short message for an error from opening, closing or sweeping a session: the kit's
 * messages are written for developers. Anything not recognised keeps its own message.
 */
export function sessionErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof SendOutcomeUnknownError) {
    return "The node didn't confirm the transaction, and it may still go through. Wait a minute before trying again.";
  }
  if (err instanceof SessionStoreConflict) {
    return "This browser already holds a pledge session (opened in another tab?). Reload the page.";
  }
  if (err instanceof SessionBalanceError) {
    if (err.reason === "no-fee-cell") return "The session's fee cell has run out.";
    // Thrown before the wallet is asked to sign
    if (isNoOwnerCell(err)) {
      return "Your wallet's main address needs one plain CKB cell to sign this with. Send it a small amount and try again.";
    }
  }
  if (err instanceof SessionPolicyError) {
    if (err.reason === "session-already-open") return "This pledge session is already open. Reload the page to see it.";
    if (err.reason === "session-expired") return "Your pledge session has expired.";
    // closeSession by a wallet other than the one that opened the session, before any prompt
    if (err.reason === "wrong-signer") return "Connect the wallet that opened this session.";
  }
  if (err instanceof ScopeError && err.reason === "session-expired") return "Your pledge session has expired.";
  return err instanceof Error ? err.message : fallback;
}

/**
 * Whether an owner sweep (closing, or sweeping sessions back) was refused because the
 * wallet's main address holds no plain cell to prove ownership with. Nothing was signed.
 */
export function isNoOwnerCell(err: unknown): boolean {
  return err instanceof SessionBalanceError && err.reason === "no-owner-cell";
}
