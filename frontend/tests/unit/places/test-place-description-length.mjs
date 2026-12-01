// 地点描述字数的前后端一致性（纯 Node 脚本，无测试框架）。
//
// 规则：Markdown/HTML 转纯文字后，去掉空白、标点、符号（含 emoji）、零宽字符和变体选择符，
// 按码点数。前端提交按钮与后端 POST/PUT/机器人共用这一结果。
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';

// 前端源码是 Vite 项目，import 省略 .js；Node 直接跑时补上扩展名，才能加载真实模块。
registerHooks({
    resolve(specifier, context, nextResolve) {
        if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[cm]?js$/i.test(specifier)) {
            try { return nextResolve(`${specifier}.js`, context); } catch (_) { /* 按原样再试 */ }
        }
        return nextResolve(specifier, context);
    }
});

const {
    PLACE_DESCRIPTION_MIN_LENGTH,
    placeDescriptionLength,
    placeDescriptionTooShort
} = await import('../../../src/places/placeDescription.js');
const require = createRequire(import.meta.url);
const backend = require('../../../../backend/modules/places/services/placeDescriptionText.js');

const frontendLength = (text) => placeDescriptionLength(text);
const backendLength = (text) => backend.placeDescriptionLength(text);

// 期望值来自验收标准本身，而不是照抄任一实现的输出。
const cases = [
    { text: null, length: 0, why: 'null' },
    { text: undefined, length: 0, why: 'undefined' },
    { text: '', length: 0, why: 'empty' },
    { text: '   \t\n　', length: 0, why: 'whitespace only' },
    { text: '好吃的面', length: 4, why: 'plain Chinese' },
    { text: '好吃！'.repeat(7), length: 14, why: 'punctuation does not count' },
    { text: '好吃'.repeat(7) + '好', length: 15, why: 'exactly 15' },
    { text: 'a'.repeat(14), length: 14, why: '14 ASCII' },
    { text: 'a'.repeat(15), length: 15, why: '15 ASCII' },
    { text: '**牛肉面**很好吃，汤底浓', length: 9, why: 'Markdown emphasis' },
    { text: '## 招牌\n- 牛肉面\n- 卤蛋', length: 7, why: 'headings/lists' },
    { text: '[大众点评](https://example.com/a) 好吃', length: 6, why: 'links keep their label' },
    { text: '![门头](https://example.com/a.jpg) 面馆', length: 4, why: 'image alt text is kept as plain text' },
    { text: '<p>招牌</p>', length: 2, why: 'HTML tags' },
    { text: '<p>' + '好'.repeat(15) + '</p>', length: 15, why: 'HTML wrapper does not count' },
    { text: '<script>alert(1)</script>面馆', length: 2, why: 'script content discarded' },
    { text: '<b>面</b>&amp;饭', length: 2, why: 'entities decoded, symbols ignored' },
    { text: 'a\u200bb\ufe0f', length: 2, why: 'zero-width and variation selector' },
    { text: '\u200b\u200c\u200d\ufeff\ufe0e\ufe0f', length: 0, why: 'invisible controls only' },
    { text: '👨‍👩‍👧 ❤️', length: 0, why: 'emoji family + heart' },
    { text: '😋'.repeat(20), length: 0, why: 'emoji only' },
    { text: '👍🏽', length: 0, why: 'emoji + skin tone' },
    { text: 'Ramen 很好吃', length: 8, why: 'mixed ASCII/Chinese' },
    { text: '示例描述：饭堂三楼，两荤一素十二元', length: 15, why: 'realistic exact 15' },
    { text: '。。。，、！？—…·', length: 0, why: 'CJK punctuation' },
    { text: '￥12.5/人（约）', length: 5, why: 'currency and parens are ignored, digits stay' },
    { text: '```\n好吃\n```', length: 2, why: 'code block text' },
    { text: '`好吃`', length: 2, why: 'inline code' },
    { text: '> 引用\n> 好吃', length: 4, why: 'blockquote text is kept' },
    { text: '| 菜 | 价 |\n|---|---|\n| 面 | 12 |', length: 5, why: 'table cells' },
    { text: '第一行\n第二行', length: 6, why: 'newlines are whitespace' },
    { text: 'https://example.com/好吃', length: 17, why: 'bare URL text is plain text' },
    { text: '**未闭合 *也是', length: 5, why: 'unclosed Markdown' },
    { text: '<div>块 <b>html</b></div>', length: 5, why: 'HTML block' },
    { text: '\\*转义\\*', length: 2, why: 'Markdown escapes' }
];

let checks = 0;
assert.equal(PLACE_DESCRIPTION_MIN_LENGTH, 15, 'minimum length is 15');
for (const item of cases) {
    const front = frontendLength(item.text);
    const back = backendLength(item.text);
    assert.equal(front, item.length, `frontend: ${item.why}: ${JSON.stringify(item.text)}`);
    assert.equal(back, item.length, `backend: ${item.why}: ${JSON.stringify(item.text)}`);
    assert.equal(front, back, `front/back mismatch: ${item.why}: ${JSON.stringify(item.text)}`);
    assert.equal(placeDescriptionTooShort(item.text), item.length < 15, `tooShort: ${item.why}`);
    checks += 1;
}

// 14/15 的边界：前端按钮与后端硬校验同一边界。
for (const [text, expected] of [
    ['好吃！'.repeat(7), true],
    ['好吃'.repeat(7) + '好', false],
    ['<b>' + 'a'.repeat(14) + '</b>', true],
    ['<b>' + 'a'.repeat(15) + '</b>', false]
]) {
    assert.equal(placeDescriptionTooShort(text), expected, `boundary ${JSON.stringify(text)}`);
    assert.equal(backend.placeDescriptionLength(text) >= 15, !expected, `backend boundary ${JSON.stringify(text)}`);
    checks += 1;
}

// 直接检查两边对同一个 Markdown/HTML 混合样本的长度完全相同。
const mixed = '## 标题\n**牛肉面**，加蛋 12 元 😋👨‍👩‍👧\n\n- 汤底浓\u200b\n- [点评](https://example.com)';
assert.equal(frontendLength(mixed), backendLength(mixed));
assert.ok(frontendLength(mixed) > 0);

console.log(`place description length checks passed: ${checks} fixtures / ${cases.length} cases, frontend === backend.`);
