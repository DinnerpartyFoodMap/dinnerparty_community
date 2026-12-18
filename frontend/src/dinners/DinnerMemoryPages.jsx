import React, { useEffect, useRef, useState } from 'react';
import Button from '../components/primitives/Button';
import TextInput from '../components/forms/TextInput';
import TextArea from '../components/forms/TextArea';
import ScrollableView from '../components/layout/ScrollableView';
import { useTips } from '../components/feedback/Tips';
import { useConfirm } from '../components/feedback/Confirm';
import {
    deleteDinnerPhoto, fetchDinnerAlbum, fetchDinnerById, linkDinnerPlace, resetDinnerAlbumKey, saveDinnerCard, uploadDinnerPhoto
} from '../api/client';
import { t } from '../i18n/index.js';
import { imageThumbnailUrl, resolveResourceUrl } from '../platform/runtimeConfig';
import { MediaError, pickImages, prepareImageForUpload, UPLOAD_LIMITS } from '../platform/mediaPicker';
import { describeShareResult, saveImageBlob, shareImageBlob } from '../platform/share';
import { removeQueryParams } from '../platform/navigation';
import { PhotoViewer } from '../journey/shared';
import { dinnerPhotoReportPrefill } from '../feedback/feedbackTypes.js';
import { markdownToPlainText } from '../components/markdown/markdownText';
import defaultAvatar from '../img/default.png';
import { DinnerPlaceField } from './DinnerFields';
import { formatDinnerDateTime } from './dinnerDateTime.js';
import {
    CARD_DESCRIPTION_MAX, CARD_STYLES, CARD_TITLE_MAX, canvasToBlob, cardFileName, cardTexts, loadAvatarImage, loadCardImage,
    renderMemorialCard
} from './memorialCard.js';
import {
    albumClosesText, albumUploadState, DINNER_ALBUM_PHOTO_PARAM, DINNER_PHOTO_PER_MEMBER, dinnerAlbumQrValue, dinnerCardState,
    dinnerMemoryErrorText, organizerUploadPhase, showsDinnerAlbum
} from './dinnerMemories.js';
import './dinner.css';

// 后端给的背景图地址可能是相对后端的路径
function backendResource(backendUrl, url) {
    if (!url) return '';
    if (/^https?:\/\//i.test(url)) return url;
    return `${String(backendUrl || '').replace(/\/+$/, '')}${url.startsWith('/') ? '' : '/'}${url}`;
}

function MemoryPageHeader({ title, actions }) {
    return <header className="dinner-page-header">
        <h1 className="fm-legacy-page-heading dinner-heading">{title}</h1>
        <div className="dinner-header-actions">{actions}</div>
    </header>;
}

/** 聚餐详情里的纪念卡与相册入口（聚餐开始后；发起人定了时间就能先准备纪念卡，相册随时能传） */
export function DinnerMemoriesSection({ item, onOpenCard, onOpenAlbum }) {
    const cardState = dinnerCardState(item);
    // 后端开始前也带一个 album（其他人看到的是空的），入口给发起人，其他人等聚餐开始
    const album = showsDinnerAlbum(item) ? item.album : null;
    if (cardState === 'none' && !album) return null;
    const previews = Array.isArray(album?.preview) ? album.preview.slice(0, 4) : [];
    return <section className="dinner-card dinner-form" aria-labelledby="dinner-memories-title">
        <h3 id="dinner-memories-title">{t('dinner:memories.title')}</h3>
        {cardState === 'needsTime' && <p className="dinner-meta">{t('dinner:memories.needsTime')}</p>}
        {(cardState === 'prepare' || cardState === 'ready') && <div className="dinner-memory-row">
            <div className="dinner-stack">
                <h4>{t('dinner:card.title')}</h4>
                <p className="dinner-meta dinner-caption">{cardState === 'prepare' ? t('dinner:memories.cardPrepare') : t('dinner:memories.cardReady')}</p>
            </div>
            <Button variant="secondary" onClick={onOpenCard}>{cardState === 'prepare' ? t('dinner:memories.prepareCard') : t('dinner:memories.openCard')}</Button>
        </div>}
        {!!album && <div className="dinner-stack">
            <div className="dinner-memory-row">
                <h4>{t('dinner:memories.albumTitle', { count: album.photo_count || 0 })}</h4>
                <Button variant="secondary" onClick={onOpenAlbum}>{t('dinner:memories.openAlbum')}</Button>
            </div>
            {item.is_organizer && !item.has_started && <p className="dinner-meta dinner-caption">{t('dinner:memories.albumOrganizerOnly')}</p>}
            {previews.length
                ? <button type="button" className="dinner-album-preview" onClick={onOpenAlbum} aria-label={t('dinner:memories.openAlbum')}>
                    {previews.map(photo => <img key={photo.id} src={imageThumbnailUrl(photo.url, 200)} alt="" loading="lazy" />)}
                </button>
                : <p className="dinner-meta dinner-caption">{album.can_upload ? t('dinner:album.emptyMember') : t('dinner:album.empty')}</p>}
        </div>}
    </section>;
}

const UPLOAD_STOPPERS = new Set([
    'DINNER_PHOTO_LIMIT', 'DINNER_ALBUM_FULL', 'DINNER_PHOTO_DAILY_LIMIT', 'DINNER_ALBUM_CLOSED', 'DINNER_NOT_STARTED', 'DINNER_PHOTO_FORBIDDEN',
    'AUTH_USER_BANNED'
]);

/** 往聚餐相册逐张压缩上传（相册页和纪念卡页共用）；传完调 onUploaded(signal) 刷新照片 */
function useDinnerPhotoUpload({ backendUrl, token, dinnerId, session, onUploaded }) {
    const showTip = useTips();
    const [upload, setUpload] = useState(null);
    const [failed, setFailed] = useState([]);

    const uploadFiles = async files => {
        const signal = session.current;
        if (!files.length || !signal || signal.aborted) return;
        setUpload({ done: 0, total: files.length });
        const retryable = [];
        let stopped = '';
        for (let index = 0; index < files.length; index += 1) {
            if (signal.aborted) return;
            if (stopped) { setUpload({ done: index + 1, total: files.length }); continue; }
            try {
                const prepared = await prepareImageForUpload(files[index], UPLOAD_LIMITS.dinnerPhoto);
                await uploadDinnerPhoto(backendUrl, token, dinnerId, prepared, { signal });
            } catch (e) {
                if (signal.aborted) return;
                // 额度、截止、封禁这类错误后面的也传不上去；图片本身不合格的跳过；网络和服务器错误可以重试
                if (UPLOAD_STOPPERS.has(e?.code)) stopped = dinnerMemoryErrorText(e);
                else if (e instanceof MediaError || (e?.status && e.status < 500)) showTip(dinnerMemoryErrorText(e, t('dinner:album.uploadFailed')));
                else retryable.push(files[index]);
            }
            setUpload({ done: index + 1, total: files.length });
        }
        setUpload(null);
        setFailed(retryable);
        if (stopped) showTip(stopped);
        else if (!retryable.length) showTip(t('dinner:album.uploaded', { count: files.length }));
        await Promise.resolve(onUploaded(signal)).catch(() => {});
    };

    // limit：这次最多还能选几张（每人每场的上限减去自己已传的）
    const pickAndUpload = async limit => {
        if (!token) return;
        try {
            const files = await pickImages({ multiple: true, limit: Math.max(1, limit) });
            await uploadFiles(files);
        } catch (e) {
            showTip(e?.message || t('dinner:album.uploadFailed'));
        }
    };

    return { upload, failed, uploadFiles, pickAndUpload };
}

function AlbumUploadButtons({ uploader, limit }) {
    const { upload, failed, uploadFiles, pickAndUpload } = uploader;
    return <div className="dinner-actions">
        <Button disabled={!!upload} onClick={() => void pickAndUpload(limit)}>
            {upload ? t('dinner:album.uploading', { done: upload.done, total: upload.total }) : t('dinner:album.upload')}
        </Button>
        {!upload && failed.length > 0 && <Button variant="secondary" onClick={() => void uploadFiles(failed)}>
            {t('dinner:album.retryFailed', { count: failed.length })}
        </Button>}
    </div>;
}

const BACKGROUND_MAX = 4;
const STYLE_LABELS = { fade: () => t('dinner:card.styles.fade'), frame: () => t('dinner:card.styles.frame') };

function cardDraftFrom(card) {
    return { style: CARD_STYLES.includes(card?.style) ? card.style : 'fade', title: card?.title || '', description: card?.description || '' };
}

/** /dinners/:id/card：纪念卡预览、保存和分享；发起人在下面编辑 */
export function DinnerCardPage({ backendUrl, dinnerId, token, onBack, onGoHome, onRequireAuth, mapPicker }) {
    const showTip = useTips();
    const confirm = useConfirm();
    const session = useRef(null);
    const [item, setItem] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [retry, setRetry] = useState(0);
    const [draft, setDraft] = useState(cardDraftFrom(null));
    const [busy, setBusy] = useState(false);
    const [formError, setFormError] = useState('');
    const [images, setImages] = useState({ backgrounds: [], avatar: null });
    // 发起人从相册里挑背景：相册照片（新到旧）
    const [albumPhotos, setAlbumPhotos] = useState([]);
    const [preview, setPreview] = useState({ url: '', blob: null, failed: false });
    const [place, setPlace] = useState({ name: '', id: null });

    const loadAlbumPhotos = signal => fetchDinnerAlbum(backendUrl, dinnerId, { token, signal })
        .then(album => { if (!signal.aborted) setAlbumPhotos(album.photos || []); });
    // 发起人在背景区直接往相册传照片，传完原地挑背景
    const uploader = useDinnerPhotoUpload({ backendUrl, token, dinnerId, session, onUploaded: loadAlbumPhotos });

    useEffect(() => {
        if (!token) { setLoading(false); return undefined; }
        const controller = new AbortController();
        session.current = controller.signal;
        setLoading(true);
        setError('');
        fetchDinnerById(backendUrl, dinnerId, { token, signal: controller.signal }).then(data => {
            if (controller.signal.aborted) return;
            setItem(data);
            setDraft(cardDraftFrom(data.memorial_card));
            setPlace({ name: data.place_name || '', id: data.place_id });
            // 发起人随时能传相册，开始前也读（开始前的照片只有发起人看得到）
            if (data.is_organizer && data.memorial_card) loadAlbumPhotos(controller.signal).catch(() => {});
        }).catch(e => {
            if (!controller.signal.aborted) setError(e.status === 404 ? t('dinner:detail.notFound') : (e.message || t('dinner:loadFailed')));
        }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
        return () => controller.abort();
    }, [backendUrl, dinnerId, token, retry]);

    const card = item?.memorial_card || null;
    const saved = cardDraftFrom(card);
    const dirty = !!card && (draft.style !== saved.style || draft.title !== saved.title || draft.description !== saved.description);
    const texts = cardTexts(item, draft);
    const selected = card?.background_photo_ids || [];
    // 背景图都经后端读（选中的相册照片，没选就是地点门面照），转 blob 再画，canvas 不会被污染
    const backgroundUrls = (card?.backgrounds || []).map(background => backendResource(backendUrl, background.url));
    const backgroundKey = backgroundUrls.join('|');

    useEffect(() => {
        let cancelled = false;
        const controller = new AbortController();
        Promise.all([
            Promise.all(backgroundUrls.map(url => loadCardImage(url, { token, signal: controller.signal }).catch(() => null))),
            images.avatar ? Promise.resolve(images.avatar) : loadAvatarImage(defaultAvatar).catch(() => null)
        ]).then(([backgrounds, avatar]) => { if (!cancelled) setImages({ backgrounds: backgrounds.filter(Boolean), avatar }); });
        return () => { cancelled = true; controller.abort(); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [backgroundKey, token]);

    // 改动后稍等再重画预览
    useEffect(() => {
        if (!item || !card) return undefined;
        let cancelled = false;
        let objectUrl = '';
        const timer = setTimeout(async () => {
            try {
                const canvas = await renderMemorialCard({
                    style: draft.style, title: texts.title, description: texts.description, startTime: item.start_time,
                    placeName: item.place_name, backgrounds: images.backgrounds, avatar: images.avatar, qrValue: dinnerAlbumQrValue(item)
                });
                const blob = await canvasToBlob(canvas);
                if (cancelled) return;
                objectUrl = URL.createObjectURL(blob);
                setPreview(previous => {
                    if (previous.url) URL.revokeObjectURL(previous.url);
                    return { url: objectUrl, blob, failed: false };
                });
            } catch {
                if (!cancelled) setPreview(previous => ({ ...previous, failed: true }));
            }
        }, 200);
        return () => { cancelled = true; clearTimeout(timer); };
    }, [item, card, draft.style, texts.title, texts.description, images]);
    useEffect(() => () => { setPreview(previous => { if (previous.url) URL.revokeObjectURL(previous.url); return previous; }); }, []);

    const exportCard = async mode => {
        if (!preview.blob) return;
        if (dirty && !await confirm(t('dinner:card.unsavedExport'), { confirmLabel: t('dinner:card.exportAnyway') })) return;
        const filename = cardFileName(texts.title);
        const result = mode === 'share'
            ? await shareImageBlob(preview.blob, filename, { title: texts.title })
            : await saveImageBlob(preview.blob, filename, { title: texts.title });
        const message = describeShareResult(result);
        if (message) showTip(message);
    };

    const run = async (action, success) => {
        const signal = session.current;
        if (busy || !signal || signal.aborted) return;
        setBusy(true);
        setFormError('');
        try {
            const updated = await action();
            if (signal.aborted) return;
            if (updated?.id) {
                setItem(updated);
                setDraft(cardDraftFrom(updated.memorial_card));
                setPlace({ name: updated.place_name || '', id: updated.place_id });
            }
            if (success) showTip(success);
        } catch (e) {
            if (!signal.aborted) setFormError(dinnerMemoryErrorText(e));
        } finally {
            if (!signal.aborted) setBusy(false);
        }
    };

    const saveCard = () => run(() => saveDinnerCard(backendUrl, token, item.id, {
        style: draft.style, title: draft.title.trim(), description: draft.description.trim()
    }), t('dinner:card.saved'));
    // 选背景立即生效（没保存的相册照片画不进预览）：沿用已保存的标题、简介和样式，正在改的内容保留在表单里
    const saveBackgrounds = async ids => {
        const pending = { style: draft.style, title: draft.title, description: draft.description };
        await run(() => saveDinnerCard(backendUrl, token, item.id, { ...saved, background_photo_ids: ids }), t('dinner:card.backgroundSaved'));
        setDraft(value => ({ ...value, ...pending }));
    };
    const toggleBackground = photoId => saveBackgrounds(selected.includes(photoId)
        ? selected.filter(id => id !== photoId)
        : [...selected, photoId].slice(0, BACKGROUND_MAX));

    const header = <MemoryPageHeader title={t('dinner:card.title')} actions={<>
        <Button onClick={onBack}>{t('dinner:card.backToDinner')}</Button>
        <Button variant="secondary" onClick={onGoHome}>{t('common:action.backToMap')}</Button>
    </>} />;

    let body;
    if (!token) body = <div className="dinner-actions">
        <p className="dinner-meta">{t('dinner:card.loginRequired')}</p>
        <Button onClick={() => onRequireAuth?.()}>{t('auth:panel.login')}</Button>
    </div>;
    else if (loading) body = <p role="status" className="dinner-meta">{t('dinner:detail.loading')}</p>;
    else if (error) body = <div className="dinner-actions">
        <p role="alert" className="dinner-error">{error}</p>
        <Button variant="secondary" onClick={() => setRetry(value => value + 1)}>{t('common:action.retry')}</Button>
    </div>;
    else if (!card) body = <p className="dinner-meta">{item?.is_organizer && !item.start_time ? t('dinner:memories.needsTime') : t('dinner:card.membersOnly')}</p>;
    else {
        body = <>
            <section className="dinner-card dinner-stack dinner-card-preview-section">
                <div className="dinner-card-preview">
                    {preview.url ? <img src={preview.url} alt={t('dinner:card.previewAlt', { title: texts.title })} />
                        : <p className="dinner-meta">{preview.failed ? t('dinner:card.renderFailed') : t('dinner:card.rendering')}</p>}
                </div>
                {!item.has_started && <p className="dinner-field-hint">{t('dinner:card.notStartedHint')}</p>}
                {item.visibility === 'private' && <p className="dinner-field-hint">{t('dinner:card.privateHint')}</p>}
                <div className="dinner-actions">
                    <Button disabled={!preview.blob} onClick={() => void exportCard('save')}>{t('dinner:card.saveImage')}</Button>
                    <Button variant="secondary" disabled={!preview.blob} onClick={() => void exportCard('share')}>{t('dinner:card.share')}</Button>
                </div>
            </section>
            {item.is_organizer && <form className="dinner-card dinner-form" onSubmit={event => { event.preventDefault(); void saveCard(); }}>
                <h3>{t('dinner:card.editTitle')}</h3>
                <div className="dinner-field">
                    <span>{t('dinner:card.style')}</span>
                    <div className="dinner-card-styles" role="group" aria-label={t('dinner:card.style')}>
                        {CARD_STYLES.map(style => <Button key={style} variant={draft.style === style ? 'primary' : 'secondary'} aria-pressed={draft.style === style}
                            onClick={() => setDraft(value => ({ ...value, style }))}>{STYLE_LABELS[style]()}</Button>)}
                    </div>
                </div>
                <div className="dinner-field">
                    <span>{t('dinner:card.background')}</span>
                    {albumPhotos.length ? <>
                        <p className="dinner-field-hint">{t('dinner:card.backgroundPickHint')}</p>
                        <ul className="dinner-album-grid dinner-card-picker">
                            {albumPhotos.map(photo => {
                                const order = selected.indexOf(photo.id);
                                return <li key={photo.id}>
                                    <button type="button" aria-pressed={order >= 0} disabled={busy || (order < 0 && selected.length >= BACKGROUND_MAX)}
                                        aria-label={order >= 0 ? t('dinner:card.backgroundOrder', { index: order + 1 }) : t('dinner:card.backgroundPick')}
                                        onClick={() => void toggleBackground(photo.id)}>
                                        <img src={imageThumbnailUrl(photo.url, 200)} alt="" loading="lazy" />
                                        {order >= 0 && <span className="dinner-card-picker__order" aria-hidden="true">{order + 1}</span>}
                                    </button>
                                </li>;
                            })}
                        </ul>
                    </> : <p className="dinner-field-hint">{t('dinner:card.backgroundAlbumEmpty')}</p>}
                    {!!item.album?.can_upload && <>
                        <AlbumUploadButtons uploader={uploader}
                            limit={DINNER_PHOTO_PER_MEMBER - albumPhotos.filter(photo => String(photo.uploader?.id) === String(item.creator_id)).length} />
                        <p className="dinner-field-hint">{t('dinner:album.consentHint')}</p>
                    </>}
                    {!selected.length && <p className="dinner-field-hint">
                        {card.backgrounds?.length ? t('dinner:card.backgroundPlaceHint') : t('dinner:card.backgroundNoneHint')}
                    </p>}
                    {!!selected.length && <div><Button variant="plain" disabled={busy} onClick={() => void saveBackgrounds([])}>{t('dinner:card.clearBackgrounds')}</Button></div>}
                </div>
                <label className="dinner-field">
                    <span>{t('dinner:card.cardTitle')}</span>
                    <TextInput value={draft.title} maxLength={CARD_TITLE_MAX} placeholder={item.title}
                        onChange={event => setDraft(value => ({ ...value, title: event.target.value }))} />
                </label>
                <label className="dinner-field">
                    <span>{t('dinner:card.cardDescription')}</span>
                    <TextArea value={draft.description} maxLength={CARD_DESCRIPTION_MAX} rows={3}
                        placeholder={Array.from(markdownToPlainText(item.description || '').replace(/\s+/g, ' ').trim()).slice(0, 60).join('')}
                        onChange={event => setDraft(value => ({ ...value, description: event.target.value }))} />
                </label>
                <p className="dinner-field-hint">{t('dinner:card.defaultHint')}</p>
                {!!formError && <p role="alert" className="dinner-error">{formError}</p>}
                <div><Button type="submit" disabled={busy || !dirty}>{busy ? t('dinner:saving') : t('dinner:card.saveChanges')}</Button></div>
            </form>}
            {item.is_organizer && <section className="dinner-card dinner-form">
                <h3>{t('dinner:card.placeTitle')}</h3>
                <p className="dinner-field-hint">{t('dinner:card.placeHint')}</p>
                <DinnerPlaceField value={place.name} label={t('dinner:schedule.place')} backendUrl={backendUrl} token={token}
                    onRequireAuth={onRequireAuth} mapPicker={mapPicker}
                    onChange={name => setPlace({ name, id: null })}
                    onPickMarkedPlace={picked => {
                        const id = Number(picked?.id);
                        if (picked?.isMarked !== false && Number.isSafeInteger(id) && id > 0) setPlace({ name: picked.name, id });
                    }} />
                {!!item.place_id && place.id === item.place_id && <p className="dinner-field-hint">{t('dinner:card.placeLinked')}</p>}
                <div><Button disabled={busy || (place.name.trim() === (item.place_name || '') && place.id === item.place_id)}
                    onClick={() => void run(() => linkDinnerPlace(backendUrl, token, item.id, { place_name: place.name.trim(), place_id: place.id }), t('dinner:card.placeSaved'))}>
                    {t('dinner:card.savePlace')}
                </Button></div>
            </section>}
            {item.is_organizer && item.visibility === 'private' && <section className="dinner-card dinner-form">
                <h3>{t('dinner:card.albumLinkTitle')}</h3>
                <p className="dinner-field-hint">{t('dinner:card.albumLinkHint')}</p>
                <div><Button variant="secondary" disabled={busy} onClick={async () => {
                    if (await confirm(t('dinner:card.confirmResetAlbumLink'), { destructive: true, confirmLabel: t('dinner:card.resetAlbumLink') })) {
                        void run(() => resetDinnerAlbumKey(backendUrl, token, item.id), t('dinner:card.albumLinkReset'));
                    }
                }}>{t('dinner:card.resetAlbumLink')}</Button></div>
            </section>}
        </>;
    }

    return <ScrollableView as="main" className="dinner-page">
        <div className="dinner-content dinner-list">
            {header}
            {body}
        </div>
    </ScrollableView>;
}

// 发起人随时能传，提示里说其他成员什么时候能传
const ORGANIZER_HINTS = {
    beforeStart: () => t('dinner:album.organizerBeforeStart'),
    open: dinner => t('dinner:album.organizerOpen', { time: albumClosesText(dinner) }),
    closed: dinner => t('dinner:album.organizerClosed', { time: albumClosesText(dinner) })
};

/** /dinners/:id/album：照片网格 + 大图；发起人随时、其他成员在上传窗口内可以上传，作者、发起人和管理员可以删 */
export function DinnerAlbumPage({ backendUrl, dinnerId, dinnerKey = '', initialPhoto = null, token, currentUserId, onOpenDinner, onGoHome, onOpenPlace, onOpenFeedback }) {
    const showTip = useTips();
    const confirm = useConfirm();
    const session = useRef(null);
    const pendingPhoto = useRef(initialPhoto);
    const [album, setAlbum] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [retry, setRetry] = useState(0);
    const [viewer, setViewer] = useState(null);
    const [busy, setBusy] = useState(false);

    const reload = async signal => {
        const data = await fetchDinnerAlbum(backendUrl, dinnerId, { token, key: dinnerKey, signal });
        if (!signal.aborted) setAlbum(data);
        return data;
    };
    const uploader = useDinnerPhotoUpload({ backendUrl, token, dinnerId, session, onUploaded: reload });

    useEffect(() => {
        const controller = new AbortController();
        session.current = controller.signal;
        setLoading(true);
        setError('');
        setViewer(null);
        reload(controller.signal).then(data => {
            if (controller.signal.aborted || pendingPhoto.current == null) return;
            const index = data.photos.findIndex(photo => photo.id === pendingPhoto.current);
            pendingPhoto.current = null;
            removeQueryParams([DINNER_ALBUM_PHOTO_PARAM]);
            if (index >= 0) setViewer(index);
        }).catch(e => {
            if (!controller.signal.aborted) setError(dinnerMemoryErrorText(e, t('dinner:album.loadFailed')));
        }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
        return () => controller.abort();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [backendUrl, dinnerId, dinnerKey, token, retry]);

    const photos = album?.photos || [];
    const dinner = album?.dinner;
    const uploadState = albumUploadState(album);
    const organizerPhase = organizerUploadPhase(album);
    const mine = photos.filter(photo => currentUserId && String(photo.uploader?.id) === String(currentUserId)).length;

    const removePhoto = async photo => {
        const signal = session.current;
        if (busy || !signal) return;
        if (!await confirm(t('dinner:album.confirmDelete'), { destructive: true, confirmLabel: t('dinner:album.delete') })) return;
        setBusy(true);
        try {
            const data = await deleteDinnerPhoto(backendUrl, token, dinnerId, photo.id);
            if (signal.aborted) return;
            setAlbum(data);
            setViewer(index => (index == null || !data.photos.length ? null : Math.min(index, data.photos.length - 1)));
            showTip(t('dinner:album.deleted'));
        } catch (e) {
            if (!signal.aborted) showTip(dinnerMemoryErrorText(e, t('dinner:album.deleteFailed')));
        } finally {
            if (!signal.aborted) setBusy(false);
        }
    };

    const header = <MemoryPageHeader title={t('dinner:album.title')} actions={<>
        {album?.can_view_dinner && <Button onClick={onOpenDinner}>{t('dinner:album.openDinner')}</Button>}
        <Button variant="secondary" onClick={onGoHome}>{t('common:action.backToMap')}</Button>
    </>} />;

    const time = formatDinnerDateTime(dinner?.start_time);
    return <ScrollableView as="main" className="dinner-page">
        <div className="dinner-content dinner-list">
            {header}
            {loading && <p role="status" className="dinner-meta">{t('dinner:album.loading')}</p>}
            {!loading && error && <div className="dinner-actions">
                <p role="alert" className="dinner-error">{error}</p>
                <Button variant="secondary" onClick={() => setRetry(value => value + 1)}>{t('common:action.retry')}</Button>
            </div>}
            {!loading && !error && dinner && <>
                <section className="dinner-card dinner-stack">
                    <h2>{dinner.title}</h2>
                    {!!time && <p className="dinner-meta">{time}</p>}
                    {!!dinner.place_name && (dinner.place_id && onOpenPlace
                        ? <Button variant="plain" className="dinner-place-link" onClick={() => onOpenPlace(dinner.place_id)}
                            aria-label={t('dinner:proposal.openPlace', { name: dinner.place_name })}>{dinner.place_name}</Button>
                        : <p className="dinner-meta">{dinner.place_name}</p>)}
                    <p className="dinner-meta dinner-caption">{t('dinner:album.count', { count: photos.length })}</p>
                    {uploadState === 'open' && <>
                        <p className="dinner-field-hint">{t('dinner:album.consentHint')}</p>
                        <p className="dinner-field-hint">{ORGANIZER_HINTS[organizerPhase]?.(dinner) ?? t('dinner:album.openUntil', { time: albumClosesText(dinner) })}</p>
                        <AlbumUploadButtons uploader={uploader} limit={DINNER_PHOTO_PER_MEMBER - mine} />
                    </>}
                    {uploadState === 'notStarted' && <p className="dinner-field-hint">{t('dinner:album.notStarted')}</p>}
                    {uploadState === 'closed' && <p className="dinner-field-hint">{t('dinner:album.closed', { time: albumClosesText(dinner) })}</p>}
                    {uploadState === 'membersOnly' && <p className="dinner-field-hint">{t('dinner:album.membersOnly')}</p>}
                </section>
                {photos.length ? <ul className="dinner-album-grid">
                    {photos.map((photo, index) => <li key={photo.id}>
                        <button type="button" onClick={() => setViewer(index)} aria-label={t('dinner:album.openPhoto', { index: index + 1 })}>
                            <img src={imageThumbnailUrl(photo.url, 450)} alt="" loading="lazy" />
                        </button>
                    </li>)}
                </ul> : <p className="dinner-meta">{uploadState === 'open' ? t('dinner:album.emptyMember') : t('dinner:album.empty')}</p>}
            </>}
        </div>
        <PhotoViewer photos={photos} index={viewer} onIndex={setViewer} render={photo => <div className="dinner-album-viewer">
            <img src={resolveResourceUrl(photo.url)} alt="" />
            <div className="dinner-actions">
                {!!photo.uploader?.username && <span className="dinner-meta dinner-caption">{t('dinner:album.uploadedBy', { name: photo.uploader.username })}</span>}
                {photo.can_delete && <Button variant="plain" className="dinner-comment-delete" disabled={busy} onClick={() => void removePhoto(photo)}>{t('dinner:album.delete')}</Button>}
                {!!onOpenFeedback && <Button variant="plain" className="dinner-report" onClick={() => onOpenFeedback(dinnerPhotoReportPrefill(dinner, photo))}>{t('dinner:detail.report')}</Button>}
            </div>
        </div>} />
    </ScrollableView>;
}
