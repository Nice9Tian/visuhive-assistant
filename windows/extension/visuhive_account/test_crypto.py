import json
import os
import unittest

import vh_crypto as crypto

KEY = os.urandom(32)


class CryptoTests(unittest.TestCase):
    def seal(self, payload, **kw):
        args = {"data_key": KEY, "key_id": "dk_1", "account_id": "acc_a", "item_key": "table", **kw}
        return crypto.seal(payload, **args)

    def unseal(self, data, **kw):
        args = {"data_key": KEY, "key_id": "dk_1", "account_id": "acc_a", "item_key": "table", **kw}
        return crypto.unseal(data, **args)

    def test_round_trip_keeps_content_and_hides_it(self):
        payload = {"cols": ["时间", "项目"], "rows": [["2026-11-21", "秘密的计划"]]}
        data = self.seal(payload)
        self.assertEqual(self.unseal(data), payload)
        self.assertNotIn("秘密", data)
        env = json.loads(data)
        self.assertEqual((env["v"], env["alg"], env["kid"], env["z"]), (1, "A256GCM", "dk_1", 1))

    def test_same_content_encrypts_differently_each_time(self):
        self.assertNotEqual(self.seal({"a": 1}), self.seal({"a": 1}))

    def test_bound_to_account_and_item(self):
        data = self.seal({"a": 1})
        with self.assertRaises(crypto.Corrupt):
            self.unseal(data, account_id="acc_b")
        with self.assertRaises(crypto.Corrupt):
            self.unseal(data, item_key="plan")
        with self.assertRaises(crypto.Corrupt):
            self.unseal(data, data_key=os.urandom(32))

    def test_other_key_id_is_reported_as_mismatch(self):
        with self.assertRaises(crypto.KeyMismatch):
            self.unseal(self.seal({"a": 1}), key_id="dk_2")

    def test_garbage_is_corrupt(self):
        for bad in ("", "not json", "[]", '{"v":2}', '{"v":1,"alg":"A256GCM","kid":"dk_1","iv":"AA","ct":"AA"}'):
            with self.assertRaises(crypto.Corrupt):
                self.unseal(bad)

    def test_digest_ignores_key_order(self):
        self.assertEqual(crypto.digest({"a": 1, "b": [1, 2]}), crypto.digest({"b": [1, 2], "a": 1}))
        self.assertNotEqual(crypto.digest({"a": 1}), crypto.digest({"a": 2}))


if __name__ == "__main__":
    unittest.main()
