'use strict';

const { randomUUID } = require('node:crypto');
const { canonicalQuery, signRpcRequest } = require('./aliyunSms');

// 忽略参数刷新不可用时改按 URL 刷新：站点套餐没有这类额度返回 QuotaExceeded，取值写法不对返回 InvalidType
const FALLBACK_CODES = new Set(['QuotaExceeded', 'InvalidType']);
// 按 URL 刷新一次最多提交的地址数（接口上限）
const MAX_FILES = 1000;

function readConfig(env = process.env) {
    const siteId = String(env.ESA_SITE_ID || '').trim();
    const ownId = String(env.ESA_ACCESS_KEY_ID || '').trim();
    const ownSecret = String(env.ESA_ACCESS_KEY_SECRET || '').trim();
    const accessKeyId = ownId || ownSecret ? ownId : String(env.OSS_ACCESS_KEY_ID || '').trim();
    const accessKeySecret = ownId || ownSecret ? ownSecret : String(env.OSS_ACCESS_KEY_SECRET || '').trim();
    const endpoint = String(env.ESA_ENDPOINT || 'esa.cn-hangzhou.aliyuncs.com').trim();
    return { siteId, accessKeyId, accessKeySecret, endpoint, configured: /^[1-9]\d*$/.test(siteId) && Boolean(accessKeyId && accessKeySecret) };
}

function checkedUrl(url, { keepQuery = false } = {}) {
    const target = new URL(url);
    if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) throw new Error('请提供公开图片的 HTTP(S) 地址');
    if (!keepQuery) target.search = '';
    target.hash = '';
    return keepQuery ? `${target.origin}${target.pathname}${target.search}` : target.href;
}

/** 忽略参数刷新：一次清掉这张图的原图和所有带参数的缩略图。 */
function purgeParams(siteId, url) {
    return {
        // 接口的取值表写作全小写 ignoreparams；驼峰写法会被拒绝（InvalidType）
        Action: 'PurgeCaches', Version: '2024-09-10', SiteId: siteId, Type: 'ignoreparams',
        Content: JSON.stringify({ IgnoreParams: [checkedUrl(url)] }), Force: 'true'
    };
}

/** 按 URL 刷新：原图加上调用方给出的缩略图地址（保留查询参数，与浏览器请求的地址一致）。 */
function filePurgeParams(siteId, urls) {
    const files = [...new Set(urls.map((url) => checkedUrl(url, { keepQuery: true })))].slice(0, MAX_FILES);
    return { Action: 'PurgeCaches', Version: '2024-09-10', SiteId: siteId, Type: 'file', Content: JSON.stringify({ Files: files }) };
}

async function send(purge, config) {
    const params = {
        ...purge, AccessKeyId: config.accessKeyId, Format: 'JSON',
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
        throw Object.assign(new Error(`ESA PurgeCaches 失败：${code}`), { code });
    }
    return body.TaskId;
}

/**
 * 刷新一张图在 ESA 上的缓存。先用忽略参数刷新；不可用时按 URL 刷新原图和 variants。
 * 未配置时返回 null，成功返回 { taskId, type }。
 */
async function purgeImage(url, { variants = [], config = readConfig() } = {}) {
    if (!config.configured) return null;
    try {
        return { taskId: await send(purgeParams(config.siteId, url), config), type: 'ignoreparams' };
    } catch (error) {
        if (!FALLBACK_CODES.has(error.code)) throw error;
    }
    return { taskId: await send(filePurgeParams(config.siteId, [url, ...variants]), config), type: 'file' };
}

module.exports = { readConfig, purgeParams, filePurgeParams, purgeImage };
