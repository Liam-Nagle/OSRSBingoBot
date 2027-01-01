// ============================================================
// Boards & Events (multi-board)
// ============================================================
// An EVENT is the container (name + dates); BOARDS live inside it. The original board is board "main" inside
// event "main". This file owns: which board is on screen (and the switcher), the leaderboard scopes (one board /
// an event's combined standings / a hand-picked set), the analytics scope, and the admin screen for managing
// events and boards.
//
// Loaded BEFORE app.js (app.js calls BoardsUI during init) and relies on its globals at call time:
// API_URL, isAdmin, bingoData, currentPlayer, refreshFromAPI, loadAnalyticsWithFilters.

const BoardsUI = (() => {
    const MAIN = 'main';
    const MANY_BOARDS = 6;      // above this many boards in one event, switch from buttons to a dropdown
    const LS_BOARD = 'currentBoardId';

    let events = [];            // [{event_id, eventName, enabled, startDate, endDate, boards: [...]}]
    let boards = [];            // flat board summaries, each with .event attached
    let currentId = MAIN;
    let lbScope = 'board';      // 'board' | 'event:<id>' | 'boards:<id>,<id>'
    let lbCustom = [];          // ids ticked for a custom combination
    let analyticsScope = '';    // '' = original behaviour; otherwise a scope string for the server
    let statsScope = '';        // shared by the KC gained / luck / personal bests screens, same idea
    let lbTimer = null;

    const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const jsq = v => String(v ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const adminPw = () => sessionStorage.getItem('adminPassword');
    // Draft boards/events are hidden from everyone but the admin, who proves it with this header on reads.
    const readHeaders = () => (typeof isAdmin !== 'undefined' && isAdmin && adminPw() ? { 'X-Admin-Password': adminPw() } : {});

    // ---- index --------------------------------------------------------------------------------
    async function loadIndex() {
        try {
            const response = await fetch(`${API_URL}/events`, { headers: readHeaders() });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            events = data.events || [];
            boards = events.flatMap(ev => (ev.boards || []).map(b => ({ ...b, event: ev })));
        } catch (e) {
            // Older API or offline: behave exactly like the single-board site.
            events = [];
            boards = [];
        }
        if (!boards.some(b => b.meta.board_id === currentId)) currentId = MAIN;
    }

    function windowOf(b) {
        const start = b.meta.startDate || b.event.startDate;
        const end = b.meta.endDate || b.event.endDate;
        return [start ? new Date(start) : null, end ? new Date(end) : null];
    }

    function statusOf(b) {
        const [start, end] = windowOf(b);
        const now = new Date();
        if (b.meta.draft || b.event.draft) return 'draft';
        if (!b.meta.enabled || !b.event.enabled) return 'off';
        if (start && now < start) return 'upcoming';
        if (end && now > end) return 'ended';
        return 'live';
    }

    // [start, end] dates of the board being viewed (its own, else its event's).
    const currentWindow = () => (current() ? windowOf(current()) : [null, null]);

    function pickDefaultBoard() {
        try {
            const saved = boards.find(b => b.meta.board_id === localStorage.getItem(LS_BOARD));
            // A remembered board that has finished (or been switched off) gives way to a live one.
            if (saved && (!['ended', 'off'].includes(statusOf(saved)) || !boards.some(b => statusOf(b) === 'live'))) {
                return saved.meta.board_id;
            }
        } catch (e) { /* storage unavailable */ }
        // Otherwise the most recently started board that is running right now (falls back to the original).
        const live = boards.filter(b => statusOf(b) === 'live' && b.meta.board_id !== MAIN);
        if (live.length) {
            live.sort((a, b) => (windowOf(b)[0] || 0) - (windowOf(a)[0] || 0));
            return live[0].meta.board_id;
        }
        return MAIN;
    }

    async function init() {
        await loadIndex();
        currentId = pickDefaultBoard();
        renderAll();
        if (!lbTimer) lbTimer = setInterval(() => { if (needsServerLeaderboard()) renderServerLeaderboard(); }, 15000);
    }

    async function refreshIndex() {
        await loadIndex();
        renderAll();
    }

    const currentBoardId = () => currentId;
    const current = () => boards.find(b => b.meta.board_id === currentId) || null;
    const isMain = () => currentId === MAIN;
    // "?board=x" / "&board=x" fragment for APIs, empty for the original board so its URLs stay exactly as they were
    const boardQuery = (prefix = '?') => (currentId === MAIN ? '' : `${prefix}board=${encodeURIComponent(currentId)}`);

    // ---- switcher -----------------------------------------------------------------------------
    function renderSwitcher() {
        const bar = document.getElementById('boardSwitcher');
        if (!bar) return;
        if (boards.length <= 1) { bar.style.display = 'none'; bar.innerHTML = ''; return; }
        bar.style.display = '';
        // While something is live, finished events drop out of the switcher (they are under Past Bingos).
        const somethingLive = boards.some(b => statusOf(b) === 'live');
        const finished = ev => !!ev.endDate && new Date(ev.endDate) < new Date();
        const groups = events.filter(ev => (ev.boards || []).length
            && (!somethingLive || !finished(ev) || ev.boards.some(b => b.meta.board_id === currentId)));
        const showEventNames = groups.length > 1;
        const pill = (b, ev) => {
            const id = b.meta.board_id;
            const st = statusOf({ ...b, event: ev });
            const tag = st === 'live' ? '' : `<small class="board-pill-tag board-pill-${st}">${st}</small>`;
            return `<button class="board-pill ${id === currentId ? 'active' : ''}" onclick="BoardsUI.switchBoard('${jsq(id)}')" title="${esc(b.meta.label || '')}">
                ${esc(b.meta.name)}${b.meta.label ? ` <small>${esc(b.meta.label)}</small>` : ''}${tag}</button>`;
        };
        bar.innerHTML = groups.map(ev => {
            const list = ev.boards || [];
            let inner;
            if (list.length <= MANY_BOARDS) {
                inner = list.map(b => pill(b, ev)).join('');
            } else {
                // Lots of boards (e.g. a year with 12 monthly boards): boards that span the whole event stay as
                // buttons; the dated ones go in a dropdown in date order with previous/next arrows.
                const whole = list.filter(b => !b.meta.startDate && !b.meta.endDate);
                const dated = list.filter(b => b.meta.startDate || b.meta.endDate)
                    .sort((a, b) => (windowOf({ ...a, event: ev })[0] || 0) - (windowOf({ ...b, event: ev })[0] || 0));
                const inDated = dated.some(b => b.meta.board_id === currentId);
                const fmt = d => (d ? d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '…');
                inner = whole.map(b => pill(b, ev)).join('') + `
                    <span class="board-step ${inDated ? 'active' : ''}">
                        <button class="board-step-btn" onclick="BoardsUI.stepBoard(-1)" title="Previous board" ${inDated ? '' : 'disabled'}>◀</button>
                        <select class="board-step-select" onchange="BoardsUI.switchBoard(this.value)">
                            ${inDated ? '' : '<option value="">Pick a board…</option>'}
                            ${dated.map(b => {
                                const [s, e] = windowOf({ ...b, event: ev });
                                const st = statusOf({ ...b, event: ev });
                                return `<option value="${esc(b.meta.board_id)}" ${b.meta.board_id === currentId ? 'selected' : ''}>${esc(b.meta.name)} (${fmt(s)} – ${fmt(e)})${st === 'live' ? ' • live' : st === 'upcoming' ? ' • upcoming' : ''}</option>`;
                            }).join('')}
                        </select>
                        <button class="board-step-btn" onclick="BoardsUI.stepBoard(1)" title="Next board" ${inDated ? '' : 'disabled'}>▶</button>
                    </span>`;
            }
            return `<div class="board-switch-group">
                ${showEventNames ? `<span class="board-switch-event">${esc(ev.eventName)}</span>` : ''}${inner}</div>`;
        }).join('');
    }

    // Previous/next dated board within the current board's event (date order)
    function stepBoard(delta) {
        const b = current();
        if (!b) return;
        const dated = (b.event.boards || []).filter(x => x.meta.startDate || x.meta.endDate)
            .sort((x, y) => (windowOf({ ...x, event: b.event })[0] || 0) - (windowOf({ ...y, event: b.event })[0] || 0));
        const i = dated.findIndex(x => x.meta.board_id === currentId);
        const next = dated[i + delta];
        if (next) switchBoard(next.meta.board_id);
    }

    async function switchBoard(id) {
        if (id === currentId) return;
        currentId = id;
        lbScope = 'board';
        try { localStorage.setItem(LS_BOARD, id); } catch (e) { /* ignore */ }
        renderAll();
        if (typeof resetBoardView === 'function') resetBoardView();
        await refreshFromAPI(true);
        if (typeof loadTotalValueLooted === 'function') loadTotalValueLooted();
    }

    // ---- leaderboard --------------------------------------------------------------------------
    function combinableEvents() {
        return events.filter(ev => (ev.boards || []).filter(b => b.meta.inCombined).length >= 2);
    }

    function needsServerLeaderboard() {
        return lbScope !== 'board' || !!(typeof bingoData !== 'undefined' && bingoData && bingoData.teamMode);
    }

    function leaderboardTitle() {
        if (boards.length <= 1) return '🏆 Leaderboard 🏆';
        if (lbScope.startsWith('event:')) {
            const ev = events.find(e => e.event_id === lbScope.slice(6));
            return `🏆 ${esc(ev ? ev.eventName : 'Combined')} — Combined 🏆`;
        }
        if (lbScope.startsWith('boards:')) return '🏆 Combined (custom) 🏆';
        const b = current();
        return `🏆 ${esc(b ? b.meta.name : 'Leaderboard')} Leaderboard 🏆`;
    }

    function renderLeaderboardBar() {
        const title = document.getElementById('leaderboardTitle');
        if (title) title.innerHTML = leaderboardTitle();
        const bar = document.getElementById('leaderboardScopeBar');
        if (!bar) return;
        if (boards.length <= 1) { bar.innerHTML = ''; return; }
        const combos = combinableEvents();
        const b = current();
        const options = [`<option value="board" ${lbScope === 'board' ? 'selected' : ''}>${esc(b ? b.meta.name : 'This board')}</option>`]
            .concat(combos.map(ev => `<option value="event:${esc(ev.event_id)}" ${lbScope === 'event:' + ev.event_id ? 'selected' : ''}>${esc(ev.eventName)} — combined</option>`))
            .concat([`<option value="custom" ${lbScope.startsWith('boards:') ? 'selected' : ''}>Custom combination…</option>`]);
        const picker = (lbScope.startsWith('boards:') || lbScope === 'custom-open') ? `
            <div class="lb-custom">${boards.map(x => `
                <label><input type="checkbox" ${lbCustom.includes(x.meta.board_id) ? 'checked' : ''}
                    onchange="BoardsUI.toggleCustom('${jsq(x.meta.board_id)}', this.checked)"> ${esc(x.meta.name)}</label>`).join('')}
            </div>` : '';
        bar.innerHTML = `<select class="lb-scope-select" onchange="BoardsUI.setLeaderboardScope(this.value)">${options.join('')}</select>${picker}`;
    }

    function setLeaderboardScope(value) {
        if (value === 'custom') {
            if (!lbCustom.length) lbCustom = boards.map(x => x.meta.board_id).slice(0, 2);
            lbScope = `boards:${lbCustom.join(',')}`;
        } else {
            lbScope = value;
        }
        renderLeaderboardBar();
        refreshLeaderboard();
    }

    function toggleCustom(id, on) {
        lbCustom = on ? [...new Set([...lbCustom, id])] : lbCustom.filter(x => x !== id);
        lbScope = lbCustom.length ? `boards:${lbCustom.join(',')}` : 'board';
        renderLeaderboardBar();
        refreshLeaderboard();
    }

    function refreshLeaderboard() {
        if (typeof updatePlayerStats === 'function') updatePlayerStats();
    }

    function serverScopeParam() {
        return lbScope === 'board' ? `board:${currentId}` : lbScope;
    }

    async function renderServerLeaderboard() {
        const statsDiv = document.getElementById('playerStats');
        if (!statsDiv) return;
        const requested = serverScopeParam();
        try {
            const response = await fetch(`${API_URL}/leaderboard?scope=${encodeURIComponent(requested)}`, { headers: readHeaders() });
            const data = await response.json();
            if (requested !== serverScopeParam()) return; // user changed scope while this was loading
            if (!response.ok) throw new Error(data.error || 'Could not load standings');
            const rows = data.rows || [];
            if (!rows.length) { statsDiv.innerHTML = '<div class="no-players">No drops recorded yet!</div>'; return; }
            const medals = ['🥇', '🥈', '🥉'];
            const multi = data.combined && (data.boards || []).length > 1;
            statsDiv.innerHTML = rows.map((r, i) => {
                const medal = r.rank <= 3 ? medals[r.rank - 1] : '';
                const rankClass = r.rank <= 3 ? `rank-${r.rank}` : '';
                const sub = data.teamMode && r.members ? `<div class="player-stats">👥 ${r.members.map(esc).join(', ')}</div>` : '';
                const breakdown = multi ? `<div class="player-stats lb-breakdown">${Object.values(r.breakdown || {}).map(x =>
                    `${esc(x.name)}: ${Number(x.points).toLocaleString()}${x.weighted !== x.points ? ` (×${(x.weighted / (x.points || 1)).toFixed(2).replace(/\.?0+$/, '')})` : ''}`).join(' · ')}</div>` : '';
                const clickable = !data.teamMode;
                return `
                    <div class="player-card ${rankClass}" data-player="${esc(r.name)}"
                        ${clickable ? `onclick="viewAsPlayer('${jsq(r.name)}')" style="cursor:pointer;"` : ''}>
                        ${medal ? `<div class="player-rank">${medal}</div>` : ''}
                        <div class="player-name">${esc(r.name)}</div>
                        <div class="player-score">${Number(r.points).toLocaleString()} points</div>
                        <div class="player-stats">${r.tiles} tile${r.tiles === 1 ? '' : 's'} completed
                            ${r.line_bonus > 0 ? `<span class="bonus-badge">+${r.line_bonus} bonus</span>` : ''}</div>
                        ${sub}${breakdown}
                    </div>`;
            }).join('');
        } catch (e) {
            statsDiv.innerHTML = `<div class="no-players">Could not load standings (${esc(e.message)})</div>`;
        }
    }

    // ---- analytics scope ----------------------------------------------------------------------
    function populateAnalyticsScope() {
        const select = document.getElementById('analyticsScopeSelect');
        if (!select) return;
        const wrap = document.getElementById('analyticsScopeWrap');
        if (wrap) wrap.style.display = boards.length > 1 || analyticsScope ? '' : 'none';
        const opts = ['<option value="">Default (current bingo / all time)</option>'];
        boards.forEach(b => opts.push(`<option value="board:${esc(b.meta.board_id)}">Board: ${esc(b.meta.name)}</option>`));
        combinableEvents().forEach(ev => opts.push(`<option value="event:${esc(ev.event_id)}">Combined: ${esc(ev.eventName)}</option>`));
        opts.push('<option value="range">Custom date range…</option>');
        select.innerHTML = opts.join('');
        select.value = analyticsScope.startsWith('range:') ? 'range' : analyticsScope;
    }

    function setAnalyticsScope(value) {
        const rangeBox = document.getElementById('analyticsRangeBox');
        if (rangeBox) rangeBox.style.display = value === 'range' ? '' : 'none';
        if (value === 'range') { applyAnalyticsRange(); return; }
        analyticsScope = value || '';
        afterAnalyticsScopeChange();
    }

    function applyAnalyticsRange() {
        const from = document.getElementById('analyticsRangeFrom')?.value;
        const to = document.getElementById('analyticsRangeTo')?.value;
        if (!from && !to) return;
        const iso = v => (v ? new Date(v).toISOString() : '');
        analyticsScope = `range:${iso(from)},${iso(to)}`;
        afterAnalyticsScopeChange();
    }

    async function afterAnalyticsScopeChange() {
        ['analyticsModeBingo', 'analyticsModeAlltime'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.classList.toggle('active', !analyticsScope && (id === 'analyticsModeBingo') === (_analyticsMode === 'bingo'));
        });
        const label = document.getElementById('analyticsModeLabel');
        if (label) {
            if (!analyticsScope) {
                if (typeof updateAnalyticsModeLabel === 'function') updateAnalyticsModeLabel();
            } else {
                label.textContent = 'Loading…';
                try {
                    const r = await fetch(`${API_URL}/scope/windows?scope=${encodeURIComponent(analyticsScope)}`);
                    const d = await r.json();
                    const parts = (d.windows || []).map(w => `${w.start ? new Date(w.start).toLocaleDateString() : '…'} – ${w.end ? new Date(w.end).toLocaleDateString() : 'now'}`);
                    label.textContent = `Showing ${d.label}${parts.length ? ` (${parts.join(', ')})` : ''}`;
                } catch (e) { label.textContent = 'Showing selected scope'; }
            }
        }
        if (typeof loadAnalyticsWithFilters === 'function') loadAnalyticsWithFilters();
    }

    function clearAnalyticsScope() {
        if (!analyticsScope) return;
        analyticsScope = '';
        const select = document.getElementById('analyticsScopeSelect');
        if (select) select.value = '';
        const rangeBox = document.getElementById('analyticsRangeBox');
        if (rangeBox) rangeBox.style.display = 'none';
    }

    const hasAnalyticsScope = () => !!analyticsScope;
    // Adds ?scope= to a URLSearchParams when an explicit scope is chosen; returns whether it did.
    function applyAnalyticsScope(params) {
        if (!analyticsScope) return false;
        params.delete('start_date');
        params.set('scope', analyticsScope);
        return true;
    }
    // "?scope=..." / "&scope=..." for URLs built as strings
    const analyticsScopeQuery = (prefix = '?') => (analyticsScope ? `${prefix}scope=${encodeURIComponent(analyticsScope)}` : '');

    // ---- stats scope (KC gained, luck, personal bests) -----------------------------------------
    function statsScopeOptions(selected) {
        const opts = [`<option value="">Default (current bingo)</option>`];
        boards.forEach(b => opts.push(`<option value="board:${esc(b.meta.board_id)}">Board: ${esc(b.meta.name)}</option>`));
        events.filter(ev => (ev.boards || []).length).forEach(ev =>
            opts.push(`<option value="event:${esc(ev.event_id)}">Whole event: ${esc(ev.eventName)}</option>`));
        opts.push('<option value="range">Custom date range…</option>');
        const html = opts.join('');
        const want = selected.startsWith('range:') ? 'range' : selected;
        return html.replace(`value="${want}"`, `value="${want}" selected`);
    }

    function mountStatsScope(hostId) {
        const host = document.getElementById(hostId);
        if (!host) return;
        if (boards.length <= 1 && !statsScope) { host.innerHTML = ''; return; }
        const isRange = statsScope.startsWith('range:');
        const [from, to] = isRange ? statsScope.slice(6).split(',') : ['', ''];
        host.innerHTML = `
            <label style="font-size:13px; color:#6b4423; font-weight:bold;">Scope:</label>
            <select onchange="BoardsUI.setStatsScope(this.value, '${hostId}')" style="margin-left:6px;">${statsScopeOptions(statsScope)}</select>
            <span id="${hostId}Range" style="${isRange ? '' : 'display:none;'} margin-left:8px;">
                <input type="datetime-local" id="${hostId}From" value="${toLocalInput(from)}" onchange="BoardsUI.applyStatsRange('${hostId}')">
                →
                <input type="datetime-local" id="${hostId}To" value="${toLocalInput(to)}" onchange="BoardsUI.applyStatsRange('${hostId}')">
            </span>`;
    }

    function remountStatsScopes(except) {
        ['kcScopeHost', 'pbScopeHost'].filter(h => h !== except).forEach(mountStatsScope);
    }

    function setStatsScope(value, hostId) {
        if (value === 'range') {
            const box = document.getElementById(`${hostId}Range`);
            if (box) box.style.display = '';
            applyStatsRange(hostId);
            return;
        }
        statsScope = value || '';
        remountStatsScopes(hostId);
        notifyStatsScopeChanged();
    }

    function applyStatsRange(hostId) {
        const from = document.getElementById(`${hostId}From`)?.value;
        const to = document.getElementById(`${hostId}To`)?.value;
        if (!from && !to) return;
        const iso = v => (v ? new Date(v).toISOString() : '');
        statsScope = `range:${iso(from)},${iso(to)}`;
        remountStatsScopes(hostId);
        notifyStatsScopeChanged();
    }

    function notifyStatsScopeChanged() {
        if (typeof kcScopeChanged === 'function') kcScopeChanged();
        if (typeof pbScopeChanged === 'function') pbScopeChanged();
    }

    const hasStatsScope = () => !!statsScope;
    const statsScopeQuery = (prefix = '?') => (statsScope ? `${prefix}scope=${encodeURIComponent(statsScope)}` : '');

    // ---- shared render ------------------------------------------------------------------------
    function renderAll() {
        if (typeof updateEventTimer === 'function') updateEventTimer();
        renderSwitcher();
        renderLeaderboardBar();
    }

    // ---- admin: events & boards ---------------------------------------------------------------
    function toLocalInput(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        if (isNaN(d)) return '';
        const p = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
    }
    const fromLocalInput = v => (v ? new Date(v).toISOString() : null);

    async function openAdmin() {
        if (typeof isAdmin !== 'undefined' && !isAdmin) { alert('⛔ Admin access required!'); return; }
        if (!document.getElementById('boardsAdminModal')) {
            document.body.insertAdjacentHTML('beforeend', `
                <div class="modal" id="boardsAdminModal">
                    <div class="modal-content" style="max-width: 860px;">
                        <button class="close-btn" onclick="BoardsUI.closeAdmin()">✕</button>
                        <div id="boardsAdminBody"></div>
                    </div>
                </div>`);
        }
        document.getElementById('boardsAdminModal').classList.add('active');
        await adminRender();
    }

    function closeAdmin() {
        const m = document.getElementById('boardsAdminModal');
        if (m) m.classList.remove('active');
    }

    async function adminRender(message) {
        await loadIndex();
        renderAll();
        const body = document.getElementById('boardsAdminBody');
        const row = (b, ev) => {
            const st = statusOf({ ...b, event: ev });
            const [s, e] = windowOf({ ...b, event: ev });
            const fmt = d => (d ? d.toLocaleDateString() : '…');
            return `<tr>
                <td><strong>${esc(b.meta.name)}</strong>${b.meta.label ? ` <small class="pb-muted">${esc(b.meta.label)}</small>` : ''}
                    ${b.meta.teamMode ? ' <span title="Team board">👥</span>' : ''}</td>
                <td>${fmt(s)} – ${fmt(e)}</td>
                <td>${st}</td>
                <td>${b.meta.inCombined ? '✓' : '–'} ×${b.meta.weight}</td>
                <td class="ba-actions">
                    <button class="btn-secondary" onclick="BoardsUI.adminBoardForm('${jsq(b.meta.board_id)}')">Edit</button>
                    ${b.meta.board_id === MAIN ? '' : `<button class="btn-secondary" onclick="BoardsUI.adminDeleteBoard('${jsq(b.meta.board_id)}')">Delete</button>`}
                </td></tr>`;
        };
        body.innerHTML = `
            <h2>🗂️ Events &amp; Boards</h2>
            ${GUIDE}
            <p class="pb-muted">An event holds boards (a year-long, a 6-month, monthly...). Drops score on every board that is live when they happen. The archive freezes the whole event with all its boards.</p>
            ${message ? `<div class="pb-note">${esc(message)}</div>` : ''}
            ${events.map(ev => `
                <div class="ba-event">
                    <div class="ba-event-head">
                        <div><strong>${esc(ev.eventName)}</strong>
                            <span class="pb-muted">${ev.startDate ? new Date(ev.startDate).toLocaleDateString() : '…'} – ${ev.endDate ? new Date(ev.endDate).toLocaleDateString() : '…'}
                            ${ev.enabled ? '' : ' · disabled'}${ev.draft ? ' · draft (admins only)' : ''}</span></div>
                        <div class="ba-actions">
                            ${ev.event_id === MAIN
                                ? `<button class="btn-secondary" onclick="BoardsUI.closeAdmin(); openEventConfigModal()">Edit dates</button>`
                                : `<button class="btn-secondary" onclick="BoardsUI.adminEventForm('${jsq(ev.event_id)}')">Edit</button>
                                   <button class="btn-secondary" onclick="BoardsUI.adminDeleteEvent('${jsq(ev.event_id)}')">Delete</button>`}
                            <button class="btn-save" onclick="BoardsUI.adminBoardForm(null, '${jsq(ev.event_id)}')">+ Board</button>
                        </div>
                    </div>
                    <div class="pb-table-wrap"><table class="pb-table">
                        <thead><tr><th>Board</th><th>Dates</th><th>Status</th><th>Combined</th><th></th></tr></thead>
                        <tbody>${(ev.boards || []).map(b => row(b, ev)).join('') || '<tr><td colspan="5" class="pb-muted">No boards yet</td></tr>'}</tbody>
                    </table></div>
                </div>`).join('')}
            <div style="margin-top:14px;"><button class="btn-save" onclick="BoardsUI.adminEventForm()">+ New event</button></div>
            <div id="boardsAdminForm"></div>`;
    }

    function formShell(title, fields, onSave) {
        const host = document.getElementById('boardsAdminForm');
        host.innerHTML = `
            <div class="ba-form">
                <h3>${title}</h3>
                ${fields}
                <div class="modal-buttons">
                    <button class="btn-cancel" onclick="document.getElementById('boardsAdminForm').innerHTML=''">Cancel</button>
                    <button class="btn-save" onclick="${onSave}">Save</button>
                </div>
                <p id="baError" style="color:#8b1a1a; display:none;"></p>
            </div>`;
        host.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    function adminEventForm(eventId) {
        const ev = events.find(e => e.event_id === eventId) || {};
        formShell(eventId ? 'Edit event' : 'New event', `
            <label>Event name</label><input id="baEvName" value="${esc(ev.eventName || '')}" placeholder="e.g. 2027 Year">
            <label>Start</label><input type="datetime-local" id="baEvStart" value="${toLocalInput(ev.startDate)}">
            <label>End</label><input type="datetime-local" id="baEvEnd" value="${toLocalInput(ev.endDate)}">
            <label><input type="checkbox" id="baEvEnabled" ${ev.enabled === false ? '' : 'checked'}> Enabled</label>
            <label><input type="checkbox" id="baEvDraft" ${ev.draft ? 'checked' : ''}> Draft - hidden from everyone but admins, and takes no drops, until you untick this</label>`,
            `BoardsUI.adminSaveEvent('${jsq(eventId || '')}')`);
    }

    async function adminPost(path, payload) {
        const response = await fetch(`${API_URL}${path}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: adminPw(), ...payload }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
        return data;
    }

    function formError(msg) {
        const el = document.getElementById('baError');
        if (el) { el.textContent = msg; el.style.display = 'block'; }
    }

    async function adminSaveEvent(eventId) {
        try {
            await adminPost('/admin/events', { event: {
                event_id: eventId || undefined,
                eventName: document.getElementById('baEvName').value.trim(),
                startDate: fromLocalInput(document.getElementById('baEvStart').value),
                endDate: fromLocalInput(document.getElementById('baEvEnd').value),
                enabled: document.getElementById('baEvEnabled').checked,
                draft: document.getElementById('baEvDraft').checked,
            } });
            await adminRender('Event saved.');
        } catch (e) { formError(e.message); }
    }

    async function adminDeleteEvent(eventId) {
        const ev = events.find(e => e.event_id === eventId);
        const n = (ev?.boards || []).length;
        if (!confirm(`Delete "${ev?.eventName}"${n ? ` and its ${n} board(s)` : ''}? This cannot be undone.`)) return;
        try {
            await adminPost('/admin/events', { action: 'delete', event: { event_id: eventId }, force: true });
            if (!boards.some(b => b.meta.board_id === currentId)) currentId = MAIN;
            await adminRender('Event deleted.');
        } catch (e) { alert(e.message); }
    }

    function teamsToText(teams) {
        return Object.entries(teams || {}).map(([t, m]) => `${t}: ${m.join(', ')}`).join('\n');
    }
    function textToTeams(text) {
        const teams = {};
        text.split('\n').map(l => l.trim()).filter(Boolean).forEach(line => {
            const [name, ...rest] = line.split(':');
            teams[name.trim()] = rest.join(':').split(',').map(s => s.trim()).filter(Boolean);
        });
        return teams;
    }

    // Set bonuses and tile bonuses are chosen by clicking tiles, so the forms need the board's tiles.
    let formBoard = null;       // the board being edited, tiles included
    let formSets = null;        // [{id, name, bonus, tiles:Set}] - null when the tiles could not be loaded
    let modTiles = new Set();   // tiles picked for a "tile" bonus multiplier

    async function loadFormBoard(boardId) {
        const response = await fetch(`${API_URL}/boards/${encodeURIComponent(boardId)}`, { headers: readHeaders() });
        if (!response.ok) throw new Error('Could not load the board tiles');
        return response.json();
    }

    function renderSets() {
        const host = document.getElementById('baSetList');
        if (!host || !formSets) return;
        host.innerHTML = formSets.map((g, i) => `
            <div class="te-box">
                <div class="te-box-head"><span>Set ${i + 1}</span>
                    <button type="button" class="te-remove" title="Remove" onclick="BoardsUI.removeSet(${i})">✕</button></div>
                <div class="ba-row">
                    <input class="ba-set-name" placeholder="Set name, e.g. Barrows" maxlength="60" value="${esc(g.name)}">
                    <input class="ba-set-bonus" type="number" min="0" placeholder="Bonus points" value="${esc(g.bonus)}">
                </div>
                <small>Click the tiles in this set:</small>
                <div id="baSetTiles${i}"></div>
            </div>`).join('') || '<p class="pb-muted">No sets yet.</p>';
        formSets.forEach((g, i) => renderTilePicker(document.getElementById(`baSetTiles${i}`), formBoard, g.tiles));
    }

    function readSetInputs() {
        const names = document.querySelectorAll('.ba-set-name');
        const bonuses = document.querySelectorAll('.ba-set-bonus');
        (formSets || []).forEach((g, i) => {
            if (names[i]) { g.name = names[i].value.trim(); g.bonus = bonuses[i].value; }
        });
    }

    function addSet() {
        if (!formSets) return;
        readSetInputs();
        formSets.push({ name: '', bonus: 25, tiles: new Set() });
        renderSets();
    }

    function removeSet(index) {
        readSetInputs();
        formSets.splice(index, 1);
        renderSets();
    }

    function decayText(values) {
        return (values || []).map(v => Math.round(v * 100)).join(', ');
    }

    const GUIDE = `
        <details class="te-details">
            <summary>❓ What can boards and tiles do?</summary>
            <p><strong>Set up a tile:</strong> close this window, pick the board, turn on <em>Edit Mode</em> and click the tile.
            There you choose how it is completed (any item, a whole set, a total such as 500 bones, amounts of each, one from each group, or one of several options),
            whether repeats score, and whether it is a free square.</p>
            <p><strong>Board-wide extras</strong> (on each board's <em>Edit</em> form): duplicate drop points, line capture, set bonuses, bonus multipliers and team scoring.</p>
            <p><strong>Fixing mistakes:</strong> use the manual override window to tick a tile or add a drop the bot missed.</p>
        </details>`;

    function adminBoardForm(boardId, defaultEventId) {
        const b = boards.find(x => x.meta.board_id === boardId);
        const m = b ? b.meta : { event_id: defaultEventId || MAIN, enabled: true, inCombined: true, weight: 1, teamMode: false, teams: {} };
        const creating = !b;
        const decay = decayText(m.duplicateDecay);
        const preset = ['', '50', '50, 25'].includes(decay) ? decay : 'custom';
        formShell(creating ? 'New board' : `Edit board: ${esc(m.name)}`, `
            <label>Board name</label><input id="baName" value="${esc(m.name || '')}" placeholder="e.g. Year-Long, Seasonal, March">
            <label>Label <span class="pb-muted">(optional tag shown next to the name)</span></label><input id="baLabel" value="${esc(m.label || '')}">
            <label>Event</label>
            <select id="baEvent" ${creating ? '' : 'disabled'}>${events.map(ev => `<option value="${esc(ev.event_id)}" ${ev.event_id === m.event_id ? 'selected' : ''}>${esc(ev.eventName)}</option>`).join('')}</select>
            <label>Start <span class="pb-muted">(blank = event start)</span></label><input type="datetime-local" id="baStart" value="${toLocalInput(m.startDate)}">
            <label>End <span class="pb-muted">(blank = event end)</span></label><input type="datetime-local" id="baEnd" value="${toLocalInput(m.endDate)}">
            ${creating ? `
            <label>Start from</label>
            <select id="baCopy"><option value="">A blank board</option>${boards.map(x => `<option value="${esc(x.meta.board_id)}">Copy tiles from: ${esc(x.meta.name)}</option>`).join('')}</select>
            <label>Board size <span class="pb-muted">(blank boards only)</span></label><input type="number" id="baSize" min="2" max="12" value="5">` : `
            <label>Board size <span class="pb-muted">(tiles per side - tiles keep their row and column)</span></label>
            <input type="number" id="baSize" min="2" max="12" value="${b.boardSize || 5}">
            <small class="pb-muted">Can only be changed until someone has completed a tile on the board.</small>`}
            <label>Weight in combined standings</label><input type="number" id="baWeight" step="0.05" min="0" value="${m.weight}">
            <label><input type="checkbox" id="baInCombined" ${m.inCombined ? 'checked' : ''}> Counts toward the event's combined leaderboard</label>
            <label><input type="checkbox" id="baEnabled" ${m.enabled ? 'checked' : ''}> Enabled (receives drops)</label>
            ${m.board_id === MAIN ? '' : `<label class="te-check"><input type="checkbox" id="baDraft" ${m.draft ? 'checked' : ''}><span><strong>Draft</strong><br><small>Only admins can see it and it takes no drops, until you untick this.</small></span></label>`}

            <h4 class="ba-section">Scoring extras <small>(all optional)</small></h4>
            <label>Duplicate drops</label>
            <select id="baDecayChoice" onchange="document.getElementById('baDecay').style.display=this.value==='custom'?'':'none'">
                <option value="" ${preset === '' ? 'selected' : ''}>Off - getting an item again scores nothing</option>
                <option value="50" ${preset === '50' ? 'selected' : ''}>A 2nd copy scores half the tile's points</option>
                <option value="50, 25" ${preset === '50, 25' ? 'selected' : ''}>2nd copy scores half, 3rd copy a quarter</option>
                <option value="custom" ${preset === 'custom' ? 'selected' : ''}>Custom…</option>
            </select>
            <input id="baDecay" value="${esc(decay)}" placeholder="% for 2nd, 3rd, 4th copy, e.g. 75, 50, 25" style="${preset === 'custom' ? '' : 'display:none;'}">
            <label class="te-check"><input type="checkbox" id="baLineReset" ${m.lineReset ? 'checked' : ''}><span><strong>Line capture</strong><br><small>Finishing a line banks its points, then those tiles reset so the line can be won again. Individual boards only.</small></span></label>
            ${creating ? '' : `
            <label>Set bonuses</label>
            <p class="te-help">Extra points for finishing every tile in a group you choose, on top of any line bonuses.</p>
            <div id="baSetList"><p class="pb-muted">Loading tiles…</p></div>
            <button type="button" class="btn-secondary" onclick="BoardsUI.addSet()">+ Add a set bonus</button>`}

            <h4 class="ba-section">Teams</h4>
            <label class="te-check"><input type="checkbox" id="baTeamMode" ${m.teamMode ? 'checked' : ''} onchange="document.getElementById('baTeamsBox').style.display=this.checked?'':'none'"><span><strong>Team board</strong><br><small>Score by team instead of by player.</small></span></label>
            <div id="baTeamsBox" style="${m.teamMode ? '' : 'display:none;'}">
                <label>Teams <span class="pb-muted">(one per line: <code>Team name: player, player</code>)</span></label>
                <textarea id="baTeams" rows="5" style="width:100%;">${esc(teamsToText(m.teams))}</textarea>
            </div>
            ${creating ? '<p class="pb-muted">Save the board first, then edit it to add set bonuses and bonus multipliers.</p>' : '<div id="baModifiers"></div>'}`,
            `BoardsUI.adminSaveBoard('${jsq(boardId || '')}')`);
        formBoard = null;
        formSets = null;
        modTiles = new Set();
        if (creating) return;
        renderModifiers(boardId);
        loadFormBoard(boardId).then(full => {
            formBoard = full;
            formSets = (m.setBonuses || []).map(g => ({ id: g.id, name: g.name, bonus: g.bonus, tiles: new Set(g.tiles) }));
            renderSets();
            modTypeChanged();
        }).catch(e => {
            const host = document.getElementById('baSetList');
            if (host) host.textContent = `${e.message}. Existing set bonuses are left as they are.`;
        });
    }

    // ---- bonus multipliers ("boss of the month", bonus items, double-points tiles) ---------------
    function describeModifier(mod) {
        const what = mod.type === 'tile' ? `tile${mod.targets.length > 1 ? 's' : ''} ${mod.targets.map(t => t + 1).join(', ')}`
            : mod.type === 'boss' ? `drops from ${mod.targets.join(', ')}` : mod.targets.join(', ');
        const fmt = d => new Date(d).toLocaleDateString();
        const when = mod.startDate || mod.endDate ? ` · ${mod.startDate ? fmt(mod.startDate) : '…'} – ${mod.endDate ? fmt(mod.endDate) : '…'}` : ' · whole board';
        return `<strong>×${mod.multiplier}</strong> ${esc(what)}${mod.label ? ` <em>(${esc(mod.label)})</em>` : ''}<span class="pb-muted">${when}</span>`;
    }

    function renderModifiers(boardId, note) {
        const host = document.getElementById('baModifiers');
        if (!host) return;
        const b = boards.find(x => x.meta.board_id === boardId);
        const list = (b && b.meta.modifiers) || [];
        host.innerHTML = `
            <h4 style="margin:14px 0 4px;">🎯 Bonus multipliers</h4>
            <p class="pb-muted">Make a boss, item or set of tiles worth more points for a while. Applies to drops that happen after you add it; the highest multiplier wins if several match. Tiles already completed keep what they scored.</p>
            ${note ? `<div class="pb-note">${esc(note)}</div>` : ''}
            ${list.length ? `<ul class="ba-mod-list">${list.map(mod => `<li>${describeModifier(mod)}
                <button type="button" class="btn-secondary" onclick="BoardsUI.deleteModifier('${jsq(boardId)}','${jsq(mod.id)}')">Remove</button></li>`).join('')}</ul>`
                : '<p class="pb-muted">None yet.</p>'}
            <div class="ba-mod-form">
                <select id="bmType" onchange="BoardsUI.modTypeChanged()">
                    <option value="boss">Boss (all drops from it)</option><option value="item">Item(s)</option><option value="tile">Tile number(s)</option></select>
                <input id="bmTargets" placeholder="e.g. Zulrah">
                <div id="bmTilePicker" style="display:none;"></div>
                <input id="bmMult" type="number" step="0.25" min="0.25" max="10" value="2" style="width:80px;" title="Multiplier">
                <input id="bmLabel" placeholder="Label (optional) e.g. Boss of the month" maxlength="60">
                <label>From <input type="datetime-local" id="bmStart"></label>
                <label>To <input type="datetime-local" id="bmEnd"></label>
                <div>
                    <button type="button" class="btn-secondary" onclick="BoardsUI.fillMonth(0)">This month</button>
                    <button type="button" class="btn-secondary" onclick="BoardsUI.fillMonth(1)">Next month</button>
                    <button type="button" class="btn-save" onclick="BoardsUI.addModifier('${jsq(boardId)}')">Add multiplier</button>
                </div>
                <div>
                    <strong>Or roll random tiles:</strong>
                    <input id="bmRollCount" type="number" min="1" value="5" style="width:60px;"> tiles
                    <button type="button" class="btn-secondary" onclick="BoardsUI.rollTiles('${jsq(boardId)}')">🎲 Roll them (uses the multiplier and dates above)</button>
                </div>
                <p id="bmError" style="color:#8b1a1a; display:none;"></p>
            </div>`;
    }

    function modTypeChanged() {
        const select = document.getElementById('bmType');
        if (!select) return;
        const t = select.value;
        const input = document.getElementById('bmTargets');
        const picker = document.getElementById('bmTilePicker');
        const picking = t === 'tile' && !!formBoard;
        input.style.display = picking ? 'none' : '';
        picker.style.display = picking ? '' : 'none';
        if (picking) renderTilePicker(picker, formBoard, modTiles);
        input.placeholder = t === 'boss' ? 'Boss name, e.g. Zulrah' : t === 'item' ? 'Item names, e.g. Dragon claws, Abyssal whip' : 'Tile numbers, e.g. 3, 7, 12';
    }

    // Fill the From/To boxes with a calendar month (0 = this month, 1 = next) in the admin's local time.
    function fillMonth(offset) {
        const now = new Date();
        const start = new Date(now.getFullYear(), now.getMonth() + offset, 1);
        const end = new Date(now.getFullYear(), now.getMonth() + offset + 1, 0, 23, 59);
        document.getElementById('bmStart').value = toLocalInput(start.toISOString());
        document.getElementById('bmEnd').value = toLocalInput(end.toISOString());
    }

    function modError(msg) {
        const el = document.getElementById('bmError');
        if (el) { el.textContent = msg; el.style.display = 'block'; }
    }

    function readModifierInputs() {
        const type = document.getElementById('bmType').value;
        const raw = document.getElementById('bmTargets').value.split(',').map(x => x.trim()).filter(Boolean);
        return {
            type,
            targets: type !== 'tile' ? raw : formBoard ? [...modTiles].sort((a, b) => a - b)
                : raw.map(n => parseInt(n, 10) - 1).filter(n => !isNaN(n)),
            multiplier: parseFloat(document.getElementById('bmMult').value),
            label: document.getElementById('bmLabel').value.trim(),
            startDate: fromLocalInput(document.getElementById('bmStart').value),
            endDate: fromLocalInput(document.getElementById('bmEnd').value),
        };
    }

    async function modifierRequest(boardId, payload, note) {
        try {
            await adminPost('/admin/modifiers', { boardId, ...payload });
            await loadIndex();
            modTiles = new Set();
            renderModifiers(boardId, note);
        } catch (e) { modError(e.message); }
    }

    const addModifier = boardId => modifierRequest(boardId, { action: 'save', modifier: readModifierInputs() }, 'Multiplier added.');
    const deleteModifier = (boardId, id) => modifierRequest(boardId, { action: 'delete', id }, 'Multiplier removed.');
    function rollTiles(boardId) {
        const m = readModifierInputs();
        return modifierRequest(boardId, {
            action: 'roll_tiles', count: parseInt(document.getElementById('bmRollCount').value, 10),
            multiplier: m.multiplier, startDate: m.startDate, endDate: m.endDate, label: m.label || undefined,
        }, 'Random tiles rolled - they show a bonus badge on the board.');
    }

    async function adminSaveBoard(boardId) {
        const creating = !boardId;
        const board = {
            board_id: boardId || undefined,
            name: document.getElementById('baName').value.trim(),
            label: document.getElementById('baLabel').value.trim(),
            event_id: document.getElementById('baEvent').value,
            startDate: fromLocalInput(document.getElementById('baStart').value),
            endDate: fromLocalInput(document.getElementById('baEnd').value),
            weight: parseFloat(document.getElementById('baWeight').value),
            inCombined: document.getElementById('baInCombined').checked,
            enabled: document.getElementById('baEnabled').checked,
            teamMode: document.getElementById('baTeamMode').checked,
            teams: textToTeams(document.getElementById('baTeams').value || ''),
            duplicateDecay: ((choice => choice === 'custom' ? document.getElementById('baDecay').value : choice)(
                document.getElementById('baDecayChoice').value) || '').split(',')
                .map(v => parseFloat(v)).filter(v => !isNaN(v) && v > 0).map(v => v / 100),
        };
        board.lineReset = document.getElementById('baLineReset').checked;
        if (formSets) {
            readSetInputs();
            board.setBonuses = formSets.map(g => ({ id: g.id, name: g.name, bonus: parseFloat(g.bonus), tiles: [...g.tiles] }));
        }
        const draftBox = document.getElementById('baDraft');
        if (draftBox) board.draft = draftBox.checked;
        if (!creating) delete board.event_id;
        const newSize = parseInt(document.getElementById('baSize').value, 10) || 5;
        const existingBoard = boards.find(x => x.meta.board_id === boardId);
        const oldSize = existingBoard ? (existingBoard.boardSize || 5) : null;
        let allowShrink = false;
        if (creating) board.boardSize = newSize;
        else if (newSize !== oldSize) {
            board.boardSize = newSize;
            if (newSize < oldSize) {
                if (!confirm(`Make "${board.name}" ${newSize}x${newSize}? Tiles outside the smaller grid are removed.`)) return;
                allowShrink = true;
            }
        }
        try {
            const result = await adminPost('/admin/boards', { board, allowShrink, copyFrom: creating ? (document.getElementById('baCopy').value || undefined) : undefined });
            await adminRender(creating ? 'Board created. Switch to it above, then use Edit Mode to fill in its tiles.' : 'Board saved.');
            if (creating && result.board) await switchBoard(result.board.board_id);
            else if (boardId === currentId) await refreshFromAPI(true);
        } catch (e) { formError(e.message); }
    }

    async function adminDeleteBoard(boardId) {
        const b = boards.find(x => x.meta.board_id === boardId);
        if (!confirm(`Delete board "${b?.meta.name}"? Its tiles and completions are lost (past archives are unaffected).`)) return;
        try {
            await adminPost('/admin/boards', { action: 'delete', board: { board_id: boardId } });
            if (currentId === boardId) {
                currentId = MAIN;
                try { localStorage.setItem(LS_BOARD, MAIN); } catch (e) { /* ignore */ }
                await refreshFromAPI(true);
            }
            await adminRender('Board deleted.');
        } catch (e) { alert(e.message); }
    }

    return {
        init, refreshIndex, currentBoardId, current, currentWindow, isMain, boardQuery,
        switchBoard, stepBoard, setLeaderboardScope, toggleCustom,
        mountStatsScope, setStatsScope, applyStatsRange, hasStatsScope, statsScopeQuery,
        needsServerLeaderboard, renderServerLeaderboard, renderLeaderboardBar,
        populateAnalyticsScope, setAnalyticsScope, applyAnalyticsRange, clearAnalyticsScope,
        hasAnalyticsScope, applyAnalyticsScope, analyticsScopeQuery,
        openAdmin, closeAdmin, adminEventForm, adminSaveEvent, adminDeleteEvent,
        adminBoardForm, adminSaveBoard, adminDeleteBoard,
        addModifier, deleteModifier, rollTiles, addSet, removeSet, modTypeChanged, fillMonth, readHeaders,
        activeModifiers: () => (current() ? (current().meta.modifiers || []) : []),
        get boards() { return boards; }, get events() { return events; },
    };
})();
