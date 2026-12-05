'use strict';

// 经 CDN 地址取用、会在 ESA 上单独缓存的图片处理地址。按 URL 刷新缓存时要和原图一起刷掉。
// - 前端缩略图：frontend/src/platform/runtimeConfig.js 的 buildImageThumbnailUrl，宽度是各处 imageThumbnailUrl(…, 宽度) 的取值
// - 分享页卡片图：places/services/placeCard.js
// tests/media/test_image_moderation.js 核对这里和前端代码一致。
const { OSS_CARD_IMAGE_PROCESS } = require('../../places/services/placeCard');

const THUMBNAIL_WIDTHS = [160, 200, 240, 450, 800];

function thumbnailProcess(width) {
    return `x-oss-process=image/auto-orient,1/resize,w_${width}/quality,q_80/format,webp`;
}

function cdnVariantUrls(url) {
    return [...THUMBNAIL_WIDTHS.map((width) => `${url}?${thumbnailProcess(width)}`), `${url}?${OSS_CARD_IMAGE_PROCESS}`];
}

module.exports = { THUMBNAIL_WIDTHS, thumbnailProcess, cdnVariantUrls };
