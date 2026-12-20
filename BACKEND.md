# Backend API — EV Purchase Prediction

Dua service FastAPI terpisah, satu per model, hasil run Kaggle #2 (kode training commit `6b75d56`, seed 43 untuk
keduanya). Keduanya di-deploy di Railway dan dipanggil frontend (Vercel) lewat proxy `frontend/vercel.json`.

| Service  | Folder             | Model           | `model_name` |
| -------- | ------------------ | --------------- | ------------ |
| XGBoost  | `api/api-xgboost`  | `model/xgb.ubj` | `xgboost`    |
| CatBoost | `api/api-catboost` | `model/cat.cbm` | `catboost`   |

Kode kedua service sama: `ev_web/api.py` (HTTP, validasi, error) identik, `ev_web/model.py` (preprocessing +
inferensi) berbeda hanya pada model yang dimuat. Identitas service ada di `app/config.py`; `app/main.py` hanya
mengekspor `app` dari `ev_web.api`. Ensemble dihitung di frontend (`frontend/src/services/api.js`):
`0.65 · p_xgboost + 0.35 · p_catboost` dengan threshold `0.3519219601248307`, persis sama dengan ensemble hasil
training (`weight_xgb` dan `holdout.Ensemble.Threshold` di `model/ensemble.json`).

## Menjalankan lokal

```powershell
cd api\api-xgboost                                       # atau api\api-catboost (port 8001)
uv sync --locked
uv run uvicorn app.main:app --port 8000                  # http://127.0.0.1:8000/docs
uv run --with pytest --with httpx python -m pytest tests # uji kontrak + gaji Rupiah
```

Env opsional: `ALLOWED_ORIGINS` (origin frontend, pisahkan dengan koma). Origin `localhost`/`127.0.0.1` port apa pun
dan semua origin `https://` sudah diizinkan. Model dimuat sekali saat startup.

## Endpoint

| Method | Path             | Isi                                                           |
| ------ | ---------------- | ------------------------------------------------------------- |
| GET    | `/`              | nama, versi, `status: running`, model                         |
| GET    | `/health`        | `ok` / `degraded` + status `ready`/`unavailable`              |
| GET    | `/info`          | threshold, metrik holdout, versi library training             |
| GET    | `/models`        | model service ini + metrik holdout + info artefak             |
| GET    | `/features`      | skema input untuk form: label, tipe, batas, opsi kategori     |
| POST   | `/predict`       | prediksi satu calon pembeli; pendapatan dalam USD atau Rupiah |
| POST   | `/predict/batch` | prediksi 1–1000 calon pembeli sekaligus (`items`)             |

```http
POST /predict   (service XGBoost)
{
  "model_name": "xgboost",
  "features": {
    "Age": 35, "Annual_Income_USD": 85000, "Daily_Commute_km": 30.0, "Number_of_Cars_Owned": 1,
    "Charging_Stations_Near_Home": 5, "Charging_Stations_Near_Work": 8, "Environmental_Concern_Level": 4,
    "Gender": "Female", "City_Type": "Urban", "Current_Car_Type": "Sedan",
    "Home_Charging_Possible": "Yes", "Subsidy_Available": "Yes", "Range_Anxiety_Level": "Low"
  }
}

200 OK
{"model_name": "xgboost", "prediction": 1, "prediction_label": "Yes",
 "probability": 0.46340665221214294, "threshold": 0.35256413965074984,
 "income": {"currency": "USD", "annual_income_usd": 85000, "monthly_idr": null, "percentile": null}}
```

`probability` = P(Will_Buy_EV = Yes), rentang 0–1, sudah terkalibrasi. `prediction = 1` jika
`probability >= threshold`. Profil yang sama di service CatBoost memberi 0.5630104352253551, sehingga ensemble di
frontend = 0.65 · 0.4634 + 0.35 · 0.5630 = 0.4983 (Yes, threshold 0.3519).

Pendapatan diisi **tepat satu**: `Annual_Income_USD` (USD per tahun, langsung ke model) atau `Monthly_Income_IDR`
(Rupiah, lihat bagian berikut). Keduanya diisi atau keduanya kosong → 422 `INVALID_FEATURES`.

Error selalu berbentuk `{"detail": {"code", "message", "errors"?}}`:

| Status | `code`              | Kapan                                                                  |
| ------ | ------------------- | ---------------------------------------------------------------------- |
| 400    | `INVALID_REQUEST`   | body bukan JSON / bentuk request salah                                 |
| 404    | `MODEL_NOT_FOUND`   | `model_name` bukan model service tersebut                              |
| 422    | `INVALID_FEATURES`  | fitur hilang, tipe salah, di luar rentang, kategori asing, field asing |
| 503    | `MODEL_UNAVAILABLE` | model gagal dimuat saat startup (`/health` = `degraded`)               |
| 500    | `PREDICTION_ERROR`  | inference gagal (detail hanya di log server)                           |

```json
{ "detail": { "code": "INVALID_FEATURES", "message": "Periksa kembali input yang diberikan.", "errors": [{ "field": "features", "message": "Value error, Isi salah satu: Annual_Income_USD atau Monthly_Income_IDR" }] } }
```

Batas input = rentang data training (ambil dari `GET /features`):

| Fitur                         | Rentang      |
| ----------------------------- | ------------ |
| `Age`                         | 25–69        |
| `Annual_Income_USD`           | 30000–188549 |
| `Monthly_Income_IDR`          | ≥ 1          |
| `Daily_Commute_km`            | 5–98.7       |
| `Number_of_Cars_Owned`        | 1–4          |
| `Charging_Stations_Near_Home` | 0–14         |
| `Charging_Stations_Near_Work` | 0–19         |

Pendapatan harus bilangan bulat. `Daily_Commute_km` dibulatkan ke 0,1 km. Kategori ditulis sebagai teks
(`"Yes"`/`"No"`, `"Low"`/`"Medium"`/`"High"`), bukan angka.

## Gaji Rupiah (simulasi)

Model dilatih dengan `Annual_Income_USD` populasi dataset (US$30.000–188.549, median US$85.000). Gaji Indonesia yang
dikonversi dengan kurs hampir semuanya jatuh di bawah batas itu (UMP DKI Jakarta ±US$4.000/tahun), sehingga ditolak
422. Karena itu `/predict` juga menerima `Monthly_Income_IDR` sebagai pengganti `Annual_Income_USD`, lalu
memetakannya berdasarkan posisi relatif (persentil), bukan kurs:

```http
POST /predict   (service XGBoost, profil sama dengan contoh di atas)
{"model_name": "xgboost", "features": {..., "Monthly_Income_IDR": 5400000}}

200 OK
{"model_name": "xgboost", "prediction": 1, "prediction_label": "Yes",
 "probability": 0.5944048166275024, "threshold": 0.35256413965074984,
 "income": {"currency": "IDR", "annual_income_usd": 117611, "monthly_idr": 5400000, "percentile": 86.51}}
```

`Monthly_Income_IDR` = gaji bersih per bulan (take-home pay), bilangan bulat ≥ 1. `income.annual_income_usd` = nilai
yang dipakai model sebagai `Annual_Income_USD`, selalu di dalam rentang training. Kedua service memetakan dengan cara
yang sama, jadi ensemble di frontend memakai pendapatan yang sama. Sumber data: BPS, Keadaan Pekerja di Indonesia
Agustus 2025 (Tabel 4.16 dan rata-rata upah buruh/karyawan/pegawai).

Cara hitung:

1. Persentil gaji di antara 56,8 juta buruh/karyawan/pegawai Indonesia (Sakernas Agustus 2025). Di bawah Rp 2 juta:
   interpolasi linear antar 8 kelompok upah BPS (Tabel 4.16). Di atas Rp 2 juta (70,7% karyawan, tidak dirinci BPS):
   distribusi log-normal yang dikalibrasi ke dua angka resmi, yaitu 29,26% karyawan bergaji di bawah Rp 2 juta dan
   rata-rata Rp 3.331.012 (median hasil kalibrasi ±Rp 2,78 juta).
2. `income.annual_income_usd` = nilai `Annual_Income_USD` pada persentil yang sama di data train (tabel frekuensi di
   `ensemble.json`).

| Gaji bersih/bulan        | Persentil | `annual_income_usd` |
| ------------------------ | --------- | ------------------- |
| Rp 2.000.000             | 29,3      | 71.164              |
| Rp 3.331.012 (rata-rata) | 61,8      | 92.580              |
| Rp 5.400.000             | 86,5      | 117.611             |
| Rp 10.000.000            | 98,3      | 146.423             |
| Rp 20.000.000            | 99,9      | 171.327             |

Batasan (UI memberi label "simulasi"):

- Asumsinya, posisi ekonomi relatif menentukan minat beli EV dengan cara yang sama di kedua populasi. Ini belum
  tervalidasi karena tidak ada data pembeli EV Indonesia.
- Populasi pembanding = buruh/karyawan/pegawai. Wiraswasta dan pemilik usaha tidak tercakup.
- Distribusi nasional: gaji setara UMP DKI Jakarta sudah persentil 86 secara nasional. Pemetaan per provinsi butuh
  data BPS per provinsi.
- Ekor atas log-normal tipis: gaji di atas ±Rp 15 juta semuanya masuk 0,25% teratas.
- Gaji ≤ ±Rp 878 ribu semuanya dipetakan ke US$30.000, karena 9,2% baris training ada tepat di nilai itu.

## Model yang di-serve

Holdout 20% stratified (133,733 baris, tidak dipakai untuk training/tuning). Skor dihitung di CPU dari data mentah
dan artefak model, jadi sama persis dengan prediksi API.

| Model    | ROC-AUC (CI95 bootstrap) | PR-AUC | F1     | Precision | Recall | Brier  | Threshold |
| -------- | ------------------------ | ------ | ------ | --------- | ------ | ------ | --------- |
| XGBoost  | 0.9430 [0.9417, 0.9443]  | 0.7643 | 0.7189 | 0.6530    | 0.7996 | 0.0704 | 0.3526    |
| CatBoost | 0.9429 [0.9416, 0.9441]  | 0.7638 | 0.7187 | 0.6548    | 0.7964 | 0.0705 | 0.3551    |
| Ensemble | 0.9432 [0.9419, 0.9445]  | 0.7652 | 0.7191 | 0.6526    | 0.8007 | 0.0703 | 0.3519    |

Seed dipilih per algoritma dari 3 seed yang dilatih (42, 43, 44) berdasarkan ROC-AUC holdout:

| Seed | XGBoost  | CatBoost |
| ---- | -------- | -------- |
| 42   | 0.942980 | 0.942796 |
| 43   | 0.942982 | 0.942874 |
| 44   | 0.942943 | 0.942798 |

Karena holdout ikut dipakai memilih seed, skor di atas sedikit optimistis, tetapi selisih antar-seed (< 0.0001) jauh
lebih kecil dari lebar CI.

Ensemble lebih baik dari kedua model tunggal secara konsisten (ΔAUC +0.0002, CI95 paired bootstrap [0.00014,
0.00028]), tetapi selisihnya kecil karena prediksi XGBoost dan CatBoost berkorelasi 0.996. Kalibrasi sangat baik:
ECE 0.0012, rata-rata probabilitas 0.1754 vs prevalensi aktual 0.1746.

## Mengganti model

Salin output notebook baru ke `api/api-xgboost/model/` (`ensemble.json`, `xgb.ubj`) dan `api/api-catboost/model/`
(`ensemble.json`, `cat.cbm`), lalu jalankan test kedua service. Bila `weight_xgb` atau threshold ensemble berubah,
perbarui `ENSEMBLE_WEIGHT_XGB` dan `ENSEMBLE_THRESHOLD` di `frontend/src/services/api.js`.
