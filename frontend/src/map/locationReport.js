// 记下最近一次“定位”的位置并上报后端（PUT /users/me/location），QQ Bot 的 !随机 以它为中心。
// App 启动时的自动定位常常早于登录状态恢复：定位结果先留着，登录（或换账号）后补报一次。
// 定位开关打开后每隔一两秒就有新位置（2026-11-30）：同一个通行凭证只在离上次**成功**上报的位置够远，
// 或上次报的位置很粗（高德 IP 定位、网络定位）而这次明显更准时才再报。
// 失败后不立即重试，等下次登录状态变化或新位置。
import { distanceMeters } from '../platform/coordTransform.js';

const REPORT_MOVE_M = 200;
const COARSE_ACCURACY_M = 200;
const PRECISE_ACCURACY_M = 100;

function worthReporting(next, sent) {
    if (distanceMeters(sent, next) >= REPORT_MOVE_M) return true;
    const sentCoarse = !Number.isFinite(sent.accuracy) || sent.accuracy > COARSE_ACCURACY_M;
    return sentCoarse && Number.isFinite(next.accuracy) && next.accuracy <= PRECISE_ACCURACY_M;
}

export function createLocationReporter(send) {
    let auth = { isAuthenticated: false, token: null, backendUrl: '' };
    // 最近一次定位到的位置（一直保留，换账号时补报）
    let latest = null;
    // 最后一次成功上报的位置与通行凭证
    let sent = null;
    // 失败的那一次：同一位置、同一凭证不再重试，直到登录状态变化或有新位置
    let failed = null;
    let inFlight = false;

    function flush() {
        const current = latest;
        if (!current || inFlight || !auth.isAuthenticated || !auth.token) return;
        const token = auth.token;
        if (failed && failed.position === current && failed.token === token) return;
        if (sent && sent.token === token && !worthReporting(current, sent)) return;
        inFlight = true;
        Promise.resolve()
            .then(() => send(auth.backendUrl, token, { lat: current.lat, lng: current.lng }))
            .then(() => {
                sent = { lat: current.lat, lng: current.lng, accuracy: current.accuracy, token };
                failed = null;
            }, (error) => {
                failed = { position: current, token };
                console.warn("记录定位失败", error);
            })
            .finally(() => {
                inFlight = false;
                // 上报期间来了新位置或换了账号：按最新状态再看一次
                flush();
            });
    }

    return {
        setAuth(next) {
            auth = { isAuthenticated: !!next.isAuthenticated, token: next.token || null, backendUrl: next.backendUrl || '' };
            failed = null;
            flush();
        },
        located({ lat, lng, accuracy }) {
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
            latest = { lat, lng, accuracy: Number.isFinite(accuracy) ? accuracy : null };
            flush();
        }
    };
}
