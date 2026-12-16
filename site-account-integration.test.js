"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "bot.js"), "utf8");

test("bot imports the centralized website account policy", () => {
  assert.match(source, /require\(["']\.\/site-account-policy["']\)/);
});

test("main keyboard gates website actions and exposes only first-link deletion", () => {
  assert.match(source, /sitePolicy\.canRequestSiteAccount\(player\)/);
  assert.match(source, /sitePolicy\.canDeleteSiteAccount\(player\)/);
  assert.match(source, /حذف ارتباط الموقع/);
});

test("website username entry rechecks opportunity and validates English-only names", () => {
  assert.match(source, /if \(!sitePolicy\.canRequestSiteAccount\(player\)\)/);
  assert.match(source, /sitePolicy\.validSiteUsername\(value\)/);
  assert.match(source, /status: "pending"/);
});

test("administrator approval uses the policy to enforce the opportunity limit", () => {
  assert.match(source, /sitePolicy\.approveSiteAccount\(player, ctx\.from\.id\)/);
  assert.match(source, /لا توجد فرصة متاحة لاعتماد حساب آخر/);
});

test("deleting a site link preserves the player record", () => {
  assert.match(source, /sitePolicy\.deleteFirstSiteAccount\(player\)/);
  assert.doesNotMatch(source, /delete\s+db\.players\[id\]/);
});

test("approval and rejection refresh the player's keyboard", () => {
  assert.match(source, /reply_markup: mainKeyboard\(id\)/);
  assert.match(source, /player\.siteLink\.status = "rejected"/);
});

test("USDT is not offered until the intended TRC20 address is configured", () => {
  assert.doesNotMatch(source, /USDT.*BEP20/);
  assert.doesNotMatch(source, /0x172ae5bCaEcbFe258b70b41EC372bB2f8E04C761/);
});

test("withdrawal commission is 15 percent throughout the player flow", () => {
  assert.ok(source.includes("const fee = amount * 0.15"));
  assert.match(source, /عمولة 15%/);
  assert.match(source, /العمولة 15%/);
});
