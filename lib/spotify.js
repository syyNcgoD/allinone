import { UA } from './http.js';

const ID_RE = /(?:^|\/)(track|album|playlist|artist)\/([A-Za-z0-9]{22})/;

export const isSpotifyUrl = (raw) => {
  try {
    const host = new URL(raw).hostname.replace(/^www\./, '').toLowerCase();
    return (
      host === 'open.spotify.com' ||
      host === 'spotify.com' ||
      host === 'spoti.fi' ||
      host.endsWith('spotify.link')
    );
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

async function fetchEmbedEntity(type, id) {
  const res = await fetch(`https://open.spotify.com/embed/${type}/${id}`, {
    headers: { 'user-agent': UA, 'accept-language': 'en' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return null;
  const html = await res.text();
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!match) return null;
  return JSON.parse(match[1])?.props?.pageProps?.state?.data?.entity || null;
}

function bestCoverUrl(entity) {
  const images = entity?.visualIdentity?.image || entity?.coverArt?.sources || [];
  if (!Array.isArray(images) || !images.length) return null;
  const sorted = [...images].sort((a, b) => (b.maxWidth || b.width || 0) - (a.maxWidth || a.width || 0));
  const preferred = sorted.find((img) => (img.maxWidth || img.width || 0) <= 640);
  return (preferred || sorted[0])?.url || null;
}

export async function spotifyTrackMeta(trackId) {
  try {
    const entity = await fetchEmbedEntity('track', trackId);
    if (!entity?.name) return null;
    const ms =
      typeof entity.duration === 'number' ? entity.duration : entity.duration?.totalMilliseconds;
    const iso = entity.releaseDate?.isoString || '';
    const year = /^\d{4}/.test(iso) ? iso.slice(0, 4) : undefined;
    return {
      id: trackId,
      name: entity.name,
      artists: (entity.artists || []).map((a) => a?.name).filter(Boolean),
      durationSec: ms ? Math.round(ms / 1000) : undefined,
      year,
      coverUrl: bestCoverUrl(entity),
      previewUrl: entity.audioPreview?.url || null,
    };
  } catch (err) {
    console.error('spotify meta failed:', err.message);
    return null;
  }
}

export async function spotifyCollectionMeta(type, id) {
  try {
    const entity = await fetchEmbedEntity(type, id);
    if (!entity?.name || !Array.isArray(entity.trackList)) return null;
    const tracks = entity.trackList
      .map((item) => {
        const uriMatch = String(item.uri || '').match(/spotify:track:([A-Za-z0-9]{22})/);
        if (!uriMatch || !item.title) return null;
        return {
          id: uriMatch[1],
          name: item.title,
          artists: String(item.subtitle || '')
            .replace(/\u00a0/g, ' ')
            .split(/,\s*/)
            .filter(Boolean),
          durationSec: item.duration ? Math.round(item.duration / 1000) : undefined,
        };
      })
      .filter(Boolean);
    return {
      type,
      id,
      name: entity.name,
      subtitle: entity.subtitle || '',
      coverUrl: bestCoverUrl(entity),
      tracks,
    };
  } catch (err) {
    console.error(`spotify ${type} failed:`, err.message);
    return null;
  }
}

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

// ---------- Official Studio Track Matching (spotDL-style YouTube Music Songs filter) ----------

const INNERTUBE_KEY = 'AIzaSyC9XL3ZjWddXya6X74dJoCTL-WEYFDNX30';
const INNERTUBE_CONTEXT = {
  client: { clientName: 'WEB_REMIX', clientVersion: '1.20240403.01.00', hl: 'en', gl: 'US' },
};
const YTM_SONGS_PARAM = 'EgWKAQIIAWoKEAMQBBAJEAoQBQ%3D%3D';

const UNWANTED_MODIFIERS = [
  'remix',
  'rework',
  'mix',
  'live',
  'concert',
  'cover',
  'karaoke',
  'instrumental',
  'slowed',
  'sped up',
  'nightcore',
  '8d',
  'acoustic',
  'mashup',
];

const stripBracketed = (str = '') =>
  String(str)
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const normalize = (str = '') =>
  stripBracketed(str)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

function parseDurationSec(text = '') {
  const m = String(text).match(/(?:^|\b)(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\b|$)/);
  if (!m) return null;
  if (m[3] !== undefined) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number(m[1]) * 60 + Number(m[2]);
}

function collectYtmItems(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.musicResponsiveListItemRenderer) {
    const r = node.musicResponsiveListItemRenderer;
    const videoId =
      r.playlistItemData?.videoId ||
      r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
        ?.playNavigationEndpoint?.watchEndpoint?.videoId;
    if (videoId && /^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      const cols = (r.flexColumns || []).map((c) =>
        (c.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []).map((x) => x.text).join('')
      );
      out.push({
        videoId,
        title: cols[0] || '',
        subtitle: cols[1] || '',
        durationSec: parseDurationSec(cols[1] || ''),
      });
    }
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectYtmItems(val, out);
  }
  return out;
}

function scoreStudioCandidate(cand, meta) {
  let score = 0;
  const targetTitle = normalize(meta.name);
  const candTitle = normalize(cand.title);
  const candSub = normalize(cand.subtitle);
  const candFull = `${cand.title} ${cand.subtitle}`.toLowerCase();

  if (candTitle === targetTitle) {
    score += 70;
  } else if (targetTitle && (candTitle.includes(targetTitle) || targetTitle.includes(candTitle))) {
    score += 45;
  } else {
    const words = targetTitle.split(' ').filter((w) => w.length > 1);
    const hits = words.filter((w) => candTitle.includes(w)).length;
    if (words.length && hits === 0) return -999; // Never return an unrelated song!
    if (words.length) score += Math.round((hits / words.length) * 30);
  }

  let artistMatched = false;
  for (const artist of meta.artists || []) {
    const a = normalize(artist);
    if (!a) continue;
    if (candSub.includes(a)) {
      score += 35;
      artistMatched = true;
    } else if (candTitle.includes(a)) {
      score += 20;
      artistMatched = true;
    }
  }
  if ((meta.artists || []).length > 0 && !artistMatched) score -= 60;

  if (meta.durationSec && cand.durationSec) {
    const diff = Math.abs(meta.durationSec - cand.durationSec);
    if (diff <= 4) score += 40;
    else if (diff <= 12) score += 20;
    else if (diff > 45) score -= 50;
  }

  const origLower = `${meta.name} ${(meta.artists || []).join(' ')}`.toLowerCase();
  for (const mod of UNWANTED_MODIFIERS) {
    if (candFull.includes(mod) && !origLower.includes(mod)) score -= 80;
  }

  return score;
}

// Exact official studio track IDs from YouTube Music Songs (same source as spotDL).
export async function findStudioCandidates(meta, maxCandidates = 2) {
  const cleanTitle = stripBracketed(meta.name) || meta.name;
  const query = [...(meta.artists || []).slice(0, 2), cleanTitle].filter(Boolean).join(' ').trim();
  try {
    const res = await fetch(
      `https://music.youtube.com/youtubei/v1/search?key=${INNERTUBE_KEY}&prettyPrint=false`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': UA,
          referer: 'https://music.youtube.com/',
        },
        body: JSON.stringify({
          context: INNERTUBE_CONTEXT,
          query,
          params: YTM_SONGS_PARAM,
        }),
        signal: AbortSignal.timeout(12000),
      }
    );
    if (!res.ok) return [];
    const items = collectYtmItems(await res.json());
    const seen = new Set();
    const unique = items.filter((i) => {
      if (seen.has(i.videoId)) return false;
      seen.add(i.videoId);
      return true;
    });

    return unique
      .map((item) => ({ ...item, score: scoreStudioCandidate(item, meta) }))
      .filter((item) => item.score >= 30)
      .sort((a, b) => b.score - a.score)
      .slice(0, maxCandidates);
  } catch (err) {
    console.error('studio match failed:', err.message);
    return [];
  }
}
