import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import ScrollableView from '../components/layout/ScrollableView';
import Button from '../components/primitives/Button';
import PageHeading from '../components/layout/PageHeading';
import { useTips } from '../components/feedback/Tips';
import { useConfirm } from '../components/feedback/Confirm';
import TasteRadar from './TasteRadar';
import { axisLabel, normalizeTaste, SELF_LEVELS, selfLevelLabel, axisValueWord } from './tasteAxes';
import { hiddenProfileWidgets, HIDEABLE_PROFILE_WIDGETS, PROFILE_WIDGET_KINDS, profileRejectedPlaceCount, profileWidgetEmpty, profileWidgetTitle } from './profileViewModel';
import { fetchUserProfile, likeUserProfile, saveFavoriteVisibility, saveProfileWidgets, saveTasteLevel, setUserBlocked, setUserFollowing } from '../api/client';
import AnchoredPopover from '../components/overlay/AnchoredPopover';
import { materialIcon } from '../platform/iconRegistry.js';
import { userReportPrefill } from '../feedback/feedbackTypes';
import { formatAverage, ratingTierFor, tierForAverage, tierLabel } from '../places/rating';
import { imageThumbnailUrl } from '../platform/runtimeConfig';
import { getThemeColor, DEFAULT_PRIMARY } from '../theme/theme';
import defaultAvatar from '../img/default.png';
import { resolveAvatarUrl } from '../auth/avatarUrl.js';
import { t } from '../i18n/index.js';
import './profile.css';

export default function UserProfilePage({ backendUrl, token, userId, currentUser, onOpenPlace, onOpenFeedback, onRequireAuth, onOpenCommunity, onOpenRoom, onAction, onBack }) {
    const showTip = useTips();
    const confirm = useConfirm();
    const accent = getThemeColor() || DEFAULT_PRIMARY;
    const [profile, setProfile] = useState(null);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);
    const [selectedAxis, setSelectedAxis] = useState(null);
    const [editingWidgets, setEditingWidgets] = useState(null);
    const [busy, setBusy] = useState(false);
    const [moreOpen, setMoreOpen] = useState(false);
    const [moreBelow, setMoreBelow] = useState(false);
    const headerRef = useRef(null);
    const moreAnchor = useRef(null);
    const viewerContext = useRef(null);
    const loadRequest = useRef(null);
    const mounted = useRef(true);
    viewerContext.current = `${backendUrl}:${userId}:${token || ''}`;
    useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);

    const load = useCallback(async () => {
        loadRequest.current?.abort();
        const controller = new AbortController();
        loadRequest.current = controller;
        setLoading(true);
        setError('');
        try {
            const data = await fetchUserProfile(backendUrl, userId, { token, signal: controller.signal });
            if (!controller.signal.aborted) setProfile(data);
        } catch (e) {
            if (!controller.signal.aborted) setError(e.status === 404 ? t('profile:notFound') : (e.message || t('profile:loadFailed')));
        } finally {
            if (!controller.signal.aborted) setLoading(false);
        }
    }, [backendUrl, userId, token]);

    useEffect(() => {
        setBusy(false); setMoreOpen(false); setProfile(null);
        load();
        return () => loadRequest.current?.abort();
    }, [load]);

    useLayoutEffect(() => {
        const header = headerRef.current;
        const more = moreAnchor.current;
        if (!header || !more) { setMoreBelow(false); return; }
        const name = header.querySelector('.fm-profile__name');
        const avatar = header.querySelector('.fm-profile__avatar');
        const like = header.querySelector('.fm-profile__like');
        // 「更多」只算图标的最小宽度（换行后它会带上文字）；自己主页的「同好」一直带文字，按图标 + 文字本身的宽度算，
        // 不用按钮的实际宽度（换行后按钮占满一行，用它算会来回跳）
        const controlWidth = () => {
            const style = getComputedStyle(more);
            if (!more.classList.contains('fm-profile__community')) return parseFloat(style.minWidth) || 44;
            const items = Array.from(more.children);
            return items.reduce((sum, item) => sum + item.getBoundingClientRect().width, 0)
                + (parseFloat(style.columnGap) || 0) * Math.max(0, items.length - 1)
                + (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
        };
        const measure = () => {
            const range = document.createRange();
            range.selectNodeContents(name);
            const nameWidth = range.getBoundingClientRect().width;
            const style = getComputedStyle(header);
            const identityGap = parseFloat(getComputedStyle(avatar.parentElement).columnGap) || 0;
            const available = header.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
            const required = avatar.getBoundingClientRect().width + identityGap + nameWidth
                + (parseFloat(style.columnGap) || 0) + like.getBoundingClientRect().width
                + controlWidth() + 4;
            setMoreBelow(required > available + 1);
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(header); observer.observe(name); observer.observe(like);
        let active = true;
        document.fonts?.ready.then(() => { if (active) measure(); });
        return () => { active = false; observer.disconnect(); };
    }, [profile?.user?.id, profile?.user?.username, profile?.relation?.can_block, profile?.relation?.self, token, currentUser?.id, onOpenCommunity]);
    // 关注只换菜单里的文字，不改头栏宽度，不用重新测量

    if (loading && !profile) return <ProfileShell onBack={onBack}><div className="fm-profile__message" role="status">{t('common:status.loading')}</div></ProfileShell>;
    if (error && !profile) {
        return (
            <ProfileShell onBack={onBack}>
                <div className="fm-profile__message" role="alert">
                    {error}
                    <Button variant="secondary" onClick={load} style={{ marginLeft: 8 }}>{t('profile:retry')}</Button>
                </div>
            </ProfileShell>
        );
    }

    const { user, relation = {}, city, widgets = [], content = {} } = profile;
    const self = !!relation.self || (currentUser && String(currentUser.id) === String(user.id));
    const collection = content.collection?.[0];
    const hiddenWidgets = hiddenProfileWidgets(profile);
    const visibleWidgets = PROFILE_WIDGET_KINDS.filter((kind) => !hiddenWidgets.includes(kind));
    const rejectedPlaceCount = self ? profileRejectedPlaceCount(profile, currentUser) : 0;
    const axes = normalizeTaste(profile.taste);
    const axis = axes.find((item) => item.key === selectedAxis) || null;
    const avatar = resolveAvatarUrl(user, backendUrl, { defaultUrl: defaultAvatar });
    const addLike = async () => {
        if (self || busy) return;
        if (!token) { onRequireAuth?.(); return; }
        const context = viewerContext.current;
        setBusy(true);
        try {
            const likes = await likeUserProfile(backendUrl, token, user.id);
            if (mounted.current && context === viewerContext.current) setProfile(current => current?.user.id === user.id ? { ...current, likes } : current);
        } catch (error) {
            if (mounted.current && context === viewerContext.current) showTip(error.message || t('profile:likes.failed'));
        } finally {
            if (mounted.current && context === viewerContext.current) setBusy(false);
        }
    };

    const setBlocked = async (blocked) => {
        if (!token) { onRequireAuth?.(); return; }
        if (blocked && !(await confirm(t('profile:blockConfirm', { name: user.username }), { destructive: true, confirmLabel: t('common:action.block') }))) return;
        setBusy(true);
        try {
            await setUserBlocked(backendUrl, token, user.id, blocked);
            showTip(blocked ? t('profile:blocked', { name: user.username }) : t('profile:unblocked', { name: user.username }));
            await load();
            if (blocked) onOpenFeedback?.(userReportPrefill(user));
        } catch (e) {
            showTip(t('profile:blockFailed', { message: e.message || e }));
        } finally {
            setBusy(false);
        }
    };

    // 关注是私密书签：对方不知道，也没有关注数。只用接口回来的 relation 更新本页，不整页重读
    const setFollowing = async (following) => {
        if (!token) { onRequireAuth?.(); return; }
        const context = viewerContext.current;
        setBusy(true);
        try {
            const data = await setUserFollowing(backendUrl, token, user.id, following);
            if (!mounted.current || context !== viewerContext.current) return;
            setProfile((current) => (current?.user.id === user.id && data?.relation ? { ...current, relation: { ...current.relation, ...data.relation } } : current));
            showTip(following ? t('profile:follow.added', { name: user.username }) : t('profile:follow.removed', { name: user.username }));
        } catch (e) {
            if (mounted.current && context === viewerContext.current) showTip(e.message || t('profile:follow.failed', { message: '' }));
        } finally {
            if (mounted.current && context === viewerContext.current) setBusy(false);
        }
    };

    const setSelfLevel = async (level) => {
        if (!axis) return;
        setBusy(true);
        try {
            const data = await saveTasteLevel(backendUrl, token, axis.key, level);
            setProfile((current) => ({ ...current, taste: data.taste }));
        } catch (e) {
            showTip(e.message || t('profile:taste.saveFailed'));
        } finally {
            setBusy(false);
        }
    };

    const saveWidgets = async () => {
        setBusy(true);
        try {
            const data = await saveProfileWidgets(backendUrl, token, widgets, editingWidgets);
            setProfile((current) => ({ ...current, hidden_widgets: data.hidden_widgets ?? editingWidgets }));
            setEditingWidgets(null);
        } catch (e) {
            showTip(e.message || t('profile:widgets.saveFailed'));
        } finally {
            setBusy(false);
        }
    };

    const setCollectionVisibility = async (isPublic) => {
        setBusy(true);
        try {
            const data = await saveFavoriteVisibility(backendUrl, token, isPublic);
            setProfile((current) => ({ ...current, collection_visibility: data.is_public }));
        } catch (e) {
            showTip(e.message || t('profile:widgets.collection.saveVisibilityFailed'));
        } finally {
            setBusy(false);
        }
    };

    return (
        <ProfileShell onBack={onBack}>
            <header ref={headerRef} className={`fm-profile__header${moreBelow ? ' is-more-below' : ''}`}>
                <div className="fm-profile__identity">
                    <img className="fm-profile__avatar" src={avatar} alt="" onError={(event) => { event.currentTarget.src = defaultAvatar; }} />
                    <div className="fm-profile__identity-text">
                        <h2 className="fm-profile__name">{user.username || t('profile:anonymous')}</h2>
                        <div className="fm-profile__city">
                            <span className="material-symbols-outlined" aria-hidden="true">location_on</span>
                            {city ? t('profile:city', { city }) : t('profile:cityUnknown')}
                        </div>
                    </div>
                </div>
                {/* 对方的小伙伴对你可见时（后端 profile.room）：去看 Ta 的小伙伴 */}
                {!self && profile.room === true && !relation.blocked && onOpenRoom && <Button className="fm-profile__header-action fm-profile__visit-room" variant="secondary"
                    onClick={() => onOpenRoom(user.id)}>{t('companion:room.visit')}</Button>}
                <div className="fm-profile__header-controls">
                    <button type="button" className={`fm-profile__like fm-pressable${profile.likes?.mine > 0 ? ' is-liked' : ''}`}
                        aria-label={self ? t('profile:likes.self') : t('profile:likes.add')}
                        title={t('profile:likes.hint')} disabled={self || busy} onClick={addLike}>
                        <span className="material-symbols-outlined" aria-hidden="true">{materialIcon('thumbUp')}</span>
                        <span className="fm-profile__like-count" aria-label={t('profile:likes.count', { count: profile.likes?.count || 0 })}>{profile.likes?.count || 0}</span>
                    </button>
                    {/* 自己的主页：「更多」的位置直接是「同好」 */}
                    {self && token && onOpenCommunity && <button ref={moreAnchor} type="button" className="fm-profile__more fm-profile__community fm-pressable"
                        disabled={busy} onClick={onOpenCommunity}>
                        <span className="material-symbols-outlined" aria-hidden="true">{materialIcon('community')}</span>
                        <span>{t('journey:common.feature.community')}</span>
                    </button>}
                    {/* 别人的主页：「更多」里是关注 / 取消关注（屏蔽着 Ta 时没有）和屏蔽并举报 / 解除屏蔽 */}
                    {!self && relation.can_block && <>
                        <button ref={moreAnchor} type="button" className="fm-profile__more fm-pressable" aria-label={moreBelow ? t('profile:moreFeatures') : t('common:action.more')}
                            aria-haspopup="menu" aria-expanded={moreOpen} disabled={busy} onClick={() => setMoreOpen(value => !value)}>
                            <span className="material-symbols-outlined" aria-hidden="true">{materialIcon('profileMore')}</span>
                            {moreBelow && <span>{t('profile:moreFeatures')}</span>}
                        </button>
                        <AnchoredPopover open={moreOpen} onClose={() => setMoreOpen(false)} anchorRef={moreAnchor}
                            placement="bottom-end" label={t('common:action.more')} title={t('common:action.more')}>
                            {relation.can_follow === true && <Button variant="menu" full role="menuitem" disabled={busy} onClick={() => {
                                setMoreOpen(false); void setFollowing(!relation.following);
                            }}>{relation.following ? t('profile:follow.remove') : t('profile:follow.add')}</Button>}
                            <Button variant="menu" full role="menuitem" disabled={busy} onClick={() => {
                                setMoreOpen(false); void setBlocked(!relation.blocked);
                            }}>{relation.blocked ? t('profile:unblock') : t('profile:blockAndReport')}</Button>
                        </AnchoredPopover>
                    </>}
                </div>
            </header>

            <section className="fm-profile__widget fm-profile__radar-section" aria-label={t('profile:taste.title')}>
                <h3>{t('profile:taste.title')}</h3>
                <div className="fm-profile__radar">
                    <TasteRadar axes={axes} selected={selectedAxis} onSelect={(key) => setSelectedAxis((current) => (current === key ? null : key))} accent={accent} />
                    {self && token && <div className="fm-profile__radar-hint">{t('profile:taste.hint')}</div>}
                </div>
                {axis && <div className="fm-profile__axis" aria-live="polite">
                    <div className="fm-profile__axis-title">
                        <strong>{axisLabel(axis.key)}</strong>
                        <span>{axisValueWord(axis)}</span>
                    </div>
                    {self && token && <div className="fm-profile__self">
                        <div className="fm-profile__self-label">{t('profile:taste.self.title')}</div>
                        <div role="radiogroup" aria-label={t('profile:taste.self.title')} className="fm-profile__self-options">
                            {SELF_LEVELS.map((level) => (
                                <button key={level} type="button" role="radio" aria-checked={axis.selfLevel === level} disabled={busy}
                                    className={`fm-profile__chip${axis.selfLevel === level ? ' is-selected' : ''}`} onClick={() => setSelfLevel(level)}>
                                    {selfLevelLabel(level)}
                                </button>
                            ))}
                            <button type="button" role="radio" aria-checked={axis.selfLevel === null} disabled={busy}
                                className={`fm-profile__chip${axis.selfLevel === null ? ' is-selected' : ''}`} onClick={() => setSelfLevel(null)}>
                                {t('profile:taste.self.auto')}
                            </button>
                        </div>
                    </div>}
                </div>}
            </section>

            {relation.blocked ? (
                <div className="fm-profile__message">{t('profile:blockedNote')}</div>
            ) : (
                <>
                    {collection && <ProfileWidget widget="collection" self={self} data={collection.places} onOpenPlace={onOpenPlace}
                        onViewAll={onAction ? () => onAction('favorites', user.id, user.username) : undefined}
                        headingAction={self && token && typeof profile.collection_visibility === 'boolean' && <label className="fm-profile__visibility">
                                <input type="checkbox" role="switch" checked={profile.collection_visibility} disabled={busy}
                                    onChange={(event) => setCollectionVisibility(event.target.checked)} />
                                {t('profile:widgets.collection.public')}
                        </label>} />}
                    {visibleWidgets.map((kind) => <ProfileWidget key={kind} widget={kind} self={self} data={content[kind]} onOpenPlace={onOpenPlace}
                        rejectedPlaceCount={kind === 'recent' ? rejectedPlaceCount : 0}
                        onViewAll={kind === 'recent' && onAction ? () => onAction('my-locations', user.id, user.username) : undefined} />)}
                    {self && token && <div className="fm-profile__widgets-bar">
                        {editingWidgets ? <>
                            {HIDEABLE_PROFILE_WIDGETS.map((kind) => <label key={kind} className="fm-profile__widget-toggle">
                                <input type="checkbox" checked={!editingWidgets.includes(kind)} disabled={busy}
                                    onChange={(event) => {
                                        const visible = event.target.checked;
                                        setEditingWidgets((current) => visible ? current.filter((item) => item !== kind) : [...current, kind]);
                                    }} />
                                {profileWidgetTitle(kind, true)}
                            </label>)}
                            <Button variant="secondary" onClick={() => setEditingWidgets(null)} disabled={busy}>{t('common:action.cancel')}</Button>
                            <Button onClick={saveWidgets} disabled={busy}>{t('common:action.save')}</Button>
                        </> : <Button variant="secondary" onClick={() => setEditingWidgets(hiddenWidgets)} disabled={busy}>{t('profile:widgets.edit')}</Button>}
                    </div>}
                    {self && token && onAction && <div className="fm-profile__account-actions">
                        <ProfileAccountAction icon="settings" onClick={() => onAction('settings', user.id)}>{t('map:ui.accountSettings')}</ProfileAccountAction>
                        <ProfileAccountAction icon="pets" onClick={() => onAction('companion', user.id)}>{t('companion:title')}</ProfileAccountAction>
                        <ProfileAccountAction icon="logout" onClick={() => onAction('logout', user.id)}>{t('map:ui.logout')}</ProfileAccountAction>
                    </div>}
                </>
            )}
        </ProfileShell>
    );
}

export function ProfileShell({ onBack, title = t('profile:title'), children }) {
    return (
        <ScrollableView as="main" className="fm-profile-page">
            <div className="fm-profile">
                <PageHeading title={title} onBack={onBack} backLabel={t('common:action.back')} style={{ marginBottom: 0 }} />
                {children}
            </div>
        </ScrollableView>
    );
}

function ProfileWidget({ widget, self, data, onOpenPlace, onViewAll, headingAction, rejectedPlaceCount = 0 }) {
    const title = profileWidgetTitle(widget, self);
    const places = Array.isArray(data) ? data : [];
    return (
        <section className="fm-profile__widget" aria-label={title}>
            <div className="fm-profile__widget-heading">
                <h3>{title}{rejectedPlaceCount > 0 && <span className="fm-profile__rejected-dot" role="img"
                    aria-label={t('map:ui.myPlacesAttention', { count: rejectedPlaceCount })} />}</h3>
                {headingAction}
            </div>
            {places.length ? <PlaceRow places={places} onOpenPlace={onOpenPlace} showOwnScore={widget === 'favorite'} />
                : <div className="fm-profile__empty">{profileWidgetEmpty(widget)}</div>}
            {onViewAll && <div className="fm-profile__widget-footer">
                <Button variant="secondary" onClick={onViewAll}>{t('profile:widgets.collection.viewAll')}</Button>
            </div>}
        </section>
    );
}

function ProfileAccountAction({ icon, onClick, children }) {
    return <Button variant="menu" className="fm-profile__account-action" onClick={onClick}>
        <span className="material-symbols-outlined" aria-hidden="true">{icon}</span>
        {children}
        <span className="material-symbols-outlined" aria-hidden="true">chevron_right</span>
    </Button>;
}

function PlaceRow({ places, onOpenPlace, showOwnScore = false }) {
    return (
        <ul className="fm-profile__places">
            {places.map((place) => {
                const tier = showOwnScore ? ratingTierFor(place.own_score) : tierForAverage(place.rating_average);
                return (
                    <li key={place.id}>
                        <a href={`/p/${encodeURIComponent(place.id)}`} onClick={(event) => { event.preventDefault(); onOpenPlace?.(place.id); }}>
                            <span className="fm-profile__place-image">
                                {place.image
                                    ? <img src={imageThumbnailUrl(place.image, 200)} alt="" loading="lazy" />
                                    : <span className="material-symbols-outlined" aria-hidden="true">restaurant</span>}
                            </span>
                            <span className="fm-profile__place-name">{place.name}</span>
                            <span className="fm-profile__place-meta">
                                {tier ? (showOwnScore ? tierLabel(tier) : t('profile:placeRating', { tier: tierLabel(tier), average: formatAverage(place.rating_average) })) : (place.category || '')}
                            </span>
                        </a>
                    </li>
                );
            })}
        </ul>
    );
}
