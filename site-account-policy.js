"use strict";
function accountCount(player) {
  if (!player) return 0;
  if (Number.isInteger(player.siteAccountCreations) && player.siteAccountCreations >= 0) return player.siteAccountCreations;
  return player.siteLink?.status === "approved" ? 1 : 0;
}
function replacementUsed(player) {
  return player?.siteAccountReplacementUsed === true;
}
function canRequestSiteAccount(player) {
  if (!player || player.siteLink?.status === "approved" || player.siteLink?.status === "pending") return false;
  const count = accountCount(player), used = replacementUsed(player);
  return (count === 0 && !used) || (count === 1 && used);
}
function canDeleteSiteAccount(player) {
  return Boolean(player && player.siteLink?.status === "approved" &&
    typeof player.siteLink.username === "string" && player.siteLink.username.length > 0 &&
    accountCount(player) === 1 && !replacementUsed(player));
}
function validSiteUsername(value) {
  return typeof value === "string" && value.length >= 3 && value.length <= 40 && /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z\d]+$/.test(value);
}
function approveSiteAccount(player, reviewedBy, now = new Date().toISOString()) {
  if (!player || player.siteLink?.status !== "pending" || !validSiteUsername(player.siteLink.username)) {
    return { ok: false, reason: "not_pending_or_invalid_username" };
  }
  const count = accountCount(player), used = replacementUsed(player);
  if (count === 0 && !used) player.siteAccountCreations = 1;
  else if (count === 1 && used) player.siteAccountCreations = 2;
  else return { ok: false, reason: "no_opportunities" };
  player.siteAccountReplacementUsed = used;
  player.siteLink.status = "approved";
  player.siteLink.reviewedAt = now;
  player.siteLink.reviewedBy = String(reviewedBy);
  return { ok: true, count: player.siteAccountCreations };
}
function deleteFirstSiteAccount(player, now = new Date().toISOString()) {
  if (!canDeleteSiteAccount(player)) return { ok: false, reason: "not_deletable" };
  if (!Array.isArray(player.siteAccountHistory)) player.siteAccountHistory = [];
  player.siteAccountHistory.push({ username: player.siteLink.username, deletedAt: now });
  player.siteAccountCreations = 1;
  player.siteAccountReplacementUsed = true;
  player.siteLink = null;
  return { ok: true };
}
module.exports = { accountCount, canRequestSiteAccount, canDeleteSiteAccount, validSiteUsername, approveSiteAccount, deleteFirstSiteAccount };
