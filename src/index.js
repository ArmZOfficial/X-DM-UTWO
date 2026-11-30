require("dotenv").config();

const {
  Client,
  GatewayIntentBits,
  ChannelType,
  PermissionFlagsBits,
  EmbedBuilder,
  Events,
} = require("discord.js");
const { XApiClient } = require("./xApi");
const { StateStore } = require("./store");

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

  xConsumerKey: String(process.env.X_CONSUMER_KEY || "").trim(),
  xConsumerSecret: String(process.env.X_CONSUMER_SECRET || "").trim(),
  xAccessToken: String(process.env.X_ACCESS_TOKEN || "").trim(),
  xAccessTokenSecret: String(process.env.X_ACCESS_TOKEN_SECRET || "").trim(),

  pollIntervalSec: Math.max(Number(process.env.POLL_INTERVAL_SEC) || 70, 65),
  maxDmResults: Math.min(Math.max(Number(process.env.MAX_DM_RESULTS) || 10, 1), 100),
  showSelfRepliesFromX:
    String(process.env.SHOW_SELF_REPLIES_FROM_X || "true").toLowerCase() !== "false",
};

function validateConfig() {
  const required = [
    ["DISCORD_BOT_TOKEN", CONFIG.discordToken],
    ["DISCORD_GUILD_ID", CONFIG.guildId],
    ["X_CONSUMER_KEY", CONFIG.xConsumerKey],
    ["X_CONSUMER_SECRET", CONFIG.xConsumerSecret],
    ["X_ACCESS_TOKEN", CONFIG.xAccessToken],
    ["X_ACCESS_TOKEN_SECRET", CONFIG.xAccessTokenSecret],
  ];
  const missing = required
    .filter(([, val]) => !val || val.includes("วาง_"))
    .map(([name]) => name);

  if (missing.length > 0) {
    console.error("❌ กรุณาใส่ค่าต่อไปนี้ในไฟล์ .env ให้ครบก่อนรันบอท:");
    for (const name of missing) {
      console.error(`   - ${name}`);
    }
    process.exit(1);
  }
}

validateConfig();

const xApi = new XApiClient({
  consumerKey: CONFIG.xConsumerKey,
  consumerSecret: CONFIG.xConsumerSecret,
  accessToken: CONFIG.xAccessToken,
  accessTokenSecret: CONFIG.xAccessTokenSecret,
});
const myXUserId = xApi.getMyUserId();
const store = new StateStore();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

let isPolling = false;
let lastPollAt = null;
let pollTimer = null;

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

function extractCustomerIdFromConv(convId, fallbackSenderId) {
  if (fallbackSenderId && fallbackSenderId !== myXUserId) {
    return fallbackSenderId;
  }
  // 1-on-1 conversation ID บน X มีรูปแบบ "<userId1>-<userId2>"
  const parts = String(convId || "").split("-");
  if (parts.length === 2 && myXUserId) {
    const other = parts.find((p) => p !== myXUserId);
    if (other && /^\d+$/.test(other)) return other;
  }
  return fallbackSenderId || "";
}

async function resolveUser(userId) {
  if (!userId) return { id: "", name: "ผู้ใช้ X", username: "", profile_image_url: "" };

  const cached = store.getCachedUser(userId);
  if (cached) return cached;

  try {
    const user = await xApi.getUserById(userId);
    if (user) {
      const info = {
        id: user.id || userId,
        name: user.name || user.username || `User ${userId}`,
        username: user.username || "",
        profile_image_url: user.profile_image_url || "",
      };
      store.setCachedUser(userId, info);
      return info;
    }
  } catch (err) {
    console.warn(`⚠️ ดึงข้อมูลผู้ใช้ X (${userId}) ไม่สำเร็จ:`, err.message);
  }

  return { id: userId, name: `User ${userId}`, username: "", profile_image_url: "" };
}

function parseConvIdFromTopic(topic) {
  const match = String(topic || "").match(/Conv:\s*([A-Za-z0-9_-]+)/);
  return match ? match[1] : null;
}

// ================= จัดการหมวดหมู่และห้องแชทของลูกค้า =================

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
          "› หากแนบรูปหรือไฟล์ใน Discord บอทจะส่งลิงก์ไฟล์ให้ลูกค้า",
        ].join("\n"),
      },
      {
        name: "▸ 03  โน้ตภายในทีม",
        value:
          "› พิมพ์ `//` นำหน้าข้อความ เช่น `// เคสนี้เช็กยอดให้แล้ว` บอทจะไม่ส่งข้อความนี้ไปหาลูกค้า",
      },
      {
        name: "▸ 04  คำสั่งทั้งหมด",
        value: [
          "› `!close`  —  ลบ/ปิดห้องลูกค้าเมื่อจบเคส *(หากทักมาใหม่ บอทจะเปิดห้องใหม่ให้เอง)*",
          "› `!info`  —  ดูข้อมูลลูกค้าและลิงก์เปิดแชทบน X",
          "› `!ping`  —  เช็กสถานะบอทและรอบอัปเดตล่าสุด",
          "› `!guide`  —  ส่งคู่มือนี้ซ้ำอีกครั้ง",
        ].join("\n"),
      },
      {
        name: "▸ 05  ซิงก์ข้อความจากแอป X",
        value:
          "› หากมีทีมงานตอบลูกค้าจากแอปหรือเว็บ X โดยตรง บอทจะดึงข้อความนั้นมาแสดงในห้องลูกค้าด้วย (`↳ ตอบกลับจากแอป X`) เพื่อไม่ให้ตอบซ้ำ",
      }
    )
    .setFooter({
      text: `UTWO-DM  ·  อัปเดตอัตโนมัติทุก ${CONFIG.pollIntervalSec} วินาที`,
    })
    .setTimestamp();
}

async function ensureGuideChannel(guild, category) {
  const savedId = store.getGuideChannelId();
  if (savedId) {
    try {
      const existing = await guild.channels.fetch(savedId);
      if (existing && existing.type === ChannelType.GuildText) {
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
      return ch;
    }
  }

  // สร้างห้องคู่มือใหม่ (ให้สมาชิกอ่านได้อย่างเดียว เพื่อไม่ให้คู่มือโดนข้อความอื่นดันหาย)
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
  // 1) เช็กจาก mapping ที่บันทึกไว้
  const mapping = store.getChannelMappingByConv(convId);
  if (mapping && mapping.channelId) {
    try {
      const ch = await guild.channels.fetch(mapping.channelId);
      if (ch && ch.type === ChannelType.GuildText) {
        return { channel: ch, isNew: false };
      }
    } catch {
      // ห้องเดิมถูกลบไปแล้ว จะสร้างห้องใหม่ด้านล่าง
    }
  }

  const category = await ensureCategory(guild);

  // 2) ค้นหาห้องเดิมของลูกค้าคนนี้ในเซิร์ฟเวอร์ (กันสร้างซ้ำเวลารีเซ็ต/Redeploy)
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

  // 3) สร้างห้องใหม่เฉพาะลูกค้าคนนี้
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
        `› **ปิดห้อง**  —  พิมพ์ \`!close\` *(หากทักมาใหม่ บอทจะเปิดห้องใหม่ให้เอง)*`,
        `› **ดูข้อมูลแชท**  —  พิมพ์ \`!info\``,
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

// ================= ดึง DM จาก X เข้า Discord =================

async function pollXDirectMessages(guild) {
  if (isPolling) return;
  isPolling = true;

  try {
    const { rateLimited, events } = await xApi.getRecentDmEvents(CONFIG.maxDmResults);
    lastPollAt = new Date();

    if (rateLimited) {
      console.warn("⚠️ โดน X API Rate Limit (429) — รอรอบถัดไป");
      return;
    }

    // รันครั้งแรก: ข้ามข้อความเก่าทั้งหมด จะได้ไม่สร้างห้องเก่ารัว ๆ
    if (!store.isInitialized()) {
      const ids = events.map((ev) => ev.id).filter(Boolean);
      store.markManyProcessed(ids);
      store.setInitialized();
      console.log(`✅ เริ่มต้นระบบสำเร็จ (ข้ามข้อความ DM เดิม ${ids.length} รายการ)`);
      return;
    }

    // เรียงจากเก่าไปใหม่
    const unseen = events
      .filter((ev) => ev && ev.id && !store.hasProcessed(ev.id))
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

    if (unseen.length === 0) return;

    console.log(`📩 พบ DM ใหม่ ${unseen.length} รายการ`);

    for (const ev of unseen) {
      const convId = ev.dm_conversation_id;
      const isSelf = Boolean(myXUserId && ev.sender_id === myXUserId);

      // กรณีเราตอบลูกค้าเองจากแอป X / เว็บ X (ไม่ได้ตอบผ่าน Discord)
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
                  .setDescription(truncate(ev.text || "↳ ส่งรูปภาพหรือไฟล์แนบ", 3500))
                  .setFooter({ text: "UTWO-DM" })
                  .setTimestamp(ev.created_at ? new Date(ev.created_at) : new Date());
                await ch.send({ embeds: [selfEmbed] });
              }
            } catch (err) {
              console.warn("[UTWO-DM] ส่งประวัติการตอบจากแอป X ไม่สำเร็จ:", err.message);
            }
          }
        }
        store.markProcessed(ev.id);
        continue;
      }

      // ข้อความใหม่จากลูกค้า
      const customerId = extractCustomerIdFromConv(convId, ev.sender_id);
      const customer = await resolveUser(customerId);
      const { channel } = await ensureCustomerChannel(guild, convId, customer);

      const senderLabel = customer.username
        ? `${customer.name} (@${customer.username})`
        : customer.name;
      const chatUrl = `https://x.com/messages/${convId}`;

      let text = String(ev.text || "").trim();
      const hasAttachments =
        ev.attachments &&
        ((ev.attachments.media_keys && ev.attachments.media_keys.length > 0) ||
          (ev.attachments.card_ids && ev.attachments.card_ids.length > 0));

      if (hasAttachments) {
        text = text
          ? `${text}\n\n↳ มีรูปภาพหรือไฟล์แนบ — กดหัวข้อเพื่อเปิดดูบน X`
          : "↳ ลูกค้าส่งรูปภาพหรือไฟล์แนบ — กดหัวข้อเพื่อเปิดดูบน X";
      }
      if (!text) text = "(ไม่มีข้อความ)";

      const dmEmbed = new EmbedBuilder()
        .setColor(0x18181b)
        .setAuthor({
          name: senderLabel,
          iconURL: customer.profile_image_url || undefined,
          url: customer.username ? `https://x.com/${customer.username}` : chatUrl,
        })
        .setTitle("▸ ข้อความใหม่")
        .setURL(chatUrl)
        .setDescription(truncate(text, 3800))
        .setTimestamp(ev.created_at ? new Date(ev.created_at) : new Date())
        .setFooter({ text: "UTWO-DM  ·  พิมพ์ตอบได้เลย  |  ใส่ // เพื่อคุยกันเอง" });

      const messagePayload = {
        embeds: [dmEmbed],
        allowedMentions: {
          parse: [],
          roles: CONFIG.mentionRoleId ? [CONFIG.mentionRoleId] : [],
        },
      };
      if (CONFIG.mentionRoleId) {
        messagePayload.content = `<@&${CONFIG.mentionRoleId}>`;
      }

      await channel.send(messagePayload);
      store.markProcessed(ev.id);
    }
  } catch (err) {
    console.error("❌ เกิดข้อผิดพลาดตอนเช็ก X DM:", err.message);
  } finally {
    isPolling = false;
  }
}

// ================= รับข้อความจาก Discord ส่งกลับเข้า X DM =================

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.guild) return;
  if (message.guild.id !== CONFIG.guildId) return;

  const rawText = String(message.content || "").trim();

  // คำสั่งเช็กสถานะบอท / ส่งคู่มือซ้ำ (พิมพ์ได้ทุกห้อง)
  if (rawText === "!ping") {
    const lastStr = lastPollAt
      ? lastPollAt.toLocaleTimeString("th-TH", { timeZone: "Asia/Bangkok" })
      : "ยังไม่ได้เช็ก";
    await message.reply(
      `◈ **UTWO-DM**  ┃  ออนไลน์ปกติ  ·  เช็กทุก ${CONFIG.pollIntervalSec} วินาที *(ล่าสุด: ${lastStr})*`
    );
    return;
  }

  if (rawText === "!guide") {
    await message.channel.send({ embeds: [buildGuideEmbed()] });
    return;
  }

  // เช็กว่าห้องนี้เป็นห้องลูกค้า X DM หรือไม่
  let convId = store.getConvIdByChannel(message.channel.id);
  if (!convId && message.channel.topic) {
    convId = parseConvIdFromTopic(message.channel.topic);
    if (convId) {
      store.linkConvChannel(convId, message.channel.id);
    }
  }
  if (!convId) return;

  // คุยกันเองในทีม (ขึ้นต้นด้วย //) → ไม่ส่งไปหาลูกค้า
  if (rawText.startsWith("//")) return;

  // คำสั่งปิดห้องลูกค้า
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

  // คำสั่งดูข้อมูลลูกค้า
  if (rawText === "!info") {
    const mapping = store.getChannelMappingByConv(convId) || {};
    const label = mapping.customerUsername
      ? `${mapping.customerName} (@${mapping.customerUsername})`
      : mapping.customerName || "ไม่ทราบชื่อ";
    const chatUrl = `https://x.com/messages/${convId}`;
    await message.reply(
      [
        `◈ **ลูกค้า** : ${label}`,
        `› **แชทบน X** : ${chatUrl}`,
        `› **วิธีใช้** : พิมพ์ตอบปกติเพื่อส่งไป X  |  ใส่ \`//\` เพื่อคุยกันเอง  |  ปิดห้องพิมพ์ \`!close\``,
      ].join("\n")
    );
    return;
  }

  // เตรียมข้อความที่จะส่งไป X DM (รวมลิงก์ไฟล์แนบถ้ามีการส่งรูปใน Discord)
  const parts = [];
  if (rawText) parts.push(rawText);
  if (message.attachments && message.attachments.size > 0) {
    for (const att of message.attachments.values()) {
      if (att.url) parts.push(att.url);
    }
  }

  const replyText = parts.join("\n").trim();
  if (!replyText) return;

  if (replyText.length > 10000) {
    await message.reply("✕ **ส่งไม่สำเร็จ** : ข้อความยาวเกินลิมิตของ X DM (สูงสุด 10,000 ตัวอักษร)");
    return;
  }

  try {
    const sent = await xApi.sendDmReply(convId, replyText);
    if (sent && sent.dm_event_id) {
      // บันทึก ID ที่เพิ่งส่งไว้ทันที กันรอบ Poll ถัดไปส่งซ้ำกลับมา
      store.markProcessed(sent.dm_event_id);
    }
    await message.react("\u2714\uFE0F").catch(() => {});
    console.log(
      `[UTWO-DM] ส่งตอบกลับเข้า X DM (${convId}) โดย ${message.author.tag}`
    );
  } catch (err) {
    await message.reply(`✕ **ส่งไม่สำเร็จ** : \`${err.message}\``);
    console.error("[UTWO-DM] ส่งตอบกลับ X DM ไม่สำเร็จ:", err.message);
  }
});

// ล้าง mapping อัตโนมัติถ้าแอดมินกดลบห้องเอง
client.on(Events.ChannelDelete, (channel) => {
  if (store.getConvIdByChannel(channel.id)) {
    store.unlinkChannel(channel.id);
    console.log(`🧹 ล้างข้อมูลห้องที่ถูกลบแล้ว: ${channel.id}`);
  }
});

// พอบอทถูกเชิญเข้าเซิร์ฟเวอร์ สร้างหมวดหมู่ + ห้องคู่มือให้อัตโนมัติทันที
client.on(Events.GuildCreate, async (guild) => {
  if (guild.id !== CONFIG.guildId) return;
  try {
    const category = await ensureCategory(guild);
    await ensureGuideChannel(guild, category);
  } catch (err) {
    console.error("❌ สร้างห้องคู่มือตอนเข้าเซิร์ฟไม่สำเร็จ:", err.message);
  }
});

// ================= เริ่มทำงาน =================

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`🤖 บอทออนไลน์แล้วในชื่อ: ${readyClient.user.tag}`);

  let guild;
  try {
    guild = await readyClient.guilds.fetch(CONFIG.guildId);
  } catch (err) {
    console.error(
      `❌ ไม่พบเซิร์ฟเวอร์ ID ${CONFIG.guildId} — กรุณาเช็กว่าเชิญบอทเข้าเซิร์ฟเวอร์แล้วและใส่ DISCORD_GUILD_ID ถูกต้อง:`,
      err.message
    );
    process.exit(1);
  }

  const category = await ensureCategory(guild);
  await ensureGuideChannel(guild, category);

  // เช็ก X DM ทันที 1 รอบ แล้วตั้งรอบเช็กอัตโนมัติ
  await pollXDirectMessages(guild);
  pollTimer = setInterval(
    () => pollXDirectMessages(guild),
    CONFIG.pollIntervalSec * 1000
  );
  console.log(
    `⏱️ เริ่มดัก X DM อัตโนมัติทุก ${CONFIG.pollIntervalSec} วินาทีในเซิร์ฟเวอร์ "${guild.name}"`
  );
});

process.on("SIGINT", () => {
  if (pollTimer) clearInterval(pollTimer);
  client.destroy();
  process.exit(0);
});

client.login(CONFIG.discordToken);
