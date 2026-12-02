// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
type Span = { start: number; end: number };
const redacted = "[redacted]";
const graphemes = new Intl.Segmenter();
const invisible = /\p{Default_Ignorable_Code_Point}/gu;
const maxText = 128_000;

const keyPrefixes = ["sk-", "sk_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-", "AIza", "nvapi-"];
const splitPrefix = keyPrefixes.map((prefix) => [...prefix].join("[ \t\r\n]*")).join("|");
const splitKey = new RegExp(String.raw`\b(?:${splitPrefix})[ \t\r\n]*[\w-]+(?:[ \t\r\n]+[\w-]+){0,8}`, "gi");

const rules = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:authorization\s*:\s*)?bearer\s+[\w.+/=-]+/gi,
  /\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|nvapi-)[\w-]{8,}\b|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/gi,
  splitKey,
  /\b(?:AKIA|ASIA)(?:[ \t\r\n]*[A-Z0-9]){16}\b/g,
  /\beyJ[\w-]+[ \t\r\n]*\.[ \t\r\n]*[\w-]+[ \t\r\n]*\.[ \t\r\n]*[\w-]+/g,
];

function urlSecrets(text: string): Span[] {
  const spans: Span[] = [];
  for (const match of text.matchAll(/(?:[a-z][a-z\d+.-]*:\/\/|(?<!:)\/\/)[^\s<>"'`]+/gi)) {
    const raw = match[0];
    try {
      const url = new URL(raw, "https://mask.invalid");
      if (url.username || url.password || [...url.searchParams.keys()].some((key) =>
        /token|key|secret|signature|credential|password|auth|^sig$/i.test(key.normalize("NFKC").replace(invisible, "")))) {
        spans.push({ start: match.index, end: match.index + raw.length });
      }
    } catch { /* An invalid URL is still scanned by the credential patterns. */ }
  }
  return spans;
}

const labeled = /((?:\b(?:pass(?:word|wd)?|api[_ -]?key|access[_ -]?token|client[_ -]?secret|secret)\b|密碼|金鑰)\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,，;；]+)/gi;

function knownSecrets(text: string): Span[] {
  const values = [...text.matchAll(labeled)].map((match) => ({ start: match.index + match[1].length, end: match.index + match[0].length }));
  return [...values, ...urlSecrets(text), ...rules.flatMap((rule) => [...text.matchAll(rule)].map(({ 0: value, index }) =>
    ({ start: index, end: index + value.length })))];
}

function opaque(token: string): boolean {
  if (token.length > 4096) return true;
  const hex = /^[a-f\d]{2,}$/i.test(token);
  const decodings = hex && token.length % 2 === 0 ? ["hex", "base64url"] as const : ["base64url"] as const;
  for (const encoding of decodings) {
    const decoded = Buffer.from(token, encoding).toString("utf8").normalize("NFKC").replace(invisible, "");
    if (knownSecrets(decoded).length) return true;
  }
  if (hex && token.length >= 40) return true;
  const counts = new Map<string, number>();
  for (const char of token) counts.set(char, (counts.get(char) ?? 0) + 1);
  const entropy = [...counts.values()].reduce((sum, count) => {
    const fraction = count / token.length;
    return sum - fraction * Math.log2(fraction);
  }, 0);
  return token.length >= 32 && entropy >= 3.7;
}

function scan(original: string): { text: string; positions: (Span | undefined)[]; redactions: Span[] } {
  if (original.length > maxText) return { text: redacted, positions: [], redactions: [{ start: 0, end: original.length }] };
  let normalized = "";
  const mapping: Span[] = [];
  for (const { segment, index } of graphemes.segment(original)) {
    const clean = segment.normalize("NFKC").replace(invisible, "");
    normalized += clean;
    const span = { start: index, end: index + segment.length };
    for (let i = 0; i < clean.length; i++) mapping.push(span);
  }
  const spans = knownSecrets(normalized);
  for (const { 0: token, index } of normalized.matchAll(/[\w+/-]{20,}={0,2}/g)) {
    if (opaque(token)) spans.push({ start: index, end: index + token.length });
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const redactions: Span[] = [];
  let text = "";
  const positions: (Span | undefined)[] = [];
  let cursor = 0;
  for (const { start, end } of spans) {
    if (end <= cursor) continue;
    const originalSpan = { start: mapping[start].start, end: mapping[end - 1].end };
    const previous = redactions.at(-1);
    if (previous && previous.end >= originalSpan.start) previous.end = Math.max(previous.end, originalSpan.end);
    else redactions.push(originalSpan);
    if (start >= cursor) {
      text += normalized.slice(cursor, start) + redacted;
      for (let i = cursor; i < start; i++) positions.push(mapping[i]);
      for (let i = 0; i < redacted.length; i++) positions.push(undefined);
    }
    cursor = end;
  }
  text += normalized.slice(cursor);
  return { text, positions: positions.concat(mapping.slice(cursor)), redactions };
}

export function maskWithPositions(original: string): { text: string; positions: (Span | undefined)[] } {
  const { text, positions } = scan(original);
  return { text, positions };
}

export function maskOriginal(original: string): string {
  const { redactions } = scan(original);
  let text = "";
  let cursor = 0;
  for (const { start, end } of redactions) {
    text += original.slice(cursor, start) + redacted;
    cursor = end;
  }
  return text + original.slice(cursor);
}

export function mask(text: string): string {
  return scan(text).text;
}
