# 🤖 بات دانلودر تلگرام (اسپاتیفای + یوتیوب + اینستاگرام + cobalt)

بات تلگرام `@allinondownloadermanibot` — بدون هیچ وابستگی خارجی (zero dependency) و آماده‌ی اجرا روی **Vercel** با **webhook**.

## ⚠️ اول از همه: امنیت توکن

اگر `BOT_TOKEN` را در چت فرستاده‌ای، در [@BotFather](https://t.me/BotFather) دستور `/revoke` را بزن، توکن جدید بگیر و در Vercel جایگزین کن.

## امکانات

| ورودی کاربر | خروجی |
|---|---|
| لینک ویدیو/شورتس یوتیوب | منوی شیشه‌ای انتخاب کیفیت (`360p` / `480p` / `720p` / `1080p`) یا `MP3 128k / 256k` |
| لینک پلی‌لیست یوتیوب | لیست صفحه‌بندی‌شده ویدیوها با انتخاب کیفیت برای هرکدام |
| لینک ترک اسپاتیفای | `MP3` با مچینگ دقیق YouTube Music (مشابه `spotDL`) + تگ `ID3v2.3` و کاور آلبوم داخل فایل |
| لینک آلبوم / پلی‌لیست / آرتیست اسپاتیفای | لیست صفحه‌بندی‌شده آهنگ‌ها؛ با کلیک روی هر آهنگ، MP3 با کاور و تگ دانلود می‌شود |
| `/music نام آهنگ` | جستجوی مستقیم در YouTube Music و دانلود MP3 با یک کلیک |
| `/yt عبارت` | جستجوی ویدیو در یوتیوب و باز کردن منوی انتخاب کیفیت |
| لینک اینستاگرام (ریلز/پست/کاروسل) | ویدیو mp4 یا آلبوم (cobalt → snapsave داخلی → PHP fallback) |
| تیک‌تاک، توییتر/X، ساوندکلود، ردیت و… | از طریق cobalt |

## فایل‌ها

```
api/bot.js        ← webhook تلگرام (message + callback_query) + راه‌اندازی خودکار
lib/handlers.js   ← منطق اصلی بات، دکمه‌های شیشه‌ای و پیام‌های وضعیت
lib/youtube.js    ← پارس لینک یوتیوب، متادیتا، پلی‌لیست و جستجو
lib/spotify.js    ← متادیتای ترک/آلبوم/پلی‌لیست/آرتیست بدون توکن + مچینگ هوشمند YouTube Music
lib/id3.js        ← ثبت تگ ID3v2.3 (عنوان، خواننده، سال و کاور آلبوم) داخل فایل MP3
lib/instagram.js  ← حل لینک اینستاگرام (cobalt → snapsave → PHP fallback)
lib/snapsave.js   ← حل‌کننده داخلی اینستاگرام بدون نیاز به سرور جداگانه
lib/cobalt.js     ← کلاینت cobalt با تایم‌اوت مناسب Render و failover چندسروره
lib/telegram.js   ← helperهای Bot API (پیام، دکمه شیشه‌ای، ویرایش/حذف و آپلود فایل)
lib/http.js       ← دانلود استریم با بررسی حجم قبل از دانلود و سقف ۴۸MB
```

## متغیرهای محیطی روی Vercel

| متغیر | الزامی | توضیح |
|---|---|---|
| `BOT_TOKEN` | ✅ | توکن بات از BotFather |
| `WEBHOOK_SECRET` | ✅ | رشته تصادفی، مثلاً `whk_...` |
| `COBALT_URL` | ✅ (برای یوتیوب/اسپاتیفای) | آدرس سرور cobalt (مثلاً `https://manicobalt.onrender.com`). چند آدرس با کاما هم پشتیبانی می‌شود |
| `COBALT_API_KEY` | ⬜ | فقط اگر cobalt احراز هویت بخواهد |
| `IG_FALLBACK_API` | ⬜ | آدرس `ig-reels.php` به‌عنوان پشتیبان سوم اینستاگرام |
| `MAX_VIDEO_QUALITY` | ⬜ | کیفیت پیش‌فرض سایر سرویس‌ها (پیش‌فرض `720`) |
| `IG_VIDEO_QUALITY` | ⬜ | کیفیت ویدیوی اینستاگرام (پیش‌فرض `720`) |

## فعال‌سازی / بروزرسانی Webhook (مهم!)

بعد از دیپلوی این نسخه، حتماً **یک‌بار** این آدرس را در مرورگر باز کن تا `callback_query` (دکمه‌های شیشه‌ای) روی تلگرام فعال شود:

```
https://allinone-delta-one.vercel.app/api/bot?secret=مقدار-WEBHOOK_SECRET
```

اگر درست باشد پاسخ زیر برمی‌گردد:

```json
{"ok":true,"bot":"@allinondownloadermanibot","webhook":"https://allinone-delta-one.vercel.app/api/bot","detail":null}
```

## موتور دانلود `yt-dlp + bgutil-pot` روی Render (پیشنهادی برای یوتیوب و اسپاتیفای)

Cobalt v11 از `youtubei.js` استفاده می‌کند که روی IPهای ابری Render اغلب با خطاهای `youtube.login` یا `youtube.api_error` مواجه می‌شود. داخل همین ریپو یک بک‌اند سبک و سازگار با پروتکل Cobalt در پوشه `render-backend/` آماده شده که از **`yt-dlp` + `bgutil-pot` (نسخه Rust بدون Chromium با مصرف رم ~15MB) + `Deno` + `FFmpeg`** استفاده می‌کند:

1. در [render.com](https://render.com) → **New → Web Service** → **Build and deploy from a Git repository** → ریپوی **`syyNcgoD/allinone`** را انتخاب کن.
2. این تنظیمات را بگذار:
   - **Name**: مثلاً `mani-ytdlp`
   - **Root Directory**: `render-backend`
   - **Language / Runtime**: `Docker`
   - **Instance Type**: `Free`
3. (اختیاری — اگر بدون کوکی یوتیوب خطای login داد) در بخش **Secret Files** همان فایل `cookies.json` (یا `cookies.txt` به فرمت Netscape) را بگذار؛ سرور به‌صورت خودکار آن را می‌خواند.
4. **Create Web Service** را بزن. وقتی Live شد، باز کردن `https://mani-ytdlp.onrender.com/` باید `"pot_ok": true` برگرداند.
5. در Vercel متغیر `COBALT_URL` را به این شکل تنظیم کن (و Redeploy بزن):
   ```
   COBALT_URL=https://mani-ytdlp.onrender.com,https://manicobalt.onrender.com
   ```
   *(برای بیدار نگه داشتن پلن رایگان Render، می‌توانی روی [cron-job.org](https://cron-job.org) هر ۱۰ دقیقه یک درخواست `GET` به `https://mani-ytdlp.onrender.com/` بفرستی.)*

## محدودیت‌ها

- حداکثر حجم آپلود بات تلگرام: حدود ۴۸ مگابایت (اگر ویدیوی 1080p یا 720p بزرگ‌تر بود، از منو `360p` / `480p` یا `MP3` را انتخاب کن)
- حداکثر زمان اجرای هر درخواست روی Vercel: ۶۰ ثانیه
- استوری خصوصی اینستاگرام پشتیبانی نمی‌شود
