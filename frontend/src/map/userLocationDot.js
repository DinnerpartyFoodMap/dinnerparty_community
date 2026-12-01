// 网页蓝点（高德地图上的自绘标记，样式在 marker-motion.css 的 .fm-user-location）：44px 呼吸光圈 + 18px 蓝点；
// 定位开关打开且有手机朝向时，在蓝点下面画朝向的扇形光束。iOS 原生底图的蓝点与光束在 NativeMapController 里画。
// 不用高德默认标记图：它是协议相对地址（//webapi.amap.com/...），iOS App 的页面协议是 capacitor://，会加载失败显示成问号。

import { beamWidth, unwrapAngle } from '../platform/compass.js';

/**
 * @param {{ label: string, document?: Document }} options
 * @returns {{ element: HTMLElement, setTracking: (on: boolean) => void,
 *             setHeading: (value: {heading: number, accuracy: number|null}|null, mapRotation?: number) => void }}
 */
export function createUserLocationDot({ label, document: doc = globalThis.document }) {
    const element = doc.createElement('div');
    element.className = 'fm-user-location';
    element.setAttribute('role', 'img');
    element.setAttribute('aria-label', label);
    element.dataset.heading = 'off';
    const beam = doc.createElement('div');
    beam.className = 'fm-user-location__beam';
    beam.setAttribute('aria-hidden', 'true');
    element.appendChild(beam);

    let tracking = false;
    let heading = null;
    let rotation = 0;
    // 已显示的连续角度（不取模），新角度按最短方向接上，CSS 过渡不会绕一圈
    let angle = null;

    const render = () => {
        const show = tracking && heading != null;
        element.dataset.heading = show ? 'on' : 'off';
        if (!show) {
            angle = null;
            return;
        }
        // 高德地图被双指旋转时，正北在屏幕上跟着转了同样的角度
        angle = unwrapAngle(angle, heading.heading + rotation);
        beam.style.transform = `rotate(${angle.toFixed(1)}deg)`;
        beam.style.setProperty('--fm-beam-width', `${beamWidth(heading.accuracy)}deg`);
    };

    return {
        element,
        setTracking(next) {
            tracking = !!next;
            render();
        },
        setHeading(next, mapRotation = 0) {
            heading = next && Number.isFinite(next.heading) ? next : null;
            rotation = Number.isFinite(mapRotation) ? mapRotation : 0;
            render();
        }
    };
}
