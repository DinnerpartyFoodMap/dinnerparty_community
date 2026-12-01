// The located position reaches PUT /users/me/location even when the App's launch-time
// locate finishes before the sign-in is restored, and is sent once per position and token.
import assert from 'node:assert/strict';
import { createLocationReporter } from '../../../src/map/locationReport.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const sent = [];
let fail = false;
const reporter = createLocationReporter(async (backendUrl, token, position) => {
    sent.push({ backendUrl, token, ...position });
    if (fail) throw new Error('offline');
});
const signedIn = (token) => ({ isAuthenticated: true, token, backendUrl: 'https://api.test' });
const originalWarn = console.warn;
console.warn = () => {};

try {
    // Launch: located while still signed out, then the stored sign-in comes back.
    reporter.located({ lat: 23.05, lng: 113.4, accuracy: 30 });
    await flush();
    assert.deepEqual(sent, [], 'nothing is sent while signed out');
    reporter.setAuth(signedIn('t1'));
    await flush();
    assert.deepEqual(sent, [{ backendUrl: 'https://api.test', token: 't1', lat: 23.05, lng: 113.4 }]);

    // Same position, same token: sent once; a new fix is sent again.
    reporter.setAuth(signedIn('t1'));
    await flush();
    assert.equal(sent.length, 1);
    reporter.located({ lat: 23.06, lng: 113.41 });
    await flush();
    assert.deepEqual(sent.at(-1), { backendUrl: 'https://api.test', token: 't1', lat: 23.06, lng: 113.41 });

    // Another account on the same device gets the current position too.
    reporter.setAuth(signedIn('t2'));
    await flush();
    assert.equal(sent.at(-1).token, 't2');

    // A failed report is retried on the next sign-in change.
    fail = true;
    reporter.located({ lat: 23.07, lng: 113.42 });
    await flush();
    const failedCount = sent.length;
    fail = false;
    reporter.setAuth(signedIn('t2'));
    await flush();
    assert.equal(sent.length, failedCount + 1, 'retried after a failure');

    // Continuous location (the locate switch): small moves are not sent again; 200 m+ is.
    const throttled = [];
    const tracker = createLocationReporter(async (backendUrl, token, position) => { throttled.push(position); });
    tracker.setAuth(signedIn('t3'));
    const north = (m) => 31.2 + m / 111320;
    tracker.located({ lat: north(0), lng: 121.4, accuracy: 15 });
    await flush();
    for (const m of [20, 60, 150]) {
        tracker.located({ lat: north(m), lng: 121.4, accuracy: 10 });
        await flush();
    }
    assert.equal(throttled.length, 1, 'moves under 200 m are not reported');
    tracker.located({ lat: north(230), lng: 121.4, accuracy: 10 });
    await flush();
    assert.equal(throttled.length, 2, '230 m from the last report');
    // A coarse first report (IP / network) is refined once a precise fix arrives nearby.
    const coarse = [];
    const refiner = createLocationReporter(async (backendUrl, token, position) => { coarse.push(position); });
    refiner.setAuth(signedIn('t4'));
    refiner.located({ lat: 31.2, lng: 121.4, accuracy: null });
    await flush();
    refiner.located({ lat: north(80), lng: 121.4, accuracy: 900 });
    await flush();
    assert.equal(coarse.length, 1, 'still coarse: not worth another report');
    refiner.located({ lat: north(120), lng: 121.4, accuracy: 30 });
    await flush();
    assert.equal(coarse.length, 2, 'precise fix after a coarse report');
    refiner.located({ lat: north(130), lng: 121.4, accuracy: 10 });
    await flush();
    assert.equal(coarse.length, 2);
    // A failed report is not retried in a loop.
    let attempts = 0;
    const offline = createLocationReporter(async () => { attempts += 1; throw new Error('offline'); });
    offline.setAuth(signedIn('t5'));
    offline.located({ lat: 31.2, lng: 121.4, accuracy: 10 });
    await flush();
    await flush();
    assert.equal(attempts, 1, 'no retry loop while offline');

    // Signed out or invalid fixes: nothing.
    reporter.setAuth({ isAuthenticated: false, token: null, backendUrl: 'https://api.test' });
    reporter.located({ lat: 23.08, lng: 113.43 });
    reporter.located({ lat: NaN, lng: 113 });
    await flush();
    assert.equal(sent.length, failedCount + 1);
} finally {
    console.warn = originalWarn;
}
console.log('location report tests passed');
