"""Board save and read tests."""
import unittest

from test_multiboard_api import ADMIN, ApiTestCase, bingo_api, small_board


class BoardSecretTests(ApiTestCase):
    def test_saving_a_board_does_not_store_or_return_the_password(self):
        board = self.client.get('/bingo').get_json()
        r = self.client.post('/update', json={**board, 'password': ADMIN, 'adminPassword': ADMIN, 'boardId': 'main'})
        self.assertEqual(r.status_code, 200)
        stored = self.col['bingo'].find_one({'type': 'current_board'})
        self.assertNotIn('password', stored)
        self.assertNotIn('adminPassword', stored)
        for url in ('/bingo', '/boards/main', '/events'):
            self.assertNotIn(ADMIN, self.client.get(url).get_data(as_text=True), url)

    def test_passwords_already_stored_are_hidden_and_deleted(self):
        self.col['bingo'].update_one({'type': 'current_board'}, {'$set': {'password': 'leaked'}})
        self.col['bingo'].insert_one({**small_board(['Coal']), 'type': 'board', 'board_id': 'extra',
                                      'name': 'Extra', 'password': 'leaked'})
        self.col['archive'].insert_one({'board': {'password': 'leaked', 'tiles': []},
                                        'boards': [{'board_id': 'main', 'board': {'password': 'leaked'}}]})
        # reads hide it even before the cleanup has run
        for url in ('/bingo', '/bingo?board=extra', '/boards/extra', '/events'):
            self.assertNotIn('leaked', self.client.get(url).get_data(as_text=True), url)

        bingo_api._scrubbed_tenant_subdomains.clear()  # as after a restart
        bingo_api.get_tenant_collections(bingo_api.DEFAULT_TENANT_ID)
        for doc in list(self.col['bingo'].find({})) + list(self.col['archive'].find({})):
            self.assertNotIn('leaked', str(doc))
        self.assertEqual(self.col['archive'].find_one({})['boards'][0]['board_id'], 'main')


if __name__ == '__main__':
    unittest.main()
