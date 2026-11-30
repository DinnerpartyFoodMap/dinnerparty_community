// iOS 原生地图选点页（ios/App/App/NativeMapPickerPlugin.swift）的网页侧会话。协议 v1。
//
// 原生只负责画面和收集操作：页面上的 MapKit 地图是第二个 NativeMapController，注册为 NativeMap 的 hosted 会话，
// 标记、聚合、相机仍由网页经 NativeMap 协议驱动（nativeMap.js 的 host: 'picker'）。搜索、地点详情、定位、坐标换算都在网页，
// 结果以页面状态（update）下发；原生把搜索输入、点结果、选择、图钉、定位、关闭等操作以 pickerEvent 回传。
//
// open({ id, mapSessionId, mode, title, labels, theme, glass }) -> { id, action: 'closed' }   页面收起时才返回
// update({ id, state }) / close({ id })
// 事件 pickerEvent：{ id, type, ... }，type 见 NATIVE_MAP_PICKER_EVENTS
import { getPlatform, isPluginAvailable } from './env.js';
import { canUseNativeMap, nativeColor } from './nativeMap.js';

export const NATIVE_MAP_PICKER_PROTOCOL = 1;
export const NATIVE_MAP_PICKER_MODES = Object.freeze(['point', 'place', 'multi']);
// 搜索结果里的按钮（重试、查高德）也走 selectResult（itemId 为按钮 id）；关闭、完成由原生直接收起页面（open 返回）。
// submitSearch：键盘上的「搜索」（聚餐选点由此发起 AI 推荐；旧安装包不发，只是没有推荐）
export const NATIVE_MAP_PICKER_EVENTS = Object.freeze([
    'ready', 'search', 'submitSearch', 'clearSearch', 'selectResult', 'cardAction', 'dismissCard', 'useCenter', 'tipAction', 'locate', 'removePicked'
]);
// recommendation：AI 推荐卡片（detail 为「幽幽子特别推荐」标题、badge 为匹配度、reason 为推荐语）；旧安装包不认这种条目，直接略过
export const NATIVE_MAP_PICKER_ENTRY_KINDS = Object.freeze(['heading', 'place', 'recommendation', 'loading', 'message', 'error', 'button']);
export const NATIVE_MAP_PICKER_TONES = Object.freeze(['primary', 'danger']);
export const NATIVE_MAP_PICKER_LABEL_KEYS = Object.freeze([
    'close', 'searchPlaceholder', 'clearSearch', 'locate', 'locating', 'pickedTitle', 'pickedEmpty', 'remove', 'pinLabel'
]);
export const NATIVE_MAP_PICKER_LIMITS = Object.freeze({
    id: 64, title: 80, text: 120, detail: 200, query: 120, entries: 80, picked: 60, label: 120
});

const PLUGIN_NAME = 'NativeMapPicker';
const CALL_TIMEOUT_MS = 2500;
const READY_TIMEOUT_MS = 4000;

let pluginPromise = null;
let sequence = 0;

function loadPlugin() {
    if (!pluginPromise) {
        // 插件代理对任意属性（包括 then）都返回方法，包一层普通对象再返回（见 nativeMapChrome.js）
        pluginPromise = import('@capacitor/core').then(({ registerPlugin }) => ({ plugin: registerPlugin(PLUGIN_NAME) }));
        pluginPromise.catch(() => { pluginPromise = null; });
    }
    return pluginPromise;
}

/** iOS App 里两个插件都在（旧安装包没有选点页插件时用高德网页选点器） */
export function canUseNativeMapPicker() {
    return getPlatform() === 'ios' && isPluginAvailable(PLUGIN_NAME) && canUseNativeMap();
}

function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), ms);
        promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
    });
}

// ---- 清洗（与 Swift NativeMapPickerState 的白名单、上限一致） ----

const L = NATIVE_MAP_PICKER_LIMITS;
const text = (value, limit = L.text) => (typeof value === 'string' ? value.slice(0, limit) : '');
const flag = (value) => value === true;

function entry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = text(raw.id, L.id);
    if (!id || !NATIVE_MAP_PICKER_ENTRY_KINDS.includes(raw.kind)) return null;
    const out = { id, kind: raw.kind, title: text(raw.title) };
    if (raw.subtitle) out.subtitle = text(raw.subtitle);
    if (raw.detail) out.detail = text(raw.detail, L.title);
    if (raw.badge) out.badge = text(raw.badge, 16);
    if (raw.kind === 'recommendation' && raw.reason) out.reason = text(raw.reason, L.detail);
    if (raw.disabled === true) out.disabled = true;
    return out;
}

function card(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = text(raw.id, L.id);
    if (!id) return null;
    return {
        id,
        title: text(raw.title, L.title),
        subtitle: text(raw.subtitle),
        caption: text(raw.caption),
        detail: text(raw.detail, L.detail),
        actionTitle: text(raw.actionTitle, L.title),
        actionTone: NATIVE_MAP_PICKER_TONES.includes(raw.actionTone) ? raw.actionTone : 'primary',
        actionEnabled: flag(raw.actionEnabled),
        actionVisible: raw.actionVisible !== false,
        loading: flag(raw.loading)
    };
}

/** 一份页面状态：只保留白名单字段，字符串截到上限，列表截到条数上限 */
export function sanitizePickerState(state) {
    const raw = state && typeof state === 'object' ? state : {};
    const out = {};
    if (raw.search && typeof raw.search === 'object') {
        const entries = [];
        for (const item of Array.isArray(raw.search.entries) ? raw.search.entries : []) {
            if (entries.length >= L.entries) break;
            const value = entry(item);
            if (value) entries.push(value);
        }
        out.search = { query: text(raw.search.query, L.query), entries, visible: raw.search.visible !== false };
    }
    if ('card' in raw) out.card = card(raw.card);
    if (raw.point && typeof raw.point === 'object') {
        out.point = {
            visible: flag(raw.point.visible),
            enabled: flag(raw.point.enabled),
            busy: flag(raw.point.busy),
            title: text(raw.point.title, L.title),
            hint: text(raw.point.hint)
        };
    }
    if (raw.picked && typeof raw.picked === 'object') {
        const items = [];
        for (const item of Array.isArray(raw.picked.items) ? raw.picked.items : []) {
            if (items.length >= L.picked) break;
            const id = text(item?.id, L.id);
            if (id) items.push({ id, title: text(item.title, L.title), subtitle: text(item.subtitle) });
        }
        out.picked = { summary: text(raw.picked.summary, L.title), doneTitle: text(raw.picked.doneTitle, L.title), items };
    }
    if ('locating' in raw) out.locating = flag(raw.locating);
    if ('tip' in raw) {
        const tip = raw.tip;
        const id = text(tip?.id, L.id);
        out.tip = id ? { id, text: text(tip.text, L.detail), ...(tip.actionTitle ? { actionTitle: text(tip.actionTitle, L.title) } : {}) } : null;
    }
    return out;
}

export function sanitizePickerLabels(labels) {
    const out = {};
    for (const key of NATIVE_MAP_PICKER_LABEL_KEYS) {
        if (typeof labels?.[key] === 'string') out[key] = labels[key].slice(0, L.label);
    }
    return out;
}

/** 原生回传的事件：只认白名单里的 type，参数截到上限 */
export function sanitizePickerEvent(event) {
    if (!event || typeof event !== 'object' || !NATIVE_MAP_PICKER_EVENTS.includes(event.type)) return null;
    const out = { type: event.type };
    if (event.type === 'search' || event.type === 'submitSearch') out.query = text(event.query, L.query);
    if (event.type === 'selectResult' || event.type === 'removePicked') {
        out.itemId = text(event.itemId, L.id);
        if (!out.itemId) return null;
    }
    if (event.type === 'tipAction') out.tipId = text(event.tipId, L.id);
    return out;
}

function themeSnapshot(theme) {
    const out = { dark: !!theme?.dark };
    for (const key of ['primary', 'secondary', 'onPrimary', 'primaryText']) {
        const color = nativeColor(theme?.[key]);
        if (color) out[key] = color;
    }
    return out;
}

// ---- 会话 ----

/**
 * 一次选点页：open 弹出原生页并等它发 ready（此时原生已注册好地图会话 mapSessionId），之后再由调用方 attach 地图。
 * 页面收起（用户关闭、网页 close、宿主页一起收起）时 onClosed 只调用一次。
 */
export class NativeMapPickerSession {
    constructor({ onEvent, onClosed, plugin = null, retryDelay = 100 }) {
        this.onEvent = onEvent;
        this.onClosed = onClosed;
        this.injectedPlugin = plugin;
        this.retryDelay = retryDelay;
        this.plugin = null;
        this.id = `picker-${Date.now().toString(36)}-${++sequence}`;
        this.mapSessionId = `map-${this.id}`;
        this.listener = null;
        this.stopped = false;
        this.closed = false;
        this.readyWaiter = null;
        this.opened = null;
    }

    /** 弹出页面并等 ready；失败时抛错（调用方先 close 再回退网页选点器） */
    async open({ mode, title, labels, theme, glass = true }) {
        const plugin = this.injectedPlugin || (await withTimeout(loadPlugin(), CALL_TIMEOUT_MS)).plugin;
        this.plugin = plugin;
        const caps = await withTimeout(plugin.capabilities(), CALL_TIMEOUT_MS);
        if (!caps || caps.protocolVersion !== NATIVE_MAP_PICKER_PROTOCOL) throw new Error(`native map picker unavailable (protocol ${caps?.protocolVersion})`);
        if (this.stopped) throw new Error('stopped');
        let readyResolve;
        let readyReject;
        const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
        this.readyWaiter = { resolve: readyResolve, reject: readyReject };
        this.listener = await plugin.addListener('pickerEvent', (raw) => {
            if (this.stopped || !raw || raw.id !== this.id) return;
            const event = sanitizePickerEvent(raw);
            if (!event) return;
            if (event.type === 'ready') { this.readyWaiter?.resolve(); return; }
            this.onEvent && this.onEvent(event);
        });
        if (this.stopped) throw new Error('stopped');
        const snapshot = {
            id: this.id,
            mapSessionId: this.mapSessionId,
            mode: NATIVE_MAP_PICKER_MODES.includes(mode) ? mode : 'point',
            title: text(title, L.title),
            labels: sanitizePickerLabels(labels),
            theme: themeSnapshot(theme),
            glass: glass !== false
        };
        // 宿主原生页（聚餐）或系统面板可能还在过场，等呈现器空出来再打开
        const openCall = (async () => {
            for (let attempt = 0; !this.stopped; attempt += 1) {
                try { return await plugin.open(snapshot); }
                catch (error) {
                    if (error?.code !== 'BUSY' || attempt >= 15) throw error;
                    await new Promise((resolve) => setTimeout(resolve, this.retryDelay));
                }
            }
            return null;
        })();
        this.opened = openCall;
        openCall.then(() => this._finish(), (error) => {
            this.readyWaiter?.reject(error);
            this._finish();
        });
        await withTimeout(ready, READY_TIMEOUT_MS);
        if (this.stopped) throw new Error('stopped');
        this.readyWaiter = null;
    }

    update(state) {
        if (this.stopped || !this.plugin) return Promise.resolve();
        return Promise.resolve(this.plugin.update({ id: this.id, state: sanitizePickerState(state) })).catch(() => null);
    }

    /** 网页主动收起（选好了、宿主关掉、回退网页选点器前）；等原生收起后返回 */
    async close() {
        if (this.closed) return;
        this.stopped = true;
        this.readyWaiter?.reject(new Error('closed'));
        this.readyWaiter = null;
        const plugin = this.plugin;
        if (plugin) {
            try { await withTimeout(Promise.resolve(plugin.close({ id: this.id })), CALL_TIMEOUT_MS); } catch (e) { /* 已收起 */ }
        }
        this._finish();
    }

    _finish() {
        if (this.closed) return;
        this.closed = true;
        this.stopped = true;
        const handle = this.listener;
        this.listener = null;
        try { handle?.remove?.(); } catch (e) { /* 已移除 */ }
        this.onClosed && this.onClosed();
    }
}
