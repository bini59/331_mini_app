// 최소 ZIP 리더: stored/deflate, ZipCrypto, WinZip AES(AE-1/AE-2). 브라우저와 Node 22+ 공용.
// 압축 해제는 표준 DecompressionStream("deflate-raw"), 키 유도/HMAC은 WebCrypto를 쓴다.
import { winzipCtr } from "./aes.js";

export class ZipPasswordError extends Error {
  constructor(message = "비밀번호가 틀렸어요") {
    super(message);
    this.code = "password";
  }
}
export class ZipNeedPasswordError extends Error {
  constructor(message = "비밀번호가 필요해요") {
    super(message);
    this.code = "need-password";
  }
}
export class ZipFormatError extends Error {
  constructor(message = "zip 파일을 읽을 수 없어요") {
    super(message);
    this.code = "format";
  }
}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
const crcByte = (crc, b) => (CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8)) >>> 0;

export function crc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = crcByte(crc, data[i]);
  return (crc ^ 0xffffffff) >>> 0;
}

export function isZip(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

function decodeName(raw, utf8Flag) {
  if (!utf8Flag) {
    // 한국어 Windows에서 만든 zip은 파일명이 CP949인 경우가 많다. UTF-8로 먼저 엄격하게 시도한다.
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      try {
        return new TextDecoder("euc-kr").decode(raw);
      } catch {
        /* fallthrough */
      }
    }
  }
  return new TextDecoder("utf-8").decode(raw);
}

/** 중앙 디렉터리를 읽어 엔트리 목록을 돌려준다. */
export function listEntries(bytes) {
  if (!isZip(bytes)) throw new ZipFormatError();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipFormatError();
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x02014b50) throw new ZipFormatError();
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const modTime = view.getUint16(p + 12, true);
    const crc = view.getUint32(p + 16, true);
    const compSize = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = decodeName(bytes.subarray(p + 46, p + 46 + nameLen), (flags & 0x800) !== 0);
    let aes = null;
    let e = p + 46 + nameLen;
    const extraEnd = e + extraLen;
    while (e + 4 <= extraEnd) {
      const id = view.getUint16(e, true);
      const len = view.getUint16(e + 2, true);
      if (id === 0x9901 && len >= 7) {
        aes = {
          version: view.getUint16(e + 4, true),
          strength: bytes[e + 8],
          method: view.getUint16(e + 9, true),
        };
      }
      e += 4 + len;
    }
    entries.push({
      name,
      flags,
      method,
      modTime,
      crc,
      compSize,
      size,
      localOffset,
      encrypted: (flags & 1) !== 0,
      aes,
      isDir: name.endsWith("/"),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function dataOf(bytes, entry) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const p = entry.localOffset;
  if (p + 30 > bytes.length || view.getUint32(p, true) !== 0x04034b50) throw new ZipFormatError();
  const start = p + 30 + view.getUint16(p + 26, true) + view.getUint16(p + 28, true);
  if (start + entry.compSize > bytes.length) throw new ZipFormatError();
  return bytes.subarray(start, start + entry.compSize);
}

async function inflateRaw(data) {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  writer.write(data).catch(() => {});
  writer.close().catch(() => {});
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

async function decompress(method, data) {
  if (method === 0) return data;
  if (method === 8) return inflateRaw(data);
  throw new ZipFormatError(`지원하지 않는 압축 방식이에요 (${method})`);
}

function zipCryptoDecrypt(data, password, entry) {
  let k0 = 305419896;
  let k1 = 591751049;
  let k2 = 878082192;
  const update = (c) => {
    k0 = crcByte(k0, c);
    k1 = (Math.imul((k1 + (k0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
    k2 = crcByte(k2, k1 >>> 24);
  };
  for (const b of password) update(b);
  if (data.length < 12) throw new ZipFormatError();
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const t = (k2 | 2) & 0xffff;
    const c = data[i] ^ ((Math.imul(t, t ^ 1) >>> 8) & 0xff);
    update(c);
    out[i] = c;
  }
  // 헤더 마지막 바이트 = CRC 상위 바이트(데이터 디스크립터 사용 시 수정 시각 상위 바이트)
  // 도구마다 달라서 둘 다 허용한다. 진짜 오류는 뒤의 압축 해제·CRC 검사에서 걸러진다.
  if (out[11] !== entry.crc >>> 24 && out[11] !== ((entry.modTime >>> 8) & 0xff)) throw new ZipPasswordError();
  return out.subarray(12);
}

async function aesDecrypt(data, password, entry) {
  const strength = entry.aes.strength;
  const keyLen = { 1: 16, 2: 24, 3: 32 }[strength];
  if (!keyLen) throw new ZipFormatError("알 수 없는 AES 강도예요");
  const saltLen = keyLen / 2;
  if (data.length < saltLen + 2 + 10) throw new ZipFormatError();
  const salt = data.subarray(0, saltLen);
  const verifier = data.subarray(saltLen, saltLen + 2);
  const cipher = data.subarray(saltLen + 2, data.length - 10);
  const mac = data.subarray(data.length - 10);
  const subtle = globalThis.crypto.subtle;
  const base = await subtle.importKey("raw", password, "PBKDF2", false, ["deriveBits"]);
  const dk = new Uint8Array(
    await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-1", salt, iterations: 1000 }, base, (keyLen * 2 + 2) * 8),
  );
  if (dk[keyLen * 2] !== verifier[0] || dk[keyLen * 2 + 1] !== verifier[1]) throw new ZipPasswordError();
  const hmacKey = await subtle.importKey("raw", dk.subarray(keyLen, keyLen * 2), { name: "HMAC", hash: "SHA-1" }, false, [
    "sign",
  ]);
  const sig = new Uint8Array(await subtle.sign("HMAC", hmacKey, cipher));
  for (let i = 0; i < 10; i++) {
    if (sig[i] !== mac[i]) throw new ZipPasswordError();
  }
  const plain = winzipCtr(dk.subarray(0, keyLen), cipher);
  dk.fill(0);
  return plain;
}

/**
 * 엔트리 하나의 원본 바이트를 돌려준다. password는 문자열 또는 없음.
 * 잘못된 비밀번호는 ZipPasswordError, 비밀번호 미입력은 ZipNeedPasswordError.
 */
export async function extractEntry(bytes, entry, password) {
  let data = dataOf(bytes, entry);
  let method = entry.method;
  let checkCrc = true;
  if (entry.encrypted) {
    if (!password) throw new ZipNeedPasswordError();
    const pw = new TextEncoder().encode(password);
    if (entry.method === 99 && entry.aes) {
      data = await aesDecrypt(data, pw, entry);
      method = entry.aes.method;
      checkCrc = entry.aes.version === 1; // AE-2는 CRC를 0으로 둔다
    } else {
      data = zipCryptoDecrypt(data, pw, entry);
    }
    pw.fill(0);
  }
  if (method !== 0 && method !== 8) throw new ZipFormatError(`지원하지 않는 압축 방식이에요 (${method})`);
  let out;
  try {
    out = await decompress(method, data);
  } catch {
    // ZipCrypto 확인 바이트는 1/256 확률로 우연히 맞을 수 있다 → 압축 해제 실패는 비밀번호 오류로 본다
    if (entry.encrypted) throw new ZipPasswordError();
    throw new ZipFormatError();
  }
  if (checkCrc && crc32(out) !== entry.crc) {
    if (entry.encrypted) throw new ZipPasswordError();
    throw new ZipFormatError("zip 파일이 손상됐어요");
  }
  return out;
}
