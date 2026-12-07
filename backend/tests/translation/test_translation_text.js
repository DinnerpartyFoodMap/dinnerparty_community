'use strict';

const assert = require('node:assert/strict');
const {
    isChinese, rewrite, splitText, segmentText, matchTerms, codePoints, restoreLineBreaks
} = require('../../modules/translation/services/translationText');
const ja = require('../../modules/translation/languages/ja');
const cases = require('./chinese_text_cases.json');

for (const [text, expected] of cases) assert.equal(isChinese(text), expected, text);
assert.equal(isChinese('B1F，10pm，50RMB，300g，佳'), true);
assert.equal(isChinese('網站：www.example.com/a/b/c/d/e/f 的'), true);

assert.equal(rewrite('没什么踩雷的菜，慎点！人均￥50，食材yyds'),
    '没什么难吃的菜，点之前要想清楚！人均50元，食材最棒的');
assert.equal(rewrite('8.8折、58折、7折、七折、七五折、7-8折、7~8折起、七点五折起、8.88折'),
    '优惠12%、优惠42%、优惠30%、优惠30%、优惠25%、优惠20%到30%、最多优惠20%到30%、最多优惠25%、优惠11.2%');
assert.equal(rewrite('满100减20，满100元减20，满99.9减12.2，¥50，￥50.50元'),
    '满100元减20元，满100元减20元，满99.9元减12.2元，50元，50.50元');
const unchanged = '骨折、曲折、打折、10折、10.5折、0折、0.0折、十折、100折、3折叠、2折页、1折扇、1折戟、2折耳根、0-7折';
assert.equal(rewrite(unchanged), unchanged);
assert.equal(rewrite('[慎点](https://a.test/yyds)'), '[点之前要想清楚](https://a.test/yyds)');

const long = '🍜'.repeat(401);
assert.deepEqual(splitText(long).map(codePoints), [400, 1]);
const shortWithNewlines = '菜'.repeat(200) + '\n\n' + '味'.repeat(198);
assert.deepEqual(splitText(shortWithNewlines), [shortWithNewlines]);
const afterNewlines = '菜'.repeat(350) + '。\r\n \r\n';
assert.equal(splitText(afterNewlines + '味'.repeat(200))[0], afterNewlines);
assert.equal(splitText('菜'.repeat(290) + '。' + '味'.repeat(190))[0], '菜'.repeat(290) + '。');
const link = '[招牌 [限时]](https://a.test/(b)/c)';
const url = 'https://a.test/' + 'path/'.repeat(15);
for (const token of [link, url, 'https://a.test/' + 'a'.repeat(410)]) {
    const full = '菜'.repeat(396) + ' ' + token + '\n' + '味'.repeat(400);
    const chunks = splitText(full);
    assert.ok(chunks.some(chunk => chunk.includes(token)), token);
    assert.equal(chunks.join(''), full);
}
const original = '菜'.repeat(397) + '慎点' + '香'.repeat(10);
const pieces = segmentText(original);
assert.equal(pieces.map(piece => piece.original).join(''), original);
assert.ok(pieces.some(piece => piece.text.includes('点之前要想清楚')));
assert.equal(restoreLineBreaks('菜  \r\n \r\n真好\n第三', '料理\nいいです\n第三行'), '料理  \r\n \r\nいいです\n第三行');
assert.equal(restoreLineBreaks('菜\n真好', '料理です。'), '料理です。');

assert.deepEqual(matchTerms('东方饭联人均，量大管饱和自助点餐', ja.terms).map(([word]) => word),
    ['东方饭联', '量大管饱', '自助点餐', '人均']);
assert.deepEqual(matchTerms('东方饭联与饭联', ja.terms).map(([word]) => word), ['东方饭联', '饭联']);
const manyTerms = Array.from({ length: 14 }, (_, i) => ['菜' + i, String(i)]);
assert.equal(matchTerms(manyTerms.map(([word]) => word).join('、'), manyTerms).length, 12);

const currencies = '20円、３０ドル、1,250 ユーロ、9.8ポンド';
const yuan = '20元、３０元、1,250元、9.8元';
assert.equal(ja.correctCurrency(currencies, '这里蔬菜不贵', true), yuan);
for (const marker of ['元', '块', '¥', '￥', 'RMB']) assert.equal(ja.correctCurrency(currencies, marker, false), yuan);
for (const foreign of ['日元', '日圆', '日币', '円', '美元', '美金', '欧元', '英镑', '港币', '韩元', '泰铢']) {
    assert.equal(ja.correctCurrency(currencies, '原文说的是' + foreign, true), currencies);
}
assert.equal(ja.correctCurrency(currencies, '这里蔬菜不贵', false), currencies);
assert.equal(ja.valid('看板の牛肉麺、麻婆豆腐、回鍋肉、辣子鶏、水煮魚', '招牌牛肉面、麻婆豆腐、回锅肉、辣子鸡、水煮鱼', 'stop'), true);
assert.equal(ja.valid('麻婆豆腐、回鍋肉、辣子鶏、水煮魚', '麻婆豆腐、回锅肉、辣子鸡、水煮鱼', 'stop'), true);
assert.equal(ja.valid('豆腐', '豆腐', 'stop'), true);
assert.equal(ja.valid('这家店的面很好吃，量也很大', '这家店的面很好吃，量也很大', 'stop'), false);
assert.equal(rewrite('三楼有机厅，街机厅，无堂食，肉质天花板'), '三楼有街机厅，街机厅，不能在店里吃，肉质顶级水平');
console.log('Translation text checks passed (' + cases.length + ' Chinese detection fixtures).');
