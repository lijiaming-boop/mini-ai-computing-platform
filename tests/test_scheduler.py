from app.scheduler import best_fit


def test_best_fit_uses_the_smallest_suitable_node():
    assert best_fit([(1, 2)], {"node-a": 4, "node-b": 2}) == [(1, "node-b")]


def test_best_fit_breaks_ties_by_node_name():
    assert best_fit([(1, 1)], {"node-b": 2, "node-a": 2}) == [(1, "node-a")]


def test_scan_skips_tasks_that_do_not_fit_and_consumes_remaining_space():
    free = {"node-b": 1, "node-a": 2}
    assert best_fit([(1, 3), (2, 1), (3, 2), (4, 1)], free) == [
        (2, "node-b"), (3, "node-a")
    ]
    assert free == {"node-b": 1, "node-a": 2}
