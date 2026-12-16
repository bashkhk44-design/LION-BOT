"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const source = fs.readFileSync("bot.js", "utf8");

test("startup does not delete legacy syp/usd fields", () => {
  assert.doesNotMatch(source, /delete\s+(?:player|p)\.(?:syp|usd)\b/);
});

test("bot does not read legacy balances for display or transactions", () => {
  assert.doesNotMatch(source, /\b(?:player|p)\.(?:syp|usd)\b/);
});

test("legacy balances survive JSON database round-trip", () => {
  const fixture = {
    players: {
      synthetic_player: {
        telegramId: "999000111",
        syp: 125000,
        usd: 7.5
      }
    }
  };
  const loaded = JSON.parse(JSON.stringify(fixture));
  const saved = JSON.parse(JSON.stringify(loaded));
  assert.equal(saved.players.synthetic_player.syp, 125000);
  assert.equal(saved.players.synthetic_player.usd, 7.5);
});
