"""
Tests for counting-rule tiles (SUM / EACH / AND_OR / OR_AND), set bonuses, free squares and line capture.
"""
import unittest

import multiboard
from test_multiboard_api import ApiTestCase, ADMIN, tile, small_board  # noqa: F401  (sets up mongomock first)
import bingo_api


def same(a, b):
    return a.strip().lower() == b.strip().lower()


class RuleLogicTests(unittest.TestCase):
    def test_normalize_rejects_bad_rules(self):
        bad = [
            {'mode': 'NOPE'},
            {'mode': 'SUM', 'items': ['a'], 'target': 0},
            {'mode': 'SUM', 'items': [], 'target': 5},
            {'mode': 'SUM', 'items': ['a'], 'target': 'x'},
            {'mode': 'EACH', 'items': []},
            {'mode': 'EACH', 'items': [{'name': 'a', 'need': 0}]},
            {'mode': 'AND_OR', 'groups': [[{'name': 'a'}]]},
            {'mode': 'OR_AND', 'options': [[{'name': 'a'}]]},
            {'mode': 'OR_AND', 'options': [[{'name': 'a'}], []]},
        ]
        for rule in bad:
            with self.assertRaises(ValueError, msg=rule):
                multiboard.normalize_rule(rule)

    def run_drops(self, rule, drops):
        rule = multiboard.normalize_rule(rule)
        counts = {}
        for name, qty in drops:
            multiboard.rule_apply(rule, counts, name, qty, same)
        return multiboard.rule_progress(rule, counts)

    def test_sum(self):
        rule = {'mode': 'SUM', 'items': ['Bones', 'Big bones'], 'target': 10}
        self.assertEqual(self.run_drops(rule, [('bones', 3), ('Big bones', 4)]), (7, 10, False))
        self.assertEqual(self.run_drops(rule, [('bones', 8), ('Big bones', 5)]), (10, 10, True))   # capped display
        self.assertEqual(self.run_drops(rule, [('Coins', 99)]), (0, 10, False))

    def test_each(self):
        rule = {'mode': 'EACH', 'items': [{'name': 'Claw', 'need': 2}, {'name': 'Whip', 'need': 1}]}
        self.assertEqual(self.run_drops(rule, [('Claw', 1), ('Whip', 1)]), (2, 3, False))
        self.assertEqual(self.run_drops(rule, [('Claw', 5), ('Whip', 1)]), (3, 3, True))
        self.assertEqual(self.run_drops(rule, [('Claw', 5)]), (2, 3, False))   # extra claws don't cover the whip

    def test_and_or(self):
        rule = {'mode': 'AND_OR', 'groups': [[{'name': 'A'}, {'name': 'B'}], [{'name': 'C'}, {'name': 'D', 'need': 2}]]}
        self.assertEqual(self.run_drops(rule, [('A', 1)]), (1, 2, False))
        self.assertEqual(self.run_drops(rule, [('A', 1), ('B', 1)]), (1, 2, False))      # same group twice
        self.assertEqual(self.run_drops(rule, [('B', 1), ('D', 1)]), (1, 2, False))      # D needs 2
        self.assertEqual(self.run_drops(rule, [('B', 1), ('D', 2)]), (2, 2, True))

    def test_or_and(self):
        rule = {'mode': 'OR_AND', 'options': [[{'name': 'A'}, {'name': 'B'}], [{'name': 'C'}, {'name': 'D'}]]}
        self.assertEqual(self.run_drops(rule, [('A', 1), ('C', 1)]), (1, 2, False))      # one from each is not a set
        self.assertEqual(self.run_drops(rule, [('A', 1), ('B', 1)]), (2, 2, True))
        self.assertEqual(self.run_drops(rule, [('C', 1), ('D', 1)]), (2, 2, True))

    def test_rule_items_distinct(self):
        rule = multiboard.normalize_rule({'mode': 'AND_OR', 'groups': [[{'name': 'A'}, {'name': 'B'}], [{'name': 'a'}]]})
        self.assertEqual(multiboard.rule_items(rule), ['A', 'B'])

    def test_set_bonus_validation(self):
        ok = multiboard.normalize_set_bonuses([{'name': 'Barrows', 'tiles': [0, 1], 'bonus': 25}], 4)
        self.assertEqual(ok[0]['tiles'], [0, 1])
        for bad in ([{'name': '', 'tiles': [0], 'bonus': 1}], [{'name': 'x', 'tiles': [], 'bonus': 1}],
                    [{'name': 'x', 'tiles': [9], 'bonus': 1}], [{'name': 'x', 'tiles': [0], 'bonus': -1}],
                    [{'name': 'x', 'tiles': ['a'], 'bonus': 1}]):
            with self.assertRaises(ValueError):
                multiboard.normalize_set_bonuses(bad, 4)


class RuleTileApiTests(ApiTestCase):
    def put_tile(self, index, **fields):
        board = self.client.get('/bingo').get_json()
        board['tiles'][index] = {**tile(None), **fields}
        r = self.admin('/update', **board)
        return r

    def quantity_drop(self, player, item, qty, when='2026-03-15T12:00:00Z'):
        return self.client.post('/drop', json={'player': player, 'item': item, 'quantity': qty, 'timestamp': when,
                                               'value': 1}, headers={'X-API-Key': 'test-key'}).get_json()

    def test_sum_tile_accumulates_per_player_across_drops(self):
        r = self.put_tile(2, value=30, rule={'mode': 'SUM', 'items': ['Bones'], 'target': 10})
        self.assertEqual(r.status_code, 200)
        saved = self.client.get('/bingo').get_json()['tiles'][2]
        self.assertEqual(saved['items'], ['Bones'])       # items follow the rule
        first = self.quantity_drop('alice', 'Bones', 6)
        self.assertTrue(first['success'])
        self.assertEqual(first['completedTiles'], [])
        self.quantity_drop('bob', 'Bones', 9)
        board = self.client.get('/bingo').get_json()['tiles'][2]
        self.assertEqual(board['ruleProgress'], {'alice': {'Bones': 6}, 'bob': {'Bones': 9}})
        self.assertEqual(board['completedBy'], [])
        done = self.quantity_drop('alice', 'Bones', 5)
        self.assertEqual([t['tile'] for t in done['completedTiles']], [3])
        board = self.client.get('/bingo').get_json()['tiles'][2]
        self.assertEqual(board['completedBy'], ['alice'])
        self.assertFalse(self.quantity_drop('alice', 'Bones', 5)['success'])      # already done

    def test_rule_tiles_get_modifier_multiplier(self):
        self.put_tile(2, value=10, rule={'mode': 'EACH', 'items': [{'name': 'A'}, {'name': 'B'}]})
        self.admin('/admin/modifiers', boardId='main', action='save',
                   modifier={'type': 'tile', 'targets': [2], 'multiplier': 3})
        self.quantity_drop('alice', 'A', 1)
        self.quantity_drop('alice', 'B', 1)
        self.assertEqual(self.client.get('/bingo').get_json()['tiles'][2]['completedMult'], {'alice': 3.0})

    def test_update_rejects_bad_rule_and_clears_stale_rule(self):
        r = self.put_tile(2, value=10, rule={'mode': 'SUM', 'items': ['x'], 'target': 0})
        self.assertEqual(r.status_code, 400)
        self.assertIn('Tile 3', r.get_json()['error'])
        self.put_tile(2, value=10, rule={'mode': 'SUM', 'items': ['x'], 'target': 2})
        board = self.client.get('/bingo').get_json()
        board['tiles'][2].pop('rule')
        self.admin('/update', **board)
        self.assertNotIn('ruleProgress', self.client.get('/bingo').get_json()['tiles'][2])

    def test_non_matching_drop_changes_nothing(self):
        self.put_tile(2, value=10, rule={'mode': 'SUM', 'items': ['Bones'], 'target': 5})
        self.assertFalse(self.quantity_drop('alice', 'Coins', 5)['success'])


class FreeSquareAndSetTests(ApiTestCase):
    def setUp(self):
        super().setUp()
        board = self.client.get('/bingo').get_json()
        board['tiles'][1] = {**tile(None), 'free': True, 'value': 99}      # free square
        self.admin('/update', **board)

    def row(self, player='alice'):
        rows = self.client.get('/leaderboard?scope=board:main').get_json()['rows']
        return next(r for r in rows if r['name'] == player)

    def test_free_square_completes_lines_but_scores_no_tile_points(self):
        self.drop('alice', 'Dragon claws')      # tile 0 (row 0 = tiles 0,1) completes the top row with the free tile
        row = self.row()
        self.assertEqual(row['tiles'], 1)
        self.assertEqual(row['tile_points'], 10)
        self.assertEqual(row['lines'], 1)
        self.assertEqual(row['line_bonus'], 50)

    def test_set_bonus_awarded_when_every_tile_in_set_done(self):
        r = self.admin('/admin/boards', board={'board_id': 'main', 'setBonuses': [
            {'name': 'Starter set', 'tiles': [0, 1, 2], 'bonus': 40}]})
        self.assertEqual(r.status_code, 200, r.get_json())
        self.drop('alice', 'Dragon claws')
        self.assertEqual(self.row()['set_bonus'], 0)
        board = self.client.get('/bingo').get_json()
        board['tiles'][2] = {**tile('Bones'), 'value': 5}
        self.admin('/update', **board)
        self.drop('alice', 'Bones')             # set = claws + free square + bones
        row = self.row()
        self.assertEqual(row['set_bonus'], 40)
        self.assertEqual(row['sets'], ['Starter set'])
        self.assertEqual(row['points'], row['tile_points'] + row['line_bonus'] + 40)

    def test_set_bonus_validation_and_editor_cannot_clobber(self):
        bad = self.admin('/admin/boards', board={'board_id': 'main', 'setBonuses': [
            {'name': 'Oops', 'tiles': [99], 'bonus': 5}]})
        self.assertEqual(bad.status_code, 400)
        self.admin('/admin/boards', board={'board_id': 'main', 'setBonuses': [
            {'name': 'Ok', 'tiles': [0], 'bonus': 5}]})
        board = self.client.get('/bingo').get_json()
        board['setBonuses'] = []
        board['lineReset'] = True
        self.admin('/update', **board)
        saved = self.client.get('/bingo').get_json()
        self.assertEqual(len(saved['setBonuses']), 1)
        self.assertFalse(saved.get('lineReset'))

    def test_recap_matches_leaderboard_with_free_square_and_sets(self):
        self.admin('/admin/boards', board={'board_id': 'main', 'setBonuses': [
            {'name': 'S', 'tiles': [0, 1], 'bonus': 7}]})
        self.drop('alice', 'Dragon claws')
        board = self.client.get('/bingo').get_json()
        recap = bingo_api.compute_event_recap(self.col, '2026-01-01T00:00:00Z', '2099-12-31T23:59:59Z', board_doc=board)
        self.assertEqual(recap['alice']['points'], self.row()['points'])


class LineCaptureTests(ApiTestCase):
    def setUp(self):
        super().setUp()
        board = self.client.get('/bingo').get_json()
        board['tiles'][1] = {**tile('Abyssal whip'), 'value': 20}
        self.admin('/update', **board)
        r = self.admin('/admin/boards', board={'board_id': 'main', 'lineReset': True})
        self.assertEqual(r.status_code, 200, r.get_json())

    def row(self, player='alice'):
        rows = self.client.get('/leaderboard?scope=board:main').get_json()['rows']
        return next(r for r in rows if r['name'] == player)

    def finish_top_row(self, player='alice', when='2026-03-15T12:00:00Z'):
        self.drop(player, 'Dragon claws', when)
        self.drop(player, 'Abyssal whip', when)

    def test_completed_line_is_banked_and_tiles_reset(self):
        self.finish_top_row()
        tiles = self.client.get('/bingo').get_json()['tiles']
        self.assertEqual(tiles[0]['completedBy'], [])
        self.assertEqual(tiles[1]['completedBy'], [])
        row = self.row()
        self.assertEqual(row['tile_points'], 30)     # 10 + 20 banked
        self.assertEqual(row['line_bonus'], 50)
        self.assertEqual(row['points'], 80)
        self.assertEqual(row['tiles'], 2)
        self.assertEqual(row['lines'], 1)

    def test_line_can_be_won_again(self):
        self.finish_top_row()
        self.finish_top_row(when='2026-03-16T12:00:00Z')
        row = self.row()
        self.assertEqual((row['points'], row['lines'], row['tiles']), (160, 2, 4))
        self.assertEqual(row['captures'], 2)

    def test_other_players_are_unaffected(self):
        self.drop('bob', 'Dragon claws')
        self.finish_top_row()
        tiles = self.client.get('/bingo').get_json()['tiles']
        self.assertEqual(tiles[0]['completedBy'], ['bob'])
        self.assertEqual(self.row('bob')['points'], 10)

    def test_partial_progress_after_capture_scores_normally(self):
        self.finish_top_row()
        self.drop('alice', 'Dragon claws', '2026-03-16T12:00:00Z')
        self.assertEqual(self.row()['points'], 90)      # 80 banked + 10 live

    def test_recap_counts_banked_lines(self):
        self.finish_top_row()
        board = self.client.get('/bingo').get_json()
        recap = bingo_api.compute_event_recap(self.col, '2026-01-01T00:00:00Z', '2099-12-31T23:59:59Z', board_doc=board)
        self.assertEqual(recap['alice']['points'], 80)

    def test_not_allowed_on_team_boards(self):
        r = self.admin('/admin/boards', board={'board_id': 'main', 'teamMode': True, 'teams': {'T': ['alice']}})
        self.assertEqual(r.status_code, 400)

    def test_off_by_default(self):
        self.admin('/admin/boards', board={'board_id': 'main', 'lineReset': False})
        self.finish_top_row()
        self.assertEqual(self.client.get('/bingo').get_json()['tiles'][0]['completedBy'], ['alice'])

    def test_copy_carries_design_not_progress(self):
        self.admin('/admin/boards', board={'board_id': 'main', 'duplicateDecay': [0.5],
                                           'setBonuses': [{'name': 'S', 'tiles': [0], 'bonus': 5}]})
        self.finish_top_row()
        ev = self.add_event('Next', start='2027-01-01T00:00:00Z', end='2027-12-31T23:59:59Z')
        r = self.admin('/admin/boards', board={'name': 'Copy', 'event_id': ev}, copyFrom='main')
        self.assertEqual(r.status_code, 200, r.get_json())
        copy = self.client.get(f"/bingo?board={r.get_json()['board']['board_id']}",
                               headers={'X-Admin-Password': ADMIN}).get_json()
        self.assertTrue(copy['lineReset'])
        self.assertEqual(copy['duplicateDecay'], [0.5])
        self.assertEqual(len(copy['setBonuses']), 1)
        self.assertNotIn('captures', copy)


class ManualAndRepeatTests(ApiTestCase):
    def board(self):
        return bingo_api.load_bingo_data(bingo_api.DEFAULT_TENANT_ID)

    def set_board(self, **fields):
        self.col['bingo'].update_one({'type': 'current_board'}, {'$set': fields})

    def override(self, action, index=0, player='Liam', **extra):
        return self.client.post('/manual-override', json={
            'password': ADMIN, 'tileIndex': index, 'playerName': player, 'action': action, **extra})

    def test_manual_completion_applies_tile_and_boss_bonuses(self):
        self.set_board(modifiers=[{'id': 'a', 'type': 'tile', 'targets': [0], 'multiplier': 2},
                                  {'id': 'b', 'type': 'boss', 'targets': ['Zulrah'], 'multiplier': 3}])
        self.assertIn('x2 bonus', self.override('add').get_json()['message'])
        self.assertEqual(self.board()['tiles'][0]['completedMult'], {'Liam': 2.0})
        self.override('remove')
        self.assertNotIn('Liam', self.board()['tiles'][0].get('completedMult', {}))
        self.override('add', source='zulrah')
        self.assertEqual(self.board()['tiles'][0]['completedMult'], {'Liam': 3.0})

    def test_manual_completion_captures_a_line(self):
        self.set_board(lineReset=True)
        self.override('add', 0)
        message = self.override('add', 1).get_json()['message']
        self.assertIn('banked', message)
        board = self.board()
        self.assertEqual(board['tiles'][0]['completedBy'], [])
        self.assertEqual(len(board['captures']['Liam']), 1)

    def test_missed_drop_can_count_on_the_board(self):
        def missed(**extra):
            return self.client.post('/manual-drop', json={
                'password': ADMIN, 'playerName': 'Liam', 'itemName': 'Dragon claws', **extra})
        missed()
        self.assertEqual(self.board()['tiles'][0]['completedBy'], [])
        res = missed(applyToBoard=True, timestamp='2026-03-15T12:00:00Z')
        self.assertIn('completed 1 tile', res.get_json()['message'])
        self.assertEqual(self.board()['tiles'][0]['completedBy'], ['Liam'])
        self.assertEqual(missed(quantity='lots').status_code, 400)

    def repeat_board(self, repeat):
        board = self.board()
        board['tiles'][0].update({'rule': {'mode': 'SUM', 'items': ['Bones'], 'target': 2}, 'items': ['Bones']})
        if repeat:
            board['tiles'][0]['ruleRepeat'] = True
        self.set_board(tiles=board['tiles'], duplicateDecay=[0.5])
        for _ in range(8):
            self.drop('Liam', 'Bones')
        return self.board()['tiles'][0]

    def test_rule_repeats_are_opt_in(self):
        self.assertNotIn('Liam', self.repeat_board(False).get('dupMults', {}))

    def test_rule_repeats_score_up_to_the_decay_limit(self):
        tile_ = self.repeat_board(True)
        self.assertEqual(tile_['completedBy'], ['Liam'])
        self.assertEqual(tile_['dupMults']['Liam'], [1.0])
        self.assertEqual(multiboard.tile_points(tile_, 'Liam', [0.5]), 15)


class FixPlayerTests(ApiTestCase):
    def board(self):
        return bingo_api.load_bingo_data(bingo_api.DEFAULT_TENANT_ID)

    def set_board(self, **fields):
        self.col['bingo'].update_one({'type': 'current_board'}, {'$set': fields})

    def fix(self, action, player='Liam', status=200, **extra):
        res = self.client.post('/admin/fix', json={'password': ADMIN, 'player': player, 'action': action, **extra})
        self.assertEqual(res.status_code, status, res.get_json())
        return res.get_json()

    def test_needs_admin(self):
        res = self.client.post('/admin/fix', json={'password': 'no', 'player': 'Liam', 'action': 'view'})
        self.assertEqual(res.status_code, 401)

    def test_undo_a_captured_line(self):
        self.set_board(lineReset=True, modifiers=[{'id': 'a', 'type': 'tile', 'targets': [0], 'multiplier': 2}])
        self.drop('Liam', 'Dragon claws')
        self.drop('Liam', 'Abyssal whip')
        view = self.fix('view')['view']
        self.assertEqual(view['completions'], [])
        self.assertTrue(view['captures'][0]['canUndo'])
        view = self.fix('undo_capture', captureId=view['captures'][0]['id'])['view']
        self.assertEqual(view['captures'], [])
        self.assertEqual([c['tile'] for c in view['completions']], [0, 1])
        self.assertEqual(view['completions'][0]['multiplier'], 2.0)
        view = self.fix('remove_completion', tile=1)['view']
        self.assertEqual(view['points'], 20)
        self.fix('undo_capture', status=400, captureId='nope')

    def test_adjustments_count_and_survive_editor_saves(self):
        self.drop('Liam', 'Dragon claws')
        before = self.fix('view')['view']['points']
        view = self.fix('add_adjustment', points=-4, reason='wrong bonus')['view']
        self.assertEqual(view['points'], before - 4)
        stale = self.board()
        stale.pop('adjustments')
        stale.pop('_id', None)
        self.client.post('/update', json={**stale, 'password': ADMIN})
        self.assertEqual(len(self.board()['adjustments']), 1)
        self.assertEqual(multiboard.board_leaderboard(self.board())[0]['points'], before - 4)
        view = self.fix('remove_adjustment', adjustmentId=view['adjustments'][0]['id'])['view']
        self.assertEqual(view['points'], before)
        self.fix('add_adjustment', status=400, points=0)
        self.fix('add_adjustment', status=400, points='lots')

    def test_edit_completion(self):
        self.set_board(duplicateDecay=[0.5])
        self.drop('Liam', 'Dragon claws')
        self.assertEqual(self.fix('edit_completion', tile=0, multiplier=3, repeats=1)['view']['points'], 35)
        self.assertEqual(self.fix('edit_completion', tile=0, multiplier=1, repeats=0)['view']['points'], 10)
        self.fix('edit_completion', status=400, tile=0, multiplier=99, repeats=0)
        self.fix('edit_completion', status=400, tile=99, multiplier=1, repeats=0)

    def test_set_progress_completes_the_tile(self):
        board = self.board()
        board['tiles'][0].update({'rule': {'mode': 'SUM', 'items': ['Bones'], 'target': 5}, 'items': ['Bones']})
        self.set_board(tiles=board['tiles'])
        self.drop('Liam', 'Bones')
        view = self.fix('view')['view']
        self.assertEqual((view['progress'][0]['count'], view['progress'][0]['need']), (1, 5))
        view = self.fix('set_progress', tile=0, item='Bones', count=5)['view']
        self.assertEqual([c['tile'] for c in view['completions']], [0])


class BoardSizeTests(ApiTestCase):
    """Grids other than 5x5 score, bank lines and show up in the recap the same way."""

    def make(self, size, **extra):
        r = self.admin('/admin/boards', board={'name': f'{size}x{size}', 'event_id': 'main', 'boardSize': size, **extra})
        self.assertEqual(r.status_code, 200, r.get_json())
        board_id = r.get_json()['board']['board_id']
        board = self.client.get(f'/bingo?board={board_id}').get_json()
        self.assertEqual(len(board['tiles']), size * size)
        self.assertEqual(len(board['lineBonuses']['rows']), size)
        for i in range(size):                                   # top row = items r0, r1, ...
            board['tiles'][i] = {**tile(f'Row item {i}'), 'value': 10}
        board['boardId'] = board_id
        self.assertEqual(self.admin('/update', **board).status_code, 200)
        return board_id

    def test_top_row_line_bonus_at_every_size(self):
        for size in (3, 4, 6, 7):
            with self.subTest(size=size):
                self.setUp()
                board_id = self.make(size)
                for i in range(size):
                    self.drop('alice', f'Row item {i}')
                rows = self.client.get(f'/leaderboard?scope=board:{board_id}').get_json()['rows']
                alice = next(r for r in rows if r['name'] == 'alice')
                self.assertEqual(alice['tiles'], size)
                self.assertEqual(alice['lines'], 1)
                self.assertEqual(alice['line_bonus'], size * 10)        # automatic: the row's tile values
                self.assertEqual(alice['points'], size * 10 * 2)

    def test_line_capture_and_recap_on_a_3x3(self):
        board_id = self.make(3, lineReset=True)
        for i in range(3):
            self.drop('alice', f'Row item {i}')
        board = self.client.get(f'/bingo?board={board_id}').get_json()
        self.assertTrue(all(not t['completedBy'] for t in board['tiles'][:3]))   # banked and cleared
        doc = self.col['bingo'].find_one({'type': 'board', 'board_id': board_id})
        recap = bingo_api.compute_event_recap(self.col, '2026-01-01T00:00:00Z', '2099-12-31T23:59:59Z', doc)
        self.assertEqual(recap['alice']['tiles_completed'], 3)
        self.assertEqual(recap['alice']['line_bonus'], 30)


class PluginBoardTests(ApiTestCase):
    """GET /plugin/board - the read-only view the RuneLite plugin shows in game."""
    TOKEN = 'plugin-token-for-tests'

    def setUp(self):
        super().setUp()
        bingo_api.tenants_collection.update_one(
            {'tenant_id': bingo_api.DEFAULT_TENANT_ID},
            {'$set': {'plugin_token_hash': bingo_api._hash_plugin_token(self.TOKEN)}})

    def get(self, query='player=alice', token=None):
        return self.client.get(f'/plugin/board?{query}', headers={'X-Plugin-Token': token or self.TOKEN})

    def test_needs_the_plugin_token_and_a_valid_player(self):
        self.assertEqual(self.client.get('/plugin/board?player=alice').status_code, 401)
        self.assertEqual(self.get(token='wrong').status_code, 401)
        self.assertEqual(self.get('player=').status_code, 400)
        self.assertEqual(self.get('player=alice&board=nope').status_code, 404)

    def test_shows_tiles_progress_score_and_recent_completions(self):
        board = self.client.get('/bingo').get_json()
        board['tiles'][2] = {**tile(None), 'items': ['Bones', 'Coal'], 'rule': {'mode': 'SUM', 'target': 3,
                                                                              'items': ['Bones', 'Coal']}}
        self.admin('/update', **board)
        self.drop('alice', 'Dragon claws')
        self.drop('alice', 'Bones')
        self.drop('bob', 'Abyssal whip')
        body = self.get().get_json()
        self.assertTrue(body['success'])
        self.assertEqual(body['board']['id'], 'main')
        self.assertEqual(body['board']['size'], 2)
        tiles = body['board']['tiles']
        self.assertTrue(tiles[0]['done'])
        self.assertFalse(tiles[1]['done'])                                  # bob's, not alice's
        self.assertEqual(tiles[2]['progress'], [{'item': 'Bones', 'count': 1, 'need': 3},
                                                {'item': 'Coal', 'count': 0, 'need': 3}])
        self.assertEqual(body['you']['player'], 'alice')
        self.assertEqual(body['you']['points'], 10)
        self.assertEqual((body['you']['rank'], body['you']['of']), (1, 2))
        self.assertEqual({r['player'] for r in body['recent']}, {'alice', 'bob'})
        self.assertEqual(body['boards'][0]['id'], 'main')

    def test_unknown_player_is_unranked_and_drafts_stay_hidden(self):
        draft = self.add_board('Next year', items=['Dragon claws'], draft=True)
        body = self.get('player=nobody').get_json()
        self.assertEqual(body['you']['points'], 0)
        self.assertIsNone(body['you']['rank'])
        self.assertNotIn(draft, [b['id'] for b in body['boards']])
        self.assertEqual(self.get(f'player=alice&board={draft}').status_code, 404)

    def test_defaults_to_the_live_board_and_honours_board_param(self):
        live = self.add_board('Season', items=['Dragon claws'])
        self.assertEqual(self.get().get_json()['board']['id'], live)
        self.assertEqual(self.get('player=alice&board=main').get_json()['board']['id'], 'main')


class ResizeBoardTests(ApiTestCase):
    """An admin can change a board's grid size until someone has played on it."""

    def make(self, size=4, **extra):
        r = self.admin('/admin/boards', board={'name': 'Draft', 'event_id': 'main', 'boardSize': size,
                                               'draft': True, **extra})
        self.assertEqual(r.status_code, 200, r.get_json())
        board_id = r.get_json()['board']['board_id']
        doc = self.col['bingo'].find_one({'type': 'board', 'board_id': board_id})
        doc['tiles'][0]['items'] = ['Dragon claws']          # row 0, col 0
        doc['tiles'][5]['items'] = ['Abyssal whip']          # row 1, col 1
        doc['tiles'][15]['items'] = ['Bones']                # row 3, col 3 (the corner)
        self.col['bingo'].replace_one({'_id': doc['_id']}, doc)
        return board_id

    def resize(self, board_id, size, **extra):
        return self.admin('/admin/boards', board={'board_id': board_id, 'boardSize': size}, **extra)

    def doc(self, board_id):
        return self.col['bingo'].find_one({'type': 'board', 'board_id': board_id})

    def test_grow_keeps_tiles_in_place_and_adds_blank_ones(self):
        board_id = self.make()
        r = self.resize(board_id, 5)
        self.assertEqual(r.status_code, 200, r.get_json())
        doc = self.doc(board_id)
        self.assertEqual((doc['boardSize'], len(doc['tiles'])), (5, 25))
        self.assertEqual(doc['tiles'][0]['items'], ['Dragon claws'])
        self.assertEqual(doc['tiles'][6]['items'], ['Abyssal whip'])         # row 1, col 1
        self.assertEqual(doc['tiles'][18]['items'], ['Bones'])               # row 3, col 3
        self.assertEqual(doc['tiles'][24]['items'], [])
        self.assertEqual(len(doc['lineBonuses']['rows']), 5)
        self.assertEqual(len(doc['lineBonuses']['cols']), 5)

    def test_set_bonuses_and_tile_bonuses_follow_their_tiles(self):
        board_id = self.make(setBonuses=[{'name': 'Pair', 'bonus': 25, 'tiles': [5, 15]}])
        self.admin('/admin/modifiers', boardId=board_id, action='save',
                   modifier={'type': 'tile', 'targets': [15], 'multiplier': 2, 'label': 'x2'})
        self.assertEqual(self.resize(board_id, 5).status_code, 200)
        doc = self.doc(board_id)
        self.assertEqual(doc['setBonuses'][0]['tiles'], [6, 18])
        tile_mods = [m for m in doc['modifiers'] if m['type'] == 'tile']
        self.assertEqual(tile_mods[0]['targets'], [18])

    def test_shrinking_needs_confirmation_when_it_removes_set_up_tiles(self):
        board_id = self.make()
        self.assertEqual(self.resize(board_id, 3).status_code, 400)          # the corner tile would be cut
        self.assertEqual(self.doc(board_id)['boardSize'], 4)
        self.assertEqual(self.resize(board_id, 3, allowShrink=True).status_code, 200)
        doc = self.doc(board_id)
        self.assertEqual((doc['boardSize'], len(doc['tiles'])), (3, 9))
        self.assertEqual(doc['tiles'][4]['items'], ['Abyssal whip'])         # row 1, col 1 -> index 4

    def test_cannot_resize_once_a_tile_has_been_completed(self):
        board = self.client.get('/bingo').get_json()
        self.drop('alice', 'Dragon claws')
        res = self.resize('main', 3)
        self.assertEqual(res.status_code, 400)
        self.assertIn('completions', res.get_json()['error'])
        self.assertEqual(self.client.get('/bingo').get_json()['boardSize'], board['boardSize'])

    def test_rejects_silly_sizes_and_ignores_an_unchanged_size(self):
        board_id = self.make()
        self.assertEqual(self.resize(board_id, 1).status_code, 400)
        self.assertEqual(self.resize(board_id, 13).status_code, 400)
        self.assertEqual(self.resize(board_id, 4).status_code, 200)
        self.assertEqual(self.doc(board_id)['tiles'][15]['items'], ['Bones'])


class SwapTilesTests(ApiTestCase):
    """Admins can swap two tiles; everything that points at a tile number follows."""

    def setUp(self):
        super().setUp()
        board = self.client.get('/bingo').get_json()
        board['tiles'][0]['items'] = ['Dragon claws']
        board['tiles'][1]['items'] = ['Abyssal whip']
        self.admin('/update', **board)

    def swap(self, a, b, board='main'):
        return self.admin('/admin/swap-tiles', boardId=board, a=a, b=b)

    def test_swaps_tiles_and_their_completions(self):
        self.drop('alice', 'Dragon claws')
        self.assertEqual(self.swap(0, 1).status_code, 200)
        tiles = self.client.get('/bingo').get_json()['tiles']
        self.assertEqual(tiles[0]['items'], ['Abyssal whip'])
        self.assertEqual(tiles[1]['items'], ['Dragon claws'])
        self.assertEqual(tiles[1]['completedBy'], ['alice'])
        self.assertEqual(tiles[0]['completedBy'], [])

    def test_set_bonuses_tile_bonuses_and_banked_lines_follow_the_tiles(self):
        self.admin('/admin/boards', board={'board_id': 'main', 'setBonuses': [{'name': 'Pair', 'bonus': 5, 'tiles': [0, 3]}],
                                           'lineReset': True})
        self.admin('/admin/modifiers', boardId='main', action='save',
                   modifier={'type': 'tile', 'targets': [1], 'multiplier': 2, 'label': 'x2'})
        self.drop('alice', 'Dragon claws')
        self.drop('alice', 'Abyssal whip')            # finishes the top row and banks it
        before = self.col['bingo'].find_one({'type': 'current_board'})
        record = before['captures']['alice'][0]
        self.assertEqual(sorted(record['tileIdx']), [0, 1])
        self.assertEqual(self.swap(0, 3).status_code, 200)
        after = self.col['bingo'].find_one({'type': 'current_board'})
        self.assertEqual(after['setBonuses'][0]['tiles'], [0, 3])          # 0 <-> 3 swapped within the same set
        self.assertEqual(sorted(after['captures']['alice'][0]['tileIdx']), [1, 3])
        self.assertEqual(sorted(after['captures']['alice'][0]['removed']), ['1', '3'])
        self.assertEqual(self.swap(1, 2).status_code, 200)
        after = self.col['bingo'].find_one({'type': 'current_board'})
        self.assertEqual([m['targets'] for m in after['modifiers'] if m['type'] == 'tile'], [[2]])

    def test_needs_admin_and_two_different_tiles(self):
        self.assertEqual(self.client.post('/admin/swap-tiles', json={'password': 'nope', 'a': 0, 'b': 1}).status_code, 401)
        self.assertEqual(self.swap(0, 0).status_code, 400)
        self.assertEqual(self.swap(0, 99).status_code, 400)
        self.assertEqual(self.swap(0, 1, board='nope').status_code, 404)


class RecapAfterFixesTests(ApiTestCase):
    """The Year in Review follows captures, undo, removals and adjustments."""

    def recap(self):
        return bingo_api.compute_event_recap(self.col, '2026-01-01T00:00:00Z', '2099-12-31T23:59:59Z')

    def fix(self, action, **extra):
        res = self.client.post('/admin/fix', json={'password': ADMIN, 'player': 'Liam', 'action': action, **extra})
        self.assertEqual(res.status_code, 200, res.get_json())
        return res.get_json()['view']

    def facts(self):
        mine = self.recap()['Liam']
        return (mine['points'], mine['tiles_completed'], mine['line_bonus'], mine['first_tile'], mine['last_tile'],
                'bingo' in mine['badges'], 'lone_wolf' in mine['badges'], 'speed_demon' in mine['badges'])

    def test_capture_counts_and_undo_then_remove_takes_it_all_out(self):
        self.col['bingo'].update_one({'type': 'current_board'}, {'$set': {'lineReset': True}})
        self.drop('Liam', 'Dragon claws', when='2026-03-15T12:00:00Z')
        one_tile = self.facts()
        self.drop('Liam', 'Abyssal whip', when='2026-03-16T12:00:00Z')   # finishes and banks the line
        self.assertEqual(self.facts(), (70, 2, 50, 'Dragon claws', 'Abyssal whip', True, True, True))
        view = self.fix('undo_capture', captureId=self.fix('view')['captures'][0]['id'])
        self.assertEqual(self.facts(), (70, 2, 50, 'Dragon claws', 'Abyssal whip', True, True, True))
        self.fix('remove_completion', tile=view['completions'][1]['tile'])
        self.assertEqual(self.facts(), one_tile)

    def test_hand_added_drop_can_be_removed_again(self):
        self.drop('Liam', 'Dragon claws')
        before = self.recap()['Liam']['drop_count']
        self.client.post('/manual-drop', json={'password': ADMIN, 'playerName': 'Liam', 'itemName': 'Coins',
                                               'timestamp': '2026-04-01T00:00:00Z'})
        self.assertEqual(self.recap()['Liam']['drop_count'], before + 1)
        view = self.fix('view')
        self.assertEqual([d['item'] for d in view['drops']], ['Coins'])   # the bot's own drop is not listed
        self.assertEqual(self.fix('remove_drop', dropId=view['drops'][0]['id'])['drops'], [])
        self.assertEqual(self.recap()['Liam']['drop_count'], before)


if __name__ == '__main__':
    unittest.main()
