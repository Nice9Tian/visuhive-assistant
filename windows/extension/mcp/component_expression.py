"""组件方法表达式：解析（ast 白名单，不用 eval）、文字描述、逐句执行。计划任务和托盘快捷启动共用，
由 MCP 扩展对外提供（mcp.expression，宿主经 registry.expression_engine()）。

语法（只接受这些形式）：
    语句   := 调用 | "try(" 调用 ")"
    调用   := 组件 "." 方法 "(" 参数 ")"
            | 组件 "(" 字面量字符串 ")" "." 方法 "(" 参数 ")"     同一组件开了多个时指明实例
    参数   := [名字 "=" 字面量 {"," 名字 "=" 字面量}]
    表达式 := 语句 {";" 语句}                                     也可以换行分句
字面量只收字符串、数字（可带负号）、布尔、None、列表 / 字典字面量；变量、运算、属性链、import、嵌套调用、
位置参数一律拒绝。组件名是英文驼峰（和 extension.ini 的 [component] 一致）。

组件方法就是 MCP 工具的别名：执行走 mcp.call_method → call_tool → Tag 门阀，和 Agent 按工具名调用完全一样。
这个模块不依赖宿主（registry 等），mcp 由调用方传入，方便单测。
"""
from __future__ import annotations

import ast
import io
import re
import tokenize
import time
from datetime import datetime

COMPONENT_PATTERN = re.compile(r"[A-Z][A-Za-z0-9]{0,63}")
MAX_LENGTH = 4000
MAX_STATEMENTS = 50
RESULT_LIMIT = 1000   # 每句结果写进 last_result 时最多留这么多字


class ExpressionError(ValueError):
    """表达式语法不对；调用方转成自己的 UserError。"""


def _where(index):
    return f"第 {index} 句"


def _literal(node, index):
    """只收字面量；返回 Python 值。"""
    if isinstance(node, ast.Constant):
        if node.value is None or isinstance(node.value, (str, bool, int, float)):
            return node.value
        raise ExpressionError(f"{_where(index)}：参数只能是字符串、数字、布尔、None、列表或字典")
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)) \
            and isinstance(node.operand, ast.Constant) and isinstance(node.operand.value, (int, float)) \
            and not isinstance(node.operand.value, bool):
        return -node.operand.value if isinstance(node.op, ast.USub) else node.operand.value
    if isinstance(node, ast.List):
        return [_literal(item, index) for item in node.elts]
    if isinstance(node, ast.Dict):
        out = {}
        for key, value in zip(node.keys, node.values):
            if key is None:
                raise ExpressionError(f"{_where(index)}：字典里不能用 ** 展开")
            key_value = _literal(key, index)
            if not isinstance(key_value, (str, int, float, bool)) and key_value is not None:
                raise ExpressionError(f"{_where(index)}：字典的键只能是字符串或数字")
            out[key_value] = _literal(value, index)
        return out
    if isinstance(node, ast.Call):
        raise ExpressionError(f"{_where(index)}：参数里不能再调用方法，每句只能调用一次")
    if isinstance(node, ast.Name):
        raise ExpressionError(f"{_where(index)}：参数不能用变量 {node.id}，只能写字面量（字符串要加引号）")
    raise ExpressionError(f"{_where(index)}：参数只能是字面量，不能有运算、变量或属性")


def _component(node, index):
    if not isinstance(node, ast.Name):
        raise ExpressionError(f"{_where(index)}：要写成 组件.方法(...)，不能有更长的属性链")
    if not COMPONENT_PATTERN.fullmatch(node.id):
        raise ExpressionError(f"{_where(index)}：组件名 {node.id} 要用英文驼峰（首字母大写），如 Music、Speaker")
    return node.id


def _call(node, index, source):
    """组件.方法(k=字面量) 或 组件("实例").方法(k=字面量)。"""
    if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
        raise ExpressionError(f"{_where(index)}：要写成 组件.方法(参数=值)，例如 Music.toggle()")
    method = node.func.attr
    if method.startswith("_"):
        raise ExpressionError(f"{_where(index)}：方法名不能以下划线开头")
    target = node.func.value
    instance = None
    if isinstance(target, ast.Call):
        if not isinstance(target.func, ast.Name) or target.keywords or len(target.args) != 1 \
                or not isinstance(target.args[0], ast.Constant) or not isinstance(target.args[0].value, str) \
                or not target.args[0].value.strip():
            raise ExpressionError(f'{_where(index)}：指明实例要写成 组件("名称").方法(...)')
        component = _component(target.func, index)
        instance = target.args[0].value.strip()
    else:
        component = _component(target, index)
    if node.args:
        raise ExpressionError(f"{_where(index)}：{component}.{method} 的参数要写成 名字=值，不能按位置传")
    args = {}
    for keyword in node.keywords:
        if keyword.arg is None:
            raise ExpressionError(f"{_where(index)}：不能用 ** 展开参数")
        if keyword.arg in args:
            raise ExpressionError(f"{_where(index)}：参数 {keyword.arg} 写了两次")
        args[keyword.arg] = _literal(keyword.value, index)
    return {"component": component, "instance": instance, "method": method, "args": args,
            "call": ast.get_source_segment(source, node) or f"{component}.{method}()"}


TRY_NAME = "_t_"   # try 是 Python 关键字：解析前把 try( 换成同样长度的名字，列号和原文对得上


def _replace_try(source):
    """把作为调用出现的 try 换成 TRY_NAME（字符串里的不动）；其他地方出现 try 按语法错误处理。"""
    try:
        tokens = [t for t in tokenize.generate_tokens(io.StringIO(source).readline)
                  if t.type not in (tokenize.NL, tokenize.COMMENT)]
    except (tokenize.TokenError, SyntaxError) as error:
        raise ExpressionError(f"表达式语法不对：{error.args[0] if error.args else error}") from None
    lines = source.split("\n")
    for token, following in zip(tokens, tokens[1:] + [None]):
        if token.type == tokenize.NAME and token.string == "try":
            if following is None or following.string != "(":
                raise ExpressionError("try 要写成 try(组件.方法(...))")
            row, col = token.start
            line = lines[row - 1]
            lines[row - 1] = line[:col] + TRY_NAME + line[col + 3:]
    return "\n".join(lines)


def parse(text) -> list[dict]:
    """解析表达式，返回语句列表：[{component, instance, method, args, try, call, source}]。空表达式返回 []。
    语法不对抛 ExpressionError。"""
    source = str(text or "").strip().replace("\r\n", "\n").replace("\r", "\n")
    if not source:
        return []
    if len(source) > MAX_LENGTH:
        raise ExpressionError(f"表达式太长（最多 {MAX_LENGTH} 字）")
    try:
        tree = ast.parse(_replace_try(source), mode="exec")
    except SyntaxError as error:
        where = f"第 {error.lineno} 行第 {error.offset} 列" if error.lineno else ""
        raise ExpressionError(f"表达式语法不对{('（' + where + '）') if where else ''}：{error.msg}") from None
    if len(tree.body) > MAX_STATEMENTS:
        raise ExpressionError(f"表达式最多 {MAX_STATEMENTS} 句")
    statements = []
    for index, node in enumerate(tree.body, 1):
        if not isinstance(node, ast.Expr):
            kind = " import" if isinstance(node, (ast.Import, ast.ImportFrom)) else "赋值、控制语句等"
            raise ExpressionError(f"{_where(index)}：只能调用组件方法，不支持{kind}")
        value = node.value
        segment = ast.get_source_segment(source, node) or ""
        if isinstance(value, ast.Call) and isinstance(value.func, ast.Name) and value.func.id == TRY_NAME:
            if value.keywords or len(value.args) != 1:
                raise ExpressionError(f"{_where(index)}：try 里只能放一次调用，写成 try(组件.方法(...))")
            inner = value.args[0]
            if isinstance(inner, ast.Call) and isinstance(inner.func, ast.Name) and inner.func.id == TRY_NAME:
                raise ExpressionError(f"{_where(index)}：try 不能嵌套")
            statement = _call(inner, index, source)
            statement["try"] = True
        else:
            statement = _call(value, index, source)
            statement["try"] = False
        statement["source"] = segment
        statements.append(statement)
    return statements


def missing(statements, mcp) -> list[dict]:
    """当前还没注册的组件方法（晚绑定：保存时只提示，不拒绝）。"""
    return [s for s in statements if mcp is None or not mcp.has_method(s["component"], s["method"])]


def warnings(statements, mcp) -> list[str]:
    out = []
    for statement in missing(statements, mcp):
        name = f"{statement['component']}.{statement['method']}"
        out.append(f"{name} 现在还没有（相应扩展没装或还没提供这个方法）；已保存，等提供了就能执行"
                   + ("，到时之前会跳过这一句" if statement["try"] else "，到时之前执行会出错"))
    return out


def describe(statements, mcp) -> str:
    """给用户看的文字：每句按方法的 describe 模板填参数，多句用「，然后」连起来；
    try 的一句加「（失败就跳过）」；还没注册的方法照原文显示并标「（尚未提供）」。"""
    parts = []
    for statement in statements:
        if mcp is not None and mcp.has_method(statement["component"], statement["method"]):
            text = mcp.describe_call(statement["component"], statement["method"], statement["args"],
                                     statement["instance"])
        else:
            text = f"{statement['call']}（尚未提供）"
        if statement["try"]:
            text += "（失败就跳过）"
        parts.append(text)
    return "，然后".join(parts)


def _clip(text):
    text = str(text)
    return text if len(text) <= RESULT_LIMIT else text[:RESULT_LIMIT] + "…"


def run(statements, mcp, context=None) -> dict:
    """逐句执行。try 的一句出错就跳过；没包 try 的一句出错就停止。
    返回 {"ok", "error", "steps": [{call, ok, result | error, skipped}], "durationMs", "at"}。"""
    started = time.monotonic()
    steps = []
    error = ""
    for index, statement in enumerate(statements, 1):
        call = statement["call"]
        try:
            if mcp is None:
                raise RuntimeError("没有 MCP 扩展，组件方法都不可用")
            result = mcp.call_method(statement["component"], statement["method"], statement["args"],
                                     instance=statement["instance"], context=context)
        except Exception as exc:   # noqa: BLE001 —— 工具的任何异常都要记下来，不能打断调度线程
            message = str(exc) or type(exc).__name__
            if statement["try"]:
                steps.append({"call": call, "ok": False, "skipped": True, "error": _clip(message)})
                continue
            steps.append({"call": call, "ok": False, "skipped": False, "error": _clip(message)})
            error = f"{_where(index)} {call} 出错：{_clip(message)}"
            break
        steps.append({"call": call, "ok": True, "skipped": False, "result": _clip(result)})
    return {"ok": not error, "error": error, "steps": steps,
            "durationMs": max(0, round((time.monotonic() - started) * 1000)),
            "at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def report(outcome) -> str:
    """执行结果的文字版（给 Agent 看、给 schedule_list 看）。"""
    lines = []
    for step in outcome.get("steps", []):
        if step.get("ok"):
            lines.append(f"- {step['call']} → {step.get('result', '')}")
        elif step.get("skipped"):
            lines.append(f"- {step['call']} 失败已跳过：{step.get('error', '')}")
        else:
            lines.append(f"- {step['call']} 出错，后面的不再执行：{step.get('error', '')}")
    return "\n".join(lines)
