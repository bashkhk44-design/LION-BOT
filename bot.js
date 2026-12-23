
const { Bot, Keyboard, InlineKeyboard } = require("grammy");
const fs = require("fs");
const path = require("path");
const { validatePaymentReference } = require("./payment-reference");
const sitePolicy = require("./site-account-policy");
const transactionPolicy = require("./transaction-policy");
const { appendAuditEvent } = require("./audit-log");
const { summarizeInboxRecord } = require("./inbox-diagnostics");

// ================= CONFIG =================

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_ID = process.env.ADMIN_ID || "5113787057";

const WEBSITE_URL = process.env.WEBSITE_URL || "https://eaglebet99.com/";
const REQUIRED_CHANNEL = process.env.REQUIRED_CHANNEL || "@Lion_Games_2026_Channel";
const REQUIRED_CHANNEL_URL = process.env.REQUIRED_CHANNEL_URL || "https://t.me/Lion_Games_2026_Channel";

const PAYMENTS = {
  sham_syp: "46d690b623b41d959bd438568e5cd913",
  sham_usd: "46d690b623b41d959bd438568e5cd913",
  syriatel: "85370602",
};

if (!TOKEN || !ADMIN_ID || !/^\d+$/.test(ADMIN_ID)) {
  throw new Error("TELEGRAM_BOT_TOKEN or numeric ADMIN_ID is missing.");
}

const bot = new Bot(TOKEN);

// ================= DATABASE =================

const DB_FILE = path.join(__dirname, "lion_database.json");

let db = {
  players: {},
  deposits: {},
  withdrawals: {},
  counters: { deposit: 1000, withdrawal: 2000 },
  support: {}
};

if (fs.existsSync(DB_FILE)) {
  try {
    db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, "utf8")) };
  } catch (e) {
    console.error("Database loading error. Refusing to start to protect existing player data:", e.message);
    process.exit(1);
  }
}

// Legacy schema guard: never start with an old "users" database as an empty "players" database.
// The legacy account names and transaction records need an explicit, reviewed migration.
if (db.users && typeof db.users === "object" && !Array.isArray(db.users) && Object.keys(db.users).length > 0) {
  console.error("Legacy database detected (users). Startup stopped to prevent an empty player registry. Back up lion_database.json and run a reviewed migration before starting.");
  process.exit(1);
}

if (!db.players || typeof db.players !== "object" || Array.isArray(db.players)) {
  console.error("Invalid player database structure. Startup stopped to protect existing data.");
  process.exit(1);
}

db.audit = Array.isArray(db.audit) ? db.audit : [];
db.pendingInvites = db.pendingInvites || {};
db.support = db.support || {};
db.acceptedTerms = db.acceptedTerms || {};
db.outbox = db.outbox || {};
db.inbox = db.inbox || {};
db.counters = db.counters || { deposit: 1000, withdrawal: 2000 };
if (!Number.isInteger(db.counters.outbox)) db.counters.outbox = 0;

function recordAdminDecision(entityType, requestId, action, actorId, occurredAt) {
  return appendAuditEvent(db, { entityType, requestId, action, actorId, occurredAt });
}

// Keep the last successfully persisted snapshot so a failed write cannot leave
// uncommitted transaction mutations active in memory.
let lastPersistedDB = JSON.stringify(db);

function saveDB() {
  const temp = DB_FILE + ".tmp";
  const serialized = JSON.stringify(db, null, 2);
  try {
    fs.writeFileSync(temp, serialized);
    fs.renameSync(temp, DB_FILE);
    lastPersistedDB = serialized;
  } catch (error) {
    // Roll back the in-memory database to the last durable snapshot.
    db = JSON.parse(lastPersistedDB);
    throw error;
  }
}

// Transaction notifications are persisted with their business-state change.
// Delivery is at-least-once: a crash after Telegram accepts a message but
// before "sent" is persisted can still cause a duplicate notification.
function queueTransactionNotification(chatId, text, options = {}, supportPlayerId = null) {
  const id = "OUT-" + (++db.counters.outbox);
  db.outbox[id] = {
    id,
    chatId: String(chatId),
    text,
    options,
    supportPlayerId: supportPlayerId == null ? null : String(supportPlayerId),
    status: "pending",
    attempts: 0,
    createdAt: new Date().toISOString()
  };
  return id;
}

let outboxFlushRunning = false;

async function flushTransactionOutbox() {
  if (outboxFlushRunning) return;
  outboxFlushRunning = true;
  try {
    for (const item of Object.values(db.outbox || {})) {
      if (!item || item.status === "sent") continue;
      if (item.status === "sending") item.status = "pending";
      if (item.status !== "pending") continue;

      item.status = "sending";
      item.attempts = (Number(item.attempts) || 0) + 1;
      item.lastAttemptAt = new Date().toISOString();
      saveDB();

      try {
        const sent = await bot.api.sendMessage(
          Number(item.chatId),
          item.text,
          item.options || {}
        );
        item.status = "sent";
        item.sentAt = new Date().toISOString();
        item.telegramMessageId = sent?.message_id ?? null;
        delete item.lastError;
        if (item.supportPlayerId && sent?.message_id != null) {
          db.support[String(sent.message_id)] = item.supportPlayerId;
        }
        saveDB();
      } catch (error) {
        // saveDB may have rolled the in-memory object back; always re-read it.
        const current = db.outbox?.[item.id];
        if (current) {
          current.status = "pending";
          current.lastError = String(error?.error_code || error?.name || "delivery_failed").slice(0, 80);
          saveDB();
        }
        break;
      }
    }
  } finally {
    outboxFlushRunning = false;
  }
}

// Recover work interrupted while a message was being sent by the previous process.
let recoveredOutbox = false;
for (const item of Object.values(db.outbox)) {
  if (item && item.status === "sending") {
    item.status = "pending";
    recoveredOutbox = true;
  }
}
if (recoveredOutbox) saveDB();

// Durable Telegram update inbox. Raw payloads are retained only while incomplete.
async function recoverReceivedInboxUpdates() {
  const pending = Object.values(db.inbox || {})
    .filter(item => item && item.status === "received" && item.update)
    .sort((a, b) => a.updateId - b.updateId);
  for (const item of pending) {
    try {
      await bot.handleUpdate(item.update);
    } catch (error) {
      console.error("Inbox recovery stopped for update", item.updateId,
        String(error?.error_code || error?.name || "processing_failed"));
    }
  }

  const parked = Object.values(db.inbox || {})
    .filter(item => item && (item.status === "processing" || item.status === "failed")).length;
  if (parked) {
    console.error("Inbox has", parked,
      "interrupted/failed update(s) retained for manual review; they were not replayed.");
  }
}

bot.use(async (ctx, next) => {
  const update = ctx.update;
  const updateId = update && update.update_id;
  if (!Number.isSafeInteger(updateId)) return next();

  // Password-entry updates are deliberately excluded from the durable inbox so plaintext credentials never reach lion_database.json.
  const incomingUserId = update.message?.from?.id;
  if (incomingUserId != null && sessions.get(incomingUserId)?.step === "register_password") return next();

  const key = String(updateId);
  const existing = db.inbox[key];
  if (existing?.status === "completed") return;
  if (existing && existing.status !== "received") {
    console.error("Duplicate Telegram update is parked in inbox:", key, existing.status);
    return;
  }

  if (!existing) {
    db.inbox[key] = {
      updateId,
      status: "received",
      receivedAt: new Date().toISOString(),
      update
    };
    saveDB();
  }

  const current = db.inbox[key];
  current.status = "processing";
  current.startedAt = new Date().toISOString();
  saveDB();

  try {
    await next();
    const completed = db.inbox[key];
    if (completed) {
      completed.status = "completed";
      completed.completedAt = new Date().toISOString();
      delete completed.update;
      delete completed.lastError;
      saveDB();
    }
  } catch (error) {
    const failed = db.inbox[key];
    if (failed) {
      failed.status = "failed";
      failed.lastError = String(error?.error_code || error?.name || "processing_failed").slice(0, 80);
      saveDB();
    }
    throw error;
  }
});

// Legacy syp/usd fields are retained in storage for data preservation.
// They are not read by the player interface or used for transactions.

const sessions = new Map();
const pendingBroadcasts = new Map();

async function isRequiredChannelMember(userId) {
  try {
    const member = await bot.api.getChatMember(REQUIRED_CHANNEL, userId);
    return ["member", "administrator", "creator"].includes(member.status) ||
      (member.status === "restricted" && member.is_member === true);
  } catch (error) {
    console.error("Required channel membership check failed:", String(error?.error_code || error?.name || "telegram_api_error"));
    return false;
  }
}

function subscriptionKeyboard() {
  return new InlineKeyboard()
    .url("📢 اشترك بالقناة", REQUIRED_CHANNEL_URL)
    .row()
    .text("🔄 تحقق من الاشتراك", "check_channel_subscription");
}

async function promptChannelSubscription(ctx) {
  const message = "🔒 لاستخدام البوت، يجب الاشتراك أولاً بالقناة الرسمية ثم الضغط على «تحقق من الاشتراك».";
  await ctx.reply(message, { reply_markup: subscriptionKeyboard() });
}

bot.use(async (ctx, next) => {
  const userId = ctx.from?.id;
  if (userId == null || String(userId) === ADMIN_ID) return next();

  const text = ctx.message?.text || "";
  const callbackData = ctx.callbackQuery?.data || "";
  if (text.startsWith("/start") || text.startsWith("/id") ||
      callbackData === "check_channel_subscription") return next();

  if (!(await isRequiredChannelMember(userId))) {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: "اشترك بالقناة أولاً ثم أعد التحقق." });
    await promptChannelSubscription(ctx);
    return;
  }
  return next();
});

// Registration passwords stay in memory only; never persist them in lion_database.json.
// They expire after 30 minutes and are lost if the bot process restarts.
const pendingRegistrationCredentials = new Map();
const REGISTRATION_CREDENTIAL_TTL_MS = 30 * 60 * 1000;

const METHODS = {
  sham_syp: {
    name: "شام كاش - ليرة سورية",
    currency: "SYP",
    address: PAYMENTS.sham_syp
  },
  sham_usd: {
    name: "شام كاش - دولار",
    currency: "USD",
    address: PAYMENTS.sham_usd
  },
  syriatel: {
    name: "سيرياتيل كاش",
    currency: "SYP",
    address: PAYMENTS.syriatel
  },
};

// ================= KEYBOARDS =================

function mainKeyboard() {
  return new Keyboard()
    .text("👤 إنشاء حساب").text("💸 سحب من الحساب").row()
    .text("💳 شحن الحساب").text("🌐 الموقع")
    .resized();
}

function paymentKeyboard() {
  return new Keyboard()
    .text("شام كاش - ليرة").text("شام كاش - دولار").row()
    .text("سيرياتيل كاش").text("🏠 القائمة الرئيسية")
    .resized();
}

function currencyKeyboard() {
  return new Keyboard()
    .text("الليرة السورية").text("الدولار").row()
    .text("🏠 القائمة الرئيسية")
    .resized();
}

function cancelKeyboard() {
  return new Keyboard()
    .text("إلغاء")
    .resized();
}

function getPlayer(id) {
  return db.players[String(id)];
}

function getAccountId(id) {
  return getPlayer(id)?.accountId || "غير مسجل";
}

function hasApprovedSiteAccount(id) {
  const player = getPlayer(id);
  return player?.siteLink?.status === "approved" && Boolean(player.siteLink.username);
}

function money(amount, currency) {
  return currency === "SYP"
    ? `${amount.toLocaleString("en-US")} ل.س`
    : `${amount.toFixed(2)} $`;
}

function isAdmin(ctx) {
  return String(ctx.from?.id) === ADMIN_ID;
}

async function notifyAdmin(text, keyboard, playerTelegramId) {
  const sent = await bot.api.sendMessage(
    Number(ADMIN_ID),
    text,
    { reply_markup: keyboard }
  );

  if (playerTelegramId) {
    db.support[String(sent.message_id)] = String(playerTelegramId);
    saveDB();
  }

  return sent;
}

// ================= START & TERMS =================

if (!db.acceptedTerms) db.acceptedTerms = {};

const TERMS_TEXT = `🦅 أهلاً بك في BOSS EAGLE BET

📜 قوانين استخدام البوت:

1. يُسمح بحساب واحد لكل مستخدم.
2. يجب إدخال بيانات صحيحة عند التسجيل.
3. تأكد من صحة بيانات الشحن.
4. تخضع عمليات الشحن والسحب للمراجعة.
5. يمنع التلاعب بالأرصدة.
6. حافظ على سرية كلمة المرور.
7. مكافأة الشحن 20% تُضاف يدوياً من الإدارة بعد مراجعة عملية الشحن.
8. عمولة السحب 0%.

⚠️ بالضغط على موافق، أنت تقر بقبول القوانين.

🦅 BOSS EAGLE BET`;

bot.command("start", async (ctx) => {
  sessions.delete(ctx.from.id);
  const id = String(ctx.from.id);
  const payload = String(ctx.match || "").trim();

  if (payload.startsWith("invite_") && !db.players[id]) {
    const token = payload.slice(7);
    try {
      const agentsFile = path.join(__dirname, "admin", "data", "agents.json");
      const data = JSON.parse(fs.readFileSync(agentsFile, "utf8"));
      const cashier = (data.agents || []).find(a =>
        a.role === "CASHIER" && a.active === true &&
        a.inviteToken === token
      );

      if (cashier) {
        db.pendingInvites[id] = cashier.id;
        saveDB();
      }
    } catch (e) {
      console.error("Invite validation error:", e.message);
    }
  }

  if (!(await isRequiredChannelMember(ctx.from.id))) {
    return promptChannelSubscription(ctx);
  }

  if (db.acceptedTerms[id]) {
    return ctx.reply(
      "🦅 أهلاً بعودتك إلى BOSS EAGLE BET",
      { reply_markup: mainKeyboard(ctx.from.id) }
    );
  }

  const keyboard = new InlineKeyboard()
    .text("✅ موافق، أتابع", "accept_terms");

  await ctx.reply(TERMS_TEXT, { reply_markup: keyboard });
});


bot.callbackQuery("check_channel_subscription", async (ctx) => {
  if (!(await isRequiredChannelMember(ctx.from.id))) {
    await ctx.answerCallbackQuery({ text: "لم يتم العثور على اشتراكك بعد." });
    return promptChannelSubscription(ctx);
  }

  await ctx.answerCallbackQuery({ text: "تم التحقق من اشتراكك." });
  const id = String(ctx.from.id);
  if (db.acceptedTerms[id]) {
    return ctx.reply("🦅 أهلاً بعودتك إلى BOSS EAGLE BET", {
      reply_markup: mainKeyboard()
    });
  }

  return ctx.reply(TERMS_TEXT, {
    reply_markup: new InlineKeyboard().text("✅ موافق، أتابع", "accept_terms")
  });
});

bot.callbackQuery("accept_terms", async (ctx) => {
  const id = String(ctx.from.id);

  db.acceptedTerms[id] = true;
  saveDB();

  await ctx.answerCallbackQuery({
    text: "تم قبول قوانين الاستخدام"
  });

  await ctx.reply(
    "🦅 تم قبول القوانين بنجاح. أهلاً بك في BOSS EAGLE BET!",
    { reply_markup: mainKeyboard(ctx.from.id) }
  );
});

bot.command("id", async (ctx) => {
  await ctx.reply(`Telegram ID الخاص بك:\n${ctx.from.id}`);
});

// ================= BOT COMMANDS =================

bot.command("help", async (ctx) => {
  await ctx.reply("🦅 ماسا إيغل بيت\n\n/account - حسابي ومعلومات العضوية\n/history - سجل طلباتي\n/deposit - طلب شحن حساب الموقع\n/withdraw - طلب سحب من حساب الموقع\n/support - التواصل مع الدعم", { reply_markup: mainKeyboard(ctx.from.id) });
});

bot.command("history", async (ctx) => {
  const id = String(ctx.from.id);
  const entries = [
    ...Object.values(db.deposits || {}).filter(item => String(item.telegramId) === id).map(item => ({ ...item, kind: "شحن" })),
    ...Object.values(db.withdrawals || {}).filter(item => String(item.telegramId) === id).map(item => ({ ...item, kind: "سحب" }))
  ].sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))).slice(0, 10);

  if (!entries.length) {
    return ctx.reply("📋 لا توجد لديك طلبات شحن أو سحب سابقة.", { reply_markup: mainKeyboard() });
  }

  const statusLabels = { pending: "قيد المراجعة", completed: "مكتمل", rejected: "مرفوض" };
  const lines = entries.map(item => {
    const date = item.createdAt ? String(item.createdAt).slice(0, 10) : "غير محدد";
    const amount = Number.isFinite(item.amount) ? money(item.amount, item.currency) : "غير محدد";
    const status = statusLabels[item.status] || "غير معروف";
    const fee = item.kind === "سحب" && Number.isFinite(item.fee) ? "\nالعمولة: " + money(item.fee, item.currency) + " | الصافي: " + money(item.net, item.currency) : "";
    return item.kind + " | " + item.id + "\nالمبلغ: " + amount + fee + "\nالحالة: " + status + "\nالتاريخ: " + date;
  });
  return ctx.reply("📋 آخر " + entries.length + " طلبات لديك:\n\n" + lines.join("\n\n"), { reply_markup: mainKeyboard() });
});

bot.command("account", async (ctx) => {
  const player = getPlayer(ctx.from.id);
  if (!player) return ctx.reply("يجب إنشاء حساب أولاً.");
  await ctx.reply("👤 معلومات حسابك\n\nرقم حساب البوت: " + player.accountId + "\nاسم حساب الموقع: " + (player.siteLink?.username || "غير مربوط") + "\nحالة الربط: " + (player.siteLink?.status || "غير مربوط"), { reply_markup: mainKeyboard(ctx.from.id) });
});

bot.command("deposit", async (ctx) => {
  if (!getPlayer(ctx.from.id)) return ctx.reply("ابدأ بإنشاء حساب الموقع من القائمة أولاً.");
  if (!hasApprovedSiteAccount(ctx.from.id)) return ctx.reply("أنشئ حساب الموقع وانتظر موافقة الإدارة قبل طلب الشحن.");
  await ctx.reply("💳 اختر طريقة شحن حساب الموقع:", { reply_markup: paymentKeyboard() });
});

bot.command("withdraw", async (ctx) => {
  if (!getPlayer(ctx.from.id)) return ctx.reply("ابدأ بإنشاء حساب الموقع من القائمة أولاً.");
  if (!hasApprovedSiteAccount(ctx.from.id)) return ctx.reply("أنشئ حساب الموقع وانتظر موافقة الإدارة قبل طلب السحب.");
  await ctx.reply("💸 اختر عملة طلب السحب من حساب الموقع:", { reply_markup: currencyKeyboard() });
});

bot.command("support", async (ctx) => {
  sessions.set(ctx.from.id, { step: "support" });
  await ctx.reply("📞 اكتب رسالتك للدعم وسنقوم بإيصالها للإدارة.", { reply_markup: cancelKeyboard() });
});

// ================= CREATE ACCOUNT =================

bot.hears("👤 إنشاء حساب", async (ctx) => {
  const id = String(ctx.from.id);

  if (db.players[id]?.siteLink?.status === "approved") {
    return ctx.reply(`لديك حساب موقع معتمد مسبقاً: ${db.players[id].siteLink.username}`, { reply_markup: mainKeyboard() });
  }
  if (db.players[id] && !sitePolicy.canRequestSiteAccount(db.players[id])) {
    return ctx.reply("لا توجد فرصة متاحة لإنشاء حساب موقع إضافي لهذا الحساب.", { reply_markup: mainKeyboard() });
  }

  if (Object.values(db.pendingSiteRegistrations || {}).some(r => String(r.telegramId) === id && r.status === "pending")) {
    return ctx.reply("لديك طلب إنشاء حساب قيد مراجعة الكاشيرة بالفعل.", { reply_markup: mainKeyboard() });
  }
  sessions.set(ctx.from.id, { step: "register_username" });
  await ctx.reply("لإنشاء الحساب، اكتب اسم مستخدم يحتوي على أحرف إنجليزية وأرقام (3 إلى 40 خانة).", { reply_markup: cancelKeyboard() });
});


// SITE ACCOUNT LINK REMOVAL: preserve the player and all request history.
function hasPendingRequests(id) {
  const pending = obj => Object.values(obj || {}).some(r =>
    String(r.telegramId) === id && r.status === "pending"
  );
  return pending(db.deposits) || pending(db.withdrawals);
}

bot.hears("🗑️ حذف ارتباط الموقع", async ctx => {
  const id = String(ctx.from.id);
  const player = getPlayer(id);
  if (!player) return ctx.reply("ليس لديك حساب مسجل.", { reply_markup: mainKeyboard(ctx.from.id) });
  if (!sitePolicy.canDeleteSiteAccount(player)) return ctx.reply("حذف الارتباط متاح للحساب الأول المعتمد فقط ولمرة واحدة.");
  if (hasPendingRequests(id)) return ctx.reply("لا يمكن حذف ارتباط الموقع لوجود طلب شحن أو سحب قيد المراجعة.");
  sessions.set(ctx.from.id, { step: "delete_site_link_confirm" });
  const kb = new Keyboard().text("✅ تأكيد حذف ارتباط الموقع").text("❌ إلغاء الحذف").resized();
  return ctx.reply("سيتم إلغاء ارتباط حساب الموقع فقط، مع الاحتفاظ بحساب البوت ورقم العضوية وسجل الطلبات والدعم والدعوات واسم الحساب السابق. ستتاح فرصة ربط حساب بديل واحدة فقط. هل تريد المتابعة؟", { reply_markup: kb });
});

bot.hears("✅ تأكيد حذف ارتباط الموقع", async ctx => {
  const id = String(ctx.from.id);
  if (sessions.get(ctx.from.id)?.step !== "delete_site_link_confirm") return;
  const player = getPlayer(id);
  if (hasPendingRequests(id)) {
    sessions.delete(ctx.from.id);
    return ctx.reply("يوجد طلب معلّق، لا يمكن حذف ارتباط الموقع.", { reply_markup: mainKeyboard(ctx.from.id) });
  }
  const result = sitePolicy.deleteFirstSiteAccount(player);
  if (!result.ok) {
    sessions.delete(ctx.from.id);
    return ctx.reply("لم يعد حذف ارتباط الموقع متاحاً.", { reply_markup: mainKeyboard(ctx.from.id) });
  }
  saveDB();
  sessions.delete(ctx.from.id);
  return ctx.reply("تم إلغاء ارتباط حساب الموقع فقط. بقي حساب البوت وسجل الطلبات محفوظين، ويمكنك ربط حساب بديل مرة واحدة.", { reply_markup: mainKeyboard(ctx.from.id) });
});

bot.hears("❌ إلغاء الحذف", async ctx => {
  if (sessions.get(ctx.from.id)?.step === "delete_site_link_confirm") sessions.delete(ctx.from.id);
  return ctx.reply("تم إلغاء الحذف.", { reply_markup: mainKeyboard(ctx.from.id) });
});

// ================= DEPOSIT =================

bot.hears(["💳 طلب شحن الموقع", "💳 شحن الحساب"], async (ctx) => {
  if (!getPlayer(ctx.from.id)) return ctx.reply("ابدأ بإنشاء حساب الموقع من القائمة أولاً.");
  if (!hasApprovedSiteAccount(ctx.from.id)) return ctx.reply("أنشئ حساب الموقع وانتظر موافقة الإدارة قبل طلب الشحن.");
  await ctx.reply("💳 اختر طريقة شحن حساب الموقع:", { reply_markup: paymentKeyboard() });
});

bot.hears(
  ["شام كاش - ليرة", "شام كاش - دولار", "سيرياتيل كاش"],
  async (ctx) => {
    const choices = {
      "شام كاش - ليرة": "sham_syp",
      "شام كاش - دولار": "sham_usd",
      "سيرياتيل كاش": "syriatel",
    };

    const method = METHODS[choices[ctx.message.text]];

    if (!getPlayer(ctx.from.id)) return ctx.reply("ابدأ بإنشاء حساب الموقع من القائمة أولاً.");
    if (!hasApprovedSiteAccount(ctx.from.id)) return ctx.reply("أنشئ حساب الموقع وانتظر موافقة الإدارة قبل طلب الشحن.");

    if (!method.address) {
      return ctx.reply(
        "طريقة الشحن غير مهيأة حالياً. يرجى مراجعة الدعم."
      );
    }

    sessions.set(ctx.from.id, {
      step: "deposit_amount",
      method: choices[ctx.message.text]
    });

    await ctx.reply(
      `طريقة الشحن: ${method.name}\n\n` +
      `عنوان التحويل:\n${method.address}\n\n` +
      `أرسل المبلغ الذي تريد شحنه.\n` +
      `العملة: ${method.currency}\n\n` +
      `لا توجد عمولة على الشحن.`,
      { reply_markup: cancelKeyboard() }
    );
  }
);

// ================= WITHDRAW =================

bot.hears(["💸 طلب سحب من الموقع", "💸 سحب من الحساب"], async (ctx) => {
  if (!getPlayer(ctx.from.id)) return ctx.reply("ابدأ بإنشاء حساب الموقع من القائمة أولاً.");
  if (!hasApprovedSiteAccount(ctx.from.id)) return ctx.reply("أنشئ حساب الموقع وانتظر موافقة الإدارة قبل طلب السحب.");
  await ctx.reply("💸 اختر عملة طلب السحب من حساب الموقع:", { reply_markup: currencyKeyboard() });
});

bot.hears(["الليرة السورية", "الدولار"], async (ctx) => {
  if (!getPlayer(ctx.from.id)) return ctx.reply("ابدأ بإنشاء حساب الموقع من القائمة أولاً.");
  if (!hasApprovedSiteAccount(ctx.from.id)) return ctx.reply("أنشئ حساب الموقع وانتظر موافقة الإدارة قبل طلب السحب.");
  const currency = ctx.message.text === "الليرة السورية"
    ? "SYP"
    : "USD";

  sessions.set(ctx.from.id, {
    step: "withdraw_amount",
    currency
  });

  await ctx.reply(
    `أرسل مبلغ السحب بعملة ${currency === "SYP" ? "الليرة السورية" : "الدولار"}.\n\n` +
    `عمولة السحب 0% فقط.\n` +
    `سيظهر لك المبلغ الصافي قبل إرسال الطلب.`,
    { reply_markup: cancelKeyboard() }
  );
});

// ================= SUPPORT =================

bot.hears("📞 مراسلة الدعم", async (ctx) => {
  sessions.set(ctx.from.id, { step: "support" });

  await ctx.reply(
    "📞 مرحباً بك في دعم LION GAMES.\n\nاكتب رسالتك وسنقوم بإيصالها للإدارة.",
    { reply_markup: cancelKeyboard() }
  );
});

// ================= WEBSITE =================

bot.hears("🌐 الموقع", async (ctx) => {
  const keyboard = new InlineKeyboard().url("فتح موقع الألعاب", WEBSITE_URL);
  await ctx.reply("🌐 رابط موقع الألعاب:", { reply_markup: keyboard });
});

bot.hears("🔗 ربط حساب الموقع", async (ctx) => {
  const id = String(ctx.from.id);
  const player = getPlayer(id);
  if (!player) return ctx.reply("أنشئ حساب البوت أولاً حتى تتمكن من ربط حساب الموقع.");
  if (!sitePolicy.canRequestSiteAccount(player)) {
    return ctx.reply("لا توجد فرصة متاحة لربط حساب موقع آخر حالياً.", { reply_markup: mainKeyboard(ctx.from.id) });
  }
  sessions.set(ctx.from.id, { step: "site_link_username" });
  return ctx.reply("أرسل اسم المستخدم في موقع الألعاب فقط، بأحرف إنجليزية من 3 إلى 40 خانة.\nلا ترسل كلمة المرور أو رمز التحقق.", { reply_markup: cancelKeyboard() });
});

// ================= CANCEL =================

bot.hears("إلغاء", async (ctx) => {
  sessions.delete(ctx.from.id);
  await ctx.reply("تم إلغاء العملية.", {
    reply_markup: mainKeyboard(ctx.from.id)
  });
});

bot.hears("🏠 القائمة الرئيسية", async (ctx) => {
  sessions.delete(ctx.from.id);
  await ctx.reply("القائمة الرئيسية:", {
    reply_markup: mainKeyboard(ctx.from.id)
  });
});

// ================= USER MESSAGES =================

bot.on("message:text", async (ctx, next) => {
  if (isAdmin(ctx)) {
  const adminSession = sessions.get(ctx.from.id);
  if (adminSession?.step === "admin_broadcast_message") {
    sessions.delete(ctx.from.id);
    const text = String(ctx.message.text || "").trim();
    if (!text) return ctx.reply("الرسالة فارغة. ابدأ من /admin ثم اختر الإرسال الجماعي.");
    if (text.length > 4000) return ctx.reply("الرسالة طويلة جداً. الحد الأقصى 4000 حرف. ابدأ من /admin وحاول مجدداً.");
    pendingBroadcasts.set(String(ctx.from.id), { text, status: "pending" });
    const keyboard = new InlineKeyboard()
      .text("✅ تأكيد الإرسال للجميع", "admin_broadcast_confirm")
      .row()
      .text("❌ إلغاء", "admin_broadcast_cancel");
    return ctx.reply("👁️ معاينة الرسالة الجماعية:\n\n" + text + "\n\nلن تصل الرسالة للاعبين إلا بعد الضغط على تأكيد.", { reply_markup: keyboard });
  }

  }
  const id = String(ctx.from.id);
  const session = sessions.get(ctx.from.id);
  const player = getPlayer(id);
  const value = ctx.message.text.trim();

  if (!session || value.startsWith("/")) return next();

  // Website account linking: username only, pending manual ownership verification.
  if (session.step === "site_link_username") {
    if (!player) { sessions.delete(ctx.from.id); return ctx.reply("ابدأ بإنشاء حساب الموقع من القائمة أولاً."); }
    if (!sitePolicy.canRequestSiteAccount(player)) {
      sessions.delete(ctx.from.id);
      return ctx.reply("لا توجد فرصة متاحة لطلب ربط حساب موقع آخر.", { reply_markup: mainKeyboard(ctx.from.id) });
    }
    if (!sitePolicy.validSiteUsername(value)) {
      return ctx.reply("اسم المستخدم يجب أن يحتوي على أحرف إنجليزية وأرقام، من 3 إلى 40 خانة، دون مسافات أو رموز.");
    }
    const normalized = value.toLowerCase();
    const duplicate = Object.entries(db.players).some(([playerId, p]) =>
      playerId !== id && p?.siteLink?.username?.toLowerCase() === normalized && p.siteLink.status !== "rejected"
    );
    if (duplicate) return ctx.reply("اسم المستخدم هذا مرتبط أو قيد المراجعة لحساب آخر.");
    player.siteLink = { username: value, status: "pending", requestedAt: new Date().toISOString() };
    saveDB();
    sessions.delete(ctx.from.id);
    const keyboard = new InlineKeyboard().text("✅ تأكيد الملكية", "link_ok:" + id).text("❌ رفض الربط", "link_no:" + id);
    await ctx.reply("تم استلام طلب ربط الحساب. سيبقى قيد المراجعة حتى تتحقق الإدارة من ملكيتك للحساب. لا يتم جلب رصيد الموقع أو تنفيذ عمليات عليه تلقائياً.", { reply_markup: mainKeyboard(ctx.from.id) });
    await notifyAdmin(
      "🔗 طلب ربط حساب موقع\n\n" +
      "اسم المستخدم بالموقع: " + value + "\n" +
      "حساب البوت: " + player.accountId + "\n" +
      "Telegram ID: " + id + "\n" +
      "الحالة: قيد التحقق\n\n" +
      "لا تعتمد الطلب قبل التحقق المستقل من ملكية الحساب.",
      keyboard
    );
    return;
  }

  // Registration: collect only a bot display name; never request a password.
  if (session.step === "register_username") {
    if (player?.siteLink?.status === "approved") { sessions.delete(ctx.from.id); return ctx.reply("لديك حساب موقع معتمد مسبقاً.", { reply_markup: mainKeyboard() }); }
    if (player && !sitePolicy.canRequestSiteAccount(player)) { sessions.delete(ctx.from.id); return ctx.reply("لا توجد فرصة متاحة لإنشاء حساب موقع إضافي لهذا الحساب.", { reply_markup: mainKeyboard() }); }
    if (!sitePolicy.validSiteUsername(value)) return ctx.reply("اسم المستخدم يجب أن يحتوي على أحرف إنجليزية وأرقام، من 3 إلى 40 خانة، دون مسافات أو رموز.");
    const normalized = value.toLowerCase();
    const duplicate = Object.values(db.players).some(p => p?.siteLink?.username?.toLowerCase() === normalized && p.siteLink.status !== "rejected") ||
      Object.values(db.pendingSiteRegistrations || {}).some(r => r?.username?.toLowerCase() === normalized && r.status === "pending");
    if (duplicate) return ctx.reply("اسم المستخدم مستخدم أو قيد المراجعة بالفعل. اختر اسماً آخر.");
    session.username = value;
    session.step = "register_password";
    return ctx.reply("أرسل كلمة المرور التي تريد استخدامها لحساب الموقع (8 إلى 72 خانة). ستُرسل للإدارة برسالة منفصلة مؤقتة لإنشاء الحساب يدوياً على الكاشيرة.", { reply_markup: cancelKeyboard() });
  }

  if (session.step === "register_password") {
    // Remove the player's plaintext password message from the chat when Telegram permits it.
    try { if (ctx.api?.deleteMessage && ctx.chat?.id != null) await ctx.api.deleteMessage(ctx.chat.id, ctx.message.message_id); } catch (_) {}
    if (value.length < 8 || value.length > 72) return ctx.reply("كلمة المرور يجب أن تكون بين 8 و72 خانة.");
    if (!sitePolicy.validSiteUsername(session.username)) { sessions.delete(ctx.from.id); return ctx.reply("انتهت جلسة التسجيل. ابدأ من جديد."); }
    db.pendingSiteRegistrations = db.pendingSiteRegistrations || {};
    const requestId = "REG-" + Date.now() + "-" + id;
    db.pendingSiteRegistrations[requestId] = { id: requestId, telegramId: id, username: session.username, status: "pending", createdAt: new Date().toISOString() };
    pendingRegistrationCredentials.set(requestId, {
      password: value,
      expiresAt: Date.now() + REGISTRATION_CREDENTIAL_TTL_MS
    });
    const credentialTimer = setTimeout(() => pendingRegistrationCredentials.delete(requestId), REGISTRATION_CREDENTIAL_TTL_MS);
    if (typeof credentialTimer.unref === "function") credentialTimer.unref();
    saveDB();
    sessions.delete(ctx.from.id);
    const keyboard = new InlineKeyboard().text("✅ تم إنشاء الحساب على الكاشيرة", "reg_ok:" + requestId).text("❌ رفض الطلب", "reg_no:" + requestId);
    await ctx.reply("تم استلام طلبك. ستقوم الإدارة بإنشاء الحساب يدوياً على الكاشيرة، وستصلك رسالة التأكيد بعد اعتماد الطلب.", { reply_markup: mainKeyboard() });
    try {
      const secretMessage = await bot.api.sendMessage(Number(ADMIN_ID), "🔐 بيانات مؤقتة لإنشاء الحساب على الكاشيرة\nاسم المستخدم: " + session.username + "\nكلمة المرور: " + value + "\n\nسيحذف البوت هذه الرسالة تلقائياً بعد 5 دقائق. لا تعِد توجيهها ولا تحتفظ بها.");
      if (typeof bot.api.deleteMessage === "function") {
        const timer = setTimeout(() => bot.api.deleteMessage(Number(ADMIN_ID), secretMessage.message_id).catch(() => {}), 5 * 60 * 1000);
        if (typeof timer.unref === "function") timer.unref();
      }
      await notifyAdmin("🆕 طلب إنشاء حساب موقع\n\nاسم المستخدم: " + session.username + "\nرقم الطلب: " + requestId + "\n\nأنشئ الحساب يدوياً على الكاشيرة، ثم اضغط تأكيد.", keyboard, id);
    } catch (error) {
      console.error("Temporary registration credential delivery failed:", String(error?.error_code || error?.name || "delivery_failed"));
      await ctx.reply("تعذر إيصال بيانات التسجيل للإدارة. أعد المحاولة لاحقاً أو تواصل مع الدعم.");
    }
    return;
  }

  if (!player) {
    return ctx.reply("يرجى إنشاء حساب أولاً.");
  }

  // Deposit amount
  if (session.step === "deposit_amount") {
    const amount = Number(value);

    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000000) {
      return ctx.reply("أرسل مبلغاً صحيحاً.");
    }

    session.amount = amount;
    session.step = "deposit_proof";

    const method = METHODS[session.method];

    await ctx.reply(
      `المبلغ: ${money(amount, method.currency)}\n\nأرسل رقم العملية فقط.\nشام كاش: 9 أرقام.\nسيرياتيل كاش: 12 رقماً.`,
      { reply_markup: cancelKeyboard() }
    );
    return;
  }

  // Deposit proof
  if (session.step === "deposit_proof") {
    const validation = validatePaymentReference(session.method, value);
    if (!validation.valid) {
      return ctx.reply(`رقم العملية غير صحيح. أرسل ${validation.required} أرقام بالضبط، دون حروف أو رموز.`);
    }
    await createDeposit(ctx, session, validation.value);
    return;
  }

  // Withdrawal amount
  if (session.step === "withdraw_amount") {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000000) {
      return ctx.reply("أرسل مبلغاً صحيحاً.");
    }

    const fee = 0;
    const net = amount - fee;

    session.amount = amount;
    session.fee = fee;
    session.net = net;
    session.step = "withdraw_address";

    await ctx.reply(
      `📋 تفاصيل طلب السحب:\n\n` +
      `المبلغ: ${money(amount, session.currency)}\n` +
      `العمولة 0%: ${money(fee, session.currency)}\n` +
      `المبلغ الذي ستستلمه: ${money(net, session.currency)}\n\n` +
      `📩 أرسل عنوان شام كاش أو سيرياتيل كاش الخاص بك لاستلام المبلغ:`,
      { reply_markup: cancelKeyboard() }
    );
    return;
  }

  // Withdrawal address
  if (session.step === "withdraw_address") {
    await createWithdrawal(ctx, session, value);
    return;
  }

  // Support
  if (session.step === "support") {
    sessions.delete(ctx.from.id);

    const supportId = "SUP-" + Date.now();

    await ctx.reply(
      "✅ تم إرسال رسالتك إلى الدعم. سنرد عليك قريباً.",
      { reply_markup: mainKeyboard(ctx.from.id) }
    );

    await notifyAdmin(
      `📩 رسالة دعم جديدة\n\n` +
      `رقم الرسالة: ${supportId}\n` +
      `اللاعب: ${player.username}\n` +
      `رقم الحساب: ${player.accountId}\n` +
      `Telegram ID: ${id}\n\n` +
      `الرسالة:\n${value}\n\n` +
      `للرد: اضغط Reply على هذه الرسالة واكتب ردك.`
    );
  }
});

// ================= DEPOSIT CREATION =================

async function createDeposit(ctx, session, proof) {
  const id = String(ctx.from.id);
  const player = getPlayer(id);
  const method = METHODS[session.method];

  if (!player || !hasApprovedSiteAccount(id)) {
    sessions.delete(ctx.from.id);
    await ctx.reply("يجب إنشاء حساب الموقع والحصول على موافقة الإدارة أولاً.");
    return null;
  }
  if (!method) {
    await ctx.reply("طريقة الدفع غير صالحة. أعد اختيار طريقة الشحن.");
    return null;
  }

  const requestId = "DEP-" + (db.counters.deposit + 1);
  const result = transactionPolicy.buildDepositRequest({
    player,
    methodKey: session.method,
    amount: session.amount,
    proof,
    existingDeposits: db.deposits,
    requestId,
    telegramId: id
  });
  if (!result.ok) {
    sessions.delete(ctx.from.id);
    const messages = {
      invalid_payment_reference: "رقم العملية غير صحيح.",
      duplicate_payment_reference: "رقم العملية مستخدم مسبقاً في طلب شحن آخر. راجع الإدارة إذا كان هناك خطأ.",
      invalid_amount: "المبلغ غير صحيح."
    };
    await ctx.reply(messages[result.reason] || "تعذر إنشاء طلب الشحن. أعد المحاولة.");
    return null;
  }

  db.counters.deposit += 1;
  db.deposits[requestId] = result.request;

  const keyboard = new InlineKeyboard()
    .text("✅ تم تنفيذ الشحن على الموقع", `dep_ok:${requestId}`)
    .text("❌ رفض الشحن", `dep_no:${requestId}`);
  const adminText =
    `💳 طلب شحن جديد\n\n` +
    `رقم الطلب: ${requestId}\n` +
    `اللاعب: ${player.username}\n` +
    `الطريقة: ${method.name}\n` +
    `المبلغ: ${money(session.amount, method.currency)}\n` +
    `مكافأة الشحن 20%: ${money(session.amount * 0.2, method.currency)}\n` +
    `الإجمالي المطلوب إضافته يدوياً على الموقع: ${money(session.amount * 1.2, method.currency)}\n` +
    `تنبيه: لا تُضاف المكافأة تلقائياً؛ تضيفها الإدارة يدوياً بعد المراجعة.\n` +
    `الإثبات: ${result.request.proof}`;
  queueTransactionNotification(ADMIN_ID, adminText, { reply_markup: keyboard }, id);
  saveDB();
  sessions.delete(ctx.from.id);

  await ctx.reply(
    `تم استلام طلب الشحن.\n\nرقم الطلب: ${requestId}\n` +
    `المبلغ: ${money(session.amount, method.currency)}\n` +
    `الحالة: قيد المراجعة.\n\n` +
    `سيتم إشعارك بعد تنفيذ الشحن على حسابك في الموقع.`,
    { reply_markup: mainKeyboard(ctx.from.id) }
  );
  await flushTransactionOutbox();

  return requestId;
}

// ================= WITHDRAWAL CREATION =================

async function createWithdrawal(ctx, session, address) {
  const id = String(ctx.from.id);
  const player = getPlayer(id);
  if (!player || !hasApprovedSiteAccount(id)) {
    sessions.delete(ctx.from.id);
    return ctx.reply("حساب الموقع غير مربوط أو لم تتم الموافقة عليه.");
  }

  const requestId = "WDR-" + (db.counters.withdrawal + 1);
  const result = transactionPolicy.buildWithdrawalRequest({
    player,
    amount: session.amount,
    currency: session.currency,
    address,
    requestId,
    telegramId: id
  });
  if (!result.ok) {
    sessions.delete(ctx.from.id);
    return ctx.reply("بيانات طلب السحب غير صحيحة. أعد بدء الطلب من القائمة.");
  }

  db.counters.withdrawal += 1;
  db.withdrawals[requestId] = result.request;

  const request = result.request;
  const keyboard = new InlineKeyboard()
    .text("✅ تم تنفيذ السحب على الموقع", `wd_ok:${requestId}`)
    .text("❌ رفض الطلب", `wd_no:${requestId}`);
  const adminText =
    `💸 طلب سحب جديد\n\n` +
    `رقم الطلب: ${requestId}\n` +
    `اللاعب: ${player.username}\n` +
    `المبلغ: ${money(request.amount, request.currency)}\n` +
    `العمولة: ${money(request.fee, request.currency)}\n` +
    `الصافي: ${money(request.net, request.currency)}\n` +
    `عنوان الاستلام: ${request.address}`;
  queueTransactionNotification(ADMIN_ID, adminText, { reply_markup: keyboard }, id);
  saveDB();
  sessions.delete(ctx.from.id);

  await ctx.reply(
    `📋 تم استلام طلب السحب.\n\n` +
    `رقم الطلب: ${requestId}\n` +
    `المبلغ المطلوب: ${money(request.amount, request.currency)}\n` +
    `العمولة 0%: ${money(request.fee, request.currency)}\n` +
    `المبلغ الصافي: ${money(request.net, request.currency)}\n\n` +
    `الحالة: قيد المراجعة.\nسيتم إشعارك عند تنفيذ الطلب.`,
    { reply_markup: mainKeyboard(ctx.from.id) }
  );
  await flushTransactionOutbox();
}

// ================= ADMIN CALLBACKS =================

bot.callbackQuery(/^dep_ok:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery("غير مصرح.");

  const request = db.deposits[ctx.match[1]];

  if (!request || request.status !== "pending") {
    return ctx.answerCallbackQuery("الطلب غير متاح أو تمت معالجته.");
  }

  const transition = transactionPolicy.transitionRequest({ request, actorId: ctx.from.id, adminId: ADMIN_ID, outcome: "completed" });
  if (!transition.ok) return ctx.answerCallbackQuery("الطلب غير متاح أو تمت معالجته.");
  Object.assign(request, transition.request);
  recordAdminDecision("deposit", request.id, "completed", ctx.from.id, request.processedAt);
  queueTransactionNotification(request.telegramId,
    `✅ تم تأكيد الشحن بنجاح!\n\n` +
    `رقم الطلب: ${request.id}\n` +
    `المبلغ الأساسي: ${money(request.amount, request.currency)}\n` +
    `مكافأة الشحن 20% التي أضافتها الإدارة يدوياً: ${money(request.amount * 0.2, request.currency)}\n` +
    `الإجمالي بعد المكافأة: ${money(request.amount * 1.2, request.currency)}`);
  saveDB();
  await flushTransactionOutbox();

  await ctx.editMessageText(
    `✅ تم تأكيد تنفيذ الشحن على الموقع للطلب ${request.id}.`
  );

  await ctx.answerCallbackQuery("تم تأكيد الشحن على الموقع.");
});

bot.callbackQuery(/^dep_no:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery("غير مصرح.");

  const request = db.deposits[ctx.match[1]];

  if (!request || request.status !== "pending") {
    return ctx.answerCallbackQuery("الطلب غير متاح.");
  }

  const transition = transactionPolicy.transitionRequest({ request, actorId: ctx.from.id, adminId: ADMIN_ID, outcome: "rejected" });
  if (!transition.ok) return ctx.answerCallbackQuery("الطلب غير متاح أو تمت معالجته.");
  Object.assign(request, transition.request);
  recordAdminDecision("deposit", request.id, "rejected", ctx.from.id, request.processedAt);
  queueTransactionNotification(request.telegramId,
    `❌ تم رفض طلب الشحن.\nرقم الطلب: ${request.id}\nيرجى التواصل مع الدعم.`);
  saveDB();
  await flushTransactionOutbox();

  await ctx.editMessageText(`❌ تم رفض طلب الشحن ${request.id}`);
  await ctx.answerCallbackQuery("تم رفض الطلب.");
});

bot.callbackQuery(/^wd_ok:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery("غير مصرح.");

  const request = db.withdrawals[ctx.match[1]];

  if (!request || request.status !== "pending") {
    return ctx.answerCallbackQuery("الطلب غير متاح.");
  }

  const transition = transactionPolicy.transitionRequest({ request, actorId: ctx.from.id, adminId: ADMIN_ID, outcome: "completed" });
  if (!transition.ok) return ctx.answerCallbackQuery("الطلب غير متاح أو تمت معالجته.");
  Object.assign(request, transition.request);
  recordAdminDecision("withdrawal", request.id, "completed", ctx.from.id, request.processedAt);
  queueTransactionNotification(request.telegramId,
    `✅ تم تحويل المبلغ بنجاح!\n\n` +
    `رقم الطلب: ${request.id}\n` +
    `المبلغ المطلوب: ${money(request.amount, request.currency)}\n` +
    `عمولة السحب 0%: ${money(request.fee, request.currency)}\n` +
    `المبلغ الصافي الذي أكدت الإدارة تحويله: ${money(request.net, request.currency)}`);
  saveDB();
  await flushTransactionOutbox();

  await ctx.editMessageText(`✅ تم تأكيد تنفيذ السحب على الموقع للطلب ${request.id}.`);
  await ctx.answerCallbackQuery("تم تأكيد السحب على الموقع.");
});

bot.callbackQuery(/^wd_no:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery("غير مصرح.");

  const request = db.withdrawals[ctx.match[1]];

  if (!request || request.status !== "pending") {
    return ctx.answerCallbackQuery("الطلب غير متاح.");
  }

  const transition = transactionPolicy.transitionRequest({ request, actorId: ctx.from.id, adminId: ADMIN_ID, outcome: "rejected" });
  if (!transition.ok) return ctx.answerCallbackQuery("الطلب غير متاح أو تمت معالجته.");
  Object.assign(request, transition.request);
  recordAdminDecision("withdrawal", request.id, "rejected", ctx.from.id, request.processedAt);
  queueTransactionNotification(request.telegramId,
    `❌ تم رفض طلب السحب من الموقع.\nرقم الطلب: ${request.id}\nيرجى مراجعة الإدارة.`);
  saveDB();
  await flushTransactionOutbox();

  await ctx.editMessageText(
    `❌ تم رفض طلب السحب ${request.id}.`
  );

  await ctx.answerCallbackQuery("تم رفض الطلب.");
});


// ================= MANUAL CASHIER REGISTRATION REVIEW =================
bot.callbackQuery(/^reg_ok:(.+)$/, async ctx => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery("غير مصرح.");
  const requestId = ctx.match[1];
  const request = db.pendingSiteRegistrations?.[requestId];
  if (!request || request.status !== "pending") return ctx.answerCallbackQuery("طلب التسجيل غير متاح أو تمت معالجته.");
  const credential = pendingRegistrationCredentials.get(requestId);
  if (!credential || credential.expiresAt <= Date.now()) {
    pendingRegistrationCredentials.delete(requestId);
    return ctx.answerCallbackQuery("انتهت صلاحية كلمة المرور المؤقتة. اطلب من اللاعب إعادة التسجيل.");
  }
  const existingPlayer = db.players[String(request.telegramId)] || null;
  if (existingPlayer?.siteLink?.status === "approved") return ctx.answerCallbackQuery("يوجد حساب موقع معتمد لهذا اللاعب بالفعل.");
  if (existingPlayer && !sitePolicy.canRequestSiteAccount(existingPlayer)) return ctx.answerCallbackQuery("لا توجد فرصة متاحة لإنشاء حساب إضافي.");
  const duplicate = Object.entries(db.players).some(([otherId, p]) => otherId !== String(request.telegramId) && p?.siteLink?.status === "approved" && String(p.siteLink.username || "").toLowerCase() === request.username.toLowerCase());
  if (duplicate) return ctx.answerCallbackQuery("اسم المستخدم معتمد لحساب آخر.");
  let player = existingPlayer;
  if (!player) {
    let accountId;
    do { accountId = "LION-" + Math.floor(100000 + Math.random() * 900000); }
    while (Object.values(db.players).some(p => p?.accountId === accountId));
    player = { telegramId: String(request.telegramId), accountId, username: request.username, ownerId: (db.pendingInvites && db.pendingInvites[String(request.telegramId)]) || null, createdAt: new Date().toISOString() };
    db.players[String(request.telegramId)] = player;
  }
  player.siteLink = { username: request.username, status: "pending", requestedAt: request.createdAt };
  const approval = sitePolicy.approveSiteAccount(player, ctx.from.id);
  if (!approval.ok) return ctx.answerCallbackQuery("لا توجد فرصة متاحة لاعتماد حساب إضافي.");
  delete db.pendingInvites[String(request.telegramId)];
  await bot.api.sendMessage(
    Number(request.telegramId),
    "✅ تم إنشاء حسابك بنجاح على الموقع واعتماده.\nاسم المستخدم: " + request.username +
      "\nكلمة المرور: " + credential.password +
      "\n\nاحتفظ ببيانات الدخول ولا تشاركها مع أي شخص.",
    { reply_markup: mainKeyboard() }
  );
  request.status = "approved"; request.reviewedAt = new Date().toISOString(); request.reviewedBy = String(ctx.from.id);
  pendingRegistrationCredentials.delete(requestId);
  recordAdminDecision("cashier_registration", request.id, "approved", ctx.from.id, request.reviewedAt);
  saveDB();
  await ctx.editMessageText("✅ تم اعتماد التسجيل بعد إنشاء الحساب يدوياً على الكاشيرة.\nاسم المستخدم: " + request.username + "\nرقم حساب البوت: " + player.accountId);
  return ctx.answerCallbackQuery("تم اعتماد الحساب وإرسال بيانات الدخول للاعب.");
});

bot.callbackQuery(/^reg_no:(.+)$/, async ctx => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery("غير مصرح.");
  const requestId = ctx.match[1];
  const request = db.pendingSiteRegistrations?.[requestId];
  if (!request || request.status !== "pending") return ctx.answerCallbackQuery("طلب التسجيل غير متاح.");
  pendingRegistrationCredentials.delete(requestId);
  request.status = "rejected"; request.reviewedAt = new Date().toISOString(); request.reviewedBy = String(ctx.from.id);
  recordAdminDecision("cashier_registration", request.id, "rejected", ctx.from.id, request.reviewedAt);
  saveDB();
  await bot.api.sendMessage(Number(request.telegramId), "❌ لم تتم الموافقة على طلب إنشاء الحساب. يمكنك بدء طلب جديد باسم مستخدم آخر أو التواصل مع الدعم.");
  await ctx.editMessageText("❌ تم رفض طلب إنشاء الحساب: " + request.username);
  return ctx.answerCallbackQuery("تم رفض الطلب.");
});

// ================= WEBSITE LINK ADMIN REVIEW =================
bot.callbackQuery(/^link_ok:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery("غير مصرح.");
  const id = ctx.match[1];
  const player = getPlayer(id);
  if (!player || player.siteLink?.status !== "pending") return ctx.answerCallbackQuery("طلب الربط غير متاح.");
  const normalized = String(player.siteLink.username || "").toLowerCase();
  const alreadyLinked = Object.entries(db.players).some(([otherId, other]) =>
    otherId !== id && other?.siteLink?.status === "approved" &&
    String(other.siteLink.username || "").toLowerCase() === normalized
  );
  if (alreadyLinked) return ctx.answerCallbackQuery("اسم المستخدم مربوط بحساب آخر بالفعل.");
  const result = sitePolicy.approveSiteAccount(player, ctx.from.id);
  if (!result.ok) return ctx.answerCallbackQuery("لا توجد فرصة متاحة لاعتماد حساب آخر.");
  recordAdminDecision("site_link", "LINK-" + String(db.audit.length + 1).padStart(6, "0"), "approved", ctx.from.id, player.siteLink.reviewedAt);
  saveDB();
  await bot.api.sendMessage(
    Number(id),
    "✅ تمت الموافقة على ربط اسم المستخدم بحساب البوت. هذا لا يزامن رصيد الموقع ولا ينفذ عمليات مالية داخله.",
    { reply_markup: mainKeyboard(id) }
  );
  await ctx.editMessageText("✅ تمت الموافقة على حساب الموقع: " + player.siteLink.username);
  return ctx.answerCallbackQuery("تم اعتماد الربط.");
});

bot.callbackQuery(/^link_no:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery("غير مصرح.");
  const id = ctx.match[1];
  const player = getPlayer(id);
  if (!player || player.siteLink?.status !== "pending") return ctx.answerCallbackQuery("طلب الربط غير متاح.");
  player.siteLink.status = "rejected";
  player.siteLink.reviewedAt = new Date().toISOString();
  player.siteLink.reviewedBy = String(ctx.from.id);
  recordAdminDecision("site_link", "LINK-" + String(db.audit.length + 1).padStart(6, "0"), "rejected", ctx.from.id, player.siteLink.reviewedAt);
  saveDB();
  await bot.api.sendMessage(
    Number(id),
    "❌ لم تتم الموافقة على طلب ربط الحساب. يمكنك المحاولة مجدداً وفق الفرص المتاحة، أو التواصل مع الدعم.",
    { reply_markup: mainKeyboard(id) }
  );
  await ctx.editMessageText(`❌ تم رفض طلب ربط حساب الموقع: ${player.siteLink.username}`);
  return ctx.answerCallbackQuery("تم رفض الربط.");
});

// ================= ADMIN BROADCAST =================

bot.command("broadcast", async (ctx) => {
  if (!isAdmin(ctx)) return;
  sessions.set(ctx.from.id, { step: "admin_broadcast_message" });
  return ctx.reply("📢 اكتب نص الرسالة التي تريد إرسالها إلى جميع اللاعبين. لن تُرسل قبل معاينتها وتأكيدك.");
});

bot.callbackQuery(/^admin_broadcast_start$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery("غير مصرح.");
  sessions.set(ctx.from.id, { step: "admin_broadcast_message" });
  await ctx.answerCallbackQuery();
  return ctx.reply("📢 اكتب نص الرسالة التي تريد إرسالها إلى جميع اللاعبين. لن تُرسل قبل معاينتها وتأكيدك.");
});

bot.callbackQuery(/^admin_broadcast_cancel$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery("غير مصرح.");
  pendingBroadcasts.delete(String(ctx.from.id));
  await ctx.answerCallbackQuery("تم إلغاء الإرسال.");
  return ctx.editMessageText("❌ تم إلغاء الرسالة الجماعية.");
});

bot.callbackQuery(/^admin_broadcast_confirm$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery("غير مصرح.");
  const adminId = String(ctx.from.id);
  const draft = pendingBroadcasts.get(adminId);
  if (!draft || draft.status !== "pending") return ctx.answerCallbackQuery("لا توجد رسالة معلقة للإرسال.");

  draft.status = "sending";
  pendingBroadcasts.set(adminId, draft);
  await ctx.answerCallbackQuery("بدأ إرسال الرسالة.");

  const recipients = Object.keys(db.players || {}).filter(id => /^\d+$/.test(id) && id !== adminId);
  let sent = 0;
  let failed = 0;
  for (const recipientId of recipients) {
    try {
      await bot.api.sendMessage(Number(recipientId), draft.text);
      sent += 1;
    } catch (error) {
      failed += 1;
      console.error("Broadcast delivery failed for one recipient:", String(error?.error_code || error?.name || "telegram_api_error"));
    }
    await new Promise(resolve => setTimeout(resolve, 40));
  }

  pendingBroadcasts.delete(adminId);
  const report = "📢 انتهى الإرسال الجماعي.\n\n" +
    "إجمالي اللاعبين المستهدفين: " + recipients.length + "\n" +
    "تم الإرسال: " + sent + "\n" +
    "فشل الإرسال: " + failed;
  await ctx.editMessageText(report);
  return ctx.reply(report);
});

// ================= SUPPORT REPLIES =================

// Admin replies directly to the notification message.
bot.on("message:text", async (ctx, next) => {
  if (!isAdmin(ctx)) return next();

  const reply = ctx.message.reply_to_message;
  if (!reply) return next();

  const legacyMatch = reply.text?.match(/Telegram ID: (\d+)/);
  const userId =
    db.support?.[String(reply.message_id)] || legacyMatch?.[1];

  if (!userId) return next();

  try {
    await bot.api.sendMessage(
      Number(userId),
      `📩 رد من دعم LION GAMES:\n\n${ctx.message.text}`
    );

    await ctx.reply("✅ تم إرسال الرد للاعب.");
  } catch (e) {
    await ctx.reply("تعذر إرسال الرد. تأكد أن اللاعب بدأ البوت.");
  }
});

// Read-only inbox inspection. Incomplete updates are never replayed by this command.
bot.command("inbox", async (ctx) => {
  if (!isAdmin(ctx)) return;

  const records = Object.values(db.inbox || {}).filter(Boolean);
  const counts = {
    received: records.filter(item => item.status === "received").length,
    processing: records.filter(item => item.status === "processing").length,
    failed: records.filter(item => item.status === "failed").length,
    completed: records.filter(item => item.status === "completed").length
  };
  const parked = records
    .filter(item => item.status === "processing" || item.status === "failed")
    .sort((a, b) => (a.updateId || 0) - (b.updateId || 0))
    .slice(0, 10);

  const lines = [
    "📥 INBOX STATUS",
    "",
    "Received: " + counts.received,
    "Processing: " + counts.processing,
    "Failed: " + counts.failed,
    "Completed: " + counts.completed
  ];

  if (parked.length) {
    lines.push("", "Updates requiring manual review (max 10):");
    for (const item of parked) {
      const detail = summarizeInboxRecord(item);
      lines.push(
        "#" + (detail.updateId ?? "unknown") + " [" + detail.status + "]",
        "  Received: " + (detail.receivedAt || "unknown"),
        "  Started: " + (detail.startedAt || "unknown"),
        "  Payload retained: " + (detail.hasPayload ? "yes" : "no"),
        "  Update types: " + (detail.updateTypes.length ? detail.updateTypes.join(", ") : "unknown"),
        "  Last error: " + (detail.lastError || "none")
      );
    }
  } else {
    lines.push("", "No interrupted updates are parked.");
  }

  await ctx.reply(lines.join("\n"));
});

// Read-only audit history. Only request references and administrator decisions are shown.
bot.command("audit", async (ctx) => {
  if (!isAdmin(ctx)) return;
  const events = (Array.isArray(db.audit) ? db.audit : []).slice(-20).reverse();
  if (!events.length) return ctx.reply("سجل التدقيق فارغ حالياً.");
  const labels = { deposit: "شحن", withdrawal: "سحب", cashier_registration: "إنشاء حساب", site_link: "ربط حساب" };
  const actions = { completed: "تأكيد تنفيذ", rejected: "رفض", approved: "موافقة" };
  const lines = events.map(event =>
    "• " + event.id + " | " + (labels[event.entityType] || event.entityType) +
    " | " + event.requestId + " | " + (actions[event.action] || event.action) +
    " | المسؤول: " + event.actorId + " | " + event.occurredAt
  );
  await ctx.reply("سجل التدقيق — آخر " + events.length + " قرار إداري:\n\n" + lines.join("\n"));
});

// Read-only operational queues. Sensitive player identifiers, site usernames,
// payment proofs, and withdrawal destinations are deliberately excluded.
bot.command("queues", async (ctx) => {
  if (!isAdmin(ctx)) return;

  const pending = collection => Object.values(collection || {})
    .filter(item => item && item.status === "pending")
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

  const deposits = pending(db.deposits);
  const withdrawals = pending(db.withdrawals);
  const registrations = pending(db.pendingSiteRegistrations);

  const format = (items, kind) => {
    if (!items.length) return kind + ": لا يوجد طلبات معلقة.";
    const rows = items.slice(0, 10).map(item => {
      const date = item.createdAt ? String(item.createdAt).slice(0, 10) : "تاريخ غير محدد";
      const amount = Number.isFinite(item.amount) ? " | " + money(item.amount, item.currency) : "";
      return "• " + item.id + amount + " | " + date;
    });
    const more = items.length > 10 ? "\n... و" + (items.length - 10) + " طلبات أخرى" : "";
    return kind + " (" + items.length + "):\n" + rows.join("\n") + more;
  };

  const report = [
    "📋 طوابير الإدارة — للعرض فقط",
    "",
    format(registrations, "طلبات إنشاء الحساب"),
    "",
    format(deposits, "طلبات الشحن"),
    "",
    format(withdrawals, "طلبات السحب"),
    "",
    "استخدم أزرار الطلب الأصلي لاتخاذ القرار. هذا التقرير لا ينفذ أي عملية."
  ].join("\n");

  await ctx.reply(report);
});

// ================= ADMIN COMMAND =================

bot.command("admin", async (ctx) => {
  if (!isAdmin(ctx)) return;

  const players = Object.keys(db.players).length;

  const deposits = Object.values(db.deposits)
    .filter(x => x.status === "pending").length;

  const withdrawals = Object.values(db.withdrawals)
    .filter(x => x.status === "pending").length;

  const registrations = Object.values(db.pendingSiteRegistrations || {})
    .filter(x => x.status === "pending").length;

  await ctx.reply(
    `🦁 LION GAMES ADMIN\n\n` +
    `عدد اللاعبين: ${players}\n` +
    `طلبات الشحن المعلقة: ${deposits}\n` +
    `طلبات السحب المعلقة: ${withdrawals}\n` +
    `طلبات إنشاء الحساب المعلقة: ${registrations}\n\n` +
    `للتفاصيل استخدم /queues و /audit`,
    { reply_markup: new InlineKeyboard().text("📢 إرسال رسالة جماعية", "admin_broadcast_start") }
  );
});

// ================= ERROR HANDLING =================

bot.catch((err) => {
  console.error("Bot error:", err.message);
});

// ================= START BOT =================

bot.start({
  onStart: async (info) => {
    await recoverReceivedInboxUpdates();
    await flushTransactionOutbox();
    console.log("================================");
    console.log("LION GAMES BOT IS RUNNING");
    console.log("Bot:", info.username);
    console.log("================================");
  }
});
