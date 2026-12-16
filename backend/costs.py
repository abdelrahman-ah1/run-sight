"""What a known library operation costs, and what is not known.

complexity.py charges a line one unit of work unless something tells it otherwise. This table is that something: it says
what a builtin, a container method, an STL container operation or an STL algorithm costs in terms of the size of the
thing it works on, so `seen.add(x)` inside a loop over n is charged one unit (a set insert is constant) while `sorted(a)`
inside the same loop is charged n log n.

An operation that is not in the table is not guessed at. The reader refuses the program and names the call it did not
know, because a made-up class teaches the wrong thing.

The STL half is applied by the C++ reader (`backend/cpp_complexity.py`): it charges a call whose container type is
written in the code from `STL_MEMBER` and `STL_ALGO`, which match the rows below. An unknown call is still refused.
"""

CONSTANT, LOG, LINEAR, NLOGN, QUADRATIC = 'constant', 'log n', 'n', 'n log n', 'n²'

# Python: (cost, what it is). `sorted` and `sort` charge their argument's size times log of it; the rest charge the size
# of the container they work on. A name the reader cannot type-check is not assumed: see UNKNOWN_POLICY below.
PYTHON_BUILTINS = {
    'sorted': (NLOGN, 'sorting every item'),
    'sum': (LINEAR, 'adding up every item'),
    'min': (LINEAR, 'looking at every item'),
    'max': (LINEAR, 'looking at every item'),
    'any': (LINEAR, 'looking at every item'),
    'all': (LINEAR, 'looking at every item'),
    'list': (LINEAR, 'copying every item'),
    'set': (LINEAR, 'hashing every item'),
    'dict': (LINEAR, 'hashing every item'),
    'tuple': (LINEAR, 'copying every item'),
    'reversed': (CONSTANT, 'a view, no work'),
    'enumerate': (CONSTANT, 'a view, no work'),
    'zip': (CONSTANT, 'a view, no work'),
    'range': (CONSTANT, 'a view, no work'),
    'len': (CONSTANT, 'a length'),
    'print': (CONSTANT, 'one write'),
    'input': (CONSTANT, 'one read'),
    'int': (CONSTANT, 'one conversion'),
    'float': (CONSTANT, 'one conversion'),
    'str': (CONSTANT, 'one conversion'),
    'abs': (CONSTANT, 'one operation'),
}

# Python methods, by the type the reader can see the name holding. `list` covers tuple and str as well, since a scan is a
# scan: `x in a_list`, `a_list.index(v)` and `a_list.count(v)` all walk the items.
PYTHON_METHODS = {
    'list': {
        'append': (CONSTANT, 'one write at the end'),
        'pop': (CONSTANT, 'one item off the end'),
        'sort': (NLOGN, 'sorting every item'),
        'reverse': (LINEAR, 'swapping every item'),
        'insert': (LINEAR, 'shifting the items after it'),
        'remove': (LINEAR, 'scanning for the value'),
        'index': (LINEAR, 'scanning for the value'),
        'count': (LINEAR, 'scanning for the value'),
        'copy': (LINEAR, 'copying every item'),
        'extend': (LINEAR, 'copying every item'),
        'clear': (LINEAR, 'dropping every item'),
    },
    'set': {
        'add': (CONSTANT, 'one hash and one slot'),
        'discard': (CONSTANT, 'one hash and one slot'),
        'remove': (CONSTANT, 'one hash and one slot'),
        'pop': (CONSTANT, 'one slot'),
        'copy': (LINEAR, 'hashing every item'),
        'union': (LINEAR, 'hashing every item'),
        'intersection': (LINEAR, 'hashing every item'),
        'difference': (LINEAR, 'hashing every item'),
        'update': (LINEAR, 'hashing every item'),
        'clear': (LINEAR, 'dropping every item'),
    },
    'dict': {
        'get': (CONSTANT, 'one hash and one slot'),
        'setdefault': (CONSTANT, 'one hash and one slot'),
        'pop': (CONSTANT, 'one hash and one slot'),
        'keys': (CONSTANT, 'a view, no work'),
        'values': (CONSTANT, 'a view, no work'),
        'items': (CONSTANT, 'a view, no work'),
        'copy': (LINEAR, 'hashing every item'),
        'update': (LINEAR, 'hashing every item'),
        'clear': (LINEAR, 'dropping every item'),
    },
    'deque': {
        'append': (CONSTANT, 'one write at the end'),
        'appendleft': (CONSTANT, 'one write at the front'),
        'pop': (CONSTANT, 'one write at the end'),
        'popleft': (CONSTANT, 'one write at the front'),
        'rotate': (LINEAR, 'moving every item'),
        'extend': (LINEAR, 'copying every item'),
    },
    'heap': {
        'push': (LOG, 'sifting up the heap'),
        'pop': (LOG, 'sifting down the heap'),
        'pushpop': (LOG, 'sifting down the heap'),
        'heapify': (LINEAR, 'sifting every item'),
    },
}

# A call whose cost depends on its argument rather than on the container alone: `a.pop()` takes the last item in one
# step, while `a.pop(0)` shifts every item after it down by one. Keyed by the literal argument the code writes.
PYTHON_ARGUMENT_COSTS = {
    ('list', 'pop'): {0: (LINEAR, 'popping the first item shifts every item after it')},
}


# Strings: a scan is a scan, and building one costs the characters it is made of.
STR_METHODS = {
    'split': (LINEAR, 'scanning the string'),
    'splitlines': (LINEAR, 'scanning the string'),
    'strip': (LINEAR, 'scanning the string'),
    'lstrip': (LINEAR, 'scanning the string'),
    'rstrip': (LINEAR, 'scanning the string'),
    'replace': (LINEAR, 'scanning the string'),
    'find': (LINEAR, 'scanning the string'),
    'rfind': (LINEAR, 'scanning the string'),
    'index': (LINEAR, 'scanning the string'),
    'count': (LINEAR, 'scanning the string'),
    'join': (LINEAR, 'copying every piece'),
    'upper': (LINEAR, 'touching every character'),
    'lower': (LINEAR, 'touching every character'),
    'startswith': (CONSTANT, 'looking at the front'),
    'endswith': (CONSTANT, 'looking at the end'),
    'isdigit': (LINEAR, 'scanning the string'),
    'isalpha': (LINEAR, 'scanning the string'),
    'format': (LINEAR, 'copying every piece'),
}

# Methods whose cost does not depend on which container they are on, so an untyped name is still fine.
PYTHON_ANY = {
    'append': (CONSTANT, 'one write at the end'),
    'add': (CONSTANT, 'one hash and one slot'),
    'push': (LOG, 'sifting up the heap'),
    'pop': (CONSTANT, 'one item off the end'),
}

# Membership: `v in x` scans a list and hashes into a set or a dict.
PYTHON_MEMBERSHIP = {
    'list': (LINEAR, 'scanning for the value'),
    'tuple': (LINEAR, 'scanning for the value'),
    'str': (LINEAR, 'scanning for the value'),
    'set': (CONSTANT, 'one hash and one slot'),
    'dict': (CONSTANT, 'one hash and one slot'),
    'deque': (LINEAR, 'scanning for the value'),
}

# The STL: containers first, then algorithms, then the operations that are logarithmic on a balanced tree and constant
# on a hash table. The C++ reader applies them through STL_MEMBER and STL_ALGO below.
STL_CONTAINERS = {
    'std::set / std::map insert, erase, find, count': (LOG, 'a red-black tree: log n to reach a node'),
    'std::multiset / std::multimap the same': (LOG, 'a red-black tree: log n to reach a node'),
    'std::unordered_set / std::unordered_map insert, erase, find, count': (CONSTANT, 'a hash table: one slot, n only when it rehashes'),
    'std::vector push_back': (CONSTANT, 'amortised: the array doubles'),
    'std::vector insert or erase in the middle': (LINEAR, 'shifting the items after it'),
    'std::vector operator[]': (CONSTANT, 'one address'),
    'std::deque push_front, push_back': (CONSTANT, 'amortised: the chunk list grows'),
    'std::list insert, erase with an iterator': (CONSTANT, 'relinking two nodes'),
    'std::list find': (LINEAR, 'walking the nodes'),
    'std::priority_queue push, pop': (LOG, 'sifting the heap'),
    'std::stack push, pop': (CONSTANT, 'one write at the end'),
    'std::queue push, pop': (CONSTANT, 'one write at either end'),
    'std::string += , push_back': (CONSTANT, 'amortised: the buffer doubles'),
}

STL_ALGORITHMS = {
    'std::sort': (NLOGN, 'introsort: n log n comparisons'),
    'std::stable_sort': (NLOGN, 'merge sort: n log n, n extra memory'),
    'std::partial_sort': (NLOGN, 'a heap of the first k, n log k'),
    'std::nth_element': (LINEAR, 'quickselect: n on average'),
    'std::make_heap / std::sort_heap': (LINEAR, 'building a heap is n'),
    'std::find, std::count, std::accumulate': (LINEAR, 'looking at every item'),
    'std::binary_search, std::lower_bound, std::upper_bound': (LOG, 'the range is already sorted'),
    'std::min_element, std::max_element': (LINEAR, 'looking at every item'),
    'std::reverse, std::rotate': (LINEAR, 'touching every item'),
    'std::unique': (LINEAR, 'walking the range'),
    'std::merge, std::set_union, std::set_intersection': (LINEAR, 'walking both ranges'),
    'std::fill, std::iota': (LINEAR, 'touching every item'),
    'std::remove, std::remove_if, std::partition': (LINEAR, 'walking the range'),
}

UNKNOWN_POLICY = ('a call the table does not know is not charged a guess: the reader refuses the program and names the '
                  'call, so a wrong class is never taught')


def argument_cost(kind: str, method: str, value) -> tuple[str, str] | None:
    """What this call on this container costs when its argument decides that, else None. `value` is the literal the
    code passes, or None when it passes something the reader cannot read."""
    row = PYTHON_ARGUMENT_COSTS.get((kind, method))
    if row is None:
        return None
    return row.get(value) if isinstance(value, int) and not isinstance(value, bool) else None


def coverage() -> list[dict]:
    """Every row of the table: its family, cost and note."""
    rows: list[dict] = []
    for name, (cost, note) in PYTHON_BUILTINS.items():
        rows.append({'operation': f'{name}()', 'cost': cost, 'note': note, 'family': 'Python builtin', 'applied': True})
    for kind, methods in PYTHON_METHODS.items():
        for name, (cost, note) in methods.items():
            rows.append({'operation': f'{kind}.{name}()', 'cost': cost, 'note': note, 'family': 'Python method', 'applied': True})
    for (kind, name), by_value in PYTHON_ARGUMENT_COSTS.items():
        for value, (cost, note) in by_value.items():
            rows.append({'operation': f'{kind}.{name}({value})', 'cost': cost, 'note': note,
                         'family': 'Python method, by argument', 'applied': True})
    for name, (cost, note) in PYTHON_ANY.items():
        rows.append({'operation': f'any.{name}()', 'cost': cost, 'note': note, 'family': 'Python method, any container', 'applied': True})
    for name, (cost, note) in STR_METHODS.items():
        rows.append({'operation': f'str.{name}()', 'cost': cost, 'note': note, 'family': 'Python string method', 'applied': True})
    for kind, (cost, note) in PYTHON_MEMBERSHIP.items():
        rows.append({'operation': f'v in <{kind}>', 'cost': cost, 'note': note, 'family': 'Python membership', 'applied': True})
    for name, (cost, note) in STL_CONTAINERS.items():
        rows.append({'operation': name, 'cost': cost, 'note': note, 'family': 'STL container', 'applied': True})
    for name, (cost, note) in STL_ALGORITHMS.items():
        rows.append({'operation': name, 'cost': cost, 'note': note, 'family': 'STL algorithm', 'applied': True})
    return rows


# ---------------------------------------------------------------- the STL, for a reader to use
# The rows above are what the coverage prints; these are the same costs keyed the way a C++ reader asks for them:
# (container, member) and (algorithm). Kept beside the rows so the two are edited together.
STL_CONTAINERS_KINDS = ('set', 'multiset', 'map', 'multimap', 'unordered_set', 'unordered_map', 'vector', 'deque', 'list',
                        'stack', 'queue', 'priority_queue', 'string')

STL_MEMBER = {
    ('set', 'insert'): LOG, ('set', 'erase'): LOG, ('set', 'find'): LOG, ('set', 'count'): LOG,
    ('set', 'lower_bound'): LOG, ('set', 'upper_bound'): LOG,
    ('multiset', 'insert'): LOG, ('multiset', 'erase'): LOG, ('multiset', 'find'): LOG, ('multiset', 'count'): LOG,
    ('map', 'insert'): LOG, ('map', 'erase'): LOG, ('map', 'find'): LOG, ('map', 'count'): LOG, ('map', 'at'): LOG,
    ('map', 'operator[]'): LOG, ('map', 'lower_bound'): LOG, ('map', 'upper_bound'): LOG,
    ('multimap', 'insert'): LOG, ('multimap', 'erase'): LOG, ('multimap', 'find'): LOG, ('multimap', 'count'): LOG,
    ('unordered_set', 'insert'): CONSTANT, ('unordered_set', 'erase'): CONSTANT, ('unordered_set', 'find'): CONSTANT,
    ('unordered_set', 'count'): CONSTANT,
    ('unordered_map', 'insert'): CONSTANT, ('unordered_map', 'erase'): CONSTANT, ('unordered_map', 'find'): CONSTANT,
    ('unordered_map', 'count'): CONSTANT, ('unordered_map', 'at'): CONSTANT, ('unordered_map', 'operator[]'): CONSTANT,
    ('vector', 'push_back'): CONSTANT, ('vector', 'pop_back'): CONSTANT, ('vector', 'operator[]'): CONSTANT,
    ('vector', 'at'): CONSTANT, ('vector', 'back'): CONSTANT, ('vector', 'front'): CONSTANT,
    ('vector', 'insert'): LINEAR, ('vector', 'erase'): LINEAR, ('vector', 'resize'): LINEAR, ('vector', 'assign'): LINEAR,
    ('deque', 'push_back'): CONSTANT, ('deque', 'push_front'): CONSTANT, ('deque', 'pop_back'): CONSTANT,
    ('deque', 'pop_front'): CONSTANT, ('deque', 'operator[]'): CONSTANT,
    ('deque', 'insert'): LINEAR, ('deque', 'erase'): LINEAR,
    ('list', 'push_back'): CONSTANT, ('list', 'push_front'): CONSTANT, ('list', 'pop_back'): CONSTANT,
    ('list', 'pop_front'): CONSTANT, ('list', 'insert'): CONSTANT, ('list', 'erase'): CONSTANT,
    ('list', 'remove'): LINEAR, ('list', 'sort'): NLOGN,
    ('stack', 'push'): CONSTANT, ('stack', 'pop'): CONSTANT, ('stack', 'top'): CONSTANT,
    ('queue', 'push'): CONSTANT, ('queue', 'pop'): CONSTANT, ('queue', 'front'): CONSTANT,
    ('priority_queue', 'push'): LOG, ('priority_queue', 'pop'): LOG, ('priority_queue', 'top'): CONSTANT,
    ('string', 'push_back'): CONSTANT, ('string', 'operator[]'): CONSTANT, ('string', 'size'): CONSTANT,
    ('string', 'append'): LINEAR, ('string', 'substr'): LINEAR, ('string', 'find'): LINEAR, ('string', 'compare'): LINEAR,
}

STL_ALGO = {
    'sort': NLOGN, 'stable_sort': NLOGN, 'partial_sort': NLOGN, 'sort_heap': NLOGN,
    'nth_element': LINEAR, 'make_heap': LINEAR, 'find': LINEAR, 'find_if': LINEAR, 'count': LINEAR,
    'count_if': LINEAR, 'accumulate': LINEAR, 'min_element': LINEAR, 'max_element': LINEAR, 'reverse': LINEAR,
    'rotate': LINEAR, 'unique': LINEAR, 'merge': LINEAR, 'set_union': LINEAR, 'set_intersection': LINEAR,
    'fill': LINEAR, 'iota': LINEAR, 'remove': LINEAR, 'remove_if': LINEAR, 'partition': LINEAR,
    'binary_search': LOG, 'lower_bound': LOG, 'upper_bound': LOG, 'equal_range': LOG,
}

# Calls that cost nothing worth counting: I/O of one value, an address, a length.
STL_FREE_CONSTANT = {'printf', 'scanf', 'puts', 'putchar', 'getchar', 'getline', 'malloc', 'free', 'strlen',
                     'begin', 'end', 'size', 'empty', 'abs', 'max', 'min', 'swap', 'push_back', 'emplace_back',
                     'clear', 'reserve', 'exit', 'to_string', 'stoi', 'stoll'}
