"""Google Drive links in the Documents tab.

The address is rendered as a link in a shared project, so the rule that
matters is the one that would fail open: only https links on Google's own
Drive/Docs hosts are accepted.
"""
import pytest
from fastapi import HTTPException

from app.studio.documents import DRIVE_FILE, DRIVE_FOLDER, resolve_drive_link


@pytest.mark.parametrize(
    "url, kind",
    [
        ("https://docs.google.com/document/d/1abc/edit?usp=sharing", "application/vnd.google-apps.document"),
        ("https://docs.google.com/spreadsheets/d/1abc/edit#gid=0", "application/vnd.google-apps.spreadsheet"),
        ("https://docs.google.com/a/example.org/presentation/d/1abc/edit", "application/vnd.google-apps.presentation"),
        ("https://drive.google.com/file/d/1abc/view", DRIVE_FILE),
        ("https://drive.google.com/open?id=1abc", DRIVE_FILE),
        ("https://drive.google.com/drive/folders/1abc", DRIVE_FOLDER),
        ("https://drive.google.com/drive/u/0/folders/1abc", DRIVE_FOLDER),
        ("  HTTPS://Docs.Google.com/document/d/1abc  ", "application/vnd.google-apps.document"),
    ],
)
def test_drive_links_are_accepted_and_typed(url, kind):
    stored, found = resolve_drive_link(url)
    assert found == kind
    assert stored.startswith("https://") and "google.com/" in stored


@pytest.mark.parametrize(
    "url",
    [
        "http://docs.google.com/document/d/1abc",
        "https://docs.google.com.example.org/document/d/1abc",
        "https://example.org/?next=https://docs.google.com/document/d/1abc",
        "javascript:alert(1)//docs.google.com/document",
        "https://user:pw@docs.google.com/document/d/1abc",
        "https://docs.google.com:8443/document/d/1abc",
        "https://docs.google.com/",
        "https://drive.google.com/",
        "https://docs.google.com/a/example.org",
        "not a url",
    ],
)
def test_anything_else_is_refused(url):
    with pytest.raises(HTTPException) as caught:
        resolve_drive_link(url)
    assert caught.value.status_code == 422
