import {
  sendMessage,
  sendChatAction,
  sendVideoByUrl,
  sendVideoBuffer,
  sendMediaGroupByUrl,
  sendAudioByUrl,
  sendAudioBuffer,
} from './telegram.js';
import { cobalt, cobaltConfigured } from './cobalt.js';
import { isInstagramUrl, resolveInstagram } from './instagram.js';
import {
  isSpotifyUrl,
  expandSpotifyLink,
  parseSpotifyUrl,
  spotifyTrackMeta,
  spotifyCoverUrl,
  ytMusicSearch,
} from './spotify.js';
import { downloadBuffer } from './http.js';

const HELP = [
  '🤖 <b>بات دانلودر</b> — فقط لینک بفرست، همین!',
  '',
  '📸 <b>اینستاگرام</b> — لینک ریلز/پست → ویدیو',
  '🎵 <b>اسپاتیفای</b> — لینک یک ترک → mp3',
  '🎬 <b>یوتیوب، تیک‌تاک، توییتر و…</b> → از طریق cobalt',
  '',
  '⚠️ نکته‌ها:',
  '• فقط محتوای پابلیک (استوری خصوصی نه)',
  '• حداکثر حجم فایل حدود ۴۸ مگابایت',
  '• اسپاتیفای: ترک تکی (پلی‌لیست فعلاً نه)',
].join('\n');

const ERR_GENERIC = '❌ دانلود نشد. مطمئن شو لینک پابلیک هست و دوباره امتحان کن.';
const ERR_NO_COBALT =
  '⚠️ برای این سرویس به یک نمونه cobalt نیاز هست. متغیر <code>COBALT_URL</code> رو در Vercel تنظیم کن (راهنما: README-fa.md).';

const escapeHtml = (value = '') =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const firstUrl = (text) => text.match(/https?:\/\/[^\s<>"']+/i)?.[0] ?? null;

export async function handleUpdate(update) {
  const message = update?.message;
  const text = message?.text?.trim();
  if (!text) return;
  const chatId = message.chat.id;

  if (/^\/(start|help)(@[A-Za-z0-9_]+)?$/.test(text)) {
    return sendMessage(chatId, HELP);
  }

  if (/^\/id(@[A-Za-z0-9_]+)?$/.test(text)) {
    return sendMessage(chatId, `🆔 chat id: <code>${chatId}</code>`);
  }

  const link = firstUrl(text);
  if (!link) return; // plain chat — stay quiet, save resources

  try {
    if (isInstagramUrl(link)) return await deliverInstagram(message, link);
    if (isSpotifyUrl(link)) return await deliverSpotify(message, link);
    return await deliverGeneric(message, link);
  } catch (err) {
    console.error('handler failed:', err);
    return sendMessage(chatId, ERR_GENERIC);
  }
}

// Send a video: let Telegram fetch the URL itself first (free), fall back to
// downloading + uploading when Telegram can't fetch it.
async function deliverVideo(chatId, { url, filename, caption = '' }) {
  let res = await sendVideoByUrl(chatId, url, caption);
  if (!res.ok) {
    try {
      const buffer = await downloadBuffer(url);
      res = await sendVideoBuffer(chatId, buffer, filename || 'video.mp4', caption);
    } catch (err) {
      return sendMessage(chatId, `${ERR_GENERIC}\n<code>${escapeHtml(err.message)}</code>`);
    }
  }
  if (!res.ok) {
    return sendMessage(chatId, `${ERR_GENERIC}\n<code>${escapeHtml(res.description || '')}</code>`);
  }
}

async function deliverInstagram(message, link) {
  const chatId = message.chat.id;
  await sendChatAction(chatId, 'upload_video');

  const media = await resolveInstagram(link);
  if (!media) {
    return sendMessage(
      chatId,
      '❌ نتونستم این لینک اینستاگرام رو پردازش کنم.\nیا <code>COBALT_URL</code> یا <code>IG_FALLBACK_API</code> رو تنظیم کن (README-fa.md).'
    );
  }

  if (media.kind === 'carousel') {
    const res = await sendMediaGroupByUrl(
      chatId,
      media.items.map((item) => ({ type: item.type === 'video' ? 'video' : 'photo', url: item.url }))
    );
    if (res.ok) return;
    return sendMessage(chatId, ERR_GENERIC);
  }

  if (media.kind === 'file') {
    // PHP fallback streams the mp4 itself; download and upload it here.
    try {
      const buffer = await downloadBuffer(media.url);
      const res = await sendVideoBuffer(chatId, buffer, 'instagram.mp4');
      if (res.ok) return;
      return sendMessage(chatId, `${ERR_GENERIC}\n<code>${escapeHtml(res.description || '')}</code>`);
    } catch (err) {
      return sendMessage(chatId, `${ERR_GENERIC}\n<code>${escapeHtml(err.message)}</code>`);
    }
  }

  return deliverVideo(chatId, media);
}

async function deliverSpotify(message, link) {
  const chatId = message.chat.id;
  await sendChatAction(chatId, 'upload_voice');

  const target = /spotify\.link/i.test(link) ? await expandSpotifyLink(link) : link;
  const parsed = parseSpotifyUrl(target);
  if (!parsed) return sendMessage(chatId, '❌ لینک اسپاتیفای رو متوجه نشدم.');
  if (parsed.type !== 'track') {
    return sendMessage(chatId, '🎵 فعلاً فقط <b>لینک ترک تکی</b> اسپاتیفای پشتیبانی می‌شه (پلی‌لیست/آلبوم نه).');
  }

  const meta = await spotifyTrackMeta(parsed.id);
  if (!meta) {
    return sendMessage(chatId, '❌ نتونستم اطلاعات این آهنگ رو از اسپاتیفای بگیرم. لینک ترک درست و پابلیک هست؟');
  }
  if (!cobaltConfigured()) {
    return sendMessage(
      chatId,
      `${ERR_NO_COBALT}\n🔎 شناسایی شد: <b>${escapeHtml(meta.name)}</b> — ${escapeHtml(meta.artists.join(', '))}`
    );
  }

  const videoId = await ytMusicSearch([...meta.artists, meta.name].join(' '));
  if (!videoId) {
    return sendMessage(chatId, `❌ نسخه‌ای از «${escapeHtml(meta.name)}» روی یوتیوب پیدا نکردم.`);
  }

  const cobaltRes = await cobalt(`https://www.youtube.com/watch?v=${videoId}`, {
    downloadMode: 'audio',
    audioFormat: 'mp3',
    audioBitrate: '128',
  });
  if (!cobaltRes || (cobaltRes.status !== 'tunnel' && cobaltRes.status !== 'redirect')) {
    const code = cobaltRes?.error?.code || 'unknown';
    return sendMessage(chatId, `❌ گرفتن صوت از یوتیوب ناموفق بود.\n<code>${escapeHtml(code)}</code>`);
  }

  const performer = meta.artists.join(', ');
  const filename = `${performer} - ${meta.name}.mp3`.replace(/[\\/:*?"<>|]/g, '').slice(0, 100);

  let res = await sendAudioByUrl(chatId, {
    url: cobaltRes.url,
    title: meta.name,
    performer,
    duration: meta.durationSec,
  });
  if (!res.ok) {
    try {
      const buffer = await downloadBuffer(cobaltRes.url);
      let cover;
      const coverUrl = await spotifyCoverUrl(parsed.id);
      if (coverUrl) {
        try {
          cover = await downloadBuffer(coverUrl, { maxBytes: 5 * 1024 * 1024 });
        } catch {
          // cover art is optional
        }
      }
      res = await sendAudioBuffer(chatId, buffer, filename, {
        title: meta.name,
        performer,
        duration: meta.durationSec,
        cover,
      });
    } catch (err) {
      return sendMessage(chatId, `${ERR_GENERIC}\n<code>${escapeHtml(err.message)}</code>`);
    }
  }
  if (!res.ok) {
    return sendMessage(chatId, `${ERR_GENERIC}\n<code>${escapeHtml(res.description || '')}</code>`);
  }
}

// Any other cobalt-supported service (youtube, tiktok, twitter/x, facebook, …).
async function deliverGeneric(message, link) {
  const chatId = message.chat.id;
  await sendChatAction(chatId, 'upload_video');

  const res = await cobalt(link);
  if (!res) return sendMessage(chatId, ERR_NO_COBALT);

  if (res.status === 'tunnel' || res.status === 'redirect') {
    return deliverVideo(chatId, { url: res.url, filename: res.filename });
  }

  if (res.status === 'picker') {
    const items = (res.picker || []).filter((item) => item.url);
    if (items.length) {
      const sent = await sendMediaGroupByUrl(
        chatId,
        items.map((item) => ({ type: item.type === 'video' ? 'video' : 'photo', url: item.url }))
      );
      if (sent.ok) return;
    }
    return sendMessage(chatId, ERR_GENERIC);
  }

  if (res.status === 'local-processing') {
    return sendMessage(chatId, '⚠️ این لینک به پردازش ویدیویی خاصی نیاز داره که فعلاً پشتیبانی نمی‌شه.');
  }

  const code = res.error?.code || 'unknown';
  return sendMessage(chatId, `${ERR_GENERIC}\n<code>${escapeHtml(code)}</code>`);
}
