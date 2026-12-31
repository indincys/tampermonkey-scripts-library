// ==UserScript==
// @name         轻量视频控制（精简版）
// @namespace    local.lite-video-controls
// @version      1.0.4
// @author       kestrel-lab
// @description  视频默认 1 倍速，支持调速、全屏和网页全屏，可按网站或网址启停。
// @license      MIT
// @match        *://*/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        window.onurlchange
// @downloadURL  https://raw.githubusercontent.com/indincys/tampermonkey-scripts-library/main/scripts/lite-video-controls.user.js
// @updateURL    https://raw.githubusercontent.com/indincys/tampermonkey-scripts-library/main/scripts/lite-video-controls.user.js
// ==/UserScript==

(() => {
    'use strict';

    // 原备份中的排除项改为默认设置，仍可从菜单重新开启。
    const excludedHosts = ['lf-zt.douyin.com', 'live.douyin.com', 'www.douyin.com',
        'summon.bytedance.com', 'creator.douyin.com'];
    const wrappers = '.bpx-player-container, .bilibili-player, .html5-video-player, .art-video-player, .xgplayer, .video-js, .plyr, [data-testid="videoPlayer"], .player-container, .video-wrapper';
    const fullscreenButtons = '.ytp-fullscreen-button, .bpx-player-ctrl-full, .vjs-fullscreen-control, .art-control-fullscreen, .xgplayer-fullscreen, [data-plyr="fullscreen"], [data-a-target="player-fullscreen-button"]';
    const frameChannel = 'local.lite-video-controls/v1';
    let active = false;
    let controls;
    let started = new WeakSet();
    let pointedVideo;
    let webView;
    let settings;
    let speedBadge;
    let badgeFrame;
    let badgeTimer;

    function hideSpeedBadge() {
        clearTimeout(badgeTimer);
        cancelAnimationFrame(badgeFrame);
        speedBadge?.remove();
        speedBadge = undefined;
    }

    function showSpeedBadge(video) {
        if (!speedBadge) {
            speedBadge = document.createElement('div');
            speedBadge.popover = 'manual';
            speedBadge.style.cssText = `
                all: initial; position: fixed; inset: auto; margin: 0; padding: 4px 9px;
                border-radius: 6px; background: rgba(18, 18, 18, .8); color: white;
                font: 600 15px/1.4 system-ui, sans-serif; font-variant-numeric: tabular-nums;
                pointer-events: none; user-select: none;
            `;
            document.documentElement.append(speedBadge);
            speedBadge.showPopover();
        }
        speedBadge.textContent = video.playbackRate + '×';
        // 仅在提示可见期间跟随视频，兼顾滚动页面和播放器尺寸变化。
        function position() {
            const box = video.getBoundingClientRect();
            if (!video.isConnected || box.right <= 0 || box.bottom <= 0 ||
                box.left >= innerWidth || box.top >= innerHeight) {
                hideSpeedBadge();
                return;
            }
            speedBadge.style.left = Math.round(Math.max(0, box.left) + 10) + 'px';
            speedBadge.style.top = Math.round(Math.max(0, box.top) + 10) + 'px';
            badgeFrame = requestAnimationFrame(position);
        }
        cancelAnimationFrame(badgeFrame);
        clearTimeout(badgeTimer);
        badgeTimer = setTimeout(hideSpeedBadge, 700);
        position();
    }

    function initializeVideo(video) {
        if (started.has(video)) return;
        started.add(video);
        video.playbackRate = 1;
    }

    function videoForKey(event) {
        if (webView?.video.isConnected) return webView.video;
        const visibleArea = video => {
            if (!video?.isConnected || !video.checkVisibility({visibilityProperty: true})) return 0;
            const box = video.getBoundingClientRect();
            return Math.max(0, Math.min(innerWidth, box.right) - Math.max(0, box.left)) *
                Math.max(0, Math.min(innerHeight, box.bottom) - Math.max(0, box.top));
        };
        const focused = event.composedPath().find(el => el instanceof HTMLVideoElement);
        if (visibleArea(focused)) return focused;
        if (visibleArea(pointedVideo)) return pointedVideo;
        let best, bestArea = 0;
        for (const video of document.querySelectorAll('video')) {
            const area = visibleArea(video);
            if (area && (!best || (best.paused && !video.paused) ||
                (best.paused === video.paused && area > bestArea))) {
                best = video;
                bestArea = area;
            }
        }
        return best;
    }

    function closeWebView() {
        if (!webView) return;
        const { target, sheet, root } = webView;
        webView = null;
        target.hidePopover();
        target.removeAttribute('popover');
        target.removeAttribute('data-lite-webview');
        root.adoptedStyleSheets = root.adoptedStyleSheets.filter(item => item !== sheet);
    }

    function webViewTarget(video, fallback) {
        // 各站的画面弹幕可能位于 video 之外，保留原播放器的渲染层。
        const domain = location.hostname;
        if (/(^|\.)bilibili\.com$/.test(domain)) {
            return video.closest('.bpx-player-video-area') || fallback;
        }
        if (/(^|\.)huya\.com$/.test(domain)) {
            return video.closest('#videoContainer') || video.closest('#player-wrap, #player-video') || fallback;
        }
        if (/(^|\.)douyin\.com$/.test(domain)) {
            return video.closest('.basePlayerContainer, .douyin-player') || fallback;
        }
        return fallback;
    }

    function openWebView(video, fallback) {
        const target = webViewTarget(video, fallback);
        // 浏览器顶层可越过播放器祖先的裁切，无需移动视频或修改网页布局。
        if (target.hasAttribute('popover')) return;
        const root = target.getRootNode();
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(`
            [data-lite-webview]:popover-open {
                position: fixed !important; inset: 0 !important; margin: 0 !important;
                width: 100vw !important; height: 100dvh !important; box-sizing: border-box !important;
                max-width: none !important; max-height: none !important; padding: 0 !important;
                border: 0 !important; background: black !important; object-fit: contain !important;
            }
            [data-lite-webview]:popover-open video {
                width: 100% !important; height: 100% !important; object-fit: contain !important;
            }
            [data-lite-webview]:popover-open :is(.bpx-player-sending-area, .danmakuInputContainer) {
                display: none !important;
            }
            :is(#videoContainer, .basePlayerContainer)[data-lite-webview]:popover-open { overflow: hidden !important; }
            #videoContainer[data-lite-webview]:popover-open :is(#player-wrap, #player-video),
            .basePlayerContainer[data-lite-webview]:popover-open > .xgplayer {
                width: 100% !important; height: 100% !important;
            }
            #videoContainer[data-lite-webview]:popover-open #player-ctrl-wrap { bottom: 0 !important; }
        `);
        root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
        target.setAttribute('data-lite-webview', '');
        target.setAttribute('popover', 'manual');
        webView = { video, target, sheet, root };
        try { target.showPopover(); } catch { closeWebView(); }
    }

    function keydown(event) {
        if (settings || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
        const key = event.key.toLowerCase();
        if (key === 'escape' && webView) {
            closeWebView();
        } else {
            if (!['c', 'x', 'z', '1', 'enter'].includes(key) || (event.shiftKey && key !== 'enter')) return;
            const path = event.composedPath();
            if (path.some(el => el.isContentEditable || el.matches?.('input, textarea, select, [role="textbox"], [role="combobox"], [role="dialog"], dialog'))) return;
            if (key === 'enter' && path.some(el => el.matches?.('button, a[href], summary, [role="button"], [role="link"]'))) return;
            if (webView && !webView.target.isConnected) closeWebView();
            const video = videoForKey(event);
            if (!video) return;
            if (key === 'enter') {
                if (!event.repeat) {
                    hideSpeedBadge();
                    const target = video.closest(wrappers) || video;
                    if (event.shiftKey) {
                        if (webView) closeWebView();
                        else if (!document.fullscreenElement) openWebView(video, target);
                    } else if (document.fullscreenElement) {
                        document.exitFullscreen().catch(() => {});
                    } else {
                        closeWebView();
                        const button = target.querySelector(fullscreenButtons);
                        if (button) button.click();
                        else target.requestFullscreen().catch(error => {
                            console.info('[轻量视频控制] 浏览器未允许全屏', error.message);
                        });
                    }
                }
            } else {
                started.add(video); // 播放前手动选的倍速也应保留。
                const tenths = Math.round(video.playbackRate * 10) + (key === 'c' ? 1 : -1);
                video.playbackRate = key === 'z' || key === '1' ? 1 : Math.min(16, Math.max(0.1, tenths / 10));
                showSpeedBadge(video);
            }
        }
        event.preventDefault();
        event.stopImmediatePropagation();
    }

    function applyEnabled(enabled) {
        if (enabled === active) return;
        active = enabled;
        if (enabled) {
            controls = new AbortController();
            const options = { capture: true, signal: controls.signal };
            window.addEventListener('keydown', keydown, options);
            document.addEventListener('fullscreenchange', hideSpeedBadge, options);
            window.addEventListener('playing', event => {
                if (event.target instanceof HTMLVideoElement) initializeVideo(event.target);
            }, options);
            window.addEventListener('loadstart', event => {
                if (event.target instanceof HTMLVideoElement) started.delete(event.target);
            }, options);
            window.addEventListener('pointerdown', event => {
                const path = event.composedPath();
                pointedVideo = path.find(el => el instanceof HTMLVideoElement) ||
                    path.find(el => el.matches?.(wrappers))?.querySelector('video');
            }, options);
            document.querySelectorAll('video').forEach(video => {
                if (!video.paused) initializeVideo(video);
            });
        } else {
            controls?.abort();
            hideSpeedBadge();
            closeWebView();
            started = new WeakSet();
            pointedVideo = undefined;
        }
        for (let i = 0; i < frames.length; i++) sendState(frames[i]);
    }

    function sendState(frame) {
        frame.postMessage({ channel: frameChannel, enabled: active }, '*');
    }

    // 嵌入播放器继承外层网页的设置，只交换启停状态。
    window.addEventListener('message', event => {
        if (event.data?.channel !== frameChannel) return;
        if (window !== top && event.source === parent && typeof event.data.enabled === 'boolean') {
            applyEnabled(event.data.enabled);
        } else if (event.data.ready === true) {
            for (let i = 0; i < frames.length; i++) {
                if (frames[i] === event.source) sendState(frames[i]);
            }
        }
    });
    if (window !== top) {
        parent.postMessage({ channel: frameChannel, ready: true }, '*');
        return;
    }

    const host = location.hostname;
    const siteKey = 'site:' + host;
    const defaultOn = !excludedHosts.some(domain => host === domain || host.endsWith('.' + domain));
    const siteOn = () => GM_getValue(siteKey, defaultOn);
    let pageKey, pageListener;

    function sync() {
        applyEnabled(GM_getValue(pageKey, siteOn()));
        settings?.refresh();
    }

    function syncAddress() {
        const nextKey = 'page:' + location.href;
        if (pageKey !== nextKey) {
            settings?.dialog.close();
            if (pageListener !== undefined) GM_removeValueChangeListener(pageListener);
            pageKey = nextKey;
            pageListener = GM_addValueChangeListener(pageKey, sync);
        }
        sync();
    }

    function showSettings() {
        syncAddress();
        if (settings?.dialog.open) return;
        const mount = document.createElement('div');
        const shadow = mount.attachShadow({mode: 'closed'});
        const dialog = document.createElement('dialog');
        const css = document.createElement('style');
        css.textContent = `
            dialog {position:fixed; inset:0; margin:auto; width:min(350px,80vw); max-height:85vh;
                padding:24px; border:1px solid #ccd4da; border-radius:14px; color:#172731;
                background:white; box-shadow:0 12px 48px #1233; font:15px/1.5 system-ui,sans-serif;}
            dialog::backdrop {background:#08141d60} h2 {font-size:20px;margin:0}
            p {color:#54636c;overflow-wrap:anywhere;margin:4px 0 18px}
            label {display:flex;align-items:center;justify-content:space-between;gap:16px;margin:14px 0}
            select,button {font:inherit;padding:5px 10px;border:1px solid #a6b3ba;border-radius:6px;background:white;color:#172731}
            input {width:18px;height:18px} footer {display:flex;align-items:center;justify-content:space-between;margin-top:22px}
        `;
        function add(tag, text, parent = dialog) {
            const el = document.createElement(tag);
            el.textContent = text;
            parent.append(el);
            return el;
        }
        const title = add('h2', '视频控制设置');
        title.id = 'title';
        dialog.setAttribute('aria-labelledby', title.id);
        add('p', host);
        const site = add('input', '', add('label', '在此网站启用'));
        site.type = 'checkbox';
        const page = add('select', '', add('label', '仅当前网址'));
        for (const [value, label] of [['inherit','跟随网站'], ['on','启用'], ['off','停用']]) {
            page.add(new Option(label, value));
        }
        const footer = add('footer', '');
        const status = add('output', '', footer);
        add('button', '完成', footer).onclick = () => dialog.close();
        site.onchange = () => { GM_setValue(siteKey, site.checked); sync(); };
        page.onchange = () => {
            if (page.value === 'inherit') GM_deleteValue(pageKey);
            else GM_setValue(pageKey, page.value === 'on');
            sync();
        };
        settings = { dialog, refresh() {
            site.checked = siteOn();
            const override = GM_getValue(pageKey);
            page.value = override === undefined ? 'inherit' : override ? 'on' : 'off';
            status.value = active ? '当前页面已启用' : '当前页面已停用';
        }};
        dialog.addEventListener('close', () => {
            mount.remove();
            if (settings?.dialog === dialog) settings = undefined;
        }, {once:true});
        shadow.append(css, dialog);
        document.documentElement.append(mount);
        settings.refresh();
        dialog.showModal();
    }

    syncAddress();
    GM_addValueChangeListener(siteKey, sync);
    window.addEventListener('urlchange', syncAddress);
    window.addEventListener('pageshow', syncAddress);
    GM_registerMenuCommand('当前网页设置…', showSettings);
})();
