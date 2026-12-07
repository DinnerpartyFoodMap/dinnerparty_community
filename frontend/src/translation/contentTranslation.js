// 「显示翻译」的状态，不依赖 React：网页用 useContentTranslation，iOS 原生聚餐页和日记页直接用这个类。
// 译文只用来显示，编辑、分享、举报始终用原文。
import { getLanguage, t } from '../i18n/index.js';
import { isChineseText } from './chineseText.js';

// 只把中文译成其他界面语言；中文界面不提供翻译。后端支持的语言：modules/translation
const TARGETS = Object.freeze({ ja: 'ja' });
export const translationTarget = (language = getLanguage()) => TARGETS[language] || null;

// 后端一次最多等 20 秒，长文没译完时返回 pending，接着再要
const MAX_ROUNDS = 6;
const ROUND_GAP_MS = 400;
const REMEMBERED_OBJECTS = 100;
// 看过的译文：对象 → Map(键 → { source, text })，text 为 null 表示没译出来；重新打开同一家店不用再请求
const remembered = new Map();

// 界面每次重绘都会问一遍，记住判断结果
const verdicts = new Map();
function needsTranslation(source) {
    if (!source) return false;
    if (!verdicts.has(source)) {
        if (verdicts.size >= 500) verdicts.clear();
        verdicts.set(source, isChineseText(source));
    }
    return verdicts.get(source);
}

function recall(objectKey) {
    const entries = remembered.get(objectKey) || new Map();
    remembered.delete(objectKey);
    remembered.set(objectKey, entries);
    if (remembered.size > REMEMBERED_OBJECTS) remembered.delete(remembered.keys().next().value);
    return entries;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class ContentTranslation {
    /** request({ kind, id, key, target, fields, signal }) → { texts, pending }；onChange 在状态变化时调用 */
    constructor({ request, onChange = () => {}, target = translationTarget() }) {
        this.request = request;
        this.onChange = onChange;
        this.target = target;
        this.objectKey = '';
        this.object = null;
        this.sources = [];
        this.entries = new Map();
        this.wanted = false;
        this.problem = '';
        this.controller = null;
    }

    /** 当前显示的对象（{ kind, id, key } 或 null）与原文（键 → 文字）。换了对象就回到原文并放弃旧请求 */
    sync(object, texts) {
        const objectKey = this.target && object ? `${object.kind}:${object.id}` : '';
        if (objectKey !== this.objectKey) {
            this.stop();
            this.objectKey = objectKey;
            this.entries = objectKey ? recall(objectKey) : new Map();
            this.wanted = false;
            this.problem = '';
        }
        this.object = object;
        this.sources = objectKey ? Object.entries(texts).filter(([, source]) => needsTranslation(source)) : [];
    }

    get available() {
        return this.sources.length > 0;
    }

    /** idle | loading | shown | partial | failed */
    get status() {
        if (!this.wanted) return this.problem ? 'failed' : 'idle';
        const states = this.sources.map(([key, source]) => this.entry(key, source)?.text);
        if (!states.some((text) => typeof text === 'string')) return 'loading';
        return !this.controller && states.includes(null) ? 'partial' : 'shown';
    }

    get label() {
        switch (this.status) {
            case 'loading': return t('common:translation.loading');
            case 'shown': return t('common:translation.shown');
            case 'partial': return t('common:translation.partial');
            case 'failed':
                if (this.problem === 'limited') return t('common:translation.limited');
                return this.problem === 'busy' ? t('common:translation.busy') : t('common:translation.failed');
            default: return t('common:translation.show');
        }
    }

    entry(key, source) {
        const entry = this.entries.get(key);
        return entry?.source === source ? entry : undefined;
    }

    /** 这一段现在该显示的文字：要看译文且已译好时是译文，否则原文 */
    text(key, original) {
        return (this.wanted && this.entry(key, original)?.text) || original;
    }

    missing() {
        return this.sources.filter(([key, source]) => !this.entry(key, source));
    }

    /** 在译文和原文之间切换；重新打开时再试一次上次没译出来的 */
    toggle() {
        if (this.wanted) {
            this.stop();
            this.wanted = false;
        } else {
            for (const [key, entry] of this.entries) if (entry.text === null) this.entries.delete(key);
            this.wanted = this.available;
            this.problem = '';
        }
        this.onChange();
        return this.load();
    }

    /** 正在看译文时，把还没有译文的文字（展开后出现的评论、刚改过的简介）补上 */
    async load() {
        if (!this.wanted || this.controller || !this.missing().length) return;
        const controller = new AbortController();
        this.controller = controller;
        const { signal } = controller;
        let requested = [];
        try {
            for (let round = 0; round < MAX_ROUNDS; round += 1) {
                requested = this.missing();
                if (!requested.length) break;
                if (round) await wait(ROUND_GAP_MS);
                if (signal.aborted) return;
                const { kind, id, key } = this.object;
                const result = await this.request({ kind, id, key, target: this.target, fields: kind === 'place' ? placeFields(requested) : undefined, signal });
                if (signal.aborted) return;
                for (const [name, source] of requested) {
                    const text = result.texts[name];
                    if (typeof text === 'string' && text.trim()) this.entries.set(name, { source, text });
                    else if (!result.pending) this.entries.set(name, { source, text: null });
                }
                this.onChange();
            }
        } catch (error) {
            if (signal.aborted) return;
            this.problem = error?.code === 'translation_limited' || error?.code === 'rate_limited' ? 'limited'
                : error?.code === 'translation_busy' ? 'busy' : 'failed';
        } finally {
            if (this.controller === controller) this.controller = null;
        }
        if (signal.aborted) return;
        // 出错或等了太多轮：剩下的按没译出来处理，免得反复请求；一段都没有译出来时回到原文
        for (const [name, source] of requested) if (!this.entry(name, source)) this.entries.set(name, { source, text: null });
        if (this.sources.some(([name, source]) => this.entry(name, source)?.text)) this.problem = '';
        else {
            this.wanted = false;
            this.problem ||= 'failed';
        }
        this.onChange();
    }

    stop() {
        this.controller?.abort();
        this.controller = null;
    }
}

// 小卡只显示简介时不译评论，展开后再补
function placeFields(requested) {
    const fields = [];
    if (requested.some(([key]) => key === 'description')) fields.push('description');
    if (requested.some(([key]) => key.startsWith('comment:'))) fields.push('comments');
    return fields;
}

/** 地点的原文：简介，以及显示出来的评论 */
export function placeTexts(place, comments) {
    return { description: place?.description || '', ...commentTexts(comments) };
}

export function commentTexts(comments) {
    return Object.fromEntries((Array.isArray(comments) ? comments : []).map((comment) => [`comment:${comment.id}`, comment.content]));
}

/** 聚餐详情的原文：标题、说明、看得到的提案评论 */
export function dinnerTexts(item) {
    return {
        title: item?.title || '', description: item?.description || '',
        ...commentTexts((item?.members || []).flatMap((member) => member.proposal?.comments || []))
    };
}

/** 公开日记的原文：标题、摘要、正文、各站摘录 */
export function diaryTexts(journey) {
    const texts = { title: journey?.title || '', summary: journey?.summary || '', text: journey?.text || '' };
    for (const stop of journey?.stops || []) {
        (stop.excerpt || []).forEach((item, index) => { texts[`stop:${stop.id}:${index}`] = item.text; });
    }
    return texts;
}

/** 按当前状态换上译文的副本，只用来显示 */
export function translateComments(translation, comments) {
    return Array.isArray(comments)
        ? comments.map((comment) => ({ ...comment, content: translation.text(`comment:${comment.id}`, comment.content) })) : comments;
}

export function translateDinner(translation, item) {
    if (!item) return item;
    return {
        ...item,
        title: translation.text('title', item.title),
        description: translation.text('description', item.description),
        members: item.members?.map((member) => (member.proposal?.comments
            ? { ...member, proposal: { ...member.proposal, comments: translateComments(translation, member.proposal.comments) } } : member))
    };
}

export function translateDiary(translation, journey) {
    if (!journey) return journey;
    return {
        ...journey,
        title: translation.text('title', journey.title),
        summary: translation.text('summary', journey.summary),
        text: translation.text('text', journey.text),
        stops: journey.stops?.map((stop) => ({
            ...stop, excerpt: (stop.excerpt || []).map((item, index) => ({ ...item, text: translation.text(`stop:${stop.id}:${index}`, item.text) }))
        }))
    };
}
