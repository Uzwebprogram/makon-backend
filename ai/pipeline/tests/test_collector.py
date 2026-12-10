import unittest

from pipeline.collector import parse_page

PAGE = """
<div class="tgme_widget_message js-widget_message" data-post="Arenda_Tashkent/1201" data-view="x">
<a class="tgme_widget_message_photo_wrap 1" href="#" style="width:800px;background-image:url('https://cdn4.telesco.pe/file/a.jpg')"></a>
<div class="tgme_widget_message_text js-message_text" dir="auto">Сдаётся 2-комн.<br/>Цена: 550$ &amp; торг</div>
<time datetime="2026-12-08T10:00:00+00:00" class="time">10:00</time></div>
<div class="tgme_widget_message js-widget_message" data-post="Arenda_Tashkent/1202"><time datetime="2026-12-08T11:00:00+00:00"></time></div>
"""

ALBUM = """
<div class="tgme_widget_message js-widget_message" data-post="Arenda/100"><a class="tgme_widget_message_photo_wrap grouped_media_wrap" style="left:0;background-image:url('https://cdn4.telesco.pe/file/p1.jpg')"></a>
<a class="tgme_widget_message_photo_wrap grouped_media_wrap" style="background-image:url('https://cdn4.telesco.pe/file/p2.jpg')"></a></div>
<div class="tgme_widget_message js-widget_message" data-post="Arenda/107"><div class="tgme_widget_message_text js-message_text">3/1/3 550 уе</div><time datetime="2026-12-10T04:57:33+00:00"></time></div>
<div class="tgme_widget_message js-widget_message" data-post="Arenda/108"><i class="tgme_widget_message_video_thumb" style="background-image:url('https://cdn4.telesco.pe/file/v.jpg')"></i>
<div class="tgme_widget_message_text js-message_text">2Xona 4/9 500$</div><time datetime="2026-12-10T05:00:00+00:00"></time></div>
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

    def test_album_photos_go_to_the_next_text_post(self):
        a, b = parse_page(ALBUM)
        self.assertEqual(a["photos"], ["https://cdn4.telesco.pe/file/p1.jpg", "https://cdn4.telesco.pe/file/p2.jpg"])
        self.assertEqual(b["photos"], ["https://cdn4.telesco.pe/file/v.jpg"])  # video cover


if __name__ == "__main__":
    unittest.main()
