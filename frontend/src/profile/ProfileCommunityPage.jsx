import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import Button from '../components/primitives/Button';
import Segmented from '../components/forms/Segmented';
import { t } from '../i18n/index.js';
import { publishMapConsent, request } from '../journey/feedback';
import { Empty, Notice } from '../journey/shared';
import { resolveAvatarUrl } from '../auth/avatarUrl.js';
import { materialIcon } from '../platform/iconRegistry.js';
import defaultAvatar from '../img/default.png';
import { ProfileShell } from './UserProfilePage';
import {
    communityEmptyState, communitySearchNote, communitySearchQuery, COMMUNITY_MAP_EXTENT, COMMUNITY_MAP_RINGS,
    COMMUNITY_SEARCH_DELAY_MS, COMMUNITY_SEARCH_MAX_CHARS, followingEmptyState, layoutCommunityMap, neighborMeta, personMeta
} from './communityViewModel';
import '../journey/journey.css';
import './profile.css';

// 星图里头像的半径（与坐标同一单位；同好间距至少 0.31，见 layoutCommunityMap）
const MAP_AVATAR_RADIUS = 0.1;
// 去别人主页再返回时本页会重新挂载：记住页签、显示方式和搜索词（只在本标签页，读写失败就用默认值）
const STATE_KEY = 'fm.community.view';
const SECTIONS = ['neighbors', 'following', 'settings'];
const VIEWS = ['list', 'map', 'search'];

function readSavedState() {
    const fallback = { section: 'neighbors', view: 'list', scope: 'name', query: '' };
    try {
        const saved = JSON.parse(sessionStorage.getItem(STATE_KEY) || 'null');
        if (!saved || typeof saved !== 'object') return fallback;
        return {
            section: SECTIONS.includes(saved.section) ? saved.section : fallback.section,
            view: VIEWS.includes(saved.view) ? saved.view : fallback.view,
            scope: saved.scope === 'region' ? 'region' : 'name',
            query: typeof saved.query === 'string' ? saved.query.slice(0, 64) : ''
        };
    } catch {
        return fallback;
    }
}

// 同好最多 20 人（后端只返回最相似的 20 位），列表与星图都一次显示全部，不分页。
// 「搜索」按住民名或地区找开启了同好发现的住民；「已关注」是自己关注的住民（只有自己看得到）。
export default function ProfileCommunityPage({ backendUrl, token, currentUser, onOpenProfile, onBack }) {
    const saved = useRef(null);
    if (!saved.current) saved.current = readSavedState();
    const [neighbors, setNeighbors] = useState(null);
    const [neighborError, setNeighborError] = useState('');
    const [neighborRequest, setNeighborRequest] = useState(0);
    const [following, setFollowing] = useState(null);
    const [followingError, setFollowingError] = useState('');
    const [followingRequest, setFollowingRequest] = useState(0);
    const [settings, setSettings] = useState(null);
    const [stats, setStats] = useState(null);
    const [section, setSection] = useState(saved.current.section);
    const [view, setView] = useState(saved.current.view);
    const [scope, setScope] = useState(saved.current.scope);
    const [query, setQuery] = useState(saved.current.query);
    const [search, setSearch] = useState({ status: 'idle', results: [], truncated: false, error: '' });
    const [searchRequest, setSearchRequest] = useState(0);
    const searchNow = useRef(false);
    const [researchChoice, setResearchChoice] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [savedNotice, setSaved] = useState('');
    const api = useCallback((path, options) => request(backendUrl, token, `/api/community${path}`, options), [backendUrl, token]);

    useEffect(() => {
        try { sessionStorage.setItem(STATE_KEY, JSON.stringify({ section, view, scope, query })); } catch { /* 无痕模式等：不记住 */ }
    }, [section, view, scope, query]);

    useEffect(() => {
        if (!token) return undefined;
        const controller = new AbortController();
        setNeighborError('');
        setNeighbors(null);
        api('/neighbors', { signal: controller.signal }).then((data) => {
            if (!controller.signal.aborted) setNeighbors(data);
        }).catch((failure) => {
            if (!controller.signal.aborted) setNeighborError(failure.message);
        });
        return () => controller.abort();
    }, [api, token, neighborRequest]);

    // 已关注：每次切到这一页都重新读（在别人主页关注 / 取消关注后回来能看到变化），读的时候保留上一次的列表
    useEffect(() => {
        if (!token || section !== 'following') return undefined;
        const controller = new AbortController();
        setFollowingError('');
        api('/following', { signal: controller.signal }).then((data) => {
            if (!controller.signal.aborted) setFollowing(Array.isArray(data?.following) ? data.following : []);
        }).catch((failure) => {
            if (!controller.signal.aborted) setFollowingError(failure.message || t('journey:community.following.failed'));
        });
        return () => controller.abort();
    }, [api, token, section, followingRequest]);

    // 搜索：输入停顿后自动搜，回车立即搜；新的输入、切换方式或离开搜索时取消上一次请求，旧回复不会盖掉新结果
    useEffect(() => {
        if (!token || section !== 'neighbors' || view !== 'search') return undefined;
        const prepared = communitySearchQuery(scope, query);
        if (!prepared.ready) {
            setSearch({ status: prepared.tooShort ? 'tooShort' : 'idle', results: [], truncated: false, error: '' });
            return undefined;
        }
        const controller = new AbortController();
        const immediate = searchNow.current;
        searchNow.current = false;
        setSearch((current) => ({ ...current, status: 'loading', error: '' }));
        const timer = setTimeout(() => {
            api(`/search?${new URLSearchParams({ scope, q: prepared.q })}`, { signal: controller.signal }).then((data) => {
                if (!controller.signal.aborted) setSearch({ status: 'ready', results: Array.isArray(data?.results) ? data.results : [], truncated: !!data?.truncated, error: '' });
            }).catch((failure) => {
                if (!controller.signal.aborted) setSearch({ status: 'error', results: [], truncated: false, error: failure.message || '' });
            });
        }, immediate ? 0 : COMMUNITY_SEARCH_DELAY_MS);
        return () => { clearTimeout(timer); controller.abort(); };
    }, [api, token, section, view, scope, query, searchRequest]);

    const perform = async (operation) => {
        setBusy(true);
        setError('');
        setSaved('');
        try { await operation(); } catch (failure) { setError(failure.message); }
        finally { setBusy(false); }
    };

    const loadSettings = () => {
        if (settings || busy) return;
        perform(async () => {
            const [consent, feedback] = await Promise.all([api('/consent'), api('/feedback')]);
            setSettings(consent);
            setStats(feedback);
        });
    };

    const selectSection = (value) => {
        setSection(value);
        setError('');
        setSaved('');
        if (value === 'settings') loadSettings();
    };

    // 上次停在发现设置：重新挂载后也要读设置
    useEffect(() => {
        if (section === 'settings') loadSettings();
    }, []);

    const saveSettings = () => perform(async () => {
        const consent = await api('/consent', { method: 'PUT', body: JSON.stringify({ ...settings, research_choice: researchChoice }) });
        setSettings(consent);
        publishMapConsent(token, consent);
        setResearchChoice(false);
        setNeighborRequest((requestId) => requestId + 1);
        setStats(await api('/feedback'));
        setSaved(t('journey:community.settingsSaved'));
    });

    const people = (neighbors?.neighbors || []).slice(0, 20);
    const avatar = (person) => resolveAvatarUrl(person, backendUrl, { defaultUrl: defaultAvatar });

    const empty = () => {
        const state = communityEmptyState(neighbors);
        return <Empty title={state.title}>
            {state.hint}
            {state.action === 'settings' && <div className="jw-actions"><Button onClick={() => selectSection('settings')}>{state.actionLabel}</Button></div>}
        </Empty>;
    };

    const neighborContent = () => {
        if (neighborError) {
            return <div className="jw-stack">
                <p role="alert">{neighborError}</p>
                <Button variant="secondary" onClick={() => setNeighborRequest((requestId) => requestId + 1)}>{t('profile:retry')}</Button>
            </div>;
        }
        if (!neighbors) return <p role="status">{t('common:status.loading')}</p>;
        if (!people.length) return empty();
        return view === 'map'
            ? <CommunityStarMap people={people} me={resolveAvatarUrl(currentUser, backendUrl, { defaultUrl: defaultAvatar })}
                avatar={avatar} onOpenProfile={onOpenProfile} />
            : <PersonList people={people} avatar={avatar} meta={neighborMeta} onOpenProfile={onOpenProfile} />;
    };

    const searchNote = communitySearchNote(search);
    const searchContent = <div className="jw-stack">
        <Segmented size="sm" label={t('journey:community.search.scopeLabel')} value={scope} onChange={setScope}
            options={[['name', t('journey:community.search.scope.name')], ['region', t('journey:community.search.scope.region')]]} />
        <form role="search" className="fm-community__search" onSubmit={(event) => {
            event.preventDefault();
            searchNow.current = true;
            setSearchRequest((requestId) => requestId + 1);
        }}>
            <span className="material-symbols-outlined" aria-hidden="true">{materialIcon('search')}</span>
            <input type="search" value={query} maxLength={COMMUNITY_SEARCH_MAX_CHARS} enterKeyHint="search"
                aria-label={t('journey:community.search.label')}
                placeholder={scope === 'region' ? t('journey:community.search.placeholder.region') : t('journey:community.search.placeholder.name')}
                onChange={(event) => setQuery(event.target.value)} />
        </form>
        <p className="jw-muted">{t('journey:community.search.hint')}</p>
        {search.status === 'loading' && !search.results.length && <p role="status">{t('journey:community.search.searching')}</p>}
        {search.results.length > 0 && search.status !== 'tooShort' && search.status !== 'idle'
            && <PersonList people={search.results} avatar={avatar} meta={(person) => personMeta(person)} onOpenProfile={onOpenProfile} />}
        {searchNote && <p className="jw-muted" role={search.status === 'error' ? 'alert' : 'status'}>{searchNote}</p>}
    </div>;

    const followingContent = () => {
        if (followingError && !following) {
            return <div className="jw-stack">
                <p role="alert">{followingError}</p>
                <Button variant="secondary" onClick={() => setFollowingRequest((requestId) => requestId + 1)}>{t('profile:retry')}</Button>
            </div>;
        }
        if (!following) return <p role="status">{t('common:status.loading')}</p>;
        if (!following.length) {
            const state = followingEmptyState();
            return <Empty title={state.title}>{state.hint}</Empty>;
        }
        return <PersonList people={following} avatar={avatar} meta={(person) => personMeta(person, { badge: false })} onOpenProfile={onOpenProfile} />;
    };

    return <ProfileShell onBack={onBack} title={t('journey:common.feature.community')}>
        <div className="jw-stack" aria-busy={busy}>
            <Segmented role="tablist" label={t('journey:community.tabsLabel')} value={section} onChange={selectSection}
                options={[['neighbors', t('journey:common.feature.community')], ['following', t('journey:community.tab.following')], ['settings', t('journey:community.tab.settings')]]} />
            {error && <Notice tone="error" onClose={() => setError('')}>{error}</Notice>}
            {savedNotice && <Notice tone="success" onClose={() => setSaved('')}>{savedNotice}</Notice>}
            {section === 'neighbors' && <>
                {/* 显示方式一直在：没有同好（关了发现、资料不够）时列表 / 星图显示空状态，搜索照常可用 */}
                <Segmented size="sm" label={t('journey:community.viewModeLabel')} value={view} onChange={setView}
                    options={[['list', t('journey:community.viewMode.list')], ['map', t('journey:community.viewMode.map')], ['search', t('journey:community.viewMode.search')]]} />
                {view === 'search' ? searchContent : neighborContent()}
            </>}
            {section === 'following' && followingContent()}
            {section === 'settings' && (settings ? <>
                <p className="jw-muted">{t('journey:community.settingsHint')}</p>
                <p className="jw-muted">{t('journey:community.retentionHint', { days: stats?.retention_days || settings.retention_days || 90 })}</p>
                <label className="jw-field"><span className="jw-field__label">{t('journey:community.tagsLabel')}</span>
                    <input value={settings.tags.join(t('journey:community.tagSeparator'))} maxLength={500} onChange={(event) => setSettings({ ...settings, tags: event.target.value.split(/[,，、]/) })} />
                </label>
                <label className="jw-check"><input type="checkbox" checked={settings.discovery} onChange={(event) => setSettings({ ...settings, discovery: event.target.checked })} />{t('journey:community.consent.discovery')}</label>
                <label className="jw-check"><input type="checkbox" checked={settings.feedback} onChange={(event) => setSettings({ ...settings, feedback: event.target.checked, research: event.target.checked && settings.research })} />{t('journey:community.consent.feedback')}</label>
                <label className="jw-check"><input type="checkbox" disabled={!settings.feedback} checked={settings.research} onChange={(event) => { setSettings({ ...settings, research: event.target.checked }); setResearchChoice(true); }} />{t('journey:community.consent.research')}</label>
                <div className="jw-actions">
                    <Button disabled={busy} onClick={saveSettings}>{t('journey:community.saveSettings')}</Button>
                    <Button variant="secondary" disabled={busy} onClick={() => perform(async () => {
                        const consent = await api('/feedback', { method: 'DELETE' });
                        setSettings(consent);
                        publishMapConsent(token, consent);
                        setStats(await api('/feedback'));
                        setSaved(t('journey:community.interactionsCleared'));
                    })}>{t('journey:community.clearInteractions')}</Button>
                </div>
            </> : !error && <p role="status">{t('common:status.loading')}</p>)}
        </div>
    </ProfileShell>;
}

/** 与后台用户管理相同的排版：左侧头像，右边上方住民名、下方小字（相似度 / 城市），点按进入主页 */
function PersonList({ people, avatar, meta, onOpenProfile }) {
    return <ul className="fm-community__list">
        {people.map((person) => {
            const name = person.username || t('profile:anonymous');
            return <li key={person.id}>
                <button type="button" className="fm-community__row" onClick={() => onOpenProfile(person.id)}
                    aria-label={t('profile:community.openProfile', { name })}>
                    <img className="fm-community__avatar" src={avatar(person)} alt=""
                        onError={(event) => { event.currentTarget.src = defaultAvatar; }} />
                    <span className="fm-community__text">
                        <strong>{name}</strong>
                        <small>{meta(person)}</small>
                    </span>
                    <span className="material-symbols-outlined fm-community__chevron" aria-hidden="true">chevron_right</span>
                </button>
            </li>;
        })}
    </ul>;
}

/**
 * 以我为中心的偏好星图：按相似度排名分三圈，越相似越靠里，同圈等距排开，20 人也互不遮挡（layoutCommunityMap）；
 * 每位同好显示头像（圆形裁切 + 辅色描边），点按进入主页。
 */
function CommunityStarMap({ people, me, avatar, onOpenProfile }) {
    const clipId = `fm-community-clip-${useId().replace(/:/g, '')}`;
    const extent = COMMUNITY_MAP_EXTENT;
    const r = MAP_AVATAR_RADIUS;
    const layout = layoutCommunityMap(people);
    const open = (event, id) => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpenProfile(id); }
    };
    return <svg viewBox={`${-extent} ${-extent} ${extent * 2} ${extent * 2}`} className="fm-community__map" role="group" aria-label={t('journey:community.mapLabel')}>
        <defs>
            <clipPath id={clipId} clipPathUnits="objectBoundingBox"><circle cx=".5" cy=".5" r=".5" /></clipPath>
        </defs>
        {COMMUNITY_MAP_RINGS.map((radius) => <circle key={radius} r={radius} fill="none" stroke="currentColor" strokeOpacity=".15" strokeWidth=".008" />)}
        {people.map((person, index) => {
            const { x, y } = layout[index];
            return <g key={person.id} className="fm-community__person" role="button" tabIndex="0" aria-label={t('profile:community.openProfile', { name: person.username })}
                onClick={() => onOpenProfile(person.id)} onKeyDown={(event) => open(event, person.id)}>
                <title>{person.username}</title>
                {/* 透明的大圆是点按区域（与同好间距相同），头像本身小一些；悬停/按下只改头像描边，不画这个大圆 */}
                <circle cx={x} cy={y} r={0.15} fill="transparent" />
                <circle className="fm-community__ring" cx={x} cy={y} r={r + 0.012} fill="var(--theme-secondary)" />
                <image href={avatar(person)} x={x - r} y={y - r} width={r * 2} height={r * 2}
                    clipPath={`url(#${clipId})`} preserveAspectRatio="xMidYMid slice" />
            </g>;
        })}
        {/* 我画在最上层，不拦点按 */}
        <g pointerEvents="none">
            <circle r={r * 1.25 + 0.012} fill="var(--theme-primary)" />
            <image href={me} x={-r * 1.25} y={-r * 1.25} width={r * 2.5} height={r * 2.5} clipPath={`url(#${clipId})`} preserveAspectRatio="xMidYMid slice" />
            <text y={r * 1.25 + 0.11} textAnchor="middle" fontSize=".085" fill="currentColor" paintOrder="stroke" stroke="var(--color-bg-surface)" strokeWidth=".025">{t('journey:community.me')}</text>
        </g>
    </svg>;
}
