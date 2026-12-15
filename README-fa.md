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

## رفع خطای `error.api.youtube.login` روی Render (خیلی مهم!)

یوتیوب روی IPهای دیتاسنتر (مثل Render) برای بیشتر موزیک‌ها و ویدیوها درخواست تأیید ربات می‌دهد و Cobalt خطای `error.api.youtube.login` برمی‌گرداند. برای حل دائمی و رایگان روی Render:

1. در [render.com](https://render.com) یک سرویس جدید بساز:
   - **New → Web Service** → تب **Existing Image**
   - آدرس ایمیج: `ghcr.io/imputnet/yt-session-generator:webserver`
   - یک اسم بگذار (مثلاً `mani-yt-session`) و پلن **Free** را انتخاب کن → **Create**.
   - منتظر بمان تا دیپلوی شود و آدرس آن را کپی کن (مثلاً `https://mani-yt-session.onrender.com`).
2. وارد تنظیمات سرویس `manicobalt` روی Render شو → بخش **Environment**:
   - متغیر زیر را اضافه کن و **Save Changes** بزن:
     ```
     YOUTUBE_SESSION_SERVER=https://mani-yt-session.onrender.com
     ```
3. (اختیاری) برای این که پلن رایگان Render بعد از ۱۵ دقیقه نخوابد، روی یک سرویس رایگان مثل [cron-job.org](https://cron-job.org) یا UptimeRobot هر ۱۰ دقیقه یک درخواست `GET` به هر دو آدرس `https://manicobalt.onrender.com/` و `https://mani-yt-session.onrender.com/` بفرست.

## محدودیت‌ها

- حداکثر حجم آپلود بات تلگرام: حدود ۴۸ مگابایت (اگر ویدیوی 1080p یا 720p بزرگ‌تر بود، از منو `360p` / `480p` یا `MP3` را انتخاب کن)
- حداکثر زمان اجرای هر درخواست روی Vercel: ۶۰ ثانیه
- استوری خصوصی اینستاگرام پشتیبانی نمی‌شود
