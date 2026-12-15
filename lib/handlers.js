import {
  sendMessage,
  editMessageText,
  deleteMessage,
  answerCallbackQuery,
  sendChatAction,
  sendVideoByUrl,
  sendVideoBuffer,
  sendMediaGroupByUrl,
  sendAudioBuffer,
} from './telegram.js';
import { cobalt } from './cobalt.js';
import { isInstagramUrl, resolveInstagram } from './instagram.js';
import {
  isSpotifyUrl,
  expandSpotifyLink,
  parseSpotifyUrl,
  spotifyTrackMeta,
  spotifyCollectionMeta,
  spotifyCoverUrl,
  findSoundCloudMatches,
} from './spotify.js';
import {
  isSoundCloudUrl,
  resolveSoundCloud,
  getSoundCloudTrackById,
  getSoundCloudPlaylistById,
  searchSoundCloud,
  downloadSoundCloudTrack,
} from './soundcloud.js';
import { tagMp3 } from './id3.js';
import { downloadBuffer } from './http.js';

const PAGE_SIZE = 8;

const YT_HOSTS = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/;
const isYoutubeUrl = (raw) => {
  try {
    return YT_HOSTS.test(new URL(raw).hostname.replace(/^www\./, '').toLowerCase());
  } catch {
    return false;
  }
};

const HELP = [
  '🤖 <b>بات دانلودر همه‌کاره</b> — فقط لینک بفرست یا اسم آهنگ را جستجو کن!',
  '',
  '🎵 <b>اسپاتیفای</b> — ترک، آلبوم، پلی‌لیست و آرتیست (با کاور و تگ)',
  '🟠 <b>ساندکلاد</b> — ترک و پلی‌لیست (حتی لینک کوتاه on.soundcloud.com)',
  '📸 <b>اینستاگرام</b> — ریلز، پست و کاروسل',
  '🌐 <b>سایر شبکه‌ها</b> — تیک‌تاک، توییتر/X، ردیت و… (در صورت فعال بودن cobalt)',
  '',
  '🔎 <b>جستجوی مستقیم آهنگ:</b>',
  '• <code>/music نام آهنگ</code> — جستجو و دانلود مستقیم با یک کلیک',
  '',
  '⚠️ حداکثر حجم فایل در تلگرام حدود ۴۸ مگابایت است.',
].join('\n');

const ERR_GENERIC = '❌ دانلود نشد. مطمئن شو لینک پابلیک هست و دوباره امتحان کن.';

const escapeHtml = (value = '') =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const truncate = (str = '', max = 48) => {
  const s = String(str).trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

const safeFilename = (name, ext) => {
  const clean = String(name || 'audio')
    .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
  return `${clean || 'audio'}.${ext}`;
};

const formatDuration = (sec) => {
  if (!sec || sec <= 0) return '';
  const m = Math.floor(sec / 60);
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
};

const firstUrl = (text) => text.match(/https?:\/\/[^\s<>"']+/i)?.[0] ?? null;

function formatError(errOrCode) {
  const msg = typeof errOrCode === 'string' ? errOrCode : errOrCode?.message || 'unknown';
  if (msg.startsWith('FILE_TOO_BIG:')) {
    const [, sizeMb, limitMb] = msg.split(':');
    return `⚠️ حجم این فایل حدود <b>${sizeMb} مگابایت</b> است (بیشتر از سقف مجاز ${limitMb} مگابایت تلگرام).`;
  }
  if (msg.includes('DRM') || msg.includes('preview-only')) {
    return '⚠️ این ترک روی ساندکلاد محافظت‌شده (Go+/DRM) است و نسخه کامل رایگان ندارد.';
  }
  if (msg.includes('timeout') || msg.includes('waking up')) {
    return '😴 سرور کمی تأخیر داشت و تایم‌اوت شد. لطفاً یک بار دیگر امتحان کن.';
  }
  return `${ERR_GENERIC}\n<code>${escapeHtml(msg)}</code>`;
}

async function setStatus(chatId, statusMsgId, text) {
  if (statusMsgId) {
    await editMessageText(chatId, statusMsgId, text).catch(() => {});
    return statusMsgId;
  }
  const res = await sendMessage(chatId, text);
  return res?.result?.message_id || null;
}

async function clearStatus(chatId, statusMsgId) {
  if (statusMsgId) await deleteMessage(chatId, statusMsgId).catch(() => {});
}

export async function handleUpdate(update) {
  if (update?.callback_query) {
    return handleCallback(update.callback_query);
  }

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

  const musicMatch = text.match(/^\/(?:music|song)(?:@[A-Za-z0-9_]+)?\s+(.+)/i);
  if (musicMatch) {
    return handleMusicSearch(chatId, musicMatch[1].trim());
  }

  const link = firstUrl(text);
  if (!link) return; // plain chat — stay quiet, save resources

  try {
    if (isYoutubeUrl(link)) {
      return sendMessage(
        chatId,
        '❌ دانلود از یوتیوب در این بات غیرفعال است.\nاز لینک <b>اسپاتیفای</b>، <b>ساندکلاد</b> یا <b>اینستاگرام</b> استفاده کن (یا با <code>/music اسم آهنگ</code> جستجو کن).'
      );
    }
    if (isInstagramUrl(link)) return await deliverInstagram(message, link);
    if (isSoundCloudUrl(link)) return await deliverSoundCloudUrl(chatId, link);
    if (isSpotifyUrl(link)) return await deliverSpotify(chatId, link);
    return await deliverGeneric(message, link);
  } catch (err) {
    console.error('handler failed:', err);
    return sendMessage(chatId, formatError(err));
  }
}

async function handleCallback(cb) {
  const chatId = cb.message?.chat?.id;
  const messageId = cb.message?.message_id;
  const data = cb.data || '';
  if (!chatId) return;

  await answerCallbackQuery(cb.id, 'در حال پردازش...').catch(() => {});

  try {
    // sp:t:<trackId>  (download a single Spotify track)
    if (data.startsWith('sp:t:')) {
      return await downloadSpotifyTrack(chatId, data.slice(5));
    }

    // sp:c:<a|p|r>:<id>:<page>  (Spotify album/playlist/artist pagination)
    if (data.startsWith('sp:c:')) {
      const [, , shortType, id, pageStr] = data.split(':');
      const typeMap = { a: 'album', p: 'playlist', r: 'artist' };
      const type = typeMap[shortType];
      if (type && id) {
        return await showSpotifyCollection(chatId, type, id, Math.max(0, Number(pageStr) || 0), messageId);
      }
    }

    // sc:t:<trackId>  (download a SoundCloud track by ID)
    if (data.startsWith('sc:t:')) {
      return await downloadSoundCloudById(chatId, data.slice(5));
    }

    // sc:p:<playlistId>:<page>  (SoundCloud playlist pagination)
    if (data.startsWith('sc:p:')) {
      const [, , playlistId, pageStr] = data.split(':');
      if (playlistId) {
        const pl = await getSoundCloudPlaylistById(playlistId);
        if (pl) return await showSoundCloudPlaylist(chatId, pl, Math.max(0, Number(pageStr) || 0), messageId);
      }
    }
  } catch (err) {
    console.error('callback failed:', err);
    return sendMessage(chatId, formatError(err));
  }
}

// ---------- Search Command (/music) ----------

async function handleMusicSearch(chatId, query) {
  await sendChatAction(chatId, 'typing');
  const items = await searchSoundCloud(query, { limit: 12, playableOnly: true });
  if (!items.length) {
    return sendMessage(chatId, `❌ آهنگی برای «<b>${escapeHtml(query)}</b>» پیدا نکردم.`);
  }
  const top = items.slice(0, 6);
  const keyboard = top.map((item, idx) => {
    const dur = formatDuration(item.durationSec);
    const label = `${idx + 1}. ${truncate(item.title, 42)}${dur ? ` (${dur})` : ''}`;
    return [{ text: `🎵 ${label}`, callback_data: `sc:t:${item.id}` }];
  });
  return sendMessage(
    chatId,
    `🔎 نتایج جستجوی «<b>${escapeHtml(query)}</b>»:\nروی آهنگ مورد نظر بزن تا دانلود شود:`,
    { inline_keyboard: keyboard }
  );
}

// ---------- Audio & Video Delivery Helpers ----------

async function sendAudioWithMetadata(
  chatId,
  { buffer, ext, mime, title, artist, year, duration, coverUrl },
  statusMsgId = null
) {
  try {
    await sendChatAction(chatId, 'upload_voice');
    const cover = coverUrl
      ? await downloadBuffer(coverUrl, { maxBytes: 4 * 1024 * 1024, timeoutMs: 10000 }).catch(() => null)
      : null;

    const finalBuffer =
      ext === 'mp3' ? tagMp3(buffer, { title, artist, year, cover }) : buffer;
    const filename = safeFilename(artist ? `${artist} - ${title}` : title, ext);

    const res = await sendAudioBuffer(chatId, finalBuffer, filename, {
      title,
      performer: artist,
      duration,
      cover,
      mime,
    });

    if (res.ok) {
      await clearStatus(chatId, statusMsgId);
      return true;
    }
    await setStatus(chatId, statusMsgId, `${ERR_GENERIC}\n<code>${escapeHtml(res.description || '')}</code>`);
    return false;
  } catch (err) {
    await setStatus(chatId, statusMsgId, formatError(err));
    return false;
  }
}

async function deliverVideo(chatId, { url, filename, caption = '', isTunnel = false }, statusMsgId = null) {
  if (!isTunnel) {
    const res = await sendVideoByUrl(chatId, url, caption);
    if (res.ok) {
      await clearStatus(chatId, statusMsgId);
      return;
    }
  }

  try {
    await setStatus(chatId, statusMsgId, '📥 در حال دانلود ویدیو و ارسال به تلگرام...');
    await sendChatAction(chatId, 'upload_video');
    const buffer = await downloadBuffer(url);
    const res = await sendVideoBuffer(chatId, buffer, filename || 'video.mp4', caption);
    if (res.ok) {
      await clearStatus(chatId, statusMsgId);
      return;
    }
    return setStatus(chatId, statusMsgId, `${ERR_GENERIC}\n<code>${escapeHtml(res.description || '')}</code>`);
  } catch (err) {
    return setStatus(chatId, statusMsgId, formatError(err));
  }
}

// ---------- SoundCloud (Tracks & Playlists — 100% inside Vercel!) ----------

async function deliverSoundCloudUrl(chatId, link) {
  await sendChatAction(chatId, 'typing');
  const statusMsgId = await setStatus(chatId, null, '🟠 در حال بررسی لینک ساندکلاد...');

  const resolved = await resolveSoundCloud(link);
  if (!resolved) {
    return setStatus(chatId, statusMsgId, '❌ نتونستم این لینک ساندکلاد را بخوانم (مطمئن شو لینک پابلیک است).');
  }

  if (resolved.kind === 'playlist') {
    await clearStatus(chatId, statusMsgId);
    return showSoundCloudPlaylist(chatId, resolved, 0);
  }

  return downloadSoundCloudTrackAndSend(chatId, resolved.track, statusMsgId);
}

async function downloadSoundCloudById(chatId, trackId) {
  const statusMsgId = await setStatus(chatId, null, '🟠 در حال دریافت آهنگ...');
  const track = await getSoundCloudTrackById(trackId);
  if (!track) {
    return setStatus(chatId, statusMsgId, '❌ این آهنگ روی ساندکلاد پیدا نشد.');
  }
  return downloadSoundCloudTrackAndSend(chatId, track, statusMsgId);
}

async function downloadSoundCloudTrackAndSend(chatId, track, statusMsgId = null) {
  let target = track;

  // If the direct SoundCloud link is Go+/DRM protected, try finding a playable full version on SoundCloud.
  if (!target.playable) {
    await setStatus(
      chatId,
      statusMsgId,
      `🟠 <b>${escapeHtml(track.title)}</b>\n⚠️ نسخه رسمی قفل Go+/DRM است؛ در حال جستجوی نسخه کامل قابل دانلود...`
    );
    const alts = await findSoundCloudMatches(
      { name: track.title, artists: track.artist ? [track.artist] : [], durationSec: track.durationSec },
      2
    );
    if (!alts.length) {
      return setStatus(
        chatId,
        statusMsgId,
        '⚠️ این ترک روی ساندکلاد قفل Go+/DRM دارد و نسخه کامل رایگانی برایش پیدا نشد.'
      );
    }
    target = alts[0];
  }

  await setStatus(
    chatId,
    statusMsgId,
    `🟠 <b>${escapeHtml(track.title)}</b>${track.artist ? ` — ${escapeHtml(track.artist)}` : ''}\n📥 در حال دانلود و ارسال...`
  );

  try {
    const audio = await downloadSoundCloudTrack(target);
    return sendAudioWithMetadata(
      chatId,
      {
        ...audio,
        title: track.title,
        artist: track.artist,
        duration: track.durationSec || target.durationSec,
        coverUrl: track.coverUrl || target.coverUrl,
      },
      statusMsgId
    );
  } catch (err) {
    return setStatus(chatId, statusMsgId, formatError(err));
  }
}

async function showSoundCloudPlaylist(chatId, pl, page = 0, editMsgId = null) {
  if (!pl.tracks?.length) {
    const msg = '❌ این پلی‌لیست ساندکلاد خالی است یا قابل خواندن نیست.';
    return editMsgId ? editMessageText(chatId, editMsgId, msg) : sendMessage(chatId, msg);
  }

  const totalPages = Math.max(1, Math.ceil(pl.tracks.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const slice = pl.tracks.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const keyboard = slice.map((track, i) => [
    {
      text: `🟠 ${safePage * PAGE_SIZE + i + 1}. ${truncate(track.title, 48)}`,
      callback_data: `sc:t:${track.id}`,
    },
  ]);

  if (totalPages > 1 && pl.id) {
    const nav = [];
    if (safePage > 0) nav.push({ text: '◀️ قبلی', callback_data: `sc:p:${pl.id}:${safePage - 1}` });
    nav.push({ text: `صفحه ${safePage + 1}/${totalPages}`, callback_data: `sc:p:${pl.id}:${safePage}` });
    if (safePage < totalPages - 1) {
      nav.push({ text: 'بعدی ▶️', callback_data: `sc:p:${pl.id}:${safePage + 1}` });
    }
    keyboard.push(nav);
  }

  const text = [
    `🟠 پلی‌لیست: <b>${escapeHtml(pl.title)}</b>`,
    pl.artist ? `👤 ${escapeHtml(pl.artist)}` : '',
    `تعداد ترک‌ها: ${pl.tracks.length} — روی هر آهنگ بزن تا دانلود شود:`,
  ]
    .filter(Boolean)
    .join('\n');

  return editMsgId
    ? editMessageText(chatId, editMsgId, text, { inline_keyboard: keyboard })
    : sendMessage(chatId, text, { inline_keyboard: keyboard });
}

// ---------- Spotify (Tracks, Albums, Playlists, Artists — via SoundCloud, 100% inside Vercel!) ----------

async function deliverSpotify(chatId, link) {
  const target = /(?:spotify\.link|spoti\.fi)/i.test(link) ? await expandSpotifyLink(link) : link;
  const parsed = parseSpotifyUrl(target);
  if (!parsed) return sendMessage(chatId, '❌ لینک اسپاتیفای رو متوجه نشدم.');

  if (parsed.type === 'track') {
    return downloadSpotifyTrack(chatId, parsed.id);
  }
  return showSpotifyCollection(chatId, parsed.type, parsed.id, 0);
}

async function showSpotifyCollection(chatId, type, id, page = 0, editMsgId = null) {
  await sendChatAction(chatId, 'typing');
  const col = await spotifyCollectionMeta(type, id);
  if (!col || !col.tracks.length) {
    const msg = '❌ نتونستم لیست آهنگ‌های این لینک اسپاتیفای را بخوانم (مطمئن شو پابلیک است).';
    return editMsgId ? editMessageText(chatId, editMsgId, msg) : sendMessage(chatId, msg);
  }

  const shortType = type === 'album' ? 'a' : type === 'playlist' ? 'p' : 'r';
  const label = type === 'album' ? '💿 آلبوم' : type === 'playlist' ? '🎶 پلی‌لیست' : '🎤 آثار برتر';
  const totalPages = Math.max(1, Math.ceil(col.tracks.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const slice = col.tracks.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const keyboard = slice.map((track, i) => [
    {
      text: `🎵 ${safePage * PAGE_SIZE + i + 1}. ${truncate(`${track.name}${track.artists.length ? ` — ${track.artists[0]}` : ''}`, 48)}`,
      callback_data: `sp:t:${track.id}`,
    },
  ]);

  if (totalPages > 1) {
    const nav = [];
    if (safePage > 0) nav.push({ text: '◀️ قبلی', callback_data: `sp:c:${shortType}:${id}:${safePage - 1}` });
    nav.push({ text: `صفحه ${safePage + 1}/${totalPages}`, callback_data: `sp:c:${shortType}:${id}:${safePage}` });
    if (safePage < totalPages - 1) {
      nav.push({ text: 'بعدی ▶️', callback_data: `sp:c:${shortType}:${id}:${safePage + 1}` });
    }
    keyboard.push(nav);
  }

  const text = [
    `${label}: <b>${escapeHtml(col.name)}</b>`,
    col.subtitle ? `👤 ${escapeHtml(col.subtitle)}` : '',
    `تعداد ترک‌ها: ${col.tracks.length} — روی هر آهنگ بزن تا دانلود شود:`,
  ]
    .filter(Boolean)
    .join('\n');

  return editMsgId
    ? editMessageText(chatId, editMsgId, text, { inline_keyboard: keyboard })
    : sendMessage(chatId, text, { inline_keyboard: keyboard });
}

async function downloadSpotifyTrack(chatId, trackId) {
  await sendChatAction(chatId, 'upload_voice');
  const statusMsgId = await setStatus(chatId, null, '🔎 در حال خواندن اطلاعات آهنگ از اسپاتیفای...');

  const meta = await spotifyTrackMeta(trackId);
  if (!meta) {
    return setStatus(chatId, statusMsgId, '❌ نتونستم اطلاعات این آهنگ رو از اسپاتیفای بگیرم. لینک ترک درست و پابلیک هست؟');
  }

  const performer = meta.artists.join(', ');
  await setStatus(
    chatId,
    statusMsgId,
    `🎵 <b>${escapeHtml(meta.name)}</b> — ${escapeHtml(performer)}\n⏳ در حال پیدا کردن بهترین نسخه صوتی و دانلود...`
  );

  const matches = await findSoundCloudMatches(meta, 3);
  if (!matches.length) {
    return setStatus(
      chatId,
      statusMsgId,
      `❌ نسخه کامل قابل دانلودی برای «<b>${escapeHtml(meta.name)}</b>» پیدا نکردم.\n💡 می‌تونی با دستور <code>/music ${escapeHtml(meta.name)}</code> دستی جستجو کنی.`
    );
  }

  let audio = null;
  let lastErr = null;
  for (const candidate of matches) {
    try {
      audio = await downloadSoundCloudTrack(candidate);
      break;
    } catch (err) {
      lastErr = err;
    }
  }

  if (!audio) {
    return setStatus(chatId, statusMsgId, formatError(lastErr || 'download failed'));
  }

  const coverUrl = meta.coverUrl || (await spotifyCoverUrl(trackId));
  return sendAudioWithMetadata(
    chatId,
    {
      ...audio,
      title: meta.name,
      artist: performer,
      year: meta.year,
      duration: meta.durationSec,
      coverUrl,
    },
    statusMsgId
  );
}

// ---------- Instagram & Generic Cobalt (TikTok, Twitter/X, Reddit, …) ----------

async function deliverInstagram(message, link) {
  const chatId = message.chat.id;
  await sendChatAction(chatId, 'upload_video');

  const media = await resolveInstagram(link);
  if (!media) {
    return sendMessage(
      chatId,
      '❌ نتونستم این لینک اینستاگرام رو پردازش کنم. مطمئن شو پست/ریلز پابلیک است و دوباره امتحان کن.'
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
    try {
      const buffer = await downloadBuffer(media.url);
      const res = await sendVideoBuffer(chatId, buffer, 'instagram.mp4');
      if (res.ok) return;
      return sendMessage(chatId, `${ERR_GENERIC}\n<code>${escapeHtml(res.description || '')}</code>`);
    } catch (err) {
      return sendMessage(chatId, formatError(err));
    }
  }

  return deliverVideo(chatId, media);
}

// Other cobalt-supported platforms (tiktok, twitter/x, facebook, reddit, …).
async function deliverGeneric(message, link) {
  const chatId = message.chat.id;
  const statusMsgId = await setStatus(chatId, null, '⏳ در حال دریافت از سرور...');
  await sendChatAction(chatId, 'upload_video');

  const res = await cobalt(link);
  if (!res) {
    return setStatus(
      chatId,
      statusMsgId,
      '⚠️ این لینک پشتیبانی نمی‌شود.\nسرویس‌های فعال: <b>اسپاتیفای</b>، <b>ساندکلاد</b>، <b>اینستاگرام</b> (و دستور <code>/music</code>).'
    );
  }

  if (res.status === 'tunnel' || res.status === 'redirect') {
    return deliverVideo(
      chatId,
      { url: res.url, filename: res.filename, isTunnel: res.status === 'tunnel' },
      statusMsgId
    );
  }

  if (res.status === 'picker') {
    const items = (res.picker || []).filter((item) => item.url);
    if (items.length) {
      const sent = await sendMediaGroupByUrl(
        chatId,
        items.map((item) => ({ type: item.type === 'video' ? 'video' : 'photo', url: item.url }))
      );
      if (sent.ok) {
        await clearStatus(chatId, statusMsgId);
        return;
      }
    }
    return setStatus(chatId, statusMsgId, ERR_GENERIC);
  }

  if (res.status === 'local-processing') {
    return setStatus(chatId, statusMsgId, '⚠️ این لینک به پردازش ویدیویی خاصی نیاز داره که فعلاً پشتیبانی نمی‌شه.');
  }

  return setStatus(chatId, statusMsgId, formatError(res.error?.code || 'unknown'));
}
