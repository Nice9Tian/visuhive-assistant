const STAGES = {
  start: "准备中",
  sync: "同步代码",
  venv: "准备 Python 环境",
  deps: "安装依赖",
  backend: "启动后台",
  ready: "即将完成",
  error: "启动失败",
};

window.setStatus = (stage, msg, logPath) => {
  document.getElementById("stage").textContent = STAGES[stage] || stage;
  const box = document.getElementById("msg");
  if (stage === "error") {
    document.body.classList.add("error");
    box.textContent = msg + "\n\n日志：" + logPath + "\n请处理后关闭窗口重新打开。";
  } else {
    box.textContent = msg;
  }
};
