/**
 * Story Map — 剧情地图
 *
 * 1. AI 根据当前剧情在后台生成一张地图（地点 + 路线）
 * 2. 玩家在面板里查看地图、点地点看详情
 * 3. 「AI 可见」时把整张地图文本悄悄注入剧情；每次生成前自动补回
 *
 * 数据存在聊天 metadata 里，跟着聊天走；设置存在本机 localStorage。
 */

import {
    DEFAULT_MAP_SETTINGS,
    LOCATION_KINDS,
    ROUTE_KINDS,
    buildMapPrompt,
    extractMapJson,
    mapToAiBlock,
    normalizeMap,
    relativeArea,
} from './lib.js';

const NS = 'story-map';
const LS_SETTINGS = 'storymap.settings';
const KEY_MAP = 'story-map.map';
const POSITION_IN_CHAT = 1;
const MAP_DEPTH = 2;
const ROLE_SYSTEM = 0;
const ROOT_ID = 'ttsm-root';
const FAB_ID = 'ttsm-fab';
const TOAST_ID = 'ttsm-toast';

let ctx = null;
let settings = { ...DEFAULT_MAP_SETTINGS };
let state = { map: null, showToAi: true };
let selectedId = null;
let showAiText = false;
let busy = false;
let chatId = '';
let els = {};
let toastTimer = null;
let saveTimer = null;

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    boot().catch(error => console.error('[story-map] failed to start', error));
}

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

async function boot() {
    try {
        const ready = window.__TAURITAVERN__?.ready ?? window.__TAURITAVERN_MAIN_READY__;
        if (ready && typeof ready.then === 'function') {
            await ready;
        }
    } catch (error) {
        console.warn('[story-map] host ready rejected', error);
    }

    ctx = await waitFor(() => window.SillyTavern?.getContext?.(), 15000, 100);
    if (!ctx) {
        console.warn('[story-map] SillyTavern context is not available');
    }

    settings = loadSettings();
    chatId = currentChatId();
    reloadState();

    buildPanel();
    mountFab();
    mountMenuItem();
    ensureToast();
    bindEvents();

    applyMapPrompt();
    window.setTimeout(syncChat, 300);
}

function waitFor(getter, timeout = 15000, step = 100) {
    return new Promise(resolve => {
        const started = Date.now();
        const tick = () => {
            let value = null;
            try {
                value = getter();
            } catch {
                value = null;
            }
            if (value) return resolve(value);
            if (Date.now() - started >= timeout) return resolve(null);
            window.setTimeout(tick, step);
        };
        tick();
    });
}

function whenElement(selector, callback, tries = 120) {
    const element = document.querySelector(selector);
    if (element) {
        try {
            callback(element);
        } catch (error) {
            console.error(`[story-map] mount failed for ${selector}`, error);
        }
        return;
    }
    if (tries <= 0) {
        console.warn(`[story-map] element not found: ${selector}`);
        return;
    }
    window.setTimeout(() => whenElement(selector, callback, tries - 1), 100);
}

function liveCtx() {
    try {
        const fresh = window.SillyTavern?.getContext?.();
        if (fresh) {
            ctx = fresh;
            return fresh;
        }
    } catch (error) {
        console.warn('[story-map] refreshing context failed', error);
    }
    return ctx;
}

/* ------------------------------------------------------------------ *
 * Settings / per-chat state
 * ------------------------------------------------------------------ */

function clamp(value, min, max) {
    const number = Number(value);
    if (!Number.isFinite(number)) return min;
    return Math.min(Math.max(number, min), max);
}

function loadSettings() {
    try {
        const raw = window.localStorage.getItem(LS_SETTINGS);
        if (!raw) return { ...DEFAULT_MAP_SETTINGS };
        const parsed = JSON.parse(raw);
        return {
            tail: Math.round(clamp(parsed?.tail ?? DEFAULT_MAP_SETTINGS.tail, 10, 300)),
            prompt: String(parsed?.prompt || '').slice(0, 1200),
        };
    } catch {
        return { ...DEFAULT_MAP_SETTINGS };
    }
}

function saveSettings() {
    try {
        window.localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
    } catch (error) {
        console.warn('[story-map] saving settings failed', error);
    }
}

function saveSettingsSoon() {
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(saveSettings, 400);
}

function currentChatId() {
    try {
        const context = liveCtx();
        const id = context?.getCurrentChatId?.();
        if (id) return String(id);
        return String(context?.chatId || '');
    } catch {
        return '';
    }
}

function readExtension() {
    try {
        const extension = liveCtx()?.chatMetadata?.extensions?.[NS];
        return extension && typeof extension === 'object' ? extension : {};
    } catch {
        return {};
    }
}

function readState() {
    const extension = readExtension();
    const map = normalizeMap(extension.map);
    return {
        map: map.locations.length ? map : null,
        showToAi: extension.showToAi !== false,
    };
}

function reloadState() {
    state = readState();
    selectedId = null;
    showAiText = false;
}

function persist() {
    const context = liveCtx();
    const metadata = context?.chatMetadata;
    if (!metadata) return;
    if (!metadata.extensions || typeof metadata.extensions !== 'object') {
        metadata.extensions = {};
    }
    metadata.extensions[NS] = {
        map: state.map,
        showToAi: state.showToAi,
    };
    try {
        (context.saveMetadataDebounced || context.saveMetadata)?.();
    } catch (error) {
        console.warn('[story-map] saving chat metadata failed', error);
    }
}

function chatChanged() {
    const id = currentChatId();
    if (id === chatId) return false;
    chatId = id;
    return true;
}

function syncChat() {
    chatId = currentChatId();
    reloadState();
    applyMapPrompt();
    render();
}

/* ------------------------------------------------------------------ *
 * Invisible injection
 * ------------------------------------------------------------------ */

function clearMapPromptOnly() {
    try {
        liveCtx()?.setExtensionPrompt?.(KEY_MAP, '', -1, 0, false, ROLE_SYSTEM);
    } catch {
        /* ignore */
    }
}

function applyMapPrompt() {
    const context = liveCtx();
    if (typeof context?.setExtensionPrompt !== 'function') return false;
    const block = state.map && state.showToAi ? mapToAiBlock(state.map) : '';
    try {
        context.setExtensionPrompt(
            KEY_MAP,
            block,
            block ? POSITION_IN_CHAT : -1,
            block ? MAP_DEPTH : 0,
            false,
            ROLE_SYSTEM,
        );
        return true;
    } catch (error) {
        console.warn('[story-map] injecting map prompt failed', error);
        return false;
    }
}

/* ------------------------------------------------------------------ *
 * AI generation
 * ------------------------------------------------------------------ */

async function generateMap() {
    if (busy) return;
    const context = liveCtx();
    if (typeof context?.generateQuietPrompt !== 'function') {
        toast('当前环境不支持后台生成');
        return;
    }
    if (chatChanged()) {
        reloadState();
    }
    const chat = Array.isArray(context.chat) ? context.chat : [];
    const messages = chat.slice(-Math.max(10, Number(settings.tail) || DEFAULT_MAP_SETTINGS.tail));
    if (!messages.length) {
        toast('这个聊天还没有消息');
        return;
    }

    const hadMapInjection = Boolean(state.map && state.showToAi);
    if (hadMapInjection) clearMapPromptOnly();

    const startedChat = chatId;
    busy = true;
    render();
    try {
        const raw = await context.generateQuietPrompt({
            quietPrompt: buildMapPrompt(messages, 3600, settings.prompt, state.map),
            responseLength: 1600,
        });
        if (currentChatId() !== startedChat) {
            toast('聊天已切换，这张地图没有写入');
            return;
        }
        const parsed = extractMapJson(raw);
        const map = normalizeMap(parsed, Date.now());
        if (!map.locations.length) {
            toast('AI 没给出可用的地点，换一段剧情再试');
            return;
        }
        map.at = Date.now();
        map.index = Array.isArray(context.chat) ? context.chat.length : 0;
        state.map = map;
        selectedId = null;
        persist();
        applyMapPrompt();
        toast(`地图已更新：${map.locations.length} 个地点`);
    } catch (error) {
        console.error('[story-map] generate failed', error);
        toast(`生成失败：${shortError(error)}`);
    } finally {
        busy = false;
        applyMapPrompt();
        render();
    }
}

function toggleAi() {
    if (!state.map) return;
    state.showToAi = !state.showToAi;
    persist();
    applyMapPrompt();
    render();
    toast(state.showToAi ? 'AI 现在能看到这张地图' : '已对 AI 隐藏这张地图');
}

async function clearMap() {
    if (!state.map || busy) return;
    const ok = await confirmDialog('清空当前地图？');
    if (!ok) return;
    state.map = null;
    selectedId = null;
    showAiText = false;
    persist();
    applyMapPrompt();
    render();
    toast('地图已清空');
}

/* ------------------------------------------------------------------ *
 * Events
 * ------------------------------------------------------------------ */

function bindEvents() {
    const context = liveCtx();
    const events = context?.eventSource;
    if (!events) return;
    try {
        const types = context.eventTypes || {};
        if (types.CHAT_CHANGED) {
            events.on(types.CHAT_CHANGED, () => window.setTimeout(syncChat, 200));
        }
        if (types.CHAT_LOADED) {
            events.on(types.CHAT_LOADED, () => window.setTimeout(syncChat, 0));
        }
        if (types.MESSAGE_DELETED) {
            events.on(types.MESSAGE_DELETED, () => window.setTimeout(() => {
                chatChanged();
                applyMapPrompt();
            }, 0));
        }
        if (types.GENERATION_STARTED) {
            events.on(types.GENERATION_STARTED, () => {
                // 宿主在重置消息 / 切换聊天时可能清空 extension_prompts，
                // 每次生成前都按当前聊天状态补回地图。
                if (chatChanged()) {
                    reloadState();
                    render();
                }
                applyMapPrompt();
            });
        }
    } catch (error) {
        console.warn('[story-map] binding events failed', error);
    }
}

/* ------------------------------------------------------------------ *
 * UI — panel
 * ------------------------------------------------------------------ */

function buildPanel() {
    if (document.getElementById(ROOT_ID)) return;
    const root = document.createElement('div');
    root.id = ROOT_ID;
    root.className = 'ttsm-root';
    root.hidden = true;
    root.innerHTML = `
<div class="ttsm-backdrop" data-act="close"></div>
<section class="ttsm-panel" role="dialog" aria-modal="true" aria-labelledby="ttsm-title">
    <header class="ttsm-head">
        <div class="ttsm-title" id="ttsm-title"><i class="fa-solid fa-map"></i><span>剧情地图</span></div>
        <div class="ttsm-head-actions">
            <button type="button" class="ttsm-icon-btn" data-act="generate" title="根据当前剧情生成 / 更新地图" aria-label="生成地图"><i class="fa-solid fa-wand-magic-sparkles"></i></button>
            <button type="button" class="ttsm-icon-btn" data-act="toggle-max" title="放大 / 还原" aria-label="放大或还原"><i class="fa-solid fa-expand"></i></button>
            <button type="button" class="ttsm-icon-btn" data-act="close" title="关闭" aria-label="关闭"><i class="fa-solid fa-xmark"></i></button>
        </div>
    </header>
    <div class="ttsm-body"></div>
</section>`;
    document.body.appendChild(root);
    els.root = root;
    els.body = root.querySelector('.ttsm-body');
    root.addEventListener('click', onClick);
    root.addEventListener('input', onInput);
    root.addEventListener('change', onChange);
}

function mountFab() {
    if (document.getElementById(FAB_ID)) return;
    const button = document.createElement('button');
    button.id = FAB_ID;
    button.type = 'button';
    button.title = '剧情地图';
    button.setAttribute('aria-label', '打开剧情地图');
    button.innerHTML = '<i class="fa-solid fa-map"></i><span>地图</span>';
    button.addEventListener('click', openPanel);
    document.body.appendChild(button);
}

function mountMenuItem() {
    whenElement('#extensionsMenu', menu => {
        if (!menu || document.getElementById('ttsm-menu-item')) return;
        const item = document.createElement('button');
        item.id = 'ttsm-menu-item';
        item.type = 'button';
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.innerHTML = '<i class="fa-solid fa-map"></i><span>剧情地图</span>';
        item.addEventListener('click', openPanel);
        menu.appendChild(item);
    });
}

function openPanel() {
    els.root.hidden = false;
    els.root.classList.add('is-open');
    syncPanelState();
    render();
}

function closePanel() {
    els.root.classList.remove('is-open');
    els.root.classList.remove('is-max');
    els.root.hidden = true;
}

function syncPanelState() {
    if (chatChanged()) {
        reloadState();
        applyMapPrompt();
    }
}

function onClick(event) {
    const locEl = event.target.closest?.('[data-loc-id]');
    if (locEl && els.root.contains(locEl)) {
        selectedId = locEl.dataset.locId || null;
        render();
        return;
    }
    const target = event.target.closest?.('[data-act]');
    if (!target) return;
    const action = target.dataset.act;
    if (action === 'close') {
        closePanel();
    } else if (action === 'generate') {
        generateMap();
    } else if (action === 'toggle-max') {
        els.root.classList.toggle('is-max');
    } else if (action === 'toggle-ai') {
        toggleAi();
    } else if (action === 'toggle-text') {
        showAiText = !showAiText;
        render();
    } else if (action === 'clear') {
        clearMap();
    }
}

function onInput(event) {
    const field = event.target.closest?.('[data-bind]');
    if (!field) return;
    if (field.dataset.bind === 'prompt') {
        settings.prompt = String(field.value || '').slice(0, 1200);
        saveSettingsSoon();
    }
}

function onChange(event) {
    const field = event.target.closest?.('[data-bind]');
    if (!field) return;
    if (field.dataset.bind === 'tail') {
        settings.tail = Math.round(clamp(field.value, 10, 300));
        field.value = String(settings.tail);
        saveSettings();
    } else if (field.dataset.bind === 'prompt') {
        settings.prompt = String(field.value || '').slice(0, 1200);
        saveSettings();
    }
}

/* ------------------------------------------------------------------ *
 * UI — render
 * ------------------------------------------------------------------ */

function render() {
    if (!els.body) return;
    const map = state.map;
    if (!map) {
        els.body.innerHTML = `
<div class="ttsm-empty">
    <i class="fa-solid fa-map-location-dot"></i>
    <p>还没有地图</p>
    <small>让 AI 根据当前剧情里的地点、路线和方位，画一张这个故事的当前地图。地图只保存在这个聊天里。</small>
    <button type="button" class="ttsm-btn primary" data-act="generate" ${busy ? 'disabled' : ''}>
        <i class="fa-solid fa-wand-magic-sparkles"></i><span>${busy ? 'AI 正在制图…' : '根据当前剧情生成地图'}</span>
    </button>
</div>
<div class="ttsm-gen-block">${promptSettingsHtml()}</div>`;
        return;
    }

    const aiOn = state.showToAi;
    els.body.innerHTML = `
<div class="ttsm-map-wrap">${renderSvg(map)}</div>
${locationInfoHtml(map)}
<p class="ttsm-meta">${escapeHtml(metaText(map))}</p>
<div class="ttsm-actions">
    <button type="button" class="ttsm-btn primary" data-act="generate" ${busy ? 'disabled' : ''}>
        <i class="fa-solid fa-wand-magic-sparkles"></i><span>${busy ? '制图中…' : '按最新剧情更新'}</span>
    </button>
    <button type="button" class="ttsm-btn${aiOn ? ' is-on' : ''}" data-act="toggle-ai" title="切换 AI 是否能在后台看到这张地图">
        <i class="fa-solid fa-brain"></i><span>AI 可见：${aiOn ? '开' : '关'}</span>
    </button>
    <button type="button" class="ttsm-btn ghost" data-act="toggle-text">${showAiText ? '收起文本' : '给 AI 的文本'}</button>
    <button type="button" class="ttsm-btn ghost danger" data-act="clear">清空</button>
</div>
${showAiText ? `<pre class="ttsm-ai-text">${escapeHtml(mapToAiBlock(map))}</pre>` : ''}
<details class="ttsm-gen">
    <summary>生成设置</summary>
    ${promptSettingsHtml()}
</details>`;
}

function promptSettingsHtml() {
    return `
<label class="ttsm-field"><span>制图提示词（可选，告诉 AI 这次该侧重画什么）</span>
    <textarea data-bind="prompt" rows="2" maxlength="1200" placeholder="例如：只画海港和地下城；西边是雪山，东边是王都…">${escapeHtml(settings.prompt)}</textarea>
</label>
<label class="ttsm-field ttsm-field-inline"><span>参考最近</span>
    <input type="number" data-bind="tail" min="10" max="300" value="${settings.tail}"><span>条剧情消息</span>
</label>`;
}

function metaText(map) {
    const parts = [`生成于 ${formatTime(map.at)}`, `覆盖到第 ${map.index} 条`];
    parts.push(`${map.locations.length} 个地点`, `${map.routes.length} 条路线`);
    return parts.join(' · ');
}

function locationInfoHtml(map) {
    const selected = selectedId ? map.locations.find(loc => loc.id === selectedId) : null;
    if (selected) {
        const meta = LOCATION_KINDS[selected.kind] || LOCATION_KINDS.other;
        return `
<div class="ttsm-loc-card">
    <div class="ttsm-loc-head">
        <span class="ttsm-mark" style="background:${meta.color}">${meta.glyph}</span>
        <div><b>${escapeHtml(selected.name)}</b><small>${meta.label} · ${relativeArea(selected.x, selected.y)}</small></div>
    </div>
    <p>${escapeHtml(selected.description || '剧情里还没有更多描述。')}</p>
</div>`;
    }
    const hint = map.notes ? `点地图上的地点查看详情；${map.notes}` : '点地图上的地点查看详情';
    return `<div class="ttsm-loc-card ttsm-hint"><i class="fa-solid fa-hand-pointer"></i><span>${escapeHtml(hint)}</span></div>`;
}

/* ------------------------------------------------------------------ *
 * UI — SVG
 * ------------------------------------------------------------------ */

function renderSvg(map) {
    const W = 1000;
    const H = 720;
    const PAD_X = 76;
    const TOP = 124;
    const BOTTOM = 54;
    const toX = value => PAD_X + (clamp(value, 0, 100) / 100) * (W - PAD_X * 2);
    const toY = value => TOP + (clamp(value, 0, 100) / 100) * (H - TOP - BOTTOM);
    const positions = new Map(map.locations.map(loc => [loc.id, { x: toX(loc.x), y: toY(loc.y) }]));

    const gridLines = [];
    for (let i = 1; i <= 3; i++) {
        const gx = PAD_X + (W - PAD_X * 2) * (i / 4);
        const gy = TOP + (H - TOP - BOTTOM) * (i / 4);
        gridLines.push(`<line x1="${gx}" y1="${TOP - 8}" x2="${gx}" y2="${H - BOTTOM + 8}"/>`);
        gridLines.push(`<line x1="${PAD_X - 8}" y1="${gy}" x2="${W - PAD_X + 8}" y2="${gy}"/>`);
    }

    const routes = map.routes.map(route => {
        const a = positions.get(route.from);
        const b = positions.get(route.to);
        if (!a || !b) return '';
        const meta = ROUTE_KINDS[route.kind] || ROUTE_KINDS.other;
        const dash = meta.dash ? ` stroke-dasharray="${meta.dash}"` : '';
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        const label = route.label && route.label !== meta.label
            ? `<text class="ttsm-route-label" x="${round(midX)}" y="${round(midY - 7)}">${escapeHtml(clip(route.label, 14))}</text>`
            : '';
        return `<line class="ttsm-route" x1="${round(a.x)}" y1="${round(a.y)}" x2="${round(b.x)}" y2="${round(b.y)}" stroke="${meta.color}"${dash}/>${label}`;
    }).join('');

    const locations = map.locations.map(loc => {
        const point = positions.get(loc.id);
        const meta = LOCATION_KINDS[loc.kind] || LOCATION_KINDS.other;
        const selected = loc.id === selectedId;
        const labelY = point.y > H - 96 ? point.y - 32 : point.y + 46;
        const ring = selected
            ? `<circle class="ttsm-loc-ring" cx="${round(point.x)}" cy="${round(point.y)}" r="29"/>`
            : '';
        return `<g class="ttsm-loc${selected ? ' is-selected' : ''}" data-loc-id="${escapeAttr(loc.id)}" role="button" aria-label="${escapeAttr(loc.name)}">
            ${ring}
            <circle class="ttsm-loc-dot" cx="${round(point.x)}" cy="${round(point.y)}" r="20" fill="${meta.color}"/>
            <text class="ttsm-loc-glyph" x="${round(point.x)}" y="${round(point.y + 6.5)}">${meta.glyph}</text>
            <text class="ttsm-loc-label" x="${round(point.x)}" y="${round(labelY)}">${escapeHtml(clip(loc.name, 14))}</text>
        </g>`;
    }).join('');

    const title = escapeHtml(clip(map.title, 22));
    const subtitle = escapeHtml(clip(map.subtitle, 34));
    return `<svg class="ttsm-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="剧情地图：${escapeAttr(map.title)}">
<defs>
    <radialGradient id="ttsm-paper" cx="28%" cy="16%" r="96%">
        <stop offset="0%" stop-color="#f5ead0"/>
        <stop offset="58%" stop-color="#ead8b3"/>
        <stop offset="100%" stop-color="#d9c293"/>
    </radialGradient>
</defs>
<rect x="0" y="0" width="${W}" height="${H}" fill="url(#ttsm-paper)"/>
<rect x="17" y="17" width="${W - 34}" height="${H - 34}" rx="16" fill="none" stroke="#8b6d45" stroke-width="3"/>
<rect x="26" y="26" width="${W - 52}" height="${H - 52}" rx="12" fill="none" stroke="#8b6d45" stroke-width="1" opacity="0.45"/>
<g class="ttsm-grid">${gridLines.join('')}</g>
<text class="ttsm-map-title" x="46" y="56">${title}</text>
${subtitle ? `<text class="ttsm-map-subtitle" x="46" y="88">${subtitle}</text>` : ''}
<g class="ttsm-compass" transform="translate(922 64)">
    <circle cx="0" cy="0" r="28" fill="rgba(246,236,214,0.55)" stroke="#8b6d45" stroke-width="2"/>
    <line x1="0" y1="-18" x2="0" y2="18" stroke="#6e5434" stroke-width="2"/>
    <line x1="-18" y1="0" x2="18" y2="0" stroke="#6e5434" stroke-width="2"/>
    <polygon points="0,-20 5,-4 -5,-4" fill="#8a3d2e"/>
    <text x="0" y="-25" text-anchor="middle" class="ttsm-compass-n">北</text>
</g>
${routes}
${locations}
</svg>`;
}

/* ------------------------------------------------------------------ *
 * Misc UI
 * ------------------------------------------------------------------ */

function ensureToast() {
    if (document.getElementById(TOAST_ID)) return;
    const node = document.createElement('div');
    node.id = TOAST_ID;
    document.body.appendChild(node);
}

function toast(text) {
    const node = document.getElementById(TOAST_ID);
    if (!node) {
        if (window.toastr?.info) {
            window.toastr.info(text);
        } else {
            console.log('[story-map]', text);
        }
        return;
    }
    node.textContent = text;
    node.classList.add('is-show');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => node.classList.remove('is-show'), 2400);
}

async function confirmDialog(text) {
    try {
        const context = liveCtx();
        if (context?.callGenericPopup && context.POPUP_TYPE) {
            const result = await context.callGenericPopup(text, context.POPUP_TYPE.CONFIRM);
            return result === context.POPUP_RESULT?.AFFIRMATIVE;
        }
    } catch (error) {
        console.warn('[story-map] popup failed', error);
    }
    return window.confirm(text);
}

function round(value) {
    return Math.round(Number(value) * 10) / 10;
}

function clip(text, max) {
    const string = String(text ?? '');
    return string.length > max ? `${string.slice(0, Math.max(0, max - 1))}…` : string;
}

function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function escapeAttr(text) {
    return escapeHtml(text).replace(/'/g, '&#39;');
}

function formatTime(timestamp) {
    if (!timestamp) return '未知时间';
    try {
        const date = new Date(timestamp);
        const pad = number => String(number).padStart(2, '0');
        return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    } catch {
        return '未知时间';
    }
}

function shortError(error) {
    const text = String(error?.message || error || '');
    return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}
