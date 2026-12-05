'use strict';

const { randomUUID } = require('node:crypto');
const { canonicalQuery, signRpcRequest } = require('./aliyunSms');

function readConfig(env = process.env) {
    const siteId = String(env.ESA_SITE_ID || '').trim();
    const ownId = String(env.ESA_ACCESS_KEY_ID || '').trim();
    const ownSecret = String(env.ESA_ACCESS_KEY_SECRET || '').trim();
    const accessKeyId = ownId || ownSecret ? ownId : String(env.OSS_ACCESS_KEY_ID || '').trim();
    const accessKeySecret = ownId || ownSecret ? ownSecret : String(env.OSS_ACCESS_KEY_SECRET || '').trim();
    const endpoint = String(env.ESA_ENDPOINT || 'esa.cn-hangzhou.aliyuncs.com').trim();
    return { siteId, accessKeyId, accessKeySecret, endpoint, configured: /^[1-9]\d*$/.test(siteId) && Boolean(accessKeyId && accessKeySecret) };
}

function purgeParams(siteId, url) {
    const target = new URL(url);
    if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) throw new Error('请提供公开图片的 HTTP(S) 地址');
    target.search = '';
    target.hash = '';
    return {
        // 接口的取值表写作全小写 ignoreparams；驼峰写法会被拒绝（InvalidType）
        Action: 'PurgeCaches', Version: '2024-09-10', SiteId: siteId, Type: 'ignoreparams',
        Content: JSON.stringify({ IgnoreParams: [target.href] }), Force: 'true'
    };
}

async function purgeImage(url, config = readConfig()) {
    if (!config.configured) return null;
    const params = {
        ...purgeParams(config.siteId, url), AccessKeyId: config.accessKeyId, Format: 'JSON',
        SignatureMethod: 'HMAC-SHA1', SignatureVersion: '1.0', SignatureNonce: randomUUID(),
        Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    };
    params.Signature = signRpcRequest('POST', params, config.accessKeySecret);
    const endpoint = new URL(config.endpoint.includes('://') ? config.endpoint : `https://${config.endpoint}`);
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname);
    if ((endpoint.protocol !== 'https:' && !(loopback && endpoint.protocol === 'http:')) || endpoint.username || endpoint.password) {
        throw new Error('ESA_ENDPOINT 必须使用 HTTPS');
    }
    const response = await fetch(`${endpoint.origin}/?${canonicalQuery(params)}`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000), headers: { Accept: 'application/json' }
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || typeof body.TaskId !== 'string' || !body.TaskId) {
        const code = typeof body.Code === 'string' ? body.Code : `HTTP_${response.status}`;
        throw new Error(`ESA PurgeCaches 失败：${code}`);
    }
    return body.TaskId;
}

module.exports = { readConfig, purgeParams, purgeImage };
