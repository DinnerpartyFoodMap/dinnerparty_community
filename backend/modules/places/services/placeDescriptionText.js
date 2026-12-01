'use strict';

const { markdownToPlainText } = require('./markdownText');

// 描述的“有效文字”：Markdown/HTML 转纯文字后，去掉空白、标点、符号（含 emoji）、零宽字符和变体选择符。
// 字数下限（placeService）和 AI 初筛的简略规则（placeModeration）都按它算；
// 前端 frontend/src/places/placeDescription.js 用同样的规则，改动要两边一起改。
const IGNORED_CHARACTERS = /[\s\p{P}\p{S}\p{Cf}︀-️]/gu;

function placeDescriptionCore(text) {
    return markdownToPlainText(String(text ?? '')).replace(IGNORED_CHARACTERS, '');
}

/** 描述字数：按码点数，不算空白、标点、符号和表情 */
function placeDescriptionLength(text) {
    return Array.from(placeDescriptionCore(text)).length;
}

module.exports = { placeDescriptionCore, placeDescriptionLength };
