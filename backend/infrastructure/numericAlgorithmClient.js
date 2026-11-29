const {randomUUID}=require('node:crypto');
const OPERATIONS=new Set(['preference','vectormean','ratingweights','ratingweightspage','ratingsummary','ratingview','personalaverages','ratingsort','evidence','ratingestimate','ratingpredict','listrank','modelcontract','ratingquality']);
const SEARCH_TIMEOUTS = new Map([
    ['searchprofile', 240_000], ['searchcompile', 30_000], ['searchrank', 15_000], ['searchorder', 5_000]
]);
for (const operation of SEARCH_TIMEOUTS.keys()) OPERATIONS.add(operation);
const MAX_INPUT=32*1024*1024,MAX_OUTPUT=1024*1024;
function failure(status=503,code='unavailable') {return Object.assign(new Error(status===409?'数据已变化，请重试':'计算服务暂不可用，请稍后重试'),{status,publicMessage:status===409?'数据已变化，请重试':'计算服务暂不可用，请稍后重试',code});}
function configuration(){
    try{const raw=String(process.env.NUMERIC_ALGORITHM_SERVICE_URL||process.env.JOURNEY_ALGORITHM_SERVICE_URL||'').trim(),token=String(process.env.NUMERIC_ALGORITHM_SERVICE_TOKEN||process.env.JOURNEY_ALGORITHM_SERVICE_TOKEN||'');const u=new URL(raw);
        if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash||!token||token.length>4096||/[\s\x00-\x1f\x7f]/.test(token))throw Error();
        return {url:u.href.replace(/\/+$/,''),token};}catch{return null;}
}
function invalid(){throw failure(502,'invalid_response');}
const integer=n=>Number.isSafeInteger(n)&&n>=0;
let capabilityCache=null;
async function capabilities(){
    const config=configuration();if(!config)return null;
    const key=config.url+'|'+config.token;
    if(capabilityCache?.key===key&&Date.now()<capabilityCache.until)return capabilityCache.value;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),3000);
    try{const response=await fetch(`${config.url}/v1/capabilities`,{signal:controller.signal,redirect:'error',headers:{Authorization:`Bearer ${config.token}`,Accept:'application/json'}});
        if(!response.ok||!/^application\/json\b/i.test(response.headers.get('content-type')||''))throw Error();
        const data=await response.json(),model=data.bootstrap_model??data.result?.bootstrap_model;
        const value=model?.status==='ready'&&['research_bootstrap','research_full_nonchain'].includes(model.method)&&typeof model.model_id==='string'&&/^[a-f0-9]{64}$/.test(model.model_hash)?model:null;
        capabilityCache={key,value,until:Date.now()+5000};return value;
    }catch{return null;}finally{clearTimeout(timer);}
}
let searchCapabilityCache = null;
const profileVersion = (value) => integer(value) && value > 0;

async function searchCapabilities() {
    const config = configuration();
    if (!config) return null;
    const key = config.url + '|' + config.token;
    if (searchCapabilityCache?.key === key && Date.now() < searchCapabilityCache.until) {
        return searchCapabilityCache.value;
    }
    try {
        const response = await fetch(config.url + '/v1/capabilities', {
            signal: AbortSignal.timeout(3000), redirect: 'error',
            headers: { Authorization: 'Bearer ' + config.token, Accept: 'application/json' }
        });
        if (!response.ok || !/^application\/json\b/i.test(response.headers.get('content-type') || '')) return null;
        const { protocol_version, result } = await response.json();
        if (protocol_version !== 1 || !profileVersion(result?.search?.profile_version)) return null;
        const value = { profile_version: result.search.profile_version };
        searchCapabilityCache = { key, value, until: Date.now() + 5000 };
        return value;
    } catch {
        return null;
    }
}

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const strings = (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string');
const unit = (value) => Number.isFinite(value) && value >= 0 && value <= 1;
const cost = (value) => value === null || Number.isFinite(value) && value >= 0;
const optionalPlanText = (value) => value === undefined || value === null
    || typeof value === 'string' && [...value].length <= 120;

function validPreferences(groups) {
    return groups === undefined || Array.isArray(groups) && groups.length <= 8
        && groups.every((group) => record(group) && unit(group.weight) && group.weight > 0
            && strings(group.terms) && strings(group.texts))
        && groups.reduce((total, { terms, texts }) => total + terms.length + texts.length, 0) <= 12;
}

function validateSearch(operation, result, input) {
    if (!record(result)) invalid();
    const { profile_version, model, results, plan, candidates, vector, counts, order } = result;
    if (operation === 'searchprofile') {
        const allowed = new Set(input.places.map(({ id }) => id));
        if (!profileVersion(profile_version) || typeof model !== 'string' || !model.trim()
            || unique(results, (row) => row?.id, allowed).length !== allowed.size) invalid();
        for (const { status, facts, inferred, closed } of results) {
            if (typeof closed !== 'boolean' || !['done', 'invalid'].includes(status)) invalid();
            if (status === 'invalid') {
                if (facts !== null || inferred !== null || closed) invalid();
                continue;
            }
            if (!record(facts) || !record(inferred) || !record(facts.evidence)
                || !Object.values(facts.evidence).every((quote) => typeof quote === 'string')
                || !['food', 'meals', 'scenes', 'features'].every((field) => strings(facts[field]) && strings(inferred[field]))
                || !strings(facts.dishes) || !cost(facts.cost_mentioned) || facts.closed !== closed) invalid();
        }
    } else if (operation === 'searchcompile') {
        if (!profileVersion(profile_version) || !record(plan) || !Array.isArray(plan.core)
            || !plan.core.every((group) => strings(group) && group.length > 0)
            || !['soft', 'must_not', 'exclude_tags', 'keywords'].every((field) => strings(plan[field]))
            || !plan.exclude_tags.every((tag) => input.tags.includes(tag))
            || !validPreferences(plan.prefer) || !optionalPlanText(plan.intent) || !optionalPlanText(plan.vector_text)
            || !cost(plan.min_cost) || !cost(plan.max_cost)
            || (plan.min_cost !== null && plan.max_cost !== null && plan.min_cost > plan.max_cost)) invalid();
    } else if (operation === 'searchrank') {
        const allowed = new Set(input.places.map(({ id }) => id));
        const ids = unique(candidates, (row) => row?.id, allowed);
        if (!record(counts) || counts.pool !== allowed.size || !integer(counts.eligible) || !integer(counts.with_evidence)
            || counts.eligible > counts.pool || counts.with_evidence > counts.eligible || ids.length > counts.with_evidence
            || !record(vector) || typeof vector.wanted !== 'boolean' || !integer(vector.max) || !vector.max) invalid();
        if (vector.wanted || vector.eligible_ids !== undefined) {
            const eligible = new Set(unique(vector.eligible_ids, (id) => id, allowed));
            if (eligible.size !== counts.eligible || ids.some((id) => !eligible.has(id))) invalid();
        }
        for (const row of candidates) {
            if (!unit(row.evidence_norm) || !unit(row.retrieval_norm) || typeof row.factual_core !== 'boolean'
                || !cost(row.review_cost) || !record(row.matched)
                || !['core', 'soft', 'keywords'].every((field) => strings(row.matched[field]))) invalid();
        }
    } else if (operation === 'searchorder') {
        const allowed = new Set(input.items.map(({ id }) => id));
        if (unique(order, (id) => id, allowed).length !== allowed.size) invalid();
    }
    return result;
}

function vector(value,width=4){
    if(typeof value!=='string'||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))invalid();
    const b=Buffer.from(value,'base64');if(b.length!==1024*width)invalid();
    for(let p=0;p<b.length;p+=width)if(!Number.isFinite(width===4?b.readFloatLE(p):b.readDoubleLE(p)))invalid();
    return b;
}
function validatePreference(r,i){
    if(!r||!['empty','pending','unavailable','ready'].includes(r.status)||r.dimensions!==1024||r.algorithm_version!==2||typeof r.model!=='string'||!integer(r.source_place_count)||!integer(r.vector_place_count)||r.vector_place_count>r.source_place_count||!Number.isFinite(r.total_weight)||r.total_weight<0||!integer(r.updated_at))invalid();
    if(i&&(r.updated_at!==i.as_of_ms||r.input_revision!==i.input_revision||r.model!==i.model))invalid();
    if(r.status==='empty'&&(r.source_place_count!==0||r.vector_place_count!==0||r.total_weight!==0))invalid();
    if(r.status!=='empty'&&r.source_place_count===0)invalid();
    if(r.vector_place_count===0&&r.total_weight!==0||r.vector_place_count>0&&r.total_weight<=0)invalid();
    if(r.status==='unavailable'&&r.vector_place_count!==0)invalid();
    if(r.status==='ready'){const b=vector(r.vector_b64);let sq=0;for(let p=0;p<b.length;p+=4)sq+=b.readFloatLE(p)**2;if(Math.abs(Math.sqrt(sq)-1)>1e-5||!r.vector_place_count)invalid();}else if(r.vector_b64!==null)invalid();
}
function validateSummary(r){
    if(!r||!integer(r.count)||!r.distribution||![1,2,3,4].every(k=>integer(r.distribution[k]))||[1,2,3,4].reduce((n,k)=>n+r.distribution[k],0)!==r.count)invalid();
    if(r.count===0){if(r.average!==null||r.tier!==null)invalid();}else if(!Number.isFinite(r.average)||r.average<1||r.average>4||![1,2,3,4].includes(r.tier))invalid();
}
function unique(rows,key,allowed){if(!Array.isArray(rows))invalid();const ids=rows.map(key);if(new Set(ids).size!==ids.length||allowed&&ids.some(id=>!allowed.has(id)))invalid();return ids;}
function validate(op,r,i={}){
    if(SEARCH_TIMEOUTS.has(op))return validateSearch(op,r,i);
    if(!r||typeof r!=='object')invalid();
    if(i.calibration_policy!==undefined&&r.calibration_policy!==i.calibration_policy)invalid();
    if(i.text_evidence_policy!==undefined&&(r.text_evidence_policy!==i.text_evidence_policy||r.text_evidence_mode!==i.text_evidence_mode))invalid();
    if(['ratingestimate','ratingpredict','listrank'].includes(op)&&r.config_version!==i.config_version)invalid();
    if(i.model_hash!==undefined&&r.model_hash!==i.model_hash)invalid();
    if(op==='modelcontract'){
        if(r.config_version!==i.config_version||!r.feature_orders||typeof r.feature_contract!=='object'||!r.feature_contract)invalid();
        for(const order of Object.values(r.feature_orders))if(!Array.isArray(order)||order.length>512||order.some(key=>typeof key!=='string'||/chain|name_match/i.test(key)))invalid();
    }
    if(op==='ratingquality'){
        if(r.config_version!==i.config_version||r.quality_method!=='additive_shrinkage'||!Number.isFinite(r.global_average)||r.global_average<1||r.global_average>4)invalid();
        const ids=new Set(i.ratings.map(x=>x.place_id));if(unique(r.qualities,x=>x.place_id,ids).length!==ids.size)invalid();
        for(const row of r.qualities)if(!Number.isFinite(row.average)||row.average<1||row.average>4||!integer(row.evidence_count))invalid();
        if(!Array.isArray(r.rater_biases)||r.rater_biases.some(row=>!Number.isFinite(row.bias)||!integer(row.history_count)))invalid();
    }
    if(op==='ratingestimate'){
        if(r.estimate_schema_version!==1||r.source_policy_version!==i.source_policy_version||r.config_hash!==i.estimator_config.config_hash||['research_bootstrap','research_full_nonchain'].includes(i.estimator_config.method)&&r.model_hash!==i.estimator_config.config_hash)invalid();
        const allowed=new Set(i.place_ids);if(unique(r.estimates,x=>x.place_id,allowed).length!==allowed.size)invalid();
        const bootstrap=['research_bootstrap','research_full_nonchain'].includes(i.estimator_config.method),priors=new Map((i.priors||[]).map(x=>[x.place_id,x.prior_version]));
        for(const row of r.estimates){
            if(!integer(row.evidence_count)||row.prior_version!==(bootstrap?i.config_version:priors.get(row.place_id))||row.evidence_status!==(row.evidence_count?'sufficient':'insufficient'))invalid();
            const evidence=i.ratings.filter(x=>x.place_id===row.place_id);
            if(row.evidence_count!==evidence.length||[1,2,3,4].some(score=>row.distribution?.[score]!==evidence.filter(x=>x.score===score).length))invalid();
            validateSummary({count:row.evidence_count,average:row.average,tier:row.average===null?null:Math.round(row.average),distribution:row.distribution});
            if(bootstrap){const risk=row.risk;if(!Number.isFinite(row.prior_average)||row.prior_average<1||row.prior_average>4||!risk||risk.model_version!==i.config_version||risk.status!==(row.evidence_count?'ready':'insufficient')||!Number.isFinite(risk.threshold)||risk.threshold<0||risk.threshold>1||typeof risk.flagged!=='boolean'||row.evidence_count&&(!Number.isFinite(risk.probability)||risk.probability<0||risk.probability>1)||!row.evidence_count&&(risk.probability!==null||risk.flagged))invalid();}
        }
    }
    if(op==='ratingpredict'){
        const allowed=new Set(i.estimates.map(x=>x.place_id));if(unique(r.predictions,x=>x.place_id,allowed).length!==allowed.size)invalid();
        for(const row of r.predictions){const n=i.viewer_history.filter(x=>x.place_id!==row.place_id).length,base=i.estimates.find(x=>x.place_id===row.place_id);
            const bootstrap=Number.isFinite(base.prior_average),method=i.model_method==='research_full_nonchain'?'research_full_nonchain_viewer_bias':bootstrap?'research_bootstrap_viewer_bias':'public_estimate_viewer_bias';
            if(row.history_count!==n||row.method!==method||row.status!==(base.average===null?'insufficient':n?'ready':'cold_start')||!bootstrap&&base.average===null&&row.average!==null||(base.average!==null||bootstrap)&&(!Number.isFinite(row.average)||row.average<1||row.average>4))invalid();}
    }
    if(op==='listrank'){
        const allowed=new Set(i.candidates.map(x=>x.place_id));if(unique(r.ranked,x=>x.place_id,allowed).length!==allowed.size)invalid();
        for(const row of r.ranked){const candidate=i.candidates.find(x=>x.place_id===row.place_id);if(!Number.isFinite(row.ranking_score)||!Number.isFinite(row.choice_boost)||row.choice_boost<0||row.choice_boost>(i.bonuses_by_choice_rank?.[0]??0.3)||row.ranking_score!==candidate.predicted_rating+row.choice_boost||row.choice_rank!==null&&(!integer(row.choice_rank)||row.choice_rank<1)||row.choice_score!==null&&row.choice_score!==undefined&&!Number.isFinite(row.choice_score))invalid();}
    }
    if(op==='preference')validatePreference(r,i);
    if(op==='vectormean'){if(!integer(r.count))invalid();vector(r.sum,8);if(r.count)vector(r.mean,8);else if(r.mean!==null)invalid();}
    if(op==='ratingsummary'){const allowed=i.place_ids?new Set(i.place_ids):null;const ids=unique(r.summaries,x=>x.place_id,allowed);if(allowed&&ids.length!==allowed.size)invalid();r.summaries.forEach(validateSummary);}
    if(op==='ratingview'){
        validateSummary(r.summary);
        if(r.personalized!==null&&(!r.personalized||!Number.isFinite(r.personalized.average)||r.personalized.average<1||r.personalized.average>4||![1,2,3,4].includes(r.personalized.tier)||!integer(r.personalized.matched_raters)||r.personalized.matched_raters<1||!integer(r.personalized.rater_count)||r.personalized.rater_count<2||r.personalized.matched_raters>r.personalized.rater_count))invalid();
        if(r.viewer_preference){if(!i.viewer_input)invalid();validatePreference(r.viewer_preference,i.viewer_input);}
        if(i.viewer_input&&!r.viewer_preference)invalid();
    }
    if(op==='ratingweights'||op==='ratingweightspage'){
        const users=i.users?new Set(i.users.filter(x=>!x.is_banned).map(x=>x.id)):null;
        const ids=unique(r.reputations,x=>x.user_id,users);if(users&&!r.ticket&&ids.length!==users.size)invalid();
        for(const row of r.reputations)for(const key of ['beta','gamma','weight','contribution','evidence','agreement','rating_count'])if(!Number.isFinite(row[key])||row[key]<0)invalid();
        for(const row of r.reputations)if(!(row.beta>0)||!(row.gamma>0)||!(row.weight>0)||!integer(row.rating_count))invalid();
        const keys=i.ratings?new Set(i.ratings.map(x=>`${x.place_id}|${x.user_id}`)):null;
        const weights=unique(r.rating_weights,x=>`${x.place_id}|${x.user_id}`,keys);if(keys&&!r.ticket&&weights.length!==keys.size)invalid();for(const row of r.rating_weights)if(!(row.weight>0)||!Number.isFinite(row.weight))invalid();
        if(r.ticket&&(typeof r.ticket!=='string'||!integer(r.reputation_count)||!integer(r.rating_count)||r.next&&(!integer(r.next.user_offset)||!integer(r.next.rating_offset))))invalid();
    }
    if(op==='personalaverages'){unique(r.averages,x=>x.place_id,new Set((i.ratings||[]).map(x=>x.place_id)));for(const p of r.averages)if(!Number.isFinite(p.average)||p.average<1||p.average>4)invalid();}
    if(op==='ratingsort'){const allowed=new Set((i.places||[]).map(x=>x.id));if(unique(r.ranked,x=>x.place_id,allowed).length!==allowed.size)invalid();for(const row of r.ranked)if(!Number.isFinite(row.score)||row.score<1||row.score>4)invalid();}
    if(op==='evidence'&&![r.accepted,r.excluded,r.deduplicated].every(integer))invalid();
    return r;
}
async function compute(operation,input,{signal,requestId=randomUUID(),timeoutMs=SEARCH_TIMEOUTS.get(operation)??10000}={}){
    if(!OPERATIONS.has(operation))throw failure(400,'invalid_input');const config=configuration();if(!config)throw failure();
    const maxOutput=operation==='modelcontract'?4*MAX_OUTPUT:MAX_OUTPUT;
    const context={contract_version:1,dataset_id:process.env.ALGORITHM_DATASET_ID||'primary',snapshot_id:randomUUID(),input_revision:0,as_of_ms:Date.now(),purpose:'operation',...input};
    const search=SEARCH_TIMEOUTS.has(operation);
    const body=JSON.stringify({request_id:requestId,input:search?input:context});if(Buffer.byteLength(body)>(operation==='ratingweights'?128*1024*1024:MAX_INPUT))throw failure(413,'payload_too_large');
    const controller=new AbortController(),abort=()=>controller.abort();if(signal?.aborted)throw failure(503,'aborted');signal?.addEventListener('abort',abort,{once:true});const timer=setTimeout(abort,timeoutMs);
    try{
        const response=await fetch(`${config.url}/v1/compute/${operation}`,{method:'POST',redirect:'error',signal:controller.signal,headers:{Authorization:`Bearer ${config.token}`,'Content-Type':'application/json',Accept:'application/json'},body});
        if(!/^application\/json\b/i.test(response.headers.get('content-type')||'')||Number(response.headers.get('content-length'))>maxOutput){await response.body?.cancel();invalid();}
        const reader=response.body?.getReader();if(!reader)invalid();const parts=[];let length=0;
        try{for(;;){const {done,value}=await reader.read();if(done)break;length+=value.length;if(length>maxOutput){await reader.cancel();invalid();}parts.push(Buffer.from(value));}}finally{reader.releaseLock();}
        let data;try{data=JSON.parse(Buffer.concat(parts).toString('utf8'));}catch{invalid();}
        if(search&&data?.protocol_version!==1)invalid();
        if(search&&!response.ok){
            const code=data.error?.code;
            if(code==='model_output_truncated')throw failure(502,code);
            if(response.status===429)throw failure(429,'rate_limited');
            throw failure(503,code==='upstream_unavailable'?code:'unavailable');
        }
        if(!response.ok)throw failure(response.status===409?409:response.status===429?429:503,data.error?.code||'unavailable');
        if(data.protocol_version!==1||!data.result)invalid();const result=data.result;
        if(search)return validate(operation,result,input);
        for(const key of ['contract_version','dataset_id','snapshot_id','input_revision','as_of_ms'])if(result[key]!==context[key])invalid();
        return validate(operation,result,context);
    }catch(error){if(error.publicMessage)throw error;throw failure(503,controller.signal.aborted?'timeout':'unavailable');}
    finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
}
async function computeRatingWeights(input,options={}){
    const context={contract_version:1,dataset_id:process.env.ALGORITHM_DATASET_ID||'primary',snapshot_id:randomUUID(),input_revision:0,as_of_ms:Date.now(),...input};
    const first=await compute('ratingweights',context,options);if(!first.ticket)return first;
    const users=new Set(context.users.filter(x=>!x.is_banned).map(x=>x.id));if(first.reputation_count!==users.size||first.rating_count!==context.ratings.length)invalid();
    const result={...first,reputations:[...first.reputations],rating_weights:[...first.rating_weights]};let cursor=first.next,steps=0;
    while(cursor){if(++steps>100)invalid();const next=await compute('ratingweightspage',{...context,users:undefined,ratings:undefined,places:undefined,profiles:undefined,favorites:undefined,requests:undefined,ticket:first.ticket,...cursor},options);
        if(next.ticket!==first.ticket||next.reputation_count!==first.reputation_count||next.rating_count!==first.rating_count)invalid();
        result.reputations.push(...next.reputations);result.rating_weights.push(...next.rating_weights);if(next.next&&next.next.user_offset<=cursor.user_offset&&next.next.rating_offset<=cursor.rating_offset)invalid();cursor=next.next;
    }
    delete result.ticket;delete result.next;return validate('ratingweights',result,context);
}
module.exports={compute,computeRatingWeights,configuration,capabilities,searchCapabilities,validate,failure};
