// 聚餐提案里的站内地点 → 地图；返回时回到点链接前的那份提案（App.jsx openPlaceFromDinner）

export const DINNER_PROPOSAL_PARAM = 'proposal';

const MEMBER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** 地址里的 proposal=<住民 id>；QQ 等追加的参数截掉，不合格时返回空串 */
export function readDinnerProposalParam(params) {
    const value = String(params?.get?.(DINNER_PROPOSAL_PARAM) || '').split(/[?&#]/)[0];
    return MEMBER_ID.test(value) ? value : '';
}

/**
 * 去地图前要把当前历史记录改成的地址：/dinners/<id>?key=…&proposal=…。
 * origin 是 { dinnerId, proposal }；没有聚餐 id（旧版原生页不带）时返回 null，照旧只去地图。
 * 只有当前打开的就是这场时才带分享密钥（列表里点进去的私密聚餐都是自己发起或加入的，不需要密钥）。
 */
export function dinnerReturnPath(origin, { dinnerId, dinnerKey = '' } = {}) {
    const id = origin?.dinnerId;
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const params = new URLSearchParams();
    if (id === dinnerId && dinnerKey) params.set('key', dinnerKey);
    const proposal = typeof origin.proposal === 'string' && MEMBER_ID.test(origin.proposal) ? origin.proposal : '';
    if (proposal) params.set(DINNER_PROPOSAL_PARAM, proposal);
    const query = params.toString();
    return `/dinners/${id}${query ? `?${query}` : ''}`;
}
