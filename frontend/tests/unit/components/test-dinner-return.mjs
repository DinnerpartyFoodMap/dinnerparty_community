// 聚餐提案里的站内地点 → 地图 → 返回：App 去地图前把当前历史记录改成这场聚餐（带要重开的提案）
import assert from 'node:assert/strict';
import { DINNER_PROPOSAL_PARAM, dinnerReturnPath, readDinnerProposalParam } from '../../../src/dinners/dinnerReturn.js';

const member = '0f8c2a4e-1b2c-4d5e-8f90-123456789abc';

assert.equal(DINNER_PROPOSAL_PARAM, 'proposal');

// 列表里点进去的详情（网页地址还是 /dinners）：改成详情 + 提案，不带密钥
assert.equal(dinnerReturnPath({ dinnerId: 12, proposal: member }, { dinnerId: NaN, dinnerKey: '' }), `/dinners/12?proposal=${member}`);
// 从私密链接打开的就是这场：保留密钥
assert.equal(dinnerReturnPath({ dinnerId: 12, proposal: member }, { dinnerId: 12, dinnerKey: 'k_ey-123' }), `/dinners/12?key=k_ey-123&proposal=${member}`);
// 打开的是别的场次：不带那场的密钥
assert.equal(dinnerReturnPath({ dinnerId: 13, proposal: member }, { dinnerId: 12, dinnerKey: 'k_ey-123' }), `/dinners/13?proposal=${member}`);
// 没有提案人：只回详情
assert.equal(dinnerReturnPath({ dinnerId: 12 }, {}), '/dinners/12');
assert.equal(dinnerReturnPath({ dinnerId: 12, proposal: 'a b' }, {}), '/dinners/12');
assert.equal(dinnerReturnPath({ dinnerId: 12, proposal: 'x'.repeat(65) }, {}), '/dinners/12');
// 旧版原生页不带聚餐 id：照旧只去地图
for (const origin of [undefined, null, {}, { dinnerId: null }, { dinnerId: 0 }, { dinnerId: -1 }, { dinnerId: 1.5 }, { dinnerId: '12' }]) {
    assert.equal(dinnerReturnPath(origin, { dinnerId: 12, dinnerKey: 'k' }), null, JSON.stringify(origin));
}

const params = query => new URLSearchParams(query);
assert.equal(readDinnerProposalParam(params(`proposal=${member}`)), member);
// QQ 等在链接后追加的参数截掉
assert.equal(readDinnerProposalParam(params(`proposal=${member}?qq_aio_chat_type=2`)), member);
assert.equal(readDinnerProposalParam(params('proposal=%3Cscript%3E')), '');
assert.equal(readDinnerProposalParam(params('')), '');
assert.equal(readDinnerProposalParam(null), '');

console.log('聚餐提案地点返回地址通过');
