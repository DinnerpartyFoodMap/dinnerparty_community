import { markdownToPlainText } from '../components/markdown/markdownText';

// 地点描述最少字数：Markdown/HTML 转纯文字后，去掉空白、标点、符号（含表情）、零宽字符和变体选择符，按字符（码点）数。
// 与后端 modules/places/services/placeDescriptionText.js 保持一致。新增地点必查，编辑只在描述有改动时查。
export const PLACE_DESCRIPTION_MIN_LENGTH = 15;

const IGNORED_CHARACTERS = /[\s\p{P}\p{S}\p{Cf}︀-️]/gu;

export function placeDescriptionLength(text) {
    return Array.from(markdownToPlainText(String(text ?? '')).replace(IGNORED_CHARACTERS, '')).length;
}

export function placeDescriptionTooShort(text) {
    return placeDescriptionLength(text) < PLACE_DESCRIPTION_MIN_LENGTH;
}
