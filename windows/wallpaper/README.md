# 动态壁纸渲染器

复刻 pmndrs/examples 的 ssgi-spheres-with-rapier-physics，用 three/webgpu 原生节点（SSGINode、FSR1/TAAU、BloomNode）+ Rapier。

- `src/scene.js`：场景、物理、渲染管线；默认参数就是调定的参数
- `src/worker.js`：SharedWorker，整台机器唯一的渲染器；底图窗口交 canvas，主界面拿每秒一张的截图做磨砂玻璃
- 打包：`npm install` 后 `npm run build`，产物 `web/wallpaper/renderer.js` 要提交（web/ 不构建，安装版直接拉）

窗口这边：壳（`shell/src-tauri/src/wallpaper.rs`）开一个铺满显示器、归 Progman 所有、点击穿透、永远在最底下的窗口，
加载 `web/wallpaper.html`。托盘菜单「动态壁纸」可以关掉。
