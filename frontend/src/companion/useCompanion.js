import { useEffect, useRef, useState } from 'react';
import { fetchCompanionState } from '../skins/skinApi';
import { DEFAULT_COMPANION } from './defaultCompanion.js';

export { DEFAULT_COMPANION } from './defaultCompanion.js';
// fed_at 上次投喂、adopted_at 领养时间（底栏小伙伴的饿 / 饱，见 companionBehavior.js）
const DEFAULT = { active: DEFAULT_COMPANION, satiety: 0, owned: [], fed_at: null, adopted_at: null, preview: null };
// 还不知道当前角色：不画任何角色，免得先出来饭桶再换成别的；读取失败时才用默认的饭桶
const PENDING = { ...DEFAULT, pending: true };

export function useCompanion(backendUrl, token) {
    const [data, setData] = useState(null);
    const generation = useRef(0);
    const update = (state) => {
        generation.current += 1;
        setData({ token, state });
    };

    useEffect(() => {
        if (!token) return undefined;
        const controller = new AbortController();
        const refresh = () => {
            const current = ++generation.current;
            fetchCompanionState(backendUrl, token, { signal: controller.signal }).then((state) => {
                if (!controller.signal.aborted && generation.current === current) setData({ token, state });
            }).catch(() => {
                if (!controller.signal.aborted) setData((known) => (known?.token === token ? known : { token, state: DEFAULT }));
            });
        };
        refresh();
        window.addEventListener('foodmap:companion-fed', refresh);
        window.addEventListener('focus', refresh);
        return () => {
            controller.abort();
            window.removeEventListener('foodmap:companion-fed', refresh);
            window.removeEventListener('focus', refresh);
        };
    }, [backendUrl, token]);

    return { state: data?.token === token ? data.state : PENDING, update };
}
