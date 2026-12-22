/** How long the card waits for Google Fonts before using the default font */
const FONT_FETCH_TIMEOUT_MS = 3000;

/** Seconds a fetched font is reused before Google Fonts is asked again */
const FONT_REVALIDATE_SECONDS = 86400;

/** A font in the shape `ImageResponse` takes */
export interface OgFont {
  name: string;
  data: ArrayBuffer;
  weight: 400 | 600 | 700;
  style: "normal";
}

/**
 * Load one Google font weight for an Open Graph image, cut down to the characters in `text`.
 * Returns null when Google Fonts can't be reached, so the card still renders in the default font.
 */
export async function loadOgFont(name: string, weight: OgFont["weight"], text: string): Promise<OgFont | null> {
  const init = () => ({
    signal: AbortSignal.timeout(FONT_FETCH_TIMEOUT_MS),
    next: { revalidate: FONT_REVALIDATE_SECONDS },
  });
  try {
    const params = new URLSearchParams({ family: `${name}:wght@${weight}`, text });
    const css = await fetch(`https://fonts.googleapis.com/css2?${params}`, init());
    if (!css.ok) return null;
    // Without a browser User-Agent Google serves TrueType, which ImageResponse can read (woff2 it can't)
    const url = (await css.text()).match(/src: url\((.+?)\) format\('(?:truetype|opentype)'\)/)?.[1];
    if (!url) return null;
    const font = await fetch(url, init());
    if (!font.ok) return null;
    return { name, data: await font.arrayBuffer(), weight, style: "normal" };
  } catch {
    return null;
  }
}
