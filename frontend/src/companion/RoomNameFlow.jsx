import React, { useEffect, useState } from 'react';
import ResponsivePanel from '../components/overlay/ResponsivePanel';
import Button from '../components/primitives/Button';
import Segmented from '../components/forms/Segmented';
import SelectInput from '../components/forms/SelectInput';
import TextInput from '../components/forms/TextInput';
import { useTips } from '../components/feedback/Tips';
import { t } from '../i18n';
import { loadPlaceRegions, peekPlaceRegions } from '../places/placeRegions';
import { nameRoom } from './roomApi';
import { pickRoomProvince, roomCityOptions, roomNameError } from './roomViewModel';
import { PANEL_BODY } from './roomPanel';

const MOVE_IN_QUESTIONS = 6;

/** 所在城市：先省后市。地区树在这里读，读不到时可以重试；province 见 roomCityOptions */
function RoomCityField({ province, city, backendUrl, onChange, disabled }) {
    const [regions, setRegions] = useState(peekPlaceRegions);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let alive = true;
        setFailed(false);
        loadPlaceRegions(backendUrl).then((list) => { if (alive) setRegions(list); }, () => { if (alive) setFailed(true); });
        return () => { alive = false; };
    }, [backendUrl, attempt]);
    const place = roomCityOptions(regions, { province, city });
    return <div className="fm-room-form__field" role="group" aria-label={t('companion:naming.city')}>
        <span>{t('companion:naming.city')}</span>
        <div className="fm-room-form__pair">
            <SelectInput aria-label={t('companion:naming.province')} value={place.province} disabled={disabled}
                onChange={(event) => onChange(pickRoomProvince(regions, event.target.value))}>
                <option value="">{t('companion:naming.cityNone')}</option>
                {place.provinces.map((name) => <option key={name} value={name}>{name}</option>)}
            </SelectInput>
            <SelectInput aria-label={t('companion:naming.cityName')} value={city || ''} disabled={disabled || !place.province}
                aria-invalid={place.missing || undefined} onChange={(event) => onChange({ province: null, city: event.target.value })}>
                {!city && <option value="" disabled>{t(place.province ? 'companion:naming.cityPick' : 'companion:naming.cityWait')}</option>}
                {place.cities.map((name) => <option key={name} value={name}>{name}</option>)}
            </SelectInput>
        </div>
        {failed && <p className="fm-room-form__hint is-error" role="alert">{t('places:filter.regionLoadFailed')}
            <Button variant="plain" size="sm" onClick={() => setAttempt(attempt + 1)}>{t('companion:room.retry')}</Button></p>}
        <p className={`fm-room-form__hint${place.missing ? ' is-error' : ''}`} aria-live="polite">
            {t(place.missing ? 'companion:naming.cityMissing' : 'companion:naming.cityHint')}</p>
    </div>;
}

/** 谁能看、互动、城市：起名第 2 步和编辑性格共用 */
export function RoomAudienceFields({ visibility, meets, province, city, backendUrl, onChange, disabled }) {
    const self = visibility === 'self';
    return <div className="fm-room-form">
        <p className="fm-room-form__lead">{t(self ? 'companion:naming.publicSelf' : 'companion:naming.publicResidents')}</p>
        <div className="fm-room-form__field">
            <span>{t('companion:naming.audience')}</span>
            <Segmented label={t('companion:naming.audience')} value={visibility} disabled={disabled}
                onChange={(value) => onChange({ visibility: value })}
                options={[['residents', t('companion:naming.audienceResidents')], ['self', t('companion:naming.audienceSelf')]]} />
        </div>
        <label className="fm-room-form__switch">
            <span>{t('companion:naming.meets')}</span>
            <input type="checkbox" role="switch" checked={!self && meets} disabled={disabled || self}
                onChange={(event) => onChange({ meets: event.target.checked })} />
        </label>
        <p className="fm-room-form__hint">{t(self ? 'companion:naming.meetsSelfHint' : 'companion:naming.meetsHint')}</p>
        <RoomCityField province={province} city={city} backendUrl={backendUrl} onChange={onChange} disabled={disabled} />
    </div>;
}

/** 一道题：选项是这个场景的做法，再点一次取消 */
export function RoomQuizQuestion({ item, name, value, onChange, disabled }) {
    return <fieldset className="fm-room-quiz" disabled={disabled}>
        <legend>{t('companion:naming.question', { name, ask: item.ask })}</legend>
        {item.options.map((option) => <button key={option.id} type="button" aria-pressed={value === option.id}
            className={`fm-room-quiz__option${value === option.id ? ' is-selected' : ''}`}
            onClick={() => onChange(value === option.id ? null : option.id)}>{option.text}</button>)}
    </fieldset>;
}

/**
 * 起名（入住）：名字 → 谁能看到 → 前 6 道题（可跳过、可以“以后再答”）。一次提交 POST /api/rooms/me/name。
 * me 是 GET /api/rooms/me；当前角色有预设（me.preset）时题目先按预设选好，只能换成别的选项，后端给没提交的题补预设。
 * 已经填了东西时关面板先确认。panel：覆盖面板的布局和动效（iOS 原生小伙伴页底下打开时全屏、短渐变）。
 */
export default function RoomNameFlow({ open, onClose, me, backendUrl, token, onNamed, panel = null }) {
    const defaultName = me?.default_name || t('companion:defaultName');
    const quiz = (Array.isArray(me?.quiz) ? me.quiz : []).filter((item) => item.n <= MOVE_IN_QUESTIONS);
    const presetAnswers = me?.preset?.answers || {};
    const initialAnswers = Object.fromEntries(quiz.filter(({ situation }) => presetAnswers[situation])
        .map(({ situation }) => [situation, presetAnswers[situation]]));
    const showTip = useTips();
    const [step, setStep] = useState(0);
    const [name, setName] = useState('');
    const [audience, setAudience] = useState({ visibility: 'residents', meets: true, province: null, city: null });
    const [answers, setAnswers] = useState({});
    const [question, setQuestion] = useState(0);
    const [confirmDiscard, setConfirmDiscard] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        if (!open) return;
        setStep(0); setName(''); setAnswers(initialAnswers); setQuestion(0); setConfirmDiscard(false); setError('');
        setAudience({ visibility: 'residents', meets: true, province: null, city: me?.profile?.city || null });
    }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

    const problem = roomNameError(name, defaultName);
    const dirty = !!name.trim() || step > 0 || quiz.some(({ situation }) => answers[situation] !== initialAnswers[situation]);
    const close = () => {
        if (saving) return;
        if (dirty && !confirmDiscard) setConfirmDiscard(true);
        else onClose();
    };

    async function finish() {
        if (saving) return;
        setSaving(true);
        setError('');
        try {
            const result = await nameRoom(backendUrl, token, {
                role: me?.role,
                name: name.trim(), visibility: audience.visibility, meets: audience.visibility === 'self' ? false : audience.meets,
                city: audience.city, answers
            });
            onNamed(result);
        } catch (failure) {
            // 别的设备切了角色：题目是按另一个角色选的，关掉重新读
            if (failure.code === 'room_role_changed') {
                showTip(t('companion:room.roleChanged'));
                onNamed(null);
                return;
            }
            setError(failure.message || t('companion:naming.failed'));
            // 名字没通过内容检查：回到起名那一步，改完名字再往后走（答过的题保留）
            if (failure.code === 'room_name_rejected') setStep(0);
        } finally {
            setSaving(false);
        }
    }

    const item = quiz[question];
    let body;
    let footer;
    if (confirmDiscard) {
        body = <p className="fm-room-form__lead">{t('companion:naming.discardTitle')}</p>;
        footer = <>
            <Button variant="secondary" onClick={() => setConfirmDiscard(false)}>{t('companion:naming.keep')}</Button>
            <Button variant="destructive" onClick={onClose}>{t('companion:naming.discard')}</Button>
        </>;
    } else if (step === 0) {
        body = <div className="fm-room-form">
            <label className="fm-room-form__field">
                <span>{t('companion:naming.stepName')}</span>
                <TextInput value={name} maxLength={40} placeholder={t('companion:naming.namePlaceholder')} autoFocus
                    aria-invalid={!!name.trim() && !!problem || undefined}
                    onChange={(event) => { setName(event.target.value); setError(''); }} />
            </label>
            <p className="fm-room-form__hint">{name.trim() && problem
                ? t(`companion:naming.errors.${problem.key}`, { ...problem.values, name: defaultName })
                : t('companion:naming.nameHint')}</p>
        </div>;
        footer = <Button disabled={!!problem} onClick={() => setStep(1)}>{t('companion:naming.next')}</Button>;
    } else if (step === 1) {
        body = <RoomAudienceFields {...audience} backendUrl={backendUrl} onChange={(patch) => setAudience((current) => ({ ...current, ...patch }))} />;
        footer = <>
            <Button variant="secondary" onClick={() => setStep(0)}>{t('companion:naming.back')}</Button>
            <Button onClick={() => (quiz.length ? setStep(2) : finish())} disabled={saving || !!audience.province}>{t('companion:naming.next')}</Button>
        </>;
    } else {
        const last = question >= quiz.length - 1;
        body = item ? <div className="fm-room-form">
            <p className="fm-room-form__hint">{t('companion:naming.progress', { index: question + 1, total: quiz.length })}</p>
            <RoomQuizQuestion item={item} name={name.trim()} value={answers[item.situation] || null} disabled={saving}
                onChange={(value) => setAnswers((current) => {
                    const next = { ...current };
                    const picked = value || presetAnswers[item.situation];
                    if (picked) next[item.situation] = picked; else delete next[item.situation];
                    return next;
                })} />
            {presetAnswers[item.situation] && <p className="fm-room-form__hint">{t('companion:naming.presetHint', { role: defaultName })}</p>}
        </div> : null;
        footer = <>
            <Button variant="secondary" disabled={saving} onClick={() => (question ? setQuestion(question - 1) : setStep(1))}>
                {t(question ? 'companion:naming.prevQuestion' : 'companion:naming.back')}</Button>
            {!last && !presetAnswers[item?.situation] && <Button variant="secondary" disabled={saving} onClick={() => setQuestion(question + 1)}>{t('companion:naming.skipQuestion')}</Button>}
            {last
                ? <Button disabled={saving} onClick={finish}>{t(saving ? 'companion:naming.saving' : 'companion:naming.finish')}</Button>
                : <Button disabled={saving || !answers[item?.situation]} onClick={() => setQuestion(question + 1)}>{t('companion:naming.next')}</Button>}
        </>;
    }

    const titles = ['stepName', 'stepAudience', 'stepQuiz'];
    return <ResponsivePanel open={open} onClose={close} kind="room-naming" desktop="center" mobile="sheet"
        title={t(`companion:naming.${titles[step]}`)} width="min(520px, calc(100vw - 24px))" bodyStyle={PANEL_BODY}
        headerExtra={step === 2 && !confirmDiscard
            ? <Button variant="plain" disabled={saving} onClick={finish}>{t('companion:naming.later')}</Button> : null}
        footer={<div className="fm-room-form__actions">{footer}</div>} {...panel}>
        {body}
        {error && <p className="fm-room-form__error" role="alert">{error}</p>}
    </ResponsivePanel>;
}
