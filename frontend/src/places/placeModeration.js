import { t } from '../i18n/index.js';

// 地点 AI 初筛在创建者那一侧的显示（后端 backend/modules/places/doc/placeModeration.md）。
// 创建者读到自己没公开的地点时，行里带 moderation_held（被 AI 拦下、等管理员处理）和
// moderation_reasons（拦截类型代码）；这里只按代码显示固定文案，AI 写的说明不下发。

/** 与后端 placeModeration.REASONS 同序 */
export const MODERATION_REASONS = ['brief', 'unrelated', 'school', 'chain', 'harmful', 'image'];

/** 需要创建者处理的地点数（被 AI 拦下的 + 被驳回的）。旧后端没有 attention_place_count 时退回被驳回数 */
export function attentionPlaceCount(user) {
    const count = Number(user?.attention_place_count ?? user?.rejected_place_count);
    return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/** 被 AI 拦下、管理员还没处理 */
export const isHeldPlace = (place) => place?.moderation_status === 'pending' && place?.moderation_held === true;

/** 等人工复核、创建者这边没什么要做的（驳回后重新提交、AI 次数用完、曾被判为连锁或学校食堂） */
export const isManualReviewPlace = (place) => place?.moderation_status === 'pending' && place?.moderation_held === false;

/** 需要创建者处理：被 AI 拦下或被驳回 */
export const placeNeedsAttention = (place) => isHeldPlace(place) || place?.moderation_status === 'rejected';

// 键写成字面量，i18n 检查才能覆盖到
const REASON_TEXT = {
    brief: () => t('map:ui.moderation.reason.brief'),
    unrelated: () => t('map:ui.moderation.reason.unrelated'),
    school: () => t('map:ui.moderation.reason.school'),
    chain: () => t('map:ui.moderation.reason.chain'),
    harmful: () => t('map:ui.moderation.reason.harmful'),
    image: () => t('map:ui.moderation.reason.image')
};
const REASON_SHORT = {
    brief: () => t('map:ui.moderation.reasonShort.brief'),
    unrelated: () => t('map:ui.moderation.reasonShort.unrelated'),
    school: () => t('map:ui.moderation.reasonShort.school'),
    chain: () => t('map:ui.moderation.reasonShort.chain'),
    harmful: () => t('map:ui.moderation.reasonShort.harmful'),
    image: () => t('map:ui.moderation.reasonShort.image')
};

function knownReasons(place) {
    const reasons = Array.isArray(place?.moderation_reasons) ? place.moderation_reasons : [];
    return MODERATION_REASONS.filter((reason) => reasons.includes(reason));
}

/** 拦截原因的完整文案，每个原因一句 */
export function moderationReasonTexts(place) {
    return knownReasons(place).map((reason) => REASON_TEXT[reason]());
}

/** 拦截原因的短名，列表里用 */
export function moderationReasonShort(place) {
    return knownReasons(place).map((reason) => REASON_SHORT[reason]()).join(t('common:punctuation.listSeparator'));
}
