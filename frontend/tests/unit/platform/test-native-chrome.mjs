// 原生地图控件桥接（网页端会话）：npm run test:native-chrome
// 用假插件模拟原生端，覆盖握手、浮层接管、动作回执、会话丢失与故障回退。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomFoodChromeSheet } from '../../../src/discovery/randomFoodSheet.js';

globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);
globalThis.document = { visibilityState: 'visible', addEventListener() { } };

const { NativeMapChromeSession, nextNativeSheetIdentity, sanitizeItems, sanitizeSearch, sanitizeSheet, sanitizeDrawer, sanitizeSkin, sanitizeSkinImage, sanitizeTour, readTourLayout, readTabletLayout, readDrawerLayout, readFloatingRect, readSearchFieldBottom, NATIVE_CHROME_PROTOCOL, NATIVE_SHEETS, NATIVE_CHROME_ACTIONS } = await import("../../../src/platform/nativeMapChrome.js");
const { registerOverlay, getOverlayEntries } = await import("../../../src/components/overlay/overlayStack.js");

// iPad 横屏、竖屏与分屏的坐标由 Swift 回传。卡片与列表使用同一列，避让只在覆盖点位时生效。
{
    const { cardAvoidance, getMapSafeInsets } = await import('../../../src/map/viewport.js');
    const toolbar = { id: 'toolbar', x: 24, y: 718, width: 440, height: 72 };
    const card = { id: 'card', x: 24, y: 204, width: 440, height: 500 };
    const layout = { showing: true, tablet: { side: true }, slots: [toolbar, card] };
    const landscape = readTabletLayout(layout);
    assert.equal(landscape.side, true);
    assert.deepEqual(landscape.toolbar, { left: 24, top: 718, right: 464, bottom: 790 });
    assert.deepEqual(readTabletLayout({ ...layout, showing: false }), { ...landscape, card: null },
        '弹出网页菜单时仍保留列表占位，隐藏的卡片不触发地图避让');
    assert.equal(readTabletLayout({ ...layout, tablet: undefined }), null, 'iPhone 和窄分屏沿用系统卡片');
    assert.equal(readTabletLayout({ ...layout, slots: [toolbar] }).card, null);
    assert.equal(landscape.floating, null, '旧版原生没有按钮组位置，入口和公告留在原处');
    const buttons = { id: 'floating', x: 1134, y: 40, width: 52, height: 150 };
    const withButtons = readTabletLayout({ ...layout, slots: [toolbar, card, buttons] });
    assert.deepEqual(withButtons.floating, { left: 1134, top: 40, right: 1186, bottom: 190 });
    assert.deepEqual(readTabletLayout({ ...layout, showing: false, slots: [toolbar, card, buttons] }).floating, withButtons.floating,
        '按钮组暂时收起时占位仍有效，展会入口和公告不跳动');
    assert.equal(readTabletLayout({ ...layout, slots: [{ ...toolbar, width: 0 }] }), null);
    const box = { left: 0, top: 0, right: 1210, bottom: 834, width: 1210, height: 834 };
    assert.deepEqual(cardAvoidance({ x: 300, y: 400 }, landscape, box), { x: 537, y: 0 });
    assert.deepEqual(cardAvoidance({ x: 300, y: 760 }, landscape, box), { x: 537, y: 0 }, '侧栏下方的工具栏也会遮挡图钉');
    assert.equal(cardAvoidance({ x: 300, y: 150 }, landscape, box), null, '卡片上方点位不平移');
    assert.equal(cardAvoidance({ x: 800, y: 500 }, landscape, box), null, '右边可见区域保持原位');
    assert.deepEqual(cardAvoidance({ x: 605, y: 24 }, landscape, box), { x: 232, y: 393 }, '旋转后图钉不会留在状态栏下');
    assert.equal(cardAvoidance({ x: 1160, y: 180 }, landscape, box), null, '没有按钮组时右上角的点位不动');
    const clear = cardAvoidance({ x: 1160, y: 180 }, withButtons, box);
    assert.ok(clear && (1160 + clear.x < withButtons.floating.left - 24 || 180 + clear.y > withButtons.floating.bottom + 54), '按钮组下面的图钉要移出来');
    assert.equal(cardAvoidance({ x: 1160, y: 500 }, withButtons, box), null, '按钮组下方的点位不动');
    const portrait = readTabletLayout({ ...layout, tablet: { side: false },
        slots: [toolbar, { ...card, x: 157, width: 520, y: 710, height: 380 }] });
    assert.deepEqual(cardAvoidance({ x: 380, y: 820 }, portrait, { ...box, right: 834, bottom: 1210, width: 834, height: 1210 }),
        { x: 0, y: -445 });
    const shortWindow = { left: 0, top: 0, right: 600, bottom: 800, width: 600, height: 800 };
    const expanded = { side: false, card: { left: 86, right: 514, top: 42, bottom: 675 } };
    const shift = cardAvoidance({ x: 400, y: 600 }, expanded, shortWindow);
    const target = { x: 400 + shift.x, y: 600 + shift.y };
    assert.ok(target.x < expanded.card.left && target.y >= 120, '矮分屏中展开的卡片仅左侧留给图钉，右侧有定位按钮');
    assert.equal(cardAvoidance(target, expanded, shortWindow), null, '布局更新后已避让的图钉不反复平移');
    const query = document.querySelectorAll;
    try {
        document.querySelectorAll = () => [{ dataset: { side: 'left' }, getBoundingClientRect: () => ({ ...box, width: 440, right: 464 }) }];
        assert.deepEqual(getMapSafeInsets({ getBoundingClientRect: () => box }), { left: 464, right: 0, top: 0, bottom: 0 });
    } finally {
        document.querySelectorAll = query;
    }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// Random shares the same native popup contract through loading, retry and result actions.
{
    const loading = sanitizeSheet(randomFoodChromeSheet({ busy: true }));
    assert.equal(loading.id, 'random');
    assert.equal(loading.messageTone, 'loading');
    assert.ok(loading.actions.every(action => action.disabled && action.keepsOpen));
    const failed = sanitizeSheet(randomFoodChromeSheet({ error: 'request failed' }));
    assert.equal(failed.message, 'request failed');
    assert.equal(failed.messageTone, 'danger');
    const ready = sanitizeSheet(randomFoodChromeSheet({ result: {
        place: { id: 7, name: '店名', category: '面馆', description: '**简介**', latitude: 30, longitude: 120 }, distanceKm: 0.3, candidateCount: 4
    }, activeOrigin: { label: '展会' } }));
    assert.deepEqual(ready.actions.map(action => action.id), ['view', 'another']);
    assert.deepEqual(ready.sections[0].rows.map(row => row.id), ['center:map', 'center:pick']);
    assert.ok(ready.sections[0].title.includes('展会'));
    assert.ok(ready.sections[0].title.includes('5'));
    assert.deepEqual(ready.sections[1].rows.map(row => row.id), ['radius:0.5', 'radius:1', 'radius:3', 'radius:5', 'radius:10']);
    assert.equal(ready.sections[1].rows.find(row => row.tone === 'accent').id, 'radius:5');
    assert.ok(loading.sections[1].rows.every(row => row.disabled && row.keepsOpen));
    assert.ok(ready.actions.every(action => action.keepsOpen && !action.disabled));
    assert.equal(ready.paragraphs[0].title, '店名');
    assert.equal(ready.paragraphs[1].text, '简介');
    assert.ok(ready.subtitle.includes('展会'));
    assert.ok(randomFoodChromeSheet({ radiusKm: 0.5 }).subtitle.includes('500 米内'));
    assert.equal(JSON.stringify(ready).includes('latitude'), false, 'native receives display data, not coordinates');
}

// Switching activities while a native card is visible must invalidate its old callbacks.
{
    assert.equal(typeof nextNativeSheetIdentity, 'function');
    const first = nextNativeSheetIdentity(null, 'exhibition', 7);
    assert.equal(first.token, 1);
    assert.equal(nextNativeSheetIdentity(first, 'exhibition', 7), first, 'refreshing the same activity preserves its sheet');
    const second = nextNativeSheetIdentity(first, 'exhibition', 8);
    assert.equal(second.id, 'exhibition');
    assert.equal(second.token, 2, 'a different activity gets a new token and resets native expansion');
    const closed = nextNativeSheetIdentity(second, null);
    assert.equal(closed.id, null);
    assert.equal(nextNativeSheetIdentity(closed, 'exhibition', 8).token, 3, 'reopening a dismissed activity works');
    const place = nextNativeSheetIdentity(second, 'place');
    assert.equal(nextNativeSheetIdentity(place, 'place'), place, 'existing place cards retain their update behavior');
}

class FakePlugin {
    constructor(options = {}) {
        this.options = options;
        this.listeners = {};
        this.calls = [];
        this.acks = [];
        this.state = { session: null, visible: false, suspended: false, revision: 0 };
    }
    async capabilities() {
        return { protocolVersion: this.options.protocol ?? NATIVE_CHROME_PROTOCOL, searchResults: this.options.searchResults };
    }
    async attach({ sessionId, ownerId }) { this.calls.push('attach'); this.state = { ...this.state, session: sessionId, owner: ownerId, visible: false }; return { ready: true }; }
    async setState({ sessionId, revision, items, glass, search, sheet, drawer, tour, labels }) {
        this.calls.push(`setState:${revision}`);
        if (sessionId !== this.state.session) throw new Error('STALE_SESSION');
        this.state.labels = labels;
        this.state.glass = glass;
        this.state.items = items;
        this.state.tour = tour;
        this.state.search = search;
        this.state.sheet = sheet;
        this.state.drawer = drawer;
        this.state.revision = revision;
        if (!this.options.noLayout) {
            setTimeout(() => this.emit('layout', { sessionId, slots: [{ id: 'toolbar', x: 12, y: 740, width: 366, height: 60 }], occupiedRects: [], showing: this.state.visible && !this.state.suspended, bottomOccupied: 104 }), 2);
        }
        return { appliedRevision: revision };
    }
    async suspend({ sessionId }) { this.calls.push('suspend'); if (sessionId !== this.state.session) throw new Error('STALE'); this.state.suspended = true; return { hidden: true }; }
    async resume({ sessionId }) { this.calls.push('resume'); if (sessionId !== this.state.session) throw new Error('STALE'); this.state.visible = true; this.state.suspended = false; return { visible: true }; }
    async ackAction(args) { this.acks.push(args); if (!args.overlayOpened) this.state.suspended = false; return {}; }
    async heartbeat({ sessionId }) { if (this.options.deadHeartbeat || sessionId !== this.state.session) throw new Error('dead'); return { alive: true }; }
    async dispose({ sessionId }) {
        this.calls.push('dispose');
        if (this.options.deadDispose) return new Promise(() => { });
        if (sessionId === this.state.session) this.state = { ...this.state, session: null, visible: false };
        return { disposed: true };
    }
    async addListener(name, fn) {
        (this.listeners[name] ||= []).push(fn);
        return { remove: async () => { this.listeners[name] = (this.listeners[name] || []).filter((f) => f !== fn); } };
    }
    emit(name, data) { (this.listeners[name] || []).forEach((fn) => fn(data)); }
    tap(actionId, eventId = `e-${Math.random()}`) {
        this.emit('action', { sessionId: this.state.session, ownerId: this.state.owner, revision: this.state.revision, eventId, actionId });
        return eventId;
    }
    search(type, extra = {}) {
        this.emit('search', { sessionId: this.state.session, ownerId: this.state.owner, type, ...extra });
    }
}

const items = [
    { id: 'more', title: '更多', symbol: 'ellipsis.circle', opensOverlay: true },
    { id: 'locate', title: '定位', symbol: 'location', placement: 'floating' },
    { id: 'evil', title: 'x', symbol: 'trash' }
];

// ---- 白名单与字段清洗 ----
assert.deepEqual(sanitizeItems(items).map((i) => i.id), ['more', 'locate']);
assert.equal(sanitizeItems([{ id: 'more', title: 'x'.repeat(100), token: 'secret' }])[0].title.length, 24);
assert.equal('token' in sanitizeItems([{ id: 'more', token: 'secret' }])[0], false);
assert.deepEqual(sanitizeItems([
    { id: 'more' }, { id: 'favorites' }, { id: 'add' }, { id: 'search' },
    { id: 'account', avatarURL: 'https://example.com/users/1/avatar' }
]).map(({ id, placement }) => [id, placement]), [
    ['more', 'toolbar'], ['favorites', 'toolbar'], ['add', 'toolbar'], ['search', 'toolbar'], ['account', 'account']
]);
assert.equal(sanitizeItems([{ id: 'account', avatarURL: 'capacitor://localhost/assets/default.png' }])[0].avatarURL, 'capacitor://localhost/assets/default.png');
for (const avatarURL of ['javascript:alert(1)', 'file:///private/image.png', 'https://user:secret@example.com/avatar', 'broken']) {
    assert.equal(sanitizeItems([{ id: 'account', avatarURL }])[0].avatarURL, undefined);
}

function makeSession(plugin, extra = {}) {
    const modes = [];
    const actions = [];
    const session = new NativeMapChromeSession({
        ownerId: 'map-test',
        plugin,
        available: true,
        timing: { selfHideMs: 30, retryMs: 10000, handshakeMs: 200 },
        onAction: (id) => { actions.push(id); return extra.onAction ? extra.onAction(id) : true; },
        onModeChange: (mode) => modes.push(mode),
        onLayout: () => { }
    });
    return { session, modes, actions };
}

// ---- 握手成功：网页先隐藏，activate 后原生显示 ----
{
    const plugin = new FakePlugin();
    const { session, modes } = makeSession(plugin);
    const ok = await session.start({ items, theme: { primary: '#E2789F' } });
    assert.equal(ok, true);
    assert.deepEqual(modes, ['native']);
    assert.equal(plugin.state.visible, false, '网页工具栏隐藏前原生不可显示');
    await session.activate();
    assert.equal(plugin.state.visible, true);
    assert.deepEqual(plugin.state.items.map((i) => i.id), ['more', 'locate']);
    // 原生自带的文案随状态下发；图片序号的占位符留给原生替换
    assert.ok(Object.values(plugin.state.labels).every((text) => typeof text === 'string' && text.length > 0));
    assert.match(plugin.state.labels.imageNumber, /\{title\}.*\{index\}/);

    // 浮层打开 → 收起原生；浮层（含退出阶段）全部结束 → 恢复
    const overlay = registerOverlay({ kind: 'panel', onClose: () => { } });
    await tick(5);
    assert.equal(plugin.state.suspended, true);
    overlay.setStatus('closing');
    await tick(5);
    assert.equal(plugin.state.suspended, true, '退出动画期间保持收起');
    overlay.unregister();
    await tick(5);
    assert.equal(plugin.state.suspended, false);

    // 搜索是栏内动作：必须送达网页，不会收起原生栏；头像是独立动作。
    const received = [];
    session.onAction = (id) => { received.push(id); return true; };
    plugin.tap('search', 'search-1');
    await tick(30);
    assert.deepEqual(received, ['search']);
    assert.equal(plugin.acks.at(-1).overlayOpened, false);
    assert.equal(plugin.state.suspended, false);
    plugin.tap('account', 'account-1');
    await tick(30);
    assert.deepEqual(received, ['search', 'account']);

    // 原生按钮动作：打开了浮层 → 回执 overlayOpened=true；没有打开 → false，原生据此恢复
    let opened = null;
    session.onAction = (id) => { if (id === 'more') opened = registerOverlay({ kind: 'menu', onClose: () => { } }); return true; };
    plugin.state.suspended = true; // 原生点击会打开浮层的按钮时先本地收起
    plugin.tap('more', 'evt-1');
    await tick(30);
    assert.equal(plugin.acks.at(-1).eventId, 'evt-1');
    assert.equal(plugin.acks.at(-1).overlayOpened, true);
    opened.unregister();
    await tick(5);
    plugin.tap('locate', 'evt-2');
    await tick(30);
    assert.equal(plugin.acks.at(-1).overlayOpened, false);
    // 重复事件只处理一次
    const before = plugin.acks.length;
    plugin.tap('locate', 'evt-2');
    await tick(30);
    assert.equal(plugin.acks.length, before);
    // 非白名单动作被忽略
    plugin.tap('rm -rf', 'evt-3');
    await tick(30);
    assert.equal(plugin.acks.length, before);

    // 会话丢失（原生健康超时已自行收起）→ 立即恢复 Web
    plugin.emit('sessionLost', { sessionId: plugin.state.session, reason: 'heartbeat-timeout' });
    assert.equal(session.mode, 'web');
    await session.stop();
    assert.equal(getOverlayEntries().length, 0);
}

// ---- v3 原生搜索栏：状态清洗、随快照下发、输入事件只接受当前会话与白名单类型 ----
{
    assert.deepEqual(sanitizeSearch(undefined), { expanded: false, placeholder: '搜索', hint: '', busyLabel: '', busy: false, text: '', textVersion: 0, focusToken: 0, focus: false });
    const clean = sanitizeSearch({ expanded: 1, text: 'x'.repeat(300), textVersion: -3, focusToken: 2.5, placeholder: 'p'.repeat(80), token: 'secret' });
    assert.equal(clean.expanded, true);
    assert.equal(clean.text.length, 100);
    assert.equal(clean.placeholder.length, 40);
    assert.equal(clean.textVersion, 0);
    assert.equal(clean.focusToken, 0);
    assert.equal('token' in clean, false);

    const plugin = new FakePlugin();
    const events = [];
    const session = new NativeMapChromeSession({
        ownerId: 'map-search', plugin, available: true,
        timing: { selfHideMs: 30, retryMs: 10000, handshakeMs: 200 },
        onAction: () => true, onModeChange: () => { }, onSearch: (event) => events.push(event)
    });
    const search = { expanded: true, text: '火锅', textVersion: 3, focusToken: 1, focus: true, busy: false, placeholder: '搜店名', hint: '输入和回车搜索已收录地点', busyLabel: '查找未收录地点' };
    assert.equal(await session.start({ items, search }), true);
    await session.activate();
    assert.deepEqual(plugin.state.search, { ...search });
    session.update({ items, search: { ...search, busy: true } });
    await tick(5);
    assert.equal(plugin.state.search.busy, true);

    plugin.search('input', { text: '火锅店' });
    plugin.search('submit', { text: '火锅店' });
    plugin.search('focus', { focused: 1, text: '火锅店' });
    plugin.search('close');
    assert.deepEqual(events, [
        { type: 'input', text: '火锅店' },
        { type: 'submit', text: '火锅店' },
        { type: 'focus', focused: true, text: '火锅店' },
        { type: 'close' }
    ]);
    plugin.search('eval', { text: 'x' });
    plugin.emit('search', { sessionId: 'old', ownerId: 'map-search', type: 'input', text: 'stale' });
    plugin.emit('search', { sessionId: plugin.state.session, ownerId: 'other', type: 'input', text: 'other' });
    plugin.search('input', { text: 'y'.repeat(500) });
    assert.equal(events.length, 5, '非白名单、旧会话、其他所有者的事件被忽略');
    assert.equal(events.at(-1).text.length, 100);
    await session.stop();
    plugin.search('input', { text: 'after-stop' });
    assert.equal(events.length, 5, '会话结束后不再处理');
}

// Anchor the companion to the input itself, including changes when the keyboard appears.
{
    const layout = { showing: true, viewport: { height: 565 }, slots: [
        { id: 'toolbar', x: 12, y: 477, width: 366, height: 72 },
        { id: 'searchField', x: 12, y: 487, width: 300, height: 52 }
    ] };
    assert.equal(readSearchFieldBottom(layout), 78);
    assert.equal(readSearchFieldBottom({ ...layout, viewport: { height: 550 } }), 63);
    assert.equal(readSearchFieldBottom({ ...layout, showing: false }), null);
    assert.equal(readSearchFieldBottom({ ...layout, slots: layout.slots.slice(0, 1) }), null);
}

// The result list is an optional capability: older iOS shells still use the web dropdown.
for (const supported of [false, true]) {
    const plugin = new FakePlugin({ searchResults: supported });
    const events = [];
    const modes = [];
    const session = new NativeMapChromeSession({
        ownerId: 'map-results', plugin, available: true,
        timing: { selfHideMs: 30, retryMs: 10000, handshakeMs: 200 },
        onModeChange: (mode, searchResults) => modes.push([mode, searchResults]),
        onSearch: (event) => events.push(event)
    });
    const search = { expanded: true, text: '火锅', results: { token: 4, entries: [
        { kind: 'heading', id: 'site-heading', title: '已收录' },
        { kind: 'place', id: 'site:0', title: '火锅店', subtitle: '南街', longitude: 114, latitude: 22, trackExposure: true },
        { kind: 'button', id: 'external-search', title: '找未收录地点', disabled: true }
    ] } };
    try {
        assert.equal(await session.start({ items, search }), true);
        await session.activate();
        assert.deepEqual(modes.at(-1), ['native', supported]);
        assert.equal('results' in plugin.state.search, supported);
        if (supported) assert.equal('longitude' in plugin.state.search.results.entries[1], false);
        plugin.search('result', { token: 3, rowId: 'site:0' });
        plugin.search('result', { token: 4, rowId: 'unknown' });
        plugin.search('result', { token: 4, rowId: 'external-search' });
        plugin.search('exposure', { token: 4, rowId: 'site-heading' });
        plugin.search('exposure', { token: 4, rowId: 'site:0' });
        plugin.search('result', { token: 4, rowId: 'site:0' });
        assert.deepEqual(events, supported ? [
            { type: 'exposure', token: 4, rowId: 'site:0' },
            { type: 'result', token: 4, rowId: 'site:0' }
        ] : []);
    } finally {
        await session.stop();
    }
}

// ---- v4 原生面板：快照清洗、随状态下发、事件只接受当前会话与白名单 ----
{
    assert.equal(sanitizeSheet(null), null);
    assert.equal(sanitizeSheet({ id: 'evil', title: 'x' }), null, '非白名单面板不下发');
    const many = Array.from({ length: 400 }, (_, i) => ({ id: `place-${i}`, title: `店 ${i}`, longitude: 113.7, latitude: 23.0 }));
    const clean = sanitizeSheet({
        id: 'favorites', token: 7, title: 't'.repeat(100), size: 'list', messageTone: 'boom',
        sections: [{ id: 'places', style: 'weird', rows: [...many, { id: 'place-1', title: 'dup' }, { title: 'no id' }] }]
    });
    assert.equal(clean.token, 7);
    assert.equal(clean.title.length, 80, '标题最多 80 字（展会名）');
    assert.equal(clean.size, 'list');
    assert.equal(clean.messageTone, undefined);
    assert.equal(clean.sections[0].style, 'list');
    assert.equal(clean.sections[0].rows.length, 300, '行数封顶');
    assert.equal('longitude' in clean.sections[0].rows[0], false, '不向原生传地点坐标');
    assert.equal(new Set(clean.sections[0].rows.map((row) => row.id)).size, 300, '行 id 去重');
    assert.equal(sanitizeSheet({ id: 'account', sections: [{ rows: [{ id: 'x', tone: 'evil' }] }] }).sections[0].rows[0].tone, undefined);
    assert.equal(sanitizeSheet({ id: 'more', title: '更多功能' }), null, 'v6 起“更多”不再是面板');

    // v6 地点卡片：两段停靠（card）、左上角圆钮、操作按钮封顶 6 个、keepsOpen / expands 透传、正文与地址截断、图片只收 https
    const place = sanitizeSheet({
        id: 'place', token: 3, title: '老码头火锅', size: 'card', detail: 'd'.repeat(4600), caption: 'a'.repeat(300),
        leading: { id: 'favorite', title: '收藏', symbol: 'heart.fill', tone: 'accent', keepsOpen: true, latitude: 1 },
        actions: Array.from({ length: 9 }, (_, i) => ({ id: `a${i}`, title: `操作${i}`, tone: i === 0 ? 'accent' : undefined, keepsOpen: true, expands: i === 3, latitude: 1 })),
        detailFooterAction: { id: 'report', title: '举报', symbol: 'flag', keepsOpen: true, latitude: 1 },
        detailAction: { id: 'translate', title: '显示翻译', symbol: 'character.bubble', keepsOpen: true, latitude: 1 },
        gallery: [
            { id: 'exterior', title: '外观', images: ['https://img.example.com/a.jpg', 'http://img.example.com/b.jpg', 'javascript:alert(1)', 'https://user:pw@img.example.com/c.jpg', 'capacitor://localhost/x.png', ...Array.from({ length: 20 }, (_, i) => `https://img.example.com/${i}.jpg`)] },
            { id: 'menu', title: '菜单', images: ['http://only-http.example.com/m.jpg'] },
            { id: 'x1', images: ['https://a.example.com/1.jpg'] }, { id: 'x2', images: ['https://a.example.com/2.jpg'] },
            { id: 'x3', images: ['https://a.example.com/3.jpg'] }, { id: 'x4', images: ['https://a.example.com/4.jpg'] }
        ]
    });
    assert.equal(place.size, 'card');
    assert.equal(place.detail.length, 4000);
    assert.equal(place.caption.length, 200);
    assert.deepEqual(place.leading, { id: 'favorite', title: '收藏', subtitle: undefined, symbol: 'heart.fill', tone: 'accent', disabled: false, keepsOpen: true, expands: false });
    assert.equal(place.actions.length, 6);
    assert.equal(place.actions[0].tone, 'accent');
    assert.equal(place.actions.every((action) => action.keepsOpen), true);
    assert.deepEqual(place.actions.map((action) => action.expands), [false, false, false, true, false, false]);
    assert.equal('latitude' in place.actions[0], false);
    assert.equal(place.detailFooterAction.id, 'report');
    assert.equal(place.detailFooterAction.keepsOpen, true);
    assert.equal('latitude' in place.detailFooterAction, false);
    assert.equal(place.detailAction.id, 'translate');
    assert.equal(place.detailAction.keepsOpen, true, '点「显示翻译」不收起店卡');
    assert.equal('latitude' in place.detailAction, false);
    assert.equal(place.gallery[0].images[0], 'https://img.example.com/a.jpg');
    assert.equal(place.gallery[0].images.length, 12, '每组最多 12 张');
    assert.equal(place.gallery[0].images.every((url) => url.startsWith('https://') && !url.includes('@')), true, '只收不带凭据的 https 图片');
    assert.deepEqual(place.gallery.map((group) => group.id), ['exterior', 'x1', 'x2'], '没有有效图片的组被丢弃，最多 4 组');
    assert.deepEqual(place.gallery[1].thumbnails, ['https://a.example.com/1.jpg'], '未给缩略图时回退为原图');

    // 缩略图与原图逐项对应：原图无效的项连同缩略图一起丢弃，缩略图无效时回退为原图
    const thumbs = sanitizeSheet({
        id: 'place', size: 'card',
        gallery: [{ id: 'exterior', images: ['https://img.example.com/a.jpg', 'http://bad/b.jpg', 'https://img.example.com/c.jpg', 'https://img.example.com/d.jpg'], thumbnails: ['https://img.example.com/a.jpg?x-oss-process=t', 'https://img.example.com/b.jpg?x-oss-process=t', 'javascript:alert(1)'] }]
    }).gallery[0];
    assert.deepEqual(thumbs.images, ['https://img.example.com/a.jpg', 'https://img.example.com/c.jpg', 'https://img.example.com/d.jpg']);
    assert.deepEqual(thumbs.thumbnails, ['https://img.example.com/a.jpg?x-oss-process=t', 'https://img.example.com/c.jpg', 'https://img.example.com/d.jpg']);
    assert.equal(sanitizeSheet({ id: 'place', size: 'huge' }).size, 'fit');
    // 条件行（cond && {...}）为 false / null 时直接跳过，不能变成 id 为 "false" 的按钮
    assert.deepEqual(
        sanitizeSheet({ id: 'place', size: 'card', actions: [{ id: 'navigate', title: '导航' }, false, null, 0, 'oops', { id: 'details', title: '详情' }] }).actions.map((action) => action.id),
        ['navigate', 'details']
    );
    assert.equal(sanitizeSheet({ id: 'account' }).leading, undefined);
    assert.deepEqual(sanitizeSheet({ id: 'account' }).actions, []);
    assert.deepEqual(sanitizeSheet({ id: 'account' }).gallery, []);
    assert.equal('interactive' in sanitizeSheet({ id: 'place', interactive: true }), false, 'v6 由 card 决定地图是否可操作');

    // v9 可点的副标题与地址行：与面板行相同的白名单字段，非对象丢弃
    assert.equal(NATIVE_CHROME_PROTOCOL, 19);
    // v19 评价 / 打卡面板：新分组样式、输入框、分布条长度、选中项、锁定与成功提示
    const v19 = sanitizeSheet({ id: 'checkIn', locked: 1, messageTone: 'success', sections: [
        { id: 'description', style: 'input', field: { id: 'description', value: 'x'.repeat(1200), maxLength: 5000, placeholder: 'p'.repeat(80), disabled: 1, evil: 1 } },
        { id: 'broken', style: 'input', field: { value: 'no id' } },
        { id: 'bars', style: 'bars', rows: [{ id: 'a', value: 1.7 }, { id: 'b', value: -2 }, { id: 'c', value: 'x' }, { id: 'd', value: '' }, { id: 'e', value: 0.25 }] },
        { id: 'grid', style: 'grid', rows: [{ id: 'g1', selected: true, tone: 'success' }, { id: 'g2', selected: 'yes' }] },
        { id: 'stat', style: 'stat' }, { id: 'note', style: 'note' }, { id: 'photos', style: 'photos' }, { id: 'odd', style: 'evil' }
    ] });
    assert.equal(v19.locked, undefined, 'locked 只认 true');
    assert.equal(sanitizeSheet({ id: 'checkIn', locked: true }).locked, true);
    assert.equal(v19.messageTone, 'success');
    assert.deepEqual(v19.sections.map((item) => item.style), ['input', 'list', 'bars', 'grid', 'stat', 'note', 'photos', 'list'], '缺 id 的输入框与未知样式按普通列表');
    assert.deepEqual(v19.sections[0].field, { id: 'description', value: 'x'.repeat(1000), placeholder: 'p'.repeat(60), maxLength: 1000, disabled: true });
    assert.equal('field' in v19.sections[1], false);
    assert.deepEqual(v19.sections[2].rows.map((row) => row.value), [1, 0, undefined, undefined, 0.25], '长度夹在 0–1，无效值不下发');
    assert.deepEqual(v19.sections[3].rows.map((row) => [row.selected, row.tone]), [[true, 'success'], [undefined, undefined]]);
    assert.equal('selected' in sanitizeSheet({ id: 'rating', sections: [{ rows: [{ id: 'r' }] }] }).sections[0].rows[0], false, '没选中时不带字段');
    assert.equal(sanitizeSheet({ id: 'rating', title: '评价' }).id, 'rating');
    // v16 地区下拉菜单（menu 分组）与地点卡片展开后的几行副标题（最多 3 行，空行丢弃）
    const menuSheet = sanitizeSheet({ id: 'filter', size: 'list', sections: [{ id: 'region-province', style: 'menu', rows: [{ id: 'region:province:', title: '不限', tone: 'accent' }] }] });
    assert.equal(menuSheet.sections[0].style, 'menu');
    const twoLines = sanitizeSheet({ id: 'place', size: 'card', subtitle: '4.0 | 人均 ¥30', subtitleExpanded: ['4.0（1人） | 人均 ¥30', '', '粤菜, 火锅店', 'x', 'y', 3] });
    assert.deepEqual(twoLines.subtitleExpanded, ['4.0（1人） | 人均 ¥30', '粤菜, 火锅店', 'x']);
    assert.equal(sanitizeSheet({ id: 'place', subtitleExpanded: 'nope' }).subtitleExpanded, undefined);
    // v15 双头拉杆：数值夹在范围内、低高不交叉；非 range 样式不带 range；link 语气保留
    const ranged = sanitizeSheet({ id: 'filter', size: 'list', sections: [
        { id: 'cost', style: 'range', rows: [], range: { id: 'cost', min: 0, max: 200, step: 5, low: 250, high: -3, labels: ['低', '高'], valueFormat: '¥%d', evil: 1 } },
        { id: 'tags', style: 'chips', rows: [{ id: 'tags:more', title: '展开', tone: 'link' }], range: { min: 0, max: 1 } }
    ] });
    assert.deepEqual([ranged.sections[0].style, ranged.sections[0].range.low, ranged.sections[0].range.high, 'evil' in ranged.sections[0].range], ['range', 0, 200, false]);
    assert.equal('range' in ranged.sections[1], false);
    assert.equal(ranged.sections[1].rows[0].tone, 'link');
    assert.equal(sanitizeSheet({ id: 'filter', sections: [{ style: 'range', range: { min: 5, max: 5 } }] }).sections[0].style, 'list');
    // Swift 插件的协议版本与面板 / 动作白名单必须与网页一致：网页新增面板忘了改 Swift 时，原生会静默丢掉它
    const swift = readFileSync(new URL('../../../ios/App/App/NativeMapChromePlugin.swift', import.meta.url), 'utf8');
    const swiftSet = (name) => [...swift.split(`static let ${name}: Set<String> = [`)[1].split(']')[0].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
    assert.equal(Number(swift.match(/static let protocolVersion = (\d+)/)[1]), NATIVE_CHROME_PROTOCOL);
    assert.deepEqual(swiftSet('allowedSheets'), [...NATIVE_SHEETS].sort());
    assert.deepEqual(swiftSet('allowedActions'), [...NATIVE_CHROME_ACTIONS].sort());
    // v19 分组样式：Swift 解析与面板渲染都认这几种（静态对照，Swift 未在此编译）
    const sheetsSwift = readFileSync(new URL('../../../ios/App/App/MapChromeSheets.swift', import.meta.url), 'utf8');
    assert.ok(swift.includes('["stat", "note", "bars", "grid", "photos"].contains(rawStyle)'), 'Swift 解析 v19 分组样式');
    for (const style of ['stat', 'note', 'bars', 'grid', 'photos', 'input']) {
        assert.ok(sheetsSwift.includes(`section.style == "${style}"`), `Swift 面板渲染 ${style} 分组`);
    }
    assert.ok(sheetsSwift.includes('sendSheetInput') || readFileSync(new URL('../../../ios/App/App/MapChromeModel.swift', import.meta.url), 'utf8').includes('onSheetEvent?("input"'), 'Swift 回传输入事件');
    const linked = sanitizeSheet({ id: 'exhibition', size: 'card', subtitle: '场馆', caption: '场馆',
        subtitleAction: { id: 'venue', title: '查看', symbol: 'mappin.and.ellipse', coords: [1, 2] }, captionAction: 'venue' });
    assert.deepEqual(linked.subtitleAction, { id: 'venue', title: '查看', subtitle: undefined, symbol: 'mappin.and.ellipse', tone: undefined, disabled: false, keepsOpen: false, expands: false });
    assert.equal(linked.captionAction, undefined);
    assert.equal(sanitizeSheet({ id: 'place' }).subtitleAction, undefined);

    // v8 主题皮肤：按钮、面板行与关闭钮可带皮肤图片；装饰只下发有图片的项；不传底纹
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    for (const good of [png, 'capacitor://localhost/assets/icon-1a2b.png', 'https://cdn.example.com/a.webp', 'http://192.168.1.2:5173/src/skins/packs/a/i.png']) {
        assert.equal(typeof sanitizeSkinImage(good), 'string', good);
    }
    for (const bad of ['data:image/svg+xml;base64,PHN2Zz4=', 'data:text/html;base64,PGI+', 'data:image/png;base64,<script>', 'javascript:alert(1)',
        '/assets/a.png', 'https://u:p@cdn.example.com/a.png', 'data:image/png;base64,' + 'A'.repeat(300_001), 42, null]) {
        assert.equal(sanitizeSkinImage(bad), undefined, String(bad).slice(0, 40));
    }
    const skinned = sanitizeItems([{ id: 'favorites', symbol: 'heart', image: png, imageTemplate: 1 }, { id: 'add', symbol: 'plus', image: 'javascript:x', imageTemplate: true }]);
    assert.deepEqual([skinned[0].image, skinned[0].imageTemplate], [png, true]);
    assert.equal('image' in skinned[1] || 'imageTemplate' in skinned[1], false, '无效图片时只用 SF Symbol');
    const skinCard = sanitizeSheet({ id: 'place', size: 'card', closeImage: png, closeImageTemplate: true, leading: { id: 'share', image: png },
        actions: [{ id: 'navigate', image: 'capacitor://localhost/assets/nav.png' }, { id: 'edit' }], sections: [{ rows: [{ id: 'rating', image: png }] }] });
    assert.deepEqual([skinCard.closeImage, skinCard.closeImageTemplate, skinCard.leading.image, skinCard.leading.imageTemplate], [png, true, png, false]);
    assert.equal(skinCard.actions[0].image, 'capacitor://localhost/assets/nav.png');
    assert.equal('image' in skinCard.actions[1], false);
    assert.equal(skinCard.sections[0].rows[0].image, png);
    const predictions = sanitizeSheet({ id: 'place', sections: [{ rows: [
        { id: 'valid', subtitle: '预计你会给 3.6 · 去评价', subtitleEmphasis: '3.6' },
        { id: 'unmatched', subtitle: '暂无预测', subtitleEmphasis: '3.6' }
    ] }] }).sections[0].rows;
    assert.equal(predictions[0].subtitleEmphasis, '3.6', 'the native card receives the predicted value separately');
    assert.equal(predictions[1].subtitleEmphasis, undefined, 'an emphasis not present in the subtitle is discarded');
    assert.equal('closeImage' in sanitizeSheet({ id: 'place', closeImage: 'nope' }), false);
    assert.deepEqual(sanitizeSkin(null), {});
    assert.deepEqual(sanitizeSkin({
        avatarFrame: { image: png, scale: 9 },
        ornamentStart: { image: png, width: 500, height: 30, x: -999, y: 'up' },
        ornamentEnd: { width: 40 },
        pedestal: { image: png, width: 52, height: 52, y: -6 },
        selectedColor: '#8C6BB1',
        toolbarTexture: png
    }), {
        avatarFrame: { image: png, scale: 2 },
        ornamentStart: { image: png, width: 200, height: 30, x: -200, y: -20 },
        pedestal: { image: png, width: 52, height: 52, y: -6 },
        selectedColor: '#8C6BB1'
    });
    assert.equal(sanitizeSkin({ selectedColor: 'rgba(0,0,0,.5)' }).selectedColor, undefined, '原生只收 #RRGGBB');

    // v7 展会卡片：标题左侧图标只收 https，分段正文最多 4 段、空段丢弃、截断
    const exhibition = sanitizeSheet({
        id: 'exhibition', token: 2, title: '秋日展会', size: 'card', image: 'https://cdn.example.com/icon.png',
        paragraphs: [
            { id: 'description', title: '展会简介', text: 's'.repeat(2600), markdown: 'm'.repeat(4500) },
            { id: 'empty', title: '空', text: '   ' },
            false,
            { title: 't'.repeat(60), text: '上海 · 周六' },
            { id: 'p3', text: '3' }, { id: 'p4', text: '4' }, { id: 'p5', text: '5' }
        ]
    });
    assert.equal(exhibition.id, 'exhibition');
    assert.equal(exhibition.image, 'https://cdn.example.com/icon.png');
    assert.deepEqual(exhibition.paragraphs.map((p) => p.id), ['description', 'paragraph-3', 'p3', 'p4']);
    assert.equal(exhibition.paragraphs[0].text.length, 2000);
    assert.equal(exhibition.paragraphs[1].title.length, 40);
    assert.equal(exhibition.paragraphs[0].markdown.length, 4000, '行内 Markdown 截断');
    assert.equal(exhibition.paragraphs[1].markdown, undefined, '没有 markdown 时只有纯文本');
    for (const image of ['http://cdn.example.com/icon.png', 'capacitor://localhost/favicon.png', '/uploads/a.png', 'https://u:p@cdn.example.com/a.png']) {
        assert.equal(sanitizeSheet({ id: 'exhibition', image }).image, undefined, `不下发 ${image}`);
    }
    assert.deepEqual(sanitizeSheet({ id: 'place' }).paragraphs, []);

    // v10 操作指引：不展开更多功能时 target 只能是按钮 id 或 drawer；展开时是更多功能里的一行
    assert.equal(sanitizeTour(null), null);
    assert.equal(sanitizeTour(false), null);
    assert.deepEqual(sanitizeTour({ step: 'search', target: 'search' }), { step: 'search', target: 'search', drawer: false });
    assert.deepEqual(sanitizeTour({ step: 'more', target: 'drawer', drawer: 0 }), { step: 'more', target: 'drawer', drawer: false });
    assert.deepEqual(sanitizeTour({ step: 'x', target: 'evil' }), { step: 'x', target: null, drawer: false }, '未知按钮只变暗');
    assert.deepEqual(sanitizeTour({ step: 'alongRoute', target: 'alongRoute', drawer: true, rect: [1] }), { step: 'alongRoute', target: 'alongRoute', drawer: true });
    assert.deepEqual(sanitizeTour({ step: 'welcome'.repeat(10), target: null }), { step: 'welcome'.repeat(10).slice(0, 32), target: null, drawer: false });
    const tourLayout = {
        showing: true,
        tour: { step: 'locate', drawerOpen: false },
        slots: [
            { id: 'toolbar', x: 12, y: 740, width: 366, height: 72 },
            { id: 'locate', x: 328, y: 676, width: 50, height: 50 },
            { id: 'tour', x: 328, y: 676, width: 50, height: 50 },
            { id: 'panel', x: 0, y: 0, width: 390, height: 300 },
            { id: 'broken', x: 'a', y: 0, width: 10, height: 10 }
        ]
    };
    assert.deepEqual(readTourLayout(tourLayout), {
        step: 'locate',
        rect: { left: 328, top: 676, right: 378, bottom: 726 },
        chrome: { left: 12, top: 676, right: 378, bottom: 812 },
        drawerOpen: false
    }, '目标位置与原生控件外框（不含指引期间隐藏的面板）');
    assert.equal(readTourLayout({ ...tourLayout, showing: false }), null, '原生控件收起时没有位置');
    const tabletTour = { ...tourLayout, tablet: { side: true }, slots: [
        { id: 'toolbar', x: 24, y: 718, width: 440, height: 72 },
        { id: 'floating', x: 1134, y: 40, width: 52, height: 150 },
        { id: 'filter', x: 1134, y: 90, width: 52, height: 50 },
        { id: 'tour', x: 330, y: 724, width: 60, height: 60 }
    ] };
    assert.deepEqual(readTourLayout(tabletTour).chrome, { left: 24, top: 718, right: 464, bottom: 790 },
        'iPad 的按钮组在右上角，和工具栏合成一个外框会占满窗口，说明卡片只避开工具栏');
    assert.equal(readTourLayout({ ...tourLayout, tour: undefined }), null);
    assert.equal(readTourLayout({ ...tourLayout, slots: tourLayout.slots.filter((slot) => slot.id !== 'tour') }).rect, null, '目标还没回传');
    assert.equal(readTourLayout({ ...tourLayout, tour: { step: 'more', drawerOpen: 1 } }).drawerOpen, true);

    // 布局里的更多功能状态（底栏小伙伴起飞）：旧版原生不带、控件收起、高度无效时都当作收起
    const closedDrawer = { open: false, dragging: false, height: 0 };
    assert.deepEqual(readDrawerLayout({ showing: true, drawer: { open: true, dragging: false, height: 311.6 } }), { open: true, dragging: false, height: 312 });
    assert.deepEqual(readDrawerLayout({ showing: true, drawer: { open: false, dragging: true, height: 300 } }), { open: false, dragging: true, height: 300 });
    assert.deepEqual(readDrawerLayout({ showing: true }), closedDrawer, '旧版原生没有 drawer');
    assert.deepEqual(readDrawerLayout({ showing: false, drawer: { open: true, height: 300 } }), closedDrawer, '控件收起');
    assert.deepEqual(readDrawerLayout({ showing: true, drawer: { open: true, height: 0 } }), closedDrawer, '还没量到高度');
    assert.deepEqual(readDrawerLayout({ showing: true, drawer: { open: 'yes', dragging: 1, height: 300 } }), closedDrawer, '只认布尔值');
    assert.deepEqual(readDrawerLayout({ showing: true, drawer: { open: true, height: 1e9 } }).height, 2000, '高度封顶');
    assert.deepEqual(readDrawerLayout(null), closedDrawer);

    // 右侧浮动按钮组的外框（底栏小伙伴爬它）：只取浮动按钮的 slot，合成一个框
    const floatingLayout = { showing: true, slots: [
        { id: 'toolbar', x: 12, y: 740, width: 366, height: 72 },
        { id: 'listView', x: 328, y: 576, width: 50, height: 50 },
        { id: 'filter', x: 328, y: 626, width: 50, height: 50 },
        { id: 'locate', x: 328.4, y: 676, width: 50, height: 50 },
        { id: 'broken', x: 'a', y: 0, width: 1, height: 1 }
    ] };
    assert.deepEqual(readFloatingRect(floatingLayout, ['listView', 'filter', 'locate']), { left: 328, top: 576, right: 378, bottom: 726 });
    assert.deepEqual(readFloatingRect(floatingLayout, ['locate']), { left: 328, top: 676, right: 378, bottom: 726 });
    assert.equal(readFloatingRect({ ...floatingLayout, showing: false }, ['locate']), null, '原生控件收起');
    assert.equal(readFloatingRect(floatingLayout, []), null);
    assert.equal(readFloatingRect({ showing: true, slots: [{ id: 'toolbar', x: 0, y: 0, width: 1, height: 1 }] }, ['locate']), null, '还没回传');

    // v6 更多功能（工具栏上滑）：没有可显示的行时不下发，行数封顶
    assert.equal(sanitizeDrawer(null), null);
    assert.equal(sanitizeDrawer({ sections: [{ id: 'actions', rows: [] }] }), null);
    const drawer = sanitizeDrawer({
        sections: [
            { id: 'actions', title: '更多功能', rows: Array.from({ length: 50 }, (_, i) => ({ id: `r${i}`, title: `功能${i}`, run: () => { } })) },
            { id: 'about', style: 'footnote', footer: 'v2', rows: [{ id: 'icp', title: '备案', url: 'https://beian.example.com' }] }
        ]
    });
    assert.equal(drawer.sections[0].title, '更多功能');
    assert.equal(drawer.sections[0].rows.length + drawer.sections[1].rows.length, 40, '行数封顶');
    assert.equal('run' in drawer.sections[0].rows[0], false, '不向原生传函数或链接');
    assert.equal(drawer.sections[1].style, 'footnote');

    const plugin = new FakePlugin();
    const events = [];
    const drawerEvents = [];
    const session = new NativeMapChromeSession({
        ownerId: 'map-sheet', plugin, available: true,
        timing: { selfHideMs: 30, retryMs: 10000, handshakeMs: 200 },
        onAction: () => true, onModeChange: () => { }, onSheet: (event) => events.push(event),
        onDrawer: (event) => drawerEvents.push(event)
    });
    assert.equal(await session.start({ items }), true);
    await session.activate();
    assert.equal(plugin.state.sheet, null, '没有面板时下发 null');
    assert.equal(plugin.state.drawer, null, '没有更多功能时下发 null');
    session.update({
        items,
        sheet: { id: 'account', token: 2, title: '住民', sections: [{ id: 'account', rows: [{ id: 'settings', title: '设置', symbol: 'gear' }] }] },
        drawer: { sections: [{ id: 'actions', rows: [{ id: 'random', title: '随机美食', symbol: 'dice' }] }] }
    });
    await tick(5);
    assert.equal(plugin.state.sheet.id, 'account');
    assert.equal(plugin.state.sheet.sections[0].rows[0].symbol, 'gear');
    assert.equal(plugin.state.drawer.sections[0].rows[0].symbol, 'dice');
    assert.equal(plugin.state.tour, null, '没有指引时下发 null');
    session.update({ items, tour: { step: 'more', target: 'drawer', drawer: false, practice: 'drawer' } });
    await tick(5);
    assert.deepEqual(plugin.state.tour, { step: 'more', target: 'drawer', drawer: false }, '指引只下发步骤与目标');

    const emitSheet = (extra) => plugin.emit('sheet', { sessionId: plugin.state.session, ownerId: 'map-sheet', ...extra });
    emitSheet({ type: 'select', sheetId: 'account', token: 2, rowId: 'settings' });
    emitSheet({ type: 'dismiss', sheetId: 'account', token: 2 });
    emitSheet({ type: 'select', sheetId: 'account', token: 2 });
    emitSheet({ type: 'run', sheetId: 'account', token: 2, rowId: 'settings' });
    emitSheet({ type: 'select', sheetId: 'admin', token: 2, rowId: 'x' });
    emitSheet({ type: 'select', sheetId: 'more', token: 2, rowId: 'random' });
    plugin.emit('sheet', { sessionId: 'old', ownerId: 'map-sheet', type: 'dismiss', sheetId: 'account', token: 2 });
    // v11 住民的地点列表
    emitSheet({ type: 'select', sheetId: 'userPlaces', token: 3, rowId: 'place-7' });
    emitSheet({ type: 'dismiss', sheetId: 'userPlaces', token: 3 });
    // v19 打卡的输入框：文字可为空、截断到 1000 字；缺行 id 或文字不是字符串时忽略
    emitSheet({ type: 'input', sheetId: 'checkIn', token: 4, rowId: 'description', text: '' });
    emitSheet({ type: 'input', sheetId: 'checkIn', token: 4, rowId: 'description', text: 'y'.repeat(1500) });
    emitSheet({ type: 'input', sheetId: 'checkIn', token: 4, text: 'no row' });
    emitSheet({ type: 'input', sheetId: 'checkIn', token: 4, rowId: 'description', text: 42 });
    emitSheet({ type: 'select', sheetId: 'rating', token: 5, rowId: 'rate:4' });
    assert.deepEqual(events, [
        { type: 'select', sheetId: 'account', token: 2, rowId: 'settings' },
        { type: 'dismiss', sheetId: 'account', token: 2 },
        { type: 'select', sheetId: 'userPlaces', token: 3, rowId: 'place-7' },
        { type: 'dismiss', sheetId: 'userPlaces', token: 3 },
        { type: 'input', sheetId: 'checkIn', token: 4, rowId: 'description', text: '' },
        { type: 'input', sheetId: 'checkIn', token: 4, rowId: 'description', text: 'y'.repeat(1000) },
        { type: 'select', sheetId: 'rating', token: 5, rowId: 'rate:4' }
    ], '缺行 id、未知类型、非白名单面板、旧会话的事件被忽略');

    const emitDrawer = (extra) => plugin.emit('drawer', { sessionId: plugin.state.session, ownerId: 'map-sheet', ...extra });
    emitDrawer({ type: 'select', rowId: 'random' });
    emitDrawer({ type: 'select' });
    emitDrawer({ type: 'expand', rowId: 'random' });
    emitDrawer({ type: 'select', rowId: 'r'.repeat(100) });
    plugin.emit('drawer', { sessionId: 'old', ownerId: 'map-sheet', type: 'select', rowId: 'random' });
    plugin.emit('drawer', { sessionId: plugin.state.session, ownerId: 'other', type: 'select', rowId: 'random' });
    assert.deepEqual(drawerEvents, [
        { type: 'select', rowId: 'random' },
        { type: 'select', rowId: 'r'.repeat(64) }
    ], '缺行 id、未知类型、旧会话、其他所有者的更多功能事件被忽略');
    await session.stop();
    emitDrawer({ type: 'select', rowId: 'random' });
    assert.equal(drawerEvents.length, 2, '会话结束后不再处理');
}

// ---- 能力不足 / 协议不符 / 没有布局：保持 Web，不留下原生会话 ----
for (const options of [{ protocol: 18 }, { protocol: 16 }, { protocol: 1 }, { protocol: 2 }, { protocol: 3 }, { protocol: 4 }, { protocol: 5 }, { protocol: 999 }, { noLayout: true }]) {
    const plugin = new FakePlugin(options);
    const { session, modes } = makeSession(plugin);
    assert.equal(await session.start({ items }), false, JSON.stringify(options));
    assert.deepEqual(modes, []);
    assert.equal(session.mode, 'web');
    assert.equal(plugin.state.session, null, '握手失败后原生会话被销毁');
    await session.stop();
}

// ---- v17：住民关掉玻璃时仍由原生接管，只把偏好随状态下发（iOS 18–25 不画玻璃由原生自己决定） ----
{
    const plugin = new FakePlugin();
    const { session, modes } = makeSession(plugin);
    assert.equal(await session.start({ items }), true);
    assert.deepEqual(modes, ['native']);
    assert.equal(plugin.state.glass, true, '默认使用玻璃偏好');
    session.update({ items, glass: false });
    await tick(5);
    assert.equal(plugin.state.glass, false, '关掉玻璃只随状态下发，不退回网页');
    assert.equal(session.mode, 'native');
    await session.stop();
}

// ---- 运行中故障：确认原生已隐藏后才恢复 Web ----
{
    const plugin = new FakePlugin({ deadDispose: true });
    const { session, modes } = makeSession(plugin);
    assert.equal(await session.start({ items }), true);
    await session.activate();
    plugin.options.deadHeartbeat = true;
    session._heartbeat();
    await tick(5);
    assert.equal(session.mode, 'native', 'dispose 无回执时不能立刻恢复 Web');
    await tick(1700); // CALL_TIMEOUT (1.5s) + selfHide (30ms)
    assert.equal(session.mode, 'web');
    assert.deepEqual(modes, ['native', 'web']);
    await session.stop();
}

// ---- 真实 @capacitor/core 插件代理：代理对 then 也返回方法，不能直接作为 Promise 结果 ----
// （曾导致真机上 await loadPlugin() 永远挂起、始终停在网页工具栏；上面的用例注入假插件，测不到这条路径）
{
    const plugin = new FakePlugin();
    globalThis.webkit = { messageHandlers: { bridge: { postMessage() { } } } };
    const promiseMethods = ['capabilities', 'attach', 'setState', 'ackAction', 'suspend', 'resume', 'heartbeat', 'dispose', 'removeAllListeners'];
    globalThis.Capacitor = {
        PluginHeaders: [{
            name: 'NativeMapChrome',
            methods: [...promiseMethods.map((name) => ({ name, rtype: 'promise' })), { name: 'addListener' }, { name: 'removeListener' }]
        }],
        nativePromise: (pluginName, method, options) => plugin[method](options),
        nativeCallback: (pluginName, method, options, callback) => {
            if (method === 'addListener') plugin.addListener(options.eventName, callback);
            return `cb-${options && options.eventName}`;
        }
    };
    const { getNativeChromeStatus } = await import("../../../src/platform/nativeMapChrome.js");
    const { session, modes } = makeSession(null);
    const result = await Promise.race([session.start({ items }), tick(3000).then(() => 'hang')]);
    assert.equal(result, true, '通过真实插件代理握手不能挂起');
    assert.deepEqual(modes, ['native']);
    assert.equal(getNativeChromeStatus().state, 'native');
    await session.activate();
    assert.equal(plugin.state.visible, true);
    await session.stop();
}

// ---- 握手失败会记录原因并退避重试 ----
{
    const { getNativeChromeStatus } = await import("../../../src/platform/nativeMapChrome.js");
    const plugin = new FakePlugin({ noLayout: true });
    const session = new NativeMapChromeSession({
        ownerId: 'map-retry', plugin, available: true,
        timing: { selfHideMs: 30, retryMs: 20, handshakeMs: 30 },
        onAction: () => true, onModeChange: () => { }
    });
    assert.equal(await session.start({ items }), false);
    assert.equal(getNativeChromeStatus().state, 'web');
    assert.match(getNativeChromeStatus().reason, /^layout:/);
    assert.equal(getNativeChromeStatus().retrying, true);
    plugin.options.noLayout = false;
    await tick(120); // 第一次重试在 20ms 后
    assert.equal(session.mode, 'native', '原生恢复后自动重试成功');
    assert.equal(getNativeChromeStatus().state, 'native');
    await session.stop();

    // 不支持的设备：记录原因，不重试
    const old = new FakePlugin({ protocol: 16 });
    const s2 = new NativeMapChromeSession({ ownerId: 'map-old', plugin: old, available: true, timing: { retryMs: 5 }, onAction: () => true, onModeChange: () => { } });
    assert.equal(await s2.start({ items }), false);
    assert.equal(getNativeChromeStatus().state, 'unsupported');
    await tick(30);
    assert.equal(old.calls.filter((c) => c === 'attach').length, 0);
    await s2.stop();
}

// ---- 地图页被盖住：只收起原生控件、会话保留，回到地图页直接恢复（不重新握手） ----
{
    const plugin = new FakePlugin();
    const { session, modes } = makeSession(plugin);
    session.setPageHidden(true); // 例如启动时停在设置页：握手照常进行
    assert.equal(await session.start({ items }), true);
    await session.activate();
    assert.equal(plugin.state.suspended, true, '地图页被盖住时接管后保持收起');
    session.setPageHidden(false);
    await tick(5);
    assert.equal(plugin.state.suspended, false);
    assert.equal(plugin.state.visible, true);

    session.setPageHidden(true);
    await tick(5);
    assert.equal(plugin.state.suspended, true);
    assert.equal(plugin.state.session !== null, true, '会话保留');
    // 盖住期间浮层开合不会让原生控件露出来
    const overlay = registerOverlay({ kind: 'panel', onClose: () => { } });
    await tick(5);
    overlay.unregister();
    await tick(5);
    assert.equal(plugin.state.suspended, true);
    session.setPageHidden(false);
    await tick(5);
    assert.equal(plugin.state.suspended, false);
    assert.equal(plugin.calls.filter((c) => c === 'attach').length, 1, '回到地图页不重新握手');
    assert.deepEqual(modes, ['native']);

    // 原生按钮动作切到了其他页面：回执按“已被盖住”处理，原生保持收起
    session.onAction = () => { session.setPageHidden(true); return true; };
    plugin.tap('account', 'page-1');
    await tick(30);
    assert.equal(plugin.acks.at(-1).eventId, 'page-1');
    assert.equal(plugin.acks.at(-1).overlayOpened, true);
    assert.equal(plugin.state.suspended, true);
    await session.stop();
}

// ---- 记住上次握手结果：接管过 → 下次握手期间先不显示网页工具栏；不支持 → 立即显示网页工具栏 ----
{
    const store = new Map();
    globalThis.window = { localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) } };
    const { expectNativeMapChrome } = await import("../../../src/platform/nativeMapChrome.js");
    const old = makeSession(new FakePlugin({ protocol: 16 }));
    assert.equal(await old.session.start({ items }), false);
    assert.equal(expectNativeMapChrome(), false, '不支持的设备不等待握手');
    await old.session.stop();

    const ok = makeSession(new FakePlugin());
    assert.equal(await ok.session.start({ items }), true);
    assert.equal(expectNativeMapChrome(), true);
    await ok.session.stop();

    // 超时等临时故障不改写记录
    const flaky = makeSession(new FakePlugin({ noLayout: true }));
    assert.equal(await flaky.session.start({ items }), false);
    assert.equal(expectNativeMapChrome(), true);
    await flaky.session.stop();

    // 读不到存储（隐私模式等）：按会接管处理
    globalThis.window = { get localStorage() { throw new Error('denied'); } };
    assert.equal(expectNativeMapChrome(), true);
    delete globalThis.window;
}

console.log('native chrome tests passed');
