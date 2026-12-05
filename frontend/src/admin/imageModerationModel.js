// 图片违规检测（后台「图片违规检测」页）的显示规则：标签大类、来源说明、处置状态。
// 后端接口见 backend/modules/media/doc/README.md#违规检测与上传者。
import { t } from '../i18n/index.js';

export const IMAGE_MODERATION_STATUSES = ['open', 'removed', 'dismissed', 'all'];
export const IMAGE_MODERATION_RISKS = ['all', 'high', 'medium', 'low'];
export const IMAGE_MODERATION_KINDS = ['all', 'place', 'avatar'];

// 阿里云内容安全图片标签的前缀 → 大类；认不出的只显示原始标签
const LABEL_GROUPS = [
    [/^(pornographic|sexual)_/i, 'sexual'],
    [/^political_/i, 'political'],
    [/^violent_/i, 'violent'],
    [/^contraband_/i, 'contraband'],
    [/^inappropriate_/i, 'inappropriate'],
    [/^religion_/i, 'religion'],
    [/^pt_/i, 'promotion']
];

const LABEL_GROUP_TEXT = {
    sexual: () => t('admin:imageModeration.labelGroups.sexual'),
    political: () => t('admin:imageModeration.labelGroups.political'),
    violent: () => t('admin:imageModeration.labelGroups.violent'),
    contraband: () => t('admin:imageModeration.labelGroups.contraband'),
    inappropriate: () => t('admin:imageModeration.labelGroups.inappropriate'),
    religion: () => t('admin:imageModeration.labelGroups.religion'),
    promotion: () => t('admin:imageModeration.labelGroups.promotion')
};
const RISK_TEXT = {
    high: () => t('admin:imageModeration.risk.high'),
    medium: () => t('admin:imageModeration.risk.medium'),
    low: () => t('admin:imageModeration.risk.low')
};
const SOURCE_TEXT = {
    upload: () => t('admin:imageModeration.source.upload'),
    avatar_current: () => t('admin:imageModeration.source.avatar_current'),
    log_match: () => t('admin:imageModeration.source.log_match'),
    revision: () => t('admin:imageModeration.source.revision'),
    request: () => t('admin:imageModeration.source.request'),
    creator_guess: () => t('admin:imageModeration.source.creator_guess')
};
const STATUS_TEXT = {
    open: () => t('admin:imageModeration.status.open'),
    removed: () => t('admin:imageModeration.status.removed'),
    dismissed: () => t('admin:imageModeration.status.dismissed'),
    all: () => t('admin:imageModeration.status.all')
};
const KIND_TEXT = {
    all: () => t('admin:imageModeration.kind.all'),
    place: () => t('admin:imageModeration.kind.place'),
    avatar: () => t('admin:imageModeration.kind.avatar')
};
const PLACE_FIELD_TEXT = {
    exterior_images: () => t('admin:imageModeration.placeField.exterior_images'),
    menu_images: () => t('admin:imageModeration.placeField.menu_images')
};
const ISSUE_TEXT = {
    moveFailed: () => t('admin:imageModeration.issues.moveFailed'),
    cdnFailed: () => t('admin:imageModeration.issues.cdnFailed'),
    cdnNotConfigured: () => t('admin:imageModeration.issues.cdnNotConfigured')
};
const textFrom = (table, value) => (Object.hasOwn(table, value) ? table[value]() : String(value ?? ''));

export const statusText = (value) => textFrom(STATUS_TEXT, value);
export const kindText = (value) => textFrom(KIND_TEXT, value);
export const placeFieldText = (field) => textFrom(PLACE_FIELD_TEXT, field);
export const issueText = (issue) => textFrom(ISSUE_TEXT, issue);

export function labelGroup(label) {
    const hit = LABEL_GROUPS.find(([pattern]) => pattern.test(String(label || '')));
    return hit ? hit[1] : null;
}

/** 一条标签的显示文字：「色情低俗 · sexual_partialNudity · 96%」 */
export function labelText({ label, confidence }) {
    const group = labelGroup(label);
    const parts = [group ? textFrom(LABEL_GROUP_TEXT, group) : null, label];
    const value = confidence == null || confidence === '' ? NaN : Number(confidence);
    if (Number.isFinite(value)) parts.push(`${Math.round(value)}%`);
    return parts.filter(Boolean).join(' · ');
}

export function riskText(level) {
    return Object.hasOwn(RISK_TEXT, level) ? RISK_TEXT[level]() : level || '-';
}

export function riskColor(level) {
    if (level === 'high') return 'var(--color-danger-text)';
    if (level === 'medium') return 'var(--color-warning-text)';
    return 'var(--color-text-secondary)';
}

export function sourceText(source) {
    return Object.hasOwn(SOURCE_TEXT, source) ? SOURCE_TEXT[source]() : source || '';
}

/** 确凿的上传者才给封禁按钮；推断出来的只是线索 */
export function isConfirmedUploader(uploader) {
    return !!uploader && uploader.strength === 'confirmed';
}

/** 图片在哪儿被用到：地点数 + 是否某人的当前头像 */
export function usageSummary(item) {
    const places = Array.isArray(item?.places) ? item.places.length : 0;
    return { places, avatar: !!item?.avatar_of };
}

/** 移除确认框的文字：没人在用 / 只在地点里 / 只是头像 / 两者都有 */
export function removeConfirmText(item) {
    const { places, avatar } = usageSummary(item);
    if (places && avatar) return t('admin:imageModeration.confirmRemove.both', { count: places });
    if (places) return t('admin:imageModeration.confirmRemove.places', { count: places });
    if (avatar) return t('admin:imageModeration.confirmRemove.avatar');
    return t('admin:imageModeration.confirmRemove.unused');
}

/** 已移除的图还差哪一步：原图没移走、CDN 缓存没刷新。返回要提示的问题列表（空 = 处理完毕） */
export function removalIssues(item) {
    if (item?.status !== 'removed') return [];
    const issues = [];
    if (item.object_state === 'move_failed' || item.object_state === 'in_place') issues.push('moveFailed');
    if (item.cdn_state === 'not_configured') issues.push('cdnNotConfigured');
    else if (item.cdn_state !== 'purged') issues.push('cdnFailed');
    return issues;
}

/** 移除后是否值得点「重试」：原图没移走，或配置了自动刷新但没刷成功 */
export function canRetryRemoval(item) {
    return removalIssues(item).some((issue) => issue === 'moveFailed' || issue === 'cdnFailed');
}

/** 高风险图默认不加载，点了才看；中低风险加载后模糊显示 */
export function loadsThumbnailUpfront(item) {
    return item?.risk_level !== 'high';
}

/** /users/me 的待处理数（有 manage_places 的管理员才有这个字段） */
export function imageModerationOpenCount(user) {
    const count = Number(user?.image_moderation_open_count);
    return Number.isFinite(count) && count > 0 ? count : 0;
}
