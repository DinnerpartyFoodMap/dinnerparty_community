// getFreshLocation（打卡、到访推断取“此刻的位置”）：精度要求、INACCURATE、时间容差、安卓插件参数、精确权限；npm run test:platform
import assert from 'node:assert/strict';
import { getFreshLocation, LOCATION_ERROR } from '../../../src/platform/geolocation.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const NOW = 1_800_000_000_000;
const now = () => NOW;
// 伦敦在高德中国范围外，坐标不做 GCJ-02 转换
const browserFix = (accuracy, timestamp = NOW) => ({ coords: { longitude: -0.12, latitude: 51.5, accuracy }, timestamp });

function fakeBrowser({ permissionState = 'granted' } = {}) {
    const watches = new Map();
    const cleared = [];
    const listeners = new Set();
    const status = {
        state: permissionState,
        addEventListener: (type, listener) => listeners.add(listener),
        removeEventListener: (type, listener) => listeners.delete(listener)
    };
    let nextId = 1;
    const geolocation = {
        watchPosition(ok, err, options) {
            const id = nextId++;
            watches.set(id, { ok, err, options });
            return id;
        },
        clearWatch(id) {
            cleared.push(id);
            watches.delete(id);
        }
    };
    return {
        navigator: { geolocation, permissions: { query: async () => status } },
        watches,
        cleared,
        emit(position) { for (const watch of watches.values()) watch.ok(position); },
        fail(code, message) { for (const watch of watches.values()) watch.err({ code, message }); },
        grant() {
            status.state = 'granted';
            for (const listener of [...listeners]) listener();
        }
    };
}

function useNavigator(value) {
    Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true });
}

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

// ---- 网页 ----
try {
    // 不够准的位置不用，等到够准的那个；交出后停止持续定位
    {
        const browser = fakeBrowser();
        useNavigator(browser.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now });
        await sleep(0);
        assert.equal(browser.watches.size, 1);
        browser.emit(browserFix(80));
        browser.emit(browserFix(30));
        const fix = await pending;
        assert.equal(fix.accuracy, 30);
        assert.equal(fix.source, 'browser');
        await sleep(0);
        assert.deepEqual(browser.cleared, [1]);
    }

    // 等待期内只有不够准的位置：报 INACCURATE，带最好的一次精度和要求
    {
        const browser = fakeBrowser();
        useNavigator(browser.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 30, now });
        await sleep(0);
        browser.emit(browserFix(120));
        browser.emit(browserFix(80));
        await assert.rejects(pending, (error) => {
            assert.equal(error.code, LOCATION_ERROR.INACCURATE);
            assert.equal(error.accuracy, 80);
            assert.equal(error.required, 50);
            return true;
        });
    }

    // 没有精度的位置也算不够准，INACCURATE 不带数字
    {
        const browser = fakeBrowser();
        useNavigator(browser.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 30, now });
        await sleep(0);
        browser.emit(browserFix(undefined));
        await assert.rejects(pending, (error) => error.code === LOCATION_ERROR.INACCURATE && error.accuracy === null);
    }

    // 比手机时钟晚 3 秒以内也算新鲜，timestamp 压到当前时间；晚 5 秒、或超过 maxAge 的不用
    {
        const browser = fakeBrowser();
        useNavigator(browser.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, maxAge: 10000, timeout: 1000, now });
        await sleep(0);
        browser.emit(browserFix(20, NOW + 5000));
        browser.emit(browserFix(20, NOW - 10001));
        browser.emit(browserFix(25, NOW + 2000));
        const fix = await pending;
        assert.equal(fix.accuracy, 25);
        assert.equal(fix.timestamp, NOW);
    }
    {
        const browser = fakeBrowser();
        useNavigator(browser.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 30, now });
        await sleep(0);
        browser.emit(browserFix(20, NOW + 5000));
        await assert.rejects(pending, (error) => error.code === LOCATION_ERROR.POSITION_UNAVAILABLE, '只有时间不对的位置不报 INACCURATE');
    }

    // 浏览器错误按错误码归类：code 2（文字因浏览器而异）是暂时错误，继续等；code 1 立即失败
    {
        const browser = fakeBrowser();
        useNavigator(browser.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now });
        await sleep(0);
        browser.fail(2, 'Unknown error acquiring position');
        browser.emit(browserFix(10));
        assert.equal((await pending).accuracy, 10);
    }
    {
        const browser = fakeBrowser();
        useNavigator(browser.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now });
        await sleep(0);
        browser.fail(1, 'whatever the browser says');
        await assert.rejects(pending, (error) => error.code === LOCATION_ERROR.PERMISSION_DENIED);
    }

    // 不够准之后又来一个暂时错误：到期仍报 INACCURATE
    {
        const browser = fakeBrowser();
        useNavigator(browser.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 30, now });
        await sleep(0);
        browser.emit(browserFix(70));
        browser.fail(2, 'Position unavailable');
        await assert.rejects(pending, (error) => error.code === LOCATION_ERROR.INACCURATE && error.accuracy === 70);
    }

    // 授权弹窗答复之前不计时
    {
        const browser = fakeBrowser({ permissionState: 'prompt' });
        useNavigator(browser.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 30, now });
        await sleep(60);
        browser.grant();
        await sleep(10);
        browser.emit(browserFix(15));
        assert.equal((await pending).accuracy, 15);
    }

    // 被动取样（prompt: false）没有授权时不弹窗、直接报无权限
    {
        const browser = fakeBrowser({ permissionState: 'prompt' });
        useNavigator(browser.navigator);
        await assert.rejects(getFreshLocation({ now }), (error) => error.code === LOCATION_ERROR.PERMISSION_DENIED);
        assert.equal(browser.watches.size, 0);
    }
} finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
}

// ---- 安卓 / iOS：真实 Capacitor JS 代理，只替换 nativePromise / nativeCallback ----
{
    const nativeError = (code, data) => Object.assign(new Error(`native ${code}`), { code, data });
    const amapFix = (accuracy, timestamp = NOW) => ({ longitude: 116.397, latitude: 39.908, accuracy, coordType: 'GCJ02', locationType: 5, timestamp });
    const methods = ['checkPermissions', 'requestPermissions', 'getCurrentPosition', 'clearWatch'].map(name => ({ name, rtype: 'promise' }))
        .concat({ name: 'watchPosition', rtype: 'callback' });
    let permission = { location: 'granted', coarseLocation: 'granted' };
    let request = async () => assert.fail('getCurrentPosition not expected');
    let startWatch = () => assert.fail('watchPosition not expected');
    let nextWatch = 1;
    const requests = [];
    globalThis.window = globalThis;
    globalThis.androidBridge = {};
    globalThis.Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => (globalThis.androidBridge ? 'android' : 'ios'),
        PluginHeaders: [{ name: 'AMapLocation', methods }, { name: 'Geolocation', methods }],
        nativePromise: async (plugin, method, options) => {
            if (method === 'checkPermissions') return permission;
            if (method === 'requestPermissions') return permission;
            if (method === 'getCurrentPosition') {
                requests.push(options);
                return request(options);
            }
            if (method === 'clearWatch') return undefined;
            assert.fail(`Unexpected native method: ${plugin}.${method}`);
        },
        nativeCallback: (plugin, method, options, callback) => {
            const id = `watch-${nextWatch++}`;
            startWatch(options, callback);
            return id;
        }
    };

    // 安卓打卡：把精度要求和最大年龄交给插件，由插件持续取点
    request = async () => amapFix(30);
    const fix = await getFreshLocation({ prompt: true, maxAccuracy: 50, maxAge: 10000, timeout: 15000, now });
    assert.deepEqual(requests.at(-1), { timeout: 15000, maxAccuracy: 50, maxAge: 10000 });
    assert.equal(fix.accuracy, 30);
    assert.equal(fix.source, 'native');
    assert.equal(fix.timestamp, NOW);

    // 不要求精度（到访推断）时仍是一次单次定位，参数不变
    request = async () => amapFix(300);
    assert.equal((await getFreshLocation({ now })).accuracy, 300);
    assert.deepEqual(requests.at(-1), { timeout: 10000 });

    // 插件到期报 INACCURATE：最好的精度从 data 取；不知道时为 null
    request = async () => { throw nativeError('INACCURATE', { accuracy: 43.2, required: 50 }); };
    await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, now }), (error) => {
        assert.equal(error.code, LOCATION_ERROR.INACCURATE);
        assert.equal(error.accuracy, 43.2);
        assert.equal(error.required, 50);
        assert.ok(error.message.length > 0);
        return true;
    });
    request = async () => { throw nativeError('INACCURATE', { required: 50 }); };
    await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, now }), (error) => error.code === LOCATION_ERROR.INACCURATE && error.accuracy === null);

    // 高德与系统定位都没拿到位置：按高德错误归类，不是 INACCURATE
    request = async () => { throw nativeError('AMAP_13', { amapCode: 13 }); };
    await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, now }), (error) => error.code === LOCATION_ERROR.POSITION_UNAVAILABLE);

    // 插件到期才回结果：JS 的截止时间留了余量，不抢先报超时
    request = async () => { await sleep(80); throw nativeError('INACCURATE', { accuracy: 60 }); };
    await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 40, now }), (error) => error.code === LOCATION_ERROR.INACCURATE);

    // 插件给了旧位置（安全网）：不用
    request = async () => amapFix(20, NOW - 20000);
    await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, now }), (error) => error.code === LOCATION_ERROR.POSITION_UNAVAILABLE);

    // 只授予大致位置：报 PRECISE_DENIED，而不是“没有定位权限”
    permission = { location: 'denied', coarseLocation: 'granted' };
    await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, now }), (error) => error.code === LOCATION_ERROR.PRECISE_DENIED);
    permission = { location: 'denied', coarseLocation: 'denied' };
    await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, now }), (error) => error.code === LOCATION_ERROR.PERMISSION_DENIED);
    permission = { location: 'granted', coarseLocation: 'granted' };

    // iOS：不够准的位置之后来了暂时错误，到期仍报 INACCURATE
    delete globalThis.androidBridge;
    globalThis.webkit = { messageHandlers: { bridge: {} } };
    const iosFix = (accuracy) => ({ coords: { longitude: -0.12, latitude: 51.5, accuracy }, timestamp: NOW });
    startWatch = (options, callback) => {
        assert.equal(options.enableHighAccuracy, true);
        callback(iosFix(90));
        callback(null, { code: 'OS-PLUG-GLOC-0002', message: 'unavailable' });
    };
    await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 30, now }), (error) => error.code === LOCATION_ERROR.INACCURATE && error.accuracy === 90);
    startWatch = (options, callback) => callback(iosFix(12));
    assert.equal((await getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now })).accuracy, 12);
}

console.log('fresh location tests passed');
