"""Worker implementation. Internal protocol; use trace_capture.py to launch.

Every run starts a fresh interpreter, so what this file imports is paid on every run: it imports only modules built into
the interpreter (no re, enum or functools behind them). The standard json and ast modules would load those, about 10 ms
of a run's start; the few parts used here are taken from their C halves (_json, _ast) below instead."""
import _ast
import errno
import io
from itertools import islice
import marshal
import math
import os
import sys

try:
    from _collections import deque
except ImportError:            # an interpreter without the C half: the standard module
    from collections import deque

FunctionType, BuiltinFunctionType, ModuleType = type(lambda: None), type(len), type(sys)

_SLOT_SKIP = ("__dict__", "__weakref__")
_STDLIB_MODULES = ("builtins", "_collections", "collections")   # where a trusted items() lives
_SEQUENCE_BASES = (list, tuple, set, frozenset, deque)


def _mapping_items(value, t):
    """The entries of a mapping, read with a stdlib items() so a subclass's own items() (program code) never runs.

    OrderedDict is why this is not a type check: it keeps its own order and its own items(), so it is read through its
    own stdlib method, while a subclass that defines items() is read through the dict underneath it instead."""
    for klass in type.__getattribute__(t, "__mro__"):
        items = type.__getattribute__(klass, "__dict__").get("items")
        if items is None:
            continue
        # A stdlib items() is a descriptor on the class that owns it; anything else is a function the program wrote.
        if getattr(items, "__objclass__", None) is klass and klass.__module__ in _STDLIB_MODULES:
            return items(value)
        break                      # the class brings its own items(): never call it, read the dict underneath
    return dict.items(value) if isinstance(value, dict) else None


def _sequence_items(value, t):
    """(iterator, length) of a list, tuple, set or deque, through the stdlib base class: a subclass's own __iter__ and
    __len__ are program code and are not called. None when the object is not one of those."""
    for base in _SEQUENCE_BASES:
        if issubclass(t, base):
            return base.__iter__(value), base.__len__(value)
    return None


def _record_fields(value, t):
    """A namedtuple's fields by name: the names come from the class, the values through tuple.__getitem__."""
    if not isinstance(value, tuple):
        return None
    try:
        names = type.__getattribute__(t, "_fields")
    except AttributeError:
        return None
    if type(names) is not tuple or not names or any(type(n) is not str for n in names):
        return None
    try:
        return [(name, tuple.__getitem__(value, i)) for i, name in enumerate(names)]
    except (IndexError, TypeError):
        return None


def _slot_names(t):
    """Every name the class chain declares in __slots__, base first. Read from the types, never from the instance."""
    names = []
    try:
        mro = type.__getattribute__(t, "__mro__")
    except (AttributeError, TypeError):
        return names
    for klass in reversed(mro):
        try:
            slots = type.__getattribute__(klass, "__dict__").get("__slots__", ())
        except (AttributeError, TypeError):
            continue
        if type(slots) is str:
            slots = (slots,)
        try:
            iterator = iter(slots)
        except TypeError:
            continue
        for name in iterator:
            if type(name) is str and name not in _SLOT_SKIP and name not in names:
                names.append(name)
    return names


def _instance_fields(value, t):
    """An instance's own attributes: its __dict__ first, then whatever the class chain declares in __slots__. A slotted
    class has no __dict__ at all, which is why its objects used to be opaque. An empty list when the object has a place
    to keep state but has not used it yet (a slotted class before __init__ assigns anything), so that object is empty
    rather than opaque. None only when the class has neither a __dict__ nor any __slots__: then it has no state at all."""
    out = []
    try:
        data = object.__getattribute__(value, "__dict__")
    except (AttributeError, TypeError):
        data = None
    slots = _slot_names(t)
    if type(data) is not dict and not slots:
        return None
    if type(data) is dict:
        out.extend((k, v) for k, v in data.items() if type(k) is str)
    for name in slots:
        if any(k == name for k, _ in out):
            continue                   # a slot the instance also keeps in its __dict__: shown once
        try:
            out.append((name, object.__getattribute__(value, name)))
        except AttributeError:
            continue                   # a slot that was declared and never assigned
    return out


FILENAME = "<visualized>"


class TraceLimit(BaseException):
    """The capture stopped at one of the tracer's own caps. `which` says which: events, objects or stack_depth."""
    def __init__(self, which="events", limit=None):
        super().__init__(which)
        self.which, self.limit = which, limit


class OutputLimit(BaseException):
    pass


class BoundedOutput(io.StringIO):
    def __init__(self, limit):
        super().__init__()
        self.limit = limit

    def write(self, text):
        room = self.limit - self.tell()
        super().write(text[:room])
        if len(text) > room:
            raise OutputLimit()
        return len(text)


_INTS = {}


def _not_json(o):
    raise TypeError(f"Object of type {o.__class__.__name__} is not JSON serializable")


try:
    from _json import encode_basestring_ascii, make_encoder

    # Exactly what json.dumps(o, ensure_ascii=True, allow_nan=..., separators=...) runs underneath.
    def _encoder(allow_nan, separators, check_circular):
        encode = make_encoder({} if check_circular else None, _not_json, encode_basestring_ascii, None,
                              separators[1], separators[0], False, False, allow_nan)
        return lambda o: "".join(encode(o, 0))
except ImportError:            # no C half: the standard module
    def _encoder(allow_nan, separators, check_circular):
        import json
        return json.JSONEncoder(ensure_ascii=True, allow_nan=allow_nan, check_circular=check_circular,
                                separators=separators).encode

_ENCODE = _encoder(False, (",", ":"), False)
_ENCODE_FINAL = _encoder(True, (", ", ": "), True)      # as json.dumps(final, ensure_ascii=True) wrote it


# How many objects one snapshot may draw. Past it the snapshot keeps what fits and reports the rest as
# unreached_heap, the way the C++ recorder does: one enormous visible state is a drawing problem, not a reason to
# throw the recording away. The old cumulative cap of 300 stopped a run after it had *ever* seen 300 objects, so a
# search that creates and drops a board per move ended at a limit the reader could not see.
MAX_NODES_PER_SNAPSHOT = 300
# How much one run may keep an id for. Past either bound the oldest unreached objects are forgotten and nothing stops.
# The count keeps ids stable for ordinary programs; the byte bound is what keeps a program that churns through large
# objects alive: holding 2,000 lists of 20,000 ints would be about 1.4 GB against the worker's 256 MiB address-space
# limit, so it died with a memory error instead of a named limit. The byte figure is sys.getsizeof (the object itself,
# not what it points at), so it is a rough measure of the real footprint, deliberately set well under the limit.
MAX_TRACKED_IDS = 2000
MAX_TRACKED_BYTES = 32 * 1024 * 1024


class Encoder:
    """Run-local identities that follow what a snapshot draws, not what a run has ever touched.

    An id names one object; an object that stops being reachable from the captured roots gives its number back, and a
    later object that takes the number carries a generation suffix (`o13`, then `o13g2`), so a recycled number can never
    inherit another object's identity in the viewer. Only the current snapshot and the one before it hold references,
    which bounds the recorder's retention to two snapshots instead of the whole run.
    """
    def __init__(self):
        self.ids = {}          # id(obj) -> name, for objects drawn in this snapshot or the previous one
        self.held = {}         # id(obj) -> the object, so its address cannot be reused while its entry exists
        self.claimed = set()   # the ids the snapshot being taken has reached
        self.next_number = 1   # numbers are never reused: a new object always gets a new one
        self.released = []     # names released at the end of the last snapshot
        self.bytes = 0         # what the held objects themselves add up to (sys.getsizeof, shallow)

    def _name_for(self, value, oid):
        # Numbers are never handed out twice. Reusing one would put the same id on a different object, which the
        # viewer remembers the place and the highlight of; measured on his N-Queens search, recycling with a
        # generation suffix also broke the node pool's content sharing and grew the recording 4.7x (16.8 MB in 1,762
        # events, stopped by the 16 MiB cap, against 3.55 MB in 2,889 events before). A new object always gets a new
        # number, and the entry for a dead object is deleted, so a reused id() cannot find a stale name.
        number = self.next_number
        self.next_number += 1
        name = f"o{number}"
        self.ids[oid] = name
        self.held[oid] = value
        self.bytes += sys.getsizeof(value)
        return name

    def _release_unclaimed(self):
        """Forget the oldest objects the snapshot did not reach, but only once the tracked set is over budget.

        An id has to survive while the object can come back into view: with one snapshot of grace, a board that a
        suspended frame holds loses its id and comes back as a new object, which breaks the node pool's content
        sharing and cost 4.7x the bytes on his N-Queens search (16.8 MB in 1,762 events, stopped by the 16 MiB cap).
        So ids are kept for everything the run has touched, and the oldest unclaimed ones are dropped only to stay
        under MAX_TRACKED_IDS: a run that keeps creating objects no longer stops, it forgets the ones it can no
        longer reach. Popping the entry before dropping the reference keeps a reused id() from finding a stale name.
        """
        if len(self.ids) <= MAX_TRACKED_IDS and self.bytes <= MAX_TRACKED_BYTES:
            return
        for oid in [o for o in self.ids if o not in self.claimed]:
            if len(self.ids) <= MAX_TRACKED_IDS and self.bytes <= MAX_TRACKED_BYTES:
                break
            name = self.ids.pop(oid)
            self.bytes -= sys.getsizeof(self.held.pop(oid))
            self.released.append(name)

    def snapshot(self, frames, extra=None):
        heap = {}
        truncated = []
        unreached = {}
        self.claimed = set()
        self.released = []

        def encode(value, depth=0):
            t = type(value)
            if value is None or t in (bool, int):
                if t is int:
                    if value.bit_length() > 4096:
                        truncated.append("integer")
                        return {"kind": "truncated", "type": "int"}
                    # Small ints repeat in every snapshot: reuse one read-only dict per value.
                    if -256 <= value <= 1024:
                        cached = _INTS.get(value)
                        if cached is None:
                            cached = _INTS[value] = {"kind": "scalar", "type": "int", "value": value}
                        return cached
                return {"kind": "scalar", "type": t.__name__, "value": value}
            if t is float:
                return {"kind": "scalar", "type": "float",
                        "value": value if math.isfinite(value) else str(value)}
            if t is str:
                if len(value) > 1000:
                    truncated.append("string")
                return {"kind": "scalar", "type": "str", "value": value[:1000],
                        "truncated": len(value) > 1000}
            if t in (FunctionType, type, BuiltinFunctionType, ModuleType):
                return {"kind": "opaque", "type": t.__name__}
            oid = id(value)
            ref = self.ids.get(oid)
            if ref is not None and ref in heap:
                self.claimed.add(oid)
                return {"kind": "ref", "id": ref}
            if len(heap) >= MAX_NODES_PER_SNAPSHOT:
                # Over this snapshot's drawing budget: the reference itself is what gets left out, so no node is
                # promised for it. Counted once per object, with its own size as the best available measure.
                if oid not in unreached:
                    unreached[oid] = sys.getsizeof(value)
                if ref is not None:
                    self.claimed.add(oid)   # still reachable: keep its id, so it does not churn when the budget frees up
                return {"kind": "truncated", "type": "unreached"}
            if ref is None:
                ref = self._name_for(value, oid)
            else:
                self.claimed.add(oid)
            if depth > 16:
                truncated.append("depth")
                self.claimed.add(oid)   # reached but not drawn: keep its id rather than re-issuing one next snapshot
                return {"kind": "truncated", "type": "depth"}
            node = {"type": t.__name__}
            heap[ref] = node  # Register before recursion, so cycles terminate.
            if t in (list, tuple):
                node["items"] = [encode(x, depth + 1) for x in value[:40]]
                node["length"] = len(value)
                if len(value) > 40:
                    truncated.append("items")
                    node["truncated"] = True
            elif t is deque:
                # Front-to-back order, like list. The exact built-in only: a deque subclass keeps the fields/opaque path.
                node["items"] = [encode(x, depth + 1) for x in islice(value, 40)]
                node["length"] = len(value)
                if len(value) > 40:
                    truncated.append("items")
                    node["truncated"] = True
            elif t in (set, frozenset):
                # A set has no order of its own. Shown sorted when every element is a plain built-in number or string of
                # one kind (comparing those runs no program code); otherwise in iteration order. Never calls __lt__.
                kinds = {type(x) for x in value}
                members = list(value)
                if len(kinds) == 1 and kinds <= {int, float, str} or kinds and kinds <= {int, float}:
                    members.sort()
                node["items"] = [encode(x, depth + 1) for x in members[:40]]
                node["length"] = len(value)
                if len(value) > 40:
                    truncated.append("items")
                    node["truncated"] = True
            elif t is dict:
                node["entries"] = []
                node["length"] = len(value)
                for i, (key, item) in enumerate(value.items()):
                    if i == 40:
                        truncated.append("entries")
                        node["truncated"] = True
                        break
                    node["entries"].append([encode(key, depth + 1), encode(item, depth + 1)])
            else:
                # An object's state can sit in more than one place: mapping entries, sequence items, a namedtuple's
                # named fields, and its own attributes (an instance __dict__ and __slots__ descriptors). Read every
                # place that exists, each through stdlib code, and call the object opaque only when there is none.
                entries = _mapping_items(value, t)
                record = None if entries is not None else _record_fields(value, t)
                sequence = None if entries is not None or record is not None else _sequence_items(value, t)
                fields = _instance_fields(value, t)
                if entries is not None:
                    node["entries"] = []
                    node["length"] = len(entries)
                    for i, (key, item) in enumerate(entries):
                        if i == 40:
                            truncated.append("entries")
                            node["truncated"] = True
                            break
                        node["entries"].append([encode(key, depth + 1), encode(item, depth + 1)])
                elif record is not None:
                    node["fields"] = {}
                    for i, (name, item) in enumerate(record):
                        if i == 40:
                            truncated.append("fields")
                            node["truncated"] = True
                            break
                        node["fields"][name] = encode(item, depth + 1)
                elif sequence is not None:
                    node["items"] = []
                    node["length"] = sequence[1]
                    for i, item in enumerate(sequence[0]):
                        if i == 40:
                            truncated.append("items")
                            node["truncated"] = True
                            break
                        node["items"].append(encode(item, depth + 1))
                if fields:
                    shown = node.setdefault("fields", {})
                    for key, item in fields:
                        if len(shown) >= 40:
                            truncated.append("fields")
                            node["truncated"] = True
                            break
                        shown.setdefault(key[:1000], encode(item, depth + 1))
                elif fields == [] and not node.keys() - {"type", "truncated"}:
                    node["fields"] = {}   # a place to keep state with nothing in it yet: empty, not opaque
                if not node.keys() - {"type", "truncated"}:
                    node["opaque"] = True
            return {"kind": "ref", "id": ref}

        stack = []
        if len(frames) > 32:
            raise TraceLimit("stack_depth", 32)
        for index, frame in enumerate(frames):
            bindings = {}
            for name, value in _scope(frame, truncated).items():
                if name.startswith("__"):
                    continue
                if name.startswith("_cv"):
                    continue   # the access helpers the rewrite injects are the tracer's, never the program's
                if len(bindings) >= 40:
                    truncated.append("locals")
                    break
                bindings[name] = encode(value)
            stack.append({"depth": index, "function": frame.f_code.co_name,
                          "line": _lineno(frame), "locals": bindings})
        detail = encode(extra) if extra is not None else None
        self._release_unclaimed()
        if unreached:
            truncated.append("orphans")
        note = {"count": len(unreached), "bytes": sum(unreached.values())} if unreached else None
        return stack, heap, detail, sorted(set(truncated)), note


CO_OPTIMIZED = 0x0001


def _scope(frame, truncated):
    """A frame's variables, read without changing the program.

    Python 3.12 runs comprehensions inline (PEP 709), with their loop variables as hidden fast locals of the enclosing
    frame. In a frame that is not a function's (the module, a class body), reading frame.f_locals from a trace function
    makes Python write the dict back into those fast locals afterwards, and a hidden variable that is unbound at that
    moment becomes None: `[[m[r][c] for r in ...] for c in ...]` at the top level then fails with a TypeError, and a
    dict comprehension can silently compute the wrong result. So the module's variables are read from f_globals (the
    same dict, no write-back); a class body that holds a comprehension is not read at all (marked as left out); every
    function frame, and a class body without comprehensions, is read as before (3.13 fixed this with PEP 667)."""
    code = frame.f_code
    if code.co_flags & CO_OPTIMIZED:
        return frame.f_locals.copy()
    if code.co_name == "<module>":
        return dict(frame.f_globals)
    if code.co_nlocals:
        truncated.append("locals")
        return {}
    return frame.f_locals.copy()


def _lineno(frame):
    """The line an event points at. Python 3.12+ reports 0 for a just-created module frame's 'call' event
    (earlier versions reported the first line); fall back to the code's first line so events always point into the source."""
    return frame.f_lineno or frame.f_code.co_firstlineno


# ---- element accesses (see TRACE_FORMAT.md, "accesses") ----------------------------------------
# The source is rewritten before it is compiled so the tracer learns which cell, row or key the code touched.
# The helpers only note and then do exactly what the original expression did; they never change a result.
ACCESS_CAP = 8
_ModuleType = type(sys)


class AccessLog:
    """Accesses seen since the last written event. A Python line event fires before its line runs, so the accesses a
    line performs are attached to the next record: the trace function holds each record back until the next event."""

    def __init__(self):
        self.items = []

    def note(self, container, index, mode, line):
        try:
            self.items.append((id(container), index, mode, line, isinstance(container, dict)))
            if len(self.items) > ACCESS_CAP:
                del self.items[0]
        except Exception:
            pass

    def note_field(self, obj, name, mode, line):
        """obj.name: only an instance that holds the name in its own dict (or slots) has a field to point at."""
        try:
            if isinstance(obj, (type, _ModuleType)):
                return
            own = getattr(obj, "__dict__", None)
            if own is None:
                if name not in getattr(type(obj), "__slots__", ()):
                    return
            elif name not in own and mode == "read":
                return                            # a method or class attribute: not a field of this object
            self.items.append((id(obj), name, mode, line, "field"))
            if len(self.items) > ACCESS_CAP:
                del self.items[0]
        except Exception:
            pass

    def drain(self, ids):
        if not self.items:
            return None
        out = []
        for oid, index, mode, line, kind in self.items:
            heap_id = ids.get(oid)
            if heap_id is None:
                continue                      # the object was never captured: no mark, never a guess
            entry = {"id": heap_id, "mode": mode, "line": line}
            if kind == "field":
                entry["field"] = index
            elif kind is True:                # a dict: the key itself, whatever scalar it is
                if not (index is None or isinstance(index, (bool, int, str))):
                    continue
                entry["key"] = index
            elif isinstance(index, bool):
                continue
            elif isinstance(index, int):
                entry["cell"] = index
            elif isinstance(index, str):
                entry["key"] = index
            else:
                continue
            out.append(entry)
        self.items.clear()
        return out or None


ACCESS = AccessLog()


def _cv_get(container, index):
    ACCESS.note(container, index, "read", sys._getframe(1).f_lineno)
    return container[index]


def _cv_set(value, container, index):
    # The value comes first because Python evaluates the right-hand side before the container and the index.
    ACCESS.note(container, index, "write", sys._getframe(1).f_lineno)
    container[index] = value
    return value


def _cv_aug(container, index):
    ACCESS.note(container, index, "readwrite", sys._getframe(1).f_lineno)


def _cv_attr(obj, name):
    ACCESS.note_field(obj, name, "read", sys._getframe(1).f_lineno)
    return getattr(obj, name)


def _cv_setattr(value, obj, name):
    # The value comes first because Python evaluates the right-hand side before the object on the left of the dot.
    ACCESS.note_field(obj, name, "write", sys._getframe(1).f_lineno)
    setattr(obj, name, value)


def _cv_augattr(obj, name):
    ACCESS.note_field(obj, name, "readwrite", sys._getframe(1).f_lineno)


def _cv_iter(seq, index):
    if isinstance(seq, (str, bytes, bytearray, set, frozenset)):
        return                      # no cells to point at: a position in a string or set means nothing on screen
    ACCESS.note(seq, index, "read", sys._getframe(1).f_lineno)


def _cv_enum(seq):
    """A dict loop hands over keys, so the note carries the key; the loop variable still gets the key, not a position."""
    return ((key, key) for key in seq) if isinstance(seq, dict) else enumerate(seq)


INDEX = "__cv_index__"


def _fields(node):
    for field in node._fields:
        try:
            yield field, getattr(node, field)
        except AttributeError:
            pass


def _children(node):
    for _, value in _fields(node):
        if isinstance(value, _ast.AST):
            yield value
        elif isinstance(value, list):
            for item in value:
                if isinstance(item, _ast.AST):
                    yield item


class _NodeTransformer:
    """ast.NodeTransformer, as in the standard library."""
    def visit(self, node):
        return getattr(self, "visit_" + node.__class__.__name__, self.generic_visit)(node)

    def generic_visit(self, node):
        for field, old_value in _fields(node):
            if isinstance(old_value, list):
                new_values = []
                for value in old_value:
                    if isinstance(value, _ast.AST):
                        value = self.visit(value)
                        if value is None:
                            continue
                        if not isinstance(value, _ast.AST):
                            new_values.extend(value)
                            continue
                    new_values.append(value)
                old_value[:] = new_values
            elif isinstance(old_value, _ast.AST):
                new_node = self.visit(old_value)
                if new_node is None:
                    delattr(node, field)
                else:
                    setattr(node, field, new_node)
        return node


def _copy_location(new_node, old_node):
    """ast.copy_location, as in the standard library."""
    for attr in ("lineno", "col_offset", "end_lineno", "end_col_offset"):
        if attr in old_node._attributes and attr in new_node._attributes:
            value = getattr(old_node, attr, None)
            if value is not None or (hasattr(old_node, attr) and attr.startswith("end_")):
                setattr(new_node, attr, value)
    return new_node


def _fix_missing_locations(node):
    """ast.fix_missing_locations, as in the standard library."""
    def fix(node, lineno, col_offset, end_lineno, end_col_offset):
        if "lineno" in node._attributes:
            if not hasattr(node, "lineno"):
                node.lineno = lineno
            else:
                lineno = node.lineno
        if "end_lineno" in node._attributes:
            if getattr(node, "end_lineno", None) is None:
                node.end_lineno = end_lineno
            else:
                end_lineno = node.end_lineno
        if "col_offset" in node._attributes:
            if not hasattr(node, "col_offset"):
                node.col_offset = col_offset
            else:
                col_offset = node.col_offset
        if "end_col_offset" in node._attributes:
            if getattr(node, "end_col_offset", None) is None:
                node.end_col_offset = end_col_offset
            else:
                end_col_offset = node.end_col_offset
        for child in _children(node):
            fix(child, lineno, col_offset, end_lineno, end_col_offset)
    fix(node, 1, 0, 1, 0)
    return node


def _walk(node):
    """Every node of the tree (ast.walk; the order differs, which no caller here depends on)."""
    todo = [node]
    while todo:
        node = todo.pop()
        todo.extend(_children(node))
        yield node


class ast:
    """The parts of the standard ast module used here: the node classes come from _ast, the four helpers are above."""
    NodeTransformer = _NodeTransformer
    copy_location = staticmethod(_copy_location)
    fix_missing_locations = staticmethod(_fix_missing_locations)
    walk = staticmethod(_walk)

    @staticmethod
    def parse(source, filename):
        return compile(source, filename, "exec", _ast.PyCF_ONLY_AST, dont_inherit=True)


for _name in dir(_ast):
    if not _name.startswith("_"):
        setattr(ast, _name, getattr(_ast, _name))


def _pure(node):
    """True when evaluating this expression twice cannot be seen: a name, a literal, or a tuple or list of them.
    A call, an attribute (a property can do work) and a subscript (a mapping can be a class) are not pure."""
    if isinstance(node, (ast.Name, ast.Constant)):
        return True
    if isinstance(node, (ast.Tuple, ast.List)):
        return all(_pure(e) for e in node.elts)
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)) and _pure(node.operand):
        return True
    return False


class AccessTransform(ast.NodeTransformer):
    """v[i] -> _cv_get(v, i); v[i] = x -> _cv_set(x, v, i); v[i] += x -> note, then the original statement, only when
    v and i are side-effect free; for x in seq -> for __cv_index__, x in _cv_enum(seq) plus one note. Slices, del,
    chained assignment, attribute access and `for x in expr` where expr is not a bare name are left alone (documented
    false negatives). Every rewritten node keeps its original line, so stepping does not move."""

    def visit_Subscript(self, node):
        self.generic_visit(node)
        if isinstance(node.slice, ast.Slice) or not isinstance(node.ctx, ast.Load):
            return node
        call = ast.Call(func=ast.Name(id="_cv_get", ctx=ast.Load()), args=[node.value, node.slice], keywords=[])
        return ast.copy_location(call, node)

    # obj.field: a read or a plain assignment is rewritten for any object expression (the value is passed first, so the
    # order stays the original's); `+=` only for a plain `name.field`, because the note and the update would evaluate it
    # twice. `v[i] += x` is noted the same way, only when `v` and `i` are side-effect free. Names the compiler mangles
    # (__x) and dunders are left alone: getattr would not mangle them.
    @staticmethod
    def _plain_attr(t):
        return isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and not t.attr.startswith("__")

    def visit_Attribute(self, node):
        self.generic_visit(node)
        if not isinstance(node.ctx, ast.Load) or node.attr.startswith("__"):
            return node
        call = ast.Call(func=ast.Name(id="_cv_attr", ctx=ast.Load()), args=[node.value, ast.Constant(node.attr)], keywords=[])
        return ast.copy_location(call, node)

    # A pattern (`case a.b:`, `case Cls.Inner():`) may only hold a dotted name, never a call: leave its names alone.
    def visit_MatchValue(self, node):
        return node

    def visit_MatchClass(self, node):
        node.patterns = [self.visit(p) for p in node.patterns]
        node.kwd_patterns = [self.visit(p) for p in node.kwd_patterns]
        return node

    def visit_MatchMapping(self, node):
        node.patterns = [self.visit(p) for p in node.patterns]
        return node

    def visit_Assign(self, node):
        self.generic_visit(node)
        if len(node.targets) == 1 and isinstance(node.targets[0], ast.Attribute) and not node.targets[0].attr.startswith("__"):
            t = node.targets[0]
            call = ast.Call(func=ast.Name(id="_cv_setattr", ctx=ast.Load()), args=[node.value, t.value, ast.Constant(t.attr)], keywords=[])
            return ast.copy_location(ast.Expr(value=call), node)
        if len(node.targets) == 1:
            t = node.targets[0]
            if isinstance(t, ast.Subscript) and not isinstance(t.slice, ast.Slice):
                call = ast.Call(func=ast.Name(id="_cv_set", ctx=ast.Load()), args=[node.value, t.value, t.slice], keywords=[])
                return ast.copy_location(ast.Expr(value=call), node)
        return node

    def visit_AugAssign(self, node):
        self.generic_visit(node)
        t = node.target
        if self._plain_attr(t):
            note = ast.Expr(value=ast.Call(func=ast.Name(id="_cv_augattr", ctx=ast.Load()), args=[t.value, ast.Constant(t.attr)], keywords=[]))
            return [ast.copy_location(note, node), node]
        if isinstance(t, ast.Subscript) and not isinstance(t.slice, ast.Slice) and _pure(t.value) and _pure(t.slice):
            note = ast.Expr(value=ast.Call(func=ast.Name(id="_cv_aug", ctx=ast.Load()), args=[t.value, t.slice], keywords=[]))
            return [ast.copy_location(note, node), node]
        return node

    def visit_For(self, node):
        self.generic_visit(node)
        if isinstance(node.iter, ast.Name):
            note = ast.Expr(value=ast.Call(func=ast.Name(id="_cv_iter", ctx=ast.Load()),
                                           args=[node.iter, ast.Name(id=INDEX, ctx=ast.Load())], keywords=[]))
            node.iter = ast.Call(func=ast.Name(id="_cv_enum", ctx=ast.Load()), args=[node.iter], keywords=[])
            node.target = ast.Tuple(elts=[ast.Name(id=INDEX, ctx=ast.Store()), node.target], ctx=ast.Store())
            node.body.insert(0, ast.copy_location(note, node))
            ast.fix_missing_locations(node)
        return node


def instrument(tree):
    """The transformed tree, with every new node carrying the line of the code it stands for."""
    out = AccessTransform().visit(tree)
    ast.fix_missing_locations(out)
    return out


def _delta(old, new):
    """`new` as a change to `old` (an earlier variant of the same object): changed top-level fields in "set", and items
    appended at the end in "append". None when the two differ in more than that (the full node is stored instead).
    Lists show at most 40 items, so most of a long run is a list whose items are unchanged and only `length` moves."""
    if old.keys() != new.keys():
        return None
    delta = {}
    changed = {k: new[k] for k in new if k != "items" and old[k] != new[k]}
    if changed:
        delta["set"] = changed
    a, b = old.get("items"), new.get("items")
    if isinstance(a, list) and isinstance(b, list) and a != b:
        if len(b) <= len(a) or b[:len(a)] != a:
            return None
        delta["append"] = b[len(a):]
    elif "items" in new and a != b:
        return None
    return delta or None


def run(root):
    # Best effort Unix limits. Windows relies on the parent's wall timeout.
    resource_limits = False
    with open(os.path.join(root, "request.marshal"), "rb") as f:
        req = marshal.load(f)                       # written by the launcher (trace_capture.py), never by the program
    try:
        import resource
        # CPU backstop: a bit above the wall-clock limit, so the parent's timeout decides first.
        cpu = max(3, int(req.get("cpu_seconds", 3)))
        resource.setrlimit(resource.RLIMIT_AS, (256 * 1024**2, 256 * 1024**2))
        # Twice the recording limit below: the file limit is the last-resort backstop, and the counted writes end
        # the run cleanly before it, so the final record can still be written.
        resource.setrlimit(resource.RLIMIT_FSIZE, (2 * RECORDING_LIMIT, 2 * RECORDING_LIMIT))
        resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))
        resource_limits = True
    except (ImportError, ValueError, OSError):
        pass
    stdout = BoundedOutput(req["max_output"])
    stderr = BoundedOutput(req["max_output"])
    sys.stdin = io.StringIO(req["stdin"])
    sys.stdout, sys.stderr = stdout, stderr
    encoder = Encoder()
    pooled = bool(req.get("pooled"))
    node_ids, frame_ids, out_len = {}, {}, {"stdout": ("", 0), "stderr": ("", 0)}
    last_node, used_delta = {}, False
    count = 0
    status = "ok"
    error = None
    limit_hit = None
    diagnostics = []
    # Pooled output (node-pool/2, see frontend/src/parseTrace.ts): each distinct heap node and frame list is written once
    # to its own file; an event refers to them by position. Output text is appended as it grows; an event stores its length.
    side = {}
    if pooled:
        for name in ("nodes", "frames", "stdout", "stderr"):
            side[name] = CountedFile(open(os.path.join(root, name + ".txt"), "w", encoding="utf-8", errors="surrogatepass", newline="", buffering=1))

    access_stream = [None]
    # Record only from a chosen line: until that line is about to run for the first time, events are skipped (no
    # snapshot, no budget used); from then on everything is recorded as usual, starting from the full state there.
    start_line = req.get("start_line")
    started = [not start_line]

    def flush_accesses(step):
        """Accesses are a separate, optional file keyed by step: the event stream is written exactly as before, so a
        run that is killed loses nothing it used to keep. Readers attach each entry to that step's event."""
        found = ACCESS.drain(encoder.ids)
        if not found or step < 0:
            return
        if access_stream[0] is None:
            access_stream[0] = CountedFile(open(os.path.join(root, "accesses.jsonl"), "w", encoding="utf-8", buffering=1))
        access_stream[0].write(_ENCODE({"step": step, "accesses": found}) + "\n")

    def u16(key, text):
        # Lengths are in UTF-16 units because that is what the viewer's string slice counts.
        last, n = out_len[key]
        if text == last:
            return n
        n = len(text) if text.isascii() else len(text.encode("utf-16-le")) // 2
        side[key].write(text[len(last):] if text.startswith(last) else "")
        out_len[key] = (text, n)
        return n

    with CountedFile(open(os.path.join(root, "events.jsonl"), "w", encoding="utf-8", buffering=1)) as stream:
        def trace(frame, event, arg):
            nonlocal count, used_delta
            if frame.f_code.co_filename != FILENAME:
                return None
            if event not in ("line", "call", "return", "exception"):
                return trace
            if not started[0]:
                ACCESS.items.clear()        # accesses before the start belong to no recorded step
                if event != "line" or frame.f_lineno != start_line:
                    return trace
                started[0] = True
            if count >= req["max_events"]:
                raise TraceLimit("events", req["max_events"])
            flush_accesses(count - 1)   # what the previous line touched; a line event fires before its own line runs
            frames = []
            cursor = frame
            while cursor:
                if cursor.f_code.co_filename == FILENAME:
                    frames.append(cursor)
                cursor = cursor.f_back
            stack, heap, result, truncated, unreached = encoder.snapshot(
                list(reversed(frames)), arg if event == "return" else None)
            try:
                if pooled:
                    links = {}
                    for oid, node in heap.items():
                        text = _ENCODE(node)
                        i = node_ids.get(text)
                        if i is None:
                            i = node_ids[text] = len(node_ids)
                            # An object that only changed a few fields (or grew a list) since its last variant is stored as that variant plus the change.
                            before = last_node.get(oid)
                            delta = _delta(before[1], node) if before is not None else None
                            if delta is not None:
                                side["nodes"].write('{"delta_of":%d,%s}\n' % (before[0], _ENCODE(delta)[1:-1]))
                                used_delta = True
                            else:
                                side["nodes"].write(text + "\n")
                        last_node[oid] = (node_ids[text], node)
                        links[oid] = i
                    ftext = _ENCODE(stack)
                    fi = frame_ids.get(ftext)
                    if fi is None:
                        fi = frame_ids[ftext] = len(frame_ids)
                        side["frames"].write(ftext + "\n")
                    record = {"step": count, "event": event, "line": _lineno(frame),
                              "frames": fi, "heap": links, "stdout": u16("stdout", stdout.getvalue()),
                              "stderr": u16("stderr", stderr.getvalue()), "truncated": truncated}
                    for gone in encoder.released:
                        last_node.pop(gone, None)   # a released id must never lend its last node to a new object
                else:
                    record = {"step": count, "event": event, "line": _lineno(frame),
                              "frames": stack, "heap": heap, "stdout": stdout.getvalue(),
                              "stderr": stderr.getvalue(), "truncated": truncated}
                if unreached is not None:
                    record["unreached_heap"] = unreached
                if event == "return":
                    record["return_value"] = result or {"kind": "scalar", "type": "NoneType", "value": None}
                if event == "exception":
                    record["exception_type"] = arg[0].__name__
                stream.write(_ENCODE(record) + "\n")
            except OSError as exc:
                # The recording file reached its size limit (RLIMIT_FSIZE). Python ignores SIGXFSZ, so without this the
                # error would reach the user's program as an OSError and be reported as a bug in their code.
                if exc.errno == errno.EFBIG:
                    raise TraceLimit("recording_size", 16 * 1024 * 1024)
                raise
            count += 1
            return trace
        try:
            # Explicitly reject constructs whose scheduling this starter cannot model.
            try:
                tree = ast.parse(req["source"], FILENAME)
            except (SyntaxError, ValueError) as exc:
                # The program never started: report where and why the parser stopped, the way the C++ side reports
                # compile errors, so the UI can show it in Findings instead of an empty recording.
                status, error, found = "error", *_parse_failure(exc)
                diagnostics.append(found)
                tree = None
            if tree is None:
                pass
            elif any(isinstance(node, (ast.Yield, ast.YieldFrom, ast.Await, ast.AsyncFunctionDef, ast.AsyncFor, ast.AsyncWith, ast.GeneratorExp)) for node in ast.walk(tree)):
                status = "unsupported"
            else:
                # The rewritten tree is what runs: it notes the cell, row or key each line touches, then does the same
                # thing the original expression did. Line numbers are preserved, so stepping is unchanged.
                code = compile(instrument(tree), FILENAME, "exec")
                sys.settrace(trace)
                exec(code, {"__name__": "__main__", "_cv_get": _cv_get, "_cv_set": _cv_set,
                            "_cv_aug": _cv_aug, "_cv_iter": _cv_iter, "_cv_enum": _cv_enum,
                            "_cv_attr": _cv_attr, "_cv_setattr": _cv_setattr, "_cv_augattr": _cv_augattr})
        except TraceLimit as hit:
            status = "trace_limit"
            limit_hit = {"kind": hit.which, "limit": hit.limit}
        except OutputLimit:
            status = "output_limit"
            limit_hit = {"kind": "output_chars", "limit": req["max_output"]}
        except BaseException as exc:
            sys.settrace(None)   # nothing below should be recorded as a step of the user's program
            status = "error"
            error = {"type": type(exc).__name__}
            if isinstance(exc, MemoryError):
                limit_hit = {"kind": "memory", "limit": 256 * 1024 * 1024}
            if isinstance(exc, SyntaxError):
                error["line"] = exc.lineno
            else:
                line = _user_line(exc)
                if line:
                    error["line"] = line
                message = _safe_message(exc)
                if message:
                    error["message"] = message
                if isinstance(exc, SystemExit):
                    found = {"source": "runtime", "severity": "info", "kind": "exit-code",
                             "message": "The program called exit(%s)." % (message or "")}
                else:
                    found = {"source": "runtime", "severity": "error", "kind": "uncaught-exception",
                             "message": "Uncaught %s%s" % (error["type"], ": " + message if message else "")}
                if line:
                    found["line"] = line
                diagnostics.append(found)
        finally:
            sys.settrace(None)
    flush_accesses(count - 1)
    for f in side.values():
        f.close()
    if access_stream[0] is not None:
        access_stream[0].close()
    if pooled and used_delta:
        with open(os.path.join(root, "deltas.flag"), "w") as f:
            f.write("1")
    final = {"status": status, "complete": status in ("ok", "error"),
             "stdout": stdout.getvalue(), "stderr": stderr.getvalue(),
             "resource_limits_applied": resource_limits}
    if limit_hit:
        final["limit_hit"] = limit_hit
    if error:
        final["error"] = error
    if start_line:
        final["start_line"] = start_line
        if not started[0]:
            diagnostics.append({"source": "runtime", "severity": "info", "kind": "start-line-not-reached", "line": start_line,
                                "message": f"Line {start_line} never ran, so nothing was recorded. Choose a line the program reaches."})
    if diagnostics:
        final["diagnostics"] = diagnostics
    with open(os.path.join(root, "final.json"), "w", encoding="utf-8") as f:
        f.write(_ENCODE_FINAL(final))


RECORDING_LIMIT = 16 * 1024 * 1024      # bytes of recording one file may hold before the run ends as a size limit


class CountedFile:
    """A file the recording is written to, counting its own bytes and ending the run as a size limit before the file
    limit is reached.

    RLIMIT_FSIZE alone cannot report a size limit: once it refuses a write, every later write fails too, so the final
    record could not be written and the run came back as worker_error with no limit named. Counting the bytes stops the
    run one write early, with the steps recorded so far kept and the reason named. The file limit stays as a backstop for
    a write this does not see.
    """
    def __init__(self, handle, limit=RECORDING_LIMIT):
        self._handle, self._limit, self.written = handle, limit, 0

    def write(self, text):
        size = len(text) if text.isascii() else len(text.encode("utf-8", "surrogatepass"))
        if self.written + size > self._limit:
            raise TraceLimit("recording_size", self._limit)
        self.written += size
        return self._handle.write(text)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return self._handle.__exit__(*exc)

    def __getattr__(self, name):
        return getattr(self._handle, name)


MAX_MESSAGE = 300
_PLAIN = (str, int, float, bool, type(None))


def _user_line(exc):
    """Line of the user's program where an uncaught exception came from: the deepest traceback entry in their file."""
    line, tb = None, exc.__traceback__
    while tb is not None:
        if tb.tb_frame.f_code.co_filename == FILENAME:
            line = tb.tb_lineno
        tb = tb.tb_next
    return line if type(line) is int and line >= 1 else None


def _safe_message(exc):
    """The exception's message, but only when building it cannot run code from the user's program: the exception must
    be a built-in class (not a subclass they wrote) and every value str() would read must be a plain built-in value.
    Otherwise None, and the UI shows just the type. Capped at MAX_MESSAGE characters."""
    cls = type(exc)
    if cls.__module__ != "builtins" or not all(type(a) in _PLAIN for a in exc.args):
        return None
    if isinstance(exc, OSError) and not all(type(getattr(exc, k, None)) in _PLAIN for k in ("filename", "filename2")):
        return None
    try:
        message = str(exc)
    except Exception:
        return None
    return message[:MAX_MESSAGE] if type(message) is str and message else None


def _parse_failure(exc):
    """(error, diagnostic) for source the parser rejected. The message is the parser's own text, never the result of
    calling str() on an object from the user's program (nothing of theirs has run yet), and it is length-capped."""
    message = exc.msg if isinstance(exc, SyntaxError) else (exc.args[0] if exc.args else "")
    if type(message) is not str or not message:
        message = "invalid syntax"
    message = message[:MAX_MESSAGE]
    error = {"type": type(exc).__name__ if isinstance(exc, SyntaxError) else "SyntaxError", "message": message}
    found = {"source": "compiler", "severity": "error", "kind": "syntax-error", "message": message}
    line = getattr(exc, "lineno", None)
    if type(line) is int and line >= 1:
        error["line"] = found["line"] = line
        column = getattr(exc, "offset", None)
        if type(column) is int and column >= 1:
            error["column"] = found["column"] = column
    return error, found


def wait_for_go():
    """Warm start (trace_capture.WarmPool): everything is imported, so wait for the launcher's "go" on stdin, then put
    /dev/null in its place, as in a cold start: the program's input comes from the request, never from the pipe."""
    import resource  # noqa: F401  (imported here, before the run, like the rest)
    go = sys.stdin.buffer.readline()
    devnull = os.open(os.devnull, os.O_RDONLY)
    os.dup2(devnull, 0)
    os.close(devnull)
    if go != b"go\n":                 # the launcher stopped without a run (a server shutting down)
        sys.exit(0)


if __name__ == "__main__":
    if sys.argv[1] == "--wait":
        wait_for_go()
        run(sys.argv[2])
    else:
        run(sys.argv[1])
