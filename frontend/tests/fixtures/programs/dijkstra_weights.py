# The Python mirror of the C++ dijkstra program (dijkstra_test.cpp): same six edges, same INF, same dist and parent
# arrays, same relaxation order, same answer (Dist 0, 3, 1, 4, 7 and the same paths).
#
# Two constructs differ, because the recorder rejects them and neither changes what the program does:
#   * the C++ lambda add_edge is a module-level function here (the recorder does not record a nested def);
#   * the path is joined with a loop instead of " -> ".join(str(x) for x in path) (the recorder rejects a generator).
# Everything the structure view reads (the adjacency list of (to, weight) pairs, dist, parent) is the same shape.
import heapq

INF = 10 ** 9


def dijkstra(src, n, adj, dist, parent):
    for i in range(n):
        dist[i] = INF
        parent[i] = -1
    dist[src] = 0

    pq = [(0, src)]
    while pq:
        d, u = heapq.heappop(pq)
        if d > dist[u]:
            continue
        for edge in adj[u]:
            v, w = edge
            if dist[u] + w < dist[v]:
                dist[v] = dist[u] + w
                parent[v] = u
                heapq.heappush(pq, (dist[v], v))


def reconstruct_path(target, parent):
    path = []
    v = target
    while v != -1:
        path.append(v)
        v = parent[v]
    path.reverse()
    return path


def add_edge(adj, u, v, w):
    adj[u].append((v, w))
    adj[v].append((u, w))


def main():
    n = 5
    adj = [[] for _ in range(n)]

    add_edge(adj, 0, 1, 4)
    add_edge(adj, 0, 2, 1)
    add_edge(adj, 2, 1, 2)
    add_edge(adj, 1, 3, 1)
    add_edge(adj, 2, 3, 5)
    add_edge(adj, 3, 4, 3)

    dist = [0] * n
    parent = [0] * n
    dijkstra(0, n, adj, dist, parent)

    for i in range(n):
        path = reconstruct_path(i, parent)
        text = ""
        for j in range(len(path)):
            if j > 0:
                text = text + " -> "
            text = text + str(path[j])
        print("Node", i, "| Dist:", dist[i], "| Path:", text)


main()
