// 聚餐相册：发起人随时可以上传（前端提示、入口与文案）—— 独立验收测试。
// 只按任务给出的前端验收标准（第 8–11 条）设计用例：详情页相册入口、相册页发起人/成员提示、
// 纪念卡页背景区上传入口与文案、日文界面无中文残留。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    albumUploadState, dinnerAlbumPath, dinnerCardPath, dinnerMemoryErrorText, organizerUploadPhase, showsDinnerAlbum
} from '../../../src/dinners/dinnerMemories.js';
import { formatDinnerDateTime } from '../../../src/dinners/dinnerDateTime.js';
import zhDinner from '../../../src/i18n/locales/zh-CN/dinner.json';
import jaDinner from '../../../src/i18n/locales/ja/dinner.json';

let passed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`  ok   ${name}`);
    } catch (error) {
        failures.push({ name, error });
        console.log(`  FAIL ${name}: ${error.message}`);
    }
}

const pageSource = readFileSync(new URL('../../../src/dinners/DinnerMemoryPages.jsx', import.meta.url), 'utf8');
const between = (start, end) => {
    const from = pageSource.indexOf(start);
    const to = end ? pageSource.indexOf(end, from) : pageSource.length;
    assert.ok(from >= 0, `找不到源码片段：${start}`);
    return pageSource.slice(from, to < 0 ? pageSource.length : to);
};
const cardPageSource = () => between('export function DinnerCardPage', 'export function DinnerAlbumPage');
const memoriesSectionSource = () => between('export function DinnerMemoriesSection', 'const UPLOAD_STOPPERS');
const albumPageSource = () => between('export function DinnerAlbumPage');

const fill = (template, values) => Object.entries(values)
    .reduce((text, [key, value]) => text.replaceAll(`{{${key}}}`, value), template);
const placeholders = text => [...String(text).matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map(match => match[1]).sort();
// 简体中文常见字（日文里不会出现这些写法）；只用于检查日文文案没有中文残留
const SIMPLIFIED_ONLY = /[们这说时没让给过还进对发后从见时间张传个为]/u;
const KANA = /[\u3040-\u30ff]/u;

await test('第 8 条：详情页开始前只有发起人有相册入口（含未定时间）', () => {
    assert.equal(showsDinnerAlbum(null), false);
    assert.equal(showsDinnerAlbum({ has_started: false, album: null }), false);
    const organizerUndated = { has_started: false, is_organizer: true, start_time: null, album: { photo_count: 0, preview: [] } };
    const organizerFuture = { has_started: false, is_organizer: true, start_time: '2099-01-01T00:00:00Z', album: { photo_count: 0, preview: [] } };
    assert.equal(showsDinnerAlbum(organizerUndated), true, '发起人未定时间也应有相册入口');
    assert.equal(showsDinnerAlbum(organizerFuture), true, '发起人已定时间未开始应有相册入口');
    const memberBefore = { has_started: false, is_organizer: false, start_time: '2099-01-01T00:00:00Z', album: { photo_count: 0, preview: [] } };
    assert.equal(showsDinnerAlbum(memberBefore), false, '其他成员开始前不应有相册入口');
    const outsiderBefore = { has_started: false, is_organizer: false, album: { photo_count: 0, preview: [] } };
    assert.equal(showsDinnerAlbum(outsiderBefore), false);
});

await test('第 8 条：开始后所有能看详情的人都有相册入口', () => {
    for (const viewer of [
        { has_started: true, is_organizer: true, album: { photo_count: 0 } },
        { has_started: true, is_organizer: false, album: { photo_count: 0 } },
        { has_started: true, is_organizer: false, album: { photo_count: 3 } }
    ]) {
        assert.equal(showsDinnerAlbum(viewer), true, JSON.stringify(viewer));
    }
});

await test('第 8 条：开始前管理员看得到照片时也有相册入口，便于审核', () => {
    // 管理员的详情会带开始前照片的 photo_count/preview（第 3 条）；有照片就给入口，没有照片的非发起人没有
    const moderatorBefore = { has_started: false, is_organizer: false, album: { photo_count: 2, preview: [{ id: 1 }, { id: 2 }] } };
    assert.equal(showsDinnerAlbum(moderatorBefore), true, '开始前管理员看得到照片时应有相册入口');
});

await test('第 8 条：详情「纪念卡与相册」只给发起人开始前加那一行提示', () => {
    assert.equal(zhDinner.memories.albumOrganizerOnly, '聚餐开始前，相册里的照片只有你看得到。');
    const section = memoriesSectionSource();
    assert.match(section, /item\.is_organizer && !item\.has_started/);
    assert.match(section, /t\('dinner:memories\.albumOrganizerOnly'\)/);
    assert.match(section, /showsDinnerAlbum\(item\)/);
});

await test('第 9 条：发起人相册上传状态按开始前/窗口内/7 天后分三种', () => {
    const album = (dinner, extra = {}) => ({ can_upload: true, is_organizer: true, dinner, ...extra });
    assert.equal(organizerUploadPhase(null), null);
    assert.equal(organizerUploadPhase(album({ has_started: false, album_open: false, album_closes_at: null })), 'beforeStart');
    assert.equal(organizerUploadPhase(album({ has_started: false, album_open: false, album_closes_at: '2099-01-08T00:00:00Z' })), 'beforeStart');
    assert.equal(organizerUploadPhase(album({ has_started: true, album_open: true, album_closes_at: '2099-01-08T00:00:00Z' })), 'open');
    assert.equal(organizerUploadPhase(album({ has_started: true, album_open: false, album_closes_at: '2099-01-08T00:00:00Z' })), 'closed');
    assert.equal(organizerUploadPhase(album({ has_started: true, album_open: true }, { is_organizer: false })), null);
    assert.equal(organizerUploadPhase(album({ has_started: true, album_open: true }, { can_upload: false })), null);
    // 发起人随时能上传：三个时段 albumUploadState 都是 open，才显示上传按钮
    for (const dinner of [
        { has_started: false, album_open: false, album_closes_at: null },
        { has_started: true, album_open: true, album_closes_at: '2099-01-08T00:00:00Z' },
        { has_started: true, album_open: false, album_closes_at: '2099-01-08T00:00:00Z' }
    ]) {
        assert.equal(albumUploadState(album(dinner)), 'open', JSON.stringify(dinner));
    }
});

await test('第 9 条：其他成员开始前/窗口内/7 天后的状态与原来一致', () => {
    assert.equal(albumUploadState({ can_upload: false, is_organizer: false, dinner: { has_started: false, album_open: false, album_closes_at: null } }), 'notStarted');
    assert.equal(albumUploadState({ can_upload: true, is_organizer: false, dinner: { has_started: true, album_open: true } }), 'open');
    assert.equal(albumUploadState({ can_upload: false, is_organizer: false, dinner: { has_started: true, album_open: false } }), 'closed');
    assert.equal(organizerUploadPhase({ can_upload: true, is_organizer: false, dinner: { has_started: true, album_open: true } }), null);
});

await test('第 9 条：中文提示文案与验收标准逐字一致', () => {
    assert.equal(zhDinner.album.organizerBeforeStart,
        '你是发起人，随时都能上传。聚餐开始前，这里的照片只有你看得到；开始后 7 天内，其他成员也能上传。');
    assert.equal(zhDinner.album.organizerOpen, '你是发起人，随时都能上传；其他成员在 {{time}} 前可以上传。');
    assert.equal(zhDinner.album.organizerClosed, '你是发起人，随时都能上传；其他成员已在 {{time}} 截止上传。');
    const time = formatDinnerDateTime('2099-01-08T10:00:00Z');
    assert.equal(fill(zhDinner.album.organizerOpen, { time }), `你是发起人，随时都能上传；其他成员在 ${time} 前可以上传。`);
    assert.equal(fill(zhDinner.album.organizerClosed, { time }), `你是发起人，随时都能上传；其他成员已在 ${time} 截止上传。`);
    assert.equal(zhDinner.album.openUntil, '{{time}} 前可以上传');
    assert.equal(zhDinner.album.notStarted, '聚餐开始后，成员可以往这里传照片。');
    assert.equal(zhDinner.album.closed, '相册已在 {{time}} 截止上传。');
});

await test('第 9 条：相册页把三种发起人提示和成员旧提示分别接上，发起人显示上传按钮', () => {
    const albumPage = albumPageSource();
    assert.match(pageSource, /beforeStart: \(\) => t\('dinner:album\.organizerBeforeStart'\)/);
    assert.match(pageSource, /open: dinner => t\('dinner:album\.organizerOpen'/);
    assert.match(pageSource, /closed: dinner => t\('dinner:album\.organizerClosed'/);
    assert.match(albumPage, /organizerUploadPhase\(album\)/);
    assert.match(albumPage, /ORGANIZER_HINTS\[organizerPhase\]/);
    assert.match(albumPage, /uploadState === 'open'[\s\S]*?AlbumUploadButtons/);
    assert.match(albumPage, /uploadState === 'notStarted'[\s\S]*?dinner:album\.notStarted/);
    assert.match(albumPage, /uploadState === 'closed'[\s\S]*?dinner:album\.closed/);
});

await test('第 10 条：纪念卡页背景区有上传按钮、同意提示和空相册提示', () => {
    assert.equal(zhDinner.card.background, '背景');
    assert.equal(zhDinner.album.upload, '上传照片');
    assert.equal(zhDinner.album.consentHint, '照片拍到别人的，请先征得照片里每个人的同意。');
    assert.equal(zhDinner.card.backgroundAlbumEmpty, '相册里还没有照片。传了照片后，可以在这里挑来当背景。');
    assert.equal(dinnerCardPath(7), '/dinners/7/card');
    assert.equal(dinnerAlbumPath(7), '/dinners/7/album');
    const cardPage = cardPageSource();
    assert.match(cardPage, /dinner:card\.background/);
    assert.match(cardPage, /AlbumUploadButtons/);
    assert.match(cardPage, /dinner:album\.consentHint/);
    assert.match(cardPage, /dinner:card\.backgroundAlbumEmpty/);
    // 发起人上传并点选背景时保留尚未保存的标题/简介草稿
    assert.match(cardPage, /const pending = \{ style: draft\.style, title: draft\.title, description: draft\.description \}/);
    assert.match(cardPage, /setDraft\(value => \(\{ \.\.\.value, \.\.\.pending \}\)\)/);
});

await test('第 11 条：日文界面的第 8–10 条文案都是日文，没有中文残留', () => {
    const keys = [
        ['memories', 'albumOrganizerOnly'],
        ['album', 'organizerBeforeStart'],
        ['album', 'organizerOpen'],
        ['album', 'organizerClosed'],
        ['album', 'openUntil'],
        ['album', 'notStarted'],
        ['album', 'closed'],
        ['album', 'upload'],
        ['album', 'consentHint'],
        ['card', 'background'],
        ['card', 'backgroundAlbumEmpty'],
        ['card', 'backgroundPickHint']
    ];
    for (const [section, key] of keys) {
        const zh = zhDinner[section][key];
        const ja = jaDinner[section][key];
        assert.equal(typeof ja, 'string', `日文缺少 ${section}.${key}`);
        assert.deepEqual(placeholders(ja), placeholders(zh), `日文 ${section}.${key} 的插值参数不一致`);
        assert.equal(SIMPLIFIED_ONLY.test(ja), false, `日文 ${section}.${key} 残留简体中文：${ja}`);
        if (section === 'card' && key === 'background') {
            assert.equal(ja, '背景', '日文固定用「背景」');
            continue;
        }
        assert.notEqual(ja, zh, `日文 ${section}.${key} 不应与中文相同`);
        assert.match(ja, KANA, `日文 ${section}.${key} 不像日文：${ja}`);
    }
    assert.equal(jaDinner.memories.albumOrganizerOnly, '食事会が始まるまで、アルバムの写真はあなたにしか見えません。');
    assert.equal(jaDinner.album.organizerBeforeStart,
        '幹事なのでいつでもアップロードできます。食事会が始まるまで、写真はあなたにしか見えません。始まってから 7 日間は、ほかの参加者もアップロードできます。');
    assert.equal(jaDinner.album.organizerOpen, '幹事なのでいつでもアップロードできます。ほかの参加者は {{time}} までアップロードできます。');
    assert.equal(jaDinner.album.organizerClosed, '幹事なのでいつでもアップロードできます。ほかの参加者のアップロードは {{time}} に締め切りました。');
    assert.equal(jaDinner.album.notStarted, '食事会が始まると、参加者がここに写真を追加できます。');
    assert.equal(jaDinner.album.closed, '{{time}} にアップロードを締め切りました。');
    assert.equal(jaDinner.card.backgroundAlbumEmpty, 'アルバムにまだ写真がありません。写真を追加すると、ここで背景に選べます。');
    assert.equal(jaDinner.album.consentHint, 'ほかの人が写っている写真は、写っている全員の同意を得てからアップロードしてください。');
});

await test('错误码文案：AUTH_USER_BANNED 有中文提示，发起人与成员共用', () => {
    assert.equal(dinnerMemoryErrorText({ code: 'AUTH_USER_BANNED', message: '后端' }), '通行凭证已受限，现在只能查看内容');
    assert.equal(dinnerMemoryErrorText({ code: 'DINNER_NOT_STARTED', message: '后端' }), '聚餐开始后才能上传照片');
    assert.equal(dinnerMemoryErrorText({ code: 'DINNER_ALBUM_CLOSED' }), '相册已截止上传');
});

console.log(`\n结果：通过 ${passed}，失败 ${failures.length}`);
for (const { name, error } of failures) {
    console.log(`\nFAIL ${name}\n  ${String(error.message).split('\n').slice(0, 4).join('\n  ')}`);
}
if (failures.length) process.exitCode = 1;
