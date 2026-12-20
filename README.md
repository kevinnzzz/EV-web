# EV-web

Saya membuat proyek ini untuk melihat faktor yang berhubungan dengan minat membeli
mobil listrik dan mencoba memprediksi minat tersebut dari data calon pembeli.
Di dalamnya ada website untuk melihat ringkasan data dan mencoba prediksi, serta
API yang menjalankan model machine learning.

## Isi proyek

```text
data/raw/                 Data pembelian kendaraan listrik
notebook/main.ipynb       Analisis data dan proses training model
model/                    Model, metadata, dan hasil evaluasi
frontend/                 Website React untuk dashboard dan prediksi
api/api-catboost/         API mandiri yang menggunakan model CatBoost
api/api-xgboost/          API mandiri yang menggunakan model XGBoost
tests/                    Pengujian API utama
```

Folder `api/api-catboost` dan `api/api-xgboost` berisi service terpisah. Masing-masing
punya dependensi dan artefak model sendiri. Frontend dapat diarahkan ke API yang
sedang dijalankan atau ke URL API hasil deployment.

## Menjalankan website

Pastikan Node.js dan npm sudah terpasang. Dari folder proyek:

```powershell
cd frontend
npm ci
$env:VITE_XGBOOST_API_BASE_URL = "http://127.0.0.1:8000"
$env:VITE_CATBOOST_API_BASE_URL = "http://127.0.0.1:8001"
npm run dev
```

Buka alamat yang ditampilkan Vite, biasanya `http://localhost:5173`.
Saat development, frontend memanggil API Railway secara langsung secara default;
atur variabel di atas untuk memakai service lokal atau URL lain. Build production
Vercel menggunakan proxy same-origin yang diatur di `frontend/vercel.json`.
Pilihan **Ensemble** memanggil kedua API secara bersamaan lalu menggabungkan
probabilitas dengan bobot hasil training (65% XGBoost, 35% CatBoost) dan threshold
ensemble holdout, jadi kedua service harus aktif.

Pendapatan di form bisa diisi dalam **USD** (pendapatan tahunan, langsung dipakai
model) atau **Rupiah** (gaji bersih per bulan). Gaji Rupiah dipetakan di backend ke
skala `Annual_Income_USD` dataset berdasarkan persentil upah karyawan Indonesia
(BPS Agustus 2025), bukan kurs. Hasilnya diberi label simulasi; cara hitung dan
batasannya ada di [BACKEND.md](BACKEND.md#gaji-rupiah-simulasi).
Untuk hosting selain Vercel yang memanggil Railway langsung, atur CORS API agar
mengizinkan origin frontend.

## Menjalankan API XGBoost

Buka terminal baru dari folder proyek, lalu jalankan:

```powershell
cd api\api-xgboost
uv sync --locked
$env:ALLOWED_ORIGINS = "http://localhost:5173"
uv run uvicorn app.main:app --host 0.0.0.0 --port 8000
```

API akan memuat model dari folder `api/api-xgboost/model`. Untuk mengecek status,
buka `http://127.0.0.1:8000/health`. Dokumentasi endpoint tersedia di
`http://127.0.0.1:8000/docs`.

Saat menggunakan service lokal, pilih **XGBoost** pada dashboard prediksi.

## Menjalankan API CatBoost

CatBoost juga dapat dijalankan terpisah. Buka terminal lain dari folder proyek:

```powershell
cd api\api-catboost
uv sync --locked
$env:ALLOWED_ORIGINS = "http://localhost:5173"
uv run uvicorn app.main:app --host 0.0.0.0 --port 8001
```

Saat menggunakan service lokal, atur `VITE_CATBOOST_API_BASE_URL` ke alamat
service CatBoost sebelum menjalankan frontend. Ganti port API bila 8000 atau
8001 sedang digunakan. Kedua service perlu dijalankan satu per satu; menjalankan
salah satunya tidak otomatis menjalankan yang lain.

## Menjalankan test

Tiap service punya test kontrak sendiri (termasuk input gaji Rupiah). Dari folder
service masing-masing:

```powershell
cd api\api-xgboost
uv run --with pytest --with httpx python -m pytest tests
```

Ulangi di `api\api-catboost`. Test API utama berada di folder `tests/` dan
menggunakan dependensi proyek Python di root:

```powershell
$env:PYTHONPATH = "frontend\src"
uv sync
uv run pytest
Remove-Item Env:PYTHONPATH
```

Untuk kontrak endpoint kedua service, lihat [BACKEND.md](BACKEND.md).
