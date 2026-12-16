"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const policy = require("./transaction-policy");

const player = {
  telegramId: "synthetic-100",
  accountId: "LION-123456",
  ownerId: null,
  siteLink: { username: "SyntheticUser", status: "approved" }
};

const pendingDeposit = {
  id: "DEP-TEST-1",
  method: "شام كاش - ليرة سورية",
  proof: "123456789",
  status: "pending"
};

test("deposit requires an approved site account", () => {
  const result = policy.buildDepositRequest({
    player: { ...player, siteLink: { ...player.siteLink, status: "pending" } },
    methodKey: "sham_syp", amount: 1000, proof: "123456789",
    requestId: "DEP-TEST-2", telegramId: "synthetic-100"
  });
  assert.deepEqual(result, { ok: false, reason: "site_account_not_approved" });
});

test("deposit rejects invalid methods and invalid amounts", () => {
  const base = { player, amount: 1000, proof: "123456789",
    requestId: "DEP-TEST-2", telegramId: "synthetic-100" };
  assert.equal(policy.buildDepositRequest({ ...base, methodKey: "unknown" }).reason, "invalid_payment_method");
  assert.equal(policy.buildDepositRequest({ ...base, methodKey: "sham_syp", amount: 0 }).reason, "invalid_amount");
  assert.equal(policy.buildDepositRequest({ ...base, methodKey: "sham_syp", amount: Infinity }).reason, "invalid_amount");
});

test("deposit normalizes Arabic digits and creates a pending synthetic request", () => {
  const result = policy.buildDepositRequest({
    player, methodKey: "sham_syp", amount: 2500,
    proof: "١٢٣٤٥٦٧٨٩", requestId: "DEP-TEST-2",
    telegramId: "synthetic-100", now: "2026-12-16T00:00:00.000Z"
  });
  assert.equal(result.ok, true);
  assert.equal(result.request.proof, "123456789");
  assert.equal(result.request.status, "pending");
  assert.equal(result.request.amount, 2500);
  assert.equal(result.request.telegramId, "synthetic-100");
});

test("deposit rejects duplicate reference for the same payment method", () => {
  const result = policy.buildDepositRequest({
    player, methodKey: "sham_syp", amount: 1000, proof: "123456789",
    existingDeposits: { old: pendingDeposit },
    requestId: "DEP-TEST-2", telegramId: "synthetic-100"
  });
  assert.deepEqual(result, { ok: false, reason: "duplicate_payment_reference" });
});

test("same reference under a different payment method is not treated as duplicate", () => {
  const result = policy.buildDepositRequest({
    player, methodKey: "sham_usd", amount: 10, proof: "123456789",
    existingDeposits: { old: pendingDeposit },
    requestId: "DEP-TEST-2", telegramId: "synthetic-100"
  });
  assert.equal(result.ok, true);
  assert.equal(result.request.currency, "USD");
});

test("withdrawal requires approved site account, valid amount, currency and address", () => {
  const base = { player, amount: 100, currency: "USD", address: "wallet-synthetic",
    requestId: "WDR-TEST-1", telegramId: "synthetic-100" };
  assert.equal(policy.buildWithdrawalRequest({ ...base, player: null }).reason, "site_account_not_approved");
  assert.equal(policy.buildWithdrawalRequest({ ...base, amount: -1 }).reason, "invalid_amount");
  assert.equal(policy.buildWithdrawalRequest({ ...base, currency: "EUR" }).reason, "invalid_currency");
  assert.equal(policy.buildWithdrawalRequest({ ...base, address: " " }).reason, "invalid_withdrawal_address");
});

test("withdrawal rejects amounts above the transaction ceiling", () => {
  const result = policy.buildWithdrawalRequest({
    player, amount: 100000000001, currency: "USD", address: "synthetic-address",
    requestId: "WDR-TEST-OVER-LIMIT", telegramId: "synthetic-100"
  });
  assert.deepEqual(result, { ok: false, reason: "invalid_amount" });
});

test("withdrawal calculates the required 15 percent commission and net amount", () => {
  const result = policy.buildWithdrawalRequest({
    player, amount: 200, currency: "USD", address: " synthetic-address ",
    requestId: "WDR-TEST-1", telegramId: "synthetic-100"
  });
  assert.equal(result.ok, true);
  assert.equal(result.request.fee, 30);
  assert.equal(result.request.net, 170);
  assert.equal(result.request.address, "synthetic-address");
  assert.equal(result.request.status, "pending");
});

test("only the configured administrator can transition a pending request", () => {
  const result = policy.transitionRequest({
    request: pendingDeposit, actorId: "synthetic-player",
    adminId: "synthetic-admin", outcome: "completed"
  });
  assert.deepEqual(result, { ok: false, reason: "unauthorized" });
});

test("admin transition fails closed when actor or configured admin ID is missing", () => {
  assert.deepEqual(policy.transitionRequest({
    request: pendingDeposit, outcome: "completed"
  }), { ok: false, reason: "unauthorized" });
  assert.deepEqual(policy.transitionRequest({
    request: pendingDeposit, actorId: "synthetic-admin",
    outcome: "completed"
  }), { ok: false, reason: "unauthorized" });
});

test("administrator can complete or reject a pending request once", () => {
  const completed = policy.transitionRequest({
    request: pendingDeposit, actorId: "synthetic-admin",
    adminId: "synthetic-admin", outcome: "completed",
    now: "2026-12-16T00:00:00.000Z"
  });
  assert.equal(completed.ok, true);
  assert.equal(completed.request.status, "completed");
  assert.equal(completed.request.processedAt, "2026-12-16T00:00:00.000Z");

  const rejected = policy.transitionRequest({
    request: pendingDeposit, actorId: "synthetic-admin",
    adminId: "synthetic-admin", outcome: "rejected"
  });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.request.status, "rejected");
});

test("completed or rejected requests cannot be processed again", () => {
  for (const status of ["completed", "rejected"]) {
    const result = policy.transitionRequest({
      request: { ...pendingDeposit, status },
      actorId: "synthetic-admin", adminId: "synthetic-admin",
      outcome: "completed"
    });
    assert.deepEqual(result, { ok: false, reason: "request_not_pending" });
  }
});

test("invalid transition outcome is rejected", () => {
  const result = policy.transitionRequest({
    request: pendingDeposit, actorId: "synthetic-admin",
    adminId: "synthetic-admin", outcome: "refunded"
  });
  assert.deepEqual(result, { ok: false, reason: "invalid_outcome" });
});

test("policy helpers do not mutate the supplied player or existing transaction records", () => {
  const playerCopy = structuredClone(player);
  const depositsCopy = structuredClone({ old: pendingDeposit });
  policy.buildDepositRequest({
    player, methodKey: "sham_syp", amount: 1000, proof: "987654321",
    existingDeposits: { old: pendingDeposit },
    requestId: "DEP-TEST-3", telegramId: "synthetic-100"
  });
  policy.buildWithdrawalRequest({
    player, amount: 100, currency: "USD", address: "synthetic",
    requestId: "WDR-TEST-2", telegramId: "synthetic-100"
  });
  policy.transitionRequest({
    request: pendingDeposit, actorId: "synthetic-admin",
    adminId: "synthetic-admin", outcome: "completed"
  });
  assert.deepEqual(player, playerCopy);
  assert.deepEqual({ old: pendingDeposit }, depositsCopy);
});
