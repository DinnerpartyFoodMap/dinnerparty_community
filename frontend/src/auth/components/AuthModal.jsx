import React from 'react';
import AuthPage from '../AuthPage';
import RegisterSteps from '../RegisterSteps';
import useAuthForm from '../useAuthForm';
import useNativeAuth from '../useNativeAuth';
import ResponsivePanel from "../../components/overlay/ResponsivePanel";
import { useLayoutPolicy } from "../../motion/MotionProvider.jsx";
import { t } from "../../i18n/index.js";

// 登录与注册的落点：iOS App 呈现原生 SwiftUI 页；其他平台（以及原生打不开时）宽屏是居中对话框，
// 窄屏的登录和找回密码是底部面板，注册换成全屏分步页。返回键、Escape：分步注册回上一页，其余关闭面板。
export default function AuthModal({ open = true, backendUrl, onLoginSuccess, onClose }) {
    const layout = useLayoutPolicy();
    const native = useNativeAuth({ open, backendUrl, onLoginSuccess, onClose });
    const visible = open && !native;
    const auth = useAuthForm({ open: visible, backendUrl, onLoginSuccess, onClose });
    const steps = layout.sheet && auth.mode === 'register';

    return <>
        <ResponsivePanel
            open={visible && !steps}
            onClose={auth.close}
            label={t('auth:page.title')}
            kind="auth"
            desktop="center"
            mobile="sheet"
            width="min(420px, calc(100vw - 32px))"
            maxHeight="calc(100% - 32px)"
            plain
            showClose={false}
            bodyStyle={{ overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
        >
            <AuthPage auth={auth} />
        </ResponsivePanel>
        <ResponsivePanel
            open={visible && steps}
            onClose={auth.back}
            label={t('auth:page.register.mode')}
            kind="register"
            desktop="center"
            mobile="full"
            plain
            showClose={false}
            draggable={false}
            surfaceClassName="fm-register"
            bodyStyle={{ padding: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
        >
            <RegisterSteps auth={auth} />
        </ResponsivePanel>
    </>;
}
