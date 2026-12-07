// 登录面板：登录、找回密码，以及宽屏的注册表单（窄屏注册是全屏的 RegisterSteps.jsx）。状态和请求在 useAuthForm.js。
import React from "react";
import TextInput from "../components/forms/TextInput";
import Segmented from "../components/forms/Segmented";
import PhoneNumberInput from "../components/forms/PhoneNumberInput";
import { PanelHeader } from "../components/overlay/ResponsivePanel";
import ScrollableView from "../components/layout/ScrollableView";
import Button from "../components/primitives/Button";
import { useLayoutPolicy } from "../motion/MotionProvider.jsx";
import { t, tx } from "../i18n/index.js";
import { USERNAME_MAX_LENGTH } from "./nameRules.js";
import { PASSWORD_MAX_LENGTH } from "./services/authSession.js";
import LegalLinks from "./components/LegalLinks.jsx";
import { AgreeTerms, AuthNotice, DirectCodeInput, PasswordField, QQInput } from "./components/AuthFields.jsx";
import { QQCommand, QQGroupCard, QQStatus } from "./components/QQVerify.jsx";

function Field({ id, label, children }) {
    return <div><label htmlFor={id} className="fm-auth-label">{label}</label>{children}</div>;
}

// QQ 号 + 验证按钮，下面是要发的指令和是否完成验证；群内验证用不了时改为机器人私信的验证码
function QQFields({ auth, idPrefix }) {
    const { challenge } = auth;
    const layout = useLayoutPolicy();
    const waiting = challenge && (challenge.status === "waiting" || challenge.status === "pending_admin");
    const sendLabel = auth.pending === "qq"
        ? t("auth:page.code.sending")
        : !auth.groupUnavailable
            ? (challenge ? t("auth:qq.reissue") : t("auth:qq.action"))
            : auth.qqCooldown > 0
                ? t("auth:page.code.resendIn", { seconds: auth.qqCooldown })
                : auth.qqSent ? t("auth:page.code.resend") : t("auth:page.code.send");
    return <>
        <Field id={`${idPrefix}-qq`} label={t("common:label.qq")}>
            <div className="fm-auth-page__row">
                <QQInput auth={auth} id={`${idPrefix}-qq`} />
                {!auth.qqVerified && <Button variant="secondary" onClick={auth.startQQ} disabled={auth.busy || auth.qqCooldown > 0}>{sendLabel}</Button>}
            </div>
        </Field>
        {auth.groupUnavailable ? (
            <Field id={`${idPrefix}-code`} label={t("auth:page.field.verificationCode")}>
                <DirectCodeInput auth={auth} id={`${idPrefix}-code`} />
                {auth.qqSent && <p className="fm-auth-hint">{t("auth:page.code.sent", auth.qqSent)}</p>}
            </Field>
        ) : <>
            {waiting && <QQCommand id={`${idPrefix}-command`} auth={auth}>
                {challenge.purpose === "reset_password" && <span className="fm-auth-hint">{t("auth:qq.resetWarning")}</span>}
                {layout.sheet
                    ? <Button variant="secondary" full onClick={auth.copyAndOpenGroup}>{t("auth:qq.copyAndOpen")}</Button>
                    : <Button variant="secondary" size="sm" onClick={auth.copyCommand} style={{ alignSelf: "flex-start" }}>{t("auth:qq.copy")}</Button>}
            </QQCommand>}
            <QQStatus id={`${idPrefix}-qq-status`} status={challenge?.status} />
        </>}
    </>;
}

function PhoneFields({ auth }) {
    return <>
        <Field id="auth-register-phone" label={t("auth:page.phone.label")}>
            <PhoneNumberInput
                id="auth-register-phone"
                countryCode={auth.form.countryCode}
                onCountryCodeChange={(value) => auth.change("countryCode", value)}
                phone={auth.form.phone}
                onPhoneChange={(value) => auth.change("phone", value)}
                placeholder={t("auth:page.phone.placeholder")}
                invalidProps={auth.fieldError("phone")}
            />
            <p className="fm-auth-hint">{t("auth:page.phone.privacy")}</p>
        </Field>
        <Field id="auth-register-phone-code" label={t("auth:page.phone.codeLabel")}>
            <div className="fm-auth-page__row">
                <TextInput
                    id="auth-register-phone-code"
                    {...auth.fieldError("phoneCode")}
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder={t("auth:page.phone.codePlaceholder")}
                    value={auth.form.phoneCode}
                    onChange={(event) => auth.change("phoneCode", event.target.value)}
                />
                <Button variant="secondary" onClick={auth.sendPhoneCode} disabled={auth.busy || auth.phoneCooldown > 0}>
                    {auth.pending === "phoneCode"
                        ? t("auth:page.code.sending")
                        : auth.phoneCooldown > 0
                            ? t("auth:page.code.resendIn", { seconds: auth.phoneCooldown })
                            : auth.phoneSent ? t("auth:page.code.resend") : t("auth:page.code.send")}
                </Button>
            </div>
            {auth.phoneSent && <p className="fm-auth-hint">{t("auth:page.phone.sent", { phone: auth.phoneSent.masked, minutes: auth.phoneSent.minutes })}</p>}
        </Field>
    </>;
}

function PasswordFields({ auth, idPrefix, label }) {
    return <>
        <Field id={`${idPrefix}-password`} label={label}>
            <PasswordField auth={auth} id={`${idPrefix}-password`} field="password" placeholder={t("auth:page.field.newPasswordPlaceholder")} />
        </Field>
        <Field id={`${idPrefix}-confirm-password`} label={t("auth:page.field.confirmPassword")}>
            <PasswordField auth={auth} id={`${idPrefix}-confirm-password`} field="confirmPassword" placeholder={t("auth:page.field.confirmPasswordPlaceholder")} />
        </Field>
    </>;
}

function LoginForm({ auth }) {
    return <>
        <Field id="auth-username" label={t("auth:page.field.username")}>
            <TextInput
                id="auth-username"
                {...auth.fieldError("username")}
                placeholder={t("auth:page.field.usernamePlaceholder")}
                value={auth.form.username}
                autoComplete="username"
                maxLength={USERNAME_MAX_LENGTH}
                onChange={(event) => auth.change("username", event.target.value)}
            />
        </Field>
        <Field id="auth-password-login" label={t("auth:page.field.password")}>
            <TextInput
                id="auth-password-login"
                {...auth.fieldError("password")}
                type="password"
                placeholder={t("auth:page.field.passwordPlaceholder")}
                value={auth.form.password}
                autoComplete="current-password"
                maxLength={PASSWORD_MAX_LENGTH}
                onChange={(event) => auth.change("password", event.target.value)}
            />
        </Field>
        <Button variant="plain" disabled={auth.busy} onClick={() => auth.switchMode("reset")} style={{ alignSelf: "flex-end" }}>{t("auth:page.reset.entry")}</Button>
    </>;
}

function RegisterForm({ auth }) {
    return <>
        <Field id="auth-username-register" label={t("auth:page.field.username")}>
            <TextInput
                id="auth-username-register"
                aria-describedby="auth-username-register-hint"
                {...auth.fieldError("username")}
                placeholder={t("auth:page.field.usernamePlaceholder")}
                value={auth.form.username}
                autoComplete="username"
                onChange={(event) => auth.change("username", event.target.value)}
            />
            <p id="auth-username-register-hint" className="fm-auth-hint">{t("auth:username.hint", { max: USERNAME_MAX_LENGTH })}</p>
        </Field>
        <PasswordFields auth={auth} idPrefix="auth-register" label={t("auth:page.field.password")} />
        <QQFields auth={auth} idPrefix="auth-register" />
        <PhoneFields auth={auth} />
    </>;
}

function ResetForm({ auth }) {
    return <>
        <QQFields auth={auth} idPrefix="auth-reset" />
        <PasswordFields auth={auth} idPrefix="auth-reset" label={t("auth:page.field.newPassword")} />
        <Button variant="plain" disabled={auth.busy} onClick={() => auth.switchMode("login")} style={{ alignSelf: "center" }}>{t("auth:page.reset.back")}</Button>
    </>;
}

// 底部主按钮：当前模式的提交。注册先看加群，再填表单
function primaryAction(auth, joining) {
    if (joining) return { label: t("auth:page.register.joinedGroup"), run: auth.openForm };
    const submitting = auth.pending === "submit";
    switch (auth.mode) {
    case "register": return { label: submitting ? t("auth:page.register.submitting") : t("auth:page.register.submit"), run: auth.submitRegister };
    case "reset": return { label: submitting ? t("auth:page.reset.submitting") : t("auth:page.reset.submit"), run: auth.submitReset };
    default: return { label: auth.pending === "login" ? t("auth:page.login.submitting") : t("auth:page.login.submit"), run: auth.submitLogin };
    }
}

export default function AuthPage({ auth }) {
    const { mode } = auth;
    const joining = mode === "register" && auth.step === "group";
    const modeText = mode === "login" ? t("auth:page.login.mode") : mode === "register" ? t("auth:page.register.mode") : t("auth:page.reset.mode");
    const modeHint = mode === "login"
        ? t("auth:page.login.hint")
        : mode === "reset" ? t("auth:page.reset.hint") : joining ? t("auth:page.register.qrHint") : t("auth:page.register.hint");
    const primary = primaryAction(auth, joining);
    const submit = (event) => {
        event.preventDefault();
        if (!auth.busy) void primary.run();
    };

    return (
        <div className="fm-auth-page" role="group" aria-labelledby="auth-modal-title">
            <PanelHeader title={t("auth:page.title")} titleId="auth-modal-title" onClose={auth.close}
                closeLabel={auth.busy ? t("auth:page.cancelAndClose") : t("common:action.close")} />
            <form className="fm-auth-page__form" onSubmit={submit}>
                <ScrollableView className="fm-auth-page__body" data-sheet-scroll="">
                    <Segmented className="fm-auth-tabs" size="sm" label={t("auth:page.title")} disabled={auth.busy}
                        value={mode === "register" ? "register" : "login"} onChange={auth.switchMode}
                        options={[["login", t("auth:page.tab.login")], ["register", t("auth:page.tab.register")]]} />
                    <p className="fm-auth-page__mode">
                        {t("auth:page.currentModePrefix")}<strong>{modeText}</strong>{tx("auth:page.currentModeHint", { modeHint })}
                    </p>
                    {joining ? <QQGroupCard auth={auth} />
                        : mode === "login" ? <LoginForm auth={auth} />
                            : mode === "reset" ? <ResetForm auth={auth} /> : <RegisterForm auth={auth} />}
                    <p className="fm-auth-page__legal"><LegalLinks /></p>
                </ScrollableView>
                <div className="fm-auth-page__footer">
                    {mode === "register" && !joining && <AgreeTerms auth={auth} />}
                    <AuthNotice auth={auth} />
                    <Button type="submit" size="lg" full disabled={auth.busy}>{primary.label}</Button>
                </div>
            </form>
        </div>
    );
}
