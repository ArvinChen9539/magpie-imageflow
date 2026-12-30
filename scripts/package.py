import hashlib
import json
import re
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]


def build():
    manifest = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    name, version = manifest["name"], manifest["version"]
    if name != "magpie-imageflow" or not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
        raise ValueError("Expected magpie-imageflow with a stable X.Y.Z version")
    entries = ["package.json", *manifest["files"]]
    plugin = manifest["magpie"]
    for required in (plugin["hooks"], plugin["page"]["file"], plugin["page"]["icon"],
                     "page/i18n.js", "page/app.js", "page/style.css", "lib/resize.py"):
        if required.removeprefix("./") not in entries:
            raise ValueError(f"Missing plugin file: {required}")
    if len(set(entries)) != len(entries):
        raise ValueError("Duplicate package entries")
    for entry in entries:
        path = ROOT / entry
        if not re.fullmatch(r"package\.json|visionflow\.hooks\.mjs|lib/([a-z]+\.mjs|resize\.py)|page/(i18n\.js|app\.js|icon\.svg|index\.html|style\.css)", entry):
            raise ValueError(f"Not a runtime file: {entry}")
        if not path.is_file() or path.resolve() != path:
            raise ValueError(f"Not a regular project file: {entry}")

    archive = ROOT / "dist" / f"{name}-{version}.zip"
    archive.parent.mkdir(exist_ok=True)
    with ZipFile(archive, "w") as bundle:
        for entry in entries:
            info = ZipInfo(f"{name}/{entry}")
            info.external_attr = 0o100644 << 16
            bundle.writestr(info, (ROOT / entry).read_bytes(), compress_type=ZIP_DEFLATED)
    with ZipFile(archive) as bundle:
        if bundle.testzip() is not None:
            raise ValueError("Archive verification failed")
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    archive.with_suffix(".zip.sha256").write_text(f"{digest}  {archive.name}\n", encoding="ascii", newline="\n")
    print(f"{archive.name}: {len(entries)} files, SHA-256 {digest}")


if __name__ == "__main__":
    build()
