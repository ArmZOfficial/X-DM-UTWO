const crypto = require("crypto");

function pctEncode(str) {
  return encodeURIComponent(String(str)).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

class XApiClient {
  constructor({
    consumerKey,
    consumerSecret,
    accessToken,
    accessTokenSecret,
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

    this.oauth2AccessToken = oauth2AccessToken;
    this.oauth2RefreshToken = oauth2RefreshToken;
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.onTokenRefresh = onTokenRefresh;
    this.chatMediaAppendMode = null;
  }

  hasOAuth2() {
    return Boolean(this.oauth2AccessToken || this.oauth2RefreshToken);
  }

  getMyUserId() {
    const firstPart = String(this.accessToken || "").split("-")[0];
    return /^\d+$/.test(firstPart) ? firstPart : "";
  }

  buildOAuthHeader(method, baseUrl, queryParams = {}) {
    const oauthParams = {
      oauth_consumer_key: this.consumerKey,
      oauth_nonce: crypto.randomBytes(16).toString("hex"),
      oauth_signature_method: "HMAC-SHA1",
      oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
      oauth_token: this.accessToken,
      oauth_version: "1.0",
    };

    const allPairs = [];
    for (const [k, v] of Object.entries(queryParams)) {
      allPairs.push([pctEncode(k), pctEncode(v)]);
    }
    for (const [k, v] of Object.entries(oauthParams)) {
      allPairs.push([pctEncode(k), pctEncode(v)]);
    }

    allPairs.sort((a, b) =>
      a[0] === b[0]
        ? a[1] < b[1]
          ? -1
          : a[1] > b[1]
            ? 1
            : 0
        : a[0] < b[0]
          ? -1
          : 1
    );

    const paramString = allPairs.map(([k, v]) => `${k}=${v}`).join("&");
    const baseString = `${method.toUpperCase()}&${pctEncode(baseUrl)}&${pctEncode(paramString)}`;
    const signingKey = `${pctEncode(this.consumerSecret)}&${pctEncode(this.accessTokenSecret)}`;

    oauthParams.oauth_signature = crypto
      .createHmac("sha1", signingKey)
      .update(baseString)
      .digest("base64");

    return (
      "OAuth " +
      Object.keys(oauthParams)
        .sort()
        .map((k) => `${pctEncode(k)}="${pctEncode(oauthParams[k])}"`)
        .join(", ")
    );
  }

  async refreshOAuth2Token() {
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
    if (typeof this.onTokenRefresh === "function") {
      this.onTokenRefresh({
        accessToken: this.oauth2AccessToken,
        refreshToken: this.oauth2RefreshToken,
      });
    }
    return this.oauth2AccessToken;
  }

  async request(method, baseUrl, { queryParams = {}, jsonBody = null, retried = false } = {}) {
    if (this.hasOAuth2() && !this.oauth2AccessToken && this.oauth2RefreshToken) {
      await this.refreshOAuth2Token();
    }

    const authHeader = this.hasOAuth2()
      ? `Bearer ${this.oauth2AccessToken}`
      : this.buildOAuthHeader(method, baseUrl, queryParams);

    const qs = Object.entries(queryParams)
      .map(([k, v]) => `${pctEncode(k)}=${pctEncode(v)}`)
      .join("&");
    const fullUrl = qs ? `${baseUrl}?${qs}` : baseUrl;

    const headers = { Authorization: authHeader };
    const init = { method: method.toUpperCase(), headers };

    if (jsonBody !== null) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(jsonBody);
    }

    const res = await fetch(fullUrl, init);
    const bodyText = await res.text();

    if (res.status === 401 && this.hasOAuth2() && this.oauth2RefreshToken && !retried) {
      await this.refreshOAuth2Token();
      return this.request(method, baseUrl, { queryParams, jsonBody, retried: true });
    }

    if (res.status === 429) {
      return { rateLimited: true, status: 429, data: null, raw: bodyText };
    }

    let parsed = null;
    try {
      parsed = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const detail =
        (parsed && (parsed.detail || parsed.title || parsed.error)) || bodyText;
      const err = new Error(`X API Error (${res.status}): ${detail}`);
      err.status = res.status;
      err.body = parsed || bodyText;
      throw err;
    }

    return { rateLimited: false, status: res.status, data: parsed };
  }

  // ================= Users & Public Keys =================

  async getMe() {
    const res = await this.request("GET", "https://api.x.com/2/users/me", {
      queryParams: { "user.fields": "id,name,username" },
    });
    if (res.rateLimited || !res.data || !res.data.data) return null;
    return res.data.data;
  }

  async getUserById(userId) {
    const res = await this.request("GET", `https://api.x.com/2/users/${userId}`, {
      queryParams: {
        "user.fields": "name,username,profile_image_url",
      },
    });
    if (res.rateLimited || !res.data || !res.data.data) return null;
    return res.data.data;
  }

  async getUserPublicKeys(userId, includeJuicebox = false) {
    const queryParams = {};
    if (includeJuicebox) {
      queryParams["public_key.fields"] = "juicebox_config";
    }
    const res = await this.request(
      "GET",
      `https://api.x.com/2/users/${userId}/public_keys`,
      { queryParams }
    );
    if (res.rateLimited) return { rateLimited: true, records: [], raw: null };
    const records = Array.isArray(res.data && res.data.data) ? res.data.data : [];
    return { rateLimited: false, records, raw: res.data };
  }

  // ================= X Chat API (Encrypted DMs /2/chat/...) =================

  async getChatConversations(maxResults = 15) {
    const res = await this.request("GET", "https://api.x.com/2/chat/conversations", {
      queryParams: {
        max_results: String(maxResults),
        "chat_conversation.fields": "unread,last_read_event_id,newest_event_id,is_muted,is_archived",
      },
    });
    if (res.rateLimited) return { rateLimited: true, conversations: [], includes: {} };
    const conversations = Array.isArray(res.data && res.data.data) ? res.data.data : [];
    const includes = (res.data && res.data.includes) || {};
    return { rateLimited: false, conversations, includes };
  }

  async getChatConversationEvents(conversationId, maxResults = 25) {
    const encodedId = encodeURIComponent(conversationId);
    const res = await this.request(
      "GET",
      `https://api.x.com/2/chat/conversations/${encodedId}/events`,
      {
        queryParams: {
          max_results: String(maxResults),
        },
      }
    );
    if (res.rateLimited) {
      return { rateLimited: true, events: [], keyEvents: [], meta: {} };
    }
    const events = Array.isArray(res.data && res.data.data) ? res.data.data : [];
    const meta = (res.data && res.data.meta) || {};
    const keyEvents = Array.isArray(meta.conversation_key_events)
      ? meta.conversation_key_events
      : [];
    return { rateLimited: false, events, keyEvents, meta };
  }

  async sendChatMessage(conversationId, payload) {
    const encodedId = encodeURIComponent(conversationId);
    const body = {
      message_id: payload.messageId,
      encoded_message_create_event: payload.encodedMessageCreateEvent,
      encoded_message_event_signature: payload.encodedMessageEventSignature,
    };
    const res = await this.request(
      "POST",
      `https://api.x.com/2/chat/conversations/${encodedId}/messages`,
      { jsonBody: body }
    );
    if (res.rateLimited) {
      throw new Error("X API Rate Limit (429) — กรุณารอสักครู่แล้วลองส่งใหม่");
    }
    return res.data && res.data.data ? res.data.data : res.data;
  }

  // ================= X Chat Encrypted Media (/2/chat/media/...) =================

  async initializeChatMediaUpload(conversationId, totalBytes) {
    const body = {
      conversation_id: conversationId,
      total_bytes: Number(totalBytes),
    };

    let res;
    try {
      res = await this.request(
        "POST",
        "https://api.x.com/2/chat/media/upload/initialize",
        { jsonBody: body }
      );
    } catch (err) {
      if (err.status === 404) {
        res = await this.request("POST", "https://api.x.com/2/chat/media/upload", {
          jsonBody: body,
        });
      } else {
        throw err;
      }
    }

    if (res.rateLimited) {
      throw new Error("X Chat Media Upload Rate Limit (429)");
    }
    const payload = (res.data && res.data.data) || res.data || {};
    const sessionId = payload.session_id || payload.id;
    const mediaHashKey = payload.media_hash_key;
    if (!sessionId || !mediaHashKey) {
      throw new Error(
        `Initialize media upload ไม่คืนค่า session_id/media_hash_key: ${JSON.stringify(res.data)}`
      );
    }
    return { sessionId: String(sessionId), mediaHashKey: String(mediaHashKey) };
  }

  async appendChatMediaChunk(
    sessionId,
    { conversationId, mediaHashKey, segmentIndex, chunkBytes }
  ) {
    const baseUrl = `https://api.x.com/2/chat/media/upload/${encodeURIComponent(sessionId)}/append`;
    if (this.hasOAuth2() && !this.oauth2AccessToken && this.oauth2RefreshToken) {
      await this.refreshOAuth2Token();
    }

    const base64Media = Buffer.from(chunkBytes).toString("base64");

    const strategies = [
      {
        name: "json_base64_0based",
        run: async () => {
          const authHeader = this.hasOAuth2()
            ? `Bearer ${this.oauth2AccessToken}`
            : this.buildOAuthHeader("POST", baseUrl, {});
          return fetch(baseUrl, {
            method: "POST",
            headers: {
              Authorization: authHeader,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              conversation_id: conversationId,
              media_hash_key: mediaHashKey,
              segment_index: Number(segmentIndex),
              media: base64Media,
            }),
          });
        },
      },
      {
        name: "json_base64_1based",
        run: async () => {
          const authHeader = this.hasOAuth2()
            ? `Bearer ${this.oauth2AccessToken}`
            : this.buildOAuthHeader("POST", baseUrl, {});
          return fetch(baseUrl, {
            method: "POST",
            headers: {
              Authorization: authHeader,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              conversation_id: conversationId,
              media_hash_key: mediaHashKey,
              segment_index: Number(segmentIndex) + 1,
              media: base64Media,
            }),
          });
        },
      },
      {
        name: "multipart_query_params",
        run: async () => {
          const queryParams = {
            conversation_id: conversationId,
            media_hash_key: mediaHashKey,
            segment_index: String(segmentIndex),
          };
          const authHeader = this.hasOAuth2()
            ? `Bearer ${this.oauth2AccessToken}`
            : this.buildOAuthHeader("POST", baseUrl, queryParams);
          const qs = Object.entries(queryParams)
            .map(([k, v]) => `${pctEncode(k)}=${pctEncode(v)}`)
            .join("&");
          const form = new FormData();
          form.append(
            "media",
            new Blob([chunkBytes], { type: "application/octet-stream" }),
            "chunk.bin"
          );
          return fetch(`${baseUrl}?${qs}`, {
            method: "POST",
            headers: { Authorization: authHeader },
            body: form,
          });
        },
      },
      {
        name: "multipart_part_id",
        run: async () => {
          const authHeader = this.hasOAuth2()
            ? `Bearer ${this.oauth2AccessToken}`
            : this.buildOAuthHeader("POST", baseUrl, {});
          const form = new FormData();
          form.append("conversation_id", conversationId);
          form.append("media_hash_key", mediaHashKey);
          form.append("part_id", String(Number(segmentIndex) + 1));
          form.append(
            "media",
            new Blob([chunkBytes], { type: "application/octet-stream" }),
            "chunk.bin"
          );
          return fetch(baseUrl, {
            method: "POST",
            headers: { Authorization: authHeader },
            body: form,
          });
        },
      },
    ];

    // ถ้าเคยจำ mode ที่ใช้ได้แล้ว ให้ลอง mode นั้นก่อน
    const ordered = this.chatMediaAppendMode
      ? [
          ...strategies.filter((s) => s.name === this.chatMediaAppendMode),
          ...strategies.filter((s) => s.name !== this.chatMediaAppendMode),
        ]
      : strategies;

    const errors = [];
    for (const strat of ordered) {
      const res = await strat.run();
      const text = await res.text();
      if (res.ok) {
        if (this.chatMediaAppendMode !== strat.name) {
          this.chatMediaAppendMode = strat.name;
          console.log(`[UTWO-DM] X Chat Media Append สำเร็จ (${strat.name})`);
        }
        try {
          return text ? JSON.parse(text) : {};
        } catch {
          return {};
        }
      }
      errors.push(`${strat.name}:${res.status}:${text.slice(0, 120)}`);
      if (res.status !== 400 && res.status !== 415 && res.status !== 422) {
        break;
      }
    }

    throw new Error(`Append media chunk failed [${errors.join(" | ")}]`);
  }

  async finalizeChatMediaUpload(
    sessionId,
    { conversationId, mediaHashKey, numParts }
  ) {
    const baseUrl = `https://api.x.com/2/chat/media/upload/${encodeURIComponent(sessionId)}/finalize`;
    const res = await this.request("POST", baseUrl, {
      jsonBody: {
        conversation_id: conversationId,
        media_hash_key: mediaHashKey,
        num_parts: Number(numParts),
      },
    });
    if (res.rateLimited) {
      throw new Error("X Chat Media Finalize Rate Limit (429)");
    }
    return res.data;
  }

  async downloadChatMedia(conversationId, mediaHashKey) {
    const baseUrl = `https://api.x.com/2/chat/media/${encodeURIComponent(conversationId)}/${encodeURIComponent(mediaHashKey)}`;
    if (this.hasOAuth2() && !this.oauth2AccessToken && this.oauth2RefreshToken) {
      await this.refreshOAuth2Token();
    }
    const authHeader = this.hasOAuth2()
      ? `Bearer ${this.oauth2AccessToken}`
      : this.buildOAuthHeader("GET", baseUrl, {});

    const res = await fetch(baseUrl, {
      method: "GET",
      headers: { Authorization: authHeader },
    });
    if (!res.ok) {
      throw new Error(`Download chat media error (${res.status})`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  // ================= Legacy Unencrypted DM Fallback (/2/dm_events) =================

  async getRecentDmEvents(maxResults = 10) {
    const res = await this.request("GET", "https://api.x.com/2/dm_events", {
      queryParams: {
        event_types: "MessageCreate",
        max_results: String(maxResults),
        "dm_event.fields":
          "id,text,sender_id,created_at,dm_conversation_id,attachments",
      },
    });
    if (res.rateLimited) return { rateLimited: true, events: [] };
    const events = Array.isArray(res.data && res.data.data)
      ? res.data.data
      : [];
    return { rateLimited: false, events };
  }

  async sendLegacyDmReply(conversationId, text) {
    const res = await this.request(
      "POST",
      `https://api.x.com/2/dm_conversations/${conversationId}/messages`,
      {
        jsonBody: { text },
      }
    );
    if (res.rateLimited) {
      throw new Error("X API Rate Limit (429) — กรุณารอสักครู่แล้วลองส่งใหม่");
    }
    return res.data && res.data.data ? res.data.data : null;
  }
}

module.exports = { XApiClient };
