import { UA } from './http.js';

const BASE = 'https://api.deezer.com';

async function dzGet(path) {
  try {
    const res = await fetch(`${BASE}${path}`, {
      headers: { 'user-agent': UA, accept: 'application/json' },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || data.error) return null;
    return data;
  } catch (err) {
    console.error('deezer api failed:', err.message);
    return null;
  }
}

export async function searchDeezerAlbums(query, limit = 6) {
  const data = await dzGet(`/search/album?q=${encodeURIComponent(query)}&limit=${limit}`);
  if (!Array.isArray(data?.data)) return [];
  return data.data.map((a) => ({
    source: 'deezer',
    id: String(a.id),
    title: a.title || 'Album',
    artist: a.artist?.name || '',
    trackCount: a.nb_tracks || 0,
    coverUrl: a.cover_big || a.cover_medium || null,
  }));
}

export async function getDeezerAlbum(albumId) {
  const a = await dzGet(`/album/${encodeURIComponent(albumId)}`);
  if (!a || !a.id) return null;
  const year = /^\d{4}/.test(a.release_date || '') ? a.release_date.slice(0, 4) : undefined;
  const coverUrl = a.cover_big || a.cover_medium || null;
  const tracks = (a.tracks?.data || []).map((t) => ({
    id: String(t.id),
    title: t.title || 'Track',
    artist: t.artist?.name || a.artist?.name || '',
    durationSec: t.duration || undefined,
  }));
  return {
    id: String(a.id),
    title: a.title || 'Album',
    artist: a.artist?.name || '',
    year,
    coverUrl,
    tracks,
  };
}

export async function getDeezerTrack(trackId) {
  const t = await dzGet(`/track/${encodeURIComponent(trackId)}`);
  if (!t || !t.id) return null;
  const year = /^\d{4}/.test(t.release_date || '') ? t.release_date.slice(0, 4) : undefined;
  return {
    id: String(t.id),
    name: t.title || 'Track',
    artists: [t.artist?.name].filter(Boolean),
    album: t.album?.title || undefined,
    durationSec: t.duration || undefined,
    year,
    coverUrl: t.album?.cover_big || t.album?.cover_medium || null,
  };
}

export async function getNewChartTracks(limit = 24) {
  const data = await dzGet(`/chart/0/tracks?limit=${limit}`);
  if (!Array.isArray(data?.data)) return [];
  return data.data.map((t) => ({
    id: String(t.id),
    title: t.title || 'Track',
    artist: t.artist?.name || '',
    durationSec: t.duration || undefined,
    coverUrl: t.album?.cover_big || t.album?.cover_medium || null,
  }));
}
