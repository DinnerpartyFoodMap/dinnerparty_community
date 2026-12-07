const { client } = require('../../../infrastructure/database');
const logger = require('../../../infrastructure/logger');
const { insertAudit } = require('../stores/adminAuditStore');

function auditTrace(overrides = {}) {
    const context = logger.getContext();
    return {
        ip: overrides.ip || context.ip || null,
        requestId: overrides.requestId || overrides.request_id || context.requestId || null
    };
}

function recordAdminAction(tx, adminId, action, targetUserId = null, details = null, traceOverrides = {}) {
    const { ip, requestId } = auditTrace(traceOverrides);
    insertAudit(tx, {
        adminId: adminId == null ? null : String(adminId),
        action: action || null,
        targetUserId: targetUserId == null ? null : String(targetUserId),
        details: details || null,
        ip,
        requestId
    });
}

/** 给还在用 db._raw.transaction 的模块；client.write 里要用 recordAdminAction 并传 tx。 */
function insertAdminAction(adminId, action, targetUserId, details, traceOverrides) {
    recordAdminAction(client, adminId, action, targetUserId, details, traceOverrides);
}

module.exports = {
    insertAdminAction,
    recordAdminAction
};
