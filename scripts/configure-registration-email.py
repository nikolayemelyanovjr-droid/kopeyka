#!/usr/bin/env python3
"""Configure confirmation mail for the Kopeyka Supabase project."""
import argparse
import getpass
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import sys
import time
import warnings
from urllib.error import HTTPError, URLError
from urllib.request import build_opener, HTTPRedirectHandler, Request


PROJECT = "sgvndareqmjeqzepukex"
ENDPOINT = f"https://api.supabase.com/v1/projects/{PROJECT}/config/auth"
SITE = "https://nikolayemelyanovjr-droid.github.io/kopeyka/"
TEMPLATE = Path(__file__).resolve().parents[1] / "templates" / "confirm-signup.ru.html"
SUBJECT = "Подтвердите адрес почты для «Копейки»"
REGISTRATION = {"external_email_enabled": True, "disable_signup": False, "mailer_autoconfirm": False}
MAX_RESPONSE = 2 * 1024 * 1024


class SetupError(Exception):
    pass


class NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Arguments(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, "Некорректные параметры. Посмотрите справку с --help.\n")


def setting(variable, prompt, *, secret=False, default=None):
    value = os.environ.get(variable)
    if value is None:
        if not sys.stdin.isatty():
            if default is not None:
                return default
            raise SetupError(f"Для работы без терминала задайте {variable}.")
        suffix = f" [{default}]" if default is not None else ""
        if secret:
            try:
                with warnings.catch_warnings():
                    warnings.simplefilter("error", getpass.GetPassWarning)
                    value = getpass.getpass(prompt + suffix + ": ")
            except getpass.GetPassWarning:
                raise SetupError("Терминал не поддерживает скрытый ввод. Запустите скрипт в терминале или задайте переменную среды.") from None
        else:
            value = input(prompt + suffix + ": ")
    if not value and default is not None:
        return default
    if not value or len(value) > 4096 or any(ord(char) < 32 or ord(char) == 127 for char in value):
        raise SetupError(f"Проверьте значение {variable}.")
    return value


def smtp_settings(gmail):
    sender = setting("KOPEYKA_SMTP_FROM", "Адрес отправителя")
    if not re.fullmatch(r"[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+", sender):
        raise SetupError("Проверьте адрес отправителя.")
    if gmail:
        host, port, user, name = "smtp.gmail.com", "587", sender, "Копейка"
        password = setting("KOPEYKA_SMTP_PASSWORD", "Пароль приложения Google (ввод скрыт)", secret=True)
        password = password.replace(" ", "")
        if not re.fullmatch(r"[A-Za-z0-9]{16}", password):
            raise SetupError("Введите 16-значный пароль приложения Google.")
    else:
        host = setting("KOPEYKA_SMTP_HOST", "SMTP-сервер")
        port = setting("KOPEYKA_SMTP_PORT", "Порт SMTP", default="587")
        if not re.fullmatch(r"[A-Za-z0-9.-]+", host) or not re.fullmatch(r"[0-9]{1,5}", port) or not 1 <= int(port) <= 65535:
            raise SetupError("Проверьте имя SMTP-сервера и его порт.")
        user = setting("KOPEYKA_SMTP_USER", "Имя пользователя SMTP")
        name = setting("KOPEYKA_SMTP_NAME", "Имя отправителя", default="Копейка")
        password = setting("KOPEYKA_SMTP_PASSWORD", "Пароль SMTP (ввод скрыт)", secret=True)
    return {"smtp_admin_email": sender, "smtp_host": host, "smtp_port": port,
            "smtp_user": user, "smtp_sender_name": name, "smtp_pass": password}


def template_html():
    text = TEMPLATE.read_text(encoding="utf-8").strip()
    if 'href="{{ .ConfirmationURL }}"' not in text:
        raise SetupError("В шаблоне отсутствует стандартная ссылка подтверждения Supabase.")
    return text


def api_client(token):
    # A refused redirect cannot forward a management token to a second host.
    opener = build_opener(NoRedirects())

    def request(method, payload=None):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
        headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = Request(ENDPOINT, data=data, headers=headers, method=method)
        try:
            with opener.open(req, timeout=30) as response:
                if method == "PATCH":
                    return None
                raw = response.read(MAX_RESPONSE + 1)
        except HTTPError as error:
            status = error.code
            error.close()
            detail = {
                401: "Проверьте токен управления Supabase.",
                403: "Проверьте права на настройки Auth этого проекта.",
                404: "Проверьте доступ владельца к проекту.",
                429: "Повторите запрос после паузы.",
            }.get(status, "Ответ сервера скрыт, так как он может содержать данные конфигурации.")
            raise SetupError(f"Supabase вернул HTTP {status}. {detail}") from None
        except (URLError, OSError, HTTPException):
            raise SetupError("Нет подтверждённого ответа Supabase. Проверьте сеть и повторите команду.") from None
        if len(raw) > MAX_RESPONSE:
            raise SetupError("Ответ Supabase превысил допустимый размер.")
        try:
            current = json.loads(raw)
        except (ValueError, UnicodeError):
            raise SetupError("Supabase вернул некорректную конфигурацию.") from None
        if not isinstance(current, dict):
            raise SetupError("Supabase вернул некорректную конфигурацию.")
        # The full response can include existing provider credentials. Retain
        # only fields needed to compare this command's result.
        visible = {"site_url", "uri_allow_list", "mailer_subjects_confirmation",
                   "mailer_templates_confirmation_content", *REGISTRATION,
                   "smtp_admin_email", "smtp_host", "smtp_port", "smtp_user", "smtp_sender_name"}
        return {key: value for key, value in current.items() if key in visible}

    return request


def allowlist(config):
    if "uri_allow_list" not in config:
        raise SetupError("Supabase не вернул список Redirect URLs. Обновление остановлено.")
    value = config["uri_allow_list"]
    if value is None:
        return "", set()
    if not isinstance(value, str):
        raise SetupError("Неожиданный формат Redirect URLs. Обновление остановлено.")
    return value, {url.strip() for url in value.split(",") if url.strip()}


def configure(request, html, smtp=None, enable_registration=False, wait=time.sleep):
    current = request("GET")
    original, allowed = allowlist(current)
    required = {"site_url": SITE, "mailer_subjects_confirmation": SUBJECT,
                "mailer_templates_confirmation_content": html}
    if enable_registration:
        required.update(REGISTRATION)
    if smtp:
        required.update({key: value for key, value in smtp.items() if key != "smtp_pass"})

    patch = {key: value for key, value in required.items() if current.get(key) != value}
    if SITE not in allowed:
        separator = "," if original.strip() and not original.rstrip().endswith(",") else ""
        patch["uri_allow_list"] = original + separator + SITE
    if smtp:
        # A previous password can be redacted. Always apply the opted-in new value.
        patch["smtp_pass"] = smtp["smtp_pass"]
    if patch:
        request("PATCH", patch)

    for attempt in range(3):
        live = request("GET")
        _, live_urls = allowlist(live)
        if all(live.get(key) == value for key, value in required.items()) and (allowed | {SITE}) <= live_urls:
            return live
        if attempt < 2:
            wait(attempt + 1)
    raise SetupError("Повторная проверка не подтвердила все настройки или сохранность прежних Redirect URLs. Проверьте панель проекта.")


def main():
    parser = Arguments(description="Настроить письма подтверждения для проекта «Копейки».", allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--gmail", action="store_true", help="настроить Gmail SMTP с подтверждённым владельцем адресом")
    mode.add_argument("--smtp", action="store_true", help="настроить SMTP другого провайдера")
    parser.add_argument("--enable-registration", action="store_true", help="разрешить регистрацию по Email с обязательным подтверждением")
    args = parser.parse_args()
    html = template_html()
    smtp = smtp_settings(args.gmail) if args.smtp or args.gmail else None
    token = setting("SUPABASE_ACCESS_TOKEN", "Личный токен управления Supabase (ввод скрыт)", secret=True).strip()
    if not re.fullmatch(r"sbp_[A-Za-z0-9_-]+", token):
        raise SetupError("Нужен личный токен управления Supabase с префиксом sbp_.")
    live = configure(api_client(token), html, smtp, args.enable_registration)
    print("Подтверждены адрес сайта, список перенаправлений, тема и шаблон письма.")
    if smtp:
        print("Supabase принял параметры SMTP. Проверьте доставку регистрацией своего тестового адреса.")
    if not all(live.get(key) == value for key, value in REGISTRATION.items()):
        print("Чтобы разрешить регистрацию по Email с подтверждением адреса, добавьте --enable-registration.")


if __name__ == "__main__":
    try:
        main()
    except (SetupError, EOFError, OSError) as error:
        # Filesystem and interactive errors can have environment-specific details.
        sys.exit(str(error) if isinstance(error, SetupError) else "Не удалось прочитать шаблон или введённые данные.")
    except KeyboardInterrupt:
        sys.exit("Настройка прервана.")
