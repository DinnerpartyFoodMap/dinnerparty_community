// Explicit community warnings are independent of model-generated categories.
const AVOID_TAG='避雷';
function hasAvoidTag(category){
    return (Array.isArray(category)?category:[category]).some(value=>String(value||'').split(/[,，/、|]/).some(tag=>tag.trim()===AVOID_TAG));
}
// “待探索”：还没去过、先标记的地点。创建时不写创建者评价；没人评价前地图上显示问号图标（与网页 places/rating.js 一致）
const EXPLORE_TAG='待探索';
function hasExploreTag(category){
    return (Array.isArray(category)?category:[category]).some(value=>String(value||'').split(/[,，/、|]/).some(tag=>tag.trim()===EXPLORE_TAG));
}
const AVOID_BELOW_AVERAGE = 2.5;
function isAvoidedPlace(place) {
    return !!place && (hasAvoidTag(place.category) || Number(place.rating_count) > 0
        && (Number(place.rating_average) < AVOID_BELOW_AVERAGE
            || Number(place.rating_negative_count) > Number(place.rating_count) / 2));
}

module.exports={hasAvoidTag,hasExploreTag,AVOID_TAG,EXPLORE_TAG,AVOID_BELOW_AVERAGE,isAvoidedPlace};
