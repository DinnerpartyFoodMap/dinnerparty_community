// 口味分类管理页顶部的状态（网页 AdminTasteAxes 与 iOS 原生后台共用）：未知的店为什么是未知
// （没判断过 / 模型判断不了 / 店的内容改了等重判），以及模型分类上次成功、失败的时间和原因（如余额不足）。
import { t } from '../i18n/index.js';

function formatTime(value) {
    if (!value) return '';
    const date = new Date(`${String(value).replace(' ', 'T')}Z`);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

/** 返回 [{ id, text, tone }]；老后端没有这些字段时为空数组 */
export function tasteAxesStatusLines(data) {
    const lines = [];
    const reasons = data?.reasons;
    if (reasons && typeof reasons === 'object') {
        lines.push({
            id: 'reasons',
            text: t('admin:tasteAxes.reasons', {
                neverTried: reasons.never_tried || 0,
                modelEmpty: reasons.model_empty || 0,
                stale: reasons.stale || 0
            })
        });
    }
    const classifier = data?.classifier;
    if (classifier && typeof classifier === 'object') {
        const failedLater = classifier.last_error_at && (!classifier.last_success_at
            || String(classifier.last_error_at) > String(classifier.last_success_at));
        if (failedLater) {
            lines.push({ id: 'error', tone: 'danger', text: t('admin:tasteAxes.classifierError', { time: formatTime(classifier.last_error_at), error: classifier.last_error || '' }) });
        } else if (classifier.last_success_at) {
            lines.push({ id: 'success', text: t('admin:tasteAxes.classifierOk', { time: formatTime(classifier.last_success_at) }) });
        }
    }
    return lines;
}
