"use strict";

function normalizeDigits(value) {
  return String(value)
    .replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 0x06F0));
}

function validatePaymentReference(method, value) {
  const required =
    method === "sham_syp" || method === "sham_usd" ? 9 :
    method === "syriatel" ? 12 :
    null;

  const original = String(value);
  if (required === null) return { valid: true, value: original, required: null };

  const normalized = normalizeDigits(original).trim();
  return {
    valid: new RegExp(`^[0-9]{${required}}$`).test(normalized),
    value: normalized,
    required
  };
}

module.exports = { normalizeDigits, validatePaymentReference };
