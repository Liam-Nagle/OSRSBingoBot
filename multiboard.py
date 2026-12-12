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
from datetime import datetime, timezone

MAIN_ID = 'main'

# Fields that describe a board rather than its tiles. The editor round-trips whole board documents, so these are
# preserved on save even when the client sends a board without them.
BOARD_META_KEYS = (
    'board_id', 'event_id', 'name', 'label', 'startDate', 'endDate', 'enabled',
    'teamMode', 'teams', 'inCombined', 'weight', 'order',
    'draft', 'modifiers', 'duplicateDecay',
)
# Settings the tile editor must never overwrite (it round-trips whole boards, possibly from a stale copy).
ADMIN_ONLY_META_KEYS = ('draft', 'modifiers', 'duplicateDecay')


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
# Scoring
# ----------------------------------------------------------------------------------------------------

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
    bonuses = board.get('lineBonuses') or {}

    holders = [holders_of_tile(t) for t in tiles]
    scores = {}
    for tile, held in zip(tiles, holders):
        for key in held:
            entry = scores.setdefault(key, {'tiles': 0, 'tile_points': 0, 'line_bonus': 0, 'lines': 0})
            entry['tiles'] += 1
            entry['tile_points'] = round(entry['tile_points'] + (
                points_of(tile, key) if points_of else tile.get('value', 0)), 2)

    for key, entry in scores.items():
        for kind, idx, indexes in _lines(size):
            if all(i < len(holders) and key in holders[i] for i in indexes):
                entry['lines'] += 1
                bonus_list = bonuses.get(kind) or []
                if idx < len(bonus_list):
                    entry['line_bonus'] += bonus_list[idx]
        entry['points'] = round(entry['tile_points'] + entry['line_bonus'], 2)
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
        return _score_holders(board, lambda t: set(t.get('completedBy') or []),
                              lambda t, player: tile_points(t, player, decay))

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
