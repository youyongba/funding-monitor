'use strict';

const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { httpAgent, httpsAgent } = require('../lib/httpAgents');
const { DEFAULT_SYMBOL, resolveSymbol } = require('../lib/symbols');

const HOUR = 3600000;
const UTC8_OFFSET_MS = 8 * HOUR;
const SAMPLE_INTERVAL = 90000;
const MAX_AGE = 180000;
const LEGACY_VENUES = ['Binance', 'Bybit', 'OKX'];
const VENUES = [...LEGACY_VENUES, 'Hyperliquid'];

function pad2(n) {
    return String(n).padStart(2, '0');
}

function formatUtc8DateTime(ts, withSeconds = true) {
    const n = Number(ts);
    if (!Number.isFinite(n)) return '--';
    const dt = new Date(n + UTC8_OFFSET_MS);
    const base = `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())} ${pad2(dt.getUTCHours())}:${pad2(dt.getUTCMinutes())}`;
    return withSeconds ? `${base}:${pad2(dt.getUTCSeconds())}` : base;
}

function formatWeightedRate(rate) {
    return typeof rate === 'number' && Number.isFinite(rate) ? (rate * 100).toFixed(8) : '--';
}

function formatWeightedPct(rate) {
    return typeof rate === 'number' && Number.isFinite(rate) ? `${(rate * 100).toFixed(6)}%` : '--';
}

function calcWeightedFundingAverages(history) {
    let posSum = 0;
    let posCount = 0;
    let negSum = 0;
    let negCount = 0;
    for (const bar of (history || [])) {
        const rate = bar?.close;
        if (typeof rate !== 'number' || !Number.isFinite(rate)) continue;
        if (rate > 0) {
            posSum += rate;
            posCount++;
        } else if (rate < 0) {
            negSum += rate;
            negCount++;
        }
    }
    return {
        positiveAvg: posCount > 0 ? posSum / posCount : null,
        positiveCount: posCount,
        negativeAvg: negCount > 0 ? negSum / negCount : null,
        negativeCount: negCount
    };
}

function buildWeighted1hSummary(weightedState) {
    const history1h = Array.isArray(weightedState?.history1h) ? weightedState.history1h : [];
    const averages = calcWeightedFundingAverages(history1h);
    const currentRate = weightedState?.current?.rate;
    const hasCurrent = typeof currentRate === 'number' && Number.isFinite(currentRate);
    const freshTag = weightedState?.fresh ? '' : ' [非实时]';
    const currentText = hasCurrent
        ? `${formatWeightedRate(currentRate)} (${formatWeightedPct(currentRate)})${freshTag}`
        : '--';
    const positiveText = averages.positiveAvg !== null
        ? `${formatWeightedRate(averages.positiveAvg)} (${averages.positiveCount}根)`
        : '暂无';
    const negativeText = averages.negativeAvg !== null
        ? `${formatWeightedRate(averages.negativeAvg)} (${averages.negativeCount}根)`
        : '暂无';
    const latestBar = history1h.length ? history1h[history1h.length - 1] : null;
    return {
        ...averages,
        totalBars: history1h.length,
        fresh: Boolean(weightedState?.fresh),
        currentRate: hasCurrent ? currentRate : null,
        currentText,
        positiveText,
        negativeText,
        latestBar
    };
}

function buildWeighted1hFeishuPayload(weightedState, nowTs = Date.now()) {
    const summary = buildWeighted1hSummary(weightedState);
    const lines = [
        [{ text: '⏰ 推送时间：', bold: true }, { text: `${formatUtc8DateTime(nowTs, true)} (东八区)` }],
        [{ text: '⚖️ 持仓加权费率(8h口径)：', bold: true }, { text: summary.currentText }],
        [{ text: '📈 正费率均值 (1H)：', bold: true }, { text: summary.positiveText }],
        [{ text: '📉 负费率均值 (1H)：', bold: true }, { text: summary.negativeText }],
    ];
    if (summary.latestBar) {
        lines.push([
            { text: '🕯️ 最新 1H 柱 close：', bold: true },
            { text: `${formatWeightedRate(summary.latestBar.close)} (${formatUtc8DateTime(summary.latestBar.time, false)} 东八区，采样 ${summary.latestBar.samples} 次)` }
        ]);
    }
    const venues = Array.isArray(weightedState?.venues) && weightedState.venues.length
        ? weightedState.venues.join(' / ')
        : VENUES.join(' / ');
    lines.push([
        { text: '📦 统计口径：', bold: true },
        { text: `已积累 ${summary.totalBars} 根 1H 柱（${venues}，百分比数值口径）` }
    ]);
    return {
        title: '📊 持仓加权资金费率均值（1H）',
        lines,
        summary
    };
}

function number(value, label, positive = false) {
    if (value == null || value === '' || typeof value === 'boolean') throw new Error(`${label}缺失`);
    const result = Number(value);
    if (!Number.isFinite(result) || (positive && result <= 0)) throw new Error(`${label}无效`);
    return result;
}

function row(exchange, fundingRate, interestUsd, intervalHours, asOf, now) {
    const rate = number(fundingRate, '费率');
    const openInterestUsd = number(interestUsd, '美元持仓金额', true);
    const fundingIntervalHours = number(intervalHours, '结算周期', true);
    const timestamp = number(asOf, '数据时间', true);
    if (timestamp > now + 60000 || now - timestamp > MAX_AGE) throw new Error('交易所数据已过期或时间异常');
    if (fundingIntervalHours > 24) throw new Error('不支持的结算周期');
    return { exchange, fundingRate: rate, fundingIntervalHours, openInterestUsd,
        rate8h: rate * 8 / fundingIntervalHours, asOf: timestamp };
}

async function getJson(url, body) {
    // Honor only the operator's environment; no proxy address is embedded in source or .env.
    const proxy = process.env.HTTPS_PROXY || process.env.https_proxy ||
        process.env.ALL_PROXY || process.env.all_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
    let agent = httpsAgent;
    if (proxy) {
        if (/^socks/i.test(proxy)) {
            const { SocksProxyAgent } = require('socks-proxy-agent');
            agent = new SocksProxyAgent(proxy);
        } else {
            const { HttpsProxyAgent } = require('https-proxy-agent');
            agent = new HttpsProxyAgent(proxy);
        }
    }
    const options = { timeout: 12000, httpAgent, httpsAgent: agent, proxy: false };
    const response = body === undefined
        ? await axios.get(url, options)
        : await axios.post(url, body, options);
    return response.data;
}

function ensureSymbol(symbolInput) {
    if (symbolInput && typeof symbolInput === 'object' && symbolInput.binanceSymbol) return symbolInput;
    const resolved = resolveSymbol(symbolInput || DEFAULT_SYMBOL);
    if (!resolved) throw new Error(`无效币种: ${symbolInput}`);
    return resolved;
}

async function collectBinance(get, now, symbolInput = DEFAULT_SYMBOL) {
    const sym = ensureSymbol(symbolInput);
    const [mark, oi, info] = await Promise.all([
        get(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(sym.binanceSymbol)}`),
        get(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${encodeURIComponent(sym.binanceSymbol)}`),
        get('https://fapi.binance.com/fapi/v1/fundingInfo')
    ]);
    if (mark.symbol !== sym.binanceSymbol || oi.symbol !== sym.binanceSymbol || !Array.isArray(info)) {
        throw new Error('币安响应结构异常');
    }
    const adjusted = info.find(item => item.symbol === sym.binanceSymbol);
    const hours = adjusted ? adjusted.fundingIntervalHours : 8;
    const usd = number(oi.openInterest, '币安持仓数量', true) * number(mark.markPrice, '标记价', true);
    return row('Binance', mark.lastFundingRate, usd, hours,
        Math.min(number(mark.time, '费率时间', true), number(oi.time, '持仓时间', true)), now);
}

async function collectBybit(get, now, symbolInput = DEFAULT_SYMBOL) {
    const sym = ensureSymbol(symbolInput);
    const response = await get(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${encodeURIComponent(sym.bybitSymbol)}`);
    const ticker = response.result?.list?.find(item => item.symbol === sym.bybitSymbol);
    if (response.retCode !== 0 || !ticker) throw new Error('Bybit 响应结构异常');
    let hours = ticker.fundingIntervalHour;
    if (hours == null || hours === '') {
        const info = await get(`https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=${encodeURIComponent(sym.bybitSymbol)}`);
        const instrument = info.result?.list?.find(item => item.symbol === sym.bybitSymbol);
        if (info.retCode !== 0 || !instrument) throw new Error('Bybit 结算周期缺失');
        hours = number(instrument.fundingInterval, '结算周期分钟', true) / 60;
    }
    // Bybit documents openInterestValue as BOTH sides; use the single-side field for comparable weights.
    const usd = ticker.singleOpenInterestValue != null && ticker.singleOpenInterestValue !== ''
        ? ticker.singleOpenInterestValue : number(ticker.openInterestValue, '双边持仓金额', true) / 2;
    return row('Bybit', ticker.fundingRate, usd, hours, response.time, now);
}

async function collectOkx(get, now, symbolInput = DEFAULT_SYMBOL) {
    const sym = ensureSymbol(symbolInput);
    const [funding, interest] = await Promise.all([
        get(`https://www.okx.com/api/v5/public/funding-rate?instId=${encodeURIComponent(sym.okxInstId)}`),
        get(`https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=${encodeURIComponent(sym.okxInstId)}`)
    ]);
    const rate = funding.data?.find(item => item.instId === sym.okxInstId);
    const oi = interest.data?.find(item => item.instId === sym.okxInstId);
    if (funding.code !== '0' || interest.code !== '0' || !rate || !oi) throw new Error('OKX 响应结构异常');
    const hours = (number(rate.nextFundingTime, '下一结算时间', true) -
        number(rate.fundingTime, '本期结算时间', true)) / HOUR;
    return row('OKX', rate.fundingRate, oi.oiUsd, hours,
        Math.min(number(rate.ts, '费率时间', true), number(oi.ts, '持仓时间', true)), now);
}

function weightedAverage(sources) {
    if (sources.length !== VENUES.length || new Set(sources.map(item => item.exchange)).size !== VENUES.length ||
        !VENUES.every(venue => sources.some(item => item.exchange === venue))) {
        throw new Error('必须取得固定四家交易所数据');
    }
    // Hyperliquid provides no snapshot timestamp; do not compare a request clock to exchange clocks.
    const exchangeTimes = sources.filter(item => item.timeSource !== 'request-observation').map(item => item.asOf);
    // Public endpoints refresh independently; use the same bounded freshness window as row().
    const spread = Math.max(...exchangeTimes) - Math.min(...exchangeTimes);
    if (spread > MAX_AGE) {
        throw new Error(`跨交易所数据时间差过大（${Math.ceil(spread / 1000)}秒，最多${MAX_AGE / 1000}秒）`);
    }
    const totalOpenInterestUsd = sources.reduce((sum, item) => sum + item.openInterestUsd, 0);
    const rate = sources.reduce((sum, item) => sum + item.rate8h * item.openInterestUsd, 0) / totalOpenInterestUsd;
    if (!Number.isFinite(rate) || !Number.isFinite(totalOpenInterestUsd) || totalOpenInterestUsd <= 0) {
        throw new Error('加权结果无效');
    }
    return { rate, totalOpenInterestUsd,
        sources: sources.map(item => ({ ...item, weight: item.openInterestUsd / totalOpenInterestUsd })) };
}

async function collectHyperliquid(get, now, symbolInput = DEFAULT_SYMBOL) {
    const sym = ensureSymbol(symbolInput);
    const coin = sym.hyperliquidCoin;
    const data = await get('https://api.hyperliquid.xyz/info', { type: 'metaAndAssetCtxs', dex: '' });
    const universe = data?.[0]?.universe;
    const contexts = data?.[1];
    if (!Array.isArray(data) || data.length !== 2 || !Array.isArray(universe) ||
        !Array.isArray(contexts) || universe.length !== contexts.length ||
        universe.filter(asset => asset?.name === coin).length !== 1) {
        throw new Error(`Hyperliquid 资产上下文结构异常或缺少${coin}`);
    }
    const index = universe.findIndex(asset => asset.name === coin);
    if (universe[index].isDelisted || !contexts[index]) throw new Error(`Hyperliquid ${coin}市场不可用`);
    const context = contexts[index];
    const usd = number(context.openInterest, `Hyperliquid单边${coin}持仓量`, true) *
        number(context.markPx, 'Hyperliquid标记价', true);
    return { ...row('Hyperliquid', context.funding, usd, 1, now, now), timeSource: 'request-observation' };
}

function recordBar(history, sample, hours, limit) {
    const time = Math.floor(sample.observedAt / (hours * HOUR)) * hours * HOUR;
    const last = history[history.length - 1];
    if (last && time < last.time) throw new Error('采样时间倒退');
    if (last && time === last.time) {
        if (sample.observedAt <= last.lastSampleAt) return;
        last.high = Math.max(last.high, sample.rate);
        last.low = Math.min(last.low, sample.rate);
        last.close = sample.rate;
        last.lastSampleAt = sample.observedAt;
        last.samples++;
    } else {
        history.push({ time, open: sample.rate, high: sample.rate, low: sample.rate, close: sample.rate,
            firstSampleAt: sample.observedAt, lastSampleAt: sample.observedAt, samples: 1 });
    }
    if (history.length > limit) history.splice(0, history.length - limit);
}

function validBars(history, hours) {
    return Array.isArray(history) && history.every((bar, i) =>
        Number.isFinite(bar.time) && bar.time > 0 && bar.time % (hours * HOUR) === 0 &&
        ['open', 'high', 'low', 'close', 'firstSampleAt', 'lastSampleAt'].every(key => Number.isFinite(bar[key])) &&
        bar.high >= Math.max(bar.open, bar.close) && bar.low <= Math.min(bar.open, bar.close) &&
        bar.high >= bar.low && Number.isInteger(bar.samples) && bar.samples > 0 &&
        bar.firstSampleAt >= bar.time && bar.lastSampleAt >= bar.firstSampleAt &&
        bar.lastSampleAt < bar.time + hours * HOUR && (!i || bar.time > history[i - 1].time));
}

const IDLE_STOP_MS = 30 * 60 * 1000;

class WeightedFundingService {
    constructor(options = {}) {
        this.symbolInfo = ensureSymbol(options.symbol || DEFAULT_SYMBOL);
        this.get = options.getJson || getJson;
        this.now = options.now || Date.now;
        this.fs = options.fs || fs;
        if (options.storageFile === undefined) {
            const filename = this.symbolInfo.isDefault
                ? 'weighted_funding.json'
                : `weighted_funding_${this.symbolInfo.coin}.json`;
            this.storageFile = path.join(__dirname, '..', 'data', filename);
        } else {
            this.storageFile = options.storageFile;
        }
        this.current = null;
        this.history8h = [];
        this.history1h = [];
        this.legacyHistory = null;
        this.errors = [];
        this.storageError = null;
        this.busy = false;
        this.activePoll = null;
        this.timer = null;
        this.lastAccessedAt = this.now();
        this.load();
    }

    load() {
        if (!this.storageFile) return;
        try {
            if (!this.fs.existsSync(this.storageFile)) return;
            const saved = JSON.parse(this.fs.readFileSync(this.storageFile, 'utf8'));
            if (![1, 2].includes(saved.version) || !validBars(saved.history8h, 8) || !validBars(saved.history1h, 1)) {
                throw new Error('加权费率历史存档结构无效');
            }
            if (saved.version === 1) {
                // Retain the old three-venue series without relabeling it as four-venue history.
                this.legacyHistory = { venues: LEGACY_VENUES,
                    history8h: saved.history8h.slice(-180), history1h: saved.history1h.slice(-240) };
                return;
            }
            if (JSON.stringify(saved.venues) !== JSON.stringify(VENUES) ||
                (saved.legacyHistory && (JSON.stringify(saved.legacyHistory.venues) !== JSON.stringify(LEGACY_VENUES) ||
                !validBars(saved.legacyHistory.history8h, 8) || !validBars(saved.legacyHistory.history1h, 1)))) {
                throw new Error('加权费率存档交易所覆盖范围异常');
            }
            this.legacyHistory = saved.legacyHistory || null;
            this.history8h = saved.history8h.slice(-180);
            this.history1h = saved.history1h.slice(-240);
        } catch (e) {
            // Do not overwrite a corrupt archive with empty history.
            this.storageError = `历史存档读取失败，已停止写入: ${e.message}`;
            console.error('[WeightedFunding]', this.storageError);
        }
    }

    save() {
        if (!this.storageFile || this.storageError) return;
        let fd;
        try {
            this.fs.mkdirSync(path.dirname(this.storageFile), { recursive: true });
            const temp = `${this.storageFile}.tmp`;
            fd = this.fs.openSync(temp, 'w', 0o600);
            this.fs.writeFileSync(fd, JSON.stringify({ version: 2, venues: VENUES,
                history8h: this.history8h, history1h: this.history1h, legacyHistory: this.legacyHistory }));
            this.fs.fsyncSync(fd);
            this.fs.closeSync(fd);
            fd = undefined;
            this.fs.renameSync(temp, this.storageFile);
        } catch (e) {
            this.storageError = `历史存档保存失败，已停止写入: ${e.message}`;
            console.error('[WeightedFunding]', this.storageError);
        } finally {
            if (fd !== undefined) this.fs.closeSync(fd);
        }
    }

    async poll() {
        if (this.busy) return this.getState();
        this.busy = true;
        const run = (async () => {
            try {
                const now = this.now();
                const sym = this.symbolInfo;
                const results = await Promise.allSettled([
                    collectBinance(this.get, now, sym), collectBybit(this.get, now, sym),
                    collectOkx(this.get, now, sym), collectHyperliquid(this.get, now, sym)
                ]);
                this.errors = results.flatMap((result, i) => result.status === 'rejected'
                    ? [{ exchange: VENUES[i], message: result.reason.message }] : []);
                if (this.errors.length) return this.getState();
                const average = weightedAverage(results.map(result => result.value));
                const sample = { ...average, observedAt: this.now() };
                if (sample.sources.some(source => sample.observedAt - source.asOf > MAX_AGE)) {
                    throw new Error('请求完成时源数据已过期');
                }
                if (this.current && sample.observedAt <= this.current.observedAt) throw new Error('采样时间倒退或重复');
                // Validate both bucket timelines before mutating either history.
                if ([this.history1h, this.history8h].some(history =>
                    history.length && sample.observedAt <= history[history.length - 1].lastSampleAt)) {
                    throw new Error('采样时间早于存档时间');
                }
                recordBar(this.history8h, sample, 8, 180);
                recordBar(this.history1h, sample, 1, 240);
                this.current = sample;
                this.save();
            } catch (e) {
                this.errors = [{ exchange: 'aggregate', message: e.message }];
            } finally {
                this.busy = false;
                this.activePoll = null;
            }
            return this.getState();
        })();
        this.activePoll = run;
        return run;
    }

    async ensurePolled() {
        this.lastAccessedAt = this.now();
        if (this.activePoll) return this.activePoll;
        if (!this.current && this.errors.length === 0) return this.poll();
        return this.getState();
    }

    getState() {
        this.lastAccessedAt = this.now();
        const fresh = !!this.current && this.errors.length === 0 &&
            this.now() - this.current.observedAt < MAX_AGE && this.now() >= this.current.observedAt &&
            this.current.sources.every(source => this.now() - source.asOf < MAX_AGE);
        return {
            source: 'self-calculated', symbol: this.symbolInfo.symbol, coin: this.symbolInfo.coin,
            unit: 'decimal', normalizedHours: 8,
            venues: VENUES, fresh, status: this.errors.length ? 'degraded' : fresh ? 'ready' : this.current ? 'stale' : 'loading',
            current: this.current, history8h: this.history8h, history1h: this.history1h,
            legacyHistory: this.legacyHistory,
            errors: this.errors, storageError: this.storageError, sampleIntervalMs: SAMPLE_INTERVAL
        };
    }

    start() {
        if (this.timer) return;
        void this.poll();
        this.timer = setInterval(() => void this.poll(), SAMPLE_INTERVAL);
        this.timer.unref?.();
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }
}

class WeightedFundingManager {
    constructor(options = {}) {
        this.baseOptions = options;
        this.services = new Map();
        this.gcTimer = null;
        this.getService(DEFAULT_SYMBOL);
    }

    getService(symbolInput = DEFAULT_SYMBOL) {
        const sym = ensureSymbol(symbolInput);
        let service = this.services.get(sym.symbol);
        if (!service) {
            service = new WeightedFundingService({ ...this.baseOptions, symbol: sym.symbol });
            this.services.set(sym.symbol, service);
        }
        service.lastAccessedAt = service.now();
        if (!sym.isDefault && !service.timer) {
            service.start();
        }
        return service;
    }

    start() {
        this.getService(DEFAULT_SYMBOL).start();
        if (!this.gcTimer) {
            this.gcTimer = setInterval(() => this.pruneIdle(), 5 * 60 * 1000);
            this.gcTimer.unref?.();
        }
    }

    pruneIdle() {
        const now = Date.now();
        for (const [, service] of this.services) {
            if (service.symbolInfo.isDefault) continue;
            if (service.timer && now - service.lastAccessedAt > IDLE_STOP_MS) {
                service.stop();
            }
        }
    }

    async ensurePolled(symbolInput = DEFAULT_SYMBOL) {
        const service = this.getService(symbolInput);
        return service.ensurePolled();
    }

    getState(symbolInput = DEFAULT_SYMBOL) {
        return this.getService(symbolInput).getState();
    }

    stop() {
        if (this.gcTimer) clearInterval(this.gcTimer);
        this.gcTimer = null;
        for (const service of this.services.values()) service.stop();
    }
}

module.exports = {
    WeightedFundingService,
    WeightedFundingManager,
    weightedAverage,
    recordBar,
    collectBinance,
    collectBybit,
    collectOkx,
    collectHyperliquid,
    calcWeightedFundingAverages,
    buildWeighted1hSummary,
    buildWeighted1hFeishuPayload,
    formatWeightedRate,
    formatWeightedPct,
    formatUtc8DateTime
};
