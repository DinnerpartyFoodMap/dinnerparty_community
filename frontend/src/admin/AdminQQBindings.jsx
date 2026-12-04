import React, { useCallback, useEffect, useRef, useState } from "react";
import Button from "../components/primitives/Button";
import TextInput from "../components/forms/TextInput";
import Segmented from "../components/forms/Segmented";
import { useTips } from "../components/feedback/Tips";
import { useConfirm } from "../components/feedback/Confirm";
import { useAuth } from "../auth/AuthContext";
import ResponsiveTable from "../components/data/ResponsiveTable";
import StateMessage from "../components/feedback/StateMessage";
import { getApiBaseUrl } from '../platform/runtimeConfig';
import { t } from '../i18n/index.js';

// QQ 机器人绑定（openid ↔ QQ 号）：群里没处理的申请可以在这里通过 / 驳回；改绑只能先在这里解绑。
// 后端 /admin/qq-bot/bindings*，manage_invites，全部写审计。
const QQ_PATTERN = /^\d{5,15}$/;

function formatTime(value) {
    if (!value) return '-';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

export default function AdminQQBindings({ backendUrl = null }) {
    const base = backendUrl || getApiBaseUrl();
    const { token, onRequireAuth } = useAuth();
    const showTip = useTips();
    const confirm = useConfirm();
    const [status, setStatus] = useState('pending');
    const [qqInput, setQqInput] = useState('');
    const [qqFilter, setQqFilter] = useState('');
    const [rows, setRows] = useState([]);
    const [loading, setLoading] = useState(false);
    const [processing, setProcessing] = useState({});
    const fetchIdRef = useRef(0);

    const statusLabel = {
        pending: t('admin:qqBindings.status.pending'),
        verified: t('admin:qqBindings.status.verified'),
        rejected: t('admin:qqBindings.status.rejected'),
        revoked: t('admin:qqBindings.status.revoked'),
        expired: t('admin:qqBindings.status.expired')
    };
    const sourceLabel = { self: t('admin:qqBindings.source.self'), review: t('admin:qqBindings.source.review'), napcat_match: t('admin:qqBindings.source.napcatMatch') };
    // 群消息对照自动通过的待核对申请 source 仍是 review，按 decided_via 显示成自动绑定。
    const sourceOf = (row) => (row.decided_via === 'napcat_match' ? 'napcat_match' : row.source);

    const load = useCallback(async () => {
        const fetchId = ++fetchIdRef.current;
        setLoading(true);
        try {
            const params = new URLSearchParams();
            if (status === 'auto') params.set('auto', '1');
            else if (status !== 'all') params.set('status', status);
            if (qqFilter) params.set('qq', qqFilter);
            const res = await fetch(`${base}/admin/qq-bot/bindings?${params}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
            if (fetchId !== fetchIdRef.current) return;
            if (res.status === 401) { showTip(t('admin:common.error.sessionExpired')); onRequireAuth && onRequireAuth(); return; }
            const data = await res.json().catch(() => ({}));
            if (!res.ok) { showTip(data.error || t('admin:qqBindings.loadFailed')); return; }
            setRows(Array.isArray(data.bindings) ? data.bindings : []);
        } catch (e) {
            if (fetchId === fetchIdRef.current) showTip(t('admin:qqBindings.loadFailed'));
        } finally {
            if (fetchId === fetchIdRef.current) setLoading(false);
        }
    }, [base, token, status, qqFilter, showTip, onRequireAuth]);

    useEffect(() => { if (token) load(); }, [load, token]);

    const act = async (row, action) => {
        const prompts = {
            approve: t('admin:qqBindings.confirmApprove', { id: row.id, qq: row.qq }),
            reject: t('admin:qqBindings.confirmReject', { id: row.id }),
            revoke: t('admin:qqBindings.confirmRevoke', { qq: row.qq })
        };
        const labels = { approve: t('admin:qqBindings.approve'), reject: t('admin:qqBindings.reject'), revoke: t('admin:qqBindings.revoke') };
        if (!(await confirm(prompts[action], { destructive: action !== 'approve', confirmLabel: labels[action] }))) return;
        setProcessing((p) => ({ ...p, [row.id]: true }));
        try {
            const res = await fetch(`${base}/admin/qq-bot/bindings/${row.id}/${action}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                body: '{}'
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) { showTip(data.error || t('admin:qqBindings.actionFailed')); return; }
            showTip(t('admin:qqBindings.done'));
            await load();
        } catch (e) {
            showTip(t('admin:qqBindings.actionFailed'));
        } finally {
            setProcessing((p) => ({ ...p, [row.id]: false }));
        }
    };

    const applySearch = (e) => {
        e && e.preventDefault();
        const value = qqInput.trim();
        if (value && !QQ_PATTERN.test(value)) { showTip(t('admin:qqBindings.invalidQq')); return; }
        setQqFilter(value);
    };

    return (
        <div>
            <p style={{ margin: '0 0 10px', color: 'var(--color-text-secondary)', lineHeight: 1.6 }}>{t('admin:qqBindings.intro')}</p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 10 }}>
                <Segmented
                    value={status}
                    onChange={setStatus}
                    options={[
                        { value: 'pending', label: statusLabel.pending },
                        { value: 'verified', label: statusLabel.verified },
                        { value: 'auto', label: t('admin:qqBindings.auto') },
                        { value: 'all', label: t('admin:qqBindings.all') }
                    ]}
                />
                <form onSubmit={applySearch} style={{ display: 'flex', gap: 8 }}>
                    <TextInput
                        inputMode="numeric"
                        placeholder={t('admin:qqBindings.searchPlaceholder')}
                        value={qqInput}
                        onChange={(e) => setQqInput(e.target.value.replace(/\D/g, '').slice(0, 15))}
                        style={{ width: 180 }}
                    />
                    <Button type="submit" variant="secondary">{t('common:action.search')}</Button>
                </form>
                <Button variant="secondary" onClick={load} disabled={loading}>{t('common:action.refresh')}</Button>
            </div>

            {loading ? (
                <div>{t('common:status.loading')}</div>
            ) : rows.length === 0 ? (
                <StateMessage>{t('admin:qqBindings.empty')}</StateMessage>
            ) : (
                <ResponsiveTable minWidth={760} cellPadding="8" style={{ border: '1px solid var(--color-border)' }}>
                    <thead>
                        <tr>
                            <th style={{ textAlign: 'left' }}>#</th>
                            <th style={{ textAlign: 'left' }}>{t('admin:qqBindings.col.applicant')}</th>
                            <th style={{ textAlign: 'left' }}>{t('common:label.qq')}</th>
                            <th style={{ textAlign: 'left' }}>{t('admin:qqBindings.col.resident')}</th>
                            <th style={{ textAlign: 'left' }}>{t('admin:qqBindings.col.source')}</th>
                            <th style={{ textAlign: 'left' }}>{t('admin:qqBindings.col.status')}</th>
                            <th style={{ textAlign: 'left' }}>{t('admin:qqBindings.col.time')}</th>
                            <th style={{ textAlign: 'left' }}>{t('admin:common.table.actions')}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map((row, idx) => (
                            <tr key={row.id} style={{ background: idx % 2 === 0 ? 'var(--color-bg-overlay)' : undefined }}>
                                <td>{row.id}</td>
                                <td>{row.applicant_nickname || '-'}</td>
                                <td style={{ fontVariantNumeric: 'tabular-nums' }}>{row.qq}</td>
                                <td>{row.username || '-'}</td>
                                <td>{sourceLabel[sourceOf(row)] || row.source}</td>
                                <td>{statusLabel[row.status] || row.status}</td>
                                <td>{formatTime(row.decided_at || row.created_at)}</td>
                                <td style={{ whiteSpace: 'nowrap' }}>
                                    {row.status === 'pending' && <>
                                        <Button size="sm" onClick={() => act(row, 'approve')} disabled={!!processing[row.id]} style={{ marginRight: 6 }}>{t('admin:qqBindings.approve')}</Button>
                                        <Button size="sm" variant="secondary" onClick={() => act(row, 'reject')} disabled={!!processing[row.id]}>{t('admin:qqBindings.reject')}</Button>
                                    </>}
                                    {row.status === 'verified' && (
                                        <Button size="sm" variant="secondary" onClick={() => act(row, 'revoke')} disabled={!!processing[row.id]}>{t('admin:qqBindings.revoke')}</Button>
                                    )}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </ResponsiveTable>
            )}
        </div>
    );
}
