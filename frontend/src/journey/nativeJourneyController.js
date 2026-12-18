// 日记 · 同好原生页的网页侧控制器：页面模型由这里构建，所有请求、草稿与权限仍由网页执行。
// 原生只显示 rows / form / calendar / images，并把动作、筛选、表单值与照片回传这里。
// 地图选点与分享画布属于工具流程，交回现有网页界面；其余页面均在原生 SwiftUI 中呈现。
import { t, tx } from '../i18n/index.js';
import { copyText } from '../platform/share.js';
import { buildPublicUrl } from '../platform/runtimeConfig.js';
import { deleteLocalCompose, deleteLocalDraft, listLocalComposes, loadLocalDraft, saveLocalDraft } from '../platform/localDraftStore.js';
import { getTokenUserId } from '../platform/credentialStore.js';
import { nativePageLabels } from '../platform/nativePageLabels.js';
import { createNativePageEvents } from '../platform/nativePageEvents.js';
import { diaryReportPrefill } from '../feedback/feedbackTypes.js';
import { ContentTranslation, diaryTexts, translateDiary } from '../translation/contentTranslation.js';
import { fetchTranslation } from '../translation/translationApi.js';

const MAX_PHOTOS = 12;
const COMPOSER_TEXT_LIMIT = 12000;
const STOP_PHOTO_LIMIT = 12;
const TIMER_KEYS = new Set();

const newId = () => globalThis.crypto?.randomUUID?.() || `native_${Date.now()}_${Math.random().toString(36).slice(2)}`;
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function formatDay(value) {
  if (!value) return t('journey:shared.noDate');
  if (value === today()) return t('journey:shared.today');
  const [y, m, d] = value.split('-').map(Number);
  return y === new Date().getFullYear() ? t('journey:shared.monthDay', { m, d }) : t('journey:shared.fullDate', { y, m, d });
}

function formatRange(start, end) {
  return !end || end === start ? formatDay(start) : `${formatDay(start)} – ${formatDay(end)}`;
}

function centerLabel(center) {
  if (!center) return '';
  return center.name || t('journey:shared.selectedMapLocation');
}

function newDocument(date = today()) {
  return {
    title: t('journey:reviewUtils.defaultTitle'),
    start_date: date,
    end_date: date,
    summary: '',
    stops: [],
    entry_media_ids: [],
    media_meta: {},
    intended_visibility: 'public'
  };
}

function newStop(patch = {}) {
  return {
    id: newId(),
    name: t('journey:stopCard.pendingShop'),
    note: '',
    lng: null,
    lat: null,
    place_id: null,
    address: '',
    source: 'manual',
    confirmed: false,
    visit_status: 'visited',
    at: '',
    mood: '',
    media_ids: [],
    expenses: [],
    excerpts: [],
    excerpt_edited: '',
    ...patch
  };
}

function hasContent(payload, mediaIds) {
  return !!(String(payload.text || '').trim() || mediaIds.length);
}

function monthRange(month) {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(y, m, 0).getDate();
  return [`${month}-01`, `${month}-${String(last).padStart(2, '0')}`];
}

function shiftMonth(month, delta) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function base64Blob(value) {
  try {
    const text = value.includes(',') ? value.slice(value.indexOf(',') + 1) : value;
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: 'image/jpeg' });
  } catch (error) {
    return null;
  }
}

function excerptText(stop) {
  if (stop.excerpt_edited) return stop.excerpt_edited;
  return (stop.excerpts || []).map((item) => item.text).join(t('journey:reviewUtils.excerptSeparator'));
}

/**
 * 控制器：维护原生页面栈与素材/草稿状态；每次动作返回新的页面模型。
 * onUpdate(page) 用于生成任务等异步进度；onClose() 结束原生页。
 */
export function createNativeJourneyController({
  backendUrl,
  token,
  user,
  onClose,
  onOpenPlace,
  onOpenFeedback,
  onShowMap,
  onOpenShare,
  onRequireAuth,
  onUpdate
}) {
  const timers = new Map();
  let stack = [];
  let composerCache = new Map();
  let review = null;
  let generation = new Map();
  let share = null;
  let capabilities = null;
  // 页面栈、按钮表和推送给原生的页面都只在这条队列里按事件到达顺序改（见 nativePageEvents.js）
  const events = createNativePageEvents({
    level: () => stack.length,
    save: () => [...stack],
    restore: (saved) => { stack = saved; }
  });
  // 正在看的公开日记与它的「显示翻译」；原生动作 20 秒超时，所以译文由 onUpdate 推过去
  let publicDiary = null;
  const diaryTranslation = new ContentTranslation({
    request: (options) => fetchTranslation(backendUrl, { token, ...options }),
    onChange: () => {
      events.push(
        () => (publicDiary && stack[stack.length - 1]?.params === publicDiary.params ? publicDiaryPage() : null),
        onUpdate
      ).catch(() => {});
    }
  });
  // 合并预览的顺序规则与支出选择（同一组日记之间保留）
  let merge = null;
  const userId = getTokenUserId(token);
  const calendarState = { month: today().slice(0, 7), day: '', search: '', tab: '' };

  // 建页面的读请求在用户已经返回时中止；keep：读完还要接着写的，或者不在处理事件时读的，不中止
  async function api(path, { keep = false, ...options } = {}) {
    const headers = {
      ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      Authorization: `Bearer ${token}`,
      ...options.headers
    };
    const signal = keep || options.method ? undefined : events.signal;
    const res = await fetch(`${backendUrl}${path}`, { signal, ...options, headers });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401) onRequireAuth?.();
      throw Object.assign(new Error(data.error || t('journey:feedback.requestFailed', { status: res.status })), { status: res.status, code: data.code, details: data.details });
    }
    return data;
  }

  function action(title, run, options = {}) {
    const id = events.register('a', run);
    const result = { id, title, tone: options.tone || '', kind: options.kind || 'action' };
    if (options.confirm) result.confirm = options.confirm;
    // 打开下一级页面：原生立即推入占位页，不等请求
    if (options.push) result.push = true;
    return result;
  }

  function registerForm({ title = '', message = '', fields, submitTitle, openTitle = '', handler }) {
    const id = events.register('f', handler);
    return {
      id,
      title,
      message,
      submitId: id,
      submitTitle,
      openTitle: openTitle || submitTitle,
      cancelTitle: t('common:action.cancel'),
      fields
    };
  }

  function formAction(title, build) {
    const id = events.register('a', async () => ({ form: build() }));
    return { id, title, kind: 'action' };
  }

  function clearTimers() {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    diaryTranslation.stop();
  }

  function basePage(id, title, options = {}) {
    return {
      id: `${id}-${newId()}`,
      title,
      subtitle: options.subtitle || '',
      canGoBack: options.canGoBack !== false,
      // 入口是第 0 级，之后每 go 一页深一级（原生据此推入 / 原地刷新 / 退回）
      level: options.canGoBack === false ? 0 : stack.length,
      labels: nativePageLabels(),
      closeTitle: t('common:action.close'),
      backTitle: t('common:action.back'),
      searchPlaceholder: options.searchPlaceholder || '',
      searchValue: options.searchValue || '',
      tabs: options.tabs || [],
      selectedTab: options.selectedTab || '',
      sections: options.sections || [],
      buttons: options.buttons || [],
      pagerText: '',
      pagerPrev: '',
      pagerNext: '',
      empty: options.empty || '',
      message: options.message || '',
      error: options.error || '',
      loading: !!options.loading,
      // 原生自绘页面（图文生成、日历）的数据
      ...(options.custom ? { custom: options.custom } : {})
    };
  }

  /** 建当前这一级的新一版页面 */
  async function build(type, params = {}) {
    events.begin();
    return pageFor(type, params);
  }

  function pageFor(type, params) {
    switch (type) {
      case 'address': return addressPage(params);
      case 'merge': return mergePage(params);
      case 'entry': return entryPage();
      case 'composer': return composerPage(params);
      case 'generation': return generationPage(params);
      case 'review': return reviewPage(params);
      case 'shop': return shopPage(params);
      case 'duplicates': return duplicatesPage();
      case 'calendar': return calendarPage();
      case 'detail': return detailPage(params);
      case 'unfinished': return unfinishedPage();
      case 'media': return mediaPage();
      case 'public': return publicPage(params);
      case 'share': return sharePage(params);
      default: return entryPage();
    }
  }

  async function go(type, params = {}) {
    clearTimers();
    stack.push({ type, params });
    return build(type, params);
  }

  async function resetTo(type, params = {}) {
    clearTimers();
    stack = [{ type, params }];
    return build(type, params);
  }

  // 原生弹出了页面：回到它现在最上面的那一级（level 为空时退一级）
  async function back(level) {
    clearTimers();
    if (Number.isInteger(level) && level >= 0) stack = stack.slice(0, level);
    else stack.pop();
    if (!stack.length) return build('entry');
    const top = stack[stack.length - 1];
    return build(top.type, top.params);
  }

  // ---- 入口 ----
  async function entryCounts(options) {
    try {
      const data = await api('/api/journeys/unfinished', options);
      return { material: data?.material?.length || 0, unfinished: data?.count || 0 };
    } catch (error) {
      return { material: 0, unfinished: 0 }; // 未完成计数失败不影响入口
    }
  }

  async function entryPage() {
    const { material, unfinished } = await entryCounts();
    return entryPageWith(material, unfinished);
  }

  // 入口不等网络：先用没有计数的入口打开原生页，计数读到后再推送更新
  function entryPageWith(material, unfinished) {
    const rows = [
      {
        id: 'composer',
        title: t('journey:common.feature.generate'),
        subtitle: material ? t('journey:entry.composerHintUnfinished', { material }) : t('journey:entry.composerHint'),
        actions: [action(t('journey:common.feature.generate'), async () => ({ page: await go('composer', {}) }), { push: true })]
      },
      {
        id: 'calendar',
        title: t('journey:common.feature.calendar'),
        subtitle: t('journey:entry.calendarHint'),
        badge: unfinished ? String(unfinished) : '',
        badgeTone: unfinished ? 'warning' : '',
        actions: [action(t('journey:common.feature.calendar'), async () => ({ page: await go('calendar', {}) }), { push: true })]
      }
    ];
    return basePage('journey-entry', t('journey:workspace.launcher'), {
      canGoBack: false,
      sections: [{ id: 'entry', title: '', rows }]
    });
  }

  // ---- 素材 ----
  function defaultPayload(params) {
    const preset = params.preset || {};
    return {
      text: preset.text || '',
      start_date: preset.date || today(),
      end_date: preset.date || today(),
      center: preset.center || null,
      intended_visibility: 'public'
    };
  }

  async function loadComposer(params) {
    const id = params.composeId || newId();
    if (!composerCache.has(id)) {
      composerCache.set(id, {
        id,
        payload: params.localCompose?.payload ? { ...defaultPayload(params), ...params.localCompose.payload } : defaultPayload(params),
        mediaIds: params.localCompose?.mediaIds || [],
        revision: 0,
        loaded: !params.composeId,
        closed: ''
      });
    }
    const state = composerCache.get(id);
    if (params.composeId && !state.loaded) {
      try {
        const data = await api(`/api/journeys/compose-drafts/${encodeURIComponent(id)}`);
        const payload = data.payload || {};
        state.payload = {
          text: payload.text || '',
          start_date: payload.start_date || today(),
          end_date: payload.end_date || payload.start_date || today(),
          center: payload.center || null,
          intended_visibility: payload.intended_visibility === 'private' ? 'private' : 'public'
        };
        state.mediaIds = Array.isArray(payload.media_ids) ? payload.media_ids : [];
        state.revision = data.revision || 0;
        state.job = data.job || null;
        state.structured = data.structured_draft || null;
      } catch (error) {
        // 断网或读到一半用户返回：这份草稿还没读到，不能当成空白素材打开，下次再读
        if (!error.status) throw error;
        state.closed = error.status === 410 ? error.message : '';
      }
      state.loaded = true;
    }
    return state;
  }

  async function saveComposer(state) {
    if (!hasContent(state.payload, state.mediaIds)) return null;
    const body = {
      revision: state.revision,
      payload: {
        ...state.payload,
        media_ids: state.mediaIds,
        media_notes: {}
      }
    };
    const data = await api(`/api/journeys/compose-drafts/${encodeURIComponent(state.id)}`, {
      method: 'PUT',
      body: JSON.stringify(body)
    });
    state.revision = data.revision ?? state.revision;
    if (data.job !== undefined) state.job = data.job;
    return data;
  }

  async function uploadComposerPhoto(state, imageBase64) {
    const image = String(imageBase64 || '');
    if (!image) return null;
    if (state.mediaIds.length >= MAX_PHOTOS) throw new Error(t('journey:photoPicker.maxPhotos', { MAX_PHOTOS }));
    const blob = base64Blob(image);
    if (!blob) throw new Error(t('journey:photoPicker.openFailed'));
    const form = new FormData();
    form.append('image', blob, 'photo.jpg');
    const media = await api('/api/journeys/media', { method: 'POST', body: form });
    state.mediaIds.push(media.id);
    return media;
  }

  // ---- 素材（原生自绘页面 NativeJourneyComposerView，按网页 JourneyComposer 的顺序与规则）----
  async function loadCapabilities() {
    if (!capabilities) {
      // 没读到就先按没有 AI 处理，下次打开再读
      try { capabilities = await api('/api/journeys/capabilities') || {}; } catch { return {}; }
    }
    return capabilities;
  }

  /** 原生回传的填写内容 → 素材（日期不晚于今天、结束不早于开始；可见性只有公开 / 私密） */
  function applyComposerValues(state, values) {
    if (!values || typeof values !== 'object') return;
    const day = (value) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null);
    let start = day(values.start_date) || state.payload.start_date;
    let end = day(values.end_date) || state.payload.end_date || start;
    if (start > today()) start = today();
    if (end > today()) end = today();
    if (end < start) end = start;
    state.payload = {
      ...state.payload,
      text: typeof values.text === 'string' ? values.text.slice(0, COMPOSER_TEXT_LIMIT) : state.payload.text,
      start_date: start,
      end_date: end,
      intended_visibility: values.visibility === 'private' ? 'private' : (values.visibility === 'public' ? 'public' : state.payload.intended_visibility)
    };
  }

  /** 网页 nav.replace：替换当前这一级（原生原地换页，不推入） */
  async function replaceTop(type, params = {}) {
    clearTimers();
    if (stack.length) stack[stack.length - 1] = { type, params };
    else stack.push({ type, params });
    return build(type, params);
  }

  async function composerPage(params) {
    const state = await loadComposer(params);
    // 新建的素材在第一次打开时才分配 id：记进页面栈，返回、刷新时还是同一份
    const top = stack[stack.length - 1];
    if (top?.type === 'composer' && !top.params.composeId) top.params = { ...top.params, composeId: state.id };
    const cap = await loadCapabilities();
    const content = hasContent(state.payload, state.mediaIds);
    const notices = [];
    if (!params.composeId && !content) {
      try {
        const others = await api('/api/journeys/unfinished');
        const othersCount = (others?.material?.length || 0) + (others?.generating?.length || 0) + (others?.review?.length || 0);
        const latest = others?.material?.[0] || null;
        if (othersCount) {
          notices.push({
            id: 'others',
            text: t('journey:composer.othersUnfinished', { othersCount }),
            actions: [
              latest && { id: 'continueLatest', title: t('journey:composer.continueLatest') },
              { id: 'viewAll', title: t('journey:composer.viewAll') }
            ].filter(Boolean)
          });
          state.latestOther = latest;
        }
      } catch { /* 未完成计数失败不影响填写 */ }
    }
    if (state.closed) notices.push({ id: 'closed', tone: 'warning', text: state.closed });
    const generating = ['queued', 'running'].includes(state.job?.status);
    if (generating) notices.push({ id: 'generating', text: t('journey:composer.generatingNotice'), actions: [{ id: 'viewProgress', title: t('journey:composer.viewProgress') }] });
    if (state.structured?.status === 'active') notices.push({ id: 'draftReady', text: t('journey:composer.draftReadyNotice'), actions: [{ id: 'goReview', title: t('journey:composer.goReview') }] });

    // 主按钮与网页一致：没有日记 AI 时只能手动整理；模型不能识图且有照片时只按文字生成
    const textOnlyMode = !!cap.text_ai && state.mediaIds.length > 0 && !cap.vision_ai;
    let buttons;
    let note = '';
    if (!cap.text_ai) {
      buttons = [{ id: 'manual', title: t('journey:composer.manualSave'), style: 'primary' }];
    } else if (textOnlyMode) {
      buttons = [
        { id: 'generateTextOnly', title: t('journey:composer.generateTextOnly'), style: 'primary', needsText: true },
        { id: 'manual', title: t('journey:composer.manualRecord'), style: 'secondary' }
      ];
      note = t('journey:composer.textOnlyNote');
    } else {
      buttons = [
        { id: 'generate', title: t('journey:common.action.generateDraft'), style: 'primary', blockedWhileGenerating: true },
        { id: 'manual', title: t('journey:composer.manualNoAi'), style: 'link' }
      ];
    }

    events.register('c', async (intent, values, payload) => {
      applyComposerValues(state, values);
      switch (intent) {
        case 'sync':
          return { silent: true };
        case 'save': {
          if (!hasContent(state.payload, state.mediaIds)) return { page: await back(stack.length - 1) };
          await saveComposer(state);
          return { page: await back(stack.length - 1), message: t('journey:composer.draftSaved') };
        }
        case 'addPhoto': {
          try {
            await uploadComposerPhoto(state, payload?.image);
            await saveComposer(state).catch(() => null);
            return { page: await composerPage({ composeId: state.id }) };
          } catch (error) {
            return { page: await composerPage({ composeId: state.id }), error: error.message };
          }
        }
        case 'removePhoto':
          state.mediaIds = state.mediaIds.filter((value) => value !== String(payload?.mediaId || ''));
          await saveComposer(state).catch(() => null);
          return { page: await composerPage({ composeId: state.id }) };
        case 'address':
          return { page: await go('address', { composeId: state.id }) };
        case 'generate':
        case 'generateTextOnly': {
          const saved = await saveComposer(state);
          if (!saved) return { error: t('journey:composer.blocker.empty') };
          const job = await api(`/api/journeys/compose-drafts/${encodeURIComponent(state.id)}/generate`, {
            method: 'POST',
            body: JSON.stringify({ compose_revision: state.revision, request_id: newId(), text_only: intent === 'generateTextOnly' })
          });
          return { page: await replaceTop('generation', { composeId: state.id, jobId: job.id }) };
        }
        case 'manual': {
          if (hasContent(state.payload, state.mediaIds)) await saveComposer(state);
          const document = {
            ...newDocument(state.payload.start_date),
            title: t('journey:composer.defaultTitle'),
            start_date: state.payload.start_date,
            end_date: state.payload.end_date,
            entry_media_ids: [...state.mediaIds],
            source_input: { text: state.payload.text, start_date: state.payload.start_date, end_date: state.payload.end_date, center: state.payload.center },
            intended_visibility: state.payload.intended_visibility
          };
          review = null;
          return { page: await replaceTop('review', { journal: { id: null, revision: 0, compose_draft_id: state.id, compose_revision: state.revision, document } }) };
        }
        case 'continueLatest':
          return state.latestOther ? { page: await replaceTop('composer', { composeId: state.latestOther.id }) } : {};
        case 'viewAll':
          return { page: await go('unfinished', {}) };
        case 'viewProgress':
          return state.job ? { page: await replaceTop('generation', { composeId: state.id, jobId: state.job.id }) } : {};
        case 'goReview':
          return state.structured ? { page: await go('review', { draftId: state.structured.id }) } : {};
        default:
          return {};
      }
    });

    return basePage('journey-composer', t('journey:common.feature.generate'), {
      custom: {
        type: 'composer',
        key: state.id,
        text: state.payload.text,
        textLimit: COMPOSER_TEXT_LIMIT,
        startDate: state.payload.start_date,
        endDate: state.payload.end_date || state.payload.start_date,
        maxDate: today(),
        visibility: state.payload.intended_visibility,
        center: centerLabel(state.payload.center) || '',
        photos: state.mediaIds.map((id) => ({ id, image: `journey:${id}` })),
        maxPhotos: MAX_PHOTOS,
        notices,
        closed: state.closed || '',
        generating,
        buttons,
        note,
        labels: {
          photos: t('journey:composer.photos'),
          keyboardDone: t('journey:composer.keyboardDone'),
          addPhoto: t('common:action.addImage'),
          removePhoto: t('common:action.remove'),
          uploading: t('journey:composer.uploadingNative'),
          text: t('journey:composer.textLabel'),
          textPlaceholder: t('journey:composer.textPlaceholder'),
          textHint: '',
          address: t('journey:composer.address.label'),
          addressUnset: t('journey:composer.address.unset'),
          addressHint: t('journey:composer.address.hint'),
          date: t('journey:composer.date.label'),
          dateSingle: t('journey:composer.date.single'),
          dateStart: t('journey:composer.date.start'),
          dateEnd: t('journey:composer.date.end'),
          multiDay: t('journey:composer.multiDay'),
          saveDraft: t('journey:composer.saveDraft'),
          blockerEmpty: t('journey:composer.blocker.empty')
        }
      }
    });
  }

  // ---- 地址（搜索中心），网页 LocationPicker：当前位置、搜索地址、暂不设置 ----
  async function addressPage(params) {
    const state = await loadComposer({ composeId: params.composeId });
    const query = String(params.query || '');
    let results = null;
    let error = '';
    if (query) {
      try {
        const { searchExternalPlaces } = await import('../discovery/externalSearch.js');
        results = await searchExternalPlaces(backendUrl, { q: query, city: state.payload.center?.city, source: 'journey_address' });
      } catch (e) { error = e.message || ''; }
    }
    const choose = (center) => async () => {
      state.payload = { ...state.payload, center };
      await saveComposer(state).catch(() => null);
      return { page: await back(stack.length - 1) };
    };
    const sections = [];
    if (state.payload.center) sections.push({ id: 'current', title: '', text: t('journey:maps.current', { centerLabel: centerLabel(state.payload.center) }) });
    if (results) {
      sections.push(results.length
        ? {
          id: 'results',
          title: t('journey:maps.resultsLabel'),
          rows: results.map((place, index) => ({
            id: String(place.id || `${place.longitude},${place.latitude},${index}`),
            title: place.name,
            subtitle: place.address || '',
            actions: [action(place.name, choose({ name: place.name, city: place.city || '', lng: Number(place.longitude), lat: Number(place.latitude), source: 'search' }))]
          }))
        }
        : { id: 'empty', title: '', text: t('journey:maps.noResults') });
    }
    const buttons = [
      action(t('journey:maps.useCurrentLocation'), async () => {
        const [{ getCurrentLocation }, { reverseGeocode }] = await Promise.all([import('../platform/geolocation.js'), import('./maps.jsx')]);
        const position = await getCurrentLocation({});
        const place = await reverseGeocode(position.lng, position.lat, backendUrl);
        return choose({ name: place.name, city: place.city, lng: position.lng, lat: position.lat, source: 'current' })();
      }),
      action(t('journey:maps.skip'), choose(null))
    ];
    return basePage('journey-address', t('journey:maps.title'), {
      subtitle: t('journey:maps.hint'),
      searchPlaceholder: t('journey:maps.searchPlaceholder'),
      searchValue: query,
      error,
      sections,
      buttons
    });
  }

  // ---- 生成 ----
  function generationStatus(state) {
    const status = state?.job?.status || 'queued';
    const steps = {
      queued: t('journey:generation.step.queued'),
      running: t('journey:generation.step.running'),
      ready: t('journey:generation.step.ready'),
      failed: t('journey:generation.step.failed')
    };
    return { status, label: steps[status] || status };
  }

  function startGenerationPoll(composeId, jobId, params) {
    if (timers.has(jobId)) return;
    // 轮询也走队列；排到时这次定时已被清掉或换掉（离开了生成页）就不再动页面
    const schedule = (delay) => {
      const timer = setTimeout(() => {
        events.push(() => (timers.get(jobId) === timer ? tick() : null), onUpdate).catch(() => {});
      }, delay);
      timers.set(jobId, timer);
    };
    const tick = async () => {
      const before = [...stack];
      try {
        const job = await api(`/api/journeys/jobs/${encodeURIComponent(jobId)}`);
        const state = generation.get(jobId) || { composeId, jobId };
        state.job = job;
        generation.set(jobId, state);
        if (job.status === 'queued' || job.status === 'running') {
          schedule(2000);
          return await generationPage(params);
        }
        timers.delete(jobId);
        if (job.status === 'ready' && job.draft_id) return await go('review', { draftId: job.draft_id, notice: job.output?.notice });
        return await generationPage(params);
      } catch (error) {
        stack = before; // 核对页没打开成，原生还在生成页
        if (error.name === 'AbortError') {
          // 用户刚好点了别的，让它先走；不是进度读取失败
          schedule(2000);
          return null;
        }
        const state = generation.get(jobId) || { composeId, jobId };
        state.error = error.status === 404 ? t('journey:generation.jobMissing') : t('journey:generation.progressRetrying');
        generation.set(jobId, state);
        schedule(4000);
        return generationPage(params);
      }
    };
    schedule(0);
  }

  async function generationPage(params) {
    const state = generation.get(params.jobId) || { composeId: params.composeId, jobId: params.jobId };
    if (!state.job && !state.error) startGenerationPoll(params.composeId, params.jobId, params);
    const { status, label } = generationStatus(state);
    const sections = [{
      id: 'status',
      title: '',
      text: [label, ['queued', 'running'].includes(status) ? t('journey:generation.waitHint') : '', state.error || ''].filter(Boolean).join('\n')
    }];
    if (status === 'failed' && state.job?.error) {
      sections.push({ id: 'error', title: '', text: t('journey:generation.failedNotice', { error: state.job.error }) });
    }
    const buttons = [];
    if (status === 'failed') {
      buttons.push(action(t('journey:generation.regenerate'), async () => {
        const compose = await api(`/api/journeys/compose-drafts/${encodeURIComponent(params.composeId)}`, { keep: true });
        const next = await api(`/api/journeys/compose-drafts/${encodeURIComponent(params.composeId)}/generate`, {
          method: 'POST',
          body: JSON.stringify({ compose_revision: compose.revision, request_id: newId(), text_only: false })
        });
        return { page: await go('generation', { composeId: params.composeId, jobId: next.id }) };
      }));
      buttons.push(action(t('journey:generation.backToMaterial'), async () => ({ page: await go('composer', { composeId: params.composeId }) }), { push: true }));
    }
    if (status === 'ready' && state.job?.draft_id) {
      buttons.push(action(t('journey:generation.startReview'), async () => ({ page: await go('review', { draftId: state.job.draft_id }) }), { push: true }));
    }
    buttons.push(action(t('journey:generation.backToCalendar'), async () => ({ page: await resetTo('calendar', {}) })));
    return basePage('journey-generation', t('journey:common.action.generateDraft'), {
      subtitle: label,
      sections,
      buttons
    });
  }

  // ---- 核对 / 修改 ----
  async function loadReview(params) {
    if (params.journal) {
      review = {
        draftId: null,
        journeyId: params.journal.id || null,
        baseRevision: params.journal.revision || 0,
        draftRevision: 0,
        composeDraftId: params.journal.compose_draft_id || null,
        composeRevision: params.journal.compose_revision || null,
        document: params.journal.document || newDocument(),
        notice: params.notice || ''
      };
      return review;
    }
    if (params.draftId) {
      const data = await api(`/api/journeys/drafts/${encodeURIComponent(params.draftId)}`);
      review = {
        draftId: params.draftId,
        journeyId: data.journey_id || null,
        baseRevision: data.base_revision || 0,
        draftRevision: data.revision || 0,
        composeDraftId: data.compose_draft_id || null,
        composeRevision: null,
        document: data.document || newDocument(),
        notice: params.notice || ''
      };
      return review;
    }
    if (params.journeyId) {
      const data = await api(`/api/journeys/${encodeURIComponent(params.journeyId)}`);
      review = {
        draftId: null,
        journeyId: data.id,
        baseRevision: data.revision || 0,
        draftRevision: 0,
        composeDraftId: null,
        composeRevision: null,
        document: { ...data.document, intended_visibility: params.visibility || data.visibility },
        notice: ''
      };
      return review;
    }
    review = {
      draftId: null,
      journeyId: null,
      baseRevision: 0,
      draftRevision: 0,
      composeDraftId: null,
      composeRevision: null,
      document: newDocument(params.date || today()),
      notice: ''
    };
    return review;
  }

  // 到访时间：开关决定是否记录；时间选择器的初始值只是默认位置，开关关着时不保存
  function timeFields(stop, document) {
    const guessed = stop?.at_source === 'model';
    return [
      { id: 'has_at', kind: 'toggle', label: t('journey:stopCard.field.hasTime'), value: !!stop?.at },
      { id: 'at', kind: 'datetime', label: t('journey:stopCard.field.time'), value: stop?.at || `${document.start_date}T12:00`, footer: guessed ? t('journey:stopCard.timeGuessedHint') : '' }
    ];
  }
  function timeValue(values) {
    if (!values.has_at) return '';
    const at = String(values.at || '').trim();
    return /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(at) ? at : '';
  }

  function reviewStopForm(stop) {
    const document = review.document;
    return registerForm({
      title: stop.name,
      message: '',
      submitTitle: t('common:action.save'),
      openTitle: t('common:action.edit'),
      fields: [
        { id: 'name', kind: 'text', label: t('journey:stopCard.field.name'), value: stop.name },
        ...timeFields(stop, document),
        { id: 'text', kind: 'textarea', label: t('journey:stopCard.textLabel'), value: excerptText(stop) }
      ],
      handler: async (values) => {
        const text = String(values.text || '');
        const source = (stop.excerpts || []).map((item) => item.text).join(t('journey:reviewUtils.excerptSeparator'));
        const at = timeValue(values);
        Object.assign(stop, {
          name: String(values.name || '').trim() || stop.name,
          // 作者看过时间并保存：不再标「时间待确认」
          at,
          at_source: '',
          excerpt_edited: text === source ? '' : text
        });
        return { page: await reviewPage({}) };
      }
    });
  }

  // 选定的店铺或位置写进这一站：亲自选定即为已确认（与网页 placeToStop / pointToStop 相同的字段）
  const CHOSEN = { visit_status: 'visited', confirmed: true, location_resolution: 'pending', candidates: [], needs_choice: false, suggested_id: null };
  function chooseForStop(stopId, patch) {
    const stop = review?.document.stops.find((item) => item.id === stopId);
    if (stop) Object.assign(stop, patch, CHOSEN);
    // 回到核对页：保留内存中的修改，不按原参数重新读取
    const index = stack.map((item) => item.type).lastIndexOf('review');
    if (index >= 0) stack[index].params = {};
    return back(index >= 0 ? index + 1 : stack.length - 1);
  }

  async function searchShops(query, center) {
    const params = new URLSearchParams({ q: query, limit: '20' });
    if (Number.isFinite(center?.lat) && Number.isFinite(center?.lng)) {
      params.set('lat', String(center.lat));
      params.set('lng', String(center.lng));
    }
    const res = await fetch(`${backendUrl}/api/places/search/fast?${params}`, { signal: events.signal, headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(t('journey:feedback.requestFailed', { status: res.status }));
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }

  /** 选择店铺：先列候选，再按店名搜索地图上已有的店，或直接用当前位置。 */
  async function shopPage(params) {
    if (!review) await loadReview({});
    const stop = review.document.stops.find((item) => item.id === params.stopId);
    if (!stop) return back(stack.length - 1);
    const query = String(params.query || '');
    const center = Number.isFinite(stop.lat) && Number.isFinite(stop.lng) ? stop : review.document.source_input?.center || null;
    const sections = [];
    let error = '';
    const candidates = stop.candidates || [];
    if (candidates.length) {
      if (stop.candidate_basis === 'broad') sections.push({ id: 'broad', title: '', text: t('journey:review.broadCandidates') });
      sections.push({
        id: 'candidates',
        title: t('journey:review.candidatesLabel'),
        rows: candidates.map((candidate) => ({
          id: String(candidate.id),
          title: candidate.name,
          subtitle: candidate.address || (candidate.source === 'local' ? t('journey:review.localMarker') : t('common:label.amapPlace')),
          badge: candidate.suggested ? t('journey:review.suggested') : '',
          actions: [action(candidate.name, async () => ({ page: await chooseForStop(stop.id, {
            name: candidate.name, lng: candidate.lng, lat: candidate.lat, place_id: candidate.place_id || null, source: candidate.source,
            address: candidate.address || '', external_id: candidate.source === 'amap' ? candidate.id : ''
          }) }))]
        }))
      });
    }
    if (query) {
      try {
        const results = await searchShops(query, center);
        sections.push(results.length ? {
          id: 'results',
          title: t('journey:review.shop.results'),
          rows: results.map((place) => ({
            id: `place-${place.id}`,
            title: place.name,
            subtitle: place.address || t('journey:review.localMarker'),
            actions: [action(place.name, async () => ({ page: await chooseForStop(stop.id, {
              name: place.name, place_id: Number(place.id), lng: Number(place.longitude), lat: Number(place.latitude),
              address: place.address || '', source: 'local', external_id: ''
            }) }))]
          }))
        } : { id: 'no-results', title: '', text: t('journey:review.shop.noResults') });
      } catch (e) { error = e.message || ''; }
    }
    const buttons = [
      action(t('journey:review.shop.useCurrentLocation'), async () => {
        const [{ getCurrentLocation }, { reverseGeocode }] = await Promise.all([import('../platform/geolocation.js'), import('./maps.jsx')]);
        const position = await getCurrentLocation({});
        const place = await reverseGeocode(position.lng, position.lat, backendUrl).catch(() => ({}));
        return { page: await chooseForStop(stop.id, { lng: position.lng, lat: position.lat, address: place.address || '', source: 'manual', place_id: null, external_id: '' }) };
      })
    ];
    return basePage('journey-shop', t('journey:common.action.chooseShop'), {
      subtitle: stop.name,
      searchPlaceholder: t('journey:review.shop.searchPlaceholder'),
      searchValue: query,
      empty: candidates.length || query ? '' : t('journey:review.shop.hint'),
      error,
      sections,
      buttons
    });
  }

  const formatDistanceLabel = (m) => (!Number.isFinite(m) ? '' : m < 1000 ? t('journey:reviewUtils.meters', { m: Math.round(m) }) : t('journey:reviewUtils.kilometers', { m: (m / 1000).toFixed(m < 10000 ? 1 : 0) }));

  /** 公开前确认可能重复的店：逐个选“就是这家”或“不是同一家”，全部确认后再公开。 */
  async function duplicatesPage() {
    if (!review) return back(stack.length - 1);
    await persistReviewDraft();
    const preview = await api(`/api/journeys/drafts/${encodeURIComponent(review.draftId)}/map-preview`, {
      method: 'POST',
      body: JSON.stringify({ draft_revision: review.draftRevision, visibility: 'public' })
    });
    const stops = review.document.stops;
    const rows = [];
    for (const link of preview.links || []) {
      if (link.action !== 'conflict') continue;
      const stop = stops.find((item) => item.id === link.stop_id);
      if (!stop) continue;
      for (const duplicate of link.duplicates || []) {
        rows.push({
          id: `${stop.id}-${duplicate.id}`,
          title: t('journey:review.duplicates.row', { stop: stop.name, name: duplicate.name }),
          subtitle: `${duplicate.address || t('journey:stopCard.localMarkerShort')} · ${formatDistanceLabel(duplicate.distance_m)}`,
          actions: [
            action(t('journey:stopCard.sameShop'), async () => {
              Object.assign(stop, { place_id: duplicate.id, source: 'local', lng: duplicate.lng, lat: duplicate.lat, address: duplicate.address || '', name: duplicate.name, external_id: '' });
              return { page: await duplicatesPage() };
            }),
            action(t('journey:stopCard.differentShop'), async () => {
              stop.duplicate_ack = [...new Set([...(stop.duplicate_ack || []), duplicate.id])];
              return { page: await duplicatesPage() };
            })
          ]
        });
      }
    }
    const sections = rows.length
      ? [{ id: 'hint', title: '', text: t('journey:stopCard.duplicateHint') }, { id: 'duplicates', title: '', rows }]
      : [{ id: 'done', title: '', text: t('journey:review.duplicates.done') }];
    const buttons = rows.length ? [] : [action(t('journey:review.save.publish'), async () => commitReview('public'), { tone: 'primary' })];
    return basePage('journey-duplicates', t('journey:review.duplicates.title'), { sections, buttons });
  }

  async function reviewPage(params) {
    const wantsNew = !!(params.journal || params.draftId || params.journeyId);
    if (!review || wantsNew) await loadReview(params);
    // 之后回到这一页（选店、确认重复后）沿用内存中的修改，不再按原参数重新读取
    const own = stack.map((item) => item.type).lastIndexOf('review');
    if (wantsNew && own >= 0) stack[own].params = {};
    const document = review.document;
    const stops = document.stops || [];
    const infoForm = registerForm({
      title: t('journey:review.title'),
      submitTitle: t('common:action.save'),
      openTitle: t('common:action.edit'),
      fields: [
        { id: 'title', kind: 'text', label: t('journey:review.field.title'), value: document.title || '' },
        { id: 'start_date', kind: 'date', label: t('journey:review.field.startDate'), value: document.start_date },
        { id: 'end_date', kind: 'date', label: t('journey:review.field.endDate'), value: document.end_date },
        { id: 'summary', kind: 'textarea', label: t('journey:review.field.summary'), value: document.summary || '' }
      ],
      handler: async (values) => {
        document.title = String(values.title || '').trim() || document.title;
        document.start_date = String(values.start_date || document.start_date);
        document.end_date = String(values.end_date || document.end_date);
        if (document.end_date < document.start_date) document.end_date = document.start_date;
        document.summary = String(values.summary || '');
        return { page: await reviewPage({}) };
      }
    });
    const rows = stops.map((stop, index) => ({
      id: stop.id,
      title: `${index + 1}. ${stop.name}`,
      subtitle: [stop.at ? stop.at.replace('T', ' ') : '', stop.address || (Number.isFinite(stop.lat) ? '' : t('journey:review.shop.none'))].filter(Boolean).join(' · '),
      detail: excerptText(stop).slice(0, 160),
      badge: !stop.confirmed ? t('journey:stopCard.badge.pending') : stop.at_source === 'model' ? t('journey:stopCard.badge.timeGuessed') : '',
      badgeTone: !stop.confirmed || stop.at_source === 'model' ? 'warning' : '',
      actions: [
        action(t('journey:common.action.chooseShop'), async () => ({ page: await go('shop', { stopId: stop.id }) }), { push: true }),
        formAction(t('common:action.edit'), () => reviewStopForm(stop)),
        action(t('journey:stopCard.moveUp'), async () => {
          if (index <= 0) return {};
          [stops[index - 1], stops[index]] = [stops[index], stops[index - 1]];
          return { page: await reviewPage({}) };
        }),
        action(t('journey:stopCard.moveDown'), async () => {
          if (index >= stops.length - 1) return {};
          [stops[index + 1], stops[index]] = [stops[index], stops[index + 1]];
          return { page: await reviewPage({}) };
        }),
        action(t('common:action.remove'), async () => {
          document.stops = stops.filter((item) => item.id !== stop.id);
          return { page: await reviewPage({}) };
        }, { tone: 'danger', confirm: { title: t('common:action.remove'), message: t('journey:review.confirmRemoveStop', { name: stop.name }), button: t('common:action.remove') } })
      ]
    }));
    // 新地点先写店名、时间和文字；位置在这一行的「选择店铺」里选
    const addStop = formAction(t('journey:review.addPlace'), () => registerForm({
      title: t('journey:review.addPlace'),
      message: '',
      submitTitle: t('common:action.save'),
      openTitle: t('common:action.edit'),
      fields: [
        { id: 'name', kind: 'text', label: t('journey:stopCard.field.name'), value: '' },
        ...timeFields(null, document),
        { id: 'text', kind: 'textarea', label: t('journey:stopCard.textLabel'), value: '' }
      ],
      handler: async (values) => {
        if (document.stops.length >= 60) return { error: t('journey:review.maxStops') };
        document.stops.push(newStop({
          name: String(values.name || '').trim() || t('journey:stopCard.pendingShop'),
          at: timeValue(values),
          excerpt_edited: String(values.text || ''),
          visit_status: 'visited'
        }));
        return { page: await reviewPage({}) };
      }
    }));
    const photos = (document.entry_media_ids || []).map((id, index) => ({
      id,
      // caption 会画在图片上；序号只给 VoiceOver 读
      caption: '',
      accessibility: t('map:imageInputs.previewAlt', { index: index + 1 }),
      protectedImage: `journey:${id}`,
      actions: [action(t('common:action.remove'), async () => {
        document.entry_media_ids = (document.entry_media_ids || []).filter((value) => value !== id);
        document.stops = document.stops.map((stop) => ({ ...stop, media_ids: (stop.media_ids || []).filter((value) => value !== id) }));
        return { page: await reviewPage({}) };
      }, { tone: 'danger' })]
    }));
    const sections = [];
    if (review.notice) sections.push({ id: 'notice', title: '', text: review.notice });
    sections.push({ id: 'info', title: t('journey:review.titleSectionLabel'), form: infoForm });
    if (rows.length) sections.push({ id: 'stops', title: t('journey:common.feature.diary'), rows });
    else sections.push({ id: 'stops-empty', title: t('journey:review.noStopsLabel'), text: t('journey:review.noStopsHint') });
    if (photos.length) sections.push({ id: 'photos', title: t('journey:review.photos.title', { count: photos.length }), images: photos });
    const buttons = [
      addStop,
      action(t('common:action.addImage'), async (payload) => {
        try {
          const image = String(payload?.image || '');
          if (!image) return {};
          if ((document.entry_media_ids || []).length >= 60) return { error: t('journey:review.maxPhotos') };
          const blob = base64Blob(image);
          if (!blob) return { error: t('journey:review.openFailed') };
          const form = new FormData();
          form.append('image', blob, 'photo.jpg');
          const media = await api('/api/journeys/media', { method: 'POST', body: form });
          document.entry_media_ids = [...(document.entry_media_ids || []), media.id];
          return { page: await reviewPage({}) };
        } catch (error) {
          return { error: error.message };
        }
      }, { kind: 'photo' }),
      action(t('journey:review.save.private'), async () => commitReview('private')),
      action(t('journey:review.save.publish'), async () => commitReview('public'), { tone: 'primary' })
    ];
    return basePage('journey-review', review.journeyId ? t('journey:review.editTitle') : t('journey:review.title'), {
      // AI 整理的草稿只在副标题带一个标签
      subtitle: [formatRange(document.start_date, document.end_date), document.ai_assisted ? t('journey:review.aiTag') : ''].filter(Boolean).join(' · '),
      sections,
      buttons
    });
  }

  async function persistReviewDraft() {
    if (!review) return null;
    const document = review.document;
    review.draftId = review.draftId || newId();
    const data = await api(`/api/journeys/drafts/${encodeURIComponent(review.draftId)}`, {
      method: 'PUT',
      body: JSON.stringify({
        journey_id: review.journeyId || null,
        base_revision: review.baseRevision || 0,
        draft_revision: review.draftRevision || 0,
        document,
        ...(review.composeDraftId && !review.draftRevision ? { compose_draft_id: review.composeDraftId, compose_revision: review.composeRevision } : {})
      })
    });
    review.draftRevision = data.revision;
    return data;
  }

  async function commitReview(visibilityOverride) {
    await persistReviewDraft();
    const visibility = visibilityOverride || (review.document.intended_visibility === 'private' ? 'private' : 'public');
    const preview = await api(`/api/journeys/drafts/${encodeURIComponent(review.draftId)}/map-preview`, {
      method: 'POST',
      body: JSON.stringify({ draft_revision: review.draftRevision, visibility })
    });
    if (visibility === 'public' && Number(preview.counts?.conflict) > 0) {
      const top = stack[stack.length - 1];
      if (top?.type === 'duplicates') return { page: await duplicatesPage(), error: t('journey:review.resolveConflictsFirst') };
      return { page: await go('duplicates', {}), message: t('journey:review.resolveConflictsFirst') };
    }
    const result = await api(`/api/journeys/drafts/${encodeURIComponent(review.draftId)}/commit`, {
      method: 'POST',
      body: JSON.stringify({
        draft_revision: review.draftRevision,
        visibility,
        preview_hash: preview.preview_hash,
        request_id: newId(),
        as_copy: false
      })
    });
    const created = result.created_place_ids?.length || 0;
    const message = visibility === 'public'
      ? t('journey:review.savedPublic', { linked: result.linked || 0, created: created ? t('journey:review.savedPublicCreated', { count: created }) : '' })
      : t('journey:review.savedPrivate');
    review = null;
    stack = stack.filter((item) => !['review', 'shop', 'duplicates'].includes(item.type));
    return { page: await go('detail', { journeyId: result.journey_id, message }) };
  }

  // ---- 日历 ----
  // ---- 日历（原生自绘页面 NativeJourneyCalendarView，按网页 JourneyCalendar 的操作逻辑）----
  async function calendarPage() {
    const [from, to] = monthRange(calendarState.month);
    const searching = !!(calendarState.search || calendarState.tab);
    let monthEntries = [];
    let draftDates = [];
    let results = null;
    let error = '';
    try {
      const data = await api(`/api/journeys/calendar?from=${from}&to=${to}`);
      monthEntries = data.entries || [];
      draftDates = data.draft_dates || [];
      if (searching) {
        const query = new URLSearchParams({ q: calendarState.search, visibility: calendarState.tab });
        results = await api(`/api/journeys/search?${query}`);
      }
    } catch (e) { error = e.message || ''; }
    let unfinished = 0;
    try { unfinished = (await api('/api/journeys/unfinished'))?.count || 0; } catch { /* 计数失败不影响日历 */ }
    const day = calendarState.day;
    const listed = searching ? (results || []) : (day ? monthEntries.filter((entry) => entry.start_date <= day && entry.end_date >= day) : monthEntries);
    const [y, m] = calendarState.month.split('-').map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    const days = [];
    for (let d = 1; d <= daysInMonth; d += 1) {
      const date = `${calendarState.month}-${String(d).padStart(2, '0')}`;
      const count = monthEntries.filter((entry) => entry.start_date <= date && entry.end_date >= date).length;
      const draft = draftDates.includes(date);
      days.push({
        date, day: d, count, draft, today: date === today(),
        accessibility: t('journey:calendar.dayLabel', { day: d, entries: count ? t('journey:calendar.dayEntries', { n: count }) : '', draft: draft ? t('journey:calendar.dayHasDraft') : '' })
      });
    }
    const listTitle = searching
      ? t('journey:calendar.searchTitle', { count: listed.length })
      : t('journey:calendar.listTitle', { range: day ? formatRange(day) : t('journey:calendar.monthShort', { m }) });
    const empty = searching
      ? { title: t('journey:calendar.searchEmpty'), hint: '' }
      : (day ? { title: t('journey:calendar.emptyDayTitle'), hint: '' } : { title: t('journey:calendar.emptyMonthTitle'), hint: t('journey:calendar.emptyMonthHint') });

    events.register('c', async (intent, values, payload) => {
      switch (intent) {
        case 'month': {
          const delta = Number(payload?.delta) === -1 ? -1 : 1;
          calendarState.month = shiftMonth(calendarState.month, delta);
          calendarState.day = '';
          return { page: await calendarPage() };
        }
        case 'day': {
          const date = String(payload?.date || '');
          calendarState.day = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '';
          return { page: await calendarPage() };
        }
        case 'search':
          calendarState.search = String(payload?.query || '').slice(0, 100);
          return { page: await calendarPage() };
        case 'filter':
          calendarState.tab = ['public', 'private'].includes(payload?.value) ? payload.value : '';
          return { page: await calendarPage() };
        case 'open': {
          const id = String(payload?.id || '');
          return id ? { page: await go('detail', { journeyId: id }) } : {};
        }
        case 'unfinished':
          return { page: await go('unfinished', {}) };
        case 'media':
          return { page: await go('media', {}) };
        case 'composer':
          return { page: await go('composer', { preset: calendarState.day ? { date: calendarState.day } : undefined }) };
        case 'manual':
          return { page: await go('review', { date: calendarState.day || today() }) };
        case 'delete': {
          // 逐篇删除并如实汇总：失败的说明原因
          const ids = (Array.isArray(payload?.ids) ? payload.ids : []).map(String);
          const pool = [...listed, ...monthEntries];
          const chosen = ids.map((id) => pool.find((entry) => String(entry.id) === id)).filter(Boolean);
          const failed = [];
          for (const entry of chosen) {
            try {
              await api(`/api/journeys/${encodeURIComponent(entry.id)}`, { method: 'DELETE', body: JSON.stringify({ base_revision: entry.revision }) });
            } catch (e) { failed.push(`「${entry.title}」${e.message}`); }
          }
          const done = chosen.length - failed.length;
          return {
            page: await calendarPage(),
            message: done ? t('journey:calendar.deleted', { count: done }) : '',
            error: failed.length ? t('journey:calendar.deleteFailed', { items: failed.join(t('common:punctuation.listSeparator')) }) : ''
          };
        }
        case 'merge': {
          const ids = (Array.isArray(payload?.ids) ? payload.ids : []).map(String).slice(0, 2);
          const pool = [...listed, ...monthEntries];
          const chosen = ids.map((id) => pool.find((entry) => String(entry.id) === id)).filter(Boolean);
          if (chosen.length !== 2) return {};
          return { page: await go('merge', { selection: { first_id: chosen[0].id, second_id: chosen[1].id, revisions: chosen.map((entry) => entry.revision) } }) };
        }
        default:
          return {};
      }
    });

    return basePage('journey-calendar', t('journey:common.feature.calendar'), {
      error,
      custom: {
        type: 'calendar',
        month: calendarState.month,
        monthTitle: t('journey:calendar.monthLabel', { y, m }),
        weekdays: [
          t('journey:calendar.week.sun'), t('journey:calendar.week.mon'), t('journey:calendar.week.tue'),
          t('journey:calendar.week.wed'), t('journey:calendar.week.thu'), t('journey:calendar.week.fri'),
          t('journey:calendar.week.sat')
        ],
        lead: new Date(y, m - 1, 1).getDay(),
        days,
        selectedDay: day,
        searching,
        query: calendarState.search,
        filter: calendarState.tab,
        filters: [
          { id: '', title: t('journey:calendar.filterAll') },
          { id: 'public', title: t('journey:common.label.public') },
          { id: 'private', title: t('journey:common.label.private') }
        ],
        unfinishedTitle: t('journey:calendar.unfinished', { badge: unfinished ? ` · ${unfinished}` : '' }),
        listTitle,
        emptyTitle: empty.title,
        emptyHint: empty.hint,
        entries: listed.map((entry) => ({
          id: String(entry.id),
          title: entry.title,
          meta: t('journey:calendar.entryMeta', {
            range: formatRange(entry.start_date, entry.end_date),
            stop_count: entry.stop_count,
            extra: entry.places?.length ? ` · ${entry.places.join(t('common:punctuation.listSeparator'))}` : ''
          }),
          badge: entry.visibility === 'public' ? t('journey:common.label.public') : t('journey:common.label.private'),
          isPublic: entry.visibility === 'public',
          cover: entry.cover_media_id ? `journey:${entry.cover_media_id}` : ''
        })),
        labels: {
          searchPlaceholder: t('journey:calendar.searchPlaceholder'),
          filter: t('journey:calendar.filterLabel'),
          prevMonth: t('journey:calendar.prevMonth'),
          nextMonth: t('journey:calendar.nextMonth'),
          dayCount: t('journey:calendar.dayCount', { n: '%d' }),
          draft: t('journey:calendar.draft'),
          manage: t('journey:calendar.manage'),
          done: t('journey:calendar.done'),
          manageHint: t('journey:calendar.manageHint'),
          deleteSelected: t('journey:calendar.deleteSelected', { count: '%d' }),
          deleteTitle: t('common:action.delete'),
          delete: t('common:action.delete'),
          cancel: t('common:action.cancel'),
          deleteMessage: t('journey:calendar.confirmDelete', { count: '%d', publicCount: '' }),
          deletePublicNote: t('journey:calendar.confirmDeletePublic'),
          mergePreview: t('journey:calendar.previewMerge'),
          privateImages: t('journey:common.feature.privateImages'),
          generate: t('journey:common.feature.generate'),
          createManually: t('journey:calendar.createManually')
        }
      }
    });
  }

  // ---- 合并预览（网页 MergePreview）：顺序规则、合并后的站点、提醒与支出冲突，确认后合并为新的私密日记 ----
  async function mergePage(params) {
    const selection = params.selection;
    if (!merge || merge.key !== JSON.stringify(selection)) merge = { key: JSON.stringify(selection), policy: 'constraints', resolutions: {}, requestId: null, hash: null };
    let preview = null;
    let error = '';
    try {
      preview = await api('/api/journeys/merge/preview', { method: 'POST', body: JSON.stringify({ ...selection, order_policy: merge.policy, expense_resolutions: merge.resolutions }) });
    } catch (e) { error = e.message || ''; }
    const sections = [];
    if (preview) {
      sections.push({
        id: 'stops',
        title: t('journey:mergePreview.label'),
        rows: (preview.document?.stops || []).map((stop, index) => ({
          id: String(stop.id || index),
          title: stop.name,
          subtitle: stop.at ? stop.at.replace('T', ' ') : t('journey:mergePreview.timeTbd'),
          actions: []
        }))
      });
      (preview.warnings || []).forEach((warning, index) => sections.push({ id: `warning-${index}`, title: '', text: warning }));
      (preview.conflicts || []).forEach((conflict, index) => {
        if (conflict.type !== 'expense') {
          sections.push({ id: `conflict-${index}`, title: '', text: conflict.message });
          return;
        }
        const choose = (value) => async () => {
          merge.resolutions = { ...merge.resolutions, [conflict.id]: value };
          return { page: await mergePage(params) };
        };
        const chosen = merge.resolutions[conflict.id] || '';
        sections.push({
          id: `conflict-${index}`,
          title: t('journey:mergePreview.expenseChoice'),
          text: conflict.message,
          rows: [
            ...(conflict.options || []).map((option) => ({
              id: `${conflict.id}-${option.ref}`,
              title: `${option.title} · ${option.place}`,
              subtitle: `¥${option.amount}${option.note ? ` · ${option.note}` : ''}`,
              selected: chosen === option.ref,
              actions: [action(option.title, choose(option.ref))]
            })),
            { id: `${conflict.id}-separate`, title: t('journey:mergePreview.keepBoth'), selected: chosen === 'separate', actions: [action(t('journey:mergePreview.keepBoth'), choose('separate'))] }
          ]
        });
      });
      sections.push({ id: 'total', title: '', text: `${t('journey:mergePreview.total', { total: (preview.total_minor / 100).toFixed(2) })}\n${t('journey:mergePreview.resultNote')}` });
    }
    const blocked = !preview || (preview.conflicts || []).some((conflict) => conflict.type === 'expense' && !merge.resolutions[conflict.id]) || (preview.conflicts || []).some((conflict) => conflict.type !== 'expense');
    const buttons = [
      action(t('journey:mergePreview.confirm'), async () => {
        if (blocked) return { error: (preview?.conflicts || [])[0]?.message || t('journey:mergePreview.checking') };
        if (merge.hash !== preview.preview_hash) merge = { ...merge, hash: preview.preview_hash, requestId: newId() };
        const result = await api('/api/journeys/merge', { method: 'POST', body: JSON.stringify({ ...selection, order_policy: merge.policy, expense_resolutions: merge.resolutions, preview_hash: preview.preview_hash, request_id: merge.requestId }) });
        merge = null;
        return { page: await replaceTop('detail', { journeyId: result.id, message: t('journey:calendar.merged') }) };
      }, { tone: 'primary' })
    ];
    return basePage('journey-merge', t('journey:mergePreview.label'), {
      subtitle: t('journey:mergePreview.policyLabel'),
      tabs: [
        { id: 'constraints', title: t('journey:mergePreview.policy.constraints') },
        { id: 'time', title: t('journey:mergePreview.policy.time') },
        { id: 'source', title: t('journey:mergePreview.policy.keep') }
      ],
      selectedTab: merge.policy,
      error,
      sections,
      buttons
    });
  }

  // ---- 详情 ----
  async function detailPage(params) {
    const journey = await api(`/api/journeys/${encodeURIComponent(params.journeyId)}`);
    const document = journey.document;
    const publicInfo = journey.publication;
    const sections = [];
    if (params.message) sections.push({ id: 'message', title: '', text: params.message });
    sections.push({
      id: 'header',
      title: document.title,
      text: [formatRange(document.start_date, document.end_date), t('journey:detail.meta', { range: '', count: document.stops?.length || 0 }), journey.visibility === 'public' ? t('journey:detail.published') : t('journey:detail.privateOnly')].filter(Boolean).join(' · ')
    });
    if (document.summary) sections.push({ id: 'summary', title: '', text: document.summary });
    if (document.stops?.length) {
      sections.push({
        id: 'stops',
        title: t('journey:common.feature.diary'),
        rows: document.stops.map((stop, index) => ({
          id: stop.id,
          title: `${index + 1}. ${stop.name}`,
          subtitle: [stop.at || '', stop.address || ''].filter(Boolean).join(' · '),
          detail: excerptText(stop),
          actions: stop.place_id && onOpenPlace ? [action(t('journey:detail.viewMarker'), async () => {
            onOpenPlace(String(stop.place_id));
            return { close: true };
          })] : []
        }))
      });
    }
    if (document.entry_media_ids?.length) {
      sections.push({
        id: 'photos',
        title: t('journey:detail.photosTitle', { count: document.entry_media_ids.length }),
        images: document.entry_media_ids.map((id) => ({ id, caption: '', protectedImage: `journey:${id}`, actions: [] }))
      });
    }
    const buttons = [
      action(t('journey:detail.edit'), async () => ({ page: await go('review', { journeyId: journey.id }) }), { tone: 'primary', push: true }),
      action(t('journey:common.action.generateShare'), async () => ({ page: await go('share', { journeyId: journey.id }) }), { push: true }),
      action(t('journey:detail.viewOnMap'), async () => {
        onShowMap?.(journey);
        return { close: true };
      }),
      action(t('journey:detail.history'), async () => {
        const revisions = await api(`/api/journeys/${encodeURIComponent(journey.id)}/revisions`);
        const page = await go('detail', { journeyId: journey.id });
        page.sections.push({
          id: 'revisions',
          title: t('journey:detail.history'),
          rows: revisions.map((revision) => ({
            id: String(revision.revision),
            title: tx('journey:detail.revisionLabel', { revision: revision.revision, time: String(revision.created_at || '').slice(0, 16).replace('T', ' '), current: revision.revision === journey.revision ? t('journey:detail.current') : '' }),
            actions: revision.revision === journey.revision ? [] : [action(t('journey:detail.restoreVersion'), async () => {
              await api(`/api/journeys/${encodeURIComponent(journey.id)}/restore`, {
                method: 'POST',
                body: JSON.stringify({ revision: revision.revision, base_revision: journey.revision })
              });
              return { page: await go('detail', { journeyId: journey.id, message: journey.visibility === 'public' ? t('journey:detail.restoredPublic') : t('journey:detail.restoredPrivate') }) };
            }, { confirm: { title: t('journey:detail.restoreVersion'), message: t('journey:detail.confirmRestore', { revision: revision.revision }), button: t('journey:detail.restoreVersion') } })]
          }))
        });
        return { page };
      }),
      action(t('journey:detail.saveCopy'), async () => {
        const copy = await api('/api/journeys', { method: 'POST', body: JSON.stringify({ document }) });
        return { page: await go('detail', { journeyId: copy.id, message: t('journey:detail.copySaved') }) };
      })
    ];
    if (journey.visibility === 'public' && publicInfo?.public_id) {
      buttons.push(action(t('journey:detail.copyPublicLink'), async () => {
        const ok = await copyText(buildPublicUrl(`/?diary=${encodeURIComponent(publicInfo.public_id)}`));
        return { message: ok ? t('journey:detail.linkCopied') : t('journey:detail.copyFailed') };
      }));
    }
    buttons.push(action(t('journey:detail.deleteDiary'), async () => {
      await api(`/api/journeys/${encodeURIComponent(journey.id)}`, { method: 'DELETE', body: JSON.stringify({ base_revision: journey.revision }) });
      stack = stack.filter((item) => item.type !== 'detail');
      // 从写日记一路进来的详情删掉后栈就空了：日历仍作为子页打开（第 0 级是入口，会被原生画进半屏面板）
      const page = stack.length ? await calendarPage() : await resetTo('calendar', {});
      return { page, message: t('journey:detail.deleted') };
    }, { tone: 'danger', confirm: { title: t('journey:detail.deleteDiary'), message: t('journey:detail.confirmDelete'), button: t('journey:detail.deleteDiary') } }));
    return basePage('journey-detail', t('journey:common.feature.diary'), {
      subtitle: formatRange(document.start_date, document.end_date),
      sections,
      buttons
    });
  }

  // ---- 未完成 ----
  /** 未完成列表的一行：点按就是“继续”，左滑出现“继续”与“删除” */
  function swipeRow(resume, remove) {
    return { actions: [resume], swipe: [resume, remove] };
  }

  async function unfinishedPage() {
    const sections = [];
    const buttons = [];
    let data = null;
    try { data = await api('/api/journeys/unfinished'); } catch (error) { sections.push({ id: 'error', title: '', text: error.message }); }
    // 所有草稿排成一列，副标题开头写明状态；点按都是“继续”
    const rows = [];
    const status = {
      local: t('journey:unfinished.status.local'), review: t('journey:unfinished.status.review'), generating: t('journey:unfinished.status.generating'),
      material: t('journey:unfinished.status.material'), editing: t('journey:unfinished.status.editing')
    };
    const withStatus = (kind, meta) => (meta ? `${status[kind]} · ${meta}` : status[kind]);
    const resume = (open) => action(t('journey:unfinished.continue'), open, { push: true });
    const localEditor = userId ? await loadLocalDraft(userId, 'active').catch(() => null) : null;
    if (localEditor && !localEditor.synced && localEditor.journal) {
      rows.push({
        id: 'local',
        title: localEditor.journal.document?.title || t('journey:unfinished.untitledDiary'),
        subtitle: withStatus('local', t('journey:unfinished.savedAt', { time: new Date(localEditor.updatedAt).toLocaleString() })),
        ...swipeRow(
          resume(async () => {
            review = null;
            return { page: await go('review', { journal: localEditor.journal }) };
          }),
          action(t('common:action.delete'), async () => {
            await deleteLocalDraft(userId, 'active');
            return { page: await unfinishedPage() };
          }, { tone: 'danger', confirm: { title: t('common:action.delete'), message: t('journey:unfinished.confirmDiscard', { label: t('journey:unfinished.discard.localEdits') }), button: t('common:action.delete') } })
        )
      });
    }
    if (data) {
      const removeDraft = (item) => action(t('common:action.delete'), async () => {
        await api(`/api/journeys/drafts/${encodeURIComponent(item.id)}`, { method: 'DELETE', body: JSON.stringify({ draft_revision: item.revision }) });
        return { page: await unfinishedPage() };
      }, { tone: 'danger', confirm: { title: t('common:action.delete'), message: t('journey:unfinished.confirmDiscard', { label: item.title }), button: t('common:action.delete') } });
      for (const item of data.review || []) {
        rows.push({
          id: `review-${item.id}`,
          title: item.title,
          subtitle: withStatus('review', t('journey:unfinished.reviewMeta', { range: formatRange(item.start_date, item.end_date), stop_count: item.stop_count, pending: item.pending ? t('journey:unfinished.reviewPending', { pending: item.pending }) : '' })),
          ...swipeRow(resume(async () => ({ page: await go('review', { draftId: item.id }) })), removeDraft(item))
        });
      }
      for (const item of data.generating || []) {
        rows.push({
          id: `generating-${item.id}`,
          title: item.title,
          subtitle: item.job_status === 'queued' ? t('journey:unfinished.queued') : withStatus('generating'),
          actions: [resume(async () => ({ page: await go('generation', { composeId: item.id, jobId: item.job_id }) }))]
        });
      }
      for (const item of data.material || []) {
        rows.push({
          id: `material-${item.id}`,
          title: item.title,
          subtitle: withStatus('material', t('journey:unfinished.materialMeta', {
            range: item.start_date ? formatRange(item.start_date) : t('journey:unfinished.noDate'),
            media_count: item.media_count,
            newer: '',
            lastError: ''
          })),
          // 点按继续编辑；左滑出现“继续”“删除”，不再进入这一行的详情页
          ...swipeRow(
            resume(async () => ({ page: await go('composer', { composeId: item.id }) })),
            action(t('common:action.delete'), async () => {
              await api(`/api/journeys/compose-drafts/${encodeURIComponent(item.id)}`, { method: 'DELETE', body: JSON.stringify({ revision: item.revision }) });
              return { page: await unfinishedPage() };
            }, { tone: 'danger', confirm: { title: t('common:action.delete'), message: t('journey:unfinished.confirmDiscard', { label: item.title }), button: t('common:action.delete') } })
          )
        });
      }
      for (const item of data.editing || []) {
        rows.push({
          id: `editing-${item.id}`,
          title: item.title,
          subtitle: withStatus('editing', `${formatRange(item.start_date, item.end_date)}${item.journey_id ? t('journey:unfinished.editingExisting') : t('journey:unfinished.editingNew')}`),
          ...swipeRow(resume(async () => ({ page: await go('review', { draftId: item.id }) })), removeDraft(item))
        });
      }
    }
    if (rows.length) sections.push({ id: 'drafts', title: '', rows });
    buttons.push(action(t('journey:calendar.createManually'), async () => ({ page: await go('review', { date: today() }) }), { push: true }));
    buttons.push(action(t('journey:common.feature.generate'), async () => ({ page: await go('composer', {}) }), { push: true }));
    return basePage('journey-unfinished', t('journey:unfinished.title', { total: '' }), {
      sections,
      empty: t('journey:unfinished.emptyTitle'),
      buttons
    });
  }

  // ---- 私人图片空间 ----
  async function mediaPage() {
    const media = await api('/api/journeys/media');
    const used = (media || []).reduce((sum, item) => sum + (Number(item.bytes) || 0), 0);
    const images = (media || []).map((item) => ({
      id: String(item.id),
      caption: '',
      protectedImage: `journey:${item.id}`,
      actions: [action(t('common:action.delete'), async () => {
        await api(`/api/journeys/media/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
        return { page: await mediaPage(), message: t('journey:unfinished.media.deleteLabel') };
      }, { tone: 'danger', confirm: { title: t('common:action.delete'), message: t('journey:unfinished.media.confirmDelete'), button: t('common:action.delete') } })]
    }));
    return basePage('journey-media', t('journey:common.feature.privateImages'), {
      subtitle: tx('journey:unfinished.media.usage', { summary: media ? t('journey:unfinished.media.summary', { count: media.length, used: (used / 1024 / 1024).toFixed(1) }) : '' }),
      sections: images.length ? [{ id: 'media', title: '', images }] : [],
      empty: t('journey:unfinished.media.empty'),
      buttons: [action(t('common:action.refresh'), async () => ({ page: await mediaPage() }))]
    });
  }

  // ---- 公开日记 ----
  async function publicPage(params) {
    const journey = await api(`/api/public/journeys/${encodeURIComponent(params.publicId)}`);
    publicDiary = { params, journey };
    diaryTranslation.sync({ kind: 'diary', id: journey.public_id }, diaryTexts(journey));
    diaryTranslation.load();
    return publicDiaryPage();
  }

  function publicDiaryPage() {
    const { journey: original } = publicDiary;
    const journey = translateDiary(diaryTranslation, original);
    const sections = [{
      id: 'header',
      title: journey.title,
      text: [journey.author?.username || '', formatRange(journey.start_date, journey.end_date), tx('journey:public.meta', { range: '', count: journey.stops?.length || 0 })].filter(Boolean).join(' · ')
    }];
    if (diaryTranslation.available) {
      sections.push({
        id: 'translate',
        title: '',
        rows: [{
          id: 'translate', title: diaryTranslation.label, subtitle: '', detail: '',
          actions: [action(diaryTranslation.label, async () => {
            if (diaryTranslation.status !== 'loading') diaryTranslation.toggle();
            return { page: publicDiaryPage() };
          })]
        }]
      });
    }
    if (journey.summary) sections.push({ id: 'summary', title: '', text: journey.summary });
    if (journey.text) sections.push({ id: 'text', title: '', text: journey.text });
    if (journey.entry_media_ids?.length) {
      sections.push({
        id: 'photos',
        title: t('journey:public.entryPhoto'),
        images: journey.entry_media_ids.map((id) => ({
          id,
          caption: '',
          image: `${backendUrl}/api/public/journeys/${encodeURIComponent(journey.public_id)}/media/${encodeURIComponent(id)}`,
          actions: []
        }))
      });
    }
    if (journey.stops?.length) {
      sections.push({
        id: 'stops',
        title: t('journey:common.feature.diary'),
        rows: journey.stops.map((stop, index) => ({
          id: String(stop.id),
          title: `${index + 1}. ${stop.name}`,
          subtitle: stop.at || '',
          detail: (stop.excerpt || []).map((item) => item.text).join('\n'),
          badge: stop.unverified ? t('journey:public.unverified') : '',
          badgeTone: stop.unverified ? 'warning' : '',
          actions: stop.place_id && onOpenPlace ? [action(t('journey:public.viewMarker'), async () => { onOpenPlace(String(stop.place_id)); return { close: true }; })] : []
        }))
      });
    }
    const buttons = [
      action(t('journey:public.copyLink'), async () => {
        const ok = await copyText(buildPublicUrl(`/?diary=${encodeURIComponent(journey.public_id)}`));
        return { message: ok ? t('journey:public.linkCopied') : t('journey:public.copyLink') };
      }),
      action(t('journey:public.report'), async () => {
        onOpenFeedback?.(diaryReportPrefill(original));
        return { close: true };
      }, { tone: 'danger' })
    ];
    return basePage('journey-public', t('journey:common.feature.diary'), { sections, buttons });
  }

  // ---- 分享设置 ----
  async function sharePage(params) {
    const journey = await api(`/api/journeys/${encodeURIComponent(params.journeyId)}`);
    const visited = (journey.document?.stops || []).filter((stop) => stop.confirmed && stop.visit_status === 'visited');
    const platformOptions = [
      { id: t('journey:share.platformOption.xiaohongshu'), title: t('journey:share.platformOption.xiaohongshu') },
      { id: t('journey:share.platformOption.moments'), title: t('journey:share.platformOption.moments') },
      { id: t('journey:share.platformOption.journal'), title: t('journey:share.platformOption.journal') },
      { id: t('journey:share.platformOption.diary'), title: t('journey:share.platformOption.diary') }
    ];
    const styleOptions = [
      { id: t('journey:share.styleOption.natural'), title: t('journey:share.styleOption.natural') },
      { id: t('journey:share.styleOption.lively'), title: t('journey:share.styleOption.lively') },
      { id: t('journey:share.styleOption.concise'), title: t('journey:share.styleOption.concise') },
      { id: t('journey:share.styleOption.literary'), title: t('journey:share.styleOption.literary') }
    ];
    const options = share?.journeyId === params.journeyId ? share.options : {
      platform: platformOptions[0].id,
      style: styleOptions[0].id,
      min: 100,
      max: 500,
      include_notes: false,
      include_expenses: false,
      stop_ids: visited.map((stop) => stop.id)
    };
    const form = registerForm({
      title: t('journey:share.selectStops'),
      message: t('journey:share.nativeIntro'),
      submitTitle: t('journey:share.generate'),
      openTitle: t('common:action.edit'),
      fields: [
        { id: 'stop_ids', kind: 'multiselect', label: t('journey:share.selectStops'), value: options.stop_ids, options: visited.map((stop, index) => ({ id: stop.id, title: `${index + 1}. ${stop.name}` })) },
        { id: 'include_notes', kind: 'toggle', label: t('journey:share.includeNotes'), value: !!options.include_notes },
        { id: 'include_expenses', kind: 'toggle', label: t('journey:share.includeExpenses'), value: !!options.include_expenses },
        { id: 'platform', kind: 'select', label: t('journey:share.platform'), value: options.platform, options: platformOptions },
        { id: 'style', kind: 'select', label: t('journey:share.style'), value: options.style, options: styleOptions },
        { id: 'min', kind: 'number', label: t('journey:share.minChars'), value: options.min },
        { id: 'max', kind: 'number', label: t('journey:share.maxChars'), value: options.max }
      ],
      handler: async (values) => {
        const next = {
          platform: values.platform || platformOptions[0].id,
          style: values.style || styleOptions[0].id,
          min: Number(values.min) || 100,
          max: Number(values.max) || 500,
          include_notes: !!values.include_notes,
          include_expenses: !!values.include_expenses,
          stop_ids: values.stop_ids || []
        };
        const data = await api(`/api/journeys/${encodeURIComponent(params.journeyId)}/share`, {
          method: 'POST',
          body: JSON.stringify({ ...next, base_revision: journey.revision })
        });
        share = { journeyId: params.journeyId, options: next, text: data.text };
        return { page: await sharePage({ journeyId: params.journeyId }), message: t('journey:share.generate') };
      }
    });
    const sections = [{ id: 'share-form', title: '', form }];
    if (share?.journeyId === params.journeyId && share.text) {
      sections.push({ id: 'share-text', title: t('journey:share.postSection'), text: share.text });
    }
    const buttons = [
      action(t('journey:share.openWebEditor'), async () => {
        onOpenShare?.(params.journeyId);
        return { close: true };
      }, { tone: 'primary' })
    ];
    return basePage('journey-share', t('journey:common.action.generateShare'), {
      subtitle: t('journey:share.nativeIntro'),
      sections,
      buttons
    });
  }

  // ---- 事件入口 ----
  // 原生事件按到达顺序一件件处理；图片请求不改页面，不排队
  function handle(type, payload = {}) {
    return events.handle(type, () => handleNow(type, payload));
  }

  async function handleNow(type, payload) {
    try {
      if (type === 'back') {
        // 网页离开素材页时先存草稿；原生输入随时同步过来，这里把最新内容存到服务器
        const leaving = stack[stack.length - 1];
        if (leaving?.type === 'composer' && leaving.params.composeId && composerCache.has(leaving.params.composeId)) {
          const state = composerCache.get(leaving.params.composeId);
          if (hasContent(state.payload, state.mediaIds)) {
            try { await saveComposer(state); } catch { /* 保存失败时内容仍在本次会话的缓存里 */ }
          }
        }
        if (stack[stack.length - 1]?.type === 'review' && review) {
          try {
            await persistReviewDraft();
          } catch (error) {
            if (userId) {
              try {
                await saveLocalDraft(userId, 'active', {
                  journal: { id: review.journeyId, revision: review.baseRevision, document: review.document },
                  serverDraftId: review.draftId,
                  serverRevision: review.draftRevision,
                  synced: false
                });
              } catch { /* 本机也写不了时只能放弃 */ }
            }
          }
        }
        // 用户在原生退回后显示的旧页面上又操作了时，这里建的页面会作废（见 nativePageEvents.js），只留下层级
        return { page: await back(Number(payload.level)) };
      }
      if (type === 'custom') {
        const run = events.latest('c');
        if (!run) return {};
        return await run(String(payload.intent || ''), payload.values || {}, payload) || {};
      }
      if (type === 'action') {
        const run = events.find(payload.actionId);
        // 兜底：按钮属于原生已经退出的层级，或这一级已经换过两版页面。只提示，不动页面，
        // 原生收起刚推入的加载页；新页面一到，再点就能用
        if (!run) return { message: t('common:error.pageRefreshed') };
        return await run(payload) || {};
      }
      if (type === 'filter') {
        const top = stack[stack.length - 1];
        if (top?.type === 'address' && payload.filterId === 'search') {
          top.params = { ...top.params, query: String(payload.value || '').slice(0, 60) };
          return { page: await addressPage(top.params) };
        }
        if (top?.type === 'shop' && payload.filterId === 'search') {
          top.params = { ...top.params, query: String(payload.value || '').slice(0, 60) };
          return { page: await shopPage(top.params) };
        }
        if (top?.type === 'merge' && payload.filterId === 'tabs') {
          if (merge) merge.policy = ['constraints', 'time', 'source'].includes(payload.value) ? payload.value : 'constraints';
          return { page: await mergePage(top.params) };
        }
        if (top?.type !== 'calendar') return {};
        if (payload.filterId === 'search') {
          calendarState.search = String(payload.value || '');
          calendarState.day = '';
        } else if (payload.filterId === 'tabs') {
          calendarState.tab = String(payload.value || '');
          calendarState.day = '';
        }
        return { page: await calendarPage() };
      }
      if (type === 'submit') {
        const run = events.find(payload.formId);
        // 兜底：表单已经失效（同上）。回错误，原生保留表单和已填的内容
        if (!run) return { error: t('common:error.formExpired') };
        return await run(payload.values || {}) || {};
      }
      return {};
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      return { error: error?.message || t('journey:feedback.requestFailed', { status: 500 }) };
    }
  }

  async function loadImage(imageId) {
    try {
      const id = String(imageId);
      if (id.startsWith('journey:')) {
        const mediaId = id.slice('journey:'.length);
        const res = await fetch(`${backendUrl}/api/journeys/media/${encodeURIComponent(mediaId)}`, { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) throw new Error(String(res.status));
        return { ok: true, imageId: id, imageData: await blobToBase64(await res.blob()) };
      }
      return { ok: false, imageId: id };
    } catch (error) {
      return { ok: false, imageId, message: error?.message || '' };
    }
  }

  function close() {
    clearTimers();
    onClose?.();
  }

  return {
    start: () => events.exclusive(() => build('entry')),
    /** 立即可用的入口页（还没有未完成计数） */
    initialPage: () => entryPageWith(0, 0),
    /**
     * 读到计数后的入口页，交给 send 推给原生；用户已经离开入口时不推，返回 null。
     * 计数在队列外读，不挡住用户这时的点按；推送在队列里，排在用户已经点下的操作前后都不会错层
     */
    async refreshEntry(send) {
      const { material, unfinished } = await entryCounts({ keep: true });
      return events.push(() => {
        if (stack.length) return null;
        events.begin();
        return entryPageWith(material, unfinished);
      }, send);
    },
    handle,
    loadImage,
    close
  };
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
