// Unit tests for how the pledge session reads ckb-session-kit's errors (src/lib/pledgeSessionErrors.ts).
// No chain: node --test src/lib/pledgeSessionErrors.test.mjs   (Node 22.18+ runs the .ts import as is)
import { test } from "node:test";
import assert from "node:assert/strict";
import { ccc } from "@ckb-ccc/core";
import { ScopeError, SendOutcomeUnknownError, SessionBalanceError, SessionPolicyError } from "ckb-session-kit";
import { closeForgetsKey, fundingRefused, isSessionRefusal, sessionErrorMessage } from "./pledgeSessionErrors.ts";

const HASH = "0x" + "11".repeat(32);
// The node's JSON-RPC error as CCC wraps it
const rpc = (message, code = -301) => ({ message, code, data: "" });

test("open: a recognised node refusal forgets the key", () => {
  assert.equal(fundingRefused(new ccc.ErrorClientVerification(rpc("Verification failed"), "lock", 0, 5, "type", HASH)), true);
  assert.equal(fundingRefused(new ccc.ErrorClientResolveUnknown(rpc("Resolve failed Unknown"), { txHash: HASH, index: 0 })), true);
  assert.equal(fundingRefused(new Error("Client request error PoolIsFull: Transaction pool exceeded maximum size")), true);
  assert.equal(fundingRefused(new Error("Client request error PoolRejectedTransactionByMinFeeRate: fee too low")), true);
  assert.equal(fundingRefused(new Error("Client request error TransactionFailedToVerify: Verification failed")), true);
});

test("open: a funding that may still land keeps the key", () => {
  // The kit's status lookup failed too
  assert.equal(fundingRefused(new SendOutcomeUnknownError(HASH, new Error("timeout"))), false);
  // The node already has it
  assert.equal(fundingRefused(new ccc.ErrorClientDuplicatedTransaction(rpc("PoolRejectedDuplicatedTransaction"), HASH)), false);
  assert.equal(fundingRefused(new Error("Client request error PoolRejectedDuplicatedTransaction: already known")), false);
  // A send that timed out, rethrown by the kit after another node answered "unknown" (review M1)
  assert.equal(fundingRefused(new Error("The operation was aborted due to timeout")), false);
  assert.equal(fundingRefused(new TypeError("fetch failed")), false);
  assert.equal(fundingRefused(undefined), false);
});

test("pledge: the session running low or out of scope falls back to the wallet", () => {
  assert.equal(isSessionRefusal(new ScopeError("session expired", "session-expired")), true);
  assert.equal(isSessionRefusal(new ScopeError("over maxPerTx", "over-max-per-tx")), true);
  assert.equal(isSessionRefusal(new SessionBalanceError("not enough in the session")), true);
  assert.equal(isSessionRefusal(new SessionBalanceError("no key cell", "no-fee-cell")), true);
  assert.equal(isSessionRefusal(new SessionPolicyError("expired", "session-expired")), true);
});

test("pledge: a transaction the kit rejects is a bug and surfaces (review L6)", () => {
  assert.equal(isSessionRefusal(new SessionPolicyError("output 1 is under the session lock", "app-tx-shape")), false);
  assert.equal(isSessionRefusal(new SessionPolicyError("input 0 is under the owner's lock", "owner-lock-input")), false);
  assert.equal(isSessionRefusal(new SessionPolicyError("has a recipient", "session-has-recipient")), false);
  assert.equal(isSessionRefusal(new SendOutcomeUnknownError(HASH, new Error("timeout"))), false);
  assert.equal(isSessionRefusal(new Error("The session-funded pledge doesn't have the expected shape; nothing was sent.")), false);
});

test("close: the key is forgotten only after keyTx or nothingFound (review L4)", () => {
  assert.equal(closeForgetsKey({ sweepTx: HASH, keyTx: HASH }), true);
  assert.equal(closeForgetsKey({ keyTx: HASH }), true);
  assert.equal(closeForgetsKey({ nothingFound: true }), true);
  // Session cells swept, but no key cell found: keep the key for another Close
  assert.equal(closeForgetsKey({ sweepTx: HASH }), false);
  assert.equal(closeForgetsKey({ sweepTx: HASH, keyError: "Insufficient CKB" }), false);
  assert.equal(closeForgetsKey({ keyError: "Insufficient CKB" }), false);
});

test("close: a funding still settling gets a short message, not the kit's (review L5)", () => {
  const msg = sessionErrorMessage(new SessionBalanceError("the session's funding transaction is pending; close again in a minute", "not-indexed-yet"), "x");
  assert.match(msg, /Close again in a minute/);
  assert.doesNotMatch(msg, /funding transaction is pending/);
});

test("no-owner-cell names a concrete minimum, not \"a small amount\" (review M2)", () => {
  const msg = sessionErrorMessage(new SessionBalanceError("no plain cell", "no-owner-cell"), "x");
  assert.match(msg, /at least 63 CKB/);
  assert.doesNotMatch(msg, /small amount/);
});
