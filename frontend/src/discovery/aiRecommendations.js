// AI 搜索推荐（POST /api/places/search/ai）的整理与展示文字。
// 首页搜索（map/MapView.jsx 请求、map/MapUI.jsx 展示）与 iOS 原生选点页（map/nativeMapPicker.js）共用，两边看到的是同一种推荐。
import { t, tx } from '../i18n/index.js';
import { placeFilterFromAi } from '../places/placeFilter.js';
import { describePlaceFilter } from '../places/placeFilterText.js';

export const AI_RECOMMENDATION_LIMIT = 3;

/** 接口结果 → 最多 3 条带地点的推荐；每条带上 AI 从原话里读出、后端已套用的筛选（applied_filter，没有时为 null） */
export function normalizeAiRecommendations(result) {
    const appliedFilter = placeFilterFromAi(result?.filter);
    const list = Array.isArray(result?.recommendations)
        ? result.recommendations.filter((recommendation) => recommendation?.place).slice(0, AI_RECOMMENDATION_LIMIT)
        : (result?.recommendation?.place ? [result.recommendation] : []);
    return list.map((recommendation) => ({ ...recommendation, applied_filter: appliedFilter }));
}

/** 推荐上方说明用的筛选文字（不含「推荐已按你的要求筛选：」）；没有筛选时为空串 */
export function aiRecommendationFilterText(recommendations) {
    const filter = recommendations?.[0]?.applied_filter;
    return filter ? describePlaceFilter(filter) : '';
}

/** 一条推荐的展示文字：标题（幽幽子特别推荐 1/3）、匹配度、分类 · 人均 · 距地图中心 */
export function aiRecommendationDisplay({ place, match_percent, score, distance_km }, index, total) {
    const matchPercent = Number.isFinite(Number(match_percent)) ? Math.round(Number(match_percent)) : Math.round((Number(score) || 0) * 100);
    const distanceKm = distance_km == null ? Number.NaN : Number(distance_km);
    const distanceText = !Number.isFinite(distanceKm) ? '' : distanceKm < 1
        ? t('map:ui.fromCenterMeters', { distance: Math.round(distanceKm * 1000) })
        : t('map:ui.fromCenterKilometers', { distance: distanceKm.toFixed(1) });
    return {
        heading: tx('map:ui.recommendTitle', { counter: total > 1 ? ` ${index + 1}/${total}` : '' }),
        badge: tx('map:ui.matchPercent', { matchPercent }),
        subtitle: [place?.category, place?.per_person_cost ? t('map:ui.perPersonAbout', { per_person_cost: place.per_person_cost }) : '', distanceText]
            .filter(Boolean).join(' · ')
    };
}
