'use strict';

const router = require('express').Router();
const requireAdmin = require('../middleware/adminAuth');
const { requireAuth } = require('../../accounts/middleware/auth');
const moderation = require('../../media/services/imageModerationAdmin');

function noStore(req, res, next) {
    res.set('Cache-Control', 'no-store');
    next();
}

router.use(noStore, requireAuth, requireAdmin('manage_places'));

function handler(fn) {
    return async (req, res) => {
        try { return await fn(req, res); }
        catch (error) {
            if (!error.publicMessage || error.status >= 500) {
                res.locals.unhandledError = error;
                return res.status(500).json({ error: '图片审核操作失败，请稍后重试' });
            }
            return res.status(error.status).json({ error: error.publicMessage });
        }
    };
}

router.get('/', handler((req, res) => res.json(moderation.list(req.query))));
router.get('/:id/image', handler(async (req, res) => {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    const image = await moderation.getImage(req.params.id);
    return image ? res.type(image.type).send(image.buffer) : res.status(404).json({ error: '图片不存在' });
}));
for (const action of ['remove', 'dismiss', 'reopen']) {
    router.post(`/:id/${action}`, handler(async (req, res) => res.json(await moderation[action](req.params.id, req.user.id))));
}

module.exports = router;
