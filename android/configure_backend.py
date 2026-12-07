"""Generate the Android WebView host allowlist from the bundled JS configuration."""
from pathlib import Path
import re
import sys


def configured_host(source):
    declarations = re.findall(
        r"""^[ \t]*export\s+const\s+SUPABASE_URL\s*=\s*(["'])([^"'\r\n]*)\1[ \t]*;[ \t]*(?://[^\n]*)?$""",
        source, re.MULTILINE,
    )
    if len(declarations) != 1:
        raise ValueError("account-config.js must export a single SUPABASE_URL string literal")
    url = declarations[0][1]
    if not url:
        return ""
    project = re.fullmatch(r"https://([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.supabase\.co)/?", url)
    if not project:
        raise ValueError("SUPABASE_URL must be empty or a single HTTPS project origin under supabase.co")
    return project.group(1)


if __name__ == "__main__":
    config, target = map(Path, sys.argv[1:])
    try:
        host = configured_host(config.read_text(encoding="utf-8"))
    except ValueError as error:
        raise SystemExit(str(error))
    sources = f" https://{host} wss://{host}" if host else ""
    target.write_text(
        'package ru.kopeyka.finance;\n\nfinal class AccountBackend {\n'
        f'    static final String HOST = "{host}";\n'
        f'    static final String CONNECTION_SOURCES = "{sources}";\n'
        '}\n',
        encoding="utf-8",
    )
