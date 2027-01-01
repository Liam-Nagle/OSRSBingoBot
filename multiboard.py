"""
Multi-board helpers: board metadata defaults, date windows, per-board scoring (individual or team) and the
weighted "combined" leaderboard. Pure functions - no Flask, no database - so they're unit-testable on their own
(see test_multiboard.py). bingo_api.py owns storage and routes.

Concepts
  event  - the container (name + dates). The archive freezes one event, with all of its boards inside.
  board  - a bingo board that lives inside an event. Has its own dates (defaults to the event's), settings,
           optional team mode, and a weight used when boards are added into a combined leaderboard.
  The original single board/event are board_id "main" / event_id "main", so nothing about existing data moves.
"""
import uuid
from datetime import datetime, timezone

MAIN_ID = 'main'

# Fields that describe a board rather than its tiles. The editor round-trips whole board documents, so these are
# preserved on save even when the client sends a board without them.
BOARD_META_KEYS = (
    'board_id', 'event_id', 'name', 'label', 'startDate', 'endDate', 'enabled',
    'teamMode', 'teams', 'inCombined', 'weight', 'order',
    'draft', 'modifiers', 'duplicateDecay', 'setBonuses', 'lineReset', 'adjustments')
# Settings the tile editor must never overwrite (it round-trips whole boards, possibly from a stale copy).
ADMIN_ONLY_META_KEYS = ('draft', 'modifiers', 'duplicateDecay', 'setBonuses', 'lineReset', 'adjustments')


def parse_iso_utc(value):
    """ISO string (or datetime) -> naive UTC datetime, or None."""
    if not value:
        return None
    if isinstance(value, datetime):
        dt = value
    else:
        try:
            dt = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
        except ValueError:
            return None
    if dt.tzinfo is not None:
        dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
    return dt


def normalize_board_meta(doc, default_event_id=MAIN_ID):
    """Board metadata with defaults filled in (does not mutate doc)."""
    board_id = doc.get('board_id') or MAIN_ID
    return {
        'board_id': board_id,
        'event_id': doc.get('event_id') or default_event_id,
        'name': doc.get('name') or ('Main Board' if board_id == MAIN_ID else board_id),
        'label': doc.get('label') or '',
        'startDate': doc.get('startDate'),
        'endDate': doc.get('endDate'),
        'enabled': doc.get('enabled', True),
        'teamMode': bool(doc.get('teamMode', False)),
        'teams': doc.get('teams') or {},
        'inCombined': doc.get('inCombined', True),
        'weight': float(doc.get('weight', 1) if doc.get('weight') is not None else 1),
        'order': doc.get('order', 0),
        'draft': bool(doc.get('draft', False)),
        'modifiers': [m for m in (doc.get('modifiers') or []) if isinstance(m, dict)],
        'duplicateDecay': clean_decay(doc.get('duplicateDecay')),
        'setBonuses': [b for b in (doc.get('setBonuses') or []) if isinstance(b, dict)],
        'lineReset': bool(doc.get('lineReset', False)),
        'adjustments': [a for a in (doc.get('adjustments') or []) if isinstance(a, dict)],
    }


def board_window(board, event):
    """(start, end) naive-UTC datetimes for a board: its own dates, falling back to the event's per side."""
    start = parse_iso_utc(board.get('startDate')) or parse_iso_utc((event or {}).get('startDate'))
    end = parse_iso_utc(board.get('endDate')) or parse_iso_utc((event or {}).get('endDate'))
    return start, end


def window_contains(window, when):
    start, end = window
    if start and when < start:
        return False
    if end and when > end:
        return False
    return True


def merge_windows(windows):
    """Union of (start, end) windows as a minimal sorted list - overlapping windows must not double count drops."""
    cleaned = [(s, e) for s, e in windows if s or e]
    # Open-ended sides sort/compare as -inf/+inf.
    lo, hi = datetime.min, datetime.max
    cleaned = sorted(((s or lo, e or hi) for s, e in cleaned))
    merged = []
    for s, e in cleaned:
        if merged and s <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], e))
        else:
            merged.append((s, e))
    return [(None if s == lo else s, None if e == hi else e) for s, e in merged]


def validate_board_in_event(board_window_, event_window):
    """Error string if a board's dates fall outside its event's, else None."""
    bs, be = board_window_
    es, ee = event_window
    if bs and be and be <= bs:
        return 'Board end date must be after its start date'
    if bs and es and bs < es:
        return 'Board starts before its event does'
    if be and ee and be > ee:
        return 'Board ends after its event does'
    return None


# ----------------------------------------------------------------------------------------------------
# Modifiers (bonus multipliers) and duplicate decay
# ----------------------------------------------------------------------------------------------------
# A modifier makes some drops worth more points while it is active: an item, a boss (the drop's source) or a
# set of tiles, optionally limited to a date window ("boss of the month", "double-points tiles this month").
# The multiplier is worked out when the drop arrives and stamped on the completion (tile['completedMult']), so
# editing a modifier later never rescores what already happened. When several modifiers match one drop the
# highest wins - multipliers do not stack.

MODIFIER_TYPES = ('item', 'boss', 'tile')
MAX_MULTIPLIER = 10.0


def clean_decay(value):
    """Duplicate-decay list, e.g. [0.5, 0.25] = 2nd copy scores 50%, 3rd 25%, later copies nothing. [] = off."""
    out = []
    for v in value or []:
        try:
            f = float(v)
        except (TypeError, ValueError):
            continue
        if f > 0:
            out.append(round(min(f, MAX_MULTIPLIER), 4))
    return out


def normalize_modifier(raw):
    """Validated modifier dict. Raises ValueError with a message the admin can read."""
    if not isinstance(raw, dict):
        raise ValueError('Modifier must be an object')
    kind = raw.get('type')
    if kind not in MODIFIER_TYPES:
        raise ValueError('Modifier type must be item, boss or tile')
    targets = raw.get('targets') or []
    if not isinstance(targets, list) or not targets:
        raise ValueError('Pick at least one item, boss or tile')
    if kind == 'tile':
        try:
            targets = sorted({int(t) for t in targets})
        except (TypeError, ValueError):
            raise ValueError('Tile targets must be tile numbers')
        if any(t < 0 for t in targets):
            raise ValueError('Tile targets must be tile numbers')
    else:
        targets = [str(t).strip() for t in targets if str(t).strip()]
        if not targets:
            raise ValueError('Pick at least one item or boss')
    try:
        multiplier = float(raw.get('multiplier'))
    except (TypeError, ValueError):
        raise ValueError('Multiplier must be a number')
    if multiplier <= 0 or multiplier > MAX_MULTIPLIER:
        raise ValueError(f'Multiplier must be above 0 and at most {MAX_MULTIPLIER:g}')
    start, end = raw.get('startDate') or None, raw.get('endDate') or None
    s_dt, e_dt = parse_iso_utc(start), parse_iso_utc(end)
    if start and not s_dt:
        raise ValueError('Modifier start date is not a valid date')
    if end and not e_dt:
        raise ValueError('Modifier end date is not a valid date')
    if s_dt and e_dt and e_dt <= s_dt:
        raise ValueError('Modifier end date must be after its start date')
    return {
        'id': str(raw.get('id') or ''),
        'type': kind,
        'targets': targets,
        'multiplier': round(multiplier, 4),
        'label': (raw.get('label') or '').strip()[:60],
        'startDate': start,
        'endDate': end,
    }


def modifier_active(mod, when):
    return window_contains((parse_iso_utc(mod.get('startDate')), parse_iso_utc(mod.get('endDate'))), when)


def drop_multiplier(modifiers, when, item=None, source=None, tile_index=None, same_item=None):
    """Highest multiplier among the modifiers that match this drop at `when` (naive UTC); 1.0 when none do."""
    same_item = same_item or (lambda a, b: (a or '').strip().lower() == (b or '').strip().lower())
    best = 1.0
    for mod in modifiers or []:
        if not isinstance(mod, dict) or not modifier_active(mod, when):
            continue
        targets = mod.get('targets') or []
        kind = mod.get('type')
        if kind == 'item':
            hit = bool(item) and any(same_item(t, item) for t in targets)
        elif kind == 'boss':
            src = (source or '').strip().lower()
            hit = bool(src) and any(src == str(t).strip().lower() for t in targets)
        elif kind == 'tile':
            hit = tile_index is not None and tile_index in targets
        else:
            hit = False
        if hit:
            best = max(best, float(mod.get('multiplier') or 1))
    return best


def roll_tile_set(tiles, count, rng, exclude=()):
    """`count` distinct random tile indexes (0-based) that have an item set, never one in `exclude`."""
    pool = [i for i, t in enumerate(tiles) if t.get('items') and i not in set(exclude)]
    if count < 1:
        raise ValueError('Roll at least one tile')
    if len(pool) < count:
        raise ValueError(f'Only {len(pool)} tiles are available to roll')
    return sorted(rng.sample(pool, count))


def tile_points(tile, player, decay=()):
    """
    Points one player earned from one tile they completed: its value times the multiplier stamped when they
    completed it, plus any scoring duplicate copies (decay[k] is the share the k+1-th extra copy is worth).
    """
    value = tile.get('value', 0) or 0
    total = value * float((tile.get('completedMult') or {}).get(player, 1) or 1)
    dups = (tile.get('dupMults') or {}).get(player) or []
    for k, mult in enumerate(dups[:len(decay)]):
        total += value * float(mult or 1) * decay[k]
    return round(total, 2)


# ----------------------------------------------------------------------------------------------------
# Counting rules ("repeatable" tiles that track progress over time, like 6/10)
# ----------------------------------------------------------------------------------------------------
# A tile with a `rule` is completed by accumulating drops, per player, instead of by one matching drop. Each
# listed item has its own counter (a drop adds its quantity), and the mode says how the counters combine:
#   SUM     one running total across all the listed items reaches `target`
#   EACH    every item reaches its own `need`
#   AND_OR  groups of items; one item in EVERY group must reach its `need`
#   OR_AND  options (each a set of items); ONE option must have every item reach its `need`
# Progress lives in tile['ruleProgress'][player] = {item name: count}.

RULE_MODES = ('SUM', 'EACH', 'AND_OR', 'OR_AND')


def _clean_need_items(raw_items, what):
    out = []
    for raw in raw_items or []:
        if isinstance(raw, str):
            name, need = raw.strip(), 1
        elif isinstance(raw, dict):
            name, need = str(raw.get('name') or '').strip(), raw.get('need', 1)
        else:
            raise ValueError(f'Each item in {what} must be a name')
        try:
            need = int(need)
        except (TypeError, ValueError):
            raise ValueError(f'How many of "{name}" are needed must be a whole number')
        if not name:
            raise ValueError(f'An item in {what} has no name')
        if need < 1 or need > 1_000_000:
            raise ValueError(f'How many of "{name}" are needed must be at least 1')
        out.append({'name': name, 'need': need})
    if not out:
        raise ValueError(f'{what} needs at least one item')
    return out


def normalize_rule(raw):
    """Validated counting rule. Raises ValueError with a message the admin can read."""
    if not isinstance(raw, dict):
        raise ValueError('Counting rule must be an object')
    mode = str(raw.get('mode') or '').upper()
    if mode not in RULE_MODES:
        raise ValueError('Counting rule mode must be SUM, EACH, AND_OR or OR_AND')
    if mode == 'SUM':
        names = [i['name'] for i in _clean_need_items(raw.get('items'), 'a SUM rule')]
        try:
            target = int(raw.get('target'))
        except (TypeError, ValueError):
            raise ValueError('A SUM rule needs a whole-number target')
        if target < 1 or target > 1_000_000:
            raise ValueError('A SUM rule target must be at least 1')
        return {'mode': mode, 'items': names, 'target': target}
    if mode == 'EACH':
        return {'mode': mode, 'items': _clean_need_items(raw.get('items'), 'an EACH rule')}
    key, what = ('groups', 'an AND_OR rule') if mode == 'AND_OR' else ('options', 'an OR_AND rule')
    sets = raw.get(key)
    if not isinstance(sets, list) or not sets:
        raise ValueError(f'{what[0].upper() + what[1:]} needs at least one {key[:-1]}')
    if mode == 'AND_OR' and len(sets) < 2:
        raise ValueError('An AND_OR rule needs at least two groups (use EACH or SUM for one)')
    if mode == 'OR_AND' and len(sets) < 2:
        raise ValueError('An OR_AND rule needs at least two options')
    return {'mode': mode, key: [_clean_need_items(group, f'each {key[:-1]} of {what}') for group in sets]}


def rule_items(rule):
    """Every distinct item name a rule mentions, in order."""
    names = []
    mode = rule['mode']
    if mode == 'SUM':
        entries = rule['items']
        flat = entries
    elif mode == 'EACH':
        flat = [i['name'] for i in rule['items']]
    else:
        flat = [i['name'] for grp in rule['groups' if mode == 'AND_OR' else 'options'] for i in grp]
    for n in flat:
        if n.lower() not in {x.lower() for x in names}:
            names.append(n)
    return names


def rule_apply(rule, counts, item_name, quantity, same_item):
    """Add a drop to a player's counters (mutates counts). True if the drop matched an item in the rule."""
    try:
        quantity = max(1, int(quantity or 1))
    except (TypeError, ValueError):
        quantity = 1
    hit = False
    for name in rule_items(rule):
        if same_item(name, item_name):
            counts[name] = int(counts.get(name, 0)) + quantity
            hit = True
    return hit


def _need_progress(items, counts):
    return sum(min(int(counts.get(i['name'], 0)), i['need']) for i in items), sum(i['need'] for i in items)


def rule_progress(rule, counts):
    """(have, need) for display, and whether the rule is complete -> (have, need, done)."""
    counts = counts or {}
    mode = rule['mode']
    if mode == 'SUM':
        have = min(sum(int(counts.get(n, 0)) for n in rule['items']), rule['target'])
        return have, rule['target'], have >= rule['target']
    if mode == 'EACH':
        have, need = _need_progress(rule['items'], counts)
        return have, need, have >= need
    if mode == 'AND_OR':
        groups = rule['groups']
        done = sum(1 for grp in groups if any(int(counts.get(i['name'], 0)) >= i['need'] for i in grp))
        return done, len(groups), done >= len(groups)
    best = (0, 1)
    for option in rule['options']:
        have, need = _need_progress(option, counts)
        if have >= need:
            return have, need, True
        if have * best[1] > best[0] * need:
            best = (have, need)
    return best[0], best[1], False


# ----------------------------------------------------------------------------------------------------
# Set bonuses (finish a named group of tiles for a bonus) and free squares
# ----------------------------------------------------------------------------------------------------

def normalize_set_bonuses(raw_list, tile_count):
    """Validated set-bonus list with ids. Raises ValueError with a message the admin can read."""
    out, seen = [], set()
    for raw in raw_list or []:
        if not isinstance(raw, dict):
            raise ValueError('A set bonus must be an object')
        name = (raw.get('name') or '').strip()[:60]
        if not name:
            raise ValueError('Give each set bonus a name')
        try:
            tiles = sorted({int(t) for t in raw.get('tiles') or []})
            bonus = float(raw.get('bonus'))
        except (TypeError, ValueError):
            raise ValueError(f'Set "{name}": tiles must be tile numbers and the bonus a number')
        if not tiles:
            raise ValueError(f'Set "{name}" needs at least one tile')
        if tiles[0] < 0 or tiles[-1] >= tile_count:
            raise ValueError(f'Set "{name}" has a tile number that is not on the board')
        if bonus < 0 or bonus > 100000:
            raise ValueError(f'Set "{name}": the bonus must be between 0 and 100000')
        set_id = str(raw.get('id') or '')
        if not set_id or set_id in seen:
            set_id = f's{len(seen) + 1}-{abs(hash((name, tuple(tiles)))) % 100000}'
        seen.add(set_id)
        out.append({'id': set_id, 'name': name, 'tiles': tiles, 'bonus': round(bonus, 2)})
    return out


# ----------------------------------------------------------------------------------------------------
# Line capture ("lineReset"): a completed line banks its points, then its tiles reset so it can be won again
# ----------------------------------------------------------------------------------------------------

def blank_line_bonuses(size):
    """Line bonuses for a new board: None means "work it out from the tiles in the line"."""
    return {'rows': [None] * size, 'cols': [None] * size, 'diags': [None, None]}


def _line_overrides(board):
    """
    The admin's manual line bonuses (None = automatic). Boards saved before automatic bonuses all carry the old
    flat defaults (50 per row/column, 100 per diagonal); those count as automatic unless the admin has since
    saved them deliberately ('custom').
    """
    stored = board.get('lineBonuses') or {}
    rows, cols, diags = (list(stored.get(kind) or []) for kind in ('rows', 'cols', 'diags'))
    if not stored.get('custom') and all(v == 50 for v in rows + cols) and all(v == 100 for v in diags):
        return {}
    return {'rows': rows, 'cols': cols, 'diags': diags}


def line_bonuses(board):
    """
    {'rows': [...], 'cols': [...], 'diags': [a, b]} points each line is worth: the admin's override where there
    is one, otherwise the sum of the values of the tiles in the line (free squares score nothing).
    """
    tiles = board.get('tiles', [])
    overrides = _line_overrides(board)
    out = {'rows': [], 'cols': [], 'diags': []}
    for kind, idx, indexes in _lines(board.get('boardSize', 5)):
        manual = overrides.get(kind) or []
        value = manual[idx] if idx < len(manual) else None
        if value is None:
            value = round(sum(tiles[i].get('value', 0) or 0 for i in indexes
                              if i < len(tiles) and not tiles[i].get('free')), 2)
        out[kind].append(value)
    return out


def complete_lines_for(board, player):
    """[(kind, index, [tile indexes])] for every line this player has fully completed right now."""
    tiles = board.get('tiles', [])
    size = board.get('boardSize', 5)
    return [(kind, idx, indexes) for kind, idx, indexes in _lines(size)
            if all(i < len(tiles) and (tiles[i].get('free') or player in (tiles[i].get('completedBy') or []))
                   for i in indexes)]


# Everything a tile remembers about one player, besides their name in completedBy.
PLAYER_TILE_KEYS = ('completedAt', 'completedMult', 'dupMults', 'ruleProgress', 'repeatProgress', 'itemProgress')


def remove_from_tile(tile, player):
    """Forget one player's completion, bonus, repeats and progress on a tile."""
    tile['completedBy'] = [p for p in tile.get('completedBy') or [] if p != player]
    for key in PLAYER_TILE_KEYS:
        if isinstance(tile.get(key), dict):
            tile[key].pop(player, None)


def undo_capture(board, player, capture_id):
    """
    Reverse one banked line: drop the record and give the player back their completions. A tile they have
    completed again since keeps the newer completion; a tile whose items have changed since is left alone.
    Returns (restored tile indexes, skipped tile indexes), or None when there is no such capture.
    """
    records = (board.get('captures') or {}).get(player) or []
    record = next((r for r in records if r.get('id') == capture_id), None)
    if not record or 'removed' not in record:
        return None
    restored, skipped = [], []
    tiles = board.get('tiles', [])
    for key_index, saved in record['removed'].items():
        index = int(key_index)
        if (index >= len(tiles) or list(tiles[index].get('items') or []) != saved.get('items')
                or player in (tiles[index].get('completedBy') or [])):
            skipped.append(index)
            continue
        tile = tiles[index]
        tile.setdefault('completedBy', []).append(player)
        for key in PLAYER_TILE_KEYS:
            if key in saved:
                tile.setdefault(key, {})[player] = saved[key]
        restored.append(index)
    records.remove(record)
    if not records:
        board['captures'].pop(player, None)
    return sorted(restored), sorted(skipped)


def _add_adjustments(scores, board, meta):
    """Admin point corrections (+/-), credited to the player, or to their team on a team board."""
    team_of = {m: team for team, members in (meta.get('teams') or {}).items() for m in members}
    for adj in meta.get('adjustments') or []:
        key = team_of.get(adj.get('player')) if meta.get('teamMode') else adj.get('player')
        if not key:
            continue
        entry = scores.setdefault(key, {'tiles': 0, 'tile_points': 0, 'line_bonus': 0, 'lines': 0, 'points': 0})
        entry['adjustment'] = round(entry.get('adjustment', 0) + float(adj.get('points') or 0), 2)
        entry['points'] = round(entry.get('points', 0) + float(adj.get('points') or 0), 2)


def capture_lines(board, player, when_iso, decay=()):
    """
    If `player` has completed any line on a lineReset board, bank it: record the points in board['captures'],
    then clear the player's completion from every tile in those lines (free squares are never cleared).
    Returns the capture record, or None. Mutates board.
    """
    lines = [ln for ln in complete_lines_for(board, player) if any(not board['tiles'][i].get('free') for i in ln[2])]
    if not lines:
        return None
    tiles = board['tiles']
    bonuses = line_bonuses(board)
    union = sorted({i for _, _, idxs in lines for i in idxs if not tiles[i].get('free')})
    line_bonus = 0
    for kind, idx, _ in lines:
        line_bonus += bonuses[kind][idx]
    line_bonus = round(line_bonus, 2)
    tile_pts = round(sum(tile_points(tiles[i], player, decay) for i in union), 2)
    record = {
        'at': when_iso, 'lines': [{'kind': k, 'index': i} for k, i, _ in lines],
        'tiles': len(union), 'tile_points': tile_pts, 'line_bonus': line_bonus, 'tileIdx': union,
    }
    record['id'] = uuid.uuid4().hex[:12]
    removed = record['removed'] = {}
    for i in union:
        tile = tiles[i]
        removed[str(i)] = {'items': list(tile.get('items') or []), **{
            key: tile[key][player] for key in PLAYER_TILE_KEYS
            if isinstance(tile.get(key), dict) and player in tile[key]}}
        tile['completedBy'] = [p for p in tile.get('completedBy') or [] if p != player]
        for key in PLAYER_TILE_KEYS:
            if isinstance(tile.get(key), dict):
                tile[key].pop(player, None)
    board.setdefault('captures', {}).setdefault(player, []).append(record)
    return record


def _add_captures(scores, board):
    """Fold banked (captured) lines into individual scores, creating entries for players with only captures."""
    for player, records in (board.get('captures') or {}).items():
        if not records:
            continue
        entry = scores.setdefault(player, {'tiles': 0, 'tile_points': 0, 'line_bonus': 0, 'lines': 0})
        for rec in records:
            entry['tiles'] += rec.get('tiles', 0)
            entry['tile_points'] = round(entry['tile_points'] + rec.get('tile_points', 0), 2)
            entry['line_bonus'] += rec.get('line_bonus', 0)
            entry['lines'] += len(rec.get('lines') or [])
        entry['points'] = round(entry['tile_points'] + entry['line_bonus'] + entry.get('set_bonus', 0), 2)
        entry['captures'] = len(records)


# ----------------------------------------------------------------------------------------------------
# Scoring
# ----------------------------------------------------------------------------------------------------

def swap_tiles(board, a, b):
    """
    Swap tiles a and b (0-based) in place, taking everything that points at a tile number with them: set bonuses,
    tile bonus multipliers, and banked-line records (so Undo still puts the right tiles back).
    """
    tiles = board['tiles']
    tiles[a], tiles[b] = tiles[b], tiles[a]
    swap = {a: b, b: a}

    def move(index):
        return swap.get(int(index), int(index))

    for group in board.get('setBonuses') or []:
        group['tiles'] = sorted({move(t) for t in group.get('tiles') or []})
    for mod in board.get('modifiers') or []:
        if mod.get('type') == 'tile':
            mod['targets'] = sorted({move(t) for t in mod.get('targets') or []})
    for records in (board.get('captures') or {}).values():
        for record in records:
            if 'tileIdx' in record:
                record['tileIdx'] = [move(i) for i in record['tileIdx']]
            if 'removed' in record:
                record['removed'] = {str(move(k)): v for k, v in record['removed'].items()}


def board_has_activity(board):
    """True once anyone has progress on the board (completions, partial progress, banked lines, adjustments)."""
    if board.get('captures') or board.get('adjustments') or board.get('completions'):
        return True
    return any(t.get('completedBy') or t.get('ruleProgress') or t.get('itemProgress') or t.get('completedAt')
               for t in board.get('tiles', []))


def resize_board(board, new_size):
    """
    The board's size-dependent fields for a new grid size, keeping every tile in the same row and column:
    {tiles, boardSize, lineBonuses, setBonuses, modifiers}. Tiles that no longer fit are dropped (the caller
    reports them via `lost`), new cells are blank, and tile numbers used by set bonuses and tile bonuses are
    moved to where their tile now sits (or removed if it was cut).
    """
    old_size = board.get('boardSize', 5)
    old_tiles = board.get('tiles', [])

    def blank():
        return {'items': [], 'value': 10, 'completedBy': [], 'completedAt': {}, 'displayTitle': ''}

    def new_index(old):
        row, col = divmod(old, old_size)
        return row * new_size + col if row < new_size and col < new_size else None

    tiles = [blank() for _ in range(new_size * new_size)]
    lost = []
    for index, tile in enumerate(old_tiles):
        target = new_index(index)
        if target is None:
            if tile.get('items') or tile.get('displayTitle') or tile.get('rule') or tile.get('free'):
                lost.append(index)
        else:
            tiles[target] = tile

    def fit(values, count):
        values = list(values or [])
        pad = values[-1] if values else None
        return (values + [pad] * count)[:count]

    old_bonus = board.get('lineBonuses') or {}
    bonuses = {**old_bonus, 'rows': fit(old_bonus.get('rows'), new_size), 'cols': fit(old_bonus.get('cols'), new_size),
               'diags': list(old_bonus.get('diags') or [None, None])}

    sets = []
    for group in board.get('setBonuses') or []:
        moved = sorted({new_index(int(t)) for t in group.get('tiles') or []} - {None})
        if moved:
            sets.append({**group, 'tiles': moved})

    modifiers = []
    for mod in board.get('modifiers') or []:
        if mod.get('type') == 'tile':
            moved = sorted({new_index(int(t)) for t in mod.get('targets') or []} - {None})
            if not moved:
                continue
            mod = {**mod, 'targets': moved}
        modifiers.append(mod)

    return {'tiles': tiles, 'boardSize': new_size, 'lineBonuses': bonuses, 'setBonuses': sets,
            'modifiers': modifiers, 'lost': lost}


def _lines(board_size):
    """Every line as (kind, index, [tile indexes])."""
    out = []
    for r in range(board_size):
        out.append(('rows', r, [r * board_size + c for c in range(board_size)]))
    for c in range(board_size):
        out.append(('cols', c, [r * board_size + c for r in range(board_size)]))
    out.append(('diags', 0, [i * board_size + i for i in range(board_size)]))
    out.append(('diags', 1, [i * board_size + (board_size - 1 - i) for i in range(board_size)]))
    return out


def _score_holders(board, holders_of_tile, points_of=None):
    """
    Score a board for a set of "scorers". holders_of_tile(tile) -> set of scorer keys that count as having
    completed that tile. points_of(tile, key) -> points that scorer earned from it (default: the tile's value).
    Same rules as the live leaderboard (tile points + row/col/diagonal bonuses).
    """
    tiles = board.get('tiles', [])
    size = board.get('boardSize', 5)
    bonuses = line_bonuses(board)

    holders = [holders_of_tile(t) for t in tiles]
    scores = {}
    for tile, held in zip(tiles, holders):
        if tile.get('free'):
            continue
        for key in held:
            entry = scores.setdefault(key, {'tiles': 0, 'tile_points': 0, 'line_bonus': 0, 'lines': 0})
            entry['tiles'] += 1
            entry['tile_points'] = round(entry['tile_points'] + (
                points_of(tile, key) if points_of else tile.get('value', 0)), 2)

    def has(i, key):
        # A free square counts as completed for everyone, for lines and sets (it scores no tile points itself).
        return i < len(holders) and (tiles[i].get('free') or key in holders[i])

    for key, entry in scores.items():
        for kind, idx, indexes in _lines(size):
            if all(has(i, key) for i in indexes):
                entry['lines'] += 1
                entry['line_bonus'] = round(entry['line_bonus'] + bonuses[kind][idx], 2)
        entry['set_bonus'] = 0
        entry['sets'] = []
        for group in board.get('setBonuses') or []:
            if group.get('tiles') and all(has(i, key) for i in group['tiles']):
                entry['set_bonus'] = round(entry['set_bonus'] + group.get('bonus', 0), 2)
                entry['sets'].append(group.get('name'))
        entry['points'] = round(entry['tile_points'] + entry['line_bonus'] + entry['set_bonus'], 2)
    return scores


def board_scores(board, meta=None):
    """
    {scorer: {tiles, tile_points, line_bonus, lines, points}} for one board.
    Individual boards score per player. In team mode the scorer is the team: a tile counts once for a team if any
    member completed it, and a line counts if the team's members between them cover it. A player who is on no
    team is ignored on a team board (they score nothing there) - the admin assigns everyone.
    """
    meta = meta or normalize_board_meta(board)
    decay = meta['duplicateDecay']
    if not meta['teamMode']:
        scores = _score_holders(board, lambda t: set(t.get('completedBy') or []),
                                lambda t, player: tile_points(t, player, decay))
        _add_captures(scores, board)
        _add_adjustments(scores, board, meta)
        return scores

    member_team = {}
    for team, members in (meta['teams'] or {}).items():
        for m in members:
            member_team[m] = team

    def teams_of(tile):
        return {member_team[p] for p in (tile.get('completedBy') or []) if p in member_team}

    def team_points(tile, team):
        # A tile counts once for a team; it is worth the best any member earned from it.
        members = [p for p in (tile.get('completedBy') or []) if member_team.get(p) == team]
        return max((tile_points(tile, p, decay) for p in members), default=0)

    scores = _score_holders(board, teams_of, team_points)
    _add_adjustments(scores, board, meta)
    for team, entry in scores.items():
        entry['members'] = list((meta['teams'] or {}).get(team, []))
    return scores


def rank_rows(rows):
    """Sort score rows by points (then tiles, then name) and assign ranks, ties sharing a rank."""
    rows.sort(key=lambda r: (-r['points'], -r.get('tiles', 0), str(r['name']).lower()))
    previous, rank = None, 0
    for position, row in enumerate(rows, start=1):
        if row['points'] != previous:
            rank, previous = position, row['points']
        row['rank'] = rank
    return rows


def board_leaderboard(board, meta=None):
    meta = meta or normalize_board_meta(board)
    rows = [{'name': k, **v} for k, v in board_scores(board, meta).items()]
    return rank_rows(rows)


def combined_leaderboard(boards_with_meta):
    """
    Sum of weighted per-board points per player, across [(board_doc, meta), ...] (callers pass only the boards
    that count). Team-mode boards give every team member the team's board points. Returns ranked rows:
      {name, points, tiles, breakdown: {board_id: {name, points, weighted}}}
    """
    totals = {}
    for board, meta in boards_with_meta:
        scores = board_scores(board, meta)
        weight = meta['weight']
        if meta['teamMode']:
            per_player = {}
            for team, entry in scores.items():
                for member in entry.get('members', []):
                    per_player[member] = entry
        else:
            per_player = scores
        for player, entry in per_player.items():
            row = totals.setdefault(player, {'name': player, 'points': 0, 'tiles': 0, 'breakdown': {}})
            weighted = round(entry['points'] * weight, 2)
            row['points'] = round(row['points'] + weighted, 2)
            row['tiles'] += entry['tiles']
            row['breakdown'][meta['board_id']] = {
                'name': meta['name'], 'points': entry['points'], 'weighted': weighted,
            }
    return rank_rows(list(totals.values()))
