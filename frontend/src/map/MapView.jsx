import React, { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "../auth/AuthContext";
import * as MapUtils from "./utils";
import * as Api from "../api/client";
import { DEFAULT_PLACE_FILTER, matchesPlaceFilter, placeFilterAppliesTo, placeFilterSnapshot } from "../places/placeFilter";
import { normalizeAiRecommendations } from "../discovery/aiRecommendations.js";
import { loadPlaceRegions, regionBounds } from "../places/placeRegions";
import { MarkerLayerController } from "./MarkerLayerController";
import { installPinchGuard } from "./pinchGuard";
import { OverseasTileLayer } from "./overseasTileLayer";
import { NativeMapView, NativeMarkerOverlay, isNativeMap, nativeMapAppearance } from "./nativeMapView";
import { NativeMarkerLayer } from "./nativeMarkerLayer";
import { canUseNativeMap } from "../platform/nativeMap";
import { canUseNativeMapPicker } from "../platform/nativeMapPicker";
import NativeMapPickerHost from "./NativeMapPickerHost";
import { pickerAllowsExternal, pickerModeFor } from "./nativeMapPicker";
import { MarkerTileStore, markerTileSource, nextBandZoom, PREFETCH } from "./markerTiles";
import { placeKey, isMappableCoordinate } from "./cluster/engine";
import { filterInSlices } from "./cluster/cooperative.js";
import { createMapActionGate, focusExhibitionVenue } from "./mapActions.js";
import { computeLogicalZoom } from "./cluster/snapshot";
import { clusterZoomOutcome, nextClusterZoom } from "./clusterZoom";
import { readMapViewport, getMapZoomRange, getMapSafeInsets, centerForScreenTarget } from "./viewport";
import { createPlaceDetailLoader } from "./placeDetailLoader";
import MapUI from "./MapUI";
import { createLocationReporter } from "./locationReport";
import MotionSurface from "../components/overlay/MotionSurface";
import { useLayoutPolicy } from "../motion/MotionProvider";
import "./addingPin.css";
import FullScreenMapContent from "../components/layout/FullScreenMapContent";
const JourneyWorkspace = React.lazy(() => import("../journey/JourneyWorkspace"));
import { useMapFeedback } from "../journey/feedback";
import CommentPanel from "../places/components/CommentPanel";
import { buildManagePayload } from "../places/managePlacePayload";
import { PLACE_DESCRIPTION_MIN_LENGTH, placeDescriptionTooShort } from "../places/placeDescription";
import { placeNeedsAttention } from "../places/placeModeration";
import { tagSaveTip } from '../places/tagSaveTips.js';
import { useTips } from "../components/feedback/Tips";
import { useConfirm } from "../components/feedback/Confirm";
import Tooltip from "../components/primitives/Tooltip";
import Button from "../components/primitives/Button";
import useDarkMode from "../theme/useDarkMode";
import { applyThemeColors, resolveThemePrimary, resolveThemeSecondary, getSystemPrefersDark } from "../theme/theme";
import { loadAmap, retryAmap, subscribeAmap, getAmapState, describeAmapError } from "../platform/amapLoader";
import { getCurrentLocation, trackLocation, describeLocationError, isLocationAvailable, releaseLocationControl } from "../platform/geolocation";
import { requestCompassPermission, startCompass } from "../platform/compass";
import { distanceMeters } from "../platform/coordTransform";
import { createLocationTracking, dotFarFromCenter, LOCATE_MODE } from "./locationTracking";
import { createUserLocationDot } from "./userLocationDot";
import { getQueryParams, removeQueryParams, openExternal, shareParamValue } from "../platform/navigation";
import { isAppActive, onAppStateChange } from "../platform/lifecycle";
import { isNativePlatform, getPlatform } from "../platform/env";
import { amapNavigationLink } from "./amapNavigation";
import { getRuntimeConfig } from "../platform/runtimeConfig";
import { subscribeSkin } from "../skins/skinStore";
import { t } from "../i18n/index.js";
import { userReportPrefill } from "../feedback/feedbackTypes";
import { noteCompanionActivity } from "../companion/companionActivity";

const DEFAULT_CENTER = MapUtils.DEFAULT_CENTER;
const DEFAULT_ZOOM = MapUtils.DEFAULT_ZOOM;
const { normalizeLngLat, readSavedMapView, shouldPersistMapView, MAP_VIEW_STORAGE_KEY, MAP_VIEW_SAVE_DEBOUNCE_MS, LOCATE_ME_MIN_ZOOM, canUseLocationInCurrentContext, getLocationErrorMessage } = MapUtils;
// 启动自动定位每个进程只做一次（地图页重新挂载时不再重复）
let autoLocateAttempted = false;
// 列表模式的默认中心（定位到的位置）移动这么远才更新，持续定位时不必每个位置都重渲染地图页
const LOCATED_CENTER_MOVE_M = 50;
// 点聚合后的放大：发出后这么久相机还没动算“放大不了”；停下后再等这么久才判断（原生被手势打断时先报结束再报手势）；
// 动起来后这么久还没停下就不再跟进
const CLUSTER_ZOOM_IDLE_MS = 600;
const CLUSTER_ZOOM_SETTLE_MS = 120;
const CLUSTER_ZOOM_MOVE_LIMIT_MS = 3000;

function readCssVar(name) {
    try {
        return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    } catch (e) {
        return '';
    }
}

function boundsOfPlaces(list) {
    let minLng = 180, minLat = 90, maxLng = -180, maxLat = -90, count = 0;
    for (const place of list || []) {
        const lng = Number(place?.longitude);
        const lat = Number(place?.latitude);
        if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
        count += 1;
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
    }
    return count ? { minLng, minLat, maxLng, maxLat, count } : null;
}

export default function MapView({
    backendUrl,
    token,
    isAuthenticated,
    isAdmin,
    onRequireAuth,
    onOpenDinners,
    onOpenAdmin,
    onOpenPosterExport,
    onOpenFeedback,
    desktopHeaderMenu = null,
    randomFoodRequestId = 0,
    alongRouteRequestId = 0,
    profileListRequest = null,
    onOpenPlaceList,
    onOpenProfile,
    onboardingRequestId = 0,
    exhibition = null,
    exhibitionOpen = false,
    onButtonsRectChange,
    onCloseExhibition,
    routeSearch = '',
    pickerMode = false,
    pickerContext = 'dinner',
    pickerPlacesOnly = false,
    pickedPlaces = [],
    onPickPlace,
    onRemovePickedPlace,
    onPickerClose,
    pickerTitle = '',
    onPickPoint,
    initialCenter = null,
    mapPageActive = false,
    mapPreviewActive = false,
    nativeOverlayActive = false,
    onOpenJourney = null,
    companion = null,
    onOpenCompanion = null
}) {
    const containerRef = useRef(null);
    const journeyRef = useRef(null);
    const feedback = useMapFeedback(backendUrl, isAuthenticated ? token : null);
    const feedbackRef = useRef(feedback);
    feedbackRef.current = feedback;
    const mapRef = useRef(null);
    const markerLayerRef = useRef(null);
    // 点聚合后正在进行的放大（见 handleClusterClick）
    const clusterZoomRef = useRef(null);
    const mapIntentRef = useRef(null);
    // 当前标记模式（沿途 / 搜索 / 住民 / 附近），预取只在附近模式
    const markerQueryModeRef = useRef('nearby');
    if (!mapIntentRef.current) mapIntentRef.current = createMapActionGate(()=>{
        const layer = markerLayerRef.current;
        return {map:mapRef.current,layer,mode:markerQueryModeRef.current,
            dataRevision:layer?.snapshot?.dataRevision,targetRevision:layer?.dataRevision};
    });
    const overseasLayerRef = useRef(null);
    // 地图标记：分层瓦片（markerTiles.js）：按缩放取聚合瓦片或视野内的明细瓦片，加个人叠加与本地修改
    const markerStoreRef = useRef(null);
    if (!markerStoreRef.current || markerStoreRef.current.source.backendUrl !== backendUrl) {
        markerStoreRef.current?.dispose();
        markerStoreRef.current = new MarkerTileStore(markerTileSource(backendUrl));
    }
    // 明细瓦片额度用完的提示一次会话只出一次
    const tileLimitTipRef = useRef(false);
    const overlayRequestRef = useRef(null);
    const nearbyFailureRef = useRef(0);
    const nearbyPublishRef = useRef(null);
    // 快照里的地点只有标记字段，打开卡片时再补全（ensurePlaceDetail）；换账号时清空
    const placeDetailsRef = useRef(null);
    if (!placeDetailsRef.current) placeDetailsRef.current = createPlaceDetailLoader();
    const userLocationMarkerRef = useRef(null);
    // 高德地图上的网页蓝点（userLocationDot.js）；iOS 原生底图时为空
    const userLocationDotRef = useRef(null);
    // 启动时自动定位的取消开关（点定位按钮时交给持续定位）
    const locateAbortRef = useRef(null);
    const addModeRef = useRef(false);
    const saveViewTimerRef = useRef(null);
    const lastSavedViewRef = useRef(null);
    const [addingPos, setAddingPos] = useState(null);
    const [addingPrefill, setAddingPrefill] = useState(null);
    const [nearbyMarkers, setNearbyMarkers] = useState({ places: [], band: null });
    const { places } = nearbyMarkers;
    const [mapReady, setMapReady] = useState(false);
    // iOS 原生底图：地图页被其他页面盖住时，触摸全部留给网页（地图画布之外的命中判断见 nativeMapView.js）
    const nativeVisibleRef = useRef(mapPageActive || mapPreviewActive);
    useEffect(() => {
        markerLayerRef.current?.setNativeGlassVisible(mapPageActive || mapPreviewActive || pickerMode);
        nativeVisibleRef.current = mapPageActive || mapPreviewActive;
        if (isNativeMap(mapRef.current)) mapRef.current.setVisible(nativeVisibleRef.current);
    }, [mapPageActive, mapPreviewActive, pickerMode, mapReady]);
    const [amapState, setAmapState] = useState(() => getAmapState());
    useEffect(() => subscribeAmap(setAmapState), []);
    const [addMode, setAddMode] = useState(false);
    const [searchTerm, setSearchTerm] = useState("");
    const [searchResults, setSearchResults] = useState(null);
    // 提交的搜索请求失败（连不上、服务端出错）：与“没有结果”区分，结果面板里原位重试，关键词保留
    const [searchFailed, setSearchFailed] = useState(false);
    const [alongRouteResults, setAlongRouteResults] = useState(null);
    const [searching, setSearching] = useState(false);
    const [aiThinking, setAiThinking] = useState(false);
    const [aiRecommendations, setAiRecommendations] = useState([]);
    // 地图筛选（标签 / 人均，places/placeFilter.js）：只由筛选面板设置。AI 搜索读出的筛选只用在它自己的推荐上，不动地图
    // 默认排除连锁店（DEFAULT_PLACE_FILTER）；只作用于浏览附近（placeFilterAppliesTo）、列表模式（接口按同一份筛选返回）
    // 与 AI 搜索（随请求交给后端，只从符合的店里推荐）；普通搜索结果不按筛选
    const [placeFilter, setPlaceFilterState] = useState(DEFAULT_PLACE_FILTER);
    const setPlaceFilter = useCallback((next) => setPlaceFilterState(next || DEFAULT_PLACE_FILTER), []);
    const [searchResetKey, setSearchResetKey] = useState(0);
    const showTip = useTips();
    const confirm = useConfirm();
    const [locationError, setLocationError] = useState("");
    const [currentUser, setCurrentUser] = useState(null);
    const layout = useLayoutPolicy();
    // 最近一次定位到的位置（列表模式距离筛选的默认中心）
    const [locatedCenter, setLocatedCenter] = useState(null);
    // 列表模式自选距离中心：全屏地图选点（与修改地点位置同一个界面），选好后交给 resolve
    const [listCenterPicker, setListCenterPicker] = useState(null);
    // 展会地点：复用高德临时地点的标记与卡片（见 showExhibitionVenue）
    const [venuePlace, setVenuePlace] = useState(null);
    const { setUser: setAuthUser } = useAuth();
    const [fetchingUser, setFetchingUser] = useState(false);
    const [selectedPlace, setSelectedPlace] = useState(null);
    const [clusterMembers, setClusterMembers] = useState(null);
    const [commentOpen, setCommentOpen] = useState(false);
    const [commentsList, setCommentsList] = useState([]);
    const [commentsLoading, setCommentsLoading] = useState(false);
    const [commentMessage, setCommentMessage] = useState("");
    const commentRequestRef = useRef(0);
    useEffect(() => {
        commentRequestRef.current += 1;
        setCommentOpen(false);
        setCommentsList([]);
        setCommentMessage("");
        setCommentsLoading(false);
        return () => { commentRequestRef.current += 1; };
    }, [isAdmin, token, selectedPlace?.id]);
    const selectedPlaceRef = useRef(null);
    const manageOpenRef = useRef(false);
    const commentOpenRef = useRef(false);
    const prevPickerModeRef = useRef(pickerMode);
    // 选点器可以从指定位置打开（例如日记站点）；此时不改写地图首页记住的视野
    const initialCenterRef = useRef(initialCenter);
    const lastFetchedTokenRef = useRef(null);
    const hasToken = !!token;
    const authPending = hasToken && !isAuthenticated;
    // disallow write actions for banned users
    const isBanned = !!(currentUser && currentUser.is_banned);
    const canWrite = hasToken && isAuthenticated && !isBanned;

    const [manageOpen, setManageOpen] = useState(false);
    const [managePositionOpen, setManagePositionOpen] = useState(false);
    const [manageEdit, setManageEdit] = useState({ name: "", category: "", description: "", per_person_cost: null });
    const manageOriginal = useRef(null);
    const [manageSubmitting, setManageSubmitting] = useState(false);
    const [manageMessage, setManageMessage] = useState("");
    // 新增地点的请求是否在途（见 submitPlace）
    const [placeSubmitting, setPlaceSubmitting] = useState(false);
    const placeSubmitRef = useRef(null);

    const [favoriteIds, setFavoriteIds] = useState(new Set());
    const [favoriteLoading, setFavoriteLoading] = useState(false);

    const searchResultsRef = useRef(null);
    useEffect(() => { searchResultsRef.current = searchResults; }, [searchResults]);
    const alongRouteResultsRef = useRef(null);
    useEffect(() => { alongRouteResultsRef.current = alongRouteResults; }, [alongRouteResults]);
    // 按住民筛选（地点卡片点“最近修改”的名字）：地图只显示这位住民创建的地点。状态的字段见 userPlaces.js；
    // 与搜索、沿途互斥：任何一方接管标记时退出筛选。ref 同步更新，地图移动事件可能早于 effect
    const [userFilter, setUserFilter] = useState(null);
    const userFilterRef = useRef(null);
    const userFilterRequestRef = useRef(0);
    const refreshUserFilterRef = useRef(null);
    const commitUserFilter = (next) => {
        userFilterRef.current = next;
        setUserFilter(next);
    };
    const searchTermRef = useRef(searchTerm);
    useEffect(() => { searchTermRef.current = searchTerm; }, [searchTerm]);
    const searchingRef = useRef(searching);
    useEffect(() => { searchingRef.current = searching; }, [searching]);
    const searchServerRef = useRef(null);
    const searchRequestIdRef = useRef(0);
    const searchAbortControllersRef = useRef([]);
    const skipNextSearchRef = useRef(false);
    const skipSearchTimerRef = useRef(null);
    useEffect(() => () => {
        searchAbortControllersRef.current.forEach((controller) => controller.abort());
    }, []);
    useEffect(() => { manageOpenRef.current = manageOpen; }, [manageOpen]);
    useEffect(() => { commentOpenRef.current = commentOpen; }, [commentOpen]);
    const loadPlacesRef = useRef(null);
    const refreshNearbyRef = useRef(null);
    const nearbyMarkersRef = useRef(nearbyMarkers);
    const markerHandlersRef = useRef({});

    const clearSearchState = ({ resetTerm = true, closeSearchUi = true, reloadPlaces = true } = {}) => {
        mapIntentRef.current.invalidate();
        searchRequestIdRef.current += 1;
        searchAbortControllersRef.current.forEach((controller) => controller.abort());
        searchAbortControllersRef.current = [];
        if (resetTerm) setSearchTerm("");
        setSearchResults(null);
        setSearchFailed(false);
        setSearching(false);
        setAiThinking(false);
        setAiRecommendations([]);
        if (closeSearchUi) setSearchResetKey((v) => v + 1);
        if (reloadPlaces && loadPlacesRef.current) {
            return loadPlacesRef.current();
        }
        return null;
    };

    const handleSearchTermChange = (value) => {
        if (value !== searchTermRef.current) {
            searchRequestIdRef.current += 1;
            searchAbortControllersRef.current.forEach((controller) => controller.abort());
            searchAbortControllersRef.current = [];
            setSearchResults(null);
            setSearchFailed(false);
            setSearching(false);
            setAiThinking(false);
            setAiRecommendations([]);
        }
        setSearchTerm(value);
    };

    const armSkipAutoSearch = (durationMs = 900) => {
        skipNextSearchRef.current = true;
        if (skipSearchTimerRef.current) {
            window.clearTimeout(skipSearchTimerRef.current);
        }
        skipSearchTimerRef.current = window.setTimeout(() => {
            skipNextSearchRef.current = false;
            skipSearchTimerRef.current = null;
        }, durationMs);
    };

    const [customThemeColor, setCustomThemeColor] = useState(() => resolveThemePrimary(null));
    const [customThemeSecondary, setCustomThemeSecondary] = useState(() => resolveThemeSecondary(null));

    const applyEffectiveTheme = (mapSettings) => {
        const primary = resolveThemePrimary(mapSettings);
        const secondary = resolveThemeSecondary(mapSettings);
        setCustomThemeColor(primary);
        setCustomThemeSecondary(secondary);
        try { applyThemeColors(primary, secondary); } catch (e) { }
    };

    useEffect(() => {
        try {
            let ms = null;
            if (currentUser && currentUser.map_settings) {
                ms = currentUser.map_settings;
            }
            if (!ms || !ms.theme_color) {
                try {
                    const raw = window.localStorage.getItem('map_settings');
                    if (raw) ms = JSON.parse(raw);
                } catch (e) { }
            }
            applyEffectiveTheme(ms);
        } catch (e) { }
    }, [currentUser]);

    useEffect(() => {
        const onThemeChange = (e) => {
            try {
                const detail = (e && e.detail) ? e.detail : null;
                if (detail) {
                    if (typeof detail.color !== 'undefined') {
                        setCustomThemeColor(detail.color || resolveThemePrimary(null));
                    }
                    if (typeof detail.secondary !== 'undefined') {
                        setCustomThemeSecondary(detail.secondary || resolveThemeSecondary(null));
                    }
                    // Dark mode toggled — re-resolve defaults if user hasn't customized
                    if (typeof detail.dark !== 'undefined') {
                        let ms = null;
                        try {
                            const raw = window.localStorage.getItem('map_settings');
                            if (raw) ms = JSON.parse(raw);
                        } catch (ex) { }
                        if (!ms || !ms.theme_color) {
                            setCustomThemeColor(resolveThemePrimary(ms));
                        }
                        if (!ms || !ms.theme_color_secondary) {
                            setCustomThemeSecondary(resolveThemeSecondary(ms));
                        }
                    }
                }
            } catch (err) { }
        };
        window.addEventListener('themechange', onThemeChange);
        return () => window.removeEventListener('themechange', onThemeChange);
    }, []);

    // 换皮肤：标记图跟着换（只重画外观，不重建标记）
    useEffect(() => subscribeSkin(() => markerLayerRef.current?.refreshAppearance()), []);

    // Helper: try multiple AMap APIs to set a map style string (robust across versions)
    const trySetAmapStyle = (map, styleStr) => {
        if (!map) return false;
        try {
            if (typeof map.setMapStyle === 'function') {
                try { map.setMapStyle(styleStr); return true; } catch (e) { /* ignore */ }
                try { map.setMapStyle({ style: styleStr }); return true; } catch (e) { /* ignore */ }
            }
            if (typeof map.setStyle === 'function') {
                try { map.setStyle(styleStr); return true; } catch (e) { /* ignore */ }
            }
            if (typeof map.setOptions === 'function') {
                try { map.setOptions({ mapStyle: styleStr }); return true; } catch (e) { /* ignore */ }
                try { map.setOptions({ style: styleStr }); return true; } catch (e) { /* ignore */ }
            }
        } catch (e) {
            // ignore
        }
        return false;
    };

    // 更丰富的样式候选（按优先级），可以替换成你在高德控制台看到的样式 id
    const AMAP_STYLE_CANDIDATES_DARK = [
        'amap://styles/dark',
        'amap://styles/darkblue',
        'amap://styles/grey',
        'amap://styles/night'
    ];

    const AMAP_STYLE_CANDIDATES_LIGHT = [
        'amap://styles/light',
        'amap://styles/normal',
        'amap://styles/night',
        'amap://styles/default'
    ];

    const trySetAnyAmapStyle = (map, candidates) => {
        if (!map || !Array.isArray(candidates)) return null;
        for (const s of candidates) {
            try {
                if (trySetAmapStyle(map, s)) return s;
            } catch (e) {
                // ignore and try next
            }
        }
        return null;
    };

    // 高德 SDK 异步拉取样式数据且不丢弃过期响应：两次 setMapStyle 的请求重叠时，后返回的那份生效。
    // 冷启动时地图可能先以亮色创建、随后才切到暗色（主题来自系统或服务器），两份响应的先后不定，
    // 地图就可能停在亮色。这里记录本轮发出的请求数，样式加载事件平息后若有过重叠，就再补发一次目标样式。
    // （iOS 上样式完全不生效是 SDK 退回了非 WebGL 渲染，见 platform/amapLoader.js 的 shouldForceAmapWebGL。）
    const styleSyncRef = useRef({ want: null, sent: 0, timer: null });

    const requestMapStyle = (map, candidates, force = false) => {
        const sync = styleSyncRef.current;
        if (!map || !Array.isArray(candidates) || candidates.length === 0) return;
        if (!force && candidates[0] === sync.want) return;
        const applied = trySetAnyAmapStyle(map, candidates);
        if (!applied) return;
        sync.want = applied;
        sync.sent += 1;
    };

    const handleStyleSettled = () => {
        const sync = styleSyncRef.current;
        if (sync.timer) window.clearTimeout(sync.timer);
        sync.timer = window.setTimeout(() => {
            sync.timer = null;
            const overlapped = sync.sent > 1;
            sync.sent = 0;
            if (overlapped && mapRef.current && sync.want) requestMapStyle(mapRef.current, [sync.want], true);
        }, 300);
    };

    // 从用户设置或 localStorage 中读取首选样式：优先返回主题专属配置，再回退到通用 map_style
    // 用户未登录时（currentUser === null）会回退到 localStorage 或默认样式
    const getPreferredCandidates = (isDark) => {
        try {
            const base = isDark ? AMAP_STYLE_CANDIDATES_DARK : AMAP_STYLE_CANDIDATES_LIGHT;
            // 旧版本会把最后选择的样式同时写入通用 map_style（不区分明暗），老账号里可能仍是 normal 等亮色样式；
            // 只有它属于当前明暗模式的样式组时才采用，否则暗色界面会配上亮色地图。
            const pickStyle = (ms) => {
                if (!ms) return null;
                const themed = ms[isDark ? 'map_style_dark' : 'map_style_light'];
                if (themed) return themed;
                return ms.map_style && base.includes(ms.map_style) ? ms.map_style : null;
            };

            // 首先尝试用户登录后的设置（currentUser.map_settings）
            let userStyle = currentUser ? pickStyle(currentUser.map_settings) : null;

            // 回退到 localStorage 中的设置（本地保存）
            if (!userStyle) {
                try {
                    const raw = window.localStorage.getItem('map_settings');
                    if (raw) userStyle = pickStyle(JSON.parse(raw));
                } catch (e) { /* ignore */ }
            }

            // 使用默认样式列表，如果用户有自定义样式则优先使用
            if (userStyle) return [userStyle].concat(base.filter(s => s !== userStyle));
            return base;
        } catch (e) {
            // 异常时返回默认样式列表
            return isDark ? AMAP_STYLE_CANDIDATES_DARK : AMAP_STYLE_CANDIDATES_LIGHT;
        }
    };

    const dark = useDarkMode();

    const tipText = mapReady ? t('map:main.addTooltip.ready') : t('map:main.mapNotReady');
    const locationTipText = !mapReady
        ? t('map:main.mapNotReady')
        : (locationError || (isLocationAvailable()
            ? t('map:main.locateTooltip')
            : t('map:main.locateInsecure')));
    const addPlaceTipText = !mapReady
        ? t('map:main.mapNotReady')
        : authPending
            ? t('map:main.authPending')
            : isBanned
                ? t('map:main.addTooltip.banned')
                : canWrite
                    ? (addMode ? t('map:main.addTooltip.cancel') : t('map:main.addTooltip.start'))
                    : t('map:main.addTooltip.loginRequired');

    // 添加地点：标记固定在点选位置，打开表单不改变地图相机。
    useEffect(() => {
        const map = mapRef.current;
        if (!mapReady || !map || !addingPos || pickerMode) return undefined;
        if (isNativeMap(map)) {
            const nativePin = new NativeMarkerOverlay({ position: addingPos, kind: 'pin', fill: customThemeColor, zIndex: 3100 });
            nativePin.setMap(map);
            return () => nativePin.setMap(null);
        }
        if (!window.AMap) return undefined;
        const pin = document.createElement('div');
        pin.className = 'fm-adding-pin';
        pin.setAttribute('aria-hidden', 'true');
        const icon = document.createElement('span');
        icon.className = 'material-symbols-outlined';
        icon.textContent = 'location_on';
        pin.append(icon);
        const marker = new window.AMap.Marker({ position: addingPos, content: pin, anchor: 'bottom-center', bubble: true, zIndex: 3100 });
        marker.setMap(map);
        return () => marker.setMap(null);
    }, [mapReady, addingPos, pickerMode, customThemeColor]);

    // 同步 ref，以便地图上的 click handler 总能读取到最新的 addMode
    useEffect(() => {
        addModeRef.current = addMode;
        if (containerRef.current) {
            containerRef.current.style.cursor = addMode ? "crosshair" : "";
        }
    }, [addMode]);

    useEffect(() => {
        if (canWrite) return;
        if (addMode) setAddMode(false);
        if (addingPos) setAddingPos(null);
    }, [canWrite, addMode, addingPos]);

    useEffect(() => {
        if (pickerMode && !prevPickerModeRef.current) {
            clearSearchState();
        }
        prevPickerModeRef.current = pickerMode;
    }, [pickerMode]);

    // Load favorites when user authenticates; clear when logged out
    useEffect(() => {
        if (!token || !isAuthenticated) {
            setFavoriteIds(new Set());
            return;
        }
        let active = true;
        (async () => {
            try {
                const rows = await Api.fetchFavorites(backendUrl, token);
                if (active) {
                    const ids = new Set((rows || []).map(r => r.place_id));
                    setFavoriteIds(ids);
                }
            } catch (e) {
                console.warn('加载收藏列表失败', e);
            }
        })();
        return () => { active = false; };
    }, [token, isAuthenticated, backendUrl]);

    // 当 token 可用时尝试获取当前用户（用于判断是否有 admin 权限 / id）
    useEffect(() => {
        let active = true;
        if (!token) {
            setCurrentUser(null);
            lastFetchedTokenRef.current = null;
            return;
        }
        // If we've already fetched for this token, skip
        if (lastFetchedTokenRef.current === token) return;
        (async () => {
            setFetchingUser(true);
            try {
                const user = await Api.fetchCurrentUser(backendUrl, token);
                if (active && user) {
                    setCurrentUser(user);
                    try {
                        if (typeof setAuthUser === 'function') setAuthUser(user);
                    } catch (err) {
                        // ignore
                    }
                    lastFetchedTokenRef.current = token;
                } else {
                    lastFetchedTokenRef.current = null;
                }
            } catch (e) {
                console.warn("获取当前用户失败", e);
                lastFetchedTokenRef.current = null;
            } finally {
                setFetchingUser(false);
            }
        })();
        return () => { active = false; };
    }, [token, backendUrl]);

    useEffect(() => {
        let handleMapClick = null;
        let handleViewChange = null;
        let handlePageHide = null;
        let handleVisibilityChange = null;
        let handleResize = null;
        let handleMapStyleChange = null;
        let resizeObserver = null;
        let releasePinchGuard = null;
        let markerViewFrame = 0;
        let loadTimer = null;

        const getCurrentMapView = () => {
            if (!mapRef.current) return null;
            const center = MapUtils.normalizeLngLat(mapRef.current.getCenter());
            if (!center) return null;
            const zoomRaw = Number(mapRef.current.getZoom());
            const zoom = Number.isFinite(zoomRaw) ? zoomRaw : DEFAULT_ZOOM;
            return {
                lng: Number(center.lng.toFixed(6)),
                lat: Number(center.lat.toFixed(6)),
                zoom: Number(zoom.toFixed(2))
            };
        };

        const persistCurrentMapView = (force = false) => {
            if (initialCenterRef.current) return;
            const currentView = getCurrentMapView();
            if (!currentView) return;
            if (!force && !MapUtils.shouldPersistMapView(lastSavedViewRef.current, currentView)) return;
            try {
                window.localStorage.setItem(MapUtils.MAP_VIEW_STORAGE_KEY, JSON.stringify(currentView));
                lastSavedViewRef.current = currentView;
            } catch (e) {
                console.warn("保存上次地图视野失败", e);
            }
        };

        const schedulePersistMapView = () => {
            if (saveViewTimerRef.current) {
                window.clearTimeout(saveViewTimerRef.current);
            }
            saveViewTimerRef.current = window.setTimeout(() => {
                saveViewTimerRef.current = null;
                persistCurrentMapView(false);
            }, MapUtils.MAP_VIEW_SAVE_DEBOUNCE_MS);
        };

        // 在地图初始化时绑定事件。iOS App 的主地图（非选点器）用原生底图（MapKit，nativeMapView.js），
        // 握手失败时回到高德网页地图（releaseMap 后再按高德初始化一次）
        const init = (useNative) => {
            if (!containerRef.current) return;
            const start = initialCenterRef.current;
            const savedView = start ? { lng: start.lng, lat: start.lat, zoom: 16 } : MapUtils.readSavedMapView();

            // 判断是否使用深色模式，与 App 的判定顺序一致（App 的 effect 可能还没执行）：
            // 1. document 的 data-theme 属性
            // 2. localStorage 中 map_settings.dark_mode
            // 3. 跟随系统
            // 判断错了地图会先以亮色创建再切换，正是上面样式请求竞争的来源。
            let pageDark = (typeof document !== 'undefined' && document.documentElement && document.documentElement.getAttribute('data-theme') === 'dark');
            if (!pageDark) {
                let explicit;
                try {
                    const raw = window.localStorage.getItem('map_settings');
                    if (raw) {
                        const ms = JSON.parse(raw);
                        if (ms && typeof ms.dark_mode !== 'undefined') explicit = !!ms.dark_mode;
                    }
                } catch (e) { /* ignore */ }
                pageDark = typeof explicit === 'boolean' ? explicit : getSystemPrefersDark();
            }

            const preferredStyles = getPreferredCandidates(pageDark);

            const markerOptions = {
                getMarkerViewZoom: (zoom) => markerStoreRef.current.logicalZoomAt(zoom),
                onPlaceClick: (place, node) => markerHandlersRef.current.onPlaceClick?.(place, node),
                onClusterClick: (node, engine) => markerHandlersRef.current.onClusterClick?.(node, engine)
            };
            if (useNative) {
                // 原生底图：标记、聚合点与名称是 MapKit 标注，拖动缩放时与底图同帧移动；不需要高德 SDK、海外叠图与双指补丁
                const nativeMap = new NativeMapView(containerRef.current, {
                    center: savedView ? [savedView.lng, savedView.lat] : DEFAULT_CENTER,
                    zoom: savedView ? savedView.zoom : DEFAULT_ZOOM,
                    ...nativeMapAppearance(preferredStyles[0], pageDark)
                });
                mapRef.current = nativeMap;
                styleSyncRef.current = { want: preferredStyles[0] || null, sent: 0, timer: null };
                // 聚合与转场规则同网页（同一个聚合引擎），合并 / 拆分动画由原生播放；点聚合走同一个 handleClusterClick
                markerLayerRef.current = new NativeMarkerLayer(nativeMap, markerOptions);
                nativeMap.setVisible(nativeVisibleRef.current);
                nativeMap.ready.catch((error) => {
                    if (disposed || mapRef.current !== nativeMap) return;
                    console.warn('原生底图不可用，改用高德网页地图', error);
                    nativeFailed = true;
                    releaseMap();
                    setMapReady(false);
                    startAmap();
                });
            } else {
                mapRef.current = new AMap.Map(containerRef.current, {
                    resizeEnable: true,
                    center: savedView ? [savedView.lng, savedView.lat] : DEFAULT_CENTER,
                    zoom: savedView ? savedView.zoom : DEFAULT_ZOOM,
                    mapStyle: preferredStyles.length > 0 ? preferredStyles[0] : undefined
                });
                styleSyncRef.current = { want: preferredStyles[0] || null, sent: preferredStyles.length > 0 ? 1 : 0, timer: null };
                mapRef.current.on('styleChanged', handleStyleSettled);

                // 标记层：图标、名称、数量同根渲染；点击回调经 ref 读取最新闭包
                markerLayerRef.current = new MarkerLayerController(mapRef.current, {
                    ...markerOptions,
                    onViewSettled: () => handleViewChange?.(),
                    nativeGlassVisible: mapPageActive || mapPreviewActive || pickerMode
                });
                // 双指缩放有一指先抬起时，剩下那根手指的移动不交给高德（否则地图会突然漂走，见 pinchGuard.js）
                releasePinchGuard = installPinchGuard(mapRef.current.getContainer?.() || containerRef.current,{map:mapRef.current});
                // 境外放大后高德没有数据，叠加 CARTO 海外底图；连不上时保持纯高德
                overseasLayerRef.current = new OverseasTileLayer(mapRef.current, { apiKey: getRuntimeConfig().cartoApiKey, dark: pageDark });
            }
            lastSavedViewRef.current = savedView;

            mapRef.current.on('complete', () => {
                // 地图加载完全后再次确保由于bounds已准备好，加载附近数据
                if (loadPlacesRef.current) {
                    loadPlacesRef.current();
                }
            });

            handleMapClick = (e) => {
                if (addModeRef.current) {
                    const { lng, lat } = e.lnglat;
                    // 世界地图上下（或左右）边界外的空白处也能点出坐标，但那里的标记无法显示
                    if (!isMappableCoordinate(lng, lat)) {
                        showTip(t('map:main.addOutsideMap'));
                        return;
                    }
                    // 同步结束选点，防止同一次触摸的后续 click 在 React effect 前改写坐标。
                    addModeRef.current = false;
                    setAddMode(false);
                    setAddingPos([lng, lat]);
                    return;
                }
                if (manageOpenRef.current || commentOpenRef.current) return;
                if (!selectedPlaceRef.current) return;
                if (e && e.target && mapRef.current && e.target !== mapRef.current) return;
                closePopup();
            };
            handleViewChange = () => {
                if (markerLayerRef.current?.isTouchCameraActive?.()) return;
                schedulePersistMapView();
                // 跨级尽早换瓦片，同一级的补块和停留预取继续防抖。
                let synced = false;
                if (markerViewFrame) window.cancelAnimationFrame(markerViewFrame);
                markerViewFrame = window.requestAnimationFrame(() => {
                    markerViewFrame = 0;
                    if (markerQueryModeRef.current !== 'nearby') return;
                    const viewport = readMapViewport(mapRef.current);
                    if (!viewport || !markerStoreRef.current.isBandChange(viewport.zoom)) return;
                    syncMarkerView(viewport);
                    publishNearbyFromCache();
                    synced = true;
                });
                if (loadTimer) window.clearTimeout(loadTimer);
                loadTimer = window.setTimeout(() => {
                    loadTimer = null;
                    loadPlacesRef.current?.({ viewAlreadySynced: synced });
                }, 300);
            };
            handlePageHide = () => {
                persistCurrentMapView(true);
            };
            handleVisibilityChange = () => {
                if (document.visibilityState === "hidden") {
                    persistCurrentMapView(true);
                }
            };

            handleResize = () => {
                if (mapRef.current && typeof mapRef.current.resize === "function") {
                    mapRef.current.resize();
                }
            };

            mapRef.current.on("click", handleMapClick);
            mapRef.current.on("moveend", handleViewChange);
            mapRef.current.on("zoomend", handleViewChange);
            window.addEventListener("resize", handleResize);
            if (containerRef.current && typeof ResizeObserver !== "undefined") {
                resizeObserver = new ResizeObserver(() => {
                    handleResize();
                });
                resizeObserver.observe(containerRef.current);
            }

            window.addEventListener("pagehide", handlePageHide);
            document.addEventListener("visibilitychange", handleVisibilityChange);

            // listen for explicit map style changes from settings UI
            handleMapStyleChange = (e) => {
                try {
                    if (!mapRef.current) return;
                    const detail = (e && e.detail) ? e.detail : null;
                    const pageDark = (typeof document !== 'undefined' && document.documentElement && document.documentElement.getAttribute('data-theme') === 'dark');
                    const preferred = getPreferredCandidates(pageDark);
                    if (detail) {
                        const want = (pageDark ? (detail.map_style_dark || null) : (detail.map_style_light || null)) || detail.map_style || null;
                        const candidates = want ? [want].concat(preferred.filter(s => s !== want)) : preferred;
                        requestMapStyle(mapRef.current, candidates);
                    } else {
                        requestMapStyle(mapRef.current, preferred);
                    }
                } catch (e) { /* ignore */ }
            };
            document.addEventListener('mapstylechange', handleMapStyleChange);

            setMapReady(true);
            loadPlaces();
        };

        // SDK 由 platform/amapLoader 统一加载；失败时页面显示重试入口，重试成功后在此继续初始化。
        // iOS App 的主地图先试原生底图（不等高德 SDK）；原生握手失败时 startAmap 回到高德网页地图。
        let disposed = false;
        let stopAmapWatch = null;
        let nativeFailed = false;
        const wantNative = !pickerMode && canUseNativeMap();
        const initAmapWhenReady = () => {
            if (disposed || mapRef.current || !window.AMap) return;
            init(false);
        };
        const startAmap = () => {
            if (window.AMap) { initAmapWhenReady(); return; }
            loadAmap().then(initAmapWhenReady).catch(() => { /* 状态由 subscribeAmap 呈现 */ });
            if (!stopAmapWatch) {
                stopAmapWatch = subscribeAmap((next) => {
                    if (next.status === 'ready') initAmapWhenReady();
                });
            }
        };
        if (wantNative && !nativeFailed) init(true);
        else startAmap();

        // 从后台恢复：容器尺寸可能已变化（横竖屏、键盘），重新计算并刷新附近数据
        const stopLifecycle = onAppStateChange(({ active, backgroundMs }) => {
            if (!active || !mapRef.current) return;
            if (handleResize) handleResize();
            if (backgroundMs > 60000) refreshNearbyRef.current?.({ maxAgeMs: 60000 });
        });

        // 销毁当前地图与它的监听、标记层、覆盖物（卸载时；原生底图握手失败、改用高德前也用它）
        function releaseMap() {
            if (markerViewFrame) {
                window.cancelAnimationFrame(markerViewFrame);
                markerViewFrame = 0;
            }
            if (loadTimer) {
                window.clearTimeout(loadTimer);
                loadTimer = null;
            }
            if (mapRef.current) {
                mapRef.current.off('styleChanged', handleStyleSettled);
                if (handleMapClick) mapRef.current.off("click", handleMapClick);
                if (handleViewChange) {
                    mapRef.current.off("moveend", handleViewChange);
                    mapRef.current.off("zoomend", handleViewChange);
                }
            }
            if (markerLayerRef.current) {
                markerLayerRef.current.destroy();
                markerLayerRef.current = null;
            }
            if (overseasLayerRef.current) {
                overseasLayerRef.current.destroy();
                overseasLayerRef.current = null;
            }
            if (handlePageHide) window.removeEventListener("pagehide", handlePageHide);
            if (handleVisibilityChange) {
                document.removeEventListener("visibilitychange", handleVisibilityChange);
            }
            if (handleResize) window.removeEventListener("resize", handleResize);
            if (resizeObserver) resizeObserver.disconnect();
            resizeObserver = null;
            if (releasePinchGuard) releasePinchGuard();
            releasePinchGuard = null;
            try { document.removeEventListener('mapstylechange', handleMapStyleChange); } catch (e) { }
            if (userLocationMarkerRef.current) {
                userLocationMarkerRef.current.setMap(null);
                userLocationMarkerRef.current = null;
            }
            userLocationDotRef.current = null;
            releaseLocationControl(mapRef.current);
            if (mapRef.current && typeof mapRef.current.destroy === 'function') {
                try {
                    mapRef.current.destroy();
                } catch (e) {
                    console.warn('销毁地图实例失败', e);
                }
            }
            mapRef.current = null;
        }

        return () => {
            disposed = true;
            if (stopAmapWatch) stopAmapWatch();
            stopLifecycle();
            persistCurrentMapView(true);
            if (saveViewTimerRef.current) {
                window.clearTimeout(saveViewTimerRef.current);
                saveViewTimerRef.current = null;
            }
            if (skipSearchTimerRef.current) {
                window.clearTimeout(skipSearchTimerRef.current);
                skipSearchTimerRef.current = null;
            }
            if (styleSyncRef.current.timer) {
                window.clearTimeout(styleSyncRef.current.timer);
                styleSyncRef.current.timer = null;
            }
            overlayRequestRef.current?.abort();
            locateAbortRef.current?.abort();
            trackingRef.current?.dispose();
            releaseMap();
        };
    }, []);

    // 明暗模式或用户设置（currentUser.map_settings）变化时切换地图样式（不重建地图）。
    // 不必等 complete 事件：地图创建后即可 setMapStyle，样式没变时 requestMapStyle 不会重复请求。
    useEffect(() => {
        if (!mapReady || !mapRef.current) return;
        try {
            requestMapStyle(mapRef.current, getPreferredCandidates(dark));
        } catch (e) {
            console.warn('更新地图样式失败', e);
        }
        overseasLayerRef.current?.setDark(dark);
    }, [dark, currentUser, mapReady]);

    // 地图标记（markerTiles.js）：清单与聚合瓦片走 CDN，明细瓦片（店名、精确坐标）放大到街区级才按视野拉、有额度；
    // 再叠加登录后的个人叠加与本地修改。移动结束时按新视野换级、补拉缺的瓦片，清单旧了后台刷新。
    // 显示哪份数据由当前模式决定（沿途 > 搜索 > 住民筛选 > 附近），标记由统一入口渲染。
    const publishNearbyFromCache = () => {
        const store = markerStoreRef.current;
        nearbyPublishRef.current?.abort();
        const abort = nearbyPublishRef.current = new AbortController();
        store.allAsync({signal:abort.signal}).then(places=>{
            if (abort.signal.aborted || markerStoreRef.current !== store) return;
            const band = store.band;
            if (nearbyMarkersRef.current.places === places && nearbyMarkersRef.current.band === band) return;
            const next = {places,band};
            nearbyMarkersRef.current = next;
            setNearbyMarkers(next);
        }).catch(error=>{if(error.name !== 'AbortError') console.warn('Map marker composition failed',error);});
    };

    // 一份标记数据都没有时才提示（本机缓存读完后再判断），连续失败只提示一次
    const reportMarkerFailure = (error) => {
        if (error?.code === 'RETRY_PENDING') return;
        console.warn('加载地图标记失败', error);
        Promise.resolve(markerTileSource(backendUrl).storedLoaded).then(() => {
            if (markerStoreRef.current.hasSnapshot) return;
            nearbyFailureRef.current += 1;
            if (nearbyFailureRef.current === 1) showTip(t('map:main.nearbyLoadFailed'));
        });
    };

    const refreshMarkers = (options) => markerTileSource(backendUrl).refresh(options)
        .then(() => { nearbyFailureRef.current = 0; }, reportMarkerFailure);

    // 瓦片来源所有地图实例共用：启动时（main.jsx）已经开始读清单，这里订阅并确保至少读过一次
    useEffect(() => {
        if (!backendUrl) return undefined;
        const source = markerTileSource(backendUrl);
        const unsubscribe = markerStoreRef.current.subscribe(() => publishNearbyFromCache());
        const unlimited = source.onLimited(({ guest }) => {
            if (tileLimitTipRef.current) return;
            tileLimitTipRef.current = true;
            showTip(guest ? t('map:main.tilesLimitedGuest') : t('map:main.tilesLimited'));
        });
        source.start().then(() => {
            nearbyFailureRef.current = 0;
            syncMarkerView();
            publishNearbyFromCache();
        }, reportMarkerFailure);
        return () => {
            unsubscribe();
            unlimited();
            nearbyPublishRef.current?.abort();
        };
    }, [backendUrl]);

    // 按当前视野换级、补拉缺的瓦片（markerTiles.js 的 setView）
    const syncMarkerView = (viewport = readMapViewport(mapRef.current)) => {
        if (!viewport) return false;
        const { zoom, ...bounds } = viewport;
        return markerStoreRef.current.setView({ bounds, zoom });
    };

    // 预取明细瓦片（只在附近模式）：停在城市级（z12 以上）时拉视野中心的 1 到 2 块，放大到街区级时多半已经有了
    const prefetchLeafTiles = (points, options) => {
        if (markerQueryModeRef.current !== 'nearby') return;
        markerTileSource(backendUrl).prefetchLeafAt(points, options);
    };
    const prefetchAtStop = () => {
        const viewport = mapRef.current ? readMapViewport(mapRef.current) : null;
        const leafZoom = markerTileSource(backendUrl).manifest?.leaf?.minZoom;
        if (!viewport || !leafZoom || viewport.zoom < PREFETCH.stopZoom || viewport.zoom >= leafZoom) return;
        prefetchLeafTiles([[(viewport.minLng + viewport.maxLng) / 2, (viewport.minLat + viewport.maxLat) / 2]]);
    };

    // 地图就绪、移动结束、退出搜索 / 沿途 / 住民筛选时调用：按视野换级并发布当前数据，清单旧了就后台刷新
    const loadPlaces = ({ viewAlreadySynced = false } = {}) => {
        if (!viewAlreadySynced) syncMarkerView();
        prefetchAtStop();
        publishNearbyFromCache();
        return refreshMarkers();
    };
    loadPlacesRef.current = loadPlaces;

    // 个人叠加：自己审核中的地点、屏蔽的住民的地点。游客清空；换账号时旧请求作废
    const refreshOverlay = async () => {
        overlayRequestRef.current?.abort();
        overlayRequestRef.current = null;
        const store = markerStoreRef.current;
        if (!token) {
            if (store.setOverlay(null)) publishNearbyFromCache();
            return;
        }
        const controller = new AbortController();
        overlayRequestRef.current = controller;
        try {
            const data = await Api.fetchPlaceOverlay(backendUrl, token, { signal: controller.signal });
            if (controller.signal.aborted) return;
            if (store.setOverlay(data)) publishNearbyFromCache();
        } catch (e) {
            if (e?.name !== 'AbortError') console.warn('加载自己的地点失败', e);
        } finally {
            if (overlayRequestRef.current === controller) overlayRequestRef.current = null;
        }
    };

    // 增删改、屏蔽、日记建了新标记、从后台回来：重读个人叠加，快照超过 maxAgeMs 时一并刷新
    const refreshNearby = ({ maxAgeMs = 30000 } = {}) => Promise.all([
        refreshOverlay(),
        refreshMarkers({ maxAgeMs, force: true })
    ]).then(() => publishNearbyFromCache());
    refreshNearbyRef.current = refreshNearby;

    // 恢复会话时 token 先于账号校验就绪，校验完成后才为明细瓦片申请票据。
    const markerTileToken = isAuthenticated ? token : null;
    useEffect(() => {
        markerTileSource(backendUrl).setToken(markerTileToken);
    }, [backendUrl, markerTileToken]);

    // 登录 / 退出 / 换账号：个人叠加、本地修改和补全过的详情都随身份变化
    const markerTokenRef = useRef(token);
    useEffect(() => {
        if (markerTokenRef.current !== token) {
            markerTokenRef.current = token;
            placeDetailsRef.current.clear();
            if (markerStoreRef.current.resetPersonal()) publishNearbyFromCache();
            refreshUserFilterRef.current?.();
        }
        refreshOverlay();
    }, [token, backendUrl]);

    // 地点详情（GET /places/:id）：同一地点同时只请求一次，一分钟内复用。resolve 地点；已删除或看不到时为 null
    const loadPlaceDetail = (id, options) => placeDetailsRef.current.load(backendUrl, token, id, options);

    /**
     * 快照里的地点（marker_only）只有标记字段：卡片、编辑、选点要描述、图片、创建者等时先补全。
     * 补全后若仍是选中的地点就替换卡片数据。返回完整地点；已删除或看不到时从地图去掉并返回 null；
     * 网络失败时原样返回（调用方看 marker_only 判断）。
     */
    const ensurePlaceDetail = async (place) => {
        if (!place || place.marker_only !== true || place.isMarked === false) return place;
        let full;
        try {
            full = await loadPlaceDetail(place.id);
        } catch (e) {
            if (e?.code === 'rate_limited') showTip(t('map:main.detailLimited'));
            else console.warn('补全地点详情失败', e);
            // 卡片不再显示“加载中”，按已有的标记字段显示
            const current = selectedPlaceRef.current;
            if (current?.marker_only === true && !current.detail_failed && String(current.id) === String(place.id)) {
                const failed = { ...current, detail_failed: true };
                selectedPlaceRef.current = failed;
                setSelectedPlace(failed);
            }
            return place;
        }
        const selected = selectedPlaceRef.current;
        const stillSelected = !!selected && selected.isMarked !== false && String(selected.id) === String(place.id);
        if (!full) {
            markerStoreRef.current.remove(place);
            publishNearbyFromCache();
            if (stillSelected) {
                closePopup();
                showTip(t('map:main.markerMissing'));
            }
            return null;
        }
        if (stillSelected && selected.marker_only === true) {
            selectedPlaceRef.current = full;
            setSelectedPlace(full);
        }
        return full;
    };

    // 新增或修改后立即用最新的地点更新地图（CDN 上的快照要一两分钟才跟上，这段时间靠本地修改）
    const refreshPlace = async (id, fallback = null) => {
        try {
            const full = await loadPlaceDetail(id, { fresh: true });
            if (full) markerStoreRef.current.upsert(full);
            else markerStoreRef.current.remove(placeKey({ id }));
        } catch (e) {
            if (fallback) markerStoreRef.current.upsert(fallback);
        }
        publishNearbyFromCache();
    };

    // Toggle favorite for a place
    const handleToggleFavorite = async (place) => {
        if (!place || place.isMarked === false) return;
        if (!token || !isAuthenticated) {
            showTip(t('map:main.loginToFavorite'));
            onRequireAuth && onRequireAuth();
            return;
        }
        if (isBanned) {
            showTip(t('map:main.favoriteBanned'));
            return;
        }
        const placeId = place.id;
        const isFav = favoriteIds.has(placeId);
        // Optimistic update
        setFavoriteIds(prev => {
            const next = new Set(prev);
            if (isFav) next.delete(placeId);
            else next.add(placeId);
            return next;
        });
        setFavoriteLoading(true);
        try {
            if (isFav) {
                await Api.removeFavorite(backendUrl, token, placeId);
            } else {
                await Api.addFavorite(backendUrl, token, placeId);
            }
        } catch (e) {
            // Rollback on error
            setFavoriteIds(prev => {
                const next = new Set(prev);
                if (isFav) next.add(placeId);
                else next.delete(placeId);
                return next;
            });
            showTip((isFav ? t('map:main.unfavoriteFailed') : t('map:main.favoriteFailed')) + (e.message || e));
        } finally {
            setFavoriteLoading(false);
        }
    };
    // 评价变化后（或评价面板拿到更新的汇总）：同步附近缓存、搜索/沿途结果与选中地点的评价字段，
    // 标记的避雷图标随评价立即更新，不等下一次附近请求。值没变时不触发重渲染。
    const applyRatingSummary = (placeId, summary, data) => {
        if (placeId == null || !summary) return;
        const patch = { rating_count: Number(summary.count) || 0, rating_average: summary.count ? summary.average : null, rating_negative_count:summary.distribution?(Number(summary.distribution[1])||0)+(Number(summary.distribution[2])||0):undefined, rating_estimate: data?.estimate ?? null, predicted_rating: data?.prediction ?? null, rating_mine:data?.mine??null, rating_risk: data?.risk ?? data?.estimate?.risk ?? null, rating_viewer_id:currentUser?.id??null, rating_deferred:false };
        const matches = (place) => !!place && place.isMarked !== false && String(place.id) === String(placeId);
        const differs = (place) => (Number(place.rating_count) || 0) !== patch.rating_count
            || place.rating_viewer_id !== patch.rating_viewer_id || place.rating_deferred === true
            || place.rating_negative_count !== patch.rating_negative_count
            || (place.rating_average ?? null) !== patch.rating_average
            || JSON.stringify(place.rating_estimate ?? null) !== JSON.stringify(patch.rating_estimate)
            || JSON.stringify(place.predicted_rating ?? null) !== JSON.stringify(patch.predicted_rating)
            || JSON.stringify(place.rating_mine ?? null) !== JSON.stringify(patch.rating_mine)
            || JSON.stringify(place.rating_risk ?? null) !== JSON.stringify(patch.rating_risk);
        const patchList = (list) => (Array.isArray(list) && list.some((place) => matches(place) && differs(place))
            ? list.map((place) => (matches(place) ? { ...place, ...patch } : place))
            : list);
        // 地图上那份只同步标记要用的汇总（避雷图标），个人化的评价只放在卡片上
        const markerFields = { rating_count: patch.rating_count, rating_average: patch.rating_average };
        if (patch.rating_negative_count !== undefined) markerFields.rating_negative_count = patch.rating_negative_count;
        if (markerStoreRef.current.patchPlace(placeKey({ id: placeId }), markerFields)) publishNearbyFromCache();
        setSearchResults(patchList);
        setAlongRouteResults(patchList);
        if (userFilterRef.current?.places) {
            const patched = patchList(userFilterRef.current.places);
            if (patched !== userFilterRef.current.places) commitUserFilter({ ...userFilterRef.current, places: patched });
        }
        const selected = selectedPlaceRef.current;
        if (matches(selected) && differs(selected)) {
            const next = { ...selected, ...patch };
            selectedPlaceRef.current = next;
            setSelectedPlace(next);
        }
    };

    // 选中地点：宽屏卡片由地图覆盖物锚定，窄屏为底部面板（见 MapUI），这里只提交业务状态
    const showPopup = (p) => {
        if (!p) return;
        mapIntentRef.current.select(()=>{
        selectedPlaceRef.current = p;
        setSelectedPlace(p);
        // 从搜索、分享链接、随机、列表跳过来：那家店所在的明细瓦片一起拉，回到附近模式放大时不用再等
        const lng = Number(p.longitude);
        const lat = Number(p.latitude);
        if (p.isMarked !== false && Number.isFinite(lng) && Number.isFinite(lat)) markerTileSource(backendUrl).prefetchLeafAt([[lng, lat]], { maxTiles: 1 });
        });
    };

    // 选中的是快照里的地点：先用标记字段显示卡片，同时补全描述、图片等
    useEffect(() => {
        if (selectedPlace?.marker_only === true && selectedPlace.isMarked !== false) ensurePlaceDetail(selectedPlace);
    }, [selectedPlace?.id, selectedPlace?.marker_only]);

    const ensureUserLocationMarker = (position) => {
        const map = mapRef.current;
        // 定位开关打开时画手机朝向光束
        const trackingOn = trackingRef.current?.mode === LOCATE_MODE.ON;
        if (map && isNativeMap(map)) {
            // 原生底图：蓝点也是原生标注（与地点标记同帧移动），颜色取定位蓝与图上文字白；
            // heading 为 true 时原生自己读系统指南针、转动光束，不经过网页
            if (!userLocationMarkerRef.current) {
                userLocationMarkerRef.current = new NativeMarkerOverlay({
                    position, kind: 'location', fill: readCssVar('--color-location'), border: readCssVar('--color-on-scrim'),
                    zIndex: 3000, label: t('map:main.myLocation'), heading: trackingOn
                });
            } else {
                userLocationMarkerRef.current.setPosition(position);
            }
            if (userLocationMarkerRef.current.getMap() !== map) userLocationMarkerRef.current.setMap(map);
            return userLocationMarkerRef.current;
        }
        if (!mapRef.current || !window.AMap) return null;
        if (!userLocationMarkerRef.current) {
            const dot = createUserLocationDot({ label: t('map:main.myLocation') });
            dot.setTracking(trackingOn);
            userLocationDotRef.current = dot;
            applyLocationHeading();
            userLocationMarkerRef.current = new window.AMap.Marker({
                position,
                content: dot.element,
                anchor: "center",
                title: t('map:main.myLocation'),
                bubble: true,
                zIndex: 3000
            });
            userLocationMarkerRef.current.setMap(mapRef.current);
            if (typeof userLocationMarkerRef.current.setTop === "function") {
                userLocationMarkerRef.current.setTop(true);
            }
        } else {
            userLocationMarkerRef.current.setPosition(position);
            if (!userLocationMarkerRef.current.getMap()) {
                userLocationMarkerRef.current.setMap(mapRef.current);
            }
        }
        return userLocationMarkerRef.current;
    };

    // 唯一的标记数据入口：当前模式（沿途 > 搜索 > 住民筛选 > 附近）的完整列表交给标记层。
    // 高德临时 POI 默认只存在于结果列表；用户单独选中后才显示在地图上。住民的地点加载完成前仍显示附近地点。
    const userPlaces = userFilter?.status === 'ready' ? userFilter.places : null;
    const markerQueryMode = alongRouteResults != null ? 'along' : (searchResults != null ? 'search' : (userPlaces ? 'user' : 'nearby'));
    markerQueryModeRef.current = markerQueryMode;
    const markerSource = alongRouteResults != null ? alongRouteResults : (searchResults != null ? searchResults : (userPlaces || places));
    const markerBand = markerQueryMode === 'nearby' ? nearbyMarkers.band : null;
    useEffect(() => {
        if (!mapReady || !markerLayerRef.current) return;
        const abort = new AbortController();
        // 筛选只作用于站内地点，且只在浏览附近时生效（搜索结果、顺路吃、住民的店全部显示；AI 推荐已在后端按筛选挑过）；
        // 当前选中的地点即使不符合也保留，卡片不会失去锚点
        const selectedKey = selectedPlaceRef.current ? placeKey(selectedPlaceRef.current) : null;
        const filterApplies = placeFilterAppliesTo(markerQueryMode);
        filterInSlices(markerSource || [],(place) => (place.isMarked !== false || place.showOnMap === true)
            && (!filterApplies || matchesPlaceFilter(place, placeFilter) || (selectedKey && placeKey(place) === selectedKey)),{signal:abort.signal})
            .then(filtered => {
                if (abort.signal.aborted) return;
                const visibleMapPlaces = venuePlace && !filtered.some((place) => placeKey(place) === placeKey(venuePlace))
                    ? [...filtered,venuePlace] : filtered;
                markerLayerRef.current?.update({ places:visibleMapPlaces,queryMode:markerQueryMode,markerBand });
            }).catch(error=>{if(error.name !== 'AbortError') console.warn('Map filter failed',error);});
        return () => abort.abort();
    }, [mapReady, markerSource, markerQueryMode, markerBand, placeFilter, venuePlace]);

    useEffect(() => {
        markerLayerRef.current?.setSelectedKey(selectedPlace ? placeKey(selectedPlace) : null);
    }, [selectedPlace, mapReady]);

    // 点击聚合：查询真正的展开层级，把聚合放到未被遮挡区域的中央；到最大缩放仍重合时打开成员列表。
    // 放大动画停在半路（浏览器补发的事件、底图收尾打断）时再放大一次，直到聚合拆开；
    // 相机已放不大（原生底图在部分地区到不了 20 级）而聚合还在时打开成员列表（clusterZoom.js 的 clusterZoomOutcome）。
    const showClusterMembers = async (request) => {
        try {
            const members = await request.layer.getClusterMembers(request.key,request.dataRevision);
            if (!mapIntentRef.current.isCurrent(request.intent)) return;
        // 聚合瓦片的匿名点没有店名，不进成员列表
            setClusterMembers({ key:request.key,coordinate:request.coordinate,places:members.filter(place=>!place.aggregate) });
        } catch (error) { if (error.code !== 'STALE_DATA') console.warn('Cluster members unavailable',error); }
    };
    // 点聚合瓦片的匿名点或它们组成的聚合：放大到下一级（要到街区级时先预取那里的明细瓦片）；
    // 已经在街区级还是匿名点，说明那块明细拿不到（额度用完或网络失败），只提示
    const zoomIntoAggregate = (coordinate) => {
        const map = mapRef.current;
        if (!map || !coordinate) return;
        const source = markerTileSource(backendUrl);
        if (markerStoreRef.current.band?.kind === 'leaf') {
            showTip(isAuthenticated ? t('map:main.tilesLimited') : t('map:main.tilesLimitedGuest'));
            return;
        }
        cancelClusterZoom();
        const maxZoom = getMapZoomRange(map).max;
        const currentZoom = Number(map.getZoom());
        const targetZoom = Math.min(maxZoom, Math.max(Math.ceil(currentZoom + 0.01), nextBandZoom(source.manifest, currentZoom)));
        if (source.manifest && targetZoom >= source.manifest.leaf.minZoom) prefetchLeafTiles([coordinate]);
        const container = containerRef.current;
        const width = container?.clientWidth || window.innerWidth;
        const height = container?.clientHeight || window.innerHeight;
        const insets = getMapSafeInsets(container);
        const [lng, lat] = coordinate;
        const center = centerForScreenTarget({ lng, lat, zoom: targetZoom, targetX: (width + insets.left - insets.right) / 2, targetY: insets.top + (height - insets.top - insets.bottom) / 2, width, height });
        armSkipAutoSearch();
        try {
            if (typeof map.setZoomAndCenter === 'function') map.setZoomAndCenter(targetZoom, center, false);
            else { map.setCenter(center); map.setZoom(targetZoom); }
        } catch (e) {
            console.warn('放大聚合失败', e);
        }
    };
    const cancelClusterZoom = (invalidate = true) => {
        if (invalidate !== false) mapIntentRef.current.invalidate();
        const request = clusterZoomRef.current;
        if (!request) return;
        window.clearTimeout(request.timer);
        clusterZoomRef.current = null;
    };
    const issueClusterZoom = (request) => {
        const map = mapRef.current;
        if (!map || clusterZoomRef.current !== request) return;
        if (!mapIntentRef.current.isCurrent(request.intent,{data:false})) { cancelClusterZoom(false); return; }
        window.clearTimeout(request.timer);
        request.phase = 'waiting';
        armSkipAutoSearch();
        // 聚合落在未被遮挡区域的中央（按这次请求的缩放算中心）
        const [lng, lat] = request.coordinate;
        const center = centerForScreenTarget({ lng, lat, zoom: request.requestedZoom, ...request.screen });
        try {
            if (typeof map.setZoomAndCenter === 'function') map.setZoomAndCenter(request.requestedZoom, center, false);
            else { map.setCenter(center); map.setZoom(request.requestedZoom); }
        } catch (e) {
            console.warn('展开聚合失败', e);
            cancelClusterZoom();
            return;
        }
        // 相机一直没动（已在可达的最大缩放）：按“没有进展”处理
        if (request.phase === 'waiting') request.timer = window.setTimeout(() => settleClusterZoom(request), CLUSTER_ZOOM_IDLE_MS);
    };
    const settleClusterZoom = (request) => {
        const map = mapRef.current;
        if (!map || clusterZoomRef.current !== request) return;
        if (!mapIntentRef.current.isCurrent(request.intent,{data:false})) { cancelClusterZoom(false); return; }
        const zoom = Number(map.getZoom());
        const layer = markerLayerRef.current;
        const state = layer?.getZoomState?.();
        const logicalZoom = state
            ? computeLogicalZoom(zoom, state.logicalZoom, { minZoom: state.minZoom, maxZoom: state.maxZoom })
            : NaN;
        const outcome = clusterZoomOutcome({
            zoom, logicalZoom, expansion: request.expansion, targetZoom: request.targetZoom,
            previousZoom: request.previousZoom, attempts: request.attempts,
            // 空闲计时到点时还在等相机动起来：这次请求没有让相机动
            moved: request.phase !== 'waiting'
        });
        if (outcome === 'retry') {
            request.attempts += 1;
            request.previousZoom = zoom;
            // 原生底图每次都差同样多：多要差掉的那一截；高德是被打断，再要同一个目标
            request.requestedZoom = nextClusterZoom({
                targetZoom: request.targetZoom, requestedZoom: request.requestedZoom, zoom,
                maxZoom: request.maxZoom, compensate: isNativeMap(map)
            });
            issueClusterZoom(request);
            return;
        }
        cancelClusterZoom(false);
        if (outcome === 'members') showClusterMembers(request);
    };
    const handleClusterClick = async (node) => {
        const map = mapRef.current;
        const layer = markerLayerRef.current;
        if (!map || !node || !layer) return;
        cancelClusterZoom();
        const intent = mapIntentRef.current.capture();
        const dataRevision = node.dataRevision ?? layer.snapshot?.dataRevision;
        let info;
        try { info = await layer.getClusterInfo(node.key,dataRevision); }
        catch (error) { if(error.code !== 'STALE_DATA') console.warn('Cluster query failed',error); return; }
        if (!mapIntentRef.current.isCurrent(intent) || intent.dataRevision !== dataRevision) return;
        const maxZoom = getMapZoomRange(map).max;
        const expansion = info.expansionZoom;
        const currentZoom = Number(map.getZoom());
        // 全是匿名点（聚合瓦片）：它们坐标相同拆不开，直接放大到下一级换数据
        if (info.aggregateOnly) {
            zoomIntoAggregate(node.coordinate);
            return;
        }
        const request = {key:node.key,coordinate:node.coordinate,expansion,layer,dataRevision,intent,map};
        if (expansion > maxZoom || currentZoom >= maxZoom - 0.05) {
            showClusterMembers(request);
            return;
        }
        const targetZoom = Math.min(maxZoom, Math.max(expansion, Math.ceil(currentZoom + 0.01)));
        const container = containerRef.current;
        const width = container?.clientWidth || window.innerWidth;
        const height = container?.clientHeight || window.innerHeight;
        const insets = getMapSafeInsets(container);
        const screen = { targetX: (width + insets.left - insets.right) / 2, targetY: insets.top + (height - insets.top - insets.bottom) / 2, width, height };
        Object.assign(request, {
            targetZoom, requestedZoom: targetZoom, maxZoom, screen,
            previousZoom: currentZoom, attempts: 0, phase: 'waiting', timer: 0
        });
        clusterZoomRef.current = request;
        issueClusterZoom(request);
    };
    // 点聚合后的放大：相机开始动、停下时推进；用户的新操作（拖动、捏合、点按、滚轮）或别处移动相机时放弃
    useEffect(() => {
        const map = mapRef.current;
        if (!mapReady || !map) return undefined;
        const onMoveStart = () => {
            const request = clusterZoomRef.current;
            if (!request) { mapIntentRef.current.invalidate(); return; }
            if (request.phase === 'waiting') {
                startMoving(request);
            } else if (request.phase === 'settling') {
                cancelClusterZoom();
            }
        };
        // 相机在动但没收到 movestart（原生动画的开始事件丢了）：同样算动起来了
        const onMapMove = () => {
            const request = clusterZoomRef.current;
            if (request?.phase === 'waiting') startMoving(request);
        };
        const startMoving = (request) => {
            window.clearTimeout(request.timer);
            request.phase = 'moving';
            // moveend 迟迟不来（被别的操作接管）时不再跟进
            request.timer = window.setTimeout(cancelClusterZoom, CLUSTER_ZOOM_MOVE_LIMIT_MS);
        };
        const onMoveEnd = () => {
            const request = clusterZoomRef.current;
            if (!request || request.phase !== 'moving') return;
            window.clearTimeout(request.timer);
            request.phase = 'settling';
            // 稍等一下：原生底图被手势打断时先报动画结束、紧接着才报手势开始
            request.timer = window.setTimeout(() => settleClusterZoom(request), CLUSTER_ZOOM_SETTLE_MS);
        };
        const onUserInput = () => cancelClusterZoom();
        map.on('movestart', onMoveStart);
        map.on('mapmove', onMapMove);
        map.on('moveend', onMoveEnd);
        map.on('dragstart', onUserInput);
        const inputOptions = { capture: true, passive: true };
        for (const type of ['pointerdown', 'wheel']) window.addEventListener(type, onUserInput, inputOptions);
        return () => {
            cancelClusterZoom();
            try {
                map.off('movestart', onMoveStart);
                map.off('mapmove', onMapMove);
                map.off('moveend', onMoveEnd);
                map.off('dragstart', onUserInput);
            } catch (e) { /* 地图已销毁 */ }
            for (const type of ['pointerdown', 'wheel']) window.removeEventListener(type, onUserInput, inputOptions);
        };
    }, [mapReady]);

    // 地图被拖动、缩放：算作一次操作，底栏小伙伴不睡、睡着的醒来（iOS 原生底图的手势不经过网页的触摸事件）
    useEffect(() => {
        const map = mapRef.current;
        if (!mapReady || !map) return undefined;
        map.on('movestart', noteCompanionActivity);
        map.on('dragstart', noteCompanionActivity);
        return () => {
            try {
                map.off('movestart', noteCompanionActivity);
                map.off('dragstart', noteCompanionActivity);
            } catch (e) { /* 地图已销毁 */ }
        };
    }, [mapReady]);

    // 放大过程中越过 PREFETCH.crossZoom（z12.3）：预取视野中心的明细瓦片。用 mapmove / zoomchange 判断，
    // 网页和原生底图都有；原生底图没有 zoomstart
    useEffect(() => {
        const map = mapRef.current;
        if (!mapReady || !map) return undefined;
        let lastZoom = null;
        const readZoom = () => {
            try { return Number(map.getZoom()); } catch (e) { return NaN; }
        };
        const onMoveStart = () => { lastZoom = readZoom(); };
        const onMove = () => {
            const zoom = readZoom();
            if (!Number.isFinite(zoom)) return;
            const crossed = Number.isFinite(lastZoom) && lastZoom < PREFETCH.crossZoom && zoom >= PREFETCH.crossZoom;
            lastZoom = zoom;
            if (!crossed) return;
            const viewport = readMapViewport(map);
            if (viewport) prefetchLeafTiles([[(viewport.minLng + viewport.maxLng) / 2, (viewport.minLat + viewport.maxLat) / 2]]);
        };
        map.on('movestart', onMoveStart);
        map.on('mapmove', onMove);
        map.on('zoomchange', onMove);
        return () => {
            try {
                map.off('movestart', onMoveStart);
                map.off('mapmove', onMove);
                map.off('zoomchange', onMove);
            } catch (e) { /* 地图已销毁 */ }
        };
    }, [mapReady, backendUrl]);

    const handleMapPlaceClick = (place) => {
        if (place?.aggregate) {
            zoomIntoAggregate([Number(place.longitude), Number(place.latitude)]);
            return;
        }
        const currentFeedback = feedbackRef.current;
        if (currentFeedback.consent?.feedback) {
            const viewport = readMapViewport(mapRef.current);
            // 标记模式和筛选决定地图上实际有哪些店；只凭视口还原候选时要靠它们排除搜索、沿途、住民筛选和筛选中的点击
            currentFeedback.record('click', 'map', place.id, viewport
                ? { viewport, map_mode: markerQueryMode, map_filter: placeFilterSnapshot(placeFilter) }
                : undefined);
        }
        showPopup(place);
    };

    markerHandlersRef.current = {
        onPlaceClick: handleMapPlaceClick,
        onClusterClick: handleClusterClick
    };

    const handleAlongRouteResults = (results) => {
        mapIntentRef.current.invalidate();
        if (Array.isArray(results)) {
            clearSearchState({ resetTerm: true, closeSearchUi: true, reloadPlaces: false });
            exitUserFilter();
            alongRouteResultsRef.current = results;
            setAlongRouteResults(results);
            return;
        }
        alongRouteResultsRef.current = null;
        setAlongRouteResults(null);
        window.setTimeout(() => loadPlacesRef.current?.(), 0);
    };

    // 打开某个地点时的缩放：至少 baseZoom，地点在那一级仍被聚合时放大到它单独显示的层级（clusterZoom.js 的 revealZoom）
    const placeRevealZoom = async (place, baseZoom, intent) => {
        const map = mapRef.current;
        for (let attempt=0;attempt<2;attempt++) {
            const current = mapIntentRef.current.refresh(intent);
            if (!current) return null;
            Object.assign(intent,current);
            try {
                const zoom = await markerLayerRef.current?.getPlaceRevealZoom(place,baseZoom,getMapZoomRange(map).max,intent.dataRevision) ?? baseZoom;
                if (mapIntentRef.current.isCurrent(intent)) return zoom;
            } catch (error) {
                if (error.code !== 'STALE_DATA') return mapIntentRef.current.isCurrent(intent) ? baseZoom : null;
            }
        }
        return null;
    };

    // baseZoom：调用方指定的起始缩放（展会跳转要看周边，不沿用当前缩放）；不传时至少 16、不比当前缩放更远
    // （列表与随机面板也直接把它当回调，第二个参数可能是别的值，只认数字 baseZoom）
    const handleSelectAlongRoutePlace = async (place, options) => {
        const baseZoom = options?.baseZoom;
        if (!place || !mapRef.current) return;
        const lng = Number(place.longitude);
        const lat = Number(place.latitude);
        if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;
        cancelClusterZoom();
        const intent = mapIntentRef.current.capture(), map = mapRef.current;
        try {
            // 展会等远距离目标先完成定位再开卡片，避免卡片按旧视口避让并打断地图移动。
            const base = Number.isFinite(baseZoom) ? baseZoom : Math.max(16, Math.round(Number(map.getZoom()) || 16));
            const zoom = await placeRevealZoom(place, base, intent);
            if (zoom === null || !mapIntentRef.current.isCurrent(intent)) return;
            map.setZoomAndCenter(zoom, [lng, lat], true);
        } catch (error) { /* best effort */ }
        showPopup(place);
        return true;
    };

    // 展会地点（展会面板点地址）：复用高德临时地点的标记与卡片，卡片只有导航；
    // 卡片关掉或选了别的地点后标记随之消失（venuePlace 状态在组件顶部声明，标记层的 effect 要用）
    const showExhibitionVenue = (venue, { baseZoom } = {}) => {
        if (!venue) return;
        const place = {
            id: `amap_${venue.key}`,
            isMarked: false,
            showOnMap: true,
            exhibitionVenue: true,
            name: venue.label,
            category: '',
            longitude: venue.lng,
            latitude: venue.lat
        };
        return focusExhibitionVenue(place,{
            select:(value)=>handleSelectAlongRoutePlace(value,{ baseZoom }),
            isSelected:value=>placeKey(selectedPlaceRef.current)===placeKey(value),
            showMarker:setVenuePlace
        });
    };
    useEffect(() => {
        if (venuePlace && (!selectedPlace || placeKey(selectedPlace) !== placeKey(venuePlace))) setVenuePlace(null);
    }, [selectedPlace, venuePlace]);

    // 列表模式、收藏里点了一个地点：退出搜索、沿途与住民筛选，地图移到这个地点并打开卡片，附近地点随之重新加载。
    // 返回卡片是否打开（地点已删除、网络失败时为 false，调用方据此直接回到列表）
    const focusPlaceFromList = (placeId) => {
        clearSearchState({ reloadPlaces: false });
        setAlongRouteResults(null);
        exitUserFilter();
        searchResultsRef.current = null;
        alongRouteResultsRef.current = null;
        markerQueryModeRef.current = 'nearby';
        armSkipAutoSearch();
        return focusPlaceById(placeId).then((opened) => {
            loadPlacesRef.current?.();
            return opened;
        });
    };
    const currentMapCenter = () => {
        const center = mapRef.current?.getCenter?.();
        if (!center) return null;
        const lng = Number(typeof center.getLng === 'function' ? center.getLng() : center.lng);
        const lat = Number(typeof center.getLat === 'function' ? center.getLat() : center.lat);
        return Number.isFinite(lng) && Number.isFinite(lat) ? { lng, lat } : null;
    };
    const pickListCenter = (center, resolve) => setListCenterPicker({ center, resolve });
    const selectListCenter = (point) => {
        const lng = Number(point?.lng ?? point?.longitude);
        const lat = Number(point?.lat ?? point?.latitude);
        if (Number.isFinite(lng) && Number.isFinite(lat)) listCenterPicker?.resolve({ lng, lat });
        setListCenterPicker(null);
    };

    const handleSelectRandomPlace = (place) => {
        if (!place || !mapRef.current) return;
        clearSearchState({ reloadPlaces: false });
        setAlongRouteResults(null);
        exitUserFilter();
        // Map move events can fire before React effects synchronize these refs.
        // Random discovery opens a detail popup without filtering nearby markers.
        searchResultsRef.current = null;
        alongRouteResultsRef.current = null;
        markerQueryModeRef.current = 'nearby';
        armSkipAutoSearch();
        handleSelectAlongRoutePlace(place);
        loadPlacesRef.current?.();
    };

    // onCreated：地点已建好（表单用它删除本机草稿），之后刷新地图失败也不影响
    // 返回 { ok, message }：iOS 原生表单据此显示结果；silent 时失败不弹网页提示（原生表单自己显示）
    // 网络卡顿时连点提交、原生表单重复回调：同一时间只发一个请求，重复调用拿到同一个结果
    const submitPlace = (payload, options) => {
        if (placeSubmitRef.current) return placeSubmitRef.current;
        setPlaceSubmitting(true);
        const run = submitPlaceOnce(payload, options).finally(() => {
            placeSubmitRef.current = null;
            setPlaceSubmitting(false);
        });
        placeSubmitRef.current = run;
        return run;
    };
    // announceTags：iOS 原生表单提交时把后端返回的标签结果（待审、只作搜索词、屏蔽）提示出来；网页表单选词时已提示过
    // 自己的地点刚进入 AI 初筛（新增，或修改了被拦下的地点）：几秒后重新读一次自己的账户和地点，
    // 被拦下时头像小红点和卡片上的原因及时出现，不用刷新页面（backend placeModeration.md）
    const moderationFollowUpRef = useRef([]);
    const refreshOwnModeration = async (placeId) => {
        if (!token) return;
        try {
            const user = await Api.fetchCurrentUser(backendUrl, token);
            if (user) {
                setCurrentUser(user);
                if (typeof setAuthUser === 'function') setAuthUser(user);
            }
        } catch (_) { /* 下次打开再读 */ }
        if (placeId != null) await refreshPlace(placeId);
        refreshOverlay();
        refreshUserFilterRef.current?.();
    };
    const followUpModeration = (placeId) => {
        moderationFollowUpRef.current.forEach(clearTimeout);
        moderationFollowUpRef.current = [4000, 12000].map((delay) => setTimeout(() => { refreshOwnModeration(placeId); }, delay));
    };
    useEffect(() => () => moderationFollowUpRef.current.forEach(clearTimeout), []);

    const submitPlaceOnce = async (payload, { onCreated, silent = false, announceTags = false } = {}) => {
        if (!token) {
            onRequireAuth && onRequireAuth();
            return { ok: false, message: '' };
        }
        if (isBanned) {
            if (!silent) showTip(t('map:main.submitBanned'));
            return { ok: false, message: t('map:main.submitBanned') };
        }

        try {
            let created = null;
            try {
                created = await Api.postPlace(backendUrl, token, payload);
            } catch (e) {
                // 这个位置已有自己添加的同名地点：上一次提交其实成功了（只是回应丢了），按成功处理
                if (e.code !== 'duplicate_place' || !e.own) throw e;
                if (!silent) showTip(t('map:main.submitAlreadyAdded'));
            }
            onCreated && onCreated();
            const tagTip = announceTags ? tagSaveTip(created) : '';
            if (tagTip) showTip(tagTip, { duration: 6000 });
            setAddingPos(null);
            setAddingPrefill(null);
            // 重新加载数据并清除搜索结果与住民筛选（若有）
            exitUserFilter();
            searchResultsRef.current = null;
            setSearchResults(null);
            setSearching(false);
            setAiThinking(false);
            setAiRecommendations([]);
            if (created?.id != null) await refreshPlace(created.id, { ...created, marker_only: true });
            await refreshNearby();
            if (created?.moderation_status === 'checking') followUpModeration(created.id);
            setAddMode(false);
            return { ok: true };
        } catch (e) {
            console.error("提交地点失败", e);
            const message = t('map:main.submitFailed', { message: e.message || e });
            if (!silent) showTip(message);
            return { ok: false, message };
        }
    };

    // 视野调整到一组地点（搜索结果、住民的地点），避开界面遮挡；只有一个时放大到 16 级
    const fitMapToPlaces = (list) => {
        const fitBounds = boundsOfPlaces(list);
        if (!fitBounds || !mapRef.current) return;
        armSkipAutoSearch(800);
        try {
            const insets = getMapSafeInsets(containerRef.current);
            const pad = 48;
            if (fitBounds.count === 1) {
                mapRef.current.setZoomAndCenter(16, [fitBounds.minLng, fitBounds.minLat]);
            } else if (isNativeMap(mapRef.current)) {
                mapRef.current.setBounds(fitBounds, false, [insets.top + pad, insets.right + pad, insets.bottom + pad, insets.left + pad]);
            } else {
                mapRef.current.setBounds(
                    new window.AMap.Bounds([fitBounds.minLng, fitBounds.minLat], [fitBounds.maxLng, fitBounds.maxLat]),
                    false,
                    [insets.top + pad, insets.right + pad, insets.bottom + pad, insets.left + pad]
                );
            }
        } catch (e) {
            const first = list[0];
            if (first) {
                mapRef.current.setCenter([first.longitude, first.latitude]);
                mapRef.current.setZoom(15);
            }
        }
    };

    // 地区筛选（省 / 市 / 区）：选了地区后地图移到这个地区的地点范围，附近地点随之加载、只显示这个地区的
    const regionFilterKey = placeFilter.province ? [placeFilter.province, placeFilter.city || '', placeFilter.district || ''].join('|') : '';
    useEffect(() => {
        if (!regionFilterKey || !mapReady) return undefined;
        let cancelled = false;
        const [province, city, district] = regionFilterKey.split('|');
        loadPlaceRegions(backendUrl)
            .then((regions) => {
                const bounds = !cancelled && regionBounds(regions, { province, city: city || null, district: district || null });
                if (!bounds) return;
                const [minLng, minLat, maxLng, maxLat] = bounds;
                fitMapToPlaces(minLng === maxLng && minLat === maxLat
                    ? [{ longitude: minLng, latitude: minLat }]
                    : [{ longitude: minLng, latitude: minLat }, { longitude: maxLng, latitude: maxLat }]);
            })
            .catch(() => { /* 地区列表读不到时只按地区过滤，不移动地图 */ });
        return () => { cancelled = true; };
    }, [regionFilterKey, mapReady, backendUrl]);

    // 提交搜索时同时启动快速字面匹配与 AI 语义推荐；快速结果不会等待 AI。
    const searchServer = async ({ q = "", center = undefined, bounds = undefined, limit = undefined, autoFit = true } = {}) => {
        mapIntentRef.current.invalidate();
        const query = String(q || '').trim();
        if (!query) return;
        const readMapPoint = (point) => {
            const lat = Number(point?.lat ?? point?.getLat?.());
            const lng = Number(point?.lng ?? point?.getLng?.());
            return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : undefined;
        };
        const mapCenter = readMapPoint(mapRef.current?.getCenter?.());
        const effectiveCenter = center || mapCenter;
        const mapBounds = mapRef.current?.getBounds?.();
        const southWest = readMapPoint(mapBounds?.getSouthWest?.());
        const northEast = readMapPoint(mapBounds?.getNorthEast?.());
        const effectiveBounds = bounds || (southWest && northEast ? {
            minLng: southWest.lng,
            minLat: southWest.lat,
            maxLng: northEast.lng,
            maxLat: northEast.lat
        } : undefined);
        if (!mapRef.current && !effectiveCenter) {
            console.warn("searchServer: 地图尚未就绪且未传入 center，直接返回");
            return;
        }

        searchAbortControllersRef.current.forEach((controller) => controller.abort());
        exitUserFilter();
        const fastController = new AbortController();
        const aiController = new AbortController();
        searchAbortControllersRef.current = [fastController, aiController];
        const requestId = ++searchRequestIdRef.current;
        let baseData = [];
        let fastSettled = false;
        let resolvedRecommendations = [];

        const mergeRecommendations = (data, recommendations) => {
            const validRecommendations = (Array.isArray(recommendations) ? recommendations : [])
                .filter((recommendation) => recommendation?.place)
                .slice(0, 3);
            if (!validRecommendations.length) return data;
            const recommendedIds = new Set(validRecommendations.map((recommendation) => String(recommendation.place.id)));
            return [
                ...validRecommendations.map((recommendation) => recommendation.place),
                ...data.filter((place) => !recommendedIds.has(String(place.id)))
            ];
        };

        const publishResults = (data, recommendations) => {
            if (requestId !== searchRequestIdRef.current) return;
            const merged = mergeRecommendations(data, recommendations);
            // 只提交数据：标记由统一入口在 effect 中渲染，不在回调里直接重建
            searchResultsRef.current = merged;
            setSearchResults(merged);
        };

        // AI 推荐需要登录（封禁期间只读，也不发起）；游客只看快速结果。
        const aiAllowed = !!token && !isBanned;
        setSearchFailed(false);
        setSearching(true);
        setAiThinking(aiAllowed);
        setAiRecommendations([]);

        // Both network calls are created before either one is awaited.
        const fastPromise = Api.searchPlacesFast(backendUrl, {
            q: query,
            center: effectiveCenter,
            limit,
            signal: fastController.signal,
            token
        });
        const aiPromise = aiAllowed ? Api.searchPlacesAi(backendUrl, {
            q: query,
            limit: 5,
            center: effectiveCenter,
            bounds: effectiveBounds,
            // 地图筛选（含默认排除的连锁店）只作用在 AI 推荐上：后端只从符合的店里挑
            filter: placeFilter,
            signal: aiController.signal,
            token
        }) : null;

        aiPromise
            ?.then((result) => {
                if (requestId !== searchRequestIdRef.current) return;
                // AI 从原话里读出的筛选（标签 / 人均）已由后端与地图筛选一起套用在推荐上；这里只带上前者，好在推荐上方说明，地图筛选不变
                resolvedRecommendations = normalizeAiRecommendations(result);
                setAiRecommendations(resolvedRecommendations);
                if (fastSettled && resolvedRecommendations.length) publishResults(baseData, resolvedRecommendations);
            })
            .catch((error) => {
                if (error?.name !== 'AbortError' && requestId === searchRequestIdRef.current) {
                    console.warn('AI search unavailable; keeping fast results:', error.message || error);
                }
            })
            .finally(() => {
                if (requestId === searchRequestIdRef.current) setAiThinking(false);
            });

        try {
            const markedData = await fastPromise;
            if (requestId !== searchRequestIdRef.current) return;
            const markedResults = (Array.isArray(markedData) ? markedData : []).map((place) => {
                const distanceKm = place.distance_km == null ? Number.NaN : Number(place.distance_km);
                return Number.isFinite(distanceKm) ? { ...place, dist: distanceKm * 1000 } : place;
            });

            baseData = markedResults;
            fastSettled = true;

            publishResults(baseData, resolvedRecommendations);
            // 若匹配成功，调整视野到所有匹配 marker
            if (autoFit) fitMapToPlaces(baseData.filter((place) => place.isMarked !== false || place.showOnMap === true));
        } catch (e) {
            if (e?.name === 'AbortError' || requestId !== searchRequestIdRef.current) return;
            console.error("searchServer error", e);
            // 失败不是空结果：标记回到附近地点，AI 推荐（若稍后返回）照常显示
            fastSettled = true;
            setSearchFailed(true);
            if (resolvedRecommendations.length) publishResults([], resolvedRecommendations);
            else {
                searchResultsRef.current = null;
                setSearchResults(null);
            }
        } finally {
            if (requestId === searchRequestIdRef.current) setSearching(false);
        }
    };
    searchServerRef.current = searchServer;

    const searchAllMarkers = async () => {
        // 兼容旧名：直接调用后端搜全局（不传 center）
        await searchServer({ q: searchTerm });
    };

    const clearSearch = async () => {
        await clearSearchState({ resetTerm: true, closeSearchUi: false });
    };

    const handleSelectSuggestion = (item) => {
        exitUserFilter();
        setSearchFailed(false);
        setSearchResults([item?.isMarked === false ? { ...item, showOnMap: true } : item]);
    };

    const readyUserFilter = (data, fallbackUser) => {
        const list = Array.isArray(data?.places) ? data.places : [];
        return {
            user: { id: data?.user?.id ?? fallbackUser.id, name: data?.user?.username || fallbackUser.name },
            status: 'ready',
            places: list,
            total: Number(data?.total) || list.length,
            relation: data?.relation || null
        };
    };

    // 看的是自己的地点时，顺便更新头像上“有需要处理的地点”的小红点（列表不全时以 /users/me 为准）
    const syncRejectedCount = (filter) => {
        if (!filter?.relation?.self || filter.total > filter.places.length) return;
        const count = filter.places.filter(placeNeedsAttention).length;
        const rejected = filter.places.filter((place) => place.moderation_status === 'rejected').length;
        setCurrentUser((user) => (user && (user.attention_place_count !== count || user.rejected_place_count !== rejected)
            ? { ...user, attention_place_count: count, rejected_place_count: rejected } : user));
    };

    // 按住民筛选：退出搜索与沿途、收起卡片，读取这位住民创建的地点后视野调整到全部地点
    const openUserPlaces = async (user) => {
        mapIntentRef.current.invalidate();
        if (!user?.id) return;
        const requestId = ++userFilterRequestRef.current;
        clearSearchState({ reloadPlaces: false });
        searchResultsRef.current = null;
        alongRouteResultsRef.current = null;
        setAlongRouteResults(null);
        closePopup();
        commitUserFilter({ user: { id: user.id, name: user.name }, status: 'loading', places: null, total: 0, relation: null });
        try {
            const data = await Api.fetchUserPlaces(backendUrl, user.id, { token });
            if (requestId !== userFilterRequestRef.current) return;
            const next = readyUserFilter(data, user);
            commitUserFilter(next);
            syncRejectedCount(next);
            fitMapToPlaces(next.places);
        } catch (e) {
            if (requestId !== userFilterRequestRef.current) return;
            commitUserFilter({ user: { id: user.id, name: user.name }, status: 'error', places: null, total: 0, relation: null, error: e.message || String(e) });
        }
    };

    // 退出按住民筛选。reload：回到附近地点（搜索、沿途等接管标记时由它们自己加载）
    const exitUserFilter = ({ reload = false } = {}) => {
        mapIntentRef.current.invalidate();
        userFilterRequestRef.current += 1;
        if (!userFilterRef.current) return;
        commitUserFilter(null);
        if (reload) loadPlacesRef.current?.();
    };

    // 筛选中修改 / 删除了地点、登录身份变化：静默重新读取（不移动视野、不收起卡片），失败时保留原列表
    const refreshUserFilter = async () => {
        const current = userFilterRef.current;
        if (!current || current.status !== 'ready') return;
        const requestId = ++userFilterRequestRef.current;
        try {
            const data = await Api.fetchUserPlaces(backendUrl, current.user.id, { token });
            if (requestId !== userFilterRequestRef.current) return;
            const next = readyUserFilter(data, current.user);
            commitUserFilter(next);
            syncRejectedCount(next);
        } catch (e) {
            console.warn('刷新住民的地点失败', e);
        }
    };
    refreshUserFilterRef.current = refreshUserFilter;

    // 屏蔽 / 解除屏蔽筛选中的住民（住民地点列表的操作，网页与 iOS 原生共用）。屏蔽前确认，成功后列表改为“已屏蔽”，
    // 再打开预填的举报表单；附近地点缓存作废，退出筛选后重新读取，TA 的地点不再出现
    const setUserPlacesBlocked = async (blocked) => {
        const current = userFilterRef.current;
        if (!current || !token) return;
        const { id, name } = current.user;
        if (blocked && !(await confirm(t('map:userPlaces.blockConfirm', { name }), { destructive: true, confirmLabel: t('common:action.block') }))) return;
        try {
            await Api.setUserBlocked(backendUrl, token, id, blocked);
        } catch (e) {
            showTip(t('map:userPlaces.blockFailed', { message: e.message || e }));
            return;
        }
        await refreshOverlay();
        showTip(blocked ? t('map:userPlaces.blocked', { name }) : t('map:userPlaces.unblocked', { name }));
        if (String(userFilterRef.current?.user.id) === String(id)) await refreshUserFilter();
        if (blocked) onOpenFeedback?.(userReportPrefill({ username: name, id }));
    };

    // 公开日记链接 ?diary=<公开 ID>&stop=<站点>：未登录也可阅读。这里读取后移除，日记页打开期间会重新写入地址
    // （PublicJourneyView），刷新、收藏或转发当前地址都能回到这篇；QQ 等在末尾追加的参数用 shareParamValue 去掉
    const [initialDiary, setInitialDiary] = useState(null);
    useEffect(() => {
        const params = getQueryParams();
        const publicId = shareParamValue(params.get('diary'));
        if (!publicId || !/^[A-Za-z0-9_-]{8,64}$/.test(publicId)) return;
        const stop = shareParamValue(params.get('stop'));
        removeQueryParams(['diary', 'stop']);
        setInitialDiary({ publicId, stopId: stop && /^[A-Za-z0-9_-]{1,80}$/.test(stop) ? stop : null });
    }, [routeSearch]);

    // 列表、收藏与日记中的地点：读取后居中并打开地点卡片
    const focusPlaceById = async (placeId) => {
        cancelClusterZoom();
        const intent = mapIntentRef.current.capture(), map = mapRef.current;
        try {
            const res = await Api.fetchPlace(backendUrl, placeId, { token });
            if (!mapIntentRef.current.isCurrent(intent,{data:false})) return false;
            if (!res.ok) { showTip(t('map:main.markerMissing')); return false; }
            const place = await res.json();
            if (!mapIntentRef.current.isCurrent(intent,{data:false})) return false;
            if (mapRef.current && place.longitude != null && place.latitude != null) {
                // 卡片下一帧会测量锚点并自动避让：先完成定位，避免按旧视口平移并打断定位动画。
                // 至少 17 级；附近店多、17 级时仍被收进聚合的，放大到它单独显示
                const zoom = await placeRevealZoom(place,17,intent);
                if (zoom === null || !mapIntentRef.current.isCurrent(intent)) return false;
                map.setZoomAndCenter(zoom, [place.longitude, place.latitude], true);
            }
            showPopup(place);
            return true;
        } catch (e) {
            if (!mapIntentRef.current.isCurrent(intent,{data:false})) return false;
            showTip(t('map:main.markerLoadFailed'));
            return false;
        }
    };
    // 公开日记保存时新建了标记：让附近地点缓存过期并重新加载
    useEffect(() => {
        const onChanged = () => refreshNearbyRef.current && refreshNearbyRef.current();
        window.addEventListener('journey:places-changed', onChanged);
        return () => window.removeEventListener('journey:places-changed', onChanged);
    }, []);

    // 分享链接（/p/:id 归一化为 ?place=）：定位后自动打开地点卡片，网页与 iOS 共用。
    useEffect(() => {
        if (!mapReady || !backendUrl) return;
        const params = getQueryParams();
        const placeId = shareParamValue(params.get('place'));
        if (!placeId || !/^\d+$/.test(placeId)) return;

        const isNavShare = shareParamValue(params.get('nav')) === 'amap';
        // 一次性参数：处理后从地址中移除，避免返回或刷新时重复跳转。
        // 同时丢掉 venue：分享链接比展会入口更具体，且本 effect 先于 venue effect 执行，
        // 在这里删掉它、对方读到时就不存在了（否则两边都会处理）。
        removeQueryParams(['place', 'nav', 'venue']);

        let cancelled = false;
        (async () => {
            try {
                const res = await Api.fetchPlace(backendUrl, placeId, { token });
                if (!res.ok || cancelled) return;
                const place = await res.json();
                if (!place || place.longitude == null || place.latitude == null || cancelled || !mapRef.current) return;
                const lng = Number(place.longitude), lat = Number(place.latitude);
                if (!isMappableCoordinate(lng, lat)) return;

                if (isNavShare) {
                    // 高德导航分享：App 内直接唤起高德地图（未安装时打开网页版），网页跳转到高德导航网页
                    const name = (place.name || t('map:main.destination')).trim();
                    const amap = amapNavigationLink({ longitude: place.longitude, latitude: place.latitude, name }, getPlatform());
                    openExternal(amap.url, { sameWindow: true, fallbackUrl: amap.fallbackUrl });
                    return;
                }

                exitUserFilter();
                setAlongRouteResults(null);
                alongRouteResultsRef.current = null;
                setSearchTerm(place.name || '');
                setSearchResults([place]);
                setSearchResetKey((v) => v + 1); // 通知 MapUI 关闭搜索建议面板，呈现"已提交"状态
                armSkipAutoSearch(800);
                // 先完成定位，再让卡片测量和避让，避免平移动画覆盖分享目标。
                mapRef.current.setZoomAndCenter(16, [lng, lat], true);
                showPopup(place);
            } catch (e) {
                console.warn('加载分享地点失败', e);
            }
        })();

        return () => { cancelled = true; };
    }, [mapReady, backendUrl, routeSearch]);

    // 展会入口跳转（?venue=<key>，来自 denpawave Micro）：场馆已落点时定位过去，否则提示还没标记。
    // 与 ?place= 分开处理：那是有地点 id、要开店卡；这里只有坐标，和展会面板点地址一样插展会图钉、
    // 卡片只有导航（showExhibitionVenue），不发起任何搜索。接口不回场馆名，图钉用通用名称。
    useEffect(() => {
        if (!mapReady || !backendUrl) return;
        const params = getQueryParams();
        // ?place= 优先：分享链接比展会入口更具体（正常情况下上面那个 effect 已经删掉了 venue，
        // 这里保留一次判断，避免依赖 effect 执行顺序）
        if (shareParamValue(params.get('place'))) {
            removeQueryParams(['venue']);
            return;
        }
        const venueKey = shareParamValue(params.get('venue'));
        if (!venueKey) return;
        // 一次性参数：处理后从地址中移除，避免返回或刷新时重复跳转
        removeQueryParams(['venue']);

        let cancelled = false;
        (async () => {
            try {
                const res = await fetch(`${backendUrl}/venues/${encodeURIComponent(venueKey)}`, { cache: 'no-store' });
                if (cancelled) return;
                if (!res.ok) {
                    // 400 是 key 格式不对：对住民等同于「还没标记」，不是稍后能好的故障
                    showTip(res.status === 400 ? t('map:venues.notPlaced') : t('map:venues.unavailable'));
                    return;
                }
                const venue = await res.json();
                if (cancelled) return;
                const lng = Number(venue?.longitude), lat = Number(venue?.latitude);
                // 未落点（pending / ignored / unknown）或坐标不可显示：只提示，绝不按场馆名搜索
                if (venue?.status !== 'placed' || !isMappableCoordinate(lng, lat) || !mapRef.current) {
                    showTip(t('map:venues.notPlaced'));
                    return;
                }
                exitUserFilter();
                setAlongRouteResults(null);
                alongRouteResultsRef.current = null;
                armSkipAutoSearch(800);
                // 从 15 级起（看得到展馆周边；首次打开的默认视野是最大缩放，不能沿用），图钉被聚合时再放大到单独显示
                showExhibitionVenue({ key: `venue-${venueKey}@${lat},${lng}`, lat, lng, label: t('map:venues.pinLabel') }, { baseZoom: 15 });
            } catch (e) {
                console.warn('加载场馆位置失败', e);
                if (!cancelled) showTip(t('map:venues.unavailable'));
            }
        })();

        return () => { cancelled = true; };
    }, [mapReady, backendUrl, routeSearch]);

    const handleToggleAddMode = () => {
        if (!mapReady || authPending) return;
        if (!canWrite) {
            if (isBanned) {
                showTip(t('map:main.addBanned'));
                return;
            }
            onRequireAuth && onRequireAuth();
            return;
        }
        setAddMode((v) => {
            const next = !v;
            if (next) clearSearchState();
            return next;
        });
    };

    const handleCreateAtCenter = () => {
        if (!mapRef.current) return;
        clearSearchState();
        const center = mapRef.current.getCenter();
        const lng = center.lng || (center.lnglat && center.lnglat.lng) || center.getLng && center.getLng();
        const lat = center.lat || (center.lnglat && center.lnglat.lat) || center.getLat && center.getLat();
        setAddingPos([lng, lat]);
    };

    const closePopup = () => {
        selectedPlaceRef.current = null;
        setSelectedPlace(null);
        setManageOpen(false);
        setManageMessage("");
    };

    // 定位结果上报给后端（QQ Bot 的 !随机 以它为中心）；登录状态晚于定位就绪时在登录后补报，失败不影响定位本身
    const locationReporterRef = useRef(null);
    if (!locationReporterRef.current) locationReporterRef.current = createLocationReporter(Api.reportUserLocation);
    useEffect(() => {
        locationReporterRef.current.setAuth({ isAuthenticated, token, backendUrl });
    }, [isAuthenticated, token, backendUrl]);

    // 移到位置并放大到至少 LOCATE_ME_MIN_ZOOM（已经更大就不缩小）：自动定位、定位开关的第一个位置、回到我的位置共用
    const zoomToLocation = (map, position) => {
        const currentZoomRaw = Number(map.getZoom());
        const nextZoom = Number.isFinite(currentZoomRaw)
            ? Math.max(currentZoomRaw, MapUtils.LOCATE_ME_MIN_ZOOM)
            : MapUtils.LOCATE_ME_MIN_ZOOM;
        if (typeof map.setZoomAndCenter === "function") {
            map.setZoomAndCenter(nextZoom, [position.lng, position.lat]);
        } else {
            map.setCenter([position.lng, position.lat]);
            map.setZoom(nextZoom);
        }
    };

    // 列表模式的默认中心：移动 50 米以上才更新
    const lastCenterFixRef = useRef(null);
    // 定位到的位置：移动蓝点、上报最近位置（locationReport 自己节流）、更新列表中心。自动定位与定位开关共用
    const showLocatedPosition = (position) => {
        ensureUserLocationMarker([position.lng, position.lat]);
        locationReporterRef.current.located(position);
        const last = lastCenterFixRef.current;
        if (last && distanceMeters(last, position) < LOCATED_CENTER_MOVE_M) return;
        lastCenterFixRef.current = { lat: position.lat, lng: position.lng };
        setLocatedCenter({ lat: position.lat, lng: position.lng });
    };

    // App 启动后的自动定位：只定位一次（逐步变准后停止），定位开关仍是「关」。失败不弹提示（拒绝授权也不打扰）；
    // 等待期间用户已经拖动地图或打开了地点卡片时，只放置位置标记、不再移动地图
    const autoLocate = async () => {
        const map = mapRef.current;
        if (!mapReady || !map || !isLocationAvailable()) return;
        locateAbortRef.current?.abort();
        const controller = new AbortController();
        locateAbortRef.current = controller;
        const startCenter = map.getCenter?.();

        // 之后更准的位置：移动蓝点并补报；地图已移到首个位置、之后用户没拖动也没打开地点卡片时跟着平移（不改缩放）
        let follow = false;
        const stopFollowing = () => { follow = false; };
        map.on?.("dragstart", stopFollowing);
        controller.signal.addEventListener("abort", () => map.off?.("dragstart", stopFollowing), { once: true });
        const onUpdate = (next) => {
            if (controller.signal.aborted || mapRef.current !== map) return;
            showLocatedPosition(next);
            if (!follow || selectedPlaceRef.current) return;
            if (typeof map.panTo === "function") map.panTo([next.lng, next.lat]);
            else map.setCenter([next.lng, next.lat]);
        };

        try {
            // 统一返回 GCJ-02：Android 为高德定位 SDK（境外才本地转换），iOS 为系统定位 + 本地转换（只转换一次）。
            // Android 启动时只用已授予的定位权限、不弹授权（应用市场合规：进入应用时不申请权限，拒绝后重启不再弹窗）；
            // 没有权限时由用户点定位按钮再申请，申请时顶部显示用途说明（LocationPermissionNotice）
            const position = await getCurrentLocation({ map, onUpdate, signal: controller.signal, prompt: getPlatform() !== "android" });
            if (controller.signal.aborted || mapRef.current !== map) return;
            showLocatedPosition(position);
            const center = map.getCenter?.();
            const moved = startCenter && center
                && (Math.abs(center.getLng() - startCenter.getLng()) > 1e-6 || Math.abs(center.getLat() - startCenter.getLat()) > 1e-6);
            if (moved || selectedPlaceRef.current) return;
            zoomToLocation(map, position);
            follow = true;
        } catch (error) {
            if (!controller.signal.aborted) console.warn("启动时自动定位失败", error);
        }
    };

    // App（安卓 / iOS）进入后自动定位一次，每次启动只做一次：iOS 首次会弹出系统授权；
    // Android 只在已授予定位权限时定位，没有权限时不弹窗
    useEffect(() => {
        if (!mapReady || autoLocateAttempted || !isNativePlatform()) return;
        autoLocateAttempted = true;
        autoLocate();
    }, [mapReady]);

    // ---- 定位开关（locationTracking.js）：关 → 获取中 → 开（跟随 / 不跟随）→ 关 ----
    const [locateState, setLocateState] = useState({ mode: LOCATE_MODE.OFF, following: false });
    // 定位开关本次拿到的最新位置（回到我的位置、判断蓝点是否离开中心用）
    const trackedFixRef = useRef(null);
    // 最新的手机朝向（网页蓝点用；iOS 原生底图自己读指南针）
    const headingRef = useRef(null);
    const trackingHandlersRef = useRef({});
    const trackingRef = useRef(null);
    if (!trackingRef.current) {
        trackingRef.current = createLocationTracking({
            track: (options) => trackLocation({ ...options, map: mapRef.current }),
            compass: ({ permission, onHeading }) => (isNativeMap(mapRef.current) ? null : startCompass({ permission, onHeading })),
            onState: (state) => setLocateState(state),
            onFix: (position, info) => trackingHandlersRef.current.fix?.(position, info),
            onHeading: (value) => trackingHandlersRef.current.heading?.(value),
            onError: (error) => trackingHandlersRef.current.error?.(error),
            active: false
        });
    }

    // 网页蓝点的光束：高德地图被双指旋转时加上地图的旋转角
    const applyLocationHeading = () => {
        const dot = userLocationDotRef.current;
        if (!dot) return;
        const rotation = Number(mapRef.current?.getRotation?.());
        dot.setHeading(headingRef.current, Number.isFinite(rotation) ? rotation : 0);
    };

    trackingHandlersRef.current = {
        // 第一个位置移图并放大；之后跟随时平移（不改缩放）。打开着地点卡片时不动地图
        fix: (position, { first }) => {
            const map = mapRef.current;
            if (!map) return;
            trackedFixRef.current = position;
            showLocatedPosition(position);
            const tracking = trackingRef.current;
            if (!tracking.following || selectedPlaceRef.current) return;
            if (first) zoomToLocation(map, position);
            else if (typeof map.panTo === "function") map.panTo([position.lng, position.lat]);
            else map.setCenter([position.lng, position.lat]);
        },
        heading: (value) => {
            headingRef.current = value;
            applyLocationHeading();
        },
        // 获取中失败、权限被收回、系统定位被关：开关已回到「关」，提示原因；蓝点留在最后的位置
        error: (error) => {
            const message = describeLocationError(error);
            setLocationError(message);
            console.error("定位失败", error);
            showTip(message);
        }
    };

    // 切到后台、地图页被其他页面盖住时暂停定位与指南针，回来后继续（开关状态不变）
    const [appActive, setAppActive] = useState(() => isAppActive());
    useEffect(() => onAppStateChange(({ active }) => setAppActive(active)), []);
    const trackingVisible = appActive && (mapPageActive || mapPreviewActive) && !pickerMode;
    useEffect(() => {
        trackingRef.current.setActive(trackingVisible);
    }, [trackingVisible]);

    // 「开」时蓝点画朝向光束：网页蓝点按 headingRef；原生蓝点由原生读指南针，
    // 原生底图在其他页面下面时仍在，所以页面盖住时也关掉原生指南针
    useEffect(() => {
        const on = locateState.mode === LOCATE_MODE.ON;
        userLocationDotRef.current?.setTracking(on);
        const marker = userLocationMarkerRef.current;
        if (marker instanceof NativeMarkerOverlay) marker.setOptions({ heading: on && trackingVisible });
    }, [locateState.mode, trackingVisible]);

    // 跟随：开始拖动即不再跟随；相机停下后蓝点离开中心（双指缩放、搜索跳转、卡片移图）也不再跟随
    useEffect(() => {
        const map = mapRef.current;
        if (!mapReady || typeof map?.on !== "function") return undefined;
        const onDragStart = () => trackingRef.current.setFollowing(false);
        const onMoveEnd = () => {
            const tracking = trackingRef.current;
            const fix = trackedFixRef.current;
            if (tracking.mode !== LOCATE_MODE.ON || !tracking.following || !fix) return;
            if (dotFarFromCenter(map, [fix.lng, fix.lat])) tracking.setFollowing(false);
        };
        const onRotate = () => applyLocationHeading();
        map.on("dragstart", onDragStart);
        map.on("moveend", onMoveEnd);
        map.on("rotatechange", onRotate);
        return () => {
            map.off?.("dragstart", onDragStart);
            map.off?.("moveend", onMoveEnd);
            map.off?.("rotatechange", onRotate);
        };
    }, [mapReady]);

    // 打开地点卡片即不再跟随，关掉卡片后地图不会被拉回蓝点
    useEffect(() => {
        if (selectedPlace) trackingRef.current.setFollowing(false);
    }, [selectedPlace]);

    // 定位按钮：关 → 开始（获取中）；获取中 → 取消；开且跟随 → 关；开但地图已被拖走 → 回到蓝点并恢复跟随
    const handleLocateButton = () => {
        const map = mapRef.current;
        if (!mapReady || !map) return;
        const tracking = trackingRef.current;
        if (tracking.mode === LOCATE_MODE.OFF) {
            if (!isLocationAvailable()) {
                const message = t('common:error.geolocationInsecure');
                setLocationError(message);
                showTip(message);
                return;
            }
            // iOS Safari 的「动作与方向」授权必须在点按的同步调用栈里请求，放在一切 await 之前
            const compassPermission = isNativeMap(map) ? null : requestCompassPermission();
            // 启动时的自动定位还没结束：交给持续定位
            locateAbortRef.current?.abort();
            trackedFixRef.current = null;
            setLocationError("");
            tracking.start({ compassPermission });
            return;
        }
        const fix = trackedFixRef.current;
        if (tracking.mode === LOCATE_MODE.ON && !tracking.following && fix) {
            zoomToLocation(map, fix);
            tracking.setFollowing(true);
            return;
        }
        tracking.stop();
    };

    const openCreateFromPoi = () => {
        if (!selectedPlace) return;
        if (!token) {
            onRequireAuth && onRequireAuth();
            return;
        }
        if (isBanned) {
            showTip(t('map:main.submitBanned'));
            return;
        }
        clearSearchState();
        closePopup();
        setAddingPos([selectedPlace.longitude, selectedPlace.latitude]);
        // 地址单独提交到 address 字段，描述留给用户自己写
        setAddingPrefill({
            name: selectedPlace.name || "",
            category: selectedPlace.amapCategory || "",
            address: String(selectedPlace.address || "").trim().slice(0, 250)
        });
    };

    // 打开管理面板（依据当前用户权限选择直接编辑或提交申请）
    const openManagePanel = async () => {
        if (!selectedPlace) return;
        if (!token) {
            onRequireAuth && onRequireAuth();
            return;
        }
        if (isBanned) {
            showTip(t('map:main.manageBanned'));
            return;
        }
        clearSearchState();
        if (!currentUser && !fetchingUser) {
            try {
                setFetchingUser(true);
                const user = await Api.fetchCurrentUser(backendUrl, token);
                if (user) setCurrentUser(user);
            } catch (e) {
                console.warn("获取当前用户失败", e);
            } finally {
                setFetchingUser(false);
            }
        }
        // 快照里的地点没有描述和图片：补全前不能打开编辑（否则保存会把它们清空）
        const [place, context] = await Promise.all([
            ensurePlaceDetail(selectedPlace),
            Api.fetchPlaceEditContext(backendUrl, token, selectedPlace.id).catch(() => null) /* The server validates again on save. */
        ]);
        if (!place) return;
        if (place.marker_only === true) { showTip(t('map:main.markerLoadFailed')); return; }
        const mine = context?.mine ?? null;
        if(String(selectedPlaceRef.current?.id)!==String(place.id))return;
        const draft = {
            name: place.name || "",
            category: place.category || "",
            description: place.description || "",
            per_person_cost: place.per_person_cost != null ? place.per_person_cost : null,
            longitude: place.longitude,
            latitude: place.latitude,
            exterior_images: MapUtils.parseImageList(place.exterior_images),
            menu_images: MapUtils.parseImageList(place.menu_images),
            has_rating:!!mine,rating:null,no_experience:false
        };
        manageOriginal.current = {
            ...draft, exterior_images: [...draft.exterior_images], menu_images: [...draft.menu_images]
        };
        setManageEdit(draft);
        setManageMessage("");
        setManagePositionOpen(false);
        setManageOpen(true);
    };

    // 选点只更新编辑草稿；保存或提交申请时才沿用原有权限流程写入。
    const selectManagePosition = (point) => {
        const longitude = Number(point.lng ?? point.longitude);
        const latitude = Number(point.lat ?? point.latitude);
        if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return;
        setManageEdit(edit => ({ ...edit, longitude, latitude }));
        setManagePositionOpen(false);
    };

    // 判断当前用户是否可直接管理
    const canDirectManage = () => {
        if (!selectedPlace || !currentUser) return false;
        const isCreator = String(selectedPlace.creator_id) === String(currentUser.id);
        const isAdmin = !!(currentUser && currentUser.admin_level);
        return isCreator || isAdmin;
    };

    // 直接删除。confirmed：已在 iOS 原生表单里确认过；返回 { ok, message }
    const handleDirectDelete = async ({ confirmed = false } = {}) => {
        if (!selectedPlace) return { ok: false, message: '' };
        if (!token) { onRequireAuth && onRequireAuth(); return { ok: false, message: '' }; }
        if (isBanned) { showTip(t('map:main.deleteBanned')); return { ok: false, message: t('map:main.deleteBanned') }; }
        if (confirmed !== true && !(await confirm(t('map:main.confirmDelete'), { destructive: true, confirmLabel: t('common:action.delete') }))) return { ok: false, message: '' };
        setManageSubmitting(true);
        try {
            await Api.deletePlace(backendUrl, token, selectedPlace.id);
            setManageMessage(t('common:status.deleted'));
            setManageOpen(false);
            markerStoreRef.current.remove(selectedPlace);
            placeDetailsRef.current.forget(selectedPlace.id);
            publishNearbyFromCache();
            closePopup();
            await refreshNearby();
            refreshUserFilter();
            return { ok: true };
        } catch (e) {
            console.error("删除失败", e);
            const message = t('common:error.deleteFailedWithMessage', { message: e.message || e });
            setManageMessage(message);
            return { ok: false, message };
        } finally {
            setManageSubmitting(false);
        }
    };

    // 改了描述时，描述至少 PLACE_DESCRIPTION_MIN_LENGTH 个字（没改的老描述不拦）；不合格返回提示文字
    const rejectShortDescription = (edit) => {
        const payload = buildManagePayload(edit, manageOriginal.current);
        if (payload.description === undefined || !placeDescriptionTooShort(payload.description)) return null;
        const message = t('map:addForm.descriptionTooShort', { min: PLACE_DESCRIPTION_MIN_LENGTH });
        setManageMessage(message);
        showTip(message);
        return { ok: false, message };
    };

    // 直接更新。edit 缺省为网页表单的草稿（iOS 原生表单传入自己的内容）；返回 { ok, message }
    const updatePlaceWith = async (edit = manageEdit, { announceTags = false } = {}) => {
        if (!selectedPlace) return { ok: false, message: '' };
        if (!token) { onRequireAuth && onRequireAuth(); return { ok: false, message: '' }; }
        if (isBanned) { showTip(t('map:main.updateBanned')); return { ok: false, message: t('map:main.updateBanned') }; }
        const shortDescription = rejectShortDescription(edit);
        if (shortDescription) return shortDescription;
        setManageSubmitting(true);
        try {
            const payload = buildManagePayload(edit, manageOriginal.current);
            Object.assign(payload,edit.no_experience?{no_experience:true}:Number.isInteger(edit.rating)?{rating:edit.rating}:{});
            const result = await Api.putPlace(backendUrl, token, selectedPlace.id, payload);
            // 改出了明显不合规的内容：这次修改转成修改申请等管理员审核，地点保持原样（backend placeModeration.md）
            if (result && result.pending_review) {
                setManageOpen(false);
                showTip(t('map:main.editPendingReview'));
                return { ok: true };
            }
            setManageMessage(t('map:main.updated'));
            const tagTip = announceTags ? tagSaveTip(result) : '';
            // 改的是自己还没公开的地点：重新进入 AI 初筛，或转人工复核（旧申请都已撤回）
            const wasHidden = ['pending', 'rejected'].includes(selectedPlace.moderation_status);
            const moderationTip = result?.moderation_status === 'checking' && wasHidden ? t('map:main.editRechecking')
                : (result?.moderation_status === 'pending' && wasHidden ? t('map:main.editManualReview') : '');
            if (tagTip) showTip(tagTip, { duration: 6000 });
            else if (moderationTip) showTip(moderationTip);
            setManageOpen(false);
            const updatedId = selectedPlace.id;
            closePopup();
            await refreshPlace(updatedId);
            await refreshNearby();
            refreshUserFilter();
            if (result?.moderation_status === 'checking') followUpModeration(updatedId);
            else if (wasHidden) refreshOwnModeration(null);
            return { ok: true };
        } catch (e) {
            console.error("更新失败", e);
            const message = t('map:main.updateFailed', { message: e.message || e });
            setManageMessage(message);
            return { ok: false, message };
        } finally {
            setManageSubmitting(false);
        }
    };
    const handleDirectUpdate = () => updatePlaceWith();

    // 提交修改申请 -> 提交到管理员后台由管理员审核
    const requestModifyWith = async (edit = manageEdit) => {
        if (!selectedPlace) return { ok: false, message: '' };
        if (!token) { onRequireAuth && onRequireAuth(); return { ok: false, message: '' }; }
        if (isBanned) { showTip(t('map:main.requestBanned')); return { ok: false, message: t('map:main.requestBanned') }; }
        const shortDescription = rejectShortDescription(edit);
        if (shortDescription) return shortDescription;
        setManageSubmitting(true);
        try {
            const payload = {
                place_id: selectedPlace.id,
                proposed: buildManagePayload(edit, manageOriginal.current),
                ...(edit.no_experience?{no_experience:true}:Number.isInteger(edit.rating)?{rating:edit.rating}:{}),
                note: t('map:main.requestNote')
            };
            await Api.postPlaceRequest(backendUrl, token, payload);
            feedback.record('correction', 'map', selectedPlace.id, { reason: 'other' });
            setManageMessage(t('map:main.requestSubmitted'));
            setManageOpen(false);
            showTip(t('map:main.requestSubmitted'));
            return { ok: true };
        } catch (e) {
            console.error("提交申请失败", e);
            const message = t('map:main.requestFailed', { message: e.message || e });
            setManageMessage(message);
            return { ok: false, message };
        } finally {
            setManageSubmitting(false);
        }
    };
    const handleSubmitModifyRequest = () => requestModifyWith();

    const openCommentPanel = async () => {
        if (!selectedPlace || !isAdmin || !token) return;
        setCommentMessage("");
        clearSearchState();
        setCommentOpen(true);
        await fetchComments();
    };

    const closeCommentPanel = () => {
        commentRequestRef.current += 1;
        setCommentOpen(false);
        setCommentsList([]);
        setCommentMessage("");
        setCommentsLoading(false);
    };

    const fetchComments = async () => {
        if (!selectedPlace || !isAdmin || !token) return;
        const requestId = ++commentRequestRef.current;
        setCommentsLoading(true);
        setCommentMessage("");
        try {
            const res = await fetch(`${backendUrl}/comments/place/${selectedPlace.id}?kind=edit`, {
                headers: { Authorization: `Bearer ${token}` }
            });
            if (!res.ok) throw new Error(`fetch comments failed ${res.status}`);
            const data = await res.json();
            if (requestId === commentRequestRef.current) setCommentsList(data || []);
        } catch (e) {
            console.error('fetchComments error', e);
            if (requestId === commentRequestRef.current) setCommentMessage(t('map:main.commentsLoadFailed'));
        } finally {
            if (requestId === commentRequestRef.current) setCommentsLoading(false);
        }
    };

    const amapFailed = !mapReady && amapState.status === 'error';

    return (
        <>
            {amapFailed && (
                <div role="alert" style={{
                    position: 'absolute', inset: 0, zIndex: 1500, display: 'flex', alignItems: 'center', justifyContent: 'center',
                    padding: 24, boxSizing: 'border-box', background: 'var(--color-bg-base)', color: 'var(--color-text-primary)'
                }}>
                    <div style={{ maxWidth: 360, textAlign: 'center', display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'center' }}>
                        <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 40, color: 'var(--color-text-secondary)' }}>map</span>
                        <div style={{ fontSize: 16, fontWeight: 600 }}>{t('map:main.loadFailed')}</div>
                        <div style={{ fontSize: 15, color: 'var(--color-text-secondary)' }}>{describeAmapError(amapState.error)}</div>
                        <Button onClick={() => retryAmap().catch(() => { })}>{t('map:main.reload')}</Button>
                    </div>
                </div>
            )}
            <MapUI
                feedback={feedback}
                places={places}
                mapRef={mapRef}
                userLocationMarkerRef={userLocationMarkerRef}
                backendUrl={backendUrl}
                token={token}
                containerRef={containerRef}
                searchTerm={searchTerm}
                setSearchTerm={handleSearchTermChange}
                clearSearch={clearSearch}
                searchResetKey={searchResetKey}
                searchServer={searchServer}
                searchResults={searchResults}
                searchFailed={searchFailed}
                aiThinking={aiThinking}
                aiRecommendations={aiRecommendations}
                onProgrammaticMapMove={armSkipAutoSearch}
                onSelectSuggestion={handleSelectSuggestion}
                mapReady={mapReady}
                searching={searching}
                tipText={tipText}
                customThemeColor={customThemeColor}
                customThemeSecondary={customThemeSecondary}
                onAlongRouteResults={handleAlongRouteResults}
                onSelectAlongRoutePlace={handleSelectAlongRoutePlace}
                onSelectRandomPlace={handleSelectRandomPlace}
                clusterMembers={clusterMembers}
                onCloseClusterMembers={() => setClusterMembers(null)}
                onSelectClusterMember={(place) => {
                    setClusterMembers(null);
                    handleMapPlaceClick(place);
                }}
                authPending={authPending}
                onLocateButton={handleLocateButton}
                locateState={locateState}
                addMode={addMode}
                handleToggleAddMode={handleToggleAddMode}
                addPlaceTipText={addPlaceTipText}
                selectedPlace={selectedPlace}
                userFilter={userFilter}
                onOpenUserPlaces={openUserPlaces}
                onExitUserPlaces={() => exitUserFilter({ reload: true })}
                onRetryUserPlaces={() => userFilterRef.current && openUserPlaces(userFilterRef.current.user)}
                onSetUserPlacesBlocked={setUserPlacesBlocked}
                placeFilter={placeFilter}
                onPlaceFilterChange={(value)=>{mapIntentRef.current.invalidate();setPlaceFilter(value);}}
                onSelectUserPlace={handleSelectAlongRoutePlace}
                openManagePanel={openManagePanel}
                ensurePlaceDetail={ensurePlaceDetail}
                loadPlaceDetail={loadPlaceDetail}
                openCreateFromPoi={openCreateFromPoi}
                openCommentPanel={openCommentPanel}
                closePopup={closePopup}
                manageOpen={manageOpen}
                manageEdit={manageEdit}
                setManageEdit={setManageEdit}
                manageSubmitting={manageSubmitting}
                manageMessage={manageMessage}
                canDirectManage={canDirectManage}
                onManageClose={() => { setManageOpen(false); setManageMessage(""); }}
                onManageSave={handleDirectUpdate}
                onManageDelete={() => handleDirectDelete()}
                onManageSubmitRequest={handleSubmitModifyRequest}
                onManageSubmitWith={(edit) => (canDirectManage() ? updatePlaceWith(edit, { announceTags: true }) : requestModifyWith(edit))}
                onManageDeleteConfirmed={() => handleDirectDelete({ confirmed: true })}
                managePositionOpen={managePositionOpen}
                onManagePickPosition={() => setManagePositionOpen(true)}
                addingPos={addingPos}
                addingPrefill={addingPrefill}
                onAddCancel={() => { setAddingPos(null); setAddMode(false); setAddingPrefill(null); }}
                onAddSubmit={submitPlace}
                addSubmitting={placeSubmitting}
                favoriteIds={favoriteIds}
                favoriteLoading={favoriteLoading}
                onToggleFavorite={handleToggleFavorite}
                onRatingSummary={applyRatingSummary}
                isAuthenticated={isAuthenticated}
                currentUser={currentUser}
                isAdmin={isAdmin}
                onRequireAuth={onRequireAuth}
                onOpenDinners={onOpenDinners}
                onOpenJourney={() => {
                    if (onOpenJourney && onOpenJourney() === true) return;
                    journeyRef.current?.open();
                }}
                onOpenAdmin={onOpenAdmin}
                onOpenPosterExport={onOpenPosterExport}
                onOpenFeedback={onOpenFeedback}
                desktopHeaderMenu={desktopHeaderMenu}
                randomFoodRequestId={randomFoodRequestId}
                alongRouteRequestId={alongRouteRequestId}
                onOpenPlaceList={onOpenPlaceList}
                onOpenProfile={onOpenProfile}
                companion={companion}
                onOpenCompanion={onOpenCompanion}
                profileListRequest={profileListRequest}
                onOpenFavoritePlace={focusPlaceById}
                onShowExhibitionVenue={showExhibitionVenue}
                locatedCenter={locatedCenter}
                getMapCenter={currentMapCenter}
                onPickListCenter={pickListCenter}
                onFocusPlaceFromList={focusPlaceFromList}
                onboardingRequestId={onboardingRequestId}
                exhibition={exhibition}
                exhibitionOpen={exhibitionOpen}
                onButtonsRectChange={onButtonsRectChange}
                onCloseExhibition={onCloseExhibition}
                pickerMode={pickerMode}
                pickerContext={pickerContext}
                pickerPlacesOnly={pickerPlacesOnly}
                pickedPlaces={pickedPlaces}
                onPickPlace={onPickPlace}
                onRemovePickedPlace={onRemovePickedPlace}
                onPickerClose={onPickerClose}
                pickerTitle={pickerTitle}
                onPickPoint={onPickPoint}
                showTip={showTip}
                chromeOwner={mapPageActive && !pickerMode}
                nativeOverlayActive={nativeOverlayActive}
            />

            {!pickerMode && <FullScreenMapPicker
                open={managePositionOpen && manageOpen && !!selectedPlace && canWrite}
                title={t('map:manage.modifyPosition')}
                context="manage"
                center={{ lng: Number(manageEdit.longitude), lat: Number(manageEdit.latitude) }}
                backendUrl={backendUrl}
                token={token}
                isAuthenticated={isAuthenticated}
                onRequireAuth={onRequireAuth}
                onPickPlace={selectManagePosition}
                onPickPoint={selectManagePosition}
                onClose={() => setManagePositionOpen(false)}
            />}
            {!pickerMode && <FullScreenMapPicker
                open={!!listCenterPicker}
                title={t('places:list.center.pickTitle')}
                context="listCenter"
                center={listCenterPicker?.center || undefined}
                backendUrl={backendUrl}
                token={token}
                isAuthenticated={isAuthenticated}
                onRequireAuth={onRequireAuth}
                onPickPlace={selectListCenter}
                onPickPoint={selectListCenter}
                onClose={() => setListCenterPicker(null)}
            />}
            {!pickerMode && <React.Suspense fallback={null}><JourneyWorkspace ref={journeyRef} key={`${backendUrl}:${token || 'guest'}`} backendUrl={backendUrl} token={token}
                isAuthenticated={isAuthenticated} onRequireAuth={onRequireAuth} mapRef={mapRef} mapReady={mapReady}
                selectedPlace={selectedPlace} feedback={feedback} onOpen={() => setAddMode(false)}
                onShowPlace={focusPlaceById} onOpenFeedback={onOpenFeedback} initialPublic={initialDiary} mapPicker={FullScreenMapPicker} /></React.Suspense>}
            {!pickerMode && isAdmin && !!token && (
                <CommentPanel
                    open={commentOpen && !!selectedPlace}
                    place={selectedPlace}
                    comments={commentsList}
                    loading={commentsLoading}
                    message={commentMessage}
                    onClose={closeCommentPanel}
                    onRefresh={fetchComments}
                />
            )}
        </>
    );
}

/**
 * 所有地图选点共用的全屏选点器（日记、地点位置、列表中心、展会 / 场馆、聚餐、海报）。
 * iOS App 里用原生选点页（SwiftUI + MapKit，NativeMapPickerHost）；插件缺失、握手失败或住民改用高德时用下面的网页选点器：
 * 与地图首页相同的标记、聚合与搜索，可以选中站内标记或搜索结果，也可以移动地图用中心图钉选位置（有 onPickPoint 时）。
 * 聚餐（context dinner）只能选站内已有地点；海报（poster）多选，pickedPlaces / onRemovePickedPlace 由海报页给。
 * onNativeFallback：原生选点页换成网页选点器时调用（盖在原生页上的宿主要先把自己藏起来，比如原生聚餐页）。
 */
export function FullScreenMapPicker({ open, title, context = 'journey', center, backendUrl, token, isAuthenticated, onRequireAuth, onPickPlace, onPickPoint, onClose, pickedPlaces, onRemovePickedPlace, onNativeFallback }) {
    const label = title || t('common:action.pickOnMap');
    const [webFallback, setWebFallback] = useState(false);
    useEffect(() => { if (!open) setWebFallback(false); }, [open]);
    const allowExternal = pickerAllowsExternal(context);
    if (!webFallback && canUseNativeMapPicker()) {
        const nativeTitle = title || (context === 'dinner' ? t('map:nativePicker.dinnerTitle')
            : context === 'poster' ? t('map:nativePicker.posterTitle') : label);
        return (
            <NativeMapPickerHost
                open={open}
                title={nativeTitle}
                mode={pickerModeFor({ context, onPickPoint })}
                allowExternal={allowExternal}
                center={center}
                backendUrl={backendUrl}
                token={token}
                pickedPlaces={pickedPlaces}
                onPickPlace={onPickPlace}
                onPickPoint={onPickPoint}
                onRemovePickedPlace={onRemovePickedPlace}
                onClose={onClose}
                onFallback={() => { setWebFallback(true); onNativeFallback?.(); }}
            />
        );
    }
    return (
        <MotionSurface
            show={open}
            portal
            preset="sheet"
            overlay={{ onClose, modal: true, kind: context === 'manage' ? 'place-location-picker' : 'journey-map-picker', label }}
            aria-label={label}
            style={{ position: 'absolute', inset: 0, background: 'var(--color-bg-base)', overflow: 'hidden' }}
        >
            <FullScreenMapContent title={label} onBack={onClose}>
            <MapView
                backendUrl={backendUrl}
                token={token}
                isAuthenticated={isAuthenticated}
                onRequireAuth={onRequireAuth}
                onOpenDinners={() => { }}
                pickerMode
                pickerContext={context}
                pickerPlacesOnly={!allowExternal}
                pickerTitle={title}
                initialCenter={center}
                pickedPlaces={pickedPlaces}
                onPickPlace={onPickPlace}
                onRemovePickedPlace={onRemovePickedPlace}
                onPickPoint={onPickPoint}
                onPickerClose={onClose}
            />
            </FullScreenMapContent>
        </MotionSurface>
    );
}
