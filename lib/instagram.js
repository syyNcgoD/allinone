import { cobalt, cobaltConfigured } from './cobalt.js';
import { snapsaveResolve } from './snapsave.js';

const IG_HOSTS = /(^|\.)(instagram\.com|ddinstagram\.com|kkinstagram\.com|ig\.me)$/;

export const isInstagramUrl = (raw) => {
  try {
    return IG_HOSTS.test(new URL(raw).hostname.replace(/^www\./, ''));
  } catch {
    return false;
  }
};

// Resolve an Instagram link into media items.
// Preference: self-hosted cobalt → built-in snapsave resolver (no setup
// needed) → PHP fallback API (ig-reel-down.php, streams mp4 directly).
// Returns:
//   { kind: 'video', url, filename }      cobalt tunnel/redirect or snapsave
//   { kind: 'carousel', items }           cobalt picker (multi-media post)
//   { kind: 'file', url }                 PHP fallback stream
//   null                                  nothing available
export async function resolveInstagram(link) {
  if (cobaltConfigured()) {
    const res = await cobalt(link, { videoQuality: process.env.IG_VIDEO_QUALITY || '720' });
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
    // 'error' / 'local-processing' → try the built-in resolver below
  }

  try {
    const media = await snapsaveResolve(link);
    return { kind: 'video', url: media.url, filename: media.filename || 'instagram.mp4' };
  } catch (err) {
    console.error('snapsave resolve failed:', err.message);
  }

  if (!process.env.IG_FALLBACK_API) return null;
  const base = process.env.IG_FALLBACK_API.replace(/\/+$/, '');
  return { kind: 'file', url: `${base}?reel=${encodeURIComponent(link)}` };
}
