import { ccc } from "@ckb-ccc/core";
import type { CreatorLockScript } from "./types";

/**
 * Creator updates: short posts a campaign's creator publishes on-chain. Each one is a plain cell
 * (no type script) under the creator's own lock, so the creator can delete it and take its CKB back.
 *
 * Cell data: marker "CCUPDATE" [8], version u8 (1), campaign TypeID [32], then the text in UTF-8.
 * Keep in sync with off-chain/frontend/src/lib/campaignUpdates.ts.
 */
const MARKER = "4343555044415445";
const VERSION = "01";
const HEADER_BYTES = 8 + 1 + 32;

/** Longest update text accepted, in UTF-8 bytes */
export const MAX_UPDATE_BYTES = 2000;

/** How long a campaign's updates are served before the chain is asked again */
const CACHE_TTL_MS = 10_000;

/** Cells looked at per campaign. Anyone can put a cell under a creator's lock, so the scan is bounded. */
const MAX_CELLS_SCANNED = 300;

/** Inputs looked at to find the creator's: a wallet's own cells come first, and a hostile tx can have thousands */
const MAX_INPUTS_CHECKED = 50;

/** Authorship answers kept; they never change for a given cell */
const MAX_VERIFIED_ENTRIES = 5000;

/** Campaigns whose updates are kept in memory */
const MAX_CACHED_CAMPAIGNS = 500;

/** One update as the API returns it */
export interface CampaignUpdate {
  txHash: string;
  index: number;
  text: string;
  /** Block the update was published in */
  createdAt: string;
  /** Shannons locked in the cell, back to the creator when they delete it */
  capacity: string;
}

/** The parts of a CKB client the reader uses */
export type UpdatesClient = Pick<ccc.Client, "findCellsOnChain" | "getTransaction">;

/** The data prefix every update of a campaign starts with */
export function updateDataPrefix(campaignTypeId: string): string {
  return `0x${MARKER}${VERSION}${campaignTypeId.replace(/^0x/, "").toLowerCase()}`;
}

/** The text of an update cell for this campaign, or null when the data isn't one */
export function parseUpdateText(data: string, campaignTypeId: string): string | null {
  if (!data.toLowerCase().startsWith(updateDataPrefix(campaignTypeId))) return null;
  const bytes = ccc.bytesFrom(data).slice(HEADER_BYTES);
  if (bytes.length === 0 || bytes.length > MAX_UPDATE_BYTES) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Reads creator updates from the chain, with a short cache. Nothing is stored: the chain is the
 * source, so a restarted indexer has every update again.
 */
export class CampaignUpdatesReader {
  private readonly cache = new Map<string, { at: number; updates: Promise<CampaignUpdate[]> }>();
  /** Creating tx hash + creator lock hash -> block number when the creator signed it, null when not */
  private readonly verified = new Map<string, string | null>();

  constructor(
    private readonly client: UpdatesClient,
    private readonly now: () => number = Date.now,
  ) {}

  /** A campaign's updates, newest first */
  async list(campaignTypeId: string, creatorLock: CreatorLockScript): Promise<CampaignUpdate[]> {
    const key = campaignTypeId.toLowerCase();
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < CACHE_TTL_MS) return hit.updates;

    const entry = { at: this.now(), updates: this.read(campaignTypeId, creatorLock) };
    this.cache.delete(key);
    this.cache.set(key, entry);
    evictOldest(this.cache, MAX_CACHED_CAMPAIGNS);
    try {
      return await entry.updates;
    } catch (error) {
      if (this.cache.get(key) === entry) this.cache.delete(key);
      throw error;
    }
  }

  private async read(campaignTypeId: string, creatorLock: CreatorLockScript): Promise<CampaignUpdate[]> {
    const lock = ccc.Script.from({
      codeHash: creatorLock.codeHash,
      hashType: creatorLock.hashType as ccc.HashTypeLike,
      args: creatorLock.args,
    });
    const updates: CampaignUpdate[] = [];
    let scanned = 0;
    for await (const cell of this.client.findCellsOnChain(
      {
        script: lock,
        scriptType: "lock",
        scriptSearchMode: "exact",
        filter: { outputData: updateDataPrefix(campaignTypeId), outputDataSearchMode: "prefix" },
        withData: true,
      },
      "desc",
      100,
    )) {
      if (++scanned > MAX_CELLS_SCANNED) break;
      const text = cell.cellOutput.type ? null : parseUpdateText(cell.outputData, campaignTypeId);
      if (text === null) continue;
      const createdAt = await this.authoredAt(cell.outPoint.txHash, lock);
      if (createdAt === null) continue;
      updates.push({
        txHash: cell.outPoint.txHash,
        index: Number(cell.outPoint.index),
        text,
        createdAt,
        capacity: cell.cellOutput.capacity.toString(),
      });
    }
    return updates;
  }

  /**
   * The block a transaction landed in when it spends a cell of the creator's, else null. Creating
   * a cell under someone's lock needs no permission from them; spending one of their cells does,
   * so this is what proves the creator published the update. (A creator on an anyone-can-pay lock
   * isn't protected by this: such cells can be spent by others.)
   */
  private async authoredAt(txHash: string, lock: ccc.Script): Promise<string | null> {
    const key = `${txHash}:${lock.hash()}`;
    const known = this.verified.get(key);
    if (known !== undefined) return known;

    const response = await this.client.getTransaction(txHash);
    if (!response || response.blockNumber === undefined) {
      throw new Error(`Update transaction ${txHash} is not available`);
    }
    let signed = false;
    for (const { previousOutput } of response.transaction.inputs.slice(0, MAX_INPUTS_CHECKED)) {
      const previous = await this.client.getTransaction(previousOutput.txHash);
      if (!previous) throw new Error(`Transaction ${previousOutput.txHash} is not available`);
      if (previous.transaction.outputs[Number(previousOutput.index)]?.lock.eq(lock)) {
        signed = true;
        break;
      }
    }
    const result = signed ? response.blockNumber.toString() : null;
    this.verified.set(key, result);
    evictOldest(this.verified, MAX_VERIFIED_ENTRIES);
    return result;
  }
}

/** Drop the oldest entry once a map outgrows its limit (Map keeps insertion order) */
function evictOldest<V>(map: Map<string, V>, max: number): void {
  if (map.size <= max) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}
