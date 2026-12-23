// ==UserScript==
// @name         NodeSeek Enhanced Replies and Inbox
// @name:zh-CN   NodeSeek 楼中楼与消息箱增强
// @namespace    https://github.com/indincys/tampermonkey-scripts-library
// @version      2.0.1
// @description  List topic previews, compact nested replies, folded signatures, inline replies and image previews, with the existing inbox and check-in features.
// @description:zh-CN 列表直接预览、简洁楼中楼、右侧折叠签名、窗内回复与大图，保留消息箱、用户信息和签到功能。
// @author       indincys / Codex
// @match        https://www.nodeseek.com/*
// @match        https://nodeseek.com/*
// @run-at       document-idle
// @grant        none
// @license      MIT
// @downloadURL  https://raw.githubusercontent.com/indincys/tampermonkey-scripts-library/main/scripts/nodeseek-auto-nested-replies.user.js
// @updateURL    https://raw.githubusercontent.com/indincys/tampermonkey-scripts-library/main/scripts/nodeseek-auto-nested-replies.user.js
// ==/UserScript==

(function () {
  "use strict";

  const CONFIG = {
    maxDepth: 4,
    rerenderDelayMs: 180,
    minParentFloor: 1,
    warmupDelaysMs: [250, 700, 1500, 3000, 6000],
    profileCacheKey: "ns-auto-nested-profile-cache-v3",
    profileCacheTtlMs: 6 * 60 * 60 * 1000,
    profileConcurrency: 3,
    collapseFromDepth: Infinity,
    autoPageThresholdPx: 900,
    autoPageRetryDelayMs: 800,
    commentsPerPage: 10,
    checkinEnabled: true,
    checkinStorageKey: "ns-auto-checkin-state-v1",
    checkinDelayMs: 2600,
    checkinPendingBackoffMs: 25 * 1000,
    checkinFailureBackoffMs: 30 * 60 * 1000,
    checkinToastMs: 5600,
  };

  let scheduled = 0;
  let profileScheduled = 0;
  let currentPath = "";
  let started = false;
  let applying = false;
  let observer = null;
  let observedTarget = null;
  let autoPageState = null;
  let checkinScheduled = 0;
  let checkinRunning = false;
  let checkinToastTimer = 0;
  let activeProfileRequests = 0;
  const profileCache = loadProfileCache();
  const profileQueue = [];
  const profilePending = new Map();

  function topicPageFromPath(pathname = location.pathname) {
    const match = pathname.match(/^\/post-(\d+)-(\d+)\/?$/);
    return match
      ? {
          topicId: match[1],
          page: Number(match[2]),
        }
      : null;
  }

  function postUrlInfo(rawUrl, baseUrl = location.href) {
    let url;
    try {
      url = new URL(rawUrl, baseUrl);
    } catch {
      return null;
    }

    if (url.origin !== location.origin) {
      return null;
    }

    const info = topicPageFromPath(url.pathname);
    return info ? { ...info, url } : null;
  }

  function getTopicId() {
    return topicPageFromPath()?.topicId || null;
  }

  function floorNumber(comment) {
    const id = comment?.id || "";
    return /^\d+$/.test(id) ? Number(id) : null;
  }

  function sameTopicFloorFromLink(link, topicId) {
    let url;
    try {
      url = new URL(link.getAttribute("href") || "", location.href);
    } catch {
      return null;
    }

    if (url.hostname !== location.hostname) {
      return null;
    }

    const pathMatch = url.pathname.match(/^\/post-(\d+)-(\d+)\/?$/);
    if (!pathMatch || pathMatch[1] !== topicId) {
      return null;
    }

    const floorMatch = url.hash.match(/^#(\d+)$/);
    return floorMatch ? Number(floorMatch[1]) : null;
  }

  function findParentFloor(comment, topicId) {
    const selfFloor = floorNumber(comment);
    if (selfFloor === null) {
      return null;
    }

    const links = Array.from(comment.querySelectorAll(":scope > .post-content a[href]"));
    const floors = links
      .map((link) => sameTopicFloorFromLink(link, topicId))
      .filter(
        (floor) =>
          Number.isInteger(floor) &&
          floor >= CONFIG.minParentFloor &&
          floor !== selfFloor &&
          floor < selfFloor
      );

    return floors.length ? Math.max(...floors) : null;
  }

  function collectComments() {
    return Array.from(document.querySelectorAll(".nsk-post .content-item[id], .comments .content-item[id]")).filter(
      (comment) => floorNumber(comment) !== null
    );
  }

  function commentsList() {
    return document.querySelector(".comment-container .comments");
  }

  function createAutoPageState() {
    const info = topicPageFromPath();
    return {
      topicId: info?.topicId || "",
      loadedPages: new Set(info ? [info.page] : []),
      nextUrl: "",
      loading: false,
      done: false,
      error: false,
      statusEl: null,
    };
  }

  function clearAutoPageStatus() {
    autoPageState?.statusEl?.remove();
    document.querySelectorAll(".ns-auto-page-status").forEach((status) => status.remove());
  }

  function resetAutoPageState({ render = true } = {}) {
    clearAutoPageStatus();
    currentPath = location.pathname;
    autoPageState = createAutoPageState();
    updateNextPageFromDocument(document);
    if (render) {
      renderAutoPageStatus();
    }
  }

  function getAutoPageState() {
    if (!autoPageState || currentPath !== location.pathname) {
      resetAutoPageState({ render: false });
    }

    return autoPageState;
  }

  function updateAutoPageRootClass() {
    const state = autoPageState;
    const active = Boolean(
      topicPageFromPath() &&
      commentsList() &&
      state &&
      (state.loadedPages.size > 1 || state.loading || state.error)
    );
    document.documentElement.classList.toggle("ns-auto-page-active", active);
  }

  function findNextPageUrl(sourceDoc = document, baseUrl = location.href) {
    const state = getAutoPageState();
    const sourceInfo = postUrlInfo(baseUrl);
    const topicId = state.topicId || sourceInfo?.topicId;
    if (!topicId) {
      return "";
    }

    const candidates = Array.from(sourceDoc.querySelectorAll("a.pager-next[href], .nsk-pager a[href]"))
      .map((link) => postUrlInfo(link.getAttribute("href"), baseUrl))
      .filter(
        (info) =>
          info &&
          info.topicId === topicId &&
          Number.isInteger(info.page) &&
          !state.loadedPages.has(info.page)
      )
      .sort((a, b) => a.page - b.page);

    return candidates[0]?.url.href || "";
  }

  function updateNextPageFromDocument(sourceDoc = document, baseUrl = location.href) {
    const state = getAutoPageState();
    if (state.loading || state.done) {
      return;
    }

    const nextUrl = findNextPageUrl(sourceDoc, baseUrl);
    if (nextUrl) {
      state.nextUrl = nextUrl;
      state.error = false;
    } else if (state.loadedPages.size > 0 && commentsList()) {
      state.done = true;
    }
  }

  function ensureAutoPageStatus() {
    const list = commentsList();
    if (!list) {
      return null;
    }

    const state = getAutoPageState();
    if (state.statusEl?.isConnected) {
      return state.statusEl;
    }

    const status = document.createElement("div");
    status.className = "ns-auto-page-status";
    const text = document.createElement("span");
    text.className = "ns-auto-page-status__text";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ns-auto-page-status__button";
    button.addEventListener("click", () => loadNextPage("manual"));
    status.append(text, button);
    list.insertAdjacentElement("afterend", status);
    state.statusEl = status;
    return status;
  }

  function renderAutoPageStatus() {
    updateAutoPageRootClass();
    const state = getAutoPageState();
    const status = ensureAutoPageStatus();
    if (!status) {
      return;
    }

    const text = status.querySelector(".ns-auto-page-status__text");
    const button = status.querySelector(".ns-auto-page-status__button");
    const stateName = state.loading ? "loading" : state.done ? "done" : state.error ? "error" : "ready";
    if (status.dataset.state !== stateName) {
      status.dataset.state = stateName;
    }

    const quietDone = state.done && state.loadedPages.size <= 1;
    if (status.hidden !== quietDone) {
      status.hidden = quietDone;
    }
    if (quietDone) {
      return;
    }

    const setText = (element, value) => {
      if (element.textContent !== value) {
        element.textContent = value;
      }
    };

    const setButton = (hidden, value = "") => {
      if (button.hidden !== hidden) {
        button.hidden = hidden;
      }
      if (!hidden && button.textContent !== value) {
        button.textContent = value;
      }
    };

    if (state.loading) {
      setText(text, "正在加载下一页...");
      setButton(true);
      return;
    }

    if (state.error) {
      setText(text, "下一页加载失败");
      setButton(false, "重试");
      return;
    }

    if (state.done) {
      setText(text, "已到最后一页");
      setButton(true);
      return;
    }

    if (state.nextUrl) {
      const nextInfo = postUrlInfo(state.nextUrl);
      setText(text, nextInfo ? `下一页：第 ${nextInfo.page} 页` : "还有下一页");
      setButton(true);
      return;
    }

    setText(text, "检测下一页...");
    setButton(true);
  }

  function nearPageBottom() {
    const root = document.documentElement;
    return root.scrollHeight - (window.scrollY + window.innerHeight) <= CONFIG.autoPageThresholdPx;
  }

  function insertPageDivider(page) {
    const list = commentsList();
    if (!list || list.querySelector(`:scope > .ns-auto-page-divider[data-page="${page}"]`)) {
      return;
    }

    const divider = document.createElement("li");
    divider.className = "ns-auto-page-divider";
    divider.dataset.page = String(page);
    divider.textContent = `第 ${page} 页`;
    list.append(divider);
  }

  function appendFetchedComments(sourceDoc, page) {
    const list = commentsList();
    if (!list) {
      return 0;
    }

    const existingIds = new Set(collectComments().map((comment) => comment.id));
    const incoming = Array.from(sourceDoc.querySelectorAll(".comments > .content-item[id]")).filter(
      (comment) => floorNumber(comment) !== null && !existingIds.has(comment.id)
    );

    if (!incoming.length) {
      return 0;
    }

    insertPageDivider(page);
    incoming.forEach((comment) => {
      const imported = document.importNode(comment, true);
      imported.dataset.nsSourcePage = String(page);
      list.append(imported);
      existingIds.add(comment.id);
    });
    return incoming.length;
  }

  async function loadNextPage(reason = "auto") {
    const state = getAutoPageState();
    updateNextPageFromDocument(document);
    if (state.loading || state.done || !state.nextUrl) {
      renderAutoPageStatus();
      return;
    }

    state.loading = true;
    state.error = false;
    renderAutoPageStatus();

    const targetUrl = state.nextUrl;
    try {
      const response = await fetch(targetUrl, {
        credentials: "same-origin",
        headers: {
          accept: "text/html,application/xhtml+xml",
        },
      });
      if (!response.ok) {
        throw new Error(`page ${targetUrl}: ${response.status}`);
      }

      const html = await response.text();
      const doc = new DOMParser().parseFromString(html, "text/html");
      const pageInfo = postUrlInfo(response.url || targetUrl);
      if (!pageInfo || pageInfo.topicId !== state.topicId) {
        throw new Error("unexpected page");
      }

      const appended = appendFetchedComments(doc, pageInfo.page);
      state.loadedPages.add(pageInfo.page);
      state.nextUrl = findNextPageUrl(doc, response.url || targetUrl);
      state.done = !state.nextUrl;
      state.error = false;
      if (appended > 0) {
        observeBestTarget();
        applyNesting();
        applyUserProfiles();
      }
    } catch {
      state.error = true;
    } finally {
      state.loading = false;
      renderAutoPageStatus();
      if (reason === "auto" && !state.error && !state.done && nearPageBottom()) {
        window.setTimeout(() => loadNextPage("auto"), CONFIG.autoPageRetryDelayMs);
      }
    }
  }

  function maybeLoadNextPage() {
    const state = getAutoPageState();
    updateNextPageFromDocument(document);
    renderAutoPageStatus();
    if (!state.loading && !state.done && state.nextUrl && nearPageBottom()) {
      loadNextPage("auto");
    }
  }

  function checkinTodayKey(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function readCheckinState() {
    try {
      const parsed = JSON.parse(localStorage.getItem(CONFIG.checkinStorageKey) || "{}");
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeCheckinState(patch) {
    const next = {
      ...readCheckinState(),
      ...patch,
    };

    try {
      localStorage.setItem(CONFIG.checkinStorageKey, JSON.stringify(next));
    } catch {
      // Ignore storage failures. The request itself should not be blocked by private-mode storage.
    }

    return next;
  }

  function checkinDoneToday(state = readCheckinState()) {
    return (
      state.date === checkinTodayKey() &&
      (state.status === "success" || state.status === "already")
    );
  }

  function shouldSkipCheckin() {
    const state = readCheckinState();
    if (checkinDoneToday(state)) {
      return true;
    }

    const lastAttemptAt = Number(state.lastAttemptAt || 0);
    if (state.lastAttemptDate !== checkinTodayKey() || lastAttemptAt <= 0) {
      return false;
    }

    const backoffMs = state.status === "pending" ? CONFIG.checkinPendingBackoffMs : CONFIG.checkinFailureBackoffMs;
    return ["pending", "login", "error"].includes(state.status) && Date.now() - lastAttemptAt < backoffMs;
  }

  function messageFromCheckinPayload(payload, fallbackText) {
    const candidates = [
      payload?.message,
      payload?.msg,
      payload?.detail?.message,
      payload?.detail?.msg,
      payload?.data?.message,
      payload?.data?.msg,
      typeof payload?.detail === "string" ? payload.detail : "",
      typeof payload?.data === "string" ? payload.data : "",
      fallbackText,
    ];

    return candidates
      .map((value) => String(value || "").replace(/\s+/g, " ").trim())
      .find(Boolean) || "";
  }

  function parseCheckinResult(statusCode, text) {
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }

    const message = messageFromCheckinPayload(payload, text).slice(0, 140);
    const inspectText = `${message} ${String(text || "").slice(0, 360)}`.toLowerCase();
    const already = /已签到|已经签到|今日.*签到|already\s*signed|checked\s*in|signed\s*in/.test(inspectText);
    const loginRequired = /未登录|请先登录|登录后|user\s*not\s*found|login|unauthorized|forbidden/.test(inspectText);
    const apiSuccess =
      payload?.success === true ||
      payload?.ok === true ||
      payload?.code === 0 ||
      payload?.code === 200 ||
      payload?.status === 0 ||
      payload?.status === 200 ||
      payload?.status === true ||
      payload?.status === "success";
    const successText = /签到成功|打卡成功|签到.*成功|获得.*?(鸡腿|积分|经验|奖励)|successfully|success/.test(inspectText);

    if (apiSuccess || (statusCode >= 200 && statusCode < 300 && successText && !loginRequired)) {
      return {
        ok: true,
        status: already ? "already" : "success",
        message: message || "签到成功",
      };
    }

    if (already) {
      return {
        ok: true,
        status: "already",
        message: message || "今日已签到",
      };
    }

    if (statusCode === 401 || statusCode === 403 || loginRequired) {
      return {
        ok: false,
        status: "login",
        message: "未登录或会话过期，已跳过自动签到",
      };
    }

    return {
      ok: false,
      status: "error",
      message: message || `签到接口返回 ${statusCode || "未知状态"}`,
    };
  }

  function showCheckinToast(message, tone = "success") {
    if (!message) {
      return;
    }

    if (!document.body) {
      window.setTimeout(() => showCheckinToast(message, tone), 200);
      return;
    }

    let toast = document.querySelector(".ns-auto-checkin-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.className = "ns-auto-checkin-toast";
      toast.setAttribute("role", "status");
      toast.setAttribute("aria-live", "polite");
      document.body.append(toast);
    }

    toast.dataset.tone = tone;
    toast.textContent = message;
    toast.dataset.visible = "true";

    window.clearTimeout(checkinToastTimer);
    checkinToastTimer = window.setTimeout(() => {
      toast.dataset.visible = "false";
      window.setTimeout(() => {
        if (toast.dataset.visible !== "true") {
          toast.remove();
        }
      }, 180);
    }, CONFIG.checkinToastMs);
  }

  function notifyCheckinResult(result, today) {
    if (!result?.ok) {
      return;
    }

    const state = readCheckinState();
    if (state.notifiedDate === today && state.notifiedStatus === result.status) {
      return;
    }

    const label = result.status === "already" ? "NodeSeek 今日已签到" : "NodeSeek 签到成功";
    const duplicate =
      result.status === "already"
        ? /已签到|已经签到/.test(result.message)
        : /签到成功|打卡成功|success/i.test(result.message);
    const suffix = result.message && !duplicate ? `：${result.message}` : "";
    showCheckinToast(`${label}${suffix}`, result.status === "already" ? "already" : "success");
    writeCheckinState({
      notifiedAt: Date.now(),
      notifiedDate: today,
      notifiedStatus: result.status,
    });
  }

  async function runAutoCheckin() {
    if (!CONFIG.checkinEnabled || checkinRunning || shouldSkipCheckin()) {
      return;
    }

    checkinRunning = true;
    const today = checkinTodayKey();
    writeCheckinState({
      status: "pending",
      lastAttemptAt: Date.now(),
      lastAttemptDate: today,
    });

    try {
      const response = await fetch("/api/attendance", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          accept: "application/json, text/plain, */*",
          "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
          "x-requested-with": "XMLHttpRequest",
        },
        body: "random=true",
      });
      const text = await response.text();
      const result = parseCheckinResult(response.status, text);

      writeCheckinState({
        date: result.ok ? today : undefined,
        status: result.status,
        message: result.message,
        lastAttemptAt: Date.now(),
        lastAttemptDate: today,
      });

      if (result.ok) {
        notifyCheckinResult(result, today);
      } else if (result.status !== "login") {
        console.debug("[NodeSeek Auto Nested Replies] auto check-in skipped:", result.message);
      }
    } catch (error) {
      writeCheckinState({
        status: "error",
        message: error?.message || String(error),
        lastAttemptAt: Date.now(),
        lastAttemptDate: today,
      });
      console.debug("[NodeSeek Auto Nested Replies] auto check-in failed:", error);
    } finally {
      checkinRunning = false;
    }
  }

  function scheduleCheckin(delay = CONFIG.checkinDelayMs) {
    window.clearTimeout(checkinScheduled);
    checkinScheduled = window.setTimeout(runAutoCheckin, delay);
  }

  function loadProfileCache() {
    try {
      const parsed = JSON.parse(localStorage.getItem(CONFIG.profileCacheKey) || "{}");
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveProfileCache() {
    try {
      localStorage.setItem(CONFIG.profileCacheKey, JSON.stringify(profileCache));
    } catch {
      // Ignore quota and private-mode failures. The badge still works for this page load.
    }
  }

  function getMemberIdFromAuthor(authorLink) {
    const href = authorLink?.getAttribute("href") || "";
    const match = href.match(/^\/space\/(\d+)\/?$/);
    return match ? match[1] : null;
  }

  function normalizeJoinDays(value) {
    if (!value) {
      return "";
    }

    const text = String(value).trim();
    const days = text.match(/^(\d+)\s*days?\s*ago$/i);
    if (days) {
      return `${days[1]}天`;
    }

    return text
      .replace(/\s*days?\s*ago/i, "天")
      .replace(/\s*day\s*ago/i, "天")
      .replace(/\s+/g, "");
  }

  function cachedProfile(memberId) {
    const record = profileCache[memberId];
    if (!record || Date.now() - record.cachedAt > CONFIG.profileCacheTtlMs) {
      return null;
    }

    return record.data;
  }

  function profileFromApi(detail) {
    const rank = Number(detail?.rank);
    const joinDays = normalizeJoinDays(detail?.created_at_str);
    const signature = String(detail?.readme || detail?.bio || "")
      .replace(/\r\n/g, "\n")
      .trim();
    return {
      rank: Number.isFinite(rank) ? rank : null,
      joinDays,
      signature,
    };
  }

  async function fetchProfile(memberId) {
    const cached = cachedProfile(memberId);
    if (cached) {
      return cached;
    }

    if (profilePending.has(memberId)) {
      return profilePending.get(memberId);
    }

    const request = fetch(`/api/account/getInfo/${memberId}?readme=1`, {
      credentials: "same-origin",
      headers: {
        accept: "application/json",
      },
    })
      .then((response) => {
        if (!response.ok) {
          throw new Error(`profile ${memberId}: ${response.status}`);
        }
        return response.json();
      })
      .then((json) => {
        if (!json?.success) {
          throw new Error(`profile ${memberId}: api failed`);
        }

        const data = profileFromApi(json.detail);
        profileCache[memberId] = {
          cachedAt: Date.now(),
          data,
        };
        saveProfileCache();
        return data;
      })
      .catch(() => null)
      .finally(() => {
        profilePending.delete(memberId);
      });

    profilePending.set(memberId, request);
    return request;
  }

  function rankTone(rank) {
    if (!Number.isFinite(rank)) {
      return "unknown";
    }

    return String(Math.max(0, Math.min(9, rank)));
  }

  function normalizeSignature(signature) {
    return String(signature || "")
      .replace(/\r\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, 600);
  }

  function interactiveTarget(target) {
    return Boolean(target?.closest?.("a, button, input, textarea, select, label, summary, .comment-menu"));
  }

  function scopedDataAttributeFrom(element) {
    if (!element?.attributes) {
      return "";
    }

    return Array.from(element.attributes).find((attribute) => /^data-v-/.test(attribute.name))?.name || "";
  }

  function commentMenuScopeAttribute(comment) {
    const source =
      comment.querySelector(":scope > .comment-menu, :scope > .comment-menu-mount, .comment-menu, .comment-menu-mount") ||
      document.querySelector(".comment-menu, .comment-menu-mount");
    return scopedDataAttributeFrom(source);
  }

  function applyScopeAttribute(element, scopeAttribute) {
    if (scopeAttribute) {
      element.setAttribute(scopeAttribute, "");
    }
  }

  function existingNestedActionMenu(comment) {
    return comment.querySelector(
      ":scope > .comment-menu:not(.ns-auto-nested-fallback-menu), :scope > .comment-menu-mount .comment-menu"
    );
  }

  function menuHasReplyAction(menu) {
    if (!menu) {
      return false;
    }

    return Boolean(
      menu.querySelector('[href="#back"], [title*="回复"], .menu-item') &&
      /回复/.test(menu.textContent || "")
    );
  }

  function createNestedMenuItem(action, label, iconId, scopeAttribute) {
    const item = document.createElement("div");
    item.className = "menu-item";
    item.dataset.nsNestedAction = action;
    item.setAttribute("role", "button");
    item.tabIndex = 0;
    applyScopeAttribute(item, scopeAttribute);

    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("class", "iconpark-icon");
    icon.setAttribute("aria-hidden", "true");
    applyScopeAttribute(icon, scopeAttribute);

    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", iconId);
    icon.append(use);

    const text = document.createElement("span");
    text.textContent = label;
    applyScopeAttribute(text, scopeAttribute);

    item.append(icon, text);
    return item;
  }

  function ensureNestedActionMenu(comment) {
    const nativeMenu = existingNestedActionMenu(comment);
    const fallback = comment.querySelector(":scope > .ns-auto-nested-fallback-menu");
    if (menuHasReplyAction(nativeMenu)) {
      fallback?.remove();
      return;
    }

    if (fallback) {
      return;
    }

    const scopeAttribute = commentMenuScopeAttribute(comment);
    const menu = document.createElement("div");
    menu.className = "comment-menu ns-auto-nested-fallback-menu";
    menu.dataset.nsFallbackMenu = "true";
    applyScopeAttribute(menu, scopeAttribute);
    menu.append(
      createNestedMenuItem("quote", "引用", "#quote", scopeAttribute),
      createNestedMenuItem("reply", "回复", "#back", scopeAttribute)
    );

    menu.addEventListener("click", (event) => {
      const item = event.target.closest?.(".menu-item[data-ns-nested-action]");
      if (!item || !menu.contains(item)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      handleNestedFallbackAction(comment, item.dataset.nsNestedAction);
    });

    menu.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") {
        return;
      }

      const item = event.target.closest?.(".menu-item[data-ns-nested-action]");
      if (!item || !menu.contains(item)) {
        return;
      }

      event.preventDefault();
      handleNestedFallbackAction(comment, item.dataset.nsNestedAction);
    });

    const signature = comment.querySelector(":scope > .ns-auto-nested-signature");
    if (signature) {
      signature.insertAdjacentElement("beforebegin", menu);
      return;
    }

    const content = comment.querySelector(":scope > .post-content");
    if (content) {
      content.insertAdjacentElement("afterend", menu);
      return;
    }

    comment.append(menu);
  }

  function nativeActionItem(comment, action) {
    const iconId = action === "quote" ? "#quote" : "#back";
    const label = action === "quote" ? "引用" : "回复";
    const items = Array.from(
      comment.querySelectorAll(".comment-menu:not(.ns-auto-nested-fallback-menu) .menu-item")
    );

    return items.find((item) => {
      const text = (item.textContent || "").replace(/\s+/g, "");
      return item.querySelector(`[href="${iconId}"]`) || text === label || item.title?.includes(label);
    });
  }

  function triggerNativeAction(comment, action) {
    const item = nativeActionItem(comment, action);
    if (!item) {
      return false;
    }

    item.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        view: window,
      })
    );
    return true;
  }

  function nestedCommentAuthor(comment) {
    const author =
      comment.querySelector(":scope > .nsk-content-meta-info .author-name[href^='/space/']") ||
      comment.querySelector(":scope > .nsk-content-meta-info .author-name") ||
      comment.querySelector(".author-name[href^='/space/']");
    return (author?.textContent || "").replace(/\s+/g, " ").trim();
  }

  function pageForComment(comment) {
    const explicit = Number(comment.dataset.nsSourcePage || 0);
    if (Number.isInteger(explicit) && explicit > 0) {
      return explicit;
    }

    const floor = floorNumber(comment);
    if (!Number.isInteger(floor) || floor <= 0) {
      return topicPageFromPath()?.page || 1;
    }

    return Math.max(1, Math.ceil(floor / CONFIG.commentsPerPage));
  }

  function replyReferenceMarkdown(comment) {
    const topicId = getTopicId();
    const floor = floorNumber(comment);
    if (!topicId || !Number.isInteger(floor)) {
      return "";
    }

    const author = nestedCommentAuthor(comment);
    const page = pageForComment(comment);
    const mention = author ? `@${author} ` : "";
    return `${mention}[#${floor}](/post-${topicId}-${page}#${floor})\n\n`;
  }

  function quotedCommentMarkdown(comment) {
    const content = comment.querySelector(":scope > .post-content");
    const text = (content?.innerText || content?.textContent || "")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, 500);
    if (!text) {
      return "";
    }

    return `${text.split("\n").map((line) => `> ${line}`).join("\n")}\n\n`;
  }

  function findEditorTextTarget() {
    return (
      document.querySelector(".md-editor textarea") ||
      document.querySelector("#editor-body textarea") ||
      document.querySelector("textarea") ||
      document.querySelector(".cm-content[contenteditable='true']") ||
      document.querySelector("[contenteditable='true']")
    );
  }

  function dispatchEditorInput(target, text) {
    if (typeof InputEvent === "function") {
      target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      return;
    }

    target.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function insertTextIntoEditor(text) {
    const target = findEditorTextTarget();
    if (!target || !text) {
      return false;
    }

    target.scrollIntoView?.({ block: "center", behavior: "smooth" });
    target.focus?.();

    if ("setRangeText" in target) {
      const start = target.selectionStart ?? target.value.length;
      const end = target.selectionEnd ?? target.value.length;
      const prefix = start > 0 && !/\n$/.test(target.value.slice(0, start)) ? "\n" : "";
      target.setRangeText(`${prefix}${text}`, start, end, "end");
      dispatchEditorInput(target, text);
      target.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }

    if (target.isContentEditable) {
      document.execCommand("insertText", false, text);
      dispatchEditorInput(target, text);
      return true;
    }

    return false;
  }

  function handleNestedFallbackAction(comment, action) {
    if (triggerNativeAction(comment, action)) {
      return;
    }

    const reference = replyReferenceMarkdown(comment);
    const quote = action === "quote" ? quotedCommentMarkdown(comment) : "";
    if (!insertTextIntoEditor(`${quote}${reference}`)) {
      console.debug("[NodeSeek Auto Nested Replies] reply editor was not found for nested action");
    }
  }

  function foldNativeSignature(comment) {
    if (!comment || comment.querySelector(':scope > .ns-native-signature')) return;
    const signature = [...comment.querySelectorAll('.signature,.post-signature,.comment-signature')]
      .find(node => node.closest('.content-item') === comment && !node.closest('blockquote'));
    if (!signature) return;
    const meta = comment.querySelector(':scope > .nsk-content-meta-info') || comment;
    const panel = document.createElement('div'); panel.className = 'ns-native-signature'; panel.hidden = true;
    const button = document.createElement('button'); button.type = 'button'; button.className = 'ns-native-signature-button';
    button.textContent = '签名'; button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', event => {
      event.preventDefault(); event.stopPropagation();
      panel.hidden = !panel.hidden; button.setAttribute('aria-expanded', String(!panel.hidden));
    });
    signature.replaceWith(panel); panel.append(signature);
    // 保留原签名节点及其链接，不转换成个人简介，也不猜测普通 hr 后的正文。
    const content = comment.querySelector(':scope > .post-content');
    if (content && content.contains(panel)) content.insertAdjacentElement('afterend', panel);
    meta.append(button);
  }
  function setupNestedSignatureToggle(comment) { foldNativeSignature(comment); }

  function paragraphWithoutParentReferences(paragraph) {
    const clone = paragraph.cloneNode(true);
    clone.querySelectorAll(".ns-auto-parent-reference").forEach((element) => element.remove());
    return clone.textContent.replace(/\s+/g, "").trim();
  }

  function onlyParentMentionLeft(text) {
    return /^@[\w.\-_\u4e00-\u9fff]+$/.test(text);
  }

  function hideParentMentionBefore(link) {
    let cursor = link.previousSibling;
    while (cursor && cursor.nodeType === Node.TEXT_NODE && !cursor.textContent.trim()) {
      const previous = cursor.previousSibling;
      cursor.textContent = "";
      cursor = previous;
    }

    if (!cursor) {
      return;
    }

    if (cursor.nodeType === Node.ELEMENT_NODE) {
      const text = cursor.textContent.trim();
      if (cursor.matches("a") && /^@/.test(text)) {
        cursor.classList.add("ns-auto-parent-reference");
      }
      return;
    }

    if (cursor.nodeType === Node.TEXT_NODE) {
      cursor.textContent = cursor.textContent.replace(/@[\w.\-_\u4e00-\u9fff]+\s*$/, "");
    }
  }

  function comparableText(text) {
    return String(text || "")
      .replace(/\s+/g, "")
      .trim();
  }

  function normalizedReplyBodyText(root, topicId, options = {}) {
    if (!root) {
      return "";
    }

    const clone = root.cloneNode(true);
    if (options.dropBlockquotes) {
      clone.querySelectorAll("blockquote").forEach((element) => element.remove());
    }
    clone
      .querySelectorAll(
        ".ns-auto-parent-reference, .ns-auto-parent-reference-line, .ns-auto-inline-signature, .ns-auto-redundant-parent-quote"
      )
      .forEach((element) => element.remove());
    clone.querySelectorAll("br").forEach((element) => element.replaceWith(document.createTextNode("\n")));
    clone.querySelectorAll("a[href]").forEach((link) => {
      const text = (link.textContent || "").trim();
      if (Number.isInteger(sameTopicFloorFromLink(link, topicId)) || /^@/.test(text) || /^\/member\?t=/.test(link.getAttribute("href") || "")) {
        link.replaceWith(document.createTextNode(" "));
      }
    });

    const lines = (clone.textContent || "")
      .replace(/发布于\d{4}[^\n]*/g, "\n")
      .split(/\n+/)
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((line) => !/^#?\d+\s*发布于/.test(line));

    return comparableText(lines.join("\n"));
  }

  function normalizedCommentBodyText(comment, topicId) {
    const content = comment?.querySelector(":scope > .post-content");
    const withoutQuotes = normalizedReplyBodyText(content, topicId, { dropBlockquotes: true });
    return withoutQuotes || normalizedReplyBodyText(content, topicId);
  }

  function sameTopicFloorsIn(element, topicId) {
    return Array.from(element?.querySelectorAll?.("a[href]") || [])
      .map((link) => sameTopicFloorFromLink(link, topicId))
      .filter((floor) => Number.isInteger(floor));
  }

  function hideRedundantParentQuoteBlocks(comment, parent, parentFloor, topicId) {
    const content = comment.querySelector(":scope > .post-content");
    const parentKey = normalizedCommentBodyText(parent, topicId);
    if (!content || !parentKey) {
      return;
    }

    Array.from(content.querySelectorAll(":scope > blockquote")).forEach((quote) => {
      const floors = sameTopicFloorsIn(quote, topicId);
      if (floors[0] !== parentFloor) {
        return;
      }

      const quoteKey = normalizedReplyBodyText(quote, topicId);
      if (quoteKey && quoteKey === parentKey) {
        quote.classList.add("ns-auto-redundant-parent-quote");
        quote.hidden = true;
        comment.dataset.nsRedundantQuoteHidden = "true";
      }
    });
  }

  function hideNestedInlineSignature(comment, signatureText) {
    const signatureKey = comparableText(signatureText);
    const content = comment.querySelector(":scope > .post-content");
    if (!content || !signatureKey) {
      return;
    }

    Array.from(content.children).forEach((child) => {
      if (comparableText(child.textContent) === signatureKey) {
        child.classList.add("ns-auto-inline-signature");
        const previous = child.previousElementSibling;
        if (previous && (previous.tagName === "HR" || !comparableText(previous.textContent))) {
          previous.classList.add("ns-auto-inline-signature");
        }
      }
    });
  }

  function ensureNestedSignature(comment, signatureText) {
    const normalized = normalizeSignature(signatureText);
    let signature = comment.querySelector(":scope > .ns-auto-nested-signature");
    if (!signature) {
      signature = document.createElement("div");
      signature.className = "ns-auto-nested-signature";
      const content = comment.querySelector(":scope > .post-content");
      if (content) {
        content.insertAdjacentElement("afterend", signature);
      } else {
        comment.append(signature);
      }
    }

    if (!normalized) {
      signature.hidden = true;
      signature.textContent = "";
      comment.dataset.nsSignatureAvailable = "false";
      comment.removeAttribute("title");
      return;
    }

    signature.hidden = false;
    signature.textContent = normalized;
    comment.dataset.nsSignatureAvailable = "true";
    if (!comment.dataset.signatureOpen) {
      comment.dataset.signatureOpen = "false";
    }
    comment.title = "点击显示/隐藏签名";
  }

  function markInlineSignatureCandidate(comment) { foldNativeSignature(comment); }

  function hideLeadingReplyReferences(comment, topicId) {
    const content = comment.querySelector(":scope > .post-content");
    const selfFloor = floorNumber(comment);
    if (!content || !topicId || !Number.isInteger(selfFloor)) {
      return;
    }

    const paragraphs = Array.from(content.querySelectorAll(":scope > p"));
    for (const paragraph of paragraphs) {
      const references = Array.from(paragraph.querySelectorAll("a[href]")).filter((link) => {
        const floor = sameTopicFloorFromLink(link, topicId);
        return Number.isInteger(floor) && floor < selfFloor;
      });

      references.forEach((link) => {
        hideParentMentionBefore(link);
        link.classList.add("ns-auto-parent-reference");
      });

      const remaining = paragraphWithoutParentReferences(paragraph);
      if (paragraph.querySelector(".ns-auto-parent-reference") && (!remaining || onlyParentMentionLeft(remaining))) {
        paragraph.classList.add("ns-auto-parent-reference-line");
      }

      if (remaining && !onlyParentMentionLeft(remaining)) {
        break;
      }
    }
  }

  function prepareNestedComment(comment, parent, parentFloor, topicId) {
    comment.classList.add("ns-auto-nested-item");
    comment.dataset.nsNestedParent = String(parentFloor || "");
    hideLeadingReplyReferences(comment, topicId);
    hideRedundantParentQuoteBlocks(comment, parent, parentFloor, topicId);
    markInlineSignatureCandidate(comment);
    ensureNestedActionMenu(comment);
    setupNestedSignatureToggle(comment);
  }

  function renderNestedSignature(authorLink) {
    foldNativeSignature(authorLink.closest('.content-item'));
  }

  function renderProfileBadge(authorLink, profile) {
    if (!profile || !authorLink || !authorLink.parentElement) {
      return;
    }

    let badge = authorLink.parentElement.querySelector(":scope > .ns-auto-user-profile-badge");
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "ns-auto-user-profile-badge";
      authorLink.insertAdjacentElement("afterend", badge);
    }

    const rankText = profile.rank === null ? "Lv?" : `Lv${profile.rank}`;
    const joinText = profile.joinDays || "未知";
    badge.dataset.rank = rankTone(profile.rank);
    badge.textContent = `${rankText} · ${joinText}`;
    badge.title = `等级 ${rankText}，加入 ${joinText}`;
    renderNestedSignature(authorLink, profile);
  }

  function enqueueProfile(authorLink, memberId) {
    if (!memberId || authorLink.dataset.nsProfileQueued === "true") {
      return;
    }

    const cached = cachedProfile(memberId);
    if (cached) {
      renderProfileBadge(authorLink, cached);
      return;
    }

    authorLink.dataset.nsProfileQueued = "true";
    profileQueue.push({ authorLink, memberId });
  }

  function pumpProfileQueue() {
    while (activeProfileRequests < CONFIG.profileConcurrency && profileQueue.length) {
      const { authorLink, memberId } = profileQueue.shift();
      activeProfileRequests += 1;

      fetchProfile(memberId)
      .then((profile) => {
        renderProfileBadge(authorLink, profile);
      })
      .finally(() => {
        if (!authorLink.parentElement?.querySelector(":scope > .ns-auto-user-profile-badge")) {
          delete authorLink.dataset.nsProfileQueued;
        }
        activeProfileRequests -= 1;
        pumpProfileQueue();
      });
    }
  }

  function applyUserProfiles() {
    const authors = Array.from(document.querySelectorAll(".content-item .author-name[href^='/space/']"));
    authors.forEach((authorLink) => enqueueProfile(authorLink, getMemberIdFromAuthor(authorLink)));
    pumpProfileQueue();
  }

  function depthOf(comment) {
    let depth = 0;
    let cursor = comment.parentElement;
    while (cursor) {
      if (cursor.classList?.contains("ns-auto-nested-children")) {
        depth += 1;
      }
      cursor = cursor.parentElement;
    }
    return depth;
  }

  function getOrCreateChildren(parent) {
    let children = parent.querySelector(":scope > .ns-auto-nested-children");
    if (children) {
      children.dataset.depth = children.dataset.depth || String(depthOf(parent) + 1);
      return children;
    }

    children = document.createElement("ol");
    children.className = "ns-auto-nested-children";
    children.dataset.depth = String(depthOf(parent) + 1);
    children.dataset.collapsed = "false";

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "ns-auto-nested-toggle";
    toggle.textContent = "楼中楼";
    toggle.addEventListener("click", () => {
      const collapsed = children.dataset.collapsed === "true";
      children.dataset.collapsed = collapsed ? "false" : "true";
      updateToggle(children);
    });

    parent.append(toggle, children);
    updateToggle(children);
    return children;
  }

  function updateToggle(children) {
    const toggle = children.previousElementSibling;
    if (!toggle?.classList?.contains("ns-auto-nested-toggle")) {
      return;
    }

    const count = children.querySelectorAll(":scope > .content-item").length;
    const collapsed = children.dataset.collapsed === "true";
    const depth = Number(children.dataset.depth || 1);
    const label = depth >= CONFIG.collapseFromDepth ? "后续回复" : "楼中楼";
    const nextText = `${collapsed ? "展开" : "收起"}${label} (${count})`;
    if (toggle.textContent !== nextText) {
      toggle.textContent = nextText;
    }
    toggle.setAttribute("aria-expanded", String(!collapsed));
  }

  function moveIntoParent(comment, parent, parentFloor, topicId) {
    if (!parent || parent === comment || comment.contains(parent)) {
      return false;
    }

    if (depthOf(parent) >= CONFIG.maxDepth) {
      return false;
    }

    const children = getOrCreateChildren(parent);
    prepareNestedComment(comment, parent, parentFloor, topicId);
    if (comment.parentElement === children) {
      return false;
    }

    children.append(comment);
    comment.dataset.nsNestedDepth = children.dataset.depth || String(depthOf(parent) + 1);
    parent.classList.add("ns-auto-nested-parent");
    updateToggle(children);
    return true;
  }

  function resetForPathChange() {
    if (currentPath === location.pathname) {
      return;
    }

    currentPath = location.pathname;
    document.documentElement.classList.remove("ns-auto-nested-ready");
    resetAutoPageState();
  }

  function applyNesting() {
    if (applying) {
      return;
    }

    applying = true;
    try {
      resetForPathChange();

      const topicId = getTopicId();
      if (!topicId) {
        return;
      }

      const comments = collectComments();
      comments.forEach(foldNativeSignature);
      const byFloor = new Map(comments.map((comment) => [floorNumber(comment), comment]));
      let moved = 0;

      comments.forEach((comment) => {
        const parentFloor = findParentFloor(comment, topicId);
        if (!parentFloor) {
          return;
        }

        const parent = byFloor.get(parentFloor);
        if (moveIntoParent(comment, parent, parentFloor, topicId)) {
          moved += 1;
        }
      });

      document.querySelectorAll(".ns-auto-nested-children").forEach(updateToggle);
      document.documentElement.classList.toggle(
        "ns-auto-nested-ready",
        moved > 0 || document.querySelector(".ns-auto-nested-item")
      );
      updateNextPageFromDocument(document);
      renderAutoPageStatus();
      scheduleProfiles();
    } finally {
      applying = false;
    }
  }

  function scheduleApply(delay = CONFIG.rerenderDelayMs) {
    window.clearTimeout(scheduled);
    scheduled = window.setTimeout(applyNesting, delay);
  }

  function scheduleProfiles(delay = CONFIG.rerenderDelayMs) {
    window.clearTimeout(profileScheduled);
    profileScheduled = window.setTimeout(applyUserProfiles, delay);
  }

  function installStyles() {
    if (document.getElementById("ns-auto-nested-style")) {
      return;
    }

    const style = document.createElement("style");
    style.id = "ns-auto-nested-style";
    style.textContent = `
      .ns-native-signature[hidden] { display: none !important; }
      .ns-native-signature-button { margin-left: auto; float: right; background: transparent; color: inherit; border: 0; font: inherit; font-size: 12px; cursor: pointer; padding: 2px 6px; }
      .ns-native-signature { margin: 6px 0; padding: 6px 0; border-top: 1px solid currentColor; }
      .ns-auto-nested-children > .content-item { cursor: auto; }

      .ns-auto-nested-toggle {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        margin: 7px 0 0 58px;
        padding: 0;
        border: 0;
        border-radius: 0;
        background: transparent;
        color: rgba(75, 88, 108, .58);
        font-size: 11px;
        font-weight: 600;
        line-height: 1.6;
        cursor: pointer;
        user-select: none;
      }

      .ns-auto-nested-toggle::before {
        content: "+";
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 12px;
        height: 12px;
        border: 1px solid rgba(112, 125, 143, .24);
        border-radius: 999px;
        color: rgba(75, 88, 108, .46);
        font-size: 10px;
        line-height: 1;
      }

      .ns-auto-nested-toggle[aria-expanded="true"]::before {
        content: "-";
      }

      .ns-auto-nested-toggle:hover {
        color: rgba(75, 88, 108, .86);
      }

      .ns-auto-page-status {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        width: max-content;
        max-width: 100%;
        margin: 12px auto;
        min-height: 28px;
        padding: 2px 8px;
        border: 1px solid rgba(112, 125, 143, .18);
        border-radius: 999px;
        background: rgba(112, 125, 143, .035);
        color: rgba(75, 88, 108, .72);
        font-size: 12px;
      }

      .ns-auto-page-status[hidden] {
        display: none !important;
      }

      .ns-auto-page-status__button {
        padding: 1px 8px;
        border: 1px solid rgba(112, 125, 143, .26);
        border-radius: 999px;
        background: rgba(112, 125, 143, .06);
        color: rgba(75, 88, 108, .90);
        font-size: 12px;
        line-height: 1.55;
        cursor: pointer;
      }

      .ns-auto-page-status[data-state="loading"] .ns-auto-page-status__text::before {
        content: "";
        display: inline-block;
        width: 7px;
        height: 7px;
        margin-right: 6px;
        border: 1px solid currentColor;
        border-top-color: transparent;
        border-radius: 999px;
        animation: ns-auto-spin .75s linear infinite;
        vertical-align: 1px;
      }

      .ns-auto-page-status[data-state="error"] {
        color: #b42318;
      }

      html.ns-auto-page-active .comment-container .nsk-pager,
      html.ns-auto-page-active .comment-container .pager,
      html.ns-auto-page-active .comment-container .pagination,
      html.ns-auto-page-active .comment-container [class*="pagination"],
      html.ns-auto-page-active .comment-container [class*="pager"] {
        display: none !important;
      }

      .ns-auto-checkin-toast {
        position: fixed;
        right: 16px;
        top: 18px;
        z-index: 2147483647;
        max-width: min(360px, calc(100vw - 32px));
        padding: 9px 12px;
        border: 1px solid rgba(20, 148, 105, .26);
        border-radius: 6px;
        background: rgba(255, 255, 255, .96);
        color: #087451;
        box-shadow: 0 8px 24px rgba(16, 24, 40, .14);
        font-size: 12px;
        font-weight: 650;
        line-height: 1.55;
        opacity: 0;
        transform: translateY(8px);
        transition: opacity .16s ease, transform .16s ease;
        pointer-events: none;
      }

      .ns-auto-checkin-toast::before {
        content: "签到";
        display: inline-flex;
        margin-right: 7px;
        padding: 0 5px;
        border-radius: 999px;
        background: rgba(20, 148, 105, .12);
        color: #087451;
        font-size: 11px;
        line-height: 1.55;
      }

      .ns-auto-checkin-toast[data-tone="already"] {
        border-color: rgba(37, 99, 235, .22);
        color: #1d4ed8;
      }

      .ns-auto-checkin-toast[data-tone="already"]::before {
        background: rgba(37, 99, 235, .11);
        color: #1d4ed8;
      }

      .ns-auto-checkin-toast[data-visible="true"] {
        opacity: 1;
        transform: translateY(0);
      }

      .ns-auto-page-divider {
        display: flex;
        align-items: center;
        gap: 10px;
        margin: 14px 0 10px;
        color: rgba(75, 88, 108, .56);
        font-size: 12px;
        list-style: none;
      }

      .ns-auto-page-divider::before,
      .ns-auto-page-divider::after {
        content: "";
        flex: 1;
        height: 1px;
        background: rgba(112, 125, 143, .16);
      }

      @keyframes ns-auto-spin {
        to {
          transform: rotate(360deg);
        }
      }

      .ns-auto-user-profile-badge {
        --ns-rank-bg: rgba(112, 125, 143, .10);
        --ns-rank-border: rgba(112, 125, 143, .22);
        --ns-rank-text: rgba(76, 88, 106, .90);
        --ns-rank-shadow: none;
        display: inline-flex;
        align-items: center;
        margin-left: 6px;
        padding: 1px 6px;
        border: 1px solid var(--ns-rank-border);
        border-radius: 999px;
        background: var(--ns-rank-bg);
        color: var(--ns-rank-text);
        box-shadow: var(--ns-rank-shadow);
        font-size: 11px;
        font-weight: 650;
        line-height: 1.45;
        white-space: nowrap;
        vertical-align: 1px;
      }

      .ns-auto-user-profile-badge[data-rank="0"],
      .ns-auto-user-profile-badge[data-rank="unknown"] {
        --ns-rank-bg: rgba(116, 122, 132, .10);
        --ns-rank-border: rgba(116, 122, 132, .24);
        --ns-rank-text: #667085;
      }

      .ns-auto-user-profile-badge[data-rank="1"] {
        --ns-rank-bg: rgba(20, 148, 105, .11);
        --ns-rank-border: rgba(20, 148, 105, .30);
        --ns-rank-text: #087451;
      }

      .ns-auto-user-profile-badge[data-rank="2"] {
        --ns-rank-bg: rgba(8, 145, 178, .12);
        --ns-rank-border: rgba(8, 145, 178, .32);
        --ns-rank-text: #0e7490;
      }

      .ns-auto-user-profile-badge[data-rank="3"] {
        --ns-rank-bg: rgba(37, 99, 235, .12);
        --ns-rank-border: rgba(37, 99, 235, .32);
        --ns-rank-text: #1d4ed8;
      }

      .ns-auto-user-profile-badge[data-rank="4"] {
        --ns-rank-bg: linear-gradient(135deg, rgba(124, 58, 237, .16), rgba(99, 102, 241, .09));
        --ns-rank-border: rgba(124, 58, 237, .38);
        --ns-rank-text: #6d28d9;
      }

      .ns-auto-user-profile-badge[data-rank="5"] {
        --ns-rank-bg: linear-gradient(135deg, rgba(219, 39, 119, .15), rgba(168, 85, 247, .10));
        --ns-rank-border: rgba(219, 39, 119, .38);
        --ns-rank-text: #be185d;
      }

      .ns-auto-user-profile-badge[data-rank="6"] {
        --ns-rank-bg: linear-gradient(135deg, rgba(251, 191, 36, .25), rgba(217, 119, 6, .12));
        --ns-rank-border: rgba(217, 119, 6, .42);
        --ns-rank-text: #9a4a00;
        --ns-rank-shadow: inset 0 1px 0 rgba(255, 255, 255, .45);
      }

      .ns-auto-user-profile-badge[data-rank="7"] {
        --ns-rank-bg: linear-gradient(135deg, rgba(250, 204, 21, .34), rgba(220, 38, 38, .14));
        --ns-rank-border: rgba(202, 138, 4, .52);
        --ns-rank-text: #8a3b00;
        --ns-rank-shadow: inset 0 1px 0 rgba(255, 255, 255, .52), 0 1px 3px rgba(202, 138, 4, .18);
      }

      .ns-auto-user-profile-badge[data-rank="8"] {
        --ns-rank-bg: linear-gradient(135deg, rgba(255, 244, 214, .88), rgba(185, 28, 28, .18) 42%, rgba(250, 204, 21, .28));
        --ns-rank-border: rgba(180, 83, 9, .58);
        --ns-rank-text: #7f1d1d;
        --ns-rank-shadow: inset 0 1px 0 rgba(255, 255, 255, .58), 0 1px 4px rgba(180, 83, 9, .22);
      }

      .ns-auto-user-profile-badge[data-rank="9"] {
        --ns-rank-bg: linear-gradient(135deg, #241b11, #6b3f12 46%, #f7d774);
        --ns-rank-border: rgba(247, 215, 116, .76);
        --ns-rank-text: #fff4bf;
        --ns-rank-shadow: inset 0 1px 0 rgba(255, 255, 255, .22), 0 1px 6px rgba(111, 66, 18, .32);
      }

      .ns-auto-nested-children {
        position: relative;
        margin: 7px 0 0 34px;
        padding: 0 0 0 14px;
        border-left: 0;
        list-style: none;
      }

      .ns-auto-nested-children::before {
        content: none;
      }

      .ns-auto-nested-children[data-collapsed="true"] {
        display: none;
      }

      .ns-auto-nested-children > .content-item {
        position: relative;
        width: auto !important;
        margin: 0 !important;
        padding: 7px 0 7px 0 !important;
        border: 0;
        border-radius: 0;
        background: transparent;
        box-sizing: border-box;
      }

      .ns-auto-nested-children > .content-item::before {
        content: "";
        position: absolute;
        left: -17px;
        top: 23px;
        width: 14px;
        height: 18px;
        border-left: 2px solid rgba(112, 125, 143, .16);
        border-bottom: 2px solid rgba(112, 125, 143, .16);
        border-bottom-left-radius: 12px;
        background: transparent;
      }

      .ns-auto-nested-children > .content-item::after {
        content: none;
      }

      .ns-auto-nested-children > .content-item > .nsk-content-meta-info {
        display: flex !important;
        min-height: 34px;
        align-items: center;
        gap: 10px;
        margin: 0 0 4px !important;
        color: rgba(75, 88, 108, .66);
      }

      .ns-auto-nested-children > .content-item > .nsk-content-meta-info .avatar-wrapper {
        display: block !important;
        width: 34px !important;
        min-width: 34px !important;
        margin-right: 0 !important;
      }

      .ns-auto-nested-children > .content-item .avatar-normal {
        width: 32px !important;
        height: 32px !important;
        border-radius: 50% !important;
      }

      .ns-auto-nested-children > .content-item .post-content {
        margin: 0 0 0 38px !important;
        padding: 0 !important;
        color: rgba(36, 42, 52, .92);
        font-size: 15px;
        line-height: 1.75;
        overflow-wrap: anywhere;
      }

      .ns-auto-nested-children > .content-item .post-content p {
        margin: 0 0 5px;
      }

      .ns-auto-nested-children > .content-item .post-content p:last-child {
        margin-bottom: 0;
      }

      .ns-auto-nested-children > .content-item .author-name {
        color: rgba(36, 42, 52, .80);
        font-size: 15px;
        font-weight: 700;
      }

      .ns-auto-nested-children > .content-item .ns-auto-user-profile-badge {
        margin-left: 6px;
        padding: 1px 6px;
        border-color: var(--ns-rank-border);
        background: var(--ns-rank-bg);
        color: var(--ns-rank-text);
        box-shadow: var(--ns-rank-shadow);
        font-size: 11px;
        font-weight: 650;
        line-height: 1.45;
        opacity: 1;
      }

      .ns-auto-nested-children > .content-item [class*="medal"],
      .ns-auto-nested-children > .content-item [class*="honor"],
      .ns-auto-nested-children > .content-item [class*="decoration"] {
        display: none !important;
      }

      .ns-auto-nested-children > .content-item .content-info,
      .ns-auto-nested-children > .content-item .floor-link {
        color: rgba(75, 88, 108, .42);
        font-size: 13px;
        opacity: 1;
      }

      .ns-auto-nested-children > .content-item .floor-link-wrapper {
        margin-left: auto;
      }

      .ns-auto-nested-children > .content-item .comment-menu,
      .ns-auto-nested-children > .content-item .comment-menu-mount {
        display: flex !important;
        justify-content: flex-start !important;
        margin: 6px 0 0 38px !important;
        opacity: .44;
        transform: none;
        transform-origin: left center;
      }

      .ns-auto-nested-children > .content-item .comment-menu-mount:empty {
        display: none !important;
      }

      .ns-auto-nested-children > .content-item:hover .comment-menu,
      .ns-auto-nested-children > .content-item:focus-within .comment-menu,
      .ns-auto-nested-children > .content-item:hover .comment-menu-mount,
      .ns-auto-nested-children > .content-item:focus-within .comment-menu-mount {
        opacity: .72;
      }

      .ns-auto-nested-children > .content-item .comment-menu .menu-item {
        margin-right: 14px !important;
      }

      .ns-auto-nested-children > .content-item .ns-auto-nested-fallback-menu {
        gap: 14px;
      }

      .ns-auto-nested-children > .content-item .ns-auto-nested-fallback-menu .menu-item {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        margin-right: 0 !important;
        cursor: pointer;
        user-select: none;
      }

      .ns-auto-nested-children > .content-item .ns-auto-nested-fallback-menu .iconpark-icon {
        width: 1em;
        height: 1em;
      }

      .ns-auto-parent-reference,
      .ns-auto-parent-reference-line,
      .ns-auto-inline-signature,
      .ns-auto-redundant-parent-quote {
        display: none !important;
      }

      .ns-auto-nested-children > .content-item .post-content img:not(.emoji) {
        max-width: min(220px, 100%) !important;
        max-height: 180px !important;
        object-fit: contain;
      }

      .ns-auto-nested-children > .content-item .post-content .emoji {
        width: 1.2em !important;
        height: 1.2em !important;
        vertical-align: -.18em;
      }

      .ns-auto-nested-children > .content-item[data-ns-signature-available="true"] {
        cursor: pointer;
      }

      .ns-auto-nested-signature {
        display: none;
        margin: 6px 0 0 38px;
        padding: 7px 10px;
        border-left: 3px solid rgba(112, 125, 143, .16);
        border-radius: 0 4px 4px 0;
        background: rgba(112, 125, 143, .045);
        color: rgba(75, 88, 108, .76);
        font-size: 12px;
        line-height: 1.65;
        white-space: pre-wrap;
      }

      .ns-auto-nested-children > .content-item[data-signature-open="true"] > .ns-auto-nested-signature {
        display: block;
      }

      .ns-auto-nested-children .ns-auto-nested-toggle {
        margin: 5px 0 0 38px;
        opacity: .72;
      }

      .ns-auto-nested-children .ns-auto-nested-children {
        margin: 4px 0 0 10px;
        padding-left: 8px;
        border-left: 0;
      }

      .ns-auto-nested-children .ns-auto-nested-children > .content-item {
        padding-top: 6px !important;
        padding-bottom: 6px !important;
      }

      .ns-auto-nested-children .ns-auto-nested-children > .content-item::before {
        left: -11px;
        width: 8px;
      }

      .ns-auto-nested-children .ns-auto-nested-children .ns-auto-nested-children {
        margin-left: 8px;
        padding-left: 7px;
      }

      .ns-auto-nested-parent > .floor-link-wrapper .floor-link::after {
        content: " · 有楼中楼";
        opacity: .68;
        font-weight: normal;
      }

      .dark-layout .ns-auto-nested-toggle {
        color: rgba(218, 226, 237, .86);
      }

      .dark-layout .ns-auto-nested-toggle::before {
        border-color: rgba(185, 198, 216, .22);
        color: rgba(218, 226, 237, .52);
      }

      .dark-layout .ns-auto-nested-children {
        border-left-color: transparent;
      }

      .dark-layout .ns-auto-nested-children > .content-item {
        border-color: rgba(185, 198, 216, .12);
        background: transparent;
      }

      .dark-layout .ns-auto-nested-children > .content-item::before {
        border-left-color: rgba(185, 198, 216, .14);
        border-bottom-color: rgba(185, 198, 216, .14);
        background: transparent;
      }

      .dark-layout .ns-auto-nested-children > .content-item::after {
        content: none;
      }

      .dark-layout .ns-auto-nested-children > .content-item > .nsk-content-meta-info {
        color: rgba(218, 226, 237, .62);
      }

      .dark-layout .ns-auto-nested-children > .content-item .post-content {
        color: rgba(234, 240, 248, .88);
      }

      .dark-layout .ns-auto-nested-children > .content-item .author-name {
        color: rgba(234, 240, 248, .76);
      }

      .dark-layout .ns-auto-nested-children > .content-item .ns-auto-user-profile-badge {
        border-color: var(--ns-rank-border);
        background: var(--ns-rank-bg);
        color: var(--ns-rank-text);
        box-shadow: var(--ns-rank-shadow);
      }

      .dark-layout .ns-auto-nested-children > .content-item .content-info,
      .dark-layout .ns-auto-nested-children > .content-item .floor-link {
        color: rgba(218, 226, 237, .42);
      }

      .dark-layout .ns-auto-nested-signature {
        border-left-color: rgba(185, 198, 216, .18);
        background: rgba(185, 198, 216, .06);
        color: rgba(218, 226, 237, .70);
      }

      .dark-layout .ns-auto-user-profile-badge {
        filter: saturate(.95) brightness(1.12);
      }

      .dark-layout .ns-auto-page-status {
        border-color: rgba(185, 198, 216, .16);
        background: rgba(185, 198, 216, .045);
        color: rgba(218, 226, 237, .70);
      }

      .dark-layout .ns-auto-page-status__button {
        border-color: rgba(185, 198, 216, .22);
        background: rgba(185, 198, 216, .08);
        color: rgba(218, 226, 237, .86);
      }

      .dark-layout .ns-auto-page-divider {
        color: rgba(218, 226, 237, .52);
      }

      .dark-layout .ns-auto-page-divider::before,
      .dark-layout .ns-auto-page-divider::after {
        background: rgba(185, 198, 216, .16);
      }

      .dark-layout .ns-auto-checkin-toast {
        border-color: rgba(20, 148, 105, .34);
        background: rgba(22, 28, 36, .96);
        color: #6ee7b7;
        box-shadow: 0 8px 24px rgba(0, 0, 0, .30);
      }

      .dark-layout .ns-auto-checkin-toast::before {
        background: rgba(20, 148, 105, .16);
        color: #6ee7b7;
      }

      .dark-layout .ns-auto-checkin-toast[data-tone="already"] {
        border-color: rgba(96, 165, 250, .28);
        color: #93c5fd;
      }

      .dark-layout .ns-auto-checkin-toast[data-tone="already"]::before {
        background: rgba(96, 165, 250, .16);
        color: #93c5fd;
      }

      @media (max-width: 720px) {
        .ns-auto-nested-toggle,
        .ns-auto-nested-children {
          margin-left: 8px;
        }

        .ns-auto-nested-children {
          padding-left: 10px;
        }

        .ns-auto-nested-children > .content-item::before {
          left: -12px;
          width: 9px;
          border-left-width: 2px;
          border-bottom-width: 2px;
        }

        .ns-auto-nested-children > .content-item::after {
          content: none;
        }

        .ns-auto-nested-children > .content-item .post-content,
        .ns-auto-nested-children > .content-item .comment-menu,
        .ns-auto-nested-children > .content-item .comment-menu-mount,
        .ns-auto-nested-signature,
        .ns-auto-nested-children .ns-auto-nested-toggle,
        .ns-auto-nested-children .ns-auto-nested-children {
          margin-left: 36px;
        }

        .ns-auto-nested-children .ns-auto-nested-children {
          margin-left: 6px;
          padding-left: 7px;
        }

        .ns-auto-nested-children .ns-auto-nested-children .ns-auto-nested-children {
          margin-left: 5px;
          padding-left: 6px;
        }
      }
    `;
    const root = document.head || document.body || document.documentElement;
    if (!root) {
      window.setTimeout(installStyles, 50);
      return;
    }

    root.append(style);
  }

  function patchHistory(methodName) {
    const original = history[methodName];
    history[methodName] = function patchedHistoryMethod() {
      const result = original.apply(this, arguments);
      scheduleApply(250);
      scheduleProfiles(300);
      scheduleCheckin(1000);
      return result;
    };
  }

  function observeBestTarget() {
    const target =
      document.querySelector(".comment-container") ||
      document.querySelector(".nsk-post-wrapper") ||
      document.body ||
      document.documentElement;

    if (!target || observedTarget === target) {
      return;
    }

    if (observer) {
      observer.disconnect();
    }

    observedTarget = target;
    observer = new MutationObserver(() => {
      scheduleApply();
      scheduleProfiles();
    });
    observer.observe(target, { childList: true, subtree: true });
  }

  function warmup() {
    CONFIG.warmupDelaysMs.forEach((delay) => {
      window.setTimeout(() => {
        observeBestTarget();
        applyNesting();
        applyUserProfiles();
      }, delay);
    });
  }

  function start() {
    if (started) {
      return;
    }

    if (!document.documentElement) {
      window.setTimeout(start, 50);
      return;
    }

    started = true;
    installStyles();
    patchHistory("pushState");
    patchHistory("replaceState");

    window.addEventListener("popstate", () => scheduleApply(250));
    window.addEventListener("pageshow", () => {
      scheduleApply(250);
      scheduleProfiles(250);
      scheduleCheckin(1000);
      window.setTimeout(() => maybeLoadNextPage("initial"), 500);
    });
    window.addEventListener("scroll", () => maybeLoadNextPage("scroll"), { passive: true });
    window.addEventListener("resize", () => maybeLoadNextPage("resize"), { passive: true });

    observeBestTarget();
    warmup();
    scheduleApply(250);
    scheduleProfiles(300);
    scheduleCheckin();
    window.setTimeout(() => maybeLoadNextPage("initial"), 800);
  }

  start();
})();

(function () {
  "use strict";

  const CONFIG = {
    pollIntervalMs: 30000,
    retryEditorMs: 5000,
    maxListItems: 60,
    previewCacheKey: "ns-message-inbox-preview-cache-v2",
    previewCacheTtlMs: 24 * 60 * 60 * 1000,
    previewHydrateLimit: 8,
    previewHydrateConcurrency: 3,
    itemsCacheKey: "ns-message-inbox-items-cache-v1",
    itemsCacheTtlMs: 10 * 60 * 1000,
    draftStorageKey: "ns-message-inbox-reply-draft-v1",
    rootId: "ns-message-inbox-root",
  };

  const state = {
    root: null,
    banner: null,
    overlay: null,
    modalOpen: false,
    activeTab: "all",
    activePeer: null,
    loading: false,
    status: "",
    unread: { atMe: 0, reply: 0, message: 0, all: 0 },
    items: [],
    threads: new Map(),
    previewCache: new Map(),
    replyDrafts: new Map(),
    pmDrafts: new Map(),
    expandedReplyKey: "",
    refreshTimer: null,
    placeTimer: null,
  };

  const TAB_LABELS = {
    all: "全部",
    at: "@我",
    reply: "回复",
    message: "私信",
  };

  function ready(fn) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", fn, { once: true });
    } else {
      fn();
    }
  }

  function getMe() {
    return window.__config__?.user || null;
  }

  function getCommentsPerPage() {
    return Number(window.__config__?.commmentPerPage || window.__config__?.commentPerPage || 10) || 10;
  }

  function pageForFloor(floor) {
    const floorNumber = Number(floor) || 0;
    const perPage = getCommentsPerPage();
    return floorNumber <= 0 ? 1 : Math.floor((floorNumber - 1) / perPage) + 1;
  }

  function html(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function attr(value) {
    return html(value).replace(/`/g, "&#96;");
  }

  function isUnread(value) {
    return Number(value || 0) === 0;
  }

  function toTime(value) {
    const time = new Date(value || 0).getTime();
    return Number.isFinite(time) ? time : 0;
  }

  function formatTime(value) {
    if (!value) return "";
    try {
      return new Date(value).toLocaleString();
    } catch (error) {
      return String(value);
    }
  }

  function randomToken(size) {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let token = "";
    for (let index = 0; index < size; index += 1) {
      token += chars[Math.floor(Math.random() * chars.length)];
    }
    return token;
  }

  async function api(path, options = {}) {
    const response = await fetch(path, {
      credentials: "same-origin",
      ...options,
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch (error) {
      throw new Error(`接口返回不是 JSON：${path}`);
    }
    if (!response.ok || payload?.success === false) {
      throw new Error(payload?.message || `请求失败：${path}`);
    }
    return payload;
  }

  function postJson(path, body, extraHeaders = {}) {
    return api(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
  }

  function loadPreviewCache() {
    try {
      const payload = JSON.parse(localStorage.getItem(CONFIG.previewCacheKey) || "{}");
      const now = Date.now();
      Object.entries(payload).forEach(([key, entry]) => {
        if (!entry || now - Number(entry.ts || 0) > CONFIG.previewCacheTtlMs) return;
        state.previewCache.set(key, String(entry.text || ""));
      });
    } catch (error) {
      localStorage.removeItem(CONFIG.previewCacheKey);
    }
  }

  function savePreviewCache() {
    const now = Date.now();
    const payload = {};
    Array.from(state.previewCache.entries())
      .slice(-160)
      .forEach(([key, value]) => {
        payload[key] = { text: value || "", ts: now };
      });
    try {
      localStorage.setItem(CONFIG.previewCacheKey, JSON.stringify(payload));
    } catch (error) {
      // Storage can be unavailable or full; in-memory cache still works.
    }
  }

  function loadItemsCache() {
    try {
      const payload = JSON.parse(localStorage.getItem(CONFIG.itemsCacheKey) || "null");
      if (!payload || Date.now() - Number(payload.ts || 0) > CONFIG.itemsCacheTtlMs) return;
      state.items = (payload.items || []).map((item) => ({
        ...item,
        previewLoading: false,
      }));
      state.unread = payload.unread || state.unread;
    } catch (error) {
      localStorage.removeItem(CONFIG.itemsCacheKey);
    }
  }

  function saveItemsCache() {
    try {
      localStorage.setItem(
        CONFIG.itemsCacheKey,
        JSON.stringify({
          ts: Date.now(),
          unread: state.unread,
          items: state.items.map((item) => ({
            ...item,
            previewLoading: false,
          })),
        })
      );
    } catch (error) {
      // Keep runtime behavior even when storage is unavailable.
    }
  }

  async function runPreviewQueue(items, worker) {
    let index = 0;
    const count = Math.min(CONFIG.previewHydrateConcurrency, items.length);
    const workers = Array.from({ length: count }, async () => {
      while (index < items.length) {
        const item = items[index];
        index += 1;
        await worker(item);
      }
    });
    await Promise.all(workers);
  }

  function normalizePostNotice(kind, item) {
    const floorId = Number(item.floor_id ?? item.floorId ?? 0);
    const postId = Number(item.post_id ?? item.postId ?? 0);
    const page = pageForFloor(floorId);
    const label = kind === "at" ? "@了你" : "回复了你的主题";
    return {
      key: `${kind}-${item.id}`,
      type: kind,
      raw: item,
      id: item.id,
      viewed: !isUnread(item.viewed),
      userId: item.commenter_id,
      userName: item.commenter_name || "未知用户",
      title: item.title || "未命名帖子",
      postId,
      floorId,
      commentId: item.comment_id,
      firstCommentId: item.first_comment_id,
      time: item.created_at,
      sortTime: toTime(item.created_at),
      label,
      url: `/post-${postId}-${page}#${floorId}`,
      avatar: `/avatar/${item.commenter_id}.png`,
      preview: "",
      previewLoading: false,
    };
  }

  function normalizeMessage(row) {
    const me = getMe();
    const meId = Number(me?.member_id || me?.id || 0);
    const senderId = Number(row.sender_id);
    const receiverId = Number(row.receiver_id);
    const peerId = meId && senderId === meId ? receiverId : senderId;
    const peerName = peerId === receiverId ? row.receiver_name : row.sender_name;
    const viewed = senderId === meId || !isUnread(row.viewed);
    return {
      key: `message-${peerId}-${row.max_id}`,
      type: "message",
      raw: row,
      id: row.max_id,
      maxId: row.max_id,
      viewed,
      peerId,
      userId: peerId,
      userName: peerName || "私信用户",
      title: peerName || "私信用户",
      preview: row.content || "",
      time: row.created_at,
      sortTime: toTime(row.created_at),
      label: "发来私信",
      avatar: `/avatar/${peerId}.png`,
    };
  }

  function getPostNoticePreview(item) {
    if (item.preview) return item.preview;
    if (item.previewLoading) return "正在读取回复内容...";
    return "暂无回复内容";
  }

  async function hydratePostNoticePreviews(items) {
    const notices = items.filter((item) => item.type === "at" || item.type === "reply");
    const pending = notices.filter((item) => !item.preview && !state.previewCache.has(item.key));
    if (!pending.length) return;
    const queue = pending.slice(0, CONFIG.previewHydrateLimit);
    queue.forEach((item) => {
      item.previewLoading = true;
    });
    render();
    await runPreviewQueue(queue, async (item) => {
        try {
          const preview = await fetchCommentPreview(item);
          state.previewCache.set(item.key, preview);
          item.preview = preview;
        } catch (error) {
          state.previewCache.set(item.key, "");
        } finally {
          item.previewLoading = false;
        }
      });
    notices.forEach((item) => {
      if (!item.preview && state.previewCache.has(item.key)) {
        item.preview = state.previewCache.get(item.key) || "";
      }
    });
    savePreviewCache();
    saveItemsCache();
    render();
  }

  async function fetchCommentPreview(item) {
    const localPreview = extractPreviewFromDocument(document, item);
    if (localPreview) return localPreview;
    const response = await fetch(item.url, { credentials: "same-origin" });
    if (!response.ok) throw new Error("回复内容读取失败");
    const source = await response.text();
    const doc = new DOMParser().parseFromString(source, "text/html");
    return extractPreviewFromDocument(doc, item);
  }

  function extractPreviewFromDocument(doc, item) {
    const comment = doc.getElementById(String(item.floorId));
    const content = comment?.querySelector(".post-content");
    if (!content) return "";
    return extractContentText(content);
  }

  function extractContentText(content) {
    const clone = content.cloneNode(true);
    clone.querySelectorAll("script, style, .signature").forEach((node) => node.remove());
    clone.querySelectorAll("blockquote").forEach((node) => node.remove());
    clone.querySelectorAll("br").forEach((node) => node.replaceWith("\n"));
    clone.querySelectorAll("img").forEach((node) => node.replaceWith(node.alt ? `[${node.alt}]` : "[图片]"));
    let text = clone.textContent || "";
    if (!text.trim()) {
      const fallback = content.cloneNode(true);
      fallback.querySelectorAll("script, style, .signature").forEach((node) => node.remove());
      fallback.querySelectorAll("br").forEach((node) => node.replaceWith("\n"));
      fallback.querySelectorAll("img").forEach((node) => node.replaceWith(node.alt ? `[${node.alt}]` : "[图片]"));
      text = fallback.textContent || "";
    }
    return text
      .replace(/\s+/g, " ")
      .replace(/^\s*@\S+\s+#\d+\s*/, "")
      .trim()
      .slice(0, 180);
  }

  function typeCount(type) {
    if (type === "all") return state.unread.all || 0;
    if (type === "at") return state.unread.atMe || 0;
    if (type === "reply") return state.unread.reply || 0;
    if (type === "message") return state.unread.message || 0;
    return 0;
  }

  function filteredItems() {
    if (state.activeTab === "all") return state.items;
    return state.items.filter((item) => item.type === state.activeTab);
  }

  function newestUnreadItem() {
    return state.items.find((item) => !item.viewed) || state.items[0] || null;
  }

  function findItem(key) {
    return state.items.find((item) => item.key === key) || null;
  }

  function installStyles() {
    if (document.getElementById("ns-message-inbox-style")) return;
    const style = document.createElement("style");
    style.id = "ns-message-inbox-style";
    style.textContent = `
      #${CONFIG.rootId} {
        --nsmi-bg: #ffffff;
        --nsmi-text: #25272d;
        --nsmi-muted: #7a838d;
        --nsmi-soft: #f1f2f4;
        --nsmi-border: #dfe3e8;
        --nsmi-brand: #3f3d56;
        --nsmi-brand-strong: #2f2c43;
        --nsmi-green: #16a35d;
        --nsmi-danger: #c84646;
        color: var(--nsmi-text);
        font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      body.dark-layout #${CONFIG.rootId},
      html.dark #${CONFIG.rootId} {
        --nsmi-bg: #232426;
        --nsmi-text: #e9ebee;
        --nsmi-muted: #a7adb4;
        --nsmi-soft: #303235;
        --nsmi-border: #42464b;
        --nsmi-brand: #4f4b67;
        --nsmi-brand-strong: #696482;
      }
      #${CONFIG.rootId} {
        margin: 0 0 10px;
        width: 100%;
      }
      #${CONFIG.rootId}.is-floating {
        position: fixed;
        right: 18px;
        bottom: 18px;
        z-index: 2147483600;
        width: auto;
      }
      .nsmi-dock {
        position: relative;
        width: 100%;
        min-height: 46px;
        display: flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
        padding: 0;
        border: 1px solid #228b43;
        border-radius: 7px;
        background: #2ea44f;
        color: #fff;
        box-shadow: inset 0 -2px 0 rgba(0,0,0,0.13), 0 1px 2px rgba(0,0,0,0.12);
        cursor: pointer;
      }
      .nsmi-dock:hover {
        background: #299648;
        border-color: #1f7c3c;
      }
      .nsmi-dock-icon {
        display: inline-flex;
        width: 28px;
        height: 28px;
        align-items: center;
        justify-content: center;
        color: #fff;
      }
      .nsmi-dock-icon svg {
        width: 22px;
        height: 22px;
      }
      .nsmi-dock-count {
        position: absolute;
        top: -8px;
        left: 50%;
        transform: translateX(20px);
        min-width: 19px;
        height: 19px;
        padding: 0 5px;
        border-radius: 999px;
        background: var(--nsmi-green);
        color: #fff;
        font-size: 11px;
        font-weight: 800;
        line-height: 19px;
        text-align: center;
        box-shadow: 0 1px 3px rgba(0,0,0,0.18);
      }
      .nsmi-dock-count.is-zero {
        background: var(--nsmi-muted);
      }
      .nsmi-overlay {
        position: fixed;
        inset: 0;
        z-index: 2147483601;
        display: none;
        align-items: center;
        justify-content: center;
        padding: 28px;
        background: rgba(0,0,0,0.42);
      }
      .nsmi-overlay.is-open { display: flex; }
      .nsmi-modal {
        width: min(840px, 100%);
        max-height: min(780px, calc(100vh - 56px));
        display: grid;
        grid-template-rows: auto auto 1fr auto;
        overflow: hidden;
        border: 1px solid rgba(0,0,0,0.16);
        border-radius: 10px;
        background: var(--nsmi-bg);
        box-shadow: 0 18px 70px rgba(0,0,0,0.35);
      }
      .nsmi-header {
        display: flex;
        align-items: center;
        gap: 14px;
        padding: 18px 22px 8px;
      }
      .nsmi-title {
        flex: 1;
        margin: 0;
        font-size: 24px;
        line-height: 1.15;
        font-weight: 900;
        letter-spacing: 0;
      }
      .nsmi-close {
        border: 0;
        background: transparent;
        color: var(--nsmi-text);
        font-size: 30px;
        line-height: 1;
        font-weight: 900;
        cursor: pointer;
      }
      .nsmi-tabs {
        display: flex;
        gap: 8px;
        padding: 8px 22px 14px;
        overflow-x: auto;
      }
      .nsmi-tab {
        min-width: 58px;
        border: 0;
        border-radius: 7px;
        padding: 8px 12px;
        background: #dcdcdc;
        color: #2f3137;
        font-size: 13px;
        font-weight: 800;
        cursor: pointer;
      }
      .nsmi-tab.is-active {
        background: var(--nsmi-brand);
        color: #fff;
      }
      .nsmi-body {
        overflow: auto;
        padding: 0 22px;
        scrollbar-width: thin;
      }
      .nsmi-list {
        display: flex;
        flex-direction: column;
      }
      .nsmi-item {
        display: grid;
        grid-template-columns: 34px minmax(0, 1fr) auto;
        gap: 11px;
        padding: 13px 0;
        border-bottom: 1px solid var(--nsmi-border);
      }
      .nsmi-item.is-unread .nsmi-meta,
      .nsmi-item.is-unread .nsmi-author { color: var(--nsmi-text); }
      .nsmi-avatar {
        width: 32px;
        height: 32px;
        border-radius: 7px;
        object-fit: cover;
        background: var(--nsmi-soft);
      }
      .nsmi-meta {
        color: var(--nsmi-muted);
        font-size: 12px;
        font-weight: 700;
      }
      .nsmi-author {
        color: var(--nsmi-muted);
        font-size: 13px;
        font-weight: 900;
      }
      .nsmi-link {
        color: inherit;
        text-decoration: none;
      }
      .nsmi-link:hover { text-decoration: underline; }
      .nsmi-chip {
        display: inline-block;
        margin-top: 6px;
        max-width: 100%;
        border-radius: 6px;
        background: var(--nsmi-soft);
        padding: 7px 9px;
        color: var(--nsmi-text);
        font-size: 14px;
        line-height: 1.4;
        overflow-wrap: anywhere;
      }
      .nsmi-actions {
        display: flex;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: 8px;
        align-content: flex-start;
      }
      .nsmi-button {
        border: 0;
        border-radius: 7px;
        padding: 6px 9px;
        background: var(--nsmi-soft);
        color: var(--nsmi-text);
        font-weight: 800;
        cursor: pointer;
      }
      .nsmi-button:hover { filter: brightness(0.96); }
      .nsmi-button.primary {
        background: var(--nsmi-green);
        color: #fff;
      }
      .nsmi-button.danger {
        color: var(--nsmi-danger);
      }
      .nsmi-inline-editor,
      .nsmi-thread {
        grid-column: 2 / 4;
        display: grid;
        gap: 10px;
      }
      .nsmi-textarea {
        width: 100%;
        min-height: 78px;
        box-sizing: border-box;
        resize: vertical;
        border: 1px solid var(--nsmi-border);
        border-radius: 7px;
        background: var(--nsmi-bg);
        color: var(--nsmi-text);
        padding: 10px 12px;
        font: inherit;
      }
      .nsmi-thread-log {
        max-height: 240px;
        overflow: auto;
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 12px;
        border: 1px solid var(--nsmi-border);
        border-radius: 8px;
        background: color-mix(in srgb, var(--nsmi-soft) 70%, transparent);
      }
      .nsmi-bubble {
        max-width: 78%;
        align-self: flex-start;
        border-radius: 8px;
        padding: 8px 10px;
        background: var(--nsmi-bg);
        border: 1px solid var(--nsmi-border);
        overflow-wrap: anywhere;
      }
      .nsmi-bubble.me {
        align-self: flex-end;
        background: #e9f7ef;
        color: #1d3c2a;
      }
      body.dark-layout #${CONFIG.rootId} .nsmi-bubble.me,
      html.dark #${CONFIG.rootId} .nsmi-bubble.me {
        background: #244633;
        color: #edf7f0;
      }
      .nsmi-empty {
        padding: 56px 0;
        color: var(--nsmi-muted);
        text-align: center;
        font-size: 14px;
      }
      .nsmi-footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 12px 22px 16px;
        color: var(--nsmi-muted);
        border-top: 1px solid var(--nsmi-border);
      }
      .nsmi-status {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .nsmi-total strong {
        color: var(--nsmi-text);
        font-size: 15px;
      }
      @media (max-width: 680px) {
        .nsmi-overlay { padding: 10px; align-items: stretch; }
        .nsmi-modal { max-height: calc(100vh - 20px); border-radius: 10px; }
        .nsmi-header { padding: 16px 16px 8px; }
        .nsmi-tabs { padding: 8px 16px 12px; gap: 8px; }
        .nsmi-tab { min-width: auto; padding: 8px 10px; font-size: 13px; }
        .nsmi-body { padding: 0 16px; }
        .nsmi-item { grid-template-columns: 34px minmax(0, 1fr); }
        .nsmi-actions { grid-column: 2; justify-content: flex-start; }
        .nsmi-inline-editor,
        .nsmi-thread { grid-column: 1 / 3; }
        .nsmi-footer { padding: 12px 16px 16px; }
      }
    `;
    document.head.appendChild(style);
  }

  function installUi() {
    if (state.root) return;
    installStyles();
    const root = document.createElement("div");
    root.id = CONFIG.rootId;
    root.innerHTML = `
      <button type="button" class="nsmi-dock"></button>
      <div class="nsmi-overlay" aria-hidden="true"></div>
    `;
    document.body.appendChild(root);
    state.root = root;
    state.banner = root.querySelector(".nsmi-dock");
    state.overlay = root.querySelector(".nsmi-overlay");
    root.addEventListener("click", onClick);
    root.addEventListener("keydown", onKeydown);
    root.addEventListener("input", onInput);
    state.banner.addEventListener("click", (event) => {
      event.preventDefault();
      openModal();
    });
    state.banner.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openModal();
      }
    });
    state.placeTimer = window.setInterval(placeRoot, 2000);
    placeRoot();
  }

  function render() {
    placeRoot();
    renderBanner();
    renderModal();
  }

  function placeRoot() {
    if (!state.root || !document.body) return;
    const panel = document.querySelector("#nsk-right-panel-container");
    const newDiscussion = document.querySelector(".new-discussion");
    const newDiscussionBlock =
      newDiscussion?.parentElement && newDiscussion.parentElement !== panel
        ? newDiscussion.parentElement
        : newDiscussion;
    if (newDiscussionBlock?.parentElement) {
      state.root.classList.remove("is-floating");
      if (newDiscussionBlock.previousElementSibling !== state.root) {
        newDiscussionBlock.insertAdjacentElement("beforebegin", state.root);
      }
      return;
    }
    if (panel) {
      state.root.classList.remove("is-floating");
      const firstQuickPanel = panel.querySelector(".quick-access, .category-list, .nsk-panel");
      if (firstQuickPanel?.parentElement === panel) {
        firstQuickPanel.insertAdjacentElement("beforebegin", state.root);
      } else if (panel.lastElementChild !== state.root) {
        panel.appendChild(state.root);
      }
      return;
    }
    state.root.classList.add("is-floating");
    if (state.root.parentElement !== document.body) document.body.appendChild(state.root);
  }

  function renderBanner() {
    if (!state.banner) return;
    const total = Number(state.unread.all || 0);
    state.banner.setAttribute("aria-label", `消息箱，${total} 条未读`);
    state.banner.title = `消息箱，${total} 条未读`;
    state.banner.innerHTML = `
      <span class="nsmi-dock-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"></path>
          <path d="M13.7 21a2 2 0 0 1-3.4 0"></path>
        </svg>
      </span>
      <span class="nsmi-dock-count ${total ? "" : "is-zero"}">${html(total > 99 ? "99+" : total)}</span>
    `;
  }

  function renderModal() {
    if (!state.overlay) return;
    state.overlay.classList.toggle("is-open", state.modalOpen);
    state.overlay.setAttribute("aria-hidden", state.modalOpen ? "false" : "true");
    if (!state.modalOpen) {
      state.overlay.innerHTML = "";
      return;
    }
    const items = filteredItems();
    state.overlay.innerHTML = `
      <section class="nsmi-modal" role="dialog" aria-modal="true" aria-label="提醒系统">
        <header class="nsmi-header">
          <h2 class="nsmi-title">提醒系统</h2>
          <button type="button" class="nsmi-close" data-action="close" aria-label="关闭">×</button>
        </header>
        <nav class="nsmi-tabs" aria-label="提醒分类">
          ${Object.keys(TAB_LABELS).map(renderTab).join("")}
        </nav>
        <main class="nsmi-body">
          ${state.loading ? '<div class="nsmi-empty">加载中...</div>' : renderList(items)}
        </main>
        <footer class="nsmi-footer">
          <span class="nsmi-status">${html(state.status || "")}</span>
          <span class="nsmi-total">总共收到提醒 <strong>${html(totalKnownCount())}</strong></span>
          <button type="button" class="nsmi-button primary" data-action="mark-all">全部标为已读</button>
        </footer>
      </section>
    `;
  }

  function totalKnownCount() {
    return Math.max(Number(state.items.length || 0), Number(state.unread.all || 0));
  }

  function renderTab(tab) {
    const isActive = state.activeTab === tab;
    const count = typeCount(tab);
    const suffix = count ? ` ${count}` : "";
    return `
      <button type="button" class="nsmi-tab ${isActive ? "is-active" : ""}" data-action="tab" data-tab="${attr(tab)}">
        ${html(TAB_LABELS[tab] + suffix)}
      </button>
    `;
  }

  function renderList(items) {
    if (!items.length) {
      return '<div class="nsmi-empty">这里暂时没有提醒</div>';
    }
    return `<div class="nsmi-list">${items.map(renderItem).join("")}</div>`;
  }

  function renderItem(item) {
    if (item.type === "message") return renderMessageItem(item);
    return renderPostNoticeItem(item);
  }

  function renderPostNoticeItem(item) {
    const draft = state.replyDrafts.get(item.key) || "";
    const expanded = state.expandedReplyKey === item.key;
    const chip = item.type === "at" ? "在帖子中@了你" : "回复了你的帖子";
    const preview = getPostNoticePreview(item);
    return `
      <article class="nsmi-item ${item.viewed ? "" : "is-unread"}" data-key="${attr(item.key)}">
        <img class="nsmi-avatar" src="${attr(item.avatar)}" alt="">
        <div>
          <div class="nsmi-meta">
            <a class="nsmi-author nsmi-link" href="/space/${attr(item.userId)}">${html(item.userName)}</a>
            <span>${html(chip)}</span>
            <a class="nsmi-link" href="${attr(item.url)}">${html(item.title)}</a>
            <span>${html(formatTime(item.time))}</span>
          </div>
          <a class="nsmi-chip nsmi-link" href="${attr(item.url)}">${html(preview || `#${item.floorId}`)}</a>
        </div>
        <div class="nsmi-actions">
          <button type="button" class="nsmi-button" data-action="toggle-reply" data-key="${attr(item.key)}">${expanded ? "收起" : "快速回复"}</button>
          <a class="nsmi-button nsmi-link" href="${attr(item.url)}" data-action="open-post" data-key="${attr(item.key)}">查看</a>
          <button type="button" class="nsmi-button" data-action="mark-one" data-key="${attr(item.key)}">已读</button>
        </div>
        ${expanded ? renderReplyEditor(item, draft) : ""}
      </article>
    `;
  }

  function renderReplyEditor(item, draft) {
    return `
      <div class="nsmi-inline-editor">
        <textarea class="nsmi-textarea" data-reply-id="${attr(item.key)}" placeholder="输入回复内容，发送时会自动加上 @${attr(item.userName)} #${attr(item.floorId)}">${html(draft)}</textarea>
        <div class="nsmi-actions">
          <button type="button" class="nsmi-button primary" data-action="send-post-reply" data-key="${attr(item.key)}">发送回复</button>
          <button type="button" class="nsmi-button" data-action="open-draft" data-key="${attr(item.key)}">打开原帖填草稿</button>
        </div>
      </div>
    `;
  }

  function renderMessageItem(item) {
    const selected = state.activePeer === item.peerId;
    const thread = state.threads.get(String(item.peerId));
    const draft = state.pmDrafts.get(String(item.peerId)) || "";
    return `
      <article class="nsmi-item ${item.viewed ? "" : "is-unread"}" data-key="${attr(item.key)}">
        <img class="nsmi-avatar" src="${attr(item.avatar)}" alt="">
        <div>
          <div class="nsmi-meta">
            <a class="nsmi-author nsmi-link" href="/space/${attr(item.peerId)}">${html(item.userName)}</a>
            <span>发来私信</span>
            <span>${html(formatTime(item.time))}</span>
          </div>
          <div class="nsmi-chip">${html(item.preview || "打开查看私信内容")}</div>
        </div>
        <div class="nsmi-actions">
          <button type="button" class="nsmi-button" data-action="select-message" data-peer="${attr(item.peerId)}">${selected ? "刷新" : "查看/回复"}</button>
          <button type="button" class="nsmi-button" data-action="mark-one" data-key="${attr(item.key)}">已读</button>
        </div>
        ${selected ? renderMessageThread(item, thread, draft) : ""}
      </article>
    `;
  }

  function renderMessageThread(item, thread, draft) {
    if (!thread) {
      return '<div class="nsmi-thread"><div class="nsmi-thread-log">正在加载私信...</div></div>';
    }
    const meId = Number(getMe()?.member_id || 0);
    const messages = thread.messages || [];
    return `
      <div class="nsmi-thread">
        <div class="nsmi-thread-log">
          ${messages.length ? messages.map((message) => {
            const mine = Number(message.sender_id) === meId;
            return `<div class="nsmi-bubble ${mine ? "me" : ""}">
              <div>${html(message.content || "")}</div>
              <small>${html(formatTime(message.created_at))}</small>
            </div>`;
          }).join("") : '<div class="nsmi-empty">还没有私信内容</div>'}
        </div>
        <textarea class="nsmi-textarea" data-pm-peer="${attr(item.peerId)}" placeholder="输入私信内容">${html(draft)}</textarea>
        <div class="nsmi-actions">
          <button type="button" class="nsmi-button primary" data-action="send-message" data-peer="${attr(item.peerId)}">发送私信</button>
          <button type="button" class="nsmi-button" data-action="mark-peer" data-peer="${attr(item.peerId)}">本会话已读</button>
        </div>
      </div>
    `;
  }

  function onKeydown(event) {
    if (event.key === "Escape" && state.modalOpen) {
      closeModal();
      return;
    }
    if (event.key === "Enter" && event.target === state.banner) {
      openModal();
    }
  }

  function onInput(event) {
    const replyKey = event.target?.dataset?.replyId;
    const peer = event.target?.dataset?.pmPeer;
    if (replyKey) state.replyDrafts.set(replyKey, event.target.value);
    if (peer) state.pmDrafts.set(String(peer), event.target.value);
  }

  async function onClick(event) {
    const actionTarget = event.target.closest("[data-action]");
    if (!actionTarget && event.target.closest(".nsmi-dock")) {
      await openModal();
      return;
    }
    if (!actionTarget) {
      if (event.target === state.overlay) closeModal();
      return;
    }
    const action = actionTarget.dataset.action;
    const key = actionTarget.dataset.key;
    const peer = actionTarget.dataset.peer;
    if (action === "close") closeModal();
    if (action === "tab") {
      state.activeTab = actionTarget.dataset.tab || "all";
      render();
    }
    if (action === "toggle-reply") {
      state.expandedReplyKey = state.expandedReplyKey === key ? "" : key;
      render();
    }
    if (action === "send-post-reply") await sendPostReply(key);
    if (action === "open-draft") openPostWithDraft(key);
    if (action === "select-message") await selectMessagePeer(peer);
    if (action === "send-message") await sendPrivateMessage(peer);
    if (action === "mark-one") await markOne(key);
    if (action === "mark-peer") await markPeer(peer);
    if (action === "mark-all") await markAll();
  }

  async function openModal() {
    state.modalOpen = true;
    state.status = "";
    render();
    refresh({ forceLists: true }).catch((error) => {
      state.status = error.message || "提醒刷新失败";
      render();
    });
  }

  function closeModal() {
    state.modalOpen = false;
    render();
  }

  async function refresh(options = {}) {
    try {
      const count = await api("/api/notification/unread-count");
      state.unread = {
        atMe: Number(count.unreadCount?.atMe || 0),
        reply: Number(count.unreadCount?.reply || 0),
        message: Number(count.unreadCount?.message || 0),
        all: Number(count.unreadCount?.all || 0),
      };
      if (options.forceLists || state.modalOpen || state.unread.all > 0) {
        await fetchLists();
      }
      render();
    } catch (error) {
      state.status = error.message || "提醒刷新失败";
      render();
    }
  }

  async function fetchLists() {
    state.loading = state.modalOpen && !state.items.length;
    render();
    const [atMe, reply, messages] = await Promise.all([
      api("/api/notification/at-me/list").catch(() => ({ data: [] })),
      api("/api/notification/reply-to-me/list").catch(() => ({ data: [] })),
      api("/api/notification/message/list").catch(() => ({ msgArray: [] })),
    ]);
    const items = [
      ...(atMe.data || []).map((item) => normalizePostNotice("at", item)),
      ...(reply.data || []).map((item) => normalizePostNotice("reply", item)),
      ...(messages.msgArray || []).map(normalizeMessage),
    ];
    state.items = items
      .sort((left, right) => right.sortTime - left.sortTime)
      .slice(0, CONFIG.maxListItems);
    state.items.forEach((item) => {
      if ((item.type === "at" || item.type === "reply") && state.previewCache.has(item.key)) {
        item.preview = state.previewCache.get(item.key) || "";
      }
    });
    state.loading = false;
    saveItemsCache();
    hydratePostNoticePreviews(state.items);
  }

  async function selectMessagePeer(peer) {
    if (!peer) return;
    state.activeTab = "message";
    state.activePeer = Number(peer);
    render();
    await fetchMessageThread(peer);
    render();
  }

  async function fetchMessageThread(peer) {
    try {
      const payload = await api(`/api/notification/message/with/${encodeURIComponent(peer)}`);
      state.threads.set(String(peer), {
        talkTo: payload.talkTo || null,
        messages: payload.msgArray || [],
      });
      state.status = "";
    } catch (error) {
      state.status = error.message || "私信加载失败";
    }
  }

  function buildReplyContent(item, text) {
    const page = pageForFloor(item.floorId);
    const reference = `@${item.userName} [#${item.floorId}](/post-${item.postId}-${page}#${item.floorId})`;
    const body = String(text || "").trim();
    return body ? `${reference} ${body}` : `${reference} `;
  }

  async function sendPostReply(key) {
    const item = findItem(key);
    if (!item) return;
    const text = state.replyDrafts.get(key) || "";
    if (!String(text).trim()) {
      state.status = "回复内容不能为空";
      render();
      return;
    }
    try {
      state.status = "正在发送回复...";
      render();
      const payload = await postJson(
        "/api/content/new-comment",
        {
          content: buildReplyContent(item, text),
          mode: "new-comment",
          postId: Number(item.postId),
        },
        { "csrf-token": randomToken(16) }
      );
      state.replyDrafts.delete(key);
      state.expandedReplyKey = "";
      await markReadItem(item).catch(() => null);
      state.status = payload.redirect
        ? `回复已发送：${payload.redirect}${payload.redirectHash || ""}`
        : "回复已发送";
      await refresh({ forceLists: true });
    } catch (error) {
      state.status = error.message || "回复发送失败";
      render();
    }
  }

  function openPostWithDraft(key) {
    const item = findItem(key);
    if (!item) return;
    const text = state.replyDrafts.get(key) || "";
    const draft = {
      postId: item.postId,
      floorId: item.floorId,
      userName: item.userName,
      text,
      createdAt: Date.now(),
    };
    localStorage.setItem(CONFIG.draftStorageKey, JSON.stringify(draft));
    location.href = item.url;
  }

  async function sendPrivateMessage(peer) {
    if (!peer) return;
    const key = String(peer);
    const content = state.pmDrafts.get(key) || "";
    if (!content.trim()) {
      state.status = "私信内容不能为空";
      render();
      return;
    }
    try {
      state.status = "正在发送私信...";
      render();
      await postJson("/api/notification/message/send", {
        receiverUid: Number(peer),
        content: content.trim(),
        markdown: false,
      });
      state.pmDrafts.delete(key);
      await fetchMessageThread(peer);
      state.status = "私信已发送";
      await refresh({ forceLists: true });
    } catch (error) {
      state.status = error.message || "私信发送失败";
      render();
    }
  }

  async function markOne(key) {
    const item = findItem(key);
    if (!item) return;
    try {
      await markReadItem(item);
      state.status = "已标记为已读";
      await refresh({ forceLists: true });
    } catch (error) {
      state.status = error.message || "标记已读失败";
      render();
    }
  }

  async function markPeer(peer) {
    const thread = state.threads.get(String(peer));
    const meId = Number(getMe()?.member_id || 0);
    const ids = (thread?.messages || [])
      .filter((message) => Number(message.receiver_id) === meId && isUnread(message.viewed))
      .map((message) => message.id);
    const fallback = state.items.find((item) => item.type === "message" && String(item.peerId) === String(peer));
    if (!ids.length && fallback?.maxId) ids.push(fallback.maxId);
    if (!ids.length) return;
    try {
      await postJson("/api/notification/message/markViewed", { messages: ids });
      state.status = "本会话已标记为已读";
      await refresh({ forceLists: true });
    } catch (error) {
      state.status = error.message || "标记私信失败";
      render();
    }
  }

  async function markAll() {
    try {
      const tasks = [];
      if (state.unread.atMe) tasks.push(api("/api/notification/at-me/markViewed?all=true", { method: "POST" }));
      if (state.unread.reply) tasks.push(api("/api/notification/reply-to-me/markViewed?all=true", { method: "POST" }));
      if (state.unread.message) tasks.push(api("/api/notification/message/markViewed?all=true", { method: "POST" }));
      await Promise.all(tasks);
      state.status = "全部提醒已标记为已读";
      await refresh({ forceLists: true });
    } catch (error) {
      state.status = error.message || "全部标记已读失败";
      render();
    }
  }

  function markReadItem(item) {
    if (item.type === "at") {
      return postJson("/api/notification/at-me/markViewed", { atMe: [item.id] });
    }
    if (item.type === "reply") {
      return postJson("/api/notification/reply-to-me/markViewed", { replys: [item.id] });
    }
    if (item.type === "message") {
      return postJson("/api/notification/message/markViewed", { messages: [item.maxId || item.id] });
    }
    return Promise.resolve();
  }

  function applyQueuedDraft() {
    const match = location.pathname.match(/\/post-(\d+)-\d+/);
    if (!match) return;
    let draft = null;
    try {
      draft = JSON.parse(localStorage.getItem(CONFIG.draftStorageKey) || "null");
    } catch (error) {
      localStorage.removeItem(CONFIG.draftStorageKey);
      return;
    }
    if (!draft || Number(draft.postId) !== Number(match[1])) return;
    if (Date.now() - Number(draft.createdAt || 0) > 10 * 60 * 1000) {
      localStorage.removeItem(CONFIG.draftStorageKey);
      return;
    }
    const content = buildReplyContent(
      {
        userName: draft.userName,
        floorId: draft.floorId,
        postId: draft.postId,
      },
      draft.text || ""
    );
    waitForEditor((editor) => {
      if (setEditorValue(editor, content)) {
        localStorage.removeItem(CONFIG.draftStorageKey);
        state.status = "已填入回复草稿";
        render();
      }
    });
  }

  function waitForEditor(callback) {
    const startedAt = Date.now();
    const tick = () => {
      const editor = window.editor || document.querySelector(".CodeMirror")?.CodeMirror || null;
      if (editor && setEditorValue(editor, null, true)) {
        callback(editor);
        return;
      }
      if (Date.now() - startedAt < CONFIG.retryEditorMs) {
        setTimeout(tick, 120);
      }
    };
    tick();
  }

  function setEditorValue(editor, value, probeOnly = false) {
    const cm = typeof editor?.cm === "function" ? editor.cm() : editor?.CodeMirror ? editor.CodeMirror : editor;
    if (cm && typeof cm.setValue === "function") {
      if (!probeOnly) {
        cm.setValue(value);
        if (typeof cm.focus === "function") cm.focus();
        document.getElementById("editor")?.scrollIntoView({ block: "center" });
      }
      return true;
    }
    const textarea = document.querySelector("#editor textarea, textarea");
    if (textarea) {
      if (!probeOnly) {
        textarea.value = value;
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        textarea.focus();
      }
      return true;
    }
    return false;
  }

  function startPolling() {
    refresh({ forceLists: false });
    state.refreshTimer = setInterval(() => {
      if (!document.hidden) refresh({ forceLists: false });
    }, CONFIG.pollIntervalMs);
    window.addEventListener("focus", () => refresh({ forceLists: false }));
    window.addEventListener("pageshow", () => refresh({ forceLists: false }));
  }

  ready(() => {
    loadPreviewCache();
    loadItemsCache();
    installUi();
    render();
    applyQueuedDraft();
    startPolling();
  });
})();


// NodeSeek compact topic preview (v2).
(() => {
  'use strict';
  const CONFIG = {
    autoOpen: true,             // 直接进入帖子时是否自动预览；列表点击仍可预览
    requestTimeoutMs: 25000,
    retries: 3,
    maxVisualDepth: 3,          // 只限制缩进；更深的回复不会丢弃
  };
  const HOST_ID = 'ns-topic-preview-v2';
  if (document.getElementById(HOST_ID)) return;
  let session = null;
  let routeKey = null;
  const cache = new Map(); // 仅本标签页内存，最多缓存最近 3 个话题，不写本地磁盘
  let accountKey;

  function topicId(path = location.pathname) {
    const match = path.match(/^\/post-(\d+)-(\d+)\/?$/);
    return match ? Number(match[1]) : null;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function button(text, handler) {
    const node = el('button', '', text);
    node.type = 'button';
    node.addEventListener('click', handler);
    return node;
  }
  function abortError() { return new DOMException('操作已取消', 'AbortError'); }
  function delay(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(abortError());
      const cancel = () => { clearTimeout(timer); reject(abortError()); };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancel);
        resolve();
      }, ms);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }
  function active(s) {
    return session === s && !s.controller.signal.aborted && backgroundRoute() === s.backgroundRoute;
  }
  async function fetchHtml(url, s) {
    for (let attempt = 0; ; attempt++) {
      if (!active(s)) throw abortError();
      const controller = new AbortController();
      const cancel = () => controller.abort();
      s.controller.signal.addEventListener('abort', cancel, { once: true });
      const timer = setTimeout(cancel, CONFIG.requestTimeoutMs);
      let retryMs = 1000 * 2 ** attempt;
      let retryable = true;
      try {
        const response = await fetch(url, {
          credentials: 'same-origin', signal: controller.signal,
          headers: { Accept: 'text/html' },
        });
        if (!response.ok) {
          retryable = response.status === 429 || response.status >= 500;
          const retryAfter = response.headers.get('Retry-After');
          if (retryAfter) {
            const seconds = Number(retryAfter);
            retryMs = Math.max(retryMs, Number.isFinite(seconds)
              ? seconds * 1000 : Date.parse(retryAfter) - Date.now() || 0);
          }
          throw new Error(`请求失败（HTTP ${response.status}）`);
        }
        return await response.text();
      } catch (error) {
        if (!active(s)) throw abortError();
        if (!retryable || attempt >= CONFIG.retries) throw error;
        s.status.textContent = `请求暂未成功，${Math.ceil(retryMs / 1000)} 秒后重试…`;
      } finally {
        clearTimeout(timer);
        s.controller.signal.removeEventListener('abort', cancel);
      }
      await delay(retryMs, s.controller.signal);
    }
  }

  // 只采用正文开头的同帖楼层引用；正文中间的链接不当作回复关系。
  // 父楼不可见/已删除/异常向后引用时，保留为根楼，确保每一条可读内容都有入口。
  function buildOrder(posts) {
    const byId = new Map();
    for (const post of posts) {
      if (Number.isInteger(post.id) && Number.isInteger(post.post_number)) byId.set(post.id, post);
    }
    const sorted = [...byId.values()].sort((a, b) => a.post_number - b.post_number);
    const byNumber = new Map(sorted.map(post => [post.post_number, post]));
    const children = new Map();
    const roots = [];
    for (const post of sorted) {
      const parent = byNumber.get(post.reply_to_post_number);
      if (parent && parent.post_number < post.post_number) {
        if (!children.has(parent.id)) children.set(parent.id, []);
        children.get(parent.id).push(post);
      } else roots.push(post);
    }
    const stack = roots.slice().reverse().map(post => ({ post, depth: 0, parent: null }));
    const result = [];
    const seen = new Set();
    while (stack.length) {
      const item = stack.pop();
      if (seen.has(item.post.id)) continue;
      seen.add(item.post.id);
      result.push(item);
      const replies = children.get(item.post.id) || [];
      for (let i = replies.length - 1; i >= 0; i--) {
        stack.push({ post: replies[i], depth: item.depth + 1, parent: item.post.post_number });
      }
    }
    return result;
  }

  function nativeContext() { return { user: window.__config__?.user || null }; }

  function read(model, key) { return typeof model?.get === 'function' ? model.get(key) : model?.[key]; }
  function cacheKey(id) {
    const userId = read(nativeContext().user, 'id');
    // 无法确定账号身份时不跨话题复用缓存，防止同标签页切换账号后复用旧权限内容。
    return Number.isInteger(userId) ? `${userId}:${id}` : null;
  }
  function saveCache(s) {
    const key = cacheKey(s.id);
    if (!key || !s.posts.size) return;
    cache.delete(key);
    cache.set(key, { posts: [...s.posts.values()], title: s.heading.textContent, time: Date.now() });
    while (cache.size > 3) cache.delete(cache.keys().next().value);
  }
  // 只在脚本自身插入节点的同一同步任务内补偿一次；不覆盖滚动 API，不跨帧拉回旧坐标。
  function reconcile(s) {
    if (!active(s)) return;
    let anchor = null, top = 0;
    if (!s.suspended && s.scroller.scrollTop > 4) {
      const edge = s.scroller.getBoundingClientRect().top;
      for (const node of s.list.querySelectorAll('.post')) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom > edge + 1) { anchor = node; top = rect.top; break; }
      }
    }
    const order = buildOrder([...s.posts.values()]);
    const containers = new Map();
    const byNumber = new Map(order.map(item => [item.post.post_number, item]));
    // 每个父楼实际拥有自己的子回复容器，不再把所有楼层平铺在一个列表。
    for (const item of order) {
      let node = s.nodes.get(item.post.id);
      if (!node) {
        node = postNode(item, s); s.nodes.set(item.post.id, node);
        node._branch = el('section', 'branch');
        node._children = el('div', 'branch-children');
        node._toggle = button('', () => {
          node._children.hidden = !node._children.hidden;
          node._toggle.setAttribute('aria-expanded', String(!node._children.hidden));
          node._toggle.textContent = node._children.hidden ? '展开' : '收起';
        });
        node._toggle.className = 'children-toggle';
        node.querySelector('.post-header').insertBefore(node._toggle, node.querySelector('.parent-link'));
        node._branch.append(node, node._children);
      }
      if (node._cooked !== item.post.cooked) {
        node.querySelector('.cooked').replaceChildren(contentFragment(item.post.cooked));
        node._cooked = item.post.cooked;
      }
      updateSignature(node, item.post, s);
      // 回复主题首楼视为一级讨论；对评论的回复才嵌套到对应评论下面。
      const parent = Number.isInteger(item.parent) && item.parent !== 0 ? byNumber.get(item.parent) : null;
      const parentNode = parent ? s.nodes.get(parent.post.id) : null;
      const container = parentNode ? parentNode._children : s.list;
      node._branch.classList.toggle('root-branch', !parentNode);
      node._branch.classList.toggle('deep', item.depth >= CONFIG.maxVisualDepth);
      node.classList.toggle('nested', !!parentNode);
      const floor = node.querySelector('.floor');
      floor.textContent = `#${item.post.post_number}`;
      floor.title = item.post.reply_to_post_number
        ? `回复 #${item.post.reply_to_post_number} · 点击查看原楼层` : '点击查看原楼层';
      node._children.setAttribute('aria-label', `#${item.post.post_number} 的子回复`);
      if (!containers.has(container)) containers.set(container, []);
      containers.get(container).push(node._branch);
    }
    for (const [container, branches] of containers) {
      let cursor = container.firstElementChild;
      for (const branch of branches) {
        if (branch !== cursor) container.insertBefore(branch, cursor);
        cursor = branch.nextElementSibling;
      }
    }
    for (const [id, node] of s.nodes) {
      if (!s.posts.has(id)) { node._branch.remove(); s.nodes.delete(id); }
      else {
        const count = node._children.children.length;
        node._toggle.hidden = !count;
        node._toggle.title = `${count} 条直接回复`;
        node._toggle.setAttribute('aria-label', `展开或收起 #${node.dataset.postNumber} 的 ${count} 条回复`);
        node._toggle.setAttribute('aria-expanded', String(!node._children.hidden));
        node._toggle.textContent = node._children.hidden ? '展开' : '收起';
      }
    }
    if (anchor?.isConnected) {
      const delta = anchor.getBoundingClientRect().top - top;
      const adjustment = delta + (s.scrollRemainder || 0);
      const before = s.scroller.scrollTop;
      s.scroller.scrollTop = before + adjustment;
      const remainder = adjustment - (s.scroller.scrollTop - before);
      s.scrollRemainder = Math.abs(remainder) < 1 ? remainder : 0;
    }
  }
  function topicUrl(id, page = 1) { return `/post-${id}-${page}`; }
  function safePage(url, s) {
    try {
      const parsed = new URL(url, location.origin);
      const match = parsed.pathname.match(/^\/post-(\d+)-(\d+)\/?$/);
      return parsed.origin === location.origin && match && Number(match[1]) === s.id ? Number(match[2]) : null;
    } catch { return null; }
  }
  function parseTopicPage(s, html, page) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const base = new URL(topicUrl(s.id, page), location.origin).href;
    const comments = [...doc.querySelectorAll('.nsk-post .content-item[id],.comments .content-item[id]')]
      .filter(node => /^\d+$/.test(node.id));
    if (!comments.length) throw new Error('未取得帖子内容，可能需要登录或完成站点验证，请用“原帖”查看');
    const title = doc.querySelector('.post-title,h1');
    if (title?.textContent.trim()) s.heading.textContent = title.textContent.trim();
    const parsed = [];
    for (const comment of comments) {
      const floor = Number(comment.id);
      const bodySource = comment.querySelector(':scope > .post-content');
      if (!bodySource) continue;
      const body = bodySource.cloneNode(true);
      const signatures = [...comment.querySelectorAll('.signature,.post-signature,.comment-signature')]
        .filter(node => node.closest('.content-item') === comment && !node.closest('blockquote')
          && !node.parentElement?.closest('.signature,.post-signature,.comment-signature'));
      // 只抽取明确签名栏；普通分隔线与其后的段落继续保留在正文里。
      body.querySelectorAll('.signature,.post-signature,.comment-signature').forEach(node => {
        if (!node.closest('blockquote')) node.remove();
      });
      const signature = doc.createElement('div');
      signatures.forEach(node => signature.append(node.cloneNode(true)));
      for (const root of [body, signature]) {
        root.querySelectorAll('[href],[src]').forEach(node => {
          for (const attr of ['href','src']) if (node.hasAttribute(attr)) {
            try { node.setAttribute(attr, new URL(node.getAttribute(attr), base).href); } catch { node.removeAttribute(attr); }
          }
        });
      }
      let parent = null;
      const first = [...body.children].find(node => node.textContent.trim() || node.querySelector('img,video'));
      if (first && !first.matches('blockquote,pre,aside')) {
        for (const link of first.querySelectorAll('a[href]')) {
          let url; try { url = new URL(link.href, base); } catch { continue; }
          if (url.origin !== location.origin || topicId(url.pathname) !== s.id || !/^#\d+$/.test(url.hash) || !/^#\d+$/.test(link.textContent.trim())) continue;
          const target = Number(url.hash.slice(1));
          const range = doc.createRange(); range.selectNodeContents(first); range.setEndBefore(link);
          if (target >= floor || !/^\s*(?:@[^\r\n]+\s*)?$/.test(range.toString()) || range.toString().trim().includes(' ')) continue;
          parent = target;
          range.setEndAfter(link); range.deleteContents();
          if (!first.textContent.trim() && !first.querySelector('img,video,audio')) first.remove();
          break;
        }
      }
      const meta = comment.querySelector(':scope > .nsk-content-meta-info');
      const author = meta?.querySelector('.author-name') || comment.querySelector('.author-name');
      const avatar = meta?.querySelector('img.avatar-normal,img') || comment.querySelector('.avatar-normal');
      const avatarSrc = avatar?.getAttribute('src');
      const time = meta?.querySelector('time') || comment.querySelector('.date-created time');
      parsed.push({ id: floor, post_number: floor, topic_id: s.id, username: author?.textContent.trim() || '用户',
        avatar_template: avatarSrc ? new URL(avatarSrc, base).href : '', created_at: time?.getAttribute('datetime') || '',
        reply_to_post_number: parent, cooked: body.innerHTML, signature: signature.innerHTML, sourcePage: page });
    }
    if (!parsed.length) throw new Error('评论结构无法识别，请返回原帖查看');
    for (const post of parsed) { s.expected.add(post.id); s.posts.set(post.id, post); }
    for (const link of doc.querySelectorAll('.nsk-pager a[href],a.pager-next[href]')) {
      const candidate = safePage(new URL(link.getAttribute('href'), base).href, s);
      if (candidate && candidate > 0) s.maxPage = Math.max(s.maxPage || 1, candidate);
    }
    return parsed;
  }
  async function load(s) {
    s.refresh.disabled = true; s.status.classList.remove('error');
    s.maxPage = 1;
    for (let page = 1; page <= s.maxPage; page++) {
      if (page > 1) await delay(150, s.controller.signal);
      const html = await fetchHtml(topicUrl(s.id, page), s);
      if (!active(s)) return;
      parseTopicPage(s, html, page); reconcile(s); saveCache(s);
      s.status.textContent = `已载 ${s.posts.size} 楼 · ${page}/${s.maxPage} 页`;
    }
    s.status.textContent = `${s.posts.size} 楼 · 已加载`; s.refresh.disabled = false;
  }
  function runLoad(s) {
    load(s).catch(error => {
      if (!active(s)) return;
      s.status.textContent = `已载 ${s.posts.size} 楼 · 加载中断`;
      s.status.title = `${error.message || '网络异常'}；已显示内容可继续阅读，点击“更新”补齐。`;
      s.status.classList.add('error'); s.refresh.disabled = false;
    });
  }
  function replyTo(s, post) {
    if (!active(s) || s.sending || s.uncertain) return;
    if (s.replyTarget) s.drafts.set(s.replyTarget.post_number, s.input.value);
    s.replyTarget = post;
    s.input.value = s.drafts.get(post.post_number) || '';
    s.editorLabel.textContent = `回复 #${post.post_number} · ${post.display_username || post.username || '楼主'}`;
    s.editor.hidden = false;
    s.editorMessage.textContent = '';
    syncSendButton(s);
    s.input.focus({ preventScroll: true });
  }
  function syncSendButton(s) {
    s.send.disabled = s.sending || s.uncertain || !s.input.value.trim();
    s.send.textContent = s.sending ? '发送中…' : '发送回复';
    s.input.disabled = !!s.sending;
    s.editorClose.disabled = !!s.sending;
  }
  async function submitReply(s) {
    if (!active(s) || s.sending || s.uncertain || !s.replyTarget || !s.input.value.trim()) return;
    const raw = s.input.value, target = s.replyTarget;
    s.drafts.set(target.post_number, raw); s.sending = true; syncSendButton(s);
    s.editorMessage.textContent = '正在发送…';
    let submitted = false, definiteFailure = false, confirmed = false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      if (!window.__config__?.user) throw new Error('请先在原帖登录，再发送回复');
      // 沿用用户原脚本的 NodeSeek new-comment 协议，只在点击发送后 POST 一次。
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const token = [...bytes].map(value => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[value % 62]).join('');
      const author = String(target.username || '').replace(/[\[\]\r\n]/g, '');
      const reference = target.post_number > 0 ? `@${author} [#${target.post_number}](${topicUrl(s.id, target.sourcePage || 1)}#${target.post_number}) ` : '';
      if (!active(s)) return;
      submitted = true;
      const response = await fetch('/api/content/new-comment', {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'csrf-token': token, 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ content: reference + raw, mode: 'new-comment', postId: s.id }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.success === false) {
        definiteFailure = response.status >= 400 && response.status < 500 || data?.success === false;
        throw new Error(data?.message || `发送失败（HTTP ${response.status}）`);
      }
      if (data?.success !== true) throw new Error('服务器返回结果未能确认');
      confirmed = true;
      if (!active(s)) return;
      s.drafts.delete(target.post_number); s.input.value = '';
      s.editorMessage.textContent = '已发送';
      const page = safePage(data.redirect || '', s);
      if (page) {
        try {
          const html = await fetchHtml(topicUrl(s.id, page), s);
          if (active(s)) { parseTopicPage(s, html, page); reconcile(s); saveCache(s); }
        } catch { if (active(s)) s.editorMessage.textContent = '已发送，点击“更新”查看新回复'; }
      } else s.editorMessage.textContent = '已发送，点击“更新”查看新回复';
    } catch (error) {
      if (!active(s)) return;
      if (submitted && !definiteFailure && !confirmed) {
        s.uncertain = true; s.retryUnlock.hidden = false;
        s.editorMessage.textContent = '发送结果未确认，请先查看原帖，避免重复发送。草稿已保留。';
      } else s.editorMessage.textContent = `${error.message || '发送失败'}；输入内容已保留。`;
    } finally { clearTimeout(timer); s.sending = false; syncSendButton(s); }
  }
  function buildEditor(s) {
    const editor = el('section', 'inline-editor'); editor.hidden = true;
    editor.setAttribute('aria-label', '回复编辑器');
    const top = el('div', 'editor-top');
    const label = el('strong', 'editor-label');
    const close = button('收起', () => { editor.hidden = true; });
    top.append(label, close);
    const input = el('textarea', 'reply-input'); input.rows = 4;
    input.placeholder = '写下回复，支持 Markdown…'; input.setAttribute('aria-label', '回复内容');
    const bottom = el('div', 'editor-bottom');
    const message = el('span', 'editor-message'); message.setAttribute('role', 'status');
    const send = button('发送回复', () => submitReply(s));
    const retryUnlock = button('已确认未发送，允许重试', () => {
      s.uncertain = false; retryUnlock.hidden = true; message.textContent = ''; syncSendButton(s);
    });
    retryUnlock.hidden = true;
    input.addEventListener('input', () => {
      if (s.replyTarget) s.drafts.set(s.replyTarget.post_number, input.value);
      syncSendButton(s);
    });
    bottom.append(message, retryUnlock, send); editor.append(top, input, bottom);
    Object.assign(s, { editor, editorLabel: label, input, editorMessage: message, send, editorClose: close, retryUnlock });
    return editor;
  }

  function safeUrl(value) {
    if (!value) return '';
    try {
      const url = new URL(value, location.origin);
      return ['https:', 'http:'].includes(url.protocol) ? url.href : '';
    } catch { return ''; }
  }
  function originalUrl(s, number = 0) { return `${topicUrl(s.id, s.posts.get(number)?.sourcePage || 1)}#${number}`; }

  // cooked 是站点处理后的 HTML，仍在独立 DOM 中剔除主动脚本、事件属性及危险 URL。
  function contentFragment(cooked) {
    const template = document.createElement('template');
    template.innerHTML = typeof cooked === 'string' ? cooked : '';
    // 原站 onebox 依赖整套站点 CSS；在隔离视图中转成紧凑且有宽度约束的链接卡。
    const boxes = [...template.content.querySelectorAll('.onebox-wrapper,aside.onebox')]
      .filter(box => !box.parentElement?.closest('.onebox-wrapper,aside.onebox'));
    for (const box of boxes) {
      const source = box.querySelector('.onebox-body h3 a[href],h3 a[href]') || box.querySelector('header.source a[href],a[href]');
      const href = safeUrl(source?.getAttribute('href') || box.getAttribute('data-onebox-src'));
      if (!href) continue;
      const card = el('aside', 'ld-link-card');
      const heading = box.querySelector('.onebox-body h3,h3,h4');
      const title = el('a', 'ld-link-title', heading?.textContent.trim() || new URL(href).hostname);
      title.href = href;
      const origin = el('span', 'ld-link-source', new URL(href).hostname);
      const excerpt = box.querySelector('.onebox-body p,.onebox-body .excerpt,.onebox-body .description');
      card.append(title, origin);
      if (excerpt?.textContent.trim()) card.append(el('p', 'ld-link-excerpt', excerpt.textContent.trim()));
      box.replaceWith(card);
    }
    // 嵌入控件不能依赖原站脚本初始化，保留可打开的地址而不是残留固定宽度容器。
    template.content.querySelectorAll('iframe[src]').forEach(frame => {
      const href = safeUrl(frame.getAttribute('src'));
      if (!href) return;
      const link = el('a', '', '打开嵌入内容'); link.href = href; frame.replaceWith(link);
    });
    template.content.querySelectorAll('script,style,link,meta,base,iframe,object,embed,form,input,button,template,svg,math')
      .forEach(node => node.remove());
    for (const node of template.content.querySelectorAll('*')) {
      for (const attr of [...node.attributes]) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on') || ['style', 'srcdoc', 'srcset', 'autofocus', 'id', 'name', 'is'].includes(name)
            || (['href', 'src', 'poster', 'xlink:href', 'action', 'formaction', 'background'].includes(name) && !safeUrl(attr.value))) {
          node.removeAttribute(attr.name);
        }
      }
    }
    template.content.querySelectorAll('a[href]').forEach(node => {
      node.target = '_blank'; node.rel = 'noopener noreferrer';
    });
    template.content.querySelectorAll('img').forEach(img => {
      img.loading = 'lazy'; img.decoding = 'async';
      if (img.matches('.emoji,.site-icon,.favicon')) return;
      const width = Number(img.getAttribute('width'));
      const height = Number(img.getAttribute('height'));
      // 在图片加载前占好高度；无尺寸图片使用固定画框，避免补偿滚动。
      const frame = el('span', 'media-frame');
      frame.style.aspectRatio = width > 0 && height > 0 ? String(width / height) : '4 / 3';
      frame.style.width = `${Math.min(width > 0 ? width : 240, 320, (width > 0 && height > 0 ? width / height : 4 / 3) * 200)}px`;
      img.replaceWith(frame); frame.append(img);
    });
    template.content.querySelectorAll('video,audio').forEach(media => {
      media.removeAttribute('autoplay'); media.controls = true; media.preload = 'none';
    });
    return template.content;
  }
  function closeImage(s, restoreFocus = true) {
    if (!s?.imageViewer) return;
    s.imageViewer.remove(); s.imageViewer = null;
    s.overlay.inert = false; s.panel.removeAttribute('aria-hidden');
    if (restoreFocus && s.imageOrigin?.isConnected) s.imageOrigin.focus({ preventScroll: true });
  }
  function openImage(s, source) {
    if (!active(s)) return;
    const anchor = source.closest('a[href]');
    const linked = anchor && (anchor.classList.contains('lightbox') || /\.(?:png|jpe?g|gif|webp|avif|bmp|svg)(?:[?#]|$)/i.test(anchor.href));
    const url = safeUrl((linked && anchor.href) || source.getAttribute('data-large-img')
      || source.getAttribute('data-original-src') || source.currentSrc || source.getAttribute('src'));
    if (!url) return;
    closeImage(s, false);
    const viewer = el('section', 'image-viewer');
    viewer.setAttribute('role', 'dialog'); viewer.setAttribute('aria-modal', 'true'); viewer.setAttribute('aria-label', '图片大图预览');
    const tools = el('div', 'image-tools');
    const label = el('span', '', '图片预览');
    const stage = el('div', 'image-stage'); stage.tabIndex = 0; stage.setAttribute('aria-label', '图片区域');
    const full = el('img'); full.alt = source.alt || '帖子图片';
    const size = button('原始尺寸', () => {
      const natural = stage.classList.toggle('natural');
      size.textContent = natural ? '适应窗口' : '原始尺寸';
      size.setAttribute('aria-pressed', String(natural));
    });
    size.setAttribute('aria-pressed', 'false');
    const dismiss = button('关闭图片 ×', () => closeImage(s));
    full.addEventListener('error', () => { label.textContent = '图片加载失败，请关闭后重试'; });
    full.addEventListener('load', () => { label.textContent = `图片 ${full.naturalWidth} × ${full.naturalHeight}`; });
    full.src = url;
    stage.append(full); tools.append(label, size, dismiss); viewer.append(stage, tools);
    let outsidePressed = false;
    viewer.addEventListener('pointerdown', event => { outsidePressed = event.target === viewer || event.target === stage; });
    viewer.addEventListener('click', event => {
      if (outsidePressed && (event.target === viewer || event.target === stage)) closeImage(s);
      outsidePressed = false;
    });
    viewer.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeImage(s); }
      if (event.key === 'Tab') {
        const focusable = [stage, size, dismiss];
        if (event.shiftKey && shadow.activeElement === stage) { event.preventDefault(); dismiss.focus(); }
        else if (!event.shiftKey && shadow.activeElement === dismiss) { event.preventDefault(); stage.focus(); }
      }
    });
    s.imageViewer = viewer; s.imageOrigin = anchor || source;
    if (!anchor) source.tabIndex = 0;
    s.overlay.inert = true; s.panel.setAttribute('aria-hidden', 'true');
    shadow.append(viewer); dismiss.focus({ preventScroll: true });
  }

  function updateSignature(article, post, s) {
    if (article._signatureSource === (post.signature || '')) return;
    article._signatureSource = post.signature || '';
    if (!post.signature?.trim()) { article._signaturePanel?.remove(); article._signatureButton?.remove(); article._signaturePanel = null; return; }
    if (!article._signaturePanel) {
      const panel = el('div', 'signature-panel cooked'); panel.hidden = true;
      panel.id = `ns-signature-${s.id}-${post.post_number}`;
      const control = button('签名', () => {
        panel.hidden = !panel.hidden;
        control.setAttribute('aria-expanded', String(!panel.hidden));
      });
      control.className = 'signature-button'; control.setAttribute('aria-expanded', 'false'); control.setAttribute('aria-controls', panel.id);
      article.querySelector('.post-header').append(control); article.append(panel);
      article._signaturePanel = panel; article._signatureButton = control;
    }
    article._signaturePanel.replaceChildren(contentFragment(post.signature));
  }
  function postNode(item, s) {
    const { post, depth, parent } = item;
    const article = el('article', depth ? 'post nested' : 'post root-post');
    article.dataset.postId = String(post.id);
    article._cooked = post.cooked;
    article.dataset.postNumber = String(post.post_number);
    article.style.setProperty('--depth', String(Math.min(depth, CONFIG.maxVisualDepth)));
    const header = el('header', 'post-header');
    const avatarSrc = safeUrl((post.avatar_template || '').replace(/\{size\}/g, '48'));
    if (avatarSrc) {
      const avatar = el('img', 'avatar'); avatar.src = avatarSrc;
      avatar.alt = ''; avatar.width = 32; avatar.height = 32; avatar.loading = 'lazy';
      header.append(avatar);
    }
    header.append(el('strong', '', post.display_username || post.username || '用户'));
    const floor = el('a', 'floor', `#${post.post_number}`);
    floor.href = originalUrl(s, post.post_number); floor.target = '_blank'; floor.rel = 'noopener noreferrer';
    floor.title = '在新标签页打开原楼层'; header.append(floor);
    const date = new Date(post.created_at);
    if (!Number.isNaN(date.getTime())) {
      const time = el('time', '', date.toLocaleDateString()); time.dateTime = date.toISOString(); header.append(time);
    }
    const body = el('div', 'cooked'); body.append(contentFragment(post.cooked));
    if (!body.textContent.trim() && !body.querySelector('img,video,audio')) {
      body.append(el('p', 'muted', '此内容无法在阅读视图显示，请点击楼层号查看原帖。'));
    }
    const reply = button('回复', () => replyTo(s, s.posts.get(post.id) || post, reply));
    reply.className = 'reply-action'; header.insertBefore(reply, header.querySelector('.parent-link'));
    article.append(header, body);
    article._signatureSource = null;
    updateSignature(article, post, s);
    return article;
  }
  function jumpTo(s, number) {
    const target = s.list.querySelector(`[data-post-number="${Number(number)}"]`);
    if (!target) { s.status.textContent = '父楼尚未加载或不可用'; return; }
    for (let parent = target.parentElement; parent && parent !== s.list; parent = parent.parentElement) {
      if (parent.classList.contains('branch-children')) {
        parent.hidden = false;
        const toggle = parent.previousElementSibling?._toggle;
        if (toggle) { toggle.setAttribute('aria-expanded', 'true'); toggle.textContent = '收起'; }
      }
    }
    s.scroller.scrollTo({ top: s.scroller.scrollTop + target.getBoundingClientRect().top
      - s.scroller.getBoundingClientRect().top - 16, behavior: 'instant' });
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }

  const host = el('div'); host.id = HOST_ID;
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483000;pointer-events:none;';
  const shadow = host.attachShadow({ mode: 'open' });
  const style = el('style');
  style.textContent = `
    :host{font-family:var(--ld-font,inherit);font-size:var(--ld-size,16px);color:var(--ld-color);line-height:1.5}
    *{box-sizing:border-box}[hidden]{display:none!important}
    button,textarea{font:inherit;color:inherit}a{color:inherit}
    button{cursor:pointer;border:1px solid var(--ld-line);border-radius:4px;background:var(--ld-bg);padding:3px 8px}
    button:disabled{opacity:.5;cursor:default}button:focus-visible,a:focus-visible{outline:2px solid currentColor;outline-offset:2px}
    .overlay{pointer-events:auto;position:absolute;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;padding:18px 28px}
    .panel{width:80%;max-width:1184px;height:100%;min-height:0;display:flex;flex-direction:column;background:var(--ld-bg);color:var(--ld-color);border-radius:8px;overflow:hidden;box-shadow:0 12px 48px #0004}
    .bar{display:flex;align-items:center;gap:10px;min-height:46px;padding:7px 12px;border-bottom:1px solid var(--ld-line);flex:none}
    .heading{font:inherit;font-weight:600;margin:0;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .actions{display:flex;align-items:center;gap:5px;flex:none}.actions button{font-size:.8em}
    .actions .dismiss{font-size:25px;border:0;line-height:1;padding:0 5px;background:transparent}
    .status{font-size:.75em;max-width:30%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .scroller{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable;overflow-anchor:none}
    .inner{padding:0 14px 24px}.branch{min-width:0}
    .root-branch{border-bottom:1px solid var(--ld-line);padding:10px 0}
    .post{margin:0;padding:4px 0;overflow-wrap:anywhere}
    .branch-children:not(:empty){margin:4px 0 3px 13px;padding-left:17px;border-left:2px solid var(--ld-line)}
    .branch-children>.branch{position:relative;padding:5px 0}
    .branch-children>.branch::before{content:'';position:absolute;left:-17px;top:22px;width:12px;border-top:1px solid var(--ld-line)}
    .branch.deep>.branch-children{margin-left:0;padding-left:8px}
    .post-header{display:flex;align-items:center;gap:7px;min-height:26px;flex-wrap:wrap;margin-bottom:4px}
    .post-header strong{font-weight:600}.avatar{width:26px;height:26px;border-radius:50%;flex:none}
    .floor,.post-header time,.parent-link,.post-header button{font-size:.78em;font-weight:normal}
    .post-header button{padding:1px 3px;border:0;background:transparent;text-decoration:none}
    .post-header button:hover,.floor:hover{text-decoration:underline}
    .reply-action{margin-left:auto}.children-toggle{white-space:nowrap}
    .cooked{font:inherit;line-height:1.6;margin-left:33px;overflow-wrap:anywhere}
    .cooked p{margin:0 0 6px}.cooked>:last-child{margin-bottom:0}
    .cooked a{text-decoration:underline}.cooked pre{overflow:auto;padding:10px;background:var(--ld-bg)}
    .cooked code{font-family:monospace}.cooked blockquote,.cooked aside.quote{margin:6px 0;padding:5px 10px;border-left:2px solid var(--ld-line)}
    .cooked table{display:block;max-width:100%;overflow:auto;border-collapse:collapse}.cooked td,.cooked th{padding:5px 8px;border:1px solid var(--ld-line)}
    .cooked img.emoji{width:1.2em;height:1.2em;vertical-align:middle}.media-frame{display:block;max-width:100%;overflow:hidden;margin:5px 0}
    .media-frame img{width:100%!important;height:100%!important;object-fit:contain!important;display:block}
    .cooked video{width:100%;height:200px;object-fit:contain}.cooked audio{max-width:100%;height:54px}.cooked .meta,.cooked .quote-controls{display:none}
    .inline-editor{flex:none;padding:8px 12px 10px;border-top:1px solid var(--ld-line);background:var(--ld-bg)}
    .editor-top,.editor-bottom{display:flex;gap:8px;align-items:center;justify-content:space-between}.editor-label,.editor-message{font-size:.8em}.editor-message{flex:1;overflow-wrap:anywhere}
    .inline-editor button{font-size:.8em}.reply-input{width:100%;height:94px;max-height:25vh;resize:vertical;margin:6px 0;padding:8px 10px;background:inherit;color:inherit;border:1px solid var(--ld-line);border-radius:4px}
    .launch{pointer-events:auto;position:absolute;right:18px;bottom:24px;box-shadow:0 2px 10px #0002;background:var(--ld-bg)}
    @media(max-width:640px){.overlay{padding:10px}.panel{width:100%;border-radius:6px}.bar{gap:5px;padding:6px 9px}.heading{font-size:.85em}.status{max-width:24%;font-size:.65em}.actions{gap:2px}.inner{padding:0 10px 20px}.branch-children:not(:empty){margin-left:5px;padding-left:10px}.branch-children>.branch::before{left:-10px;width:7px}.cooked{margin-left:0}.post-header time{display:none}.post-header{gap:5px}.post-header strong{font-size:.9em}.reply-input{height:80px}.editor-bottom{flex-wrap:wrap}}
  `;
  style.textContent += `
    .panel{min-width:0}.scroller,.inner,.branch,.post,.cooked{min-width:0;max-width:100%}
    .cooked{white-space:normal;word-break:normal;overflow-wrap:anywhere}
    .cooked *{min-width:0;max-width:100%}
    .cooked a{white-space:normal;overflow-wrap:anywhere;word-break:break-word}
    .cooked pre{white-space:pre;overflow:auto;max-width:100%}
    .cooked :not(pre)>code{white-space:break-spaces;overflow-wrap:anywhere}
    .cooked table{width:100%;max-width:100%;overflow-x:auto}
    .cooked .lightbox,.cooked .lightbox-wrapper{display:block;max-width:100%}
    .cooked img.site-icon,.cooked img.favicon{width:1em;height:1em;object-fit:contain;vertical-align:middle}
    .ld-link-card{display:block;width:100%;margin:7px 0;padding:9px 11px;border:1px solid var(--ld-line);border-radius:5px;overflow-wrap:anywhere}
    .ld-link-title{display:block;line-height:1.5}.ld-link-source{display:block;font-size:.8em;margin:3px 0}
    .cooked .ld-link-excerpt{margin:4px 0 0;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
    .post-header strong,.parent-link{min-width:0;max-width:100%;overflow-wrap:anywhere;white-space:normal}
    .parent-link{flex-basis:100%;text-align:left}
    .post-header .parent-link{padding-left:0}
    .branch-children{border-left-color:color-mix(in srgb,currentColor 32%,transparent)!important}
    .branch-children>.branch+.branch{border-top:1px dashed var(--ld-line);margin-top:5px;padding-top:9px}
    .branch.deep>.branch-children{margin-left:0;padding-left:0;border-left:0}
    .branch.deep>.branch-children>.branch::before{display:none}
    .root-branch{padding:12px 0}
  `;
  style.textContent += `
    .cooked .media-frame img{cursor:zoom-in}
    .image-viewer{position:absolute;inset:0;z-index:2;pointer-events:auto;background:rgba(0,0,0,.8)}
    .image-tools{position:absolute;top:12px;right:16px;left:16px;display:flex;align-items:center;justify-content:flex-end;gap:8px;pointer-events:none}
    .image-tools>*{pointer-events:auto;background:var(--ld-bg);color:var(--ld-color);padding:6px 10px;border-radius:4px;font-size:.85em}
    .image-stage{position:absolute;inset:64px 24px 24px;display:flex;align-items:center;justify-content:center;overflow:auto;overscroll-behavior:contain}
    .image-stage img{display:block;max-width:100%;max-height:100%;object-fit:contain;flex-shrink:0}
    .image-stage.natural{display:block}.image-stage.natural img{max-width:none;max-height:none;object-fit:initial}
    @media(max-width:640px){.image-stage{inset:64px 10px 10px}.image-tools{left:10px;right:10px;gap:5px}.image-tools>*{padding:5px 7px;font-size:.75em}}
  `;
  // 以空间表达关系，界面只保留简洁楼层号；辅助说明放入悬停提示。
  style.textContent += `
    .root-branch{border-bottom:0;padding:12px 0}
    .root-branch+.root-branch{margin-top:12px}
    .post{padding:3px 0}
    .branch-children:not(:empty){margin-top:7px;margin-bottom:0;margin-left:13px;padding-left:20px;border-left-width:1px}
    .branch-children{border-left-color:var(--ld-line)!important}
    .branch-children>.branch{padding:3px 0}
    .branch-children>.branch+.branch{border-top:0;margin-top:10px;padding-top:3px}
    .branch-children>.branch::before{display:none}
    .post-header{margin-bottom:3px}
    .post-header .children-toggle{opacity:0;transition:opacity .12s}
    .post:hover>.post-header .children-toggle,.post:focus-within>.post-header .children-toggle{opacity:1}
    .branch.deep>.branch-children{margin-left:0;padding-left:0;border-left:0}
    @media(hover:none){.post-header .children-toggle{opacity:1}}
    @media(max-width:640px){.root-branch{padding:9px 0}.root-branch+.root-branch{margin-top:10px}.branch-children:not(:empty){margin-left:5px;padding-left:12px}}
  `;
  style.textContent += `
    .signature-button{margin-left:8px!important;opacity:1!important}
    .signature-panel{margin-top:7px;padding-top:8px;border-top:1px solid var(--ld-line);font-size:.9em}
    .signature-panel .signature{margin:0;padding:0;border:0}
    .signature-panel[hidden]{display:none!important}
  `;
  function syncTheme() {
    const bodyStyle = getComputedStyle(document.body || document.documentElement);
    host.style.setProperty('--ld-font', bodyStyle.fontFamily);
    host.style.setProperty('--ld-size', bodyStyle.fontSize);
    host.style.setProperty('--ld-color', bodyStyle.color);
    const bg = bodyStyle.backgroundColor;
    const rootBg = getComputedStyle(document.documentElement).backgroundColor;
    host.style.setProperty('--ld-bg', bg === 'rgba(0, 0, 0, 0)' ? (rootBg === 'rgba(0, 0, 0, 0)' ? 'Canvas' : rootBg) : bg);
    host.style.setProperty('--ld-line', 'color-mix(in srgb, currentColor 20%, transparent)');
  }
  const launch = button('楼中楼阅读', () => openReader(session?.id || topicId())); launch.className = 'launch'; launch.hidden = true;
  shadow.append(style, launch); document.documentElement.append(host);

  function lockPage(s) {
    s.locks = [document.documentElement, document.body].filter(Boolean).map(node => ({
      node, value: node.style.getPropertyValue('overflow'), priority: node.style.getPropertyPriority('overflow'),
    }));
    s.locks.forEach(entry => entry.node.style.setProperty('overflow', 'hidden', 'important'));
  }
  function unlockPage(s) {
    for (const entry of s.locks || []) {
      if (entry.node.style.getPropertyValue('overflow') !== 'hidden') continue;
      if (entry.value) entry.node.style.setProperty('overflow', entry.value, entry.priority);
      else entry.node.style.removeProperty('overflow');
    }
    s.locks = [];
  }
  function suspendReader() {
    const s = session;
    if (!s || s.suspended) return;
    closeImage(s, false);
    s.savedScroll = s.scroller.scrollTop;
    const edge = s.scroller.getBoundingClientRect().top;
    const node = [...s.list.querySelectorAll('.post')].find(item => item.getBoundingClientRect().bottom > edge);
    s.resumeAnchor = node ? { id: Number(node.dataset.postId), offset: node.getBoundingClientRect().top - edge } : null;
    s.suspended = true; s.overlay.hidden = true;
    unlockPage(s); launch.hidden = false; launch.textContent = '继续阅读';
    // 回复期间让原生编辑器、弹窗和菜单处于最上层。
    host.style.zIndex = '100';
    launch.focus({ preventScroll: true });
  }
  function resumeReader(s) {
    if (!active(s)) return;
    host.style.zIndex = '2147483000';
    syncTheme();
    s.overlay.hidden = false; s.suspended = false; launch.hidden = true;
    lockPage(s); s.scroller.scrollTop = s.savedScroll || 0;
    s.panel.querySelector('.dismiss')?.focus({ preventScroll: true });
    const anchor = s.nodes.get(s.resumeAnchor?.id);
    if (anchor) s.scroller.scrollTop += anchor.getBoundingClientRect().top - s.scroller.getBoundingClientRect().top - s.resumeAnchor.offset;
  }
  function closeReader(keepCache = true) {
    const s = session;
    if (!s) return;
    closeImage(s, false);
    if (keepCache) saveCache(s);
    s.controller.abort(); unlockPage(s);
    s.overlay.remove(); session = null;
    launch.textContent = '楼中楼阅读'; launch.hidden = !topicId();
  }
  function openReader(id) {
    if (!id) return;
    if (session?.id === id) {
      if (session.suspended) resumeReader(session);
      return;
    }
    closeReader(); launch.hidden = true; host.style.zIndex = '2147483000';
    const overlay = el('div', 'overlay');
    let backdropPressed = false;
    overlay.addEventListener('pointerdown', event => { backdropPressed = event.target === overlay; });
    overlay.addEventListener('click', event => {
      if (event.target === overlay && backdropPressed) suspendReader();
      backdropPressed = false;
    });
    const panel = el('section', 'panel'); panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true'); panel.setAttribute('aria-label', '楼中楼阅读');
    const bar = el('div', 'bar'); const heading = el('h1', 'heading', '楼中楼');
    const actions = el('div', 'actions');
    const refresh = button('更新', () => runLoad(s)); refresh.disabled = true;
    refresh.title = '补齐楼层和新回复，保留阅读位置';
    const close = button('原帖', () => { location.assign(originalUrl(s, 0)); });
    close.title = '查看原帖，保留阅读位置';
    const dismiss = button('×', suspendReader);
    dismiss.className = 'dismiss'; dismiss.setAttribute('aria-label', '关闭预览');
    dismiss.title = '关闭预览（Esc）';
    const scroller = el('div', 'scroller'); scroller.tabIndex = 0;
    const inner = el('main', 'inner');
    const status = el('span', 'status', '载入首屏…'); status.setAttribute('role', 'status');
    const list = el('div', 'posts');
    const s = { id, backgroundRoute: backgroundRoute(), controller: new AbortController(), overlay, panel, heading, status, scroller, list, refresh,
      locks: [], suspended: false, savedScroll: 0, drafts: new Map(), sending: false, uncertain: false, posts: new Map(), nodes: new Map(), expected: new Set() };
    session = s; syncTheme(); lockPage(s);
    scroller.addEventListener('click', event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      const image = target?.matches('img') ? target : target?.closest('a')?.querySelector('.media-frame img');
      if (!image || !image.closest('.cooked') || image.matches('.emoji,.site-icon,.favicon')) return;
      event.preventDefault(); event.stopPropagation(); openImage(s, image);
    }, true);
    actions.append(refresh, close, dismiss); bar.append(heading, status, actions);
    inner.append(list); scroller.append(inner); panel.append(bar, scroller, buildEditor(s)); overlay.append(panel); shadow.append(overlay);
    dismiss.focus({ preventScroll: true });
    panel.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); suspendReader(); return; }
      if (event.key !== 'Tab') return;
      const focusable = [...panel.querySelectorAll('button:not(:disabled),textarea:not(:disabled),a[href],[tabindex="0"],summary,audio[controls],video[controls]')]
        .filter(node => node.getClientRects().length);
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && shadow.activeElement === first) { event.preventDefault(); last?.focus(); }
      if (!event.shiftKey && shadow.activeElement === last) { event.preventDefault(); first?.focus(); }
    });
    const cached = cache.get(cacheKey(id));
    if (cached && Date.now() - cached.time < 5 * 60 * 1000) {
      s.posts = new Map(cached.posts.map(post => [post.id, post]));
      s.heading.textContent = cached.title; reconcile(s);
      s.status.textContent = `${s.posts.size} 楼 · 检查更新`;
    }
    runLoad(s);
  }
  function backgroundRoute() {
    const id = topicId();
    return id ? `topic:${id}` : location.pathname + location.search;
  }
  // 捕获普通同站帖子链接，保留背景列表、URL 和浏览器历史。
  document.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!link || link.hasAttribute('download') || link.target === '_blank' || link.closest('#ns-message-inbox-root,.nsmi-overlay,.md-editor,#editor-body,[contenteditable="true"]')) return;
    let url;
    try { url = new URL(link.href, location.href); } catch { return; }
    if (url.origin !== location.origin || url.hash) return;
    const id = topicId(url.pathname);
    if (!id) return;
    event.preventDefault(); event.stopImmediatePropagation();
    openReader(id);
  }, true);
  function checkRoute() {
    const id = topicId();
    const identity = read(nativeContext().user, 'id') ?? null;
    if (accountKey !== undefined && accountKey !== identity) { cache.clear(); closeReader(false); routeKey = null; }
    accountKey = identity;
    const route = backgroundRoute();
    if (routeKey === route) return;
    routeKey = route; closeReader(); launch.hidden = !id;
    // 带 hash 的明确锚点保留原帖，避免遮挡定位目标。普通打开仍从首楼开始。
    if (id && CONFIG.autoOpen && !location.hash) openReader(id);
  }
  window.addEventListener('popstate', checkRoute);
  window.addEventListener('pageshow', checkRoute);
  // 只检查路由，不观察/扫描原站帖子 DOM；同话题的自动楼层 URL 更新不会重建视图。
  setInterval(checkRoute, 500);
  checkRoute();
})();
