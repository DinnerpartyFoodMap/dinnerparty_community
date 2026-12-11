const express = require("express");
const router = express.Router();
const { db } = require("../../../infrastructure/database");
const { requireAuth, requireAuthWithCode, attachViewer } = require("../../accounts/middleware/auth");
const { hasPermission } = require("../../admin/services/adminPermissions");
const { insertAdminAction } = require("../../admin/services/adminAudit");
const { markdownToPlainText } = require("../../places/services/markdownText");
const {
    DINNER_NOT_FOUND, listDinners, findAccessibleDinner, dinnerDetail, setParticipation, saveProposal,
    addProposalComment, deleteProposalComment, setSchedule, setDinnerPlace, startDinner
} = require("../services/dinnerEvents");
const { deleteDinnerWithImages } = require('../services/dinnerMemories');
const { removeManagedImages } = require('../../media/services/imageStorage');
const { normalizeQqGroup, normalizeQqGroupLink, QQ_GROUP_REQUIRED } = require("../services/qqGroup");

const TITLE_MAX = 120;
const DESCRIPTION_MAX = 1200;
const PLACE_MAX = 120;

function sanitizeText(input, { required = false, max = 200, field = "字段" } = {}) {
    if (input == null || input === "") {
        if (required) return { error: `${field}不能为空` };
        return { value: "" };
    }
    if (typeof input !== "string") return { error: `${field}必须是字符串` };
    const value = input.trim();
    if (required && !value) return { error: `${field}不能为空` };
    if (value.length > max) return { error: `${field}不能超过 ${max} 个字符` };
    return { value };
}

function normalizeStartTime(raw, { future = false } = {}) {
    if (raw == null || raw === "") return { value: null };
    const date = typeof raw === "string" && /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/.exec(raw);
    if (!date || new Date(`${date[1]}T00:00Z`).toJSON()?.slice(0, 10) !== date[1] || raw.slice(11, 13) === "24") {
        return { error: "开始时间格式无效" };
    }
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
        return { error: "开始时间格式无效" };
    }
    if (future && parsed.getTime() <= Date.now()) return { error: "开始时间必须晚于现在" };
    return { value: parsed.toISOString() };
}

function normalizeMaxParticipants(raw) {
    if (raw == null || raw === "") return { value: null };
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 2 || n > 1000) {
        return { error: "人数上限应为 2-1000 的整数" };
    }
    return { value: n };
}

function htmlEscape(text) {
    return String(text || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/\"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function buildFrontendDinnerUrl(req, id) {
    const dinnerHashPath = `/#/dinners/${id}`;
    const configured = process.env.FRONTEND_BASE_URL;
    if (configured) {
        return `${String(configured).replace(/\/+$/, "")}${dinnerHashPath}`;
    }

    const protocol = req.protocol || "http";
    const host = req.get("host") || "localhost:2053";
    if (/^(localhost|127\.0\.0\.1):2053$/i.test(host)) {
        return `${protocol}://${host.replace(/:2053$/i, ":5173")}${dinnerHashPath}`;
    }
    if (/:2053$/i.test(host)) {
        return `${protocol}://${host.replace(/:2053$/i, ":8443")}${dinnerHashPath}`;
    }

    return `${protocol}://${host}${dinnerHashPath}`;
}

// 同源部署时反向代理会剥掉路径前缀（如 /backend），由代理通过 X-Forwarded-Prefix 告知
function buildBackendPublicBase(req) {
    const rawPrefix = String(req.get("x-forwarded-prefix") || "").trim();
    const prefix = /^\/[A-Za-z0-9._~\/-]*$/.test(rawPrefix) ? rawPrefix.replace(/\/+$/, "") : "";
    return `${req.protocol}://${req.get("host")}${prefix}`;
}

function buildShareDescription(row) {
    const start = row && row.start_time ? new Date(row.start_time) : null;
    const timeText = start && !Number.isNaN(start.getTime()) ? start.toLocaleString("zh-CN", { hour12: false }) : "时间待定";
    const placeText = row && row.place_name ? row.place_name : "地点待定";
    const maxText = row && row.max_participants ? `，最多 ${row.max_participants} 人` : "";
    return `${timeText} · ${placeText}${maxText}`;
}

function buildOgImageSvg(row) {
    const title = htmlEscape((row && row.title) || "发起聚餐");
    const desc = htmlEscape(buildShareDescription(row));
    const creator = htmlEscape((row && row.creator_name) || "匿名用户");
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#102a43" />
      <stop offset="100%" stop-color="#243b53" />
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)" rx="36" ry="36" />
  <rect x="60" y="72" width="1080" height="486" rx="28" ry="28" fill="rgba(255,255,255,0.08)" stroke="rgba(255,255,255,0.24)" />
  <text x="120" y="190" fill="#eaf4ff" font-size="46" font-weight="700" font-family="'Microsoft YaHei','PingFang SC',sans-serif">东方饭联地图 · 聚餐活动</text>
  <text x="120" y="288" fill="#ffffff" font-size="64" font-weight="700" font-family="'Microsoft YaHei','PingFang SC',sans-serif">${title}</text>
  <text x="120" y="372" fill="#d6e8ff" font-size="38" font-family="'Microsoft YaHei','PingFang SC',sans-serif">${desc}</text>
  <text x="120" y="460" fill="#bcd7ff" font-size="30" font-family="'Microsoft YaHei','PingFang SC',sans-serif">发起人：${creator}</text>
</svg>`;
}

function dinnerKeys(req) {
    return [req.query.key, req.body?.key];
}

function dinnerNotFound(res, codedErrors = false) {
    res.set('Cache-Control', 'private, no-store');
    return res.status(404).json({ error: DINNER_NOT_FOUND, ...(codedErrors && { code: 'DINNER_NOT_FOUND' }) });
}

function requireDinnerAuth(req, res, next, { allowModerator = true, codedErrors = false } = {}) {
    res.set('Cache-Control', 'private, no-store');
    return requireAuth(req, res, next, codedErrors, user => {
        const row = findAccessibleDinner(db._raw, req.params.id, user, { keys: dinnerKeys(req), allowModerator });
        if (!row) return { status: 404, code: 'DINNER_NOT_FOUND', publicMessage: DINNER_NOT_FOUND };
        req.dinner = row;
    }, { checkAnonymousAccess: true }).catch(next);
}

router.use(require('./dinnerMemories'));

router.get("/", attachViewer, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120).toLowerCase() : '';
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) return res.status(400).json({ error: '列表偏移无效' });
    return res.json(listDinners(db._raw, {
        query, offset, includeEnded: req.query.include_ended === '1', userId: req.viewer?.id
    }));
});

router.get("/:id", attachViewer, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const detail = dinnerDetail(db._raw, req.params.id, req.viewer, dinnerKeys(req));
    if (!detail) return dinnerNotFound(res, true);
    return res.json(detail);
});

router.post("/", requireAuthWithCode, (req, res) => {
    const invalid = error => res.status(400).json({ code: 'DINNER_INVALID', error });
    const {
        title, description, place_name, place_id, start_time, max_participants,
        accept_proposals = true, visibility = 'public', qq_group, qq_group_link
    } = req.body || {};
    if (typeof accept_proposals !== 'boolean') return invalid('接受提案必须是布尔值');
    if (visibility !== 'public' && visibility !== 'private') return invalid('可见范围无效');

    const t = sanitizeText(title, { required: true, max: TITLE_MAX, field: "标题" });
    if (t.error) return invalid(t.error);

    const d = sanitizeText(description, { required: false, max: DESCRIPTION_MAX, field: "活动说明" });
    if (d.error) return invalid(d.error);

    const p = sanitizeText(place_name, { max: PLACE_MAX, field: "聚餐地点" });
    if (p.error) return invalid(p.error);

    const s = normalizeStartTime(start_time, { future: true });
    if (s.error) return res.status(400).json({ code: 'DINNER_START_TIME_INVALID', error: s.error });

    const m = normalizeMaxParticipants(max_participants);
    if (m.error) return invalid(m.error);

    const group = normalizeQqGroup(qq_group);
    const groupLink = normalizeQqGroupLink(qq_group_link);
    if (group.error || groupLink.error) return invalid(group.error || groupLink.error);
    if (groupLink.value && !group.value) return invalid(QQ_GROUP_REQUIRED);

    const detail = startDinner(db._raw, {
        title: t.value, description: d.value, placeName: p.value || null, placeId: place_id,
        startTime: s.value, maxParticipants: m.value, creatorId: req.user.id, acceptProposals: Number(accept_proposals),
        visibility, qqGroup: group.value, qqGroupLink: groupLink.value
    });
    res.set('Cache-Control', 'private, no-store');
    return res.status(201).json(detail);
});

function sendChange(res, result, status = 200) {
    if (result.error) {
        return res.status(result.status).json({ error: result.error, ...(result.code && { code: result.code }) });
    }
    return res.status(status).json(result.detail);
}

router.put('/:id/participants/me',
    (req, res, next) => requireDinnerAuth(req, res, next, { allowModerator: false }),
    (req, res) => sendChange(res, setParticipation(db._raw, req.params.id, req.user, dinnerKeys(req), true)));
router.delete('/:id/participants/me', requireDinnerAuth, (req, res) =>
    sendChange(res, setParticipation(db._raw, req.params.id, req.user, dinnerKeys(req), false)));

router.put('/:id/proposals/me', requireDinnerAuth, (req, res) => {
    const { places, times, place_refs } = req.body || {};
    if (place_refs !== undefined && (!Array.isArray(place_refs) || place_refs.length > 3 || place_refs.some(ref =>
        !ref || !Number.isSafeInteger(ref.id) || ref.id <= 0 || typeof ref.name !== 'string'
        || (ref.index !== undefined && (!Number.isInteger(ref.index) || ref.index < 0 || ref.index > 2))))) {
        return res.status(400).json({ error: '提案地点标记无效' });
    }
    if (!Array.isArray(places) || places.length > 3 || !Array.isArray(times) || times.length > 1) {
        return res.status(400).json({ error: '每人最多推荐三个地点和一个时间' });
    }
    const normalizedPlaces = places.map(place => sanitizeText(place, { required: true, max: PLACE_MAX, field: '候选地点' }));
    const normalizedTimes = times.map(time => normalizeStartTime(time, { future: true }));
    const invalid = [...normalizedPlaces, ...normalizedTimes].find(entry => entry.error || !entry.value);
    if (invalid) return res.status(400).json({ error: invalid.error || '候选时间不能为空' });
    return sendChange(res, saveProposal(db._raw, req.params.id, req.user, dinnerKeys(req), {
        places: normalizedPlaces.map(entry => entry.value),
        times: [...new Set(normalizedTimes.map(entry => entry.value))],
        placeRefs: place_refs?.filter(ref => (ref.index === undefined ? normalizedPlaces.some(place => place.value === ref.name) : normalizedPlaces[ref.index]?.value === ref.name)
            && db._raw.prepare("SELECT 1 FROM Place WHERE id = ? AND name = ? AND moderation_status = 'visible'").get(ref.id, ref.name))
    }));
});

router.post('/:id/proposals/:userId/comments', requireDinnerAuth, (req, res) =>
    sendChange(res, addProposalComment(db._raw, req.params.id, req.user, dinnerKeys(req),
        req.params.userId, req.body?.content), 201));

router.delete('/:id/comments/:commentId', requireDinnerAuth, (req, res) =>
    sendChange(res, deleteProposalComment(db._raw, req.params.id, req.user, dinnerKeys(req),
        req.params.commentId, insertAdminAction)));

router.patch('/:id/schedule', (req, res, next) => requireDinnerAuth(req, res, next, { codedErrors: true }), (req, res) => {
    const invalid = error => res.status(400).json({ code: 'DINNER_SCHEDULE_INVALID', error });
    const { place_name, place_id, start_time, accept_proposals, visibility, qq_group, qq_group_link, contact_info } = req.body || {};
    if (accept_proposals !== undefined && typeof accept_proposals !== 'boolean') {
        return invalid('接受提案必须是布尔值');
    }
    if ([place_name, place_id, start_time, accept_proposals, visibility, qq_group, qq_group_link, contact_info].every(value => value === undefined)) {
        return invalid('请填写时间、地点、接受提案设置、可见范围或联系方式');
    }
    if (visibility === 'private') return invalid('公开聚餐不能改为私密');
    if (visibility !== undefined && visibility !== 'public') return invalid('可见范围无效');
    if (contact_info !== undefined && contact_info !== '') return invalid('旧联系方式只能清空');
    const place = sanitizeText(place_name, { max: PLACE_MAX, field: '聚餐地点' });
    const time = normalizeStartTime(start_time, { future: true });
    if (place.error) return invalid(place.error);
    if (time.error) return res.status(400).json({ code: 'DINNER_START_TIME_INVALID', error: time.error });
    const group = normalizeQqGroup(qq_group);
    const groupLink = normalizeQqGroupLink(qq_group_link);
    if (group.error || groupLink.error) return invalid(group.error || groupLink.error);
    return sendChange(res, setSchedule(db._raw, req.params.id, req.user, dinnerKeys(req), {
        place: place_name === undefined ? undefined : place.value || null,
        placeId: place_id,
        time: time.value === null && start_time === undefined ? undefined : time.value,
        acceptProposals: accept_proposals,
        visibility,
        qqGroup: qq_group === undefined ? undefined : group.value,
        qqGroupLink: qq_group_link === undefined ? undefined : groupLink.value,
        clearContact: contact_info === ''
    }));
});

router.patch('/:id/place', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    return requireAuthWithCode(req, res, next);
}, (req, res) => {
    const { place_name, place_id } = req.body || {};
    const place = sanitizeText(place_name, { max: PLACE_MAX, field: '聚餐地点' });
    if (place.error) return res.status(400).json({ code: 'DINNER_PLACE_INVALID', error: place.error });
    try {
        return sendChange(res, setDinnerPlace(db._raw, req.params.id, req.user, {
            place: place_name === undefined ? undefined : place.value || null, placeId: place_id
        }));
    } catch (error) {
        res.locals.unhandledError = error;
        return res.status(500).json({ code: 'DINNER_REQUEST_FAILED', error: '聚餐地点更新失败，请稍后重试' });
    }
});

router.delete("/:id", requireDinnerAuth, async (req, res) => {
    const row = req.dinner;
    const isCreator = row.creator_id === req.user.id;
    // 删别人的饭局按内容管理处理：走权限表（manage_comments），并记审计
    const asModerator = !isCreator && hasPermission(req.user, "manage_comments");
    if (!isCreator && !asModerator) {
        return res.status(403).json({ error: "仅活动发起人或管理员可删除该聚餐" });
    }

    try {
        await removeManagedImages(deleteDinnerWithImages(row, req.user, asModerator));
        return res.json({ success: true, id: row.id });
    } catch (error) {
        res.locals.unhandledError = error;
        return res.status(500).json({ code: 'DINNER_REQUEST_FAILED', error: '聚餐删除失败，请稍后重试' });
    }
});

function setPrivateShareHeaders(res) {
    res.set({
        'Cache-Control': 'private, no-store',
        'X-Robots-Tag': 'noindex, nofollow',
        'Referrer-Policy': 'no-referrer'
    });
}

router.get("/:id/og-image", (req, res) => {
    const row = findAccessibleDinner(db._raw, req.params.id, null, { keys: [req.query.key] });
    if (!row) return dinnerNotFound(res);
    if (row.visibility === 'private') setPrivateShareHeaders(res);
    else res.set("Cache-Control", "public, max-age=300");
    res.set("Content-Type", "image/svg+xml; charset=utf-8");
    return res.send(buildOgImageSvg(row));
});

router.get("/:id/share", (req, res) => {
    const row = findAccessibleDinner(db._raw, req.params.id, null, { keys: [req.query.key] });
    if (!row) return dinnerNotFound(res);
    const isPrivate = row.visibility === 'private';
    if (isPrivate) setPrivateShareHeaders(res);

    const title = `${row.title} | 聚餐活动`;
    const description = buildShareDescription(row);
    const detail = markdownToPlainText(row.description);
    const backendBase = buildBackendPublicBase(req);
    const keyQuery = isPrivate ? `?key=${encodeURIComponent(row.share_key)}` : '';
    const sharePath = isPrivate ? `${req.baseUrl}/${row.id}/share${keyQuery}` : req.originalUrl;
    const shareUrl = `${backendBase}${sharePath}`;
    const imageUrl = `${backendBase}/dinners/${row.id}/og-image${keyQuery}`;
    const frontendUrl = `${buildFrontendDinnerUrl(req, row.id)}${keyQuery}`;

    const safeTitle = htmlEscape(title);
    const safeSummary = htmlEscape(description);
    const safeDescription = htmlEscape(detail ? `${description} · ${detail.replace(/\s+/g, ' ')}` : description);
    const safeCreator = htmlEscape(row.creator_name || "匿名用户");
    const safeDetail = htmlEscape(detail || "暂无活动说明");
    const privateMeta = isPrivate ? `
  <meta name="robots" content="noindex,nofollow">
  <meta name="referrer" content="no-referrer">` : '';

    res.set("Content-Type", "text/html; charset=utf-8");
    return res.send(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />${privateMeta}
  <title>${safeTitle}</title>
  <meta name="description" content="${safeDescription}" />

  <meta property="og:type" content="article" />
  <meta property="og:site_name" content="东方饭联地图" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDescription}" />
  <meta property="og:url" content="${htmlEscape(shareUrl)}" />
  <meta property="og:image" content="${htmlEscape(imageUrl)}" />

  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${safeTitle}" />
  <meta name="twitter:description" content="${safeDescription}" />
  <meta name="twitter:image" content="${htmlEscape(imageUrl)}" />

  <style>
    body { margin:0; font-family: "Microsoft YaHei", "PingFang SC", sans-serif; background:#f4f7fb; color:#102a43; }
    .wrap { max-width: 760px; margin: 40px auto; padding: 24px; }
    .card { background:white; border-radius:16px; padding:24px; box-shadow:0 8px 40px rgba(16,42,67,0.12); }
    h1 { margin: 0 0 12px; font-size: 32px; }
    p { margin: 8px 0; line-height: 1.6; }
    .meta { color:#486581; }
    .btn { display:inline-block; margin-top:16px; background:#0f609b; color:white; text-decoration:none; padding:10px 16px; border-radius:10px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>${htmlEscape(row.title)}</h1>
      <p class="meta">${safeSummary}</p>
      <p>发起人：${safeCreator}</p>
      <p>${safeDetail}</p>
      <a class="btn" href="${htmlEscape(frontendUrl)}">打开聚餐详情页</a>
    </div>
  </div>
</body>
</html>`);
});

module.exports = router;
