(() => {
  "use strict";

  const SUMMARY_URL = "/api/apps/n2c-ads/summary";
  const REFRESH_URL = "/api/apps/n2c-ads/refresh";
  const STORAGE_CHART_TAB = "app:n2c-ads:chart-tab";
  const STORAGE_AUTH_RELOAD_TS = "app:n2c-ads:auth-reload-ts";
  const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

  const COUNTRY_LABELS = {
    US: "미국",
    CA: "캐나다",
    GB: "영국",
    AU: "호주",
    KR: "한국",
    JP: "일본",
    DE: "독일",
    FR: "프랑스",
    SG: "싱가포르",
    TW: "대만",
  };

  const state = {
    summary: null,
    chartTab: loadChartTab(),
    refreshing: false,
    cooldownSec: 0,
    cooldownTimerId: null,
    refreshStatus: null, // { type: "ok" | "warn" | "err", message: string } | null
    fetchError: null, // string | null
    unauthorized: false,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function loadChartTab() {
    try {
      const saved = window.localStorage.getItem(STORAGE_CHART_TAB);
      return saved === "daily" ? "daily" : "hourly";
    } catch {
      return "hourly";
    }
  }

  function saveChartTab(tab) {
    try {
      window.localStorage.setItem(STORAGE_CHART_TAB, tab);
    } catch {
      // Ignore storage errors in restricted environments
    }
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function toFiniteNumber(value) {
    if (typeof value === "number") {
      return Number.isFinite(value) ? value : null;
    }
    if (typeof value === "string" && value.trim() !== "") {
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }

  function formatInt(value) {
    const n = toFiniteNumber(value);
    if (n === null) return "-";
    return Math.round(n).toLocaleString("ko-KR");
  }

  function formatDecimal(value, maxDigits = 2) {
    const n = toFiniteNumber(value);
    if (n === null) return "-";
    return n.toLocaleString("ko-KR", {
      minimumFractionDigits: 0,
      maximumFractionDigits: maxDigits,
    });
  }

  function formatKrw(value, allowDecimals = false) {
    const n = toFiniteNumber(value);
    if (n === null) return "-";
    if (allowDecimals) {
      const rounded = Math.round(n * 10) / 10;
      const hasFraction = Math.abs(rounded % 1) > 0.001;
      return (
        "₩" +
        rounded.toLocaleString("ko-KR", {
          minimumFractionDigits: hasFraction ? 1 : 0,
          maximumFractionDigits: 1,
        })
      );
    }
    return "₩" + Math.round(n).toLocaleString("ko-KR");
  }

  function formatPct(value, digits = 2) {
    const n = toFiniteNumber(value);
    if (n === null) return "-";
    return `${n.toFixed(digits)}%`;
  }

  function formatDurationSec(value) {
    const n = toFiniteNumber(value);
    if (n === null) return "-";
    const totalSec = Math.max(0, Math.round(n));
    if (totalSec < 60) return `${totalSec}초`;
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return secs > 0 ? `${mins}분 ${secs}초` : `${mins}분`;
  }

  function getKstDateParts(isoString) {
    if (!isoString) return null;
    const ms = Date.parse(isoString);
    if (!Number.isFinite(ms)) return null;
    const kst = new Date(ms + KST_OFFSET_MS);
    return {
      ms,
      year: String(kst.getUTCFullYear()).padStart(4, "0"),
      month: String(kst.getUTCMonth() + 1).padStart(2, "0"),
      day: String(kst.getUTCDate()).padStart(2, "0"),
      hour: String(kst.getUTCHours()).padStart(2, "0"),
      minute: String(kst.getUTCMinutes()).padStart(2, "0"),
    };
  }

  function formatKstDateTime(isoString, emptyLabel = "수집 전") {
    const p = getKstDateParts(isoString);
    if (!p) return emptyLabel;
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} KST`;
  }

  function formatKstShort(isoString) {
    const p = getKstDateParts(isoString);
    if (!p) return "-";
    return `${p.month}-${p.day} ${p.hour}:${p.minute}`;
  }

  function formatRemainingUntil(endIso) {
    if (!endIso) return null;
    const endMs = Date.parse(endIso);
    if (!Number.isFinite(endMs)) return null;
    const diffMs = endMs - Date.now();
    if (diffMs <= 0) return "종료됨";
    const totalMinutes = Math.floor(diffMs / 60_000);
    const days = Math.floor(totalMinutes / (60 * 24));
    const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
    const mins = totalMinutes % 60;
    if (days > 0) {
      return `D-${days} · ${days}일 ${hours}시간 남음`;
    }
    if (hours > 0) {
      return `${hours}시간 ${mins}분 남음`;
    }
    return `${Math.max(1, mins)}분 남음`;
  }

  function formatHourKeyLabel(hourKey) {
    const m = /^\d{4}-(\d{2}-\d{2})T(\d{2})$/.exec(String(hourKey ?? ""));
    if (!m) return String(hourKey ?? "");
    return `${m[1]} ${m[2]}:00`;
  }

  function formatDayLabel(dateStr) {
    const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(dateStr ?? ""));
    if (!m) return String(dateStr ?? "");
    return `${Number(m[1])}/${Number(m[2])}`;
  }

  function setCooldown(seconds) {
    if (state.cooldownTimerId !== null) {
      window.clearInterval(state.cooldownTimerId);
      state.cooldownTimerId = null;
    }
    state.cooldownSec = Math.max(0, Math.ceil(Number(seconds) || 0));
    updateRefreshButton();

    if (state.cooldownSec > 0) {
      state.cooldownTimerId = window.setInterval(() => {
        state.cooldownSec = Math.max(0, state.cooldownSec - 1);
        updateRefreshButton();
        if (state.cooldownSec <= 0 && state.cooldownTimerId !== null) {
          window.clearInterval(state.cooldownTimerId);
          state.cooldownTimerId = null;
        }
      }, 1000);
    }
  }

  function updateRefreshButton() {
    const btn = $("refresh-btn");
    const statusEl = $("refresh-status");
    if (!btn || !statusEl) return;

    const labelEl = btn.querySelector(".btn-label");
    const metaConfigured = state.summary ? state.summary.meta?.configured !== false : true;

    btn.classList.toggle("is-loading", state.refreshing);
    if (state.refreshing) {
      btn.disabled = true;
      if (labelEl) labelEl.textContent = "Meta 새로고침 중...";
    } else if (!metaConfigured) {
      btn.disabled = true;
      if (labelEl) labelEl.textContent = "Meta 미설정";
    } else if (state.cooldownSec > 0) {
      btn.disabled = true;
      if (labelEl) labelEl.textContent = `쿨다운 (${state.cooldownSec}초)`;
    } else {
      btn.disabled = false;
      if (labelEl) labelEl.textContent = "Meta 새로고침";
    }

    statusEl.className = "refresh-status";
    if (state.refreshStatus) {
      statusEl.classList.add(
        state.refreshStatus.type === "ok"
          ? "is-ok"
          : state.refreshStatus.type === "warn"
            ? "is-warn"
            : "is-err",
      );
      statusEl.textContent = state.refreshStatus.message;
    } else {
      statusEl.textContent = "";
    }
  }

  function handleUnauthorized() {
    state.unauthorized = true;
    state.refreshStatus = {
      type: "warn",
      message: "세션이 만료되어 321 SSO 로그인이 필요합니다.",
    };
    renderAlerts();
    updateRefreshButton();

    // Prevent reload loops if auth service immediately returns 401 on page reload
    let shouldReload = true;
    try {
      const prevTs = Number(window.sessionStorage.getItem(STORAGE_AUTH_RELOAD_TS) || "0");
      if (Number.isFinite(prevTs) && Date.now() - prevTs < 5000) {
        shouldReload = false;
      } else {
        window.sessionStorage.setItem(STORAGE_AUTH_RELOAD_TS, String(Date.now()));
      }
    } catch {
      // Ignore sessionStorage errors
    }

    if (shouldReload) {
      window.setTimeout(() => {
        window.location.reload();
      }, 800);
    }
  }

  function renderHeaderMeta() {
    const metaEl = $("meta-collected-at");
    const clarityEl = $("clarity-collected-at");
    const chipEl = $("account-chip");
    const s = state.summary;

    if (metaEl) {
      metaEl.textContent = s ? formatKstDateTime(s.meta?.lastCollectedAt) : "-";
    }
    if (clarityEl) {
      clarityEl.textContent = s ? formatKstDateTime(s.clarity?.lastCollectedAt) : "-";
    }
    if (chipEl) {
      const accountId = s?.meta?.adAccountId;
      if (accountId) {
        chipEl.textContent = accountId;
        chipEl.hidden = false;
      } else {
        chipEl.hidden = true;
      }
    }
  }

  function renderAlerts() {
    const container = $("alerts-container");
    if (!container) return;

    const alerts = [];
    const s = state.summary;

    if (state.unauthorized) {
      alerts.push({
        kind: "warn",
        title: "세션 만료 (401)",
        message: "321 SSO 세션이 만료되었습니다. 로그인 페이지로 이동해 다시 인증해 주세요.",
        actionLabel: "로그인 페이지로 이동",
        actionId: "auth-reload-btn",
      });
    }

    if (state.fetchError) {
      alerts.push({
        kind: "error",
        title: "데이터 조회 오류",
        message: `${state.fetchError}${s ? " (마지막으로 불러온 캐시 데이터를 표시 중입니다.)" : ""}`,
      });
    }

    if (s) {
      const metaConfigured = Boolean(s.meta?.configured);
      const clarityConfigured = Boolean(s.clarity?.configured);

      if (!metaConfigured && !clarityConfigured) {
        alerts.push({
          kind: "warn",
          title: "수집기 미설정",
          message:
            "Meta(N2C_META_ACCESS_TOKEN, N2C_META_AD_ACCOUNT_ID)와 Clarity(N2C_CLARITY_TOKEN) 환경변수가 설정되지 않았습니다.",
        });
      } else {
        if (!metaConfigured) {
          alerts.push({
            kind: "warn",
            title: "Meta API 미설정",
            message: "N2C_META_ACCESS_TOKEN 또는 N2C_META_AD_ACCOUNT_ID가 설정되지 않았습니다.",
          });
        }
        if (!clarityConfigured) {
          alerts.push({
            kind: "warn",
            title: "MS Clarity 미설정",
            message: "N2C_CLARITY_TOKEN이 설정되지 않아 유입 분석 데이터를 수집하지 않습니다.",
          });
        }
      }

      if (s.meta?.lastError) {
        const hasCache = Boolean(s.meta.snapshot);
        alerts.push({
          kind: "error",
          title: "Meta 수집 오류",
          message: `${s.meta.lastError}${hasCache ? " · 기존 캐시 스냅샷을 유지해 표시합니다." : ""}`,
        });
      }

      if (s.clarity?.quota?.rateLimited) {
        const nextSlot = formatKstDateTime(s.clarity.quota.nextSlotAt, "다음 3시간 슬롯");
        const hasCache = Boolean(s.clarity.snapshot);
        alerts.push({
          kind: "warn",
          title: "Clarity 일시 제한 (HTTP 429)",
          message: `Clarity API가 429를 반환해 재시도를 중단했습니다. 다음 예정 슬롯: ${nextSlot}${hasCache ? " · 기존 캐시 데이터를 표시 중입니다." : ""}`,
        });
      } else if (s.clarity?.lastError) {
        const nextSlot = formatKstDateTime(s.clarity.quota?.nextSlotAt, "다음 3시간 슬롯");
        const hasCache = Boolean(s.clarity.snapshot);
        alerts.push({
          kind: "error",
          title: "Clarity 수집 오류",
          message: `${s.clarity.lastError} · 다음 예정 슬롯: ${nextSlot}${hasCache ? " · 기존 캐시 데이터를 유지해 표시합니다." : ""}`,
        });
      }

      if (
        clarityConfigured &&
        !s.clarity?.quota?.rateLimited &&
        s.clarity?.quota?.remaining === 0
      ) {
        alerts.push({
          kind: "info",
          title: "Clarity 일일 할당량 소진",
          message: `오늘 Clarity 호출 한도(${s.clarity.quota.count} / ${s.clarity.quota.limit})에 도달해 추가 호출이 자동 차단됩니다.`,
        });
      }
    }

    container.innerHTML = alerts
      .map(
        (a) => `<div class="alert alert-${a.kind}" role="status">
          <div class="alert-body">
            <span class="alert-title">${escapeHtml(a.title)}</span>
            <span class="alert-msg">${escapeHtml(a.message)}</span>
          </div>
          ${a.actionLabel ? `<button type="button" class="alert-btn" id="${escapeHtml(a.actionId)}">${escapeHtml(a.actionLabel)}</button>` : ""}
        </div>`,
      )
      .join("");

    const reloadBtn = $("auth-reload-btn");
    if (reloadBtn) {
      reloadBtn.addEventListener("click", () => {
        window.location.reload();
      });
    }
  }

  function renderKpis() {
    const el = $("kpi-section");
    if (!el) return;
    const s = state.summary;
    if (!s) {
      el.innerHTML = `<div class="empty-box">표시할 요약 데이터가 없습니다.</div>`;
      return;
    }

    const meta = s.meta?.snapshot;
    const totals = meta?.totals;
    const budget = meta?.budget;
    const quota = s.clarity?.quota;

    const spentRatio = toFiniteNumber(budget?.spentRatioPct);
    const clampedPct = spentRatio === null ? 0 : Math.min(100, Math.max(0, spentRatio));
    const fillClass =
      spentRatio !== null && spentRatio >= 90
        ? "is-danger"
        : spentRatio !== null && spentRatio >= 70
          ? "is-warn"
          : "";

    const endTimeKst = budget?.endTime ? formatKstDateTime(budget.endTime, "미설정") : "종료일 미설정";
    const remainingText = budget?.endTime ? formatRemainingUntil(budget.endTime) : null;

    const quotaUsed = quota ? `${formatInt(quota.count)} / ${formatInt(quota.limit)}` : "-";
    const nextSlotKst = quota?.nextSlotAt ? formatKstShort(quota.nextSlotAt) + " KST" : "-";

    const lifetimeBudget = toFiniteNumber(budget?.lifetimeBudget);
    const budgetRemaining = toFiniteNumber(budget?.budgetRemaining);
    const budgetProgressHtml =
      lifetimeBudget !== null
        ? `<div class="progress-wrap">
            <div class="progress-head">
              <span>예산 소진율 ${spentRatio !== null ? formatPct(spentRatio, 1) : "-"}</span>
              <span class="num">잔여 ${formatKrw(budgetRemaining)} / 총 ${formatKrw(lifetimeBudget)}</span>
            </div>
            <div class="progress-track" aria-label="예산 소진율">
              <div class="progress-fill ${fillClass}" style="width:${clampedPct}%"></div>
            </div>
          </div>`
        : `<div class="kpi-sub"><span>총 예산 정보 없음</span></div>`;

    el.innerHTML = `
      <div class="section-header">
        <h2 class="section-title">핵심 KPI 요약</h2>
        <div class="section-meta">
          <span class="badge badge-neutral">Meta 최대 기간 누적 · KRW</span>
        </div>
      </div>
      <div class="kpi-grid">
        <article class="kpi-card">
          <div class="kpi-label">총 지출 · 예산 소진</div>
          <div class="kpi-value num">${totals ? formatKrw(totals.spend) : "-"}</div>
          ${budgetProgressHtml}
          <div class="kpi-sub">
            <span>종료: <strong class="num">${escapeHtml(endTimeKst)}</strong></span>
            ${remainingText ? `<span>(${escapeHtml(remainingText)})</span>` : ""}
          </div>
        </article>

        <article class="kpi-card">
          <div class="kpi-label">노출 수 · 도달 · 빈도</div>
          <div class="kpi-value num">${totals ? formatInt(totals.impressions) : "-"}</div>
          <div class="kpi-sub">
            <span>도달 <strong class="num">${totals ? formatInt(totals.reach) : "-"}</strong></span>
            <span>빈도 <strong class="num">${totals ? formatDecimal(totals.frequency, 2) : "-"}</strong></span>
          </div>
        </article>

        <article class="kpi-card">
          <div class="kpi-label">링크 클릭 (Inline)</div>
          <div class="kpi-value num">${totals ? formatInt(totals.inlineLinkClicks) : "-"}</div>
          <div class="kpi-sub">
            <span>전체 클릭 <strong class="num">${totals ? formatInt(totals.clicks) : "-"}</strong></span>
          </div>
        </article>

        <article class="kpi-card">
          <div class="kpi-label">CPC (링크 클릭당 비용)</div>
          <div class="kpi-value num">${totals ? formatKrw(totals.costPerInlineLinkClick, true) : "-"}</div>
          <div class="kpi-sub">
            <span>지출 ÷ 링크 클릭 기준</span>
          </div>
        </article>

        <article class="kpi-card">
          <div class="kpi-label">링크 CTR · CPM</div>
          <div class="kpi-value num">${totals ? formatPct(totals.inlineLinkClickCtr, 2) : "-"}</div>
          <div class="kpi-sub">
            <span>전체 CTR <strong class="num">${totals ? formatPct(totals.ctr, 2) : "-"}</strong></span>
            <span>CPM <strong class="num">${totals ? formatKrw(totals.cpm) : "-"}</strong></span>
          </div>
        </article>

        <article class="kpi-card">
          <div class="kpi-label">Clarity 일일 호출량 · 수집 시각</div>
          <div class="kpi-value num">${escapeHtml(quotaUsed)}</div>
          <div class="kpi-sub">
            <span>다음 슬롯 <strong class="num">${escapeHtml(nextSlotKst)}</strong></span>
            <span>잔여 <strong class="num">${quota ? formatInt(quota.remaining) : "-"}회</strong></span>
          </div>
          <div class="kpi-sub">
            <span>최근 수집 <strong class="num">${escapeHtml(formatKstDateTime(s.lastCollectedAt))}</strong></span>
          </div>
        </article>
      </div>
    `;
  }

  function statusBadgeHtml(status) {
    if (!status) {
      return `<span class="badge badge-neutral">UNKNOWN</span>`;
    }
    const upper = String(status).toUpperCase();
    if (upper === "ACTIVE") {
      return `<span class="badge badge-active">ACTIVE</span>`;
    }
    if (upper === "PAUSED" || upper === "CAMPAIGN_PAUSED" || upper === "ADSET_PAUSED") {
      return `<span class="badge badge-paused">${escapeHtml(upper)}</span>`;
    }
    return `<span class="badge badge-neutral">${escapeHtml(upper)}</span>`;
  }

  function renderMetaTables() {
    const el = $("meta-tables-section");
    if (!el) return;
    const snap = state.summary?.meta?.snapshot;

    if (!snap) {
      el.innerHTML = `
        <div class="section-header">
          <h2 class="section-title">Meta 성과 분석</h2>
        </div>
        <div class="empty-box">아직 수집된 Meta 광고 스냅샷이 없습니다.</div>
      `;
      return;
    }

    const ads = Array.isArray(snap.ads) ? snap.ads : [];
    const placements = Array.isArray(snap.placements) ? snap.placements : [];
    const countries = (Array.isArray(snap.countries) ? [...snap.countries] : []).sort((a, b) => {
      if ((b.spend || 0) !== (a.spend || 0)) return (b.spend || 0) - (a.spend || 0);
      return (b.impressions || 0) - (a.impressions || 0);
    });

    const adsRowsHtml =
      ads.length === 0
        ? `<tr><td colspan="9" style="text-align:center;color:var(--muted)">광고 데이터가 없습니다.</td></tr>`
        : ads
            .map((ad) => {
              const subParts = [ad.campaignName, ad.adsetName].filter(Boolean);
              const subLine = subParts.length
                ? `<span class="cell-secondary">${escapeHtml(subParts.join(" · "))}</span>`
                : "";
              return `<tr>
                <td>
                  <div class="cell-stack">
                    <span class="cell-primary">${escapeHtml(ad.adName || ad.adId || "(이름 없음)")}</span>
                    ${subLine}
                  </div>
                </td>
                <td style="text-align:left">${statusBadgeHtml(ad.effectiveStatus)}</td>
                <td class="num">${formatInt(ad.impressions)}</td>
                <td class="num">${formatInt(ad.reach)}</td>
                <td class="num">${formatInt(ad.inlineLinkClicks)}</td>
                <td class="num">${formatPct(ad.inlineLinkClickCtr, 2)}</td>
                <td class="num">${formatKrw(ad.costPerInlineLinkClick, true)}</td>
                <td class="num"><strong>${formatKrw(ad.spend)}</strong></td>
                <td class="num">${formatKrw(ad.cpm)}</td>
              </tr>`;
            })
            .join("");

    const audienceRows = placements.filter((p) =>
      String(p.publisherPlatform || "").toLowerCase().includes("audience_network"),
    );
    const audienceSpend = audienceRows.reduce((sum, p) => sum + (Number(p.spend) || 0), 0);
    const audienceNoticeHtml =
      audienceRows.length > 0
        ? `<div class="card-notice">⚠️ <strong>Audience Network</strong> 노출이 감지되었습니다 (${audienceRows.length}개 지면 · 총 지출 <strong class="num">${formatKrw(audienceSpend)}</strong>). 저품질 클릭/오클릭 유입 여부를 점검하세요.</div>`
        : "";

    const placementRowsHtml =
      placements.length === 0
        ? `<tr><td colspan="9" style="text-align:center;color:var(--muted)">지면 데이터가 없습니다.</td></tr>`
        : placements
            .map((p) => {
              const isAudienceNetwork = String(p.publisherPlatform || "")
                .toLowerCase()
                .includes("audience_network");
              const rowClass = isAudienceNetwork ? ' class="row-warning"' : "";
              const warnBadge = isAudienceNetwork
                ? `<span class="badge badge-warn">⚠️ Audience Network 주의</span>`
                : "";
              return `<tr${rowClass}>
                <td>
                  <span class="cell-inline">
                    <span class="cell-primary">${escapeHtml(p.publisherPlatform)}</span>
                    ${warnBadge}
                  </span>
                </td>
                <td style="text-align:left">${escapeHtml(p.platformPosition)}</td>
                <td class="num">${formatInt(p.impressions)}</td>
                <td class="num">${formatInt(p.reach)}</td>
                <td class="num">${formatInt(p.inlineLinkClicks)}</td>
                <td class="num">${formatPct(p.inlineLinkClickCtr, 2)}</td>
                <td class="num">${formatKrw(p.costPerInlineLinkClick, true)}</td>
                <td class="num"><strong>${formatKrw(p.spend)}</strong></td>
                <td class="num">${formatKrw(p.cpm)}</td>
              </tr>`;
            })
            .join("");

    const totalCountrySpend = countries.reduce((sum, c) => sum + (Number(c.spend) || 0), 0);
    const countryRowsHtml =
      countries.length === 0
        ? `<tr><td colspan="7" style="text-align:center;color:var(--muted)">국가 데이터가 없습니다.</td></tr>`
        : countries
            .map((c) => {
              const code = String(c.country || "").toUpperCase();
              const label = COUNTRY_LABELS[code] ? `${code} (${COUNTRY_LABELS[code]})` : code;
              const sharePct =
                totalCountrySpend > 0 ? ((Number(c.spend) || 0) / totalCountrySpend) * 100 : null;
              return `<tr>
                <td><span class="cell-primary">${escapeHtml(label)}</span></td>
                <td class="num">${formatInt(c.impressions)}</td>
                <td class="num">${formatInt(c.inlineLinkClicks)}</td>
                <td class="num">${formatPct(c.inlineLinkClickCtr, 2)}</td>
                <td class="num">${formatKrw(c.costPerInlineLinkClick, true)}</td>
                <td class="num"><strong>${formatKrw(c.spend)}</strong></td>
                <td class="num">${sharePct !== null ? formatPct(sharePct, 1) : "-"}</td>
              </tr>`;
            })
            .join("");

    el.innerHTML = `
      <div class="section-header">
        <h2 class="section-title">Meta 성과 분석</h2>
        <div class="section-meta">
          <span class="badge badge-neutral">기준 시각: ${escapeHtml(formatKstDateTime(snap.collectedAt))}</span>
        </div>
      </div>

      <div class="panel-grid">
        <div class="card">
          <div class="card-head">
            <h3 class="card-title">광고별 성과</h3>
            <span class="card-subtitle">${ads.length}개 광고 · 지출 순</span>
          </div>
          <div class="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>광고명</th>
                  <th style="text-align:left">상태</th>
                  <th>노출</th>
                  <th>도달</th>
                  <th>링크 클릭</th>
                  <th>링크 CTR</th>
                  <th>CPC</th>
                  <th>지출</th>
                  <th>CPM</th>
                </tr>
              </thead>
              <tbody>${adsRowsHtml}</tbody>
            </table>
          </div>
        </div>

        <div class="panel-split">
          <div class="card">
            <div class="card-head">
              <h3 class="card-title">지면별 성과 (Placement)</h3>
              <span class="card-subtitle">${placements.length}개 지면</span>
            </div>
            ${audienceNoticeHtml}
            <div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>플랫폼</th>
                    <th style="text-align:left">위치</th>
                    <th>노출</th>
                    <th>도달</th>
                    <th>링크 클릭</th>
                    <th>링크 CTR</th>
                    <th>CPC</th>
                    <th>지출</th>
                    <th>CPM</th>
                  </tr>
                </thead>
                <tbody>${placementRowsHtml}</tbody>
              </table>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <h3 class="card-title">국가별 성과</h3>
              <span class="card-subtitle">${countries.length}개 국가 · 지출/노출 순</span>
            </div>
            <div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>국가</th>
                    <th>노출</th>
                    <th>링크 클릭</th>
                    <th>링크 CTR</th>
                    <th>CPC</th>
                    <th>지출</th>
                    <th>비중</th>
                  </tr>
                </thead>
                <tbody>${countryRowsHtml}</tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  let activeChartCleanup = [];

  function mountSvgLineChart(containerEl, series) {
    const svg = containerEl.querySelector("svg");
    const tip = containerEl.querySelector(".chart-tooltip");
    if (!svg || !tip) return;

    const { points, colorVar, valueFormatter, emptyText } = series;

    if (!points || points.length === 0) {
      containerEl.innerHTML = `<div class="empty-box" style="height:100%;display:flex;align-items:center;justify-content:center">${escapeHtml(emptyText)}</div>`;
      return;
    }

    const draw = () => {
      const width = containerEl.clientWidth;
      const height = 210;
      if (width <= 0) return;

      const pad = { l: 56, r: 16, t: 16, b: 28 };
      const innerW = Math.max(40, width - pad.l - pad.r);
      const innerH = Math.max(40, height - pad.t - pad.b);

      const rawMax = Math.max(...points.map((p) => p.value), 0);
      const maxVal = rawMax > 0 ? rawMax * 1.1 : 1;

      const xAt = (idx) =>
        points.length === 1
          ? pad.l + innerW / 2
          : pad.l + (idx / (points.length - 1)) * innerW;
      const yAt = (val) => pad.t + (1 - Math.max(0, val) / maxVal) * innerH;

      const tickRatios = [0, 0.25, 0.5, 0.75, 1];
      let svgMarkup = "";

      for (const ratio of tickRatios) {
        const val = maxVal * ratio;
        const y = yAt(val);
        svgMarkup += `<line x1="${pad.l}" x2="${width - pad.r}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-dasharray="${ratio === 0 ? "" : "3 3"}" />`;
        svgMarkup += `<text x="${pad.l - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--muted)" class="num">${escapeHtml(valueFormatter(val))}</text>`;
      }

      const coords = points.map((p, i) => [xAt(i), yAt(p.value)]);

      if (coords.length > 1) {
        const linePath = coords.map((c) => `${c[0].toFixed(1)},${c[1].toFixed(1)}`).join(" L ");
        const baseY = yAt(0).toFixed(1);
        const areaPath = `M ${coords[0][0].toFixed(1)},${baseY} L ${linePath} L ${coords[coords.length - 1][0].toFixed(1)},${baseY} Z`;
        svgMarkup += `<path d="${areaPath}" fill="${colorVar}" fill-opacity="0.12" />`;
        svgMarkup += `<path d="M ${linePath}" fill="none" stroke="${colorVar}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />`;
      }

      const maxXLabels = width < 420 ? 4 : 7;
      const labelStep = Math.max(1, Math.ceil(points.length / maxXLabels));

      coords.forEach(([cx, cy], idx) => {
        svgMarkup += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4" fill="${colorVar}" stroke="var(--surface)" stroke-width="1.5" />`;
        if (idx === 0 || idx === points.length - 1 || idx % labelStep === 0) {
          svgMarkup += `<text x="${cx.toFixed(1)}" y="${height - 6}" text-anchor="middle" font-size="10" fill="var(--muted)" class="num">${escapeHtml(points[idx].shortLabel)}</text>`;
        }
      });

      svgMarkup += `<line class="guide-line" x1="0" x2="0" y1="${pad.t}" y2="${height - pad.b}" stroke="var(--border-strong)" stroke-dasharray="3 3" visibility="hidden" />`;
      svgMarkup += `<circle class="focus-dot" cx="0" cy="0" r="6" fill="${colorVar}" stroke="var(--surface)" stroke-width="2" visibility="hidden" />`;

      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      svg.innerHTML = svgMarkup;

      const guideLine = svg.querySelector(".guide-line");
      const focusDot = svg.querySelector(".focus-dot");

      const showPointAtClientX = (clientX) => {
        const rect = svg.getBoundingClientRect();
        if (rect.width <= 0) return;
        const relX = ((clientX - rect.left) / rect.width) * width;
        let bestIdx = 0;
        let bestDist = Infinity;
        for (let i = 0; i < coords.length; i += 1) {
          const dist = Math.abs(coords[i][0] - relX);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
          }
        }
        const [px, py] = coords[bestIdx];
        const pt = points[bestIdx];
        if (guideLine) {
          guideLine.setAttribute("x1", px.toFixed(1));
          guideLine.setAttribute("x2", px.toFixed(1));
          guideLine.setAttribute("visibility", "visible");
        }
        if (focusDot) {
          focusDot.setAttribute("cx", px.toFixed(1));
          focusDot.setAttribute("cy", py.toFixed(1));
          focusDot.setAttribute("visibility", "visible");
        }
        tip.innerHTML = pt.tooltipHtml;
        tip.style.display = "block";

        const tipW = tip.offsetWidth || 160;
        const tipH = tip.offsetHeight || 48;
        const left = Math.min(Math.max(4, px - tipW / 2), Math.max(4, width - tipW - 4));
        const top = py - tipH - 12 >= 0 ? py - tipH - 12 : Math.min(height - tipH - 4, py + 14);
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
      };

      const hideTip = () => {
        tip.style.display = "none";
        if (guideLine) guideLine.setAttribute("visibility", "hidden");
        if (focusDot) focusDot.setAttribute("visibility", "hidden");
      };

      svg.onpointermove = (e) => showPointAtClientX(e.clientX);
      svg.onpointerdown = (e) => showPointAtClientX(e.clientX);
      svg.onpointerleave = hideTip;
    };

    draw();
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(draw);
      ro.observe(containerEl);
      activeChartCleanup.push(() => ro.disconnect());
    }
  }

  function renderCharts() {
    for (const cleanup of activeChartCleanup) {
      cleanup();
    }
    activeChartCleanup = [];

    const el = $("charts-section");
    if (!el) return;

    const meta = state.summary?.meta;
    const hourly = Array.isArray(meta?.hourly) ? meta.hourly : [];
    const daily = Array.isArray(meta?.snapshot?.daily) ? meta.snapshot.daily : [];
    const isDaily = state.chartTab === "daily";

    const spendPoints = isDaily
      ? daily.map((d) => ({
          shortLabel: formatDayLabel(d.date),
          value: Number(d.cumulativeSpend) || 0,
          tooltipHtml: `<strong>${escapeHtml(d.date)}</strong><br/>누적 지출: <span class="num">${formatKrw(d.cumulativeSpend)}</span><br/>당일 지출: <span class="num">${formatKrw(d.spend)}</span>`,
        }))
      : hourly.map((h) => ({
          shortLabel: String(h.hourKey || "").slice(11, 13) + "시",
          value: Number(h.spend) || 0,
          tooltipHtml: `<strong>${escapeHtml(formatHourKeyLabel(h.hourKey))} KST</strong><br/>누적 지출: <span class="num">${formatKrw(h.spend)}</span><br/>수집: <span class="num">${escapeHtml(formatKstShort(h.collectedAt))}</span>`,
        }));

    const clickPoints = isDaily
      ? daily.map((d) => ({
          shortLabel: formatDayLabel(d.date),
          value: Number(d.cumulativeInlineLinkClicks) || 0,
          tooltipHtml: `<strong>${escapeHtml(d.date)}</strong><br/>누적 링크 클릭: <span class="num">${formatInt(d.cumulativeInlineLinkClicks)}회</span><br/>당일 클릭: <span class="num">${formatInt(d.inlineLinkClicks)}회</span>`,
        }))
      : hourly.map((h) => ({
          shortLabel: String(h.hourKey || "").slice(11, 13) + "시",
          value: Number(h.inlineLinkClicks) || 0,
          tooltipHtml: `<strong>${escapeHtml(formatHourKeyLabel(h.hourKey))} KST</strong><br/>누적 링크 클릭: <span class="num">${formatInt(h.inlineLinkClicks)}회</span><br/>전체 클릭: <span class="num">${formatInt(h.clicks)}회</span>`,
        }));

    const latestSpend = spendPoints.length ? formatKrw(spendPoints[spendPoints.length - 1].value) : "-";
    const latestClicks = clickPoints.length ? `${formatInt(clickPoints[clickPoints.length - 1].value)}회` : "-";

    el.innerHTML = `
      <div class="section-header">
        <div>
          <h2 class="section-title">누적 추이 차트</h2>
        </div>
        <div class="tabs" role="tablist" aria-label="추이 단위 선택">
          <button type="button" class="tab-btn ${!isDaily ? "is-active" : ""}" data-chart-tab="hourly" role="tab" aria-selected="${!isDaily}">시간별 (KST)</button>
          <button type="button" class="tab-btn ${isDaily ? "is-active" : ""}" data-chart-tab="daily" role="tab" aria-selected="${isDaily}">일별</button>
        </div>
      </div>

      <div class="charts-grid">
        <div class="card chart-card">
          <div class="chart-card-head">
            <h3 class="chart-card-title">${isDaily ? "일별 누적 지출 (KRW)" : "시간별 누적 지출 (KRW)"}</h3>
            <span class="chart-card-val num">${latestSpend}</span>
          </div>
          <div class="chart-wrap" id="chart-spend">
            <svg role="img" aria-label="지출 누적 추이 차트"></svg>
            <div class="chart-tooltip"></div>
          </div>
        </div>

        <div class="card chart-card">
          <div class="chart-card-head">
            <h3 class="chart-card-title">${isDaily ? "일별 누적 링크 클릭" : "시간별 누적 링크 클릭"}</h3>
            <span class="chart-card-val num" style="color:var(--accent-2)">${latestClicks}</span>
          </div>
          <div class="chart-wrap" id="chart-clicks">
            <svg role="img" aria-label="링크 클릭 누적 추이 차트"></svg>
            <div class="chart-tooltip"></div>
          </div>
        </div>
      </div>
    `;

    el.querySelectorAll("[data-chart-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextTab = btn.getAttribute("data-chart-tab") === "daily" ? "daily" : "hourly";
        if (nextTab === state.chartTab) return;
        state.chartTab = nextTab;
        saveChartTab(nextTab);
        renderCharts();
      });
    });

    const spendEl = $("chart-spend");
    const clicksEl = $("chart-clicks");
    if (spendEl) {
      mountSvgLineChart(spendEl, {
        points: spendPoints,
        colorVar: "var(--accent)",
        valueFormatter: (v) => (v >= 10000 ? `₩${Math.round(v / 1000)}k` : `₩${Math.round(v).toLocaleString("ko-KR")}`),
        emptyText: isDaily
          ? "일별 Meta 성과 데이터가 아직 없습니다."
          : "시간별 스냅샷이 아직 없습니다. 매시간 자동 수집 또는 수동 새로고침 시 누적됩니다.",
      });
    }
    if (clicksEl) {
      mountSvgLineChart(clicksEl, {
        points: clickPoints,
        colorVar: "var(--accent-2)",
        valueFormatter: (v) => `${Math.round(v).toLocaleString("ko-KR")}`,
        emptyText: isDaily
          ? "일별 링크 클릭 데이터가 아직 없습니다."
          : "시간별 링크 클릭 스냅샷이 아직 없습니다.",
      });
    }
  }

  function formatCountPctCell(count, pct) {
    const c = formatInt(count);
    const p = toFiniteNumber(pct);
    return p !== null ? `${c} <span class="cell-secondary">(${p.toFixed(1)}%)</span>` : c;
  }

  function renderClarity() {
    const el = $("clarity-section");
    if (!el) return;
    const clarity = state.summary?.clarity;
    const snap = clarity?.snapshot;
    const quota = clarity?.quota;

    const isRateLimited = Boolean(quota?.rateLimited);
    const lastError = clarity?.lastError ? String(clarity.lastError) : "";
    const hasFailure = isRateLimited || Boolean(lastError);
    const nextSlotText = quota?.nextSlotAt ? formatKstDateTime(quota.nextSlotAt, "") : "";
    const lastAttemptText = clarity?.lastAttemptAt ? formatKstDateTime(clarity.lastAttemptAt, "") : "";

    const statusBannerHtml = hasFailure
      ? `<div class="clarity-status-banner ${isRateLimited ? "is-warn" : "is-error"}" role="status">
          <div class="clarity-status-head">
            <span class="clarity-status-title">${isRateLimited ? "Clarity 일시 제한 (HTTP 429)" : "최근 Clarity 수집 실패"}</span>
            ${snap ? `<span class="clarity-status-cache">기존 캐시 스냅샷 표시 중</span>` : ""}
          </div>
          <div class="clarity-status-error">${escapeHtml(lastError || "Clarity API가 429를 반환해 다음 3시간 슬롯까지 대기 중입니다.")}</div>
          <div class="clarity-status-meta">
            <span>마지막 시도: <strong class="num">${escapeHtml(lastAttemptText || "기록 없음")}</strong></span>
            <span>다음 수집 예정: <strong class="num">${escapeHtml(nextSlotText || "다음 3시간 슬롯")}</strong></span>
          </div>
        </div>`
      : "";

    const badgesHtml = `
      <div class="section-meta">
        <span class="badge badge-info">UTC 기준 최근 24시간</span>
        <span class="badge badge-neutral">3시간 주기 수집 (일 ${quota ? `${formatInt(quota.count)}/${formatInt(quota.limit)}` : "0/8"})</span>
      </div>
    `;

    if (!snap) {
      const nextSlotEmptyHtml =
        !hasFailure && nextSlotText
          ? `<div class="empty-box-meta">다음 수집 예정: <strong class="num">${escapeHtml(nextSlotText)}</strong></div>`
          : "";
      el.innerHTML = `
        <div class="section-header">
          <h2 class="section-title">MS Clarity 유입 분석</h2>
          ${badgesHtml}
        </div>
        ${statusBannerHtml}
        <div class="empty-box">
          <div>아직 수집된 MS Clarity 스냅샷이 없습니다.</div>
          ${nextSlotEmptyHtml}
        </div>
      `;
      return;
    }

    const totals = snap.totals;
    const rows = Array.isArray(snap.rows) ? snap.rows : [];

    const rowsHtml =
      rows.length === 0
        ? `<tr><td colspan="9" style="text-align:center;color:var(--muted)">Clarity UTM 유입 데이터가 없습니다.</td></tr>`
        : rows
            .map((r) => {
              const source = r.source || "(none)";
              const campaign = r.campaign || "(none)";
              const medium = r.medium || "(none)";
              const isTargetCampaign =
                String(r.source || "").trim().toLowerCase() === "meta" &&
                String(r.campaign || "").trim().toLowerCase() === "test1_en";
              const rowClass = isTargetCampaign ? ' class="row-highlight"' : "";
              const targetBadge = isTargetCampaign
                ? `<span class="badge badge-target">🎯 utm_campaign=test1_en</span>`
                : "";

              return `<tr${rowClass}>
                <td>
                  <div class="cell-stack">
                    <span class="cell-inline">
                      <span class="cell-primary">${escapeHtml(source)} / ${escapeHtml(campaign)}</span>
                      ${targetBadge}
                    </span>
                    <span class="cell-secondary">medium: ${escapeHtml(medium)}</span>
                  </div>
                </td>
                <td class="num">
                  <div class="cell-stack" style="align-items:flex-end">
                    <span class="cell-primary">${formatInt(r.totalSessionCount)}</span>
                    <span class="cell-secondary">사람 ${formatInt(r.humanSessionCount)} · 봇 ${formatInt(r.totalBotSessionCount)}</span>
                  </div>
                </td>
                <td class="num">${formatInt(r.distinctUserCount)}</td>
                <td class="num">
                  <div class="cell-stack" style="align-items:flex-end">
                    <span>${formatDurationSec(r.engagementTotalTime)}</span>
                    <span class="cell-secondary">활성 ${formatDurationSec(r.engagementActiveTime)}</span>
                  </div>
                </td>
                <td class="num">${formatPct(r.averageScrollDepth, 1)}</td>
                <td class="num">${formatCountPctCell(r.rageClickCount, r.rageClickSessionPct)}</td>
                <td class="num">${formatCountPctCell(r.deadClickCount, r.deadClickSessionPct)}</td>
                <td class="num">${formatCountPctCell(r.quickbackClickCount, r.quickbackClickSessionPct)}</td>
                <td class="num">${formatDecimal(r.pagesPerSession, 2)}</td>
              </tr>`;
            })
            .join("");

    el.innerHTML = `
      <div class="section-header">
        <h2 class="section-title">MS Clarity 유입 분석</h2>
        ${badgesHtml}
      </div>

      ${statusBannerHtml}

      <div class="card">
        <div class="card-head">
          <h3 class="card-title">Source / Campaign / Medium별 유입·UX 지표</h3>
          <span class="card-subtitle">수집: ${escapeHtml(formatKstDateTime(snap.collectedAt))} (${escapeHtml(snap.windowNote || "UTC last 24 hours")})</span>
        </div>

        <div class="clarity-totals">
          <div>
            <div class="clarity-stat-label">총 세션 (사람 / 봇)</div>
            <div class="clarity-stat-val num">${formatInt(totals?.totalSessionCount)}</div>
            <div class="clarity-stat-sub num">사람 ${formatInt(totals?.humanSessionCount)} · 봇 ${formatInt(totals?.totalBotSessionCount)}</div>
          </div>
          <div>
            <div class="clarity-stat-label">순 사용자</div>
            <div class="clarity-stat-val num">${formatInt(totals?.distinctUserCount)}</div>
            <div class="clarity-stat-sub">Distinct Users</div>
          </div>
          <div>
            <div class="clarity-stat-label">평균 참여 시간</div>
            <div class="clarity-stat-val num">${formatDurationSec(totals?.engagementTotalTime)}</div>
            <div class="clarity-stat-sub num">활성 ${formatDurationSec(totals?.engagementActiveTime)}</div>
          </div>
          <div>
            <div class="clarity-stat-label">평균 스크롤 깊이</div>
            <div class="clarity-stat-val num">${formatPct(totals?.averageScrollDepth, 1)}</div>
            <div class="clarity-stat-sub">Scroll Depth</div>
          </div>
          <div>
            <div class="clarity-stat-label">UX 이상 클릭 합계</div>
            <div class="clarity-stat-val num">Rage ${formatInt(totals?.rageClickCount)} · Dead ${formatInt(totals?.deadClickCount)}</div>
            <div class="clarity-stat-sub num">Quickback ${formatInt(totals?.quickbackClickCount)} · Error ${formatInt(totals?.errorClickCount)}</div>
          </div>
        </div>

        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Source / Campaign / Medium</th>
                <th>세션 (사람·봇)</th>
                <th>순 사용자</th>
                <th>평균 참여 시간</th>
                <th>스크롤 깊이</th>
                <th>분노 클릭 (Rage)</th>
                <th>데드 클릭 (Dead)</th>
                <th>퀵백 클릭</th>
                <th>페이지/세션</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderAll() {
    renderHeaderMeta();
    renderAlerts();
    renderKpis();
    renderMetaTables();
    renderCharts();
    renderClarity();
    updateRefreshButton();
  }

  async function fetchSummary() {
    try {
      const res = await fetch(SUMMARY_URL, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
      });

      if (res.status === 401) {
        handleUnauthorized();
        return;
      }

      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        try {
          const body = await res.json();
          if (body && typeof body.error === "string" && body.error) {
            detail = `${detail}: ${body.error}`;
          }
        } catch {
          // ignore non-JSON body
        }
        state.fetchError = detail;
        renderAll();
        return;
      }

      const data = await res.json();
      state.summary = data;
      state.fetchError = null;
      state.unauthorized = false;
      setCooldown(data?.meta?.cooldownRemainingSec ?? 0);
      renderAll();
    } catch (err) {
      state.fetchError = err instanceof Error ? err.message : "네트워크 오류";
      renderAll();
    }
  }

  async function handleRefreshClick() {
    if (state.refreshing || state.cooldownSec > 0) return;
    state.refreshing = true;
    state.refreshStatus = null;
    updateRefreshButton();

    try {
      const res = await fetch(REFRESH_URL, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
      });

      if (res.status === 401) {
        state.refreshing = false;
        handleUnauthorized();
        return;
      }

      let payload = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }

      if (payload && payload.summary) {
        state.summary = payload.summary;
      }

      if (res.status === 200 && payload?.ok) {
        state.fetchError = null;
        state.refreshStatus = {
          type: "ok",
          message: `Meta 새로고침 완료 (${formatKstShort(payload.refreshedAt)} KST)`,
        };
        setCooldown(payload.summary?.meta?.cooldownRemainingSec ?? 15);
      } else if (res.status === 429) {
        const headerRetry = Number(res.headers.get("retry-after") || "0");
        const retrySec = Number(payload?.retryAfterSec) || headerRetry || 15;
        setCooldown(retrySec);
        state.refreshStatus = {
          type: "warn",
          message: payload?.inFlight
            ? `이미 Meta 수집이 진행 중입니다. (${retrySec}초 후 재시도)`
            : `Meta 새로고침 쿨다운 중입니다. ${retrySec}초 후 다시 시도하세요.`,
        };
      } else {
        const errMsg = payload?.error || `Meta 새로고침 실패 (HTTP ${res.status})`;
        state.refreshStatus = {
          type: "err",
          message: errMsg,
        };
        setCooldown(payload?.summary?.meta?.cooldownRemainingSec ?? 0);
      }
    } catch (err) {
      state.refreshStatus = {
        type: "err",
        message: err instanceof Error ? err.message : "새로고침 요청 실패",
      };
    } finally {
      state.refreshing = false;
      renderAll();
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    const refreshBtn = $("refresh-btn");
    if (refreshBtn) {
      refreshBtn.addEventListener("click", handleRefreshClick);
    }
    void fetchSummary();
  });
})();
