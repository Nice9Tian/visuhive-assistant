"""AI 记事本：侧边栏里三个大类 —— 表格、MD、更多（Agent 管理：计划、记忆、授权文件夹）。
计划与记忆由其他 Extension 提供；授权文件夹复用宿主权限单一状态源。

表格（原 main_windows.QtListObj）：本地 task/content.csv。计划表格：本地 task/plan.csv，第一列是状态。文档：本地 task/notebook.md。
用户新建的表和文档：task/sheet_xxxxxx.csv、task/doc_xxxxxx.md，id 就是文件名去掉后缀。
有哪些表和文档记在 task/notebook.json（清单）。
读写这些内容的 AI 工具注册到 MCP 扩展里（文件末尾），对话 Agent 和外部 MCP 客户端都用它们。

content.csv 布局见 task/AGENTS.md：第 1 行「更新时间,<ISO 时间>」，第 2 行表头，第 3 行起是数据。
改单元格、插入、删除都先写本地文件，界面不用等网络。

跨设备同步：登录了 VisuHive 账号时，清单、每张表、每篇文档各是保险箱里的一条，加密后由 VisuHive 账号扩展
（visuhive_account）的同步引擎传上去、拉下来。这里只给它登记适配器（文件后半的 ManifestSync、SheetSync、DocSync），
改了就 cloud.mark_dirty(id)。两台机器都改了同一张表或同一篇文档时，本机那份另存成「冲突副本」，不互相覆盖；
清单按条目合并。那个扩展没加载时，记事本照样只存本机。

推给页面的事件：
  notebook        {"items": [{id, kind, title}]}        清单变了（新建、改名、删除）
  notebook_view   {"id": view_id}                       MCP/其他页面切换了当前分页
  notebook_scroll {"id", "kind", "line", "row"?}        滚到文档/表格指定行并置顶
  notebook_select {"id", "kind", ...}                   选中/高亮文档片段或表格行/单元格
  sheet           某张表的快照（带 name），整表重绘
  sheet_cell      {"sheet", "row", "col", "value"}      改了一格
  doc             {"doc", "text"}                       某篇文档
"""
from __future__ import annotations

import csv
import io
import json
import os
import re
import shutil
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path

import events
import native
import extensions
import ui as host_ui
from registry import UserError, notify, on_startup

HERE = Path(__file__).resolve().parent
# 表格数据是用户数据，不能放在会被更新覆盖的代码目录里
from paths import task_dir, user_data_dir

# CSV 第 1 行的标签：「更新时间,<ISO 时间>」
UPDATE_TIME_LABEL = "更新时间"
DEFAULT_COLS = ["时间", "项目", "备注"]
PLAN_COLS = ["状态", "任务", "时间", "备注"]
PLAN_STATUSES = ["待办", "进行中", "完成", "取消"]
MANIFEST = "notebook.json"
# 每篇文档在本机留多少份历史版本（task/history/<id>/）
DOC_HISTORY_KEEP = 50
KINDS = {"sheet": "表格", "plan": "计划表格", "doc": "Markdown 文档"}
# 每一项给大模型的属性（清单 items[].access）：write 读写（缺省，清单里不写这个键）、read 只读、secret 保密。
# 只约束大模型（MCP 工具、组件方法、AI 对话的系统提示），用户自己在界面上照常读写。约定见 docs/mcp-contract.md 第 3 节。
ACCESS_LEVELS = {"write": "读写", "read": "只读", "secret": "保密"}


def normalize_access(value) -> str:
    value = str(value or "").strip()
    return value if value in ACCESS_LEVELS else "write"


def _with_access(entry: dict, access) -> dict:
    """清单项只在不是读写时带 access 键：老版本和在线 MCP 都按「没写就是读写」读。"""
    access = normalize_access(access)
    if access != "write":
        entry["access"] = access
    return entry


def is_plan_item(item) -> bool:
    """内置核心单例计划表（id == 'plan' 或 kind == 'plan'）禁止归档。"""
    return bool(item) and (str(item.get("id") or "") == "plan" or item.get("kind") == "plan")


def is_archived(item) -> bool:
    """判断清单项是否处于归档状态（内置计划表始终视为未归档）。"""
    return bool(item) and item.get("archived") is True and not is_plan_item(item)


def _with_archived(entry: dict, archived, archived_at=None) -> dict:
    """清单项只在已归档（且非 plan）时写入 archived / archived_at，未归档时不写冗余键。"""
    if archived is True and not is_plan_item(entry):
        entry["archived"] = True
        stamp = str(archived_at or "").strip()
        if stamp:
            entry["archived_at"] = stamp
    return entry
DEFAULT_ITEMS = [{"id": "table", "kind": "sheet", "title": "表格"},
                 {"id": "plan", "kind": "plan", "title": "计划表格"},
                 {"id": "notebook.md", "kind": "doc", "title": "文档"}]
BUILTIN_GROUPS = (
    {"id": "sheet", "title": "表格", "builtin": True},
    {"id": "doc", "title": "MD", "builtin": True},
    {"id": "schedule", "title": "更多", "builtin": True},
)
BUILTIN_GROUP_TITLES = {g["id"]: g["title"] for g in BUILTIN_GROUPS}
# 内置分组以前的默认名：清单里存的还是旧默认名（用户没改过）时按现在的默认名显示
LEGACY_BUILTIN_TITLES = {"schedule": "Agent管理"}


def builtin_group_title(gid: str, title: str) -> str:
    if LEGACY_BUILTIN_TITLES.get(gid) == title:
        return BUILTIN_GROUP_TITLES[gid]
    return title


SPECIAL_VIEWS = {
    "schedule": {"id": "schedule", "kind": "schedule", "title": "Agent 的计划"},
    "agent-memory": {"id": "agent-memory", "kind": "memory", "title": "Agent 记忆"},
    "authorized-folders": {"id": "authorized-folders", "kind": "folders", "title": "授权文件夹"},
}


def default_group_for_kind(kind: str) -> str:
    """按条目类型返回默认分组 id：表格/计划表格归 sheet，文档归 doc。"""
    return "doc" if kind == "doc" else "sheet"


def resolve_task_file_path(file_path):
    """Resolve relative task data files under the local task directory."""
    file_path = os.path.expandvars(os.path.expanduser(str(file_path or "content.csv")))
    root, ext = os.path.splitext(file_path)
    if ext.lower() in ("", ".txt"):
        file_path = root + ".csv"
    if os.path.isabs(file_path):
        return file_path
    return str(task_dir() / file_path)


def keep_backup(path):
    """覆盖本地文件前留一份 .bak。同步判断一旦出错，用户还能自己找回来。"""
    try:
        if os.path.isfile(path) and os.path.getsize(path) > 0:
            shutil.copyfile(path, str(path) + ".bak")
    except OSError as e:
        print(f"备份 {path} 失败（不影响继续）: {e}")


def current_update_time():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def parse_update_time(value):
    """解析清单/表格更新时间，兼容带 Z、带 ±HH:MM 偏移量及历史无时区本地字符串，统一返回 UTC aware datetime。"""
    if not value:
        return None
    text = str(value).strip()
    if not text:
        return None
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.astimezone()
    return dt.astimezone(timezone.utc)


def is_newer_time(left, right):
    left_dt = parse_update_time(left)
    right_dt = parse_update_time(right)
    if left_dt is None:
        return False
    if right_dt is None:
        return True
    return left_dt > right_dt


class CloudLink:
    """记事本和同步引擎之间的一层：登记、标脏、注销。同步本身在 VisuHive 账号扩展（visuhive_account）里；
    那个扩展没加载时这些调用什么都不做，记事本照样只存本机。"""

    @staticmethod
    def _engine():
        try:
            return extensions.module("visuhive_account").sync
        except UserError:
            return None

    def register(self, key, adapter):
        engine = self._engine()
        if engine:
            engine.register(key, adapter, owner="table")   # 本扩展卸下时引擎撤掉这些登记，重新挂上再登记

    def unregister(self, key, delete_remote=False):
        engine = self._engine()
        if engine:
            engine.unregister(key, delete_remote=delete_remote)

    def mark_dirty(self, key):
        engine = self._engine()
        if engine:
            engine.mark_dirty(key)


cloud = CloudLink()


class TaskTable:
    """name 是清单里的 id、界面命令里的 sheet、sheet 事件里的 name；cloud=False 不参加跨设备同步；
    legacy=False 不去找老版本的 content.txt。
    表格格子不再触发到点做事（旧的「写时间就放音乐」已移除），统一用 Agent 的计划任务表达式（如 Music.toggle()）。"""

    def __init__(self, content_file="content.csv", cols=None, name="table", cloud=True, legacy=True,
                 locked_cols=(), fixed_cols=False):
        self.name = name
        # 列由程序定义（计划表格）：不采用文件或同步来的表头，避免脏表头（比如末尾多一个
        # 空列名）传染到其它机器。普通表格用户可以自己加列，所以默认关闭。
        self.fixed_cols = fixed_cols
        self.locked_cols = set(locked_cols)   # 不能删的列（计划表格的状态列）
        self.cloud = cloud
        self.legacy = legacy
        self.content_file = resolve_task_file_path(content_file)
        self.cols = list(cols or DEFAULT_COLS)
        self.rows: list[list[str]] = []
        self.ready = False
        self.lock = threading.RLock()
        self.update_time = ""

    # ---------- 快照与推送 ----------

    def snapshot(self):
        with self.lock:
            return {
                "name": self.name,
                "ready": self.ready,
                "cols": list(self.cols),
                "rows": [list(r) for r in self.rows],
            }

    def publish(self):
        events.emit("sheet", self.snapshot())

    def _normalize(self, rows):
        width = len(self.cols)
        out = []
        for row in rows or []:
            cells = ["" if c is None else str(c) for c in row]
            cells += [""] * (width - len(cells))
            out.append(cells[:width])
        return out

    # ---------- 加载 ----------

    def load_local(self):
        """启动时读本机文件。跨设备同步由同步引擎接着做（SheetSync），这里不碰网络。"""
        data = self.load_from_file()
        with self.lock:
            self.rows = self._normalize(data)
            self.update_time = self._get_local_update_time() or ""
            self.ready = True
        if data:
            print(f"{self.name}: 用本地数据，共 {len(data)} 行")
        else:
            print(f"{self.name}: 本地数据文件不存在或为空")
        self.publish()

    # ---------- 同步 ----------

    def payload(self):
        """交给同步引擎的内容：表头和数据行。"""
        with self.lock:
            return {"cols": list(self.cols), "rows": [list(r) for r in self.rows]}

    def replace(self, cols, rows):
        """用同步来的内容替换本机这张表（列固定的计划表格只换数据行）。覆盖前留一份 .bak。"""
        with self.lock:
            if cols and not self.fixed_cols:
                self.cols = [str(c) for c in cols]
            self.rows = self._normalize(rows)
            self.ready = True
        keep_backup(self.content_file)
        self.save_to_file()
        self.publish()

    def _get_local_update_time(self):
        if not os.path.exists(self.content_file):
            return None
        try:
            with open(self.content_file, 'r', newline='', encoding='utf-8-sig') as f:
                first_row = next(csv.reader(f), [])
            if first_row and first_row[0] == UPDATE_TIME_LABEL and len(first_row) > 1:
                return first_row[1]
        except Exception:
            pass
        return None

    def _parse_sheet_rows(self, rows):
        if not rows:
            return None, None, []

        update_time = None
        start_index = 0
        first_row = rows[0]
        if first_row and first_row[0] == UPDATE_TIME_LABEL:
            update_time = first_row[1] if len(first_row) > 1 else ""
            start_index = 1

        if len(rows) <= start_index:
            return update_time, self.cols, []

        headers = [str(cell) for cell in rows[start_index]]
        data = []
        for row in rows[start_index + 1:]:
            if not any(str(cell).strip() for cell in row):
                continue
            row_data = [str(cell) for cell in row]
            while len(row_data) < len(headers):
                row_data.append("")
            data.append(row_data[:len(headers)])
        return update_time, headers, data

    def load_from_file(self):
        """从文件加载表格数据（兼容旧的 content.txt 制表符格式）"""
        try:
            load_path = self.content_file
            if not os.path.exists(load_path) and self.legacy:
                legacy_paths = []
                root, ext = os.path.splitext(load_path)
                if ext.lower() == ".csv":
                    legacy_paths.append(root + ".txt")
                legacy_paths.append(str(user_data_dir() / "content.txt"))
                legacy_paths.append(str(extensions.REPO_ROOT / "content.txt"))

                found_path = next((path for path in legacy_paths if os.path.exists(path)), None)
                if found_path:
                    load_path = found_path
            if not os.path.exists(load_path):
                print(f"文件 {self.content_file} 不存在，使用默认数据")
                return None

            data = []
            with open(load_path, 'r', newline='', encoding='utf-8-sig') as f:
                if os.path.splitext(load_path)[1].lower() == ".csv":
                    csv_rows = list(csv.reader(f))
                    if csv_rows and csv_rows[0] and csv_rows[0][0] == UPDATE_TIME_LABEL:
                        _, headers, rows = self._parse_sheet_rows(csv_rows)
                        if headers and not self.fixed_cols:
                            self.cols = headers
                    else:
                        rows = csv_rows
                else:
                    rows = (line.rstrip('\n').split('\t') for line in f if line.strip())

                for row_data in rows:
                    if row_data:
                        while len(row_data) < len(self.cols):
                            row_data.append("")
                        data.append(row_data[:len(self.cols)])

            print(f"从 {self.content_file} 加载了 {len(data)} 行数据")
            return data
        except Exception as e:
            print(f"加载文件时出错: {e}")
            return None

    def save_to_file(self, update_time=None):
        """保存表格数据到文件"""
        try:
            with self.lock:
                headers = list(self.cols)
                rows = [list(r) for r in self.rows]
            content_dir = os.path.dirname(self.content_file)
            if content_dir:
                os.makedirs(content_dir, exist_ok=True)

            stamp = update_time or current_update_time()
            with open(self.content_file, 'w', newline='', encoding='utf-8-sig') as f:
                writer = csv.writer(f)
                writer.writerow([UPDATE_TIME_LABEL, stamp])
                writer.writerow(headers)
                writer.writerows(rows)

            self.update_time = stamp
            print(f"数据已保存到 {self.content_file}")
        except Exception as e:
            print(f"保存文件时出错: {e}")

    # ---------- 编辑 ----------

    def _check_ready(self):
        if not self.ready:
            raise UserError("表格还在加载，请稍候")

    def _check_row(self, row):
        self._check_ready()
        if not 0 <= row < len(self.rows):
            raise UserError(f"行号超出范围: {row}")

    def set_cell(self, row, col, value):
        row, col, value = int(row), int(col), str(value)
        with self.lock:
            self._check_row(row)
            if not 0 <= col < len(self.cols):
                raise UserError(f"列号超出范围: {col}")
            self.rows[row][col] = value

        self.save_to_file()
        events.emit("sheet_cell", {"sheet": self.name, "row": row, "col": col, "value": value})

        if self.cloud:
            cloud.mark_dirty(self.name)

    def insert_row(self, index=None, values=None):
        """插入一行（values 不给就是空白行），index 为 None 时追加到末尾。返回新行号。"""
        with self.lock:
            self._check_ready()
            values = self._normalize([values or []])[0]
            row = len(self.rows) if index is None else max(0, min(int(index), len(self.rows)))
            self.rows.insert(row, values)
        self.save_to_file()
        self.publish()

        if self.cloud:
            cloud.mark_dirty(self.name)
        return row

    def delete_row(self, row):
        """只能删空行：行里还有内容时拒绝，免得误删（界面和 AI 工具都一样）。"""
        row = int(row)
        with self.lock:
            self._check_row(row)
            if any(str(c).strip() for c in self.rows[row]):
                raise UserError(f"第 {row + 1} 行还有内容，先清空再删除")
            del self.rows[row]
        self.save_to_file()
        self.publish()

        if self.cloud:
            cloud.mark_dirty(self.name)

    def move_row(self, row, to):
        """把第 row 行整行挪到 to 的位置（挪完它就是第 to 行）。返回新行号。"""
        row, to = int(row), int(to)
        with self.lock:
            self._check_row(row)
            to = max(0, min(to, len(self.rows) - 1))
            if to == row:
                return row
            self.rows.insert(to, self.rows.pop(row))
        self.save_to_file()
        self.publish()
        if self.cloud:
            cloud.mark_dirty(self.name)
        return to

    def swap_cells(self, row, col, row2, col2):
        """两个单元格互换内容。计划表格的状态列只能和状态列互换（状态以外的文字放不进去）。"""
        row, col, row2, col2 = int(row), int(col), int(row2), int(col2)
        with self.lock:
            self._check_row(row)
            self._check_row(row2)
            for c in (col, col2):
                if not 0 <= c < len(self.cols):
                    raise UserError(f"列号超出范围: {c}")
            if (col in self.locked_cols) != (col2 in self.locked_cols):
                raise UserError(f"「{self.cols[col if col in self.locked_cols else col2]}」列只能和同一列的格子互换")
            if (row, col) == (row2, col2):
                return
            a, b = self.rows[row][col], self.rows[row2][col2]
            self.rows[row][col], self.rows[row2][col2] = b, a
        self.save_to_file()
        for r, c, v in ((row, col, b), (row2, col2, a)):
            events.emit("sheet_cell", {"sheet": self.name, "row": r, "col": c, "value": v})
        if self.cloud:
            cloud.mark_dirty(self.name)

    def delete_col(self, col):
        """只能删空列（表头可以有名字）：这一列任何一行有内容都拒绝。"""
        col = int(col)
        with self.lock:
            self._check_ready()
            if not 0 <= col < len(self.cols):
                raise UserError(f"列号超出范围: {col}")
            if col in self.locked_cols:
                raise UserError(f"「{self.cols[col]}」列不能删除")
            if len(self.cols) <= 1:
                raise UserError("至少要留一列")
            filled = [r + 1 for r, row in enumerate(self.rows) if str(row[col]).strip()]
            if filled:
                shown = "、".join(map(str, filled[:5])) + ("……" if len(filled) > 5 else "")
                raise UserError(f"「{self.cols[col] or f'第 {col + 1} 列'}」列还有内容（第 {shown} 行），先清空再删除")
            del self.cols[col]
            for row in self.rows:
                del row[col]
        self.save_to_file()
        self.publish()

        if self.cloud:
            cloud.mark_dirty(self.name)

    def add_col(self, header=""):
        """在末尾新建空白列。返回新列号。"""
        with self.lock:
            self._check_ready()
            if self.fixed_cols:
                raise UserError("计划表格的列是固定的，不能加列")
            self.cols.append(str(header))
            for r in self.rows:
                r.append("")
            col = len(self.cols) - 1
        self.save_to_file()
        self.publish()
        if self.cloud:
            cloud.mark_dirty(self.name)
        return col

    # ---------- 导出 ----------

    def convert_to_llm_text(self, format_type="structured"):
        """
        将表格数据转换为适合LLM使用的文本格式

        format_type: "structured" 结构化（含表头）/ "simple" 逗号分隔 / "json" / "markdown"
        """
        try:
            with self.lock:
                headers = [h if h else f"列{i + 1}" for i, h in enumerate(self.cols)]
                data = []
                for r in self.rows:
                    row_data = [cell.strip() for cell in r]
                    if any(row_data):   # 只添加非空行
                        data.append(row_data)

            if not data:
                return "表格中没有数据"

            if format_type == "structured":
                result = "表格数据:\n\n"
                result += " | ".join(headers) + "\n"
                result += "-" * (len(" | ".join(headers))) + "\n"
                for row in data:
                    result += " | ".join(row) + "\n"
                return result

            elif format_type == "simple":
                result = "表格数据:\n"
                for row in data:
                    result += ", ".join([f"{headers[i]}: {row[i]}" for i in range(len(row)) if row[i]]) + "\n"
                return result

            elif format_type == "json":
                json_data = []
                for row in data:
                    row_dict = {header: row[i] for i, header in enumerate(headers) if i < len(row) and row[i]}
                    if row_dict:
                        json_data.append(row_dict)
                return json.dumps(json_data, ensure_ascii=False, indent=2)

            elif format_type == "markdown":
                result = "## 表格数据\n\n"
                result += "| " + " | ".join(headers) + " |\n"
                result += "| " + " | ".join(["---"] * len(headers)) + " |\n"
                for row in data:
                    result += "| " + " | ".join(row) + " |\n"
                return result

            else:
                return "不支持的格式类型"

        except Exception as e:
            return f"转换数据时出错: {e}"


# ---------- Markdown 文档 ----------

class Doc:
    """一篇 Markdown 文档：本地一个 .md 文件，保险箱里一条（DocSync）。"""

    def __init__(self, name, filename):
        self.name = name
        self.path = task_dir() / filename
        self.lock = threading.Lock()

    def load_local(self):
        """文档每次用到才读文件，启动时没什么要先读的。和 TaskTable 同名，清单里的表和文档好一视同仁。"""

    def text(self):
        try:
            return self.path.read_text(encoding="utf-8")
        except OSError:
            return ""

    def write(self, text):
        """只落盘并推送，不标脏（同步来的内容用它写）。"""
        with self.lock:
            tmp = self.path.with_suffix(".md.tmp")
            tmp.write_bytes(text.encode("utf-8"))   # 原样写，write_text 会把换行转成 CRLF
            os.replace(tmp, self.path)
        events.emit("doc", {"doc": self.name, "text": text})

    def set(self, text):
        self.remember_previous(str(text))
        self.write(str(text))
        cloud.mark_dirty(self.name)

    def replace(self, text):
        """用同步来的内容替换本机这篇。覆盖前留一份 .bak，也进历史版本。"""
        keep_backup(self.path)
        self.remember_previous(str(text))
        self.write(str(text))

    def history_dir(self):
        return task_dir() / "history" / self.name

    def remember_previous(self, new_text):
        """改写之前把旧的一版留在 task/history/<id>/（最多 DOC_HISTORY_KEEP 份，旧的先丢）。
        所见即所得编辑一不小心清掉了内容（比如跨格子删字，浏览器会留下一张空表）、Agent 或同步盖掉了内容，都还能找回来。"""
        old = self.text()
        if not old.strip() or old == new_text:
            return
        folder = self.history_dir()
        try:
            folder.mkdir(parents=True, exist_ok=True)
            (folder / f"{datetime.now():%Y%m%d-%H%M%S-%f}.md").write_bytes(old.encode("utf-8"))
            for stale in sorted(folder.glob("*.md"))[:-DOC_HISTORY_KEEP]:
                stale.unlink(missing_ok=True)
        except OSError as e:
            print(f"{self.name}: 留历史版本失败（不影响保存）: {e}")


# ---------- 清单：有哪些表和文档 ----------

class Notebook:
    """清单 task/notebook.json：items（顺序即侧边栏顺序）、groups（分组）和 deleted（删掉的 id，别的机器上还有也不再带上）。
    清单本身也是保险箱里的一条（ManifestSync），两台机器新建、改名、删除、分组都能对上。"""

    def __init__(self):
        self.lock = threading.RLock()
        self.items: list[dict] = []
        self.groups: list[dict] = []
        self.builtin_titles: dict[str, str] = dict(BUILTIN_GROUP_TITLES)
        self.deleted: list[str] = []
        self.deleted_groups: list[str] = []
        self.update_time = ""
        self.sheets: dict[str, TaskTable] = {}
        self.docs: dict[str, Doc] = {}

    @property
    def path(self):
        return task_dir() / MANIFEST

    def all_groups(self) -> list[dict]:
        """全部侧栏持久分组：内置「表格」「MD」在前，自定义分组居中，内置「更多」（Agent 管理）固定在最后。"""
        with self.lock:
            front = [
                {"id": "sheet", "title": self.builtin_titles.get("sheet", "表格"), "builtin": True},
                {"id": "doc", "title": self.builtin_titles.get("doc", "MD"), "builtin": True},
            ]
            custom = [{"id": g["id"], "title": g["title"], "builtin": False} for g in self.groups]
            tail = [
                {"id": "schedule", "title": self.builtin_titles.get("schedule", BUILTIN_GROUP_TITLES["schedule"]), "builtin": True},
            ]
            return front + custom + tail

    def _file_group_ids(self) -> set[str]:
        return {"sheet", "doc"} | {g["id"] for g in self.groups}

    # ----- 读写清单 -----

    def load_local(self):
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError("清单不是对象")
        except (OSError, ValueError):
            data = {}
        self._adopt_dict(data)

    def _adopt_dict(self, data: dict):
        """把一份清单（本机文件或同步来的）整理好装进来：认不得的项、分组丢掉，分组不对的项回默认分组。"""
        items = [i for i in data.get("items", []) if isinstance(i, dict) and i.get("id") and i.get("kind") in KINDS]
        raw_groups = data.get("groups", []) if isinstance(data.get("groups"), list) else []
        deleted = [str(d) for d in data.get("deleted", [])]
        deleted_groups = [str(d) for d in data.get("deleted_groups", [])]
        self.update_time = str(data.get("update_time", ""))
        if not items and not deleted:
            items = [dict(i) for i in DEFAULT_ITEMS]
        builtin_titles = dict(BUILTIN_GROUP_TITLES)
        custom_groups = []
        seen_ids = set(BUILTIN_GROUP_TITLES) | {"hub", "agent"} | set(deleted_groups)
        for g in raw_groups:
            if not isinstance(g, dict):
                continue
            gid = str(g.get("id") or "").strip()
            title = str(g.get("title") or "").strip()[:40]
            if not gid or not title:
                continue
            if gid in BUILTIN_GROUP_TITLES:
                builtin_titles[gid] = builtin_group_title(gid, title)
                continue
            if gid in seen_ids:
                continue
            seen_ids.add(gid)
            custom_groups.append({"id": gid, "title": title, "builtin": False})
        with self.lock:
            self.builtin_titles = builtin_titles
            self.groups = custom_groups
            self.deleted_groups = deleted_groups
            valid_groups = self._file_group_ids()
            normalized_items = []
            for i in items:
                kind = i["kind"]
                grp = str(i.get("group") or "").strip()
                if grp not in valid_groups:
                    grp = default_group_for_kind(kind)
                normalized_items.append(_with_archived(_with_access({
                    "id": str(i["id"]),
                    "kind": kind,
                    "title": str(i.get("title") or i["id"])[:40],
                    "group": grp,
                }, i.get("access")), i.get("archived"), i.get("archived_at")))
            self.items = normalized_items
            self.deleted = deleted

    def save(self, stamp=None, publish=True):
        with self.lock:
            self.update_time = stamp or current_update_time()
            data = self.manifest_payload()
            tmp = self.path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp, self.path)
        if publish:
            events.emit("notebook", self.public())

    def public(self):
        with self.lock:
            return {
                "items": [dict(i) for i in self.items],
                "groups": self.all_groups(),
            }

    # ----- 同步（ManifestSync 调这几个） -----

    def manifest_payload(self) -> dict:
        with self.lock:
            return {
                "update_time": self.update_time,
                "items": [dict(i) for i in self.items],
                "groups": self.all_groups(),
                "deleted": list(self.deleted),
                "deleted_groups": list(self.deleted_groups),
            }

    def adopt_manifest(self, payload: dict):
        """同步来的清单替换本机的：多出来的表和文档建出来（读本机已有的文件），没有了的删掉（留 .bak）。"""
        global table, plan
        with self.lock:
            before = {i["id"] for i in self.items}
            self._adopt_dict(payload)
            after = [dict(i) for i in self.items]
        for iid in before - {i["id"] for i in after}:
            cloud.unregister(iid)
            self._discard(iid)
        for item in after:
            if item["id"] in self.sheets or item["id"] in self.docs:
                continue
            self.make(item).load_local()
            self.attach(item["id"])
        table = self.sheets.get("table")
        plan = self.sheets.get("plan")
        self.save(stamp=self.update_time or None)

    def attach(self, iid):
        """开始同步这一项。要等它读完本机文件再登记，不然引擎会把还没读进来的空表当成本机内容。"""
        if iid in self.sheets:
            cloud.register(iid, SheetSync(iid))
        elif iid in self.docs:
            cloud.register(iid, DocSync(iid))

    def conflict_copy(self, iid, payload: dict):
        """两台机器都改了同一项：本机这份另存成一项「冲突副本」，原来那项用别的机器的。"""
        item = self.item(iid)
        if item is None:
            return None
        suffix = f"（冲突副本 {datetime.now():%m-%d %H:%M}）"
        title = item["title"][:40 - len(suffix)] + suffix
        # 副本沿用原来那项的属性：保密的副本也得保密，不然冲突一次大模型就看得到了
        copy = self.add(item["kind"], title, item["group"], access=item.get("access"))
        if item["kind"] == "doc":
            self.docs[copy["id"]].replace(payload.get("text", ""))
        else:
            self.sheets[copy["id"]].replace(payload.get("cols") or [], payload.get("rows") or [])
        cloud.mark_dirty(copy["id"])
        notify(f"「{item['title']}」在另一台电脑上也改过。那边的改动已经放进原来这一项，"
               f"你这台的改动另存成了「{title}」。", title="AI 记事本", level="warning")
        return copy

    def _discard(self, iid):
        """本机不再有这一项：去掉对象，删文件前留一份 .bak。"""
        global table, plan
        obj = self.sheets.pop(iid, None) or self.docs.pop(iid, None)
        if obj is table:
            table = None
        if obj is plan:
            plan = None
        path = getattr(obj, "content_file", None) or getattr(obj, "path", None)
        if path:
            keep_backup(path)
            try:
                os.remove(path)
            except OSError:
                pass

    # ----- 对象 -----

    def item(self, iid):
        with self.lock:
            for i in self.items:
                if i["id"] == iid:
                    return dict(i)
        return None

    def title(self, iid):
        i = self.item(iid)
        return i["title"] if i else iid

    def access(self, iid) -> str:
        """这一项给大模型的属性（write / read / secret）；不是清单里的项（Agent 管理页等）按读写算。"""
        i = self.item(str(iid))
        return normalize_access(i.get("access")) if i else "write"

    def make(self, item):
        """按清单项建对象。已建过的直接返回。登记同步另外调 attach()（要等读完本机文件）。"""
        iid, kind = item["id"], item["kind"]
        if kind == "doc":
            if iid not in self.docs:
                self.docs[iid] = Doc(iid, iid if iid.endswith(".md") else f"{iid}.md")
            return self.docs[iid]
        if iid not in self.sheets:
            plan = kind == "plan"
            filename = {"table": "content.csv", "plan": "plan.csv"}.get(iid, f"{iid}.csv")
            self.sheets[iid] = TaskTable(filename, PLAN_COLS if plan else DEFAULT_COLS, name=iid, cloud=True,
                                         legacy=(iid == "table"),
                                         locked_cols=(0,) if plan else (), fixed_cols=plan)
        return self.sheets[iid]

    def sheet(self, iid) -> TaskTable:
        t = self.sheets.get(str(iid))
        if t is None:
            have = "、".join(f"{i['id']}={i['title']}" for i in self.items if i["kind"] != "doc")
            raise UserError(f"没有这张表：{iid}（现有：{have}）")
        return t

    def doc(self, iid) -> Doc:
        d = self.docs.get(str(iid))
        if d is None:
            have = "、".join(f"{i['id']}={i['title']}" for i in self.items if i["kind"] == "doc")
            raise UserError(f"没有这篇文档：{iid}（现有：{have}）")
        return d

    # ----- 新建、改名、删除、分组与移动 -----

    def add(self, kind, title, group="", access=None):
        if kind not in KINDS:
            raise UserError("类型只能是 sheet（表格）、plan（计划表格）或 doc（文档）")
        title = str(title or "").strip()[:40] or KINDS[kind]
        group = str(group or "").strip()
        with self.lock:
            if group:
                if group in ("schedule", "agent", "hub") or group not in self._file_group_ids():
                    raise UserError(f"没有这个分组：{group}")
            else:
                group = default_group_for_kind(kind)
            iid = f"{'doc' if kind == 'doc' else 'sheet'}_{uuid.uuid4().hex[:6]}"
            item = _with_access({"id": iid, "kind": kind, "title": title, "group": group}, access)
            self.items.append(item)
            self.deleted = [d for d in self.deleted if d != iid]
        obj = self.make(item)
        if isinstance(obj, TaskTable):
            obj.load_local()
            obj.save_to_file()
        else:
            obj.write("")
        self.attach(iid)
        self.save()
        cloud.mark_dirty(iid)
        cloud.mark_dirty(MANIFEST)
        return item

    def rename(self, iid, title):
        title = str(title or "").strip()[:40]
        if not title:
            raise UserError("名字不能为空")
        with self.lock:
            item = next((i for i in self.items if i["id"] == iid), None)
            if item is None:
                raise UserError(f"没有这一项：{iid}")
            item["title"] = title
        self.save()
        cloud.mark_dirty(MANIFEST)
        return dict(item)

    def set_access(self, iid, access):
        """改一项给大模型的属性。跟名字一样记在清单里，同步到别的机器。"""
        access = str(access or "").strip()
        if access not in ACCESS_LEVELS:
            raise UserError("属性只能是 write（读写）、read（只读）或 secret（保密）")
        with self.lock:
            item = next((i for i in self.items if i["id"] == str(iid)), None)
            if item is None:
                raise UserError(f"没有这一项：{iid}")
            item.pop("access", None)
            _with_access(item, access)
            result = dict(item)
        self.save()
        cloud.mark_dirty(MANIFEST)
        return result

    def archive_item(self, iid):
        """归档一项文档或普通表格（保留原分组与底层文件/历史版本，不写入 deleted；内置 plan 禁止归档）。"""
        iid = str(iid or "").strip()
        with self.lock:
            item = next((i for i in self.items if i["id"] == iid), None)
            if item is None:
                raise UserError(f"没有这一项：{iid}")
            if is_plan_item(item):
                raise UserError("内置计划表格（plan）不能归档")
            if is_archived(item):
                return dict(item)
            item["archived"] = True
            item["archived_at"] = current_update_time()
            result = dict(item)
        self.save()
        cloud.mark_dirty(MANIFEST)
        return result

    def unarchive_item(self, iid):
        """取消归档并无损恢复至原分组（若原自定义分组已被删除，回退到对应类型默认分组）。"""
        iid = str(iid or "").strip()
        with self.lock:
            item = next((i for i in self.items if i["id"] == iid), None)
            if item is None:
                raise UserError(f"没有这一项：{iid}")
            if item.get("group") not in self._file_group_ids():
                item["group"] = default_group_for_kind(item["kind"])
            if not is_archived(item):
                return dict(item)
            item.pop("archived", None)
            item.pop("archived_at", None)
            result = dict(item)
        self.save()
        cloud.mark_dirty(MANIFEST)
        return result

    def remove(self, iid):
        iid = str(iid)
        with self.lock:
            item = next((i for i in self.items if i["id"] == iid), None)
            if item is None:
                raise UserError(f"没有这一项：{iid}")
            self.items = [i for i in self.items if i["id"] != iid]
            if iid not in self.deleted:
                self.deleted.append(iid)
        # 保险箱里那份也删掉；别的机器从清单的 deleted 知道它没了
        cloud.unregister(iid, delete_remote=True)
        self._discard(iid)
        self.save()
        cloud.mark_dirty(MANIFEST)
        return item

    def add_group(self, title):
        title = str(title or "").strip()[:40]
        if not title:
            raise UserError("分组名字不能为空")
        with self.lock:
            if any(g["title"] == title for g in self.all_groups()):
                raise UserError(f"分组「{title}」已存在")
            gid = f"group_{uuid.uuid4().hex[:6]}"
            while gid in self._file_group_ids() or gid in BUILTIN_GROUP_TITLES:
                gid = f"group_{uuid.uuid4().hex[:6]}"
            group = {"id": gid, "title": title, "builtin": False}
            self.groups.append(group)
            self.deleted_groups = [d for d in self.deleted_groups if d != gid]
        self.save()
        cloud.mark_dirty(MANIFEST)
        return dict(group)

    def rename_group(self, gid, title):
        gid = str(gid or "").strip()
        if gid == "agent":
            gid = "schedule"
        title = str(title or "").strip()[:40]
        if not title:
            raise UserError("分组名字不能为空")
        with self.lock:
            all_g = self.all_groups()
            target = next((g for g in all_g if g["id"] == gid), None)
            if target is None:
                raise UserError(f"没有这个分组：{gid}")
            if any(g["title"] == title for g in all_g):
                raise UserError(f"分组「{title}」已存在")
            if gid in self.builtin_titles:
                self.builtin_titles[gid] = title
                updated = {"id": gid, "title": title, "builtin": True}
            else:
                for g in self.groups:
                    if g["id"] == gid:
                        g["title"] = title
                        updated = dict(g)
                        break
        self.save()
        cloud.mark_dirty(MANIFEST)
        return updated

    def remove_group(self, gid):
        gid = str(gid or "").strip()
        if gid in BUILTIN_GROUP_TITLES or gid in ("agent", "hub"):
            raise UserError("内置分组不能删除")
        with self.lock:
            target = next((g for g in self.groups if g["id"] == gid), None)
            if target is None:
                raise UserError(f"没有这个分组：{gid}")
            self.groups = [g for g in self.groups if g["id"] != gid]
            if gid not in self.deleted_groups:
                self.deleted_groups.append(gid)
            for item in self.items:
                if item.get("group") == gid:
                    item["group"] = default_group_for_kind(item["kind"])
        self.save()
        cloud.mark_dirty(MANIFEST)
        return dict(target)

    def move_item(self, iid, group_id):
        iid = str(iid or "").strip()
        group_id = str(group_id or "").strip()
        if not group_id:
            raise UserError("分组不能为空")
        if group_id in ("schedule", "agent", "hub"):
            raise UserError("不能把文件移到这个分组")
        with self.lock:
            item = next((i for i in self.items if i["id"] == iid), None)
            if item is None:
                raise UserError(f"没有这一项：{iid}")
            if group_id not in self._file_group_ids():
                raise UserError(f"没有这个分组：{group_id}")
            item["group"] = group_id
            result = dict(item)
        self.save()
        cloud.mark_dirty(MANIFEST)
        return result

    def group_title(self, gid):
        return next((g["title"] for g in self.all_groups() if g["id"] == gid), gid)





notebook = Notebook()
# 默认的「表格」：「讲述」和「定时播报」按钮会把它的内容交给 AI 讲（AI 语音扩展通过 extensions.module("table").table 拿到它）。
# 它和别的表一样可以删除，删了就是 None，讲述照常进行、只是没有表格数据。开机启动播报读的是 Agent 记忆，不读它。
table: TaskTable = None   # type: ignore  启动加载时赋值
plan: TaskTable = None    # type: ignore


# ---------- 同步适配器（接口见 visuhive_account 扩展的 vh_sync.py 文件头） ----------

class ManifestSync:
    """清单：两边都改了就按条目合并（merge_manifests），不出冲突副本。最先处理，新的表和文档才登记得上。"""
    order = 0

    def export(self):
        return notebook.manifest_payload()

    def apply(self, payload):
        notebook.adopt_manifest(payload)

    def resolve(self, local, remote):
        return merge_manifests(local, remote)

    def is_empty(self, payload):
        return False

    def on_remote_deleted(self):
        return False


class _ItemSync:
    """一张表或一篇文档：两边都改了，本机那份另存成冲突副本，原来那项用别的机器的。"""
    order = 10

    def __init__(self, iid):
        self.iid = iid

    def resolve(self, local, remote):
        notebook.conflict_copy(self.iid, local)
        return remote

    def on_remote_deleted(self):
        """保险箱里这一条被删了，清单里却没记它删了：不跟着删本机的，把本机那份传回去。
        正常的删除都走清单（清单先处理，这一项早就注销了），只剩清单和保险箱对不上的情况会走到这里，
        这时宁可多留一份，也不凭一条墓碑删掉用户的东西。"""
        return False


class SheetSync(_ItemSync):
    def export(self):
        t = notebook.sheets.get(self.iid)
        return t.payload() if t else {"cols": [], "rows": []}

    def apply(self, payload):
        t = notebook.sheets.get(self.iid)
        if t:
            t.replace(payload.get("cols") or [], payload.get("rows") or [])

    def is_empty(self, payload):
        return not any(str(c).strip() for row in payload.get("rows") or [] for c in row)


class DocSync(_ItemSync):
    def export(self):
        d = notebook.docs.get(self.iid)
        return {"text": d.text() if d else ""}

    def apply(self, payload):
        d = notebook.docs.get(self.iid)
        if d:
            d.replace(payload.get("text", ""))

    def is_empty(self, payload):
        return not str(payload.get("text", "")).strip()


def merge_manifests(local: dict, remote: dict) -> dict:
    """两台机器都改过清单时合并：两边都有的项和分组，名字、归属、属性（access）取清单更新时间较新的一边；
    只有一边有的补上，除非另一边删了它（deleted 两边取并集，删掉的不会被另一边带回来）。"""
    remote_newer = is_newer_time(remote.get("update_time"), local.get("update_time"))
    newer, older = (remote, local) if remote_newer else (local, remote)
    deleted = sorted(set(map(str, local.get("deleted", []))) | set(map(str, remote.get("deleted", []))))
    deleted_groups = sorted(set(map(str, local.get("deleted_groups", []))) | set(map(str, remote.get("deleted_groups", []))))

    def groups_of(manifest):
        return [g for g in manifest.get("groups", []) if isinstance(g, dict) and str(g.get("id") or "").strip() and str(g.get("title") or "").strip()]

    def items_of(manifest):
        return [i for i in manifest.get("items", []) if isinstance(i, dict) and i.get("id") and i.get("kind") in KINDS]

    builtin = {}
    for g in groups_of(older) + groups_of(newer):       # 较新的一边后写，盖过较旧的
        gid = str(g["id"]).strip()
        if gid in BUILTIN_GROUP_TITLES:
            builtin[gid] = builtin_group_title(gid, str(g["title"]).strip()[:40])
    custom = {}
    for g in groups_of(newer) + groups_of(older):       # 较新的一边先写，名字和顺序以它为准
        gid = str(g["id"]).strip()
        if gid in BUILTIN_GROUP_TITLES or gid in ("hub", "agent") or gid in deleted_groups or gid in custom:
            continue
        custom[gid] = str(g["title"]).strip()[:40]
    groups = [{"id": gid, "title": builtin.get(gid, BUILTIN_GROUP_TITLES[gid]), "builtin": True} for gid in ("sheet", "doc")]
    groups += [{"id": gid, "title": title, "builtin": False} for gid, title in custom.items()]
    groups.append({"id": "schedule", "title": builtin.get("schedule", BUILTIN_GROUP_TITLES["schedule"]), "builtin": True})

    valid_groups = {"sheet", "doc"} | set(custom)
    newer_by = {str(i["id"]): i for i in items_of(newer)}
    older_by = {str(i["id"]): i for i in items_of(older)}
    items = []
    for iid in list(newer_by) + [i for i in older_by if i not in newer_by]:
        if iid in deleted:
            continue
        pick = newer_by.get(iid) or older_by[iid]
        other = older_by.get(iid) if iid in newer_by else None
        group = str(pick.get("group") or (other or {}).get("group") or "").strip()
        if group not in valid_groups:
            group = default_group_for_kind(pick["kind"])
        # 属性、归档状态和名字一样取较新的一边（未归档时不写冗余 archived=False）
        items.append(_with_archived(
            _with_access({"id": iid, "kind": pick["kind"], "title": str(pick.get("title") or iid)[:40], "group": group},
                         pick.get("access")),
            pick.get("archived"),
            pick.get("archived_at"),
        ))
    return {"update_time": current_update_time(), "items": items, "groups": groups,
            "deleted": deleted, "deleted_groups": deleted_groups}


def _sheet(sheet):
    return notebook.sheet(sheet)


def item_title(iid):
    """给别的扩展用：某一项的名字（AI 对话的系统提示里说用户在看哪一项）。"""
    if str(iid) in SPECIAL_VIEWS:
        return SPECIAL_VIEWS[str(iid)]["title"]
    if notebook.access(iid) == "secret":
        return SECRET_VIEW_TITLE   # 用户在看保密的一项：系统提示里不出现它的名字
    return notebook.title(iid)


# ---------- 给大模型的属性约束（保密 / 只读）----------
# 只用在 MCP 工具和组件方法里（大模型走的路）；界面命令（用户自己操作）不经过这里。

SECRET_VIEW_TITLE = "一项保密内容"


def ai_visible_items(include_archived=False, archived_only=False):
    """大模型看得到的清单项：始终去掉保密的；默认排除已归档项，可按需包含或仅列归档项。"""
    visible = [i for i in notebook.public()["items"] if normalize_access(i.get("access")) != "secret"]
    if archived_only:
        return [i for i in visible if is_archived(i)]
    if include_archived:
        return visible
    return [i for i in visible if not is_archived(i)]


def _ai_item(iid, kinds, noun, write=False):
    """大模型要用的一项：保密的当作没有（和不存在的报一样的错，不露出它在）；只读的不许写。"""
    iid = str(iid)
    item = notebook.item(iid)
    if item is None or item["kind"] not in kinds or normalize_access(item.get("access")) == "secret":
        have = "、".join(f"{i['id']}={i['title']}" for i in ai_visible_items() if i["kind"] in kinds)
        raise UserError(f"没有这{noun}：{iid}（现有：{have}）")
    if write and normalize_access(item.get("access")) == "read":
        raise UserError(f"「{item['title']}」是只读的，不能改（用户把这一项设成了只读；要改得用户在记事本侧边栏右键「属性」改回读写）")
    return item


def ai_sheet(iid, write=False) -> TaskTable:
    return notebook.sheet(_ai_item(iid, ("sheet", "plan"), "张表", write)["id"])


def ai_doc(iid, write=False) -> Doc:
    return notebook.doc(_ai_item(iid, ("doc",), "篇文档", write)["id"])


def ai_table():
    """给讲述用的默认「表格」：标了保密或已归档就不交给大模型（当作没有表格数据）。"""
    if table is None or notebook.access(table.name) == "secret" or is_archived(notebook.item(table.name)):
        return None
    return table


@on_startup
def load_table():
    """读本机的清单、表和文档，再把它们登记给同步引擎（登录了 VisuHive 账号才真的同步）。
    先全部读完再登记：引擎拿到的必须是本机真实的内容，不能是还没读进来的空表。"""
    global table, plan
    notebook.load_local()
    for item in list(notebook.items):
        notebook.make(item).load_local()
    # 用户删掉了就不再自动建回来（以前删不掉，这里会补一张空表）
    table = notebook.sheets.get("table")
    plan = notebook.sheets.get("plan")
    notebook.save(stamp=notebook.update_time or None)
    for item in list(notebook.items):
        notebook.attach(item["id"])
    cloud.register(MANIFEST, ManifestSync())


# ---------- 界面命令 ----------

def notebook_items():
    return notebook.public()


def notebook_views():
    """可显示的全部侧栏分页，包括 Agent 管理的虚拟页。"""
    return {"items": notebook.public()["items"] + [dict(item) for item in SPECIAL_VIEWS.values()]}


def _view(view_id, ai=False):
    """ai=True：大模型在找分页，保密的项当作没有（允许按明确 id 访问非保密已归档项）。"""
    view_id = str(view_id or "").strip()
    items = ai_visible_items(include_archived=True) if ai else notebook.public()["items"]
    item = next((item for item in items if item["id"] == view_id), None)
    item = item or SPECIAL_VIEWS.get(view_id)
    if item is None:
        choices = [entry["id"] for entry in items] + list(SPECIAL_VIEWS)
        raise UserError(f"没有这个记事本分页：{view_id}。可选：{'、'.join(choices)}")
    return dict(item)


def _positive_line(value, label="行号"):
    if isinstance(value, bool):
        raise UserError(f"{label}要填数字（从 1 开始，和读出来的行号一致）")
    try:
        num = int(value)
    except (TypeError, ValueError):
        raise UserError(f"{label}要填数字（从 1 开始，和读出来的行号一致）")
    if num < 1:
        raise UserError(f"{label} {num} 超出范围（从 1 开始）")
    return num


def _doc_lines(doc_id, title=""):
    text = notebook.doc(doc_id).text()
    lines = text.splitlines()
    if not lines:
        raise UserError(f"文档「{title or doc_id}」是空的，没有可定位的行")
    return lines


def notebook_show(id="", line=None, row=None):
    """切换所有已打开主页面的 AI 记事本侧栏，并持久化选择；给 line/row 时滚到该行并置顶。"""
    return _show(id, line, row)


def _show(id="", line=None, row=None, ai=False):
    item = _view(id, ai=ai)
    has_line = line is not None and line != ""
    has_row = row is not None and row != ""
    if has_line and has_row and _positive_line(line) != _positive_line(row):
        raise UserError("line 和 row 不能填不同的行号")
    target_line = line if has_line else (row if has_row else None)
    if target_line is None:
        host_ui.notebook_view_set(item["id"])
        return item

    line_no = _positive_line(target_line)
    if item["kind"] == "doc":
        lines = _doc_lines(item["id"], item["title"])
        if line_no > len(lines):
            raise UserError(f"行号 {line_no} 超出范围，文档「{item['title']}」现在有 {len(lines)} 行")
        host_ui.notebook_view_set(item["id"])
        payload = {"id": item["id"], "kind": "doc", "line": line_no, "text": lines[line_no - 1]}
        events.emit("notebook_scroll", payload)
        return {**item, "line": line_no, "text": lines[line_no - 1]}
    if item["kind"] in ("sheet", "plan"):
        t = _sheet(item["id"])
        r = _row_index(t, line_no)
        host_ui.notebook_view_set(item["id"])
        payload = {"id": item["id"], "kind": item["kind"], "line": r + 1, "row": r + 1}
        events.emit("notebook_scroll", payload)
        return {**item, "line": r + 1, "row": r + 1}
    raise UserError(f"分页「{item['title']}」（{item['id']}）不支持按行滚动定位")


def notebook_select(id="", line=None, start_line=None, end_line=None, text=None, row=None, column=None, ai=False):
    """在记事本的文档或表格中选中/高亮指定内容，并切换到该条目。ai=True 时保密的项当作没有。"""
    item = _view(id, ai=ai)
    has_line = line is not None and line != ""
    has_start = start_line is not None and start_line != ""
    has_end = end_line is not None and end_line != ""
    has_row = row is not None and row != ""
    has_col = column is not None and str(column).strip() != ""
    needle = str(text).replace("\r\n", "\n").replace("\r", "\n") if (text is not None and str(text) != "") else ""

    if item["kind"] == "doc":
        if has_end and not (has_start or has_line or has_row):
            raise UserError("指定 end_line 时请同时提供 start_line（或 line）")
        raw_start = start_line if has_start else (line if has_line else (row if has_row else None))
        raw_end = end_line if has_end else raw_start
        if raw_start is None and not needle:
            raise UserError("选中文档内容需要提供行号（line / start_line）或匹配文本（text）")
        lines = _doc_lines(item["id"], item["title"])
        if raw_start is not None:
            s_line = _positive_line(raw_start, "起始行号" if has_start else "行号")
            e_line = _positive_line(raw_end, "结束行号" if has_end else "行号")
            if s_line > len(lines):
                raise UserError(f"行号 {s_line} 超出范围，文档「{item['title']}」现在有 {len(lines)} 行")
            if e_line > len(lines):
                raise UserError(f"行号 {e_line} 超出范围，文档「{item['title']}」现在有 {len(lines)} 行")
            if s_line > e_line:
                raise UserError(f"起始行号 {s_line} 不能大于结束行号 {e_line}")
            segment = "\n".join(lines[s_line - 1 : e_line])
            if needle:
                if needle not in segment:
                    raise UserError(f"文档「{item['title']}」第 {s_line}–{e_line} 行中找不到文本：{needle}")
                matched = needle
            else:
                matched = segment
        else:
            full_text = "\n".join(lines)
            pos = full_text.find(needle)
            if pos < 0:
                raise UserError(f"文档「{item['title']}」中找不到文本：{needle}")
            end_pos = pos + len(needle)
            s_line = full_text.count("\n", 0, pos) + 1
            e_line = full_text.count("\n", 0, max(pos, end_pos - 1)) + 1
            matched = needle
        host_ui.notebook_view_set(item["id"])
        payload = {
            "id": item["id"],
            "kind": "doc",
            "start_line": s_line,
            "end_line": e_line,
            "text": matched,
            "match_text": needle or None,
        }
        events.emit("notebook_select", payload)
        return {**item, **payload}

    if item["kind"] in ("sheet", "plan"):
        t = _sheet(item["id"])
        col_idx = _col_index(t, column) if has_col else None
        col_name = t.cols[col_idx] if col_idx is not None else None
        if has_end and not (has_start or has_row or has_line):
            raise UserError("指定 end_line 时请同时提供 row 或 start_line")
        raw_start = row if has_row else (start_line if has_start else (line if has_line else None))
        raw_end = end_line if has_end else raw_start
        if raw_start is None and not needle:
            raise UserError("选中表格内容需要提供行号（row / line）或匹配文本（text）")
        if raw_start is not None:
            r_start = _row_index(t, raw_start)
            r_end = _row_index(t, raw_end)
            if r_start > r_end:
                raise UserError(f"起始行号 {r_start + 1} 不能大于结束行号 {r_end + 1}")
            if needle:
                found = None
                cols_range = [col_idx] if col_idx is not None else list(range(len(t.cols)))
                for r_i in range(r_start, r_end + 1):
                    for c_i in cols_range:
                        if needle in str(t.rows[r_i][c_i]):
                            found = (r_i, c_i)
                            break
                    if found is not None:
                        break
                if found is None:
                    raise UserError(f"表格「{item['title']}」指定范围中找不到文本：{needle}")
                r_start = r_end = found[0]
                if col_idx is None:
                    col_idx = found[1]
                    col_name = t.cols[col_idx]
        else:
            found = None
            cols_range = [col_idx] if col_idx is not None else list(range(len(t.cols)))
            for r_i, r_vals in enumerate(t.rows):
                for c_i in cols_range:
                    if needle in str(r_vals[c_i]):
                        found = (r_i, c_i)
                        break
                if found is not None:
                    break
            if found is None:
                raise UserError(f"表格「{item['title']}」中找不到文本：{needle}")
            r_start = r_end = found[0]
            if col_idx is None:
                col_idx = found[1]
                col_name = t.cols[col_idx]
        value = t.rows[r_start][col_idx] if col_idx is not None else list(t.rows[r_start])
        host_ui.notebook_view_set(item["id"])
        payload = {
            "id": item["id"],
            "kind": item["kind"],
            "row": r_start + 1,
            "start_row": r_start + 1,
            "end_row": r_end + 1,
            "col": col_idx,
            "column": col_name,
            "value": value,
        }
        events.emit("notebook_select", payload)
        return {**item, **payload}

    raise UserError(f"分页「{item['title']}」（{item['id']}）不支持内容选中")


def notebook_current_view():
    view_id = host_ui.ui_settings_get().get("notebook_view", "")
    try:
        return _view(view_id)
    except UserError:
        # 还没选过（宿主默认空），或记着的页被删了（包括默认的「表格」）：退到第一项，一项都没有就是 Agent 的计划
        items = notebook.public()["items"]
        return _view(items[0]["id"] if items else next(iter(SPECIAL_VIEWS)))


def notebook_add(kind="sheet", title="", group=""):
    return notebook.add(kind, title, group=group)


def notebook_rename(id="", title=""):
    return notebook.rename(str(id), title)


def notebook_delete(id=""):
    return notebook.remove(str(id))


def notebook_groups():
    return {"groups": notebook.all_groups()}


def notebook_group_add(title=""):
    return notebook.add_group(title)


def notebook_group_rename(id="", title=""):
    return notebook.rename_group(str(id), title)


def notebook_group_delete(id=""):
    return notebook.remove_group(str(id))


def notebook_move(id="", group=""):
    return notebook.move_item(str(id), str(group))


def notebook_set_access(id="", access="write"):
    """侧边栏右键「属性」：读写 / 只读 / 保密（只约束大模型）。"""
    return notebook.set_access(str(id), access)


def notebook_archive(id=""):
    """侧边栏右键「归档」：将普通表格或文档移入归档箱（保留原分组，plan 不可归档）。"""
    return notebook.archive_item(str(id))


def notebook_unarchive(id=""):
    """侧边栏右键「取消归档（恢复至原分组）」。"""
    return notebook.unarchive_item(str(id))


def table_get(sheet="table"):
    return _sheet(sheet).snapshot()


def table_set_cell(row, col, value, sheet="table"):
    _sheet(sheet).set_cell(row, col, value)


def table_insert_row(index=None, sheet="table"):
    return _sheet(sheet).insert_row(index)


def table_delete_row(row, sheet="table"):
    _sheet(sheet).delete_row(row)


def table_delete_col(col, sheet="table"):
    _sheet(sheet).delete_col(col)


def table_add_col(header="", sheet="table"):
    return _sheet(sheet).add_col(header)


def table_move_row(row, to, sheet="table"):
    return _sheet(sheet).move_row(row, to)


def table_swap_cells(row, col, row2, col2, sheet="table"):
    _sheet(sheet).swap_cells(row, col, row2, col2)


def table_convert_to_llm():
    """转换为 LLM 格式并复制到剪贴板，返回转换后的文本。"""
    llm_text = table.convert_to_llm_text("structured")
    native.set_clipboard(llm_text)
    return llm_text


def doc_get(doc="notebook.md"):
    return {"doc": doc, "text": notebook.doc(doc).text()}


def doc_set(text="", doc="notebook.md"):
    notebook.doc(doc).set(str(text))


# ---------- 导出 ----------

def _file_name(title):
    """清单里的名字当默认文件名：去掉 Windows 文件名里不能用的字符。"""
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", str(title)).strip(" .")
    return name[:80] or "导出"


def sheet_csv(sheet):
    """整张表转 CSV（表头 + 数据行，不带行号）。"""
    snap = _sheet(sheet).snapshot()
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\r\n")
    writer.writerow(snap["cols"])
    writer.writerows(snap["rows"])
    return buf.getvalue()


def notebook_export(id=""):
    """把一张表或一篇文档另存为文件：先弹另存为对话框，按选的扩展名决定格式。
    文档存 .md；表格存 .csv（带 BOM，Excel 直接打开不乱码）或 .md（Markdown 表格）。取消返回 None。"""
    iid = str(id)
    item = notebook.item(iid)
    if item is None:
        raise UserError(f"没有这一项：{iid}")
    name = _file_name(item["title"])
    if item["kind"] == "doc":
        doc = notebook.doc(iid)
        path = native.save_file(f"导出「{item['title']}」", f"{name}.md",
                                (("Markdown 文档", "*.md"), ("文本文件", "*.txt"), ("所有文件", "*.*")), "md")
        if not path:
            return None
        data = doc.text().encode("utf-8")
    else:
        table_obj = notebook.sheet(iid)
        table_obj._check_ready()
        path = native.save_file(f"导出「{item['title']}」", f"{name}.csv",
                                (("CSV 表格（Excel 能打开）", "*.csv"), ("Markdown 表格", "*.md"), ("所有文件", "*.*")), "csv")
        if not path:
            return None
        if os.path.splitext(path)[1].lower() in (".md", ".markdown", ".txt"):
            data = (sheet_markdown(iid, numbered=False) + "\n").encode("utf-8")
        else:
            data = sheet_csv(iid).encode("utf-8-sig")
    try:
        Path(path).write_bytes(data)
    except OSError as e:
        raise UserError(f"写入 {path} 失败：{e}")
    return {"path": path}


# ---------- 给 AI 用的工具（注册到 MCP 扩展） ----------

def _md_cell(value):
    return str(value).replace("|", "\\|").replace("\r\n", "\n").replace("\n", "<br>")


def sheet_markdown(sheet, numbered=True):
    """整张表转成 Markdown 表格。numbered 时第一列是行号（和界面上的序号一致，从 1 开始），导出时不带。"""
    snap = _sheet(sheet).snapshot()
    if not snap["ready"]:
        return f"（{notebook.title(sheet)}还在加载）"
    headers = [h or f"列{i + 1}" for i, h in enumerate(snap["cols"])]
    num_head, num_sep = ("| 行号 ", "| --- ") if numbered else ("", "")
    lines = [num_head + "| " + " | ".join(_md_cell(h) for h in headers) + " |",
             num_sep + "| " + " | ".join("---" for _ in headers) + " |"]
    for r, row in enumerate(snap["rows"], 1):
        lines.append((f"| {r} " if numbered else "") + "| " + " | ".join(_md_cell(c) for c in row) + " |")
    if numbered and not snap["rows"]:
        lines.append("（没有数据行）")
    return "\n".join(lines)


def items_summary(include_archived=False, archived_only=False):
    """一行一项：id、类型、名字、所在分组。给 AI 的系统提示和 notebook_list 用：保密的不列，默认排除已归档项，只读的标出来。"""
    public = notebook.public()
    group_titles = {g["id"]: g["title"] for g in public["groups"]}
    archived_count = len(ai_visible_items(archived_only=True))
    lines = []
    for i in ai_visible_items(include_archived=include_archived, archived_only=archived_only):
        extra = f"，第一列状态可选：{'、'.join(PLAN_STATUSES)}" if i["kind"] == "plan" else ""
        readonly = "，只读：能读不能改" if normalize_access(i.get("access")) == "read" else ""
        arch_tag = "，[已归档]" if is_archived(i) else ""
        group = group_titles.get(i.get("group"), i.get("group") or "")
        lines.append(f"- {i['id']}（{KINDS[i['kind']]}，分组「{group}」{arch_tag}{readonly}）：{i['title']}{extra}")
    if not archived_only:
        more = group_titles.get("schedule", BUILTIN_GROUP_TITLES["schedule"])
        lines.append(f"- schedule（Agent 管理页，在「{more}」里）：Agent 的计划")
        lines.append(f"- agent-memory（Agent 管理页，在「{more}」里）：Agent 记忆")
        lines.append(f"- authorized-folders（Agent 管理页，在「{more}」里）：授权文件夹")
        if not include_archived and archived_count > 0:
            lines.append(f"- （另有 {archived_count} 项在归档箱中，传 include_archived=true 或 archived_only=true 可查看）")
    return "\n".join(lines) or ("（归档箱是空的）" if archived_only else "（记事本是空的）")


def group_ref(ref):
    """Agent 给的分组可以是 id 也可以是名字；先按 id 找，再按名字找。"""
    ref = str(ref or "").strip()
    all_g = notebook.all_groups()
    hit = next((g for g in all_g if g["id"] == ref), None) or next((g for g in all_g if g["title"] == ref), None)
    if hit is None:
        choices = "、".join(f"{g['title']}（{g['id']}）" for g in all_g)
        raise UserError(f"没有这个分组：{ref}。可选：{choices}")
    return hit["id"]


def groups_summary():
    """按侧边栏顺序列出分组和组里的表、文档。给 notebook_groups 用（保密的不列）。"""
    public = notebook.public()
    visible = ai_visible_items()
    lines = []
    for g in public["groups"]:
        tag = "内置" if g["builtin"] else "自定义"
        if g["id"] == "schedule":
            lines.append(f"- {g['title']}（id={g['id']}，内置，固定在最后，不能删，不能放表和文档）："
                         "Agent 的计划、Agent 记忆、授权文件夹")
            continue
        members = [f"{i['title']}（{i['id']}）" for i in visible if i.get("group") == g["id"]]
        lines.append(f"- {g['title']}（id={g['id']}，{tag}）：{'、'.join(members) or '（空）'}")
    return "\n".join(lines)


def _row_index(t, row):
    try:
        row = int(row)
    except (TypeError, ValueError):
        raise UserError("行号要填数字（从 1 开始，和读出来的行号一致）")
    if not 1 <= row <= len(t.rows):
        raise UserError(f"行号 {row} 超出范围，现在有 {len(t.rows)} 行")
    return row - 1


def _col_index(t, column):
    text = str(column).strip()
    if text in t.cols:
        return t.cols.index(text)
    if text.isdigit() and 1 <= int(text) <= len(t.cols):
        return int(text) - 1
    raise UserError(f"没有列「{text}」，现有列：{'、'.join(t.cols)}")


def _row_values(t, values):
    if values is None:
        return []
    if not isinstance(values, dict):
        raise UserError("values 要是「列名: 内容」的对象")
    row = [""] * len(t.cols)
    for column, value in values.items():
        row[_col_index(t, column)] = str(value)
    return row


def _register_tools():
    try:
        mcp = extensions.module("mcp")
    except UserError:
        print("[AI 记事本] 没有 MCP 扩展，不注册 AI 工具")
        return
    sheet_param = {"type": "string", "description": "表的 id（notebook_list 能看到有哪些；日常记录表是 table，计划表格是 plan）"}
    doc_param = {"type": "string", "description": "文档的 id（notebook_list 能看到有哪些；默认文档是 notebook.md）"}
    row_param = {"type": "integer", "description": "行号，从 1 开始，和读出来的行号一致"}
    column_param = {"type": "string", "description": "列名（或从 1 开始的列号）"}

    @mcp.tool("notebook_state", "读 AI 记事本的状态：当前显示的分页，以及所有表、文档的 id、类型、名字（JSON）",
              access="read", targets=["panel:table"], component="Notebook", method="be_read", describe="读取记事本状态")
    def notebook_state():
        current = notebook_current_view()
        if notebook.access(current["id"]) == "secret":
            current = {"id": "", "title": SECRET_VIEW_TITLE, "kind": "secret"}
        return {"current": {"id": current["id"], "title": current["title"], "kind": current["kind"]},
                "items": [_with_access({"id": i["id"], "kind": i["kind"], "title": i["title"]}, i.get("access"))
                          for i in ai_visible_items()]}

    @mcp.tool("notebook_list", "列出 AI 记事本里有哪些表、文档和 Agent 管理分页（id、类型、名字）；默认排除已归档项",
              {"include_archived": {"type": "boolean", "description": "可选：是否包含已归档条目（默认 false）"},
               "archived_only": {"type": "boolean", "description": "可选：是否仅列出归档箱中的条目（默认 false）"}},
              access="read", targets=["panel:table"],
              component="Notebook", method="list", describe="列出记事本里的表和文档")
    def notebook_list(include_archived=False, archived_only=False):
        return items_summary(include_archived=bool(include_archived), archived_only=bool(archived_only))

    @mcp.tool("notebook_show", "切换用户当前看到的 AI 记事本分页，可选滚动到指定行（文档第 N 行或表格第 N 行置顶显示）；先用 notebook_list 获取可用 id。",
              {"id": {"type": "string", "description": "表、文档或 Agent 管理分页的 id"},
               "line": {"type": "integer", "description": "可选：要滚到视口顶部的行号（从 1 开始，文档第 N 行或表格第 N 行）"},
               "row": {"type": "integer", "description": "可选：表格行号（从 1 开始，与 line 等效）"}},
              ["id"], access="use", targets=["panel:table"], component="Notebook", method="show", describe="把记事本切到「{id}」")
    def tool_notebook_show(id, line=None, row=None):
        item = _show(id, line=line, row=row, ai=True)
        if "line" in item:
            return f"已切换到「{item['title']}」（id={item['id']}）第 {item['line']} 行"
        return f"已切换到「{item['title']}」（id={item['id']}）"

    @mcp.tool("notebook_select", "在 AI 记事本的 Markdown 文档或表格中选中/高亮指定内容（文档支持按行范围或文本匹配，表格支持按行或单元格），并滚动到可见位置让用户找到它",
              {"id": {"type": "string", "description": "文档或表格的 id（如 notebook.md、table、plan）"},
               "line": {"type": "integer", "description": "可选：单行行号（从 1 开始；文档第 N 行或表格第 N 行）"},
               "start_line": {"type": "integer", "description": "可选：起始行号（从 1 开始，闭区间）"},
               "end_line": {"type": "integer", "description": "可选：结束行号（从 1 开始，闭区间；不填则等于起始行）"},
               "text": {"type": "string", "description": "可选：要匹配并选中的文本片段"},
               "row": {"type": "integer", "description": "可选：表格行号（从 1 开始，与 line 等效）"},
               "column": {"type": "string", "description": "可选：表格列名或从 1 开始的列号（指定时选中具体单元格，不指定时选中整行）"}},
              ["id"], access="use", targets=["panel:table"], component="Notebook", method="select", describe="在记事本「{id}」中选中内容")
    def tool_notebook_select(id, line=None, start_line=None, end_line=None, text=None, row=None, column=None):
        res = notebook_select(id=id, line=line, start_line=start_line, end_line=end_line, text=text, row=row, column=column, ai=True)
        if res["kind"] == "doc":
            span = f"第 {res['start_line']} 行" if res["start_line"] == res["end_line"] else f"第 {res['start_line']}–{res['end_line']} 行"
            return f"已在「{res['title']}」选中{span}：{res['text']}"
        if res.get("column"):
            return f"已在「{res['title']}」选中第 {res['row']} 行「{res['column']}」：{res['value']}"
        span = f"第 {res['row']} 行" if res["start_row"] == res["end_row"] else f"第 {res['start_row']}–{res['end_row']} 行"
        return f"已在「{res['title']}」选中{span}"

    @mcp.tool("notebook_current_view", "读取 AI 记事本当前显示的分页", access="read", targets=["panel:table"],
              component="Notebook", method="current_view", describe="读取记事本当前显示的分页")
    def tool_notebook_current_view():
        item = notebook_current_view()
        if notebook.access(item["id"]) == "secret":
            return f"当前显示的是{SECRET_VIEW_TITLE}（保密，不能查看）"
        return f"当前显示「{item['title']}」（id={item['id']}，类型={item['kind']}）"

    @mcp.tool("notebook_read_all", "一次读出 AI 记事本的全部内容：每篇 Markdown 文档、每张表（含计划表格），都转成 Markdown。改之前先读。", access="read", targets=["panel:table"])
    def notebook_read_all():
        parts = []
        for i in ai_visible_items():
            readonly = "，只读" if normalize_access(i.get("access")) == "read" else ""
            if i["kind"] == "doc":
                text = notebook.doc(i["id"]).text().strip() or "（文档是空的）"
                parts.append(f"# {i['title']}（doc={i['id']}{readonly}）\n\n{text}")
            else:
                extra = f"，状态可选：{'、'.join(PLAN_STATUSES)}" if i["kind"] == "plan" else ""
                parts.append(f"# {i['title']}（sheet={i['id']}{extra}{readonly}）\n\n{sheet_markdown(i['id'])}")
        return "\n\n".join(parts) or "（记事本是空的）"

    group_param = {"type": "string", "description": "分组的 id 或名字（notebook_groups 能看到有哪些）"}

    @mcp.tool("notebook_create", "新建一张表或一篇文档",
              {"kind": {"type": "string", "enum": ["sheet", "plan", "doc"], "description": "sheet 普通表格、plan 计划表格（第一列是状态）、doc Markdown 文档"},
               "title": {"type": "string", "description": "名字"},
               "group": {**group_param, "description": "可选：放进哪个分组（id 或名字）；不填就按类型放进「表格」或「MD」"}},
              ["kind", "title"], access="write", targets=["panel:table"])
    def notebook_create(kind, title, group=""):
        item = notebook.add(kind, title, group_ref(group) if str(group or "").strip() else "")
        return f"已新建{KINDS[kind]}「{item['title']}」，id={item['id']}，分组「{notebook.group_title(item['group'])}」"

    @mcp.tool("notebook_groups", "列出 AI 记事本侧边栏的分组（id、名字、是否内置）和每组里的表与文档。整理分组前先读",
              access="read", targets=["panel:table"])
    def tool_notebook_groups():
        return groups_summary()

    @mcp.tool("notebook_group_create", "在 AI 记事本侧边栏新建一个自定义分组（放在「表格」「MD」之后、最后一个内置分组之前）",
              {"title": {"type": "string", "description": "分组名字，不能和已有分组重名"}}, ["title"],
              access="write", targets=["panel:table"])
    def tool_notebook_group_create(title):
        group = notebook.add_group(title)
        return f"已新建分组「{group['title']}」，id={group['id']}"

    @mcp.tool("notebook_group_rename", "给 AI 记事本的分组改名（内置分组也能改名，只改显示的名字）",
              {"group": group_param, "title": {"type": "string", "description": "新名字，不能和已有分组重名"}},
              ["group", "title"], access="write", targets=["panel:table"])
    def tool_notebook_group_rename(group, title):
        gid = group_ref(group)
        old = notebook.group_title(gid)
        renamed = notebook.rename_group(gid, title)
        return f"分组「{old}」已改名为「{renamed['title']}」"

    @mcp.tool("notebook_group_delete", "删除 AI 记事本的一个自定义分组。组里的表和文档回到按类型的默认分组（「表格」或「MD」），文件本身不删；内置分组不能删",
              {"group": group_param}, ["group"], access="write", targets=["panel:table"])
    def tool_notebook_group_delete(group):
        gid = group_ref(group)
        moved = [i["title"] for i in ai_visible_items() if i.get("group") == gid]
        removed = notebook.remove_group(gid)
        tail = f"，{len(moved)} 项回到默认分组：{'、'.join(moved)}" if moved else ""
        return f"已删除分组「{removed['title']}」{tail}"

    @mcp.tool("notebook_move", "把一张表或一篇文档移到另一个分组（不能移进 Agent 管理所在的分组）",
              {"id": {"type": "string", "description": "表或文档的 id（notebook_list 能看到）"}, "group": group_param},
              ["id", "group"], access="write", targets=["panel:table"])
    def tool_notebook_move(id, group):
        # 保密的当作没有；只读的不许大模型挪（写一律拒绝）
        _ai_item(id, tuple(KINDS), "一项", write=True)
        item = notebook.move_item(id, group_ref(group))
        return f"已把「{item['title']}」移到分组「{notebook.group_title(item['group'])}」"

    @mcp.tool("notebook_archive", "将一张普通表格或一篇文档移入归档箱（保留原分组与历史版本；计划表格 plan 禁止归档）",
              {"id": {"type": "string", "description": "表或文档的 id（notebook_list 能看到）"}},
              ["id"], access="write", targets=["panel:table"])
    def tool_notebook_archive(id):
        _ai_item(id, tuple(KINDS), "一项", write=True)
        item = notebook.archive_item(id)
        return f"已归档「{item['title']}」（id={item['id']}，原分组「{notebook.group_title(item['group'])}」）"

    @mcp.tool("notebook_unarchive", "将归档箱里的表或文档取消归档，恢复到原分组",
              {"id": {"type": "string", "description": "已归档条目的 id（notebook_list(archived_only=true) 能看到）"}},
              ["id"], access="write", targets=["panel:table"])
    def tool_notebook_unarchive(id):
        _ai_item(id, tuple(KINDS), "一项", write=True)
        item = notebook.unarchive_item(id)
        return f"已取消归档「{item['title']}」（id={item['id']}，恢复至分组「{notebook.group_title(item['group'])}」）"

    @mcp.tool("table_read", "读出一张表（Markdown 表格，带行号）", {"sheet": sheet_param}, ["sheet"], access="read", targets=["panel:table"],
              component="Notebook", method="read_table", describe="读出表「{sheet}」")
    def tool_table_read(sheet):
        return sheet_markdown(ai_sheet(sheet).name)

    @mcp.tool("table_update_cell", "改一个单元格",
              {"sheet": sheet_param, "row": row_param, "column": column_param,
               "value": {"type": "string", "description": "新内容"}},
              ["sheet", "row", "column", "value"], access="write", targets=["panel:table"])
    def tool_update_cell(sheet, row, column, value):
        t = ai_sheet(sheet, write=True)
        r, c = _row_index(t, row), _col_index(t, column)
        t.set_cell(r, c, value)
        return f"已把{notebook.title(sheet)}第 {r + 1} 行「{t.cols[c]}」改成：{value}"

    @mcp.tool("table_insert_row", "插入一行。index 不给就加到最后；给了就插在这个行号的位置（原来这行往下移）",
              {"sheet": sheet_param,
               "index": {"type": "integer", "description": "插入位置的行号，从 1 开始（可选）"},
               "values": {"type": "object", "description": "这一行的内容，「列名: 内容」，没写的列留空"}},
              ["sheet"], access="write", targets=["panel:table"])
    def tool_insert_row(sheet, index=None, values=None):
        t = ai_sheet(sheet, write=True)
        position = None if index is None else max(0, int(index) - 1)
        r = t.insert_row(position, _row_values(t, values))
        return f"已在{notebook.title(sheet)}插入第 {r + 1} 行"

    @mcp.tool("table_move_row", "把一整行挪到另一个位置（调整顺序）。to 是挪完之后它所在的行号",
              {"sheet": sheet_param, "row": row_param,
               "to": {"type": "integer", "description": "挪到第几行，从 1 开始"}},
              ["sheet", "row", "to"], access="write", targets=["panel:table"])
    def tool_move_row(sheet, row, to):
        t = ai_sheet(sheet, write=True)
        r = _row_index(t, row)
        try:
            to = int(to)
        except (TypeError, ValueError):
            raise UserError("to 要填数字（从 1 开始）")
        new = t.move_row(r, to - 1)
        return f"已把{notebook.title(sheet)}第 {r + 1} 行挪到第 {new + 1} 行"

    @mcp.tool("table_delete_row", "删除一行。只能删空行：行里还有内容会被拒绝，要删先把这一行的格子都改成空。删完后面的行号都会减 1",
              {"sheet": sheet_param, "row": row_param}, ["sheet", "row"], access="write", targets=["panel:table"])
    def tool_delete_row(sheet, row):
        t = ai_sheet(sheet, write=True)
        r = _row_index(t, row)
        t.delete_row(r)
        return f"已删除{notebook.title(sheet)}第 {r + 1} 行"

    @mcp.tool("table_delete_column", "删除一列。只能删空列（表头名字不算内容）：这一列还有内容会被拒绝；计划表格的状态列不能删",
              {"sheet": sheet_param, "column": column_param}, ["sheet", "column"], access="write", targets=["panel:table"])
    def tool_delete_column(sheet, column):
        t = ai_sheet(sheet, write=True)
        c = _col_index(t, column)
        name = t.cols[c]
        t.delete_col(c)
        return f"已删除{notebook.title(sheet)}的「{name}」列"

    @mcp.tool("table_add_column", "在表的最后加一列（计划表格不能加列）",
              {"sheet": sheet_param, "header": {"type": "string", "description": "列名"}}, ["sheet", "header"], access="write", targets=["panel:table"])
    def tool_add_column(sheet, header):
        c = ai_sheet(sheet, write=True).add_col(header)
        return f"已在{notebook.title(sheet)}加上第 {c + 1} 列「{header}」"

    @mcp.tool("doc_read", "读出一篇 Markdown 文档全文", {"doc": doc_param}, ["doc"], access="read", targets=["panel:table"],
              component="Notebook", method="read_doc", describe="读出文档「{doc}」")
    def tool_doc_read(doc):
        return ai_doc(doc).text() or "（文档是空的）"

    @mcp.tool("doc_write", "用新内容替换整篇 Markdown 文档（会覆盖原文，先读再改）",
              {"doc": doc_param, "content": {"type": "string", "description": "完整的 Markdown 内容"}}, ["doc", "content"], access="write", targets=["panel:table"])
    def tool_doc_write(doc, content):
        ai_doc(doc, write=True).set(content)
        return f"文档「{notebook.title(doc)}」已保存（{len(content)} 字）"

    @mcp.tool("doc_append", "在 Markdown 文档末尾追加内容",
              {"doc": doc_param, "text": {"type": "string", "description": "要追加的 Markdown"}}, ["doc", "text"], access="write", targets=["panel:table"],
              component="Notebook", method="append_doc", describe="在文档「{doc}」末尾追加一段")
    def tool_doc_append(doc, text):
        d = ai_doc(doc, write=True)
        current = d.text()
        d.set((current.rstrip("\n") + "\n\n" if current.strip() else "") + text)
        return f"已追加到文档「{notebook.title(doc)}」末尾"


_register_tools()
