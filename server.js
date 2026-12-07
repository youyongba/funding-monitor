'use strict';
const runtime = require('./lib/runtime');
const ctx = runtime.init();
const express = require('express');
const path = require('path');
const app = express();
app.use(express.json());

const funding = require('./fundingCore');
const analysis = require('./regimeModule');
const { WeightedFundingService, buildWeighted1hFeishuPayload } = require('./funding/weightedFunding');
const { sendFeishuRichMsgAsync, isFeishuConfigured } = require('./feishuService');
const weighted = new WeightedFundingService();
funding.setWeightedProvider(() => weighted.getState());

const WEIGHTED_NOTIFY_COOLDOWN_MS = 30 * 1000;
let lastWeightedNotifyAt = 0;

app.use('/api', funding.router);
app.use('/api/regime', analysis.router);
app.get('/api/status', (req, res) => res.json({ ...funding.getState(), weightedFunding: weighted.getState() }));
app.get('/api/funding/weighted', (req, res) => res.json(weighted.getState()));
app.post('/api/funding/weighted/notify', async (req, res) => {
    if (!isFeishuConfigured()) {
        return res.status(503).json({ ok: false, error: '未配置飞书推送凭证或接收方' });
    }
    const weightedState = weighted.getState();
    if (!Array.isArray(weightedState.history1h) || weightedState.history1h.length === 0) {
        return res.status(503).json({ ok: false, error: '持仓加权费率 1H 数据尚未就绪' });
    }
    const now = Date.now();
    const elapsed = now - lastWeightedNotifyAt;
    if (lastWeightedNotifyAt > 0 && elapsed < WEIGHTED_NOTIFY_COOLDOWN_MS) {
        const waitSec = Math.ceil((WEIGHTED_NOTIFY_COOLDOWN_MS - elapsed) / 1000);
        return res.status(429).json({ ok: false, error: `推送过于频繁，请 ${waitSec} 秒后再试` });
    }
    const payload = buildWeighted1hFeishuPayload(weightedState, now);
    const result = await sendFeishuRichMsgAsync(payload.title, payload.lines);
    if (!result.ok) {
        return res.status(502).json({ ok: false, error: result.error || '飞书推送失败' });
    }
    lastWeightedNotifyAt = now;
    return res.json({
        ok: true,
        sentAt: now,
        summary: {
            positiveAvg: payload.summary.positiveAvg,
            positiveCount: payload.summary.positiveCount,
            negativeAvg: payload.summary.negativeAvg,
            negativeCount: payload.summary.negativeCount,
            totalBars: payload.summary.totalBars
        }
    });
});
app.use(express.static(path.join(ctx.root, 'public')));
funding.start();
weighted.start();
runtime.serve(app, ctx);
