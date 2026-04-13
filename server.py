#!/usr/bin/env python3
"""Local Typst playground. Live SVG preview + file management."""
import http.server
import socketserver
import subprocess
import json
import sys
import tempfile
import urllib.parse
from pathlib import Path

PORT = 8765
HERE = Path(__file__).parent
INDEX = HERE / "index.html"
ROOT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd().resolve()
IGNORE_DIRS = {".git", "node_modules", ".venv", "__pycache__", "target"}
ASSET_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".pdf", ".bib", ".yaml", ".yml", ".json", ".csv", ".toml"}


def safe_path(rel: str) -> Path:
    """Resolve rel against ROOT, rejecting traversal."""
    p = (ROOT / rel).resolve()
    if ROOT not in p.parents and p != ROOT:
        raise ValueError("outside root")
    return p


def _ok_path(p: Path) -> bool:
    return not any(part in IGNORE_DIRS or part.startswith(".") for part in p.relative_to(ROOT).parts[:-1])


def list_files():
    typ, assets = [], []
    for p in sorted(ROOT.rglob("*")):
        if not p.is_file() or not _ok_path(p):
            continue
        rel = str(p.relative_to(ROOT))
        if p.suffix == ".typ":
            typ.append(rel)
        elif p.suffix.lower() in ASSET_EXTS:
            assets.append(rel)
    return typ, assets


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _bytes(self, data: bytes, ctype: str, status=200, filename: str | None = None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(url.query)
        if url.path in ("/", "/index.html"):
            self._bytes(INDEX.read_bytes(), "text/html; charset=utf-8")
        elif url.path == "/files":
            typ, assets = list_files()
            self._json({"root": str(ROOT), "files": typ, "assets": assets})
        elif url.path == "/file":
            try:
                p = safe_path(qs.get("path", [""])[0])
                self._json({"ok": True, "source": p.read_text("utf-8")})
            except (ValueError, FileNotFoundError) as e:
                self._json({"ok": False, "error": str(e)}, 400)
        elif url.path == "/asset":
            try:
                p = safe_path(qs.get("path", [""])[0])
                import mimetypes
                ctype, _ = mimetypes.guess_type(str(p))
                self._bytes(p.read_bytes(), ctype or "application/octet-stream")
            except Exception:
                self.send_error(404)
        else:
            self.send_error(404)

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        if url.path == "/compile":
            self._compile(raw, fmt="svg")
        elif url.path == "/pdf":
            self._compile(raw, fmt="pdf")
        elif url.path == "/upload":
            # multipart/form-data: fields `path` (relative dest) and `data` (file bytes)
            try:
                import cgi, io
                env = {"REQUEST_METHOD": "POST", "CONTENT_TYPE": self.headers.get("Content-Type", "")}
                fs = cgi.FieldStorage(fp=io.BytesIO(raw), headers=self.headers, environ=env, keep_blank_values=True)
                dest_rel = fs.getvalue("path")
                file_item = fs["data"]
                target = safe_path(dest_rel)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(file_item.file.read())
                self._json({"ok": True, "path": dest_rel})
            except Exception as e:
                self._json({"ok": False, "error": str(e)}, 400)
        elif url.path == "/new":
            try:
                data = json.loads(raw)
                p = safe_path(data["path"])
                if p.exists():
                    return self._json({"ok": False, "error": "file exists"}, 400)
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(data.get("source", ""), "utf-8")
                self._json({"ok": True})
            except Exception as e:
                self._json({"ok": False, "error": str(e)}, 400)
        elif url.path == "/save":
            try:
                data = json.loads(raw)
                p = safe_path(data["path"])
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(data["source"], "utf-8")
                self._json({"ok": True})
            except Exception as e:
                self._json({"ok": False, "error": str(e)}, 400)
        else:
            self.send_error(404)

    def _compile(self, raw: bytes, fmt: str):
        try:
            data = json.loads(raw)
            path = data["path"]
            source = data["source"]
            target = safe_path(path)
        except Exception as e:
            return self._json({"ok": False, "error": str(e)}, 400)

        # Playground semantics: persist the live buffer so #import / #include work against disk.
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(source, "utf-8")

        if fmt == "pdf":
            proc = subprocess.run(
                ["typst", "compile", "--root", str(ROOT), "--format", "pdf", str(target), "-"],
                capture_output=True, timeout=30,
            )
            if proc.returncode != 0:
                return self._json({"ok": False, "error": proc.stderr.decode("utf-8", "replace")})
            return self._bytes(proc.stdout, "application/pdf", filename=target.stem + ".pdf")

        with tempfile.TemporaryDirectory() as td:
            tmpl = Path(td) / "page-{0p}.svg"
            proc = subprocess.run(
                ["typst", "compile", "--root", str(ROOT), "--format", "svg", str(target), str(tmpl)],
                capture_output=True, timeout=30,
            )
            if proc.returncode != 0:
                return self._json({"ok": False, "error": proc.stderr.decode("utf-8", "replace")})
            pages = [p.read_text("utf-8") for p in sorted(Path(td).glob("page-*.svg"))]
        self._json({"ok": True, "pages": pages})


class ReuseTCP(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    print(f"Typst playground on http://127.0.0.1:{PORT}  (root: {ROOT})")
    with ReuseTCP(("127.0.0.1", PORT), Handler) as srv:
        srv.serve_forever()
