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

/** Updates returned per campaign, newest first */
const MAX_UPDATES = 100;

/**
 * Transaction lookups one read may make. Anyone can put cells under a creator's lock, so checking
 * them is bounded; answers are kept, so the next read carries on where this one stopped and a
 * flood of fakes delays older updates rather than hiding them.
 */
const MAX_LOOKUPS_PER_READ = 200;

/** Cells listed per read, checked or not. Listing is cheap: 100 to a request. */
const MAX_CELLS_LISTED = 5000;

/** Inputs looked at to find the creator's. The frontend makes sure one of theirs is among them. */
const MAX_INPUTS_CHECKED = 10;

/** Authorship answers kept; they never change for a given cell */
const MAX_VERIFIED_ENTRIES = 20_000;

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

/** A campaign's updates, and whether some cells are still unchecked (a lookup failed, or too many at once) */
export interface CampaignUpdateList {
  updates: CampaignUpdate[];
  partial: boolean;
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
  /** `at` is when the read finished; null while it runs */
  private readonly cache = new Map<string, { at: number | null; list: Promise<CampaignUpdateList> }>();
  /** Creating tx hash + creator lock hash -> block number when the creator signed it, null when not */
  private readonly verified = new Map<string, string | null>();

  constructor(
    private readonly client: UpdatesClient,
    private readonly now: () => number = Date.now,
  ) {}

  /** A campaign's updates, newest first. Callers share one read while it runs and for the cache's life. */
  async list(campaignTypeId: string, creatorLock: CreatorLockScript): Promise<CampaignUpdateList> {
    const key = campaignTypeId.toLowerCase();
    const hit = this.cache.get(key);
    if (hit && (hit.at === null || this.now() - hit.at < CACHE_TTL_MS)) return hit.list;

    const entry: { at: number | null; list: Promise<CampaignUpdateList> } = {
      at: null,
      list: this.read(campaignTypeId, creatorLock),
    };
    this.cache.delete(key);
    this.cache.set(key, entry);
    evictOldest(this.cache, MAX_CACHED_CAMPAIGNS);
    try {
      return await entry.list;
    } catch (error) {
      if (this.cache.get(key) === entry) this.cache.delete(key);
      throw error;
    } finally {
      entry.at = this.now();
    }
  }

  private async read(campaignTypeId: string, creatorLock: CreatorLockScript): Promise<CampaignUpdateList> {
    const lock = ccc.Script.from({
      codeHash: creatorLock.codeHash,
      hashType: creatorLock.hashType as ccc.HashTypeLike,
      args: creatorLock.args,
    });
    const lockHash = lock.hash();
    const updates: CampaignUpdate[] = [];
    const budget = { lookups: MAX_LOOKUPS_PER_READ };
    let partial = false;
    let listed = 0;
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
      if (updates.length >= MAX_UPDATES) break;
      if (++listed > MAX_CELLS_LISTED) {
        partial = true;
        break;
      }
      const text = cell.cellOutput.type ? null : parseUpdateText(cell.outputData, campaignTypeId);
      if (text === null) continue;

      const { txHash } = cell.outPoint;
      const key = `${txHash}:${lockHash}`;
      let createdAt = this.verified.get(key);
      if (createdAt === undefined) {
        // Out of lookups: keep going, since older cells may already have an answer
        if (budget.lookups <= 0) {
          partial = true;
          continue;
        }
        try {
          createdAt = await this.authoredAt(txHash, lock, budget);
        } catch (error) {
          // One cell that can't be checked must not take the others down with it
          console.warn(`Could not check update ${txHash}:`, error);
          partial = true;
          continue;
        }
        this.verified.set(key, createdAt);
        evictOldest(this.verified, MAX_VERIFIED_ENTRIES);
      }
      if (createdAt === null) continue;
      updates.push({
        txHash,
        index: Number(cell.outPoint.index),
        text,
        createdAt,
        capacity: cell.cellOutput.capacity.toString(),
      });
    }
    return { updates, partial };
  }

  /**
   * The block a transaction landed in when it spends a cell of the creator's, else null. Creating
   * a cell under someone's lock needs no permission from them; spending one of their cells does.
   *
   * What this proves is that the creator's wallet signed the transaction. It can't tell whether
   * they read what they signed (a phishing site could slip an update in), and it doesn't hold for
   * a creator on an anyone-can-pay lock, whose cells others can spend.
   */
  private async authoredAt(txHash: string, lock: ccc.Script, budget: { lookups: number }): Promise<string | null> {
    budget.lookups--;
    const response = await this.client.getTransaction(txHash);
    if (!response || response.blockNumber === undefined) {
      throw new Error("transaction is not available");
    }
    for (const { previousOutput } of response.transaction.inputs.slice(0, MAX_INPUTS_CHECKED)) {
      budget.lookups--;
      const previous = await this.client.getTransaction(previousOutput.txHash);
      if (!previous) throw new Error(`input transaction ${previousOutput.txHash} is not available`);
      if (previous.transaction.outputs[Number(previousOutput.index)]?.lock.eq(lock)) {
        return response.blockNumber.toString();
      }
    }
    return null;
  }
}

/** Drop the oldest entry once a map outgrows its limit (Map keeps insertion order) */
function evictOldest<V>(map: Map<string, V>, max: number): void {
  if (map.size <= max) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}
