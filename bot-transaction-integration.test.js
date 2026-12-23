"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { summarizeInboxRecord } = require("./inbox-diagnostics");
const Module = require("node:module");

const originalFs = {
  existsSync: fs.existsSync,
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync
};
const databasePath = path.join(__dirname, "lion_database.json");
let databaseText = "";
let temporaryDatabaseText = "";
let failDatabaseWrite = false;
let failDatabaseRename = false;
let failDatabaseRenameOnCall = null;
let failInboxCompletionWrite = false;
let capturedInboxCompletionCrashSnapshot = null;
let databaseRenameCalls = 0;
let failNextTelegramSend = false;

fs.existsSync = function (filePath) {
  if (filePath === databasePath) return true;
  return originalFs.existsSync.apply(this, arguments);
};
fs.readFileSync = function (filePath, ...args) {
  if (filePath === databasePath) return databaseText;
  return originalFs.readFileSync.call(this, filePath, ...args);
};
fs.writeFileSync = function (filePath, data, ...args) {
  if (filePath === databasePath + ".tmp") {
    if (failDatabaseWrite) throw new Error("synthetic database write failure");
    temporaryDatabaseText = String(data);
    return;
  }
  return originalFs.writeFileSync.call(this, filePath, data, ...args);
};
fs.renameSync = function (from, to) {
  if (from === databasePath + ".tmp" && to === databasePath) {
    databaseRenameCalls += 1;
    const candidate = JSON.parse(String(temporaryDatabaseText || "{}"));
    const targetInboxCompletion = failInboxCompletionWrite &&
      candidate.inbox?.["71020"]?.status === "completed" &&
      candidate.deposits?.["DEP-1001"]?.status === "completed";
    if (targetInboxCompletion) {
      capturedInboxCompletionCrashSnapshot = databaseText;
    }
    if (failDatabaseRename || databaseRenameCalls === failDatabaseRenameOnCall || targetInboxCompletion) {
      throw new Error("synthetic database rename failure");
    }
    databaseText = temporaryDatabaseText;
    temporaryDatabaseText = "";
    return;
  }
  return originalFs.renameSync.call(this, from, to);
};

class FakeKeyboard {
  text() { return this; }
  row() { return this; }
  resized() { return this; }
  url() { return this; }
}

class FakeBot {
  constructor() {
    this.hearsHandlers = [];
    this.eventHandlers = [];
    this.callbackHandlers = [];
    this.commandHandlers = [];
    this.middlewareHandlers = [];
    this.recoveredUpdates = [];
    this.sentMessages = [];
    this.nextMessageId = 500;
    this.api = {
      getChatMember: async () => ({ status: "member", is_member: true }),
      sendMessage: async (chatId, text, options) => {
        if (failNextTelegramSend) {
          failNextTelegramSend = false;
          throw new Error("synthetic Telegram delivery failure");
        }
        this.sentMessages.push({ chatId, text, options });
        return { message_id: this.nextMessageId++ };
      }
    };
    FakeBot.last = this;
  }
  hears(trigger, handler) { this.hearsHandlers.push({ trigger, handler }); }
  on(event, handler) { this.eventHandlers.push({ event, handler }); }
  callbackQuery(trigger, handler) { this.callbackHandlers.push({ trigger, handler }); }
  command(name, handler) { this.commandHandlers.push({ name, handler }); }
  use(handler) { this.middlewareHandlers.push(handler); }
  async handleUpdate(update) {
    this.recoveredUpdates.push(update);
    const callbackData = update.callback_query?.data;
    const callbackEntry = callbackData == null ? null : this.callbackHandlers.find(({ trigger }) => {
      if (trigger instanceof RegExp) {
        trigger.lastIndex = 0;
        return trigger.test(callbackData);
      }
      return trigger === callbackData;
    });
    const ctx = context("", update.callback_query?.from?.id || update.message?.from?.id || 0);
    ctx.update = update;
    ctx.state = {};
    if (callbackEntry) ctx.match = callbackEntry.trigger.exec(callbackData);
    let index = -1;
    const run = async () => {
      index += 1;
      if (index < this.middlewareHandlers.length) {
        await this.middlewareHandlers[index](ctx, run);
      } else if (callbackEntry) {
        await callbackEntry.handler(ctx);
      }
    };
    await run();
  }
  catch() {}
  start(options) { this.startOptions = options; }
}
FakeBot.last = null;

function syntheticDatabase() {
  return {
    players: {
      "1001": {
        telegramId: "1001",
        accountId: "LION-123456",
        username: "SyntheticPlayer",
        siteLink: { username: "SyntheticSite", status: "approved" }
      },
      "1002": {
        telegramId: "1002",
        accountId: "LION-123457",
        username: "SecondSyntheticPlayer",
        siteLink: { username: "SecondSyntheticSite", status: "approved" }
      }
    },
    deposits: {},
    withdrawals: {},
    counters: { deposit: 1000, withdrawal: 2000 },
    support: {},
    acceptedTerms: {},
    pendingInvites: {}
  };
}

function bootBot(initialDatabase = syntheticDatabase()) {
  databaseText = JSON.stringify(initialDatabase);
  temporaryDatabaseText = "";
  databaseRenameCalls = 0;
  failDatabaseRenameOnCall = null;
  failInboxCompletionWrite = false;
  capturedInboxCompletionCrashSnapshot = null;
  process.env.TELEGRAM_BOT_TOKEN = "synthetic-test-token";
  process.env.ADMIN_ID = "9001";

  const botPath = path.join(__dirname, "bot.js");
  delete require.cache[botPath];
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "grammy") {
      return { Bot: FakeBot, Keyboard: FakeKeyboard, InlineKeyboard: FakeKeyboard };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    require(botPath);
  } finally {
    Module._load = originalLoad;
  }
  return FakeBot.last;
}

function context(text, userId) {
  const replies = [];
  const answers = [];
  const edits = [];
  return {
    from: { id: userId },
    message: { text },
    replies,
    answers,
    edits,
    reply: async (message, options) => { replies.push({ message, options }); },
    answerCallbackQuery: async value => { answers.push(value); },
    editMessageText: async value => { edits.push(value); }
  };
}

async function hear(bot, text, userId = 1001) {
  const entry = bot.hearsHandlers.find(({ trigger }) =>
    trigger === text || (Array.isArray(trigger) && trigger.includes(text))
  );
  assert.ok(entry, "missing hears handler for " + text);
  const ctx = context(text, userId);
  await entry.handler(ctx);
  return ctx;
}

async function message(bot, text, userId = 1001) {
  const entry = bot.eventHandlers.find(({ event }) => event === "message:text");
  assert.ok(entry, "missing message:text handler");
  const ctx = context(text, userId);
  await entry.handler(ctx, async () => {});
  return ctx;
}

async function callback(bot, data, userId) {
  const entry = bot.callbackHandlers.find(({ trigger }) => {
    if (trigger instanceof RegExp) {
      trigger.lastIndex = 0;
      return trigger.test(data);
    }
    return trigger === data;
  });
  assert.ok(entry, "missing callback handler for " + data);
  const ctx = context("", userId);
  ctx.match = entry.trigger.exec(data);
  await entry.handler(ctx);
  return ctx;
}

function savedDatabase() {
  return JSON.parse(databaseText);
}

test("required channel middleware blocks non-members and shows the subscription prompt", async () => {
  const bot = bootBot();
  bot.api.getChatMember = async () => ({ status: "left" });
  const middleware = bot.middlewareHandlers[1];
  assert.equal(typeof middleware, "function");
  const ctx = context("💳 طلب شحن الموقع", 1001);
  let continued = false;
  await middleware(ctx, async () => { continued = true; });
  assert.equal(continued, false);
  assert.equal(ctx.replies.length, 1);
  assert.match(ctx.replies[0].message, /يجب الاشتراك أولاً/);
});

test("required channel middleware accepts members and restricted users who remain members", async () => {
  const bot = bootBot();
  const middleware = bot.middlewareHandlers[1];
  for (const member of [
    { status: "member" },
    { status: "administrator" },
    { status: "creator" },
    { status: "restricted", is_member: true }
  ]) {
    bot.api.getChatMember = async () => member;
    const ctx = context("💳 طلب شحن الموقع", 1001);
    let continued = false;
    await middleware(ctx, async () => { continued = true; });
    assert.equal(continued, true, member.status);
  }
});

test("bot withdrawal conversation creates a zero-fee request and only admin can complete it once", async () => {
  const bot = bootBot();

  await hear(bot, "💸 طلب سحب من الموقع");
  await hear(bot, "الدولار");
  await message(bot, "200");
  await message(bot, "synthetic-wallet-address");

  let db = savedDatabase();
  const request = db.withdrawals["WDR-2001"];
  assert.ok(request);
  assert.equal(request.status, "pending");
  assert.equal(request.amount, 200);
  assert.equal(request.fee, 0);
  assert.equal(request.net, 200);
  assert.equal(request.address, "synthetic-wallet-address");

  const denied = await callback(bot, "wd_ok:WDR-2001", 1001);
  assert.ok(denied.answers.includes("غير مصرح."));
  assert.equal(savedDatabase().withdrawals["WDR-2001"].status, "pending");

  await callback(bot, "wd_ok:WDR-2001", 9001);
  db = savedDatabase();
  assert.equal(db.withdrawals["WDR-2001"].status, "completed");
  assert.ok(db.withdrawals["WDR-2001"].processedAt);

  const repeated = await callback(bot, "wd_ok:WDR-2001", 9001);
  assert.ok(repeated.answers.some(value => String(value).includes("غير متاح")));
  assert.equal(savedDatabase().withdrawals["WDR-2001"].status, "completed");
});

test("bot deposit conversation rejects duplicate references and admin rejection is terminal", async () => {
  const bot = bootBot();

  await hear(bot, "💳 طلب شحن الموقع");
  await hear(bot, "شام كاش - ليرة");
  await message(bot, "2500");
  await message(bot, "123456789");

  let db = savedDatabase();
  assert.equal(db.deposits["DEP-1001"].status, "pending");
  assert.equal(db.deposits["DEP-1001"].proof, "123456789");

  const notificationsBeforeRedelivery = bot.sentMessages.length;
  await message(bot, "123456789");
  db = savedDatabase();
  assert.equal(Object.keys(db.deposits).length, 1);
  assert.equal(db.counters.deposit, 1001);
  assert.equal(bot.sentMessages.length, notificationsBeforeRedelivery);

  await hear(bot, "💳 طلب شحن الموقع", 1002);
  await hear(bot, "شام كاش - ليرة", 1002);
  await message(bot, "1500", 1002);
  await message(bot, "123456789", 1002);

  db = savedDatabase();
  assert.equal(Object.keys(db.deposits).length, 1);
  assert.equal(db.counters.deposit, 1001);

  await callback(bot, "dep_no:DEP-1001", 9001);
  db = savedDatabase();
  assert.equal(db.deposits["DEP-1001"].status, "rejected");
  assert.ok(db.deposits["DEP-1001"].processedAt);

  const repeated = await callback(bot, "dep_ok:DEP-1001", 9001);
  assert.ok(repeated.answers.some(value => String(value).includes("غير متاح")));
  assert.equal(savedDatabase().deposits["DEP-1001"].status, "rejected");
});

test("pending and terminal transaction states survive a simulated bot restart", async () => {
  let bot = bootBot();
  await hear(bot, "💳 طلب شحن الموقع");
  await hear(bot, "شام كاش - ليرة");
  await message(bot, "1800");
  await message(bot, "112233445");

  let persisted = savedDatabase();
  assert.equal(persisted.deposits["DEP-1001"].status, "pending");
  assert.ok(Object.values(persisted.outbox || {}).some(item =>
    item.chatId === "9001" &&
    item.status === "sent" &&
    item.text.includes("مكافأة الشحن 20%") &&
    item.text.includes("360") &&
    item.text.includes("2,160") &&
    item.text.includes("تضيفها الإدارة يدوياً")
  ));

  bot = bootBot(persisted);
  assert.equal(savedDatabase().deposits["DEP-1001"].status, "pending");
  await callback(bot, "dep_ok:DEP-1001", 9001);
  persisted = savedDatabase();
  assert.ok(Object.values(persisted.outbox || {}).some(item =>
    item.chatId === "1001" &&
    item.status === "sent" &&
    item.text.includes("مكافأة الشحن 20% التي أضافتها الإدارة يدوياً") &&
    item.text.includes("360") &&
    item.text.includes("2,160")
  ));
  assert.equal(persisted.deposits["DEP-1001"].status, "completed");

  bot = bootBot(persisted);
  assert.equal(savedDatabase().deposits["DEP-1001"].status, "completed");
  assert.equal(savedDatabase().counters.deposit, 1001);
  const notificationsBeforeRepeat = bot.sentMessages.length;
  const repeated = await callback(bot, "dep_ok:DEP-1001", 9001);
  assert.ok(repeated.answers.some(value => String(value).includes("غير متاح")));
  assert.equal(bot.sentMessages.length, notificationsBeforeRepeat);
  assert.equal(savedDatabase().deposits["DEP-1001"].status, "completed");
});

test("failed deposit persistence rolls back memory and counters without success notifications", async () => {
  const bot = bootBot();
  await hear(bot, "💳 طلب شحن الموقع");
  await hear(bot, "شام كاش - ليرة");
  await message(bot, "2500");

  const before = savedDatabase();
  failDatabaseRename = true;
  await assert.rejects(
    message(bot, "987654321"),
    /synthetic database rename failure/
  );

  assert.deepEqual(savedDatabase(), before);
  assert.equal(bot.sentMessages.length, 0);
  assert.equal(bot.sentMessages.some(item => item.text.includes("طلب شحن جديد")), false);

  failDatabaseRename = false;
  await message(bot, "987654321");
  const afterRetry = savedDatabase();
  assert.deepEqual(Object.keys(afterRetry.deposits), ["DEP-1001"]);
  assert.equal(afterRetry.counters.deposit, 1001);
  assert.equal(afterRetry.deposits["DEP-1001"].status, "pending");
});

test("failed temporary-file write preserves the last persisted database", async () => {
  const bot = bootBot();
  await hear(bot, "💸 طلب سحب من الموقع");
  await hear(bot, "الدولار");
  await message(bot, "200");

  const before = savedDatabase();
  failDatabaseWrite = true;
  await assert.rejects(
    message(bot, "synthetic-wallet-address"),
    /synthetic database write failure/
  );
  failDatabaseWrite = false;

  assert.deepEqual(savedDatabase(), before);
  assert.equal(bot.sentMessages.length, 0);
  await message(bot, "synthetic-wallet-address");
  const afterRetry = savedDatabase();
  assert.deepEqual(Object.keys(afterRetry.withdrawals), ["WDR-2001"]);
  assert.equal(afterRetry.counters.withdrawal, 2001);
});

test("bot blocks withdrawal entry for a player without approved site account", async () => {
  const db = syntheticDatabase();
  db.players["1001"].siteLink.status = "pending";
  const bot = bootBot(db);

  const result = await hear(bot, "الدولار");
  assert.ok(result.replies.some(reply => reply.message.includes("انتظر موافقة الإدارة")));
  assert.equal(savedDatabase().withdrawals && Object.keys(savedDatabase().withdrawals).length, 0);
});


test("transaction notification is committed with its request and retried after restart", async () => {
  let bot = bootBot();
  failNextTelegramSend = true;

  await hear(bot, "💳 طلب شحن الموقع");
  await hear(bot, "شام كاش - ليرة");
  await message(bot, "2200");
  await message(bot, "123456789");

  let db = savedDatabase();
  assert.equal(db.deposits["DEP-1001"].status, "pending");
  assert.equal(db.counters.deposit, 1001);
  assert.equal(Object.keys(db.outbox).length, 1);
  const queued = db.outbox["OUT-1"];
  assert.equal(queued.status, "pending");
  assert.equal(queued.attempts, 1);
  assert.equal(queued.chatId, "9001");
  assert.equal(bot.sentMessages.length, 0);

  bot = bootBot(db);
  await bot.startOptions.onStart({ username: "synthetic-bot" });

  db = savedDatabase();
  assert.equal(db.outbox["OUT-1"].status, "sent");
  assert.equal(db.outbox["OUT-1"].attempts, 2);
  assert.equal(db.support["500"], "1001");
  assert.equal(bot.sentMessages.length, 1);
  assert.match(bot.sentMessages[0].text, /طلب شحن جديد/);
});

test("interrupted sending outbox entries recover on startup", async () => {
  const db = syntheticDatabase();
  db.outbox = {
    "OUT-9": {
      id: "OUT-9",
      chatId: "9001",
      text: "Synthetic pending transaction notice",
      options: {},
      supportPlayerId: "1001",
      status: "sending",
      attempts: 1,
      createdAt: "2026-12-16T00:00:00.000Z"
    }
  };
  db.counters.outbox = 9;

  const bot = bootBot(db);
  assert.equal(savedDatabase().outbox["OUT-9"].status, "pending");
  await bot.startOptions.onStart({ username: "synthetic-bot" });

  const persisted = savedDatabase();
  assert.equal(persisted.outbox["OUT-9"].status, "sent");
  assert.equal(persisted.outbox["OUT-9"].attempts, 2);
  assert.equal(persisted.support["500"], "1001");
  assert.equal(bot.sentMessages.length, 1);
});

test("admin decision and player notification outbox entry roll back together on persistence failure", async () => {
  const bot = bootBot();
  await hear(bot, "💸 طلب سحب من الموقع");
  await hear(bot, "الدولار");
  await message(bot, "200");
  await message(bot, "synthetic-wallet-address");

  const before = savedDatabase();
  const sendsBefore = bot.sentMessages.length;
  failDatabaseRename = true;
  await assert.rejects(
    callback(bot, "wd_ok:WDR-2001", 9001),
    /synthetic database rename failure/
  );
  failDatabaseRename = false;

  const afterFailure = savedDatabase();
  assert.equal(afterFailure.withdrawals["WDR-2001"].status, "pending");
  assert.deepEqual(afterFailure.outbox, before.outbox);
  assert.equal(bot.sentMessages.length, sendsBefore);

  await callback(bot, "wd_ok:WDR-2001", 9001);
  const afterRetry = savedDatabase();
  assert.equal(afterRetry.withdrawals["WDR-2001"].status, "completed");
  assert.equal(Object.keys(afterRetry.outbox).length, 2);
  assert.equal(afterRetry.outbox["OUT-2"].status, "sent");
  assert.equal(bot.sentMessages.length, sendsBefore + 1);
});


test("durable inbox marks successful updates completed and suppresses duplicate update ids", async () => {
  const bot = bootBot();
  const middleware = bot.middlewareHandlers[0];
  assert.equal(typeof middleware, "function");
  let executions = 0;
  const ctx = {
    update: {
      update_id: 71001,
      message: {
        message_id: 1,
        date: 1797465600,
        text: "synthetic inbox test",
        chat: { id: 1001, type: "private" },
        from: { id: 1001, is_bot: false, first_name: "Synthetic" }
      }
    },
    state: {}
  };

  await middleware(ctx, async () => { executions += 1; });
  let record = savedDatabase().inbox["71001"];
  assert.equal(record.status, "completed");
  assert.equal(Object.hasOwn(record, "update"), false);
  assert.equal(executions, 1);

  await middleware(ctx, async () => { executions += 1; });
  assert.equal(executions, 1);
  assert.equal(savedDatabase().inbox["71001"].status, "completed");
});

test("failed inbox updates retain their payload and are not blindly replayed after restart", async () => {
  let bot = bootBot();
  const middleware = bot.middlewareHandlers[0];
  const ctx = {
    update: {
      update_id: 71002,
      message: {
        message_id: 2,
        date: 1797465600,
        text: "synthetic interrupted update",
        chat: { id: 1001, type: "private" },
        from: { id: 1001, is_bot: false, first_name: "Synthetic" }
      }
    },
    state: {}
  };

  await assert.rejects(
    middleware(ctx, async () => { throw new Error("synthetic handler interruption"); }),
    /synthetic handler interruption/
  );
  let record = savedDatabase().inbox["71002"];
  assert.equal(record.status, "failed");
  assert.equal(record.update.update_id, 71002);

  bot = bootBot(savedDatabase());
  await bot.startOptions.onStart({ username: "synthetic-bot" });
  assert.equal(bot.recoveredUpdates.length, 0);
  record = savedDatabase().inbox["71002"];
  assert.equal(record.status, "failed");
  assert.equal(record.update.update_id, 71002);
});

test("inbox recovers an update that was durably received but not yet started", async () => {
  const db = syntheticDatabase();
  db.inbox = {
    "71003": {
      updateId: 71003,
      status: "received",
      receivedAt: "2026-12-16T00:00:00.000Z",
      update: {
        update_id: 71003,
        message: {
          message_id: 3,
          date: 1797465600,
          text: "synthetic pre-processing update",
          chat: { id: 1001, type: "private" },
          from: { id: 1001, is_bot: false, first_name: "Synthetic" }
        }
      }
    }
  };

  const bot = bootBot(db);
  await bot.startOptions.onStart({ username: "synthetic-bot" });

  assert.equal(bot.recoveredUpdates.length, 1);
  assert.equal(bot.recoveredUpdates[0].update_id, 71003);
  const record = savedDatabase().inbox["71003"];
  assert.equal(record.status, "completed");
  assert.equal(Object.hasOwn(record, "update"), false);
});

test("transaction committed before inbox completion is parked and never replayed after restart", async () => {
  let bot = bootBot();
  await hear(bot, "💳 طلب شحن الموقع");
  await hear(bot, "شام كاش - ليرة");
  await message(bot, "1900");
  await message(bot, "998877665");
  assert.equal(savedDatabase().deposits["DEP-1001"].status, "pending");

  const update = {
    update_id: 71020,
    callback_query: {
      id: "synthetic-callback-71020",
      from: { id: 9001, is_bot: false, first_name: "SyntheticAdmin" },
      chat_instance: "synthetic-chat",
      data: "dep_ok:DEP-1001",
      message: {
        message_id: 42,
        date: 1797465600,
        chat: { id: 9001, type: "private" },
        text: "Synthetic deposit review"
      }
    }
  };

  // Fail only when the durable candidate contains both the committed
  // business decision and the Inbox completed marker.
  const messagesBeforeDecision = bot.sentMessages.length;
  capturedInboxCompletionCrashSnapshot = null;
  failInboxCompletionWrite = true;
  await assert.rejects(bot.handleUpdate(update), /synthetic database rename failure/);
  let persisted = savedDatabase();
  assert.equal(persisted.deposits["DEP-1001"].status, "completed");
  assert.equal(persisted.inbox["71020"].status, "failed");
  const playerNotice = Object.values(persisted.outbox).find(item =>
    item.text.includes("تم تأكيد الشحن بنجاح")
  );
  assert.ok(playerNotice);
  assert.equal(playerNotice.status, "sent");
  assert.equal(playerNotice.attempts, 1);
  assert.equal(bot.sentMessages.length, messagesBeforeDecision + 1);

  // The last durable snapshot captured before the failed completion write
  // is exactly the state a hard process stop would leave on disk.
  assert.ok(capturedInboxCompletionCrashSnapshot);
  const crashSnapshot = JSON.parse(capturedInboxCompletionCrashSnapshot);
  assert.equal(crashSnapshot.deposits["DEP-1001"].status, "completed");
  assert.equal(crashSnapshot.inbox["71020"].status, "processing");
  databaseText = capturedInboxCompletionCrashSnapshot;

  bot = bootBot(crashSnapshot);
  await bot.startOptions.onStart({ username: "synthetic-bot" });
  assert.equal(bot.recoveredUpdates.length, 0);
  assert.equal(savedDatabase().inbox["71020"].status, "processing");

  await bot.handleUpdate(update);
  const afterDuplicate = savedDatabase();
  assert.equal(afterDuplicate.deposits["DEP-1001"].status, "completed");
  const persistedPlayerNotice = afterDuplicate.outbox[playerNotice.id];
  assert.equal(persistedPlayerNotice.status, "sent");
  assert.equal(persistedPlayerNotice.attempts, 1);
  assert.equal(bot.sentMessages.length, 0);
  assert.equal(afterDuplicate.inbox["71020"].status, "processing");
});

test("admin queues report pending work without exposing private fields or changing state", async () => {
  const db = syntheticDatabase();
  db.pendingSiteRegistrations = {
    "REG-SYN-1": { id: "REG-SYN-1", telegramId: "1001", username: "PRIVATE-SITE-USERNAME", status: "pending", createdAt: "2026-12-12T10:00:00.000Z" }
  };
  db.deposits = {
    "DEP-SYN-1": { id: "DEP-SYN-1", telegramId: "1001", amount: 2500, currency: "SYP", status: "pending", createdAt: "2026-12-13T10:00:00.000Z", proof: "PRIVATE-PAYMENT-PROOF" }
  };
  db.withdrawals = {
    "WDR-SYN-1": { id: "WDR-SYN-1", telegramId: "1002", amount: 100, currency: "USD", fee: 0, net: 100, status: "pending", createdAt: "2026-12-14T10:00:00.000Z", address: "PRIVATE-WALLET-ADDRESS" }
  };
  const bot = bootBot(db);
  const command = bot.commandHandlers.find(item => item.name === "queues");
  assert.ok(command, "missing /queues command");
  const before = JSON.stringify(savedDatabase());

  const denied = context("", 1001);
  await command.handler(denied);
  assert.equal(denied.replies.length, 0);
  assert.equal(JSON.stringify(savedDatabase()), before);

  const admin = context("", 9001);
  await command.handler(admin);
  assert.equal(admin.replies.length, 1);
  const report = admin.replies[0].message;
  assert.match(report, /REG-SYN-1/);
  assert.match(report, /DEP-SYN-1/);
  assert.match(report, /WDR-SYN-1/);
  assert.match(report, /طلبات إنشاء الحساب/);
  assert.match(report, /2,500 ل\.س/);
  assert.match(report, /100\.00 \$/);
  assert.doesNotMatch(report, /PRIVATE-SITE-USERNAME|PRIVATE-PAYMENT-PROOF|PRIVATE-WALLET-ADDRESS|Telegram ID|1001|1002/);
  assert.match(report, /للعرض فقط/);
  assert.equal(JSON.stringify(savedDatabase()), before);
});

test("admin dashboard includes pending manual registration count", async () => {
  const db = syntheticDatabase();
  db.pendingSiteRegistrations = {
    "REG-SYN-2": { id: "REG-SYN-2", telegramId: "1001", username: "HiddenName", status: "pending", createdAt: "2026-12-12T10:00:00.000Z" }
  };
  const bot = bootBot(db);
  const command = bot.commandHandlers.find(item => item.name === "admin");
  assert.ok(command);
  const admin = context("", 9001);
  await command.handler(admin);
  assert.match(admin.replies[0].message, /طلبات إنشاء الحساب المعلقة: 1/);
});

test("admin inbox command reports parked updates without replaying or mutating them", async () => {
  const db = syntheticDatabase();
  db.inbox = {
    "71010": {
      updateId: 71010,
      status: "failed",
      receivedAt: "2026-12-16T00:00:00.000Z",
      lastError: "SyntheticFailure",
      update: { update_id: 71010, message: { text: "secret update body" } }
    },
    "71011": {
      updateId: 71011,
      status: "processing",
      receivedAt: "2026-12-16T00:01:00.000Z",
      update: { update_id: 71011, message: { text: "another private body" } }
    },
    "71012": {
      updateId: 71012,
      status: "received",
      receivedAt: "2026-12-16T00:02:00.000Z",
      update: { update_id: 71012, message: { text: "pending recovery body" } }
    },
    "71013": {
      updateId: 71013,
      status: "completed",
      receivedAt: "2026-12-16T00:03:00.000Z",
      completedAt: "2026-12-16T00:04:00.000Z"
    }
  };
  const bot = bootBot(db);
  const command = bot.commandHandlers.find(item => item.name === "inbox");
  assert.ok(command, "missing /inbox command");
  const before = JSON.stringify(savedDatabase());

  const denied = context("", 1001);
  await command.handler(denied);
  assert.equal(denied.replies.length, 0);
  assert.equal(JSON.stringify(savedDatabase()), before);

  const admin = context("", 9001);
  await command.handler(admin);
  assert.equal(admin.replies.length, 1);
  const report = admin.replies[0].message;
  assert.match(report, /Received: 1/);
  assert.match(report, /Processing: 1/);
  assert.match(report, /Failed: 1/);
  assert.match(report, /Completed: 1/);
  assert.match(report, /#71010 \[failed\]/);
  assert.match(report, /#71011 \[processing\]/);
  assert.match(report, /Received: 2026-12-16T00:00:00.000Z/);
  assert.match(report, /Started: unknown/);
  assert.match(report, /Payload retained: yes/);
  assert.match(report, /Update types: message/);
  assert.match(report, /Last error: SyntheticFailure/);
  assert.doesNotMatch(report, /secret update body|another private body|pending recovery body/);
  assert.equal(JSON.stringify(savedDatabase()), before);
  assert.equal(bot.recoveredUpdates.length, 0);
});


test("player history shows only that player's latest deposits and withdrawals without private payment details", async () => {
  const db = syntheticDatabase();
  db.deposits = {
    "DEP-1001": { id: "DEP-1001", telegramId: "1001", amount: 2500, currency: "SYP", status: "completed", createdAt: "2026-12-10T10:00:00.000Z", proof: "SYNTHETIC-PRIVATE-PROOF" },
    "DEP-1002": { id: "DEP-1002", telegramId: "2002", amount: 9999, currency: "SYP", status: "pending", createdAt: "2026-12-11T10:00:00.000Z", proof: "OTHER-PLAYER-PROOF" }
  };
  db.withdrawals = {
    "WDR-2001": { id: "WDR-2001", telegramId: "1001", amount: 100, fee: 0, net: 100, currency: "USD", status: "pending", createdAt: "2026-12-12T10:00:00.000Z", address: "SYNTHETIC-PRIVATE-ADDRESS" }
  };
  const bot = bootBot(db);
  const command = bot.commandHandlers.find(item => item.name === "history");
  assert.ok(command, "missing /history command");
  const player = context("", 1001);
  await command.handler(player);
  assert.equal(player.replies.length, 1);
  const report = player.replies[0].message;
  assert.match(report, /DEP-1001/);
  assert.match(report, /WDR-2001/);
  assert.match(report, /قيد المراجعة/);
  assert.match(report, /العمولة: 0\.00 \$/);
  assert.doesNotMatch(report, /DEP-1002|OTHER-PLAYER-PROOF|SYNTHETIC-PRIVATE-PROOF|SYNTHETIC-PRIVATE-ADDRESS|Telegram ID/);
});

test("player history gives a clear empty state when no transactions exist", async () => {
  const bot = bootBot();
  const command = bot.commandHandlers.find(item => item.name === "history");
  assert.ok(command, "missing /history command");
  const player = context("", 1001);
  await command.handler(player);
  assert.match(player.replies[0].message, /لا توجد لديك طلبات/);
});

test("manual cashier registration collects an English username and password without persisting the password", async () => {
  const bot = bootBot();
  await hear(bot, "👤 إنشاء حساب", 3001);
  await message(bot, "EaglePlayer1", 3001);
  const password = "SyntheticPass!234";
  await message(bot, password, 3001);

  const db = savedDatabase();
  const request = Object.values(db.pendingSiteRegistrations || {}).find(item => item.telegramId === "3001");
  assert.ok(request);
  assert.equal(request.username, "EaglePlayer1");
  assert.equal(request.status, "pending");
  assert.doesNotMatch(JSON.stringify(db), new RegExp(password));
  assert.equal(db.players["3001"], undefined);
  assert.ok(bot.sentMessages.some(item => item.chatId === 9001 && item.text.includes(password)));
  assert.ok(bot.sentMessages.some(item => item.text.includes("طلب إنشاء حساب موقع")));
});

test("cashier approval activates the manually created site account and notifies the player", async () => {
  const bot = bootBot();
  await hear(bot, "👤 إنشاء حساب", 3002);
  await message(bot, "ManualUser1", 3002);
  await message(bot, "SyntheticPass!456", 3002);
  const request = Object.values(savedDatabase().pendingSiteRegistrations)[0];

  const denied = await callback(bot, "reg_ok:" + request.id, 3002);
  assert.ok(denied.answers.includes("غير مصرح."));
  assert.equal(savedDatabase().players["3002"], undefined);

  await callback(bot, "reg_ok:" + request.id, 9001);
  const db = savedDatabase();
  assert.equal(db.pendingSiteRegistrations[request.id].status, "approved");
  assert.equal(db.players["3002"].siteLink.username, "ManualUser1");
  assert.equal(db.players["3002"].siteLink.status, "approved");
  assert.ok(bot.sentMessages.some(item => item.chatId === 3002 && item.text.includes("تم إنشاء حسابك بنجاح")));
});

test("manual cashier registration rejects non-English usernames and duplicate pending names", async () => {
  const bot = bootBot();
  await hear(bot, "👤 إنشاء حساب", 3003);
  const invalid = await message(bot, "مستخدم123", 3003);
  assert.ok(invalid.replies.some(reply => reply.message.includes("أحرف إنجليزية")));
  await message(bot, "ValidName1", 3003);
  await message(bot, "short", 3003);
  assert.equal(Object.keys(savedDatabase().pendingSiteRegistrations || {}).length, 0);
  await message(bot, "SyntheticPass!789", 3003);
  await hear(bot, "👤 إنشاء حساب", 3004);
  const duplicate = await message(bot, "validname1", 3004);
  assert.ok(duplicate.replies.some(reply => reply.message.includes("مستخدم أو قيد المراجعة")));
});

test("rejected cashier registration remains unapproved and can be retried", async () => {
  const bot = bootBot();
  await hear(bot, "👤 إنشاء حساب", 3005);
  await message(bot, "RetryUser1", 3005);
  await message(bot, "SyntheticPass!987", 3005);
  const request = Object.values(savedDatabase().pendingSiteRegistrations)[0];
  await callback(bot, "reg_no:" + request.id, 9001);
  assert.equal(savedDatabase().pendingSiteRegistrations[request.id].status, "rejected");
  assert.equal(savedDatabase().players["3005"], undefined);
});


test("password-entry Telegram updates bypass durable inbox persistence", async () => {
  const bot = bootBot();
  await hear(bot, "👤 إنشاء حساب", 3010);
  await message(bot, "InboxSafeUser1", 3010);
  const middleware = bot.middlewareHandlers[0];
  const secret = "NoDiskPassword!123";
  const ctx = {
    update: {
      update_id: 71999,
      message: {
        message_id: 99,
        date: 1797465600,
        text: secret,
        chat: { id: 3010, type: "private" },
        from: { id: 3010, is_bot: false, first_name: "Synthetic" }
      }
    }
  };
  let passed = false;
  await middleware(ctx, async () => { passed = true; });
  assert.equal(passed, true);
  assert.equal(savedDatabase().inbox?.["71999"], undefined);
  assert.doesNotMatch(JSON.stringify(savedDatabase()), new RegExp(secret));
});


test("existing bot members can request their first site account without replacing their player record", async () => {
  const db = syntheticDatabase();
  const originalAccountId = db.players["1001"].accountId;
  db.players["1001"].siteLink = null;
  db.players["1001"].siteAccountCreations = 0;
  db.players["1001"].siteAccountReplacementUsed = false;
  const bot = bootBot(db);
  await hear(bot, "👤 إنشاء حساب", 1001);
  await message(bot, "ExistingSiteUser1", 1001);
  await message(bot, "SyntheticExisting!123", 1001);
  const request = Object.values(savedDatabase().pendingSiteRegistrations)[0];
  await callback(bot, "reg_ok:" + request.id, 9001);
  const player = savedDatabase().players["1001"];
  assert.equal(player.accountId, originalAccountId);
  assert.equal(player.siteLink.username, "ExistingSiteUser1");
  assert.equal(player.siteLink.status, "approved");
});

test("cashier registration cannot bypass the two-account lifetime limit", async () => {
  const db = syntheticDatabase();
  db.players["1001"].siteLink = null;
  db.players["1001"].siteAccountCreations = 2;
  db.players["1001"].siteAccountReplacementUsed = true;
  const bot = bootBot(db);
  const result = await hear(bot, "👤 إنشاء حساب", 1001);
  assert.ok(result.replies.some(reply => reply.message.includes("لا توجد فرصة متاحة")));
  assert.equal(savedDatabase().pendingSiteRegistrations, undefined);
});


test("admin broadcast previews first, requires confirmation, and reports per-player delivery", async () => {
  const bot = bootBot();
  const adminCommand = bot.commandHandlers.find(entry => entry.name === "admin");
  assert.ok(adminCommand);

  const deniedMenu = context("/admin", 1001);
  await adminCommand.handler(deniedMenu);
  assert.equal(deniedMenu.replies.length, 0);

  const adminMenu = context("/admin", 9001);
  await adminCommand.handler(adminMenu);
  assert.equal(adminMenu.replies.length, 1);
  assert.match(adminMenu.replies[0].message, /عدد اللاعبين/);
  assert.ok(adminMenu.replies[0].options.reply_markup);

  const deniedStart = await callback(bot, "admin_broadcast_start", 1001);
  assert.ok(deniedStart.answers.includes("غير مصرح."));

  const broadcastCommand = bot.commandHandlers.find(entry => entry.name === "broadcast");
  assert.ok(broadcastCommand);
  await broadcastCommand.handler(context("/broadcast", 9001));
  const draft = await message(bot, "📣 إعلان تجريبي لجميع اللاعبين", 9001);
  assert.match(draft.replies[0].message, /معاينة الرسالة الجماعية/);
  assert.match(draft.replies[0].message, /إعلان تجريبي لجميع اللاعبين/);
  assert.equal(bot.sentMessages.length, 0);

  failNextTelegramSend = true;
  const result = await callback(bot, "admin_broadcast_confirm", 9001);
  assert.ok(result.edits[0].includes("إجمالي اللاعبين المستهدفين: 2"));
  assert.ok(result.edits[0].includes("تم الإرسال: 1"));
  assert.ok(result.edits[0].includes("فشل الإرسال: 1"));
  assert.equal(bot.sentMessages.length, 1);
  assert.equal(bot.sentMessages[0].chatId, 1002);
  assert.equal(bot.sentMessages[0].text, "📣 إعلان تجريبي لجميع اللاعبين");

  const repeated = await callback(bot, "admin_broadcast_confirm", 9001);
  assert.ok(repeated.answers.includes("لا توجد رسالة معلقة للإرسال."));
  assert.equal(bot.sentMessages.length, 1);
});

test("admin decisions are persisted to a private audit trail without player or payment secrets", async () => {
  const db = syntheticDatabase();
  db.deposits = {
    "DEP-1001": {
      id: "DEP-1001", telegramId: "1001", amount: 75, currency: "USD",
      status: "pending", proof: "synthetic-private-proof", createdAt: "2026-12-17T00:00:00.000Z"
    }
  };
  db.pendingSiteRegistrations = {
    "REG-3001": {
      id: "REG-3001", telegramId: "3001", username: "SyntheticAuditUser",
      status: "pending", createdAt: "2026-12-17T00:00:00.000Z"
    }
  };
  const bot = bootBot(db);

  await callback(bot, "dep_no:DEP-1001", 1001);
  assert.equal(savedDatabase().audit?.length || 0, 0);
  await callback(bot, "dep_no:DEP-1001", 9001);
  await callback(bot, "reg_no:REG-3001", 9001);

  const stored = savedDatabase();
  assert.equal(stored.audit.length, 2);
  assert.deepEqual(stored.audit.map(event => [event.entityType, event.requestId, event.action]), [
    ["deposit", "DEP-1001", "rejected"],
    ["cashier_registration", "REG-3001", "rejected"]
  ]);
  assert.ok(stored.audit.every(event => event.actorId === "9001" && event.occurredAt));
  assert.doesNotMatch(JSON.stringify(stored.audit), /synthetic-private-proof|SyntheticAuditUser|"telegramId"|"proof"|"address"/);
  assert.ok(stored.audit.every(event => event.telegramId === undefined && event.proof === undefined && event.address === undefined));

  const auditCommand = bot.commandHandlers.find(entry => entry.name === "audit");
  assert.ok(auditCommand);
  const denied = context("/audit", 1001);
  await auditCommand.handler(denied);
  assert.equal(denied.replies.length, 0);
  const adminView = context("/audit", 9001);
  await auditCommand.handler(adminView);
  assert.equal(adminView.replies.length, 1);
  assert.match(adminView.replies[0].message, /DEP-1001/);
  assert.match(adminView.replies[0].message, /REG-3001/);
  assert.doesNotMatch(adminView.replies[0].message, /SyntheticAuditUser|synthetic-private-proof|Telegram ID|عنوان الاستلام/);
});

test.after(() => {
  fs.existsSync = originalFs.existsSync;
  fs.readFileSync = originalFs.readFileSync;
  fs.writeFileSync = originalFs.writeFileSync;
  fs.renameSync = originalFs.renameSync;
  failDatabaseWrite = false;
  failDatabaseRename = false;
  failDatabaseRenameOnCall = null;
  failInboxCompletionWrite = false;
  capturedInboxCompletionCrashSnapshot = null;
  databaseRenameCalls = 0;
  failNextTelegramSend = false;
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.ADMIN_ID;
});
