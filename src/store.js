const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "..", "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const MAX_PROCESSED_IDS = 2000;
const PROCESSED_TTL_MS = 14 * 24 * 60 * 60 * 1000;

function createDefaultState() {
  return {
    initialized: false,
    categoryId: null,
    guideChannelId: null,
    processedIds: {},
    convNewestEvent: {},
    convToChannel: {},
    channelToConv: {},
    users: {},
    oauth2: null,
  };
}

class StateStore {
  constructor() {
    this.state = this.load();
  }

  load() {
    try {
      if (!fs.existsSync(STATE_FILE)) return createDefaultState();
      const raw = fs.readFileSync(STATE_FILE, "utf8");
      return { ...createDefaultState(), ...JSON.parse(raw) };
    } catch (err) {
      console.warn("อ่านไฟล์ data/state.json ไม่ได้ เริ่มสร้างใหม่:", err.message);
      return createDefaultState();
    }
  }

  save() {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    this.pruneProcessed();
    const json = JSON.stringify(this.state, null, 2);
    const tmpFile = STATE_FILE + ".tmp";
    try {
      fs.writeFileSync(tmpFile, json, "utf8");
      fs.renameSync(tmpFile, STATE_FILE);
    } catch (err) {
      // Fallback บน Windows/บาง container ที่ rename ทับไฟล์เดิมอาจติด EPERM/EBUSY
      fs.writeFileSync(STATE_FILE, json, "utf8");
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
    }
  }

  pruneProcessed() {
    const cutoff = Date.now() - PROCESSED_TTL_MS;
    const entries = Object.entries(this.state.processedIds)
      .filter(([, ts]) => ts >= cutoff)
      .sort((a, b) => a[1] - b[1]);

    const trimmed =
      entries.length > MAX_PROCESSED_IDS
        ? entries.slice(-MAX_PROCESSED_IDS)
        : entries;
    this.state.processedIds = Object.fromEntries(trimmed);
  }

  isInitialized() {
    return Boolean(this.state.initialized);
  }

  setInitialized() {
    this.state.initialized = true;
    this.save();
  }

  getCategoryId() {
    return this.state.categoryId;
  }

  setCategoryId(categoryId) {
    this.state.categoryId = categoryId;
    this.save();
  }

  getGuideChannelId() {
    return this.state.guideChannelId || null;
  }

  setGuideChannelId(channelId) {
    this.state.guideChannelId = channelId;
    this.save();
  }

  hasProcessed(eventId) {
    return Boolean(this.state.processedIds[eventId]);
  }

  markProcessed(eventId) {
    this.state.processedIds[eventId] = Date.now();
    this.save();
  }

  markManyProcessed(eventIds) {
    const now = Date.now();
    for (const id of eventIds) {
      if (id) this.state.processedIds[id] = now;
    }
    this.save();
  }

  getCachedUser(userId) {
    return this.state.users[userId] || null;
  }

  setCachedUser(userId, userInfo) {
    this.state.users[userId] = userInfo;
    this.save();
  }

  getChannelMappingByConv(convId) {
    return this.state.convToChannel[convId] || null;
  }

  getConvIdByChannel(channelId) {
    return this.state.channelToConv[channelId] || null;
  }

  linkConvChannel(convId, channelId, customerInfo = {}) {
    // ลบ mapping เก่าของ convId นี้ (ถ้าเคยมีห้องเดิมที่ถูกลบไปแล้ว)
    const old = this.state.convToChannel[convId];
    if (old && old.channelId && old.channelId !== channelId) {
      delete this.state.channelToConv[old.channelId];
    }

    this.state.convToChannel[convId] = {
      channelId,
      customerId: customerInfo.id || (old && old.customerId) || "",
      customerName: customerInfo.name || (old && old.customerName) || "",
      customerUsername:
        customerInfo.username || (old && old.customerUsername) || "",
      updatedAt: Date.now(),
    };
    this.state.channelToConv[channelId] = convId;
    this.save();
  }

  unlinkChannel(channelId) {
    const convId = this.state.channelToConv[channelId];
    if (convId) {
      delete this.state.convToChannel[convId];
    }
    delete this.state.channelToConv[channelId];
    this.save();
  }

  getConvNewestEvent(convId) {
    return (this.state.convNewestEvent && this.state.convNewestEvent[convId]) || null;
  }

  setConvNewestEvent(convId, eventId) {
    if (!this.state.convNewestEvent) this.state.convNewestEvent = {};
    this.state.convNewestEvent[convId] = String(eventId || "");
    this.save();
  }

  setManyConvNewestEvents(pairs) {
    if (!this.state.convNewestEvent) this.state.convNewestEvent = {};
    for (const [convId, eventId] of pairs) {
      if (convId && eventId) {
        this.state.convNewestEvent[convId] = String(eventId);
      }
    }
    this.save();
  }

  markProcessedBatchAndNewest(convId, eventId, processedEventIds = []) {
    const now = Date.now();
    for (const id of processedEventIds) {
      if (id) this.state.processedIds[String(id)] = now;
    }
    if (convId && eventId) {
      if (!this.state.convNewestEvent) this.state.convNewestEvent = {};
      this.state.convNewestEvent[convId] = String(eventId);
    }
    this.save();
  }

  getOAuth2Tokens() {
    return this.state.oauth2 || null;
  }

  setOAuth2Tokens(tokens) {
    this.state.oauth2 = { ...tokens, updatedAt: Date.now() };
    this.save();
  }
}

module.exports = { StateStore };
