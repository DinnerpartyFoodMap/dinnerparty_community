// getFreshLocation 验收：网页 / 安卓 / iOS 的精度、时间、错误归类、权限与插件参数（2026-12-11 打卡改版）。
// 纯 Node 脚本：网页用假的 navigator.geolocation，App 用真实的 Capacitor JS 代理、只替换 nativePromise / nativeCallback。
// 运行：node --import ./scripts/support/json-modules.mjs --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/unit/platform/test-fresh-location-acceptance.mjs
import assert from 'node:assert/strict';
import { getFreshLocation, LOCATION_ERROR } from '../../../src/platform/geolocation.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const NOW = 1_900_000_000_000;
const now = () => NOW;
// 伦敦在高德中国范围外，坐标不做 GCJ-02 转换
const browserFix = (accuracy, timestamp = NOW) => ({ coords: { longitude: -0.12, latitude: 51.5, accuracy }, timestamp });
const browser = (options = {}) => fakeBrowser(options);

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
        },
        getCurrentPosition() {
            assert.fail('getFreshLocation 的网页分支应使用 watchPosition，而不是单次定位');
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
    // 等待期内不合格的位置跳过，直到第一个合格位置；拿到后停止持续定位
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now });
        await sleep(0);
        assert.equal(fake.watches.size, 1, '持续定位直到拿到合格位置');
        fake.emit(browserFix(80));
        fake.emit(browserFix(30));
        const fix = await pending;
        assert.equal(fix.accuracy, 30);
        assert.equal(fix.source, 'browser');
        assert.equal(fix.coordSystem, 'GCJ-02');
        assert.equal(fix.timestamp, NOW);
        await sleep(0);
        assert.deepEqual(fake.cleared, [1], '交出位置后释放 watch');
    }

    // 精度正好等于 maxAccuracy 合格；略差一点就不合格
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now });
        await sleep(0);
        assert.equal(fake.watches.values().next().value.options.enableHighAccuracy, true);
        fake.emit(browserFix(50));
        assert.equal((await pending).accuracy, 50, '精度 50 米算合格');
    }
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 30, now });
        await sleep(0);
        fake.emit(browserFix(50.0001));
        await assert.rejects(pending, (error) => {
            assert.equal(error.code, LOCATION_ERROR.INACCURATE);
            assert.equal(error.accuracy, 50.0001);
            assert.equal(error.required, 50);
            return true;
        });
    }

    // 没有精度也算不够准；error.accuracy 取收到过的最好精度，都没有精度时为 null
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 30, now });
        await sleep(0);
        fake.emit(browserFix(undefined));
        await assert.rejects(pending, (error) => error.code === LOCATION_ERROR.INACCURATE && error.accuracy === null);
    }
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 30, now });
        await sleep(0);
        fake.emit(browserFix(120));
        fake.emit(browserFix(undefined));
        await assert.rejects(pending, (error) => error.accuracy === 120, '后来的无精度位置不覆盖已知的最好精度');
    }

    // 不够准之后来了暂时错误：最终仍是 INACCURATE（暂时错误不改变结果）
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 30, now });
        await sleep(0);
        fake.emit(browserFix(70));
        fake.fail(2, 'Unknown error acquiring position');
        await assert.rejects(pending, (error) => {
            assert.equal(error.code, LOCATION_ERROR.INACCURATE, '暂时错误不覆盖 INACCURATE');
            assert.equal(error.accuracy, 70);
            return true;
        });
    }

    // 只有时间不对的位置：不报 INACCURATE
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 30, now });
        await sleep(0);
        fake.emit(browserFix(20, NOW + 5000));
        fake.emit(browserFix(20, NOW - 20000));
        await assert.rejects(pending, (error) => error.code === LOCATION_ERROR.POSITION_UNAVAILABLE);
    }

    // 时间：比 now 晚 ≤ 3000 毫秒算新鲜，交出时 timestamp = min(位置时间, now)
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now });
        await sleep(0);
        fake.emit(browserFix(25, NOW + 3000));
        const fix = await pending;
        assert.equal(fix.accuracy, 25);
        assert.equal(fix.timestamp, NOW, '晚 3 秒以内的位置时间压到当前时间');
    }
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now });
        await sleep(0);
        fake.emit(browserFix(10, NOW + 3001));
        fake.emit(browserFix(12, NOW - 1000));
        const fix = await pending;
        assert.equal(fix.accuracy, 12, '晚 3001 毫秒的位置不用');
        assert.equal(fix.timestamp, NOW - 1000, '过去的位置保留原来的时间');
    }

    // maxAge 边界：正好 maxAge 可用，早 1 毫秒不用
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, maxAge: 10000, timeout: 1000, now });
        await sleep(0);
        fake.emit(browserFix(20, NOW - 10001));
        fake.emit(browserFix(21, NOW - 10000));
        assert.equal((await pending).accuracy, 21, 'now − maxAge 的位置仍可用');
    }

    // 默认 maxAge 为 15 秒
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now });
        await sleep(0);
        fake.emit(browserFix(20, NOW - 15001));
        fake.emit(browserFix(22, NOW - 15000));
        assert.equal((await pending).accuracy, 22);
    }

    // 不要求精度（默认 maxAccuracy = Infinity）时任何精度都收
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, timeout: 1000, now });
        await sleep(0);
        fake.emit(browserFix(500));
        assert.equal((await pending).accuracy, 500);
    }

    // 浏览器错误码：1 立即无权限；2 继续等（不看消息文字）；3 超时
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now });
        await sleep(0);
        fake.fail(1, 'User denied Geolocation');
        await assert.rejects(pending, (error) => error.code === LOCATION_ERROR.PERMISSION_DENIED);
    }
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now });
        await sleep(0);
        fake.fail(2, 'Killed by the browser (text varies)');
        fake.emit(browserFix(10));
        assert.equal((await pending).accuracy, 10, 'code 2 是暂时错误，继续等待');
    }
    {
        const fake = browser();
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now });
        await sleep(0);
        fake.fail(3, 'Timeout expired');
        await assert.rejects(pending, (error) => error.code === LOCATION_ERROR.TIMEOUT);
    }

    // 授权弹窗答复前不计时；答复后才开始计时并接收位置
    {
        const fake = browser({ permissionState: 'prompt' });
        useNavigator(fake.navigator);
        let settled = false;
        const pending = getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 20, now });
        pending.then(() => { settled = true; }, () => { settled = true; });
        await sleep(80);
        assert.equal(settled, false, '授权等待时间不计入 timeout');
        fake.grant();
        await sleep(0);
        fake.emit(browserFix(15));
        assert.equal((await pending).accuracy, 15);
    }

    // prompt: false 且未授权：不开启定位，直接 PERMISSION_DENIED
    {
        const fake = browser({ permissionState: 'prompt' });
        useNavigator(fake.navigator);
        await assert.rejects(getFreshLocation({ now }), (error) => error.code === LOCATION_ERROR.PERMISSION_DENIED);
        assert.equal(fake.watches.size, 0, '未授权且不弹窗时不开启 watchPosition');
    }

    // prompt: false 但已授权：照常定位
    {
        const fake = browser({ permissionState: 'granted' });
        useNavigator(fake.navigator);
        const pending = getFreshLocation({ prompt: false, maxAccuracy: 50, timeout: 1000, now });
        await sleep(0);
        fake.emit(browserFix(18));
        assert.equal((await pending).accuracy, 18);
    }
} finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
}

// ---- 安卓 / iOS：真实 Capacitor JS 代理，只替换 nativePromise / nativeCallback ----
{
    const nativeError = (code, data) => Object.assign(new Error(`native ${code}`), { code, data });
    const amapFix = (accuracy, timestamp = NOW) => ({
        longitude: 116.397, latitude: 39.908, accuracy, coordType: 'GCJ02', locationType: 5, timestamp
    });
    const methods = ['checkPermissions', 'requestPermissions', 'getCurrentPosition', 'clearWatch']
        .map(name => ({ name, rtype: 'promise' })).concat({ name: 'watchPosition', rtype: 'callback' });
    let permission = { location: 'granted', coarseLocation: 'granted' };
    let requestPermissionsCalls = 0;
    let positionCalls = [];
    let positionResult = async () => assert.fail('getCurrentPosition not expected');
    let watchResult = () => assert.fail('watchPosition not expected');
    const requests = [];
    globalThis.window = globalThis;
    globalThis.androidBridge = {};
    globalThis.Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => (globalThis.androidBridge ? 'android' : 'ios'),
        PluginHeaders: [{ name: 'AMapLocation', methods }, { name: 'Geolocation', methods }],
        nativePromise: async (plugin, method, options) => {
            if (method === 'checkPermissions') return permission;
            if (method === 'requestPermissions') {
                requestPermissionsCalls += 1;
                return permission;
            }
            if (method === 'getCurrentPosition') {
                requests.push(options);
                positionCalls.push(options);
                return positionResult(options);
            }
            if (method === 'clearWatch') return undefined;
            assert.fail(`Unexpected native method: ${plugin}.${method}`);
        },
        nativeCallback: (plugin, method, options, callback) => {
            const id = `watch-${requests.length + 1}`;
            watchResult(options, callback);
            return id;
        }
    };

    // 安卓打卡：传了有限 maxAccuracy 时把三项要求交给插件
    {
        positionResult = async () => amapFix(30);
        const fix = await getFreshLocation({ prompt: true, maxAccuracy: 50, maxAge: 10000, timeout: 15000, now });
        assert.deepEqual(positionCalls.at(-1), { timeout: 15000, maxAccuracy: 50, maxAge: 10000 },
            '安卓插件收到 { timeout, maxAccuracy, maxAge }');
        assert.equal(fix.accuracy, 30);
        assert.equal(fix.source, 'native');
        assert.equal(fix.timestamp, NOW);
    }

    // 不传 maxAccuracy（到访推断）：参数只有 { timeout }
    {
        positionResult = async () => amapFix(300);
        const fix = await getFreshLocation({ now });
        assert.deepEqual(positionCalls.at(-1), { timeout: 10000 }, '不要求精度时仍是一次单次定位');
        assert.equal(fix.accuracy, 300);
    }

    // 安卓精度边界：50 合格、50.0001 报 INACCURATE
    {
        positionResult = async () => amapFix(50);
        assert.equal((await getFreshLocation({ prompt: true, maxAccuracy: 50, now })).accuracy, 50);
        positionResult = async () => amapFix(50.0001);
        await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, now }),
            (error) => error.code === LOCATION_ERROR.INACCURATE && error.accuracy === 50.0001);
    }

    // 安卓时间：比手机时钟晚 3 秒以内仍采用，交出时压到 now；旧位置不用
    {
        positionResult = async () => amapFix(20, NOW + 2000);
        const fix = await getFreshLocation({ prompt: true, maxAccuracy: 50, now });
        assert.equal(fix.timestamp, NOW, '晚 2 秒的位置时间压到当前时间');
        positionResult = async () => amapFix(20, NOW - 15001);
        await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, now }),
            (error) => error.code === LOCATION_ERROR.POSITION_UNAVAILABLE, '超过 maxAge 的位置不用');
    }

    // 插件到期报 INACCURATE：精度从 data 取，没有时为 null
    {
        positionResult = async () => { throw nativeError('INACCURATE', { accuracy: 43.2, required: 50 }); };
        await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, now }), (error) => {
            assert.equal(error.code, LOCATION_ERROR.INACCURATE);
            assert.equal(error.accuracy, 43.2);
            assert.equal(error.required, 50);
            return true;
        });
        positionResult = async () => { throw nativeError('INACCURATE', { required: 50 }); };
        await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, now }),
            (error) => error.code === LOCATION_ERROR.INACCURATE && error.accuracy === null);
    }

    // 高德错误（AMAP_13 等）按原有归类，不是 INACCURATE
    {
        positionResult = async () => { throw nativeError('AMAP_13', { amapCode: 13 }); };
        await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, now }), (error) => {
            assert.equal(error.code, LOCATION_ERROR.POSITION_UNAVAILABLE);
            assert.notEqual(error.code, LOCATION_ERROR.INACCURATE);
            return true;
        });
    }

    // 插件在 timeout 之后 2 秒内回来：仍采用结果，JS 不抢先报超时
    {
        positionResult = async () => { await sleep(120); return amapFix(20); };
        const fix = await getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 40, now });
        assert.equal(fix.accuracy, 20, '插件迟到的合格结果被采用');
        // 插件到期才报 INACCURATE：同样不被 JS 抢先报成 TIMEOUT
        positionResult = async () => { await sleep(120); throw nativeError('INACCURATE', { accuracy: 60 }); };
        await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 40, now }),
            (error) => error.code === LOCATION_ERROR.INACCURATE && error.accuracy === 60);
    }

    // 只有大致位置：PRECISE_DENIED；两者都没有：PERMISSION_DENIED
    {
        permission = { location: 'denied', coarseLocation: 'granted' };
        const before = requestPermissionsCalls;
        await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, now }),
            (error) => error.code === LOCATION_ERROR.PRECISE_DENIED);
        assert.equal(requestPermissionsCalls, before + 1, 'prompt 时申请一次精确权限');
        permission = { location: 'denied', coarseLocation: 'denied' };
        await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, now }),
            (error) => error.code === LOCATION_ERROR.PERMISSION_DENIED);
        // prompt: false：不申请，直接报无权限
        const noPrompt = requestPermissionsCalls;
        await assert.rejects(getFreshLocation({ now }), (error) => error.code === LOCATION_ERROR.PERMISSION_DENIED);
        assert.equal(requestPermissionsCalls, noPrompt, 'prompt: false 不申请权限');
        permission = { location: 'granted', coarseLocation: 'granted' };
    }

    // iOS：插件 watchPosition（不是单次定位），持续到第一个合格位置
    {
        delete globalThis.androidBridge;
        globalThis.webkit = { messageHandlers: { bridge: {} } };
        const iosFix = (accuracy) => ({ coords: { longitude: -0.12, latitude: 51.5, accuracy }, timestamp: NOW });
        let watchOptions = null;
        watchResult = (options, callback) => {
            watchOptions = options;
            callback(iosFix(90));
            callback(null, { code: 'OS-PLUG-GLOC-0002', message: 'temporarily unavailable' });
            callback(iosFix(12));
        };
        const fix = await getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now });
        assert.equal(fix.accuracy, 12, 'iOS 等到合格位置');
        assert.equal(watchOptions.enableHighAccuracy, true);
        assert.equal(watchOptions.maximumAge, 0);
    }

    // iOS：不够准之后是暂时错误，到期仍报 INACCURATE
    {
        watchResult = (options, callback) => {
            callback({ coords: { longitude: -0.12, latitude: 51.5, accuracy: 90 }, timestamp: NOW });
            callback(null, { code: 'OS-PLUG-GLOC-0002', message: 'unavailable' });
        };
        await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 30, now }),
            (error) => error.code === LOCATION_ERROR.INACCURATE && error.accuracy === 90);
    }

    // iOS：权限错误码仍是 PERMISSION_DENIED
    {
        watchResult = (options, callback) => callback(null, { code: 'OS-PLUG-GLOC-0003', message: 'denied' });
        await assert.rejects(getFreshLocation({ prompt: true, maxAccuracy: 50, timeout: 1000, now }),
            (error) => error.code === LOCATION_ERROR.PERMISSION_DENIED);
    }
}

console.log('fresh location acceptance tests passed');
