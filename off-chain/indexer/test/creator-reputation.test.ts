import assert from "node:assert/strict";
import { test } from "node:test";
import type { ccc } from "@ckb-ccc/core";
import { CreatorReputation, REPUTATION_RETRY_MS, REPUTATION_TTL_MS, type FundedClaimReader } from "../src/claims/reputation";

const ISSUER = "did:ckb:issuer";
const ALICE = "did:ckb:alice";
const BOB = "did:ckb:bob";

const claim = (typeIdByte: string) => ({
  payload: {
    campaign_type_id: `0x${typeIdByte.repeat(32)}`,
    campaign_title: "Community solar",
    campaign_creation_tx_hash: `0x${"22".repeat(32)}`,
    finalization_tx_hash: `0x${"33".repeat(32)}`,
    funding_goal: "100000000000",
    total_pledged: "125000000000",
    funded_at: 2_000_000_000,
  },
});

/** A fake reader with fixed claims per DID; records every call. */
function reader(byDid: Record<string, Array<{ payload: unknown }>>, failFor: Set<string> = new Set()) {
  const calls: Array<{ did: string; issuerDid: string }> = [];
  const read: FundedClaimReader = async ({ filter }) => {
    calls.push({ did: filter.subject.did, issuerDid: filter.issuerDid });
    if (failFor.has(filter.subject.did)) throw new Error("rpc down");
    return { claims: byDid[filter.subject.did] ?? [] };
  };
  return { read, calls };
}

const client = {} as ccc.Client;

test("counts each funded campaign once, reading only CrowdCell's issuer", async () => {
  const { read, calls } = reader({ [ALICE]: [claim("11"), claim("12"), claim("11")], [BOB]: [] });
  const rep = new CreatorReputation(client, ISSUER, () => [ALICE, BOB, ALICE], read);
  assert.equal(rep.fundedCount(ALICE), null);
  await rep.refresh();
  assert.equal(rep.fundedCount(ALICE), 2);
  assert.equal(rep.fundedCount(BOB), 0);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.issuerDid === ISSUER));
});

test("no DID gives no count", () => {
  const rep = new CreatorReputation(client, ISSUER, () => [], reader({}).read);
  assert.equal(rep.fundedCount(null), null);
  assert.equal(rep.fundedCount(undefined), null);
});

test("a malformed payload doesn't count", async () => {
  const { read } = reader({ [ALICE]: [claim("11"), { payload: { campaign_type_id: "nope" } }, { payload: null }] });
  const rep = new CreatorReputation(client, ISSUER, () => [ALICE], read);
  await rep.refresh();
  assert.equal(rep.fundedCount(ALICE), 1);
});

test("reuses a count until the TTL passes", async () => {
  let now = 1_000;
  const byDid = { [ALICE]: [claim("11")] };
  const { read, calls } = reader(byDid);
  const rep = new CreatorReputation(client, ISSUER, () => [ALICE], read, () => now);
  await rep.refresh();
  byDid[ALICE].push(claim("12"));
  now += REPUTATION_TTL_MS - 1;
  await rep.refresh();
  assert.equal(calls.length, 1);
  assert.equal(rep.fundedCount(ALICE), 1);
  now += 1;
  await rep.refresh();
  assert.equal(calls.length, 2);
  assert.equal(rep.fundedCount(ALICE), 2);
});

test("a failed read keeps the last count, waits before retrying, and doesn't stop the others", async () => {
  let now = 0;
  const failing = new Set<string>();
  const byDid = { [ALICE]: [claim("11")], [BOB]: [claim("21")] };
  const { read, calls } = reader(byDid, failing);
  const rep = new CreatorReputation(client, ISSUER, () => [ALICE, BOB], read, () => now);
  await rep.refresh();
  failing.add(ALICE);
  byDid[BOB].push(claim("22"));
  now += REPUTATION_TTL_MS;
  await rep.refresh();
  assert.equal(rep.fundedCount(ALICE), 1);
  assert.equal(rep.fundedCount(BOB), 2);

  const aliceReads = () => calls.filter((c) => c.did === ALICE).length;
  const before = aliceReads();
  now += REPUTATION_RETRY_MS - 1;
  await rep.refresh();
  assert.equal(aliceReads(), before);
  now += 1;
  await rep.refresh();
  assert.equal(aliceReads(), before + 1);
});
