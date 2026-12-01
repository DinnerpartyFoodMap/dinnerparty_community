/**
 * Acceptance tests for the locate switch + heading beam.
 *
 * Test matrix written from the product contract before reading the implementation:
 *
 * geolocation.acceptTrackingFix
 *   - first fix always accepted
 *   - sub-2 m jitter is dropped unless accuracy improved by more than 20%
 *   - a >=3x coarser fix inside its own accuracy radius, within 30 s, is dropped
 *   - same coarse fix after 30 s, outside its accuracy radius, or <3x coarser is accepted
 *   - null/missing accuracies are handled without throwing
 *
 * geolocation.trackWithBrowser
 *   - starts watchPosition with exactly enableHighAccuracy/maximumAge (no timeout)
 *   - keeps watching after a <20 m fix; first non-IP fix can be IP-assisted
 *   - requests ipLocate only after ipDelay without a result; IP fixes do not satisfy
 *     the device-fix timeout
 *   - codes 2/3 are non-fatal, code 1 is fatal and reported exactly once; a stored
 *     transient error is preferred over TIMEOUT
 *   - initial timeout emits TIMEOUT
 *   - abort/dispose clears the watch and suppresses late/duplicate callbacks
 *
 * geolocation.trackWithWatch (iOS)
 *   - stale timestamps are dropped (default 60 s and explicit maxAge), fresh accepted
 *   - OS-PLUG-GLOC-0002 non-fatal; 0003/0007/0010 fatal and clearWatch
 *   - cancellation clears the watch and ignores late fixes/errors
 *   - timeout behaviour when no acceptable fix arrives
 *
 * geolocation.trackWithPlugin (Android)
 *   - listeners attach before startWatch({ interval }), default interval 2000
 *   - WGS84 updates become GCJ-02 (converted true); other coord types untouched
 *   - PERMISSION_DENIED/SERVICES_DISABLED and startWatch rejection are fatal;
 *     AMAP_* errors are not
 *   - fatal/abort cleanup calls stopWatch and removes both listeners once
 *   - late callbacks after cleanup are ignored
 *
 * compass
 *   - headingFromOrientationEvent: webkitCompassHeading priority/negative accuracy,
 *     absolute+finite alpha, 360-alpha+screenAngle normalization, invalid -> null
 *   - requestCompassPermission: ios unsupported, android granted, web API called
 *     synchronously and maps granted/denied/rejected
 *   - startCompass: no listener without permission, <1 degree suppressed, stop removes,
 *     relative (absolute:false) events do not clear an existing absolute heading,
 *     Android plugin startHeading/heading/stopHeading, platform web path
 *   - beamWidth clamp and unwrapAngle nearest equivalent
 *
 * locationTracking
 *   - OFF -> ACQUIRING -> ON; tap start prompts, resumed tracking does not
 *   - first device fix sets following/first true; subsequent fixes first false
 *   - toggle following only while ON; off ignores setFollowing
 *   - acquiring cancel aborts and ignores late fix; fatal error -> OFF + onError
 *   - pause stops tracking/compass, keeps ON, heading null; resume without prompt
 *   - dispose aborts and silences callbacks
 *   - dotFarFromCenter geometry/threshold/missing-geometry behaviour
 *
 * locationReport
 *   - unauthenticated no send; first authenticated send
 *   - same token >=200 m; precision transition null/>200 -> <=100 m
 *   - same token within 200 m and no precision improvement is suppressed
 *   - token change reports current fix; failed send is not retried in a loop and
 *     the next fix/setAuth may retry; concurrent fixes do not duplicate a send
 *
 * nativeMap.sanitizeOverlayMarker
 *   - only kind=location with heading === true preserves heading true; never mutates
 *
 * Browser acceptance is run separately with Playwright on the running dev build.
 */

import assert from 'node:assert/strict';
import {
    acceptTrackingFix,
    LOCATION_ERROR,
    LocationError,
    trackWithBrowser,
    trackWithPlugin,
    trackWithWatch
} from '../../../src/platform/geolocation.js';
import {
    beamWidth,
    headingFromOrientationEvent,
    requestCompassPermission,
    startCompass,
    unwrapAngle
} from '../../../src/platform/compass.js';
import {
    createLocationTracking,
    dotFarFromCenter,
    LOCATE_MODE
} from '../../../src/map/locationTracking.js';
import { createLocationReporter } from '../../../src/map/locationReport.js';
import { sanitizeOverlayMarker } from '../../../src/platform/nativeMap.js';

// ---------------------------------------------------------------------------
// Small runner and deterministic helpers (no test framework)
// ---------------------------------------------------------------------------

const results = [];
let failures = 0;

async function test(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true });
        console.log(`PASS ${name}`);
    } catch (error) {
        failures += 1;
        results.push({ name, ok: false, error });
        console.log(`FAIL ${name}`);
        console.log(`     ${String(error?.message || error).split('\n').join('\n     ')}`);
    }
}

async function drain() {
    // Let every pending microtask and zero-delay libuv callback settle.
    await new Promise((resolve) => setImmediate(resolve));
}

function installFakeClock() {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let nextId = 1;
    let now = 0;
    const timers = new Map();
    globalThis.setTimeout = (fn, delay = 0, ...args) => {
        const id = nextId++;
        timers.set(id, { id, due: now + Math.max(0, Number(delay) || 0), fn, args });
        return id;
    };
    globalThis.clearTimeout = (id) => {
        timers.delete(id);
    };
    const advance = (ms) => {
        const target = now + Math.max(0, Number(ms) || 0);
        while (true) {
            let chosen = null;
            for (const timer of timers.values()) {
                if (timer.due > target) continue;
                if (!chosen || timer.due < chosen.due || (timer.due === chosen.due && timer.id < chosen.id)) chosen = timer;
            }
            if (!chosen) break;
            timers.delete(chosen.id);
            now = chosen.due;
            chosen.fn(...chosen.args);
        }
        now = target;
    };
    return {
        get now() { return now; },
        advance,
        async tick(ms = 0) {
            advance(ms);
            await drain();
        },
        restore() {
            timers.clear();
            globalThis.setTimeout = realSetTimeout;
            globalThis.clearTimeout = realClearTimeout;
        }
    };
}

async function withClock(fn) {
    const clock = installFakeClock();
    try {
        return await fn(clock);
    } finally {
        clock.restore();
    }
}

const BASE_LNG = 121.4737;
const BASE_LAT = 31.2304;
const metersPerLat = 111_320;
const north = (meters) => BASE_LAT + meters / metersPerLat;
const pointAt = (metersNorth = 0, accuracy = 20, source = 'browser') => ({
    lng: BASE_LNG,
    lat: north(metersNorth),
    accuracy,
    source,
    timestamp: 1_000
});

function browserGeolocation() {
    const watches = new Map();
    let nextId = 1;
    const fake = {
        watchOptions: null,
        coarseOptions: null,
        cleared: [],
        getCurrentPosition(_ok, _error, options) {
            fake.coarseOptions = options;
        },
        watchPosition(ok, error, options) {
            fake.watchOptions = options;
            const id = nextId++;
            watches.set(id, { ok, error });
            return id;
        },
        clearWatch(id) {
            fake.cleared.push(id);
            watches.delete(id);
        },
        emit(position) {
            for (const watch of watches.values()) watch.ok(position);
        },
        fail(code) {
            for (const watch of watches.values()) watch.error({ code, message: `browser error ${code}` });
        }
    };
    return fake;
}

function watchGeolocation(setup) {
    let raw = null;
    const cleared = [];
    const clearWatch = (id) => {
        cleared.push(id);
        return Promise.resolve();
    };
    const watch = (callback) => {
        raw = callback;
        return setup ? setup() : Promise.resolve('watch-1');
    };
    return {
        watch,
        clearWatch,
        cleared,
        emit(fix, error) {
            raw(fix, error);
        }
    };
}

function androidPlugin({ startWatch } = {}) {
    const calls = [];
    const listeners = new Map();
    return {
        calls,
        emit(name, data) {
            listeners.get(name)?.(data);
        },
        hasListener(name) {
            return listeners.has(name);
        },
        addListener(name, callback) {
            calls.push({ type: 'addListener', name });
            listeners.set(name, callback);
            return Promise.resolve({
                remove() {
                    calls.push({ type: 'removeListener', name });
                    listeners.delete(name);
                }
            });
        },
        startWatch(options) {
            calls.push({ type: 'startWatch', options });
            return startWatch ? startWatch(options) : Promise.resolve();
        },
        stopWatch() {
            calls.push({ type: 'stopWatch' });
            return Promise.resolve();
        }
    };
}

function locationTrackingHarness({ active = true } = {}) {
    const trackCalls = [];
    const compassCalls = [];
    const states = [];
    const fixes = [];
    const headings = [];
    const errors = [];
    let trackReturn = () => Promise.resolve();
    const track = (options) => {
        trackCalls.push(options);
        return trackReturn(options);
    };
    const compass = (options) => {
        compassCalls.push(options);
        return () => {};
    };
    const tracking = createLocationTracking({
        track,
        compass,
        onState: (state) => states.push({ ...state }),
        onFix: (position, info) => fixes.push({ position, ...info }),
        onHeading: (value) => headings.push(value),
        onError: (error) => errors.push(error),
        active
    });
    return {
        tracking,
        trackCalls,
        compassCalls,
        states,
        fixes,
        headings,
        errors,
        setTrackReturn(fn) { trackReturn = fn; }
    };
}

function mapWithPixels({ dot, center, width, height, style = 'xy' }) {
    return {
        getCenter: () => 'CENTER',
        lngLatToContainer: (point) => {
            const pixel = point === 'CENTER' ? center : dot;
            if (!pixel) return null;
            return style === 'amap'
                ? { getX: () => pixel.x, getY: () => pixel.y }
                : eachPixel(pixel);
        },
        getSize: width == null ? undefined : () => ({ getWidth: () => width, getHeight: () => height })
    };
    function eachPixel(pixel) {
        return { x: pixel.x, y: pixel.y, getX: () => pixel.x, getY: () => pixel.y };
    }
}

function fakeWebWindow({ absolute = true } = {}) {
    const listeners = new Map();
    const win = {
        orientation: 0,
        screen: { orientation: { angle: 0 } },
        addEventListener(type, listener) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(listener);
        },
        removeEventListener(type, listener) {
            listeners.get(type)?.delete(listener);
        },
        dispatch(type, event) {
            for (const listener of [...(listeners.get(type) || [])]) listener(event);
        },
        listenerCount(type) {
            return listeners.get(type)?.size || 0;
        }
    };
    if (absolute) win.ondeviceorientationabsolute = null;
    return win;
}

// ---------------------------------------------------------------------------
// Error contract
// ---------------------------------------------------------------------------

await test('LocationError exposes stable LOCATION_ERROR codes', async () => {
    const error = new LocationError(LOCATION_ERROR.TIMEOUT);
    assert.ok(error instanceof Error);
    assert.equal(error.code, LOCATION_ERROR.TIMEOUT);
    assert.ok(typeof error.message === 'string' && error.message.length > 0);
    assert.equal(LOCATION_ERROR.PERMISSION_DENIED, 'PERMISSION_DENIED');
    assert.equal(LOCATION_ERROR.ABORTED, 'ABORTED');
});

// ---------------------------------------------------------------------------
// acceptTrackingFix
// ---------------------------------------------------------------------------

await test('acceptTrackingFix: first fix and 2 m jitter / 20% improvement boundary', async () => {
    assert.equal(acceptTrackingFix(pointAt(0, 10), null), true, 'first fix must be accepted');
    assert.equal(acceptTrackingFix(pointAt(1, 10), pointAt(0, 10), 0, 5_000), false, 'sub-2 m, no better accuracy');
    assert.equal(acceptTrackingFix(pointAt(1, 7), pointAt(0, 10), 0, 5_000), true, '30% accuracy improvement');
    assert.equal(acceptTrackingFix(pointAt(1, 8), pointAt(0, 10), 0, 5_000), true, 'exactly 20% better qualifies');
    assert.equal(acceptTrackingFix(pointAt(1, 9), pointAt(0, 10), 0, 5_000), false, 'only 10% better is jitter');
    assert.equal(acceptTrackingFix(pointAt(2.1, 10), pointAt(0, 10), 0, 5_000), true, 'moved beyond 2 m');
});

await test('acceptTrackingFix: coarse fix needs 3x worse accuracy, overlapping radius and <30 s', async () => {
    const last = pointAt(0, 10);
    assert.equal(acceptTrackingFix(pointAt(20, 31), last, 0, 10_000), false, '3.1x coarser inside new radius');
    assert.equal(acceptTrackingFix(pointAt(20, 31), last, 0, 30_000), true, 'exactly 30 s is not "< 30 s"');
    assert.equal(acceptTrackingFix(pointAt(40, 31), last, 0, 10_000), true, 'distance >= new accuracy');
    assert.equal(acceptTrackingFix(pointAt(20, 25), last, 0, 10_000), true, 'less than 3x worse');
    assert.equal(acceptTrackingFix(pointAt(0.5, 31), last, 0, 10_000), false, 'coarse same-spot fix is dropped');
});

await test('acceptTrackingFix: unknown accuracy never throws and precise data can replace IP', async () => {
    assert.equal(acceptTrackingFix(pointAt(0, null, 'ip'), null, 0, 1_000), true);
    assert.equal(acceptTrackingFix(pointAt(50, 25), pointAt(0, null, 'ip'), 0, 1_000), true);
    assert.equal(acceptTrackingFix(pointAt(1, null), pointAt(0, 10), 0, 1_000), false);
    assert.equal(acceptTrackingFix(pointAt(100, 30), pointAt(0, null, 'ip'), 0, 1_000), true);
});

// ---------------------------------------------------------------------------
// trackWithBrowser
// ---------------------------------------------------------------------------

await test('trackWithBrowser: exact watch options, no stop at 20 m, fresh fixes continue', async () => {
    await withClock(async () => {
        const geo = browserGeolocation();
        const fixes = [];
        const errors = [];
        const controller = new AbortController();
        const ip = { calls: 0 };
        trackWithBrowser({
            geolocation: geo,
            ipLocate: async () => { ip.calls += 1; return pointAt(0, null, 'ip'); },
            toPosition: (raw) => raw,
            whenPermitted: () => Promise.resolve(),
            timeout: 10_000,
            ipDelay: 5_000,
            onFix: (fix) => fixes.push(fix.accuracy),
            onError: (error) => errors.push(error.code),
            signal: controller.signal
        });
        assert.deepEqual(geo.watchOptions, { enableHighAccuracy: true, maximumAge: 0 });
        assert.equal('timeout' in geo.watchOptions, false);
        await drain();
        geo.emit(pointAt(0, 5));
        geo.emit(pointAt(30, 12));
        geo.emit(pointAt(31, 12)); // jitter is filtered by acceptTrackingFix
        assert.deepEqual(fixes, [5, 12]);
        assert.deepEqual(errors, []);
        assert.equal(ip.calls, 0);
        controller.abort();
        await drain();
        assert.deepEqual(geo.cleared, [1]);
    });
});

await test('trackWithBrowser: IP fallback after ipDelay, but IP does not satisfy device deadline', async () => {
    await withClock(async (clock) => {
        const geo = browserGeolocation();
        const fixes = [];
        const errors = [];
        let ipCalls = 0;
        const controller = new AbortController();
        trackWithBrowser({
            geolocation: geo,
            ipLocate: async () => {
                ipCalls += 1;
                return pointAt(0, null, 'ip');
            },
            toPosition: (raw) => raw,
            whenPermitted: () => Promise.resolve(),
            timeout: 100,
            ipDelay: 40,
            onFix: (fix) => fixes.push(fix),
            onError: (error) => errors.push(error.code),
            signal: controller.signal
        });
        await drain();
        await clock.tick(39);
        assert.equal(ipCalls, 0, 'IP must not be requested before ipDelay');
        await clock.tick(1);
        assert.equal(ipCalls, 1, 'IP requested when ipDelay elapses without a device result');
        assert.equal(fixes.length, 1);
        assert.equal(fixes[0].source, 'ip');
        assert.deepEqual(errors, [], 'IP is not a device fix, but not fatal yet');
        await clock.tick(60);
        assert.deepEqual(errors, [LOCATION_ERROR.TIMEOUT], 'device deadline still applies');
        controller.abort();
        await drain();
    });
});

await test('trackWithBrowser: browser result before ipDelay suppresses the IP request', async () => {
    await withClock(async (clock) => {
        const geo = browserGeolocation();
        let ipCalls = 0;
        const controller = new AbortController();
        trackWithBrowser({
            geolocation: geo,
            ipLocate: async () => { ipCalls += 1; return pointAt(0, null, 'ip'); },
            toPosition: (raw) => raw,
            whenPermitted: () => Promise.resolve(),
            timeout: 100,
            ipDelay: 30,
            onFix: () => {},
            onError: () => {},
            signal: controller.signal
        });
        await drain();
        geo.emit(pointAt(0, 15));
        await clock.tick(100);
        assert.equal(ipCalls, 0);
        controller.abort();
        await drain();
    });
});

await test('trackWithBrowser: browser codes 2/3 are non-fatal; a later fix still arrives', async () => {
    await withClock(async (clock) => {
        const geo = browserGeolocation();
        const fixes = [];
        const errors = [];
        const controller = new AbortController();
        trackWithBrowser({
            geolocation: geo,
            toPosition: (raw) => raw,
            whenPermitted: () => Promise.resolve(),
            timeout: 100,
            ipDelay: 30,
            onFix: (fix) => fixes.push(fix.accuracy),
            onError: (error) => errors.push(error.code),
            signal: controller.signal
        });
        await drain();
        geo.fail(2);
        geo.fail(3);
        await drain();
        assert.deepEqual(errors, []);
        assert.deepEqual(geo.cleared, []);
        geo.emit(pointAt(0, 12));
        await clock.tick(200);
        assert.deepEqual(fixes, [12]);
        assert.deepEqual(errors, []);
        controller.abort();
        await drain();
    });
});

await test('trackWithBrowser: initial timeout reports a stored transient error before TIMEOUT', async () => {
    await withClock(async (clock) => {
        const geo = browserGeolocation();
        const errors = [];
        const controller = new AbortController();
        trackWithBrowser({
            geolocation: geo,
            toPosition: (raw) => raw,
            whenPermitted: () => Promise.resolve(),
            timeout: 80,
            ipDelay: 20,
            onFix: () => {},
            onError: (error) => errors.push(error.code),
            signal: controller.signal
        });
        await drain();
        geo.fail(2);
        await clock.tick(80);
        assert.deepEqual(errors, [LOCATION_ERROR.POSITION_UNAVAILABLE]);
        assert.deepEqual(geo.cleared, [1], 'fatal timeout clears the watch');
        controller.abort();
        await drain();
    });
});

await test('trackWithBrowser: no device fix and no browser error reports TIMEOUT', async () => {
    await withClock(async (clock) => {
        const geo = browserGeolocation();
        const errors = [];
        const controller = new AbortController();
        trackWithBrowser({
            geolocation: geo,
            toPosition: (raw) => raw,
            whenPermitted: () => Promise.resolve(),
            timeout: 50,
            ipDelay: 10,
            onFix: () => {},
            onError: (error) => errors.push(error.code),
            signal: controller.signal
        });
        await drain();
        await clock.tick(50);
        assert.deepEqual(errors, [LOCATION_ERROR.TIMEOUT]);
        assert.deepEqual(geo.cleared, [1]);
        controller.abort();
        await drain();
    });
});

await test('trackWithBrowser: code 1 is fatal and reported exactly once, even if repeated', async () => {
    await withClock(async () => {
        const geo = browserGeolocation();
        const fixes = [];
        const errors = [];
        const controller = new AbortController();
        trackWithBrowser({
            geolocation: geo,
            toPosition: (raw) => raw,
            whenPermitted: () => Promise.resolve(),
            timeout: 1_000,
            ipDelay: 20,
            onFix: (fix) => fixes.push(fix),
            onError: (error) => errors.push(error.code),
            signal: controller.signal
        });
        await drain();
        geo.fail(1);
        geo.fail(1);
        await drain();
        geo.emit(pointAt(0, 5));
        assert.deepEqual(errors, [LOCATION_ERROR.PERMISSION_DENIED]);
        assert.deepEqual(fixes, [], 'no callback after fatal error');
        assert.deepEqual(geo.cleared, [1]);
        controller.abort();
        await drain();
    });
});

await test('trackWithBrowser: abort clears the watch, suppresses late fix/error/IP callbacks', async () => {
    await withClock(async (clock) => {
        const geo = browserGeolocation();
        const fixes = [];
        const errors = [];
        let resolveIp;
        const ipPromise = new Promise((resolve) => { resolveIp = resolve; });
        const controller = new AbortController();
        trackWithBrowser({
            geolocation: geo,
            ipLocate: () => ipPromise,
            toPosition: (raw) => raw,
            whenPermitted: () => Promise.resolve(),
            timeout: 100,
            ipDelay: 10,
            onFix: (fix) => fixes.push(fix),
            onError: (error) => errors.push(error.code),
            signal: controller.signal
        });
        await drain();
        await clock.tick(10);
        controller.abort();
        await drain();
        assert.deepEqual(geo.cleared, [1]);
        geo.emit(pointAt(0, 5));
        geo.fail(1);
        resolveIp(pointAt(0, null, 'ip'));
        await drain();
        await clock.tick(200);
        assert.deepEqual(fixes, []);
        assert.deepEqual(errors, [], 'abort itself is not an error');
    });
});

// ---------------------------------------------------------------------------
// trackWithWatch (iOS)
// ---------------------------------------------------------------------------

const iosPosition = (raw) => ({ ...raw, source: 'native' });
const iOS_TIMESTAMP = 1_000_000;

await test('trackWithWatch: default 60 s maxAge drops stale fixes and accepts fresh ones', async () => {
    await withClock(async () => {
        const harness = watchGeolocation();
        const fixes = [];
        const controller = new AbortController();
        const started = trackWithWatch({
            watch: harness.watch,
            clearWatch: harness.clearWatch,
            toPosition: iosPosition,
            timeout: 5_000,
            now: () => iOS_TIMESTAMP,
            onFix: (fix) => fixes.push(fix),
            onError: () => {},
            signal: controller.signal
        });
        await started;
        harness.emit({ lng: BASE_LNG, lat: BASE_LAT, accuracy: 10, timestamp: iOS_TIMESTAMP - 60_001 });
        harness.emit({ lng: BASE_LNG, lat: BASE_LAT, accuracy: 10, timestamp: iOS_TIMESTAMP - 60_000 });
        assert.deepEqual(fixes.map((fix) => fix.accuracy), [10]);
        assert.equal(fixes[0].lng, BASE_LNG);
        controller.abort();
        await drain();
    });
});

await test('trackWithWatch: explicit maxAge rejects one millisecond too old', async () => {
    await withClock(async () => {
        const harness = watchGeolocation();
        const fixes = [];
        const controller = new AbortController();
        const started = trackWithWatch({
            watch: harness.watch,
            clearWatch: harness.clearWatch,
            toPosition: iosPosition,
            maxAge: 1_000,
            timeout: 5_000,
            now: () => iOS_TIMESTAMP,
            onFix: (fix) => fixes.push(fix),
            signal: controller.signal
        });
        await started;
        harness.emit({ lng: BASE_LNG, lat: BASE_LAT, accuracy: 9, timestamp: iOS_TIMESTAMP - 1_001 });
        assert.equal(fixes.length, 0);
        harness.emit({ lng: BASE_LNG, lat: BASE_LAT, accuracy: 8, timestamp: iOS_TIMESTAMP - 1_000 });
        assert.deepEqual(fixes.map((fix) => fix.accuracy), [8]);
        controller.abort();
        await drain();
    });
});

await test('trackWithWatch: OS-PLUG-GLOC-0002 is non-fatal and clears on the next fix', async () => {
    await withClock(async () => {
        const harness = watchGeolocation();
        const fixes = [];
        const errors = [];
        const controller = new AbortController();
        const started = trackWithWatch({
            watch: harness.watch,
            clearWatch: harness.clearWatch,
            toPosition: iosPosition,
            now: () => iOS_TIMESTAMP,
            timeout: 5_000,
            onFix: (fix) => fixes.push(fix),
            onError: (error) => errors.push(error.code),
            signal: controller.signal
        });
        await started;
        harness.emit(null, { code: 'OS-PLUG-GLOC-0002', message: 'temporarily unavailable' });
        assert.deepEqual(errors, []);
        assert.deepEqual(harness.cleared, []);
        harness.emit({ lng: BASE_LNG, lat: BASE_LAT, accuracy: 14, timestamp: iOS_TIMESTAMP });
        assert.deepEqual(fixes.map((fix) => fix.accuracy), [14]);
        controller.abort();
        await drain();
    });
});

await test('trackWithWatch: 0003/0007/0010 and unknown codes are fatal and clear the watch', async () => {
    const cases = [
        ['OS-PLUG-GLOC-0003', LOCATION_ERROR.PERMISSION_DENIED],
        ['OS-PLUG-GLOC-0007', LOCATION_ERROR.SERVICES_DISABLED],
        ['OS-PLUG-GLOC-0010', LOCATION_ERROR.TIMEOUT],
        ['OS-PLUG-GLOC-9999', LOCATION_ERROR.UNKNOWN]
    ];
    for (const [code, expected] of cases) {
        await withClock(async () => {
            const harness = watchGeolocation();
            const errors = [];
            const fixes = [];
            const controller = new AbortController();
            const started = trackWithWatch({
                watch: harness.watch,
                clearWatch: harness.clearWatch,
                toPosition: iosPosition,
                now: () => iOS_TIMESTAMP,
                timeout: 5_000,
                onFix: (fix) => fixes.push(fix),
                onError: (error) => errors.push(error.code),
                signal: controller.signal
            });
            await started;
            harness.emit(null, { code, message: code });
            harness.emit(null, { code, message: code });
            await drain();
            harness.emit({ lng: BASE_LNG, lat: BASE_LAT, accuracy: 5, timestamp: iOS_TIMESTAMP });
            assert.deepEqual(errors, [expected], code);
            assert.deepEqual(fixes, [], `${code} stops callbacks`);
            assert.deepEqual(harness.cleared, ['watch-1'], `${code} clears`);
            controller.abort();
            await drain();
        });
    }
});

await test('trackWithWatch: abort during setup clears the id when it arrives and suppresses fixes', async () => {
    await withClock(async () => {
        let resolveWatch;
        const harness = watchGeolocation(() => new Promise((resolve) => { resolveWatch = resolve; }));
        const fixes = [];
        const errors = [];
        const controller = new AbortController();
        const started = trackWithWatch({
            watch: harness.watch,
            clearWatch: harness.clearWatch,
            toPosition: iosPosition,
            now: () => iOS_TIMESTAMP,
            timeout: 5_000,
            onFix: (fix) => fixes.push(fix),
            onError: (error) => errors.push(error.code),
            signal: controller.signal
        });
        await drain(); // watch() has been called and its id promise is still pending
        controller.abort();
        await drain();
        resolveWatch('late-watch');
        await started;
        await drain();
        harness.emit({ lng: BASE_LNG, lat: BASE_LAT, accuracy: 4, timestamp: iOS_TIMESTAMP });
        assert.deepEqual(harness.cleared, ['late-watch']);
        assert.deepEqual(fixes, []);
        assert.deepEqual(errors, []);
    });
});

await test('trackWithWatch: timeout without a fix reports TIMEOUT and clears', async () => {
    await withClock(async (clock) => {
        const harness = watchGeolocation();
        const errors = [];
        const controller = new AbortController();
        const started = trackWithWatch({
            watch: harness.watch,
            clearWatch: harness.clearWatch,
            toPosition: iosPosition,
            timeout: 75,
            now: () => iOS_TIMESTAMP,
            onFix: () => {},
            onError: (error) => errors.push(error.code),
            signal: controller.signal
        });
        await started;
        await clock.tick(75);
        assert.deepEqual(errors, [LOCATION_ERROR.TIMEOUT]);
        assert.deepEqual(harness.cleared, ['watch-1']);
        controller.abort();
        await drain();
    });
});

// ---------------------------------------------------------------------------
// trackWithPlugin (Android)
// ---------------------------------------------------------------------------

await test('trackWithPlugin: listeners precede startWatch, default interval is 2000', async () => {
    const plugin = androidPlugin();
    const controller = new AbortController();
    await trackWithPlugin({
        plugin,
        onFix: () => {},
        onError: () => {},
        signal: controller.signal
    });
    const types = plugin.calls.map((call) => call.type === 'addListener' ? `add:${call.name}` : call.type);
    assert.deepEqual(types, ['add:locationUpdate', 'add:locationError', 'startWatch']);
    assert.deepEqual(plugin.calls[2].options, { interval: 2000 });
    controller.abort();
    await drain();
});

await test('trackWithPlugin: WGS84 is converted to GCJ-02, other coord types unchanged', async () => {
    const plugin = androidPlugin();
    const fixes = [];
    const controller = new AbortController();
    await trackWithPlugin({
        plugin,
        interval: 500,
        now: () => 1_000,
        onFix: (fix) => fixes.push(fix),
        onError: () => {},
        signal: controller.signal
    });
    assert.deepEqual(plugin.calls.find((call) => call.type === 'startWatch').options, { interval: 500 });
    plugin.emit('locationUpdate', {
        longitude: BASE_LNG, latitude: BASE_LAT, accuracy: 11, coordType: 'WGS84', timestamp: 1
    });
    plugin.emit('locationUpdate', {
        longitude: BASE_LNG, latitude: BASE_LAT, accuracy: 9, coordType: 'GCJ02', timestamp: 2
    });
    assert.equal(fixes.length, 2);
    assert.equal(fixes[0].converted, true);
    assert.equal(fixes[0].coordSystem, 'GCJ-02');
    assert.notEqual(fixes[0].lng, BASE_LNG);
    assert.notEqual(fixes[0].lat, BASE_LAT);
    assert.equal(fixes[1].converted, false);
    assert.equal(fixes[1].lng, BASE_LNG);
    assert.equal(fixes[1].lat, BASE_LAT);
    controller.abort();
    await drain();
});

await test('trackWithPlugin: AMAP_* locationError is non-fatal', async () => {
    const plugin = androidPlugin();
    const fixes = [];
    const errors = [];
    const controller = new AbortController();
    await trackWithPlugin({
        plugin,
        now: () => 1_000,
        onFix: (fix) => fixes.push(fix),
        onError: (error) => errors.push(error.code),
        signal: controller.signal
    });
    plugin.emit('locationError', { code: 'AMAP_NETWORK_ERROR', message: 'amap error' });
    await drain();
    assert.deepEqual(errors, [], 'AMAP_* codes are transient');
    assert.deepEqual(plugin.calls.filter((call) => call.type === 'stopWatch'), []);
    plugin.emit('locationUpdate', {
        longitude: BASE_LNG, latitude: BASE_LAT, accuracy: 18, coordType: 'GCJ02', timestamp: 3
    });
    assert.equal(fixes.length, 1);
    controller.abort();
    await drain();
});

// AMap 错误码 12 是「缺少定位权限」：插件本身把它报成 PERMISSION_DENIED，万一以 AMAP_12 到达也按拒绝处理。
// （任务单里「AMAP_* 不致命」的写法漏了这个例外，2026-12-01 按高德错误码含义改了这条断言）
await test('trackWithPlugin: AMAP_12 (missing permission) is fatal like PERMISSION_DENIED', async () => {
    const plugin = androidPlugin();
    const errors = [];
    const controller = new AbortController();
    await trackWithPlugin({
        plugin,
        now: () => 1_000,
        onFix: () => {},
        onError: (error) => errors.push(error.code),
        signal: controller.signal
    });
    plugin.emit('locationError', { code: 'AMAP_12', message: 'amap error' });
    await drain();
    assert.deepEqual(errors, [LOCATION_ERROR.PERMISSION_DENIED]);
    assert.equal(plugin.calls.filter((call) => call.type === 'stopWatch').length, 1);
    controller.abort();
    await drain();
});

await test('trackWithPlugin: permission/service errors are fatal once and clean up', async () => {
    for (const code of ['PERMISSION_DENIED', 'SERVICES_DISABLED']) {
        const plugin = androidPlugin();
        const errors = [];
        const controller = new AbortController();
        await trackWithPlugin({
            plugin,
            onFix: () => {},
            onError: (error) => errors.push(error.code),
            signal: controller.signal
        });
        plugin.emit('locationError', { code });
        plugin.emit('locationError', { code });
        await drain();
        assert.deepEqual(errors, [code], code);
        assert.equal(plugin.calls.filter((call) => call.type === 'stopWatch').length, 1, `${code} stopWatch once`);
        assert.equal(plugin.calls.filter((call) => call.type === 'removeListener').length, 2, `${code} remove both`);
        assert.equal(plugin.hasListener('locationUpdate'), false);
        assert.equal(plugin.hasListener('locationError'), false);
        controller.abort();
        await drain();
    }
});

await test('trackWithPlugin: startWatch rejection is fatal and cleans up listeners', async () => {
    const plugin = androidPlugin({
        startWatch: () => Promise.reject({ code: 'PERMISSION_DENIED', message: 'denied' })
    });
    const errors = [];
    const controller = new AbortController();
    await trackWithPlugin({
        plugin,
        onFix: () => {},
        onError: (error) => errors.push(error.code),
        signal: controller.signal
    });
    await drain();
    assert.deepEqual(errors, [LOCATION_ERROR.PERMISSION_DENIED]);
    assert.equal(plugin.hasListener('locationUpdate'), false);
    assert.equal(plugin.hasListener('locationError'), false);
    assert.equal(plugin.calls.filter((call) => call.type === 'stopWatch').length, 1);
    controller.abort();
    await drain();
});

await test('trackWithPlugin: abort removes both listeners, stops watch and ignores late events', async () => {
    const plugin = androidPlugin();
    const fixes = [];
    const errors = [];
    const controller = new AbortController();
    await trackWithPlugin({
        plugin,
        onFix: (fix) => fixes.push(fix),
        onError: (error) => errors.push(error.code),
        signal: controller.signal
    });
    controller.abort();
    await drain();
    plugin.emit('locationUpdate', {
        longitude: BASE_LNG, latitude: BASE_LAT, accuracy: 4, coordType: 'GCJ02', timestamp: 4
    });
    plugin.emit('locationError', { code: 'PERMISSION_DENIED' });
    await drain();
    assert.deepEqual(fixes, []);
    assert.deepEqual(errors, [], 'abort is not reported as an error');
    assert.equal(plugin.calls.filter((call) => call.type === 'removeListener').length, 2);
    assert.equal(plugin.calls.filter((call) => call.type === 'stopWatch').length, 1);
});

await test('trackWithPlugin: abort during listener setup never starts watch and releases the attached listener', async () => {
    const plugin = androidPlugin();
    const controller = new AbortController();
    const pending = trackWithPlugin({
        plugin,
        onFix: () => {},
        onError: () => {},
        signal: controller.signal
    });
    controller.abort();
    await pending;
    await drain();
    assert.equal(plugin.calls.some((call) => call.type === 'startWatch'), false);
    assert.equal(plugin.calls.filter((call) => call.type === 'removeListener').length, 1);
});

// ---------------------------------------------------------------------------
// compass
// ---------------------------------------------------------------------------

await test('headingFromOrientationEvent: webkit heading priority and invalid calibration', async () => {
    const preferred = headingFromOrientationEvent({
        webkitCompassHeading: 270,
        webkitCompassAccuracy: 15,
        alpha: 20,
        absolute: false
    }, 0);
    assert.deepEqual(preferred, { heading: 270, accuracy: 15 });
    assert.equal(headingFromOrientationEvent({
        webkitCompassHeading: 270,
        webkitCompassAccuracy: -1,
        absolute: true,
        alpha: 20
    }), null);
    const missingAccuracy = headingFromOrientationEvent({ webkitCompassHeading: 350, alpha: 0, absolute: true }, 20);
    assert.deepEqual(missingAccuracy, { heading: 10, accuracy: null });
});

await test('headingFromOrientationEvent: absolute alpha formula and screen angle normalization', async () => {
    assert.deepEqual(headingFromOrientationEvent({ alpha: 90, absolute: true }, 0), { heading: 270, accuracy: null });
    assert.deepEqual(headingFromOrientationEvent({ alpha: 90, absolute: true }, 30), { heading: 300, accuracy: null });
    assert.deepEqual(headingFromOrientationEvent({ alpha: 0, absolute: true }, 0), { heading: 0, accuracy: null });
    assert.deepEqual(headingFromOrientationEvent({ alpha: -10, absolute: true }, 0), { heading: 10, accuracy: null });
    assert.equal(headingFromOrientationEvent({ alpha: 90, absolute: false }, 0), null);
    assert.equal(headingFromOrientationEvent({ alpha: Number.NaN, absolute: true }, 0), null);
    assert.equal(headingFromOrientationEvent({ alpha: 90 }, 0), null);
    assert.equal(headingFromOrientationEvent(null, 0), null);
});

await test('requestCompassPermission: ios unsupported, android granted, web requests synchronously', async () => {
    let iosCalls = 0;
    const iosResult = requestCompassPermission({
        platform: 'ios',
        win: { DeviceOrientationEvent: { requestPermission() { iosCalls += 1; } } }
    });
    assert.equal(await iosResult, 'unsupported');
    assert.equal(iosCalls, 0, 'ios must not call the web permission API');

    assert.equal(await requestCompassPermission({ platform: 'android', win: {} }), 'granted');
    assert.equal(await requestCompassPermission({ platform: 'web', win: {} }), 'unsupported');

    class NoRequest extends Object {}
    assert.equal(await requestCompassPermission({ platform: 'web', win: { DeviceOrientationEvent: NoRequest } }), 'granted');

    let called = false;
    class Granted {
        static requestPermission() {
            called = true;
            return Promise.resolve('granted');
        }
    }
    const promised = requestCompassPermission({ platform: 'web', win: { DeviceOrientationEvent: Granted } });
    assert.equal(called, true, 'requestPermission must be called in the same task as requestCompassPermission');
    assert.equal(await promised, 'granted');

    class Denied {
        static requestPermission() { return Promise.resolve('denied'); }
    }
    assert.equal(await requestCompassPermission({ platform: 'web', win: { DeviceOrientationEvent: Denied } }), 'denied');

    class Rejects {
        static requestPermission() { return Promise.reject(new Error('nope')); }
    }
    assert.equal(await requestCompassPermission({ platform: 'web', win: { DeviceOrientationEvent: Rejects } }), 'denied');

    class Throws {
        static requestPermission() { throw new Error('sync'); }
    }
    assert.equal(await requestCompassPermission({ platform: 'web', win: { DeviceOrientationEvent: Throws } }), 'denied');
});

await test('startCompass web: listens to absolute events, <1 degree suppressed, stop removes listener', async () => {
    const win = fakeWebWindow({ absolute: true });
    const scheduled = [];
    const headings = [];
    const stop = startCompass({
        win,
        permission: Promise.resolve('granted'),
        platform: 'web',
        onHeading: (value) => headings.push(value),
        schedule: (fn) => scheduled.push(fn)
    });
    await drain();
    assert.equal(win.listenerCount('deviceorientationabsolute'), 1);
    assert.equal(win.listenerCount('deviceorientation'), 0);
    win.dispatch('deviceorientationabsolute', { alpha: 90, beta: 0, gamma: 0, absolute: true });
    assert.deepEqual(headings, [], 'delivery is scheduled, not synchronous');
    while (scheduled.length) scheduled.shift()();
    assert.deepEqual(headings, [{ heading: 270, accuracy: null }]);
    win.dispatch('deviceorientationabsolute', { alpha: 90.5, absolute: true });
    while (scheduled.length) scheduled.shift()();
    assert.equal(headings.length, 1, '< 1 degree change is suppressed');
    win.dispatch('deviceorientationabsolute', { alpha: 89, absolute: true });
    while (scheduled.length) scheduled.shift()();
    assert.deepEqual(headings.at(-1), { heading: 271, accuracy: null });
    stop();
    assert.equal(win.listenerCount('deviceorientationabsolute'), 0);
    win.dispatch('deviceorientationabsolute', { alpha: 0, absolute: true });
    assert.equal(scheduled.length, 0, 'stopped compass ignores events');
});

await test('startCompass web: relative absolute:false events do not clear a known heading', async () => {
    const win = fakeWebWindow({ absolute: true });
    const scheduled = [];
    const headings = [];
    const stop = startCompass({
        win,
        permission: Promise.resolve('granted'),
        platform: 'web',
        onHeading: (value) => headings.push(value),
        schedule: (fn) => scheduled.push(fn)
    });
    await drain();
    win.dispatch('deviceorientationabsolute', { alpha: 80, absolute: true });
    while (scheduled.length) scheduled.shift()();
    assert.deepEqual(headings, [{ heading: 280, accuracy: null }]);
    win.dispatch('deviceorientationabsolute', { alpha: 30, absolute: false });
    while (scheduled.length) scheduled.shift()();
    assert.deepEqual(headings, [{ heading: 280, accuracy: null }], 'relative event is not direction data');
    stop();
});

await test('startCompass web: denied/pending permission installs no listener; stop before grant is safe', async () => {
    const deniedWin = fakeWebWindow();
    const deniedStop = startCompass({
        win: deniedWin,
        permission: Promise.resolve('denied'),
        platform: 'web',
        onHeading: () => {}
    });
    await drain();
    assert.equal(deniedWin.listenerCount('deviceorientationabsolute'), 0);
    deniedStop();

    let grant;
    const pendingWin = fakeWebWindow();
    const pendingStop = startCompass({
        win: pendingWin,
        permission: new Promise((resolve) => { grant = resolve; }),
        platform: 'web',
        onHeading: () => {}
    });
    pendingStop();
    grant('granted');
    await drain();
    assert.equal(pendingWin.listenerCount('deviceorientationabsolute'), 0);
});

await test('startCompass android: plugin heading listener, startHeading, stopHeading and removal', async () => {
    const calls = [];
    let headingListener;
    const plugin = {
        addListener(name, listener) {
            calls.push(`add:${name}`);
            headingListener = listener;
            return Promise.resolve({ remove() { calls.push('remove:heading'); } });
        },
        startHeading() { calls.push('startHeading'); return Promise.resolve(); },
        stopHeading() { calls.push('stopHeading'); return Promise.resolve(); }
    };
    const scheduled = [];
    const headings = [];
    const stop = startCompass({
        platform: 'android',
        permission: Promise.resolve('denied'),
        loadPlugin: () => Promise.resolve({ plugin }),
        onHeading: (value) => headings.push(value),
        schedule: (fn) => scheduled.push(fn)
    });
    await drain();
    assert.deepEqual(calls, ['add:heading', 'startHeading']);
    headingListener({ heading: 350, accuracy: 5 });
    while (scheduled.length) scheduled.shift()();
    assert.deepEqual(headings, [{ heading: 350, accuracy: 5 }]);
    stop();
    await drain();
    assert.deepEqual(calls, ['add:heading', 'startHeading', 'remove:heading', 'stopHeading']);
});

await test('beamWidth: null -> 60, clamp 40..90', async () => {
    assert.equal(beamWidth(null), 60);
    assert.equal(beamWidth(0), 40);
    assert.equal(beamWidth(5), 40);
    assert.equal(beamWidth(10), 40);
    assert.equal(beamWidth(15), 50);
    assert.equal(beamWidth(35), 90);
    assert.equal(beamWidth(60), 90);
});

await test('unwrapAngle: nearest equivalent across north and full turns', async () => {
    assert.equal(unwrapAngle(350, 10), 370);
    assert.equal(unwrapAngle(10, 350), -10);
    assert.equal(unwrapAngle(10, 370), 10);
    assert.equal(unwrapAngle(undefined, 25), 25);
    assert.equal(unwrapAngle(720, 0), 720);
});

// ---------------------------------------------------------------------------
// locationTracking state machine
// ---------------------------------------------------------------------------

await test('locationTracking: off -> acquiring -> on/following, first flag only once', async () => {
    const harness = locationTrackingHarness();
    const { tracking } = harness;
    assert.equal(tracking.mode, LOCATE_MODE.OFF);
    assert.equal(tracking.following, false);
    assert.equal(tracking.running, false);

    tracking.start({ compassPermission: 'permission-promise' });
    assert.equal(tracking.mode, LOCATE_MODE.ACQUIRING);
    assert.equal(tracking.following, true);
    assert.equal(harness.states.at(-1).mode, LOCATE_MODE.ACQUIRING);
    assert.equal(harness.compassCalls.length, 1, 'compass starts with the tap');
    assert.equal(harness.compassCalls[0].permission, 'permission-promise');

    await drain();
    assert.equal(harness.trackCalls.length, 1);
    assert.equal(harness.trackCalls[0].prompt, true);
    const session = harness.trackCalls[0];
    session.onFix(pointAt(0, 10));
    assert.equal(tracking.mode, LOCATE_MODE.ON);
    assert.equal(tracking.following, true);
    assert.deepEqual(
        { first: harness.fixes[0].first, device: harness.fixes[0].device },
        { first: true, device: true }
    );
    session.onFix(pointAt(40, 10));
    assert.equal(harness.fixes[1].first, false);
    assert.equal(harness.fixes[1].device, true);

    tracking.setFollowing(false);
    assert.equal(tracking.mode, LOCATE_MODE.ON);
    assert.equal(tracking.following, false);
    assert.equal(harness.states.at(-1).following, false);
    tracking.setFollowing(true);
    assert.equal(tracking.following, true);

    tracking.stop();
    assert.equal(tracking.mode, LOCATE_MODE.OFF);
    assert.equal(tracking.following, false);
    assert.equal(session.signal.aborted, true);
    assert.deepEqual(harness.headings, [null]);
    const fixesBefore = harness.fixes.length;
    session.onFix(pointAt(80, 10));
    session.onError(new LocationError(LOCATION_ERROR.TIMEOUT));
    assert.equal(harness.fixes.length, fixesBefore);
    assert.deepEqual(harness.errors, []);
});

await test('locationTracking: setFollowing is a no-op while off', async () => {
    const harness = locationTrackingHarness();
    harness.tracking.setFollowing(true);
    assert.equal(harness.tracking.following, false);
    assert.deepEqual(harness.states, []);
});

await test('locationTracking: cancel while acquiring aborts and ignores late fix/error', async () => {
    const harness = locationTrackingHarness();
    harness.tracking.start();
    harness.tracking.stop();
    assert.equal(harness.tracking.mode, LOCATE_MODE.OFF);
    assert.equal(harness.tracking.following, false);
    await drain();
    assert.equal(harness.trackCalls.length, 1);
    const session = harness.trackCalls[0];
    assert.equal(session.signal.aborted, true);
    session.onFix(pointAt(0, 10));
    session.onError(new LocationError(LOCATION_ERROR.PERMISSION_DENIED));
    assert.deepEqual(harness.fixes, []);
    assert.deepEqual(harness.errors, []);
    assert.equal(harness.tracking.mode, LOCATE_MODE.OFF);
});

await test('locationTracking: IP fix is first but not device; first device fix does not re-zoom', async () => {
    const harness = locationTrackingHarness();
    harness.tracking.start();
    await drain();
    const session = harness.trackCalls[0];
    session.onFix(pointAt(0, null, 'ip'));
    assert.equal(harness.fixes[0].first, true);
    assert.equal(harness.fixes[0].device, false);
    assert.equal(harness.tracking.mode, LOCATE_MODE.ACQUIRING, 'IP fix must not complete acquisition');
    session.onFix(pointAt(10, 12, 'browser'));
    assert.equal(harness.fixes[1].first, false, 'the first position already happened');
    assert.equal(harness.fixes[1].device, true);
    assert.equal(harness.tracking.mode, LOCATE_MODE.ON);
    harness.tracking.stop();
});

await test('locationTracking: fatal error and track rejection both return to off with onError', async () => {
    const harness = locationTrackingHarness();
    harness.tracking.start();
    await drain();
    harness.trackCalls[0].onError(new LocationError(LOCATION_ERROR.PERMISSION_DENIED));
    assert.equal(harness.tracking.mode, LOCATE_MODE.OFF);
    assert.equal(harness.tracking.following, false);
    assert.equal(harness.errors[0].code, LOCATION_ERROR.PERMISSION_DENIED);
    assert.equal(harness.trackCalls[0].signal.aborted, true);

    const rejected = locationTrackingHarness();
    rejected.setTrackReturn(() => Promise.reject(new Error('start failed')));
    rejected.tracking.start();
    await drain();
    assert.equal(rejected.tracking.mode, LOCATE_MODE.OFF);
    assert.equal(rejected.errors.length, 1);
    assert.match(rejected.errors[0].message, /start failed/);
});

await test('locationTracking: pause keeps ON, stops compass and reports null heading; resume has prompt false', async () => {
    const harness = locationTrackingHarness();
    harness.tracking.start({ compassPermission: 'perm' });
    await drain();
    harness.trackCalls[0].onFix(pointAt(0, 10));
    assert.equal(harness.tracking.mode, LOCATE_MODE.ON);
    const firstCompass = harness.compassCalls[0];
    firstCompass.onHeading({ heading: 270, accuracy: 10 });
    assert.deepEqual(harness.headings.at(-1), { heading: 270, accuracy: 10 });

    harness.tracking.setActive(false);
    assert.equal(harness.tracking.mode, LOCATE_MODE.ON);
    assert.equal(harness.tracking.running, false);
    assert.equal(harness.trackCalls[0].signal.aborted, true);
    assert.deepEqual(harness.headings.at(-1), null, 'pause hides the beam');
    firstCompass.onHeading({ heading: 100, accuracy: 10 });
    assert.deepEqual(harness.headings.at(-1), null, 'old compass session is ignored');

    harness.tracking.setActive(true);
    await drain();
    assert.equal(harness.trackCalls.length, 2);
    assert.equal(harness.trackCalls[1].prompt, false, 'resume must not prompt for permission again');
    assert.equal(harness.trackCalls[1].signal.aborted, false);
    assert.equal(harness.compassCalls.length, 2);
    assert.equal(harness.compassCalls[1].permission, 'perm');
    assert.equal(harness.tracking.mode, LOCATE_MODE.ON);
    harness.tracking.stop();
});

await test('locationTracking: resume with revoked permission returns to off and reports the reason', async () => {
    const harness = locationTrackingHarness();
    harness.tracking.start();
    await drain();
    harness.trackCalls[0].onFix(pointAt(0, 10));
    harness.tracking.setActive(false);
    harness.tracking.setActive(true);
    await drain();
    assert.equal(harness.trackCalls[1].prompt, false);
    harness.trackCalls[1].onError(new LocationError(LOCATION_ERROR.PERMISSION_DENIED));
    assert.equal(harness.tracking.mode, LOCATE_MODE.OFF);
    assert.equal(harness.tracking.following, false);
    assert.equal(harness.errors[0].code, LOCATION_ERROR.PERMISSION_DENIED);
});

await test('locationTracking: dispose aborts, silences late callbacks and leaves mode off', async () => {
    const harness = locationTrackingHarness();
    harness.tracking.start();
    await drain();
    const session = harness.trackCalls[0];
    harness.tracking.dispose();
    assert.equal(harness.tracking.mode, LOCATE_MODE.OFF);
    assert.equal(harness.tracking.running, false);
    assert.equal(session.signal.aborted, true);
    session.onFix(pointAt(0, 10));
    session.onError(new Error('late'));
    await drain();
    assert.deepEqual(harness.fixes, []);
    assert.deepEqual(harness.errors, []);
});

await test('dotFarFromCenter: 48 px floor and 15% short-side threshold, strictly greater', async () => {
    const point = [BASE_LNG, BASE_LAT];
    assert.equal(dotFarFromCenter(mapWithPixels({ dot: { x: 148, y: 100 }, center: { x: 100, y: 100 }, width: 300, height: 800 }), point), false);
    assert.equal(dotFarFromCenter(mapWithPixels({ dot: { x: 149, y: 100 }, center: { x: 100, y: 100 }, width: 300, height: 800 }), point), true);

    assert.equal(dotFarFromCenter(mapWithPixels({ dot: { x: 189.9, y: 100 }, center: { x: 100, y: 100 }, width: 1000, height: 600 }), point), false);
    assert.equal(dotFarFromCenter(mapWithPixels({ dot: { x: 190, y: 100 }, center: { x: 100, y: 100 }, width: 1000, height: 600 }), point), false);
    assert.equal(dotFarFromCenter(mapWithPixels({ dot: { x: 191, y: 100 }, center: { x: 100, y: 100 }, width: 1000, height: 600 }), point), true);
});

await test('dotFarFromCenter: AMap getX/getY and missing geometry', async () => {
    const point = [BASE_LNG, BASE_LAT];
    assert.equal(dotFarFromCenter(mapWithPixels({
        dot: { x: 170, y: 100 }, center: { x: 100, y: 100 }, width: 300, height: 300, style: 'amap'
    }), point), true);
    assert.equal(dotFarFromCenter(null, point), false);
    assert.equal(dotFarFromCenter({}, point), false);
    assert.equal(dotFarFromCenter({
        getCenter: () => 'CENTER',
        lngLatToContainer: () => null
    }, point), false);
});

// ---------------------------------------------------------------------------
// locationReport
// ---------------------------------------------------------------------------

function reporterHarness(sendImpl) {
    const calls = [];
    const reporter = createLocationReporter((...args) => {
        calls.push(args);
        return sendImpl ? sendImpl(...args) : Promise.resolve();
    });
    return { reporter, calls };
}

await test('locationReport: unauthenticated emits nothing; authenticated first fix sends once', async () => {
    const harness = reporterHarness();
    harness.reporter.located({ lat: BASE_LAT, lng: BASE_LNG, accuracy: 10 });
    await drain();
    assert.deepEqual(harness.calls, []);
    harness.reporter.setAuth({ isAuthenticated: false, token: 'token-a', backendUrl: 'http://backend' });
    await drain();
    assert.deepEqual(harness.calls, []);

    harness.reporter.setAuth({ isAuthenticated: true, token: 'token-a', backendUrl: 'http://backend' });
    await drain();
    assert.equal(harness.calls.length, 1);
    assert.deepEqual(harness.calls[0], [
        'http://backend',
        'token-a',
        { lat: BASE_LAT, lng: BASE_LNG }
    ]);
});

await test('locationReport: same token suppresses under 200 m and sends at/over 200 m', async () => {
    const harness = reporterHarness();
    harness.reporter.setAuth({ isAuthenticated: true, token: 't', backendUrl: '' });
    harness.reporter.located({ lat: BASE_LAT, lng: BASE_LNG, accuracy: 15 });
    await drain();
    assert.equal(harness.calls.length, 1);
    harness.reporter.located({ lat: north(100), lng: BASE_LNG, accuracy: 15 });
    await drain();
    assert.equal(harness.calls.length, 1, '100 m is not enough');
    harness.reporter.located({ lat: north(201), lng: BASE_LNG, accuracy: 15 });
    await drain();
    assert.equal(harness.calls.length, 2, '201 m must report');
});

await test('locationReport: coarse (null or >200 m) -> precise (<=100 m) reports within 200 m', async () => {
    const nullHarness = reporterHarness();
    nullHarness.reporter.setAuth({ isAuthenticated: true, token: 't', backendUrl: '' });
    nullHarness.reporter.located({ lat: BASE_LAT, lng: BASE_LNG, accuracy: null });
    await drain();
    nullHarness.reporter.located({ lat: north(20), lng: BASE_LNG, accuracy: 100 });
    await drain();
    assert.equal(nullHarness.calls.length, 2, 'unknown -> 100 m is precise');
    nullHarness.reporter.located({ lat: north(30), lng: BASE_LNG, accuracy: 50 });
    await drain();
    assert.equal(nullHarness.calls.length, 2, 'already precise stays suppressed');

    const coarseHarness = reporterHarness();
    coarseHarness.reporter.setAuth({ isAuthenticated: true, token: 't', backendUrl: '' });
    coarseHarness.reporter.located({ lat: BASE_LAT, lng: BASE_LNG, accuracy: 201 });
    await drain();
    coarseHarness.reporter.located({ lat: north(20), lng: BASE_LNG, accuracy: 101 });
    await drain();
    assert.equal(coarseHarness.calls.length, 1, '101 m is not precise enough');
    coarseHarness.reporter.located({ lat: north(30), lng: BASE_LNG, accuracy: 99 });
    await drain();
    assert.equal(coarseHarness.calls.length, 2, '99 m qualifies');

    const exactly200 = reporterHarness();
    exactly200.reporter.setAuth({ isAuthenticated: true, token: 't', backendUrl: '' });
    exactly200.reporter.located({ lat: BASE_LAT, lng: BASE_LNG, accuracy: 200 });
    await drain();
    exactly200.reporter.located({ lat: north(20), lng: BASE_LNG, accuracy: 50 });
    await drain();
    assert.equal(exactly200.calls.length, 1, 'accuracy 200 is not > 200');
});

await test('locationReport: token change reports the latest fix; repeated same token does not', async () => {
    const harness = reporterHarness();
    harness.reporter.setAuth({ isAuthenticated: true, token: 'a', backendUrl: '' });
    harness.reporter.located({ lat: BASE_LAT, lng: BASE_LNG, accuracy: 10 });
    await drain();
    assert.equal(harness.calls.length, 1);
    harness.reporter.setAuth({ isAuthenticated: true, token: 'b', backendUrl: '' });
    await drain();
    assert.equal(harness.calls.length, 2);
    assert.equal(harness.calls[1][1], 'b');
    harness.reporter.setAuth({ isAuthenticated: true, token: 'b', backendUrl: '' });
    await drain();
    assert.equal(harness.calls.length, 2);
});

await test('locationReport: failed send does not loop, but a new fix or setAuth may retry', async () => {
    let failFirst = true;
    const harness = reporterHarness(() => {
        if (failFirst) {
            failFirst = false;
            return Promise.reject(new Error('offline'));
        }
        return Promise.resolve();
    });
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        harness.reporter.setAuth({ isAuthenticated: true, token: 't', backendUrl: '' });
        harness.reporter.located({ lat: BASE_LAT, lng: BASE_LNG, accuracy: 10 });
        await drain();
        await drain();
        assert.equal(harness.calls.length, 1, 'no automatic retry loop');
        harness.reporter.located({ lat: north(10), lng: BASE_LNG, accuracy: 10 });
        await drain();
        assert.equal(harness.calls.length, 2, 'new fix retries');
        failFirst = true;
        harness.reporter.located({ lat: north(300), lng: BASE_LNG, accuracy: 10 });
        await drain();
        assert.equal(harness.calls.length, 3);
        await drain();
        assert.equal(harness.calls.length, 3);
        harness.reporter.setAuth({ isAuthenticated: true, token: 't', backendUrl: '' });
        await drain();
        assert.equal(harness.calls.length, 4, 'setAuth retries the failed current fix');
    } finally {
        console.warn = originalWarn;
    }
});

await test('locationReport: concurrent fixes produce one in-flight send, then serialize the latest', async () => {
    const pending = [];
    const harness = reporterHarness(() => new Promise((resolve) => pending.push(resolve)));
    harness.reporter.setAuth({ isAuthenticated: true, token: 't', backendUrl: '' });
    harness.reporter.located({ lat: BASE_LAT, lng: BASE_LNG, accuracy: 10 });
    harness.reporter.located({ lat: north(250), lng: BASE_LNG, accuracy: 10 });
    await drain();
    assert.equal(harness.calls.length, 1, 'only one send in flight');
    pending.shift()();
    await drain();
    assert.equal(harness.calls.length, 2, 'latest far fix is sent after the first resolves');
    assert.equal(harness.calls[1][2].lat, north(250));
    pending.shift()();
    await drain();
});

// ---------------------------------------------------------------------------
// nativeMap overlay sanitizer
// ---------------------------------------------------------------------------

await test('sanitizeOverlayMarker: heading survives only for kind=location with heading===true', async () => {
    const base = {
        id: 'my-location', kind: 'location', lng: BASE_LNG, lat: BASE_LAT,
        heading: true, fill: '#1677ff', size: 20, zIndex: 3000
    };
    const snapshot = { ...base };
    const kept = sanitizeOverlayMarker(base);
    assert.equal(kept.heading, true);
    assert.deepEqual(base, snapshot, 'input must not be mutated');

    assert.equal(sanitizeOverlayMarker({ ...base, heading: false }).heading, undefined);
    assert.equal(sanitizeOverlayMarker({ ...base, heading: undefined }).heading, undefined);
    assert.equal(sanitizeOverlayMarker({ ...base, heading: 1 }).heading, undefined);
    assert.equal(sanitizeOverlayMarker({ ...base, kind: 'pin' }).heading, undefined);
    assert.equal(sanitizeOverlayMarker({ ...base, kind: 'badge' }).heading, undefined);
    assert.equal(sanitizeOverlayMarker({ ...base, id: '' }), null);
    assert.equal(sanitizeOverlayMarker({ ...base, lng: Number.NaN }), null);
    assert.equal(sanitizeOverlayMarker(null), null);
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

const passed = results.filter((result) => result.ok).length;
console.log(`\n${passed}/${results.length} acceptance checks passed, ${failures} failed.`);
if (failures) {
    console.log('Failed:');
    for (const result of results.filter((item) => !item.ok)) console.log(`- ${result.name}`);
    process.exitCode = 1;
}
