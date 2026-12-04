// 群内反向验证（新客户端的注册 / 找回密码）：网页拿到一条指令，住民在饭联群里 @机器人 发出；
// 机器人确认后，轮询接口直接交回一个普通的 QQ 验证码，后面的短信、注册、找回密码接口照旧。
// 旧版客户端仍走 /users/verification-code（机器人私信验证码）。

export const GROUP_CHALLENGE_POLL_MS = 2000;
// 还在等住民发送或等管理员核对：继续轮询
export const ACTIVE_STATUSES = new Set(['waiting', 'pending_admin']);
// 这些状态下不会再变化，网页停止轮询，需要重新获取
export const FINISHED_STATUSES = new Set(['rejected', 'expired', 'cancelled', 'used']);

async function readJson(res) {
    try {
        const text = await res.text();
        return text ? JSON.parse(text) : {};
    } catch (e) {
        return {};
    }
}

/** POST /users/qq-challenge → { ok, status, data }；data 成功时为 { challengeId, pollToken, code, command, expiresIn, groupLabel }。 */
export async function createGroupChallenge(backendUrl, { qq, purpose }, { signal } = {}) {
    const res = await fetch(`${backendUrl}/users/qq-challenge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ qq, purpose }),
        cache: 'no-store',
        signal
    });
    return { ok: res.ok, status: res.status, data: await readJson(res) };
}

/** GET /users/qq-challenge/:id → { ok, status, data }；data 为 { status, expiresIn, verificationCode? }。 */
export async function pollGroupChallenge(backendUrl, challenge, { signal } = {}) {
    const res = await fetch(`${backendUrl}/users/qq-challenge/${encodeURIComponent(challenge.id)}`, {
        headers: { 'X-Poll-Token': challenge.pollToken },
        cache: 'no-store',
        signal
    });
    return { ok: res.ok, status: res.status, data: await readJson(res) };
}

/** 改了 QQ 号、切换标签或关闭面板时作废还没结束的挑战；失败不影响网页。 */
export function cancelGroupChallenge(backendUrl, challenge) {
    if (!challenge || FINISHED_STATUSES.has(challenge.status)) return;
    try {
        fetch(`${backendUrl}/users/qq-challenge/${encodeURIComponent(challenge.id)}`, {
            method: 'DELETE',
            headers: { 'X-Poll-Token': challenge.pollToken },
            keepalive: true
        }).catch(() => { });
    } catch (e) { /* 网页正在卸载 */ }
}
