// 原生聚餐页的地点关联：地图选中的站内地点回给原生，原生提案回来的关联换成接口的 place_refs。

function validId(value) {
    return Number.isSafeInteger(value) && value > 0;
}

/** 地图选中的站内地点 → 回给原生的 { place, placeId }；高德结果或手填没有 placeId */
export function pickedPlacePayload(place) {
    const name = place?.name || place?.address || null;
    const id = Number(place?.id);
    return { place: name, placeId: place && place.isMarked !== false && validId(id) && place.name ? id : null };
}

/**
 * 原生提案回传的 placeRefs（[{ index, id, name }]，index 是三个输入框里的位置）→ 接口的 place_refs：
 * index 换成在非空地点里的位置，名称必须与那一格的地点一致（手改过的不再关联）
 */
export function proposalPlaceRefs(rawRefs, rawPlaces) {
    const slots = Array.isArray(rawPlaces) ? rawPlaces.slice(0, 3).map(value => (typeof value === 'string' ? value.trim() : '')) : [];
    const refs = [];
    for (const ref of Array.isArray(rawRefs) ? rawRefs.slice(0, 3) : []) {
        const slot = Number(ref?.index);
        const id = Number(ref?.id);
        if (!Number.isInteger(slot) || slot < 0 || slot > 2 || !validId(id)) continue;
        const name = slots[slot];
        if (!name || typeof ref.name !== 'string' || ref.name.trim() !== name) continue;
        refs.push({ name, id, index: slots.slice(0, slot).filter(Boolean).length });
    }
    return refs;
}
