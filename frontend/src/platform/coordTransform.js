// WGS-84（GPS 原始坐标）→ GCJ-02（高德使用的坐标系）本地转换。
// iOS 系统定位插件、浏览器定位和高德定位 SDK 的境外结果返回 WGS-84；高德 IP 定位与 SDK 国内结果已是 GCJ-02，不能再转换一次。
// 采用公开的近似算法，境外坐标原样返回；误差通常在数米以内。
// “境外”以高德自己的范围为准（见 chinaRegion.js）：常见的 72°E–137.8°E 粗矩形会把大阪、首尔等地也当成境内，
// 定位点因此偏出约 500 米。

import { isInAmapChinaRegion } from './chinaRegion.js';

const A = 6378245.0;
const EE = 0.00669342162296594323;

/** 两点 { lng, lat } 间的地面距离（米）；只比较同一坐标系的两点（持续定位的抖动过滤、上报节流用） */
export function distanceMeters(a, b) {
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function isOutOfChina(lng, lat) {
    return !isInAmapChinaRegion(lng, lat);
}

function transformLat(x, y) {
    let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    ret += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
    ret += (20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin(y / 3.0 * Math.PI)) * 2.0 / 3.0;
    ret += (160.0 * Math.sin(y / 12.0 * Math.PI) + 320 * Math.sin(y * Math.PI / 30.0)) * 2.0 / 3.0;
    return ret;
}

function transformLng(x, y) {
    let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    ret += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
    ret += (20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin(x / 3.0 * Math.PI)) * 2.0 / 3.0;
    ret += (150.0 * Math.sin(x / 12.0 * Math.PI) + 300.0 * Math.sin(x / 30.0 * Math.PI)) * 2.0 / 3.0;
    return ret;
}

/** @returns {{lng: number, lat: number}} */
export function wgs84ToGcj02(lng, lat) {
    if (isOutOfChina(lng, lat)) return { lng, lat };
    return wgs84ToGcj02Raw(lng, lat);
}

/**
 * 不看范围的 GCJ-02 偏移：iOS 原生底图在两套坐标之间换算时用（map/nativeMapFrames.js），
 * 那里已经按地区决定要不要换算。
 * @returns {{lng: number, lat: number}}
 */
export function wgs84ToGcj02Raw(lng, lat) {
    let dLat = transformLat(lng - 105.0, lat - 35.0);
    let dLng = transformLng(lng - 105.0, lat - 35.0);
    const radLat = lat / 180.0 * Math.PI;
    let magic = Math.sin(radLat);
    magic = 1 - EE * magic * magic;
    const sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180.0) / ((A * (1 - EE)) / (magic * sqrtMagic) * Math.PI);
    dLng = (dLng * 180.0) / (A / sqrtMagic * Math.cos(radLat) * Math.PI);
    return { lng: lng + dLng, lat: lat + dLat };
}

/**
 * GCJ-02 → WGS-84（不看范围）。偏移没有解析逆，用不动点迭代：每轮把正向偏移的残差减掉，几轮内收敛到 1e-9 度（毫米级）。
 * @returns {{lng: number, lat: number}}
 */
export function gcj02ToWgs84Raw(lng, lat) {
    let wLng = lng;
    let wLat = lat;
    for (let i = 0; i < 12; i++) {
        const shifted = wgs84ToGcj02Raw(wLng, wLat);
        const dLng = shifted.lng - lng;
        const dLat = shifted.lat - lat;
        wLng -= dLng;
        wLat -= dLat;
        if (Math.abs(dLng) < 1e-10 && Math.abs(dLat) < 1e-10) break;
    }
    return { lng: wLng, lat: wLat };
}
