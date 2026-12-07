// 一段住民写的文字是不是中文（只有中文才提供翻译）。后端 modules/translation 用同一套规则，
// 用例 backend/tests/translation/chinese_text_cases.json 两边都要通过，改动时一起改。
import { markdownToPlainText } from '../components/markdown/markdownText.js';

// 日文不用的简体字和虚词：中文里夹一长串日文时，靠它们认出这仍是中文
const CHINESE_ONLY = /[这们还吗呢么很说话语记级经给让觉东车门见员头带题价钱样谁边场个对时过]/;
const count = (text, pattern) => (text.match(pattern) || []).length;

export function isChineseText(value) {
    const text = markdownToPlainText(value)
        .replace(/(?:https?:\/\/|www\.)[\x21-\x7E]+/gi, ' ')
        // B1F、10pm、50RMB 这类编号和单位不算外文单词
        .replace(/[a-z]*\d[a-z\d]*/gi, ' ');
    const han = count(text, /\p{Script=Han}/gu);
    if (!han || count(text, /[a-z]{2,}/gi) > han) return false;
    const kana = count(text, /[\p{Script=Hiragana}\p{Script=Katakana}ー]/gu);
    return kana < 2 || kana / (kana + han) < 0.25 || CHINESE_ONLY.test(text);
}
