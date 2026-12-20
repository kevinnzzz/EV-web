const DEFAULT_MODEL_NAME = 'xgboost';
// Dari model/ensemble.json: weight_xgb dan holdout.Ensemble.Threshold. Perbarui bila model dilatih ulang.
const ENSEMBLE_WEIGHT_XGB = 0.65;
const ENSEMBLE_THRESHOLD = 0.3519219601248307;
const MODEL_API_BASE_URLS = import.meta.env.PROD
  ? {
    xgboost: '/api/xgboost',
    catboost: '/api/catboost',
  }
  : {
    xgboost: (import.meta.env.VITE_XGBOOST_API_BASE_URL
      || 'https://xgboost-evmodel-production.up.railway.app').replace(/\/+$/, ''),
    catboost: (import.meta.env.VITE_CATBOOST_API_BASE_URL
      || 'https://catboost-evmodel-production.up.railway.app').replace(/\/+$/, ''),
  };

export function getModelApiBaseUrl(modelName = DEFAULT_MODEL_NAME) {
  const baseUrl = MODEL_API_BASE_URLS[modelName];
  if (!baseUrl) {
    throw new Error(`Model '${modelName}' tidak memiliki URL API yang dikonfigurasi.`);
  }
  return baseUrl;
}

function getModelApiUrl(modelName, path) {
  return `${getModelApiBaseUrl(modelName)}${path}`;
}

async function readResponse(response) {
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return response.json();
  }
  return response.text();
}

function getApiErrorMessage(detail, fallback) {
  if (typeof detail === 'string') return detail;
  if (!detail || typeof detail !== 'object') return fallback;

  const message = detail.message || fallback;
  const errors = Array.isArray(detail) ? detail : detail.errors;
  const fieldErrors = Array.isArray(errors)
    ? errors
      .map((error) => {
        const field = error.field || error.loc?.slice(1).join('.') || 'Input';
        return `${field}: ${error.message || error.msg || 'nilai tidak valid'}`;
      })
      .join('\n')
    : '';
  return fieldErrors ? `${message}\n${fieldErrors}` : message;
}

function hasMissingAnnualIncome(detail) {
  const errors = Array.isArray(detail) ? detail : detail?.errors;
  return Array.isArray(errors) && errors.some((error) => {
    const field = [error.field, ...(Array.isArray(error.loc) ? error.loc : [])].join('.');
    const message = error.message || error.msg || '';
    return field.includes('Annual_Income_USD') && /required|missing/i.test(message);
  });
}

function normalCdf(value) {
  const absoluteValue = Math.abs(value);
  const t = 1 / (1 + 0.2316419 * absoluteValue);
  const density = 0.3989423 * Math.exp(-0.5 * absoluteValue ** 2);
  const tail = density * t * (
    0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))
  );
  return value >= 0 ? 1 - tail : tail;
}

async function mapIdrIncomeToAnnualUsd(monthlyIncomeIdr) {
  if (!Number.isFinite(monthlyIncomeIdr) || monthlyIncomeIdr < 1) {
    throw new Error('Gaji bersih per bulan harus minimal Rp 1.');
  }

  // Mirror the repository's BPS percentile mapping for deployed APIs that still require USD income.
  const { default: metadata } = await import('../../../model/ensemble.json');
  const edges = [0, 200_000, 400_000, 600_000, 800_000, 1_000_000, 1_500_000, 2_000_000];
  const counts = [311_606, 1_162_983, 1_624_560, 1_552_491, 1_460_468, 4_811_328, 5_687_963, 40_166_024];
  const totalCount = counts.reduce((total, count) => total + count, 0);
  let percentile;

  if (monthlyIncomeIdr < edges[edges.length - 1]) {
    let cumulativeCount = 0;
    let index = 0;
    while (monthlyIncomeIdr >= edges[index + 1]) {
      cumulativeCount += counts[index];
      index += 1;
    }
    const fraction = (monthlyIncomeIdr - edges[index]) / (edges[index + 1] - edges[index]);
    percentile = (cumulativeCount + fraction * counts[index]) / totalCount;
  } else {
    const percentileAtTop = counts.slice(0, -1).reduce((total, count) => total + count, 0) / totalCount;
    const zAtTop = -0.5458908058258323;
    const logTop = Math.log(edges[edges.length - 1]);
    const logMean = Math.log(3_331_012);
    const sigma = zAtTop + Math.sqrt(zAtTop ** 2 - 2 * (logTop - logMean));
    const z = (Math.log(monthlyIncomeIdr) - (logTop - zAtTop * sigma)) / sigma;
    percentile = normalCdf(z);
    if (monthlyIncomeIdr === edges[edges.length - 1]) percentile = percentileAtTop;
  }

  const incomeFrequencies = Object.entries(metadata.freq.Annual_Income_USD)
    .map(([income, count]) => [Number(income), count])
    .sort(([firstIncome], [secondIncome]) => firstIncome - secondIncome);
  const totalIncomeCount = incomeFrequencies.reduce((total, [, count]) => total + count, 0);
  let cumulativeIncomeCount = 0;
  let annualIncomeUsd = incomeFrequencies[incomeFrequencies.length - 1][0];
  for (const [income, count] of incomeFrequencies) {
    cumulativeIncomeCount += count;
    if (cumulativeIncomeCount / totalIncomeCount >= percentile) {
      annualIncomeUsd = income;
      break;
    }
  }

  return {
    annualIncomeUsd,
    percentile: Math.round(percentile * 10_000) / 100,
  };
}

/**
 * Memeriksa apakah API dan model yang diminta siap menerima prediksi.
 */
export async function getHealth(modelName = DEFAULT_MODEL_NAME) {
  const modelNames = modelName === 'ensemble' ? ['xgboost', 'catboost'] : [modelName];
  const responses = await Promise.all(modelNames.map(async (name) => {
    const response = await fetch(getModelApiUrl(name, '/health'), {
      headers: { 'Accept': 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`Health check for ${name} failed with status ${response.status}`);
    }
    const health = await readResponse(response);
    if (health?.models?.[name] !== 'ready') {
      throw new Error(`Model ${name} is not ready`);
    }
    return [name, health];
  }));
  return modelNames.length === 1 ? responses[0][1] : Object.fromEntries(responses);
}

/**
 * Memeriksa status kesehatan server backend dan ketersediaan model.
 */
export async function getHealthDetail(modelName = DEFAULT_MODEL_NAME) {
  const response = await fetch(getModelApiUrl(modelName, '/health'), {
    headers: { 'Accept': 'application/json' },
  });
  if (!response.ok) {
    throw new Error(`Health check failed with status ${response.status}`);
  }
  return readResponse(response);
}

/**
 * Mendapatkan daftar model machine learning yang didukung dan status ketersediaannya.
 * Response: { models: [{name, display_name, available, holdout_metrics}], artifact: {...} }
 */
export async function getModels(modelName = DEFAULT_MODEL_NAME) {
  const response = await fetch(getModelApiUrl(modelName, '/models'), {
    headers: { 'Accept': 'application/json' },
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch models with status ${response.status}`);
  }
  return response.json();
}

/**
 * Mendapatkan skema fitur input untuk formulir prediksi dari backend.
 */
export async function getFeatures(modelName = DEFAULT_MODEL_NAME) {
  const response = await fetch(getModelApiUrl(modelName, '/features'), {
    headers: { 'Accept': 'application/json' },
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch features with status ${response.status}`);
  }
  return response.json();
}

/**
 * Mengirimkan fitur ke model untuk mendapatkan hasil prediksi.
 * @param {string} modelName - 'xgboost' | 'catboost' | 'ensemble'
 * @param {object} features  - 13 fitur sesuai kontrak API (Customer schema); pendapatan
 *                            diisi Annual_Income_USD atau Monthly_Income_IDR (salah satu)
 * @returns {{ model_name, prediction, prediction_label, probability, threshold, income, models? }}
 */
export async function postPredict(modelName, features) {
  const validModels = ['xgboost', 'catboost', 'ensemble'];
  if (!validModels.includes(modelName)) {
    throw new Error(`Model '${modelName}' tidak dikenal. Pilihan: ${validModels.join(', ')}.`);
  }

  if (modelName === 'ensemble') {
    const [xgboost, catboost] = await Promise.all([
      postPredict('xgboost', features),
      postPredict('catboost', features),
    ]);
    const probability = ENSEMBLE_WEIGHT_XGB * xgboost.probability
      + (1 - ENSEMBLE_WEIGHT_XGB) * catboost.probability;
    const threshold = ENSEMBLE_THRESHOLD;
    const prediction = Number(probability >= threshold);

    return {
      model_name: 'ensemble',
      prediction,
      prediction_label: prediction === 1 ? 'Yes' : 'No',
      probability,
      threshold,
      income: xgboost.income,
      models: [xgboost, catboost],
    };
  }

  const apiBaseUrl = getModelApiBaseUrl(modelName);
  let response;
  try {
    response = await fetch(`${apiBaseUrl}/predict`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      // API mengharapkan { model_name, features } bukan langsung fitur
      body: JSON.stringify({ model_name: modelName, features }),
    });
  } catch (error) {
    if (error instanceof TypeError) {
      throw new Error(
        `Tidak dapat menghubungi API ${modelName} di ${apiBaseUrl}. Periksa koneksi dan pastikan CORS FastAPI mengizinkan origin frontend.`,
      );
    }
    throw error;
  }

  const result = await readResponse(response);
  if (!response.ok) {
    if (features.Monthly_Income_IDR != null && hasMissingAnnualIncome(result?.detail)) {
      const monthlyIncomeIdr = Number(features.Monthly_Income_IDR);
      const mappedIncome = await mapIdrIncomeToAnnualUsd(monthlyIncomeIdr);
      const { Monthly_Income_IDR, ...legacyFeatures } = features;
      const legacyResult = await postPredict(modelName, {
        ...legacyFeatures,
        Annual_Income_USD: mappedIncome.annualIncomeUsd,
      });
      return {
        ...legacyResult,
        income: {
          currency: 'IDR',
          monthly_idr: monthlyIncomeIdr,
          annual_income_usd: mappedIncome.annualIncomeUsd,
          percentile: mappedIncome.percentile,
        },
      };
    }

    const err = new Error(getApiErrorMessage(result?.detail, 'Terjadi kesalahan saat memproses prediksi.'));
    err.status = response.status;
    throw err;
  }

  return result;
}

/**
 * Mengambil data evaluasi dashboard statis dari public/data/dashboard.json.
 * Memungkinkan dashboard tetap berfungsi saat backend prediksi belum aktif.
 */
export async function getDashboardData() {
  const response = await fetch('/data/dashboard.json', {
    headers: { 'Accept': 'application/json' },
  });
  if (!response.ok) {
    throw new Error('Gagal memuat data dashboard lokal.');
  }
  return response.json();
}

