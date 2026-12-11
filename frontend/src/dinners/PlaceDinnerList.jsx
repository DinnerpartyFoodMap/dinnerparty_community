import React, { useEffect, useRef, useState } from 'react';
import { fetchPlaceDinners } from '../api/client';
import { peekToken } from '../platform/credentialStore';
import { getApiBaseUrl, imageThumbnailUrl } from '../platform/runtimeConfig';
import { t } from '../i18n/index.js';
import { formatDinnerDateTime } from './dinnerDateTime.js';
import './dinner.css';

/** 地点小卡上的「N 场聚餐」：数量随 GET /places/:id 下发（dinner_count），不单独请求 */
export function placeDinnerCount(place) {
    const count = Number(place?.dinner_count);
    return place && place.isMarked !== false && Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/** 点开一场聚餐的相册（App 监听这个事件，不经地图组件层层传递） */
export function openDinnerAlbum(dinnerId) {
    window.dispatchEvent(new CustomEvent('dinner:open-album', { detail: { dinnerId } }));
}

/** 地点详情里「在这里办过的聚餐」：已开始、关联到这家店的聚餐，点一行打开相册 */
export default function PlaceDinnerList({ place, sectionRef, base = getApiBaseUrl() }) {
    const placeId = place?.id;
    const count = placeDinnerCount(place);
    const [state, setState] = useState({ placeId, items: [], next: null, loading: false, error: '' });
    const controller = useRef(null);

    const load = async (cursor = null) => {
        controller.current?.abort();
        const request = new AbortController();
        controller.current = request;
        setState(value => ({ ...value, placeId, loading: true, error: '' }));
        try {
            const data = await fetchPlaceDinners(base, placeId, { token: peekToken(), cursor, limit: cursor ? 10 : 3, signal: request.signal });
            if (controller.current !== request) return;
            setState(value => value.placeId !== placeId ? value : {
                placeId, items: cursor ? [...value.items, ...data.items] : data.items, next: data.next || null, loading: false, error: ''
            });
        } catch (error) {
            if (request.signal.aborted || controller.current !== request) return;
            setState(value => value.placeId !== placeId ? value : { ...value, loading: false, error: error.message || t('dinner:placeDinners.loadFailed') });
        }
    };

    useEffect(() => {
        setState({ placeId, items: [], next: null, loading: !!count, error: '' });
        if (count) void load();
        return () => controller.current?.abort();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [placeId, count, base]);

    if (!count) return null;
    const view = state.placeId === placeId ? state : { items: [], next: null, loading: true, error: '' };
    return <section ref={sectionRef} className="dinner-place-list" aria-label={t('dinner:placeDinners.title')}>
        <strong>{t('dinner:placeDinners.heading', { count })}</strong>
        {view.error && <p className="dinner-place-list__muted" role="alert">{view.error}</p>}
        {view.items.map(item => <button type="button" key={item.id} className="dinner-place-list__row" onClick={() => openDinnerAlbum(item.id)}>
            {item.cover_url ? <img src={imageThumbnailUrl(item.cover_url, 200)} alt="" loading="lazy" /> : <span className="dinner-place-list__cover" aria-hidden="true" />}
            <span className="dinner-place-list__text">
                <span className="dinner-place-list__title">{item.title}</span>
                <span className="dinner-place-list__muted">
                    {[formatDinnerDateTime(item.start_time).slice(0, 10), t('dinner:placeDinners.photos', { count: item.photo_count || 0 })].filter(Boolean).join(' · ')}
                </span>
            </span>
        </button>)}
        {view.next && <button type="button" className="dinner-place-list__more" disabled={view.loading} onClick={() => void load(view.next)}>
            {view.loading ? t('dinner:placeDinners.loading') : t('dinner:placeDinners.more')}
        </button>}
    </section>;
}
