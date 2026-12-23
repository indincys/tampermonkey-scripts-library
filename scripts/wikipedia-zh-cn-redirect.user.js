// ==UserScript==
// @name         维基百科移动域名自动跳转&自动选择大陆简体
// @version      0.07
// @description  用于维基百科移动域名自动跳转为pc域名并且自动选择大陆简体，选择大陆简体版本仅限于检测到出现多中文版本的时候才会启用
// @namespace    https://greasyfork.org/en/users/30-opsomh
// @include      https://zh.m.wikipedia.org/*
// @include      https://zh.wikipedia.org/*
// @grant        none
// @inject-into  auto
// @run-at       document-start
// @license      MIT
// @downloadURL  https://raw.githubusercontent.com/indincys/tampermonkey-scripts-library/main/scripts/wikipedia-zh-cn-redirect.user.js
// @updateURL    https://raw.githubusercontent.com/indincys/tampermonkey-scripts-library/main/scripts/wikipedia-zh-cn-redirect.user.js
// ==/UserScript==

(function () {
    'use strict';
    const match = window.location.href.match(/^https:\/\/zh\.(.*?)wikipedia\.org\/([^/]+)\/(.*)$/);
    if (!match) return;
    const sub = match[1];
    const variant = match[2];
    if (sub === 'm.' || variant === 'zh-hans' || variant === 'zh') {
        window.stop();
        const target = window.location.href
            .replace(/^https:\/\/zh\.m\.wikipedia\.org\//, 'https://zh.wikipedia.org/')
            .replace(/wikipedia\.org\/[^/]+\//, 'wikipedia.org/zh-cn/');
        window.location.replace(target);
    }
})();
