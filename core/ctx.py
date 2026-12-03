"""core/ctx.py —— Cordis 的极简 Python 版。

dsh 的核心主张：没有需要打补丁的特权内核。模型适配器、工具注册表、会话日志、
agent loop 本身全都是插件；注册是副作用，插件卸载时自动撤销。

这里用 200 行把三件事抄过来：
  1. 服务定位     ctx.provide("tools", ...) / ctx.tools
  2. 事件总线     ctx.on("tool/call", fn) / ctx.emit、ctx.waterfall（瀑布式钩子）
  3. 可逆作用域   ctx.plugin(SomePlugin(), cfg)  → 失败回滚、卸载即撤销
"""
from __future__ import annotations

import importlib
import logging
from collections import defaultdict
from typing import Any, Callable

log = logging.getLogger("agent")


class Scope:
    """一组可逆副作用的容器，dispose() 时逆序撤销。"""

    def __init__(self, label: str = ""):
        self.label = label
        self.disposed = False
        self._fns: list[Callable[[], None]] = []

    def effect(self, fn: Callable[[], None]) -> Callable[[], None]:
        """登记一个撤销函数（注册工具、注册 provider、加监听都走这里）。"""
        if self.disposed:
            fn()
            return fn
        self._fns.append(fn)
        return fn

    def dispose(self) -> None:
        if self.disposed:
            return
        self.disposed = True
        while self._fns:
            fn = self._fns.pop()
            try:
                fn()
            except Exception:
                log.exception("[%s] 撤销副作用失败", self.label)


class Ctx:
    """服务定位 + 事件总线 + 插件挂载点。"""

    def __init__(self, parent: "Ctx | None" = None, label: str = "root"):
        self.parent = parent
        self.label = label
        self.config: dict[str, Any] = {}
        self.scope = Scope(label)
        self.children: list[Ctx] = []
        self._services: dict[str, Any] = {}
        self._listeners: dict[str, list[Callable]] = defaultdict(list)

    # ---------------- 服务定位 ----------------
    def provide(self, name: str, value: Any) -> Any:
        """服务挂在共享（根）上下文上：同层插件互相可见，卸载时随提供者一起撤销。"""
        root = self.root
        if name in root._services:
            raise KeyError(f"服务 {name} 已被占用")
        root._services[name] = value
        self.scope.effect(lambda: root._services.pop(name, None))
        return value

    def get(self, name: str) -> Any:
        node: Ctx | None = self
        while node is not None:
            if name in node._services:
                return node._services[name]
            node = node.parent
        raise KeyError(f"没有服务 {name}（scope={self.label}）")

    def has(self, name: str) -> bool:
        try:
            self.get(name)
            return True
        except KeyError:
            return False

    def __getattr__(self, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(name)
        try:
            return self.get(name)
        except KeyError:
            raise AttributeError(name) from None

    @property
    def root(self) -> "Ctx":
        node: Ctx = self
        while node.parent is not None:
            node = node.parent
        return node

    # ---------------- 事件 ----------------
    # 简化：事件挂在整棵树的根上（单 agent CLI 够用）；dsh 里是按 fiber 作用域隔离的。
    def on(self, event: str, handler: Callable, prepend: bool = False) -> Callable[[], None]:
        lst = self.root._listeners[event]
        if prepend:
            lst.insert(0, handler)
        else:
            lst.append(handler)

        def off() -> None:
            if handler in lst:
                lst.remove(handler)

        return self.scope.effect(off)

    def emit(self, event: str, *args: Any) -> None:
        """串行通知，无返回值。监听器抛异常不影响其他监听器。"""
        for handler in list(self.root._listeners.get(event, ())):
            try:
                handler(*args)
            except Exception:
                log.exception("事件 %s 的监听器 %r 出错", event, handler)

    def waterfall(self, event: str, payload: Any, terminal: Callable | None = None) -> Any:
        """瀑布式钩子：监听器签名 (payload, next)，必须调用 next(...) 才继续往下。

        最后一个监听器之后执行 terminal(payload)；没给 terminal 就原样返回 payload。
        dsh 的 tools/pre-execute、tools/execute、agent/pre-step、llm/stream 都是这种。
        """
        chain = list(self.root._listeners.get(event, ()))

        def run(i: int, p: Any) -> Any:
            if i >= len(chain):
                return terminal(p) if terminal else p
            return chain[i](p, lambda nxt: run(i + 1, nxt))

        return run(0, payload)

    # ---------------- 插件 ----------------
    def plugin(self, plugin: Any, config: dict | None = None) -> "Ctx":
        name = getattr(plugin, "name", type(plugin).__name__)
        for dep in getattr(plugin, "inject", ()):
            if not self.has(dep):
                raise LookupError(f"插件 {name} 依赖服务 {dep}，但它还不存在（检查 profile 顺序）")
        child = Ctx(parent=self, label=f"{self.label}/{name}")
        child.config = {**getattr(plugin, "defaults", {}), **(config or {})}
        self.children.append(child)
        try:
            plugin.apply(child, child.config)
        except Exception as exc:
            child.scope.dispose()
            self.children.remove(child)
            log.warning("插件 %s 初始化失败，已回滚：%s", name, exc)
            log.debug("插件 %s 的堆栈", name, exc_info=True)
            raise
        plugin.ctx = child
        self.scope.effect(lambda: child.scope.dispose())
        log.debug("已挂载插件 %s", name)
        return child

    def mount_all(self, entries: list[Any]) -> None:
        for entry in entries:
            path = entry if isinstance(entry, str) else entry["entry"]
            module_name, _, attr = path.partition(":")
            cls = getattr(importlib.import_module(module_name), attr)
            self.plugin(cls(), None if isinstance(entry, str) else entry.get("config"))
