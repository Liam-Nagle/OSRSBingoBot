/* "Check or fix a player": everything one player has on the current board, with a way to undo or edit each part. */

// Admins pick from known names, so a typo can't create a second player.
function fillPlayerList() {
    const names = new Set();
    (bingoData.tiles || []).forEach(t => {
        (t.completedBy || []).forEach(p => names.add(p));
        Object.keys(t.ruleProgress || {}).forEach(p => names.add(p));
        Object.keys(t.itemProgress || {}).forEach(p => names.add(p));
    });
    Object.keys(bingoData.captures || {}).forEach(p => names.add(p));
    (bingoData.adjustments || []).forEach(a => names.add(a.player));
    const list = document.getElementById('knownPlayers');
    list.innerHTML = [...names].sort((a, b) => a.localeCompare(b))
        .map(n => `<option value="${escapeHtml(n)}"></option>`).join('');
}

let fixPlayerName = '';
let fixView = null;

async function fixRequest(action, extra = {}) {
    const response = await fetch(`${API_URL}/admin/fix`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            password: sessionStorage.getItem('adminPassword'), boardId: currentBoardId(),
            player: fixPlayerName, action, ...extra,
        }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    return data;
}

async function runFix(action, extra) {
    const note = document.getElementById('fixNote');
    note.className = 'te-help';
    try {
        const data = await fixRequest(action, extra);
        fixView = data.view;
        renderFixView();
        note.textContent = data.message ? `✅ ${data.message}` : '';
        if (action !== 'view') { await refreshFromAPI(); fillPlayerList(); }
    } catch (e) {
        note.className = 'te-error';
        note.textContent = e.message;
    }
}

function showFixPlayer() {
    fixPlayerName = document.getElementById('fixPlayerName').value.trim();
    document.getElementById('fixResult').innerHTML = '';
    if (fixPlayerName) runFix('view');
}

function resetFixPlayer() {
    fixPlayerName = '';
    fixView = null;
    document.getElementById('fixPlayerName').value = '';
    document.getElementById('fixResult').innerHTML = '';
    document.getElementById('fixNote').textContent = '';
    fillPlayerList();
}

const fixDate = iso => (iso ? new Date(iso.endsWith('Z') || /[+-]\d\d:\d\d$/.test(iso) ? iso : `${iso}Z`).toLocaleString() : '');

function renderFixView() {
    const v = fixView;
    const row = (text, controls) => `<li><span>${text}</span><span class="fix-controls">${controls}</span></li>`;
    const button = (label, call) => `<button type="button" class="btn-secondary" onclick="${call}">${label}</button>`;
    const section = (title, rows, empty) => `<h4 class="ba-section">${title}</h4>${rows.length
        ? `<ul class="fix-list">${rows.join('')}</ul>` : `<p class="te-help">${empty}</p>`}`;

    const captures = v.captures.map((c, i) => row(
        `<strong>${escapeHtml(c.lines)}</strong> banked ${c.points} pts <small>${fixDate(c.at)} · tiles ${c.tiles.join(', ')}</small>`,
        c.canUndo ? button('Undo', `undoCapture(${i})`) : ''));

    const done = v.completions.map(c => row(
        `<strong>Tile ${c.tile + 1}</strong> ${escapeHtml(c.name)} <small>${fixDate(c.at)}</small>`,
        `<label>Bonus ×<input type="number" id="fixMult${c.tile}" min="0.25" max="10" step="0.25" value="${c.multiplier}"></label>
         <label>Repeats <input type="number" id="fixReps${c.tile}" min="0" max="20" value="${c.repeats}"></label>
         ${button('Save', `saveCompletion(${c.tile})`)}${button('Remove', `runFix('remove_completion', {tile: ${c.tile}})`)}`));

    const progress = v.progress.map((p, i) => row(
        `<strong>Tile ${p.tile + 1}</strong> ${escapeHtml(p.item)} <small>${escapeHtml(p.name)}</small>`,
        `<input type="number" id="fixProg${i}" min="0" value="${p.count}"> of ${p.need}
         ${button('Save', `saveProgress(${i})`)}`));

    const adjustments = v.adjustments.map((a, i) => row(
        `<strong>${a.points > 0 ? '+' : ''}${a.points} pts</strong> ${escapeHtml(a.reason || 'No reason given')} <small>${fixDate(a.at)}</small>`,
        button('Remove', `removeAdjustment(${i})`)));

    const drops = v.drops.map((d, i) => row(
        `${escapeHtml(d.item)}${d.quantity > 1 ? ` × ${d.quantity}` : ''} <small>${fixDate(d.at)}</small>`,
        button('Remove', `removeDrop(${i})`)));

    document.getElementById('fixResult').innerHTML = `
        <div class="te-summary"><strong>${escapeHtml(fixPlayerName)}</strong> has <strong>${v.points}</strong> points and ${v.tiles} tile(s) on this board.</div>
        ${section('Banked lines', captures, 'None.')}
        ${section('Completed tiles', done, 'None right now.')}
        ${section('Progress on unfinished tiles', progress, 'No unfinished progress tiles.')}
        ${section('Drops added by hand (all boards)', drops, 'None.')}
        ${section('Point adjustments', adjustments, 'None.')}
        <div class="ba-row">
            <input type="number" id="fixAdjustPoints" placeholder="+10 or -10" style="max-width:120px;">
            <input type="text" id="fixAdjustReason" placeholder="Reason, e.g. wrong bonus applied" maxlength="120">
        </div>
        <button type="button" class="btn-secondary" onclick="addAdjustment()">Add point adjustment</button>`;
}

const fixValue = id => parseFloat(document.getElementById(id).value);

function undoCapture(index) {
    runFix('undo_capture', { captureId: fixView.captures[index].id });
}
function saveCompletion(tile) {
    runFix('edit_completion', { tile, multiplier: fixValue(`fixMult${tile}`), repeats: fixValue(`fixReps${tile}`) });
}
function saveProgress(index) {
    const p = fixView.progress[index];
    runFix('set_progress', { tile: p.tile, item: p.item, count: fixValue(`fixProg${index}`) });
}
function addAdjustment() {
    runFix('add_adjustment', { points: fixValue('fixAdjustPoints'), reason: document.getElementById('fixAdjustReason').value });
}
function removeDrop(index) {
    runFix('remove_drop', { dropId: fixView.drops[index].id });
}
function removeAdjustment(index) {
    runFix('remove_adjustment', { adjustmentId: fixView.adjustments[index].id });
}
