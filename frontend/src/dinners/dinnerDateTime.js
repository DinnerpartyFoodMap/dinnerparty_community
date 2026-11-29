const pad = value => String(value).padStart(2, '0');

export function formatDinnerDateTime(value) {
    if (!value) return '';
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '';
    return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function parseDinnerDateTime(value) {
    if (!/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return null;
    const normalized = value.replaceAll('/', '-').replace(' ', 'T');
    return formatDinnerDateTime(normalized) === value ? normalized : null;
}

export function dinnerInputDateTime(value) {
    return formatDinnerDateTime(value).replaceAll('/', '-').replace(' ', 'T');
}
