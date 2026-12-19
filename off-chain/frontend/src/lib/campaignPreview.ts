import { Campaign } from "./types";
import { shannonsToCKB, getEffectiveStatusLabel, getFundingProgress } from "./utils";

/** How long a link preview waits for the indexer; a sleeping Render instance takes longer to wake. */
const PREVIEW_FETCH_TIMEOUT_MS = 4000;

/** Seconds a fetched campaign is reused for previews before the indexer is asked again. */
const PREVIEW_REVALIDATE_SECONDS = 300;

/** Longest description kept in a preview, in characters. */
const PREVIEW_DESCRIPTION_MAX = 160;

/** What a link preview shows about one campaign */
export interface CampaignPreview {
  title: string;
  description: string;
  raisedCkb: string;
  goalCkb: string;
  /** Percent of the goal pledged, capped at 100 for drawing the bar */
  progress: number;
  statusLabel: string;
}

/**
 * Fetch a campaign for a link preview on the server. Returns null when the
 * campaign doesn't exist or the indexer doesn't answer in time, so the caller
 * can fall back to the site-wide preview instead of failing the page.
 */
export async function fetchCampaignPreview(id: string): Promise<CampaignPreview | null> {
  // The production env value has carried a trailing newline before.
  const apiBase = (process.env.NEXT_PUBLIC_API_URL || "http://localhost:3001").trim();
  try {
    const res = await fetch(`${apiBase}/campaigns/${encodeURIComponent(id)}`, {
      signal: AbortSignal.timeout(PREVIEW_FETCH_TIMEOUT_MS),
      next: { revalidate: PREVIEW_REVALIDATE_SECONDS },
    });
    if (!res.ok) return null;
    return toCampaignPreview((await res.json()) as Campaign);
  } catch {
    return null;
  }
}

/**
 * Turn an indexer campaign into the text and numbers a preview shows.
 */
export function toCampaignPreview(campaign: Campaign): CampaignPreview {
  const description = (campaign.description ?? "").replace(/\s+/g, " ").trim();
  return {
    title: campaign.title?.trim() || "Untitled campaign",
    description:
      description.length > PREVIEW_DESCRIPTION_MAX
        ? `${description.slice(0, PREVIEW_DESCRIPTION_MAX - 1).trimEnd()}…`
        : description,
    raisedCkb: shannonsToCKB(campaign.totalPledged),
    goalCkb: shannonsToCKB(campaign.fundingGoal),
    progress: Math.min(100, getFundingProgress(campaign.totalPledged, campaign.fundingGoal)),
    statusLabel: getEffectiveStatusLabel(campaign.effectiveStatus ?? "active"),
  };
}
