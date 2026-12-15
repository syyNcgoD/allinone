import { UA, downloadBuffer } from './http.js';

const SC_HOSTS = /(^|\.)(soundcloud\.com|snd\.sc)$/;
const MAX_AUDIO_BYTES = 48 * 1024 * 1024;

let cachedClientId = null;
let cachedAt = 0;
const CLIENT_ID_TTL_MS = 6 * 60 * 60 * 1000;

export const isSoundCloudUrl = (raw) => {
  try {
    return SC_HOSTS.test(new URL(raw).hostname.replace(/^www\./, '').toLowerCase());
  } catch {
    return false;
  }
};

// Expand on.soundcloud.com or snd.sc short links.
export async function expandSoundCloudUrl(raw) {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    if (!host.startsWith('on.') && host !== 'snd.sc' && !host.startsWith('m.')) return raw;
    const res = await fetch(raw, {
      redirect: 'follow',
      headers: { 'user-agent': UA },
      signal: AbortSignal.timeout(12000),
    });
    return res.url || raw;
  } catch {
    return raw;
  }
}

export async function getClientId(force = false) {
  if (!force && cachedClientId && Date.now() - cachedAt < CLIENT_ID_TTL_MS) {
    return cachedClientId;
  }
  const home = await fetch('https://soundcloud.com', {
    headers: { 'user-agent': UA },
    signal: AbortSignal.timeout(12000),
  }).then((r) => r.text());

  const scripts = [...home.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g)].map((m) => m[0]);
  for (const url of scripts.slice(-7).reverse()) {
    try {
      const js = await fetch(url, {
        headers: { 'user-agent': UA },
        signal: AbortSignal.timeout(10000),
      }).then((r) => r.text());
      const m = js.match(/client_id:"([a-zA-Z0-9]{20,40})"/);
      if (m) {
        cachedClientId = m[1];
        cachedAt = Date.now();
        return cachedClientId;
      }
    } catch {
      // try next bundle
    }
  }
  throw new Error('soundcloud client_id unavailable');
}

async function scApi(path, params = {}, retry = true) {
  const clientId = await getClientId(false);
  const url = new URL(`https://api-v2.soundcloud.com${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  url.searchParams.set('client_id', clientId);

  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if ((res.status === 401 || res.status === 403) && retry) {
    await getClientId(true);
    return scApi(path, params, false);
  }
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

const hiResArtwork = (url) => (url ? String(url).replace('-large.', '-t500x500.') : null);

function pickBestTranscoding(track) {
  const list = track?.media?.transcodings;
  if (!Array.isArray(list) || !list.length) return null;

  const usable = list.filter((t) => {
    if (!t?.url || t.snipped) return false;
    const proto = String(t.format?.protocol || '').toLowerCase();
    const mime = String(t.format?.mime_type || '').toLowerCase();
    if (proto.includes('encrypted') || mime.includes('encrypted') || t.url.includes('encrypted')) {
      return false;
    }
    return proto === 'progressive' || proto === 'hls';
  });

  // 1) Direct progressive MP3 (fastest, single GET, supports ID3v2.3!)
  const progMp3 = usable.find(
    (t) => t.format?.protocol === 'progressive' && String(t.format?.mime_type || '').includes('mpeg')
  );
  if (progMp3) return { transcoding: progMp3, kind: 'progressive-mp3', ext: 'mp3', mime: 'audio/mpeg' };

  // 2) Unencrypted HLS fMP4 / AAC (160kbps .m4a — clean & Telegram-native!)
  const hlsMp4 = usable.find(
    (t) => t.format?.protocol === 'hls' && String(t.format?.mime_type || '').includes('audio/mp4')
  );
  if (hlsMp4) return { transcoding: hlsMp4, kind: 'hls-m4a', ext: 'm4a', mime: 'audio/mp4' };

  // 3) Unencrypted HLS MP3 fallback
  const hlsMp3 = usable.find(
    (t) => t.format?.protocol === 'hls' && String(t.format?.mime_type || '').includes('mpeg')
  );
  if (hlsMp3) return { transcoding: hlsMp3, kind: 'hls-mp3', ext: 'mp3', mime: 'audio/mpeg' };

  return null;
}

export function isTrackPlayable(track) {
  if (!track || track.kind !== 'track') return false;
  // Reject 30s Go+ snips (policy === 'SNIP' or duration < full_duration * 0.5)
  if (track.policy === 'SNIP') return false;
  if (track.full_duration && track.duration && track.duration < track.full_duration * 0.6) return false;
  return Boolean(pickBestTranscoding(track));
}

function mapTrackSummary(t) {
  return {
    id: t.id,
    title: t.title || 'SoundCloud Track',
    artist: t.user?.username || '',
    durationSec: t.duration ? Math.round(t.duration / 1000) : undefined,
    coverUrl: hiResArtwork(t.artwork_url || t.user?.avatar_url),
    permalinkUrl: t.permalink_url || '',
    playable: isTrackPlayable(t),
    hasProgressiveMp3: Boolean(
      (t.media?.transcodings || []).some(
        (tr) => !tr.snipped && tr.format?.protocol === 'progressive' && String(tr.format?.mime_type || '').includes('mpeg')
      )
    ),
    raw: t,
  };
}

async function hydratePlaylist(data) {
  const rawTracks = Array.isArray(data.tracks) ? data.tracks : [];
  const missingIds = rawTracks.filter((t) => t?.id && !t.title).map((t) => t.id).slice(0, 45);
  const fetchedById = new Map();
  if (missingIds.length) {
    const hydrated = await scApi('/tracks', { ids: missingIds.join(',') });
    if (Array.isArray(hydrated)) {
      for (const t of hydrated) {
        if (t?.id) fetchedById.set(t.id, t);
      }
    }
  }
  const tracks = rawTracks
    .map((t) => (t?.title ? t : fetchedById.get(t?.id)))
    .filter((t) => t?.id && t?.title)
    .map(mapTrackSummary);

  return {
    kind: 'playlist',
    id: data.id,
    title: data.title || 'SoundCloud Playlist',
    artist: data.user?.username || '',
    coverUrl: hiResArtwork(data.artwork_url || tracks[0]?.coverUrl),
    tracks,
  };
}

// Resolve a SoundCloud URL (track or playlist/set).
export async function resolveSoundCloud(rawUrl) {
  const expanded = await expandSoundCloudUrl(rawUrl);
  const cleanUrl = expanded.split('?')[0];
  const data = await scApi('/resolve', { url: cleanUrl });
  if (!data) return null;

  if (data.kind === 'track') {
    return { kind: 'track', track: mapTrackSummary(data) };
  }
  if (data.kind === 'playlist') {
    return hydratePlaylist(data);
  }
  return null;
}

export async function getSoundCloudPlaylistById(playlistId) {
  const data = await scApi(`/playlists/${encodeURIComponent(playlistId)}`);
  if (!data || data.kind !== 'playlist') return null;
  return hydratePlaylist(data);
}

export async function getSoundCloudTrackById(trackId) {
  const data = await scApi(`/tracks/${encodeURIComponent(trackId)}`);
  if (!data || data.kind !== 'track') return null;
  return mapTrackSummary(data);
}

export async function searchSoundCloud(query, { limit = 15, playableOnly = true } = {}) {
  const data = await scApi('/search/tracks', { q: query, limit });
  const list = Array.isArray(data?.collection) ? data.collection : [];
  const mapped = list.map(mapTrackSummary);
  return playableOnly ? mapped.filter((t) => t.playable) : mapped;
}

export async function searchSoundCloudAlbums(query, limit = 6) {
  const data = await scApi('/search/albums', { q: query, limit });
  const list = Array.isArray(data?.collection) ? data.collection : [];
  return list
    .filter((a) => a?.id && a?.title && (a.track_count || 0) > 0)
    .map((a) => ({
      source: 'soundcloud',
      id: String(a.id),
      title: a.title,
      artist: a.user?.username || '',
      trackCount: a.track_count || 0,
      coverUrl: hiResArtwork(a.artwork_url || a.user?.avatar_url),
    }));
}

async function fetchHlsSegments(m3u8Url, maxBytes = MAX_AUDIO_BYTES) {
  const m3u8 = await fetch(m3u8Url, {
    headers: { 'user-agent': UA },
    signal: AbortSignal.timeout(15000),
  }).then((r) => {
    if (!r.ok) throw new Error(`m3u8 HTTP ${r.status}`);
    return r.text();
  });

  if (m3u8.includes('#EXT-X-KEY')) {
    throw new Error('DRM protected stream');
  }

  const mapMatch = m3u8.match(/#EXT-X-MAP:URI="([^"]+)"/);
  const segs = m3u8
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('http'));

  if (!segs.length) throw new Error('empty HLS playlist');
  const urls = mapMatch ? [mapMatch[1], ...segs] : segs;

  const chunks = new Array(urls.length);
  let nextIdx = 0;
  let totalBytes = 0;

  async function worker() {
    while (nextIdx < urls.length) {
      const i = nextIdx++;
      let lastErr;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetch(urls[i], {
            headers: { 'user-agent': UA },
            signal: AbortSignal.timeout(15000),
          });
          if (!res.ok) throw new Error(`segment ${i} HTTP ${res.status}`);
          const buf = Buffer.from(await res.arrayBuffer());
          totalBytes += buf.length;
          if (totalBytes > maxBytes) {
            throw new Error(`FILE_TOO_BIG:${Math.round(totalBytes / 1024 / 1024)}:${Math.round(maxBytes / 1024 / 1024)}`);
          }
          chunks[i] = buf;
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (String(err.message).startsWith('FILE_TOO_BIG:')) throw err;
        }
      }
      if (lastErr) throw lastErr;
    }
  }

  // Concurrency 6 keeps CloudFront fast without triggering TLS resets.
  await Promise.all(Array.from({ length: Math.min(6, urls.length) }, worker));
  return Buffer.concat(chunks);
}

// Download a resolved SoundCloud track (object from mapTrackSummary) into a Buffer.
// Returns { buffer, ext, mime }.
export async function downloadSoundCloudTrack(trackSummary) {
  const raw = trackSummary?.raw || trackSummary;
  const chosen = pickBestTranscoding(raw);
  if (!chosen) throw new Error('track is DRM-protected or preview-only');

  const clientId = await getClientId(false);
  const streamApiUrl = new URL(chosen.transcoding.url);
  streamApiUrl.searchParams.set('client_id', clientId);
  if (raw.track_authorization) {
    streamApiUrl.searchParams.set('track_authorization', raw.track_authorization);
  }

  const streamRes = await fetch(streamApiUrl, {
    headers: { 'user-agent': UA, accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!streamRes.ok) throw new Error(`stream lookup HTTP ${streamRes.status}`);
  const streamData = await streamRes.json().catch(() => null);
  if (!streamData?.url) throw new Error('no stream URL returned');

  if (chosen.kind === 'progressive-mp3') {
    const buffer = await downloadBuffer(streamData.url, { maxBytes: MAX_AUDIO_BYTES, timeoutMs: 40000 });
    return { buffer, ext: 'mp3', mime: 'audio/mpeg' };
  }

  const buffer = await fetchHlsSegments(streamData.url, MAX_AUDIO_BYTES);
  return { buffer, ext: chosen.ext, mime: chosen.mime };
}
