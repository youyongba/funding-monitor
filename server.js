'use strict';
const runtime = require('./lib/runtime');
const ctx = runtime.init();
const express = require('express');
const path = require('path');
const app = express();
app.use(express.json());

const funding = require('./fundingCore');
const analysis = require('./regimeModule');
const { WeightedFundingManager } = require('./funding/weightedFunding');
const { DEFAULT_SYMBOL, BUILTIN_SYMBOLS, resolveSymbol } = require('./lib/symbols');
const weighted = new WeightedFundingManager();
funding.setWeightedProvider(() => weighted.getState(DEFAULT_SYMBOL));

app.use('/api', funding.router);
app.use('/api/regime', analysis.router);
app.get('/api/symbols', (req, res) => res.json({
    defaultSymbol: DEFAULT_SYMBOL,
    symbols: BUILTIN_SYMBOLS
}));
app.get('/api/status', async (req, res) => {
    const rawSymbol = req.query.symbol || req.query.coin || DEFAULT_SYMBOL;
    const sym = resolveSymbol(rawSymbol);
    if (!sym) return res.status(400).json({ ok: false, error: `无效币种: ${rawSymbol}` });
    await Promise.allSettled([
        funding.ensureFetched(sym.symbol),
        weighted.ensurePolled(sym.symbol)
    ]);
    return res.json({
        ...funding.getState(sym.symbol),
        symbol: sym.symbol,
        coin: sym.coin,
        weightedFunding: weighted.getState(sym.symbol)
    });
});
app.get('/api/funding/weighted', async (req, res) => {
    const rawSymbol = req.query.symbol || req.query.coin || DEFAULT_SYMBOL;
    const sym = resolveSymbol(rawSymbol);
    if (!sym) return res.status(400).json({ ok: false, error: `无效币种: ${rawSymbol}` });
    await weighted.ensurePolled(sym.symbol);
    return res.json(weighted.getState(sym.symbol));
});
app.use(express.static(path.join(ctx.root, 'public')));
funding.start();
weighted.start();
runtime.serve(app, ctx);
