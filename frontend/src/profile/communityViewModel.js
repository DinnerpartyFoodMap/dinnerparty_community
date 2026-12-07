// 同好与小伙伴：网页同好页（ProfileCommunityPage）与 iOS 原生住民主页的二级页（NativeProfilePlugin.swift）共用的数据整理。
// 原生不访问后端：网页取同好、发现设置与小伙伴状态，整理成可以直接显示的文案、头像地址与星图坐标。
import { resolveAvatarUrl } from '../auth/avatarUrl.js';
import { DEFAULT_COMPANION, DEFAULT_COMPANION_PREVIEW } from '../companion/defaultCompanion.js';
import { t } from '../i18n/index.js';

/** 星图画布的范围：同好在半径 1 以内，画布取 [-1.2, 1.2] 留出头像的位置 */
export const COMMUNITY_MAP_EXTENT = 1.2;
/** 星图上的三圈（网页与原生画的参考圆也是这三圈）：按相似度排名，最相似的三分之一在内圈，依次向外 */
export const COMMUNITY_MAP_RINGS = Object.freeze([0.38, 0.69, 1]);
/**
 * 任意两位同好圆心的最小距离（坐标单位）。手机上星图约 340pt 宽，1 个单位约 143pt，0.31 约 44pt：
 * 每个头像的点按区域（原生 44pt）都不重叠。相邻两圈也正好相差 0.31。
 */
export const COMMUNITY_MAP_SEPARATION = 0.31;
const TAG_LIMIT = 20;

const ringCapacity = (radius) => Math.max(1, Math.floor(Math.PI / Math.asin(Math.min(1, COMMUNITY_MAP_SEPARATION / (2 * radius)))));
const roundCoordinate = (value) => Math.round(value * 10000) / 10000;

/**
 * 星图坐标（2026-11-20）。后端按相似度给的半径（0.15 + 0.8 × (1 − 相似度)）在大家都很相似时全挤在中心附近，
 * 头像叠在一起点不到。这里按相似度排名把同好平均分到三圈（越相似越靠里，一圈放不下就往外挪），同一圈等距排开；
 * 先后顺序沿用后端 x、y 的方向（按住民编号散列，换设备也一样）。同圈间距与相邻两圈的差都不小于
 * COMMUNITY_MAP_SEPARATION，所以 20 人里任意两人都分得开。list 须已按相似度从高到低排好（后端就是这样返回的）。
 */
export function layoutCommunityMap(list) {
    const people = Array.isArray(list) ? list : [];
    const ringCount = COMMUNITY_MAP_RINGS.length;
    const rings = COMMUNITY_MAP_RINGS.map(() => []);
    people.forEach((person, rank) => {
        let ring = Math.min(ringCount - 1, Math.floor(rank * ringCount / people.length));
        while (ring < ringCount - 1 && rings[ring].length >= ringCapacity(COMMUNITY_MAP_RINGS[ring])) ring += 1;
        const x = Number(person?.x);
        const y = Number(person?.y);
        const angle = Number.isFinite(x) && Number.isFinite(y) && (x || y) ? Math.atan2(y, x) : rank * 2.399963;
        rings[ring].push({ rank, angle });
    });
    const out = new Array(people.length);
    rings.forEach((members, ring) => {
        if (!members.length) return;
        const radius = COMMUNITY_MAP_RINGS[ring];
        members.sort((a, b) => a.angle - b.angle || a.rank - b.rank);
        const step = (2 * Math.PI) / members.length;
        members.forEach((member, index) => {
            const angle = members[0].angle + index * step;
            out[member.rank] = { x: roundCoordinate(radius * Math.cos(angle)), y: roundCoordinate(radius * Math.sin(angle)) };
        });
    });
    return out;
}

export function neighborMeta(person) {
    const shared = Array.isArray(person?.shared) ? person.shared : [];
    return t('journey:community.neighborMeta', {
        similarity: Math.round((Number(person?.similarity) || 0) * 100),
        confidence: person?.confidence || '',
        value: shared.length ? ` · ${shared.join(' · ')}` : ''
    });
}

/** 没有同好时的说明；disabled 时带“前往发现设置” */
export function communityEmptyState(data) {
    if (data?.profile_status === 'disabled') {
        return { title: t('journey:community.empty.disabledTitle'), hint: t('journey:community.empty.disabledHint'), action: 'settings', actionLabel: t('journey:community.empty.goToSettings') };
    }
    if (data?.profile_status === 'ready') return { title: t('journey:community.empty.noMatchTitle'), hint: t('journey:community.empty.noMatchHint'), action: '', actionLabel: '' };
    return { title: t('journey:community.empty.notEnoughTitle'), hint: t('journey:community.empty.notEnoughHint'), action: '', actionLabel: '' };
}

/** GET /api/community/neighbors 的结果 → 列表与星图共用的行（最多 20 人，不分页；x、y 是 layoutCommunityMap 排好的星图坐标） */
export function buildCommunityPeople(data, { backendUrl } = {}) {
    const list = (Array.isArray(data?.neighbors) ? data.neighbors : []).slice(0, 20);
    const layout = layoutCommunityMap(list);
    return list.map((person, index) => {
        const name = String(person.username || '');
        return {
            id: String(person.id),
            name,
            // 没有头像时由服务器返回默认头像（原生只接受 https 地址）
            avatarURL: resolveAvatarUrl(person, backendUrl, { serverFallback: true }),
            meta: neighborMeta(person),
            x: layout[index].x,
            y: layout[index].y,
            accessible: t('profile:community.openProfile', { name })
        };
    });
}

/** 搜索住民的两种方式（后端 GET /api/community/search 的 scope） */
export const COMMUNITY_SEARCH_SCOPES = Object.freeze(['name', 'region']);
/** 关键词最多 32 个字（按码位，与后端相同） */
export const COMMUNITY_SEARCH_MAX_CHARS = 32;
/** 输入停顿多久后自动搜索（毫秒）；回车立即搜索 */
export const COMMUNITY_SEARCH_DELAY_MS = 400;
// 地区词去掉这些后缀后至少 2 个字（与后端相同），只输入「市」「省」时不发请求
const REGION_SUFFIX = /(特别行政区|自治区|自治州|地区|省|市|盟|区|县)$/u;

/**
 * 关键词能不能发请求：住民名至少 1 个字；地区去掉省/市等后缀后至少 2 个字。最多 32 个字，多出的截掉。
 * 返回 { q, ready, tooShort }：q 为要发出的关键词，tooShort 时界面提示“地区至少输入 2 个字”。
 */
export function communitySearchQuery(scope, text) {
    const chars = [...String(text ?? '').normalize('NFKC').trim()].slice(0, COMMUNITY_SEARCH_MAX_CHARS);
    const q = chars.join('').trim();
    if (!q) return { q: '', ready: false, tooShort: false };
    const core = scope === 'region' ? q.replace(REGION_SUFFIX, '') : q;
    const ready = [...core.trim()].length >= (scope === 'region' ? 2 : 1);
    return { q, ready, tooShort: !ready };
}

/** 搜索结果、已关注列表一行的小字：城市（没有定位记录时说明），搜索结果里已关注的再加「已关注」 */
export function personMeta(person, { badge = true } = {}) {
    const parts = [person?.city ? String(person.city) : t('profile:cityUnknown')];
    if (badge && person?.following) parts.push(t('journey:community.following.badge'));
    return parts.join(t('journey:community.personMetaSeparator'));
}

/** 搜索结果或已关注的住民 → 原生列表的一行（与同好列表同一结构，没有星图坐标） */
export function buildPersonRow(person, { backendUrl, badge = true } = {}) {
    const name = String(person?.username || '') || t('profile:anonymous');
    return {
        id: String(person.id),
        name,
        avatarURL: resolveAvatarUrl(person, backendUrl, { serverFallback: true }),
        meta: personMeta(person, { badge }),
        x: 0,
        y: 0,
        accessible: t('profile:community.openProfile', { name })
    };
}

export function followingEmptyState() {
    return { title: t('journey:community.following.emptyTitle'), hint: t('journey:community.following.emptyHint'), action: '', actionLabel: '' };
}

/** 搜索结果下方的说明：没有结果、超过 20 位截断，或出错原因 */
export function communitySearchNote({ status, results, truncated, error } = {}) {
    if (status === 'tooShort') return t('journey:community.search.tooShort');
    if (status === 'error') return error || t('journey:community.search.failed');
    if (status !== 'ready') return '';
    if (!results?.length) return t('journey:community.search.empty');
    return truncated ? t('journey:community.search.truncated') : '';
}

export function buildCommunitySettings(consent, stats) {
    if (!consent) return null;
    return {
        discovery: !!consent.discovery,
        feedback: !!consent.feedback,
        research: !!consent.research,
        tags: (Array.isArray(consent.tags) ? consent.tags : []).join(t('journey:community.tagSeparator')),
        hint: t('journey:community.settingsHint'),
        retention: t('journey:community.retentionHint', { days: stats?.retention_days || consent.retention_days || 90 })
    };
}

/** 原生同好页的文案（Swift 只在旧网页包没有下发时用中文兜底） */
export function communityLabels() {
    return {
        title: t('journey:common.feature.community'),
        tabsLabel: t('journey:community.tabsLabel'),
        tabNeighbors: t('journey:common.feature.community'),
        tabFollowing: t('journey:community.tab.following'),
        tabSettings: t('journey:community.tab.settings'),
        viewModeLabel: t('journey:community.viewModeLabel'),
        viewList: t('journey:community.viewMode.list'),
        viewMap: t('journey:community.viewMode.map'),
        viewSearch: t('journey:community.viewMode.search'),
        searchLabel: t('journey:community.search.label'),
        searchClear: t('journey:community.search.clear'),
        searchScopeLabel: t('journey:community.search.scopeLabel'),
        searchScopeName: t('journey:community.search.scope.name'),
        searchScopeRegion: t('journey:community.search.scope.region'),
        searchPlaceholderName: t('journey:community.search.placeholder.name'),
        searchPlaceholderRegion: t('journey:community.search.placeholder.region'),
        searchHint: t('journey:community.search.hint'),
        searching: t('journey:community.search.searching'),
        searchFailed: t('journey:community.search.failed'),
        followingFailed: t('journey:community.following.failed'),
        mapLabel: t('journey:community.mapLabel'),
        me: t('journey:community.me'),
        tagsLabel: t('journey:community.tagsLabel'),
        discovery: t('journey:community.consent.discovery'),
        feedback: t('journey:community.consent.feedback'),
        research: t('journey:community.consent.research'),
        saveSettings: t('journey:community.saveSettings'),
        clearInteractions: t('journey:community.clearInteractions'),
        loading: t('common:status.loading'),
        retry: t('profile:retry'),
        ok: t('common:action.ok'),
        back: t('common:action.back')
    };
}

/** 兴趣标签输入框（中英文逗号或顿号分隔，日文输入法的逗号键打出的是“、”）→ 后端的标签数组 */
export function parseCommunityTags(text) {
    return String(text || '').split(/[,，、]/).map((tag) => tag.trim()).filter(Boolean).slice(0, TAG_LIMIT);
}

/**
 * 原生同好页的请求：读取同好、发现设置，保存设置，清除交互记录。返回值直接回传原生（community 对象）。
 * getToken / getUser 每次取最新值；request 与 publishMapConsent 由调用方传入（journey/feedback.jsx），
 * 保存设置后通知地图，与网页同好页相同。
 */
export function createCommunityController({ backendUrl, getToken, getUser, request, publishMapConsent }) {
    const api = (path, options) => request(backendUrl, getToken(), `/api/community${path}`, options);
    let consent = null;
    const me = () => ({ avatarURL: resolveAvatarUrl(getUser?.(), backendUrl, { serverFallback: true }) || '', label: t('journey:community.me') });
    const neighbors = async () => {
        try {
            const data = await api('/neighbors');
            const people = buildCommunityPeople(data, { backendUrl });
            return { status: 'ready', error: '', people, rings: [...COMMUNITY_MAP_RINGS], empty: people.length ? null : communityEmptyState(data) };
        } catch (error) {
            return { status: 'error', error: String(error?.message || t('profile:loadFailed')).slice(0, 200), people: [], empty: null };
        }
    };
    const settings = async () => {
        const [current, stats] = await Promise.all([api('/consent'), api('/feedback')]);
        consent = current;
        return buildCommunitySettings(current, stats);
    };
    const failure = (error, fallback) => String(error?.message || fallback).slice(0, 200);
    return {
        async load() {
            return { labels: communityLabels(), me: me(), neighbors: await neighbors() };
        },
        async loadSettings() {
            return { settings: await settings() };
        },
        /** 已关注：最近关注的在前（后端最多 200 位）。每次切到这一页、从别人主页返回时都重新读 */
        async loadFollowing() {
            try {
                const data = await api('/following');
                const people = (Array.isArray(data?.following) ? data.following : []).map((person) => buildPersonRow(person, { backendUrl, badge: false }));
                return { following: { status: 'ready', error: '', people, empty: people.length ? null : followingEmptyState() } };
            } catch (error) {
                return { following: { status: 'error', error: failure(error, t('journey:community.following.failed')), people: [], empty: null } };
            }
        },
        /**
         * 搜索住民。原生按自己的请求顺序丢掉过期的回复；这里原样带回 scope 与 query 方便核对。
         * 关键词不够长时不发请求，status 为 idle / tooShort。
         */
        async search({ scope, query }) {
            const prepared = communitySearchQuery(scope, query);
            const base = { scope, query: String(query || '') };
            if (!prepared.ready) {
                const status = prepared.tooShort ? 'tooShort' : 'idle';
                return { search: { ...base, status, people: [], note: communitySearchNote({ status }) } };
            }
            try {
                const data = await api(`/search?${new URLSearchParams({ scope, q: prepared.q })}`);
                const results = Array.isArray(data?.results) ? data.results : [];
                const state = { status: 'ready', results, truncated: !!data?.truncated };
                return { search: { ...base, status: 'ready', people: results.map((person) => buildPersonRow(person, { backendUrl })), note: communitySearchNote(state) } };
            } catch (error) {
                const status = 'error';
                return { search: { ...base, status, people: [], note: communitySearchNote({ status, error: failure(error, t('journey:community.search.failed')) }) } };
            }
        },
        async save(values) {
            const base = consent || await api('/consent');
            const next = {
                ...base,
                discovery: !!values.discovery,
                feedback: !!values.feedback,
                research: !!values.feedback && !!values.research,
                tags: parseCommunityTags(values.tags),
                research_choice: !!values.researchChoice
            };
            const saved = await api('/consent', { method: 'PUT', body: JSON.stringify(next) });
            consent = saved;
            publishMapConsent(getToken(), saved);
            const stats = await api('/feedback');
            return { settings: buildCommunitySettings(saved, stats), neighbors: await neighbors(), notice: t('journey:community.settingsSaved') };
        },
        async clear() {
            const cleared = await api('/feedback', { method: 'DELETE' });
            consent = cleared;
            publishMapConsent(getToken(), cleared);
            const stats = await api('/feedback');
            return { settings: buildCommunitySettings(cleared, stats), notice: t('journey:community.interactionsCleared') };
        }
    };
}

/**
 * 原生小伙伴：开关、当前角色、饱食度与可切换的角色。额外角色的模型是私有资源包，原生只显示名字，
 * 预览为空时 Swift 用图标代替（Live2D 动画仍只在网页与地图底栏）。
 */
export function buildCompanionViewModel(companion, { enabled = true } = {}) {
    const state = companion || {};
    const owned = Array.isArray(state.owned) ? state.owned : [];
    const roles = [{ id: DEFAULT_COMPANION, name: t('companion:defaultName') },
        ...owned.filter((role) => role && role.id).map((role) => ({ id: String(role.id), name: String(role.name || role.id) }))];
    const active = roles.find((role) => role.id === state.active) || roles[0];
    const satiety = Math.max(0, Number.parseInt(state.satiety, 10) || 0);
    const isDefault = active.id === DEFAULT_COMPANION;
    return {
        enabled: !!enabled,
        active: active.id,
        name: active.name,
        roles,
        satietyCount: satiety,
        satiety: t('companion:satiety', { count: satiety }),
        hint: t('companion:unlockHint'),
        // 内置角色是安装包里的图，额外角色是资源包静态图的 https 地址
        preview: isDefault ? DEFAULT_COMPANION_PREVIEW : String(state.preview || ''),
        labels: {
            title: t('companion:title'),
            enabled: t('companion:enabled'),
            role: t('companion:role'),
            fed: t('companion:fed'),
            switchFailed: t('companion:switchFailed'),
            saveFailed: t('settings:personalizeMap.saveFailed'),
            loading: t('common:status.loading'),
            retry: t('profile:retry'),
            ok: t('common:action.ok')
        }
    };
}
