"""Refi Finder: equity-line candidates preset + loan-count filter + cleared preset filters.

Run: pytest tests/test_refi_eloc_preset.py
"""
from matching import refi_search
from matching.refi_presets import get_preset

GEO = {"zip_codes": [95014]}


def crit(**kw):
    out = refi_search.build_pr_criteria(geography=GEO, **kw)
    return {c["name"]: c["value"] for c in out}, [c["name"] for c in out]


def test_eloc_preset_and_filters():
    assert get_preset("eloc_candidates") is not None

    # The preset: first mortgage only, low rate, high equity, owner-occupied.
    c, names = crit(preset_id="eloc_candidates", filters=dict(get_preset("eloc_candidates").base_filters), filters_complete=True)
    assert c["NumberLoans"] == [[1, 1]], c["NumberLoans"]
    assert c["FirstRate"] == [[None, 5.0]], c["FirstRate"]
    assert c["EquityPercent"] == [[40, None]] and c["AvailableEquity"] == [[100000, None]]
    assert "isSameMailingOrExempt" in c and "FirstPurpose" not in c
    assert names.count("NumberLoans") == 1

    # A loan count wins over free-and-clear: never two NumberLoans criteria.
    c, names = crit(preset_id=None, filters={"is_free_and_clear": False, "number_loans_min": 1, "number_loans_max": 1})
    assert names.count("NumberLoans") == 1 and c["NumberLoans"] == [[1, 1]]
    c, _ = crit(preset_id=None, filters={"is_free_and_clear": False})
    assert c["NumberLoans"] == [[1, None]]
    c, _ = crit(preset_id=None, filters={"number_loans_min": 2})
    assert c["NumberLoans"] == [[2, None]]

    # A filter the LO removed from a preset stays removed when the form is complete...
    c, _ = crit(preset_id="cash_out", filters={"equity_percent_min": 40}, filters_complete=True)
    assert "isSameMailingOrExempt" not in c and "AvailableEquity" not in c and "EquityPercent" in c
    # ...and older callers (no flag) keep the merge.
    c, _ = crit(preset_id="cash_out", filters={"equity_percent_min": 50})
    assert "isSameMailingOrExempt" in c and c["EquityPercent"] == [[50, None]]
    print("ok: 6 checks")


if __name__ == "__main__":
    test_eloc_preset_and_filters()
