const express = require("express");
const router = express.Router();
const { db, isVectorSearchAvailable } = require("../../../infrastructure/database");
const { requireAuth, requireAuthWithCode, attachViewer } = require("../../accounts/middleware/auth");
const { hasPermission } = require("../../admin/services/adminPermissions");
const { queuePlaceVectorSync, deletePlaceVector } = require('../../preferences/services/placeVectorService');
const { normalizeImageUrls } = require('../../media/services/imageUrls');
const {
    PLACE_CATEGORY_MAX_LENGTH,
    normalizeCategoryList,
    normalizePlainTextField,
    normalizePlaceDescription,
    checkPlaceDescriptionMinLength,
    placeDescriptionChanged,
    normalizePlaceCoordinates,
    normalizePerPersonCost,
    createPlace
} = require('../services/placeService');
const { resolveTagInput, wakeTagConsumers } = require('../services/placeTags');
const { searchMaterials } = require('../../discovery/services/placeSearchMaterial');
const { createPlaceRequest } = require('../services/placeRequestService');
const { drawRecommendation, personalizeCandidates, prepareNearbyRecommendation } = require('../../discovery/services/randomRecommendation');
const { getUserPreference } = require('../../preferences/services/userPreferenceService');
const { RATING_COLUMNS_SQL } = require('../../ratings/services/placeRatings');
const { viewerPlaceSql, canViewPlace } = require('../services/placeVisibility');
const { notBlockedSql } = require('../../accounts/services/userRelations');
const { commentsForPlace } = require('../../community/services/residentComments');
const { ownerEditTransitionSync, ownModerationFields, scheduleModeration, checkOwnerEdit, reviewNote, withdrawCreationRequests } = require('../services/placeModeration');
const { listPlaces } = require('../services/placeList');
const { rateLimit, detailIdMember } = require('../../../http/middleware/rateLimit');
const { placeDinners, countPlaceDinners } = require('../../community/services/dinnerMemories');
// 防爬限流的计数对象：地点 id（反复看同一家不扣额度）
const placeIdMember = detailIdMember();
async function projectRatingViews(rows,viewerId,{map=false,bounds=null}={}){
    const configured=Number(process.env.MAP_EAGER_RATING_LIMIT??100),limit=Number.isSafeInteger(configured)&&configured>=0&&configured<=500?configured:100;
    const visible=rows.filter(r=>!bounds||r.longitude>=bounds.minLng&&r.longitude<=bounds.maxLng&&r.latitude>=bounds.minLat&&r.latitude<=bounds.maxLat);
    const candidates=map&&visible.length>limit?[]:visible,ids=new Set(candidates.map(r=>r.id));
    let mine=require('../../ratings/services/ratingSnapshot').viewerRatings(viewerId);
    const base=row=>({...row,rating_estimate:null,rating_risk:null,predicted_rating:null,rating_mine:mine.get(row.id)??null,rating_viewer_id:viewerId??null,...(map?{rating_deferred:!ids.has(row.id),rating_eager_limit:limit}:{})});
    if(!candidates.length)return rows.map(base);
    try{const views=await require('../../ratings/services/ratingEstimateAdapter').ratingViews(candidates.map(r=>r.id),viewerId),estimates=new Map(views.estimates.map(r=>[r.place_id,r])),predictions=new Map(views.predictions.map(r=>[r.place_id,r]));
        mine=require('../../ratings/services/ratingSnapshot').viewerRatings(viewerId);
        return rows.map(row=>({...base(row),rating_estimate:estimates.get(row.id)??null,rating_risk:estimates.get(row.id)?.risk??null,predicted_rating:predictions.get(row.id)??null}));
    }catch{return rows.map(base);}
}
function visibleProjectedRows(rows,viewer,detail=false){
    // Synchronous final authorization: projection may have awaited a newer snapshot.
    // 一次读出全部地点的当前状态和观看者的屏蔽名单：地图缩小时一次几千行，逐行查询要上百毫秒
    if(!rows.length)return rows;
    const currentById=new Map(db._raw.prepare('SELECT id,creator_id,moderation_status FROM Place WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(rows.map(row=>row.id))).map(row=>[row.id,row]));
    const blocked=require('../../accounts/services/userRelations').blockedUserIds(viewer?.id);
    return rows.filter(row=>{const current=currentById.get(row.id);return current&&!(current.creator_id!=null&&blocked.has(String(current.creator_id)))&&(detail?canViewPlace(current,viewer):current.moderation_status==='visible'||String(current.creator_id)===String(viewer?.id));});
}
router.use(require('./placeCheckIns'));
router.use((req,res,next)=>req.method==='GET'&&req.path!=='/regions'&&!/\/(?:diaries|dinners|edit-context)\/?$/i.test(req.path)?require('../../ratings/services/ratingSummaryAdapter').ratingsReadMiddleware(req,res,next):next());

// 原来的“列出全部地点”（GET /places）：一次给出全部地点的完整行和创建者用户名，前端早已不用，停用（防爬，
// http/doc/README.md#数据访问限流）。初筛中 / 待复核的地点只给创建者本人（doc/placeModeration.md），
// 下面几个读取接口仍用 attachViewer 识别观看者；观看者屏蔽了的住民创建的地点也不返回（accounts/services/userRelations.js）
router.get("/", (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(410).json({ error: '这个接口已停用，请更新到最新版本' });
});

// v2.2.4 将成功响应视为整个查询范围的数据，点击标记时直接用返回的地点行打开卡片。
// 保留范围内所有可见地点及其详情，访问频次由 legacy 策略控制。
router.get("/nearby", attachViewer, rateLimit('legacy'), (req, res) => {
    res.set('Cache-Control','no-store');
    const { minLng, minLat, maxLng, maxLat } = req.query;
    if (![minLng, minLat, maxLng, maxLat].every(Boolean)) return res.status(400).json({ error: "缺少范围参数" });
    const names=['minLng','minLat','maxLng','maxLat'],viewKeys=names.map(name=>'view'+name[0].toUpperCase()+name.slice(1));
    let bounds=null;
    if(viewKeys.some(name=>req.query[name]!==undefined)){
        if(!viewKeys.every(name=>typeof req.query[name]==='string'&&req.query[name].trim()!==''&&Number.isFinite(Number(req.query[name]))))return res.status(400).json({error:'地图视野范围无效'});
        // 视野只决定哪些地点预取评价，超出请求范围的部分截掉即可：旧版前端在地图缩得很小时
        // 会发出超过 ±180 的视野经度（世界横向重复），而请求范围已截到 ±180，不能因此让整次加载失败
        const view=Object.fromEntries(names.map((name,k)=>[name,Number(req.query[viewKeys[k]])]));
        bounds={minLng:Math.max(view.minLng,Number(minLng)),maxLng:Math.min(view.maxLng,Number(maxLng)),minLat:Math.max(view.minLat,Number(minLat)),maxLat:Math.min(view.maxLat,Number(maxLat))};
        if(!(bounds.minLng<bounds.maxLng&&bounds.minLat<bounds.maxLat))return res.status(400).json({error:'地图视野范围无效'});
    }
    const sql = `SELECT p.*, u.username AS creator_name, uu.username AS updated_by_name, pr.province, pr.city, pr.district,${RATING_COLUMNS_SQL}
                 FROM Place p
                 LEFT JOIN User u ON p.creator_id = u.id
                 LEFT JOIN User uu ON p.updated_by = uu.id
                 LEFT JOIN PlaceRegion pr ON pr.place_id = p.id
                 WHERE p.longitude BETWEEN ? AND ? AND p.latitude BETWEEN ? AND ? AND ${viewerPlaceSql('p')}
                   AND ${notBlockedSql('p.creator_id')}`;
    const params = [minLng, maxLng, minLat, maxLat, req.viewer?.id ?? null, req.viewer?.id ?? null];
    db.all(sql, params, async (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(visibleProjectedRows(await projectRatingViews(rows,req.viewer?.id,{map:true,bounds}),req.viewer));
    });
});

// 有公开地点的省 / 市 / 区（地区筛选的下拉栏；services/placeRegions.js），公共缓存五分钟（http/middleware/publicCache.js）
router.get("/regions", (req, res) => {
    try {
        res.json({ regions: require('../services/placeRegions').regionTree() });
    } catch (error) {
        res.locals.unhandledError = error;
        res.status(500).json({ error: '地区列表加载失败，请稍后重试' });
    }
});

// 旧的地图标记快照（services/placeMarkers.js）：全部公开地点的精简字段，公共缓存（http/middleware/publicCache.js）。
// 新版前端改用分层瓦片（/places/tiles，services/placeTiles.js），这里只留给 2026-11-15 之后、瓦片之前的 App。
// 它一次给出全部店名和坐标，是最大的抓取口子：旧版 App 更新完以后设 LEGACY_MARKER_SNAPSHOT=off 关掉（回 410），
// 并在 ESA 上刷新这个路径的缓存。
router.get("/markers", rateLimit('legacy'), async (req, res) => {
    if (String(process.env.LEGACY_MARKER_SNAPSHOT || 'on').trim().toLowerCase() === 'off') {
        return res.status(410).json({ error: '这个接口已停用，请更新到最新版本' });
    }
    try {
        const snapshot = await require('../services/placeMarkers').markerSnapshot();
        const encoding = req.acceptsEncodings('br') ? 'br' : (req.acceptsEncodings('gzip') ? 'gzip' : null);
        res.set('Content-Type', 'application/json; charset=utf-8');
        res.set('ETag', snapshot.etag);
        res.vary('Accept-Encoding');
        if (encoding) res.set('Content-Encoding', encoding);
        // ETag 已设：If-None-Match 对得上时 res.send 回 304
        res.send(encoding === 'br' ? snapshot.br : encoding === 'gzip' ? snapshot.gzip : snapshot.identity);
    } catch (error) {
        res.locals.unhandledError = error;
        res.removeHeader('Content-Encoding');
        res.status(500).json({ error: '地点加载失败，请稍后重试' });
    }
});

// 地图标记的个人部分（与 /markers 合用）：自己创建、还在审核中或未通过的地点（完整行，只有自己看得到），
// 以及观看者屏蔽的住民创建的公开地点 id（地图上要去掉）。游客两项都为空
router.get("/overlay", attachViewer, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const viewer = req.viewer;
    if (!viewer) return res.json({ own: [], hidden_ids: [] });
    try {
        const own = db._raw.prepare(`SELECT p.*, u.username AS creator_name, uu.username AS updated_by_name, pr.province, pr.city, pr.district,${RATING_COLUMNS_SQL}
                 FROM Place p
                 LEFT JOIN User u ON p.creator_id = u.id
                 LEFT JOIN User uu ON p.updated_by = uu.id
                 LEFT JOIN PlaceRegion pr ON pr.place_id = p.id
                 WHERE p.creator_id = ? AND p.moderation_status <> 'visible'
                   AND p.longitude IS NOT NULL AND p.latitude IS NOT NULL
                 ORDER BY p.id`).all(viewer.id);
        const hiddenIds = db._raw.prepare(`SELECT p.id FROM Place p
                 JOIN UserBlock ub ON ub.blocked_id = p.creator_id
                 WHERE ub.user_id = ? AND p.moderation_status = 'visible'
                 ORDER BY p.id`).all(String(viewer.id)).map((row) => row.id);
        res.json({ own: ownModerationFields(visibleProjectedRows(await projectRatingViews(own, viewer.id, { map: true }), viewer), viewer.id), hidden_ids: hiddenIds });
    } catch (error) {
        res.locals.unhandledError = error;
        res.status(500).json({ error: '地点加载失败，请稍后重试' });
    }
});

// 地点列表页（services/placeList.js）：可按标签、人均筛选，按综合评价与口味加权评价排序；不返回经纬度和地址
router.get("/list", attachViewer, rateLimit('list'), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        res.json(await listPlaces(req.query, req.viewer?.id ?? null));
    } catch (error) {
        res.locals.unhandledError = error;
        const status = [409, 503].includes(error.status) ? error.status : 500;
        res.status(status).json({ error: status === 409 ? '列表已更新，请重新加载' : '地点列表加载失败，请稍后重试' });
    }
});

// Discovery uses the selected circle, independently of map zoom (legacy default 5 km).
router.get("/random", (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // Public discovery remains available, but a supplied identity must pass the
    // same JWT/session checks as favorites. Never accept a user ID in the query.
    if (req.get('Authorization')) return requireAuth(req, res, next);
    next();
}, async (req, res) => {
    const coordinate = (value, limit) => typeof value === 'string' && value.trim() !== ''
        && Number.isFinite(Number(value)) && Math.abs(Number(value)) <= limit;
    if (!coordinate(req.query.lat, 90) || !coordinate(req.query.lng, 180)) {
        return res.status(400).json({ error: '地图中心坐标无效' });
    }
    const rawIds = req.query.excludeIds;
    if (rawIds !== undefined && (typeof rawIds !== 'string' || !/^\d+(,\d+)?$/.test(rawIds))) {
        return res.status(400).json({ error: '最近推荐地点参数无效' });
    }
    const excludedIds = rawIds ? rawIds.split(',').map(Number) : [];
    if (excludedIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
        return res.status(400).json({ error: '最近推荐地点参数无效' });
    }
    res.set('Cache-Control', 'no-store');
    try {
        const center = { lat: Number(req.query.lat), lng: Number(req.query.lng) };
        const radiusKm = require('../../discovery/services/randomRecommendation').randomRadius(req.query.radiusKm);
        let preference=null;try{if(req.user&&isVectorSearchAvailable())preference=await getUserPreference(req.user.id);}catch{}
        const personalize = (candidates) => {
            if (req.user && isVectorSearchAvailable()) {
                try {
                    return personalizeCandidates(db._raw, candidates, preference);
                } catch (error) {
                    console.warn('随机推荐偏好暂不可用，使用基础权重:', error.message);
                }
            }
            return { candidates, personalized: false };
        };
        const {candidates,personalize:choice}=await prepareNearbyRecommendation(db._raw,center,req.user?.id??null,personalize,radiusKm);
        res.json(drawRecommendation(candidates, excludedIds, Math.random, choice));
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ error: error.message });
        console.error('随机推荐失败', error);
        res.status(error.status===409?409:500).json({ error: error.status===409?'地点已更新，请重新抽取':'随机推荐加载失败，请稍后重试' });
    }
});

// 地点相关的公开日记片段（按日记去重计数、游标分页；只读取仍处于公开状态的快照）
router.get("/:id/diaries", attachViewer, rateLimit('detail', { member: placeIdMember }), (req, res) => {
    res.set('Cache-Control', 'no-store');
    const place = db._raw.prepare('SELECT id, creator_id, moderation_status FROM Place WHERE id = ?').get(req.params.id);
    if (place && !canViewPlace(place, req.viewer)) return res.status(404).json({ error: '地点不存在' });
    try {
        res.json(require('../../journeys/services/journeyPublication').placeDiaries(req.params.id,
            { cursor: req.query.cursor, limit: req.query.limit, viewerId: req.viewer?.id ?? null }));
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message });
        res.locals.unhandledError = error;
        res.status(500).json({ error: '相关日记加载失败，请稍后重试' });
    }
});

router.get('/:id/dinners', attachViewer, rateLimit('detail', { member: placeIdMember }), (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        res.json(placeDinners(req.params.id, req.viewer, req.query));
    } catch (error) {
        if (error.publicMessage) return res.status(error.status).json({ code: error.code, error: error.publicMessage });
        res.locals.unhandledError = error;
        return res.status(500).json({ code: 'PLACE_DINNERS_FAILED', error: '地点聚餐加载失败，请稍后重试' });
    }
});

router.get('/:id/edit-context',requireAuth,(req,res)=>{
    res.set('Cache-Control','no-store');
    const place=db._raw.prepare('SELECT * FROM Place WHERE id=?').get(req.params.id);
    if(!place||!canViewPlace(place,req.user))return res.status(404).json({error:'地点不存在'});
    const mine=db._raw.prepare('SELECT score FROM PlaceRating WHERE place_id=? AND user_id=?').get(place.id,req.user.id)||null;
    res.json({place_id:place.id,mine});
});
router.get('/:id/tag-info', requireAuthWithCode, rateLimit('detail', { member: placeIdMember }), (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const place = db._raw.prepare(`SELECT id, category, creator_id, moderation_status FROM Place p
        WHERE p.id = ? AND ${notBlockedSql('p.creator_id')}`).get(req.params.id, req.user.id);
    if (!place || !canViewPlace(place, req.user)) return res.status(404).json({ error: '地点不存在', code: 'PLACE_NOT_FOUND' });
    const pending_tags = db._raw.prepare(`
        SELECT c.name FROM PlaceTagSubmission s JOIN Category c ON c.id = s.category_id
        WHERE s.place_id = ? AND s.user_id = ? AND c.status = 'pending' ORDER BY s.created_at, c.id
    `).all(place.id, req.user.id).map(({ name }) => name);
    res.json({ search_terms: searchMaterials(db._raw, [place]).get(place.id).terms, pending_tags });
});

// 获取单个地点（隐藏中的地点只给创建者和管理员）；按去重地点数限流
router.get("/:id", attachViewer, rateLimit('detail', { member: placeIdMember }), (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const sql = `SELECT p.*, u.username AS creator_name, uu.username AS updated_by_name, pr.province, pr.city, pr.district,${RATING_COLUMNS_SQL}
                 FROM Place p
                 LEFT JOIN User u ON p.creator_id = u.id
                 LEFT JOIN User uu ON p.updated_by = uu.id
                 LEFT JOIN PlaceRegion pr ON pr.place_id = p.id
                 WHERE p.id = ?`;
    db.get(sql, [req.params.id], async (err, row) => {
        if (err) {
            res.locals.unhandledError = err;
            return res.status(500).json({ error: '地点详情读取失败，请稍后重试', code: 'PLACE_READ_FAILED' });
        }
        if (!row || !canViewPlace(row, req.viewer)) return res.status(404).json({ error: '地点不存在', code: 'PLACE_NOT_FOUND' });
        const projected=visibleProjectedRows(await projectRatingViews([row],req.viewer?.id),req.viewer,true)[0];
        if (!projected) return res.status(404).json({ error: '地点不存在', code: 'PLACE_NOT_FOUND' });
        try {
            res.json({ ...ownModerationFields([projected], req.viewer?.id)[0],
                comments: commentsForPlace(projected.id, req.viewer?.id), dinner_count: countPlaceDinners(projected.id, req.viewer?.id) });
        } catch (error) {
            res.locals.unhandledError = error;
            res.status(500).json({ error: '地点评论读取失败，请稍后重试', code: 'COMMENT_READ_FAILED' });
        }
    });
});

function withSavedTags(row, tags) {
    if (!row || !tags) return row;
    return {
        ...row,
        ...(tags.pending.length && { tag_pending: tags.pending }),
        ...(tags.blocked.length && { tag_blocked: tags.blocked }),
        ...(tags.terms.length && { tag_terms: tags.terms }),
        ...(tags.overflow.length && { tag_overflow: tags.overflow })
    };
}

// 添加地点（网页/App；校验、分类同步、创建者评价与新地点通知在 placeService 的同一事务内完成）
router.post("/", requireAuth, async (req, res) => {
    const { name, description, latitude, longitude, category, exterior_images, menu_images, per_person_cost, address, rating } = req.body || {};
    try {
        let tags;
        const row = await createPlace({
            name, description, latitude, longitude, category, exterior_images, menu_images, per_person_cost, address, rating,rating_input_kind:req.body?.rating_input_kind
        }, req.user.id, { source: 'web', onTags: (result) => { tags = result; } });
        res.json(withSavedTags(row, tags));
    } catch (error) {
        // own：已有的同名地点是本人添加的（多半是上一次提交其实已成功），前端按成功处理
        if (error && error.code === 'duplicate_place') {
            return res.status(409).json({ error: error.publicMessage, code: error.code, place_id: error.placeId, own: error.own });
        }
        if (error && error.publicMessage) return res.status(error.status || 400).json({ error: error.publicMessage });
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '地点保存失败，请稍后重试' });
    }
});

// 在 places 路由下兼容的：为 place 提交修改申请（兼容前端或旧接口 POST /places/:id/requests）
router.post("/:id/requests", requireAuth, (req, res) => {
    const place_id = req.params.id;
    const { proposed, note } = req.body;
    const requester_id = req.user && req.user.id;
    if (!place_id || !proposed || typeof proposed !== "object") return res.status(400).json({ error: "缺少参数或 proposed 格式错误" });

    try {
        const row = createPlaceRequest({ placeId: place_id, requesterId: requester_id, proposed, note, rating:req.body.rating, noExperience:req.body.no_experience });
        return res.status(201).json(row);
    } catch (error) {
        if (error && error.publicMessage) {
            return res.status(error.status || 400).json({ error: error.publicMessage, code: error.code });
        }
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '修改申请提交失败，请稍后重试' });
    }
});

// 更新地点（创建者或管理员）
router.put("/:id", requireAuth, (req, res) => {
    const id = req.params.id;
    const { name, description, category, latitude, longitude, exterior_images, menu_images, per_person_cost } = req.body;
    const selPlaceSql = `SELECT p.*, u.username AS creator_name, uu.username AS updated_by_name
                        FROM Place p
                        LEFT JOIN User u ON p.creator_id = u.id
                        LEFT JOIN User uu ON p.updated_by = uu.id
                        WHERE p.id = ?`;
    db.get(selPlaceSql, [id], async (err, place) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!place || !canViewPlace(place, req.user)) return res.status(404).json({ error: "地点不存在" });
        const isCreator = String(place.creator_id) === String(req.user.id);
        const canManagePlaces = hasPermission(req.user, "manage_places");
        if (!isCreator && !canManagePlaces) return res.status(403).json({ error: "没有权限编辑" });
        const checkCurrentEditor=()=>{
            const editor=require('../../accounts/services/userAccess').requireWritableUser(req.user.id);
            const current=db._raw.prepare('SELECT * FROM Place WHERE id=?').get(id);
            if(!current||!canViewPlace(current,editor))throw Object.assign(new Error('地点不存在'),{status:404});
            if((String(current.creator_id)!==String(editor.id)||canManagePlaces)&&!hasPermission(editor,'manage_places'))throw Object.assign(new Error('没有权限编辑'),{status:403});
            return current;
        };

        // 要写入 Place 的列值（图片为 JSON 字符串）
        const updates = {};
        if (name != null) updates.name = name;
        if (description != null) {
            // 与新增相同：最多 1000 字，接受 HTML
            const normalizedDescription = normalizePlaceDescription(description);
            if (normalizedDescription.error) return res.status(400).json({ error: normalizedDescription.error });
            updates.description = normalizedDescription.value;
        }
        if (category != null) {
            const normalizedCategory = normalizePlainTextField(category, {
                fieldLabel: "分类",
                maxLength: PLACE_CATEGORY_MAX_LENGTH
            });
            if (normalizedCategory.error) return res.status(400).json({ error: normalizedCategory.error });
            const normalizedCategoryList = normalizeCategoryList(normalizedCategory.value);
            if (normalizedCategoryList.error) return res.status(400).json({ error: normalizedCategoryList.error });
            updates.category = normalizedCategoryList.value;
        }
        const coordinates = normalizePlaceCoordinates({
            latitude: latitude ?? undefined,
            longitude: longitude ?? undefined
        });
        if (coordinates.error) return res.status(400).json({ error: coordinates.error });
        Object.assign(updates, coordinates.value);
        if (exterior_images !== undefined) updates.exterior_images = exterior_images ? JSON.stringify(normalizeImageUrls(exterior_images)) : null;
        if (menu_images !== undefined) updates.menu_images = menu_images ? JSON.stringify(normalizeImageUrls(menu_images)) : null;
        if (per_person_cost !== undefined) {
            if (per_person_cost === null || per_person_cost === '') {
                updates.per_person_cost = null;
            } else {
                const cost = normalizePerPersonCost(per_person_cost);
                if (cost.error) return res.status(400).json({ error: cost.error });
                updates.per_person_cost = cost.value;
            }
        }
        if (Object.keys(updates).length === 0) return res.status(400).json({ error: "没有提供要更新的字段" });
        if (updates.description !== undefined && placeDescriptionChanged(updates.description, place.description)) {
            const tooShort = checkPlaceDescriptionMinLength(updates.description);
            if (tooShort) return res.status(400).json({ error: tooShort.error });
        }

        // 创建者（非管理员）改自己已公开的地点：先过 AI 初筛（doc/placeModeration.md）。改出明显不合规的内容时
        // 这次修改不生效，转成修改申请交管理员审核，地点对所有人保持原样
        if (isCreator && !canManagePlaces && place.moderation_status === 'visible') {
            let verdict = { flagged: false };
            try {
                verdict = await checkOwnerEdit(place, updates);
            } catch (moderationError) {
                res.locals.unhandledError = moderationError;
            }
            if (verdict.flagged) {
                const proposed = Object.fromEntries(Object.entries(updates).map(([key, value]) => (
                    ['exterior_images', 'menu_images'].includes(key) ? [key, value ? JSON.parse(value) : []] : [key, value]
                )));
                try {
                    checkCurrentEditor();
                    const request = createPlaceRequest({
                        placeId: place.id, requesterId: req.user.id, proposed,
                        rating:req.body.rating,noExperience:req.body.no_experience,
                        note: `创建者的修改未通过 AI 初筛：${reviewNote(verdict.report)}`, moderation: verdict.report
                    });
                    return res.status(202).json({
                        pending_review: true, request_id: request.id, reasons: verdict.report.decision.reasons,
                        message: '修改含有需要管理员审核的内容，已提交审核，通过后生效'
                    });
                } catch (requestError) {
                    if (requestError && requestError.publicMessage) return res.status(requestError.status || 400).json({ error: requestError.publicMessage });
                    res.locals.unhandledError = requestError;
                    return res.status(500).json({ error: '更新失败，请稍后重试' });
                }
            }
        }

        const fields = Object.keys(updates).map((key) => `${key} = ?`);
        const values = Object.values(updates);
        const semanticChanged = [name, description, category, per_person_cost]
            .some((value) => value !== undefined);
        if (semanticChanged) fields.push('has_vector = 0');

        // 更新 updated_time 和 updated_by
        const sql = `UPDATE Place SET ${fields.join(', ')}, updated_time = CURRENT_TIMESTAMP, updated_by = ? WHERE id = ?`;
        values.push(req.user.id);
        values.push(id);
        let tags;
        let ownerStatus = null;
        try {
            await require('../../ratings/services/ratingSummaryAdapter').ensureRatingSummaries();
            db._raw.transaction(()=>{
                const current=checkCurrentEditor();
                if(Object.keys(updates).some(key=>JSON.stringify(current[key]??null)!==JSON.stringify(place[key]??null)))throw Object.assign(new Error('地点已被修改，请重新打开'),{status:409});
                if (updates.category !== undefined) {
                    tags = resolveTagInput(db._raw, Number(id), updates.category, req.user.id);
                    updates.category = tags.value;
                    values[Object.keys(updates).indexOf('category')] = tags.value;
                }
                const { IMAGE_FIELDS, filterRemovedImageUrls } = require('../../media/services/imageReferences');
                for (const field of IMAGE_FIELDS) {
                    if (updates[field] === undefined) continue;
                    updates[field] = filterRemovedImageUrls(updates[field]);
                    values[Object.keys(updates).indexOf(field)] = updates[field];
                }
                const intent=require('../services/placeEditRating').prepareEditRating(req.user.id,Number(id),{rating:req.body.rating,noExperience:req.body.no_experience});
                if(Object.entries(updates).some(([key,value])=>current[key]!==value))require('../services/placeEditRating').commitEditRating(req.user.id,Number(id),intent);
                db._raw.prepare(sql).run(...values);
                require('../services/placeRevisions').recordPlaceRevision({placeId:Number(id),authorId:req.user.id,path:isCreator?'owner_edit':'admin_edit',before:current,noExperience:intent.noExperience});
                // 创建者改了还没公开的地点（按事务里读到的最新状态）：被 AI 拦下的撤回旧申请并重新初筛，
                // 只等人工复核或被驳回的转人工复核。和修改写在同一事务里，管理员同时审批也不会互相覆盖
                if (isCreator && current.moderation_status !== 'visible') ownerStatus = ownerEditTransitionSync(Number(id));
            }).immediate();
        }catch(e){return res.status(e.status||500).json({error:e.publicMessage||e.message,...(e.status && e.code && { code: e.code })});}
        {
            try{await require('../../ratings/services/ratingSummaryAdapter').ensureRatingSummaries();}catch{/* The edit is committed; following reads rebuild the projection. */}
            if (ownerStatus === 'checking') scheduleModeration([id]);
            const sel = `SELECT p.*, u.username AS creator_name, uu.username AS updated_by_name,${RATING_COLUMNS_SQL}
                         FROM Place p
                         LEFT JOIN User u ON p.creator_id = u.id
                         LEFT JOIN User uu ON p.updated_by = uu.id
                         WHERE p.id = ?`;
            db.get(sel, [id], (e2, row) => {
                if (e2) return res.status(500).json({ error: e2.message });
                if (updates.category !== undefined) wakeTagConsumers(db._raw);
                res.json(withSavedTags(ownModerationFields([row], req.user.id)[0], tags));
                if (semanticChanged) setImmediate(() => queuePlaceVectorSync(id));
            });
        }
    });
});

// 删除地点（仅创建者或管理员）
router.delete("/:id", requireAuth, (req, res) => {
    const id = req.params.id;
    const selPlaceSql = `SELECT p.*, u.username AS creator_name, uu.username AS updated_by_name
                        FROM Place p
                        LEFT JOIN User u ON p.creator_id = u.id
                        LEFT JOIN User uu ON p.updated_by = uu.id
                        WHERE p.id = ?`;
    db.get(selPlaceSql, [id], (err, place) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!place || !canViewPlace(place, req.user)) return res.status(404).json({ error: "地点不存在" });
        const isCreator = String(place.creator_id) === String(req.user.id);
        const canManagePlaces = hasPermission(req.user, "manage_places");
        if (!isCreator && !canManagePlaces) {
            return res.status(403).json({ error: "没有权限删除" });
        }
        db.run("DELETE FROM Place WHERE id = ?", [id], function (e) {
            if (e) return res.status(500).json({ error: e.message });
            if (place.moderation_status !== 'visible') withdrawCreationRequests(id);
            try { deletePlaceVector(id); } catch (vectorError) {
                console.warn(`Failed to delete vector for place ${id}:`, vectorError.message);
            }
            res.json({ success: true });
        });
    });
});

module.exports = router;
