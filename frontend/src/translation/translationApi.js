/**
 * 请求一个对象的译文。只传对象编号，后端按查看者能看到的范围自己读原文（backend/modules/translation/doc/README.md）。
 * 返回 { texts: { 键: 译文 }, pending, failed }；pending > 0 时再请求同一内容取剩下的。
 */
export async function fetchTranslation(backendUrl, { token, kind, id, target, fields, key, signal }) {
    const response = await fetch(`${backendUrl}/api/translations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : null) },
        body: JSON.stringify({ kind, id, target, ...(fields ? { fields } : null), ...(key ? { key } : null) }),
        signal
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.texts) {
        throw Object.assign(new Error('Translation request failed'), { status: response.status, code: data?.code || '' });
    }
    return data;
}
