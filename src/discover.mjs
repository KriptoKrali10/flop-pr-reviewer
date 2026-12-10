
const URL_KEYS = [
  'endpoint',
  'minerEndpoint',
  'miner_endpoint',
  'sessionEndpoint',
  'session_endpoint',
  'url'
];

const RAW_PER_FLOP = 10n ** 18n;

export function endpointOf(row) {
  const seen = [
    row,
    row?.venue,
    row?.annotations,
    row?.meta,
    row?.miner_info,
    row?.minerInfo
  ];

  for (const obj of seen) {
    if (!obj || typeof obj !== 'object') continue;

    for (const k of URL_KEYS) {
      const v = obj[k];

      if (
        typeof v === 'string' &&
        /^https:\/\/[^\s]+$/.test(v)
      ) {
        return v.replace(/\/$/, '');
      }
    }
  }

  return undefined;
}

export function candidatesFromRows(
  rows,
  { exclude = [], model, modelHash, maxEscrow } = {}
) {
  const byMiner = new Map();

  for (const row of rows) {
    const miner = row?.offer?.miner;
    const endpoint = endpointOf(row);

    if (
      typeof miner !== 'string' ||
      !endpoint ||
      exclude.includes(miner) ||
      row.routable === false
    ) continue;

    if (
      model &&
      row.model_slug &&
      row.model_slug.toLowerCase() !== model.toLowerCase()
    ) continue;

    if (
      modelHash &&
      String(row.offer.modelHash).toLowerCase() !==
      modelHash.toLowerCase()
    ) continue;

    let minEscrow;

    try {
      minEscrow = BigInt(row.offer.minEscrow);
    } catch {
      continue;
    }

    if (
      maxEscrow !== undefined &&
      minEscrow > maxEscrow
    ) continue;

    const prev = byMiner.get(miner);

    if (!prev || minEscrow < prev.minEscrow) {
      byMiner.set(miner, {
        miner,
        endpoint,
        modelHash: row.offer.modelHash,
        minEscrow
      });
    }
  }

  return [...byMiner.values()].sort((a, b) =>
    a.minEscrow < b.minEscrow
      ? -1
      : a.minEscrow > b.minEscrow
        ? 1
        : 0
  );
}

export async function fetchOfferRows(
  indexerUrl,
  { modelHash, minExpiry, pages = 1 } = {}
) {
  const rows = [];

  for (let page = 0; page < pages; page++) {
    const params = new URLSearchParams({
      limit: '100',
      offset: String(page * 100)
    });

    if (modelHash) {
      params.set('model', modelHash);
    }

    if (minExpiry) {
      params.set('minExpiry', String(minExpiry));
    }

    const res = await fetch(
      `${indexerUrl.replace(/\/$/, '')}/api/session-offers?${params}`,
      { signal: AbortSignal.timeout(15000) }
    );

    if (!res.ok) {
      throw new Error(
        `offer feed ${indexerUrl} HTTP ${res.status}`
      );
    }

    const body = await res.json();

    if (!Array.isArray(body?.data)) {
      throw new Error(
        `offer feed ${indexerUrl} has no data array`
      );
    }

    rows.push(...body.data);

    if (body.data.length < 100) break;
  }

  return rows;
}

// Model hashes verified on FLOP Testnet:
// 10 December 2026.
// Bypass the currently empty gateway catalog.

export async function modelHashOf(gatewayUrl, model) {
  const models = {
    'qwen/qwen3-14b':
      '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce',

    'qwen/qwen3-8b':
      '0x2dc476dabd39fb86d216e04f3c50313a22fa9e5bfa65f8e236557c30ddfaba55',

    'qwen/qwen3-4b':
      '0xf2a08aee12ffc0695999ece482a09fc85dd3d6abed479ea7445533f42cc4da21',

    'qwen/qwen3-1.7b':
      '0x263622e42364eb7f21c7442027822c67cb37bb424232eff0803a0e9394e7d087',

    'qwen/qwen3-32b-fp8':
      '0x68ea6d37ba07a5725bd9ec63053ea7b3cca2a224282b816b66fd43e73696bd8e'
  };

  const hash = models[model.toLowerCase()];

  if (!hash) {
    throw new Error(`Unknown model: ${model}`);
  }

  console.log(`[model] ${model}: ${hash}`);

  return hash;
}

export async function pickMiner(pickUrl, model, flop) {
  const url = `${pickUrl}?${new URLSearchParams({
    model,
    flop: String(flop)
  })}`;

  const res = await fetch(url, {
    signal: AbortSignal.timeout(15000)
  });

  const body = await res.json().catch(() => ({}));

  if (
    !res.ok ||
    typeof body.miner !== 'string' ||
    typeof body.endpoint !== 'string' ||
    !/^https:\/\//.test(body.endpoint)
  ) {
    throw new Error(
      `pick ${res.status}: ${
        body.message || body.note || 'no miner offered'
      }`
    );
  }

  return {
    miner: body.miner,
    endpoint: body.endpoint.replace(/\/$/, ''),
    maxFlop: Number(body.max_flop),
    openFeeFlop:
      body.network_open_fee_flop_now === undefined
        ? undefined
        : Number(body.network_open_fee_flop_now)
  };
}

export const flopFloatToRaw = (f) =>
  (BigInt(Math.round(Number(f) * 1e6)) *
    RAW_PER_FLOP) / 1000000n;
