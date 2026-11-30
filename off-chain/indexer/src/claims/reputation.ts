import type { ccc } from "@ckb-ccc/core";
import { campaignClaimScripts } from "./config";
import {
  CROWDCELL_CAMPAIGN_FUNDED_CLAIM_SCHEMA_HASH,
  parseCrowdcellCampaignFundedClaimPayload,
} from "./schema";

/**
 * How long a creator's count is reused before the claims are read again. A new claim lands a few blocks after its
 * campaign finalizes, so a card can show the old count for up to this long.
 */
export const REPUTATION_TTL_MS = 10 * 60 * 1000;

/** How long to wait before reading a creator's claims again after a failed read. */
export const REPUTATION_RETRY_MS = 60 * 1000;

/** Reads the live claims of one subject DID from one issuer, as the Vellum SDK's `readClaims` does. */
export type FundedClaimReader = (props: {
  client: ccc.Client;
  scripts: typeof campaignClaimScripts;
  filter: { subject: { did: string }; issuerDid: string; schemaHash: ccc.HexLike };
}) => Promise<{ claims: Array<{ payload: unknown }> }>;

const sdkReadClaims: FundedClaimReader = async (props) => {
  const { readClaims } = await import("@usevellum/sdk");
  return (readClaims as unknown as FundedClaimReader)(props);
};

/**
 * Creator reputation for campaign cards: how many campaigns each creator DID has had funded, counted from the live
 * `crowdcell.campaign-funded.v1` claims that CrowdCell's own issuer DID wrote to it. Claims from any other issuer are
 * ignored, since anyone can write a similar claim under their own DID. Each campaign counts once.
 *
 * Counts are refreshed in the background, so API responses never wait on the chain. A creator whose claims can't
 * be read keeps the last count it had.
 */
export class CreatorReputation {
  private readonly counts = new Map<string, { count: number; at: number }>();
  private readonly failedAt = new Map<string, number>();
  private refreshing = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  /**
   * @param getCreatorDids the verified creator DIDs of the indexed campaigns
   */
  constructor(
    private readonly client: ccc.Client,
    private readonly issuerDid: string,
    private readonly getCreatorDids: () => Iterable<string>,
    private readonly readClaims: FundedClaimReader = sdkReadClaims,
    private readonly now: () => number = Date.now,
  ) {}

  /** Funded-campaign count for a creator DID, or null while it hasn't been read yet. */
  fundedCount(did: string | null | undefined): number | null {
    if (!did) return null;
    return this.counts.get(did)?.count ?? null;
  }

  /** Read the claims of every creator DID not read in the last {@link REPUTATION_TTL_MS}. */
  async refresh(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      for (const did of new Set(this.getCreatorDids())) {
        const known = this.counts.get(did);
        if (known && this.now() - known.at < REPUTATION_TTL_MS) continue;
        const failed = this.failedAt.get(did);
        if (failed !== undefined && this.now() - failed < REPUTATION_RETRY_MS) continue;
        try {
          this.counts.set(did, { count: await this.countFunded(did), at: this.now() });
          this.failedAt.delete(did);
        } catch (error) {
          this.failedAt.set(did, this.now());
          console.warn(`Vellum reputation: could not read claims for ${did}:`, error instanceof Error ? error.message : error);
        }
      }
    } finally {
      this.refreshing = false;
    }
  }

  start(intervalMs: number): void {
    this.stop();
    const run = () => void this.refresh().catch((error) => console.error("Vellum reputation refresh failed:", error));
    run();
    this.timer = setInterval(run, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async countFunded(did: string): Promise<number> {
    const { claims } = await this.readClaims({
      client: this.client,
      scripts: campaignClaimScripts,
      filter: {
        subject: { did },
        issuerDid: this.issuerDid,
        schemaHash: CROWDCELL_CAMPAIGN_FUNDED_CLAIM_SCHEMA_HASH,
      },
    });
    const campaigns = new Set<string>();
    for (const claim of claims) {
      try {
        campaigns.add(parseCrowdcellCampaignFundedClaimPayload(claim.payload).campaign_type_id);
      } catch {
        // A malformed payload doesn't count
      }
    }
    return campaigns.size;
  }
}
