# 天气（weather）· 机制

二级：`../extension_features/weather.md`。详细：`../../extension/weather/README.md`。

## 数据与更新

- 天气：Open-Meteo Forecast API（摄氏、km/h、毫米，Unix 时间 + 接口给的地点时差算当地时刻）；地点：Open-Meteo Geocoding / GeoNames，选中后再次核对再保存。
- `weather-settings.json`、`weather-cache.json`，临时文件原子替换；城市切换不复用别处缓存。
- 后台 `TTL = 540` 秒（略短于界面的 10 分钟，保证到点那次一定取新数据）；`STALE_AFTER = 900` 秒没更新成功才标过期；模型时间超过 `CURRENT_MAX_AGE = 7200` 秒也算过期。同地点 30 秒内重复刷新复用结果。
- `ui.js`：每分钟检查一次，抓来满 9 分钟就更新；不可见时不请求。

## 穿衣规则

优先体感温度，缺失退回气温；白天参考日最高温，低温时参考日最低温。分段（°C）：≥28 轻薄短袖；23–28 短袖或薄长袖；18–23 长袖；13–18 薄外套；8–13 针织衫及外套；3–8 保暖内层及厚外套；<3 厚外套及围巾手套。降水概率 ≥40% 或当前有降水提示带伞；风速 ≥25 km/h 提示防风；日温差 ≥8 °C 提示可脱穿外套。

## 命令

`weather_settings_get`、`weather_search`、`weather_location_set`、`weather_get`。

## 测试

`test_weather.py`；`test_browser.cjs` 用 `qa_server.py` 起独立 QA 服务（不加载生产启动钩子），`--live` 走真实请求；`WEATHER_PYTHON`、`NODE_PATH`、`WEATHER_QA_DIR`。
- MCP（`requires = mcp`，组件 `Weather`）：`weather_status`（read，`be_read`，即 `weather_get()`，缓存没过期不联网）、`weather_search`（read，`search`）、`weather_set_location`（write，`set_location`）、`weather_refresh`（use，`refresh`），后两个 `targets=["panel:weather"]`、强制取一次天气并推 `weather_location`（`weather_get` 的结果），`ui.js` 收到后直接渲染、作废还在路上的旧请求。
