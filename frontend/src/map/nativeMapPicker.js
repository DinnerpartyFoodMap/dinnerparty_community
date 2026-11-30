// iOS 原生地图选点页的网页侧控制器（画面在 ios/App/App/NativeMapPickerPlugin.swift，桥接在 platform/nativeMapPicker.js）。
//
// 原生页里的 MapKit 地图是 NativeMap 的 hosted 会话：这里用一个 hosted 的 NativeMapView 驱动它，标记数据、聚合、
// 转场和首页地图同一套（MarkerTileStore + NativeMarkerLayer）。搜索（站内快搜 + 高德）、补全地点详情、定位、
// 坐标换算都在网页；页面状态经 update 下发，原生回传操作。
//
// 不挂 MapView：MapView 即使在选点模式下也会拉收藏、回写登录用户、覆盖主地图保存的视野、顺带发 AI 搜索。
//
// 三种模式（pickerModeFor）：point 有中心图钉；place 只能选站内地点（聚餐）；multi 多选（海报）。
// 图钉选点会写库：图钉所在地区在本次运行里不久前有校准结论时才可用（nativeMapFrames.recentFrameDecision）。
import { NativeMapView, NativeMarkerOverlay } from './nativeMapView.js';
import { NativeMarkerLayer } from './nativeMarkerLayer.js';
import { NativeMapSession } from '../platform/nativeMap.js';
import { NativeMapPickerSession } from '../platform/nativeMapPicker.js';
import { MarkerTileStore, markerTileSource, nextBandZoom, PREFETCH } from './markerTiles.js';
import { placeKey } from './cluster/engine.js';
import { readMapViewport, getMapZoomRange } from './viewport.js';
import { frameRegion, recentFrameDecision } from './nativeMapFrames.js';
import { createPlaceDetailLoader } from './placeDetailLoader.js';
import { clusterMembersTitle } from './clusterMembers.js';
import { searchPlacesFast, searchPlacesAi, fetchPlaceOverlay } from '../api/client.js';
import { aiRecommendationDisplay, aiRecommendationFilterText, normalizeAiRecommendations } from '../discovery/aiRecommendations.js';
import { searchExternalPlaces, unmarkedExternalPlaces, distanceMeters } from '../discovery/externalSearch.js';
import { getCurrentLocation, describeLocationError } from '../platform/geolocation.js';
import { summaryFromPlace, summaryText } from '../places/rating.js';
import { markdownToPlainText } from '../components/markdown/markdownText.js';
import { t } from '../i18n/index.js';

export const PICKER_SEARCH_DEBOUNCE_MS = 300;
export const PICKER_TIP_MS = 4000;
export const PICKER_PLACE_ZOOM = 17;
export const PICKER_LOCATE_ZOOM = 17;
export const PICKER_DEFAULT_ZOOM = 16;
const DETAIL_PREVIEW_CHARS = 80;
const CLUSTER_RETRY_LIMIT = 2;

/** FullScreenMapPicker 的入参 → 模式：海报多选；有 onPickPoint 时有图钉；否则只选地点 */
export function pickerModeFor({ context, onPickPoint }) {
    if (context === 'poster') return 'multi';
    return typeof onPickPoint === 'function' ? 'point' : 'place';
}

/** 聚餐只能选站内已有地点：不搜高德、高德结果不能选 */
export function pickerAllowsExternal(context) {
    return context !== 'dinner';
}

/**
 * 图钉能不能用：ready（地区在本次运行里不久前有校准结论，或在境外）、checking（还在校准）、failed（校准没结论）。
 * @param {{ lng: number, lat: number } | null} center  店铺坐标
 */
export function pointGate(center, { calibrating = false, now = Date.now() } = {}) {
    const lng = Number(center?.lng);
    const lat = Number(center?.lat);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return 'checking';
    if (recentFrameDecision(frameRegion(lng, lat), now)) return 'ready';
    return calibrating ? 'checking' : 'failed';
}

function oneLine(value, limit) {
    const textValue = String(value || '').replace(/\s+/g, ' ').trim();
    return textValue.length > limit ? `${textValue.slice(0, limit)}…` : textValue;
}

function distanceText(dist) {
    if (!Number.isFinite(dist)) return '';
    return dist < 1000
        ? t('map:ui.metersShort', { dist: Math.round(dist) })
        : t('map:ui.kilometersShort', { dist: (dist / 1000).toFixed(1) });
}

function resultSubtitle(place) {
    return place.address || place.category || oneLine(markdownToPlainText(place.description), DETAIL_PREVIEW_CHARS) || '';
}

/** AI 推荐的状态：query 是发起推荐时的搜索词（与当前搜索词不同时视为还没推荐） */
export const EMPTY_AI_STATE = Object.freeze({ query: '', loading: false, loaded: false, results: [] });

/**
 * 搜索结果列表（与首页原生搜索同一种条目：heading / place / recommendation / loading / message / error / button）。
 * 条目 id：a:<序号> AI 推荐、s:<序号> 站内、e:<序号> 高德、m:<序号> 聚合成员；按钮 retry、external。
 * ai 为 null 时不提供 AI 推荐（不是聚餐选点，或没登录）；否则推荐排在最前，站内结果里去掉已推荐的店，
 * 还没按「搜索」键时在结果后面提示一句。
 */
export function buildSearchEntries({ query, site, external, members, allowExternal, ai = null }) {
    const entries = [];
    const add = (id, kind, title, fields = {}) => entries.push({ id, kind, title, ...fields });
    const addPlaces = (prefix, items, badge = '', skip = null) => items.forEach((place, index) => {
        if (skip?.(place)) return;
        add(`${prefix}:${index}`, 'place', place.name || t('common:label.unnamedPlace'),
            { subtitle: resultSubtitle(place), detail: distanceText(place.dist), ...(badge ? { badge } : {}) });
    });
    if (members) {
        add('members-heading', 'heading', clusterMembersTitle(members));
        addPlaces('m', members);
        return entries;
    }
    const trimmed = String(query || '').trim();
    if (!trimmed) return entries;
    const aiCurrent = !!ai && ai.query === trimmed;
    const recommendations = aiCurrent ? ai.results : [];
    if (aiCurrent && ai.loading) add('ai-loading', 'loading', t('map:ui.search.loadingFun'));
    const filterText = aiRecommendationFilterText(recommendations);
    if (filterText) add('ai-filter', 'message', t('places:filter.aiAppliedTo', { filter: filterText }));
    recommendations.forEach((recommendation, index) => {
        const { heading, badge, subtitle } = aiRecommendationDisplay(recommendation, index, recommendations.length);
        add(`a:${index}`, 'recommendation', recommendation.place.name || t('common:label.unnamedPlace'),
            { detail: heading, badge, subtitle, ...(recommendation.reason ? { reason: String(recommendation.reason) } : {}) });
    });
    const recommended = new Set(recommendations.map((recommendation) => String(recommendation.place.id)));
    const isRecommended = recommended.size ? (place) => recommended.has(String(place.id)) : null;
    const siteVisible = site.results.filter((place) => !isRecommended?.(place));
    if (site.loading) add('site-loading', 'loading', t('map:ui.search.loading'));
    else if (site.error) {
        add('site-error', 'error', t('map:ui.search.failed'));
        add('retry', 'button', t('map:ui.search.retry'));
    } else if (siteVisible.length) {
        add('site-heading', 'heading', t('map:ui.search.sitePlaces'));
        addPlaces('s', site.results, '', isRecommended);
    }
    if (allowExternal) {
        if (external.results.length) {
            add('external-heading', 'heading', t('map:ui.search.amapResults'));
            addPlaces('e', external.results, t('map:ui.nav.amap'));
        }
        if (external.error) add('external-error', 'error', external.error);
        if (external.loaded && !external.results.length) add('external-empty', 'message', t('map:ui.search.externalEmpty'));
    }
    const siteEmpty = !site.loading && !site.error && site.loaded && !siteVisible.length && !recommendations.length && !(aiCurrent && ai.loading);
    if (siteEmpty && !(allowExternal && (external.results.length || external.loading || external.loaded))) {
        add('site-empty', 'message', t('map:ui.search.noResults'));
    }
    if (ai && !aiCurrent && !site.loading) add('ai-hint', 'message', t('map:ui.search.aiHintMobile'));
    if (allowExternal) {
        const label = external.loading ? t('map:ui.search.externalLoading') : external.loaded ? t('map:ui.search.externalLoaded')
            : external.error ? t('map:ui.search.externalRetry') : t('map:ui.search.findUnlisted');
        add('external', 'button', label, external.loading || external.loaded ? { disabled: true } : {});
    }
    return entries;
}

/** 选中地点的卡片。站内地点：分类 · 评价、地址、一行描述；高德结果：分类、地址 */
export function buildPlaceCard(place, { picked = false, allowExternal = true, busy = false, loading = false } = {}) {
    if (!place) return null;
    const external = place.isMarked === false;
    const subtitle = external ? (place.category || '') : [place.category, summaryText(summaryFromPlace(place))].filter(Boolean).join(' · ');
    return {
        id: placeKey(place) || 'selected',
        title: place.name || t('common:label.unnamedPlace'),
        subtitle,
        caption: place.address || '',
        detail: external || place.marker_only === true ? '' : oneLine(markdownToPlainText(place.description), DETAIL_PREVIEW_CHARS),
        actionTitle: picked ? t('map:ui.card.unpickShort') : t('map:ui.card.pick'),
        actionTone: picked ? 'danger' : 'primary',
        actionEnabled: !busy && !loading,
        actionVisible: !external || allowExternal,
        loading
    };
}

function cssVar(name) {
    try { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || undefined; } catch (e) { return undefined; }
}

export class NativeMapPickerController {
    /**
     * @param {object} options
     * @param {string} options.backendUrl
     * @param {string|null} options.token
     * @param {'point'|'place'|'multi'} options.mode
     * @param {boolean} options.allowExternal
     * @param {string} options.title
     * @param {{lng:number, lat:number}|null} options.center   店铺坐标；没有时用 initialView
     * @param {{lng:number, lat:number, zoom:number}|null} options.initialView
     * @param {object[]} options.pickedPlaces
     * @param {{ dark: boolean, muted: boolean }} options.appearance
     * @param {object} options.theme  nativeThemeColors() + dark
     * @param {boolean} options.glass
     * @param {object} options.labels  原生页的固定文案（sanitizePickerLabels 的键）
     * @param {{ onPickPlace?, onPickPoint?, onRemovePickedPlace?, onClose, onFallback }} options.callbacks
     * @param {object} [options.deps]  测试注入
     */
    constructor(options) {
        this.options = options;
        this.mode = options.mode;
        this.allowExternal = options.allowExternal !== false && this.mode !== 'place';
        // 聚餐选点（只选站内地点）提供 AI 推荐，与首页搜索一样按键盘上的「搜索」才发起；推荐需要登录
        this.aiSearch = this.mode === 'place' && !!options.token;
        this.callbacks = options.callbacks || {};
        const deps = options.deps || {};
        this.deps = {
            createPickerSession: (handlers) => new NativeMapPickerSession(handlers),
            createMapSession: (args) => new NativeMapSession(args),
            createMap: (session, args) => new NativeMapView(null, { ...args, session, hosted: true }),
            createLayer: (map, args) => new NativeMarkerLayer(map, args),
            tileSource: () => markerTileSource(options.backendUrl),
            createStore: (source) => new MarkerTileStore(source),
            searchSite: searchPlacesFast,
            searchAi: searchPlacesAi,
            searchExternal: searchExternalPlaces,
            fetchOverlay: fetchPlaceOverlay,
            locate: getCurrentLocation,
            detailLoader: createPlaceDetailLoader(),
            now: () => Date.now(),
            setTimeout: (fn, ms) => setTimeout(fn, ms),
            clearTimeout: (id) => clearTimeout(id),
            ...deps
        };
        this.session = null;
        this.map = null;
        this.layer = null;
        this.store = null;
        this.source = null;
        this.disposed = false;
        this.ready = false;
        this.fallingBack = false;
        this.closeNotified = false;
        this.nearby = [];
        this.selected = null;
        this.detailLoading = false;
        this.pickBusy = false;
        this.members = null;
        this.locating = false;
        this.locationOverlay = null;
        this.pickedOverlays = [];
        this.picked = Array.isArray(options.pickedPlaces) ? options.pickedPlaces : [];
        this.query = '';
        this.searchVisible = true;
        this.site = { loading: false, loaded: false, error: false, results: [] };
        this.external = { loading: false, loaded: false, error: '', results: [] };
        this.ai = EMPTY_AI_STATE;
        this.aiAbort = null;
        this.searchVersion = 0;
        this.timers = { search: 0, view: 0, tip: 0 };
        this.tip = null;
        this.tipSeq = 0;
        this.failedTipShown = false;
        this.limitTipShown = false;
        this.clusterRequest = null;
        this.unsubscribers = [];
        this.publishAbort = null;
        this.overlayAbort = null;
        this.locateAbort = null;
    }

    // ---- 生命周期 ----

    /** 弹出原生页、接上地图。任一步失败：先收起原生页，再交给 onFallback（用网页选点器） */
    async start() {
        const { options, deps } = this;
        this.session = deps.createPickerSession({
            onEvent: (event) => this._onEvent(event),
            onClosed: () => this._onClosed()
        });
        try {
            await this.session.open({ mode: this.mode, title: options.title, labels: options.labels, theme: options.theme, glass: options.glass });
            if (this.disposed) return;
            const view = options.center && Number.isFinite(Number(options.center.lng)) && Number.isFinite(Number(options.center.lat))
                ? { lng: Number(options.center.lng), lat: Number(options.center.lat), zoom: PICKER_DEFAULT_ZOOM }
                : options.initialView;
            const mapSession = deps.createMapSession({ host: 'picker', sessionId: this.session.mapSessionId });
            this.map = deps.createMap(mapSession, {
                center: view ? [view.lng, view.lat] : undefined,
                zoom: view?.zoom ?? PICKER_DEFAULT_ZOOM,
                dark: !!options.appearance?.dark,
                muted: !!options.appearance?.muted
            });
            await this.map.ready;
            if (this.disposed) return;
        } catch (error) {
            if (this.disposed || this.closeNotified) return;
            this.fallingBack = true;
            console.warn('原生选点页不可用，改用网页选点器', error);
            await this.session?.close();
            this._teardown();
            this.callbacks.onFallback?.(error);
            return;
        }
        this.ready = true;
        this._wire();
        this.map.calibrating?.finally?.(() => this._push());
    }

    _wire() {
        const { map, deps } = this;
        this.source = deps.tileSource();
        this.store = deps.createStore(this.source);
        this.layer = deps.createLayer(map, {
            getMarkerViewZoom: (zoom) => this.store.logicalZoomAt(zoom),
            onPlaceClick: (place) => this._onPlaceClick(place),
            onClusterClick: (node) => this._onClusterClick(node)
        });
        const onView = () => this._onViewChange();
        const onTap = () => this._onMapTap();
        const onFrames = () => { this._renderOverlays(); this._push(); };
        map.on('moveend', onView);
        map.on('zoomend', onView);
        map.on('click', onTap);
        map.on('framechange', onFrames);
        this.unsubscribers.push(() => {
            try { map.off('moveend', onView); map.off('zoomend', onView); map.off('click', onTap); map.off('framechange', onFrames); } catch (e) { /* 已销毁 */ }
        });
        this.unsubscribers.push(this.store.subscribe(() => this._publish()));
        if (typeof this.source.onLimited === 'function') {
            this.unsubscribers.push(this.source.onLimited(({ guest } = {}) => {
                if (this.limitTipShown) return;
                this.limitTipShown = true;
                this._showTip(guest ? t('map:main.tilesLimitedGuest') : t('map:main.tilesLimited'));
            }));
        }
        Promise.resolve(this.source.start?.()).then(() => {
            if (this.disposed) return;
            this._syncView();
            this._publish();
        }).catch(() => { /* 首页地图负责提示加载失败 */ });
        this._syncView();
        this._publish();
        this._loadOverlay();
        this._renderOverlays();
        this._push();
    }

    /** 宿主关掉选点器（选好了、open=false、卸载）：收起原生页，不再回调 onClose */
    async close() {
        if (this.disposed) return;
        this.closeNotified = true;
        this.disposed = true;
        await this.session?.close();
        this._teardown();
    }

    /** 原生页收起了（用户点关闭 / 完成、宿主原生页一起收起、网页重载）。不是宿主要求的才回调 onClose */
    _onClosed() {
        const notify = !this.closeNotified && !this.fallingBack;
        this.closeNotified = true;
        this.disposed = true;
        this._teardown();
        if (notify) this.callbacks.onClose?.();
    }

    _teardown() {
        const { deps } = this;
        for (const key of Object.keys(this.timers)) {
            if (this.timers[key]) deps.clearTimeout(this.timers[key]);
            this.timers[key] = 0;
        }
        this.searchVersion += 1;
        this.aiAbort?.abort();
        this.publishAbort?.abort();
        this.overlayAbort?.abort();
        this.locateAbort?.abort();
        for (const stop of this.unsubscribers.splice(0)) { try { stop?.(); } catch (e) { /* ignore */ } }
        try { this.layer?.destroy(); } catch (e) { /* ignore */ }
        try { this.store?.dispose(); } catch (e) { /* ignore */ }
        try { this.map?.destroy(); } catch (e) { /* ignore */ }
        this.layer = null;
        this.store = null;
        this.map = null;
    }

    // ---- 标记 ----

    _syncView() {
        if (!this.map || !this.store) return false;
        const viewport = readMapViewport(this.map);
        if (!viewport) return false;
        const { zoom, ...bounds } = viewport;
        return this.store.setView({ bounds, zoom });
    }

    _publish() {
        if (!this.store) return;
        this.publishAbort?.abort();
        const abort = this.publishAbort = new AbortController();
        const store = this.store;
        store.allAsync({ signal: abort.signal }).then((places) => {
            if (abort.signal.aborted || this.store !== store) return;
            this.nearby = places;
            this._renderMarkers();
        }).catch((error) => { if (error?.name !== 'AbortError') console.warn('选点页标记合成失败', error); });
    }

    _renderMarkers() {
        if (!this.layer || !this.store) return;
        let places = this.nearby || [];
        const selected = this.selected;
        const selectedKey = selected ? placeKey(selected) : null;
        if (selected && !places.some((place) => placeKey(place) === selectedKey)) places = [...places, { ...selected, showOnMap: true }];
        this.layer.update({
            places: places.filter((place) => place.isMarked !== false || place.showOnMap === true),
            queryMode: 'nearby',
            markerBand: this.store.band
        });
        this.layer.setSelectedKey(selectedKey);
    }

    _onViewChange() {
        if (!this.map || !this.store) return;
        const { deps } = this;
        let synced = false;
        const viewport = readMapViewport(this.map);
        if (viewport && this.store.isBandChange(viewport.zoom)) {
            this._syncView();
            this._publish();
            synced = true;
        }
        if (this.timers.view) deps.clearTimeout(this.timers.view);
        this.timers.view = deps.setTimeout(() => {
            this.timers.view = 0;
            if (!this.map) return;
            if (!synced) this._syncView();
            this._prefetchAtStop();
            this._publish();
            Promise.resolve(this.source?.refresh?.()).catch(() => { /* 首页地图负责提示 */ });
        }, 300);
        this._followClusterZoom();
        this._push();
    }

    _prefetchAtStop() {
        const viewport = this.map ? readMapViewport(this.map) : null;
        const leafZoom = this.source?.manifest?.leaf?.minZoom;
        if (!viewport || !leafZoom || viewport.zoom < PREFETCH.stopZoom || viewport.zoom >= leafZoom) return;
        this.source.prefetchLeafAt?.([[(viewport.minLng + viewport.maxLng) / 2, (viewport.minLat + viewport.maxLat) / 2]]);
    }

    async _loadOverlay() {
        const { options, deps } = this;
        if (!options.token || !this.store) return;
        this.overlayAbort?.abort();
        const abort = this.overlayAbort = new AbortController();
        try {
            const data = await deps.fetchOverlay(options.backendUrl, options.token, { signal: abort.signal });
            if (abort.signal.aborted || !this.store) return;
            if (this.store.setOverlay(data)) this._publish();
        } catch (error) {
            if (error?.name !== 'AbortError') console.warn('选点页加载自己的地点失败', error);
        }
    }

    /** 覆盖物：定位蓝点、海报已选地点的勾 */
    _renderOverlays() {
        if (!this.map) return;
        for (const overlay of this.pickedOverlays) overlay.setMap?.(null);
        this.pickedOverlays = [];
        if (this.mode !== 'multi') return;
        for (const place of this.picked) {
            const lng = Number(place?.longitude);
            const lat = Number(place?.latitude);
            if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
            const overlay = new NativeMarkerOverlay({
                position: [lng, lat], kind: 'badge', text: '✓', size: 22, zIndex: 2500,
                fill: cssVar('--theme-primary'), textColor: cssVar('--theme-on-primary'), border: cssVar('--color-bg-surface'),
                label: place.name || ''
            });
            overlay.setMap(this.map);
            this.pickedOverlays.push(overlay);
        }
    }

    // ---- 点地图、标记、聚合 ----

    _onMapTap() {
        if (this.members) { this.members = null; this._push(); return; }
        if (this.selected) this._clearSelection();
    }

    _onPlaceClick(place) {
        if (place?.aggregate) { this._zoomIntoAggregate([Number(place.longitude), Number(place.latitude)]); return; }
        this._select(place);
    }

    _zoomIntoAggregate(coordinate) {
        const map = this.map;
        if (!map || !coordinate.every(Number.isFinite)) return;
        if (this.store?.band?.kind === 'leaf') {
            this._showTip(this.options.token ? t('map:main.tilesLimited') : t('map:main.tilesLimitedGuest'));
            return;
        }
        const maxZoom = getMapZoomRange(map).max;
        const currentZoom = Number(map.getZoom());
        const targetZoom = Math.min(maxZoom, Math.max(Math.ceil(currentZoom + 0.01), nextBandZoom(this.source?.manifest, currentZoom)));
        if (this.source?.manifest && targetZoom >= this.source.manifest.leaf.minZoom) this.source.prefetchLeafAt?.([coordinate]);
        map.setZoomAndCenter(targetZoom, coordinate);
    }

    async _onClusterClick(node) {
        const { map, layer } = this;
        if (!map || !layer || !node) return;
        this.clusterRequest = null;
        const dataRevision = node.dataRevision ?? layer.snapshot?.dataRevision;
        let info;
        try { info = await layer.getClusterInfo(node.key, dataRevision); }
        catch (error) { if (error?.code !== 'STALE_DATA') console.warn('选点页聚合查询失败', error); return; }
        if (this.disposed) return;
        if (info.aggregateOnly) { this._zoomIntoAggregate(node.coordinate); return; }
        const maxZoom = getMapZoomRange(map).max;
        const currentZoom = Number(map.getZoom());
        if (info.expansionZoom > maxZoom || currentZoom >= maxZoom - 0.05) {
            await this._showClusterMembers(node, dataRevision);
            return;
        }
        const targetZoom = Math.min(maxZoom, Math.max(info.expansionZoom, Math.ceil(currentZoom + 0.01)));
        this.clusterRequest = { node, dataRevision, targetZoom, attempts: 0 };
        map.setZoomAndCenter(targetZoom, node.coordinate);
    }

    /** MapKit 有时落在请求的缩放之下（见 NativeMapController.calibrateCameraFit）：停下后差得多就补一次，仍不够时列出成员 */
    _followClusterZoom() {
        const request = this.clusterRequest;
        if (!request || !this.map) return;
        const zoom = Number(this.map.getZoom());
        if (zoom >= request.targetZoom - 0.05) { this.clusterRequest = null; return; }
        if (request.attempts >= CLUSTER_RETRY_LIMIT) {
            this.clusterRequest = null;
            void this._showClusterMembers(request.node, request.dataRevision);
            return;
        }
        request.attempts += 1;
        const maxZoom = getMapZoomRange(this.map).max;
        this.map.setZoomAndCenter(Math.min(maxZoom, request.targetZoom + (request.targetZoom - zoom)), request.node.coordinate);
    }

    async _showClusterMembers(node, dataRevision) {
        try {
            const members = await this.layer.getClusterMembers(node.key, dataRevision);
            if (this.disposed) return;
            this.members = members.filter((place) => !place.aggregate);
            this.searchVisible = true;
            this._push();
        } catch (error) { if (error?.code !== 'STALE_DATA') console.warn('选点页聚合成员不可用', error); }
    }

    // ---- 选中与卡片 ----

    async _select(place, { moveCamera = false } = {}) {
        if (!place) return;
        this.members = null;
        this.selected = place;
        const needsDetail = place.isMarked !== false && place.marker_only === true;
        this.detailLoading = needsDetail;
        if (moveCamera && this.map) {
            const lng = Number(place.longitude);
            const lat = Number(place.latitude);
            if (Number.isFinite(lng) && Number.isFinite(lat)) {
                this.map.setZoomAndCenter(Math.max(Number(this.map.getZoom()) || 0, PICKER_PLACE_ZOOM), [lng, lat]);
            }
        }
        this._renderMarkers();
        this._push();
        if (!needsDetail) return;
        const full = await this._ensureDetail(place);
        if (this.disposed || this.selected !== place) return;
        this.detailLoading = false;
        if (full === null) this.selected = null;
        else if (full && full !== place) this.selected = full;
        this._renderMarkers();
        this._push();
    }

    _clearSelection() {
        this.selected = null;
        this.detailLoading = false;
        this._renderMarkers();
        this._push();
    }

    /** 补全快照里的地点：完整地点；已删除或看不到时 null（并从地图去掉）；网络失败时原样返回（仍是 marker_only） */
    async _ensureDetail(place) {
        if (!place || place.marker_only !== true || place.isMarked === false) return place;
        const { options, deps } = this;
        try {
            const full = await deps.detailLoader.load(options.backendUrl, options.token, place.id);
            if (!full) {
                this.store?.remove(place);
                this._publish();
                this._showTip(t('map:main.markerMissing'));
                return null;
            }
            return full;
        } catch (error) {
            if (error?.code === 'rate_limited') this._showTip(t('map:main.detailLimited'));
            else console.warn('选点页补全地点详情失败', error);
            return place;
        }
    }

    _isPicked(place) {
        const key = placeKey(place);
        return !!key && this.picked.some((item) => placeKey(item) === key);
    }

    async _cardAction() {
        const place = this.selected;
        if (!place || this.pickBusy || this.detailLoading) return;
        if (this.mode === 'multi' && this._isPicked(place)) {
            this.callbacks.onRemovePickedPlace?.(place);
            return;
        }
        if (place.isMarked === false && !this.allowExternal) return;
        this.pickBusy = true;
        this._push();
        try {
            const full = place.isMarked === false ? place : await this._ensureDetail(place);
            if (this.disposed || !full) return;
            if (full.marker_only === true) { this._showTip(t('map:main.markerLoadFailed')); return; }
            this.callbacks.onPickPlace?.(full);
            if (this.mode === 'multi' && !this.disposed) this._clearSelection();
        } finally {
            this.pickBusy = false;
            if (!this.disposed) this._push();
        }
    }

    _useCenter() {
        if (this.mode !== 'point' || !this.map || this.pickBusy) return;
        const center = this.map.getCenter();
        const lng = Number(typeof center?.getLng === 'function' ? center.getLng() : center?.lng);
        const lat = Number(typeof center?.getLat === 'function' ? center.getLat() : center?.lat);
        if (pointGate({ lng, lat }, { calibrating: !!this.map.calibrating, now: this.deps.now() }) !== 'ready') { this._push(); return; }
        this.pickBusy = true;
        try { this.callbacks.onPickPoint?.({ lng, lat }); }
        finally { this.pickBusy = false; }
    }

    // ---- 多选 ----

    setPickedPlaces(list) {
        this.picked = Array.isArray(list) ? list : [];
        if (!this.ready) return;
        this._renderOverlays();
        this._push();
    }

    _removePicked(itemId) {
        const index = Number(String(itemId).replace(/^picked:/, ''));
        const place = Number.isInteger(index) ? this.picked[index] : null;
        if (place) this.callbacks.onRemovePickedPlace?.(place);
    }

    // ---- 搜索 ----

    _setQuery(query) {
        const next = String(query || '');
        const changed = next.trim() !== this.query.trim();
        this.query = next;
        this.members = null;
        this.searchVisible = true;
        if (!changed) { this._push(); return; }
        this.searchVersion += 1;
        this.external = { loading: false, loaded: false, error: '', results: [] };
        this._resetAi();
        if (this.timers.search) this.deps.clearTimeout(this.timers.search);
        if (!next.trim()) {
            this.site = { loading: false, loaded: false, error: false, results: [] };
            this._push();
            return;
        }
        this.site = { loading: true, loaded: false, error: false, results: [] };
        this._push();
        this.timers.search = this.deps.setTimeout(() => { this.timers.search = 0; void this._runSiteSearch(); }, PICKER_SEARCH_DEBOUNCE_MS);
    }

    /** 键盘上的「搜索」：站内搜索不等防抖立刻开始，并发起 AI 推荐（同一个词只发一次） */
    _submitSearch(query) {
        const next = String(query ?? this.query);
        if (next.trim() !== this.query.trim()) this._setQuery(next);
        if (!this.query.trim()) return;
        if (this.timers.search) {
            this.deps.clearTimeout(this.timers.search);
            this.timers.search = 0;
            void this._runSiteSearch();
        }
        void this._runAiSearch();
    }

    _resetAi() {
        this.aiAbort?.abort();
        this.aiAbort = null;
        this.ai = EMPTY_AI_STATE;
    }

    async _runAiSearch() {
        if (!this.aiSearch) return;
        const query = this.query.trim();
        if (!query || (this.ai.query === query && (this.ai.loading || this.ai.loaded))) return;
        const { options, deps } = this;
        const version = this.searchVersion;
        this.aiAbort?.abort();
        const abort = this.aiAbort = new AbortController();
        this.ai = { query, loading: true, loaded: false, results: [] };
        this._push();
        let results = [];
        try {
            const data = await deps.searchAi(options.backendUrl, {
                q: query, limit: 5, center: this._center(), bounds: this._bounds(), token: options.token, signal: abort.signal
            });
            results = normalizeAiRecommendations(data);
        } catch (error) {
            // 推荐失败只是少了推荐，站内结果照常（与首页搜索相同，不提示）
            if (error?.name !== 'AbortError') console.warn('选点页 AI 推荐不可用', error?.message || error);
        }
        if (abort.signal.aborted || version !== this.searchVersion || this.disposed) return;
        this.ai = { query, loading: false, loaded: true, results };
        this._push();
    }

    _bounds() {
        const bounds = this.map?.getBounds?.();
        const read = (point) => {
            const lng = Number(typeof point?.getLng === 'function' ? point.getLng() : point?.lng);
            const lat = Number(typeof point?.getLat === 'function' ? point.getLat() : point?.lat);
            return Number.isFinite(lng) && Number.isFinite(lat) ? { lng, lat } : null;
        };
        const sw = read(bounds?.getSouthWest?.());
        const ne = read(bounds?.getNorthEast?.());
        return sw && ne ? { minLng: sw.lng, minLat: sw.lat, maxLng: ne.lng, maxLat: ne.lat } : undefined;
    }

    _center() {
        const center = this.map?.getCenter?.();
        const lng = Number(typeof center?.getLng === 'function' ? center.getLng() : center?.lng);
        const lat = Number(typeof center?.getLat === 'function' ? center.getLat() : center?.lat);
        return Number.isFinite(lng) && Number.isFinite(lat) ? { lng, lat } : undefined;
    }

    async _runSiteSearch() {
        const { options, deps } = this;
        const version = this.searchVersion;
        const query = this.query.trim();
        if (!query) return;
        this.site = { loading: true, loaded: false, error: false, results: [] };
        this._push();
        const center = this._center();
        try {
            const data = await deps.searchSite(options.backendUrl, { q: query, center, limit: 30, token: options.token });
            if (version !== this.searchVersion || this.disposed) return;
            const results = (Array.isArray(data) ? data : []).map((place) => {
                const km = place.distance_km == null ? NaN : Number(place.distance_km);
                const dist = Number.isFinite(km) ? km * 1000 : distanceMeters(center, place);
                return { ...place, isMarked: true, ...(Number.isFinite(dist) ? { dist } : {}) };
            });
            this.site = { loading: false, loaded: true, error: false, results };
        } catch (error) {
            if (version !== this.searchVersion || this.disposed) return;
            this.site = { loading: false, loaded: false, error: true, results: [] };
        }
        this._push();
    }

    async _runExternalSearch() {
        if (!this.allowExternal || this.external.loading || this.external.loaded) return;
        const { options, deps } = this;
        const version = this.searchVersion;
        const query = this.query.trim();
        if (!query) return;
        const center = this._center();
        this.external = { loading: true, loaded: false, error: '', results: [] };
        this._push();
        try {
            const pois = await deps.searchExternal(options.backendUrl, { q: query, center, source: 'map_manual' });
            if (version !== this.searchVersion || this.disposed) return;
            const results = unmarkedExternalPlaces(Array.isArray(pois) ? pois : [], [...(this.nearby || []), ...this.site.results], center);
            this.external = { loading: false, loaded: true, error: '', results };
        } catch (error) {
            if (version !== this.searchVersion || this.disposed) return;
            this.external = { loading: false, loaded: false, error: error?.message || t('map:ui.search.externalUnavailable'), results: [] };
        }
        this._push();
    }

    _selectResult(itemId) {
        if (itemId === 'retry') { void this._runSiteSearch(); return; }
        if (itemId === 'external') { void this._runExternalSearch(); return; }
        const [prefix, raw] = String(itemId).split(':');
        const index = Number(raw);
        if (prefix === 'a') {
            const place = Number.isInteger(index) ? this.ai.results[index]?.place : null;
            if (!place) return;
            this.searchVisible = false;
            void this._select({ ...place, isMarked: true }, { moveCamera: true });
            return;
        }
        const list = prefix === 's' ? this.site.results : prefix === 'e' ? this.external.results : prefix === 'm' ? this.members : null;
        const place = Array.isArray(list) && Number.isInteger(index) ? list[index] : null;
        if (!place) return;
        if (place.isMarked === false && !this.allowExternal) return;
        this.searchVisible = false;
        void this._select(place.isMarked === false ? { ...place, showOnMap: true } : place, { moveCamera: true });
    }

    _clearSearch() {
        this.searchVersion += 1;
        if (this.timers.search) this.deps.clearTimeout(this.timers.search);
        this.timers.search = 0;
        this.query = '';
        this.members = null;
        this.site = { loading: false, loaded: false, error: false, results: [] };
        this.external = { loading: false, loaded: false, error: '', results: [] };
        this._resetAi();
        this._push();
    }

    // ---- 定位 ----

    async _locate() {
        if (this.locating || !this.map) return;
        this.locating = true;
        this._push();
        this.locateAbort?.abort();
        const abort = this.locateAbort = new AbortController();
        try {
            const position = await this.deps.locate({ signal: abort.signal, prompt: true });
            if (abort.signal.aborted || !this.map) return;
            const point = [Number(position.lng), Number(position.lat)];
            if (!this.locationOverlay) {
                this.locationOverlay = new NativeMarkerOverlay({
                    position: point, kind: 'location', fill: cssVar('--color-location'), border: cssVar('--color-on-scrim'),
                    zIndex: 3000, label: t('map:main.myLocation')
                });
            } else {
                this.locationOverlay.setPosition(point);
            }
            if (this.locationOverlay.getMap?.() !== this.map) this.locationOverlay.setMap(this.map);
            this.map.setZoomAndCenter(Math.max(Number(this.map.getZoom()) || 0, PICKER_LOCATE_ZOOM), point);
        } catch (error) {
            if (!abort.signal.aborted) this._showTip(describeLocationError(error));
        } finally {
            if (this.locateAbort === abort) {
                this.locating = false;
                if (!this.disposed) this._push();
            }
        }
    }

    // ---- 提示 ----

    _showTip(textValue, actionTitle = '') {
        if (!textValue) return;
        this.tip = { id: `tip-${++this.tipSeq}`, text: textValue, ...(actionTitle ? { actionTitle, action: 'fallback' } : {}) };
        if (this.timers.tip) this.deps.clearTimeout(this.timers.tip);
        this.timers.tip = this.deps.setTimeout(() => { this.timers.tip = 0; this.tip = null; this._push(); }, actionTitle ? PICKER_TIP_MS * 2 : PICKER_TIP_MS);
        this._push();
    }

    _tipAction(tipId) {
        if (!this.tip || this.tip.id !== tipId || this.tip.action !== 'fallback') return;
        this.tip = null;
        void this._fallback();
    }

    /** 改用高德网页选点器：收起原生页后由宿主换成网页选点器（同样的入参） */
    async _fallback() {
        if (this.disposed) return;
        this.fallingBack = true;
        this.disposed = true;
        await this.session?.close();
        this._teardown();
        this.callbacks.onFallback?.(new Error('user fallback'));
    }

    // ---- 原生事件与页面状态 ----

    _onEvent(event) {
        if (this.disposed || !this.ready) return;
        switch (event.type) {
            case 'search': this._setQuery(event.query); break;
            case 'submitSearch': this._submitSearch(event.query); break;
            case 'clearSearch': this._clearSearch(); break;
            case 'selectResult': this._selectResult(event.itemId); break;
            case 'cardAction': void this._cardAction(); break;
            case 'dismissCard': this._clearSelection(); break;
            case 'useCenter': this._useCenter(); break;
            case 'tipAction': this._tipAction(event.tipId); break;
            case 'locate': void this._locate(); break;
            case 'removePicked': this._removePicked(event.itemId); break;
            default: break;
        }
    }

    _gate() {
        return this.map ? pointGate(this._center(), { calibrating: !!this.map.calibrating, now: this.deps.now() }) : 'checking';
    }

    _pointState() {
        if (this.mode !== 'point') return { visible: false, enabled: false, busy: false, title: '', hint: '' };
        const gate = this._gate();
        return {
            visible: !this.selected,
            enabled: gate === 'ready' && !this.pickBusy,
            busy: gate === 'checking',
            title: gate === 'checking' ? t('map:nativePicker.checkingFrame') : t('map:ui.picker.useCenter'),
            hint: t('map:nativePicker.pinHint')
        };
    }

    /** 当前页面状态（也供测试读取） */
    snapshot() {
        const picked = this.selected ? this._isPicked(this.selected) : false;
        const state = {
            search: {
                query: this.query,
                visible: this.searchVisible,
                entries: buildSearchEntries({
                    query: this.query, site: this.site, external: this.external, members: this.members, allowExternal: this.allowExternal,
                    ai: this.aiSearch ? this.ai : null
                })
            },
            card: buildPlaceCard(this.selected, { picked, allowExternal: this.allowExternal, busy: this.pickBusy, loading: this.detailLoading }),
            point: this._pointState(),
            locating: this.locating,
            tip: this.tip ? { id: this.tip.id, text: this.tip.text, ...(this.tip.actionTitle ? { actionTitle: this.tip.actionTitle } : {}) } : null
        };
        if (this.mode === 'multi') {
            const count = this.picked.length;
            state.picked = {
                summary: t('map:nativePicker.pickedSummary', { count }),
                doneTitle: t('map:nativePicker.done', { count }),
                items: this.picked.map((place, index) => ({ id: `picked:${index}`, title: place?.name || t('common:label.unnamedPlace'), subtitle: place?.address || place?.category || '' }))
            };
        }
        return state;
    }

    _push() {
        if (this.disposed || !this.ready || !this.session) return;
        // 校准没结论：提示一次，并给「改用高德地图」
        if (this.mode === 'point' && !this.failedTipShown && this._gate() === 'failed') {
            this.failedTipShown = true;
            this._showTip(t('map:nativePicker.frameFailed'), t('map:nativePicker.useAmap'));
            return;
        }
        void this.session.update(this.snapshot());
    }
}
