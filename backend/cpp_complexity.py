"""The time complexity of a C++ program, read from its source.

The same job complexity.py does for Python, and the same rule: what this cannot express in terms of the input size it
refuses with the line, because a wrong class teaches the wrong thing. It exists so the cost table in costs.py has
something to hang its STL rows on: `for (int i = 0; i < n; i++) s.insert(i);` is n log n, not n.

What it reads, today: for, while and range-for loops, nesting, the size from cin, scanf or argv, and the calls inside a
loop, charged from the table when the container's type is written in the code. Recursion and calls to functions of the
program itself are not read yet and are refused with the line, rather than guessed.

`analyze(source)` returns the same object complexity.analyze does, so the panel does not change.
"""
from __future__ import annotations

import re

from backend import costs
from backend.complexity import CONST, LINEAR, LOG, Shape, bigger, label, mul, rank


class Refuse(Exception):
    def __init__(self, line: int, reason: str):
        super().__init__(reason)
        self.line = line
        self.reason = reason


# ---------------------------------------------------------------- the text, with the noise blanked out
def blank(source: str) -> str:
    """Comments, string and character literals and preprocessor lines become spaces, so a brace or a word inside one
    cannot be mistaken for code. Newlines stay, so line numbers do not move."""
    out, i, n = [], 0, len(source)
    at_line_start = True
    while i < n:
        c = source[i]
        if c == "\n":
            out.append(c); i += 1; at_line_start = True; continue
        if at_line_start and c in " \t":
            out.append(c); i += 1; continue
        if at_line_start and c == "#":
            while i < n and source[i] != "\n":
                out.append(" "); i += 1
            continue
        at_line_start = False
        if source.startswith("//", i):
            while i < n and source[i] != "\n":
                out.append(" "); i += 1
        elif source.startswith("/*", i):
            while i < n and not source.startswith("*/", i):
                out.append("\n" if source[i] == "\n" else " "); i += 1
            out.append("  "); i = min(i + 2, n)
        elif c in "\"'":
            quote = c
            out.append(" "); i += 1
            while i < n and source[i] != quote:
                if source[i] == "\\":
                    out.append(" "); i += 1
                    if i < n:
                        out.append(" "); i += 1
                    continue
                out.append("\n" if source[i] == "\n" else " "); i += 1
            out.append(" "); i += 1
        else:
            out.append(c); i += 1
    return "".join(out)


TOKEN = re.compile(r"[A-Za-z_]\w*|\d+\.?\d*|::|->|<<|>>|<=|>=|==|!=|\+\+|--|\+=|-=|\*=|/=|\S")


class Tok:
    __slots__ = ("text", "line", "kind")

    def __init__(self, text: str, line: int):
        self.text = text
        self.line = line
        self.kind = "id" if re.match(r"[A-Za-z_]", text) else "num" if text[0].isdigit() else "op"

    def __repr__(self):
        return f"<{self.text}:{self.line}>"


def tokenize(text: str) -> list[Tok]:
    out, line, at = [], 1, 0
    for m in TOKEN.finditer(text):
        line += text.count("\n", at, m.start())          # the whitespace between tokens carries the line breaks
        out.append(Tok(m.group(0), line))
        at = m.start()
    return out


OPEN = {"(": ")", "[": "]", "{": "}"}
CLOSE = {v: k for k, v in OPEN.items()}


class Reader:
    def __init__(self, source: str):
        self.toks = tokenize(blank(source))
        self.match = self._match_brackets()
        self.lines: dict[int, tuple[Shape, str]] = {}
        self.kinds: dict[str, str] = {}
        self.sizes: list[str] = []   # in the order the program reads them; the first one is the size
        self.functions: dict[str, tuple[int, int]] = {}

    # -- structure
    def _match_brackets(self) -> dict[int, int]:
        match, stack = {}, []
        for i, tok in enumerate(self.toks):
            if tok.text in OPEN:
                stack.append(i)
            elif tok.text in CLOSE and stack and self.toks[stack[-1]].text == CLOSE[tok.text]:
                match[stack.pop()] = i
        return match

    def _scan(self):
        """Functions by name, the declared type of every container name, and the names that hold the input size."""
        toks, depth = self.toks, 0
        for i, tok in enumerate(toks):
            if tok.text == "{":
                depth += 1
            elif tok.text == "}":
                depth -= 1
            elif depth == 0 and tok.kind == "id" and i + 1 < len(toks) and toks[i + 1].text == "(":
                close = self.match.get(i + 1)
                if close and close + 1 < len(toks) and toks[close + 1].text == "{":
                    body_close = self.match.get(close + 1)
                    if body_close:
                        self.functions.setdefault(tok.text, (close + 2, body_close))
        self._declarations()
        self._sizes()

    def _declarations(self):
        toks = self.toks
        for i, tok in enumerate(toks):
            if tok.kind != "id":
                continue
            j = i
            if tok.text == "std" and i + 1 < len(toks) and toks[i + 1].text == "::":
                j = i + 2
            if j >= len(toks) or toks[j].text not in costs.STL_CONTAINERS_KINDS:
                continue
            if j > i and toks[j - 1].text != "::":
                continue
            k = j + 1
            if k < len(toks) and toks[k].text == "<":          # the template arguments: skip to the matching >
                level = 0
                while k < len(toks):
                    if toks[k].text == "<":
                        level += 1
                    elif toks[k].text == ">":
                        level -= 1
                        if level == 0:
                            k += 1
                            break
                    k += 1
            while k < len(toks) and toks[k].text == "*":        # vector<int>* v is still a vector
                k += 1
            if k < len(toks) and toks[k].kind == "id":
                self.kinds.setdefault(toks[k].text, toks[j].text)

    def _sizes(self):
        toks = self.toks
        for i, tok in enumerate(toks):
            if tok.text == "cin":
                for j in range(i + 1, min(i + 4, len(toks))):
                    if toks[j].text == ">>" and j + 1 < len(toks) and toks[j + 1].kind == "id":
                        if toks[j + 1].text not in self.sizes:
                            self.sizes.append(toks[j + 1].text)
            if tok.text in ("scanf", "fscanf") and i + 1 < len(toks) and toks[i + 1].text == "(":
                close = self.match.get(i + 1, i)
                for j in range(i + 2, close):
                    if toks[j].text == "&" and j + 1 < close and toks[j + 1].kind == "id":
                        if toks[j + 1].text not in self.sizes:
                            self.sizes.append(toks[j + 1].text)

    # -- shapes
    def expr_shape(self, lo: int, hi: int, line: int) -> Shape:
        """How big the thing between these tokens is: the input size, a container's size, a constant, or a refusal."""
        toks = [t.text for t in self.toks[lo:hi]]
        if not toks:
            raise Refuse(line, "an empty bound")
        if len(toks) == 1 and self.toks[lo].kind == "num":
            return CONST
        if len(toks) == 1 and toks[0] in self.sizes:
            return LINEAR
        if len(toks) == 1 and toks[0] in self.kinds:
            return LINEAR                                        # the container the program filled
        if len(toks) >= 3 and toks[-3:] == [".", "size", "("] or (len(toks) >= 4 and toks[-4:] == [".", "size", "(", ")"]):
            return LINEAR
        if toks[0] == "(" and toks[-1] == ")" and self.match.get(lo) == hi - 1:
            return self.expr_shape(lo + 1, hi - 1, line)
        raise Refuse(line, "'" + " ".join(toks)[:40] + "' is not a count in terms of the input size")

    def loop_shape(self, cond_lo: int, cond_hi: int, step_lo: int, step_hi: int, line: int) -> Shape:
        """A loop: the shape of its condition, with the step deciding linear against logarithmic."""
        text = [t.text for t in self.toks[cond_lo:cond_hi]]
        for op in ("<", "<=", ">", ">=", "!="):
            if op in text:
                at = cond_lo + text.index(op)
                target = self.expr_shape(at + 1, cond_hi, line) if op in ("<", "<=", "!=") else self.expr_shape(cond_lo, at, line)
                step = self.step_kind([t.text for t in self.toks[step_lo:step_hi]])
                if step == "log":
                    return LOG
                if step == "linear":
                    return target
                raise Refuse(line, "the loop's counter does not move by a fixed step")
        raise Refuse(line, "the loop's bound is not a comparison the reader can express")

    @staticmethod
    def step_kind(text: list[str]) -> str | None:
        for i, t in enumerate(text):
            if t in ("++", "--"):
                return "linear"
            if t in ("+=", "-="):
                return "linear"
            if t in ("*=", "/="):
                return "log"
            if t == "=" and i + 2 < len(text) and text[i + 1] in ("+", "-", "*", "/"):
                return "linear" if text[i + 1] in ("+", "-") else "log"
        return None

    # -- calls
    def call_shape(self, lo: int, hi: int, line: int) -> tuple[Shape, str] | None:
        toks = self.toks
        best: tuple[Shape, str] | None = None
        i = lo
        while i < hi:
            tok = toks[i]
            if tok.kind != "id":
                i += 1
                continue
            nxt = toks[i + 1].text if i + 1 < len(toks) else ""
            if nxt == "(" and tok.text in self.kinds:
                close = self.match.get(i + 1)
                if close is None:
                    raise Refuse(line, "a construction with no closing bracket")
                arg = self.expr_shape(i + 2, close, line) if close > i + 2 else CONST
                got = (arg, 'constructed with a size')
                i = close + 1
            elif nxt == "(" and tok.text not in ("for", "while", "if", "switch", "return", "sizeof", "catch"):
                got = self.free_call(tok.text, line)
                i += 1
            elif nxt == "." and i + 3 < len(toks) and toks[i + 3].text == "(":
                got = self.member_call(tok.text, toks[i + 2].text, line)
                i += 3
            elif nxt == "::" and i + 3 < len(toks) and toks[i + 3].text == "(":
                got = self.free_call(toks[i + 2].text, line)
                i += 3
            else:
                got = None
                i += 1
            if got is not None and (best is None or rank(got[0]) > rank(best[0])):
                best = got
        return best

    def free_call(self, name: str, line: int) -> tuple[Shape, str] | None:
        if name in self.functions:
            raise Refuse(line, f"a call to {name}() costs what its body costs, and reading other functions is not built yet")
        if name in costs.STL_ALGO:
            return cost_shape(costs.STL_ALGO[name]), f'{name}(), the STL algorithm'
        if name in costs.STL_FREE_CONSTANT:
            return CONST, f'{name}(), one value'
        raise Refuse(line, f"the cost of '{name}()' is not in the table")

    def member_call(self, obj: str, method: str, line: int) -> tuple[Shape, str] | None:
        kind = self.kinds.get(obj)
        if kind is None:
            raise Refuse(line, f"the cost of '{obj}.{method}()' is not known: the code does not say what '{obj}' holds")
        if (kind, method) in costs.STL_MEMBER:
            return cost_shape(costs.STL_MEMBER[(kind, method)]), f'{method}() on a {kind}'
        if method in ("size", "empty", "begin", "end", "back", "front", "top"):
            return CONST, f'{method}() on a {kind}'
        raise Refuse(line, f"the cost of '{obj}.{method}()' is not in the table for a {kind}")

    # -- walking
    def record(self, line: int, shape: Shape, why: str):
        """The costliest thing on a line wins it: one line can hold a loop and a statement after it
        (`for (...) x += 1; y += 2;`), and the loop's count is the line's count, so the statement must not overwrite it
        with a smaller shape. On a tie the later record wins, so the operation on the loop's own line keeps its reason
        (`push_back() on a vector`) instead of reading as the loop alone."""
        seen = self.lines.get(line)
        if seen is None or rank(shape) >= rank(seen[0]):
            self.lines[line] = (shape, why)

    def walk(self, lo: int, hi: int, mult: Shape, why: str):
        toks, i = self.toks, lo
        while i < hi:
            tok = toks[i]
            if tok.text == "{":
                close = self.match.get(i, hi - 1)
                self.walk(i + 1, close, mult, why)
                i = close + 1
                continue
            if tok.text == "for":
                close = self.match.get(i + 1)
                if close is None:
                    raise Refuse(tok.line, "a for with no header")
                head = [t.text for t in toks[i + 2:close]]
                if ";" in head:                                  # for (init; cond; step)
                    parts, start = [], i + 2
                    for j in range(i + 2, close):
                        if toks[j].text == ";":
                            parts.append((start, j)); start = j + 1
                    parts.append((start, close))
                    if len(parts) < 2:
                        raise Refuse(tok.line, "a for with no condition")
                    step_lo, step_hi = parts[2] if len(parts) > 2 else (parts[1][1], parts[1][1])
                    shape = self.loop_shape(parts[1][0], parts[1][1], step_lo, step_hi, tok.line)
                elif ":" in head:                                # for (int x : v)
                    at = i + 2 + head.index(":")
                    shape = self.expr_shape(at + 1, close, tok.line)
                else:
                    raise Refuse(tok.line, "a for header the reader does not know")
                body_lo, body_hi, i = self.body(i, close + 1, hi)
                inside = mul(mult, shape)
                self.record(tok.line, inside, f'inside a loop that runs {label(shape)} times' + (f', {why}' if why else ''))
                self.walk(body_lo, body_hi, inside, f'inside a loop that runs {label(shape)} times' + (f', {why}' if why else ''))
                continue
            if tok.text == "while" and i + 1 < hi and toks[i + 1].text == "(":
                close = self.match.get(i + 1)
                if close is None:
                    raise Refuse(tok.line, "a while with no header")
                cond_lo = i + 2
                body_lo, body_hi, i = self.body(i, close + 1, hi)
                if self.step_kind([t.text for t in toks[body_lo:body_hi]]) is None:
                    raise Refuse(tok.line, "a while whose counter does not move by a fixed step")
                shape = self.loop_shape(cond_lo, close, body_lo, body_hi, tok.line)
                inside = mul(mult, shape)
                self.record(tok.line, inside, f'inside a loop that runs {label(shape)} times' + (f', {why}' if why else ''))
                self.walk(body_lo, body_hi, inside, f'inside a loop that runs {label(shape)} times' + (f', {why}' if why else ''))
                continue
            if tok.text == "if":
                close = self.match.get(i + 1)
                if close is None:
                    raise Refuse(tok.line, "an if with no condition")
                got = self.call_shape(i + 2, close, tok.line)
                self.record(tok.line, mul(mult, got[0]) if got else mult, got[1] if got else why)
                body_lo, body_hi, i = self.body(i, close + 1, hi)
                self.walk(body_lo, body_hi, mult, why)
                continue
            if tok.text in ("do", "switch", "goto"):
                raise Refuse(tok.line, f"a {tok.text} statement is not read yet")
            # an expression statement, up to the next ; at this level
            end = i
            while end < hi and toks[end].text != ";":
                if toks[end].text in OPEN:
                    end = self.match.get(end, end)
                end += 1
            got = self.call_shape(i, end, tok.line)
            if got is None:
                self.record(tok.line, mult, why)
            else:
                self.record(tok.line, mul(mult, got[0]), got[1] + (f', {why}' if why else ''))
            i = end + 1


    def body(self, head_at: int, after: int, hi: int) -> tuple[int, int, int]:
        toks = self.toks
        j = after
        while j < hi and toks[j].text in ("const", "volatile"):
            j += 1
        if j < hi and toks[j].text == "{":
            close = self.match.get(j, hi - 1)
            return j + 1, close, close + 1
        # a single statement body: up to the next ; at this level
        end = j
        while end < hi and toks[end].text != ";":
            if toks[end].text in OPEN:
                end = self.match.get(end, end)
            end += 1
        return j, min(end + 1, hi), min(end + 1, hi)

    def run(self) -> dict:
        self._scan()
        entry = "main" if "main" in self.functions else None
        try:
            if entry is None:
                raise Refuse(1, "no main() to start from")
            lo, hi = self.functions[entry]
            self.walk(lo, hi, CONST, "")
        except Refuse as exc:
            return self._answer(None, exc)
        overall = CONST
        for shape, _ in self.lines.values():
            overall = bigger(overall, shape)
        return self._answer(overall, None)

    def _answer(self, overall: Shape | None, refused: Refuse | None) -> dict:
        lines = [{"line": line, "class": label(shape), "why": why} for line, (shape, why) in sorted(self.lines.items())]
        return {"known": refused is None and overall is not None,
                "class": label(overall) if overall is not None and refused is None else None,
                "size": self.sizes[0] if self.sizes else None,
                "entry": "main", "lines": lines,
                "refused": {"line": refused.line, "reason": refused.reason} if refused else None}


def cost_shape(cost: str, size: Shape = LINEAR) -> Shape:
    if cost == costs.CONSTANT:
        return CONST
    if cost == costs.LOG:
        return LOG
    if cost == costs.LINEAR:
        return size
    if cost == costs.NLOGN:
        return mul(size, LOG)
    return mul(size, size)


def analyze(source: str) -> dict:
    """Never raises: a program the reader cannot read comes back as no fixed class, with the line that stopped it."""
    try:
        return Reader(source).run()
    except Exception as exc:                      # a reader bug must not take the endpoint down
        return {"known": False, "class": None, "size": None, "entry": "main", "lines": [],
                "refused": {"line": 0, "reason": f"the C++ reader could not read this program ({exc.__class__.__name__})"}}
