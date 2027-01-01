"""
Tests for scoring modifiers (boss/item/tile multipliers), duplicate decay and draft boards.
Pure-logic tests need nothing; the API tests run against mongomock like test_multiboard_api.py.
"""
import random
import unittest
from datetime import datetime

import multiboard
from test_multiboard_api import ApiTestCase, ADMIN, tile, small_board  # noqa: F401  (sets up mongomock first)
import bingo_api


def mod(**kw):
    base = {'type': 'item', 'targets': ['Dragon claws'], 'multiplier': 2}
    base.update(kw)
    return base


class ModifierLogicTests(unittest.TestCase):
    def test_normalize_rejects_bad_input(self):
        for bad in ({'type': 'nope', 'targets': ['x'], 'multiplier': 2},
                    {'type': 'item', 'targets': [], 'multiplier': 2},
                    {'type': 'item', 'targets': ['x'], 'multiplier': 0},
                    {'type': 'item', 'targets': ['x'], 'multiplier': 99},
                    {'type': 'item', 'targets': ['x'], 'multiplier': 'abc'},
                    {'type': 'tile', 'targets': ['a'], 'multiplier': 2},
                    {'type': 'item', 'targets': ['x'], 'multiplier': 2,
                     'startDate': '2026-02-01T00:00:00Z', 'endDate': '2026-01-01T00:00:00Z'}):
            with self.assertRaises(ValueError, msg=bad):
                multiboard.normalize_modifier(bad)

    def test_multiplier_window_and_highest_wins(self):
        jan = datetime(2026, 1, 15)
        mods = [mod(multiplier=2, startDate='2026-01-01T00:00:00Z', endDate='2026-01-31T23:59:59Z'),
                mod(multiplier=3, targets=['Dragon claws', 'Whip']),
                mod(multiplier=5, startDate='2026-02-01T00:00:00Z')]
        self.assertEqual(multiboard.drop_multiplier(mods, jan, item='dragon CLAWS'), 3.0)   # highest, no stacking
        self.assertEqual(multiboard.drop_multiplier(mods, jan, item='Bones'), 1.0)
        self.assertEqual(multiboard.drop_multiplier(mods, datetime(2026, 3, 1), item='Dragon claws'), 5.0)

    def test_boss_and_tile_matching(self):
        mods = [{'type': 'boss', 'targets': ['Zulrah'], 'multiplier': 2},
                {'type': 'tile', 'targets': [3], 'multiplier': 4}]
        now = datetime(2026, 1, 1)
        self.assertEqual(multiboard.drop_multiplier(mods, now, source='zulrah '), 2.0)
        self.assertEqual(multiboard.drop_multiplier(mods, now, source='Vorkath'), 1.0)
        self.assertEqual(multiboard.drop_multiplier(mods, now, source=None), 1.0)
        self.assertEqual(multiboard.drop_multiplier(mods, now, tile_index=3), 4.0)
        self.assertEqual(multiboard.drop_multiplier(mods, now, tile_index=2), 1.0)

    def test_roll_tile_set(self):
        tiles = [{'items': ['a']}, {'items': []}, {'items': ['b']}, {'items': ['c']}]
        picked = multiboard.roll_tile_set(tiles, 2, random.Random(1), exclude=[0])
        self.assertEqual(len(set(picked)), 2)
        self.assertTrue(set(picked) <= {2, 3})
        with self.assertRaises(ValueError):
            multiboard.roll_tile_set(tiles, 4, random.Random(1))

    def test_tile_points(self):
        t = {'value': 10, 'completedMult': {'a': 2}, 'dupMults': {'a': [1, 2, 1]}}
        self.assertEqual(multiboard.tile_points(t, 'a'), 20)                    # no decay: duplicates worth nothing
        self.assertEqual(multiboard.tile_points(t, 'a', [0.5]), 20 + 5)
        self.assertEqual(multiboard.tile_points(t, 'a', [0.5, 0.25, 0.1]), 20 + 5 + 5 + 1)
        self.assertEqual(multiboard.tile_points(t, 'b', [0.5]), 10)             # not completed by b: plain value

    def test_board_scores_use_multipliers_individual_and_team(self):
        board = {'boardSize': 2, 'lineBonuses': {'rows': [0, 0], 'cols': [0, 0], 'diags': [0, 0]}, 'tiles': [
            {'items': ['a'], 'value': 10, 'completedBy': ['p1', 'p2'], 'completedMult': {'p1': 2}},
            {'items': ['b'], 'value': 10, 'completedBy': ['p2']}, {'items': []}, {'items': []}]}
        scores = multiboard.board_scores(board)
        self.assertEqual(scores['p1']['points'], 20)
        self.assertEqual(scores['p2']['points'], 20)
        meta = multiboard.normalize_board_meta({**board, 'teamMode': True, 'teams': {'T': ['p1', 'p2']}})
        team = multiboard.board_scores(board, meta)['T']
        self.assertEqual(team['points'], 30)   # tile 1 once at the best member's 2x, plus tile 2


class ModifierApiTests(ApiTestCase):
    def modifiers(self, board_id='main'):
        return self.client.get(f'/bingo?board={board_id}').get_json().get('modifiers', [])

    def add_mod(self, board_id='main', **kw):
        r = self.admin('/admin/modifiers', boardId=board_id, action='save', modifier=mod(**kw))
        self.assertEqual(r.status_code, 200, r.get_json())
        return r.get_json()['modifiers']

    def test_item_modifier_stamps_multiplier_and_scores_double(self):
        self.add_mod(targets=['Dragon claws'], multiplier=2)
        self.drop('alice', 'Dragon claws')
        self.drop('alice', 'Abyssal whip')
        board = self.client.get('/bingo').get_json()
        self.assertEqual(board['tiles'][0]['completedMult'], {'alice': 2.0})
        self.assertNotIn('completedMult', board['tiles'][1])
        rows = self.client.get('/leaderboard?scope=board:main').get_json()['rows']
        self.assertEqual(rows[0]['tile_points'], 30)   # 10*2 + 10 (the row bonus is on top)

    def test_boss_modifier_uses_drop_source(self):
        self.add_mod(type='boss', targets=['Zulrah'], multiplier=3)
        self.client.post('/drop', json={'player': 'alice', 'item': 'Dragon claws', 'source': 'Zulrah',
                                        'timestamp': '2026-03-15T12:00:00Z'}, headers={'X-API-Key': 'test-key'})
        self.client.post('/drop', json={'player': 'bob', 'item': 'Dragon claws', 'source': 'Vorkath',
                                        'timestamp': '2026-03-15T12:00:00Z'}, headers={'X-API-Key': 'test-key'})
        mult = self.client.get('/bingo').get_json()['tiles'][0]['completedMult']
        self.assertEqual(mult, {'alice': 3.0})

    def test_modifier_only_active_in_its_window(self):
        self.add_mod(multiplier=2, startDate='2026-03-01T00:00:00Z', endDate='2026-03-31T23:59:59Z')
        self.drop('alice', 'Dragon claws', when='2026-02-10T12:00:00Z')
        self.drop('bob', 'Dragon claws', when='2026-03-10T12:00:00Z')
        self.assertEqual(self.client.get('/bingo').get_json()['tiles'][0]['completedMult'], {'bob': 2.0})

    def test_editing_a_modifier_does_not_rescore_old_drops(self):
        mods = self.add_mod(multiplier=2)
        self.drop('alice', 'Dragon claws')
        self.add_mod(id=mods[0]['id'], multiplier=5)
        self.assertEqual(self.client.get('/bingo').get_json()['tiles'][0]['completedMult'], {'alice': 2.0})

    def test_tile_modifier_and_roll(self):
        self.add_mod(type='tile', targets=[1], multiplier=2)   # tile index 1 = Abyssal whip
        self.drop('alice', 'Abyssal whip')
        self.assertEqual(self.client.get('/bingo').get_json()['tiles'][1]['completedMult'], {'alice': 2.0})
        bingo_api._modifier_rng = random.Random(7)
        r = self.admin('/admin/modifiers', boardId='main', action='roll_tiles', count=2, multiplier=2)
        self.assertEqual(r.status_code, 200, r.get_json())
        rolled = [m for m in r.get_json()['modifiers'] if m['label'] == 'Random tiles'][0]
        self.assertEqual(sorted(rolled['targets']), [0, 1])   # only two tiles have items
        r = self.admin('/admin/modifiers', boardId='main', action='roll_tiles', count=3, multiplier=2)
        self.assertEqual(r.status_code, 400)

    def test_delete_and_validation_and_auth(self):
        mods = self.add_mod()
        r = self.admin('/admin/modifiers', boardId='main', action='delete', id=mods[0]['id'])
        self.assertEqual(r.get_json()['modifiers'], [])
        self.assertEqual(self.admin('/admin/modifiers', boardId='main', action='delete', id='x').status_code, 404)
        self.assertEqual(self.admin('/admin/modifiers', boardId='main', modifier=mod(multiplier=0)).status_code, 400)
        self.assertEqual(self.admin('/admin/modifiers', boardId='nope', modifier=mod()).status_code, 404)
        self.assertEqual(self.admin('/admin/modifiers', boardId='main', modifier=mod(type='tile', targets=[99])
                                    ).status_code, 400)
        r = self.client.post('/admin/modifiers', json={'password': 'bad', 'boardId': 'main', 'modifier': mod()})
        self.assertEqual(r.status_code, 401)

    def test_editor_save_cannot_clobber_modifiers(self):
        self.add_mod()
        board = self.client.get('/bingo').get_json()
        board['modifiers'] = []          # stale copy from a client that loaded before the modifier existed
        board['duplicateDecay'] = [0.9]
        self.assertEqual(self.admin('/update', **board).status_code, 200)
        saved = self.client.get('/bingo').get_json()
        self.assertEqual(len(saved['modifiers']), 1)
        self.assertNotIn('duplicateDecay', saved)

    def test_modifiers_per_board(self):
        year = self.add_event()
        b = self.add_board('Monthly', event_id=year, items=['Dragon claws'])
        self.add_mod(board_id=b, multiplier=4)
        self.assertEqual(self.modifiers(), [])
        self.drop('alice', 'Dragon claws')
        self.assertEqual(self.client.get(f'/bingo?board={b}').get_json()['tiles'][0]['completedMult'], {'alice': 4.0})
        self.assertNotIn('completedMult', self.client.get('/bingo').get_json()['tiles'][0])

    def test_copy_board_drops_scoring_state(self):
        self.add_mod()
        self.admin('/admin/boards', board={'board_id': 'main', 'duplicateDecay': [0.5]})
        self.drop('alice', 'Dragon claws')
        year = self.add_event('Next', start='2027-01-01T00:00:00Z', end='2027-12-31T23:59:59Z')
        r = self.admin('/admin/boards', board={'name': 'Copy', 'event_id': year}, copyFrom='main')
        self.assertEqual(r.status_code, 200, r.get_json())
        copy = self.client.get(f"/bingo?board={r.get_json()['board']['board_id']}").get_json()
        self.assertEqual(copy['tiles'][0]['completedBy'], [])
        self.assertNotIn('completedMult', copy['tiles'][0])
        self.assertNotIn('dupMults', copy['tiles'][0])


class DuplicateDecayTests(ApiTestCase):
    def set_decay(self, decay):
        r = self.admin('/admin/boards', board={'board_id': 'main', 'duplicateDecay': decay})
        self.assertEqual(r.status_code, 200, r.get_json())

    def score(self):
        return self.client.get('/leaderboard?scope=board:main').get_json()['rows'][0]

    def test_off_by_default(self):
        self.drop('alice', 'Dragon claws')
        r = self.drop('alice', 'Dragon claws')
        self.assertFalse(r.get_json()['success'])
        self.assertEqual(self.score()['points'], 10)

    def test_duplicates_score_a_share_then_stop(self):
        self.set_decay([0.5, 0.25])
        first = self.drop('alice', 'Dragon claws').get_json()
        self.assertEqual(len(first['completedTiles']), 1)
        second = self.drop('alice', 'Dragon claws').get_json()
        self.assertTrue(second['success'])
        self.assertEqual(second['completedTiles'], [])      # a duplicate is not a new completion
        self.drop('alice', 'Dragon claws')
        fourth = self.drop('alice', 'Dragon claws').get_json()
        self.assertFalse(fourth['success'])                 # decay list exhausted
        row = self.score()
        self.assertEqual(row['points'], 10 + 5 + 2.5)
        self.assertEqual(row['tiles'], 1)                   # still one tile for counts and lines

    def test_duplicates_follow_the_modifier_in_force(self):
        self.set_decay([0.5])
        self.admin('/admin/modifiers', boardId='main', action='save', modifier=mod(multiplier=2))
        self.drop('alice', 'Dragon claws')
        self.drop('alice', 'Dragon claws')
        self.assertEqual(self.score()['points'], 20 + 10)   # 10*2 + 10*2*0.5

    def test_recap_points_match_leaderboard(self):
        self.set_decay([0.5])
        self.admin('/admin/modifiers', boardId='main', action='save', modifier=mod(multiplier=2))
        self.drop('alice', 'Dragon claws')
        self.drop('alice', 'Dragon claws')
        board = self.client.get('/bingo').get_json()
        recap = bingo_api.compute_event_recap(self.col, '2026-01-01T00:00:00Z', '2099-12-31T23:59:59Z',
                                              board_doc=board)
        self.assertEqual(recap['alice']['points'], self.score()['points'])


class DraftTests(ApiTestCase):
    def setUp(self):
        super().setUp()
        self.next_event = self.add_event('2027', start='2027-01-01T00:00:00Z', end='2027-12-31T23:59:59Z')
        self.board = self.add_board('2027 Board', event_id=self.next_event, items=['Dragon claws'], draft=True)
        self.admin_headers = {'X-Admin-Password': ADMIN}

    def ids(self, **kw):
        data = self.client.get('/events', **kw).get_json()
        return {b['meta']['board_id'] for e in data['events'] for b in e['boards']}

    def test_draft_board_hidden_from_public_visible_to_admin(self):
        self.assertNotIn(self.board, self.ids())
        self.assertIn(self.board, self.ids(headers=self.admin_headers))
        self.assertEqual(self.client.get(f'/bingo?board={self.board}').status_code, 404)
        self.assertEqual(self.client.get(f'/boards/{self.board}').status_code, 404)
        self.assertEqual(self.client.get(f'/leaderboard?scope=board:{self.board}').status_code, 404)
        self.assertEqual(self.client.get(f'/bingo?board={self.board}', headers=self.admin_headers).status_code, 200)
        wrong = {'X-Admin-Password': 'nope'}
        self.assertEqual(self.client.get(f'/bingo?board={self.board}', headers=wrong).status_code, 404)

    def test_draft_event_hides_all_its_boards(self):
        r = self.admin('/admin/boards', board={'board_id': self.board, 'draft': False})
        self.assertEqual(r.status_code, 200)
        self.assertIn(self.board, self.ids())
        self.admin('/admin/events', event={'event_id': self.next_event, 'eventName': '2027', 'draft': True,
                                           'startDate': '2027-01-01T00:00:00Z', 'endDate': '2027-12-31T23:59:59Z'})
        self.assertNotIn(self.board, self.ids())
        events = self.client.get('/events').get_json()['events']
        self.assertNotIn(self.next_event, {e['event_id'] for e in events})

    def test_draft_board_takes_no_drops_until_published(self):
        self.admin('/admin/events', event={'event_id': self.next_event, 'eventName': '2027',
                                           'startDate': '2026-01-01T00:00:00Z', 'endDate': '2027-12-31T23:59:59Z'})
        self.drop('alice', 'Dragon claws', when='2026-06-01T12:00:00Z')
        tiles = self.client.get(f'/bingo?board={self.board}', headers=self.admin_headers).get_json()['tiles']
        self.assertEqual(tiles[0]['completedBy'], [])
        self.admin('/admin/boards', board={'board_id': self.board, 'draft': False})
        self.drop('bob', 'Dragon claws', when='2026-06-02T12:00:00Z')
        tiles = self.client.get(f'/bingo?board={self.board}').get_json()['tiles']
        self.assertEqual(tiles[0]['completedBy'], ['bob'])

    def test_admin_can_edit_draft_board_tiles(self):
        doc = small_board(['Abyssal whip'])
        doc['boardId'] = self.board
        self.assertEqual(self.admin('/update', **doc).status_code, 200)
        tiles = self.client.get(f'/bingo?board={self.board}', headers=self.admin_headers).get_json()['tiles']
        self.assertEqual(tiles[0]['items'], ['Abyssal whip'])
        self.assertTrue(self.client.get(f'/bingo?board={self.board}', headers=self.admin_headers).get_json()['draft'])

    def test_main_board_cannot_be_a_draft(self):
        r = self.admin('/admin/boards', board={'board_id': 'main', 'draft': True})
        self.assertEqual(r.status_code, 400)

    def test_draft_survives_editor_save(self):
        doc = small_board(['Abyssal whip'])
        doc['boardId'] = self.board
        doc['draft'] = False   # stale/hostile client payload must not publish the board
        self.admin('/update', **doc)
        self.assertNotIn(self.board, self.ids())


if __name__ == '__main__':
    unittest.main()
