import React, { useEffect, useMemo, useState } from 'react';
import ResponsivePanel from '../components/overlay/ResponsivePanel';
import Button from '../components/primitives/Button';
import Chip from '../components/primitives/Chip';
import IconButton from '../components/primitives/IconButton';
import SelectInput from '../components/forms/SelectInput';
import TextInput from '../components/forms/TextInput';
import { useTips } from '../components/feedback/Tips';
import { t } from '../i18n';
import { materialIcon } from '../platform/iconRegistry';
import { saveRoom } from './roomApi';
import { matchesRoomPreset, roomNameError, roomTextStatus } from './roomViewModel';
import { RoomAudienceFields, RoomQuizQuestion } from './RoomNameFlow';
import { PANEL_BODY } from './roomPanel';

const MAX_TAGS = 10;
const MAX_QUIRKS = 6;
const MAX_SAYINGS = 6;

function initialForm(me) {
    const sheet = me?.profile?.sheet || {};
    return {
        name: sheet.name || '',
        tags: [...(sheet.tags || [])],
        untagged: [...(sheet.untagged || [])],
        answers: { ...(sheet.answers || {}) },
        quirks: [...(sheet.quirks || [])],
        sayings: [...(sheet.sayings || [])],
        visibility: me?.profile?.visibility || 'residents',
        meets: me?.profile?.meets !== false && me?.profile?.meets !== 0,
        province: null,
        city: me?.profile?.city || null
    };
}

const sayingOk = (text) => {
    const value = String(text || '').trim();
    const length = Array.from(value).length;
    return length >= 1 && length <= 8 && !/[「」\n]/.test(value);
};

/** 问答一次一题：左右翻页，中间的下拉直接跳到某一题，答过的打勾。翻页栏在题目上面，题目长短不同时按钮不动 */
function RoomQuizPager({ quiz, index, onIndex, name, answers, onAnswer }) {
    const item = quiz[index];
    if (!item) return null;
    return <>
        <div className="fm-room-editor__pager">
            <IconButton icon={materialIcon('prevQuestion')} label={t('companion:naming.prevQuestion')} disabled={index === 0} onClick={() => onIndex(index - 1)} />
            <SelectInput aria-label={t('companion:editor.quizJump')} value={index} onChange={(event) => onIndex(Number(event.target.value))}>
                {quiz.map(({ n, situation, ask }, at) => <option key={n} value={at}>
                    {t(answers[situation] ? 'companion:editor.quizOptionDone' : 'companion:editor.quizOption', { index: at + 1, ask })}</option>)}
            </SelectInput>
            <IconButton icon={materialIcon('nextQuestion')} label={t('companion:editor.nextQuestion')} disabled={index === quiz.length - 1} onClick={() => onIndex(index + 1)} />
        </div>
        <RoomQuizQuestion key={item.n} item={item} name={name} value={answers[item.situation] || null} onChange={(value) => onAnswer(item.situation, value)} />
    </>;
}

/**
 * 编辑性格（全屏面板）：名字、标签、20 道题（一次一题）、小习惯、口头禅、谁能看到。保存 PUT /api/rooms/me；
 * 有未保存的修改时关面板先确认。标签、题、小习惯和口头禅每个角色一份，名字和谁能看到所有角色共用；multiRole（有额外角色）时标明。
 * me.preset：当前角色的预设，和表单不同时可以换回。panel：覆盖面板的动效（iOS 原生小伙伴页底下打开时只做短渐变）。
 */
export default function RoomSheetEditor({ open, onClose, me, backendUrl, token, onSaved, multiRole = false, panel = null }) {
    const showTip = useTips();
    const [form, setForm] = useState(() => initialForm(me));
    const [initial, setInitial] = useState(() => JSON.stringify(initialForm(me)));
    const [confirmDiscard, setConfirmDiscard] = useState(false);
    const [saving, setSaving] = useState(false);
    const [errors, setErrors] = useState([]);
    const [question, setQuestion] = useState(0);

    useEffect(() => {
        if (!open) return;
        const next = initialForm(me);
        setForm(next);
        setInitial(JSON.stringify(next));
        setConfirmDiscard(false);
        setErrors([]);
        setQuestion(0);
    }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

    const defaultName = me?.default_name || t('companion:defaultName');
    const groups = Array.isArray(me?.tags?.groups) ? me.tags.groups : [];
    const exclusive = Array.isArray(me?.tags?.exclusive) ? me.tags.exclusive : [];
    const preset = me?.preset || null;
    // 有预设的角色用自己的口味，不标“根据你的评价推测”
    const inferred = useMemo(() => new Set(me?.preset ? [] : (me?.suggestions?.tags || []).map((item) => item.tag)), [me]);
    const dirty = JSON.stringify(form) !== initial;
    // 没改的旧名字只按旧规则检查（以前起的带表情的名字照样能保存）
    const nameProblem = roomNameError(form.name, defaultName, me?.profile?.sheet?.name ?? null);
    // 检查状态只对已经保存过的那个名字有意义；改了还没保存的不标
    const nameStatus = form.name.trim() === (me?.profile?.sheet?.name || '') ? roomTextStatus(me?.texts, 'name') : null;
    const sayingsOk = form.sayings.every(sayingOk);
    // 选了省还没选市（form.province）也不能保存
    const invalid = !!nameProblem || !sayingsOk || !!form.province;
    const quiz = Array.isArray(me?.quiz) ? me.quiz : [];
    const patch = (values) => setForm((current) => ({ ...current, ...values }));

    function toggleTag(tag) {
        setForm((current) => {
            if (current.tags.includes(tag)) {
                return { ...current, tags: current.tags.filter((item) => item !== tag),
                    untagged: inferred.has(tag) && !current.untagged.includes(tag) ? [...current.untagged, tag] : current.untagged };
            }
            const partner = exclusive.find((pair) => pair.includes(tag))?.find((item) => item !== tag);
            const tags = partner ? current.tags.filter((item) => item !== partner) : current.tags;
            if (tags.length >= MAX_TAGS) {
                showTip(t('companion:editor.tagsMax'));
                return current;
            }
            return { ...current, tags: [...tags, tag], untagged: current.untagged.filter((item) => item !== tag) };
        });
    }

    function toggleQuirk(id) {
        setForm((current) => {
            if (current.quirks.includes(id)) return { ...current, quirks: current.quirks.filter((item) => item !== id) };
            if (current.quirks.length >= MAX_QUIRKS) {
                showTip(t('companion:editor.quirksMax'));
                return current;
            }
            return { ...current, quirks: [...current.quirks, id] };
        });
    }

    const close = () => {
        if (saving) return;
        if (dirty && !confirmDiscard) setConfirmDiscard(true);
        else onClose();
    };

    async function save() {
        if (saving || invalid) return;
        setSaving(true);
        setErrors([]);
        try {
            const { visibility, meets, province, city, ...sheet } = form;
            const result = await saveRoom(backendUrl, token, {
                role: me?.role,
                sheet: { ...sheet, name: sheet.name.trim(), sayings: sheet.sayings.map((text) => text.trim()) },
                visibility, meets: visibility === 'self' ? false : meets, city
            });
            showTip(t('companion:editor.saved'));
            onSaved(result);
        } catch (failure) {
            // 别的设备切了角色：这份表单是另一个角色的，存不了，关掉重新读
            if (failure.code === 'room_role_changed') {
                showTip(t('companion:room.roleChanged'));
                onSaved(null);
                return;
            }
            setErrors(failure.errors?.length ? failure.errors : [failure.message || t('companion:editor.failed')]);
        } finally {
            setSaving(false);
        }
    }

    const shared = multiRole ? <small>{t('companion:editor.shared')}</small> : null;
    const body = confirmDiscard
        ? <p className="fm-room-form__lead">{t('companion:editor.discardTitle')}</p>
        : <div className="fm-room-form fm-room-editor">
            <section>
                <h3>{t('companion:editor.name')} {shared}</h3>
                <TextInput value={form.name} maxLength={40} aria-invalid={!!nameProblem || undefined}
                    onChange={(event) => patch({ name: event.target.value })} />
                <p className="fm-room-form__hint">{nameProblem
                    ? t(`companion:naming.errors.${nameProblem.key}`, { ...nameProblem.values, name: defaultName })
                    : (nameStatus ? t(`companion:editor.nameStatus.${nameStatus}`, { name: defaultName }) : t('companion:naming.nameHint'))}</p>
            </section>
            {(multiRole || preset) && <section>
                <p className="fm-room-form__hint">{t('companion:editor.roleNote', { role: defaultName })}</p>
                {preset && !matchesRoomPreset(form, preset) && <Button variant="secondary" size="sm" className="fm-room-editor__restore"
                    onClick={() => patch({ tags: [...preset.tags], untagged: [], answers: { ...preset.answers }, quirks: [...preset.quirks], sayings: [...(preset.sayings || [])] })}>
                    {t('companion:editor.restorePreset', { role: defaultName })}</Button>}
            </section>}
            <section>
                <h3>{t('companion:editor.tags')} <small>{t('companion:editor.tagsHint')}</small></h3>
                {groups.map((group) => <div key={group.id} className="fm-room-editor__group">
                    <p className="fm-room-form__hint">{group.name}</p>
                    <div className="fm-room-editor__chips">
                        {group.tags.map((tag) => <Chip key={tag} selected={form.tags.includes(tag)} aria-pressed={form.tags.includes(tag)}
                            onClick={() => toggleTag(tag)}>{tag}</Chip>)}
                    </div>
                </div>)}
                {form.tags.some((tag) => inferred.has(tag)) && <p className="fm-room-form__hint">
                    {form.tags.filter((tag) => inferred.has(tag)).join('、')}：{t('companion:editor.inferred')}</p>}
            </section>
            <section>
                <h3>{t('companion:editor.quiz')} <small>{t('companion:editor.quizCount', {
                    answered: quiz.filter(({ situation }) => form.answers[situation]).length, total: quiz.length })}</small></h3>
                <RoomQuizPager quiz={quiz} index={question} onIndex={setQuestion} name={form.name.trim() || defaultName} answers={form.answers}
                    onAnswer={(situation, value) => setForm((current) => {
                        const answers = { ...current.answers };
                        if (value) answers[situation] = value; else delete answers[situation];
                        return { ...current, answers };
                    })} />
            </section>
            <section>
                <h3>{t('companion:editor.quirks')} <small>{t('companion:editor.quirksLimit')}</small></h3>
                <div className="fm-room-editor__chips">
                    {(me?.quirks || []).map((quirk) => <Chip key={quirk.id} selected={form.quirks.includes(quirk.id)}
                        aria-pressed={form.quirks.includes(quirk.id)} onClick={() => toggleQuirk(quirk.id)}>{quirk.name}</Chip>)}
                </div>
                {!form.quirks.length && <p className="fm-room-form__hint">{t('companion:editor.quirksHint')}</p>}
            </section>
            <section>
                <h3>{t('companion:editor.sayings')} <small>{t('companion:editor.sayingsLimit')}</small></h3>
                {form.sayings.map((text, index) => <div key={index} className="fm-room-editor__saying">
                    <TextInput value={text} maxLength={16} placeholder={t('companion:editor.sayingPlaceholder')}
                        aria-invalid={!sayingOk(text) || undefined}
                        onChange={(event) => patch({ sayings: form.sayings.map((item, at) => (at === index ? event.target.value : item)) })} />
                    {roomTextStatus(me?.texts, 'saying', text.trim()) && <small className="fm-room-editor__status">
                        {t(`companion:editor.sayingStatus.${roomTextStatus(me?.texts, 'saying', text.trim())}`)}</small>}
                    <Button variant="plain" onClick={() => patch({ sayings: form.sayings.filter((_, at) => at !== index) })}>
                        {t('companion:editor.removeSaying')}</Button>
                </div>)}
                {form.sayings.length < MAX_SAYINGS && <Button variant="secondary" size="sm" onClick={() => patch({ sayings: [...form.sayings, ''] })}>
                    {t('companion:editor.addSaying')}</Button>}
                <p className="fm-room-form__hint">{sayingsOk ? t('companion:editor.sayingsHint') : t('companion:editor.sayingInvalid')}</p>
                {Number.isFinite(me?.text_saves_left) && <p className="fm-room-form__hint">
                    {t('companion:editor.textSavesLeft', { count: me.text_saves_left })}</p>}
            </section>
            <section>
                <h3>{t('companion:naming.stepAudience')} {shared}</h3>
                <RoomAudienceFields visibility={form.visibility} meets={form.meets} province={form.province} city={form.city} backendUrl={backendUrl} onChange={patch} />
            </section>
        </div>;

    return <ResponsivePanel open={open} onClose={close} kind="room-editor" desktop="side-right" mobile="full"
        title={t('companion:editor.title')} width="min(560px, 100vw)" bodyStyle={PANEL_BODY}
        headerExtra={confirmDiscard ? null : <Button variant="plain" disabled={!dirty || saving || invalid} onClick={save}>
            {t(saving ? 'companion:editor.saving' : 'companion:editor.save')}</Button>}
        footer={confirmDiscard ? <div className="fm-room-form__actions">
            <Button variant="secondary" onClick={() => setConfirmDiscard(false)}>{t('companion:editor.keep')}</Button>
            <Button variant="destructive" onClick={onClose}>{t('companion:editor.discard')}</Button>
        </div> : (errors.length ? <ul className="fm-room-form__error" role="alert">{errors.map((text, index) => <li key={index}>{text}</li>)}</ul> : null)}
        {...panel}>
        {body}
    </ResponsivePanel>;
}
