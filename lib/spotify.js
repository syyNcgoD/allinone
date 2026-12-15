import { UA } from './http.js';
import { searchSoundCloud } from './soundcloud.js';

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

const UNWANTED_MODIFIERS = [
  'remix',
  'rework',
  'refix',
  'mix',
  'bootleg',
  'flip',
  'edit',
  'mashup',
  'vip',
  'club',
  'hardstyle',
  'techno',
  'phonk',
  'slowed',
  'reverb',
  'sped up',
  'speed up',
  'sped',
  'pitched',
  'chopped',
  'screwed',
  'nightcore',
  '8d',
  'karaoke',
  'instrumental',
  'acapella',
  'a capella',
  'reprod',
  'prod.',
  'type beat',
  ' beat',
  'cover',
  'remake',
  'live',
  'concert',
  '1 hour',
  '1hour',
  'loop',
  'tik tok',
  'tiktok',
  'bass boosted',
  'teaser',
  'snippet',
  'outro',
  'lofi',
  'lo-fi',
  'piano',
  'acoustic',
  'dj ',
  ' x ',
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

function scoreSoundCloudCandidate(cand, meta) {
  let score = 0;
  const targetTitle = normalize(meta.name);
  const candTitle = normalize(cand.title);
  const candArtist = normalize(cand.artist);
  const candFull = `${cand.title} ${cand.artist}`.toLowerCase();

  if (candTitle === targetTitle) {
    score += 60;
  } else if (targetTitle && (candTitle.includes(targetTitle) || targetTitle.includes(candTitle))) {
    score += 42;
  } else {
    const words = targetTitle.split(' ').filter((w) => w.length > 1);
    const hits = words.filter((w) => candTitle.includes(w)).length;
    if (words.length && hits === 0) {
      // Never match a completely different song just because artist & duration match
      score -= 100;
    } else if (words.length) {
      score += Math.round((hits / words.length) * 32);
    }
  }

  let artistMatched = false;
  for (const artist of meta.artists || []) {
    const a = normalize(artist);
    if (!a) continue;
    if (candTitle.includes(a) || candArtist.includes(a)) {
      score += 25;
      artistMatched = true;
    }
  }
  if ((meta.artists || []).length > 0 && !artistMatched) score -= 35;

  if (meta.durationSec && cand.durationSec) {
    const diff = Math.abs(meta.durationSec - cand.durationSec);
    if (diff <= 4) score += 35;
    else if (diff <= 14) score += 22;
    else if (diff <= 25) score += 10;
    else if (diff > 90) score -= 50;
    else if (diff > 45) score -= 25;
  }

  if (cand.hasProgressiveMp3) score += 8;

  const origLower = `${meta.name} ${(meta.artists || []).join(' ')}`.toLowerCase();
  for (const mod of UNWANTED_MODIFIERS) {
    if (candFull.includes(mod) && !origLower.includes(mod)) score -= 120;
  }

  return score;
}

// Find the best playable (non-DRM, full-length) SoundCloud matches for a Spotify or Deezer track.
export async function findSoundCloudMatches(meta, maxCandidates = 3) {
  const cleanTitle = stripBracketed(meta.name) || meta.name;
  const firstArtist = (meta.artists || [])[0] || '';
  const primaryQuery = [firstArtist, cleanTitle].filter(Boolean).join(' ').trim();
  const fullQuery = [...(meta.artists || []).slice(0, 2), cleanTitle].filter(Boolean).join(' ').trim();

  const queries = [primaryQuery];
  if (fullQuery && fullQuery !== primaryQuery) queries.push(fullQuery);

  const results = await Promise.all(
    queries.map((q) => searchSoundCloud(q, { limit: 30, playableOnly: true }))
  );

  const seen = new Set();
  const pool = [];
  for (const list of results) {
    for (const item of list) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        pool.push(item);
      }
    }
  }

  const ranked = pool
    .map((item) => ({ item, score: scoreSoundCloudCandidate(item, meta) }))
    .filter((x) => x.score > -140)
    .sort((a, b) => b.score - a.score);

  return ranked.slice(0, maxCandidates).map((x) => x.item);
}
