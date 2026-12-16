# Ask the recording: Phase 4.1 trace evidence

This note checks what the saved recording can prove. It covers feature 4, phase 4.1. It does not change the trace format or the app.

The questions were checked against the bundled files in `frontend/public/examples/`. Step numbers are from those files today. Tests in phase 4.2 should check the facts, not only these step numbers: new runs can move step numbers.

## How to read step numbers

`TRACE_FORMAT.md` says an event at step N shows the state **before** the highlighted line runs. The effect of that line shows up at step N+1 (or at the next event).

Example: in `01_scalars`, step 2 is line 2 with `x = 1`. Step 3 is line 3 with `x = 3`. So line 2 changed `x` from 1 to 3.

## The eight example questions

| # | Recording | Question | Answer | Proof in the trace | Result |
|---|---|---|---|---|---|
| 1 | `01_scalars` | Why does `y` hold 12? | Line 3 runs `y = x * 4` while `x` is 3. `y` is 12 at the next event. | Step 2: `x = 1`. Step 3: `x = 3` and line 3 is current. Step 4: `y = 12`, line 3. Fields: `frames[].locals`, `line`, source. | Provable from snapshots. No expression detail (see gap G1). |
| 2 | `05_alias` | Why does `b` point to the same list as `a`? | Line 2 copies the reference. `a` and `b` hold the same object ID. Appending through `b` changes what `a` shows. | Step 2: `a` is `ref o1`, heap `o1` is a list of length 1. Step 3: `a` and `b` are both `ref o1`; line 2 has run. Step 4: `o1` has length 2 after line 3 `b.append(2)`. Fields: `frames[].locals` (`kind: ref`, `id`), `heap[o1]` (`length`, `items`). | Provable. Old recording has no `accesses` marks (G4), but the snapshot change is enough. |
| 3 | `06_shallow_copy` | Why did `b[0].append(2)` also change `a`? | `a` and `b` are two outer lists. Both hold a reference to the same inner list `o1`. The append mutates `o1`. | Step 3: `a` is `o2`, and `o2.items[0]` is `ref o1`. Step 4: `b` is `o3`, `o3.items[0]` is `ref o1`, and `accesses` shows `o3` read at cell 0. Step 5: `o1` grew from `[1]` to `[1, 2]`; `o2` and `o3` still point at `o1`. Fields: heap refs, `accesses[].id/mode/cell`, heap diff. | Provable. This needs a chain of references, not just one variable. |
| 4 | `12_linked_list_insert` | Just before line 8, why is `new` not reachable from `head`? | `new` is `o4`. Line 7 made `new` point to `o4`, and `o4.next` is `o1`. But `prev` (`o2`) still points to `o1`, not to `o4`. Only line 8, `prev.next = new`, links `o4` in. | Step 25 (line 8): `head` is `o3`, `prev` is `o2`, `new` is `o4`; `o2.next = o1`, `o4.next = o1`, `o3.next = o2`. `accesses` says line 8 will write field `next` of `o2`. Step 26 (line 9): `o2.next = o4`. Also steps 15–24 build `o2` and `o4`. Fields: `frames[].locals`, `heap[].fields`, `accesses[].field`, `truncated: []`, `status: ok`. | Provable. This is a claim that a link is **absent**. It is sound only because the snapshot has no truncation or `unreached_heap` (G5). |
| 5 | `09_exception` | Why did line 3 fail? | `x` is 5 and `y` is 0 at line 3. The line runs `answer = x / y`, so Python raises `ZeroDivisionError`. `answer` never gets a value. | Step 3 (line 3): locals `x = 5`, `y = 0`. Step 4: event `exception`, `exception_type = ZeroDivisionError`, line 3. Top level: `status = error`, `error.type = ZeroDivisionError`, `error.line = 3`, matching `diagnostics`. Source line 3 is `answer = x / y`. | Provable. Trace shows the operands as locals and the exception type; it does not store the division expression or its operands separately (G1). |
| 6 | `18_binary_search` | Why did `binary_search` return -1? | `target` is -1. Every item is 0 or more, so each check finds `items[mid] != target` and `items[mid] < target` is false. `hi` falls to -1. The loop ends, and line 15 returns -1. | Step 8: call with `target = -1`. Heap `o1.items` is `[0, 2, ..., 30]`. At each round the `accesses` marks read the cell at `mid`: steps 12/13 cell 7, 17/18 cell 3, 22/23 cell 1, 27/28 cell 0. Line 14 runs after line 11 and line 13 never runs, so `items[mid] < target` took the false branch. Step 30: `hi = -1`, line 7. Step 31: line 15. Step 32: event `return`, `return_value = -1`. Fields: stack `frames[].locals`, `heap.items`, `accesses[].cell`, `return_value`, line sequence. | Mostly provable. The comparison result is not stored; the answer infers the branch from the next event's line (G2). |
| 7 | `16_access_marks` | Why did `rows[0][0] = 9` not change `total`? | `total` is an int. Line 4 added `r[1]` twice: 2 and 4, which gave 6. Line 5 changes a cell of `rows`, not `total`. `total` stays 6. | Step 4 (line 4): `total = 0`, `r = o2`, `accesses` reads `o2` cell 1. Step 5: `total = 2`. Step 6: `r = o3`, reads `o3` cell 1. Step 7: `total = 6`. Step 8 (line 5): `total` is already 6; `accesses` reads `o1` cell 0 and writes `o2` cell 0. Step 9: `o2.items` is `[9, 2]`, `total = 6`. | Provable. Needs `accesses` marks and the snapshot values. Marks describe cells, not the full expression (G4). |
| 8 | `cpp_06_use_after_free` | Why is the node marked freed, and why is line 6 a use after free? | Line 5 runs `delete n`. The heap node `o1` then has `freed: true`, but `n` still points to `o1`. Line 6 reads `n->v`. AddressSanitizer reports a read after free. | Step 1 (line 5): `n` is `o1`, heap `o1` is a `Node` with `v = 1`. Step 2 (line 6): `n` is still `o1`; heap `o1` has `opaque: true`, `freed: true`. `diagnostics` has `source: sanitizer`, `kind: asan-heap-use-after-free`, `line: 6`, `freed_line: 5`, `allocated_line: 4`, and the message. | Provable from two sources: the step trace proves the free and the leftover pointer; the sanitizer diagnostic proves the read after free. The steps alone do not prove the read (G6). |

## Extra question checked: cycle

`07_cycle`, "Why does `node.next` point back to `node`?" Step 8 (line 5): `node` is `o1`, heap `o1` is `{value: 7}`. Step 9: heap `o1` is `{value: 7, next: o1}`. So line 5 stored `o1` in its own field. Provable from `frames[].locals` and `heap[].fields` with no extra data.

## What the trace can prove well

- **A variable's value changed:** compare the same local in the same frame at two events. The source line of the earlier event ran between them.
- **A value came from another name:** both locals hold the same `ref.id` at one event.
- **Two names share an object, including through nesting:** follow `ref.id` from a local into `heap[].items`, `entries`, or `fields`.
- **One step changed an object:** compare `heap[id]` at consecutive events. List lengths, cells, fields, freed flags, and printed output are all in the snapshot.
- **Which line raised an error:** the `exception` event, `exception_type`, top-level `error`, and `diagnostics`.
- **What a function returned:** the `return` event has `return_value` while its frame is still present.
- **Which element a line touched:** `accesses` marks reads, writes, and read-writes with an object ID and a `cell`, `key`, or `field`, when the recording has them.
- **Which line changed a freed node:** the `freed` field on a C++ heap node, with the line before and after the change.

## Gaps found

- **G1: no expression results.** The trace is a line tracer. It keeps snapshots before lines run. It does not store operands, an expression tree, or an intermediate result. For `y = x * 4`, the answer can cite the source line and the `x` and `y` values at the two events. It cannot show the multiplication itself.
- **G2: no condition result.** A branch answer must infer the path from the line of the next event. That works for `if` lines that jump to different lines. It is weaker when one line has several conditions or a condition is split across lines. Answer text must say "the next line shows the test was false", not "the trace stored false".
- **G3: method calls are not recorded as calls.** `b.append(2)` is not a traced function call with its own frame. The answer uses the source line, the changed heap node, and the local references. The runtime can also change objects inside one line, so an object may change shape more than the summary shows.
- **G4: access marks are optional.** Old recordings have no `accesses`. Even with marks, there are limits: at most 8 per event, the last 8 are kept, and some forms are not marked (for example writes that add a new key or field, slices, `del`, and chained assignments). Marks give the touched cell or field, not the whole expression. An answer must not claim a specific cell if no mark and no snapshot diff shows it.
- **G5: proof of absence needs a complete snapshot.** To say "no node links to `o4`", the snapshot must have `truncated: []` and no `unreached_heap`. If data is missing, the only safe answer is "the recording does not show a link".
- **G6: C++ findings come from other tools.** The step trace has `freed`, `orphan`, and line events. The read-after-free diagnostic comes from AddressSanitizer. Other findings (for example uninitialised memory) may live only in `diagnostics` with no matching step change. Answers must name the source they use.
- **G7: the last event can be one step short.** Timeouts and stopped runs may have no final event, so the effect of the last shown line may be missing. Truncated values (`kind: truncated`) and omitted heap nodes mean a value cannot be proven. Say so.
- **G8: names can be shadowed or gone.** Look for the name in the current frame first, then the same function frame at the earlier step. A local that left the frame cannot be compared with a local of the same name in another call. Use the frame's `function`, `depth`, and `line`.

## What this means for Phase 4.2

Start with these answer types, in this order:

1. **Value changed:** "`name` became `value` at line L; before, it was `old`." Proof: two snapshots plus source line.
2. **Same object or shared part:** "`a` and `b` point to the same list because line L set `b = a`." Proof: same `ref.id`, plus source line.
3. **Line failed:** "line L raised `Error` because `y` was 0." Proof: locals, exception event, top-level `error`.
4. **Return value:** "the function returned `v` at line L." Proof: `return_value`, branch line path, and the values that drive the branch.
5. **Freed node:** "line L freed `o1`; `n` still points to it." Proof: `freed` change, locals, and sanitizer diagnostic when present.

Do not yet promise: "why was this branch true" as a stored fact, "why was this expression 7" beyond the snapshot values, any answer that needs a value the snapshot truncated, or an answer that needs marks from an old recording.

Each answer should carry its proof: the step, the line, and the field. If no proof exists, the answer says the recording does not show it.
