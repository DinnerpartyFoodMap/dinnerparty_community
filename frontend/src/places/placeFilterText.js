// 筛选的展示文字（人均范围、一句话说明）。筛选面板与 AI 推荐上方的说明共用；纯 JS，选点页控制器在 Node 测试里也能读。
import { normalizePlaceFilter, placeFilterRegionText } from './placeFilter.js';
import { t } from '../i18n/index.js';

/** 人均范围的一端：「80 元」，没设时为「不限」 */
export function placeFilterCostText(value, bound) {
    if (value !== null) return t('places:filter.costValue', { cost: value });
    return bound === 'min' ? t('places:filter.costNoMin') : t('places:filter.costNoMax');
}

/** 一句话说明筛选（AI 推荐上方用）：包含的标签、排除的标签、人均范围；没有内容时为空串 */
export function describePlaceFilter(raw) {
    const filter = normalizePlaceFilter(raw);
    const parts = [];
    if (filter.province) parts.push(t('places:filter.regionSummary', { region: placeFilterRegionText(filter) }));
    if (filter.tags.length) parts.push(filter.tags.join(t('places:filter.tagJoiner')));
    if (filter.excludeTags.length) parts.push(t('places:filter.excludeSummary', { tags: filter.excludeTags.join(t('places:filter.tagJoiner')) }));
    if (filter.minCost !== null || filter.maxCost !== null) {
        parts.push(t('places:filter.costSummary', {
            range: t('places:filter.costRange', { min: placeFilterCostText(filter.minCost, 'min'), max: placeFilterCostText(filter.maxCost, 'max') })
        }));
    }
    return parts.join(' · ');
}
