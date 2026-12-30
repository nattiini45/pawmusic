"""Resolve a published Windows asset without a login. Never construct a download on trust."""

import json
from pathlib import Path
import re
import urllib.error
import urllib.request

from pins import ROOT, digest

REPO = "nattiini45/pawmusic"
TAG = "studio-win64-1"
API = f"https://api.github.com/repos/{REPO}"
NOTICES = {
    "banks": ("CC0.txt",),
    "acoustic": ("CC0.txt",),
    "sources": ("CC0.txt", "CC-BY-4.0.txt"),
    "instruments": ("CC0.txt", "DPF.txt", "Airwindows.txt", "GCC-exception-3.1.txt", "GPL-3.txt", "mingw-w64.txt", "winpthreads.txt"),
}
METADATA_LIMIT = 2 * 1024 * 1024


def notice_files(group):
    """Use a separate directory for each pack to keep updates and rollbacks independent."""
    files = NOTICES["instruments" if group.startswith("sound-") else group]
    home = ROOT / "licences/studio"
    prefix = f"Notices/{group}/"
    return {prefix + name: home / name for name in ("NOTICE.md", *files)} | {prefix + "LICENSE": ROOT / "LICENSE"}


def notice_pins(group):
    return {name: digest(path) for name, path in notice_files(group).items()}


def checked_spec(name, spec, *, own):
    if (not isinstance(spec, dict) or type(spec.get("bytes")) is not int or not 0 < spec["bytes"] < 2**31
            or not isinstance(spec.get("sha256"), str) or not re.fullmatch("[a-f0-9]{64}", spec["sha256"])
            or not isinstance(spec.get("file"), str) or not re.fullmatch(r"[a-zA-Z0-9][-a-zA-Z0-9_.]+\.(?:zip|exe)", spec["file"])):
        raise ValueError(f"Bad archive pin for {name}")
    if own:
        if set(spec) != {"file", "bytes", "sha256", "tag"} or not re.fullmatch(r"studio-win64-[1-9][0-9]*", str(spec.get("tag"))):
            raise ValueError(f"Expected published release metadata for {name}")
        if spec["file"] != f'pawmusic-{name}-{spec["tag"]}.zip':
            raise ValueError(f"Wrong release filename for {name}")
    elif set(spec) != {"file", "bytes", "sha256", "url"} or not isinstance(spec["url"], str) or not spec["url"].startswith("https://"):
        raise ValueError(f"Expected an upstream HTTPS URL for {name}")


def release_checksums(archives):
    """The five local assets and any subsequent sound builds. Do not republish vendor archives."""
    rows = []
    for key, spec in archives.items():
        if "tag" in spec:
            checked_spec(key, spec, own=True)
            rows.append((spec["file"], spec["sha256"]))
    if not rows or len({name.casefold() for name, _ in rows}) != len(rows):
        raise ValueError("Missing or duplicate release asset")
    return "".join(f"{digest}  {name}\n" for name, digest in sorted(rows)).encode("ascii")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("Unexpected repository redirect. Check the source checkout.")


def _metadata(path):
    request = urllib.request.Request(API + path, headers={"Accept": "application/vnd.github+json",
                                                           "User-Agent": "pawmusic-studio"})
    try:
        with urllib.request.build_opener(_NoRedirect).open(request, timeout=30) as response:
            raw = response.read(METADATA_LIMIT + 1)
    except urllib.error.URLError as error:
        raise ValueError("No matching public Studio release is available anonymously. "
                         "Use a verified cache with --offline or try again after publication.") from error
    if len(raw) > METADATA_LIMIT:
        raise ValueError("Release metadata too large")
    result = json.loads(raw)
    if not isinstance(result, dict):
        raise ValueError("Bad release metadata")
    return result


def published_urls(requested):
    """Fail closed on stale tags, redirects, draft releases or ambiguous and mismatched assets."""
    if not requested:
        return {}
    for key, spec in requested.items():
        checked_spec(key, spec, own=True)
    repo = _metadata("")
    if repo.get("full_name") != REPO or repo.get("private") is not False or repo.get("visibility") != "public":
        raise ValueError("The exact public pawmusic repository is required")
    releases = {}
    urls = {}
    for key, spec in requested.items():
        tag, name = spec["tag"], spec["file"]
        if tag not in releases:
            release = _metadata("/releases/tags/" + tag)
            if (release.get("tag_name") != tag or release.get("draft") is not False or release.get("prerelease") is not False
                    or not release.get("published_at") or not isinstance(release.get("assets"), list)):
                raise ValueError(f"No published release for {tag}")
            releases[tag] = release
        assets = [item for item in releases[tag]["assets"] if isinstance(item, dict) and item.get("name") == name]
        if len(assets) != 1:
            raise ValueError(f"Expected exactly one published {name}")
        asset = assets[0]
        if (asset.get("state") != "uploaded" or asset.get("size") != spec["bytes"]
                or asset.get("digest") != "sha256:" + spec["sha256"]
                or asset.get("browser_download_url") != f"https://github.com/{REPO}/releases/download/{tag}/{name}"):
            raise ValueError(f"The published asset does not match the reviewed pin for {name}")
        urls[key] = asset["browser_download_url"]
    return urls
