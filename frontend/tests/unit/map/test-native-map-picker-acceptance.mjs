// 独立验收：iOS 原生地图选点页（网页侧）+ 聚餐提案地点关联。
// 用例按需求接口/验收标准分组：桥接清洗与会话、hosted 地图会话、hosted 视图、校准结论、控制器
// （模式、图钉门槛、搜索防抖、快照地点补全、聚餐只选站内、海报多选、回退、关闭、聚合成员）、聚餐地点关联。
// 纯 Node；Swift 不编译，真机检查见 native/doc/README.md。
import assert from 'node:assert/strict';

// ---- 最小 DOM（与 test-native-map.mjs 同一写法，只提供被测模块用到的部分） ----
const rootAttributes = new Map();
const storage = new Map();
globalThis.window = {
    innerWidth: 390,
    innerHeight: 844,
    addEventListener() { },
    removeEventListener() { },
    dispatchEvent() { },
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
    addEventListener() { },
    removeEventListener() { },
    querySelectorAll: () => [],
    elementFromPoint: () => null
};
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '', pointerEvents: 'auto' });

const {
    NATIVE_MAP_PICKER_PROTOCOL, NATIVE_MAP_PICKER_MODES, NATIVE_MAP_PICKER_EVENTS, NATIVE_MAP_PICKER_ENTRY_KINDS,
    NATIVE_MAP_PICKER_LABEL_KEYS, NATIVE_MAP_PICKER_LIMITS,
    NativeMapPickerSession, sanitizePickerState, sanitizePickerEvent, sanitizePickerLabels, canUseNativeMapPicker
} = await import('../../../src/platform/nativeMapPicker.js');
const { NativeMapSession } = await import('../../../src/platform/nativeMap.js');
const { NativeMapView } = await import('../../../src/map/nativeMapView.js');
const {
    noteFrameDecisions, recentFrameDecision, resetFrameDecisions, PICK_FRAME_MAX_AGE_MS
} = await import('../../../src/map/nativeMapFrames.js');
const {
    NativeMapPickerController, pickerModeFor, pickerAllowsExternal, pointGate, buildSearchEntries, buildPlaceCard
} = await import('../../../src/map/nativeMapPicker.js');
const { pickedPlacePayload, proposalPlaceRefs } = await import('../../../src/dinners/nativeDinnerRefs.js');

const LIMITS = NATIVE_MAP_PICKER_LIMITS;
const flush = async (rounds = 8) => { for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`ok - ${name}`);
    } catch (error) {
        failures.push({ name, error });
        console.error(`not ok - ${name}`);
    }
}

// =====================================================================================
// A. 桥接：导出、清洗、会话、能力判断
// =====================================================================================

await test('A 导出协议常量', () => {
    assert.equal(NATIVE_MAP_PICKER_PROTOCOL, 1);
    assert.deepEqual([...NATIVE_MAP_PICKER_MODES], ['point', 'place', 'multi']);
    // 2026-11-30：加了 AI 推荐卡片（recommendation）与键盘「搜索」（submitSearch）
    assert.deepEqual([...NATIVE_MAP_PICKER_ENTRY_KINDS], ['heading', 'place', 'recommendation', 'loading', 'message', 'error', 'button']);
    assert.deepEqual([...NATIVE_MAP_PICKER_EVENTS].sort(), [
        'ready', 'search', 'submitSearch', 'clearSearch', 'selectResult', 'cardAction', 'dismissCard',
        'useCenter', 'tipAction', 'locate', 'removePicked'
    ].sort());
    assert.deepEqual([...NATIVE_MAP_PICKER_LABEL_KEYS].sort(), [
        'close', 'searchPlaceholder', 'clearSearch', 'locate', 'locating', 'pickedTitle', 'pickedEmpty', 'remove', 'pinLabel'
    ].sort());
    for (const [key, value] of Object.entries(LIMITS)) {
        assert.ok(Number.isSafeInteger(value) && value > 0, `LIMITS.${key} 应为正整数`);
    }
    assert.ok(LIMITS.entries >= 1 && LIMITS.picked >= 1);
});

await test('A sanitizePickerState 白名单、截断、条目/卡片/提示边界', () => {
    const long = 'x'.repeat(500);
    const entries = [
        {
            id: 's:0', kind: 'place', title: long, subtitle: long, detail: long, badge: long,
            disabled: true, evil: 'drop', count: 7
        },
        { id: '', kind: 'place', title: '空 id' },
        { kind: 'place', title: '没有 id' },
        { id: 'bad-kind', kind: 'script', title: '非法 kind' },
        { id: 'n', kind: 'place', title: 123 }
    ];
    while (entries.length < LIMITS.entries + 20) {
        entries.push({ id: `m:${entries.length}`, kind: 'place', title: 't' });
    }
    const state = sanitizePickerState({
        search: { query: long, visible: false, entries },
        card: {
            id: 'c1', title: long, subtitle: long, caption: long, detail: long, actionTitle: long,
            actionTone: 'danger', actionEnabled: true, actionVisible: false, loading: true, evil: 'drop'
        },
        point: { visible: true, enabled: false, busy: true, title: long, hint: long, evil: 'drop' },
        picked: {
            summary: long, doneTitle: long,
            items: [{ id: 'picked:0', title: long, subtitle: long, evil: 'drop' }, { title: '没有 id' }, null]
        },
        locating: true,
        tip: { id: 'tip-1', text: long, actionTitle: long, evil: 'drop' },
        evil: 'drop'
    });

    assert.deepEqual(Object.keys(state).sort(), ['card', 'locating', 'picked', 'point', 'search', 'tip']);
    assert.equal(state.search.query.length, LIMITS.query);
    assert.equal(state.search.visible, false);
    assert.equal(state.search.entries.length, LIMITS.entries, 'entries 截到上限');
    assert.equal(state.search.entries[0].id, 's:0');
    assert.equal(state.search.entries[0].title.length, LIMITS.text);
    assert.ok(state.search.entries[0].subtitle.length <= LIMITS.text);
    assert.ok(state.search.entries[0].detail.length <= LIMITS.detail);
    assert.ok(state.search.entries[0].badge.length <= LIMITS.text);
    assert.equal(state.search.entries[0].disabled, true);
    assert.equal('evil' in state.search.entries[0], false);
    assert.ok(state.search.entries.every((entry) => NATIVE_MAP_PICKER_ENTRY_KINDS.includes(entry.kind)));
    assert.equal(state.search.entries[1].id, 'n', '空 id / 没 id / 非法 kind 都被丢弃');
    assert.equal(state.search.entries[1].title, '');

    assert.equal(state.card.title.length, LIMITS.title);
    assert.ok(state.card.subtitle.length <= LIMITS.text);
    assert.ok(state.card.caption.length <= LIMITS.text);
    assert.equal(state.card.detail.length, LIMITS.detail);
    assert.equal(state.card.actionTitle.length, LIMITS.title);
    assert.equal(state.card.actionTone, 'danger');
    assert.equal(state.card.actionEnabled, true);
    assert.equal(state.card.actionVisible, false);
    assert.equal(state.card.loading, true);
    assert.equal('evil' in state.card, false);

    assert.equal(state.point.visible, true);
    assert.equal(state.point.enabled, false);
    assert.equal(state.point.busy, true);
    assert.equal(state.point.title.length, LIMITS.title);
    assert.ok(state.point.hint.length <= LIMITS.text);
    assert.equal('evil' in state.point, false);

    assert.equal(state.picked.items.length, 1);
    assert.equal(state.picked.items[0].title.length, LIMITS.title);
    assert.ok(state.picked.doneTitle.length <= LIMITS.title);
    assert.equal('evil' in state.picked.items[0], false);
    assert.equal(state.locating, true);
    assert.equal(state.tip.text.length, LIMITS.detail);
    assert.equal(state.tip.actionTitle.length, LIMITS.title);
    assert.equal('evil' in state.tip, false);
    assert.equal('evil' in state, false);

    const fallback = sanitizePickerState({
        card: { id: 'c2', actionTone: 'weird', actionEnabled: 'yes' },
        search: { entries: [{ id: 'ok', kind: 'place', title: 't' }] },
        tip: null
    });
    assert.equal(fallback.card.actionTone, 'primary', '其它 tone → primary');
    assert.equal(fallback.card.actionEnabled, false, 'actionEnabled 只认 true');
    assert.equal(fallback.search.visible, true, 'visible 缺省为 true');
    assert.equal(fallback.tip, null, 'tip: null 保持为 null');
    assert.equal(sanitizePickerState({ card: null }).card, null, 'card: null 保持为 null');
    assert.deepEqual(sanitizePickerState(null), {});
    assert.equal(sanitizePickerState({ tip: { text: '没有 id' } }).tip, null);
});

await test('A sanitizePickerEvent 白名单与必填参数', () => {
    assert.equal(sanitizePickerEvent(null), null);
    assert.equal(sanitizePickerEvent({ type: 'evil' }), null);
    assert.deepEqual(sanitizePickerEvent({ type: 'ready', extra: 1 }), { type: 'ready' });
    assert.deepEqual(sanitizePickerEvent({ type: 'search', query: 'x'.repeat(500), extra: 1 }), {
        type: 'search', query: 'x'.repeat(LIMITS.query)
    });
    assert.deepEqual(sanitizePickerEvent({ type: 'search', query: 123 }), { type: 'search', query: '' });
    assert.equal(sanitizePickerEvent({ type: 'selectResult' }), null);
    assert.equal(sanitizePickerEvent({ type: 'selectResult', itemId: '' }), null);
    assert.equal(sanitizePickerEvent({ type: 'removePicked' }), null);
    assert.deepEqual(sanitizePickerEvent({ type: 'removePicked', itemId: 'picked:1' }), { type: 'removePicked', itemId: 'picked:1' });
    assert.deepEqual(sanitizePickerEvent({ type: 'selectResult', itemId: 's:0' }), { type: 'selectResult', itemId: 's:0' });
    assert.deepEqual(sanitizePickerEvent({ type: 'selectResult', itemId: 'x'.repeat(500) }), {
        type: 'selectResult', itemId: 'x'.repeat(LIMITS.id)
    });
    assert.deepEqual(sanitizePickerEvent({ type: 'tipAction', tipId: 'x'.repeat(500) }), {
        type: 'tipAction', tipId: 'x'.repeat(LIMITS.id)
    });
    assert.deepEqual(sanitizePickerEvent({ type: 'cardAction', itemId: 'ignored' }), { type: 'cardAction' });
});

await test('A sanitizePickerLabels 只保留白名单字符串并截断', () => {
    assert.deepEqual(sanitizePickerLabels({
        close: 'x'.repeat(500),
        locate: '定位',
        evil: '不要',
        locating: 42,
        pinLabel: null
    }), { close: 'x'.repeat(LIMITS.label), locate: '定位' });
    assert.deepEqual(sanitizePickerLabels(null), {});
});

class FakePickerPlugin {
    constructor({ protocol = NATIVE_MAP_PICKER_PROTOCOL, autoReady = true, readyDelay = 0, busy = 0, gateClose = false } = {}) {
        this.protocol = protocol;
        this.autoReady = autoReady;
        this.readyDelay = readyDelay;
        this.busy = busy;
        this.listeners = [];
        this.calls = [];
        this.updates = [];
        this.snapshot = null;
        this.openCalls = 0;
        this.closeCalls = 0;
        this.resolveOpen = null;
        this.releaseClose = null;
        if (gateClose) this.closeGate = new Promise((resolve) => { this.releaseClose = resolve; });
    }
    async capabilities() { return { protocolVersion: this.protocol }; }
    async addListener(name, fn) {
        const handle = { name, fn, remove: () => { this.listeners = this.listeners.filter((item) => item !== handle); } };
        this.listeners.push(handle);
        return handle;
    }
    emit(data) { for (const handle of [...this.listeners]) handle.fn(data); }
    open(snapshot) {
        this.openCalls += 1;
        if (this.busy > 0) {
            this.busy -= 1;
            return Promise.reject(Object.assign(new Error('busy'), { code: 'BUSY' }));
        }
        this.snapshot = snapshot;
        this.calls.push(['open', snapshot]);
        const emitReady = () => this.emit({ id: snapshot.id, type: 'ready' });
        if (this.autoReady) {
            if (this.readyDelay > 0) setTimeout(emitReady, this.readyDelay);
            else queueMicrotask(emitReady);
        }
        return new Promise((resolve) => { this.resolveOpen = resolve; });
    }
    async update(args) {
        this.calls.push(['update', args]);
        this.updates.push(args);
    }
    async close(args) {
        this.closeCalls += 1;
        this.calls.push(['close', args]);
        if (this.closeGate) await this.closeGate;
        this.resolveOpen?.({ id: args.id, action: 'closed' });
        this.resolveOpen = null;
    }
    dismiss() {
        this.resolveOpen?.({ id: this.snapshot?.id, action: 'closed' });
        this.resolveOpen = null;
    }
}

await test('A 会话：协议不符拒绝，ready 前 open 不返回，快照清洗与事件过滤', async () => {
    const bad = new NativeMapPickerSession({
        plugin: new FakePickerPlugin({ protocol: 99 }), onEvent() { }, onClosed() { }
    });
    await assert.rejects(bad.open({ mode: 'point' }), /protocol/);

    const plugin = new FakePickerPlugin({ autoReady: false });
    const events = [];
    let closed = 0;
    const session = new NativeMapPickerSession({
        plugin, retryDelay: 1,
        onEvent: (event) => events.push(event),
        onClosed: () => { closed += 1; }
    });
    let opened = false;
    const opening = session.open({
        mode: 'not-a-mode',
        title: 'T'.repeat(200),
        labels: { close: '关闭', evil: 'x' },
        theme: { dark: true, primary: '#abc', secondary: 'rgb(0, 128, 255)', bad: 'nope' },
        glass: false
    }).then(() => { opened = true; });
    await flush();
    assert.equal(opened, false, 'ready 之前 open 不 resolve');
    assert.match(plugin.snapshot.id, /\S/);
    assert.ok(plugin.snapshot.mapSessionId.startsWith('map-picker-'), 'mapSessionId 以 map-picker- 开头');
    assert.equal(plugin.snapshot.mapSessionId, session.mapSessionId);
    assert.equal(plugin.snapshot.mode, 'point', '非法 mode 变 point');
    assert.equal(plugin.snapshot.title.length, LIMITS.title);
    assert.deepEqual(plugin.snapshot.labels, { close: '关闭' });
    assert.equal(plugin.snapshot.theme.dark, true);
    assert.equal(plugin.snapshot.theme.primary, '#aabbcc');
    assert.equal(plugin.snapshot.theme.secondary, '#0080ff');
    assert.equal('bad' in plugin.snapshot.theme, false);
    assert.equal(plugin.snapshot.glass, false);

    plugin.emit({ id: 'other', type: 'search', query: '别的会话' });
    plugin.emit({ id: session.id, type: 'ready' });
    await opening;
    assert.equal(opened, true);
    assert.deepEqual(events, [], 'ready 不交给 onEvent');

    plugin.emit({ id: session.id, type: 'search', query: 'x'.repeat(500) });
    plugin.emit({ id: session.id, type: 'selectResult' });
    plugin.emit({ id: session.id, type: 'tipAction', tipId: 't1' });
    plugin.emit({ id: 'other', type: 'cardAction' });
    assert.deepEqual(events, [
        { type: 'search', query: 'x'.repeat(LIMITS.query) },
        { type: 'tipAction', tipId: 't1' }
    ]);
    await session.close();
    assert.equal(closed, 1);
});

await test('A 会话：BUSY 最多重试 15 次（第 16 次成功可开，超过则拒绝）', async () => {
    const okPlugin = new FakePickerPlugin({ busy: 15 });
    const okSession = new NativeMapPickerSession({ plugin: okPlugin, retryDelay: 1, onEvent() { }, onClosed() { } });
    await okSession.open({ mode: 'point' });
    assert.equal(okPlugin.openCalls, 16, '首次 + 15 次重试');
    await okSession.close();

    const failPlugin = new FakePickerPlugin({ busy: 16 });
    const failSession = new NativeMapPickerSession({ plugin: failPlugin, retryDelay: 1, onEvent() { }, onClosed() { } });
    await assert.rejects(failSession.open({ mode: 'point' }), (error) => error?.code === 'BUSY');
    assert.equal(failPlugin.openCalls, 16, '第 16 次仍 BUSY 时不再重试');
});

await test('A 会话：close 等插件 close 返回，页面收起 onClosed 只一次', async () => {
    const plugin = new FakePickerPlugin({ gateClose: true });
    let closed = 0;
    const session = new NativeMapPickerSession({ plugin, onEvent() { }, onClosed: () => { closed += 1; } });
    await session.open({ mode: 'point' });
    assert.equal(plugin.closeCalls, 0);
    const closing = session.close();
    await flush();
    assert.equal(plugin.closeCalls, 1);
    assert.equal(closed, 0, '插件 close 返回前不回调 onClosed');
    plugin.releaseClose();
    await closing;
    assert.equal(closed, 1);
    await session.close();
    assert.equal(closed, 1, '重复 close 不重复回调');
    assert.equal(plugin.closeCalls, 1);

    const dismissPlugin = new FakePickerPlugin();
    let dismissed = 0;
    const dismissSession = new NativeMapPickerSession({
        plugin: dismissPlugin, onEvent() { }, onClosed: () => { dismissed += 1; }
    });
    await dismissSession.open({ mode: 'point' });
    dismissPlugin.dismiss();
    await flush();
    assert.equal(dismissed, 1, '插件 open 的 Promise 返回 → onClosed');
    dismissPlugin.dismiss();
    await flush();
    await dismissSession.close();
    assert.equal(dismissed, 1, '之后 close 不再回调');
});

await test('A 会话：open 等 ready 最多 4 秒（超时拒绝）', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const plugin = new FakePickerPlugin({ autoReady: false });
    let closed = 0;
    const session = new NativeMapPickerSession({ plugin, onEvent() { }, onClosed: () => { closed += 1; } });
    globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 4000 ? 5 : ms, ...args);
    try {
        await assert.rejects(session.open({ mode: 'point' }), (error) => error?.code === 'TIMEOUT');
    } finally {
        globalThis.setTimeout = realSetTimeout;
        await session.close();
    }
    assert.equal(closed, 1);
});

await test('A 会话：close 期间 open 拒绝且 onClosed 只一次', async () => {
    const plugin = new FakePickerPlugin({ autoReady: false });
    let closed = 0;
    const session = new NativeMapPickerSession({ plugin, onEvent() { }, onClosed: () => { closed += 1; } });
    const opening = session.open({ mode: 'point' }).then(() => 'opened', (error) => error);
    await flush();
    await session.close();
    const error = await opening;
    assert.ok(error instanceof Error);
    assert.match(error.message, /closed/);
    assert.equal(closed, 1);
    await session.close();
    assert.equal(closed, 1);
});

await test('A 会话：update 下发前经过 sanitizePickerState', async () => {
    const plugin = new FakePickerPlugin();
    const session = new NativeMapPickerSession({ plugin, onEvent() { }, onClosed() { } });
    await session.open({ mode: 'point' });
    await session.update({
        search: { query: 'q'.repeat(500), entries: [{ id: 's:0', kind: 'place', title: 't' }], visible: false },
        evil: true
    });
    const update = plugin.updates.at(-1);
    assert.equal(update.state.search.query.length, LIMITS.query);
    assert.equal(update.state.search.visible, false);
    assert.equal('evil' in update.state, false);
    await session.close();
});

await test('A canUseNativeMapPicker：仅 iOS 且两个插件都可用', () => {
    const original = globalThis.window.Capacitor;
    const stub = (platform, plugins) => {
        globalThis.window.Capacitor = {
            isNativePlatform: () => platform !== 'web',
            getPlatform: () => platform,
            isPluginAvailable: (name) => plugins.includes(name)
        };
    };
    try {
        stub('ios', ['NativeMapPicker', 'NativeMap']);
        assert.equal(canUseNativeMapPicker(), true);
        stub('ios', ['NativeMapPicker']);
        assert.equal(canUseNativeMapPicker(), false, '缺 NativeMap');
        stub('ios', ['NativeMap']);
        assert.equal(canUseNativeMapPicker(), false, '缺 NativeMapPicker');
        stub('android', ['NativeMapPicker', 'NativeMap']);
        assert.equal(canUseNativeMapPicker(), false, 'Android 不走原生选点页');
        stub('web', ['NativeMapPicker', 'NativeMap']);
        assert.equal(canUseNativeMapPicker(), false);
        delete globalThis.window.Capacitor;
        assert.equal(canUseNativeMapPicker(), false);
    } finally {
        if (original === undefined) delete globalThis.window.Capacitor;
        else globalThis.window.Capacitor = original;
    }
});

// =====================================================================================
// B. NativeMapSession 的 host: 'picker'
// =====================================================================================

class FakeMapPlugin {
    constructor() {
        this.listeners = {};
        this.attachArgs = null;
        this.disposeArgs = null;
        this.touchCalls = [];
        this.insetCalls = [];
        this.searchCalls = [];
        this.overlayCalls = 0;
    }
    async capabilities() { return { protocolVersion: 1, available: true }; }
    async addListener(name, fn) {
        (this.listeners[name] ||= new Set()).add(fn);
        return { remove: async () => { this.listeners[name]?.delete(fn); } };
    }
    emit(name, data) { for (const fn of this.listeners[name] || []) fn(data); }
    async attach(args) {
        this.attachArgs = args;
        return { ready: true, camera: { phase: 'end', lng: args.lng, lat: args.lat, zoom: args.zoom, width: 390, height: 844 } };
    }
    async dispose(args) { this.disposeArgs = args; return { disposed: true }; }
    async setTouch(args) { this.touchCalls.push(args); return {}; }
    async setInsets(args) { this.insetCalls.push(args); return {}; }
    async setOverlays() { this.overlayCalls += 1; return {}; }
    async setNodes() { return {}; }
    async setCamera() { return {}; }
    async setAppearance() { return {}; }
    async setStyle() { return {}; }
    async setSelected() { return {}; }
    async search(args) { this.searchCalls.push(args); return { results: [] }; }
}

await test('B host= picker：attach 带 host 与给定 sessionId，事件按会话过滤', async () => {
    const plugin = new FakeMapPlugin();
    const events = [];
    const session = new NativeMapSession({
        plugin, host: 'picker', sessionId: 'map-picker-given',
        onEvent: (name, data) => events.push([name, data.sessionId])
    });
    await session.start({ lng: 113.3, lat: 23.1, zoom: 15 });
    assert.equal(plugin.attachArgs.host, 'picker');
    assert.equal(plugin.attachArgs.sessionId, 'map-picker-given');
    plugin.emit('camera', { sessionId: 'other' });
    plugin.emit('camera', { sessionId: 'map-picker-given' });
    assert.deepEqual(events, [['camera', 'map-picker-given']]);
    await session.stop();
    assert.equal(plugin.disposeArgs.sessionId, 'map-picker-given');
});

await test('B host= picker 缺少 sessionId 时 start 拒绝且不 attach', async () => {
    const plugin = new FakeMapPlugin();
    await assert.rejects(new NativeMapSession({ plugin, host: 'picker' }).start({ lng: 1, lat: 1, zoom: 3 }), /sessionId/);
    assert.equal(plugin.attachArgs, null);
});

await test('B 不传 host：随机 sessionId，attach 不带 host', async () => {
    const plugin = new FakeMapPlugin();
    const session = new NativeMapSession({ plugin, sessionId: 'should-be-ignored' });
    await session.start({ lng: 113.3, lat: 23.1, zoom: 15 });
    assert.equal('host' in plugin.attachArgs, false);
    assert.notEqual(plugin.attachArgs.sessionId, 'should-be-ignored');
    assert.match(plugin.attachArgs.sessionId, /^map-/);
    await session.stop();
});

// =====================================================================================
// C. NativeMapView 的 hosted: true
// =====================================================================================

await test('C hosted 视图不设 data-native-map、不采样触摸/insets，destroy 不动已有属性', async () => {
    rootAttributes.set('data-native-map', 'main-map');
    const plugin = new FakeMapPlugin();
    const session = new NativeMapSession({ plugin });
    const view = new NativeMapView(null, { center: [113.3, 23.1], zoom: 15, session, hosted: true });
    try {
        await view.ready;
        await flush();
        assert.equal(view.container, null, 'container 可以为 null');
        assert.equal(rootAttributes.get('data-native-map'), 'main-map', 'ready 后不覆盖主地图属性');
        assert.equal(plugin.touchCalls.length, 0, 'hosted 不调用 setTouch');
        assert.equal(plugin.insetCalls.length, 0, 'hosted 不调用 setInsets');
    } finally {
        view.destroy();
        await flush();
    }
    assert.equal(rootAttributes.get('data-native-map'), 'main-map', 'destroy 时不移除已存在属性');
});

await test('C hosted 视图在属性不存在时也不设置 data-native-map', async () => {
    rootAttributes.delete('data-native-map');
    const plugin = new FakeMapPlugin();
    const session = new NativeMapSession({ plugin });
    const view = new NativeMapView(null, { center: [113.3, 23.1], zoom: 15, session, hosted: true });
    try {
        await view.ready;
        assert.equal(rootAttributes.has('data-native-map'), false);
    } finally {
        view.destroy();
        await flush();
    }
    assert.equal(rootAttributes.has('data-native-map'), false);
});

await test('C 非 hosted 视图行为不变：设置/移除属性并采样触摸', async () => {
    rootAttributes.delete('data-native-map');
    const container = {
        isConnected: true,
        clientWidth: 390,
        clientHeight: 844,
        contains: () => false,
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 })
    };
    const plugin = new FakeMapPlugin();
    const session = new NativeMapSession({ plugin });
    const view = new NativeMapView(container, { center: [113.3, 23.1], zoom: 15, session });
    try {
        await view.ready;
        assert.equal(rootAttributes.has('data-native-map'), true);
        await sleep(120);
        assert.ok(plugin.touchCalls.length > 0, '非 hosted 仍把触摸区域交给原生');
    } finally {
        view.destroy();
        await flush();
    }
    assert.equal(rootAttributes.has('data-native-map'), false);
});

// =====================================================================================
// D. nativeMapFrames：本次运行的校准结论
// =====================================================================================

await test('D 记录四地区结论、10 分钟有效、境外恒为 wgs、reset 清空', () => {
    resetFrameDecisions();
    const decided = { mainland: 'gcj', hk: 'wgs', mo: 'gcj', tw: 'wgs' };
    noteFrameDecisions(decided, 1000);
    for (const [region, frame] of Object.entries(decided)) {
        assert.equal(recentFrameDecision(region, 1000), frame);
        assert.equal(recentFrameDecision(region, 1000 + PICK_FRAME_MAX_AGE_MS - 1), frame);
        assert.equal(recentFrameDecision(region, 1000 + PICK_FRAME_MAX_AGE_MS), null, '正好 10 分钟算过期');
    }
    assert.equal(recentFrameDecision('abroad', 1000 + PICK_FRAME_MAX_AGE_MS * 100), 'wgs');
    assert.equal(recentFrameDecision('mainland', 1000, 0), null, 'maxAgeMs=0 立即过期');

    noteFrameDecisions({ mainland: 'evil', hk: null, mo: 3 }, 2000);
    assert.equal(recentFrameDecision('mainland', 2000), 'gcj', '非法结论不覆盖');
    assert.equal(recentFrameDecision('hk', 2000), 'wgs');
    resetFrameDecisions();
    for (const region of ['mainland', 'hk', 'mo', 'tw']) assert.equal(recentFrameDecision(region, 2000), null);
});

// =====================================================================================
// E. 控制器：纯函数
// =====================================================================================

await test('E pickerModeFor / pickerAllowsExternal', () => {
    assert.equal(pickerModeFor({ context: 'poster', onPickPoint: () => { } }), 'multi');
    assert.equal(pickerModeFor({ context: 'manage', onPickPoint: () => { } }), 'point');
    assert.equal(pickerModeFor({ context: 'dinner' }), 'place');
    assert.equal(pickerModeFor({}), 'place');
    assert.equal(pickerAllowsExternal('dinner'), false);
    assert.equal(pickerAllowsExternal('manage'), true);
    assert.equal(pickerAllowsExternal(undefined), true);
});

await test('E pointGate：地区近期结论/境外 ready，校准中 checking，失败 failed，无效中心 checking', () => {
    resetFrameDecisions();
    const guangzhou = { lng: 113.3245, lat: 23.1065 };
    const paris = { lng: 2.35, lat: 48.85 };
    assert.equal(pointGate(paris), 'ready', '境外总是 ready');
    assert.equal(pointGate(guangzhou, { calibrating: true }), 'checking');
    assert.equal(pointGate(guangzhou, { calibrating: false }), 'failed');
    noteFrameDecisions({ mainland: 'gcj' }, 1000);
    assert.equal(pointGate(guangzhou, { now: 1000 }), 'ready');
    assert.equal(pointGate(guangzhou, { calibrating: false, now: 1000 + PICK_FRAME_MAX_AGE_MS }), 'failed', '过期后不 ready');
    assert.equal(pointGate(guangzhou, { calibrating: true, now: 1000 + PICK_FRAME_MAX_AGE_MS }), 'checking');
    assert.equal(pointGate(null), 'checking');
    assert.equal(pointGate({ lng: NaN, lat: 23 }), 'checking');
    assert.equal(pointGate({ lng: 113 }), 'checking');
    resetFrameDecisions();
});

await test('E buildSearchEntries：空查询、成员、站内失败、高德开关与“没有结果”', () => {
    const none = { loading: false, loaded: false, error: false, results: [] };
    const noneExternal = { loading: false, loaded: false, error: '', results: [] };
    assert.deepEqual(buildSearchEntries({ query: '', site: none, external: noneExternal, allowExternal: true }), []);
    assert.deepEqual(buildSearchEntries({ query: '   ', site: none, external: noneExternal, allowExternal: true }), []);

    const site = { loading: false, loaded: true, error: false, results: [{ id: 1, name: '鸡排店' }] };
    const siteOnly = buildSearchEntries({ query: '鸡排', site, external: noneExternal, allowExternal: false });
    assert.deepEqual(siteOnly.map((entry) => entry.id), ['site-heading', 's:0']);
    assert.ok(!siteOnly.some((entry) => entry.id === 'external'), '禁用高德时不出现 external 按钮');

    const external = { loading: false, loaded: true, error: '', results: [{ id: 'amap_1', name: '高德鸡排', isMarked: false }] };
    const both = buildSearchEntries({ query: '鸡排', site, external, allowExternal: true });
    assert.ok(both.some((entry) => entry.id === 'e:0' && entry.badge), '高德结果带 badge');
    assert.ok(both.some((entry) => entry.id === 'external' && entry.disabled));
    assert.ok(!both.some((entry) => entry.id === 'site-empty'), '有高德结果时不说站内没有结果');

    const failed = buildSearchEntries({ query: 'x', site: { ...none, error: true }, external: noneExternal, allowExternal: false });
    assert.deepEqual(failed.map((entry) => entry.id), ['site-error', 'retry']);

    const members = [{ id: 2, name: '二号店' }, { id: 3, name: '三号店' }];
    const list = buildSearchEntries({ query: '', site: none, external: noneExternal, members, allowExternal: false });
    assert.equal(list[0].id, 'members-heading');
    assert.deepEqual(list.slice(1).map((entry) => entry.id), ['m:0', 'm:1']);

    const emptyBoth = buildSearchEntries({
        query: 'x',
        site: { loading: false, loaded: true, error: false, results: [] },
        external: { loading: false, loaded: true, error: '', results: [] },
        allowExternal: true
    });
    assert.ok(emptyBoth.some((entry) => entry.id === 'external-empty'));
    assert.ok(!emptyBoth.some((entry) => entry.id === 'site-empty'));
});

await test('E buildPlaceCard：高德禁用、picked danger、busy/loading 禁用、marker_only 不出详情', () => {
    assert.equal(buildPlaceCard(null), null);
    const card = buildPlaceCard(
        { id: 7, name: '店', category: '小吃', address: '路', description: '**好吃**', rating_count: 0 },
        {}
    );
    assert.equal(card.id, 'place:7');
    assert.equal(card.title, '店');
    assert.equal(card.caption, '路');
    assert.equal(card.detail, '好吃');
    assert.equal(card.actionTone, 'primary');
    assert.equal(card.actionEnabled, true);
    assert.equal(card.actionVisible, true);

    assert.equal(buildPlaceCard({ id: 'amap_1', isMarked: false, name: 'P' }, { allowExternal: false }).actionVisible, false);
    assert.equal(buildPlaceCard({ id: 'amap_1', isMarked: false, name: 'P' }, { allowExternal: true }).actionVisible, true);
    assert.equal(buildPlaceCard({ id: 7, name: '店' }, { picked: true }).actionTone, 'danger');
    assert.equal(buildPlaceCard({ id: 7, name: '店' }, { busy: true }).actionEnabled, false);
    assert.equal(buildPlaceCard({ id: 7, name: '店' }, { loading: true }).actionEnabled, false);
    assert.equal(buildPlaceCard({ id: 7, name: '店', marker_only: true, description: '不应出现' }).detail, '');
});

// =====================================================================================
// E. 控制器：依赖替身
// =====================================================================================

function manualTimers() {
    let sequence = 0;
    const active = new Map();
    return {
        setTimeout(fn, ms) {
            const id = ++sequence;
            active.set(id, { fn, ms });
            return id;
        },
        clearTimeout(id) { active.delete(id); },
        pending() { return [...active.values()].map((timer) => ({ ...timer })); },
        run(ms) {
            const due = [...active.entries()].filter(([, timer]) => timer.ms === ms);
            for (const [id, timer] of due) {
                active.delete(id);
                timer.fn();
            }
            return due.length;
        },
        size() { return active.size; }
    };
}

function makeMap({ center = { lng: 113.3245, lat: 23.1065 }, zoom = 15, readyError = null, calibrating = null } = {}) {
    const handlers = new Map();
    const map = {
        center: { ...center },
        zoom,
        calibrating,
        calls: [],
        overlays: new Set(),
        destroyed: false,
        ready: readyError ? Promise.reject(readyError) : Promise.resolve(),
        on(type, fn) {
            if (!handlers.has(type)) handlers.set(type, new Set());
            handlers.get(type).add(fn);
        },
        off(type, fn) { handlers.get(type)?.delete(fn); },
        emit(type, payload = {}) { for (const fn of handlers.get(type) || []) fn(payload); },
        getCenter() {
            return {
                lng: this.center.lng,
                lat: this.center.lat,
                getLng: () => this.center.lng,
                getLat: () => this.center.lat
            };
        },
        getZoom() { return this.zoom; },
        getZooms() { return [3, 20]; },
        getBounds() {
            return { getSouthWest: () => ({ lng: 113, lat: 23 }), getNorthEast: () => ({ lng: 114, lat: 24 }) };
        },
        setZoomAndCenter(nextZoom, point) {
            this.calls.push(['camera', nextZoom, point]);
            this.zoom = nextZoom;
            if (Array.isArray(point)) this.center = { lng: Number(point[0]), lat: Number(point[1]) };
            else if (point) this.center = { lng: Number(point.lng), lat: Number(point.lat) };
        },
        add(overlay) { this.overlays.add(overlay); },
        remove(overlay) { this.overlays.delete(overlay); },
        _scheduleOverlaySync() { },
        destroy() { this.destroyed = true; }
    };
    if (readyError) map.ready.catch(() => { });
    return map;
}

function makeStore(places = []) {
    const listeners = new Set();
    return {
        band: { kind: 'leaf' },
        overlay: null,
        removed: [],
        disposed: false,
        logicalZoomAt: (zoom) => zoom,
        setView: () => false,
        isBandChange: () => false,
        async allAsync() { return places; },
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        setOverlay(data) { this.overlay = data; return true; },
        remove(place) { this.removed.push(place); },
        dispose() { this.disposed = true; }
    };
}

function makeLayer({ expansionZoom = 30, aggregateOnly = false, members = [] } = {}) {
    return {
        updates: [],
        selected: null,
        destroyed: false,
        args: null,
        update(args) { this.updates.push(args); },
        setSelectedKey(key) { this.selected = key; },
        async getClusterInfo() { return { expansionZoom, aggregateOnly }; },
        async getClusterMembers() { return members; },
        destroy() { this.destroyed = true; }
    };
}

class FakeControllerSession {
    constructor(handlers, { openError = null, deferOpen = false, mapSessionId = 'map-picker-fake', order = [] } = {}) {
        this.handlers = handlers;
        this.mapSessionId = mapSessionId;
        this.id = 'picker-fake';
        this.openError = openError;
        this.order = order;
        this.deferOpen = deferOpen;
        this.releaseOpen = null;
        this.openArgs = null;
        this.updates = [];
        this.closeCalls = 0;
        this.openCalls = 0;
    }
    async open(args) {
        this.openCalls += 1;
        this.openArgs = args;
        if (this.openError) throw this.openError;
        if (this.deferOpen) await new Promise((resolve) => { this.releaseOpen = resolve; });
    }
    async update(state) { this.updates.push(state); }
    async close() {
        this.closeCalls += 1;
        this.order.push('session-close');
    }
    emit(event) { this.handlers.onEvent(event); }
    dismiss() { this.handlers.onClosed(); }
    get state() { return this.updates.at(-1); }
}

function makeHarness(options = {}) {
    const timers = options.timers || manualTimers();
    const map = options.map || makeMap(options.mapOptions);
    const layer = options.layer || makeLayer(options.layerOptions);
    const store = options.store || makeStore(options.places || []);
    const order = [];
    const calls = {
        pickPlace: [], pickPoint: [], remove: [], close: 0, fallback: 0,
        createMap: 0, createMapSession: 0, searchSite: [], searchExternal: [], detailLoads: [],
        mapSessionArgs: null, fallbackError: null
    };
    let session = null;
    const controller = new NativeMapPickerController({
        backendUrl: 'https://api.test',
        token: options.token ?? null,
        mode: options.mode ?? 'point',
        allowExternal: options.allowExternal !== false,
        title: '选择位置',
        center: options.center ?? { lng: 113.3245, lat: 23.1065 },
        initialView: null,
        pickedPlaces: options.pickedPlaces ?? [],
        appearance: { dark: false, muted: false },
        theme: { dark: false },
        glass: true,
        labels: { close: '关闭' },
        callbacks: {
            onPickPlace: (place) => calls.pickPlace.push(place),
            onPickPoint: (point) => calls.pickPoint.push(point),
            onRemovePickedPlace: (place) => calls.remove.push(place),
            onClose: () => { calls.close += 1; order.push('onClose'); },
            onFallback: (error) => { calls.fallback += 1; calls.fallbackError = error; order.push('fallback'); }
        },
        deps: {
            createPickerSession: (handlers) => {
                if (options.pickerPlugin) {
                    session = new NativeMapPickerSession({ ...handlers, plugin: options.pickerPlugin, retryDelay: 1 });
                } else {
                    session = new FakeControllerSession(handlers, {
                        openError: options.openError,
                        deferOpen: options.deferOpen,
                        order
                    });
                }
                return session;
            },
            createMapSession: (args) => {
                calls.createMapSession += 1;
                calls.mapSessionArgs = args;
                return { args };
            },
            createMap: () => { calls.createMap += 1; return map; },
            createLayer: (mapInstance, args) => { layer.args = args; return layer; },
            tileSource: () => ({
                manifest: null,
                start: async () => { },
                refresh: async () => { },
                onLimited: () => () => { },
                prefetchLeafAt() { }
            }),
            createStore: () => store,
            searchSite: async (base, args) => {
                calls.searchSite.push(args);
                if (options.siteError) throw options.siteError;
                return options.siteResults ?? [
                    { id: 9, name: '鸡排店', longitude: 113.31, latitude: 23.11, distance_km: 0.5 }
                ];
            },
            searchExternal: async (base, args) => {
                calls.searchExternal.push(args);
                return options.externalResults ?? [
                    { id: 'B1', name: '高德鸡排', longitude: 113.32, latitude: 23.12 }
                ];
            },
            fetchOverlay: async () => ({ places: [] }),
            locate: async () => ({ lng: 113.4, lat: 23.2 }),
            detailLoader: {
                load: async (backendUrl, token, id) => {
                    calls.detailLoads.push(id);
                    if (typeof options.detailLoader === 'function') return options.detailLoader(id);
                    if ('detail' in options) return options.detail;
                    return { id, name: `店${id}`, longitude: 113.3, latitude: 23.1, description: '完整描述' };
                }
            },
            now: () => options.now ?? 5000,
            setTimeout: (fn, ms) => timers.setTimeout(fn, ms),
            clearTimeout: (id) => timers.clearTimeout(id)
        }
    });
    return {
        controller, map, layer, store, timers, calls, order,
        get session() { return session; }
    };
}

const pickerEvent = (harness, event) => harness.session.emit(event);

await test('E start：先等原生页 ready，再创建地图（会话/地图顺序与参数）', async () => {
    const harness = makeHarness({ mode: 'multi', deferOpen: true, now: 5000 });
    const starting = harness.controller.start();
    await flush();
    assert.equal(harness.calls.createMapSession, 0, '原生页 ready 前不创建地图会话');
    assert.equal(harness.calls.createMap, 0);
    harness.session.releaseOpen();
    await starting;
    await flush();
    assert.equal(harness.calls.createMapSession, 1);
    assert.equal(harness.calls.createMap, 1);
    assert.equal(harness.calls.mapSessionArgs.host, 'picker');
    assert.equal(harness.calls.mapSessionArgs.sessionId, harness.session.mapSessionId);
    assert.equal(harness.session.openArgs.mode, 'multi');
    await harness.controller.close();
});

await test('E start：原生页打开失败 → 先 close，再 onFallback，不 onClose', async () => {
    const harness = makeHarness({ openError: Object.assign(new Error('open failed'), { code: 'X' }) });
    await harness.controller.start();
    assert.equal(harness.calls.createMap, 0);
    assert.equal(harness.calls.close, 0);
    assert.equal(harness.calls.fallback, 1);
    assert.equal(harness.session.closeCalls, 1);
    assert.deepEqual(harness.order, ['session-close', 'fallback'], '先收起原生页再回退');
});

await test('E start：地图握手失败 → 先收起原生页，再 onFallback，不 onClose', async () => {
    const map = makeMap({ readyError: new Error('map failed') });
    const harness = makeHarness({ map });
    await harness.controller.start();
    assert.equal(harness.calls.createMap, 1);
    assert.equal(harness.calls.createMapSession, 1);
    assert.equal(harness.calls.close, 0);
    assert.equal(harness.calls.fallback, 1);
    assert.equal(harness.session.closeCalls, 1);
    assert.deepEqual(harness.order, ['session-close', 'fallback']);
    assert.equal(map.destroyed, true);
});

await test('E point：有近期校准结论时 useCenter 交出地图中心', async () => {
    resetFrameDecisions();
    const now = 1000000;
    noteFrameDecisions({ mainland: 'gcj' }, now);
    const harness = makeHarness({ now });
    await harness.controller.start();
    await flush();
    const state = harness.session.state;
    assert.equal(state.point.visible, true);
    assert.equal(state.point.enabled, true);
    harness.map.center = { lng: 113.4, lat: 23.2 };
    pickerEvent(harness, { type: 'useCenter' });
    assert.deepEqual(harness.calls.pickPoint, [{ lng: 113.4, lat: 23.2 }]);
    await harness.controller.close();
});

await test('E point：没有结论时不交图钉，带 actionTitle 的提示可回退，onClose 不调用', async () => {
    resetFrameDecisions();
    const harness = makeHarness({ now: 5000 });
    await harness.controller.start();
    await flush();
    let state = harness.session.state;
    assert.equal(state.point.visible, true);
    assert.equal(state.point.enabled, false);
    assert.ok(state.tip?.actionTitle, '提示带改用网页选点器的按钮');
    const tipId = state.tip.id;
    pickerEvent(harness, { type: 'useCenter' });
    assert.equal(harness.calls.pickPoint.length, 0);
    pickerEvent(harness, { type: 'tipAction', tipId: 'wrong-tip' });
    await flush();
    assert.equal(harness.calls.fallback, 0, '不匹配的 tipId 不触发回退');
    pickerEvent(harness, { type: 'tipAction', tipId });
    await flush();
    assert.equal(harness.calls.pickPoint.length, 0);
    assert.equal(harness.calls.fallback, 1);
    assert.equal(harness.calls.close, 0);
    assert.equal(harness.session.closeCalls, 1);
    assert.deepEqual(harness.order, ['session-close', 'fallback']);
});

await test('E 快照地点：先 loading/不可用，补全后 cardAction 交出无 marker_only 的地点', async () => {
    let resolveDetail;
    const harness = makeHarness({
        mode: 'place',
        detailLoader: () => new Promise((resolve) => { resolveDetail = resolve; })
    });
    await harness.controller.start();
    await flush();
    harness.layer.args.onPlaceClick({ id: 1, name: '一号', longitude: 113.3, latitude: 23.1, marker_only: true });
    let state = harness.session.state;
    assert.equal(state.card.loading, true);
    assert.equal(state.card.actionEnabled, false);
    pickerEvent(harness, { type: 'cardAction' });
    await flush();
    assert.equal(harness.calls.pickPlace.length, 0, '补全中不能选');
    resolveDetail({ id: 1, name: '一号店', longitude: 113.3, latitude: 23.1, description: '完整' });
    await flush();
    state = harness.session.state;
    assert.equal(state.card.loading, false);
    assert.equal(state.card.title, '一号店');
    pickerEvent(harness, { type: 'cardAction' });
    await flush();
    assert.equal(harness.calls.pickPlace.length, 1);
    assert.equal(harness.calls.pickPlace[0].marker_only, undefined);
    await harness.controller.close();
});

await test('E 快照地点：补全为 null（已删除）时卡片消失、不交出', async () => {
    const harness = makeHarness({ mode: 'place', detail: null });
    await harness.controller.start();
    await flush();
    harness.layer.args.onPlaceClick({ id: 5, name: '没了', longitude: 113.3, latitude: 23.1, marker_only: true });
    await flush();
    assert.equal(harness.session.state.card, null);
    assert.equal(harness.calls.pickPlace.length, 0);
    assert.ok(harness.store.removed.some((place) => place.id === 5), '从地图去掉已删除地点');
    assert.ok(harness.session.state.tip, '提示地点已删除');
    pickerEvent(harness, { type: 'cardAction' });
    await flush();
    assert.equal(harness.calls.pickPlace.length, 0);
    await harness.controller.close();
});

await test('E 快照地点：补全仍失败（仍是 marker_only）时提示、不交出', async () => {
    const harness = makeHarness({
        mode: 'place',
        detailLoader: (id) => ({ id, name: '仍不完整', longitude: 113.3, latitude: 23.1, marker_only: true })
    });
    await harness.controller.start();
    await flush();
    harness.layer.args.onPlaceClick({ id: 6, name: '六号', longitude: 113.3, latitude: 23.1, marker_only: true });
    await flush();
    assert.equal(harness.session.state.card.loading, false);
    pickerEvent(harness, { type: 'cardAction' });
    await flush();
    assert.equal(harness.calls.pickPlace.length, 0);
    assert.ok(harness.session.state.tip, '补全失败给出提示');
    assert.equal(harness.session.state.card.actionEnabled, true, 'busy 复位');
    await harness.controller.close();
});

await test('E place：不查高德、external 无效果；选 s:<i> 收起列表并交出地点', async () => {
    const harness = makeHarness({ mode: 'place', allowExternal: true });
    await harness.controller.start();
    await flush();
    assert.equal(harness.session.state.point.visible, false);
    assert.ok(!harness.session.state.search.entries.some((entry) => entry.id === 'external'));
    pickerEvent(harness, { type: 'search', query: '鸡排' });
    assert.equal(harness.calls.searchSite.length, 0, '输入防抖');
    harness.timers.run(300);
    await flush();
    assert.equal(harness.calls.searchSite.length, 1);
    assert.equal(harness.calls.searchSite[0].q, '鸡排');
    assert.equal(harness.calls.searchExternal.length, 0, '聚餐不调用高德搜索');
    let state = harness.session.state;
    assert.ok(state.search.entries.some((entry) => entry.id === 's:0'));
    assert.ok(!state.search.entries.some((entry) => entry.id === 'external'), '不出查高德按钮');

    pickerEvent(harness, { type: 'selectResult', itemId: 'external' });
    await flush();
    assert.equal(harness.calls.searchExternal.length, 0, 'selectResult external 无效果');
    pickerEvent(harness, { type: 'selectResult', itemId: 's:0' });
    await flush();
    state = harness.session.state;
    assert.equal(state.search.visible, false);
    assert.equal(state.card.title, '鸡排店');
    pickerEvent(harness, { type: 'cardAction' });
    await flush();
    assert.equal(harness.calls.pickPlace.length, 1);
    assert.equal(harness.calls.pickPlace[0].id, 9);
    await harness.controller.close();
});

await test('E multi：已选 danger→移除、picked:<i> 移除对应项、setPickedPlaces 同步、doneTitle 含数量', async () => {
    const picked = [
        { id: 3, name: '三号店', longitude: 113.3, latitude: 23.1 },
        { id: 4, name: '四号店', longitude: 113.31, latitude: 23.11 }
    ];
    const harness = makeHarness({ mode: 'multi', pickedPlaces: picked });
    await harness.controller.start();
    await flush();
    let state = harness.session.state;
    assert.equal(state.picked.items.length, 2);
    assert.match(state.picked.doneTitle, /2/);
    harness.layer.args.onPlaceClick(picked[0]);
    state = harness.session.state;
    assert.equal(state.card.actionTone, 'danger');
    pickerEvent(harness, { type: 'cardAction' });
    await flush();
    assert.equal(harness.calls.remove.length, 1);
    assert.equal(harness.calls.remove[0].id, 3);
    assert.equal(harness.calls.pickPlace.length, 0);

    pickerEvent(harness, { type: 'removePicked', itemId: 'picked:1' });
    await flush();
    assert.equal(harness.calls.remove.length, 2);
    assert.equal(harness.calls.remove[1].id, 4);
    pickerEvent(harness, { type: 'removePicked', itemId: 'picked:9' });
    await flush();
    assert.equal(harness.calls.remove.length, 2, '越界 index 无效果');
    pickerEvent(harness, { type: 'removePicked', itemId: 'picked:x' });
    await flush();
    assert.equal(harness.calls.remove.length, 2);

    harness.controller.setPickedPlaces([picked[1]]);
    state = harness.session.state;
    assert.equal(state.picked.items.length, 1);
    assert.match(state.picked.doneTitle, /1/);
    harness.controller.setPickedPlaces([]);
    state = harness.session.state;
    assert.equal(state.picked.items.length, 0);
    assert.match(state.picked.doneTitle, /0/);

    harness.layer.args.onPlaceClick({ id: 99, name: '新店', longitude: 113.3, latitude: 23.1 });
    pickerEvent(harness, { type: 'cardAction' });
    await flush();
    assert.equal(harness.calls.pickPlace.length, 1);
    assert.equal(harness.calls.pickPlace[0].id, 99);
    assert.equal(harness.session.state.card, null, '多选完成后收起卡片');
    await harness.controller.close();
});

await test('E 关闭：宿主 close 不 onClose；原生自己收起 onClose 只一次', async () => {
    const host = makeHarness({ mode: 'multi' });
    await host.controller.start();
    await host.controller.close();
    assert.equal(host.calls.close, 0);
    assert.equal(host.session.closeCalls, 1);
    await host.controller.close();
    assert.equal(host.calls.close, 0);
    assert.equal(host.session.closeCalls, 1, '重复 close 不重复调插件');

    const native = makeHarness({ mode: 'multi' });
    await native.controller.start();
    native.session.dismiss();
    native.session.dismiss();
    await flush();
    assert.equal(native.calls.close, 1, '重复收起不再回调');
    await native.controller.close();
    assert.equal(native.calls.close, 1);
});

await test('E 聚合到最大缩放仍拆不开：第一条是成员标题，匿名点不进列表', async () => {
    const map = makeMap({ zoom: 20 });
    const members = [
        { id: 2, name: '二号店', longitude: 113.3, latitude: 23.1 },
        { aggregate: true, name: '匿名点' }
    ];
    const harness = makeHarness({ mode: 'place', map, layerOptions: { expansionZoom: 30, members } });
    await harness.controller.start();
    await flush();
    await harness.layer.args.onClusterClick({ key: 'c1', coordinate: [113.3, 23.1], dataRevision: 1 });
    await flush();
    const state = harness.session.state;
    assert.equal(state.search.entries[0].id, 'members-heading');
    assert.equal(state.search.visible, true);
    assert.deepEqual(
        state.search.entries.filter((entry) => entry.kind === 'place').map((entry) => entry.id),
        ['m:0']
    );
    assert.ok(!state.search.entries.some((entry) => entry.title === '匿名点'));
    await harness.controller.close();
});

await test('E 搜索防抖约 300ms：快速输入只查最后一次，清空后条目为空', async () => {
    const harness = makeHarness({ mode: 'place' });
    await harness.controller.start();
    await flush();
    pickerEvent(harness, { type: 'search', query: 'a' });
    pickerEvent(harness, { type: 'search', query: 'ab' });
    pickerEvent(harness, { type: 'search', query: 'abc' });
    assert.equal(harness.calls.searchSite.length, 0);
    const pending = harness.timers.pending();
    assert.equal(pending.length, 1, '只留最后一次的计时器');
    assert.ok(pending[0].ms >= 250 && pending[0].ms <= 350, `防抖约 300ms，实际 ${pending[0].ms}`);
    harness.timers.run(pending[0].ms);
    await flush();
    assert.equal(harness.calls.searchSite.length, 1);
    assert.equal(harness.calls.searchSite[0].q, 'abc');

    pickerEvent(harness, { type: 'search', query: '' });
    assert.equal(harness.session.state.search.query, '');
    assert.deepEqual(harness.session.state.search.entries, []);
    await flush();
    assert.equal(harness.calls.searchSite.length, 1, '清空不再发起搜索');
    await harness.controller.close();
});

await test('E 每次下发的状态都经过 sanitizePickerState（真实会话 + 宿主插件）', async () => {
    const plugin = new FakePickerPlugin();
    const harness = makeHarness({ mode: 'multi', pickerPlugin: plugin });
    await harness.controller.start();
    await flush();
    assert.match(plugin.snapshot.mapSessionId, /^map-picker-/);
    assert.equal(harness.calls.mapSessionArgs.sessionId, plugin.snapshot.mapSessionId);
    assert.equal(plugin.snapshot.mode, 'multi');
    harness.controller.setPickedPlaces([{ id: 1, name: '长'.repeat(200), longitude: 113.3, latitude: 23.1 }]);
    await flush();
    assert.ok(plugin.updates.length > 0);
    for (const update of plugin.updates) {
        assert.deepEqual(update.state, sanitizePickerState(update.state), '下发的状态应已清洗且幂等');
    }
    const last = plugin.updates.at(-1).state;
    assert.equal(last.picked.items[0].title.length, LIMITS.title);
    await harness.controller.close();
    assert.equal(harness.calls.close, 0);
    assert.equal(plugin.closeCalls, 1);
});

await test('E 原生页自己收起（真实会话）：onClose 一次，宿主 close 不再触发', async () => {
    const plugin = new FakePickerPlugin();
    const harness = makeHarness({ mode: 'multi', pickerPlugin: plugin });
    await harness.controller.start();
    await flush();
    plugin.dismiss();
    await flush();
    assert.equal(harness.calls.close, 1);
    assert.equal(harness.calls.fallback, 0);
    plugin.dismiss();
    await flush();
    await harness.controller.close();
    assert.equal(harness.calls.close, 1);
});

// =====================================================================================
// F. 聚餐提案地点关联
// =====================================================================================

await test('F pickedPlacePayload：站内有效 id 带 placeId，高德/无效 id 为 null', () => {
    assert.deepEqual(pickedPlacePayload({ id: 4, name: '店' }), { place: '店', placeId: 4 });
    assert.deepEqual(pickedPlacePayload({ id: 4, name: '店', isMarked: true }), { place: '店', placeId: 4 });
    assert.equal(pickedPlacePayload({ id: 'amap_1', isMarked: false, name: '高德' }).placeId, null);
    assert.equal(pickedPlacePayload({ id: 9, isMarked: false, name: '高德' }).placeId, null);
    assert.equal(pickedPlacePayload({ id: 0, name: '店' }).placeId, null);
    assert.equal(pickedPlacePayload({ id: -3, name: '店' }).placeId, null);
    assert.equal(pickedPlacePayload({ id: 1.5, name: '店' }).placeId, null);
    assert.equal(pickedPlacePayload({ id: 6, name: '', address: '地址' }).placeId, null, '必须有 name');
    assert.deepEqual(pickedPlacePayload(null), { place: null, placeId: null });
});

await test('F proposalPlaceRefs：index 重映射到非空地点、名称/ID/越界过滤、最多 3 条', () => {
    assert.deepEqual(proposalPlaceRefs([{ index: 2, id: 8, name: '店' }], ['', ' ', '店']), [
        { name: '店', id: 8, index: 0 }
    ]);
    assert.deepEqual(proposalPlaceRefs(
        [{ index: 0, id: 1, name: 'A' }, { index: 1, id: 2, name: 'B' }, { index: 2, id: 3, name: 'C' }],
        ['A', 'B', 'C']
    ), [
        { name: 'A', id: 1, index: 0 },
        { name: 'B', id: 2, index: 1 },
        { name: 'C', id: 3, index: 2 }
    ]);
    assert.deepEqual(proposalPlaceRefs([{ index: 2, id: 8, name: 'C' }], ['A', '', 'C']), [
        { name: 'C', id: 8, index: 1 }
    ]);
    assert.deepEqual(proposalPlaceRefs([{ index: 0, id: 8, name: '旧名' }], ['新名']), [], '手改名称不关联');
    assert.deepEqual(proposalPlaceRefs([{ index: 0, id: 8, name: ' 店 ' }], [' 店 ']), [
        { name: '店', id: 8, index: 0 }
    ], '名称与格子都去首尾空格');
    assert.deepEqual(proposalPlaceRefs(
        [{ index: 3, id: 8, name: 'A' }, { index: -1, id: 8, name: 'A' }, { index: 1.5, id: 8, name: 'A' }],
        ['A']
    ), [], 'index 越界或不是整数');
    assert.deepEqual(proposalPlaceRefs(
        [{ index: 3, id: 8, name: 'A' }, { index: -1, id: 8, name: 'A' }, { index: 0, id: 0, name: 'A' }],
        ['A']
    ), [], '非正整数 id');
    assert.deepEqual(proposalPlaceRefs(
        [{ index: 3, id: 8, name: 'A' }, { index: -1, id: 8, name: 'A' }, { index: 0, id: 8, name: 'A' }],
        ['A']
    ), [{ name: 'A', id: 8, index: 0 }]);
    const four = [0, 1, 2, 3].map((index) => ({ index: Math.min(index, 2), id: index + 1, name: 'ABCD'[index] }));
    assert.equal(proposalPlaceRefs(four, ['A', 'B', 'C', 'D']).length, 3, '最多 3 条');
    assert.deepEqual(proposalPlaceRefs(null, ['A']), []);
    assert.deepEqual(proposalPlaceRefs([{ index: 0, id: 8, name: 'A' }], null), []);
});

// =====================================================================================
// 汇总
// =====================================================================================
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
    for (const failure of failures) {
        console.error(`\nFAIL: ${failure.name}\n${failure.error?.stack || failure.error}`);
    }
    process.exitCode = 1;
}
