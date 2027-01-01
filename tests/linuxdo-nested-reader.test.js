const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const scriptPath = path.join(__dirname, "..", "scripts", "linuxdo-auto-expand-nested.user.js");
const script = fs.readFileSync(scriptPath, "utf8");

class FakeTextNode {
  constructor(value) {
    this.nodeType = 3;
    this.nodeValue = String(value);
    this.parentElement = null;
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.childNodes.indexOf(this);
    if (idx !== -1) this.parentElement.childNodes.splice(idx, 1);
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
  remove(...tokens) {
    const s = this._set();
    tokens.forEach((t) => s.delete(t));
    this.el.className = [...s].join(" ");
  }
  toggle(token, force) {
    const s = this._set();
    const shouldAdd = force === undefined ? !s.has(token) : Boolean(force);
    if (shouldAdd) s.add(token);
    else s.delete(token);
    this.el.className = [...s].join(" ");
    return shouldAdd;
  }
  contains(token) {
    return this._set().has(token);
  }
}

class FakeAttr {
  constructor(name, value) {
    this.name = name;
    this.value = String(value);
  }
}

function decodeEntities(str) {
  return String(str)
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const VOID_TAGS = new Set(["IMG", "BR", "HR", "INPUT", "META", "LINK", "SOURCE", "AREA", "BASE", "COL", "EMBED", "PARAM", "TRACK", "WBR"]);

function parseHtmlInto(container, html) {
  container.childNodes = [];
  const stack = [container];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9:-]+)\s*>|<([a-zA-Z0-9:-]+)((?:\s+[^"'<>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>|([^<]+)/g;
  const attrRe = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = tokenRe.exec(String(html || "")))) {
    const parent = stack[stack.length - 1];
    if (match[1]) {
      const closeTag = match[1].toUpperCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === closeTag) {
          stack.length = i;
          break;
        }
      }
    } else if (match[2]) {
      const tag = match[2].toUpperCase();
      const node = new FakeElement(tag);
      const attrsRaw = match[3] || "";
      let am;
      while ((am = attrRe.exec(attrsRaw))) {
        const val = am[2] ?? am[3] ?? am[4] ?? "";
        node.setAttribute(am[1], decodeEntities(val));
      }
      parent.appendChild(node);
      if (!match[4] && !VOID_TAGS.has(tag)) {
        stack.push(node);
      }
    } else if (match[5]) {
      parent.appendChild(new FakeTextNode(decodeEntities(match[5])));
    }
  }
}

class FakeElement {
  constructor(tagName = "DIV") {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this._attrs = new Map();
    this.childNodes = [];
    this.parentElement = null;
    this.isConnected = true;
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.scrollTop = 0;
    this.tabIndex = 0;
    this.offsetWidth = 100;
    this.inert = false;
    this._top = 0;
    this._height = 40;
    this._listeners = new Map();
    this.classList = new FakeClassList(this);
    this.style = {
      _props: new Map(),
      cssText: "",
      setProperty(k, v, p = "") {
        this._props.set(k, { value: String(v), priority: String(p || "") });
      },
      getPropertyValue(k) {
        return this._props.get(k)?.value || "";
      },
      getPropertyPriority(k) {
        return this._props.get(k)?.priority || "";
      },
      removeProperty(k) {
        this._props.delete(k);
      },
    };
    const self = this;
    this.dataset = new Proxy(
      {},
      {
        get(_t, prop) {
          if (typeof prop !== "string") return undefined;
          const attr = "data-" + prop.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
          return self._attrs.has(attr) ? self._attrs.get(attr) : undefined;
        },
        set(_t, prop, val) {
          if (typeof prop === "string") {
            const attr = "data-" + prop.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
            self._attrs.set(attr, String(val));
          }
          return true;
        },
        deleteProperty(_t, prop) {
          if (typeof prop === "string") {
            const attr = "data-" + prop.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
            self._attrs.delete(attr);
          }
          return true;
        },
      }
    );
    if (this.tagName === "TEMPLATE") {
      this.content = new FakeElement("#FRAGMENT");
    }
  }

  get attributes() {
    return [...this._attrs.entries()].map(([name, value]) => new FakeAttr(name, value));
  }
  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  get nextElementSibling() {
    if (!this.parentElement) return null;
    const sibs = this.parentElement.children;
    const idx = sibs.indexOf(this);
    return idx >= 0 ? sibs[idx + 1] || null : null;
  }
  get previousElementSibling() {
    if (!this.parentElement) return null;
    const sibs = this.parentElement.children;
    const idx = sibs.indexOf(this);
    return idx > 0 ? sibs[idx - 1] : null;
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
  get src() {
    return this.getAttribute("src") || "";
  }
  set src(v) {
    this.setAttribute("src", v);
  }
  get target() {
    return this.getAttribute("target") || "";
  }
  set target(v) {
    this.setAttribute("target", v);
  }
  get rel() {
    return this.getAttribute("rel") || "";
  }
  set rel(v) {
    this.setAttribute("rel", v);
  }
  get title() {
    return this.getAttribute("title") || "";
  }
  set title(v) {
    this.setAttribute("title", v);
  }
  get alt() {
    return this.getAttribute("alt") || "";
  }
  set alt(v) {
    this.setAttribute("alt", v);
  }
  get dateTime() {
    return this.getAttribute("datetime") || "";
  }
  set dateTime(v) {
    this.setAttribute("datetime", v);
  }
  get textContent() {
    return this.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join("");
  }
  set textContent(v) {
    this.childNodes = v === "" || v === null || v === undefined ? [] : [new FakeTextNode(v)];
  }
  set innerHTML(html) {
    const host = this.tagName === "TEMPLATE" ? this.content : this;
    parseHtmlInto(host, html);
  }

  setAttribute(name, value) {
    this._attrs.set(String(name), String(value));
  }
  getAttribute(name) {
    return this._attrs.has(String(name)) ? this._attrs.get(String(name)) : null;
  }
  hasAttribute(name) {
    return this._attrs.has(String(name));
  }
  removeAttribute(name) {
    this._attrs.delete(String(name));
  }

  attachShadow() {
    this.shadowRoot = new FakeElement("#SHADOW");
    this.shadowRoot.activeElement = null;
    return this.shadowRoot;
  }

  appendChild(child) {
    if (child.tagName === "#FRAGMENT") {
      const items = [...child.childNodes];
      child.childNodes = [];
      for (const item of items) this.appendChild(item);
      return child;
    }
    if (typeof child === "string") child = new FakeTextNode(child);
    if (child.parentElement) child.remove();
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }
  append(...nodes) {
    for (const n of nodes) this.appendChild(n);
  }
  insertBefore(newNode, refNode) {
    if (!refNode) return this.appendChild(newNode);
    if (newNode.parentElement) newNode.remove();
    newNode.parentElement = this;
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) this.childNodes.push(newNode);
    else this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }
  replaceChildren(...nodes) {
    for (const c of this.childNodes) c.parentElement = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  replaceWith(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    const idx = parent.childNodes.indexOf(this);
    if (idx === -1) return;
    const normalized = nodes.map((n) => (typeof n === "string" ? new FakeTextNode(n) : n));
    for (const n of normalized) {
      if (n.parentElement) n.remove();
      n.parentElement = parent;
    }
    parent.childNodes.splice(idx, 1, ...normalized);
    this.parentElement = null;
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.childNodes.indexOf(this);
    if (idx !== -1) this.parentElement.childNodes.splice(idx, 1);
    this.parentElement = null;
  }
  focus() {
    let root = this;
    while (root.parentElement) root = root.parentElement;
    if (root.tagName === "#SHADOW") root.activeElement = this;
  }
  getBoundingClientRect() {
    return { top: this._top, bottom: this._top + this._height, height: this._height };
  }
  getClientRects() {
    return this.hidden ? [] : [{ width: 10, height: 10 }];
  }
  scrollTo(opts) {
    if (typeof opts === "object" && opts !== null && typeof opts.top === "number") {
      this.scrollTop = opts.top;
    }
  }
  addEventListener(type, fn, opts) {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push({ fn, capture });
  }
  _matchesSimple(sel) {
    if (sel === "*") return true;
    let rest = sel.trim();
    const notMatch = rest.match(/:not\(([^)]+)\)/);
    if (notMatch) {
      if (this._matchesSimple(notMatch[1])) return false;
      rest = rest.replace(notMatch[0], "");
    }
    for (const m of rest.matchAll(/\[([^\]=*^$]+)(?:([*^$]?)=["']?([^"'\]]*)["']?)?\]/g)) {
      const [, attr, op, val] = m;
      const actual = this.getAttribute(attr);
      if (actual === null) return false;
      if (val !== undefined) {
        if (!op && actual !== val) return false;
        if (op === "*" && !actual.includes(val)) return false;
        if (op === "$" && !actual.endsWith(val)) return false;
        if (op === "^" && !actual.startsWith(val)) return false;
      }
    }
    rest = rest.replace(/\[[^\]]+\]/g, "");
    const tagMatch = rest.match(/^([a-zA-Z0-9]+)/);
    if (tagMatch) {
      if (this.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[1].length);
    }
    for (const m of rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
      if (!this.classList.contains(m[1])) return false;
    }
    for (const m of rest.matchAll(/#([a-zA-Z0-9_-]+)/g)) {
      if (this.id !== m[1]) return false;
    }
    return true;
  }
  matches(selector) {
    return selector.split(",").some((part) => {
      const tokens = part.trim().split(/\s+/).filter(Boolean);
      if (!tokens.length) return false;
      if (!this._matchesSimple(tokens[tokens.length - 1])) return false;
      let cur = this.parentElement;
      for (let i = tokens.length - 2; i >= 0; i--) {
        while (cur && !cur._matchesSimple(tokens[i])) cur = cur.parentElement;
        if (!cur) return false;
        cur = cur.parentElement;
      }
      return true;
    });
  }
  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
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

function dispatchClick(target, overrides = {}) {
  const pathNodes = [];
  let cur = target;
  while (cur) {
    pathNodes.push(cur);
    cur = cur.parentElement;
  }
  const event = {
    type: "click",
    button: 0,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    stopped: false,
    target,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    },
    stopImmediatePropagation() {
      this.stopped = true;
    },
    ...overrides,
  };
  for (let i = pathNodes.length - 1; i >= 0; i--) {
    const node = pathNodes[i];
    for (const l of node._listeners?.get("click") || []) {
      if (l.capture) l.fn(event);
      if (event.stopped) return event;
    }
  }
  for (let i = 0; i < pathNodes.length; i++) {
    const node = pathNodes[i];
    for (const l of node._listeners?.get("click") || []) {
      if (!l.capture) l.fn(event);
      if (event.stopped) return event;
    }
  }
  return event;
}

function dispatchKeydown(panel, keyEvent) {
  const event = {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
    ...keyEvent,
  };
  for (const l of panel._listeners.get("keydown") || []) {
    l.fn(event);
  }
  return event;
}

async function flushMicrotasks(turns = 12) {
  for (let i = 0; i < turns; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

function createApp({
  initialUrl = "https://linux.do/",
  fetchMap = {},
  categories = [],
  currentUser = { id: 42 },
} = {}) {
  let currentHref = initialUrl;
  const fetchCalls = [];
  const docElement = new FakeElement("HTML");
  const body = new FakeElement("BODY");
  docElement.append(body);

  const preloaded = new FakeElement("DIV");
  preloaded.id = "data-preloaded";
  preloaded.dataset.preloaded = JSON.stringify({
    site: JSON.stringify({ categories }),
  });
  body.append(preloaded);

  const document = {
    documentElement: docElement,
    body,
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => docElement.querySelector(`#${id}`),
    addEventListener: () => {},
  };

  const location = {
    get href() {
      return currentHref;
    },
    get origin() {
      return new URL(currentHref).origin;
    },
    get pathname() {
      return new URL(currentHref).pathname;
    },
    get search() {
      return new URL(currentHref).search;
    },
    get hash() {
      return new URL(currentHref).hash;
    },
    assign(url) {
      currentHref = new URL(url, currentHref).href;
    },
  };

  const window = {
    addEventListener: () => {},
    Discourse: {
      __container__: {
        lookup(name) {
          if (name === "service:current-user") return currentUser;
          if (name === "service:site") return { categories };
          return null;
        },
      },
    },
  };

  const fetch = async (url) => {
    fetchCalls.push(url);
    const payload = typeof fetchMap === "function" ? fetchMap(url) : fetchMap[url];
    if (!payload) {
      return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => payload,
    };
  };

  let api = null;
  const context = {
    AbortController,
    Array,
    Boolean,
    DOMException,
    Date,
    Element: FakeElement,
    JSON,
    Map,
    Math,
    Number,
    Object,
    Promise,
    Set,
    String,
    URL,
    URLSearchParams,
    document,
    fetch,
    getComputedStyle: () => ({
      fontFamily: "sans-serif",
      fontSize: "16px",
      color: "#111",
      backgroundColor: "#fff",
    }),
    location,
    window,
    setTimeout: (fn, ms) => {
      if (ms <= 200) return setTimeout(fn, 0);
      return 1;
    },
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    __LINUXDO_READER_TEST_HOOK__: (exported) => {
      api = exported;
    },
  };
  context.globalThis = context;

  vm.createContext(context);
  vm.runInContext(script, context, { filename: scriptPath });
  return { api, fetchCalls, location, document };
}

(async () => {
  const sampleCategories = [
    { id: 4, name: "开发调优", slug: "develop", color: "0088CC" },
    { id: 14, name: "AI 分享", slug: "ai-share", color: "25AAE2", parent_category_id: 4 },
  ];

  // 1. URL 解析、用户主页链接、分类路径与标签归一化
  {
    const { api } = createApp({ categories: sampleCategories });
    assert.deepEqual(
      { ...api.parseTopicUrl("https://linux.do/t/topic/12345") },
      { id: 12345, slug: "topic", postNumber: null, href: "https://linux.do/t/topic/12345" }
    );
    assert.deepEqual(
      { ...api.parseTopicUrl("/t/some-slug/12345/18?u=alice") },
      { id: 12345, slug: "some-slug", postNumber: 18, href: "https://linux.do/t/some-slug/12345/18?u=alice" }
    );
    assert.deepEqual(
      { ...api.parseTopicUrl("/t/12345?post_number=9") },
      { id: 12345, slug: "", postNumber: 9, href: "https://linux.do/t/12345?post_number=9" }
    );
    assert.deepEqual(
      { ...api.parseTopicUrl("/t/slug/12345#post_7") },
      { id: 12345, slug: "slug", postNumber: 7, href: "https://linux.do/t/slug/12345#post_7" }
    );
    assert.equal(api.parseTopicUrl("https://example.com/t/slug/12345"), null);
    assert.equal(api.parseTopicUrl("/t/slug/12345?filter=summary"), null);
    assert.equal(api.parseTopicUrl("/t/slug/12345?username_filters=alice"), null);
    assert.equal(api.parseTopicUrl("/t/12345.json"), null);

    assert.equal(api.userProfileUrl("alice_01"), "/u/alice_01");
    assert.equal(api.userProfileUrl("  "), "");
    assert.deepEqual({ ...api.normalizeTag("linux") }, { name: "linux", href: "/tag/linux" });
    assert.deepEqual({ ...api.normalizeTag({ name: "大模型", slug: "llm" }) }, { name: "大模型", href: "/tag/llm" });

    const subCat = api.getCategoryInfo(14);
    assert.equal(subCat.name, "AI 分享");
    assert.equal(subCat.href, "/c/develop/ai-share/14");
    assert.equal(subCat.color, "#25AAE2");
  }

  // 2. 弹窗加载后：标题、分类/标签、楼主头像/昵称/@用户名/楼主徽章、回复父楼跳转、时间链接、引用块、链接分类与跨帖返回栈
  {
    const topic100 = {
      id: 100,
      slug: "first-topic",
      title: "主贴标题",
      category_id: 14,
      tags: ["tutorial", { name: "精华", slug: "featured" }],
      details: { created_by: { username: "op_alice" } },
      post_stream: {
        stream: [1001, 1002, 1003, 1004],
        posts: [
          {
            id: 1001,
            post_number: 1,
            username: "op_alice",
            display_username: "爱丽丝",
            avatar_template: "/user_avatar/linux.do/op_alice/{size}/1.png",
            created_at: "2026-12-30T10:00:00Z",
            cooked: [
              '<p><a href="#sec-intro">目录跳转</a> | <a href="/t/first-topic/100/2">看2楼</a> | <a href="/t/second-topic/200/2">去关联帖2楼</a> | <a href="/u/bob" class="mention">@bob</a> | <a href="/c/develop/4" class="hashtag-cooked">develop</a></p>',
              '<h2 id="sec-intro">简介</h2>',
              '<p><a href="https://github.com/org/repo"><img src="https://img.shields.io/badge/ci-pass.svg" width="80" height="20"></a></p>',
              '<p><a class="lightbox" href="/uploads/pic.png"><img src="/uploads/pic.png" width="400" height="300"></a></p>',
              '<aside class="onebox" data-onebox-src="https://linux.do/t/second-topic/200"><div class="onebox-body"><h3><a href="https://linux.do/t/second-topic/200">关联帖子卡片</a></h3><p>摘要内容</p></div></aside>',
              '<script>alert(1)</script><a href="javascript:alert(2)" onclick="evil()">bad</a>',
            ].join(""),
          },
          {
            id: 1002,
            post_number: 2,
            username: "bob",
            display_username: "bob",
            avatar_template: "/user_avatar/linux.do/bob/{size}/2.png",
            created_at: "2026-12-30T10:05:00Z",
            cooked: [
              '<aside class="quote" data-username="op_alice" data-post="1" data-topic="100"><div class="title"><div class="quote-controls"></div><img class="avatar" src="/user_avatar/linux.do/op_alice/48/1.png"> op_alice:</div><blockquote><p>引用楼主</p></blockquote></aside>',
              '<p>同帖按需跳转 <a href="#post_50">跳到未加载50楼</a></p>',
            ].join(""),
          },
          {
            id: 1003,
            post_number: 3,
            username: "op_alice",
            display_username: "爱丽丝",
            reply_to_post_number: 2,
            reply_to_user: { username: "bob" },
            avatar_template: "/user_avatar/linux.do/op_alice/{size}/1.png",
            created_at: "2026-12-30T10:10:00Z",
            cooked: '<aside class="quote" data-username="carol" data-post="2" data-topic="200"><div class="title"><img class="avatar" src="/user_avatar/linux.do/carol/48/3.png"><a href="https://linux.do/t/second-topic/200">跨帖标题</a></div><blockquote><p>跨帖引用</p></blockquote></aside>',
          },
        ],
      },
    };

    const topic100Post50 = {
      id: 100,
      post_stream: {
        stream: [1001, 1002, 1003, 1050],
        posts: [
          {
            id: 1050,
            post_number: 50,
            username: "dave",
            display_username: "Dave",
            created_at: "2026-12-30T12:00:00Z",
            cooked: "<p>第 50 楼内容</p>",
          },
        ],
      },
    };

    const topic200 = {
      id: 200,
      slug: "second-topic",
      title: "第二个关联帖",
      category_id: 4,
      tags: [],
      details: { created_by: { username: "carol" } },
      post_stream: {
        stream: [2001, 2002],
        posts: [
          {
            id: 2001,
            post_number: 1,
            username: "carol",
            display_username: "Carol",
            created_at: "2026-12-31T08:00:00Z",
            cooked: "<p>二号贴首楼</p>",
          },
          {
            id: 2002,
            post_number: 2,
            username: "eve",
            display_username: "Eve",
            created_at: "2026-12-31T08:10:00Z",
            cooked: "<p>二号贴二楼</p>",
          },
        ],
      },
    };

    const { api, fetchCalls } = createApp({
      categories: sampleCategories,
      fetchMap: {
        "/t/100/1.json": topic100,
        "/t/100/50.json": topic100Post50,
        "/t/200/1.json": topic200,
      },
    });

    api.openReader(100);
    await flushMicrotasks();

    const s1 = api.getSession();
    assert.equal(s1.id, 100);
    assert.equal(s1.back.hidden, true);
    assert.equal(s1.headingLink.textContent, "主贴标题");
    assert.equal(s1.headingLink.href, "/t/first-topic/100/1#post_1");
    assert.equal(s1.headingLink.target, "_blank");

    // 分类与标签均渲染为可点击新标签链接
    assert.equal(s1.meta.hidden, false);
    const metaLinks = s1.meta.querySelectorAll("a[href]");
    assert.equal(metaLinks.length, 3);
    assert.equal(metaLinks[0].href, "/c/develop/ai-share/14");
    assert.equal(metaLinks[0].target, "_blank");
    assert.equal(metaLinks[1].href, "/tag/tutorial");
    assert.equal(metaLinks[2].href, "/tag/featured");

    // 1 楼（楼主）：头像、昵称、@用户名、楼主徽章、楼层号、时间全部可点击
    const post1 = s1.list.querySelector('[data-post-number="1"]');
    assert.equal(post1.querySelector("a.avatar-link").href, "/u/op_alice");
    assert.equal(post1.querySelector("a.avatar-link").target, "_blank");
    assert.equal(post1.querySelector("a.author-link").href, "/u/op_alice");
    assert.equal(post1.querySelector("a.author-link").textContent, "爱丽丝");
    assert.equal(post1.querySelector("a.author-handle").href, "/u/op_alice");
    assert.equal(post1.querySelector("a.author-handle").textContent, "@op_alice");
    const opBadge1 = post1.querySelector("a.op-badge");
    assert.equal(opBadge1.hidden, false);
    assert.equal(opBadge1.href, "/u/op_alice");
    assert.equal(post1.querySelector("a.floor").href, "/t/first-topic/100/1#post_1");
    assert.equal(post1.querySelector("a.post-time").href, "/t/first-topic/100/1#post_1");
    assert.equal(post1.querySelector("a.post-time").target, "_blank");

    // 2 楼（非楼主）：无 @handle 重复，楼主徽章隐藏，引用块作者/头像可点击且头像不被包进 media-frame
    const post2 = s1.list.querySelector('[data-post-number="2"]');
    post2._top = 220;
    assert.equal(post2.querySelector("a.author-link").href, "/u/bob");
    assert.equal(post2.querySelector("a.author-handle"), null);
    assert.equal(post2.querySelector("a.op-badge").hidden, true);
    const quoteAuthor = post2.querySelector("aside.quote a.quote-author");
    assert.equal(quoteAuthor.href, "/u/op_alice");
    assert.equal(quoteAuthor.target, "_blank");
    assert.equal(post2.querySelector("aside.quote .media-frame"), null);
    const quoteJump = post2.querySelector("aside.quote a.quote-jump");
    assert.equal(quoteJump.dataset.ldJumpPost, "1");

    // 3 楼（楼主回复 2 楼）：楼主徽章可见，有 ↩ #2 @bob 页内跳楼按钮，且收起/展开在右侧
    const post3 = s1.list.querySelector('[data-post-number="3"]');
    assert.equal(post3.querySelector("a.op-badge").hidden, false);
    const parentBtn = post3.querySelector("button.parent-link");
    assert.ok(parentBtn);
    assert.equal(parentBtn.textContent, "↩ #2 @bob");
    const headerKids = post3.querySelector(".post-header").children;
    assert.equal(headerKids[headerKids.length - 1].className, "children-toggle");
    assert.equal(headerKids[headerKids.length - 2].className, "reply-action");

    // 点击 ↩ #2 @bob 跳转到 2 楼并高亮
    dispatchClick(parentBtn);
    assert.equal(post2.classList.contains("jump-highlight"), true);

    // 消毒检查：script、onclick、javascript: 均被清除
    assert.equal(post1.querySelector("script"), null);
    const badLinks = post1.querySelectorAll(".cooked a").filter((a) => a.textContent === "bad");
    assert.equal(badLinks.length, 1);
    assert.equal(badLinks[0].hasAttribute("href"), false);
    assert.equal(badLinks[0].hasAttribute("onclick"), false);

    // 帖内目录锚点安全转为 data-ld-anchor，点击跳到标题不跳出
    const h2 = post1.querySelector(".cooked h2");
    h2._top = 150;
    assert.equal(h2.hasAttribute("id"), false);
    assert.equal(h2.dataset.ldAnchor, "sec-intro");
    const tocLink = post1.querySelector('.cooked a[data-ld-anchor-target="sec-intro"]');
    const tocEvt = dispatchClick(tocLink);
    assert.equal(tocEvt.defaultPrevented, true);
    assert.equal(h2.classList.contains("jump-highlight"), true);

    // 带图片的 GitHub 徽章外链不被大图预览劫持
    const ghLink = post1.querySelector('.cooked a[href="https://github.com/org/repo"]');
    const ghImg = ghLink.querySelector("img");
    assert.equal(ghLink.querySelector(".media-frame"), null);
    const ghEvt = dispatchClick(ghImg);
    assert.equal(ghEvt.defaultPrevented, false);
    assert.equal(s1.imageViewer || null, null);

    // 真正的 lightbox 图片点击打开大图预览
    const lbImg = post1.querySelector(".cooked a.lightbox img");
    assert.ok(post1.querySelector(".cooked a.lightbox .media-frame"));
    const lbEvt = dispatchClick(lbImg);
    assert.equal(lbEvt.defaultPrevented, true);
    assert.ok(s1.imageViewer);
    // 关闭图片预览
    dispatchKeydown(s1.imageViewer, { key: "Escape" });
    assert.equal(s1.imageViewer, null);

    // @mention、hashtag、楼主头像点击不拦截，交由新标签打开
    const mentionLink = post1.querySelector("a.mention");
    assert.equal(mentionLink.target, "_blank");
    assert.equal(dispatchClick(mentionLink).defaultPrevented, false);
    const hashtagLink = post1.querySelector("a.hashtag-cooked");
    assert.equal(hashtagLink.classList.contains("ld-hashtag"), true);
    assert.equal(hashtagLink.target, "_blank");
    assert.equal(dispatchClick(post1.querySelector("a.avatar-link img")).defaultPrevented, false);

    // 同帖链接 Cmd/Ctrl+点击不拦截，普通点击页内跳楼
    const sameTopicLink = post1.querySelector('.cooked a[data-ld-jump-post="2"]');
    assert.equal(dispatchClick(sameTopicLink, { metaKey: true }).defaultPrevented, false);
    assert.equal(dispatchClick(sameTopicLink).defaultPrevented, true);

    // 点击未加载的 #post_50 触发按需拉取 /t/100/50.json 并自动定位高亮
    const jump50Link = post2.querySelector('.cooked a[data-ld-jump-post="50"]');
    const j50Evt = dispatchClick(jump50Link);
    assert.equal(j50Evt.defaultPrevented, true);
    await flushMicrotasks();
    assert.ok(fetchCalls.includes("/t/100/50.json"));
    const post50 = s1.list.querySelector('[data-post-number="50"]');
    assert.ok(post50);
    assert.equal(post50.classList.contains("jump-highlight"), true);

    // 点击跨帖链接（含 onebox 卡片与跨帖引用）-> 弹窗内打开 200 并定位到 2 楼，且显示返回按钮
    const crossOneboxTitle = post1.querySelector(".ld-link-card a.ld-link-title");
    assert.equal(crossOneboxTitle.dataset.ldTopicId, "200");
    const crossQuoteAvatar = post3.querySelector("aside.quote a.quote-author");
    assert.equal(crossQuoteAvatar.href, "/u/carol");
    const crossQuoteJump = post3.querySelector("aside.quote a.quote-jump");
    assert.equal(crossQuoteJump.dataset.ldTopicId, "200");
    assert.equal(crossQuoteJump.dataset.ldTopicPost, "2");

    // Cmd+点击跨帖链接不拦截
    const crossLink = post1.querySelector('.cooked a[data-ld-topic-id="200"][data-ld-topic-post="2"]');
    assert.equal(dispatchClick(crossLink, { ctrlKey: true }).defaultPrevented, false);

    // 普通点击跨帖链接 -> 弹窗打开 200，推入返回栈
    s1.scroller.scrollTop = 180;
    const crossEvt = dispatchClick(crossLink);
    assert.equal(crossEvt.defaultPrevented, true);
    await flushMicrotasks();

    const s2 = api.getSession();
    assert.equal(s2.id, 200);
    assert.equal(s2.headingLink.textContent, "第二个关联帖");
    assert.equal(s2.back.hidden, false);
    assert.equal(api.getNavStack().length, 1);
    const t200Post2 = s2.list.querySelector('[data-post-number="2"]');
    assert.equal(t200Post2.classList.contains("jump-highlight"), true);

    // 点击返回按钮（Alt+← 亦可）回到主贴 100 并隐藏返回按钮
    dispatchClick(s2.back);
    await flushMicrotasks();
    const sBack = api.getSession();
    assert.equal(sBack.id, 100);
    assert.equal(sBack.back.hidden, true);
    assert.equal(api.getNavStack().length, 0);

    // 回复编辑器标题包含可点击楼层跳回按钮与作者主页链接
    dispatchClick(sBack.list.querySelector('[data-post-number="2"] button.reply-action'));
    assert.equal(sBack.editor.hidden, false);
    assert.equal(sBack.editorLabel.querySelector("button.editor-jump").textContent, "#2");
    assert.equal(sBack.editorLabel.querySelector("a.editor-author").href, "/u/bob");
  }

  console.log("linuxdo nested reader tests passed");
})();
