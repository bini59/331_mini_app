// 최소 XLSX 리더: 시트 이름과 셀 값(문자열/숫자/불리언)만 읽는다. DOMParser 없이 동작해 Node 테스트에서도 쓴다.
import { extractEntry, listEntries } from "./zip.js";

export class XlsxFormatError extends Error {
  constructor(message = "엑셀(xlsx) 파일을 읽을 수 없어요") {
    super(message);
    this.code = "format";
  }
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
export function decodeXml(s) {
  return s
    .replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (m, e) => {
      if (e[0] === "#") {
        const code = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e] ?? m;
    })
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

/** 네임스페이스 접두사(<x:row> 등)를 떼어 정규식을 단순하게 한다. */
const stripPrefixes = (xml) => xml.replace(/<(\/?)[A-Za-z_][\w.-]*:/g, "<$1");

function attr(attrs, name) {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? decodeXml(m[2] ?? m[3] ?? "") : null;
}

/** <t> 텍스트를 모두 이어 붙인다(rich text 지원, 발음 표기 rPh 제외). */
function textOf(xml) {
  const cleaned = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
  let out = "";
  for (const m of cleaned.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)) out += decodeXml(m[1] ?? "");
  return out;
}

export function colIndex(ref) {
  const m = /^([A-Z]+)/.exec(ref);
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function parseSharedStrings(xml) {
  const out = [];
  for (const m of stripPrefixes(xml).matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)) out.push(textOf(m[1] ?? ""));
  return out;
}

/** 시트 XML → 2차원 배열(빈 셀은 null). */
export function parseSheet(xml, shared) {
  const rows = [];
  const body = stripPrefixes(xml);
  let nextRow = 0;
  for (const rm of body.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const r = attr(rm[1], "r");
    const ri = r ? Number(r) - 1 : nextRow;
    nextRow = ri + 1;
    const row = [];
    let nextCol = 0;
    for (const cm of (rm[2] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = attr(cm[1], "r");
      const ci = ref ? colIndex(ref) : nextCol;
      nextCol = ci + 1;
      const t = attr(cm[1], "t") ?? "n";
      const inner = cm[2] ?? "";
      const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
      const v = vm ? decodeXml(vm[1]) : null;
      let value = null;
      if (t === "s") value = v == null ? null : (shared[Number(v)] ?? "");
      else if (t === "inlineStr") value = textOf(/<is\b[^>]*>([\s\S]*?)<\/is>/.exec(inner)?.[1] ?? "");
      else if (t === "str" || t === "e") value = v;
      else if (t === "b") value = v == null ? null : v === "1";
      else if (v != null && v !== "") {
        const num = Number(v);
        value = Number.isFinite(num) ? num : v;
      }
      while (row.length < ci) row.push(null);
      row[ci] = value;
    }
    while (rows.length < ri) rows.push([]);
    rows[ri] = row;
  }
  return rows;
}

function resolveTarget(target) {
  if (target.startsWith("/")) return target.slice(1);
  const parts = ["xl"];
  for (const seg of target.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

/** xlsx 바이트 → { sheets: [{ name, rows }] }. */
export async function readXlsx(bytes) {
  let entries;
  try {
    entries = listEntries(bytes);
  } catch {
    throw new XlsxFormatError();
  }
  const byName = new Map(entries.map((e) => [e.name.replace(/\\/g, "/"), e]));
  const text = async (name) => {
    const e = byName.get(name);
    if (!e) return null;
    try {
      return new TextDecoder("utf-8").decode(await extractEntry(bytes, e));
    } catch {
      throw new XlsxFormatError();
    }
  };
  const workbook = await text("xl/workbook.xml");
  if (workbook == null) throw new XlsxFormatError();
  const rels = new Map();
  for (const m of stripPrefixes((await text("xl/_rels/workbook.xml.rels")) ?? "").matchAll(/<Relationship\b([^>]*)>/g)) {
    const id = attr(m[1], "Id");
    const target = attr(m[1], "Target");
    if (id && target) rels.set(id, resolveTarget(target));
  }
  const ssXml = await text("xl/sharedStrings.xml");
  const shared = ssXml ? parseSharedStrings(ssXml) : [];
  const sheets = [];
  for (const m of stripPrefixes(workbook).matchAll(/<sheet\b([^>]*?)\/?>/g)) {
    const name = attr(m[1], "name") ?? "";
    const rid = attr(m[1], "r:id") ?? attr(m[1], "id");
    const path = (rid && rels.get(rid)) || `xl/worksheets/sheet${sheets.length + 1}.xml`;
    const xml = await text(path);
    sheets.push({ name, rows: xml == null ? [] : parseSheet(xml, shared) });
  }
  const pr = /<workbookPr\b([^>]*)>/.exec(stripPrefixes(workbook))?.[1] ?? "";
  const d1904 = attr(pr, "date1904");
  return { sheets, date1904: d1904 === "1" || d1904 === "true" };
}
