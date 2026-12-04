import React, { useCallback, useEffect, useRef, useState } from 'react';
import PageTemplate from "../components/layout/PageTemplate";
import Button from "../components/primitives/Button";
import { useTips } from "../components/feedback/Tips";
import { t } from '../i18n/index.js';
import { copyText } from '../platform/share';
import { loadQQBinding, requestQQBindCode } from './accountSettings';

const POLL_MS = 3000;

// 住民设置 → QQ 机器人：已登录的住民拿一个绑定码，在群里 @机器人 发 `!绑定 码` 即可免核对绑定。
// 网页与 Android 用这一页；iOS 原生设置首页的「QQ 机器人」行以 qqBot 白名单动作交回这里。
export default function EditQQBot({ user, onBack, backendUrl, token, onUpdateUser }) {
    const [bound, setBound] = useState(user ? user.qq_bot_bound : undefined);
    const [issued, setIssued] = useState(null); // { command, groupLabel, expiresAt }
    const [loading, setLoading] = useState(false);
    const [now, setNow] = useState(Date.now());
    const showTip = useTips();
    const alive = useRef(true);
    useEffect(() => () => { alive.current = false; }, []);

    const markBound = useCallback(() => {
        setBound(true);
        setIssued(null);
        if (onUpdateUser && user && !user.qq_bot_bound) onUpdateUser({ ...user, qq_bot_bound: true }, token);
    }, [onUpdateUser, user, token]);

    // 当前状态以服务器为准
    useEffect(() => {
        let cancelled = false;
        loadQQBinding({ backendUrl, token }).then((result) => {
            if (!cancelled && result.ok) setBound(result.bound);
        }).catch(() => { });
        return () => { cancelled = true; };
    }, [backendUrl, token]);

    const secondsLeft = issued ? Math.max(0, Math.ceil((issued.expiresAt - now) / 1000)) : 0;
    const waiting = !!issued && secondsLeft > 0;

    // 绑定码有效期间：每秒刷新倒计时，每 3 秒查一次是否已在群里绑定
    useEffect(() => {
        if (!waiting) return undefined;
        const tick = window.setInterval(() => setNow(Date.now()), 1000);
        const poll = window.setInterval(() => {
            loadQQBinding({ backendUrl, token }).then((result) => {
                if (alive.current && result.ok && result.bound) markBound();
            }).catch(() => { });
        }, POLL_MS);
        return () => { window.clearInterval(tick); window.clearInterval(poll); };
    }, [waiting, backendUrl, token, markBound]);

    const handleIssue = async () => {
        if (loading) return;
        setLoading(true);
        try {
            const result = await requestQQBindCode({ backendUrl, token });
            if (!alive.current) return;
            if (!result.ok) { showTip(result.message); return; }
            setNow(Date.now());
            setIssued({ command: result.command, groupLabel: result.groupLabel, expiresAt: Date.now() + result.expiresIn * 1000 });
        } catch (ex) {
            showTip(ex.message || t('settings:qqBot.codeFailed'));
        } finally {
            if (alive.current) setLoading(false);
        }
    };

    const handleCopy = async () => {
        if (!issued) return;
        showTip((await copyText(issued.command)) ? t('settings:qqBot.copied') : t('settings:qqBot.copyFailed'));
    };

    const labelText = { fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 6 };
    const minutes = Math.floor(secondsLeft / 60);
    const seconds = String(secondsLeft % 60).padStart(2, '0');

    return (
        <PageTemplate breadcrumb={[{ label: t('settings:common.nav.settings'), onClick: onBack }, { label: t('common:nav.qqBot') }]}>
            <div style={{ marginBottom: 12 }}>
                <div style={labelText}>{t('settings:qqBot.status')}</div>
                <div>{bound === undefined ? '…' : bound ? t('settings:qqBot.bound') : t('settings:qqBot.unbound')}</div>
            </div>

            {bound ? (
                <p style={{ ...labelText, lineHeight: 1.6, margin: '4px 0 12px' }}>{t('settings:qqBot.boundHint')}</p>
            ) : (
                <>
                    <p style={{ lineHeight: 1.6, margin: '4px 0 12px' }}>{t('settings:qqBot.intro')}</p>

                    {waiting ? (
                        <div style={{ border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', padding: 12, marginBottom: 12 }}>
                            <div style={{ lineHeight: 1.6 }}>{t('settings:qqBot.sendIn', { group: issued.groupLabel })}</div>
                            <div style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '8px 0' }}>
                                <code style={{ flex: 1, minWidth: 0, fontSize: 20, letterSpacing: '0.08em', fontVariantNumeric: 'tabular-nums', userSelect: 'all' }}>{issued.command}</code>
                                <Button type="button" variant="secondary" size="sm" onClick={handleCopy}>{t('settings:qqBot.copy')}</Button>
                            </div>
                            <div style={labelText} role="status">{t('settings:qqBot.waiting', { minutes, seconds })}</div>
                        </div>
                    ) : (
                        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
                            <Button type="button" onClick={handleIssue} disabled={loading}>
                                {loading ? t('settings:qqBot.issuing') : issued ? t('settings:qqBot.reissue') : t('settings:qqBot.issue')}
                            </Button>
                        </div>
                    )}

                    <p style={{ ...labelText, lineHeight: 1.6, margin: '4px 0 12px' }}>{t('settings:qqBot.reviewHint')}</p>
                </>
            )}

            <div style={{ display: 'flex', gap: 8 }}>
                <Button type="button" onClick={() => { if (onBack) onBack(); }} style={{ padding: '8px 12px' }}>{t('common:action.back')}</Button>
            </div>
        </PageTemplate>
    );
}
