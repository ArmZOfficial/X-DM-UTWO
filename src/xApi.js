const { Client, OAuth1, ApiError, HttpClient } = require("@xdevplatform/xdk");

let undiciFetch = null;
let UndiciAgent = null;
try {
  const undici = require("undici");
  if (typeof undici.fetch === "function" && typeof undici.Agent === "function") {
    undiciFetch = undici.fetch;
    UndiciAgent = undici.Agent;
  }
} catch {
  // ถ้าไม่มีแพ็กเกจ undici แยก จะใช้ globalThis.fetch ของ Node ตามปกติ
}

function parseOptionalInt(val) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.floor(n) : null;
}

function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const val = headers[name.toLowerCase()];
  return Array.isArray(val) ? val[0] : val ?? null;
}

function parseRateLimitHeaders(headers, bodyOrData = "") {
  const limit = parseOptionalInt(readHeader(headers, "x-rate-limit-limit"));
  const remaining = parseOptionalInt(readHeader(headers, "x-rate-limit-remaining"));
  const resetSec = parseOptionalInt(readHeader(headers, "x-rate-limit-reset"));
  const resetAtMs = resetSec && resetSec > 0 ? resetSec * 1000 : null;

  // อ่านลิมิต 24 ชั่วโมงของ X API v2 ด้วย (เวลาชนลิมิต 24 ชม. X มักส่ง x-rate-limit-reset แค่ +15 นาทีมาด้วย)
  const user24hLimit = parseOptionalInt(readHeader(headers, "x-user-limit-24hour-limit"));
  const user24hRemaining = parseOptionalInt(readHeader(headers, "x-user-limit-24hour-remaining"));
  const user24hResetSec = parseOptionalInt(readHeader(headers, "x-user-limit-24hour-reset"));
  const user24hResetAtMs =
    user24hResetSec && user24hResetSec > 0 ? user24hResetSec * 1000 : null;

  const app24hLimit = parseOptionalInt(readHeader(headers, "x-app-limit-24hour-limit"));
  const app24hRemaining = parseOptionalInt(readHeader(headers, "x-app-limit-24hour-remaining"));
  const app24hResetSec = parseOptionalInt(readHeader(headers, "x-app-limit-24hour-reset"));
  const app24hResetAtMs =
    app24hResetSec && app24hResetSec > 0 ? app24hResetSec * 1000 : null;

  let retryAfterSec = null;
  const retryHeader = readHeader(headers, "retry-after");
  if (retryHeader) {
    const asNum = Number(retryHeader);
    if (Number.isFinite(asNum) && asNum >= 0) {
      retryAfterSec = Math.ceil(asNum);
    } else {
      const asDate = Date.parse(retryHeader);
      if (Number.isFinite(asDate)) {
        retryAfterSec = Math.max(0, Math.ceil((asDate - Date.now()) / 1000));
      }
    }
  }

  let effectiveResetAtMs = resetAtMs;
  let limitScope = "15m";
  if (user24hRemaining === 0 && user24hResetAtMs) {
    effectiveResetAtMs = user24hResetAtMs;
    limitScope = "24h-user";
  } else if (app24hRemaining === 0 && app24hResetAtMs) {
    effectiveResetAtMs = app24hResetAtMs;
    limitScope = "24h-app";
  }

  let waitMs = null;
  const now = Date.now();
  if (effectiveResetAtMs && effectiveResetAtMs > now) {
    waitMs = effectiveResetAtMs - now + 3000;
  } else if (retryAfterSec !== null && retryAfterSec > 0) {
    waitMs = retryAfterSec * 1000 + 3000;
  }

  let detail = "";
  if (bodyOrData) {
    if (typeof bodyOrData === "object") {
      detail = String(
        bodyOrData.detail ||
          bodyOrData.title ||
          bodyOrData.error ||
          bodyOrData.reason ||
          (Array.isArray(bodyOrData.errors) &&
            bodyOrData.errors[0] &&
            (bodyOrData.errors[0].detail ||
              bodyOrData.errors[0].message ||
              bodyOrData.errors[0].title)) ||
          ""
      ).trim();
    } else {
      try {
        const parsed = JSON.parse(String(bodyOrData));
        detail = String(
          (parsed && (parsed.detail || parsed.title || parsed.error || parsed.reason)) || ""
        ).trim();
      } catch {
        detail = String(bodyOrData).trim().slice(0, 200);
      }
    }
  }

  const bucketTags = [];
  if (limit !== null || remaining !== null) {
    bucketTags.push(`15m=${remaining ?? "?"}/${limit ?? "?"}`);
  }
  if (user24hLimit !== null || user24hRemaining !== null) {
    bucketTags.push(`24h-user=${user24hRemaining ?? "?"}/${user24hLimit ?? "?"}`);
  }
  if (app24hLimit !== null || app24hRemaining !== null) {
    bucketTags.push(`24h-app=${app24hRemaining ?? "?"}/${app24hLimit ?? "?"}`);
  }

  return {
    limit,
    remaining,
    resetAtMs: effectiveResetAtMs,
    shortResetAtMs: resetAtMs,
    user24hLimit,
    user24hRemaining,
    user24hResetAtMs,
    app24hLimit,
    app24hRemaining,
    app24hResetAtMs,
    limitScope,
    bucketSummary: bucketTags.join(", "),
    retryAfterSec,
    waitMs,
    detail,
  };
}

function inferBucketFromUrl(url) {
  const s = String(url || "");
  if (s.includes("/2/chat/conversations") && s.includes("/events")) return "events";
  if (s.includes("/2/chat/conversations") && s.includes("/messages")) return "send_message";
  if (s.includes("/2/chat/conversations")) return "conversations";
  if (s.includes("/2/chat/media/upload")) return "media_upload";
  if (s.includes("/2/chat/media/")) return "media_download";
  if (s.includes("/2/activity/stream")) return "activity_stream";
  if (s.includes("/2/usage/credits")) return "usage_credits";
  if (s.includes("/public_keys")) return "public_keys";
  if (s.includes("/2/users")) return "users";
  return null;
}

function normalizeUser(u) {
  if (!u || typeof u !== "object") return null;
  return {
    id: String(u.id || ""),
    name: u.name || u.username || "",
    username: u.username || "",
    profile_image_url: u.profile_image_url || u.profileImageUrl || "",
  };
}

function normalizeConversation(c) {
  if (!c || typeof c !== "object") return c;
  return {
    ...c,
    id: c.id ? String(c.id) : "",
    newest_event_id: c.newest_event_id || c.newestEventId || "",
    last_read_event_id: c.last_read_event_id || c.lastReadEventId || "",
    updated_at: c.updated_at || c.updatedAt || "",
    is_muted: c.is_muted !== undefined ? c.is_muted : c.isMuted,
    is_archived: c.is_archived !== undefined ? c.is_archived : c.isArchived,
  };
}

function normalizeSentPayload(data) {
  if (!data || typeof data !== "object") return data;
  return {
    ...data,
    id: data.id || undefined,
    encoded_event_id: data.encoded_event_id || data.encodedEventId || undefined,
    sequence_id: data.sequence_id || data.sequenceId || undefined,
    dm_event_id: data.dm_event_id || data.dmEventId || undefined,
    event_id: data.event_id || data.eventId || undefined,
  };
}

const DEFAULT_API_TIMEOUT_MS = 25_000;
const MEDIA_TIMEOUT_MS = 60_000;

class XApiClient {
  constructor({
    consumerKey = "",
    consumerSecret = "",
    accessToken = "",
    accessTokenSecret = "",
    bearerToken = "",
    oauth2AccessToken = "",
    oauth2RefreshToken = "",
    clientId = "",
    clientSecret = "",
    onTokenRefresh = null,
  }) {
    this.consumerKey = consumerKey;
    this.consumerSecret = consumerSecret;
    this.accessToken = accessToken;
    this.accessTokenSecret = accessTokenSecret;
    this.bearerToken = bearerToken;

    this.oauth2AccessToken = oauth2AccessToken;
    this.oauth2RefreshToken = oauth2RefreshToken;
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.onTokenRefresh = onTokenRefresh;
    this._refreshPromise = null;
    this.lastRateLimits = {};
    this.chatMediaAppendMode = null;
    this._streamAgent = null;

    this.xdk = this._createXdkClient();
  }

  _getStreamAgent() {
    if (!UndiciAgent) return null;
    if (!this._streamAgent) {
      // แยก HTTP/1.1 connection pool สำหรับ Activity Stream โดยเฉพาะ:
      // - bodyTimeout: 0 ไม่ให้ undici ตัด stream เองตอนเงียบเกิน 5 นาที (ใช้ idleTimeoutMs ของ XDK คุมแทน)
      // - keepAliveTimeout สั้น เพื่อเปิดซ็อกเก็ต TLS ใหม่เสมอ ไม่ไปยืมซ็อกเก็ตเก่าจาก REST API ที่ใกล้หมดอายุบน Cloudflare
      // - TCP keepAlive ทุก 25 วิ เพื่อกัน NAT/ไฟร์วอลล์ใน container ตัดการเชื่อมต่อเงียบๆ (ECONNRESET)
      this._streamAgent = new UndiciAgent({
        bodyTimeout: 0,
        headersTimeout: 35_000,
        keepAliveTimeout: 1_000,
        keepAliveMaxTimeout: 1_000,
        pipelining: 0,
        connect: {
          keepAlive: true,
          keepAliveInitialDelay: 25_000,
        },
      });
    }
    return this._streamAgent;
  }

  close() {
    if (this._streamAgent) {
      const agent = this._streamAgent;
      this._streamAgent = null;
      try {
        void agent.close();
      } catch {
        // ignore
      }
    }
  }

  hasOAuth2() {
    return Boolean(this.oauth2AccessToken || this.oauth2RefreshToken);
  }

  hasOAuth1() {
    return Boolean(
      this.consumerKey &&
        this.consumerSecret &&
        this.accessToken &&
        this.accessTokenSecret
    );
  }

  getMyUserId() {
    const firstPart = String(this.accessToken || "").split("-")[0];
    return /^\d+$/.test(firstPart) ? firstPart : "";
  }

  _createObservedHttpClient() {
    const baseHttp = new HttpClient();
    const origRequest = baseHttp.request.bind(baseHttp);

    baseHttp.request = async (url, options = {}) => {
      const urlStr = String(url || "");
      let response;
      if (urlStr.includes("/2/activity/stream") && undiciFetch) {
        const agent = this._getStreamAgent();
        const hdrs =
          options.headers && typeof options.headers.entries === "function"
            ? Object.fromEntries(options.headers.entries())
            : options.headers;
        response = await undiciFetch(urlStr, {
          method: options.method || "GET",
          headers: hdrs,
          body: options.body,
          signal: options.signal,
          dispatcher: agent || undefined,
        });
      } else {
        response = await origRequest(url, options);
      }

      const bucket = inferBucketFromUrl(urlStr);
      if (bucket && response && response.headers) {
        const rl = parseRateLimitHeaders(response.headers);
        if (rl.limit !== null || rl.remaining !== null || rl.resetAtMs !== null) {
          this.lastRateLimits[bucket] = {
            ...rl,
            updatedAt: Date.now(),
          };
        }
      }
      return response;
    };

    return baseHttp;
  }

  _createXdkClient() {
    const config = {
      timeout: DEFAULT_API_TIMEOUT_MS,
      retry: false, // ปิด retry ภายใน SDK เพื่อไม่ให้ยิงซ้ำตอนโดน 429 (จัดการ cooldown เอง)
      headers: {
        Accept: "*/*",
      },
    };

    if (this.bearerToken) {
      config.bearerToken = this.bearerToken;
    }

    // ถ้าตั้งค่า OAuth 2.0 ไว้ ให้ใช้ OAuth 2.0 User Context เป็นหลัก (ไม่ใส่ oauth1 ซ้อนเพื่อไม่ให้ XDK สลับไปใช้ OAuth1 ตอน POST)
    if (this.hasOAuth2()) {
      if (this.oauth2AccessToken) {
        config.accessToken = this.oauth2AccessToken;
      }
    } else if (this.hasOAuth1()) {
      config.oauth1 = new OAuth1({
        apiKey: this.consumerKey,
        apiSecret: this.consumerSecret,
        accessToken: this.accessToken,
        accessTokenSecret: this.accessTokenSecret,
      });
    }

    const client = new Client(config);
    client.httpClient = this._createObservedHttpClient();
    return client;
  }

  setOAuth2Tokens({ accessToken, refreshToken }) {
    if (accessToken !== undefined) this.oauth2AccessToken = String(accessToken || "");
    if (refreshToken !== undefined && refreshToken) {
      this.oauth2RefreshToken = String(refreshToken);
    }
    this.xdk = this._createXdkClient();
  }

  getRateLimitSnapshot(bucket = "conversations") {
    return this.lastRateLimits[bucket] || null;
  }

  async refreshOAuth2Token() {
    if (this._refreshPromise) {
      return this._refreshPromise;
    }

    this._refreshPromise = (async () => {
      if (!this.oauth2RefreshToken || !this.clientId) {
        throw new Error("ไม่มี X_OAUTH2_REFRESH_TOKEN หรือ X_CLIENT_ID สำหรับรีเฟรชโทเค็น");
      }

      const headers = {
        "Content-Type": "application/x-www-form-urlencoded",
      };
      const bodyParams = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: this.oauth2RefreshToken,
        client_id: this.clientId,
      });

      if (this.clientSecret) {
        const basic = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString("base64");
        headers.Authorization = `Basic ${basic}`;
      }

      const res = await fetch("https://api.x.com/2/oauth2/token", {
        method: "POST",
        headers,
        body: bodyParams.toString(),
        signal: AbortSignal.timeout(DEFAULT_API_TIMEOUT_MS),
      });

      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }

      if (!res.ok || !data || !data.access_token) {
        throw new Error(`รีเฟรช OAuth 2.0 Token ไม่สำเร็จ (${res.status}): ${text}`);
      }

      this.oauth2AccessToken = data.access_token;
      if (data.refresh_token) {
        this.oauth2RefreshToken = data.refresh_token;
      }
      this.xdk = this._createXdkClient();

      if (typeof this.onTokenRefresh === "function") {
        this.onTokenRefresh({
          accessToken: this.oauth2AccessToken,
          refreshToken: this.oauth2RefreshToken,
        });
      }
      return this.oauth2AccessToken;
    })();

    try {
      return await this._refreshPromise;
    } finally {
      this._refreshPromise = null;
    }
  }

  _makeRateLimitError(message, rateLimit = null) {
    const err = new Error(message);
    err.status = 429;
    err.rateLimited = true;
    err.rateLimit = rateLimit;
    return err;
  }

  _formatApiError(err) {
    if (!(err instanceof ApiError)) return err;
    const data = err.data;
    const detail =
      (data && typeof data === "object" && (data.detail || data.title || data.error)) ||
      err.message;
    const extra =
      data && typeof data === "object" && Array.isArray(data.errors)
        ? ` ${JSON.stringify(data.errors).slice(0, 400)}`
        : "";
    const wrapped = new Error(`X API Error (${err.status}): ${detail}${extra}`);
    wrapped.status = err.status;
    wrapped.body = data;
    wrapped.headers = err.headers;
    return wrapped;
  }

  async _callSdk(bucket, fn, retried = false) {
    if (this.hasOAuth2() && !this.oauth2AccessToken && this.oauth2RefreshToken) {
      await this.refreshOAuth2Token();
    }

    try {
      const data = await fn(this.xdk);
      return {
        rateLimited: false,
        data,
        rateLimit: bucket ? this.lastRateLimits[bucket] || null : null,
      };
    } catch (err) {
      const status = err && typeof err.status === "number" ? err.status : 0;

      if (status === 401 && this.hasOAuth2() && this.oauth2RefreshToken && !retried) {
        await this.refreshOAuth2Token();
        return this._callSdk(bucket, fn, true);
      }

      if (status === 429) {
        const rateLimit = parseRateLimitHeaders(err.headers, err.data || err.message);
        if (bucket) {
          this.lastRateLimits[bucket] = {
            ...rateLimit,
            updatedAt: Date.now(),
          };
        }
        return {
          rateLimited: true,
          status: 429,
          data: null,
          rateLimit,
          raw: typeof err.data === "string" ? err.data : JSON.stringify(err.data || {}),
        };
      }

      throw this._formatApiError(err);
    }
  }

  // ================= Real-time Activity Stream (/2/activity/stream) =================

  /** เปิด X Real-time Activity Stream ผ่าน @xdevplatform/xdk EventDrivenStream */
  async openActivityStream(options = {}) {
    if (!this.bearerToken) {
      throw new Error("ยังไม่ได้ตั้ง X_BEARER_TOKEN สำหรับ X Activity Stream");
    }
    const stream = await this.xdk.stream.activity({
      autoReconnect: false,
      idleTimeoutMs: 65_000,
      ...options,
    });
    // ลบ default error listener ของ XDK ที่ชอบพิมพ์ stack trace ยาวๆ ("Stream error: TypeError: terminated ...")
    // ทุกครั้งที่ Cloudflare/X รีเฟรชซ็อกเก็ต เพื่อให้ฝั่งบอทจัดการและแสดง log แบบกระชับเองจุดเดียว
    if (stream && stream.eventListeners instanceof Map) {
      stream.eventListeners.delete("error");
    }
    return stream;
  }

  // ================= Usage & Credits (/2/usage/credits) =================

  async getUsageCredits() {
    if (!this.bearerToken && !this.hasOAuth2()) {
      throw new Error("ต้องตั้งค่า X_BEARER_TOKEN หรือ OAuth 2.0 Token เพื่อเช็กยอดเครดิต X API");
    }

    const res = await this._callSdk("usage_credits", (sdk) => sdk.usage.getCredits());
    if (res.rateLimited) {
      return { rateLimited: true, rateLimit: res.rateLimit, credits: null };
    }

    const d = (res.data && res.data.data) || {};
    const rawGrants = Array.isArray(d.freeGrants || d.free_grants)
      ? d.freeGrants || d.free_grants
      : [];
    const freeGrants = rawGrants.map((g) => ({
      amount: Number(g && g.amount) || 0,
      expiresAt: (g && (g.expiresAt || g.expires_at)) || null,
    }));

    return {
      rateLimited: false,
      rateLimit: res.rateLimit,
      credits: {
        totalBalance: Number(d.totalBalance ?? d.total_balance ?? 0),
        prepaidBalance: Number(d.prepaidBalance ?? d.prepaid_balance ?? 0),
        freeBalance: Number(d.freeBalance ?? d.free_balance ?? 0),
        freeGrants,
      },
    };
  }

  // ================= Users & Public Keys =================

  async getMe() {
    const res = await this._callSdk("users", (sdk) =>
      sdk.users.getMe({ userFields: ["id", "name", "username"] })
    );
    if (res.rateLimited || !res.data || !res.data.data) return null;
    return normalizeUser(res.data.data);
  }

  async getUserById(userId) {
    const res = await this._callSdk("users", (sdk) =>
      sdk.users.getById(String(userId), {
        userFields: ["name", "username", "profile_image_url"],
      })
    );
    if (res.rateLimited || !res.data || !res.data.data) return null;
    return normalizeUser(res.data.data);
  }

  async getUserPublicKeys(userId, includeJuicebox = false) {
    // ใช้ raw: true เพื่อให้โครงสร้าง JSON ของ juicebox_config ยังคงคีย์ snake_case ตรงตามที่ WASM chat-xdk คาดหวัง
    const res = await this._callSdk("public_keys", async (sdk) => {
      const response = await sdk.users.getPublicKey(String(userId), {
        publicKeyFields: includeJuicebox ? ["juicebox_config"] : [],
        requestOptions: { raw: true },
      });
      const text = await response.text();
      return text ? JSON.parse(text) : {};
    });

    if (res.rateLimited) {
      return { rateLimited: true, rateLimit: res.rateLimit, records: [], raw: null };
    }
    const records = Array.isArray(res.data && res.data.data) ? res.data.data : [];
    return { rateLimited: false, rateLimit: res.rateLimit, records, raw: res.data };
  }

  // ================= X Chat API (Encrypted DMs /2/chat/...) =================

  async getChatConversations(maxResults = 15) {
    const res = await this._callSdk("conversations", (sdk) =>
      sdk.chat.getConversations({
        maxResults: Number(maxResults),
        chatConversationFields: [
          "unread",
          "last_read_event_id",
          "newest_event_id",
          "is_muted",
          "is_archived",
        ],
      })
    );

    if (res.rateLimited) {
      return {
        rateLimited: true,
        conversations: [],
        includes: {},
        rateLimit: res.rateLimit,
        raw: res.raw,
      };
    }

    const rawConvs = Array.isArray(res.data && res.data.data) ? res.data.data : [];
    const conversations = rawConvs.map(normalizeConversation);
    const rawIncludes = (res.data && res.data.includes) || {};
    const includes = {
      ...rawIncludes,
      users: Array.isArray(rawIncludes.users)
        ? rawIncludes.users.map(normalizeUser).filter(Boolean)
        : [],
    };

    return {
      rateLimited: false,
      conversations,
      includes,
      rateLimit: res.rateLimit,
    };
  }

  async getChatConversationEvents(conversationId, maxResults = 25) {
    const convHyphen = String(conversationId).replaceAll(":", "-");
    const res = await this._callSdk("events", (sdk) =>
      sdk.chat.getConversationEvents(convHyphen, {
        maxResults: Number(maxResults),
      })
    );

    if (res.rateLimited) {
      return {
        rateLimited: true,
        events: [],
        keyEvents: [],
        meta: {},
        rateLimit: res.rateLimit,
        raw: res.raw,
      };
    }

    const events = Array.isArray(res.data && res.data.data) ? res.data.data : [];
    const meta = (res.data && res.data.meta) || {};
    const rawKeyEvents = meta.conversationKeyEvents || meta.conversation_key_events;
    const keyEvents = Array.isArray(rawKeyEvents) ? rawKeyEvents : [];

    return {
      rateLimited: false,
      events,
      keyEvents,
      meta,
      rateLimit: res.rateLimit,
    };
  }

  async sendChatMessage(conversationId, payload) {
    const convHyphen = String(conversationId).replaceAll(":", "-");
    const body = {
      messageId: payload.messageId,
      encodedMessageCreateEvent: payload.encodedMessageCreateEvent,
      encodedMessageEventSignature: payload.encodedMessageEventSignature,
    };
    if (payload.xdkVersion) {
      body.xdkVersion = payload.xdkVersion;
    }

    const res = await this._callSdk("send_message", (sdk) =>
      sdk.chat.sendMessage(convHyphen, body)
    );

    if (res.rateLimited) {
      throw this._makeRateLimitError(
        "X API Rate Limit (429) — กรุณารอสักครู่แล้วลองส่งใหม่",
        res.rateLimit
      );
    }

    const data = res.data && res.data.data ? res.data.data : res.data;
    return normalizeSentPayload(data);
  }

  // ================= X Chat Encrypted Media (/2/chat/media/...) =================

  async initializeChatMediaUpload(conversationId, totalBytes) {
    // ตาม official chat-xdk: media upload endpoints ใช้ conversation_id รูปแบบ colon (A:B)
    const convColon = String(conversationId).replaceAll("-", ":");
    const res = await this._callSdk("media_upload", (sdk) =>
      sdk.chat.mediaUploadInitialize({
        conversationId: convColon,
        totalBytes: Number(totalBytes),
      })
    );

    if (res.rateLimited) {
      throw this._makeRateLimitError("X Chat Media Upload Rate Limit (429)", res.rateLimit);
    }

    const payload = (res.data && res.data.data) || res.data || {};
    const sessionId = payload.sessionId || payload.session_id || payload.id;
    const mediaHashKey = payload.mediaHashKey || payload.media_hash_key;
    if (!sessionId || !mediaHashKey) {
      throw new Error(
        `Initialize media upload ไม่คืนค่า session_id/media_hash_key: ${JSON.stringify(res.data)}`
      );
    }

    return {
      sessionId: String(sessionId),
      mediaHashKey: String(mediaHashKey),
      conversationId: String(
        payload.conversationId || payload.conversation_id || convColon
      ).replaceAll("-", ":"),
    };
  }

  async _buildRawAuthHeader(method, fullUrl) {
    if (this.hasOAuth2()) {
      if (!this.oauth2AccessToken && this.oauth2RefreshToken) {
        await this.refreshOAuth2Token();
      }
      return `Bearer ${this.oauth2AccessToken}`;
    }
    if (this.xdk.oauth1 && this.xdk.oauth1.accessToken) {
      return this.xdk.oauth1.buildRequestHeader(method, fullUrl, "");
    }
    throw new Error("ไม่มีข้อมูลยืนยันตัวตน (OAuth 1.0a หรือ OAuth 2.0)");
  }

  async appendChatMediaChunk(
    sessionId,
    { conversationId, mediaHashKey, segmentIndex, chunkBytes }
  ) {
    const convColon = String(conversationId).replaceAll("-", ":");
    const b64 = Buffer.from(chunkBytes).toString("base64");
    const baseUrl = `https://api.x.com/2/chat/media/upload/${encodeURIComponent(sessionId)}/append`;

    const runSdkJson = async (segVal) => {
      const res = await this._callSdk("media_upload", (sdk) =>
        sdk.chat.mediaUploadAppend(String(sessionId), {
          conversationId: convColon,
          mediaHashKey,
          segmentIndex: segVal,
          media: b64,
        })
      );
      if (res.rateLimited) {
        throw this._makeRateLimitError("X Chat Media Append Rate Limit (429)", res.rateLimit);
      }
      return res.data || {};
    };

    const runMultipartFallback = async (segVal) => {
      const attempt = async () => {
        const authHeader = await this._buildRawAuthHeader("POST", baseUrl);
        const form = new FormData();
        form.append("conversation_id", convColon);
        form.append("media_hash_key", mediaHashKey);
        form.append("segment_index", String(segVal));
        form.append(
          "media",
          new Blob([chunkBytes], { type: "application/octet-stream" }),
          "chunk.bin"
        );
        return fetch(baseUrl, {
          method: "POST",
          headers: { Authorization: authHeader },
          body: form,
          signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
        });
      };

      let res = await attempt();
      if (res.status === 401 && this.hasOAuth2() && this.oauth2RefreshToken) {
        await this.refreshOAuth2Token();
        res = await attempt();
      }
      const text = await res.text();
      if (res.status === 429) {
        throw this._makeRateLimitError(
          "X Chat Media Append Rate Limit (429)",
          parseRateLimitHeaders(res.headers, text)
        );
      }
      if (!res.ok) {
        const err = new Error(`multipart_colon(${res.status}): ${text}`);
        err.status = res.status;
        throw err;
      }
      try {
        return text ? JSON.parse(text) : {};
      } catch {
        return {};
      }
    };

    const strategies = [
      { name: "xdk_json_str_colon", run: () => runSdkJson(String(segmentIndex)) },
      { name: "xdk_json_num_colon", run: () => runSdkJson(Number(segmentIndex)) },
      { name: "multipart_colon", run: () => runMultipartFallback(Number(segmentIndex)) },
    ];

    const ordered = this.chatMediaAppendMode
      ? [
          ...strategies.filter((s) => s.name === this.chatMediaAppendMode),
          ...strategies.filter((s) => s.name !== this.chatMediaAppendMode),
        ]
      : strategies;

    const errors = [];
    for (const strat of ordered) {
      try {
        const out = await strat.run();
        if (this.chatMediaAppendMode !== strat.name) {
          this.chatMediaAppendMode = strat.name;
          console.log(`[UTWO-DM] X Chat Media Append สำเร็จ (${strat.name}, conv=${convColon})`);
        }
        return out;
      } catch (err) {
        if (err && (err.status === 429 || err.rateLimited)) {
          throw err;
        }
        errors.push(`${strat.name}(${err.status || "err"}): ${err.message}`);
        if (err.status !== 400 && err.status !== 415 && err.status !== 422) {
          break;
        }
      }
    }

    throw new Error(`Append media chunk failed [${errors.join(" | ")}]`);
  }

  async finalizeChatMediaUpload(
    sessionId,
    { conversationId, mediaHashKey, numParts }
  ) {
    const convColon = String(conversationId).replaceAll("-", ":");
    const res = await this._callSdk("media_upload", (sdk) =>
      sdk.chat.mediaUploadFinalize(String(sessionId), {
        conversationId: convColon,
        mediaHashKey,
        numParts: String(numParts), // docs: numeric string
      })
    );

    if (res.rateLimited) {
      throw this._makeRateLimitError("X Chat Media Finalize Rate Limit (429)", res.rateLimit);
    }
    return res.data;
  }

  async downloadChatMedia(conversationId, mediaHashKey) {
    // ตาม official chat-xdk: download path ใช้รูปแบบ hyphen (A-B)
    const convHyphen = String(conversationId).replaceAll(":", "-");
    const res = await this._callSdk("media_download", (sdk) =>
      sdk.chat.mediaDownload(convHyphen, String(mediaHashKey))
    );

    if (res.rateLimited) {
      throw this._makeRateLimitError("Download chat media Rate Limit (429)", res.rateLimit);
    }
    return new Uint8Array(res.data);
  }

  // ================= Legacy Unencrypted DM Fallback (/2/dm_events) =================

  async getRecentDmEvents(maxResults = 10) {
    const res = await this._callSdk("dm_events", (sdk) =>
      sdk.directMessages.getEvents({
        eventTypes: ["MessageCreate"],
        maxResults: Number(maxResults),
        dmEventFields: [
          "id",
          "text",
          "sender_id",
          "created_at",
          "dm_conversation_id",
          "attachments",
        ],
      })
    );

    if (res.rateLimited) return { rateLimited: true, events: [], rateLimit: res.rateLimit };
    const events = Array.isArray(res.data && res.data.data) ? res.data.data : [];
    return { rateLimited: false, events, rateLimit: res.rateLimit };
  }

  async sendLegacyDmReply(conversationId, text) {
    const res = await this._callSdk("send_message", (sdk) =>
      sdk.directMessages.createByConversationId(String(conversationId), { text })
    );
    if (res.rateLimited) {
      throw this._makeRateLimitError(
        "X API Rate Limit (429) — กรุณารอสักครู่แล้วลองส่งใหม่",
        res.rateLimit
      );
    }
    return res.data && res.data.data ? res.data.data : null;
  }
}

module.exports = { XApiClient, parseRateLimitHeaders };
