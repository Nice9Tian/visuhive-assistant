// 动态壁纸：渲染器（源码在仓库根目录 wallpaper/，打包成同目录的 renderer.js）是底图窗口自己的专用 Worker。
// 主界面不连 Worker，只在这个 BroadcastChannel 上要截图、收截图（磨砂玻璃底下用）。
export const CHANNEL = "winauto-wallpaper";
