import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import UserProfilePage from '../../src/profile/UserProfilePage';
import { MotionProvider } from '../../src/motion/MotionProvider';
import { OverlayHost } from '../../src/components/overlay/OverlayHost';
import { ConfirmProvider } from '../../src/components/feedback/Confirm';
import { TipsProvider } from '../../src/components/feedback/Tips';
import { applyThemeColors, resolveThemePrimary, resolveThemeSecondary } from '../../src/theme/theme';
import '../../src/styles/tokens.css';

applyThemeColors(resolveThemePrimary({}), resolveThemeSecondary({}));
function Harness() {
    const config = window.__PROFILE_CONFIG;
    const [viewer, setViewer] = useState({ userId: config.target.id, token: config.token });
    useEffect(() => { window.__PROFILE_VIEW = setViewer; }, []);
    return viewer.userId ? <UserProfilePage backendUrl="" token={viewer.token} userId={viewer.userId} currentUser={viewer.token ? config.actor : null}
        onBack={() => {}} onOpenCommunity={() => { window.__PROFILE_COMMUNITY_OPENED = true; }}
        onRequireAuth={() => { window.__PROFILE_LOGIN_REQUESTED = true; }} /> : <div data-testid="profile-closed" />;
}
createRoot(document.getElementById('root')).render(<MotionProvider><OverlayHost><TipsProvider><ConfirmProvider><Harness /></ConfirmProvider></TipsProvider></OverlayHost></MotionProvider>);
