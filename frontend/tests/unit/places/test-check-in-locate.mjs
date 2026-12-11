// 打卡表单的验收（2026-12-11）：常量、closable / locked、sent_at payload、INACCURATE 文案与中日文案。
// 前端没有测试框架：不启动 React DOM，把 React 的 useState/useRef/useEffect 换成最小的同步实现来跑真实 hook；
// 网页定位用假的 navigator.geolocation、请求用假的 fetch；原生面板是纯函数直接调用。
// 运行：node --import ./scripts/support/json-modules.mjs --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/unit/places/test-check-in-locate.mjs
import assert from 'node:assert/strict';
import { createRequire, register } from 'node:module';
import { readFileSync } from 'node:fs';

// ---- 最小的同步 React 替身（必须在第一次以 ESM 方式 import React 之前换掉 hook） ----
const require = createRequire(import.meta.url);
const React = require('react');
let slots = [];
let cursor = 0;
let mounted = null;
const useSlot = (create) => {
    const index = cursor++;
    if (!(index in slots)) slots[index] = create();
    return slots[index];
};
React.useState = (initial) => {
    const item = useSlot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
    const setState = (change) => {
        item.value = typeof change === 'function' ? change(item.value) : change;
        if (mounted) mounted.render();
    };
    return [item.value, setState];
};
React.useRef = (initial) => useSlot(() => ({ current: initial }));
React.useEffect = () => undefined;

// 源码里按 Vite 的写法省略 .js 后缀（./geolocation、../i18n）；Node 需要补全，只为本测试进程注册解析钩子。
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\\.[cm]?js$/.test(specifier)) {
        try { return await nextResolve(specifier + '.js', context); } catch (e) { /* 再试目录入口 */ }
        try { return await nextResolve(specifier + '/index.js', context); } catch (e) { /* 交给 Node 报错 */ }
    }
    return nextResolve(specifier, context);
}`), import.meta.url);

const { t } = await import('../../../src/i18n/index.js');
const {
    CHECK_IN_FIX_MAX_AGE_MS, CHECK_IN_LOCATE_TIMEOUT_MS, CHECK_IN_MAX_ACCURACY_M
} = await import('../../../src/places/checkInSubmission.js');
const { checkInChromeSheet, checkInSheetAction } = await import('../../../src/places/checkInChromeSheet.js');
const { default: usePlaceCheckIn } = await import('../../../src/places/hooks/usePlaceCheckIn.js');
const zhMap = JSON.parse(readFileSync(new URL('../../../src/i18n/locales/zh-CN/map.json', import.meta.url), 'utf8'));
const jaMap = JSON.parse(readFileSync(new URL('../../../src/i18n/locales/ja/map.json', import.meta.url), 'utf8'));
const zhPlatform = JSON.parse(readFileSync(new URL('../../../src/i18n/locales/zh-CN/platform.json', import.meta.url), 'utf8'));
const jaPlatform = JSON.parse(readFileSync(new URL('../../../src/i18n/locales/ja/platform.json', import.meta.url), 'utf8'));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 打卡成功后 hook 会广播 foodmap:companion-fed；网页定位只需要 window 存在（不加载 Capacitor）
globalThis.window = { dispatchEvent: () => undefined };
const place = { id: 7, name: '老码头火锅' };
const validFix = (accuracy = 30) => ({ coords: { longitude: -0.12, latitude: 51.5, accuracy }, timestamp: Date.now() });

// ---- 常量：与后端（100 米在服务端判断）和验收标准一致 ----
assert.equal(CHECK_IN_MAX_ACCURACY_M, 50, '打卡精度要求 50 米');
assert.equal(CHECK_IN_LOCATE_TIMEOUT_MS, 15000, '定位最多等 15 秒');
assert.equal(CHECK_IN_FIX_MAX_AGE_MS, 10000, '给后端的判定留出余量：位置最多 10 秒前');

// ---- 原生玻璃面板：locked = !closable；旧调用方按是否 pending ----
{
    const base = { description: '', score: null, photos: [], pending: '', closable: true, error: '', receipt: null, retryRating: false };
    const sheet = (overrides) => checkInChromeSheet({ place, checkIn: { ...base, ...overrides } });
    assert.equal(sheet({}).locked, false, '空闲时可以关闭');
    assert.equal(sheet({ pending: 'locate', closable: true }).locked, false, '定位中可以关闭（关闭即取消）');
    assert.equal(sheet({ pending: 'submit', closable: false }).locked, true, '提交中锁定');
    assert.equal(sheet({ pending: 'photos', closable: false }).locked, true, '选图中锁定');
    assert.equal(sheet({ pending: 'submit', closable: true }).locked, false, 'locked 只看 closable');
    // 旧调用方没有 closable：= 是否 pending
    const legacyLocate = sheet({ pending: 'locate', closable: undefined });
    assert.equal(legacyLocate.locked, true, '旧调用方定位中锁定');
    assert.equal(sheet({ pending: '', closable: undefined }).locked, false);
    // pending 为 locate / submit 时按钮标题是“正在核验位置…”
    assert.equal(sheet({ pending: 'locate', closable: true }).actions[0].title, t('map:checkIn.submitting'));
    assert.equal(sheet({ pending: 'submit', closable: false }).actions[0].title, t('map:checkIn.submitting'));
    assert.equal(sheet({ pending: '' }).actions[0].title, t('map:checkIn.submit'));
    assert.equal(sheet({ pending: 'photos' }).actions[0].title, t('map:checkIn.submit'));
    assert.deepEqual(checkInSheetAction('submit'), { type: 'submit' });
}

// ---- 文案：距离 100 米（中日）、不够准 / 精确权限（中日） ----
{
    assert.equal(zhMap.checkIn.distance, '距离地点小于 100 米时可以打卡。');
    assert.match(jaMap.checkIn.distance, /100 m/, '日文同样是 100 m');
    assert.match(zhMap.checkIn.inaccurate, /\{\{accuracy\}\}/);
    assert.match(zhMap.checkIn.inaccurate, /\{\{required\}\}/);
    assert.match(jaMap.checkIn.inaccurate, /\{\{accuracy\}\}/);
    assert.match(jaMap.checkIn.inaccurate, /\{\{required\}\}/);
    assert.match(zhMap.checkIn.inaccurateUnknown, /\{\{required\}\}/);
    assert.match(jaMap.checkIn.inaccurateUnknown, /\{\{required\}\}/);
    assert.ok(zhPlatform.geolocation.inaccurate.includes('定位'));
    assert.ok(zhPlatform.geolocation.preciseDenied.includes('精确位置'));
    assert.ok(jaPlatform.geolocation.inaccurate.length > 0);
    assert.ok(jaPlatform.geolocation.preciseDenied.length > 0);
    const numeric = t('map:checkIn.inaccurate', { accuracy: 71, required: 50 });
    assert.match(numeric, /约 71 米/);
    assert.match(numeric, /50 米以内/);
    const unknown = t('map:checkIn.inaccurateUnknown', { required: 50 });
    assert.match(unknown, /打卡需要 50 米以内/);
    assert.equal(/约 \d+ 米/.test(unknown), false, '没有精度时不带数字');
}

// ---- 网页面板：关闭按钮跟着 closable，提交按钮文案跟着 pending ----
{
    const panel = readFileSync(new URL('../../../src/places/components/PlaceCheckInPanel.jsx', import.meta.url), 'utf8');
    assert.match(panel, /onClose=\{closable \? onClose : undefined\}/, '不可关闭时面板不响应关闭');
    assert.match(panel, /pending === 'submit' \|\| pending === 'locate' \? t\('map:checkIn\.submitting'\)/);
}

// ---- usePlaceCheckIn：跑真实 hook ----
function mountHook(props = {}) {
    const options = { sessionKey: 'session-1', placeId: 7, backendUrl: 'http://backend.test', token: 'token-1', ...props };
    slots = [];
    const harness = {
        view: null,
        render() {
            cursor = 0;
            harness.view = usePlaceCheckIn(options);
            return harness.view;
        }
    };
    mounted = harness;
    harness.render();
    return harness;
}

function installGeolocation({ permissionState = 'granted', autoFix = null } = {}) {
    const watchers = new Set();
    const status = {
        state: permissionState,
        addEventListener: () => undefined,
        removeEventListener: () => undefined
    };
    const geolocation = {
        watchPosition(ok, err) {
            const watcher = { ok, err };
            watchers.add(watcher);
            if (autoFix) ok(autoFix);
            return watchers.size;
        },
        clearWatch() {
            watchers.clear();
        }
    };
    Object.defineProperty(globalThis, 'navigator', {
        value: { geolocation, permissions: { query: async () => status } }, configurable: true, writable: true
    });
    return {
        watchers,
        emit(position) { for (const watcher of [...watchers]) watcher.ok(position); },
        fail(code, message) { for (const watcher of [...watchers]) watcher.err({ code, message }); }
    };
}

function installFetch(handler) {
    const original = globalThis.fetch;
    globalThis.fetch = handler;
    return () => { globalThis.fetch = original; };
}

// 第一段：成功提交的 payload 带 fix 和数字 sent_at；定位中可关闭，提交中不可关闭
{
    const fake = installGeolocation();
    let captured = null;
    const restoreFetch = installFetch(async (url, options) => {
        captured = { url, authorization: options.headers.Authorization, payload: JSON.parse(options.body.get('payload')) };
        return { ok: true, json: async () => ({ id: 'checkin-1', rating_saved: false, satiety: 1 }) };
    });
    try {
        const harness = mountHook();
        assert.equal(harness.view.open, true);
        assert.equal(harness.view.closable, true, '空闲时可关闭');
        const pending = harness.view.submit();
        await sleep(0);
        assert.equal(harness.view.pending, 'locate', '先定位');
        assert.equal(harness.view.closable, true, '定位中可以关闭');
        fake.emit(validFix(30));
        await pending;
        assert.equal(harness.view.pending, '');
        assert.equal(harness.view.receipt.id, 'checkin-1');
        assert.equal(harness.view.closable, true);
        assert.equal(captured.url, 'http://backend.test/places/7/check-ins');
        assert.equal(captured.authorization, 'Bearer token-1');
        assert.equal(captured.payload.fix.lat, 51.5);
        assert.equal(captured.payload.fix.accuracy, 30);
        assert.equal(captured.payload.fix.coordSystem, 'GCJ-02');
        assert.equal(captured.payload.fix.source, 'browser');
        assert.ok(Number.isFinite(captured.payload.fix.timestamp), 'fix.timestamp 是数字');
        assert.ok(Number.isFinite(captured.payload.sent_at), '带 fix 时同时带数字 sent_at');
        assert.ok(Math.abs(captured.payload.sent_at - Date.now()) < 5000);
        assert.match(captured.payload.request_id, /^[A-Za-z0-9_-]{16,80}$/);
    } finally {
        restoreFetch();
    }
}

// 第二段：请求进行中 pending = 'submit'、closable = false
{
    const fake = installGeolocation();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const restoreFetch = installFetch(() => gate);
    try {
        const harness = mountHook();
        const pending = harness.view.submit();
        await sleep(0);
        fake.emit(validFix(20));
        await sleep(0);
        assert.equal(harness.view.pending, 'submit');
        assert.equal(harness.view.closable, false, '提交中不可关闭');
        release({ ok: true, json: async () => ({ id: 'checkin-2', rating_saved: true }) });
        await pending;
        assert.equal(harness.view.pending, '');
        assert.equal(harness.view.closable, true);
    } finally {
        restoreFetch();
    }
}

// 第三段：重放（不带 fix）不带 sent_at，复用同一个 request_id
{
    const fake = installGeolocation();
    const payloads = [];
    const restoreFetch = installFetch(async (url, options) => {
        const payload = JSON.parse(options.body.get('payload'));
        payloads.push(payload);
        if (payloads.length === 1) throw new Error('网络断了');
        return { ok: true, json: async () => ({ id: 'checkin-3', rating_saved: true }) };
    });
    try {
        const harness = mountHook();
        const first = harness.view.submit();
        await sleep(0);
        fake.emit(validFix(25));
        await first;
        assert.ok(harness.view.error, '第一次失败的提示');
        assert.equal(payloads.length, 1);
        assert.ok(payloads[0].fix, '第一次带 fix');
        assert.ok(Number.isFinite(payloads[0].sent_at), '第一次带 sent_at');
        const second = harness.view.submit();
        await second;
        assert.equal(payloads.length, 2);
        assert.equal(payloads[1].request_id, payloads[0].request_id, '重放复用请求编号');
        assert.equal('fix' in payloads[1], false, '重放不带 fix');
        assert.equal('sent_at' in payloads[1], false, '重放不带 sent_at');
        assert.equal(harness.view.receipt.id, 'checkin-3');
    } finally {
        restoreFetch();
    }
}

// 第四段：定位不够准时表单文字用 inaccurate（精度向上取整）；没有精度用 inaccurateUnknown
{
    const realSetTimeout = globalThis.setTimeout;
    // 把打卡的 15 秒定位期限缩短到 5 毫秒，其余定时不变
    globalThis.setTimeout = (callback, ms, ...args) => realSetTimeout(callback, ms === CHECK_IN_LOCATE_TIMEOUT_MS ? 5 : ms, ...args);
    try {
        installGeolocation({ autoFix: validFix(70.4) });
        const harness = mountHook();
        await harness.view.submit();
        assert.match(harness.view.error, /约 71 米/, '70.4 米向上取整为 71');
        assert.match(harness.view.error, /50 米以内/);
        assert.equal(harness.view.pending, '');
        assert.equal(harness.view.closable, true, '定位失败后仍可关闭');

        installGeolocation({ autoFix: { coords: { longitude: -0.12, latitude: 51.5 }, timestamp: Date.now() } });
        const unknown = mountHook({ sessionKey: 'session-2' });
        await unknown.view.submit();
        assert.match(unknown.view.error, /打卡需要 50 米以内/);
        assert.equal(/约 \d+ 米/.test(unknown.view.error), false, '没有精度时不说约 N 米');
    } finally {
        globalThis.setTimeout = realSetTimeout;
    }
}

// 第五段：只有时间不对的位置不报不够准（沿用原归类）
{
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (callback, ms, ...args) => realSetTimeout(callback, ms === CHECK_IN_LOCATE_TIMEOUT_MS ? 5 : ms, ...args);
    try {
        installGeolocation({ autoFix: { coords: { longitude: -0.12, latitude: 51.5, accuracy: 10 }, timestamp: Date.now() + 5000 } });
        const harness = mountHook({ sessionKey: 'session-3' });
        await harness.view.submit();
        assert.equal(/现在定位不够准/.test(harness.view.error), false, '时间不对不是 INACCURATE');
        assert.ok(harness.view.error.length > 0);
    } finally {
        globalThis.setTimeout = realSetTimeout;
    }
}

console.log('check-in locate form, payload and copy tests passed');
