// 「显示翻译」的语言判断与状态：npm run test:translation
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isChineseText } from '../../../src/translation/chineseText.js';
import { fetchTranslation } from '../../../src/translation/translationApi.js';
import {
    ContentTranslation, diaryTexts, dinnerTexts, placeTexts, translateComments, translateDiary, translateDinner, translationTarget
} from '../../../src/translation/contentTranslation.js';

const tests = [];
const test = (name, run) => tests.push([name, run]);
const zh = '这家面很好吃';
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
let nextId = 0;
// 每个用例用新的对象编号，避开“看过的译文”缓存
const place = () => ({ kind: 'place', id: ++nextId });

function create(respond) {
    const calls = [];
    const changes = [];
    const translation = new ContentTranslation({
        target: 'ja', onChange: () => changes.push(translation.status),
        request: async (options) => { calls.push(options); return respond(options, calls.length); }
    });
    return { translation, calls, changes };
}
const failure = (code) => Object.assign(new Error('failed'), { code });

test('语言判断与后端共用一张用例表', () => {
    const cases = JSON.parse(readFileSync(new URL('../../../../backend/tests/translation/chinese_text_cases.json', import.meta.url), 'utf8'));
    for (const [text, expected] of cases) assert.equal(isChineseText(text), expected, text);
    for (const value of [null, undefined]) assert.equal(isChineseText(value), false);
});

test('中文界面不提供翻译', async () => {
    assert.equal(translationTarget('zh-CN'), null);
    assert.equal(translationTarget('ja'), 'ja');
    const calls = [];
    const translation = new ContentTranslation({ target: null, request: async (options) => calls.push(options) });
    translation.sync(place(), { description: zh });
    assert.equal(translation.available, false);
    await translation.toggle();
    assert.equal(calls.length, 0);
    assert.equal(translation.text('description', zh), zh);
});

test('没有中文时不显示按钮', () => {
    const { translation } = create();
    translation.sync(place(), { description: 'とてもおいしいお店です' });
    assert.equal(translation.available, false);
    translation.sync(null, { description: zh });
    assert.equal(translation.available, false);
});

test('切换译文和原文，第二次不再请求', async () => {
    const { translation, calls, changes } = create(() => ({ texts: { description: 'おいしい' }, pending: 0, failed: 0 }));
    const object = place();
    translation.sync(object, { description: zh });
    assert.equal(translation.status, 'idle');
    const done = translation.toggle();
    assert.equal(translation.status, 'loading');
    assert.equal(translation.text('description', zh), zh, '译好以前仍显示原文');
    await done;
    assert.equal(translation.status, 'shown');
    assert.equal(translation.text('description', zh), 'おいしい');
    assert.deepEqual(changes[0], 'loading');
    assert.deepEqual({ ...calls[0], signal: null }, { kind: 'place', id: object.id, key: undefined, target: 'ja', fields: ['description'], signal: null });
    await translation.toggle();
    assert.equal(translation.status, 'idle');
    assert.equal(translation.text('description', zh), zh);
    await translation.toggle();
    assert.equal(translation.text('description', zh), 'おいしい');
    assert.equal(calls.length, 1);
});

test('换了对象回到原文，重新打开用记住的译文', async () => {
    const { translation, calls } = create(() => ({ texts: { description: 'おいしい' }, pending: 0, failed: 0 }));
    const first = place();
    translation.sync(first, { description: zh });
    await translation.toggle();
    translation.sync(place(), { description: zh });
    assert.equal(translation.status, 'idle');
    assert.equal(translation.text('description', zh), zh, '不会把上一家的译文给下一家');
    translation.sync(first, { description: zh });
    assert.equal(translation.status, 'idle');
    await translation.toggle();
    assert.equal(translation.status, 'shown');
    assert.equal(calls.length, 1);
});

test('旧对象的迟到结果被忽略', async () => {
    let release;
    const { translation } = create(() => new Promise((resolve) => { release = resolve; }));
    translation.sync(place(), { description: zh });
    const done = translation.toggle();
    await tick();
    translation.sync(place(), { description: zh });
    release({ texts: { description: 'おいしい' }, pending: 0, failed: 0 });
    await done;
    assert.equal(translation.status, 'idle');
    assert.equal(translation.text('description', zh), zh);
});

test('展开后出现的评论只补译评论', async () => {
    const { translation, calls } = create(({ fields }) => ({ texts: fields.includes('comments') ? { 'comment:5': 'すごい' } : { description: 'おいしい' }, pending: 0, failed: 0 }));
    const object = place();
    translation.sync(object, { description: zh });
    await translation.toggle();
    translation.sync(object, { description: zh, 'comment:5': '真的很棒' });
    await translation.load();
    assert.deepEqual(calls.map((call) => call.fields), [['description'], ['comments']]);
    assert.equal(translation.text('comment:5', '真的很棒'), 'すごい');
});

test('原文改了以后重新翻译', async () => {
    const { translation, calls } = create((_, round) => ({ texts: { description: `訳${round}です` }, pending: 0, failed: 0 }));
    const object = place();
    translation.sync(object, { description: zh });
    await translation.toggle();
    translation.sync(object, { description: `${zh}，量也大` });
    assert.equal(translation.text('description', `${zh}，量也大`), `${zh}，量也大`);
    await translation.load();
    assert.equal(translation.text('description', `${zh}，量也大`), '訳2です');
    assert.equal(calls.length, 2);
});

test('没译完时接着要，先译好的先显示', async () => {
    const { translation, calls, changes } = create((_, round) => (round === 1
        ? { texts: { title: '題名です' }, pending: 1, failed: 0 } : { texts: { title: '題名です', text: '本文です' }, pending: 0, failed: 0 }));
    translation.sync({ kind: 'diary', id: `d${++nextId}` }, { title: zh, text: '今天去了三家店' });
    await translation.toggle();
    assert.equal(calls.length, 2);
    assert.equal(calls[0].fields, undefined);
    assert.deepEqual(changes, ['loading', 'shown', 'shown', 'shown']);
    assert.equal(translation.text('text', '今天去了三家店'), '本文です');
});

test('一直没译完也会停下', async () => {
    const { translation, calls } = create(() => ({ texts: {}, pending: 1, failed: 0 }));
    translation.sync(place(), { description: zh });
    await translation.toggle();
    assert.equal(calls.length, 6);
    assert.equal(translation.status, 'failed');
});

test('部分没译出来：提示部分，重新打开时再试', async () => {
    const { translation, calls } = create((_, round) => ({ texts: round === 1 ? { title: '題名です' } : { title: '題名です', description: '説明です' }, pending: 0, failed: round === 1 ? 1 : 0 }));
    const object = { kind: 'dinner', id: ++nextId, key: 'secret' };
    const texts = { title: zh, description: '周六晚上一起吃火锅' };
    translation.sync(object, texts);
    await translation.toggle();
    assert.equal(translation.status, 'partial');
    assert.equal(translation.text('description', texts.description), texts.description);
    await translation.load();
    assert.equal(calls.length, 1, '不会自己反复重试');
    assert.equal(calls[0].key, 'secret');
    await translation.toggle();
    await translation.toggle();
    assert.equal(translation.status, 'shown');
    assert.equal(calls.length, 2);
});

test('失败时回到原文并说明原因，点按重试', async () => {
    for (const [code, label] of [['translation_limited', '翻译太频繁，请稍后再试'], ['rate_limited', '翻译太频繁，请稍后再试'],
        ['translation_busy', '现在翻译的人太多，请稍后再试'], ['translation_failed', '翻译失败，点按重试'], ['', '翻译失败，点按重试']]) {
        const { translation } = create((_, round) => {
            if (round === 1) throw failure(code);
            return { texts: { description: 'おいしい' }, pending: 0, failed: 0 };
        });
        translation.sync(place(), { description: zh });
        await translation.toggle();
        assert.equal(translation.status, 'failed');
        assert.equal(translation.label, label);
        assert.equal(translation.text('description', zh), zh);
        await translation.toggle();
        assert.equal(translation.status, 'shown');
    }
});

test('后面几轮出错时保留已经译好的', async () => {
    const { translation } = create((_, round) => {
        if (round === 1) return { texts: { title: '題名です' }, pending: 1, failed: 0 };
        throw failure('translation_busy');
    });
    translation.sync({ kind: 'dinner', id: ++nextId }, { title: zh, description: '周六晚上一起吃火锅' });
    await translation.toggle();
    assert.equal(translation.status, 'partial');
    assert.equal(translation.text('title', zh), '題名です');
});

test('译到一半切回原文会放弃请求', async () => {
    let signal;
    const { translation } = create((options) => { signal = options.signal; return new Promise(() => {}); });
    translation.sync(place(), { description: zh });
    translation.toggle();
    await tick();
    await translation.toggle();
    assert.equal(signal.aborted, true);
    assert.equal(translation.status, 'idle');
});

test('各种内容的键与后端一致，译文不改原对象', async () => {
    assert.deepEqual(placeTexts({ description: zh }, [{ id: 3, content: '不错' }]), { description: zh, 'comment:3': '不错' });
    assert.deepEqual(placeTexts(null, null), { description: '' });
    const dinner = { id: 1, title: zh, description: '', members: [{ id: 'a', proposal: null }, { id: 'b', proposal: { places: ['老王面馆'], comments: [{ id: 9, content: '我也想去' }] } }] };
    assert.deepEqual(dinnerTexts(dinner), { title: zh, description: '', 'comment:9': '我也想去' });
    const diary = { public_id: 'x', title: zh, summary: '', text: '正文', stops: [{ id: 's1', name: '老王面馆', excerpt: [{ text: '第一段' }, { text: '第二段' }] }] };
    assert.deepEqual(diaryTexts(diary), { title: zh, summary: '', text: '正文', 'stop:s1:0': '第一段', 'stop:s1:1': '第二段' });
    const fake = { text: (key, original) => (original ? `<${key}>` : original) };
    const shownDinner = translateDinner(fake, dinner);
    assert.equal(shownDinner.members[1].proposal.comments[0].content, '<comment:9>');
    assert.deepEqual(shownDinner.members[1].proposal.places, ['老王面馆'], '店名不译');
    assert.equal(dinner.title, zh);
    const shownDiary = translateDiary(fake, diary);
    assert.equal(shownDiary.stops[0].excerpt[1].text, '<stop:s1:1>');
    assert.equal(shownDiary.stops[0].name, '老王面馆');
    assert.equal(translateComments(fake, null), null);
    assert.equal(translateDinner(fake, null), null);
    assert.equal(translateDiary(fake, null), null);
});

test('请求只带对象编号，登录时带凭证，出错带回错误码', async () => {
    const original = globalThis.fetch;
    const seen = [];
    try {
        globalThis.fetch = async (url, options) => { seen.push([url, options]); return new Response(JSON.stringify({ texts: {}, pending: 0, failed: 0 })); };
        await fetchTranslation('https://api.example.com', { token: 't', kind: 'place', id: 1, target: 'ja', fields: ['description'] });
        await fetchTranslation('https://api.example.com', { kind: 'dinner', id: 2, target: 'ja', key: 'k' });
        assert.equal(seen[0][0], 'https://api.example.com/api/translations');
        assert.equal(seen[0][1].headers.Authorization, 'Bearer t');
        assert.deepEqual(JSON.parse(seen[0][1].body), { kind: 'place', id: 1, target: 'ja', fields: ['description'] });
        assert.equal(seen[1][1].headers.Authorization, undefined);
        assert.deepEqual(JSON.parse(seen[1][1].body), { kind: 'dinner', id: 2, target: 'ja', key: 'k' });
        globalThis.fetch = async () => new Response(JSON.stringify({ error: '太频繁', code: 'translation_limited' }), { status: 429 });
        await assert.rejects(fetchTranslation('', { kind: 'place', id: 1, target: 'ja' }), (error) => error.status === 429 && error.code === 'translation_limited');
        globalThis.fetch = async () => new Response('<html>', { status: 502 });
        await assert.rejects(fetchTranslation('', { kind: 'place', id: 1, target: 'ja' }), (error) => error.status === 502 && error.code === '');
    } finally {
        globalThis.fetch = original;
    }
});

test('iOS 原生页：店卡和聚餐页都有翻译按钮', () => {
    const swift = (name) => readFileSync(new URL(`../../../ios/App/App/${name}`, import.meta.url), 'utf8');
    assert.match(swift('NativeMapChromePlugin.swift'), /detailAction: parseSingleRow\(raw\["detailAction"\]\)/);
    assert.match(swift('MapChromeSheets.swift'), /if let action = sheet\.detailAction/);
    assert.match(swift('NativeDinnerPlugin.swift'), /session\.request\("translate"/);
});

let failed = 0;
for (const [name, run] of tests) {
    try { await run(); } catch (error) { failed += 1; console.error(`FAIL ${name}\n`, error); }
}
console.log(`Translation tests: ${tests.length - failed}/${tests.length} passed`);
process.exitCode = failed ? 1 : 0;
