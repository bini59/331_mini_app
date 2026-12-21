// "이 기기에 저장"을 켠 경우에만 쓰는 로컬 저장소(IndexedDB). 정규화된 거래와 설정만 저장한다.
// 원본 파일·zip 비밀번호는 저장하지 않는다.

export const PREFIX = "app:card-manager:";
export const DB_NAME = `${PREFIX}db`;
const FLAG_KEY = `${PREFIX}persist`;
const STORE = "state";

export const isPersistOn = () => {
  try {
    return localStorage.getItem(FLAG_KEY) === "1";
  } catch {
    return false;
  }
};

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const result = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(result?.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

export async function saveState({ txs, settings }) {
  localStorage.setItem(FLAG_KEY, "1");
  await tx("readwrite", (s) => {
    s.put(txs, "txs");
    s.put(settings, "settings");
  });
}

export async function loadState() {
  const txs = await tx("readonly", (s) => s.get("txs"));
  const settings = await tx("readonly", (s) => s.get("settings"));
  return { txs: Array.isArray(txs) ? txs : [], settings: settings ?? null };
}

/** 이 앱이 이 기기에 남긴 것을 전부 지운다(접두사 localStorage/sessionStorage 키 + IndexedDB). */
export async function wipeAll() {
  for (const storage of [localStorage, sessionStorage]) {
    try {
      for (const key of Object.keys(storage)) if (key.startsWith(PREFIX)) storage.removeItem(key);
    } catch {
      /* 저장소 접근 불가 */
    }
  }
  if (typeof indexedDB === "undefined" || !indexedDB) return;
  await new Promise((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = req.onerror = req.onblocked = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}
