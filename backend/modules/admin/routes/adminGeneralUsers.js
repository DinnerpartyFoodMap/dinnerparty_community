const express = require("express");
const router = express.Router();
const { db, client } = require("../../../infrastructure/database");
const requireAdmin = require("../middleware/adminAuth");
const { recordAdminAction } = require('../services/adminAudit');
const { avatarColumns, withAvatarFields, cleanupAvatarImage } = require('../../accounts/services/userAvatar');
const { deletionTarget, deleteAccount } = require('../../accounts/stores/accountDeletionStore');
const { userDinnerPhotoUrls } = require('../../community/stores/dinnerAlbumStore');
const { removeManagedImages } = require('../../media/services/imageStorage');

function deleteGeneralUser(tx, id, actingAdminId) {
    const row = deletionTarget(tx, id);
    if (!row) return { status: 'missing' };
    if (row.admin_level) return { status: 'admin' };
    const photoUrls = userDinnerPhotoUrls(tx, id);
    deleteAccount(tx, id);
    recordAdminAction(tx, actingAdminId, 'delete-user', id, JSON.stringify({ source: 'general-users' }));
    return { status: 'deleted', avatarUrl: row.avatar_url, photoUrls };
}

// 列出所有普通用户（需 manage_users_general 权限）
router.get("/", requireAdmin("manage_users_general"), (req, res) => {
    db.all(`SELECT id, username, avatar, qq, is_banned, ban_reason, ban_expires, ${avatarColumns()}
        FROM User WHERE admin_level IS NULL OR admin_level = '' ORDER BY id DESC`, [], (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows.map(withAvatarFields));
    });
});

// 删除普通用户（需 manage_users_general 权限）
router.delete("/:id", requireAdmin("manage_users_general"), async (req, res) => {
    const id = req.params.id;
    try {
        const result = client.write(tx => deleteGeneralUser(tx, id, req.user?.id));
        if (result.status === 'missing') return res.status(404).json({ error: '用户不存在' });
        if (result.status === 'admin') return res.status(403).json({ error: '不能删除管理员账号' });
        await Promise.all([cleanupAvatarImage(result.avatarUrl, id), removeManagedImages(result.photoUrls)]);
        return res.json({ success: true });
    } catch (error) {
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '用户删除失败，请稍后重试' });
    }
});

module.exports = router;
