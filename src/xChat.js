const crypto = require("crypto");

/**
 * X Chat Encryption Engine Wrapper (@xdevplatform/chat-xdk + juicebox-sdk)
 * ใช้ปลดล็อกคีย์ด้วย X Chat PIN, ถอดรหัสข้อความ/ไฟล์ขาเข้า และเข้ารหัสข้อความ/GIF ตอบกลับ
 */

function normalizeHex(str) {
  return String(str || "")
    .replace(/^0x/i, "")
    .trim()
    .toLowerCase();
}

function buildTokenLookup(record, rawResponse) {
  const map = new Map();
  const addressToRealmId = new Map();

  const addEntry = (k, v) => {
    if (!k || typeof v !== "string") return;
    const val = v.trim();
    if (!val) return;
    const rawKey = String(k).trim();
    map.set(rawKey, val);
    map.set(normalizeHex(rawKey), val);
    // เผื่อกรณีคีย์ใน token_map เป็น base64 ของ realmId bytes
    try {
      const asHex = Buffer.from(rawKey, "base64").toString("hex").toLowerCase();
      if (asHex.length >= 16) map.set(asHex, val);
    } catch {
      // ignore
    }
  };

  const extractTokenString = (val) => {
    if (typeof val === "string") return val;
    if (val && typeof val === "object") {
      return val.token || val.auth_token || val.authToken || val.jwt || null;
    }
    return null;
  };

  const ingestSource = (src) => {
    if (!src) return;
    if (typeof src === "string") {
      try {
        ingestSource(JSON.parse(src));
      } catch {
        // not JSON
      }
      return;
    }
    if (Array.isArray(src)) {
      for (const item of src) {
        if (!item || typeof item !== "object") continue;
        const k = item.key || item.realm_id || item.realmId || item.id || item.address;
        const v =
          extractTokenString(item.value) ||
          extractTokenString(item.token) ||
          extractTokenString(item.auth_token) ||
          extractTokenString(item.authToken);
        if (k && v) {
          addEntry(k, v);
          if (addressToRealmId.has(k)) {
            addEntry(addressToRealmId.get(k), v);
          }
        }
        if (item.value && typeof item.value === "object") {
          const nestedId = item.value.id || item.value.realm_id || item.value.realmId;
          if (nestedId && v) addEntry(nestedId, v);
        }
      }
      return;
    }
    if (typeof src === "object") {
      // เก็บคู่ address <-> realmId จาก realms ก่อน
      if (Array.isArray(src.realms)) {
        for (const r of src.realms) {
          if (!r || typeof r !== "object") continue;
          const rid = r.id || r.realm_id || r.realmId;
          if (r.address && rid) {
            addressToRealmId.set(r.address, rid);
          }
          const tok = extractTokenString(r);
          if (rid && tok) addEntry(rid, tok);
        }
      }
      if (src.key_store_token_map_json) ingestSource(src.key_store_token_map_json);
      if (src.sdk_config) ingestSource(src.sdk_config);
      if (src.token_map) ingestSource(src.token_map);
      if (src.tokenMap) ingestSource(src.tokenMap);
      if (src.chat_juicebox_config) ingestSource(src.chat_juicebox_config);
      if (src.juicebox_config) ingestSource(src.juicebox_config);
      // กรณีเป็น plain object { [realmId]: tokenString | { token } }
      for (const [k, v] of Object.entries(src)) {
        if (
          k === "key_store_token_map_json" ||
          k === "sdk_config" ||
          k === "realm_state_string" ||
          k === "address" ||
          k === "public_key" ||
          k === "signing_public_key" ||
          k === "identity_public_key_signature" ||
          k === "id" ||
          k === "user_id" ||
          k === "public_key_version"
        ) {
          continue;
        }
        const tok = extractTokenString(v);
        if (tok) {
          addEntry(k, tok);
          if (addressToRealmId.has(k)) addEntry(addressToRealmId.get(k), tok);
        }
      }
    }
  };

  ingestSource(record && record.juicebox_config);
  ingestSource(record && record.token_map);
  ingestSource(rawResponse && rawResponse.meta);
  ingestSource(rawResponse);

  return map;
}

function extractEventB64(item) {
  if (!item) return null;
  if (typeof item === "string") return item;
  return (
    item.encoded_event ||
    item.encodedEvent ||
    item.event_b64 ||
    item.eventB64 ||
    null
  );
}

class XChatEngine {
  constructor({ xApi, myUserId, pin }) {
    this.xApi = xApi;
    this.myUserId = myUserId;
    this.pin = String(pin || "").trim();
    this.chat = null;
    this.sdk = null;
    this.unlocked = false;
    this.signingKeyVersion = null;
    this.publicKeyCache = new Map(); // userId -> { records, expiresAt }
    this.xdkConvIdMap = new Map(); // apiConvId -> xdk canonical conversationId
  }

  async getSdk() {
    if (!this.sdk) {
      this.sdk = await import("@xdevplatform/chat-xdk");
    }
    return this.sdk;
  }

  isReady() {
    return Boolean(this.chat && this.unlocked);
  }

  async init() {
    if (!this.pin) {
      console.warn(
        "[UTWO-DM] ยังไม่ได้ตั้ง X_CHAT_PIN — จะแจ้งเตือนเฉพาะเมื่อมีแชทใหม่เข้า (ยังไม่สามารถถอดรหัสเนื้อหาหรือตอบกลับ X Chat ได้)"
      );
      return false;
    }

    // หา myUserId ถ้ายังไม่มี
    if (!this.myUserId) {
      const me = await this.xApi.getMe();
      if (me && me.id) this.myUserId = String(me.id);
    }
    if (!this.myUserId) {
      throw new Error("ไม่ทราบ X User ID ของแอคเคาท์หลัก");
    }

    // ดึง public keys + juicebox_config ของตัวเอง
    const { records, raw } = await this.xApi.getUserPublicKeys(this.myUserId, true);
    if (!records || records.length === 0) {
      throw new Error(
        `ไม่พบ Public Keys / X Chat key ของผู้ใช้ ${this.myUserId} (ตรวจสอบว่าเปิดใช้ X Chat แล้วและมีสิทธิ์ dm.read)`
      );
    }

    // เลือก record ล่าสุดที่มี juicebox_config (หรือ record ล่าสุด)
    const sorted = [...records].sort((a, b) => {
      const va = BigInt(String(a.public_key_version || a.publicKeyVersion || "0"));
      const vb = BigInt(String(b.public_key_version || b.publicKeyVersion || "0"));
      return vb > va ? 1 : vb < va ? -1 : 0;
    });
    const activeRecord = sorted.find((r) => r.juicebox_config) || sorted[0];
    this.signingKeyVersion = String(
      activeRecord.public_key_version || activeRecord.publicKeyVersion || ""
    );

    const rawJuicebox = activeRecord.juicebox_config;
    if (!rawJuicebox) {
      throw new Error(
        "X API ไม่ได้ส่ง juicebox_config กลับมาใน GET /2/users/:id/public_keys — อาจต้องใช้ OAuth 2.0 User Token ที่มี scope dm.read"
      );
    }

    const juiceboxConfigStr =
      typeof rawJuicebox === "string" ? rawJuicebox : JSON.stringify(rawJuicebox);
    const tokenLookup = buildTokenLookup(activeRecord, raw);

    const { createChat } = await this.getSdk();

    const getAuthToken = async (realmIdHex) => {
      const normalized = normalizeHex(realmIdHex);
      const token =
        tokenLookup.get(realmIdHex) ||
        tokenLookup.get(normalized) ||
        tokenLookup.get("0x" + normalized);
      if (token) return token;

      // ลองดึง public_keys ใหม่เผื่อ token_map หมดอายุ
      const fresh = await this.xApi.getUserPublicKeys(this.myUserId, true);
      const freshRec =
        (fresh.records || []).find((r) => r.juicebox_config) ||
        (fresh.records || [])[0];
      const freshMap = buildTokenLookup(freshRec, fresh.raw);
      const freshToken =
        freshMap.get(realmIdHex) ||
        freshMap.get(normalized) ||
        freshMap.get("0x" + normalized);
      if (freshToken) return freshToken;

      throw new Error(`ไม่พบ Juicebox auth token สำหรับ realm ${realmIdHex}`);
    };

    const resolvePublicKeys = async (userIds) => {
      const out = {};
      const now = Date.now();
      for (const uid of userIds) {
        const cached = this.publicKeyCache.get(uid);
        if (cached && cached.expiresAt > now) {
          if (cached.records.length > 0) out[uid] = cached.records;
          continue;
        }
        try {
          const { rateLimited, records: recs } = await this.xApi.getUserPublicKeys(uid, false);
          if (rateLimited) continue;
          this.publicKeyCache.set(uid, {
            records: recs || [],
            expiresAt: now + 10 * 60 * 1000,
          });
          if (recs && recs.length > 0) out[uid] = recs;
        } catch (err) {
          console.warn(`[UTWO-DM] ดึง public keys ของ user ${uid} ไม่สำเร็จ:`, err.message);
        }
      }
      return out;
    };

    this.chat = await createChat({
      juiceboxConfig: juiceboxConfigStr,
      getAuthToken,
      resolvePublicKeys,
    });

    await this.chat.unlock(this.pin);
    this.chat.setIdentity({
      userId: this.myUserId,
      signingKeyVersion: this.signingKeyVersion,
    });
    this.chat.setCacheKeys(true);
    this.chat.addPublicKeys({ [this.myUserId]: records });
    // ไม่บล็อกข้อความถ้าลายเซ็นบางอันไม่มี public key
    this.chat.setRejectUnverified(false);

    this.unlocked = true;
    console.log(
      `[UTWO-DM] ปลดล็อก X Chat สำเร็จ (userId: ${this.myUserId}, keyVersion: ${this.signingKeyVersion})`
    );
    return true;
  }

  /** ถอดรหัสชุด encoded_event โดยตรง (ใช้ได้ทั้งจาก REST API และจาก Real-time Stream/Webhook โดยไม่ต้องยิง API เพิ่ม) */
  async decryptRawEventBatch(
    fallbackConversationId,
    rawEvents = [],
    { skipMedia = false, shouldDownloadMedia = null } = {}
  ) {
    if (!this.isReady()) {
      return { messages: [], errorCount: 0 };
    }

    const batch = [];
    for (const item of rawEvents || []) {
      const b64 = extractEventB64(item);
      if (b64) batch.push(b64);
    }
    if (batch.length === 0) {
      return { messages: [], errorCount: 0 };
    }

    const normalizedFallbackConvId = fallbackConversationId
      ? String(fallbackConversationId).replaceAll(":", "-")
      : "";

    const result = await this.chat.decryptEventsAsync({ events: batch });

    // จำ canonical conversationId ที่ XDK ใช้สำหรับ encryptMessage
    if (result.conversationKeys && result.conversationKeys.latestVersions) {
      const canonicalIds = Object.keys(result.conversationKeys.latestVersions);
      if (canonicalIds.length === 1) {
        const canonical = canonicalIds[0];
        const keyConv = normalizedFallbackConvId || String(canonical).replaceAll(":", "-");
        this.xdkConvIdMap.set(keyConv, canonical);
      }
    }

    let detectMimeTypeFn = null;
    if (!skipMedia) {
      try {
        const sdk = await this.getSdk();
        if (typeof sdk.detectMimeType === "function") {
          detectMimeTypeFn = sdk.detectMimeType;
        }
      } catch {
        // ignore
      }
    }

    const pickExtFromMime = (mime) => {
      const m = String(mime || "").toLowerCase();
      if (m.includes("gif")) return "gif";
      if (m.includes("png")) return "png";
      if (m.includes("webp")) return "webp";
      if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
      if (m.includes("mp4")) return "mp4";
      if (m.includes("webm")) return "webm";
      if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
      if (m.includes("wav")) return "wav";
      if (m.includes("ogg")) return "ogg";
      if (m.includes("aac") || m.includes("m4a")) return "m4a";
      if (m.includes("pdf")) return "pdf";
      return "";
    };

    const messages = [];
    for (const item of result.events || []) {
      const ev = item && item.event;
      if (!ev || ev.type !== "message") continue;

      const msgConvId =
        normalizedFallbackConvId ||
        (ev.conversationId ? String(ev.conversationId).replaceAll(":", "-") : "");
      if (ev.conversationId && msgConvId && !this.xdkConvIdMap.has(msgConvId)) {
        this.xdkConvIdMap.set(msgConvId, ev.conversationId);
      }

      const content = ev.content || {};
      const contentType = content.contentType || "text";
      if (
        contentType !== "text" &&
        contentType !== "edit" &&
        contentType !== "reaction"
      ) {
        continue;
      }

      if (contentType === "reaction") {
        const emoji = String(content.emoji || "").trim();
        const eventId = String(ev.id || ev.sequenceId || "");
        if (!emoji || !eventId) continue;
        messages.push({
          id: eventId,
          sequenceId: ev.sequenceId ? String(ev.sequenceId) : eventId,
          conversationId: msgConvId,
          senderId: ev.senderId ? String(ev.senderId) : "",
          kind: "reaction",
          emoji,
          targetSequenceId: content.targetMessageSequenceId
            ? String(content.targetMessageSequenceId)
            : "",
          text: `↳ กดรีแอคชัน ${emoji}`,
          hasAttachments: false,
          files: [],
          createdAt: ev.createdAtMsec
            ? new Date(Number(ev.createdAtMsec)).toISOString()
            : new Date().toISOString(),
        });
        continue;
      }

      const text =
        contentType === "edit"
          ? `[แก้ไขข้อความ] ${content.updatedText || ""}`
          : content.text || "";

      const rawAttachments = [
        ...(Array.isArray(ev.attachments) ? ev.attachments : []),
        ...(Array.isArray(content.attachments) ? content.attachments : []),
      ];
      const eventId = String(ev.id || ev.sequenceId || "");
      if (!eventId) continue;

      const sequenceId = ev.sequenceId ? String(ev.sequenceId) : eventId;
      const senderId = ev.senderId ? String(ev.senderId) : "";
      const allowMediaDownload =
        !skipMedia &&
        Boolean(msgConvId) &&
        (typeof shouldDownloadMedia !== "function" ||
          Boolean(shouldDownloadMedia({ id: eventId, sequenceId, senderId, conversationId: msgConvId })));

      // ดาวน์โหลดและถอดรหัสรูป/GIF/เสียง/ไฟล์เฉพาะข้อความที่ยังไม่ได้ส่งเข้า Discord (ประหยัด X API & แบนด์วิดท์)
      const decryptedFiles = [];
      const extraLinks = [];
      const seenKeys = new Set();

      const tryDecryptMediaKey = async (mediaHashKey, rawFilename = "") => {
        if (!allowMediaDownload) return;
        if (!mediaHashKey || seenKeys.has(mediaHashKey) || !item.originalB64) return;
        seenKeys.add(mediaHashKey);
        try {
          const encryptedBytes = await this.xApi.downloadChatMedia(
            msgConvId,
            mediaHashKey
          );
          const plainBytes = this.chat.decryptFile({
            encrypted: encryptedBytes,
            eventB64: item.originalB64,
            mediaHashKey,
          });
          let filename = String(rawFilename || "").trim();
          const detectedMime = detectMimeTypeFn ? detectMimeTypeFn(plainBytes) : "";
          const detectedExt = pickExtFromMime(detectedMime);
          if (!filename) {
            filename = detectedExt ? `attachment.${detectedExt}` : "attachment.png";
          } else if (!/\.[a-z0-9]{2,5}$/i.test(filename) && detectedExt) {
            filename = `${filename}.${detectedExt}`;
          }
          decryptedFiles.push({
            bytes: Buffer.from(plainBytes),
            filename,
          });
        } catch (err) {
          console.warn(
            `[UTWO-DM] ถอดรหัสไฟล์แนบ (${mediaHashKey}) ไม่สำเร็จ:`,
            err.message
          );
        }
      };

      for (const att of rawAttachments) {
        if (!att || typeof att !== "object") continue;
        // รองรับทั้งรูปแบบ flat (AttachmentInfo) และรูปแบบ nested (att.media / att.url / att.post)
        const mediaObj = att.media && typeof att.media === "object" ? att.media : att;
        const hashKey = mediaObj.mediaHashKey || mediaObj.media_hash_key;
        const fname = mediaObj.filename || att.filename || "";
        if (hashKey) {
          await tryDecryptMediaKey(String(hashKey), fname);
        } else if (mediaObj.legacyMediaUrlHttps || att.legacyMediaUrlHttps) {
          extraLinks.push(mediaObj.legacyMediaUrlHttps || att.legacyMediaUrlHttps);
        } else if (att.url && typeof att.url === "string") {
          extraLinks.push(att.url);
        } else if (att.url && typeof att.url === "object" && att.url.url) {
          extraLinks.push(att.url.url);
        } else if (att.postUrl || (att.post && att.post.postUrl)) {
          extraLinks.push(att.postUrl || att.post.postUrl);
        }
      }

      if (allowMediaDownload && Array.isArray(ev.mediaHashes)) {
        for (const mh of ev.mediaHashes) {
          const hk = mh && (mh.mediaHashKey || mh.media_hash_key);
          if (hk) {
            await tryDecryptMediaKey(String(hk), "");
          }
        }
      }

      const uniqueLinks = Array.from(new Set(extraLinks.filter(Boolean)));
      const combinedText = [String(text || "").trim(), ...uniqueLinks]
        .filter(Boolean)
        .join("\n");

      messages.push({
        id: eventId,
        sequenceId,
        conversationId: msgConvId,
        senderId,
        text: combinedText,
        hasAttachments: rawAttachments.length > 0 && uniqueLinks.length === 0,
        files: decryptedFiles,
        createdAt: ev.createdAtMsec
          ? new Date(Number(ev.createdAtMsec)).toISOString()
          : new Date().toISOString(),
      });
    }

    messages.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    const errorCount =
      result && result.errors && typeof result.errors === "object"
        ? Object.keys(result.errors).length
        : 0;
    return { messages, errorCount };
  }

  /** ดึงและถอดรหัสข้อความในห้องแชท */
  async fetchAndDecryptConversation(
    conversationId,
    maxResults = 25,
    { skipMedia = false, shouldDownloadMedia = null } = {}
  ) {
    const { rateLimited, rateLimit, events, keyEvents } =
      await this.xApi.getChatConversationEvents(conversationId, maxResults);
    if (rateLimited) return { rateLimited: true, rateLimit, messages: [] };

    if (!this.isReady()) {
      return { rateLimited: false, rateLimit, messages: [], rawEvents: events };
    }

    // ใส่ keyEvents ก่อน แล้วตามด้วย event เรียงจากเก่าไปใหม่เพื่อให้ keyChange ถูกประมวลผลก่อนข้อความ
    const orderedBatch = [...keyEvents, ...[...events].reverse()];
    const { messages } = await this.decryptRawEventBatch(conversationId, orderedBatch, {
      skipMedia,
      shouldDownloadMedia,
    });
    return { rateLimited: false, rateLimit, messages };
  }

  /** แปลงชนิดไฟล์เป็น X Chat Thrift MediaType (1=IMAGE, 2=GIF, 3=VIDEO, 4=AUDIO, 5=FILE, 6=SVG) */
  detectChatMediaType(file) {
    const mime = String((file && file.contentType) || "").toLowerCase();
    const name = String((file && file.filename) || "").toLowerCase();
    if (mime.includes("gif") || name.endsWith(".gif")) return 2;
    if (mime.includes("svg") || name.endsWith(".svg")) return 6;
    if (mime.startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(name)) return 1;
    if (mime.startsWith("video/") || /\.(mp4|mov|webm)$/i.test(name)) return 3;
    if (mime.startsWith("audio/") || /\.(mp3|wav|m4a|ogg|flac|aac)$/i.test(name)) return 4;
    return 5;
  }

  /** เข้ารหัสและส่งข้อความชุดเดียว (1 batch) เข้า X Chat */
  async sendSingleEncryptedBatch(conversationId, text, files = []) {
    let attachmentDescriptors = null;
    const preparedUploads = [];

    if (Array.isArray(files) && files.length > 0) {
      const { encryptedFileSize, detectImageDimensions } = await this.getSdk();
      attachmentDescriptors = [];

      for (const f of files) {
        const mediaType = this.detectChatMediaType(f);
        const encSize = encryptedFileSize(f.bytes.length);
        let width = 0;
        let height = 0;
        if (mediaType === 1 || mediaType === 2) {
          width = 480;
          height = 480;
          try {
            const dims = detectImageDimensions(f.bytes);
            if (dims && dims.width > 0 && dims.height > 0) {
              width = dims.width;
              height = dims.height;
            }
          } catch {
            // ใช้ค่าเริ่มต้น 480x480 สำหรับรูปที่อ่านขนาดไม่ได้
          }
        }

        const plaintextSha256 = crypto
          .createHash("sha256")
          .update(f.bytes)
          .digest("base64");

        const { sessionId, mediaHashKey, conversationId: uploadConvId } =
          await this.xApi.initializeChatMediaUpload(conversationId, encSize);

        attachmentDescriptors.push({
          attachment_type: "media",
          media_hash_key: mediaHashKey,
          width,
          height,
          filesize_bytes: encSize,
          filename: f.filename || "media.gif",
          media_type: mediaType,
          plaintext_sha256: plaintextSha256,
        });

        preparedUploads.push({
          sessionId,
          mediaHashKey,
          uploadConvId,
          encSize,
          bytes: f.bytes,
        });
      }
    }

    const xdkConvId = this.xdkConvIdMap.get(conversationId) || conversationId;
    const encryptParams = {
      conversationId: xdkConvId,
      text: String(text || ""),
      ...(attachmentDescriptors ? { attachments: attachmentDescriptors } : {}),
    };

    let payload;
    try {
      payload = this.chat.encryptMessage(encryptParams);
    } catch {
      await this.fetchAndDecryptConversation(conversationId, 15, { skipMedia: true });
      encryptParams.conversationId =
        this.xdkConvIdMap.get(conversationId) || xdkConvId;
      payload = this.chat.encryptMessage(encryptParams);
    }

    // เข้ารหัสและอัปโหลดไฟล์แต่ละชิ้นก่อนส่งข้อความ (3 MB ต่อชิ้น ตาม official chat-xdk)
    const CHUNK_SIZE = 3 * 1024 * 1024;
    for (const item of preparedUploads) {
      const encryptedBytes = this.chat.encryptFile({
        file: item.bytes,
        eventB64: payload.eventB64,
        mediaHashKey: item.mediaHashKey,
      });
      if (encryptedBytes.length !== item.encSize) {
        throw new Error(
          `ขนาดไฟล์เข้ารหัสไม่ตรง (${encryptedBytes.length} != ${item.encSize})`
        );
      }

      const numParts = Math.max(1, Math.ceil(encryptedBytes.length / CHUNK_SIZE));
      for (let i = 0; i < numParts; i++) {
        const chunk = encryptedBytes.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
        await this.xApi.appendChatMediaChunk(item.sessionId, {
          conversationId: item.uploadConvId,
          mediaHashKey: item.mediaHashKey,
          segmentIndex: i,
          chunkBytes: chunk,
        });
      }

      await this.xApi.finalizeChatMediaUpload(item.sessionId, {
        conversationId: item.uploadConvId,
        mediaHashKey: item.mediaHashKey,
        numParts,
      });
    }

    const apiRes = await this.xApi.sendChatMessage(conversationId, payload);
    return {
      messageId: payload.messageId,
      apiRes,
    };
  }

  /** เข้ารหัสและส่งข้อความ (พร้อม GIF/รูป/เสียง/ไฟล์ถ้ามี) ตอบกลับเข้า X Chat */
  async sendEncryptedReply(conversationId, text, files = []) {
    if (!this.isReady()) {
      throw new Error(
        "ยังไม่ได้ปลดล็อก X Chat (กรุณาใส่ X_CHAT_PIN ในตัวแปรระบบและรีสตาร์ทบอท)"
      );
    }

    // ถ้ายังไม่มี conversation key ในแคช (เช่น เพิ่งรีสตาร์ท) ให้โหลด key events ของห้องนี้ก่อน
    if (!this.xdkConvIdMap.has(conversationId)) {
      await this.fetchAndDecryptConversation(conversationId, 10, { skipMedia: true });
    }

    if (!Array.isArray(files) || files.length === 0) {
      return this.sendSingleEncryptedBatch(conversationId, text, []);
    }

    // ตามกฎของ X Chat SDK: รูป/GIF/วิดีโอ (media_type 1/2/3) ส่งรวมกันได้สูงสุด 10 ไฟล์ต่อข้อความ
    // ส่วนเสียง/ไฟล์ทั่วไป/SVG (4/5/6) ต้องส่งแยกข้อความละ 1 ไฟล์
    const visualFiles = [];
    const singleFiles = [];
    for (const f of files) {
      const mt = this.detectChatMediaType(f);
      if (mt === 1 || mt === 2 || mt === 3) {
        visualFiles.push(f);
      } else {
        singleFiles.push(f);
      }
    }

    const batches = [];
    for (let i = 0; i < visualFiles.length; i += 10) {
      batches.push(visualFiles.slice(i, i + 10));
    }
    for (const sf of singleFiles) {
      batches.push([sf]);
    }

    const messageIds = [];
    const returnedIds = [];
    let lastResult = null;
    for (let idx = 0; idx < batches.length; idx++) {
      const batchText = idx === 0 ? text : "";
      const res = await this.sendSingleEncryptedBatch(
        conversationId,
        batchText,
        batches[idx]
      );
      lastResult = res;
      if (res && res.messageId) messageIds.push(res.messageId);
      const rid =
        res &&
        res.apiRes &&
        (res.apiRes.encoded_event_id ||
          res.apiRes.sequence_id ||
          res.apiRes.id ||
          res.apiRes.dm_event_id ||
          res.apiRes.event_id);
      if (rid) returnedIds.push(String(rid));
    }

    return {
      messageId: lastResult ? lastResult.messageId : "",
      messageIds,
      returnedIds,
      apiRes: lastResult ? lastResult.apiRes : null,
    };
  }
}

module.exports = { XChatEngine };
