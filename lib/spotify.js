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

// spotify.link / spoti.fi short links redirect to open.spotify.com.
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
  // Pick ~300–640px image (Telegram thumbnail works best <= 320px, ID3 cover looks sharp at 300-640px)
  const sorted = [...images].sort((a, b) => (b.maxWidth || b.width || 0) - (a.maxWidth || a.width || 0));
  const preferred = sorted.find((img) => (img.maxWidth || img.width || 0) <= 640);
  return (preferred || sorted[0])?.url || null;
}

// Track metadata from the public embed page — no Spotify API token needed.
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
    };
  } catch (err) {
    console.error('spotify meta failed:', err.message);
    return null;
  }
}

// Album, playlist, or artist top-tracks metadata from the public embed page.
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

// Fallback album cover via public oEmbed (unauthenticated).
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
// YouTube Music "Songs" filter param (returns official audio tracks first, just like spotDL)
const YTM_SONGS_PARAM = 'EgWKAQIIAWoKEAMQBBAJEAoQBQ%3D%3D';

const UNWANTED_MODIFIERS = [
  'live',
  'remix',
  'cover',
  'karaoke',
  '8d',
  'slowed',
  'sped up',
  'nightcore',
  'instrumental',
  'acoustic',
  'concert',
  'mashup',
];

const normalize = (str = '') =>
  String(str)
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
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
      const title = cols[0] || '';
      const sub = cols[1] || '';
      out.push({
        videoId,
        title,
        subtitle: sub,
        durationSec: parseDurationSec(sub),
      });
    }
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectYtmItems(val, out);
  }
  return out;
}

function scoreCandidate(cand, meta) {
  let score = 0;
  const targetTitle = normalize(meta.name);
  const candTitle = normalize(cand.title);
  const candFull = `${cand.title} ${cand.subtitle}`.toLowerCase();

  if (candTitle === targetTitle) score += 50;
  else if (candTitle.includes(targetTitle) || targetTitle.includes(candTitle)) score += 30;
  else {
    const words = targetTitle.split(' ').filter((w) => w.length > 2);
    const hits = words.filter((w) => candTitle.includes(w)).length;
    if (words.length) score += Math.round((hits / words.length) * 25);
  }

  let artistMatched = false;
  for (const artist of meta.artists || []) {
    const a = normalize(artist);
    if (a && normalize(cand.subtitle).includes(a)) {
      score += 25;
      artistMatched = true;
    } else if (a && candTitle.includes(a)) {
      score += 15;
      artistMatched = true;
    }
  }
  if ((meta.artists || []).length > 0 && !artistMatched) score -= 45;

  if (meta.durationSec && cand.durationSec) {
    const diff = Math.abs(meta.durationSec - cand.durationSec);
    if (diff <= 3) score += 35;
    else if (diff <= 10) score += 20;
    else if (diff <= 25) score += 5;
    else if (diff > 60) score -= 35;
  }

  const origLower = `${meta.name} ${(meta.artists || []).join(' ')}`.toLowerCase();
  for (const mod of UNWANTED_MODIFIERS) {
    if (candFull.includes(mod) && !origLower.includes(mod)) score -= 25;
  }

  return score;
}

export async function ytMusicSearchItems(query, { songsOnly = true, limit = 8 } = {}) {
  try {
    const body = { context: INNERTUBE_CONTEXT, query };
    if (songsOnly) body.params = YTM_SONGS_PARAM;
    const res = await fetch(
      `https://music.youtube.com/youtubei/v1/search?key=${INNERTUBE_KEY}&prettyPrint=false`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': UA,
          referer: 'https://music.youtube.com/',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      }
    );
    if (!res.ok) return [];
    const items = collectYtmItems(await res.json());
    const seen = new Set();
    return items
      .filter((item) => {
        if (seen.has(item.videoId)) return false;
        seen.add(item.videoId);
        return true;
      })
      .slice(0, limit);
  } catch (err) {
    console.error('ytmusic search failed:', err.message);
    return [];
  }
}

async function youtubeHtmlVideoIds(query, limit = 4) {
  try {
    const res = await fetch(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
      {
        headers: { 'user-agent': UA, 'accept-language': 'en' },
        signal: AbortSignal.timeout(15000),
      }
    );
    const html = await res.text();
    const ids = [...new Set([...html.matchAll(/"videoId":"([A-Za-z0-9_-]{11})"/g)].map((m) => m[1]))];
    return ids.slice(0, limit);
  } catch (err) {
    console.error('youtube html search failed:', err.message);
    return [];
  }
}

// spotDL-style matching: returns top candidate YouTube video IDs ranked by
// title, artist, and duration accuracy, with standard YouTube video IDs appended
// as fallback in case an official Audio/Topic track is gated on Cobalt.
export async function ytMusicCandidates(meta, maxCandidates = 3) {
  const query = [...(meta.artists || []), meta.name].join(' ').trim();
  const [songItems, htmlIds] = await Promise.all([
    ytMusicSearchItems(query, { songsOnly: true, limit: 8 }),
    youtubeHtmlVideoIds(`${query} official`, 4),
  ]);

  const rankedSongs = songItems
    .map((item) => ({ ...item, score: scoreCandidate(item, meta) }))
    .sort((a, b) => b.score - a.score);

  const strongSongs = rankedSongs.filter((s) => s.score >= 40).map((s) => s.videoId);
  const weakSongs = rankedSongs.filter((s) => s.score < 40).map((s) => s.videoId);

  // Interleave best official YTM song first, then top YouTube official video as immediate fallback
  // (in case YouTube gates ATV topic tracks on Cobalt without session server).
  const combined = [
    ...new Set([strongSongs[0], htmlIds[0], strongSongs[1], ...htmlIds.slice(1), ...weakSongs].filter(Boolean)),
  ];
  return combined.slice(0, maxCandidates);
}

// Backward-compatible single-result helper.
export async function ytMusicSearch(query) {
  const items = await ytMusicSearchItems(query, { songsOnly: true, limit: 1 });
  if (items[0]) return items[0].videoId;
  const ids = await youtubeHtmlVideoIds(query, 1);
  return ids[0] || null;
}
