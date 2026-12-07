// 登录面板与移动端分步注册共用的输入框、提示和协议勾选。auth 是 useAuthForm 的返回值。
import React from 'react';
import Button from '../../components/primitives/Button';
import IconButton from '../../components/primitives/IconButton';
import TextInput from '../../components/forms/TextInput';
import { t, tx } from '../../i18n/index.js';
import { PASSWORD_MAX_LENGTH, QQ_MAX_LENGTH } from '../services/authSession.js';
import { LegalLink } from './LegalLinks.jsx';
import '../auth.css';

/** 密码框，右侧可以切换显示。注册和找回密码的两个框一起切换 */
export function PasswordField({ auth, id, field, label, placeholder, autoFocus, toggle = true }) {
    return (
        <div className="fm-auth-field">
            <TextInput
                id={id}
                {...auth.fieldError(field)}
                type={auth.showPassword ? 'text' : 'password'}
                aria-label={label}
                placeholder={placeholder}
                value={auth.form[field]}
                autoComplete="new-password"
                autoCapitalize="none"
                maxLength={PASSWORD_MAX_LENGTH}
                autoFocus={autoFocus}
                onChange={(event) => auth.change(field, event.target.value)}
                style={toggle ? { paddingRight: 48 } : undefined}
            />
            {toggle && <span className="fm-auth-field__end">
                <IconButton
                    icon={auth.showPassword ? 'visibility_off' : 'visibility'}
                    label={auth.showPassword ? t('auth:page.field.hidePassword') : t('auth:page.field.showPassword')}
                    // 不抢输入框的焦点，键盘不收起
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={auth.toggleShowPassword}
                    style={{ background: 'transparent', boxShadow: 'none' }}
                />
            </span>}
        </div>
    );
}

export function QQInput({ auth, id, ...rest }) {
    return (
        <TextInput
            id={id}
            {...auth.fieldError('qq')}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            placeholder={t('auth:page.field.qqPlaceholder')}
            value={auth.form.qq}
            maxLength={QQ_MAX_LENGTH}
            onChange={(event) => auth.change('qq', event.target.value)}
            {...rest}
        />
    );
}

/** 机器人私信的验证码：只在群内验证用不了时出现 */
export function DirectCodeInput({ auth, id, style }) {
    return (
        <TextInput
            id={id}
            {...auth.fieldError('code')}
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            aria-label={t('auth:page.field.verificationCode')}
            placeholder={t('auth:page.field.verificationCodePlaceholder')}
            value={auth.form.code}
            onChange={(event) => auth.change('code', event.target.value)}
            style={style}
        />
    );
}

export function AgreeTerms({ auth }) {
    return (
        <label className="fm-auth-agree">
            <input type="checkbox" checked={auth.agreed} {...auth.fieldError('terms')} onChange={(event) => auth.setAgreed(event.target.checked)} />
            <span>{tx('auth:page.register.agreeTerms', { terms: <LegalLink page="terms" />, privacy: <LegalLink page="privacy" /> })}</span>
        </label>
    );
}

/** 出错、成功和连接较慢的提示 */
export function AuthNotice({ auth }) {
    return <>
        {auth.notice.text && <p id="auth-notice" className="fm-auth-notice" data-tone={auth.notice.tone} role="status" aria-live="polite">{auth.notice.text}</p>}
        {auth.slow && <div className="fm-auth-slow" role="status" aria-live="polite">
            <span>{t('auth:page.slowConnection')}</span>
            <Button variant="secondary" size="sm" onClick={auth.cancelRequest}>{t('auth:page.cancelRequest')}</Button>
        </div>}
    </>;
}
