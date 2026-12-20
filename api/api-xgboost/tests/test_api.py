import pandas as pd
import pytest
from fastapi.testclient import TestClient

from app.config import MODEL_NAME
from ev_web import api
from ev_web import model as ev

ROW = {
    "Age": 35, "Annual_Income_USD": 80000, "Daily_Commute_km": 25.0, "Number_of_Cars_Owned": 1,
    "Charging_Stations_Near_Home": 5, "Charging_Stations_Near_Work": 5, "Environmental_Concern_Level": 3,
    "Gender": "Male", "City_Type": "Urban", "Current_Car_Type": "Sedan", "Home_Charging_Possible": "Yes",
    "Subsidy_Available": "Yes", "Range_Anxiety_Level": "Medium",
}
NO_INCOME = {k: v for k, v in ROW.items() if k != "Annual_Income_USD"}


@pytest.fixture(scope="module")
def client():
    with TestClient(api.app) as c:
        yield c


def predict(client, features):
    return client.post("/predict", json={"model_name": MODEL_NAME, "features": features})


def test_health_and_features(client):
    assert client.get("/health").json() == {"status": "ok", "models": {MODEL_NAME: "ready"}}
    feats = {f["name"]: f for f in client.get("/features").json()["features"]}
    assert [n for n in feats if n != "Monthly_Income_IDR"] == ev.FEATURES
    assert [n for n, f in feats.items() if not f["required"]] == ["Annual_Income_USD", "Monthly_Income_IDR"]
    assert (feats["Annual_Income_USD"]["min"], feats["Annual_Income_USD"]["max"]) == (30000, 188549)


def test_usd_goes_straight_to_model(client):
    r = predict(client, ROW)
    assert r.status_code == 200
    body = r.json()
    assert body["model_name"] == MODEL_NAME
    assert body["income"] == {"currency": "USD", "annual_income_usd": 80000, "monthly_idr": None, "percentile": None}
    assert body["probability"] == float(ev.predict_proba(api.STATE, pd.DataFrame([ROW]), api.MODEL_KEY)[0])
    assert body["prediction"] == int(body["probability"] >= body["threshold"])


def test_monthly_idr_maps_into_training_income(client):
    incomes = api.STATE["freq"]["Annual_Income_USD"].index
    out = []
    for idr in [1, 500_000, 2_000_000, 5_400_000, 15_000_000, 10**10]:
        r = predict(client, {**NO_INCOME, "Monthly_Income_IDR": idr})
        assert r.status_code == 200
        out.append(r.json())
    assert all(b["income"]["currency"] == "IDR" for b in out)
    q = [b["income"]["percentile"] for b in out]
    usd = [b["income"]["annual_income_usd"] for b in out]
    assert q == sorted(q) and usd == sorted(usd)
    assert (usd[0], usd[-1]) == (incomes.min(), incomes.max())
    counts = ev.BPS_WAGE["counts"]
    assert q[2] == round(100 * sum(counts[:-1]) / sum(counts), 2)
    same = predict(client, {**NO_INCOME, "Annual_Income_USD": usd[3]}).json()
    assert same["probability"] == out[3]["probability"]


@pytest.mark.parametrize("income", [{}, {"Annual_Income_USD": 80000, "Monthly_Income_IDR": 5_000_000},
                                    {"Monthly_Income_IDR": 0}, {"Monthly_Income_IDR": "lima juta"}])
def test_income_needs_exactly_one_valid_value(client, income):
    r = predict(client, {**NO_INCOME, **income})
    assert r.status_code == 422
    assert r.json()["detail"]["code"] == "INVALID_FEATURES"


def test_wrong_model_name(client):
    r = client.post("/predict", json={"model_name": "ensemble", "features": ROW})
    assert r.status_code == 404
    assert r.json()["detail"]["code"] == "MODEL_NOT_FOUND"
