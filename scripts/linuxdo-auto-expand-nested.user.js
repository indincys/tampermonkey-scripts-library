// ==UserScript==
// @name         LINUX DO Auto Expand Nested Replies
// @name:zh-CN   LINUX DO 自动展开楼中楼
// @namespace    https://linux.do/
// @version      6.3.0
// @description  A stable, deduplicated nested topic reader, independent of the native virtual post stream.
// @description:zh-CN 列表直接预览、网站默认主题、父子分组、窗内回复与可点链接跳转，不改变背景页面。
// @author       kestrel-lab
// @match        https://linux.do/*
// @run-at       document-end
// @grant        none
// @license      MIT
// @downloadURL  https://raw.githubusercontent.com/indincys/tampermonkey-scripts-library/main/scripts/linuxdo-auto-expand-nested.user.js
// @updateURL    https://raw.githubusercontent.com/indincys/tampermonkey-scripts-library/main/scripts/linuxdo-auto-expand-nested.user.js
// ==/UserScript==

(() => {
  'use strict';
  const CONFIG = {
    autoOpen: true,             // 直接进入帖子时是否自动预览；列表点击仍可预览
    chunkSize: 20,              // 每批 20 楼，最多 2 个并发请求
    requestGapMs: 80,
    concurrency: 2,
    requestTimeoutMs: 25000,
    retries: 3,
    maxVisualDepth: 3,          // 只限制缩进；更深的回复不会丢弃
  };
  const HOST_ID = 'ld-nested-reader-v5';
  const IMAGE_URL_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg)(?:[?#]|$)/i;
  const MAX_CACHE_ENTRIES = 8;
  const MAX_NAV_STACK = 20;
  if (document.getElementById(HOST_ID)) return;
  let session = null;
  let routeKey = null;
  let navStack = [];
  const cache = new Map(); // 仅本标签页内存，最多缓存最近 8 个话题，不写本地磁盘
  let accountKey;

  function parseTopicPath(path = '') {
    let match = path.match(/^\/t\/(\d+)(?:\/(\d+))?\/?$/);
    if (match) return { id: Number(match[1]), slug: '', postNumber: match[2] ? Number(match[2]) : null };
    match = path.match(/^\/t\/([^/]+)\/(\d+)(?:\/(\d+))?\/?$/);
    if (match) return { id: Number(match[2]), slug: match[1], postNumber: match[3] ? Number(match[3]) : null };
    match = path.match(/^\/n\/topic\/(\d+)(?:\/(\d+))?\/?$/);
    if (match) return { id: Number(match[1]), slug: '', postNumber: match[2] ? Number(match[2]) : null };
    return null;
  }
  function topicId(path = location.pathname) {
    return parseTopicPath(path)?.id ?? null;
  }
  function parseTopicUrl(rawUrl) {
    if (!rawUrl) return null;
    let url;
    try { url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl, location.origin); } catch { return null; }
    if (url.origin !== location.origin) return null;
    // 除分享参数 u 与目标楼层 post_number 外，其余筛选参数交由新标签打开原生视图。
    for (const key of url.searchParams.keys()) {
      if (key !== 'u' && key !== 'post_number') return null;
    }
    const parsed = parseTopicPath(url.pathname);
    if (!parsed) return null;
    let postNumber = parsed.postNumber;
    if (!postNumber) {
      const qPost = Number(url.searchParams.get('post_number'));
      if (Number.isInteger(qPost) && qPost > 0) postNumber = qPost;
    }
    if (!postNumber && url.hash) {
      const hashMatch = url.hash.match(/^#post_(\d+)$/i);
      if (hashMatch) postNumber = Number(hashMatch[1]);
    }
    return { id: parsed.id, slug: parsed.slug, postNumber: postNumber || null, href: url.href };
  }
  function safeDecodeUri(value) {
    try { return decodeURIComponent(value); } catch { return value; }
  }
  function userProfileUrl(username) {
    const clean = typeof username === 'string' ? username.trim() : '';
    return clean ? `/u/${encodeURIComponent(clean)}` : '';
  }
  function externalLink(className, href, text, title) {
    const node = el('a', className, text);
    node.href = href;
    node.target = '_blank';
    node.rel = 'noopener noreferrer';
    if (title) node.title = title;
    return node;
  }
  function normalizeTag(raw) {
    const name = typeof raw === 'string' ? raw.trim() : String(raw?.name || raw?.slug || '').trim();
    const slug = typeof raw === 'string' ? name : String(raw?.slug || raw?.name || '').trim();
    return name && slug ? { name, href: `/tag/${encodeURIComponent(slug)}` } : null;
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
  async function json(url, s) {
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
          headers: { Accept: 'application/json' },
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
        return await response.json();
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

  // 只采用服务器明确的 reply_to_post_number；引用其他楼/其他话题不等于回复关系。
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

  function nativeContext() {
    let container;
    try {
      window.require?.('discourse/lib/plugin-api').withPluginApi('0.8.7', api => { container = api.container; });
    } catch { /* 原生框架可能尚未初始化 */ }
    container ||= window.Discourse?.__container__;
    const lookup = name => { try { return container?.lookup(name); } catch { return null; } };
    return { user: lookup('service:current-user'), site: lookup('service:site') };
  }
  function read(model, key) { return typeof model?.get === 'function' ? model.get(key) : model?.[key]; }
  function getCategoryInfo(categoryId) {
    const id = Number(categoryId);
    if (!Number.isInteger(id) || id <= 0) return null;
    let categories = read(nativeContext().site, 'categories');
    if (!Array.isArray(categories) || !categories.length) {
      try {
        const preloaded = document.getElementById('data-preloaded')?.dataset?.preloaded;
        const outer = preloaded ? JSON.parse(preloaded) : null;
        const site = outer?.site ? JSON.parse(outer.site) : null;
        if (Array.isArray(site?.categories)) categories = site.categories;
      } catch { /* 忽略预载解析异常 */ }
    }
    if (!Array.isArray(categories) || !categories.length) return null;
    const byId = new Map();
    for (const item of categories) {
      const itemId = Number(read(item, 'id'));
      if (Number.isInteger(itemId)) byId.set(itemId, item);
    }
    const cat = byId.get(id);
    if (!cat) return null;
    const name = String(read(cat, 'name') || '').trim();
    if (!name) return null;
    const slug = String(read(cat, 'slug') || '').trim();
    const colorRaw = String(read(cat, 'color') || '').trim();
    const color = /^[0-9a-f]{3,6}$/i.test(colorRaw) ? `#${colorRaw}` : '';
    const directUrl = safeUrl(read(cat, 'url'));
    let href = directUrl;
    if (!href) {
      const parentId = Number(read(cat, 'parent_category_id'));
      const parentSlug = Number.isInteger(parentId) ? String(read(byId.get(parentId), 'slug') || '').trim() : '';
      if (parentSlug && slug) href = `/c/${encodeURIComponent(parentSlug)}/${encodeURIComponent(slug)}/${id}`;
      else if (slug) href = `/c/${encodeURIComponent(slug)}/${id}`;
      else href = `/c/${id}`;
    }
    return { id, name, color, href };
  }
  function cacheKey(id) {
    const userId = read(nativeContext().user, 'id');
    // 无法确定账号身份时不跨话题复用缓存，防止同标签页切换账号后复用旧权限内容。
    return Number.isInteger(userId) ? `${userId}:${id}` : null;
  }
  function saveCache(s) {
    const key = cacheKey(s.id);
    if (!key || !s.posts.size) return;
    cache.delete(key);
    cache.set(key, {
      posts: [...s.posts.values()],
      title: s.title || s.headingLink.textContent,
      slug: s.slug || '',
      opUsername: s.opUsername || '',
      categoryId: s.categoryId ?? null,
      tags: Array.isArray(s.tags) ? s.tags.slice() : [],
      time: Date.now(),
    });
    while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
  }
  function renderTopicMeta(s) {
    if (!s?.meta) return;
    s.meta.replaceChildren();
    const cat = getCategoryInfo(s.categoryId);
    if (cat) {
      const chip = externalLink('meta-chip meta-category', cat.href, '', `在新标签页查看分类「${cat.name}」`);
      if (cat.color) {
        const dot = el('span', 'meta-dot');
        dot.style.backgroundColor = cat.color;
        chip.append(dot);
      }
      chip.append(el('span', '', cat.name));
      s.meta.append(chip);
    }
    for (const raw of s.tags || []) {
      const tag = normalizeTag(raw);
      if (!tag) continue;
      s.meta.append(externalLink('meta-chip meta-tag', tag.href, `#${tag.name}`, `在新标签页查看标签 #${tag.name}`));
    }
    s.meta.hidden = s.meta.children.length === 0;
  }
  function syncHeading(s, title) {
    const text = title || s.title || '楼中楼';
    s.title = text;
    s.headingLink.textContent = text;
    s.headingLink.href = originalUrl(s, 1);
    s.headingLink.title = `${text} · 在新标签页打开原帖`;
  }
  function syncBackButton(s) {
    if (!s?.back) return;
    const prev = navStack[navStack.length - 1];
    s.back.hidden = !prev;
    if (prev) s.back.title = `返回：${prev.title || `#${prev.id}`}（Alt+←）`;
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
        node.querySelector('.post-header').append(node._toggle);
        node._branch.append(node, node._children);
      }
      if (node._cooked !== item.post.cooked) {
        node.querySelector('.cooked').replaceChildren(contentFragment(item.post.cooked, s));
        node._cooked = item.post.cooked;
      }
      // 同步楼主徽章（例如先从缓存渲染、随后确认楼主用户名）
      if (node._opBadge) {
        const postUser = (item.post.username || '').trim();
        const isOp = item.post.post_number === 1
          || (Boolean(s.opUsername && postUser) && postUser.toLowerCase() === s.opUsername.toLowerCase());
        node._opBadge.hidden = !isOp;
      }
      // 回复主题首楼视为一级讨论；对评论的回复才嵌套到对应评论下面。
      const parent = item.parent && item.parent !== 1 ? byNumber.get(item.parent) : null;
      const parentNode = parent ? s.nodes.get(parent.post.id) : null;
      const container = parentNode ? parentNode._children : s.list;
      node._branch.classList.toggle('root-branch', !parentNode);
      node._branch.classList.toggle('deep', item.depth >= CONFIG.maxVisualDepth);
      node.classList.toggle('nested', !!parentNode);
      const postUrl = originalUrl(s, item.post.post_number);
      const floor = node.querySelector('.floor');
      floor.href = postUrl;
      floor.textContent = `#${item.post.post_number}`;
      floor.title = item.post.reply_to_post_number
        ? `回复 #${item.post.reply_to_post_number} · 在新标签页打开原楼层` : '在新标签页打开原楼层';
      if (node._timeLink) node._timeLink.href = postUrl;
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
    if (anchor?.isConnected && !s.pendingJump && !s.pendingRestore) {
      const delta = anchor.getBoundingClientRect().top - top;
      const adjustment = delta + (s.scrollRemainder || 0);
      const before = s.scroller.scrollTop;
      s.scroller.scrollTop = before + adjustment;
      const remainder = adjustment - (s.scroller.scrollTop - before);
      s.scrollRemainder = Math.abs(remainder) < 1 ? remainder : 0;
    }
    if (s.pendingJump) {
      const jumpTarget = s.list.querySelector(`[data-post-number="${Number(s.pendingJump)}"]`);
      if (jumpTarget) {
        s.pendingJump = null;
        scrollToElement(s, jumpTarget);
      }
    } else if (s.pendingRestore) {
      const restoreAnchor = s.pendingRestore.anchorPostId ? s.nodes.get(s.pendingRestore.anchorPostId) : null;
      if (restoreAnchor) {
        s.scroller.scrollTop = Math.max(0, s.scroller.scrollTop + restoreAnchor.getBoundingClientRect().top
          - s.scroller.getBoundingClientRect().top - (s.pendingRestore.anchorOffset || 0));
        s.pendingRestore = null;
      } else if (!s.loading) {
        s.scroller.scrollTop = Math.max(0, s.pendingRestore.scrollTop || 0);
        s.pendingRestore = null;
      }
    }
  }
  function remember(s, posts) {
    for (const post of posts || []) {
      if (post && s.expected.has(post.id) && Number.isInteger(post.post_number)
          && (!post.topic_id || post.topic_id === s.id)) s.posts.set(post.id, post);
    }
  }
  async function load(s) {
    s.loading = true;
    s.refresh.disabled = true;
    s.status.classList.remove('error');
    try {
      // 强制取第一屏，不跟随原站懒加载写进 URL 的末楼号。
      const topic = await json(`/t/${s.id}/1.json`, s);
      if (!active(s)) return;
      const stream = topic?.post_stream?.stream;
      const first = topic?.post_stream?.posts;
      if (!Array.isArray(stream) || !Array.isArray(first) || !stream.length) throw new Error('没有取得楼层目录');
      const ids = [...new Set(stream.filter(Number.isInteger))];
      s.expected = new Set(ids);
      for (const id of s.posts.keys()) if (!s.expected.has(id)) s.posts.delete(id);
      s.slug = typeof topic.slug === 'string' && topic.slug.trim() ? topic.slug.trim() : (s.slug || '');
      s.opUsername = topic?.details?.created_by?.username
        || first.find(p => p?.post_number === 1)?.username
        || s.opUsername || '';
      s.categoryId = topic?.category_id ?? s.categoryId ?? null;
      s.tags = Array.isArray(topic?.tags) ? topic.tags : [];
      remember(s, first);
      syncHeading(s, topic.title || '楼中楼');
      renderTopicMeta(s);
      reconcile(s); // 首屏立即可读，不等待其余请求
      // 若打开时携带了明确的目标楼层且不在首屏，立即并发直取该楼层
      if (s.pendingJump && !s.list.querySelector(`[data-post-number="${Number(s.pendingJump)}"]`)) {
        jumpTo(s, s.pendingJump);
      }
      const progress = () => { s.status.textContent = `${s.posts.size}/${ids.length} · 后台加载`; };
      progress();
      const missing = ids.filter(id => !s.posts.has(id));
      const chunks = [];
      for (let i = 0; i < missing.length; i += CONFIG.chunkSize) chunks.push(missing.slice(i, i + CONFIG.chunkSize));
      // 先并发请求同一小批，再按楼层顺序提交，避免后页先返回而导致暂时错误的归属。
      for (let i = 0; i < chunks.length; i += CONFIG.concurrency) {
        if (i) await delay(CONFIG.requestGapMs, s.controller.signal);
        const results = await Promise.allSettled(chunks.slice(i, i + CONFIG.concurrency).map(async chunk => {
          const query = new URLSearchParams();
          chunk.forEach(id => query.append('post_ids[]', String(id)));
          const data = await json(`/t/${s.id}/posts.json?${query}`, s);
          if (!Array.isArray(data?.post_stream?.posts)) throw new Error('楼层数据格式异常');
          return data.post_stream.posts;
        }));
        if (!active(s)) return;
        let failure;
        for (const result of results) {
          if (result.status === 'fulfilled') remember(s, result.value);
          else failure = result.reason;
        }
        reconcile(s); progress(); saveCache(s);
        if (failure) throw failure;
      }
      s.loading = false;
      reconcile(s);
      if (s.pendingJump) {
        const missed = s.pendingJump;
        s.pendingJump = null;
        s.status.textContent = `#${missed} 不存在或已删除`;
      } else {
        const absent = ids.filter(id => !s.posts.has(id)).length;
        s.status.textContent = absent ? `已显示 ${s.posts.size} 楼 · ${absent} 楼未返回` : `${s.posts.size} 楼 · 已加载`;
      }
      s.refresh.disabled = false;
      saveCache(s);
    } finally {
      s.loading = false;
    }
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
    s.editorLabel.replaceChildren();
    const jump = button(`#${post.post_number}`, () => jumpTo(s, post.post_number));
    jump.className = 'editor-jump';
    jump.title = `跳转到 #${post.post_number}`;
    const displayName = (post.display_username || post.name || post.username || '楼主').trim();
    const profileHref = userProfileUrl(post.username);
    s.editorLabel.append('回复 ', jump, ' · ');
    if (profileHref) {
      s.editorLabel.append(externalLink('editor-author', profileHref, displayName, `在新标签页查看 @${post.username} 主页`));
    } else {
      s.editorLabel.append(displayName);
    }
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
    const raw = s.input.value;
    const target = s.replyTarget;
    s.drafts.set(target.post_number, raw);
    s.sending = true; syncSendButton(s);
    s.editorMessage.textContent = '正在发送…';
    let submitted = false, definiteFailure = false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      // 只在用户点击发送时读取当前会话 token，不复用失效 token，也不自动重试 POST。
      const csrfResponse = await fetch('/session/csrf.json', {
        credentials: 'same-origin', signal: controller.signal, headers: { Accept: 'application/json' },
      });
      if (!csrfResponse.ok) throw new Error('无法读取登录状态，请先到原帖登录后重试');
      const csrf = await csrfResponse.json();
      if (!csrf.csrf) throw new Error('没有取得会话校验信息，请刷新页面后重试');
      if (!active(s)) return;
      const form = new URLSearchParams({ topic_id: String(s.id), raw, nested_post: 'true' });
      if (target.post_number > 1) form.set('reply_to_post_number', String(target.post_number));
      submitted = true;
      const response = await fetch('/posts.json', {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { Accept: 'application/json', 'X-CSRF-Token': csrf.csrf,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: form.toString(),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.success === false || data?.errors?.length) {
        // 明确的 4xx/校验错误可以修改后再试；5xx 或断网可能已经写入，不自动重发。
        definiteFailure = response.status >= 400 && response.status < 500 || data?.success === false || !!data?.errors?.length;
        const detail = Array.isArray(data?.errors) ? data.errors.join('；') : `发送失败（HTTP ${response.status}）`;
        throw new Error(detail);
      }
      const post = data?.post || data;
      const queued = data?.action === 'enqueued';
      if (!queued && !(Number.isInteger(post?.id) && Number.isInteger(post?.post_number) && Number(post?.topic_id) === s.id)) {
        throw new Error('服务器返回结果未能确认');
      }
      if (!active(s)) return;
      s.drafts.delete(target.post_number); s.input.value = '';
      if (queued) {
        s.editorMessage.textContent = '已提交，等待站点审核。';
      } else {
        s.expected.add(post.id); s.posts.set(post.id, post);
        reconcile(s); saveCache(s);
        s.editorMessage.textContent = `已发送 · #${post.post_number}`;
        s.status.textContent = `${s.posts.size} 楼 · 回复已加入`;
      }
    } catch (error) {
      if (!active(s)) return;
      if (submitted && !definiteFailure) {
        s.uncertain = true; s.retryUnlock.hidden = false;
        s.editorMessage.textContent = '发送结果未确认，请先查看原帖，避免重复发送。草稿已保留。';
      } else {
        s.editorMessage.textContent = `${error.message || '发送失败'}；输入内容已保留。`;
      }
    } finally {
      clearTimeout(timer); s.sending = false; syncSendButton(s);
    }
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
  function originalUrl(s, number) {
    const slug = encodeURIComponent(s?.slug || 'topic');
    const num = Number(number) || 1;
    return `/t/${slug}/${s.id}/${num}#post_${num}`;
  }
  function isUiIconImage(img) {
    return !img || img.matches('.emoji,.site-icon,.favicon,.avatar,.onebox-avatar')
      || Boolean(img.closest('aside.quote .title'));
  }
  function isImageAnchor(anchor) {
    if (!anchor) return false;
    if (anchor.classList.contains('lightbox')) return true;
    return IMAGE_URL_RE.test(anchor.getAttribute('href') || '');
  }

  // cooked 是站点处理后的 HTML，仍在独立 DOM 中剔除主动脚本、事件属性及危险 URL。
  function contentFragment(cooked, s = session) {
    const template = document.createElement('template');
    template.innerHTML = typeof cooked === 'string' ? cooked : '';
    // 在剥离 id/name 属性前，安全保留文内目录锚点，避免 DOM 命名冲突的同时保留目录跳转。
    for (const node of template.content.querySelectorAll('[id],a[name]')) {
      const anchorId = (node.getAttribute('id') || (node.tagName === 'A' ? node.getAttribute('name') : '') || '').trim();
      if (anchorId && anchorId.length <= 200) node.setAttribute('data-ld-anchor', anchorId);
    }
    for (const link of template.content.querySelectorAll('a[href]')) {
      const rawHref = (link.getAttribute('href') || '').trim();
      if (rawHref.startsWith('#')) link.setAttribute('data-ld-raw-hash', rawHref);
    }
    // 原站 onebox 依赖整套站点 CSS；在隔离视图中转成紧凑且有宽度约束的链接卡。
    const boxes = [...template.content.querySelectorAll('.onebox-wrapper,aside.onebox')]
      .filter(box => !box.parentElement?.closest('.onebox-wrapper,aside.onebox'));
    for (const box of boxes) {
      const source = box.querySelector('.onebox-body h3 a[href],.onebox-body h4 a[href],h3 a[href],h4 a[href]')
        || box.querySelector('header.source a[href],a[href]');
      const href = safeUrl(source?.getAttribute('href') || box.getAttribute('data-onebox-src'));
      if (!href) continue;
      const card = el('aside', 'ld-link-card');
      const heading = box.querySelector('.onebox-body h3,.onebox-body h4,h3,h4');
      const hostName = new URL(href).hostname;
      const title = el('a', 'ld-link-title', heading?.textContent.trim() || hostName);
      title.href = href;
      const origin = el('a', 'ld-link-source', hostName);
      origin.href = href;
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
    // 增强引用块：作者与头像可点击查看主页，同帖引用可页内跳楼，跨帖引用可在弹窗内打开原帖。
    for (const aside of template.content.querySelectorAll('aside.quote')) {
      const titleBar = aside.querySelector('.title');
      if (!titleBar) continue;
      titleBar.querySelectorAll('.quote-controls').forEach(node => node.remove());
      const qUser = (aside.getAttribute('data-username') || '').trim();
      const qPost = Number(aside.getAttribute('data-post'));
      const qTopic = Number(aside.getAttribute('data-topic'));
      const existingTopicLink = titleBar.querySelector('a[href]');
      if (qUser) {
        const profileHref = userProfileUrl(qUser);
        if (profileHref) {
          if (!existingTopicLink) {
            const authorLink = el('a', 'quote-author');
            authorLink.href = profileHref;
            authorLink.title = `在新标签页查看 @${qUser} 主页`;
            while (titleBar.firstChild) authorLink.append(titleBar.firstChild);
            titleBar.append(authorLink);
          } else {
            const avatarImg = titleBar.querySelector('img.avatar');
            if (avatarImg && !avatarImg.closest('a[href]')) {
              const avatarLink = el('a', 'quote-author');
              avatarLink.href = profileHref;
              avatarLink.title = `在新标签页查看 @${qUser} 主页`;
              avatarImg.replaceWith(avatarLink);
              avatarLink.append(avatarImg);
            }
          }
        }
      }
      if (Number.isInteger(qTopic) && qTopic > 0 && s && qTopic !== s.id) {
        if (existingTopicLink && Number.isInteger(qPost) && qPost > 1) {
          const parsedExisting = parseTopicUrl(existingTopicLink.getAttribute('href'));
          if (parsedExisting && parsedExisting.id === qTopic && !parsedExisting.postNumber) {
            existingTopicLink.href = `/t/${encodeURIComponent(parsedExisting.slug || 'topic')}/${qTopic}/${qPost}`;
          }
        }
        const jump = el('a', 'quote-jump', Number.isInteger(qPost) && qPost > 0 ? `#${qPost} · 弹窗打开` : '弹窗打开');
        jump.href = `/t/topic/${qTopic}/${Number.isInteger(qPost) && qPost > 0 ? qPost : 1}`;
        titleBar.append(jump);
      } else if (Number.isInteger(qPost) && qPost > 0 && (!qTopic || (s && qTopic === s.id))) {
        const jump = el('a', 'quote-jump', `#${qPost}`);
        jump.href = s ? originalUrl(s, qPost) : `/t/topic/0/${qPost}`;
        jump.setAttribute('data-ld-jump-post', String(qPost));
        titleBar.append(jump);
      }
    }
    // 按目标类型分类正文链接：同帖页内跳楼、帖内目录锚点、站内其他帖子弹窗打开、其余新标签打开。
    template.content.querySelectorAll('a[href]').forEach(node => {
      const rawHash = node.getAttribute('data-ld-raw-hash');
      if (rawHash !== null) node.removeAttribute('data-ld-raw-hash');
      if (rawHash && rawHash.startsWith('#')) {
        const postHash = rawHash.match(/^#post_(\d+)$/i);
        if (postHash && s) {
          const num = Number(postHash[1]);
          node.dataset.ldJumpPost = String(num);
          node.href = originalUrl(s, num);
          node.removeAttribute('target');
          node.rel = 'noopener noreferrer';
          if (!node.title) node.title = `跳转到 #${num}（Cmd/Ctrl+点击新标签打开）`;
          return;
        }
        if (rawHash.length > 1) {
          node.dataset.ldAnchorTarget = safeDecodeUri(rawHash.slice(1));
          node.removeAttribute('target');
          if (!node.title) node.title = '跳转到文中对应位置';
          return;
        }
      }
      if (node.dataset.ldJumpPost) {
        node.removeAttribute('target');
        node.rel = 'noopener noreferrer';
        if (!node.title) node.title = `跳转到 #${node.dataset.ldJumpPost}（Cmd/Ctrl+点击新标签打开）`;
        return;
      }
      if (node.classList.contains('lightbox')) {
        node.target = '_blank';
        node.rel = 'noopener noreferrer';
        return;
      }
      const parsedTopic = s ? parseTopicUrl(node.getAttribute('href')) : null;
      if (parsedTopic) {
        if (parsedTopic.id === s.id) {
          const targetNum = parsedTopic.postNumber || 1;
          node.dataset.ldJumpPost = String(targetNum);
          node.href = parsedTopic.href;
          node.removeAttribute('target');
          node.rel = 'noopener noreferrer';
          if (!node.title) {
            node.title = parsedTopic.postNumber
              ? `跳转到 #${targetNum}（Cmd/Ctrl+点击新标签打开）`
              : '跳转到首楼（Cmd/Ctrl+点击新标签打开）';
          }
          return;
        }
        node.dataset.ldTopicId = String(parsedTopic.id);
        if (parsedTopic.postNumber) node.dataset.ldTopicPost = String(parsedTopic.postNumber);
        node.href = parsedTopic.href;
        node.target = '_blank';
        node.rel = 'noopener noreferrer';
        if (!node.title) {
          node.title = parsedTopic.postNumber
            ? `在弹窗内打开此帖 #${parsedTopic.postNumber}（Cmd/Ctrl+点击新标签打开）`
            : '在弹窗内打开此帖（Cmd/Ctrl+点击新标签打开）';
        }
        return;
      }
      node.target = '_blank';
      node.rel = 'noopener noreferrer';
      if (node.classList.contains('hashtag-cooked') && !node.textContent.trim().startsWith('#')) {
        node.classList.add('ld-hashtag');
      }
    });
    template.content.querySelectorAll('img').forEach(img => {
      img.loading = 'lazy'; img.decoding = 'async';
      if (isUiIconImage(img)) return;
      // 位于普通网页/帖子链接内的徽章或内联图片保持原尺寸，不强行包进大图框。
      const enclosingLink = img.closest('a[href]');
      if (enclosingLink && !isImageAnchor(enclosingLink)) return;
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

  function postNode(item, s) {
    const { post, depth } = item;
    const article = el('article', depth ? 'post nested' : 'post root-post');
    article.dataset.postId = String(post.id);
    article._cooked = post.cooked;
    article.dataset.postNumber = String(post.post_number);
    article.style.setProperty('--depth', String(Math.min(depth, CONFIG.maxVisualDepth)));
    const header = el('header', 'post-header');
    const username = (post.username || '').trim();
    const displayName = (post.display_username || post.name || username || '用户').trim();
    const profileHref = userProfileUrl(username);
    const avatarSrc = safeUrl((post.avatar_template || '').replace(/\{size\}/g, '48'));
    if (avatarSrc) {
      const avatar = el('img', 'avatar'); avatar.src = avatarSrc;
      avatar.alt = username ? `@${username}` : ''; avatar.width = 32; avatar.height = 32; avatar.loading = 'lazy';
      if (profileHref) {
        const avatarLink = externalLink('avatar-link', profileHref, '', `在新标签页查看 @${username} 主页`);
        avatarLink.append(avatar);
        header.append(avatarLink);
      } else {
        header.append(avatar);
      }
    }
    if (profileHref) {
      const authorLink = externalLink('author-link', profileHref, '', `在新标签页查看 @${username} 主页`);
      authorLink.append(el('strong', '', displayName));
      header.append(authorLink);
      if (displayName.toLowerCase() !== username.toLowerCase()) {
        header.append(externalLink('author-handle', profileHref, `@${username}`, `在新标签页查看 @${username} 主页`));
      }
    } else {
      header.append(el('strong', '', displayName));
    }
    const isOp = post.post_number === 1
      || (Boolean(s.opUsername && username) && username.toLowerCase() === s.opUsername.toLowerCase());
    const opBadge = profileHref
      ? externalLink('op-badge', profileHref, '楼主', `在新标签页查看楼主 @${username} 主页`)
      : el('span', 'op-badge', '楼主');
    opBadge.hidden = !isOp;
    article._opBadge = opBadge;
    header.append(opBadge);
    const replyToNum = Number(post.reply_to_post_number);
    if (Number.isInteger(replyToNum) && replyToNum > 1 && replyToNum < post.post_number) {
      const replyUser = (post.reply_to_user?.username || '').trim();
      const parentBtn = button(replyUser ? `↩ #${replyToNum} @${replyUser}` : `↩ #${replyToNum}`, () => jumpTo(s, replyToNum));
      parentBtn.className = 'parent-link';
      parentBtn.title = replyUser ? `跳转到 #${replyToNum} @${replyUser}` : `跳转到 #${replyToNum}`;
      header.append(parentBtn);
    }
    const postUrl = originalUrl(s, post.post_number);
    const floor = externalLink('floor', postUrl, `#${post.post_number}`, '在新标签页打开原楼层');
    header.append(floor);
    const date = new Date(post.created_at);
    if (!Number.isNaN(date.getTime())) {
      const time = el('time', '', date.toLocaleDateString()); time.dateTime = date.toISOString();
      const timeLink = externalLink('post-time', postUrl, '', `${date.toLocaleString()} · 在新标签页打开原楼层`);
      timeLink.append(time);
      article._timeLink = timeLink;
      header.append(timeLink);
    }
    const body = el('div', 'cooked'); body.append(contentFragment(post.cooked, s));
    if (!body.textContent.trim() && !body.querySelector('img,video,audio')) {
      body.append(el('p', 'muted', '此内容无法在阅读视图显示，请点击楼层号查看原帖。'));
    }
    const reply = button('回复', () => replyTo(s, s.posts.get(post.id) || post, reply));
    reply.className = 'reply-action';
    header.append(reply);
    article.append(header, body);
    return article;
  }
  function highlightNode(target) {
    target.classList.remove('jump-highlight');
    void target.offsetWidth;
    target.classList.add('jump-highlight');
    clearTimeout(target._hlTimer);
    target._hlTimer = setTimeout(() => target.classList.remove('jump-highlight'), 1800);
  }
  function scrollToElement(s, target, { focus = true, highlight = true } = {}) {
    if (!target || !s?.scroller) return;
    for (let parent = target.parentElement; parent && parent !== s.list; parent = parent.parentElement) {
      if (parent.classList.contains('branch-children')) {
        parent.hidden = false;
        const toggle = parent.previousElementSibling?._toggle;
        if (toggle) { toggle.setAttribute('aria-expanded', 'true'); toggle.textContent = '收起'; }
      }
    }
    const nextTop = Math.max(0, s.scroller.scrollTop + target.getBoundingClientRect().top
      - s.scroller.getBoundingClientRect().top - 16);
    s.scroller.scrollTo({ top: nextTop, behavior: 'instant' });
    if (focus) {
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
    }
    if (highlight) highlightNode(target);
  }
  function jumpToAnchor(s, anchorId, scopePost = null) {
    if (!anchorId || !s?.list) return false;
    const findIn = root => {
      if (!root) return null;
      for (const node of root.querySelectorAll('[data-ld-anchor]')) {
        if (node.dataset.ldAnchor === anchorId) return node;
      }
      return null;
    };
    const target = findIn(scopePost) || findIn(s.list);
    if (!target) return false;
    scrollToElement(s, target, { focus: false, highlight: true });
    return true;
  }
  function jumpTo(s, number, { fetchIfMissing = true } = {}) {
    const num = Number(number);
    if (!active(s) || !Number.isInteger(num) || num < 1) return;
    const target = s.list.querySelector(`[data-post-number="${num}"]`);
    if (target) {
      s.pendingJump = null;
      scrollToElement(s, target);
      return;
    }
    s.pendingJump = num;
    s.status.textContent = `正在定位 #${num}…`;
    if (!fetchIfMissing || s.jumpFetching.has(num)) return;
    s.jumpFetching.add(num);
    json(`/t/${s.id}/${num}.json`, s).then(data => {
      if (!active(s)) return;
      const stream = data?.post_stream?.stream;
      if (Array.isArray(stream) && !s.expected.size) {
        s.expected = new Set(stream.filter(Number.isInteger));
      }
      const posts = data?.post_stream?.posts;
      if (Array.isArray(posts) && posts.length) {
        for (const p of posts) {
          if (p && Number.isInteger(p.id) && Number.isInteger(p.post_number) && (!p.topic_id || p.topic_id === s.id)) {
            s.expected.add(p.id);
          }
        }
        remember(s, posts);
        reconcile(s);
        saveCache(s);
      }
      if (s.pendingJump === num) {
        const found = s.list.querySelector(`[data-post-number="${num}"]`);
        if (found) {
          s.pendingJump = null;
          scrollToElement(s, found);
        } else if (!s.loading) {
          s.pendingJump = null;
          s.status.textContent = `#${num} 不存在或已删除`;
        }
      }
    }).catch(() => {
      if (active(s) && s.pendingJump === num && !s.loading) {
        s.pendingJump = null;
        s.status.textContent = `#${num} 尚未加载或不可用`;
      }
    }).finally(() => {
      s.jumpFetching.delete(num);
    });
  }

  const host = el('div'); host.id = HOST_ID;
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483000;pointer-events:none;';
  const shadow = host.attachShadow({ mode: 'open' });
  const style = el('style');
  style.textContent = `
    :host{font-family:var(--ld-font,inherit);font-size:var(--ld-size,16px);color:var(--primary,var(--ld-color));line-height:1.5}
    *{box-sizing:border-box}[hidden]{display:none!important}
    button,textarea{font:inherit;color:inherit}a{color:inherit}
    button{cursor:pointer;border:1px solid var(--ld-line);border-radius:4px;background:var(--secondary,var(--ld-bg));padding:3px 8px}
    button:disabled{opacity:.5;cursor:default}button:focus-visible,a:focus-visible{outline:2px solid currentColor;outline-offset:2px}
    .overlay{pointer-events:auto;position:absolute;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;padding:18px 28px}
    .panel{width:80%;max-width:1184px;height:100%;min-height:0;display:flex;flex-direction:column;background:var(--secondary,var(--ld-bg));color:var(--primary,var(--ld-color));border-radius:8px;overflow:hidden;box-shadow:0 12px 48px #0004}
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
    .cooked a{text-decoration:underline}.cooked pre{overflow:auto;padding:10px;background:var(--primary-very-low,var(--secondary,var(--ld-bg)))}
    .cooked code{font-family:monospace}.cooked blockquote,.cooked aside.quote{margin:6px 0;padding:5px 10px;border-left:2px solid var(--ld-line)}
    .cooked table{display:block;max-width:100%;overflow:auto;border-collapse:collapse}.cooked td,.cooked th{padding:5px 8px;border:1px solid var(--ld-line)}
    .cooked img.emoji{width:1.2em;height:1.2em;vertical-align:middle}.media-frame{display:block;max-width:100%;overflow:hidden;margin:5px 0}
    .media-frame img{width:100%!important;height:100%!important;object-fit:contain!important;display:block}
    .cooked video{width:100%;height:200px;object-fit:contain}.cooked audio{max-width:100%;height:54px}.cooked .meta,.cooked .quote-controls{display:none}
    .inline-editor{flex:none;padding:8px 12px 10px;border-top:1px solid var(--ld-line);background:var(--secondary,var(--ld-bg))}
    .editor-top,.editor-bottom{display:flex;gap:8px;align-items:center;justify-content:space-between}.editor-label,.editor-message{font-size:.8em}.editor-message{flex:1;overflow-wrap:anywhere}
    .inline-editor button{font-size:.8em}.reply-input{width:100%;height:94px;max-height:25vh;resize:vertical;margin:6px 0;padding:8px 10px;background:inherit;color:inherit;border:1px solid var(--ld-line);border-radius:4px}
    .launch{pointer-events:auto;position:absolute;right:18px;bottom:24px;box-shadow:0 2px 10px #0002;background:var(--secondary,var(--ld-bg))}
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
    .image-tools>*{pointer-events:auto;background:var(--secondary,var(--ld-bg));color:var(--primary,var(--ld-color));padding:6px 10px;border-radius:4px;font-size:.85em}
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
    .bar .back-btn{font-size:.8em;flex:none;white-space:nowrap}
    .heading-link{color:inherit;text-decoration:none}
    .heading-link:hover{text-decoration:underline}
    .topic-meta{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:10px 0 6px;border-bottom:1px solid var(--ld-line)}
    .meta-chip{display:inline-flex;align-items:center;gap:5px;font-size:.78em;line-height:1.4;padding:2px 8px;border-radius:999px;border:1px solid var(--ld-line);text-decoration:none;opacity:.88}
    .meta-chip:hover{opacity:1;text-decoration:underline}
    .meta-dot{width:7px;height:7px;border-radius:50%;flex:none}
    .avatar-link{display:inline-flex;align-items:center;border-radius:50%;flex:none;text-decoration:none}
    .avatar-link:hover .avatar{opacity:.85}
    .author-link{text-decoration:none;min-width:0;max-width:100%;overflow-wrap:anywhere;white-space:normal}
    .author-link:hover{text-decoration:underline}
    .author-handle{font-size:.8em;opacity:.68;text-decoration:none}
    .author-handle:hover{opacity:1;text-decoration:underline}
    .op-badge{display:inline-flex;align-items:center;font-size:.72em;font-weight:600;line-height:1.3;padding:1px 6px;border-radius:999px;border:1px solid currentColor;opacity:.78;text-decoration:none;white-space:nowrap}
    .op-badge:hover{opacity:1}
    .post-time{font-size:.78em;opacity:.75;text-decoration:none}
    .post-time:hover{opacity:1;text-decoration:underline}
    .post-header .parent-link{flex-basis:auto;padding:0 4px;opacity:.78;white-space:nowrap}
    .post-header .parent-link:hover{opacity:1;text-decoration:underline}
    .cooked aside.quote .title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:.88em;margin-bottom:4px}
    .cooked aside.quote .title img.avatar{width:18px;height:18px;border-radius:50%;flex:none}
    .cooked aside.quote .quote-author{display:inline-flex;align-items:center;gap:5px;font-weight:600;text-decoration:none}
    .cooked aside.quote .quote-author:hover{text-decoration:underline}
    .cooked aside.quote .quote-jump{margin-left:auto;font-size:.86em;opacity:.78;text-decoration:none;white-space:nowrap}
    .cooked aside.quote .quote-jump:hover{opacity:1;text-decoration:underline}
    .ld-link-source{text-decoration:none;opacity:.72}
    .ld-link-source:hover{opacity:1;text-decoration:underline}
    .cooked a.ld-hashtag::before{content:'#'}
    .post.jump-highlight{background:color-mix(in srgb,currentColor 10%,transparent);border-radius:6px;transition:background .35s ease}
    .editor-jump{padding:0 2px;border:0;background:transparent;font-weight:600;text-decoration:underline}
    .editor-author{text-decoration:none;font-weight:600}
    .editor-author:hover{text-decoration:underline}
    @media(max-width:640px){.post-time{display:none}.author-handle{display:none}}
  `;
  function syncTheme() {
    const bodyStyle = getComputedStyle(document.body || document.documentElement);
    host.style.setProperty('--ld-font', bodyStyle.fontFamily);
    host.style.setProperty('--ld-size', bodyStyle.fontSize);
    host.style.setProperty('--ld-color', bodyStyle.color);
    const bg = bodyStyle.backgroundColor;
    const rootBg = getComputedStyle(document.documentElement).backgroundColor;
    host.style.setProperty('--ld-bg', bg === 'rgba(0, 0, 0, 0)' ? (rootBg === 'rgba(0, 0, 0, 0)' ? 'Canvas' : rootBg) : bg);
    host.style.setProperty('--ld-line', 'var(--primary-low, color-mix(in srgb, currentColor 20%, transparent))');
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
  function captureReadingSnapshot(s) {
    if (!s) return null;
    const edge = s.scroller.getBoundingClientRect().top;
    const node = [...s.list.querySelectorAll('.post')].find(item => item.getBoundingClientRect().bottom > edge);
    return {
      id: s.id,
      title: s.title || s.headingLink.textContent,
      slug: s.slug || '',
      scrollTop: s.scroller.scrollTop,
      anchorPostId: node ? Number(node.dataset.postId) : null,
      anchorOffset: node ? node.getBoundingClientRect().top - edge : 0,
    };
  }
  function navigateToTopic(targetId, targetPost = null) {
    const nextId = Number(targetId);
    if (!Number.isInteger(nextId) || nextId <= 0) return;
    if (session && session.id === nextId) {
      if (targetPost) jumpTo(session, targetPost);
      else session.scroller.scrollTo({ top: 0, behavior: 'instant' });
      return;
    }
    if (session) {
      const snap = captureReadingSnapshot(session);
      if (snap) {
        navStack.push(snap);
        if (navStack.length > MAX_NAV_STACK) navStack.shift();
      }
    }
    openReader(nextId, { targetPost, preserveNavStack: true });
  }
  function navigateBack() {
    const prev = navStack.pop();
    if (!prev) return;
    openReader(prev.id, { restoreScroll: prev, preserveNavStack: true });
  }
  function closeReader(keepCache = true, clearNav = false) {
    const s = session;
    if (clearNav) navStack = [];
    if (!s) return;
    closeImage(s, false);
    if (keepCache) saveCache(s);
    s.controller.abort(); unlockPage(s);
    s.overlay.remove(); session = null;
    launch.textContent = '楼中楼阅读'; launch.hidden = !topicId();
  }
  function openReader(id, options = {}) {
    if (!id) return;
    const { targetPost = null, restoreScroll = null, preserveNavStack = false } = options;
    if (!preserveNavStack) navStack = [];
    if (session?.id === id) {
      if (session.suspended) resumeReader(session);
      syncBackButton(session);
      if (targetPost) jumpTo(session, targetPost);
      return;
    }
    closeReader(true, false); launch.hidden = true; host.style.zIndex = '2147483000';
    const overlay = el('div', 'overlay');
    let backdropPressed = false;
    overlay.addEventListener('pointerdown', event => { backdropPressed = event.target === overlay; });
    overlay.addEventListener('click', event => {
      if (event.target === overlay && backdropPressed) suspendReader();
      backdropPressed = false;
    });
    const panel = el('section', 'panel'); panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true'); panel.setAttribute('aria-label', '楼中楼阅读');
    const bar = el('div', 'bar');
    const back = button('← 返回', navigateBack);
    back.className = 'back-btn';
    const heading = el('h1', 'heading');
    const headingLink = externalLink('heading-link', `/t/topic/${id}/1#post_1`, '楼中楼', '在新标签页打开原帖');
    heading.append(headingLink);
    const actions = el('div', 'actions');
    const refresh = button('更新', () => runLoad(s)); refresh.disabled = true;
    refresh.title = '补齐楼层和新回复，保留阅读位置';
    const close = button('原帖', () => { location.assign(originalUrl(s, 1)); });
    close.title = '查看原帖，保留阅读位置';
    const dismiss = button('×', suspendReader);
    dismiss.className = 'dismiss'; dismiss.setAttribute('aria-label', '关闭预览');
    dismiss.title = '关闭预览（Esc）';
    const scroller = el('div', 'scroller'); scroller.tabIndex = 0;
    const inner = el('main', 'inner');
    const meta = el('div', 'topic-meta'); meta.hidden = true;
    const status = el('span', 'status', '载入首屏…'); status.setAttribute('role', 'status');
    const list = el('div', 'posts');
    const s = {
      id, title: '楼中楼', slug: restoreScroll?.slug || '', opUsername: '', categoryId: null, tags: [],
      backgroundRoute: backgroundRoute(), controller: new AbortController(),
      overlay, panel, back, heading, headingLink, meta, status, scroller, list, refresh,
      locks: [], suspended: false, savedScroll: 0, drafts: new Map(), sending: false, uncertain: false,
      loading: false, pendingJump: Number.isInteger(Number(targetPost)) && Number(targetPost) > 1 ? Number(targetPost) : null,
      pendingRestore: restoreScroll || null, jumpFetching: new Set(),
      posts: new Map(), nodes: new Map(), expected: new Set(),
    };
    session = s; syncTheme(); lockPage(s); syncBackButton(s);
    const cancelAutoScroll = () => { s.pendingJump = null; s.pendingRestore = null; };
    scroller.addEventListener('wheel', cancelAutoScroll, { passive: true });
    scroller.addEventListener('touchstart', cancelAutoScroll, { passive: true });
    scroller.addEventListener('click', event => {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const link = target.closest('a[href]');
      if (link) {
        if (link.closest('.cooked') && isImageAnchor(link)) {
          const img = target.matches('img') ? target : link.querySelector('.media-frame img,img');
          if (img && !isUiIconImage(img)) {
            event.preventDefault(); event.stopPropagation();
            openImage(s, img);
            return;
          }
        }
        if (link.dataset.ldJumpPost) {
          const num = Number(link.dataset.ldJumpPost);
          if (Number.isInteger(num) && num > 0) {
            event.preventDefault(); event.stopPropagation();
            jumpTo(s, num);
            return;
          }
        }
        if (link.dataset.ldAnchorTarget) {
          event.preventDefault(); event.stopPropagation();
          if (!jumpToAnchor(s, link.dataset.ldAnchorTarget, link.closest('.post'))) {
            s.status.textContent = '未找到文内对应位置';
          }
          return;
        }
        if (link.dataset.ldTopicId) {
          const nextId = Number(link.dataset.ldTopicId);
          const nextPost = link.dataset.ldTopicPost ? Number(link.dataset.ldTopicPost) : null;
          if (Number.isInteger(nextId) && nextId > 0) {
            event.preventDefault(); event.stopPropagation();
            navigateToTopic(nextId, nextPost);
            return;
          }
        }
        return;
      }
      const image = target.matches('img') ? target : target.closest('.media-frame')?.querySelector('img');
      if (!image || !image.closest('.cooked') || isUiIconImage(image)) return;
      event.preventDefault(); event.stopPropagation(); openImage(s, image);
    }, true);
    actions.append(refresh, close, dismiss); bar.append(back, heading, status, actions);
    inner.append(meta, list); scroller.append(inner); panel.append(bar, scroller, buildEditor(s)); overlay.append(panel); shadow.append(overlay);
    dismiss.focus({ preventScroll: true });
    panel.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); suspendReader(); return; }
      if (event.altKey && event.key === 'ArrowLeft' && navStack.length) {
        const activeEl = shadow.activeElement;
        if (!activeEl || !activeEl.matches('textarea,input,[contenteditable="true"]')) {
          event.preventDefault(); navigateBack(); return;
        }
      }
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
      s.slug = cached.slug || s.slug;
      s.opUsername = cached.opUsername || '';
      s.categoryId = cached.categoryId ?? null;
      s.tags = Array.isArray(cached.tags) ? cached.tags.slice() : [];
      syncHeading(s, cached.title);
      renderTopicMeta(s);
      reconcile(s);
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
    if (!link || link.hasAttribute('download') || link.target === '_blank' || link.closest('#reply-control,.composer-container,[contenteditable="true"]')) return;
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
    if (accountKey !== undefined && accountKey !== identity) { cache.clear(); closeReader(false, true); routeKey = null; }
    accountKey = identity;
    const route = backgroundRoute();
    if (routeKey === route) return;
    routeKey = route; closeReader(true, true); launch.hidden = !id;
    // 带 hash 的明确锚点保留原帖，避免遮挡定位目标。普通打开仍从首楼开始。
    if (id && CONFIG.autoOpen && !location.hash) openReader(id);
  }
  window.addEventListener('popstate', checkRoute);
  window.addEventListener('pageshow', checkRoute);
  // 只检查路由，不观察/扫描原站帖子 DOM；同话题的自动楼层 URL 更新不会重建视图。
  setInterval(checkRoute, 500);
  checkRoute();

  if (typeof globalThis.__LINUXDO_READER_TEST_HOOK__ === 'function') {
    globalThis.__LINUXDO_READER_TEST_HOOK__({
      parseTopicPath,
      parseTopicUrl,
      userProfileUrl,
      normalizeTag,
      getCategoryInfo,
      isUiIconImage,
      isImageAnchor,
      contentFragment,
      postNode,
      openReader,
      closeReader,
      navigateToTopic,
      navigateBack,
      jumpTo,
      jumpToAnchor,
      getSession: () => session,
      getNavStack: () => navStack.slice(),
      getShadow: () => shadow,
    });
  }
})();
