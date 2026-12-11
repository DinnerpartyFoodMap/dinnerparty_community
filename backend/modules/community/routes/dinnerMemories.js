const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const { db } = require('../../../infrastructure/database');
const logger = require('../../../infrastructure/logger');
const { rateLimit, detailIdMember } = require('../../../http/middleware/rateLimit');
const { attachViewer, requireAuthWithCode } = require('../../accounts/middleware/auth');
const storage = require('../../media/services/imageStorage');
const { recordImageUpload } = require('../../media/services/imageUploads');
const { dinnerDetail } = require('../services/dinnerEvents');
const memories = require('../services/dinnerMemories');

const router = express.Router();
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_IMAGE_BYTES + 1, files: 1, fields: 4, fieldSize: 4096 }
});
const invalidImage = () => memories.error(400, 'DINNER_IMAGE_INVALID', '仅支持 JPG、PNG、WebP 图片');
const largeImage = () => memories.error(413, 'DINNER_IMAGE_TOO_LARGE', '图片过大，最大支持 10MB');
const noBackground = () => memories.error(404, 'DINNER_CARD_BACKGROUND_NOT_FOUND', '纪念卡背景不存在');

router.use((req, res, next) => {
    if (/^\/[^/]+\/(?:card(?:\/background\/[^/]+)?|album(?:-key\/reset)?|photos(?:\/[^/]+)?)\/?$/i.test(req.path)) {
        res.set('Cache-Control', 'private, no-store');
    }
    next();
});

function handler(run) {
    return async (req, res) => {
        try {
            await run(req, res);
        } catch (error) {
            if (error.publicMessage) return res.status(error.status).json({ code: error.code, error: error.publicMessage });
            res.locals.unhandledError = error;
            return res.status(500).json({ code: 'DINNER_REQUEST_FAILED', error: '聚餐操作失败，请稍后重试' });
        }
    };
}

function parseImage(req, res) {
    return new Promise((resolve, reject) => {
        upload.single('image')(req, res, error => {
            if (error?.code === 'LIMIT_FILE_SIZE' || req.file?.size > MAX_IMAGE_BYTES) return reject(largeImage());
            if (error) return reject(invalidImage());
            return resolve();
        });
    });
}

async function storeImage(file) {
    if (!file) throw invalidImage();
    const image = await storage.prepareImage(file.buffer, { still: true }).catch(() => null);
    if (!image || image.format.ext === 'gif') throw invalidImage();
    let url;
    try {
        url = await storage.saveImage(image.buffer, image.format, { kind: 'dinner' });
    } catch (error) {
        logger.error('Dinner image upload failed', { event: 'media.dinner_upload.failed', error });
        throw memories.error(502, 'DINNER_IMAGE_SAVE_FAILED', '图片保存失败，请稍后重试');
    }
    return { url, bytes: image.buffer.length };
}

async function commitImage(req, image, commit) {
    let result;
    try {
        result = commit(image.url);
    } catch (error) {
        await storage.removeManagedImage(image.url);
        throw error;
    }
    recordImageUpload({ ...image, userId: req.user.id, kind: 'dinner', requestId: req.requestId });
    return result;
}

router.put('/:id/card', requireAuthWithCode, handler((req, res) => {
    const { id } = req.params;
    memories.saveCard(id, req.user, req.is('application/json') ? req.body : undefined);
    res.json(dinnerDetail(db._raw, id, req.user));
}));

router.get('/:id/card/background/:index', attachViewer, handler(async (req, res) => {
    const { id, index } = req.params;
    if (!req.viewer || !/^\d+$/.test(index)) throw noBackground();
    const background = memories.cardBackground(id, req.viewer, Number(index));
    if (!background) throw noBackground();
    const image = await storage.readManagedImage(background.url);
    if (!image) throw noBackground();
    const jpeg = await sharp(image).rotate().resize({ width: 1080, withoutEnlargement: true }).jpeg().toBuffer()
        .catch(() => null);
    if (!jpeg) throw noBackground();
    res.type('jpeg').send(jpeg);
}));

router.get('/:id/album', attachViewer, rateLimit('detail', { member: detailIdMember('dinner:'), cacheControl: 'private, no-store' }), handler((req, res) => {
    res.json(memories.getAlbum(req.params.id, req.viewer, req.query.key));
}));

router.post('/:id/photos', requireAuthWithCode, handler(async (req, res) => {
    const { id } = req.params;
    memories.checkPhotoUpload(id, req.user);
    await parseImage(req, res);
    const image = await storeImage(req.file);
    const photo = await commitImage(req, image, url => memories.savePhoto(id, req.user, url));
    res.status(201).json(photo);
}));

router.delete('/:id/photos/:photoId', requireAuthWithCode, handler(async (req, res) => {
    const { url, album } = memories.removePhoto(req.params.id, req.params.photoId, req.user);
    await storage.removeManagedImage(url);
    res.json(album);
}));

router.post('/:id/album-key/reset', requireAuthWithCode, handler((req, res) => {
    memories.resetAlbumKey(req.params.id, req.user);
    res.json(dinnerDetail(db._raw, req.params.id, req.user));
}));

module.exports = router;
