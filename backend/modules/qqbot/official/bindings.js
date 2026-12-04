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
    bound: '你已经绑定好了，不用再绑。直接用指令就行，发送 /帮助 查看全部指令。',
    conflict: '绑不上：你或这个 QQ 号已经绑定过了，群里不能改绑。\n要改绑，请找网站管理员先解绑，再重新绑定。',
    bindSuccess: '✅ 绑定成功。现在可以用全部指令了，发送 /帮助 查看。',
    bindRequired: '先绑定 QQ，才能用指令。二选一：\n1. 已注册：在网站「住民设置 → QQ 机器人」拿绑定码，@我 发送 /绑定 绑定码，马上生效\n2. 不方便登录网站：@我 发送 /绑定 你的QQ号，等群管理员核对',
    verified: '✅ 验证通过。回网页继续，验证码已经自动填好。',
    pending: '收到。第一次验证要等群管理员核对你的 QQ 号。核对通过后网页会自动继续，不用再发。',
    qqMismatch: '对不上：网页上填的 QQ 号，和你在群里绑定的 QQ 号不是同一个。\n回网页把 QQ 号改成你绑定的那个，再点「重新获取」。',
    invalidCode: '这个码不对，或者已经过期（10 分钟有效）。\n回网页点「重新获取」，再发新的那条。',
    resetVerified: '✅ 找回密码验证通过。回网页设置新密码。\n⚠️ 如果不是你本人在找回密码，马上联系管理员。',
    resetUnbound: '找回密码前，要先绑定 QQ：\n1. @我 发送 /绑定 你的QQ号\n2. 等群管理员点「确认绑定」\n3. 再发一次网页上的 /找回密码 指令（10 分钟有效，过期就回网页点「重新获取」）',
    bindFirst: '第一次验证，要先绑定 QQ：\n1. @我 发送 /绑定 你的QQ号（只写 QQ 号，不带验证码）\n2. 等群管理员点「确认绑定」\n3. 再发一次网页上的 /验证 指令（10 分钟有效，过期就回网页点「重新获取」）',
    slashOnly: '我的指令用 / 开头，例如 /随机、/查询 鱼粥。发送 /帮助 查看全部指令。',
    forbidden: '只有群主或群管理员能审批。\n点按钮没反应时，改发「/通过 申请编号」，例如 /通过 27。',
    selfReview: '不能审批自己的绑定申请，请换一位管理员。',
    tooManyMisses: '错的次数太多了，先停一下，最多 1 小时后再试。'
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

function applyBinding(openid, qq, userId = null, { addToWhitelist = true } = {}) {
    if (addToWhitelist) insertWhitelistNumbers([qq]);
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
        return { text: `你已经提交过申请 #${binding.id}，正在等群管理员核对，不用重复发。` };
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
        WHERE id = ? AND status IN ('waiting', 'pending_admin') AND expires_at > ?`)
        .run(binding.openid, binding.id, iso(now), iso(now + VERIFIED_TTL), id, iso(now));
}

function verifiedMatch(openid, qq) {
    const binding = verifiedByOpenid(openid);
    if (binding) return { outcome: binding.qq === qq ? 'agree' : 'disagree', binding };
    if (openidForQQ(qq)) return { outcome: 'disagree' };
    return null;
}

const writeMatch = sql.transaction((actor, qq, now, observe) => {
    const existing = verifiedMatch(actor.openid, qq);
    if (existing) return existing;
    if (sql.prepare("SELECT 1 FROM QQBotBinding WHERE status = 'revoked' AND (openid = ? OR qq = ?) LIMIT 1").get(actor.openid, qq)) {
        return { outcome: 'skipped_revoked' };
    }
    if (sql.prepare("SELECT 1 FROM QQBotBinding WHERE status = 'rejected' AND openid = ? AND qq = ? LIMIT 1").get(actor.openid, qq)) {
        return { outcome: 'skipped_rejected' };
    }
    // Apply the same expiry check in observe mode without running write-side housekeeping.
    const pending = sql.prepare(`SELECT * FROM QQBotBinding WHERE openid = ? AND status = 'pending'
        AND (expires_at IS NULL OR expires_at > ?)`).get(actor.openid, iso(now));
    if (pending && pending.qq !== qq) return { outcome: 'pending_mismatch' };
    if (observe) return { outcome: pending ? 'would_approve_pending' : 'would_bind' };

    const outcome = pending ? 'approved_pending' : 'bound';
    const binding = pending ? sql.prepare(`UPDATE QQBotBinding SET status = 'verified', decided_via = 'napcat_match',
        decided_at = ? WHERE id = ? RETURNING *`).get(iso(now), pending.id)
        : createBinding(actor, qq, 'verified', 'napcat_match', now);
    if (binding.challenge_id) verifyChallenge(binding.challenge_id, binding, now);
    const userId = applyBinding(actor.openid, qq, null, { addToWhitelist: false });
    insertAdminAction(null, 'qq-binding-auto', userId, JSON.stringify({ binding_id: binding.id, group_id: actor.groupId, outcome }));
    return { outcome, binding };
});

function bindByMatch(actor, qq, now = Date.now(), { observe = false } = {}) {
    qq = String(qq);
    try {
        return observe ? writeMatch(actor, qq, now, true) : writeMatch.immediate(actor, qq, now, false);
    } catch (error) {
        if (error.code !== 'SQLITE_CONSTRAINT_UNIQUE') throw error;
        return verifiedMatch(actor.openid, qq) || { outcome: 'disagree' };
    }
}

const claimReverse = sql.transaction((actor, purpose, code, now = Date.now(), { allowAutoApproved = false } = {}) => {
    expire(now);
    const recent = sql.prepare('SELECT COUNT(*) AS n FROM QQChallengeMiss WHERE openid = ? AND attempted_at > ?')
        .get(actor.openid, iso(now - HOUR));
    if (recent.n >= LIMITS.misses) return { text: COPY.tooManyMisses };
    const codeHash = /^\d{6}$/.test(code) ? hash('reverse', code) : null;
    const challenge = codeHash && sql.prepare("SELECT * FROM QQChallenge WHERE purpose = ? AND code_hash = ? AND status = 'waiting'")
        .get(purpose, codeHash);
    const success = purpose === 'register' ? COPY.verified : COPY.resetVerified;
    if (!challenge) {
        // Auto-approval may have verified the linked challenge while this command was queued.
        const autoVerified = allowAutoApproved && codeHash && sql.prepare(`SELECT 1 FROM QQBotBinding b JOIN QQChallenge c ON c.id = b.challenge_id
            WHERE b.status = 'verified' AND b.decided_via = 'napcat_match' AND b.openid = ?
                AND c.binding_id = b.id AND c.claimed_openid = b.openid AND c.qq = b.qq
                AND c.purpose = ? AND c.code_hash = ? AND c.status = 'verified'`).get(actor.openid, purpose, codeHash);
        if (autoVerified) return { text: success };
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
    if (!binding) return { text: COPY.resetUnbound };
    if (binding.qq !== challenge.qq) return { text: COPY.qqMismatch };
    verifyChallenge(challenge.id, binding, now);
    return { text: success };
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
    const nickname = binding.applicant_nickname;
    return { status, text: {
        approve: `✅ 已确认 #${id}：${nickname}（QQ ${binding.qq}）绑定成功，现在可以用全部指令了。\n正在网页上注册或找回密码的话，再发一次网页上的那条指令。`,
        reject: `已驳回 #${id}：QQ 号没有核对通过。\n${nickname} 请检查 QQ 号，再发一次 /绑定 你的QQ号。`,
        revoke: `已解绑 #${id}。`
    }[action] };
});

function listBindings({ status = null, qq = null, auto = false }) {
    housekeeping.immediate();
    return sql.prepare(`SELECT b.*, (SELECT GROUP_CONCAT(u.username, '、') FROM User u WHERE u.qq = b.qq) AS username
        FROM QQBotBinding b WHERE (? IS NULL OR b.status = ?) AND (? IS NULL OR b.qq = ?)
        AND (? = 0 OR b.source = 'napcat_match' OR b.decided_via = 'napcat_match')
        ORDER BY b.id DESC`).all(status, status, qq, qq, auto ? 1 : 0);
}

function recordCard(bindingId, messageId) {
    sql.prepare('UPDATE QQBotBinding SET card_message_id = ? WHERE id = ?').run(String(messageId), bindingId);
}

module.exports = {
    COPY, LIMITS, BIND_CODE, ChallengeError, verifiedByOpenid, openidForQQ, boundStatus, cancelAccountChallenges, buttonDenial,
    housekeeping: housekeeping.immediate, issueBindCode: issueBindCode.immediate, issueReverse: issueReverse.immediate,
    readReverse: readReverse.immediate, cancelReverse: cancelReverse.immediate, claimBinding: claimBinding.immediate,
    claimReverse: claimReverse.immediate, decide: decide.immediate, bindByMatch, listBindings, recordCard
};
