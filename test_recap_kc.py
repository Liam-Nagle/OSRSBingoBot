"""Recap KC totals include the bosses only the plugin counts."""
import unittest
from datetime import datetime

from test_multiboard_api import ApiTestCase, bingo_api


class RecapKcTests(ApiTestCase):
    def test_plugin_only_bosses_count_towards_top_grinder(self):
        start, end = '2026-01-01T00:00:00Z', '2099-12-31T23:59:59Z'
        for player, kc in (('alice', 100), ('bob', 90)):
            self.col['gained_cache'].insert_one({'player': player, 'event_start': start,
                                                 'bosses': {'Zulrah': {'gained': kc}}})
        counts = [{'name': 'Tormented Demon', 'kc': 0}]
        self.col['plugin_kc_history'].insert_one({'player': 'bob', 'timestamp': datetime(2026, 1, 2), 'counts': counts})
        self.col['plugin_kc'].insert_one({'player': 'bob', 'counts': [{'name': 'Tormented Demon', 'kc': 25}]})

        recap = bingo_api.compute_event_recap(self.col, start, end)

        self.assertEqual(recap['bob']['kc_gained'], 115)
        self.assertIn('top_grinder', recap['bob']['badges'])
        self.assertNotIn('top_grinder', recap['alice']['badges'])


if __name__ == '__main__':
    unittest.main()
