// ==UserScript==
// @name                X Zen
// @name:zh-CN          X Zen — 极简清爽增强
// @description         Clean, fast, resilient enhancement for modern X (x.com): distraction-free sidebar, borderless wide timeline, compact tweet headers, Snowflake absolute timestamps, non-destructive native video controls, and one-click quote tweets.
// @description:zh-CN   面向新版 X（x.com）的自建极简清爽增强脚本：净化右侧栏与 Grok、无边框宽屏时间线、精简推文头部、精确绝对时间、无损原生视频控制与一键查看引用推文。
// @version             1.0.0
// @author              indincys
// @namespace           https://github.com/indincys/tampermonkey-scripts-library
// @match               https://x.com/*
// @match               https://twitter.com/*
// @license             MIT
// @run-at              document-start
// @grant               GM_addStyle
// @grant               GM_getValue
// @grant               GM_setValue
// @grant               GM_registerMenuCommand
// @grant               window.onurlchange
// @downloadURL         https://raw.githubusercontent.com/indincys/tampermonkey-scripts-library/main/scripts/x-zen.user.js
// @updateURL           https://raw.githubusercontent.com/indincys/tampermonkey-scripts-library/main/scripts/x-zen.user.js
// ==/UserScript==

(() => {
  "use strict";

  const STORAGE_KEY = "x_zen_config_v1";
  const TWITTER_EPOCH = 1288834974657n;
  const STATUS_PATH_RE = /^\/([A-Za-z0-9_]{1,30})\/status\/(\d{15,22})(?:\/|$)/;
  const EXACT_STATUS_PATH_RE = /^\/([A-Za-z0-9_]{1,30})\/status\/(\d{15,22})$/;
  const QUOTE_BTN_ATTR = "data-xzen-quote-btn";
  const SVG_NS = "http://www.w3.org/2000/svg";
  const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

  const SEARCH_SELECTOR = [
    'form[role="search"]',
    'input[type="search"]',
    '[data-testid="SearchBox_Search_Input"]',
    'input[aria-label*="搜索"]',
    'input[aria-label*="Search"]',
  ].join(", ");

  const MULTIPANE_ROUTE_RE = /^\/(messages|settings|compose|i\/flow|i\/chat)(\/|$)/i;

  const DEFAULT_CONFIG = Object.freeze({
    borderless: true,
    wideTimeline: true,
    mainColumnWidth: 700,
    wideMediaReply: true,
    mediaReplyWidth: 550,
    hideNavScrollbar: true,
    sidebarMode: "searchOnly", // "searchOnly" | "hideAll" | "off"
    hideGrokEverywhere: true,
    compactTweetHeader: true,
    absoluteTime: true,
    timeFormat: "ymd", // "ymd" | "kaizen" | "iso"
    nativeVideoPlayer: true,
    quoteButton: true,
  });

  // ---------------------------------------------------------------------------
  // 纯逻辑工具（可被单元测试直接验证）
  // ---------------------------------------------------------------------------
  function clampInt(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
  }

  function sanitizeConfig(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const validSidebarModes = new Set(["searchOnly", "hideAll", "off"]);
    const validTimeFormats = new Set(["ymd", "kaizen", "iso"]);
    return {
      borderless:
        typeof src.borderless === "boolean" ? src.borderless : DEFAULT_CONFIG.borderless,
      wideTimeline:
        typeof src.wideTimeline === "boolean" ? src.wideTimeline : DEFAULT_CONFIG.wideTimeline,
      mainColumnWidth: clampInt(src.mainColumnWidth, 560, 1000, DEFAULT_CONFIG.mainColumnWidth),
      wideMediaReply:
        typeof src.wideMediaReply === "boolean"
          ? src.wideMediaReply
          : DEFAULT_CONFIG.wideMediaReply,
      mediaReplyWidth: clampInt(src.mediaReplyWidth, 350, 720, DEFAULT_CONFIG.mediaReplyWidth),
      hideNavScrollbar:
        typeof src.hideNavScrollbar === "boolean"
          ? src.hideNavScrollbar
          : DEFAULT_CONFIG.hideNavScrollbar,
      sidebarMode: validSidebarModes.has(src.sidebarMode)
        ? src.sidebarMode
        : DEFAULT_CONFIG.sidebarMode,
      hideGrokEverywhere:
        typeof src.hideGrokEverywhere === "boolean"
          ? src.hideGrokEverywhere
          : DEFAULT_CONFIG.hideGrokEverywhere,
      compactTweetHeader:
        typeof src.compactTweetHeader === "boolean"
          ? src.compactTweetHeader
          : DEFAULT_CONFIG.compactTweetHeader,
      absoluteTime:
        typeof src.absoluteTime === "boolean" ? src.absoluteTime : DEFAULT_CONFIG.absoluteTime,
      timeFormat: validTimeFormats.has(src.timeFormat)
        ? src.timeFormat
        : DEFAULT_CONFIG.timeFormat,
      nativeVideoPlayer:
        typeof src.nativeVideoPlayer === "boolean"
          ? src.nativeVideoPlayer
          : DEFAULT_CONFIG.nativeVideoPlayer,
      quoteButton:
        typeof src.quoteButton === "boolean" ? src.quoteButton : DEFAULT_CONFIG.quoteButton,
    };
  }

  function classifyRoute(pathname = "/") {
    const clean = typeof pathname === "string" ? pathname : "/";
    if (MULTIPANE_ROUTE_RE.test(clean)) return "multipane";
    if (/^\/search(\/|$)/i.test(clean)) return "search";
    return "feed";
  }

  function parseStatusHref(href, { exact = false } = {}) {
    if (typeof href !== "string" || !href) return null;
    let pathname = href;
    if (/^https?:\/\//i.test(href)) {
      try {
        pathname = new URL(href).pathname;
      } catch {
        return null;
      }
    } else {
      pathname = href.split(/[?#]/)[0];
    }
    const re = exact ? EXACT_STATUS_PATH_RE : STATUS_PATH_RE;
    const match = pathname.match(re);
    if (!match) return null;
    const [, handle, tweetId] = match;
    return {
      handle,
      tweetId,
      canonicalPath: `/${handle}/status/${tweetId}`,
      quotesUrl: `https://x.com/${handle}/status/${tweetId}/quotes`,
    };
  }

  function dateFromSnowflake(tweetId, nowMs = Date.now()) {
    if (typeof tweetId !== "string" || !/^\d{15,22}$/.test(tweetId)) return null;
    try {
      const ms = Number((BigInt(tweetId) >> 22n) + TWITTER_EPOCH);
      if (!Number.isFinite(ms) || ms < Number(TWITTER_EPOCH) || ms > nowMs + 86400000) {
        return null;
      }
      return new Date(ms);
    } catch {
      return null;
    }
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function formatAbsoluteDate(date, format = "ymd") {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return "";
    const yyyy = date.getFullYear();
    const yy = String(yyyy).slice(-2);
    const MM = pad2(date.getMonth() + 1);
    const dd = pad2(date.getDate());
    const HH = pad2(date.getHours());
    const mm = pad2(date.getMinutes());
    const ss = pad2(date.getSeconds());
    const week = WEEKDAYS_ZH[date.getDay()];

    if (format === "kaizen") {
      return `${HH}:${mm}:${ss} · ${MM}/${dd}/${yy}, ${week}`;
    }
    if (format === "iso") {
      return `${yyyy}-${MM}-${dd} ${HH}:${mm}:${ss}`;
    }
    return `${yyyy}-${MM}-${dd} ${HH}:${mm}:${ss} ${week}`;
  }

  function isEditableTarget(target) {
    if (!target || target.nodeType !== 1) return false;
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    return Boolean(
      target.closest?.('input, textarea, select, [contenteditable="true"], [role="textbox"]')
    );
  }

  // ---------------------------------------------------------------------------
  // 配置读写（油猴原生存储，安全隔离站点缓存）
  // ---------------------------------------------------------------------------
  function readStoredConfig() {
    try {
      if (typeof GM_getValue === "function") {
        const stored = GM_getValue(STORAGE_KEY, null);
        if (stored && typeof stored === "object") return sanitizeConfig(stored);
        if (typeof stored === "string") return sanitizeConfig(JSON.parse(stored));
      }
    } catch {
      // 忽略损坏配置，回退默认值
    }
    return sanitizeConfig(DEFAULT_CONFIG);
  }

  function writeStoredConfig(nextConfig) {
    try {
      if (typeof GM_setValue === "function") {
        GM_setValue(STORAGE_KEY, nextConfig);
      }
    } catch {
      // 忽略存储异常
    }
  }

  let config = readStoredConfig();

  // ---------------------------------------------------------------------------
  // 全局样式注入（同时兼容 2026 XDS 与旧版 React Native Web，并按路由保护多栏页面）
  // ---------------------------------------------------------------------------
  const BASE_CSS = `
    /* 1. 去掉主栏边框与推文分隔线（不污染继承变量，保留引用卡片/投票/输入框边框） */
    html[data-xzen-borderless="1"]:not([data-xzen-route="multipane"]) main,
    html[data-xzen-borderless="1"]:not([data-xzen-route="multipane"]) [data-testid="primaryColumn"] {
      border-inline-color: transparent !important;
      border-left-color: transparent !important;
      border-right-color: transparent !important;
    }
    html[data-xzen-borderless="1"]:not([data-xzen-route="multipane"]) main div[role="article"],
    html[data-xzen-borderless="1"]:not([data-xzen-route="multipane"]) main [role="tablist"],
    html[data-xzen-borderless="1"]:not([data-xzen-route="multipane"]) [data-testid="cellInnerDiv"],
    html[data-xzen-borderless="1"]:not([data-xzen-route="multipane"]) [data-testid="primaryColumn"] [role="tablist"] {
      border-bottom-color: transparent !important;
    }
    html[data-xzen-borderless="1"]:not([data-xzen-route="multipane"]) main div[role="article"] {
      border-bottom-width: 0 !important;
    }

    /* 2. 主时间线加宽（仅作用于时间线/搜索路由，排除私信/设置多栏页及旧版外层 main） */
    html[data-xzen-wide="1"]:not([data-xzen-route="multipane"]),
    html[data-xzen-wide="1"]:not([data-xzen-route="multipane"]) body,
    html[data-xzen-wide="1"]:not([data-xzen-route="multipane"]) body > div,
    html[data-xzen-wide="1"]:not([data-xzen-route="multipane"]) [class*="--x-main-column-width"] {
      --x-main-column-width: var(--xzen-main-width, 700px) !important;
      --x-timeline-max-width: var(--xzen-main-width, 700px) !important;
    }
    html[data-xzen-wide="1"]:not([data-xzen-route="multipane"]) main:not(:has([data-testid="sidebarColumn"])) {
      max-width: var(--xzen-main-width, 700px) !important;
    }
    html[data-xzen-wide="1"]:not([data-xzen-route="multipane"]) [data-testid="primaryColumn"] {
      max-width: var(--xzen-main-width, 700px) !important;
      width: 100% !important;
    }

    /* 3. 大图查看器的右侧回复栏加宽（仅作用于包含图片/视频的媒体灯箱弹窗） */
    html[data-xzen-media-reply="1"] div[role="dialog"]:has(img, video) [data-testid="primaryColumn"],
    html[data-xzen-media-reply="1"] div[aria-modal="true"]:has(img, video) [data-testid="sidebarColumn"],
    html[data-xzen-media-reply="1"] div[role="dialog"]:has(img, video) aside {
      width: min(var(--xzen-media-reply-width, 550px), 44vw) !important;
      max-width: min(var(--xzen-media-reply-width, 550px), 44vw) !important;
    }

    /* 4. 隐藏左侧导航栏滚动条 */
    html[data-xzen-nav-noscroll="1"] [data-app-frame-nav],
    html[data-xzen-nav-noscroll="1"] [data-app-frame-nav] *,
    html[data-xzen-nav-noscroll="1"] header[role="banner"],
    html[data-xzen-nav-noscroll="1"] header[role="banner"] * {
      scrollbar-width: none !important;
      -ms-overflow-style: none !important;
    }
    html[data-xzen-nav-noscroll="1"] [data-app-frame-nav]::-webkit-scrollbar,
    html[data-xzen-nav-noscroll="1"] [data-app-frame-nav] *::-webkit-scrollbar,
    html[data-xzen-nav-noscroll="1"] header[role="banner"]::-webkit-scrollbar,
    html[data-xzen-nav-noscroll="1"] header[role="banner"] *::-webkit-scrollbar {
      display: none !important;
    }

    /* 5. 右侧栏净化（多栏页面豁免；hideAll 隐藏整栏并居中主栏；searchOnly 仅保留搜索框与搜索页筛选器） */
    html[data-xzen-sidebar="hideAll"]:not([data-xzen-route="multipane"]) [data-xzen-right-rail="1"],
    html[data-xzen-sidebar="hideAll"]:not([data-xzen-route="multipane"]) [data-testid="sidebarColumn"] {
      display: none !important;
    }
    html[data-xzen-sidebar="hideAll"]:not([data-xzen-route="multipane"]) div:has(> main + [data-xzen-right-rail="1"]):not(:has(> [data-app-frame-nav])) {
      grid-template-columns: minmax(0, 1fr) !important;
    }
    html[data-xzen-sidebar="hideAll"]:not([data-xzen-route="multipane"]) main:not(:has([data-testid="sidebarColumn"])) {
      margin-inline: auto !important;
    }
    html[data-xzen-sidebar="searchOnly"]:not([data-xzen-route="multipane"]) [data-xzen-sidebar-hidden="1"],
    html[data-xzen-sidebar="searchOnly"]:not([data-xzen-route="multipane"]) [data-testid="sidebarColumn"] :is(aside, section, nav[aria-label]):not(:has(${SEARCH_SELECTOR})):not([data-xzen-search-keep="1"]),
    html[data-xzen-sidebar="searchOnly"]:not([data-xzen-route="multipane"]) [data-xzen-right-rail="1"] :is(aside, section, nav[aria-label]):not(:has(${SEARCH_SELECTOR})):not([data-xzen-search-keep="1"]) {
      display: none !important;
    }
    /* 右下角扫码下载 App 悬浮块（不影响私信栏） */
    html[data-xzen-sidebar="searchOnly"] [data-xzen-dock-hidden="1"],
    html[data-xzen-sidebar="hideAll"] [data-xzen-dock-hidden="1"] {
      display: none !important;
    }

    /* 6. 全站屏蔽 Grok 功能入口（精准匹配入口与按钮，不误伤普通账号链接） */
    html[data-xzen-no-grok="1"] a[href="/i/grok"],
    html[data-xzen-no-grok="1"] a[href^="/i/grok?"],
    html[data-xzen-no-grok="1"] [data-testid*="grok" i],
    html[data-xzen-no-grok="1"] button[aria-label="Grok"],
    html[data-xzen-no-grok="1"] button[aria-label*="Grok actions" i],
    html[data-xzen-no-grok="1"] button[aria-label*="Explain this post" i],
    html[data-xzen-no-grok="1"] button[aria-label*="解释此帖子"],
    html[data-xzen-no-grok="1"] button[aria-label*="用 Grok"] {
      display: none !important;
    }

    /* 7. 精简推文头部：隐藏 @handle 与圆点，主推文昵称与时间竖排并避免头像重叠 */
    html[data-xzen-compact-header="1"] .x-middot-group[data-xzen-header="stack"] {
      position: relative !important;
      flex-direction: column !important;
      align-items: flex-start !important;
      gap: 2px !important;
    }
    html[data-xzen-compact-header="1"] .x-middot-group[data-xzen-header="stack"] > [data-anchor-to-hovered-child] {
      margin-inline-start: 0 !important;
      margin-bottom: 0 !important;
    }
    html[data-xzen-compact-header="1"] .x-middot-group[data-xzen-header="stack"] > [data-anchor-to-hovered-child] > :first-child:has(.x-avatar) {
      position: absolute !important;
      inset-inline-start: -48px !important;
      top: 0 !important;
    }
    html[data-xzen-compact-header="1"] .x-middot-group[data-xzen-header="stack"] > :not(:first-child)::before {
      content: none !important;
      display: none !important;
    }
    html[data-xzen-compact-header="1"] [data-xzen-handle="1"],
    html[data-xzen-compact-header="1"] [data-xzen-middot="1"] {
      display: none !important;
    }
    /* 旧版 User-Name 兼容 */
    html[data-xzen-compact-header="1"] div[data-testid="User-Name"] {
      flex-direction: column !important;
      align-items: flex-start !important;
    }
    html[data-xzen-compact-header="1"] div[data-testid="User-Name"] > div:last-child {
      margin-left: 0 !important;
    }

    /* 8. 无损原生视频控制（不移除 React 节点，仅隐藏明确的控制遮罩层，保留字幕与敏感提示） */
    html[data-xzen-native-video="1"] [data-xzen-video-overlay="1"] {
      display: none !important;
    }
    html[data-xzen-native-video="1"] video[data-xzen-native-video-el="1"] {
      position: relative !important;
      z-index: 5 !important;
      pointer-events: auto !important;
    }

    /* 9. 推文底部「查看引用」按钮样式（原生主题变量自适应） */
    .xzen-quote-slot {
      display: inline-flex;
      align-items: center;
      flex: 0 0 auto;
    }
    .xzen-quote-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 34px;
      height: 34px;
      margin: -7px 0;
      border-radius: 9999px;
      color: var(--x-fg-secondary, rgb(113, 118, 123));
      text-decoration: none !important;
      transition: color 0.15s ease, background-color 0.15s ease;
      cursor: pointer;
    }
    .xzen-quote-btn:hover,
    .xzen-quote-btn:focus-visible {
      color: #d4a017 !important;
      background-color: rgba(212, 160, 23, 0.12) !important;
      outline: none;
    }
    .xzen-quote-btn svg {
      width: 18.75px;
      height: 18.75px;
      fill: currentColor;
      pointer-events: none;
    }
    .xzen-quote-btn[data-xzen-size="lg"] svg {
      width: 20px;
      height: 20px;
    }
  `;

  function injectBaseStyles() {
    if (typeof GM_addStyle === "function") {
      GM_addStyle(BASE_CSS);
      return;
    }
    const style = document.createElement("style");
    style.id = "xzen-base-style";
    style.textContent = BASE_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  function syncRootAttributes() {
    const root = document.documentElement;
    if (!root) return;
    const pathname = typeof location !== "undefined" ? location.pathname : "/";
    root.dataset.xzenRoute = classifyRoute(pathname);
    root.dataset.xzenBorderless = config.borderless ? "1" : "0";
    root.dataset.xzenWide = config.wideTimeline ? "1" : "0";
    root.dataset.xzenMediaReply = config.wideMediaReply ? "1" : "0";
    root.dataset.xzenNavNoscroll = config.hideNavScrollbar ? "1" : "0";
    root.dataset.xzenSidebar = config.sidebarMode;
    root.dataset.xzenNoGrok = config.hideGrokEverywhere ? "1" : "0";
    root.dataset.xzenCompactHeader = config.compactTweetHeader ? "1" : "0";
    root.dataset.xzenNativeVideo = config.nativeVideoPlayer ? "1" : "0";
    root.style.setProperty("--xzen-main-width", `${config.mainColumnWidth}px`);
    root.style.setProperty("--xzen-media-reply-width", `${config.mediaReplyWidth}px`);
  }

  // ---------------------------------------------------------------------------
  // 右侧边栏 & 悬浮推广块净化（白名单思路：仅保留搜索框与搜索页筛选器）
  // ---------------------------------------------------------------------------
  function isSearchBlock(el) {
    if (!el || typeof el.querySelector !== "function") return false;
    return Boolean(el.matches?.(SEARCH_SELECTOR) || el.querySelector(SEARCH_SELECTOR));
  }

  function isSearchFilterBlock(el) {
    if (!el || typeof el.querySelector !== "function") return false;
    const route = classifyRoute(typeof location !== "undefined" ? location.pathname : "/");
    if (route !== "search") return false;
    return Boolean(
      el.querySelector('input[type="radio"], [role="radiogroup"]') ||
        /搜索筛选器|Search filters/i.test(el.getAttribute?.("aria-label") || "")
    );
  }

  function findRightSidebarElement() {
    const legacy = document.querySelector('[data-testid="sidebarColumn"]');
    if (legacy) return legacy;

    const main = document.querySelector("main");
    const sibling = main?.nextElementSibling;
    if (!sibling || sibling.tagName !== "DIV") return null;
    // 排除私信对话区/弹窗等非右侧栏元素：真正的右侧栏包含搜索框、推荐卡片或页脚导航
    const looksLikeRightRail = Boolean(
      sibling.querySelector(
        `${SEARCH_SELECTOR}, section, aside, nav[aria-label], div[class*="sticky"]`
      )
    );
    if (!looksLikeRightRail) return null;
    return sibling;
  }

  function cleanSidebarAndDock() {
    const route = classifyRoute(typeof location !== "undefined" ? location.pathname : "/");
    if (route !== "multipane") {
      const sidebar = findRightSidebarElement();
      if (sidebar) {
        sidebar.dataset.xzenRightRail = "1";

        const shouldKeep = (node) => isSearchBlock(node) || isSearchFilterBlock(node);

        const candidates = sidebar.querySelectorAll("section, aside, nav[aria-label]");
        candidates.forEach((node) => {
          if (shouldKeep(node)) {
            delete node.dataset.xzenSidebarHidden;
            node.dataset.xzenSearchKeep = "1";
          } else {
            delete node.dataset.xzenSearchKeep;
            node.dataset.xzenSidebarHidden = "1";
          }
        });

        // 仅检查不属于搜索框内部的顶层 sticky 容器的直接子块
        const stickyBoxes = sidebar.querySelectorAll('div[class*="sticky"]');
        stickyBoxes.forEach((box) => {
          if (box.closest?.('form[role="search"]')) return;
          for (const child of box.children) {
            if (shouldKeep(child)) {
              delete child.dataset.xzenSidebarHidden;
              child.dataset.xzenSearchKeep = "1";
            } else {
              delete child.dataset.xzenSearchKeep;
              child.dataset.xzenSidebarHidden = "1";
            }
          }
        });
      }
    }

    // 清理右下角「扫码获取应用」等推广悬浮块（仅匹配带扫码/应用文案的 dock item，不误伤私信）
    document.querySelectorAll('[data-slot="xds-dock-item"]').forEach((dock) => {
      const label = (dock.textContent || "").trim();
      if (/扫码|获取应用|Get the app|QR/i.test(label)) {
        dock.dataset.xzenDockHidden = "1";
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 推文主链接定位（跳过新版与旧版嵌套引用推文）
  // ---------------------------------------------------------------------------
  function isInsideNestedQuote(el, outerArticle) {
    if (!el || !outerArticle) return false;
    let cur = el.parentElement;
    while (cur && cur !== outerArticle) {
      if (
        cur.classList?.contains("embedded-tweet") ||
        (cur.tagName === "ARTICLE" && cur !== outerArticle) ||
        (cur.tagName === "DIV" &&
          cur.getAttribute?.("role") === "link" &&
          cur.hasAttribute?.("tabindex"))
      ) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function findPrimaryStatusLink(article) {
    if (!article) return null;
    const links = article.querySelectorAll('a[href*="/status/"]');
    const currentPath =
      typeof location !== "undefined" ? location.pathname.replace(/\/+$/, "") : "";
    let bestTimeLink = null;
    let fallback = null;

    for (const link of links) {
      if (isInsideNestedQuote(link, article)) continue;
      const parsed = parseStatusHref(link.getAttribute("href"));
      if (!parsed) continue;

      // 详情页主推文：aria-current="page" 或与当前路径一致且精确匹配
      if (
        link.getAttribute("aria-current") === "page" ||
        (currentPath && parsed.canonicalPath === currentPath)
      ) {
        return { link, parsed, isDetailMain: true };
      }

      const isTimeLink =
        (link.id && link.id.endsWith("-time")) ||
        link.hasAttribute("data-base-ui-tooltip-trigger") ||
        Boolean(link.querySelector("time"));

      if (isTimeLink && !bestTimeLink) {
        bestTimeLink = { link, parsed, isDetailMain: false };
      }
      if (!fallback) {
        fallback = { link, parsed, isDetailMain: false };
      }
    }
    return bestTimeLink || fallback;
  }

  // ---------------------------------------------------------------------------
  // 推文头部精简（安全标记 @handle 与圆点，绝不误伤昵称、头像或时间）
  // ---------------------------------------------------------------------------
  function isSafeHandleWrapper(wrapper, group) {
    if (!wrapper || wrapper === group) return false;
    if (wrapper.querySelector?.("time, .x-avatar, img")) return false;
    const links = wrapper.querySelectorAll?.("a") || [];
    if (links.length > 1) return false;
    return true;
  }

  function enhanceTweetHeader(root) {
    const groups = new Set();
    const enclosingGroup = root.closest?.(".x-middot-group");
    if (enclosingGroup) groups.add(enclosingGroup);
    if (root.matches?.(".x-middot-group")) groups.add(root);
    root.querySelectorAll?.(".x-middot-group").forEach((g) => groups.add(g));

    groups.forEach((group) => {
      const authorAnchor = group.querySelector("[data-anchor-to-hovered-child]");
      const hasAuthorAnchor = Boolean(authorAnchor || group.querySelector('[id$="-author"]'));
      if (!hasAuthorAnchor) return;

      const isEmbedded = Boolean(group.closest?.(".embedded-tweet"));
      const hasHangingAvatar = Boolean(
        authorAnchor &&
          (authorAnchor.className?.includes("-ms-12") || authorAnchor.className?.includes("-mb-5"))
      );
      group.dataset.xzenHeader = !isEmbedded && hasHangingAvatar ? "stack" : "inline";

      // 优先匹配明确的句柄链接（tabindex="-1" 且文本以 @ 开头），避免误伤以 @ 开头的昵称
      const handleLinks = group.querySelectorAll('a[tabindex="-1"]');
      handleLinks.forEach((link) => {
        const text = (link.textContent || "").trim();
        if (!/^@[A-Za-z0-9_]{1,30}$/.test(text)) return;
        const candidate = link.parentElement;
        if (isSafeHandleWrapper(candidate, group)) {
          candidate.dataset.xzenHandle = "1";
        } else {
          link.dataset.xzenHandle = "1";
        }
      });

      // 引用推文中 @handle 可能是纯 span[dir="ltr"]（无 tabindex="-1" 链接），仅匹配作者块第二个槽
      if (isEmbedded) {
        const spans = group.querySelectorAll('span[dir="ltr"]');
        spans.forEach((span) => {
          if (span.children.length > 0) return;
          const text = (span.textContent || "").trim();
          if (/^@[A-Za-z0-9_]{1,30}$/.test(text)) {
            const candidate = span.parentElement;
            if (isSafeHandleWrapper(candidate, group)) {
              candidate.dataset.xzenHandle = "1";
            } else {
              span.dataset.xzenHandle = "1";
            }
          }
        });
      }
    });

    // 旧版 React Native Web: div[data-testid="User-Name"]
    const legacyHeaders = new Set();
    const enclosingLegacy = root.closest?.('div[data-testid="User-Name"]');
    if (enclosingLegacy) legacyHeaders.add(enclosingLegacy);
    if (root.matches?.('div[data-testid="User-Name"]')) legacyHeaders.add(root);
    root.querySelectorAll?.('div[data-testid="User-Name"]').forEach((h) => legacyHeaders.add(h));

    legacyHeaders.forEach((header) => {
      // 只在第二个主子块（句柄+时间区）内查找，彻底避免误伤首子块中的用户昵称
      const secondBlock = header.children[1] || header;
      const spans = secondBlock.querySelectorAll("span");
      for (const span of spans) {
        const text = (span.textContent || "").trim();
        if (span.children.length === 0 && /^@[A-Za-z0-9_]{1,30}$/.test(text)) {
          const link = span.closest("a");
          const candidate = link?.parentElement;
          if (isSafeHandleWrapper(candidate, header)) {
            candidate.dataset.xzenHandle = "1";
          } else if (link && isSafeHandleWrapper(link, header)) {
            link.dataset.xzenHandle = "1";
          } else {
            span.dataset.xzenHandle = "1";
          }
        } else if (span.children.length === 0 && text === "·") {
          span.dataset.xzenMiddot = "1";
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 相对时间 -> 绝对时间（原地改写 Text 节点，绝不破坏 React Fiber 与子结构）
  // ---------------------------------------------------------------------------
  function findLeafTextNode(el) {
    if (!el || !el.childNodes) return null;
    for (let i = el.childNodes.length - 1; i >= 0; i -= 1) {
      const child = el.childNodes[i];
      if (child.nodeType === 3 && child.nodeValue && child.nodeValue.trim()) {
        return child;
      }
      if (child.nodeType === 1) {
        const nested = findLeafTextNode(child);
        if (nested) return nested;
      }
    }
    return null;
  }

  function setNodeTextSafely(el, value) {
    const leaf = findLeafTextNode(el);
    if (leaf) {
      if (leaf.nodeValue !== value) {
        leaf.nodeValue = value;
      }
      return;
    }
    if (el.textContent !== value) {
      el.textContent = value;
    }
  }

  function resolveTimestampTarget(node) {
    // 旧版 <time datetime="...">
    if (node.tagName === "TIME") {
      const parentLink = node.closest?.('a[href*="/status/"]');
      const parsed = parentLink && parseStatusHref(parentLink.getAttribute("href"));
      const iso = node.getAttribute("datetime");
      if (iso) {
        const d = new Date(iso);
        if (!Number.isNaN(d.getTime())) {
          return { date: d, key: parsed?.tweetId || iso };
        }
      }
      if (parsed) {
        const d = dateFromSnowflake(parsed.tweetId);
        if (d) return { date: d, key: parsed.tweetId };
      }
      return null;
    }

    // 2026 XDS: 仅匹配精确的 /<handle>/status/<tweetId> 链接（拒绝 /photo/1、/analytics、/likes 等子路由）
    if (node.tagName === "A") {
      const parsed = parseStatusHref(node.getAttribute("href"), { exact: true });
      if (!parsed) return null;
      if (/浏览|Views?/i.test(node.textContent || "")) return null;
      const d = dateFromSnowflake(parsed.tweetId);
      return d ? { date: d, key: parsed.tweetId } : null;
    }

    return null;
  }

  function applyTimestampToNode(node) {
    if (!node) return;
    if (!config.absoluteTime) {
      if (node.dataset.xzenOrigTime !== undefined) {
        setNodeTextSafely(node, node.dataset.xzenOrigTime);
        delete node.dataset.xzenOrigTime;
        delete node.dataset.xzenTimeFmt;
        delete node.dataset.xzenTweetId;
      }
      return;
    }

    const resolved = resolveTimestampTarget(node);
    if (!resolved) return;

    const formatted = formatAbsoluteDate(resolved.date, config.timeFormat);
    if (!formatted) return;

    // 虚拟滚动复用同一节点显示了新推文时，重置缓存的原始相对时间与悬停提示
    if (node.dataset.xzenTweetId && node.dataset.xzenTweetId !== resolved.key) {
      delete node.dataset.xzenOrigTime;
      delete node.dataset.xzenTimeFmt;
    }

    if (node.dataset.xzenOrigTime === undefined) {
      const orig = (node.textContent || "").trim();
      node.dataset.xzenOrigTime = orig;
      node.dataset.xzenTweetId = resolved.key;
      if (orig) {
        node.setAttribute("title", orig);
      }
    }

    if (node.dataset.xzenTimeFmt !== config.timeFormat || node.textContent !== formatted) {
      setNodeTextSafely(node, formatted);
      node.dataset.xzenTimeFmt = config.timeFormat;
    }
  }

  function enhanceTimestamps(root) {
    const selector = [
      "time[datetime]",
      'a[id$="-time"][href*="/status/"]',
      'a[data-base-ui-tooltip-trigger][href*="/status/"]',
    ].join(", ");

    const targets = new Set();
    if (root.matches?.(selector)) targets.add(root);
    root.querySelectorAll?.(selector).forEach((el) => targets.add(el));

    targets.forEach((node) => {
      // 如果 <a> 内部包含 <time>，交给 <time> 本身处理
      if (node.tagName === "A" && node.querySelector("time")) return;
      applyTimestampToNode(node);
    });
  }

  // ---------------------------------------------------------------------------
  // 无损原生视频控制（跳过 GIF、保留字幕/敏感遮罩、绝不强抢静音自动播放）
  // ---------------------------------------------------------------------------
  function isGifVideo(video) {
    if (!video) return false;
    if (video.hasAttribute("loop") || video.loop) return true;
    const group = video.closest?.('[role="group"], [data-testid="videoPlayer"]');
    if (group) {
      const aria = group.getAttribute?.("aria-label") || "";
      if (/\bGIF\b/i.test(aria)) return true;
    }
    return false;
  }

  function isKnownVideoControlOverlay(el) {
    if (!el || el.tagName === "VIDEO") return false;
    if (
      el.hasAttribute?.("data-press-control") ||
      el.getAttribute?.("data-slot") === "xds-context-menu-trigger"
    ) {
      return true;
    }
    // 旧版 React Native Web 播放器覆盖控制层（含播放/暂停或进度条控件，不含敏感提示遮罩）
    const hasControlButton = Boolean(
      el.querySelector?.(
        'button[aria-label*="播放"], button[aria-label*="Play"], [role="slider"], [data-testid="playButton"]'
      )
    );
    return hasControlButton;
  }

  function applyVideoState(video, enableNative) {
    if (!video || video.tagName !== "VIDEO") return;
    if (isGifVideo(video)) return;
    const wrapper = video.parentElement;

    if (enableNative) {
      video.dataset.xzenNativeVideoEl = "1";
      if (!video.controls) video.controls = true;
      if (video.hasAttribute("disablepictureinpicture")) {
        video.removeAttribute("disablepictureinpicture");
      }

      if (wrapper) {
        for (const sibling of wrapper.children) {
          if (sibling !== video && isKnownVideoControlOverlay(sibling)) {
            sibling.dataset.xzenVideoOverlay = "1";
          }
        }
      }
    } else {
      delete video.dataset.xzenNativeVideoEl;
      video.controls = false;
      if (wrapper) {
        for (const sibling of wrapper.children) {
          delete sibling.dataset.xzenVideoOverlay;
        }
      }
    }
  }

  function enhanceVideos(root) {
    const videos = new Set();
    if (root.tagName === "VIDEO") videos.add(root);
    root.querySelectorAll?.("video").forEach((v) => videos.add(v));
    videos.forEach((video) => applyVideoState(video, config.nativeVideoPlayer));
  }

  // ---------------------------------------------------------------------------
  // 推文底部「查看引用」快捷按钮（无双窗口 Bug，精准提取主推文 ID）
  // ---------------------------------------------------------------------------
  function buildQuoteIconSvg() {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");

    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute(
      "d",
      "M4.5 4h15A2.5 2.5 0 0 1 22 6.5v10A2.5 2.5 0 0 1 19.5 19H9.8l-4.55 3.41A.75.75 0 0 1 4 21.8V19h-.5A1.5 1.5 0 0 1 2 17.5v-11A2.5 2.5 0 0 1 4.5 4Zm0 1.8a.7.7 0 0 0-.7.7v10.7h1.95v2.95L9.2 17.2h10.3a.7.7 0 0 0 .7-.7v-10a.7.7 0 0 0-.7-.7h-15ZM7.75 9.2h3.4v3.1c0 1.5-.85 2.65-2.55 3.15l-.45-1.15c.95-.32 1.45-.9 1.55-1.75H7.75V9.2Zm5.5 0h3.4v3.1c0 1.5-.85 2.65-2.55 3.15l-.45-1.15c.95-.32 1.45-.9 1.55-1.75h-1.95V9.2Z"
    );
    svg.appendChild(path);
    return svg;
  }

  function createQuoteButtonSlot(quotesUrl, isDetailMain) {
    const slot = document.createElement("div");
    slot.className = "xzen-quote-slot";
    slot.setAttribute(QUOTE_BTN_ATTR, "1");

    const anchor = document.createElement("a");
    anchor.className = "xzen-quote-btn";
    anchor.href = quotesUrl;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.title = "查看引用推文";
    anchor.setAttribute("aria-label", "查看引用推文");
    if (isDetailMain) {
      anchor.dataset.xzenSize = "lg";
    }
    anchor.addEventListener("click", (event) => {
      event.stopPropagation();
    });

    anchor.appendChild(buildQuoteIconSvg());
    slot.appendChild(anchor);
    return slot;
  }

  function isTweetActionBar(group) {
    if (!group || group.getAttribute("role") !== "group") return false;
    if (group.children.length < 3) return false;
    return Boolean(
      group.querySelector(
        '[data-engagement-action], [data-testid="reply"], [data-testid="retweet"], [data-testid="like"], button[aria-label*="回复"], button[aria-label*="Reply"], button[aria-label*="点赞"], button[aria-label*="Like"]'
      )
    );
  }

  function enhanceQuoteButtons(root) {
    if (!config.quoteButton) {
      if (root === document.body) {
        document.querySelectorAll(`[${QUOTE_BTN_ATTR}="1"]`).forEach((el) => el.remove());
      }
      return;
    }

    const articles = new Set();
    const enclosingArticle = root.closest?.("article");
    if (enclosingArticle) articles.add(enclosingArticle);
    if (root.tagName === "ARTICLE") articles.add(root);
    root.querySelectorAll?.("article").forEach((a) => articles.add(a));

    articles.forEach((article) => {
      if (article.closest?.(".embedded-tweet")) return;

      const statusInfo = findPrimaryStatusLink(article);
      if (!statusInfo) return;

      const groups = article.querySelectorAll('div[role="group"]');
      let actionBar = null;
      for (const group of groups) {
        if (isInsideNestedQuote(group, article)) continue;
        if (isTweetActionBar(group)) {
          actionBar = group;
        }
      }
      if (!actionBar) return;

      const existing = actionBar.querySelector(`[${QUOTE_BTN_ATTR}="1"]`);
      if (existing) {
        const link = existing.querySelector("a");
        if (link && link.href !== statusInfo.parsed.quotesUrl) {
          link.href = statusInfo.parsed.quotesUrl;
        }
        return;
      }

      const slot = createQuoteButtonSlot(statusInfo.parsed.quotesUrl, statusInfo.isDetailMain);
      const lastChild = actionBar.lastElementChild;
      if (lastChild) {
        actionBar.insertBefore(slot, lastChild);
      } else {
        actionBar.appendChild(slot);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 统一增量调度中心（单 Observer + requestAnimationFrame 合帧，零轮询）
  // ---------------------------------------------------------------------------
  const pendingRoots = new Set();
  let rafId = 0;

  function processRoot(root) {
    if (!root || !root.isConnected) return;
    enhanceTweetHeader(root);
    enhanceTimestamps(root);
    enhanceVideos(root);
    enhanceQuoteButtons(root);
  }

  function flushPending() {
    rafId = 0;
    const roots = Array.from(pendingRoots);
    pendingRoots.clear();

    if (roots.includes(document.body)) {
      syncRootAttributes();
      cleanSidebarAndDock();
      processRoot(document.body);
      return;
    }

    let needSidebarCheck = false;
    for (const root of roots) {
      if (!root.isConnected) continue;
      if (
        root.matches?.('[data-testid="sidebarColumn"], [data-slot="xds-dock-item"], main') ||
        root.closest?.('[data-testid="sidebarColumn"], [data-xzen-right-rail="1"]') ||
        root.querySelector?.('[data-testid="sidebarColumn"], [data-slot="xds-dock-item"], main')
      ) {
        needSidebarCheck = true;
      }
      processRoot(root);
    }
    if (needSidebarCheck) {
      cleanSidebarAndDock();
    }
  }

  function scheduleScan(root = document.body) {
    if (!root) return;
    pendingRoots.add(root);
    if (!rafId) {
      const scheduleFrame =
        typeof requestAnimationFrame === "function"
          ? requestAnimationFrame
          : (cb) => setTimeout(cb, 16);
      rafId = scheduleFrame(flushPending);
    }
  }

  function applyAllChanges() {
    syncRootAttributes();
    if (document.body) {
      cleanSidebarAndDock();
      processRoot(document.body);
    }
  }

  function handleRouteChange() {
    syncRootAttributes();
    scheduleScan(document.body);
  }

  // ---------------------------------------------------------------------------
  // 现代化 Shadow DOM + <dialog> 设置面板（零样式污染，实时生效，主题自适应）
  // ---------------------------------------------------------------------------
  let activeDialog = null;

  function detectPageTheme() {
    const attrTheme = document.documentElement?.getAttribute("data-theme");
    if (attrTheme === "light" || attrTheme === "dark" || attrTheme === "dim") {
      return attrTheme;
    }
    try {
      const scheme = getComputedStyle(document.documentElement).colorScheme;
      if (scheme?.includes("dark")) return "dark";
      if (scheme?.includes("light")) return "light";
      const bg = getComputedStyle(document.body).backgroundColor;
      const m = bg.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        return lum < 128 ? "dark" : "light";
      }
    } catch {
      // 回退系统配色
    }
    return "";
  }

  function openSettingsDialog() {
    if (activeDialog?.open) return;

    const host = document.createElement("div");
    host.id = "xzen-settings-host";
    const shadow = host.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        all: initial;
      }
      dialog {
        position: fixed;
        inset: 0;
        margin: auto;
        padding: 0;
        width: min(440px, 92vw);
        max-height: 86vh;
        overflow: hidden;
        border: 1px solid rgba(128, 128, 128, 0.28);
        border-radius: 16px;
        background: #ffffff;
        color: #0f1419;
        color-scheme: light;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.25);
        font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      @media (prefers-color-scheme: dark) {
        dialog {
          background: #16181c;
          color: #e7e9ea;
          color-scheme: dark;
          border-color: rgba(255, 255, 255, 0.14);
        }
      }
      dialog[data-theme="dark"],
      dialog[data-theme="dim"] {
        background: #16181c;
        color: #e7e9ea;
        color-scheme: dark;
        border-color: rgba(255, 255, 255, 0.14);
      }
      dialog[data-theme="light"] {
        background: #ffffff;
        color: #0f1419;
        color-scheme: light;
      }
      dialog::backdrop {
        background: rgba(0, 0, 0, 0.5);
        backdrop-filter: blur(2px);
      }
      .panel {
        max-height: 86vh;
        overflow-y: auto;
        padding: 20px 22px;
        box-sizing: border-box;
      }
      header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
        margin-bottom: 14px;
      }
      h2 {
        margin: 0;
        font-size: 18px;
        font-weight: 700;
      }
      .subtitle {
        font-size: 12px;
        opacity: 0.68;
        margin: 2px 0 0;
      }
      .close-icon {
        flex-shrink: 0;
        width: 30px;
        height: 30px;
        border: none;
        border-radius: 9999px;
        background: transparent;
        color: inherit;
        font-size: 18px;
        line-height: 1;
        cursor: pointer;
      }
      .close-icon:hover {
        background: rgba(128, 128, 128, 0.18);
      }
      .section {
        margin-top: 14px;
        padding-top: 12px;
        border-top: 1px solid rgba(128, 128, 128, 0.2);
      }
      .section-title {
        font-size: 12px;
        font-weight: 700;
        letter-spacing: 0.04em;
        opacity: 0.65;
        margin: 0 0 8px;
      }
      .row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 6px 0;
      }
      .row label {
        flex: 1;
        cursor: pointer;
        user-select: none;
      }
      .row small {
        display: block;
        font-size: 12px;
        opacity: 0.65;
      }
      input[type="checkbox"] {
        width: 18px;
        height: 18px;
        accent-color: #1d9bf0;
        cursor: pointer;
      }
      select,
      input[type="number"] {
        font: inherit;
        padding: 4px 8px;
        border-radius: 8px;
        border: 1px solid rgba(128, 128, 128, 0.35);
        background: transparent;
        color: inherit;
      }
      select option {
        background: #ffffff;
        color: #0f1419;
      }
      dialog[data-theme="dark"] select option,
      dialog[data-theme="dim"] select option {
        background: #16181c;
        color: #e7e9ea;
      }
      input[type="number"] {
        width: 78px;
        text-align: right;
      }
      footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-top: 18px;
        padding-top: 12px;
        border-top: 1px solid rgba(128, 128, 128, 0.2);
      }
      .btn {
        font: inherit;
        font-weight: 600;
        padding: 6px 14px;
        border-radius: 9999px;
        border: 1px solid rgba(128, 128, 128, 0.35);
        background: transparent;
        color: inherit;
        cursor: pointer;
      }
      .btn-primary {
        border-color: #1d9bf0;
        background: #1d9bf0;
        color: #ffffff;
      }
      .btn:hover {
        opacity: 0.9;
      }
    `;

    const dialog = document.createElement("dialog");
    const detectedTheme = detectPageTheme();
    if (detectedTheme) dialog.setAttribute("data-theme", detectedTheme);

    const panel = document.createElement("div");
    panel.className = "panel";

    const header = document.createElement("header");
    const titleWrap = document.createElement("div");
    const title = document.createElement("h2");
    title.id = "xzen-dialog-title";
    title.textContent = "X Zen 设置";
    dialog.setAttribute("aria-labelledby", title.id);
    const sub = document.createElement("p");
    sub.className = "subtitle";
    sub.textContent = "所有修改即时生效，无需刷新（快捷键 Alt+Shift+X）";
    titleWrap.append(title, sub);

    const closeIcon = document.createElement("button");
    closeIcon.type = "button";
    closeIcon.className = "close-icon";
    closeIcon.setAttribute("aria-label", "关闭设置");
    closeIcon.textContent = "×";
    closeIcon.addEventListener("click", () => dialog.close());

    header.append(titleWrap, closeIcon);
    panel.append(header);

    const refreshers = [];

    function createSection(name) {
      const sec = document.createElement("div");
      sec.className = "section";
      const h = document.createElement("div");
      h.className = "section-title";
      h.textContent = name;
      sec.append(h);
      panel.append(sec);
      return sec;
    }

    function addToggle(parent, key, text, hint) {
      const row = document.createElement("div");
      row.className = "row";
      const id = `xzen-field-${key}`;
      const label = document.createElement("label");
      label.setAttribute("for", id);
      label.textContent = text;
      if (hint) {
        const small = document.createElement("small");
        small.textContent = hint;
        label.append(small);
      }
      const input = document.createElement("input");
      input.type = "checkbox";
      input.id = id;
      input.checked = Boolean(config[key]);
      input.addEventListener("change", () => {
        config = sanitizeConfig({ ...config, [key]: input.checked });
        writeStoredConfig(config);
        applyAllChanges();
      });
      refreshers.push(() => {
        input.checked = Boolean(config[key]);
      });
      row.append(label, input);
      parent.append(row);
      return input;
    }

    function addSelect(parent, key, text, options) {
      const row = document.createElement("div");
      row.className = "row";
      const id = `xzen-field-${key}`;
      const label = document.createElement("label");
      label.setAttribute("for", id);
      label.textContent = text;
      const select = document.createElement("select");
      select.id = id;
      for (const [val, labelText] of options) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = labelText;
        select.append(opt);
      }
      select.value = config[key];
      select.addEventListener("change", () => {
        config = sanitizeConfig({ ...config, [key]: select.value });
        writeStoredConfig(config);
        applyAllChanges();
      });
      refreshers.push(() => {
        select.value = config[key];
      });
      row.append(label, select);
      parent.append(row);
      return select;
    }

    function addNumber(parent, key, text, min, max, step) {
      const row = document.createElement("div");
      row.className = "row";
      const id = `xzen-field-${key}`;
      const label = document.createElement("label");
      label.setAttribute("for", id);
      label.textContent = text;
      const input = document.createElement("input");
      input.type = "number";
      input.id = id;
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.value = String(config[key]);
      input.addEventListener("change", () => {
        config = sanitizeConfig({ ...config, [key]: input.value });
        input.value = String(config[key]);
        writeStoredConfig(config);
        applyAllChanges();
      });
      refreshers.push(() => {
        input.value = String(config[key]);
      });
      row.append(label, input);
      parent.append(row);
      return input;
    }

    const secSidebar = createSection("右侧栏与净化");
    addSelect(secSidebar, "sidebarMode", "右侧边栏显示模式", [
      ["searchOnly", "仅保留搜索框（屏蔽推荐/新鲜事/赛事/Grok）"],
      ["hideAll", "彻底隐藏整个右侧边栏"],
      ["off", "保持原样"],
    ]);
    addToggle(
      secSidebar,
      "hideGrokEverywhere",
      "屏蔽全站 Grok 入口",
      "隐藏侧栏与推文中的 Grok 图标与按钮"
    );

    const secLayout = createSection("布局与视觉");
    addToggle(secLayout, "borderless", "去除主栏边框与推文分隔线");
    addToggle(secLayout, "wideTimeline", "加宽主时间线");
    addNumber(secLayout, "mainColumnWidth", "主时间线宽度（像素）", 560, 1000, 20);
    addToggle(secLayout, "wideMediaReply", "查看大图时加宽右侧回复栏");
    addNumber(secLayout, "mediaReplyWidth", "大图回复栏宽度（像素）", 350, 720, 20);
    addToggle(secLayout, "hideNavScrollbar", "隐藏左侧导航栏滚动条");

    const secTweet = createSection("推文与媒体增强");
    addToggle(
      secTweet,
      "compactTweetHeader",
      "精简推文头部",
      "隐藏 @用户名与分隔圆点，昵称与时间竖排"
    );
    addToggle(
      secTweet,
      "absoluteTime",
      "相对时间改绝对时间",
      "基于推文编号精确解码至秒，悬停保留原提示"
    );
    addSelect(secTweet, "timeFormat", "绝对时间格式", [
      ["ymd", "2026-12-31 10:09:18 周四"],
      ["kaizen", "10:09:18 · 12/31/26, 周四"],
      ["iso", "2026-12-31 10:09:18"],
    ]);
    addToggle(
      secTweet,
      "nativeVideoPlayer",
      "启用浏览器原生视频控制",
      "解锁画中画与原生进度条，无损保留页面状态"
    );
    addToggle(
      secTweet,
      "quoteButton",
      "推文底部添加「查看引用」按钮",
      "新标签页一键直达当前推文的引用列表"
    );

    const footer = document.createElement("footer");
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "btn";
    resetBtn.textContent = "恢复默认";
    resetBtn.addEventListener("click", () => {
      config = sanitizeConfig(DEFAULT_CONFIG);
      writeStoredConfig(config);
      applyAllChanges();
      refreshers.forEach((fn) => fn());
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn btn-primary";
    closeBtn.textContent = "完成";
    closeBtn.addEventListener("click", () => dialog.close());

    footer.append(resetBtn, closeBtn);
    panel.append(footer);
    dialog.append(panel);

    dialog.addEventListener(
      "close",
      () => {
        host.remove();
        if (activeDialog === dialog) activeDialog = null;
      },
      { once: true }
    );
    // dialog 本身 padding 为 0，只有点击真正遮罩背景时 event.target 才等于 dialog
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });

    shadow.append(style, dialog);
    document.documentElement.append(host);
    activeDialog = dialog;
    dialog.showModal();
  }

  // ---------------------------------------------------------------------------
  // 启动入口（document-start 即刻注入样式防闪烁，DOM 就绪后挂单监听器）
  // ---------------------------------------------------------------------------
  function hookSpaNavigation() {
    if (typeof history === "undefined") return;
    for (const method of ["pushState", "replaceState"]) {
      const orig = history[method];
      if (typeof orig !== "function") continue;
      history[method] = function patchedHistory(...args) {
        const result = orig.apply(this, args);
        handleRouteChange();
        return result;
      };
    }
  }

  function startObserver() {
    if (!document.body) return;
    applyAllChanges();

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type !== "childList" || mutation.addedNodes.length === 0) continue;
        for (const node of mutation.addedNodes) {
          if (node.nodeType === 1) {
            scheduleScan(node);
          }
        }
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });
  }

  function handleKeydown(event) {
    if (
      event.altKey &&
      event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      (event.code === "KeyX" || (typeof event.key === "string" && event.key.toLowerCase() === "x"))
    ) {
      if (!activeDialog?.open && isEditableTarget(event.target)) return;
      event.preventDefault();
      if (activeDialog?.open) activeDialog.close();
      else openSettingsDialog();
    }
  }

  function bootstrap() {
    injectBaseStyles();
    syncRootAttributes();

    if (typeof GM_registerMenuCommand === "function") {
      GM_registerMenuCommand("X Zen 设置…", openSettingsDialog);
    }

    document.addEventListener("keydown", handleKeydown);
    window.addEventListener("urlchange", handleRouteChange);
    window.addEventListener("popstate", handleRouteChange);
    hookSpaNavigation();

    if (document.body) {
      startObserver();
    } else {
      document.addEventListener("DOMContentLoaded", startObserver, { once: true });
    }
  }

  // 供本地自动化单测注入钩子（普通浏览器环境下无任何副作用）
  if (typeof globalThis !== "undefined" && globalThis.__XZEN_TEST_HOOK__) {
    globalThis.__XZEN_TEST_HOOK__({
      DEFAULT_CONFIG,
      sanitizeConfig,
      classifyRoute,
      parseStatusHref,
      dateFromSnowflake,
      formatAbsoluteDate,
      isSearchBlock,
      isGifVideo,
      isEditableTarget,
      applyTimestampToNode,
      enhanceQuoteButtons,
      enhanceTweetHeader,
      applyVideoState,
      cleanSidebarAndDock,
      handleKeydown,
      getConfig: () => config,
      setConfig: (next) => {
        config = sanitizeConfig(next);
        syncRootAttributes();
      },
    });
  }

  bootstrap();
})();
