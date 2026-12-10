'use strict';

const DEFAULT_COIN = 'BTC';
const DEFAULT_SYMBOL = 'BTCUSDT';

const BUILTIN_SYMBOLS = [
    { coin: 'BTC', symbol: 'BTCUSDT', name: '比特币' },
    { coin: 'ETH', symbol: 'ETHUSDT', name: '以太坊' },
    { coin: 'SOL', symbol: 'SOLUSDT', name: 'Solana' },
    { coin: 'BNB', symbol: 'BNBUSDT', name: '币安币' },
    { coin: 'XRP', symbol: 'XRPUSDT', name: '瑞波币' },
    { coin: 'DOGE', symbol: 'DOGEUSDT', name: '狗狗币' },
    { coin: 'SUI', symbol: 'SUIUSDT', name: 'Sui' },
    { coin: 'ADA', symbol: 'ADAUSDT', name: 'Cardano' },
    { coin: 'AVAX', symbol: 'AVAXUSDT', name: 'Avalanche' },
    { coin: 'LINK', symbol: 'LINKUSDT', name: 'Chainlink' },
    { coin: 'LTC', symbol: 'LTCUSDT', name: '莱特币' },
    { coin: 'AAVE', symbol: 'AAVEUSDT', name: 'Aave' },
    { coin: 'UNI', symbol: 'UNIUSDT', name: 'Uniswap' },
    { coin: 'TON', symbol: 'TONUSDT', name: 'Toncoin' },
    { coin: 'APT', symbol: 'APTUSDT', name: 'Aptos' },
    { coin: 'ARB', symbol: 'ARBUSDT', name: 'Arbitrum' },
    { coin: 'OP', symbol: 'OPUSDT', name: 'Optimism' },
    { coin: 'NEAR', symbol: 'NEARUSDT', name: 'Near' },
    { coin: 'TRX', symbol: 'TRXUSDT', name: '波场' },
    { coin: 'HYPE', symbol: 'HYPEUSDT', name: 'Hyperliquid' },
];

const BUILTIN_MAP = new Map(BUILTIN_SYMBOLS.map(item => [item.coin, item]));

function normalizeCoin(input) {
    if (input == null || input === '') return DEFAULT_COIN;
    let raw = String(input).trim().toUpperCase();
    if (!raw) return DEFAULT_COIN;
    raw = raw.replace(/-USDT-SWAP$/i, '').replace(/[-/_]?USDT$/i, '');
    if (!/^[A-Z0-9]{1,12}$/.test(raw)) return null;
    return raw;
}

function resolveSymbol(input) {
    const coin = normalizeCoin(input);
    if (!coin) return null;
    const builtin = BUILTIN_MAP.get(coin);
    const symbol = `${coin}USDT`;
    return {
        coin,
        symbol,
        name: builtin ? builtin.name : '',
        binanceSymbol: symbol,
        bybitSymbol: symbol,
        okxInstId: `${coin}-USDT-SWAP`,
        hyperliquidCoin: coin,
        isDefault: coin === DEFAULT_COIN
    };
}

module.exports = {
    DEFAULT_COIN,
    DEFAULT_SYMBOL,
    BUILTIN_SYMBOLS,
    normalizeCoin,
    resolveSymbol
};
