"""The time complexity of a Python program, read from its syntax tree.

The growth estimate in the Cost tab measures: it reruns the program at growing input sizes and fits a curve to the counts
(frontend/src/growth.ts). This is the other half. It reads the loops and the recursion in the source and says what the
shape should be, line by line, so the measured counts can be checked against a reason instead of standing alone.

It is deliberately narrow. A bound it cannot express in terms of the input size (a loop that runs until a condition on
the data holds, recursion that does not move towards its base case, a call into a library) makes the whole answer "no
fixed class", with the line that stopped it, rather than a guess: in a tool that teaches, a wrong class is worse than no
class.

`analyze(source)` returns
    {"known": bool, "class": str | None, "size": str | None, "entry": "main" | "program",
     "lines": [{"line": int, "class": str, "why": str}],
     "refused": {"line": int, "reason": str} | None}
"""
from __future__ import annotations

import ast

from backend import costs
from dataclasses import dataclass
from fractions import Fraction

MAX_HELPER_DEPTH = 4


# ---------------------------------------------------------------- shapes
@dataclass(frozen=True)
class Shape:
    """How the work grows with the input size n: n**power, times log(n)**logs, or 2**n, or n!."""
    power: Fraction = Fraction(0)
    logs: int = 0
    exp: bool = False
    fact: bool = False


CONST = Shape()
LINEAR = Shape(power=Fraction(1))
LOG = Shape(logs=1)


def mul(a: Shape, b: Shape) -> Shape:
    return Shape(a.power + b.power, a.logs + b.logs, a.exp or b.exp, a.fact or b.fact)


def rank(s: Shape):
    if s.fact:
        return (4,)
    if s.exp:
        return (3,)
    return (2, s.power, s.logs)


def bigger(a: Shape, b: Shape) -> Shape:
    return a if rank(a) >= rank(b) else b


def power(s: Shape, k: int) -> Shape:
    return Shape(s.power * k, s.logs * k, s.exp, s.fact)


_POLY = {Fraction(0): '', Fraction(1): 'n', Fraction(2): 'n²', Fraction(3): 'n³', Fraction(1, 2): '√n'}


def label(s: Shape) -> str:
    if s.fact:
        return 'n!'
    if s.exp:
        return 'exponential'
    head = _POLY.get(s.power)
    if head is None:
        head = f'n^{s.power}' if s.power.denominator == 1 else f'n^({s.power})'
    if s.logs:
        logpart = 'log n' if s.logs == 1 else f'log^{s.logs} n'
        head = f'{head} {logpart}'.strip()
    return head or 'constant'


# ---------------------------------------------------------------- reading the tree
class CannotTell(Exception):
    """A construct whose count this reader cannot express in terms of the input size."""

    def __init__(self, line: int, reason: str):
        super().__init__(reason)
        self.line = line
        self.reason = reason


def src(node: ast.AST) -> str:
    try:
        return ast.unparse(node)
    except Exception:                      # pragma: no cover - ast.unparse is total in 3.9+
        return '?'


def is_const(node: ast.AST, value=None) -> bool:
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
        return value is None or node.value == value
    return False


# A cost from the table, as a shape of the thing it works on: "constant", "log n", "n", "n log n", "n²".
def cost_shape(cost: str, size: Shape) -> Shape:
    if cost == costs.CONSTANT:
        return CONST
    if cost == costs.LOG:
        return LOG
    if cost == costs.LINEAR:
        return size
    if cost == costs.NLOGN:
        return mul(size, LOG)
    return mul(size, size)


# Calls on a module's own names, charged from the table by the module they come from: `heapq.heappop(h)` and, when the
# file says `from heapq import heappop`, a bare `heappop(h)`. A name that is neither imported nor dotted is refused.
MODULE_CALLS = {
    'heapq': {'heappush': costs.LOG, 'heappop': costs.LOG, 'heapify': costs.LINEAR,
              'heappushpop': costs.LOG, 'heapreplace': costs.LOG},
    'bisect': {'insort': costs.LINEAR, 'insort_left': costs.LINEAR, 'insort_right': costs.LINEAR,
               'bisect': costs.LOG, 'bisect_left': costs.LOG, 'bisect_right': costs.LOG},
    'math': {'sqrt': costs.CONSTANT, 'gcd': costs.CONSTANT, 'log': costs.CONSTANT, 'floor': costs.CONSTANT},
    'collections': {'deque': costs.LINEAR, 'Counter': costs.LINEAR},
}


class Reader:
    def __init__(self, source: str):
        self.tree = ast.parse(source)
        self.functions: dict[str, ast.FunctionDef] = {}
        for node in ast.walk(self.tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                self.functions.setdefault(node.name, node)  # type: ignore[arg-type]
        self.size_names: set[str] = set()
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Assign) and self._reads_input(node.value):
                for target in node.targets:
                    if isinstance(target, ast.Name):
                        self.size_names.add(target.id)
        self.lines: dict[int, tuple[Shape, str]] = {}
        self.kinds: dict[str, str] = self._collect_kinds()
        self.imports: dict[str, str] = self._collect_imports()
        self.refused: CannotTell | None = None
        self.params: dict[str, Shape] = {}      # a helper's parameter -> what the call site passed
        self.current: str | None = None          # the function being walked (its own calls are the recursion)

    # -- the input size
    @staticmethod
    def _reads_input(node: ast.AST) -> bool:
        for sub in ast.walk(node):
            if isinstance(sub, ast.Call):
                func = sub.func
                name = func.id if isinstance(func, ast.Name) else func.attr if isinstance(func, ast.Attribute) else ''
                if name in ('input', 'readline', 'read', 'readlines'):
                    return True
        return False

    def is_size(self, name: str) -> bool:
        return name in self.size_names

    # -- expressions
    def shape(self, node: ast.AST) -> Shape | None:
        if is_const(node):
            return CONST
        if isinstance(node, ast.Name):
            if self.is_size(node.id):
                return LINEAR
            return self.params.get(node.id)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == 'len' and node.args:
            return CONST if self._literal_size(node.args[0]) is not None else LINEAR
        if isinstance(node, ast.BinOp):
            return self._binop(node)
        if isinstance(node, ast.UnaryOp):
            return self.shape(node.operand)
        if isinstance(node, ast.Subscript):
            return CONST
        return None

    def _binop(self, node: ast.BinOp) -> Shape | None:
        op, left, right = node.op, node.left, node.right
        if isinstance(op, ast.Pow) and is_const(right) and isinstance(right.value, int) and 0 <= right.value <= 6:
            base = self.shape(left)
            return None if base is None else power(base, right.value)
        left_shape, right_shape = self.shape(left), self.shape(right)
        if isinstance(op, (ast.Add, ast.Sub)):
            if left_shape is None:
                return right_shape
            if right_shape is None:
                return left_shape
            return bigger(left_shape, right_shape)
        if isinstance(op, (ast.Mult, ast.Mod)):
            if left_shape is None or right_shape is None:
                return None
            return mul(left_shape, right_shape)
        if isinstance(op, (ast.Div, ast.FloorDiv)):
            if left_shape is None:
                return None
            return left_shape if right_shape == CONST else None
        return None

    @staticmethod
    def _literal_size(node: ast.AST) -> int | None:
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            return len(node.elts)
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return len(node.value)
        if isinstance(node, ast.Dict):
            return len(node.keys)
        return None

    # -- what a call costs
    def _collect_kinds(self) -> dict[str, str]:
        """Which names hold a list, a set, a dict, a deque or a heap: only what the code makes plain (`s = set()`,
        `d = {}`, `a = []`, `q = deque()`, `heapq.heapify(h)`), never a guess from how a name is used."""
        kinds: dict[str, str] = {}
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                kind = self._made_kind(node.value)
                if kind:
                    kinds[node.targets[0].id] = kind
        return kinds

    def _collect_imports(self) -> dict[str, str]:
        """The names the file brings in from another module (`from collections import deque` -> deque: collections),
        so a bare `deque()` is charged the module table's row instead of being refused. `import x` is not one of them:
        `x.y()` is read from the dotted name itself."""
        names: dict[str, str] = {}
        for node in ast.walk(self.tree):
            if isinstance(node, ast.ImportFrom) and node.module and not node.level:
                for alias in node.names:
                    names[alias.asname or alias.name] = node.module
        return names

    def _made_kind(self, node: ast.AST) -> str | None:
        if isinstance(node, (ast.List, ast.ListComp)):
            return 'list'
        if isinstance(node, (ast.Set, ast.SetComp)):
            return 'set'
        if isinstance(node, (ast.Dict, ast.DictComp)):
            return 'dict'
        if isinstance(node, ast.Tuple):
            return 'tuple'
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return 'str'
        if isinstance(node, ast.Call):
            func = node.func
            name = func.id if isinstance(func, ast.Name) else func.attr if isinstance(func, ast.Attribute) else ''
            if name in ('set', 'frozenset'):
                return 'set'
            if name in ('dict', 'Counter', 'defaultdict', 'OrderedDict'):
                return 'dict'
            if name in ('list', 'sorted'):
                return 'list'
            if name == 'deque':
                return 'deque'
            if name == 'tuple':
                return 'tuple'
            if name == 'heapify':
                return 'heap'
        return None

    def kind_of(self, node: ast.AST) -> str | None:
        if isinstance(node, ast.Name):
            return self.kinds.get(node.id)
        if isinstance(node, (ast.List, ast.ListComp)):
            return 'list'
        if isinstance(node, (ast.Set, ast.SetComp)):
            return 'set'
        if isinstance(node, (ast.Dict, ast.DictComp)):
            return 'dict'
        if isinstance(node, ast.Tuple):
            return 'tuple'
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return 'str'
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            made = {'str': 'str', 'list': 'list', 'sorted': 'list', 'set': 'set', 'dict': 'dict', 'tuple': 'tuple'}.get(node.func.id)
            if made:
                return made            # str(i).split(...): the constructor says what the result is
        return None

    def operand_size(self, node: ast.AST | None) -> Shape:
        """How big the thing an operation works on is: the shape the reader can see, and a collection the input built
        counts as input-sized, the same reading for_shape already makes of `for v in data:`."""
        if node is None:
            return CONST
        size = self.shape(node) or CONST
        if size == CONST and isinstance(node, ast.Name) and node.id in self.kinds and self.size_names:
            return LINEAR
        return size

    def call_cost(self, node: ast.Call) -> tuple[Shape, str] | None:
        """What this call costs, and why. None when the call is not the table's business (a function of this program,
        which _follow_calls charges). Refuses, with the line, when the table does not know the call."""
        func = node.func
        arg = node.args[0] if node.args else None
        size = self.operand_size(arg)
        if isinstance(func, ast.Name):
            name = func.id
            if name in self.functions or name == self.current:
                return None
            if name in costs.PYTHON_BUILTINS:
                cost, note = costs.PYTHON_BUILTINS[name]
                return cost_shape(cost, size), f'{name}(), {note}'
            module = self.imports.get(name)
            if module in MODULE_CALLS and name in MODULE_CALLS[module]:
                return cost_shape(MODULE_CALLS[module][name], size), f'{module}.{name}()'
            raise CannotTell(node.lineno, f"the cost of '{src(node)}' is not in the table")
        if isinstance(func, ast.Attribute):
            module = func.value.id if isinstance(func.value, ast.Name) else None
            if module in MODULE_CALLS:
                table = MODULE_CALLS[module]
                if func.attr in table:
                    return cost_shape(table[func.attr], size), f'{module}.{func.attr}()'
                raise CannotTell(node.lineno, f"the cost of '{src(node)}' is not in the table")
            method = func.attr
            kind = self.kind_of(func.value)
            if kind == 'str' and method in costs.STR_METHODS:
                cost, note = costs.STR_METHODS[method]
                return cost_shape(cost, self.operand_size(func.value)), f'{method}() on a string, {note}'
            if kind == 'tuple' and method in costs.PYTHON_METHODS.get('list', {}):
                cost, note = costs.PYTHON_METHODS['list'][method]      # a tuple scans like a list
                return cost_shape(cost, self.operand_size(func.value)), f'{method}() on a tuple, {note}'
            if kind and method in costs.PYTHON_METHODS.get(kind, {}):
                cost, note = costs.PYTHON_METHODS[kind][method]
                by_argument = costs.argument_cost(kind, method, arg.value if isinstance(arg, ast.Constant) else None)
                if by_argument is not None:
                    cost, note = by_argument
                return cost_shape(cost, self.operand_size(func.value)), f'{method}() on a {kind}, {note}'
            if method in costs.PYTHON_ANY:
                cost, note = costs.PYTHON_ANY[method]
                return cost_shape(cost, CONST), f'{method}(), {note}'
            if kind is None:
                raise CannotTell(node.lineno, f"the cost of '{src(node)}' is not known: the code does not say what "
                                               f"'{src(func.value)}' holds")
            raise CannotTell(node.lineno, f"the cost of '{src(node)}' is not in the table")
        return None

    def member_cost(self, node: ast.Compare) -> tuple[Shape, str] | None:
        """`v in x` costs a scan of x when x is a list, a tuple or a string, and one hash when it is a set or a dict.
        Only when the code shows which: an untyped x is left as it was rather than charged either way."""
        for op, comp in zip(node.ops, node.comparators):
            if not isinstance(op, (ast.In, ast.NotIn)):
                continue
            kind = self.kind_of(comp)
            if kind in costs.PYTHON_MEMBERSHIP:
                cost, note = costs.PYTHON_MEMBERSHIP[kind]
                return cost_shape(cost, self.operand_size(comp)), f'`in` on a {kind}, {note}'
        return None

    def stmt_cost(self, st: ast.AST) -> tuple[Shape, str] | None:
        """The costliest known operation in a statement: the line costs that much."""
        best: tuple[Shape, str] | None = None
        for node in ast.walk(st):
            got = self.call_cost(node) if isinstance(node, ast.Call) else self.member_cost(node) if isinstance(node, ast.Compare) else None
            if got is not None and (best is None or rank(got[0]) > rank(best[0])):
                best = got
        return best

    # -- loops
    def for_shape(self, node: ast.For) -> Shape:
        it = node.iter
        if isinstance(it, ast.Call) and isinstance(it.func, ast.Name) and it.func.id == 'range':
            args = it.args
            if not args:
                raise CannotTell(node.lineno, 'range() with no arguments has no count')
            if len(args) == 3 and self.shape(args[2]) != CONST:
                raise CannotTell(node.lineno, f"'range(..., {src(args[2])})' steps by an amount that changes with the data")
            count = args[0] if len(args) == 1 else args[1]
            s = self.shape(count)
            if s is None:
                raise CannotTell(node.lineno, f"'{src(count)}' is not a count in terms of the input size")
            return s
        size = self._literal_size(it)
        if size is not None:
            return CONST
        s = self.shape(it)
        if s is not None:
            return s
        if isinstance(it, ast.Name) and self.size_names:
            return LINEAR            # a collection built from the input: as long as it
        raise CannotTell(node.lineno, f"'for ... in {src(it)}' iterates over something whose length is not the input size")

    def while_shape(self, node: ast.While) -> Shape:
        test = node.test
        if isinstance(test, ast.Compare) and len(test.ops) == 1:
            left, op, right = test.left, test.ops[0], test.comparators[0]
            if isinstance(op, (ast.Lt, ast.LtE, ast.NotEq)) and isinstance(left, ast.Name) and not self.is_size(left.id):
                target = self.shape(right)
                if target is not None:
                    return self._iterations(target, self._step(node.body, left.id), node)
            if isinstance(op, (ast.Gt, ast.GtE, ast.NotEq)) and isinstance(right, ast.Name) and not self.is_size(right.id):
                target = self.shape(left)
                if target is not None:
                    return self._iterations(target, self._step(node.body, right.id), node)
            if isinstance(op, (ast.Gt, ast.GtE, ast.NotEq)) and is_const(right) and isinstance(left, ast.Name) and self.shape(left):
                return self._iterations(self.shape(left), self._step(node.body, left.id), node)
            # i * i <= n: i climbs to the square root
            if (isinstance(left, ast.BinOp) and isinstance(left.op, ast.Mult)
                    and ast.dump(left.left) == ast.dump(left.right) and isinstance(left.left, ast.Name)
                    and self._step(node.body, left.left.id) == ('inc', 1)):
                target = self.shape(right)
                if target is not None:
                    return Shape(power=target.power / 2, logs=target.logs)
        if self._binary_search(node):
            return LOG
        raise CannotTell(node.lineno, f"'while {src(test)}' runs until a condition on the data holds, so it has no fixed count")

    def _iterations(self, target: Shape, step, node: ast.While) -> Shape:
        if step and step[0] == 'inc':
            return target
        if step and step[0] in ('mul', 'div'):
            if target.power >= 1:
                return LOG if target.logs == 0 else Shape(logs=target.logs + 1)
            raise CannotTell(node.lineno, f"'while {src(node.test)}' counts down from something smaller than the input size")
        raise CannotTell(node.lineno, f"'while {src(node.test)}' changes its counter in a way that has no fixed count")

    def _step(self, body: list[ast.stmt], name: str):
        """How the loop moves its counter: ('inc', 1), ('mul', 2), ('div', 2) or None. Only an update to the variable
        the test reads counts: a counter kept beside the loop's own counter (`count += 1` before `i *= 2`) says nothing
        about how many times the loop runs."""
        for node in ast.walk(ast.Module(body=body, type_ignores=[])):
            if isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name) and node.target.id == name:
                if isinstance(node.op, (ast.Add, ast.Sub)) and is_const(node.value, 1):
                    return ('inc', 1)
                if isinstance(node.op, ast.Mult) and is_const(node.value, 2):
                    return ('mul', 2)
                if isinstance(node.op, (ast.Div, ast.FloorDiv)) and is_const(node.value, 2):
                    return ('div', 2)
            if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                target, value = node.targets[0].id, node.value
                if target != name:
                    continue
                if isinstance(value, ast.BinOp) and isinstance(value.left, ast.Name) and value.left.id == target:
                    if isinstance(value.op, (ast.Add, ast.Sub)) and is_const(value.right, 1):
                        return ('inc', 1)
                    if isinstance(value.op, ast.Mult) and is_const(value.right, 2):
                        return ('mul', 2)
                    if isinstance(value.op, (ast.Div, ast.FloorDiv)) and is_const(value.right, 2):
                        return ('div', 2)
        return None

    @staticmethod
    def _binary_search(node: ast.While) -> bool:
        """while low <= high: mid = (low + high) // 2 ... low = mid + 1 / high = mid - 1."""
        test = node.test
        if not isinstance(test, ast.Compare) or len(test.ops) != 1:
            return False
        names = {n.id for n in ast.walk(test) if isinstance(n, ast.Name)}
        halves = any(isinstance(n, ast.Assign) and isinstance(n.value, ast.BinOp) and isinstance(n.value.op, ast.FloorDiv)
                     and is_const(n.value.right, 2) for n in ast.walk(node))
        moves = any(isinstance(n, (ast.AugAssign, ast.Assign)) and isinstance(n.value, ast.BinOp)
                    and isinstance(n.value.op, (ast.Add, ast.Sub)) and is_const(n.value.right, 1)
                    for n in ast.walk(node))
        return bool(names) and halves and moves

    # -- recursion
    def _self_calls(self, fn: ast.FunctionDef) -> list[ast.Call]:
        return [c for c in ast.walk(fn) if isinstance(c, ast.Call) and isinstance(c.func, ast.Name) and c.func.id == fn.name]

    def depth_shape(self, fn: ast.FunctionDef) -> Shape:
        calls = self._self_calls(fn)
        if not calls:
            return CONST
        params = [a.arg for a in fn.args.args]
        steps = {self._call_step(call, params, fn) for call in calls}
        if None in steps:
            raise CannotTell(calls[0].lineno, f"the recursive call '{src(calls[0])}' does not move towards the base case")
        if 'same' in steps:
            raise CannotTell(calls[0].lineno, f"the recursive call '{src(calls[0])}' passes the same size down")
        if len(calls) >= 2:
            return Shape(exp=True) if 'linear' in steps else LINEAR     # two halves at each level: 2^log n = n
        if 'linear' in steps and self._inside_size_loop(calls[0], fn):
            return Shape(fact=True)                                     # n calls, each one size smaller: n!
        return LINEAR if 'linear' in steps else LOG

    def _call_step(self, call: ast.Call, params: list[str], fn: ast.FunctionDef):
        for index, arg in enumerate(call.args):
            if index >= len(params):
                return None
            param = params[index]
            if isinstance(arg, ast.Name) and arg.id == param:
                return 'same'
            if isinstance(arg, ast.BinOp) and isinstance(arg.left, ast.Name) and arg.left.id == param:
                if isinstance(arg.op, (ast.Sub, ast.Add)) and is_const(arg.right):
                    return 'linear' if arg.right.value else 'same'
                if isinstance(arg.op, (ast.Div, ast.FloorDiv)) and is_const(arg.right, 2):
                    return 'half'
            if isinstance(arg, ast.Constant) and isinstance(arg.value, int):
                return 'linear'
        return None

    def _inside_size_loop(self, call: ast.Call, fn: ast.FunctionDef) -> bool:
        for node in ast.walk(fn):
            if isinstance(node, (ast.For, ast.While)):
                body = ast.walk(ast.Module(body=node.body, type_ignores=[]))
                if any(inner is call for inner in body):
                    try:
                        return rank(self.for_shape(node) if isinstance(node, ast.For) else self.while_shape(node)) >= rank(LINEAR)
                    except CannotTell:
                        return False
        return False

    # -- walking the code
    def record(self, line: int, shape: Shape, why: str):
        seen = self.lines.get(line)
        if seen is None or rank(shape) > rank(seen[0]):
            self.lines[line] = (shape, why)

    def walk(self, stmts: list[ast.stmt], mult: Shape, why: str, depth: int = 0):
        for st in stmts:
            if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                continue
            if isinstance(st, ast.For):
                inner = self.for_shape(st)
                inside = mul(mult, inner)
                self.record(st.lineno, inside, self._why_loop(why, inner))
                self.walk(st.body, inside, self._why_loop(why, inner), depth)
                self.walk(st.orelse, mult, why, depth)
            elif isinstance(st, ast.While):
                inner = self.while_shape(st)
                inside = mul(mult, inner)
                self.record(st.lineno, inside, self._why_loop(why, inner))
                self.walk(st.body, inside, self._why_loop(why, inner), depth)
                self.walk(st.orelse, mult, why, depth)
            elif isinstance(st, ast.If):
                got = self.stmt_cost(st.test)
                if got is None:
                    self.record(st.lineno, mult, why)
                else:
                    self.record(st.lineno, mul(mult, got[0]), f'{got[1]}' + (f', {why}' if why else ''))
                self.walk(st.body, mult, why, depth)
                self.walk(st.orelse, mult, why, depth)
            elif isinstance(st, (ast.With, ast.AsyncWith)):
                self.record(st.lineno, mult, why)
                self.walk(st.body, mult, why, depth)
            elif isinstance(st, ast.Try):
                self.record(st.lineno, mult, why)
                self.walk(st.body, mult, why, depth)
                for handler in st.handlers:
                    self.walk(handler.body, mult, why, depth)
                self.walk(st.orelse, mult, why, depth)
                self.walk(st.finalbody, mult, why, depth)
            else:
                got = self.stmt_cost(st)
                if got is None:
                    self.record(st.lineno, mult, why)
                else:
                    shape, note = got
                    self.record(st.lineno, mul(mult, shape), f'{note}' + (f', {why}' if why else ''))
                self._follow_calls(st, mult, depth)

    @staticmethod
    def _why_loop(why: str, inner: Shape) -> str:
        return f'inside a loop that runs {label(inner)} times' if not why else f'{why}, inside a loop that runs {label(inner)} times'

    def _follow_calls(self, stmt: ast.stmt, mult: Shape, depth: int):
        """A call to another function of this program costs what that function's body costs, with the call's own shapes
        standing in for that function's parameters."""
        if depth >= MAX_HELPER_DEPTH:
            return
        for node in ast.walk(stmt):
            if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Name):
                continue
            if node.func.id == self.current:
                continue                      # the function's own calls are its recursion: depth_shape already counted them
            helper = self.functions.get(node.func.id)
            if helper is None:
                continue
            params = [a.arg for a in helper.args.args]
            passed = {params[index]: (self.shape(arg) or CONST) for index, arg in enumerate(node.args) if index < len(params)}
            saved, outer = self.params, self.current
            self.params = {**saved, **passed}
            self.current = helper.name
            # after the parameters are known: whether the recursive call sits inside a loop over the size decides n!
            inner = self.depth_shape(helper) if self._self_calls(helper) else CONST
            why = f'in {helper.name}()' + (f', {label(inner)} levels deep' if inner != CONST else '')
            if inner != CONST:
                self.record(stmt.lineno, mul(mult, inner), f'the call to {helper.name}()')
            try:
                self.walk(helper.body, mul(mult, inner), why, depth + 1)
            finally:
                self.params, self.current = saved, outer

    # -- the answer
    def run(self) -> dict:
        entry = self.functions.get('main')
        body = entry.body if entry is not None else self.tree.body
        name = 'main' if entry is not None else 'program'
        try:
            mult = self.depth_shape(entry) if entry is not None and self._self_calls(entry) else CONST
            self.walk(body, mult, '' if entry is None else 'in main()')
        except CannotTell as exc:
            self.refused = exc
        lines = [{'line': line, 'class': label(shape), 'why': why}
                 for line, (shape, why) in sorted(self.lines.items())]
        if self.refused is not None:
            return {'known': False, 'class': None, 'size': self._size_name(), 'entry': name,
                    'lines': lines, 'refused': {'line': self.refused.line, 'reason': self.refused.reason}}
        overall = CONST
        for shape, _ in self.lines.values():
            overall = bigger(overall, shape)
        return {'known': True, 'class': label(overall), 'size': self._size_name(), 'entry': name,
                'lines': lines, 'refused': None}

    def _size_name(self) -> str | None:
        if not self.size_names:
            return None
        return sorted(self.size_names)[0]


def mult_desc(shape: Shape) -> str:
    return f'called {label(shape)} times'


def analyze(source: str) -> dict:
    """The time complexity of a Python program, read from its source. Never raises: a program that cannot be read comes
    back as "no fixed class" with the reason."""
    try:
        return Reader(source).run()
    except SyntaxError as exc:
        return {'known': False, 'class': None, 'size': None, 'entry': 'program', 'lines': [],
                'refused': {'line': exc.lineno or 0, 'reason': f'the code does not parse: {exc.msg}'}}
