// iOS App 的登录、注册、找回密码：界面是 SwiftUI（NativeAuthPlugin.swift），请求、验证状态和草稿仍由 authSession.js 负责。
import { useEffect, useRef, useState } from 'react';
import { useTips } from '../components/feedback/Tips';
import { useOverlayEntry } from '../components/overlay/MotionSurface';
import { PHONE_REGIONS, DEFAULT_COUNTRY_CODE } from '../components/forms/phoneRegions.js';
import { phoneRegionLabel } from '../components/forms/PhoneNumberInput';
import { getPlatform, isPluginAvailable } from '../platform/env';
import { createNativeAuthSession } from '../platform/nativeAuth';
import { nativeThemeColors } from '../theme/theme';
import useDarkMode from '../theme/useDarkMode';
import qrLight from '../img/qq-group-light.webp';
import qrDark from '../img/qq-group-dark.webp';
import { t } from '../i18n/index.js';
import { USERNAME_MAX_LENGTH } from './nameRules.js';
import { LEGAL_PAGE_IDS, legalPageTitle, legalPageUrl } from './legalPages';
import { currentQQGroup, loadQQGroup, usesBuiltInQR } from './qqCommunityGroup.js';
import { reportAuthStage } from './services/authDiagnostics.js';
import { CODE_LENGTH, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, QQ_MAX_LENGTH, createAuthSession } from './services/authSession.js';

/** 当前安装包能否用原生登录页（iOS App 且包含插件） */
export function supportsNativeAuth() {
    return getPlatform() === 'ios' && isPluginAvailable('NativeAuth');
}

async function imageBase64(url) {
    try {
        const blob = await (await fetch(url)).blob();
        const bytes = new Uint8Array(await blob.arrayBuffer());
        return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
    } catch (e) {
        return ''; // 读不到时原生页不显示二维码，一键加群和群号还在
    }
}

// 原生页的全部文案都由网页下发（走 i18n）；{{seconds}}、{{group}}、{{number}} 由原生替换
function buildLabels() {
    return {
        close: t('common:action.close'),
        back: t('common:action.back'),
        loginTitle: t('auth:page.title'),
        username: t('auth:page.field.username'),
        password: t('auth:page.field.password'),
        showPassword: t('auth:page.field.showPassword'),
        hidePassword: t('auth:page.field.hidePassword'),
        login: t('auth:page.login.submit'),
        forgot: t('auth:page.reset.entry'),
        registerEntry: t('auth:page.register.mode'),
        stepGroup: t('auth:steps.group'),
        stepName: t('auth:steps.name'),
        stepQQ: t('auth:steps.qq'),
        stepPhone: t('auth:steps.phone'),
        stepPassword: t('auth:steps.password'),
        progress: t('auth:steps.progress'),
        joined: t('auth:steps.joined'),
        next: t('auth:steps.next'),
        passwordPlaceholder: t('auth:steps.passwordPlaceholder', { min: PASSWORD_MIN_LENGTH }),
        confirmPlaceholder: t('auth:steps.confirmPlaceholder'),
        confirmPassword: t('auth:page.field.confirmPassword'),
        register: t('auth:page.register.submit'),
        agree: t('auth:page.register.agreeTerms', { terms: '{{terms}}', privacy: '{{privacy}}' }),
        agreeRequired: t('auth:page.register.agreeRequired'),
        groupNumber: t('auth:group.number', { number: '{{number}}' }),
        groupCopy: t('auth:group.copy'),
        groupCopied: t('auth:group.copied'),
        groupQR: t('auth:group.qrAlt'),
        groupJoin: t('auth:group.join'),
        qq: t('common:label.qq'),
        qqGet: t('auth:qq.get'),
        qqReissue: t('auth:qq.reissue'),
        qqSendIn: t('auth:qq.sendIn', { group: '{{group}}' }),
        qqCopyAndOpen: t('auth:qq.copyAndOpen'),
        qqResetWarning: t('auth:qq.resetWarning'),
        qqStatusNone: t('auth:qq.status.none'),
        qqStatusWaiting: t('auth:qq.status.waiting'),
        qqStatusPending: t('auth:qq.status.pending_admin'),
        qqStatusVerified: t('auth:qq.status.verified'),
        qqStatusRejected: t('auth:qq.status.rejected'),
        qqStatusExpired: t('auth:qq.status.expired'),
        qqStatusEnded: t('auth:qq.status.ended'),
        directCode: t('auth:page.field.verificationCode'),
        codeSend: t('auth:page.code.send'),
        codeResend: t('auth:page.code.resend'),
        codeResendIn: t('auth:page.code.resendIn', { seconds: '{{seconds}}' }),
        phone: t('auth:page.phone.label'),
        phoneCode: t('auth:page.phone.codeLabel'),
        region: t('common:phoneRegion.label'),
        regionOther: t('common:phoneRegion.other'),
        regionCode: t('common:phoneRegion.codeLabel'),
        resetTitle: t('auth:page.reset.mode'),
        newPassword: t('auth:page.field.newPassword'),
        reset: t('auth:page.reset.submit'),
        slow: t('auth:page.slowConnection'),
        cancelRequest: t('auth:page.cancelRequest'),
        timeout: t('auth:page.error.timeout')
    };
}

const challengeState = (challenge) => challenge && {
    qq: challenge.qq, status: challenge.status, command: challenge.command, groupLabel: challenge.groupLabel
};

/** open 期间在 iOS 上呈现原生登录页。打不开或异常结束时返回 false，调用方改用网页面板；下次打开重新尝试原生。 */
export default function useNativeAuth({ open, backendUrl, onLoginSuccess, onClose }) {
    const supported = supportsNativeAuth();
    const dark = useDarkMode();
    const showTip = useTips();
    const [failed, setFailed] = useState(false);
    const nativeRef = useRef(null);
    const latest = useRef({});
    latest.current = { onLoginSuccess, onClose, dark, showTip };
    const active = supported && !failed && open;
    // 打开期间收起地图原生控件：地点卡片也是系统面板，不让位登录页就弹不出来
    useOverlayEntry(active ? { kind: 'native-auth', label: t('auth:page.title'), modal: false, closeOnEscape: false, consumeBack: false } : null);

    useEffect(() => {
        if (!open) setFailed(false);
    }, [open]);

    useEffect(() => {
        if (active) nativeRef.current?.update({ dark });
    }, [active, dark]);

    useEffect(() => {
        if (!active) return undefined;
        let cancelled = false;
        let signedIn = false;
        let native = null;
        let state = {};
        const auth = createAuthSession({
            backendUrl,
            onChange: ({ challenge, groupUnavailable, slow }) => {
                state = { challenge: challengeState(challenge) || {}, groupUnavailable, slow };
                native?.update(state);
            }
        });
        const draft = auth.restoreDraft();
        const stop = () => {
            nativeRef.current = null;
            auth.dispose();
            return native?.stop({ animated: signedIn });
        };

        const succeed = (result, tip) => {
            signedIn = true;
            reportAuthStage(backendUrl, result.requestId, 'success_callback_started');
            latest.current.onLoginSuccess?.(result.user, result.token, result.requestId);
            if (tip) latest.current.showTip(tip);
        };
        const handleRequest = async (type, values) => {
            const result = await auth[type](values);
            if (cancelled || !result.ok || !['login', 'register', 'resetPassword'].includes(type)) return result;
            if (!result.user || !result.token) return { ok: false, message: t('auth:page.login.noUserInfo'), fields: [] };
            if (type === 'login') succeed(result);
            else if (type === 'resetPassword') succeed(result, t('auth:page.reset.success'));
            else succeed(result, result.savedAs ? t('auth:page.register.successSavedAs', { name: result.savedAs }) : t('auth:page.register.success'));
            return result;
        };

        (async () => {
            const [{ registerPlugin }, light, night] = await Promise.all([import('@capacitor/core'), imageBase64(qrLight), imageBase64(qrDark)]);
            if (cancelled) return;
            // 二维码：后端给的是图片地址，由原生直接加载；内置的给 base64
            const groupState = (group) => {
                const builtIn = usesBuiltInQR(group);
                return {
                    name: group.name, number: group.number, joinURL: group.joinUrl,
                    qrLight: group.qrLight || (builtIn ? light : ''), qrDark: group.qrDark || (builtIn ? night : '')
                };
            };
            native = createNativeAuthSession(registerPlugin('NativeAuth'), {
                dark: latest.current.dark,
                ...nativeThemeColors(),
                ...(draft ? { draft } : {}),
                ...state,
                group: groupState(currentQQGroup()),
                regions: PHONE_REGIONS.map(({ id, code }) => ({ id, code, label: phoneRegionLabel(id) })),
                countryCode: DEFAULT_COUNTRY_CODE,
                links: LEGAL_PAGE_IDS.map((page) => ({ id: page, title: legalPageTitle(page), url: legalPageUrl(page) })),
                limits: { username: USERNAME_MAX_LENGTH, passwordMin: PASSWORD_MIN_LENGTH, password: PASSWORD_MAX_LENGTH, qq: QQ_MAX_LENGTH, code: CODE_LENGTH },
                labels: buildLabels()
            }, {
                onRequest: handleRequest,
                onDropQQ: () => auth.dropChallenge(),
                onCancelRequest: () => auth.cancel(),
                onClose: () => { if (!cancelled) latest.current.onClose?.(); },
                onError: () => { if (!cancelled) setFailed(true); }
            });
            nativeRef.current = native;
            void loadQQGroup(backendUrl).then((group) => native.update({ group: groupState(group) }));
            await native.start();
        })().catch(() => { if (!cancelled) setFailed(true); });
        return () => { cancelled = true; void stop(); };
    }, [active, backendUrl]);

    return supported && !failed;
}
