import { cobalt, cobaltConfigured } from './cobalt.js';
import { snapsaveResolve } from './snapsave.js';

const IG_HOSTS = /(^|\.)(instagram\.com|ddinstagram\.com|kkinstagram\.com|ig\.me)$/;

export const isInstagramUrl = (raw) => {
  try {
    return IG_HOSTS.test(new URL(raw).hostname.replace(/^www\./, '').toLowerCase());
  } catch {
    return false;
  }
};

// Resolve an Instagram link into media items.
// Preference: built-in snapsave resolver (instant on Vercel, zero Render needed)
// → self-hosted cobalt (short timeout fallback) → PHP fallback API.
export async function resolveInstagram(link) {
  try {
    const media = await snapsaveResolve(link);
    if (media) return media;
  } catch (err) {
    console.error('snapsave resolve failed:', err.message);
  }

  if (cobaltConfigured()) {
    const res = await cobalt(
      link,
      { videoQuality: process.env.IG_VIDEO_QUALITY || '720' },
      { timeoutMs: 12000 }
    );
    if (res?.status === 'tunnel' || res?.status === 'redirect') {
      return {
        kind: 'video',
        url: res.url,
        filename: res.filename || 'instagram.mp4',
        isTunnel: res.status === 'tunnel',
      };
    }
    if (res?.status === 'picker' && Array.isArray(res.picker) && res.picker.length) {
      return { kind: 'carousel', items: res.picker.filter((item) => item.url).slice(0, 10) };
    }
  }

  if (!process.env.IG_FALLBACK_API) return null;
  const base = process.env.IG_FALLBACK_API.replace(/\/+$/, '');
  return { kind: 'file', url: `${base}?reel=${encodeURIComponent(link)}` };
}
