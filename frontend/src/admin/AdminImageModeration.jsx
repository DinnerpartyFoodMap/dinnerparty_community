import React, { useEffect, useState } from 'react';
import Button from '../components/primitives/Button';
import SelectInput from '../components/forms/SelectInput';
import StateMessage from '../components/feedback/StateMessage';
import { useTips } from '../components/feedback/Tips';
import { useConfirm } from '../components/feedback/Confirm';
import { useAuth } from '../auth/AuthContext';
import { copyText } from '../platform/share';
import AdminBanModal from './AdminBanModal';
import { t } from '../i18n/index.js';
import {
    IMAGE_MODERATION_KINDS, IMAGE_MODERATION_RISKS, IMAGE_MODERATION_STATUSES,
    canRetryRemoval, isConfirmedUploader, issueText, kindText, labelText, loadsThumbnailUpfront, placeFieldText, removalIssues,
    removeConfirmText, riskColor, riskText, sourceText, statusText
} from './imageModerationModel';

const PAGE_SIZE = 20;
const THUMB = 120;
const BAN_LEVELS = ['YUYUKO', 'YOUMU'];

function formatTime(value) {
    if (!value) return '';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/**
 * 缩略图由后端用 AccessKey 读出（移除后从隔离目录读），带凭证取回后转成本地地址。
 * 高风险的图点「点击查看」才请求；中低风险先加载、模糊显示，点一下看清。
 */
function ModerationThumbnail({ backendUrl, token, item }) {
    const upfront = loadsThumbnailUpfront(item);
    const [wanted, setWanted] = useState(upfront);
    const [revealed, setRevealed] = useState(false);
    const [url, setUrl] = useState('');
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        if (!wanted) return undefined;
        const controller = new AbortController();
        let objectUrl;
        setFailed(false);
        fetch(`${backendUrl}/admin/image-moderation/${encodeURIComponent(item.id)}/image`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
            .then((res) => { if (!res.ok) throw new Error(String(res.status)); return res.blob(); })
            .then((blob) => { objectUrl = URL.createObjectURL(blob); setUrl(objectUrl); })
            .catch(() => { if (!controller.signal.aborted) setFailed(true); });
        return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
    }, [backendUrl, token, item.id, item.object_state, wanted]);

    const box = {
        width: THUMB, height: THUMB, flexShrink: 0, borderRadius: 'var(--radius-sm)', border: '1px solid var(--color-border)',
        background: 'var(--color-bg-base)', overflow: 'hidden', position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 0, color: 'var(--color-text-secondary)', fontSize: 12, textAlign: 'center', lineHeight: 1.5
    };
    const reveal = () => { setWanted(true); setRevealed(true); };

    if (!wanted) {
        return <button type="button" onClick={reveal} style={{ ...box, cursor: 'pointer', padding: 8 }}>{t('admin:imageModeration.highRiskHidden')}</button>;
    }
    if (failed) return <span style={{ ...box, padding: 8 }}>{t('admin:imageModeration.imageFailed')}</span>;
    if (!url) return <span role="img" aria-label={t('admin:imageModeration.imageLoading')} style={box} />;
    return (
        <span style={{ display: 'inline-flex', flexDirection: 'column', gap: 4, flexShrink: 0 }}>
            <button type="button" onClick={() => setRevealed(true)} aria-label={revealed ? t('admin:imageModeration.imageAlt') : t('admin:imageModeration.showImage')}
                style={{ ...box, cursor: revealed ? 'default' : 'pointer' }}>
                <img src={url} alt={t('admin:imageModeration.imageAlt')}
                    style={{ width: '100%', height: '100%', objectFit: 'cover', filter: revealed ? 'none' : 'blur(14px)' }} />
                {!revealed && <span style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--color-on-scrim)', background: 'var(--color-scrim)', fontWeight: 700 }}>
                    {t('admin:imageModeration.showImage')}
                </span>}
            </button>
            {revealed && <Button onClick={() => setRevealed(false)} style={{ fontSize: 12, padding: '2px 6px' }}>{t('admin:imageModeration.hideImage')}</Button>}
        </span>
    );
}

// 图片违规检测：阿里云 OSS 违规检测回调进来的有风险图片（后端 /admin/image-moderation，权限 manage_places）
export default function AdminImageModeration({ backendUrl, user, onOpenPlace = null }) {
    const { token, onRequireAuth, setUser } = useAuth();
    const showTip = useTips();
    const confirm = useConfirm();
    const [status, setStatus] = useState('open');
    const [kind, setKind] = useState('all');
    const [risk, setRisk] = useState('all');
    const [page, setPage] = useState(1);
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState('');
    const [reload, setReload] = useState(0);
    const [busyId, setBusyId] = useState(null);
    const [banTarget, setBanTarget] = useState(null);
    const canBan = BAN_LEVELS.includes(user?.admin_level);

    async function request(path, options = {}) {
        const res = await fetch(`${backendUrl}${path}`, {
            ...options,
            headers: { Authorization: `Bearer ${token}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers }
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
            if (res.status === 401) onRequireAuth?.();
            throw new Error(body.error || t('admin:imageModeration.requestFailed'));
        }
        return body;
    }

    useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        setLoadError('');
        const query = new URLSearchParams({ status, kind, risk, page: String(page), pageSize: String(PAGE_SIZE) });
        request(`/admin/image-moderation?${query}`, { signal: controller.signal }).then((body) => {
            if (controller.signal.aborted) return;
            setData(body);
            // 分区标题的数量和“更多”的小红点读的是 /users/me 的计数：处理后就地同步，不等下次重新读取
            const open = Number(body?.counts?.open);
            if (Number.isFinite(open)) {
                setUser?.((current) => (current && current.image_moderation_open_count !== open
                    ? { ...current, image_moderation_open_count: open } : current));
            }
        }).catch((e) => {
            if (!controller.signal.aborted) setLoadError(e.message);
        }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
        return () => controller.abort();
    }, [backendUrl, token, status, kind, risk, page, reload]);

    const changeFilter = (setter) => (value) => { setter(value); setPage(1); };

    async function act(item, action, tip) {
        if (busyId) return;
        setBusyId(item.id);
        try {
            await request(`/admin/image-moderation/${item.id}/${action}`, { method: 'POST' });
            showTip(tip);
            setReload((value) => value + 1);
        } catch (e) {
            showTip(e.message);
        } finally {
            setBusyId(null);
        }
    }

    async function remove(item) {
        if (busyId || !await confirm(removeConfirmText(item), { destructive: true, confirmLabel: t('admin:imageModeration.confirmRemoveLabel') })) return;
        await act(item, 'remove', t('admin:imageModeration.removedTip'));
    }

    async function copy(text) {
        showTip(await copyText(text) ? t('admin:imageModeration.copied') : t('admin:imageModeration.copyFailed'));
    }

    async function ban(details) {
        const target = banTarget;
        if (!target || busyId) return;
        setBusyId(`ban:${target.id}`);
        try {
            await request('/admin/users/ban', { method: 'POST', body: JSON.stringify({ userId: target.id, ...details }) });
            showTip(t('admin:imageModeration.bannedTip'));
            setBanTarget(null);
        } catch (e) {
            showTip(e.message);
        } finally {
            setBusyId(null);
        }
    }

    const items = data?.items || [];
    const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
    const tabCount = (value) => (data?.counts ? (value === 'all' ? Object.values(data.counts).reduce((sum, n) => sum + n, 0) : data.counts[value] || 0) : null);
    const meta = { fontSize: 12, color: 'var(--color-text-secondary)' };
    const smallButton = { fontSize: 12, padding: '4px 8px' };
    const linkButton = { border: 0, background: 'transparent', padding: 0, color: 'var(--theme-primary)', cursor: 'pointer', fontSize: 12, textDecoration: 'underline' };

    function renderUploader(item) {
        const uploader = item.uploader;
        if (!uploader) return <div style={meta}>{t('admin:imageModeration.uploaderUnknown')}</div>;
        const confirmed = isConfirmedUploader(uploader);
        const name = uploader.deleted ? t('admin:imageModeration.deletedUser') : (uploader.username || '-');
        return (
            <div style={{ ...meta, display: 'grid', gap: 2 }}>
                <div>
                    <strong style={{ color: confirmed ? 'var(--color-text-primary)' : 'var(--color-text-secondary)' }}>
                        {confirmed ? t('admin:imageModeration.uploader') : t('admin:imageModeration.relatedUser')}
                    </strong>
                    {' '}{name}{' · '}{sourceText(uploader.source)}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, wordBreak: 'break-all' }}>
                    <code>{uploader.user_id}</code>
                    <button type="button" style={linkButton} onClick={() => copy(uploader.user_id)}>{t('admin:imageModeration.copy')}</button>
                </div>
                {uploader.request_id && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, wordBreak: 'break-all' }}>
                        <span>{t('admin:imageModeration.requestId', { id: uploader.request_id })}</span>
                        <button type="button" style={linkButton} onClick={() => copy(uploader.request_id)}>{t('admin:imageModeration.copy')}</button>
                    </div>
                )}
            </div>
        );
    }

    function renderUsage(item) {
        const places = item.places || [];
        if (!places.length && !item.avatar_of) return <div style={meta}>{t('admin:imageModeration.unused')}</div>;
        return (
            <div style={{ ...meta, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '2px 8px' }}>
                <span>{t('admin:imageModeration.usedBy')}</span>
                {places.map((place) => {
                    const fields = (place.fields || []).map(placeFieldText).join(' / ');
                    const label = `${place.name}${fields ? `（${fields}）` : ''}`;
                    return onOpenPlace
                        ? <button key={place.id} type="button" style={linkButton} onClick={() => onOpenPlace(place.id)}>{label}</button>
                        : <span key={place.id}>{label}</span>;
                })}
                {item.avatar_of && <span>{t('admin:imageModeration.avatarOf', { username: item.avatar_of.username || item.avatar_of.user_id })}</span>}
            </div>
        );
    }

    function renderRemoval(item) {
        if (item.status !== 'removed') return null;
        const issues = removalIssues(item);
        return (
            <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
                {issues.map((issue) => (
                    <div key={issue} style={{ padding: '6px 8px', borderRadius: 'var(--radius-sm)', background: 'var(--color-bg-base)', border: '1px solid var(--color-border)', color: issue === 'moveFailed' ? 'var(--color-danger-text)' : 'var(--color-warning-text)', fontSize: 13, lineHeight: 1.6 }}>
                        {issueText(issue)}
                    </div>
                ))}
                {issues.length === 0 && <div style={meta}>{t('admin:imageModeration.removalDone')}</div>}
                {(issues.includes('cdnNotConfigured') || issues.includes('cdnFailed')) && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, ...meta, wordBreak: 'break-all' }}>
                        <code>{item.url}</code>
                        <button type="button" style={linkButton} onClick={() => copy(item.url)}>{t('admin:imageModeration.copyUrl')}</button>
                    </div>
                )}
            </div>
        );
    }

    function renderActions(item) {
        const disabled = !!busyId;
        const uploader = item.uploader;
        const showBan = canBan && isConfirmedUploader(uploader) && !uploader.deleted;
        return (
            <span style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {item.status === 'open' && (
                    <Button onClick={() => remove(item)} disabled={disabled}
                        style={{ ...smallButton, background: 'var(--color-danger)', color: 'var(--color-on-emphasis)' }}>
                        {t('admin:imageModeration.actions.remove')}
                    </Button>
                )}
                {item.status === 'open' && (
                    <Button onClick={() => act(item, 'dismiss', t('admin:imageModeration.dismissedTip'))} disabled={disabled} style={smallButton}>
                        {t('admin:imageModeration.actions.dismiss')}
                    </Button>
                )}
                {item.status === 'dismissed' && (
                    <Button onClick={() => act(item, 'reopen', t('admin:imageModeration.reopenedTip'))} disabled={disabled} style={smallButton}>
                        {t('admin:imageModeration.actions.reopen')}
                    </Button>
                )}
                {canRetryRemoval(item) && (
                    <Button onClick={() => act(item, 'remove', t('admin:imageModeration.retriedTip'))} disabled={disabled} style={smallButton}>
                        {t('admin:imageModeration.actions.retry')}
                    </Button>
                )}
                {showBan && (
                    <Button onClick={() => setBanTarget({ id: uploader.user_id, username: uploader.username })} disabled={disabled} style={smallButton}>
                        {t('admin:imageModeration.actions.ban')}
                    </Button>
                )}
            </span>
        );
    }

    return <section aria-labelledby="admin-image-moderation-title">
        <h3 id="admin-image-moderation-title" style={{ marginTop: 0 }}>{t('admin:imageModeration.title')}</h3>
        <p style={{ color: 'var(--color-text-secondary)', fontSize: 13, lineHeight: 1.6 }}>{t('admin:imageModeration.intro')}</p>
        {data?.configured && !data.configured.callback && (
            <StateMessage kind="error">{t('admin:imageModeration.notConfigured')}</StateMessage>
        )}

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 12 }}>
            <div role="tablist" aria-label={t('admin:imageModeration.statusFilter')} style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {IMAGE_MODERATION_STATUSES.map((value) => {
                    const count = tabCount(value);
                    const label = statusText(value);
                    const selected = status === value;
                    return (
                        <Button key={value} role="tab" aria-selected={selected} onClick={() => changeFilter(setStatus)(value)}
                            style={selected ? undefined : { background: 'var(--color-bg-overlay)' }}>
                            {count == null ? label : t('admin:imageModeration.tabWithCount', { label, count })}
                        </Button>
                    );
                })}
            </div>
            <SelectInput value={risk} onChange={(event) => changeFilter(setRisk)(event.target.value)} aria-label={t('admin:imageModeration.riskFilter')} style={{ minWidth: 120 }}>
                {IMAGE_MODERATION_RISKS.map((value) => <option key={value} value={value}>{value === 'all' ? t('admin:imageModeration.riskAll') : riskText(value)}</option>)}
            </SelectInput>
            <SelectInput value={kind} onChange={(event) => changeFilter(setKind)(event.target.value)} aria-label={t('admin:imageModeration.kindFilter')} style={{ minWidth: 120 }}>
                {IMAGE_MODERATION_KINDS.map((value) => <option key={value} value={value}>{kindText(value)}</option>)}
            </SelectInput>
            <Button onClick={() => setReload((value) => value + 1)} disabled={loading}>{t('admin:imageModeration.refresh')}</Button>
        </div>

        {loading && !data ? (
            <StateMessage kind="loading">{t('admin:imageModeration.loading')}</StateMessage>
        ) : loadError ? (
            <StateMessage kind="error" onRetry={() => setReload((value) => value + 1)} retryLabel={t('admin:imageModeration.retry')}>
                {t('admin:imageModeration.loadFailed', { message: loadError })}
            </StateMessage>
        ) : items.length === 0 ? (
            <StateMessage>{status === 'open' ? t('admin:imageModeration.empty') : t('admin:imageModeration.emptyOther')}</StateMessage>
        ) : (
            <div style={{ display: 'grid', gap: 10, opacity: loading ? 0.6 : 1 }}>
                {items.map((item) => (
                    <article key={item.id} style={{ padding: 12, borderRadius: 'var(--radius-sm)', border: '1px solid var(--color-border)', background: 'var(--color-bg-overlay)', display: 'flex', flexWrap: 'wrap', gap: 12 }}>
                        <ModerationThumbnail backendUrl={backendUrl} token={token} item={item} />
                        <div style={{ flex: '1 1 260px', minWidth: 0, display: 'grid', gap: 6, alignContent: 'start' }}>
                            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 10px' }}>
                                <strong style={{ color: riskColor(item.risk_level) }}>{riskText(item.risk_level)}</strong>
                                <span style={meta}>{kindText(item.kind === 'avatar' ? 'avatar' : 'place')}</span>
                                <span style={meta}>
                                    {item.hit_count > 1
                                        ? t('admin:imageModeration.seenTimes', { time: formatTime(item.first_seen_at), count: item.hit_count })
                                        : t('admin:imageModeration.seen', { time: formatTime(item.first_seen_at) })}
                                </span>
                            </div>
                            <div style={{ fontSize: 13, display: 'flex', flexWrap: 'wrap', gap: '2px 12px' }}>
                                {(item.labels || []).length
                                    ? item.labels.map((label, index) => <span key={`${label.service}:${label.label}:${index}`}>{labelText(label)}</span>)
                                    : <span style={meta}>{t('admin:imageModeration.noLabels')}</span>}
                            </div>
                            {renderUploader(item)}
                            {renderUsage(item)}
                            {item.status !== 'open' && item.handled_at && (
                                <div style={meta}>
                                    {t('admin:imageModeration.handledBy', { status: statusText(item.status), name: item.handled_by?.username || '-', time: formatTime(item.handled_at) })}
                                </div>
                            )}
                            {renderRemoval(item)}
                            <div style={{ marginTop: 4 }}>{renderActions(item)}</div>
                        </div>
                    </article>
                ))}
            </div>
        )}

        {data && data.total > data.pageSize && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12, marginTop: 12 }}>
                <Button onClick={() => setPage((value) => Math.max(1, value - 1))} disabled={loading || page <= 1}>{t('admin:imageModeration.prevPage')}</Button>
                <span style={meta}>{t('admin:imageModeration.pageInfo', { page, total: totalPages })}</span>
                <Button onClick={() => setPage((value) => Math.min(totalPages, value + 1))} disabled={loading || page >= totalPages}>{t('admin:imageModeration.nextPage')}</Button>
            </div>
        )}

        <AdminBanModal open={!!banTarget} targetUser={banTarget} onClose={() => setBanTarget(null)} onConfirm={ban} />
    </section>;
}
