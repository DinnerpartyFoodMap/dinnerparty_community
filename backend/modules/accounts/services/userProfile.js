const { db } = require('../../../infrastructure/database');
const { PLACE_COLUMNS, widgetPlace, getFavoriteCollection } = require('../../preferences/services/favoriteCollection');
const { publicPlaceSql, viewerPlaceSql } = require('../../places/services/placeVisibility');
const { getUserCity } = require('./userLocation');
const { viewerRelation } = require('./userRelations');
const { userTasteAxes } = require('../../preferences/services/tasteAxes');
const { avatarColumns, avatarFields } = require('./userAvatar');
const { readProfileLikes } = require('./profileLikes');

// 住民主页（GET /users/:id/profile，见 ../doc/README.md）：头像、六类餐饮偏好雷达（preferences/services/tasteAxes.js）、上次定位的城市，
// 以及固定的收藏、创建地点和最喜欢地点的预览。
// 访客只看公开地点；本人创建地点预览与地图创建地点列表的可见范围一致。
const PROFILE_WIDGETS = Object.freeze(['collection', 'recent', 'favorite']);
const DEFAULT_WIDGETS = Object.freeze(['collection', 'recent']);
const CHOOSABLE_WIDGETS = ['recent', 'favorite'];
// 能隐藏的小组件：“我创建的地点”（recent）始终显示（2026-11-20）。旧客户端仍可能把 recent 放进隐藏列表，接受但不保存
const HIDEABLE_WIDGETS = ['favorite'];
const WIDGET_PLACE_LIMIT = 5;

/** 兼容旧的两个组件选择，优先保留原第二栏里仍可选的组件。 */
function normalizeWidgets(value) {
    let list = value;
    if (typeof value === 'string') {
        try { list = JSON.parse(value); } catch (_) { list = null; }
    }
    if (!Array.isArray(list) || ![1, 2].includes(list.length) || !list.every((item) => PROFILE_WIDGETS.includes(item))) return [...DEFAULT_WIDGETS];
    const chosen = list.findLast((item) => CHOOSABLE_WIDGETS.includes(item));
    return ['collection', chosen || DEFAULT_WIDGETS[1]];
}

function readWidgetSettings(value) {
    let stored = value;
    if (typeof stored === 'string') {
        try { stored = JSON.parse(stored); } catch { stored = null; }
    }
    const hidden = Array.isArray(stored?.hidden_widgets) ? stored.hidden_widgets : [];
    return {
        widgets: normalizeWidgets(stored?.widgets ?? stored),
        hidden_widgets: HIDEABLE_WIDGETS.filter((kind) => hidden.includes(kind))
    };
}

function recentPlaces(userId, viewerId, database) {
    return database.prepare(`SELECT ${PLACE_COLUMNS} FROM Place p
        WHERE p.creator_id = ? AND ${viewerPlaceSql('p')}
        ORDER BY p.created_time DESC, p.id DESC LIMIT ?`).all(userId, viewerId, WIDGET_PLACE_LIMIT).map(widgetPlace);
}

/** 最喜欢：住民自己评“均线之上”及以上的地点，分高的在前，同分时最近评的在前 */
function favoritePlaces(userId, database = db._raw) {
    return database.prepare(`SELECT ${PLACE_COLUMNS}, r.score AS own_score FROM PlaceRating r
        JOIN Place p ON p.id = r.place_id
        WHERE r.user_id = ? AND r.score >= 3 AND ${publicPlaceSql('p')}
        ORDER BY r.score DESC, r.updated_at DESC, p.id DESC LIMIT ?`).all(userId, WIDGET_PLACE_LIMIT)
        .map((row) => ({ ...widgetPlace(row), own_score: row.own_score }));
}

async function getUserProfile(userId, viewer = null, database = db._raw) {
    const user = database.prepare(`SELECT id, username, created_time, profile_widgets, ${avatarColumns()}
        FROM User WHERE id = ?`).get(userId);
    if (!user) return null;
    let relation = viewerRelation(viewer, user.id);
    const profile = {
        user: { id: user.id, username: user.username, ...avatarFields(user), created_time: user.created_time },
        relation,
        likes: readProfileLikes(database, user.id, viewer?.id),
        city: getUserCity(user.id),
        taste: await userTasteAxes(user.id, database),
        ...readWidgetSettings(user.profile_widgets),
        content: {}
    };
    try {
        await require('../../ratings/services/ratingSummaryAdapter').ensureRatingSummaries();
    } catch (error) {
        // Cached rating labels are optional on the homepage.
        if (error.status !== 409 && error.status !== 503) throw error;
    }
    if(!database.prepare('SELECT id FROM User WHERE id=?').get(userId))return null;
    relation=viewerRelation(viewer,user.id);profile.relation=relation;
    if (!relation.self) {
        // The radar can show aggregate preferences without disclosing favorites or browsing history.
        profile.taste = profile.taste.map((axis) => ({
            ...axis,
            favorite_count: 0,
            sources: axis.sources.filter((source) => source !== 'favorite'),
            places: relation.blocked ? [] : axis.places.filter((place) => place.rating != null)
                .map(({ favorite, ...place }) => place)
        }));
    }
    if (relation.blocked) return profile;
    const collection = getFavoriteCollection(user.id, viewer?.id, { limit: WIDGET_PLACE_LIMIT, database });
    profile.content.collection = collection ? [{ id: 'favorites', title: '我的收藏', total: collection.total, places: collection.places }] : [];
    profile.content.recent = recentPlaces(user.id, relation.self ? user.id : null, database);
    if (relation.self || !profile.hidden_widgets.includes('favorite')) profile.content.favorite = favoritePlaces(user.id, database);
    if (relation.self && collection) profile.collection_visibility = collection.is_public;
    return profile;
}

function saveProfileWidgets(userId, widgets, hiddenWidgets, database = db._raw) {
    if (!Array.isArray(widgets) || ![1, 2].includes(widgets.length) || !widgets.every((item) => PROFILE_WIDGETS.includes(item))) {
        return null;
    }
    if (hiddenWidgets !== undefined && (!Array.isArray(hiddenWidgets) || !hiddenWidgets.every((kind) => CHOOSABLE_WIDGETS.includes(kind)))) {
        return null;
    }
    const settings = readWidgetSettings(database.prepare('SELECT profile_widgets FROM User WHERE id = ?').get(userId)?.profile_widgets);
    settings.widgets = normalizeWidgets(widgets);
    if (hiddenWidgets !== undefined) settings.hidden_widgets = HIDEABLE_WIDGETS.filter((kind) => hiddenWidgets.includes(kind));
    database.prepare('UPDATE User SET profile_widgets = ? WHERE id = ?').run(JSON.stringify(settings), userId);
    return settings;
}

/** 自己被驳回的地点数：头像和“我创建的地点”上的小红点 */
/** 需要创建者处理的地点数：被 AI 拦下、管理员还没处理的（pending + flagged），加上被驳回的。头像、工具栏和“我创建的地点”上的小红点 */
function attentionPlaceCount(userId, database = db._raw) {
    return Number(database.prepare(`SELECT COUNT(*) AS n FROM Place p WHERE p.creator_id = ? AND (p.moderation_status = 'rejected'
        OR (p.moderation_status = 'pending' AND EXISTS (SELECT 1 FROM PlaceModeration m WHERE m.place_id = p.id AND m.status = 'flagged')))`)
        .get(userId)?.n) || 0;
}

function rejectedPlaceCount(userId, database = db._raw) {
    return Number(database.prepare("SELECT COUNT(*) AS n FROM Place WHERE creator_id = ? AND moderation_status = 'rejected'").get(userId)?.n) || 0;
}

module.exports = {
    PROFILE_WIDGETS,
    DEFAULT_WIDGETS,
    normalizeWidgets,
    getUserProfile,
    saveProfileWidgets,
    rejectedPlaceCount,
    attentionPlaceCount
};
