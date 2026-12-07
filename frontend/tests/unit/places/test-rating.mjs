// 地点评价纯逻辑与请求封装：npm run test:rating
import assert from 'node:assert/strict';
import { localeText } from '../../support/locale-text.mjs';
import {
    RATING_TIERS, tierForAverage, ratingTierFor, isAvoidedPlace, summaryText, summaryFromPlace, formatAverage
} from "../../../src/places/rating.js";
import { fetchPlaceRating, savePlaceRating, withdrawPlaceRating } from "../../../src/api/client.js";

// 四档从高到低，每档都有文案
assert.deepEqual(RATING_TIERS.map((tier) => tier.score), [4, 3, 2, 1]);
assert.ok(RATING_TIERS.every((tier) => tier.label && tier.hint && !tier.label.includes('map:')));

// 平均分取最接近的一档，正好一半取较好的一档（与后端 ratingTier 一致）
assert.equal(tierForAverage(null), null);
assert.equal(tierForAverage(undefined), null);
assert.equal(tierForAverage(''), null);
assert.equal(tierForAverage(1.49).score, 1);
assert.equal(tierForAverage(1.5).score, 2);
assert.equal(tierForAverage(2.49).score, 2);
assert.equal(tierForAverage(2.5).score, 3);
assert.equal(tierForAverage(3.5).score, 4);
assert.equal(tierForAverage(4).score, 4);
assert.equal(ratingTierFor(5), null);
assert.equal(formatAverage(3.25), '3.3');

// 社区避雷标签保留警示，不被模型或高分覆盖。
assert.equal(isAvoidedPlace({ category: '快餐, 避雷' }), true, 'legacy rows without rating fields keep the tag rule');
assert.equal(isAvoidedPlace({ category: '快餐, 避雷', rating_count: 0, rating_average: null }), true);
assert.equal(isAvoidedPlace({ category: '快餐, 避雷', rating_count: 4, rating_average: 3.1 }), true);
assert.equal(isAvoidedPlace({ category: '不避雷', rating_count:0 }),false,'match the exact category token');
assert.equal(isAvoidedPlace({ category: '火锅', rating_count: 1, rating_average: 2, rating_negative_count: 1 }), true);
assert.equal(isAvoidedPlace({ category: '小吃', rating_count: 2, rating_average: 2.1, rating_negative_count: 1 }), false, 'an even split is not a warning, whatever the average');
assert.equal(isAvoidedPlace({ category: '火锅', rating_count: 3, rating_average: 2.49, rating_negative_count: 1 }), false);
assert.equal(isAvoidedPlace({ category: '火锅', rating_count: 0, rating_average: null, rating_negative_count: 0 }), false);
assert.equal(isAvoidedPlace({category:'火锅',rating_count:3,rating_average:2.67,rating_negative_count:2}),true,'a negative majority stays visible before model scores arrive');
assert.equal(isAvoidedPlace(null), false);


assert.deepEqual(summaryFromPlace({ rating_count: 3, rating_average: 2.6667 }), { count: 3, average: 2.6667 });
assert.deepEqual(summaryFromPlace({}), { count: 0, average: null });
assert.equal(summaryText({ count: 3, average: 2.6667 }), localeText('map:rating.summary.text', {
    tier: localeText('map:rating.tier.aboveAverage'), average: '2.7', count: 3
}));
assert.equal(summaryText({ count: 0, average: null }), localeText('map:rating.summary.none'));

// 请求封装：游客不带凭证；保存/撤回带凭证；失败时保留后端报错与状态码
const originalFetch = globalThis.fetch;
const requests = [];
try {
    let reply = { ok: true, status: 200, json: async () => ({ summary: { count: 0 } }) };
    globalThis.fetch = async (...args) => { requests.push(args); return reply; };
    await fetchPlaceRating('https://example.test', 7);
    assert.equal(requests[0][0], 'https://example.test/api/ratings/places/7');
    assert.equal(requests[0][1].headers, undefined, 'guests must not send an empty token');
    assert.equal(requests[0][1].cache, 'no-store');
    await fetchPlaceRating('https://example.test', 7, { token: 'tk' });
    assert.equal(requests[1][1].headers.Authorization, 'Bearer tk');
    await savePlaceRating('https://example.test', 'tk', 7, 3);
    assert.equal(requests[2][1].method, 'PUT');
    const submitted=JSON.parse(requests[2][1].body);
    assert.equal(submitted.score,3);assert.equal(submitted.confirm,true);assert.match(submitted.request_id,/^[A-Za-z0-9_-]{16,80}$/);
    await withdrawPlaceRating('https://example.test', 'tk', 7);
    assert.equal(requests[3][1].method, 'DELETE');
    reply = { ok: false, status: 429, json: async () => ({ error: '今天已经评价了 10 家店，明天再来吧' }) };
    await assert.rejects(savePlaceRating('https://example.test', 'tk', 8, 4), (error) => error.status === 429 && /10 家店/.test(error.message));
} finally {
    globalThis.fetch = originalFetch;
}

console.log('rating tests passed');

const { ratingDisplay } = await import('../../../src/places/rating.js');
const {ratingPlaceForViewer}=await import('../../../src/places/rating.js');
const preloaded={rating_count:1,rating_average:3,rating_viewer_id:'alice',predicted_rating:{active:true,status:'ready',average:3.7}};
assert.equal(ratingDisplay(null,ratingPlaceForViewer(preloaded,'alice')).personal.average,3.7,'owner sees already preloaded prediction without waiting for detail');
for(const viewer of ['bob',null,undefined])assert.equal(ratingDisplay(null,ratingPlaceForViewer(preloaded,viewer)).personal,null,'stale owner score never appears after account switch/logout');
assert.equal(ratingDisplay(null,ratingPlaceForViewer({...preloaded,rating_viewer_id:undefined},'alice')).personal,null,'unscoped old payloads require detail refresh');
assert.equal(ratingDisplay({summary:{count:1,average:3},prediction:{active:true,average:3,status:'cold_start'}},null).personal,null,'cold start must not masquerade as individual prediction');
const raw = { summary: { count: 9, average: 1, distribution: {1:9} }, personalized: { average: 2.2 }, estimate: { active:true, average:3.2, evidence_count:2, distribution:{3:2} }, prediction:{active:true,average:3.6,status:'ready'} };
assert.equal(ratingDisplay(raw).summary.count,2);
assert.deepEqual(ratingDisplay(raw).summary.distribution,{3:2});
assert.equal(ratingDisplay(raw).personal.kind,'prediction');
for(const source of ['user','create','migration']){
    const mine={score:2,source};
    assert.equal(ratingDisplay({...raw,mine}).personal,null,'actual ratings suppress predictions regardless of origin');
    assert.deepEqual(ratingDisplay({...raw,mine}).mine,mine);
    const saved={...preloaded,rating_mine:mine};
    assert.equal(ratingDisplay(null,ratingPlaceForViewer(saved,'alice')).personal,null,'preloads must not flash predictions on a rated place');
    for(const viewer of ['bob',null])assert.equal(ratingDisplay(null,ratingPlaceForViewer(saved,viewer)).mine,null,'own rating is scoped to its response owner');
    assert.equal(ratingDisplay({...raw,mine:null},saved).personal.kind,'prediction','withdrawal overrides an old cached own rating');
}
assert.equal(ratingDisplay({...raw,prediction:{active:false,average:4}}).personal.kind,'legacy');
assert.equal(ratingDisplay({...raw,estimate:{...raw.estimate,active:false}}).summary.average,1);
const retainedPlace={rating_count:1,rating_average:3,rating_estimate:{active:true,evidence_count:0,average:null}};
assert.deepEqual(ratingDisplay(null,retainedPlace).summary,{count:1,average:3},'map keeps stored default ratings when an estimate has no qualifying votes');
assert.deepEqual(ratingDisplay({summary:{count:1,average:3},estimate:retainedPlace.rating_estimate}).summary,{count:1,average:3},'detail panel preserves the same fallback');
assert.equal(isAvoidedPlace({rating_count:9,rating_average:1,rating_negative_count:9,rating_estimate:raw.estimate}),true);
assert.equal(ratingDisplay({...raw,prediction:{active:true,average:null,status:'insufficient'}}).personal,null);

// The low-tail model adds a hint, never a third score or a permanent avoidance flag.
const flaggedRisk = { status:'ready', flagged:true, probability:0.8, threshold:0.6, model_version:'test-v1' };
assert.deepEqual(ratingDisplay({...raw,estimate:{...raw.estimate,risk:flaggedRisk}}).risk,flaggedRisk);
assert.equal(ratingDisplay({...raw,estimate:{...raw.estimate,active:false,risk:flaggedRisk}}).risk,null);
assert.equal(ratingDisplay({...raw,estimate:{...raw.estimate,risk:{...flaggedRisk,status:'insufficient'}}}).risk,null);
assert.equal(ratingDisplay({...raw,estimate:{...raw.estimate,risk:{...flaggedRisk,flagged:false}}}).risk,null);
assert.equal(ratingDisplay(null,{rating_estimate:raw.estimate,rating_risk:{...flaggedRisk,active:true}}).risk.flagged,true);
assert.equal(ratingDisplay({...raw,estimate:{...raw.estimate,risk:flaggedRisk}}).personal.average,3.6);
assert.equal(isAvoidedPlace({rating_count:3,rating_average:3.2,rating_risk:{...flaggedRisk,active:true}}),false);

// 地图标记：公共快照不带任何请求头（CDN 缓存、App 里不发预检），个人叠加带 token 且不缓存
try {
    const sent=[];
    globalThis.fetch=async(url,options={})=>{sent.push({url:new URL(url),options});return {ok:true,status:200,json:async()=>({own:[],hidden_ids:[]})};};
    const {fetchPlaceOverlay,fetchPlace}=await import('../../../src/api/client.js');
    const {MarkerTileSource}=await import('../../../src/map/markerTiles.js');
    await new MarkerTileSource({backendUrl:'https://example.test'}).refresh({force:true}).catch(()=>{});
    assert.equal(sent[0].url.href,'https://example.test/places/tiles/manifest');
    assert.equal(sent[0].options.headers,undefined);
    assert.equal(sent[0].options.cache,undefined,'tile manifest uses the normal HTTP cache');
    await fetchPlaceOverlay('https://example.test','tk');
    assert.equal(sent[1].url.pathname,'/places/overlay');
    assert.equal(sent[1].options.headers.Authorization,'Bearer tk');
    assert.equal(sent[1].options.cache,'no-store');
    await fetchPlace('https://example.test',7,{token:'tk',cache:'no-cache'});
    assert.equal(sent[2].url.pathname,'/places/7');
    assert.equal(sent[2].options.cache,'no-cache');
    await fetchPlace('https://example.test',7,{token:'tk'});
    assert.equal('cache' in sent[3].options,false);
} finally {globalThis.fetch=originalFetch;}
