// 注册页上的群：services/registerGroup.js 与群内验证的群名
const assert = require('node:assert/strict');
const { registerGroup } = require('../../modules/accounts/services/registerGroup');
const { load } = require('../../modules/qqbot/official/config');

const env = { QQ_GROUP_NAME: ' 饭联3群 ', QQ_GROUP_NUMBER: '123456789', QQ_GROUP_JOIN_URL: 'https://qm.qq.com/q/Ab1Z' };
const group = { name: '饭联3群', number: '123456789', join_url: 'https://qm.qq.com/q/Ab1Z', qr_light: null, qr_dark: null };

assert.deepEqual(registerGroup(env), group);
assert.equal(registerGroup({}), null);
for (const key of Object.keys(env)) assert.equal(registerGroup({ ...env, [key]: '' }), null, `缺 ${key}`);
for (const bad of [{ QQ_GROUP_NUMBER: '12a' }, { QQ_GROUP_JOIN_URL: 'https://evil.example/q/Ab1Z' }, { QQ_GROUP_JOIN_URL: 'http://qm.qq.com/q/Ab1Z' }]) {
    assert.equal(registerGroup({ ...env, ...bad }), null, JSON.stringify(bad));
}

const light = 'https://img.example/light.png';
const dark = 'https://img.example/dark.png';
assert.deepEqual(registerGroup({ ...env, QQ_GROUP_QR_LIGHT_URL: light, QQ_GROUP_QR_DARK_URL: dark }), { ...group, qr_light: light, qr_dark: dark });
assert.deepEqual(registerGroup({ ...env, QQ_GROUP_QR_DARK_URL: dark }), { ...group, qr_light: dark, qr_dark: dark }, '只填一张时共用');
assert.deepEqual(registerGroup({ ...env, QQ_GROUP_QR_LIGHT_URL: 'http://img.example/light.png' }), group, '二维码只收 https');

assert.equal(load(env).groupLabel, '饭联3群');
assert.equal(load({ ...env, QQ_OFFICIAL_VERIFY_GROUP_LABEL: '饭联 2 群或 3 群' }).groupLabel, '饭联 2 群或 3 群');
assert.equal(load({}).groupLabel, '饭联验证群');
console.log('register group tests passed');
