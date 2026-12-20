/**
 * Story Map — 剧情地图 pure helpers.
 *
 * No DOM / host imports: map validation, AI prompt/block text, message folding.
 */

export const LOCATION_KINDS = Object.freeze({
    city: Object.freeze({ label: '城市', glyph: '城', color: '#8a3d2e' }),
    town: Object.freeze({ label: '城镇', glyph: '镇', color: '#8a5a2b' }),
    village: Object.freeze({ label: '村庄', glyph: '村', color: '#7c6a3f' }),
    fort: Object.freeze({ label: '要塞', glyph: '堡', color: '#4f4f5e' }),
    forest: Object.freeze({ label: '森林', glyph: '林', color: '#3c6b45' }),
    mountain: Object.freeze({ label: '山地', glyph: '山', color: '#6d5b46' }),
    water: Object.freeze({ label: '水域', glyph: '水', color: '#2f6288' }),
    ruin: Object.freeze({ label: '遗迹', glyph: '墟', color: '#6f5a7e' }),
    camp: Object.freeze({ label: '营地', glyph: '营', color: '#9a5f30' }),
    other: Object.freeze({ label: '地点', glyph: '点', color: '#5c5a56' }),
});

export const ROUTE_KINDS = Object.freeze({
    road: Object.freeze({ label: '道路', color: '#7a5a3d', dash: '' }),
    river: Object.freeze({ label: '河流', color: '#2f6288', dash: '' }),
    sea: Object.freeze({ label: '航线', color: '#2f6288', dash: '12 9' }),
    border: Object.freeze({ label: '边界', color: '#8a6f4d', dash: '4 9' }),
    other: Object.freeze({ label: '路线', color: '#6b6055', dash: '2 9' }),
});

export const DEFAULT_MAP_SETTINGS = Object.freeze({
    tail: 60,
    prompt: '',
});

export const MAX_LOCATIONS = 28;
export const MAX_ROUTES = 48;

function cleanText(value, max) {
    return String(value ?? '').replace(/\u0000/g, '').trim().slice(0, max);
}

function resolveKind(value, table, fallback) {
    const raw = String(value ?? '').trim();
    if (!raw) return fallback;
    const lower = raw.toLowerCase();
    if (table[lower]) return lower;
    for (const [key, meta] of Object.entries(table)) {
        if (meta.label === raw) return key;
    }
    return fallback;
}

function pickArray(raw, keys) {
    for (const key of keys) {
        if (Array.isArray(raw?.[key])) return raw[key];
    }
    return [];
}

/**
 * Coordinate-free safety net: place locations that came without x/y on a ring
 * so they never pile up at the same point.
 */
function spreadMissing(locations) {
    const missing = locations.filter(loc => !loc.hasPosition);
    if (!missing.length) return;
    const total = missing.length;
    missing.forEach((loc, index) => {
        const angle = (index / Math.max(1, total)) * Math.PI * 2 - Math.PI / 2;
        loc.x = 50 + Math.cos(angle) * 34;
        loc.y = 50 + Math.sin(angle) * 32;
    });
}

function clampCoordinate(value, max) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 50;
    return Math.round(Math.min(Math.max(number, 2), 98) * 10) / 10;
}

/**
 * Normalize whatever the model returned (or an older saved map).
 * Always returns a map-shaped object; locations may be empty when input is bad.
 */
export function normalizeMap(raw, now = 0) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const rawLocations = pickArray(source, ['locations', 'places', 'nodes']).slice(0, MAX_LOCATIONS);
    const rawRoutes = pickArray(source, ['routes', 'edges', 'roads']).slice(0, MAX_ROUTES);

    const candidates = [];
    for (const item of rawLocations) {
        if (!item || typeof item !== 'object') continue;
        const name = cleanText(item.name ?? item.title, 28);
        if (!name) continue;
        const x = Number(item.x);
        const y = Number(item.y);
        candidates.push({
            raw: item,
            name,
            kind: resolveKind(item.kind ?? item.type, LOCATION_KINDS, 'other'),
            description: cleanText(item.description ?? item.desc ?? item.notes, 220),
            x,
            y,
            hasPosition: Number.isFinite(x) && Number.isFinite(y),
        });
    }

    // Models sometimes answer in 0–1 fractions instead of 0–100.
    const positioned = candidates.filter(item => item.hasPosition);
    const fractional = positioned.length > 0
        && positioned.every(item => item.x >= 0 && item.x <= 1 && item.y >= 0 && item.y <= 1)
        && (positioned.length > 1 || positioned.some(item => (item.x > 0 && item.x < 1) || (item.y > 0 && item.y < 1)));
    if (fractional) {
        for (const item of positioned) {
            item.x *= 100;
            item.y *= 100;
        }
    }

    const locations = [];
    const lookup = new Map();
    const seenNames = new Set();
    for (const item of candidates) {
        const nameKey = item.name.toLowerCase();
        if (seenNames.has(nameKey)) continue;
        seenNames.add(nameKey);
        const record = {
            id: `l${locations.length + 1}`,
            name: item.name,
            kind: item.kind,
            x: clampCoordinate(item.x),
            y: clampCoordinate(item.y),
            description: item.description,
            hasPosition: item.hasPosition,
        };
        if (item.raw.id !== undefined && item.raw.id !== null) {
            const rawId = String(item.raw.id).trim().toLowerCase();
            if (rawId) lookup.set(rawId, record.id);
        }
        lookup.set(nameKey, record.id);
        locations.push(record);
    }
    spreadMissing(locations);
    for (const loc of locations) {
        loc.x = clampCoordinate(loc.x);
        loc.y = clampCoordinate(loc.y);
        delete loc.hasPosition;
    }

    const routes = [];
    const seenRoutes = new Set();
    for (const item of rawRoutes) {
        if (!item || typeof item !== 'object') continue;
        const fromKey = String(item.from ?? item.source ?? item.a ?? '').trim().toLowerCase();
        const toKey = String(item.to ?? item.target ?? item.b ?? '').trim().toLowerCase();
        const from = lookup.get(fromKey);
        const to = lookup.get(toKey);
        if (!from || !to || from === to) continue;
        const routeKey = from < to ? `${from}|${to}` : `${to}|${from}`;
        if (seenRoutes.has(routeKey)) continue;
        seenRoutes.add(routeKey);
        const kind = resolveKind(item.kind ?? item.type, ROUTE_KINDS, 'other');
        routes.push({
            from,
            to,
            kind,
            label: cleanText(item.label ?? item.name, 24) || ROUTE_KINDS[kind].label,
        });
    }

    const at = Number(source.at);
    const index = Number(source.index);
    return {
        title: cleanText(source.title ?? source.name, 32) || '当前剧情地图',
        subtitle: cleanText(source.subtitle ?? source.region ?? source.era, 44),
        notes: cleanText(source.notes ?? source.legend ?? source.description, 300),
        locations,
        routes,
        at: Number.isFinite(at) && at > 0 ? at : (now || 0),
        index: Number.isFinite(index) && index >= 0 ? index : 0,
    };
}

export function extractMapJson(text) {
    const src = String(text || '');
    const start = src.indexOf('{');
    const end = src.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
        const parsed = JSON.parse(src.slice(start, end + 1));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

export function relativeArea(x, y) {
    const nx = Number(x);
    const ny = Number(y);
    const ew = nx < 34 ? '西' : nx > 66 ? '东' : '';
    const ns = ny < 34 ? '北' : ny > 66 ? '南' : '';
    const area = `${ew}${ns}`;
    return area ? `${area}部` : '中部';
}

export function mapSummary(map) {
    const m = normalizeMap(map);
    return {
        locations: m.locations.length,
        routes: m.routes.length,
    };
}

/**
 * The invisible block handed to the model so it can keep geography consistent.
 */
export function mapToAiBlock(map) {
    const m = normalizeMap(map);
    if (!m.locations.length) return '';
    const names = new Map(m.locations.map(loc => [loc.id, loc.name]));
    const lines = [];
    lines.push('【当前地图 · 不要提及本段】');
    lines.push(m.subtitle ? `《${m.title}》 · ${m.subtitle}` : `《${m.title}》`);
    if (m.notes) lines.push(`说明：${m.notes}`);
    lines.push('地点（坐标为地图上的相对位置：x 向东增大，y 向南增大，范围 0–100）：');
    for (const loc of m.locations) {
        const meta = LOCATION_KINDS[loc.kind] || LOCATION_KINDS.other;
        const desc = loc.description || '剧情里还没有更多描述。';
        lines.push(`· ${loc.name}（${meta.label}｜${relativeArea(loc.x, loc.y)}｜x=${loc.x}, y=${loc.y}）：${desc}`);
    }
    if (m.routes.length) {
        lines.push('路线：');
        for (const route of m.routes) {
            const meta = ROUTE_KINDS[route.kind] || ROUTE_KINDS.other;
            const from = names.get(route.from) || route.from;
            const to = names.get(route.to) || route.to;
            const extra = route.label && route.label !== meta.label ? `｜${route.label}` : '';
            lines.push(`· ${from} → ${to}（${meta.label}${extra}）`);
        }
    }
    lines.push('要求：上面的地点、方位和路线是当前故事里已经成立的地理设定。请保持地名、方位、相邻关系、旅途方向一致，不要凭空移动地点或与之矛盾。不要说明你收到过地图，不要复述这段文字。');
    return lines.join('\n');
}

export function foldMessages(messages, maxChars = 3600) {
    const lines = (Array.isArray(messages) ? messages : [])
        .map(message => {
            const text = String(message?.mes || '').trim();
            if (!text) return '';
            const who = message?.is_user ? '玩家' : (message?.name || '旁白');
            return `${who}：${text}`;
        })
        .filter(Boolean);
    let body = '';
    for (let i = lines.length - 1; i >= 0; i--) {
        if (body.length + lines[i].length > maxChars) break;
        body = `${lines[i]}\n${body}`;
    }
    return body.trim();
}

function compactMapForPrompt(map) {
    const m = normalizeMap(map);
    const names = new Map(m.locations.map(loc => [loc.id, loc.name]));
    return {
        title: m.title,
        subtitle: m.subtitle,
        notes: m.notes,
        locations: m.locations.map(loc => ({
            name: loc.name,
            kind: loc.kind,
            x: loc.x,
            y: loc.y,
            description: loc.description,
        })),
        routes: m.routes.map(route => ({
            from: names.get(route.from) || route.from,
            to: names.get(route.to) || route.to,
            kind: route.kind,
            label: route.label,
        })),
    };
}

export function buildMapPrompt(messages, maxChars = 3600, customPrompt = '', previousMap = null) {
    const extra = String(customPrompt || '').trim().slice(0, 1200);
    const previous = previousMap && Array.isArray(previousMap.locations) && previousMap.locations.length
        ? JSON.stringify(compactMapForPrompt(previousMap))
        : '';
    const lines = [
        '你是这个角色扮演剧情的制图师。请根据下面最近的剧情，制作一张这个故事的当前地图。',
        '只输出一个 JSON 对象，不要解释、不要代码块围栏。格式：',
        '{"title":"地图标题","subtitle":"地区或时代","notes":"地图说明（80字内）","locations":[{"name":"地点名","kind":"city|town|village|fort|forest|mountain|water|ruin|camp|other","x":0,"y":0,"description":"50字内的地点描述"}],"routes":[{"from":"地点名","to":"地点名","label":"路线名","kind":"road|river|sea|border|other"}]}',
        '要求：',
        '1. 地点以剧情里出现过或明确暗示的为准；剧情没写清的地理可以合理补全，但不能和剧情矛盾；',
        '2. 8–20 个地点（剧情涉及的极少时可以更少，至少 1 个）；0–30 条路线，from / to 必须使用地点名；',
        '3. x、y 是 0–100 的整数：x 向右（东）增大，y 向下（南）增大；相邻地点不要重叠；',
        '4. 地点名称保留剧情原名；description 写剧情里已经发生的或确定的地理特征，不预测、不续写；',
        '5. kind 只能取给定值；不要输出坐标以外的其他字段。',
    ];
    if (previous) {
        lines.push(
            '',
            '【上一版地图 · 请在此基础上更新】',
            '保留仍然成立的地点、方位和路线，根据新剧情补充或修正；不要无故重画整张图。',
            previous,
        );
    }
    if (extra) {
        lines.push('', '【玩家额外要求 · 优先满足】', extra, '（与格式冲突时以额外要求为准，但仍只写已发生的事实，并保持合法 JSON。）');
    }
    lines.push('', '【最近剧情】', foldMessages(messages, maxChars));
    return lines.join('\n');
}
