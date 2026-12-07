const router = require('express').Router();
const requireAdmin = require('../middleware/adminAuth');
const feedback = require('../../feedback/services/feedbackService');

router.use(requireAdmin('manage_feedback'));
router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
});

router.get('/', (req, res) => {
    try {
        return res.json(feedback.listFeedback({ status: req.query.status, type: req.query.type, page: req.query.page, pageSize: req.query.pageSize }));
    } catch (error) {
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '读取反馈失败，请稍后重试' });
    }
});

// 截图只给管理员看：前端带凭证读取后转成本地地址显示
router.get('/images/:imageId', (req, res) => {
    const row = feedback.getImage(req.params.imageId);
    if (!row) return res.status(404).json({ error: '图片不存在' });
    res.set('Cache-Control', 'private, no-store');
    return res.type('webp').send(row.data);
});

router.put('/:id/status', (req, res) => {
    const status = req.body && req.body.status;
    if (!feedback.FEEDBACK_STATUSES.includes(status)) return res.status(400).json({ error: '状态无效' });
    try {
        const found = feedback.setFeedbackStatus({ id: req.params.id, status, adminId: req.user.id });
        if (!found) return res.status(404).json({ error: '反馈不存在' });
        return res.json({ success: true, status });
    } catch (error) {
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '更新反馈状态失败，请稍后重试' });
    }
});

router.delete('/:id', (req, res) => {
    try {
        const found = feedback.removeFeedback({ id: req.params.id, adminId: req.user.id });
        if (!found) return res.status(404).json({ error: '反馈不存在' });
        return res.json({ success: true });
    } catch (error) {
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '删除反馈失败，请稍后重试' });
    }
});

module.exports = router;
