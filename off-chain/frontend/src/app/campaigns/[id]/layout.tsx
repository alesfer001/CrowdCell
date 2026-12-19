import type { Metadata } from "next";
import { fetchCampaignPreview } from "@/lib/campaignPreview";

/** Props Next passes to the campaign route's layout and metadata */
interface CampaignLayoutProps {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}

/**
 * Link-preview metadata for a campaign page: its title, how much it has raised
 * and the start of its description. Falls back to the site-wide metadata when
 * the indexer can't be reached.
 */
export async function generateMetadata({ params }: Omit<CampaignLayoutProps, "children">): Promise<Metadata> {
  const { id } = await params;
  const preview = await fetchCampaignPreview(id);
  if (!preview) return {};

  const title = `${preview.title} · CrowdCell`;
  const summary = `${preview.raisedCkb} of ${preview.goalCkb} CKB raised · ${preview.statusLabel}`;
  const description = preview.description ? `${summary}. ${preview.description}` : summary;

  return {
    title,
    description,
    openGraph: { title, description, type: "website", siteName: "CrowdCell" },
    twitter: { card: "summary_large_image", title, description },
  };
}

/**
 * The campaign page itself is a client component; this layout only adds its metadata.
 */
export default function CampaignLayout({ children }: CampaignLayoutProps) {
  return children;
}
