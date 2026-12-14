# 🤖 بات دانلودر تلگرام (اینستاگرام + اسپاتیفای + همه سرویس‌های cobalt)

بات تلگرام `@allinondownloadermanibot` — بدون هیچ وابستگی (zero dependency) و آماده‌ی اجرا روی **Vercel** با **webhook**.

## ⚠️ اول از همه: توکن باتت لو رفته!

توکن بات را در چت عمومی فرستادی. هر کسی این توکن را داشته باشد کنترل کامل بات را دارد.
قبل از هر کاری در [@BotFather](https://t.me/BotFather) دستور `/revoke` را بزن، توکن جدید بگیر و در Vercel جایگزین کن.

## معماری (چرا webhook و نه وب‌سوکت؟)

Vercel در توابع serverless از **WebSocket و long-polling پشتیبانی نمی‌کند**، پس روش درست (و ارزان‌تر) برای بات تلگرام روی Vercel همین **webhook** است:

```
کاربر تلگرام → تلگرام (سرورهای تلگرام) → POST /api/bot روی Vercel → پاسخ
```

برای کم‌مصرف بودن:

- **بدون وابستگی** — فقط Node.js خالص؛ cold start سریع، کمترین مصرف
- **ارسال فایل با URL** — تلگرام خودش فایل را از لینک می‌گیرد (sendVideo با URL) و ترافیک از تابع Vercel عبور نمی‌کند؛ فقط اگر تلگرام نتوانست، فایل دانلود و مستقیم آپلود می‌شود
- **اسپاتیفای بدون هیچ توکنی** — اطلاعات ترک از صفحه embed و کاور از oEmbed گرفته می‌شود (نه Spotify API، نه کوئرا، نه هزینه)

## امکانات

| ورودی کاربر | خروجی |
|---|---|
| لینک اینستاگرام (ریلز/پست/IGTV) | ویدیو mp4 (کاروسل → آلبوم) |
| لینک ترک اسپاتیفای | mp3 با عنوان، هنرمند و کاور آلبوم |
| یوتیوب، تیک‌تاک، توییتر و… | از طریق cobalt |

## فایل‌ها

```
api/bot.js        ← webhook تلگرام + راه‌اندازی خودکار (GET با secret)
lib/handlers.js   ← منطق اصلی بات (پیام‌ها و مسیر هر نوع لینک)
lib/instagram.js  ← تشخیص و حل لینک اینستاگرام (cobalt → PHP fallback)
lib/spotify.js    ← متادیتای اسپاتیفای بدون توکن + جستجوی YouTube Music
lib/cobalt.js     ← کلاینت cobalt
lib/telegram.js   ← helperهای Bot API
lib/http.js       ← دانلود با محدودیت حجم
```

## مرحله ۱ — انتشار روی GitHub

```bash
cd "D:\Telegram downloader"
git init
git add .
git commit -m "telegram downloader bot"
git branch -M main
git remote add origin https://github.com/<YOUR-USERNAME>/<REPO-NAME>.git
git push -u origin main
```

(یا فایل‌ها را از طریق وب‌سایت GitHub آپلود کن. توجه: فایل `.env` به‌خاطر `.gitignore` هرگز commit نمی‌شود — توکن در کد نیست.)

## مرحله ۲ — اتصال به Vercel

1. [vercel.com](https://vercel.com) → **Add New → Project** → ریپوی GitHub را import کن (تنظیمات پیش‌فرض کافی است؛ build ندارد).
2. در بخش **Environment Variables** این‌ها را اضافه کن:

| متغیر | الزامی | توضیح |
|---|---|---|
| `BOT_TOKEN` | ✅ | توکن بات از BotFather |
| `WEBHOOK_SECRET` | ✅ | رشته تصادفی، مثلاً `whk_...` (در `.env` یکی تولید شده) |
| `IG_FALLBACK_API` | ⬜ | آدرس `ig-reels.php` روی هاست خودت، مثل `https://yourdomain.com/ig-reels.php` |
| `COBALT_URL` | ⬜ | آدرس نمونه cobalt خودت (برای یوتیوب/تیک‌تاک و کیفیت بهتر اینستاگرام) |
| `COBALT_API_KEY` | ⬜ | فقط اگر cobalt خودت احراز هویت بخواهد |
| `MAX_VIDEO_QUALITY` | ⬜ | پیش‌فرض `720` |
| `IG_VIDEO_QUALITY` | ⬜ | پیش‌فرض `720` |

3. **Deploy** را بزن.

⚠️ اگر IP ایران در Vercel باز نشد، فقط برای دیدن داشبورد از VPN استفاده کن؛ خود بات روی سرور خارجی اجرا می‌شود و به VPN نیاز ندارد.

## مرحله ۳ — فعال‌سازی webhook (یک کلیک)

در مرورگر این آدرس را باز کن (به‌جای `YOUR-APP` نام پروژه Vercel):

```
https://YOUR-APP.vercel.app/api/bot?secret=مقدار-WEBHOOK_SECRET
```

اگر همه‌چیز درست باشد این پاسخ را می‌بینی:

```json
{"ok":true,"bot":"@allinondownloadermanibot","webhook":"https://YOUR-APP.vercel.app/api/bot"}
```

تمام! حالا در تلگرام یک لینک به بات بفرست.

## cobalt چیست و چطور رایگان راه بیندازی؟

cobalt موتور دانلود است (`github.com/imputnet/cobalt`). نمونه رسمی `api.cobalt.tools` محافظت‌شده است و اجازه استفاده به دیگر پروژه‌ها را نمی‌دهد — طبق مستندات خود cobalt باید **نمونه خودت را اجرا کنی**. لیست‌های عمومی هم دیگر پایدار نیستند، پس بهترین راه رایگان، هاست کانتینری خودت است:

**Render (پیشنهادی — رایگان، بدون کارت بانکی):**
1. [render.com](https://render.com) → Sign up (با گیت‌هاب)
2. **New → Web Service** → تب **Existing Image** → آدرس: `ghcr.io/imputnet/cobalt:11`
3. اسم بذار (مثلا `cobalt-bot`) و Instance Type را **Free** انتخاب کن
4. بخش Environment → متغیر `API_URL` را بگذار: `https://cobalt-bot.onrender.com` (همان اسمی که دادی)
5. Create → چند دقیقه deploy → بعد تست: باز کردن `https://cobalt-bot.onrender.com` باید JSON برگرداند
6. در Vercel این را اضافه کن و Redeploy کن: `COBALT_URL=https://cobalt-bot.onrender.com`

نکته: پلن Free بعد از ~۱۵ دقیقه بی‌کاری خواب می‌شود؛ درخواست اول ~۵۰ ثانیه طول می‌کشد (اگر اولین لینک خطا داد، دوباره بفرست). برای بیدار ماندن می‌شود یک پینگ خودکار هر ۱۰ دقیقه ست کرد.

**Koyeb (جایگزین):** [koyeb.com](https://koyeb.com) → Create Service → Docker image → `ghcr.io/imputnet/cobalt:11` → Port: 9000 → متغیر `API_URL=https://<app-name>.koyeb.app`

**سرور مجازی (VPS) با Docker (صددرصد پایدار، پولی):**
```bash
docker run -d --name cobalt -p 9000:9000 \
  -e API_URL="https://cobalt.yourdomain.com" \
  ghcr.io/imputnet/cobalt:11
```

`COBALT_URL` در Vercel می‌تواند چند آدرس با کاما داشته باشد (مثلا نمونه Render و Koyeb با هم) — بات تا هر کدام جواب داد جلو می‌رود.

بدون cobalt هم بات کار می‌کند: **اینستاگرام با حل‌کننده‌ی داخلی (snapsave) هیچ تنظیمی نمی‌خواهد** و همان‌جا روی Vercel اجرا می‌شود؛ فقط اسپاتیفای/یوتیوب به cobalt نیاز دارند. `IG_FALLBACK_API` (فایل PHP خودت) فقط به‌عنوان پشتیبانِ سوم استفاده می‌شود.

## چرا spotDL مستقیم استفاده نشد؟

spotDL یک ابزار خط فرمان پایتون است (به yt-dlp و ffmpeg وابسته است) و روی توابع serverless Vercel اجرا نمی‌شود. همین pipeline معادل سبک آن است: متادیتای اسپاتیفای → جستجوی YouTube Music → گرفتن صوت mp3 با cobalt.

## محدودیت‌ها

- ارسال با URL تلگرام: سقف ۲۰MB — بالاتر خود بات دانلود و آپلود می‌کند (سقف ۴۸MB)
- تابع Vercel حداکثر ۶۰ ثانیه (پست‌های خیلی سنگین ممکن است رد شوند)
- پلی‌لیست/آلبوم اسپاتیفای پشتیبانی نمی‌شود (ترک تکی بفرست)
- استوری اینستاگرام (نیاز به لاگین) پشتیبانی نمی‌شود
