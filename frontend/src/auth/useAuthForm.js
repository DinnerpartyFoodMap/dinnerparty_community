// 网页登录面板的状态：登录、注册、找回密码的表单，以及窄屏分步注册走到哪一页。
// 状态放在面板外面（AuthModal），宽窄屏切换、登录面板与全屏注册互换时都不丢；每次打开从空表单开始。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTips } from '../components/feedback/Tips';
import { DEFAULT_COUNTRY_CODE, normalizePhoneNumber } from '../components/forms/phoneRegions.js';
import { copyTextNow } from '../platform/share.js';
import { openExternal } from '../platform/navigation.js';
import { t } from '../i18n/index.js';
import { CODE_LENGTH, PURPOSE, codeDigits, createAuthSession } from './services/authSession.js';
import { reportAuthStage } from './services/authDiagnostics.js';
import { currentQQGroup, loadQQGroup } from './qqCommunityGroup.js';
import { REGISTER_STEPS, stepForFields } from './registerFlow.js';

const EMPTY_FORM = Object.freeze({
    username: '', password: '', confirmPassword: '', qq: '', code: '',
    countryCode: DEFAULT_COUNTRY_CODE, phone: '', phoneCode: ''
});
const IDLE = Object.freeze({ pending: null, slow: false, challenge: null, groupUnavailable: false });
const NO_NOTICE = Object.freeze({ text: '', tone: 'error', fields: [] });
const NO_COOLDOWN = Object.freeze({ key: '', seconds: 0 });

/** 倒计时只对刚发送过的那个号码（key）生效，换了号码可以立即获取 */
function useCooldown() {
    const [cooldown, setCooldown] = useState(NO_COOLDOWN);
    useEffect(() => {
        if (cooldown.seconds <= 0) return undefined;
        const timer = setTimeout(() => setCooldown((prev) => ({ ...prev, seconds: prev.seconds - 1 })), 1000);
        return () => clearTimeout(timer);
    }, [cooldown]);
    return [cooldown, setCooldown];
}

export default function useAuthForm({ open, backendUrl, onLoginSuccess, onClose }) {
    const showTip = useTips();
    const sessionRef = useRef(null);
    const [status, setStatus] = useState(IDLE);
    const [group, setGroup] = useState(currentQQGroup); // 注册页上的饭联群
    const [mode, setMode] = useState('login'); // login | register | reset（找回通行密码）
    const [form, setForm] = useState(EMPTY_FORM);
    const [agreed, setAgreed] = useState(false); // 注册前须勾选同意用户协议与隐私权政策
    const [step, setStep] = useState('group'); // 注册走到哪一页；宽屏只分 group 和其余（整张表单）
    const [checkedName, setCheckedName] = useState(''); // 分步注册里通过检查的住民名
    const [qqSent, setQqSent] = useState(null); // 私信验证码发到哪个 QQ：{ qq, minutes }
    const [phoneSent, setPhoneSent] = useState(null); // 短信发到哪个号码：{ phone, masked, minutes }
    const [phoneProof, setPhoneProof] = useState(''); // 分步注册里核对过的短信码
    const [qqCooldown, setQqCooldown] = useCooldown();
    const [phoneCooldown, setPhoneCooldown] = useCooldown();
    const [showPassword, setShowPassword] = useState(false);
    // 提示是成功还是错误由设置的地方说明；fields 是出错的输入框（标红并关联到提示）
    const [notice, setNotice] = useState(NO_NOTICE);
    const latest = useRef({});
    latest.current = { onLoginSuccess, onClose };

    useLayoutEffect(() => {
        if (!open) return undefined;
        const session = createAuthSession({ backendUrl, onChange: setStatus });
        sessionRef.current = session;
        void loadQQGroup(backendUrl).then(setGroup);
        const draft = session.restoreDraft();
        if (!draft) setStatus(IDLE);
        setMode(draft ? 'register' : 'login');
        setForm(draft ? { ...EMPTY_FORM, ...draft } : EMPTY_FORM);
        setStep(draft ? 'qq' : 'group');
        setAgreed(!!draft);
        setCheckedName(draft ? draft.username : '');
        setQqSent(null);
        setPhoneSent(null);
        setPhoneProof('');
        setQqCooldown(NO_COOLDOWN);
        setPhoneCooldown(NO_COOLDOWN);
        setShowPassword(false);
        setNotice(NO_NOTICE);
        // 关闭时立即取消请求；表单内容留到退出动画结束，下次打开再清空
        return () => {
            sessionRef.current = null;
            session.dispose();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, backendUrl]);

    const busy = !!status.pending;
    const qq = form.qq.trim();
    const challenge = status.challenge && status.challenge.qq === qq ? status.challenge : null;
    const qqVerified = challenge?.status === 'verified';
    const normalizedPhone = normalizePhoneNumber(form.phone, form.countryCode);

    const say = useCallback((text, tone = 'error', fields = []) => setNotice({ text, tone, fields }), []);
    const clearNotice = () => setNotice((prev) => (prev.text ? NO_NOTICE : prev));
    const patch = (values) => setForm((prev) => ({ ...prev, ...values }));

    /** 显示失败原因；分步注册里跳回要改的那一页。返回 false 方便调用方直接 return */
    const showFailure = (result) => {
        if (!sessionRef.current || result.cancelled) return false;
        say(result.message, 'error', result.fields);
        if (mode === 'register') setStep((current) => (current === 'group' ? current : stepForFields(result.fields, current)));
        return false;
    };

    // 短信验证码和申请它的 QQ、收短信的号码绑定：任何一个变了都要重新获取
    const resetPhoneCode = () => {
        setPhoneSent(null);
        setPhoneProof('');
        patch({ phoneCode: '' });
    };

    const change = (field, value) => {
        clearNotice();
        if (field === 'code' || field === 'phoneCode') {
            patch({ [field]: codeDigits(value) });
            if (field === 'phoneCode') setPhoneProof('');
            return;
        }
        patch({ [field]: value });
        if (field === 'qq' && value.trim() !== qq) {
            sessionRef.current?.dropChallenge();
            patch({ code: '' });
            resetPhoneCode();
        }
        if (field === 'phone' || field === 'countryCode') resetPhoneCode();
    };

    const switchMode = (next) => {
        if (busy || next === mode) return;
        sessionRef.current?.dropChallenge();
        // 找回密码填的是新密码，不沿用登录框里输错的那个；离开注册时整张表单清空
        setForm((prev) => (mode === 'register' || next === 'register'
            ? EMPTY_FORM
            : { ...prev, password: '', confirmPassword: '', code: '' }));
        setMode(next);
        setStep('group');
        setAgreed(false);
        setCheckedName('');
        setQqSent(null);
        setPhoneSent(null);
        setPhoneProof('');
        setNotice(NO_NOTICE);
    };

    const goStep = (next) => {
        setNotice(NO_NOTICE);
        setStep(next);
    };

    /** 分步注册的左上角按钮和系统返回：上一页；第一页回到登录 */
    const back = () => {
        if (status.pending === 'submit') return;
        sessionRef.current?.cancel();
        const index = REGISTER_STEPS.indexOf(step);
        if (index > 0) goStep(REGISTER_STEPS[index - 1]);
        else switchMode('login');
    };

    const cancelRequest = () => {
        sessionRef.current?.cancel();
        say(t('auth:page.cancelled'));
    };

    const signedIn = (result, tip) => {
        latest.current.onLoginSuccess?.(result.user, result.token, result.requestId);
        if (tip) showTip(tip);
    };

    const submitLogin = async () => {
        clearNotice();
        const result = await sessionRef.current.login(form);
        if (!result.ok) return showFailure(result);
        reportAuthStage(backendUrl, result.requestId, 'success_callback_started');
        signedIn(result);
        reportAuthStage(backendUrl, result.requestId, 'success_callback_returned');
        return true;
    };

    const enterForm = () => {
        if (!agreed) return say(t('auth:page.register.agreeRequired'), 'error', ['terms']);
        return goStep('name');
    };

    const submitName = async () => {
        clearNotice();
        if (checkedName && form.username.trim() === checkedName) return goStep('qq');
        const result = await sessionRef.current.checkUsername(form.username);
        if (!result.ok) return showFailure(result);
        patch({ username: result.username });
        setCheckedName(result.username);
        return goStep('qq');
    };

    /** 拿群内指令；退回私信时是发验证码 */
    const startQQ = async () => {
        clearNotice();
        const purpose = mode === 'reset' ? PURPOSE.reset : PURPOSE.register;
        const result = await sessionRef.current.startQQ({ qq, purpose, username: checkedName });
        if (result.retryAfter) setQqCooldown({ key: qq, seconds: result.retryAfter });
        if (!result.ok) return showFailure(result);
        if (result.sent) {
            setQqCooldown({ key: qq, seconds: result.sent.resendAfter });
            setQqSent({ qq, minutes: result.sent.minutes });
        }
        return true;
    };

    const copyCommand = () => {
        const copied = copyTextNow(challenge.command);
        say(copied ? t('auth:qq.copied') : t('auth:qq.copyFailed'), copied ? 'success' : 'error');
        return copied;
    };

    // 先同步复制再跳转：跳转会让页面失去焦点，异步的剪贴板写入可能被浏览器拒绝
    const copyAndOpenGroup = () => {
        if (copyCommand()) void openExternal(group.joinUrl);
    };

    const submitQQ = () => {
        if (qqVerified) return goStep('phone');
        if (form.code.length !== CODE_LENGTH) return say(t('auth:page.code.invalidCode'), 'error', ['code']);
        return goStep('phone');
    };

    const sendPhoneCode = async () => {
        clearNotice();
        const result = await sessionRef.current.sendPhoneCode(form);
        if (result.retryAfter) setPhoneCooldown({ key: normalizedPhone, seconds: result.retryAfter });
        if (!result.ok) return showFailure(result);
        patch({ phoneCode: '' });
        setPhoneProof('');
        setPhoneCooldown({ key: result.phone, seconds: result.resendAfter });
        setPhoneSent({ phone: result.phone, masked: result.masked, minutes: result.minutes });
        return true;
    };

    /** 核对短信验证码，通过后到下一页。phoneCode 在刚填满 6 位时由输入框直接传进来 */
    const submitPhone = async (phoneCode = form.phoneCode) => {
        clearNotice();
        if (phoneProof && phoneProof === phoneCode) return goStep('password');
        const result = await sessionRef.current.verifyPhone({ ...form, phoneCode });
        if (!result.ok) return showFailure(result);
        setPhoneProof(phoneCode);
        return goStep('password');
    };

    const submitRegister = async () => {
        clearNotice();
        if (!agreed) return say(t('auth:page.register.agreeRequired'), 'error', ['terms']);
        const result = await sessionRef.current.register(form);
        if (!result.ok) {
            // 短信码被拒（多半是过了 5 分钟）：回到手机那一页时不能再当作核对过
            if (result.fields.includes('phoneCode')) setPhoneProof('');
            return showFailure(result);
        }
        if (!result.user || !result.token) {
            switchMode('login');
            say(t('auth:page.register.successReturn'), 'success');
            return true;
        }
        signedIn(result, result.savedAs ? t('auth:page.register.successSavedAs', { name: result.savedAs }) : t('auth:page.register.success'));
        return true;
    };

    const submitReset = async () => {
        clearNotice();
        const result = await sessionRef.current.resetPassword(form);
        if (!result.ok) return showFailure(result);
        if (!result.user || !result.token) {
            switchMode('login');
            if (result.user?.username) patch({ username: result.user.username });
            say(t('auth:page.reset.successReturn'), 'success');
            return true;
        }
        signedIn(result, t('auth:page.reset.success'));
        return true;
    };

    const fieldError = (field) => (notice.tone === 'error' && notice.fields.includes(field)
        ? { 'aria-invalid': true, 'aria-describedby': 'auth-notice' }
        : {});

    return {
        mode, switchMode, form, change, agreed, showPassword,
        setAgreed: (value) => { clearNotice(); setAgreed(value); },
        toggleShowPassword: () => setShowPassword((prev) => !prev),
        notice, fieldError,
        busy, pending: status.pending, slow: status.slow, cancelRequest,
        close: () => latest.current.onClose?.(),
        // QQ 验证
        group, challenge, qqVerified, groupUnavailable: status.groupUnavailable,
        qqSent: qqSent?.qq === qq ? qqSent : null,
        qqCooldown: qqCooldown.key === qq ? qqCooldown.seconds : 0,
        startQQ, copyCommand, copyAndOpenGroup,
        // 手机验证
        phoneSent: phoneSent && phoneSent.phone === normalizedPhone ? phoneSent : null,
        phoneCooldown: normalizedPhone && phoneCooldown.key === normalizedPhone ? phoneCooldown.seconds : 0,
        sendPhoneCode,
        // 分步注册
        step, back, enterForm, openForm: () => goStep('name'), submitName, submitQQ, submitPhone,
        submitLogin, submitRegister, submitReset
    };
}
