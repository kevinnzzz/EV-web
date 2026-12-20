import json
import math
from pathlib import Path
from statistics import NormalDist

import numpy as np
import pandas as pd
from catboost import CatBoostClassifier

TARGET = "Will_Buy_EV"
NUMERIC = [
    "Age", "Annual_Income_USD", "Daily_Commute_km", "Number_of_Cars_Owned",
    "Charging_Stations_Near_Home", "Charging_Stations_Near_Work", "Environmental_Concern_Level",
]
CATEGORIES = {
    "Gender": ["Female", "Male", "Other"],
    "City_Type": ["Rural", "Suburban", "Urban"],
    "Current_Car_Type": ["Hatchback", "SUV", "Sedan", "Truck"],
}
TO_INT = {
    "Home_Charging_Possible": {"No": 0, "Yes": 1},
    "Subsidy_Available": {"No": 0, "Yes": 1},
    "Range_Anxiety_Level": {"Low": 0, "Medium": 1, "High": 2},
}
FEATURES = NUMERIC + list(CATEGORIES) + list(TO_INT)
NUM_AS_CAT = ["Age", "Daily_Commute_km", "Number_of_Cars_Owned", "Charging_Stations_Near_Home",
              "Charging_Stations_Near_Work", "Environmental_Concern_Level"]
FE_GROUPS = {
    "domain": ["Total_Charging_Stations", "Income_per_Car", "Concern_x_Subsidy", "Income_x_Concern",
               "Anxiety_x_Commute", "Commute_per_Station", "Charging_Access"],
    "clip": ["Income_Clipped", "Commute_Clipped"],
    "freq": [f"{c}_freq" for c in NUMERIC],
    "num_cat": [f"{c}_cat" for c in NUM_AS_CAT],
}

# Versi khusus CatBoost: hanya model "cat" (cat.cbm) yang dimuat dan dipakai.
MODEL_KEY = "cat"

BPS_WAGE = {
    "source": "BPS, Keadaan Pekerja di Indonesia Agustus 2025 (Tabel 4.16 dan rata-rata upah buruh/karyawan/pegawai)",
    "edges": [0, 200_000, 400_000, 600_000, 800_000, 1_000_000, 1_500_000, 2_000_000],
    "counts": [311_606, 1_162_983, 1_624_560, 1_552_491, 1_460_468, 4_811_328, 5_687_963, 40_166_024],
    "mean": 3_331_012,
}


def freq_maps(df: pd.DataFrame) -> dict:
    return {c: df[c].astype(float).value_counts() for c in NUMERIC}


def prepare(df: pd.DataFrame, freq: dict) -> pd.DataFrame:
    X = df[FEATURES].copy()
    for col, mapping in TO_INT.items():
        X[col] = X[col].map(mapping)
    for col, cats in CATEGORIES.items():
        X[col] = pd.Categorical(X[col], categories=cats)
    bad = X.columns[X.isna().any()].tolist()
    if bad:
        raise ValueError(f"Nilai kosong/tidak dikenal di kolom: {bad}")

    stations = X["Charging_Stations_Near_Home"] + X["Charging_Stations_Near_Work"]
    X["Total_Charging_Stations"] = stations
    X["Income_per_Car"] = X["Annual_Income_USD"] / X["Number_of_Cars_Owned"]
    X["Concern_x_Subsidy"] = X["Environmental_Concern_Level"] * X["Subsidy_Available"]
    X["Income_x_Concern"] = X["Annual_Income_USD"] * X["Environmental_Concern_Level"]
    X["Anxiety_x_Commute"] = (X["Range_Anxiety_Level"] + 1) * X["Daily_Commute_km"]
    X["Commute_per_Station"] = X["Daily_Commute_km"] / (stations + 1)
    X["Charging_Access"] = (X["Home_Charging_Possible"] + (X["Charging_Stations_Near_Home"] > 0)
                            + (X["Charging_Stations_Near_Work"] > 0))
    X["Income_Clipped"] = (X["Annual_Income_USD"] <= 30_000).astype(int)
    X["Commute_Clipped"] = (X["Daily_Commute_km"] <= 5).astype(int)
    for col, counts in freq.items():
        X[f"{col}_freq"] = X[col].astype(float).map(counts).fillna(0)
    for col in NUM_AS_CAT:
        X[f"{col}_cat"] = X[col].astype(float).astype(str).astype(object)
    return X


def prior_correct(p: np.ndarray, s: float) -> np.ndarray:
    return p / (p + s * (1 - p))


def load_meta(model_dir) -> dict:
    meta = json.loads((Path(model_dir) / "ensemble.json").read_text())
    meta["freq"] = {c: pd.Series({float(k): n for k, n in m.items()}).sort_index() for c, m in meta["freq"].items()}
    return meta


def load_model(model_dir, name: str = MODEL_KEY) -> CatBoostClassifier:
    if name != MODEL_KEY:
        raise ValueError(f"Service ini hanya mendukung model '{MODEL_KEY}', bukan '{name}'")
    return CatBoostClassifier().load_model(str(Path(model_dir) / "cat.cbm"))


def load(model_dir) -> dict:
    return {**load_meta(model_dir), MODEL_KEY: load_model(model_dir, MODEL_KEY)}


def idr_percentile(monthly_idr: float) -> float:
    edges, counts = BPS_WAGE["edges"], np.array(BPS_WAGE["counts"])
    cdf = np.r_[0, np.cumsum(counts)[:-1]] / counts.sum()
    if monthly_idr < edges[-1]:
        return float(np.interp(monthly_idr, edges, cdf))
    z0 = NormalDist().inv_cdf(cdf[-1])
    a, m = math.log(edges[-1]), math.log(BPS_WAGE["mean"])
    sigma = z0 + math.sqrt(z0 ** 2 - 2 * (a - m))
    return NormalDist(a - z0 * sigma, sigma).cdf(math.log(monthly_idr))


def income_from_percentile(p: float, freq: dict) -> int:
    counts = freq["Annual_Income_USD"]
    cum = counts.cumsum().to_numpy() / counts.sum()
    return int(counts.index[min(np.searchsorted(cum, p), len(counts) - 1)])


def predict_proba(models: dict, df: pd.DataFrame, model: str = MODEL_KEY) -> np.ndarray:
    if model != MODEL_KEY:
        raise ValueError(f"Service ini hanya mendukung model '{MODEL_KEY}', bukan '{model}'")
    X = prepare(df, models["freq"])
    Xm = X[models["features"][MODEL_KEY]]
    raw = models[MODEL_KEY].predict_proba(Xm)[:, 1]
    return prior_correct(raw, models["prior_scale"][MODEL_KEY])