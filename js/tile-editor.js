/* The Edit Tile form ("How is this tile completed?") and the clickable tile grid used by the admin forms. */

// Each choice maps to how the tile is stored: 'any' / 'all' are ordinary tiles, the rest carry a counting rule.
const TILE_TYPES = {
    any: {
        help: 'Getting any one of these items completes the tile. Example: any Bandos armour piece.',
        label: 'Items (one per line)',
    },
    all: {
        help: 'Every item listed is needed once. Example: all three Abyssal bludgeon pieces.',
        label: 'Items needed (one per line)',
    },
    total: {
        mode: 'SUM',
        help: 'Drops of any listed item add up, including stack sizes. Example: 500 dragon bones of any kind.',
        label: 'Items that count (one per line)',
    },
    amounts: {
        mode: 'EACH',
        help: 'Each item needs its own amount. Add "x2" after an item to need two of it.',
        label: 'Items and amounts (one per line, e.g. Dragon scimitar x2)',
    },
    groups: {
        mode: 'AND_OR',
        help: 'One item is needed from EVERY group. Example: any one helm AND any one body.',
        boxName: 'Group', boxHint: 'any one of these', addLabel: '+ Add another group',
    },
    options: {
        mode: 'OR_AND',
        help: 'Finishing ANY ONE option completes the tile. Example: the full Dharok set OR the full Guthan set.',
        boxName: 'Option', boxHint: 'all of these', addLabel: '+ Add another option',
    },
};

const parseNeedLine = line => {
    const m = line.match(/^(.*?)\s+[x×]\s*(\d+)$/i);
    return m ? { name: m[1].trim(), need: parseInt(m[2], 10) } : { name: line.trim(), need: 1 };
};
const needLine = i => (i.need > 1 ? `${i.name} x${i.need}` : i.name);
const splitLines = text => String(text || '').split('\n').map(l => l.trim()).filter(Boolean);

function uniqueNames(names) {
    return names.filter((n, i, a) => a.findIndex(m => m.toLowerCase() === n.toLowerCase()) === i);
}

// The stored tile -> what the form shows.
function tileFormState(tile) {
    const rule = tile.rule;
    if (!rule) {
        const all = tile.requiredItems && tile.requiredItems.length > 1;
        return { type: all ? 'all' : 'any', lines: (tile.items || []).slice(), boxes: [], target: '' };
    }
    if (rule.mode === 'SUM') return { type: 'total', lines: rule.items.slice(), boxes: [], target: rule.target };
    if (rule.mode === 'EACH') return { type: 'amounts', lines: rule.items.map(needLine), boxes: [], target: '' };
    const type = rule.mode === 'AND_OR' ? 'groups' : 'options';
    return { type, lines: [], boxes: (rule.groups || rule.options).map(g => g.map(needLine)), target: '' };
}

// What the form shows -> { items, rule, requireAll, error, summary }.
function tileFromForm(state) {
    const type = TILE_TYPES[state.type];
    const boxed = !!type.boxName;
    const boxes = (boxed ? state.boxes : []).filter(b => b.length).map(b => b.map(parseNeedLine));
    const needs = state.type === 'amounts' ? state.lines.map(parseNeedLine) : [];
    const names = boxed ? boxes.flat().map(i => i.name)
        : state.type === 'amounts' ? needs.map(i => i.name) : state.lines.slice();
    const items = uniqueNames(names);
    const list = (arr, word) => arr.length < 2 ? (arr[0] || '…')
        : `${arr.slice(0, -1).join(', ')} ${word} ${arr[arr.length - 1]}`;
    const out = { items, rule: null, requireAll: false, error: '', summary: '' };

    if (state.type === 'any') {
        out.summary = items.length ? `Get ${items.length > 1 ? 'any one of ' : ''}${list(items, 'or')}.` : '';
    } else if (state.type === 'all') {
        out.requireAll = true;
        if (items.length < 2) out.error = 'List at least two items, or choose "Any one of these items".';
        else out.summary = `Get ${list(items, 'and')}.`;
    } else if (state.type === 'total') {
        const target = parseInt(state.target, 10);
        if (!items.length) out.error = 'List at least one item.';
        else if (!(target >= 1)) out.error = 'Enter how many are needed in total.';
        else out.summary = `Get ${target} of ${list(items, 'or')}${items.length > 1 ? ', in any mix' : ''}.`;
        out.rule = { mode: 'SUM', items, target };
    } else if (state.type === 'amounts') {
        if (!needs.length) out.error = 'List at least one item.';
        else out.summary = `Get ${list(needs.map(i => `${i.need} × ${i.name}`), 'and')}.`;
        out.rule = { mode: 'EACH', items: needs };
    } else {
        const isGroups = state.type === 'groups';
        if (boxes.length < 2) out.error = `Fill in at least two ${type.boxName.toLowerCase()}s.`;
        else {
            const parts = boxes.map(b => `(${list(b.map(needLine), isGroups ? 'or' : 'and')})`);
            out.summary = isGroups ? `Get one from each: ${parts.join(' and ')}.` : `Get either ${parts.join(' or ')}.`;
        }
        out.rule = isGroups ? { mode: 'AND_OR', groups: boxes } : { mode: 'OR_AND', options: boxes };
    }
    return out;
}

// ---- the form itself ---------------------------------------------------------------------------
let tileTypeShown = 'any';

function tileBoxHtml(type, index, lines) {
    const t = TILE_TYPES[type];
    return `<div class="te-box">
        <div class="te-box-head"><span>${t.boxName} ${index + 1} <small>(${t.boxHint})</small></span>
            <button type="button" class="te-remove" onclick="removeTileBox(${index})" title="Remove">✕</button></div>
        <textarea rows="3" oninput="refreshTileEditor()" placeholder="One item per line">${String(lines.join('\n')).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</textarea>
    </div>`;
}

function readTileForm(type = tileTypeShown) {
    return {
        type,
        lines: splitLines(document.getElementById('tileItems').value),
        boxes: [...document.querySelectorAll('#tileGroups textarea')].map(t => splitLines(t.value)),
        target: document.getElementById('tileRuleTarget').value,
    };
}

function fillTileForm(state) {
    tileTypeShown = state.type;
    const t = TILE_TYPES[state.type];
    document.getElementById('tileType').value = state.type;
    document.getElementById('tileTypeHelp').textContent = t.help;
    document.getElementById('tileItemsBox').style.display = t.boxName ? 'none' : '';
    document.getElementById('tileGroupsBox').style.display = t.boxName ? '' : 'none';
    document.getElementById('tileTargetBox').style.display = state.type === 'total' ? '' : 'none';
    document.getElementById('tileRepeatRow').style.display = t.mode ? '' : 'none';
    document.getElementById('tileRuleTarget').value = state.target;
    if (t.boxName) {
        const boxes = state.boxes.slice();
        while (boxes.length < 2) boxes.push([]);
        document.getElementById('tileGroups').innerHTML = boxes.map((b, i) => tileBoxHtml(state.type, i, b)).join('');
        document.getElementById('tileAddBox').textContent = t.addLabel;
        document.getElementById('tileItems').value = '';
    } else {
        document.getElementById('tileItemsLabel').textContent = t.label;
        document.getElementById('tileItems').value = state.lines.join('\n');
        document.getElementById('tileGroups').innerHTML = '';
    }
}

// Switching type keeps whatever items were already typed.
function changeTileType() {
    const next = document.getElementById('tileType').value;
    const before = readTileForm(tileTypeShown);
    const wasBoxed = !!TILE_TYPES[before.type].boxName;
    const boxed = !!TILE_TYPES[next].boxName;
    const bare = lines => lines.map(l => parseNeedLine(l).name);
    let lines = wasBoxed ? before.boxes.flat() : before.lines;
    if (next === 'any' || next === 'all' || next === 'total') lines = uniqueNames(bare(lines));
    const boxes = !boxed ? [] : wasBoxed ? before.boxes : [before.lines];
    fillTileForm({ type: next, lines: boxed ? [] : lines, boxes, target: before.target });
    refreshTileEditor();
}

function addTileBox() {
    const state = readTileForm();
    state.boxes.push([]);
    fillTileForm(state);
    refreshTileEditor();
}

function removeTileBox(index) {
    const state = readTileForm();
    state.boxes.splice(index, 1);
    fillTileForm(state);
    refreshTileEditor();
}

// Live "players need to..." line and image preview.
function refreshTileEditor() {
    const free = document.getElementById('tileFree').checked;
    const result = tileFromForm(readTileForm());
    const box = document.getElementById('tileSummary');
    box.textContent = free ? '🆓 Free square: nobody has to do anything.'
        : result.summary ? `✅ Players need to: ${result.summary}`
        : result.error || 'Add an item to see what players need to do.';
    document.getElementById('tileEditError').style.display = 'none';
    updateItemPreview(result.items);
}

// ---- clickable tile grid (set bonuses, bonus tiles) --------------------------------------------
// Fills `host` with one button per tile; `selected` (a Set of 0-based indexes) is edited in place.
function renderTilePicker(host, board, selected) {
    const size = board.boardSize || 5;
    const names = (board.tiles || []).map(t => t.displayTitle || (t.items || [])[0] || (t.free ? 'Free' : ''));
    host.className = 'tile-picker';
    host.style.gridTemplateColumns = `repeat(${size}, minmax(0, 1fr))`;
    host.innerHTML = '';
    names.forEach((name, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = selected.has(index) ? 'picked' : '';
        button.title = name || 'Empty tile';
        const number = document.createElement('b');
        number.textContent = index + 1;
        const label = document.createElement('span');
        label.textContent = name || '—';
        button.append(number, label);
        button.onclick = () => {
            if (selected.has(index)) selected.delete(index); else selected.add(index);
            button.classList.toggle('picked');
        };
        host.appendChild(button);
    });
}
