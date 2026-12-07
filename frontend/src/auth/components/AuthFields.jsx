// 登录面板与移动端分步注册共用的输入框、提示和协议勾选。auth 是 useAuthForm 的返回值。
import React, { useEffect, useRef, useState } from 'react';
import Button from '../../components/primitives/Button';
import IconButton from '../../components/primitives/IconButton';
import TextInput from '../../components/forms/TextInput';
import { useMotionFlags } from '../../motion/MotionProvider.jsx';
import { t, tx } from '../../i18n/index.js';
import { PASSWORD_MAX_LENGTH, QQ_MAX_LENGTH } from '../services/authSession.js';
import { LegalLink } from './LegalLinks.jsx';
import '../auth.css';

const isTermsNotice = (notice) => notice.fields.includes('terms');

const RELEASE_EVENTS = ['onPointerUp', 'onPointerCancel', 'onLostPointerCapture', 'onKeyUp', 'onBlur'];

/** 密码框。右侧按钮按住时显示这一个框的内容，松开变回圆点 */
export function PasswordField({ auth, id, field, label, placeholder, autoFocus }) {
    const [shown, setShown] = useState(false);
    const hide = () => setShown(false);
    const press = {
        // 不抢输入框的焦点，键盘不收起；捕获指针，手指滑出按钮再松开也收得到
        onPointerDown: (event) => {
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            setShown(true);
        },
        onKeyDown: (event) => {
            if (event.key !== ' ' && event.key !== 'Enter') return;
            event.preventDefault();
            setShown(true);
        },
        onContextMenu: (event) => event.preventDefault(),
        ...Object.fromEntries(RELEASE_EVENTS.map((name) => [name, hide]))
    };
    return (
        <div className="fm-auth-field">
            <TextInput
                id={id}
                {...auth.fieldError(field)}
                type={shown ? 'text' : 'password'}
                aria-label={label}
                placeholder={placeholder}
                value={auth.form[field]}
                autoComplete="new-password"
                autoCapitalize="none"
                maxLength={PASSWORD_MAX_LENGTH}
                autoFocus={autoFocus}
                onChange={(event) => auth.change(field, event.target.value)}
                style={{ paddingRight: 48 }}
            />
            <IconButton icon="visibility" label={t('auth:page.field.showPassword')} aria-pressed={shown} className="fm-auth-reveal" {...press} />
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

// 阻尼振动：500ms 里来回三次，幅度从 12px 衰减到 0。iOS 的 AuthShake 用同一个公式
const SHAKE = Array.from({ length: 31 }, (_, index) => {
    const time = index / 30;
    return { transform: `translateX(${(12 * Math.exp(-4 * time) * Math.sin(6 * Math.PI * time)).toFixed(2)}px)` };
});

/** 协议勾选。没勾就往下走时，原因显示在上一行，勾选这一行左右抖一下 */
export function AgreeTerms({ auth }) {
    const row = useRef(null);
    const { reduced } = useMotionFlags();
    const { notice } = auth;
    const missing = isTermsNotice(notice);
    // 每次提示都是新的 notice 对象，连续点几次就抖几次
    useEffect(() => {
        if (missing && !reduced) row.current.animate(SHAKE, { duration: 500 });
    }, [notice]); // eslint-disable-line react-hooks/exhaustive-deps
    return (
        <div className="fm-auth-terms">
            {missing && <p id="auth-notice" className="fm-auth-notice" role="alert">{notice.text}</p>}
            <label ref={row} className="fm-auth-agree">
                <input type="checkbox" checked={auth.agreed} {...auth.fieldError('terms')} onChange={(event) => auth.setAgreed(event.target.checked)} />
                <span>{tx('auth:page.register.agreeTerms', { terms: <LegalLink page="terms" />, privacy: <LegalLink page="privacy" /> })}</span>
            </label>
        </div>
    );
}

/** 出错、成功和连接较慢的提示。没勾协议的提示在 AgreeTerms 里 */
export function AuthNotice({ auth }) {
    return <>
        {auth.notice.text && !isTermsNotice(auth.notice) && <p id="auth-notice" className="fm-auth-notice" data-tone={auth.notice.tone} role="status" aria-live="polite">{auth.notice.text}</p>}
        {auth.slow && <div className="fm-auth-slow" role="status" aria-live="polite">
            <span>{t('auth:page.slowConnection')}</span>
            <Button variant="secondary" size="sm" onClick={auth.cancelRequest}>{t('auth:page.cancelRequest')}</Button>
        </div>}
    </>;
}
