import {
  NO_CALL_DEFAULT_MESSAGE,
  TIERS,
  TIER_META,
  buildCheersUrl,
  buildYouTubeEmbedUrl,
  buildYouTubeThumbUrl,
  buildYouTubeWatchUrl,
  changeSongTier,
  computeProgress,
  extractYouTubeId,
  filterSongs,
  formatSeconds,
  generateSongId,
  hasSongCall,
  moveSongInTier,
  normalizeGuideData,
  normalizeSongsOrder,
  parseTimestamp,
} from "./helpers.js";

const KV_URL = "/api/apps/yumemita-call/kv/guide";
const PROGRESS_STORAGE_KEY = "app:yumemita-call:progress";
const DEFAULT_SONGS_URL = "./default-songs.json";

function track(name, params) {
  window.miniapp?.track(name, params);
}

const state = {
  defaultGuide: null,
  guide: null,
  source: "default",
  learnedIds: new Set(),
  activeTier: "ALL",
  searchQuery: "",
  editMode: false,
  editingSongId: null,
  addingSong: false,
  commonVideoExpanded: false,
  commonVideoPlayer: { active: false, startSeconds: null, nonce: 0 },
  songVideoState: new Map(),
  busy: false,
};

const els = {
  syncStatus: document.getElementById("sync-status"),
  editModeBtn: document.getElementById("edit-mode-btn"),
  membersBar: document.getElementById("members-bar"),
  commonVideoTitle: document.getElementById("common-video-title"),
  commonVideoDesc: document.getElementById("common-video-desc"),
  commonVideoToggle: document.getElementById("common-video-toggle"),
  commonVideoBody: document.getElementById("common-video-body"),
  progressSummary: document.getElementById("progress-summary"),
  progressTrack: document.querySelector(".progress-track"),
  progressFill: document.getElementById("progress-fill"),
  tierProgressGrid: document.getElementById("tier-progress-grid"),
  resetProgressBtn: document.getElementById("reset-progress-btn"),
  tierTabs: document.getElementById("tier-tabs"),
  searchInput: document.getElementById("search-input"),
  clearSearchBtn: document.getElementById("clear-search-btn"),
  editToolbar: document.getElementById("edit-toolbar"),
  addSongBtn: document.getElementById("add-song-btn"),
  resetGuideBtn: document.getElementById("reset-guide-btn"),
  newSongFormSlot: document.getElementById("new-song-form-slot"),
  songList: document.getElementById("song-list"),
};

function cloneData(data) {
  return JSON.parse(JSON.stringify(data));
}

function setStatus(text, kind = "") {
  els.syncStatus.textContent = text;
  els.syncStatus.className = "status-pill" + (kind ? ` ${kind}` : "");
}

function loadProgressFromStorage() {
  try {
    const raw = window.localStorage.getItem(PROGRESS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((id) => typeof id === "string" && id.length > 0));
  } catch {
    return new Set();
  }
}

function saveProgressToStorage() {
  try {
    window.localStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify([...state.learnedIds]));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

function getSongVideoState(songId) {
  let entry = state.songVideoState.get(songId);
  if (!entry) {
    entry = { tabIndex: 0, active: false, startSeconds: null, nonce: 0 };
    state.songVideoState.set(songId, entry);
  }
  return entry;
}

function createEl(tag, options = {}) {
  const node = document.createElement(tag);
  if (options.className) node.className = options.className;
  if (options.text !== undefined) node.textContent = options.text;
  if (options.type) node.type = options.type;
  if (options.attrs) {
    for (const [key, val] of Object.entries(options.attrs)) {
      if (val !== null && val !== undefined) {
        node.setAttribute(key, String(val));
      }
    }
  }
  return node;
}

function renderMembers() {
  const members = state.guide?.members ?? [];
  els.membersBar.replaceChildren();
  for (const member of members) {
    const chip = createEl("div", { className: "member-chip" });
    const dot = createEl("span", {
      className: "member-dot",
      attrs: { "aria-hidden": "true" },
    });
    dot.style.backgroundColor = member.colorHex || "#64748b";

    const info = createEl("div", { className: "member-info" });
    const nameEl = createEl("span", { className: "member-name", text: member.name });
    const metaEl = createEl("span", {
      className: "member-meta",
      text: `${member.role ? `${member.role} · ` : ""}${member.colorName || ""}`,
    });

    info.append(nameEl, metaEl);
    chip.append(dot, info);
    els.membersBar.append(chip);
  }
}

function createYouTubeStage({ videoId, title, playerState, onPlay, onTimestampClick }) {
  const wrapper = createEl("div", { className: "video-player-wrap" });
  const stage = createEl("div", { className: "video-stage" });

  if (playerState.active) {
    const embedUrl = buildYouTubeEmbedUrl(videoId, {
      startSeconds: playerState.startSeconds,
      autoplay: true,
    });
    if (embedUrl) {
      const iframe = createEl("iframe", {
        className: "video-iframe",
        attrs: {
          src: embedUrl,
          title: `${title} 유튜브 영상`,
          loading: "lazy",
          allow:
            "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share",
          referrerpolicy: "strict-origin-when-cross-origin",
          allowfullscreen: "",
          "data-play-nonce": String(playerState.nonce),
        },
      });
      stage.append(iframe);
    }
  } else {
    const thumbBtn = createEl("button", {
      className: "video-thumb-btn",
      type: "button",
      attrs: {
        "aria-label": `${title} 영상 재생`,
        "data-action": "play-video",
      },
    });
    const thumbUrl = buildYouTubeThumbUrl(videoId);
    if (thumbUrl) {
      const img = createEl("img", {
        className: "video-thumb-img",
        attrs: {
          src: thumbUrl,
          alt: `${title} 썸네일`,
          loading: "lazy",
        },
      });
      thumbBtn.append(img);
    }
    const overlay = createEl("div", { className: "video-play-overlay" });
    const circle = createEl("span", {
      className: "video-play-circle",
      text: "▶",
      attrs: { "aria-hidden": "true" },
    });
    const caption = createEl("span", {
      className: "video-play-caption",
      text: "클릭하여 영상 불러오기 (youtube-nocookie)",
    });
    overlay.append(circle, caption);
    thumbBtn.append(overlay);
    thumbBtn.addEventListener("click", () => onPlay());
    stage.append(thumbBtn);
  }

  wrapper.append(stage);
  return wrapper;
}

function createTimestampBar({ videoId, timestamps, activeStartSeconds, isPlayerActive, onSelectTimestamp }) {
  const bar = createEl("div", { className: "timestamp-bar" });
  const items = Array.isArray(timestamps) && timestamps.length > 0 ? timestamps : [{ seconds: 0, label: "처음부터" }];

  for (const ts of items) {
    const isActive = isPlayerActive && activeStartSeconds === ts.seconds;
    const btn = createEl("button", {
      className: `timestamp-btn${isActive ? " active" : ""}`,
      type: "button",
      attrs: {
        "data-seconds": String(ts.seconds),
      },
    });
    const timeSpan = createEl("span", {
      className: "timestamp-time",
      text: formatSeconds(ts.seconds),
    });
    const labelSpan = createEl("span", { text: ts.label });
    btn.append(timeSpan, labelSpan);
    btn.addEventListener("click", () => onSelectTimestamp(ts.seconds));
    bar.append(btn);
  }

  const watchUrl = buildYouTubeWatchUrl(videoId, isPlayerActive ? activeStartSeconds : null);
  if (watchUrl) {
    const ext = createEl("a", {
      className: "video-external-link",
      text: "YouTube에서 열기 ↗",
      attrs: {
        href: watchUrl,
        target: "_blank",
        rel: "noopener noreferrer",
      },
    });
    bar.append(ext);
  }

  return bar;
}

function renderCommonVideo() {
  const common = state.guide?.commonVideo;
  if (!common) return;

  els.commonVideoTitle.textContent = common.title;
  els.commonVideoDesc.textContent = common.description || "";
  els.commonVideoToggle.setAttribute("aria-expanded", String(state.commonVideoExpanded));
  els.commonVideoToggle.textContent = state.commonVideoExpanded ? "영상 접기 ▴" : "영상 펼치기 ▾";
  els.commonVideoBody.hidden = !state.commonVideoExpanded;
  els.commonVideoBody.replaceChildren();

  if (!state.commonVideoExpanded) return;

  const stageWrap = createYouTubeStage({
    videoId: common.videoId,
    title: common.title,
    playerState: state.commonVideoPlayer,
    onPlay: () => {
      track("video_play", { song_id: "common" });
      state.commonVideoPlayer = {
        active: true,
        startSeconds: null,
        nonce: state.commonVideoPlayer.nonce + 1,
      };
      renderCommonVideo();
    },
  });

  const tsBar = createTimestampBar({
    videoId: common.videoId,
    timestamps: common.timestamps,
    activeStartSeconds: state.commonVideoPlayer.startSeconds,
    isPlayerActive: state.commonVideoPlayer.active,
    onSelectTimestamp: (sec) => {
      track("timestamp_jump", { song_id: "common", seconds: sec });
      state.commonVideoPlayer = {
        active: true,
        startSeconds: sec,
        nonce: state.commonVideoPlayer.nonce + 1,
      };
      renderCommonVideo();
    },
  });

  els.commonVideoBody.append(stageWrap, tsBar);
}

function renderProgress() {
  const songs = state.guide?.songs ?? [];
  const progress = computeProgress(songs, state.learnedIds);

  els.progressSummary.textContent = `${progress.learned} / ${progress.total}곡 (${progress.percent}%)`;
  els.progressTrack.setAttribute("aria-valuenow", String(progress.percent));
  els.progressFill.style.width = `${progress.percent}%`;

  els.tierProgressGrid.replaceChildren();
  for (const tier of TIERS) {
    const bucket = progress.byTier[tier];
    const item = createEl("div", { className: "tier-progress-item" });
    const badge = createEl("span", {
      className: `tier-badge tier-badge-${tier}`,
      text: TIER_META[tier].shortLabel,
    });
    const stat = createEl("span", {
      text: `${bucket.learned} / ${bucket.total} (${bucket.percent}%)`,
    });
    item.append(badge, stat);
    els.tierProgressGrid.append(item);
  }
}

function renderControls() {
  const tabButtons = els.tierTabs.querySelectorAll(".tier-tab");
  for (const btn of tabButtons) {
    const tier = btn.getAttribute("data-tier");
    const isActive = tier === state.activeTier;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-selected", String(isActive));
  }
  els.clearSearchBtn.hidden = state.searchQuery.length === 0;
}

function syncBusyControls() {
  els.addSongBtn.disabled = state.busy;
  els.resetGuideBtn.disabled = state.busy;
  const controls = document.querySelectorAll("[data-busy-control]");
  for (const control of controls) {
    control.disabled = state.busy || control.dataset.boundaryDisabled === "true";
  }
}

async function saveGuideToKv(nextGuide, okMessage, onBeforeRender) {
  if (state.busy) return false;
  state.busy = true;
  setStatus("서버에 저장 중...", "warn");
  syncBusyControls();

  try {
    const res = await fetch(KV_URL, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: nextGuide }),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const saved = await res.json();
    const normalized = normalizeGuideData(saved.value, state.defaultGuide) ?? nextGuide;
    state.guide = normalized;
    state.source = "kv";
    onBeforeRender?.();
    setStatus(okMessage, "ok");
    state.busy = false;
    renderAll();
    return true;
  } catch (err) {
    console.error("[yumemita-call] KV save failed:", err);
    setStatus("저장 실패 — 다시 시도해 주세요", "error");
    state.busy = false;
    syncBusyControls();
    return false;
  }
}

async function resetGuideToDefault() {
  if (state.busy) return;
  if (!window.confirm("서버에 저장된 편집 내용을 삭제하고 기본 곡 목록으로 초기화할까요?")) {
    return;
  }
  state.busy = true;
  setStatus("초기화 중...", "warn");
  syncBusyControls();

  try {
    const res = await fetch(KV_URL, { method: "DELETE" });
    if (!res.ok && res.status !== 404) {
      throw new Error(`HTTP ${res.status}`);
    }
    state.guide = cloneData(state.defaultGuide);
    state.source = "default";
    state.editingSongId = null;
    state.addingSong = false;
    state.songVideoState.clear();
    setStatus("기본값으로 초기화됨", "ok");
    state.busy = false;
    renderAll();
  } catch (err) {
    console.error("[yumemita-call] KV delete failed:", err);
    setStatus("초기화 실패", "error");
    state.busy = false;
    syncBusyControls();
  }
}

function buildSongEditorForm({ initialSong, submitLabel, onCancel, onSubmit }) {
  const draft = initialSong
    ? cloneData(initialSong)
    : {
        tier: state.activeTier === "ALL" ? "S" : state.activeTier,
        titleJa: "",
        titleKo: "",
        slug: "",
        hasCall: true,
        callSummary: "",
        memo: "",
        videos: [],
      };

  const form = createEl("form", { className: "song-editor-form" });
  const errorEl = createEl("p", { className: "form-error" });
  errorEl.hidden = true;

  const grid = createEl("div", { className: "form-grid" });

  function makeInputField(labelText, key, { placeholder = "", full = false, type = "text", value = "" } = {}) {
    const field = createEl("div", { className: `form-field${full ? " full" : ""}` });
    const label = createEl("label", { text: labelText });
    let input;
    if (type === "textarea") {
      input = createEl("textarea", { attrs: { rows: "2", placeholder } });
      input.value = value;
    } else if (type === "select") {
      input = createEl("select");
      for (const tier of TIERS) {
        const opt = createEl("option", { text: TIER_META[tier].badgeLabel, attrs: { value: tier } });
        input.append(opt);
      }
      input.value = value;
    } else {
      input = createEl("input", { type: "text", attrs: { placeholder } });
      input.value = value;
    }
    field.append(label, input);
    grid.append(field);
    return { input, label };
  }

  const { input: tierInput } = makeInputField("중요도 티어 *", "tier", { type: "select", value: draft.tier });
  const { input: slugInput } = makeInputField("yumemita-cheers slug", "slug", {
    placeholder: "예: Commignitestheheart",
    value: draft.slug,
  });
  const { input: titleJaInput } = makeInputField("곡명 (일본어/원제) *", "titleJa", {
    placeholder: "예: コミュ着火Fire!",
    value: draft.titleJa,
  });
  const { input: titleKoInput } = makeInputField("곡명 (한국어 표기)", "titleKo", {
    placeholder: "예: 코뮤착카 Fire!",
    value: draft.titleKo,
  });

  const noCallField = createEl("div", { className: "form-field full" });
  const noCallLabel = createEl("label", { className: "form-checkbox-label" });
  const noCallInput = createEl("input", { type: "checkbox" });
  noCallInput.checked = draft.hasCall === false;
  noCallLabel.append(
    noCallInput,
    createEl("span", { text: "콜 없음 (고유 콜 없음 — 감상/펜라이트 위주)" }),
  );
  noCallField.append(noCallLabel);
  grid.append(noCallField);

  const { input: callSummaryInput, label: callSummaryLabel } = makeInputField("핵심 콜 요약 (한국어) *", "callSummary", {
    type: "textarea",
    full: true,
    placeholder: "예: Oi!×16 / 클랩 / 사비 구호",
    value: draft.callSummary,
  });
  const { input: memoInput } = makeInputField("타이밍·팁 메모", "memo", {
    type: "textarea",
    full: true,
    placeholder: "예: 인트로 직후 클랩 8박자 후 Oi!×16 시작",
    value: draft.memo,
  });

  function syncNoCallFieldState() {
    if (noCallInput.checked) {
      callSummaryLabel.textContent = "안내 문구 (선택 — 비워두면 기본 안내 표시)";
      callSummaryInput.placeholder = NO_CALL_DEFAULT_MESSAGE;
    } else {
      callSummaryLabel.textContent = "핵심 콜 요약 (한국어) *";
      callSummaryInput.placeholder = "예: Oi!×16 / 클랩 / 사비 구호";
    }
  }
  syncNoCallFieldState();
  noCallInput.addEventListener("change", syncNoCallFieldState);

  const videosSection = createEl("div", { className: "editor-videos-section" });
  const videosHeader = createEl("div", { className: "editor-videos-header" });
  videosHeader.append(createEl("strong", { text: "연동 유튜브 영상 & 구간 타임스탬프" }));
  const addVideoBtn = createEl("button", {
    className: "btn btn-secondary btn-sm",
    type: "button",
    text: "+ 영상 추가",
  });
  videosHeader.append(addVideoBtn);

  const videosContainer = createEl("div", { className: "editor-videos-list" });
  const videoRows = (Array.isArray(draft.videos) ? draft.videos : []).map((v) => ({
    label: v.label ?? "",
    videoInput: v.videoId ?? "",
    timestamps: (Array.isArray(v.timestamps) && v.timestamps.length > 0
      ? v.timestamps
      : [{ seconds: 0, label: "처음부터" }]
    ).map((ts) => ({
      timeText: formatSeconds(ts.seconds ?? 0),
      label: ts.label ?? "",
    })),
  }));

  function renderVideoRows() {
    videosContainer.replaceChildren();
    if (videoRows.length === 0) {
      videosContainer.append(
        createEl("p", {
          className: "no-video-note",
          text: "등록된 영상이 없습니다. '+ 영상 추가' 버튼으로 유튜브 URL 또는 영상 ID를 추가할 수 있습니다.",
        }),
      );
      return;
    }

    videoRows.forEach((vRow, vIdx) => {
      const box = createEl("div", { className: "editor-video-row" });
      const topFields = createEl("div", { className: "editor-video-fields" });

      const labelField = createEl("div", { className: "form-field" });
      labelField.append(createEl("label", { text: "영상 라벨" }));
      const labelInp = createEl("input", {
        type: "text",
        attrs: { placeholder: "예: 2nd LIVE, MV" },
      });
      labelInp.value = vRow.label;
      labelInp.addEventListener("input", () => {
        vRow.label = labelInp.value;
      });
      labelField.append(labelInp);

      const urlField = createEl("div", { className: "form-field" });
      urlField.append(createEl("label", { text: "유튜브 URL 또는 11자리 ID" }));
      const urlInp = createEl("input", {
        type: "text",
        attrs: { placeholder: "예: https://youtu.be/H9xPwuiHVVg 또는 H9xPwuiHVVg" },
      });
      urlInp.value = vRow.videoInput;
      urlInp.addEventListener("input", () => {
        vRow.videoInput = urlInp.value;
      });
      urlField.append(urlInp);

      const removeVideoBtn = createEl("button", {
        className: "btn btn-danger-outline btn-sm",
        type: "button",
        text: "영상 삭제",
      });
      removeVideoBtn.addEventListener("click", () => {
        videoRows.splice(vIdx, 1);
        renderVideoRows();
      });

      topFields.append(labelField, urlField, removeVideoBtn);
      box.append(topFields);

      const tsList = createEl("div", { className: "editor-ts-list" });
      vRow.timestamps.forEach((tsRow, tsIdx) => {
        const tsLine = createEl("div", { className: "editor-ts-row" });
        const timeInp = createEl("input", {
          type: "text",
          attrs: { placeholder: "mm:ss (예: 1:24)" },
        });
        timeInp.value = tsRow.timeText;
        timeInp.addEventListener("input", () => {
          tsRow.timeText = timeInp.value;
        });

        const descInp = createEl("input", {
          type: "text",
          attrs: { placeholder: "구간 설명 (예: 간주 Oi!×16)" },
        });
        descInp.value = tsRow.label;
        descInp.addEventListener("input", () => {
          tsRow.label = descInp.value;
        });

        const delTsBtn = createEl("button", {
          className: "btn btn-ghost btn-sm",
          type: "button",
          text: "삭제",
        });
        delTsBtn.addEventListener("click", () => {
          vRow.timestamps.splice(tsIdx, 1);
          renderVideoRows();
        });

        tsLine.append(timeInp, descInp, delTsBtn);
        tsList.append(tsLine);
      });

      const addTsBtn = createEl("button", {
        className: "btn btn-ghost btn-sm",
        type: "button",
        text: "+ 타임스탬프 구간 추가",
      });
      addTsBtn.addEventListener("click", () => {
        vRow.timestamps.push({ timeText: "0:00", label: "" });
        renderVideoRows();
      });

      box.append(tsList, addTsBtn);
      videosContainer.append(box);
    });
  }

  addVideoBtn.addEventListener("click", () => {
    videoRows.push({
      label: "라이브",
      videoInput: "",
      timestamps: [{ timeText: "0:00", label: "처음부터" }],
    });
    renderVideoRows();
  });

  renderVideoRows();
  videosSection.append(videosHeader, videosContainer);

  const actions = createEl("div", { className: "form-actions" });
  const cancelBtn = createEl("button", {
    className: "btn btn-ghost",
    type: "button",
    text: "취소",
  });
  cancelBtn.addEventListener("click", () => onCancel());

  const saveBtn = createEl("button", {
    className: "btn btn-primary",
    type: "submit",
    text: submitLabel,
    attrs: { "data-busy-control": "true" },
  });
  saveBtn.disabled = state.busy;

  actions.append(cancelBtn, saveBtn);
  form.append(grid, videosSection, errorEl, actions);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errorEl.hidden = true;

    const titleJa = titleJaInput.value.trim();
    const titleKo = titleKoInput.value.trim();
    const slug = slugInput.value.trim();
    const hasCall = !noCallInput.checked;
    const callSummary = callSummaryInput.value.trim();
    const memo = memoInput.value.trim();
    const tier = TIERS.includes(tierInput.value) ? tierInput.value : "C";

    if (!titleJa) {
      errorEl.textContent = "곡명(일본어/원제)을 입력해 주세요.";
      errorEl.hidden = false;
      return;
    }
    if (hasCall && !callSummary) {
      errorEl.textContent = "핵심 콜 요약을 입력해 주세요.";
      errorEl.hidden = false;
      return;
    }

    const parsedVideos = [];
    for (let i = 0; i < videoRows.length; i += 1) {
      const row = videoRows[i];
      const videoId = extractYouTubeId(row.videoInput);
      if (!videoId) {
        errorEl.textContent = `${i + 1}번째 영상의 유튜브 URL 또는 11자리 ID가 올바르지 않습니다.`;
        errorEl.hidden = false;
        return;
      }

      const timestamps = [];
      for (let j = 0; j < row.timestamps.length; j += 1) {
        const ts = row.timestamps[j];
        const sec = parseTimestamp(ts.timeText);
        if (sec === null) {
          errorEl.textContent = `${i + 1}번째 영상의 ${j + 1}번 타임스탬프('${ts.timeText}') 형식이 올바르지 않습니다. (예: 1:24 또는 84)`;
          errorEl.hidden = false;
          return;
        }
        timestamps.push({
          seconds: sec,
          label: ts.label.trim() || formatSeconds(sec),
        });
      }

      parsedVideos.push({
        label: row.label.trim() || `영상 ${i + 1}`,
        videoId,
        timestamps: timestamps.length > 0 ? timestamps : [{ seconds: 0, label: "처음부터" }],
      });
    }

    await onSubmit({
      tier,
      titleJa,
      titleKo,
      slug,
      hasCall,
      callSummary,
      memo,
      videos: parsedVideos,
    });
  });

  return form;
}

function renderEditToolbar() {
  els.editModeBtn.setAttribute("aria-pressed", String(state.editMode));
  els.editModeBtn.textContent = state.editMode ? "편집 완료" : "편집 모드";
  els.editToolbar.hidden = !state.editMode;
  els.addSongBtn.disabled = state.busy;
  els.resetGuideBtn.disabled = state.busy;

  els.newSongFormSlot.replaceChildren();
  if (state.editMode && state.addingSong) {
    const form = buildSongEditorForm({
      initialSong: null,
      submitLabel: "새 곡 저장",
      onCancel: () => {
        state.addingSong = false;
        renderEditToolbar();
      },
      onSubmit: async (payload) => {
        const existingIds = new Set((state.guide?.songs ?? []).map((s) => s.id));
        const newSong = {
          id: generateSongId(payload.titleJa, existingIds),
          ...payload,
        };
        const nextGuide = {
          ...state.guide,
          songs: normalizeSongsOrder([...(state.guide?.songs ?? []), newSong]),
        };
        await saveGuideToKv(nextGuide, "새 곡 추가 및 KV 저장됨", () => {
          state.addingSong = false;
        });
      },
    });
    els.newSongFormSlot.append(form);
  }
}

function rerenderSongCard(songId) {
  const song = (state.guide?.songs ?? []).find((s) => s.id === songId);
  if (!song) {
    renderSongList();
    return;
  }
  const existing = els.songList.querySelector(`[data-song-id="${CSS.escape(songId)}"]`);
  if (!existing) {
    renderSongList();
    return;
  }
  existing.replaceWith(createSongCard(song));
}

function createSongCard(song) {
  const isLearned = state.learnedIds.has(song.id);
  const hasCall = hasSongCall(song);
  const card = createEl("article", {
    className: `song-card${isLearned ? " is-learned" : ""}${hasCall ? "" : " is-no-call"}`,
    attrs: {
      "data-song-id": song.id,
      "data-tier": song.tier,
      "data-has-call": String(hasCall),
    },
  });

  const header = createEl("div", { className: "song-card-header" });
  const titleWrap = createEl("div", { className: "song-title-wrap" });
  const badges = createEl("div", { className: "song-badges" });
  badges.append(
    createEl("span", {
      className: `tier-badge tier-badge-${song.tier}`,
      text: TIER_META[song.tier]?.badgeLabel ?? song.tier,
    }),
  );
  if (!hasCall) {
    badges.append(
      createEl("span", {
        className: "no-call-badge",
        text: "콜 없음",
      }),
    );
  }

  const titleJa = createEl("h3", { className: "song-title-ja", text: song.titleJa });
  titleWrap.append(badges, titleJa);
  if (song.titleKo) {
    titleWrap.append(createEl("p", { className: "song-title-ko", text: song.titleKo }));
  }

  const learnedLabel = createEl("label", { className: "learned-toggle" });
  const checkbox = createEl("input", {
    type: "checkbox",
    attrs: {
      "aria-label": `${song.titleJa} 콜 익힘 체크`,
    },
  });
  checkbox.checked = isLearned;
  checkbox.addEventListener("change", () => {
    if (checkbox.checked) {
      state.learnedIds.add(song.id);
    } else {
      state.learnedIds.delete(song.id);
    }
    saveProgressToStorage();
    card.classList.toggle("is-learned", checkbox.checked);
    renderProgress();
    track("song_check", { song_id: song.id, tier: song.tier, checked: checkbox.checked });
  });
  learnedLabel.append(checkbox, createEl("span", { text: "익힘 완료" }));

  header.append(titleWrap, learnedLabel);
  card.append(header);

  const callBox = createEl("div", { className: `call-box${hasCall ? "" : " call-box-no-call"}` });
  if (hasCall) {
    callBox.append(createEl("span", { className: "call-box-label", text: "핵심 콜 요약" }));
    callBox.append(createEl("p", { className: "call-summary-text", text: song.callSummary }));
  } else {
    callBox.append(createEl("span", { className: "call-box-label", text: "콜 없음 안내" }));
    if (!song.callSummary) {
      callBox.append(createEl("p", { className: "call-summary-text", text: NO_CALL_DEFAULT_MESSAGE }));
    } else if (song.callSummary.includes("콜 없음")) {
      callBox.append(createEl("p", { className: "call-summary-text", text: song.callSummary }));
    } else {
      callBox.append(createEl("p", { className: "no-call-notice", text: NO_CALL_DEFAULT_MESSAGE }));
      callBox.append(createEl("p", { className: "call-summary-text", text: song.callSummary }));
    }
  }
  if (song.memo) {
    callBox.append(createEl("p", { className: "song-memo", text: song.memo }));
  }
  card.append(callBox);

  const linksRow = createEl("div", { className: "song-links-row" });
  const cheersUrl = buildCheersUrl(song.slug);
  if (cheersUrl) {
    const cheersLink = createEl("a", {
      className: "cheers-link",
      text: "yumemita-cheers.com 원문 전체 콜표 보기 ↗",
      attrs: {
        href: cheersUrl,
        target: "_blank",
        rel: "noopener noreferrer",
      },
    });
    linksRow.append(cheersLink);
  }
  card.append(linksRow);

  const videoPanel = createEl("div", { className: "video-panel" });
  const videos = Array.isArray(song.videos) ? song.videos : [];
  if (videos.length === 0) {
    videoPanel.append(
      createEl("p", {
        className: "no-video-note",
        text: "등록된 유튜브 영상이 없습니다. 우상단 '편집 모드'에서 라이브 또는 연습 영상을 추가할 수 있습니다.",
      }),
    );
  } else {
    const vState = getSongVideoState(song.id);
    if (vState.tabIndex >= videos.length) {
      vState.tabIndex = 0;
      vState.active = false;
      vState.startSeconds = null;
    }
    const activeVideo = videos[vState.tabIndex];

    const tabs = createEl("div", { className: "video-tabs", attrs: { role: "tablist" } });
    videos.forEach((vid, idx) => {
      const tabBtn = createEl("button", {
        className: `video-tab${idx === vState.tabIndex ? " active" : ""}`,
        type: "button",
        text: vid.label,
        attrs: {
          role: "tab",
          "aria-selected": String(idx === vState.tabIndex),
        },
      });
      tabBtn.addEventListener("click", () => {
        state.songVideoState.set(song.id, {
          tabIndex: idx,
          active: false,
          startSeconds: null,
          nonce: vState.nonce + 1,
        });
        rerenderSongCard(song.id);
      });
      tabs.append(tabBtn);
    });
    videoPanel.append(tabs);

    const stageWrap = createYouTubeStage({
      videoId: activeVideo.videoId,
      title: `${song.titleJa} (${activeVideo.label})`,
      playerState: vState,
      onPlay: () => {
        track("video_play", { song_id: song.id });
        state.songVideoState.set(song.id, {
          tabIndex: vState.tabIndex,
          active: true,
          startSeconds: null,
          nonce: vState.nonce + 1,
        });
        rerenderSongCard(song.id);
      },
    });

    const tsBar = createTimestampBar({
      videoId: activeVideo.videoId,
      timestamps: activeVideo.timestamps,
      activeStartSeconds: vState.startSeconds,
      isPlayerActive: vState.active,
      onSelectTimestamp: (sec) => {
        track("timestamp_jump", { song_id: song.id, seconds: sec });
        state.songVideoState.set(song.id, {
          tabIndex: vState.tabIndex,
          active: true,
          startSeconds: sec,
          nonce: vState.nonce + 1,
        });
        rerenderSongCard(song.id);
      },
    });

    videoPanel.append(stageWrap, tsBar);
  }
  card.append(videoPanel);

  if (state.editMode) {
    const tierSongs = (state.guide?.songs ?? []).filter((s) => s.tier === song.tier);
    const posInTier = tierSongs.findIndex((s) => s.id === song.id);
    const isFirstInTier = posInTier <= 0;
    const isLastInTier = posInTier === -1 || posInTier >= tierSongs.length - 1;

    const editControls = createEl("div", { className: "song-edit-controls" });
    const tierLabel = createEl("label", { text: "티어:" });
    const tierSelect = createEl("select", { attrs: { "data-busy-control": "true" } });
    for (const t of TIERS) {
      tierSelect.append(createEl("option", { text: t, attrs: { value: t } }));
    }
    tierSelect.value = song.tier;
    tierSelect.disabled = state.busy;
    tierSelect.addEventListener("change", async () => {
      const nextSongs = changeSongTier(state.guide.songs, song.id, tierSelect.value);
      const ok = await saveGuideToKv({ ...state.guide, songs: nextSongs }, "티어 변경 및 저장됨");
      if (!ok) {
        tierSelect.value = song.tier;
      }
    });
    tierLabel.append(tierSelect);

    const noCallLabel = createEl("label", { className: "edit-no-call-toggle" });
    const noCallToggle = createEl("input", {
      type: "checkbox",
      attrs: {
        "data-busy-control": "true",
        "aria-label": `${song.titleJa} 콜 없음 설정`,
      },
    });
    noCallToggle.checked = !hasCall;
    noCallToggle.disabled = state.busy;
    noCallToggle.addEventListener("change", async () => {
      const nextHasCall = !noCallToggle.checked;
      const nextSongs = state.guide.songs.map((s) =>
        s.id === song.id ? { ...s, hasCall: nextHasCall } : s,
      );
      const ok = await saveGuideToKv(
        { ...state.guide, songs: nextSongs },
        nextHasCall ? "콜 있음으로 변경 및 저장됨" : "콜 없음으로 변경 및 저장됨",
      );
      if (!ok) {
        noCallToggle.checked = !hasCall;
      }
    });
    noCallLabel.append(noCallToggle, createEl("span", { text: "콜 없음" }));

    const upBtn = createEl("button", {
      className: "btn btn-ghost btn-sm",
      type: "button",
      text: "↑ 위로",
      attrs: {
        "data-busy-control": "true",
        "data-boundary-disabled": String(isFirstInTier),
      },
    });
    upBtn.disabled = state.busy || isFirstInTier;
    upBtn.addEventListener("click", () => {
      const nextSongs = moveSongInTier(state.guide.songs, song.id, -1);
      if (nextSongs.every((s, idx) => s.id === state.guide.songs[idx]?.id)) return;
      void saveGuideToKv({ ...state.guide, songs: nextSongs }, "순서 이동 저장됨");
    });

    const downBtn = createEl("button", {
      className: "btn btn-ghost btn-sm",
      type: "button",
      text: "↓ 아래로",
      attrs: {
        "data-busy-control": "true",
        "data-boundary-disabled": String(isLastInTier),
      },
    });
    downBtn.disabled = state.busy || isLastInTier;
    downBtn.addEventListener("click", () => {
      const nextSongs = moveSongInTier(state.guide.songs, song.id, 1);
      if (nextSongs.every((s, idx) => s.id === state.guide.songs[idx]?.id)) return;
      void saveGuideToKv({ ...state.guide, songs: nextSongs }, "순서 이동 저장됨");
    });

    const isEditing = state.editingSongId === song.id;
    const editBtn = createEl("button", {
      className: "btn btn-secondary btn-sm",
      type: "button",
      text: isEditing ? "편집 닫기" : "수정",
      attrs: { "data-busy-control": "true" },
    });
    editBtn.disabled = state.busy;
    editBtn.addEventListener("click", () => {
      state.editingSongId = isEditing ? null : song.id;
      rerenderSongCard(song.id);
    });

    const delBtn = createEl("button", {
      className: "btn btn-danger-outline btn-sm",
      type: "button",
      text: "삭제",
      attrs: { "data-busy-control": "true" },
    });
    delBtn.disabled = state.busy;
    delBtn.addEventListener("click", () => {
      if (!window.confirm(`'${song.titleJa}' 곡을 가이드에서 삭제할까요?`)) return;
      const nextSongs = state.guide.songs.filter((s) => s.id !== song.id);
      void saveGuideToKv({ ...state.guide, songs: nextSongs }, "곡 삭제 및 저장됨", () => {
        if (state.editingSongId === song.id) state.editingSongId = null;
      });
    });

    editControls.append(tierLabel, noCallLabel, upBtn, downBtn, editBtn, delBtn);
    card.append(editControls);

    if (isEditing) {
      const form = buildSongEditorForm({
        initialSong: song,
        submitLabel: "수정 내용 저장",
        onCancel: () => {
          state.editingSongId = null;
          rerenderSongCard(song.id);
        },
        onSubmit: async (payload) => {
          const replaced = state.guide.songs.map((s) =>
            s.id === song.id ? { ...s, ...payload } : s,
          );
          const nextGuide = {
            ...state.guide,
            songs: normalizeSongsOrder(replaced),
          };
          await saveGuideToKv(nextGuide, `'${payload.titleJa}' 저장됨`, () => {
            state.editingSongId = null;
          });
        },
      });
      card.append(form);
    }
  }

  return card;
}

function renderSongList() {
  const songs = state.guide?.songs ?? [];
  const filtered = filterSongs(songs, {
    tier: state.activeTier,
    query: state.searchQuery,
  });

  els.songList.replaceChildren();

  if (filtered.length === 0) {
    const empty = createEl("div", { className: "empty-state" });
    empty.append(
      createEl("p", { text: "조건에 맞는 곡이 없습니다. 검색어 또는 티어 필터를 조정해 보세요." }),
    );
    els.songList.append(empty);
    return;
  }

  let currentTier = null;
  for (const song of filtered) {
    if (song.tier !== currentTier) {
      currentTier = song.tier;
      const meta = TIER_META[currentTier];
      if (meta) {
        const groupHeader = createEl("div", { className: "tier-group-header" });
        groupHeader.append(
          createEl("h2", { className: "tier-group-title", text: meta.badgeLabel }),
          createEl("p", { className: "tier-group-desc", text: meta.description }),
        );
        els.songList.append(groupHeader);
      }
    }
    els.songList.append(createSongCard(song));
  }
}

function renderAll() {
  renderMembers();
  renderCommonVideo();
  renderProgress();
  renderControls();
  renderEditToolbar();
  renderSongList();
}

function bindEvents() {
  els.editModeBtn.addEventListener("click", () => {
    state.editMode = !state.editMode;
    if (!state.editMode) {
      state.editingSongId = null;
      state.addingSong = false;
    }
    renderEditToolbar();
    renderSongList();
  });

  els.commonVideoToggle.addEventListener("click", () => {
    state.commonVideoExpanded = !state.commonVideoExpanded;
    renderCommonVideo();
  });

  els.resetProgressBtn.addEventListener("click", () => {
    if (state.learnedIds.size === 0) return;
    if (!window.confirm("브라우저에 저장된 익힘 체크를 모두 초기화할까요?")) return;
    state.learnedIds.clear();
    saveProgressToStorage();
    renderProgress();
    renderSongList();
  });

  els.tierTabs.addEventListener("click", (e) => {
    const btn = e.target.closest(".tier-tab");
    if (!btn) return;
    const tier = btn.getAttribute("data-tier") || "ALL";
    if (tier !== state.activeTier) {
      track("tier_filter", { tier });
    }
    state.activeTier = tier;
    renderControls();
    renderSongList();
  });

  els.searchInput.addEventListener("input", () => {
    state.searchQuery = els.searchInput.value;
    renderControls();
    renderSongList();
  });

  els.clearSearchBtn.addEventListener("click", () => {
    state.searchQuery = "";
    els.searchInput.value = "";
    renderControls();
    renderSongList();
    els.searchInput.focus();
  });

  els.addSongBtn.addEventListener("click", () => {
    state.addingSong = !state.addingSong;
    renderEditToolbar();
  });

  els.resetGuideBtn.addEventListener("click", () => {
    void resetGuideToDefault();
  });
}

async function init() {
  state.learnedIds = loadProgressFromStorage();
  bindEvents();
  setStatus("가이드 불러오는 중...");

  const defaultRes = await fetch(DEFAULT_SONGS_URL);
  if (!defaultRes.ok) {
    throw new Error(`Failed to load default-songs.json: HTTP ${defaultRes.status}`);
  }
  const defaultRaw = await defaultRes.json();
  state.defaultGuide = defaultRaw;
  state.guide = cloneData(defaultRaw);
  state.source = "default";

  try {
    const kvRes = await fetch(KV_URL, { cache: "no-store" });
    if (kvRes.status === 404) {
      setStatus("기본 가이드 사용 중", "ok");
    } else if (kvRes.ok) {
      const kvPayload = await kvRes.json();
      const normalized = normalizeGuideData(kvPayload.value, state.defaultGuide);
      if (normalized) {
        state.guide = normalized;
        state.source = "kv";
        setStatus("커스텀 가이드 동기화됨", "ok");
      } else {
        setStatus("기본 가이드 사용 중", "warn");
      }
    } else {
      throw new Error(`KV HTTP ${kvRes.status}`);
    }
  } catch (err) {
    console.warn("[yumemita-call] KV load fallback to default:", err);
    state.source = "offline";
    setStatus("기본 가이드 (오프라인 모드)", "warn");
  }

  renderAll();
}

void init().catch((err) => {
  console.error("[yumemita-call] initialization failed:", err);
  setStatus("가이드 로드 실패", "error");
});
