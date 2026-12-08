import { type ChangeEvent, useMemo, useState } from "react";
import { mapSpots, type MapSpot } from "./map-data";
import {
  buildBackupPayload,
  loadStoredRecords,
  mergeRecords,
  parseBackupJson,
  saveStoredRecords,
  type VisitRecordMap,
} from "./records";

type Category = "all" | "girls" | "youth" | "future" | "stamp";
type View = "explore" | "stamps" | "records";

const spots: MapSpot[] = mapSpots;
const VALID_SPOT_IDS = new Set(spots.map((spot) => spot.id));
const SPOT_BY_ID = new Map(spots.map((spot) => [spot.id, spot]));

const tabs: { id: Category; label: string; count?: number }[] = [
  { id: "all", label: "전체" },
  { id: "girls", label: "걸즈 밴드 크라이", count: 153 },
  { id: "youth", label: "청춘광주곡", count: 13 },
  { id: "future", label: "있잖아, 미래", count: 1 },
  { id: "stamp", label: "스탬프 투어", count: 26 },
];

function distance(a: GeolocationCoordinates, spot: MapSpot) {
  const r = 6371e3;
  const p1 = (a.latitude * Math.PI) / 180;
  const p2 = (spot.lat * Math.PI) / 180;
  const dp = ((spot.lat - a.latitude) * Math.PI) / 180;
  const dl = ((spot.lng - a.longitude) * Math.PI) / 180;
  const x =
    Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return Math.round(r * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x)));
}

function readImageAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("read_failed"));
    reader.onload = () => {
      const rawUrl = String(reader.result);
      if (file.size <= 450_000) {
        resolve(rawUrl);
        return;
      }
      const img = new Image();
      img.onerror = () => resolve(rawUrl);
      img.onload = () => {
        const maxSide = 1280;
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(rawUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.82));
      };
      img.src = rawUrl;
    };
    reader.readAsDataURL(file);
  });
}

export default function App() {
  const [view, setView] = useState<View>("explore");
  const [category, setCategory] = useState<Category>("all");
  const [query, setQuery] = useState("");
  const [records, setRecords] = useState<VisitRecordMap>(() =>
    loadStoredRecords(VALID_SPOT_IDS),
  );
  const [selected, setSelected] = useState<MapSpot | null>(null);
  const [photo, setPhoto] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [locationText, setLocationText] = useState(
    "위치 권한을 켜면 근처 스팟을 알려드려요",
  );
  const [notice, setNotice] = useState<{
    type: "ok" | "error";
    text: string;
  } | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [backupNotice, setBackupNotice] = useState<{
    type: "ok" | "error";
    text: string;
  } | null>(null);

  const commitRecords = (
    updater: (current: VisitRecordMap) => VisitRecordMap,
  ): boolean => {
    const next = updater(records);
    const saved = saveStoredRecords(next);
    if (!saved) {
      setStorageError(
        "브라우저 저장 공간이 부족해 변경 사항을 localStorage에 저장하지 못했어요. 사진을 줄이거나 기록을 백업해 주세요.",
      );
      return false;
    }
    setStorageError(null);
    setRecords(next);
    return true;
  };

  const visited = Object.keys(records);
  const filtered = useMemo(
    () =>
      spots.filter(
        (s) =>
          (category === "all" || s.category === category) &&
          `${s.title} ${s.subtitle} ${s.note}`
            .toLowerCase()
            .includes(query.toLowerCase()),
      ),
    [category, query],
  );
  const stampSpots = useMemo(
    () => spots.filter((s) => s.category === "stamp"),
    [],
  );
  const recordSpots = useMemo(
    () =>
      spots
        .filter((s) => records[s.id])
        .sort(
          (a, b) =>
            new Date(records[b.id].visitedAt).getTime() -
            new Date(records[a.id].visitedAt).getTime(),
        ),
    [records],
  );

  const openSpot = (spot: MapSpot) => {
    setSelected(spot);
    setPhoto(records[spot.id]?.photo || null);
    setNote(records[spot.id]?.note || "");
    setNotice(null);
  };

  const toggleVisited = (id: string) => {
    const wasVisited = Boolean(records[id]);
    const spot = SPOT_BY_ID.get(id);
    const saved = commitRecords((current) => {
      if (current[id]) {
        const next = { ...current };
        delete next[id];
        return next;
      }
      return { ...current, [id]: { visitedAt: new Date().toISOString() } };
    });
    if (saved && spot) {
      window.miniapp?.track?.("visit_toggle", {
        category: spot.category,
        visited: !wasVisited,
      });
    }
  };

  const saveRecord = () => {
    if (!selected) return;
    const trimmedNote = note.trim();
    const saved = commitRecords((current) => ({
      ...current,
      [selected.id]: {
        visitedAt: current[selected.id]?.visitedAt || new Date().toISOString(),
        photo: photo || undefined,
        note: trimmedNote || undefined,
      },
    }));
    if (!saved) {
      setNotice({
        type: "error",
        text: "저장 공간이 부족해 기록을 저장하지 못했어요.",
      });
      return;
    }
    setNotice({ type: "ok", text: "방문 기록을 저장했어요" });
    window.miniapp?.track?.("record_save", {
      category: selected.category,
      has_photo: Boolean(photo),
      has_note: Boolean(trimmedNote),
    });
  };

  const uploadPhoto = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setNotice({ type: "error", text: "이미지 파일만 추가할 수 있어요." });
      return;
    }
    try {
      const dataUrl = await readImageAsDataUrl(file);
      setPhoto(dataUrl);
      setNotice({ type: "ok", text: "사진을 기록에 추가했어요" });
    } catch {
      setNotice({ type: "error", text: "사진을 불러오지 못했어요." });
    }
  };

  const enableLocation = () => {
    if (!navigator.geolocation) {
      setLocationText("이 브라우저는 위치 기능을 지원하지 않아요");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const nearest = spots
          .map((s) => ({ s, d: distance(pos.coords, s) }))
          .sort((a, b) => a.d - b.d)[0];
        if (!nearest) return;
        setLocationText(
          nearest.d < 1000
            ? `${nearest.s.title} · ${nearest.d}m`
            : `가장 가까운 스팟까지 ${(nearest.d / 1000).toFixed(1)}km`,
        );
        if (nearest.d < 250 && "Notification" in window) {
          Notification.requestPermission().then((p) => {
            if (p === "granted") {
              new Notification("걸맵 알림", {
                body: `${nearest.s.title} 근처에 도착했어요!`,
              });
            }
          });
        }
      },
      () =>
        setLocationText(
          "위치 권한이 필요해요. 브라우저 설정에서 허용해주세요.",
        ),
    );
  };

  const handleExportRecords = () => {
    if (visited.length === 0) {
      setBackupNotice({
        type: "error",
        text: "내보낼 방문 기록이 아직 없어요.",
      });
      return;
    }
    const now = new Date();
    const payload = buildBackupPayload(records, now);
    const json = JSON.stringify(payload, null, 2);
    const blob = new Blob([json], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const dateStamp = now.toISOString().slice(0, 10);
    link.href = url;
    link.download = `girl-map-records-${dateStamp}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setBackupNotice({
      type: "ok",
      text: `${visited.length}개의 방문 기록을 JSON 파일로 내보냈어요.`,
    });
    window.miniapp?.track?.("records_export", { count: visited.length });
  };

  const handleImportRecords = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    try {
      const text = await file.text();
      const result = parseBackupJson(text, VALID_SPOT_IDS);
      if (!result.ok) {
        setBackupNotice({ type: "error", text: result.error });
        return;
      }

      const overlapCount = Object.keys(result.records).filter(
        (id) => Boolean(records[id]),
      ).length;
      const saved = commitRecords((current) =>
        mergeRecords(current, result.records),
      );
      if (!saved) {
        setBackupNotice({
          type: "error",
          text: "저장 공간이 부족해 백업을 가져오지 못했어요.",
        });
        return;
      }
      const overlapText =
        overlapCount > 0 ? ` (기존 ${overlapCount}개 업데이트)` : "";
      const skippedText =
        result.skipped > 0
          ? ` (형식이 다르거나 알 수 없는 항목 ${result.skipped}개 제외)`
          : "";
      setBackupNotice({
        type: "ok",
        text: `${result.count}개의 방문 기록을 가져왔어요.${overlapText}${skippedText}`,
      });
      window.miniapp?.track?.("records_import", { count: result.count });
    } catch {
      setBackupNotice({
        type: "error",
        text: "파일을 읽는 중 오류가 발생했어요.",
      });
    }
  };

  const stampVisitedCount = stampSpots.filter((s) => records[s.id]).length;
  const stampPercent =
    stampSpots.length > 0
      ? Math.round((stampVisitedCount / stampSpots.length) * 100)
      : 0;

  return (
    <main className="min-h-screen bg-[#f7f8fa] text-[#171923]">
      <header className="sticky top-0 z-20 border-b border-black/5 bg-[#f7f8fa]/90 px-5 pb-4 pt-5 backdrop-blur-xl">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-3">
              <p className="text-[11px] font-bold uppercase tracking-[.22em] text-[#ff6b57]">
                GIRL MAP · FIELD NOTES
              </p>
              <a
                href="/apps"
                className="text-[11px] font-semibold text-black/40 transition hover:text-black/70"
              >
                ← 앱 허브
              </a>
            </div>
            <h1 className="mt-1 text-[26px] font-black tracking-[-.06em]">
              {view === "explore"
                ? "걸맵 성지순례 기록"
                : view === "stamps"
                  ? "내 스탬프"
                  : "나의 기록"}
              <span className="text-[#ff6b57]">.</span>
            </h1>
          </div>
          {view === "explore" && (
            <button
              type="button"
              onClick={enableLocation}
              className="flex h-11 shrink-0 items-center gap-2 rounded-full bg-[#171923] px-4 text-xs font-bold text-white shadow-lg shadow-black/10"
            >
              <span className="text-base">⌖</span> 근처 알림
            </button>
          )}
        </div>
        {view === "explore" && (
          <div className="mx-auto mt-5 max-w-5xl">
            <label className="flex h-12 items-center gap-3 rounded-2xl border border-black/5 bg-white px-4 shadow-sm">
              <span className="text-xl text-black/35">⌕</span>
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="장소나 작품을 검색해보세요"
                className="w-full bg-transparent text-sm outline-none placeholder:text-black/30"
              />
            </label>
          </div>
        )}
      </header>

      <div className="mx-auto max-w-5xl px-5 pb-24">
        {storageError && (
          <div
            role="alert"
            className="mt-4 rounded-2xl border border-[#e5484d]/25 bg-[#fff0f0] px-4 py-3 text-xs font-semibold text-[#c52931]"
          >
            {storageError}
          </div>
        )}

        {view === "explore" && (
          <>
            <div className="mt-5 flex gap-2 overflow-x-auto pb-2">
              {tabs.map((tab) => (
                <button
                  type="button"
                  key={tab.id}
                  onClick={() => setCategory(tab.id)}
                  className={`whitespace-nowrap rounded-full px-4 py-2.5 text-xs font-bold transition ${
                    category === tab.id
                      ? "bg-[#171923] text-white"
                      : "bg-white text-black/50 shadow-sm"
                  }`}
                >
                  {tab.label}
                  {tab.count && (
                    <span className="ml-1.5 opacity-50">{tab.count}</span>
                  )}
                </button>
              ))}
            </div>
            <div className="mt-4 flex items-center justify-between gap-3">
              <div>
                <p className="text-xs font-semibold text-black/35">
                  {locationText}
                </p>
                <p className="mt-1 text-sm font-bold">
                  {filtered.length}개의 스팟을 탐색 중
                </p>
              </div>
              <div className="shrink-0 rounded-full bg-[#e8f7f3] px-3 py-2 text-xs font-bold text-[#159b7c]">
                {visited.length}/{spots.length} 방문 완료
              </div>
            </div>
            <section className="mt-5 grid gap-3 sm:grid-cols-2">
              {filtered.map((spot) => (
                <SpotCard
                  key={spot.id}
                  spot={spot}
                  visited={Boolean(records[spot.id])}
                  onOpen={openSpot}
                  onToggle={toggleVisited}
                />
              ))}
            </section>
          </>
        )}

        {view === "stamps" && (
          <section className="mt-6">
            <div className="rounded-[26px] bg-[#171923] p-6 text-white">
              <p className="text-xs font-bold text-[#7ce0c8]">
                STAMP TOUR PROGRESS
              </p>
              <div className="mt-2 flex items-end justify-between">
                <p className="text-4xl font-black">
                  {stampVisitedCount}
                  <span className="text-xl text-white/40">
                    {" "}
                    / {stampSpots.length}
                  </span>
                </p>
                <p className="text-sm font-bold text-white/60">
                  {stampPercent}%
                </p>
              </div>
              <div className="mt-4 h-2 overflow-hidden rounded-full bg-white/15">
                <div
                  className="h-full rounded-full bg-[#7ce0c8] transition-all"
                  style={{ width: `${stampPercent}%` }}
                />
              </div>
            </div>
            <div className="mt-5 grid gap-3 sm:grid-cols-2">
              {stampSpots.map((spot) => (
                <SpotCard
                  key={spot.id}
                  spot={spot}
                  visited={Boolean(records[spot.id])}
                  onOpen={openSpot}
                  onToggle={toggleVisited}
                />
              ))}
            </div>
          </section>
        )}

        {view === "records" && (
          <section className="mt-6 space-y-5">
            <div className="rounded-[24px] border border-black/[.04] bg-white p-5 shadow-sm">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <p className="text-xs font-bold text-[#171923]">
                    데이터 백업 · 복원
                  </p>
                  <p className="mt-1 text-xs leading-5 text-black/45">
                    브라우저에 저장된 방문 기록을 JSON 파일로 백업하거나 복원할 수 있어요.
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={handleExportRecords}
                    className="rounded-2xl bg-[#171923] px-4 py-2.5 text-xs font-bold text-white transition hover:opacity-90"
                  >
                    JSON 내보내기
                  </button>
                  <label className="cursor-pointer rounded-2xl border border-black/10 bg-[#f7f8fa] px-4 py-2.5 text-xs font-bold text-[#171923] transition hover:bg-black/[.04]">
                    JSON 가져오기
                    <input
                      type="file"
                      accept="application/json,.json"
                      onChange={handleImportRecords}
                      className="hidden"
                    />
                  </label>
                </div>
              </div>
              {backupNotice && (
                <p
                  className={`mt-3 text-xs font-semibold ${
                    backupNotice.type === "ok"
                      ? "text-[#159b7c]"
                      : "text-[#e5484d]"
                  }`}
                >
                  {backupNotice.text}
                </p>
              )}
            </div>

            {recordSpots.length === 0 ? (
              <div className="rounded-[26px] bg-white p-10 text-center shadow-sm">
                <p className="text-4xl">♡</p>
                <p className="mt-4 text-sm font-bold">아직 기록이 없어요</p>
                <p className="mt-2 text-xs leading-5 text-black/40">
                  장소를 방문하고 사진과 메모를 남겨보세요.
                </p>
                <button
                  type="button"
                  onClick={() => setView("explore")}
                  className="mt-5 rounded-full bg-[#171923] px-5 py-3 text-xs font-bold text-white"
                >
                  장소 탐색하기
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                {recordSpots.map((spot) => (
                  <button
                    type="button"
                    key={spot.id}
                    onClick={() => openSpot(spot)}
                    className="flex w-full gap-4 rounded-[24px] bg-white p-4 text-left shadow-sm"
                  >
                    <div className="h-16 w-16 shrink-0 overflow-hidden rounded-2xl bg-[#f0f1f4]">
                      {records[spot.id].photo ? (
                        <img
                          src={records[spot.id].photo}
                          alt="방문 사진"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div
                          className="flex h-full items-center justify-center text-xl"
                          style={{ color: spot.color }}
                        >
                          ✦
                        </div>
                      )}
                    </div>
                    <div className="min-w-0">
                      <p
                        className="text-[11px] font-bold"
                        style={{ color: spot.color }}
                      >
                        {spot.subtitle}
                      </p>
                      <p className="mt-1 truncate text-sm font-extrabold">
                        {spot.title}
                      </p>
                      <p className="mt-2 text-[11px] text-black/35">
                        {new Date(records[spot.id].visitedAt).toLocaleString(
                          "ko-KR",
                          { dateStyle: "medium", timeStyle: "short" },
                        )}
                      </p>
                      {records[spot.id].note && (
                        <p className="mt-1 truncate text-xs text-black/50">
                          {records[spot.id].note}
                        </p>
                      )}
                    </div>
                    <span className="ml-auto text-black/25">›</span>
                  </button>
                ))}
              </div>
            )}
          </section>
        )}
      </div>

      {selected && (
        <div
          className="fixed inset-0 z-30 flex items-end justify-center bg-black/30 p-0 backdrop-blur-sm sm:items-center sm:p-5"
          onClick={() => setSelected(null)}
        >
          <div
            className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-t-[30px] bg-white p-6 shadow-2xl sm:rounded-[30px]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-5 flex items-center justify-between">
              <div>
                <p
                  className="text-[11px] font-bold uppercase tracking-[.18em]"
                  style={{ color: selected.color }}
                >
                  {selected.subtitle}
                </p>
                <h2 className="mt-1 text-2xl font-black tracking-[-.05em]">
                  {selected.title}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                className="text-2xl text-black/30"
              >
                ×
              </button>
            </div>
            {selected.image && (
              <img
                src={selected.image}
                alt="지도 원본 장소 이미지"
                className="mb-4 h-44 w-full rounded-2xl object-cover"
              />
            )}
            <div className="rounded-2xl bg-[#f5f6f8] p-5">
              <p className="text-sm leading-6 text-black/65">{selected.note}</p>
              <a
                className="mt-4 inline-flex text-xs font-bold text-[#ff6b57]"
                target="_blank"
                rel="noopener noreferrer"
                href={`https://www.google.com/maps/search/?api=1&query=${selected.lat},${selected.lng}`}
              >
                Google Maps에서 길찾기 ↗
              </a>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => toggleVisited(selected.id)}
                className={`rounded-2xl py-3 text-sm font-bold ${
                  records[selected.id]
                    ? "bg-[#e8f7f3] text-[#159b7c]"
                    : "bg-[#171923] text-white"
                }`}
              >
                {records[selected.id] ? "방문 완료 ✓" : "방문 체크하기"}
              </button>
              <label className="cursor-pointer rounded-2xl border border-black/10 py-3 text-center text-sm font-bold">
                📷 사진 추가
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={uploadPhoto}
                  className="hidden"
                />
              </label>
            </div>
            {photo && (
              <div className="relative mt-4">
                <img
                  src={photo}
                  alt="방문 사진"
                  className="h-40 w-full rounded-2xl object-cover"
                />
                <button
                  type="button"
                  onClick={() => {
                    setPhoto(null);
                    setNotice({ type: "ok", text: "사진을 제거했어요. 저장하기를 눌러 반영하세요." });
                  }}
                  className="absolute right-2 top-2 rounded-full bg-black/65 px-2.5 py-1 text-[11px] font-bold text-white"
                >
                  사진 삭제
                </button>
              </div>
            )}
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="이 장소에서의 기억을 메모해보세요"
              className="mt-4 min-h-24 w-full resize-none rounded-2xl border border-black/10 p-4 text-sm outline-none"
            />
            {notice && (
              <p
                className={`mt-3 text-center text-xs font-semibold ${
                  notice.type === "ok" ? "text-[#159b7c]" : "text-[#e5484d]"
                }`}
              >
                {notice.text}
              </p>
            )}
            <button
              type="button"
              onClick={saveRecord}
              className="mt-3 w-full rounded-2xl bg-[#ff6b57] py-3 text-sm font-bold text-white"
            >
              기록 저장하기
            </button>
            <p className="mt-4 text-center text-[11px] leading-5 text-black/35">
              방문 기록·사진·메모는 이 브라우저의 localStorage에만 저장됩니다.
            </p>
          </div>
        </div>
      )}

      <nav className="fixed bottom-0 left-0 right-0 z-20 border-t border-black/10 bg-white/95 px-3 py-2 shadow-[0_-8px_24px_rgba(20,24,40,.08)] backdrop-blur-xl">
        <div className="mx-auto grid max-w-md grid-cols-3 gap-2 text-xs font-bold">
          <button
            type="button"
            onClick={() => setView("explore")}
            className={`flex min-h-12 items-center justify-center gap-2 rounded-2xl px-2 transition ${
              view === "explore"
                ? "bg-[#fff0ed] text-[#ff6b57]"
                : "text-black/45 hover:bg-black/[.03]"
            }`}
          >
            <span className="text-lg leading-none">⌂</span>
            <span>탐색</span>
          </button>
          <button
            type="button"
            onClick={() => setView("stamps")}
            className={`flex min-h-12 items-center justify-center gap-2 rounded-2xl px-2 transition ${
              view === "stamps"
                ? "bg-[#e8f7f3] text-[#159b7c]"
                : "text-black/45 hover:bg-black/[.03]"
            }`}
          >
            <span className="text-lg leading-none">♢</span>
            <span>
              내 스탬프{" "}
              <small className="text-[10px] opacity-70">
                {stampVisitedCount}/{stampSpots.length}
              </small>
            </span>
          </button>
          <button
            type="button"
            onClick={() => setView("records")}
            className={`flex min-h-12 items-center justify-center gap-2 rounded-2xl px-2 transition ${
              view === "records"
                ? "bg-[#efedff] text-[#7c72ff]"
                : "text-black/45 hover:bg-black/[.03]"
            }`}
          >
            <span className="text-lg leading-none">♡</span>
            <span>
              기록 <small className="text-[10px] opacity-70">{visited.length}</small>
            </span>
          </button>
        </div>
      </nav>
    </main>
  );
}

function SpotCard({
  spot,
  visited,
  onOpen,
  onToggle,
}: {
  spot: MapSpot;
  visited: boolean;
  onOpen: (spot: MapSpot) => void;
  onToggle: (id: string) => void;
}) {
  return (
    <article
      onClick={() => onOpen(spot)}
      className="group cursor-pointer overflow-hidden rounded-[24px] border border-black/[.04] bg-white p-4 shadow-[0_10px_30px_rgba(20,24,40,.04)] transition hover:-translate-y-0.5 hover:shadow-lg"
    >
      <div className="flex items-start justify-between">
        <div className="flex items-center gap-3">
          <div
            className="flex h-11 w-11 items-center justify-center rounded-2xl text-lg"
            style={{ backgroundColor: `${spot.color}18`, color: spot.color }}
          >
            ✦
          </div>
          <div>
            <p
              className="text-[11px] font-bold uppercase tracking-[.1em]"
              style={{ color: spot.color }}
            >
              {spot.subtitle}
            </p>
            <h2 className="mt-1 text-[16px] font-extrabold tracking-[-.03em]">
              {spot.title}
            </h2>
          </div>
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onToggle(spot.id);
          }}
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full border text-sm transition ${
            visited
              ? "border-[#2bbf9c] bg-[#2bbf9c] text-white"
              : "border-black/10 text-black/25 group-hover:border-black/20"
          }`}
        >
          {visited ? "✓" : "○"}
        </button>
      </div>
      <p className="mt-4 line-clamp-2 text-xs leading-5 text-black/50">
        {spot.note}
      </p>
      <div className="mt-4 flex items-center justify-between text-[11px] font-semibold text-black/30">
        <span>
          좌표 {spot.lat.toFixed(4)}, {spot.lng.toFixed(4)}
        </span>
        <span className="text-black/50">상세 보기 →</span>
      </div>
    </article>
  );
}
