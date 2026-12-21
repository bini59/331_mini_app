import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { loadApps } from "./apps.js";

// 모든 픽스처는 가상 데이터로, 코드에서 생성한다 (실제 내보내기 파일을 커밋하지 않는다).
const appsDir = path.resolve("apps");
const appDir = path.join(appsDir, "card-manager");
const load = async (f: string): Promise<any> => import(pathToFileURL(path.join(appDir, "lib", f)).href);
const aes = await load("aes.js");
const zip = await load("zip.js");
const xlsx = await load("xlsx.js");
const model = await load("model.js");
const { processFile } = await load("importer.js");

// ───────── 픽스처 생성기 ─────────

const enc = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));

type ZipOpts = { password?: string; mode?: "zipcrypto" | "aes"; store?: boolean };

function zipCryptoEncrypt(data: Uint8Array, password: string, crc: number): Uint8Array {
  const table = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const cb = (c: number, b: number) => (table[(c ^ b) & 0xff]! ^ (c >>> 8)) >>> 0;
  let k0 = 305419896;
  let k1 = 591751049;
  let k2 = 878082192;
  const update = (c: number) => {
    k0 = cb(k0, c);
    k1 = (Math.imul((k1 + (k0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
    k2 = cb(k2, k1 >>> 24);
  };
  for (const b of Buffer.from(password, "utf8")) update(b);
  const header = crypto.randomBytes(12);
  header[11] = crc >>> 24;
  const plain = Buffer.concat([header, Buffer.from(data)]);
  const out = new Uint8Array(plain.length);
  for (let i = 0; i < plain.length; i++) {
    const t = (k2 | 2) & 0xffff;
    out[i] = plain[i]! ^ ((Math.imul(t, t ^ 1) >>> 8) & 0xff);
    update(plain[i]!);
  }
  return out;
}

// node:crypto aes-256-ecb로 리틀엔디언 CTR 키스트림을 만든다 (앱 AES 구현과 독립)
function winzipAesEncrypt(data: Uint8Array, password: string) {
  const salt = crypto.randomBytes(16);
  const dk = crypto.pbkdf2Sync(password, salt, 1000, 66, "sha1");
  const key = dk.subarray(0, 32);
  const ecb = crypto.createCipheriv("aes-256-ecb", key, null);
  ecb.setAutoPadding(false);
  const counters = Buffer.alloc(Math.ceil(data.length / 16) * 16);
  for (let i = 0; i < counters.length / 16; i++) counters.writeUInt32LE(i + 1, i * 16);
  const stream = ecb.update(counters);
  const cipher = Buffer.from(data.map((b, i) => b ^ stream[i]!));
  const mac = crypto.createHmac("sha1", dk.subarray(32, 64)).update(cipher).digest().subarray(0, 10);
  return Buffer.concat([salt, dk.subarray(64, 66), cipher, mac]);
}

function makeZip(files: { name: string; data: Uint8Array }[], opts: ZipOpts = {}): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const crc = zip.crc32(f.data) as number;
    const deflate = !opts.store;
    let body = Buffer.from(deflate ? zlib.deflateRawSync(f.data) : f.data);
    let method = deflate ? 8 : 0;
    let flags = 0x800;
    let extra = Buffer.alloc(0);
    let storedCrc = crc;
    if (opts.password) {
      flags |= 1;
      if (opts.mode === "aes") {
        body = winzipAesEncrypt(body, opts.password);
        extra = Buffer.alloc(11);
        extra.writeUInt16LE(0x9901, 0);
        extra.writeUInt16LE(7, 2);
        extra.writeUInt16LE(2, 4); // AE-2
        extra.write("AE", 6, "latin1");
        extra[8] = 3;
        extra.writeUInt16LE(method, 9);
        method = 99;
        storedCrc = 0;
      } else {
        body = Buffer.from(zipCryptoEncrypt(body, opts.password, crc));
      }
    }
    const name = Buffer.from(f.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(storedCrc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(storedCrc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(f.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE(offset, 42);
    const localBuf = Buffer.concat([local, name, extra, body]);
    locals.push(localBuf);
    centrals.push(Buffer.concat([central, name, extra]));
    offset += localBuf.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, eocd]));
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const colName = (i: number) => {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

type Cell = string | number | null;
function makeXlsx(sheets: { name: string; rows: Cell[][] }[]): Uint8Array {
  const shared: string[] = [];
  const si = (s: string) => {
    let i = shared.indexOf(s);
    if (i < 0) i = shared.push(s) - 1;
    return i;
  };
  const sheetXml = (rows: Cell[][]) =>
    `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows
      .map(
        (row, r) =>
          `<row r="${r + 1}">${row
            .map((v, c) => {
              const ref = `${colName(c)}${r + 1}`;
              if (v == null) return "";
              if (typeof v === "number") return `<c r="${ref}" s="1"><v>${v}</v></c>`;
              return `<c r="${ref}" t="s"><v>${si(v)}</v></c>`;
            })
            .join("")}</row>`,
      )
      .join("")}</sheetData></worksheet>`;
  const files = sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: enc(sheetXml(s.rows)) }));
  const workbook = `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets
    .map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join("")}</sheets></workbook>`;
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
    .map((_, i) => `<Relationship Id="rId${i + 1}" Type="worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
    .join("")}</Relationships>`;
  const sst = `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${shared
    .map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`)
    .join("")}</sst>`;
  return makeZip([
    { name: "[Content_Types].xml", data: enc("<Types/>") },
    { name: "xl/workbook.xml", data: enc(workbook) },
    { name: "xl/_rels/workbook.xml.rels", data: enc(rels) },
    { name: "xl/sharedStrings.xml", data: enc(sst) },
    ...files,
  ]);
}

const HEADER = ["날짜", "시간", "타입", "대분류", "소분류", "내용", "금액", "화폐", "결제수단", "메모"];
type Row = [Cell, Cell, string, string, string, string, Cell, string, string, string];
// 가상 데이터: 존재하지 않는 카드·가맹점 이름
const rowsA: Row[] = [
  ["2031-03-02", "09:10", "지출", "식비", "카페", "가상카페", -4500, "KRW", "테스트카드A", ""],
  ["2031-03-02", "09:10", "지출", "식비", "카페", "가상카페", -4500, "KRW", "테스트카드A", ""], // 같은 거래 2건
  ["2031-03-05", "12:00", "지출", "쇼핑", "온라인", "가상몰", -30000, "KRW", "네이버페이", ""],
  ["2031-03-10", "18:00", "지출", "쇼핑", "온라인", "가상몰", 10000, "KRW", "테스트카드A", "부분 환불"],
  ["2031-03-15", "08:00", "이체", "이체", "카드대금", "테스트카드A 대금", -50000, "KRW", "가상은행", ""],
  ["2031-03-20", "10:00", "수입", "급여", "월급", "가상회사", 3000000, "KRW", "가상은행", ""],
  ["2031-03-25", "20:00", "지출", "여행", "해외", "가상호텔", -100, "USD", "테스트카드A", ""],
];
const ledger = (rows: Cell[][], header: Cell[] = HEADER) => [
  { name: "뱅샐현황", rows: [["총자산", 123456789], ["가상은행", 999]] },
  { name: "가계부 내역", rows: [header, ...rows] },
];

// ───────── 테스트 ─────────

describe("card-manager", () => {
  it("is registered as private with analytics disabled", () => {
    const app = [...loadApps(appsDir).values()].find((a) => a.manifest.name === "card-manager");
    assert.ok(app);
    const manifest = JSON.parse(fs.readFileSync(path.join(appDir, "manifest.json"), "utf8"));
    assert.equal(manifest.visibility, "private");
    assert.equal(manifest.analytics, false);
  });

  it("AES block matches node:crypto", () => {
    for (const len of [16, 24, 32]) {
      const key = crypto.randomBytes(len);
      const block = crypto.randomBytes(16);
      const out = new Uint8Array(16);
      aes.encryptBlock(aes.expandKey(new Uint8Array(key)), new Uint8Array(block), out);
      const c = crypto.createCipheriv(`aes-${len * 8}-ecb`, key, null);
      c.setAutoPadding(false);
      assert.deepEqual(Buffer.from(out), c.update(block));
    }
  });

  describe("zip", () => {
    const files = [
      { name: "a.txt", data: enc("가상 데이터 ".repeat(50)) },
      { name: "b.txt", data: enc("hello") },
    ];
    for (const mode of ["zipcrypto", "aes"] as const) {
      it(`decrypts ${mode} with the right password and rejects a wrong one`, async () => {
        const bytes = makeZip(files, { password: "1234", mode });
        const entries = zip.listEntries(bytes);
        assert.equal(entries.length, 2);
        assert.ok(entries.every((e: any) => e.encrypted));
        const out = await zip.extractEntry(bytes, entries[0], "1234");
        assert.equal(Buffer.from(out).toString("utf8"), "가상 데이터 ".repeat(50));
        await assert.rejects(zip.extractEntry(bytes, entries[0], "0000"), (e: any) => e.code === "password");
        await assert.rejects(zip.extractEntry(bytes, entries[0]), (e: any) => e.code === "need-password");
      });
    }
    it("reads stored entries", async () => {
      const bytes = makeZip(files, { store: true });
      const [e] = zip.listEntries(bytes);
      assert.equal(Buffer.from(await zip.extractEntry(bytes, e)).toString("utf8"), "가상 데이터 ".repeat(50));
    });
  });

  describe("import", () => {
    it("reads a plain xlsx, ignores 뱅샐현황, reports period", async () => {
      const r = await processFile("a.xlsx", makeXlsx(ledger(rowsA)));
      assert.equal(r.status, "ok");
      const wb = r.workbooks[0];
      assert.equal(wb.txs.length, rowsA.length);
      assert.deepEqual(wb.period, { from: "2031-03-02", to: "2031-03-25" });
      assert.ok(!wb.txs.some((t: any) => t.content === "총자산" || t.content === "가상은행" && t.amount === 999));
      assert.equal(wb.txs[0].time, "09:10:00");
    });

    it("handles password zips with several xlsx (zipcrypto and aes)", async () => {
      for (const mode of ["zipcrypto", "aes"] as const) {
        const bytes = makeZip(
          [
            { name: "가계부_1.xlsx", data: makeXlsx(ledger(rowsA.slice(0, 3))) },
            { name: "가계부_2.xlsx", data: makeXlsx(ledger(rowsA.slice(3))) },
          ],
          { password: "pw-0101", mode },
        );
        assert.equal((await processFile("x.zip", bytes)).status, "need-password");
        const wrong = await processFile("x.zip", bytes, "nope");
        assert.equal(wrong.status, "password");
        assert.equal(wrong.error, "비밀번호가 틀렸어요");
        const ok = await processFile("x.zip", bytes, "pw-0101");
        assert.equal(ok.status, "ok");
        assert.deepEqual(
          ok.workbooks.map((w: any) => [w.name, w.txs.length]),
          [["가계부_1.xlsx", 3], ["가계부_2.xlsx", 4]],
        );
      }
    });

    it("reports empty files, empty sheets and missing headers", async () => {
      assert.equal((await processFile("e.xlsx", new Uint8Array())).status, "empty");
      assert.equal((await processFile("e.xlsx", makeXlsx(ledger([])))).status, "empty");
      assert.equal((await processFile("e.xlsx", makeXlsx([{ name: "가계부 내역", rows: [] }]))).status, "empty");
      const missing = await processFile("m.xlsx", makeXlsx(ledger([["2031-03-02"]], HEADER.filter((h) => h !== "결제수단"))));
      assert.equal(missing.status, "error");
      assert.match(missing.error, /헤더 누락: 결제수단/);
      const noSheet = await processFile("n.xlsx", makeXlsx([{ name: "뱅샐현황", rows: [["a"]] }]));
      assert.equal(noSheet.status, "error");
      assert.match(noSheet.error, /가계부 내역/);
      assert.equal((await processFile("t.xlsx", enc("not a zip"))).status, "error");
    });

    it("maps headers by name and parses excel serial dates/times", async () => {
      const header = ["메모", "금액", "결제수단", "내용", "날짜", "시간", "타입", "대분류", "소분류", "화폐"];
      // 2031-03-02 = serial 47909, 09:10 = 0.381944...
      const rows = [["", "-1,200", "테스트카드A", "가상분식", 47909, 9 / 24 + 10 / 1440, "지출", "식비", "분식", ""]];
      const r = await processFile("s.xlsx", makeXlsx(ledger(rows, header)));
      const [tx] = r.workbooks[0].txs;
      assert.equal(tx.date, "2031-03-02");
      assert.equal(tx.time, "09:10:00");
      assert.equal(tx.amount, -1200);
      assert.equal(tx.currency, "KRW");
      assert.equal(model.parseDate("2031.3.2"), "2031-03-02");
      const [withTime] = model.parseLedgerRows([HEADER, ["2031-03-02 13:22", "", "지출", "", "", "가상", -1, "", "x", ""]]).txs;
      assert.equal(withTime.time, "13:22:00");
      const [d1904] = model.parseLedgerRows([HEADER, [47909 - 1462, 0.5, "지출", "", "", "가상", -1, "", "x", ""]], { date1904: true }).txs;
      assert.equal(d1904.date, "2031-03-02");
      assert.equal(d1904.time, "12:00:00");
      assert.equal(model.parseTime("오후 1:05"), "13:05:00");
    });
  });

  describe("dedupe", () => {
    const parse = (rows: Cell[][]) => model.parseLedgerRows([HEADER, ...rows]).txs;

    it("keeps two identical rows in one file and does not grow on re-upload", () => {
      const store = new Map();
      assert.deepEqual(model.mergeInto(store, parse(rowsA)), { added: 7, duplicated: 0 });
      assert.deepEqual(model.mergeInto(store, parse(rowsA)), { added: 0, duplicated: 7 });
      assert.equal(store.size, 7);
      assert.equal([...store.values()].filter((t: any) => t.content === "가상카페").length, 2);
    });

    it("merges overlapping ranges with max count per key", () => {
      const store = new Map();
      model.mergeInto(store, parse(rowsA.slice(0, 4))); // 카페 2건 포함
      const r = model.mergeInto(store, parse([rowsA[1]!, ...rowsA.slice(3)])); // 카페 1건 + 겹침
      assert.deepEqual(r, { added: 3, duplicated: 2 });
      assert.equal(store.size, 7);
      assert.equal([...store.values()].filter((t: any) => t.content === "가상카페").length, 2);
    });

    it("updates classification and memo from the latest import without duplicating", () => {
      const store = new Map();
      model.mergeInto(store, parse([rowsA[0]!]));
      const changed: Row = [...rowsA[0]!];
      changed[3] = "간식";
      changed[9] = "메모 수정";
      assert.deepEqual(model.mergeInto(store, parse([changed])), { added: 0, duplicated: 1 });
      const [tx] = [...store.values()] as any[];
      assert.equal(tx.major, "간식");
      assert.equal(tx.memo, "메모 수정");
    });
  });

  describe("aggregation", () => {
    const txs = () => {
      const store = new Map();
      model.mergeInto(store, model.parseLedgerRows([HEADER, ...rowsA]).txs);
      return [...store.values()];
    };
    const settingsWithCard = () => {
      const s = model.defaultSettings();
      const card = { ...model.newCard("카드A"), id: "A", match: ["테스트카드A"] };
      s.cards.push(card);
      return { s, card };
    };

    it("nets refunds and excludes income, transfers, card bills and foreign currency", () => {
      const { s } = settingsWithCard();
      const sum = model.summarizeMonth(txs(), s, "2031-03");
      // 4500*2 + 30000 - 10000 = 29000 (이체/카드대금/수입 제외, USD 별도)
      assert.equal(sum.total, 29000);
      assert.equal(sum.excluded, 2);
      assert.equal(sum.foreign.length, 1);
      assert.deepEqual(sum.foreignTotals, { USD: 100 });
      const mall = sum.byMerchant.find((m: any) => m.key === "가상몰");
      assert.equal(mall.amount, 20000);
    });

    it("leaves easy-pay as unassigned until mapped", () => {
      const { s } = settingsWithCard();
      const list = txs();
      let sum = model.summarizeMonth(list, s, "2031-03");
      assert.equal(sum.unassigned, 30000);
      assert.equal(sum.byCard.find((c: any) => c.key === "A").amount, 9000 - 10000);

      s.methodMap["네이버페이"] = "A";
      sum = model.summarizeMonth(list, s, "2031-03");
      assert.equal(sum.unassigned, 0);
      assert.equal(sum.byCard.find((c: any) => c.key === "A").amount, 29000);

      const s2 = settingsWithCard().s;
      s2.merchantRules.push({ id: "m", match: "가상몰", cardId: "A" });
      assert.equal(model.summarizeMonth(list, s2, "2031-03").unassigned, 0);

      const s3 = settingsWithCard().s;
      const naver = list.find((t: any) => t.method === "네이버페이");
      s3.txLinks[naver.id] = "A";
      assert.equal(model.resolveCard(naver, s3), "A");
      assert.equal(model.resolveCard({ ...naver, method: "가상은행" }, model.defaultSettings()), "method:가상은행");
    });

    it("applies merchant rules only to transactions without a known card", () => {
      const { s } = settingsWithCard();
      s.cards.push({ ...model.newCard("카드B"), id: "B", match: ["테스트카드B"] });
      s.merchantRules.push({ id: "m", match: "가상몰", cardId: "B" });
      const list = txs();
      const naver = list.find((t: any) => t.method === "네이버페이");
      assert.equal(model.resolveCard(naver, s), "B");
      assert.equal(model.resolveCard({ ...naver, method: "테스트카드A" }, s), "A");
    });

    it("treats a partially imported previous month as unknown", () => {
      const { s, card } = settingsWithCard();
      card.target = 1_000_000;
      card.rates.push({ id: "r", kind: "all", match: "", discount: 1, points: 0 });
      const list = txs(); // 2031-03-02부터
      const april = { ...list[0], id: "x", date: "2031-04-01" };
      const st = model.cardStatus([...list, april], s, card, "2031-04");
      assert.equal(st.prevAchieved, null);
      assert.equal(st.benefit, 45);
      const full = [{ ...list[0], id: "y", date: "2031-03-01" }, ...list, april];
      assert.equal(model.cardStatus(full, s, card, "2031-04").prevAchieved, false);
      assert.equal(model.cardStatus(full, s, card, "2031-04").benefit, 0);
    });

    it("computes performance boundaries and applies performance exclusions", () => {
      const { s, card } = settingsWithCard();
      const list = txs(); // 카드A 실적 = 9000 - 10000 = -1000 → 네이버페이 매핑 후 29000
      s.methodMap["네이버페이"] = "A";
      for (const [target, achieved, remaining] of [
        [29001, false, 1],
        [29000, true, 0],
        [28999, true, 0],
      ] as const) {
        card.target = target;
        const st = model.cardStatus(list, s, card, "2031-03");
        assert.equal(st.current, 29000);
        assert.equal(st.achieved, achieved, `target ${target}`);
        assert.equal(st.remaining, remaining);
        assert.equal(st.performanceSource, "추정");
      }
      assert.ok(model.cardStatus(list, s, card, "2031-03").missing.includes("실적 제외 항목"));
      card.excludes.categories = ["쇼핑"];
      const st = model.cardStatus(list, s, card, "2031-03");
      assert.equal(st.current, 9000);
      assert.ok(!st.missing.includes("실적 제외 항목"));
    });

    it("prefers statement corrections and estimates benefits", () => {
      const { s, card } = settingsWithCard();
      s.methodMap["네이버페이"] = "A";
      card.rates.push({ id: "r", kind: "category", match: "식비", discount: 10, points: 0 });
      let st = model.cardStatus(txs(), s, card, "2031-03");
      assert.equal(st.benefit, 900);
      assert.equal(st.benefitSource, "추정");
      s.statements["A|2031-03"] = { performance: 12345, benefit: 777 };
      st = model.cardStatus(txs(), s, card, "2031-03");
      assert.equal(st.current, 12345);
      assert.equal(st.performanceSource, "명세서");
      assert.equal(st.benefit, 777);
      assert.equal(st.benefitSource, "명세서");
    });

    it("finds recurring payments (monthly within ±10%)", () => {
      const rows: Cell[][] = [
        ["2031-01-07", "01:00", "지출", "문화", "구독", "가상스트리밍", -9900, "KRW", "테스트카드A", ""],
        ["2031-02-07", "01:00", "지출", "문화", "구독", "가상스트리밍", -9900, "KRW", "테스트카드A", ""],
        ["2031-03-07", "01:00", "지출", "문화", "구독", "가상스트리밍", -10500, "KRW", "테스트카드A", ""],
        ["2031-01-09", "01:00", "지출", "식비", "카페", "가상카페2", -3000, "KRW", "테스트카드A", ""],
        ["2031-02-20", "01:00", "지출", "식비", "카페", "가상카페2", -9000, "KRW", "테스트카드A", ""],
        ["2031-03-03", "01:00", "지출", "식비", "카페", "가상카페2", -5000, "KRW", "테스트카드A", ""],
      ];
      const list = model.withIds(model.parseLedgerRows([HEADER, ...rows]).txs);
      const rec = model.findRecurring(list, model.defaultSettings(), "2031-03");
      assert.deepEqual(rec.map((r: any) => [r.merchant, r.cadence, r.count]), [["가상스트리밍", "매월", 3]]);
      assert.equal(model.findRecurring(list, model.defaultSettings(), "2031-02").length, 0);
    });
    it("keeps recurring candidates with a gap or an extra charge in a month", () => {
      const row = (date: string, amount: number): Cell[] => [date, "01:00", "지출", "문화", "구독", "가상구독", amount, "KRW", "테스트카드A", ""];
      const rows = [
        row("2031-01-07", -9900),
        row("2031-02-07", -9900),
        row("2031-02-20", -9900), // 같은 달 추가 결제
        row("2031-03-07", -9900),
        row("2031-05-07", -9900),
        row("2031-06-07", -9900),
      ];
      const list = model.withIds(model.parseLedgerRows([HEADER, ...rows]).txs);
      const [rec] = model.findRecurring(list, model.defaultSettings(), "2031-06");
      assert.equal(rec?.cadence, "매월");
      assert.equal(rec?.lastDate, "2031-06-07");
    });
  });

  describe("privacy static checks", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (/\.(js|html|css)$/.test(ent.name)) files.push(p);
      }
    };
    walk(appDir);

    it("never sends data anywhere", () => {
      assert.ok(files.length >= 5);
      for (const f of files) {
        const src = fs.readFileSync(f, "utf8");
        const rel = path.relative(appDir, f);
        assert.doesNotMatch(src, /\/api\//, `${rel}: /api/`);
        assert.doesNotMatch(src, /\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource/, `${rel}: network`);
        assert.doesNotMatch(src, /https?:\/\//, `${rel}: external URL`);
        assert.doesNotMatch(src, /miniapp\s*\??\.\s*track|gtag|console\./, `${rel}: tracking/logging`);
      }
    });

    it("locks down index.html with a CSP", () => {
      const html = fs.readFileSync(path.join(appDir, "index.html"), "utf8");
      const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1] ?? "";
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /connect-src 'none'/);
      assert.match(html, /href="\/apps"/);
    });
  });
});
