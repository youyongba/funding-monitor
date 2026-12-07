const chart8h = echarts.init(document.getElementById('chart8h'), 'dark', { background: 'transparent' });
const chart1h = echarts.init(document.getElementById('chart1h'), 'dark', { background: 'transparent' });
const chart1hAvg = echarts.init(document.getElementById('chart1hAvg'), 'dark', { background: 'transparent' });
const chartPremium = echarts.init(document.getElementById('chartPremium'), 'dark', { background: 'transparent' });
const chartPremium1hAvg = echarts.init(document.getElementById('chartPremium1hAvg'), 'dark', { background: 'transparent' });
const chartWeightedFunding = echarts.init(document.getElementById('chartWeightedFunding'), 'dark', { background: 'transparent' });
let weightedInterval = '8h';
let weightedFingerprint = '';
let lastWeightedFunding = null;

window.addEventListener('resize', () => {
    chart8h.resize();
    chart1h.resize();
    chart1hAvg.resize();
    chartPremium.resize();
    chartPremium1hAvg.resize();
    chartWeightedFunding.resize();
});

const AUTH_TOKEN_KEY = 'dp_auth_token_v1';

function getSavedToken() {
    try { return localStorage.getItem(AUTH_TOKEN_KEY) || ''; } catch (_) { return ''; }
}
function saveToken(t) {
    try { localStorage.setItem(AUTH_TOKEN_KEY, t || ''); } catch (_) { /* ignore */ }
}

function fmtPct(v) {
    if (typeof v !== 'number' || !isFinite(v)) return '--';
    return (v * 100).toFixed(6) + '%';
}

function fmtRateNumber(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return '--';
    return v.toLocaleString('en-US', {
        useGrouping: false, minimumFractionDigits: 8, maximumFractionDigits: 12
    });
}

function renderRateValue(id, value) {
    const el = document.getElementById(id);
    if (!el) return;
    el.innerHTML = `<span class="rate-primary">${fmtRateNumber(value)}</span><span class="rate-secondary">${fmtPct(value)}</span>`;
}

function pad2(n) { return String(n).padStart(2, '0'); }

const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;

function toUtc8Parts(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n)) return null;
    const dt = new Date(n + UTC8_OFFSET_MS);
    return {
        year: dt.getUTCFullYear(),
        month: dt.getUTCMonth() + 1,
        day: dt.getUTCDate(),
        hour: dt.getUTCHours(),
        minute: dt.getUTCMinutes(),
        second: dt.getUTCSeconds()
    };
}

function fmtUtc8DateTime(ts, withSeconds = false) {
    const p = toUtc8Parts(ts);
    if (!p) return '--';
    const base = `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
    return withSeconds ? `${base}:${pad2(p.second)}` : base;
}

function fmtUtc8Time(ts) {
    const p = toUtc8Parts(ts);
    if (!p) return '--';
    return `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

function fmtUtc8Axis(ts, xAxisFormat /* 'mmdd' | 'hhmm' */) {
    const p = toUtc8Parts(ts);
    if (!p) return '';
    return xAxisFormat === 'mmdd'
        ? `${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`
        : `${pad2(p.hour)}:${pad2(p.minute)}`;
}

function toTimeSeries(history) {
    // Keep exchange precision in chart data; formatting must not flatten nearby values.
    return history.map(d => [d.time, Number.isFinite(d.rate) ? d.rate : null]);
}

function updateSettledHistoryHint(history) {
    const el = document.getElementById('settledRateHint');
    if (!el) return;
    const valid = (history || []).filter(d => Number.isFinite(d.rate));
    const last = valid[valid.length - 1];
    let repeated = 0;
    for (let i = valid.length - 1; i >= 0 && valid[i].rate === last.rate; i--) repeated++;
    el.textContent = repeated >= 2
        ? `最近 ${repeated} 次结算原始值均为 ${fmtRateNumber(last.rate)}（${fmtPct(last.rate)}）。这是真实平台，不是图表封顶；切换单位不会产生新波动。`
        : '结算历史保留币安原始数值，不设置 0.0100% 上限；悬停可同时查看高精度数值和百分比。';
}

function weightedNumber(rate) {
    return typeof rate === 'number' && Number.isFinite(rate) ? (rate * 100).toFixed(8) : '--';
}

function buildWeightedAverageSeries(history) {
    let posSum = 0;
    let posCount = 0;
    let negSum = 0;
    let negCount = 0;
    const positiveSeries = [];
    const negativeSeries = [];
    const pointStats = new Map();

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
        const positiveAvg = posCount > 0 ? posSum / posCount : null;
        const negativeAvg = negCount > 0 ? negSum / negCount : null;
        if (positiveAvg !== null) positiveSeries.push([bar.time, positiveAvg * 100]);
        if (negativeAvg !== null) negativeSeries.push([bar.time, negativeAvg * 100]);
        pointStats.set(bar.time, {
            positiveAvg,
            positiveCount: posCount,
            negativeAvg,
            negativeCount: negCount
        });
    }

    return {
        positiveSeries,
        negativeSeries,
        pointStats,
        positiveAvg: posCount > 0 ? posSum / posCount : null,
        positiveCount: posCount,
        negativeAvg: negCount > 0 ? negSum / negCount : null,
        negativeCount: negCount
    };
}

function calcWeightedFundingAverages(history) {
    const { positiveAvg, positiveCount, negativeAvg, negativeCount } = buildWeightedAverageSeries(history);
    return { positiveAvg, positiveCount, negativeAvg, negativeCount };
}

function setWeightedInterval(interval) {
    if (!['8h', '1h'].includes(interval)) return;
    weightedInterval = interval;
    weightedFingerprint = '';
    renderWeightedFunding(lastWeightedFunding);
}

function getWeightedChartOption(history) {
    const points = history.map(bar => [bar.time, bar.close * 100]);
    const averages = buildWeightedAverageSeries(history);
    const option = getChartOption(points, '持仓加权费率 close', 'mmdd');
    // CoinGlass-style numbers are percentage points, NOT the raw decimal used by other charts.
    option.grid = { left: '2%', right: '2%', bottom: '6%', top: '14%', containLabel: true };
    option.yAxis.name = '费率数值（百分比口径）';
    option.yAxis.axisLabel.formatter = value => Number(value).toFixed(6);

    const barSeries = option.series[0];
    barSeries.large = false;
    const series = [barSeries];
    const legendData = [barSeries.name];

    if (averages.positiveSeries.length) {
        legendData.push('正费率均值曲线');
        series.push({
            name: '正费率均值曲线',
            data: averages.positiveSeries,
            type: 'line',
            smooth: false,
            showSymbol: averages.positiveSeries.length === 1,
            symbol: 'circle',
            symbolSize: 6,
            z: 5,
            itemStyle: { color: '#4ade80' },
            lineStyle: { width: 2, color: '#4ade80' }
        });
    }
    if (averages.negativeSeries.length) {
        legendData.push('负费率均值曲线');
        series.push({
            name: '负费率均值曲线',
            data: averages.negativeSeries,
            type: 'line',
            smooth: false,
            showSymbol: averages.negativeSeries.length === 1,
            symbol: 'circle',
            symbolSize: 6,
            z: 5,
            itemStyle: { color: '#fb7185' },
            lineStyle: { width: 2, color: '#fb7185' }
        });
    }

    option.legend = {
        top: 0,
        right: '2%',
        data: legendData,
        textStyle: { color: '#94a3b8', fontSize: 12 },
        itemWidth: 16,
        itemHeight: 8
    };
    option.series = series;
    option.animation = false;
    option.tooltip.formatter = params => {
        const list = Array.isArray(params) ? params : [params];
        const ts = list.find(item => Array.isArray(item?.value))?.value?.[0];
        const bar = history.find(item => item.time === ts);
        if (!bar) return '';
        const start = fmtUtc8DateTime(bar.time, false);
        const last = fmtUtc8DateTime(bar.lastSampleAt, true);
        const stat = averages.pointStats.get(bar.time);
        const avgLines = [];
        if (stat && stat.positiveAvg !== null) {
            avgLines.push(`<span style="color:#4ade80">●</span> 正费率均值: <b style="color:#4ade80">${weightedNumber(stat.positiveAvg)}</b> (${stat.positiveCount}根)`);
        }
        if (stat && stat.negativeAvg !== null) {
            avgLines.push(`<span style="color:#fb7185">●</span> 负费率均值: <b style="color:#fb7185">${weightedNumber(stat.negativeAvg)}</b> (${stat.negativeCount}根)`);
        }
        return `${start} (东八区)<br/>加权 close: <b>${weightedNumber(bar.close)}</b>` +
            `<br/>百分比: ${fmtPct(bar.close)}<br/>原始小数: ${fmtRateNumber(bar.close)}` +
            `<br/>O / H / L: ${weightedNumber(bar.open)} / ${weightedNumber(bar.high)} / ${weightedNumber(bar.low)}` +
            (avgLines.length ? `<br/>${avgLines.join('<br/>')}` : '') +
            `<br/>实际采样: ${bar.samples} 次<br/>最后采样: ${last} (东八区)`;
    };
    return option;
}

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function renderWeightedFunding(data) {
    lastWeightedFunding = data;
    const valueEl = document.getElementById('weightedFundingRate');
    const statusEl = document.getElementById('weightedFundingStatus');
    const sourcesEl = document.getElementById('weightedFundingSources');
    const hintEl = document.getElementById('weightedFundingHistoryHint');
    const averagesEl = document.getElementById('weightedFundingAverages');
    if (!valueEl || !statusEl || !sourcesEl || !hintEl) return;
    const current = data?.current;
    const venueCount = data?.venues?.length || current?.sources?.length || 4;
    const validCurrent = current && Number.isFinite(current.rate);
    valueEl.innerHTML = validCurrent
        ? `<span class="rate-primary">${weightedNumber(current.rate)}</span><span class="rate-secondary">${fmtPct(current.rate)} · 原始小数 ${fmtRateNumber(current.rate)}</span>`
        : '--';
    valueEl.className = 'data-value' + (validCurrent && !data.fresh ? ' warning' : '');
    if (!data) {
        statusEl.textContent = '加权数据尚未就绪，请确认后端已更新。';
    } else if (!data.fresh) {
        const failed = (data.errors || []).map(item => item.exchange).join(' / ');
        const reasons = (data.errors || []).map(item =>
            `${item.exchange === 'aggregate' ? '聚合校验' : item.exchange}：${item.message || '未知错误'}`).join('；');
        statusEl.textContent = (failed ? `${failed} 数据异常，已暂停新增历史点。` : `等待 ${venueCount} 家交易所的同步采样。`) +
            (reasons ? `原因：${reasons}。` : '') +
            (validCurrent ? '当前显示为上次有效值，非实时。' : '');
    } else {
        statusEl.textContent = `固定覆盖 ${venueCount} 家 · 单边持仓合计 ${(current.totalOpenInterestUsd / 1e9).toFixed(3)}B USD · 更新 ${fmtUtc8Time(current.observedAt)} (东八区)`;
    }
    if (data?.storageError) statusEl.textContent += ` ${data.storageError}`;
    statusEl.className = 'rate-note weighted-status' + (data?.fresh && !data.storageError ? '' : ' warning');
    sourcesEl.innerHTML = validCurrent ? current.sources.map(source =>
        `<tr><td>${escapeHtml(source.exchange)}</td><td>${weightedNumber(source.rate8h)}</td>` +
        `<td>${(source.openInterestUsd / 1e9).toFixed(3)}B</td><td>${(source.weight * 100).toFixed(2)}%</td></tr>`
    ).join('') : `<tr><td colspan="4">等待 ${venueCount} 家交易所真实数据，不使用零值替代缺失数据。</td></tr>`;
    const history = (weightedInterval === '8h' ? data?.history8h : data?.history1h) || [];
    const intervalLabel = weightedInterval === '8h' ? '8小时' : '1小时';
    const averages = calcWeightedFundingAverages(history);
    if (averagesEl) {
        const posHtml = averages.positiveAvg !== null
            ? `<span class="weighted-avg-item positive">正费率均值 (${intervalLabel}): ${weightedNumber(averages.positiveAvg)} (${averages.positiveCount}根)</span>`
            : `<span class="weighted-avg-item empty">正费率均值 (${intervalLabel}): 暂无</span>`;
        const negHtml = averages.negativeAvg !== null
            ? `<span class="weighted-avg-item negative">负费率均值 (${intervalLabel}): ${weightedNumber(averages.negativeAvg)} (${averages.negativeCount}根)</span>`
            : `<span class="weighted-avg-item empty">负费率均值 (${intervalLabel}): 暂无</span>`;
        averagesEl.innerHTML = posHtml + negHtml;
    }
    hintEl.textContent = `已积累 ${history.length} 根 ${weightedInterval === '8h' ? '8 小时' : '1 小时'}柱。` +
        '时间均按东八区（UTC+8）显示，每根为对应时间窗口内最后一次有效加权值（close），缺失窗口留空；非结算费率，不按当前持仓反推过去历史。';
    if (data?.legacyHistory) hintEl.textContent += ' 旧三家历史已单独保留，新增四家历史从升级后完整采样开始，两种口径不混用。';
    const fp = `${weightedInterval}|${JSON.stringify(history)}`;
    if (weightedFingerprint !== fp) {
        weightedFingerprint = fp;
        if (!history.length) chartWeightedFunding.clear();
        else chartWeightedFunding.setOption(getWeightedChartOption(history), true);
    }
}

function getChartOption(timeSeries, seriesName, xAxisFormat /* 'mmdd' | 'hhmm' */) {
    const fmtAxis = ts => fmtUtc8Axis(ts, xAxisFormat);

    return {
        tooltip: {
            trigger: 'axis',
            backgroundColor: 'rgba(21, 26, 35, 0.9)',
            borderColor: '#2a313f',
            textStyle: { color: '#e2e8f0' },
            formatter: params => {
                const p = params[0];
                if (!p) return '';
                const ts = Array.isArray(p.value) ? p.value[0] : null;
                const v = Array.isArray(p.value) ? p.value[1] : p.value;
                const c = v > 0 ? '#10b981' : (v < 0 ? '#ef4444' : '#94a3b8');
                const label = ts ? fmtAxis(ts) : p.axisValue;
                return `${label}<br/><span style="color:${c}">●</span> ${seriesName}: <b style="color:${c}">${fmtRateNumber(v)}</b><br/><span style="color:#94a3b8">百分比参考: ${fmtPct(v)}</span>`;
            }
        },
        grid: { left: '2%', right: '2%', bottom: '5%', top: '10%', containLabel: true },
        xAxis: {
            type: 'time',
            axisLine: { lineStyle: { color: '#2a313f' } },
            axisLabel: { formatter: fmtAxis }
        },
        yAxis: { type: 'value', name: '原始数值', splitLine: { lineStyle: { color: '#1e2430', type: 'dashed' } }, axisLabel: { formatter: fmtRateNumber } },
        series: [
            {
                name: seriesName,
                data: timeSeries,
                type: 'bar',
                barMaxWidth: 20,
                large: true,
                itemStyle: {
                    color: p => {
                        const v = Array.isArray(p.value) ? p.value[1] : p.value;
                        return v > 0 ? 'rgba(16, 185, 129, 0.6)' : 'rgba(239, 68, 68, 0.6)';
                    },
                    borderRadius: [2, 2, 0, 0]
                }
            },
            {
                name: seriesName + ' · 趋势',
                data: timeSeries,
                type: 'line',
                smooth: true,
                symbolSize: 6,
                itemStyle: {
                    color: p => {
                        const v = Array.isArray(p.value) ? p.value[1] : p.value;
                        return v > 0 ? '#10b981' : '#ef4444';
                    }
                },
                lineStyle: { width: 3, color: '#3b82f6' },
                areaStyle: {
                    color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                        { offset: 0, color: 'rgba(59, 130, 246, 0.2)' },
                        { offset: 1, color: 'rgba(59, 130, 246, 0)' }
                    ])
                },
                markLine: { data: [{ yAxis: 0 }], lineStyle: { color: '#94a3b8', type: 'dashed' }, symbol: 'none' }
            }
        ]
    };
}

async function fetchStatus() {
    let data;
    try {
        const res = await fetch('/api/status');
        data = await res.json();
    } catch (e) {
        document.getElementById('statusHint').textContent = '⚠️ 状态接口不可达';
        renderWeightedFunding(lastWeightedFunding && {
            ...lastWeightedFunding, fresh: false, errors: [{ exchange: '后端接口', message: '连接失败' }]
        });
        return;
    }

    document.getElementById('currentPrice').textContent = data.currentPrice ? data.currentPrice : '--';
    renderWeightedFunding(data.weightedFunding);
    renderRateValue('currentRate', data.predictedFundingRate);
    renderRateValue('lastSettledRate', data.lastSettledFundingRate);
    renderRateValue('rate1h', data.rate1hAvg);
    renderRateValue('rateDailySettled', data.rateDailySettledSum);
    renderRateValue('currentPremium', data.premium);
    renderRateValue('premium1hAvg', data.premium1hAvg);
    updateSettledHistoryHint(data.historyData);
    
    const rateDailyWithPredictEl = document.getElementById('rateDailyWithPredict');
    if (rateDailyWithPredictEl) {
        renderRateValue('rateDailyWithPredict', data.rateDailyWithPredict);
    }

    // 近 1H 瞬时费率情绪面板
    const rate1hEl = document.getElementById('rate1hDirection');
    const rate1hDetailEl = document.getElementById('rate1hDetail');
    if (rate1hEl && rate1hDetailEl) {
        let label = '中性 (无明显拥挤)';
        let cls = 'warning';
        if (data.rate1hDirection === 'long_crowded') {
            const prefix = data.isStrongSignal ? '🔥 ' : data.isReversalWarning ? '⚠️ ' : '';
            label = prefix + '多头拥挤 → 可做空';
            cls = 'alert';
        } else if (data.rate1hDirection === 'short_crowded') {
            const prefix = data.isStrongSignal ? '🔥 ' : data.isReversalWarning ? '⚠️ ' : '';
            label = prefix + '空头拥挤 → 可做多';
            cls = 'success';
        } else if (data.rate1hDirection === 'warming_up') {
            label = '暖机中 (采样不足)';
            cls = 'warning';
        }
        rate1hEl.textContent = label;
        rate1hEl.className = 'data-value ' + cls;

        const avg = `${fmtRateNumber(data.rate1hAvg)}（${fmtPct(data.rate1hAvg)}）`;
        const now = `${fmtRateNumber(data.predictedFundingRate)}（${fmtPct(data.predictedFundingRate)}）`;
        rate1hDetailEl.textContent =
            `近1H均值: ${avg} (采样 ${data.rate1hSamples || 0} 点) | 当下瞬时: ${now}`;
    }

    // 获取并渲染 MACD 和 RSI
    try {
        const resRegime = await fetch('/api/regime/snapshot?tail=1');
        if (resRegime.ok) {
            const regimeData = await resRegime.json();
            if (regimeData.latest) {
                const l = regimeData.latest;
                const macdStr = l.macd != null ? l.macd.toFixed(3) : '--';
                const signalStr = l.signal != null ? l.signal.toFixed(3) : '--';
                const histStr = l.hist != null ? l.hist.toFixed(3) : '--';
                const rsiStr = l.rsi != null ? l.rsi.toFixed(2) : '--';

                let histColor = '#94a3b8';
                if (l.hist > 0) histColor = '#10b981';
                else if (l.hist < 0) histColor = '#ef4444';

                let rsiColor = '#94a3b8';
                if (l.rsi >= 70) rsiColor = '#ef4444';
                else if (l.rsi <= 30) rsiColor = '#10b981';

                const macdEl = document.getElementById('macdValue');
                if (macdEl) {
                    macdEl.innerHTML = `${macdStr} <br><span style="font-size:12px;color:#94a3b8;">DEA ${signalStr} | <span style="color:${histColor}">HIST ${histStr}</span></span>`;
                }
                const rsiEl = document.getElementById('rsiValue');
                if (rsiEl) {
                    rsiEl.innerHTML = `<span style="color:${rsiColor}">${rsiStr}</span>`;
                }
            }
        }
    } catch (e) {
        console.warn('获取 regime 数据失败:', e);
    }

    renderChartIfChanged('chart8h', data.historyData, '8H资金费率', 'mmdd');
    renderChartIfChanged('chart1h', data.realTimeHistory, '瞬时预测费率', 'hhmm');
    renderChartIfChanged('chart1hAvg', data.rate1hHistory, '近1H均值', 'hhmm');
    renderChartIfChanged('chartPremium', data.premiumHistory, 'premium基差', 'hhmm');
    renderChartIfChanged('chartPremium1hAvg', data.premium1hHistory, 'premium近1H均值', 'hhmm');
}

// 缓存每个图表上一次渲染的数据指纹, 相同则跳过 setOption
const chartFingerprints = { chart8h: '', chart1h: '', chart1hAvg: '', chartPremium: '', chartPremium1hAvg: '' };
const chartInstances = { chart8h, chart1h, chart1hAvg, chartPremium, chartPremium1hAvg };

function renderChartIfChanged(chartKey, history, seriesName, xFormat) {
    const hasData = history && history.length > 0;
    if (!hasData) {
        if (chartFingerprints[chartKey] !== 'empty') {
            chartFingerprints[chartKey] = 'empty';
            chartInstances[chartKey].clear();
        }
        return;
    }
    const fp = JSON.stringify(history);
    if (chartFingerprints[chartKey] === fp) return;
    chartFingerprints[chartKey] = fp;

    const timeSeries = toTimeSeries(history);
    chartInstances[chartKey].setOption(getChartOption(timeSeries, seriesName, xFormat));
}

async function resetHistory() {
    if (!confirm('确定要清空所有历史数据吗? 图表将从零重新开始采样, 暖机需 ~15 分钟。')) return;

    const token = document.getElementById('authToken').value.trim() || getSavedToken();
    if (!token) {
        alert('请先填写 X-Auth-Token');
        return;
    }
    saveToken(token);

    try {
        const res = await fetch('/api/reset', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token },
            body: JSON.stringify({})
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result.error || '清空失败');
        document.getElementById('statusHint').textContent = '✅ 历史数据已清空, 图表将从零开始';
    } catch (e) {
        alert('⚠️ 清空失败: ' + e.message);
    }
    fetchStatus();
}

// 页面加载时回填保存过的 token
document.getElementById('authToken').value = getSavedToken();

setInterval(fetchStatus, 5000);
fetchStatus();

// 一键复制当前计算数据
async function copyCurrentData() {
    const btn = document.getElementById('copyDataBtn');
    if (!btn) return;

    try {
        const getVal = (id) => {
            const el = document.getElementById(id);
            if (!el) return '--';
            return el.innerText.replace(/\n/g, ' ').replace(/\s+/g, ' ').trim() || '--';
        };

        const lines = [
            `📊 当前计算数据:`,
            `最新实时价格: ${getVal('currentPrice')}`,
            `持仓加权平均资金费率（自算8h口径）: ${getVal('weightedFundingRate')} (${getVal('weightedFundingStatus')})`,
            `🎯 近 1H 瞬时费率情绪: ${getVal('rate1hDirection')} (${getVal('rate1hDetail')})`,
            `瞬时预测费率: ${getVal('currentRate')}`,
            `上期已结算费率: ${getVal('lastSettledRate')}`,
            `1小时预测均值: ${getVal('rate1h')}`,
            `今日已结算累计: ${getVal('rateDailySettled')}`,
            `今日累计含预测(funding_today_cumulative): ${getVal('rateDailyWithPredict')}`,
            `1H 级别 MACD: ${getVal('macdValue')}`,
            `1H 级别 RSI(14): ${getVal('rsiValue')}`
        ];

        const text = lines.join('\n');
        
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
        } else {
            // fallback for non-https environment if needed
            const textArea = document.createElement("textarea");
            textArea.value = text;
            textArea.style.position = "fixed";
            textArea.style.left = "-999999px";
            textArea.style.top = "-999999px";
            document.body.appendChild(textArea);
            textArea.select();
            document.execCommand("copy");
            textArea.remove();
        }

        const oldBg = btn.style.background;
        btn.innerHTML = '✅ <span>已复制</span>';
        btn.style.background = 'linear-gradient(135deg, #10b981, #059669)';
        setTimeout(() => {
            btn.innerHTML = '📋 <span>一键复制</span>';
            btn.style.background = oldBg;
        }, 2000);
    } catch (e) {
        alert('复制失败: ' + e.message);
    }
}

async function pushWeighted1hToFeishu() {
    const btn = document.getElementById('weightedFeishuBtn');
    const hint = document.getElementById('statusHint');
    if (!btn) return;
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '推送中...';
    try {
        const res = await fetch('/api/funding/weighted/notify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}'
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
            throw new Error(data.error || `HTTP ${res.status}`);
        }
        btn.textContent = '已推送飞书';
        if (hint) {
            hint.textContent = `已推送正/负费率均值 (1H) 到飞书 (${fmtUtc8Time(data.sentAt)} 东八区)`;
        }
    } catch (e) {
        btn.textContent = '推送失败';
        if (hint) hint.textContent = `飞书推送失败: ${e.message}`;
        alert('飞书推送失败: ' + e.message);
    } finally {
        setTimeout(() => {
            btn.disabled = false;
            btn.textContent = originalText;
        }, 2500);
    }
}
