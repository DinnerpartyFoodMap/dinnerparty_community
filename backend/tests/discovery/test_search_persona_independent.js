'use strict';

// Independent contract test for the public backend persona pass-through. It
// starts a fake private computation service on a random port and injects the
// compile / embed / review / prepareRatings / database seams, so no real
// DeepSeek or vector service is contacted.

const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test, after } = require('node:test');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyuko-persona-independent-'));
Object.assign(process.env, {
    DB_FILE: path.join(directory, 'test.sqlite'),
    LOG_TO_FILE: 'false',
    LOG_TO_CONSOLE: 'false',
    DEEPSEEK_API_KEY: '',
    SILICONFLOW_API_KEY: '',
    SEARCH_PROFILE_WORKER: 'false',
    JWT_SECRET: 'independent-persona-test-secret-0123456789abcdef'
});
delete process.env.NUMERIC_ALGORITHM_SERVICE_URL;
delete process.env.NUMERIC_ALGORITHM_SERVICE_TOKEN;
delete process.env.JOURNEY_ALGORITHM_SERVICE_URL;
delete process.env.JOURNEY_ALGORITHM_SERVICE_TOKEN;

require.cache[require.resolve('../../infrastructure/redis')] = {
    exports: { isReady: () => false }
};

const ai = require('../../infrastructure/aiClients');
const client = require('../../infrastructure/numericAlgorithmClient');
const { searchSemanticPlaces } = require('../../modules/discovery/services/semanticSearch');
const { db, isVectorSearchAvailable } = require('../../infrastructure/database');

const VERSION = 5;
const charLength = (value) => [...value].length;

function emptyPlan(extra = {}) {
    return {
        core: [], soft: [], must_not: [], exclude_tags: [], keywords: [],
        min_cost: null, max_cost: null, ...extra
    };
}

function rankCandidate(id, extra = {}) {
    return {
        id,
        evidence_norm: 1,
        retrieval_norm: 1,
        factual_core: true,
        matched: { core: [], soft: [], keywords: [] },
        review_cost: null,
        ...extra
    };
}

function rankReply(places, candidates, vector = { wanted: false, max: 2 }, counts) {
    return {
        candidates,
        vector,
        counts: counts ?? {
            pool: places.length,
            eligible: places.length,
            with_evidence: candidates.length
        }
    };
}

function writeResult(res, result) {
    if (result && result.__error) {
        const { status, code } = result.__error;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ protocol_version: 1, error: { code, message: 'fixture failure' } }));
        return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ protocol_version: 1, result }));
}

async function serve(t, handler, token) {
    const received = [];
    const server = http.createServer(async (req, res) => {
        const auth = req.headers.authorization || '';
        if (!/^Bearer .+/.test(auth)) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ protocol_version: 1, error: { code: 'unauthorized' } }));
            return;
        }
        if (req.method === 'GET' && req.url === '/v1/capabilities') {
            writeResult(res, await handler('capabilities', null));
            return;
        }
        const match = /^\/v1\/compute\/([a-z]+)$/.exec(req.url || '');
        if (!match) {
            res.writeHead(404);
            res.end();
            return;
        }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const envelope = JSON.parse(raw);
        received.push({ op: match[1], input: envelope.input, request_id: envelope.request_id });
        writeResult(res, await handler(match[1], envelope.input));
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    t.after(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });
    return { url: `http://127.0.0.1:${server.address().port}`, token, received };
}

async function useService(t, handlers = {}) {
    const token = 'fixture-' + randomUUID();
    const service = await serve(t, async (operation, input) => {
        if (operation === 'capabilities') return { search: { profile_version: VERSION } };
        if (handlers[operation]) return handlers[operation](input);
        if (operation === 'searchcompile') return { profile_version: VERSION, plan: emptyPlan() };
        if (operation === 'searchrank') return rankReply(input.places, []);
        if (operation === 'searchorder') return { order: input.items.map(({ id }) => id) };
        throw new Error('unexpected operation ' + operation);
    }, token);
    Object.assign(process.env, {
        JOURNEY_ALGORITHM_SERVICE_URL: service.url,
        JOURNEY_ALGORITHM_SERVICE_TOKEN: token
    });
    return service;
}

function placeRow(id, overrides = {}) {
    return {
        id,
        name: `候选店${id}`,
        category: '其他',
        description: '候选描述',
        latitude: 23.1291,
        longitude: 113.2644,
        per_person_cost: null,
        rating_count: 0,
        rating_average: null,
        rating_negative_count: 0,
        profile_hash: null,
        profile_version: null,
        profile_facts: null,
        profile_inferred: null,
        profile_closed: 0,
        ...overrides
    };
}

function fakeDatabase(rows, distances = {}) {
    return {
        pragma: () => [],
        prepare(sql) {
            if (sql.includes('sqlite_master')) return { get: () => undefined };
            if (sql.includes('FROM Place p')) {
                return { all: () => rows };
            }
            if (sql.includes('FROM place_vectors')) {
                return {
                    all: (_vector, ids) => JSON.parse(ids).map((id) => ({
                        place_id: id,
                        vector_distance: distances[id] ?? 0.1
                    }))
                };
            }
            throw new Error('unexpected SQL: ' + sql);
        }
    };
}

function embedding() {
    return Array.from({ length: ai.EMBEDDING_DIMENSIONS }, (_, index) => Number(index === 0));
}

function accept(batch) {
    return batch.map(() => ({ relevant: true, confidence: 0.8, evidence: '' }));
}

function searchOptions(rows, overrides = {}) {
    return {
        limit: 5,
        database: fakeDatabase(rows),
        prepareRatings: async () => {},
        ...overrides
    };
}

after(() => {
    try {
        db.close();
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('numericAlgorithmClient accepts an old plan and every valid persona field', async (t) => {
    let currentPlan = emptyPlan();
    const service = await useService(t, {
        searchcompile: () => ({ profile_version: VERSION, plan: currentPlan })
    });
    const query = { query: '找店', tags: ['测试分类'] };

    const old = await client.compute('searchcompile', query);
    assert.deepEqual(old.plan, emptyPlan());
    assert.ok(!('prefer' in old.plan));
    assert.ok(!('intent' in old.plan));
    assert.ok(!('vector_text' in old.plan));

    const group = { weight: 0.5, terms: ['量大'], texts: ['大份'] };
    const boundary = [
        ...Array.from({ length: 6 }, () => ({ weight: 1, terms: ['量大'], texts: ['大份'] })),
        { weight: 1, terms: [], texts: [] },
        { weight: 1, terms: [], texts: [] }
    ];
    currentPlan = emptyPlan({
        prefer: boundary,
        intent: '字'.repeat(120),
        vector_text: '检'.repeat(120)
    });
    const valid = await client.compute('searchcompile', query);
    assert.deepEqual(valid.plan.prefer, boundary);
    assert.equal(valid.plan.intent, '字'.repeat(120));
    assert.equal(valid.plan.vector_text, '检'.repeat(120));

    currentPlan = emptyPlan({
        prefer: [group],
        intent: null,
        vector_text: null
    });
    const nullable = await client.compute('searchcompile', query);
    assert.deepEqual(nullable.plan.prefer, [group]);
    assert.equal(nullable.plan.intent, null);
    assert.equal(nullable.plan.vector_text, null);

    assert.equal(service.received.filter(({ op }) => op === 'searchcompile').length, 3);
});

test('numericAlgorithmClient rejects malformed persona fields in a compile result', async (t) => {
    let currentPlan = emptyPlan();
    await useService(t, {
        searchcompile: () => ({ profile_version: VERSION, plan: currentPlan })
    });
    const group = { weight: 1, terms: ['量大'], texts: ['大份'] };
    const cases = [
        ['prefer null', { prefer: null }],
        ['nine groups', { prefer: Array.from({ length: 9 }, () => group) }],
        ['thirteen words', { prefer: [{ weight: 1, terms: Array.from({ length: 7 }, () => '词'), texts: Array.from({ length: 6 }, () => '字') }] }],
        ['weight zero', { prefer: [{ ...group, weight: 0 }] }],
        ['weight over one', { prefer: [{ ...group, weight: 1.1 }] }],
        ['weight string', { prefer: [{ ...group, weight: '1' }] }],
        ['terms not strings', { prefer: [{ ...group, terms: [null] }] }],
        ['texts not array', { prefer: [{ ...group, texts: '大份' }] }],
        ['intent false', { intent: false }],
        ['intent too long', { intent: '字'.repeat(121) }],
        ['vector_text too long', { vector_text: '字'.repeat(121) }],
        ['vector_text array', { vector_text: [] }]
    ];
    for (const [label, extra] of cases) {
        currentPlan = emptyPlan(extra);
        await assert.rejects(client.compute('searchcompile', { query: '找店', tags: [] }), (error) => {
            assert.equal(error.status, 502, label);
            assert.equal(error.code, 'invalid_response', label);
            return true;
        });
    }
});

test('searchSemanticPlaces keeps the full intent in a review query of at most 300 characters', async (t) => {
    const id = 1;
    const rows = [placeRow(id)];
    await useService(t, {
        searchrank: ({ places }) => rankReply(places, [rankCandidate(id)])
    });
    const query = '想'.repeat(300);
    const intent = '另外，' + '想吃份量大的店'.repeat(8) + '（示例设定：测试用说明）';
    assert.ok(charLength(intent) <= 120);
    const reviewed = [];
    const result = await searchSemanticPlaces(query, searchOptions(rows, {
        compile: async () => emptyPlan({ intent }),
        review: async (text, batch) => {
            reviewed.push(text);
            return accept(batch);
        }
    }));
    assert.equal(result.status, 'ok');
    assert.equal(reviewed.length, 1);
    const reviewQuery = reviewed[0];
    assert.ok(charLength(reviewQuery) <= 300);
    assert.ok(reviewQuery.endsWith(`（${intent}）`));
    assert.equal(reviewQuery.split(intent).length - 1, 1);
    const prefixLength = 300 - charLength(intent) - 2;
    assert.equal(reviewQuery, Array.from(query).slice(0, prefixLength).join('') + `（${intent}）`);
});

test('searchSemanticPlaces quotes the original query in the recommendation reason', async (t) => {
    const id = 1;
    const rows = [placeRow(id)];
    await useService(t, {
        searchrank: ({ places }) => rankReply(places, [rankCandidate(id)])
    });
    const query = '想吃点好的';
    const intent = '另外，想吃份量大的店（示例设定：测试用说明）';
    const reviewed = [];
    const result = await searchSemanticPlaces(query, searchOptions(rows, {
        compile: async () => emptyPlan({ intent }),
        review: async (text, batch) => {
            reviewed.push(text);
            return accept(batch);
        }
    }));
    assert.equal(result.status, 'ok');
    assert.equal(reviewed[0], `${query}（${intent}）`);
    assert.match(result.recommendation.reason, new RegExp(query));
    assert.doesNotMatch(result.recommendation.reason, /示例设定/);
    assert.doesNotMatch(result.recommendation.reason, /另外，想吃份量大的店/);
});

test('searchSemanticPlaces exposes prefer, intent and vector_text only through diagnostics', async (t) => {
    const id = 1;
    const rows = [placeRow(id)];
    await useService(t, {
        searchrank: ({ places }) => rankReply(places, [rankCandidate(id)])
    });
    const prefer = [{ weight: 0.5, terms: ['量大'], texts: ['大份'] }];
    const intent = '另外，想吃份量大的店（示例设定：测试用说明）';
    const vectorText = '份量大、能吃饱的店';
    const plan = emptyPlan({ prefer, intent, vector_text: vectorText });
    const compile = async () => plan;

    const publicResult = await searchSemanticPlaces('找家店', searchOptions(rows, {
        compile,
        review: async (_text, batch) => accept(batch)
    }));
    for (const field of ['prefer', 'intent', 'vector_text']) {
        assert.ok(!(field in publicResult), field);
        assert.ok(!(field in publicResult.recommendation), field);
        assert.ok(publicResult.matches.every((match) => !(field in match)), field);
    }
    assert.ok(!('conditions' in publicResult));

    const diagnostic = await searchSemanticPlaces('找家店', searchOptions(rows, {
        compile, includeDiagnostics: true,
        review: async (_text, batch) => accept(batch)
    }));
    for (const field of ['prefer', 'intent', 'vector_text']) {
        assert.ok(!(field in diagnostic), field);
    }
    assert.deepEqual(diagnostic.conditions, {
        core: [], soft: [], must_not: [], keywords: [], prefer, intent, vector_text: vectorText
    });
});

test('searchSemanticPlaces forwards prefer to searchrank and supports plans without persona fields', async (t) => {
    const id = 1;
    const rows = [placeRow(id)];
    let rankedPlan = null;
    await useService(t, {
        searchrank: ({ places, plan }) => {
            rankedPlan = plan;
            return rankReply(places, [rankCandidate(id)]);
        }
    });
    const prefer = [{ weight: 1, terms: ['量大'], texts: ['大份'] }];
    const plan = emptyPlan({ prefer, intent: '另外，想吃份量大的店', vector_text: '份量大' });
    const result = await searchSemanticPlaces('找家店', searchOptions(rows, {
        compile: async () => plan,
        review: async (_text, batch) => accept(batch)
    }));
    assert.equal(result.status, 'ok');
    assert.deepEqual(rankedPlan.prefer, prefer);
    assert.equal(rankedPlan.intent, plan.intent);
    assert.equal(rankedPlan.vector_text, plan.vector_text);

    const reviewed = [];
    const oldPlan = emptyPlan();
    const old = await searchSemanticPlaces('找家店', searchOptions(rows, {
        compile: async () => oldPlan,
        review: async (text, batch) => {
            reviewed.push(text);
            return accept(batch);
        }
    }));
    assert.equal(old.status, 'ok');
    assert.deepEqual(reviewed, ['找家店']);
    assert.ok(!('conditions' in old));
});

test('searchSemanticPlaces adds vector_text to the embedding text when vector fallback runs', async (t) => {
    if (!isVectorSearchAvailable()) return t.skip('sqlite-vec is unavailable');
    t.mock.method(ai, 'hasEmbeddingConfiguration', () => true);
    const rows = [placeRow(1), placeRow(2)];
    await useService(t, {
        searchrank: ({ places }) => rankReply(
            places,
            [rankCandidate(1)],
            { wanted: true, max: 2, eligible_ids: [1, 2] },
            { pool: 2, eligible: 2, with_evidence: 1 }
        )
    });
    const vectorText = '份量大、能吃饱的店';
    let embedded = null;
    const result = await searchSemanticPlaces('想吃点好的', {
        ...searchOptions(rows, {
            compile: async () => emptyPlan({ vector_text: vectorText }),
            embed: async (text) => {
                embedded = text;
                return embedding();
            },
            review: async (_text, batch) => accept(batch)
        })
    });
    assert.equal(result.status, 'ok');
    assert.ok(embedded.includes('想吃点好的'));
    assert.ok(embedded.includes(vectorText));
    assert.match(embedded, /DeepSeek 标准化检索意图/);
    assert.deepEqual(result.recommendations.map(({ place }) => place.id), [1, 2]);
    assert.equal(result.recommendations[1].source, 'vector');
});
