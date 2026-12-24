// 原生窗口候选验证注册表。
// 账号型/多实例应用必须在 generic exe/class 匹配之前验证窗口状态与稳定身份。

const validators = new Map();
// 账号型应用不能因为 Extension 的网页脚本加载失败就悄悄降级到 exe/class 泛匹配。
// 这里只声明“必须有谁验证”，身份识别逻辑仍由对应 Extension 提供。
const requiredValidators = new Map([
  ["wechat", (candidate, binding) => [candidate.exe, binding.exe].some((exe) => /(?:^|[\\/])we(?:chat|ixin)\.exe$/i.test(exe || ""))],
]);

function bindingView(binding = {}) {
  return {
    validatorId: binding.validatorId || null,
    stableIdentity: binding.stableIdentity || null,
    accountState: binding.accountState || "unknown",
    exe: binding.exe || "",
    cls: binding.cls || "",
    title: binding.title || "",
  };
}

function candidateView(candidate = {}) {
  return {
    hwnd: Number(candidate.hwnd || 0),
    pid: Number(candidate.pid || 0),
    exe: candidate.exe || "",
    class: candidate.class || candidate.cls || "",
    title: candidate.title || "",
    createdAt: Number(candidate.createdAt || candidate.processCreatedAt || 0) || null,
    uiaClass: candidate.uiaClass || "",
    observation: candidate.observation && typeof candidate.observation === "object" ? structuredClone(candidate.observation) : null,
  };
}

/**
 * validator = { matches(candidate, binding), validate({candidate,binding,context}) }
 * validate 必须返回 {accept, accountState, stableIdentity, reason}。
 */
export function registerWindowCandidateValidator(id, validator) {
  if (typeof id !== "string" || !id.trim()) throw new TypeError("window validator id is required");
  if (!validator || typeof validator.matches !== "function" || typeof validator.validate !== "function") {
    throw new TypeError("window validator requires matches and validate functions");
  }
  validators.set(id, validator);
  return () => validators.get(id) === validator && validators.delete(id);
}

function validatorFor(candidate, binding) {
  if (binding.validatorId) {
    const validator = validators.get(binding.validatorId);
    return validator ? { id: binding.validatorId, validator } : { id: binding.validatorId, validator: null };
  }
  for (const [id, required] of requiredValidators) {
    try {
      if (required(candidate, binding)) return { id, validator: validators.get(id) || null };
    } catch (error) {
      return { id, validator: null, reason: `required-matcher-error: ${error?.message || error}` };
    }
  }
  for (const [id, validator] of validators) {
    try {
      if (validator.matches(candidate, binding)) return { id, validator };
    } catch (error) {
      // fail closed：匹配器异常时不能把候选降级给 generic 规则。
      return { id, validator: null, reason: `matcher-error: ${error?.message || error}` };
    }
  }
  return null;
}

function audit(candidate, binding, context, result) {
  globalThis.window?.dispatchEvent?.(new CustomEvent("winauto-window-candidate", {
    detail: { candidate, binding, context, result },
  }));
}

export async function validateWindowCandidate(rawCandidate, rawBinding = {}, context = {}) {
  const candidate = candidateView(rawCandidate);
  const binding = bindingView(rawBinding);
  const selected = validatorFor(candidate, binding);
  if (!selected) {
    const result = { accept: true, accountState: "unknown", stableIdentity: binding.stableIdentity, reason: "generic", validatorId: null };
    audit(candidate, binding, context, result);
    return result;
  }
  if (!selected.validator) {
    const result = { accept: false, accountState: "unknown", stableIdentity: null, reason: selected.reason || "validator-unavailable", validatorId: selected.id };
    audit(candidate, binding, context, result);
    return result;
  }
  // 显式保存过专项验证器的绑定必须同时带稳定身份；否则重启恢复时不能安全判断
  // 同一程序下的多个主窗口属于哪个账号。首次捕捉传入空 binding，会走 matches 自动选择，不受此限制。
  if (binding.validatorId && !binding.stableIdentity) {
    const result = { accept: false, accountState: "unknown", stableIdentity: null, reason: "binding-identity-missing", validatorId: selected.id };
    audit(candidate, binding, context, result);
    return result;
  }
  let raw;
  try {
    raw = await selected.validator.validate({ candidate, binding, context });
  } catch (error) {
    const result = { accept: false, accountState: "unknown", stableIdentity: null, reason: `validator-error: ${error?.message || error}`, validatorId: selected.id };
    audit(candidate, binding, context, result);
    return result;
  }
  const accountState = ["login", "main", "unknown"].includes(raw?.accountState) ? raw.accountState : "unknown";
  const stableIdentity = typeof raw?.stableIdentity === "string" && raw.stableIdentity.trim() ? raw.stableIdentity.trim() : null;
  let accept = raw?.accept === true;
  let reason = String(raw?.reason || "");
  if (accountState !== "main") {
    accept = false;
    reason ||= `account-state-${accountState}`;
  } else if (!stableIdentity) {
    accept = false;
    reason ||= "stable-identity-missing";
  } else if (binding.stableIdentity && stableIdentity !== binding.stableIdentity) {
    accept = false;
    reason = "stable-identity-mismatch";
  }
  const result = { accept, accountState, stableIdentity, reason: reason || (accept ? "verified" : "rejected"), validatorId: selected.id };
  audit(candidate, binding, context, result);
  return result;
}

/** 按调用者给出的优先顺序逐个验证。专项拒绝只会尝试下一个候选，绝不把同一候选降级成 generic。 */
export async function selectWindowCandidate(binding, candidates, context = {}) {
  for (const candidate of candidates) {
    const validation = await validateWindowCandidate(candidate, binding, context);
    if (validation.accept) return { candidate, validation };
  }
  return null;
}
