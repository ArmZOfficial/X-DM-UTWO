require("dotenv").config();

const http = require("http");
const crypto = require("crypto");
const {
  Client,
  GatewayIntentBits,
  ChannelType,
  PermissionFlagsBits,
  EmbedBuilder,
  Events,
  SlashCommandBuilder,
  MessageFlags,
} = require("discord.js");
const {
  XApiClient,
  parseRateLimitHeaders,
  isTransientXApiError,
  extractErrorCode,
} = require("./xApi");
const { XChatEngine } = require("./xChat");
const { StateStore } = require("./store");
const {
  extractMediaFromDiscordMessage,
  replaceCustomEmojisWithNames,
} = require("./media");

// ================= อ่านและตรวจสอบค่า .env =================
function cleanId(raw) {
  return String(raw || "")
    .replace(/[<@!&>]/g, "")
    .trim();
}

const CONFIG = {
  discordToken: String(process.env.DISCORD_BOT_TOKEN || "").trim(),
  guildId: cleanId(process.env.DISCORD_GUILD_ID),
  categoryId: cleanId(process.env.DISCORD_CATEGORY_ID),
  mentionRoleId: cleanId(process.env.MENTION_ROLE_ID),

  // OAuth 1.0a keys
  xConsumerKey: String(process.env.X_CONSUMER_KEY || "").trim(),
  xConsumerSecret: String(process.env.X_CONSUMER_SECRET || "").trim(),
  xAccessToken: String(process.env.X_ACCESS_TOKEN || "").trim(),
  xAccessTokenSecret: String(process.env.X_ACCESS_TOKEN_SECRET || "").trim(),

  // OAuth 2.0 keys (ทางเลือก ถ้า X Chat API ต้องใช้ OAuth 2.0 User Context)
  xClientId: String(process.env.X_CLIENT_ID || "").trim(),
  xClientSecret: String(process.env.X_CLIENT_SECRET || "").trim(),
  xOAuth2AccessToken: String(process.env.X_OAUTH2_ACCESS_TOKEN || "").trim(),
  xOAuth2RefreshToken: String(process.env.X_OAUTH2_REFRESH_TOKEN || "").trim(),

  // รหัส PIN ของ X Chat สำหรับถอดรหัสอ่านแชทและเข้ารหัสส่งตอบกลับ
  xChatPin: String(process.env.X_CHAT_PIN || "").trim(),

  // App-only Bearer Token สำหรับต่อ X Real-time Activity Stream (/2/activity/stream) เด้งใน ~1 วินาที
  xBearerToken: String(process.env.X_BEARER_TOKEN || "").trim(),

  // ขั้นต่ำ 95 วิ (ค่าเริ่มต้น 100 วิ = ~864 ครั้ง/วัน) เพื่อไม่ชนลิมิต 1,000 ครั้ง/24 ชม. ของ X Chat แม้ตอน Stream หลุด
  pollIntervalSec: Math.max(Number(process.env.POLL_INTERVAL_SEC) || 100, 95),
  // เมื่อ Real-time Stream ออนไลน์อยู่ จะชะลอ Polling เป็นแค่ตัวสำรอง (ลดการกินโควต้า X API ~77%)
  streamFallbackPollSec: Math.max(Number(process.env.STREAM_FALLBACK_POLL_SEC) || 300, 120),
  maxConversations: Math.min(Math.max(Number(process.env.MAX_DM_RESULTS) || 15, 1), 100),
  showSelfRepliesFromX:
    String(process.env.SHOW_SELF_REPLIES_FROM_X || "true").toLowerCase() !== "false",
  webhookPort: Number(process.env.PORT) || 3000,
};

function validateConfig() {
  const missing = [];
  if (!CONFIG.discordToken || CONFIG.discordToken.includes("วาง_")) {
    missing.push("DISCORD_BOT_TOKEN");
  }
  if (!CONFIG.guildId || CONFIG.guildId.includes("วาง_")) {
    missing.push("DISCORD_GUILD_ID");
  }

  const hasOAuth1 =
    CONFIG.xConsumerKey &&
    !CONFIG.xConsumerKey.includes("วาง_") &&
    CONFIG.xConsumerSecret &&
    !CONFIG.xConsumerSecret.includes("วาง_") &&
    CONFIG.xAccessToken &&
    !CONFIG.xAccessToken.includes("วาง_") &&
    CONFIG.xAccessTokenSecret &&
    !CONFIG.xAccessTokenSecret.includes("วาง_");

  const hasOAuth2 = Boolean(CONFIG.xOAuth2AccessToken || CONFIG.xOAuth2RefreshToken);

  if (!hasOAuth1 && !hasOAuth2) {
    missing.push(
      "X_CONSUMER_KEY / X_CONSUMER_SECRET / X_ACCESS_TOKEN / X_ACCESS_TOKEN_SECRET (หรือ X_OAUTH2_ACCESS_TOKEN)"
    );
  }

  if (missing.length > 0) {
    console.error("[UTWO-DM] กรุณาใส่ค่าต่อไปนี้ในตัวแปรระบบ / .env ให้ครบก่อนรันบอท:");
    for (const name of missing) {
      console.error(`   - ${name}`);
    }
    process.exit(1);
  }
}

validateConfig();

const store = new StateStore();
const savedOAuth2 = store.getOAuth2Tokens();

const xApi = new XApiClient({
  consumerKey: CONFIG.xConsumerKey,
  consumerSecret: CONFIG.xConsumerSecret,
  accessToken: CONFIG.xAccessToken,
  accessTokenSecret: CONFIG.xAccessTokenSecret,
  bearerToken: CONFIG.xBearerToken,
  clientId: CONFIG.xClientId,
  clientSecret: CONFIG.xClientSecret,
  oauth2AccessToken:
    (savedOAuth2 && savedOAuth2.accessToken) || CONFIG.xOAuth2AccessToken,
  oauth2RefreshToken:
    (savedOAuth2 && savedOAuth2.refreshToken) || CONFIG.xOAuth2RefreshToken,
  onTokenRefresh: (tokens) => store.setOAuth2Tokens(tokens),
});

let myXUserId = xApi.getMyUserId();
let xChat = null;

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

let isPolling = false;
let pendingInstantPoll = false;
let pendingSyncAfterCooldown = false;
let lastPollAt = null;
let lastPollFinishedAt = 0;
let lastPollStatus = "กำลังเริ่มต้น...";
let lastWebhookAt = null;
let pollTimer = null;
let instantSyncTimer = null;
let webhookServer = null;
let activeGuild = null;
let chatPollCooldownUntil = 0;
let chatEventsCooldownUntil = 0;
let consecutiveRateLimits = 0;
let consecutiveTransientPollErrors = 0;
let lastRateLimitReason = "";
let activeStream = null;
let activeStreamAbort = null;
let streamReconnectTimer = null;
let streamStopped = false;
let streamConnected = false;
let streamReconnectCount = 0;
let lastStreamDisconnectedAt = 0;
let lastReconnectSyncAt = 0;
let isShuttingDown = false;
const pendingOAuthStates = new Map(); // state -> { codeVerifier, redirectUri, createdAt }
const singleConvTimers = new Map(); // convId -> timeout handle
const singleConvInFlight = new Set(); // convId currently syncing

const INSTANT_SYNC_DEBOUNCE_MS = 2_000;
const MIN_INSTANT_SYNC_GAP_MS = 5_000;
const RATE_LIMIT_FALLBACK_STEPS_MS = [
  60 * 1000,
  180 * 1000,
  300 * 1000,
  600 * 1000,
  900 * 1000,
];
const MAX_SINGLE_COOLDOWN_SLEEP_MS = 30 * 60 * 1000;

function formatBangkokTime(ms) {
  return new Date(ms).toLocaleTimeString("th-TH", { timeZone: "Asia/Bangkok" });
}

function formatDurationTh(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec} วิ`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return mins > 0 ? `${hours} ชม. ${mins} นาที` : `${hours} ชม.`;
  }
  return secs > 0 ? `${mins} นาที ${secs} วิ` : `${mins} นาที`;
}

function getEffectivePollIntervalSec() {
  return streamConnected ? CONFIG.streamFallbackPollSec : CONFIG.pollIntervalSec;
}

// ================= ฟังก์ชันช่วยจัดการข้อความและผู้ใช้ =================

function truncate(text, max) {
  const str = String(text || "");
  return str.length > max ? str.slice(0, max - 1) + "…" : str;
}

function sanitizeChannelName(raw) {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return (cleaned || "customer").slice(0, 85);
}

function extractCustomerIdFromConv(conv, fallbackSenderId) {
  if (fallbackSenderId && fallbackSenderId !== myXUserId) {
    return String(fallbackSenderId);
  }
  if (conv && Array.isArray(conv.participants)) {
    for (const p of conv.participants) {
      const uid = typeof p === "string" ? p : p && (p.user_id || p.id);
      if (uid && String(uid) !== myXUserId) return String(uid);
    }
  }
  const convId = typeof conv === "string" ? conv : conv && conv.id;
  const parts = String(convId || "").split(/[-:]/);
  if (parts.length === 2 && myXUserId) {
    const other = parts.find((p) => p !== myXUserId);
    if (other && /^\d+$/.test(other)) return other;
  }
  return fallbackSenderId ? String(fallbackSenderId) : "";
}

async function resolveUser(userId, includesUsers = []) {
  if (!userId) {
    return { id: "", name: "ผู้ใช้ X", username: "", profile_image_url: "" };
  }

  const fromIncludes = (includesUsers || []).find((u) => String(u.id) === String(userId));
  if (fromIncludes) {
    const info = {
      id: String(fromIncludes.id),
      name: fromIncludes.name || fromIncludes.username || `User ${userId}`,
      username: fromIncludes.username || "",
      profile_image_url: fromIncludes.profile_image_url || "",
    };
    store.setCachedUser(userId, info);
    return info;
  }

  const cached = store.getCachedUser(userId);
  if (cached) return cached;

  try {
    const user = await xApi.getUserById(userId);
    if (user) {
      const info = {
        id: String(user.id || userId),
        name: user.name || user.username || `User ${userId}`,
        username: user.username || "",
        profile_image_url: user.profile_image_url || "",
      };
      store.setCachedUser(userId, info);
      return info;
    }
  } catch (err) {
    console.warn(`[UTWO-DM] ดึงข้อมูลผู้ใช้ X (${userId}) ไม่สำเร็จ:`, err.message);
  }

  return { id: String(userId), name: `User ${userId}`, username: "", profile_image_url: "" };
}

function parseConvIdFromTopic(topic) {
  const match = String(topic || "").match(/Conv:\s*([A-Za-z0-9_:-]+)/);
  return match ? match[1] : null;
}

// ================= จัดการหมวดหมู่ ห้องคู่มือ และห้องลูกค้า =================

async function ensureCategory(guild) {
  const targetId = CONFIG.categoryId || store.getCategoryId();
  if (targetId) {
    try {
      const existing = await guild.channels.fetch(targetId);
      if (existing && existing.type === ChannelType.GuildCategory) {
        return existing;
      }
    } catch {
      // หมวดหมู่ถูกลบไปแล้ว จะค้นหาหรือสร้างใหม่ด้านล่าง
    }
  }

  // ค้นหาหมวดหมู่เดิมที่มีอยู่แล้วในเซิร์ฟเวอร์ (กันสร้างซ้ำเวลารีเซ็ต/Redeploy)
  const allChannels = await guild.channels.fetch();
  for (const ch of allChannels.values()) {
    if (
      ch &&
      ch.type === ChannelType.GuildCategory &&
      (ch.name === "「 X-DM 」" || ch.name.toLowerCase().includes("x-dm"))
    ) {
      store.setCategoryId(ch.id);
      console.log(`[UTWO-DM] พบหมวดหมู่เดิมและใช้งานต่อ: ${ch.name} (${ch.id})`);
      return ch;
    }
  }

  const overwrites = [
    {
      id: guild.roles.everyone.id,
      deny: [PermissionFlagsBits.ViewChannel],
    },
    {
      id: client.user.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.AddReactions,
        PermissionFlagsBits.EmbedLinks,
      ],
    },
  ];

  if (CONFIG.mentionRoleId) {
    overwrites.push({
      id: CONFIG.mentionRoleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles,
      ],
    });
  }

  const created = await guild.channels.create({
    name: "「 X-DM 」",
    type: ChannelType.GuildCategory,
    permissionOverwrites: overwrites,
    reason: "หมวดหมู่สำหรับแยกแชทลูกค้า UTWO-DM",
  });

  store.setCategoryId(created.id);
  console.log(`[UTWO-DM] สร้างหมวดหมู่ใหม่แล้ว: ${created.name} (${created.id})`);
  return created;
}

function buildGuideEmbed() {
  const roleText = CONFIG.mentionRoleId
    ? `<@&${CONFIG.mentionRoleId}>`
    : "ทีมงาน";

  return new EmbedBuilder()
    .setColor(0x18181b)
    .setTitle("✦  UTWO-DM  ┃  คู่มือการใช้งาน")
    .setDescription(
      [
        "ระบบแจ้งเตือนและตอบกลับข้อความ X DM แบบแยกห้องลูกค้าอัตโนมัติ",
        "──────────────────",
      ].join("\n")
    )
    .addFields(
      {
        name: "▸ 01  การรับข้อความ",
        value: [
          "› เมื่อลูกค้าทัก DM เข้ามา บอทจะสร้างห้อง `#dm-ชื่อลูกค้า` แยกให้ 1 คนต่อ 1 ห้อง",
          `› แจ้งเตือนพร้อมแท็ก ${roleText} และแนบลิงก์เปิดแชทบน X`,
        ].join("\n"),
      },
      {
        name: "▸ 02  การตอบกลับลูกค้า",
        value: [
          "› **พิมพ์ข้อความในห้องของลูกค้านั้นได้เลย** บอทจะส่งตรงเข้า X DM ของลูกค้าทันที",
          "› ส่งถึงลูกค้าแล้ว บอทจะติดเครื่องหมายยืนยันที่ข้อความนั้น *(หากส่งไม่สำเร็จจะแจ้งเหตุผลใต้ข้อความ)*",
          "› รองรับส่งรูปภาพ, GIF, สติกเกอร์, อิโมจิ และไฟล์แนบเข้ารหัสตรงเข้า X Chat",
        ].join("\n"),
      },
      {
        name: "▸ 03  โน้ตภายในทีม",
        value:
          "› พิมพ์ `//` นำหน้าข้อความ เช่น `// เคสนี้เช็กยอดให้แล้ว` บอทจะไม่ส่งข้อความนี้ไปหาลูกค้า",
      },
      {
        name: "▸ 04  คำสั่งทั้งหมด (พิมพ์ / เพื่อดูเมนูเด้งพร้อมคำอธิบาย หรือใช้ ! ก็ได้)",
        value: [
          "› `/close` หรือ `!close`  —  ลบ/ปิดห้องลูกค้าเมื่อจบเคส *(หากทักมาใหม่ บอทจะเปิดห้องใหม่ให้เอง)*",
          "› `/info` หรือ `!info`  —  ดูข้อมูลลูกค้าและลิงก์เปิดแชทบน X",
          "› `/ping` หรือ `!ping`  —  เช็กสถานะบอท, โควต้า X API และรอบอัปเดตล่าสุด",
          "› `/credit` หรือ `!credit`  —  เช็กยอดเครดิต X API ที่เติมไว้ (USD)",
          "› `/sync` หรือ `!sync`  —  สั่งดึงแชททันที (หากไม่ได้ติดพัก Rate Limit)",
          "› `/help` หรือ `!help`  —  ดูรายการคำสั่งทั้งหมด",
          "› `/guide` หรือ `!guide`  —  ส่งคู่มือนี้ซ้ำอีกครั้ง",
        ].join("\n"),
      },
      {
        name: "▸ 05  ซิงก์ข้อความจากแอป X",
        value:
          "› หากมีทีมงานตอบลูกค้าจากแอปหรือเว็บ X โดยตรง บอทจะดึงข้อความนั้นมาแสดงในห้องลูกค้าด้วย (`↳ ตอบกลับจากแอป X`) เพื่อไม่ให้ตอบซ้ำ",
      }
    )
    .setFooter({
      text: CONFIG.xBearerToken
        ? `UTWO-DM  ·  Real-time Stream + Fallback ทุก ${CONFIG.streamFallbackPollSec} วิ`
        : `UTWO-DM  ·  อัปเดตอัตโนมัติทุก ${CONFIG.pollIntervalSec} วินาที`,
    })
    .setTimestamp();
}

async function syncGuideMessage(guideChannel) {
  try {
    const embed = buildGuideEmbed();
    let guideMsg = null;

    const isGuideMessage = (m) =>
      m &&
      m.author &&
      m.author.id === client.user.id &&
      Array.isArray(m.embeds) &&
      m.embeds.some((e) => String(e.title || "").includes("คู่มือการใช้งาน"));

    if (typeof guideChannel.messages.fetchPins === "function") {
      const pinsRes = await guideChannel.messages.fetchPins().catch(() => null);
      if (pinsRes && Array.isArray(pinsRes.items)) {
        const found = pinsRes.items.find((item) => isGuideMessage(item && item.message));
        if (found) guideMsg = found.message;
      }
    } else if (typeof guideChannel.messages.fetchPinned === "function") {
      const pinned = await guideChannel.messages.fetchPinned().catch(() => null);
      if (pinned) {
        guideMsg = pinned.find((m) => isGuideMessage(m));
      }
    }

    if (!guideMsg) {
      const recent = await guideChannel.messages.fetch({ limit: 15 }).catch(() => null);
      if (recent) {
        guideMsg = recent.find((m) => isGuideMessage(m));
      }
    }

    if (guideMsg) {
      await guideMsg.edit({ embeds: [embed] });
      console.log(`[UTWO-DM] อัปเดตข้อความคู่มือใน #${guideChannel.name} เป็นเวอร์ชันล่าสุดแล้ว`);
    } else {
      const sentMsg = await guideChannel.send({ embeds: [embed] });
      await sentMsg.pin().catch(() => {});
      console.log(`[UTWO-DM] ส่งและปักหมุดคู่มือใหม่ใน #${guideChannel.name} แล้ว`);
    }
  } catch (err) {
    console.warn(`[UTWO-DM] อัปเดตข้อความคู่มือใน #${guideChannel.name} ไม่สำเร็จ:`, err.message);
  }
}

async function ensureGuideChannel(guild, category) {
  const savedId = store.getGuideChannelId();
  if (savedId) {
    try {
      const existing = await guild.channels.fetch(savedId);
      if (existing && existing.type === ChannelType.GuildText) {
        await syncGuideMessage(existing);
        return existing;
      }
    } catch {
      // ห้องคู่มือเดิมถูกลบไปแล้ว จะสร้างใหม่ด้านล่าง
    }
  }

  // เช็กว่ามีห้องคู่มืออยู่ในเซิร์ฟเวอร์แล้วหรือยัง (กันสร้างซ้ำถ้า state.json หายหรือย้ายหมวดหมู่)
  const allChannels = await guild.channels.fetch();
  for (const ch of allChannels.values()) {
    if (
      ch &&
      ch.type === ChannelType.GuildText &&
      (ch.name.includes("คู่มือ-x-dm") ||
        String(ch.topic || "").includes("[X-DM-GUIDE]"))
    ) {
      store.setGuideChannelId(ch.id);
      console.log(`[UTWO-DM] พบห้องคู่มือเดิมและใช้งานต่อ: #${ch.name}`);
      await syncGuideMessage(ch);
      return ch;
    }
  }

  const overwrites = [
    {
      id: guild.roles.everyone.id,
      deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
    },
    {
      id: client.user.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.EmbedLinks,
      ],
    },
  ];

  if (CONFIG.mentionRoleId) {
    overwrites.push({
      id: CONFIG.mentionRoleId,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory],
      deny: [PermissionFlagsBits.SendMessages],
    });
  }

  const guideChannel = await guild.channels.create({
    name: "คู่มือ-x-dm",
    type: ChannelType.GuildText,
    parent: category.id,
    position: 0,
    topic: "UTWO-DM | คู่มือการใช้งานระบบแจ้งเตือนและตอบกลับ X DM [X-DM-GUIDE]",
    permissionOverwrites: overwrites,
    reason: "สร้างห้องคู่มือสอนใช้งานบอท UTWO-DM อัตโนมัติ",
  });

  const sentMsg = await guideChannel.send({ embeds: [buildGuideEmbed()] });
  await sentMsg.pin().catch(() => {});

  store.setGuideChannelId(guideChannel.id);
  console.log(`[UTWO-DM] สร้างห้องคู่มือแล้ว: #${guideChannel.name}`);
  return guideChannel;
}

async function ensureCustomerChannel(guild, convId, customer) {
  const mapping = store.getChannelMappingByConv(convId);
  if (mapping && mapping.channelId) {
    try {
      const ch = await guild.channels.fetch(mapping.channelId);
      if (ch && ch.type === ChannelType.GuildText) {
        return { channel: ch, isNew: false };
      }
    } catch {
      // ห้องเดิมถูกลบไปแล้ว
    }
  }

  const category = await ensureCategory(guild);
  const channelName = `dm-${sanitizeChannelName(customer.username || customer.id || convId)}`;
  const allChannels = await guild.channels.fetch();

  for (const ch of allChannels.values()) {
    if (ch && ch.type === ChannelType.GuildText) {
      const matchesTopic = parseConvIdFromTopic(ch.topic) === convId;
      const matchesNameInCat =
        ch.parentId === category.id && ch.name === channelName;
      if (matchesTopic || matchesNameInCat) {
        store.linkConvChannel(convId, ch.id, customer);
        return { channel: ch, isNew: false };
      }
    }
  }

  const label = customer.username
    ? `${customer.name} (@${customer.username})`
    : customer.name;
  const chatUrl = `https://x.com/messages/${convId}`;

  const newChannel = await guild.channels.create({
    name: channelName,
    type: ChannelType.GuildText,
    parent: category.id,
    topic: `ลูกค้า: ${label} | Conv: ${convId} | ${chatUrl}`,
    reason: `สร้างห้องแชทลูกค้า X DM: ${label}`,
  });

  store.linkConvChannel(convId, newChannel.id, customer);

  const welcomeEmbed = new EmbedBuilder()
    .setColor(0x18181b)
    .setTitle(`◈  ลูกค้า : ${truncate(label, 200)}`)
    .setURL(chatUrl)
    .setDescription(
      [
        `› **ตอบลูกค้า**  —  พิมพ์ข้อความในห้องนี้เพื่อส่งเข้า X DM ทันที`,
        `› **คุยกันเองในทีม**  —  ใส่ \`//\` นำหน้า เช่น \`// เดี๋ยวคนนี้ผมดูแลเอง\``,
        `› **ปิดห้อง**  —  พิมพ์ \`/close\` หรือ \`!close\` *(หากทักมาใหม่ บอทจะเปิดห้องใหม่ให้เอง)*`,
        `› **ดูข้อมูลแชท**  —  พิมพ์ \`/info\` หรือ \`!info\``,
      ].join("\n")
    )
    .setFooter({ text: `UTWO-DM  ·  Conv ${convId}` });

  if (customer.profile_image_url) {
    welcomeEmbed.setThumbnail(customer.profile_image_url);
  }

  await newChannel.send({ embeds: [welcomeEmbed] });
  console.log(`[UTWO-DM] สร้างห้องใหม่ #${newChannel.name} สำหรับ ${label}`);
  return { channel: newChannel, isNew: true };
}

// ================= ส่งข้อความเข้าห้องลูกค้าใน Discord =================

async function dispatchIncomingMessage(guild, { conv, msg, includesUsers = [] }) {
  const convId = msg.conversationId || (conv && conv.id);
  const isSelf = Boolean(myXUserId && msg.senderId && String(msg.senderId) === myXUserId);
  const discordFiles = Array.isArray(msg.files)
    ? msg.files.map((f) => ({ attachment: f.bytes, name: f.filename }))
    : [];

  if (isSelf) {
    if (CONFIG.showSelfRepliesFromX && convId) {
      const mapping = store.getChannelMappingByConv(convId);
      if (mapping && mapping.channelId) {
        try {
          const ch = await guild.channels.fetch(mapping.channelId);
          if (ch && ch.type === ChannelType.GuildText) {
            const selfEmbed = new EmbedBuilder()
              .setColor(0x3f3f46)
              .setAuthor({ name: "↳ ตอบกลับจากแอป X" })
              .setDescription(
                truncate(
                  msg.text || (discordFiles.length > 0 ? "↳ ส่งรูปภาพหรือ GIF" : "↳ ส่งรูปภาพหรือไฟล์แนบ"),
                  3500
                )
              )
              .setFooter({ text: "UTWO-DM" })
              .setTimestamp(msg.createdAt ? new Date(msg.createdAt) : new Date());
            try {
              await ch.send({
                embeds: [selfEmbed],
                ...(discordFiles.length > 0 ? { files: discordFiles } : {}),
              });
            } catch (sendErr) {
              if (discordFiles.length > 0) {
                selfEmbed.setDescription(
                  truncate(
                    `${msg.text ? `${msg.text}\n\n` : ""}↳ แนบไฟล์ลง Discord ไม่สำเร็จ (${sendErr.message}) — เปิดดูบน X`,
                    3500
                  )
                );
                await ch.send({ embeds: [selfEmbed] });
              } else {
                throw sendErr;
              }
            }
          }
        } catch (err) {
          console.warn("[UTWO-DM] ส่งประวัติการตอบจากแอป X ไม่สำเร็จ:", err.message);
        }
      }
    }
    return;
  }

  const customerId = extractCustomerIdFromConv(conv || convId, msg.senderId);
  const customer = await resolveUser(customerId, includesUsers);
  const { channel } = await ensureCustomerChannel(guild, convId, customer);

  const senderLabel = customer.username
    ? `${customer.name} (@${customer.username})`
    : customer.name;
  const chatUrl = `https://x.com/messages/${convId}`;

  let text = String(msg.text || "").trim();
  if (msg.hasAttachments && discordFiles.length === 0) {
    text = text
      ? `${text}\n\n↳ มีรูปภาพหรือไฟล์แนบ — กดหัวข้อเพื่อเปิดดูบน X`
      : "↳ ลูกค้าส่งรูปภาพหรือไฟล์แนบ — กดหัวข้อเพื่อเปิดดูบน X";
  }
  if (!text && discordFiles.length > 0) {
    text = "↳ ส่งไฟล์แนบ";
  }
  if (!text) text = "(ไม่มีข้อความ)";

  const dmEmbed = new EmbedBuilder()
    .setColor(msg.kind === "reaction" ? 0x3f3f46 : 0x18181b)
    .setAuthor({
      name: senderLabel,
      iconURL: customer.profile_image_url || undefined,
      url: customer.username ? `https://x.com/${customer.username}` : chatUrl,
    })
    .setTitle(msg.kind === "reaction" ? "▸ รีแอคชันจากลูกค้า" : "▸ ข้อความใหม่")
    .setURL(chatUrl)
    .setDescription(truncate(text, 3800))
    .setTimestamp(msg.createdAt ? new Date(msg.createdAt) : new Date())
    .setFooter({ text: "UTWO-DM  ·  พิมพ์ตอบได้เลย  |  ใส่ // เพื่อคุยกันเอง" });

  const messagePayload = {
    embeds: [dmEmbed],
    ...(discordFiles.length > 0 ? { files: discordFiles } : {}),
    allowedMentions: {
      parse: [],
      roles:
        msg.kind !== "reaction" && CONFIG.mentionRoleId
          ? [CONFIG.mentionRoleId]
          : [],
    },
  };
  if (msg.kind !== "reaction" && CONFIG.mentionRoleId) {
    messagePayload.content = `<@&${CONFIG.mentionRoleId}>`;
  }

  try {
    await channel.send(messagePayload);
  } catch (sendErr) {
    if (discordFiles.length > 0) {
      console.warn(
        `[UTWO-DM] แนบไฟล์ลง Discord ไม่สำเร็จ (${sendErr.message}) — ส่งเฉพาะข้อความแทน`
      );
      dmEmbed.setDescription(
        truncate(`${text}\n\n↳ แนบไฟล์ลง Discord ไม่สำเร็จ — กดหัวข้อเพื่อเปิดดูบน X`, 3800)
      );
      const fallbackPayload = { ...messagePayload };
      delete fallbackPayload.files;
      await channel.send(fallbackPayload);
    } else {
      throw sendErr;
    }
  }
}

// ================= ดึงแชทจาก X Chat API (/2/chat/...) =================

function applyChatRateLimitCooldown(rateLimit, contextLabel = "conversations") {
  consecutiveRateLimits += 1;
  const isEventsBucket = String(contextLabel).startsWith("events");

  let waitMs;
  if (rateLimit && rateLimit.waitMs && rateLimit.waitMs > 0) {
    waitMs = Math.min(Math.max(rateLimit.waitMs, 30_000), MAX_SINGLE_COOLDOWN_SLEEP_MS);
  } else {
    const stepIdx = Math.min(
      consecutiveRateLimits - 1,
      RATE_LIMIT_FALLBACK_STEPS_MS.length - 1
    );
    waitMs = RATE_LIMIT_FALLBACK_STEPS_MS[stepIdx];
  }

  const untilMs = Date.now() + waitMs;
  if (isEventsBucket) {
    chatEventsCooldownUntil = Math.max(chatEventsCooldownUntil, untilMs);
  } else {
    chatPollCooldownUntil = Math.max(chatPollCooldownUntil, untilMs);
  }

  const activeUntil = isEventsBucket ? chatEventsCooldownUntil : chatPollCooldownUntil;
  const resumeStr = formatBangkokTime(activeUntil);
  const waitSec = Math.ceil((activeUntil - Date.now()) / 1000);
  lastRateLimitReason = (rateLimit && rateLimit.detail) || "Too Many Requests";
  if (!isEventsBucket) {
    const scopeTag =
      rateLimit && rateLimit.limitScope && rateLimit.limitScope !== "15m"
        ? ` [${rateLimit.limitScope}]`
        : "";
    lastPollStatus = `Rate Limit (429)${scopeTag} — พักถึง ${resumeStr}`;
  }

  const resetNote =
    rateLimit && rateLimit.resetAtMs && rateLimit.resetAtMs > activeUntil + 5000
      ? ` (X รีเซ็ตจริง ${new Date(rateLimit.resetAtMs).toLocaleString("th-TH", { timeZone: "Asia/Bangkok" })})`
      : "";
  const bucketNote =
    rateLimit && rateLimit.bucketSummary ? ` [${rateLimit.bucketSummary}]` : "";
  const detailNote = lastRateLimitReason ? ` | ${lastRateLimitReason}` : "";

  console.warn(
    `[UTWO-DM] โดน X Chat API Rate Limit (429) [${contextLabel}]${bucketNote} — พักถึง ${resumeStr} (อีก ${waitSec} วิ)${resetNote}${detailNote}`
  );
}

function scheduleNextPoll(delayOverrideMs = null) {
  if (isShuttingDown || !activeGuild) return;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }

  const now = Date.now();
  const cooldownRemainMs = Math.max(0, chatPollCooldownUntil - now);
  const baseMs =
    delayOverrideMs !== null ? delayOverrideMs : getEffectivePollIntervalSec() * 1000;
  const delayMs = Math.max(baseMs, cooldownRemainMs, 1000);

  pollTimer = setTimeout(() => {
    pollTimer = null;
    pollXChat(activeGuild);
  }, delayMs);
}

async function pollXChat(guild) {
  if (isShuttingDown || isPolling || !guild) return;

  if (Date.now() < chatPollCooldownUntil) {
    scheduleNextPoll();
    return;
  }

  isPolling = true;
  let nextPollDelayOverrideMs = null;
  if (instantSyncTimer) {
    clearTimeout(instantSyncTimer);
    instantSyncTimer = null;
  }

  try {
    const { rateLimited, rateLimit, conversations, includes } =
      await xApi.getChatConversations(CONFIG.maxConversations);
    lastPollAt = new Date();

    if (rateLimited) {
      applyChatRateLimitCooldown(rateLimit, "conversations");
      return;
    }

    consecutiveRateLimits = 0;
    consecutiveTransientPollErrors = 0;
    lastRateLimitReason = "";

    // ถ้าโควต้า X API เหลือ <= 1 ครั้ง ให้พักรอถึงเวลารีเซ็ตล่วงหน้า จะได้ไม่ชน 429
    if (
      rateLimit &&
      rateLimit.remaining !== null &&
      rateLimit.remaining <= 1 &&
      rateLimit.resetAtMs &&
      rateLimit.resetAtMs > Date.now()
    ) {
      const proactiveUntil = Math.min(
        rateLimit.resetAtMs + 3000,
        Date.now() + MAX_SINGLE_COOLDOWN_SLEEP_MS
      );
      if (proactiveUntil > chatPollCooldownUntil) {
        chatPollCooldownUntil = proactiveUntil;
        console.log(
          `[UTWO-DM] โควต้า X Chat API ใกล้หมด (เหลือ ${rateLimit.remaining}/${rateLimit.limit || "?"}) — ชะลอรอบถัดไปถึง ${formatBangkokTime(proactiveUntil)}`
        );
      }
    }

    const includesUsers = Array.isArray(includes && includes.users) ? includes.users : [];
    lastPollStatus = `X Chat ปกติ (${conversations.length} ห้อง)`;

    // รันครั้งแรก: บันทึก newest_event_id ของทุกห้องแชทที่มีอยู่แล้ว จะได้ไม่ส่งของเก่ารัว ๆ
    if (!store.isInitialized()) {
      const pairs = conversations
        .filter((c) => c && c.id)
        .map((c) => [c.id, c.newest_event_id || c.updated_at || "init"]);
      store.setManyConvNewestEvents(pairs);
      store.setInitialized();
      console.log(
        `[UTWO-DM] เริ่มต้นระบบ X Chat สำเร็จ (พบ ${conversations.length} ห้องแชทเดิมในกล่องข้อความ)`
      );
      return;
    }

    // หาเฉพาะห้องแชทที่มี newest_event_id เปลี่ยน (ประหยัดเครดิต ไม่ดึง events ของห้องที่ไม่มีข้อความใหม่)
    const updatedConvs = conversations.filter((c) => {
      if (!c || !c.id) return false;
      const latestMarker = String(c.newest_event_id || c.updated_at || "");
      if (!latestMarker) return false;
      return store.getConvNewestEvent(c.id) !== latestMarker;
    });

    if (updatedConvs.length === 0) return;

    console.log(`[UTWO-DM] พบห้อง X Chat ที่อัปเดต ${updatedConvs.length} ห้อง`);

    for (const conv of updatedConvs) {
      const latestMarker = String(conv.newest_event_id || conv.updated_at || "");

      // กรณีปลดล็อก X Chat ด้วย PIN แล้ว → ดึงและถอดรหัสข้อความทั้งหมดในห้องนั้น
      if (xChat && xChat.isReady()) {
        const prevMarker = store.getConvNewestEvent(conv.id);
        const prevBig = prevMarker && /^\d+$/.test(prevMarker) ? BigInt(prevMarker) : null;

        // ดาวน์โหลดและถอดรหัสไฟล์แนบเฉพาะข้อความใหม่ที่ยังไม่เคยส่งเข้า Discord เท่านั้น
        const shouldDownloadMedia = ({ id, sequenceId, senderId }) => {
          if (store.hasProcessed(id) || (sequenceId && store.hasProcessed(sequenceId))) {
            return false;
          }
          if (
            !CONFIG.showSelfRepliesFromX &&
            myXUserId &&
            senderId &&
            String(senderId) === myXUserId
          ) {
            return false;
          }
          if (prevBig !== null) {
            const candidate = /^\d+$/.test(sequenceId)
              ? sequenceId
              : /^\d+$/.test(id)
                ? id
                : null;
            if (candidate && BigInt(candidate) <= prevBig) {
              return false;
            }
          }
          return true;
        };

        const { rateLimited: evLimited, rateLimit: evRateLimit, messages } =
          await xChat.fetchAndDecryptConversation(conv.id, 25, { shouldDownloadMedia });

        if (evLimited) {
          applyChatRateLimitCooldown(evRateLimit, `events:${conv.id}`);
          break;
        }

        let unseen = messages.filter(
          (m) => !store.hasProcessed(m.id) && !store.hasProcessed(m.sequenceId)
        );

        // กรองเอาเฉพาะข้อความที่ใหม่กว่า prevMarker จริงๆ (ไม่ดึงประวัติเก่าก่อนเปิดบอทมาด้วย)
        if (prevMarker) {
          const markerIdx = unseen.findIndex(
            (m) => m.id === prevMarker || m.sequenceId === prevMarker
          );
          if (markerIdx >= 0) {
            unseen = unseen.slice(markerIdx + 1);
          } else if (prevBig !== null) {
            unseen = unseen.filter((m) => {
              const candidate = /^\d+$/.test(m.sequenceId)
                ? m.sequenceId
                : /^\d+$/.test(m.id)
                  ? m.id
                  : null;
              return candidate ? BigInt(candidate) > prevBig : true;
            });
          }
        }

        // ถ้าเป็นห้องใหม่ที่เพิ่งโผล่มาครั้งแรก ส่งเฉพาะข้อความล่าสุดไม่เกิน 1-2 ข้อความ
        const toSend = !prevMarker && unseen.length > 2 ? unseen.slice(-2) : unseen;

        for (const msg of toSend) {
          await dispatchIncomingMessage(guild, { conv, msg, includesUsers });
        }

        // บันทึกข้อความทั้งหมด + newest_event_id ในครั้งเดียว (ลดการเขียนดิสก์ซ้ำซ้อน)
        const allIds = [];
        for (const msg of messages) {
          if (msg.id) allIds.push(msg.id);
          if (msg.sequenceId) allIds.push(msg.sequenceId);
        }
        store.markProcessedBatchAndNewest(conv.id, latestMarker, allIds);
      } else {
        // กรณียังไม่ได้ใส่ X_CHAT_PIN → แจ้งเตือนว่ามีข้อความใหม่พร้อมลิงก์เปิดแชทบน X
        const fallbackMsg = {
          id: latestMarker,
          conversationId: conv.id,
          senderId: extractCustomerIdFromConv(conv, ""),
          text: "มีข้อความใหม่เข้าใน X Chat *(ใส่ตัวแปร `X_CHAT_PIN` บนโฮสต์เพื่อถอดรหัสอ่านเนื้อหาและพิมพ์ตอบกลับจาก Discord)*",
          hasAttachments: false,
          createdAt: conv.updated_at || new Date().toISOString(),
        };
        await dispatchIncomingMessage(guild, { conv, msg: fallbackMsg, includesUsers });
        store.setConvNewestEvent(conv.id, latestMarker);
      }
    }
  } catch (err) {
    if (err && err.status === 402) {
      chatPollCooldownUntil = Date.now() + 10 * 60 * 1000;
      const resumeStr = formatBangkokTime(chatPollCooldownUntil);
      lastPollStatus = `เครดิต X หมด (402) — พักถึง ${resumeStr}`;
      console.error(
        `[UTWO-DM] เครดิต X API หมด (402 Payment Required) — พักการดึงแชทถึง ${resumeStr} กรุณาเติมเครดิตที่ https://console.x.com`
      );
    } else if (isTransientXApiError(err)) {
      consecutiveTransientPollErrors += 1;
      const effectivePollMs = getEffectivePollIntervalSec() * 1000;
      const retryDelayMs = Math.min(
        15_000 * Math.pow(2, consecutiveTransientPollErrors - 1),
        effectivePollMs
      );
      nextPollDelayOverrideMs = retryDelayMs;
      const waitSec = Math.ceil(retryDelayMs / 1000);
      lastPollStatus = `X API ขัดข้องชั่วคราว (${err.status || "timeout"}) — ลองใหม่ใน ${waitSec} วิ`;
      console.warn(
        `[UTWO-DM] เช็ก X Chat ไม่สำเร็จชั่วคราว (${err.message}) — ลองใหม่ใน ${waitSec} วิ`
      );
    } else {
      lastPollStatus = `Error: ${err.message}`;
      console.error("[UTWO-DM] เกิดข้อผิดพลาดตอนเช็ก X Chat:", err.message);
    }
  } finally {
    isPolling = false;
    lastPollFinishedAt = Date.now();

    if (!isShuttingDown && activeGuild) {
      if ((pendingInstantPoll || pendingSyncAfterCooldown) && Date.now() >= chatPollCooldownUntil) {
        pendingInstantPoll = false;
        pendingSyncAfterCooldown = false;
        scheduleNextPoll(INSTANT_SYNC_DEBOUNCE_MS);
      } else {
        scheduleNextPoll(nextPollDelayOverrideMs);
      }
    }
  }
}

/** สั่งดึงแชททันทีแบบรวมชุด (Debounce) เมื่อ Stream/Webhook ยิงเข้ามา เพื่อกันชน Rate Limit */
function triggerInstantSync(reason = "webhook") {
  if (!activeGuild || isShuttingDown) return;

  const now = Date.now();
  if (now < chatPollCooldownUntil) {
    pendingSyncAfterCooldown = true;
    scheduleNextPoll();
    return;
  }

  if (isPolling) {
    pendingInstantPoll = true;
    return;
  }

  const gapRemainMs = Math.max(0, MIN_INSTANT_SYNC_GAP_MS - (now - lastPollFinishedAt));
  const waitMs = Math.max(INSTANT_SYNC_DEBOUNCE_MS, gapRemainMs);

  const alreadyQueued = Boolean(instantSyncTimer);
  if (instantSyncTimer) clearTimeout(instantSyncTimer);

  if (!alreadyQueued) {
    console.log(
      `[UTWO-DM] รับสัญญาณเรียลไทม์ (${reason}) — กำลังดึงแชทใน ${(waitMs / 1000).toFixed(1)} วินาที`
    );
  }

  instantSyncTimer = setTimeout(() => {
    instantSyncTimer = null;
    pollXChat(activeGuild);
  }, waitMs);
}

// ================= X Webhook HTTP Server (/x-webhook) =================

function verifyXWebhookSignature(rawBody, signatureHeader) {
  if (!CONFIG.xConsumerSecret || !signatureHeader) return false;
  const expected =
    "sha256=" +
    crypto
      .createHmac("sha256", CONFIG.xConsumerSecret)
      .update(rawBody)
      .digest("base64");

  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(String(signatureHeader), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function startWebhookServer() {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    // Health check
    if (req.method === "GET" && (reqUrl.pathname === "/" || reqUrl.pathname === "/health")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          bot: "UTWO-DM",
          webhook: "/x-webhook",
          oauth: "/oauth/start",
          streamConnected,
          streamReconnectCount,
          effectivePollSec: getEffectivePollIntervalSec(),
          rateLimitedUntil:
            Date.now() < chatPollCooldownUntil
              ? new Date(chatPollCooldownUntil).toISOString()
              : null,
          lastPollStatus,
          lastPollAt,
          lastWebhookAt,
        })
      );
      return;
    }

    // OAuth 2.0 Start (กดเปิดครั้งเดียวเพื่ออนุญาต scope dm.read สำหรับ X Webhook Subscription)
    if (req.method === "GET" && reqUrl.pathname === "/oauth/start") {
      if (!CONFIG.xClientId) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>ยังไม่ได้ใส่ X_CLIENT_ID ในตัวแปรระบบบน MinNu.Cloud</h3>");
        return;
      }

      const proto = req.headers["x-forwarded-proto"] || "https";
      const host = req.headers["x-forwarded-host"] || req.headers.host;
      const redirectUri =
        process.env.X_OAUTH2_REDIRECT_URI || `${proto}://${host}/oauth/callback`;

      const state = crypto.randomBytes(16).toString("hex");
      const codeVerifier = crypto.randomBytes(32).toString("base64url");
      const codeChallenge = crypto
        .createHash("sha256")
        .update(codeVerifier)
        .digest("base64url");

      // ล้าง OAuth state ที่หมดอายุเกิน 10 นาที กันหน่วยความจำสะสม
      const now = Date.now();
      for (const [k, v] of pendingOAuthStates.entries()) {
        if (!v || now - v.createdAt > 10 * 60 * 1000) {
          pendingOAuthStates.delete(k);
        }
      }

      pendingOAuthStates.set(state, {
        codeVerifier,
        redirectUri,
        createdAt: now,
      });

      const params = new URLSearchParams({
        response_type: "code",
        client_id: CONFIG.xClientId,
        redirect_uri: redirectUri,
        scope: "dm.read dm.write users.read tweet.read offline.access",
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      });

      const authUrl = `https://x.com/i/oauth2/authorize?${params.toString()}`;
      res.writeHead(302, { Location: authUrl });
      res.end();
      return;
    }

    // OAuth 2.0 Callback
    if (req.method === "GET" && reqUrl.pathname === "/oauth/callback") {
      const code = reqUrl.searchParams.get("code");
      const state = reqUrl.searchParams.get("state");
      const errParam = reqUrl.searchParams.get("error");

      if (errParam) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<h3>ยกเลิกหรือเกิดข้อผิดพลาดจาก X: ${errParam}</h3>`);
        return;
      }

      const saved = state ? pendingOAuthStates.get(state) : null;
      if (!code || !saved) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>Session หมดอายุหรือไม่ถูกต้อง กรุณาเปิด /oauth/start ใหม่อีกครั้ง</h3>");
        return;
      }
      pendingOAuthStates.delete(state);

      (async () => {
        try {
          const headers = {
            "Content-Type": "application/x-www-form-urlencoded",
          };
          if (CONFIG.xClientSecret) {
            const basic = Buffer.from(
              `${CONFIG.xClientId}:${CONFIG.xClientSecret}`
            ).toString("base64");
            headers.Authorization = `Basic ${basic}`;
          }

          const body = new URLSearchParams({
            code,
            grant_type: "authorization_code",
            client_id: CONFIG.xClientId,
            redirect_uri: saved.redirectUri,
            code_verifier: saved.codeVerifier,
          });

          const tokenRes = await fetch("https://api.x.com/2/oauth2/token", {
            method: "POST",
            headers,
            body: body.toString(),
            signal: AbortSignal.timeout(25_000),
          });
          const tokenText = await tokenRes.text();
          let tokenData = null;
          try {
            tokenData = JSON.parse(tokenText);
          } catch {
            tokenData = null;
          }

          if (!tokenRes.ok || !tokenData || !tokenData.access_token) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(`<h3>แลก Token ไม่สำเร็จ (${tokenRes.status})</h3><pre>${tokenText}</pre>`);
            return;
          }

          const newTokens = {
            accessToken: tokenData.access_token,
            refreshToken: tokenData.refresh_token || "",
          };
          store.setOAuth2Tokens(newTokens);
          xApi.setOAuth2Tokens(newTokens);
          console.log("[UTWO-DM] ยืนยันสิทธิ์ OAuth 2.0 (dm.read) สำเร็จแล้ว!");

          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            "<h2>ยืนยันสิทธิ์ OAuth 2.0 (dm.read) สำเร็จแล้ว!</h2><p>ปิดหน้านี้แล้วกลับไปกด <b>Create</b> ในหน้า Event subscriptions บน console.x.com ได้เลยครับ</p>"
          );
        } catch (err) {
          res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<h3>เกิดข้อผิดพลาด</h3><pre>${err.message}</pre>`);
        }
      })();
      return;
    }

    // X Webhook CRC Challenge (GET /x-webhook?crc_token=...)
    if (req.method === "GET" && reqUrl.pathname === "/x-webhook") {
      const crcToken = reqUrl.searchParams.get("crc_token");
      if (!crcToken) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing crc_token" }));
        return;
      }
      if (!CONFIG.xConsumerSecret) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing X_CONSUMER_SECRET" }));
        return;
      }

      const hmac = crypto
        .createHmac("sha256", CONFIG.xConsumerSecret)
        .update(crcToken)
        .digest("base64");

      console.log("[UTWO-DM] ตอบรับ X Webhook CRC Challenge สำเร็จ");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ response_token: `sha256=${hmac}` }));
      return;
    }

    // X Webhook Inbound Events (POST /x-webhook)
    if (req.method === "POST" && reqUrl.pathname === "/x-webhook") {
      const chunks = [];
      let total = 0;
      req.on("data", (chunk) => {
        total += chunk.length;
        if (total <= 2 * 1024 * 1024) chunks.push(chunk);
      });
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks);
        const sig =
          req.headers["x-twitter-webhooks-signature"] ||
          req.headers["x-x-webhooks-signature"];

        if (CONFIG.xConsumerSecret && (!sig || !verifyXWebhookSignature(rawBody, sig))) {
          console.warn("[UTWO-DM] ปฏิเสธ Webhook ที่ไม่มีลายเซ็นหรือลายเซ็นไม่ถูกต้อง");
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid signature" }));
          return;
        }

        // ตอบ 200 OK ให้ X ทันทีเพื่อไม่ให้ timeout
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));

        lastWebhookAt = new Date();
        let parsed = null;
        try {
          parsed = JSON.parse(rawBody.toString("utf8") || "{}");
        } catch {
          parsed = null;
        }

        if (parsed && typeof parsed === "object") {
          void handleRealtimeSignal("webhook", parsed);
        } else {
          triggerInstantSync("webhook:x_event");
        }
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  server.listen(CONFIG.webhookPort, "0.0.0.0", () => {
    console.log(
      `[UTWO-DM] เปิด X Webhook Server แล้วที่พอร์ต ${CONFIG.webhookPort} (path: /x-webhook)`
    );
  });

  server.on("error", (err) => {
    console.error("[UTWO-DM] เปิด Webhook Server ไม่สำเร็จ:", err.message);
  });

  return server;
}

// ================= ประมวลผลสัญญาณเรียลไทม์ (Stream / Webhook) แบบประหยัดโควต้าสูงสุด =================

function extractRealtimePayload(raw) {
  if (!raw || typeof raw !== "object") return null;

  // กรองเฟรมสถานะภายในของ XDK EventDrivenStream เช่น { message: "Stream connected" }
  if (
    raw.message === "Stream connected" &&
    !raw.data &&
    !raw.payload &&
    !raw.event_type &&
    !raw.eventType
  ) {
    return { ignore: true };
  }

  // เฟรมแจ้งเตือน error/disconnect จาก X Server
  if (Array.isArray(raw.errors) && raw.errors.length > 0) {
    return { errors: raw.errors };
  }

  const data = raw.data && typeof raw.data === "object" ? raw.data : raw;
  const payload =
    (data.payload && typeof data.payload === "object" && data.payload) ||
    (raw.payload && typeof raw.payload === "object" && raw.payload) ||
    data;

  const eventType = String(
    data.event_type ||
      data.eventType ||
      raw.event_type ||
      raw.eventType ||
      data.type ||
      raw.type ||
      "chat.received"
  );

  const rawConvId =
    payload.conversation_id ||
    payload.conversationId ||
    data.conversation_id ||
    data.conversationId ||
    raw.conversation_id ||
    raw.conversationId ||
    "";
  const conversationId = rawConvId ? String(rawConvId).replaceAll(":", "-") : "";

  const encodedEvents = [];
  const pushIfEncoded = (val) => {
    if (!val) return;
    if (typeof val === "string" && val.trim()) {
      encodedEvents.push(val.trim());
    } else if (typeof val === "object") {
      const b64 = val.encoded_event || val.encodedEvent || val.event_b64 || val.eventB64;
      if (b64) encodedEvents.push(String(b64));
    }
  };

  const keyEvents = [];
  const pushKeyEvent = (val) => {
    if (!val) return;
    if (Array.isArray(val)) {
      for (const item of val) pushKeyEvent(item);
    } else if (typeof val === "string" && val.trim()) {
      keyEvents.push(val.trim());
    } else if (typeof val === "object") {
      const b64 = val.encoded_event || val.encodedEvent || val.event_b64 || val.eventB64;
      if (b64) keyEvents.push(String(b64));
    }
  };

  pushKeyEvent(
    payload.conversation_key_change_event ||
      payload.conversationKeyChangeEvent ||
      payload.conversation_key_events ||
      payload.conversationKeyEvents
  );
  pushIfEncoded(payload.encoded_event || payload.encodedEvent || payload.event_b64 || payload.eventB64);
  if (Array.isArray(payload.events)) {
    for (const ev of payload.events) pushIfEncoded(ev);
  }
  if (encodedEvents.length === 0) {
    pushIfEncoded(data.encoded_event || data.encodedEvent || raw.encoded_event || raw.encodedEvent);
  }

  return {
    ignore: false,
    errors: null,
    eventType,
    conversationId,
    keyEvents,
    encodedEvents,
  };
}

function pickHigherNumericMarker(currentMarker, candidateIds) {
  let best = currentMarker && /^\d+$/.test(String(currentMarker)) ? BigInt(currentMarker) : null;
  for (const id of candidateIds) {
    if (id && /^\d+$/.test(String(id))) {
      const val = BigInt(id);
      if (best === null || val > best) best = val;
    }
  }
  return best !== null ? best.toString() : null;
}

async function syncSingleConversation(guild, conversationId) {
  if (isShuttingDown || !guild || !conversationId || !xChat || !xChat.isReady()) return;

  const convId = String(conversationId).replaceAll(":", "-");
  if (Date.now() < chatEventsCooldownUntil) {
    pendingSyncAfterCooldown = true;
    scheduleNextPoll();
    return;
  }
  if (singleConvInFlight.has(convId)) return;
  singleConvInFlight.add(convId);

  try {
    const prevMarker = store.getConvNewestEvent(convId);
    const prevBig = prevMarker && /^\d+$/.test(prevMarker) ? BigInt(prevMarker) : null;

    const shouldDownloadMedia = ({ id, sequenceId, senderId }) => {
      if (store.hasProcessed(id) || (sequenceId && store.hasProcessed(sequenceId))) {
        return false;
      }
      if (
        !CONFIG.showSelfRepliesFromX &&
        myXUserId &&
        senderId &&
        String(senderId) === myXUserId
      ) {
        return false;
      }
      if (prevBig !== null) {
        const candidate = /^\d+$/.test(sequenceId)
          ? sequenceId
          : /^\d+$/.test(id)
            ? id
            : null;
        if (candidate && BigInt(candidate) <= prevBig) return false;
      }
      return true;
    };

    const { rateLimited, rateLimit, messages } = await xChat.fetchAndDecryptConversation(
      convId,
      20,
      { shouldDownloadMedia }
    );

    if (rateLimited) {
      applyChatRateLimitCooldown(rateLimit, `events:${convId}`);
      scheduleNextPoll();
      return;
    }

    let unseen = messages.filter(
      (m) => !store.hasProcessed(m.id) && !store.hasProcessed(m.sequenceId)
    );
    if (prevMarker) {
      const markerIdx = unseen.findIndex(
        (m) => m.id === prevMarker || m.sequenceId === prevMarker
      );
      if (markerIdx >= 0) {
        unseen = unseen.slice(markerIdx + 1);
      } else if (prevBig !== null) {
        unseen = unseen.filter((m) => {
          const candidate = /^\d+$/.test(m.sequenceId)
            ? m.sequenceId
            : /^\d+$/.test(m.id)
              ? m.id
              : null;
          return candidate ? BigInt(candidate) > prevBig : true;
        });
      }
    }

    const toSend = !prevMarker && unseen.length > 2 ? unseen.slice(-2) : unseen;
    for (const msg of toSend) {
      await dispatchIncomingMessage(guild, { conv: { id: convId }, msg });
    }

    const allIds = [];
    const seqCandidates = [];
    for (const msg of messages) {
      if (msg.id) allIds.push(msg.id);
      if (msg.sequenceId) {
        allIds.push(msg.sequenceId);
        seqCandidates.push(msg.sequenceId);
      }
    }
    const nextMarker = pickHigherNumericMarker(prevMarker, seqCandidates);
    if (nextMarker) {
      store.markProcessedBatchAndNewest(convId, nextMarker, allIds);
    } else if (allIds.length > 0) {
      store.markManyProcessed(allIds);
    }
  } catch (err) {
    if (isTransientXApiError(err)) {
      console.warn(
        `[UTWO-DM] ดึงแชทเฉพาะห้อง (${convId}) ไม่สำเร็จชั่วคราว (${err.message}) — สั่งซิงก์สำรองอัตโนมัติ`
      );
      triggerInstantSync("retry:single_conv");
    } else {
      console.error(`[UTWO-DM] ดึงแชทเฉพาะห้อง (${convId}) ไม่สำเร็จ:`, err.message);
    }
  } finally {
    singleConvInFlight.delete(convId);
  }
}

function scheduleSingleConversationSync(conversationId, reason = "stream") {
  if (!activeGuild || isShuttingDown || !conversationId) return;
  const convId = String(conversationId).replaceAll(":", "-");

  if (Date.now() < chatEventsCooldownUntil) {
    pendingSyncAfterCooldown = true;
    scheduleNextPoll();
    return;
  }

  const existing = singleConvTimers.get(convId);
  if (existing) clearTimeout(existing);
  else {
    console.log(
      `[UTWO-DM] รับสัญญาณเรียลไทม์ (${reason}) ห้อง ${convId} — ดึงเฉพาะห้องนี้ (ข้าม /conversations)`
    );
  }

  const timer = setTimeout(() => {
    singleConvTimers.delete(convId);
    void syncSingleConversation(activeGuild, convId);
  }, 1_500);
  singleConvTimers.set(convId, timer);
}

async function handleRealtimeSignal(source, parsedObj) {
  if (!activeGuild || isShuttingDown) return;

  const info = extractRealtimePayload(parsedObj);
  if (!info || info.ignore) return;

  if (info.errors) {
    const firstErr = info.errors[0] || {};
    const title = firstErr.title || "server-notice";
    const disconnectType =
      firstErr.disconnect_type && firstErr.disconnect_type !== title
        ? ` (${firstErr.disconnect_type})`
        : "";
    const detail = firstErr.detail ? ` — ${firstErr.detail}` : "";
    console.warn(
      `[UTWO-DM] X Activity Stream แจ้งเตือนจากเซิร์ฟเวอร์: ${title}${disconnectType}${detail}`
    );
    return;
  }

  const label = `${source}:${info.eventType}`;

  // ถ้าระบบยังไม่เคย init baseline ให้ปล่อย poll แรกทำงานตามปกติ
  if (!store.isInitialized()) {
    triggerInstantSync(label);
    return;
  }

  // Fast Path 1: ถ้า Stream/Webhook ส่ง encoded_event มาด้วย → ถอดรหัสตรงๆ ในเครื่อง (ใช้ 0 REST API calls!)
  if (info.encodedEvents.length > 0 && xChat && xChat.isReady()) {
    try {
      const batch = [...info.keyEvents, ...info.encodedEvents];
      const { messages, errorCount } = await xChat.decryptRawEventBatch(
        info.conversationId,
        batch,
        {
          shouldDownloadMedia: ({ id, sequenceId, senderId }) => {
            if (store.hasProcessed(id) || (sequenceId && store.hasProcessed(sequenceId))) {
              return false;
            }
            if (
              !CONFIG.showSelfRepliesFromX &&
              myXUserId &&
              senderId &&
              String(senderId) === myXUserId
            ) {
              return false;
            }
            return true;
          },
        }
      );

      if (messages.length > 0) {
        const unseen = messages.filter(
          (m) => !store.hasProcessed(m.id) && !store.hasProcessed(m.sequenceId)
        );
        for (const msg of unseen) {
          const targetConvId = msg.conversationId || info.conversationId;
          if (!targetConvId) continue;
          await dispatchIncomingMessage(activeGuild, {
            conv: { id: targetConvId },
            msg,
          });
        }

        // บันทึก processedIds และอัปเดต convNewestEvent เพื่อไม่ให้ Fallback Poll ไปดึงซ้ำ
        const byConv = new Map();
        for (const msg of messages) {
          const cid = msg.conversationId || info.conversationId;
          if (!cid) continue;
          if (!byConv.has(cid)) byConv.set(cid, { ids: [], seqs: [] });
          const entry = byConv.get(cid);
          if (msg.id) entry.ids.push(msg.id);
          if (msg.sequenceId) {
            entry.ids.push(msg.sequenceId);
            entry.seqs.push(msg.sequenceId);
          }
        }
        for (const [cid, entry] of byConv.entries()) {
          const nextMarker = pickHigherNumericMarker(store.getConvNewestEvent(cid), entry.seqs);
          if (nextMarker) {
            store.markProcessedBatchAndNewest(cid, nextMarker, entry.ids);
          } else if (entry.ids.length > 0) {
            store.markManyProcessed(entry.ids);
          }
        }

        if (unseen.length > 0) {
          console.log(
            `[UTWO-DM] ถอดรหัสข้อความจาก ${label} ตรงๆ สำเร็จ (${unseen.length} ข้อความ · ใช้ 0 REST API calls)`
          );
        }
        return;
      }

      // ถ้าถอดรหัสผ่านสะอาด (errorCount === 0) แต่ไม่มีข้อความ (เช่น read receipt / key change) ไม่ต้องยิง REST API
      if (errorCount === 0) return;
    } catch (err) {
      console.warn(
        `[UTWO-DM] ถอดรหัสตรงจาก ${label} ไม่สำเร็จ (${err.message}) — สลับไปดึงจากห้องแทน`
      );
    }
  }

  // Fast Path 2: รู้ conversation_id → ดึงเฉพาะ /events ของห้องนั้น (ไม่ต้องยิง /2/chat/conversations!)
  if (info.conversationId && xChat && xChat.isReady()) {
    scheduleSingleConversationSync(info.conversationId, label);
    return;
  }

  // Fallback Path 3: ไม่มี payload หรือยังไม่ปลดล็อก PIN → ใช้ Debounced Poll ตามปกติ
  triggerInstantSync(label);
}

// ================= X Real-time Activity Stream (/2/activity/stream ผ่าน @xdevplatform/xdk) =================

function stopActivityStream() {
  streamStopped = true;
  if (streamReconnectTimer) {
    clearTimeout(streamReconnectTimer);
    streamReconnectTimer = null;
  }
  if (activeStream) {
    try {
      activeStream.close();
    } catch {
      // ignore
    }
    activeStream = null;
  }
  if (activeStreamAbort) {
    try {
      activeStreamAbort.abort();
    } catch {
      // ignore
    }
    activeStreamAbort = null;
  }
  streamConnected = false;
}

function startActivityStream() {
  if (!CONFIG.xBearerToken) {
    console.log(
      "[UTWO-DM] ยังไม่ได้ตั้ง X_BEARER_TOKEN — ใช้ระบบ Polling/Webhook ปกติ (ใส่ X_BEARER_TOKEN เพื่อเปิดรับแชทแบบเรียลไทม์)"
    );
    return;
  }

  streamStopped = false;
  let backoffMs = 5_000;
  let consecutiveServerDisconnects = 0;
  let lastServerDisconnectAt = 0;

  const scheduleReconnect = (
    delayMs,
    reasonLabel = "",
    aliveMs = 0,
    { routineRotation = false } = {}
  ) => {
    if (streamStopped || isShuttingDown) return;
    if (streamReconnectTimer) clearTimeout(streamReconnectTimer);
    const jitter = Math.floor(Math.random() * (routineRotation ? 1500 : 2000));
    const finalDelay = Math.max(2000, delayMs + jitter);
    streamReconnectCount += 1;
    if (reasonLabel) {
      const uptimeNote = aliveMs >= 1000 ? ` · ออนไลน์มา ${formatDurationTh(aliveMs)}` : "";
      const waitSec = Math.ceil(finalDelay / 1000);
      if (routineRotation && aliveMs >= 10 * 60 * 1000) {
        console.log(
          `[UTWO-DM] X Activity Stream รีเฟรชการเชื่อมต่อตามรอบ (${reasonLabel}${uptimeNote}) — เชื่อมต่อใหม่ใน ${waitSec} วิ`
        );
      } else {
        console.warn(
          `[UTWO-DM] X Activity Stream หลุดการเชื่อมต่อ (${reasonLabel}${uptimeNote}) — เชื่อมใหม่ใน ${waitSec} วิ`
        );
      }
    }
    streamReconnectTimer = setTimeout(() => {
      streamReconnectTimer = null;
      void connect();
    }, finalDelay);
  };

  const isRoutineEdgeSocketClose = (err) => {
    const code = extractErrorCode(err);
    return code === "HPE_INVALID_EOF_STATE" || code === "UND_ERR_SOCKET";
  };

  const formatStreamErr = (err) => {
    if (!err) return "unknown error";
    const status = typeof err.status === "number" ? err.status : 0;
    if (status === 522) {
      return "Cloudflare เชื่อมต่อเซิร์ฟเวอร์ X เกินเวลาชั่วคราว (HTTP 522)";
    }
    if (status >= 520 && status <= 524) {
      return `Cloudflare/X ขัดข้องชั่วคราว (HTTP ${status})`;
    }
    if (status >= 500 && status <= 504) {
      return `เซิร์ฟเวอร์ X ขัดข้องชั่วคราว (HTTP ${status})`;
    }
    const base = err.message || String(err);
    const causeCode = extractErrorCode(err);
    const causeMsg = err.cause && err.cause.message;
    if (causeCode === "HPE_INVALID_EOF_STATE") {
      return "เซิร์ฟเวอร์ X/Cloudflare รีเฟรชการเชื่อมต่อ (HPE_INVALID_EOF_STATE)";
    }
    if (causeCode === "UND_ERR_SOCKET") {
      return "เซิร์ฟเวอร์ X/Cloudflare รีเฟรชซ็อกเก็ต (UND_ERR_SOCKET)";
    }
    if (causeCode === "ECONNRESET") {
      return "การเชื่อมต่อถูกรีเซ็ต (ECONNRESET)";
    }
    if (
      causeCode === "UND_ERR_HEADERS_TIMEOUT" ||
      causeCode === "UND_ERR_CONNECT_TIMEOUT" ||
      causeCode === "REQUEST_TIMEOUT"
    ) {
      return `เชื่อมต่อ X Activity Stream เกินเวลา (${causeCode})`;
    }
    if (err.name === "StreamIdleTimeoutError" || /No data or keep-alive/i.test(base)) {
      const sec = Math.round((err.idleTimeoutMs || 90_000) / 1000);
      return `ไม่ได้รับ heartbeat จาก X เกิน ${sec} วิ`;
    }
    const cause = causeCode || causeMsg ? ` (${causeCode || causeMsg})` : "";
    return `${base}${cause}`;
  };

  const connect = async () => {
    if (streamStopped || isShuttingDown) return;

    let connectedAt = 0;
    let closed = false;
    let currentStream = null;
    let lastServerDisconnect = null;
    const streamAbort = new AbortController();
    activeStreamAbort = streamAbort;
    let handshakeTimer = setTimeout(() => {
      if (!connectedAt) {
        const te = new Error("เชื่อมต่อเกิน 45 วินาที (connect timeout)");
        te.code = "REQUEST_TIMEOUT";
        streamAbort.abort(te);
      }
    }, 45_000);

    const clearHandshakeTimer = () => {
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
    };

    const finishConnection = (
      reasonLabel,
      customDelayMs = null,
      { routineEdgeClose = false } = {}
    ) => {
      if (closed) return;
      closed = true;
      clearHandshakeTimer();

      if (currentStream) {
        try {
          currentStream.close();
        } catch {
          // ignore
        }
        if (activeStream === currentStream) {
          activeStream = null;
        }
        currentStream = null;
      }

      // สั่ง abort fetch signal ด้วยเสมอ เพื่อให้ undici ปิด TCP socket เดิมทันที
      // ป้องกันซ็อกเก็ตค้างฝั่งเซิร์ฟเวอร์จนโดน X เตะ operational-disconnect ซ้อน
      if (!streamAbort.signal.aborted) {
        try {
          streamAbort.abort();
        } catch {
          // ignore
        }
      }
      if (activeStreamAbort === streamAbort) {
        activeStreamAbort = null;
      }

      const wasConnected = streamConnected;
      const aliveMs = connectedAt > 0 ? Date.now() - connectedAt : 0;
      streamConnected = false;

      if (wasConnected) {
        lastStreamDisconnectedAt = Date.now();
        // กลับไปใช้รอบ Polling ปกติระหว่างที่ Stream หลุด
        scheduleNextPoll();
      }

      if (streamStopped || isShuttingDown) return;

      const effectiveReason =
        lastServerDisconnect &&
        (!reasonLabel || reasonLabel === "Connection closed" || routineEdgeClose)
          ? lastServerDisconnect
          : reasonLabel;

      if (customDelayMs !== null) {
        scheduleReconnect(customDelayMs, effectiveReason, aliveMs);
        return;
      }

      if (lastServerDisconnect) {
        // กรณี X สั่งตัดเอง (เช่น operational-disconnect / TooManyConnections)
        // ให้พักอย่างน้อย 10 วิ และถ้าเกิดซ้ำภายใน 5 นาทีให้เพิ่ม backoff เพื่อไม่ให้ชนสล็อตเดิมซ้ำๆ
        const now = Date.now();
        if (now - lastServerDisconnectAt < 5 * 60 * 1000) {
          consecutiveServerDisconnects += 1;
        } else {
          consecutiveServerDisconnects = 1;
        }
        lastServerDisconnectAt = now;
        const serverDelay = Math.min(10_000 * Math.pow(2, consecutiveServerDisconnects - 1), 120_000);
        backoffMs = Math.max(backoffMs, serverDelay);
        scheduleReconnect(serverDelay, effectiveReason, aliveMs);
        return;
      }

      // รีเซ็ต backoff เฉพาะเมื่อเชื่อมต่อเสถียรเกิน 60 วินาทีเท่านั้น กันลูปเด้งรัวๆ
      if (aliveMs >= 60_000) {
        backoffMs = routineEdgeClose ? 3_000 : 5_000;
        consecutiveServerDisconnects = 0;
      } else {
        backoffMs = Math.min(Math.max(backoffMs, 5_000) * 2, 120_000);
      }

      scheduleReconnect(backoffMs, effectiveReason, aliveMs, {
        routineRotation: routineEdgeClose && aliveMs >= 60_000,
      });
    };

    try {
      const stream = await xApi.openActivityStream({
        autoReconnect: false,
        idleTimeoutMs: 90_000,
        signal: streamAbort.signal,
      });
      clearHandshakeTimer();

      if (streamStopped || isShuttingDown) {
        stream.close();
        if (!streamAbort.signal.aborted) streamAbort.abort();
        return;
      }

      currentStream = stream;
      activeStream = stream;
      connectedAt = Date.now();
      streamConnected = true;

      console.log(
        `[UTWO-DM] เชื่อมต่อ X Real-time Activity Stream (XDK) สำเร็จ! (เด้งทันที · Fallback Poll ทุก ${CONFIG.streamFallbackPollSec} วิ)`
      );
      // ชะลอ Polling ลงเป็น Fallback ทันทีเมื่อ Stream ออนไลน์
      scheduleNextPoll();

      // ซิงก์เก็บตกเฉพาะกรณีหลุดไปเกิน 15 วิ และยังไม่มีรอบ Poll วิ่งเก็บไปแล้ว (กันยิงซ้ำถี่ๆ ตอนสตรีมแกว่ง)
      const disconnectedAt = lastStreamDisconnectedAt;
      lastStreamDisconnectedAt = 0;
      if (
        disconnectedAt > 0 &&
        Date.now() - disconnectedAt > 15_000 &&
        lastPollFinishedAt < disconnectedAt &&
        Date.now() - lastReconnectSyncAt >= 120_000
      ) {
        lastReconnectSyncAt = Date.now();
        triggerInstantSync("stream:reconnected");
      }

      stream.on("data", (eventObj) => {
        if (closed || streamStopped) return;
        if (
          eventObj &&
          eventObj.message === "Stream connected" &&
          !eventObj.data &&
          !eventObj.payload
        ) {
          return;
        }
        if (eventObj && Array.isArray(eventObj.errors) && eventObj.errors.length > 0) {
          const firstErr = eventObj.errors[0] || {};
          lastServerDisconnect =
            firstErr.disconnect_type || firstErr.title || "server-disconnect";
        }
        lastWebhookAt = new Date();
        void handleRealtimeSignal("stream", eventObj);
      });

      stream.on("error", (payload) => {
        const err = (payload && payload.error) || payload;
        finishConnection(formatStreamErr(err), null, {
          routineEdgeClose: isRoutineEdgeSocketClose(err),
        });
      });

      stream.on("close", (payload) => {
        const reason =
          (payload && (payload.message || payload.reason)) || "การเชื่อมต่อถูกปิด (close)";
        finishConnection(reason);
      });

      // กัน race condition กรณี stream หลุด/ปิดก่อนติด listener เสร็จ
      if (stream.terminalError) {
        finishConnection(formatStreamErr(stream.terminalError), null, {
          routineEdgeClose: isRoutineEdgeSocketClose(stream.terminalError),
        });
      } else if (stream.hasEnded || stream.isClosed) {
        finishConnection("การเชื่อมต่อถูกปิดทันทีหลังเชื่อมต่อ");
      }
    } catch (err) {
      const status = err && typeof err.status === "number" ? err.status : 0;
      if (status === 429) {
        const rl = parseRateLimitHeaders(err.headers, err.data || err.message);
        const waitMs =
          rl.waitMs && rl.waitMs > 0
            ? Math.min(Math.max(rl.waitMs, 15_000), 15 * 60 * 1000)
            : Math.min(backoffMs * 2, 120_000);
        const detail = rl.detail ? `: ${rl.detail}` : "";
        console.error(
          `[UTWO-DM] X Activity Stream โดน Rate Limit (429)${detail} — รอ ${Math.ceil(waitMs / 1000)} วิ`
        );
        finishConnection("", waitMs);
        return;
      }

      console.error(
        `[UTWO-DM] เชื่อมต่อ X Activity Stream ไม่สำเร็จ${status ? ` (${status})` : ""}: ${formatStreamErr(err)}`
      );
      finishConnection(formatStreamErr(err));
    }
  };

  void connect();
}

// ================= Slash Commands (/) และคำสั่งทั้งหมดของบอท =================

const SLASH_COMMANDS = [
  new SlashCommandBuilder()
    .setName("ping")
    .setDescription("เช็กสถานะบอท, โควต้า X API และสถานะ Real-time Stream"),
  new SlashCommandBuilder()
    .setName("credit")
    .setDescription("เช็กยอดเครดิต X API ที่เติมไว้และเครดิตฟรีคงเหลือ (USD)"),
  new SlashCommandBuilder()
    .setName("sync")
    .setDescription("สั่งดึงข้อความล่าสุดจาก X Chat ทันที"),
  new SlashCommandBuilder()
    .setName("info")
    .setDescription("ดูข้อมูลลูกค้าและลิงก์เปิดแชทบน X (ใช้ในห้องลูกค้า)"),
  new SlashCommandBuilder()
    .setName("close")
    .setDescription("ปิดและลบห้องลูกค้าเมื่อจบเคส (ใช้ในห้องลูกค้า)"),
  new SlashCommandBuilder()
    .setName("guide")
    .setDescription("ส่งคู่มือการใช้งานบอท UTWO-DM"),
  new SlashCommandBuilder()
    .setName("help")
    .setDescription("แสดงรายการคำสั่งทั้งหมดของบอท UTWO-DM"),
];

async function registerSlashCommands(guild) {
  try {
    await guild.commands.set(SLASH_COMMANDS.map((cmd) => cmd.toJSON()));
    console.log(
      `[UTWO-DM] ลงทะเบียน Slash Commands (/) สำเร็จแล้ว (${SLASH_COMMANDS.length} คำสั่ง — พิมพ์ / เพื่อเลือกคำสั่งพร้อมคำอธิบาย)`
    );
  } catch (err) {
    console.warn(
      `[UTWO-DM] ลงทะเบียน Slash Commands (/) ไม่สำเร็จ (เช็กว่าเชิญบอทพร้อม scope applications.commands แล้ว):`,
      err.message
    );
  }
}

function resolveChannelConvId(channel) {
  if (!channel) return null;
  let convId = store.getConvIdByChannel(channel.id);
  if (!convId && channel.topic) {
    convId = parseConvIdFromTopic(channel.topic);
    if (convId) {
      store.linkConvChannel(convId, channel.id);
    }
  }
  return convId || null;
}

function buildPingReply() {
  const lastStr = lastPollAt
    ? lastPollAt.toLocaleTimeString("th-TH", { timeZone: "Asia/Bangkok" })
    : "ยังไม่ได้เช็ก";
  const cryptoState =
    xChat && xChat.isReady() ? "ปลดล็อก X Chat แล้ว" : "ยังไม่ปลดล็อก (ต้องใส่ X_CHAT_PIN)";
  const effectiveSec = getEffectivePollIntervalSec();
  const realtimeState = streamConnected
    ? `Stream เรียลไทม์: ออนไลน์ (Fallback ${effectiveSec} วิ · หลุด ${streamReconnectCount} ครั้ง)`
    : `โหมด Polling (ทุก ${effectiveSec} วิ)`;

  const rlSnap = xApi.getRateLimitSnapshot("conversations");
  const quotaText =
    rlSnap && rlSnap.remaining !== null
      ? `โควต้า X: ${rlSnap.remaining}/${rlSnap.limit || "?"}`
      : "";
  const cooldownText =
    Date.now() < chatPollCooldownUntil
      ? `พัก 429 ถึง ${formatBangkokTime(chatPollCooldownUntil)}`
      : "";

  const parts = [
    lastPollStatus,
    realtimeState,
    quotaText,
    cooldownText,
    cryptoState,
    `ล่าสุด: ${lastStr}`,
  ].filter(Boolean);

  return `◈ **UTWO-DM**  ┃  ${parts.join("  ·  ")}`;
}

async function buildCreditReply() {
  const { rateLimited, rateLimit, credits } = await xApi.getUsageCredits();
  if (rateLimited) {
    const waitHint =
      rateLimit && rateLimit.resetAtMs
        ? ` (รีเซ็ตเวลา ${formatBangkokTime(rateLimit.resetAtMs)})`
        : "";
    return { content: `⏳ **โดน X API Rate Limit (429)** ตอนเช็กเครดิต${waitHint}` };
  }

  const fmtUsd = (n) => {
    const num = Number(n) || 0;
    return num < 0 ? `-$${Math.abs(num).toFixed(2)}` : `$${num.toFixed(2)}`;
  };

  const statusColor =
    credits.totalBalance <= 0
      ? 0xef4444
      : credits.totalBalance < 5
        ? 0xf59e0b
        : 0x22c55e;

  const creditEmbed = new EmbedBuilder()
    .setColor(statusColor)
    .setTitle("◈  X API Credits  ┃  ยอดเครดิตคงเหลือ")
    .setURL("https://console.x.com")
    .addFields(
      {
        name: "▸ ยอดใช้ได้รวม (Total)",
        value: `**${fmtUsd(credits.totalBalance)} USD**`,
        inline: true,
      },
      {
        name: "▸ เครดิตที่เติมไว้ (Prepaid)",
        value: `${fmtUsd(credits.prepaidBalance)} USD`,
        inline: true,
      },
      {
        name: "▸ เครดิตฟรี (Free)",
        value: `${fmtUsd(credits.freeBalance)} USD`,
        inline: true,
      }
    )
    .setFooter({ text: "UTWO-DM  ·  กดหัวข้อเพื่อเปิด X Developer Console" })
    .setTimestamp();

  if (credits.freeGrants.length > 0) {
    const grantLines = credits.freeGrants.slice(0, 5).map((g) => {
      const expStr = g.expiresAt
        ? new Date(g.expiresAt).toLocaleDateString("th-TH", {
            timeZone: "Asia/Bangkok",
            day: "2-digit",
            month: "short",
            year: "numeric",
          })
        : "ไม่หมดอายุ";
      return `› ${fmtUsd(g.amount)} USD  *(หมดอายุ: ${expStr})*`;
    });
    creditEmbed.addFields({
      name: "▸ รายละเอียด Free Grants",
      value: grantLines.join("\n"),
    });
  }

  return { embeds: [creditEmbed] };
}

function buildSyncReply(triggerSource = "manual:sync") {
  if (Date.now() < chatPollCooldownUntil) {
    return `⏳ **ติดพัก X API Rate Limit (429)** — ระบบจะดึงแชทใหม่อัตโนมัติเวลา **${formatBangkokTime(chatPollCooldownUntil)}**`;
  }
  triggerInstantSync(triggerSource);
  return "▸ รับคำสั่งแล้ว กำลังดึงแชทล่าสุดจาก X Chat...";
}

function buildInfoReply(convId) {
  const mapping = store.getChannelMappingByConv(convId) || {};
  const label = mapping.customerUsername
    ? `${mapping.customerName} (@${mapping.customerUsername})`
    : mapping.customerName || "ไม่ทราบชื่อ";
  const chatUrl = `https://x.com/messages/${convId}`;
  return [
    `◈ **ลูกค้า** : ${label}`,
    `› **แชทบน X** : ${chatUrl}`,
    `› **วิธีใช้** : พิมพ์ตอบปกติเพื่อส่งไป X  |  ใส่ \`//\` เพื่อคุยกันเอง  |  ปิดห้องพิมพ์ \`/close\` หรือ \`!close\``,
  ].join("\n");
}

function buildHelpEmbed() {
  return new EmbedBuilder()
    .setColor(0x18181b)
    .setTitle("◈  UTWO-DM  ┃  รายการคำสั่งทั้งหมด")
    .setDescription(
      "พิมพ์ **`/`** ในช่องแชทเพื่อให้ Discord เด้งเมนูคำสั่งพร้อมคำอธิบายอัตโนมัติ *(หรือพิมพ์ `!` นำหน้าแบบเดิมก็ได้เช่นกัน)*"
    )
    .addFields(
      {
        name: "▸ คำสั่งทั่วไป (ใช้ได้ทุกห้อง)",
        value: [
          "› `/ping` · `!ping` — เช็กสถานะบอท, โควต้า X API และ Activity Stream",
          "› `/credit` · `!credit` — เช็กยอดเครดิต X API ที่เติมไว้ (USD)",
          "› `/sync` · `!sync` — สั่งดึงแชทล่าสุดจาก X Chat ทันที",
          "› `/guide` · `!guide` — ส่งคู่มือการใช้งานฉบับเต็ม",
          "› `/help` · `!help` — แสดงรายการคำสั่งนี้",
        ].join("\n"),
      },
      {
        name: "▸ คำสั่งในห้องลูกค้า (#dm-...)",
        value: [
          "› `/info` · `!info` — ดูชื่อลูกค้าและลิงก์เปิดแชทบน X",
          "› `/close` · `!close` — ปิด/ลบห้องลูกค้าเมื่อจบเคส",
          "› `// ข้อความ` — โน้ตคุยกันเองในทีม (ไม่ส่งไปหาลูกค้า)",
        ].join("\n"),
      }
    )
    .setFooter({ text: "UTWO-DM" })
    .setTimestamp();
}

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  if (interaction.guildId !== CONFIG.guildId) return;

  const cmd = interaction.commandName;

  try {
    if (cmd === "ping") {
      await interaction.reply({ content: buildPingReply() });
      return;
    }

    if (cmd === "credit") {
      await interaction.deferReply();
      const payload = await buildCreditReply();
      await interaction.editReply(payload);
      return;
    }

    if (cmd === "sync") {
      await interaction.reply({ content: buildSyncReply("manual:/sync") });
      return;
    }

    if (cmd === "guide") {
      await interaction.reply({ embeds: [buildGuideEmbed()] });
      return;
    }

    if (cmd === "help") {
      await interaction.reply({ embeds: [buildHelpEmbed()] });
      return;
    }

    if (cmd === "info") {
      const convId = resolveChannelConvId(interaction.channel);
      if (!convId) {
        await interaction.reply({
          content: "✕ คำสั่ง `/info` ใช้ได้เฉพาะในห้องแชทลูกค้า (`#dm-...`) เท่านั้นครับ",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      await interaction.reply({ content: buildInfoReply(convId) });
      return;
    }

    if (cmd === "close") {
      const convId = resolveChannelConvId(interaction.channel);
      if (!convId) {
        await interaction.reply({
          content: "✕ คำสั่ง `/close` ใช้ได้เฉพาะในห้องแชทลูกค้า (`#dm-...`) เท่านั้นครับ",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      await interaction.reply({
        content:
          "▸ กำลังปิดห้องนี้ใน 2 วินาที *(หากลูกค้าทักมาใหม่ บอทจะเปิดห้องใหม่ให้อัตโนมัติ)*",
      });
      const targetChannel = interaction.channel;
      store.unlinkChannel(targetChannel.id);
      setTimeout(async () => {
        try {
          await targetChannel.delete("ปิดห้องลูกค้า UTWO-DM ด้วยคำสั่ง /close");
        } catch (err) {
          console.error("[UTWO-DM] ลบห้องไม่สำเร็จ:", err.message);
        }
      }, 2000);
      return;
    }
  } catch (err) {
    console.error(`[UTWO-DM] คำสั่ง /${cmd} เกิดข้อผิดพลาด:`, err.message);
    const errMsg = `✕ **เกิดข้อผิดพลาด** : \`${err.message}\``;
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content: errMsg }).catch(() => {});
    } else {
      await interaction
        .reply({ content: errMsg, flags: MessageFlags.Ephemeral })
        .catch(() => {});
    }
  }
});

// ================= รับข้อความจาก Discord ส่งกลับเข้า X Chat =================

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.guild) return;
  if (message.guild.id !== CONFIG.guildId) return;

  const rawText = String(message.content || "").trim();

  if (rawText === "!ping") {
    await message.reply(buildPingReply());
    return;
  }

  if (rawText === "!credit" || rawText === "!credits") {
    try {
      const payload = await buildCreditReply();
      await message.reply(payload);
    } catch (err) {
      await message.reply(`✕ **เช็กเครดิตไม่สำเร็จ** : \`${err.message}\``);
      console.error("[UTWO-DM] เช็กเครดิต X API ไม่สำเร็จ:", err.message);
    }
    return;
  }

  if (rawText === "!sync") {
    await message.reply(buildSyncReply("manual:!sync"));
    return;
  }

  if (rawText === "!guide") {
    await message.channel.send({ embeds: [buildGuideEmbed()] });
    return;
  }

  if (rawText === "!help") {
    await message.reply({ embeds: [buildHelpEmbed()] });
    return;
  }

  // เช็กว่าห้องนี้เป็นห้องลูกค้า X DM หรือไม่
  const convId = resolveChannelConvId(message.channel);
  if (!convId) return;

  // คุยกันเองในทีม (ขึ้นต้นด้วย //) → ไม่ส่งไปหาลูกค้า
  if (rawText.startsWith("//")) return;

  if (rawText === "!close") {
    await message.reply(
      "▸ กำลังปิดห้องนี้ใน 2 วินาที *(หากลูกค้าทักมาใหม่ บอทจะเปิดห้องใหม่ให้อัตโนมัติ)*"
    );
    store.unlinkChannel(message.channel.id);
    setTimeout(async () => {
      try {
        await message.channel.delete("ปิดห้องลูกค้า UTWO-DM ด้วยคำสั่ง !close");
      } catch (err) {
        console.error("[UTWO-DM] ลบห้องไม่สำเร็จ:", err.message);
      }
    }, 2000);
    return;
  }

  if (rawText === "!info") {
    await message.reply(buildInfoReply(convId));
    return;
  }

  if (!xChat || !xChat.isReady()) {
    await message.reply(
      "✕ **ส่งไม่สำเร็จ** : ระบบ X Chat ยังไม่พร้อมหรือยังไม่ได้ปลดล็อกด้วย `X_CHAT_PIN`"
    );
    return;
  }

  // ดึงไฟล์ GIF / รูปภาพ (ทั้งจาก Discord GIF Picker และไฟล์อัปโหลด)
  const { files, remainingText } = await extractMediaFromDiscordMessage(message);

  if (!remainingText && files.length === 0) return;

  if (remainingText.length > 10000) {
    await message.reply(
      "✕ **ส่งไม่สำเร็จ** : ข้อความยาวเกินลิมิตของ X DM (สูงสุด 10,000 ตัวอักษร)"
    );
    return;
  }

  try {
    let sent;
    try {
      sent = await xChat.sendEncryptedReply(convId, remainingText, files);
    } catch (mediaErr) {
      const isRateLimitedErr =
        mediaErr &&
        (mediaErr.status === 429 ||
          mediaErr.rateLimited ||
          /429|rate limit/i.test(String(mediaErr.message || "")));

      if (files.length > 0 && !isRateLimitedErr) {
        console.warn(
          "[UTWO-DM] อัปโหลด GIF/รูปเข้า X Chat ไม่สำเร็จ กำลังส่งเป็นลิงก์แทน:",
          mediaErr.message
        );
        const fallbackParts = [];
        if (rawText) fallbackParts.push(replaceCustomEmojisWithNames(rawText));
        if (message.attachments && message.attachments.size > 0) {
          for (const att of message.attachments.values()) {
            if (att.url) fallbackParts.push(att.url);
          }
        }
        const fallbackText = fallbackParts.join("\n").trim();
        if (!fallbackText) throw mediaErr;
        sent = await xChat.sendEncryptedReply(convId, fallbackText, []);
      } else {
        throw mediaErr;
      }
    }

    const sentProcessedIds = [];
    if (sent && Array.isArray(sent.messageIds)) {
      for (const mid of sent.messageIds) {
        if (mid) sentProcessedIds.push(String(mid));
      }
    } else if (sent && sent.messageId) {
      sentProcessedIds.push(String(sent.messageId));
    }

    let latestReturnedId = null;
    if (sent && Array.isArray(sent.returnedIds) && sent.returnedIds.length > 0) {
      for (const rid of sent.returnedIds) {
        const s = String(rid);
        sentProcessedIds.push(s);
        if (/^\d+$/.test(s)) latestReturnedId = s;
      }
    } else if (sent && sent.apiRes) {
      const returnedId =
        sent.apiRes.encoded_event_id ||
        sent.apiRes.sequence_id ||
        sent.apiRes.id ||
        sent.apiRes.dm_event_id ||
        sent.apiRes.event_id;
      if (returnedId) {
        const s = String(returnedId);
        sentProcessedIds.push(s);
        if (/^\d+$/.test(s)) latestReturnedId = s;
      }
    }

    if (latestReturnedId) {
      store.markProcessedBatchAndNewest(convId, latestReturnedId, sentProcessedIds);
    } else if (sentProcessedIds.length > 0) {
      store.markManyProcessed(sentProcessedIds);
    }

    await message.react("\u2714\uFE0F").catch(() => {});
    console.log(
      `[UTWO-DM] ส่งตอบกลับเข้า X Chat (${convId}) โดย ${message.author.tag}${files.length > 0 ? ` (+${files.length} ไฟล์)` : ""}`
    );
  } catch (err) {
    await message.reply(`✕ **ส่งไม่สำเร็จ** : \`${err.message}\``);
    console.error("[UTWO-DM] ส่งตอบกลับ X Chat ไม่สำเร็จ:", err.message);
  }
});

client.on(Events.ChannelDelete, (channel) => {
  if (store.getConvIdByChannel(channel.id)) {
    store.unlinkChannel(channel.id);
    console.log(`[UTWO-DM] ล้างข้อมูลห้องที่ถูกลบแล้ว: ${channel.id}`);
  }
});

client.on(Events.GuildCreate, async (guild) => {
  if (guild.id !== CONFIG.guildId) return;
  try {
    const category = await ensureCategory(guild);
    await ensureGuideChannel(guild, category);
  } catch (err) {
    console.error("[UTWO-DM] สร้างห้องคู่มือตอนเข้าเซิร์ฟไม่สำเร็จ:", err.message);
  }
});

// ================= เริ่มทำงาน =================

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`[UTWO-DM] บอทออนไลน์แล้วในชื่อ: ${readyClient.user.tag}`);

  let guild;
  try {
    guild = await readyClient.guilds.fetch(CONFIG.guildId);
  } catch (err) {
    console.error(
      `[UTWO-DM] ไม่พบเซิร์ฟเวอร์ ID ${CONFIG.guildId} — กรุณาเช็กว่าเชิญบอทเข้าเซิร์ฟเวอร์แล้วและใส่ DISCORD_GUILD_ID ถูกต้อง:`,
      err.message
    );
    process.exit(1);
  }

  const category = await ensureCategory(guild);
  await ensureGuideChannel(guild, category);
  await registerSlashCommands(guild);
  activeGuild = guild;

  // เปิด HTTP Server สำหรับรับ X Webhook (/x-webhook) แบบเรียลไทม์
  webhookServer = startWebhookServer();

  // หา X User ID ของแอคหลักถ้ายังไม่มี (กรณีใช้ OAuth 2.0)
  if (!myXUserId) {
    try {
      const me = await xApi.getMe();
      if (me && me.id) myXUserId = String(me.id);
    } catch (err) {
      console.warn("[UTWO-DM] ดึง /2/users/me ไม่สำเร็จ:", err.message);
    }
  }

  // เตรียม X Chat Encryption Engine (ปลดล็อกด้วย X_CHAT_PIN)
  xChat = new XChatEngine({
    xApi,
    myUserId: myXUserId,
    pin: CONFIG.xChatPin,
  });

  try {
    await xChat.init();
  } catch (err) {
    console.error("[UTWO-DM] ปลดล็อก X Chat ไม่สำเร็จ:", err.message);
  }

  // เชื่อม X Real-time Activity Stream ก่อน (ถ้ามี X_BEARER_TOKEN) และเริ่ม Adaptive Polling
  startActivityStream();
  await pollXChat(guild);
  console.log(
    `[UTWO-DM] เริ่มดัก X Chat อัตโนมัติในเซิร์ฟเวอร์ "${guild.name}" (Polling ปกติ ${CONFIG.pollIntervalSec} วิ · เมื่อ Stream ออนไลน์ ${CONFIG.streamFallbackPollSec} วิ)`
  );
});

function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[UTWO-DM] ได้รับสัญญาณ ${signal} — กำลังปิดระบบอย่างปลอดภัย...`);
  if (pollTimer) clearTimeout(pollTimer);
  if (instantSyncTimer) clearTimeout(instantSyncTimer);
  for (const t of singleConvTimers.values()) clearTimeout(t);
  singleConvTimers.clear();
  stopActivityStream();
  xApi.close();
  if (webhookServer) {
    try {
      webhookServer.close();
    } catch {
      // ignore
    }
  }
  client.destroy();
  process.exit(0);
}

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => {
  console.error("[UTWO-DM] Unhandled Promise Rejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[UTWO-DM] Uncaught Exception:", err);
});

client.login(CONFIG.discordToken);
