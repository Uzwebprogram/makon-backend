import unittest

from pipeline.collector import parse_page

PAGE = """
<div class="tgme_widget_message js-widget_message" data-post="Arenda_Tashkent/1201" data-view="x">
<a class="tgme_widget_message_photo_wrap 1" href="#" style="width:800px;background-image:url('https://cdn4.telesco.pe/file/a.jpg')"></a>
<div class="tgme_widget_message_text js-message_text" dir="auto">Сдаётся 2-комн.<br/>Цена: 550$ &amp; торг</div>
<time datetime="2026-12-08T10:00:00+00:00" class="time">10:00</time></div>
<div class="tgme_widget_message js-widget_message" data-post="Arenda_Tashkent/1202"><time datetime="2026-12-08T11:00:00+00:00"></time></div>
"""


class CollectorTest(unittest.TestCase):
    def test_parse_page(self):
        posts = parse_page(PAGE)
        self.assertEqual(len(posts), 1)  # photo-only post is dropped
        p = posts[0]
        self.assertEqual((p["channel"], p["message_id"]), ("@arenda_tashkent", 1201))
        self.assertEqual(p["text"], "Сдаётся 2-комн.\nЦена: 550$ & торг")
        self.assertEqual(p["photos"], ["https://cdn4.telesco.pe/file/a.jpg"])
        self.assertEqual(p["posted_at"], "2026-12-08T10:00:00+00:00")


if __name__ == "__main__":
    unittest.main()
