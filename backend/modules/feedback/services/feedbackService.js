const { randomUUID } = require('crypto');
const sharp = require('sharp');
const { client } = require('../../../infrastructure/database');
const { recordAdminAction } = require('../../admin/services/adminAudit');
const feedbackStore = require('../stores/feedbackStore');

// 反馈类型：取值与前端 src/feedback/feedbackTypes.js 一致（显示文字在前端 i18n）
const FEEDBACK_TYPES = Object.freeze(['bug', 'suggestion', 'report', 'account', 'other']);
const FEEDBACK_STATUSES = Object.freeze(['open', 'resolved']);
const PLATFORMS = new Set(['web', 'android', 'ios']);
const LIMITS = Object.freeze({
    contentLength: 2000,
    images: 4,
    imageBytes: 10 * 1024 * 1024,
    perDay: 10
});

class FeedbackError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

// 截图可能含个人信息，只存在库里、仅管理员可读：统一摆正方向、缩到 2048 内并转 WebP（同时去掉拍摄位置等元数据）
async function encodeImage(buffer) {
    try {
        const { data, info } = await sharp(buffer, { limitInputPixels: 40000000, animated: false })
            .rotate()
            .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 80 })
            .toBuffer({ resolveWithObject: true });
        return { data, width: info.width, height: info.height };
    } catch {
        throw new FeedbackError('图片无法读取或像素过大');
    }
}

function clean(value, limit) {
    return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

/** 提交一条反馈：先校验文字，再逐张转码图片，最后在一个事务里写入（限流计数也在事务里） */
async function submitFeedback({ userId, body = {}, files = [], userAgent = '' }) {
    const type = clean(body.type, 32);
    if (!FEEDBACK_TYPES.includes(type)) throw new FeedbackError('请选择反馈类型');
    // multipart 表单会把换行规范成 CRLF，统一成 \n 再计长度
    const content = typeof body.content === 'string' ? body.content.replace(/\r\n?/g, '\n').trim() : '';
    if (!content) throw new FeedbackError('请填写反馈内容');
    if (content.length > LIMITS.contentLength) throw new FeedbackError(`反馈内容最多 ${LIMITS.contentLength} 字`);
    if (files.length > LIMITS.images) throw new FeedbackError(`最多上传 ${LIMITS.images} 张图片`);
    const platform = PLATFORMS.has(body.platform) ? body.platform : 'web';
    const images = [];
    for (const file of files) images.push(await encodeImage(file.buffer));
    return client.write(tx => {
        const recent = feedbackStore.countRecentFeedback(tx, userId);
        if (recent >= LIMITS.perDay) throw new FeedbackError(`24 小时内最多提交 ${LIMITS.perDay} 条反馈，请稍后再试`, 429);
        const feedbackId = feedbackStore.insertFeedback(tx, {
            userId, type, content, platform,
            appVersion: clean(body.app_version, 32),
            userAgent: clean(userAgent, 300)
        });
        images.forEach((image, position) => {
            feedbackStore.insertImage(tx, { ...image, id: randomUUID(), feedbackId, position });
        });
        return feedbackId;
    });
}

/** 管理端列表：按状态 / 类型筛选，新的在前 */
function listFeedback({ status = 'open', type = '', page = 1, pageSize = 20 } = {}) {
    const size = Math.min(Math.max(Number.parseInt(pageSize, 10) || 20, 1), 50);
    const current = Math.max(Number.parseInt(page, 10) || 1, 1);
    return client.read(tx => {
        const { rows, total } = feedbackStore.findFeedbackPage(tx, {
            status: FEEDBACK_STATUSES.includes(status) ? status : null,
            type: FEEDBACK_TYPES.includes(type) ? type : null,
            limit: size,
            offset: (current - 1) * size
        });
        const counts = Object.fromEntries(FEEDBACK_STATUSES.map(value => [value, 0]));
        for (const row of feedbackStore.countByStatus(tx)) counts[row.status] = row.n;
        const images = feedbackStore.imagesByFeedbackId(tx, rows.map(row => row.id));
        return {
            items: rows.map(row => ({ ...row, images: images.get(row.id) })),
            total, page: current, pageSize: size, counts
        };
    });
}

function getImage(imageId) {
    return feedbackStore.findImage(client, String(imageId || ''));
}

/** 反馈不存在时返回 false；状态和管理记录一起提交 */
function setFeedbackStatus({ id, status, adminId }) {
    return client.write(tx => {
        const item = feedbackStore.findFeedback(tx, Number(id));
        if (!item) return false;
        feedbackStore.updateStatus(tx, { id: item.id, status, adminId });
        recordAdminAction(
            tx, adminId, status === 'resolved' ? 'resolve-feedback' : 'reopen-feedback', item.user_id,
            JSON.stringify({ feedback_id: item.id, type: item.type })
        );
        return true;
    });
}

/** 反馈不存在时返回 false；截图随反馈级联删除 */
function removeFeedback({ id, adminId }) {
    return client.write(tx => {
        const item = feedbackStore.findFeedback(tx, Number(id));
        if (!item) return false;
        feedbackStore.deleteFeedback(tx, item.id);
        recordAdminAction(tx, adminId, 'delete-feedback', item.user_id, JSON.stringify({
            feedback_id: item.id, type: item.type
        }));
        return true;
    });
}

module.exports = {
    FEEDBACK_TYPES,
    FEEDBACK_STATUSES,
    LIMITS,
    FeedbackError,
    submitFeedback,
    listFeedback,
    getImage,
    setFeedbackStatus,
    removeFeedback
};
