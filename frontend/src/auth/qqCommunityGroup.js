// 注册页上的饭联群。以后端 .env 的 QQ_GROUP_* 为准（GET /users/register-group），换群不用重新构建；
// 后端没有配置或读不到时用这里内置的群。
import { t } from '../i18n/index.js';

const BUILT_IN = Object.freeze({ name: t('auth:group.name'), number: '1053910367', joinUrl: 'https://qm.qq.com/q/JOuaMrJ6Q8' });

/** 内置二维码（img/qq-group-*.webp）里就是这个加群链接，只有显示同一个群时才能用 */
export const usesBuiltInQR = (group) => group.joinUrl === BUILT_IN.joinUrl;

let current = BUILT_IN;

/** 最近一次读到的群；还没读到时是内置的群 */
export const currentQQGroup = () => current;

/** 打开登录面板时读一次。读不到时保持原样，不报错 */
export async function loadQQGroup(backendUrl) {
    try {
        const res = await fetch(`${backendUrl}/users/register-group`, { cache: 'no-store' });
        if (res.ok) {
            const { group } = await res.json();
            current = group
                ? { name: group.name, number: group.number, joinUrl: group.join_url, qrLight: group.qr_light, qrDark: group.qr_dark }
                : BUILT_IN;
        }
    } catch (e) { /* 用已有的 */ }
    return current;
}
