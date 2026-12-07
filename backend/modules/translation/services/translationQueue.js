'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { restoreLineBreaks } = require('./translationText');

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

class TranslationQueue {
    constructor({ store, complete, model, timeoutMs, retryMs, maxQueued }) {
        Object.assign(this, { store, complete, model, timeoutMs, retryMs, maxQueued });
        this.jobs = new Map();
        this.queue = [];
        this.queued = 0;
        this.active = 0;
    }

    async submit(req, segments, metrics) {
        const hashes = [...segments.keys()];
        const existing = new Map(hashes.map(hash => [hash, this.jobs.get(hash)]));
        const { values, revision } = await this.store.read(hashes);
        const owner = { active: 0 };
        const fresh = new Map();
        let reservations;

        // A reservation is visible before the asynchronous quota check. A waiting
        // request can claim rejected work under its own quota after that check.
        do {
            reservations = [];
            fresh.clear();
            for (const [hash, segment] of segments) {
                if (segment.job) continue;
                const text = this.store.cachedSince(hash, revision) || values.get(hash);
                const failure = this.store.failure(hash);
                const job = this.jobs.get(hash) || existing.get(hash);
                if (text || failure) segment.job = { result: text ? { text } : failure };
                else if (job?.accepted) segment.job = job;
                else if (job && job.accepted === null) reservations.push(job.admission.promise);
                else fresh.set(hash, segment);
            }
            if (reservations.length) await Promise.all(reservations);
        } while (reservations.length);

        if (this.queued + fresh.size > this.maxQueued) return { code: 'translation_busy' };
        const jobs = Array.from(fresh, ([hash, segment]) => ({
            hash, segment, owner, accepted: null, admission: deferred(), done: deferred()
        }));
        for (const job of jobs) this.jobs.set(job.hash, job);
        this.queued += jobs.length;

        const retryAfter = jobs.length ? await this.store.consume(req, jobs.length) : 0;
        for (const job of jobs) {
            job.accepted = !retryAfter;
            if (job.accepted) {
                job.segment.job = job;
                this.queue.push(job);
            } else {
                this.jobs.delete(job.hash);
                this.queued--;
            }
            job.admission.resolve();
        }
        if (retryAfter) return { code: 'translation_limited', retryAfter };
        metrics.started = jobs.length;
        this.pump();
        await Promise.all(Array.from(segments.values(), segment => segment.job.done?.promise));
        return {};
    }

    pump() {
        while (this.active < 6) {
            const index = this.queue.findIndex(job => job.owner.active < 3);
            if (index === -1) return;
            const [job] = this.queue.splice(index, 1);
            this.queued--;
            this.active++;
            job.owner.active++;
            this.run(job).catch(() => {});
        }
    }

    async run(job) {
        try {
            job.result = await this.translate(job.segment);
        } catch {
            job.result = {};
        } finally {
            job.done.resolve();
            this.active--;
            job.owner.active--;
            this.pump();
        }
        try {
            if (job.result.text) await this.store.save(job.hash, job.result.text);
            else this.store.saveFailure(job.hash, job.result);
        } finally {
            this.jobs.delete(job.hash);
        }
    }

    async translate({ prompt, shortPrompt, source, language }) {
        let current = prompt;
        let transientRetry = false;
        const statuses = new Set();
        for (;;) {
            let response;
            try {
                response = await this.complete(current, { model: this.model, timeoutMs: this.timeoutMs });
                statuses.add(200);
            } catch (error) {
                const status = error?.httpStatus;
                if (Number.isInteger(status)) statuses.add(status);
                const transient = status === 429 || (status >= 500 && status < 600)
                    || (!status && error?.code !== 'upstream_invalid_json');
                if (!transient || transientRetry) return { statuses, limited: status === 429 };
                transientRetry = true;
                await delay(this.retryMs);
                continue;
            }
            const text = typeof response?.text === 'string' ? response.text.trim() : '';
            if (language.valid(text, source, response?.finishReason)) return { text: restoreLineBreaks(source, text), statuses };
            if (current === shortPrompt) return { statuses };
            current = shortPrompt;
        }
    }
}

module.exports = { TranslationQueue };
