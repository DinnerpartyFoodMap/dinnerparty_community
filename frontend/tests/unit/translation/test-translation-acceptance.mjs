// 「显示翻译」验收测试：补齐已有 test-translation.mjs 没覆盖的键对应、并发、边界与奇怪输入。
// 纯 Node，不发真实请求。npm run test:translation
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isChineseText } from '../../../src/translation/chineseText.js';
import { fetchTranslation } from '../../../src/translation/translationApi.js';
import {
    ContentTranslation, diaryTexts, dinnerTexts, placeTexts, translateComments, translateDiary, translateDinner, translationTarget
} from '../../../src/translation/contentTranslation.js';

const tests = [];
const test = (name, run) => tests.push([name, run]);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const zh = '这家面很好吃';
let nextId = 10000;
const place = () => ({ kind: 'place', id: ++nextId });
const fail = (code) => Object.assign(new Error('failed'), { code });

function create(respond) {
    const calls = [];
    const changes = [];
    const translation = new ContentTranslation({
        target: 'ja', onChange: () => changes.push(translation.status),
        request: async (options) => { calls.push(options); return respond(options, calls.length); }
    });
    return { translation, calls, changes };
}

function deepFreeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
    return value;
}

test('目标语言只登记日文，其它界面语言不提供翻译', () => {
    assert.equal(translationTarget('ja'), 'ja');
    for (const language of ['zh-CN', 'zh-TW', 'en', 'en-US', 'ko', 'fr', '', null, undefined]) {
        assert.equal(translationTarget(language), null, String(language));
    }
    // 默认界面语言在 Node 里是简体中文
    assert.equal(translationTarget(), null);
});

test('中文判定的 Markdown / HTML / emoji / 网址与异常输入', () => {
    const cases = [
        ['**招牌**：烧鹅', true],
        ['<b>好吃</b><br>推荐 https://example.com/a/b', true],
        ['![招牌烧鹅](https://example.com/a.png)', true],
        ['| 菜名 | 价格 |\n| --- | --- |\n| 肠粉 | 10 |', true],
        ['`人均50`，记得避雷', true],
        ['😍👍 好吃 😋', true],
        ['https://example.com/中文路径', true],
        ['B1F 10pm 50RMB', false],
        ['😍👍 12345', false],
        ['こんにちは、また来ます', false],
        ['맛있어요', false],
        [null, false],
        [undefined, false],
        [42, false]
    ];
    for (const [value, expected] of cases) assert.equal(isChineseText(value), expected, String(value));
    // 长文本不能因为长度而改变判断
    assert.equal(isChineseText('好吃'.repeat(500)), true);
    assert.equal(isChineseText('ラーメン'.repeat(500)), false);
});

test('只有评论是中文时也有这一行，请求只带 comments', async () => {
    const { translation, calls } = create(() => ({ texts: { 'comment:1': 'とてもおいしいです。' }, pending: 0, failed: 0 }));
    const object = place();
    translation.sync(object, { description: 'ラーメン' });
    assert.equal(translation.available, false, '简介是日文时不显示');
    translation.sync(object, { description: 'ラーメン', 'comment:1': '真的很好吃' });
    assert.equal(translation.available, true);
    await translation.toggle();
    assert.deepEqual(calls[0].fields, ['comments']);
    assert.equal(translation.text('comment:1', '真的很好吃'), 'とてもおいしいです。');
    assert.equal(translation.text('description', 'ラーメン'), 'ラーメン');
    // 非中文评论不会让这一行出现
    translation.sync(place(), { description: 'ラーメン', 'comment:2': 'とてもおいしい' });
    assert.equal(translation.available, false);
});

test('评论原文在显示译文期间被修改：重新请求评论并保留简介的译文', async () => {
    const { translation, calls } = create((options) => (options.fields?.includes('description')
        ? { texts: { description: 'おいしいです。', 'comment:1': '最高です。' }, pending: 0, failed: 0 }
        : { texts: { 'comment:1': '新しくなりました。' }, pending: 0, failed: 0 }));
    const object = place();
    translation.sync(object, { description: zh, 'comment:1': '很好吃' });
    await translation.toggle();
    assert.equal(translation.text('comment:1', '很好吃'), '最高です。');
    translation.sync(object, { description: zh, 'comment:1': '变得更好吃了' });
    assert.equal(translation.text('comment:1', '变得更好吃了'), '变得更好吃了', '改过的原文不能套用旧译文');
    assert.equal(translation.text('description', zh), 'おいしいです。', '未改动的简介继续显示译文');
    await translation.load();
    assert.deepEqual(calls.map((call) => call.fields), [['description', 'comments'], ['comments']]);
    assert.equal(translation.text('comment:1', '变得更好吃了'), '新しくなりました。');
});

test('简介与评论原文相同也按各自的键取译文', async () => {
    const same = '招牌菜真的好吃';
    const { translation } = create(() => ({ texts: { 'comment:1': '看板料理は本当においしいです。' }, pending: 0, failed: 0 }));
    translation.sync(place(), { description: same, 'comment:1': same });
    await translation.toggle();
    assert.equal(translation.text('comment:1', same), '看板料理は本当においしいです。');
    assert.equal(translation.text('description', same), same, '只返回评论的键时简介仍显示原文');
});

test('三种内容的键与摘要、提案、摘录位置一一对应，且不改原对象', async () => {
    const comments = [
        { id: 3, content: '不错', author: '甲', time: 't1' },
        { id: 9, content: '太咸', author: '乙', time: 't2' }
    ];
    const placeObject = deepFreeze({
        id: 1, description: '简介', name: '不翻译的店名', comments: comments.map((comment) => ({ ...comment }))
    });
    assert.deepEqual(placeTexts(placeObject, comments), { description: '简介', 'comment:3': '不错', 'comment:9': '太咸' });
    assert.deepEqual(placeTexts(null, null), { description: '' });
    assert.deepEqual(placeTexts({ id: 1 }, [{ id: 0, content: '零号' }]), { description: '', 'comment:0': '零号' });

    const dinner = deepFreeze({
        id: 2, title: '聚餐标题', description: '聚餐说明',
        members: [
            { id: 'a', proposal: { places: ['老王面馆'], comments: [{ id: 5, content: '我也想去' }] } },
            { id: 'b', proposal: { places: [], comments: [] } },
            { id: 'c', proposal: null }
        ]
    });
    assert.deepEqual(dinnerTexts(dinner), {
        title: '聚餐标题', description: '聚餐说明', 'comment:5': '我也想去'
    });
    const dinnerCopy = translateDinner({ text: (key, original) => `<${key}>` }, dinner);
    assert.equal(dinnerCopy.members[0].proposal.comments[0].content, '<comment:5>');
    assert.deepEqual(dinnerCopy.members[0].proposal.places, ['老王面馆'], '提案地点保留原文');
    assert.equal(dinnerCopy.members[2].proposal, null);
    assert.equal(dinner.members[0].proposal.comments[0].content, '我也想去', '原对象不能被改动');
    assert.deepEqual(dinnerTexts(null), { title: '', description: '' });

    const diary = deepFreeze({
        public_id: 'x', title: '日记标题', summary: '', text: '正文',
        stops: [
            { id: 'stop:one', name: '不翻译的店名', at: '2026-12-01', excerpt: [{ text: '第一段' }, { text: '' }, { text: '第三段' }] },
            { id: 'stop_two', name: '另一家', excerpt: [{ text: '第四段', media_ids: ['m1'] }] },
            { id: 'empty', name: '没有摘录', excerpt: [] }
        ]
    });
    const diaryTextsValue = diaryTexts(diary);
    assert.deepEqual(diaryTextsValue, {
        title: '日记标题', summary: '', text: '正文',
        'stop:stop:one:0': '第一段',
        'stop:stop:one:1': '',
        'stop:stop:one:2': '第三段',
        'stop:stop_two:0': '第四段'
    });
    assert.equal(Object.hasOwn(diaryTextsValue, 'stop:empty:0'), false);
    const diaryCopy = translateDiary({ text: (key, original) => (typeof original === 'string' ? `<${key}>` : original) }, diary);
    assert.equal(diaryCopy.stops[0].excerpt[0].text, '<stop:stop:one:0>');
    assert.equal(diaryCopy.stops[0].excerpt[1].text, '<stop:stop:one:1>');
    assert.equal(diaryCopy.stops[1].excerpt[0].media_ids[0], 'm1', '摘录上的其它字段保留');
    assert.equal(diaryCopy.stops[0].name, '不翻译的店名');
    assert.equal(diaryCopy.stops[0].at, '2026-12-01');
    assert.deepEqual(diaryCopy.stops[2].excerpt, []);
    assert.equal(diary.stops[0].excerpt[0].text, '第一段', '原对象不能被改动');

    assert.equal(translateComments(null, null), null);
    assert.equal(translateDinner(null, null), null);
    assert.equal(translateDiary(null, null), null);
    assert.deepEqual(translateComments({ text: () => 'x' }, []), []);
});

test('聚餐和日记的请求形状：不带 fields，只带对象编号与可选密钥', async () => {
    const { translation, calls } = create(() => ({ texts: { title: '題名です。' }, pending: 0, failed: 0 }));
    const dinner = { kind: 'dinner', id: ++nextId, key: 'secret' };
    translation.sync(dinner, { title: zh });
    await translation.toggle();
    assert.deepEqual({ ...calls[0], signal: null }, {
        kind: 'dinner', id: dinner.id, key: 'secret', target: 'ja', fields: undefined, signal: null
    });
    const diary = { kind: 'diary', id: 'A'.repeat(22) };
    translation.sync(diary, { title: zh });
    await translation.toggle();
    assert.deepEqual({ ...calls[1], signal: null }, {
        kind: 'diary', id: diary.id, key: undefined, target: 'ja', fields: undefined, signal: null
    });
    // fields 只在 place 上出现，且顺序固定
    const { translation: placeTranslation, calls: placeCalls } = create(() => ({ texts: { description: '説明です。' }, pending: 0, failed: 0 }));
    placeTranslation.sync(place(), { description: zh });
    await placeTranslation.toggle();
    assert.deepEqual(placeCalls[0].fields, ['description']);
});

test('两个对象同时请求：迟到结果只属于原来的对象', async () => {
    const pending = [];
    const translation = new ContentTranslation({
        target: 'ja',
        request: (options) => new Promise((resolve, reject) => pending.push({ options, resolve, reject }))
    });
    const first = place();
    const second = place();
    translation.sync(first, { description: zh });
    translation.toggle();
    await tick();
    translation.sync(second, { description: zh });
    translation.toggle();
    await tick();
    assert.equal(pending.length, 2);
    // 先完成旧对象，再完成新对象；旧结果不能出现在新对象上
    pending[0].resolve({ texts: { description: '古い訳です。' }, pending: 0, failed: 0 });
    pending[1].resolve({ texts: { description: '新しい訳です。' }, pending: 0, failed: 0 });
    await wait(20);
    assert.equal(translation.text('description', zh), '新しい訳です。');
    translation.sync(first, { description: zh });
    assert.equal(translation.status, 'idle', '旧对象回到原文');
    assert.equal(translation.text('description', zh), zh);
});

test('迟到的失败不会影响已经换到的对象', async () => {
    const pending = [];
    const translation = new ContentTranslation({
        target: 'ja',
        request: (options) => new Promise((resolve, reject) => pending.push({ options, resolve, reject }))
    });
    translation.sync(place(), { description: zh });
    translation.toggle();
    await tick();
    translation.sync(place(), { description: `${zh}，量也大` });
    pending[0].reject(fail('translation_busy'));
    await wait(20);
    assert.equal(translation.status, 'idle');
    assert.equal(translation.problem, '');
    assert.equal(translation.text('description', `${zh}，量也大`), `${zh}，量也大`);
});

test('分轮等待期间换对象会放弃后续轮次', async () => {
    let calls = 0;
    const translation = new ContentTranslation({
        target: 'ja',
        request: async () => {
            calls += 1;
            return { texts: { title: '題名です。' }, pending: 1, failed: 0 };
        }
    });
    translation.sync({ kind: 'diary', id: 'A'.repeat(22) }, { title: zh, text: '还有一段' });
    const started = translation.toggle();
    await tick();
    // 第一轮返回 pending，进度循环会等待 400ms 再请求；在等待中换对象
    translation.sync(place(), { description: zh });
    await started;
    await wait(500);
    assert.equal(calls, 1, '换对象后不能再请求旧对象');
    assert.equal(translation.status, 'idle');
    assert.equal(translation.text('description', zh), zh);
});

test('同时调用 load 只发一个请求；展开后补译评论只请求评论', async () => {
    let resolve;
    const calls = [];
    const { translation } = create((options) => {
        calls.push(options);
        if (options.fields?.includes('description')) return { texts: { description: '説明です。' }, pending: 0, failed: 0 };
        return new Promise((done) => { resolve = done; });
    });
    const object = place();
    translation.sync(object, { description: zh });
    await translation.toggle();
    translation.sync(object, { description: zh, 'comment:4': '评论也很棒' });
    const first = translation.load();
    const second = translation.load();
    await tick();
    assert.equal(calls.length, 2, '同一时刻只允许一个请求');
    assert.deepEqual(calls[1].fields, ['comments']);
    resolve({ texts: { 'comment:4': 'コメントも最高です。' }, pending: 0, failed: 0 });
    await Promise.all([first, second]);
    assert.equal(translation.text('comment:4', '评论也很棒'), 'コメントも最高です。');
});

test('部分失败 / 失败文案 / 重试只请求缺失的部分', async () => {
    for (const code of ['translation_unavailable', 'not_found', '']) {
        const { translation, calls } = create((_, round) => {
            if (round === 1) throw fail(code);
            return { texts: { description: '説明です。' }, pending: 0, failed: 0 };
        });
        translation.sync(place(), { description: zh });
        await translation.toggle();
        assert.equal(translation.status, 'failed', code);
        assert.equal(translation.label, '翻译失败，点按重试');
        await translation.toggle();
        assert.equal(translation.status, 'shown');
        assert.equal(calls.length, 2);
    }

    const { translation, calls } = create((options, round) => {
        if (options.fields?.includes('description')) {
            return { texts: { description: '説明です。' }, pending: 0, failed: 1 };
        }
        return round === 2
            ? { texts: { 'comment:7': 'コメントです。' }, pending: 0, failed: 0 }
            : { texts: {}, pending: 0, failed: 0 };
    });
    const object = place();
    translation.sync(object, { description: zh, 'comment:7': '评论没译出来' });
    await translation.toggle();
    assert.equal(translation.status, 'partial');
    assert.equal(translation.label, '部分内容未译出 · 显示原文');
    assert.equal(translation.text('description', zh), '説明です。');
    assert.equal(translation.text('comment:7', '评论没译出来'), '评论没译出来');
    await translation.load();
    assert.equal(calls.length, 1, '不会自己反复重试');
    await translation.toggle();
    await translation.toggle();
    assert.deepEqual(calls.map((call) => call.fields), [['description', 'comments'], ['comments']]);
    assert.equal(translation.text('comment:7', '评论没译出来'), 'コメントです。');
});

test('fetchTranslation 对 200 但缺少 texts 的响应也当作失败', async () => {
    const original = globalThis.fetch;
    try {
        globalThis.fetch = async () => new Response(JSON.stringify({ pending: 0 }), { status: 200 });
        await assert.rejects(fetchTranslation('', { kind: 'place', id: 1, target: 'ja' }),
            (error) => error.status === 200 && error.code === '');
        globalThis.fetch = async () => new Response(JSON.stringify({ texts: {}, pending: 0, failed: 0 }), { status: 200 });
        assert.deepEqual(await fetchTranslation('', { kind: 'place', id: 1, target: 'ja' }), { texts: {}, pending: 0, failed: 0 });
        globalThis.fetch = async () => new Response('not json', { status: 500 });
        await assert.rejects(fetchTranslation('', { kind: 'place', id: 1, target: 'ja' }),
            (error) => error.status === 500 && error.code === '');
    } finally {
        globalThis.fetch = original;
    }
});

test('译文里的 Markdown、链接、emoji、换行原样返回给显示层', async () => {
    const translated = '**とてもおすすめ** 😋\n\n[参考](https://example.com/x?y=1)\n最後の行です。';
    const { translation } = create(() => ({
        texts: { 'stop:s:0': translated, 'comment:2': '😋👍 最高です。' }, pending: 0, failed: 0
    }));
    const original = '**强烈推荐** 😋\n\n[参考](https://example.com/x?y=1)\n最后一行';
    translation.sync({ kind: 'diary', id: 'A'.repeat(22) }, { 'stop:s:0': original });
    await translation.toggle();
    assert.equal(translation.text('stop:s:0', original), translated);
    assert.match(translation.text('stop:s:0', original), /\n\n/u);
});

test('日文界面文案齐全，中文界面不靠这组文案显示按钮', () => {
    const read = (language) => JSON.parse(readFileSync(new URL(`../../../src/i18n/locales/${language}/common.json`, import.meta.url), 'utf8'));
    const japanese = read('ja').translation;
    const chinese = read('zh-CN').translation;
    for (const key of ['show', 'loading', 'shown', 'partial', 'failed', 'limited', 'busy']) {
        assert.equal(typeof japanese[key], 'string', key);
        assert.ok(japanese[key].length > 0, key);
        assert.equal(typeof chinese[key], 'string', key);
    }
    assert.equal(japanese.show, '翻訳を表示');
    assert.equal(japanese.loading, '翻訳中…');
    assert.equal(chinese.show, '显示翻译');
    for (const key of ['show', 'shown', 'partial', 'failed', 'limited', 'busy']) {
        assert.notEqual(japanese[key], chinese[key], key + ' 日文和中文不能相同');
    }
});

test('界面只在有中文的地点卡/详情显示翻译；高德临时点、展会场馆和选点器传 null', () => {
    const map = readFileSync(new URL('../../../src/map/MapUI.jsx', import.meta.url), 'utf8');
    assert.match(map, /const cardExpandable = !!selectedPlace && selectedPlace\.isMarked !== false && !selectedPlace\.exhibitionVenue && !pickerMode;/u);
    assert.match(map, /object: cardExpandable \? \{ kind: 'place', id: selectedPlace\.id \} : null/u);
    assert.match(map, /texts: placeTexts\(selectedPlace, detailOpen \|\| showCardDetails \|\| getPlatform\(\) === 'ios' \? placeComments\.comments : null\)/u);
    // 小卡只显示简介时不把评论交给翻译状态；展开或详情才补
    assert.ok(map.indexOf('<TranslateToggle translation={translation} />') < map.indexOf('{inSheet && showCardDetails ?'), '按钮在简介上方');
    const detail = readFileSync(new URL('../../../src/places/components/PlaceDetailPanel.jsx', import.meta.url), 'utf8');
    assert.ok(detail.indexOf('<TranslateToggle translation={translation} />') < detail.indexOf("<Markdown text={translation ? translation.text('description', place.description) : place.description}"), '详情里按钮在正文上方');
});

test('聚餐和日记用译文显示，举报、分享和编辑仍拿原对象', () => {
    const dinner = readFileSync(new URL('../../../src/dinners/DinnerPages.jsx', import.meta.url), 'utf8');
    assert.match(dinner, /const shown = translateDinner\(translation, item\);/u);
    assert.match(dinner, /dinnerReportPrefill\(item\)/u);
    assert.match(dinner, /<Markdown text=\{shown\.description\}/u);
    const diary = readFileSync(new URL('../../../src/journey/PublicJourneyView.jsx', import.meta.url), 'utf8');
    assert.match(diary, /const shown=translateDiary\(translation,journey\);/u);
    assert.match(diary, /diaryReportPrefill\(journey\)/u);
    assert.match(diary, /journey\.title/u, '举报文案用原标题');
});

let failed = 0;
for (const [name, run] of tests) {
    try {
        await run();
    } catch (error) {
        failed += 1;
        console.error(`FAIL ${name}\n`, error);
    }
}
console.log(`Translation acceptance tests: ${tests.length - failed}/${tests.length} passed`);
process.exitCode = failed ? 1 : 0;
