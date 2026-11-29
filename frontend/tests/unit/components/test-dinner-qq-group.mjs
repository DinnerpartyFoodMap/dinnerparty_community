// 聚餐 QQ 群号与加群链接：网页 src/dinners/qqGroup.js 与后端 services/qqGroup.js 读同一份样例清单，规则不能分叉。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeQqGroup, normalizeQqGroupLink, validateQqGroupFields, QQ_GROUP_TOOL_URL } from '../../../src/dinners/qqGroup.js';

const cases = JSON.parse(readFileSync(new URL('../../../../backend/modules/community/qqGroupLinkCases.json', import.meta.url), 'utf8'));
assert.ok(cases.valid.length > 0 && cases.invalid.length > 0);

for (const { input, value } of cases.valid) {
    assert.deepEqual(normalizeQqGroupLink(input), { value }, `合法样例：${input.slice(0, 80)}`);
}
for (const input of cases.invalid) {
    assert.deepEqual(normalizeQqGroupLink(input), { error: 'invalidLink' }, `非法样例：${String(input).slice(0, 80)}`);
}
// authKey 里的 + / = 原样保留（重新序列化会把链接改坏）
const raw = 'https://qm.qq.com/cgi-bin/qm/qr?k=AbCdEfGhIjKlMnOp&authKey=a+b/c==';
assert.equal(normalizeQqGroupLink(raw).value, raw);
assert.deepEqual(normalizeQqGroupLink(''), { value: null });
assert.deepEqual(normalizeQqGroupLink('   '), { value: null });

assert.deepEqual(normalizeQqGroup(' 123456789 '), { value: '123456789' });
assert.deepEqual(normalizeQqGroup(''), { value: null });
for (const bad of ['1234', '0123456', '1234567890123', '12345a', 123456]) assert.deepEqual(normalizeQqGroup(bad), { error: 'invalidGroup' });

assert.deepEqual(validateQqGroupFields('', ''), { group: null, link: null });
assert.deepEqual(validateQqGroupFields('', 'https://qm.qq.com/q/Ab1Z'), { error: 'groupRequired' });
assert.deepEqual(validateQqGroupFields('12345', 'https://evil.test/'), { error: 'invalidLink' });
assert.deepEqual(validateQqGroupFields('12345', 'https://qm.qq.com/q/Ab1Z'), { group: '12345', link: 'https://qm.qq.com/q/Ab1Z' });
assert.equal(QQ_GROUP_TOOL_URL, 'https://qun.qq.com/#/handy-tool/join-group');

console.log(`聚餐 QQ 群校验与后端样例一致（${cases.valid.length} 条合法、${cases.invalid.length} 条非法）`);
