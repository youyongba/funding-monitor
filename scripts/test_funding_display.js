// Isolated display tests; no exchange requests or trading processes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');

function harness() {
    const elements = new Map();
    const instances = {};
    const sandbox = {
        module: { exports: {} }, console: { warn() {} },
        document: { getElementById(id) {
            if (!elements.has(id)) elements.set(id, { textContent: '', innerHTML: '', value: '' });
            return elements.get(id);
        }},
        window: { addEventListener() {} }, localStorage: { getItem: () => '' },
        echarts: {
            init(el) {
                const chart = { options: [], setOption(option) { this.options.push(option); }, clear() {}, resize() {} };
                const id = [...elements].find(([, value]) => value === el)[0];
                instances[id] = chart;
                return chart;
            },
            graphic: { LinearGradient: function () {} }
        },
        setInterval() {}, setTimeout() {},
        fetch: async () => { throw new Error('Network disabled in display tests'); }
    };
    const source = fs.readFileSync(path.join(root, 'public/script.js'), 'utf8');
    vm.runInNewContext(source + '\nmodule.exports = { fmtRateNumber, fmtPct, toTimeSeries, getChartOption, renderRateValue, updateSettledHistoryHint, renderChartIfChanged, weightedNumber, buildWeightedAverageSeries, calcWeightedFundingAverages, fmtUtc8DateTime, fmtUtc8Time, fmtUtc8Axis, getWeightedChartOption, renderWeightedFunding, setWeightedInterval, filterSymbolOptions, selectSymbol, normalizeClientSymbol };', sandbox);
    return { ...sandbox.module.exports, elements, instances };
}

test('费率主值采用原始小数，百分比仅作为辅助', () => {
    const h = harness();
    h.renderRateValue('currentRate', 0.0001);
    const html = h.elements.get('currentRate').innerHTML;
    assert.match(html, /rate-primary">0\.00010000/);
    assert.match(html, /rate-secondary">0\.010000%/);
    assert.ok(html.indexOf('0.00010000') < html.indexOf('0.010000%'));
});

test('四位百分比显示相同时，图表仍保留不同的原始值', () => {
    const h = harness();
    const values = [0.0001000001, 0.0001000002, 0.0001000003];
    assert.equal(new Set(values.map(v => (v * 100).toFixed(4))).size, 1);
    const history = values.map((rate, i) => ({ time: i + 1, rate }));
    const series = h.toTimeSeries(history);
    series.forEach((point, i) => assert.equal(point[1], values[i]));
    assert.notEqual(series[0][1], series[1][1]);
    assert.notEqual(h.fmtRateNumber(values[0]), h.fmtRateNumber(values[1]));
});

test('真实相同的结算值仍保持平台，并说明不是图表封顶', () => {
    const h = harness();
    const history = [1, 2, 3].map(time => ({ time, rate: 0.0001 }));
    h.updateSettledHistoryHint(history);
    const hint = h.elements.get('settledRateHint').textContent;
    assert.match(hint, /最近 3 次/);
    assert.match(hint, /真实平台/);
    assert.equal(new Set(h.toTimeSeries(history).map(point => point[1])).size, 1);
});

test('超过 0.0100% 的真实费率不会被截断，图表没有固定上限', () => {
    const h = harness();
    const series = h.toTimeSeries([{ time: 1, rate: 0.0002 }, { time: 2, rate: -0.0003 }]);
    const option = h.getChartOption(series, '结算费率', 'mmdd');
    assert.equal(option.series[0].data[0][1], 0.0002);
    assert.equal(option.series[0].data[1][1], -0.0003);
    assert.equal(option.yAxis.max, undefined);
    assert.equal(option.yAxis.min, undefined);
    assert.equal(option.yAxis.name, '原始数值');
    const tooltip = option.tooltip.formatter([{ value: series[0] }]);
    assert.match(tooltip, /0\.00020000/);
    assert.match(tooltip, /百分比参考: 0\.020000%/);
});

test('非尾部历史值变化也会重新绘图，不遗漏高精度修订', () => {
    const h = harness();
    const history = [1, 2, 3].map(time => ({ time, rate: 0.0001 }));
    h.renderChartIfChanged('chart8h', history, '结算费率', 'mmdd');
    h.renderChartIfChanged('chart8h', history, '结算费率', 'mmdd');
    assert.equal(h.instances.chart8h.options.length, 1);
    history[1].rate = 0.0001000001;
    h.renderChartIfChanged('chart8h', history, '结算费率', 'mmdd');
    assert.equal(h.instances.chart8h.options.length, 2);
    assert.equal(h.instances.chart8h.options[1].series[0].data[1][1], 0.0001000001);
});

test('缺失与无效数据不显示为零，也不误报真实平台', () => {
    const h = harness();
    assert.equal(h.fmtRateNumber(null), '--');
    assert.equal(h.fmtRateNumber(NaN), '--');
    const series = h.toTimeSeries([{ time: 1, rate: null }]);
    assert.equal(series[0][1], null);
    h.updateSettledHistoryHint([]);
    assert.doesNotMatch(h.elements.get('settledRateHint').textContent, /最近/);
    h.updateSettledHistoryHint([{ time: 1, rate: 0.0001 }, { time: 2, rate: 0.0001000001 }]);
    assert.doesNotMatch(h.elements.get('settledRateHint').textContent, /真实平台/);
});

function weightedFixture() {
    const time = 1700000000000;
    const bar = { time, open: 0.0001, high: 0.0001, low: 0.000097, close: 0.000097,
        firstSampleAt: time, lastSampleAt: time + 90000, samples: 2 };
    return { fresh: true, venues: ['Binance', 'Bybit', 'OKX', 'Hyperliquid'],
        current: { rate: 0.000097, totalOpenInterestUsd: 4e9, observedAt: time,
        sources: ['Binance', 'Bybit', 'OKX', 'Hyperliquid'].map(exchange => ({
            exchange, rate8h: 0.000097, openInterestUsd: 1e9, weight: 1 / 4
        })) }, history8h: [bar], history1h: [{ ...bar, time: time + 3600000 }], errors: [] };
}

test('加权指标按截图显示0.0097而非误乘或误用原始小数', () => {
    const h = harness();
    h.renderWeightedFunding(weightedFixture());
    const html = h.elements.get('weightedFundingRate').innerHTML;
    assert.match(html, /rate-primary">0\.00970000/);
    assert.match(html, /0\.009700%/);
    assert.match(html, /原始小数 0\.00009700/);
    assert.match(h.elements.get('weightedFundingSources').innerHTML, /25\.00%/);
    assert.match(h.elements.get('weightedFundingSources').innerHTML, /Hyperliquid/);
    assert.match(h.elements.get('weightedFundingStatus').textContent, /固定覆盖 4 家/);
});

test('三家旧历史保留提示，不把旧口径加入新的四家close图表', () => {
    const h = harness();
    const data = weightedFixture();
    data.legacyHistory = { venues: ['Binance', 'Bybit', 'OKX'], history8h: [{ time: 1, close: 1 }] };
    h.renderWeightedFunding(data);
    assert.match(h.elements.get('weightedFundingHistoryHint').textContent, /旧三家历史已单独保留/);
    assert.equal(h.instances.chartWeightedFunding.options[0].series[0].data.length, 1);
    assert.ok(Math.abs(h.instances.chartWeightedFunding.options[0].series[0].data[0][1] - 0.0097) < 1e-15);
});

test('加权图绘制真实close柱与非平滑均值曲线，保持百分比数值口径', () => {
    const h = harness();
    const data = weightedFixture();
    const option = h.getWeightedChartOption(data.history8h);
    assert.equal(option.series.length, 2);
    assert.equal(option.series[0].type, 'bar');
    assert.ok(Math.abs(option.series[0].data[0][1] - 0.0097) < 1e-15);
    assert.equal(option.series[1].name, '正费率均值曲线');
    assert.equal(option.series[1].type, 'line');
    assert.equal(option.series[1].smooth, false);
    assert.ok(Math.abs(option.series[1].data[0][1] - 0.0097) < 1e-15);
    const tooltip = option.tooltip.formatter([{ value: option.series[0].data[0] }]);
    assert.match(tooltip, /0\.00970000/);
    assert.match(tooltip, /正费率均值.*0\.00970000.*\(1根\)/);
    assert.match(tooltip, /实际采样: 2 次/);
});

test('切换1小时窗口重新绘图，来源失败明确提示旧值非实时', () => {
    const h = harness();
    const data = weightedFixture();
    h.renderWeightedFunding(data);
    h.setWeightedInterval('1h');
    assert.equal(h.instances.chartWeightedFunding.options.length, 2);
    assert.equal(h.instances.chartWeightedFunding.options[1].series[0].data[0][0], data.history1h[0].time);
    h.renderWeightedFunding({ ...data, fresh: false, errors: [{ exchange: 'Bybit', message: 'timeout' }] });
    assert.match(h.elements.get('weightedFundingStatus').textContent, /Bybit 数据异常/);
    assert.match(h.elements.get('weightedFundingStatus').textContent, /非实时/);
});

test('聚合失败显示具体原因且错误文案作为纯文本渲染', () => {
    const h = harness();
    h.renderWeightedFunding({ ...weightedFixture(), fresh: false,
        errors: [{ exchange: 'aggregate', message: '跨交易所数据时间差过大 <详情>' }] });
    const status = h.elements.get('weightedFundingStatus').textContent;
    assert.match(status, /已暂停新增历史点/);
    assert.match(status, /原因：聚合校验：跨交易所数据时间差过大 <详情>/);
    assert.match(status, /非实时/);
});

test('加权图8小时和1小时分别绘制正负费率均值曲线，零值不混入且缺失侧不补零', () => {
    const h = harness();
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    const bar = (offsetH, close) => ({
        time: base + offsetH * 3600000, open: close, high: close, low: close, close,
        firstSampleAt: base + offsetH * 3600000, lastSampleAt: base + offsetH * 3600000 + 60000, samples: 1
    });
    const data = weightedFixture();
    data.history8h = [bar(0, 0.0001), bar(8, 0.0003), bar(16, 0), bar(24, -0.0002), bar(32, -0.0004)];
    data.history1h = [bar(0, 0.00008), bar(1, 0.00012)];

    h.renderWeightedFunding(data);
    const opt8h = h.instances.chartWeightedFunding.options[0];
    assert.equal(opt8h.series[0].markLine, undefined);
    const pos8h = opt8h.series.find(item => item.name === '正费率均值曲线');
    const neg8h = opt8h.series.find(item => item.name === '负费率均值曲线');
    assert.ok(pos8h && neg8h);
    assert.equal(pos8h.smooth, false);
    assert.equal(neg8h.smooth, false);
    // 5根柱子: 正均值依次 0.01 -> 0.02 -> 0.02(0值不变) -> 0.02 -> 0.02
    assert.equal(pos8h.data.length, 5);
    assert.ok(Math.abs(pos8h.data[0][1] - 0.01) < 1e-12);
    assert.ok(Math.abs(pos8h.data[1][1] - 0.02) < 1e-12);
    assert.ok(Math.abs(pos8h.data[4][1] - 0.02) < 1e-12);
    // 负均值从第4根柱子(offsetH=24)才开始，前3根不补零: -0.02 -> -0.03
    assert.equal(neg8h.data.length, 2);
    assert.equal(neg8h.data[0][0], base + 24 * 3600000);
    assert.ok(Math.abs(neg8h.data[0][1] - (-0.02)) < 1e-12);
    assert.ok(Math.abs(neg8h.data[1][1] - (-0.03)) < 1e-12);
    assert.match(h.elements.get('weightedFundingAverages').innerHTML, /正费率均值 \(8小时\): 0\.02000000 \(2根\)/);
    assert.match(h.elements.get('weightedFundingAverages').innerHTML, /负费率均值 \(8小时\): -0\.03000000 \(2根\)/);

    const tipLast = opt8h.tooltip.formatter([{ value: [base + 32 * 3600000, -0.04] }]);
    assert.match(tipLast, /正费率均值.*0\.02000000.*\(2根\)/);
    assert.match(tipLast, /负费率均值.*-0\.03000000.*\(2根\)/);

    h.setWeightedInterval('1h');
    const opt1h = h.instances.chartWeightedFunding.options[1];
    const pos1h = opt1h.series.find(item => item.name === '正费率均值曲线');
    const neg1h = opt1h.series.find(item => item.name === '负费率均值曲线');
    assert.ok(pos1h);
    assert.equal(neg1h, undefined);
    assert.equal(pos1h.data.length, 2);
    assert.ok(Math.abs(pos1h.data[0][1] - 0.008) < 1e-12);
    assert.ok(Math.abs(pos1h.data[1][1] - 0.01) < 1e-12);
    assert.match(h.elements.get('weightedFundingAverages').innerHTML, /正费率均值 \(1小时\): 0\.01000000 \(2根\)/);
    assert.match(h.elements.get('weightedFundingAverages').innerHTML, /负费率均值 \(1小时\): 暂无/);
});

test('加权图表和状态时间均按东八区显示', () => {
    const h = harness();
    // 2026-01-01 16:00:00 UTC -> 2026-01-02 00:00:00 UTC+8 (跨日边界)
    const time = Date.UTC(2026, 0, 1, 16, 0, 0);
    const lastSampleAt = Date.UTC(2026, 0, 1, 16, 5, 9);
    const data = weightedFixture();
    data.current.observedAt = lastSampleAt;
    data.history8h = [{
        time, open: 0.0001, high: 0.0001, low: 0.0001, close: 0.0001,
        firstSampleAt: time, lastSampleAt, samples: 3
    }];

    h.renderWeightedFunding(data);
    const opt = h.instances.chartWeightedFunding.options[0];
    assert.equal(opt.xAxis.axisLabel.formatter(time), '01-02 00:00');
    const tooltip = opt.tooltip.formatter([{ value: opt.series[0].data[0] }]);
    assert.match(tooltip, /2026-01-02 00:00 \(东八区\)/);
    assert.match(tooltip, /最后采样: 2026-01-02 00:05:09 \(东八区\)/);
    assert.doesNotMatch(tooltip, /\bUTC\b/);
    assert.match(h.elements.get('weightedFundingStatus').textContent, /更新 00:05:09 \(东八区\)/);
    assert.match(h.elements.get('weightedFundingHistoryHint').textContent, /东八区（UTC\+8）/);
});

test('选币筛选支持按代码、中文名和自定义币种过滤并联动标题与说明', () => {
    const h = harness();
    assert.ok(h.filterSymbolOptions('以太').some(item => item.symbol === 'ETHUSDT'));
    assert.ok(h.filterSymbolOptions('sol').some(item => item.symbol === 'SOLUSDT'));
    const custom = h.filterSymbolOptions('PEPE');
    assert.ok(custom.some(item => item.symbol === 'PEPEUSDT' && item.custom === true));
    assert.equal(h.normalizeClientSymbol('../bad'), null);

    assert.equal(h.selectSymbol('ETH'), true);
    assert.match(h.elements.get('pageTitle').textContent, /^ETHUSDT 资金费率盯盘/);
    assert.match(h.elements.get('weightedFundingNote').textContent, /ETH USDT 永续.*ETH USDC 永续/);
    assert.match(h.elements.get('symbolSearchInput').value, /^ETHUSDT/);
});
