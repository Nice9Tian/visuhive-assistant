// 时区图标：每个常用时区一个卡通小图（日本富士山、美东自由女神……），一眼认出是哪里的时间。
// 图来自微软 Fluent Emoji 的 Color 版（MIT，见 icons/LICENSE、icons/README.md），原样放在 icons/ 里。
// 不认识的时区用地球。

const FILES = {
  "": "house_color.svg",                       // 本机时间：房子
  "Asia/Shanghai": "panda_color.svg",          // 中国：熊猫
  "Asia/Tokyo": "mount_fuji_color.svg",        // 日本：富士山
  "Asia/Seoul": "hibiscus_color.svg",          // 韩国：木槿花（国花）
  "Asia/Singapore": "lion_color.svg",          // 新加坡：狮城
  "Asia/Kolkata": "elephant_color.svg",        // 印度：大象
  "Europe/London": "teapot_color.svg",         // 英国：茶壶
  "Europe/Paris": "croissant_color.svg",       // 欧洲中部：可颂
  "Europe/Moscow": "bear_color.svg",           // 莫斯科：熊
  "America/New_York": "statue_of_liberty_color.svg", // 美东：自由女神
  "America/Chicago": "cityscape_color.svg",    // 美中：摩天楼
  "America/Denver": "snow-capped_mountain_color.svg", // 美国山地：雪山
  "America/Los_Angeles": "palm_tree_color.svg", // 美西：棕榈树
  "Australia/Sydney": "kangaroo_color.svg",    // 悉尼：袋鼠
  "Pacific/Auckland": "kiwi_fruit_color.svg",  // 新西兰：奇异果
  UTC: "globe_with_meridians_color.svg",       // 协调世界时 / 不认识的时区：地球
};

// 每张图实体部分的边界 [x, y, 宽, 高, 画布宽, 画布高]（getBBox 量的）：原图四周有留白，
// 富士山这种扁的实体只占画布高度六成，按画布排会比数字矮一截，所以电子表和表盘都裁到实体再排。
const BOXES = {
  "bear_color.svg":[1.78,4.78,28.44,24.99,32,32],
  "cityscape_color.svg":[2,1.96,28,28,32,32],
  "croissant_color.svg":[2.02,2,27.93,28.04,32,32],
  "elephant_color.svg":[2.02,5.15,27.96,22.94,32,33],
  "globe_with_meridians_color.svg":[2,2,28,28,32,32],
  "hibiscus_color.svg":[1.64,2.03,28.08,27.15,32,32],
  "house_color.svg":[2.15,2.94,27.94,26.99,32,32],
  "kangaroo_color.svg":[2,3,28,26,32,32],
  "kiwi_fruit_color.svg":[2,2,28,28,32,32],
  "lion_color.svg":[2,2.04,28,27.92,32,32],
  "mount_fuji_color.svg":[2.24,11.4,27.75,18.93,32,32],
  "palm_tree_color.svg":[4.07,2.09,24.23,27.91,32,32],
  "panda_color.svg":[2.23,4.96,28,24.79,32,32],
  "snow-capped_mountain_color.svg":[1.88,3.05,27.88,25.91,32,32],
  "statue_of_liberty_color.svg":[5.87,2.09,20.22,27.94,32,32],
  "teapot_color.svg":[2,5,28,25,32,32]
};

const fileOf = (zone) => { const key = zone || ""; return Object.hasOwn(FILES, key) ? FILES[key] : FILES.UTC; };

/** 时区图标文件的地址（跟着本模块所在位置算，宿主和测试里都对） */
export function zoneIconUrl(zone) {
  return new URL(`./icons/${fileOf(zone)}`, import.meta.url).href;
}

/** 编辑子窗口的预览：整张图 */
export function zoneIcon(zone) {
  return `<img src="${zoneIconUrl(zone)}" alt="" draggable="false">`;
}

/** 电子表用：裁到实体部分的 <img>（object-view-box），宽高比也按实体，排的时候高度对齐数字 */
export function zoneIconCropped(zone) {
  const [x, y, w, h, vw, vh] = BOXES[fileOf(zone)];
  const pct = (n, d) => `${Math.max(0, (n / d) * 100).toFixed(2)}%`;
  const inset = `inset(${pct(y, vh)} ${pct(vw - x - w, vw)} ${pct(vh - y - h, vh)} ${pct(x, vw)})`;
  return `<img src="${zoneIconUrl(zone)}" alt="" draggable="false" style="object-view-box: ${inset}; aspect-ratio: ${w.toFixed(2)} / ${h.toFixed(2)}">`;
}

/** 圆形表盘用：裁到实体、实体高 40（表盘坐标），底边落在 y=152、左右居中 */
export function zoneIconBody(zone) {
  const [x, y, w, h, vw, vh] = BOXES[fileOf(zone)];
  const height = Math.min(40, 56 * h / w), width = height * w / h;
  return `<svg x="${(100 - width / 2).toFixed(1)}" y="${(152 - height).toFixed(1)}" width="${width.toFixed(1)}" height="${height.toFixed(1)}" viewBox="${x} ${y} ${w} ${h}"><image href="${zoneIconUrl(zone)}" width="${vw}" height="${vh}"/></svg>`;
}

export const ICON_ZONES = Object.keys(FILES);
