import { UA } from './http.js';

const ID_RE = /(?:^|\/)(track|album|playlist|artist)\/([A-Za-z0-9]{22})/;

export const isSpotifyUrl = (raw) => {
  try {
    const host = new URL(raw).hostname.replace(/^www\./, '');
    return host === 'open.spotify.com' || host === 'spotify.com' || host.endsWith('spotify.link');
  } catch {
    return false;
  }
};

export const parseSpotifyUrl = (raw) => {
  try {
    const match = new URL(raw).pathname.match(ID_RE);
    if (match) return { type: match[1], id: match[2] };
  } catch {
    // not a URL
  }
  return null;
};

// spotify.link short links redirect to open.spotify.com — follow once.
export async function expandSpotifyLink(raw) {
  try {
    const res = await fetch(raw, {
      redirect: 'follow',
      headers: { 'user-agent': UA },
      signal: AbortSignal.timeout(15000),
    });
    return res.url || raw;
  } catch {
    return raw;
  }
}

// Track metadata from the public embed page — no Spotify API token needed at all.
export async function spotifyTrackMeta(trackId) {
  try {
    const res = await fetch(`https://open.spotify.com/embed/track/${trackId}`, {
      headers: { 'user-agent': UA, 'accept-language': 'en' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!match) return null;
    const entity = JSON.parse(match[1])?.props?.pageProps?.state?.data?.entity;
    if (!entity?.name) return null;
    const ms =
      typeof entity.duration === 'number' ? entity.duration : entity.duration?.totalMilliseconds;
    return {
      name: entity.name,
      artists: (entity.artists || []).map((a) => a?.name).filter(Boolean),
      durationSec: ms ? Math.round(ms / 1000) : undefined,
    };
  } catch (err) {
    console.error('spotify meta failed:', err.message);
    return null;
  }
}

// Album cover via public oEmbed (unauthenticated) — returns an image URL.
export async function spotifyCoverUrl(trackId) {
  try {
    const res = await fetch(
      `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${trackId}`)}`,
      { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15000) }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data.thumbnail_url || null;
  } catch {
    return null;
  }
}

const INNERTUBE_KEY = 'AIzaSyC9XL3ZjWddXya6X74dJoCTL-WEYFDNX30';
const INNERTUBE_CONTEXT = {
  client: { clientName: 'WEB_REMIX', clientVersion: '1.20240403.01.00', hl: 'en', gl: 'US' },
};

// Deep-search a JSON tree for the first video id.
const findVideoId = (node) => {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findVideoId(item);
      if (found) return found;
    }
    return null;
  }
  if (node && typeof node === 'object') {
    if (typeof node.videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(node.videoId)) {
      return node.videoId;
    }
    for (const value of Object.values(node)) {
      const found = findVideoId(value);
      if (found) return found;
    }
  }
  return null;
};

// YouTube Music search without any API key: public InnerTube endpoint first,
// plain YouTube results page as fallback.
export async function ytMusicSearch(query) {
  try {
    const res = await fetch(
      `https://music.youtube.com/youtubei/v1/search?key=${INNERTUBE_KEY}&prettyPrint=false`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': UA, referer: 'https://music.youtube.com/' },
        body: JSON.stringify({ context: INNERTUBE_CONTEXT, query }),
        signal: AbortSignal.timeout(15000),
      }
    );
    if (res.ok) {
      const found = findVideoId(await res.json());
      if (found) return found;
    }
  } catch (err) {
    console.error('ytmusic search failed:', err.message);
  }
  try {
    const res = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, {
      headers: { 'user-agent': UA, 'accept-language': 'en' },
      signal: AbortSignal.timeout(15000),
    });
    const match = (await res.text()).match(/"videoId":"([A-Za-z0-9_-]{11})"/);
    return match ? match[1] : null;
  } catch (err) {
    console.error('youtube html search failed:', err.message);
    return null;
  }
}
