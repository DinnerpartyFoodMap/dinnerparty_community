import React, { forwardRef, useEffect, useLayoutEffect, useRef, useState } from 'react';
import '../../map/badges.css';
import Button from "../../components/primitives/Button";
import defaultAvatar from "../../img/default.png";
import { DEFAULT_DARK_PRIMARY, DEFAULT_PRIMARY, isDarkMode, pickContrastTextColor } from "../../theme/theme";
import useMediaQuery from "../../hooks/useMediaQuery";
import { APP_VERSION, getPlatform } from "../../platform/env";
import AnchoredPopover from "../../components/overlay/AnchoredPopover";
import { t } from "../../i18n/index.js";
import { chooseLanguage } from "../../components/overlay/chooseLanguage.js";
import LegalLinks from '../../auth/components/LegalLinks.jsx';
import { resolveAvatarUrl } from '../../auth/avatarUrl.js';
import SkinAvatarFrame, { useSkinDefaultAvatar } from '../../skins/SkinAvatar';
import { preserveJourneyBeforeLeave } from '../../journey/navigation';
import { attentionPlaceCount } from '../../places/placeModeration';
import { imageModerationOpenCount } from '../../admin/imageModerationModel';

const AuthPanel = forwardRef(function AuthPanel({ user, isAuth, isAdmin, onOpenAuth, onOpenAdmin, onOpenDinners, onOpenPosterExport, onOpenRandomFood, onOpenAlongRoute, onOpenGuide, onOpenFeedback, onOpenPlaceList, onOpenProfile, onGoHome, onMenuOpenChange, pathname, backendUrl, interactionDisabled = false }, forwardedRef) {
    // 自己有需要处理的地点（被 AI 拦下或被驳回）：头像上的小红点
    const rejectedCount = attentionPlaceCount(user);
    // 管理员有待处理的违规图片：“更多”按钮和管理后台入口带小红点
    const adminAttention = isAuth && isAdmin ? imageModerationOpenCount(user) : 0;
    const [moreOpen, setMoreOpen] = useState(false);
    const [showUsername, setShowUsername] = useState(true);
    const [showTitle, setShowTitle] = useState(true);
    const [themeColor, setThemeColor] = useState(() => isDarkMode() ? DEFAULT_DARK_PRIMARY : DEFAULT_PRIMARY);
    const isMobile = useMediaQuery('(max-width: 640px)');
    const rootRef = useRef(null);
    const userAnchorRef = useRef(null);
    const moreAnchorRef = useRef(null);
    const expandedUserProbeRef = useRef(null);
    const accountDefaultAvatar = useSkinDefaultAvatar(defaultAvatar);

    useLayoutEffect(() => {
        onMenuOpenChange?.(!isMobile && moreOpen ? 'more' : null);
    }, [isMobile, moreOpen, onMenuOpenChange]);

    const assignRef = (node) => {
        rootRef.current = node;
        if (typeof forwardedRef === 'function') forwardedRef(node);
        else if (forwardedRef) forwardedRef.current = node;
    };

    useEffect(() => {
        if (interactionDisabled) {
            setMoreOpen(false);
        }
    }, [interactionDisabled]);

    useLayoutEffect(() => {
        if (isMobile || pathname !== '/') {
            setShowUsername(true);
            setShowTitle(true);
            return undefined;
        }

        let active = true;

        const getVisibleSearchBar = () => Array.from(document.querySelectorAll('[data-map-search-bar]')).find((element) => {
            const rect = element.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
        });

        const updateCollisions = () => {
            if (!active) return;
            const searchBar = getVisibleSearchBar();
            if (!searchBar) {
                setShowUsername(true);
                setShowTitle(true);
                return;
            }

            const searchRect = searchBar.getBoundingClientRect();
            const userAnchorRect = userAnchorRef.current?.getBoundingClientRect();
            const expandedUserRect = expandedUserProbeRef.current?.getBoundingClientRect();

            const usernameWouldCollide = !!(
                isAuth &&
                userAnchorRect &&
                expandedUserRect &&
                userAnchorRect.left + expandedUserRect.width >= searchRect.left
            );
            setShowUsername(!usernameWouldCollide);

            const userControlRight = userAnchorRect && expandedUserRect
                ? userAnchorRect.left + (usernameWouldCollide ? 44 : expandedUserRect.width)
                : null;
            const userControlGap = userControlRight == null
                ? Number.POSITIVE_INFINITY
                : searchRect.left - userControlRight;
            setShowTitle(!(isAuth && userControlGap < 120));
        };

        updateCollisions();
        window.addEventListener('resize', updateCollisions);

        const searchBar = getVisibleSearchBar();
        const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(updateCollisions) : null;
        [rootRef.current, searchBar, expandedUserProbeRef.current].forEach((element) => {
            if (element) resizeObserver?.observe(element);
        });

        document.fonts?.ready?.then(updateCollisions).catch(() => {});

        return () => {
            active = false;
            window.removeEventListener('resize', updateCollisions);
            resizeObserver?.disconnect();
        };
    }, [isMobile, isAuth, pathname, user?.username]);

    useEffect(() => {
        const resolveColor = () => {
            let color = user?.map_settings?.theme_color || '';
            if (!color) {
                try { color = JSON.parse(window.localStorage.getItem('map_settings') || '{}').theme_color || ''; } catch (e) { }
            }
            setThemeColor(color || (isDarkMode() ? DEFAULT_DARK_PRIMARY : DEFAULT_PRIMARY));
        };
        resolveColor();
        const onThemeChange = (event) => setThemeColor(event?.detail?.color || (isDarkMode() ? DEFAULT_DARK_PRIMARY : DEFAULT_PRIMARY));
        window.addEventListener('themechange', onThemeChange);
        return () => window.removeEventListener('themechange', onThemeChange);
    }, [user]);

    if (isMobile || (getPlatform() === 'ios' && pathname !== '/')) return <div ref={assignRef} style={{ display: 'none' }} />;

    const currentPath = pathname || window.location.pathname;
    const isOnAdmin = currentPath === '/admin';
    const isOnDinners = currentPath.startsWith('/dinners');
    const isOnPosterExport = currentPath === '/posters/new';
    const divider = <div style={{ height: 1, background: 'var(--color-border)' }} />;
    const menuStyle = { minWidth: 210, padding: 8 };
    const itemProps = { role: 'menuitem' };

    return (
        <header
            ref={assignRef}
            data-map-occluder=""
            style={{
                position: 'absolute',
                left: 0,
                right: 0,
                top: 0,
                height: 64,
                zIndex: 1800,
                padding: '0 8px',
                boxSizing: 'border-box',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 16,
                background: 'color-mix(in srgb, var(--color-bg-surface) 92%, transparent)',
                borderBottom: '1px solid var(--color-border)',
                boxShadow: 'var(--shadow-sm)',
                backdropFilter: 'blur(14px)'
            }}
        >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {!isAuth && (
                    <Button
                        data-tour="account"
                        onClick={onOpenAuth}
                        disabled={interactionDisabled}
                        style={{ minHeight: 38, padding: '7px 13px', borderRadius: 999, background: themeColor, color: pickContrastTextColor(themeColor), fontWeight: 700 }}
                    >
                        {t('auth:panel.login')}
                    </Button>
                )}
                {isAuth && user && (
                    <div ref={userAnchorRef} style={{ position: 'relative' }}>
                        <Button
                            data-tour="account"
                            onClick={() => {
                                if (interactionDisabled) return;
                                setMoreOpen(false);
                                onOpenProfile?.();
                            }}
                            aria-label={t('map:ui.myProfile')}
                            style={{
                                maxWidth: 180,
                                width: showUsername ? 'auto' : 44,
                                height: 44,
                                padding: showUsername ? '3px 11px 3px 3px' : 3,
                                borderRadius: 999,
                                border: `2px solid ${themeColor}`,
                                background: 'var(--color-bg-surface)',
                                color: 'var(--color-text-primary)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                justifyContent: showUsername ? 'flex-start' : 'center',
                                gap: 7
                            }}
                        >
                            <span style={{ position: 'relative', display: 'inline-flex', flexShrink: 0 }}>
                                <SkinAvatarFrame size={32}>
                                    <img src={resolveAvatarUrl(user, backendUrl, { defaultUrl: user.avatar || accountDefaultAvatar })} alt={user.username || t('common:label.avatar')} style={{ width: 32, height: 32, flexShrink: 0, borderRadius: '50%', objectFit: 'cover' }} />
                                </SkinAvatarFrame>
                                {rejectedCount > 0 && <span aria-hidden="true" className="fm-red-dot fm-red-dot--corner" />}
                            </span>
                            {showUsername && <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 700 }}>{user.username}</span>}
                        </Button>

                        <div ref={expandedUserProbeRef} aria-hidden="true" style={{ position: 'fixed', left: -10000, top: 0, visibility: 'hidden', pointerEvents: 'none' }}>
                            <Button tabIndex={-1} style={{ maxWidth: 180, height: 44, padding: '3px 11px 3px 3px', borderRadius: 999, border: `2px solid ${themeColor}`, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                                <span style={{ width: 32, height: 32, flexShrink: 0 }} />
                                <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 700 }}>{user.username}</span>
                            </Button>
                        </div>

                    </div>
                )}
                <a
                    href="/home"
                    className="fm-button fm-button--secondary fm-pressable"
                    onClick={async (event) => {
                        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                        const { href } = event.currentTarget;
                        event.preventDefault();
                        if (await preserveJourneyBeforeLeave()) window.location.assign(href);
                    }}
                    style={{ border: 0, background: 'transparent', color: 'var(--color-text-primary)', padding: '8px', textAlign: 'left', textDecoration: 'none' }}
                >
                    <span style={{ display: 'block', fontSize: 17, fontWeight: 700, lineHeight: 1.1 }}>{t('common:app.name')}</span>
                </a>
            </div>

            <div ref={moreAnchorRef} style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 8 }}>
                <Button
                    data-tour="more"
                    onClick={() => { if (!interactionDisabled) setMoreOpen((value) => !value); }}
                    aria-haspopup="menu"
                    aria-expanded={moreOpen}
                    style={{ position: 'relative', width: 44, height: 44, fontSize: 15, padding: 0, borderRadius: '50%', border: '1px solid var(--color-border)', background: 'var(--color-bg-overlay)', color: 'var(--color-text-primary)' }}
                >
                    <span className="material-symbols-outlined">more_horiz</span>
                    {adminAttention > 0 && <span aria-hidden="true" className="fm-red-dot" style={{ position: 'absolute', top: 6, right: 6, pointerEvents: 'none' }} />}
                </Button>
                <AnchoredPopover open={moreOpen} onClose={() => setMoreOpen(false)} anchorRef={moreAnchorRef} placement="bottom-end" label={t('auth:panel.moreMenu')} style={menuStyle}>
                        {onOpenAlongRoute && <Button variant="menu" full {...itemProps} onClick={() => { setMoreOpen(false); onOpenAlongRoute(); }}>{t('map:ui.alongRoute')}</Button>}
                        {onOpenRandomFood && (
                            <>
                                <Button variant="menu" full {...itemProps} onClick={() => { setMoreOpen(false); onOpenRandomFood(); }}>
                                    {t('auth:panel.randomFood')}
                                </Button>
                                {divider}
                            </>
                        )}
                        {onOpenDinners && (
                            <>
                                <Button variant="menu" full {...itemProps} onClick={() => { setMoreOpen(false); isOnDinners ? onGoHome?.() : onOpenDinners?.(); }}>
                                    {isOnDinners ? t('common:action.backToMap') : t('auth:panel.dinners')}
                                </Button>
                                {divider}
                            </>
                        )}
                        {isAuth && (
                            <>
                                <Button variant="menu" full {...itemProps} onClick={() => { setMoreOpen(false); isOnPosterExport ? onGoHome?.() : onOpenPosterExport?.(); }}>{isOnPosterExport ? t('common:action.backToMap') : t('auth:panel.posterExport')}</Button>
                                {divider}
                            </>
                        )}
                        {isAuth && (isAdmin || isOnAdmin) && (
                            <>
                                <Button variant="menu" full {...itemProps} onClick={() => { setMoreOpen(false); isOnAdmin ? onGoHome?.() : onOpenAdmin?.(); }}>{isOnAdmin ? t('common:action.backToMap') : t('auth:panel.admin')}{!isOnAdmin && adminAttention > 0 && <span aria-hidden="true" className="fm-red-dot" style={{ marginLeft: 8 }} />}</Button>
                                {divider}
                            </>
                        )}
                        {onOpenGuide && (
                            <>
                                <Button variant="menu" full {...itemProps} onClick={() => { setMoreOpen(false); onOpenGuide(); }}>
                                    {t('auth:panel.guide')}
                                </Button>
                                {divider}
                            </>
                        )}
                        {onOpenFeedback && (
                            <>
                                <Button variant="menu" full {...itemProps} onClick={() => { setMoreOpen(false); onOpenFeedback(); }}>
                                    {t('feedback:menuEntry')}
                                </Button>
                                {divider}
                            </>
                        )}
                        <Button variant="menu" full {...itemProps} onClick={() => { setMoreOpen(false); chooseLanguage(); }}>
                            {t('common:language.menuEntry')}
                        </Button>
                        {divider}
                        <div style={{ padding: '9px 12px', fontSize: 13 }}>
                            <div style={{ fontWeight: 700 }}>{t('auth:panel.about')}</div>
                            <div style={{ marginTop: 4, color: 'var(--color-text-secondary)' }}>v{APP_VERSION}</div>
                            <LegalLinks style={{ display: 'block', marginTop: 8 }} linkStyle={{ color: 'var(--color-text-primary)' }} onOpen={() => setMoreOpen(false)} />
                        </div>
                </AnchoredPopover>
            </div>
        </header>
    );
});

export default AuthPanel;
