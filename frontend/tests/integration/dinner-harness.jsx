import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DinnerCreatePage, DinnerDetailPage, DinnerListPage } from '../../src/dinners/DinnerPages';
import { MotionProvider } from '../../src/motion/MotionProvider';
import { OverlayHost } from '../../src/components/overlay/OverlayHost';
import MotionSurface from '../../src/components/overlay/MotionSurface';
import { ConfirmProvider } from '../../src/components/feedback/Confirm';
import { TipsProvider } from '../../src/components/feedback/Tips';
import '../../src/styles/tokens.css';
import NativeDinnerHost from '../../src/dinners/NativeDinnerHost';
import { registerPlugin } from '@capacitor/core';
import { rememberPrivacyChoice } from '../../src/platform/privacyConsent';
rememberPrivacyChoice('accepted');

const native = window.__DINNER_NATIVE = { responses: [], updates: [], closed: [] };
let resolveOpen;
registerPlugin('NativeDinner', { web: {
    async addListener(_name, callback) { native.listener = callback; return { remove: async () => { native.listener = null; } }; },
    open(options) { native.options = options; return new Promise(resolve => { resolveOpen = resolve; }); },
    async update(options) {
        native.updates.push(options);
        if (native.failRestore && options.mapPicker === false) throw new Error('restore failed');
    },
    async respond(response) { native.responses.push(response); },
    async close({ id }) { native.closed.push(id); resolveOpen?.({ id, action: 'back' }); }
} });

// 地图是外部边界，保留公共选点器的 open / 返回 / 标记选择约定。
function MapPicker({ open, onPickPlace, onClose }) {
    return <MotionSurface show={open} portal preset="sheet" overlay={{ onClose, modal: true, kind: 'map-picker', label: '测试地图' }}
        style={{ position: 'absolute', inset: 0, background: 'var(--color-bg-base)', padding: 24 }}>
        <div data-testid="map-picker">
            <button onClick={() => onPickPlace({ id: 42, name: '地图标记面馆' })}>选择地图标记</button>
            <button onClick={onClose}>取消选点</button>
        </div>
    </MotionSurface>;
}

function Harness() {
    const [view, setView] = useState({ screen: 'create', user: 'organizer' });
    useEffect(() => { window.__DINNER_OPEN = setView; }, []);
    const common = { backendUrl: '', token: window.__DINNER_USERS[view.user]?.token, mapPicker: view.screen === 'create-real' ? undefined : MapPicker };
    // 举报：意见反馈是外部边界，记下预填内容
    const onOpenFeedback = prefill => { window.__DINNER_FEEDBACK = [...(window.__DINNER_FEEDBACK || []), prefill]; };
    return <div style={{ height: '100vh' }}>
        {view.screen === 'native' ? <NativeDinnerHost {...common} dinnerId={view.id} currentUserId={window.__DINNER_USERS[view.user]?.id} onOpenFeedback={onOpenFeedback}
            onBack={() => setView({ ...view, screen: 'detail' })} onUnavailable={() => setView({ ...view, screen: 'detail' })} />
            : view.screen.startsWith('create') ? <DinnerCreatePage {...common} isAuth onBackList={() => setView({ ...view, screen: 'list' })} onCreated={item => setView({ ...view, screen: 'detail', id: item.id })} />
            : view.screen === 'list' ? <DinnerListPage onGoCreate={() => setView({ ...view, screen: 'create' })} onOpenDetail={id => setView({ ...view, screen: 'detail', id })} />
                : <DinnerDetailPage {...common} dinnerId={view.id} dinnerKey={view.key || ''} initialProposal={view.proposal || ''} currentUserId={window.__DINNER_USERS[view.user]?.id}
                    onOpenPlace={(placeId, origin) => { window.__DINNER_OPENED_PLACES = [...(window.__DINNER_OPENED_PLACES || []), [placeId, origin]]; }}
                    onOpenFeedback={onOpenFeedback}
                    onBackList={() => setView({ ...view, screen: 'list' })} />}
    </div>;
}

createRoot(document.getElementById('root')).render(<MotionProvider><OverlayHost><TipsProvider><ConfirmProvider><Harness /></ConfirmProvider></TipsProvider></OverlayHost></MotionProvider>);
