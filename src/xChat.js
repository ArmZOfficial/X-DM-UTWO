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
    this.unlocked = false;
    this.signingKeyVersion = null;
    this.publicKeyCache = new Map(); // userId -> { records, expiresAt }
    this.xdkConvIdMap = new Map(); // apiConvId -> xdk canonical conversationId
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

    const { createChat } = await import("@xdevplatform/chat-xdk");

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
          const { records: recs } = await this.xApi.getUserPublicKeys(uid, false);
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

  /** ดึงและถอดรหัสข้อความในห้องแชท */
  async fetchAndDecryptConversation(conversationId, maxResults = 25) {
    const { rateLimited, events, keyEvents } =
      await this.xApi.getChatConversationEvents(conversationId, maxResults);
    if (rateLimited) return { rateLimited: true, messages: [] };

    if (!this.isReady()) {
      return { rateLimited: false, messages: [], rawEvents: events };
    }

    const batch = [];
    for (const ke of keyEvents) {
      const b64 = extractEventB64(ke);
      if (b64) batch.push(b64);
    }
    // ใส่ event เรียงจากเก่าไปใหม่เพื่อให้ keyChange ถูกประมวลผลก่อนข้อความ
    const orderedEvents = [...events].reverse();
    for (const ev of orderedEvents) {
      const b64 = extractEventB64(ev);
      if (b64) batch.push(b64);
    }

    if (batch.length === 0) {
      return { rateLimited: false, messages: [] };
    }

    const result = await this.chat.decryptEventsAsync({ events: batch });

    // จำ canonical conversationId ที่ XDK ใช้สำหรับ encryptMessage
    if (result.conversationKeys && result.conversationKeys.latestVersions) {
      const canonicalIds = Object.keys(result.conversationKeys.latestVersions);
      if (canonicalIds.length === 1) {
        this.xdkConvIdMap.set(conversationId, canonicalIds[0]);
      }
    }

    const messages = [];
    for (const item of result.events || []) {
      const ev = item && item.event;
      if (!ev || ev.type !== "message") continue;

      if (ev.conversationId && !this.xdkConvIdMap.has(conversationId)) {
        this.xdkConvIdMap.set(conversationId, ev.conversationId);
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
          conversationId,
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

      const attachments = Array.isArray(ev.attachments) ? ev.attachments : [];
      const eventId = String(ev.id || ev.sequenceId || "");
      if (!eventId) continue;

      // ดาวน์โหลดและถอดรหัสรูป/GIF/ไฟล์ที่ลูกค้าส่งมา (รองรับทั้ง mediaHashKey, mediaHashes และ legacy/url)
      const decryptedFiles = [];
      const extraLinks = [];
      const seenKeys = new Set();

      const tryDecryptMediaKey = async (mediaHashKey, filename = "attachment.png") => {
        if (!mediaHashKey || seenKeys.has(mediaHashKey) || !item.originalB64) return;
        seenKeys.add(mediaHashKey);
        try {
          const encryptedBytes = await this.xApi.downloadChatMedia(
            conversationId,
            mediaHashKey
          );
          const plainBytes = this.chat.decryptFile({
            encrypted: encryptedBytes,
            eventB64: item.originalB64,
            mediaHashKey,
          });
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

      for (const att of attachments) {
        if (!att) continue;
        if (att.mediaHashKey) {
          await tryDecryptMediaKey(att.mediaHashKey, att.filename || "attachment.png");
        } else if (att.legacyMediaUrlHttps) {
          extraLinks.push(att.legacyMediaUrlHttps);
        } else if (att.url) {
          extraLinks.push(att.url);
        } else if (att.postUrl) {
          extraLinks.push(att.postUrl);
        }
      }

      if (Array.isArray(ev.mediaHashes)) {
        for (const mh of ev.mediaHashes) {
          if (mh && mh.mediaHashKey) {
            await tryDecryptMediaKey(mh.mediaHashKey, "media.png");
          }
        }
      }

      const combinedText = [String(text || "").trim(), ...extraLinks]
        .filter(Boolean)
        .join("\n");

      messages.push({
        id: eventId,
        sequenceId: ev.sequenceId ? String(ev.sequenceId) : eventId,
        conversationId,
        senderId: ev.senderId ? String(ev.senderId) : "",
        text: combinedText,
        hasAttachments: attachments.length > 0 && extraLinks.length === 0,
        files: decryptedFiles,
        createdAt: ev.createdAtMsec
          ? new Date(Number(ev.createdAtMsec)).toISOString()
          : new Date().toISOString(),
      });
    }

    messages.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    return { rateLimited: false, messages };
  }

  /** เข้ารหัสและส่งข้อความ (พร้อม GIF/รูปภาพถ้ามี) ตอบกลับเข้า X Chat */
  async sendEncryptedReply(conversationId, text, files = []) {
    if (!this.isReady()) {
      throw new Error(
        "ยังไม่ได้ปลดล็อก X Chat (กรุณาใส่ X_CHAT_PIN ในตัวแปรระบบและรีสตาร์ทบอท)"
      );
    }

    // ถ้ายังไม่มี conversation key ในแคช (เช่น เพิ่งรีสตาร์ท) ให้โหลด key events ของห้องนี้ก่อน
    if (!this.xdkConvIdMap.has(conversationId)) {
      await this.fetchAndDecryptConversation(conversationId, 10);
    }

    let attachmentDescriptors = null;
    const preparedUploads = [];

    if (Array.isArray(files) && files.length > 0) {
      const { encryptedFileSize, detectImageDimensions } = await import(
        "@xdevplatform/chat-xdk"
      );
      attachmentDescriptors = [];

      for (const f of files) {
        const encSize = encryptedFileSize(f.bytes.length);
        let width = 0;
        let height = 0;
        if (f.isImage !== false) {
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
      await this.fetchAndDecryptConversation(conversationId, 15);
      encryptParams.conversationId =
        this.xdkConvIdMap.get(conversationId) || xdkConvId;
      payload = this.chat.encryptMessage(encryptParams);
    }

    // เข้ารหัสและอัปโหลดไฟล์แต่ละชิ้นก่อนส่งข้อความ
    const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB ต่อชิ้น (รองรับทั้ง JSON base64 และ multipart)
    for (const item of preparedUploads) {
      const encryptedBytes = this.chat.encryptFile({
        file: item.bytes,
        eventB64: payload.eventB64,
        mediaHashKey: item.mediaHashKey,
      });
      // total_bytes ตอน initialize ต้องตรงกับขนาดที่อัปโหลดจริง ไม่งั้น X ตอบ 400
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
}

module.exports = { XChatEngine };
