// 保存地点后后端返回的标签结果（POST /places、PUT /places/:id 的 tag_pending / tag_blocked / tag_terms / tag_overflow，
// 只在非空时出现）转成提示文字。网页标签选择器在选词时已经提示过，这里给 iOS 原生表单用（原生表单在本机加词，不先问后端）。
import { t } from '../i18n/index.js';

function names(value) {
    return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item) : [];
}

/** 一条提示（提示条一次只显示一条，几种结果用分号连起来）；没有要说的时为空字符串 */
export function tagSaveTip(response) {
    if (!response || typeof response !== 'object') return '';
    const joiner = t('map:category.listJoiner');
    const tips = [];
    const pending = names(response.tag_pending);
    const terms = names(response.tag_terms);
    const blocked = names(response.tag_blocked);
    const overflow = names(response.tag_overflow);
    if (pending.length) tips.push(t('map:category.savePendingTip', { tags: pending.join(joiner) }));
    if (terms.length) tips.push(t('map:category.saveTermsTip', { tags: terms.join(joiner) }));
    if (blocked.length) tips.push(t('map:category.saveBlockedTip', { tags: blocked.join(joiner) }));
    if (overflow.length) tips.push(t('map:category.saveOverflowTip', { tags: overflow.join(joiner) }));
    return tips.join(t('map:category.tipJoiner'));
}
