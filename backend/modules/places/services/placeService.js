const { db } = require('../../../infrastructure/database');
const { normalizeImageUrls } = require('../../media/services/imageUrls');
const { filterRemovedImageUrls } = require('../../media/services/imageReferences');
const { enqueuePlaceCreatedNotifications, wakeNotificationWorker } = require('./placeNotifications');
const { RATING_COLUMNS_SQL, isValidScore, defaultCreationScore, insertCreationRating } = require('../../ratings/services/placeRatings');
const { registerNewPlaceSync, scheduleModeration } = require('./placeModeration');
const { parseCategoryNames, normalizeCategoryList,
    getCategoryNameLength, PLACE_CATEGORY_MAX_LENGTH, HTML_TAG_PATTERN } = require('./categoryMerges');
const { publicTagNames, resolveTagInput } = require('./placeTags');
const { hasExploreTag } = require('../../ratings/services/ratingWarning');
const { placeDescriptionLength } = require('./placeDescriptionText');

// Shared validation and creation for every path that adds a marker (web/App,
// QQ Bot, public diaries). Insertion is synchronous so callers can run it
// inside their own SQLite transaction; network work happens only after commit.
const PLACE_NAME_MAX_LENGTH = 120;
const PLACE_DESCRIPTION_MAX_LENGTH = 1000;
// 描述最少字数，不算空白、标点和表情（placeDescriptionText.js）；与前端 src/places/placeDescription.js 一致
const PLACE_DESCRIPTION_MIN_LENGTH = 15;
const PLACE_ADDRESS_MAX_LENGTH = 250;
// The map (Web Mercator) ends at ±85.0511°. Clicking the blank area beyond it still yields
// 85°–90°, and the frontend marker layer drops such points (cluster/engine.js
// MAX_MERCATOR_LAT), so a place saved there could never be shown or selected.
const PLACE_MAX_LATITUDE = 85.0511;
const LATITUDE_RULE = { fieldLabel: '纬度', min: -PLACE_MAX_LATITUDE, max: PLACE_MAX_LATITUDE };
const LONGITUDE_RULE = { fieldLabel: '经度', min: -180, max: 180 };

const PLACE_WITH_NAMES_SQL = `SELECT p.*, u.username AS creator_name, uu.username AS updated_by_name,${RATING_COLUMNS_SQL}
                 FROM Place p
                 LEFT JOIN User u ON p.creator_id = u.id
                 LEFT JOIN User uu ON p.updated_by = uu.id
                 WHERE p.id = ?`;

// allowHtml：只给地点描述用。描述按 Markdown（含 HTML）显示，网页由 DOMPurify 按白名单清理后才插入，
// 不能显示格式的地方（分享页、QQ 机器人等）先转成纯文字，所以保存时不必拒绝 HTML；
// 店名、分类、地址等字段会被直接拼进各种文字与卡片，仍只接受纯文本。
function normalizePlainTextField(value, {
    fieldLabel,
    maxLength,
    required = false,
    allowHtml = false
}) {
    if (value == null || value === '') {
        if (required) {
            return { error: `${fieldLabel}不能为空` };
        }
        return { value: '' };
    }

    if (typeof value !== 'string') {
        return { error: `${fieldLabel}必须是字符串` };
    }

    const normalized = value.trim();
    if (required && !normalized) {
        return { error: `${fieldLabel}不能为空` };
    }
    if (normalized.length > maxLength) {
        return { error: `${fieldLabel}不能超过 ${maxLength} 个字符` };
    }
    if (!allowHtml && HTML_TAG_PATTERN.test(normalized)) {
        return { error: `${fieldLabel}仅支持纯文本` };
    }
    return { value: normalized };
}

/** 地点描述：去首尾空白、最多 1000 字，接受 Markdown 与 HTML（显示前会清理或转纯文字）。新增、编辑、修改申请与 QQ 机器人共用 */
function normalizePlaceDescription(value) {
    return normalizePlainTextField(value, { fieldLabel: '描述', maxLength: PLACE_DESCRIPTION_MAX_LENGTH, allowHtml: true });
}

/** 描述太短时返回 { error }，否则 null。新增地点必查；编辑、修改申请只在描述有改动时查（老地点改别的字段不受影响） */
function checkPlaceDescriptionMinLength(value) {
    if (placeDescriptionLength(value) >= PLACE_DESCRIPTION_MIN_LENGTH) return null;
    return { error: `描述至少写 ${PLACE_DESCRIPTION_MIN_LENGTH} 个字（不算空格、标点和表情），可以写招牌菜、价格、营业时间或怎么找到` };
}

/** 编辑时描述是否改了：和现有描述比较（都去首尾空白） */
function placeDescriptionChanged(next, current) {
    return String(next ?? '').trim() !== String(current ?? '').trim();
}

// Strict: null, '', booleans and arrays are rejected instead of becoming 0.
function normalizeCoordinate(value, {
    fieldLabel,
    min,
    max
}) {
    const isNumericString = typeof value === 'string' && value.trim() !== '';
    if (typeof value !== 'number' && !isNumericString) {
        return { error: `${fieldLabel}必须是有效数字` };
    }
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) {
        return { error: `${fieldLabel}必须是有效数字` };
    }
    if (numericValue < min || numericValue > max) {
        return { error: `${fieldLabel}超出有效范围` };
    }
    return { value: numericValue };
}

/** Validates whichever of latitude/longitude is present (edits and modification requests). */
function normalizePlaceCoordinates(input = {}) {
    const value = {};
    for (const [key, rule] of [['latitude', LATITUDE_RULE], ['longitude', LONGITUDE_RULE]]) {
        if (input[key] === undefined) continue;
        const coordinate = normalizeCoordinate(input[key], rule);
        if (coordinate.error) return coordinate;
        value[key] = coordinate.value;
    }
    return { value };
}

// Optional positive integer. Decimals are rejected instead of truncated.
function normalizePerPersonCost(value) {
    if (value === null || value === undefined || value === '') return { value: null };
    let numericValue = NaN;
    if (typeof value === 'number') numericValue = value;
    else if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) numericValue = Number(value);
    if (!Number.isSafeInteger(numericValue) || numericValue <= 0) {
        return { error: '人均价格需为正整数' };
    }
    return { value: numericValue };
}

/**
 * Validates a new place. Returns { value } with normalized fields or { error }.
 * `address` is optional; image arrays are passed through the existing URL normalizer.
 */
function validateNewPlace(input = {}) {
    const name = normalizePlainTextField(input.name, { fieldLabel: '名称', maxLength: PLACE_NAME_MAX_LENGTH, required: true });
    if (name.error) return name;
    const category = normalizePlainTextField(input.category, { fieldLabel: '分类', maxLength: PLACE_CATEGORY_MAX_LENGTH });
    if (category.error) return category;
    const categoryList = normalizeCategoryList(category.value);
    if (categoryList.error) return categoryList;
    const description = normalizePlaceDescription(input.description);
    if (description.error) return description;
    const descriptionTooShort = checkPlaceDescriptionMinLength(description.value);
    if (descriptionTooShort) return descriptionTooShort;
    const address = normalizePlainTextField(input.address, { fieldLabel: '地址', maxLength: PLACE_ADDRESS_MAX_LENGTH });
    if (address.error) return address;
    const latitude = normalizeCoordinate(input.latitude, LATITUDE_RULE);
    if (latitude.error) return latitude;
    const longitude = normalizeCoordinate(input.longitude, LONGITUDE_RULE);
    if (longitude.error) return longitude;
    const cost = normalizePerPersonCost(input.per_person_cost);
    if (cost.error) return cost;
    // The creator's own rating; without one, 避雷 → 强烈拒绝 and anything else → 强烈推荐.
    // 待探索 places (not visited yet) get no creator rating at all.
    const ratingTags = publicTagNames(db._raw, categoryList.names);
    const exploring = hasExploreTag(ratingTags);
    const rating = exploring
        ? null
        : input.rating === undefined || input.rating === null
            ? defaultCreationScore(ratingTags)
            : input.rating;
    if (!exploring && !isValidScore(rating)) return { error: '评价无效' };
    return {
        value: {
            name: name.value,
            description: description.value,
            address: address.value || null,
            latitude: latitude.value,
            longitude: longitude.value,
            category: categoryList.value,
            categoryNames: categoryList.names,
            per_person_cost: cost.value,
            rating,
            rating_input_kind:exploring?'none':['explicit','default'].includes(input.rating_input_kind)?input.rating_input_kind:input.rating==null?'default':'unknown',
            exterior_images: input.exterior_images ? JSON.stringify(normalizeImageUrls(input.exterior_images)) : null,
            menu_images: input.menu_images ? JSON.stringify(normalizeImageUrls(input.menu_images)) : null
        }
    };
}

// 同一经纬度（按表单显示的 6 位小数，约 0.1 米）同名的地点只能有一个；被驳回的不算。
// 网络卡顿时重复提交、回应丢失后重试都会落到这里。
const SAME_POSITION_EPSILON = 5e-7;
function findSamePositionPlace(name, latitude, longitude) {
    return db._raw.prepare(`SELECT id, creator_id FROM Place
                            WHERE name = ? AND ABS(latitude - ?) < ? AND ABS(longitude - ?) < ?
                              AND moderation_status != 'rejected'
                            ORDER BY id LIMIT 1`).get(name, latitude, SAME_POSITION_EPSILON, longitude, SAME_POSITION_EPSILON) || null;
}

function duplicatePlaceError(existing, creatorId) {
    return Object.assign(new Error('duplicate_place'), {
        status: 409,
        code: 'duplicate_place',
        publicMessage: '这个位置已经有同名地点了',
        placeId: existing.id,
        own: !!creatorId && existing.creator_id === creatorId
    });
}

/**
 * Inserts a validated place, its categories, the creator's rating and its new-place notifications.
 * Must be called inside a transaction (or wrapped by createPlace) so all rows
 * commit or roll back together. Performs no network work.
 * Throws a 409 `duplicate_place` error when the same name already exists at the same position.
 */
function insertPlaceSync(place, creatorId, { source, onTags }) {
    const existing = findSamePositionPlace(place.name, place.latitude, place.longitude);
    if (existing) throw duplicatePlaceError(existing, creatorId);
    const info = db._raw.prepare(`INSERT INTO Place (name, description, latitude, longitude, category, exterior_images, menu_images,
                                      per_person_cost, address, creator_id, updated_time, updated_by)
                                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)`).run(
        place.name,
        place.description,
        place.latitude,
        place.longitude,
        '',
        filterRemovedImageUrls(place.exterior_images || null),
        filterRemovedImageUrls(place.menu_images || null),
        place.per_person_cost,
        place.address || null,
        creatorId,
        creatorId
    );
    const placeId = Number(info.lastInsertRowid);
    const tags = resolveTagInput(db._raw, placeId, place.category, creatorId);
    if (tags.value) db._raw.prepare('UPDATE Place SET category = ? WHERE id = ?').run(tags.value, placeId);
    onTags?.(tags);
    // Non-admin places start hidden from others until the moderation check passes.
    registerNewPlaceSync(placeId, creatorId, source);
    if (!hasExploreTag(tags.names)) {
        insertCreationRating(placeId, creatorId, place.rating ?? defaultCreationScore(tags.names),Date.now(),place.rating_input_kind==='explicit'?'creation_explicit':place.rating_input_kind==='default'?'creation_default':'unknown');
    }
    const revisionId=require('./placeRevisions').recordPlaceRevision({placeId,authorId:creatorId,path:source||'create'});
    require('./creatorDescriptions').bindCreatorDescription(db._raw,placeId,{source:'creator_submission',revisionId});
    enqueuePlaceCreatedNotifications([placeId], { source });
    return placeId;
}

// Follow-up work for committed new places: vector refresh, the moderation check and notification delivery.
function afterPlacesCreated(placeIds) {
    const ids = (placeIds || []).filter((id) => Number.isSafeInteger(Number(id)));
    if (!ids.length) return;
    setImmediate(() => {
        try {
            const { queuePlaceVectorSync } = require('../../preferences/services/placeVectorService');
            ids.forEach((id) => queuePlaceVectorSync(id));
        } catch (_) { /* the vector retry worker picks it up later */ }
        wakeNotificationWorker();
        // 省 / 市 / 区（地区筛选）：后台批量逆地理编码
        try { require('./placeRegions').wakePlaceRegionWorker(); } catch (_) { /* the region worker picks it up later */ }
        try { require('./placeChainTags').wakePlaceChainWorker(); } catch (_) { /* the chain worker picks it up later */ }
        try { require('./placeTags').wakeTagConsumers(db._raw); } catch (_) { /* the periodic workers pick it up later */ }
    });
    scheduleModeration(ids);
}

function getPlaceWithNames(placeId) {
    return db._raw.prepare(PLACE_WITH_NAMES_SQL).get(placeId) || null;
}

/** Validates and creates a place in its own transaction. Throws { status, publicMessage } on invalid input. */
async function createPlace(input, creatorId, { source, onTags }) {
    let validated = validateNewPlace(input);
    if (validated.error) {
        throw Object.assign(new Error(validated.error), { status: 400, publicMessage: validated.error });
    }
    // Early answer before the rating computation; insertPlaceSync checks again inside the transaction.
    const existing = findSamePositionPlace(validated.value.name, validated.value.latitude, validated.value.longitude);
    if (existing) throw duplicatePlaceError(existing, creatorId);
    let placeId;
    for(let attempt=0;attempt<2;attempt++){
        if(creatorId)require('../../accounts/services/userAccess').requireWritableUser(creatorId);
        const {context,same}=require('../../ratings/services/ratingSnapshot');
        const snapshot=context(),score=validated.value.rating,weight=require('../../ratings/services/ratingReputation').userRatingWeight(creatorId);
        // 待探索 places have no creator rating (score null): summarise them like a place nobody has rated.
        const result=await require('../../../infrastructure/numericAlgorithmClient').compute('ratingsummary',{...snapshot,place_ids:[1],ratings:creatorId&&isValidScore(score)?[{place_id:1,user_id:creatorId,score,weight}]:[]});
        placeId=db._raw.transaction(()=>{
            if(creatorId)require('../../accounts/services/userAccess').requireWritableUser(creatorId);
            // A duplicate that committed meanwhile also changes the snapshot; report the duplicate, not a retry.
            const duplicate=findSamePositionPlace(validated.value.name,validated.value.latitude,validated.value.longitude);
            if(duplicate)throw duplicatePlaceError(duplicate,creatorId);
            if(!same(snapshot.input_revision))return null;
            const current = validateNewPlace(input);
            if (current.error) throw Object.assign(new Error(current.error), { status: 400, publicMessage: current.error });
            if (current.value.rating !== score || current.value.rating_input_kind !== validated.value.rating_input_kind) {
                validated = current;
                return null;
            }
            const id=insertPlaceSync(current.value,creatorId,{source,onTags});
            require('../../ratings/services/ratingSummaryAdapter').writeSummary(id,result.summaries[0]);
            return id;
        }).immediate();
        if(placeId)break;
    }
    if(!placeId)throw require('../../../infrastructure/numericAlgorithmClient').failure(409,'stale_input');
    afterPlacesCreated([placeId]);
    return getPlaceWithNames(placeId);
}

module.exports = {
    PLACE_NAME_MAX_LENGTH,
    PLACE_CATEGORY_MAX_LENGTH,
    PLACE_DESCRIPTION_MAX_LENGTH,
    PLACE_DESCRIPTION_MIN_LENGTH,
    placeDescriptionLength,
    checkPlaceDescriptionMinLength,
    placeDescriptionChanged,
    PLACE_MAX_LATITUDE,
    HTML_TAG_PATTERN,
    parseCategoryNames,
    getCategoryNameLength,
    normalizeCategoryList,
    normalizePlainTextField,
    normalizePlaceDescription,
    normalizeCoordinate,
    normalizePlaceCoordinates,
    normalizePerPersonCost,
    validateNewPlace,
    findSamePositionPlace,
    insertPlaceSync,
    afterPlacesCreated,
    getPlaceWithNames,
    createPlace
};
