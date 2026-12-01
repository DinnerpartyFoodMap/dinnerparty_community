// 定位开关（2026-11-30）：持续定位三种来源、位置过滤、手机朝向换算、开关状态机与跟随判断；npm run test:map
import assert from 'node:assert/strict';
import {
    acceptTrackingFix, trackWithBrowser, trackWithWatch, trackWithPlugin, LOCATION_ERROR, LocationError
} from '../../../src/platform/geolocation.js';
import {
    beamWidth, headingFromOrientationEvent, normalizeDegrees, requestCompassPermission, screenAngle, startCompass, unwrapAngle
} from '../../../src/platform/compass.js';
import { createLocationTracking, dotFarFromCenter, LOCATE_MODE } from '../../../src/map/locationTracking.js';
import { createUserLocationDot } from '../../../src/map/userLocationDot.js';
import { sanitizeOverlayMarker } from '../../../src/platform/nativeMap.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = () => sleep(0);
// 伦敦在高德中国范围外，坐标不做 GCJ-02 转换
const LON = -0.12, LAT = 51.5;
const meters = (m) => m / 111320;
const at = (accuracy, dNorth = 0, source = 'native', timestamp = 1000) => ({ lng: LON, lat: LAT + meters(dNorth), accuracy, source, timestamp });
const browserFix = (accuracy, dNorth = 0) => ({ coords: { longitude: LON, latitude: LAT + meters(dNorth), accuracy }, timestamp: 1 });

// ---- 位置过滤 ----
{
    assert.equal(acceptTrackingFix(at(10), null), true, 'first fix');
    assert.equal(acceptTrackingFix(at(10, 1), at(10), 0, 1000), false, 'jitter under 2 m');
    assert.equal(acceptTrackingFix(at(7, 1), at(10), 0, 1000), true, 'same spot but 30% more accurate');
    assert.equal(acceptTrackingFix(at(10, 5), at(10), 0, 1000), true, 'moved 5 m');
    // 网络粗定位：误差圈重叠时 30 秒内不用；离得比它的精度还远（进隧道后人走远了）就用
    assert.equal(acceptTrackingFix(at(60, 40), at(5), 0, 5000), false, 'coarse fix inside its own error circle');
    assert.equal(acceptTrackingFix(at(60, 40), at(5), 0, 31000), true, 'accepted after 30 s without fixes');
    assert.equal(acceptTrackingFix(at(60, 300), at(5), 0, 5000), true, 'coarse fix far outside the old one');
    // IP 位置（无精度）之后的设备位置总是采用
    assert.equal(acceptTrackingFix(at(30, 1), at(null, 0, 'ip'), 0, 1000), true);
}

// ---- 网页 ----
function fakeGeolocation() {
    let nextId = 1;
    const fake = {
        coarse: [],
        watches: new Map(),
        cleared: [],
        getCurrentPosition(ok, err, options) { fake.coarse.push({ ok, err, options }); },
        watchPosition(ok, err, options) {
            const id = nextId++;
            fake.watches.set(id, { ok, err, options });
            return id;
        },
        clearWatch(id) { fake.cleared.push(id); fake.watches.delete(id); },
        watchResult(position) { for (const watch of fake.watches.values()) watch.ok(position); },
        watchError(code) { for (const watch of fake.watches.values()) watch.err({ code, message: `error ${code}` }); },
        coarseError(code) { fake.coarse.shift()?.err({ code, message: `error ${code}` }); }
    };
    return fake;
}

// 持续：达到 20 米后不停止，每个新位置都回调；watch 不设 timeout
{
    const geolocation = fakeGeolocation();
    const fixes = [];
    const errors = [];
    const controller = new AbortController();
    trackWithBrowser({ geolocation, whenPermitted: () => Promise.resolve(), ipLocate: async () => assert.fail('IP not needed'),
        onFix: (p) => fixes.push(Math.round(p.accuracy)), onError: (e) => errors.push(e.code), signal: controller.signal });
    assert.deepEqual([...geolocation.watches.values()][0].options, { enableHighAccuracy: true, maximumAge: 0 });
    geolocation.watchResult(browserFix(15));
    geolocation.watchResult(browserFix(10, 10));
    geolocation.watchResult(browserFix(10, 11));   // 抖动
    geolocation.watchResult(browserFix(8, 40));
    assert.deepEqual(fixes, [15, 10, 8]);
    geolocation.watchError(3);                     // 浏览器超时：不是致命错误
    geolocation.watchError(2);
    assert.deepEqual(errors, []);
    assert.equal(geolocation.cleared.length, 0, 'still watching');
    controller.abort();
    assert.equal(geolocation.cleared.length, 1, 'abort clears the watch');
    geolocation.watchResult(browserFix(5, 80));
    assert.deepEqual(fixes, [15, 10, 8], 'nothing after abort');
    assert.deepEqual(errors, [], 'abort is not an error');
}

// 拒绝授权：致命，只报一次并停止
{
    const geolocation = fakeGeolocation();
    const errors = [];
    trackWithBrowser({ geolocation, whenPermitted: () => Promise.resolve(), onError: (e) => errors.push(e.code) });
    geolocation.watchError(1);
    geolocation.coarseError(1);
    assert.deepEqual(errors, [LOCATION_ERROR.PERMISSION_DENIED]);
    assert.equal(geolocation.cleared.length, 1);
}

// 浏览器迟迟没结果：先用 IP 位置（不算设备位置），期限到了还没有设备位置就报错
{
    const geolocation = fakeGeolocation();
    const fixes = [];
    const errors = [];
    trackWithBrowser({ geolocation, whenPermitted: () => Promise.resolve(), timeout: 60, ipDelay: 10,
        ipLocate: async () => ({ lng: LON, lat: LAT, accuracy: null, source: 'ip' }),
        onFix: (p) => fixes.push(p.source), onError: (e) => errors.push(e.code) });
    await sleep(30);
    assert.deepEqual(fixes, ['ip']);
    assert.deepEqual(errors, []);
    await sleep(60);
    assert.deepEqual(errors, [LOCATION_ERROR.TIMEOUT], 'no device fix before the deadline');
}

// IP 位置之后来了设备位置：期限不再报错
{
    const geolocation = fakeGeolocation();
    const fixes = [];
    const errors = [];
    trackWithBrowser({ geolocation, whenPermitted: () => Promise.resolve(), timeout: 60, ipDelay: 5,
        ipLocate: async () => ({ lng: LON, lat: LAT, accuracy: null, source: 'ip' }),
        onFix: (p) => fixes.push(p.source), onError: (e) => errors.push(e.code) });
    await sleep(20);
    geolocation.watchResult(browserFix(25));
    await sleep(70);
    assert.deepEqual(fixes, ['ip', 'browser']);
    assert.deepEqual(errors, []);
}

// ---- iOS（插件 watchPosition） ----
{
    const callbacks = [];
    const cleared = [];
    const fixes = [];
    const errors = [];
    const controller = new AbortController();
    const now = () => 100000;
    const raw = (accuracy, dNorth = 0, timestamp = 99000) => ({ coords: { longitude: LON, latitude: LAT + meters(dNorth), accuracy }, timestamp });
    await trackWithWatch({
        watch: (cb) => { callbacks.push(cb); return Promise.resolve('w1'); },
        clearWatch: (id) => { cleared.push(id); return Promise.resolve(); },
        now, onFix: (p) => fixes.push(Math.round(p.accuracy)), onError: (e) => errors.push(e.code), signal: controller.signal
    });
    const cb = callbacks[0];
    cb(raw(30, 0, 1000));                         // 系统缓存的旧位置：丢掉
    cb(raw(30));
    cb(null, { code: 'OS-PLUG-GLOC-0002' });       // 一时取不到：继续
    cb(raw(12, 20));
    cb(raw(10, 60));
    assert.deepEqual(fixes, [30, 12, 10]);
    assert.deepEqual(errors, []);
    cb(null, { code: 'OS-PLUG-GLOC-0003' });       // 权限被收回：致命
    assert.deepEqual(errors, [LOCATION_ERROR.PERMISSION_DENIED]);
    await tick();
    assert.deepEqual(cleared, ['w1']);
    cb(raw(5, 100));
    assert.deepEqual(fixes, [30, 12, 10], 'nothing after a fatal error');
}

// ---- Android（插件 startWatch + 事件） ----
function fakeAmapPlugin({ startRejects = null } = {}) {
    const fake = {
        listeners: new Map(),
        calls: [],
        async addListener(name, fn) {
            fake.listeners.set(name, fn);
            return { remove: async () => { fake.calls.push(`remove:${name}`); fake.listeners.delete(name); } };
        },
        async startWatch(options) {
            fake.calls.push(`start:${options.interval}`);
            if (startRejects) throw startRejects;
        },
        async stopWatch() { fake.calls.push('stop'); },
        emit(name, data) { fake.listeners.get(name)?.(data); }
    };
    return fake;
}
{
    const plugin = fakeAmapPlugin();
    const fixes = [];
    const errors = [];
    const controller = new AbortController();
    await trackWithPlugin({ plugin, now: () => 5000, onFix: (p) => fixes.push(p.converted), onError: (e) => errors.push(e.code), signal: controller.signal });
    assert.deepEqual(plugin.calls, ['start:2000']);
    plugin.emit('locationUpdate', { longitude: LON, latitude: LAT, accuracy: 20, coordType: 'WGS84', timestamp: 4900 });
    plugin.emit('locationError', { code: 'AMAP_4' });           // 高德暂时失败：插件继续
    plugin.emit('locationUpdate', { longitude: LON, latitude: LAT + meters(30), accuracy: 15, coordType: 'GCJ02', timestamp: 4950 });
    assert.deepEqual(fixes, [true, false], 'WGS-84 converted, GCJ-02 as is');
    assert.deepEqual(errors, []);
    controller.abort();
    await tick();
    await tick();
    assert.ok(plugin.calls.includes('stop') && plugin.calls.includes('remove:locationUpdate') && plugin.calls.includes('remove:locationError'));
}
{
    const plugin = fakeAmapPlugin();
    const errors = [];
    await trackWithPlugin({ plugin, onError: (e) => errors.push(e.code) });
    plugin.emit('locationError', { code: 'SERVICES_DISABLED' });
    assert.deepEqual(errors, [LOCATION_ERROR.SERVICES_DISABLED]);
    await tick();
    await tick();
    assert.ok(plugin.calls.includes('stop'));
}
{
    const error = Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' });
    const plugin = fakeAmapPlugin({ startRejects: error });
    const errors = [];
    await trackWithPlugin({ plugin, onError: (e) => errors.push(e.code) });
    assert.deepEqual(errors, [LOCATION_ERROR.PERMISSION_DENIED]);
}

// ---- 手机朝向 ----
{
    assert.equal(normalizeDegrees(-30), 330);
    assert.equal(unwrapAngle(359, 1), 361, '359 → 1 turns 2 degrees');
    assert.equal(unwrapAngle(10, 350), -10);
    assert.equal(unwrapAngle(null, 90), 90);
    assert.equal(beamWidth(null), 60);
    assert.equal(beamWidth(5), 40);
    assert.equal(beamWidth(20), 60);
    assert.equal(beamWidth(80), 90);
    // Android Chrome：alpha 逆时针
    assert.deepEqual(headingFromOrientationEvent({ absolute: true, alpha: 90 }), { heading: 270, accuracy: null });
    // 横拿（逆时针转 90°）：屏幕上方是机身右侧
    assert.deepEqual(headingFromOrientationEvent({ absolute: true, alpha: 0 }, 90), { heading: 90, accuracy: null });
    // 只有相对方向：不用
    assert.equal(headingFromOrientationEvent({ absolute: false, alpha: 90 }), null);
    assert.equal(headingFromOrientationEvent({ absolute: true, alpha: null }), null);
    // iOS Safari
    assert.deepEqual(headingFromOrientationEvent({ webkitCompassHeading: 45, webkitCompassAccuracy: 10 }), { heading: 45, accuracy: 10 });
    assert.equal(headingFromOrientationEvent({ webkitCompassHeading: 45, webkitCompassAccuracy: -1 }), null, 'needs calibration');
    assert.equal(screenAngle({ screen: { orientation: { angle: 270 } } }), 270);
    assert.equal(screenAngle({ orientation: -90, screen: {} }), -90);

    assert.equal(await requestCompassPermission({ platform: 'ios' }), 'unsupported');
    assert.equal(await requestCompassPermission({ platform: 'android' }), 'granted');
    assert.equal(await requestCompassPermission({ platform: 'web', win: {} }), 'unsupported');
    assert.equal(await requestCompassPermission({ platform: 'web', win: { DeviceOrientationEvent: function () {} } }), 'granted');
    let asked = 0;
    const Safari = function () {};
    Safari.requestPermission = () => { asked += 1; return Promise.resolve('denied'); };
    const pending = requestCompassPermission({ platform: 'web', win: { DeviceOrientationEvent: Safari } });
    assert.equal(asked, 1, 'requested synchronously, inside the tap');
    assert.equal(await pending, 'denied');
}

function fakeWindow({ absolute = true } = {}) {
    const listeners = new Map();
    const win = {
        screen: { orientation: { angle: 0 } },
        addEventListener(type, fn) { listeners.set(type, fn); },
        removeEventListener(type) { listeners.delete(type); },
        fire(type, event) { listeners.get(type)?.(event); },
        listeners
    };
    if (absolute) win.ondeviceorientationabsolute = null;
    return win;
}
{
    const win = fakeWindow();
    const seen = [];
    const stop = startCompass({ onHeading: (v) => seen.push(v && Math.round(v.heading)), win, platform: 'web', schedule: (fn) => fn() });
    await tick();
    assert.ok(win.listeners.has('deviceorientationabsolute'));
    win.fire('deviceorientationabsolute', { absolute: true, alpha: 90 });
    win.fire('deviceorientationabsolute', { absolute: true, alpha: 89.6 });   // 不到 1°
    win.fire('deviceorientationabsolute', { absolute: true, alpha: 80 });
    win.fire('deviceorientationabsolute', { absolute: true, alpha: null });   // 没有方向数据：保留上一个朝向
    win.fire('deviceorientationabsolute', { absolute: false, alpha: 30 });    // 相对方向：同上
    assert.deepEqual(seen, [270, 280]);
    win.fire('deviceorientationabsolute', { webkitCompassHeading: 100, webkitCompassAccuracy: -1 });   // 指南针报告不可靠：隐藏光束
    assert.deepEqual(seen, [270, 280, null]);
    stop();
    assert.equal(win.listeners.size, 0);
}
{
    // 未授权：不监听
    const win = fakeWindow({ absolute: false });
    startCompass({ onHeading: () => assert.fail('no heading'), win, platform: 'web', permission: Promise.resolve('denied') });
    await tick();
    assert.equal(win.listeners.size, 0);
    // iOS App：原生底图自己读指南针
    const stop = startCompass({ onHeading: () => assert.fail('no heading'), win, platform: 'ios' });
    stop();
}
{
    // Android App：插件事件
    const plugin = {
        handler: null, calls: [],
        async addListener(name, fn) { this.handler = fn; return { remove: () => this.calls.push('remove') }; },
        async startHeading() { this.calls.push('start'); return { available: true }; },
        async stopHeading() { this.calls.push('stop'); }
    };
    const seen = [];
    const stop = startCompass({ onHeading: (v) => seen.push(v), platform: 'android', loadPlugin: async () => ({ plugin }), schedule: (fn) => fn() });
    await tick(); await tick(); await tick();
    plugin.handler({ heading: 370, accuracy: 15 });
    plugin.handler({});
    assert.deepEqual(seen, [{ heading: 10, accuracy: 15 }, null]);
    stop();
    await tick();
    assert.deepEqual(plugin.calls, ['start', 'remove', 'stop']);
}

// ---- 开关状态机 ----
function harness() {
    const runs = [];
    const states = [];
    const fixes = [];
    const errors = [];
    const headings = [];
    let compassStarts = 0;
    let compassStops = 0;
    const tracking = createLocationTracking({
        track: (options) => { runs.push(options); },
        compass: () => { compassStarts += 1; return () => { compassStops += 1; }; },
        onState: (s) => states.push(`${s.mode}${s.following ? '+follow' : ''}`),
        onFix: (p, info) => fixes.push({ source: p.source, ...info }),
        onHeading: (v) => headings.push(v),
        onError: (e) => errors.push(e.code)
    });
    return { tracking, runs, states, fixes, errors, headings, compass: () => ({ compassStarts, compassStops }) };
}
{
    const h = harness();
    const { tracking } = h;
    tracking.start({ compassPermission: Promise.resolve('granted') });
    await tick();
    assert.equal(tracking.mode, LOCATE_MODE.ACQUIRING);
    assert.equal(h.runs.length, 1);
    assert.equal(h.runs[0].prompt, true, 'a tap may ask for permission');
    assert.equal(h.compass().compassStarts, 1);
    // IP 位置不算拿到位置；设备位置才进入「开」；只有第一个是 first
    h.runs[0].onFix({ source: 'ip' });
    assert.equal(tracking.mode, LOCATE_MODE.ACQUIRING);
    h.runs[0].onFix({ source: 'browser' });
    h.runs[0].onFix({ source: 'browser' });
    assert.equal(tracking.mode, LOCATE_MODE.ON);
    assert.deepEqual(h.fixes.map((f) => f.first), [true, false, false]);
    assert.deepEqual(h.fixes.map((f) => f.device), [false, true, true]);
    // 拖走地图：不跟随；跟随状态在「关」时不能改
    tracking.setFollowing(false);
    assert.equal(tracking.following, false);
    // 切后台：停掉定位与朝向，开关不变；回来后不弹授权地重新开始
    tracking.setActive(false);
    assert.equal(h.runs[0].signal.aborted, true);
    assert.equal(h.compass().compassStops, 1);
    assert.equal(tracking.mode, LOCATE_MODE.ON);
    tracking.setActive(true);
    await tick();
    assert.equal(h.runs.length, 2);
    assert.equal(h.runs[1].prompt, false, 'resume never prompts');
    h.runs[1].onFix({ source: 'native' });
    assert.equal(h.fixes.at(-1).first, false, 'a resumed fix does not zoom the map again');
    // 旧会话的回调不再生效
    h.runs[0].onFix({ source: 'native' });
    h.runs[0].onError(new LocationError(LOCATION_ERROR.TIMEOUT));
    assert.equal(tracking.mode, LOCATE_MODE.ON);
    // 回来后权限已收回：回到「关」并提示
    h.runs[1].onError(new LocationError(LOCATION_ERROR.PERMISSION_DENIED));
    assert.equal(tracking.mode, LOCATE_MODE.OFF);
    assert.equal(tracking.following, false);
    assert.deepEqual(h.errors, [LOCATION_ERROR.PERMISSION_DENIED]);
    assert.equal(h.runs[1].signal.aborted, true);
    tracking.setFollowing(true);
    assert.equal(tracking.following, false, 'following cannot be set while off');
    assert.ok(h.headings.includes(null), 'beam hidden when stopped');
}
{
    // 获取中再点：取消
    const h = harness();
    h.tracking.start();
    await tick();
    h.tracking.stop();
    assert.equal(h.tracking.mode, LOCATE_MODE.OFF);
    assert.equal(h.runs[0].signal.aborted, true);
    assert.deepEqual(h.states, ['acquiring+follow', 'off']);
    // 页面不可见时点按（不会发生，但不能丢掉授权）：可见后才开始且仍可弹授权
    const g = harness();
    g.tracking.setActive(false);
    g.tracking.start();
    await tick();
    assert.equal(g.runs.length, 0);
    g.tracking.setActive(true);
    await tick();
    assert.equal(g.runs[0].prompt, true);
    g.tracking.dispose();
    assert.equal(g.runs[0].signal.aborted, true);
}

// ---- 蓝点是否离开地图中心 ----
{
    const map = (dot, center = { x: 200, y: 300 }) => ({
        getCenter: () => [0, 0],
        getSize: () => ({ width: 400, height: 600 }),
        lngLatToContainer: (point) => (point[0] === 0 && point[1] === 0 ? center : dot)
    });
    assert.equal(dotFarFromCenter(map({ x: 230, y: 330 }), [1, 1]), false, 'within 60 px (15% of 400)');
    assert.equal(dotFarFromCenter(map({ x: 200, y: 380 }), [1, 1]), true);
    assert.equal(dotFarFromCenter(map({ getX: () => 200, getY: () => 250 }), [1, 1]), false, 'AMap Pixel');
    assert.equal(dotFarFromCenter({}, [1, 1]), false, 'unknown geometry keeps following');
}

// ---- 网页蓝点 ----
{
    const make = () => {
        const el = { className: '', attributes: {}, dataset: {}, children: [], style: { props: {}, setProperty(k, v) { this.props[k] = v; } },
            setAttribute(k, v) { this.attributes[k] = v; }, appendChild(c) { this.children.push(c); } };
        return el;
    };
    const dot = createUserLocationDot({ label: '我的位置', document: { createElement: make } });
    assert.equal(dot.element.dataset.heading, 'off');
    dot.setHeading({ heading: 350, accuracy: null });
    assert.equal(dot.element.dataset.heading, 'off', 'no beam while the switch is off');
    dot.setTracking(true);
    const beam = dot.element.children[0];
    assert.equal(dot.element.dataset.heading, 'on');
    assert.equal(beam.style.transform, 'rotate(350.0deg)');
    dot.setHeading({ heading: 10, accuracy: 20 });
    assert.equal(beam.style.transform, 'rotate(370.0deg)', 'shortest way round');
    assert.equal(beam.style.props['--fm-beam-width'], '60deg');
    dot.setHeading({ heading: 10, accuracy: 20 }, 30);
    assert.equal(beam.style.transform, 'rotate(400.0deg)', 'adds the AMap rotation');
    dot.setHeading(null);
    assert.equal(dot.element.dataset.heading, 'off');
}

// ---- 原生覆盖物：heading 只对 location ----
{
    assert.equal(sanitizeOverlayMarker({ id: 'a', kind: 'location', lng: 113, lat: 23, heading: true }).heading, true);
    assert.equal(sanitizeOverlayMarker({ id: 'a', kind: 'location', lng: 113, lat: 23, heading: false }).heading, undefined);
    assert.equal(sanitizeOverlayMarker({ id: 'b', kind: 'badge', lng: 113, lat: 23, heading: true }).heading, undefined);
}

console.log('location tracking tests passed');
