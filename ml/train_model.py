#!/usr/bin/env python3
"""
WaitMate Phase 2 — ML ETA model training pipeline.

Trains a Random Forest Regressor to predict queue waiting time
(actual_wait_mins) from join-time features only.

DATA SOURCE: ml/simulated_queue_history.json (ALL SIMULATED — no live
Firestore access from this sandbox). Real records available: 0.

Design constraints:
  * Only records with is_seated=True and outcome_type="seated" are used
    for training. Cancelled / no_show / expired are censored observations
    and are excluded from the training label.
  * Features are limited to information available at the moment a customer
    joins the queue. No data leakage from terminal-state fields.
  * promised_wait_mins (the existing ETA) is NOT used as an ML feature,
    so the comparison against the existing system is fair.
  * Existing ETA formula (api/[...path].js getEstimatedWaitMinutes) is
    NOT modified.

Outputs:
  ml/eta_model.joblib        — trained Random Forest pipeline
  ml/preprocessor.joblib     — fitted ColumnTransformer
  ml/feature_columns.json    — ordered list of model input features
  ml/training_report.json    — metrics, split info, dataset stats
"""

import json
import os
import sys
import datetime

import numpy as np
import pandas as pd
from sklearn.model_selection import train_test_split
from sklearn.compose import ColumnTransformer
from sklearn.preprocessing import OneHotEncoder, StandardScaler
from sklearn.impute import SimpleImputer
from sklearn.pipeline import Pipeline
from sklearn.ensemble import RandomForestRegressor
from sklearn.dummy import DummyRegressor
from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score
import joblib

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
HERE = os.path.dirname(os.path.abspath(__file__))
DATA_PATH = os.path.join(HERE, "simulated_queue_history.json")
MODEL_PATH = os.path.join(HERE, "eta_model.joblib")
PREPROCESSOR_PATH = os.path.join(HERE, "preprocessor.joblib")
FEATURES_PATH = os.path.join(HERE, "feature_columns.json")
REPORT_PATH = os.path.join(HERE, "training_report.json")

# Restaurant base_prep_time (from api/[...path].js seed data)
RESTAURANT_BASE_PREP = {
    "rest-1": 8, "rest-2": 16, "rest-3": 7, "rest-4": 22, "rest-5": 5,
    "rest-6": 20, "rest-7": 18, "rest-8": 10, "rest-9": 15, "rest-10": 8,
    "rest-11": 6, "rest-12": 12,
}

# ---------------------------------------------------------------------------
# Existing ETA formula (verbatim from api/[...path].js getEstimatedWaitMinutes)
# Used ONLY as the baseline for comparison — never modified.
# ---------------------------------------------------------------------------
def existing_eta(base_prep_time, parties_ahead):
    """Re-implementation of WaitMate's existing ETA formula."""
    wait = int(parties_ahead * (base_prep_time * 0.6))
    return min(60, max(5, wait))


# ---------------------------------------------------------------------------
# Feature selection
# ---------------------------------------------------------------------------
# Features available at prediction time (when customer joins queue).
# Categorical features are one-hot encoded; numeric features are scaled.
NUMERIC_FEATURES = [
    "party_size",
    "parties_ahead_at_join",
    "available_tables_at_join",
    "total_tables_at_join",
    "occupied_tables_at_join",
    "hour_of_day",
    "base_prep_time",
]

CATEGORICAL_FEATURES = [
    "restaurant_id",
    "day_of_week",
    "is_weekend",
    "meal_window",
    "channel",
]

# Target
TARGET = "actual_wait_mins"

# Fields excluded — would leak future/terminal information:
#   actual_wait_mins (target)
#   promised_wait_mins / estimated_wait_mins (existing ETA baseline — not used as feature)
#   terminal_at_ms / terminal_at_ist (unknown at prediction time)
#   status / outcome_type / is_seated (known only after terminal)
#   joined_at_ms / joined_at_ist (raw timestamp; decomposed into hour/day)
#   created_at, ticket_id, restaurant_name, source (metadata / PII-adjacent)
#   is_test (metadata)

# ---------------------------------------------------------------------------
# Data loading and validation
# ---------------------------------------------------------------------------
def load_and_validate(path):
    """Load dataset and validate structure. Returns DataFrame."""
    with open(path, "r") as f:
        data = json.load(f)

    records = data["records"]
    df = pd.DataFrame(records)

    print(f"Loaded {len(df)} records from {path}")
    print(f"  Dataset labelled simulated: {data.get('simulated', False)}")
    print(f"  Real records available: {data.get('n_real_records_available', 'unknown')}")

    # Check required columns (base_prep_time is derived from restaurant_id later)
    required = NUMERIC_FEATURES + CATEGORICAL_FEATURES + [TARGET, "is_seated", "outcome_type", "joined_at_ms"]
    required = [c for c in required if c != "base_prep_time"]  # derived column
    missing = [c for c in required if c not in df.columns]
    if missing:
        raise ValueError(f"Missing required columns: {missing}")

    # Check for duplicates
    dup_count = df.duplicated(subset=["ticket_id"]).sum()
    print(f"  Duplicate ticket_ids: {dup_count}")

    # Check missing values in feature columns (base_prep_time derived later)
    feature_cols = [c for c in NUMERIC_FEATURES + CATEGORICAL_FEATURES if c in df.columns]
    for col in feature_cols:
        n_missing = df[col].isna().sum()
        if n_missing > 0:
            print(f"  WARNING: {n_missing} missing values in {col}")

    # Check target validity
    n_invalid_target = df[TARGET].isna().sum() + (df[TARGET] < 0).sum()
    print(f"  Records with invalid/missing target: {n_invalid_target}")

    return df


def prepare_training_data(df):
    """
    Filter to seated-only records and build feature matrix.

    Returns (X_seated, y_seated, X_all_nonseated_for_reference, df_seated)
    """
    # Only seated records are eligible for training (true wait time known)
    df_seated = df[df["is_seated"] == True].copy()  # noqa: E712
    df_nonseated = df[df["is_seated"] == False].copy()  # noqa: E712

    print(f"\nEligible seated records: {len(df_seated)}")
    print(f"Censored records (excluded from training): {len(df_nonseated)}")
    print(f"  Cancelled: {len(df_nonseated[df_nonseated['outcome_type']=='cancelled'])}")
    print(f"  No-show:   {len(df_nonseated[df_nonseated['outcome_type']=='no_show'])}")
    print(f"  Expired:   {len(df_nonseated[df_nonseated['outcome_type']=='expired'])}")

    if len(df_seated) < 50:
        raise ValueError(
            f"Insufficient seated records for training: {len(df_seated)}. "
            "Need at least 50 real seated records before production consideration."
        )

    # Add base_prep_time as a feature (derivable from restaurant_id at join time)
    df_seated["base_prep_time"] = df_seated["restaurant_id"].map(
        RESTAURANT_BASE_PREP
    ).fillna(12)

    # Check base_prep_time coverage
    missing_base_prep = df_seated["base_prep_time"].isna().sum()
    if missing_base_prep > 0:
        print(f"  WARNING: {missing_base_prep} records missing base_prep_time, filled with 12")

    X = df_seated[NUMERIC_FEATURES + CATEGORICAL_FEATURES].copy()
    y = df_seated[TARGET].astype(float).copy()

    return X, y, df_seated, df_nonseated


# ---------------------------------------------------------------------------
# Time-based train/test split
# ---------------------------------------------------------------------------
def time_based_split(X, y, df_seated, test_size=0.2):
    """
    Split by joined_at_ms so the model is evaluated on later records.
    Ensures no temporal leakage between train and test.
    """
    # Align X and y with df_seated index, then sort by joined_at_ms
    df_aligned = df_seated.loc[X.index].copy()
    df_aligned["_y"] = y.values
    df_aligned = df_aligned.sort_values("joined_at_ms").reset_index(drop=True)

    X_sorted = df_aligned[NUMERIC_FEATURES + CATEGORICAL_FEATURES].reset_index(drop=True)
    y_sorted = df_aligned["_y"].reset_index(drop=True)

    n = len(df_aligned)
    split_idx = int(n * (1 - test_size))

    X_train = X_sorted.iloc[:split_idx].reset_index(drop=True)
    X_test = X_sorted.iloc[split_idx:].reset_index(drop=True)
    y_train = y_sorted.iloc[:split_idx].reset_index(drop=True)
    y_test = y_sorted.iloc[split_idx:].reset_index(drop=True)

    print(f"\nTime-based split:")
    print(f"  Train records: {len(X_train)}")
    print(f"  Test records:  {len(X_test)}")
    print(f"  Train time range: {df_aligned.iloc[0]['joined_at_ist']} → "
          f"{df_aligned.iloc[split_idx-1]['joined_at_ist']}")
    print(f"  Test time range:  {df_aligned.iloc[split_idx]['joined_at_ist']} → "
          f"{df_aligned.iloc[-1]['joined_at_ist']}")

    return X_train, X_test, y_train, y_test, df_aligned.iloc[split_idx:]


# ---------------------------------------------------------------------------
# Preprocessing pipeline
# ---------------------------------------------------------------------------
def build_preprocessor():
    """
    Build a ColumnTransformer:
      - Numeric: impute median, standard scale
      - Categorical: impute most_frequent, one-hot encode (handle_unknown='ignore')
    """
    numeric_transformer = Pipeline(steps=[
        ("imputer", SimpleImputer(strategy="median")),
        ("scaler", StandardScaler()),
    ])

    categorical_transformer = Pipeline(steps=[
        ("imputer", SimpleImputer(strategy="most_frequent")),
        ("onehot", OneHotEncoder(handle_unknown="ignore", sparse_output=False)),
    ])

    preprocessor = ColumnTransformer(
        transformers=[
            ("num", numeric_transformer, NUMERIC_FEATURES),
            ("cat", categorical_transformer, CATEGORICAL_FEATURES),
        ],
        remainder="drop",
    )

    return preprocessor


# ---------------------------------------------------------------------------
# Model training
# ---------------------------------------------------------------------------
def train_model(X_train, y_train, preprocessor):
    """Train Random Forest Regressor with preprocessing pipeline."""
    model = Pipeline(steps=[
        ("preprocessor", preprocessor),
        ("regressor", RandomForestRegressor(
            n_estimators=100,
            max_depth=15,
            min_samples_split=5,
            min_samples_leaf=2,
            random_state=42,
            n_jobs=-1,
        )),
    ])

    model.fit(X_train, y_train)
    return model


def train_baseline_dummy(X_train, y_train, preprocessor, strategy="mean"):
    """Train a simple baseline (mean predictor) for comparison."""
    baseline = Pipeline(steps=[
        ("preprocessor", preprocessor),
        ("regressor", DummyRegressor(strategy=strategy)),
    ])
    baseline.fit(X_train, y_train)
    return baseline


# ---------------------------------------------------------------------------
# Evaluation
# ---------------------------------------------------------------------------
def evaluate_model(model, X_test, y_test, label="Model"):
    """Return MAE, RMSE, R2, and predictions."""
    preds = model.predict(X_test)
    preds = np.maximum(preds, 0)  # ensure non-negative
    y_test_arr = np.array(y_test)
    mae = mean_absolute_error(y_test_arr, preds)
    rmse = np.sqrt(mean_squared_error(y_test_arr, preds))
    r2 = r2_score(y_test_arr, preds)
    print(f"\n{label} evaluation (n={len(y_test_arr)}):")
    print(f"  MAE  = {mae:.2f} mins")
    print(f"  RMSE = {rmse:.2f} mins")
    print(f"  R^2  = {r2:.3f}")
    return {"mae": mae, "rmse": rmse, "r2": r2, "predictions": preds.tolist()}


def evaluate_existing_eta(X_test, y_test, df_test):
    """
    Evaluate the existing WaitMate ETA formula on the same test set.
    promised_wait_mins IS the existing ETA snapshot at join time.
    """
    df_test = df_test.reset_index(drop=True)
    y_test_arr = np.array(y_test)
    existing_etas = []
    for _, row in df_test.iterrows():
        eta = existing_eta(
            row["base_prep_time"],
            row["parties_ahead_at_join"],
        )
        existing_etas.append(eta)

    existing_etas = np.array(existing_etas)
    mae = mean_absolute_error(y_test_arr, existing_etas)
    rmse = np.sqrt(mean_squared_error(y_test_arr, existing_etas))
    r2 = r2_score(y_test_arr, existing_etas)

    print(f"\nExisting ETA baseline evaluation (n={len(y_test_arr)}):")
    print(f"  MAE  = {mae:.2f} mins")
    print(f"  RMSE = {rmse:.2f} mins")
    print(f"  R^2  = {r2:.3f}")

    return {
        "mae": float(mae),
        "rmse": float(rmse),
        "r2": float(r2),
        "predictions": existing_etas.tolist(),
    }


# ---------------------------------------------------------------------------
# Per-restaurant evaluation
# ---------------------------------------------------------------------------
def per_restaurant_evaluation(model, X_test, y_test, df_test):
    """Evaluate ML model per restaurant if sufficient data."""
    print(f"\nPer-restaurant ML evaluation:")
    results = {}
    y_pred = model.predict(X_test)
    y_pred = np.maximum(y_pred, 0)
    y_test_arr = np.array(y_test)
    df_test = df_test.reset_index(drop=True)

    for rest_id in sorted(df_test["restaurant_id"].unique()):
        mask = (df_test["restaurant_id"] == rest_id).values
        n_rest = int(mask.sum())
        if n_rest < 5:
            continue
        mae = mean_absolute_error(y_test_arr[mask], y_pred[mask])
        rmse = float(np.sqrt(mean_squared_error(y_test_arr[mask], y_pred[mask])))
        results[rest_id] = {"n": n_rest, "mae": float(mae), "rmse": rmse}
        print(f"  {rest_id}: n={n_rest}, MAE={mae:.2f}, RMSE={rmse:.2f}")
    return results


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
def main():
    # 1. Load and validate
    df = load_and_validate(DATA_PATH)

    # 2. Prepare training data (seated only)
    X, y, df_seated, df_nonseated = prepare_training_data(df)

    # 3. Time-based train/test split
    X_train, X_test, y_train, y_test, df_test = time_based_split(
        X, y, df_seated, test_size=0.2
    )

    # Ensure test metadata has base_prep_time for existing-eta evaluation
    if "base_prep_time" not in df_test.columns:
        df_test["base_prep_time"] = df_test["restaurant_id"].map(
            RESTAURANT_BASE_PREP
        ).fillna(12)

    # 4. Build preprocessor
    preprocessor = build_preprocessor()

    # 5. Train ML model
    print("\nTraining Random Forest Regressor...")
    model = train_model(X_train, y_train, preprocessor)

    # 6. Train baseline (mean predictor)
    print("Training baseline (mean predictor)...")
    baseline = train_baseline_dummy(X_train, y_train, preprocessor, strategy="mean")

    # 7. Evaluate
    ml_metrics = evaluate_model(model, X_test, y_test, label="Random Forest (ML)")
    base_metrics = evaluate_model(baseline, X_test, y_test, label="Dummy baseline (mean)")
    existing_metrics = evaluate_existing_eta(X_test, y_test, df_test)

    # 8. Per-restaurant
    rest_results = per_restaurant_evaluation(model, X_test, y_test, df_test)

    # 9. Save model and preprocessor
    joblib.dump(model, MODEL_PATH)
    joblib.dump(preprocessor, PREPROCESSOR_PATH)

    feature_columns = NUMERIC_FEATURES + CATEGORICAL_FEATURES
    with open(FEATURES_PATH, "w") as f:
        json.dump(feature_columns, f, indent=2)

    # 10. Write training report
    report = {
        "simulated": True,
        "dataset_label": "simulated_v1",
        "n_real_records_available": 0,
        "n_total_records": len(df),
        "n_seated_eligible": len(df_seated),
        "n_censored_records": len(df_nonseated),
        "n_train": len(X_train),
        "n_test": len(X_test),
        "features": feature_columns,
        "target": TARGET,
        "model": "RandomForestRegressor (n_estimators=100, max_depth=15)",
        "baseline": "DummyRegressor (mean)",
        "existing_eta_formula": "partiesAhead * (basePrep * 0.6), clamped [5,60]",
        "split_strategy": "time-based (by joined_at_ms), 80/20",
        "data_leakage_check": {
            "actual_wait_mins_used_as_feature": False,
            "terminal_timestamps_used_as_feature": False,
            "promised_wait_mins_used_as_feature": False,
            "outcome_type_used_as_feature": False,
        },
        "metrics": {
            "ml_model": {"mae": ml_metrics["mae"], "rmse": ml_metrics["rmse"], "r2": ml_metrics["r2"]},
            "dummy_baseline": {"mae": base_metrics["mae"], "rmse": base_metrics["rmse"], "r2": base_metrics["r2"]},
            "existing_eta": {"mae": existing_metrics["mae"], "rmse": existing_metrics["rmse"], "r2": existing_metrics["r2"]},
        },
        "per_restaurant": rest_results,
        "production_ready": False,
        "reason": "Trained on simulated data only. No real Firestore records were accessed.",
    }

    with open(REPORT_PATH, "w") as f:
        json.dump(report, f, indent=2)

    # Summary
    print("\n" + "=" * 60)
    print("COMPARISON TABLE")
    print("=" * 60)
    print(f"{'Metric':<20} {'Existing ETA':>12} {'ML Model':>12}")
    print(f"{'-'*20} {'-'*12} {'-'*12}")
    print(f"{'MAE (mins)':<20} {existing_metrics['mae']:>12.2f} {ml_metrics['mae']:>12.2f}")
    print(f"{'RMSE (mins)':<20} {existing_metrics['rmse']:>12.2f} {ml_metrics['rmse']:>12.2f}")
    print("=" * 60)

    mae_diff = existing_metrics["mae"] - ml_metrics["mae"]
    print(f"\nMAE difference (Existing - ML): {mae_diff:+.2f} mins")
    if mae_diff > 0:
        print("ML model has LOWER MAE than existing ETA on this simulated data.")
    else:
        print("Existing ETA has LOWER or equal MAE than ML model on this simulated data.")

    print(f"\nModel saved: {MODEL_PATH}")
    print(f"Preprocessor saved: {PREPROCESSOR_PATH}")
    print(f"Feature columns: {FEATURES_PATH}")
    print(f"Training report: {REPORT_PATH}")
    print("\nCAUTION: All results are on SIMULATED data. Do not interpret as")
    print("real-world performance. Real Firestore data was not accessible.")

    return report


if __name__ == "__main__":
    report = main()
