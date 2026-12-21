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
const sim = await load("simulate.js");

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

  describe("simulation", () => {
    // 가상 데이터. 1월 실적 → 2월 혜택을 본다(기간 2031-02 한 달, 1월은 전월 데이터로만 쓰임).
    const row = (date: string, content: string, amount: number, method = "테스트카드A", major = "쇼핑"): Cell[] => [
      date, "10:00", "지출", major, "", content, amount, "KRW", method, "",
    ];
    const build = (rows: Cell[][]) => model.withIds(model.parseLedgerRows([HEADER, ...rows]).txs);
    const fullCard = (over: Record<string, unknown> = {}) => ({
      ...model.newCard("카드A"),
      id: "A",
      match: ["테스트카드A"],
      target: 300000,
      excludesNone: true,
      limitNone: true,
      annualFee: 0,
      rates: [{ id: "r", kind: "all", match: "", discount: 10, points: 0 }],
      ...over,
    });
    const setup = (card = fullCard(), extra: any[] = []) => {
      const s = model.normalizeSettings({ cards: [card, ...extra] });
      return s;
    };
    const feb = { from: "2031-02", to: "2031-02" };
    const run = (rows: Cell[][], s: any, opts: Record<string, unknown> = {}, cardIds = ["A"]) =>
      sim.simulate(build(rows), s, { ...feb, ...opts }, [{ id: "s1", name: "조합", cardIds, pins: { categories: {}, merchants: [] } }]);
    const cardOf = (res: any, id: string) => res.cards.find((c: any) => c.card.id === id);

    it("applies the previous-month performance threshold at -1 / exact / +1 won", () => {
      for (const [janSpend, expected] of [
        [299999, 0],
        [300000, 5000],
        [300001, 5000],
      ] as const) {
        const out = run([row("2031-01-01", "가상백화점", -janSpend), row("2031-02-03", "가상마트", -50000)], setup());
        for (const res of [out.current.result, out.scenarios[0].result]) {
          const m = cardOf(res, "A").months[0];
          assert.equal(m.prevPerf, janSpend);
          assert.equal(m.prevAssumed, false);
          assert.equal(m.eligible, janSpend >= 300000, `jan ${janSpend}`);
          assert.equal(m.benefit, expected, `jan ${janSpend}`);
          assert.equal(res.benefit, expected);
        }
      }
    });

    it("caps benefits at the monthly limit", () => {
      const rows = [row("2031-01-01", "가상백화점", -300000), row("2031-02-03", "가상마트", -50000)];
      for (const [limit, benefit, capped] of [
        [3000, 3000, true],
        [5000, 5000, false],
        [8000, 5000, false],
      ] as const) {
        const m = cardOf(run(rows, setup(fullCard({ limitNone: false, monthlyLimit: limit }))).scenarios[0].result, "A").months[0];
        assert.equal(m.benefit, benefit, `limit ${limit}`);
        assert.equal(m.capped, capped);
      }
    });

    it("subtracts the annual fee once per year, allowing a negative net", () => {
      const rows = [row("2031-01-01", "가상백화점", -300000), row("2031-02-03", "가상마트", -50000)];
      const res = run(rows, setup(fullCard({ annualFee: 30000 }))).scenarios[0].result;
      assert.equal(res.benefit, 5000);
      assert.equal(res.fee, 30000);
      assert.equal(res.net, -25000);
      assert.equal(cardOf(res, "A").net, -25000);
      // 연 1회(월할 아님): 12개월 1회, 13개월 2회
      assert.equal(sim.feeCount(1), 1);
      assert.equal(sim.feeCount(12), 1);
      assert.equal(sim.feeCount(13), 2);
      const year = sim.simulate(build(rows), setup(fullCard({ annualFee: 30000 })), { from: "2030-03", to: "2031-02" }, []);
      assert.equal(year.current.result.fee, 30000);
      assert.equal(year.current.result.months.length, 12);
    });

    it("lets a refund pull the previous month below the threshold", () => {
      const rows = [
        row("2031-01-01", "가상백화점", -300000),
        row("2031-01-20", "가상백화점", 1000), // 부분 환불
        row("2031-02-03", "가상마트", -50000),
      ];
      const out = run(rows, setup());
      for (const res of [out.current.result, out.scenarios[0].result]) {
        const m = cardOf(res, "A").months[0];
        assert.equal(m.prevPerf, 299000);
        assert.equal(m.eligible, false);
        assert.equal(m.benefit, 0);
      }
    });

    it("marks cards with missing conditions as not reflected and leaves them out of totals", () => {
      const rows = [row("2031-01-01", "가상백화점", -300000), row("2031-02-03", "가상마트", -50000, "테스트카드B")];
      const b = { ...model.newCard("카드B"), id: "B", match: ["테스트카드B"], annualFee: 20000, rates: [{ id: "x", kind: "category", match: "", discount: 5, points: null }] };
      const out = run(rows, setup(fullCard(), [b]), {}, ["A", "B"]);
      const cond = sim.cardConditions(b);
      assert.deepEqual(cond.missing, ["실적 기준", "실적 제외 항목", "할인·적립률", "월 한도"]);
      assert.deepEqual(cond.rowIssues, ["할인·적립 행 '카테고리' 대상 미입력"]);
      for (const res of [out.current.result, out.scenarios[0].result]) {
        const rb = cardOf(res, "B");
        assert.equal(rb.complete, false);
        assert.equal(rb.benefit, null);
        assert.equal(rb.net, null);
        assert.equal(res.partial, true);
        assert.deepEqual(res.ignored.map((x: any) => x.name), ["카드B"]);
        // 미반영 카드의 연회비(20000)도 합계에 넣지 않는다
        assert.equal(res.fee, 0);
      }
      // 현재: 2월 지출은 카드B → 카드A 혜택 0. 조합: 자동 배분이 혜택 있는 카드A로 보낸다.
      assert.equal(out.current.result.benefit, 0);
      assert.equal(out.scenarios[0].result.benefit, 5000);
      assert.equal(out.scenarios[0].diff, 5000);
      // 연회비만 비어 있어도 미반영
      assert.deepEqual(sim.cardConditions(fullCard({ annualFee: null })).missing, ["연회비"]);
    });

    it("excludes unassigned easy-pay spending by default and includes it on request", () => {
      const rows = [
        row("2031-01-01", "가상백화점", -300000),
        row("2031-02-03", "가상마트", -30000),
        row("2031-02-04", "가상몰", -20000, "네이버페이"),
      ];
      const off = run(rows, setup());
      assert.deepEqual(off.input.unassigned, { amount: 20000, count: 1, included: false });
      assert.equal(off.scenarios[0].result.spend, 30000);
      assert.equal(off.scenarios[0].result.benefit, 3000);
      const on = run(rows, setup(), { includeUnassigned: true });
      assert.equal(on.input.unassigned.included, true);
      assert.equal(on.scenarios[0].result.spend, 50000);
      assert.equal(on.scenarios[0].result.benefit, 5000);
      // 현재 결제 방식에서는 원카드를 모르므로 어떤 카드 혜택에도 들어가지 않는다
      assert.equal(on.current.result.benefit, 3000);
      assert.equal(on.current.result.offCard, 20000);
    });

    it("allocates to the best card, fills an unmet target only when it pays, and honors manual pins", () => {
      const rows = [
        row("2031-01-01", "가상백화점", -300000),
        row("2031-02-03", "가상카페", -20000, "테스트카드A", "식비"),
        row("2031-02-05", "가상몰", -40000),
        row("2031-03-03", "가상카페", -20000, "테스트카드A", "식비"),
        row("2031-03-05", "가상몰", -40000),
      ];
      // A: 10% 한도 2000 / B: 5% 한도 없음, 실적 50000
      const a = fullCard({ target: 0, limitNone: false, monthlyLimit: 2000 });
      const b = fullCard({ id: "B", name: "카드B", match: ["테스트카드B"], target: 50000, rates: [{ id: "r", kind: "all", match: "", discount: 5, points: 0 }] });
      const s = setup(a, [b]);
      const list = build(rows);
      const input = sim.spendPool(list, s, { from: "2031-02", to: "2031-03" });
      const inMonth = (alloc: Map<string, string>, m: string) =>
        Object.fromEntries(list.filter((t: any) => t.date.startsWith(m)).map((t: any) => [t.content, alloc.get(t.id)]));
      // B 목표 없음 → 한도까지 A, 나머지 B
      assert.deepEqual(inMonth(sim.allocate(input, [a, { ...b, target: null }]), "2031-02"), { 가상카페: "B", 가상몰: "A" });
      // B 실적 50000 미달(몰 40000) → 2월에 카페를 옮겨 채운다(손실 1000 < 다음 달 이득 2000). 마지막 달(3월)은 채우지 않는다.
      const filled = sim.allocate(input, [a, b]);
      assert.deepEqual(inMonth(filled, "2031-02"), { 가상카페: "B", 가상몰: "B" });
      assert.deepEqual(inMonth(filled, "2031-03"), { 가상카페: "A", 가상몰: "B" });
      // 채울 수 없으면(목표 100만) 옮기지 않는다. 1월 실적 미달로 2월엔 B 혜택 자격이 없어 몰은 A, 한도 넘친 카페만 B
      assert.deepEqual(inMonth(sim.allocate(input, [a, { ...b, target: 1_000_000 }]), "2031-02"), { 가상카페: "B", 가상몰: "A" });
      // 수동 지정: 가맹점 > 카테고리
      const pinned = sim.allocate(input, [a, b], { categories: { 식비: "B", 쇼핑: "B" }, merchants: [{ id: "p", match: "가상몰", cardId: "A" }] });
      assert.deepEqual(inMonth(pinned, "2031-02"), { 가상카페: "B", 가상몰: "A" });
    });

    it("stops sending spend to a card that cannot qualify", () => {
      const rows: Cell[][] = [];
      for (const m of ["01", "02", "03", "04"]) rows.push(row(`2031-${m}-01`, "가상마트", -200000));
      const a = fullCard({ target: 300000, rates: [{ id: "r", kind: "all", match: "", discount: 5, points: 0 }] });
      const b = fullCard({ id: "B", name: "카드B", match: ["테스트카드B"], target: 0, rates: [{ id: "r", kind: "all", match: "", discount: 1, points: 0 }] });
      const s = setup(a, [b]);
      const opts = { from: "2031-02", to: "2031-04" };
      const out = sim.simulate(build(rows), s, opts, [
        { id: "ab", name: "AB", cardIds: ["A", "B"], pins: { categories: {}, merchants: [] } },
        { id: "b", name: "B", cardIds: ["B"], pins: { categories: {}, merchants: [] } },
      ]);
      const [ab, onlyB] = out.scenarios.map((x: any) => x.result.net);
      assert.equal(onlyB, 6000);
      assert.equal(ab, 6000);
    });

    it("never fills a target at a loss (adding a card does not make a combo worse)", () => {
      const rows: Cell[][] = [];
      for (const m of ["01", "02", "03", "04"]) rows.push(row(`2031-${m}-01`, "가상마트", -60000), row(`2031-${m}-02`, "가상몰", -60000));
      const a = fullCard({ target: 100000, rates: [{ id: "r", kind: "all", match: "", discount: 2, points: 0 }] });
      const b = fullCard({ id: "B", name: "카드B", match: ["테스트카드B"], target: 0, rates: [{ id: "r", kind: "all", match: "", discount: 3, points: 0 }] });
      const out = sim.simulate(build(rows), setup(a, [b]), { from: "2031-02", to: "2031-04" }, [
        { id: "ab", name: "AB", cardIds: ["A", "B"], pins: { categories: {}, merchants: [] } },
        { id: "b", name: "B", cardIds: ["B"], pins: { categories: {}, merchants: [] } },
      ]);
      const [ab, onlyB] = out.scenarios.map((x: any) => x.result.net);
      assert.equal(onlyB, 10800);
      assert.ok(ab >= onlyB, `${ab} >= ${onlyB}`);
    });

    describe("allocate and evaluate agree on month span and previous-month data", () => {
      // A: 10%, 실적 100000 / B: 1%, 실적 없음
      const a = fullCard({ target: 100000 });
      const b = fullCard({ id: "B", name: "카드B", match: ["테스트카드B"], target: 0, rates: [{ id: "r", kind: "all", match: "", discount: 1, points: 0 }] });
      const runAB = (rows: Cell[][], opts: { from: string; to: string }) => {
        const list = build(rows);
        const out = sim.simulate(list, setup(a, [b]), opts, [{ id: "ab", name: "AB", cardIds: ["A", "B"], pins: { categories: {}, merchants: [] } }]);
        const sc = out.scenarios[0];
        const cardIn = (m: string) => [...new Set(list.filter((t: any) => t.date.startsWith(m)).map((t: any) => sc.allocation.get(t.id)))];
        return { out, sc, cardIn };
      };

      it("treats a spend-free month inside the period as 0 performance", () => {
        const { sc, cardIn } = runAB([row("2031-01-05", "가상마트", -200000), row("2031-03-05", "가상마트", -50000)], { from: "2031-01", to: "2031-03" });
        assert.deepEqual(cardIn("2031-01"), ["A"]);
        // 2월 실적 0 → 3월 A는 자격 없음 → B로 보낸다(예전에는 2월을 건너뛰어 A로 보내고 혜택 0)
        assert.deepEqual(cardIn("2031-03"), ["B"]);
        const mar = cardOf(sc.result, "A").months.find((m: any) => m.month === "2031-03");
        assert.equal(mar.prevPerf, 0);
        assert.equal(mar.eligible, false);
        assert.equal(sc.result.benefit, 20000 + 500);
      });

      it("ignores a partial previous month when the import does not cover it (hasPrevData false)", () => {
        // 가져온 기간이 1/15부터라 1월 실적은 모른다 → 2월은 같은 달 실적(50000 < 100000)으로 판단
        const rows = [row("2031-01-15", "가상백화점", -200000), row("2031-02-05", "가상마트", -50000), row("2031-03-05", "가상마트", -50000)];
        const { out, sc, cardIn } = runAB(rows, { from: "2031-02", to: "2031-03" });
        assert.equal(out.input.hasPrevData, false);
        assert.deepEqual(cardIn("2031-02"), ["B"]);
        assert.deepEqual(cardIn("2031-03"), ["B"]);
        assert.equal(cardOf(sc.result, "A").months[0].prevAssumed, true);
        assert.equal(sc.result.benefit, 1000);
      });

      it("counts the previous month as 0 when it is covered but has no pooled spend (hasPrevData true)", () => {
        // 1월은 외화 지출뿐 → 가져온 기간은 1월을 덮지만 실적 0
        const usd: Cell[] = ["2031-01-01", "10:00", "지출", "쇼핑", "", "가상해외몰", -200000, "USD", "테스트카드A", ""];
        const { out, sc, cardIn } = runAB([usd, row("2031-02-05", "가상마트", -50000), row("2031-03-05", "가상마트", -50000)], { from: "2031-02", to: "2031-03" });
        assert.equal(out.input.hasPrevData, true);
        assert.deepEqual(cardIn("2031-02"), ["B"]);
        const feb = cardOf(sc.result, "A").months[0];
        assert.equal(feb.prevAssumed, false);
        assert.equal(feb.prevPerf, 0);
        assert.equal(sc.result.benefit, 1000);
      });
    });

    it("keeps refunds on the card that got the purchase", () => {
      const rows = [
        row("2031-01-01", "가상몰", -100000),
        row("2031-02-02", "가상몰", 30000), // 전월 구매의 환불
      ];
      const a = fullCard({ target: 0 });
      const b = fullCard({ id: "B", name: "카드B", match: ["테스트카드B"], target: 0, rates: [{ id: "r", kind: "category", match: "쇼핑", discount: 20, points: 0 }] });
      const list = build(rows);
      const alloc = sim.allocate(sim.spendPool(list, setup(a, [b]), feb), [a, b]);
      assert.deepEqual([...alloc.values()], ["B", "B"]);
    });

    it("uses statement values only when the simulated allocation matches the actual one", () => {
      const rows = [row("2031-01-01", "가상백화점", -300000), row("2031-02-03", "가상마트", -50000)];
      const s = setup();
      s.statements["A|2031-02"] = { performance: null, benefit: 4321 };
      const out = run(rows, s);
      assert.equal(cardOf(out.current.result, "A").months[0].source, "명세서");
      assert.equal(out.current.result.benefit, 4321);
      assert.equal(out.scenarios[0].result.benefit, 4321);
      const v = { ...fullCard({ id: "V", name: "가상", match: [] }), virtual: true };
      s.simCards = [v];
      const virt = run(rows, s, {}, ["V"]);
      assert.equal(cardOf(virt.scenarios[0].result, "V").months[0].source, "추정");
      // 가상 카드는 1월 실적을 그대로 받는다(같은 배분 규칙)
      assert.equal(virt.scenarios[0].result.benefit, 5000);
    });

    it("assumes the same month when the previous month was not imported", () => {
      const rows = [row("2031-02-03", "가상마트", -400000)];
      const m = cardOf(run(rows, setup()).scenarios[0].result, "A").months[0];
      assert.equal(m.prevAssumed, true);
      assert.equal(m.eligible, true);
      assert.equal(m.benefit, 40000);
    });

    it("picks the last 12 months by default and keeps sim data in settings", () => {
      const list = build([row("2030-01-05", "가상", -1), row("2031-06-05", "가상", -1)]);
      assert.deepEqual(sim.defaultPeriod(list), { from: "2030-07", to: "2031-06" });
      assert.deepEqual(sim.defaultPeriod(build([row("2031-05-05", "가상", -1)])), { from: "2031-05", to: "2031-05" });
      const s = model.normalizeSettings({ simCards: [{ name: "V" }], scenarios: [{ id: "x", name: "n" }] });
      assert.equal(s.simCards[0].virtual, true);
      assert.deepEqual(s.scenarios[0].pins, { categories: {}, merchants: [] });
      assert.deepEqual(model.defaultSettings().scenarios, []);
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
