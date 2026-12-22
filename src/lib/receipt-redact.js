/** receipt-redact.js — making stored and printed text safe: secrets and hidden characters. */

const SECRETS = [
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{8,}/g,
  /gh[pousr]_[A-Za-z0-9]{8,}/g,
  /github_pat_[A-Za-z0-9_]{8,}/g,
  /xox[abpr]-[A-Za-z0-9-]{8,}/g,
  /AKIA[0-9A-Z]{12,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // Also a block whose start fell outside the retained text, or whose end is not there.
  /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|^)(?:(?!-----BEGIN )[\s\S])*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/g,
];
/** Colour and other terminal sequences, which can split or glue onto a secret. */
const TERMINAL_CODES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;

export function looksSecret(text) {
  return SECRETS.some((re) => new RegExp(re.source, re.flags.replace('g', '')).test(text));
}

/** Text cut at its start can open with the end of a secret that no pattern
 *  recognises: remove a known value's remainder, then the first two words. */
function dropCutStart(text, values) {
  let rest = text.replace(/^\ufffd+/, ''); // a character cut in half
  for (const value of values) {
    for (let from = 1; from < value.length; from += 1) {
      if (rest.startsWith(value.slice(from))) { rest = rest.slice(value.length - from); break; }
    }
  }
  return rest.replace(/^\s*\S*\s*\S*/, '');
}

export function redact(raw, values = [], { cutStart = false } = {}) {
  const literal = values.filter(Boolean).sort((a, b) => b.length - a.length);
  const plain = raw.replace(TERMINAL_CODES, '');
  const text = cutStart ? dropCutStart(plain, literal) : plain;
  const withoutValues = literal.reduce((out, value) => out.replaceAll(value, '[redacted]'), text);
  return SECRETS.reduce((out, re) => out.replace(re, '[redacted]'), withoutValues);
}

/** Control, invisible and unassigned characters, so a spec cannot hide a check
 *  from its approver or smuggle text to the agent. */
export function visible(text) {
  return String(text).replace(/[\p{C}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu,
    (c) => `\\u{${c.codePointAt(0).toString(16)}}`);
}
