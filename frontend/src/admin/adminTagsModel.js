// 标签管理页的纯逻辑（网页 AdminTags.jsx 与 iOS 原生后台 nativeAdminController.js 共用）：
// 分栏、每种状态能做的决定、预览确认文字、条目副标题。后端接口见 backend modules/admin/doc/README.md 的标签管理。
import { t } from '../i18n/index.js';
import { axisLabel } from '../profile/tasteAxes.js';

export const TAG_STATUS_TABS = ['pending', 'public', 'search', 'merged', 'blocked'];

// 文案键写成字面量，i18n 检查才能覆盖
const TAB_TITLES = {
    pending: () => t('admin:tags.tab.pending'),
    public: () => t('admin:tags.tab.public'),
    search: () => t('admin:tags.tab.search'),
    merged: () => t('admin:tags.tab.merged'),
    blocked: () => t('admin:tags.tab.blocked'),
    terms: () => t('admin:tags.tab.terms')
};
const COUNT_TEXT = {
    public: (count) => t('admin:tags.count.public', { count }),
    pending: (count) => t('admin:tags.count.pending', { count }),
    search: (count) => t('admin:tags.count.search', { count })
};
const PREVIEW_HEAD = {
    public: (name) => t('admin:tags.preview.public', { name }),
    search: (name) => t('admin:tags.preview.search', { name }),
    blocked: (name) => t('admin:tags.preview.blocked', { name }),
    merged: (name) => t('admin:tags.preview.merged', { name }),
    pending: (name) => t('admin:tags.preview.pending', { name })
};

/** 分栏标题；待审带数量 */
export function tagTabTitle(id, counts = {}) {
    if (id === 'pending' && counts.pending) return t('admin:tags.tab.pendingCount', { count: counts.pending });
    return (TAB_TITLES[id] || TAB_TITLES.public)();
}

/** 这个标签现在能做的决定（「并入…」另有输入框，不在这里）；系统标签什么都不能改 */
export function decisionsFor(item) {
    if (!item || item.system) return [];
    const toPublic = (label) => ({ status: 'public', label });
    const toSearch = (label) => ({ status: 'search', label });
    const toBlocked = { status: 'blocked', label: t('admin:tags.action.block'), destructive: true };
    switch (item.status) {
        case 'pending': return [toPublic(t('admin:tags.action.approve')), toSearch(t('admin:tags.action.searchOnly')), toBlocked];
        case 'public': return [toSearch(t('admin:tags.action.toSearch')), toBlocked];
        case 'search': return [toPublic(t('admin:tags.action.approve')), toBlocked];
        case 'merged': return [toPublic(t('admin:tags.action.unmerge'))];
        case 'blocked': return [toPublic(t('admin:tags.action.restore')), toSearch(t('admin:tags.action.toSearch'))];
        default: return [];
    }
}

function axesText(axes) {
    if (axes == null) return t('admin:tags.axesAuto');
    if (!axes.length) return t('admin:tags.axesNone');
    return t('admin:tags.axesList', { axes: axes.map(axisLabel).join(t('admin:tags.joiner')) });
}

/** 条目副标题：用量、示例店、并入目标、口味轴、常用 */
export function tagSubtitle(item) {
    const parts = [];
    if (item.status === 'merged') {
        parts.push(t('admin:tags.mergedInto', { target: item.merge_target?.name || '' }));
        if (item.keep_as_term) parts.push(t('admin:tags.keepsTerm'));
    } else if (item.status === 'blocked') {
        parts.push(t('admin:tags.blockedNote'));
    } else {
        parts.push((COUNT_TEXT[item.status] || COUNT_TEXT.public)(item.count || 0));
    }
    const samples = (item.samples || []).map((place) => place.name).filter(Boolean);
    if (samples.length) parts.push(t('admin:tags.samples', { names: samples.join(t('admin:tags.joiner')) }));
    const submitters = (item.submitters || []).map((user) => user.username).filter(Boolean);
    if (submitters.length) parts.push(t('admin:tags.submitters', { names: submitters.join(t('admin:tags.joiner')) }));
    if (['pending', 'public', 'search'].includes(item.status)) parts.push(axesText(item.axes));
    if (item.is_common && item.status === 'public') parts.push(t('admin:tags.common'));
    return parts.join(t('admin:tags.separator'));
}

/** 预览确认文字：要做什么 + 影响（改几家店的标签、几家口味轴、几家重抽搜索档案、几家超长改存搜索词） */
export function previewText(item, body, preview = {}) {
    const head = body.status === undefined ? t('admin:tags.preview.axes', { name: item.name })
        : (PREVIEW_HEAD[body.status] || PREVIEW_HEAD.public)(item.name);
    const lines = [head, t('admin:tags.preview.impact', {
        places: preview.affected_places || 0,
        axes: preview.axes_changed_places || 0,
        profiles: preview.profile_reextract_places || 0
    })];
    if (preview.overflow_places) lines.push(t('admin:tags.preview.overflow', { count: preview.overflow_places }));
    return lines.join('\n');
}
