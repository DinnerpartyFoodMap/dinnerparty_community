import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import MapView from "../map/MapView";
import MapExhibition from "../map/MapExhibition";
import { noticeBesideButtons } from "../map/exhibitionLayout";
import { useExhibitions } from "../map/useExhibitions";
import AdminDashboard from "../admin/AdminDashboard";
import Settings from "../settings/Settings";
import { supportsNativeSettings } from "../settings/useNativeSettings";
import RoutePageShell from "../components/layout/RoutePageShell";
import EditUsername from "../settings/EditUsername";
import EditPassword from "../settings/EditPassword";
import EditPhone from "../settings/EditPhone";
import EditQQBot from "../settings/EditQQBot";
import PersonalizeMap from "../settings/PersonalizeMap";
import CustomThemes from "../settings/CustomThemes";
import EditAvatar from "../settings/EditAvatar";
import SkinSettings from "../settings/SkinSettings";
import { saveMapSettings } from '../settings/mapSettings';
import CompanionSettings from '../companion/CompanionSettings';
import { useCompanion } from '../companion/useCompanion';
import { companionVersion, loadCompanionPack } from '../companion/companionPack';
import "../skins/packs";
import "../skins/skin.css";
import useSkinSession from "../skins/useSkinSession";
import AuthPanel from "./components/AuthPanel";
import AuthModal from "../auth/components/AuthModal";
import Notice from "../components/feedback/Notice";
import { AuthProvider } from "../auth/AuthContext";
import BanNotice from "../auth/components/BanNotice";
import { TipsProvider } from "../components/feedback/Tips";
import { ConfirmProvider } from "../components/feedback/Confirm";
import { applyDarkMode, applyThemeColors, resolveThemePrimary, resolveThemeSecondary, getSystemPrefersDark, onSystemColorSchemeChange, getThemeColor } from "../theme/theme";
import useDarkMode from "../theme/useDarkMode";
import { DinnerCreatePage, DinnerDetailPage, DinnerListPage, isDinnerPath, parseDinnerIdFromPath } from "../dinners/DinnerPages";
import { DinnerAlbumPage, DinnerCardPage } from "../dinners/DinnerMemoryPages";
import { dinnerAlbumPath, dinnerCardPath, parseAlbumShortPath, parseDinnerSubpage, readAlbumPhotoParam } from "../dinners/dinnerMemories.js";
import NativeDinnerHost, { supportsNativeDinners } from '../dinners/NativeDinnerHost';
import PosterExportPage from "../poster/PosterExportPage";
import PlaceListPage from "../places/PlaceListPage";
import UserProfilePage from "../profile/UserProfilePage";
import OtherRoomPage from "../companion/OtherRoomPage";
import ProfileCommunityPage from "../profile/ProfileCommunityPage";
import NativeProfileHost from "../profile/NativeProfileHost";
import { supportsNativeProfile } from "../profile/useNativeProfile";
import NativeAdminHost from "../admin/NativeAdminHost";
import { supportsNativeAdmin } from "../admin/useNativeAdmin";
import NativeJourneyHost from "../journey/NativeJourneyHost";
import { supportsNativeJourney } from "../journey/useNativeJourney";
import AppUpdatePrompt from "./components/AppUpdatePrompt";
import LocationPermissionNotice from "./components/LocationPermissionNotice";
import FeedbackHost from "../feedback/FeedbackHost";
import { normalizeFeedbackPrefill } from "../feedback/feedbackTypes";
import { getNoticeColorOption } from "../components/feedback/noticeColors";
import { reportAuthStage } from "../auth/services/authDiagnostics";
import { loadRegisterDraft } from "../auth/services/registerDraft";
import { preserveJourneyBeforeLeave } from "../journey/navigation";
import { getApiBaseUrl } from "../platform/runtimeConfig";
import { getCurrentPath, navigate, canGoBack, currentNavigationIndex, getQueryParams, shareParamValue } from "../platform/navigation";
import { dinnerReturnPath, readDinnerProposalParam } from "../dinners/dinnerReturn.js";
import { useBackHandler, refreshBackTarget, BACK_PRIORITY } from "../platform/backButton";
import { onAppStateChange } from "../platform/lifecycle";
import { startPublicPolling, freshUrl, PUBLIC_UPDATE_EVENTS } from "../platform/polling";
import { needsRestore, peekToken, restoreToken, saveToken, clearToken, subscribeExternalTokenChanges, decodeTokenPayload } from "../platform/credentialStore";
import { MotionProvider } from "../motion/MotionProvider";
import PageTransition, { navigationDirection } from "../motion/PageTransition";
import { OverlayHost, useOverlayContentRef } from "../components/overlay/OverlayHost";
import { t } from "../i18n/index.js";

// 应用内容框：模态浮层打开时整体 inert（由 OverlayHost 控制）
function AppFrame({ style, children }) {
    const setContentEl = useOverlayContentRef();
    return <div ref={setContentEl} className="fm-app-root" style={style}>{children}</div>;
}

// API 地址统一由 platform/runtimeConfig 解析（网页保持原有回退逻辑，App 必须显式配置 HTTPS 地址）
const BACKEND_URL = getApiBaseUrl();

// 住民主页 /users/<id>（id 是 UUID，旧数据也可能是数字）
function parseProfileIdFromPath(pathname) {
    const match = /^\/users\/([A-Za-z0-9-]{1,64})$/.exec(String(pathname || ''));
    return match ? match[1] : null;
}

// 别人的小伙伴 /users/<id>/room（只读）
function parseRoomIdFromPath(pathname) {
    const match = /^\/users\/([A-Za-z0-9-]{1,64})\/room$/.exec(String(pathname || ''));
    return match ? match[1] : null;
}

function currentPathname() {
    return getCurrentPath();
}

function currentSearch() {
    if (typeof window === "undefined") return "";
    return window.location.search || "";
}

// 只有服务端明确拒绝时才清除本地登录态；网络失败保留凭证，稍后重试，避免离线启动被“登出”。
function isAuthRejection(status) {
    return status === 401 || status === 403 || status === 404;
}

export default function App() {
    const [pathname, setPathname] = useState(currentPathname());
    const [routeSearch, setRouteSearch] = useState(currentSearch());
    const pathnameRef = useRef(pathname), navigationSequence = useRef(0);
    pathnameRef.current = pathname;
    const [user, setUser] = useState(null);
    const [token, setToken] = useState(() => peekToken());
    // App 端需要从系统安全存储异步恢复凭证；恢复完成前不判定为“未登录”，避免启动时误弹登录框。
    const [credentialsRestoring, setCredentialsRestoring] = useState(() => needsRestore());
    const [authCheckFailed, setAuthCheckFailed] = useState(false);
    const [authCheckNonce, setAuthCheckNonce] = useState(0);
    // 游客应先看到地图价值；只有主动登录或执行受保护操作时才打开登录框。
    const [showAuth, setShowAuth] = useState(false);
    const [authPanelDisabled, setAuthPanelDisabled] = useState(false);
    const [desktopHeaderMenu, setDesktopHeaderMenu] = useState(null);
    const [randomFoodRequestId, setRandomFoodRequestId] = useState(0);
    const [alongRouteRequestId, setAlongRouteRequestId] = useState(0);
    const [profileListRequest, setProfileListRequest] = useState(null);
    const [onboardingRequestId, setOnboardingRequestId] = useState(0);
    const [feedbackOpen, setFeedbackOpen] = useState(false);
    const [feedbackPrefill, setFeedbackPrefill] = useState(null);
    const [siteNotice, setSiteNotice] = useState(null);
    const [dismissedNoticeId, setDismissedNoticeId] = useState(() => {
        try {
            return localStorage.getItem('dismissed_notice_id') || '';
        } catch (e) {
            return '';
        }
    });
    const authPanelRef = useRef(null);
    const [mapCovered, setMapCovered] = useState(false);
    const [mapBackPreview, setMapBackPreview] = useState(false);
    useEffect(() => {
        const preview = event => setMapBackPreview(!!event.detail?.active);
        window.addEventListener('foodmap:edge-back-preview', preview);
        return () => window.removeEventListener('foodmap:edge-back-preview', preview);
    }, []);
    // App 内原生住民设置打不开或异常结束：本次停留在 /settings 期间改用网页版设置页
    const [nativeSettingsFailed, setNativeSettingsFailed] = useState(false);
    // 原生住民主页打不开或异常结束：只对出错的那位住民回退网页版，换人重新尝试原生
    const [nativeProfileFailedId, setNativeProfileFailedId] = useState(null);
    // 原生管理后台打不开或异常结束：本次停留在 /admin 期间改用网页版
    const [nativeAdminFailed, setNativeAdminFailed] = useState(false);
    const [nativeDinnerFailed, setNativeDinnerFailed] = useState(false);
    // 原生日记 · 同好：打开时由原生页接管，失败后本次改用网页工作区
    const [nativeJourneyOpen, setNativeJourneyOpen] = useState(false);
    const [nativeJourneyFailed, setNativeJourneyFailed] = useState(false);
    // 每次打开都是新的原生会话：上一次没有正常回报关闭时（打开状态残留为 true），再点也能重新打开
    const [nativeJourneySession, setNativeJourneySession] = useState(0);
    const lastPathRef = useRef(pathname);
    const webPageUnderProfile = useRef(null);
    const companionEntry = useRef(null);
    // iOS：从原生住民主页打开的原生住民设置叠在主页之上（{ userId, index }），主页留在下面，返回时侧滑就能看到
    const settingsOverProfile = useRef(null);
    const settingsBackWaiter = useRef(null);
    const pageDirectionRef = useRef('push');
    const siteNoticeRef = useRef(null);
    const [noticeLayout, setNoticeLayout] = useState({ top: 12, banTop: 84 });

    const goPath = useCallback(async (target, { replace = false } = {}) => {
        if (typeof window === "undefined") return;
        const [path, query = ""] = String(target || "/").split("?");
        const search = query ? `?${query}` : "";
        if (getCurrentPath() === path && currentSearch() === search) {
            setPathname(path);
            setRouteSearch(search);
            return;
        }
        const sequence = ++navigationSequence.current;
        if (!await preserveJourneyBeforeLeave() || sequence !== navigationSequence.current) return;
        navigate(`${path}${search}`, { replace });
        setPathname(path);
        setRouteSearch(search);
    }, []);

    const clearAuthState = useCallback(() => {
        setUser(null);
        setToken(null);
        setAuthCheckFailed(false);
        clearToken();
        setShowAuth(false);
    }, []);

    const handleLoginSuccess = useCallback((u, t, requestId) => {
        // Commit the whole authenticated state in one render. In particular,
        // this prevents a protected-page effect from reopening the login modal
        // between closing it and activating the token on iOS Chrome.
        saveToken(t).then((persisted) => {
            if (!persisted) console.warn('登录成功，但未能持久保存登录状态');
        });
        reportAuthStage(BACKEND_URL, requestId, 'state_commit_started');
        flushSync(() => {
            setUser((prev) => {
                if (!u || !prev || prev.id !== u.id) return u;
                return {
                    ...u,
                    // 部分资料更新响应没有手机号，旧版服务端的响应也没有头像 URL。
                    ...(u.phone_masked === undefined && prev.phone_masked !== undefined ? { phone_masked: prev.phone_masked } : {}),
                    ...(u.has_avatar && u.avatar_url === undefined && prev.avatar_url ? { avatar_url: prev.avatar_url } : {})
                };
            });
            setToken(t);
            setAuthCheckFailed(false);
            setCredentialsRestoring(false);
            setShowAuth(false);
        });
        reportAuthStage(BACKEND_URL, requestId, 'state_commit_finished');
    }, []);

    const handleRequireAuth = useCallback(() => {
        // Open login modal but do not navigate away from current path so user can login in-place
        setShowAuth(true);
    }, []);

    const handleAuthClose = useCallback(() => {
        setShowAuth(false);
    }, []);

    const handleLogout = useCallback(async () => {
        if (!await preserveJourneyBeforeLeave()) return;
        if (token) {
            try {
                await fetch(`${BACKEND_URL}/users/logout`, {
                    method: "POST",
                    headers: { Authorization: `Bearer ${token}` }
                });
            } catch (e) {
                console.warn("调用 /users/logout 失败，继续清理本地登录态", e);
            }
        }
        // clear auth state and also reset UI theme and map style to defaults
        try {
            // remove any persisted map settings so logged-out view uses defaults
            try { localStorage.removeItem('map_settings'); } catch (e) { }
            // ensure dark mode off and theme color cleared
            try { applyDarkMode(getSystemPrefersDark()); } catch (e) { }
            try { applyThemeColors('', ''); } catch (e) { }
            // inform map to apply light default style
            try { document.dispatchEvent(new CustomEvent('mapstylechange', { detail: { map_style_light: 'amap://styles/normal' } })); } catch (e) { }
        } catch (e) { /* ignore */ }
        clearAuthState();
        goPath("/");
    }, [token, clearAuthState, goPath]);

    useEffect(() => {
        // On mount, apply localStorage fallback theme if present.
        // Otherwise follow system color scheme preference.
        try {
            const raw = localStorage.getItem('map_settings');
            if (raw) {
                const ms = JSON.parse(raw);
                if (ms && typeof ms.dark_mode !== 'undefined') {
                    applyDarkMode(!!ms.dark_mode);
                } else {
                    applyDarkMode(getSystemPrefersDark());
                }
                try {
                    const pageIsDark = document && document.documentElement && document.documentElement.getAttribute('data-theme') === 'dark';
                    const shouldApplyThemeColor = !!token || !!(ms && ms.dark_mode) || pageIsDark;
                    if (shouldApplyThemeColor) {
                        applyThemeColors(resolveThemePrimary(ms), resolveThemeSecondary(ms));
                    }
                } catch (e) { /* ignore */ }
            } else {
                // No saved settings — follow system
                applyDarkMode(getSystemPrefersDark());
                applyThemeColors(resolveThemePrimary(null), resolveThemeSecondary(null));
            }
        } catch (e) { }

        const onPopstate = async () => {
            const next = currentPathname(), nextSearch = currentSearch(), sequence = ++navigationSequence.current;
            const ready = await preserveJourneyBeforeLeave();
            if (sequence !== navigationSequence.current) return;
            if (ready) {
                setPathname(next);
                setRouteSearch(nextSearch);
            }
            else window.history.replaceState(window.history.state, '', pathnameRef.current);
        };
        window.addEventListener("popstate", onPopstate);
        return () => window.removeEventListener("popstate", onPopstate);
    }, []);

    // 公告：公共缓存接口，低频轮询（platform/polling.js）；管理员改了公告后立即读最新的
    useEffect(() => {
        let cancelled = false;
        let sequence = 0;

        const loadNotice = async ({ fresh }) => {
            const request = ++sequence;
            try {
                const url = `${BACKEND_URL}/notices/current`;
                const res = await fetch(fresh ? freshUrl(url) : url, fresh ? { cache: 'no-store' } : undefined);
                if (!res.ok) return;
                const data = await res.json().catch(() => ({}));
                if (cancelled || request !== sequence) return;
                setSiteNotice(data && data.notice ? data.notice : null);
            } catch (e) {
                if (!cancelled) {
                    console.warn('Failed to load site notice', e);
                }
            }
        };

        const stop = startPublicPolling(loadNotice, { updateEvent: PUBLIC_UPDATE_EVENTS.notice });
        return () => {
            cancelled = true;
            stop();
        };
    }, []);

    // Apply dark mode when user or their map_settings change
    useEffect(() => {
        try {
            if (user && user.map_settings) {
                if (typeof user.map_settings.dark_mode !== 'undefined') applyDarkMode(!!user.map_settings.dark_mode);
                applyThemeColors(resolveThemePrimary(user.map_settings), resolveThemeSecondary(user.map_settings));
                return;
            }

            // fallback to localStorage when no user-specific setting
            const raw = localStorage.getItem('map_settings');
            if (raw) {
                const ms = JSON.parse(raw);
                if (ms && typeof ms.dark_mode !== 'undefined') applyDarkMode(!!ms.dark_mode);
                applyThemeColors(resolveThemePrimary(ms), resolveThemeSecondary(ms));
                return;
            }

            // default: follow system color scheme
            applyDarkMode(getSystemPrefersDark());
            applyThemeColors(resolveThemePrimary(null), resolveThemeSecondary(null));
        } catch (e) { /* ignore */ }
    }, [user]);

    // Follow system color scheme changes when user hasn't set an explicit preference
    useEffect(() => {
        const hasExplicitPreference = () => {
            try {
                if (user?.map_settings && typeof user.map_settings.dark_mode !== 'undefined') return true;
                const raw = localStorage.getItem('map_settings');
                if (raw) {
                    const ms = JSON.parse(raw);
                    if (ms && typeof ms.dark_mode !== 'undefined') return true;
                }
            } catch (e) { /* ignore */ }
            return false;
        };

        const cleanup = onSystemColorSchemeChange((isDark) => {
            if (!hasExplicitPreference()) {
                applyDarkMode(isDark);
                // Re-resolve theme colors for the new mode
                let ms = null;
                try {
                    const raw = localStorage.getItem('map_settings');
                    if (raw) ms = JSON.parse(raw);
                } catch (e) { }
                applyThemeColors(resolveThemePrimary(ms), resolveThemeSecondary(ms));
            }
        });
        return cleanup;
    }, [user]);

    useEffect(() => {
        if (typeof document === "undefined" || typeof window === "undefined") return;

        const root = document.documentElement;
        // 稳定高度：同一宽度下出现过的最大可视高度。App 内键盘只会让 WebView 变矮，
        // 底图按这个高度排版（overlay.css），键盘弹出时地图不会因为容器变矮而重新居中、整体上移
        let stableWidth = 0;
        let stableHeight = 0;
        let shrinkTimer = 0;
        const readViewportHeight = () => Math.round(window.visualViewport ? window.visualViewport.height : window.innerHeight);
        const keyboardOpen = () => root.classList.contains("keyboard-open");
        const updateViewportHeight = () => {
            const viewport = window.visualViewport;
            const viewportHeight = viewport ? viewport.height : window.innerHeight;
            const viewportTop = viewport ? viewport.offsetTop : 0;
            const viewportWidth = Math.round(viewport ? viewport.width : window.innerWidth);
            const height = Math.round(viewportHeight);
            if (viewportWidth !== stableWidth) {
                // 旋转或分屏改变了宽度：重新记录
                stableWidth = viewportWidth;
                stableHeight = 0;
            }
            if (height >= stableHeight) {
                stableHeight = height;
            } else if (!keyboardOpen()) {
                // 变矮但键盘没开（分屏、窗口缩放）：稳定一会儿后采用新高度。
                // 键盘收起时类名先于 WebView 恢复被移除，延迟复查可以跳过这段间隙
                window.clearTimeout(shrinkTimer);
                shrinkTimer = window.setTimeout(() => {
                    const latest = readViewportHeight();
                    if (keyboardOpen() || latest >= stableHeight) return;
                    stableHeight = latest;
                    root.style.setProperty("--app-stable-height", `${stableHeight}px`);
                }, 600);
            }
            root.style.setProperty("--app-height", `${height}px`);
            root.style.setProperty("--app-offset-top", `${Math.round(viewportTop)}px`);
            root.style.setProperty("--app-stable-height", `${stableHeight}px`);
        };

        updateViewportHeight();

        const visualViewport = window.visualViewport;
        window.addEventListener("resize", updateViewportHeight);
        window.addEventListener("orientationchange", updateViewportHeight);
        if (visualViewport) {
            visualViewport.addEventListener("resize", updateViewportHeight);
            visualViewport.addEventListener("scroll", updateViewportHeight);
        }

        return () => {
            window.clearTimeout(shrinkTimer);
            window.removeEventListener("resize", updateViewportHeight);
            window.removeEventListener("orientationchange", updateViewportHeight);
            if (visualViewport) {
                visualViewport.removeEventListener("resize", updateViewportHeight);
                visualViewport.removeEventListener("scroll", updateViewportHeight);
            }
        };
    }, []);

    // Sync token across tabs (web only) and refresh user when token changes
    useEffect(() => {
        const onExternalTokenChange = (newToken) => {
            setToken(newToken);
            if (!newToken) {
                // logged out in another tab
                setUser(null);
                setShowAuth(false);
                // reset theme & map style when user logged out in another tab
                try { applyDarkMode(false); } catch (err) { }
                try { applyThemeColors('', ''); } catch (err) { }
                try { document.dispatchEvent(new CustomEvent('mapstylechange', { detail: { map_style_light: 'amap://styles/normal' } })); } catch (err) { }
                if (pathname === '/admin') goPath('/');
                return;
            }
            // fetch /users/me to refresh user info
            (async () => {
                try {
                    const res = await fetch(`${BACKEND_URL}/users/me`, { headers: { Authorization: `Bearer ${newToken}` } });
                    if (!res.ok) {
                        setUser(null);
                        setShowAuth(false);
                        return;
                    }
                    const data = await res.json();
                    if (data && data.user) setUser(data.user);
                } catch (err) {
                    console.warn('Failed to refresh user after storage token change', err);
                    setUser(null);
                    setShowAuth(false);
                }
            })();
        };
        return subscribeExternalTokenChanges(onExternalTokenChange);
    }, [goPath, pathname]);

    // App 启动：从安全存储恢复登录凭证
    useEffect(() => {
        if (!credentialsRestoring) return;
        let cancelled = false;
        restoreToken().then((restored) => {
            if (cancelled) return;
            setToken((current) => current || restored);
            setCredentialsRestoring(false);
        });
        return () => { cancelled = true; };
    }, [credentialsRestoring]);

    useEffect(() => {
        // If we get a token but no user (e.g., on page load), try to fetch /users/me
        if (!token || user) return;
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch(`${BACKEND_URL}/users/me`, { headers: { Authorization: `Bearer ${token}` } });
                if (cancelled) return;
                if (!res.ok) {
                    if (isAuthRejection(res.status)) {
                        // invalid or revoked token, clear
                        clearAuthState();
                    } else {
                        setAuthCheckFailed(true);
                    }
                    return;
                }
                const data = await res.json();
                if (data && data.user) {
                    setUser(data.user);
                    setAuthCheckFailed(false);
                }
            } catch (e) {
                if (cancelled) return;
                // 网络暂时不可用：保留凭证，联网或回到前台后重试
                console.warn("Failed to fetch /users/me; will retry", { url: `${BACKEND_URL}/users/me`, error: e });
                setAuthCheckFailed(true);
            }
        })();
        return () => { cancelled = true; };
    }, [token, user, clearAuthState, authCheckNonce]);

    // 校验失败（网络问题）后：联网、回到前台或 15 秒后重试
    useEffect(() => {
        if (!authCheckFailed || !token) return;
        const retry = () => setAuthCheckNonce((n) => n + 1);
        const timer = window.setTimeout(retry, 15000);
        window.addEventListener('online', retry);
        const stop = onAppStateChange(({ active }) => { if (active) retry(); });
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener('online', retry);
            stop();
        };
    }, [authCheckFailed, token]);

    // 从后台恢复：重新确认登录状态（其他设备改密码、退出全部设备后在此处感知）
    useEffect(() => {
        if (!token) return;
        return onAppStateChange(async ({ active, backgroundMs }) => {
            if (!active || backgroundMs < 30000) return;
            try {
                const res = await fetch(`${BACKEND_URL}/users/me`, { headers: { Authorization: `Bearer ${token}` } });
                if (isAuthRejection(res.status)) {
                    clearAuthState();
                    return;
                }
                if (res.ok) {
                    const data = await res.json().catch(() => null);
                    if (data && data.user) setUser(data.user);
                }
            } catch (e) { /* 离线时保持现状 */ }
        });
    }, [token, clearAuthState]);

    // 迁移前签发的旧 token（无会话标识）升级为独立设备会话，之后网页与手机登录互不影响
    useEffect(() => {
        if (!token || !user) return;
        const payload = decodeTokenPayload(token);
        if (!payload || payload.sid) return;
        let cancelled = false;
        fetch(`${BACKEND_URL}/users/me/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => {
                if (cancelled || !data || !data.token || data.token === token) return;
                saveToken(data.token);
                setToken(data.token);
            })
            .catch(() => { /* 下次启动再试 */ });
        return () => { cancelled = true; };
    }, [token, user]);

    useEffect(() => {
        // 下载页 /home 是独立的静态页面（frontend/home/）：服务器把 /home 交给了地图页时整页跳过去
        if (pathname === '/home' && typeof window !== 'undefined') {
            window.location.replace('/home/');
            return;
        }
        // 纪念卡二维码的短链 /A/<编号>/<密钥> → 相册页（替换这条历史记录，返回不会再跳一次）
        const shortAlbum = parseAlbumShortPath(pathname);
        if (shortAlbum) {
            goPath(dinnerAlbumPath(shortAlbum.id, { key: shortAlbum.key }), { replace: true });
            return;
        }
        // 限定页面路径（允许 /, /admin, /settings/*, /dinners*, /posters/new, /places, /users/:id, /users/:id/room）
        if (pathname !== "/" && pathname !== "/admin" && !pathname.startsWith("/settings") && !isDinnerPath(pathname) && pathname !== '/posters/new'
            && pathname !== '/places' && !parseProfileIdFromPath(pathname) && !parseRoomIdFromPath(pathname)) {
            goPath("/");
        }
    }, [pathname, goPath]);

    useEffect(() => {
        // 未登录访问受限页面时，弹出登录对话框但不强制跳转，以便用户在页面内登录
        if (credentialsRestoring) return;
        if ((pathname === "/admin" || pathname.startsWith("/settings") || /^\/dinners\/new\/?$/.test(pathname) || pathname === '/posters/new') && !token) {
            setShowAuth(true);
            // do not navigate away; allow login modal to appear over these pages
        }
    }, [pathname, token, credentialsRestoring]);

    // 注册到一半切去 QQ 验证、App 被系统回收过：重新打开时直接接着验证。只在启动时看一次
    useEffect(() => {
        if (!credentialsRestoring && !token && loadRegisterDraft()) setShowAuth(true);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [credentialsRestoring]);

    const isAuth = !!token && !!user;
    const isAdmin = !!(user && user.admin_level);
    // 意见反馈需要登录：未登录时先打开登录框。prefill（{ type, content }）预填一部分表单，例如地点举报；菜单入口不带
    const openFeedback = useCallback((prefill) => {
        if (!isAuth) {
            setShowAuth(true);
            return;
        }
        setFeedbackPrefill(normalizeFeedbackPrefill(prefill));
        setFeedbackOpen(true);
    }, [isAuth]);
    const closeFeedback = useCallback(() => setFeedbackOpen(false), []);
    // 主题皮肤：随住民切换；冷启动时按通行凭证里的住民先换上本机记住的皮肤
    useSkinSession({ backendUrl: BACKEND_URL, token, userId: user ? user.id : null, pendingUserId: token && !user ? (decodeTokenPayload(token)?.id || null) : null });
    const companion = useCompanion(BACKEND_URL, token);
    const companionEnabled = user?.map_settings?.companion_enabled !== false;
    // 额外角色的资源包先下载到本机：在 iOS 原生页切换角色后，回到地图时已经在手机里
    const companionPackVersion = companionEnabled ? companionVersion(companion.state) : null;
    useEffect(() => {
        if (companionPackVersion) loadCompanionPack(BACKEND_URL, token, companion.state.active, { version: companionPackVersion }).catch(() => {});
    }, [token, companion.state.active, companionPackVersion]);
    const setCompanionEnabled = async (enabled) => {
        const mapSettings = { ...user.map_settings, companion_enabled: enabled };
        const result = await saveMapSettings({ backendUrl: BACKEND_URL, token, mapSettings });
        if (!result.ok) throw new Error(result.message);
        setUser(current => current?.id === user.id ? { ...current, map_settings: { ...current.map_settings, companion_enabled: enabled } } : current);
    };
    const showAdminPage = pathname === "/admin" && !!token;
    // iOS 原生管理后台：网页不渲染 AdminDashboard，地图保持挂载，原生页从地图上弹出。要重新登录时先收起，否则登录页弹不出来（日记同理）
    const nativeAdminMode = showAdminPage && !!user?.admin_level && !nativeAdminFailed && supportsNativeAdmin();
    const nativeAdminActive = nativeAdminMode && !showAuth;
    const nativeJourneyActive = nativeJourneyOpen && !showAuth && !!user && !!token && !nativeJourneyFailed && supportsNativeJourney();
    const openJourney = useCallback(() => {
        if (!token || !user || !supportsNativeJourney()) return false;
        // 上一次打开失败（例如面板正忙）只回退那一次，不永久停用原生页
        setNativeJourneyFailed(false);
        setNativeJourneySession((value) => value + 1);
        setNativeJourneyOpen(true);
        return true;
    }, [token, user?.id]);
    const showSettingsBase = pathname === "/settings";
    // App 内原生住民设置：/settings 不渲染网页页面（没有推入动画与“正在打开设置”），地图留在底下，原生页直接从地图上弹起
    const nativeSettingsActive = showSettingsBase && !!user && !nativeSettingsFailed && supportsNativeSettings();
    const showSettingsEdit = pathname === "/settings/username";
    const showSettingsPassword = pathname === "/settings/password";
    const showSettingsPhone = pathname === "/settings/phone";
    const showSettingsQQBot = pathname === "/settings/qq-bot";
    const showSettingsPersonalize = pathname === "/settings/personalize";
    const showSettingsThemes = pathname === "/settings/themes";
    const showSettingsSkins = pathname === "/settings/skins";
    const showSettingsCompanion = pathname === '/settings/companions';
    const showSettingsAny = typeof pathname === 'string' && pathname.startsWith("/settings");
    const showSettingsAvatar = pathname === "/settings/avatar";
    const showDinnerList = /^\/dinners\/?$/.test(pathname);
    const showDinnerCreate = /^\/dinners\/new\/?$/.test(pathname);
    const dinnerId = parseDinnerIdFromPath(pathname);
    const showDinnerDetail = Number.isFinite(dinnerId) && dinnerId > 0;
    const showAnyDinnerPage = showDinnerList || showDinnerCreate || showDinnerDetail;
    // 纪念卡与相册是网页页面（iOS 也用网页），不进原生聚餐页；相册链接里的 key 可能是分享密钥或只看相册的密钥
    const dinnerSubpage = parseDinnerSubpage(pathname);
    const albumKey = dinnerSubpage?.page === 'album' ? shareParamValue(getQueryParams().get('key') || '').slice(0, 64) : '';
    const albumPhoto = dinnerSubpage?.page === 'album' ? readAlbumPhotoParam(getQueryParams()) : null;
    // 私密聚餐的分享密钥：/dinners/:id?key=，分享页跳过来的是 /#/dinners/:id?key=（getQueryParams 两种都读）；
    // QQ / 微信会在后面追加 ?qq_aio_chat_type=2 之类的参数，shareParamValue 截掉
    const dinnerKey = showDinnerDetail ? shareParamValue(getQueryParams().get('key') || '').slice(0, 64) : '';
    // 从提案里的地点回来：重新打开这位住民的提案（见 openPlaceFromDinner）
    const dinnerProposal = showDinnerDetail ? readDinnerProposalParam(getQueryParams()) : '';
    const nativeDinnerMode = showAnyDinnerPage && !nativeDinnerFailed && supportsNativeDinners();
    const nativeDinnerActive = nativeDinnerMode && !showAuth && !credentialsRestoring;
    const showPosterExport = pathname === '/posters/new';
    // 地点列表与住民主页
    const showPlaceList = pathname === '/places';
    const roomUserId = parseRoomIdFromPath(pathname);
    // iOS 原生：别人的小伙伴是原生主页里推入的页面，打开对方主页并直接推入（见 NativeProfileHost 的 initialPage）
    const nativeRoomPath = !!roomUserId && supportsNativeProfile() && String(nativeProfileFailedId) !== roomUserId;
    const profileUserId = parseProfileIdFromPath(pathname) || (nativeRoomPath ? roomUserId : null);
    const showOtherRoom = !!roomUserId && !nativeRoomPath;
    const profileSearch = new URLSearchParams(routeSearch);
    const profileTab = profileSearch.get('tab');
    const selfProfile = !!user && String(user.id) === profileUserId;
    const showProfileCommunity = selfProfile && !!token && profileTab === 'community';
    const showProfileFavorites = !!profileUserId && profileTab === 'favorites';
    // iOS 原生住民主页：网页不渲染 UserProfilePage，地图保持挂载，原生页以系统面板从地图上弹出
    const nativeProfileFailed = nativeProfileFailedId != null && String(nativeProfileFailedId) === String(profileUserId);
    const nativeProfileActive = !!profileUserId && !showProfileCommunity && !showProfileFavorites && !nativeProfileFailed && supportsNativeProfile();
    const showMapPage = (!showAdminPage || nativeAdminMode) && !showSettingsAny && (!showAnyDinnerPage || nativeDinnerMode) && !showPosterExport && !showPlaceList
        && (!profileUserId || nativeProfileActive) && !showOtherRoom && !dinnerSubpage;
    const openPlaceOnMap = useCallback((placeId) => goPath(`/?place=${encodeURIComponent(placeId)}`), [goPath]);
    // 聚餐提案里的站内地点：先把当前这条历史记录改成这场聚餐的详情（带上要重新打开的提案），再去地图，
    // 返回时回到点链接前的提案，而不是聚餐列表（原生聚餐页在列表里点进详情时网页地址还是 /dinners）。
    // 只改地址、不更新路由状态，聚餐页不会在跳走前重新渲染
    const openPlaceFromDinner = useCallback((placeId, origin) => {
        const path = dinnerReturnPath(origin, { dinnerId, dinnerKey });
        if (path) navigate(path, { replace: true });
        return openPlaceOnMap(placeId);
    }, [dinnerId, dinnerKey, openPlaceOnMap]);
    // 聚餐详情 → 纪念卡 / 相册。原生聚餐页结束后才跳：先把当前历史记录改成这场聚餐的详情，返回时重新打开它
    const openDinnerMemory = useCallback((page, id, { key = '' } = {}) => {
        if (!Number.isSafeInteger(id) || id <= 0) return undefined;
        const back = dinnerReturnPath({ dinnerId: id }, { dinnerId, dinnerKey });
        if (back && getCurrentPath() !== back.split('?')[0]) navigate(back, { replace: true });
        return goPath(page === 'card' ? dinnerCardPath(id) : dinnerAlbumPath(id, { key }));
    }, [dinnerId, dinnerKey, goPath]);
    const backToDinner = useCallback((id) => {
        if (canGoBack()) window.history.back();
        else goPath(`/dinners/${id}`);
    }, [goPath]);
    // 地点详情里「在这里办过的聚餐」点开相册（PlaceDinnerList 发事件，不经地图组件层层传递）
    useEffect(() => {
        const open = event => { const id = Number(event.detail?.dinnerId); if (Number.isSafeInteger(id) && id > 0) goPath(dinnerAlbumPath(id)); };
        window.addEventListener('dinner:open-album', open);
        return () => window.removeEventListener('dinner:open-album', open);
    }, [goPath]);
    const openProfile = useCallback((userId) => { if (userId) goPath(`/users/${encodeURIComponent(userId)}`); }, [goPath]);
    // room：iOS 原生小伙伴页的“起名”“编辑”带过来，网页小伙伴页打开后直接弹出对应表单
    const openCompanion = useCallback((room = null) => {
        companionEntry.current = { userId: user.id, index: currentNavigationIndex() + 1 };
        return goPath(room === 'name' || room === 'edit' ? `/settings/companions?room=${room}` : '/settings/companions');
    }, [goPath, user?.id]);
    // 点地图底栏的小伙伴：iOS 打开原生主页并直接推入小伙伴页（返回先回到主页），其余平台打开小伙伴页
    const openCompanionFromMap = useCallback(() => {
        if (!user?.id) return undefined;
        if (supportsNativeProfile()) return goPath(`/users/${encodeURIComponent(user.id)}?page=companion`);
        return openCompanion();
    }, [goPath, openCompanion, user?.id]);
    // 时间线头像、熟悉的小伙伴、口味像你的小伙伴：点自己的回到自己的小伙伴页，点别人的进对方的小伙伴页
    const openRoom = useCallback((targetId) => {
        if (!targetId) return undefined;
        if (user && String(user.id) === String(targetId)) return goPath('/settings/companions');
        return goPath(`/users/${encodeURIComponent(targetId)}/room`);
    }, [goPath, user?.id]);
    const backFromCompanion = useCallback(() => {
        if (companionEntry.current?.userId === user?.id && companionEntry.current?.index === currentNavigationIndex()) {
            window.history.back();
        } else {
            goPath(user ? `/users/${encodeURIComponent(user.id)}` : '/', { replace: true });
        }
    }, [goPath, user?.id]);
    const openProfileCommunity = useCallback(() => {
        if (user?.id) goPath(`/users/${encodeURIComponent(user.id)}?tab=community`);
    }, [goPath, user?.id]);
    const openProfileList = useCallback(async (kind, userId, name) => {
        if (!userId) return;
        await goPath('/', { replace: true });
        if (getCurrentPath() === '/') setProfileListRequest({ kind, user: { id: userId, name } });
    }, [goPath]);
    const openSettingsFromProfile = useCallback(() => {
        if (!user) return false;
        settingsOverProfile.current = { userId: String(user.id), index: currentNavigationIndex() + 1 };
        goPath('/settings');
        return true;
    }, [goPath, user?.id]);
    const backFromSettings = useCallback(() => {
        const entry = settingsOverProfile.current;
        if (!(entry && entry.index === currentNavigationIndex() && canGoBack())) return goPath('/');
        // 等回到主页的这一帧渲染完再交回原生设置的会话：先交回的话设置会被当成“打不开”而换成网页设置，连带把主页收起
        return new Promise((resolve) => {
            const done = () => {
                if (settingsBackWaiter.current === done) settingsBackWaiter.current = null;
                resolve();
            };
            settingsBackWaiter.current = done;
            setTimeout(done, 1500);
            window.history.back();
        });
    }, [goPath]);
    useEffect(() => {
        if (pathname !== '/settings') settingsBackWaiter.current?.();
        // 进了网页子页（主题皮肤、手机号）主页已经收起：侧滑回到设置时层级编号又对得上，不清掉会在设置页底下重开主页
        if (pathname.startsWith('/settings/')) settingsOverProfile.current = null;
    }, [pathname]);
    // 原生住民设置叠在原生主页之上：同一个 NativeProfileHost 保持挂载，主页会话不中断
    const stackedProfileId = nativeSettingsActive && settingsOverProfile.current
        && settingsOverProfile.current.index === currentNavigationIndex()
        && String(user?.id) === settingsOverProfile.current.userId && supportsNativeProfile()
        ? settingsOverProfile.current.userId : null;
    const nativeProfileHostId = nativeProfileActive ? profileUserId : stackedProfileId;
    const handleProfileAction = useCallback((action, userId, name) => {
        if (action === 'favorites' || action === 'my-locations') return openProfileList(action, userId, name);
        if (!user || !token || String(user.id) !== String(userId)) return;
        if (action === 'settings') return goPath('/settings');
        if (action === 'companion') return openCompanion();
        if (action === 'companionName') return openCompanion('name');
        if (action === 'companionEdit') return openCompanion('edit');
        if (action === 'logout') return handleLogout();
    }, [goPath, handleLogout, openCompanion, openProfileList, token, user?.id]);
    useEffect(() => {
        if (showProfileFavorites) void openProfileList('favorites', profileUserId);
    }, [openProfileList, profileUserId, showProfileFavorites]);
    const backFromProfile = useCallback(() => {
        if (canGoBack()) window.history.back();
        else goPath('/');
    }, [goPath]);
    const authFromDinner = (create, id, key = '') => {
        if (create) goPath('/dinners/new', { replace: true });
        // 私密聚餐：登录回来仍要带着分享密钥，否则还没加入的人会打不开
        else if (id) goPath(`/dinners/${id}${key ? `?key=${encodeURIComponent(key)}` : ''}`, { replace: true });
        setShowAuth(true);
    };
    const backFromProfileTab = () => {
        if (canGoBack()) window.history.back();
        else goPath(`/users/${encodeURIComponent(profileUserId)}`, { replace: true });
    };
    const siteNoticeVisible = !!(siteNotice && String(siteNotice.id) !== String(dismissedNoticeId || ''));
    // 展会：入口在这里（避让公告），面板由地图渲染（iOS 原生控件接管时为原生面板，随机美食以展会地点为中心）
    const { exhibitions, exhibition: stackExhibition } = useExhibitions(BACKEND_URL, showMapPage);
    const [selectedExhibitionId, setSelectedExhibitionId] = useState(null);
    const exhibition = exhibitions.find(item => item.id === selectedExhibitionId) || null;
    const [exhibitionOpen, setExhibitionOpen] = useState(false);
    const closeExhibition = useCallback(() => setExhibitionOpen(false), []);
    // iPad 原生按钮组在右上角的位置（MapUI 回传，其他布局为 null）：展会入口排在它下面，公告给它留出宽度
    const [mapButtonsRect, setMapButtonsRect] = useState(null);
    const noticeWidth = showMapPage ? noticeBesideButtons(mapButtonsRect) : undefined;
    useEffect(() => {
        if (!exhibition || !showMapPage) setExhibitionOpen(false);
    }, [exhibition, showMapPage]);

    useLayoutEffect(() => {
        if (typeof window === 'undefined') return;

        const updateNoticeLayout = () => {
            const isMobile = window.matchMedia ? window.matchMedia('(max-width: 768px)').matches : (window.innerWidth <= 768);
            if (!siteNoticeVisible) {
                setNoticeLayout((prev) => {
                    const nextBanTop = siteNoticeVisible ? 84 : 12;
                    if (prev.top === 12 && prev.banTop === nextBanTop) return prev;
                    return { top: 12, banTop: nextBanTop };
                });
                return;
            }

            const authRect = authPanelRef.current ? authPanelRef.current.getBoundingClientRect() : null;
            const noticeRect = siteNoticeRef.current ? siteNoticeRef.current.getBoundingClientRect() : null;

            let nextTop = 12;
            let nextBanTop = 84;

            if (authRect && noticeRect) {
                const horizontallyOverlaps = noticeRect.right > authRect.left && noticeRect.left < authRect.right;
                const verticallyOverlaps = noticeRect.bottom > authRect.top && noticeRect.top < authRect.bottom;
                if (horizontallyOverlaps && verticallyOverlaps) {
                    nextTop = Math.ceil(authRect.bottom + 8);
                }
            }

            if (siteNoticeRef.current) {
                const noticeHeight = Math.ceil(siteNoticeRef.current.getBoundingClientRect().height || 0);
                nextBanTop = Math.max(84, Math.ceil(nextTop + noticeHeight + 8));
            }

            setNoticeLayout((prev) => {
                if (prev.top === nextTop && prev.banTop === nextBanTop) return prev;
                return { top: nextTop, banTop: nextBanTop };
            });
        };

        updateNoticeLayout();

        const resizeObserver = typeof ResizeObserver !== 'undefined'
            ? new ResizeObserver(() => updateNoticeLayout())
            : null;
        if (resizeObserver) {
            if (authPanelRef.current) resizeObserver.observe(authPanelRef.current);
            if (siteNoticeRef.current) resizeObserver.observe(siteNoticeRef.current);
        }

        const onResize = () => updateNoticeLayout();
        window.addEventListener('resize', onResize);
        window.addEventListener('orientationchange', onResize);
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', onResize);
        }

        return () => {
            if (resizeObserver) resizeObserver.disconnect();
            window.removeEventListener('resize', onResize);
            window.removeEventListener('orientationchange', onResize);
            if (window.visualViewport) {
                window.visualViewport.removeEventListener('resize', onResize);
            }
        };
    }, [siteNoticeVisible, siteNotice, dismissedNoticeId, pathname]);

    const authValue = {
        token,
        setToken: (t) => { setToken(t); saveToken(t); },
        user,
        setUser,
        onRequireAuth: handleRequireAuth
    };

    // 系统返回（Android）：弹层自行登记更高优先级；这里处理页面层级——
    // 先回到应用内上一页，没有历史时回到上级页面，已在首页则交给系统（退到后台）。
    useBackHandler(true, () => {
        if (showSettingsCompanion) {
            backFromCompanion();
            return true;
        }
        if (canGoBack()) {
            window.history.back();
            return true;
        }
        let parent = null;
        if (pathname.startsWith('/settings/')) parent = '/settings';
        else if (showDinnerCreate || showDinnerDetail) parent = '/dinners';
        else if (pathname !== '/') parent = '/';
        if (!parent) return false;
        goPath(parent, { replace: true });
        return true;
    }, BACK_PRIORITY.PAGE, () => canGoBack() || pathname !== '/');

    // 离开住民设置后重置：下次进入重新尝试原生设置
    useEffect(() => {
        if (pathname !== '/settings') setNativeSettingsFailed(false);
    }, [pathname]);

    // 离开管理后台后重置：下次进入重新尝试原生后台
    useEffect(() => {
        if (pathname !== '/admin') setNativeAdminFailed(false);
    }, [pathname]);

    useEffect(() => {
        if (!showAnyDinnerPage) setNativeDinnerFailed(false);
    }, [showAnyDinnerPage]);

    // 离开所有住民主页后清除失败标记：下次进入同一位住民时重新尝试原生页
    useEffect(() => {
        if (!profileUserId) setNativeProfileFailedId(null);
    }, [profileUserId]);

    // 页面级可返回状态随路径变化：通知 iOS 侧滑是否接管左边缘
    useEffect(() => { refreshBackTarget(); }, [pathname]);

    // 通过应用链接（如分享的地点链接）打开 App 时跳转到对应页面
    useEffect(() => {
        const onOpenPath = (event) => {
            const path = event && event.detail && event.detail.path;
            if (path) goPath(path);
        };
        window.addEventListener('app:open-path', onOpenPath);
        return () => window.removeEventListener('app:open-path', onOpenPath);
    }, [goPath]);

    const dark = useDarkMode();
    const placeholderStyle = { minHeight: "var(--app-height, 100vh)", display: "flex", alignItems: "center", justifyContent: "center", color: 'var(--color-text-primary)', background: 'var(--color-bg-base)' };

    // 当前覆盖在地图之上的页面；null 表示地图页
    const renderPage = () => {
        if (nativeDinnerMode) return null;
        if (showDinnerList) return (
            <DinnerListPage
                backendUrl={BACKEND_URL}
                token={token}
                onGoCreate={() => {
                    if (!token) {
                        setShowAuth(true);
                        return;
                    }
                    goPath('/dinners/new');
                }}
                onOpenDetail={(id) => goPath(`/dinners/${id}`)}
            />
        );

        if (showDinnerCreate) return (
            <DinnerCreatePage
                backendUrl={BACKEND_URL}
                token={token}
                isAuth={isAuth}
                onRequireAuth={() => setShowAuth(true)}
                onCreated={(dinner) => goPath(`/dinners/${dinner.id}`)}
                onBackList={() => goPath('/dinners')}
                onGoHome={() => goPath('/')}
                onMapPickerOpenChange={setAuthPanelDisabled}
            />
        );

        if (dinnerSubpage?.page === 'card') return (
            <DinnerCardPage
                key={`card-${dinnerSubpage.id}`}
                backendUrl={BACKEND_URL}
                dinnerId={dinnerSubpage.id}
                token={token}
                onBack={() => backToDinner(dinnerSubpage.id)}
                onGoHome={() => goPath('/')}
                onRequireAuth={() => setShowAuth(true)}
            />
        );

        if (dinnerSubpage?.page === 'album') return (
            <DinnerAlbumPage
                key={`album-${dinnerSubpage.id}`}
                backendUrl={BACKEND_URL}
                dinnerId={dinnerSubpage.id}
                dinnerKey={albumKey}
                initialPhoto={albumPhoto}
                token={token}
                currentUserId={user && user.id}
                onOpenDinner={() => goPath(`/dinners/${dinnerSubpage.id}${albumKey ? `?key=${encodeURIComponent(albumKey)}` : ''}`)}
                onGoHome={() => goPath('/')}
                onOpenPlace={openPlaceOnMap}
                onOpenFeedback={openFeedback}
            />
        );

        if (showDinnerDetail) return (
            <DinnerDetailPage
                backendUrl={BACKEND_URL}
                dinnerId={dinnerId}
                dinnerKey={dinnerKey}
                initialProposal={dinnerProposal}
                onOpenPlace={openPlaceFromDinner}
                onOpenMemory={openDinnerMemory}
                onOpenFeedback={openFeedback}
                token={token}
                currentUserId={user && user.id}
                isAdmin={isAdmin}
                onRequireAuth={() => setShowAuth(true)}
                onBackList={() => goPath('/dinners')}
                onGoHome={() => goPath('/')}
            />
        );

        if (showPlaceList) return (
            <PlaceListPage backendUrl={BACKEND_URL} token={token} onOpenPlace={openPlaceOnMap} onBack={() => goPath('/')} />
        );

        if (showProfileCommunity) return (
            <ProfileCommunityPage key={`community-${profileUserId}`} backendUrl={BACKEND_URL} token={token} currentUser={user}
                onOpenProfile={openProfile} onBack={backFromProfileTab} />
        );
        if (showProfileFavorites) return null;
        if (showOtherRoom) return user && String(user.id) === roomUserId
            ? <CompanionSettings key={user.id} backendUrl={BACKEND_URL} token={token} userId={user.id}
                companion={companion.state} update={companion.update} enabled={companionEnabled} onEnabledChange={setCompanionEnabled}
                onOpenPlace={openPlaceOnMap} onOpenRoom={openRoom} />
            : (
                <OtherRoomPage
                    key={roomUserId}
                    backendUrl={BACKEND_URL}
                    token={token}
                    userId={roomUserId}
                    onOpenPlace={openPlaceOnMap}
                    onOpenRoom={openRoom}
                    onOpenProfile={openProfile}
                    onOpenFeedback={openFeedback}
                    onRequireAuth={() => setShowAuth(true)}
                    onBack={backFromProfile}
                />
            );
        if (profileUserId) return nativeProfileActive ? null : (
            <UserProfilePage
                key={profileUserId}
                backendUrl={BACKEND_URL}
                token={token}
                userId={profileUserId}
                currentUser={user}
                onOpenPlace={openPlaceOnMap}
                onOpenFeedback={openFeedback}
                onRequireAuth={() => setShowAuth(true)}
                onOpenCommunity={openProfileCommunity}
                onOpenRoom={openRoom}
                onAction={handleProfileAction}
                onBack={backFromProfile}
            />
        );

        if (showPosterExport) return (
            user ? (
                <PosterExportPage
                    backendUrl={BACKEND_URL}
                    token={token}
                    isAuth={isAuth}
                    onRequireAuth={() => setShowAuth(true)}
                    onMapPickerOpenChange={setAuthPanelDisabled}
                />
            ) : (
                <div style={placeholderStyle}>
                    {t('common:app.verifyingSession')}
                </div>
            )
        );

        if (showAdminPage) return nativeAdminMode ? null : (
            user ? (
                <AdminDashboard
                    user={user}
                    token={token}
                    backendUrl={BACKEND_URL}
                    onBackHome={() => goPath("/")}
                    onOpenPlace={(placeId) => goPath(`/?place=${encodeURIComponent(placeId)}`)}
                    onLogout={handleLogout}
                    onRequireAuth={handleRequireAuth}
                />
            ) : (
                <div style={placeholderStyle}>
                    {t('common:app.verifyingSession')}
                </div>
            )
        );

        if (showSettingsBase) return nativeSettingsActive ? null : (
            user ? (
                <Settings
                    user={user}
                    onBack={() => goPath("/")}
                    backendUrl={BACKEND_URL}
                    token={token}
                    onUpdateUser={handleLoginSuccess}
                    onLogout={handleLogout}
                    onOpenEditAvatar={() => goPath('/settings/avatar')}
                    onOpenEditUsername={() => goPath('/settings/username')}
                    onOpenEditPassword={() => goPath('/settings/password')}
                    onOpenEditPhone={() => goPath('/settings/phone')}
                    onOpenQQBot={() => goPath('/settings/qq-bot')}
                    onOpenPersonalize={() => goPath('/settings/personalize')}
                    onOpenThemes={() => goPath('/settings/themes')}
                    onOpenSkins={() => goPath('/settings/skins')}
                    nativeDisabled={nativeSettingsFailed}
                />
            ) : (
                <div style={placeholderStyle}>
                    {t('common:app.verifyingSession')}
                </div>
            )
        );

        if (showSettingsPhone) return (
            user ? (
                <EditPhone
                    user={user}
                    onBack={() => goPath('/settings')}
                    backendUrl={BACKEND_URL}
                    token={token}
                    onUpdateUser={handleLoginSuccess}
                />
            ) : (
                <div style={placeholderStyle}>
                    {t('common:app.verifyingSession')}
                </div>
            )
        );

        if (showSettingsQQBot) return (
            user ? (
                <EditQQBot
                    user={user}
                    onBack={() => goPath('/settings')}
                    backendUrl={BACKEND_URL}
                    token={token}
                    onUpdateUser={handleLoginSuccess}
                />
            ) : (
                <div style={placeholderStyle}>
                    {t('common:app.verifyingSession')}
                </div>
            )
        );

        if (showSettingsPassword) return (
            user ? (
                <EditPassword
                    user={user}
                    onBack={() => goPath('/settings')}
                    backendUrl={BACKEND_URL}
                    token={token}
                    onUpdateUser={handleLoginSuccess}
                />
            ) : (
                <div style={placeholderStyle}>
                    {t('common:app.verifyingSession')}
                </div>
            )
        );

        if (showSettingsPersonalize) return (
            user ? (
                <PersonalizeMap
                    user={user}
                    onBack={() => goPath('/settings')}
                    backendUrl={BACKEND_URL}
                    token={token}
                    onUpdateUser={handleLoginSuccess}
                />
            ) : (
                <div style={placeholderStyle}>
                    {t('common:app.verifyingSession')}
                </div>
            )
        );

        if (showSettingsThemes) return (
            user ? (
                <CustomThemes
                    user={user}
                    onBack={() => goPath('/settings')}
                    backendUrl={BACKEND_URL}
                    token={token}
                    onUpdateUser={handleLoginSuccess}
                />
            ) : (
                <div style={placeholderStyle}>
                    {t('common:app.verifyingSession')}
                </div>
            )
        );

        if (showSettingsSkins) return (
            user ? (
                <SkinSettings
                    user={user}
                    onBack={() => goPath('/settings')}
                    backendUrl={BACKEND_URL}
                    token={token}
                />
            ) : (
                <div style={placeholderStyle}>
                    {t('common:app.verifyingSession')}
                </div>
            )
        );

        if (showSettingsCompanion) return user ? <CompanionSettings key={user.id} backendUrl={BACKEND_URL} token={token} userId={user.id}
            companion={companion.state} update={companion.update} enabled={companionEnabled} onEnabledChange={setCompanionEnabled}
            onOpenPlace={openPlaceOnMap} onOpenRoom={openRoom} initialRoomAction={new URLSearchParams(routeSearch).get('room')} />
            : <div style={placeholderStyle}>{t('common:app.verifyingSession')}</div>;

        if (showSettingsEdit) return (
            user ? (
                <EditUsername
                    user={user}
                    onBack={() => goPath('/settings')}
                    backendUrl={BACKEND_URL}
                    token={token}
                    onUpdateUser={handleLoginSuccess}
                />
            ) : (
                <div style={{ minHeight: "var(--app-height, 100vh)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                    {t('common:app.verifyingSession')}
                </div>
            )
        );

        if (showSettingsAvatar) return (
            user ? (
                <EditAvatar
                    user={user}
                    onBack={() => goPath('/settings')}
                    backendUrl={BACKEND_URL}
                    token={token}
                    onUpdateUser={handleLoginSuccess}
                />
            ) : (
                <div style={{ minHeight: "var(--app-height, 100vh)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                    {t('common:app.verifyingSession')}
                </div>
            )
        );
        return null;
    };
    const currentPage = renderPage();
    const navigationIndex = currentNavigationIndex();
    // 从同好或地点列表打开原生主页时保留网页，侧滑取消或返回后仍在原来的列表位置。
    const previousWebPage = webPageUnderProfile.current;
    const coveredWebPage = nativeProfileActive && previousWebPage?.index === navigationIndex - 1 ? previousWebPage : null;
    const pageElement = coveredWebPage?.element ?? currentPage;
    const pagePath = coveredWebPage?.path ?? pathname;
    const pageKey = pageElement ? pagePath : null;
    useLayoutEffect(() => {
        // 住民设置叠在主页上时不算离开主页：返回主页后仍保留主页底下的网页（如地点列表）
        if (!nativeProfileActive && !stackedProfileId) {
            webPageUnderProfile.current = currentPage ? { element: currentPage, path: pathname, index: navigationIndex } : null;
        }
    }, [currentPage, nativeProfileActive, stackedProfileId, navigationIndex, pathname]);
    // 层级方向：更深为 push，更浅为 pop（返回）
    if (lastPathRef.current !== pathname) {
        pageDirectionRef.current = navigationDirection(lastPathRef.current, pathname);
        lastPathRef.current = pathname;
    }
    const pageDirection = pageDirectionRef.current;
    // 主地图常驻：子页面完全进入后才隐藏地图，转场途中地图保持可见
    const mapHidden = !showMapPage && !nativeSettingsActive && !mapBackPreview && mapCovered;

    return (
        <MotionProvider>
        <OverlayHost>
        <AuthProvider value={authValue}>
            <TipsProvider>
                <ConfirmProvider>
                    <AppFrame style={{
                        // 安全区：App 全屏 WebView 会延伸到状态栏/刘海下方，顶部与左右让出系统区域；
                        // 底部仍由各面板按 env(safe-area-inset-bottom) 自行处理。普通桌面与竖屏 Safari 下这些值为 0。
                        position: 'fixed',
                        left: 'var(--safe-left, 0px)',
                        right: 'var(--safe-right, 0px)',
                        top: 'calc(var(--app-offset-top, 0px) + var(--safe-top, 0px))',
                        height: "calc(var(--app-height, 100vh) - var(--safe-top, 0px))",
                        overflow: 'hidden',
                        overscrollBehavior: 'none'
                    }}>
                        <BanNotice style={{ ...noticeWidth, ...(siteNoticeVisible && { top: noticeLayout.banTop + 55 }) }} />
                        {siteNoticeVisible && (
                            <Notice
                                ref={siteNoticeRef}
                                title={siteNotice.title}
                                backgroundColor={getNoticeColorOption(siteNotice.color_key).background}
                                canClose
                                onClose={() => {
                                    const nextId = String(siteNotice.id);
                                    setDismissedNoticeId(nextId);
                                    try { localStorage.setItem('dismissed_notice_id', nextId); } catch (e) { }
                                }}
                                zIndex={1700}
                                style={{ top: noticeLayout.top + 55, zIndex: 1700, ...noticeWidth }}
                            >
                                <div style={{ whiteSpace: 'pre-wrap' }}>{siteNotice.content}</div>
                            </Notice>
                        )}
                        {showMapPage && <MapExhibition exhibition={stackExhibition} exhibitions={exhibitions} open={exhibitionOpen}
                            selectedId={selectedExhibitionId} onSwitch={item => setSelectedExhibitionId(item.id)}
                            onOpen={item => { setSelectedExhibitionId(item.id); setExhibitionOpen(true); }}
                            backendUrl={BACKEND_URL} noticeRef={siteNoticeRef} noticeVisible={siteNoticeVisible} noticeTop={noticeLayout.top + 55} buttons={mapButtonsRect} />}
                        <div style={{ display: mapHidden ? 'none' : 'block', width: '100%', height: '100%' }} aria-hidden={showMapPage ? undefined : true} inert={showMapPage ? undefined : 'true'}>
                            <MapView
                                backendUrl={BACKEND_URL}
                                routeSearch={routeSearch}
                                token={token}
                                isAuthenticated={isAuth}
                                isAdmin={isAdmin}
                                onRequireAuth={() => setShowAuth(true)}
                                onOpenDinners={() => goPath('/dinners')}
                                onOpenJourney={openJourney}
                                companion={isAuth && showMapPage && !profileUserId && companionEnabled && !companion.state.pending && user?.map_settings?.companion_roaming !== false ? companion.state : null}
                                onOpenCompanion={openCompanionFromMap}
                                onOpenAdmin={() => goPath('/admin')}
                                onOpenPosterExport={() => {
                                    if (!isAuth) {
                                        setShowAuth(true);
                                        return;
                                    }
                                    goPath('/posters/new');
                                }}
                                onOpenFeedback={openFeedback}
                                onOpenPlaceList={() => goPath('/places')}
                                onOpenProfile={openProfile}
                                desktopHeaderMenu={desktopHeaderMenu}
                                randomFoodRequestId={randomFoodRequestId}
                                alongRouteRequestId={alongRouteRequestId}
                                profileListRequest={pathname === '/' ? profileListRequest : null}
                                onboardingRequestId={onboardingRequestId}
                                exhibition={exhibition}
                                exhibitionOpen={exhibitionOpen}
                                onButtonsRectChange={setMapButtonsRect}
                                onCloseExhibition={closeExhibition}
                                mapPageActive={showMapPage || nativeSettingsActive}
                                nativeOverlayActive={!!nativeProfileHostId || nativeAdminActive || nativeJourneyActive || nativeDinnerActive}
                                mapPreviewActive={mapBackPreview}
                            />
                        </div>

                        <PageTransition pageKey={pageKey} direction={pageDirection} onCoveredChange={setMapCovered} coveredByNative={!!coveredWebPage}>
                            {pageElement && <RoutePageShell path={pagePath} onNavigate={goPath}
                                onBack={pagePath === '/settings/companions' ? backFromCompanion : undefined}>{pageElement}</RoutePageShell>}
                        </PageTransition>

                        {nativeDinnerActive && <NativeDinnerHost
                            backendUrl={BACKEND_URL} token={token} dinnerId={dinnerId} dinnerKey={dinnerKey} create={showDinnerCreate}
                            proposal={dinnerProposal} onOpenPlace={openPlaceFromDinner} onOpenMemory={openDinnerMemory} onOpenFeedback={openFeedback}
                            currentUserId={user?.id} isAdmin={isAdmin} dark={dark} themeColor={getThemeColor()}
                            onBack={backFromProfile} onAuth={authFromDinner} onUnavailable={() => setNativeDinnerFailed(true)}
                        />}

                        {/* 原生住民设置：不占网页页面，只负责驱动原生设置页与执行它交回的账号请求 */}
                        {nativeSettingsActive && (
                            <Settings
                                user={user}
                                onBack={backFromSettings}
                                backendUrl={BACKEND_URL}
                                token={token}
                                onUpdateUser={handleLoginSuccess}
                                onLogout={handleLogout}
                                onOpenEditAvatar={() => goPath('/settings/avatar')}
                                onOpenEditUsername={() => goPath('/settings/username')}
                                onOpenEditPassword={() => goPath('/settings/password')}
                                onOpenEditPhone={() => goPath('/settings/phone')}
                                onOpenQQBot={() => goPath('/settings/qq-bot')}
                                onOpenPersonalize={() => goPath('/settings/personalize')}
                                onOpenThemes={() => goPath('/settings/themes')}
                                onOpenSkins={() => goPath('/settings/skins')}
                                headless
                                onNativeUnavailable={() => setNativeSettingsFailed(true)}
                            />
                        )}

                        {/* 原生住民主页：不占网页页面，地图留在下方；屏蔽 / 偏好 / 小组件请求仍由网页执行。
                            同好、小伙伴是主页里推入的原生二级页；住民设置叠在主页之上时主页保持挂载 */}
                        {nativeProfileHostId && (
                            <NativeProfileHost
                                userId={nativeProfileHostId}
                                initialPage={nativeRoomPath ? (selfProfile ? 'companion' : 'room') : (selfProfile && profileSearch.get('page') === 'companion' ? 'companion' : null)}
                                backendUrl={BACKEND_URL}
                                token={token}
                                currentUser={user}
                                dark={dark}
                                themeColor={getThemeColor()}
                                companion={companion.state}
                                companionEnabled={companionEnabled}
                                onCompanionUpdate={companion.update}
                                onCompanionEnabledChange={setCompanionEnabled}
                                onBack={backFromProfile}
                                onOpenPlace={openPlaceOnMap}
                                onOpenCommunity={openProfileCommunity}
                                onOpenSettings={openSettingsFromProfile}
                                onAction={handleProfileAction}
                                onOpenFeedback={openFeedback}
                                onRequireAuth={() => setShowAuth(true)}
                                onUnavailable={() => setNativeProfileFailedId(nativeProfileHostId)}
                            />
                        )}

                        {/* 原生管理后台：不占网页页面，权限与请求仍由网页执行 */}
                        {nativeAdminActive && (
                            <NativeAdminHost
                                backendUrl={BACKEND_URL}
                                token={token}
                                user={user}
                                dark={dark}
                                onBack={() => goPath("/")}
                                onOpenPlace={openPlaceOnMap}
                                onRequireAuth={() => setShowAuth(true)}
                                onUnavailable={() => setNativeAdminFailed(true)}
                            />
                        )}

                        {/* 原生日记 · 同好：网页构建页面模型与执行请求，原生只负责界面 */}
                        {nativeJourneyActive && (
                            <NativeJourneyHost
                                key={nativeJourneySession}
                                open={nativeJourneyActive}
                                backendUrl={BACKEND_URL}
                                token={token}
                                user={user}
                                dark={dark}
                                onClose={() => setNativeJourneyOpen(false)}
                                onOpenPlace={(placeId) => { setNativeJourneyOpen(false); openPlaceOnMap(placeId); }}
                                onOpenFeedback={(prefill) => { setNativeJourneyOpen(false); openFeedback(prefill); }}
                                onShowMap={(journey) => {
                                    setNativeJourneyOpen(false);
                                    window.dispatchEvent(new CustomEvent('journey:show-map', { detail: { journey } }));
                                }}
                                onOpenShare={(journeyId) => {
                                    setNativeJourneyOpen(false);
                                    window.dispatchEvent(new CustomEvent('journey:open-share', { detail: { journeyId } }));
                                }}
                                onRequireAuth={() => setShowAuth(true)}
                                onUnavailable={() => {
                                    setNativeJourneyOpen(false);
                                    setNativeJourneyFailed(true);
                                    window.dispatchEvent(new CustomEvent('journey:open-workspace'));
                                }}
                            />
                        )}

                        <AuthPanel
                            ref={authPanelRef}
                            user={user}
                            isAuth={isAuth}
                            isAdmin={isAdmin}
                            onOpenAuth={() => setShowAuth(true)}
                            onOpenAdmin={() => goPath("/admin")}
                            onOpenDinners={() => goPath('/dinners')}
                            onOpenPosterExport={() => goPath('/posters/new')}
                            onGoHome={() => goPath("/")}
                            onMenuOpenChange={setDesktopHeaderMenu}
                            onOpenRandomFood={showMapPage ? () => setRandomFoodRequestId((id) => id + 1) : undefined}
                            onOpenAlongRoute={showMapPage ? () => setAlongRouteRequestId((id) => id + 1) : undefined}
                            onOpenGuide={showMapPage ? () => setOnboardingRequestId((id) => id + 1) : undefined}
                            onOpenFeedback={openFeedback}
                            onOpenPlaceList={() => goPath('/places')}
                            onOpenProfile={user ? () => openProfile(user.id) : undefined}
                            pathname={pathname}
                            backendUrl={BACKEND_URL}
                            interactionDisabled={authPanelDisabled}
                        />

                        <FeedbackHost
                            open={feedbackOpen && isAuth}
                            prefill={feedbackPrefill}
                            onClose={closeFeedback}
                            backendUrl={BACKEND_URL}
                            token={token}
                            onRequireAuth={() => setShowAuth(true)}
                        />

                        {/* App 启动时检查更新（只在 Android / iOS App 内） */}
                        <AppUpdatePrompt backendUrl={BACKEND_URL} />

                        <AuthModal
                            open={showAuth}
                            backendUrl={BACKEND_URL}
                            onLoginSuccess={handleLoginSuccess}
                            onClose={handleAuthClose}
                        />
                    </AppFrame>
                    {/* Android 弹出系统定位授权时顶部的用途说明 */}
                    <LocationPermissionNotice />
                </ConfirmProvider>
            </TipsProvider>
        </AuthProvider>
        </OverlayHost>
        </MotionProvider>
    );
}
