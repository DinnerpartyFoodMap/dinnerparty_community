import React from "react";
import { createRoot } from "react-dom/client";
import PrivacyConsent from './app/PrivacyConsent.jsx';
import "./styles/tokens.css";
import { getRuntimeConfig } from "./platform/runtimeConfig";
import { getPlatform } from './platform/env.js';
import { t } from './i18n/index.js';
import { installNetworkErrorCopy } from './platform/networkErrors.js';

/**
 * Patch EventTarget.prototype.addEventListener to make touch and wheel events passive by default.
 * This fixes the "[Violation] Added non-passive event listener to a scroll-blocking..." warnings in Chrome
 * usually caused by third-party map libraries like AMap.
 *
 * 显式传入 { passive: false } 的监听器不受影响（面板拖动等需要 preventDefault 的场景应这样注册）。
 * 真机排查地图手势问题时，可在控制台执行 localStorage.setItem('debug.passivePatch', 'off') 后重启以关闭补丁做对比。
 */
(function () {
    let disabled = false;
    try { disabled = window.localStorage.getItem('debug.passivePatch') === 'off'; } catch (e) { /* ignore */ }
    if (disabled || typeof EventTarget === 'undefined') return;
    const originalAddEventListener = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
        const passiveEvents = ['touchstart', 'touchmove', 'mousewheel', 'wheel'];
        if (passiveEvents.includes(type)) {
            if (typeof options === 'boolean') {
                options = { capture: options, passive: true };
            } else if (typeof options === 'object' && options !== null) {
                if (typeof options.passive === 'undefined') {
                    options = { ...options, passive: true };
                }
            } else {
                options = { passive: true };
            }
        }
        return originalAddEventListener.call(this, type, listener, options);
    };
})();

// 断网等连不上本站接口时显示本地化文案，不显示引擎的英文原文（Load failed / Failed to fetch）。要在任何请求之前装上
{
    const { apiBaseUrl, amapServiceHost, resourceBaseUrl } = getRuntimeConfig();
    installNetworkErrorCopy({ origins: [apiBaseUrl, amapServiceHost, resourceBaseUrl] });
}

function ConfigErrorScreen({ errors }) {
    return (
        <div style={{ minHeight: '100vh', padding: '48px 24px', boxSizing: 'border-box', background: 'var(--color-bg-base)', color: 'var(--color-text-primary)', fontFamily: 'system-ui, sans-serif' }}>
            <h2 style={{ marginTop: 0 }}>{t('common:app.configError.title')}</h2>
            <p style={{ color: 'var(--color-text-secondary)' }}>{t('common:app.configError.body')}</p>
            <ul style={{ color: 'var(--color-danger)', fontSize: 15 }}>
                {errors.map((item) => <li key={item}>{item}</li>)}
            </ul>
        </div>
    );
}

document.documentElement.dataset.platform = getPlatform();
const root = createRoot(document.getElementById("root"));

async function startApplication() {
    const [{ default: App }, { initPlatform }, { loadAmap }, { prefetchMarkerTiles }] = await Promise.all([
        import('./app/App.jsx'), import('./platform/nativeShell.js'), import('./platform/amapLoader.js'), import('./map/markerTiles.js')
    ]);
    const config = getRuntimeConfig();
    if (config.errors.length) {
        console.error('运行配置错误', config.errors);
        root.render(<ConfigErrorScreen errors={config.errors} />);
        return;
    }
    document.querySelectorAll('link[data-consent-href]').forEach((link) => {
        link.href = link.dataset.consentHref;
    });
    initPlatform();
    loadAmap().catch((error) => console.warn('地图 SDK 首次加载失败', error));
    // 地图标记的瓦片清单与字典和高德 SDK 并行加载（本机上一份先用），地图建好时就能按视野拉瓦片
    prefetchMarkerTiles(config.apiBaseUrl);
    root.render(<App />);
}

root.render(<PrivacyConsent onAccept={startApplication} />);
