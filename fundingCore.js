'use strict';
const axios = require('axios');
const moment = require('moment');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { httpAgent, httpsAgent } = require('./lib/httpAgents');
const { sendFeishuMsg, sendFeishuRichMsg } = require('./feishuService');
const { buildWeighted1hSummary, formatUtc8DateTime } = require('./funding/weightedFunding');
const { DEFAULT_SYMBOL, resolveSymbol } = require('./lib/symbols');
const router = express.Router();
let weightedStateProvider = null;

function setWeightedProvider(fn) {
    weightedStateProvider = typeof fn === 'function' ? fn : null;
}

function getWeighted1hSummary() {
    if (!weightedStateProvider) return null;
    try {
        const weightedState = weightedStateProvider();
        return weightedState ? buildWeighted1hSummary(weightedState) : null;
    } catch (_) {
        return null;
    }
}

function formatHeartbeatWeightedLines(weightedState) {
    if (!weightedState) return '';
    const summary = buildWeighted1hSummary(weightedState);
    return `\n持仓加权费率(四平台8h口径): ${summary.currentText}` +
        `\n正费率均值 (1H): ${summary.positiveText}` +
        `\n负费率均值 (1H): ${summary.negativeText}`;
}
const CONFIG_AUTH_TOKEN = process.env.CONFIG_AUTH_TOKEN || '';

const BINANCE_TIMEOUT_MS = parseInt(process.env.BINANCE_TIMEOUT_MS, 10) || 10000;

// 近 1H 瞬时费率均值铁律参数
const RATE1H_MIN_ABS = parseFloat(process.env.RATE1H_MIN_ABS) || 0.00005; // 默认 0.5bp
const RATE1H_MIN_SAMPLES = parseInt(process.env.RATE1H_MIN_SAMPLES, 10) || 10;

// 资金费率突变告警阈值 (单位: 小数, 0.0005 = 5bp)
const RATE_JUMP_ALERT_THRESHOLD = 0.0005;

// premiumIndex 轮询周期
const POLL_INTERVAL_MS = 90 * 1000;
// 飞书心跳周期 (1 小时定时一次)
const HEARTBEAT_INTERVAL_MS = 60 * 60 * 1000;
// 方向变化防抖: 新方向要连续 N 次才触发告警
const DIRECTION_CHANGE_CONFIRM = 2;
const IDLE_STOP_MS = 30 * 60 * 1000;

function createInitialState(sym) {
    return {
        symbol: sym.symbol,
        coin: sym.coin,
        historyData: [],      // 币安8小时已结算费率历史 (60 条)
        realTimeHistory: [],  // 每轮轮询采样的"瞬时预测费率"快照 (60 条 ~ 90分钟)
        rate1hHistory: [],    // 每轮轮询采样的"近 1H 均值"快照 (240 条 ~ 6小时)
        premiumHistory: [],
        premium1hHistory: [],

        lastSettledFundingRate: null, // 上一期已结算费率 (币安返回)
        predictedFundingRate: null,   // 当前瞬时预测费率 (自算)
        prevPredictedFundingRate: null, // 用于突变告警
        premium: null,                // 当前瞬时 premium 基差 (自算, 未 clamp)

        // 近 1H 均值情绪分析
        rate1hDirection: 'warming_up',  // warming_up / neutral / long_crowded / short_crowded
        rate1hSamples: 0,
        isStrongSignal: false,          // 瞬时与 1H 均值同向
        isReversalWarning: false,       // 瞬时与 1H 均值反向

        // 方向变化防抖
        stableDirection: 'warming_up',
        pendingDirection: null,
        pendingDirectionCount: 0,

        // 费率均值穿 0 轴检测（只记多/空，neutral 不更新，避免抖动重复推送）
        // null | 'LONG_CROWD' | 'SHORT_CROWD'
        lastCrowdedSignal: null,

        // 当前行情
        currentPrice: 0,
        indexPrice: 0,
        interestRate: 0,
        rate1hAvg: null,
        premium1hAvg: null,           // premium 近 1H 均值 (与 rate1hAvg 同算法)
        rateDailySettledSum: null,
        rateDailyWithPredict: null,
        error: null
    };
}

const contexts = new Map();

function getOrCreateContext(symbolInput = DEFAULT_SYMBOL, { autoStart = false } = {}) {
    const sym = resolveSymbol(symbolInput || DEFAULT_SYMBOL);
    if (!sym) throw new Error(`无效币种: ${symbolInput}`);
    let ctx = contexts.get(sym.symbol);
    if (!ctx) {
        ctx = {
            sym,
            state: createInitialState(sym),
            isFetching: false,
            activeFetch: null,
            timer: null,
            lastAccessedAt: Date.now()
        };
        contexts.set(sym.symbol, ctx);
    }
    ctx.lastAccessedAt = Date.now();
    if (autoStart && !sym.isDefault && !ctx.timer) {
        ctx.timer = setInterval(() => void fetchBinanceData(sym.symbol), POLL_INTERVAL_MS);
        ctx.timer.unref?.();
    }
    return ctx;
}

const defaultCtx = getOrCreateContext(DEFAULT_SYMBOL);
let state = defaultCtx.state;

// ================= 工具方法 =================
function authMiddleware(req, res, next) {
    if (!CONFIG_AUTH_TOKEN) {
        return res.status(503).json({ error: '服务端未设置 CONFIG_AUTH_TOKEN, 已禁用 /api/reset 接口。' });
    }
    const token = req.headers['x-auth-token'];
    if (token !== CONFIG_AUTH_TOKEN) {
        return res.status(401).json({ error: '鉴权失败: X-Auth-Token 请求头缺失或错误。' });
    }
    return next();
}

function fmtPctMaybe(v) {
    return (typeof v === 'number' && Number.isFinite(v)) ? (v * 100).toFixed(4) + '%' : '--';
}

function formatDirectionLabel(direction, isStrong, isReversal, samples) {
    if (direction === 'long_crowded') return `多头拥挤 → 可做空${isStrong ? ' 🔥' : isReversal ? ' ⚠️' : ''}`;
    if (direction === 'short_crowded') return `空头拥挤 → 可做多${isStrong ? ' 🔥' : isReversal ? ' ⚠️' : ''}`;
    if (direction === 'warming_up') return `暖机中 (${samples || 0}/${RATE1H_MIN_SAMPLES} 采样)`;
    return '中性 (无明显拥挤)';
}

// ================= 近 1 小时瞬时费率均值分析 =================
function analyze1hRate(rate1hAvg, sampleCount, predictedRate) {
    const result = {
        direction: 'warming_up',
        samples: sampleCount || 0,
        isStrong: false,
        isReversalWarning: false
    };

    if (!sampleCount || sampleCount < RATE1H_MIN_SAMPLES) {
        result.direction = 'warming_up';
        return result;
    }
    if (typeof rate1hAvg !== 'number' || !Number.isFinite(rate1hAvg)) {
        result.direction = 'warming_up';
        return result;
    }

    if (Math.abs(rate1hAvg) < RATE1H_MIN_ABS) {
        result.direction = 'neutral';
        return result;
    }

    const sign = rate1hAvg > 0 ? 1 : -1;
    result.direction = sign > 0 ? 'long_crowded' : 'short_crowded';

    if (typeof predictedRate === 'number' && Number.isFinite(predictedRate)) {
        const sameSign = (predictedRate > 0 && sign > 0) || (predictedRate < 0 && sign < 0);
        if (sameSign) {
            result.isStrong = true;
        } else if (Math.sign(predictedRate) !== 0 && Math.sign(predictedRate) !== sign) {
            result.isReversalWarning = true;
        }
    }

    return result;
}

// ================= 核心盯盘逻辑 =================
async function fetchBinanceData(symbolInput = DEFAULT_SYMBOL) {
    const ctx = getOrCreateContext(symbolInput);
    if (ctx.isFetching) return ctx.activeFetch;
    ctx.isFetching = true;
    const s = ctx.state;
    const sym = ctx.sym;

    const run = (async () => {
        try {
            const premiumRes = await axios.get(
                `https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(sym.binanceSymbol)}`,
                { timeout: BINANCE_TIMEOUT_MS, httpAgent, httpsAgent }
            );
            const d = premiumRes.data || {};
            const price = parseFloat(d.markPrice);
            const indexPrice = parseFloat(d.indexPrice);
            const interestRate = parseFloat(d.interestRate);
            const lastSettledFundingRate = parseFloat(d.lastFundingRate);

            if (
                !Number.isFinite(price) ||
                !Number.isFinite(indexPrice) || indexPrice <= 0 ||
                !Number.isFinite(interestRate) ||
                !Number.isFinite(lastSettledFundingRate)
            ) {
                s.error = '币安 API 返回无效数据';
                console.error(`⚠️ [${sym.symbol}] 币安 API 返回无效数据, 跳过本轮。`, d);
                return s;
            }

            // 自算瞬时预测费率
            const premium = (price - indexPrice) / indexPrice;
            const clamp = Math.max(-0.0005, Math.min(0.0005, interestRate - premium));
            const predictedFundingRate = parseFloat((premium + clamp).toFixed(10));

            const fundingRes = await axios.get(
                `https://fapi.binance.com/fapi/v1/fundingRate?symbol=${encodeURIComponent(sym.binanceSymbol)}&limit=60`,
                { timeout: BINANCE_TIMEOUT_MS, httpAgent, httpsAgent }
            );
            const fundingHistory = Array.isArray(fundingRes.data) ? fundingRes.data : [];

            s.historyData = fundingHistory.map(item => ({
                time: item.fundingTime,
                rate: parseFloat(item.fundingRate)
            }));

            // 计算 1H 均值 (基于 realTimeHistory, 不含本轮新点)
            const oneHourAgo = Date.now() - 60 * 60 * 1000;
            let sum1h = 0;
            let count1h = 0;
            s.realTimeHistory.forEach(item => {
                if (item.time >= oneHourAgo) {
                    sum1h += item.rate;
                    count1h++;
                }
            });
            // 把本轮最新点也计入, 让分析反映当下
            const rate1hAvgInclCurrent = count1h > 0
                ? (sum1h + predictedFundingRate) / (count1h + 1)
                : predictedFundingRate;
            const samplesInclCurrent = count1h + 1;

            // ⭐ premium 近 1H 均值 (与上面同算法, 基于 premiumHistory + 本轮 premium)
            let sumP1h = 0;
            let countP1h = 0;
            s.premiumHistory.forEach(item => {
                if (item.time >= oneHourAgo) {
                    sumP1h += item.rate;
                    countP1h++;
                }
            });
            const premium1hAvgInclCurrent = countP1h > 0
                ? (sumP1h + premium) / (countP1h + 1)
                : premium;

            // UTC 日线已结算累计
            const todayStart = moment.utc().startOf('day').valueOf();
            let settledRateToday = 0;
            fundingHistory.forEach(item => {
                if (item.fundingTime >= todayStart) {
                    settledRateToday += parseFloat(item.fundingRate);
                }
            });
            const rateDailySettledSum = parseFloat(settledRateToday.toFixed(8));
            const rateDailyWithPredict = parseFloat((settledRateToday + predictedFundingRate).toFixed(8));

            // 费率突变告警（仅默认主币触发飞书告警）
            if (
                sym.isDefault &&
                s.prevPredictedFundingRate !== null &&
                Math.abs(predictedFundingRate - s.prevPredictedFundingRate) > RATE_JUMP_ALERT_THRESHOLD
            ) {
                sendFeishuMsg(
                    '🚨 预测资金费率突变警报',
                    `原预测费率: ${(s.prevPredictedFundingRate * 100).toFixed(4)}%\n现预测费率: ${(predictedFundingRate * 100).toFixed(4)}%`,
                    true
                );
            }
            s.prevPredictedFundingRate = predictedFundingRate;

            // 分析 1H 均值方向
            const analysis = analyze1hRate(rate1hAvgInclCurrent, samplesInclCurrent, predictedFundingRate);
            s.rate1hDirection = analysis.direction;
            s.rate1hSamples = analysis.samples;
            s.isStrongSignal = analysis.isStrong;
            s.isReversalWarning = analysis.isReversalWarning;

            // 方向变化防抖检测 + 告警
            if (analysis.direction !== s.stableDirection) {
                if (s.pendingDirection === analysis.direction) {
                    s.pendingDirectionCount += 1;
                } else {
                    s.pendingDirection = analysis.direction;
                    s.pendingDirectionCount = 1;
                }
                if (s.pendingDirectionCount >= DIRECTION_CHANGE_CONFIRM) {
                    const fromDirection = s.stableDirection;
                    s.stableDirection = analysis.direction;
                    s.pendingDirection = null;
                    s.pendingDirectionCount = 0;
                    if (sym.isDefault) {
                        const trigger = fromDirection === 'warming_up' ? 'initial' : 'direction_change';
                        heartbeat(trigger, fromDirection);

                        // 穿 0 轴检测（资金费率均值从负转正 / 正转负）
                        detectRate1hCross(analysis.direction, rate1hAvgInclCurrent);
                    }
                }
            } else {
                s.pendingDirection = null;
                s.pendingDirectionCount = 0;
            }

            // 更新 state
            s.lastSettledFundingRate = lastSettledFundingRate;
            s.predictedFundingRate = predictedFundingRate;
            s.premium = premium;
            s.currentPrice = price;
            s.indexPrice = indexPrice;
            s.interestRate = interestRate;
            s.rate1hAvg = rate1hAvgInclCurrent;
            s.premium1hAvg = premium1hAvgInclCurrent;
            s.rateDailySettledSum = rateDailySettledSum;
            s.rateDailyWithPredict = rateDailyWithPredict;
            s.error = null;

            const nowTs = Date.now();
            s.realTimeHistory.push({ time: nowTs, rate: predictedFundingRate });
            if (s.realTimeHistory.length > 60) s.realTimeHistory.shift();

            s.premiumHistory.push({ time: nowTs, rate: premium });
            if (s.premiumHistory.length > 60) s.premiumHistory.shift();

            if (s.rate1hDirection !== 'warming_up' && Number.isFinite(rate1hAvgInclCurrent)) {
                s.rate1hHistory.push({ time: nowTs, rate: rate1hAvgInclCurrent });
                if (s.rate1hHistory.length > 240) s.rate1hHistory.shift();
            }

            if (s.rate1hDirection !== 'warming_up' && Number.isFinite(premium1hAvgInclCurrent)) {
                s.premium1hHistory.push({ time: nowTs, rate: premium1hAvgInclCurrent });
                if (s.premium1hHistory.length > 240) s.premium1hHistory.shift();
            }

            // 终端日志
            const rate1hLabel = formatDirectionLabel(
                s.rate1hDirection, s.isStrongSignal, s.isReversalWarning, s.rate1hSamples
            );
            const rate1hAvgStr = Number.isFinite(s.rate1hAvg) ? (s.rate1hAvg * 100).toFixed(4) + '%' : '--';

            console.log(
                `[${moment().format('HH:mm:ss')}][${sym.symbol}] 价: ${price} | 瞬时: ${(predictedFundingRate * 100).toFixed(4)}% | 近1H均值: ${rate1hAvgStr} (${rate1hLabel}) | 上期结算: ${(lastSettledFundingRate * 100).toFixed(4)}%`
            );
        } catch (error) {
            s.error = error.response?.data?.msg || error.message;
            console.error(`[${sym.symbol}] 盯盘轮询失败:`, s.error);
        } finally {
            ctx.isFetching = false;
            ctx.activeFetch = null;
        }
        return s;
    })();
    ctx.activeFetch = run;
    return run;
}

async function ensureFetched(symbolInput = DEFAULT_SYMBOL) {
    const ctx = getOrCreateContext(symbolInput, { autoStart: true });
    if (ctx.activeFetch) return ctx.activeFetch;
    if (ctx.state.predictedFundingRate === null) {
        return fetchBinanceData(ctx.sym.symbol);
    }
    return ctx.state;
}

function getState(symbolInput = DEFAULT_SYMBOL) {
    const ctx = getOrCreateContext(symbolInput, { autoStart: true });
    return ctx.state;
}

// 清空历史数据 (仅保留给前端的"重置图表"使用)
router.post('/reset', authMiddleware, (req, res) => {
    const rawSymbol = req.query.symbol || req.body?.symbol || DEFAULT_SYMBOL;
    const sym = resolveSymbol(rawSymbol);
    if (!sym) {
        return res.status(400).json({ error: `无效币种: ${rawSymbol}` });
    }
    const ctx = getOrCreateContext(sym.symbol);
    const keepCrowded = ctx.state.lastCrowdedSignal;
    Object.assign(ctx.state, createInitialState(sym), { lastCrowdedSignal: keepCrowded });

    if (sym.isDefault) {
        sendFeishuMsg('🧹 历史数据已清空', '盯盘状态已重置, 将在下次行情到达后重新暖机。');
    }
    res.json({ success: true, symbol: sym.symbol });
});

// ================= 资金费率穿 0 轴检测（含状态持久化） =================
// 配置项: 状态持久化文件路径
const FUNDING_STATE_FILE = process.env.FUNDING_NOTIFY_STATE_PATH
    || path.join(__dirname, 'data', 'funding_notify_state.json');

function loadFundingNotifyState() {
    try {
        const raw = fs.readFileSync(FUNDING_STATE_FILE, 'utf8');
        const obj = JSON.parse(raw);
        if (obj && (obj.lastCrowdedSignal === 'LONG_CROWD' || obj.lastCrowdedSignal === 'SHORT_CROWD')) {
            state.lastCrowdedSignal = obj.lastCrowdedSignal;
            console.log(`[state] 资金费率通知状态已恢复: lastCrowdedSignal=${obj.lastCrowdedSignal}`);
        }
    } catch (e) { /* 文件不存在则忽略 */ }
}
function saveFundingNotifyState() {
    try {
        const dir = path.dirname(FUNDING_STATE_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(FUNDING_STATE_FILE, JSON.stringify({
            lastCrowdedSignal: state.lastCrowdedSignal,
            savedAt: new Date().toISOString(),
        }, null, 2));
    } catch (e) { console.error('[state] saveFundingNotifyState 失败:', e.message); }
}
loadFundingNotifyState();

/**
 * 只在"多头拥挤 ↔ 空头拥挤"之间切换时发穿轴消息（含经 neutral 中转）。
 * 首次确立 crowded 信号不推送（因为没有"从"的方向）。
 * 仅在穿 0 轴的瞬间推送一次，相同方向连续不重复。
 */
function detectRate1hCross(newDirection, rate1hAvg) {
    let changed = false;
    if (newDirection === 'long_crowded') {
        if (state.lastCrowdedSignal === 'SHORT_CROWD') {
            sendCrowdedCrossMsg('up', rate1hAvg);
        }
        if (state.lastCrowdedSignal !== 'LONG_CROWD') {
            state.lastCrowdedSignal = 'LONG_CROWD';
            changed = true;
        }
    } else if (newDirection === 'short_crowded') {
        if (state.lastCrowdedSignal === 'LONG_CROWD') {
            sendCrowdedCrossMsg('down', rate1hAvg);
        }
        if (state.lastCrowdedSignal !== 'SHORT_CROWD') {
            state.lastCrowdedSignal = 'SHORT_CROWD';
            changed = true;
        }
    }
    // neutral / warming_up: 不更新 lastCrowdedSignal, 也不推送
    if (changed) saveFundingNotifyState();
}

function sendCrowdedCrossMsg(direction, rate1hAvg) {
    const isUp = direction === 'up';
    const title = isUp
        ? '🔥 资金费率信号：多头拥挤（向上穿 0 轴）'
        : '💨 资金费率信号：空头拥挤（向下穿 0 轴）';
    const crossDir = isUp ? '从负转正' : '从正转负';
    const interpretation = isUp
        ? '资金费率由负转正，多头开始付费给空头 → 情绪偏多；若后续继续攀升需警惕多头过度拥挤引发的反向猎杀。'
        : '资金费率由正转负，空头开始付费给多头 → 情绪偏空；若后续继续走低需警惕空头过度拥挤引发的反向猎杀。';

    const weightedSummary = getWeighted1hSummary();
    const richLines = [
        [{ text: '⏰ 推送时间：', bold: true }, { text: `${formatUtc8DateTime(Date.now(), true)} (东八区)` }],
        [{ text: '📊 当前状态：', bold: true }, { text: isUp ? '多头拥挤' : '空头拥挤' }],
        [{ text: '📐 穿轴方向：', bold: true }, { text: crossDir + '（近 1H 瞬时费率均值）' }],
        [{ text: '🎯 当前 1H 均值：', bold: true }, { text: fmtPctMaybe(rate1hAvg) }],
        [{ text: '💵 瞬时预测费率：', bold: true }, { text: fmtPctMaybe(state.predictedFundingRate) }],
        [{ text: '💵 上期已结算：', bold: true }, { text: fmtPctMaybe(state.lastSettledFundingRate) }],
    ];
    if (weightedSummary) {
        richLines.push(
            [{ text: '⚖️ 持仓加权费率(8h口径)：', bold: true }, { text: weightedSummary.currentText }],
            [{ text: '📈 正费率均值 (1H)：', bold: true }, { text: weightedSummary.positiveText }],
            [{ text: '📉 负费率均值 (1H)：', bold: true }, { text: weightedSummary.negativeText }]
        );
    }
    richLines.push([{ text: '💡 解读：', bold: true }, { text: interpretation }]);
    sendFeishuRichMsg(title, richLines);
}

// ================= 心跳 =================
async function heartbeat(trigger = 'periodic', fromDirection = null) {
    if (state.predictedFundingRate === null) {
        if (trigger !== 'direction_change') {
            sendFeishuMsg('⏳ 心跳: 尚未取到行情', '服务在线但 Binance 行情尚未首次就绪, 请关注。');
        }
        return;
    }

    const curLabel = formatDirectionLabel(
        state.rate1hDirection, state.isStrongSignal, state.isReversalWarning, state.rate1hSamples
    );

    let title;
    let header;
    if (trigger === 'direction_change') {
        const fromLabel = formatDirectionLabel(fromDirection, false, false, state.rate1hSamples);
        title = '🔄 近1H情绪方向变化';
        header = `方向切换: ${fromLabel}  →  ${curLabel}\n\n`;
    } else if (trigger === 'initial') {
        title = '🚀 首次数据心跳';
        header = '';
    } else {
        title = '📊 每小时盯盘心跳';
        header = '';
    }

    const weightedLines = weightedStateProvider ? formatHeartbeatWeightedLines(weightedStateProvider()) : '';
    sendFeishuMsg(
        title,
        header +
        `推送时间: ${formatUtc8DateTime(Date.now(), true)} (东八区)\n` +
        `当前价格: ${state.currentPrice || '--'}\n` +
        `🎯 近1H情绪: ${curLabel}\n` +
        `近1H瞬时费率均值: ${fmtPctMaybe(state.rate1hAvg)} (采样 ${state.rate1hSamples} 点)\n` +
        `当下瞬时费率: ${fmtPctMaybe(state.predictedFundingRate)}\n` +
        `上期已结算 (参考): ${fmtPctMaybe(state.lastSettledFundingRate)}` +
        weightedLines
    );
}


function pruneIdleContexts() {
    const now = Date.now();
    for (const [, ctx] of contexts) {
        if (ctx.sym.isDefault) continue;
        if (ctx.timer && now - ctx.lastAccessedAt > IDLE_STOP_MS) {
            clearInterval(ctx.timer);
            ctx.timer = null;
        }
    }
}

function start() {
    void fetchBinanceData(DEFAULT_SYMBOL);
    const poll = setInterval(() => void fetchBinanceData(DEFAULT_SYMBOL), POLL_INTERVAL_MS);
    const beat = setInterval(heartbeat, HEARTBEAT_INTERVAL_MS);
    const gc = setInterval(pruneIdleContexts, 5 * 60 * 1000);
    poll.unref(); beat.unref(); gc.unref();
    return () => {
        clearInterval(poll);
        clearInterval(beat);
        clearInterval(gc);
        for (const ctx of contexts.values()) {
            if (ctx.timer) {
                clearInterval(ctx.timer);
                ctx.timer = null;
            }
        }
    };
}
module.exports = {
    router,
    start,
    getState,
    ensureFetched,
    fetchBinanceData,
    analyze1hRate,
    setWeightedProvider,
    heartbeat,
    formatHeartbeatWeightedLines
};
