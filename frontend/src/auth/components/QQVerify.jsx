// 加群与 QQ 验证的界面零件：登录面板（宽屏注册、找回密码）和移动端分步注册共用。
import React, { useEffect, useState } from 'react';
import Button from '../../components/primitives/Button';
import { useTips } from '../../components/feedback/Tips';
import { copyText } from '../../platform/share';
import { openExternal } from '../../platform/navigation';
import { materialIcon } from '../../platform/iconRegistry';
import useDarkMode from '../../theme/useDarkMode';
import qrLight from '../../img/qq-group-light.webp';
import qrDark from '../../img/qq-group-dark.webp';
import { t } from '../../i18n/index.js';
import { usesBuiltInQR } from '../qqCommunityGroup.js';
import '../auth.css';

/** 饭联群：群名、群号、二维码、一键加群 */
export function QQGroupCard({ auth: { group } }) {
    const dark = useDarkMode();
    const showTip = useTips();
    const [copied, setCopied] = useState(false);
    useEffect(() => {
        if (!copied) return undefined;
        const timer = setTimeout(() => setCopied(false), 2000);
        return () => clearTimeout(timer);
    }, [copied]);
    // 复制成功写在按钮上：底部的 toast 会盖住协议勾选
    const copyNumber = async () => {
        if (await copyText(group.number)) setCopied(true);
        else showTip(t('auth:group.copyFailed'));
    };
    const image = (dark ? group.qrDark : group.qrLight) || (usesBuiltInQR(group) ? (dark ? qrDark : qrLight) : '');
    return (
        <div className="fm-auth-card fm-auth-group">
            <strong>{group.name}</strong>
            <span className="fm-auth-group__number">
                {t('auth:group.number', { number: group.number })}
                <Button variant="plain" onClick={copyNumber} aria-live="polite">{copied ? t('auth:group.copied') : t('auth:group.copy')}</Button>
            </span>
            {image && <img src={image} alt={t('auth:group.qrAlt')} />}
            <Button variant="secondary" full onClick={() => void openExternal(group.joinUrl)}>{t('auth:group.join')}</Button>
        </div>
    );
}

const STATUS_VIEW = {
    none: { icon: 'qqUnverified', text: () => t('auth:qq.status.none') },
    waiting: { icon: 'qqWaiting', tone: 'waiting', text: () => t('auth:qq.status.waiting') },
    pending_admin: { icon: 'qqWaiting', tone: 'waiting', text: () => t('auth:qq.status.pending_admin') },
    verified: { icon: 'qqVerified', tone: 'success', text: () => t('auth:qq.status.verified') },
    rejected: { icon: 'qqFailed', tone: 'danger', text: () => t('auth:qq.status.rejected') },
    expired: { icon: 'qqFailed', tone: 'danger', text: () => t('auth:qq.status.expired') },
    ended: { icon: 'qqFailed', tone: 'danger', text: () => t('auth:qq.status.ended') }
};

/** QQ 有没有完成验证。status 是群内验证的状态，还没开始时为空 */
export function QQStatus({ id, status }) {
    const view = STATUS_VIEW[status || 'none'] || STATUS_VIEW.ended;
    return (
        <div id={id} className="fm-auth-status" data-tone={view.tone} role="status" aria-live="polite">
            <span className="material-symbols-outlined" aria-hidden="true">{materialIcon(view.icon)}</span>
            {view.text()}
        </div>
    );
}

/** 要在群里发的指令 */
export function QQCommand({ id, auth: { challenge, group }, children }) {
    return (
        <div id={id} className="fm-auth-card">
            <span>{t('auth:qq.sendIn', { group: challenge.groupLabel || group.name })}</span>
            <code>{challenge.command}</code>
            {children}
        </div>
    );
}
