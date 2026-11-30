import {
  VIEWS,
  TREE_DIRECTIONS,
  normalizeTreeDirection,
  WORK_STATUSES,
  STATUS_LABELS,
  KNOWLEDGE_STATUS_LABELS,
  TIME_ZONES,
  DEFAULT_ICONS,
  PRESET_ICON_ASSETS,
  MAX_CUSTOM_ICON_BYTES,
  JOB_ICON_OPTIONS,
  isStandardIconKey,
  isValidIconKey,
  isSafeIconSource,
  sanitizeSvgMarkup,
  sanitizeCustomIconsMap,
  jobIconPath,
  jobIconAsset,
  allJobIconOptions,
  projectIconKeys,
  parseDependsInput,
  visibleJobs,
  activeFilterCount,
  hasActiveFilters,
  canDeleteTask,
  canPurgeTask,
  canDeleteProject,
  formatTimestamp,
  parseRoute,
  routeUrl,
  recordTitle,
  workRows,
  orderedTimelineEvents,
  timelineRows,
  filterTimelineRows,
  kanbanColumns,
  treeScene,
  edgePathD,
} from "./view-model.mjs";

const CURRENT_PROTOCOL = "TTJ/1.2.0";
const $ = id => document.getElementById(id);
const terminal = row => ["completed", "canceled"].includes(row?.record?.status);

const terminalBrowserKey = "ttj-terminal";
let terminalBrowser = new URLSearchParams(location.search).getAll(terminalBrowserKey).includes("1");
try {
  if (terminalBrowser) sessionStorage.setItem(terminalBrowserKey, "1");
  else terminalBrowser = sessionStorage.getItem(terminalBrowserKey) === "1";
} catch {
  // Storage can be disabled.
}
document.documentElement.toggleAttribute("data-terminal-browser", terminalBrowser);

function getBridge() {
  return typeof window !== "undefined" && window.TTJ_BRIDGE ? window.TTJ_BRIDGE : null;
}

function isOrcaPanelMode() {
  return getBridge()?.mode === "orca-panel";
}

function assetUrl(path) {
  if (typeof path !== "string" || !path) return path;
  const base = typeof getBridge()?.assetBase === "string" ? getBridge().assetBase.replace(/\/+$/, "") : "";
  if (!base || !path.startsWith("/")) return path;
  return base + path;
}

function loadInitialRoute() {
  if (isOrcaPanelMode()) {
    let savedView = null;
    try {
      const stored = localStorage.getItem("ttjweb-orca-view");
      if (stored && Object.hasOwn(VIEWS, stored)) savedView = stored;
    } catch {
      // Ignore
    }
    const fallbackView = Object.hasOwn(VIEWS, getBridge()?.defaultView) ? getBridge().defaultView : "list";
    return {
      view: savedView || fallbackView,
      projectId: null,
      taskId: null,
      ticketId: null,
      modal: null,
      jobId: null,
      knowledgeId: null,
    };
  }
  return parseRoute(location.href);
}

function treeDirectionStorageKey() {
  return isOrcaPanelMode() ? "ttjweb-orca-tree-direction" : "ttjweb-tree-direction";
}

function defaultTreeDirection() {
  if (isOrcaPanelMode()) return "vertical";
  return (typeof window !== "undefined" && window.innerWidth <= 600) ? "vertical" : "horizontal";
}

function loadSavedTreeDirection() {
  try {
    const saved = localStorage.getItem(treeDirectionStorageKey());
    if (saved === "horizontal" || saved === "vertical") return saved;
  } catch {
    // Ignore
  }
  return null;
}

function saveTreeDirection(dir) {
  try {
    localStorage.setItem(treeDirectionStorageKey(), dir);
  } catch {
    // Ignore
  }
}

function loadInitialTreeDirection(route) {
  if (route?.dir === "horizontal" || route?.dir === "vertical") {
    return { direction: route.dir, explicit: true };
  }
  const saved = loadSavedTreeDirection();
  if (saved) {
    return { direction: saved, explicit: true };
  }
  return { direction: defaultTreeDirection(), explicit: false };
}

const initialRoute = loadInitialRoute();
const initialTreeDir = loadInitialTreeDirection(initialRoute);
const requestedProfile = isOrcaPanelMode() ? null : new URLSearchParams(location.search).get("profile");
let leavingProfile = false;
let connectionStatus = "接続を確認中";
let externalThemeScheme = null;

const state = {
  projects: [],
  workers: [],
  snapshot: null,
  detail: null,
  detailId: null,
  knowledgeCache: new Map(),
  view: initialRoute.view,
  treeDirection: initialTreeDir.direction,
  treeDirectionExplicit: initialTreeDir.explicit,
  listFilter: "all",
  filters: {
    workOnly: false,
    statuses: [],
    iconKeys: [],
    workerId: "",
    query: "",
  },
  customIcons: {},
  themeMode: "light", // "system" | "light" | "dark"
  resolvedTheme: "light",
  timeZone: "JST", // "JST" | "UTC" | "local"
  projectId: initialRoute.projectId,
  taskId: initialRoute.taskId,
  ticketId: initialRoute.ticketId,
  config: {
    actor: "ttjweb",
    protocol: CURRENT_PROTOCOL,
    watch_prefix: "ttjcore",
    allowHosts: [],
    readOnly: false,
    authEnabled: false,
  },
};

const isReadOnly = () => leavingProfile || state.config.readOnly || !isCurrentProtocol();
const isLegacy = () => state.config.protocol === "TTJ/1.0.0";
const isCurrentProtocol = () => state.config.protocol === CURRENT_PROTOCOL;
const READ_ONLY_TIP = "読み取り専用モードのため操作できません";

const modalState = {
  open: false,
  kind: null, // "task" | "ticket" | "job"
  id: null,
  taskId: null,
  ticketId: null,
  backStack: [],
};

const panelState = {
  open: false,
  mode: null, // "settings" | "knowledge" | "knowledge-detail" | "people"
  knowledgeId: null,
  knowledgeLoading: false,
};

let filterPopoverOpen = false;
let generation = 0;
let watchAbort;
let toastTimer;

const CANVAS_MIN_SCALE = 0.25;
const CANVAS_MAX_SCALE = 2.2;
const CANVAS_ZOOM_STEP = 1.2;
const DRAG_THRESHOLD_PX = 5;

const canvasView = {
  projectId: null,
  scale: 1,
  x: 0,
  y: 0,
  initialized: false,
  userControlled: false,
};

let canvasController = null;

const kanbanCollapsed = {
  canceled: false,
};

const systemColorScheme = window.matchMedia?.("(prefers-color-scheme: dark)") || null;

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function svgIcon(url, className = "") {
  const span = node("span", "svg-icon" + (className ? " " + className : ""));
  span.style.setProperty("--icon-url", `url('${assetUrl(url)}')`);
  span.setAttribute("aria-hidden", "true");
  return span;
}

function statusBadge(status) {
  const label = STATUS_LABELS[status] || KNOWLEDGE_STATUS_LABELS[status] || status || "";
  return node("span", "status-badge " + (status || ""), label);
}

function setStatusBadge(el, status) {
  el.className = "status-badge " + (status || "");
  el.textContent = STATUS_LABELS[status] || KNOWLEDGE_STATUS_LABELS[status] || status || "";
}

function toastHost() {
  for (const id of ["dialog", "panel-modal", "detail-modal"]) {
    const dlg = $(id);
    if (dlg?.open) return dlg;
  }
  return document.body;
}

function hideToastNow() {
  const toast = $("toast");
  if (!toast) return;
  if (typeof toast.hidePopover === "function") {
    try {
      if (toast.matches(":popover-open")) toast.hidePopover();
    } catch {
      // Ignore
    }
  }
  toast.hidden = true;
}

function restoreToastHost() {
  const toast = $("toast");
  if (!toast) return;
  const target = toastHost();
  if (toast.parentElement !== target) {
    const wasVisible = !toast.hidden;
    if (wasVisible && typeof toast.hidePopover === "function") {
      try {
        if (toast.matches(":popover-open")) toast.hidePopover();
      } catch {
        // Ignore
      }
    }
    target.append(toast);
    if (wasVisible && typeof toast.showPopover === "function") {
      try {
        toast.showPopover();
      } catch {
        // Ignore
      }
    }
  }
}

function showToast(message) {
  const toast = $("toast");
  if (!toast) return;
  const host = toastHost();
  if (toast.parentElement !== host) {
    if (typeof toast.hidePopover === "function") {
      try {
        if (toast.matches(":popover-open")) toast.hidePopover();
      } catch {
        // Ignore
      }
    }
    host.append(toast);
  }
  toast.textContent = message;
  toast.hidden = false;
  if (typeof toast.showPopover === "function") {
    try {
      if (toast.matches(":popover-open")) toast.hidePopover();
      toast.showPopover();
    } catch {
      // Ignore popover errors in unsupported environments
    }
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToastNow, 3200);
}

async function copyText(text, successMessage = "IDをコピーしました") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMessage);
  } catch {
    showToast(text);
  }
}

function copyIdButton(id, label = id + " · クリックでIDをコピー") {
  const btn = node("button", "card-copy-btn");
  btn.type = "button";
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.append(svgIcon(jobIconPath("id.copy"), "sm"));
  btn.addEventListener("pointerdown", event => event.stopPropagation());
  btn.addEventListener("click", event => {
    event.stopPropagation();
    copyText(id, `IDをコピー: ${id}`);
  });
  return btn;
}

const CUSTOM_ICONS_STORAGE_KEY = "ttjweb.customIcons";

function loadCustomIcons() {
  try {
    const raw = localStorage.getItem(CUSTOM_ICONS_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeCustomIconsMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

function saveCustomIcons() {
  try {
    localStorage.setItem(CUSTOM_ICONS_STORAGE_KEY, JSON.stringify(state.customIcons));
  } catch {
    throw new Error("ブラウザの保存領域が不足しているためカスタムアイコンを保存できませんでした。");
  }
}

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function sanitizeSvgInBrowser(rawSvg) {
  const preCleaned = sanitizeSvgMarkup(rawSvg);
  const parser = new DOMParser();
  const doc = parser.parseFromString(preCleaned, "image/svg+xml");
  if (doc.querySelector("parsererror")) {
    throw new Error("SVGの構文が正しくないため読み込めませんでした。");
  }
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== "svg") {
    throw new Error("ルート要素が <svg> ではありません。");
  }
  const blocked = new Set([
    "script", "foreignobject", "iframe", "object", "embed", "applet",
    "audio", "video", "handler", "link", "meta", "use", "image",
    "animate", "animatetransform", "animatemotion", "set",
  ]);
  for (const el of [...root.querySelectorAll("*")]) {
    const tag = el.tagName.toLowerCase();
    if (blocked.has(tag)) {
      el.remove();
      continue;
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
        continue;
      }
      if ((name === "href" || name === "xlink:href" || name === "src")
        && /^(?:javascript:|vbscript:|data:|https?:|\/\/)/i.test(val)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (/javascript\s*:|vbscript\s*:/i.test(val)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === "style" && /@import|expression\s*\(|url\s*\(\s*['"]?\s*(?:https?:|\/\/|data:|javascript:)/i.test(val)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  for (const attr of [...root.attributes]) {
    if (attr.name.toLowerCase().startsWith("on") || /javascript\s*:|vbscript\s*:/i.test(attr.value)) {
      root.removeAttribute(attr.name);
    }
  }
  if (!root.getAttribute("xmlns")) {
    root.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }
  const serialized = new XMLSerializer().serializeToString(root);
  return sanitizeSvgMarkup(serialized);
}

function renderIconGraphic(input, customIcons = state.customIcons, extraClass = "sm") {
  const asset = jobIconAsset(input, customIcons);
  if (asset.renderMode === "img") {
    const img = node("img", "job-icon-img");
    img.src = assetUrl(asset.src);
    img.alt = "";
    img.width = 12;
    img.height = 12;
    img.decoding = "async";
    img.setAttribute("aria-hidden", "true");
    return img;
  }
  return svgIcon(asset.src, extraClass);
}

function createJobDot(job, { interactive = true, onClick = null, customIcons = state.customIcons } = {}) {
  const status = job.record?.status || "todo";
  const asset = jobIconAsset(job, customIcons);
  const key = asset.key;
  const label = `${recordTitle(job.record) || "Job"} · ${STATUS_LABELS[status] || status}`;
  const cls = `${interactive ? "job-dot-btn" : "job-dot-static"} ${status}${key === "github" ? " icon-github" : ""}`;
  const el = node(interactive ? "button" : "span", cls);
  if (interactive) el.type = "button";
  el.title = label;
  el.dataset.jobId = job.record?.id || "";
  el.dataset.jobIcon = key;
  el.setAttribute("aria-label", label);
  el.append(renderIconGraphic(key, customIcons, "sm"));
  if (interactive && onClick) {
    el.addEventListener("pointerdown", event => event.stopPropagation());
    el.addEventListener("click", event => {
      event.stopPropagation();
      onClick(job);
    });
  }
  return el;
}

function workerName(workerId) {
  return state.workers.find(worker => worker.record.id === workerId)?.record.name || workerId || "未割当";
}

function ticketAssignee(record) {
  return isLegacy() ? (record.assignee || []).join(" · ") || "未割り当て" : workerName(record.worker_id);
}

function setDetailError(error) {
  const el = $("detail-error");
  if (!el) return;
  if (!error) {
    el.hidden = true;
    el.textContent = "";
  } else {
    el.textContent = error?.message || String(error);
    el.hidden = false;
  }
}

function showError(error) {
  if (leavingProfile) return;
  const message = error?.message || String(error);
  if ($("detail-modal")?.open) {
    setDetailError(message);
    return;
  }
  if ($("panel-modal")?.open) {
    setPanelError(message);
    return;
  }
  const banner = $("error");
  if (banner) {
    banner.textContent = message;
    banner.hidden = false;
  }
}

function clearError() {
  const banner = $("error");
  if (banner) banner.hidden = true;
  setDetailError(null);
  setPanelError(null);
}

function connected(ready) {
  if (leavingProfile) ready = false;
  connectionStatus = ready ? "接続中" : "未接続";
  const dot = $("connection-dot");
  const profile = state.config.profiles?.find(item => item.id === state.config.profile);
  dot.classList.toggle("ready", ready);
  dot.title = [profile?.label, ready ? "TTJCore 接続中" : "TTJCore 未接続"].filter(Boolean).join(" · ");
  const status = $("profile-connection-status");
  if (status) status.textContent = connectionStatus;
}

/* ================================
   Theme & TimeZone Persistence
   ================================ */
function loadThemeMode() {
  const fallback = isOrcaPanelMode() ? "system" : "light";
  try {
    const saved = localStorage.getItem("ttjweb-theme");
    return ["system", "light", "dark"].includes(saved) ? saved : fallback;
  } catch {
    return fallback;
  }
}

function resolveTheme(mode) {
  if (mode === "dark") return "dark";
  if (mode === "light") return "light";
  if (externalThemeScheme === "dark" || externalThemeScheme === "light") {
    return externalThemeScheme;
  }
  return systemColorScheme?.matches ? "dark" : "light";
}

function applyTheme(mode, { persist = true } = {}) {
  state.themeMode = ["system", "light", "dark"].includes(mode) ? mode : "light";
  state.resolvedTheme = resolveTheme(state.themeMode);
  document.documentElement.dataset.theme = state.resolvedTheme;

  const isDark = state.resolvedTheme === "dark";
  const brandSrc = assetUrl(isDark ? "/assets/app-icon.png" : "/assets/app-icon-light.png");
  if (!isOrcaPanelMode()) {
    const favicon = $("favicon");
    if (!favicon || favicon.getAttribute("href") !== brandSrc) {
      const nextFavicon = document.createElement("link");
      nextFavicon.id = "favicon";
      nextFavicon.rel = "icon";
      nextFavicon.type = "image/png";
      nextFavicon.setAttribute("sizes", "512x512");
      nextFavicon.setAttribute("href", brandSrc);
      if (favicon) {
        favicon.replaceWith(nextFavicon);
      } else {
        document.head.append(nextFavicon);
      }
    }
  }
  const brandImg = $("brand-icon");
  if (brandImg) brandImg.src = brandSrc;
  const welcomeImg = $("welcome-icon");
  if (welcomeImg) welcomeImg.src = brandSrc;

  const icon = $("theme-icon");
  const btn = $("theme-toggle");
  if (icon && btn) {
    icon.style.setProperty("--icon-url", `url('${assetUrl(`/icons/${isDark ? "sun" : "moon"}.svg`)}')`);
    const label = isDark ? "ライトテーマへ切替" : "ダークテーマへ切替";
    btn.title = label;
    btn.setAttribute("aria-label", label);
  }
  if (persist) {
    try {
      localStorage.setItem("ttjweb-theme", state.themeMode);
    } catch {
      // Ignore storage quota errors
    }
  }
  if (panelState.open && panelState.mode === "settings") {
    renderPanelModal();
  }
  canvasController?.redraw?.();
}

function loadTimeZone() {
  try {
    const saved = localStorage.getItem("ttjweb-timezone");
    return Object.hasOwn(TIME_ZONES, saved) ? saved : "JST";
  } catch {
    return "JST";
  }
}

function applyTimeZone(tz) {
  state.timeZone = Object.hasOwn(TIME_ZONES, tz) ? tz : "JST";
  try {
    localStorage.setItem("ttjweb-timezone", state.timeZone);
  } catch {
    // Ignore
  }
  render();
  if (panelState.open) renderPanelModal();
}

/* ================================
   Multi-condition Filters
   ================================ */
function filterKey(projectId) {
  return "ttjweb-work-only:" + (projectId || "");
}

function loadWorkOnly(projectId) {
  try {
    return localStorage.getItem(filterKey(projectId)) === "1";
  } catch {
    return false;
  }
}

function saveWorkOnly(projectId, value) {
  try {
    localStorage.setItem(filterKey(projectId), value ? "1" : "0");
  } catch {
    // Ignore
  }
}

function positionFilterPopover() {
  const pop = $("filter-popover");
  const btn = $("filter-btn");
  if (!pop || !btn || pop.hidden) return;
  const rect = btn.getBoundingClientRect();
  const popWidth = Math.min(340, window.innerWidth - 20);
  const left = Math.max(10, Math.min(rect.right - popWidth, window.innerWidth - popWidth - 10));
  const top = Math.min(window.innerHeight - 120, rect.bottom + 6);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.right = "auto";
  pop.style.top = `${Math.round(top)}px`;
}

function currentFilterOptions() {
  return { ...state.filters, customIcons: state.customIcons };
}

function syncFilterControls() {
  const btn = $("filter-btn");
  const badge = $("filter-badge");
  const count = activeFilterCount(state.filters);
  const disabled = !state.projectId;
  btn.disabled = disabled;
  btn.classList.toggle("is-active", (count > 0 || filterPopoverOpen) && !disabled);
  btn.setAttribute("aria-expanded", String(filterPopoverOpen && !disabled));
  if (badge) {
    badge.hidden = disabled || count === 0;
    badge.textContent = String(count);
  }
  const label = count > 0
    ? `フィルタ適用中（${count}条件）· クリックで設定`
    : "フィルタ（進行対象・ステータス・アイコンキー・担当者・検索）";
  btn.title = label;
  btn.setAttribute("aria-label", label);

  if (disabled && filterPopoverOpen) {
    closeFilterPopover();
    return;
  }

  // Sync popover inputs
  const workOnlyCheck = $("filter-work-only-check");
  if (workOnlyCheck) workOnlyCheck.checked = Boolean(state.filters.workOnly);

  const chipWrap = $("filter-status-chips");
  if (chipWrap) {
    const selectedSet = new Set(state.filters.statuses);
    chipWrap.replaceChildren(...WORK_STATUSES.map(status => {
      const selected = selectedSet.has(status);
      const chip = node("button", "filter-chip" + (selected ? " is-selected" : ""));
      chip.type = "button";
      chip.dataset.status = status;
      chip.setAttribute("aria-pressed", String(selected));
      chip.append(node("i", `legend-dot st-${status}`), document.createTextNode(STATUS_LABELS[status]));
      chip.onclick = () => {
        const next = new Set(state.filters.statuses);
        if (next.has(status)) next.delete(status);
        else next.add(status);
        state.filters.statuses = [...next];
        if (!canvasView.userControlled) canvasView.initialized = false;
        render();
      };
      return chip;
    }));
  }

  const iconChipWrap = $("filter-icon-chips");
  if (iconChipWrap) {
    const selectedIcons = new Set(state.filters.iconKeys);
    const countLabel = $("filter-icon-count");
    countLabel.hidden = selectedIcons.size === 0;
    countLabel.textContent = `${selectedIcons.size} 件選択中`;
    const focusedKey = iconChipWrap.contains(document.activeElement)
      ? document.activeElement.dataset.iconKey
      : null;
    const availableKeys = projectIconKeys(state.snapshot, state.customIcons);
    iconChipWrap.replaceChildren(...availableKeys.map(iconKey => {
      const selected = selectedIcons.has(iconKey);
      const chip = node("button", "filter-chip" + (selected ? " is-selected" : ""));
      chip.type = "button";
      chip.dataset.iconKey = iconKey;
      chip.setAttribute("aria-pressed", String(selected));
      const customDesc = state.customIcons[iconKey]?.label;
      chip.title = customDesc ? `${iconKey} — ${customDesc}` : iconKey;
      chip.append(
        renderIconGraphic(iconKey, state.customIcons, "sm"),
        node("span", "filter-chip-key", iconKey),
      );
      chip.onclick = () => {
        const next = new Set(state.filters.iconKeys);
        if (next.has(iconKey)) next.delete(iconKey);
        else next.add(iconKey);
        state.filters.iconKeys = [...next];
        if (!canvasView.userControlled) canvasView.initialized = false;
        render();
      };
      return chip;
    }));
    if (focusedKey) {
      [...iconChipWrap.children].find(chip => chip.dataset.iconKey === focusedKey)?.focus({ preventScroll: true });
    }
  }

  const workerSelect = $("filter-worker-select");
  if (workerSelect) {
    const options = [
      { value: "", label: "すべての担当者" },
      ...state.workers.map(w => ({ value: w.record.id, label: `${w.record.name} (${w.record.id})` })),
    ];
    workerSelect.replaceChildren(...options.map(opt => {
      const el = node("option", "", opt.label);
      el.value = opt.value;
      return el;
    }));
    workerSelect.value = state.filters.workerId || "";
  }

  const queryInput = $("filter-query-input");
  if (queryInput && queryInput !== document.activeElement) {
    queryInput.value = state.filters.query || "";
  }

  const summary = $("filter-summary");
  if (summary) {
    summary.textContent = count > 0 ? `${count}件の条件を適用中` : "フィルタなし";
  }

  const resetBtn = $("filter-reset");
  if (resetBtn) resetBtn.disabled = count === 0;
}

function openFilterPopover() {
  if (!state.projectId) return;
  filterPopoverOpen = true;
  $("filter-popover").hidden = false;
  syncFilterControls();
  positionFilterPopover();
}

function closeFilterPopover() {
  filterPopoverOpen = false;
  $("filter-popover").hidden = true;
  syncFilterControls();
}

function resetFilters() {
  state.filters = { workOnly: false, statuses: [], iconKeys: [], workerId: "", query: "" };
  if (state.projectId) saveWorkOnly(state.projectId, false);
  const queryInput = $("filter-query-input");
  if (queryInput) queryInput.value = "";
  if (!canvasView.userControlled) canvasView.initialized = false;
  render();
}

/* ================================
   Routing & API
   ================================ */
function currentRouteState() {
  const dirPart = (state.view === "tree" || state.treeDirectionExplicit)
    ? { dir: state.treeDirection }
    : {};
  if (modalState.open && modalState.kind) {
    return {
      view: state.view,
      ...dirPart,
      projectId: state.projectId,
      taskId: modalState.taskId,
      ticketId: modalState.kind === "task" ? null : modalState.ticketId,
      modal: modalState.kind,
      jobId: modalState.kind === "job" ? modalState.id : null,
      knowledgeId: null,
    };
  }
  if (panelState.open && panelState.mode) {
    const modal = panelState.mode === "knowledge-detail" ? "knowledge" : panelState.mode;
    return {
      view: state.view,
      ...dirPart,
      projectId: state.projectId,
      taskId: state.taskId,
      ticketId: state.ticketId,
      modal,
      jobId: null,
      knowledgeId: panelState.mode === "knowledge-detail" ? panelState.knowledgeId : null,
    };
  }
  return {
    view: state.view,
    ...dirPart,
    projectId: state.projectId,
    taskId: state.taskId,
    ticketId: state.ticketId,
    modal: null,
    jobId: null,
    knowledgeId: null,
  };
}

function profileUrl(url, profile = state.config.profile ?? requestedProfile) {
  if (profile === null || profile === undefined) return url;
  const target = new URL(url, location.origin);
  target.searchParams.set("profile", profile);
  return target.pathname + target.search;
}

function syncUrl(mode = "replace") {
  if (!isOrcaPanelMode()) {
    const next = profileUrl(routeUrl(currentRouteState()));
    const current = location.pathname + location.search;
    if (mode !== "none" && next !== current) {
      if (mode === "push") history.pushState({}, "", next);
      else history.replaceState({}, "", next);
    }
  } else {
    try {
      localStorage.setItem("ttjweb-orca-view", state.view);
    } catch {
      // Ignore
    }
  }
  const projectTitle = state.snapshot?.project?.record?.name;
  const viewTitle = VIEWS[state.view] || VIEWS.tree;
  document.title = projectTitle ? `TTJWeb · ${projectTitle} · ${viewTitle}` : `TTJWeb · ${viewTitle}`;
}

async function fetchMeta() {
  const bridge = getBridge();
  if (bridge && typeof bridge.getMeta === "function") {
    return await bridge.getMeta();
  }
  const response = await fetch(profileUrl("/api/meta"), { cache: "no-store" });
  if (response.status === 401) {
    location.reload();
    throw new Error("認証が必要です。");
  }
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "接続情報の取得に失敗しました");
  return body;
}

async function api(method, params = {}, signal) {
  if (leavingProfile) throw new DOMException("接続先を切り替えています。", "AbortError");
  if (!method.endsWith(".list") && !method.endsWith(".get") && !method.endsWith(".snapshot") && method !== "events.wait") {
    params = { ...params, operation: crypto.randomUUID() };
  }
  const bridge = getBridge();
  if (bridge && typeof bridge.call === "function") {
    const result = await bridge.call(method, params, { signal });
    connected(true);
    return result;
  }
  const response = await fetch(profileUrl("/api/call"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method, params }),
    signal,
  });
  if (leavingProfile) throw new DOMException("接続先を切り替えています。", "AbortError");
  if (response.status === 401) {
    location.reload();
    throw new Error("認証が必要です。");
  }
  const body = await response.json();
  if (leavingProfile) throw new DOMException("接続先を切り替えています。", "AbortError");
  if (!response.ok) throw new Error(body.error || "操作に失敗しました");
  connected(true);
  return body.result;
}

function findTaskEntry(taskId = state.taskId) {
  return state.snapshot?.tasks?.find(entry => entry.task.record.id === taskId) || null;
}

function findTicketItem(ticketId = state.ticketId) {
  if (!ticketId || !state.snapshot) return null;
  for (const entry of state.snapshot.tasks || []) {
    const found = (entry.tickets || []).find(item => item.ticket.record.id === ticketId);
    if (found) return { taskEntry: entry, ticketEntry: found };
  }
  return null;
}

function findJobItem(jobId) {
  if (!jobId || !state.snapshot) return null;
  for (const entry of state.snapshot.tasks || []) {
    for (const ticketItem of entry.tickets || []) {
      const found = (ticketItem.jobs || []).find(job => job.record.id === jobId);
      if (found) return { taskEntry: entry, ticketEntry: ticketItem, job: found };
    }
  }
  return null;
}

function allProjectTickets() {
  return (state.snapshot?.tasks || []).flatMap(entry =>
    (entry.tickets || []).map(item => ({ taskEntry: entry, ticketEntry: item })),
  );
}

function nonTerminalTasks() {
  return (state.snapshot?.tasks || []).filter(entry => !terminal(entry.task));
}

function lines(value) {
  return String(value || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function parseDeadlineInput(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  // Already has timezone Z or +HH:MM / -HH:MM
  if (/[zZ]|[+-]\d{2}:\d{2}$/.test(trimmed)) return trimmed.replace(" ", "T");
  // Convert YYYY-MM-DD HH:MM(:SS) or datetime-local using active timeZone preference
  const normalized = trimmed.replace(" ", "T");
  const withSeconds = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(normalized) ? `${normalized}:00` : normalized;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(withSeconds)) {
    if (state.timeZone === "UTC") return `${withSeconds}Z`;
    if (state.timeZone === "JST") return `${withSeconds}+09:00`;
    const offset = -new Date().getTimezoneOffset();
    const sign = offset < 0 ? "-" : "+";
    const abs = Math.abs(offset);
    const pad = n => String(n).padStart(2, "0");
    return `${withSeconds}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  }
  return trimmed;
}

function requireText(value, label) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) {
    throw new Error(`${label}を入力してください。`);
  }
  return trimmed;
}

function requireLines(value, label) {
  const items = lines(value);
  if (!items.length) {
    throw new Error(`${label}を1件以上入力してください。`);
  }
  return items;
}

async function loadPeople() {
  if (isLegacy()) return;
  state.workers = (await api("worker.list")).items;
}

async function loadProjects(selectId, routeSelection = null, historyMode = "replace") {
  state.projects = (await api("project.list")).items;
  const requested = selectId || state.projectId;
  const id = state.projects.some(project => project.record.id === requested)
    ? requested
    : state.projects[0]?.record.id || null;
  if (id) {
    await selectProject(id, routeSelection, historyMode);
  } else {
    state.projectId = null;
    state.taskId = null;
    state.ticketId = null;
    state.snapshot = null;
    state.detail = null;
    state.knowledgeCache.clear();
    state.filters = { workOnly: false, statuses: [], iconKeys: [], workerId: "", query: "" };
    closeDetailModal({ sync: false });
    syncUrl(historyMode);
    render();
  }
}

async function selectProject(id, selection = null, historyMode = "push") {
  generation++;
  watchAbort?.abort();
  if (state.projectId !== id) {
    canvasView.projectId = id;
    canvasView.initialized = false;
    canvasView.userControlled = false;
    state.knowledgeCache.clear();
    closeDetailModal({ sync: false });
    if (panelState.open && (panelState.mode === "knowledge" || panelState.mode === "knowledge-detail")) {
      panelState.mode = "knowledge";
      panelState.knowledgeId = null;
      panelState.knowledgeLoading = false;
    }
  }
  state.projectId = id;
  state.filters.workOnly = loadWorkOnly(id);
  state.taskId = selection ? selection.taskId : null;
  state.ticketId = selection ? selection.ticketId : null;
  state.detail = null;
  state.snapshot = null;
  const epoch = generation;
  const cursor = await refresh(epoch, historyMode);
  if (epoch === generation) watch(epoch, cursor);
}

async function refresh(epoch = generation, historyMode = "replace") {
  if (!state.projectId) {
    syncUrl(historyMode);
    render();
    return 0;
  }
  const snapshot = await api("project.snapshot", { id: state.projectId });
  if (epoch !== generation) return snapshot.cursor;
  if (state.snapshot && snapshot.cursor < state.snapshot.cursor) return state.snapshot.cursor;
  state.snapshot = snapshot;
  state.projects = state.projects.map(project => project.record.id === state.projectId ? snapshot.project : project);

  if (state.ticketId && !findTicketItem(state.ticketId)) {
    state.ticketId = null;
    state.detail = null;
  }
  if (state.ticketId) {
    const owner = findTicketItem(state.ticketId);
    if (owner) state.taskId = owner.taskEntry.task.record.id;
  } else if (state.taskId && !findTaskEntry(state.taskId)) {
    state.taskId = snapshot.tasks[0]?.task.record.id || null;
  }

  const activeTicketId = modalState.open && modalState.ticketId
    ? modalState.ticketId
    : state.ticketId;

  if (activeTicketId && findTicketItem(activeTicketId)) {
    await fetchTicketDetail(activeTicketId, { render: false });
    if (epoch !== generation) return snapshot.cursor;
  } else {
    state.detail = null;
  }

  syncUrl(historyMode);
  render();
  return snapshot.cursor;
}

function detailTarget(ticketId) {
  return isCurrentProtocol() && modalState.open && modalState.kind === "job" && modalState.ticketId === ticketId
    ? modalState.id
    : ticketId;
}

async function fetchTicketDetail(ticketId, { render: renderAfter = true } = {}) {
  if (!ticketId) return;
  const epoch = generation;
  const id = detailTarget(ticketId);
  const detail = await api("ticket.snapshot", { id });
  const selectedTicket = modalState.open ? modalState.ticketId : state.ticketId;
  if (epoch !== generation || selectedTicket !== ticketId || detailTarget(selectedTicket) !== id) return;
  if (state.detail && state.detailId === id && detail.cursor < state.detail.cursor) return;
  state.detail = detail;
  state.detailId = id;
  if (renderAfter && modalState.open) renderDetailModal();
  if (renderAfter && state.view === "kanban") renderKanban();
}

function switchView(view, historyMode = "push") {
  if (!Object.hasOwn(VIEWS, view)) return;
  state.view = view;
  syncUrl(historyMode);
  render();
}

async function watch(epoch, cursor) {
  if (getBridge()?.disableWatch) return;
  watchAbort = new AbortController();
  const controller = watchAbort;
  while (epoch === generation) {
    try {
      const events = await api("events.wait", { project: state.projectId, cursor }, controller.signal);
      cursor = events.cursor;
      if (events.events.length) await refresh(epoch, "replace");
    } catch (error) {
      if (error.name === "AbortError" || epoch !== generation) break;
      connected(false);
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  }
}

async function perform(method, params, ticketIdOverride = null) {
  if (["run.start", "run.finish"].includes(method)) {
    const tid = ticketIdOverride || modalState.ticketId || state.ticketId;
    params = { ...params, ticket_id: tid };
  }
  const result = await api(method, params);
  clearError();
  await refresh(generation, "replace");
  return result;
}

const hscrollUpdaters = [];

function refreshHScrollBars() {
  for (const update of hscrollUpdaters) {
    try {
      update();
    } catch {
      // Ignore layout measurement errors
    }
  }
}

function initHScrollBars() {
  for (const wrap of document.querySelectorAll("[data-hscroll]")) {
    const track = wrap.querySelector("[data-hscroll-track]");
    const prevBtn = wrap.querySelector('[data-hscroll-dir="-1"]');
    const nextBtn = wrap.querySelector('[data-hscroll-dir="1"]');
    if (!track || !prevBtn || !nextBtn) continue;

    const update = () => {
      const btnSpace = (prevBtn.hidden ? 0 : prevBtn.offsetWidth + 2)
        + (nextBtn.hidden ? 0 : nextBtn.offsetWidth + 2);
      const naturalClient = track.clientWidth + btnSpace;
      const overflowing = track.scrollWidth > naturalClient + 1;
      prevBtn.hidden = !overflowing;
      nextBtn.hidden = !overflowing;
      wrap.classList.toggle("is-overflowing", overflowing);
      if (!overflowing) {
        prevBtn.disabled = true;
        nextBtn.disabled = true;
        return;
      }
      const left = track.scrollLeft;
      const maxLeft = Math.max(0, track.scrollWidth - track.clientWidth);
      prevBtn.disabled = left <= 1;
      nextBtn.disabled = left >= maxLeft - 1;
    };

    const scrollStep = dir => {
      const step = Math.max(120, Math.round(track.clientWidth * 0.65));
      if (typeof track.scrollBy === "function") {
        track.scrollBy({ left: dir * step, behavior: "smooth" });
      } else {
        track.scrollLeft += dir * step;
      }
      requestAnimationFrame(update);
      setTimeout(update, 260);
    };

    prevBtn.addEventListener("click", () => scrollStep(-1));
    nextBtn.addEventListener("click", () => scrollStep(1));
    track.addEventListener("scroll", update, { passive: true });

    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(update);
      ro.observe(wrap);
      ro.observe(track);
    }
    if (typeof MutationObserver === "function") {
      const mo = new MutationObserver(() => requestAnimationFrame(update));
      mo.observe(track, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "style", "class"] });
    }

    hscrollUpdaters.push(update);
    requestAnimationFrame(update);
  }
}

/* ================================
   Header & Navigation Rendering
   ================================ */
function renderProjects() {
  const nav = $("projects");
  if (!state.projects.length) {
    nav.replaceChildren(node("span", "project-empty-hint", "＋からProjectを作成"));
    refreshHScrollBars();
    return;
  }
  nav.replaceChildren(...state.projects.map(project => {
    const isActive = project.record.id === state.projectId;
    const button = node("button", "project-tab" + (isActive ? " active" : ""));
    button.type = "button";
    button.title = project.record.name;
    button.setAttribute("aria-current", isActive ? "true" : "false");
    button.append(
      svgIcon("/icons/folder.svg", "sm project-tab-icon"),
      node("span", "project-tab-name", project.record.name),
    );
    button.onclick = () => selectProject(project.record.id, null, "push").catch(showError);
    return button;
  }));
  refreshHScrollBars();
}

function syncTreeDirectionControl() {
  const btn = $("tree-dir-toggle");
  const icon = $("tree-dir-icon");
  const label = $("tree-dir-label");
  if (!btn) return;
  const isVertical = state.treeDirection === "vertical";
  btn.dataset.direction = state.treeDirection;
  btn.setAttribute("aria-pressed", String(isVertical));
  const title = isVertical
    ? "ツリー方向: 縦（上→下）· クリックで横（左→右）に切替"
    : "ツリー方向: 横（左→右）· クリックで縦（上→下）に切替";
  btn.title = title;
  btn.setAttribute("aria-label", title);
  if (label) {
    label.textContent = isVertical ? "縦 ↓" : "横 →";
  }
  if (icon) {
    icon.innerHTML = isVertical
      ? '<rect x="5.5" y="1.5" width="5" height="4" rx="1"/><rect x="2" y="10.5" width="4" height="4" rx="1"/><rect x="10" y="10.5" width="4" height="4" rx="1"/><path d="M8 5.5v2.75M4 8.25h8M4 8.25v2.25M12 8.25v2.25"/>'
      : '<rect x="1.5" y="5.5" width="4" height="5" rx="1"/><rect x="10.5" y="2" width="4" height="4" rx="1"/><rect x="10.5" y="10" width="4" height="4" rx="1"/><path d="M5.5 8h2.75M8.25 4v8M8.25 4h2.25M8.25 12h2.25"/>';
  }
}

function setTreeDirection(nextDir, { persist = true, historyMode = "push", refit = true } = {}) {
  const normalized = normalizeTreeDirection(nextDir, defaultTreeDirection());
  state.treeDirection = normalized;
  state.treeDirectionExplicit = true;
  if (persist) saveTreeDirection(normalized);
  if (refit) {
    canvasView.initialized = false;
    canvasView.userControlled = false;
  }
  syncUrl(historyMode);
  render();
}

function renderHeaderState() {
  document.querySelector(".brand")?.setAttribute("href", profileUrl("/?view=tree"));
  for (const link of $("view-tabs").querySelectorAll("[data-view]")) {
    const view = link.dataset.view;
    link.href = profileUrl(routeUrl({
      view,
      ...(view === "tree" || state.treeDirectionExplicit ? { dir: state.treeDirection } : {}),
      projectId: state.projectId,
      taskId: state.taskId,
      ticketId: state.ticketId,
    }));
    if (view === state.view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
    link.onclick = event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      switchView(view, "push");
    };
  }

  const hasProject = Boolean(state.projectId);
  const readOnly = isReadOnly();
  const isTree = state.view === "tree" && hasProject;
  $("header-canvas-controls").hidden = !isTree;
  $("canvas-legend").hidden = !isTree || !(state.snapshot?.tasks?.length);
  syncTreeDirectionControl();
  $("new-project").disabled = readOnly;
  $("new-project").title = readOnly ? READ_ONLY_TIP : "Projectを作成";
  const welcomeCreate = $("welcome-create");
  if (welcomeCreate) {
    welcomeCreate.disabled = readOnly;
    welcomeCreate.title = readOnly ? READ_ONLY_TIP : "Projectを作成";
  }
  $("new-task").disabled = !hasProject || readOnly;
  $("new-task").title = readOnly ? READ_ONLY_TIP : "Taskを追加";
  $("open-knowledge").disabled = !hasProject;
  $("manage-people").hidden = isLegacy();
  $("new-ticket").disabled = !hasProject || nonTerminalTasks().length === 0 || readOnly;
  $("new-ticket").title = readOnly ? READ_ONLY_TIP : "Ticketを追加";
  syncFilterControls();
  refreshHScrollBars();
}

/* ================================
   Tree View (2x Supersampled Canvas + Crisp Zoom)
   ================================ */
const CANVAS_SUPERSAMPLE = 2;
const SUPPORTS_CSS_ZOOM = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("zoom", "1.5");

function cleanupCanvasController() {
  if (canvasController?.destroy) {
    try {
      canvasController.destroy();
    } catch {
      // Ignore cleanup errors
    }
  }
  canvasController = null;
}

function clampScale(value) {
  return Math.min(CANVAS_MAX_SCALE, Math.max(CANVAS_MIN_SCALE, value));
}

function drawTreeSceneCanvas(canvas, viewport, scene, tx, ty, scale) {
  const vw = Math.max(1, viewport.clientWidth || 720);
  const vh = Math.max(1, viewport.clientHeight || 480);
  const dpr = Math.max(window.devicePixelRatio || 1, 1);
  const renderScale = dpr * CANVAS_SUPERSAMPLE;
  const targetW = Math.max(1, Math.round(vw * renderScale));
  const targetH = Math.max(1, Math.round(vh * renderScale));

  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  canvas.dataset.supersample = String(CANVAS_SUPERSAMPLE);
  canvas.dataset.renderScale = String(renderScale);

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.setTransform(renderScale, 0, 0, renderScale, 0, 0);
  ctx.clearRect(0, 0, vw, vh);

  const styles = getComputedStyle(viewport);
  const bgColor = (styles.getPropertyValue("--bg") || "").trim() || "#f3f6f3";
  const dotColor = (styles.getPropertyValue("--canvas-dot") || "").trim() || "#c9d5ca";
  const edgeColor = (styles.getPropertyValue("--edge-main") || "").trim() || "#6a7a6d";

  // 1. Crisp pan/zoom-synchronized dot grid at 2x DPR
  let gridStep = 18 * scale;
  while (gridStep < 9) gridStep *= 2;
  const startX = ((tx % gridStep) + gridStep) % gridStep;
  const startY = ((ty % gridStep) + gridStep) % gridStep;
  const dotRadius = Math.max(0.85, Math.min(1.4, 0.95 * Math.sqrt(scale)));
  ctx.fillStyle = dotColor;
  ctx.beginPath();
  for (let x = startX; x <= vw + dotRadius; x += gridStep) {
    for (let y = startY; y <= vh + dotRadius; y += gridStep) {
      ctx.moveTo(x + dotRadius, y);
      ctx.arc(x, y, dotRadius, 0, Math.PI * 2);
    }
  }
  ctx.fill();

  // 2. Scene edges, semicircular bridges, open chevron arrowheads, and junction dots at 2x DPR
  ctx.save();
  ctx.translate(tx, ty);
  ctx.scale(scale, scale);

  ctx.strokeStyle = edgeColor;
  ctx.lineWidth = 1.6;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  for (const edge of scene.edges) {
    const pts = edge.points || [];
    if (pts.length < 2) continue;

    // Trim shaft tip by 0.6px so rounded lineCap nests cleanly inside the open chevron apex
    const [prevX, prevY] = pts[pts.length - 2];
    const [endX, endY] = pts[pts.length - 1];
    const edx = endX - prevX;
    const edy = endY - prevY;
    const elen = Math.hypot(edx, edy);
    const ux = elen > 0 ? edx / elen : 1;
    const uy = elen > 0 ? edy / elen : 0;
    const tipX = elen > 0.6 ? endX - ux * 0.6 : endX;
    const tipY = elen > 0.6 ? endY - uy * 0.6 : endY;

    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) {
      const [ax, ay] = pts[i - 1];
      const bx = i === pts.length - 1 ? tipX : pts[i][0];
      const by = i === pts.length - 1 ? tipY : pts[i][1];
      if (ay === by && ax !== bx) {
        const left = Math.min(ax, bx);
        const right = Math.max(ax, bx);
        const matching = scene.bridges.filter(b =>
          b.y === ay
          && b.x > left + b.radius
          && b.x < right - b.radius
          && b.under.from !== edge.from
          && b.under.to !== edge.to,
        );
        if (matching.length) {
          const dir = bx > ax ? 1 : -1;
          matching.sort((u, v) => (u.x - v.x) * dir);
          for (const b of matching) {
            const r = b.radius;
            if (dir > 0) {
              ctx.lineTo(b.x - r, ay);
              ctx.arc(b.x, ay, r, Math.PI, 0, false);
            } else {
              ctx.lineTo(b.x + r, ay);
              ctx.arc(b.x, ay, r, 0, Math.PI, true);
            }
          }
        }
      }
      ctx.lineTo(bx, by);
    }
    ctx.stroke();

    // Open chevron arrowhead (points right in horizontal, down in vertical)
    if (elen > 0) {
      const wingLen = 5.2;
      const wingHalf = 4.4;
      const w1x = tipX - ux * wingLen - uy * wingHalf;
      const w1y = tipY - uy * wingLen + ux * wingHalf;
      const w2x = tipX - ux * wingLen + uy * wingHalf;
      const w2y = tipY - uy * wingLen - ux * wingHalf;
      ctx.beginPath();
      ctx.moveTo(w1x, w1y);
      ctx.lineTo(tipX, tipY);
      ctx.lineTo(w2x, w2y);
      ctx.stroke();
    }
  }

  // Semicircular non-connecting crossing bridges (casing + crisp top arc)
  for (const bridge of scene.bridges) {
    const r = bridge.radius;
    ctx.beginPath();
    ctx.arc(bridge.x, bridge.y, r, Math.PI, 0, false);
    ctx.strokeStyle = bgColor;
    ctx.lineWidth = 6;
    ctx.lineCap = "round";
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(bridge.x, bridge.y, r, Math.PI, 0, false);
    ctx.strokeStyle = edgeColor;
    ctx.lineWidth = 1.7;
    ctx.lineCap = "round";
    ctx.stroke();
  }

  // Branch & merge junction dots
  for (const junction of scene.junctions) {
    ctx.beginPath();
    ctx.arc(junction.x, junction.y, 4.2, 0, Math.PI * 2);
    ctx.fillStyle = edgeColor;
    ctx.fill();
    ctx.strokeStyle = bgColor;
    ctx.lineWidth = 1.8;
    ctx.stroke();
  }

  ctx.restore();
}

function applyCanvasTransform(panLayer, stage, drawCanvas) {
  const tx = Math.round(canvasView.x);
  const ty = Math.round(canvasView.y);
  const scale = Number(canvasView.scale.toFixed(4));
  if (SUPPORTS_CSS_ZOOM) {
    panLayer.style.left = `${tx}px`;
    panLayer.style.top = `${ty}px`;
    stage.style.zoom = String(scale);
    stage.style.transform = "";
  } else {
    panLayer.style.left = "0px";
    panLayer.style.top = "0px";
    stage.style.zoom = "";
    stage.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
  }
  stage.dataset.tx = String(tx);
  stage.dataset.ty = String(ty);
  stage.dataset.scale = String(Number(scale.toFixed(3)));
  $("zoom-label").textContent = `${Math.round(scale * 100)}%`;
  if (typeof drawCanvas === "function") drawCanvas(tx, ty, scale);
}

function computeFitTransform(viewport, scene) {
  const vw = viewport.clientWidth || 720;
  const vh = viewport.clientHeight || 480;
  const pad = vw < 520 ? 12 : 24;
  const usableW = Math.max(120, vw - pad * 2);
  const usableH = Math.max(120, vh - pad * 2);
  const fitScale = clampScale(Math.min(1, usableW / Math.max(1, scene.width), usableH / Math.max(1, scene.height)));
  const scaledW = scene.width * fitScale;
  const scaledH = scene.height * fitScale;
  const x = scaledW < vw ? Math.round((vw - scaledW) / 2) : pad;
  const y = scaledH < vh ? Math.round((vh - scaledH) / 2) : pad;
  return { scale: fitScale, x, y };
}

function computeInitialTransform(viewport, scene) {
  const fitted = computeFitTransform(viewport, scene);
  if (fitted.scale >= 0.75) return fitted;
  const vw = viewport.clientWidth || 720;
  const pad = vw < 520 ? 12 : 20;
  const scale = vw < 460
    ? Math.min(0.92, Math.max(0.75, (vw - pad * 2) / (scene.metrics.cardWidth + 32)))
    : 0.85;
  const clamped = clampScale(scale);
  const scaledW = scene.width * clamped;
  const x = scene.direction === "vertical" && scaledW < vw
    ? Math.round((vw - scaledW) / 2)
    : pad;
  return { scale: clamped, x, y: pad };
}

function renderTree() {
  cleanupCanvasController();
  const scene = treeScene(state.snapshot, { ...currentFilterOptions(), direction: state.treeDirection });

  if (!scene.nodes.length) {
    const wrap = node("div", "empty-overview");
    const msg = state.snapshot?.tasks?.length
      ? "表示条件に一致するTask・Ticketはありません。"
      : "上部のTask追加ボタンから最初のTaskを作成してください。";
    wrap.append(node("p", "", msg));
    if (state.snapshot?.tasks?.length && hasActiveFilters(state.filters)) {
      const reset = node("button", "btn secondary sm", "フィルタをリセット");
      reset.type = "button";
      reset.onclick = resetFilters;
      wrap.append(reset);
    }
    $("view-content").replaceChildren(wrap);
    return;
  }

  if (canvasView.projectId !== state.projectId) {
    canvasView.projectId = state.projectId;
    canvasView.initialized = false;
    canvasView.userControlled = false;
  }

  const viewport = node("div", "tree-viewport");
  viewport.tabIndex = 0;
  viewport.dataset.direction = scene.direction;
  viewport.setAttribute("aria-label", "作業ツリー（ドラッグで移動、ホイールまたはボタンで拡大縮小）");

  const canvas = document.createElement("canvas");
  canvas.className = "tree-canvas";
  canvas.setAttribute("aria-hidden", "true");

  const panLayer = node("div", "tree-pan-layer");
  const stage = node("div", "tree-stage");
  stage.style.width = scene.width + "px";
  stage.style.height = scene.height + "px";
  stage.dataset.direction = scene.direction;
  panLayer.append(stage);

  for (const item of scene.nodes) {
    const isTask = item.kind === "task";
    const record = item.row.record;
    const isSelected = isTask
      ? item.taskId === state.taskId && !state.ticketId
      : item.ticketId === state.ticketId;

    const card = node(
      "div",
      `tree-node ${isTask ? "is-task" : "is-ticket"}${isSelected ? " selected" : ""}`,
    );
    card.setAttribute("role", "button");
    card.tabIndex = 0;
    card.style.left = item.x + "px";
    card.style.top = item.y + "px";
    card.style.width = item.width + "px";
    card.style.height = item.height + "px";
    card.dataset.nodeId = record.id;
    card.dataset.kind = item.kind;

    const top = node("div", "card-top");
    const topLeft = node("div", "card-top-left");
    topLeft.append(statusBadge(record.status), node("span", "card-kind", isTask ? "Task" : "Ticket"));
    top.append(topLeft, copyIdButton(record.id));

    const title = node("h3", "card-title", recordTitle(record));
    title.title = recordTitle(record);

    const person = ticketAssignee(record);
    const done = item.jobs.filter(job => job.record.status === "completed").length;
    const depNote = item.dependsTitles?.length ? ` · 先行 ${item.dependsTitles.length}件` : "";
    const summaryText = isTask
      ? `達成条件 ${(record.criteria || []).length}件 · Ticket ${item.ticketCount}件`
      : `${person} · ${done}/${item.jobs.length} Job${depNote}`;
    const summaryEl = node("p", "card-summary", summaryText);
    summaryEl.title = summaryText;

    const bottom = node("div", "card-bottom");
    if (isTask) {
      bottom.append(node("span", "card-task-foot", `Ticket ${item.ticketCount}件`));
    } else {
      const icons = node("div", "job-icon-row");
      for (const job of visibleJobs(item.jobs)) {
        icons.append(createJobDot(job, {
          interactive: true,
          onClick: clickedJob => openJobDetail(item.taskId, item.ticketId, clickedJob.record.id),
        }));
      }
      bottom.append(icons);
    }

    card.append(top, title, summaryEl, bottom);

    const openCard = () => {
      if (isTask) openTaskDetail(item.taskId);
      else openTicketDetail(item.taskId, item.ticketId);
    };
    card.addEventListener("click", openCard);
    card.addEventListener("keydown", event => {
      if (event.target !== card) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openCard();
      }
    });

    stage.append(card);
  }

  const hint = node("div", "canvas-hint", "ドラッグで移動 · ホイールで拡大縮小 · カードをクリックで詳細");
  viewport.append(canvas, panLayer, hint);
  $("view-content").replaceChildren(viewport);

  const redrawCanvas = (tx = Math.round(canvasView.x), ty = Math.round(canvasView.y), scale = Number(canvasView.scale.toFixed(4))) => {
    drawTreeSceneCanvas(canvas, viewport, scene, tx, ty, scale);
  };

  const applyTransform = () => applyCanvasTransform(panLayer, stage, redrawCanvas);

  let resizeObserver = null;
  if (typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(() => {
      redrawCanvas();
    });
    resizeObserver.observe(viewport);
  }

  const zoomAt = (nextScale, focalX, focalY) => {
    const clamped = clampScale(nextScale);
    const wx = (focalX - canvasView.x) / canvasView.scale;
    const wy = (focalY - canvasView.y) / canvasView.scale;
    canvasView.scale = clamped;
    canvasView.x = focalX - wx * clamped;
    canvasView.y = focalY - wy * clamped;
    canvasView.userControlled = true;
    applyTransform();
  };

  const fitToViewport = () => {
    const fitted = computeFitTransform(viewport, scene);
    canvasView.scale = fitted.scale;
    canvasView.x = fitted.x;
    canvasView.y = fitted.y;
    applyTransform();
  };

  const resetToOneHundred = () => {
    canvasView.scale = 1;
    const vw = viewport.clientWidth || 720;
    const vh = viewport.clientHeight || 480;
    canvasView.x = scene.width < vw ? Math.round((vw - scene.width) / 2) : 16;
    canvasView.y = scene.height < vh ? Math.round((vh - scene.height) / 2) : 16;
    canvasView.userControlled = true;
    applyTransform();
  };

  canvasController = {
    zoomIn: () => zoomAt(canvasView.scale * CANVAS_ZOOM_STEP, viewport.clientWidth / 2, viewport.clientHeight / 2),
    zoomOut: () => zoomAt(canvasView.scale / CANVAS_ZOOM_STEP, viewport.clientWidth / 2, viewport.clientHeight / 2),
    fit: () => {
      canvasView.userControlled = false;
      fitToViewport();
    },
    reset: resetToOneHundred,
    redraw: () => redrawCanvas(),
    destroy: () => {
      resizeObserver?.disconnect();
      resizeObserver = null;
    },
  };

  let drag = null;
  let pinch = null;
  const activePointers = new Map();
  let suppressNextClick = false;

  const beginPinch = () => {
    const pts = [...activePointers.values()];
    if (pts.length < 2) return;
    const [p1, p2] = pts;
    const rect = viewport.getBoundingClientRect();
    const midX = (p1.x + p2.x) / 2 - rect.left;
    const midY = (p1.y + p2.y) / 2 - rect.top;
    const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
    pinch = {
      startDist: dist,
      startScale: canvasView.scale,
      worldX: (midX - canvasView.x) / canvasView.scale,
      worldY: (midY - canvasView.y) / canvasView.scale,
    };
    if (drag?.captured) {
      try { viewport.releasePointerCapture(drag.pointerId); } catch { /* Ignore */ }
    }
    drag = null;
    viewport.classList.add("is-panning");
  };

  const onPointerMove = event => {
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    if (pinch && activePointers.size >= 2) {
      const [p1, p2] = [...activePointers.values()];
      const rect = viewport.getBoundingClientRect();
      const midX = (p1.x + p2.x) / 2 - rect.left;
      const midY = (p1.y + p2.y) / 2 - rect.top;
      const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      const nextScale = clampScale(pinch.startScale * (dist / pinch.startDist));
      canvasView.scale = nextScale;
      canvasView.x = midX - pinch.worldX * nextScale;
      canvasView.y = midY - pinch.worldY * nextScale;
      canvasView.userControlled = true;
      applyTransform();
      return;
    }
    if (!drag || event.pointerId !== drag.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
      drag.moved = true;
      viewport.classList.add("is-panning");
      try {
        viewport.setPointerCapture(event.pointerId);
        drag.captured = true;
      } catch {
        // Ignore
      }
    }
    if (drag.moved) {
      canvasView.x = drag.origX + dx;
      canvasView.y = drag.origY + dy;
      canvasView.userControlled = true;
      applyTransform();
    }
  };

  const finishDrag = event => {
    const hadPinch = Boolean(pinch);
    activePointers.delete(event.pointerId);

    if (pinch) {
      if (activePointers.size >= 2) {
        beginPinch();
        return;
      }
      pinch = null;
      if (activePointers.size === 1) {
        const [[remId, remPt]] = [...activePointers.entries()];
        drag = {
          pointerId: remId,
          startX: remPt.x,
          startY: remPt.y,
          origX: canvasView.x,
          origY: canvasView.y,
          moved: true,
          captured: false,
        };
        return;
      }
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", finishDrag);
      window.removeEventListener("pointercancel", finishDrag);
      viewport.classList.remove("is-panning");
      if (hadPinch) {
        suppressNextClick = true;
        setTimeout(() => { suppressNextClick = false; }, 0);
      }
      return;
    }

    if (!drag || event.pointerId !== drag.pointerId) return;
    const wasMoved = drag.moved;
    if (drag.captured) {
      try {
        viewport.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore
      }
    }
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", finishDrag);
    window.removeEventListener("pointercancel", finishDrag);
    drag = null;
    viewport.classList.remove("is-panning");
    if (wasMoved) {
      suppressNextClick = true;
      setTimeout(() => { suppressNextClick = false; }, 0);
    }
  };

  viewport.addEventListener("pointerdown", event => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    const wasEmpty = activePointers.size === 0;
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (wasEmpty) {
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", finishDrag);
      window.addEventListener("pointercancel", finishDrag);
    }
    if (activePointers.size >= 2) {
      beginPinch();
      return;
    }
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origX: canvasView.x,
      origY: canvasView.y,
      moved: false,
      captured: false,
    };
  });

  viewport.addEventListener("click", event => {
    if (!suppressNextClick) return;
    event.preventDefault();
    event.stopPropagation();
    suppressNextClick = false;
  }, true);

  viewport.addEventListener("wheel", event => {
    event.preventDefault();
    const rect = viewport.getBoundingClientRect();
    const focalX = event.clientX - rect.left;
    const focalY = event.clientY - rect.top;
    const factor = event.ctrlKey
      ? Math.exp(-event.deltaY * 0.008)
      : event.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoomAt(canvasView.scale * factor, focalX, focalY);
  }, { passive: false });

  if (!canvasView.initialized) {
    const init = computeInitialTransform(viewport, scene);
    canvasView.scale = init.scale;
    canvasView.x = init.x;
    canvasView.y = init.y;
    canvasView.initialized = true;
  }
  applyTransform();
}

/* ================================
   Kanban View
   ================================ */
function renderKanban() {
  cleanupCanvasController();
  const columns = kanbanColumns(state.snapshot, state.detail, currentFilterOptions());

  if (!state.snapshot?.tasks?.length) {
    $("view-content").replaceChildren(node("p", "empty-overview", "まだTask・Ticketがありません。上部のTask追加ボタンから作成しましょう。"));
    return;
  }

  const board = node("div", "kanban-board");
  for (const column of columns) {
    const isCollapsed = Boolean(column.collapsible && kanbanCollapsed[column.key]);
    const section = node("section", `kanban-column status-${column.key}${isCollapsed ? " is-collapsed" : ""}`);
    section.dataset.kanbanColumn = column.key;

    const header = node("header", "kanban-column-header");
    const titleGroup = node("div", "kanban-column-title");
    titleGroup.append(
      node("span", `kanban-dot status-${column.key}`),
      node("h3", "", column.label),
      node("span", "kanban-count", String(column.cards.length)),
    );
    header.append(titleGroup);

    if (column.collapsible) {
      const toggle = node("button", "kanban-toggle", isCollapsed ? "展開" : "折りたたむ");
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", String(!isCollapsed));
      toggle.onclick = () => {
        kanbanCollapsed[column.key] = !kanbanCollapsed[column.key];
        renderKanban();
      };
      header.append(toggle);
    }

    section.append(header);

    if (!isCollapsed) {
      const list = node("div", "kanban-cards");
      if (!column.cards.length) {
        list.append(node("p", "kanban-empty", "該当するTicketはありません"));
      } else {
        for (const card of column.cards) {
          const isSelected = card.ticketId === state.ticketId;
          const el = node("div", "kanban-card" + (isSelected ? " selected" : ""));
          el.setAttribute("role", "button");
          el.tabIndex = 0;
          el.dataset.ticketId = card.ticketId;

          const top = node("div", "card-top");
          const topLeft = node("div", "card-top-left");
          const taskPill = node("span", "kanban-task-pill", card.taskTitle);
          taskPill.title = card.taskTitle;
          topLeft.append(statusBadge(card.status), taskPill);
          top.append(topLeft, copyIdButton(card.ticketId));

          const title = node("h4", "card-title", card.title);
          title.title = card.title;

          const midSlot = node("div", "kanban-mid-slot");
          if (card.progress && state.config.protocol === "TTJ/1.1.0") {
            const hasPercent = card.progress.percent !== undefined && card.progress.percent !== null;
            const progRow = node("div", "kanban-progress-row");
            progRow.append(
              node("span", "", card.progress.message || "Run実行中"),
              node("strong", "", hasPercent ? `${card.progress.percent}%` : "実行中"),
            );
            midSlot.append(progRow);
            const bar = node("div", "kanban-progress-bar");
            const fill = node("span", "kanban-progress-fill");
            fill.style.width = `${hasPercent ? Math.max(0, Math.min(100, Number(card.progress.percent))) : 35}%`;
            bar.append(fill);
            midSlot.append(bar);
          } else if (card.hasDependencies) {
            midSlot.append(node("div", "kanban-meta-line", `先行 ${card.dependsIds.length}件`));
          }

          const bottom = node("div", "kanban-card-bottom");
          const icons = node("div", "job-icon-row");
          for (const job of visibleJobs(card.jobs)) {
            icons.append(createJobDot(job, {
              interactive: true,
              onClick: clickedJob => openJobDetail(card.taskId, card.ticketId, clickedJob.record.id),
            }));
          }
          const person = ticketAssignee(card.row.record);
          const assignee = node("span", "kanban-meta-line kanban-assignee", person);
          assignee.title = person;
          bottom.append(icons, assignee, node("span", "kanban-job-count", `${card.jobsCompleted}/${card.jobsTotal}`));

          el.append(top, title, midSlot, bottom);
          el.addEventListener("click", () => openTicketDetail(card.taskId, card.ticketId));
          el.addEventListener("keydown", event => {
            if (event.target !== el) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              openTicketDetail(card.taskId, card.ticketId);
            }
          });
          list.append(el);
        }
      }
      section.append(list);
    }

    board.append(section);
  }

  $("view-content").replaceChildren(board);
}

/* ================================
   List View
   ================================ */
function renderList() {
  cleanupCanvasController();
  const allRows = workRows(state.snapshot, currentFilterOptions());
  const rows = state.listFilter === "all"
    ? allRows
    : allRows.filter(item => item.kind === state.listFilter);

  const shell = node("div", "list-shell");
  const subbar = node("div", "list-subbar");
  for (const [key, label] of [["all", "すべて"], ["task", "Task"], ["ticket", "Ticket"]]) {
    const tab = node("button", "sub-tab" + (state.listFilter === key ? " active" : ""), label);
    tab.type = "button";
    tab.onclick = () => {
      state.listFilter = key;
      renderList();
    };
    subbar.append(tab);
  }
  shell.append(subbar);

  const scroll = node("div", "list-scroll");
  if (!rows.length) {
    const empty = node("div", "empty-overview");
    empty.append(node("p", "", "表示条件に一致するTask・Ticketはありません。"));
    if (hasActiveFilters(state.filters)) {
      const reset = node("button", "btn secondary sm", "フィルタをリセット");
      reset.type = "button";
      reset.onclick = resetFilters;
      empty.append(reset);
    }
    scroll.append(empty);
  } else {
    const compactList = isOrcaPanelMode() || window.innerWidth <= 480;
    const maxListJobs = compactList ? 4 : 8;
    for (const item of rows) {
      const isTask = item.kind === "task";
      const record = item.row.record;
      const rowEl = node("div", `list-row ${isTask ? "is-task" : "is-ticket"}`);
      rowEl.setAttribute("role", "button");
      rowEl.tabIndex = 0;
      rowEl.dataset.kind = item.kind;
      rowEl.dataset.rowId = record.id;

      const head = node("div", "list-row-head");
      const titleEl = node("div", "list-row-title", recordTitle(record));
      titleEl.title = recordTitle(record);
      const actions = node("div", "list-row-actions");
      actions.append(copyIdButton(record.id), node("span", "row-chevron", "›"));
      head.append(statusBadge(record.status), titleEl, actions);

      const foot = node("div", "list-row-foot");
      let sub = "";
      if (isTask) {
        sub = `Task · 達成条件 ${(record.criteria || []).length}件 · Ticket ${item.ticketCount}件`;
      } else {
        const done = item.jobs.filter(job => job.record.status === "completed").length;
        sub = `Ticket · ${ticketAssignee(record)} · ${done}/${item.jobs.length} Job`;
      }
      const subEl = node("div", "list-row-sub", sub);
      subEl.title = sub;

      const jobsSlot = node("div", "list-row-jobs");
      if (!isTask && item.jobs.length) {
        const allVisible = visibleJobs(item.jobs);
        const shown = allVisible.slice(0, maxListJobs);
        const hiddenCount = Math.max(0, item.jobs.length - shown.length);
        const icons = node("div", "job-icon-row");
        for (const job of shown) {
          icons.append(createJobDot(job, {
            interactive: true,
            onClick: clickedJob => openJobDetail(item.taskId, item.ticketId, clickedJob.record.id),
          }));
        }
        jobsSlot.append(icons);
        if (hiddenCount > 0) {
          const more = node("span", "job-more-badge", `+${hiddenCount}`);
          more.title = `他 ${hiddenCount} 件の Job`;
          jobsSlot.append(more);
        }
      }
      foot.append(subEl, jobsSlot);

      rowEl.append(head, foot);
      const activate = () => {
        if (isTask) openTaskDetail(item.taskId);
        else openTicketDetail(item.taskId, item.ticketId);
      };
      rowEl.addEventListener("click", activate);
      rowEl.addEventListener("keydown", event => {
        if (event.target !== rowEl) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          activate();
        }
      });
      scroll.append(rowEl);
    }
  }
  shell.append(scroll);
  $("view-content").replaceChildren(shell);
}

/* ================================
   Timeline View
   ================================ */
function renderTimeline() {
  cleanupCanvasController();
  const allEvents = timelineRows(state.snapshot, { timeZone: state.timeZone });
  const filtering = hasActiveFilters(state.filters);
  const events = filtering
    ? filterTimelineRows(allEvents, state.snapshot, state.filters, state.customIcons)
    : allEvents;

  const scroll = node("div", "timeline-scroll");
  if (!allEvents.length) {
    scroll.append(node("p", "empty-overview", "作成・削除・状態変更の履歴はまだありません。"));
    $("view-content").replaceChildren(scroll);
    return;
  }
  if (!events.length) {
    const empty = node("div", "empty-overview");
    empty.append(node("p", "", "フィルタ条件に一致する履歴はありません。"));
    if (filtering) {
      const reset = node("button", "btn secondary sm", "フィルタをリセット");
      reset.type = "button";
      reset.onclick = resetFilters;
      empty.append(reset);
    }
    scroll.append(empty);
    $("view-content").replaceChildren(scroll);
    return;
  }

  let currentDate = null;
  for (const event of events) {
    if (event.dateLabel !== currentDate) {
      currentDate = event.dateLabel;
      const dateText = event.zoneLabel ? `${currentDate} · ${event.zoneLabel}` : currentDate;
      scroll.append(node("p", "timeline-date", dateText));
    }
    const rowEl = node(event.navigable ? "button" : "div", "timeline-row");
    rowEl.dataset.target = event.targetId;
    const detail = event.jobTitle || event.activity;
    rowEl.title = `${event.title} · ${detail} · ${event.fullLabel}`;
    rowEl.append(
      node("span", "timeline-row-title", event.title),
      node("span", "timeline-row-detail", detail),
    );
    if (event.status) rowEl.append(statusBadge(event.status));
    if (event.navigable) {
      rowEl.type = "button";
      rowEl.onclick = () => {
        if (event.ticketId) openTicketDetail(event.taskId, event.ticketId);
        else openTaskDetail(event.taskId);
      };
    }
    scroll.append(rowEl);
  }

  $("view-content").replaceChildren(scroll);
}

/* ================================
   Detail Modal (Task / Ticket / Job)
   ================================ */
function ensureModalOpen() {
  const dlg = $("detail-modal");
  if (!dlg.open) dlg.showModal();
}

function closeDetailModal({ sync = true, historyMode = "push" } = {}) {
  const wasOpen = modalState.open;
  modalState.open = false;
  modalState.kind = null;
  modalState.id = null;
  modalState.taskId = null;
  modalState.ticketId = null;
  modalState.backStack = [];
  setDetailError(null);
  const dlg = $("detail-modal");
  if (dlg.open) dlg.close();
  if (wasOpen && sync) syncUrl(historyMode);
}

function pushBackState() {
  if (modalState.open && modalState.kind && modalState.id) {
    modalState.backStack.push({
      kind: modalState.kind,
      id: modalState.id,
      taskId: modalState.taskId,
      ticketId: modalState.ticketId,
    });
  }
}

function openTaskDetail(taskId, { pushBack = false, historyMode = "push" } = {}) {
  if (panelState.open) closePanelModal({ sync: false });
  if (pushBack) pushBackState();
  else modalState.backStack = [];
  setDetailError(null);
  state.taskId = taskId;
  state.ticketId = null;
  modalState.open = true;
  modalState.kind = "task";
  modalState.id = taskId;
  modalState.taskId = taskId;
  modalState.ticketId = null;
  syncUrl(historyMode);
  renderDetailModal();
  ensureModalOpen();
}

function openTicketDetail(taskId, ticketId, { pushBack = false, historyMode = "push" } = {}) {
  if (panelState.open) closePanelModal({ sync: false });
  if (pushBack) pushBackState();
  else modalState.backStack = [];
  setDetailError(null);
  const owner = findTicketItem(ticketId);
  const resolvedTaskId = taskId || owner?.taskEntry.task.record.id || state.taskId;
  state.taskId = resolvedTaskId;
  state.ticketId = ticketId;
  modalState.open = true;
  modalState.kind = "ticket";
  modalState.id = ticketId;
  modalState.taskId = resolvedTaskId;
  modalState.ticketId = ticketId;
  syncUrl(historyMode);
  renderDetailModal();
  ensureModalOpen();
  fetchTicketDetail(ticketId).catch(showError);
}

function openJobDetail(taskId, ticketId, jobId, { pushBack = false, historyMode = "push" } = {}) {
  if (panelState.open) closePanelModal({ sync: false });
  setDetailError(null);
  const jobFound = findJobItem(jobId);
  const resolvedTicketId = ticketId || jobFound?.ticketEntry?.ticket?.record?.id || state.ticketId;
  const owner = findTicketItem(resolvedTicketId);
  const resolvedTaskId = taskId || jobFound?.taskEntry?.task?.record?.id || owner?.taskEntry.task.record.id || state.taskId;
  if (pushBack) {
    pushBackState();
  } else {
    modalState.backStack = resolvedTicketId
      ? [{ kind: "ticket", id: resolvedTicketId, taskId: resolvedTaskId, ticketId: resolvedTicketId }]
      : [];
  }
  state.taskId = resolvedTaskId;
  state.ticketId = resolvedTicketId;
  modalState.open = true;
  modalState.kind = "job";
  modalState.id = jobId;
  modalState.taskId = resolvedTaskId;
  modalState.ticketId = resolvedTicketId;
  syncUrl(historyMode);
  renderDetailModal();
  ensureModalOpen();
  if (resolvedTicketId) fetchTicketDetail(resolvedTicketId).catch(showError);
}

function detailSection(label, ...children) {
  const sec = node("section", "detail-section");
  sec.append(node("div", "detail-section-label", label), ...children);
  return sec;
}

function workContextSection(context, actions = []) {
  if (!Array.isArray(context)) context = [];
  if (!context.length && !actions.length) return null;
  const list = node("ul", "detail-criteria");
  for (const text of context) list.append(node("li", "detail-text", text));
  const section = detailSection("作業文脈");
  if (actions.length) {
    const bar = node("div", "modal-actions");
    bar.append(...actions);
    section.append(bar);
  }
  if (context.length) section.append(list);
  return section;
}

function renderTaskModal(taskId) {
  const entry = findTaskEntry(taskId);
  const body = $("detail-modal-body");
  const editBtn = $("detail-edit");
  const delBtn = $("detail-delete");

  if (!entry) {
    $("detail-modal-title").textContent = "Taskが見つかりません";
    $("detail-modal-id").textContent = taskId || "";
    setStatusBadge($("detail-status"), "");
    $("detail-kind").textContent = "Task";
    editBtn.hidden = true;
    delBtn.hidden = true;
    body.replaceChildren(node("p", "detail-text", "このTaskは削除されたか、現在のProjectにありません。"));
    return;
  }

  const task = entry.task;
  const record = task.record;
  const isEnd = terminal(task);
  const readOnly = isReadOnly();
  const deletable = canDeleteTask(state.snapshot, task) && !readOnly;
  const purgeable = canPurgeTask(state.snapshot, task) && !readOnly;

  setStatusBadge($("detail-status"), record.status);
  $("detail-kind").textContent = "Task";
  $("detail-modal-title").textContent = recordTitle(record);
  $("detail-modal-id").textContent = record.id;
  $("detail-copy-id").onclick = () => copyText(record.id, `IDをコピー: ${record.id}`);

  editBtn.hidden = false;
  editBtn.disabled = isEnd || readOnly;
  editBtn.title = readOnly ? READ_ONLY_TIP : isEnd ? "終了済みのTaskは編集できません" : "Taskを編集";
  editBtn.onclick = () => openEditTaskDialog(task);

  delBtn.hidden = false;
  delBtn.disabled = !deletable;
  delBtn.title = readOnly ? READ_ONLY_TIP : deletable ? "削除" : "Taskと配下を完了または中止にしてから削除できます";
  delBtn.onclick = () => openDeleteTaskDialog(task);

  const sections = [];
  if ((record.criteria || []).length) {
    const ul = node("ul", "detail-criteria");
    for (const c of record.criteria) ul.append(node("li", "", c));
    sections.push(detailSection("完了条件", ul));
  }

  if (record.deadline) {
    sections.push(detailSection("期限", node("p", "detail-text", formatTimestamp(record.deadline, state.timeZone))));
  }

  if (record.resume) {
    sections.push(detailSection("再開条件", node("p", "detail-text", record.resume)));
  }

  const evidence = task.constraints?.completion_evidence || record.result;
  if (evidence) {
    sections.push(detailSection("結果・完了の根拠", node("p", "detail-text", evidence)));
  }

  // Child Tickets section with `+` header action
  const ticketSection = node("section", "detail-section");
  const ticketHeader = node("div", "section-header-row");
  const childTickets = entry.tickets || [];
  ticketHeader.append(node("div", "detail-section-label", `Ticket（${childTickets.length}件）`));
  const plusTicketBtn = node("button", "tool-btn sm");
  plusTicketBtn.type = "button";
  plusTicketBtn.disabled = isEnd || readOnly;
  plusTicketBtn.title = readOnly ? READ_ONLY_TIP : isEnd ? "終了済みTaskへはTicketを追加できません" : "配下Ticketを追加";
  plusTicketBtn.setAttribute("aria-label", "配下Ticketを追加");
  plusTicketBtn.append(svgIcon("/icons/plus.svg", "sm"));
  plusTicketBtn.onclick = () => openNewTicketDialog(record.id);
  ticketHeader.append(plusTicketBtn);
  ticketSection.append(ticketHeader);

  if (childTickets.length) {
    const list = node("div", "modal-row-list");
    for (const item of childTickets) {
      const tr = item.ticket.record;
      const rowEl = node("div", "modal-item-row");
      rowEl.setAttribute("role", "button");
      rowEl.tabIndex = 0;
      rowEl.append(
        statusBadge(tr.status),
        node("span", "modal-item-title", recordTitle(tr)),
        copyIdButton(tr.id),
        node("span", "row-chevron", "›"),
      );
      rowEl.onclick = () => openTicketDetail(record.id, tr.id, { pushBack: true });
      rowEl.onkeydown = e => {
        if (e.target === rowEl && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          openTicketDetail(record.id, tr.id, { pushBack: true });
        }
      };
      list.append(rowEl);
    }
    ticketSection.append(list);
  } else {
    ticketSection.append(node("p", "detail-text", "まだTicketがありません。右上の＋から追加できます。"));
  }
  sections.push(ticketSection);

  // Task Actions
  const actions = node("div", "modal-actions");
  const pauseBtn = node("button", "btn secondary sm", record.status === "paused" ? "保留を解除" : "保留");
  pauseBtn.type = "button";
  pauseBtn.disabled = isEnd || readOnly;
  if (readOnly) pauseBtn.title = READ_ONLY_TIP;
  pauseBtn.onclick = () => setTaskPaused(task, pauseBtn);

  const completeBtn = node("button", "btn primary sm", "Taskを完了");
  completeBtn.type = "button";
  completeBtn.disabled = isEnd || readOnly;
  if (readOnly) completeBtn.title = READ_ONLY_TIP;
  completeBtn.onclick = () => setTaskStatus(task, completeBtn, "completed", "Taskを完了しました");

  const cancelBtn = node("button", "btn danger sm", "中止");
  cancelBtn.type = "button";
  cancelBtn.disabled = isEnd || readOnly;
  if (readOnly) cancelBtn.title = READ_ONLY_TIP;
  cancelBtn.onclick = () => openCancelTaskDialog(task);

  actions.append(pauseBtn, completeBtn, cancelBtn);
  sections.push(detailSection("操作", actions));

  // Delete & Purge footer
  const deleteBar = node("div", "modal-footer-bar");
  const delAction = node("button", "btn danger sm", "削除");
  delAction.type = "button";
  delAction.disabled = !deletable;
  delAction.title = deletable ? "履歴と依存参照を残して一覧から除外します" : "Taskと配下をすべて完了・中止にしてから削除できます";
  delAction.onclick = () => openDeleteTaskDialog(task);

  const purgeAction = node("button", "btn danger sm", "完全削除");
  purgeAction.type = "button";
  purgeAction.disabled = !purgeable;
  purgeAction.title = purgeable
    ? "このTaskと配下のTicket・Job・RunをDBから完全削除します"
    : "配下すべて終端・稼働Runなし・他Taskからの参照なしの時のみ利用できます";
  purgeAction.onclick = () => openPurgeTaskDialog(task);

  deleteBar.append(delAction, purgeAction);
  sections.push(deleteBar);

  body.replaceChildren(...sections);
}

function renderTicketModal(ticketId) {
  const found = findTicketItem(ticketId);
  const body = $("detail-modal-body");
  const editBtn = $("detail-edit");
  const delBtn = $("detail-delete");
  const liveDetail = state.detailId === ticketId ? state.detail : null;
  const ticket = liveDetail?.ticket || found?.ticketEntry?.ticket;

  if (!ticket) {
    $("detail-modal-title").textContent = "Ticketが見つかりません";
    $("detail-modal-id").textContent = ticketId || "";
    setStatusBadge($("detail-status"), "");
    $("detail-kind").textContent = "Ticket";
    editBtn.hidden = true;
    delBtn.hidden = true;
    body.replaceChildren(node("p", "detail-text", "このTicketは削除されたか、現在のProjectにありません。"));
    return;
  }

  const record = ticket.record;
  const isEnd = terminal(ticket);
  const readOnly = isReadOnly();
  const taskId = found?.taskEntry?.task?.record?.id || modalState.taskId;
  const liveJob = liveDetail?.job || null;
  const liveRun = liveDetail?.run || null;
  const snapshotJobs = found?.ticketEntry?.jobs || (record.jobs || []).map(j => ({ record: j }));

  setStatusBadge($("detail-status"), record.status);
  $("detail-kind").textContent = "Ticket";
  $("detail-modal-title").textContent = recordTitle(record);
  $("detail-modal-id").textContent = record.id;
  $("detail-copy-id").onclick = () => copyText(record.id, `IDをコピー: ${record.id}`);

  editBtn.hidden = false;
  editBtn.disabled = isEnd || readOnly;
  editBtn.title = readOnly ? READ_ONLY_TIP : isEnd ? "終了済みのTicketは編集できません" : "Ticketを編集";
  editBtn.onclick = () => openEditTicketDialog(ticket);

  delBtn.hidden = false;
  delBtn.disabled = !isEnd || readOnly;
  delBtn.title = readOnly ? READ_ONLY_TIP : isEnd ? "削除" : "完了または中止にしてから削除できます";
  delBtn.onclick = () => openDeleteTicketDialog(ticket);

  const sections = [];

  // Job list
  const jobList = node("div", "modal-row-list");
  for (const job of snapshotJobs) {
    const isCurrent = liveJob?.record?.id === job.record.id
      || (!isLegacy() && !liveJob && ["doing", "waiting", "blocked"].includes(job.record.status));
    const rowEl = node("div", "modal-item-row" + (isCurrent ? " is-active" : ""));
    rowEl.setAttribute("role", "button");
    rowEl.tabIndex = 0;
    rowEl.dataset.jobRow = job.record.id;
    rowEl.append(
      createJobDot(job, { interactive: false }),
      statusBadge(job.record.status),
      node("span", "modal-item-title", recordTitle(job.record)),
      copyIdButton(job.record.id),
      node("span", "row-chevron", "›"),
    );
    const goJob = () => openJobDetail(taskId, ticketId, job.record.id, { pushBack: true });
    rowEl.onclick = goJob;
    rowEl.onkeydown = e => {
      if (e.target === rowEl && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        goJob();
      }
    };
    jobList.append(rowEl);
  }
  sections.push(detailSection("Job一覧 · 上から順に実行", jobList));
  if (!isEnd && !record.appended && isCurrentProtocol()) {
    const append = node("button", "btn secondary sm", "末尾にJobを追加");
    append.type = "button";
    append.disabled = readOnly;
    if (readOnly) append.title = READ_ONLY_TIP;
    append.onclick = () => openAppendJobDialog(ticket);
    jobList.append(append);
  }

  // Current Job and Run controls
  if (liveJob && isLegacy()) {
    const activity = node("div", "modal-row-list");
    const current = node("div", "modal-item-row");
    current.append(statusBadge(liveJob.record.status), node("span", "modal-item-title", recordTitle(liveJob.record)));
    activity.append(current);
    if (liveRun) {
      const runStatus = liveRun.active ? "実行中" : liveRun.record.ended ? "終了" : "停止・未確認";
      activity.append(node("p", "detail-text", `Run · ${runStatus} · ${liveRun.record.id}`));
    } else {
      activity.append(node("p", "detail-text", "実行履歴はありません。"));
    }
    sections.push(detailSection("現在のJob", activity));
  } else if (liveJob) {
    const runCard = node("div", "run-card");
    const runHeader = node("div", "run-card-header");
    const runTitle = node("div", "run-card-title");
    runTitle.append(
      createJobDot(liveJob, { interactive: false }),
      node("span", "", recordTitle(liveJob.record)),
    );
    runHeader.append(runTitle, statusBadge(liveJob.record.status));
    runCard.append(runHeader);

    if ((liveJob.record.criteria || []).length) {
      const ul = node("ul", "detail-criteria");
      for (const c of liveJob.record.criteria) ul.append(node("li", "", c));
      runCard.append(ul);
    }

    const active = Boolean(liveRun?.active);
    const held = liveDetail?.task?.record?.status === "paused"
      || ["paused", "blocked"].includes(record.status)
      || ["paused", "blocked"].includes(liveJob.record.status)
      || liveRun?.constraints?.stop_requested;
    const runPrepared = liveJob.record.run === true;
    const runStatus = active ? "Run実行中" : liveRun ? "Run終了" : "Run未開始";
    if (held || runPrepared) {
      runCard.append(node("p", "detail-text", held ? "停止・保留の状態を確認してください。" : runStatus));
    }

    const execActions = node("div", "modal-actions");
    const statusAction = createJobStatusButton(liveJob, liveRun);
    if (statusAction) execActions.append(statusAction);
    if (runPrepared) {
      const startBtn = node("button", "btn primary sm", "Runを開始");
      startBtn.type = "button";
      startBtn.disabled = readOnly || active || held || !["todo", "doing"].includes(liveJob.record.status) || !["todo", "doing"].includes(record.status);
      if (readOnly) startBtn.title = READ_ONLY_TIP;
      startBtn.onclick = () => startRunFlow(liveDetail, ticketId, startBtn);

      const finishBtn = node("button", "btn secondary sm", "Runを終了");
      finishBtn.type = "button";
      finishBtn.disabled = readOnly || !active;
      if (readOnly) finishBtn.title = READ_ONLY_TIP;
      finishBtn.onclick = () => openFinishRunDialog(liveRun, ticketId);
      execActions.append(startBtn, finishBtn);
    }
    runCard.append(execActions);

    sections.push(detailSection("現在Jobの実行", runCard));
  }

  const contextActions = [];
  if (!readOnly && !isEnd) {
    const knowledge = node("button", "btn secondary sm", "Knowledgeを選択");
    knowledge.type = "button";
    knowledge.onclick = () => openTicketKnowledgeDialog(ticket);
    contextActions.push(knowledge);
    const task = found?.taskEntry.task;
    if (task && !terminal(task)) {
      const handoffs = node("button", "btn secondary sm", "申し送りを編集");
      handoffs.type = "button";
      handoffs.onclick = () => openTicketHandoffDialog(ticket, task);
      contextActions.push(handoffs);
    }
  }
  const context = workContextSection(liveDetail?.context, contextActions);
  if (context) sections.push(context);

  // Metadata sections
  if (record.resume) {
    sections.push(detailSection("再開条件", node("p", "detail-text", record.resume)));
  }
  if ((record.refs || []).length) {
    const refText = record.refs.map(ref => {
      const target = findTicketItem(ref.ticket_id)?.ticketEntry.ticket.record;
      return [target ? recordTitle(target) : ref.ticket_id, ref.kind, ref.note].filter(Boolean).join(" · ");
    }).join("\n");
    sections.push(detailSection("関連参照", node("p", "detail-text", refText)));
  }
  if ((record.artifacts || []).length) {
    sections.push(detailSection("成果物", node("p", "detail-text", record.artifacts.join("\n"))));
  }
  if (isLegacy() && record.handoffs?.length) {
    const handoffs = node("ul", "detail-criteria");
    for (const handoff of record.handoffs) handoffs.append(node("li", "", handoff));
    sections.push(detailSection("引き継ぎ（Handoff）", handoffs));
  }
  if (record.cancel_reason) {
    sections.push(detailSection("中止理由", node("p", "detail-text", record.cancel_reason)));
  }

  sections.push(detailSection("担当", node("p", "detail-text", ticketAssignee(record))));

  const depends = record.depends || [];
  if (depends.length) {
    const depList = node("div", "modal-row-list");
    for (const depId of depends) {
      const depFound = findTicketItem(depId);
      if (depFound) {
        const depRec = depFound.ticketEntry.ticket.record;
        const depRow = node("div", "modal-item-row");
        depRow.setAttribute("role", "button");
        depRow.tabIndex = 0;
        depRow.append(
          statusBadge(depRec.status),
          node("span", "modal-item-title", recordTitle(depRec)),
          node("span", "row-chevron", "›"),
        );
        depRow.onclick = () => openTicketDetail(depFound.taskEntry.task.record.id, depId, { pushBack: true });
        depList.append(depRow);
      } else {
        depList.append(node("p", "detail-text", depId));
      }
    }
    sections.push(detailSection("先行Ticket", depList));
  }

  // Footer actions
  const footerBar = node("div", "modal-footer-bar");
  const leftFooter = node("div", "modal-actions");
  const watchBtn = node("button", "btn secondary sm", "端末監視コマンドをコピー");
  watchBtn.type = "button";
  watchBtn.onclick = () => {
    const command = `${state.config.watch_prefix} watch ${record.id} --osc7501`;
    copyText(command, "端末監視コマンドをコピーしました");
  };
  if (state.config.watch_prefix) leftFooter.append(watchBtn);

  const rightFooter = node("div", "modal-actions");
  if (!isEnd) {
    const cancelBtn = node("button", "btn danger sm", "中止");
    cancelBtn.type = "button";
    cancelBtn.disabled = readOnly;
    if (readOnly) cancelBtn.title = READ_ONLY_TIP;
    cancelBtn.onclick = () => openCancelTicketDialog(ticket);
    rightFooter.append(cancelBtn);
  }
  const deleteTicketBtn = node("button", "btn danger sm", "削除");
  deleteTicketBtn.type = "button";
  deleteTicketBtn.disabled = !isEnd || readOnly;
  deleteTicketBtn.title = readOnly ? READ_ONLY_TIP : isEnd ? "履歴と依存参照を保持して一覧から除外します" : "完了または中止にしてから削除できます";
  deleteTicketBtn.onclick = () => openDeleteTicketDialog(ticket);
  rightFooter.append(deleteTicketBtn);

  footerBar.append(leftFooter, rightFooter);
  sections.push(footerBar);

  body.replaceChildren(...sections);

}

function renderJobModal(jobId) {
  const found = findJobItem(jobId);
  const body = $("detail-modal-body");
  $("detail-edit").hidden = true;
  $("detail-delete").hidden = true;

  const liveDetail = state.detailId === detailTarget(modalState.ticketId) ? state.detail : null;
  const liveJob = liveDetail?.job?.record?.id === jobId ? liveDetail.job : null;
  const job = liveJob || found?.job;

  if (!job) {
    $("detail-modal-title").textContent = "Jobが見つかりません";
    $("detail-modal-id").textContent = jobId || "";
    setStatusBadge($("detail-status"), "");
    $("detail-kind").textContent = "Job";
    body.replaceChildren(node("p", "detail-text", "このJobは削除されたか、現在のProjectにありません。"));
    return;
  }

  const record = job.record;

  setStatusBadge($("detail-status"), record.status);
  $("detail-kind").textContent = "Job";
  $("detail-modal-title").textContent = recordTitle(record);
  $("detail-modal-id").textContent = record.id;
  $("detail-copy-id").onclick = () => copyText(record.id, `IDをコピー: ${record.id}`);

  const sections = [];

  const currentJob = found?.ticketEntry.jobs.find(candidate => !terminal(candidate));
  if (liveJob && currentJob?.record.id === jobId) {
    const statusAction = createJobStatusButton(liveJob, liveDetail.run);
    if (statusAction) {
      const actions = node("div", "modal-actions");
      actions.append(statusAction);
      sections.push(actions);
    }
  }

  const context = workContextSection(liveDetail?.context);
  if (context) sections.push(context);

  if (record.instructions) {
    sections.push(detailSection("手順", node("p", "detail-text", record.instructions)));
  }

  if ((record.criteria || []).length) {
    const ul = node("ul", "detail-criteria");
    for (const c of record.criteria) ul.append(node("li", "", c));
    sections.push(detailSection("完了条件", ul));
  }

  if (record.resume) {
    sections.push(detailSection("再開条件", node("p", "detail-text", record.resume)));
  }

  if (record.result) {
    sections.push(detailSection("結果", node("p", "detail-text", record.result)));
  }

  const runs = isLegacy()
    ? (liveDetail?.runs_by_job?.[jobId] || []).map(run => ({ ...run.record, active: run.active }))
    : [...(record.runs || [])];
  if (!isLegacy() && liveDetail?.run && liveJob && !runs.some(r => r.id === liveDetail.run.record.id)) {
    runs.push({ ...liveDetail.run.record, active: liveDetail.run.active, progress: liveDetail.run.progress });
  }
  if (runs.length) {
    const runList = node("div", "modal-row-list");
    for (const run of runs) {
      const item = node("div", "run-history-item");
      const top = node("div", "run-history-top");
      const stateLabel = run.active ? "実行中" : run.ended || run.finished_at ? `終了（${run.result || "完了"}）` : "停止・未確認";
      top.append(node("span", "", stateLabel), node("span", "modal-id", run.id || ""));
      item.append(top);
      const startedStr = run.started || run.started_at ? formatTimestamp(run.started || run.started_at, state.timeZone) : "";
      const endedStr = run.ended || run.finished_at ? formatTimestamp(run.ended || run.finished_at, state.timeZone) : "";
      const infoParts = [
        Array.isArray(run.actor) ? run.actor.join(" · ") : "",
        run.progress?.percent !== undefined && run.progress?.percent !== null ? `進捗 ${run.progress.percent}%` : "",
        run.progress?.message || "",
        startedStr ? `開始 ${startedStr}` : "",
        endedStr ? `終了 ${endedStr}` : "",
      ].filter(Boolean);
      if (infoParts.length) item.append(node("p", "detail-text", infoParts.join(" · ")));
      runList.append(item);
    }
    sections.push(detailSection(`実行履歴（${runs.length}件）`, runList));
  } else if (record.run === true) {
    sections.push(detailSection("実行履歴", node("p", "detail-text", "まだ実行履歴はありません。")));
  }

  body.replaceChildren(...sections);
}

function renderDetailModal() {
  if (!modalState.open) return;
  $("detail-back").hidden = modalState.backStack.length === 0;
  if (modalState.kind === "task") renderTaskModal(modalState.id);
  else if (modalState.kind === "ticket") renderTicketModal(modalState.id);
  else if (modalState.kind === "job") renderJobModal(modalState.id);
}

/* ================================
   Panel Modal: Settings / Knowledge / People
   ================================ */
function setPanelError(error) {
  const el = $("panel-error");
  if (!error) {
    el.hidden = true;
    el.textContent = "";
  } else {
    el.textContent = error?.message || String(error);
    el.hidden = false;
  }
}

function openPanelModal(mode, extra = {}) {
  if (modalState.open) closeDetailModal({ sync: false });
  const historyMode = extra.historyMode ?? "push";
  panelState.open = true;
  panelState.mode = mode;
  panelState.knowledgeId = extra.knowledgeId || null;
  panelState.knowledgeLoading = Boolean(extra.knowledgeLoading);
  setPanelError(null);
  syncUrl(historyMode);
  renderPanelModal();
  const dlg = $("panel-modal");
  if (!dlg.open) dlg.showModal();
}

function closePanelModal({ sync = true, historyMode = "push" } = {}) {
  const wasOpen = panelState.open;
  panelState.open = false;
  panelState.mode = null;
  panelState.knowledgeId = null;
  panelState.knowledgeLoading = false;
  setPanelError(null);
  const dlg = $("panel-modal");
  if (dlg.open) dlg.close();
  if (wasOpen && sync) syncUrl(historyMode);
}

function findTimelineKnowledgeFallback(knowledgeId) {
  if (!knowledgeId || !state.snapshot?.timeline?.length) return null;
  const rows = orderedTimelineEvents(state.snapshot);
  for (const ev of rows) {
    if (ev.target !== knowledgeId) continue;
    const rec = ev.to?.record || ev.from?.record;
    if (rec) {
      return {
        record: { id: knowledgeId, ...rec },
        revision: ev.to?.revision ?? ev.from?.revision ?? null,
        fromTimelineFallback: true,
      };
    }
  }
  return null;
}

function resolveKnowledgeEntry(knowledgeId) {
  if (!knowledgeId) return null;
  const inSnapshot = (state.snapshot?.knowledge || []).find(k => k.record.id === knowledgeId);
  if (inSnapshot) return inSnapshot;
  if (state.knowledgeCache.has(knowledgeId)) return state.knowledgeCache.get(knowledgeId);
  return findTimelineKnowledgeFallback(knowledgeId);
}

async function fetchKnowledgeDetail(knowledgeId) {
  if (!knowledgeId) return null;
  const epoch = generation;
  let entry = null;
  try {
    entry = await api("knowledge.get", { id: knowledgeId });
  } catch {
    try {
      entry = await api("knowledge.get", { id: knowledgeId, include_deleted: true });
    } catch {
      entry = null;
    }
  }
  if (epoch !== generation) return null;
  if (entry?.record) {
    state.knowledgeCache.set(knowledgeId, entry);
  }
  if (panelState.open && panelState.mode === "knowledge-detail" && panelState.knowledgeId === knowledgeId) {
    panelState.knowledgeLoading = false;
    renderPanelModal();
  }
  return entry;
}

function openKnowledgeDetail(knowledgeId, { historyMode = "push" } = {}) {
  const inSnapshot = (state.snapshot?.knowledge || []).some(k => k.record.id === knowledgeId);
  const needsFetch = Boolean(knowledgeId) && !inSnapshot;
  openPanelModal("knowledge-detail", {
    knowledgeId,
    knowledgeLoading: needsFetch && !state.knowledgeCache.has(knowledgeId),
    historyMode,
  });
  if (needsFetch) {
    fetchKnowledgeDetail(knowledgeId).catch(() => {
      if (panelState.open && panelState.mode === "knowledge-detail" && panelState.knowledgeId === knowledgeId) {
        panelState.knowledgeLoading = false;
        renderPanelModal();
      }
    });
  }
}

function segmentedControl(items, currentValue, onSelect) {
  const wrap = node("div", "segmented-control");
  for (const [value, label] of items) {
    const btn = node("button", "segmented-btn" + (value === currentValue ? " is-selected" : ""), label);
    btn.type = "button";
    btn.dataset.value = value;
    btn.setAttribute("aria-pressed", String(value === currentValue));
    btn.onclick = () => onSelect(value);
    wrap.append(btn);
  }
  return wrap;
}

function renderSettingsPanel() {
  $("panel-modal-title").textContent = "設定";
  $("panel-back").hidden = true;
  $("panel-badge").hidden = true;
  $("panel-actions").replaceChildren();

  const sections = [];

  if (state.config.profiles?.length) {
    const select = node("select", "btn secondary");
    select.setAttribute("aria-label", "Core プロファイル");
    const status = node("p", "helper", connectionStatus);
    status.id = "profile-connection-status";
    for (const profile of state.config.profiles) {
      const option = node("option", "", profile.label);
      option.value = profile.id;
      select.append(option);
    }
    select.value = state.config.profile;
    select.disabled = leavingProfile;
    select.onchange = () => {
      if (select.value === state.config.profile || leavingProfile) return;
      const profile = select.value;
      const next = profileUrl(routeUrl({ view: state.view, modal: "settings" }), profile);
      leavingProfile = true;
      pauseApp();
      connectionStatus = "切替中";
      state.projects = [];
      state.projectId = state.taskId = state.ticketId = null;
      state.snapshot = state.detail = null;
      render();
      $("panel-modal").querySelector('[aria-label="Core プロファイル"]').value = profile;
      location.replace(next);
    };
    sections.push(detailSection("Core プロファイル", select, status));
  } else {
    const help = isOrcaPanelMode()
      ? "接続先はサーバーの「起動設定」にある「--home パス」で指定できます。"
      : "このサーバーは接続先が固定されています。設定から切り替えるには、サーバー起動時に --profiles で接続先を登録してください。";
    sections.push(detailSection("Core プロファイル", node("p", "helper", help)));
  }

  // 1. Theme
  sections.push(detailSection(
    "テーマ",
    segmentedControl([
      ["system", "システムに合わせる"],
      ["light", "ライト"],
      ["dark", "ダーク"],
    ], state.themeMode, mode => applyTheme(mode)),
  ));

  // 2. TimeZone
  sections.push(detailSection(
    "日時の表示タイムゾーン",
    segmentedControl(
      Object.entries(TIME_ZONES),
      state.timeZone,
      tz => applyTimeZone(tz),
    ),
  ));

  // 3. Connection Info (host config read-only)
  const infoList = node("div", "info-kv-list");
  const addInfo = (label, value, copyable = false) => {
    const row = node("div", "info-kv-row");
    row.append(node("span", "info-kv-label", label), node("span", "info-kv-val", value));
    if (copyable) {
      const btn = node("button", "btn secondary sm", "コピー");
      btn.type = "button";
      btn.onclick = () => copyText(value, `${label}をコピーしました`);
      row.append(btn);
    }
    infoList.append(row);
  };
  const readOnly = isReadOnly();
  const authEnabled = Boolean(state.config.authEnabled);
  const allowHosts = Array.isArray(state.config.allowHosts) ? state.config.allowHosts : [];
  addInfo("プロトコル", state.config.protocol || CURRENT_PROTOCOL);
  addInfo("管理主体（actor）", state.config.actor || "ttjweb");
  addInfo("接続モード", readOnly ? "読み取り専用（Read-only）" : "読み書き可能");
  addInfo("トークン認証", authEnabled ? "有効" : "無効（ローカル / Tailnet 限定）");
  addInfo("許可ホスト", allowHosts.length ? allowHosts.join(", ") : "ローカルのみ（127.0.0.1 / localhost）");
  if (state.config.watch_prefix) addInfo("OSC 7501 監視コマンド", state.config.watch_prefix, true);

  const connChildren = [infoList];
  if (readOnly && !isLegacy()) {
    connChildren.unshift(node("p", "helper", "このサーバーは --read-only で起動されているため、作成・編集・削除・実行操作は無効化されています。"));
  }
  if (authEnabled && !isOrcaPanelMode()) {
    const logoutRow = node("div", "modal-actions");
    const logoutBtn = node("button", "btn secondary sm", "ログアウト");
    logoutBtn.type = "button";
    logoutBtn.onclick = async () => {
      try {
        await fetch("/api/auth/logout", { method: "POST" });
      } finally {
        location.reload();
      }
    };
    logoutRow.append(logoutBtn);
    connChildren.push(logoutRow);
  }
  sections.push(detailSection("接続情報（ホスト設定の確認）", ...connChildren));

  // 4. Job Icon Key Gallery (standard + user custom keys)
  const iconSec = node("section", "detail-section");
  const iconHead = node("div", "section-header-row");
  iconHead.append(node("div", "detail-section-label", "Job アイコンキー一覧"));
  const addIconBtn = node("button", "btn primary sm", "＋ アイコンキーを追加");
  addIconBtn.id = "add-custom-icon-btn";
  addIconBtn.type = "button";
  addIconBtn.onclick = () => openCustomIconDialog(null);
  iconHead.append(addIconBtn);
  iconSec.append(iconHead);

  const gallery = node("div", "icon-gallery");
  for (const opt of JOB_ICON_OPTIONS) {
    const row = node("div", "icon-gallery-row");
    const preview = createJobDot({ record: { status: "completed", title: opt.value }, display: { icon: opt.value } }, { interactive: false });
    const desc = opt.label.includes("—") ? opt.label.split("—")[1].trim() : opt.label;
    const filename = (DEFAULT_ICONS[opt.value] || "").split("/").pop();
    row.append(
      preview,
      node("span", "icon-gallery-key", opt.value),
      node("span", "icon-gallery-desc", desc),
      node("span", "icon-gallery-path", filename),
    );
    gallery.append(row);
  }

  for (const [key, entry] of Object.entries(state.customIcons).sort(([a], [b]) => a.localeCompare(b))) {
    const row = node("div", "icon-gallery-row");
    row.dataset.customIconKey = key;
    const preview = createJobDot({ record: { status: "completed", title: key }, display: { icon: key } }, { interactive: false });
    const desc = entry.label || "カスタムアイコン";
    const sourceLabel = entry.sourceName || (entry.src.startsWith("data:image/png") ? "upload.png" : entry.src.startsWith("data:image/svg") ? "upload.svg" : entry.src.split("/").pop());
    const actions = node("div", "icon-gallery-actions");

    const editBtn = node("button", "btn secondary sm", "編集");
    editBtn.type = "button";
    editBtn.onclick = () => openCustomIconDialog(key);

    const delBtn = node("button", "btn danger sm", "削除");
    delBtn.type = "button";
    delBtn.onclick = () => openDeleteCustomIconDialog(key);

    actions.append(editBtn, delBtn);
    row.append(
      preview,
      node("span", "icon-gallery-key", key),
      node("span", "icon-gallery-badge", "カスタム"),
      node("span", "icon-gallery-desc", desc),
      node("span", "icon-gallery-path", sourceLabel),
      actions,
    );
    gallery.append(row);
  }

  iconSec.append(gallery);
  sections.push(iconSec);

  // 5. Project & Worker Management shortcuts
  const mgmtWrap = node("div", "modal-actions");
  const project = state.snapshot?.project;
  const projectDeletable = Boolean(project) && canDeleteProject(state.snapshot) && !readOnly;

  const renameBtn = node("button", "btn secondary sm", "Project名を変更");
  renameBtn.type = "button";
  renameBtn.disabled = !project || readOnly;
  if (readOnly) renameBtn.title = READ_ONLY_TIP;
  renameBtn.onclick = () => openRenameProjectDialog();

  const deleteProjBtn = node("button", "btn danger sm", "Projectを削除");
  deleteProjBtn.type = "button";
  deleteProjBtn.disabled = !project || !projectDeletable;
  deleteProjBtn.title = readOnly
    ? READ_ONLY_TIP
    : !project
      ? "Projectが選択されていません"
      : projectDeletable
        ? "このProjectを削除します"
        : "配下のTask・Ticketをすべて完了または中止にしてから削除できます";
  deleteProjBtn.onclick = () => openDeleteProjectDialog(project);

  const peopleBtn = node("button", "btn secondary sm", "Worker 管理を開く");
  peopleBtn.type = "button";
  peopleBtn.onclick = () => openPeoplePanel();

  mgmtWrap.append(renameBtn, deleteProjBtn);
  if (!isLegacy()) mgmtWrap.append(peopleBtn);
  const mgmtLabel = project
    ? `Project・作業主体管理（選択中: ${project.record.name}）`
    : "Project・作業主体管理";
  sections.push(detailSection(mgmtLabel, mgmtWrap));

  $("panel-modal-body").replaceChildren(...sections);
}

function renderKnowledgeListPanel() {
  const projectName = state.snapshot?.project?.record?.name || "Project";
  $("panel-modal-title").textContent = `${projectName} の記録・知識`;
  $("panel-back").hidden = true;
  $("panel-badge").hidden = true;

  const readOnly = isReadOnly();
  const addBtn = node("button", "tool-btn");
  addBtn.type = "button";
  addBtn.disabled = readOnly;
  addBtn.title = readOnly ? READ_ONLY_TIP : "記録・知識を追加";
  addBtn.setAttribute("aria-label", "記録・知識を追加");
  addBtn.append(svgIcon("/icons/plus.svg"));
  addBtn.onclick = () => openCreateKnowledgeDialog();
  $("panel-actions").replaceChildren(addBtn);

  const items = state.snapshot?.knowledge || [];
  if (!items.length) {
    const empty = node("div", "empty-overview");
    empty.append(
      node("p", "", "まだ記録・知識がありません。Projectの方針・規約・判断根拠を登録できます。"),
    );
    const cta = node("button", "btn primary sm", "記録・知識を作成");
    cta.type = "button";
    cta.disabled = readOnly;
    if (readOnly) cta.title = READ_ONLY_TIP;
    cta.onclick = () => openCreateKnowledgeDialog();
    empty.append(cta);
    $("panel-modal-body").replaceChildren(empty);
    return;
  }

  const list = node("div", "modal-row-list");
  for (const entry of items) {
    const rec = entry.record;
    const row = node("div", "modal-item-row" + (rec.status === "active" ? " is-knowledge-active" : ""));
    row.setAttribute("role", "button");
    row.tabIndex = 0;
    const firstLine = String(rec.content || "").split(/\r?\n/)[0] || rec.id;
    row.append(
      statusBadge(rec.status),
      node("span", "modal-item-title", firstLine),
      copyIdButton(rec.id),
      node("span", "row-chevron", "›"),
    );
    const openDetail = () => {
      openKnowledgeDetail(rec.id, { historyMode: "push" });
    };
    row.onclick = openDetail;
    row.onkeydown = e => {
      if (e.target === row && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        openDetail();
      }
    };
    list.append(row);
  }

  $("panel-modal-body").replaceChildren(detailSection(`記録一覧（${items.length}件）`, list));
}

function renderKnowledgeDetailPanel() {
  const items = state.snapshot?.knowledge || [];
  const entry = resolveKnowledgeEntry(panelState.knowledgeId);
  $("panel-back").hidden = false;
  $("panel-back").onclick = () => {
    openPanelModal("knowledge", { historyMode: "push" });
  };

  if (!entry) {
    $("panel-modal-title").textContent = panelState.knowledgeLoading ? "記録を読み込み中..." : "記録が見つかりません";
    $("panel-badge").hidden = true;
    $("panel-actions").replaceChildren();
    $("panel-modal-body").replaceChildren(node(
      "p",
      "detail-text",
      panelState.knowledgeLoading
        ? "記録・知識を読み込んでいます..."
        : "この記録・知識は削除されたか存在しません。",
    ));
    return;
  }

  const rec = entry.record;
  const isActive = rec.status === "active";
  const isReadOnlyFallback = Boolean(entry.fromTimelineFallback || entry.deleted || entry.revision === undefined || entry.revision === null);
  $("panel-modal-title").textContent = "記録の詳細";
  $("panel-badge").hidden = !rec.status;
  if (rec.status) setStatusBadge($("panel-badge"), rec.status);

  const copyBtn = node("button", "tool-btn");
  copyBtn.type = "button";
  copyBtn.title = "IDをコピー";
  copyBtn.setAttribute("aria-label", "IDをコピー");
  copyBtn.append(svgIcon(jobIconPath("id.copy")));
  copyBtn.onclick = () => copyText(rec.id, `IDをコピー: ${rec.id}`);
  $("panel-actions").replaceChildren(copyBtn);

  const sections = [
    detailSection("内容", node("p", "detail-text", rec.content || "")),
  ];
  if (rec.basis) sections.push(detailSection("根拠", node("p", "detail-text", rec.basis)));

  if (rec.supersedes) {
    const prev = items.find(k => k.record.id === rec.supersedes) || state.knowledgeCache.get(rec.supersedes);
    const prevRow = node("div", "modal-item-row");
    prevRow.setAttribute("role", "button");
    prevRow.tabIndex = 0;
    if (prev) {
      prevRow.append(
        statusBadge(prev.record.status),
        node("span", "modal-item-title", String(prev.record.content || "").split(/\r?\n/)[0] || prev.record.id),
        node("span", "row-chevron", "›"),
      );
    } else {
      prevRow.append(
        statusBadge("supersed"),
        node("span", "modal-item-title", rec.supersedes),
        node("span", "row-chevron", "›"),
      );
    }
    const openPrev = () => openKnowledgeDetail(rec.supersedes, { historyMode: "push" });
    prevRow.onclick = openPrev;
    prevRow.onkeydown = e => {
      if (e.target === prevRow && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        openPrev();
      }
    };
    sections.push(detailSection("置換元の記録", prevRow));
  }

  sections.push(detailSection("ID", node("p", "modal-id", rec.id)));

  if (!isReadOnlyFallback && !isReadOnly()) {
    const actions = node("div", "modal-actions");
    if (isActive) {
      const replaceBtn = node("button", "btn primary sm", "新しい知識で置換");
      replaceBtn.type = "button";
      replaceBtn.onclick = () => openCreateKnowledgeDialog(entry);

      const supersedeBtn = node("button", "btn secondary sm", "過去にする");
      supersedeBtn.type = "button";
      supersedeBtn.onclick = () => openRetireKnowledgeDialog(entry);

      const editBtn = node("button", "btn secondary sm", "本文を訂正");
      editBtn.type = "button";
      editBtn.onclick = () => openCorrectKnowledgeDialog(entry);
      actions.append(replaceBtn, editBtn, supersedeBtn);
    } else {
      const delBtn = node("button", "btn danger sm", "削除");
      delBtn.type = "button";
      delBtn.onclick = () => openDeleteKnowledgeDialog(entry);

      actions.append(delBtn);
    }
    sections.push(detailSection("操作", actions));
  } else if (entry.deleted || entry.fromTimelineFallback) {
    sections.push(detailSection("状態", node("p", "helper", "この記録は履歴参照専用（削除済みまたはアーカイブ）です。")));
  }

  $("panel-modal-body").replaceChildren(...sections);
}

function renderPeoplePanel() {
  $("panel-modal-title").textContent = "Worker 管理";
  $("panel-back").hidden = true;
  $("panel-badge").hidden = true;
  $("panel-actions").replaceChildren();

  const readOnly = isReadOnly();
  const sections = [];

  // Workers section
  const workerSec = node("section", "detail-section");
  const workerHead = node("div", "section-header-row");
  workerHead.append(node("div", "detail-section-label", `Worker（作業主体 · ${state.workers.length}件）`));
  const addWorkerBtn = node("button", "btn primary sm", "Workerを追加");
  addWorkerBtn.type = "button";
  addWorkerBtn.disabled = readOnly;
  if (readOnly) addWorkerBtn.title = READ_ONLY_TIP;
  addWorkerBtn.onclick = () => openCreateWorkerDialog();
  workerHead.append(addWorkerBtn);
  workerSec.append(workerHead);

  if (!state.workers.length) {
    workerSec.append(node("p", "detail-text", "まだWorkerが登録されていません。「Workerを追加」から登録してください。"));
  } else {
    const wList = node("div", "modal-row-list");
    for (const worker of state.workers) {
      const rec = worker.record;
      const row = node("div", "manage-row");
      const main = node("div", "manage-row-main");
      const title = node("div", "manage-row-title");
      title.append(node("span", "", rec.name));
      main.append(title, node("div", "manage-row-meta", rec.id));

      const acts = node("div", "manage-row-actions");
      const renameBtn = node("button", "btn secondary sm", "名称変更");
      renameBtn.type = "button";
      renameBtn.disabled = readOnly;
      if (readOnly) renameBtn.title = READ_ONLY_TIP;
      renameBtn.onclick = () => openRenameWorkerDialog(worker);

      const delBtn = node("button", "btn danger sm", "削除");
      delBtn.type = "button";
      delBtn.disabled = readOnly;
      if (readOnly) delBtn.title = READ_ONLY_TIP;
      delBtn.onclick = () => openDeleteWorkerDialog(worker);

      acts.append(renameBtn, delBtn);
      row.append(main, acts);
      wList.append(row);
    }
    workerSec.append(wList);
  }
  sections.push(workerSec);

  $("panel-modal-body").replaceChildren(...sections);
}

function renderPanelModal() {
  if (!panelState.open) return;
  if (panelState.mode === "settings") renderSettingsPanel();
  else if (panelState.mode === "knowledge") renderKnowledgeListPanel();
  else if (panelState.mode === "knowledge-detail") renderKnowledgeDetailPanel();
  else if (panelState.mode === "people") renderPeoplePanel();
}

async function openPeoplePanel({ historyMode = "push" } = {}) {
  openPanelModal("people", { historyMode });
  try {
    await loadPeople();
    if (panelState.open && panelState.mode === "people") renderPanelModal();
  } catch (error) {
    setPanelError(error);
  }
}

async function applyRouteModal(route, { historyMode = "replace" } = {}) {
  if (!route?.modal) {
    closeDetailModal({ sync: false });
    closePanelModal({ sync: false });
    if (historyMode !== "none") syncUrl(historyMode);
    return;
  }

  if (route.modal === "settings") {
    openPanelModal("settings", { historyMode });
    return;
  }
  if (route.modal === "people") {
    await openPeoplePanel({ historyMode });
    return;
  }
  if (route.modal === "knowledge") {
    if (!state.projectId) {
      closeDetailModal({ sync: false });
      closePanelModal({ sync: false });
      if (historyMode !== "none") syncUrl(historyMode);
      return;
    }
    if (route.knowledgeId) {
      openKnowledgeDetail(route.knowledgeId, { historyMode });
    } else {
      openPanelModal("knowledge", { historyMode });
    }
    return;
  }
  if (route.modal === "task") {
    const taskId = route.taskId || state.taskId;
    if (taskId) {
      openTaskDetail(taskId, { historyMode });
    } else {
      closeDetailModal({ sync: false });
      closePanelModal({ sync: false });
      if (historyMode !== "none") syncUrl(historyMode);
    }
    return;
  }
  if (route.modal === "ticket") {
    const ticketId = route.ticketId || state.ticketId;
    if (ticketId) {
      const owner = findTicketItem(ticketId);
      const taskId = route.taskId || owner?.taskEntry?.task?.record?.id || state.taskId;
      openTicketDetail(taskId, ticketId, { historyMode });
    } else {
      closeDetailModal({ sync: false });
      closePanelModal({ sync: false });
      if (historyMode !== "none") syncUrl(historyMode);
    }
    return;
  }
  if (route.modal === "job") {
    const jobId = route.jobId;
    if (jobId) {
      const jobFound = findJobItem(jobId);
      const ticketId = route.ticketId || jobFound?.ticketEntry?.ticket?.record?.id || state.ticketId;
      const taskId = route.taskId || jobFound?.taskEntry?.task?.record?.id || state.taskId;
      openJobDetail(taskId, ticketId, jobId, { historyMode });
    } else {
      closeDetailModal({ sync: false });
      closePanelModal({ sync: false });
      if (historyMode !== "none") syncUrl(historyMode);
    }
  }
}

/* ================================
   Main Render Loop
   ================================ */
function render() {
  renderProjects();
  const hasProject = Boolean(state.projectId);
  $("welcome").hidden = hasProject;
  $("workbench").hidden = !hasProject;
  renderHeaderState();

  if (state.snapshot) {
    if (state.view === "kanban") renderKanban();
    else if (state.view === "list") renderList();
    else if (state.view === "timeline") renderTimeline();
    else renderTree();
  }

  if (modalState.open) renderDetailModal();
  if (panelState.open) renderPanelModal();
}

/* ================================
   Form Dialogs & Full CRUD Flows
   ================================ */
function formLabel(text) {
  const label = node("span", "form-label", text);
  const required = node("span", "required-label", "必須");
  required.setAttribute("aria-hidden", "true");
  label.append(required);
  return label;
}

function field(definition) {
  if (definition.type === "icon-select") return buildIconSelect(definition);
  const label = node("label", definition.type === "checkbox" ? "check-field" : "");
  label.append(formLabel(definition.label));
  let input;
  if (definition.type === "select") {
    input = document.createElement("select");
    for (const option of definition.options) {
      const element = node("option", "", option.label);
      element.value = option.value;
      input.append(element);
    }
  } else {
    input = document.createElement(definition.type === "textarea" ? "textarea" : "input");
    if (input.tagName === "INPUT") input.type = definition.type || "text";
  }
  if (definition.name) input.name = definition.name;
  input.required = definition.required === true;
  if (definition.type === "checkbox") {
    if (definition.checked) input.checked = true;
  } else if (definition.value !== undefined && definition.value !== null) {
    input.value = definition.value;
  }
  if (definition.placeholder) input.placeholder = definition.placeholder;
  if (definition.type === "checkbox") label.prepend(input);
  else label.append(input);
  return label;
}

function buildIconSelect({ name, label, value, options }) {
  const field = node("div", "field-label");
  const disclosure = node("details", "icon-select");
  const summary = node("summary", "btn secondary icon-select-summary");
  const selected = node("span", "icon-select-item");
  const choices = node("div", "icon-select-options");
  choices.setAttribute("role", "group");
  choices.setAttribute("aria-label", label);
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = name;

  const buttons = new Map();
  function select(option) {
    input.value = option.value;
    selected.replaceChildren(renderIconGraphic(option.value), node("span", "", option.label));
    summary.setAttribute("aria-label", `${label} ${option.label}`);
    for (const [key, button] of buttons) {
      button.setAttribute("aria-pressed", String(key === option.value));
    }
  }

  for (const option of options) {
    const button = node("button", "icon-select-item");
    button.type = "button";
    button.append(renderIconGraphic(option.value), node("span", "", option.label));
    button.onclick = () => {
      select(option);
      disclosure.open = false;
      summary.focus();
    };
    buttons.set(option.value, button);
    choices.append(button);
  }
  summary.append(selected);
  disclosure.append(summary, choices);
  disclosure.addEventListener("keydown", event => {
    if (event.key === "Escape" && disclosure.open) {
      event.preventDefault();
      event.stopPropagation();
      disclosure.open = false;
      summary.focus();
    }
  });
  select(options.find(option => option.value === value) || options[0]);
  field.append(node("span", "", label), input, disclosure);
  return field;
}

function openDialog(title, definitions, save, submit = "保存", setup = null, { danger = false } = {}) {
  $("dialog-title").textContent = title;
  const submitBtn = $("dialog-submit");
  submitBtn.textContent = submit;
  submitBtn.className = danger ? "btn danger" : "btn primary";
  $("dialog-error").hidden = true;
  $("dialog-fields").replaceChildren(...definitions.map(field));
  $("dialog-form").onsubmit = async event => {
    event.preventDefault();
    submitBtn.disabled = true;
    try {
      await save(Object.fromEntries(new FormData($("dialog-form"))), $("dialog-form"));
      $("dialog").close();
    } catch (error) {
      $("dialog-error").textContent = error.message;
      $("dialog-error").hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  };
  setup?.($("dialog-fields"));
  $("dialog").showModal();
  $("dialog-fields").scrollTop = 0;
}

/* --- Project CRUD --- */
const openNewProject = () => openDialog("Projectを作成", [
  { name: "name", required: true, label: "Project名", placeholder: "例：サービスの公開準備" },
], async values => {
  const name = requireText(values.name, "Project名");
  const project = await api("project.create", { record: { name } });
  clearError();
  await loadProjects(project.record.id, null, "push");
  showToast("Projectを作成しました");
}, "作成");

function openRenameProjectDialog() {
  const project = state.snapshot?.project;
  if (!project) return;
  openDialog("Project名を変更", [
    { name: "name", required: true, label: "Project名", value: project.record.name },
  ], async values => {
    const name = requireText(values.name, "Project名");
    const params = {
      id: project.record.id,
      revision: project.revision,
      patch: { name },
    };
    const updated = await perform("project.update", params);
    showToast(updated?.revision === project.revision ? "同じProject名のため変更はありませんでした" : "Project名を変更しました");
  }, "変更");
}

function openDeleteProjectDialog(project) {
  if (!project) return;
  openDialog("Projectを削除", [], async () => {
    await api("project.delete", {
      id: project.record.id,
      revision: project.revision,
    });
    clearError();
    closeDetailModal({ sync: false });
    closePanelModal({ sync: false });
    await loadProjects(null, null, "replace");
    showToast("Projectを削除しました");
  }, "削除する", container => {
    const box = node("div", "danger-callout",
      `対象Project「${project.record.name}」と配下の記録を一覧から除外します。履歴と依存参照は保持されます。すべてのTask・Ticketが完了または中止の場合のみ削除できます。`);
    container.prepend(box);
  }, { danger: true });
}

/* --- Custom Icon Key CRUD --- */
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("ファイルの読み込みに失敗しました。"));
    reader.readAsDataURL(file);
  });
}

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("ファイルの読み込みに失敗しました。"));
    reader.readAsText(file, "utf-8");
  });
}

function openCustomIconDialog(existingKey = null) {
  const isEdit = Boolean(existingKey && Object.hasOwn(state.customIcons, existingKey));
  const current = isEdit ? state.customIcons[existingKey] : null;
  let sourceMode = current?.kind === "upload" ? "upload" : "preset";
  let selectedPreset = current && current.kind !== "upload" && isSafeIconSource(current.src)
    ? current.src
    : PRESET_ICON_ASSETS[0].path;
  let uploadedSrc = current?.kind === "upload" ? current.src : "";
  let uploadedName = current?.kind === "upload" ? (current.sourceName || "upload") : "";

  openDialog(
    isEdit ? "カスタムアイコンキーを編集" : "カスタムアイコンキーを追加",
    [
      {
        name: "icon_key",
        required: true,
        label: "キー名（英数字と . - _ のみ）",
        value: isEdit ? existingKey : "",
        placeholder: "例：custom.deploy",
      },
      {
        name: "icon_label",
        label: "説明ラベル（任意）",
        required: false,
        value: current?.label || "",
        placeholder: "例：デプロイ・リリース作業",
      },
    ],
    async values => {
      const nextKey = String(values.icon_key || "").trim();
      const nextLabel = String(values.icon_label || "").trim().slice(0, 80);
      if (!isValidIconKey(nextKey)) {
        throw new Error("キー名は先頭英数字、英数字・ドット(.)・ハイフン(-)・アンダースコア(_)のみで64文字以内で指定してください。");
      }
      if (isStandardIconKey(nextKey)) {
        throw new Error(`標準アイコンキー「${nextKey}」は上書きできません。別のキー名を指定してください。`);
      }
      if ((!isEdit || nextKey !== existingKey) && Object.hasOwn(state.customIcons, nextKey)) {
        throw new Error(`カスタムアイコンキー「${nextKey}」はすでに登録されています。`);
      }

      const chosenSrc = sourceMode === "upload" ? uploadedSrc : selectedPreset;
      const chosenName = sourceMode === "upload"
        ? (uploadedName || (chosenSrc.startsWith("data:image/png") ? "upload.png" : "upload.svg"))
        : selectedPreset.split("/").pop();
      if (!isSafeIconSource(chosenSrc)) {
        throw new Error(sourceMode === "upload"
          ? "PNG または SVG ファイルを選択してください。"
          : "プリセット素材を選択してください。");
      }

      const nextIcons = { ...state.customIcons };
      if (isEdit && existingKey !== nextKey) {
        delete nextIcons[existingKey];
        if (state.filters.iconKeys.includes(existingKey)) {
          state.filters.iconKeys = state.filters.iconKeys.map(k => (k === existingKey ? nextKey : k));
        }
      }
      nextIcons[nextKey] = {
        label: nextLabel,
        src: chosenSrc,
        kind: sourceMode,
        sourceName: chosenName,
      };
      state.customIcons = nextIcons;
      saveCustomIcons();
      render();
      showToast(isEdit ? `アイコンキー「${nextKey}」を更新しました` : `アイコンキー「${nextKey}」を追加しました`);
    },
    isEdit ? "更新" : "追加",
    container => {
      const previewStrip = node("div", "icon-preview-strip");
      previewStrip.append(node("span", "field-label", "プレビュー（状態カラーリング内）"));
      const previewDots = node("div", "icon-preview-dots");
      previewStrip.append(previewDots);

      const renderPreview = () => {
        const activeSrc = sourceMode === "upload" ? uploadedSrc : selectedPreset;
        const previewKey = "__preview__";
        const tempMap = isSafeIconSource(activeSrc)
          ? { [previewKey]: { src: activeSrc, kind: sourceMode } }
          : {};
        const targetKey = isSafeIconSource(activeSrc) ? previewKey : "job";
        previewDots.replaceChildren(
          ...["todo", "doing", "completed", "blocked"].map(status =>
            createJobDot(
              { record: { status, title: "プレビュー" }, display: { icon: targetKey } },
              { interactive: false, customIcons: tempMap },
            ),
          ),
        );
      };

      const modeSection = node("div", "field-label", "アイコン素材");
      const modeToggleWrap = node("div", "");
      const presetGrid = node("div", "icon-preset-grid");
      const uploadBox = node("div", "icon-upload-box");

      const renderPresetGrid = () => {
        presetGrid.replaceChildren(...PRESET_ICON_ASSETS.map(asset => {
          const isSelected = selectedPreset === asset.path;
          const btn = node("button", "icon-preset-btn" + (isSelected ? " is-selected" : ""));
          btn.type = "button";
          btn.dataset.presetPath = asset.path;
          btn.setAttribute("aria-pressed", String(isSelected));
          btn.append(svgIcon(asset.path, "sm"), node("span", "icon-preset-name", asset.label));
          btn.onclick = () => {
            selectedPreset = asset.path;
            renderPresetGrid();
            renderPreview();
          };
          return btn;
        }));
      };

      const fileInput = document.createElement("input");
      fileInput.type = "file";
      fileInput.accept = ".png,.svg,image/png,image/svg+xml";
      fileInput.id = "custom-icon-file-input";
      const uploadStatus = node(
        "span",
        "icon-upload-status",
        uploadedSrc ? `選択中: ${uploadedName}` : "未選択（128KB以内の PNG / SVG ファイル）",
      );
      const uploadHelper = node(
        "p",
        "helper",
        "ブラウザ内で読み込んで保存します。SVGの script / イベント属性 / 外部参照は自動的に除去されます。",
      );

      fileInput.onchange = async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        const dialogError = $("dialog-error");
        dialogError.hidden = true;
        try {
          if (file.size > MAX_CUSTOM_ICON_BYTES) {
            throw new Error("ファイルサイズは128KB以内で指定してください。");
          }
          const lowerName = (file.name || "").toLowerCase();
          const isPng = file.type === "image/png" || lowerName.endsWith(".png");
          const isSvg = file.type === "image/svg+xml" || lowerName.endsWith(".svg");
          if (!isPng && !isSvg) {
            throw new Error("PNG または SVG ファイルのみアップロードできます。");
          }
          if (isPng) {
            const dataUrl = await readFileAsDataUrl(file);
            if (!isSafeIconSource(dataUrl) || !dataUrl.startsWith("data:image/png;base64,")) {
              throw new Error("PNGデータの形式が不正です。");
            }
            uploadedSrc = dataUrl;
            uploadedName = file.name || "upload.png";
          } else {
            const rawText = await readFileAsText(file);
            const cleanSvg = sanitizeSvgInBrowser(rawText);
            const dataUrl = "data:image/svg+xml;base64," + utf8ToBase64(cleanSvg);
            if (!isSafeIconSource(dataUrl)) {
              throw new Error("SVGデータの変換に失敗しました。");
            }
            uploadedSrc = dataUrl;
            uploadedName = file.name || "upload.svg";
          }
          uploadStatus.textContent = `読み込み済: ${uploadedName}（${Math.max(1, Math.round(file.size / 1024))}KB）`;
          renderPreview();
        } catch (err) {
          uploadedSrc = "";
          uploadedName = "";
          uploadStatus.textContent = "読み込みエラー";
          dialogError.textContent = err.message;
          dialogError.hidden = false;
          renderPreview();
        }
      };

      uploadBox.append(fileInput, uploadStatus, uploadHelper);

      const syncMode = () => {
        modeToggleWrap.replaceChildren(
          segmentedControl([
            ["preset", "同梱プリセットから選択"],
            ["upload", "PNG / SVG アップロード"],
          ], sourceMode, nextMode => {
            sourceMode = nextMode;
            syncMode();
          }),
        );
        presetGrid.hidden = sourceMode !== "preset";
        uploadBox.hidden = sourceMode !== "upload";
        renderPreview();
      };

      modeSection.append(modeToggleWrap, presetGrid, uploadBox);
      renderPresetGrid();
      syncMode();
      container.append(modeSection, previewStrip);
    },
  );
}

function openDeleteCustomIconDialog(key) {
  if (!Object.hasOwn(state.customIcons, key)) return;
  openDialog("カスタムアイコンキーを削除", [], async () => {
    const nextIcons = { ...state.customIcons };
    delete nextIcons[key];
    state.customIcons = nextIcons;
    state.filters.iconKeys = state.filters.iconKeys.filter(k => k !== key);
    saveCustomIcons();
    render();
    showToast(`アイコンキー「${key}」を削除しました`);
  }, "削除する", container => {
    container.append(node(
      "div",
      "danger-callout",
      `カスタムアイコンキー「${key}」を削除します。このキーを使用していたJobは標準アイコン（job）で表示されます。`,
    ));
  }, { danger: true });
}

/* --- Task CRUD --- */
function openNewTaskDialog() {
  openDialog("Taskを追加", [
    { name: "title", required: true, label: "題名", placeholder: "作業を識別する題名" },
    { name: "criteria", required: true, label: "完了条件（1行に1つ）", type: "textarea" },
    { name: "deadline", label: "期限（任意・例: 2026-12-31 18:00 または RFC3339）", required: false, placeholder: "2026-12-31 18:00" },
  ], async values => {
    const title = requireText(values.title, "題名");
    const criteria = requireLines(values.criteria, "完了条件");
    const record = { title, criteria };
    const deadline = parseDeadlineInput(values.deadline);
    if (deadline) record.deadline = deadline;
    const params = { parent: state.projectId, record };
    const task = await api("task.create", params);
    clearError();
    state.taskId = task.record.id;
    state.ticketId = null;
    await refresh(generation, "push");
    showToast("Taskを追加しました");
  }, "追加");
}

function openEditTaskDialog(task) {
  const rec = task.record;
  openDialog("Taskを編集", [
    { name: "title", required: true, label: "題名", value: recordTitle(rec), placeholder: "作業を識別する題名" },
    { name: "criteria", required: true, label: "完了条件（1行に1つ）", type: "textarea", value: (rec.criteria || []).join("\n") },
    { name: "deadline", label: "期限（空欄で解除・例: 2026-12-31 18:00）", required: false, value: rec.deadline || "" },
  ], async values => {
    const title = requireText(values.title, "題名");
    const criteria = requireLines(values.criteria, "完了条件");
    const patch = {
      title,
      criteria,
      deadline: parseDeadlineInput(values.deadline),
    };
    const params = {
      id: rec.id,
      revision: task.revision,
      patch,
    };
    const updated = await perform("task.update", params);
    showToast(updated?.revision === task.revision ? "同じ内容のため変更はありませんでした" : "Taskを更新しました");
  }, "保存");
}

function openCancelTaskDialog(task) {
  openDialog("中止", [
    { name: "reason", required: true, label: "中止理由", type: "textarea" },
  ], async values => {
    await perform("status.set", {
      id: task.record.id,
      revision: task.revision,
      status: "canceled",
      reason: requireText(values.reason, "中止理由"),
    });
    showToast("中止しました");
  }, "中止", container => {
    container.prepend(node("p", "helper", "配下の未終了の作業も中止されます。"));
  }, { danger: true });
}

function openDeleteTaskDialog(task) {
  openDialog("削除", [], async () => {
    await perform("task.delete", {
      id: task.record.id,
      revision: task.revision,
    });
    closeDetailModal({ historyMode: "replace" });
    showToast("削除しました");
  }, "削除", container => {
    container.prepend(node("div", "danger-callout",
      `対象Task「${recordTitle(task.record)}」と配下のTicket・Jobを一覧から除外します。履歴と依存参照は保持されます。`));
  }, { danger: true });
}

function openPurgeTaskDialog(task) {
  openDialog("Taskを完全削除", [], async () => {
    const res = await perform("task.purge", {
      id: task.record.id,
      revision: task.revision,
    });
    closeDetailModal({ historyMode: "replace" });
    if (res?.storage === "pending") {
      showToast("Taskを削除しました（容量回収は保留中）");
    } else {
      showToast("Taskを完全削除しました");
    }
  }, "完全削除する", container => {
    container.append(
      node("div", "fixed-plan-box", ""),
      node("div", "danger-callout",
        "このTaskと配下のすべてのTicket・Job・Runを完全に削除します。元には戻せません。要約履歴とProjectのKnowledgeは残ります。他Taskから参照中の場合は削除できません。"),
    );
    const box = container.querySelector(".fixed-plan-box");
    box.append(node("strong", "", recordTitle(task.record)), node("small", "", task.record.id));
  }, { danger: true });
}

/* --- Ticket CRUD --- */
function buildDependsEditor(initialIds = [], excludeTicketId = null) {
  const records = allProjectTickets().map(({ ticketEntry }) => ticketEntry.ticket.record);
  return buildMultiPicker({
    name: "depends_ids", label: "先行チケット", initialIds, excludeTicketId,
    options: ticketPickerOptions(records),
    placeholder: "題名・チケット ID で検索",
    allowTicketId: true,
  });
}

function ticketPickerOptions(records) {
  return records.map(record => ({ id: record.id, title: recordTitle(record), status: record.status }));
}

function buildMultiPicker({ name, label, initialIds = [], options, placeholder, excludeTicketId, allowTicketId = false }) {
  const editor = node("div", "dep-editor");
  const selected = new Set(initialIds);
  const candidates = new Map(options.filter(option => option.id !== excludeTicketId)
    .map(option => [option.id, option]));
  const idsInput = document.createElement("input");
  idsInput.type = "hidden";
  idsInput.name = name;
  const anchor = node("div", "dep-picker-anchor");
  const toggle = node("button", "btn secondary dep-picker-toggle", `${label}を選択`);
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-controls", `${name}-picker`);
  const picker = node("div", "dep-picker");
  picker.id = `${name}-picker`;
  picker.hidden = true;
  const search = document.createElement("input");
  search.type = "search";
  search.setAttribute("aria-label", `${label}を検索`);
  search.placeholder = placeholder;
  const list = node("div", "dep-checklist");
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", `${label}の候補`);
  const selection = node("ul", "dep-selected");
  selection.setAttribute("aria-label", `選択中の${label}`);

  function renderSelection() {
    idsInput.value = JSON.stringify([...selected]);
    selection.hidden = selected.size === 0;
    selection.replaceChildren(...[...selected].map((id, index) => {
      const record = candidates.get(id);
      const title = record?.title || id;
      const row = node("li", "dep-selected-row");
      const titleEl = node("span", "dep-check-title", title);
      titleEl.title = record ? `${title} · ${id}` : id;
      const remove = node("button", "btn secondary sm", "解除");
      remove.type = "button";
      remove.setAttribute("aria-label", `${title} の選択を解除`);
      remove.onclick = () => {
        setSelected(id, false);
        const nextRow = selection.children[Math.min(index, selection.children.length - 1)];
        (nextRow?.querySelector("button") || toggle).focus();
      };
      row.append(titleEl, remove);
      return row;
    }));
  }

  function setSelected(id, checked) {
    if (checked) selected.add(id);
    else selected.delete(id);
    for (const input of list.querySelectorAll('input[type="checkbox"]')) {
      if (input.value === id) input.checked = checked;
    }
    renderSelection();
    idsInput.dispatchEvent(new Event("change"));
  }

  function renderCandidates() {
    const query = search.value.trim();
    const folded = query.toLowerCase();
    const matches = [...candidates.values()].filter(option =>
      option.id.toLowerCase().includes(folded) || (option.searchText || option.title).toLowerCase().includes(folded),
    );
    if (allowTicketId && !candidates.has(query) && query !== excludeTicketId && /^tkt-(?:[a-zA-Z0-9]{6}|[a-zA-Z0-9]{8})-[1-9][0-9]*$/.test(query)) {
      matches.push({ id: query, title: query });
    }
    list.replaceChildren(...matches.map(({ id, title, status }) => {
      const item = node("label", "dep-check-item");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = id;
      input.checked = selected.has(id);
      input.onchange = () => setSelected(id, input.checked);
      const text = node("span", "dep-check-text");
      text.append(node("span", "dep-check-title", title));
      if (title !== id) text.append(node("small", "dep-check-id", id));
      item.append(input, text);
      if (status) item.append(statusBadge(status));
      return item;
    }));
    if (!matches.length) list.append(node("p", "helper", "候補がありません。"));
  }

  const dialog = $("dialog");
  const fields = $("dialog-fields");
  let openEvents;
  function closePicker(returnFocus = false) {
    openEvents?.abort();
    picker.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    if (returnFocus) toggle.focus();
  }

  toggle.onclick = () => {
    if (!picker.hidden) {
      closePicker(true);
      return;
    }
    picker.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
    search.value = "";
    renderCandidates();
    const positionPicker = () => {
      const bounds = fields.getBoundingClientRect();
      const button = toggle.getBoundingClientRect();
      const above = button.top - bounds.top;
      const below = bounds.bottom - button.bottom;
      const openAbove = below < 224 && above > below;
      picker.classList.toggle("opens-above", openAbove);
      picker.style.maxHeight = `${Math.min(224, Math.max(0, (openAbove ? above : below) - 8))}px`;
    };
    positionPicker();
    openEvents = new AbortController();
    const { signal } = openEvents;
    dialog.addEventListener("click", event => {
      if (!anchor.contains(event.target)) closePicker();
    }, { signal });
    dialog.addEventListener("close", () => closePicker(), { signal });
    fields.addEventListener("scroll", positionPicker, { signal });
    window.addEventListener("resize", positionPicker, { signal });
    search.focus({ preventScroll: true });
  };
  anchor.addEventListener("keydown", event => {
    if (event.key === "Escape" && !picker.hidden) {
      event.preventDefault();
      event.stopPropagation();
      closePicker(true);
    }
  });
  anchor.addEventListener("focusout", event => {
    if (event.relatedTarget && !anchor.contains(event.relatedTarget)) closePicker();
  });
  search.addEventListener("input", renderCandidates);
  search.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) event.preventDefault();
  });
  picker.append(search, list);
  anchor.append(toggle, picker);
  editor.append(idsInput, anchor, selection);
  renderSelection();
  return editor;
}

function jobPlanFields() {
  return [
    { name: "job-title", required: true, label: "題名", placeholder: "作業を識別する題名" },
    { name: "job-icon", label: "アイコンキー", type: "icon-select", value: "job", options: allJobIconOptions(state.customIcons) },
    { name: "job-instructions", label: "手順（任意）", type: "textarea", required: false },
    { name: "job-criteria", required: true, label: "Jobの完了条件（1行に1つ）", type: "textarea" },
    { name: "job-run", label: "Runを使う", type: "checkbox", required: false },
  ];
}

function jobPlan(group, label) {
  const get = fieldName => group.querySelector(`[name="job-${fieldName}"]`);
  const record = {
    title: requireText(get("title").value, `${label}の題名`),
    criteria: requireLines(get("criteria").value, `${label}の完了条件`),
  };
  const instructions = get("instructions").value.trim();
  if (instructions) record.instructions = instructions;
  if (get("run").checked) record.run = true;
  return { record, display: { icon: get("icon").value || "job" } };
}

function openAppendJobDialog(ticket) {
  openDialog("末尾にJobを追加", jobPlanFields(), async (_values, form) => {
    await perform("job.create", {
      parent: ticket.record.id,
      revision: ticket.revision,
      ...jobPlan(form, "追加するJob"),
    });
    showToast("Jobを末尾に追加しました");
  }, "追加", fields => fields.prepend(node("p", "helper", "追加できるのは Ticket ごとに1件です。")));
}

function openNewTicketDialog(preferredTaskId = null) {
  const availableTasks = nonTerminalTasks();
  if (!availableTasks.length) {
    showError(new Error("先に未完了のTaskを作成してください。"));
    return;
  }
  const defaultTaskId = preferredTaskId && availableTasks.some(t => t.task.record.id === preferredTaskId)
    ? preferredTaskId
    : state.taskId && availableTasks.some(t => t.task.record.id === state.taskId)
      ? state.taskId
      : availableTasks[0].task.record.id;

  const defaultWorkerChoice = state.workers[0]?.record.id || "__new__";
  let workerSelectEl;
  let newWorkerWrapEl;
  let newWorkerInputEl;

  const populateWorkerOptions = (selectedWorker = defaultWorkerChoice) => {
    const workerOpts = [
      ...state.workers.map(w => ({
        value: w.record.id,
        label: `${w.record.name} (${w.record.id})`,
      })),
      { value: "__new__", label: "＋ 新しい Worker を作成..." },
    ];
    workerSelectEl.replaceChildren(...workerOpts.map(opt => {
      const el = node("option", "", opt.label);
      el.value = opt.value;
      return el;
    }));
    workerSelectEl.value = workerOpts.some(o => o.value === selectedWorker) ? selectedWorker : "__new__";
    const isNewWorker = workerSelectEl.value === "__new__";
    newWorkerWrapEl.hidden = !isNewWorker;
    newWorkerInputEl.required = isNewWorker;
  };

  openDialog("Ticketを追加", [
    {
      name: "task_id",
      required: true,
      label: "所属Task",
      type: "select",
      value: defaultTaskId,
      options: availableTasks.map(entry => ({
        value: entry.task.record.id,
        label: recordTitle(entry.task.record),
      })),
    },
    { name: "title", required: true, label: "題名", placeholder: "作業を識別する題名" },
    { name: "resume", label: "再開条件（任意）", required: false, placeholder: "待機・保留から再開する条件" },
  ], async (values, formEl) => {
    const ticketTitle = requireText(values.title, "Ticketの題名");
    const jobs = [...formEl.querySelectorAll("[data-job-plan]")].map((group, index) => {
      const { record, display } = jobPlan(group, `Job ${index + 1}`);
      return { ...record, display };
    });

    let workerId = values.worker_choice || "__new__";
    const createdWorker = workerId === "__new__";
    if (createdWorker) {
      const name = requireText(values.new_worker_name, "新しい Worker の名前");
      const worker = await api("worker.create", { record: { name } });
      workerId = worker.record.id;
      await loadPeople();
      populateWorkerOptions(workerId);
    }

    const depends = JSON.parse(values.depends_ids);
    const record = {
      task_id: values.task_id,
      worker_id: workerId,
      title: ticketTitle,
      jobs,
    };
    if (depends.length) record.depends = depends;
    if (values.resume?.trim()) record.resume = values.resume.trim();
    const params = { record };
    const ticket = await api("ticket.create", params);
    clearError();
    state.taskId = values.task_id;
    state.ticketId = ticket.record.id;
    await refresh(generation, "push");
    showToast(createdWorker ? "Ticketを追加しました（Workerを自動作成）" : "Ticketを追加しました");
  }, "確定", container => {
    const assigneeBox = node("div", "assignee-box");
    const workerLabel = node("label");
    workerSelectEl = document.createElement("select");
    workerSelectEl.name = "worker_choice";
    workerSelectEl.required = true;
    workerLabel.append(formLabel("担当 Worker"), workerSelectEl);

    newWorkerWrapEl = node("label", "assignee-new-worker");
    newWorkerInputEl = document.createElement("input");
    newWorkerInputEl.type = "text";
    newWorkerInputEl.name = "new_worker_name";
    newWorkerInputEl.placeholder = "例：ローカル作業者";
    newWorkerWrapEl.append(formLabel("新しい Worker の名前"), newWorkerInputEl);

    assigneeBox.append(workerLabel, newWorkerWrapEl);
    workerSelectEl.addEventListener("change", () => populateWorkerOptions(workerSelectEl.value));
    populateWorkerOptions();

    container.querySelector('[name="title"]').closest("label").after(assigneeBox);

    const depSec = node("div", "field-label", "先行チケット");
    depSec.append(buildDependsEditor());
    container.append(depSec);

    const plans = node("div", "modal-row-list");
    container.append(node("p", "helper", "Jobは上から順に進めます。各Jobのアイコンキーを指定できます。"), plans);
    const add = node("button", "btn secondary sm", "Jobを追加");
    add.type = "button";
    const jobFields = jobPlanFields();
    function updatePlanControls() {
      const count = plans.children.length;
      for (const [index, group] of [...plans.children].entries()) {
        const title = `Job ${index + 1}`;
        group.querySelector(".plan-number").textContent = title;
        const up = group.querySelector(".plan-up");
        const down = group.querySelector(".plan-down");
        const remove = group.querySelector(".plan-remove");
        up.setAttribute("aria-label", `${title} を上へ`);
        down.setAttribute("aria-label", `${title} を下へ`);
        remove.setAttribute("aria-label", `${title} を削除`);
        up.disabled = index === 0;
        down.disabled = index === count - 1;
        remove.disabled = count === 1;
      }
    }

    function addPlan() {
      const group = node("div", "job-plan");
      group.dataset.jobPlan = "";
      const heading = node("div", "plan-heading");
      const actions = node("div", "manage-row-actions");
      const up = node("button", "btn secondary sm plan-up", "↑");
      const down = node("button", "btn secondary sm plan-down", "↓");
      const remove = node("button", "btn danger sm plan-remove", "削除");
      up.type = down.type = remove.type = "button";
      up.title = "上へ移動";
      down.title = "下へ移動";
      up.onclick = () => {
        group.previousElementSibling.before(group);
        updatePlanControls();
        (up.disabled ? down : up).focus();
      };
      down.onclick = () => {
        group.nextElementSibling.after(group);
        updatePlanControls();
        (down.disabled ? up : down).focus();
      };
      remove.onclick = () => {
        group.remove();
        updatePlanControls();
        add.focus();
      };
      actions.append(up, down, remove);
      heading.append(node("span", "plan-number"), actions);
      group.append(heading, ...jobFields.map(field));
      plans.append(group);
      updatePlanControls();
    }
    add.onclick = addPlan;
    container.append(add);
    addPlan();
  });
}

async function openEditTicketDialog(ticket) {
  const rec = ticket.record;
  const epoch = generation;
  let referenceOptions;
  try {
    const { items } = await api("ticket.list");
    referenceOptions = ticketPickerOptions(items.map(entry => entry.record));
  } catch (error) {
    if (error.name !== "AbortError") showError(error);
    return;
  }
  if (epoch !== generation || modalState.kind !== "ticket" || modalState.id !== rec.id) return;
  const initialRefs = rec.refs || [];
  const initialDepends = parseDependsInput(rec.depends || []);
  const dependsChanged = ids => ids.length !== initialDepends.length
    || ids.some((id, index) => id !== initialDepends[index]);
  openDialog("Ticketを編集", [
    { name: "resume", label: "再開条件（空欄で解除）", required: false, value: rec.resume || "" },
    {
      name: "artifacts",
      label: "成果物",
      type: "textarea",
      required: false,
      value: (rec.artifacts || []).join("\n"),
    },
    { name: "reason", label: "先行Ticketの変更理由" },
  ], async values => {
    const nextDepends = JSON.parse(values.depends_ids);
    if (nextDepends.includes(rec.id)) {
      throw new Error("自分自身を先行Ticketに指定することはできません。");
    }
    const selectedRefs = JSON.parse(values.ref_ids);
    const refs = initialRefs.filter(ref => selectedRefs.includes(ref.ticket_id));
    for (const ticketId of selectedRefs) {
      if (!refs.some(ref => ref.ticket_id === ticketId)) refs.push({ ticket_id: ticketId });
    }
    const patch = {
      resume: values.resume.trim() || null,
      refs,
      artifacts: lines(values.artifacts),
    };
    const changed = dependsChanged(nextDepends);
    if (!ticket.started || changed) {
      patch.depends = nextDepends;
    }
    const updated = await perform("ticket.update", {
      id: rec.id,
      revision: ticket.revision,
      patch,
      reason: changed ? requireText(values.reason, "先行Ticketの変更理由") : undefined,
    });
    showToast(updated?.revision === ticket.revision ? "同じ内容のため変更はありませんでした" : "Ticketを更新しました");
  }, "保存", container => {
    const fixedBox = node("div", "fixed-plan-box");
    fixedBox.append(
      node("strong", "", recordTitle(rec)),
      node("small", "", "題名・担当・既存 Job の順序は作成後に固定されます。"),
    );
    container.prepend(fixedBox);

    const depSec = node("div", "field-label", "先行チケット");
    if (ticket.started) {
      depSec.append(node("p", "helper", "※ 着手済みのTicketはTTJCoreの制約により先行Ticketの変更が拒否される場合があります。"));
    }
    depSec.append(buildDependsEditor(initialDepends, rec.id));
    fixedBox.after(depSec);
    const references = node("div", "field-label", "関連参照");
    references.append(buildMultiPicker({
      name: "ref_ids", label: "関連チケット", initialIds: initialRefs.map(ref => ref.ticket_id),
      options: referenceOptions, excludeTicketId: rec.id,
      placeholder: "題名・チケット ID で検索",
    }));
    depSec.after(references);
    const depends = depSec.querySelector('[name="depends_ids"]');
    const reason = container.querySelector('[name="reason"]');
    const updateReason = () => {
      reason.required = dependsChanged(JSON.parse(depends.value));
      reason.closest("label").hidden = !reason.required;
    };
    depends.addEventListener("change", updateReason);
    updateReason();
  });
}

function openTicketKnowledgeDialog(ticket) {
  const rec = ticket.record;
  const options = (state.snapshot?.knowledge || []).map(({ record }) => ({
    id: record.id,
    title: lines(record.content)[0] || record.id,
    searchText: record.content,
  }));
  openDialog("作業文脈のKnowledge", [], async values => {
    const knowledges = JSON.parse(values.knowledge_ids);
    await perform("ticket.update", {
      id: rec.id,
      revision: ticket.revision,
      patch: { knowledges },
    });
    showToast("作業文脈を更新しました");
  }, "保存", fields => {
    fields.append(buildMultiPicker({
      name: "knowledge_ids", label: "Knowledge", initialIds: rec.knowledges || [],
      options, placeholder: "本文・ID で検索",
    }));
  });
}

function openTicketHandoffDialog(ticket, task) {
  const ticketId = ticket.record.id;
  const jobIds = new Set((ticket.record.jobs || []).map(job => job.id));
  const handoffs = task.record.handoffs || (task.record.handoff ? [task.record.handoff] : []);
  const entries = handoffs.map(handoff => ({
    handoff,
    owned: handoff.current_ticket_id === ticketId
      || (!handoff.current_ticket_id && jobIds.has(handoff.current_job_id)),
    addressed: (handoff.received_by_ticket_id || handoff.target_ticket_id) === ticketId,
  }));
  openDialog("申し送りを編集", [
    { name: "new_handoff", label: "新しい申し送り", type: "textarea" },
  ], async values => {
    const next = [];
    for (const entry of entries) {
      const handoff = { ...entry.handoff };
      if (entry.removed) {
        if (entry.owned) {
          delete handoff.current_ticket_id;
          delete handoff.current_job_id;
        }
        if (entry.addressed) {
          delete handoff.target_ticket_id;
          delete handoff.received_by_ticket_id;
        }
        if (!handoff.current_ticket_id && !handoff.current_job_id
          && !handoff.target_ticket_id && !handoff.received_by_ticket_id) continue;
      } else if (entry.input && entry.input.value !== (handoff.context || "")) {
        const context = entry.input.value.trim();
        if (context) handoff.context = context;
        else delete handoff.context;
      }
      next.push(handoff);
    }
    const context = values.new_handoff.trim();
    if (context) next.push({ current_ticket_id: ticketId, context });
    const patch = { handoffs: next };
    if (task.record.handoff) patch.handoff = null;
    await perform("task.update", { id: task.record.id, revision: task.revision, patch });
    showToast("申し送りを更新しました");
  }, "保存", fields => {
    const list = node("div", "modal-row-list");
    for (const entry of entries) {
      if (!entry.owned && !entry.addressed) continue;
      const handoff = entry.handoff;
      const row = node("div", "job-plan");
      if (entry.owned) {
        const label = field({ label: "申し送り", type: "textarea", value: handoff.context || "" });
        entry.input = label.querySelector("textarea");
        row.append(label);
      } else if (handoff.context) {
        row.append(node("p", "detail-text", handoff.context));
      }
      for (const detail of [handoff.stop_position, ...(handoff.blockers || []), ...(handoff.notes || [])]) {
        if (detail) row.append(node("p", "detail-text", detail));
      }
      const remove = node("button", "btn secondary sm", "解除");
      remove.type = "button";
      remove.onclick = () => {
        entry.removed = true;
        row.remove();
        fields.querySelector('[name="new_handoff"]').focus();
      };
      row.append(remove);
      list.append(row);
    }
    if (list.childElementCount) fields.prepend(list);
  });
}

function openDeleteTicketDialog(ticket) {
  openDialog("削除", [], async () => {
    await perform("ticket.delete", {
      id: ticket.record.id,
      revision: ticket.revision,
    });
    closeDetailModal({ historyMode: "replace" });
    showToast("削除しました");
  }, "削除", container => {
    container.prepend(node("div", "danger-callout",
      `対象Ticket「${recordTitle(ticket.record)}」と配下のJobを一覧から除外します。履歴と依存参照は保持されます。`));
  }, { danger: true });
}

/* --- Status & Run Dialogs --- */
function createJobStatusButton(job, run) {
  const resume = job.started ? "doing" : "todo";
  const targets = {
    todo: ["doing", "waiting", "paused", "blocked", "canceled"],
    doing: ["completed", "waiting", "paused", "blocked", "canceled"],
    waiting: [resume, "completed", "paused", "blocked", "canceled"],
    paused: [resume, "waiting", "blocked", "canceled"],
    blocked: [resume, "waiting", "paused", "canceled"],
  }[job.record.status] || [];
  const available = targets.filter(status => status !== "completed" || (job.started && !run?.active));
  if (!available.length) return null;

  const button = node("button", "btn secondary sm", "Jobの状態を変更");
  button.type = "button";
  button.disabled = isReadOnly();
  if (button.disabled) button.title = READ_ONLY_TIP;
  button.onclick = () => openJobStatusDialog(job, available);
  return button;
}

function openJobStatusDialog(job, statuses) {
  const source = job.record.status;
  const mustResolve = status => (["waiting", "paused", "blocked"].includes(source)
    && ["todo", "doing", "completed"].includes(status)) || (source === "blocked" && status === "waiting");
  openDialog("Jobの状態を変更", [
    { name: "status", required: true, label: "変更後の状態", type: "select", options: statuses.map(value => ({
      value,
      label: mustResolve(value) ? `制約を解除して${STATUS_LABELS[value]}にする` : STATUS_LABELS[value],
    })) },
    { name: "reason", label: "中止理由", type: "textarea" },
  ], async values => {
    const status = values.status;
    const params = {
      id: job.record.id,
      revision: job.revision,
      status,
    };
    if (source === "paused" && status !== "canceled") params.release = true;
    if (mustResolve(status)) params.resolved = true;
    if (status === "canceled") params.reason = requireText(values.reason, "中止理由");
    await perform("status.set", params);
    showToast("Jobの状態を更新しました");
  }, "確定", fields => {
    const select = fields.querySelector('[name="status"]');
    const reason = fields.querySelector('[name="reason"]');
    const updateFields = () => {
      reason.required = select.value === "canceled";
      reason.closest("label").hidden = !reason.required;
    };
    select.onchange = updateFields;
    updateFields();
  });
}

function setTaskPaused(task, button) {
  const release = task.record.status === "paused";
  const target = release
    ? task.constraints?.blocked ? "blocked" : task.constraints?.waiting ? "waiting" : task.started ? "doing" : "todo"
    : "paused";
  return setTaskStatus(task, button, target, release ? "保留を解除しました" : "Taskを保留にしました", release);
}

async function setTaskStatus(task, button, status, message, release = false) {
  button.disabled = true;
  try {
    await perform("status.set", { id: task.record.id, revision: task.revision, status, release });
    showToast(message);
  } catch (error) {
    showError(error);
  } finally {
    button.disabled = false;
  }
}

async function startRunFlow(liveDetail, ticketId, triggerBtn) {
  const job = liveDetail.job;
  triggerBtn.disabled = true;
  try {
    await perform("run.start", {
      job: job.record.id,
      revision: job.revision,
    }, ticketId);
    showToast("Runを開始しました");
  } catch (error) {
    showError(error);
    await refresh(generation, "replace").catch(() => {});
  } finally {
    triggerBtn.disabled = false;
  }
}

function openFinishRunDialog(run, ticketId) {
  openDialog("Runを終了", [{
    name: "result",
    required: true,
    label: "今回の試行結果",
    type: "select",
    options: [
      { value: "succeeded", label: "succeeded — 試行成功" },
      { value: "failed", label: "failed — 試行失敗" },
      { value: "interrupted", label: "interrupted — 中断" },
    ],
  }], async values => {
    await perform("run.finish", { id: run.record.id, revision: run.revision, result: values.result }, ticketId);
    showToast("Runを終了しました");
  }, "終了を記録");
}

function openCancelTicketDialog(ticket) {
  openDialog("中止", [
    { name: "cancel_reason", required: true, label: "中止理由", type: "textarea" },
  ], async values => {
    const reason = requireText(values.cancel_reason, "中止理由");
    await perform("status.set", {
      id: ticket.record.id,
      revision: ticket.revision,
      status: "canceled",
      cancel_reason: reason,
      reason,
    });
    showToast("中止しました");
  }, "中止", null, { danger: true });
}

/* --- Knowledge CRUD --- */
function openCreateKnowledgeDialog(supersedingEntry = null) {
  const title = supersedingEntry ? "新しい知識で置換" : "記録・知識を作成";
  openDialog(title, [
    { name: "content", required: true, label: "内容と根拠", type: "textarea", placeholder: "Projectで共有する決定事項・制約・知見とその理由" },
  ], async values => {
    const content = requireText(values.content, "内容");
    const record = { content };
    if (supersedingEntry) record.supersedes = supersedingEntry.record.id;
    const created = await perform("knowledge.create", {
      parent: state.projectId,
      record,
    });
    if (supersedingEntry) state.knowledgeCache.delete(supersedingEntry.record.id);
    if (panelState.open) {
      openKnowledgeDetail(created.record.id, { historyMode: "push" });
    }
    showToast(supersedingEntry ? "新しい知識へ置換しました" : "記録・知識を作成しました");
  }, supersedingEntry ? "置換して作成" : "作成", container => {
    if (supersedingEntry) {
      const box = node("div", "fixed-plan-box");
      box.append(
        node("strong", "", "置換元の記録は自動的に「過去」になります"),
        node("small", "", `${supersedingEntry.record.id} · ${String(supersedingEntry.record.content || "").split(/\r?\n/)[0]}`),
      );
      container.prepend(box);
    }
  });
}

function openCorrectKnowledgeDialog(entry) {
  openDialog("知識の本文を訂正", [
    { name: "content", required: true, label: "内容と根拠", type: "textarea", value: entry.record.content },
  ], async values => {
    const updated = await perform("knowledge.update", {
      id: entry.record.id,
      revision: entry.revision,
      patch: { content: requireText(values.content, "内容と根拠") },
    });
    state.knowledgeCache.set(entry.record.id, updated);
    renderPanelModal();
    showToast("本文を訂正しました");
  }, "訂正する");
}

function openRetireKnowledgeDialog(entry) {
  openDialog("記録を過去にする", [
    { name: "reason", required: true, label: "過去にする理由" },
  ], async values => {
    const updated = await perform("knowledge.update", {
      id: entry.record.id,
      revision: entry.revision,
      patch: { status: "supersed" },
      reason: requireText(values.reason, "過去にする理由"),
    });
    state.knowledgeCache.set(entry.record.id, updated);
    renderPanelModal();
    showToast("過去にしました");
  }, "過去にする");
}

function openDeleteKnowledgeDialog(entry) {
  openDialog("過去の記録・知識を削除", [], async () => {
    await perform("knowledge.delete", {
      id: entry.record.id,
      revision: entry.revision,
    });
    state.knowledgeCache.delete(entry.record.id);
    if (panelState.open) {
      openPanelModal("knowledge", { historyMode: "replace" });
    }
    showToast("記録・知識を削除しました");
  }, "削除する", container => {
    container.prepend(node("div", "danger-callout", "過去の記録・知識を一覧から除外します。採用中の記録は先に「過去にする」必要があります。"));
  }, { danger: true });
}

/* --- Worker CRUD --- */
function openCreateWorkerDialog() {
  openDialog("Worker（作業主体）を追加", [
    { name: "name", required: true, label: "担当者の名前", placeholder: "例：ローカル作業者" },
  ], async values => {
    const name = requireText(values.name, "担当者の名前");
    await api("worker.create", { record: { name } });
    clearError();
    await loadPeople();
    render();
    showToast("Workerを登録しました");
  }, "追加");
}

function openRenameWorkerDialog(worker) {
  openDialog("Worker名を変更", [
    { name: "name", required: true, label: "新しい名前", value: worker.record.name },
  ], async values => {
    const name = requireText(values.name, "新しい名前");
    const params = {
      id: worker.record.id,
      revision: worker.revision,
      patch: { name },
    };
    const updated = await api("worker.update", params);
    clearError();
    await loadPeople();
    render();
    showToast(updated?.revision === worker.revision ? "同じWorker名のため変更はありませんでした" : "Worker名を変更しました");
  }, "変更");
}

function openDeleteWorkerDialog(worker) {
  openDialog("Workerを削除", [], async () => {
    await api("worker.delete", {
      id: worker.record.id,
      revision: worker.revision,
    });
    clearError();
    await loadPeople();
    render();
    showToast("Workerを削除しました");
  }, "削除する", container => {
    container.prepend(node("div", "danger-callout",
      `Worker「${worker.record.name}」を削除します。Ticketから参照されている場合は削除できません。`));
  }, { danger: true });
}

/* ================================
   Event Wiring
   ================================ */
$("new-project").onclick = openNewProject;
$("welcome-create").onclick = openNewProject;
$("new-task").onclick = openNewTaskDialog;
$("new-ticket").onclick = () => openNewTicketDialog();
$("manage-people").onclick = () => openPeoplePanel();
$("open-knowledge").onclick = () => {
  if (!state.projectId) return;
  openPanelModal("knowledge");
};
$("open-settings").onclick = () => openPanelModal("settings");

$("refresh").onclick = async () => {
  try {
    await loadPeople();
    state.projects = (await api("project.list")).items;
    await (state.projectId ? refresh(generation, "replace") : loadProjects(null, null, "replace"));
    showToast("最新の状態を読み込みました");
  } catch (error) {
    showError(error);
  }
};

/* Filter popover interactions */
$("filter-popover").addEventListener("click", event => event.stopPropagation());
$("filter-btn").onclick = event => {
  event.stopPropagation();
  if (filterPopoverOpen) closeFilterPopover();
  else openFilterPopover();
};
$("filter-close").onclick = closeFilterPopover;
$("filter-reset").onclick = resetFilters;

$("filter-work-only-check").onchange = event => {
  if (!state.projectId) return;
  state.filters.workOnly = Boolean(event.target.checked);
  saveWorkOnly(state.projectId, state.filters.workOnly);
  if (!canvasView.userControlled) canvasView.initialized = false;
  render();
};

$("filter-worker-select").onchange = event => {
  state.filters.workerId = event.target.value || "";
  if (!canvasView.userControlled) canvasView.initialized = false;
  render();
};

$("filter-query-input").oninput = event => {
  state.filters.query = event.target.value || "";
  if (!canvasView.userControlled) canvasView.initialized = false;
  render();
};

document.addEventListener("click", event => {
  if (!filterPopoverOpen) return;
  const pop = $("filter-popover");
  const btn = $("filter-btn");
  if (!pop.contains(event.target) && !btn.contains(event.target)) {
    closeFilterPopover();
  }
});

document.addEventListener("keydown", event => {
  if (event.key === "Escape" && filterPopoverOpen) {
    closeFilterPopover();
  }
});

let lastCompactListMode = isOrcaPanelMode() || window.innerWidth <= 480;
window.addEventListener("resize", () => {
  if (filterPopoverOpen) positionFilterPopover();
  refreshHScrollBars();
  const nextCompact = isOrcaPanelMode() || window.innerWidth <= 480;
  if (nextCompact !== lastCompactListMode) {
    lastCompactListMode = nextCompact;
    if (state.view === "list" && state.snapshot) renderList();
  }
});

$("tree-dir-toggle").onclick = () => {
  setTreeDirection(state.treeDirection === "vertical" ? "horizontal" : "vertical", { persist: true, historyMode: "push", refit: true });
};
$("zoom-out").onclick = () => canvasController?.zoomOut();
$("zoom-in").onclick = () => canvasController?.zoomIn();
$("zoom-fit").onclick = () => canvasController?.fit();
$("zoom-reset").onclick = () => canvasController?.reset();

$("theme-toggle").onclick = () => applyTheme(state.resolvedTheme === "dark" ? "light" : "dark");

systemColorScheme?.addEventListener?.("change", () => {
  if (state.themeMode === "system") applyTheme("system");
});

/* Detail Modal close / back / backdrop */
$("detail-close").onclick = () => closeDetailModal({ historyMode: "push" });
$("detail-back").onclick = () => {
  const prev = modalState.backStack.pop();
  if (!prev) {
    closeDetailModal({ historyMode: "push" });
    return;
  }
  setDetailError(null);
  modalState.kind = prev.kind;
  modalState.id = prev.id;
  modalState.taskId = prev.taskId;
  modalState.ticketId = prev.ticketId;
  state.taskId = prev.taskId;
  state.ticketId = prev.ticketId;
  syncUrl("push");
  renderDetailModal();
  if (prev.ticketId) fetchTicketDetail(prev.ticketId).catch(showError);
};

$("detail-modal").addEventListener("close", () => {
  const wasOpen = modalState.open;
  modalState.open = false;
  modalState.kind = null;
  modalState.id = null;
  modalState.taskId = null;
  modalState.ticketId = null;
  modalState.backStack = [];
  setDetailError(null);
  restoreToastHost();
  if (wasOpen) syncUrl("push");
});

$("detail-modal").addEventListener("click", event => {
  if (event.target === $("detail-modal")) closeDetailModal({ historyMode: "push" });
});

/* Panel Modal close / backdrop */
$("panel-close").onclick = () => closePanelModal({ historyMode: "push" });
$("panel-modal").addEventListener("close", () => {
  const wasOpen = panelState.open;
  panelState.open = false;
  panelState.mode = null;
  panelState.knowledgeId = null;
  panelState.knowledgeLoading = false;
  setPanelError(null);
  restoreToastHost();
  if (wasOpen) syncUrl("push");
});
$("panel-modal").addEventListener("click", event => {
  if (event.target === $("panel-modal")) closePanelModal({ historyMode: "push" });
});

/* Form Dialog close / backdrop */
$("close-dialog").onclick = $("cancel-dialog").onclick = () => $("dialog").close();
$("dialog").addEventListener("close", () => {
  restoreToastHost();
});
$("dialog").addEventListener("click", event => {
  if (event.target === $("dialog")) $("dialog").close();
});

window.addEventListener("popstate", () => {
  if (isOrcaPanelMode()) return;
  const route = parseRoute(location.href);
  state.view = route.view;
  const nextDir = route.dir || loadSavedTreeDirection() || defaultTreeDirection();
  if (nextDir !== state.treeDirection) {
    state.treeDirection = nextDir;
    state.treeDirectionExplicit = Boolean(route.dir || loadSavedTreeDirection());
    canvasView.initialized = false;
    canvasView.userControlled = false;
  }
  if (route.projectId && route.projectId !== state.projectId && state.projects.some(p => p.record.id === route.projectId)) {
    selectProject(route.projectId, { taskId: route.taskId, ticketId: route.ticketId }, "none")
      .then(() => applyRouteModal(route, { historyMode: "none" }))
      .catch(showError);
    return;
  }
  state.taskId = route.taskId;
  state.ticketId = route.ticketId;
  applyRouteModal(route, { historyMode: "none" }).catch(showError);
  render();
});

/* Bootstrap & Host Integration Hooks */
state.customIcons = loadCustomIcons();
state.timeZone = loadTimeZone();
applyTheme(loadThemeMode(), { persist: false });
initHScrollBars();

async function bootstrapApp() {
  try {
    const meta = await fetchMeta();
    if (meta && meta.disabled) {
      connected(false);
      return { ok: false, disabled: true };
    }
    state.config = {
      actor: "ttjweb",
      protocol: CURRENT_PROTOCOL,
      watch_prefix: meta?.profiles ? null : "ttjcore",
      allowHosts: [],
      readOnly: false,
      authEnabled: false,
      ...(meta || {}),
    };
    if (initialRoute.modal === "settings" && state.config.profiles) {
      openPanelModal("settings", { historyMode: "none" });
    }
    await loadPeople();
    await loadProjects(
      state.projectId || initialRoute.projectId,
      { taskId: initialRoute.taskId, ticketId: initialRoute.ticketId },
      "none",
    );
    clearError();
    connected(true);
    await applyRouteModal(initialRoute, { historyMode: "replace" });
    return { ok: true };
  } catch (error) {
    connected(false);
    showError(error);
    render();
    return { ok: false, error };
  }
}

window.addEventListener("pagehide", () => {
  if (state.config.profiles) pauseApp();
});
window.addEventListener("pageshow", event => {
  if (event.persisted && state.config.profiles) location.reload();
});

async function refreshNow({ silent = true } = {}) {
  try {
    const meta = await fetchMeta();
    if (meta && meta.disabled) {
      connected(false);
      return { ok: false, disabled: true };
    }
    if (meta) {
      state.config = { ...state.config, ...meta };
    }
    await loadPeople();
    state.projects = (await api("project.list")).items;
    await (state.projectId ? refresh(generation, "replace") : loadProjects(null, null, "replace"));
    clearError();
    connected(true);
    if (!silent) showToast("最新の状態を読み込みました");
    return { ok: true };
  } catch (error) {
    connected(false);
    if (!silent) showError(error);
    return { ok: false, error };
  }
}

function pauseApp() {
  generation++;
  watchAbort?.abort();
  watchAbort = null;
  connected(false);
}

function applyExternalTheme(scheme) {
  if (scheme !== "dark" && scheme !== "light") return;
  externalThemeScheme = scheme;
  if (state.themeMode === "system") {
    applyTheme("system", { persist: false });
  }
}

window.TTJ_APP = {
  start: bootstrapApp,
  reload: bootstrapApp,
  refreshNow,
  pause: pauseApp,
  applyExternalTheme,
  showToast,
  setTreeDirection,
  getRouteUrl: () => routeUrl(currentRouteState()),
  getState: () => ({
    view: state.view,
    treeDirection: state.treeDirection,
    projectId: state.projectId,
    taskId: state.taskId,
    ticketId: state.ticketId,
    route: currentRouteState(),
    readOnly: isReadOnly(),
    themeMode: state.themeMode,
    resolvedTheme: state.resolvedTheme,
  }),
};

if (!getBridge()?.deferBootstrap) {
  bootstrapApp();
}
