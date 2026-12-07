from collections.abc import Iterable, Mapping


def best_fit(
    queue: Iterable[tuple[int, int]], free: Mapping[str, int]
) -> list[tuple[int, str]]:
    """Place (task ID, GPU count) pairs supplied in persistent enqueue order."""
    remaining = dict(free)
    placements = []
    for task_id, count in queue:
        candidates = ((slots - count, node) for node, slots in remaining.items() if slots >= count)
        fit = min(candidates, default=None)
        if fit is not None:
            slots_left, node = fit
            remaining[node] = slots_left
            placements.append((task_id, node))
    return placements
