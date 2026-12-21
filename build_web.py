"""Build ES2017 (chrome58+) minified web bundles and mirror them to Capacitor www/."""
import gzip
import pathlib
import re
import shutil
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent
WWW = ROOT / "www"
ES2020_TOKEN_RE = re.compile(r"\?\.(?!\d)|\?\?")


def run_esbuild(args: list[str]) -> None:
    cmd = ["npx", "--yes", "esbuild", *args]
    res = subprocess.run(cmd, cwd=str(ROOT), capture_output=True, text=True, shell=True)
    if res.returncode != 0:
        raise RuntimeError(f"esbuild failed ({' '.join(args)}):\n{res.stderr}\n{res.stdout}")


def check_no_modern_operators(path: pathlib.Path) -> None:
    node_check = r"""
const fs = require('fs');
const code = fs.readFileSync(process.argv[1], 'utf8');
new Function(code);
let i = 0, n = code.length, quote = null, hits = [];
while (i < n) {
    const ch = code[i];
    if (quote) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === quote) quote = null;
        i++; continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i++; continue; }
    if (ch === '?' && (code[i+1] === '?' || (code[i+1] === '.' && !/[0-9]/.test(code[i+2] || '')))) {
        hits.push(code.slice(Math.max(0, i-20), i+25));
    }
    i++;
}
if (hits.length) {
    console.error('Remaining ES2020 operators:', hits.slice(0, 5));
    process.exit(2);
}
"""
    res = subprocess.run(
        ["node", "-e", node_check, str(path)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        raise RuntimeError(f"Compatibility check failed for {path.name}:\n{res.stderr}\n{res.stdout}")


def check_inline_html_handlers() -> None:
    inline_re = re.compile(r'''on[a-z]+\s*=\s*(?:"[^"]*(?:\?\.|\?\?)[^"]*"|'[^']*(?:\?\.|\?\?)[^']*')''', re.I)
    for fn in ("index.html", "app.js", "admin-tools.js"):
        txt = (ROOT / fn).read_text(encoding="utf-8")
        hits = inline_re.findall(txt)
        if hits:
            raise RuntimeError(f"Inline HTML handler in {fn} uses ?. or ?? ({hits[0][:80]})")


def report_sizes(raw_path: pathlib.Path, min_path: pathlib.Path) -> None:
    raw_bytes = raw_path.read_bytes()
    min_bytes = min_path.read_bytes()
    gz_bytes = gzip.compress(min_bytes, compresslevel=6)
    print(
        f"  {raw_path.name:16s}: raw={len(raw_bytes):>9,d} B -> "
        f"{min_path.name}={len(min_bytes):>9,d} B (gzip={len(gz_bytes):>8,d} B)"
    )


def main() -> int:
    print("Building ES2017 (chrome58+) minified assets...")
    # Keep full top-level identifier names in app.js (non-IIFE global scope) so CDN libs never collide with 1-letter minified globals
    run_esbuild(["app.js", "--target=chrome58", "--minify-whitespace", "--minify-syntax", "--legal-comments=none", "--outfile=app.min.js"])
    run_esbuild(["admin-tools.js", "--target=chrome58", "--minify", "--legal-comments=none", "--outfile=admin-tools.min.js"])
    run_esbuild(["style.css", "--minify", "--legal-comments=none", "--outfile=style.min.css"])

    check_no_modern_operators(ROOT / "app.min.js")
    check_no_modern_operators(ROOT / "admin-tools.min.js")
    check_inline_html_handlers()

    report_sizes(ROOT / "app.js", ROOT / "app.min.js")
    report_sizes(ROOT / "admin-tools.js", ROOT / "admin-tools.min.js")
    report_sizes(ROOT / "style.css", ROOT / "style.min.css")

    if WWW.exists():
        sync_files = [
            "index.html",
            "app.js",
            "app.min.js",
            "admin-tools.js",
            "admin-tools.min.js",
            "style.css",
            "style.min.css",
        ]
        for fn in sync_files:
            src = ROOT / fn
            if src.exists():
                shutil.copy2(src, WWW / fn)
        print(f"Synced {len(sync_files)} files into www/")
    return 0


if __name__ == "__main__":
    sys.exit(main())
