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
import { cobalt, cobaltConfigured } from './cobalt.js';
import { isInstagramUrl, resolveInstagram } from './instagram.js';
import {
  isSpotifyUrl,
  expandSpotifyLink,
  parseSpotifyUrl,
  spotifyTrackMeta,
  spotifyCollectionMeta,
  spotifyCoverUrl,
  ytMusicCandidates,
  ytMusicSearchItems,
} from './spotify.js';
import {
  isYoutubeUrl,
  parseYoutubeUrl,
  youtubeVideoMeta,
  youtubePlaylistMeta,
  youtubeSearchVideos,
} from './youtube.js';
import { tagMp3 } from './id3.js';
import { downloadBuffer } from './http.js';

const PAGE_SIZE = 8;

const HELP = [
  '🤖 <b>بات دانلودر همه‌کاره</b> — لینک بفرست یا جستجو کن!',
  '',
  '🎬 <b>یوتیوب</b> — لینک ویدیو/شورتس → منوی انتخاب کیفیت (360p تا 1080p) و MP3',
  '📑 <b>پلی‌لیست یوتیوب</b> — لیست ویدیوها با دکمه دانلود',
  '🎵 <b>اسپاتیفای</b> — لینک ترک، آلبوم، پلی‌لیست یا آرتیست → MP3 با کاور و تگ ID3',
  '📸 <b>اینستاگرام</b> — ریلز، پست و کاروسل',
  '🌐 <b>سایر سرویس‌ها</b> — تیک‌تاک، توییتر/X، ساوندکلود، ردیت و…',
  '',
  '🔎 <b>دستورهای جستجو:</b>',
  '• <code>/music نام آهنگ</code> — جستجو و دانلود MP3 از YouTube Music',
  '• <code>/yt عبارت</code> — جستجوی ویدیو در یوتیوب',
  '',
  '⚠️ حداکثر حجم فایل در تلگرام حدود ۴۸ مگابایت است.',
].join('\n');

const ERR_GENERIC = '❌ دانلود نشد. مطمئن شو لینک پابلیک هست و دوباره امتحان کن.';
const ERR_NO_COBALT =
  '⚠️ برای این سرویس به یک نمونه cobalt نیاز هست. متغیر <code>COBALT_URL</code> رو در Vercel تنظیم کن (راهنما: README-fa.md).';

const escapeHtml = (value = '') =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const truncate = (str = '', max = 46) => {
  const s = String(str).trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

const safeFilename = (name, ext) => {
  const clean = String(name || 'media')
    .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
  return `${clean || 'media'}.${ext}`;
};

const firstUrl = (text) => text.match(/https?:\/\/[^\s<>"']+/i)?.[0] ?? null;

function formatError(errOrCode) {
  const msg = typeof errOrCode === 'string' ? errOrCode : errOrCode?.message || 'unknown';
  if (msg.startsWith('FILE_TOO_BIG:')) {
    const [, sizeMb, limitMb] = msg.split(':');
    return `⚠️ حجم این فایل حدود <b>${sizeMb} مگابایت</b> است (سقف مجاز بات ${limitMb} مگابایت).\n💡 کیفیت پایین‌تر (مثلاً 360p یا 480p) یا فرمت MP3 را انتخاب کن.`;
  }
  if (msg.includes('youtube.login')) {
    return [
      '❌ یوتیوب روی سرور Cobalt درخواست تأیید ربات داد (<code>error.api.youtube.login</code>).',
      '💡 برای رفع دائمی روی Render، سرویس <code>yt-session-generator</code> را به <code>YOUTUBE_SESSION_SERVER</code> وصل کن (راهنمای کامل در README-fa.md).',
    ].join('\n');
  }
  if (msg.includes('timeout') || msg.includes('waking up')) {
    return '😴 سرور Cobalt روی Render در حال بیدار شدن بود و تایم‌اوت شد.\n🔄 همین الان دوباره بفرست یا دوباره روی دکمه بزن — الان بیدار شده!';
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

  const ytSearchMatch = text.match(/^\/yt(?:@[A-Za-z0-9_]+)?\s+(.+)/i);
  if (ytSearchMatch) {
    return handleYoutubeSearch(chatId, ytSearchMatch[1].trim());
  }

  const link = firstUrl(text);
  if (!link) return; // plain chat — stay quiet, save resources

  try {
    if (isInstagramUrl(link)) return await deliverInstagram(message, link);
    if (isSpotifyUrl(link)) return await deliverSpotify(chatId, link);
    if (isYoutubeUrl(link)) return await deliverYoutubeLink(chatId, link);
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
    // yt:d:<videoId>:<mode>  (mode: 360 | 480 | 720 | 1080 | a128 | a256)
    if (data.startsWith('yt:d:')) {
      const [, , videoId, mode] = data.split(':');
      return await downloadYoutubeMedia(chatId, videoId, mode);
    }

    // yt:v:<videoId>  (open quality picker for a video)
    if (data.startsWith('yt:v:')) {
      const videoId = data.slice(5);
      return await showYoutubeMenu(chatId, videoId);
    }

    // yt:p:<playlistId>:<page>
    if (data.startsWith('yt:p:')) {
      const rest = data.slice(5);
      const cut = rest.lastIndexOf(':');
      const playlistId = rest.slice(0, cut);
      const page = Math.max(0, Number(rest.slice(cut + 1)) || 0);
      return await showYoutubePlaylist(chatId, playlistId, page, messageId);
    }

    // sp:t:<trackId>  (download a single Spotify track)
    if (data.startsWith('sp:t:')) {
      const trackId = data.slice(5);
      return await downloadSpotifyTrack(chatId, trackId);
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
  } catch (err) {
    console.error('callback failed:', err);
    return sendMessage(chatId, formatError(err));
  }
}

// ---------- Search Commands ----------

async function handleMusicSearch(chatId, query) {
  await sendChatAction(chatId, 'typing');
  const items = await ytMusicSearchItems(query, { songsOnly: true, limit: 6 });
  if (!items.length) {
    return sendMessage(chatId, `❌ آهنگی برای «<b>${escapeHtml(query)}</b>» پیدا نکردم.`);
  }
  const keyboard = items.map((item, idx) => [
    {
      text: `🎵 ${idx + 1}. ${truncate(`${item.title}${item.subtitle ? ` — ${item.subtitle.split('•')[0].trim()}` : ''}`, 52)}`,
      callback_data: `yt:d:${item.videoId}:a128`,
    },
  ]);
  return sendMessage(chatId, `🔎 نتایج جستجوی موسیقی برای «<b>${escapeHtml(query)}</b>»:\nروی آهنگ مورد نظر بزن تا MP3 دانلود شود:`, {
    inline_keyboard: keyboard,
  });
}

async function handleYoutubeSearch(chatId, query) {
  await sendChatAction(chatId, 'typing');
  const items = await youtubeSearchVideos(query, 6);
  if (!items.length) {
    return sendMessage(chatId, `❌ ویدیویی برای «<b>${escapeHtml(query)}</b>» پیدا نکردم.`);
  }
  const keyboard = items.map((item, idx) => [
    {
      text: `🎬 ${idx + 1}. ${truncate(item.title, 48)}${item.duration ? ` (${item.duration})` : ''}`,
      callback_data: `yt:v:${item.id}`,
    },
  ]);
  return sendMessage(chatId, `🔎 نتایج جستجوی یوتیوب برای «<b>${escapeHtml(query)}</b>»:\nیکی را انتخاب کن:`, {
    inline_keyboard: keyboard,
  });
}

// ---------- Media Delivery Helpers ----------

// For direct CDN URLs (redirect), let Telegram fetch the URL first (free).
// For Cobalt /tunnel URLs (chunked stream, no Content-Length), download and
// upload directly so we never waste 20-30s on Telegram URL fetch failures.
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

async function deliverTaggedAudio(
  chatId,
  url,
  { title, artist, album, year, duration, coverUrl, filename },
  statusMsgId = null
) {
  try {
    await setStatus(chatId, statusMsgId, '📥 در حال دانلود صدا و ثبت تگ و کاور...');
    await sendChatAction(chatId, 'upload_voice');

    const [rawAudio, cover] = await Promise.all([
      downloadBuffer(url),
      coverUrl
        ? downloadBuffer(coverUrl, { maxBytes: 4 * 1024 * 1024, timeoutMs: 12000 }).catch(() => null)
        : Promise.resolve(null),
    ]);

    const tagged = tagMp3(rawAudio, { title, artist, album, year, cover });
    const outName = filename || safeFilename(artist ? `${artist} - ${title}` : title, 'mp3');

    const res = await sendAudioBuffer(chatId, tagged, outName, {
      title,
      performer: artist,
      duration,
      cover,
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

// ---------- YouTube (Video Quality Picker + Playlists) ----------

async function deliverYoutubeLink(chatId, link) {
  const parsed = parseYoutubeUrl(link);
  if (!parsed) return deliverGeneric({ chat: { id: chatId } }, link);

  if (parsed.type === 'playlist') {
    return showYoutubePlaylist(chatId, parsed.id, 0);
  }
  return showYoutubeMenu(chatId, parsed.id, parsed.playlistId);
}

async function showYoutubeMenu(chatId, videoId, playlistId = null) {
  await sendChatAction(chatId, 'typing');
  const meta = await youtubeVideoMeta(videoId);

  const keyboard = [
    [
      { text: '🎬 360p', callback_data: `yt:d:${videoId}:360` },
      { text: '🎬 480p', callback_data: `yt:d:${videoId}:480` },
      { text: '🎬 720p', callback_data: `yt:d:${videoId}:720` },
    ],
    [
      { text: '🎬 1080p', callback_data: `yt:d:${videoId}:1080` },
      { text: '🎵 MP3 128k', callback_data: `yt:d:${videoId}:a128` },
      { text: '🎵 MP3 256k', callback_data: `yt:d:${videoId}:a256` },
    ],
  ];
  if (playlistId && playlistId.length <= 52) {
    keyboard.push([{ text: '📑 نمایش کل پلی‌لیست', callback_data: `yt:p:${playlistId}:0` }]);
  }

  const lines = [
    `🎬 <b>${escapeHtml(meta.title)}</b>`,
    meta.author ? `👤 ${escapeHtml(meta.author)}` : '',
    '',
    'فرمت و کیفیت مورد نظرت را انتخاب کن:',
  ].filter(Boolean);

  return sendMessage(chatId, lines.join('\n'), { inline_keyboard: keyboard });
}

async function showYoutubePlaylist(chatId, playlistId, page = 0, editMsgId = null) {
  await sendChatAction(chatId, 'typing');
  const pl = await youtubePlaylistMeta(playlistId);
  if (!pl || !pl.items.length) {
    const msg = '❌ نتونستم لیست ویدیوهای این پلی‌لیست یوتیوب را بخوانم (مطمئن شو پابلیک است).';
    return editMsgId ? editMessageText(chatId, editMsgId, msg) : sendMessage(chatId, msg);
  }

  const totalPages = Math.max(1, Math.ceil(pl.items.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const slice = pl.items.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const keyboard = slice.map((item, i) => [
    {
      text: `🎬 ${safePage * PAGE_SIZE + i + 1}. ${truncate(item.title, 50)}`,
      callback_data: `yt:v:${item.id}`,
    },
  ]);

  if (totalPages > 1 && playlistId.length <= 52) {
    const nav = [];
    if (safePage > 0) nav.push({ text: '◀️ قبلی', callback_data: `yt:p:${playlistId}:${safePage - 1}` });
    nav.push({ text: `صفحه ${safePage + 1}/${totalPages}`, callback_data: `yt:p:${playlistId}:${safePage}` });
    if (safePage < totalPages - 1) {
      nav.push({ text: 'بعدی ▶️', callback_data: `yt:p:${playlistId}:${safePage + 1}` });
    }
    keyboard.push(nav);
  }

  const text = [
    `📑 <b>${escapeHtml(pl.title)}</b>`,
    `تعداد ویدیو: ${pl.items.length} — روی هر ویدیو بزن تا کیفیت را انتخاب کنی:`,
  ].join('\n');

  return editMsgId
    ? editMessageText(chatId, editMsgId, text, { inline_keyboard: keyboard })
    : sendMessage(chatId, text, { inline_keyboard: keyboard });
}

async function downloadYoutubeMedia(chatId, videoId, mode = '720') {
  if (!cobaltConfigured()) return sendMessage(chatId, ERR_NO_COBALT);

  const isAudio = mode.startsWith('a');
  const bitrate = mode === 'a256' ? '256' : '128';
  const quality = ['360', '480', '720', '1080'].includes(mode) ? mode : '720';

  const statusMsgId = await setStatus(
    chatId,
    null,
    isAudio
      ? `⏳ در حال آماده کردن MP3 (${bitrate}kbps)...`
      : `⏳ در حال آماده کردن ویدیو (${quality}p)...`
  );
  await sendChatAction(chatId, isAudio ? 'upload_voice' : 'upload_video');

  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const [meta, cobaltRes] = await Promise.all([
    youtubeVideoMeta(videoId),
    cobalt(
      url,
      isAudio
        ? { downloadMode: 'audio', audioFormat: 'mp3', audioBitrate: bitrate }
        : { videoQuality: quality }
    ),
  ]);

  if (!cobaltRes || (cobaltRes.status !== 'tunnel' && cobaltRes.status !== 'redirect')) {
    return setStatus(chatId, statusMsgId, formatError(cobaltRes?.error?.code || 'unknown'));
  }

  if (isAudio) {
    return deliverTaggedAudio(
      chatId,
      cobaltRes.url,
      {
        title: meta.title,
        artist: meta.author,
        coverUrl: meta.thumbnailUrl,
        filename: safeFilename(meta.title, 'mp3'),
      },
      statusMsgId
    );
  }

  return deliverVideo(
    chatId,
    {
      url: cobaltRes.url,
      filename: safeFilename(`${meta.title} (${quality}p)`, 'mp4'),
      caption: meta.title,
      isTunnel: cobaltRes.status === 'tunnel',
    },
    statusMsgId
  );
}

// ---------- Spotify (Tracks, Albums, Playlists, Artists + spotDL-style Matching & ID3) ----------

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
      text: `🎵 ${safePage * PAGE_SIZE + i + 1}. ${truncate(`${track.name}${track.artists.length ? ` — ${track.artists[0]}` : ''}`, 50)}`,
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
    `تعداد ترک‌ها: ${col.tracks.length} — روی هر آهنگ بزن تا MP3 با کاور دانلود شود:`,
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
  if (!cobaltConfigured()) {
    return setStatus(
      chatId,
      statusMsgId,
      `${ERR_NO_COBALT}\n🔎 شناسایی شد: <b>${escapeHtml(meta.name)}</b> — ${escapeHtml(performer)}`
    );
  }

  await setStatus(
    chatId,
    statusMsgId,
    `🎵 <b>${escapeHtml(meta.name)}</b> — ${escapeHtml(performer)}\n⏳ در حال پیدا کردن بهترین نسخه صوتی و دانلود...`
  );

  const candidates = await ytMusicCandidates(meta, 3);
  if (!candidates.length) {
    return setStatus(chatId, statusMsgId, `❌ نسخه‌ای از «${escapeHtml(meta.name)}» روی YouTube Music پیدا نکردم.`);
  }

  let cobaltRes = null;
  let lastCode = 'unknown';
  for (const videoId of candidates) {
    const attempt = await cobalt(`https://www.youtube.com/watch?v=${videoId}`, {
      downloadMode: 'audio',
      audioFormat: 'mp3',
      audioBitrate: '128',
    });
    if (attempt && (attempt.status === 'tunnel' || attempt.status === 'redirect')) {
      cobaltRes = attempt;
      break;
    }
    lastCode = attempt?.error?.code || 'unknown';
    // If server timed out waking up, don't burn remaining 60s budget on extra retries
    if (lastCode.includes('timeout')) break;
  }

  if (!cobaltRes) {
    return setStatus(chatId, statusMsgId, formatError(lastCode));
  }

  const coverUrl = meta.coverUrl || (await spotifyCoverUrl(trackId));
  return deliverTaggedAudio(
    chatId,
    cobaltRes.url,
    {
      title: meta.name,
      artist: performer,
      year: meta.year,
      duration: meta.durationSec,
      coverUrl,
      filename: safeFilename(`${performer} - ${meta.name}`, 'mp3'),
    },
    statusMsgId
  );
}

// ---------- Instagram & Generic Cobalt ----------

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

// Any other cobalt-supported service (tiktok, twitter/x, facebook, soundcloud, reddit, …).
async function deliverGeneric(message, link) {
  const chatId = message.chat.id;
  const statusMsgId = await setStatus(chatId, null, '⏳ در حال دریافت از سرور...');
  await sendChatAction(chatId, 'upload_video');

  const res = await cobalt(link);
  if (!res) return setStatus(chatId, statusMsgId, ERR_NO_COBALT);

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
