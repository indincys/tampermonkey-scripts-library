const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const scriptPath = path.join(__dirname, "..", "scripts", "x-zen.user.js");
const script = fs.readFileSync(scriptPath, "utf8");

class FakeTextNode {
  constructor(value) {
    this.nodeType = 3;
    this.nodeValue = String(value);
    this.parentElement = null;
  }
}

class FakeClassList {
  constructor(el) {
    this.el = el;
  }
  _set() {
    return new Set(String(this.el.className || "").split(/\s+/).filter(Boolean));
  }
  add(...tokens) {
    const s = this._set();
    tokens.forEach((t) => s.add(t));
    this.el.className = [...s].join(" ");
  }
  contains(token) {
    return this._set().has(token);
  }
}

class FakeNode {
  constructor(tagName = "DIV", attrs = {}, textContent = "") {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map();
    this.childNodes = [];
    this.parentElement = null;
    this.isConnected = true;
    this.style = {
      _props: new Map(),
      setProperty(k, v) {
        this._props.set(k, v);
      },
      getPropertyValue(k) {
        return this._props.get(k) || "";
      },
    };
    this.listeners = new Map();
    this.classList = new FakeClassList(this);
    this.controls = false;
    this.muted = true;
    this.loop = false;
    this.isContentEditable = false;

    const self = this;
    this.dataset = new Proxy(
      {},
      {
        get(_t, prop) {
          if (typeof prop !== "string") return undefined;
          const attr = "data-" + prop.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
          return self.attributes.has(attr) ? self.attributes.get(attr) : undefined;
        },
        set(_t, prop, val) {
          if (typeof prop === "string") {
            const attr = "data-" + prop.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
            self.attributes.set(attr, String(val));
          }
          return true;
        },
        deleteProperty(_t, prop) {
          if (typeof prop === "string") {
            const attr = "data-" + prop.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
            self.attributes.delete(attr);
          }
          return true;
        },
      }
    );

    for (const [k, v] of Object.entries(attrs)) {
      this.setAttribute(k, v);
    }
    if (textContent !== "") {
      this.appendChild(new FakeTextNode(textContent));
    }
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get nextElementSibling() {
    if (!this.parentElement) return null;
    const siblings = this.parentElement.children;
    const idx = siblings.indexOf(this);
    return idx >= 0 ? siblings[idx + 1] || null : null;
  }
  get id() {
    return this.getAttribute("id") || "";
  }
  set id(v) {
    this.setAttribute("id", v);
  }
  get className() {
    return this.getAttribute("class") || "";
  }
  set className(v) {
    this.setAttribute("class", v);
  }
  get href() {
    return this.getAttribute("href") || "";
  }
  set href(v) {
    this.setAttribute("href", v);
  }
  get lastElementChild() {
    const ch = this.children;
    return ch[ch.length - 1] || null;
  }
  get textContent() {
    return this.childNodes
      .map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent))
      .join("");
  }
  set textContent(v) {
    this.childNodes = v === "" ? [] : [new FakeTextNode(v)];
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  hasAttribute(name) {
    return this.attributes.has(name);
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }

  appendChild(child) {
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }
  append(...nodes) {
    nodes.forEach((n) => this.appendChild(n));
  }
  insertBefore(newNode, refNode) {
    newNode.parentElement = this;
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) this.childNodes.push(newNode);
    else this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.childNodes.indexOf(this);
    if (idx !== -1) this.parentElement.childNodes.splice(idx, 1);
    this.parentElement = null;
    this.isConnected = false;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatch(type, event = {}) {
    for (const fn of this.listeners.get(type) || []) {
      fn(event);
    }
  }

  matches(selector) {
    const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
    return parts.some((part) => this._matchSingle(part));
  }

  _matchSingle(sel) {
    let rest = sel;
    const tagMatch = rest.match(/^([a-zA-Z0-9]+)/);
    if (tagMatch) {
      if (this.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[1].length);
    }
    for (const m of rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
      if (!this.classList.contains(m[1])) return false;
    }
    for (const m of rest.matchAll(/\[([^\]=*^$]+)(?:([*^$]?)=["']?([^"'\]]*)["']?)?\]/g)) {
      const [, attr, op, val] = m;
      const actual = this.getAttribute(attr);
      if (actual === null) return false;
      if (!op && val !== undefined) {
        if (actual !== val) return false;
      } else if (op === "*") {
        if (!actual.includes(val)) return false;
      } else if (op === "$") {
        if (!actual.endsWith(val)) return false;
      } else if (op === "^") {
        if (!actual.startsWith(val)) return false;
      }
    }
    return true;
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function loadScript(initialPath = "/home") {
  const styles = [];
  const storage = new Map();
  const menuCommands = [];
  const openedUrls = [];
  let currentPath = initialPath;

  const html = new FakeNode("HTML");
  const head = new FakeNode("HEAD");
  const body = new FakeNode("BODY");
  html.append(head, body);

  const document = {
    documentElement: html,
    head,
    body,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    addEventListener: () => {},
    querySelector: (sel) => html.querySelector(sel),
    querySelectorAll: (sel) => html.querySelectorAll(sel),
  };

  const location = {
    get pathname() {
      return currentPath;
    },
    set pathname(v) {
      currentPath = v;
    },
  };

  const history = {
    pushState(_s, _t, url) {
      if (typeof url === "string") currentPath = url.split(/[?#]/)[0];
    },
    replaceState(_s, _t, url) {
      if (typeof url === "string") currentPath = url.split(/[?#]/)[0];
    },
  };

  let api = null;
  class MutationObserver {
    constructor(cb) {
      this.cb = cb;
    }
    observe() {}
  }

  const context = {
    BigInt,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    WeakSet,
    URL,
    JSON,
    Math,
    MutationObserver,
    document,
    location,
    history,
    window: {
      addEventListener: () => {},
      open: (url) => openedUrls.push(url),
    },
    setTimeout,
    clearTimeout,
    GM_addStyle: (css) => styles.push(css),
    GM_getValue: (k, def) => (storage.has(k) ? storage.get(k) : def),
    GM_setValue: (k, v) => storage.set(k, v),
    GM_registerMenuCommand: (label, fn) => menuCommands.push({ label, fn }),
    __XZEN_TEST_HOOK__: (exported) => {
      api = exported;
    },
  };
  context.globalThis = context;

  vm.createContext(context);
  vm.runInContext(script, context, { filename: scriptPath });

  return { api, document, body, html, styles, storage, menuCommands, openedUrls, history, location };
}

// 1. Snowflake 解码与真实 2026 推文 ID 验证
{
  const { api } = loadScript();
  const date = api.dateFromSnowflake("2138457507005915411", Date.UTC(2027, 0, 1));
  assert.ok(date instanceof Date);
  assert.equal(date.getUTCFullYear(), 2026);
  assert.equal(date.getUTCMonth(), 11);
  assert.equal(date.getUTCDate(), 31);

  assert.equal(api.dateFromSnowflake("12345"), null);
  assert.equal(api.dateFromSnowflake("not-a-number"), null);
  assert.equal(api.dateFromSnowflake("9999999999999999999999"), null);
}

// 2. 路由分类与 SPA history.pushState 同步 data-xzen-route
{
  const { api, html, history } = loadScript("/home");
  assert.equal(html.dataset.xzenRoute, "feed");
  assert.equal(api.classifyRoute("/messages"), "multipane");
  assert.equal(api.classifyRoute("/messages/123-456"), "multipane");
  assert.equal(api.classifyRoute("/settings/account"), "multipane");
  assert.equal(api.classifyRoute("/search"), "search");

  history.pushState({}, "", "/messages/123");
  assert.equal(html.dataset.xzenRoute, "multipane");

  history.replaceState({}, "", "/search?q=x");
  assert.equal(html.dataset.xzenRoute, "search");
}

// 3. 推文链接解析（区分普通模式与 exact 模式）
{
  const { api } = loadScript();
  assert.deepEqual(
    { ...api.parseStatusHref("/X/status/2138457507005915411/photo/2?s=20") },
    {
      handle: "X",
      tweetId: "2138457507005915411",
      canonicalPath: "/X/status/2138457507005915411",
      quotesUrl: "https://x.com/X/status/2138457507005915411/quotes",
    }
  );
  // exact 模式拒绝 /photo/2、/analytics、/likes，避免时间戳替换误伤统计/媒体链接
  assert.equal(api.parseStatusHref("/X/status/2138457507005915411/photo/2", { exact: true }), null);
  assert.equal(api.parseStatusHref("/X/status/2138457507005915411/analytics", { exact: true }), null);
  assert.equal(api.parseStatusHref("/X/status/2138457507005915411/likes", { exact: true }), null);
  assert.ok(api.parseStatusHref("/X/status/2138457507005915411", { exact: true }));
}

// 4. 原地 Text 节点更新、保留子元素、跳过子路由、虚拟滚动复用重置、关闭无损恢复
{
  const { api } = loadScript();
  const timeLink = new FakeNode("A", {
    id: "_r_1f_-time",
    href: "/X/status/2138457507005915411",
    "data-base-ui-tooltip-trigger": "",
  });
  const innerSpan = new FakeNode("SPAN", {}, "2小时");
  timeLink.append(innerSpan);
  const origTextNode = innerSpan.childNodes[0];

  api.applyTimestampToNode(timeLink);
  // 子元素与原 TextNode 引用必须保留（绝不破坏 React Fiber）
  assert.equal(timeLink.children[0], innerSpan);
  assert.equal(innerSpan.childNodes[0], origTextNode);
  assert.notEqual(origTextNode.nodeValue, "2小时");
  assert.equal(timeLink.getAttribute("title"), "2小时");

  // 虚拟滚动复用到新推文 ID 时，重置缓存的原始文本与 title
  timeLink.setAttribute("href", "/X/status/2138458841407008848");
  origTextNode.nodeValue = "5分钟";
  api.applyTimestampToNode(timeLink);
  assert.equal(timeLink.dataset.xzenTweetId, "2138458841407008848");
  assert.equal(timeLink.dataset.xzenOrigTime, "5分钟");
  assert.equal(timeLink.getAttribute("title"), "5分钟");

  // 统计/分析子路由链接不得被误改
  const analyticsLink = new FakeNode(
    "A",
    { href: "/X/status/2138457507005915411/analytics", "data-base-ui-tooltip-trigger": "" },
    "1.2万"
  );
  api.applyTimestampToNode(analyticsLink);
  assert.equal(analyticsLink.textContent, "1.2万");

  // 关闭 absoluteTime 后无损恢复
  api.setConfig({ ...api.getConfig(), absoluteTime: false });
  api.applyTimestampToNode(timeLink);
  assert.equal(origTextNode.nodeValue, "5分钟");
  assert.equal(timeLink.dataset.xzenOrigTime, undefined);
}

// 5. 「查看引用」按钮：跳过新版/旧版嵌套引用、支持局部子树变异、仅单开窗口
{
  const { api, body, openedUrls } = loadScript();
  const article = new FakeNode("ARTICLE");

  // 旧版引用推文（div[role="link"][tabindex="0"]）放在主链接之前
  const legacyQuote = new FakeNode("DIV", { role: "link", tabindex: "0" });
  legacyQuote.append(new FakeNode("A", { href: "/Quoted/status/1800000000000000000" }));

  const mainLink = new FakeNode("A", {
    id: "_r_1f_-time",
    href: "/X/status/2138457507005915411",
  });

  const group = new FakeNode("DIV", { role: "group" });
  const c0 = new FakeNode("DIV");
  c0.append(new FakeNode("BUTTON", { "aria-label": "回复" }));
  group.append(c0, new FakeNode("DIV"), new FakeNode("DIV"), new FakeNode("DIV"), new FakeNode("DIV"));

  article.append(legacyQuote, mainLink, group);
  body.append(article);

  // 模拟局部增量变异：仅传入新挂载的 group 子节点，仍应通过 closest("article") 命中
  api.enhanceQuoteButtons(group);
  api.enhanceQuoteButtons(article); // 幂等

  const inserted = group.querySelectorAll('[data-xzen-quote-btn="1"]');
  assert.equal(inserted.length, 1);
  assert.equal(group.children[4], inserted[0]);
  const anchor = inserted[0].querySelector("a");
  assert.equal(anchor.href, "https://x.com/X/status/2138457507005915411/quotes");

  let stopped = false;
  anchor.dispatch("click", {
    stopPropagation() {
      stopped = true;
    },
  });
  assert.equal(stopped, true);
  assert.equal(openedUrls.length, 0);

  // 关闭后由 body 清理
  api.setConfig({ ...api.getConfig(), quoteButton: false });
  api.enhanceQuoteButtons(body);
  assert.equal(group.querySelectorAll('[data-xzen-quote-btn="1"]').length, 0);
}

// 6. 推文头部精简：不误伤以 @ 开头的昵称，且区分主推文 stack 与引用 inline
{
  const { api, body } = loadScript();
  const group = new FakeNode("DIV", { class: "x-middot-group" });
  const anchor = new FakeNode("DIV", {
    class: "-ms-12 -mb-5 flex",
    "data-anchor-to-hovered-child": "",
  });
  const displayWrap = new FakeNode("SPAN");
  displayWrap.append(new FakeNode("A", { href: "/atname" }, "@atname")); // 昵称故意以 @ 开头，无 tabindex="-1"
  const handleWrap = new FakeNode("SPAN");
  const handleLink = new FakeNode("A", { tabindex: "-1", href: "/atname" });
  handleLink.append(new FakeNode("SPAN", { dir: "ltr" }, "@atname"));
  handleWrap.append(handleLink);
  anchor.append(displayWrap, handleWrap);
  group.append(anchor);
  body.append(group);

  api.enhanceTweetHeader(handleWrap); // 局部子节点触发
  assert.equal(group.dataset.xzenHeader, "stack");
  assert.equal(handleWrap.dataset.xzenHandle, "1");
  assert.equal(displayWrap.dataset.xzenHandle, undefined);
}

// 7. 无损原生视频控制：跳过 GIF、不自动抢静音、不隐藏字幕/非控制覆盖层
{
  const { api } = loadScript();

  // GIF 动图不应加原生控制条
  const gifWrap = new FakeNode("DIV");
  const gifVideo = new FakeNode("VIDEO", { loop: "" });
  gifWrap.append(gifVideo);
  api.applyVideoState(gifVideo, true);
  assert.equal(gifVideo.controls, false);

  // 普通视频：开启 controls、仅标记明确控制覆盖层，保留字幕层，且不修改 muted
  const wrapper = new FakeNode("DIV");
  const video = new FakeNode("VIDEO", { disablepictureinpicture: "" });
  const ctrlOverlay = new FakeNode("DIV", { "data-press-control": "" });
  const captionLayer = new FakeNode("DIV", { class: "captions-overlay" });
  wrapper.append(video, ctrlOverlay, captionLayer);

  api.applyVideoState(video, true);
  assert.equal(video.controls, true);
  assert.equal(video.hasAttribute("disablepictureinpicture"), false);
  assert.equal(ctrlOverlay.dataset.xzenVideoOverlay, "1");
  assert.equal(captionLayer.dataset.xzenVideoOverlay, undefined);
  assert.equal(wrapper.children.length, 3);
  assert.equal(video.muted, true); // 绝不在自动播放时强行解除静音

  api.applyVideoState(video, false);
  assert.equal(video.controls, false);
  assert.equal(ctrlOverlay.dataset.xzenVideoOverlay, undefined);
}

// 8. 右侧栏白名单净化：保留搜索框与搜索页筛选器，屏蔽其他模块；多栏页面跳过
{
  const { api, body, history } = loadScript("/search");
  const layout = new FakeNode("DIV");
  const main = new FakeNode("MAIN");
  const sidebar = new FakeNode("DIV");
  const sticky = new FakeNode("DIV", { class: "sticky top-0" });

  const searchInput = new FakeNode("INPUT", { type: "search" });
  const filterPanel = new FakeNode("SECTION", { "aria-label": "搜索筛选器" });
  filterPanel.append(new FakeNode("INPUT", { type: "radio" }));

  const trendsCard = new FakeNode("SECTION", {}, "有什么新鲜事 / Grok / 赛事");
  const whoToFollow = new FakeNode("ASIDE", {}, "推荐关注");
  const footerNav = new FakeNode("NAV", { "aria-label": "页脚" }, "© 2026 X Corp.");

  sticky.append(searchInput, filterPanel, trendsCard, whoToFollow, footerNav);
  sidebar.append(sticky);
  layout.append(main, sidebar);

  const qrDock = new FakeNode("DIV", { "data-slot": "xds-dock-item" }, "扫码获取应用");
  const dmDock = new FakeNode("DIV", { "data-slot": "xds-dock-item" }, "私信");

  body.append(layout, qrDock, dmDock);

  api.cleanSidebarAndDock();
  assert.equal(sidebar.dataset.xzenRightRail, "1");
  assert.equal(searchInput.dataset.xzenSidebarHidden, undefined);
  assert.equal(filterPanel.dataset.xzenSidebarHidden, undefined);
  assert.equal(trendsCard.dataset.xzenSidebarHidden, "1");
  assert.equal(whoToFollow.dataset.xzenSidebarHidden, "1");
  assert.equal(footerNav.dataset.xzenSidebarHidden, "1");
  assert.equal(qrDock.dataset.xzenDockHidden, "1");
  assert.equal(dmDock.dataset.xzenDockHidden, undefined);

  // 切到 /messages 时，不把私信右侧对话栏标为 xzenRightRail
  const dmSidebar = new FakeNode("DIV");
  dmSidebar.append(new FakeNode("SECTION", {}, "私信列表"));
  layout.children[1].remove();
  layout.append(dmSidebar);
  history.pushState({}, "", "/messages");
  api.cleanSidebarAndDock();
  assert.equal(dmSidebar.dataset.xzenRightRail, undefined);
}

// 9. 快捷键：macOS Option+Shift+X (event.code === "KeyX", key === "˛") 且输入框内不误触发
{
  const { api } = loadScript();
  const input = new FakeNode("INPUT");
  assert.equal(api.isEditableTarget(input), true);
  assert.equal(api.isEditableTarget(new FakeNode("DIV")), false);

  let prevented = false;
  api.handleKeydown({
    altKey: true,
    shiftKey: true,
    ctrlKey: false,
    metaKey: false,
    code: "KeyX",
    key: "˛",
    target: input,
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, false); // 焦点在输入框时不拦截
}

console.log("x-zen unit tests passed");
