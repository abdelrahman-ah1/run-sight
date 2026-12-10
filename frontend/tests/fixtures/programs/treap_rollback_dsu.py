import heapq
import random
from collections import OrderedDict


class TreapNode:
    __slots__ = ("val", "prio", "sz", "rev", "left", "right")

    def __init__(self, val: int, prio: int):
        self.val = val
        self.prio = prio
        self.sz = 1
        self.rev = False
        self.left: TreapNode | None = None
        self.right: TreapNode | None = None


def get_sz(node: TreapNode | None) -> int:
    return node.sz if node else 0


def pull(node: TreapNode | None) -> None:
    if node:
        node.sz = 1 + get_sz(node.left) + get_sz(node.right)


def push(node: TreapNode | None) -> None:
    if not node or not node.rev:
        return
    node.left, node.right = node.right, node.left
    if node.left:
        node.left.rev ^= True
    if node.right:
        node.right.rev ^= True
    node.rev = False


def split(node: TreapNode | None, k: int) -> tuple[TreapNode | None, TreapNode | None]:
    if not node:
        return None, None
    push(node)
    left_sz = get_sz(node.left)
    if k <= left_sz:
        l_sub, node.left = split(node.left, k)
        pull(node)
        return l_sub, node
    else:
        node.right, r_sub = split(node.right, k - left_sz - 1)
        pull(node)
        return node, r_sub


def merge(left: TreapNode | None, right: TreapNode | None) -> TreapNode | None:
    push(left)
    push(right)
    if not left or not right:
        return left if left else right
    if left.prio > right.prio:
        left.right = merge(left.right, right)
        pull(left)
        return left
    else:
        right.left = merge(left, right.left)
        pull(right)
        return right


class RollbackDSU:
    def __init__(self, n: int):
        self.parent = list(range(n))
        self.size = [1] * n
        self.history: list[tuple[int, int]] = []
        self.components = n

    def find(self, x: int) -> int:
        while x != self.parent[x]:
            x = self.parent[x]
        return x

    def snapshot(self) -> int:
        return len(self.history)

    def unite(self, a: int, b: int) -> bool:
        a = self.find(a)
        b = self.find(b)
        if a == b:
            return False
        if self.size[a] < self.size[b]:
            a, b = b, a
        self.history.append((b, self.parent[b]))
        self.history.append((~a, self.size[a]))
        self.parent[b] = a
        self.size[a] += self.size[b]
        self.components -= 1
        return True

    def rollback(self, snap: int) -> None:
        while len(self.history) > snap:
            idx, val = self.history.pop()
            if idx < 0:
                self.size[~idx] = val
            else:
                self.parent[idx] = val
                self.components += 1


class TimeSegTree:
    def __init__(self, q: int):
        self.q = q
        self.tree: list[list[tuple[int, int]]] = [[] for _ in range(4 * q)]
        self.queries: list[tuple[int, int] | None] = [None] * q

    def add_interval(self, node: int, l: int, r: int, ql: int, qr: int, edge: tuple[int, int]) -> None:
        if qr < l or r < ql:
            return
        if ql <= l and r <= qr:
            self.tree[node].append(edge)
            return
        mid = (l + r) >> 1
        self.add_interval(node << 1, l, mid, ql, qr, edge)
        self.add_interval(node << 1 | 1, mid + 1, r, ql, qr, edge)


def main() -> None:
    rng = random.Random(42)
    n, q = 5, 6

    seq: TreapNode | None = None
    for i in range(1, n + 1):
        seq = merge(seq, TreapNode(i * 10, rng.getrandbits(31)))

    seg = TimeSegTree(q)
    seg.add_interval(1, 0, q - 1, 0, 3, (0, 1))
    seg.add_interval(1, 0, q - 1, 1, 4, (1, 2))
    seg.add_interval(1, 0, q - 1, 2, 5, (3, 4))
    seg.add_interval(1, 0, q - 1, 3, 3, (2, 3))

    seg.queries[0] = (1, 3)
    seg.queries[2] = (0, 4)
    seg.queries[3] = (1, 4)
    seg.queries[5] = (0, 2)

    dsu = RollbackDSU(n)
    lru_cache: OrderedDict[int, int] = OrderedDict()
    max_heap: list[tuple[int, int]] = []
    min_tuple_heap: list[tuple[int, int, int]] = []
    results: list[int] = []

    def touch_cache(key: int, weight: int) -> None:
        if key in lru_cache:
            lru_cache[key] = weight
            lru_cache.move_to_end(key, last=False)
        else:
            if len(lru_cache) == 3:
                lru_cache.popitem(last=True)
            lru_cache[key] = weight
            lru_cache.move_to_end(key, last=False)
        heapq.heappush(max_heap, (-weight, key))
        heapq.heappush(min_tuple_heap, (weight, key, dsu.components))

    def current_max_weight() -> int:
        while max_heap:
            neg_w, key = max_heap[0]
            if lru_cache.get(key) == -neg_w:
                return -neg_w
            heapq.heappop(max_heap)
        return 0

    def dfs(node: int, l: int, r: int) -> None:
        nonlocal seq
        snap = dsu.snapshot()
        for u, v in seg.tree[node]:
            dsu.unite(u, v)

        if l == r:
            query = seg.queries[l]
            if query is not None:
                ql, qr = query
                b, c = split(seq, qr + 1)
                a, b = split(b, ql)
                if b:
                    b.rev ^= True
                seq = merge(merge(a, b), c)

                metric = dsu.components * 100 + (seq.val if seq else 0)
                touch_cache(dsu.find(ql), metric)
                results.append(current_max_weight())
        else:
            mid = (l + r) >> 1
            dfs(node << 1, l, mid)
            dfs(node << 1 | 1, mid + 1, r)

        dsu.rollback(snap)

    dfs(1, 0, q - 1)
    for res in results:
        print(res)


if __name__ == "__main__":
    main()
