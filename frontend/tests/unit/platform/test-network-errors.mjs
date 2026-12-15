import assert from 'node:assert/strict';
import { installNetworkErrorCopy, isNetworkError, toNetworkError } from '../../../src/platform/networkErrors.js';
import { t } from '../../../src/i18n/index.js';

const copy = t('common:error.network');
assert.ok(copy && !/Load failed|Failed to fetch/.test(copy), 'the network copy is localized');

const API = 'https://www.dinnerparty.cc/backend';
const install = (fetch, extra = {}) => {
    const target = { fetch };
    installNetworkErrorCopy({ target, origins: [API, 'https://www.dinnerparty.cc/_AMapService'], base: 'capacitor://localhost/', ...extra });
    return target;
};

// 断网：发往本站接口的 fetch TypeError 换成本地化文字，原始错误留在 cause，类型仍是 TypeError
{
    const original = new TypeError('Load failed');
    const target = install(async () => { throw original; });
    await assert.rejects(target.fetch(`${API}/places/1`), (error) => {
        assert.ok(error instanceof TypeError);
        assert.equal(error.message, copy);
        assert.equal(error.cause, original);
        assert.equal(isNetworkError(error), true);
        return true;
    });
    // Request / URL 对象同样识别
    await assert.rejects(target.fetch(new URL(`${API}/x`)), (error) => error.message === copy);
    await assert.rejects(target.fetch({ url: `${API}/x` }), (error) => error.message === copy);
}

// 第三方地址、本地文件不换（高德 SDK、小伙伴资源、相册文件的失败不是“网络连接失败”）
{
    const original = new TypeError('Load failed');
    const target = install(async () => { throw original; });
    for (const url of ['https://webapi.amap.com/maps?v=2.0', 'capacitor://localhost/_capacitor_file_/x.jpg', 'blob:capacitor://localhost/1', 'data:image/png;base64,AAA', '/img/add.png']) {
        await assert.rejects(target.fetch(url), (error) => error === original, url);
    }
}

// 主动取消、超时与其它错误原样抛出；signal 已取消时即使原因是 TypeError 也不换
{
    const abort = Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
    const aborted = install(async () => { throw abort; });
    await assert.rejects(aborted.fetch(`${API}/x`), (error) => error === abort);
    assert.equal(isNetworkError(abort), false);

    if (typeof DOMException === 'function') {
        const timeout = new DOMException('signal timed out', 'TimeoutError');
        const timedOut = install(async () => { throw timeout; });
        await assert.rejects(timedOut.fetch(`${API}/x`), (error) => error === timeout);
    }

    const reason = new TypeError('custom abort reason');
    const controller = new AbortController();
    controller.abort(reason);
    const withSignal = install(async () => { throw reason; });
    await assert.rejects(withSignal.fetch(`${API}/x`, { signal: controller.signal }), (error) => error === reason);
}

// HTTP 错误是正常的响应：不碰
{
    const response = { ok: false, status: 502 };
    const target = install(async () => response);
    assert.equal(await target.fetch(`${API}/x`), response);
}

// 参数与 this 原样交给原来的 fetch
{
    let seen = null;
    const target = install(function (...args) { seen = { self: this, args }; return Promise.resolve('ok'); });
    const init = { method: 'POST' };
    assert.equal(await target.fetch(`${API}/y`, init), 'ok');
    assert.equal(seen.self, target);
    assert.deepEqual(seen.args, [`${API}/y`, init]);
}

// 重复安装不会再包一层；已换过的错误不再换
{
    let calls = 0;
    const target = install(async () => { calls += 1; throw new TypeError('Failed to fetch'); });
    const first = target.fetch;
    installNetworkErrorCopy({ target, origins: [API] });
    assert.equal(target.fetch, first);
    await assert.rejects(target.fetch(`${API}/x`), (error) => error.message === copy && !(error.cause?.cause));
    assert.equal(calls, 1);
    const converted = toNetworkError(new TypeError('Load failed'));
    assert.equal(toNetworkError(converted), converted);
}

// 没有 fetch、没有可用的接口地址时什么都不做
{
    const fetch = async () => 'ok';
    const target = { fetch };
    installNetworkErrorCopy({ target, origins: ['', 'not a url'] , base: 'capacitor://localhost/' });
    assert.equal(target.fetch, fetch);
    installNetworkErrorCopy({ target: {} });
    installNetworkErrorCopy({ target: null });
}

console.log('Network error copy tests passed.');
