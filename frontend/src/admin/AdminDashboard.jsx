import React, { useMemo, useState } from "react";
import Button from "../components/primitives/Button";
import AdminPlaces from "./AdminPlaces";
import AdminUsers from "./AdminUsers";
import AdminComments from "./AdminComments";
import AdminGeneralUsers from "./AdminGeneralUsers";
import AdminQQWhitelist from "./AdminQQWhitelist";
import AdminQQBindings from "./AdminQQBindings";
import AdminAuditModal from "./AdminAuditModal";
import AdminNotices from "./AdminNotices";
import AdminExhibitions from "./AdminExhibitions";
import AdminSkinCodes from "./AdminSkinCodes";
import AdminFeedback from "./AdminFeedback";
import AdminImageModeration from "./AdminImageModeration";
import { imageModerationOpenCount } from "./imageModerationModel";
import AdminVenues from "./AdminVenues";
import AdminTasteAxes from "./AdminTasteAxes";
import AdminTags from "./AdminTags";
import ScrollableView from "../components/layout/ScrollableView";
import { t } from "../i18n/index.js";
import "./admin.css";

const PERMISSIONS = {
    YUYUKO: ["用户管理", "操作日志", "标记点管理", "场馆", "标签管理", "评论管理", "QQ白名单管理", "公告发布", "皮肤兑换码", "住民反馈"],
    YOUMU: ["普通用户管理", "操作日志", "标记点管理", "场馆", "标签管理", "评论管理", "QQ白名单管理", "公告发布", "住民反馈"],
    KOMACHI: ["普通用户管理", "操作日志", "标记点管理", "场馆", "评论管理", "住民反馈"]
};

// 后台的每个模块默认收起：点标题展开。第一次展开时才挂载（这时才请求数据），之后收起只是隐藏，保留填写的内容
function AdminSection({ title, style, children }) {
    const [open, setOpen] = useState(false);
    const [mounted, setMounted] = useState(false);
    return (
        <section style={style}>
            <button
                type="button"
                aria-expanded={open}
                onClick={() => { setOpen((value) => !value); setMounted(true); }}
                style={{
                    width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
                    padding: '6px 4px', border: 0, background: 'transparent', color: 'var(--color-text-primary)',
                    fontSize: 16, fontWeight: 700, cursor: 'pointer', textAlign: 'left'
                }}
            >
                <span>{title}</span>
                <span className="material-symbols-outlined" aria-hidden="true">{open ? 'expand_less' : 'expand_more'}</span>
            </button>
            {mounted && <div className="fm-admin-section__body" hidden={!open} style={{ marginTop: 8 }}>{children}</div>}
        </section>
    );
}

export default function AdminDashboard({ user, token, backendUrl, onBackHome, onOpenPlace, onLogout, onRequireAuth }) {
    const level = user && user.admin_level ? user.admin_level : null;
    const perms = level ? (PERMISSIONS[level] || []) : [];
    const [auditOpen, setAuditOpen] = useState(false);

    const canManagePlaces = useMemo(() => perms.includes("标记点管理"), [perms]);
    const canManageUsers = useMemo(() => perms.includes("用户管理"), [perms]);
    const canManageComments = useMemo(() => perms.includes("评论管理"), [perms]);
    const canManageGeneralUsers = useMemo(() => perms.includes("普通用户管理"), [perms]);
    const canManageQQWhitelist = useMemo(() => perms.includes("QQ白名单管理"), [perms]);
    const canManageAnnouncements = useMemo(() => perms.includes("公告发布"), [perms]);
    const canViewAudit = useMemo(() => perms.includes("操作日志"), [perms]);
    // 后端独立权限 manage_skin_codes，仅 YUYUKO。
    const canManageSkinCodes = useMemo(() => perms.includes("皮肤兑换码"), [perms]);
    // 后端权限 manage_feedback，三个等级都有。
    const canManageFeedback = useMemo(() => perms.includes("住民反馈"), [perms]);
    // 场馆请求走 manage_places：能改地点的人才决定场馆落到哪个点。
    const canManageVenues = useMemo(() => perms.includes("场馆"), [perms]);
    // 后端独立权限 manage_tags，只有 YUYUKO、YOUMU（小町没有）。
    const canManageTags = useMemo(() => perms.includes("标签管理"), [perms]);

    const rootStyle = { height: "100%", minHeight: 0, background: 'var(--color-bg-base)', padding: 20, boxSizing: "border-box", color: 'var(--color-text-primary)' };
    const containerStyle = { maxWidth: 960, margin: "0 auto" };
    const headerRow = { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 };
    const cardStyle = { background: 'var(--color-bg-surface)', borderRadius: 'var(--radius-lg)', padding: 16, border: '1px solid var(--color-border)' };
    const panelStyle = { marginTop: 18, background: 'var(--color-bg-surface)', padding: 12, borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)' };

    return (
        <ScrollableView as="main" style={rootStyle}>
            <div style={containerStyle}>
                <div className="fm-legacy-page-heading" style={{ ...headerRow, marginTop: 50 }}>
                    <h2 style={{ margin: 0 }}>{t('admin:dashboard.title')}</h2>
                </div>

                <div className="fm-page-card" style={cardStyle}>
                    <div style={{ marginBottom: 8 }}><strong>{t('admin:dashboard.currentUser')}</strong>{user ? user.username : "-"}</div>
                    <div style={{ marginBottom: 10 }}><strong>{t('admin:dashboard.adminLevel')}</strong>{level || t('admin:dashboard.regularUser')}</div>

                    {level ? (
                        <div>
                            <div style={{ marginBottom: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                {canViewAudit && (
                                    <Button onClick={() => setAuditOpen(true)}>{t('admin:dashboard.viewAudit')}</Button>
                                )}
                            </div>
                        </div>
                    ) : (
                        <div style={{ color: 'var(--color-danger)' }}>{t('admin:dashboard.notAdmin')}</div>
                    )}
                </div>

                {/* 用户管理面板 */}
                {canManageUsers && (
                    <AdminSection title={t('admin:dashboard.sections.users')} style={panelStyle}>
                        <AdminUsers backendUrl={backendUrl} token={token} user={user} onRequireAuth={onRequireAuth} />
                    </AdminSection>
                )}

                {/* 普通用户管理面板 */}
                {canManageGeneralUsers && (
                    <AdminSection title={t('admin:dashboard.sections.generalUsers')} style={panelStyle}>
                        <AdminGeneralUsers backendUrl={backendUrl} token={token} user={user} onRequireAuth={onRequireAuth} />
                    </AdminSection>
                )}

                {/* 标记点管理面板 */}
                {canManagePlaces && (
                    <AdminSection title={t('admin:dashboard.sections.places')} style={panelStyle}>
                        <AdminPlaces backendUrl={backendUrl} token={token} user={user} onRequireAuth={onRequireAuth} onOpenPlace={onOpenPlace} />
                    </AdminSection>
                )}

                {/* 图片违规检测：阿里云 OSS 违规检测回调的结果，manage_places */}
                {canManagePlaces && (
                    <AdminSection title={imageModerationOpenCount(user)
                        ? t('admin:dashboard.sectionWithCount', { title: t('admin:dashboard.sections.imageModeration'), count: imageModerationOpenCount(user) })
                        : t('admin:dashboard.sections.imageModeration')} style={panelStyle}>
                        <AdminImageModeration backendUrl={backendUrl} user={user} onOpenPlace={onOpenPlace} />
                    </AdminSection>
                )}

                {canManageVenues && (
                    <AdminSection title={t('admin:dashboard.sections.venues')} style={panelStyle}>
                        <AdminVenues backendUrl={backendUrl} />
                    </AdminSection>
                )}

                {canManageTags && (
                    <AdminSection title={t('admin:dashboard.sections.tags')} style={panelStyle}>
                        <AdminTags backendUrl={backendUrl} />
                    </AdminSection>
                )}

                {canManagePlaces && (
                    <AdminSection title={t('admin:dashboard.sections.tasteAxes')} style={panelStyle}>
                        <AdminTasteAxes backendUrl={backendUrl} />
                    </AdminSection>
                )}

                {/* QQ白名单管理面板 */}
                {canManageQQWhitelist && (
                    <AdminSection title={t('admin:dashboard.sections.qqWhitelist')} style={panelStyle}>
                        <AdminQQWhitelist backendUrl={backendUrl} token={token} user={user} onRequireAuth={onRequireAuth} />
                    </AdminSection>
                )}

                {/* QQ 机器人绑定（openid ↔ QQ 号）：与白名单同为 manage_invites */}
                {canManageQQWhitelist && (
                    <AdminSection title={t('admin:dashboard.sections.qqBindings')} style={panelStyle}>
                        <AdminQQBindings backendUrl={backendUrl} />
                    </AdminSection>
                )}

                {/* 公告发布面板 */}
                {canManageAnnouncements && (
                    <AdminSection title={t('admin:dashboard.sections.notices')} style={panelStyle}>
                        <AdminNotices backendUrl={backendUrl} token={token} user={user} onRequireAuth={onRequireAuth} />
                    </AdminSection>
                )}

                {canManageAnnouncements && (
                    <AdminSection title={t('admin:dashboard.sections.exhibitions')} style={panelStyle}>
                        <AdminExhibitions backendUrl={backendUrl} />
                    </AdminSection>
                )}

                {canManageSkinCodes && (
                    <AdminSection title={t('admin:dashboard.sections.skinCodes')} style={panelStyle}>
                        <AdminSkinCodes backendUrl={backendUrl} />
                    </AdminSection>
                )}

                {canManageFeedback && (
                    <AdminSection title={t('admin:dashboard.sections.feedback')} style={panelStyle}>
                        <AdminFeedback backendUrl={backendUrl} />
                    </AdminSection>
                )}

                {/* 评论管理面板（评论功能暂不开放） */}
                {/*canManageComments && (
                    <div style={panelStyle}>
                        <AdminComments backendUrl={backendUrl} token={token} user={user} onRequireAuth={onRequireAuth} />
                    </div>
                )*/}
            </div>
            <AdminAuditModal open={auditOpen} onClose={() => setAuditOpen(false)} backendUrl={backendUrl} token={token} />
        </ScrollableView>
    );
}
