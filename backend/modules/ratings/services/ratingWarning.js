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
// 避雷：有“避雷”标签，或“均线之下 / 强烈拒绝”的人数超过一半。不看平均分：与卡片估计分的差评保护同一条件，
// 差评没过半时图标和卡片都按普通地点显示（与网页 places/rating.js 一致，见 doc/LOCAL_NEGATIVE_GUARD.md）
function isAvoidedPlace(place) {
    return !!place && (hasAvoidTag(place.category)
        || Number(place.rating_negative_count) > Number(place.rating_count) / 2);
}

module.exports={hasAvoidTag,hasExploreTag,AVOID_TAG,EXPLORE_TAG,isAvoidedPlace};
