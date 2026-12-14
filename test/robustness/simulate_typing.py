#!/usr/bin/env python3
"""Measure how well grammars cope with a line being typed.

For each line of each input, the harness erases the line back to its
indentation, then types it again one character at a time. After each
character, it parses the text incrementally, as an editor does. It then
counts the damaged lines: the other lines whose syntax tree is not the
same as in the complete file. A robust grammar keeps the damage on the
line being typed.

On a sample of the lines, the harness also types each character from the
previous parse, as an editor does, and checks that the result is the
same as a parse from scratch. It kills a parse that stalls, and limits
the memory of each parse, because a grammar with many conflicts can use
gigabytes on some inputs. It reports where a parse stalled or crashed.

The inputs are files or directories. In a directory, the harness reads
the files named Earthfile or *.earth, and the corpus files (*.txt). Each
example of a corpus file is a separate input. An input that does not
parse without error before any edit is left out for all the grammars, so
that they are compared on the same inputs.

Run "tree-sitter generate" in each grammar directory first. The harness
needs the tree-sitter command and the tree-sitter Python package:

    python3 test/robustness/simulate_typing.py \\
        --grammar scanner=. --grammar main=/path/to/main/checkout \\
        test/corpus /path/to/earthfiles
"""

import argparse
import ctypes
import multiprocessing
import os
import re
import resource
import signal
import subprocess
import sys
import tempfile
import time
from collections import Counter, defaultdict
from itertools import accumulate
from pathlib import Path

from tree_sitter import Language, Parser


def load_language(library):
    function = ctypes.cdll.LoadLibrary(str(library)).tree_sitter_earthfile
    function.restype = ctypes.c_void_p
    new_capsule = ctypes.pythonapi.PyCapsule_New
    new_capsule.restype = ctypes.py_object
    new_capsule.argtypes = ctypes.c_void_p, ctypes.c_char_p, ctypes.c_void_p
    return Language(new_capsule(function(), b"tree_sitter.Language", None))


def corpus_examples(path):
    """Yield the name and the input of each example of a corpus file."""
    lines = path.read_text().splitlines(keepends=True)
    header = [i for i, line in enumerate(lines) if re.match(r"={3,}\s*$", line)]
    for opening, closing in zip(header[::2], header[1::2]):
        name = lines[opening + 1].strip()
        end = next(i for i in range(closing, len(lines)) if re.match(r"-{3,}\s*$", lines[i]))
        text = "".join(lines[closing + 1 : end]).strip("\n") + "\n"
        yield f"{path}:{name}", text.encode()


def read_inputs(paths):
    for path in map(Path, paths):
        files = sorted(
            f for f in path.rglob("*") if f.is_file() and (f.name == "Earthfile" or f.suffix in (".earth", ".txt"))
        ) if path.is_dir() else [path]
        for f in files:
            if f.suffix == ".txt":
                yield from corpus_examples(f)
            else:
                yield str(f), f.read_bytes()


def row_signatures(tree, rows):
    """Describe, for each row, the nodes that start on it.

    A signature holds the type of each node, its parent's type, its
    column, and whether it is missing or inside an ERROR node.
    """
    signatures = defaultdict(list)
    first, last = min(rows), max(rows)

    def visit(node, parent_type, in_error):
        if node.end_point.row < first or node.start_point.row > last:
            return
        in_error = in_error or node.is_error
        if node.start_point.row in rows:
            signatures[node.start_point.row].append(
                (parent_type, node.type, node.start_point.column, node.is_missing, in_error)
            )
        for child in node.children:
            visit(child, node.type, in_error)

    visit(tree.root_node, None, False)
    return signatures


def line_kind(body, indent, previous):
    """Name the kind of a line: a target header, a continuation line, or its first word."""
    if previous.rstrip().endswith(b"\\"):
        return "<continuation>"
    if indent == 0 and body.rstrip().endswith(b":"):
        return "<target>"
    return body.split()[0].decode(errors="replace")


def simulate(text, library, rows, check_lines, memory, progress, where, results):
    """Type the given lines of the text again and report the damage to the other lines."""
    resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
    sys.setrecursionlimit(100_000)
    parser = Parser(load_language(library))
    original = parser.parse(text)
    if original.root_node.has_error:
        results.send({"broken": True})
        return
    # Split on \n only, as tree-sitter does to count rows.
    lines = [line + b"\n" for line in text.split(b"\n")]
    offsets = list(accumulate([0] + [len(line) for line in lines]))
    target_rows = {n.start_point.row for n in original.root_node.children if n.type == "target"}
    original_signatures = {}
    states, worst, mismatches = [], [], []
    for row in rows:
        body = lines[row].rstrip(b"\r\n")
        indent = len(body) - len(body.lstrip(b" \t"))
        if indent == len(body):
            continue
        kind = line_kind(body, indent, lines[row - 1] if row else b"")
        start, chain, previous = offsets[row], original, len(body)
        check = row % check_lines == 0
        for typed in range(indent, len(body)):
            situation = f"line {row + 1}, after typing {body[:typed].decode(errors='replace')!r}"
            where.value = situation.encode()[:255]
            progress.value += 1
            new_text = text[: start + typed] + text[start + len(body) :]
            # Parse from the original tree, so that changed_ranges can tell
            # which parts of the tree differ from the complete file.
            edited = original.copy()
            edited.edit(
                start + typed, start + len(body), start + typed, (row, typed), (row, len(body)), (row, typed)
            )
            tree = parser.parse(new_text, edited)
            rows_changed = {
                r for c in edited.changed_ranges(tree) for r in range(c.start_point.row, c.end_point.row + 1)
            }
            rows_changed.discard(row)
            damaged = []
            if rows_changed:
                missing = rows_changed - original_signatures.keys()
                if missing:
                    original_signatures.update(row_signatures(original, missing))
                    original_signatures.update({r: [] for r in missing if r not in original_signatures})
                signatures = row_signatures(tree, rows_changed)
                damaged = [r for r in rows_changed if original_signatures[r] != signatures.get(r, [])]
            targets = sum(r in target_rows for r in damaged)
            states.append((kind, len(damaged), targets))
            if damaged:
                worst.append((len(damaged), targets, row + 1, body[:typed].decode(errors="replace")))
            if check:
                # Type the line character by character, each parse starting
                # from the previous one, as an editor does.
                chain = chain.copy()
                if previous > typed:
                    chain.edit(
                        start + typed, start + previous, start + typed, (row, typed), (row, previous), (row, typed)
                    )
                else:
                    chain.edit(
                        start + previous, start + previous, start + typed, (row, previous), (row, previous),
                        (row, typed),
                    )
                chain, previous = parser.parse(new_text, chain), typed
                if str(chain.root_node) != str(tree.root_node):
                    mismatches.append(f"{situation}, typed character by character")
        if check and str(parser.parse(new_text).root_node) != str(tree.root_node):
            mismatches.append(f"{situation}, parsed from the original tree")
    results.send({"states": states, "worst": max(worst, default=None), "mismatches": mismatches})


def run(tasks, jobs, stall):
    """Run the tasks in parallel, killing those that make no progress."""
    context = multiprocessing.get_context("fork")
    pending, running, done = list(tasks), {}, {}
    started = reported = time.monotonic()
    while pending or running:
        while pending and len(running) < jobs:
            key, args = pending.pop()
            receiver, sender = context.Pipe(False)
            progress, where = context.Value("q", 0, lock=False), context.Array("c", 256, lock=False)
            process = context.Process(target=simulate, args=(*args, progress, where, sender))
            process.start()
            sender.close()
            running[process] = [key, receiver, progress, where, 0, time.monotonic()]
        time.sleep(0.02)
        for process, state in list(running.items()):
            key, receiver, progress, where, seen, since = state
            if receiver.poll():
                try:
                    done[key] = receiver.recv()
                except EOFError:
                    process.join()
                    code = process.exitcode
                    reason = signal.Signals(-code).name if code < 0 else f"exit code {code}"
                    done[key] = {"failure": f"crashed ({reason}) at {where.value.decode()}"}
                process.join()
                del running[process]
            elif progress.value != seen:
                state[4:] = progress.value, time.monotonic()
            elif time.monotonic() - since > stall:
                process.kill()
                process.join()
                done[key] = {"failure": f"stalled at {where.value.decode()}"}
                del running[process]
        if time.monotonic() - reported > 5:
            reported = time.monotonic()
            print(f"{len(done)}/{len(tasks)} tasks done in {reported - started:.0f}s", file=sys.stderr)
    return done


def merge(done):
    """Gather the results of the chunks of each input."""
    merged = defaultdict(lambda: {"states": [], "worst": [], "mismatches": []})
    for (grammar, name, _), result in done.items():
        m = merged[grammar, name]
        if "broken" in result:
            m["broken"] = True
        elif "failure" in result:
            m.setdefault("failure", result["failure"])
        else:
            m["states"] += result["states"]
            m["mismatches"] += result["mismatches"]
            if result["worst"]:
                m["worst"].append(result["worst"])
    return merged


def percent(part, whole):
    return f"{100 * part / whole:.1f}%" if whole else "-"


def report(grammars, inputs, done, worst_count):
    names = list(grammars)
    broken = {g: {i for i in inputs if done[g, i].get("broken")} for g in names}
    failed = {g: {i: done[g, i]["failure"] for i in inputs if "failure" in done[g, i]} for g in names}
    excluded = set().union(*broken.values(), *(f.keys() for f in failed.values()))
    compared = [i for i in inputs if i not in excluded]
    width = max(max(len(n) for n in names) + 2, 9)

    def row(label, values):
        print(f"{label:<44}" + "".join(f"{v:>{width}}" for v in values))

    print(f"{len(inputs)} inputs, {len(compared)} compared: the others have errors before any edit, "
          "or failed with a grammar.\n")
    row("", names)
    row("inputs with errors before any edit", [len(broken[g]) for g in names])
    row("inputs where the parser stalled or crashed", [len(failed[g]) for g in names])
    stats = {g: [s for i in compared for s in done[g, i]["states"]] for g in names}
    total = len(stats[names[0]])
    row("typing states", [len(stats[g]) for g in names])
    row("states with no damaged line", [percent(sum(d == 0 for _, d, _ in stats[g]), total) for g in names])
    row("damaged lines per state, mean",
        [f"{sum(d for _, d, _ in stats[g]) / total:.2f}" if total else "-" for g in names])
    row("damaged lines per state, 95th percentile",
        [sorted(d for _, d, _ in stats[g])[int(0.95 * (total - 1))] if total else "-" for g in names])
    row("damaged lines per state, max", [max((d for _, d, _ in stats[g]), default=0) for g in names])
    row("states that damage another target's header",
        [percent(sum(t > 0 for _, _, t in stats[g]), total) for g in names])
    row("incremental parse mismatches", [sum(len(done[g, i]["mismatches"]) for i in compared) for g in names])

    print("\nStates with no damaged line, by kind of line typed (the 20 most frequent kinds):\n")
    row("kind (states)", names)
    for kind, n in Counter(k for k, _, _ in stats[names[0]]).most_common(20):
        row(f"{kind} ({n})", [percent(sum(d == 0 for k, d, _ in stats[g] if k == kind), n) for g in names])

    for g in names:
        print(f"\n{g}:")
        for i, failure in failed[g].items():
            print(f"  {i}: {failure}")
        for i in compared:
            for mismatch in done[g, i]["mismatches"][:3]:
                print(f"  {i}: incremental parse differs at {mismatch}")
        worst = sorted(((*max(done[g, i]["worst"]), i) for i in compared if done[g, i]["worst"]), reverse=True)
        if worst:
            print("  worst state of each input (damaged lines, of which target headers, input:line, text typed):")
        for damaged, targets, line, typed, i in worst[:worst_count]:
            print(f"  {damaged:5} {targets:3}  {i}:{line}  {typed!r}")


def main():
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("inputs", nargs="*", default=[str(Path(__file__).parent.parent / "corpus")])
    parser.add_argument("--grammar", action="append", metavar="NAME=DIR",
                        help="a grammar to test, with a name for the report (default: this repository)")
    parser.add_argument("--check-lines", type=int, default=10,
                        help="check the incremental parse on one line out of this many")
    parser.add_argument("--chunk", type=int, default=40, help="lines of an input to type in each task")
    parser.add_argument("--stall", type=float, default=10, help="seconds without progress before killing a parse")
    parser.add_argument("--jobs", type=int, default=os.cpu_count())
    parser.add_argument("--memory", type=float, default=1, help="memory limit of each parse, in GiB")
    parser.add_argument("--worst", type=int, default=10, help="number of worst inputs to list per grammar")
    args = parser.parse_args()

    grammars = dict(g.split("=", 1) for g in args.grammar or [f"grammar={Path(__file__).parent.parent.parent}"])
    inputs = dict(read_inputs(args.inputs))
    with tempfile.TemporaryDirectory() as build:
        libraries = {}
        for name, directory in grammars.items():
            libraries[name] = Path(build) / f"{name}.so"
            subprocess.run(["tree-sitter", "build", "-o", libraries[name], directory], check=True)
        tasks = [
            ((g, i, first), (text, libraries[g], range(first, min(first + args.chunk, text.count(b"\n") + 1)),
                             args.check_lines, int(args.memory * 2**30)))
            for g in grammars for i, text in inputs.items() for first in range(0, text.count(b"\n") + 1, args.chunk)
        ]
        done = merge(run(tasks, args.jobs, args.stall))
    report(grammars, list(inputs), done, args.worst)


if __name__ == "__main__":
    main()
