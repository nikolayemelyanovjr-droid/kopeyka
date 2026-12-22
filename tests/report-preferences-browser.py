"""Run: python tests/report-preferences-browser.py  (Playwright + Chromium)."""
import functools
import http.server
import os
from pathlib import Path
import threading

from playwright.sync_api import expect, sync_playwright


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


def run(url):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            executable_path=os.getenv("CHROMIUM_PATH")
        )
        context = browser.new_context(
            viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True,
            service_workers="block"
        )
        context.route("**/*", lambda route: route.continue_()
                      if route.request.url.startswith(url) else route.abort())
        page = context.new_page()
        page.goto(url + "#reports")
        is_report = lambda: expect(page.locator("#page-title")).to_have_text("Отчёты")
        is_report()
        page.locator('[data-rp="period-week"]').click()
        page.locator('[data-rp="main-date"]').fill("2026-12-17")
        page.locator('[data-rp="comparison"]').select_option("custom")
        page.locator('[data-rp="custom-date"]').fill("2026-12-03")
        page.locator('[data-rp="large-threshold"]').fill("5000")
        page.locator('[data-rp="large-threshold"]').press("Tab")
        page.locator('[data-rp="focus-daily"]').click()
        page.locator('[data-rp="type-income"]').click()

        def assert_view(container=page, prefix=""):
            expect(container.locator(prefix + '[data-rp="period-week"]')).to_have_attribute("aria-pressed", "true")
            expect(container.locator(prefix + '[data-rp="main-date"]')).to_have_value("2026-12-17")
            expect(container.locator(prefix + '[data-rp="comparison"]')).to_have_value("custom")
            expect(container.locator(prefix + '[data-rp="custom-date"]')).to_have_value("2026-12-03")
            expect(container.locator(prefix + '[data-rp="large-threshold"]')).to_have_value("5000")
            for control in ("focus-daily", "type-income"):
                expect(container.locator(prefix + f'[data-rp="{control}"]')).to_have_attribute("aria-pressed", "true")

        assert_view()
        transactions = lambda: page.evaluate("localStorage.getItem('kopeyka.transactions.v1')")
        baseline = transactions()
        page.locator('#primary-nav [href="#operations"]').click()
        expect(page.locator("#page-title")).to_have_text("Операции")
        page.locator('#primary-nav [href="#reports"]').click()
        assert_view()
        page.reload()
        is_report()
        assert_view()

        # Native Chromium touch gestures exercise pointer capture and previews.
        cdp = context.new_cdp_session(page)
        def touch(kind, x=None):
            cdp.send("Input.dispatchTouchEvent", {
                "type": kind, "touchPoints": [] if x is None else [{"x": x, "y": 112}]
            })
        touch("touchStart", 80)
        touch("touchMove", 200)
        touch("touchMove", 310)
        touch("touchEnd")
        expect(page.locator("#page-title")).to_have_text("Операции")
        key = "kopeyka.report-view.v1.guest"
        stored = page.evaluate("(key) => sessionStorage.getItem(key)", key)
        touch("touchStart", 310)
        touch("touchMove", 270)
        assert_view(prefix=".swipe-preview ")
        touch("touchCancel")
        expect(page.locator(".swipe-preview")).to_have_count(0)
        expect(page.locator("#page-title")).to_have_text("Операции")
        assert page.evaluate("(key) => sessionStorage.getItem(key)", key) == stored
        touch("touchStart", 310)
        touch("touchMove", 200)
        touch("touchMove", 75)
        touch("touchEnd")
        is_report()
        assert_view()
        assert transactions() == baseline

        # Use fake sessions, with all external requests blocked, to show settings
        # are isolated between wallets on the same origin and within the same tab.
        install_fake_account = """uid => {
          localStorage.setItem('kopeyka.account.selection.v1', JSON.stringify({uid, epoch: uid}));
          localStorage.setItem('kopeyka.account.auth.v1', JSON.stringify({
            v: 1, uid, email: uid+'@example.invalid', sessionId: uid,
            accessToken: 'synthetic', refreshToken: 'synthetic',
            expiresAt: Date.now()+86400000, code: 'KP1-'+'a'.repeat(43)
          }));
        }"""
        page.evaluate(install_fake_account, "test-one")
        page.reload()
        is_report()
        expect(page.locator('[data-rp="period-month"]')).to_have_attribute("aria-pressed", "true")
        page.locator('[data-rp="period-day"]').click()
        page.evaluate(install_fake_account, "test-two")
        page.reload()
        is_report()
        expect(page.locator('[data-rp="period-month"]')).to_have_attribute("aria-pressed", "true")
        page.evaluate(install_fake_account, "test-one")
        page.reload()
        is_report()
        expect(page.locator('[data-rp="period-day"]')).to_have_attribute("aria-pressed", "true")
        browser.close()


if __name__ == "__main__":
    handler = functools.partial(QuietHandler, directory=Path(__file__).resolve().parents[1])
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            run(f"http://127.0.0.1:{server.server_port}/")
            print("Report preferences: navigation, reload, swipe, and wallet isolation passed")
        finally:
            server.shutdown()
