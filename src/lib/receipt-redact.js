/** receipt-redact.js — making stored and printed text safe: secrets and hidden characters. */

const SECRETS = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/g,
  /\bxox[abpr]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{12,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // Also a block whose start fell outside the retained text, or whose end is not there.
  /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|^)(?:(?!-----BEGIN )[\s\S])*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/g,
];

export function looksSecret(text) {
  return SECRETS.some((re) => new RegExp(re.source, re.flags.replace('g', '')).test(text));
}

export function redact(text, values = []) {
  const literal = [...values].filter(Boolean).sort((a, b) => b.length - a.length);
  const withoutValues = literal.reduce((out, value) => out.replaceAll(value, '[redacted]'), text);
  return SECRETS.reduce((out, re) => out.replace(re, '[redacted]'), withoutValues);
}

/** Control and invisible characters, so a spec cannot hide a check from its approver. */
export function visible(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
