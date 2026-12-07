import { fetchPackGrant } from '../skins/skinApi.js';
import { t } from '../i18n/index.js';
import { deleteCache, readCache, writeCache } from '../platform/cacheStore.js';
import { loadSharedMotionTable, sharedMotionUrl, withSharedMotions } from './sharedMotions.js';

// 补进来的内置动作在角色目录里的位置（资源包不会有这个目录）
const SHARED_DIR = 'companion-shared';

// 内存里组装好的包、正在取的包；下载过的文件另存一份在本机（cacheStore，每个角色只留一个版本）
const ready = new Map();
const loading = new Map();
const MAX_CACHED_MODELS = 4;
const storeKey = (id) => `companion-pack:${id}`;

async function readFile(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(t('companion:packError'));
    return response.blob();
}

function modelFile(blob, relative) {
    const file = new File([blob], relative.split('/').at(-1), { type: blob.type });
    Object.defineProperty(file, 'webkitRelativePath', { value: relative });
    return file;
}

function modelReferences(refs) {
    return new Set([refs.Moc, ...(refs.Textures || []), refs.Physics, refs.Pose, refs.UserData,
        ...(refs.Expressions || []).map((item) => item.File),
        ...Object.values(refs.Motions || {}).flatMap((motions) => motions.flatMap((item) => [item.File, item.Sound]))]
        .filter((item) => typeof item === 'string' && item));
}

/** 清单所在目录下的相对路径（与运行时按清单解析引用的方式一致） */
function besideEntry(entry, relative) {
    return decodeURIComponent(new URL(relative, `file:///${entry}`).pathname.slice(1));
}

/**
 * 角色缺少的小伙伴动作组（底栏游走、攀爬、睡觉等）用内置动作补上：改写清单，并把动作文件作为同目录下的文件加入。
 * 内置动作读不到时照常加载角色，只是这些状态不播动作。
 */
async function addSharedMotions(json, entry) {
    const table = await loadSharedMotionTable().catch(() => null);
    if (!table) return { manifest: json, files: [] };
    const { manifest, added } = withSharedMotions(json, table, (file) => `${SHARED_DIR}/${file}`);
    const files = await Promise.all(added.map(async (item) => modelFile(await readFile(sharedMotionUrl(item.source)), besideEntry(entry, item.path))));
    return { manifest, files };
}

async function download(grant) {
    const manifest = await readFile(grant.entryUrl);
    const { FileReferences } = JSON.parse(await manifest.text());
    if (!FileReferences?.Moc || !FileReferences.Textures?.length) throw new Error(t('companion:packError'));
    const files = await Promise.all([...modelReferences(FileReferences)].map(async (item) => {
        const url = new URL(item, grant.entryUrl).href;
        if (!url.startsWith(grant.base)) throw new Error(t('companion:packError'));
        return { path: decodeURIComponent(url.slice(grant.base.length)), blob: await readFile(url) };
    }));
    return Promise.all([{ path: grant.entry, blob: manifest }, ...files].map(async ({ path, blob }) => ({ path, type: blob.type, data: await blob.arrayBuffer() })));
}

/** 下载的文件（第一个是清单）→ Live2D 运行时要的文件列表，缺的动作组现补，跟着安装包里的内置动作走 */
async function assemble(id, version, stored) {
    const [entry, ...files] = stored;
    const shared = await addSharedMotions(JSON.parse(new TextDecoder().decode(entry.data)), entry.path);
    const pack = [modelFile(new Blob([JSON.stringify(shared.manifest)], { type: 'application/json' }), entry.path),
        ...files.map(({ path, type, data }) => modelFile(new Blob([data], { type }), path)), ...shared.files];
    ready.set(id, { version, pack });
    if (ready.size > MAX_CACHED_MODELS) ready.delete(ready.keys().next().value);
    return pack;
}

async function load(backendUrl, token, id, version) {
    const usable = (saved, wanted) => !!saved?.files?.length && (wanted == null || saved.version === wanted);
    const stored = await readCache(storeKey(id));
    if (version && usable(stored, version)) return assemble(id, version, stored.files);
    try {
        const grant = await fetchPackGrant(backendUrl, token, 'companion', id);
        const known = ready.get(id);
        if (known?.version === grant.version) return known.pack;
        if (usable(stored, grant.version)) return await assemble(id, grant.version, stored.files);
        const files = await download(grant);
        const pack = await assemble(id, grant.version, files);
        void writeCache(storeKey(id), { version: grant.version, files });
        return pack;
    } catch (error) {
        // 403：账号没有这个角色了。其他失败（断网、服务器暂时没有文件）先用本机存着的，旧版本也行
        if (error.status === 403) forgetCompanionPack(id);
        else if (usable(stored)) return assemble(id, stored.version, stored.files);
        throw error;
    }
}

/**
 * 角色资源包。version 是角色状态里的版本：内存或本机存着这个版本就直接用，不发请求；
 * 不知道版本时先取下载授权核对。新版本下载不了时用本机存着的。同一个角色同时只取一次。
 */
export function loadCompanionPack(backendUrl, token, id, { version = null } = {}) {
    const known = ready.get(id);
    if (version && known?.version === version) return Promise.resolve(known.pack);
    const key = `${id}:${version || ''}`;
    if (!loading.has(key)) loading.set(key, load(backendUrl, token, id, version).finally(() => loading.delete(key)));
    return loading.get(key);
}

/** 丢掉存着的包：没有权益了，或者文件坏了（Live2D 打不开），下次重新下载 */
export function forgetCompanionPack(id) {
    ready.delete(id);
    void deleteCache(storeKey(id));
}

/** 当前额外角色的资源包版本；内置角色和旧后端为 null */
export function companionVersion(companion) {
    return companion?.owned?.find((role) => role.id === companion.active)?.version || null;
}
