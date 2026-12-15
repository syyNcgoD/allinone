import { UA } from './http.js';

const YT_HOSTS = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{10,64}$/;

export const isYoutubeUrl = (raw) => {
  try {
    return YT_HOSTS.test(new URL(raw).hostname.replace(/^www\./, '').toLowerCase());
  } catch {
    return false;
  }
};

export function parseYoutubeUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  const seg = url.pathname.split('/').filter(Boolean);
  const listParam = url.searchParams.get('list');
  const validList = listParam && PLAYLIST_ID_RE.test(listParam) ? listParam : null;

  let videoId = null;
  if (host === 'youtu.be' && seg[0] && VIDEO_ID_RE.test(seg[0])) {
    videoId = seg[0];
  } else if (url.searchParams.get('v') && VIDEO_ID_RE.test(url.searchParams.get('v'))) {
    videoId = url.searchParams.get('v');
  } else if (
    seg.length >= 2 &&
    ['shorts', 'live', 'embed', 'v'].includes(seg[0]) &&
    VIDEO_ID_RE.test(seg[1])
  ) {
    videoId = seg[1];
  }

  if (videoId) {
    // Ignore auto-generated radio mixes (RD...) when paired with a single video
    const playlistId = validList && !validList.startsWith('RD') ? validList : null;
    return { type: 'video', id: videoId, playlistId };
  }

  if (validList && (seg[0] === 'playlist' || validList)) {
    return { type: 'playlist', id: validList };
  }

  return null;
}

export async function youtubeVideoMeta(videoId) {
  const fallback = {
    id: videoId,
    title: `YouTube (${videoId})`,
    author: '',
    thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
  };
  try {
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
      { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10000) }
    );
    if (!res.ok) return fallback;
    const data = await res.json();
    return {
      id: videoId,
      title: data.title || fallback.title,
      author: data.author_name || '',
      thumbnailUrl: data.thumbnail_url || fallback.thumbnailUrl,
    };
  } catch {
    return fallback;
  }
}

function extractYtInitialData(html) {
  const marker = 'var ytInitialData = ';
  const start = html.indexOf(marker);
  if (start === -1) return null;
  const end = html.indexOf(';</script>', start);
  if (end === -1) return null;
  try {
    return JSON.parse(html.slice(start + marker.length, end));
  } catch {
    return null;
  }
}

export async function youtubePlaylistMeta(playlistId) {
  try {
    const res = await fetch(
      `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`,
      {
        headers: { 'user-agent': UA, 'accept-language': 'en' },
        signal: AbortSignal.timeout(15000),
      }
    );
    if (!res.ok) return null;
    const data = extractYtInitialData(await res.text());
    if (!data) return null;

    const title = data?.metadata?.playlistMetadataRenderer?.title || 'YouTube Playlist';
    const items = [];
    const seen = new Set();

    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.lockupViewModel) {
        const l = node.lockupViewModel;
        const id = l.contentId;
        const name = l.metadata?.lockupMetadataViewModel?.title?.content;
        if (id && VIDEO_ID_RE.test(id) && name && !seen.has(id)) {
          seen.add(id);
          items.push({ id, title: name });
        }
      } else if (node.playlistVideoRenderer) {
        const v = node.playlistVideoRenderer;
        const id = v.videoId;
        const name =
          (v.title?.runs || []).map((r) => r.text).join('') || v.title?.simpleText || '';
        if (id && VIDEO_ID_RE.test(id) && name && !seen.has(id)) {
          seen.add(id);
          items.push({ id, title: name });
        }
      }
      for (const val of Object.values(node)) walk(val);
    };
    walk(data);

    return { id: playlistId, title, items };
  } catch (err) {
    console.error('youtube playlist failed:', err.message);
    return null;
  }
}

export async function youtubeSearchVideos(query, limit = 6) {
  try {
    const res = await fetch(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
      {
        headers: { 'user-agent': UA, 'accept-language': 'en' },
        signal: AbortSignal.timeout(15000),
      }
    );
    if (!res.ok) return [];
    const data = extractYtInitialData(await res.text());
    if (!data) return [];

    const items = [];
    const seen = new Set();
    const walk = (node) => {
      if (!node || typeof node !== 'object' || items.length >= limit) return;
      if (node.videoRenderer) {
        const v = node.videoRenderer;
        const id = v.videoId;
        const title =
          (v.title?.runs || []).map((r) => r.text).join('') || v.title?.simpleText || '';
        const author =
          (v.ownerText?.runs || []).map((r) => r.text).join('') || '';
        const duration = v.lengthText?.simpleText || '';
        if (id && VIDEO_ID_RE.test(id) && title && !seen.has(id)) {
          seen.add(id);
          items.push({ id, title, author, duration });
        }
      }
      for (const val of Object.values(node)) walk(val);
    };
    walk(data);
    return items;
  } catch (err) {
    console.error('youtube search failed:', err.message);
    return [];
  }
}
