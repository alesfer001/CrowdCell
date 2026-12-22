import assert from "node:assert/strict";
import { test } from "node:test";
import { ccc } from "@ckb-ccc/core";
import { CampaignUpdatesReader, MAX_UPDATE_BYTES, parseUpdateText, type UpdatesClient } from "../src/campaignUpdates";
import { updateDataHex } from "../../frontend/src/lib/campaignUpdates";

const CAMPAIGN = `0x${"ab".repeat(32)}`;
const OTHER_CAMPAIGN = `0x${"cd".repeat(32)}`;
const hash = (byte: string) => `0x${byte.repeat(32)}` as ccc.Hex;
const lock = (byte: string) => ({ codeHash: hash("11"), hashType: "type", args: `0x${byte.repeat(20)}` });
const CREATOR = lock("22");
const STRANGER = lock("33");

/** A fake chain: `funding` txs hold one plain cell each, `updates` spend one and create an update */
function chain(updates: { tx: string; spends: ReturnType<typeof lock>; data: string; block?: bigint }[]) {
  const txs = new Map<string, unknown>();
  const cells = updates.map(({ tx, spends, data, block = 100n }, i) => {
    const funding = `0xee${i.toString(16).padStart(62, "0")}` as ccc.Hex;
    txs.set(funding, { transaction: ccc.Transaction.from({ outputs: [{ capacity: 1n, lock: spends as never }], outputsData: ["0x"] }), blockNumber: 1n });
    const transaction = ccc.Transaction.from({
      inputs: [{ previousOutput: { txHash: funding, index: 0 } }],
      outputs: [{ capacity: 500n, lock: CREATOR as never }],
      outputsData: [data],
    });
    txs.set(tx, { transaction, blockNumber: block });
    return ccc.Cell.from({ outPoint: { txHash: tx, index: 0 }, cellOutput: transaction.outputs[0], outputData: data });
  });
  let searches = 0;
  const client = {
    async *findCellsOnChain() {
      searches++;
      yield* cells;
    },
    getTransaction: async (txHash: string) => txs.get(txHash),
  } as unknown as UpdatesClient;
  return { client, txs, searches: () => searches };
}

test("reads what the frontend writes, line breaks and Chinese included", async () => {
  const text = "Week 1\n\n第一周完成";
  const { client } = chain([{ tx: hash("a1"), spends: CREATOR, data: updateDataHex(CAMPAIGN, text), block: 42n }]);
  const { updates } = await new CampaignUpdatesReader(client).list(CAMPAIGN, CREATOR);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].text, text);
  assert.equal(updates[0].createdAt, "42");
});

test("attack: a stranger's cell under the creator's lock is not shown", async () => {
  const { client } = chain([
    { tx: hash("a1"), spends: STRANGER, data: updateDataHex(CAMPAIGN, "Send CKB to my new address") },
    { tx: hash("a2"), spends: CREATOR, data: updateDataHex(CAMPAIGN, "Real update") },
  ]);
  const { updates } = await new CampaignUpdatesReader(client).list(CAMPAIGN, CREATOR);
  assert.deepEqual(updates.map((u) => u.text), ["Real update"]);
});

test("ignores other campaigns, empty, oversized and invalid text", () => {
  assert.equal(parseUpdateText(updateDataHex(OTHER_CAMPAIGN, "hi"), CAMPAIGN), null);
  assert.equal(parseUpdateText(updateDataHex(CAMPAIGN, "  "), CAMPAIGN), null);
  assert.equal(parseUpdateText(updateDataHex(CAMPAIGN, "x".repeat(MAX_UPDATE_BYTES + 1)), CAMPAIGN), null);
  assert.equal(parseUpdateText(`${updateDataHex(CAMPAIGN, "x")}ff`, CAMPAIGN), null);
  assert.equal(parseUpdateText("0x", CAMPAIGN), null);
});

test("attack: a flood of fakes newer than the real update delays it but can't hide it", async () => {
  const tx = (i: number) => `0x${(i + 1).toString(16).padStart(64, "0")}` as ccc.Hex;
  const fakes = Array.from({ length: 450 }, (_, i) => ({ tx: tx(i), spends: STRANGER, data: updateDataHex(CAMPAIGN, "x") }));
  const { client } = chain([...fakes, { tx: hash("a2"), spends: CREATOR, data: updateDataHex(CAMPAIGN, "Real update") }]);
  let now = 0;
  const reader = new CampaignUpdatesReader(client, () => now);
  const first = await reader.list(CAMPAIGN, CREATOR);
  assert.deepEqual(first, { updates: [], partial: true });
  let last = first;
  for (let i = 0; i < 10 && last.partial; i++) {
    now += 11_000;
    last = await reader.list(CAMPAIGN, CREATOR);
  }
  assert.deepEqual(last.updates.map((u) => u.text), ["Real update"]);
  assert.equal(last.partial, false);
});

test("one cell that can't be checked doesn't take the others down, and is retried", async () => {
  let now = 0;
  const { client, txs } = chain([
    { tx: hash("a1"), spends: CREATOR, data: updateDataHex(CAMPAIGN, "unreachable for now") },
    { tx: hash("a2"), spends: CREATOR, data: updateDataHex(CAMPAIGN, "fine") },
  ]);
  const reader = new CampaignUpdatesReader(client, () => now);
  const saved = txs.get(hash("a1"));
  txs.delete(hash("a1"));
  const broken = await reader.list(CAMPAIGN, CREATOR);
  assert.deepEqual([broken.updates.map((u) => u.text), broken.partial], [["fine"], true]);
  txs.set(hash("a1"), saved);
  now += 11_000;
  const healed = await reader.list(CAMPAIGN, CREATOR);
  assert.deepEqual([healed.updates.length, healed.partial], [2, false]);
});

test("callers share one read, even one that outlasts the cache", async () => {
  let now = 0;
  const { client, searches } = chain([{ tx: hash("a1"), spends: CREATOR, data: updateDataHex(CAMPAIGN, "hi") }]);
  const reader = new CampaignUpdatesReader(client, () => now);
  const first = reader.list(CAMPAIGN, CREATOR);
  now += 60_000;
  await Promise.all([first, reader.list(CAMPAIGN, CREATOR)]);
  await reader.list(CAMPAIGN, CREATOR);
  assert.equal(searches(), 1);
  now += 11_000;
  await reader.list(CAMPAIGN, CREATOR);
  assert.equal(searches(), 2);
});
