import { ccc } from "@ckb-ccc/core";
import { ScopeError, SendOutcomeUnknownError, SessionBalanceError, SessionPolicyError, SessionStoreConflict } from "ckb-session-kit";

/**
 * How the pledge session code reads ckb-session-kit's errors. Packages only, no app imports,
 * so node --test runs it as is (pledgeSessionErrors.test.mjs).
 */

/** A node's refusal of a transaction: it is not in the pool and won't be (not a duplicate) */
const NODE_REFUSAL =
  /PoolIsFull|PoolRejected(?!DuplicatedTransaction)\w*|TransactionFailedToResolve|TransactionFailedToVerify|TransactionExpired/;

/**
 * Whether a failed session funding certainly isn't on its way, so its key can be forgotten:
 * only a refusal recognised here (CCC's error classes, or the node's refusal codes). The kit
 * rethrows the send's own error when its status lookup answered "unknown", which a
 * load-balanced RPC can answer for a transaction another of its nodes just took, so a
 * timeout or any other error keeps the key, and Close settles it later. Forgetting a key
 * whose funding then lands loses its fee cell for good; keeping one costs a Close.
 */
export function fundingRefused(err: unknown): boolean {
  if (err instanceof SendOutcomeUnknownError) return false;
  if (
    err instanceof ccc.ErrorClientVerification ||
    err instanceof ccc.ErrorClientResolveUnknown ||
    err instanceof ccc.ErrorClientRBFRejected ||
    err instanceof ccc.ErrorClientMaxFeeRateExceeded // CCC's own check: never sent
  ) {
    return true;
  }
  if (err instanceof ccc.ErrorClientDuplicatedTransaction) return false;
  return NODE_REFUSAL.test(err instanceof Error ? err.message : String(err));
}

/**
 * Whether the session refused to pay, before anything was sent: it has expired or the
 * pledge is out of its scope (ScopeError), or it can't cover the pledge or its fee
 * (SessionBalanceError). The wallet can pay instead. Not the kit refusing the page's
 * transaction (SessionPolicyError "app-tx-shape", "owner-lock-input",
 * "session-has-recipient"): that is a bug here, so it surfaces as an error rather than
 * every pledge quietly going to the wallet. A send whose outcome is unknown is not one of
 * these either.
 */
export function isSessionRefusal(err: unknown): boolean {
  return (
    err instanceof ScopeError ||
    err instanceof SessionBalanceError ||
    (err instanceof SessionPolicyError && err.reason === "session-expired")
  );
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
    // closeSession, before anything is sent: the funding is pending, or the indexer is behind
    if (err.reason === "not-indexed-yet") {
      return "The node hasn't caught up with this session yet (its funding may still be confirming). Close again in a minute.";
    }
    // Thrown before the wallet is asked to sign. The cell must hold at least what a cell under
    // the wallet's lock occupies: 63 CKB for JoyID or Omnilock (22-byte args), 61 for a
    // standard secp256k1 address (20-byte args). The sweep's fee comes from the session cells.
    if (isNoOwnerCell(err)) {
      return "Your wallet's main address needs one plain CKB cell to sign this with. Send it at least 63 CKB (61 for a standard CKB address), wait for it to arrive, and try again. Nothing was signed.";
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

/**
 * Whether a Close leaves nothing under the session key, so the key can be forgotten: the
 * kit's rule is "only after keyTx or nothingFound". A sweep alone (no key cell found, say
 * one a pledge just made isn't indexed yet) or a keyError keeps it for another Close.
 */
export function closeForgetsKey(result: { keyTx?: string; nothingFound?: true }): boolean {
  return result.keyTx !== undefined || result.nothingFound === true;
}
