import {
  sendMessage,
  editMessageText,
  deleteMessage,
  answerCallbackQuery,
  sendChatAction,
  sendVideoByUrl,
  sendVideoBuffer,
  sendPhotoByUrl,
  sendPhotoBuffer,
  sendMediaGroupByUrl,
  sendAudioBuffer,
} from './telegram.js';
import { cobalt, fetchStudioAudio, audioBackendConfigured } from './cobalt.js';
import { isInstagramUrl, resolveInstagram } from './instagram.js';
import {
  isSpotifyUrl,
  expandSpotifyLink,
  parseSpotifyUrl,
  spotifyTrackMeta,
  spotifyCollectionMeta,
  spotifyCoverUrl,
  findStudioCandidates,
} from './spotify.js';
import {
  isSoundCloudUrl,
  resolveSoundCloud,
  getSoundCloudTrackById,
  getSoundCloudPlaylistById,
  searchSoundCloud,
  searchSoundCloudAlbums,
  downloadSoundCloudTrack,
} from './soundcloud.js';
import {
  searchDeezerTracks,
  searchDeezerAlbums,
  getDeezerAlbum,
  getDeezerTrack,
  getNewChartTracks,
} from './deezer.js';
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

const ERR_GENERIC = '❌ دانلود نشد. مطمئن شو لینک پابلیک است و دوباره امتحان کن.';

const escapeHtml = (value = '') =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const truncate = (str = '', max = 46) => {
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

const fitsCallback = (str) => Buffer.byteLength(str, 'utf8') <= 64;

const firstUrl = (text) => text.match(/https?:\/\/[^\s<>"']+/i)?.[0] ?? null;

// ---------- Clean, Separated Menu Views ----------

const HOME_TEXT = [
  '✨ <b>بات دانلودر موسیقی و اینستاگرام</b>',
  '',
  'هر بخش کاملاً جداست تا نتایج قاطی نشوند:',
  '',
  '🎵 <b>بخش موسیقی رسمی (اسپاتیفای / آلبوم / ترک)</b>',
  '   اسم آهنگ یا لینک اسپاتیفای رو بفرست → فقط نسخه اصلی استودیویی',
  '🟠 <b>بخش جداگانه ساندکلاد</b>',
  '   لینک ساندکلاد بفرست یا با <code>/sc نام</code> جداگانه سرچ کن',
  '📸 <b>اینستاگرام</b>',
  '   لینک ریلز، پست، عکس یا کاروسل بفرست',
].join('\n');

const HOME_KEYBOARD = {
  inline_keyboard: [
    [
      { text: '🎵 جستجوی ترک رسمی', callback_data: 'm:track' },
      { text: '💿 جستجوی آلبوم رسمی', callback_data: 'm:album' },
    ],
    [
      { text: '🔥 آهنگ‌های جدید', callback_data: 'm:new:0' },
      { text: '🎧 راهنمای اسپاتیفای', callback_data: 'm:sp' },
    ],
    [
      { text: '🟠 بخش ساندکلاد (جدا)', callback_data: 'm:sc' },
      { text: '📸 اینستاگرام', callback_data: 'm:ig' },
    ],
  ],
};

const BACK_MENU = {
  inline_keyboard: [[{ text: '🏠 بازگشت به منوی اصلی', callback_data: 'm:home' }]],
};

const MENU_PANELS = {
  track: {
    text: [
      '🎵 <b>جستجوی ترک رسمی (نسخه اصلی)</b>',
      '',
      'مستقیم <b>اسم آهنگ و خواننده</b> رو همین‌جا بفرست:',
      '• مثلاً: <code>Fair Trade Drake</code>',
      '• یا: <code>Cry For Me The Weeknd</code>',
      '• یا با دستور: <code>/music اسم آهنگ</code>',
      '',
      '✅ فقط از کاتالوگ رسمی (بدون قاطی شدن با ریمیکس‌های ساندکلاد)',
    ].join('\n'),
    markup: {
      inline_keyboard: [
        [
          { text: '💿 جستجوی آلبوم رسمی', callback_data: 'm:album' },
          { text: '🔥 آهنگ‌های جدید', callback_data: 'm:new:0' },
        ],
        [{ text: '🏠 منوی اصلی', callback_data: 'm:home' }],
      ],
    },
  },
  album: {
    text: [
      '💿 <b>جستجوی آلبوم رسمی</b>',
      '',
      'اسم آلبوم یا خواننده را با دستور <code>/album</code> بفرست:',
      '• <code>/album Certified Lover Boy</code>',
      '• <code>/album Hurry Up Tomorrow</code>',
      '• <code>/album Dark Side of the Moon</code>',
      '',
      'لیست کامل ترک‌های رسمی آلبوم باز می‌شود و هر ترک با نسخه اصلی دانلود می‌شود.',
    ].join('\n'),
    markup: {
      inline_keyboard: [
        [
          { text: '🎵 جستجوی ترک رسمی', callback_data: 'm:track' },
          { text: '🔥 آهنگ‌های جدید', callback_data: 'm:new:0' },
        ],
        [{ text: '🏠 منوی اصلی', callback_data: 'm:home' }],
      ],
    },
  },
  sp: {
    text: [
      '🎧 <b>دانلود از اسپاتیفای (نسخه اصلی)</b>',
      '',
      'لینک پابلیک اسپاتیفای را مستقیم بفرست:',
      '• <b>تک‌ترک</b> → دانلود مستقیم نسخه اصلی استودیویی با کاور و تگ',
      '• <b>آلبوم / پلی‌لیست / آرتیست</b> → نمایش لیست صفحه‌بندی‌شده با دکمه دانلود هر ترک',
      '• لینک کوتاه <code>spotify.link</code> و <code>spoti.fi</code> هم پشتیبانی می‌شود.',
    ].join('\n'),
    markup: BACK_MENU,
  },
  sc: {
    text: [
      '🟠 <b>بخش جداگانه ساندکلاد</b>',
      '',
      'این بخش کاملاً جدا از موسیقی رسمی و اسپاتیفای است:',
      '• لینک مستقیم <b>ترک یا پلی‌لیست ساندکلاد</b> بفرست (حتی <code>on.soundcloud.com</code>)',
      '• جستجوی ترک ساندکلاد: <code>/sc نام آهنگ</code>',
      '• جستجوی آلبوم/پلی‌لیست ساندکلاد: <code>/scalbum نام</code>',
      '',
      '💡 برای آهنگ‌های فارسی، ریمیکس‌ها و ترک‌های ساندکلاد از این بخش استفاده کن.',
    ].join('\n'),
    markup: BACK_MENU,
  },
  ig: {
    text: [
      '📸 <b>دانلود از اینستاگرام</b>',
      '',
      'لینک پابلیک اینستاگرام رو بفرست:',
      '• ریلز (Reels) و ویدیو',
      '• پست عکس تکی و کاروسل (چندتایی)',
      '• لینک‌های <code>/share/</code> موبایل',
      '',
      '⚠️ پیج خصوصی و استوری پشتیبانی نمی‌شود.',
    ].join('\n'),
    markup: BACK_MENU,
  },
};

function formatError(errOrCode) {
  const msg = typeof errOrCode === 'string' ? errOrCode : errOrCode?.message || 'unknown';
  if (msg.startsWith('FILE_TOO_BIG:')) {
    const [, sizeMb, limitMb] = msg.split(':');
    return `⚠️ حجم این فایل حدود <b>${sizeMb} مگابایت</b> است (بیشتر از سقف ${limitMb} مگابایت تلگرام).`;
  }
  if (msg.includes('youtube.login') || msg.includes('youtube.forbidden')) {
    return [
      '⚠️ سرور دانلود صوتی روی Render به <code>YOUTUBE_COOKIE</code> معتبر نیاز دارد (برای جلوگیری از دانلود بیت/ریمیکس، فایل اشتباه فرستاده نشد).',
      '💡 در Environment سرویس Render متغیر <code>YOUTUBE_COOKIE</code> را تنظیم کن.',
    ].join('\n');
  }
  if (msg.includes('DRM') || msg.includes('preview-only')) {
    return '⚠️ این ترک روی ساندکلاد قفل Go+/DRM دارد و نسخه رایگان کامل ندارد.';
  }
  if (msg.includes('timeout') || msg.includes('waking up')) {
    return '😴 سرور Render در حال بیدار شدن بود و تایم‌اوت شد. همین الان دوباره روی آهنگ بزن — الان بیدار شده!';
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

// ---------- Update Entry Point ----------

export async function handleUpdate(update) {
  if (update?.callback_query) {
    return handleCallback(update.callback_query);
  }

  const message = update?.message;
  const text = message?.text?.trim();
  if (!text) return;
  const chatId = message.chat.id;
  const isPrivate = message.chat?.type === 'private';

  if (/^\/(start|help|menu)(@[A-Za-z0-9_]+)?$/.test(text)) {
    return sendMessage(chatId, HOME_TEXT, HOME_KEYBOARD);
  }

  if (/^\/id(@[A-Za-z0-9_]+)?$/.test(text)) {
    return sendMessage(chatId, `🆔 chat id: <code>${chatId}</code>`);
  }

  if (/^\/new(@[A-Za-z0-9_]+)?$/.test(text)) {
    return showNewTracks(chatId, 0);
  }

  const musicMatch = text.match(/^\/(?:music|song|search)(?:@[A-Za-z0-9_]+)?(?:\s+(.+))?$/i);
  if (musicMatch) {
    const q = musicMatch[1]?.trim();
    if (!q) return sendMessage(chatId, MENU_PANELS.track.text, MENU_PANELS.track.markup);
    return handleOfficialTrackSearch(chatId, q);
  }

  const albumMatch = text.match(/^\/album(?:@[A-Za-z0-9_]+)?(?:\s+(.+))?$/i);
  if (albumMatch) {
    const q = albumMatch[1]?.trim();
    if (!q) return sendMessage(chatId, MENU_PANELS.album.text, MENU_PANELS.album.markup);
    return handleOfficialAlbumSearch(chatId, q);
  }

  const scMatch = text.match(/^\/sc(?:@[A-Za-z0-9_]+)?(?:\s+(.+))?$/i);
  if (scMatch) {
    const q = scMatch[1]?.trim();
    if (!q) return sendMessage(chatId, MENU_PANELS.sc.text, MENU_PANELS.sc.markup);
    return handleSoundCloudSearch(chatId, q);
  }

  const scAlbMatch = text.match(/^\/scalbum(?:@[A-Za-z0-9_]+)?(?:\s+(.+))?$/i);
  if (scAlbMatch) {
    const q = scAlbMatch[1]?.trim();
    if (!q) return sendMessage(chatId, MENU_PANELS.sc.text, MENU_PANELS.sc.markup);
    return handleSoundCloudAlbumSearch(chatId, q);
  }

  const link = firstUrl(text);
  if (!link) {
    if (isPrivate && !text.startsWith('/') && text.length >= 2 && text.length <= 80) {
      return handleOfficialTrackSearch(chatId, text);
    }
    return;
  }

  try {
    if (isYoutubeUrl(link)) {
      return sendMessage(
        chatId,
        '❌ لینک مستقیم یوتیوب غیرفعال است.\nاز <b>اسپاتیفای</b>، <b>جستجوی رسمی</b>، <b>ساندکلاد</b> یا <b>اینستاگرام</b> استفاده کن.',
        HOME_KEYBOARD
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

  await answerCallbackQuery(cb.id).catch(() => {});

  try {
    if (data === 'm:home') {
      return await editMessageText(chatId, messageId, HOME_TEXT, HOME_KEYBOARD);
    }
    if (data.startsWith('m:new:')) {
      const page = Math.max(0, Number(data.slice(6)) || 0);
      return await showNewTracks(chatId, page, messageId);
    }
    if (data.startsWith('m:')) {
      const panel = MENU_PANELS[data.slice(2)];
      if (panel) return await editMessageText(chatId, messageId, panel.text, panel.markup);
    }

    // Official search tab switchers (completely separated from SoundCloud!)
    if (data.startsWith('q:t:')) {
      return await handleOfficialTrackSearch(chatId, data.slice(4), messageId);
    }
    if (data.startsWith('q:a:')) {
      return await handleOfficialAlbumSearch(chatId, data.slice(4), messageId);
    }

    // SoundCloud separate tab switchers
    if (data.startsWith('scq:t:')) {
      return await handleSoundCloudSearch(chatId, data.slice(6), messageId);
    }
    if (data.startsWith('scq:a:')) {
      return await handleSoundCloudAlbumSearch(chatId, data.slice(6), messageId);
    }

    // Spotify track & collections (Official Studio Audio ONLY)
    if (data.startsWith('sp:t:')) {
      return await downloadSpotifyTrack(chatId, data.slice(5));
    }
    if (data.startsWith('sp:c:')) {
      const [, , shortType, id, pageStr] = data.split(':');
      const typeMap = { a: 'album', p: 'playlist', r: 'artist' };
      const type = typeMap[shortType];
      if (type && id) {
        return await showSpotifyCollection(chatId, type, id, Math.max(0, Number(pageStr) || 0), messageId);
      }
    }

    // Official Catalog Albums & Tracks (Deezer Catalog -> Studio Audio ONLY)
    if (data.startsWith('dz:a:')) {
      const [, , albumId, pageStr] = data.split(':');
      if (albumId) {
        return await showOfficialAlbum(chatId, albumId, Math.max(0, Number(pageStr) || 0), messageId);
      }
    }
    if (data.startsWith('dz:t:')) {
      return await downloadOfficialTrack(chatId, data.slice(5));
    }

    // Dedicated SoundCloud Section ONLY
    if (data.startsWith('sc:t:')) {
      return await downloadSoundCloudById(chatId, data.slice(5));
    }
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

// =========================================================================
// SECTION 1: OFFICIAL MUSIC (Spotify + Official Tracks/Albums + New Hits)
// NEVER mixes with SoundCloud! Always matches exact official studio tracks.
// =========================================================================

async function handleOfficialTrackSearch(chatId, query, editMsgId = null) {
  await sendChatAction(chatId, 'typing');
  const official = await searchDeezerTracks(query, 7);

  const tabs = [];
  if (fitsCallback(`q:a:${query}`)) tabs.push({ text: '💿 آلبوم‌های رسمی', callback_data: `q:a:${query}` });
  if (fitsCallback(`scq:t:${query}`)) tabs.push({ text: '🟠 جستجو در ساندکلاد', callback_data: `scq:t:${query}` });

  if (!official.length) {
    const keyboard = [];
    if (tabs.length) keyboard.push(tabs);
    keyboard.push([{ text: '🏠 منوی اصلی', callback_data: 'm:home' }]);
    const text = `❌ ترکی در کاتالوگ رسمی برای «<b>${escapeHtml(query)}</b>» پیدا نشد.\n💡 برای آهنگ‌های فارسی یا ساندکلاد روی دکمه ساندکلاد بزن (یا با نام انگلیسی سرچ کن):`;
    const markup = { inline_keyboard: keyboard };
    return editMsgId ? editMessageText(chatId, editMsgId, text, markup) : sendMessage(chatId, text, markup);
  }

  const keyboard = official.map((item, idx) => {
    const dur = formatDuration(item.durationSec);
    const label = `${item.title}${item.artist ? ` — ${item.artist}` : ''}`;
    return [
      {
        text: `🎵 ${idx + 1}. ${truncate(label, 42)}${dur ? ` (${dur})` : ''}`,
        callback_data: `dz:t:${item.id}`,
      },
    ];
  });
  if (tabs.length) keyboard.push(tabs);
  keyboard.push([{ text: '🏠 منوی اصلی', callback_data: 'm:home' }]);

  const text = `🎵 <b>نتایج رسمی برای «${escapeHtml(query)}»</b>\nروی آهنگ مورد نظر بزن تا نسخه اصلی دانلود شود:`;
  const markup = { inline_keyboard: keyboard };
  return editMsgId ? editMessageText(chatId, editMsgId, text, markup) : sendMessage(chatId, text, markup);
}

async function handleOfficialAlbumSearch(chatId, query, editMsgId = null) {
  await sendChatAction(chatId, 'typing');
  const albums = await searchDeezerAlbums(query, 7);

  const tabs = [];
  if (fitsCallback(`q:t:${query}`)) tabs.push({ text: '🎵 ترک‌های رسمی', callback_data: `q:t:${query}` });
  if (fitsCallback(`scq:a:${query}`)) tabs.push({ text: '🟠 آلبوم‌های ساندکلاد', callback_data: `scq:a:${query}` });

  if (!albums.length) {
    const keyboard = [];
    if (tabs.length) keyboard.push(tabs);
    keyboard.push([{ text: '🏠 منوی اصلی', callback_data: 'm:home' }]);
    const text = `❌ آلبومی در کاتالوگ رسمی برای «<b>${escapeHtml(query)}</b>» پیدا نشد.`;
    const markup = { inline_keyboard: keyboard };
    return editMsgId ? editMessageText(chatId, editMsgId, text, markup) : sendMessage(chatId, text, markup);
  }

  const keyboard = albums.map((alb, idx) => {
    const sub = alb.artist ? ` — ${alb.artist}` : '';
    const cnt = alb.trackCount ? ` (${alb.trackCount})` : '';
    return [
      {
        text: `💿 ${idx + 1}. ${truncate(`${alb.title}${sub}`, 42)}${cnt}`,
        callback_data: `dz:a:${alb.id}:0`,
      },
    ];
  });
  if (tabs.length) keyboard.push(tabs);
  keyboard.push([{ text: '🏠 منوی اصلی', callback_data: 'm:home' }]);

  const text = `💿 <b>آلبوم‌های رسمی برای «${escapeHtml(query)}»</b>\nروی آلبوم بزن تا لیست کامل ترک‌ها باز شود:`;
  const markup = { inline_keyboard: keyboard };
  return editMsgId ? editMessageText(chatId, editMsgId, text, markup) : sendMessage(chatId, text, markup);
}

async function showNewTracks(chatId, page = 0, editMsgId = null) {
  await sendChatAction(chatId, 'typing');
  const tracks = await getNewChartTracks(24);
  if (!tracks.length) {
    const msg = '❌ الان نتونستم لیست آهنگ‌های جدید رو بگیرم. دوباره امتحان کن.';
    return editMsgId ? editMessageText(chatId, editMsgId, msg, BACK_MENU) : sendMessage(chatId, msg, BACK_MENU);
  }

  const totalPages = Math.max(1, Math.ceil(tracks.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const slice = tracks.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const keyboard = slice.map((t, i) => [
    {
      text: `🔥 ${safePage * PAGE_SIZE + i + 1}. ${truncate(`${t.title}${t.artist ? ` — ${t.artist}` : ''}`, 46)}`,
      callback_data: `dz:t:${t.id}`,
    },
  ]);

  const nav = [];
  if (safePage > 0) nav.push({ text: '◀️ قبلی', callback_data: `m:new:${safePage - 1}` });
  nav.push({ text: `صفحه ${safePage + 1}/${totalPages}`, callback_data: `m:new:${safePage}` });
  if (safePage < totalPages - 1) nav.push({ text: 'بعدی ▶️', callback_data: `m:new:${safePage + 1}` });
  keyboard.push(nav);
  keyboard.push([{ text: '🏠 منوی اصلی', callback_data: 'm:home' }]);

  const text = '🔥 <b>آهنگ‌های جدید و ترند جهانی</b>\nروی هر آهنگ بزن تا نسخه اصلی دانلود شود:';
  const markup = { inline_keyboard: keyboard };
  return editMsgId ? editMessageText(chatId, editMsgId, text, markup) : sendMessage(chatId, text, markup);
}

async function showOfficialAlbum(chatId, albumId, page = 0, editMsgId = null) {
  await sendChatAction(chatId, 'typing');
  const alb = await getDeezerAlbum(albumId);
  if (!alb || !alb.tracks.length) {
    const msg = '❌ نتونستم ترک‌های این آلبوم رو بخونم.';
    return editMsgId ? editMessageText(chatId, editMsgId, msg, BACK_MENU) : sendMessage(chatId, msg, BACK_MENU);
  }

  const totalPages = Math.max(1, Math.ceil(alb.tracks.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const slice = alb.tracks.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const keyboard = slice.map((t, i) => {
    const dur = formatDuration(t.durationSec);
    return [
      {
        text: `🎵 ${safePage * PAGE_SIZE + i + 1}. ${truncate(t.title, 42)}${dur ? ` (${dur})` : ''}`,
        callback_data: `dz:t:${t.id}`,
      },
    ];
  });

  if (totalPages > 1) {
    const nav = [];
    if (safePage > 0) nav.push({ text: '◀️ قبلی', callback_data: `dz:a:${albumId}:${safePage - 1}` });
    nav.push({ text: `صفحه ${safePage + 1}/${totalPages}`, callback_data: `dz:a:${albumId}:${safePage}` });
    if (safePage < totalPages - 1) nav.push({ text: 'بعدی ▶️', callback_data: `dz:a:${albumId}:${safePage + 1}` });
    keyboard.push(nav);
  }
  keyboard.push([{ text: '🏠 منوی اصلی', callback_data: 'm:home' }]);

  const text = [
    `💿 آلبوم رسمی: <b>${escapeHtml(alb.title)}</b>${alb.year ? ` (${alb.year})` : ''}`,
    alb.artist ? `👤 ${escapeHtml(alb.artist)}` : '',
    `تعداد ترک‌ها: ${alb.tracks.length} — روی هر ترک بزن تا نسخه اصلی دانلود شود:`,
  ]
    .filter(Boolean)
    .join('\n');

  const markup = { inline_keyboard: keyboard };
  return editMsgId ? editMessageText(chatId, editMsgId, text, markup) : sendMessage(chatId, text, markup);
}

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
    return editMsgId ? editMessageText(chatId, editMsgId, msg, BACK_MENU) : sendMessage(chatId, msg, BACK_MENU);
  }

  const shortType = type === 'album' ? 'a' : type === 'playlist' ? 'p' : 'r';
  const label = type === 'album' ? '💿 آلبوم' : type === 'playlist' ? '🎶 پلی‌لیست' : '🎤 آثار برتر';
  const totalPages = Math.max(1, Math.ceil(col.tracks.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const slice = col.tracks.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const keyboard = slice.map((track, i) => [
    {
      text: `🎵 ${safePage * PAGE_SIZE + i + 1}. ${truncate(`${track.name}${track.artists.length ? ` — ${track.artists[0]}` : ''}`, 46)}`,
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
  keyboard.push([{ text: '🏠 منوی اصلی', callback_data: 'm:home' }]);

  const text = [
    `${label}: <b>${escapeHtml(col.name)}</b>`,
    col.subtitle ? `👤 ${escapeHtml(col.subtitle)}` : '',
    `تعداد ترک‌ها: ${col.tracks.length} — روی هر آهنگ بزن تا نسخه اصلی دانلود شود:`,
  ]
    .filter(Boolean)
    .join('\n');

  const markup = { inline_keyboard: keyboard };
  return editMsgId ? editMessageText(chatId, editMsgId, text, markup) : sendMessage(chatId, text, markup);
}

async function downloadSpotifyTrack(chatId, trackId) {
  await sendChatAction(chatId, 'upload_voice');
  const statusMsgId = await setStatus(chatId, null, '🔎 در حال خواندن اطلاعات آهنگ از اسپاتیفای...');

  const meta = await spotifyTrackMeta(trackId);
  if (!meta) {
    return setStatus(chatId, statusMsgId, '❌ نتونستم اطلاعات این آهنگ رو از اسپاتیفای بگیرم.');
  }
  if (!meta.coverUrl) {
    meta.coverUrl = await spotifyCoverUrl(trackId);
  }
  return downloadOfficialStudioAudio(chatId, meta, statusMsgId);
}

async function downloadOfficialTrack(chatId, trackId) {
  await sendChatAction(chatId, 'upload_voice');
  const statusMsgId = await setStatus(chatId, null, '🔎 در حال خواندن اطلاعات رسمی آهنگ...');

  const meta = await getDeezerTrack(trackId);
  if (!meta) {
    return setStatus(chatId, statusMsgId, '❌ اطلاعات این آهنگ پیدا نشد.');
  }
  return downloadOfficialStudioAudio(chatId, meta, statusMsgId);
}

// Downloads 100% official studio master audio ONLY via YouTube Music Official Songs + Render backend.
// NEVER falls back to random SoundCloud beats/remixes!
async function downloadOfficialStudioAudio(chatId, meta, statusMsgId) {
  const performer = (meta.artists || []).join(', ');
  await setStatus(
    chatId,
    statusMsgId,
    `🎵 <b>${escapeHtml(meta.name)}</b>${performer ? ` — ${escapeHtml(performer)}` : ''}\n⏳ در حال دریافت نسخه اصلی استودیویی...`
  );

  if (!audioBackendConfigured()) {
    return setStatus(
      chatId,
      statusMsgId,
      '⚠️ سرور دانلود صوتی (<code>AUDIO_BACKEND_URL</code>) روی Vercel تنظیم نشده است.'
    );
  }

  const candidates = await findStudioCandidates(meta, 2);
  if (!candidates.length) {
    return setStatus(
      chatId,
      statusMsgId,
      `❌ نسخه رسمی استودیویی دقیقی برای «<b>${escapeHtml(meta.name)}</b>» پیدا نکردم (فایل اشتباه ارسال نشد).`
    );
  }

  let backendRes = null;
  let lastCode = 'unknown';
  for (const cand of candidates) {
    const attempt = await fetchStudioAudio(cand.videoId);
    if (attempt && (attempt.status === 'tunnel' || attempt.status === 'redirect')) {
      backendRes = attempt;
      break;
    }
    lastCode = attempt?.error?.code || 'unknown';
    if (lastCode.includes('timeout')) break;
  }

  if (!backendRes) {
    return setStatus(chatId, statusMsgId, formatError(lastCode));
  }

  try {
    const buffer = await downloadBuffer(backendRes.url);
    const ext =
      backendRes.ext ||
      (String(backendRes.filename || '').toLowerCase().endsWith('.m4a') ? 'm4a' : 'mp3');
    const mime = backendRes.mime || (ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg');

    return sendAudioWithMetadata(
      chatId,
      {
        buffer,
        ext,
        mime,
        title: meta.name,
        artist: performer,
        album: meta.album,
        year: meta.year,
        duration: meta.durationSec,
        coverUrl: meta.coverUrl,
      },
      statusMsgId
    );
  } catch (err) {
    return setStatus(chatId, statusMsgId, formatError(err));
  }
}

// =========================================================================
// SECTION 2: DEDICATED SOUNDCLOUD SECTION (100% separate from Official Music)
// =========================================================================

const SC_REMIX_RE = /\b(remix|rework|refix|mix|slowed|reverb|sped|nightcore|8d|karaoke|instrumental|reprod|bootleg|mashup|hardstyle|techno|phonk|beat|cover|remake|1\s*hour|loop)\b/i;

function sortNonRemixFirst(items, query) {
  if (SC_REMIX_RE.test(query)) return items;
  const clean = [];
  const remixes = [];
  for (const item of items) {
    if (SC_REMIX_RE.test(`${item.title} ${item.artist}`)) remixes.push(item);
    else clean.push(item);
  }
  return [...clean, ...remixes];
}

async function handleSoundCloudSearch(chatId, query, editMsgId = null) {
  await sendChatAction(chatId, 'typing');
  const rawItems = await searchSoundCloud(query, { limit: 16, playableOnly: true });
  const items = sortNonRemixFirst(rawItems, query);

  const tabs = [];
  if (fitsCallback(`scq:a:${query}`)) tabs.push({ text: '🟠 آلبوم‌های ساندکلاد', callback_data: `scq:a:${query}` });
  if (fitsCallback(`q:t:${query}`)) tabs.push({ text: '🎵 کاتالوگ رسمی', callback_data: `q:t:${query}` });

  if (!items.length) {
    const keyboard = [];
    if (tabs.length) keyboard.push(tabs);
    keyboard.push([{ text: '🏠 منوی اصلی', callback_data: 'm:home' }]);
    const text = `❌ ترکی در ساندکلاد برای «<b>${escapeHtml(query)}</b>» پیدا نشد.`;
    const markup = { inline_keyboard: keyboard };
    return editMsgId ? editMessageText(chatId, editMsgId, text, markup) : sendMessage(chatId, text, markup);
  }

  const keyboard = items.slice(0, 7).map((item, idx) => {
    const dur = formatDuration(item.durationSec);
    return [
      {
        text: `🟠 ${idx + 1}. ${truncate(item.title, 42)}${dur ? ` (${dur})` : ''}`,
        callback_data: `sc:t:${item.id}`,
      },
    ];
  });
  if (tabs.length) keyboard.push(tabs);
  keyboard.push([{ text: '🏠 منوی اصلی', callback_data: 'm:home' }]);

  const text = `🟠 <b>بخش ساندکلاد — نتایج برای «${escapeHtml(query)}»</b>\nروی ترک بزن تا دانلود شود:`;
  const markup = { inline_keyboard: keyboard };
  return editMsgId ? editMessageText(chatId, editMsgId, text, markup) : sendMessage(chatId, text, markup);
}

async function handleSoundCloudAlbumSearch(chatId, query, editMsgId = null) {
  await sendChatAction(chatId, 'typing');
  const albums = await searchSoundCloudAlbums(query, 7);

  const tabs = [];
  if (fitsCallback(`scq:t:${query}`)) tabs.push({ text: '🟠 ترک‌های ساندکلاد', callback_data: `scq:t:${query}` });
  if (fitsCallback(`q:a:${query}`)) tabs.push({ text: '💿 آلبوم‌های رسمی', callback_data: `q:a:${query}` });

  if (!albums.length) {
    const keyboard = [];
    if (tabs.length) keyboard.push(tabs);
    keyboard.push([{ text: '🏠 منوی اصلی', callback_data: 'm:home' }]);
    const text = `❌ آلبومی در ساندکلاد برای «<b>${escapeHtml(query)}</b>» پیدا نشد.`;
    const markup = { inline_keyboard: keyboard };
    return editMsgId ? editMessageText(chatId, editMsgId, text, markup) : sendMessage(chatId, text, markup);
  }

  const keyboard = albums.map((alb, idx) => {
    const sub = alb.artist ? ` — ${alb.artist}` : '';
    const cnt = alb.trackCount ? ` (${alb.trackCount})` : '';
    return [
      {
        text: `🟠 ${idx + 1}. ${truncate(`${alb.title}${sub}`, 42)}${cnt}`,
        callback_data: `sc:p:${alb.id}:0`,
      },
    ];
  });
  if (tabs.length) keyboard.push(tabs);
  keyboard.push([{ text: '🏠 منوی اصلی', callback_data: 'm:home' }]);

  const text = `🟠 <b>آلبوم‌های ساندکلاد برای «${escapeHtml(query)}»</b>\nروی آلبوم بزن تا لیست ترک‌ها باز شود:`;
  const markup = { inline_keyboard: keyboard };
  return editMsgId ? editMessageText(chatId, editMsgId, text, markup) : sendMessage(chatId, text, markup);
}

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
  const statusMsgId = await setStatus(chatId, null, '🟠 در حال دریافت ترک از ساندکلاد...');
  const track = await getSoundCloudTrackById(trackId);
  if (!track) {
    return setStatus(chatId, statusMsgId, '❌ این ترک روی ساندکلاد پیدا نشد.');
  }
  return downloadSoundCloudTrackAndSend(chatId, track, statusMsgId);
}

async function downloadSoundCloudTrackAndSend(chatId, track, statusMsgId = null) {
  if (!track.playable) {
    return setStatus(
      chatId,
      statusMsgId,
      `⚠️ ترک «<b>${escapeHtml(track.title)}</b>» روی ساندکلاد قفل Go+/DRM دارد و نسخه کامل رایگان ندارد.\n💡 می‌تونی نامش را در بخش <b>موسیقی رسمی</b> (/music) سرچ کنی.`
    );
  }

  await setStatus(
    chatId,
    statusMsgId,
    `🟠 <b>${escapeHtml(track.title)}</b>${track.artist ? ` — ${escapeHtml(track.artist)}` : ''}\n📥 در حال دانلود از ساندکلاد...`
  );

  try {
    const audio = await downloadSoundCloudTrack(track);
    return sendAudioWithMetadata(
      chatId,
      {
        ...audio,
        title: track.title,
        artist: track.artist,
        duration: track.durationSec,
        coverUrl: track.coverUrl,
      },
      statusMsgId
    );
  } catch (err) {
    return setStatus(chatId, statusMsgId, formatError(err));
  }
}

async function showSoundCloudPlaylist(chatId, pl, page = 0, editMsgId = null) {
  if (!pl.tracks?.length) {
    const msg = '❌ این پلی‌لیست/آلبوم ساندکلاد خالی است یا قابل خواندن نیست.';
    return editMsgId ? editMessageText(chatId, editMsgId, msg, BACK_MENU) : sendMessage(chatId, msg, BACK_MENU);
  }

  const totalPages = Math.max(1, Math.ceil(pl.tracks.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const slice = pl.tracks.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const keyboard = slice.map((track, i) => [
    {
      text: `🟠 ${safePage * PAGE_SIZE + i + 1}. ${truncate(track.title, 46)}`,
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
  keyboard.push([{ text: '🏠 منوی اصلی', callback_data: 'm:home' }]);

  const text = [
    `🟠 ساندکلاد: <b>${escapeHtml(pl.title)}</b>`,
    pl.artist ? `👤 ${escapeHtml(pl.artist)}` : '',
    `تعداد ترک‌ها: ${pl.tracks.length} — روی هر ترک بزن تا دانلود شود:`,
  ]
    .filter(Boolean)
    .join('\n');

  const markup = { inline_keyboard: keyboard };
  return editMsgId ? editMessageText(chatId, editMsgId, text, markup) : sendMessage(chatId, text, markup);
}

// =========================================================================
// SECTION 3: AUDIO/VIDEO/PHOTO UPLOAD & INSTAGRAM
// =========================================================================

async function sendAudioWithMetadata(
  chatId,
  { buffer, ext, mime, title, artist, album, year, duration, coverUrl },
  statusMsgId = null
) {
  try {
    await sendChatAction(chatId, 'upload_voice');
    const cover = coverUrl
      ? await downloadBuffer(coverUrl, { maxBytes: 4 * 1024 * 1024, timeoutMs: 10000 }).catch(() => null)
      : null;

    const finalBuffer =
      ext === 'mp3' ? tagMp3(buffer, { title, artist, album, year, cover }) : buffer;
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

async function deliverPhoto(chatId, { url, filename, caption = '' }, statusMsgId = null) {
  const res = await sendPhotoByUrl(chatId, url, caption);
  if (res.ok) {
    await clearStatus(chatId, statusMsgId);
    return;
  }
  try {
    const buffer = await downloadBuffer(url, { maxBytes: 10 * 1024 * 1024 });
    const up = await sendPhotoBuffer(chatId, buffer, filename || 'instagram.jpg', caption);
    if (up.ok) {
      await clearStatus(chatId, statusMsgId);
      return;
    }
    return setStatus(chatId, statusMsgId, `${ERR_GENERIC}\n<code>${escapeHtml(up.description || '')}</code>`);
  } catch (err) {
    return setStatus(chatId, statusMsgId, formatError(err));
  }
}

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
    const first = media.items[0];
    if (first?.type === 'photo') return deliverPhoto(chatId, first);
    if (first) return deliverVideo(chatId, first);
    return sendMessage(chatId, ERR_GENERIC);
  }

  if (media.kind === 'photo') {
    return deliverPhoto(chatId, media);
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

async function deliverGeneric(message, link) {
  const chatId = message.chat.id;
  const statusMsgId = await setStatus(chatId, null, '⏳ در حال دریافت از سرور...');
  await sendChatAction(chatId, 'upload_video');

  const res = await cobalt(link);
  if (!res) {
    return setStatus(
      chatId,
      statusMsgId,
      '⚠️ این لینک پشتیبانی نمی‌شود.\nبخش‌های فعال: <b>اسپاتیفای / موسیقی رسمی</b>، <b>ساندکلاد (جدا)</b>، <b>اینستاگرام</b>.'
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
