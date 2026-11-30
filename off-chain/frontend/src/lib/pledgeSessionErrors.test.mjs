// Unit tests for how the pledge session reads ckb-session-kit's errors (src/lib/pledgeSessionErrors.ts).
// No chain: node --test src/lib/pledgeSessionErrors.test.mjs   (Node 22.18+ runs the .ts import as is)
import { test } from "node:test";
import assert from "node:assert/strict";
import { ccc } from "@ckb-ccc/core";
import { SendOutcomeUnknownError } from "ckb-session-kit";
import { fundingRefused } from "./pledgeSessionErrors.ts";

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
