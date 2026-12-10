import os
import unittest
from unittest import mock

from pipeline import ai_extract
from pipeline.extract import Extracted, Skipped, extract

D = [
    {"id": 2, "name_ru": "Чиланзар", "aliases": ["chilonzor", "чиланзар"]},
    {"id": 11, "name_ru": "Юнусабад", "aliases": ["yunusobod", "юнусабад"]},
]
ANSWER = {"is_rental": True, "rooms": 2, "price": 6_350_000, "currency": "UZS", "area": 55, "floor": 3, "floors": 9,
          "district_id": 11, "owner_kind": "realtor", "commission_pct": None, "landmark": "Minor"}


class AiExtractTest(unittest.TestCase):
    def setUp(self):
        ai_extract._disabled_reason = None
        self.env = mock.patch.dict(os.environ, {"ANTHROPIC_API_KEY": "test", "AI_EXTRACT": "on"})
        self.env.start()

    def tearDown(self):
        self.env.stop()

    def test_off_without_key(self):
        with mock.patch.dict(os.environ, {"ANTHROPIC_API_KEY": ""}), mock.patch.object(ai_extract, "ask_claude") as ask:
            r = ai_extract.improve(Skipped("no_price"), "text", D)
            self.assertEqual(r.reason, "no_price")
            ask.assert_not_called()

    def test_rescues_post_rules_could_not_read(self):
        text = "Yunusobodda kvartira ijaraga, 2 ta xona, oyiga olti yarim mln atrofida. Tel 90 123 45 67"
        rule = extract(text, D)
        self.assertIsInstance(rule, Skipped)
        with mock.patch.object(ai_extract, "ask_claude", return_value=ANSWER):
            x = ai_extract.improve(rule, text, D)
        self.assertIsInstance(x, Extracted)
        self.assertEqual((x.rooms, x.price_usd, x.area, x.floor, x.floors, x.district_id), (2, 500, 55.0, 3, 9, 11))
        self.assertEqual((x.owner_kind, x.commission_pct, x.phone), ("realtor", 50, "+998901234567"))
        self.assertIn("ai_v1", x.signals)
        self.assertNotIn("123 45 67", x.description)

    def test_only_rescue_reasons_call_claude(self):
        with mock.patch.object(ai_extract, "ask_claude") as ask:
            self.assertEqual(ai_extract.improve(Skipped("sale_not_in_mvp"), "x", D).reason, "sale_not_in_mvp")
            self.assertEqual(ai_extract.improve(Skipped("not_a_rental"), "x", D).reason, "not_a_rental")
            ask.assert_not_called()

    def test_parsed_post_with_district_is_left_alone(self):
        rule = extract("#ijara Yunusobod 2 xonali, 62 m², 5/9 qavat. 550$. Tel: +998 90 123 45 12", D)
        with mock.patch.object(ai_extract, "ask_claude") as ask:
            self.assertIs(ai_extract.improve(rule, "", D), rule)
            ask.assert_not_called()

    def test_fills_missing_district_only(self):
        rule = extract("#ijara Minor metro yonida 2 xonali, 5/9 qavat. 550$", D)
        self.assertIsNone(rule.district_id)
        with mock.patch.object(ai_extract, "ask_claude", return_value={**ANSWER, "rooms": 5, "price": 9}):
            x = ai_extract.improve(rule, "", D)
        self.assertEqual((x.district_id, x.rooms, x.price_usd, x.area), (11, 2, 550, 55.0))

    def test_bad_answers_are_rejected(self):
        self.assertEqual(ai_extract.to_extracted({**ANSWER, "is_rental": False}, "t", D, None).reason, "not_a_rental")
        self.assertEqual(ai_extract.to_extracted({**ANSWER, "rooms": 0}, "t", D, None).reason, "no_rooms")
        self.assertEqual(ai_extract.to_extracted({**ANSWER, "price": None}, "t", D, None).reason, "no_price")
        self.assertEqual(ai_extract.to_extracted({**ANSWER, "price": 5, "currency": "USD"}, "t", D, None).reason, "no_price")
        x = ai_extract.to_extracted({**ANSWER, "district_id": 999, "floor": 12, "floors": 9}, "t", D, None)
        self.assertEqual((x.district_id, x.floor, x.floors), (None, None, None))

    def test_claude_failure_keeps_rule_result(self):
        with mock.patch.object(ai_extract, "ask_claude", return_value=None):
            self.assertEqual(ai_extract.improve(Skipped("no_rooms"), "x", D).reason, "no_rooms")
        with mock.patch.object(ai_extract, "ask_claude", side_effect=RuntimeError("boom")):
            self.assertEqual(ai_extract.improve(Skipped("no_rooms"), "x", D).reason, "no_rooms")

    def test_daily_limit(self):
        with mock.patch.object(ai_extract, "DAILY_LIMIT", 2):
            ai_extract._day = ""
            self.assertEqual([ai_extract._take_call() for _ in range(3)], [True, True, False])

    def test_same_post_in_other_channels_has_one_cache_key(self):
        a = ai_extract.cache_key("2 xonali  kvartira, Yunusobod. 500$  Tel: +998 90 123-45-67")
        b = ai_extract.cache_key("2 XONALI kvartira Yunusobod 500$ tel +998901112233")
        self.assertEqual(a, b)
        self.assertNotEqual(a, ai_extract.cache_key("3 xonali kvartira Yunusobod 500$"))

    def test_cached_answer_is_reused_without_a_call(self):
        with mock.patch.object(ai_extract, "_gate", return_value=(ANSWER, True)), mock.patch.object(ai_extract, "_get_client") as client:
            self.assertEqual(ai_extract.ask_claude("post", D), ANSWER)
            client.assert_not_called()

    def test_budget_reached_means_no_call(self):
        with mock.patch.object(ai_extract, "_gate", return_value=(None, False)), mock.patch.object(ai_extract, "_get_client") as client:
            self.assertIsNone(ai_extract.ask_claude("post", D))
            client.assert_not_called()


if __name__ == "__main__":
    unittest.main()
