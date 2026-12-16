"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { validatePaymentReference } = require("./payment-reference");

test("Sham Cash accepts exactly 9 Western digits", () => {
  assert.equal(validatePaymentReference("sham_syp", "123456789").valid, true);
  assert.equal(validatePaymentReference("sham_usd", "123456789").valid, true);
});

test("Sham Cash rejects 8 or 10 digits", () => {
  assert.equal(validatePaymentReference("sham_syp", "12345678").valid, false);
  assert.equal(validatePaymentReference("sham_usd", "1234567890").valid, false);
});

test("Sham Cash converts Arabic-Indic digits", () => {
  const result = validatePaymentReference("sham_syp", "١٢٣٤٥٦٧٨٩");
  assert.equal(result.valid, true);
  assert.equal(result.value, "123456789");
});

test("Sham Cash converts Persian digits", () => {
  const result = validatePaymentReference("sham_usd", "۱۲۳۴۵۶۷۸۹");
  assert.equal(result.valid, true);
  assert.equal(result.value, "123456789");
});

test("Syriatel accepts exactly 12 digits", () => {
  assert.equal(validatePaymentReference("syriatel", "123456789012").valid, true);
  assert.equal(validatePaymentReference("syriatel", "١٢٣٤٥٦٧٨٩٠١٢").value, "123456789012");
});

test("Syriatel rejects 11 or 13 digits", () => {
  assert.equal(validatePaymentReference("syriatel", "12345678901").valid, false);
  assert.equal(validatePaymentReference("syriatel", "1234567890123").valid, false);
});

test("Numeric references reject letters, spaces inside, and symbols", () => {
  assert.equal(validatePaymentReference("sham_syp", "12345 6789").valid, false);
  assert.equal(validatePaymentReference("sham_syp", "12345678a").valid, false);
  assert.equal(validatePaymentReference("syriatel", "12345678901-2").valid, false);
});

test("USDT behavior remains unchanged", () => {
  const reference = "0xABC123-example";
  const result = validatePaymentReference("usdt", reference);
  assert.equal(result.valid, true);
  assert.equal(result.value, reference);
  assert.equal(result.required, null);
});
