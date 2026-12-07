// 小伙伴角色预设与名字检查的前端补充（src/companion/roomViewModel.js）：
// matchesRoomPreset 的边界、名字没改时不再和当前角色默认名比较、改过的名字仍然比较。
import assert from 'node:assert/strict';
import {
    matchesRoomPreset, roomNameProblem, roomNameError
} from '../../../src/companion/roomViewModel.js';

const results = [];

async function test(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true });
        console.log(`ok ${name}`);
    } catch (error) {
        results.push({ name, ok: false, error });
        console.error(`not ok ${name}\n${error.stack || error}`);
    }
}

const preset = Object.freeze({
    name: '灵梦',
    tags: ['随缘', '果断'],
    answers: { 'outing.pick': 'eyes-shut', 'home.tidy': 'plain' },
    quirks: ['tea-sky', 'humming']
});
const form = (patch = {}) => ({
    tags: ['果断', '随缘'],
    untagged: [],
    answers: { 'home.tidy': 'plain', 'outing.pick': 'eyes-shut' },
    quirks: ['humming', 'tea-sky'],
    ...patch
});

async function main() {
    await test('matchesRoomPreset：顺序不同、字段缺省也算一样', async () => {
        assert.equal(matchesRoomPreset(form(), preset), true);
        assert.equal(matchesRoomPreset(form({ tags: ['随缘', '果断'] }), preset), true);
        assert.equal(matchesRoomPreset(form({ quirks: ['tea-sky', 'humming'] }), preset), true);
        assert.equal(matchesRoomPreset(form({ answers: { 'home.tidy': 'plain', 'outing.pick': 'eyes-shut' } }), preset), true);
        assert.equal(matchesRoomPreset({ tags: [], answers: {}, quirks: [] }, { tags: [], answers: {}, quirks: [], name: 'x' }), true);
        assert.equal(matchesRoomPreset({}, { tags: [], answers: {}, quirks: [] }), true, '缺省的标签/问答/小习惯按空算');
        assert.equal(matchesRoomPreset(form({ untagged: undefined }), preset), true);
    });

    await test('matchesRoomPreset：多了/少了/改了一项都不是预设', async () => {
        assert.equal(matchesRoomPreset(form({ tags: ['果断'] }), preset), false, '少一个标签');
        assert.equal(matchesRoomPreset(form({ tags: ['果断', '随缘', '宅'] }), preset), false, '多一个标签');
        assert.equal(matchesRoomPreset(form({ quirks: ['humming'] }), preset), false);
        assert.equal(matchesRoomPreset(form({ quirks: ['humming', 'coin-jar'] }), preset), false);
        assert.equal(matchesRoomPreset(form({ answers: { 'home.tidy': 'plain' } }), preset), false);
        assert.equal(matchesRoomPreset(form({ answers: { ...form().answers, 'home.alarm': 'plain' } }), preset), false);
        assert.equal(matchesRoomPreset(form({ answers: { ...form().answers, 'home.tidy': 'shelf' } }), preset), false);
        assert.equal(matchesRoomPreset(form({ untagged: ['随缘'] }), preset), false, '取消过标签就不是原样');
        assert.equal(matchesRoomPreset(form({ untagged: [] }), preset), true);
        assert.equal(matchesRoomPreset(form(), null), false, '没有预设的角色');
        assert.equal(matchesRoomPreset(form(), undefined), false);
        assert.equal(matchesRoomPreset(form(), { tags: ['随意'], answers: {}, quirks: [] }), false);
    });

    await test('names：没改的名字等于当前角色默认名时可以保存', async () => {
        assert.equal(roomNameProblem('灵梦', '灵梦', '灵梦'), null, '给饭桶起名灵梦后切到灵梦，名字没改');
        assert.equal(roomNameProblem(' 灵梦 ', '灵梦', '灵梦'), null, '两端空白先去掉再比');
        assert.equal(roomNameProblem('饭桶', '饭桶', '饭桶'), null);
        assert.equal(roomNameError('灵梦', '灵梦', '灵梦'), null);
    });

    await test('names：新起或改过的名字仍然检查当前角色默认名', async () => {
        assert.equal(roomNameProblem('灵梦', '灵梦'), 'default', '新名字不能和默认名一样');
        assert.equal(roomNameProblem('灵梦', '灵梦', '小满'), 'default', '改成默认名');
        assert.equal(roomNameProblem(' 灵梦 ', '灵梦', '小满'), 'default', '两端空白不影响');
        assert.equal(roomNameProblem('灵梦', '灵梦', null), 'default');
        assert.equal(roomNameProblem('小满', '', null), null, '默认名为空时不比较');
        assert.equal(roomNameProblem('小满', undefined, '小满'), null);
    });

    await test('names：旧名字的格式按旧规则，表情照样能保存，改过的仍按新规则', async () => {
        assert.equal(roomNameProblem('😀🍞', '饭桶', '😀🍞'), null, '以前起的带表情的名字');
        assert.equal(roomNameProblem('……！', '饭桶', '……！'), 'symbols');
        assert.equal(roomNameProblem('加我qq', '饭桶', '加我qq'), 'link', '没改也不会跳过链接检查');
        assert.equal(roomNameProblem('😀🍞', '饭桶', '小满'), 'badChar', '改了才用新规则');
        assert.deepEqual(roomNameError('小满♪', '饭桶'), { key: 'badChar', values: { char: '♪', max: 12 } });
    });

    await test('names：空、过长、看不见的字符和普通名字', async () => {
        assert.equal(roomNameProblem('', '饭桶', ''), 'empty');
        assert.equal(roomNameProblem('   ', '饭桶'), 'empty');
        assert.equal(roomNameProblem(null, '饭桶'), 'empty');
        assert.equal(roomNameProblem('一二三四五六七八九十一二三', '饭桶'), 'long');
        assert.equal(roomNameProblem('一二三四五六七八九十一二三', '饭桶', '一二三四五六七八九十一二三'), 'long');
        assert.equal(roomNameProblem('小​满', '饭桶'), 'invisible');
        assert.equal(roomNameProblem('Ｒｉｃｅ' + '团'.repeat(8), '饭桶'), null, '全角字母按半角计数');
        assert.equal(roomNameProblem('小满', '饭桶'), null);
    });

    const failed = results.filter((result) => !result.ok);
    console.log(`Room view model preset/name: ${results.length - failed.length}/${results.length} cases passed.`);
    if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
