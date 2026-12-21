// 파일 하나(xlsx 또는 비밀번호 zip) → 가계부 결과 목록. 네트워크를 쓰지 않는다.
import { parseWorkbook, periodOf } from "./model.js";
import { readXlsx } from "./xlsx.js";
import { extractEntry, isZip, listEntries } from "./zip.js";

const isXlsxName = (name) => /\.xlsx$/i.test(name) && !/(^|\/)(__MACOSX\/|\._|~\$)/.test(name);

/** 엑셀 xlsx도 zip 포맷이다. 안에 xl/workbook.xml이 있으면 xlsx로 본다. */
function looksLikeXlsx(bytes) {
  try {
    return listEntries(bytes).some((e) => e.name === "xl/workbook.xml");
  } catch {
    return false;
  }
}

async function parseXlsxBytes(name, bytes) {
  if (bytes.length === 0) return { name, status: "empty", txs: [] };
  let workbook;
  try {
    workbook = await readXlsx(bytes);
  } catch (err) {
    return { name, status: "error", error: err?.message || "엑셀 파일을 읽을 수 없어요", txs: [] };
  }
  const parsed = parseWorkbook(workbook);
  if (parsed.error) return { name, status: "error", error: parsed.error, txs: [] };
  if (parsed.empty) return { name, status: "empty", txs: [] };
  return { name, status: "ok", txs: parsed.txs, skipped: parsed.skipped, period: periodOf(parsed.txs) };
}

/**
 * @param {string} name 파일 이름
 * @param {Uint8Array} bytes 파일 내용
 * @param {string} [password] zip 비밀번호(메모리에서만 사용)
 * @returns {Promise<{ name, status: "ok"|"empty"|"error"|"password"|"need-password", error?, workbooks: object[] }>}
 */
export async function processFile(name, bytes, password) {
  if (bytes.length === 0) return { name, status: "empty", workbooks: [] };
  if (!isZip(bytes)) return { name, status: "error", error: "xlsx 또는 zip 파일이 아니에요", workbooks: [] };
  if (/\.xlsx$/i.test(name) || looksLikeXlsx(bytes)) {
    const wb = await parseXlsxBytes(name, bytes);
    return { name, status: wb.status === "ok" ? "ok" : wb.status, error: wb.error, workbooks: [wb] };
  }
  let entries;
  try {
    entries = listEntries(bytes).filter((e) => !e.isDir && isXlsxName(e.name));
  } catch (err) {
    return { name, status: "error", error: err?.message || "zip 파일을 읽을 수 없어요", workbooks: [] };
  }
  if (entries.length === 0) return { name, status: "error", error: "zip 안에 xlsx 파일이 없어요", workbooks: [] };
  if (entries.some((e) => e.encrypted) && !password) return { name, status: "need-password", workbooks: [] };
  const workbooks = [];
  for (const entry of entries) {
    const inner = entry.name.split("/").pop();
    let data;
    try {
      data = await extractEntry(bytes, entry, password);
    } catch (err) {
      if (err?.code === "password") return { name, status: "password", error: "비밀번호가 틀렸어요", workbooks: [] };
      if (err?.code === "need-password") return { name, status: "need-password", workbooks: [] };
      workbooks.push({ name: inner, status: "error", error: err?.message || "압축을 풀 수 없어요", txs: [] });
      continue;
    }
    workbooks.push(await parseXlsxBytes(inner, data));
  }
  const status = workbooks.some((w) => w.status === "ok")
    ? "ok"
    : workbooks.every((w) => w.status === "empty")
      ? "empty"
      : "error";
  return { name, status, workbooks, error: status === "error" ? workbooks.find((w) => w.error)?.error : undefined };
}
