const express = require("express");
const cors = require("cors");
const bodyParser = require("body-parser");
const fs = require("fs");
const https = require("https");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, '.env') });
const logger = require('./infrastructure/logger');
// 仓库公开，JWT 回退密钥人人可见：没配好 JWT_SECRET 就不启动（否则谁都能签任意住民、管理员的 token）
try {
    require('./modules/accounts/services/jwtSecret').assertJwtSecretConfigured();
} catch (error) {
    console.error(`[startup] ${error.message}`);
    process.exit(1);
}
const { requestLogger, notFoundHandler, errorHandler } = require('./http/middleware/requestLogger');

// Capture legacy console.* calls from every subsequently loaded module and make
// sure process-level crashes are persisted before Node exits.
logger.installConsoleBridge();
logger.installProcessHandlers();

const { db, init } = require("./infrastructure/database");
const { warnOnTransactionMisuse } = require('./infrastructure/sqlClient');
warnOnTransactionMisuse();

const placesRouter = require("./modules/places/routes/places");
const commentsRouter = require("./modules/community/routes/comments");
const usersRouter = require("./modules/accounts/routes/users");
const searchRouter = require('./modules/discovery/routes/search');
const adminUsersRouter = require("./modules/admin/routes/adminUsers");
const adminCommentsRouter = require("./modules/admin/routes/adminComments");
const adminGeneralUsersRouter = require("./modules/admin/routes/adminGeneralUsers");
const adminAuditRouter = require('./modules/admin/routes/adminAudit');
const adminQQWhitelistRouter = require('./modules/admin/routes/adminQQWhitelist');
const adminNoticesRouter = require('./modules/admin/routes/adminNotices');
const placeRequestsRouter = require("./modules/places/routes/placeRequests");
const dinnersRouter = require("./modules/community/routes/dinners");
const favoritesRouter = require("./modules/preferences/routes/favorites");
const preferencesRouter = require('./modules/preferences/routes/preferences');
const roomsRouter = require('./modules/rooms/routes/rooms');
const noticesRouter = require("./modules/community/routes/notices");
const categoriesRouter = require("./modules/places/routes/categories");
const alongRouteRouter = require("./modules/discovery/routes/alongRoute");
const { requireAuth, requireAuthWithCode } = require("./modules/accounts/middleware/auth");
const { startVectorRetryWorker } = require('./modules/preferences/services/placeVectorService');
const { startUserVectorWorker } = require('./modules/preferences/services/userPreferenceService');

const app = express();
// 在 HTTPS 反向代理后面运行：信任 X-Forwarded-*，req.secure / req.ip 取代理写的值。
// TRUST_PROXY 不设时保持旧行为（true：信任整条 X-Forwarded-For，取最左边，客户端能自己伪造）；
// 源站 Caddy 按 backend/doc/CDN_CACHE.md 覆盖写 X-Forwarded-For 以后改成 loopback，
// req.ip 才是可信的客户端地址（日志、AI 搜索与数据访问限流都用它，见 http/doc/README.md#数据访问限流）。
function trustProxySetting(value) {
    const text = String(value ?? '').trim();
    if (!text || text === 'true') return true;
    if (text === 'false') return false;
    if (/^\d+$/.test(text)) return Number(text);
    return text; // loopback、uniquelocal 或逗号分隔的地址 / 网段，交给 Express 解析
}
app.set('trust proxy', trustProxySetting(process.env.TRUST_PROXY));
// 数据访问限流的计数放在 Redis（不可用时自动退回进程内计数）
require('./http/middleware/rateLimit').useRedis(require('./infrastructure/redis'));
require('./modules/accounts/services/loginThrottle').useRedis(require('./infrastructure/redis'));
require('./modules/translation/services/translationStore').useRedis(require('./infrastructure/redis'));
app.disable('x-powered-by');

const HOST = process.env.HOST || "127.0.0.1";
const PORT = process.env.PORT || 7000;

// Must run before CORS/body parsing so rejected preflights, malformed JSON and
// aborted requests all receive the same request ID and access log coverage.
app.use(requestLogger);
// CORS preflights and failures also carry the room cache policy.
app.use('/api/rooms', (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
});

const STATIC_ALLOWED_ORIGINS = [
    "http://localhost:2053",
    "https://localhost:2053",
    "http://localhost:5173",
    "https://localhost:5173",
    "http://127.0.0.1:2053",
    "https://127.0.0.1:2053",
    "http://127.0.0.1:5173",
    "https://127.0.0.1:5173"
];
// Add common production origins to avoid CORS issues when frontend is served from a different host/port
STATIC_ALLOWED_ORIGINS.push(
    "https://dinnerparty.cc",
    "https://cn.dinnerparty.cc",
    "https://cn.dinnerparty.cc:8443",
    "https://dinnerparty.cc:8443"
);
// Capacitor 打包的 Android/iOS 应用默认 Origin：Android 为 https://localhost，
// iOS 为 capacitor://localhost。若改了 capacitor.config 的 hostname/scheme，
// 请通过 CORS_ALLOWED_ORIGINS 追加实际值（以真机请求头为准）。
STATIC_ALLOWED_ORIGINS.push(
    "capacitor://localhost",
    "https://localhost"
);
const EXTRA_ALLOWED_ORIGINS = (process.env.CORS_ALLOWED_ORIGINS || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

function isAllowedOrigin(origin) {
    if (!origin) return true;
    if (STATIC_ALLOWED_ORIGINS.includes(origin)) return true;
    if (EXTRA_ALLOWED_ORIGINS.includes(origin)) return true;
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
    if (/^https?:\/\/([a-z0-9-]+\.)*dinnerparty\.cc(:\d+)?$/i.test(origin)) return true;
    return false;
}

// 公共可缓存接口（公告、展会、高德 key、地区、地图标记快照）固定回 Access-Control-Allow-Origin: *，
// 不经过下面按 Origin 回头的 cors()，CDN 缓存的同一份响应网页和 App 都能用（http/middleware/publicCache.js）
const { publicCache, skipForPublic } = require('./http/middleware/publicCache');
app.use(publicCache());

app.use(skipForPublic(cors({
    origin: (origin, callback) => {
        // origin 为空时（例如某些本地请求或 curl），允许通过
        if (!origin) {
            return callback(null, true);
        }
        const allowed = isAllowedOrigin(origin);
        if (allowed) {
            return callback(null, true);
        }
        logger.warn('CORS origin rejected', {
            event: 'security.cors.rejected',
            origin
        });
        const error = new Error('请求来源不被允许');
        error.status = 403;
        error.code = 'CORS_NOT_ALLOWED';
        error.publicMessage = '请求来源不被允许';
        return callback(error);
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-ID', 'X-Poll-Token'],
    exposedHeaders: ['X-Request-ID'],
    credentials: true,
    maxAge: 3600
})));

const AMAP_JS_CODE = String(process.env.AMAP_JS_CODE || '').trim();

function appendQueryParam(rawPath, key, value) {
    const [pathname, query = ''] = String(rawPath || '').split('?');
    const params = new URLSearchParams(query);
    if (!params.has(key)) {
        params.set(key, value);
    }
    const nextQuery = params.toString();
    return nextQuery ? `${pathname}?${nextQuery}` : pathname;
}

function isAmapRestApiPath(urlPath) {
    const p = String(urlPath || '');
    return p.includes('/v3/') || p.includes('/v4/') || p.includes('/v5/');
}

function rewriteAmapPath(pathValue) {
    const stripped = String(pathValue || '').replace(/^\/_AMapService/, '');
    return appendQueryParam(stripped, 'jscode', AMAP_JS_CODE);
}

// Hop-by-hop headers must not be forwarded by a proxy (RFC 9110 §7.6.1).
const HOP_BY_HOP_HEADERS = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'
]);
const AMAP_PROXY_TIMEOUT_MS = 15000;
const amapAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });

function forwardableHeaders(headers) {
    const result = {};
    for (const [key, value] of Object.entries(headers || {})) {
        if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) result[key] = value;
    }
    return result;
}

function handleAmapProxyError(error, req, res) {
    logger.error('AMap proxy request failed', {
        event: 'proxy.amap.failed',
        method: req && req.method,
        path: req && req.url,
        error
    });
    if (!res || res.writableEnded) return;
    if (res.headersSent) return res.destroy();
    res.status(502).json({ error: '地图服务暂时不可用' });
}

// Streams map tiles and REST calls to AMap, injecting jscode so the security
// code never reaches the browser. PlaceSearch and other REST APIs (/v3/ etc.)
// live on restapi.amap.com; tiles and the core map on api.amap.com.
function amapProxy(req, res) {
    if (!AMAP_JS_CODE) {
        return res.status(503).json({ error: '地图服务未配置（AMAP_JS_CODE）' });
    }
    const host = isAmapRestApiPath(req.url) ? 'restapi.amap.com' : 'api.amap.com';
    const headers = forwardableHeaders(req.headers);
    headers.host = host;

    const upstreamReq = https.request({
        host,
        path: rewriteAmapPath(req.url),
        method: req.method,
        headers,
        agent: amapAgent,
        timeout: AMAP_PROXY_TIMEOUT_MS
    }, (upstreamRes) => {
        res.status(upstreamRes.statusCode || 502);
        res.set(forwardableHeaders(upstreamRes.headers));
        upstreamRes.on('error', (error) => handleAmapProxyError(error, req, res));
        upstreamRes.pipe(res);
    });

    upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('AMap upstream timed out')));
    upstreamReq.on('error', (error) => handleAmapProxyError(error, req, res));
    // Stop the upstream transfer when the client goes away mid-response.
    res.on('close', () => {
        if (!res.writableFinished) upstreamReq.destroy();
    });
    req.pipe(upstreamReq);
}

app.use('/_AMapService', require('./modules/maps/services/amapSearchBudget').createLegacySearchGuard(), amapProxy);

// 压缩之后所有路由的 JSON 响应（地图缩小时 /places/nearby 约 3 MB → 0.4 MB），地图代理是流式转发，不经过这里
app.use(require('./http/middleware/jsonCompression').jsonCompression());

app.use('/api/rooms', roomsRouter);
app.use('/internal/oss-moderation', require('./modules/media/routes/ossModerationCallback'));
app.use('/api/translations', require('./modules/translation/routes/translations').createTranslationRouter());
app.use('/api/journeys', express.json({ limit: '256kb' }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/comments', (error, req, res, next) => {
    if (req.method !== 'POST' || req.path !== '/' || ![400, 413, 415].includes(error.status)) return next(error);
    return res.status(error.status).json({ error: '评论请求格式无效或超出大小限制', code: 'COMMENT_INVALID' });
});

const CLIENT_AUTH_STAGES = new Set([
    'submitted',
    'response_received',
    'success_payload_valid',
    'success_callback_started',
    'success_callback_returned',
    'state_commit_started',
    'state_commit_finished',
    'request_timed_out',
    'request_failed'
]);
const clientAuthDiagnosticRate = new Map();

app.post('/diagnostics/client-auth', (req, res) => {
    const now = Date.now();
    const rateKey = req.ip || 'unknown';
    const current = clientAuthDiagnosticRate.get(rateKey);
    const rate = !current || now - current.startedAt >= 60000
        ? { startedAt: now, count: 1 }
        : { ...current, count: current.count + 1 };
    clientAuthDiagnosticRate.set(rateKey, rate);
    if (rate.count > 60) return res.status(204).end();

    const stage = String((req.body && req.body.stage) || req.query.stage || '').trim();
    if (CLIENT_AUTH_STAGES.has(stage)) {
        const fields = {
            event: 'auth.client.stage',
            stage,
            detail: String((req.body && req.body.detail) || req.query.detail || '').slice(0, 160),
            userAgent: String(req.get('User-Agent') || '').slice(0, 500)
        };
        if (stage === 'request_failed' || stage === 'request_timed_out') {
            logger.warn('Client authentication failed', fields);
        } else {
            // Successful client-side milestones are useful for deep debugging,
            // but too redundant for the default production info level.
            logger.debug('Client authentication stage', fields);
        }
    }
    return res.status(204).end();
});

// Serve static files for uploaded images. Filenames are unique and never rewritten,
// so they can be cached forever. With IMAGE_STORAGE=oss, files that are no longer
// on local disk redirect to the same name on OSS (old App builds, shared links).
const imageStorage = require('./modules/media/services/imageStorage');
imageStorage.validateQuarantinePrefix();
const imageStorageErrors = imageStorage.configErrors();
if (imageStorageErrors.length) {
    logger.error('Image storage misconfigured; uploads will fail', { errors: imageStorageErrors });
}
app.use('/uploads', (req, res, next) => {
    if (imageStorage.isOssEnabled()) {
        const key = imageStorage.objectKeyForUrl(`/uploads${req.path}`);
        if (require('./modules/media/services/imageReferences').isRemovedObject(key)) {
            return res.set('Cache-Control', 'no-store').status(404).end();
        }
    }
    return next();
}, express.static(imageStorage.LOCAL_UPLOAD_DIR, {
    maxAge: '365d', immutable: true,
    setHeaders(res, file) {
        if (path.relative(imageStorage.LOCAL_UPLOAD_DIR, file).split(path.sep)[0] === 'dinners') {
            res.setHeader('Cache-Control', 'no-store');
        }
    }
}));
app.get('/uploads/*', (req, res, next) => {
    const target = imageStorage.legacyRedirectUrl(req.params[0]);
    if (!target) return next();
    res.set('Cache-Control', 'public, max-age=86400');
    res.redirect(302, target);
});
app.use('/upload', requireAuth, require('./modules/media/routes/upload'));

// mount admin routers under /admin
app.use("/admin/users", requireAuth, adminUsersRouter);
app.use("/admin/comments", requireAuthWithCode, adminCommentsRouter);
app.use('/admin/rooms', requireAuthWithCode, require('./modules/rooms/routes/adminRooms'));
app.use("/admin/general-users", requireAuth, adminGeneralUsersRouter);
app.use("/admin/audit", requireAuth, adminAuditRouter);
app.use("/admin/qq-whitelist", requireAuth, adminQQWhitelistRouter);
app.use("/admin/qq-bot", requireAuth, require('./modules/admin/routes/adminQQBot'));
app.use("/admin/notices", requireAuth, adminNoticesRouter);
app.use("/api/admin/notices", requireAuth, adminNoticesRouter);
app.use(["/admin/exhibitions", "/api/admin/exhibitions"], requireAuth, require('./modules/admin/routes/adminExhibitions'));
app.use("/admin/skin-codes", requireAuth, require('./modules/admin/routes/adminSkinCodes'));
app.use("/admin/feedback", requireAuth, require('./modules/admin/routes/adminFeedback'));
app.use('/admin/image-moderation', require('./modules/admin/routes/adminImageModeration'));
app.use("/admin/taste-axes", requireAuth, require('./modules/admin/routes/adminTasteAxes'));
app.use('/admin', require('./modules/admin/routes/adminTags'));


init();
const stopRoomScheduler = require('./modules/rooms/services/roomScheduler').startRoomScheduler(db._raw);
require('./modules/rooms/services/roomTextCheck').resumeTextChecks(db._raw);
const stopRatingReputationWorker = require('./modules/ratings/services/ratingReputation').startRatingReputationWorker();
// 启动时即建立 Redis 连接（会话存储惰性加载 redis 客户端，这里提前初始化，避免首批请求走 JWT 降级）
require('./modules/accounts/services/sessions').getDefaultSessionStore();
startVectorRetryWorker();
// 新增地点初筛：上次进程退出时还没查完的地点重新排队（modules/places/doc/placeModeration.md）
require('./modules/places/services/placeModeration').resumeModeration();
require('./modules/community/services/residentComments').resumeCommentModeration();
// 地点的省 / 市 / 区（地区筛选）：后台用高德逆地理编码补齐（modules/places/services/placeRegions.js）
const stopPlaceRegionWorker = require('./modules/places/services/placeRegions').startPlaceRegionWorker();
const stopPlaceChainWorker = require('./modules/places/services/placeChainTags').startPlaceChainWorker();
const stopSearchProfileWorker = require('./modules/discovery/services/searchProfiles').startSearchProfileWorker();
// 菜单照片抽菜名，写成隐藏搜索词（modules/discovery/doc/README.md）；MENU_TERM_WORKER=false 关闭
const stopMenuTermWorker = require('./modules/discovery/services/menuSearchTerms').startMenuTermWorker();
const stopUserVectorWorker = startUserVectorWorker();
const stopRatingEvidenceWorker=require('./modules/ratings/services/ratingEvidence').startEvidenceWorker();
const stopRatingTextWorker=require('./modules/ratings/services/ratingTextEvidence').startTextEvidenceWorker();
const stopRatingBundleWorker=require('./modules/ratings/services/ratingResearchBundles').startBundleWorker();
const stopJourneyWorker = require('./modules/journeys/services/journeyAI').startJourneyWorker();
// 住民主页六类餐饮偏好：规则分不了类的店铺交给模型后台补分类（modules/preferences/doc/TASTE_AXES.md）
const stopTasteClassificationWorker = require('./modules/preferences/services/tasteAxes').startTasteClassificationWorker();
const stopModelProfileWorker = require('./modules/ratings/services/modelProfiles').startModelProfileWorker(require('./modules/ratings/services/ratingEstimateAdapter').configuration);
// QQ Bot (NapCat/OneBot). Disabled unless QQ_BOT_ENABLED=true; connection problems never block the website.
const qqBot = require('./modules/qqbot/runtime/index').startQQBot();
const officialQQBot = require('./modules/qqbot/official').startOfficialBot();

app.use('/api', searchRouter);
app.use('/api/along-route', alongRouteRouter);
app.use('/api/amap', require('./modules/maps/routes/amap'));
app.use('/api/app', require('./modules/appRelease/routes/appRelease'));
// 地图标记分层瓦片，挂在 /places 之前（modules/places/routes/placeTiles.js）
app.use("/places/tiles", require("./modules/places/routes/placeTiles"));
app.use("/places", placesRouter);
app.use("/p", require("./modules/places/routes/placeShare"));
app.use("/comments", commentsRouter);
app.use("/users", usersRouter);
app.use("/notices", noticesRouter);
app.use("/api/notices", noticesRouter);
app.use(["/exhibitions", "/api/exhibitions"], require('./modules/community/routes/exhibitions'));
app.use("/categories", categoriesRouter);
app.use("/api/categories", categoriesRouter);
app.use("/place-requests", placeRequestsRouter);
app.use("/api/place-requests", placeRequestsRouter); // 兼容前端或旧接口可能带 /api 前缀
app.use("/dinners", dinnersRouter);
app.use("/api/dinners", dinnersRouter);
app.use("/api/favorites", favoritesRouter);
app.use('/api/preferences', preferencesRouter);
app.use('/api/ratings', require('./modules/ratings/routes/placeRatings'));
app.use('/api/visits', require('./modules/places/routes/placeVisits'));
app.use('/api/skins', require('./modules/skins/routes/skins'));
app.use('/api/feedback', require('./modules/feedback/routes/feedback'));
app.use('/api/journeys', require('./modules/journeys/routes/journeys'));
app.use('/internal/journey-algorithms/places', require('./modules/journeys/routes/algorithmPlaces'));
app.use('/internal/rating-evidence/bundles',require('./modules/ratings/routes/researchBundles'));
app.use('/api/public/journeys', require('./modules/journeys/routes/publicJourneys'));
app.use('/api/community', require('./modules/community/routes/community'));
// 场馆：denpawave 推送（服务间）、跳转解析（公开只读）、管理员待办（pending）
app.use('/internal/venues', require('./modules/venues/routes/internal'));
app.use('/venues', require('./modules/venues/routes/public'));
app.use(['/admin/venues', '/api/admin/venues'], requireAuth, require('./modules/venues/routes/admin'));

app.get("/", (req, res) => res.json({ ok: true, msg: "yUYUko Food Map Backend" }));

app.use(notFoundHandler);
app.use(errorHandler);

// HTTP only (reverse proxy handles HTTPS termination)
const server = app.listen(PORT, HOST, () => {
    logger.notice('Backend server started', {
        event: 'server.started',
        host: HOST,
        port: Number(PORT),
        nodeVersion: process.version,
        logLevel: logger.config.level,
        consoleLogLevel: logger.config.consoleLevel,
        logDirectory: logger.config.directory
    });
});

server.on('error', (error) => {
    logger.fatal('Backend server error', { event: 'server.error', error });
    const forceExit = setTimeout(() => process.exit(1), 1000);
    logger.flush().finally(() => {
        clearTimeout(forceExit);
        process.exit(1);
    });
});

let shutdownStarted = false;
function gracefulShutdown(signal) {
    if (shutdownStarted) return;
    shutdownStarted = true;
    stopRoomScheduler();
    stopRatingReputationWorker();
    stopUserVectorWorker();
    stopRatingEvidenceWorker();stopRatingTextWorker();stopRatingBundleWorker();
    stopJourneyWorker();
    stopTasteClassificationWorker();
    stopModelProfileWorker();
    stopPlaceRegionWorker();
    stopPlaceChainWorker();
    stopSearchProfileWorker();
    stopMenuTermWorker();
    if (qqBot) qqBot.stop();
    if (officialQQBot) officialQQBot.stop();
    logger.notice('Backend shutdown started', { event: 'server.shutdown', signal });
    const forceExit = setTimeout(() => process.exit(1), 5000);
    server.close(async (error) => {
        if (error) logger.error('Backend shutdown failed', { event: 'server.shutdown_failed', error });
        else logger.notice('Backend server stopped', { event: 'server.stopped', signal });
        await logger.flush();
        clearTimeout(forceExit);
        process.exit(error ? 1 : 0);
    });
}

process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.once('SIGINT', () => gracefulShutdown('SIGINT'));
