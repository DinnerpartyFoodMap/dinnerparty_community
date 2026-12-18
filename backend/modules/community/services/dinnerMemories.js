const { createHash, timingSafeEqual } = require('node:crypto');
const { client } = require('../../../infrastructure/database');
const { beijingClock, DAY_MS } = require('../../../infrastructure/beijingClock');
const { hasPermission } = require('../../admin/services/adminPermissions');
const { recordAdminAction } = require('../../admin/services/adminAudit');
const { isBanActive } = require('../../accounts/services/userAccess');
const { canViewPlace } = require('../../places/services/placeVisibility');
const { imageList, isRemovedObject, readJson } = require('../../media/services/imageReferences');
const storage = require('../../media/services/imageStorage');
const events = require('../stores/dinnerEventStore');
const albums = require('../stores/dinnerAlbumStore');
const cards = require('../stores/dinnerCardStore');
const { newAlbumKey } = require('./dinnerMemorySchema');

const ALBUM_LIMIT = 300;
const MEMBER_LIMIT = 30;
const DAILY_LIMIT = 60;
const CARD_BACKGROUND_LIMIT = 4;
const error = (status, code, message) => Object.assign(new Error(message), { status, code, publicMessage: message });
const albumNotFound = () => error(404, 'DINNER_ALBUM_NOT_FOUND', '相册不存在');
const photoNotFound = () => error(404, 'DINNER_PHOTO_NOT_FOUND', '照片不存在');
const photoForbidden = () => error(403, 'DINNER_PHOTO_FORBIDDEN', '没有权限操作这张聚餐照片');
const dinnerNotFound = () => error(404, 'DINNER_NOT_FOUND', '聚餐活动不存在');
const invalidCard = () => error(400, 'DINNER_CARD_INVALID', '纪念卡样式、标题或说明无效');
const invalidCardPhotos = () => error(400, 'DINNER_CARD_INVALID', '请选择最多四张有效且不重复的聚餐相册照片');

function assertWritableViewer(row) {
    if (!row.viewer_id) throw error(404, 'AUTH_USER_NOT_FOUND', '住民不存在');
    if (isBanActive(row)) throw error(403, 'AUTH_USER_BANNED', '通行凭证已受限，仅允许查看内容');
}

function assertImageAvailable(tx, url) {
    if (url && isRemovedObject(storage.objectKeyForUrl(url), tx)) {
        throw error(400, 'DINNER_IMAGE_INVALID', '这张图片已被移除');
    }
}

function matchesShareKey(shareKey, input) {
    if (!shareKey || typeof input !== 'string') return false;
    const candidate = Buffer.from(input.split(/[?&#]/, 1)[0]);
    const expected = Buffer.from(shareKey);
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function albumTiming(row, now = Date.now()) {
    // SQLite 的历史时间戳使用空格并省略 UTC 时区。
    const time = row.start_time?.replace(' ', 'T');
    const start = time ? Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(time) ? time : `${time}Z`) : NaN;
    const closes = start + 7 * DAY_MS;
    const has_started = start <= now;
    return { has_started, album_open: has_started && now < closes,
        album_closes_at: Number.isFinite(closes) ? new Date(closes).toISOString() : null };
}

function canSeeCard(row, viewerId, timing) {
    return Boolean(row.start_time && viewerId && (row.creator_id === viewerId || (row.is_member && timing.has_started)));
}

function cardBackgrounds(tx, row, card) {
    const ids = readJson(card?.background_photo_ids);
    if (Array.isArray(ids) && ids.length) {
        const photos = albums.selectedPhotos(tx, row.id, ids);
        if (photos.length) return photos.map(({ id, url }) => ({ id, url, source: 'album' }));
    }
    if (row.place_id == null) return [];
    return imageList(cards.publicPlaceImages(tx, row.place_id))
        .filter(url => storage.objectKeyForUrl(url))
        .slice(0, CARD_BACKGROUND_LIMIT)
        .map(url => ({ url, source: 'place' }));
}

function albumAccess(row, viewerId, isMember, moderator) {
    const timing = albumTiming(row);
    const isOrganizer = Boolean(viewerId && row.creator_id === viewerId);
    return {
        timing, isOrganizer,
        canSeePhotos: timing.has_started || isOrganizer || moderator,
        canUpload: Boolean(viewerId && isMember && (isOrganizer || timing.album_open))
    };
}

function detailMemoryFields(tx, row, viewerId, isMember, moderator) {
    const { timing, canSeePhotos, canUpload } = albumAccess(row, viewerId, isMember, moderator);
    const fields = { ...timing, album: {
        photo_count: canSeePhotos ? albums.visiblePhotoCount(tx, row.id, viewerId ?? null) : 0,
        preview: canSeePhotos ? albums.photosForViewer(tx, row.id, viewerId ?? null, 4).map(({ id, url }) => ({ id, url })) : [],
        can_upload: canUpload
    } };
    if (row.visibility === 'private' && isMember) fields.album_key = row.album_key;
    if (canSeeCard({ ...row, is_member: isMember }, viewerId, timing)) {
        const card = cards.findCard(tx, row.id);
        const backgrounds = cardBackgrounds(tx, row, card);
        fields.memorial_card = {
            style: card?.style ?? 'fade', title: card?.title ?? '', description: card?.description ?? '',
            customized: Boolean(card),
            background_photo_ids: backgrounds.flatMap(({ id }) => id === undefined ? [] : [id]),
            backgrounds: backgrounds.map(({ url, source }, index) => {
                // 本站图片每次上传使用新的存储地址，地址随所选图片的更换而变化。
                const version = createHash('sha256').update(url).digest('hex').slice(0, 24);
                return { url: `/dinners/${row.id}/card/background/${index}?v=${version}`, source };
            })
        };
    }
    return fields;
}

function cardBackground(id, viewer, index) {
    return client.read(tx => {
        const row = events.findDinnerForViewer(tx, id, viewer?.id);
        if (!row || !canSeeCard(row, viewer?.id, albumTiming(row))) return null;
        return cardBackgrounds(tx, row, cards.findCard(tx, row.id))[index] ?? null;
    });
}

function cardSettings(body) {
    const { style, title = '', description = '' } = body ?? {};
    if (!['fade', 'frame'].includes(style) || typeof title !== 'string' || typeof description !== 'string'
        || Object.hasOwn(body, 'background') || Object.hasOwn(body, 'clear_background')) throw invalidCard();
    const normalizedTitle = title.trim();
    const normalizedDescription = description.replace(/[\s\p{White_Space}]+/gu, ' ').trim();
    if (Array.from(normalizedTitle).length > 60 || Array.from(normalizedDescription).length > 200
        || /<\/?[a-zA-Z][^>]*>|<!--[\s\S]*?-->/u.test(normalizedDescription)) throw invalidCard();
    return { style, title: normalizedTitle, description: normalizedDescription };
}

function validateBackgroundPhotos(tx, dinnerId, ids) {
    if (ids === undefined) return null;
    if (!Array.isArray(ids) || ids.length > CARD_BACKGROUND_LIMIT
        || ids.some(id => !Number.isSafeInteger(id) || id < 1)
        || new Set(ids).size !== ids.length
        || albums.selectedPhotos(tx, dinnerId, ids).length !== ids.length) throw invalidCardPhotos();
    return JSON.stringify(ids);
}

function saveCard(id, user, body) {
    client.write(tx => {
        const row = events.findDinnerForViewer(tx, id, user.id);
        if (!row) throw dinnerNotFound();
        if (row.creator_id !== user.id) throw error(403, 'DINNER_CARD_FORBIDDEN', '只有聚餐发起人可以编辑纪念卡');
        assertWritableViewer(row);
        if (!row.start_time) throw error(409, 'DINNER_CARD_NOT_READY', '请先确定聚餐开始时间');
        const settings = cardSettings(body);
        const backgroundPhotoIds = validateBackgroundPhotos(tx, row.id, body.background_photo_ids);
        cards.saveCard(tx, { ...settings, dinnerId: row.id, backgroundPhotoIds, updatedBy: user.id, updatedAt: new Date().toISOString() });
    });
}

function canViewDinner(row, viewer, key) {
    return Boolean(row.visibility === 'public' || row.is_member || hasPermission(viewer, 'manage_comments')
        || matchesShareKey(row.share_key, key));
}

function formatPhoto(row, photo, viewer, showUploader) {
    const canDelete = viewer && (viewer.id === photo.uploader_id || viewer.id === row.creator_id
        || hasPermission(viewer, 'manage_comments'));
    return { id: photo.id, url: photo.url, created_at: photo.created_at, can_delete: Boolean(canDelete),
        ...(showUploader ? { uploader: { id: photo.uploader_id, username: photo.username } } : {}) };
}

function albumView(tx, row, viewer, showUploader) {
    const { id, title, start_time, place_name, place_id, visibility } = row;
    const { timing, isOrganizer, canSeePhotos, canUpload } = albumAccess(row, viewer?.id, row.is_member,
        hasPermission(viewer, 'manage_comments'));
    const photos = canSeePhotos ? albums.photosForViewer(tx, id, viewer?.id ?? null, ALBUM_LIMIT) : [];
    return {
        dinner: { id, title, start_time: start_time || null, place_name: place_name || null, place_id, visibility, ...timing },
        can_view_dinner: showUploader,
        is_organizer: isOrganizer,
        can_upload: canUpload,
        total: photos.length,
        photos: photos.map(photo => formatPhoto(row, photo, viewer, showUploader))
    };
}

function getAlbum(rawId, viewer, key) {
    const id = positiveId(rawId);
    if (!id) throw albumNotFound();
    return client.read(tx => {
        const row = events.findDinnerForViewer(tx, id, viewer?.id);
        if (!row) throw albumNotFound();
        const showUploader = canViewDinner(row, viewer, key);
        // 相册密钥全是大写；有的扫码器会把整条链接转成小写，比较前先转回大写
        if (!showUploader && !matchesShareKey(row.album_key, typeof key === 'string' ? key.toUpperCase() : key)) throw albumNotFound();
        return albumView(tx, row, viewer, showUploader);
    });
}

function photoUploadContext(tx, id, user) {
    const row = events.findDinnerForViewer(tx, id, user.id);
    if (!row) throw dinnerNotFound();
    if (!row.is_member) throw photoForbidden();
    assertWritableViewer(row);
    const now = new Date();
    if (row.creator_id !== user.id) {
        const timing = albumTiming(row, now.getTime());
        if (!timing.has_started) throw error(409, 'DINNER_NOT_STARTED', '聚餐还未开始');
        if (!timing.album_open) throw error(409, 'DINNER_ALBUM_CLOSED', '相册上传窗口已关闭');
    }
    const start = now.getTime() - beijingClock(now).msOfDay;
    const dayStart = new Date(start).toISOString();
    const dayEnd = new Date(start + DAY_MS).toISOString();
    const quota = albums.photoQuota(tx, { dinnerId: row.id, uploaderId: user.id, dayStart, dayEnd });
    if (quota.personal >= MEMBER_LIMIT) throw error(409, 'DINNER_PHOTO_LIMIT', '你在这场聚餐上传的照片已达上限');
    if (quota.total >= ALBUM_LIMIT) throw error(409, 'DINNER_ALBUM_FULL', '聚餐相册已满');
    if (quota.daily >= DAILY_LIMIT) throw error(429, 'DINNER_PHOTO_DAILY_LIMIT', '今天上传的聚餐照片已达上限');
    return { row, now, dayStart, dayCount: quota.daily + 1 };
}

function checkPhotoUpload(id, user) {
    client.read(tx => photoUploadContext(tx, id, user));
}

function savePhoto(id, user, url) {
    return client.write(tx => {
        const { row, now, dayStart, dayCount } = photoUploadContext(tx, id, user);
        assertImageAvailable(tx, url);
        const createdAt = now.toISOString();
        const photoId = albums.insertPhoto(tx, { dinnerId: row.id, uploaderId: user.id, url, createdAt, dayStart, dayCount });
        return formatPhoto(row, { id: photoId, url, created_at: createdAt, uploader_id: user.id, username: user.username }, user, true);
    });
}

function positiveId(raw) {
    const id = Number(raw);
    return /^\d+$/.test(raw) && Number.isSafeInteger(id) && id > 0 ? id : null;
}

function removePhoto(id, rawPhotoId, user) {
    return client.write(tx => {
        const photoId = positiveId(rawPhotoId);
        const row = photoId && events.findDinnerForViewer(tx, id, user.id);
        const photo = row && albums.findPhoto(tx, row.id, photoId);
        if (!photo) throw photoNotFound();
        if (row.creator_id !== user.id && photo.uploader_id !== user.id) {
            if (!hasPermission(user, 'manage_comments')) throw photoForbidden();
            recordAdminAction(tx, user.id, 'delete-dinner-photo', photo.uploader_id,
                JSON.stringify({ dinner_id: row.id, photo_id: photoId }));
        }
        albums.deletePhoto(tx, photoId);
        return { url: photo.url, album: albumView(tx, row, user, canViewDinner(row, user)) };
    });
}

function resetAlbumKey(id, user) {
    client.write(tx => {
        const row = events.findDinnerForViewer(tx, id, user.id);
        if (!row) throw dinnerNotFound();
        if (row.creator_id !== user.id) throw error(403, 'DINNER_ALBUM_KEY_FORBIDDEN', '只有聚餐发起人可以重置相册链接');
        if (row.visibility !== 'private') throw error(409, 'DINNER_ALBUM_KEY_NOT_PRIVATE', '公开聚餐无需相册访问密钥');
        events.updateAlbumKey(tx, id, newAlbumKey());
    });
}

function deleteDinnerWithImages(row, user, asModerator) {
    return client.write(tx => {
        const urls = albums.dinnerPhotoUrls(tx, row.id);
        if (events.deleteDinner(tx, row.id) && asModerator) {
            recordAdminAction(tx, user.id, 'delete-dinner', row.creator_id, JSON.stringify({ dinner_id: row.id, title: row.title }));
        }
        return urls;
    });
}

function decodePlaceDinnerCursor(cursor) {
    if (cursor === undefined) return [null, null];
    let afterTime = null;
    let afterId = null;
    try {
        if (typeof cursor !== 'string' || !/^[\w-]+$/.test(cursor) || cursor.length > 100) throw new Error();
        [afterTime, afterId] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
        if (Number.isFinite(afterTime) && Number.isSafeInteger(afterId) && afterId > 0) return [afterTime, afterId];
    } catch {
        // 损坏的游标统一交给调用方重新起页。
    }
    throw error(400, 'DINNER_CURSOR_INVALID', '分页参数无效');
}

function placeDinners(rawId, viewer, { cursor, limit }) {
    const placeId = positiveId(rawId);
    const size = Number(limit);
    const pageSize = Number.isSafeInteger(size) && size > 0 ? Math.min(size, 20) : 10;
    return client.read(tx => {
        const place = placeId && albums.findPlaceForDinners(tx, placeId);
        if (!canViewPlace(place, viewer)) throw error(404, 'PLACE_NOT_FOUND', '地点不存在');
        const [afterTime, afterId] = decodePlaceDinnerCursor(cursor);
        const viewerId = viewer?.id ?? null;
        const total = albums.placeDinnerCount(tx, place.id, viewerId);
        const rows = albums.placeDinnerPage(tx, { placeId: place.id, viewerId, afterTime, afterId, limit: pageSize + 1 });
        const items = rows.slice(0, pageSize).map(({ sort_time, ...item }) => item);
        const last = rows[pageSize - 1];
        const next = rows.length > pageSize ? Buffer.from(JSON.stringify([last.sort_time, last.id])).toString('base64url') : null;
        return { total, items, next };
    });
}

function countPlaceDinners(placeId, viewerId = null) {
    return albums.placeDinnerCount(client, placeId, viewerId);
}

module.exports = { error, matchesShareKey, albumTiming, detailMemoryFields, cardBackground, saveCard,
    getAlbum, checkPhotoUpload, savePhoto, removePhoto, resetAlbumKey, deleteDinnerWithImages, placeDinners,
    countPlaceDinners, positiveId };
