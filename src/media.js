const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB
const MEDIA_FETCH_TIMEOUT_MS = 20_000;

const GIF_PROVIDER_REGEX =
  /^https?:\/\/(?:www\.)?(?:tenor\.com|klipy\.com|giphy\.com|media\.tenor\.com|media\d*\.giphy\.com|static\.klipy\.com)\/\S+$/i;

const DIRECT_IMAGE_URL_REGEX =
  /^https?:\/\/\S+\.(?:gif|png|jpe?g|webp)(?:\?\S*)?$/i;

const SUPPORTED_EXT_REGEX =
  /\.(gif|png|jpe?g|webp|mp3|wav|m4a|ogg|flac|aac|mp4|mov|webm|pdf|zip)(?:\?|$)/i;

const DISCORD_CUSTOM_EMOJI_REGEX = /<(a?):([a-zA-Z0-9_]+):(\d{15,22})>/g;

function replaceCustomEmojisWithNames(text) {
  return String(text || "").replace(DISCORD_CUSTOM_EMOJI_REGEX, ":$2:");
}

function guessExtFromMime(mime, fallbackNameOrUrl = "") {
  const urlMatch = String(fallbackNameOrUrl).match(SUPPORTED_EXT_REGEX);
  if (urlMatch) return urlMatch[1].toLowerCase().replace("jpeg", "jpg");

  const m = String(mime || "").toLowerCase();
  if (m.includes("gif")) return "gif";
  if (m.includes("png")) return "png";
  if (m.includes("webp")) return "webp";
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  if (m.includes("wav") || m.includes("wave")) return "wav";
  if (m.includes("mp4")) return "mp4";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("flac")) return "flac";
  if (m.includes("aac") || m.includes("m4a")) return "m4a";
  if (m.includes("pdf")) return "pdf";
  if (m.includes("zip")) return "zip";
  return "bin";
}

function isSupportedMediaMime(mime, nameOrUrl = "") {
  const m = String(mime || "").toLowerCase();
  if (
    m.startsWith("image/") ||
    m.startsWith("audio/") ||
    m.startsWith("video/") ||
    m === "application/pdf" ||
    m === "application/zip"
  ) {
    return true;
  }
  return SUPPORTED_EXT_REGEX.test(String(nameOrUrl));
}

function isImageFile(mime, filename = "") {
  const m = String(mime || "").toLowerCase();
  if (m.startsWith("image/")) return true;
  return /\.(gif|png|jpe?g|webp)$/i.test(String(filename));
}

async function downloadMediaBytes(url, fallbackName = "media", expectedMime = "") {
  const res = await fetch(url, {
    redirect: "follow",
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; UTWO-DM-Bot/1.0)",
    },
    signal: AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`ดาวน์โหลดไฟล์ไม่สำเร็จ (${res.status})`);
  }

  const contentType = res.headers.get("content-type") || expectedMime || "";
  if (!isSupportedMediaMime(contentType, fallbackName || url)) {
    return null;
  }

  const contentLen = Number(res.headers.get("content-length") || "0");
  if (contentLen > MAX_FILE_BYTES) {
    throw new Error("ไฟล์มีขนาดใหญ่เกิน 25 MB");
  }

  const arrBuf = await res.arrayBuffer();
  const bytes = new Uint8Array(arrBuf);
  if (bytes.length === 0 || bytes.length > MAX_FILE_BYTES) {
    return null;
  }

  const ext = guessExtFromMime(contentType, fallbackName || url);
  const safeBase =
    String(fallbackName || "media")
      .replace(/\.[a-z0-9]+$/i, "")
      .replace(/[^a-zA-Z0-9ก-๙._-]+/g, "_")
      .slice(0, 60) || "media";

  const filename = `${safeBase}.${ext}`;
  const cleanMime = contentType.split(";")[0].trim();

  return {
    bytes,
    filename,
    contentType: cleanMime || `application/octet-stream`,
    isImage: isImageFile(cleanMime, filename),
  };
}

/** ดึงลิงก์ไฟล์ .gif / .webp / .mp4 จริงจาก Discord embed หรือหน้าเว็บ Klipy / Tenor / Giphy */
async function resolveGifPageToDirectUrl(pageUrl, embeds = []) {
  // 1) ดึงจาก Discord embed ก่อน (รองรับทั้ง image, thumbnail, video และ proxyURL ของ Klipy/Tenor/Giphy)
  const embedCandidates = [];
  for (const emb of embeds || []) {
    const raw = [
      emb && emb.image && emb.image.url,
      emb && emb.image && emb.image.proxyURL,
      emb && emb.thumbnail && emb.thumbnail.url,
      emb && emb.thumbnail && emb.thumbnail.proxyURL,
      emb && emb.video && emb.video.url,
      emb && emb.video && emb.video.proxyURL,
      emb && emb.data && emb.data.image && emb.data.image.url,
      emb && emb.data && emb.data.thumbnail && emb.data.thumbnail.url,
      emb && emb.data && emb.data.video && emb.data.video.url,
    ].filter(Boolean);
    embedCandidates.push(...raw);
  }

  // เรียงลำดับความน่าใช้: .gif ก่อน → .webp → .mp4 → รูปอื่น
  for (const c of embedCandidates) {
    if (/\.gif(?:\?|$)/i.test(c)) return c;
  }
  for (const c of embedCandidates) {
    if (/\.webp(?:\?|$)/i.test(c)) return c;
  }
  for (const c of embedCandidates) {
    if (/\.mp4(?:\?|$)/i.test(c)) {
      // ลองดูว่า Klipy มีไฟล์ .gif คู่กันไหม (เปลี่ยน .mp4 → .gif)
      if (/klipy\.com/i.test(c)) {
        const gifTry = c.replace(/\.mp4(\?.*)?$/i, ".gif$1");
        try {
          const head = await fetch(gifTry, {
            method: "HEAD",
            signal: AbortSignal.timeout(8_000),
          });
          if (head.ok) return gifTry;
        } catch {
          // ใช้ .mp4 เดิม
        }
      }
      return c;
    }
  }

  // 2) ดึง HTML ของหน้า Klipy / Tenor / Giphy แล้วหา og:image / static.klipy.com / .gif URL
  try {
    const res = await fetch(pageUrl, {
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
      },
      signal: AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS),
    });
    if (res.ok) {
      const contentType = res.headers.get("content-type") || "";
      if (isSupportedMediaMime(contentType, res.url)) {
        return res.url;
      }

      const html = await res.text();

      const metaPatterns = [
        /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
        /<meta[^>]+property=["']og:video["'][^>]+content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:video["']/i,
        /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i,
      ];
      for (const re of metaPatterns) {
        const m = html.match(re);
        if (m && m[1] && /^https?:\/\//i.test(m[1])) {
          const decoded = m[1].replace(/&amp;/g, "&");
          if (/\.gif(?:\?|$)/i.test(decoded)) return decoded;
        }
      }

      const gifUrlMatch = html.match(
        /https?:\/\/[^\s"'\\<>]+\.gif(?:\?[^\s"'\\<>]*)?/i
      );
      if (gifUrlMatch && gifUrlMatch[0]) {
        return gifUrlMatch[0].replace(/\\u002F/g, "/").replace(/&amp;/g, "&");
      }

      for (const re of metaPatterns) {
        const m = html.match(re);
        if (m && m[1] && /^https?:\/\//i.test(m[1])) {
          return m[1].replace(/&amp;/g, "&");
        }
      }
    }
  } catch (err) {
    console.warn("[UTWO-DM] ดึงลิงก์ GIF จากหน้าเว็บไม่สำเร็จ:", err.message);
  }

  // 3) Fallback สุดท้าย: ใช้ candidate แรกจาก Discord embed
  if (embedCandidates.length > 0) return embedCandidates[0];
  console.warn(
    `[UTWO-DM] ไม่พบไฟล์ GIF จาก ${pageUrl} (embeds: ${embeds ? embeds.length : 0})`
  );
  return null;
}

/**
 * แยกไฟล์รูป/GIF ที่ส่งมาจาก Discord (ทั้งไฟล์อัปโหลดและ Discord GIF Picker)
 * คืนค่า { files: [{ bytes, filename, contentType }], remainingText }
 */
async function extractMediaFromDiscordMessage(message) {
  const files = [];
  const rawText = String(message.content || "").trim();
  let remainingText = rawText;

  // 1) ไฟล์ที่อัปโหลดแนบมากับข้อความใน Discord (รูป, GIF, .mp3, .wav, วิดีโอ, PDF, ZIP)
  if (message.attachments && message.attachments.size > 0) {
    for (const att of message.attachments.values()) {
      if (!att || !att.url) continue;
      if (isSupportedMediaMime(att.contentType || "", att.name || att.url)) {
        try {
          const downloaded = await downloadMediaBytes(
            att.url,
            att.name || "attachment",
            att.contentType || ""
          );
          if (downloaded) {
            files.push(downloaded);
            continue;
          }
        } catch (err) {
          console.warn("[UTWO-DM] ดาวน์โหลดไฟล์แนบไม่สำเร็จ:", err.message);
        }
      }
      // ถ้าเกิน 25 MB หรือประเภทไม่รองรับ ให้ส่งเป็นลิงก์ในข้อความแทน
      remainingText = remainingText ? `${remainingText}\n${att.url}` : att.url;
    }
  }

  // 2) กรณีส่ง GIF จาก Discord GIF Picker (Klipy / Tenor / Giphy) หรือวางลิงก์รูป/GIF เดี่ยวๆ
  if (files.length === 0 && rawText) {
    const isGifLink = GIF_PROVIDER_REGEX.test(rawText);
    const isDirectImg = DIRECT_IMAGE_URL_REGEX.test(rawText);

    if (isGifLink || isDirectImg) {
      let embeds = Array.from(message.embeds || []);
      // Discord มักสร้าง embed ให้ลิงก์ GIF ช้ากว่า event MessageCreate เล็กน้อย
      if (isGifLink && embeds.length === 0) {
        await new Promise((r) => setTimeout(r, 1200));
        try {
          const freshMsg = await message.fetch();
          embeds = Array.from(freshMsg.embeds || []);
        } catch {
          // ignore
        }
      }

      const directUrl = isDirectImg
        ? rawText
        : await resolveGifPageToDirectUrl(rawText, embeds);

      if (directUrl) {
        try {
          const downloaded = await downloadMediaBytes(directUrl, "discord_gif");
          if (downloaded) {
            files.push(downloaded);
            // ถ้าส่งมาแค่ลิงก์ GIF อย่างเดียว ไม่ต้องส่งลิงก์รกๆ ไปในแชท X ด้วย
            remainingText = "";
          }
        } catch (err) {
          console.warn("[UTWO-DM] ดาวน์โหลด GIF ไม่สำเร็จ:", err.message);
        }
      }
    }
  }

  // 3) สติกเกอร์ Discord (PNG / APNG / GIF)
  if (message.stickers && message.stickers.size > 0) {
    for (const sticker of message.stickers.values()) {
      if (!sticker || !sticker.url) continue;
      // format 3 = Lottie (JSON) ส่งเป็นรูปตรงไม่ได้
      if (sticker.format === 3) {
        remainingText = remainingText
          ? `${remainingText}\n[สติกเกอร์: ${sticker.name}]`
          : `[สติกเกอร์: ${sticker.name}]`;
        continue;
      }
      try {
        const downloaded = await downloadMediaBytes(
          sticker.url,
          `sticker_${sticker.name || sticker.id}`
        );
        if (downloaded) files.push(downloaded);
      } catch (err) {
        console.warn("[UTWO-DM] ดาวน์โหลดสติกเกอร์ไม่สำเร็จ:", err.message);
      }
    }
  }

  // 4) Custom Emoji ของ Discord ทั้งแบบนิ่ง (<:name:id>) และแบบขยับ (<a:name:id>)
  if (remainingText && DISCORD_CUSTOM_EMOJI_REGEX.test(remainingText)) {
    DISCORD_CUSTOM_EMOJI_REGEX.lastIndex = 0;
    const matches = [...remainingText.matchAll(DISCORD_CUSTOM_EMOJI_REGEX)];
    const seenEmojiIds = new Set();
    let downloadedCount = 0;

    for (const m of matches) {
      if (downloadedCount >= 4) break; // จำกัดสูงสุด 4 อิโมจิต่อข้อความ
      const isAnimated = m[1] === "a";
      const emojiName = m[2];
      const emojiId = m[3];
      if (seenEmojiIds.has(emojiId)) continue;
      seenEmojiIds.add(emojiId);

      const ext = isAnimated ? "gif" : "png";
      const emojiUrl = `https://cdn.discordapp.com/emojis/${emojiId}.${ext}?size=128&quality=lossless`;
      try {
        const downloaded = await downloadMediaBytes(
          emojiUrl,
          `emoji_${emojiName}.${ext}`,
          isAnimated ? "image/gif" : "image/png"
        );
        if (downloaded) {
          files.push(downloaded);
          downloadedCount++;
        }
      } catch (err) {
        console.warn(`[UTWO-DM] ดาวน์โหลดอิโมจิ ${emojiName} ไม่สำเร็จ:`, err.message);
      }
    }

    // ลบโค้ด <a:name:id> ออกจากข้อความ (ถ้ามีข้อความพิมพ์มาด้วยจะยังอยู่ครบ)
    if (downloadedCount > 0) {
      remainingText = remainingText
        .replace(DISCORD_CUSTOM_EMOJI_REGEX, " ")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
    } else {
      remainingText = replaceCustomEmojisWithNames(remainingText);
    }
  }

  return { files, remainingText };
}

module.exports = { extractMediaFromDiscordMessage, replaceCustomEmojisWithNames };
