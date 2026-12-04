// 聚餐提案的评论与提案区显示规则（网页详情页与 iOS 原生页的网页侧共用）。
// 后端规则见 backend/modules/community/doc/README.md#聚餐活动：纯文本、连续空白折成一个空格、1–200 个字（码位）。
import { t } from '../i18n/index.js';

export const DINNER_COMMENT_MAX = 200;
/** 每份提案默认只显示最新几条评论，其余点「查看全部」展开 */
export const DINNER_COMMENT_PREVIEW = 3;
/** 输入框的 maxLength 按 UTF-16 计数：200 个码位最多 400 个 UTF-16 单元，真正的上限在提交时按码位检查 */
export const DINNER_COMMENT_INPUT_MAX = DINNER_COMMENT_MAX * 2;

const pad = value => String(value).padStart(2, '0');

export function normalizeDinnerComment(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/** 提交前的检查：'empty' / 'tooLong' / ''（与后端同一口径，后端为准） */
export function dinnerCommentError(text) {
    const value = normalizeDinnerComment(text);
    if (!value) return 'empty';
    return Array.from(value).length > DINNER_COMMENT_MAX ? 'tooLong' : '';
}

/** 提交前检查不通过时的提示（'empty' / 'tooLong'），通过时为空串 */
export function dinnerCommentErrorText(text) {
    const problem = dinnerCommentError(text);
    if (problem === 'empty') return t('dinner:comments.empty');
    if (problem === 'tooLong') return t('dinner:comments.tooLong');
    return '';
}

/** 默认显示最新 DINNER_COMMENT_PREVIEW 条（仍按时间先后排列），展开后显示全部 */
export function visibleDinnerComments(comments, expanded = false) {
    const list = Array.isArray(comments) ? comments : [];
    return expanded ? list : list.slice(-DINNER_COMMENT_PREVIEW);
}

/** 评论时间：今年的写「12/04 18:02」，跨年的带上年份「2025/12/04 18:02」 */
export function formatDinnerCommentTime(value, now = new Date()) {
    if (!value) return '';
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '';
    const day = `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    return date.getFullYear() === now.getFullYear() ? day : `${date.getFullYear()}/${day}`;
}

/** 交了提案的成员，按加入者列表的顺序 */
export function proposalMembers(item) {
    return (item?.members || []).filter(member => member?.proposal);
}

/**
 * 提案区显示什么：
 * - 'list'：聚餐内的人（和管理员）看到平铺的提案；没有提案又不接受提案时不显示
 * - 'membersOnly'：其他人只看到「加入聚餐后可以看到大家的提案和评论」，只在还能加入、还接受提案时显示
 * - 'hidden'：不显示提案区
 */
export function dinnerProposalsMode(item, { canJoin = true } = {}) {
    if (!item) return 'hidden';
    if (item.can_view_proposals) return proposalMembers(item).length || item.accept_proposals ? 'list' : 'hidden';
    const full = item.max_participants != null && item.participant_count >= item.max_participants;
    return item.accept_proposals && !item.is_ended && !full && canJoin ? 'membersOnly' : 'hidden';
}

/** 自己那份提案下的评论条数（清空提案前提示会一起删掉） */
export function ownProposalCommentCount(item, userId) {
    if (userId == null) return 0;
    const own = item?.members?.find(member => String(member.id) === String(userId));
    return own?.proposal?.comments?.length || 0;
}

/** 提案块的锚点 id（从提案里的地点回来时滚到这里）；住民 id 已按 dinnerReturn.js 的规则校验过 */
export function dinnerProposalAnchor(memberId) {
    return `dinner-proposal-${memberId}`;
}
