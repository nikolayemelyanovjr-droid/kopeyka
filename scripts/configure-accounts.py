#!/usr/bin/env python3
"""Configure the public Supabase client and its matching network policy."""
import argparse
import base64
import getpass
import json
import os
from pathlib import Path
import re
import sys
import tempfile
from html.parser import HTMLParser


ROOT = Path(__file__).resolve().parents[1]
PROJECT = re.compile(r"https://([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.supabase\.co)/?")
BASE64URL = re.compile(r"[A-Za-z0-9_-]+")


def decode_segment(text):
    if not BASE64URL.fullmatch(text):
        raise ValueError()
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def check_key(value, host):
    """Allow only public client formats. Never include a supplied key in errors."""
    key = value.strip()
    if re.fullmatch(r"sb_publishable_[A-Za-z0-9_-]{16,512}", key):
        return key
    try:
        if len(key) > 4000:
            raise ValueError()
        header, payload, signature = key.split(".")
        header = json.loads(decode_segment(header))
        claims = json.loads(decode_segment(payload))
        if not isinstance(header, dict) or not isinstance(claims, dict):
            raise ValueError()
        if header.get("alg") != "HS256" or claims.get("role") != "anon" or len(decode_segment(signature)) != 32:
            raise ValueError()
        if "ref" in claims and claims["ref"] != host.split(".", 1)[0]:
            raise ValueError()
        return key
    except (ValueError, UnicodeError):
        raise ValueError("Нужен publishable key или старый JWT с ролью anon для выбранного проекта.") from None


class PolicyParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tags = []

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if tag == "meta" and (values.get("http-equiv") or "").lower() == "content-security-policy":
            self.tags.append(self.get_starttag_text())


def configured_html(html, host):
    parser = PolicyParser()
    parser.feed(html)
    if len(parser.tags) != 1:
        raise ValueError("В index.html ожидается одна политика Content-Security-Policy.")
    tag = parser.tags[0]
    # The existing meta uses a double-quoted content attribute and CSP's
    # standard single-quoted keywords. Keep all other directives intact.
    content = re.search(r'\bcontent\s*=\s*"([^"]*)"', tag, re.IGNORECASE)
    if not content:
        raise ValueError("В теге CSP ожидается атрибут content в двойных кавычках.")
    policy = content[1]
    directives = policy.split(";")
    indices = [i for i, directive in enumerate(directives)
               if directive.split() and directive.split()[0].lower() == "connect-src"]
    if len(indices) != 1:
        raise ValueError("В политике CSP ожидается одна директива connect-src.")
    i = indices[0]
    whitespace = directives[i][:len(directives[i]) - len(directives[i].lstrip())]
    directives[i] = whitespace + f"connect-src 'self' https://api.github.com https://{host} wss://{host}"
    updated = tag[:content.start(1)] + ";".join(directives) + tag[content.end(1):]
    return html.replace(tag, updated, 1)


def staged(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        temporary = Path(handle.name)
        try:
            handle.write(data)
            handle.flush()
            os.chmod(temporary, path.stat().st_mode & 0o777)
            return temporary
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise


def install(changes):
    # Stage both replacements before changing either file. Restore the first
    # file if the second replacement fails (e.g. on a read-only checkout).
    files = []
    replaced = []
    temporaries = []
    try:
        for path, data in changes:
            original = path.read_bytes()
            if original == data:
                continue
            new = staged(path, data)
            temporaries.append(new)
            old = staged(path, original)
            temporaries.append(old)
            files.append((path, new, old))
        for path, new, old in files:
            os.replace(new, path)
            replaced.append((path, old))
    except BaseException:
        for path, old in reversed(replaced):
            os.replace(old, path)
        raise
    finally:
        for temp in temporaries:
            temp.unlink(missing_ok=True)


class Arguments(argparse.ArgumentParser):
    def error(self, message):
        # argparse normally repeats unknown command-line values, including an
        # accidentally pasted key. Keep input values out of the diagnostics.
        self.exit(2, "Некорректные параметры. Посмотрите справку с --help.\n")


def main():
    parser = Arguments(description="Настроить аккаунты Копейки для публикации.", allow_abbrev=False)
    parser.add_argument("--project-url", required=True, help="HTTPS Project URL из панели Supabase")
    parser.add_argument("--key-stdin", action="store_true", help="прочитать публичный ключ из стандартного ввода")
    args = parser.parse_args()
    match = PROJECT.fullmatch(args.project_url.strip())
    if not match:
        raise ValueError("Укажите Project URL в формате https://<project-ref>.supabase.co.")
    host = match[1]
    if args.key_stdin:
        supplied = sys.stdin.read(8193)
    elif sys.stdin.isatty():
        supplied = getpass.getpass("Публичный ключ Supabase (ввод скрыт): ")
    else:
        raise ValueError("Для запуска без терминала передайте ключ через --key-stdin.")
    key = check_key(supplied, host)
    config = ("// Only the project's public URL and publishable client key belong here.\n"
              f"export const SUPABASE_URL = {json.dumps('https://' + host)};\n"
              f"export const SUPABASE_KEY = {json.dumps(key)};\n")
    path = ROOT / "index.html"
    html = configured_html(path.read_bytes().decode("utf-8"), host)
    install([(ROOT / "account-config.js", config.encode()), (path, html.encode())])
    print("account-config.js и index.html настроены для " + host)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, EOFError) as error:
        sys.exit(str(error))
