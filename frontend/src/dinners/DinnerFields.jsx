import React, { useEffect, useId, useRef, useState } from 'react';
import Button from '../components/primitives/Button';
import TextInput from '../components/forms/TextInput';
import { FullScreenMapPicker } from '../map/MapView';
import { materialIcon } from '../platform/iconRegistry.js';
import { t } from '../i18n/index.js';
import { dinnerInputDateTime, formatDinnerDateTime, parseDinnerDateTime } from './dinnerDateTime.js';
import { openExternal } from '../platform/navigation';
import { QQ_GROUP_TOOL_URL } from './qqGroup.js';

export function DinnerPlaceField({ value, onChange, onPickMarkedPlace, label, backendUrl, token, onRequireAuth, onOpenChange, mapPicker: MapPicker = FullScreenMapPicker }) {
    const [open, setOpen] = useState(false);
    useEffect(() => {
        onOpenChange?.(open);
        return () => onOpenChange?.(false);
    }, [open, onOpenChange]);
    return <>
        <div className="dinner-input-row">
            <TextInput value={value} onChange={event => onChange(event.target.value)} placeholder={label} aria-label={label} maxLength={120} />
            <Button className="dinner-field-icon" title={t('dinner:create.pickPlaceTooltip')} aria-label={t('dinner:create.pickPlaceTooltip')} onClick={() => setOpen(true)}>
                <span className="material-symbols-outlined" aria-hidden="true">{materialIcon('place')}</span>
            </Button>
        </div>
        <MapPicker open={open} context="dinner" backendUrl={backendUrl} token={token} isAuthenticated={!!token}
            onRequireAuth={onRequireAuth} onClose={() => setOpen(false)} onPickPlace={place => {
                const name = place?.name || place?.address;
                if (name) onChange(name);
                onPickMarkedPlace?.(place);
                setOpen(false);
            }} />
    </>;
}

export function DinnerDateField({ value, onChange, label }) {
    const inputRef = useRef(null);
    const inputId = useId();
    const [text, setText] = useState(() => formatDinnerDateTime(value));
    useEffect(() => {
        setText(formatDinnerDateTime(value));
        document.getElementById(inputId)?.setCustomValidity('');
    }, [value, inputId]);
    return <div className="dinner-field">
        <label htmlFor={inputId}>{label}</label>
        <div className="dinner-input-row">
            <TextInput id={inputId} value={text} placeholder="yyyy/mm/dd hh:mm:ss" aria-label={label}
                onChange={event => {
                    const raw = event.target.value;
                    const parsed = parseDinnerDateTime(raw);
                    setText(raw);
                    event.target.setCustomValidity(raw && !parsed ? t('dinner:create.invalidTime') : '');
                    if (!raw || parsed) onChange(parsed || '');
                }} />
            <input ref={inputRef} className="dinner-native-date-picker" type="datetime-local" step="1" tabIndex={-1} aria-hidden="true"
                value={dinnerInputDateTime(value)} onChange={event => {
                    document.getElementById(inputId)?.setCustomValidity('');
                    onChange(event.target.value);
                }} />
            <Button className="dinner-field-icon" title={t('dinner:create.pickTimeTooltip')} aria-label={t('dinner:create.pickTimeTooltip')} onClick={() => {
                const input = inputRef.current;
                try { if (typeof input?.showPicker === 'function') { input.showPicker(); return; } } catch { /* 部分 WebView 只支持聚焦。 */ }
                input?.focus();
            }}><span className="material-symbols-outlined" aria-hidden="true">{materialIcon('dateTime')}</span></Button>
        </div>
        {!!text && <div><Button variant="plain" onClick={() => {
            document.getElementById(inputId)?.setCustomValidity('');
            setText(''); onChange('');
        }}>{t('dinner:schedule.clearTime')}</Button></div>}
    </div>;
}

export function DinnerProposalSwitch({ checked, disabled, onChange }) {
    return <label className="dinner-switch dinner-proposal-switch">
        {t('dinner:proposal.accept')}
        <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
    </label>;
}

/** 私密聚餐开关：只在创建时出现（之后只能改为公开） */
export function DinnerPrivateSwitch({ checked, disabled, onChange }) {
    return <div className="dinner-field">
        <label className="dinner-switch">
            {t('dinner:create.privateLabel')}
            <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
        </label>
        <p className="dinner-field-hint">{t('dinner:create.privateHint')}</p>
    </div>;
}

/** QQ 群号与加群链接两栏；链接可以整段粘贴「一键加群」生成的代码，「去生成」打开 QQ 群官网的工具页 */
export function DinnerQqFields({ group, link, onGroupChange, onLinkChange }) {
    return <div className="dinner-form">
        <TextInput value={group} inputMode="numeric" maxLength={12} placeholder={t('dinner:create.qqGroupPlaceholder')}
            aria-label={t('dinner:create.qqGroupPlaceholder')} onChange={event => onGroupChange(event.target.value)} />
        <div className="dinner-field">
            <div className="dinner-input-row">
                <TextInput value={link} maxLength={2000} placeholder={t('dinner:create.qqLinkPlaceholder')}
                    aria-label={t('dinner:create.qqLinkPlaceholder')} onChange={event => onLinkChange(event.target.value)} />
                <Button variant="secondary" onClick={() => void openExternal(QQ_GROUP_TOOL_URL)}>{t('dinner:create.qqLinkTool')}</Button>
            </div>
            <p className="dinner-field-hint">{t('dinner:create.qqLinkHint')}</p>
        </div>
    </div>;
}
