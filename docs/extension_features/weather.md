# 天气（weather）· 产品功能

一级：`../extension_user_workflow/weather.md`。三级：`../extension_mechanism/weather.md`。

- 选城市后显示当地当前温度、体感、图标、高低温、降水概率、风速和穿衣建议；不自动定位。现有。
- 可见时每 10 分钟更新，后台不更新；失败保留上次数据并标注，过期时隐藏穿衣建议。现有。
- 数据来自 Open-Meteo 模型和 GeoNames；穿衣规则自定，参考 Weathernews 的信息组织。现有。
- 缺数据显示「—」，不伪装成零。现有。
- Agent 和计划任务能读天气分页显示的天气与穿衣建议、搜索城市、换地点、立刻刷新，换了地点天气分页马上显示新地点（组件 `Weather`：`be_read`、`search`、`set_location`、`refresh`）。现有。
