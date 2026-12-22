"""The API of the closed stand with a PAD stub that always answers LIVE (HYB-06).

There is no approved PAD model before HYB-07, and without PAD the server refuses the probe
before it is sent. The stub lets the stand measure the path of a probe through the network. It
says nothing about presentation attacks, is not part of the image and is mounted by
infra/docker/compose.stand.yml only.
"""

from app.face_pad import LIVE, PadResult, get_pad_engine
from app.main import app


class AlwaysLive:
    version = "stub-always-live"

    def assess(self, image: bytes) -> PadResult:
        return PadResult(LIVE)


app.dependency_overrides[get_pad_engine] = AlwaysLive
