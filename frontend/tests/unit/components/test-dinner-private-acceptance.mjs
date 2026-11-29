// 聚餐私密活动前端验收：client.js 的请求形状 / 404 status / key 编码，
// 以及 dinners/qqGroup.js 与后端同一份样例规则（纯 Node + 替身 fetch，不启动浏览器）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, register } from 'node:module';

const require = createRequire(import.meta.url);
const qqLinkCases = JSON.parse(readFileSync(new URL('../../../../backend/modules/community/qqGroupLinkCases.json', import.meta.url), 'utf8'));
const backendQq = require('../../../../backend/modules/community/services/qqGroup.js');

// 源码里的 i18n 直接 import JSON；用项目自带的钩子让 Node 像 Vite 一样加载（不启动 esbuild/Vite）。
register(new URL('../../../scripts/support/json-hooks.mjs', import.meta.url).href);

let passed = 0;
const failures = [];
const originalFetch = globalThis.fetch;
let calls = [];
let responder = () => { throw new Error('测试没有设置 fetch 响应'); };

function jsonResponse(status, body, { invalidJson = false } = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => {
            if (invalidJson) throw new Error('invalid json');
            return body;
        }
    };
}

async function test(name, fn) {
    calls = [];
    try {
        await fn();
        passed += 1;
        console.log(`  ok   ${name}`);
    } catch (error) {
        failures.push({ name, error });
        console.log(`  FAIL ${name}: ${error.message}`);
    }
}

function lastCall() {
    assert.ok(calls.length > 0, '应至少发一次请求');
    return calls[calls.length - 1];
}

function fineDinner(overrides = {}) {
    return {
        id: '7', title: '私密火锅', description: null, place_name: null, start_time: null,
        max_participants: '4', contact_info: null, visibility: 'private', share_key: 'share-key-1',
        qq_group: '12345', qq_group_link: 'https://qm.qq.com/q/Ab1Z', creator_id: 12,
        creator_name: '发起人', is_ended: 0, participant_count: 2, is_joined: true, is_organizer: 0,
        accept_proposals: 0, members: null, proposals: null, my_proposal: null, ...overrides
    };
}

async function main() {
    try {
        const { fetchDinners, fetchDinnerById, setDinnerParticipation } =
            await import(new URL('../../../src/api/client.js', import.meta.url).href);
        const { normalizeQqGroup, normalizeQqGroupLink, validateQqGroupFields, QQ_GROUP_TOOL_URL } =
            await import(new URL('../../../src/dinners/qqGroup.js', import.meta.url).href);

        globalThis.fetch = async (url, options = {}) => {
            calls.push({ url: String(url), options });
            return responder(String(url), options);
        };

        console.log('client.js');

        await test('fetchDinners 带 token 时发 Authorization，并保留 visibility/share_key/QQ 字段', async () => {
            responder = () => jsonResponse(200, [fineDinner()]);
            const list = await fetchDinners('http://api.test', { token: 'token-1' });
            const { url, options } = lastCall();
            assert.equal(url, 'http://api.test/dinners?q=&include_ended=0&offset=0');
            assert.equal(options.headers.Authorization, 'Bearer token-1');
            assert.equal(options.method, undefined);
            assert.equal(list.length, 1);
            const item = list[0];
            assert.equal(item.id, 7);
            assert.equal(item.visibility, 'private');
            assert.equal(item.share_key, 'share-key-1');
            assert.equal(item.qq_group, '12345');
            assert.equal(item.qq_group_link, 'https://qm.qq.com/q/Ab1Z');
            assert.equal(item.max_participants, 4);
            assert.equal(item.participant_count, 2);
            assert.equal(item.is_joined, true);
            assert.equal(item.is_organizer, false);
            assert.equal(item.accept_proposals, false);
            assert.equal(item.is_ended, 0);
            assert.equal(item.place_name, '');
            assert.equal(item.description, '');
            assert.deepEqual(item.members, []);
            assert.deepEqual(item.proposals, []);
        });

        await test('fetchDinners 无 token 不带 Authorization，query 正确编码', async () => {
            responder = () => jsonResponse(200, []);
            const list = await fetchDinners('http://api.test', {
                query: '火锅 & 串', includeEnded: true, offset: 50
            });
            const { url, options } = lastCall();
            const parsed = new URL(url);
            assert.equal(parsed.origin + parsed.pathname, 'http://api.test/dinners');
            assert.equal(parsed.searchParams.get('q'), '火锅 & 串');
            assert.equal(parsed.searchParams.get('include_ended'), '1');
            assert.equal(parsed.searchParams.get('offset'), '50');
            assert.equal(options.headers, undefined);
            assert.deepEqual(list, []);
        });

        await test('fetchDinners 非 2xx 抛错；非数组或坏 JSON 返回空数组', async () => {
            responder = () => jsonResponse(500, { error: 'boom' });
            await assert.rejects(fetchDinners('http://api.test'), error => /500/.test(error.message));
            responder = () => jsonResponse(200, { error: 'not array' });
            assert.deepEqual(await fetchDinners('http://api.test'), []);
            responder = () => jsonResponse(200, null, { invalidJson: true });
            assert.deepEqual(await fetchDinners('http://api.test'), []);
        });

        await test('fetchDinnerById 把 key 编进 query，返回对象含 visibility/share_key/QQ 字段', async () => {
            const key = 'a+b/c?d&e#f 空格';
            responder = () => jsonResponse(200, fineDinner({ visibility: 'private', share_key: key }));
            const item = await fetchDinnerById('http://api.test', 42, { token: 'token-2', key });
            const { url, options } = lastCall();
            assert.equal(url, `http://api.test/dinners/42?key=${encodeURIComponent(key)}`);
            assert.ok(url.includes('a%2Bb%2Fc%3Fd%26e%23f%20%E7%A9%BA%E6%A0%BC'));
            assert.equal(options.headers.Authorization, 'Bearer token-2');
            assert.equal(item.visibility, 'private');
            assert.equal(item.share_key, key);
            assert.equal(item.qq_group, '12345');
            assert.equal(item.qq_group_link, 'https://qm.qq.com/q/Ab1Z');
        });

        await test('fetchDinnerById 无 key 时不拼 ?key=，缺省字段归一化', async () => {
            responder = () => jsonResponse(200, {
                id: 8, title: '公开', visibility: 'weird', qq_group: null, qq_group_link: null
            });
            const item = await fetchDinnerById('http://api.test', '8');
            assert.equal(lastCall().url, 'http://api.test/dinners/8');
            assert.equal(lastCall().options.headers, undefined);
            assert.equal(item.visibility, 'public');
            assert.equal(item.share_key, '');
            assert.equal(item.qq_group, '');
            assert.equal(item.qq_group_link, '');
        });

        await test('fetchDinnerById 404 的错误带 status: 404 与后端文案', async () => {
            responder = () => jsonResponse(404, { error: '聚餐活动不存在' });
            await assert.rejects(fetchDinnerById('http://api.test', 99), error => {
                assert.equal(error.status, 404);
                assert.equal(error.message, '聚餐活动不存在');
                return true;
            });
            responder = () => jsonResponse(500, { error: '服务器错误' });
            await assert.rejects(fetchDinnerById('http://api.test', 99), error => {
                assert.equal(error.status, 500);
                assert.equal(error.message, '服务器错误');
                return true;
            });
            responder = () => jsonResponse(404, null, { invalidJson: true });
            await assert.rejects(fetchDinnerById('http://api.test', 99), error => {
                assert.equal(error.status, 404);
                assert.match(error.message, /404/);
                return true;
            });
        });

        await test('setDinnerParticipation 加入/退出把 key 放 query，不放进 body', async () => {
            const key = 'k +/=&?';
            responder = () => jsonResponse(200, fineDinner({ share_key: key, is_joined: true }));
            const joined = await setDinnerParticipation('http://api.test', 'token-3', 5, true, { key });
            let call = lastCall();
            assert.equal(call.url, `http://api.test/dinners/5/participants/me?key=${encodeURIComponent(key)}`);
            assert.equal(call.options.method, 'PUT');
            assert.equal(call.options.headers.Authorization, 'Bearer token-3');
            assert.equal(call.options.body, undefined, 'key 不应放进 body');
            assert.equal(joined.share_key, key);
            assert.equal(joined.is_joined, true);

            responder = () => jsonResponse(200, fineDinner({ share_key: '', is_joined: 0 }));
            const left = await setDinnerParticipation('http://api.test', 'token-3', 5, false);
            call = lastCall();
            assert.equal(call.url, 'http://api.test/dinners/5/participants/me');
            assert.equal(call.options.method, 'DELETE');
            assert.equal(call.options.body, undefined);
            assert.equal(left.share_key, '');
            assert.equal(left.is_joined, false);
        });

        await test('setDinnerParticipation 退出时也接受 key，并透传错误文案', async () => {
            responder = () => jsonResponse(200, fineDinner({ share_key: '', is_joined: 0 }));
            await setDinnerParticipation('http://api.test', 'token-4', 6, false, { key: 'abc' });
            assert.equal(lastCall().url, 'http://api.test/dinners/6/participants/me?key=abc');
            responder = () => jsonResponse(404, { error: '聚餐活动不存在' });
            await assert.rejects(setDinnerParticipation('http://api.test', 'token-4', 6, true, { key: 'abc' }),
                error => error.message === '聚餐活动不存在');
        });

        console.log('dinners/qqGroup.js');

        await test('QQ 群号边界与错误键', () => {
            assert.equal(QQ_GROUP_TOOL_URL, 'https://qun.qq.com/#/handy-tool/join-group');
            assert.deepEqual(normalizeQqGroup(' 12345 '), { value: '12345' });
            assert.deepEqual(normalizeQqGroup('\t123456789012\n'), { value: '123456789012' });
            for (const empty of ['', '   ', null, undefined]) assert.deepEqual(normalizeQqGroup(empty), { value: null });
            for (const bad of ['1234', '1234567890123', '012345', '1234a', '12345 6', 12345, true, {}]) {
                assert.deepEqual(normalizeQqGroup(bad), { error: 'invalidGroup' }, JSON.stringify(bad));
            }
        });

        await test('加群链接共享样例全部合法/非法，并保留 authKey 的 + / =', () => {
            assert.ok(qqLinkCases.valid.length > 0 && qqLinkCases.invalid.length > 0);
            for (const { input, value } of qqLinkCases.valid) {
                assert.deepEqual(normalizeQqGroupLink(input), { value }, `合法样例：${input.slice(0, 100)}`);
            }
            for (const input of qqLinkCases.invalid) {
                assert.deepEqual(normalizeQqGroupLink(input), { error: 'invalidLink' }, `非法样例：${String(input).slice(0, 100)}`);
            }
            const raw = 'https://qm.qq.com/cgi-bin/qm/qr?k=AbCdEfGhIj&authKey=a+b/c==';
            assert.equal(normalizeQqGroupLink(raw).value, raw);
            assert.equal(normalizeQqGroupLink(raw.replace(/&/g, '&amp;')).value, raw);
            assert.deepEqual(normalizeQqGroupLink(''), { value: null });
            assert.deepEqual(normalizeQqGroupLink('   '), { value: null });
            assert.deepEqual(normalizeQqGroupLink('x'.repeat(2001)), { error: 'invalidLink' });
            assert.deepEqual(normalizeQqGroupLink(`${raw}?${'a'.repeat(500)}`), { error: 'invalidLink' });
        });

        await test('validateQqGroupFields 返回 invalidGroup/invalidLink/groupRequired', () => {
            assert.deepEqual(validateQqGroupFields('', ''), { group: null, link: null });
            assert.deepEqual(validateQqGroupFields(' 12345 ', ''), { group: '12345', link: null });
            assert.deepEqual(validateQqGroupFields('', 'https://qm.qq.com/q/Ab1Z'), { error: 'groupRequired' });
            assert.deepEqual(validateQqGroupFields('12345', 'https://example.test/q/Ab1Z'), { error: 'invalidLink' });
            assert.deepEqual(validateQqGroupFields('1234', 'https://qm.qq.com/q/Ab1Z'), { error: 'invalidGroup' });
            assert.deepEqual(validateQqGroupFields('12345', 'https://qm.qq.com/q/Ab1Z'),
                { group: '12345', link: 'https://qm.qq.com/q/Ab1Z' });
        });

        await test('前端 qqGroup 与后端同一规则（样例之外的边界输入）', () => {
            const groupInputs = [' 12345 ', '1234', '012345', '123456789012', '1234567890123', '', '   ', null, 12345];
            for (const input of groupInputs) {
                const front = normalizeQqGroup(input);
                const back = backendQq.normalizeQqGroup(input);
                assert.equal('error' in front, 'error' in back, `群号 ${JSON.stringify(input)} 的合法性应一致`);
                if (!('error' in front)) assert.deepEqual(front, back);
            }
            const linkInputs = [
                ...qqLinkCases.valid.map(item => item.input),
                ...qqLinkCases.invalid,
                'https://qm.qq.com/q/Ab1Z', 'https://qm.qq.com/q/ABC', 'https://qm.qq.com:444/q/Ab1Z',
                'https://user@qm.qq.com/q/Ab1Z', 'https://qm.qq.com/q/Ab1Z#x', 'https://qun.qq.com/universal-share/share',
                'https://qun.qq.com/other', 'https://qm.qq.com/cgi-bin/qm/qr?k=AbCdEfGh'
            ];
            for (const input of linkInputs) {
                const front = normalizeQqGroupLink(input);
                const back = backendQq.normalizeQqGroupLink(input);
                assert.equal('error' in front, 'error' in back, `链接 ${String(input).slice(0, 100)} 的合法性应一致`);
                if (!('error' in front)) assert.deepEqual(front, back);
            }
        });

        console.log(`\n通过 ${passed} / 失败 ${failures.length}`);
        for (const { name, error } of failures) {
            console.error(`失败：${name} → ${error.message}`);
            console.error(String(error.stack || '').split('\n').slice(1, 4).join('\n'));
        }
        if (failures.length) process.exitCode = 1;
    } finally {
        globalThis.fetch = originalFetch;
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
