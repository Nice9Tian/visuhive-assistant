import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))
spec = importlib.util.spec_from_file_location("weather", Path(__file__).with_name("main.py"))
weather = importlib.util.module_from_spec(spec)
spec.loader.exec_module(weather)
LOCATION = {"id": 1850147, "name": "東京", "admin1": "东京都", "country": "日本", "latitude": 35.68, "longitude": 139.69}


def fixture():
    now = int(time.time())
    return {"timezone": "Asia/Tokyo", "utc_offset_seconds": 32400, "current_units": {"temperature_2m": "°C"},
            "current": {"time": now, "temperature_2m": 21.5, "apparent_temperature": 20.2, "weather_code": 61, "is_day": 1, "wind_speed_10m": 28, "precipitation": 1},
            "daily": {"time": [now], "temperature_2m_max": [27], "temperature_2m_min": [17], "precipitation_probability_max": [70]}}


class WeatherTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.temp.name})
        self.env.start()
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.env.stop)
        weather._attempts.clear()

    def select(self):
        with patch.object(weather, "_request", return_value=LOCATION):
            weather.location_set(LOCATION["id"])

    def test_unconfigured_never_requests_network(self):
        with patch.object(weather, "_request") as request:
            self.assertIsNone(weather.weather_get()["location"])
            request.assert_not_called()

    def test_real_extension_manifest(self):
        import extensions
        here = Path(__file__).resolve().parent
        self.assertIn("weather", extensions.mount([here.parent / "mcp" / "extension.ini", here / "extension.ini"]))
        described = {e["id"]: e for e in extensions.describe()["extensions"]}
        self.assertEqual(described["weather"]["web"]["appearance"], "bare")

    def test_cache_throttles_and_persists(self):
        self.select()
        with patch.object(weather, "_request", return_value=fixture()) as request:
            result = weather.weather_get()
            self.assertFalse(result["stale"])
            self.assertEqual(result["data"]["temperature"], 21.5)
            self.assertEqual(len(result["data"]["notes"]), 3)
            weather.weather_get(force=True)
            request.assert_called_once()
            weather._attempts.clear()
            weather.weather_get()
            request.assert_called_once()

    def test_failure_retains_timestamp_and_marks_stale_then_recovers(self):
        self.select()
        with patch.object(weather, "_request", return_value=fixture()):
            first = weather.weather_get()
        weather._attempts.clear()
        with patch.object(weather, "_request", side_effect=OSError("offline")):
            result = weather.weather_get(force=True)
        self.assertTrue(result["stale"])
        self.assertEqual(result["data"]["observed_at"], first["data"]["observed_at"])
        self.assertEqual(result["data"]["fetched_at"], first["data"]["fetched_at"])
        weather._attempts.clear()
        with patch.object(weather, "_request", return_value=fixture()):
            self.assertFalse(weather.weather_get(force=True)["stale"])

    def test_city_change_does_not_reuse_other_city_cache(self):
        self.select()
        with patch.object(weather, "_request", return_value=fixture()):
            weather.weather_get()
        with patch.object(weather, "_request", return_value={**LOCATION, "id": 99, "name": "另一个城市"}):
            weather.location_set(99)
        with patch.object(weather, "_request", side_effect=OSError()):
            result = weather.weather_get()
        self.assertIsNone(result["data"])
        self.assertEqual(result["location"]["id"], 99)

    def test_bad_data_rejected_and_optional_fields_not_zero(self):
        raw = fixture()
        del raw["current"]["apparent_temperature"]
        raw["daily"] = {}
        result = weather._normalize(raw, LOCATION)
        self.assertIsNone(result["high"])
        self.assertIsNone(result["apparent"])
        self.assertEqual(result["clothing_day"], "暂无温度依据")
        for value in (None, float("nan"), True, "21", 900):
            with self.subTest(value=value):
                raw["current"]["temperature_2m"] = value
                with self.assertRaises(weather.UserError):
                    weather._normalize(raw, LOCATION)

    def test_clothing_thresholds_and_weather_codes(self):
        self.assertEqual(weather.clothing(-4), "厚外套、围巾与手套")
        self.assertEqual(weather.clothing(18), "长袖衬衫")
        self.assertEqual(weather.clothing(30), "轻薄短袖")
        self.assertEqual(weather.condition(0, False)[1], "moon")
        self.assertEqual(weather.condition(99, True)[1], "storm")
        self.assertEqual(weather.condition(None, True)[1], "unknown")

    def test_corrupt_settings_and_cache(self):
        Path(self.temp.name, "weather-settings.json").write_text('{"location":null}')
        self.assertIsNone(weather.settings_get()["location"])
        self.select()
        Path(self.temp.name, "weather-cache.json").write_text('{"location":[]}')
        with patch.object(weather, "_request", side_effect=OSError()):
            self.assertIsNone(weather.weather_get()["data"])


if __name__ == "__main__":
    unittest.main()
