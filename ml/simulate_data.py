#!/usr/bin/env python3
"""
WaitMate Phase 2 — Simulated queue_history dataset generator.

WARNING: ALL DATA IN THIS FILE IS SIMULATED / SYNTHETIC.
There is no live Firestore access from this sandbox, so no real historical
queue records are available. These records mirror the schema produced by
api/_history.js (Phase 1.1) so the ML training pipeline can be built,
tested, and validated end-to-end.

When real Firestore data becomes available, replace load_dataset() with a
Firestore reader that reads from the `queue_history` collection (is_seated=true
records only for training).

Fields (matching api/_history.js buildHistoryRecord output):
  ticket_id, restaurant_id, restaurant_name, status,
  joined_at_ms, joined_at_ist, terminal_at_ms, terminal_at_ist,
  actual_wait_mins, promised_wait_mins, estimated_wait_mins,
  party_size, parties_ahead_at_join, available_tables_at_join,
  total_tables_at_join, occupied_tables_at_join, channel, source,
  day_of_week, day_of_week_index, hour_of_day, is_weekend, meal_window,
  outcome_type, is_seated, is_test, created_at

Restaurant base_prep_time values (from api/[...path].js seed data):
  rest-1: 8, rest-2: 16, rest-3: 7, rest-4: 22, rest-5: 5,
  rest-6: 20, rest-7: 18, rest-8: 10, rest-9: 15, rest-10: 8,
  rest-11: 6, rest-12: 12
"""

import random
import datetime
import json
import os

# ---------------------------------------------------------------------------
# Configuration — clearly labelled as simulated
# ---------------------------------------------------------------------------
SIMULATED = True
DATASET_LABEL = "simulated_v1"
N_REAL_RECORDS_AVAILABLE = 0  # No live Firestore access from sandbox

RESTAURANTS = {
    "rest-1": {"name": "The Rameshwaram Cafe", "base_prep_time": 8,  "total_tables": 18},
    "rest-2": {"name": "Meghana Foods",        "base_prep_time": 16, "total_tables": 22},
    "rest-3": {"name": "Bademiya Street Kebab", "base_prep_time": 7,  "total_tables": 10},
    "rest-4": {"name": "Toit Brewpub & Kitchen","base_prep_time": 22, "total_tables": 26},
    "rest-5": {"name": "Chai Sutta Bar",       "base_prep_time": 5,  "total_tables": 6},
    "rest-6": {"name": "Punjab Grill",         "base_prep_time": 20, "total_tables": 20},
    "rest-7": {"name": "Britannia & Co.",      "base_prep_time": 18, "total_tables": 14},
    "rest-8": {"name": "Kyani & Co.",          "base_prep_time": 10, "total_tables": 18},
    "rest-9": {"name": "Prithvi Cafe",         "base_prep_time": 15, "total_tables": 16},
    "rest-10":{"name": "Sardar Pav Bhaji",     "base_prep_time": 8,  "total_tables": 20},
    "rest-11":{"name": "Juhu Tawa Junction",   "base_prep_time": 6,  "total_tables": 8},
    "rest-12":{"name": "Bandra Woodfire Truck","base_prep_time": 12, "total_tables": 6},
}

MEAL_WINDOWS = ["Breakfast", "Lunch", "Snacks", "Dinner", "Late Night"]
HOURS_FOR_MEAL = {
    "Breakfast": [7, 8, 9, 10],
    "Lunch":     [11, 12, 13, 14],
    "Snacks":    [15, 16],
    "Dinner":    [17, 18, 19, 20, 21],
    "Late Night":[22, 23, 0, 1, 2, 3, 4, 5, 6],
}
CHANNELS = ["remote", "walk_in"]
WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]

# Existing ETA formula (from api/[...path].js getEstimatedWaitMinutes):
#   wait = floor(partiesAhead * (basePrep * 0.6)), clamped to [5, 60]
def existing_eta(base_prep_time, parties_ahead):
    wait = int(parties_ahead * (base_prep_time * 0.6))
    return min(60, max(5, wait))


def _random_timestamp_in_range(start_dt, end_dt):
    """Return a random datetime between start_dt and end_dt."""
    delta = end_dt - start_dt
    random_seconds = random.randint(0, int(delta.total_seconds()))
    return start_dt + datetime.timedelta(seconds=random_seconds)


def _ist_components(dt):
    return {
        "day_of_week": dt.strftime("%A"),
        "day_of_week_index": dt.weekday(),
        "hour_of_day": dt.hour,
        "is_weekend": dt.weekday() >= 5,
    }


def _meal_window_for_hour(hour):
    for window, hours in HOURS_FOR_MEAL.items():
        if hour in hours:
            return window
    return "Late Night"


def generate_record(ticket_id, restaurant_id, joined_dt, status, base_prep_time,
                    total_tables, party_size, parties_ahead, available_tables,
                    channel, is_test=False):
    """Generate a single simulated queue_history record."""
    rest_info = RESTAURANTS[restaurant_id]
    occupied_tables = max(0, total_tables - available_tables)

    # Existing ETA (promised_wait_mins) computed at join time
    promised_wait = existing_eta(base_prep_time, parties_ahead)

    # True actual wait for seated parties: base_prep * parties_ahead + noise,
    # plus party-size effect and table-contention effect.
    # The ML model should learn this relationship; existing ETA ignores
    # party_size, tables, time-of-day, so ML may improve on it.
    base_wait = parties_ahead * (base_prep_time * 0.6)
    party_size_factor = 1.0 + 0.08 * (party_size - 2)  # larger parties take longer
    table_factor = 1.0 + 0.15 * max(0, (total_tables - available_tables) / max(1, total_tables))  # fuller = slower
    time_factor = 1.0
    hour = joined_dt.hour
    if hour in [12, 13, 19, 20]:  # peak
        time_factor = 1.25
    elif hour in [15, 16]:  # off-peak
        time_factor = 0.85

    actual_wait = base_wait * party_size_factor * table_factor * time_factor
    actual_wait += random.gauss(0, 3)  # random noise
    actual_wait = max(1, round(actual_wait))

    # For non-seated outcomes, actual_wait_mins is censored (elapsed until terminal)
    if status == "seated":
        terminal_offset_minutes = actual_wait
        outcome_type = "seated"
        is_seated = True
    else:
        # Cancelled / no_show / expired: diner leaves before being seated
        # Censored wait = fraction of promised wait they actually waited
        censored_fraction = random.uniform(0.1, 0.9)
        terminal_offset_minutes = max(1, round(promised_wait * censored_fraction))
        outcome_type = status
        is_seated = False
        actual_wait = terminal_offset_minutes  # censored observation

    terminal_dt = joined_dt + datetime.timedelta(minutes=terminal_offset_minutes)

    def _to_ist_ms(dt):
        return int(dt.timestamp() * 1000)

    def _to_ist_str(dt):
        return dt.strftime("%d/%m/%Y, %I:%M:%S %p") + " IST"

    comp = _ist_components(joined_dt)

    return {
        "ticket_id": ticket_id,
        "restaurant_id": restaurant_id,
        "restaurant_name": rest_info["name"],
        "status": status,
        "joined_at_ms": _to_ist_ms(joined_dt),
        "joined_at_ist": _to_ist_str(joined_dt),
        "terminal_at_ms": _to_ist_ms(terminal_dt),
        "terminal_at_ist": _to_ist_str(terminal_dt),
        "actual_wait_mins": actual_wait,
        "promised_wait_mins": promised_wait,
        "estimated_wait_mins": promised_wait,
        "party_size": party_size,
        "parties_ahead_at_join": parties_ahead,
        "available_tables_at_join": available_tables,
        "total_tables_at_join": total_tables,
        "occupied_tables_at_join": occupied_tables,
        "channel": channel,
        "source": channel,
        "day_of_week": comp["day_of_week"],
        "day_of_week_index": comp["day_of_week_index"],
        "hour_of_day": comp["hour_of_day"],
        "is_weekend": comp["is_weekend"],
        "meal_window": _meal_window_for_hour(hour),
        "outcome_type": outcome_type,
        "is_seated": is_seated,
        "is_test": is_test,
        "created_at": int(datetime.datetime.now().timestamp() * 1000),
        "_simulated": True,  # Explicit marker — not part of production schema
    }


def generate_dataset(n_seated=600, n_cancelled=120, n_no_show=80, n_expired=60,
                     start_date="2026-01-01", end_date="2026-06-30",
                     seed=42):
    """
    Generate a simulated queue_history dataset.

    Returns list of record dicts. Roughly 70% seated, rest are censored
    outcomes (cancelled / no_show / expired) kept for separate analysis.
    """
    random.seed(seed)
    start_dt = datetime.datetime.strptime(start_date, "%Y-%m-%d")
    end_dt = datetime.datetime.strptime(end_date, "%Y-%m-%d")
    total_days = (end_dt - start_dt).days

    records = []
    counter = 0

    restaurant_ids = list(RESTAURANTS.keys())
    statuses_weights = {
        "seated": n_seated,
        "cancelled": n_cancelled,
        "no_show": n_no_show,
        "expired": n_expired,
    }

    for status, count in statuses_weights.items():
        for _ in range(count):
            counter += 1
            ticket_id = f"q-sim-{counter:06d}"
            restaurant_id = random.choice(restaurant_ids)
            rest = RESTAURANTS[restaurant_id]

            # Random join time within range, biased toward meal hours
            day_offset = random.randint(0, total_days)
            base_hour = random.choice([8, 12, 13, 19, 20, 15, 10, 22])
            minute = random.randint(0, 59)
            joined_dt = start_dt + datetime.timedelta(days=day_offset,
                                                       hours=base_hour,
                                                       minutes=minute)

            party_size = random.choices([1, 2, 3, 4, 5, 6], weights=[15, 35, 20, 15, 10, 5])[0]
            # parties_ahead correlates with how busy the restaurant is
            parties_ahead = random.randint(0, 8)
            available_tables = random.randint(0, rest["total_tables"])
            channel = random.choice(CHANNELS)

            rec = generate_record(
                ticket_id=ticket_id,
                restaurant_id=restaurant_id,
                joined_dt=joined_dt,
                status=status,
                base_prep_time=rest["base_prep_time"],
                total_tables=rest["total_tables"],
                party_size=party_size,
                parties_ahead=parties_ahead,
                available_tables=available_tables,
                channel=channel,
                is_test=False,
            )
            records.append(rec)

    # Shuffle so records are not grouped by status
    random.shuffle(records)
    return records


def save_dataset(records, path):
    with open(path, "w") as f:
        json.dump({
            "simulated": True,
            "label": DATASET_LABEL,
            "n_real_records_available": N_REAL_RECORDS_AVAILABLE,
            "note": "All records are synthetic. No live Firestore data was accessed.",
            "count": len(records),
            "records": records,
        }, f, indent=2)
    print(f"Saved {len(records)} simulated records to {path}")


def load_dataset(path):
    with open(path, "r") as f:
        data = json.load(f)
    return data["records"]


if __name__ == "__main__":
    import sys
    out_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
        os.path.dirname(__file__), "simulated_queue_history.json")
    records = generate_dataset()
    save_dataset(records, out_path)

    # Quick summary
    seated = [r for r in records if r["is_seated"]]
    print(f"\nDataset summary (simulated):")
    print(f"  Total records: {len(records)}")
    print(f"  Seated (training eligible): {len(seated)}")
    print(f"  Cancelled: {sum(1 for r in records if r['status']=='cancelled')}")
    print(f"  No-show: {sum(1 for r in records if r['status']=='no_show')}")
    print(f"  Expired: {sum(1 for r in records if r['status']=='expired')}")
    print(f"  Real records available: {N_REAL_RECORDS_AVAILABLE} (no Firestore access)")
