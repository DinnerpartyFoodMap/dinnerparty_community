import { useEffect, useState } from 'react';
import * as Api from '../../api/client';
import { t } from '../../i18n/index.js';
import { commentProblemText, commentSubmitPlan, normalizeComment } from '../placeComments';
import { ratingFailureText } from '../ratingActions';
import { ratingTierFor, tierLabel } from '../rating';

// iOS 原生表单只在打开时拿一次数据：评价第一次加载时最多等这么久再打开（之后照常打开，评价空着可选）
const RATING_WAIT_MS = 3000;

/**
 * 评论表单（复用编辑地点的面板：网页 ManagePanel 的评论模式、iOS 原生地点表单的 comment 模式）。
 * 只有评论和评价两项：评论可以不写（只留评价），评价必选；打开时预填自己的评论，评价在自己点选之前一直跟着已保存的评价
 * （评价比表单晚加载完也会补上）。提交按 commentSubmitPlan：评价有变化先走原有评价接口（单票与每日配额照旧），
 * 再保存评论；清空了已有评论就删除它（网页先确认，原生自己确认）；什么都没改不发请求。评论先经初筛，公开前只有自己看得到。
 *   place：当前地点；comments：usePlaceComments 的结果；rating：usePlaceRating 的结果；myScore：自己当前的评价
 *   notify(text, tone)：结果提示（网页 toast）；confirm：网页删除前的确认框（useConfirm）
 * submit / remove 返回 { ok, message }，原生表单把 message 显示在自己的提示框里。
 */
export default function usePlaceCommentForm({ backendUrl, token, place, comments, rating, myScore, notify, confirm }) {
    const [form, setForm] = useState(null);
    const placeId = place && place.isMarked !== false ? place.id : null;
    const open = !!form && form.placeId === placeId && form.token === token;
    const mine = comments.mine;
    const savedScore = Number.isInteger(myScore) ? myScore : null;
    const update = (patch) => setForm((current) => (current ? { ...current, ...patch } : current));

    // 评价的状态，规则与评价面板相同：次数用完且这家今天没评过时只能选当前的评价
    const ratingLoading = !!rating.loading && !rating.data;
    const ratingFailed = !rating.data && !rating.loading && !!rating.error;
    const quota = rating.data?.quota;
    const quotaExhausted = !!(quota && quota.remaining <= 0 && !quota.place_counted);
    const waiting = open && ratingLoading && !form.waitExpired;
    const score = open ? (form.ratingTouched ? form.rating : savedScore) : null;

    useEffect(() => {
        if (!waiting) return undefined;
        const timer = setTimeout(() => update({ waitExpired: true }), RATING_WAIT_MS);
        return () => clearTimeout(timer);
    }, [waiting]);

    const openForm = () => {
        if (placeId == null) return;
        setForm({
            placeId,
            token,
            content: mine?.content || '',
            original: mine ? mine.content : null,
            rating: null,
            ratingTouched: false,
            ratingMissing: false,
            waitExpired: false,
            commentId: mine?.id ?? null,
            status: mine?.status || null,
            submitting: false,
            message: ''
        });
    };
    const close = () => setForm(null);

    const fail = (message) => {
        update({ submitting: false, message });
        return { ok: false, message };
    };

    // values 缺省为网页表单的草稿；iOS 原生表单传入 { content, rating }，并且已经自己确认过清空（confirmed）
    const submit = async (values, { confirmed = false } = {}) => {
        if (!open || form.submitting) return { ok: false, message: '' };
        const content = normalizeComment(values ? values.content : form.content);
        const chosen = values ? values.rating : score;
        const commentId = form.commentId;
        const plan = commentSubmitPlan({ content, score: chosen, myScore: savedScore, original: commentId != null ? form.original : null });
        if (plan.action === 'invalid') {
            const message = commentProblemText(plan.problem);
            if (plan.problem !== 'rating') return fail(message);
            update({ ratingMissing: true, message: '' });
            return { ok: false, message };
        }
        if (plan.action === 'none') {
            setForm(null);
            notify?.(t('map:placeComments.form.unchanged'));
            return { ok: true };
        }
        if (plan.action === 'clear' && !confirmed && confirm
            && !(await confirm(t('map:placeComments.form.clearTitle'), { destructive: true, confirmLabel: t('map:placeComments.form.clearConfirm') }))) {
            return { ok: false, message: '' };
        }
        update({
            content,
            ...(Number.isInteger(chosen) ? { rating: chosen, ratingTouched: true } : null),
            ratingMissing: false,
            submitting: true,
            message: ''
        });
        if (plan.rateFirst) {
            try {
                await rating.submit(chosen);
            } catch (error) {
                if (error?.status === 429) rating.reload();
                return fail(ratingFailureText(error));
            }
        }
        if (plan.action === 'rating') {
            setForm(null);
            notify?.(t('map:rating.panel.saved', { tier: tierLabel(ratingTierFor(chosen)) }), 'success');
            return { ok: true };
        }
        if (plan.action === 'clear') {
            try {
                await Api.deletePlaceComment(backendUrl, token, commentId);
            } catch (error) {
                const message = error.message || error;
                return fail(plan.rateFirst
                    ? t('map:placeComments.form.deleteFailedAfterRating', { message })
                    : t('map:placeComments.form.deleteFailed', { message }));
            }
            setForm(null);
            await comments.reload();
            notify?.(plan.rateFirst ? t('map:placeComments.form.cleared') : t('map:placeComments.form.deleted'), 'success');
            return { ok: true };
        }
        let saved;
        try {
            saved = await Api.savePlaceComment(backendUrl, token, placeId, content);
        } catch (error) {
            const message = error.message || error;
            return fail(plan.rateFirst
                ? t('map:placeComments.form.failedAfterRating', { message })
                : t('map:placeComments.form.failed', { message }));
        }
        setForm(null);
        await comments.reload();
        notify?.(saved?.comment?.status === 'visible' ? t('map:placeComments.form.published') : t('map:placeComments.form.submitted'), 'success');
        return { ok: true };
    };

    // 网页先确认（confirmFirst）；iOS 原生表单已经自己确认过
    const remove = async ({ confirmFirst = false } = {}) => {
        if (!open || form.submitting || form.commentId == null) return { ok: false, message: '' };
        if (confirmFirst && confirm && !(await confirm(t('map:placeComments.form.deleteTitle'), { destructive: true, confirmLabel: t('common:action.delete') }))) {
            return { ok: false, message: '' };
        }
        update({ submitting: true, message: '' });
        try {
            await Api.deletePlaceComment(backendUrl, token, form.commentId);
        } catch (error) {
            return fail(t('map:placeComments.form.deleteFailed', { message: error.message || error }));
        }
        setForm(null);
        await comments.reload();
        notify?.(t('map:placeComments.form.deleted'), 'success');
        return { ok: true };
    };

    // 评价下方的一行：加载中 / 加载失败 / 次数用完（网页加载失败时另有重试）
    const ratingNote = waiting ? t('map:rating.panel.loading')
        : ratingFailed ? t('map:rating.panel.loadFailed', { message: rating.error })
        : quotaExhausted ? t('map:rating.panel.quotaExhausted', { limit: quota.limit })
        : '';

    return {
        open,
        // iOS 原生表单等评价加载完（或等满 RATING_WAIT_MS）再打开，打开时的快照里才有自己的评价
        ready: open && !waiting,
        form: open ? { ...form, rating: score } : null,
        ratingState: { note: ratingNote, failed: ratingFailed, saved: savedScore, retry: rating.reload },
        /** 这一档能不能点：提交中、评价还在加载，或次数用完时除当前评价外都不能点 */
        tierDisabled: (tier) => !open || form.submitting || waiting || (quotaExhausted && tier !== savedScore),
        openForm,
        close,
        setContent: (content) => update({ content, message: '' }),
        setRating: (tier) => update({ rating: tier, ratingTouched: true, ratingMissing: false, message: '' }),
        submit,
        remove
    };
}
