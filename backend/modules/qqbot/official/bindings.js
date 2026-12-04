const crypto = require('node:crypto');
const { db } = require('../../../infrastructure/database');
const { JWT_SECRET } = require('../../accounts/services/jwtSecret');
const verification = require('../../accounts/services/qqVerification');
const { insertWhitelistNumbers } = require('../../accounts/services/qqWhitelist');
const { insertAdminAction } = require('../../admin/services/adminAudit');
const { hasPermission } = require('../../admin/services/adminPermissions');

const sql = db._raw;
const HOUR = 3600000;
const DAY = 24 * HOUR;
const CODE_TTL = 600000;
const VERIFIED_TTL = 1800000;
const LIMITS = { qq: 5, ip: 15, global: 120, misses: 5 };
const BIND_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const BIND_CODE = /^(?=[A-Z2-9]{0,5}[A-Z])[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;
const iso = (ms) => new Date(ms).toISOString();
const hash = (scope, value) => crypto.createHmac('sha256', JWT_SECRET).update(`qq-official:${scope}:${value}`).digest('hex');

const COPY = {
    bound: '你已经绑定过了。',
    conflict: '已有绑定，如需改绑请联系网站管理员。',
    bindSuccess: '绑定成功，现在可以使用全部指令了。',
    bindRequired: '使用前请先绑定 QQ：已注册的住民在网站「住民设置」获取绑定码，@我 发送 /绑定 绑定码；也可以 @我 发送 /绑定 你的QQ号，等管理员核对。',
    verified: '验证通过，请回到网页继续。',
    pending: '已收到，第一次验证需要管理员核对你的 QQ 号，核对通过后网页会自动继续。',
    qqMismatch: '你绑定的 QQ 与网页填写的不一致。',
    invalidCode: '验证码无效或已过期，请回网页重新获取。',
    resetVerified: '找回密码验证已通过，请回到网页设置新密码。如果不是你本人在找回密码，请立刻联系管理员。',
    resetUnbound: '找回密码前需要先绑定 QQ：@我 发送 /绑定 你的QQ号，管理员确认后，回网页重新发起找回密码。',
    bindFirst: '第一次验证要先绑定 QQ：@我 发送 /绑定 你的QQ号（不要带验证码），群管理员核对通过后，再发一次网页上的 /验证 指令；网页上的码 10 分钟内有效，过期就回网页重新获取。',
    slashOnly: '我的指令以 / 开头，例如 /查询 鱼粥、/随机；发送 /帮助 查看全部指令。',
    forbidden: '只有群主或管理员可以审批；刚接入时请先发送 /通过 27',
    selfReview: '不能审批自己的申请。',
    tooManyMisses: '尝试次数过多，请稍后再试'
};

class ChallengeError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

function verifiedByOpenid(openid) {
    return sql.prepare("SELECT * FROM QQBotBinding WHERE openid = ? AND status = 'verified'").get(openid);
}

function openidForQQ(qq) {
    return sql.prepare("SELECT openid FROM QQBotBinding WHERE qq = ? AND status = 'verified'").get(qq)?.openid ?? null;
}

function boundStatus(userId, now = Date.now()) {
    const user = sql.prepare('SELECT qq, qq_openid FROM User WHERE id = ?').get(userId);
    return {
        bound: !!user?.qq_openid && openidForQQ(user.qq) === user.qq_openid,
        pendingCode: !!user?.qq && !!sql.prepare(`SELECT 1 FROM QQChallenge WHERE purpose = 'bind'
            AND user_id = ? AND qq = ? AND status = 'waiting' AND expires_at > ?`).get(userId, user.qq, iso(now))
    };
}

function expire(now) {
    const time = iso(now);
    sql.prepare("UPDATE QQBotBinding SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?").run(time);
    sql.prepare(`UPDATE QQChallenge SET status = 'expired', issued_code = NULL, issued_code_expires_at = NULL
        WHERE status IN ('waiting', 'pending_admin', 'verified') AND (expires_at <= ? OR (status = 'pending_admin'
        AND binding_id IN (SELECT id FROM QQBotBinding WHERE status = 'expired')))`).run(time);
    sql.prepare('UPDATE QQChallenge SET issued_code = NULL, issued_code_expires_at = NULL WHERE issued_code_expires_at <= ?').run(time);
}

const housekeeping = sql.transaction((now = Date.now()) => {
    expire(now);
    sql.prepare('DELETE FROM QQChallengeMiss WHERE attempted_at <= ?').run(iso(now - HOUR));
});

function cancelActive(where, args) {
    const candidates = `SELECT id FROM QQChallenge WHERE (${where}) AND status IN ('waiting', 'pending_admin', 'verified')`;
    sql.prepare(`UPDATE QQVerificationCode SET status = 'superseded' WHERE status = 'sent' AND challenge_id IN (${candidates})`).run(...args);
    sql.prepare(`UPDATE QQChallenge SET status = 'cancelled', issued_code = NULL, issued_code_expires_at = NULL
        WHERE id IN (${candidates})`).run(...args);
}

function cancelAccountChallenges(userId, oldQQ) {
    cancelActive("(user_id = ? AND purpose = 'bind') OR (qq = ? AND purpose = 'reset_password')", [userId, oldQQ]);
}

function createChallenge({ purpose, qq, userId = null, ip = null, now }) {
    const isBind = purpose === 'bind';
    const id = crypto.randomUUID();
    const pollToken = isBind ? null : crypto.randomBytes(32).toString('base64url');
    const exists = sql.prepare("SELECT 1 FROM QQChallenge WHERE code_hash = ? AND status IN ('waiting', 'pending_admin', 'verified')");
    let code;
    let codeHash;
    do {
        code = isBind ? Array.from({ length: 6 }, () => BIND_ALPHABET[crypto.randomInt(BIND_ALPHABET.length)]).join('')
            : String(crypto.randomInt(1000000)).padStart(6, '0');
        codeHash = hash(isBind ? 'bind' : 'reverse', code);
    } while ((isBind && !BIND_CODE.test(code)) || exists.get(codeHash));
    sql.prepare(`INSERT INTO QQChallenge (id, purpose, qq, user_id, code_hash, poll_token_hash, ip, status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`).run(id, purpose, qq, userId, codeHash,
        pollToken ? hash('poll', pollToken) : null, ip, iso(now), iso(now + CODE_TTL));
    return { challengeId: id, pollToken, code, expiresIn: CODE_TTL / 1000 };
}

const issueBindCode = sql.transaction((userId, now = Date.now()) => {
    expire(now);
    const user = sql.prepare('SELECT qq FROM User WHERE id = ?').get(userId);
    if (!user?.qq) throw new ChallengeError(400, 'qq_missing', '请先绑定网站账号的 QQ 号');
    cancelActive("user_id = ? AND purpose = 'bind'", [userId]);
    const { code, expiresIn } = createChallenge({ purpose: 'bind', qq: user.qq, userId, now });
    return { code, expiresIn, command: `/绑定 ${code}` };
});

const issueReverse = sql.transaction(({ qq, ip, purpose, checkEligibility, now = Date.now() }) => {
    checkEligibility();
    expire(now);
    const since = iso(now - HOUR);
    const count = (filter, ...params) => sql.prepare(`SELECT COUNT(*) AS n FROM QQChallenge
        WHERE purpose != 'bind' AND created_at > ? ${filter}`).get(since, ...params).n;
    if (count('AND qq = ?', qq) >= LIMITS.qq || (ip && count('AND ip = ?', ip) >= LIMITS.ip) || count('') >= LIMITS.global) {
        throw new ChallengeError(429, 'rate_limited', '群内验证请求过多，请稍后再试');
    }
    cancelActive("qq = ? AND purpose = ? AND status = 'waiting'", [qq, purpose]);
    const challenge = createChallenge({ purpose, qq, ip, now });
    const command = purpose === 'register' ? '/验证' : '/找回密码';
    return { ...challenge, command: `${command} ${challenge.code}` };
});

function withPollToken(id, token) {
    const row = sql.prepare('SELECT * FROM QQChallenge WHERE id = ? AND poll_token_hash IS NOT NULL').get(id);
    if (!row || typeof token !== 'string' || token.length > 128 ||
        !crypto.timingSafeEqual(Buffer.from(row.poll_token_hash, 'hex'), Buffer.from(hash('poll', token), 'hex'))) {
        throw new ChallengeError(404, 'challenge_not_found', '验证请求不存在');
    }
    return row;
}

const readReverse = sql.transaction((id, token, now = Date.now()) => {
    expire(now);
    const row = withPollToken(id, token);
    const active = ['waiting', 'pending_admin', 'verified'].includes(row.status);
    const result = { status: row.status, expiresIn: active ? Math.max(0, Math.ceil((Date.parse(row.expires_at) - now) / 1000)) : 0 };
    if (row.status !== 'verified') return result;
    const current = sql.prepare(`SELECT challenge_id, expires_at, attempts FROM QQVerificationCode
        WHERE qq = ? AND purpose = ? AND status = 'sent' ORDER BY id DESC LIMIT 1`).get(row.qq, row.purpose);
    if (row.issued_code && current?.challenge_id === id && current.expires_at > iso(now) && current.attempts < verification.MAX_ATTEMPTS) {
        return { ...result, verificationCode: row.issued_code };
    }
    const expiresAt = iso(Math.min(now + verification.CODE_TTL_MS, Date.parse(row.expires_at)));
    const code = verification.issueChallengeCode({ qq: row.qq, purpose: row.purpose, challengeId: id, now: new Date(now), expiresAt });
    sql.prepare('UPDATE QQChallenge SET issued_code = ?, issued_code_expires_at = ? WHERE id = ?').run(code, expiresAt, id);
    return { ...result, verificationCode: code };
});

const cancelReverse = sql.transaction((id, token, now = Date.now()) => {
    expire(now);
    const row = withPollToken(id, token);
    cancelActive('id = ?', [id]);
    if (row.status === 'pending_admin') {
        sql.prepare("UPDATE QQBotBinding SET challenge_id = NULL WHERE id = ? AND status = 'pending' AND challenge_id = ?").run(row.binding_id, id);
    }
    return { status: withPollToken(id, token).status };
});

function bindingConflict(openid, qq) {
    const existing = verifiedByOpenid(openid);
    if (existing?.qq === qq) return COPY.bound;
    return existing || openidForQQ(qq) ? COPY.conflict : null;
}

function applyBinding(openid, qq, userId = null) {
    insertWhitelistNumbers([qq]);
    if (!userId) {
        const users = sql.prepare('SELECT id FROM User WHERE qq = ? LIMIT 2').all(qq);
        if (users.length !== 1) return null;
        userId = users[0].id;
    }
    sql.prepare('UPDATE User SET qq_openid = ? WHERE id = ?').run(openid, userId);
    return userId;
}

function createBinding(actor, qq, status, source, now, challengeId = null) {
    const { lastInsertRowid } = sql.prepare(`INSERT INTO QQBotBinding
        (openid, qq, status, source, group_openid, group_id, applicant_nickname, challenge_id, created_at, expires_at, decided_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(actor.openid, qq, status, source, actor.groupOpenid, actor.groupId,
        actor.nickname, challengeId, iso(now), status === 'pending' ? iso(now + DAY) : null, status === 'verified' ? iso(now) : null);
    return sql.prepare('SELECT * FROM QQBotBinding WHERE id = ?').get(lastInsertRowid);
}

function startReview(actor, qq, now, challenge = null) {
    let binding = sql.prepare("SELECT * FROM QQBotBinding WHERE openid = ? AND status = 'pending'").get(actor.openid);
    const alreadyPending = !!binding;
    if (binding && (!challenge || binding.challenge_id || binding.qq !== qq || binding.group_openid !== actor.groupOpenid)) {
        return { text: `你已有待核对的申请 #${binding.id}，请等管理员处理。` };
    }
    if (!binding) binding = createBinding(actor, qq, 'pending', 'review', now, challenge?.id);
    else sql.prepare('UPDATE QQBotBinding SET challenge_id = ? WHERE id = ?').run(challenge.id, binding.id);
    if (challenge) {
        sql.prepare(`UPDATE QQChallenge SET status = 'pending_admin', claimed_openid = ?, binding_id = ?, expires_at = ? WHERE id = ?`)
            .run(actor.openid, binding.id, binding.expires_at, challenge.id);
    }
    return { binding: alreadyPending && binding.card_message_id ? null : binding, text: challenge ? COPY.pending : null };
}

const claimBinding = sql.transaction((actor, input, now = Date.now()) => {
    expire(now);
    if (!BIND_CODE.test(input)) {
        const conflict = bindingConflict(actor.openid, input);
        return conflict ? { text: conflict } : startReview(actor, input, now);
    }
    const challenge = sql.prepare(`SELECT c.* FROM QQChallenge c JOIN User u ON u.id = c.user_id AND u.qq = c.qq
        WHERE c.purpose = 'bind' AND c.code_hash = ? AND c.status = 'waiting'`).get(hash('bind', input));
    if (!challenge) return { text: COPY.invalidCode };
    const conflict = bindingConflict(actor.openid, challenge.qq);
    if (conflict) return { text: conflict };
    // A previously submitted review can no longer change the result of a self-bind.
    const pending = sql.prepare("SELECT id FROM QQBotBinding WHERE openid = ? AND status = 'pending'").get(actor.openid);
    if (pending) {
        cancelActive('binding_id = ?', [pending.id]);
        sql.prepare("UPDATE QQBotBinding SET status = 'expired' WHERE id = ?").run(pending.id);
    }
    const binding = createBinding(actor, challenge.qq, 'verified', 'self', now, challenge.id);
    applyBinding(actor.openid, challenge.qq, challenge.user_id);
    sql.prepare(`UPDATE QQChallenge SET status = 'used', claimed_openid = ?, binding_id = ?, verified_at = ? WHERE id = ?`)
        .run(actor.openid, binding.id, iso(now), challenge.id);
    return { text: COPY.bindSuccess };
});

function verifyChallenge(id, binding, now) {
    sql.prepare(`UPDATE QQChallenge SET status = 'verified', claimed_openid = ?, binding_id = ?, verified_at = ?, expires_at = ?
        WHERE id = ? AND status IN ('waiting', 'pending_admin')`).run(binding.openid, binding.id, iso(now), iso(now + VERIFIED_TTL), id);
}

const claimReverse = sql.transaction((actor, purpose, code, now = Date.now()) => {
    expire(now);
    const recent = sql.prepare('SELECT COUNT(*) AS n FROM QQChallengeMiss WHERE openid = ? AND attempted_at > ?')
        .get(actor.openid, iso(now - HOUR));
    if (recent.n >= LIMITS.misses) return { text: COPY.tooManyMisses };
    const challenge = /^\d{6}$/.test(code) && sql.prepare("SELECT * FROM QQChallenge WHERE purpose = ? AND code_hash = ? AND status = 'waiting'")
        .get(purpose, hash('reverse', code));
    if (!challenge) {
        sql.prepare('INSERT INTO QQChallengeMiss VALUES (?, ?)').run(actor.openid, iso(now));
        return { text: COPY.invalidCode };
    }
    const binding = verifiedByOpenid(actor.openid);
    // An unbound sender binds first with `/绑定 QQ号`: that message stays in the group (only messages
    // carrying a code are recalled), so the admin can open its sender's profile to check the number.
    // The challenge stays waiting and can be claimed again once the binding is approved.
    if (!binding && purpose === 'register') {
        if (openidForQQ(challenge.qq)) return { text: COPY.conflict };
        return { text: COPY.bindFirst };
    }
    if (!binding || binding.qq !== challenge.qq) return { text: purpose === 'register' ? COPY.qqMismatch : COPY.resetUnbound };
    verifyChallenge(challenge.id, binding, now);
    return { text: purpose === 'register' ? COPY.verified : COPY.resetVerified };
});

function reviewActor(actor, now) {
    if (actor.via === 'web') return { allowed: true, userId: actor.userId };
    const user = sql.prepare(`SELECT u.id, u.admin_level FROM QQBotBinding b JOIN User u ON u.qq = b.qq
        WHERE b.openid = ? AND b.status = 'verified' LIMIT 2`).all(actor.openid);
    const role = actor.via === 'command' ? actor.role : sql.prepare(`SELECT role FROM QQBotGroupRole
        WHERE group_openid = ? AND member_openid = ? AND seen_at > ?`)
        .get(actor.groupOpenid, actor.openid, iso(now - 30 * DAY))?.role;
    const resident = user.length === 1 ? user[0] : null;
    return { allowed: ['owner', 'admin'].includes(role) || hasPermission(resident, 'manage_invites'), userId: resident?.id ?? null };
}

function buttonDenial(actor, id, now = Date.now()) {
    if (!reviewActor(actor, now).allowed) return COPY.forbidden;
    const binding = sql.prepare('SELECT openid FROM QQBotBinding WHERE id = ? AND group_openid = ?').get(id, actor.groupOpenid);
    return binding?.openid === actor.openid ? COPY.selfReview : null;
}

const decide = sql.transaction(({ actor, id, action, reason = null, now = Date.now() }) => {
    expire(now);
    const reviewer = reviewActor(actor, now);
    if (!reviewer.allowed || (action === 'revoke' && actor.via !== 'web')) throw new ChallengeError(403, 'forbidden', COPY.forbidden);
    const binding = sql.prepare('SELECT * FROM QQBotBinding WHERE id = ?').get(id);
    if (!binding || (actor.via !== 'web' && binding.group_openid !== actor.groupOpenid)) {
        throw new ChallengeError(404, 'binding_not_found', '找不到这条 QQ 绑定申请。');
    }
    if (actor.openid === binding.openid || (actor.userId && sql.prepare('SELECT 1 FROM User WHERE id = ? AND qq = ?').get(actor.userId, binding.qq))) {
        if (action !== 'revoke') throw new ChallengeError(403, 'self_review', COPY.selfReview);
    }
    const expected = action === 'revoke' ? 'verified' : 'pending';
    if (binding.status !== expected) throw new ChallengeError(409, 'binding_inactive', '该绑定状态已变更，请刷新后再试。');
    let userId = sql.prepare('SELECT id FROM User WHERE qq = ? LIMIT 1').get(binding.qq)?.id ?? null;
    if (action === 'approve') {
        const conflict = bindingConflict(binding.openid, binding.qq);
        if (conflict) throw new ChallengeError(409, 'binding_conflict', conflict);
        userId = applyBinding(binding.openid, binding.qq);
        if (binding.challenge_id) verifyChallenge(binding.challenge_id, binding, now);
    } else if (action === 'reject') {
        sql.prepare("UPDATE QQChallenge SET status = 'rejected' WHERE id = ? AND status = 'pending_admin'").run(binding.challenge_id);
    } else {
        sql.prepare('UPDATE User SET qq_openid = NULL WHERE qq_openid = ?').run(binding.openid);
        cancelActive('binding_id = ?', [binding.id]);
    }
    const status = { approve: 'verified', reject: 'rejected', revoke: 'revoked' }[action];
    sql.prepare(`UPDATE QQBotBinding SET status = ?, decided_by_openid = ?, decided_by_user_id = ?,
        decided_via = ?, reject_reason = ?, decided_at = ? WHERE id = ?`)
        .run(status, actor.openid ?? null, reviewer.userId, actor.via, reason, iso(now), id);
    insertAdminAction(reviewer.userId, `qq-binding-${action}`, userId,
        JSON.stringify({ binding_id: id, decided_by_openid: actor.openid ?? null, via: actor.via, reason }));
    return { status, text: action === 'approve' ? `已确认 #${id}：${binding.applicant_nickname} 绑定 QQ ${binding.qq}。` : `已驳回 #${id}。` };
});

function listBindings({ status, qq }) {
    housekeeping.immediate();
    return sql.prepare(`SELECT b.*, (SELECT GROUP_CONCAT(u.username, '、') FROM User u WHERE u.qq = b.qq) AS username
        FROM QQBotBinding b WHERE (? IS NULL OR b.status = ?) AND (? IS NULL OR b.qq = ?)
        ORDER BY b.id DESC`).all(status, status, qq, qq);
}

function recordCard(bindingId, messageId) {
    sql.prepare('UPDATE QQBotBinding SET card_message_id = ? WHERE id = ?').run(String(messageId), bindingId);
}

module.exports = {
    COPY, LIMITS, BIND_CODE, ChallengeError, verifiedByOpenid, openidForQQ, boundStatus, cancelAccountChallenges, buttonDenial,
    housekeeping: housekeeping.immediate, issueBindCode: issueBindCode.immediate, issueReverse: issueReverse.immediate,
    readReverse: readReverse.immediate, cancelReverse: cancelReverse.immediate, claimBinding: claimBinding.immediate,
    claimReverse: claimReverse.immediate, decide: decide.immediate, listBindings, recordCard
};
