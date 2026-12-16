import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_FEED_OUTPUT_PATH = path.join(APP_ROOT, 'fx-feed', 'fx-latest.json');
export const DEFAULT_GLOBAL_FEED_OUTPUT_PATH = path.join(APP_ROOT, 'fx-feed', 'fx-global.json');
export const UNIPASS_API012_ENDPOINT =
  'https://unipass.customs.go.kr:38010/ext/rest/trifFxrtInfoQry/retrieveTrifFxrtInfo';
export const DATAGO_FX_ENDPOINT =
  'https://apis.data.go.kr/1220000/retrieveTrifFxrtInfo/getRetrieveTrifFxrtInfo';
export const FX_DEVIATION_TOLERANCE = 0.3;
export const CUSTOMS_FETCH_TIMEOUT_MS = 15_000;

export const FOREIGN_CURRENCIES = [
  'USD',
  'JPY',
  'EUR',
  'CNY',
  'GBP',
  'THB',
  'TWD',
  'VND',
];

export const GLOBAL_FOREIGN_CURRENCIES = [...FOREIGN_CURRENCIES, 'AUD'];

export const BASELINE_OFFICIAL_RATES = Object.freeze({
  KRW: 1,
  USD: 1329.32,
  JPY: 8.2917,
  EUR: 1444.72,
  CNY: 199.57,
  GBP: 1732.03,
  THB: 39.19,
  TWD: 40.35,
  VND: 0.05,
});

export const BASELINE_GLOBAL_RATES = Object.freeze({
  ...BASELINE_OFFICIAL_RATES,
  AUD: 885.5,
});

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const MS_PER_DAY = 86_400_000;

function decodeXmlText(raw) {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

function extractTagText(block, tagNames) {
  for (const tag of tagNames) {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
    const match = re.exec(block);
    if (match) {
      return decodeXmlText(match[1] ?? '');
    }
  }
  return '';
}

function isValidIsoDate(isoDate) {
  if (typeof isoDate !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const check = new Date(Date.UTC(y, mo - 1, d));
  return (
    check.getUTCFullYear() === y &&
    check.getUTCMonth() === mo - 1 &&
    check.getUTCDate() === d
  );
}

function yyyymmddToIso(compact) {
  const clean = String(compact ?? '').trim();
  if (!/^\d{8}$/.test(clean)) return null;
  const iso = `${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}`;
  return isValidIsoDate(iso) ? iso : null;
}

function addDaysIso(isoDate, deltaDays) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d) + deltaDays * MS_PER_DAY);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function formatPeriodLabel(periodStart, periodEnd) {
  const [sy, sm, sd] = periodStart.split('-').map(Number);
  const [ey, em, ed] = periodEnd.split('-').map(Number);
  if (sy === ey) {
    return `${sy}.${sm}.${sd}~${em}.${ed}`;
  }
  return `${sy}.${sm}.${sd}~${ey}.${em}.${ed}`;
}

function formatKstIsoTimestamp(nowMs = Date.now()) {
  const kst = new Date(nowMs + KST_OFFSET_MS);
  const y = kst.getUTCFullYear();
  const m = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(kst.getUTCDate()).padStart(2, '0');
  const hh = String(kst.getUTCHours()).padStart(2, '0');
  const mm = String(kst.getUTCMinutes()).padStart(2, '0');
  const ss = String(kst.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}+09:00`;
}

function formatKstCompactDate(utcMs) {
  const dt = new Date(utcMs);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

/**
 * Returns candidate `YYYYMMDD` query dates in KST:
 * on Friday/Saturday cron runs, queries upcoming Sunday first (next week's newly announced rate)
 * and falls back to today KST if not yet published.
 */
export function resolveDefaultQueryDates(nowMs = Date.now()) {
  const kst = new Date(nowMs + KST_OFFSET_MS);
  const todayUtcMs = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate());
  const dow = new Date(todayUtcMs).getUTCDay(); // 0=Sun..6=Sat
  const todayStr = formatKstCompactDate(todayUtcMs);

  if (dow === 5) {
    return [formatKstCompactDate(todayUtcMs + 2 * MS_PER_DAY), todayStr];
  }
  if (dow === 6) {
    return [formatKstCompactDate(todayUtcMs + 1 * MS_PER_DAY), todayStr];
  }
  return [todayStr];
}

function extractXmlRecordBlocks(xmlText) {
  const cleaned = xmlText.replace(/<!--[\s\S]*?-->/g, ' ');
  for (const tag of ['trifFxrtInfoQryRsltVo', 'tishTrifFxrt', 'item']) {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
    const blocks = [];
    let match;
    while ((match = re.exec(cleaned)) !== null) {
      blocks.push(match[1] ?? '');
    }
    if (blocks.length > 0) {
      return blocks;
    }
  }
  return [];
}

/**
 * Parses UNI-PASS API012 XML and validates all 9 currencies (`fx-latest.json`) against ±30% Fail-Safe bounds.
 */
export function parseAndBuildFxFeedFromXml(
  xmlText,
  options = {},
) {
  return parseAndBuildParameterizedFxFeed(xmlText, options, {
    foreignCurrencies: FOREIGN_CURRENCIES,
    baselineRates: BASELINE_OFFICIAL_RATES,
  });
}

/**
 * Parses UNI-PASS API012 XML and validates all 10 currencies (including `AUD` for `fx-global.json`)
 * against ±30% Fail-Safe bounds.
 */
export function parseAndBuildGlobalFxFeedFromXml(
  xmlText,
  options = {},
) {
  return parseAndBuildParameterizedFxFeed(xmlText, options, {
    foreignCurrencies: GLOBAL_FOREIGN_CURRENCIES,
    baselineRates: BASELINE_GLOBAL_RATES,
  });
}

function parseAndBuildParameterizedFxFeed(
  xmlText,
  options,
  { foreignCurrencies, baselineRates },
) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) {
    throw new Error('Empty UNI-PASS XML payload');
  }

  const ntceInfo = extractTagText(xmlText, ['ntceInfo', 'errMsg', 'resultMsg']);
  const blocks = extractXmlRecordBlocks(xmlText);
  if (blocks.length === 0) {
    const noticeSuffix = ntceInfo ? ` (notice: ${ntceInfo})` : '';
    throw new Error(`No FX records found in UNI-PASS XML${noticeSuffix}`);
  }

  const referenceRates = {
    ...baselineRates,
    ...(options.referenceRates ?? {}),
  };

  const extracted = {};
  let detectedBeginIso = null;
  let detectedEndIso = null;

  for (const block of blocks) {
    const imexTp = extractTagText(block, ['imexTp']);
    if (imexTp && imexTp !== '2') {
      // Skip export rates (`1`); customs duty taxation uses import rate (`2`).
      continue;
    }

    const code = extractTagText(block, ['currSgn', 'currCd', 'curUnit']).toUpperCase();
    if (!foreignCurrencies.includes(code)) {
      continue;
    }

    const rawFxrtText = extractTagText(block, ['fxrt', 'krwRt']).replace(/,/g, '');
    const rawFxrt = Number(rawFxrtText);
    if (!Number.isFinite(rawFxrt) || rawFxrt <= 0) {
      throw new Error(`Invalid numeric <fxrt> for ${code}: '${rawFxrtText}'`);
    }

    const unitName = extractTagText(block, ['mtryUtNm']);
    const ref = Number(referenceRates[code]);
    let normalized = rawFxrt;

    if (code === 'JPY' || code === 'VND') {
      const explicit100 = unitName.includes('100');
      const matches100Scale =
        Number.isFinite(ref) &&
        ref > 0 &&
        rawFxrt >= ref * 70 &&
        rawFxrt <= ref * 130;
      if (explicit100 || matches100Scale) {
        normalized = rawFxrt / 100;
      }
    }

    extracted[code] = Number(normalized.toFixed(6));

    if (!detectedBeginIso) {
      const bgn = yyyymmddToIso(extractTagText(block, ['aplyBgnDt']));
      if (bgn) detectedBeginIso = bgn;
    }
    if (!detectedEndIso) {
      const end = yyyymmddToIso(extractTagText(block, ['aplyEndDt']));
      if (end) detectedEndIso = end;
    }
  }

  const rates = { KRW: 1 };
  for (const code of foreignCurrencies) {
    const val = extracted[code];
    if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
      throw new Error(`Missing or non-positive currency rate in XML: ${code}`);
    }
    const ref = Number(referenceRates[code]);
    if (!Number.isFinite(ref) || ref <= 0) {
      throw new Error(`Missing reference rate for ${code}`);
    }
    const minAllowed = ref * (1 - FX_DEVIATION_TOLERANCE);
    const maxAllowed = ref * (1 + FX_DEVIATION_TOLERANCE);
    const eps = ref * 1e-9;
    if (val < minAllowed - eps || val > maxAllowed + eps) {
      throw new Error(
        `Fail-Safe ±30% rejected ${code}=${val} (ref=${ref}, allowed=[${minAllowed.toFixed(4)}, ${maxAllowed.toFixed(4)}])`,
      );
    }
    rates[code] = val;
  }

  let periodStart = detectedBeginIso;
  if (!periodStart && options.queryDateCompact) {
    const qIso = yyyymmddToIso(options.queryDateCompact);
    if (qIso) {
      const [y, m, d] = qIso.split('-').map(Number);
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      periodStart = addDaysIso(qIso, -dow);
    }
  }
  if (!periodStart) {
    throw new Error('Could not determine <aplyBgnDt> or periodStart from UNI-PASS response');
  }

  const periodEnd =
    detectedEndIso && detectedEndIso >= periodStart
      ? detectedEndIso
      : addDaysIso(periodStart, 6);

  const nowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

  return {
    schemaVersion: 1,
    source: 'Korea Customs Service UNI-PASS API012',
    periodStart,
    periodEnd,
    periodLabel: formatPeriodLabel(periodStart, periodEnd),
    fetchedAt: formatKstIsoTimestamp(nowMs),
    rates,
  };
}

function readExistingFeedSafe(filePath, foreignCurrencies = FOREIGN_CURRENCIES) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.rates) return null;
    for (const code of ['KRW', ...foreignCurrencies]) {
      const v = raw.rates[code];
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
        return null;
      }
    }
    return raw;
  } catch {
    return null;
  }
}

async function fetchXmlFromUrl(urlStr, queryDateCompact, fetchImpl, timeoutMs, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(urlStr, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`${label} HTTP ${res.status} for qryYymmDd=${queryDateCompact}`);
    }
    return await res.text();
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`${label} fetch timed out (${timeoutMs}ms) for qryYymmDd=${queryDateCompact}`);
    }
    // Re-throw without exposing query parameters or API key.
    throw new Error(
      `${label} fetch error for qryYymmDd=${queryDateCompact}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

function buildProviderRequests(apiKey, queryDateCompact) {
  const unipassUrl = new URL(UNIPASS_API012_ENDPOINT);
  unipassUrl.searchParams.set('crkyCn', apiKey);
  unipassUrl.searchParams.set('qryYymmDd', queryDateCompact);
  unipassUrl.searchParams.set('imexTp', '2');

  const isAlreadyPctEncoded = /%[0-9A-Fa-f]{2}/.test(apiKey);
  const encodedServiceKey = isAlreadyPctEncoded ? apiKey : encodeURIComponent(apiKey);
  const datagoUrl = `${DATAGO_FX_ENDPOINT}?serviceKey=${encodedServiceKey}&aplyBgnDt=${encodeURIComponent(queryDateCompact)}&weekFxrtTpcd=2`;

  return [
    { label: 'UNI-PASS', url: unipassUrl.toString() },
    { label: 'DATA.GO.KR', url: datagoUrl },
  ];
}

async function fetchAndParseAcrossProviders({
  apiKey,
  queryDateCompact,
  fetchImpl,
  timeoutMs,
  referenceRates,
  nowMs,
  parserFn = parseAndBuildFxFeedFromXml,
}) {
  const requests = buildProviderRequests(apiKey, queryDateCompact);
  let lastErr = null;
  for (const req of requests) {
    try {
      const xmlText = await fetchXmlFromUrl(
        req.url,
        queryDateCompact,
        fetchImpl,
        timeoutMs,
        req.label,
      );
      return parserFn(xmlText, {
        referenceRates,
        queryDateCompact,
        nowMs,
      });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error(`All providers failed for qryYymmDd=${queryDateCompact}`);
}

function writeJsonAtomic(outputPath, payload) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tempPath = `${outputPath}.tmp-${process.pid}`;
  fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tempPath, outputPath);
}

/**
 * Collects weekly customs FX from UNI-PASS API012 (or `--xml-file` fixture),
 * validates 9 currencies & ±30% Fail-Safe bounds, and updates `fx-latest.json` atomically.
 * On any failure, preserves the existing `fx-latest.json` untouched.
 */
export async function runFetchCustomsFx(options = {}) {
  return runFetchParameterizedFx(options, {
    defaultOutputPath: DEFAULT_FEED_OUTPUT_PATH,
    foreignCurrencies: FOREIGN_CURRENCIES,
    baselineRates: BASELINE_OFFICIAL_RATES,
    parserFn: parseAndBuildFxFeedFromXml,
  });
}

/**
 * Collects weekly customs FX from UNI-PASS API012 (or `--xml-file` fixture),
 * validates 10 currencies (including `AUD`) & ±30% Fail-Safe bounds, and updates `fx-global.json` atomically.
 * On any failure, preserves the existing `fx-global.json` untouched.
 */
export async function runFetchGlobalCustomsFx(options = {}) {
  return runFetchParameterizedFx(options, {
    defaultOutputPath: DEFAULT_GLOBAL_FEED_OUTPUT_PATH,
    foreignCurrencies: GLOBAL_FOREIGN_CURRENCIES,
    baselineRates: BASELINE_GLOBAL_RATES,
    parserFn: parseAndBuildGlobalFxFeedFromXml,
  });
}

async function runFetchParameterizedFx(
  options,
  { defaultOutputPath, foreignCurrencies, baselineRates, parserFn },
) {
  const outputPath = options.outputPath ?? defaultOutputPath;
  const existingFeed = readExistingFeedSafe(outputPath, foreignCurrencies);
  const referenceRates = existingFeed?.rates ?? baselineRates;
  const nowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

  let parsedFeed = null;

  if (options.xmlText !== undefined) {
    parsedFeed = parserFn(options.xmlText, {
      referenceRates,
      queryDateCompact: options.queryDateCompact,
      nowMs,
    });
  } else {
    const apiKey = (options.apiKey ?? process.env.UNIPASS_API_KEY ?? '').trim();
    if (!apiKey) {
      throw new Error('UNIPASS_API_KEY environment variable is required');
    }
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new Error('fetch API is unavailable in this Node runtime');
    }
    const timeoutMs = options.timeoutMs ?? CUSTOMS_FETCH_TIMEOUT_MS;
    const candidateDates = options.queryDateCompact
      ? [options.queryDateCompact]
      : resolveDefaultQueryDates(nowMs);

    let lastErr = null;
    for (const qDate of candidateDates) {
      try {
        parsedFeed = await fetchAndParseAcrossProviders({
          apiKey,
          queryDateCompact: qDate,
          fetchImpl,
          timeoutMs,
          referenceRates,
          nowMs,
          parserFn,
        });
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!parsedFeed) {
      throw lastErr ?? new Error('Failed to retrieve valid UNI-PASS FX data');
    }
  }

  if (
    existingFeed &&
    typeof existingFeed.periodStart === 'string' &&
    isValidIsoDate(existingFeed.periodStart) &&
    parsedFeed.periodStart < existingFeed.periodStart
  ) {
    return {
      updated: false,
      reason: 'existing_feed_is_newer',
      feed: existingFeed,
      outputPath,
    };
  }

  if (!options.dryRun) {
    writeJsonAtomic(outputPath, parsedFeed);
  }

  return {
    updated: true,
    reason: 'updated',
    feed: parsedFeed,
    outputPath,
  };
}

function parseCliArgs(argv) {
  const args = {
    outputPath: DEFAULT_FEED_OUTPUT_PATH,
    globalOutputPath: DEFAULT_GLOBAL_FEED_OUTPUT_PATH,
    withGlobal: false,
    xmlFile: '',
    queryDateCompact: '',
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--out' && argv[i + 1]) {
      args.outputPath = path.resolve(argv[++i]);
    } else if (token === '--global-out' && argv[i + 1]) {
      args.globalOutputPath = path.resolve(argv[++i]);
      args.withGlobal = true;
    } else if (token === '--with-global') {
      args.withGlobal = true;
    } else if (token === '--xml-file' && argv[i + 1]) {
      args.xmlFile = path.resolve(argv[++i]);
    } else if (token === '--date' && argv[i + 1]) {
      args.queryDateCompact = argv[++i].trim();
    } else if (token === '--dry-run') {
      args.dryRun = true;
    }
  }
  return args;
}

const isMainModule =
  typeof process.argv[1] === 'string' && path.resolve(process.argv[1]) === __filename;

if (isMainModule) {
  const cli = parseCliArgs(process.argv.slice(2));
  const xmlText = cli.xmlFile ? fs.readFileSync(cli.xmlFile, 'utf8') : undefined;
  runFetchCustomsFx({
    outputPath: cli.outputPath,
    xmlText,
    queryDateCompact: cli.queryDateCompact || undefined,
    dryRun: cli.dryRun,
  })
    .then(async (res) => {
      console.log(
        `[fetch-customs-fx] ${res.reason}: ${res.feed.periodLabel} (${res.feed.periodStart} ~ ${res.feed.periodEnd}) -> ${res.outputPath}`,
      );
      if (cli.withGlobal) {
        const globalRes = await runFetchGlobalCustomsFx({
          outputPath: cli.globalOutputPath,
          xmlText,
          queryDateCompact: cli.queryDateCompact || undefined,
          dryRun: cli.dryRun,
        });
        console.log(
          `[fetch-customs-fx:global] ${globalRes.reason}: ${globalRes.feed.periodLabel} (${globalRes.feed.periodStart} ~ ${globalRes.feed.periodEnd}) -> ${globalRes.outputPath}`,
        );
      }
    })
    .catch((err) => {
      console.error(
        `[fetch-customs-fx] FAIL-SAFE preserved existing feed: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exitCode = 1;
    });
}
