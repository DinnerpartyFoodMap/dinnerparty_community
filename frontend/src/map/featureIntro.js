// 功能第一次用到时的一句介绍：操作指引只讲找店、店卡与导航 / 收藏（onboarding.js），
// 筛选、列表不在指引里挨个介绍，第一次打开时在面板最上面放一条行内提示（components/feedback/InlineHint.jsx；
// iOS 原生筛选面板是 note 提示块）。不用 toast：toast 只给操作结果（设计参考 11.7），iOS 上还会被原生面板盖住。
// 顺路吃没有首次说明，面板标题下常驻副标题。
// 每个功能只提示一次，记在 localStorage `foodmap.featureIntro`（不可用时只在本次打开内不重复）；
// 由 MapUI 在面板真正露出时取一次（取用即记为看过），不要在子组件渲染里调用。
import { useEffect, useState } from 'react';
import { t } from '../i18n/index.js';

export const FEATURE_INTRO_KEY = 'foodmap.featureIntro';
// 语言在启动时确定，模块顶层调用 t() 是安全的（见 i18n/index.js）
const INTROS = {
    filter: t('map:featureIntro.filter'),
    listView: t('map:featureIntro.listView')
};
const seenThisSession = new Set();

function readSeen(storage) {
    try {
        const list = JSON.parse(storage.getItem(FEATURE_INTRO_KEY));
        return Array.isArray(list) ? list : [];
    } catch {
        return [];
    }
}

function defaultStorage(storage) {
    if (storage !== undefined) return storage;
    try { return globalThis.localStorage; } catch { return null; }
}

/** 只读：这个功能还没提示过时返回介绍文字，不记为已看过（渲染时可以调用）。 */
export function peekFeatureIntro(id, storage) {
    const text = INTROS[id];
    if (!text || seenThisSession.has(id)) return null;
    storage = defaultStorage(storage);
    if (!storage) return text;
    return readSeen(storage).includes(id) ? null : text;
}

/** 这个功能第一次用到时返回介绍文字并记为已看过；看过的、没有介绍的返回 null。 */
export function takeFeatureIntro(id, storage) {
    const text = INTROS[id];
    if (!text || seenThisSession.has(id)) return null;
    seenThisSession.add(id);
    storage = defaultStorage(storage);
    if (!storage) return text;
    const seen = readSeen(storage);
    if (seen.includes(id)) return null;
    try {
        storage.setItem(FEATURE_INTRO_KEY, JSON.stringify([...seen, id]));
    } catch { /* 隐私模式等 */ }
    return text;
}

/**
 * 面板里的首次说明：shown 是面板真正露出（不是被店卡等盖在下面）。
 * 露出的那一刻读出文字（第一帧就有，面板高度不跳），提交后记为看过；
 * 面板收起时保留文字，退出动画期间内容不变；下次露出时重新读，已经看过就是 null。
 */
export function useFeatureIntro(id, shown) {
    const [session, setSession] = useState({ shown: false, text: null });
    let current = session;
    if (!!shown !== session.shown) {
        current = shown ? { shown: true, text: peekFeatureIntro(id) } : { shown: false, text: session.text };
        setSession(current);
    }
    useEffect(() => {
        if (current.shown && current.text) takeFeatureIntro(id);
    }, [id, current.shown, current.text]);
    return current.text;
}
