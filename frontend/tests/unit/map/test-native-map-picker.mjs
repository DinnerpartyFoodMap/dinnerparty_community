// iOS 原生地图选点页的网页侧：桥接清洗、会话（ready 后才 attach、失败先收起）、控制器（模式、搜索、卡片、图钉门槛、
// 多选、回退、关闭只回调一次），以及与 Swift 源码的白名单对照。Swift 不在这里编译，真机检查见 native/doc/README.md。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const rootAttributes = new Map();
const storage = new Map();
globalThis.window = {
    innerWidth: 390, innerHeight: 844,
    addEventListener() { }, removeEventListener() { }, dispatchEvent() { },
    setTimeout, clearTimeout, setInterval, clearInterval
};
globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key)
};
globalThis.document = {
    visibilityState: 'visible',
    documentElement: {
        dataset: {},
        setAttribute: (key, value) => rootAttributes.set(key, value),
        removeAttribute: (key) => rootAttributes.delete(key),
        getAttribute: (key) => (rootAttributes.has(key) ? rootAttributes.get(key) : null)
    },
    body: {},
    addEventListener() { }, removeEventListener() { },
    querySelectorAll: () => [], elementFromPoint: () => null
};
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });

const {
    NATIVE_MAP_PICKER_PROTOCOL, NATIVE_MAP_PICKER_EVENTS, NATIVE_MAP_PICKER_ENTRY_KINDS, NATIVE_MAP_PICKER_LABEL_KEYS, NATIVE_MAP_PICKER_LIMITS,
    NativeMapPickerSession, sanitizePickerState, sanitizePickerEvent, sanitizePickerLabels
} = await import('../../../src/platform/nativeMapPicker.js');
const {
    NativeMapPickerController, pickerModeFor, pickerAllowsExternal, pointGate, buildSearchEntries, buildPlaceCard
} = await import('../../../src/map/nativeMapPicker.js');
const { NativeMapSession } = await import('../../../src/platform/nativeMap.js');
const { NativeMapView } = await import('../../../src/map/nativeMapView.js');
const { noteFrameDecisions, recentFrameDecision, resetFrameDecisions, PICK_FRAME_MAX_AGE_MS } = await import('../../../src/map/nativeMapFrames.js');
const { proposalPlaceRefs, pickedPlacePayload } = await import('../../../src/dinners/nativeDinnerRefs.js');

const tick = (n = 1) => new Promise((resolve) => setTimeout(resolve, n));
const flush = async () => { for (let i = 0; i < 6; i += 1) await tick(0); };

// ---- 模式 ----
assert.equal(pickerModeFor({ context: 'poster', onPickPoint: () => { } }), 'multi');
assert.equal(pickerModeFor({ context: 'manage', onPickPoint: () => { } }), 'point');
assert.equal(pickerModeFor({ context: 'dinner' }), 'place');
assert.equal(pickerAllowsExternal('dinner'), false);
assert.equal(pickerAllowsExternal('journey'), true);

// ---- 清洗 ----
const long = 'x'.repeat(500);
const state = sanitizePickerState({
    search: { query: long, entries: [
        { id: 's:0', kind: 'place', title: long, subtitle: 'a', detail: '1 km', badge: '高德地图' },
        { id: 'bad', kind: 'script', title: 'x' },
        { kind: 'place', title: 'no id' },
        ...Array.from({ length: 120 }, (_, i) => ({ id: `m:${i}`, kind: 'place', title: 't' }))
    ], visible: false },
    card: { id: 'p:1', title: 'A', actionTone: 'weird', actionEnabled: 'yes', extra: 1 },
    point: { visible: true, enabled: true, title: 'T', hint: 'H', extra: 1 },
    picked: { summary: 's', doneTitle: 'd', items: [{ id: 'picked:0', title: 'A' }, { title: 'no id' }] },
    tip: { id: 't1', text: 'hi', actionTitle: 'go' },
    unknown: true
});
assert.equal(state.search.query.length, NATIVE_MAP_PICKER_LIMITS.query);
assert.equal(state.search.entries.length, NATIVE_MAP_PICKER_LIMITS.entries);
assert.equal(state.search.entries[0].title.length, NATIVE_MAP_PICKER_LIMITS.text);
assert.ok(state.search.entries.every((entry) => NATIVE_MAP_PICKER_ENTRY_KINDS.includes(entry.kind)));
assert.equal(state.search.visible, false);
assert.equal(state.card.actionTone, 'primary');
assert.equal(state.card.actionEnabled, false);
assert.equal('extra' in state.card, false);
assert.equal(state.picked.items.length, 1);
assert.deepEqual(state.tip, { id: 't1', text: 'hi', actionTitle: 'go' });
assert.equal('unknown' in state, false);
assert.equal(sanitizePickerState({ card: null }).card, null);
assert.equal(sanitizePickerState({ tip: null }).tip, null);
assert.equal(sanitizePickerEvent({ type: 'evil' }), null);
assert.equal(sanitizePickerEvent({ type: 'selectResult' }), null);
assert.deepEqual(sanitizePickerEvent({ type: 'search', query: long }), { type: 'search', query: long.slice(0, NATIVE_MAP_PICKER_LIMITS.query) });
assert.deepEqual(sanitizePickerEvent({ type: 'submitSearch', query: long }), { type: 'submitSearch', query: long.slice(0, NATIVE_MAP_PICKER_LIMITS.query) });
{
    // 推荐语只给 recommendation 条目，截到 detail 上限
    const [recommendation, place] = sanitizePickerState({ search: { query: 'q', visible: true, entries: [
        { id: 'a:0', kind: 'recommendation', title: 'A', detail: '幽幽子特别推荐', badge: '匹配度 80%', reason: long },
        { id: 's:0', kind: 'place', title: 'B', reason: 'x' }
    ] } }).search.entries;
    assert.equal(recommendation.reason.length, NATIVE_MAP_PICKER_LIMITS.detail);
    assert.equal(recommendation.detail, '幽幽子特别推荐');
    assert.equal('reason' in place, false);
}
assert.deepEqual(Object.keys(sanitizePickerLabels({ close: '关闭', evil: 'x' })), ['close']);

// ---- 图钉门槛：只认本次运行里不久前的校准结论，境外总是可用 ----
resetFrameDecisions();
const guangzhou = { lng: 113.3245, lat: 23.1065 };
const paris = { lng: 2.35, lat: 48.85 };
assert.equal(pointGate(paris), 'ready');
assert.equal(pointGate(guangzhou, { calibrating: true }), 'checking');
assert.equal(pointGate(guangzhou, { calibrating: false }), 'failed');
noteFrameDecisions({ mainland: 'gcj' }, 1000);
assert.equal(recentFrameDecision('mainland', 1000 + PICK_FRAME_MAX_AGE_MS - 1), 'gcj');
assert.equal(recentFrameDecision('mainland', 1000 + PICK_FRAME_MAX_AGE_MS), null);
assert.equal(pointGate(guangzhou, { now: 2000 }), 'ready');
assert.equal(pointGate(guangzhou, { now: 1000 + PICK_FRAME_MAX_AGE_MS + 1 }), 'failed');

// ---- 搜索条目与卡片 ----
const empty = { loading: false, loaded: false, error: false, results: [] };
const emptyExternal = { loading: false, loaded: false, error: '', results: [] };
assert.deepEqual(buildSearchEntries({ query: '', site: empty, external: emptyExternal, allowExternal: true }), []);
const placesOnly = buildSearchEntries({ query: '鸡排', site: { ...empty, loaded: true, results: [{ id: 1, name: '鸡排店' }] }, external: emptyExternal, allowExternal: false });
assert.deepEqual(placesOnly.map((entry) => entry.id), ['site-heading', 's:0']);
const withExternal = buildSearchEntries({ query: '鸡排', site: { ...empty, loaded: true }, external: { ...emptyExternal, loaded: true, results: [{ id: 'amap_1', name: 'A', isMarked: false }] }, allowExternal: true });
assert.ok(withExternal.some((entry) => entry.id === 'e:0' && entry.badge));
assert.ok(withExternal.find((entry) => entry.id === 'external').disabled);
assert.ok(!withExternal.some((entry) => entry.id === 'site-empty'), '有高德结果时不说没有结果');
const failed = buildSearchEntries({ query: 'x', site: { ...empty, error: true }, external: emptyExternal, allowExternal: false });
assert.deepEqual(failed.map((entry) => entry.id), ['site-error', 'retry']);
const card = buildPlaceCard({ id: 7, name: '店', category: '小吃', address: '路', description: '**好吃**', rating_count: 0 }, {});
assert.equal(card.id, 'place:7');
assert.equal(card.detail, '好吃');
assert.equal(card.actionVisible, true);
assert.equal(buildPlaceCard({ id: 'amap_1', isMarked: false, name: 'P' }, { allowExternal: false }).actionVisible, false);
assert.equal(buildPlaceCard({ id: 7, name: '店' }, { picked: true }).actionTone, 'danger');
assert.equal(buildPlaceCard({ id: 7, name: '店', marker_only: true }, { loading: true }).actionEnabled, false);

// ---- 会话：等 ready 再交出 mapSessionId；关闭只回调一次 ----
class FakePickerPlugin {
    constructor({ protocol = NATIVE_MAP_PICKER_PROTOCOL, busy = 0, ready = true } = {}) {
        this.protocol = protocol; this.busy = busy; this.sendReady = ready;
        this.listeners = []; this.calls = []; this.resolveOpen = null;
    }
    async capabilities() { return { protocolVersion: this.protocol }; }
    async addListener(name, fn) { const handle = { name, fn, remove: () => { this.listeners = this.listeners.filter((h) => h !== handle); } }; this.listeners.push(handle); return handle; }
    emit(data) { for (const handle of this.listeners) handle.fn(data); }
    open(snapshot) {
        this.calls.push(['open', snapshot]);
        if (this.busy > 0) { this.busy -= 1; return Promise.reject(Object.assign(new Error('busy'), { code: 'BUSY' })); }
        this.snapshot = snapshot;
        if (this.sendReady) setTimeout(() => this.emit({ id: snapshot.id, type: 'ready' }), 1);
        return new Promise((resolve) => { this.resolveOpen = resolve; });
    }
    async update(args) { this.calls.push(['update', args]); }
    async close(args) { this.calls.push(['close', args]); this.resolveOpen?.({ id: args.id, action: 'closed' }); }
    dismissByUser() { this.resolveOpen?.({ id: this.snapshot.id, action: 'closed' }); }
}

{
    const plugin = new FakePickerPlugin({ busy: 2 });
    let closed = 0;
    const events = [];
    const session = new NativeMapPickerSession({ plugin, retryDelay: 1, onEvent: (event) => events.push(event), onClosed: () => { closed += 1; } });
    await session.open({ mode: 'multi', title: 'T', labels: { close: '关闭' }, theme: { dark: true, primary: '#ff0000' } });
    assert.equal(plugin.calls.filter((call) => call[0] === 'open').length, 3, 'BUSY 时重试');
    assert.equal(plugin.snapshot.mode, 'multi');
    assert.equal(plugin.snapshot.mapSessionId, session.mapSessionId);
    assert.equal(plugin.snapshot.theme.primary, '#ff0000');
    plugin.emit({ id: 'other', type: 'search', query: 'x' });
    plugin.emit({ id: session.id, type: 'search', query: 'x' });
    assert.deepEqual(events, [{ type: 'search', query: 'x' }]);
    await session.close();
    await session.close();
    await flush();
    assert.equal(closed, 1);
}
{
    const plugin = new FakePickerPlugin({ protocol: 99 });
    const session = new NativeMapPickerSession({ plugin, onEvent() { }, onClosed() { } });
    await assert.rejects(session.open({ mode: 'point' }));
}

// ---- hosted 地图会话：attach 带 host 与预定的 sessionId；不动主地图的透明页面 ----
class FakeMapPlugin {
    constructor() { this.calls = []; this.listeners = []; }
    async capabilities() { return { protocolVersion: 1, available: true }; }
    async addListener(name, fn) { const handle = { name, fn, remove: () => { } }; this.listeners.push(handle); return handle; }
    emit(name, data) { for (const handle of this.listeners) if (handle.name === name) handle.fn(data); }
    async attach(args) { this.calls.push(['attach', args]); return { ready: true, camera: { lng: args.lng, lat: args.lat, zoom: args.zoom, width: 390, height: 844, phase: 'end' } }; }
    async search() { return { results: [] }; }
    async dispose(args) { this.calls.push(['dispose', args]); return { disposed: true }; }
    async setCamera(args) { this.calls.push(['setCamera', args]); return { camera: null }; }
    async setNodes(args) { this.calls.push(['setNodes', args]); return {}; }
    async setStyle() { return {}; }
    async setSelected(args) { this.calls.push(['setSelected', args]); return {}; }
    async setOverlays(args) { this.calls.push(['setOverlays', args]); return {}; }
    async setAppearance() { return {}; }
    async setTouch() { throw new Error('hosted map must not route touches'); }
    async setInsets() { throw new Error('hosted map must not send insets'); }
}
{
    rootAttributes.set('data-native-map', '');
    const mapPlugin = new FakeMapPlugin();
    const session = new NativeMapSession({ plugin: mapPlugin, host: 'picker', sessionId: 'map-picker-1' });
    const view = new NativeMapView(null, { center: [113.3, 23.1], zoom: 15, session, hosted: true });
    await view.ready;
    const attach = mapPlugin.calls.find((call) => call[0] === 'attach')[1];
    assert.equal(attach.host, 'picker');
    assert.equal(attach.sessionId, 'map-picker-1');
    view.destroy();
    await flush();
    assert.ok(rootAttributes.has('data-native-map'), 'hosted 地图收起时不去掉主地图的透明页面');
    await assert.rejects(new NativeMapSession({ plugin: mapPlugin, host: 'picker' }).start({ lng: 1, lat: 1, zoom: 3 }));
}

// ---- 控制器 ----
function fakeStore() {
    const listeners = new Set();
    return {
        band: { kind: 'leaf' }, overlay: null, removed: [],
        logicalZoomAt: (zoom) => zoom,
        setView: () => false, isBandChange: () => false,
        allAsync: async () => [{ id: 1, name: '一号店', longitude: 113.3, latitude: 23.1, marker_only: true }],
        subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        setOverlay(data) { this.overlay = data; return true; },
        remove(place) { this.removed.push(place); },
        dispose() { this.disposed = true; }
    };
}
function fakeLayer() {
    return {
        updates: [], selected: null, destroyed: false,
        update(args) { this.updates.push(args); },
        setSelectedKey(key) { this.selected = key; },
        getClusterInfo: async () => ({ expansionZoom: 30, aggregateOnly: false }),
        getClusterMembers: async () => [{ id: 2, name: '二号店', longitude: 113.3, latitude: 23.1 }, { aggregate: true }],
        destroy() { this.destroyed = true; }
    };
}
function fakeMap(center = guangzhou) {
    const handlers = new Map();
    return {
        center: { ...center }, zoom: 15, calibrating: null, destroyed: false, calls: [],
        ready: Promise.resolve(),
        on: (type, fn) => { if (!handlers.has(type)) handlers.set(type, new Set()); handlers.get(type).add(fn); },
        off: (type, fn) => handlers.get(type)?.delete(fn),
        emit: (type) => { for (const fn of handlers.get(type) || []) fn({}); },
        getCenter() { return { lng: this.center.lng, lat: this.center.lat, getLng: () => this.center.lng, getLat: () => this.center.lat }; },
        getZoom() { return this.zoom; },
        getZooms: () => [3, 20],
        getBounds() { return { getSouthWest: () => ({ lng: 113, lat: 23 }), getNorthEast: () => ({ lng: 114, lat: 24 }) }; },
        setZoomAndCenter(zoom, point) { this.calls.push(['camera', zoom, point]); this.zoom = zoom; },
        add() { }, remove() { }, _scheduleOverlaySync() { },
        destroy() { this.destroyed = true; }
    };
}

// AI 推荐替身：鸡排店（站内结果里也有）与十一号店，带 AI 读出的筛选
const aiResult = () => ({
    filter: { tags: ['炸鸡'] },
    recommendations: [
        { place: { id: 9, name: '鸡排店', longitude: 113.31, latitude: 23.11, category: '小吃', per_person_cost: 25 }, match_percent: 87, distance_km: 0.5, reason: '外皮酥脆，排队的人多' },
        { place: { id: 11, name: '十一号店', longitude: 113.35, latitude: 23.15 }, score: 0.6, distance_km: 2.4, reason: '离地图中心不远' },
        { place: null, reason: '没有地点的推荐不显示' }
    ]
});

function makeController({ mode = 'point', allowExternal = true, token = 'tok', map = fakeMap(), picked = [], openFails = false, details = {}, ai = aiResult } = {}) {
    const plugin = new FakePickerPlugin({ ready: !openFails });
    const calls = { pickPlace: [], pickPoint: [], remove: [], close: 0, fallback: 0 };
    const layer = fakeLayer();
    const store = fakeStore();
    const searches = [];
    const controller = new NativeMapPickerController({
        backendUrl: 'https://api.test', token, mode, allowExternal, title: '选择位置', center: guangzhou, initialView: null,
        pickedPlaces: picked, appearance: { dark: false, muted: false }, theme: { dark: false }, glass: true, labels: { close: '关闭' },
        callbacks: {
            onPickPlace: (place) => calls.pickPlace.push(place), onPickPoint: (point) => calls.pickPoint.push(point),
            onRemovePickedPlace: (place) => calls.remove.push(place), onClose: () => { calls.close += 1; }, onFallback: () => { calls.fallback += 1; }
        },
        deps: {
            createPickerSession: (handlers) => new NativeMapPickerSession({ ...handlers, plugin, retryDelay: 1 }),
            createMapSession: (args) => ({ args }),
            createMap: () => map,
            createLayer: () => layer,
            tileSource: () => ({ manifest: null, start: async () => { }, refresh: async () => { }, onLimited: () => () => { }, prefetchLeafAt() { } }),
            createStore: () => store,
            searchSite: async (base, args) => { searches.push(['site', args]); return [{ id: 9, name: '鸡排店', longitude: 113.31, latitude: 23.11, distance_km: 0.5 }]; },
            searchExternal: async (base, args) => { searches.push(['external', args]); return [{ id: 'B1', name: '高德鸡排', longitude: 113.32, latitude: 23.12 }]; },
            searchAi: async (base, args) => { searches.push(['ai', args]); return ai(args); },
            fetchOverlay: async () => ({ places: [] }),
            locate: async () => ({ lng: 113.4, lat: 23.2 }),
            detailLoader: { load: async (base, tok, id) => (id in details ? details[id] : { id, name: `店${id}`, longitude: 113.3, latitude: 23.1, description: '描述' }) },
            // 防抖与视野计时缩短；提示的计时保持原样（unref：不拖住进程退出）
            setTimeout: (fn, ms) => { const id = setTimeout(fn, ms >= 1000 ? ms : Math.min(ms, 2)); id.unref?.(); return id; },
            clearTimeout: (id) => clearTimeout(id)
        }
    });
    return { controller, plugin, calls, layer, store, map, searches };
}
const lastState = (plugin) => plugin.calls.filter((call) => call[0] === 'update').at(-1)?.[1].state;
const send = (plugin, event) => plugin.emit({ id: plugin.snapshot.id, ...event });

// point：图钉在校准有结论时可用，交出店铺坐标
{
    resetFrameDecisions();
    noteFrameDecisions({ mainland: 'gcj' });
    const { controller, plugin, calls, layer } = makeController();
    await controller.start();
    await flush();
    assert.ok(layer.updates.length > 0, '标记交给原生标记层');
    let ui = lastState(plugin);
    assert.equal(ui.point.visible, true);
    assert.equal(ui.point.enabled, true);
    send(plugin, { type: 'useCenter' });
    assert.deepEqual(calls.pickPoint, [guangzhou]);
    // 点标记：快照地点先显示卡片（loading），补全后才能选
    controller._onPlaceClick({ id: 1, name: '一号店', longitude: 113.3, latitude: 23.1, marker_only: true });
    ui = lastState(plugin);
    assert.equal(ui.card.loading, true);
    assert.equal(ui.point.visible, false, '卡片出现时图钉条收起');
    await flush();
    ui = lastState(plugin);
    assert.equal(ui.card.loading, false);
    assert.equal(ui.card.detail, '描述');
    send(plugin, { type: 'cardAction' });
    await flush();
    assert.equal(calls.pickPlace.length, 1);
    assert.equal(calls.pickPlace[0].marker_only, undefined, '交出补全后的地点');
    await controller.close();
    await flush();
    assert.equal(calls.close, 0, '宿主关掉时不回调 onClose');
    assert.ok(plugin.calls.some((call) => call[0] === 'close'));
}

// 校准没结论：按钮不可用，提示一次并可改用高德
{
    resetFrameDecisions();
    const { controller, plugin, calls } = makeController();
    await controller.start();
    await flush();
    const ui = lastState(plugin);
    assert.equal(ui.point.enabled, false);
    assert.ok(ui.tip?.actionTitle, '给出改用高德');
    send(plugin, { type: 'useCenter' });
    assert.equal(calls.pickPoint.length, 0);
    send(plugin, { type: 'tipAction', tipId: ui.tip.id });
    await flush();
    assert.equal(calls.fallback, 1);
    assert.equal(calls.close, 0);
    assert.ok(plugin.calls.some((call) => call[0] === 'close'), '回退前先收起原生页');
}

// place（聚餐）：不查高德、高德条目不能选；补全失败（429 等仍是 marker_only）不交出
{
    resetFrameDecisions();
    noteFrameDecisions({ mainland: 'gcj' });
    const { controller, plugin, calls, searches } = makeController({ mode: 'place', allowExternal: false, details: { 5: null } });
    await controller.start();
    await flush();
    assert.equal(lastState(plugin).point.visible, false);
    send(plugin, { type: 'search', query: '鸡排' });
    await tick(10); await flush();
    let ui = lastState(plugin);
    assert.ok(ui.search.entries.some((entry) => entry.id === 's:0'));
    assert.ok(!ui.search.entries.some((entry) => entry.id === 'external'), '聚餐不出现查高德按钮');
    send(plugin, { type: 'selectResult', itemId: 'external' });
    await flush();
    assert.ok(!searches.some((call) => call[0] === 'external'));
    send(plugin, { type: 'selectResult', itemId: 's:0' });
    await flush();
    ui = lastState(plugin);
    assert.equal(ui.card.title, '鸡排店');
    assert.equal(ui.search.visible, false, '选了结果后收起列表');
    send(plugin, { type: 'cardAction' });
    await flush();
    assert.equal(calls.pickPlace.at(-1).id, 9);
    // 已删除的地点：从地图去掉，不交出
    controller._onPlaceClick({ id: 5, name: '没了', longitude: 113.3, latitude: 23.1, marker_only: true });
    await flush();
    assert.equal(lastState(plugin).card, null);
    await controller.close();
}

// place（聚餐）+ 登录：打字只有站内结果和一句提示；键盘「搜索」才发起 AI 推荐（同一个词一次），
// 推荐排在最前、站内结果去掉已推荐的店，点推荐选中这家店；换词后旧推荐作废
{
    resetFrameDecisions();
    noteFrameDecisions({ mainland: 'gcj' });
    const { controller, plugin, calls, searches } = makeController({ mode: 'place', allowExternal: false });
    await controller.start();
    await flush();
    send(plugin, { type: 'search', query: '鸡排' });
    await tick(10); await flush();
    let ui = lastState(plugin);
    assert.ok(!searches.some((call) => call[0] === 'ai'), '打字不发起 AI 推荐');
    assert.deepEqual(ui.search.entries.map((entry) => entry.id), ['site-heading', 's:0', 'ai-hint']);
    assert.equal(ui.search.entries.at(-1).title, '点键盘上的“搜索”，幽幽子帮你挑几家');
    send(plugin, { type: 'submitSearch', query: '鸡排' });
    ui = lastState(plugin);
    assert.equal(ui.search.entries[0].id, 'ai-loading');
    assert.equal(ui.search.entries[0].title, '少女觅食中');
    assert.ok(!ui.search.entries.some((entry) => entry.id === 'ai-hint'), '推荐进行中不再提示');
    await flush();
    const aiCalls = searches.filter((call) => call[0] === 'ai');
    assert.equal(aiCalls.length, 1);
    assert.equal(aiCalls[0][1].q, '鸡排');
    assert.equal(aiCalls[0][1].token, 'tok');
    assert.equal(aiCalls[0][1].limit, 5);
    assert.deepEqual(aiCalls[0][1].center, guangzhou);
    assert.deepEqual(aiCalls[0][1].bounds, { minLng: 113, minLat: 23, maxLng: 114, maxLat: 24 });
    ui = lastState(plugin);
    // 鸡排店已在推荐里：站内结果只剩它一家，整段不显示；也不显示「没有结果」
    assert.deepEqual(ui.search.entries.map((entry) => entry.id), ['ai-filter', 'a:0', 'a:1']);
    assert.equal(ui.search.entries[0].title, '推荐已按你的要求筛选：炸鸡');
    const [, first, second] = ui.search.entries;
    assert.equal(first.kind, 'recommendation');
    assert.equal(first.title, '鸡排店');
    assert.equal(first.detail, '幽幽子特别推荐 1/2');
    assert.equal(first.badge, '匹配度 87%');
    assert.equal(first.subtitle, '小吃 · 人均约 25 元 · 距地图中心 500 米');
    assert.equal(first.reason, '外皮酥脆，排队的人多');
    assert.equal(second.badge, '匹配度 60%');
    assert.equal(second.subtitle, '距地图中心 2.4 公里');
    send(plugin, { type: 'submitSearch', query: '鸡排' });
    await flush();
    assert.equal(searches.filter((call) => call[0] === 'ai').length, 1, '同一个词不重复推荐');
    send(plugin, { type: 'selectResult', itemId: 'a:1' });
    await flush();
    ui = lastState(plugin);
    assert.equal(ui.card.title, '十一号店');
    assert.equal(ui.search.visible, false, '选了推荐后收起列表');
    send(plugin, { type: 'cardAction' });
    await flush();
    assert.equal(calls.pickPlace.at(-1).id, 11);
    // 换词：旧推荐作废，回到提示
    send(plugin, { type: 'search', query: '火锅' });
    await tick(10); await flush();
    ui = lastState(plugin);
    assert.ok(!ui.search.entries.some((entry) => entry.kind === 'recommendation'));
    assert.equal(ui.search.entries.at(-1).id, 'ai-hint');
    // 直接按「搜索」：站内搜索不等防抖，与推荐同时开始；推荐慢于换词时作废
    let release;
    const { controller: slow, plugin: slowPlugin, searches: slowSearches } = makeController({
        mode: 'place', allowExternal: false, ai: () => new Promise((resolve) => { release = resolve; })
    });
    await slow.start();
    await flush();
    send(slowPlugin, { type: 'submitSearch', query: '烧烤' });
    assert.deepEqual(slowSearches.map((call) => [call[0], call[1].q]), [['site', '烧烤'], ['ai', '烧烤']]);
    send(slowPlugin, { type: 'search', query: '烧烤店' });
    release(aiResult());
    await tick(10); await flush();
    assert.ok(!lastState(slowPlugin).search.entries.some((entry) => entry.kind === 'recommendation'), '换词后旧推荐不显示');
    assert.ok(slowSearches.find((call) => call[0] === 'ai')[1].signal.aborted, '换词时取消推荐请求');
    // 推荐失败：只是没有推荐，站内结果照常
    const { controller: failing, plugin: failingPlugin } = makeController({ mode: 'place', allowExternal: false, ai: async () => { throw new Error('503'); } });
    await failing.start();
    await flush();
    const warn = console.warn;
    console.warn = () => { };
    send(failingPlugin, { type: 'submitSearch', query: '鸡排' });
    await tick(10); await flush();
    console.warn = warn;
    assert.deepEqual(lastState(failingPlugin).search.entries.map((entry) => entry.id), ['site-heading', 's:0']);
    await controller.close();
    await slow.close();
    await failing.close();
}

// 没登录的聚餐选点、海报多选、选位置：没有 AI 推荐，也不提示
for (const options of [{ mode: 'place', allowExternal: false, token: '' }, { mode: 'multi' }, { mode: 'point' }]) {
    resetFrameDecisions();
    noteFrameDecisions({ mainland: 'gcj' });
    const { controller, plugin, searches } = makeController(options);
    await controller.start();
    await flush();
    send(plugin, { type: 'submitSearch', query: '鸡排' });
    await tick(10); await flush();
    assert.ok(!searches.some((call) => call[0] === 'ai'), `${options.mode} 不发起推荐`);
    assert.ok(!lastState(plugin).search.entries.some((entry) => entry.id.startsWith('ai')), `${options.mode} 没有推荐条目`);
    await controller.close();
}

// multi（海报）：已选地点切换成取消选择；完成后由原生收起，回调一次 onClose
{
    resetFrameDecisions();
    const picked = [{ id: 3, name: '三号店', longitude: 113.3, latitude: 23.1 }];
    const { controller, plugin, calls } = makeController({ mode: 'multi', picked });
    await controller.start();
    await flush();
    let ui = lastState(plugin);
    assert.equal(ui.picked.items.length, 1);
    assert.match(ui.picked.doneTitle, /1/);
    controller._onPlaceClick({ id: 3, name: '三号店', longitude: 113.3, latitude: 23.1 });
    ui = lastState(plugin);
    assert.equal(ui.card.actionTone, 'danger');
    send(plugin, { type: 'cardAction' });
    assert.equal(calls.remove.length, 1);
    send(plugin, { type: 'removePicked', itemId: 'picked:0' });
    assert.equal(calls.remove.length, 2);
    controller.setPickedPlaces([]);
    assert.equal(lastState(plugin).picked.items.length, 0);
    plugin.dismissByUser();
    await flush();
    assert.equal(calls.close, 1);
    plugin.dismissByUser();
    await flush();
    assert.equal(calls.close, 1, 'onClose 只回调一次');
}

// 打开失败（原生页不发 ready）：先收起再回退
{
    const { controller, plugin, calls } = makeController({ openFails: true });
    const started = controller.start();
    await started;
    assert.equal(calls.fallback, 1);
    assert.ok(plugin.calls.some((call) => call[0] === 'close'));
    assert.equal(calls.close, 0);
}

// 聚合点到最大缩放仍拆不开：列出成员（匿名点不进列表）
{
    resetFrameDecisions();
    const map = fakeMap();
    map.zoom = 20;
    const { controller, plugin } = makeController({ map });
    await controller.start();
    await flush();
    await controller._onClusterClick({ key: 'c1', coordinate: [113.3, 23.1], dataRevision: 1 });
    await flush();
    const ui = lastState(plugin);
    assert.equal(ui.search.entries[0].id, 'members-heading');
    assert.deepEqual(ui.search.entries.filter((entry) => entry.kind === 'place').map((entry) => entry.id), ['m:0']);
    await controller.close();
}

// ---- 聚餐提案的地点关联 ----
{
    assert.deepEqual(proposalPlaceRefs([{ index: 2, id: 8, name: '店' }], ['', ' ', '店']), [{ name: '店', id: 8, index: 0 }]);
    assert.deepEqual(proposalPlaceRefs([{ index: 0, id: 8, name: '旧名' }], ['新名']), [], '手改过的不再关联');
    assert.deepEqual(proposalPlaceRefs([{ index: 5, id: 8, name: '店' }, { index: 0, id: -1, name: '店' }], ['店']), []);
    assert.deepEqual(pickedPlacePayload({ id: 4, name: '店' }), { place: '店', placeId: 4 });
    assert.deepEqual(pickedPlacePayload({ id: 'amap_1', isMarked: false, name: '高德' }), { place: '高德', placeId: null });
    assert.deepEqual(pickedPlacePayload(null), { place: null, placeId: null });
}

// ---- 与 Swift 源码对照 ----
const swift = readFileSync(new URL('../../../ios/App/App/NativeMapPickerPlugin.swift', import.meta.url), 'utf8');
const swiftList = (name) => {
    const match = swift.match(new RegExp(`static let ${name}: (?:Set<String>|\\[String\\]) = \\[([^\\]]*)\\]`));
    assert.ok(match, `Swift 缺少 ${name}`);
    return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
};
assert.match(swift, new RegExp(`static let protocolVersion = ${NATIVE_MAP_PICKER_PROTOCOL}\\b`));
assert.deepEqual(swiftList('events'), [...NATIVE_MAP_PICKER_EVENTS].sort());
assert.deepEqual(swiftList('entryKinds'), [...NATIVE_MAP_PICKER_ENTRY_KINDS].sort());
assert.deepEqual(swiftList('labelKeys'), [...NATIVE_MAP_PICKER_LABEL_KEYS].sort());
for (const [key, value] of Object.entries(NATIVE_MAP_PICKER_LIMITS)) {
    assert.match(swift, new RegExp(`static let ${key}Limit = ${value}\\b`), `Swift 上限 ${key}`);
}
const mapSwift = readFileSync(new URL('../../../ios/App/App/NativeMapPlugin.swift', import.meta.url), 'utf8');
assert.match(mapSwift, /"picker"/, 'NativeMapPlugin 认 host: picker');
const pbx = readFileSync(new URL('../../../ios/App/App.xcodeproj/project.pbxproj', import.meta.url), 'utf8');
assert.ok(pbx.includes('NativeMapPickerPlugin.swift'), 'Swift 文件加入 Xcode 工程');
const patch = readFileSync(new URL('../../../scripts/patch-native-projects.mjs', import.meta.url), 'utf8');
assert.ok(patch.includes('NativeMapPickerPlugin.swift'), 'Swift 文件登记在 patch-native-projects.mjs');
const bridge = readFileSync(new URL('../../../ios/App/App/FoodMapBridgeViewController.swift', import.meta.url), 'utf8');
assert.ok(bridge.includes('NativeMapPickerPlugin()'), '根控制器注册选点页插件');
// 选点页不能用 .fullScreen：下面的页面被移出窗口，回来时聚餐详情页的 .task 重新读取并覆盖刚选好的地点
assert.match(swift, /modalPresentationStyle = \.overFullScreen/);
assert.doesNotMatch(swift, /modalPresentationStyle = \.fullScreen\b/);
const dinnerSwift = readFileSync(new URL('../../../ios/App/App/NativeDinnerPlugin.swift', import.meta.url), 'utf8');
assert.match(dinnerSwift, /try apply\(payload, resetDrafts: draftRevision != loadRevision\)/, '详情页重新出现时的读取不覆盖草稿');
assert.match(dinnerSwift, /resignFirstResponder/, '选点前先收起键盘');
// 键盘「搜索」发 submitSearch；推荐卡片画出推荐语
assert.match(swift, /model\.send\("submitSearch"/);
assert.match(swift, /case "recommendation":/);
assert.match(swift, /entry\.reason/);

console.log('Native map picker passed: bridge whitelist, session ready/close, hosted map session, controller modes (point gate, places only, multi), fallback, cluster members, dinner refs, Swift contract.');
