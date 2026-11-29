// 地点详情（GET /places/:id）的读取与短期缓存：地图快照里的地点只有标记字段（marker_only），
// 打开卡片、编辑、选点交出前要补全。首页地图与原生选点页各持一份。
import * as Api from '../api/client.js';

export const PLACE_DETAIL_TTL_MS = 60 * 1000;
export const PLACE_DETAIL_CACHE_SIZE = 100;

/**
 * 同一地点同时只请求一次，一分钟内复用。load resolve 地点；已删除或看不到时为 null；
 * 429 时 reject（code: 'rate_limited'）。换账号时调用 clear。
 */
export function createPlaceDetailLoader({ fetchPlace = Api.fetchPlace, now = () => Date.now() } = {}) {
    const cache = new Map();
    const pending = new Map();
    return {
        cache,
        pending,
        load(backendUrl, token, id, { fresh = false } = {}) {
            const key = String(id);
            const cached = cache.get(key);
            if (!fresh && cached && now() - cached.at < PLACE_DETAIL_TTL_MS) return Promise.resolve(cached.place);
            if (!fresh && pending.has(key)) return pending.get(key);
            const request = fetchPlace(backendUrl, id, { token, cache: fresh ? 'no-cache' : undefined })
                .then(async (res) => {
                    if (res.status === 404) {
                        cache.delete(key);
                        return null;
                    }
                    if (res.status === 429) throw Object.assign(new Error('Place detail rate limited'), { code: 'rate_limited' });
                    if (!res.ok) throw new Error(`Failed to fetch place: ${res.status}`);
                    const place = await res.json();
                    cache.delete(key);
                    cache.set(key, { place, at: now() });
                    if (cache.size > PLACE_DETAIL_CACHE_SIZE) cache.delete(cache.keys().next().value);
                    return place;
                })
                .finally(() => { if (pending.get(key) === request) pending.delete(key); });
            pending.set(key, request);
            return request;
        },
        forget(id) {
            cache.delete(String(id));
        },
        clear() {
            cache.clear();
            pending.clear();
        }
    };
}
