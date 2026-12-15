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

const HARD_REJECT_WORDS = [
  'lullaby',
  'twinkle twinkle',
  'rockabye',
  'tribute',
  'made famous',
  'originally performed',
  'karaoke',
  'music box',
  'ameritz',
  'zzang',
  'remix',
  'rework',
  'refix',
  'bootleg',
  'mashup',
  'live',
  'concert',
  'cover',
  'remake',
  'instrumental',
  'acapella',
  'slowed',
  'reverb',
  'sped up',
  'nightcore',
  '8d',
  'acoustic',
  'piano version',
  'guitar cover',
  'reprod',
  'type beat',
  '1 hour',
  '1hour',
  'loop',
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

function hasRejectedWord(candText, origText) {
  const cand = candText.toLowerCase();
  const orig = origText.toLowerCase();
  for (const word of HARD_REJECT_WORDS) {
    if (cand.includes(word) && !orig.includes(word)) return true;
  }
  return false;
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
      const subtitle = cols[1] || '';
      const parts = subtitle.split('•').map((s) => s.trim());
      out.push({
        videoId,
        title: cols[0] || '',
        subtitle,
        artistText: parts[0] || '',
        albumText: parts.length >= 3 ? parts[1] : '',
        durationSec: parseDurationSec(subtitle),
      });
    }
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectYtmItems(val, out);
  }
  return out;
}

// Stage 1 scorer: STRICT YouTube Music Official Songs check.
// Artist MUST match artistText (before first '•'), NOT album name ("Lullaby Versions of Drake")!
function scoreYtmSong(cand, meta) {
  const origFull = `${meta.name} ${(meta.artists || []).join(' ')}`;
  const candFull = `${cand.title} ${cand.subtitle}`;
  if (hasRejectedWord(candFull, origFull)) return -999;

  // Reject "(By Drake)" style fake karaoke titles
  for (const artist of meta.artists || []) {
    const a = normalize(artist);
    if (a && cand.title.toLowerCase().includes(`by ${a}`)) return -999;
  }

  let score = 0;
  const targetTitle = normalize(meta.name);
  const candTitle = normalize(cand.title);

  if (candTitle === targetTitle) {
    score += 70;
  } else if (targetTitle && (candTitle.includes(targetTitle) || targetTitle.includes(candTitle))) {
    score += 45;
  } else {
    const words = targetTitle.split(' ').filter((w) => w.length > 1);
    const hits = words.filter((w) => candTitle.includes(w)).length;
    if (!words.length || hits < Math.ceil(words.length * 0.6)) return -999;
    score += Math.round((hits / words.length) * 30);
  }

  // STRICT: Artist must match the actual artist field (parts[0]), never the album name!
  const candArtistNorm = normalize(cand.artistText);
  let artistMatched = false;
  for (const artist of meta.artists || []) {
    const a = normalize(artist);
    if (!a) continue;
    if (candArtistNorm === a || candArtistNorm.includes(a) || a.includes(candArtistNorm)) {
      if (candArtistNorm.length >= 2) {
        score += 45;
        artistMatched = true;
      }
    }
  }
  if ((meta.artists || []).length > 0 && !artistMatched) return -999;

  // Album match bonus
  if (meta.album && cand.albumText) {
    const a1 = normalize(meta.album);
    const a2 = normalize(cand.albumText);
    if (a1 && a2 && (a1 === a2 || a1.includes(a2) || a2.includes(a1))) score += 20;
  }

  // Duration check (official studio tracks match within a few seconds!)
  if (meta.durationSec && cand.durationSec) {
    const diff = Math.abs(meta.durationSec - cand.durationSec);
    if (diff <= 5) score += 40;
    else if (diff <= 15) score += 20;
    else if (diff > 30) return -999;
  }

  return score;
}

// Stage 2 fallback: Regular YouTube search for songs withheld from YTM Songs (e.g. Drake - One Dance).
async function searchYoutubeFallback(meta, maxCandidates = 2) {
  const cleanTitle = stripBracketed(meta.name) || meta.name;
  const primaryArtist = (meta.artists || [])[0] || '';
  const query = `${primaryArtist} ${cleanTitle} official audio`.trim();

  try {
    const res = await fetch(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
      {
        headers: { 'user-agent': UA, 'accept-language': 'en' },
        signal: AbortSignal.timeout(12000),
      }
    );
    if (!res.ok) return [];
    const html = await res.text();
    const marker = 'var ytInitialData = ';
    const start = html.indexOf(marker);
    const end = start === -1 ? -1 : html.indexOf(';</script>', start);
    if (start === -1 || end === -1) return [];

    const data = JSON.parse(html.slice(start + marker.length, end));
    const vids = [];
    const seen = new Set();
    const walk = (n) => {
      if (!n || typeof n !== 'object' || vids.length >= 15) return;
      if (n.videoRenderer) {
        const v = n.videoRenderer;
        const id = v.videoId;
        const title = (v.title?.runs || []).map((r) => r.text).join('');
        const channel = (v.ownerText?.runs || []).map((r) => r.text).join('');
        const durationSec = parseDurationSec(v.lengthText?.simpleText || '');
        if (id && /^[A-Za-z0-9_-]{11}$/.test(id) && title && !seen.has(id)) {
          seen.add(id);
          vids.push({ videoId: id, title, subtitle: channel, durationSec });
        }
      }
      for (const val of Object.values(n)) walk(val);
    };
    walk(data);

    const origFull = `${meta.name} ${(meta.artists || []).join(' ')}`;
    const targetTitle = normalize(meta.name);
    const targetArtist = normalize(primaryArtist);

    return vids
      .map((v) => {
        const fullRaw = `${v.title} ${v.subtitle}`;
        if (hasRejectedWord(fullRaw, origFull)) return { ...v, score: -999 };

        const fullNorm = normalize(fullRaw);
        const titleNorm = normalize(v.title);
        if (!titleNorm.includes(targetTitle)) return { ...v, score: -999 };
        if (targetArtist && !fullNorm.includes(targetArtist)) return { ...v, score: -999 };

        let score = 60;
        if (meta.durationSec && v.durationSec) {
          const diff = Math.abs(meta.durationSec - v.durationSec);
          if (diff <= 5) score += 50;
          else if (diff <= 15) score += 25;
          else return { ...v, score: -999 };
        }
        const low = v.title.toLowerCase();
        if (low.includes('official audio')) score += 25;
        else if (low.includes('lyrics') || low.includes('audio')) score += 15;
        return { ...v, score };
      })
      .filter((v) => v.score >= 80)
      .sort((a, b) => b.score - a.score)
      .slice(0, maxCandidates);
  } catch (err) {
    console.error('yt fallback search failed:', err.message);
    return [];
  }
}

// Exact official studio track IDs: Stage 1 YouTube Music Songs (strict artist + duration),
// Stage 2 regular YouTube official audio fallback (for songs withheld from YTM Songs like One Dance).
export async function findStudioCandidates(meta, maxCandidates = 2) {
  const cleanTitle = stripBracketed(meta.name) || meta.name;
  const query = [...(meta.artists || []).slice(0, 2), cleanTitle].filter(Boolean).join(' ').trim();

  let stage1 = [];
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
    if (res.ok) {
      const items = collectYtmItems(await res.json());
      const seen = new Set();
      const unique = items.filter((i) => {
        if (seen.has(i.videoId)) return false;
        seen.add(i.videoId);
        return true;
      });
      stage1 = unique
        .map((item) => ({ ...item, score: scoreYtmSong(item, meta) }))
        .filter((item) => item.score >= 90)
        .sort((a, b) => b.score - a.score)
        .slice(0, maxCandidates);
    }
  } catch (err) {
    console.error('ytm studio match failed:', err.message);
  }

  if (stage1.length >= 1) return stage1;

  // Stage 2: Strict YouTube official audio fallback
  return searchYoutubeFallback(meta, maxCandidates);
}
