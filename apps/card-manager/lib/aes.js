// AES 블록 암호(암호화 방향만). WinZip AES의 리틀엔디언 CTR 모드는 WebCrypto AES-CTR(빅엔디언 카운터)로
// 만들 수 없어서 키스트림 생성을 직접 한다. 외부 의존성 없는 순수 모듈.

const SBOX = new Uint8Array(256);
const xtime = (a) => ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;
const rotl8 = (x, s) => ((x << s) | (x >>> (8 - s))) & 0xff;

(() => {
  let p = 1;
  let q = 1;
  do {
    p = p ^ xtime(p);
    q ^= q << 1;
    q ^= q << 2;
    q ^= q << 4;
    q &= 0xff;
    if (q & 0x80) q ^= 0x09;
    SBOX[p] = (q ^ rotl8(q, 1) ^ rotl8(q, 2) ^ rotl8(q, 3) ^ rotl8(q, 4) ^ 0x63) & 0xff;
  } while (p !== 1);
  SBOX[0] = 0x63;
})();

/** 16/24/32바이트 키를 라운드 키로 확장한다. */
export function expandKey(key) {
  const nk = key.length / 4;
  if (![4, 6, 8].includes(nk)) throw new Error("AES 키 길이가 잘못됐어요");
  const nr = nk + 6;
  const w = new Uint8Array(16 * (nr + 1));
  w.set(key);
  let rcon = 1;
  const t = new Uint8Array(4);
  for (let i = nk; i < 4 * (nr + 1); i++) {
    t.set(w.subarray((i - 1) * 4, i * 4));
    if (i % nk === 0) {
      const t0 = t[0];
      t[0] = SBOX[t[1]] ^ rcon;
      t[1] = SBOX[t[2]];
      t[2] = SBOX[t[3]];
      t[3] = SBOX[t0];
      rcon = xtime(rcon);
    } else if (nk > 6 && i % nk === 4) {
      for (let j = 0; j < 4; j++) t[j] = SBOX[t[j]];
    }
    for (let j = 0; j < 4; j++) w[i * 4 + j] = w[(i - nk) * 4 + j] ^ t[j];
  }
  return { w, nr };
}

/** 블록 하나(16바이트)를 암호화해 out에 쓴다. */
export function encryptBlock(ks, input, out) {
  const { w, nr } = ks;
  const s = new Uint8Array(16);
  const tmp = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = input[i] ^ w[i];
  for (let round = 1; round <= nr; round++) {
    // SubBytes + ShiftRows (바이트 i = 열 i>>2, 행 i&3)
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) tmp[c * 4 + r] = SBOX[s[((c + r) % 4) * 4 + r]];
    }
    if (round < nr) {
      for (let c = 0; c < 4; c++) {
        const a0 = tmp[c * 4];
        const a1 = tmp[c * 4 + 1];
        const a2 = tmp[c * 4 + 2];
        const a3 = tmp[c * 4 + 3];
        s[c * 4] = xtime(a0) ^ xtime(a1) ^ a1 ^ a2 ^ a3;
        s[c * 4 + 1] = a0 ^ xtime(a1) ^ xtime(a2) ^ a2 ^ a3;
        s[c * 4 + 2] = a0 ^ a1 ^ xtime(a2) ^ xtime(a3) ^ a3;
        s[c * 4 + 3] = xtime(a0) ^ a0 ^ a1 ^ a2 ^ xtime(a3);
      }
    } else {
      s.set(tmp);
    }
    const off = round * 16;
    for (let i = 0; i < 16; i++) s[i] ^= w[off + i];
  }
  out.set(s);
}

/** WinZip AES CTR: 카운터는 16바이트 리틀엔디언, 1부터 시작. 암·복호화가 같은 연산이다. */
export function winzipCtr(key, data) {
  const ks = expandKey(key);
  const out = new Uint8Array(data.length);
  const counter = new Uint8Array(16);
  const stream = new Uint8Array(16);
  for (let pos = 0; pos < data.length; pos += 16) {
    for (let i = 0; i < 16; i++) {
      counter[i] = (counter[i] + 1) & 0xff;
      if (counter[i] !== 0) break;
    }
    encryptBlock(ks, counter, stream);
    const end = Math.min(16, data.length - pos);
    for (let i = 0; i < end; i++) out[pos + i] = data[pos + i] ^ stream[i];
  }
  return out;
}
