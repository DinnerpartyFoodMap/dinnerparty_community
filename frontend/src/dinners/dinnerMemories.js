// 聚餐纪念卡与相册的路径、二维码地址和错误文案（页面在 DinnerMemoryPages.jsx）
import { t } from '../i18n/index.js';
import { buildPublicUrl } from '../platform/runtimeConfig.js';
import { formatDinnerDateTime } from './dinnerDateTime.js';

export const DINNER_ALBUM_PHOTO_PARAM = 'photo';
/** 每人每场最多上传的照片数（与后端一致，只用于提示，后端为准） */
export const DINNER_PHOTO_PER_MEMBER = 30;

const SUBPAGE = /^\/dinners\/(\d+)\/(card|album)\/?$/;
// 纪念卡二维码里的短链：/A/<编号>[/<相册密钥>]，全大写（二维码按字母数字模式编码，格子少一半左右）
const SHORT_ALBUM = /^\/a\/(\d{1,12})(?:\/([0-9a-z]{1,64}))?\/?$/i;

/** /dinners/:id/card、/dinners/:id/album → { id, page }；其他路径返回 null */
export function parseDinnerSubpage(pathname) {
    const match = SUBPAGE.exec(String(pathname || ''));
    const id = match ? Number(match[1]) : 0;
    return Number.isSafeInteger(id) && id > 0 ? { id, page: match[2] } : null;
}

export function dinnerCardPath(id) {
    return `/dinners/${id}/card`;
}

/** 站内跳转用的相册地址；key 是分享密钥或相册密钥（私密聚餐），photo 直接打开那一张 */
export function dinnerAlbumPath(id, { key = '', photo = null } = {}) {
    const params = new URLSearchParams();
    if (key) params.set('key', key);
    if (photo != null) params.set(DINNER_ALBUM_PHOTO_PARAM, String(photo));
    const query = params.toString();
    return `/dinners/${id}/album${query ? `?${query}` : ''}`;
}

/**
 * 纪念卡二维码：HTTPS://WWW.DINNERPARTY.CC/A/<编号>/<相册密钥>，整条转大写（网址的协议和域名不分大小写，
 * 相册密钥本来就是大写，/A/ 由 parseAlbumShortPath 认）。私密聚餐带只看相册的密钥，不能打开聚餐详情。
 */
export function dinnerAlbumQrValue(dinner) {
    const key = dinner?.visibility === 'private' ? dinner.album_key || '' : '';
    return buildPublicUrl(`/A/${dinner.id}${key ? `/${key}` : ''}`).toUpperCase();
}

/** 二维码短链 /A/<编号>[/<密钥>] → { id, key }（大小写都认，密钥转大写）；不是短链返回 null */
export function parseAlbumShortPath(pathname) {
    const match = SHORT_ALBUM.exec(String(pathname || ''));
    const id = match ? Number(match[1]) : 0;
    return Number.isSafeInteger(id) && id > 0 ? { id, key: (match[2] || '').toUpperCase() } : null;
}

/** 地址里的 photo=<id>；QQ 等追加的参数截掉 */
export function readAlbumPhotoParam(params) {
    const value = String(params?.get?.(DINNER_ALBUM_PHOTO_PARAM) || '').split(/[?&#]/)[0];
    return /^\d{1,12}$/.test(value) ? Number(value) : null;
}

/** 纪念卡在详情页的状态：none 不显示，prepare 发起人提前准备，ready 已开始，needsTime 发起人还没定时间 */
export function dinnerCardState(dinner) {
    if (!dinner) return 'none';
    if (dinner.memorial_card) return dinner.has_started ? 'ready' : 'prepare';
    return dinner.is_organizer && !dinner.start_time && !dinner.is_ended ? 'needsTime' : 'none';
}

/** 详情里显示相册入口：聚餐开始后；发起人随时；管理员在开始前看到照片时也显示 */
export function showsDinnerAlbum(dinner) {
    if (!dinner?.album) return false;
    return dinner.has_started || dinner.is_organizer || (dinner.album.photo_count || 0) > 0;
}

/** 相册上传状态：open 可以传，notStarted / closed / membersOnly 给对应说明 */
export function albumUploadState(album) {
    const dinner = album?.dinner;
    if (!dinner) return 'none';
    if (album.can_upload) return 'open';
    if (!dinner.has_started) return 'notStarted';
    if (!dinner.album_open) return 'closed';
    return 'membersOnly';
}

/** 发起人随时能传，提示要说其他成员的窗口：beforeStart 还没开始（含未定时间），open 窗口内，closed 已截止；不是发起人返回 null */
export function organizerUploadPhase(album) {
    const dinner = album?.dinner;
    if (!dinner || !album.can_upload || album.is_organizer !== true) return null;
    if (!dinner.has_started) return 'beforeStart';
    return dinner.album_open ? 'open' : 'closed';
}

export function albumClosesText(dinner) {
    return formatDinnerDateTime(dinner?.album_closes_at) || '';
}

// 后端错误码 → 文案（后端的 error 只有中文，日文界面靠这里）
const ERRORS = {
    DINNER_NOT_STARTED: () => t('dinner:album.errors.notStarted'),
    DINNER_ALBUM_CLOSED: () => t('dinner:album.errors.closed'),
    DINNER_PHOTO_LIMIT: () => t('dinner:album.errors.perMember', { count: DINNER_PHOTO_PER_MEMBER }),
    DINNER_ALBUM_FULL: () => t('dinner:album.errors.full'),
    DINNER_PHOTO_DAILY_LIMIT: () => t('dinner:album.errors.daily'),
    DINNER_PHOTO_FORBIDDEN: () => t('dinner:album.errors.forbidden'),
    DINNER_PHOTO_NOT_FOUND: () => t('dinner:album.errors.photoNotFound'),
    DINNER_ALBUM_NOT_FOUND: () => t('dinner:album.notFound'),
    DINNER_IMAGE_INVALID: () => t('dinner:album.errors.imageInvalid'),
    DINNER_IMAGE_TOO_LARGE: () => t('dinner:album.errors.imageTooLarge'),
    DINNER_IMAGE_SAVE_FAILED: () => t('dinner:album.errors.saveFailed'),
    AUTH_USER_BANNED: () => t('dinner:banned'),
    DINNER_CARD_FORBIDDEN: () => t('dinner:card.errors.forbidden'),
    DINNER_CARD_NOT_READY: () => t('dinner:card.errors.notReady'),
    DINNER_CARD_INVALID: () => t('dinner:card.errors.invalid')
};

export function dinnerMemoryErrorText(error, fallback = t('dinner:updateFailed')) {
    const known = ERRORS[error?.code];
    if (known) return known();
    if (error?.status === 404) return t('dinner:album.notFound');
    return error?.message || fallback;
}
