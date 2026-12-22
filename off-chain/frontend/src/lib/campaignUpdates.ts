import { ccc } from "@ckb-ccc/core";
import { transactionUsesLockInput } from "./vellum";

/**
 * Creator updates, published on-chain as plain cells under the creator's own lock.
 * Cell data: marker "CCUPDATE" [8], version u8 (1), campaign TypeID [32], then the text in UTF-8.
 * Keep in sync with off-chain/indexer/src/campaignUpdates.ts.
 */
const MARKER_AND_VERSION = "434355504441544501";

/** Longest update text the indexer shows, in UTF-8 bytes */
export const MAX_UPDATE_BYTES = 2000;

/** Inputs the indexer looks at to see that the creator published an update */
const MAX_INPUTS_CHECKED = 10;

/** A campaign's updates; `partial` when the indexer couldn't check some cells yet */
export interface CampaignUpdateList {
  updates: CampaignUpdate[];
  partial: boolean;
}

/** One update from the indexer */
export interface CampaignUpdate {
  txHash: string;
  index: number;
  text: string;
  /** Block the update was published in */
  createdAt: string;
  /** Shannons locked in the update's cell */
  capacity: string;
}

/** Length of an update's text in UTF-8 bytes, as it is stored */
export function updateTextBytes(text: string): number {
  return new TextEncoder().encode(text.trim()).length;
}

/** Cell data for an update on a campaign */
export function updateDataHex(campaignTypeId: string, text: string): string {
  const body = ccc.hexFrom(new TextEncoder().encode(text.trim())).slice(2);
  return `0x${MARKER_AND_VERSION}${campaignTypeId.replace(/^0x/, "").toLowerCase()}${body}`;
}

/** Shannons an update locks under this lock: exactly what its cell occupies */
export function updateDeposit(lock: ccc.ScriptLike, campaignTypeId: string, text: string): bigint {
  const output = ccc.CellOutput.from({ capacity: 0, lock });
  const dataBytes = (updateDataHex(campaignTypeId, text).length - 2) / 2;
  return ccc.fixedPointFrom(output.occupiedSize + dataBytes);
}

/** Publish an update from the creator's wallet; returns the transaction hash */
export async function sendCampaignUpdate(signer: ccc.Signer, campaignTypeId: string, text: string): Promise<string> {
  const lock = (await signer.getRecommendedAddressObj()).script;
  const tx = ccc.Transaction.from({
    outputs: [{ capacity: updateDeposit(lock, campaignTypeId, text), lock }],
    outputsData: [updateDataHex(campaignTypeId, text)],
  });
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, 1000);
  // The indexer takes an update as the creator's only when it spends one of the creator's cells
  const checked = ccc.Transaction.from({ inputs: tx.inputs.slice(0, MAX_INPUTS_CHECKED) });
  if (!(await transactionUsesLockInput(signer.client, checked, lock))) {
    throw new Error("The update has to be paid from the address that created the campaign. Move some CKB to it and try again.");
  }
  return signer.sendTransaction(tx);
}

/** Delete an update and send its CKB back to the wallet; returns the transaction hash */
export async function sendDeleteUpdate(signer: ccc.Signer, update: CampaignUpdate): Promise<string> {
  const lock = (await signer.getRecommendedAddressObj()).script;
  const tx = ccc.Transaction.from({
    inputs: [{ previousOutput: { txHash: update.txHash, index: update.index } }],
    outputs: [{ capacity: BigInt(update.capacity), lock }],
    outputsData: ["0x"],
  });
  await tx.completeFeeChangeToOutput(signer, 0, 1000);
  return signer.sendTransaction(tx);
}
