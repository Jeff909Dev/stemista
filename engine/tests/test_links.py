"""YouTube links in pasted text."""
import json

from stemista_engine import launch
from stemista_engine.links import Link, dedupe_videos, parse, parse_one

ID = "dQw4w9WgXcQ"


def test_every_kind_of_video_link():
    forms = [
        f"https://www.youtube.com/watch?v={ID}",
        f"http://youtube.com/watch?v={ID}&t=42s",
        f"https://m.youtube.com/watch?feature=share&v={ID}",
        f"https://music.youtube.com/watch?v={ID}&si=abc",
        f"https://youtu.be/{ID}?si=xyz",
        f"https://www.youtube.com/shorts/{ID}",
        f"https://www.youtube.com/live/{ID}",
        f"https://www.youtube.com/embed/{ID}",
        f"youtube.com/watch?v={ID}",
        f"<https://youtu.be/{ID}>",
    ]
    for form in forms:
        assert parse_one(form) == Link("video", ID), form


def test_a_watch_link_inside_a_playlist_is_the_video():
    assert parse_one(f"https://www.youtube.com/watch?v={ID}&list=PLabcdefghij1234") == Link("video", ID)


def test_playlists():
    assert parse_one("https://www.youtube.com/playlist?list=PLabcdefghij1234") == Link("playlist", "PLabcdefghij1234")
    assert parse_one("https://music.youtube.com/playlist?list=OLAK5uy_abcdefghijk") == \
        Link("playlist", "OLAK5uy_abcdefghijk")
    assert Link("playlist", "PLabcdefghij1234").url == "https://www.youtube.com/playlist?list=PLabcdefghij1234"


def test_not_links():
    for junk in ["", "hello", "https://vimeo.com/123456", f"https://youtu.be/{ID[:10]}",
                 "https://www.youtube.com/watch?v=", "https://www.youtube.com/@channel",
                 "https://notyoutube.com/watch?v=" + ID]:
        assert parse_one(junk) is None, junk


def test_text_with_spaces_newlines_commas_and_repeats():
    other = "abcdefghijk"
    text = f"  https://youtu.be/{ID}\nhttps://www.youtube.com/watch?v={other},https://youtu.be/{ID}\tjunk\n" \
           f"https://www.youtube.com/shorts/{other}  https://www.youtube.com/playlist?list=PLabcdefghij1234"
    assert parse(text) == [Link("video", ID), Link("video", other), Link("playlist", "PLabcdefghij1234")]


def test_a_playlist_and_a_link_to_one_of_its_videos_make_one_job():
    items = [(f"https://www.youtube.com/watch?v={ID}", None), (f"https://youtu.be/{ID}", "A title"),
             ("https://www.youtube.com/watch?v=abcdefghijk", "Other")]
    assert dedupe_videos(items) == [(f"https://www.youtube.com/watch?v={ID}", None),
                                    ("https://www.youtube.com/watch?v=abcdefghijk", "Other")]


def test_engine_json(tmp_path):
    spec = launch.write_engine_json(tmp_path / "engine.json", python="/abs/python")
    assert json.loads((tmp_path / "engine.json").read_text(encoding="utf-8")) == spec == {
        "python": "/abs/python", "args": ["-m", "stemista_engine"], "module": "stemista_engine", "port": 9882}
