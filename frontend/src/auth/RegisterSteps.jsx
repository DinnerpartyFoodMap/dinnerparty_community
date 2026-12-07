// 移动端注册：全屏，一页一件事（加群 → 名字 → QQ → 手机 → 密码），这一页通过才到下一页。iOS App 用原生页 NativeAuthPlugin.swift，
// 页序、文案和规则相同。状态和请求在 useAuthForm.js。
import React, { useEffect, useRef } from 'react';
import Button from '../components/primitives/Button';
import TextInput from '../components/forms/TextInput';
import PhoneNumberInput from '../components/forms/PhoneNumberInput';
import { USERNAME_MAX_LENGTH } from './nameRules.js';
import { REGISTER_STEPS } from './registerFlow.js';
import { CODE_LENGTH, PASSWORD_MIN_LENGTH } from './services/authSession.js';
import { AgreeTerms, AuthNotice, DirectCodeInput, PasswordField, QQInput } from './components/AuthFields.jsx';
import { QQCommand, QQGroupCard, QQStatus } from './components/QQVerify.jsx';
import { t } from '../i18n/index.js';
import './auth.css';

const TITLES = {
    group: t('auth:steps.group'),
    name: t('auth:steps.name'),
    qq: t('auth:steps.qq'),
    phone: t('auth:steps.phone'),
    password: t('auth:steps.password')
};

function NameStep({ auth }) {
    return (
        <TextInput
            id="register-name"
            {...auth.fieldError('username')}
            aria-label={t('auth:page.field.username')}
            placeholder={t('auth:page.field.username')}
            value={auth.form.username}
            autoComplete="username"
            autoFocus
            enterKeyHint="next"
            // 按码点限 64 字由规则检查；这里只挡住异常长的粘贴
            maxLength={USERNAME_MAX_LENGTH * 2}
            onChange={(event) => auth.change('username', event.target.value)}
        />
    );
}

function QQStep({ auth }) {
    const { challenge } = auth;
    const waiting = challenge && (challenge.status === 'waiting' || challenge.status === 'pending_admin');
    return <>
        <QQInput auth={auth} id="register-qq" aria-label={t('common:label.qq')} autoFocus={!challenge} />
        {auth.groupUnavailable
            ? auth.qqSent && <DirectCodeInput auth={auth} id="register-code" />
            : <>
                {waiting && <QQCommand id="register-command" auth={auth} />}
                <QQStatus id="register-qq-status" status={challenge?.status} />
            </>}
    </>;
}

function PhoneStep({ auth }) {
    const codeRef = useRef(null);
    const { phoneSent } = auth;
    useEffect(() => { if (phoneSent) codeRef.current?.focus(); }, [phoneSent?.phone]); // eslint-disable-line react-hooks/exhaustive-deps
    const enterCode = (event) => {
        const before = auth.form.phoneCode;
        const value = event.target.value;
        auth.change('phoneCode', value);
        const code = value.replace(/\D/g, '').slice(0, CODE_LENGTH);
        // 刚填满 6 位就核对；填错后要改动才会再核对，不会同一个码连扣两次机会
        if (code.length === CODE_LENGTH && code !== before && !auth.busy) auth.submitPhone(code);
    };
    return <>
        <PhoneNumberInput
            id="register-phone"
            countryCode={auth.form.countryCode}
            onCountryCodeChange={(value) => auth.change('countryCode', value)}
            phone={auth.form.phone}
            onPhoneChange={(value) => auth.change('phone', value)}
            placeholder={t('auth:page.phone.label')}
            invalidProps={auth.fieldError('phone')}
        />
        {phoneSent && <div className="fm-auth-field">
            <TextInput
                ref={codeRef}
                id="register-phone-code"
                {...auth.fieldError('phoneCode')}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                aria-label={t('auth:page.phone.codeLabel')}
                placeholder={t('auth:page.phone.codeLabel')}
                value={auth.form.phoneCode}
                readOnly={auth.busy}
                onChange={enterCode}
                style={{ paddingRight: 124 }}
            />
            <span className="fm-auth-field__end">
                <Button variant="plain" size="sm" disabled={auth.busy || auth.phoneCooldown > 0} onClick={auth.sendPhoneCode}>
                    {auth.phoneCooldown > 0 ? t('auth:page.code.resendIn', { seconds: auth.phoneCooldown }) : t('auth:page.code.resend')}
                </Button>
            </span>
        </div>}
    </>;
}

function PasswordStep({ auth }) {
    return <>
        {/* 密码管理器要靠同一张表单里的用户名，才能把新密码存到这个住民名下 */}
        <input type="text" name="username" autoComplete="username" value={auth.form.username} readOnly tabIndex={-1} aria-hidden="true" className="fm-visually-hidden" />
        <PasswordField auth={auth} id="register-password" field="password" label={t('auth:page.field.password')} placeholder={t('auth:steps.passwordPlaceholder', { min: PASSWORD_MIN_LENGTH })} autoFocus />
        <PasswordField auth={auth} id="register-confirm" field="confirmPassword" label={t('auth:page.field.confirmPassword')} placeholder={t('auth:steps.confirmPlaceholder')} toggle={false} />
    </>;
}

const VIEWS = { group: QQGroupCard, name: NameStep, qq: QQStep, phone: PhoneStep, password: PasswordStep };

/** 底部主按钮：总是当前这一页的下一个动作。{ label, run, disabled } */
function primaryAction(auth) {
    const { challenge, pending } = auth;
    switch (auth.step) {
    case 'group':
        return { label: t('auth:steps.joined'), run: auth.enterForm };
    case 'name':
        return { label: pending === 'username' ? t('auth:steps.checking') : t('auth:steps.next'), run: auth.submitName, disabled: !auth.form.username.trim() };
    case 'qq':
        if (auth.qqVerified) return { label: t('auth:steps.next'), run: auth.submitQQ };
        if (auth.groupUnavailable) {
            return auth.qqSent && auth.form.code.length === CODE_LENGTH
                ? { label: t('auth:steps.next'), run: auth.submitQQ }
                : {
                    label: auth.qqCooldown > 0 ? t('auth:page.code.resendIn', { seconds: auth.qqCooldown }) : auth.qqSent ? t('auth:page.code.resend') : t('auth:page.code.send'),
                    run: auth.startQQ, disabled: !auth.form.qq.trim() || auth.qqCooldown > 0
                };
        }
        // 等待期间不放「重新获取」：重新获取会作废刚发出去的那条指令
        if (challenge?.status === 'waiting') return { label: t('auth:qq.copyAndOpen'), run: auth.copyAndOpenGroup };
        if (challenge?.status === 'pending_admin') return { label: t('auth:steps.next'), run: auth.submitQQ, disabled: true };
        return { label: challenge ? t('auth:qq.reissue') : t('auth:qq.get'), run: auth.startQQ, disabled: !auth.form.qq.trim() };
    case 'phone':
        return auth.phoneSent
            ? { label: t('auth:steps.next'), run: () => auth.submitPhone(), disabled: auth.form.phoneCode.length !== CODE_LENGTH }
            : {
                label: auth.phoneCooldown > 0 ? t('auth:page.code.resendIn', { seconds: auth.phoneCooldown }) : t('auth:page.code.send'),
                run: auth.sendPhoneCode, disabled: !auth.form.phone.trim() || auth.phoneCooldown > 0
            };
    default:
        return {
            label: pending === 'submit' ? t('auth:page.register.submitting') : t('auth:page.register.submit'),
            run: auth.submitRegister, disabled: !auth.form.password || !auth.form.confirmPassword
        };
    }
}

export default function RegisterSteps({ auth }) {
    const index = REGISTER_STEPS.indexOf(auth.step);
    const Step = VIEWS[auth.step];
    const primary = primaryAction(auth);
    const submit = (event) => {
        event.preventDefault();
        if (!auth.busy && !primary.disabled) void primary.run();
    };
    return (
        <form className="fm-register__page" onSubmit={submit} noValidate>
            <button type="button" className="fm-register__nav fm-pressable" disabled={auth.pending === 'submit'} onClick={auth.back}
                aria-label={index === 0 ? t('common:action.close') : t('common:action.back')}>
                <span className="material-symbols-outlined" aria-hidden="true">{index === 0 ? 'close' : 'arrow_back'}</span>
            </button>
            <div className="fm-register__progress" role="progressbar" aria-label={t('auth:steps.progress')} aria-valuemin={1} aria-valuemax={REGISTER_STEPS.length} aria-valuenow={index + 1}>
                <span style={{ width: `${((index + 1) / REGISTER_STEPS.length) * 100}%` }} />
            </div>
            <div className="fm-register__body">
                <h1 id="register-title">{TITLES[auth.step]}</h1>
                <div key={auth.step} className="fm-register__fields" data-enter="">
                    <Step auth={auth} />
                    {auth.step !== 'group' && <AuthNotice auth={auth} />}
                </div>
            </div>
            <div className="fm-register__footer">
                {auth.step === 'group' && <><AgreeTerms auth={auth} /><AuthNotice auth={auth} /></>}
                <Button type="submit" size="lg" full disabled={auth.busy || primary.disabled}>{primary.label}</Button>
            </div>
        </form>
    );
}
