const crypto = require("crypto");

function pctEncode(str) {
  return encodeURIComponent(String(str)).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

class XApiClient {
  constructor({ consumerKey, consumerSecret, accessToken, accessTokenSecret }) {
    this.consumerKey = consumerKey;
    this.consumerSecret = consumerSecret;
    this.accessToken = accessToken;
    this.accessTokenSecret = accessTokenSecret;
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

  async request(method, baseUrl, { queryParams = {}, jsonBody = null } = {}) {
    const authHeader = this.buildOAuthHeader(method, baseUrl, queryParams);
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

  /** ดึง DM ล่าสุด */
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

  /** ดึงข้อมูลผู้ใช้ X (ชื่อ, @username, รูปโปรไฟล์) */
  async getUserById(userId) {
    const res = await this.request("GET", `https://api.x.com/2/users/${userId}`, {
      queryParams: {
        "user.fields": "name,username,profile_image_url",
      },
    });
    if (res.rateLimited || !res.data || !res.data.data) return null;
    return res.data.data;
  }

  /** ส่งข้อความตอบกลับเข้าไปในห้องแชท DM เดิมบน X */
  async sendDmReply(conversationId, text) {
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
