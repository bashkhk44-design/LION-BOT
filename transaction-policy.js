"use strict";

const { validatePaymentReference } = require("./payment-reference");

const METHODS = Object.freeze({
  sham_syp: Object.freeze({ name: "شام كاش - ليرة سورية", currency: "SYP" }),
  sham_usd: Object.freeze({ name: "شام كاش - دولار", currency: "USD" }),
  syriatel: Object.freeze({ name: "سيرياتيل كاش", currency: "SYP" })
});

function hasApprovedSiteAccount(player) {
  return Boolean(player && player.siteLink &&
    player.siteLink.status === "approved" &&
    typeof player.siteLink.username === "string" &&
    player.siteLink.username.trim().length > 0);
}

function failure(reason) {
  return { ok: false, reason };
}

function buildDepositRequest(input) {
  const {
    player, methodKey, amount, proof, existingDeposits = {},
    requestId, telegramId, now = new Date().toISOString()
  } = input || {};

  if (!hasApprovedSiteAccount(player)) return failure("site_account_not_approved");
  const method = METHODS[methodKey];
  if (!method) return failure("invalid_payment_method");
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000000) {
    return failure("invalid_amount");
  }

  const validation = validatePaymentReference(methodKey, proof);
  if (!validation.valid) return failure("invalid_payment_reference");

  const duplicate = Object.values(existingDeposits).some(request =>
    request && request.method === method.name &&
    String(request.proof) === validation.value
  );
  if (duplicate) return failure("duplicate_payment_reference");
  if (typeof requestId !== "string" || !requestId) return failure("invalid_request_id");

  return {
    ok: true,
    request: {
      id: requestId,
      telegramId: String(telegramId),
      accountId: player.accountId,
      siteUsername: player.siteLink.username,
      ownerId: player.ownerId || null,
      amount,
      currency: method.currency,
      method: method.name,
      proof: validation.value,
      status: "pending",
      createdAt: now
    }
  };
}

function buildWithdrawalRequest(input) {
  const {
    player, amount, currency, address, requestId, telegramId,
    now = new Date().toISOString()
  } = input || {};

  if (!hasApprovedSiteAccount(player)) return failure("site_account_not_approved");
  if (!Number.isFinite(amount) || amount <= 0) return failure("invalid_amount");
  if (currency !== "SYP" && currency !== "USD") return failure("invalid_currency");
  if (typeof address !== "string" || !address.trim()) return failure("invalid_withdrawal_address");
  if (typeof requestId !== "string" || !requestId) return failure("invalid_request_id");

  const fee = amount * 0.15;
  const net = amount - fee;
  return {
    ok: true,
    request: {
      id: requestId,
      telegramId: String(telegramId),
      accountId: player.accountId,
      siteUsername: player.siteLink.username,
      ownerId: player.ownerId || null,
      amount,
      fee,
      net,
      currency,
      address: address.trim(),
      status: "pending",
      createdAt: now
    }
  };
}

function transitionRequest(input) {
  const { request, actorId, adminId, outcome, now = new Date().toISOString() } = input || {};
  if (String(actorId) !== String(adminId)) return failure("unauthorized");
  if (!request || request.status !== "pending") return failure("request_not_pending");
  if (outcome !== "completed" && outcome !== "rejected") return failure("invalid_outcome");

  return {
    ok: true,
    request: {
      ...request,
      status: outcome,
      ...(outcome === "completed" || request.type === "withdrawal" ? { processedAt: now } : {})
    }
  };
}

module.exports = {
  METHODS,
  hasApprovedSiteAccount,
  buildDepositRequest,
  buildWithdrawalRequest,
  transitionRequest
};
