'use strict';

const { CHINESE_FEATURE, codePoints, hanCount, kanaCount } = require('../services/translationText');
const { terms } = require('../glossary.json');

const promptFragments = [
    '参考下面的翻译', '下面是美食地图用户写的', '翻译成', '不要额外解释', '保留原文的语气', '句尾统一用', 'Markdown 标记'
];
const unpunctuated = (text) => text.replace(/[\p{P}\s]/gu, '');

module.exports = {
    name: '日语',
    tone: '自然的日语口语，句尾统一用「です・ます」',
    terms: terms.ja,
    valid(text, source, finishReason) {
        const comparable = unpunctuated(text);
        return Boolean(comparable) && finishReason !== 'length'
            && codePoints(text) <= codePoints(source) * 4 + 20
            && !promptFragments.some((fragment) => text.includes(fragment) && !source.includes(fragment))
            // 「豆腐」这类短词日文写法本来就和中文相同
            && (codePoints(source) < 6 || comparable !== unpunctuated(source))
            && !(kanaCount(text) === 0 && hanCount(text) >= 10 && CHINESE_FEATURE.test(text));
    },
    correctCurrency(translated, original, inChina) {
        if (/日元|日圆|日币|円|美元|美金|欧元|英镑|港币|韩元|泰铢/u.test(original)) return translated;
        if (!inChina && !/元|块|¥|￥|RMB/iu.test(original)) return translated;
        return translated.replace(/(?<=[0-9０-９])[ \t]*(?:円|ドル|ユーロ|ポンド)/gu, '元');
    }
};
