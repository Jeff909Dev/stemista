"""Key detection on synthetic chords in known keys, the confidence rules and the override."""
import numpy as np
import pytest

from stemista_engine import key as keylib
from stemista_engine.models import Key, KeyVote
from stemista_engine.synth import SR, chords_signal

ALL = [Key(root=r, mode=m) for m in ("minor", "major") for r in range(12)]


def relative_minor(k: Key) -> Key:
    return k if k.mode == "minor" else Key(root=(k.root + 9) % 12, mode="minor")


@pytest.mark.skipif(not keylib.essentia_available(), reason="Essentia is not installed")
@pytest.mark.parametrize("k", ALL, ids=[keylib.label(k) for k in ALL])
def test_all_24_keys(k):
    x = chords_signal(k.root, k.mode, seconds=10.0)
    result = keylib.analyze({"other": x, "bass": x * 0.5}, SR)
    assert result.detected.mode == "minor"  # edmm reports major modes as minor (Essentia's docs)
    if k.mode == "minor":
        assert result.detected == k
    else:
        # A major key comes back as its relative minor (same notes, same Camelot number), or the major key is
        # the runner-up.
        assert result.detected == relative_minor(k) or result.alternative.key == k
    assert result.confidence == keylib.level(result.strength)  # both stems agree
    assert len(result.chroma) == 12 and max(result.chroma) == 1.0
    assert result.alternative is not None and result.alternative.key != result.detected


@pytest.mark.skipif(not keylib.essentia_available(), reason="Essentia is not installed")
def test_the_chain_answers_like_key_extractor():
    import essentia.standard as es
    for k in (Key(root=0, mode="minor"), Key(root=7, mode="major"), Key(root=6, mode="minor")):
        x = chords_signal(k.root, k.mode, seconds=10.0)
        mine, strength, _, _ = keylib.detect_one(x, SR)
        x44 = keylib._resample(x, SR)
        name, scale, ref_strength = es.KeyExtractor(profileType="edmm", sampleRate=keylib.KEY_SR)(x44)
        assert mine == Key(root=keylib.ESSENTIA_ROOTS[name], mode=scale)
        assert strength == pytest.approx(ref_strength, abs=0.02)


def test_chroma_starts_at_c():
    x = chords_signal(0, "minor", seconds=8.0)  # C minor: C, Eb and G strongest
    chroma = keylib.analyze({"other": x}, SR).chroma
    top = sorted(range(12), key=lambda i: -chroma[i])[:3]
    assert set(top) <= {0, 3, 7, 8, 10, 5} and 0 in top


def test_numpy_fallback_finds_the_key(monkeypatch):
    monkeypatch.setattr(keylib, "_hpcp", keylib._hpcp_numpy)
    real_winner = keylib._winner

    def numpy_winner(pcp):
        corr = keylib._correlations(pcp)[:12]
        root = int(np.argmax(corr))
        return Key(root=root, mode="minor"), float(corr[root])

    monkeypatch.setattr(keylib, "_winner", numpy_winner)
    for k in (Key(root=9, mode="minor"), Key(root=2, mode="minor"), Key(root=0, mode="major")):
        x = chords_signal(k.root, k.mode, seconds=10.0)
        assert keylib.analyze({"other": x}, SR).detected == relative_minor(k)
    assert real_winner is not numpy_winner


def test_confidence_levels():
    assert keylib.level(0.95) == "high" and keylib.level(0.85) == "high"
    assert keylib.level(0.8) == "medium" and keylib.level(0.75) == "medium"
    assert keylib.level(0.5) == "low"
    assert keylib.lower("high") == "medium" and keylib.lower("medium") == "low" and keylib.lower("low") == "low"


def test_the_confidence_rule():
    c = keylib.confidence
    assert c(0.9, 1.0, True) == "high" and c(0.9, 1.0, None) == "high"
    assert c(0.9, 0.7, True) == "medium"  # "high" needs the key to hold over 80 % of the song
    assert c(0.9, 0.4, True) == "low"  # under 50 %: one more level down
    assert c(0.8, 1.0, True) == "medium" and c(0.8, 0.4, True) == "low"
    assert c(0.9, 1.0, False) == "medium" and c(0.8, 1.0, False) == "low"  # the full mix reads another key
    assert c(0.6, 1.0, True) == "low"


def test_a_song_whose_key_moves_is_not_trusted():
    a = chords_signal(9, "minor", seconds=40.0)
    steady = keylib.analyze({"other": np.concatenate([a, a, a])}, SR)
    moving = keylib.analyze({"other": np.concatenate([a, chords_signal(2, "minor", seconds=40.0),
                                                      chords_signal(6, "minor", seconds=40.0)])}, SR)
    assert steady.confidence == keylib.level(steady.strength)
    assert moving.confidence == "low"  # three keys in thirds: the song's own holds over a third of it


def test_the_full_mix_disagreeing_lowers_one_level_and_stem_votes_do_not():
    a = chords_signal(9, "minor", seconds=10.0)
    b = chords_signal(2, "minor", seconds=10.0)  # D minor, a fifth away
    with_votes = keylib.analyze({"other": a * 3, "piano": b}, SR)
    assert any(v.key != with_votes.detected for v in with_votes.votes)
    assert with_votes.confidence == keylib.level(with_votes.strength)  # shown in KEY, not counted
    mixed = keylib.analyze({"other": a}, SR, mix=b)
    assert mixed.detected == Key(root=9, mode="minor")
    assert mixed.confidence == keylib.lower(keylib.level(mixed.strength))
    agreed = keylib.analyze({"other": a}, SR, mix=a)
    assert agreed.confidence == keylib.level(agreed.strength)


def test_drums_and_silent_stems_do_not_vote():
    a = chords_signal(4, "minor", seconds=8.0)
    noise = np.random.default_rng(0).standard_normal(len(a)).astype(np.float32) * 0.3
    result = keylib.analyze({"other": a, "drums": noise, "guitar": a * 1e-4}, SR)
    assert [v.stem for v in result.votes] == ["other"]


def test_override_changes_the_key_renders_use_and_comes_back():
    a = chords_signal(9, "minor", seconds=8.0)
    result = keylib.analyze({"other": a}, SR)
    over = keylib.with_override(result, Key(root=0, mode="major"))
    assert over.key == Key(root=0, mode="major") and over.detected == result.detected
    assert over.camelot == "8B" and over.override == Key(root=0, mode="major")
    back = keylib.with_override(over, None)
    assert back.key == result.detected and back.override is None and back.camelot == "8A"
