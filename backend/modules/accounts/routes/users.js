const path = require("path");
const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const sharp = require("sharp");
const { db, client } = require("../../../infrastructure/database");
const { requireAuth, attachViewer, sessionStore } = require("../middleware/auth");
const { newSessionId } = require('../services/sessions');
const verification = require('../services/qqVerification');
const phoneVerification = require('../services/phoneVerification');
const { getSmsClient } = require('../../../infrastructure/aliyunSms');
const { getQQBot } = require('../../qqbot/runtime/index');
const botConfig = require('../../qqbot/runtime/config');
const { sendPrivateText } = require('../../qqbot/runtime/directMessage');
const { normalizeQQ } = require('../../qqbot/runtime/qqIdentity');
const qqBindings = require('../../qqbot/official/bindings');
const officialConfig = require('../../qqbot/official/config');
const { normalizeLocation, saveUserLocation, setUserLocationRegion } = require('../services/userLocation');
const { reverseGeocodeRegion } = require('../../maps/services/amapRegeo');
const { getUserProfile, saveProfileWidgets, rejectedPlaceCount, attentionPlaceCount } = require('../services/userProfile');
const { avatarColumns, withAvatarFields, cleanupAvatarImage } = require('../services/userAvatar');
const { requireWritableUser } = require('../services/userAccess');
const { saveAvatarImage, objectKeyForUrl, removeManagedImages } = require('../../media/services/imageStorage');
const { userDinnerPhotoUrls } = require('../../community/stores/dinnerAlbumStore');
const { deleteAccount } = require('../stores/accountDeletionStore');
const { recordImageUpload } = require('../../media/services/imageUploads');
const { isRemovedObject } = require('../../media/services/imageReferences');
const { hasPermission } = require('../../admin/services/adminPermissions');
const { getFavoriteCollection } = require('../../preferences/services/favoriteCollection');
const { setSelfLevel, userTasteAxes } = require('../../preferences/services/tasteAxes');
const { viewerRelation, setBlocked, setFollowing } = require('../services/userRelations');
const { canReadRoom, isPaused } = require('../../rooms/services/roomAccess');
const { cancelFutureMeets } = require('../../rooms/services/roomMeets');
const { CREATOR_PLACES_LIMIT, listCreatorPlaces } = require('../../places/services/creatorPlaces');
const logger = require('../../../infrastructure/logger');
const { rateLimit, ipPrefix } = require('../../../http/middleware/rateLimit');
const loginThrottle = require('../services/loginThrottle');
const { JWT_SECRET } = require('../services/jwtSecret');
const { USERNAME_MAX_LENGTH, canonicalName, normalizeName, nameProblemMessage, findUsernameConflict } = require('../services/nameRules');
const { checkNameContent, takeUsernameCheckRequest } = require('../services/nameModeration');
const { registerGroup } = require('../services/registerGroup');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const JWT_EXPIRES_IN = 60 * 60 * 24 * 7; // 7天（秒）
const USER_FIELDS = `id, username, admin_level, ${avatarColumns()}`;

// 密码加密
function hashPassword(password) {
    return crypto.createHash("sha256").update(password).digest("hex");
}

/**
 * 签发带会话标识（sid）的 token，并在 Redis 中登记该设备会话。
 * 必须先完成会话写入再把 token 返回客户端，否则登录后的并发请求可能在
 * 会话写入前到达并收到 401。Redis 写入失败时与迁移前一致：记录日志后
 * 仍返回 token（Redis 不可用期间按 JWT 降级校验）。
 */
async function issueSessionToken(user, req, source, { sid, client } = {}) {
    const sessionId = sid || newSessionId();
    const token = jwt.sign({ id: user.id, username: user.username, sid: sessionId }, JWT_SECRET, { algorithm: 'HS256', expiresIn: JWT_EXPIRES_IN });
    let sessionStored = true;
    try {
        await sessionStore().createSession(user.id, {
            sid: sessionId,
            client: client || (req.body && req.body.client),
            userAgent: req.get('User-Agent')
        });
    } catch (error) {
        sessionStored = false;
        logger.error('Failed to persist Redis session', {
            event: 'auth.session.persist_failed',
            source,
            userId: user.id,
            error
        });
    }
    return { token, sessionStored, sid: sessionId };
}

/** 读取当前会话的客户端信息，用于轮换 token 时沿用。 */
async function currentClientInfo(req) {
    if (!req.sessionId) return null;
    try {
        const record = await sessionStore().getSession(req.user.id, req.sessionId);
        return record ? { platform: record.platform, app_version: record.app_version } : null;
    } catch (e) {
        return null;
    }
}

function logAuthRejected(req, action, reason, username, source) {
    logger.warn(`${action} rejected`, {
        event: `auth.${action}.rejected`,
        reason,
        source,
        username: typeof username === 'string' ? username.trim().slice(0, 64) : undefined,
        ip: req.ip
    });
}

function registrationFailure(status, reason, message, { field, publicCode } = {}) {
    const error = new Error(message);
    error.status = status;
    error.reason = reason;
    error.publicMessage = message;
    if (field) error.field = field;
    if (publicCode) error.publicCode = publicCode;
    return error;
}

// 住民名的错误都带 field: 'username'，页面据此把住民名输入框标红；code 见 ../doc/README.md#住民名
function usernameError(res, status, { error, code, retryAfter }) {
    if (retryAfter) res.set('Retry-After', String(retryAfter));
    return res.status(status).json({ error, field: 'username', code });
}

const USERNAME_TAKEN = { error: '住民名已被使用', code: 'username_exists' };

function isUsernameTaken(error) {
    return error?.reason === 'username_exists'
        || (error?.code === 'SQLITE_CONSTRAINT_UNIQUE' && /User\.username/.test(String(error.message)));
}

/** 内容检查（services/nameModeration.js）没通过时转成接口错误，通过时返回 null */
function nameCheckFailure(check) {
    if (check.ok) return null;
    return check.reason === 'rate_limited'
        ? { status: 429, error: check.message, code: 'username_rate_limited', retryAfter: check.retryAfter }
        : { status: 400, error: check.message, code: 'username_rejected' };
}

const VERIFICATION_CODE_PATTERN = /^\d{6}$/;
const INVALID_QQ_MESSAGE = '请输入正确的QQ号';
const INVALID_CODE_MESSAGE = '验证码是 6 位数字';
const INVALID_PHONE_CODE_MESSAGE = '短信验证码是 6 位数字';

// 注册是否必须验证手机号。旧版客户端的注册表单没有手机号：开关关闭（默认）时，请求里
// 既没有 phone 也没有 phoneCode 的注册仍只凭 QQ 验证码通过（手机号留空，之后可在住民设置绑定）；
// 带了手机号就必须通过短信验证。旧版本淘汰后设 REGISTRATION_PHONE_REQUIRED=true。
function registrationPhoneRequired() {
    return /^(1|true|yes|on)$/i.test(String(process.env.REGISTRATION_PHONE_REQUIRED || '').trim());
}

function clientSummary(body) {
    const client = body && typeof body.client === 'object' && body.client ? body.client : {};
    const text = (value) => (typeof value === 'string' ? value.slice(0, 32) : undefined);
    return { platform: text(client.platform), appVersion: text(client.app_version) };
}
const MIN_PASSWORD_LENGTH = 6;
const MAX_REGISTER_PASSWORD_LENGTH = 128;

function findUsersByQQ(qq) {
    return db._raw.prepare('SELECT id, username FROM User WHERE qq = ? LIMIT 2').all(qq);
}

// Registration needs a whitelisted QQ that no resident has bound yet. Checked
// before a code is sent and again inside the registration transaction.
// The official bot's group challenge skips the whitelist: it only answers /验证 in
// the verify groups, so whoever got that code was a member of one.
function assertQQCanRegister(qq, { requireWhitelist = true } = {}) {
    if (db._raw.prepare('SELECT id FROM User WHERE qq = ?').get(qq)) {
        throw registrationFailure(400, 'qq_already_bound', '该QQ号已被其他住民绑定', { field: 'qq' });
    }
    if (requireWhitelist && !db._raw.prepare('SELECT id FROM QQWhitelist WHERE qq = ?').get(qq)) {
        throw registrationFailure(400, 'qq_not_whitelisted', '该QQ号不在注册白名单中：请先加入饭联QQ群，刚入群请稍等几分钟再试', { field: 'qq' });
    }
}

// Submitting a register code: the whitelist applies only to NapCat-sent codes.
function assertRegisterCodeQQ(qq) {
    const fromChallenge = verification.latestCodeFromChallenge({ purpose: verification.PURPOSES.register, qq });
    assertQQCanRegister(qq, { requireWhitelist: !fromChallenge });
}

// Password reset goes through the QQ bound to exactly one resident.
function resolveResetAccount(qq) {
    const users = findUsersByQQ(qq);
    if (users.length === 0) throw registrationFailure(404, 'qq_not_bound', '这个QQ号没有绑定住民', { field: 'qq' });
    if (users.length > 1) throw registrationFailure(409, 'qq_bound_to_many', '这个QQ号绑定了多个住民，请联系管理员找回', { field: 'qq' });
    return users[0];
}

// 注册在 QQ 码通过且预留短信额度后查占用，预检和提交时核对短信码后再查。
// 登录后绑定或换绑只在短信码通过后查占用，忽略当前住民自己的绑定。
function assertPhoneAvailable(phone, exceptUserId = null) {
    const owner = phoneVerification.findUserByPhone(phone);
    if (owner && String(owner.id) !== String(exceptUserId)) {
        const reason = 'phone_already_bound';
        if (exceptUserId === null) {
            throw registrationFailure(409, reason, '该手机号已绑定现有账号', { field: 'phone', publicCode: reason });
        }
        throw registrationFailure(409, reason, '该手机号已绑定其他住民', { field: 'phone' });
    }
}

// 只核对，不消耗。返回失败对象而不是抛出，错误次数才会提交。
function checkRegistrationQQCode(qq, code) {
    assertRegisterCodeQQ(qq);
    const check = verification.checkCode({ purpose: verification.PURPOSES.register, qq, code });
    return check.ok ? check : { ...check, field: 'code' };
}

const checkRegistrationQQCodeTransaction = db._raw.transaction(checkRegistrationQQCode);

function checkRegistrationCodes({ qq, verificationCode, phone, phoneCode }) {
    const qqCheck = checkRegistrationQQCode(qq, verificationCode);
    if (!qqCheck.ok) return { failure: qqCheck };
    // 旧客户端的注册表单可以没有手机号。
    if (!phone) return { qqCheck };
    const phoneCheck = phoneVerification.checkCode({ purpose: phoneVerification.PURPOSES.register, phone, code: phoneCode, subject: qq });
    if (!phoneCheck.ok) return { failure: { ...phoneCheck, field: 'phoneCode' } };
    assertPhoneAvailable(phone);
    return { qqCheck, phoneCheck };
}

const registerUserTransaction = db._raw.transaction(({ username, passwordHash, qq, verificationCode, phone, phoneCode, userId }) => {
    if (findUsernameConflict(db._raw, username)) {
        throw registrationFailure(409, 'username_exists', USERNAME_TAKEN.error, { field: 'username' });
    }
    const { failure, qqCheck, phoneCheck } = checkRegistrationCodes({ qq, verificationCode, phone, phoneCode });
    if (failure) return { failure };
    verification.consumeCode(qqCheck.id);
    if (phoneCheck) phoneVerification.consumeCode(phoneCheck.id);

    db._raw.prepare(
        'INSERT INTO User (id, username, password, qq, phone, qq_openid) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(userId, username, passwordHash, qq, phone, qqBindings.openidForQQ(qq));
    return {
        user: db._raw.prepare(
            `SELECT ${USER_FIELDS} FROM User WHERE id = ?`
        ).get(userId)
    };
});

const resetPasswordTransaction = db._raw.transaction(({ qq, verificationCode, passwordHash }) => {
    const account = resolveResetAccount(qq);
    const check = verification.checkCode({ purpose: verification.PURPOSES.resetPassword, qq, code: verificationCode });
    if (!check.ok) return { failure: check };
    verification.consumeCode(check.id);

    db._raw.prepare('UPDATE User SET password = ? WHERE id = ?').run(passwordHash, account.id);
    return {
        user: db._raw.prepare(
            `SELECT ${USER_FIELDS} FROM User WHERE id = ?`
        ).get(account.id)
    };
});

function sendRegistrationCodeFailure(res, { field, message }) {
    return res.status(400).json({ error: `${field === 'phoneCode' ? '短信' : 'QQ'}${message}`, field });
}

function sendVerificationError(res, error, field = error.field) {
    if (error.retryAfterSeconds) res.set('Retry-After', String(error.retryAfterSeconds));
    return res.status(error.status || 400).json({
        error: error.publicMessage,
        field,
        ...(error.publicCode ? { code: error.publicCode } : {}),
        ...(error.retryAfterSeconds ? { retry_after: error.retryAfterSeconds } : {})
    });
}

const DELIVERY_FAILURES = {
    offline: [503, 'QQ机器人暂时离线，无法发送验证码，请稍后再试'],
    unreachable: [400, '机器人无法私聊这个QQ号：请确认已加入饭联QQ群，或先添加机器人为好友'],
    failed: [502, '验证码发送失败：请在QQ里允许群临时会话，或先添加机器人为好友后重试']
};

// 由 QQ 机器人向填写的 QQ 号私聊发送验证码（注册 / 找回通行密码）
router.post('/verification-code', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { purpose } = req.body || {};
    const qq = normalizeQQ(req.body && req.body.qq);
    if (!verification.PURPOSE_VALUES.has(purpose)) return res.status(400).json({ error: '无效的验证码用途' });
    if (!qq) return res.status(400).json({ error: '请输入正确的QQ号' });

    let account = null;
    try {
        if (purpose === verification.PURPOSES.register) assertQQCanRegister(qq);
        else account = resolveResetAccount(qq);
    } catch (error) {
        if (!error || !error.reason) {
            res.locals.unhandledError = error;
            return res.status(500).json({ error: '验证码发送失败，请稍后重试' });
        }
        logAuthRejected(req, `verification.${purpose}`, error.reason);
        return res.status(error.status || 400).json({ error: error.publicMessage });
    }

    const bot = getQQBot();
    if (!bot || !bot.client.connected) {
        logger.warn('Verification code not sent: QQ bot offline', { event: 'auth.verification.bot_offline', purpose });
        return res.status(503).json({ error: DELIVERY_FAILURES.offline[1] });
    }

    let reservation;
    try {
        reservation = verification.reserveCode({ purpose, qq, ip: req.ip });
    } catch (error) {
        if (error instanceof verification.VerificationError) {
            logAuthRejected(req, `verification.${purpose}`, error.reason);
            return sendVerificationError(res, error);
        }
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '验证码发送失败，请稍后重试' });
    }

    try {
        const delivery = await sendPrivateText({
            client: bot.client,
            config: botConfig.get(),
            qq,
            text: verification.verificationMessage(purpose, reservation.code, account || {})
        });
        verification.markSent(reservation.id);
        logger.info('Verification code sent', {
            event: 'auth.verification.sent',
            purpose,
            qq: verification.maskQQ(qq),
            via: delivery.via,
            outcomeUnknown: delivery.outcomeUnknown
        });
        return res.json({
            success: true,
            expires_in: Math.round(verification.CODE_TTL_MS / 1000),
            resend_after: Math.round(verification.RESEND_COOLDOWN_MS / 1000)
        });
    } catch (error) {
        verification.markFailed(reservation.id);
        const [status, message] = DELIVERY_FAILURES[error.code] || DELIVERY_FAILURES.failed;
        logger.warn('Verification code delivery failed', {
            event: 'auth.verification.delivery_failed',
            purpose,
            qq: verification.maskQQ(qq),
            reason: error.code || 'failed',
            error
        });
        return res.status(status).json({ error: message });
    }
});

const INVALID_PHONE_MESSAGE = '请输入正确的手机号（中国大陆为 11 位手机号，境外号码请选择对应的国家或地区区号）';

const SMS_FAILURES = {
    not_configured: [503, '短信服务暂未开通，请稍后再试'],
    intl_not_configured: [400, '暂不支持向境外手机号发送验证码，请使用中国大陆手机号'],
    invalid_phone: [400, '这个手机号收不到短信，请检查号码'],
    rate_limited: [429, '这个手机号今天收到的验证码太多了，请稍后再试'],
    blocked: [400, '这个手机号拒收了短信，请换一个号码'],
    failed: [502, '短信发送失败，请稍后重试']
};

// 预留验证码后，注册短信先查号码占用。subject 是申请人的 QQ 或住民 UUID。
async function deliverPhoneCode(req, res, { purpose, phone, subject }) {
    const client = getSmsClient();
    const isRegistration = purpose === phoneVerification.PURPOSES.register;
    const field = isRegistration ? 'phone' : undefined;
    if (!client.supports(phone)) {
        const reason = phoneVerification.isMainland(phone) ? 'not_configured' : 'intl_not_configured';
        logger.warn('SMS code not sent: SMS channel not configured', { event: `auth.sms.${reason}`, purpose, phone: phoneVerification.maskPhone(phone) });
        const [status, message] = SMS_FAILURES[reason];
        return res.status(status).json({ error: message, field });
    }
    let reservation;
    try {
        reservation = phoneVerification.reserveCode({ purpose, phone, subject, ip: req.ip });
        if (isRegistration) assertPhoneAvailable(phone);
    } catch (error) {
        if (reservation) phoneVerification.markFailed(reservation.id);
        if (error instanceof phoneVerification.VerificationError || error?.reason === 'phone_already_bound') {
            logAuthRejected(req, `sms.${purpose}`, error.reason);
            return sendVerificationError(res, error, field);
        }
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '短信验证码发送失败，请稍后重试', field });
    }
    const success = () => res.json({
        success: true,
        phone: phoneVerification.maskPhone(phone),
        expires_in: Math.round(phoneVerification.CODE_TTL_MS / 1000),
        resend_after: Math.round(phoneVerification.RESEND_COOLDOWN_MS / 1000)
    });
    try {
        const delivery = await client.sendVerifyCode({ phone, code: reservation.code, purpose, outId: `sms-${reservation.id}` });
        phoneVerification.markSent(reservation.id);
        logger.info('SMS code sent', {
            event: 'auth.sms.sent', purpose, phone: phoneVerification.maskPhone(phone), channel: delivery.channel,
            bizId: delivery.bizId, providerRequestId: delivery.requestId
        });
        return success();
    } catch (error) {
        const fields = {
            event: 'auth.sms.delivery_failed', purpose, phone: phoneVerification.maskPhone(phone),
            reason: error.code || 'failed', providerCode: error.providerCode, providerMessage: error.providerMessage,
            providerRequestId: error.requestId, outcomeUnknown: !!error.outcomeUnknown
        };
        if (error.outcomeUnknown) {
            // 超时或连接中断时短信可能已经发出：保留这条验证码，住民收不到可以 60 秒后重发
            phoneVerification.markSent(reservation.id);
            logger.warn('SMS code delivery outcome unknown', { ...fields, error });
            return success();
        }
        phoneVerification.markFailed(reservation.id);
        const [status, message] = SMS_FAILURES[error.code] || SMS_FAILURES.failed;
        if (status >= 500) logger.error('SMS code delivery failed', { ...fields, error });
        else logger.warn('SMS code delivery failed', fields);
        return res.status(status).json({ error: message, field });
    }
}

// 注册用的短信验证码。先要有有效的 QQ 验证码（只核对、不消耗，错误照常计次），
// 证明是饭联群成员在注册，陌生人不能用这个接口刷短信。
router.post('/phone-code', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const qq = normalizeQQ(body.qq);
    const phone = phoneVerification.normalizePhone(body.phone, body.countryCode);
    const qqCode = typeof body.verificationCode === 'string' ? body.verificationCode.trim() : '';
    if (!phone) return res.status(400).json({ error: INVALID_PHONE_MESSAGE, field: 'phone' });
    if (!qq) return res.status(400).json({ error: '请先填写QQ号', field: 'qq' });
    if (!VERIFICATION_CODE_PATTERN.test(qqCode)) return res.status(400).json({ error: '请先获取并填写QQ验证码，再获取短信验证码', field: 'code' });
    try {
        const check = checkRegistrationQQCodeTransaction.immediate(qq, qqCode);
        if (!check.ok) {
            logAuthRejected(req, 'sms.register', check.reason);
            return sendRegistrationCodeFailure(res, check);
        }
    } catch (error) {
        if (!error || !error.reason) {
            res.locals.unhandledError = error;
            return res.status(500).json({ error: '短信验证码发送失败，请稍后重试' });
        }
        logAuthRejected(req, 'sms.register', error.reason);
        return sendVerificationError(res, error);
    }
    return deliverPhoneCode(req, res, { purpose: phoneVerification.PURPOSES.register, phone, subject: qq });
});

router.post('/phone-code/verify', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const qq = normalizeQQ(body.qq);
    const verificationCode = typeof body.verificationCode === 'string' ? body.verificationCode.trim() : '';
    const phone = phoneVerification.normalizePhone(body.phone, body.countryCode);
    const phoneCode = typeof body.phoneCode === 'string' ? body.phoneCode.trim() : '';
    if (!qq) return res.status(400).json({ error: body.qq ? INVALID_QQ_MESSAGE : '缺少字段', field: 'qq' });
    if (!verificationCode) return res.status(400).json({ error: '缺少字段', field: 'code' });
    if (!VERIFICATION_CODE_PATTERN.test(verificationCode)) return res.status(400).json({ error: INVALID_CODE_MESSAGE, field: 'code' });
    if (!phone) return res.status(400).json({ error: INVALID_PHONE_MESSAGE, field: 'phone' });
    if (!VERIFICATION_CODE_PATTERN.test(phoneCode)) return res.status(400).json({ error: INVALID_PHONE_CODE_MESSAGE, field: 'phoneCode' });

    try {
        const { failure } = client.write(() => checkRegistrationCodes({ qq, verificationCode, phone, phoneCode }));
        if (failure) {
            logAuthRejected(req, 'sms.register', failure.reason);
            return sendRegistrationCodeFailure(res, failure);
        }
        return res.json({ ok: true });
    } catch (error) {
        if (error?.reason) {
            logAuthRejected(req, 'sms.register', error.reason);
            return sendVerificationError(res, error);
        }
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '注册失败，请稍后重试' });
    }
});

// 注册页上的饭联群；没有配置时 group 为 null，页面显示内置的群
router.get('/register-group', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ group: registerGroup() });
});

router.post('/username-check', async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const username = req.body?.username;
    const source = 'register_precheck';
    const reject = (status, failure) => {
        logAuthRejected(req, 'register', failure.code, username, source);
        return usernameError(res, status, failure);
    };
    const ip = ipPrefix(req.ip);
    const now = Date.now();
    const retryAfter = takeUsernameCheckRequest(ip, now);
    if (retryAfter) {
        return reject(429, { error: '换名字太频繁了，请过一会儿再试', code: 'username_rate_limited', retryAfter });
    }
    const normalized = normalizeName(username);
    if (!normalized.ok) {
        const error = typeof username !== 'string' || !username.trim() ? '缺少字段' : nameProblemMessage(normalized);
        return reject(400, { error, code: 'username_invalid' });
    }
    try {
        if (findUsernameConflict(db._raw, normalized.value)) return reject(409, USERNAME_TAKEN);
        const failure = nameCheckFailure(await checkNameContent(normalized.value, { precheckIp: ip, source, now }));
        if (failure) return reject(failure.status, failure);
        return res.json({ ok: true, username: normalized.value });
    } catch (error) {
        return next(error);
    }
});

router.post("/register", async (req, res) => {
    const { username, password, qq, verificationCode, phone: rawPhone, phoneCode } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || !qq) {
        logAuthRejected(req, 'register', 'missing_fields', username);
        return res.status(400).json({ error: "缺少字段" });
    }
    if (typeof verificationCode !== 'string') {
        logAuthRejected(req, 'register', 'missing_fields', username);
        return res.status(400).json({ error: '缺少字段', field: 'code' });
    }
    // 旧版客户端的表单没有手机号字段：开关关闭时照旧注册，打开后提示更新而不是只说“缺少字段”
    const withoutPhone = !rawPhone && !(typeof phoneCode === 'string' && phoneCode.trim());
    if (withoutPhone && registrationPhoneRequired()) {
        logAuthRejected(req, 'register', 'phone_required', username);
        return res.status(400).json({ error: '注册需要验证手机号：请填写手机号和短信验证码（App 请先更新到最新版本）', field: 'phone' });
    }
    const normalizedPhone = withoutPhone ? null : phoneVerification.normalizePhone(rawPhone, req.body.countryCode);
    const normalizedPhoneCode = typeof phoneCode === 'string' ? phoneCode.trim() : '';
    const normalizedQq = normalizeQQ(qq);
    const normalizedCode = verificationCode.trim();
    if (!username.trim() || !normalizedCode) {
        logAuthRejected(req, 'register', 'missing_fields', username);
        return res.status(400).json({ error: '缺少字段', field: !normalizedCode ? 'code' : undefined });
    }
    // 住民名格式（services/nameRules.js）：保存规范化后的结果，如全角字母转半角
    const usernameCheck = normalizeName(username, { maxLength: USERNAME_MAX_LENGTH });
    if (!usernameCheck.ok) {
        logAuthRejected(req, 'register', 'username_invalid', username);
        return usernameError(res, 400, { error: nameProblemMessage(usernameCheck), code: 'username_invalid' });
    }
    const normalizedUsername = usernameCheck.value;
    if (!normalizedQq) return res.status(400).json({ error: INVALID_QQ_MESSAGE, field: 'qq' });
    if (password.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ error: `通行密码至少 ${MIN_PASSWORD_LENGTH} 位`, field: 'password' });
    }
    if (password.length > MAX_REGISTER_PASSWORD_LENGTH) {
        return res.status(400).json({ error: `通行密码不能超过 ${MAX_REGISTER_PASSWORD_LENGTH} 个字符`, field: 'password' });
    }
    if (!VERIFICATION_CODE_PATTERN.test(normalizedCode)) return res.status(400).json({ error: INVALID_CODE_MESSAGE, field: 'code' });
    if (!withoutPhone) {
        if (!normalizedPhone) return res.status(400).json({ error: INVALID_PHONE_MESSAGE, field: 'phone' });
        if (!VERIFICATION_CODE_PATTERN.test(normalizedPhoneCode)) return res.status(400).json({ error: INVALID_PHONE_CODE_MESSAGE, field: 'phoneCode' });
    }
    // 不用调模型就能拒的先拒；查重不分大小写和全半角
    if (findUsernameConflict(db._raw, normalizedUsername)) {
        logAuthRejected(req, 'register', 'username_exists', normalizedUsername);
        return usernameError(res, 409, USERNAME_TAKEN);
    }
    // 先不消耗地核对 QQ 验证码：只有拿到有效验证码的人才会触发内容检查的模型调用。错误次数照常记
    try {
        const check = checkRegistrationQQCodeTransaction.immediate(normalizedQq, normalizedCode);
        if (!check.ok) {
            logAuthRejected(req, 'register', check.reason, normalizedUsername);
            return sendRegistrationCodeFailure(res, check);
        }
    } catch (error) {
        if (error && error.reason) {
            logAuthRejected(req, 'register', error.reason, normalizedUsername);
            return sendVerificationError(res, error);
        }
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '注册失败，请稍后重试' });
    }
    // 住民名内容检查（services/nameModeration.js）：没通过时两个验证码都没消耗，换个名字直接重交
    const contentFailure = nameCheckFailure(await checkNameContent(normalizedUsername, {
        kind: 'username', subject: `qq:${normalizedQq}`, source: 'register'
    }));
    if (contentFailure) {
        logAuthRejected(req, 'register', contentFailure.code, normalizedUsername);
        return usernameError(res, contentFailure.status, contentFailure);
    }

    const userId = crypto.randomUUID();
    let row;
    try {
        const result = registerUserTransaction.immediate({
            username: normalizedUsername,
            passwordHash: hashPassword(password),
            qq: normalizedQq,
            verificationCode: normalizedCode,
            phone: normalizedPhone,
            phoneCode: normalizedPhoneCode,
            userId
        });
        if (result.failure) {
            logAuthRejected(req, 'register', result.failure.reason, normalizedUsername);
            return sendRegistrationCodeFailure(res, result.failure);
        }
        row = withAvatarFields(result.user);
    } catch (error) {
        if (isUsernameTaken(error)) {
            logAuthRejected(req, 'register', 'username_exists', normalizedUsername);
            return usernameError(res, 409, USERNAME_TAKEN);
        }
        if (error && error.reason) {
            logAuthRejected(req, 'register', error.reason, normalizedUsername);
            return sendVerificationError(res, error);
        }
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '注册失败，请稍后重试' });
    }

    row.phone_masked = phoneVerification.maskPhone(normalizedPhone);
    logger.addContext({ userId });
    const { token, sessionStored } = await issueSessionToken({ id: userId, username: normalizedUsername }, req, 'register');
    logger.info('Registration succeeded', {
        event: 'auth.register.succeeded',
        username: row.username,
        phone: phoneVerification.maskPhone(normalizedPhone),
        sessionStored
    });
    if (withoutPhone) {
        // 旧版客户端没有手机号：单独记一条，便于判断何时可以打开 REGISTRATION_PHONE_REQUIRED
        logger.warn('Registration without phone (old client)', {
            event: 'auth.register.without_phone',
            username: row.username,
            client: clientSummary(req.body)
        });
    }
    res.set('Cache-Control', 'no-store');
    return res.status(201).json({ user: row, token });
});

// 用户登录，返回 token

router.post("/login", async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
        logAuthRejected(req, 'login', 'missing_fields', username);
        return res.status(400).json({ error: "缺少字段" });
    }

    const throttle = await loginThrottle.checkLogin(req, username);
    if (throttle.blocked) {
        logAuthRejected(req, 'login', 'too_many_failures', username);
        res.set('Retry-After', String(throttle.retryAfter));
        return res.status(429).json({
            error: `登录失败次数过多，请 ${Math.max(1, Math.ceil(throttle.retryAfter / 60))} 分钟后再试`,
            code: 'login_throttled',
            retry_after: throttle.retryAfter
        });
    }

    const hashed = hashPassword(password);
    let row;
    try {
        const find = db._raw.prepare(`SELECT ${USER_FIELDS} FROM User WHERE username = ? AND password = ?`);
        row = find.get(username, hashed);
        // 新注册和改过的住民名存的是规范化后的形式（全角转半角等，见 services/nameRules.js）。
        // 按输入原样找不到时再按规范化形式找一次；老住民原样的名字先匹配，不受影响
        const lookup = row ? '' : canonicalName(username);
        if (lookup && lookup !== username) row = find.get(lookup, hashed);
    } catch (err) {
        res.locals.unhandledError = err;
        return res.status(500).json({ error: err.message });
    }
    if (!row) {
        await loginThrottle.recordFailure(req, username);
        logAuthRejected(req, 'login', 'invalid_credentials', username);
        return res.status(401).json({ error: "住民名或通行密码错误" });
    }
    await loginThrottle.recordSuccess(req, username);

    row = withAvatarFields(row);
    row.phone_masked = phoneVerification.maskPhone(phoneVerification.userPhone(row.id));
    logger.addContext({ userId: row.id });
    // 每次登录建立独立的设备会话，不会顶掉该住民在其他设备上的登录。
    const { token, sessionStored } = await issueSessionToken(row, req, 'login');

    logger.info('Login succeeded', {
        event: 'auth.login.succeeded',
        userId: row.id,
        username: row.username,
        ip: req.ip,
        sessionStored
    });
    res.set('Cache-Control', 'no-store');
    res.json({ user: row, token });
});

// 找回通行密码：凭 QQ 机器人私聊的验证码重设密码，撤销全部设备会话后为当前设备登录
router.post('/password-reset', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { qq: rawQq, verificationCode, newPassword } = req.body || {};
    const qq = normalizeQQ(rawQq);
    if (typeof newPassword !== 'string' || !rawQq) {
        logAuthRejected(req, 'password_reset', 'missing_fields');
        return res.status(400).json({ error: '缺少字段' });
    }
    if (typeof verificationCode !== 'string') {
        logAuthRejected(req, 'password_reset', 'missing_fields');
        return res.status(400).json({ error: '缺少字段', field: 'code' });
    }
    const normalizedCode = verificationCode.trim();
    if (!qq) return res.status(400).json({ error: INVALID_QQ_MESSAGE, field: 'qq' });
    if (!VERIFICATION_CODE_PATTERN.test(normalizedCode)) return res.status(400).json({ error: INVALID_CODE_MESSAGE, field: 'code' });
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ error: `新通行密码长度至少 ${MIN_PASSWORD_LENGTH} 位`, field: 'password' });
    }

    let user;
    try {
        const result = resetPasswordTransaction.immediate({
            qq,
            verificationCode: normalizedCode,
            passwordHash: hashPassword(newPassword)
        });
        if (result.failure) {
            logAuthRejected(req, 'password_reset', result.failure.reason);
            return res.status(400).json({ error: result.failure.message, field: 'code' });
        }
        user = withAvatarFields(result.user);
    } catch (error) {
        if (error && error.reason) {
            logAuthRejected(req, 'password_reset', error.reason);
            return sendVerificationError(res, error);
        }
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '重设通行密码失败，请稍后重试' });
    }

    user.phone_masked = phoneVerification.maskPhone(phoneVerification.userPhone(user.id));
    logger.addContext({ userId: user.id });
    // 与修改密码一致：旧密码可能已泄露，所有设备上的旧会话一并失效。
    let revoked = null;
    try {
        revoked = await sessionStore().revokeAllSessions(user.id);
    } catch (error) {
        logger.error('Failed to revoke sessions after password reset', {
            event: 'auth.session.revoke_failed',
            userId: user.id,
            error
        });
    }
    const { token, sessionStored } = await issueSessionToken(user, req, 'password_reset');
    logger.info('Password reset', {
        event: 'auth.password.reset',
        userId: user.id,
        username: user.username,
        revokedSessions: revoked,
        sessionStored
    });
    return res.json({ user, token });
});

// 获取当前用户信息（JWT + Redis session 一致性校验）
// rejected_place_count：自己被驳回的地点数（旧版 App 用它显示小红点）
// attention_place_count：需要自己处理的地点数（被 AI 拦下待管理员处理的 + 被驳回的），新版的小红点
// phone_masked：绑定的手机号（中间四位打码），没绑定为 null；完整号码不下发
function challengeRoute(handler) {
    return (req, res, next) => {
        res.set('Cache-Control', 'no-store');
        try {
            return res.json(handler(req));
        } catch (error) {
            if (error instanceof qqBindings.ChallengeError || (error.status && error.reason)) {
                return res.status(error.status).json({ code: error.reason || error.code, error: error.publicMessage || error.message });
            }
            return next(error);
        }
    };
}

router.post('/qq-challenge', challengeRoute((req) => {
    const qq = normalizeQQ(req.body?.qq);
    const purpose = req.body?.purpose;
    if (!qq) throw new qqBindings.ChallengeError(400, 'qq_invalid', '请输入正确的QQ号');
    if (!verification.PURPOSE_VALUES.has(purpose)) {
        throw new qqBindings.ChallengeError(400, 'purpose_invalid', '验证码用途无效');
    }
    const config = officialConfig.get();
    const result = qqBindings.issueReverse({
        qq, purpose, ip: req.ip,
        checkEligibility() {
            if (purpose === verification.PURPOSES.register) assertQQCanRegister(qq, { requireWhitelist: false });
            else resolveResetAccount(qq);
            const { getOfficialBot } = require('../../qqbot/official');
            if (!config.enabled || !config.verifyGroupIds.length || !getOfficialBot()?.client.connected) {
                throw new qqBindings.ChallengeError(503, 'group_verify_unavailable', '群内验证暂不可用，请稍后重试');
            }
        }
    });
    return { ...result, groupLabel: config.groupLabel };
}));

router.get('/qq-challenge/:id', challengeRoute((req) => qqBindings.readReverse(req.params.id, req.get('X-Poll-Token'))));
router.delete('/qq-challenge/:id', challengeRoute((req) => qqBindings.cancelReverse(req.params.id, req.get('X-Poll-Token'))));
router.post('/me/qq-bind-code', requireAuth, challengeRoute((req) => ({
    ...qqBindings.issueBindCode(req.user.id), groupLabel: officialConfig.get().groupLabel
})));
router.get('/me/qq-binding', requireAuth, challengeRoute((req) => qqBindings.boundStatus(req.user.id)));

router.get('/me', requireAuth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    let rejected = 0;
    let attention = 0;
    let phoneMasked = null;
    try {
        rejected = rejectedPlaceCount(req.user.id);
        attention = attentionPlaceCount(req.user.id);
    } catch (error) { res.locals.unhandledError = error; }
    try { phoneMasked = phoneVerification.maskPhone(phoneVerification.userPhone(req.user.id)); } catch (error) { res.locals.unhandledError = error; }
    const { bound } = qqBindings.boundStatus(req.user.id);
    const user = { ...req.user, rejected_place_count: rejected, attention_place_count: attention, phone_masked: phoneMasked, qq_bot_bound: bound };
    if (hasPermission(req.user, 'manage_places')) {
        user.image_moderation_open_count = require('../../media/services/imageModerationAdmin').openCount();
    }
    res.json({ user });
});

// 登录后绑定或换绑只验证新号码，短信码只对申请的住民有效。
// 发码时拒绝当前号码，提交时先核对短信码，再查新号码是否已被别人绑定。
function assertPhoneChanged(userId, phone) {
    if (phoneVerification.userPhone(userId) === phone) {
        throw registrationFailure(400, 'phone_unchanged', '这已经是你绑定的手机号');
    }
}

router.post('/me/phone/code', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const phone = phoneVerification.normalizePhone(req.body && req.body.phone, req.body && req.body.countryCode);
    if (!phone) return res.status(400).json({ error: INVALID_PHONE_MESSAGE });
    try {
        assertPhoneChanged(req.user.id, phone);
    } catch (error) {
        if (!error || !error.reason) {
            res.locals.unhandledError = error;
            return res.status(500).json({ error: '短信验证码发送失败，请稍后重试' });
        }
        logAuthRejected(req, 'sms.change_phone', error.reason);
        return res.status(error.status || 400).json({ error: error.publicMessage });
    }
    return deliverPhoneCode(req, res, { purpose: phoneVerification.PURPOSES.changePhone, phone, subject: req.user.id });
});

const changePhoneTransaction = db._raw.transaction(({ userId, phone, code }) => {
    assertPhoneChanged(userId, phone);
    const check = phoneVerification.checkCode({ purpose: phoneVerification.PURPOSES.changePhone, phone, code, subject: userId });
    if (!check.ok) return { failure: check };
    assertPhoneAvailable(phone, userId);
    phoneVerification.consumeCode(check.id);
    const previous = phoneVerification.userPhone(userId);
    db._raw.prepare('UPDATE User SET phone = ? WHERE id = ?').run(phone, userId);
    return { previous };
});

router.put('/me/phone', requireAuth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const phone = phoneVerification.normalizePhone(req.body && req.body.phone, req.body && req.body.countryCode);
    const code = typeof (req.body && req.body.code) === 'string' ? req.body.code.trim() : '';
    if (!phone) return res.status(400).json({ error: INVALID_PHONE_MESSAGE });
    if (!VERIFICATION_CODE_PATTERN.test(code)) return res.status(400).json({ error: '短信验证码是 6 位数字' });
    try {
        const result = changePhoneTransaction.immediate({ userId: req.user.id, phone, code });
        if (result.failure) {
            logAuthRejected(req, 'phone_change', result.failure.reason);
            return res.status(400).json({ error: result.failure.message });
        }
        logger.info('Phone number changed', {
            event: 'auth.phone.changed',
            userId: req.user.id,
            previousPhone: phoneVerification.maskPhone(result.previous),
            phone: phoneVerification.maskPhone(phone)
        });
        return res.json({ success: true, phone_masked: phoneVerification.maskPhone(phone) });
    } catch (error) {
        if (error && error.reason) {
            logAuthRejected(req, 'phone_change', error.reason);
            return res.status(error.status || 400).json({ error: error.publicMessage });
        }
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '换绑手机号失败，请稍后重试' });
    }
});

// 住民主页地点小组件设置，见 services/userProfile.js。
router.put('/me/profile', requireAuth, (req, res) => {
    const settings = saveProfileWidgets(req.user.id, req.body?.widgets, req.body?.hidden_widgets);
    if (!settings) return res.status(400).json({ error: '小组件设置无效' });
    res.json(settings);
});

// 查重和 UPDATE 在同一个事务里，挡住两个人同时改成同一个名字
const renameTransaction = db._raw.transaction(({ userId, name }) => {
    if (findUsernameConflict(db._raw, name, userId)) {
        throw registrationFailure(409, 'username_exists', USERNAME_TAKEN.error, { field: 'username' });
    }
    db._raw.prepare('UPDATE User SET username = ? WHERE id = ?').run(name, userId);
});

// 修改住民名。新名字走格式规则、查重（不分大小写和全半角）和内容检查（见 ../doc/README.md#住民名）；
// 原样提交当前住民名时什么都不检查，老住民不合现在规则的名字照样能保存。
router.patch('/me', requireAuth, async (req, res) => {
    const { username } = req.body || {};
    if (typeof username !== 'string' || !username.trim()) {
        return usernameError(res, 400, { error: '请输入住民名', code: 'username_invalid' });
    }
    const current = req.user.username;
    let newName = username.trim();
    if (newName !== current) {
        const check = normalizeName(username, { maxLength: USERNAME_MAX_LENGTH });
        if (!check.ok) {
            logAuthRejected(req, 'rename', 'username_invalid', username);
            return usernameError(res, 400, { error: nameProblemMessage(check), code: 'username_invalid' });
        }
        newName = check.value;
    }
    if (newName !== current) {
        if (findUsernameConflict(db._raw, newName, req.user.id)) {
            logAuthRejected(req, 'rename', 'username_exists', newName);
            return usernameError(res, 409, USERNAME_TAKEN);
        }
        const contentFailure = nameCheckFailure(await checkNameContent(newName, {
            kind: 'username', subject: `u:${req.user.id}`, source: 'rename'
        }));
        if (contentFailure) {
            logAuthRejected(req, 'rename', contentFailure.code, newName);
            return usernameError(res, contentFailure.status, contentFailure);
        }
        try {
            renameTransaction.immediate({ userId: req.user.id, name: newName });
        } catch (error) {
            if (isUsernameTaken(error)) {
                logAuthRejected(req, 'rename', 'username_exists', newName);
                return usernameError(res, 409, USERNAME_TAKEN);
            }
            res.locals.unhandledError = error;
            return res.status(500).json({ error: '更新住民名失败，请稍后重试' });
        }
        logger.info('Username changed', { event: 'auth.username.changed', userId: req.user.id, previous: current, username: newName });
    }

    // 载荷中的住民名已变化，为当前设备签发新 token：沿用当前会话 sid；
    // 若仍是迁移前的旧 token，则顺带升级为独立设备会话。
    try {
        const client = await currentClientInfo(req);
        const { token } = await issueSessionToken({ id: req.user.id, username: newName }, req, 'rename', { sid: req.sessionId || undefined, client });
        if (!req.sessionId) {
            try { await sessionStore().revokeSession(req.user.id, null); } catch (e) { /* 旧键清理失败无碍 */ }
        }
        const updated = db._raw.prepare(`SELECT ${USER_FIELDS} FROM User WHERE id = ?`).get(req.user.id);
        return res.json({ user: withAvatarFields(updated), token });
    } catch (error) {
        res.locals.unhandledError = error;
        if (!res.headersSent) return res.status(500).json({ error: '住民名已更新，但刷新通行凭证失败，请重新登录' });
    }
});

// 修改当前用户密码，需要提供当前密码和新密码
router.patch('/me/password', requireAuth, (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) return res.status(400).json({ error: '缺少字段' });
    if (typeof newPassword !== 'string' || newPassword.length < 6) return res.status(400).json({ error: '新通行密码长度至少 6 位' });

    // 读取当前存储的密码（已加密）
    db.get('SELECT password FROM User WHERE id = ?', [req.user.id], (err, row) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!row) return res.status(404).json({ error: '住民不存在' });

        const currentHash = hashPassword(currentPassword);
        if (row.password !== currentHash) return res.status(401).json({ error: '当前通行密码错误' });

        const newHash = hashPassword(newPassword);
        db.run('UPDATE User SET password = ? WHERE id = ?', [newHash, req.user.id], function (e) {
            if (e) return res.status(500).json({ error: e.message });

            // 修改密码后撤销该住民的全部会话（其他设备需要重新登录），
            // 再为当前设备签发新的会话，保证旧 token 即使泄露也立即失效。
            (async () => {
                const client = await currentClientInfo(req);
                let revoked = null;
                try {
                    revoked = await sessionStore().revokeAllSessions(req.user.id);
                } catch (error) {
                    logger.error('Failed to revoke sessions after password change', {
                        event: 'auth.session.revoke_failed',
                        userId: req.user.id,
                        error
                    });
                }
                const { token } = await issueSessionToken(req.user, req, 'password_change', { client });
                logger.info('Password changed', { event: 'auth.password.changed', userId: req.user.id, revokedSessions: revoked });
                db.get(`SELECT ${USER_FIELDS} FROM User WHERE id = ?`, [req.user.id], (err2, updated) => {
                    if (err2) return res.status(500).json({ error: err2.message });
                    return res.json({ user: withAvatarFields(updated), token, other_sessions_revoked: revoked !== null });
                });
            })().catch((error) => {
                res.locals.unhandledError = error;
                if (!res.headersSent) res.status(500).json({ error: '通行密码已更新，但刷新通行凭证失败，请重新登录' });
            });
        });
    });
});

// 更新当前用户的个性化设置（例如地图设置）
router.patch('/me/settings', requireAuth, (req, res) => {
    const { map_settings } = req.body || {};
    if (typeof map_settings === 'undefined') return res.status(400).json({ error: '缺少 map_settings 字段' });

    let payload = null;
    try {
        payload = typeof map_settings === 'string' ? map_settings : JSON.stringify(map_settings);
    } catch (e) {
        return res.status(400).json({ error: 'map_settings 必须是可序列化的 JSON' });
    }

    try {
        const updated = db._raw.transaction(() => {
            db._raw.prepare('UPDATE User SET map_settings = ? WHERE id = ?').run(payload, req.user.id);
            if (isPaused(payload)) cancelFutureMeets(db._raw, req.user.id);
            return db._raw.prepare(`SELECT ${USER_FIELDS}, map_settings FROM User WHERE id = ?`).get(req.user.id);
        }).immediate();
        if (updated?.map_settings) {
            try { updated.map_settings = JSON.parse(updated.map_settings); } catch { /* keep legacy values */ }
        }
        return res.json({ user: withAvatarFields(updated) });
    } catch (error) {
        res.locals.unhandledError = error;
        return res.status(500).json({ error: error.message });
    }
});

// 记录地图“定位”得到的位置（GCJ-02），只保留最近一次，供 QQ Bot 的 !随机 作为推荐中心
router.put('/me/location', requireAuth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { lat, lng } = req.body || {};
    if (!normalizeLocation(lat, lng)) return res.status(400).json({ error: '定位坐标无效' });
    try {
        const saved = saveUserLocation(req.user.id, { lat, lng, source: 'web' });
        res.json({ success: true });
        // 后台解析主页与地区搜索使用的省市，失败时留空。
        if (saved) {
            reverseGeocodeRegion(saved.lat, saved.lng)
                .then((region) => setUserLocationRegion(req.user.id, saved.updatedAt, region))
                .catch(() => { });
        }
        return undefined;
    } catch (e) {
        res.locals.unhandledError = e;
        return res.status(500).json({ error: '记录定位失败' });
    }
});

const replaceAvatar = db._raw.transaction((userId, avatarUrl) => {
    const current = requireWritableUser(userId);
    if (isRemovedObject(objectKeyForUrl(avatarUrl))) {
        throw Object.assign(new Error('头像图片已被移除'), { status: 409, publicMessage: '头像图片已被移除' });
    }
    db._raw.prepare('UPDATE User SET avatar_url = ?, avatar_blob = NULL WHERE id = ?').run(avatarUrl, userId);
    return current.avatar_url;
});

// 上传当前用户头像，先写 OSS 再更新数据库中的地址。
router.put('/me/avatar', requireAuth, upload.single('avatar'), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.file) return res.status(400).json({ error: '未上传文件' });

    let buffer;
    try {
        buffer = await sharp(req.file.buffer)
            .resize(200, 200, { fit: 'cover' })
            .webp({ quality: 80 })
            .toBuffer();
    } catch (error) {
        return res.status(500).json({ error: '图片处理失败', detail: error.message });
    }

    let avatarUrl;
    try {
        avatarUrl = await saveAvatarImage(buffer);
        recordImageUpload({ url: avatarUrl, userId: req.user.id, kind: 'avatar', requestId: req.requestId, bytes: buffer.length });
    } catch (error) {
        res.locals.unhandledError = error;
        if (error.code === 'AVATAR_STORAGE_UNAVAILABLE') {
            return res.status(503).json({ error: '头像上传需要配置 OSS 存储，请联系管理员' });
        }
        return res.status(500).json({ error: '头像上传失败，请稍后重试' });
    }

    let previousUrl;
    try {
        previousUrl = replaceAvatar.immediate(req.user.id, avatarUrl);
    } catch (error) {
        await cleanupAvatarImage(avatarUrl, req.user.id);
        res.locals.unhandledError = error;
        return res.status(error.status || 500).json({ error: error.publicMessage || '头像更新失败，请稍后重试' });
    }
    await cleanupAvatarImage(previousUrl, req.user.id);
    try {
        // 等旧对象清理期间，另一台设备可能已经换了头像。回传当前仍有效的地址。
        const user = db._raw.prepare(`SELECT ${USER_FIELDS} FROM User WHERE id = ?`).get(req.user.id);
        if (!user) return res.status(404).json({ error: '住民不存在' });
        return res.json({ success: true, user: withAvatarFields(user) });
    } catch (error) {
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '头像资料读取失败，请稍后重试' });
    }
});

// 已有 SQLite 头像使用独立路径，绕开客户端对旧 URL 的缓存；迁移后两条路径都跳转到 OSS。
// 没有头像时默认 404；?fallback=default 时返回默认头像（与网页 src/img/default.png 相同，iOS 原生列表只能加载 https 图片）
const DEFAULT_AVATAR_FILE = path.join(__dirname, '..', 'assets', 'default-avatar.png');
router.get(['/:id/avatar', '/:id/avatar/legacy'], (req, res) => {
    res.set('Cache-Control', 'no-store');
    db.get('SELECT avatar_url, avatar_blob FROM User WHERE id = ?', [req.params.id], (err, row) => {
        if (err) return res.status(500).json({ error: err.message });
        if (row?.avatar_url) return res.redirect(302, row.avatar_url);
        if (!row?.avatar_blob) {
            if (req.query.fallback === 'default') {
                return res.sendFile(DEFAULT_AVATAR_FILE, { cacheControl: false });
            }
            return res.status(404).json({ error: '未找到头像' });
        }
        return res.type('webp').send(row.avatar_blob);
    });
});

// 自己填某一类餐饮的喜好（1–4，null 回到自动推断），返回新的六轴
router.put('/me/taste', requireAuth, async (req, res, next) => {
    const { axis, level } = req.body || {};
    if (!setSelfLevel(req.user.id, axis, level === null ? null : level)) return res.status(400).json({ error: '喜好设置无效' });
    try{res.json({ taste: await userTasteAxes(req.user.id) });}catch(e){next(e);}
});

// 住民主页的 relation 表示查看者的屏蔽与关注状态。
router.post('/:id/likes', requireAuth, (req, res) => {
    const result = require('../services/profileLikes').changeProfileLike(db._raw, req.user.id, req.params.id);
    res.set('Cache-Control', 'no-store');
    return result.error ? res.status(result.status).json({ error: result.error }) : res.json(result);
});

router.get('/:id/profile', attachViewer, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const profile = await getUserProfile(req.params.id, req.viewer || null);
        if (!profile) return res.status(404).json({ error: '住民不存在' });
        res.json({ ...profile, room: canReadRoom(db._raw, req.viewer?.id, req.params.id) });
    } catch (error) {
        res.locals.unhandledError = error;
        res.status(500).json({ error: '住民主页加载失败，请稍后重试' });
    }
});

router.get('/:id/favorites', attachViewer, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const collection = getFavoriteCollection(req.params.id, req.viewer?.id);
    if (!collection) return res.status(404).json({ error: '收藏不可见' });
    res.json(collection);
});

// 某位住民创建的地点（地点卡片点“最近修改”的名字后筛选地图）：最近创建的在前，最多 limit 个，total 是全部可见数量。
// relation 是观看者与这位住民的关系（见 services/userRelations.js）；
// 屏蔽了 Ta 时列表仍可打开（用来解除屏蔽），但不列出地点
router.get('/:id/places', attachViewer, rateLimit('people', { member: (req) => String(req.params.id || '').slice(0, 64) || null }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        let user = db._raw.prepare('SELECT id, username FROM User WHERE id = ?').get(req.params.id);
        if (!user) return res.status(404).json({ error: '住民不存在' });
        let relation = viewerRelation(req.viewer, user.id);
        let { places, total } = relation.blocked ? { places: [], total: 0 } : await listCreatorPlaces(user.id, req.viewer?.id ?? null);
        user=db._raw.prepare('SELECT id, username FROM User WHERE id=?').get(req.params.id);
        if(!user)return res.status(404).json({error:'住民不存在'});
        relation=viewerRelation(req.viewer,user.id);
        if(relation.blocked){places=[];total=0;}
        res.json({ user, relation, places, total, limit: CREATOR_PLACES_LIMIT });
    } catch (error) {
        res.locals.unhandledError = error;
        res.status(500).json({ error: '住民的地点加载失败，请稍后重试' });
    }
});

// 屏蔽 / 解除屏蔽某位住民（住民地点列表里的“屏蔽并举报”“解除屏蔽”），返回新的 relation。
// 只影响自己看到的内容；举报由前端另外打开预填的反馈表，住民写下原因后提交
const setBlockedRoute = (blocked) => (req, res) => {
    try {
        const user = db._raw.prepare('SELECT id FROM User WHERE id = ?').get(req.params.id);
        if (!user) return res.status(404).json({ error: '住民不存在' });
        if (String(user.id) === String(req.user.id)) return res.status(400).json({ error: '不能屏蔽自己' });
        db._raw.transaction(() => {
            setBlocked(req.user.id, user.id, blocked);
            if (blocked) cancelFutureMeets(db._raw, req.user.id, Date.now(), user.id);
        }).immediate();
        logger.info(blocked ? 'User blocked' : 'User unblocked', {
            event: blocked ? 'accounts.user.blocked' : 'accounts.user.unblocked', userId: req.user.id, targetId: user.id
        });
        res.json({ relation: viewerRelation(req.user, user.id) });
    } catch (error) {
        res.locals.unhandledError = error;
        res.status(500).json({ error: '操作失败，请稍后重试' });
    }
};
router.post('/:id/block', requireAuth, setBlockedRoute(true));
router.delete('/:id/block', requireAuth, setBlockedRoute(false));

const setFollowingRoute = (following) => (req, res) => {
    const { id: userId } = req.user;
    const targetId = req.params.id;
    try {
        const { status, error, code, relation } = setFollowing(userId, targetId, following);
        if (status) return res.status(status).json(code ? { error, code } : { error });
        logger.info(following ? 'User followed' : 'User unfollowed', {
            event: following ? 'accounts.user.followed' : 'accounts.user.unfollowed', userId, targetId
        });
        return res.json({ relation });
    } catch (error) {
        res.locals.unhandledError = error;
        return res.status(500).json({ error: '操作失败，请稍后重试' });
    }
};
router.route('/:id/follow')
    .all((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); })
    .post(requireAuth, setFollowingRoute(true))
    .delete(requireAuth, setFollowingRoute(false));

// 退出登录：只清理当前设备的会话，不影响其他设备
router.post('/logout', requireAuth, async (req, res) => {
    try {
        await sessionStore().revokeSession(req.user.id, req.sessionId);
        logger.info('Logout succeeded', {
            event: 'auth.logout.succeeded',
            userId: req.user.id,
            scope: 'current'
        });
        return res.json({ success: true });
    } catch (e) {
        res.locals.unhandledError = e;
        return res.status(500).json({ error: "暂离幻想乡失败", detail: e.message });
    }
});

// 退出全部设备（含当前设备）
router.post('/logout-all', requireAuth, async (req, res) => {
    try {
        const revoked = await sessionStore().revokeAllSessions(req.user.id);
        logger.info('Logout succeeded', {
            event: 'auth.logout.succeeded',
            userId: req.user.id,
            scope: 'all',
            revokedSessions: revoked
        });
        return res.json({ success: true });
    } catch (e) {
        res.locals.unhandledError = e;
        return res.status(500).json({ error: "退出全部设备失败", detail: e.message });
    }
});

// 列出当前住民的设备会话（供后续设备管理界面使用）
router.get('/me/sessions', requireAuth, async (req, res) => {
    try {
        const sessions = await sessionStore().listSessions(req.user.id);
        res.set('Cache-Control', 'no-store');
        return res.json({
            sessions: sessions.map((item) => ({
                sid: item.sid,
                platform: item.platform,
                app_version: item.app_version || null,
                created_at: item.created_at,
                current: item.sid === req.sessionId
            })),
            legacy_session: !req.sessionId
        });
    } catch (e) {
        res.locals.unhandledError = e;
        return res.status(503).json({ error: '暂时无法读取设备列表' });
    }
});

// 撤销指定设备会话
router.delete('/me/sessions/:sid', requireAuth, async (req, res) => {
    const sid = String(req.params.sid || '');
    if (!/^[0-9a-f-]{36}$/i.test(sid)) return res.status(400).json({ error: '无效的会话标识' });
    try {
        await sessionStore().revokeSession(req.user.id, sid);
        return res.json({ success: true, current: sid === req.sessionId });
    } catch (e) {
        res.locals.unhandledError = e;
        return res.status(500).json({ error: '撤销设备会话失败' });
    }
});

// 将迁移前签发的单会话 token 升级为独立设备会话。已是新 token 时原样返回。
router.post('/me/session', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.sessionId) return res.json({ token: req.token, upgraded: false });
    try {
        const { token, sessionStored } = await issueSessionToken(req.user, req, 'legacy_upgrade');
        if (!sessionStored) return res.status(503).json({ error: '暂时无法升级通行凭证，请稍后重试' });
        try { await sessionStore().revokeSession(req.user.id, null); } catch (e) { /* 旧键会随 TTL 过期 */ }
        logger.info('Legacy session upgraded', { event: 'auth.session.upgraded', userId: req.user.id });
        return res.json({ token, upgraded: true });
    } catch (e) {
        res.locals.unhandledError = e;
        return res.status(500).json({ error: '升级通行凭证失败' });
    }
});

// 删除当前用户账号（本人操作），同时清理会话
router.delete('/me', requireAuth, async (req, res) => {
    const userId = req.user.id;
    try {
        // 清理该住民在所有设备上的会话
        try {
            await sessionStore().revokeAllSessions(userId);
        } catch (e) {
            // 忽略 redis 删除错误，但记录日志
            console.warn('Failed to delete redis session for user on account delete:', e && e.message);
        }

        const { avatarUrl, photoUrls } = client.write(tx => {
            const photoUrls = userDinnerPhotoUrls(tx, userId);
            return { avatarUrl: deleteAccount(tx, userId)?.avatar_url, photoUrls };
        });
        await Promise.all([cleanupAvatarImage(avatarUrl, userId), removeManagedImages(photoUrls)]);
        logger.warn('User account deleted', {
            event: 'auth.account.deleted',
            userId
        });
        return res.json({ success: true });
    } catch (e) {
        return res.status(500).json({ error: '住民档案删除失败', detail: e.message });
    }
});

module.exports = router;
