import { t } from '../i18n/index.js';
import { DEFAULT_PRIMARY } from '../theme/theme.js';
import { markdownToPlainText } from '../components/markdown/markdownText.js';
import { drawStyledQr } from './qrStyle.js';
import { collageLayout } from './cardCollage.js';

// 聚餐纪念卡：1080×1620（2:3）。上方 75% 是照片，下方是标题、时间、地点、简介，右下角是相册二维码。
//   fade  图片铺满上方 75%，卡片 65%→75% 处由透明过渡到白色，以下全白
//   frame 图片四周留 5% 白边，右下角骑缝放一个幽幽子头像（先用站内默认头像）
// cardLayout 只算位置，不碰 canvas，方便用假的测宽函数在 Node 里测排版。
export const CARD_W = 1080;
export const CARD_H = 1620;
export const CARD_STYLES = ['fade', 'frame'];
export const CARD_TITLE_MAX = 60;
export const CARD_DESCRIPTION_MAX = 200;

const FONT_FAMILY = '"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC",sans-serif';
const MARGIN = Math.round(CARD_W * 0.05);
const PHOTO_BOTTOM = Math.round(CARD_H * 0.75);
const FADE_FROM = Math.round(CARD_H * 0.65);
const QR_SIZE = 220;
const QR_GAP = 40;
const CAPTION_SIZE = 24;
const AVATAR_RADIUS = Math.round(CARD_W * 0.07);
const COLORS = { title: '#1f1a24', meta: '#5b5361', body: '#3d3642', qr: '#111111', paper: '#ffffff' }; // design-token-ignore 纪念卡是导出的图片：固定白底配色，不随深色模式和主题变化

export const FONTS = {
    title: `700 64px ${FONT_FAMILY}`,
    meta: `500 32px ${FONT_FAMILY}`,
    body: `400 28px ${FONT_FAMILY}`,
    caption: `500 ${CAPTION_SIZE}px ${FONT_FAMILY}`
};
const LINE = { title: 76, meta: 44, body: 40 };

const pad = value => String(value).padStart(2, '0');

/** 卡片上的时间：2026.12.13 18:30（本地时间，各语言同一写法） */
export function formatCardTime(value) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) return '';
    return `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 卡片标题和简介的实际内容：发起人没改的用聚餐标题和活动说明（转纯文本） */
export function cardTexts(dinner, card) {
    const plain = text => markdownToPlainText(text || '').replace(/\s+/g, ' ').trim();
    return {
        title: (card?.title || '').trim() || String(dinner?.title || '').trim(),
        description: (card?.description || '').trim() || plain(dinner?.description)
    };
}

// 不能放在行首的标点：折行时把上一行最后一个字一起带下来
const NO_LINE_START = /^[，。、；：！？）》」』】〕…,.;:!?)\]}%]$/u;

/** 按字符折行（避免标点出现在行首），超过 maxLines 行时最后一行末尾加省略号 */
export function wrapText(text, maxWidth, maxLines, measure) {
    const lines = [];
    let current = '';
    for (const character of String(text || '').replace(/\s+/g, ' ').trim()) {
        const next = current + character;
        if (current && measure(next) > maxWidth) {
            const chars = Array.from(current);
            if (NO_LINE_START.test(character) && chars.length > 1) {
                lines.push(chars.slice(0, -1).join(''));
                current = chars[chars.length - 1] + character;
                continue;
            }
            lines.push(current);
            current = character.trim() ? character : '';
        } else current = next;
    }
    if (current) lines.push(current);
    if (lines.length <= maxLines) return lines;
    const visible = lines.slice(0, maxLines);
    let last = visible[maxLines - 1].replace(/[，。；、,.!?！？\s]+$/u, '');
    while (last && measure(`${last}…`) > maxWidth) last = Array.from(last).slice(0, -1).join('');
    visible[maxLines - 1] = `${last}…`;
    return visible;
}

/**
 * 纪念卡排版。measure(text, font) 返回文字宽度。
 * 文字区最多 5 行：标题占两行时简介只留一行；没有地点就不画地点那一行。
 */
export function cardLayout({ style = 'fade', title, description, timeText, placeText }, measure) {
    const frame = style === 'frame';
    const photo = frame
        ? { x: MARGIN, y: MARGIN, width: CARD_W - MARGIN * 2, height: PHOTO_BOTTOM - MARGIN }
        : { x: 0, y: 0, width: CARD_W, height: PHOTO_BOTTOM };
    // 头像骑在图片右下角：圆心在图片下边上，横向内收，整个圆留在画布里
    const avatar = frame ? {
        cx: photo.x + photo.width - Math.round(AVATAR_RADIUS * 0.6),
        cy: photo.y + photo.height,
        r: AVATAR_RADIUS
    } : null;

    const bottom = CARD_H - MARGIN;
    const qr = { x: CARD_W - MARGIN - QR_SIZE, y: bottom - CAPTION_SIZE - 14 - QR_SIZE, size: QR_SIZE };
    const caption = { x: qr.x + QR_SIZE / 2, y: bottom, text: t('dinner:card.scanCaption') };
    const textWidth = qr.x - QR_GAP - MARGIN;

    const lines = [];
    const icons = [];
    let y = PHOTO_BOTTOM + 40;
    const push = (text, kind, x = MARGIN, width = textWidth) => {
        y += LINE[kind];
        lines.push({ text, font: FONTS[kind], color: COLORS[kind === 'meta' ? 'meta' : kind === 'title' ? 'title' : 'body'], x, y: y - Math.round(LINE[kind] * 0.22), maxWidth: width });
    };
    const titleLines = wrapText(title, textWidth, 2, text => measure(text, FONTS.title));
    for (const line of titleLines) push(line, 'title');
    y += 18;
    const iconSize = 30;
    const metaX = MARGIN + iconSize + 14;
    for (const [kind, text] of [['calendar', timeText], ['pin', placeText]]) {
        if (!text) continue;
        const [line] = wrapText(text, textWidth - iconSize - 14, 1, value => measure(value, FONTS.meta));
        push(line, 'meta', metaX, textWidth - iconSize - 14);
        icons.push({ kind, x: MARGIN, y: y - LINE.meta + (LINE.meta - iconSize) / 2 - 4, size: iconSize });
    }
    if (description) {
        y += 10;
        const room = titleLines.length > 1 ? 1 : 2;
        for (const line of wrapText(description, textWidth, room, text => measure(text, FONTS.body))) push(line, 'body');
    }
    return {
        width: CARD_W, height: CARD_H, frame, photo, avatar, qr, caption, lines, icons,
        fade: frame ? null : { from: FADE_FROM, to: PHOTO_BOTTOM }
    };
}

function coverCrop(image, rect) {
    const sw = image.naturalWidth || image.width;
    const sh = image.naturalHeight || image.height;
    const scale = Math.max(rect.width / sw, rect.height / sh);
    const cw = rect.width / scale;
    const ch = rect.height / scale;
    return [(sw - cw) / 2, (sh - ch) / 2, cw, ch];
}

function themeColor() {
    if (typeof document === 'undefined') return DEFAULT_PRIMARY;
    return getComputedStyle(document.documentElement).getPropertyValue('--theme-primary').trim() || DEFAULT_PRIMARY;
}

export const COLLAGE_GAP = 8;

/**
 * 背景格子：1 张铺满照片区，2–4 张按 cardCollage 拼满（格子之间留白缝）。
 * 渐变样式的照片区下面一截会渐变成白，拼图只按渐变走到一半之前的高度排，最下面一排再往下延伸进渐变区，
 * 这样底下那排照片不会被洗白。
 */
export function backgroundCells(rect, aspects, fade = null) {
    if (aspects.length <= 1) return aspects.length ? [{ ...rect, index: 0 }] : [];
    const bottom = rect.y + rect.height;
    const area = fade ? { ...rect, height: Math.round((fade.from + fade.to) / 2) - rect.y } : rect;
    const areaBottom = area.y + area.height;
    return collageLayout(area, aspects, { gap: COLLAGE_GAP }).cells
        .map(cell => (Math.abs(cell.y + cell.height - areaBottom) < 1 ? { ...cell, height: bottom - cell.y } : cell));
}

/** 照片区：画背景格子；没有照片画主题色渐变 */
function drawBackgrounds(ctx, rect, images, fade) {
    if (!images.length) {
        drawPlaceholder(ctx, rect);
        return;
    }
    const aspects = images.map(image => (image.naturalWidth || image.width) / (image.naturalHeight || image.height));
    for (const cell of backgroundCells(rect, aspects, fade)) {
        const image = images[cell.index];
        ctx.drawImage(image, ...coverCrop(image, cell), cell.x, cell.y, cell.width, cell.height);
    }
}

function drawPlaceholder(ctx, rect) {
    const gradient = ctx.createLinearGradient(rect.x, rect.y, rect.x + rect.width, rect.y + rect.height);
    gradient.addColorStop(0, themeColor());
    gradient.addColorStop(1, '#fdf6fb'); // design-token-ignore 导出图片里的占位渐变终点
    ctx.fillStyle = gradient;
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
}

function drawCalendar(ctx, { x, y, size }) {
    const s = size;
    ctx.save();
    ctx.strokeStyle = COLORS.meta;
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    ctx.strokeRect(x + 2, y + s * 0.18, s - 4, s * 0.78);
    ctx.beginPath();
    ctx.moveTo(x + 2, y + s * 0.42);
    ctx.lineTo(x + s - 2, y + s * 0.42);
    ctx.moveTo(x + s * 0.3, y + 2);
    ctx.lineTo(x + s * 0.3, y + s * 0.3);
    ctx.moveTo(x + s * 0.7, y + 2);
    ctx.lineTo(x + s * 0.7, y + s * 0.3);
    ctx.stroke();
    ctx.restore();
}

function drawPin(ctx, { x, y, size }) {
    const cx = x + size / 2;
    const r = size * 0.36;
    const cy = y + r + 2;
    ctx.save();
    ctx.strokeStyle = COLORS.meta;
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.arc(cx, cy, r, Math.PI * 0.82, Math.PI * 2.18);
    ctx.lineTo(cx, y + size - 1);
    ctx.closePath();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.36, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
}

function loadImage(source) {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('image load failed'));
        image.src = source;
    });
}

/** 读后端背景图接口（需要登录）后转成同源 blob，画进 canvas 不会被污染 */
export async function loadCardImage(url, { token, signal } = {}) {
    if (!url) return null;
    const response = await fetch(url, { signal, credentials: 'omit', headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!response.ok) throw new Error(`card image ${response.status}`);
    const objectUrl = URL.createObjectURL(await response.blob());
    try {
        return await loadImage(objectUrl);
    } finally {
        URL.revokeObjectURL(objectUrl);
    }
}

export async function loadAvatarImage(source) {
    return source ? loadImage(source) : null;
}

/** 下载用的文件名：去掉文件名里不能用的字符 */
export function cardFileName(title) {
    const safe = String(title || '').replace(/[\\/:*?"<>|\s]+/g, ' ').trim().slice(0, 40);
    return `${safe || 'dinner-card'}.jpg`;
}

/**
 * 画纪念卡，返回 canvas。
 * @param {{style, title, description, startTime, placeName, backgrounds, avatar, qrValue}} input
 *   backgrounds 是已载入的 Image 数组（最多 4 张；1 张放大铺满，多张拼满，没有就画主题色渐变），avatar 同样是 Image
 */
export async function renderMemorialCard({ style, title, description, startTime, placeName, backgrounds = [], avatar, qrValue }) {
    const canvas = document.createElement('canvas');
    canvas.width = CARD_W;
    canvas.height = CARD_H;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error(t('dinner:card.renderFailed'));
    const measure = (text, font) => { ctx.font = font; return ctx.measureText(text).width; };
    const layout = cardLayout({ style, title, description, timeText: formatCardTime(startTime), placeText: placeName || '' }, measure);

    ctx.fillStyle = COLORS.paper;
    ctx.fillRect(0, 0, CARD_W, CARD_H);
    drawBackgrounds(ctx, layout.photo, backgrounds.filter(Boolean), layout.fade);

    if (layout.fade) {
        const gradient = ctx.createLinearGradient(0, layout.fade.from, 0, layout.fade.to);
        gradient.addColorStop(0, 'rgba(255,255,255,0)');
        gradient.addColorStop(1, COLORS.paper);
        ctx.fillStyle = gradient;
        ctx.fillRect(0, layout.fade.from, CARD_W, layout.fade.to - layout.fade.from);
        ctx.fillStyle = COLORS.paper;
        ctx.fillRect(0, layout.fade.to, CARD_W, CARD_H - layout.fade.to);
    }

    if (layout.avatar && avatar) {
        const { cx, cy, r } = layout.avatar;
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, r + 6, 0, Math.PI * 2);
        ctx.fillStyle = COLORS.paper;
        ctx.shadowColor = 'rgba(0,0,0,0.18)';
        ctx.shadowBlur = 12;
        ctx.fill();
        ctx.restore();
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(avatar, ...coverCrop(avatar, { width: r * 2, height: r * 2 }), cx - r, cy - r, r * 2, r * 2);
        ctx.restore();
    }

    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    for (const line of layout.lines) {
        ctx.font = line.font;
        ctx.fillStyle = line.color;
        ctx.fillText(line.text, line.x, line.y, line.maxWidth);
    }
    for (const icon of layout.icons) (icon.kind === 'calendar' ? drawCalendar : drawPin)(ctx, icon);

    drawStyledQr(ctx, { value: qrValue, x: layout.qr.x, y: layout.qr.y, size: layout.qr.size, ink: COLORS.qr, paper: COLORS.paper });
    ctx.font = FONTS.caption;
    ctx.fillStyle = COLORS.meta;
    ctx.textAlign = 'center';
    ctx.fillText(layout.caption.text, layout.caption.x, layout.caption.y, layout.qr.size + 40);
    ctx.textAlign = 'left';
    return canvas;
}

export function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.92) {
    return new Promise((resolve, reject) => {
        canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error(t('dinner:card.renderFailed')))), type, quality);
    });
}
