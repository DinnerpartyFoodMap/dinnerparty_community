import { useEffect, useRef } from 'react';
import { NativeMapPickerController } from './nativeMapPicker';
import { nativeMapAppearance } from './nativeMapView';
import { DEFAULT_CENTER, readSavedMapView } from './utils';
import { useMotionPolicy } from '../motion/MotionProvider';
import { isDarkMode, nativeThemeColors } from '../theme/theme';
import { t } from '../i18n/index.js';

const DARK_STYLES = ['amap://styles/dark', 'amap://styles/darkblue', 'amap://styles/grey', 'amap://styles/night'];
const LIGHT_STYLES = ['amap://styles/light', 'amap://styles/normal', 'amap://styles/night', 'amap://styles/default'];

/** 原生选点页的固定文案（会随状态变化的文案由控制器在页面状态里下发） */
export function nativeMapPickerLabels({ allowExternal = true } = {}) {
    return {
        close: t('common:action.close'),
        searchPlaceholder: allowExternal ? t('map:nativePicker.searchPlaceholder') : t('map:nativePicker.searchPlaceholderPlaces'),
        clearSearch: t('map:nativePicker.clearSearch'),
        locate: t('map:nativePicker.locate'),
        locating: t('map:nativePicker.locating'),
        pickedTitle: t('map:nativePicker.pickedTitle'),
        pickedEmpty: t('map:ui.pickedEmpty'),
        remove: t('map:nativePicker.remove'),
        pinLabel: t('map:nativePicker.pinLabel')
    };
}

/** 与首页地图相同的样式选择（本机保存的地图设置，属于当前明暗的样式组时才用）→ MapKit 外观 */
function pickerAppearance() {
    const dark = isDarkMode();
    const base = dark ? DARK_STYLES : LIGHT_STYLES;
    let style = null;
    try {
        const saved = JSON.parse(window.localStorage.getItem('map_settings') || 'null');
        style = saved?.[dark ? 'map_style_dark' : 'map_style_light'] || (base.includes(saved?.map_style) ? saved.map_style : null);
    } catch (e) { /* 没有设置 */ }
    return nativeMapAppearance(style || base[0], dark);
}

/**
 * FullScreenMapPicker 在 iOS 上的原生实现：open 变为 true 时弹出原生选点页，变为 false 或卸载时收起。
 * 原生页不可用时调用 onFallback，由 FullScreenMapPicker 换成网页选点器。
 */
export default function NativeMapPickerHost({ open, title, mode, allowExternal, center, backendUrl, token, pickedPlaces,
    onPickPlace, onPickPoint, onRemovePickedPlace, onClose, onFallback }) {
    const policy = useMotionPolicy();
    const latest = useRef(null);
    latest.current = { title, mode, allowExternal, center, pickedPlaces, glass: policy?.nativeGlass !== false,
        onPickPlace, onPickPoint, onRemovePickedPlace, onClose, onFallback };
    const controllerRef = useRef(null);

    useEffect(() => {
        if (!open) return undefined;
        const props = latest.current;
        const saved = readSavedMapView();
        const controller = new NativeMapPickerController({
            backendUrl,
            token,
            mode: props.mode,
            allowExternal: props.allowExternal,
            title: props.title,
            center: props.center,
            initialView: saved ? { lng: saved.lng, lat: saved.lat, zoom: Math.min(saved.zoom, 18) } : { lng: DEFAULT_CENTER[0], lat: DEFAULT_CENTER[1], zoom: 16 },
            pickedPlaces: props.pickedPlaces,
            appearance: pickerAppearance(),
            theme: { ...nativeThemeColors(), dark: isDarkMode() },
            glass: props.glass,
            labels: nativeMapPickerLabels({ allowExternal: props.allowExternal && props.mode !== 'place' }),
            callbacks: {
                onPickPlace: (place) => latest.current.onPickPlace?.(place),
                onPickPoint: (point) => latest.current.onPickPoint?.(point),
                onRemovePickedPlace: (place) => latest.current.onRemovePickedPlace?.(place),
                onClose: () => latest.current.onClose?.(),
                onFallback: (error) => latest.current.onFallback?.(error)
            }
        });
        controllerRef.current = controller;
        void controller.start();
        return () => {
            if (controllerRef.current === controller) controllerRef.current = null;
            void controller.close();
        };
    }, [open, backendUrl, token]);

    useEffect(() => {
        controllerRef.current?.setPickedPlaces(pickedPlaces);
    }, [pickedPlaces]);

    return null;
}
