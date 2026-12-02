// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft

export const fold = (text: string) => text.normalize("NFKC")
  .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
  .replace(/[−‒–—﹣]/g, "-").toLowerCase();

const chinese = "零〇一二兩两三四五六七八九十百千萬万億亿兆壹貳贰參叁肆伍陸陆柒捌玖拾佰仟廿卅卌半";
const identifier = /[a-z\d]+(?:[-_.][a-z\d]+)*/g;
const date = /(?<![\p{N}/-])(?:(\d{4})\s*(?:年\s*|[/\-])\s*)?(\d{1,2})\s*(?:月\s*(\d{1,2})\s*[日號号]|\/(\d{1,2})(?![\d/]))/gu;
const currency = /(?:nt\$|us\$|hk\$|rmb|twd|usd|[$€¥£])\s*$/;
const unit = /^\s*([a-z]+\d*|°\s*[cf]?|公斤|公克|公噸|公分|公尺|毫米|公釐|厘米|公里|分鐘|小時|毫秒|平方公尺|攝氏度|華氏度|度角|[%‰度元圓件個个套組组台臺片支箱包顆颗瓶張张噸吨秒克尺米吋])/;
const numeric = new RegExp(`[+-]?(?:[0-9]+(?:\\.[0-9]+)?|\\.[0-9]+)|[\\p{N}${chinese}]+(?:[點点][\\p{N}${chinese}]+)?`, "gu");

// The same literal field must be attached to the value on both sides.
// Allow grammatical connectors between a field and a value.
const fields = "交貨|交付|出貨|交|單價|報價|價格|金額|總價|成本|總重量|淨重|毛重|重量|最高溫度|最低溫度|溫度|治具|超差|平面度|公差|厚度|高度|寬度|長度|直徑|數量|庫存|良率|比例|折扣|濕度|壓力|速度|轉速|電壓|電流|功率|容量|期限|截止|完成";
const beforeField = new RegExp(`(${fields})(?:\\s|為|是|維持|要求|須於|應於|需於|於|在|：|:|=)*$`);
// The delivery or modification verb may follow the date. Both forms of the
// modification deadline contain the literal field 改.
const afterField = new RegExp(`^\\s*的\\s*(${fields})`);
const afterDateField = /^\s*(?:前\s*)?(?:(交貨|交付|出貨|交)|(?:完成修|修)?(改)(?=好|[\s。]|$))/u;

type Claim = { value: string; unit: string; field: string };
type Clause = { ids: string[]; claims: Claim[] };

function fieldBefore(text: string): string {
  return text.slice(-24).match(beforeField)?.[1] ?? "";
}

function identifiers(text: string) {
  return [...text.matchAll(identifier)].filter(([word]) => /[a-z]/.test(word) && /\d/.test(word)
    && !/^\d+(?:\.\d+)?[a-z]+\d*$/.test(word));
}

const normalize = (text: string) => fold(text)
  .replace(/(?<=\d),(?=\d{3}(?!\d))/g, "")
  .replace(/(?<![\p{L}\p{N}])\.(?=\d)/gu, "0.");

function sentenceLines(text: string): string {
  return normalize(text).split(/[。！？!?\n]|\.(?![a-z\d])/u)
    .map((sentence) => sentence.trim().replace(/\s+/g, " ")).filter(Boolean).join("\n");
}

function clauses(input: string): Clause[] {
  const text = normalize(input);
  let scope: string[] = [];
  return text.split(/[。！？!?\n,、;…]|\.(?![a-z\d])/u).map((raw) => {
    const text = raw.trim().replace(/\s+/g, " ");
    const ids = identifiers(text);
    if (ids.length) scope = ids.map(([id]) => id);
    const withoutIds = text.replace(identifier, (word, index) =>
      ids.some((id) => id.index === index) ? " ".repeat(word.length) : word);
    const dates = [...withoutIds.matchAll(date)].filter(([, , month, chineseDay, slashDay]) =>
      Number(month) >= 1 && Number(month) <= 12 && Number(chineseDay ?? slashDay) >= 1 && Number(chineseDay ?? slashDay) <= 31);
    const claims: Claim[] = [];
    for (const match of dates) {
      const [raw, year, month, chineseDay, slashDay] = match;
      const day = chineseDay ?? slashDay;
      const before = text.slice(0, match.index);
      const after = text.slice(match.index + raw.length);
      const trailing = after.match(afterDateField);
      claims.push({
        value: [year, String(Number(month)), String(Number(day))].join("/"),
        unit: "date",
        field: fieldBefore(before) || trailing?.[1] || trailing?.[2] || "",
      });
    }
    for (const match of withoutIds.matchAll(numeric)) {
      if (dates.some((d) => match.index >= d.index && match.index < d.index + d[0].length)) continue;
      const before = text.slice(0, match.index);
      const after = text.slice(match.index + match[0].length);
      const prefix = before.match(currency);
      const suffix = after.match(unit);
      claims.push({
        value: match[0].replace(/^\+/, ""),
        unit: [prefix?.[0].trim(), suffix?.[1].replace(/\s+/g, "")].filter(Boolean).join(" ")
          || (!after.trim() ? "bare" : ""),
        field: fieldBefore(prefix ? before.slice(0, prefix.index) : before)
          || (!before.trim() && suffix ? after.slice(suffix[0].length).match(afterField)?.[1] ?? "" : ""),
      });
    }
    return { ids: scope, claims };
  });
}

export function supportsNumbers(answer: string, quotes: readonly string[]): boolean {
  // Keep literal excerpts available for formats outside the claim grammar.
  const passage = sentenceLines(answer);
  if (passage && quotes.some((quote) => `\n${sentenceLines(quote)}\n`.includes(`\n${passage}\n`))) return true;
  const cited = quotes.flatMap(clauses);
  return clauses(answer).every(({ ids, claims }) => {
    if (!ids.length && !claims.length) return true;
    const sources = cited.filter((clause) => ids.every((id) => clause.ids.includes(id)));
    if (!sources.length) return false;
    return claims.every((claim) => claim.field && claim.unit && sources.some((clause) =>
      clause.claims.some(({ field, unit, value }) => field === claim.field && unit === claim.unit && value === claim.value)));
  });
}
