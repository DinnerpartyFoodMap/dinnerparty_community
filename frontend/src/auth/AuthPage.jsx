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

const LABEL = { display: "block", marginBottom: 6, fontSize: 13, color: "var(--color-text-secondary)" };
const HINT = { margin: "6px 2px 0", fontSize: 12, color: "var(--color-text-secondary)", lineHeight: 1.5 };
const SIDE_BUTTON = { flexShrink: 0, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" };
const FORM = { display: "flex", flexDirection: "column", gap: 10 };

function Field({ id, label, children }) {
    return <div><label htmlFor={id} style={LABEL}>{label}</label>{children}</div>;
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
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <QQInput auth={auth} id={`${idPrefix}-qq`} style={{ flex: 1, minWidth: 0 }} />
                {!auth.qqVerified && <Button onClick={auth.startQQ} disabled={auth.busy || auth.qqCooldown > 0} style={SIDE_BUTTON}>{sendLabel}</Button>}
            </div>
        </Field>
        {auth.groupUnavailable ? (
            <Field id={`${idPrefix}-code`} label={t("auth:page.field.verificationCode")}>
                <DirectCodeInput auth={auth} id={`${idPrefix}-code`} style={{ width: "100%" }} />
                {auth.qqSent && <p style={HINT}>{t("auth:page.code.sent", auth.qqSent)}</p>}
            </Field>
        ) : <>
            {waiting && <QQCommand id={`${idPrefix}-command`} auth={auth}>
                {challenge.purpose === "reset_password" && <span style={{ fontSize: 13, color: "var(--color-text-secondary)" }}>{t("auth:qq.resetWarning")}</span>}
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
            <p style={HINT}>{t("auth:page.phone.privacy")}</p>
        </Field>
        <Field id="auth-register-phone-code" label={t("auth:page.phone.codeLabel")}>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <TextInput
                    id="auth-register-phone-code"
                    {...auth.fieldError("phoneCode")}
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder={t("auth:page.phone.codePlaceholder")}
                    value={auth.form.phoneCode}
                    onChange={(event) => auth.change("phoneCode", event.target.value)}
                    style={{ flex: 1, minWidth: 0 }}
                />
                <Button onClick={auth.sendPhoneCode} disabled={auth.busy || auth.phoneCooldown > 0} style={SIDE_BUTTON}>
                    {auth.pending === "phoneCode"
                        ? t("auth:page.code.sending")
                        : auth.phoneCooldown > 0
                            ? t("auth:page.code.resendIn", { seconds: auth.phoneCooldown })
                            : auth.phoneSent ? t("auth:page.code.resend") : t("auth:page.code.send")}
                </Button>
            </div>
            {auth.phoneSent && <p style={HINT}>{t("auth:page.phone.sent", { phone: auth.phoneSent.masked, minutes: auth.phoneSent.minutes })}</p>}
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
                style={{ width: "100%" }}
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
                style={{ width: "100%" }}
            />
        </Field>
        <Button variant="plain" size="sm" disabled={auth.busy} onClick={() => auth.switchMode("reset")} style={{ alignSelf: "flex-end" }}>{t("auth:page.reset.entry")}</Button>
        <Button type="submit" full disabled={auth.busy}>{auth.pending === "login" ? t("auth:page.login.submitting") : t("auth:page.login.submit")}</Button>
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
                style={{ width: "100%" }}
            />
            <p id="auth-username-register-hint" style={HINT}>{t("auth:username.hint", { max: USERNAME_MAX_LENGTH })}</p>
        </Field>
        <PasswordFields auth={auth} idPrefix="auth-register" label={t("auth:page.field.password")} />
        <QQFields auth={auth} idPrefix="auth-register" />
        <PhoneFields auth={auth} />
        <AgreeTerms auth={auth} />
        <Button type="submit" full disabled={auth.busy}>{auth.pending === "submit" ? t("auth:page.register.submitting") : t("auth:page.register.submit")}</Button>
    </>;
}

function ResetForm({ auth }) {
    return <>
        <QQFields auth={auth} idPrefix="auth-reset" />
        <PasswordFields auth={auth} idPrefix="auth-reset" label={t("auth:page.field.newPassword")} />
        <Button type="submit" full disabled={auth.busy}>{auth.pending === "submit" ? t("auth:page.reset.submitting") : t("auth:page.reset.submit")}</Button>
        <Button variant="plain" size="sm" disabled={auth.busy} onClick={() => auth.switchMode("login")} style={{ alignSelf: "center" }}>{t("auth:page.reset.back")}</Button>
    </>;
}

export default function AuthPage({ auth }) {
    const { mode } = auth;
    const joining = mode === "register" && auth.step === "group";
    const modeText = mode === "login" ? t("auth:page.login.mode") : mode === "register" ? t("auth:page.register.mode") : t("auth:page.reset.mode");
    const modeHint = mode === "login"
        ? t("auth:page.login.hint")
        : mode === "reset" ? t("auth:page.reset.hint") : joining ? t("auth:page.register.qrHint") : t("auth:page.register.hint");
    const submit = (event) => {
        event.preventDefault();
        if (auth.busy) return;
        void (mode === "login" ? auth.submitLogin() : mode === "reset" ? auth.submitReset() : auth.submitRegister());
    };

    return (
        <ScrollableView
            className="fm-auth-page"
            aria-labelledby="auth-modal-title"
            data-sheet-scroll=""
            style={{
                width: "100%", boxSizing: "border-box", maxHeight: "100%", overflowY: "auto", overscrollBehavior: "contain",
                background: "var(--color-bg-surface)", padding: 18
            }}
        >
            <PanelHeader title={t("auth:page.title")} titleId="auth-modal-title" onClose={auth.close}
                closeLabel={auth.busy ? t("auth:page.cancelAndClose") : t("common:action.close")}
                style={{ padding: 0, border: 0, margin: "0 0 12px" }} />
            <div style={{ marginBottom: 8 }}>
                <Segmented className="fm-auth-tabs" size="sm" label={t("auth:page.title")} disabled={auth.busy}
                    value={mode === "register" ? "register" : "login"} onChange={auth.switchMode}
                    options={[["login", t("auth:page.tab.login")], ["register", t("auth:page.tab.register")]]} />
            </div>
            <p style={{ margin: "0 0 12px", fontSize: 13, color: "var(--color-text-secondary)" }}>
                {t("auth:page.currentModePrefix")}<strong style={{ color: "var(--color-text-primary)" }}>{modeText}</strong>{tx("auth:page.currentModeHint", { modeHint })}
            </p>

            {joining ? (
                <div style={FORM}>
                    <QQGroupCard auth={auth} />
                    <Button full onClick={auth.openForm}>{t("auth:page.register.joinedGroup")}</Button>
                </div>
            ) : (
                <form onSubmit={submit} style={FORM}>
                    {mode === "login" ? <LoginForm auth={auth} /> : mode === "reset" ? <ResetForm auth={auth} /> : <RegisterForm auth={auth} />}
                </form>
            )}

            <div style={{ ...FORM, marginTop: 12 }}>
                <AuthNotice auth={auth} />
                <p style={{ margin: 0, fontSize: 13, textAlign: "center" }}>
                    <LegalLinks linkStyle={{ color: "var(--color-text-secondary)" }} />
                </p>
            </div>
        </ScrollableView>
    );
}
