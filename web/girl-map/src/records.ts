export const STORAGE_KEY = "app:girl-map:records";

export type VisitRecord = {
  visitedAt: string;
  photo?: string;
  note?: string;
};

export type VisitRecordMap = Record<string, VisitRecord>;

export type RecordsBackupPayload = {
  app: "girl-map";
  version: 1;
  exportedAt: string;
  records: VisitRecordMap;
};

const RASTER_IMAGE_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|heic|heif);base64,[A-Za-z0-9+/=]+$/i;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeRecords(
  raw: unknown,
  validSpotIds: ReadonlySet<string>,
): { records: VisitRecordMap; skipped: number } {
  if (!isPlainObject(raw)) {
    return { records: {}, skipped: 0 };
  }

  const records: VisitRecordMap = {};
  let skipped = 0;

  for (const [id, entry] of Object.entries(raw)) {
    if (!validSpotIds.has(id) || !isPlainObject(entry)) {
      skipped += 1;
      continue;
    }

    const visitedAt = entry.visitedAt;
    if (typeof visitedAt !== "string" || !Number.isFinite(Date.parse(visitedAt))) {
      skipped += 1;
      continue;
    }

    const sanitized: VisitRecord = { visitedAt };

    if (typeof entry.note === "string") {
      const trimmedNote = entry.note.trim();
      if (trimmedNote) {
        sanitized.note = trimmedNote;
      }
    }

    if (
      typeof entry.photo === "string" &&
      RASTER_IMAGE_DATA_URL_RE.test(entry.photo)
    ) {
      sanitized.photo = entry.photo;
    }

    records[id] = sanitized;
  }

  return { records, skipped };
}

export type StorageLike = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
};

function getStorage(storage?: StorageLike | null): StorageLike | undefined {
  if (storage !== undefined) {
    return storage ?? undefined;
  }
  return (globalThis as { localStorage?: StorageLike }).localStorage;
}

export function loadStoredRecords(
  validSpotIds: ReadonlySet<string>,
  storage?: StorageLike | null,
): VisitRecordMap {
  const target = getStorage(storage);
  if (!target) {
    return {};
  }
  try {
    const raw = target.getItem(STORAGE_KEY);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    return sanitizeRecords(parsed, validSpotIds).records;
  } catch {
    return {};
  }
}

export function saveStoredRecords(
  records: VisitRecordMap,
  storage?: StorageLike | null,
): boolean {
  const target = getStorage(storage);
  if (!target) {
    return true;
  }
  try {
    target.setItem(STORAGE_KEY, JSON.stringify(records));
    return true;
  } catch {
    return false;
  }
}

export function buildBackupPayload(
  records: VisitRecordMap,
  now: Date = new Date(),
): RecordsBackupPayload {
  return {
    app: "girl-map",
    version: 1,
    exportedAt: now.toISOString(),
    records,
  };
}

export type ParseBackupResult =
  | { ok: true; records: VisitRecordMap; count: number; skipped: number }
  | { ok: false; error: string };

export function parseBackupJson(
  text: string,
  validSpotIds: ReadonlySet<string>,
): ParseBackupResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "올바른 JSON 파일이 아니에요." };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: "올바른 JSON 파일이 아니에요." };
  }

  if ("app" in parsed && parsed.app !== "girl-map") {
    return { ok: false, error: "girl-map 백업 파일이 아니에요." };
  }

  let candidate: unknown = parsed;
  if ("records" in parsed) {
    if (!isPlainObject(parsed.records)) {
      return { ok: false, error: "백업 데이터 형식이 올바르지 않아요." };
    }
    candidate = parsed.records;
  }

  const { records, skipped } = sanitizeRecords(candidate, validSpotIds);
  const count = Object.keys(records).length;
  if (count === 0) {
    return { ok: false, error: "가져올 수 있는 유효한 방문 기록이 없어요." };
  }

  return { ok: true, records, count, skipped };
}

export function mergeRecords(
  current: VisitRecordMap,
  imported: VisitRecordMap,
): VisitRecordMap {
  return { ...current, ...imported };
}
