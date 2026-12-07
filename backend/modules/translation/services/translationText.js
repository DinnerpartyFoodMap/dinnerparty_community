'use strict';

const { Lexer } = require('marked');
const { markdownToPlainText } = require('../../places/services/markdownText');
const glossary = require('../glossary.json');

const CHINESE_FEATURE = /[这们还吗呢么很说话语记级经给让觉东车门见员头带题价钱样谁边场个对时过]/u;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}ー]/gu;
const HAN = /\p{Script=Han}/gu;
const URL = /(?:https?:\/\/|www\.)[\x21-\x3B\x3D\x3F-\x7E]+/gi;
const REWRITES = glossary.rewrite.map(([pattern, replacement]) => [new RegExp(pattern, 'gu'), replacement]);
const SEGMENT_SIZE = 400;
const codePoints = (text) => Array.from(text).length;
const hanCount = (text) => (text.match(HAN) || []).length;
const kanaCount = (text) => (text.match(KANA) || []).length;

function isChinese(text) {
    // 与 frontend/src/translation/chineseText.js 使用同一套识别规则。
    const plain = markdownToPlainText(text)
        .replace(/(?:https?:\/\/|www\.)[\x21-\x7E]+/gi, ' ')
        .replace(/[a-z]*\d[a-z\d]*/gi, ' ');
    const han = hanCount(plain);
    const kana = kanaCount(plain);
    const latin = (plain.match(/[a-z]{2,}/gi) || []).length;
    return han > 0 && latin <= han && (kana < 2 || kana * 3 < han || CHINESE_FEATURE.test(plain));
}

const CHINESE_DIGITS = '零一二三四五六七八九';
const DISCOUNT_NUMBER = '(?:[0-9]+(?:\\.[0-9]+)?|[零〇一二两三四五六七八九十百千万点]+)';
const DISCOUNT = new RegExp(
    '(?<![\\p{N}.零〇一二两三四五六七八九十百千万点-])(' + DISCOUNT_NUMBER +
    ')(?:[ \\t]*[-~～－–—到至][ \\t]*(' + DISCOUNT_NUMBER + '))?[ \\t]*折(?![叠页扇戟耳])(起)?', 'gu'
);

function discount(value) {
    const numeric = value.replace(/[零〇一二两三四五六七八九点]/gu, (char) =>
        char === '点' ? '.' : char === '两' ? '2' : char === '〇' ? '0' : String(CHINESE_DIGITS.indexOf(char)));
    // 两位数字常省略小数点（58 折）；整十数字保留原文。
    const fold = /^[1-9][1-9]$/.test(numeric) ? numeric[0] + '.' + numeric[1] : numeric;
    if (!/^[0-9](?:\.[0-9]+)?$/.test(fold)) return null;
    const [whole, fraction = ''] = fold.split('.');
    const scale = 10n ** BigInt(fraction.length);
    const amount = BigInt(whole + fraction);
    return amount > 0n ? { value: 100n * scale - amount * 10n, scale } : null;
}

function formatPercent({ value, scale }) {
    const fraction = ((value % scale) + scale).toString().slice(1).replace(/0+$/, '');
    return (value / scale).toString() + (fraction ? '.' + fraction : '') + '%';
}

function rewriteDiscount(whole, first, last, startingAt) {
    const a = discount(first);
    const b = last && discount(last);
    if (!a || (last && !b)) return whole;
    const prefix = (startingAt ? '最多' : '') + '优惠';
    if (!b) return prefix + formatPercent(a);
    const [low, high] = a.value * b.scale <= b.value * a.scale ? [a, b] : [b, a];
    return prefix + formatPercent(low) + '到' + formatPercent(high);
}

function rewrite(text) {
    // 裸网址与链接地址原样保留，链接文字仍执行词表和数字规则
    return text.split(new RegExp('(' + URL.source + ')', 'i')).map((part, index) => {
        if (index % 2) return part;
        return REWRITES.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), part)
            .replace(DISCOUNT, rewriteDiscount)
            .replace(/满(\d+(?:\.\d+)?)(?:元)?减(\d+(?:\.\d+)?)(?:元)?/gu, '满$1元减$2元')
            .replace(/[¥￥](\d+(?:\.\d+)?)(?:元)?/gu, '$1元');
    }).join('');
}

function protectedSpans(text) {
    const spans = Array.from(text.matchAll(URL), (match) => [match.index, match.index + match[0].length]);
    Lexer.lex(text).forEach(function visit(token) {
        if (token.type === 'link' || token.type === 'image') {
            // marked 统一了行尾；在原文里找到它识别的完整标记。
            const escaped = token.raw.split('\n').map((line) => line.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')).join('\\r?\\n');
            for (const match of text.matchAll(new RegExp(escaped, 'g'))) {
                spans.push([match.index, match.index + match[0].length]);
            }
        }
        (token.tokens || token.items || []).forEach(visit);
        if (token.type === 'table') [token.header, ...token.rows].flat().forEach(visit);
    });
    return spans.sort((a, b) => a[0] - b[0]);
}

function splitText(text) {
    if (codePoints(text) <= SEGMENT_SIZE) return [text];
    // Each unit is one code point or an indivisible link/URL.
    const units = [];
    let end = 0;
    for (const [start, stop] of protectedSpans(text)) {
        if (start >= end) {
            units.push(...Array.from(text.slice(end, start)), text.slice(start, stop));
        } else if (stop > end) {
            units[units.length - 1] += text.slice(end, stop);
        }
        end = Math.max(end, stop);
    }
    units.push(...Array.from(text.slice(end)));
    const sizes = units.map(codePoints);
    const chunks = [];
    let start = 0;
    while (start < units.length) {
        let next = start;
        let size = 0;
        let newline = 0;
        let sentence = 0;
        while (next < units.length && size + sizes[next] <= SEGMENT_SIZE) {
            size += sizes[next];
            const unit = units[next++];
            if (unit === '\n' || (unit === '\r' && units[next] !== '\n')) newline = next;
            if (/^[。！？!?；;.]$/u.test(unit)) sentence = next;
        }
        const cut = next === units.length ? next : newline || sentence || Math.max(next, start + 1);
        chunks.push(units.slice(start, cut).join(''));
        start = cut;
    }
    return chunks;
}

/** 先按原文分段再改写：某一段没译出来时直接用它的原文补上 */
const segmentText = (original) => splitText(original).map((raw) => ({ original: raw, text: rewrite(raw) }));

function matchTerms(text, terms) {
    const occupied = new Uint8Array(text.length);
    const matches = [];
    for (const term of [...terms].sort(([a], [b]) => codePoints(b) - codePoints(a))) {
        const [word] = term;
        if (!word) continue;
        let found = false;
        for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
            const end = at + word.length;
            if (occupied.subarray(at, end).some(Boolean)) continue;
            occupied.fill(1, at, end);
            found = true;
        }
        if (found) matches.push(term);
        if (matches.length === 12) break;
    }
    return matches;
}

const LINE_BREAK = /([^\S\r\n]*(?:\r\n|\r|\n)(?:[^\S\r\n]*(?:\r\n|\r|\n))*[^\S\r\n]*)/;
/** 行数相同时换回原文的换行和空行；模型合并或拆开了行时，用它自己的换行 */
function restoreLineBreaks(source, translated) {
    const original = source.split(LINE_BREAK);
    const result = translated.split(LINE_BREAK);
    if (original.length !== result.length) return translated;
    return result.map((part, i) => i % 2 ? original[i] : part).join('');
}

module.exports = {
    CHINESE_FEATURE, codePoints, hanCount, kanaCount, isChinese,
    rewrite, splitText, segmentText, matchTerms, restoreLineBreaks
};
