"""Module docstring that mentions issue #4 on purpose."""

# TODO split this module
x = "# not a comment #12"


def documented(items):
    """Counts the items, skipping empty ones."""
    n = 0
    for i in items:
        if i:
            n += 1
    return n


def undocumented(items):
    n = 0
    for i in items:
        n += 1
    return n


def tiny():
    return 1


def test_issue_12_regression():
    for i in range(3):
        pass
