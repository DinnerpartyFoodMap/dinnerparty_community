// 打卡表单的上限（网页面板、原生面板与 usePlaceCheckIn 共用）
export const CHECK_IN_PHOTO_LIMIT = 3;
export const CHECK_IN_DESCRIPTION_LIMIT = 1000;
// 打卡定位：精度要求与后端 placeCheckIns.js 的 MAX_ACCURACY_M 相同（距离要求 100 米只在后端判断）；
// 最多等 15 秒；位置最多 10 秒前（后端按发送时刻算 15 秒，留出余量）
export const CHECK_IN_MAX_ACCURACY_M = 50;
export const CHECK_IN_LOCATE_TIMEOUT_MS = 15000;
export const CHECK_IN_FIX_MAX_AGE_MS = 10000;

export async function submitCheckIn({ retry, hasReceipt, send, locate }) {
    if (retry || hasReceipt) {
        const replay = await send();
        if (replay.ok || hasReceipt || replay.body.code !== 'CHECK_IN_LOCATION_INVALID') return replay;
    }
    return send(await locate());
}
