from collections.abc import Iterable, Mapping
from enum import StrEnum
from typing import NamedTuple


class SchedulingPolicy(StrEnum):
    FIFO = "fifo"
    GREEDY_BACKFILL = "greedy_backfill"
    FAIR_BACKFILL = "fair_backfill"


class Placement(NamedTuple):
    task_id: int
    node_id: str
    gpu_ids: tuple[int, ...]


def choose_gpu_ids(available: set[int], count: int) -> tuple[int, ...]:
    """Pack into the smallest sufficient run, or use the fewest separate runs."""
    if not 0 < count <= len(available):
        raise ValueError("GPU request exceeds available slots or is not positive")
    runs: list[list[int]] = []
    for gpu_id in sorted(available):
        if not runs or gpu_id != runs[-1][-1] + 1:
            runs.append([])
        runs[-1].append(gpu_id)
    chosen: list[int] = []
    while len(chosen) < count:
        needed = count - len(chosen)
        fit = min((run for run in runs if len(run) >= needed), key=len, default=None)
        if fit is not None:
            chosen.extend(fit[:needed])
            break
        longest = max(runs, key=len)
        chosen.extend(longest)
        runs.remove(longest)
    return tuple(sorted(chosen))


def backfill_slots(
    free: Mapping[str, set[int]],
    capacities: Mapping[str, int],
    head_count: int,
    policy: SchedulingPolicy,
) -> Mapping[str, set[int]]:
    """Slots later arrivals may use while this queue head cannot start."""
    if policy == SchedulingPolicy.FIFO:
        return {name: set() for name in free}
    if policy == SchedulingPolicy.FAIR_BACKFILL:
        # Stable across dispatches and restarts, regardless of current usage.
        # Later arrivals cannot reacquire the protected IDs as they drain.
        target = min(
            (name for name in free if capacities[name] >= head_count),
            key=lambda name: (capacities[name], name),
            default=None,
        )
        if target is not None:
            return {**free, target: free[target].difference(range(head_count))}
    return free


def plan_allocations(
    queue: Iterable[tuple[int, int]],
    free: Mapping[str, set[int]],
    capacities: Mapping[str, int],
    policy: SchedulingPolicy,
) -> list[Placement]:
    """Plan one non-preemptive dispatch in persistent enqueue order."""
    remaining: Mapping[str, set[int]] = {node: slots.copy() for node, slots in free.items()}
    placements = []
    reserved = False
    for task_id, count in queue:
        node = min(
            (name for name, slots in remaining.items() if len(slots) >= count),
            key=lambda name: (len(remaining[name]), name),
            default=None,
        )
        if node is not None:
            gpu_ids = choose_gpu_ids(remaining[node], count)
            remaining[node].difference_update(gpu_ids)
            placements.append(Placement(task_id, node, gpu_ids))
        elif policy == SchedulingPolicy.FIFO:
            break
        elif policy == SchedulingPolicy.FAIR_BACKFILL and not reserved:
            remaining = backfill_slots(remaining, capacities, count, policy)
            reserved = True
    return placements


def best_fit(
    queue: Iterable[tuple[int, int]], free: Mapping[str, int]
) -> list[tuple[int, str]]:
    """Count-only interface for the original greedy backfill scheduler."""
    slots = {node: set(range(count)) for node, count in free.items()}
    placements = plan_allocations(queue, slots, free, SchedulingPolicy.GREEDY_BACKFILL)
    return [(placement.task_id, placement.node_id) for placement in placements]
