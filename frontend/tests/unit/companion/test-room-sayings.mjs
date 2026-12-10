// 小伙伴「口头禅跟着角色走」的前端补充测试（src/companion/roomViewModel.js）：
// matchesRoomPreset 的口头禅比较——不看顺序、重复、首尾空白和空行，缺省按空；
// 以及口头禅不影响其他字段（标签、问答、小习惯、取消的标签）的严格比较。
import assert from 'node:assert/strict';
import { matchesRoomPreset } from '../../../src/companion/roomViewModel.js';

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
    quirks: ['tea-sky', 'humming'],
    sayings: ['好耶', '开饭', '走']
});
const form = (patch = {}) => ({
    tags: ['果断', '随缘'],
    untagged: [],
    answers: { 'home.tidy': 'plain', 'outing.pick': 'eyes-shut' },
    quirks: ['humming', 'tea-sky'],
    sayings: ['好耶', '开饭', '走'],
    ...patch
});

async function main() {
    await test('matchesRoomPreset：口头禅一致（顺序不同也算）', async () => {
        assert.equal(matchesRoomPreset(form(), preset), true);
        assert.equal(matchesRoomPreset(form({ sayings: ['走', '好耶', '开饭'] }), preset), true, '顺序不同');
        assert.equal(matchesRoomPreset(form({ sayings: ['开饭', '走', '好耶'] }), preset), true);
    });

    await test('matchesRoomPreset：口头禅的重复、首尾空白、空行不算差别', async () => {
        assert.equal(matchesRoomPreset(form({ sayings: ['好耶', '好耶', '开饭', '走', '好耶'] }), preset), true,
            '重复忽略');
        assert.equal(matchesRoomPreset(form({ sayings: [' 好耶 ', '开饭 ', ' 走  '] }), preset), true, '首尾空白');
        assert.equal(matchesRoomPreset(form({ sayings: ['好耶', '', '开饭', '   ', '走'] }), preset), true, '空行忽略');
        assert.equal(matchesRoomPreset(form({ sayings: ['　好耶　', '开饭', '走'] }), preset), true, '全角空格');
        assert.equal(matchesRoomPreset(form({ sayings: ['走', ' 好耶 ', '', '开饭', '好耶'] }), preset), true, '一起出现');
    });

    await test('matchesRoomPreset：预设里的重复、空白、空行也按集合比较', async () => {
        const messy = { ...preset, sayings: [' 好耶 ', '', '开饭', '好耶', '走', '   '] };
        assert.equal(matchesRoomPreset(form(), messy), true);
        assert.equal(matchesRoomPreset(form({ sayings: ['好耶'] }), messy), false, '少了仍然不一样');
    });

    await test('matchesRoomPreset：多一句、少一句、改一句都不是预设', async () => {
        assert.equal(matchesRoomPreset(form({ sayings: [] }), preset), false, '少了全部');
        assert.equal(matchesRoomPreset(form({ sayings: ['好耶', '开饭'] }), preset), false, '少一句');
        assert.equal(matchesRoomPreset(form({ sayings: ['好耶', '开饭', '走', '再来'] }), preset), false, '多一句');
        assert.equal(matchesRoomPreset(form({ sayings: ['好耶', '开饭', '跑'] }), preset), false, '改一句');
        assert.equal(matchesRoomPreset(form({ sayings: ['好耶', '开饭', ' 走', '再来'] }), preset), false, '多的一句不会被空白藏起来');
    });

    await test('matchesRoomPreset：口头禅缺省按空数组', async () => {
        const noSayings = { tags: ['果断', '随缘'], answers: { 'home.tidy': 'plain', 'outing.pick': 'eyes-shut' }, quirks: ['humming', 'tea-sky'] };
        assert.equal(matchesRoomPreset({ ...noSayings, sayings: [] }, { ...preset, sayings: undefined }), true);
        assert.equal(matchesRoomPreset({ ...noSayings, sayings: undefined }, { ...preset, sayings: undefined }), true);
        assert.equal(matchesRoomPreset(noSayings, { ...preset, sayings: [] }), true, '表单缺省按空');
        assert.equal(matchesRoomPreset({ ...noSayings, sayings: ['好耶'] }, { ...preset, sayings: undefined }), false,
            '预设缺省按空，表单多一句就不一样');
        assert.equal(matchesRoomPreset({ ...noSayings, sayings: [] }, preset), false, '预设有三句时不是原样');
        assert.equal(matchesRoomPreset({ tags: [], answers: {}, quirks: [], sayings: ['', '  '] },
            { tags: [], answers: {}, quirks: [], sayings: [] }), true, '只有空行也算空');
    });

    await test('matchesRoomPreset：其他字段仍然严格比较', async () => {
        assert.equal(matchesRoomPreset(form({ tags: ['果断'] }), preset), false, '少一个标签');
        assert.equal(matchesRoomPreset(form({ tags: ['果断', '随缘', '宅'] }), preset), false, '多一个标签');
        assert.equal(matchesRoomPreset(form({ quirks: ['humming'] }), preset), false);
        assert.equal(matchesRoomPreset(form({ quirks: ['humming', 'tea-sky', 'coin-jar'] }), preset), false);
        assert.equal(matchesRoomPreset(form({ answers: { 'home.tidy': 'plain' } }), preset), false);
        assert.equal(matchesRoomPreset(form({ answers: { ...form().answers, 'home.tidy': 'shelf' } }), preset), false);
        assert.equal(matchesRoomPreset(form({ answers: { ...form().answers, 'home.alarm': 'plain' } }), preset), false);
        assert.equal(matchesRoomPreset(form({ untagged: ['随缘'] }), preset), false, '取消过标签就不是原样');
        assert.equal(matchesRoomPreset(form({ untagged: undefined }), preset), true, 'untagged 缺省按空');
        assert.equal(matchesRoomPreset(form(), null), false, '没有预设');
        assert.equal(matchesRoomPreset(form(), undefined), false);
        assert.equal(matchesRoomPreset(form(), { tags: ['随意'], answers: {}, quirks: [], sayings: ['好耶', '开饭', '走'] }),
            false, '别的字段不同、口头禅一样也不是预设');
    });

    await test('matchesRoomPreset：比较不修改传入的表单和预设', async () => {
        const value = form();
        const snapshot = JSON.parse(JSON.stringify(value));
        const presetSnapshot = JSON.parse(JSON.stringify(preset));
        assert.equal(matchesRoomPreset(value, preset), true);
        assert.deepEqual(value, snapshot);
        assert.deepEqual(preset, presetSnapshot);
    });

    const failed = results.filter((result) => !result.ok);
    console.log(`Room sayings preset matching: ${results.length - failed.length}/${results.length} cases passed.`);
    if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
