import { ImageResponse } from "next/og";
import { fetchCampaignPreview } from "@/lib/campaignPreview";

export const alt = "CrowdCell campaign";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const INK = "#0c1119";
const PANEL = "#151c28";
const TEXT = "#f2f4f8";
const MUTED = "#8a95a8";
const BLUE = "#2e6bff";
const AMBER = "#f2a516";

/** The CrowdCell mark: the 3x3 grid from app/icon.svg */
const LOGO_COLORS = [MUTED, MUTED, BLUE, AMBER, AMBER, MUTED, AMBER, AMBER, AMBER];

/** Props Next passes to a route's Open Graph image */
interface OpengraphImageProps {
  params: Promise<{ id: string }>;
}

function Logo() {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
      <div style={{ display: "flex", flexWrap: "wrap", width: 52, gap: 4 }}>
        {LOGO_COLORS.map((color, i) => (
          <div key={i} style={{ width: 14, height: 14, borderRadius: 3, background: color }} />
        ))}
      </div>
      <div style={{ fontSize: 34, fontWeight: 700, letterSpacing: 2, color: TEXT }}>CROWDCELL</div>
    </div>
  );
}

/**
 * The image shown when a campaign link is shared: title, amount raised against
 * the goal and the campaign's status. Without the indexer it shows the plain
 * CrowdCell card so the link still gets a preview.
 */
export default async function OpengraphImage({ params }: OpengraphImageProps) {
  const { id } = await params;
  const preview = await fetchCampaignPreview(id);

  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: 72,
          background: INK,
          color: TEXT,
          fontFamily: "sans-serif",
        }}
      >
        <Logo />
        {preview ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 36 }}>
            <div
              style={{
                display: "flex",
                fontSize: preview.title.length > 50 ? 56 : 68,
                fontWeight: 700,
                lineHeight: 1.15,
                maxHeight: 2 * 1.15 * 68,
                overflow: "hidden",
              }}
            >
              {preview.title}
            </div>
            <div style={{ display: "flex", width: "100%", height: 20, borderRadius: 10, background: PANEL }}>
              <div
                style={{
                  width: `${Math.max(preview.progress, 1)}%`,
                  height: 20,
                  borderRadius: 10,
                  background: preview.progress >= 100 ? AMBER : BLUE,
                }}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
              <div style={{ display: "flex", alignItems: "baseline", gap: 16 }}>
                <span style={{ fontSize: 48, fontWeight: 700 }}>{preview.raisedCkb} CKB</span>
                <span style={{ fontSize: 32, color: MUTED }}>of {preview.goalCkb} CKB</span>
              </div>
              <div
                style={{
                  display: "flex",
                  fontSize: 28,
                  padding: "8px 22px",
                  borderRadius: 999,
                  border: `2px solid ${MUTED}`,
                  color: TEXT,
                }}
              >
                {preview.statusLabel}
              </div>
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", fontSize: 56, fontWeight: 700, lineHeight: 1.2, maxWidth: 900 }}>
            All-or-nothing crowdfunding on Nervos CKB
          </div>
        )}
        <div style={{ display: "flex", fontSize: 26, color: MUTED }}>
          Funds go to the creator if the goal is met, back to every backer if not.
        </div>
      </div>
    ),
    size,
  );
}
