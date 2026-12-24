"""主题文件由后台 /theme/<主题>/... 提供：web/style.css 开头 @import 默认主题。"""
import http.client
import threading
import unittest
from http.server import ThreadingHTTPServer

import server


class ThemeRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.port = cls.httpd.server_port
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def get(self, path, cookie=True):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        headers = {"Host": f"127.0.0.1:{self.port}"}
        if cookie:
            headers["Cookie"] = f"{server.COOKIE}={server.TOKEN}"
        conn.request("GET", path, headers=headers)
        response = conn.getresponse()
        body = response.read()
        conn.close()
        return response.status, response.getheader("Content-Type", ""), body

    def test_default_theme_is_served_and_imported_by_the_host_stylesheet(self):
        status, ctype, body = self.get("/theme/default_glass/theme.css")
        self.assertEqual(status, 200)
        self.assertTrue(ctype.startswith("text/css"))
        self.assertIn(b"--divider", body, "主题声明扩展共用的外观变量")
        _, _, style = self.get("/style.css")
        self.assertIn(b'@import url("/theme/default_glass/theme.css")', style.split(b"\n", 3)[1], "宿主样式开头引入默认主题")

    def test_theme_route_stays_inside_the_theme_folder_and_needs_the_cookie(self):
        self.assertEqual(self.get("/theme/../backend/server.py")[0], 404, "不能借主题路由读到主题文件夹外面的文件")
        self.assertEqual(self.get("/theme/%2e%2e/backend/server.py")[0], 404)
        self.assertEqual(self.get("/theme/default_glass/missing.css")[0], 404)
        self.assertEqual(self.get("/theme/theme_exception.md")[0], 404, "只发网页用的文件类型")
        self.assertEqual(self.get("/theme/default_glass/theme.css", cookie=False)[0], 403, "和其它页面文件一样要 Cookie")


if __name__ == "__main__":
    unittest.main()
