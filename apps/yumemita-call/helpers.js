export const TIERS = ["S", "A", "B", "C"];

export const NO_CALL_DEFAULT_MESSAGE = "고유 콜 없음 — 감상/펜라이트 위주";

export function hasSongCall(song) {
  return song?.hasCall !== false;
}

export const TIER_META = {
  S: {
    code: "S",
    shortLabel: "S 필수",
    badgeLabel: "S · 입문 필수",
    description: "라이브 전에 가장 먼저 익혀두면 좋은 핵심 콜곡",
  },
  A: {
    code: "A",
    shortLabel: "A 자주 나옴",
    badgeLabel: "A · 자주 나옴",
    description: "세트리스트 등장 빈도가 높고 콜 재미가 확실한 곡",
  },
  B: {
    code: "B",
    shortLabel: "B 알아두면 좋음",
    badgeLabel: "B · 알아두면 좋음",
    description: "포인트 콜·클랩·펜라이트 컬러 위주로 즐기는 곡",
  },
  C: {
    code: "C",
    shortLabel: "C 기타 / 추가",
    badgeLabel: "C · 기타 / 추가 곡",
    description: "추가 오리지널 곡·솔로/수록곡·감상 위주 곡",
  },
};

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;

export function isValidYouTubeId(id) {
  return typeof id === "string" && YOUTUBE_ID_RE.test(id);
}

/**
 * Extracts an 11-character YouTube video ID from a raw ID or common YouTube URLs.
 */
export function extractYouTubeId(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (YOUTUBE_ID_RE.test(trimmed)) {
    return trimmed;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");

  if (host === "youtu.be") {
    const seg = parsed.pathname.split("/").filter(Boolean)[0] ?? "";
    return YOUTUBE_ID_RE.test(seg) ? seg : null;
  }

  if (
    host === "youtube.com" ||
    host === "m.youtube.com" ||
    host === "music.youtube.com" ||
    host === "youtube-nocookie.com"
  ) {
    const vParam = parsed.searchParams.get("v");
    if (vParam && YOUTUBE_ID_RE.test(vParam)) {
      return vParam;
    }

    const segments = parsed.pathname.split("/").filter(Boolean);
    if (
      segments.length >= 2 &&
      (segments[0] === "embed" || segments[0] === "shorts" || segments[0] === "live" || segments[0] === "v")
    ) {
      return YOUTUBE_ID_RE.test(segments[1]) ? segments[1] : null;
    }
  }

  return null;
}

export function buildYouTubeEmbedUrl(videoId, { startSeconds = null, autoplay = false } = {}) {
  if (!isValidYouTubeId(videoId)) return null;
  const params = new URLSearchParams();
  if (startSeconds !== null && startSeconds !== undefined && Number.isFinite(Number(startSeconds)) && Number(startSeconds) >= 0) {
    params.set("start", String(Math.floor(Number(startSeconds))));
  }
  if (autoplay) {
    params.set("autoplay", "1");
  }
  params.set("rel", "0");
  return `https://www.youtube-nocookie.com/embed/${videoId}?${params.toString()}`;
}

export function buildYouTubeThumbUrl(videoId) {
  if (!isValidYouTubeId(videoId)) return null;
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

export function buildYouTubeWatchUrl(videoId, startSeconds = null) {
  if (!isValidYouTubeId(videoId)) return null;
  const base = `https://www.youtube.com/watch?v=${videoId}`;
  if (startSeconds !== null && startSeconds !== undefined && Number.isFinite(Number(startSeconds)) && Number(startSeconds) > 0) {
    return `${base}&t=${Math.floor(Number(startSeconds))}s`;
  }
  return base;
}

export function buildCheersUrl(slug) {
  if (typeof slug !== "string") return null;
  const trimmed = slug.trim();
  if (!trimmed) return null;
  return `https://yumemita-cheers.com/cheers/${encodeURIComponent(trimmed)}`;
}

export function formatSeconds(seconds) {
  const num = Number(seconds);
  if (!Number.isFinite(num) || num < 0) return "0:00";
  const whole = Math.floor(num);
  const hours = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/**
 * Parses timestamps in `mm:ss`, `h:mm:ss`, `90`, `90s`, or `1m30s` formats.
 */
export function parseTimestamp(input) {
  if (typeof input === "number") {
    return Number.isFinite(input) && input >= 0 ? Math.floor(input) : null;
  }
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }

  const secMatch = trimmed.match(/^(\d+)s$/i);
  if (secMatch) {
    return Number(secMatch[1]);
  }

  const hmsTextMatch = trimmed.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
  if (hmsTextMatch && (hmsTextMatch[1] || hmsTextMatch[2] || hmsTextMatch[3])) {
    const h = Number(hmsTextMatch[1] ?? 0);
    const m = Number(hmsTextMatch[2] ?? 0);
    const s = Number(hmsTextMatch[3] ?? 0);
    return h * 3600 + m * 60 + s;
  }

  const colonParts = trimmed.split(":");
  if (colonParts.length === 2 || colonParts.length === 3) {
    if (!colonParts.every((p) => /^\d+$/.test(p))) return null;
    const nums = colonParts.map(Number);
    if (colonParts.length === 2) {
      const [m, s] = nums;
      if (s >= 60) return null;
      return m * 60 + s;
    }
    const [h, m, s] = nums;
    if (m >= 60 || s >= 60) return null;
    return h * 3600 + m * 60 + s;
  }

  return null;
}

export function filterSongs(songs, { tier = "ALL", query = "" } = {}) {
  const list = Array.isArray(songs) ? songs : [];
  const normalizedTier = TIERS.includes(tier) ? tier : "ALL";
  const q = typeof query === "string" ? query.trim().toLowerCase() : "";

  return list.filter((song) => {
    if (normalizedTier !== "ALL" && song.tier !== normalizedTier) {
      return false;
    }
    if (!q) return true;
    const haystack = [
      song.titleJa ?? "",
      song.titleKo ?? "",
      song.callSummary ?? "",
      song.memo ?? "",
      song.slug ?? "",
      hasSongCall(song) ? "" : `콜 없음 ${NO_CALL_DEFAULT_MESSAGE}`,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function computeProgress(songs, learnedIds) {
  const list = Array.isArray(songs) ? songs : [];
  const learnedSet = learnedIds instanceof Set ? learnedIds : new Set(Array.isArray(learnedIds) ? learnedIds : []);

  const byTier = Object.fromEntries(
    TIERS.map((tier) => [tier, { total: 0, learned: 0, percent: 0 }]),
  );

  let total = 0;
  let learned = 0;

  for (const song of list) {
    if (!song || !TIERS.includes(song.tier)) continue;
    total += 1;
    byTier[song.tier].total += 1;
    if (learnedSet.has(song.id)) {
      learned += 1;
      byTier[song.tier].learned += 1;
    }
  }

  for (const tier of TIERS) {
    const bucket = byTier[tier];
    bucket.percent = bucket.total > 0 ? Math.round((bucket.learned / bucket.total) * 100) : 0;
  }

  return {
    total,
    learned,
    percent: total > 0 ? Math.round((learned / total) * 100) : 0,
    byTier,
  };
}

export function normalizeSongsOrder(songs) {
  const list = Array.isArray(songs) ? songs : [];
  const buckets = { S: [], A: [], B: [], C: [] };
  for (const song of list) {
    const tier = TIERS.includes(song?.tier) ? song.tier : "C";
    buckets[tier].push({ ...song, tier });
  }
  return [...buckets.S, ...buckets.A, ...buckets.B, ...buckets.C];
}

export function moveSongInTier(songs, songId, direction) {
  const ordered = normalizeSongsOrder(songs);
  const delta = direction < 0 ? -1 : 1;
  const idx = ordered.findIndex((s) => s.id === songId);
  if (idx === -1) return ordered;

  const targetTier = ordered[idx].tier;
  const tierIndices = [];
  for (let i = 0; i < ordered.length; i += 1) {
    if (ordered[i].tier === targetTier) {
      tierIndices.push(i);
    }
  }

  const posInTier = tierIndices.indexOf(idx);
  const swapPosInTier = posInTier + delta;
  if (swapPosInTier < 0 || swapPosInTier >= tierIndices.length) {
    return ordered;
  }

  const swapIdx = tierIndices[swapPosInTier];
  const copy = ordered.slice();
  const tmp = copy[idx];
  copy[idx] = copy[swapIdx];
  copy[swapIdx] = tmp;
  return copy;
}

export function changeSongTier(songs, songId, nextTier) {
  const ordered = normalizeSongsOrder(songs);
  if (!TIERS.includes(nextTier)) return ordered;
  const target = ordered.find((s) => s.id === songId);
  if (!target || target.tier === nextTier) return ordered;

  const remaining = ordered.filter((s) => s.id !== songId);
  const updated = { ...target, tier: nextTier };
  return normalizeSongsOrder([...remaining, updated]);
}

function sanitizeTimestamps(rawTimestamps) {
  if (!Array.isArray(rawTimestamps)) return [];
  const result = [];
  for (const item of rawTimestamps) {
    if (!item || typeof item !== "object") continue;
    const sec = parseTimestamp(item.seconds);
    if (sec === null) continue;
    const label = typeof item.label === "string" && item.label.trim() ? item.label.trim() : formatSeconds(sec);
    result.push({ seconds: sec, label });
  }
  return result;
}

function sanitizeVideos(rawVideos) {
  if (!Array.isArray(rawVideos)) return [];
  const result = [];
  for (const item of rawVideos) {
    if (!item || typeof item !== "object") continue;
    const videoId = extractYouTubeId(item.videoId ?? "");
    if (!videoId) continue;
    const label = typeof item.label === "string" && item.label.trim() ? item.label.trim() : "영상";
    const timestamps = sanitizeTimestamps(item.timestamps);
    result.push({
      label,
      videoId,
      timestamps: timestamps.length > 0 ? timestamps : [{ seconds: 0, label: "처음부터" }],
    });
  }
  return result;
}

export function generateSongId(titleJa, existingIds = []) {
  const used = existingIds instanceof Set ? existingIds : new Set(existingIds);
  const asciiBase = String(titleJa ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const prefix = asciiBase || "song";
  let candidate = prefix;
  let counter = 2;
  while (used.has(candidate)) {
    candidate = `${prefix}-${counter}`;
    counter += 1;
  }
  return candidate;
}

export function normalizeGuideData(raw, fallback) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  if (!Array.isArray(raw.songs)) {
    return null;
  }

  const members =
    Array.isArray(raw.members) && raw.members.length > 0
      ? raw.members
          .filter((m) => m && typeof m === "object" && typeof m.name === "string" && m.name.trim())
          .map((m) => ({
            role: typeof m.role === "string" ? m.role.trim() : "",
            name: m.name.trim(),
            colorName: typeof m.colorName === "string" ? m.colorName.trim() : "",
            colorHex: typeof m.colorHex === "string" && HEX_COLOR_RE.test(m.colorHex.trim()) ? m.colorHex.trim() : "#64748b",
          }))
      : fallback.members;

  const rawCommon = raw.commonVideo && typeof raw.commonVideo === "object" ? raw.commonVideo : null;
  const commonVideoId = rawCommon ? extractYouTubeId(rawCommon.videoId ?? "") : null;
  const commonVideo = commonVideoId
    ? {
        title: typeof rawCommon.title === "string" && rawCommon.title.trim() ? rawCommon.title.trim() : fallback.commonVideo.title,
        description:
          typeof rawCommon.description === "string" ? rawCommon.description.trim() : fallback.commonVideo.description,
        videoId: commonVideoId,
        timestamps:
          sanitizeTimestamps(rawCommon.timestamps).length > 0
            ? sanitizeTimestamps(rawCommon.timestamps)
            : [{ seconds: 0, label: "처음부터 재생" }],
      }
    : fallback.commonVideo;

  const usedIds = new Set();
  const songs = [];
  for (const item of raw.songs) {
    if (!item || typeof item !== "object") continue;
    const titleJa = typeof item.titleJa === "string" ? item.titleJa.trim() : "";
    if (!titleJa) continue;

    let id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || usedIds.has(id)) {
      id = generateSongId(titleJa, usedIds);
    }
    usedIds.add(id);

    const tier = TIERS.includes(item.tier) ? item.tier : "C";
    songs.push({
      id,
      tier,
      titleJa,
      titleKo: typeof item.titleKo === "string" ? item.titleKo.trim() : "",
      slug: typeof item.slug === "string" ? item.slug.trim() : "",
      hasCall: item.hasCall !== false,
      callSummary: typeof item.callSummary === "string" ? item.callSummary.trim() : "",
      memo: typeof item.memo === "string" ? item.memo.trim() : "",
      videos: sanitizeVideos(item.videos),
    });
  }

  return {
    version: 1,
    members: members.length > 0 ? members : fallback.members,
    commonVideo,
    songs: normalizeSongsOrder(songs),
  };
}
