const { EventEmitter } = require('node:events');
const API = 'https://api.sgroup.qq.com';
const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const MEMBER_INTENT = 1 << 24;
const REQUIRED_INTENTS = (1 << 25) | (1 << 26);
const FATAL_CLOSE = new Set([4004, 4914, 4915]);

function redact(value) {
    return String(value || '').replace(/[a-z\d_-]{20,}/gi, (id) => `${id.slice(0, 8)}…`)
        .replace(/\b\d{5,15}\b/g, (qq) => `${qq.slice(0, 2)}****${qq.slice(-2)}`).slice(0, 500);
}

function redactCredentials(value, credentials) {
    const secrets = credentials.filter((secret) => typeof secret === 'string' && secret).sort((a, b) => b.length - a.length);
    return typeof value === 'string' ? secrets.reduce((text, secret) => text.replaceAll(secret, '[REDACTED]'), value) : value;
}

function safeOfficialError(error, ...credentials) {
    const source = error instanceof Error ? error : new Error(String(error));
    const message = redactCredentials(source.message, credentials);
    const stack = redactCredentials(source.stack, credentials);
    const name = redactCredentials(source.name, credentials);
    const code = redactCredentials(source.code, credentials);
    if (message === source.message && stack === source.stack && name === source.name && code === source.code) return source;
    return Object.assign(new Error(message), { stack, name, code, status: source.status || source.statusCode });
}

class OfficialClient extends EventEmitter {
    constructor({ appId, appSecret, logger, fetchImpl = fetch, WebSocketImpl = WebSocket, reconnectMs = 1000 }) {
        super();
        Object.assign(this, { appId, appSecret, logger, fetchImpl, WebSocketImpl, reconnectMs });
        this.connected = false;
        this.stopped = true;
        this.intents = REQUIRED_INTENTS | MEMBER_INTENT;
        this.backoff = reconnectMs;
        this.seq = null;
    }

    async fetchJson(url, options, { logPath, sending = false, timeout = 10000 } = {}) {
        let response;
        let data;
        try {
            response = await this.fetchImpl(url, { ...options, signal: AbortSignal.timeout(timeout), redirect: 'error' });
            const body = await response.text();
            data = body ? JSON.parse(body) : {};
        } catch {
            this.logger.warn('QQ 官方机器人请求失败', { event: 'qqbot.official.rest_failed', path: logPath,
                code: 'network_error', message: '请求中断或响应无法解析' });
            throw Object.assign(new Error('QQ 请求中断或响应无法解析'), { code: 'network_error', outcomeUnknown: sending });
        }
        if (!response.ok || (data?.code != null && Number(data.code) !== 0)) {
            const platformCode = String(data?.code ?? response.status);
            const credentials = [this.appSecret, options.headers.Authorization?.slice('QQBot '.length)];
            const message = platformCode === '40034105' ? '群主未打开主动推送' :
                redact(redactCredentials(data?.message, credentials)) || 'QQ 请求失败';
            const traceId = data?.trace_id || response.headers.get('x-tps-trace-id') || '';
            this.logger.warn('QQ 官方机器人 REST 返回错误', { event: 'qqbot.official.rest_failed', path: logPath,
                code: redactCredentials(platformCode, credentials), message, trace_id: redactCredentials(String(traceId), credentials).slice(0, 128) });
            throw Object.assign(new Error(message), { platformCode, httpStatus: response.status,
                code: platformCode === '40034105' ? 'push_disabled' : 'failed',
                outcomeUnknown: sending && response.status >= 500 });
        }
        return data;
    }

    async token() {
        if (this.accessToken && Date.now() < this.refreshAt) return this.accessToken;
        if (!this.tokenRequest) {
            this.tokenRequest = this.fetchJson(TOKEN_URL, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ appId: this.appId, clientSecret: this.appSecret })
            }, { logPath: 'token' }).then((data) => {
                const seconds = Number(data.expires_in);
                if (!data.access_token || !Number.isFinite(seconds) || seconds <= 0) throw new Error('QQ 令牌响应无效');
                this.accessToken = data.access_token;
                this.refreshAt = Date.now() + (seconds - Math.min(60, seconds / 2)) * 1000;
                this.scheduleTokenRefresh(this.refreshAt - Date.now() + 5);
                return this.accessToken;
            }).finally(() => { this.tokenRequest = null; });
        }
        return this.tokenRequest;
    }

    scheduleTokenRefresh(delay) {
        clearTimeout(this.tokenTimer);
        if (this.stopped) return;
        this.tokenTimer = setTimeout(() => {
            this.token().catch(() => this.scheduleTokenRefresh(10000));
        }, delay);
        this.tokenTimer.unref?.();
    }

    async rest(method, path, body, options) {
        const token = await this.token();
        const headers = { Authorization: `QQBot ${token}`, 'X-Union-Appid': this.appId };
        if (body) headers['Content-Type'] = 'application/json';
        try {
            return await this.fetchJson(`${API}${path}`, { method, headers, body: body && JSON.stringify(body) }, options);
        } catch (error) {
            if (error.httpStatus === 401) this.refreshAt = 0;
            throw error;
        }
    }

    async sendGroup(group, payload) {
        const result = await this.rest('POST', `/v2/groups/${encodeURIComponent(group)}/messages`, payload,
            { logPath: 'group/messages', sending: true });
        if (!result?.id) throw Object.assign(new Error('QQ 未返回发送编号'), { outcomeUnknown: true });
        return result;
    }

    async sendImage(group, url, reference = {}) {
        const result = await this.rest('POST', `/v2/groups/${encodeURIComponent(group)}/files`,
            { file_type: 1, url, srv_send_msg: false }, { logPath: 'group/files' });
        if (!result?.file_info) throw new Error('QQ 未返回图片编号');
        return this.sendGroup(group, { ...reference, msg_type: 7, media: { file_info: result.file_info } });
    }

    /** Recalls a group message (the bot's own, or a member's when the bot is a group admin; within 2 minutes). */
    recallGroup(group, messageId) {
        return this.rest('DELETE', `/v2/groups/${encodeURIComponent(group)}/messages/${encodeURIComponent(messageId)}`, null,
            { logPath: 'group/recall', timeout: 5000 });
    }

    ack(interactionId, code) {
        return this.rest('PUT', `/interactions/${encodeURIComponent(interactionId)}`, { code }, { logPath: 'interactions', timeout: 2500 });
    }

    start() {
        if (!this.stopped) return;
        this.stopped = false;
        if (this.accessToken) this.scheduleTokenRefresh(Math.max(1, this.refreshAt - Date.now() + 5));
        this.connect();
    }

    stop() {
        this.stopped = true;
        this.connected = false;
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
        clearTimeout(this.tokenTimer);
        clearTimeout(this.helloTimer);
        clearInterval(this.heartbeat);
        const ws = this.ws;
        this.ws = null;
        ws?.close();
    }

    schedule() {
        if (this.stopped || this.retryTimer) return;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.connect();
        }, this.backoff);
        this.retryTimer.unref?.();
        this.backoff = Math.min(this.backoff * 2, 60000);
    }

    async connect() {
        if (this.stopped || this.ws || this.connecting) return;
        this.connecting = true;
        try {
            const gateway = await this.rest('GET', '/gateway', null, { logPath: 'gateway' });
            if (this.stopped) return;
            const url = new URL(gateway.url);
            if (url.protocol !== 'wss:') throw new Error('QQ 网关地址无效');
            const ws = new this.WebSocketImpl(url.href);
            this.ws = ws;
            this.helloTimer = setTimeout(() => ws.close(), 20000);
            this.helloTimer.unref?.();
            ws.onmessage = ({ data }) => {
                if (this.ws !== ws || this.stopped) return;
                this.onFrame(ws, data).catch(() => {
                    this.logger.warn('QQ 官方机器人处理网关消息失败', { event: 'qqbot.official.frame_failed' });
                    if (this.ws === ws) ws.close();
                });
            };
            ws.onerror = () => {
                this.logger.warn('QQ 官方机器人网关连接异常', { event: 'qqbot.official.socket_error' });
                if (this.ws === ws) ws.close();
            };
            ws.onclose = ({ code }) => {
                if (this.ws !== ws) return;
                this.ws = null;
                this.connected = false;
                clearTimeout(this.helloTimer);
                clearInterval(this.heartbeat);
                if (code === 4014) {
                    if (!(this.intents & MEMBER_INTENT)) this.stopped = true;
                    this.intents &= ~MEMBER_INTENT;
                    this.clearSession();
                }
                if ([4007, 4009].includes(code)) this.clearSession();
                if (FATAL_CLOSE.has(code)) this.stopped = true;
                if (this.stopped) clearTimeout(this.tokenTimer);
                this.logger.warn('QQ 官方机器人网关连接关闭', { event: 'qqbot.official.disconnected', code, stopped: this.stopped });
                this.schedule();
            };
        } catch (error) {
            this.logger.warn('QQ 官方机器人网关暂不可用', {
                event: 'qqbot.official.connect_failed', error: safeOfficialError(error, this.appSecret, this.accessToken)
            });
            this.schedule();
        } finally {
            this.connecting = false;
        }
    }

    clearSession() {
        this.sessionId = null;
        this.seq = null;
    }

    async onFrame(ws, raw) {
        const frame = JSON.parse(raw);
        if (frame.s != null) this.seq = frame.s;
        const send = (op, d) => ws.send(JSON.stringify({ op, d }));
        if (frame.op === 10) {
            clearTimeout(this.helloTimer);
            this.helloTimer = setTimeout(() => ws.close(), 20000);
            this.helloTimer.unref?.();
            clearInterval(this.heartbeat);
            const interval = Number(frame.d?.heartbeat_interval);
            if (!Number.isFinite(interval) || interval <= 0) return ws.close();
            this.awaitingHeartbeat = false;
            this.heartbeat = setInterval(() => {
                if (this.awaitingHeartbeat) return ws.close();
                this.awaitingHeartbeat = true;
                send(1, this.seq);
            }, interval);
            this.heartbeat.unref?.();
            const token = `QQBot ${await this.token()}`;
            if (this.ws !== ws) return;
            if (this.sessionId && this.seq != null) send(6, { token, session_id: this.sessionId, seq: this.seq });
            else send(2, { token, intents: this.intents, shard: [0, 1], properties: {} });
        } else if (frame.op === 11) {
            this.awaitingHeartbeat = false;
        } else if (frame.op === 1) {
            send(1, this.seq);
        } else if (frame.op === 7 || frame.op === 9) {
            if (frame.op === 9 && frame.d !== true) this.clearSession();
            this.connected = false;
            ws.close();
        } else if (frame.op === 0) {
            if (frame.t === 'READY' || frame.t === 'RESUMED') {
                clearTimeout(this.helloTimer);
                if (frame.t === 'READY') this.sessionId = frame.d?.session_id;
                this.connected = true;
                this.backoff = this.reconnectMs;
                this.emit('ready');
            } else {
                this.emit('dispatch', frame);
            }
        }
    }
}

module.exports = { OfficialClient, safeOfficialError };
