import { t } from '../i18n/index.js';
import { placeFilterQuery } from '../places/placeFilter.js';
export async function fetchRandomPlace(backendUrl, center, excludedIds = [], { signal, token, radiusKm } = {}) {
    const params = new URLSearchParams({ lat: String(center.lat), lng: String(center.lng) });
    if (radiusKm !== undefined) params.set('radiusKm', String(radiusKm));
    if (excludedIds.length) params.set('excludeIds', excludedIds.slice(-2).join(','));
    const res = await fetch(`${backendUrl}/places/random?${params}`, {
        signal, cache: 'no-store', ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('map:api.random.loadFailed')), { status: res.status, code: data.code });
    if (!Number.isInteger(data.candidateCount) || !Object.prototype.hasOwnProperty.call(data, 'place')) {
        throw new Error(t('map:api.random.invalid'));
    }
    return data;
}

// 带 token 时结果包含自己新增、还在审核中的地点（其他人看不到）；token 无效时后端按游客返回
const authHeaders = (token) => (token ? { headers: { Authorization: `Bearer ${token}` } } : {});

// 地图标记的个人部分（与分层瓦片 GET /places/tiles/* 合用，见 map/markerTiles.js）：
// 自己审核中 / 未通过的地点与屏蔽的住民的地点 id；游客不调用
export async function fetchPlaceOverlay(backendUrl, token, { signal } = {}) {
    const res = await fetch(`${backendUrl}/places/overlay`, { signal, cache: 'no-store', ...authHeaders(token) });
    if (!res.ok) throw new Error(`Failed to fetch place overlay: ${res.status}`);
    return res.json();
}

export async function resolveAmapShareRoute(backendUrl, url, { signal } = {}) {
    const res = await fetch(`${backendUrl}/api/along-route/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
        signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('map:api.routeLinkFailed', { status: res.status }));
    return data;
}

export async function searchPlacesAlongRoute(backendUrl, payload, { signal } = {}) {
    const res = await fetch(`${backendUrl}/api/along-route/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('map:api.alongRouteFailed', { status: res.status }));
    return data;
}

export async function fetchCurrentUser(backendUrl, token) {
    if (!token) return null;
    const res = await fetch(`${backendUrl}/users/me`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return null;
    return res.json().then(d => d.user);
}

// 记录“定位”得到的位置（GCJ-02，后端只保留最近一次），QQ Bot 的 !随机 以它为推荐中心
export async function reportUserLocation(backendUrl, token, { lat, lng }) {
    if (!token) return;
    const res = await fetch(`${backendUrl}/users/me/location`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ lat, lng })
    });
    if (!res.ok) throw new Error(`Failed to report location: ${res.status}`);
}

export async function postPlace(backendUrl, token, payload) {
    const res = await fetch(`${backendUrl}/places`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload)
    });
    if (!res.ok) {
        const text = await res.text().catch(() => "");
        let data = null;
        try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
        // 同一经纬度已有同名地点：own 表示是自己添加的（上一次提交其实已成功）
        if (res.status === 409 && data?.code === 'duplicate_place') {
            throw Object.assign(new Error(t('map:main.submitDuplicate')), { code: data.code, own: !!data.own, placeId: data.place_id });
        }
        throw new Error(t('map:api.backendError', { status: res.status, statusText: res.statusText, text }));
    }
    return res.json();
}

export async function searchPlacesFast(backendUrl, opts = {}) {
    const params = new URLSearchParams();
    params.set('q', opts.q || '');
    if (opts.limit) params.set('limit', String(opts.limit));
    if (Number.isFinite(Number(opts.center?.lat)) && Number.isFinite(Number(opts.center?.lng))) {
        params.set('lat', String(opts.center.lat));
        params.set('lng', String(opts.center.lng));
    }
    const url = `${backendUrl}/api/places/search/fast?${params.toString()}`;
    const res = await fetch(url, { signal: opts.signal, ...authHeaders(opts.token) });
    if (!res.ok) throw new Error(`search failed: ${res.status}`);
    return res.json();
}

// Kept as the lightweight live-suggestion API.
export const searchPlaces = searchPlacesFast;

export async function searchPlacesAi(backendUrl, opts = {}) {
    const payload = { q: opts.q || '', limit: opts.limit || 5 };
    if (Number.isFinite(Number(opts.center?.lat)) && Number.isFinite(Number(opts.center?.lng))) {
        payload.center = { lat: Number(opts.center.lat), lng: Number(opts.center.lng) };
    }
    const bounds = opts.bounds;
    if (bounds && ['minLng', 'minLat', 'maxLng', 'maxLat'].every((key) => Number.isFinite(Number(bounds[key])))) {
        payload.bounds = Object.fromEntries(
            ['minLng', 'minLat', 'maxLng', 'maxLat'].map((key) => [key, Number(bounds[key])])
        );
    }
    // 地图筛选：与列表接口同样的参数（tags / excludeTags 逗号分隔、minCost / maxCost、province / city / district），后端只从符合的店里推荐
    const mapFilter = opts.filter ? Object.fromEntries(placeFilterQuery(opts.filter)) : {};
    if (Object.keys(mapFilter).length) payload.map_filter = mapFilter;
    // 需要登录（后端未登录返回 401）
    const res = await fetch(`${backendUrl}/api/places/search/ai`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) },
        body: JSON.stringify(payload),
        signal: opts.signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `AI search failed: ${res.status}`);
    return data;
}

// 单个地点：自己审核中的地点要带 token 才能读到（管理员同样）
// cache: 'no-cache' 在刚修改后读取，确保拿到最新的
export async function fetchPlace(backendUrl, id, { token, signal, cache } = {}) {
    return fetch(`${backendUrl}/places/${encodeURIComponent(id)}`, { signal, ...(cache ? { cache } : {}), ...authHeaders(token) });
}

// 某位住民创建的地点（最近创建在前，最多 limit 个；带 token 时包含自己审核中的地点）。
// relation 是观看者与这位住民的关系：self、blocked（已屏蔽时不列出地点）、can_block
export async function fetchUserPlaces(backendUrl, userId, { token, signal } = {}) {
    const res = await fetch(`${backendUrl}/users/${encodeURIComponent(userId)}/places`, { signal, cache: 'no-store', ...authHeaders(token) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('map:api.userPlaces.loadFailed', { status: res.status })), { status: res.status });
    return data;
}

// 屏蔽 / 解除屏蔽某位住民（只影响自己看到的内容），返回 { relation }
export async function setUserBlocked(backendUrl, token, userId, blocked) {
    const res = await fetch(`${backendUrl}/users/${encodeURIComponent(userId)}/block`, {
        method: blocked ? 'POST' : 'DELETE',
        ...authHeaders(token)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('map:api.userPlaces.blockFailed', { status: res.status })), { status: res.status });
    return data;
}

/** 关注 / 取消关注某位住民（私密：只有自己看得到关注列表），返回 { relation } */
export async function setUserFollowing(backendUrl, token, userId, following) {
    const res = await fetch(`${backendUrl}/users/${encodeURIComponent(userId)}/follow`, {
        method: following ? 'POST' : 'DELETE',
        ...authHeaders(token)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('profile:follow.failed', { message: res.status })), { status: res.status, code: data.code });
    return data;
}

export async function putPlace(backendUrl, token, id, payload) {
    const res = await fetch(`${backendUrl}/places/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.error || t('map:api.updateFailed', { status: res.status }));
    }
    return data;
}

export async function fetchPlaceEditContext(backendUrl, token, id) {
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),6000);
    try{const res=await fetch(`${backendUrl}/places/${id}/edit-context`,{headers:{Authorization:`Bearer ${token}`},cache:'no-store',signal:controller.signal});
        const data=await res.json();if(!res.ok)throw new Error(data.error||t('map:api.rating.loadFailed',{status:res.status}));return data;
    }finally{clearTimeout(timer);}
}

export async function deletePlace(backendUrl, token, id) {
    const res = await fetch(`${backendUrl}/places/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('common:error.deleteFailedStatus', { status: res.status }));
    return data;
}

export async function postPlaceRequest(backendUrl, token, payload) {
    const res = await fetch(`${backendUrl}/place-requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('map:api.placeRequestFailed', { status: res.status }));
    return data;
}

// 住民评论（每人每店一条，再次提交即修改）：返回 { comment: { id, status, ... } }；失败带 status 与 code
export async function savePlaceComment(backendUrl, token, placeId, content) {
    const res = await fetch(`${backendUrl}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ place_id: placeId, content })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('map:api.commentFailed', { status: res.status })), { status: res.status, code: data.code });
    return data;
}

export async function deletePlaceComment(backendUrl, token, commentId) {
    const res = await fetch(`${backendUrl}/comments/${encodeURIComponent(commentId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('map:api.commentDeleteFailed', { status: res.status })), { status: res.status, code: data.code });
    return data;
}

function normalizeDinner(item) {
    if (!item || typeof item !== 'object') return null;
    return {
        id: Number(item.id),
        title: item.title || '',
        description: item.description || '',
        place_name: item.place_name || '',
        start_time: item.start_time || null,
        max_participants: item.max_participants == null ? null : Number(item.max_participants),
        contact_info: item.contact_info || '',
        visibility: item.visibility === 'private' ? 'private' : 'public',
        share_key: typeof item.share_key === 'string' ? item.share_key : '',
        qq_group: item.qq_group || '',
        qq_group_link: item.qq_group_link || '',
        status: item.status || 'open',
        creator_id: item.creator_id == null ? null : String(item.creator_id),
        creator_name: item.creator_name || '',
        created_time: item.created_time || null,
        updated_time: item.updated_time || null,
        is_ended: item.is_ended ?? ((item.status && item.status !== 'open') || Date.parse(item.start_time) <= Date.now()),
        participant_count: item.participant_count ?? 1,
        is_joined: item.is_joined === true,
        is_organizer: item.is_organizer === true,
        my_proposal: item.my_proposal ?? null,
        accept_proposals: item.accept_proposals !== false && item.accept_proposals !== 0,
        // 纪念卡与相册：地点关联、开始与上传窗口；memorial_card 只给发起人（定了时间后）和成员（开始后）
        place_id: Number.isSafeInteger(Number(item.place_id)) && Number(item.place_id) > 0 ? Number(item.place_id) : null,
        has_started: item.has_started === true,
        album_open: item.album_open === true,
        album_closes_at: item.album_closes_at || null,
        album_key: typeof item.album_key === 'string' ? item.album_key : '',
        memorial_card: item.memorial_card && typeof item.memorial_card === 'object' ? item.memorial_card : null,
        album: item.album && typeof item.album === 'object' ? item.album : null,
        // 提案与评论只给聚餐内的人（和管理员）看；旧后端不带这个字段，仍按能看处理
        can_view_proposals: item.can_view_proposals !== false,
        can_comment: item.can_comment === true,
        members: item.members ?? [],
        proposals: item.proposals ?? []
    };
}

export const DINNER_PAGE_SIZE = 50;

// 私密聚餐只对发起人和成员出现在列表里：登录时带上 token
export async function fetchDinners(backendUrl, { query = '', includeEnded = false, offset = 0, signal, token } = {}) {
    const params = new URLSearchParams({ q: query, include_ended: includeEnded ? '1' : '0', offset });
    const res = await fetch(`${backendUrl}/dinners?${params}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        signal
    });
    if (!res.ok) throw new Error(t('map:api.dinners.fetchFailed', { status: res.status }));
    const data = await res.json().catch(() => []);
    const list = Array.isArray(data) ? data : [];
    return list.map(normalizeDinner).filter(Boolean);
}

/** 私密聚餐的分享密钥（链接里的 ?key=）：非成员查看、加入时带上 */
function dinnerKeyQuery(key) {
    return key ? `?key=${encodeURIComponent(key)}` : '';
}

export async function fetchDinnerById(backendUrl, id, { token, signal, key } = {}) {
    const res = await fetch(`${backendUrl}/dinners/${id}${dinnerKeyQuery(key)}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('map:api.dinners.fetchOneFailed', { status: res.status })), { status: res.status });
    return normalizeDinner(data);
}

export async function createDinner(backendUrl, token, payload) {
    const res = await fetch(`${backendUrl}/dinners`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('map:api.dinners.createFailed', { status: res.status }));
    return normalizeDinner(data);
}

async function changeDinner(backendUrl, token, id, path, method, payload, key) {
    const res = await fetch(`${backendUrl}/dinners/${id}/${path}${dinnerKeyQuery(key)}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: payload === undefined ? undefined : JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('dinner:updateFailed')), { status: res.status, code: data.code });
    return normalizeDinner(data);
}

export function setDinnerParticipation(backendUrl, token, id, joined, { key } = {}) {
    return changeDinner(backendUrl, token, id, 'participants/me', joined ? 'PUT' : 'DELETE', undefined, key);
}

export function saveDinnerProposal(backendUrl, token, id, proposal) {
    return changeDinner(backendUrl, token, id, 'proposals/me', 'PUT', proposal);
}

/** 评论某位住民的提案（proposalUserId 是提案人的住民 id）；返回更新后的详情 */
export function postDinnerComment(backendUrl, token, id, proposalUserId, content, { key } = {}) {
    return changeDinner(backendUrl, token, id, `proposals/${encodeURIComponent(proposalUserId)}/comments`, 'POST', { content }, key);
}

export function deleteDinnerComment(backendUrl, token, id, commentId) {
    return changeDinner(backendUrl, token, id, `comments/${encodeURIComponent(commentId)}`, 'DELETE');
}

export function saveDinnerSchedule(backendUrl, token, id, schedule) {
    return changeDinner(backendUrl, token, id, 'schedule', 'PATCH', schedule);
}

/** 开始后也能给聚餐补站内地点关联（仅发起人）：{ place_name, place_id } */
export function linkDinnerPlace(backendUrl, token, id, link) {
    return changeDinner(backendUrl, token, id, 'place', 'PATCH', link);
}

/** 私密聚餐换一个相册密钥，旧纪念卡上的二维码失效 */
export function resetDinnerAlbumKey(backendUrl, token, id) {
    return changeDinner(backendUrl, token, id, 'album-key/reset', 'POST');
}

async function dinnerResponse(res, fallback) {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || fallback), { status: res.status, code: data.code });
    return data;
}

/** 保存纪念卡：{ style, title, description, background_photo_ids? }（背景是相册照片的编号，最多 4 张，按顺序拼图） */
export function saveDinnerCard(backendUrl, token, id, card) {
    return changeDinner(backendUrl, token, id, 'card', 'PUT', card);
}

/** 聚餐相册：公开聚餐不用登录；私密聚餐凭成员身份或链接里的密钥（分享密钥、相册密钥都行） */
export async function fetchDinnerAlbum(backendUrl, id, { token, key, signal } = {}) {
    const res = await fetch(`${backendUrl}/dinners/${id}/album${dinnerKeyQuery(key)}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined, signal, cache: 'no-store'
    });
    return dinnerResponse(res, t('dinner:album.loadFailed'));
}

export async function uploadDinnerPhoto(backendUrl, token, id, file, { signal } = {}) {
    const form = new FormData();
    form.append('image', file, file.name || 'photo.jpg');
    const res = await fetch(`${backendUrl}/dinners/${id}/photos`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form, signal });
    return dinnerResponse(res, t('dinner:album.uploadFailed'));
}

export async function deleteDinnerPhoto(backendUrl, token, id, photoId) {
    const res = await fetch(`${backendUrl}/dinners/${id}/photos/${encodeURIComponent(photoId)}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${token}` }
    });
    return dinnerResponse(res, t('dinner:album.deleteFailed'));
}

/** 地点详情里「在这里办过的聚餐」：已开始、关联到这家店的聚餐（公开的 + 自己的私密聚餐） */
export async function fetchPlaceDinners(backendUrl, placeId, { token, cursor, limit, signal } = {}) {
    const params = new URLSearchParams();
    if (cursor) params.set('cursor', cursor);
    if (limit) params.set('limit', String(limit));
    const res = await fetch(`${backendUrl}/places/${placeId}/dinners${params.size ? `?${params}` : ''}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined, signal, cache: 'no-store'
    });
    return dinnerResponse(res, t('dinner:placeDinners.loadFailed'));
}

export async function deleteDinner(backendUrl, token, id) {
    const targets = [
        `${backendUrl}/dinners/${id}`,
        `${backendUrl}/api/dinners/${id}`
    ];

    let lastError = null;
    for (const url of targets) {
        const res = await fetch(url, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` }
        });

        if (res.ok) {
            return res.json().catch(() => ({ success: true }));
        }

        const data = await res.json().catch(() => ({}));
        const msg = data.error || t('map:api.dinners.deleteFailed', { status: res.status });

        // 若是 404，继续尝试兼容路径；其他错误直接抛出
        if (res.status !== 404) {
            throw new Error(msg);
        }
        lastError = new Error(msg);
    }

    throw (lastError || new Error(t('map:api.dinners.deleteNotFound')));
}

// -------- Favorites --------

export async function fetchFavorites(backendUrl, token) {
    const res = await fetch(`${backendUrl}/api/favorites`, {
        headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || t('map:api.favorites.fetchFailed', { status: res.status }));
    }
    return res.json();
}

// 地点评价：游客只读公开汇总；登录后附带自己的评价、按口味加权的平均分与今日剩余次数
export async function fetchPlaceRating(backendUrl, placeId, { token, signal } = {}) {
    const res = await fetch(`${backendUrl}/api/ratings/places/${placeId}`, {
        signal, cache: 'no-store', ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('map:api.rating.loadFailed', { status: res.status })), { status: res.status });
    return data;
}

export async function savePlaceRating(backendUrl, token, placeId, score, {requestId,confirm=true}={}) {
    const res = await fetch(`${backendUrl}/api/ratings/places/${placeId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ score,request_id:requestId||ratingRequestId(),confirm })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('map:api.rating.saveFailed', { status: res.status })), { status: res.status,committed:data.committed===true });
    return data;
}

export const ratingRequestId=()=>globalThis.crypto?.randomUUID?.()||`rating_${Date.now()}_${Math.random().toString(36).slice(2)}`;
export async function withdrawPlaceRating(backendUrl, token, placeId,{requestId}={}) {
    const res = await fetch(`${backendUrl}/api/ratings/places/${placeId}`, {
        method: 'DELETE',
        headers: { 'Content-Type':'application/json',Authorization: `Bearer ${token}` },
        body:JSON.stringify({request_id:requestId||ratingRequestId()})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('map:api.rating.withdrawFailed', { status: res.status })), { status: res.status,committed:data.committed===true });
    return data;
}

export async function addFavorite(backendUrl, token, placeId) {
    const res = await fetch(`${backendUrl}/api/favorites/${placeId}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('map:api.favorites.addFailed', { status: res.status }));
    return data;
}

export async function removeFavorite(backendUrl, token, placeId) {
    const res = await fetch(`${backendUrl}/api/favorites/${placeId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('map:api.favorites.removeFailed', { status: res.status }));
    return data;
}

// -------- Categories --------

export async function fetchCategories(backendUrl) {
    const res = await fetch(`${backendUrl}/categories`);
    const data = await res.json().catch(() => []);
    if (!res.ok) throw new Error(data.error || t('map:api.categories.fetchFailed', { status: res.status }));
    return Array.isArray(data) ? data : [];
}

export async function createCategory(backendUrl, token, name, { allowSimilar = false } = {}) {
    const res = await fetch(`${backendUrl}/categories`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ name, allow_similar: allowSimilar })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const error = new Error(data.error || t('map:api.categories.createFailed', { status: res.status }));
        error.status = res.status;
        error.code = data.code || null;
        error.similarCategories = Array.isArray(data.similar_categories) ? data.similar_categories : [];
        throw error;
    }
    return data;
}

// 已并入的旧标签：[{ name, target }]（公开、走 CDN 缓存，不带 Authorization）
export async function fetchCategoryAliases(backendUrl) {
    const res = await fetch(`${backendUrl}/categories/aliases`);
    const data = await res.json().catch(() => []);
    if (!res.ok) throw new Error(data.error || t('map:api.categories.fetchFailed', { status: res.status }));
    return Array.isArray(data) ? data.filter((item) => item && item.name && item.target) : [];
}

// 地点表单只读展示：这家店的搜索词（不显示成标签）与自己提交、还在待审的新标签
export async function fetchPlaceTagInfo(backendUrl, token, placeId) {
    const res = await fetch(`${backendUrl}/places/${encodeURIComponent(placeId)}/tag-info`, {
        headers: { Authorization: `Bearer ${token}` }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('map:api.categories.fetchFailed', { status: res.status }));
    return {
        searchTerms: Array.isArray(data.search_terms) ? data.search_terms : [],
        pendingTags: Array.isArray(data.pending_tags) ? data.pending_tags : []
    };
}

// -------- 地点列表 / 住民主页 / 发版信息 --------

// 地点列表页：按标签、人均筛选，按综合评价与口味加权评价排序；条目不带坐标，只链接 /p/:id
export async function fetchPlaceList(backendUrl, { query, offset = 0, limit = 20, token, signal, snapshot } = {}) {
    const params = new URLSearchParams(query || '');
    params.set('offset', String(offset));
    params.set('limit', String(limit));
    if (snapshot) params.set('snapshot', snapshot);
    const res = await fetch(`${backendUrl}/places/list?${params}`, { signal, cache: 'no-store', ...authHeaders(token) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('places:list.loadFailed')), { status: res.status });
    return data;
}

// 住民主页：头像、六类餐饮偏好、上次定位的城市、两个小组件与观看者关系
export async function fetchUserProfile(backendUrl, userId, { token, signal } = {}) {
    const res = await fetch(`${backendUrl}/users/${encodeURIComponent(userId)}/profile`, { signal, cache: 'no-store', ...authHeaders(token) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('profile:loadFailed')), { status: res.status });
    return data;
}

export async function likeUserProfile(backendUrl, token, userId) {
    const res = await fetch(`${backendUrl}/users/${encodeURIComponent(userId)}/likes`, {
        method: 'POST', ...authHeaders(token)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('profile:likes.failed')), { status: res.status });
    return data.likes;
}

export async function fetchProfileFavorites(backendUrl, userId, { token, signal } = {}) {
    const res = await fetch(`${backendUrl}/users/${encodeURIComponent(userId)}/favorites`, { signal, cache: 'no-store', ...authHeaders(token) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || t('profile:widgets.collection.loadFailed')), { status: res.status });
    return data;
}

export async function saveFavoriteVisibility(backendUrl, token, isPublic) {
    const res = await fetch(`${backendUrl}/api/favorites/visibility`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ is_public: isPublic })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('profile:widgets.collection.saveVisibilityFailed'));
    return data;
}

export async function saveProfileWidgets(backendUrl, token, widgets, hiddenWidgets) {
    const res = await fetch(`${backendUrl}/users/me/profile`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ widgets, hidden_widgets: hiddenWidgets })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('profile:widgets.saveFailed'));
    return data;
}

// 自己填某一类餐饮的喜好（1–4；null 回到自动推断），返回新的六轴
export async function saveTasteLevel(backendUrl, token, axis, level) {
    const res = await fetch(`${backendUrl}/users/me/taste`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ axis, level })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('profile:taste.saveFailed'));
    return data;
}

// 两端最新构建号与更新说明（App 启动检查更新、/home 下载页）
export async function fetchAppRelease(backendUrl, { signal } = {}) {
    const res = await fetch(`${backendUrl}/api/app/release`, { signal, cache: 'no-cache' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || String(res.status));
    return data;
}
