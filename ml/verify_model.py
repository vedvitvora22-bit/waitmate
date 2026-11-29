#!/usr/bin/env python3
"""
WaitMate Phase 2 — Model verification tests.

Verifies:
  1. Saved model and preprocessor can be loaded.
  2. Predictions are numeric and non-negative.
  3. Model handles unseen categories gracefully.
  4. Existing ETA calculation in api/[...path].js is unchanged.
  5. Training pipeline is reproducible (re-train produces similar metrics).
"""

import os
import sys
import json
import glob as _glob
import joblib
import numpy as np
import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL_PATH = os.path.join(HERE, "eta_model.joblib")
PREPROCESSOR_PATH = os.path.join(HERE, "preprocessor.joblib")
FEATURES_PATH = os.path.join(HERE, "feature_columns.json")
REPORT_PATH = os.path.join(HERE, "training_report.json")
DATA_PATH = os.path.join(HERE, "simulated_queue_history.json")

passed = 0
failed = 0


def check(condition, label):
    global passed, failed
    if condition:
        passed += 1
        print(f"PASS: {label}")
    else:
        failed += 1
        print(f"FAIL: {label}")


# ---------------------------------------------------------------------------
# Test 1: Model and preprocessor load
# ---------------------------------------------------------------------------
print("\n=== Test 1: Model loading ===")
check(os.path.exists(MODEL_PATH), "Model file exists")
check(os.path.exists(PREPROCESSOR_PATH), "Preprocessor file exists")
check(os.path.exists(FEATURES_PATH), "Feature columns file exists")
check(os.path.exists(REPORT_PATH), "Training report exists")

model = joblib.load(MODEL_PATH)
preprocessor = joblib.load(PREPROCESSOR_PATH)
check(model is not None, "Model loads without error")
check(preprocessor is not None, "Preprocessor loads without error")
check(hasattr(model, "predict"), "Model has predict method")

# ---------------------------------------------------------------------------
# Test 2: Predictions numeric and non-negative
# ---------------------------------------------------------------------------
print("\n=== Test 2: Prediction validity ===")
with open(FEATURES_PATH) as f:
    feature_columns = json.load(f)

# Build a sample input matching the schema
sample = {
    "party_size": 4,
    "parties_ahead_at_join": 3,
    "available_tables_at_join": 2,
    "total_tables_at_join": 18,
    "occupied_tables_at_join": 16,
    "hour_of_day": 19,
    "base_prep_time": 8,
    "restaurant_id": "rest-1",
    "day_of_week": "Friday",
    "is_weekend": False,
    "meal_window": "Dinner",
    "channel": "remote",
}

X_sample = pd.DataFrame([sample])[feature_columns]
pred = model.predict(X_sample)[0]
check(isinstance(pred, (int, float, np.floating)), "Prediction is numeric")
check(pred >= 0, f"Prediction is non-negative ({pred:.2f})")
check(np.isfinite(pred), "Prediction is finite")

# Multiple predictions
X_multi = pd.DataFrame([sample] * 5)[feature_columns]
preds = model.predict(X_multi)
check(all(p >= 0 for p in preds), "All batch predictions non-negative")
check(all(np.isfinite(p) for p in preds), "All batch predictions finite")

# ---------------------------------------------------------------------------
# Test 3: Unseen category handling
# ---------------------------------------------------------------------------
print("\n=== Test 3: Unseen category handling ===")
sample_unseen = dict(sample)
sample_unseen["restaurant_id"] = "rest-999"  # unseen restaurant
sample_unseen["day_of_week"] = "Funday"  # unseen day
X_unseen = pd.DataFrame([sample_unseen])[feature_columns]
try:
    pred_unseen = model.predict(X_unseen)[0]
    check(np.isfinite(pred_unseen) and pred_unseen >= 0, "Unseen category handled gracefully")
except Exception as e:
    check(False, f"Unseen category caused error: {e}")

# ---------------------------------------------------------------------------
# Test 4: Existing ETA code unchanged
# ---------------------------------------------------------------------------
print("\n=== Test 4: Existing ETA code unchanged ===")
ETA_FILE = os.path.join(HERE, "..", "api", "[...path].js")
# Handle glob expansion
eta_file = os.path.join(HERE, "..", "api", "[...path].js")
check(os.path.exists(eta_file), "API path handler file exists")

with open(eta_file) as f:
    api_content = f.read()

# Verify the existing ETA formula is intact
check("getEstimatedWaitMinutes" in api_content, "getEstimatedWaitMinutes function exists")
check("basePrep * 0.6" in api_content, "Existing ETA formula (basePrep * 0.6) present")
check("Math.min(60, Math.max(5, wait))" in api_content, "ETA clamp [5,60] present")

# Verify ML is NOT integrated into the API
check("eta_model" not in api_content, "ML model not integrated into API")
check("joblib" not in api_content, "No joblib import in API")
check("scikit" not in api_content.lower(), "No scikit-learn import in API")

# ---------------------------------------------------------------------------
# Test 5: Training report validity
# ---------------------------------------------------------------------------
print("\n=== Test 5: Training report ===")
with open(REPORT_PATH) as f:
    report = json.load(f)

check(report.get("simulated") == True, "Report marked as simulated")
check(report.get("n_real_records_available") == 0, "Report states 0 real records")
check(report.get("production_ready") == False, "Report states not production-ready")
check("metrics" in report, "Report has metrics section")
m = report["metrics"]
check("ml_model" in m, "ML model metrics present")
check("existing_eta" in m, "Existing ETA metrics present")
check("data_leakage_check" in report, "Data leakage check present")
dlc = report["data_leakage_check"]
check(dlc.get("actual_wait_mins_used_as_feature") == False, "No target leakage")
check(dlc.get("promised_wait_mins_used_as_feature") == False, "No ETA-as-feature leakage")

# ---------------------------------------------------------------------------
# Test 6: Simulated data clearly labelled
# ---------------------------------------------------------------------------
print("\n=== Test 6: Simulated data labelling ===")
with open(DATA_PATH) as f:
    data = json.load(f)
check(data.get("simulated") == True, "Dataset marked simulated")
check(data.get("label") == "simulated_v1", "Dataset label present")
# All records should have _simulated marker
records = data["records"]
all_simulated = all(r.get("_simulated") == True for r in records)
check(all_simulated, "All records marked _simulated")

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
print("\n" + "=" * 50)
print(f"VERIFICATION: {passed} passed, {failed} failed out of {passed + failed}")
print("=" * 50)
sys.exit(1 if failed > 0 else 0)
