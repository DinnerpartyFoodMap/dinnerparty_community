import { useEffect, useReducer, useRef } from 'react';
import { ContentTranslation } from './contentTranslation.js';
import { fetchTranslation } from './translationApi.js';

/**
 * 一个对象的「显示翻译」。object：{ kind, id, key } 或 null；texts：键 → 当前显示的原文。
 * 返回 ContentTranslation：交给 TranslateToggle 显示按钮，用 text(键, 原文) 取要显示的文字。
 */
export default function useContentTranslation({ backendUrl, token, object, texts }) {
    const [, refresh] = useReducer((version) => version + 1, 0);
    const access = useRef({});
    access.current = { backendUrl, token };
    const ref = useRef(null);
    if (!ref.current) {
        ref.current = new ContentTranslation({
            request: (options) => fetchTranslation(access.current.backendUrl, { token: access.current.token, ...options }),
            onChange: refresh
        });
    }
    const translation = ref.current;
    translation.sync(object, texts);
    useEffect(() => { translation.load(); });
    useEffect(() => () => translation.stop(), [translation]);
    return translation;
}
