// 托盘快捷启动的设置编排器（设置里的「托盘快捷启动」列表）：增删、改名、排序快捷启动项，编排每项的步骤。
// 只给主界面 web/main.js 用，所以不放进各扩展和独立窗口都会加载的 web/ui.js。
// 注意：本模块在 Node 单测下直接 import，顶层不得访问 window 或 document。

import {
  MAX_EXPRESSION_LENGTH,
  defaultQuickLaunchStep,
  isValidIdentifier as isValidIdent,
  normalizeQuickLaunchItems,
} from "./quick_launch.js";

export { defaultQuickLaunchStep, normalizeQuickLaunchItems };

const STEP_TYPES = [["open", "打开扩展"], ["click", "点扩展里的按钮"], ["call", "调用组件方法"]];

function placeholderLiteral(schema) {
  if (Array.isArray(schema?.enum) && schema.enum.length) return JSON.stringify(schema.enum[0]);
  if (schema?.type === "integer" || schema?.type === "number") return "0";
  if (schema?.type === "boolean") return "False";
  return '""';
}

/**
 * 组件方法的表达式模板：必填参数填上占位值，同一组件开了多个时写上第一个实例名。
 * components 是后台 components_list 的结果：[{component, instances, methods: [{method, params, required}]}]。
 */
export function methodExpressionTemplate(component, method) {
  if (!component || !method) return "";
  const instances = Array.isArray(component.instances) ? component.instances : [];
  const head = instances.length > 1 ? `${component.component}(${JSON.stringify(instances[0].label || instances[0].id)})` : component.component;
  const args = (method.required || []).map((name) => `${name}=${placeholderLiteral(method.params?.[name])}`);
  return `${head}.${method.method}(${args.join(", ")})`;
}

/** 新加「调用组件方法」步骤时先填第一个能做事的方法（不选 be_read），免得空表达式存不下来。 */
export function defaultCallExpression(components) {
  for (const component of Array.isArray(components) ? components : []) {
    const method = (component.methods || []).find((m) => m.method !== "be_read" && m.access !== "read");
    if (method) return methodExpressionTemplate(component, method);
  }
  return "";
}

let qlSeq = 0;
function nextQuickLaunchId(seen) {
  let id = "";
  do {
    qlSeq = (qlSeq + 1) % 1000000;
    id = `ql_${Date.now().toString(36)}_${qlSeq}`;
  } while (seen.has(id));
  return id;
}

function normalizeDraftQuickLaunchItems(raw) {
  if (!Array.isArray(raw)) return [];
  const items = [];
  const seen = new Set();
  for (const entry of raw.slice(0, 64)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (typeof entry.name !== "string") continue;
    const name = entry.name.trim().slice(0, 40);
    if (!name || !Array.isArray(entry.steps)) continue;
    const steps = [];
    for (const step of entry.steps.slice(0, 32)) {
      if (!step || typeof step !== "object" || Array.isArray(step)) continue;
      const type = typeof step.type === "string" ? step.type.trim() : "";
      if (type === "call") {
        const expression = typeof step.expression === "string" ? step.expression.trim().slice(0, MAX_EXPRESSION_LENGTH) : "";
        steps.push({ type: "call", expression });
        continue;
      }
      if (type !== "open" && type !== "click") continue;
      if (!isValidIdent(step.ext)) continue;
      const ext = step.ext.trim().slice(0, 64);
      if (type === "open") {
        steps.push({ type: "open", ext });
      } else {
        const text = typeof step.text === "string" ? step.text.trim().slice(0, 80) : "";
        steps.push({ type: "click", ext, text });
      }
    }
    if (!steps.length) continue;
    let id = typeof entry.id === "string" ? entry.id.trim().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) : "";
    if (!id || seen.has(id)) id = nextQuickLaunchId(seen);
    seen.add(id);
    items.push({ id, name, steps });
  }
  return items;
}

/**
 * 在设置对话框中挂载「托盘快捷启动」可交互列表。
 */
export function createQuickLaunchEditor({
  container,
  addButton,
  getItems,
  getCatalog,
  getComponents,
  checkExpression,
  onSave,
  doc = typeof document !== "undefined" ? document : null,
}) {
  const components = () => (Array.isArray(getComponents?.()) ? getComponents() : []);

  // 「调用组件方法」步骤：挑方法（填模板）+ 可改的表达式 + 后台给的描述 / 提示 / 语法错误
  function renderCallStep(row, item, step, stepIdx) {
    const list = components();
    const methodSelect = doc.createElement("select");
    methodSelect.className = "quick-launch-step-method";
    const pick = doc.createElement("option");
    pick.value = "";
    pick.textContent = list.length ? "选组件方法…" : "（没有可用的组件方法）";
    methodSelect.append(pick);
    for (const component of list) {
      for (const method of component.methods || []) {
        const opt = doc.createElement("option");
        opt.value = `${component.component}.${method.method}`;
        opt.textContent = `${component.label || component.component} · ${method.description || method.method}`;
        methodSelect.append(opt);
      }
    }
    methodSelect.addEventListener("change", () => {
      const [name, methodName] = methodSelect.value.split(".");
      const component = list.find((c) => c.component === name);
      const method = component?.methods?.find((m) => m.method === methodName);
      if (!method) return;
      item.steps[stepIdx] = { type: "call", expression: methodExpressionTemplate(component, method) };
      commit(items);
    });

    const expressionInput = doc.createElement("input");
    expressionInput.type = "text";
    expressionInput.className = "quick-launch-step-expression";
    expressionInput.value = step.expression || "";
    expressionInput.maxLength = MAX_EXPRESSION_LENGTH;
    expressionInput.placeholder = "组件方法，如 KeyMonitor.start()";
    expressionInput.addEventListener("change", () => {
      item.steps[stepIdx] = { type: "call", expression: expressionInput.value.trim().slice(0, MAX_EXPRESSION_LENGTH) };
      commit(items);
    });

    const hint = doc.createElement("small");
    hint.className = "quick-launch-step-hint";
    row.append(methodSelect, expressionInput, hint);
    if (!step.expression || typeof checkExpression !== "function") return;
    Promise.resolve(checkExpression(step.expression)).then((result) => {
      const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
      hint.textContent = [result?.description, ...warnings].filter(Boolean).join("；");
      hint.dataset.state = warnings.length ? "warning" : "ok";
    }).catch((error) => {
      hint.textContent = `表达式有误：${error?.message || error}`;
      hint.dataset.state = "error";
    });
  }

  let items = normalizeQuickLaunchItems(getItems?.() || []);

  function commit(nextItems) {
    items = normalizeDraftQuickLaunchItems(nextItems);
    render();
    onSave?.(normalizeQuickLaunchItems(items));
  }

  function render() {
    if (!container || !doc) return;
    container.replaceChildren();
    const catalog = Array.isArray(getCatalog?.()) ? getCatalog() : [];

    if (!items.length) {
      const empty = doc.createElement("p");
      empty.className = "quick-launch-empty";
      empty.textContent = "暂无快捷启动项。点击下方按钮新增后即可在托盘右键菜单中使用。";
      container.append(empty);
      return;
    }

    items.forEach((item, itemIdx) => {
      const card = doc.createElement("div");
      card.className = "quick-launch-card";
      card.dataset.quickLaunchId = item.id;

      const head = doc.createElement("div");
      head.className = "quick-launch-head";

      const nameInput = doc.createElement("input");
      nameInput.type = "text";
      nameInput.className = "quick-launch-name";
      nameInput.value = item.name;
      nameInput.maxLength = 40;
      nameInput.placeholder = "快捷启动项名称";
      nameInput.addEventListener("change", () => {
        const trimmed = nameInput.value.trim().slice(0, 40);
        if (!trimmed) {
          nameInput.value = item.name;
          return;
        }
        item.name = trimmed;
        commit(items);
      });

      const upBtn = doc.createElement("button");
      upBtn.type = "button";
      upBtn.className = "small";
      upBtn.textContent = "上移";
      upBtn.disabled = itemIdx === 0;
      upBtn.addEventListener("click", () => {
        if (itemIdx <= 0) return;
        const copy = [...items];
        [copy[itemIdx - 1], copy[itemIdx]] = [copy[itemIdx], copy[itemIdx - 1]];
        commit(copy);
      });

      const downBtn = doc.createElement("button");
      downBtn.type = "button";
      downBtn.className = "small";
      downBtn.textContent = "下移";
      downBtn.disabled = itemIdx === items.length - 1;
      downBtn.addEventListener("click", () => {
        if (itemIdx >= items.length - 1) return;
        const copy = [...items];
        [copy[itemIdx], copy[itemIdx + 1]] = [copy[itemIdx + 1], copy[itemIdx]];
        commit(copy);
      });

      const delBtn = doc.createElement("button");
      delBtn.type = "button";
      delBtn.className = "small";
      delBtn.textContent = "删除";
      delBtn.addEventListener("click", () => {
        const copy = items.filter((_, i) => i !== itemIdx);
        commit(copy);
      });

      head.append(nameInput, upBtn, downBtn, delBtn);

      const stepsBox = doc.createElement("div");
      stepsBox.className = "quick-launch-steps";

      item.steps.forEach((step, stepIdx) => {
        const row = doc.createElement("div");
        row.className = "quick-launch-step";

        const badge = doc.createElement("span");
        badge.className = "quick-launch-step-index";
        badge.textContent = `${stepIdx + 1}.`;

        const typeSelect = doc.createElement("select");
        typeSelect.className = "quick-launch-step-type";
        for (const [val, label] of STEP_TYPES) {
          const opt = doc.createElement("option");
          opt.value = val;
          opt.textContent = label;
          opt.selected = step.type === val;
          typeSelect.append(opt);
        }
        typeSelect.addEventListener("change", () => {
          if (typeSelect.value === "call") {
            item.steps[stepIdx] = { type: "call", expression: defaultCallExpression(components()) };
            commit(items);
            return;
          }
          const nextType = typeSelect.value === "click" ? "click" : "open";
          const replacement = defaultQuickLaunchStep(catalog, nextType, step.ext);
          if (!replacement) return;
          if (nextType === "click" && typeof step.text === "string" && step.text.trim()) {
            replacement.text = step.text.trim().slice(0, 80);
          }
          item.steps[stepIdx] = replacement;
          commit(items);
        });

        row.append(badge, typeSelect);
        if (step.type === "call") renderCallStep(row, item, step, stepIdx);
        const extSelect = doc.createElement("select");
        extSelect.className = "quick-launch-step-ext";
        let foundCurrentExt = false;
        for (const ext of catalog) {
          const opt = doc.createElement("option");
          opt.value = ext.id;
          opt.textContent = `${ext.name}（${ext.id}）`;
          if (ext.id === step.ext) {
            opt.selected = true;
            foundCurrentExt = true;
          }
          extSelect.append(opt);
        }
        if (!foundCurrentExt && step.ext) {
          const fallback = doc.createElement("option");
          fallback.value = step.ext;
          fallback.textContent = `${step.ext}（未挂载）`;
          fallback.selected = true;
          extSelect.append(fallback);
        }
        extSelect.addEventListener("change", () => {
          const nextExtId = extSelect.value;
          if (step.type === "click") {
            item.steps[stepIdx] = { type: "click", ext: nextExtId, text: step.text || "" };
          } else {
            item.steps[stepIdx] = { type: "open", ext: nextExtId };
          }
          commit(items);
        });

        if (step.type !== "call") row.append(extSelect);

        if (step.type === "click") {
          const textInput = doc.createElement("input");
          textInput.type = "text";
          textInput.className = "quick-launch-step-text";
          textInput.value = step.text || "";
          textInput.maxLength = 80;
          textInput.placeholder = "按钮文字，如：进入游戏模式";
          textInput.addEventListener("change", () => {
            item.steps[stepIdx] = {
              type: "click",
              ext: step.ext,
              text: textInput.value.trim().slice(0, 80),
            };
            commit(items);
          });
          row.append(textInput);
        }

        const stepUp = doc.createElement("button");
        stepUp.type = "button";
        stepUp.className = "small";
        stepUp.textContent = "↑";
        stepUp.title = "步骤上移";
        stepUp.disabled = stepIdx === 0;
        stepUp.addEventListener("click", () => {
          if (stepIdx <= 0) return;
          [item.steps[stepIdx - 1], item.steps[stepIdx]] = [item.steps[stepIdx], item.steps[stepIdx - 1]];
          commit(items);
        });

        const stepDown = doc.createElement("button");
        stepDown.type = "button";
        stepDown.className = "small";
        stepDown.textContent = "↓";
        stepDown.title = "步骤下移";
        stepDown.disabled = stepIdx === item.steps.length - 1;
        stepDown.addEventListener("click", () => {
          if (stepIdx >= item.steps.length - 1) return;
          [item.steps[stepIdx], item.steps[stepIdx + 1]] = [item.steps[stepIdx + 1], item.steps[stepIdx]];
          commit(items);
        });

        const stepDel = doc.createElement("button");
        stepDel.type = "button";
        stepDel.className = "small";
        stepDel.textContent = "×";
        stepDel.title = "删除步骤";
        stepDel.disabled = item.steps.length <= 1;
        stepDel.addEventListener("click", () => {
          if (item.steps.length <= 1) return;
          item.steps.splice(stepIdx, 1);
          commit(items);
        });

        row.append(stepUp, stepDown, stepDel);
        stepsBox.append(row);
      });

      const foot = doc.createElement("div");
      foot.className = "quick-launch-foot";

      const addOpenStepBtn = doc.createElement("button");
      addOpenStepBtn.type = "button";
      addOpenStepBtn.className = "small";
      addOpenStepBtn.textContent = "＋ 打开扩展";
      addOpenStepBtn.addEventListener("click", () => {
        const lastExt = item.steps[item.steps.length - 1]?.ext || "";
        const nextStep = defaultQuickLaunchStep(catalog, "open", lastExt);
        if (!nextStep) return;
        item.steps.push(nextStep);
        commit(items);
      });

      const addClickStepBtn = doc.createElement("button");
      addClickStepBtn.type = "button";
      addClickStepBtn.className = "small";
      addClickStepBtn.textContent = "＋ 点扩展里的按钮";
      addClickStepBtn.addEventListener("click", () => {
        const lastExt = item.steps[item.steps.length - 1]?.ext || "";
        const nextStep = defaultQuickLaunchStep(catalog, "click", lastExt);
        if (!nextStep || nextStep.type !== "click") return;
        item.steps.push(nextStep);
        commit(items);
      });

      const addCallStepBtn = doc.createElement("button");
      addCallStepBtn.type = "button";
      addCallStepBtn.className = "small";
      addCallStepBtn.textContent = "＋ 调用组件方法";
      addCallStepBtn.addEventListener("click", () => {
        item.steps.push({ type: "call", expression: defaultCallExpression(components()) });
        commit(items);
      });

      foot.append(addOpenStepBtn, addClickStepBtn, addCallStepBtn);
      card.append(head, stepsBox, foot);
      container.append(card);
    });
  }

  if (addButton) {
    addButton.addEventListener("click", () => {
      const catalog = Array.isArray(getCatalog?.()) ? getCatalog() : [];
      const firstStep = defaultQuickLaunchStep(catalog, "open");
      if (!firstStep) return;
      const seen = new Set(items.map((x) => x.id));
      const newItem = {
        id: nextQuickLaunchId(seen),
        name: `快捷启动 ${items.length + 1}`,
        steps: [firstStep],
      };
      commit([...items, newItem]);
    });
  }

  return {
    render,
    setItems(nextItems) {
      items = normalizeQuickLaunchItems(nextItems);
      render();
    },
    getItems() {
      return normalizeQuickLaunchItems(items);
    },
  };
}
